/* Part of idbg.c: programs, views, statements, threads and call stack */

/* ------------------------------------------------------------------ */
/* Programs and views                                                  */
/* ------------------------------------------------------------------ */

/* Returns the index of the program, -1 = not enough storage */
static int add_program(const char *pgm, const char *lib, const char *type, int optional)
{
  int        i;
  program_t *grown;

  for (i = 0; i < g_program_count; i++)
    if (strcmp(g_programs[i].pgm, pgm) == 0 && strcmp(g_programs[i].lib, lib) == 0
        && strcmp(g_programs[i].type, type) == 0)
      return i;

  grown = (program_t *) realloc(g_programs, sizeof(program_t) * (size_t) (g_program_count + 1));
  if (grown == NULL)
    return -1;
  g_programs = grown;
  memset(&g_programs[g_program_count], 0, sizeof(program_t));
  strcpy(g_programs[g_program_count].pgm, pgm);
  strcpy(g_programs[g_program_count].lib, lib);
  strcpy(g_programs[g_program_count].type, type);
  g_programs[g_program_count].optional = optional;
  return g_program_count++;
}

static view_t *append_view(void)
{
  view_t *grown = (view_t *) realloc(g_views, sizeof(view_t) * (size_t) (g_view_count + 1));

  if (grown == NULL)
    return NULL;
  g_views = grown;
  memset(&g_views[g_view_count], 0, sizeof(view_t));
  return &g_views[g_view_count++];
}

/* Read the list of modules and views of a program (format VEWL0100) */
static void load_program_views(program_t *program)
{
  char         qualified[20];
  char         type[10];
  char         returned_lib[10];
  char         small[8];
  char        *buffer;
  int          size = 8;
  int          count;
  int          i;
  error_code_t ec;

  to_api(qualified, program->pgm, 10);
  to_api(qualified + 10, program->lib, 10);
  to_api(type, program->type, 10);

  init_error(&ec);
  QteRetrieveModuleViews((void *) small, (void *) &size, (void *) "VEWL0100", (void *) qualified,
                         (void *) type, (void *) "*ALL      ", (void *) returned_lib, (void *) &ec);
  if (ec.available > 0) {
    if (program->optional)
      program->loaded = 1;            /* don't try it at every stop */
    else
      log_api_error("Views of the program can't be read", &ec);
    return;
  }

  size = get_int(small + 4);
  buffer = (char *) calloc(1, (size_t) size);
  if (buffer == NULL)
    return;
  init_error(&ec);
  QteRetrieveModuleViews((void *) buffer, (void *) &size, (void *) "VEWL0100", (void *) qualified,
                         (void *) type, (void *) "*ALL      ", (void *) returned_lib, (void *) &ec);
  if (ec.available > 0) {
    log_api_error("Views of the program can't be read", &ec);
    free(buffer);
    return;
  }

  count = get_int(buffer + 8);
  for (i = 0; i < count && 12 + (i + 1) * 124 <= size; i++) {
    const char *entry = buffer + 12 + i * 124;
    view_t     *view = append_view();
    if (view == NULL)
      break;
    strcpy(view->pgm, program->pgm);
    from_api(view->lib, returned_lib, 10);
    strcpy(view->type, program->type);
    from_api(view->module, entry, 10);
    from_api(view->view_type, entry + 10, 10);
    memcpy(view->compiler, entry + 20, 20);
    from_api(view->desc, entry + 63, 50);
    view->number = get_int(entry + 116);
  }
  program->loaded = 1;
  free(buffer);
}

static void load_views(void)
{
  int i;
  for (i = 0; i < g_program_count; i++)
    if (!g_programs[i].loaded)
      load_program_views(&g_programs[i]);
}

/* Views are registered when they are needed for the first time. Returns 0 if it worked. */
static int register_view(int index, error_code_t *ec)
{
  view_t *view = &g_views[index];
  char    qualified[20];
  char    type[10];
  char    module[10];
  char    returned_lib[10];
  char    timestamp[13];
  int     id = 0;
  int     lines = 0;
  int     number = view->number;

  init_error(ec);
  if (view->id != 0)
    return 0;
  if (strcmp(view->view_type, "*STATEMENT") == 0)
    number = -1;
  to_api(qualified, view->pgm, 10);
  to_api(qualified + 10, view->lib, 10);
  to_api(type, view->type, 10);
  to_api(module, view->module, 10);
  QteRegisterDebugView((void *) &id, (void *) &lines, (void *) returned_lib, (void *) timestamp,
                       (void *) qualified, (void *) type, (void *) module, (void *) &number, (void *) ec);
  if (ec->available > 0)
    return 1;
  view->id = id;
  view->lines = lines;
  return 0;
}

static int same_module(const view_t *a, const view_t *b)
{
  return strcmp(a->module, b->module) == 0 && strcmp(a->pgm, b->pgm) == 0
      && strcmp(a->lib, b->lib) == 0 && strcmp(a->type, b->type) == 0;
}

/* Index of the statement view that belongs to a view, registered. -1 = not available */
static int statement_view(int index, error_code_t *ec)
{
  int     i;
  view_t *added;
  view_t  model = g_views[index];

  for (i = 0; i < g_view_count; i++)
    if (strcmp(g_views[i].view_type, "*STATEMENT") == 0 && same_module(&g_views[i], &model))
      return register_view(i, ec) == 0 ? i : -1;

  added = append_view();
  if (added == NULL)
    return -1;
  *added = model;
  added->id = 0;
  added->statements = NULL;
  strcpy(added->view_type, "*STATEMENT");
  return register_view(g_view_count - 1, ec) == 0 ? g_view_count - 1 : -1;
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
  QteMapViewPosition((void *) buffer, (void *) &size, (void *) &g_views[from].id, (void *) &line,
                     (void *) &column, (void *) &g_views[to].id, (void *) &ec);
  if (ec.available > 0 || get_int(buffer + 8) < 1)
    return 0;
  return get_int(buffer + 12);
}

/* Best view for a stop position: source text first, then the listing */
static int find_stop_view(const char *pgm, const char *lib, const char *type, const char *module,
                          int statement_line, int *view_line)
{
  int          pass;
  int          i;
  int          count;
  int          statement;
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
      if (line > 0) {
        *view_line = line;
        return i;
      }
    }
  }
  return -1;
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
    QteRetrieveStatementView((void *) buffer, (void *) &size, (void *) &g_views[index].id,
                             (void *) &first, (void *) &all, (void *) ec);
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

/* Number, type and procedure of a line of a statement view, the lines start with 1 */
static void statement_info(int index, int line, int *number, int *type, char *proc)
{
  const char *b = g_views[index].statements;
  const char *entry = b + get_int(b + 8) + (line - 1) * get_int(b + 16);
  const char *info = b + get_int(entry + 8);
  int         len = get_int(info + 12);

  *number = get_int(entry);
  *type = get_int(entry + 4);
  from_api(proc, b + get_int(info + 8), len < MAX_NAME - 1 ? len : MAX_NAME - 1);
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
      load_program_views(&g_programs[program]);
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
  if (frame->module[0] == '\0' || frame->statement <= 0 || strcmp(frame->lib, "QSYS") == 0)
    return;
  i = find_statement_view(frame->pgm, frame->lib, frame->module, type);
  if (i < 0 || load_statements(i, &ec) != 0)
    return;
  for (line = 1; line <= statement_count(i); line++) {
    statement_info(i, line, &number, &kind, proc);
    if (number != frame->statement || !same_procedure(frame->proc, proc))
      continue;
    if (found == 0 || (frame->is_position && line == g_stop_statement)) {
      found = line;
      strcpy(found_proc, proc);
    } else if (strcmp(proc, found_proc) != 0 && !(frame->is_position && found == g_stop_statement)) {
      return;                       /* functions of C++ with other parameters: better no line than a wrong one */
    }
  }
  if (found == 0)
    return;
  strcpy(frame->proc, found_proc);
  frame->statement_view = i;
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
    QteRetrieveDebuggedThreads((void *) buffer, (void *) &size, (void *) "THDL0100", (void *) all,
                               (void *) &count, (void *) ec);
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
  QteChangeCurrentThread((void *) thread->id, (void *) ec);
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
