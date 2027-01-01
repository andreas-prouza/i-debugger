/* Part of idbg.c: programs, views, statements, threads and call stack */

/* ------------------------------------------------------------------ */
/* Programs and views                                                  */
/* ------------------------------------------------------------------ */

#ifndef FIRST_ENTRIES
#define FIRST_ENTRIES 64    /* a power of 2. The tests use 1, so that the lists move */
#endif

/*
 * Room for one more entry of a list. A handler can add entries at any time, also while an API runs that has got the
 * address of a view ID. So the old list is never released. The size doubles, so that is not more than the new one.
 */
static void *grow_list(void *list, int count, size_t size)
{
  void *grown;

  if (count > 0 && (count < FIRST_ENTRIES || (count & (count - 1)) != 0))
    return list;
  grown = malloc(size * (size_t) (count > 0 ? 2 * count : FIRST_ENTRIES));
  if (grown != NULL && count > 0)
    memcpy(grown, list, size * (size_t) count);
  return grown;
}

/* Returns the index of the program, -1 = not enough storage */
static int add_program(const char *pgm, const char *lib, const char *type, int optional)
{
  int       i;
  program_t added;
  void     *grown;

  for (i = 0; i < g_program_count; i++)
    if (strcmp(g_programs[i].pgm, pgm) == 0 && strcmp(g_programs[i].lib, lib) == 0
        && strcmp(g_programs[i].type, type) == 0)
      return i;

  memset(&added, 0, sizeof(added));
  strcpy(added.pgm, pgm);
  strcpy(added.lib, lib);
  strcpy(added.type, type);
  added.optional = optional;
  do {
    i = g_program_count;
    grown = grow_list(g_programs, i, sizeof(program_t));
    if (grown == NULL)
      return -1;
  } while (i != g_program_count);           /* a handler has added one in the meantime */
  g_programs = (program_t *) grown;
  g_programs[i] = added;
  g_program_count = i + 1;
  return i;
}

/* Returns the index of the view, -1 = not enough storage. No pointer: a handler can add views and move the list. */
static int append_view(const view_t *view)
{
  int   i;
  void *grown;

  do {
    i = g_view_count;
    grown = grow_list(g_views, i, sizeof(view_t));
    if (grown == NULL)
      return -1;
  } while (i != g_view_count);              /* a handler has added one in the meantime */
  g_views = (view_t *) grown;
  g_views[i] = *view;
  g_view_count = i + 1;
  return i;
}

/* Read the list of modules and views of a program (format VEWL0100). Returns 0 if it worked */
static int read_program_views(int index, error_code_t *ec)
{
  program_t    copy = g_programs[index];        /* a handler can add programs and move the list */
  program_t   *program = &copy;
  char         qualified[20];
  char         type[10];
  char         returned_lib[10];
  char         small[8];
  char        *buffer;
  int          size = 8;
  int          count;
  int          i;

  to_api(qualified, program->pgm, 10);
  to_api(qualified + 10, program->lib, 10);
  to_api(type, program->type, 10);

  init_error(ec);
  do {
    QteRetrieveModuleViews((void *) small, (void *) &size, (void *) "VEWL0100", (void *) qualified,
                           (void *) type, (void *) "*ALL      ", (void *) returned_lib, (void *) ec);
  } while (try_again(ec));
  if (ec->available > 0)
    return 1;

  size = get_int(small + 4);
  buffer = (char *) calloc(1, (size_t) size);
  if (buffer == NULL)
    return 1;
  init_error(ec);
  do {
    QteRetrieveModuleViews((void *) buffer, (void *) &size, (void *) "VEWL0100", (void *) qualified,
                           (void *) type, (void *) "*ALL      ", (void *) returned_lib, (void *) ec);
  } while (try_again(ec));
  if (ec->available > 0) {
    free(buffer);
    return 1;
  }

  if (g_programs[index].loaded) {   /* by a handler in the meantime */
    free(buffer);
    return 0;
  }
  count = get_int(buffer + 8);
  for (i = 0; i < count && 12 + (i + 1) * 124 <= size; i++) {
    const char *entry = buffer + 12 + i * 124;
    view_t      view;
    memset(&view, 0, sizeof(view));
    strcpy(view.pgm, program->pgm);
    from_api(view.lib, returned_lib, 10);
    strcpy(view.type, program->type);
    from_api(view.module, entry, 10);
    from_api(view.view_type, entry + 10, 10);
    memcpy(view.compiler, entry + 20, 20);
    from_api(view.desc, entry + 63, 50);
    view.number = get_int(entry + 116);
    if (append_view(&view) < 0)
      break;
  }
  g_programs[index].loaded = 1;
  free(buffer);
  return 0;
}

static void load_program_views(int index)
{
  error_code_t ec;

  if (read_program_views(index, &ec) == 0)
    return;
  if (g_programs[index].optional)
    g_programs[index].loaded = 1;     /* don't try it at every stop */
  else if (ec.available > 0)
    log_api_error("Views of the program can't be read", &ec);
}

static void load_views(void)
{
  int i;
  for (i = 0; i < g_program_count; i++)
    if (!g_programs[i].loaded)
      load_program_views(i);
}

static int is_view_of(const view_t *view, const program_t *program)
{
  return strcmp(view->pgm, program->pgm) == 0 && strcmp(view->lib, program->lib) == 0 && strcmp(view->type, program->type) == 0;
}

/*
 * Remove the breakpoints and views of a program, for example because it was compiled again: IBM i never stops in the new
 * one otherwise (seen on 7.5). The next load_views reads them again. An entry of the list stays, without a name.
 */
static void forget_program_views(int index)
{
  program_t    program = g_programs[index];
  int          is_cleared = 0;
  int          i;
  int          view_id;
  error_code_t ec;

  for (i = 0; i < g_view_count; i++) {
    if (!is_view_of(&g_views[i], &program))
      continue;
    view_id = g_views[i].id;
    if (view_id != 0 && !is_cleared) {       /* one call per program is enough */
      init_error(&ec);
      do {
        QteRemoveAllBreakpoints((void *) &view_id, (void *) "*PGM      ", (void *) &ec);
      } while (try_again(&ec));
      is_cleared = 1;
    }
    if (view_id != 0) {
      init_error(&ec);
      do {
        QteRemoveDebugView((void *) &view_id, (void *) &ec);
      } while (try_again(&ec));
    }
    g_views[i].id = 0;
    g_views[i].pgm[0] = g_views[i].view_type[0] = '\0';
  }
  g_programs[index].loaded = 0;
}

static int same_module(const view_t *a, const view_t *b)
{
  return strcmp(a->module, b->module) == 0 && strcmp(a->pgm, b->pgm) == 0
      && strcmp(a->lib, b->lib) == 0 && strcmp(a->type, b->type) == 0;
}

/*
 * Views are registered when they are needed for the first time. Returns 0 if it worked. IBM i converts a listing to the
 * CCSID that this job has when the program is added to the debug session, and a source when it is read (seen on 7.5). See
 * read_text for the choice.
 */
static int register_view(int index, error_code_t *ec)
{
  view_t view = g_views[index];             /* a handler can add views and move the list */
  char   qualified[20];
  char   type[10];
  char   module[10];
  char   returned_lib[10];
  char   timestamp[13];
  int    id = 0;
  int    lines = 0;
  int    number = view.number;
  error_code_t ignored;

  init_error(ec);
  if (view.id != 0)
    return 0;
  if (strcmp(view.view_type, "*STATEMENT") == 0) {
    int          i;
    int          is_first = 1;
    error_code_t other;

    /* If it is the first view of its module, QteMapViewPosition ends this program later (seen on 7.5) */
    for (i = 0; i < g_view_count && is_first; i++)
      is_first = g_views[i].id == 0 || !same_module(&g_views[i], &view);
    for (i = 0; i < g_view_count && is_first; i++)
      is_first = strcmp(g_views[i].view_type, "*STATEMENT") == 0 || !same_module(&g_views[i], &view) || register_view(i, &other) != 0;
    number = -1;
  }
  to_api(qualified, view.pgm, 10);
  to_api(qualified + 10, view.lib, 10);
  to_api(type, view.type, 10);
  to_api(module, view.module, 10);
  set_own_ccsid(g_first_ccsid, ec);
  init_error(ec);
  do {
    QteRegisterDebugView((void *) &id, (void *) &lines, (void *) returned_lib, (void *) timestamp,
                         (void *) qualified, (void *) type, (void *) module, (void *) &number, (void *) ec);
  } while (try_again(ec));
  set_own_ccsid(g_job_ccsid, &ignored);
  if (ec->available > 0)
    return 1;
  if (g_views[index].id == 0) {             /* otherwise, a handler has registered it in the meantime */
    g_views[index].lines = lines;
    g_views[index].id = id;
  }
  return 0;
}

/* Index of the statement view that belongs to a view, registered. -1 = not available */
static int statement_view(int index, error_code_t *ec)
{
  int    i;
  view_t model = g_views[index];

  for (i = 0; i < g_view_count; i++)
    if (strcmp(g_views[i].view_type, "*STATEMENT") == 0 && same_module(&g_views[i], &model))
      return register_view(i, ec) == 0 ? i : -1;

  model.id = 0;
  model.statements = NULL;
  model.segments = NULL;
  model.files = NULL;
  strcpy(model.view_type, "*STATEMENT");
  i = append_view(&model);
  return i >= 0 && register_view(i, ec) == 0 ? i : -1;
}

/* Line of another view for a line of a view. 0 = the other view doesn't show it */
static int map_line(int from, int line, int to)
{
  char         buffer[12 + 8 * 32];
  int          size = (int) sizeof(buffer);
  int          column = 1;
  error_code_t ec;

  if (from == to)
    return line;
  init_error(&ec);
  memset(buffer, 0, sizeof(buffer));
  do {
    QteMapViewPosition((void *) buffer, (void *) &size, (void *) &g_views[from].id, (void *) &line,
                       (void *) &column, (void *) &g_views[to].id, (void *) &ec);
  } while (try_again(&ec));
  if (ec.available > 0 || get_int(buffer + 8) < 1)
    return 0;
  return get_int(buffer + 12);
}

/* ------------------------------------------------------------------ */
/* Statements and call stack                                           */
/* ------------------------------------------------------------------ */

/* Read the statements of a statement view. Returns 0 if it worked. */
static int load_statements(int index, error_code_t *ec)
{
  int   size = 65536;
  int   first = 1;
  int   all = 0;
  int   pass;
  char *buffer = NULL;

  init_error(ec);
  if (g_views[index].statements != NULL)
    return 0;
  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) size);
    if (grown == NULL)
      break;
    buffer = grown;
    memset(buffer, 0, (size_t) size);
    init_error(ec);
    do {
      QteRetrieveStatementView((void *) buffer, (void *) &size, (void *) &g_views[index].id,
                               (void *) &first, (void *) &all, (void *) ec);
    } while (try_again(ec));
    if (ec->available > 0)
      break;
    if (get_int(buffer + 4) <= size) {
      g_views[index].statements = buffer;
      return 0;
    }
    size = get_int(buffer + 4);
  }
  free(buffer);
  return 1;
}

static int statement_count(int index)
{
  return get_int(g_views[index].statements + 12);
}

/*
 * Number, type and procedure of a line of a statement view, the lines start with 1. An OPM program has no module and
 * no procedure: then it is the name of the program, and the number is the one of its first machine instruction.
 */
static void statement_info(int index, int line, int *number, int *type, char *proc)
{
  const char *b = g_views[index].statements;
  const char *entry = b + get_int(b + 8) + (line - 1) * get_int(b + 16);
  const char *info = b + get_int(entry + 8);
  int         len = get_int(info + 12);

  *number = get_int(entry);
  *type = get_int(entry + 4);
  from_api(proc, b + get_int(info + 8), len < MAX_NAME - 1 ? len : MAX_NAME - 1);
  if (proc[0] == '\0' && g_views[index].module[0] == '\0')
    strcpy(proc, g_views[index].pgm);
}

/* Is it a statement of the program itself, and not only the start or the end of something? */
static int is_code(int type)
{
  return type == STMT_NORMAL || type == STMT_CALL;
}

/*
 * A statement of the source can have several lines in the statement view, all with its number: one for each part of a
 * condition over several lines in C, and two for ENDFOR and ENDDO in RPG (seen on 7.5).
 */
static int same_statement(int index, int a, int b)
{
  int          number;
  int          other_number;
  int          type;
  int          other_type;
  char         proc[MAX_NAME];
  char         other_proc[MAX_NAME];
  error_code_t ec;

  if (a == b)
    return 1;
  if (a < 1 || b < 1 || load_statements(index, &ec) != 0 || a > statement_count(index) || b > statement_count(index))
    return 0;
  statement_info(index, a, &number, &type, proc);
  statement_info(index, b, &other_number, &other_type, other_proc);
  return number == other_number && is_code(type) && is_code(other_type) && strcmp(proc, other_proc) == 0;
}

static int has_parts(int index, int line)
{
  return same_statement(index, line, line - 1) || same_statement(index, line, line + 1);
}

/*
 * OPM: the line of a statement view for a machine instruction. The statement numbers of the call stack are others than
 * those of the view, so it is the last statement that starts before it (seen on 7.5). They are not in order.
 */
static int line_of_instruction(int index, int instruction)
{
  int  line;
  int  number;
  int  type;
  int  found = 0;
  int  found_number = 0;
  char proc[MAX_NAME];

  for (line = 1; line <= statement_count(index); line++) {
    statement_info(index, line, &number, &type, proc);
    if (is_code(type) && number <= instruction && number >= found_number) {
      found = line;
      found_number = number;
    }
  }
  return found;
}

/* Read the files of a view, for example the copybooks. Returns 0 if it worked. */
static int load_files(int index, error_code_t *ec)
{
  char small_segments[8];
  char small_files[8];
  int  segments_size = 8;
  int  files_size = 8;
  char *segments;
  char *files;

  init_error(ec);
  if (g_views[index].files != NULL)
    return 0;
  do {
    QteRetrieveViewFile((void *) small_segments, (void *) &segments_size, (void *) small_files, (void *) &files_size,
                        (void *) "RVFN0100", (void *) &g_views[index].id, (void *) ec);
  } while (try_again(ec));
  if (ec->available > 0)
    return 1;
  segments_size = get_int(small_segments + 4);
  files_size = get_int(small_files + 4);
  if (segments_size < 12)
    segments_size = 12;
  if (files_size < 12)
    files_size = 12;
  segments = (char *) calloc(1, (size_t) segments_size);
  files = (char *) calloc(1, (size_t) files_size);
  if (segments == NULL || files == NULL) {
    free(segments);
    free(files);
    return 1;
  }
  init_error(ec);
  do {
    QteRetrieveViewFile((void *) segments, (void *) &segments_size, (void *) files, (void *) &files_size,
                        (void *) "RVFN0100", (void *) &g_views[index].id, (void *) ec);
  } while (try_again(ec));
  if (ec->available > 0 || g_views[index].files != NULL) {      /* also if a handler has read them in the meantime */
    free(segments);
    free(files);
    return ec->available > 0;
  }
  g_views[index].segments = segments;
  g_views[index].segments_size = segments_size;
  g_views[index].files_size = files_size;
  g_views[index].files = files;     /* last: a handler can read them at any time */
  return 0;
}

static int segment_count(int index)
{
  int count = get_int(g_views[index].segments + 8);
  int max = (g_views[index].segments_size - 12) / 12;
  return count < max ? count : max;
}

/* File, first line in it and number of lines of a segment. The name is empty for text without a file. */
static void segment_info(int index, int segment, int *file, char *name, int *first, int *count)
{
  const char *entry = g_views[index].segments + 12 + segment * 12;
  const char *files = g_views[index].files;
  int         size = g_views[index].files_size;
  int         file_count = get_int(files + 8);

  *file = get_int(entry);
  *first = get_int(entry + 4);
  *count = get_int(entry + 8);
  name[0] = '\0';
  /* Index 0 is the first file, -1 is text without a file. The names follow the entries, */
  /* and their offsets count from there.                                                  */
  if (*file >= 0 && *file < file_count && 12 + file_count * 32 <= size) {
    int offset;
    int len;

    entry = files + 12 + *file * 32;
    offset = 12 + file_count * 32 + get_int(entry);
    len = get_int(entry + 4);
    if (offset >= 0 && len >= 0 && offset + len <= size) {
      if (memcmp(entry + 8, "RTVF0100", 8) == 0 && len >= 30) {
        char file_name[11];
        char lib[11];
        char member[11];
        from_api(file_name, files + offset, 10);
        from_api(lib, files + offset + 10, 10);
        from_api(member, files + offset + 20, 10);
        sprintf(name, "%s/%s/%s", lib, file_name, member);
      } else {
        from_api(name, files + offset, len < MAX_PATH_NAME - 1 ? len : MAX_PATH_NAME - 1);
      }
    }
  }
}

/* File of a line of a view, empty = not known */
static void file_of_line(int index, int line, char *name)
{
  int i;
  int file;
  int first;
  int count;

  for (i = 0; i < segment_count(index); i++) {
    segment_info(index, i, &file, name, &first, &count);
    if (line <= count)
      return;
    line -= count;
  }
  name[0] = '\0';
}

static int has_file(int index, const char *wanted)
{
  int  i;
  int  file;
  int  first;
  int  count;
  char name[MAX_PATH_NAME];

  for (i = 0; i < segment_count(index); i++) {
    segment_info(index, i, &file, name, &first, &count);
    if (strcmp(name, wanted) == 0)
      return 1;
  }
  return 0;
}

/*
 * A source view doesn't have the lines of copybooks and C headers if there is another view with them. But it has a
 * position for their statements: the line of /INCLUDE in RPG, any line in C (seen on 7.5). Does the other view show
 * the statement in a file that the first one doesn't have? It must also have the file of the first one: SQL programs
 * have a view of the source that the SQL precompiler has made, too.
 */
static int is_better_view(int view, int view_line, int other, int other_line)
{
  char         name[MAX_PATH_NAME];
  char         other_name[MAX_PATH_NAME];
  error_code_t ec;

  if (load_files(view, &ec) != 0 || load_files(other, &ec) != 0)
    return 0;
  file_of_line(view, view_line, name);
  file_of_line(other, other_line, other_name);
  return name[0] != '\0' && other_name[0] != '\0' && !has_file(view, other_name) && has_file(other, name);
}

/* Does the line of a view belong to another procedure than the statement it was found for? */
static int is_other_procedure(int view, int view_line, int statement, int statement_line)
{
  int          line = map_line(view, view_line, statement);
  int          number;
  int          type;
  char         proc[MAX_NAME];
  char         wanted[MAX_NAME];
  error_code_t ec;

  if (line <= 0 || line == statement_line || load_statements(statement, &ec) != 0
      || line > statement_count(statement) || statement_line > statement_count(statement))
    return 0;
  statement_info(statement, statement_line, &number, &type, wanted);
  statement_info(statement, line, &number, &type, proc);
  return strcmp(proc, wanted) != 0;
}

/* A line of an SQL procedure, function or trigger has statements of several procedures of its C program. That is no wrong line. */
static int is_sql_routine(int view)
{
  return strstr(g_views[view].desc, "SQL Object Processor") != NULL;
}

/* The SQL precompiler gives the compiler a temporary source, and deletes it. So nothing can read its text (seen on 7.5). */
static int is_deleted_source(int view, int line)
{
  char         name[MAX_PATH_NAME];
  error_code_t ec;

  if (load_files(view, &ec) != 0)
    return 0;
  file_of_line(view, line, name);
  return strncmp(name, "QTEMP/QSQLTEMP", 14) == 0 || strncmp(name, "/QSYS.LIB/QTEMP.LIB/QSQLTEMP", 28) == 0;
}

/* Best view for a stop position: source text first, then the listing. A deleted source only if there is nothing else */
static int find_stop_view(const char *pgm, const char *lib, const char *type, const char *module,
                          int statement_line, int *view_line)
{
  int          pass;
  int          i;
  int          count;
  int          statement;
  int          found = -1;
  int          deleted = -1;
  int          deleted_line = 0;
  error_code_t ec;

  add_program(pgm, lib, type, 0);
  load_views();
  count = g_view_count;

  for (pass = 0; pass < 2; pass++) {
    const char *wanted = pass == 0 ? "*TEXT" : "*LISTING";
    for (i = 0; i < count; i++) {
      int line;
      if (strcmp(g_views[i].view_type, wanted) != 0 || strcmp(g_views[i].module, module) != 0
          || strcmp(g_views[i].pgm, pgm) != 0 || strcmp(g_views[i].lib, lib) != 0
          || strcmp(g_views[i].type, type) != 0)
        continue;
      if (register_view(i, &ec) != 0)
        continue;
      statement = statement_view(i, &ec);
      if (statement < 0)
        continue;
      line = map_line(statement, statement_line, i);
      if (line <= 0)
        continue;
      if (pass == 0 && is_deleted_source(i, line)) {
        if (deleted < 0) {
          deleted = i;
          deleted_line = line;
        }
        continue;
      }
      if (pass == 1 || (found >= 0 && is_better_view(found, *view_line, i, line))) {
        *view_line = line;
        return i;
      }
      if (found < 0) {
        found = i;
        *view_line = line;
      }
    }
    /* C without a view that has the headers: the listing at least has the line of #include */
    if (found >= 0 && !(pass == 0 && !is_sql_routine(found) && (statement = statement_view(found, &ec)) >= 0
                        && is_other_procedure(found, *view_line, statement, statement_line)))
      return found;
  }
  if (found < 0 && deleted >= 0) {
    *view_line = deleted_line;
    return deleted;
  }
  return found;
}

/* Is a statement in a file that this source view doesn't have, but another one of the module? */
static int is_in_other_file(int view, int view_line, int statement, int statement_line)
{
  int          i;
  int          line;
  int          count = g_view_count;
  error_code_t ec;

  for (i = 0; i < count; i++) {
    if (i == view || strcmp(g_views[i].view_type, "*TEXT") != 0 || !same_module(&g_views[i], &g_views[view])
        || register_view(i, &ec) != 0)
      continue;
    line = map_line(statement, statement_line, i);
    if (line > 0 && is_better_view(view, view_line, i, line))
      return 1;
  }
  return 0;
}

/* The client knows the exact position of a call stack entry from STACK, and sends line:statement-line. 0 = not given */
static int exact_line(const char *field)
{
  const char *exact = strchr(field, ':');
  return exact != NULL ? atoi(exact + 1) : 0;
}

/*
 * View and line as the scope for variables. If the line of a call stack entry stands for several statements, for
 * example for all of a copybook, the debugger would take the first one, and the variables of its procedure. The
 * line of the statement view is always right.
 */
static void exact_scope(int *view, int *line, const char *field)
{
  int          statement;
  int          wanted = exact_line(field);
  int          i;
  error_code_t ec;

  if (wanted <= 0 && *view == g_stop_view && *line == g_stop_line)
    wanted = g_stop_scope;
  for (i = 0; i < g_frame_count && wanted <= 0; i++)
    if (g_frames[i].view == *view && g_frames[i].line == *line)
      wanted = g_frames[i].statement_line;
  if (wanted <= 0 || (statement = statement_view(*view, &ec)) < 0 || map_line(*view, *line, statement) == wanted)
    return;
  *view = statement;
  *line = wanted;
}

/* Procedures that the compilers add: not interesting in a call stack */
static int is_hidden_procedure(const char *proc)
{
  return strncmp(proc, "_QRNP_PEP", 9) == 0 || strcmp(proc, "_CL_PEP") == 0
      || strcmp(proc, "_C_pep") == 0 || strcmp(proc, "_Qln_pep") == 0 || strncmp(proc, "_CXX_PEP", 8) == 0;
}

/* Find the statement view of a module of a program or service program. -1 = no debug data */
static int find_statement_view(const char *pgm, const char *lib, const char *module, char *type)
{
  int          pass;
  int          i;
  error_code_t ec;

  for (pass = 0; pass < 2; pass++) {
    int program;
    strcpy(type, pass == 0 ? "*PGM" : "*SRVPGM");
    program = add_program(pgm, lib, type, 1);
    if (program < 0)
      return -1;
    if (!g_programs[program].loaded)
      load_program_views(program);
    for (i = 0; i < g_view_count; i++)
      if (strcmp(g_views[i].module, module) == 0 && strcmp(g_views[i].pgm, pgm) == 0
          && strcmp(g_views[i].lib, lib) == 0 && strcmp(g_views[i].type, type) == 0)
        return statement_view(i, &ec);
  }
  return -1;
}

/*
 * Is a name of the call stack the one of a statement view? They are different in C++:
 *
 *   next__5OrderFi    Order::next(int)
 *   __ct__5OrderFi    Order::Order(int)
 *   work__Fi          work(int)
 */
static int same_procedure(const char *stack, const char *proc)
{
  const char *end = strchr(proc, '(');
  const char *name = proc;
  const char *group = NULL;         /* class or namespace */
  const char *p;
  int         len;
  int         group_len = 0;
  char        wanted[MAX_NAME + 8];

  if (strcmp(stack, proc) == 0)
    return 1;
  if (end == NULL)
    return 0;
  for (p = proc; p + 1 < end; p++) {
    if (p[0] == ':' && p[1] == ':') {
      group = name;
      group_len = (int) (p - name);
      name = p + 2;
    }
  }
  len = (int) (end - name);
  if (group != NULL && len == group_len && memcmp(name, group, (size_t) len) == 0)
    strcpy(wanted, "__ct__");
  else if (group != NULL && len == group_len + 1 && memcmp(name + 1, group, (size_t) group_len) == 0)
    strcpy(wanted, "__dt__");
  else
    sprintf(wanted, "%.*s__", len, name);
  if (strncmp(stack, wanted, strlen(wanted)) != 0)
    return 0;
  if (group == NULL)
    return 1;
  p = stack + strlen(wanted);
  sprintf(wanted, "%d%.*s", group_len, group_len, group);
  return strstr(p, wanted) != NULL;
}

/* Fill in view and line of a call stack entry, and use the name of the procedure from the debug data */
static void locate_frame(frame_t *frame)
{
  char         type[11];
  char         proc[MAX_NAME];
  int          number;
  int          kind;
  int          line;
  int          found = 0;
  int          i;
  char         found_proc[MAX_NAME];
  error_code_t ec;

  frame->view = -1;
  frame->line = 0;
  frame->statement_view = -1;
  /* OPM: a line of a /COPY member has no statement number */
  if ((frame->module[0] != '\0' ? frame->statement : frame->instruction) <= 0 || strcmp(frame->lib, "QSYS") == 0)
    return;
  i = find_statement_view(frame->pgm, frame->lib, frame->module, type);
  if (i < 0 || load_statements(i, &ec) != 0)
    return;
  /* At the stop position, the number in the call stack can be the one of the next statement (seen on 7.5 at jump labels) */
  if (frame->is_position && g_stop_statement > 0 && g_stop_statement <= statement_count(i)) {
    statement_info(i, g_stop_statement, &number, &kind, found_proc);
    if (frame->module[0] == '\0' || same_procedure(frame->proc, found_proc))
      found = g_stop_statement;
  }
  if (found == 0 && frame->module[0] == '\0') {
    found = line_of_instruction(i, frame->instruction);
    strcpy(found_proc, frame->pgm);
  }
  for (line = found > 0 ? statement_count(i) + 1 : 1; line <= statement_count(i); line++) {
    statement_info(i, line, &number, &kind, proc);
    if (number != frame->statement || !same_procedure(frame->proc, proc))
      continue;
    if (found == 0) {
      found = line;
      strcpy(found_proc, proc);
    } else if (strcmp(proc, found_proc) != 0) {
      return;                       /* functions of C++ with other parameters: better no line than a wrong one */
    }
  }
  if (found == 0)
    return;
  strcpy(frame->proc, found_proc);
  frame->statement_view = i;
  frame->statement_line = found;
  frame->view = find_stop_view(frame->pgm, frame->lib, type, frame->module, found, &frame->line);
}

/* Name of the debugged job as the APIs want it: name, user, number. Returns 0 if it worked. */
static int api_job(char *qualified)
{
  char  parts[29];
  char *user;
  char *name;

  strcpy(parts, g_job);
  user = strchr(parts, '/');
  name = strrchr(parts, '/');
  if (user == NULL || user == name)
    return 1;
  *user++ = '\0';
  *name++ = '\0';
  to_api(qualified, name, 10);
  to_api(qualified + 10, user, 10);
  to_api(qualified + 20, parts, 6);
  return 0;
}

static int same_thread(const thread_t *a, const thread_t *b)
{
  return memcmp(a->id, b->id, sizeof(a->id)) == 0;
}

static int is_known(const thread_t *thread)
{
  static const thread_t none;
  return !same_thread(thread, &none);
}

/* A thread is written with 16 hex digits */
static void put_thread(line_t *line, const thread_t *thread)
{
  char text[17];

  text[0] = '\0';
  if (is_known(thread))
    sprintf(text, "%08X%08X", (unsigned) get_int(thread->id), (unsigned) get_int(thread->id + 4));
  put(line, text);
}

/*
 * List of the debugged threads, format THDL0100: number of threads at 16, offset at 12, length of
 * an entry at 20. An entry has the thread ID, and at 8 the flags current, initial and state.
 * The caller releases it. NULL = error.
 */
static char *read_threads(error_code_t *ec)
{
  char  all[8];
  char *buffer = NULL;
  int   size = 8192;
  int   count = -1;                 /* a special value, not a list */
  int   pass;

  to_api(all, "*ALL", 8);
  init_error(ec);
  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) size);
    if (grown == NULL)
      break;
    buffer = grown;
    memset(buffer, 0, (size_t) size);
    init_error(ec);
    do {
      QteRetrieveDebuggedThreads((void *) buffer, (void *) &size, (void *) "THDL0100", (void *) all,
                                 (void *) &count, (void *) ec);
    } while (try_again(ec));
    if (ec->available > 0)
      break;
    if (get_int(buffer + 4) <= size)
      return buffer;
    size = get_int(buffer + 4);
  }
  free(buffer);
  return NULL;
}

/* The thread that a pause has stopped */
static void find_current_thread(thread_t *thread)
{
  error_code_t ec;
  char        *list = read_threads(&ec);
  int          i;

  memset(thread, 0, sizeof(*thread));
  if (list == NULL)
    return;
  for (i = 0; i < get_int(list + 16); i++) {
    const char *entry = list + get_int(list + 12) + i * get_int(list + 20);
    if (entry[8] == '1')
      memcpy(thread->id, entry, sizeof(thread->id));
  }
  free(list);
}

/* EVAL, STEP and WATCH work in the current thread. Returns 0 if it worked. */
static int use_thread(const thread_t *thread, error_code_t *ec)
{
  init_error(ec);
  if (!is_known(thread) || same_thread(thread, &g_thread))
    return 0;
  do {
    QteChangeCurrentThread((void *) thread->id, (void *) ec);
  } while (try_again(ec));
  if (ec->available > 0)
    return 1;
  g_thread = *thread;
  return 0;
}

/* Read the call stack of a thread into g_frames, without views. Returns 0 if it worked. */
static int read_stack(const thread_t *thread, error_code_t *ec)
{
  char  job[56];
  int   initial_thread = 2;
  int   is_position = g_stop_pgm[0] != '\0' && (same_thread(thread, &g_stop_thread) || !is_known(thread));
  int   size = 65536;
  int   pass;
  int   count;
  int   first = 0;
  int   offset;
  int   i;
  char *buffer = NULL;

  g_frame_count = 0;
  init_error(ec);
  memset(job, 0, sizeof(job));
  if (api_job(job) != 0)
    return 1;
  memset(job + 26, ' ', 16);
  if (is_known(thread))
    memcpy(job + 48, thread->id, sizeof(thread->id));
  else
    memcpy(job + 44, &initial_thread, sizeof(int));

  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) size);
    if (grown == NULL) {
      free(buffer);
      return 1;
    }
    buffer = grown;
    memset(buffer, 0, (size_t) size);
    init_error(ec);
    QWVRCSTK(buffer, &size, "CSTK0100", job, "JIDF0100", ec);
    if (ec->available > 0) {
      free(buffer);
      return 1;
    }
    if (get_int(buffer + 4) <= size)
      break;
    size = get_int(buffer + 4);
  }

  /* The entries above the stop position belong to the debugger or to the handling of an error */
  count = get_int(buffer + 16);
  for (pass = 0; pass < 2; pass++) {
    offset = get_int(buffer + 12);
    for (i = 0; i < count && offset > 0 && offset + 58 <= size; i++) {
      const char *entry = buffer + offset;
      char        pgm[11];
      char        module[11];

      from_api(pgm, entry + 24, 10);
      from_api(module, entry + 48, 10);
      if (pass == 0) {
        if (is_position && strcmp(pgm, g_stop_pgm) == 0 && strcmp(module, g_stop_module) == 0)
          break;
        if (!is_position && strncmp(pgm, "QTE", 3) != 0)
          break;
      } else if (i >= first && g_frame_count < MAX_FRAMES) {
        frame_t *frame = &g_frames[g_frame_count];
        int      len = get_int(entry + 16);
        char     number[11];

        memset(frame, 0, sizeof(*frame));
        frame->view = -1;
        frame->statement_view = -1;
        strcpy(frame->pgm, pgm);
        from_api(frame->lib, entry + 34, 10);
        strcpy(frame->module, module);
        if (module[0] == '\0')          /* OPM: as in statement_info */
          strcpy(frame->proc, pgm);
        frame->instruction = get_int(entry + 44);
        if (get_int(entry + 12) > 0 && len > 0)
          from_api(frame->proc, entry + get_int(entry + 12), len < MAX_NAME - 1 ? len : MAX_NAME - 1);
        if (get_int(entry + 8) > 0) {
          from_api(number, entry + get_int(entry + 4), 10);
          frame->statement = atoi(number);
        }
        frame->depth = count - i;
        frame->is_position = is_position && i == first;
        g_frame_count++;
      }
      if (get_int(entry) <= 0)
        break;
      offset += get_int(entry);
    }
    if (pass == 0)
      first = i < count ? i : 0;
  }
  free(buffer);
  return 0;
}
