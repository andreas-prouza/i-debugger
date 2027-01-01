/* Part of idbg.c: commands for service entry points */

/* Index of a program by its type and its name LIBRARY/PROGRAM. -1 = it is not known */
static int find_program(const char *type, const char *name)
{
  int  i;
  char other[22];

  for (i = 0; i < g_program_count; i++) {
    sprintf(other, "%s/%s", g_programs[i].lib, g_programs[i].pgm);
    if (strcmp(other, name) == 0 && strcmp(g_programs[i].type, type) == 0)
      return i;
  }
  return -1;
}

/* One debug session for all service entry points of this program. Returns 0 if it worked */
static int start_entry_session(error_code_t *ec)
{
  char command[160];
  char handler[20];

  if (g_service_entry)
    return 0;
  sprintf(command, "STRDBG PGM(*NONE) DSPMODSRC(*NO) OPMSRC(*YES) UPDPROD(*YES) SRCDBGPGM(%s/" PROGRAM_NAME ")", g_own_lib);
  if (run_cl(command, ec) != 0)
    return 1;
  g_service_entry = 1;
  start_source_debug(1);
  to_api(handler, PROGRAM_NAME, 10);
  to_api(handler + 10, g_own_lib, 10);
  init_error(ec);
  do {
    QteRegSrvEntPntStpHdlr((void *) handler, (void *) ec);
  } while (try_again(ec));
  return ec->available > 0;
}

/*
 * SEPSTART type program: prepare a service entry point. The job that uses it is debugged by a second host program. This
 * one can wait for several programs, but only for one entry of each: IBM i only tells the program of a caught job. The
 * same program again: it was compiled, or it gets another entry.
 */
static void cmd_start_service_entry(int id, char f[][MAX_FIELD])
{
  const char  *name = strchr(f[3], '/');
  char         lib[11];
  int          index;
  error_code_t ec;

  if (g_attached) {
    send_error(id, "", "Already debugging");
    return;
  }
  if (name == NULL || name - f[3] > 10 || strlen(name + 1) > 10 || strlen(f[2]) > 10) {
    send_error(id, "", "The program must be LIBRARY/PROGRAM");
    return;
  }
  sprintf(lib, "%.*s", (int) (name - f[3]), f[3]);
  if (start_entry_session(&ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  index = find_program(f[2], f[3]);
  if (index < 0)
    index = add_program(name + 1, lib, f[2], 1);
  if (index < 0) {
    send_error(id, "", "Not enough storage");
    return;
  }
  g_programs[index].is_entry = 0;
  forget_program_views(index);
  if (read_program_views(index, &ec) != 0) {
    g_programs[index].loaded = 1;
    if (ec.available > 0)
      send_api_error(id, &ec);
    else
      send_error(id, "", "Not enough storage");
    return;
  }
  g_entry = index;
  send_ok(id);
}

/* SEPEND type program: its service entry point is not needed any more. The others still wait */
static void cmd_end_service_entry(int id, char f[][MAX_FIELD])
{
  int index = find_program(f[2], f[3]);

  if (index >= 0) {
    g_programs[index].is_entry = 0;
    forget_program_views(index);
    g_programs[index].loaded = 1;
  }
  send_ok(id);
}

/* SEPNEXT type program: catch one more job. Without a program: for all */
static void cmd_next_service_entry(int id, char f[][MAX_FIELD])
{
  int i;

  for (i = 0; i < g_program_count; i++)
    if (f[2][0] == '\0' || i == find_program(f[2], f[3]))
      g_programs[i].is_caught = 0;
  send_ok(id);
}

typedef struct {
  int  view;
  int  line;
  int  rank;          /* 0 = most likely the main procedure */
  int  statement;     /* the statement view, and its line where a call starts. 0 = there is none */
  int  call;
  char proc[MAX_NAME];
} procedure_t;

static procedure_t g_procedures[MAX_PROCEDURES];
/* The module has a main procedure with any name: RPG with MAIN(...) has this procedure, and not one for the module */
static int         g_has_main_name;

/* Is it a view of the program that is debugged, not of an additional one? */
static int is_main_view(const view_t *view)
{
  if (g_entry >= 0)
    return is_view_of(view, &g_programs[g_entry]);
  return strcmp(view->type, "*PGM") == 0 && (g_main_pgm[0] == '\0' || strcmp(view->pgm, g_main_pgm) == 0);
}

/* The module where the program starts. Empty: IBM i doesn't tell it, for example for an OPM program */
static void find_entry_module(char *module)
{
  char         info[536];
  char         qualified[20];
  int          size = (int) sizeof(info);
  int          i;
  error_code_t ec;

  module[0] = '\0';
  load_views();
  for (i = 0; i < g_view_count && !is_main_view(&g_views[i]); i++)
    ;
  if (i == g_view_count || g_views[i].module[0] == '\0')
    return;
  to_api(qualified, g_views[i].pgm, 10);
  to_api(qualified + 10, g_views[i].lib, 10);
  memset(info, 0, sizeof(info));
  init_error(&ec);
  QCLRPGMI(info, &size, "PGMI0100", qualified, &ec);
  if (ec.available == 0 && get_int(info) >= 358)
    from_api(module, info + 348, 10);
}

/*
 * The line of the statement view where a call of this procedure starts: before its first statement, and only once per
 * call, also if that is the head of a loop. In CL and OPM RPG, it is the start of the program. C has none: 0.
 */
static int find_call_line(int statement, int first)
{
  int  line;
  int  number;
  int  type;
  char proc[MAX_NAME];
  char other[MAX_NAME];

  statement_info(statement, first, &number, &type, proc);
  for (line = first - 1; line >= 1; line--) {
    statement_info(statement, line, &number, &type, other);
    if (strcmp(proc, other) == 0 && (type == STMT_PROC_ENTRY || (type == STMT_BLOCK && line == 1)))
      return line;
  }
  return 0;
}

/*
 * Find the procedures of all programs, or only one name, each with its first statement. The view is the one a stop
 * there has. If no view has the lines of its copybook, their line belongs to another procedure. Then it is the
 * statement view, which is always right. With a module: only those of this module of the program itself.
 */
static int find_procedures(const char *name, const char *module)
{
  int          found = 0;
  int          count;
  int          i;
  int          k;
  int          line;
  int          number;
  int          type;
  char         proc[MAX_NAME];
  error_code_t ec;

  load_views();
  count = g_view_count;
  g_has_main_name = 0;
  for (i = 0; i < count; i++) {
    int    statement;
    int    view;
    view_t wanted = g_views[i];             /* a handler can add views and move the list */
    if (strcmp(g_views[i].view_type, "*TEXT") != 0 && strcmp(g_views[i].view_type, "*LISTING") != 0)
      continue;
    if (g_entry >= 0 && !is_main_view(&g_views[i]))      /* of another service entry point */
      continue;
    if (module[0] != '\0' && (!is_main_view(&g_views[i]) || strcmp(g_views[i].module, module) != 0))
      continue;
    if (register_view(i, &ec) != 0 || (statement = statement_view(i, &ec)) < 0 || load_statements(statement, &ec) != 0)
      continue;
    for (line = 1; line <= statement_count(statement) && found < MAX_PROCEDURES; line++) {
      int view_line;
      statement_info(statement, line, &number, &type, proc);
      g_has_main_name = g_has_main_name || strcmp(proc, "_QRNI_GLOBAL") == 0;
      if (!is_code(type) || strncmp(proc, "_QRN", 4) == 0 || is_hidden_procedure(proc)
          || (name[0] != '\0' && strcmp(proc, name) != 0))
        continue;
      /* A module can have several views */
      for (k = 0; k < found; k++)
        if (strcmp(g_procedures[k].proc, proc) == 0 && same_module(&g_views[g_procedures[k].view], &g_views[i]))
          break;
      if (k < found)
        continue;
      view = find_stop_view(wanted.pgm, wanted.lib, wanted.type, wanted.module, line, &view_line);
      if (view < 0)
        continue;
      if (is_other_procedure(view, view_line, statement, line)) {
        view = statement;
        view_line = line;
      }
      g_procedures[found].view = view;
      g_procedures[found].line = view_line;
      g_procedures[found].rank = strcmp(proc, "main") == 0 ? 2 : strcmp(proc, g_views[i].module) != 0 ? 3
                               : strcmp(proc, g_views[i].pgm) == 0 ? 0 : 1;
      strcpy(g_procedures[found].proc, proc);
      g_procedures[found].statement = statement;
      g_procedures[found].call = find_call_line(statement, line);
      found++;
    }
  }
  return found;
}

/* Is it the word at this place, in upper or lower case, and not a part of another one? */
static int is_word_at(const char *text, int len, int at, const char *word)
{
  int size = (int) strlen(word);
  int i;

  if (at + size > len || (at > 0 && (isalnum((unsigned char) text[at - 1]) || text[at - 1] == '_')))
    return 0;
  for (i = 0; i < size; i++)
    if (toupper((unsigned char) text[at + i]) != word[i])
      return 0;
  return at + size == len || (!isalnum((unsigned char) text[at + size]) && text[at + size] != '_');
}

/*
 * The name in MAIN(...) of a control statement in this line: CTL-OPT, or H in the column 6. In a listing, there are
 * numbers before it, and the columns 1 to 5 of a source can have anything. Is open: a CTL-OPT of a line before has not
 * ended yet. Returns 0 if there is none.
 */
static int main_name_in(const char *text, int len, int *is_open, char *name)
{
  int start = 0;
  int column = 5;
  int has_number = 0;
  int is_text = 0;
  int i;
  int n;

  while (start < len && (text[start] == ' ' || isdigit((unsigned char) text[start]))) {
    has_number = has_number || text[start] != ' ';
    start++;
  }
  while (column < len && text[column] == ' ')
    column++;
  if (!*is_open) {
    int is_header = column == 5 && column + 1 < len && toupper((unsigned char) text[5]) == 'H' && text[6] != '*';
    *is_open = is_word_at(text, len, start, "CTL-OPT") || is_word_at(text, len, column, "CTL-OPT");
    /* In a listing, the columns are at another place */
    if (has_number && start + 1 < len && toupper((unsigned char) text[start]) == 'H' && text[start + 1] == ' ')
      is_header = 1;
    if (!*is_open && !is_header)
      return 0;
  }
  for (i = start; i < len; i++) {
    if (text[i] == '\'')
      is_text = !is_text;
    if (is_text)
      continue;
    if (text[i] == '/' && i + 1 < len && text[i + 1] == '/')
      return 0;
    if (text[i] == ';') {
      *is_open = 0;
      return 0;
    }
    if (!is_word_at(text, len, i, "MAIN"))
      continue;
    for (n = i + 4; n < len && text[n] == ' '; n++)
      ;
    if (n == len || text[n] != '(')
      continue;
    for (n++; n < len && text[n] == ' '; n++)
      ;
    for (i = 0; n < len && text[n] != ' ' && text[n] != ')' && i < MAX_NAME - 1; n++)
      name[i++] = (char) toupper((unsigned char) text[n]);
    name[i] = '\0';
    for (; n < len; n++)
      if (text[n] == ';')
        *is_open = 0;
    return i > 0;
  }
  return 0;
}

/* Find the main procedure of an RPG module with MAIN(...) in its source: an index of g_procedures, -1 = not found */
static int find_named_main(int found, const char *module)
{
  int          size = 16 + TEXT_CHUNK * TEXT_WIDTH;
  int          count = g_view_count;
  int          i;
  int          k;
  int          start;
  char         name[MAX_NAME];
  char        *buffer = (char *) malloc((size_t) size);
  error_code_t ec;

  for (i = 0; i < count && buffer != NULL; i++) {
    int is_open = 0;
    int skip = strcmp(g_views[i].view_type, "*TEXT") == 0 ? 12 : 0;      /* sequence number */
    if (!is_main_view(&g_views[i]) || strcmp(g_views[i].module, module) != 0 || strcmp(g_views[i].view_type, "*STATEMENT") == 0
        || register_view(i, &ec) != 0)
      continue;
    /* It is at the start of the source. The names only have letters that all CCSIDs of the job have at the same place */
    for (start = 1; start <= g_views[i].lines && start <= MAX_CONTROL_LINES; ) {
      int lines;
      int width;
      if (read_lines(i, start, buffer, size, g_job_ccsid, &ec) != 0 || (lines = get_int(buffer + 8)) <= 0)
        break;
      width = get_int(buffer + 12);
      for (k = 0; k < lines && 16 + (k + 1) * width <= size; k++) {
        int p;
        if (width <= skip || !main_name_in(buffer + 16 + k * width + skip, text_length(buffer + 16 + k * width + skip, width - skip), &is_open, name))
          continue;
        for (p = 0; p < found; p++)
          if (strcmp(g_procedures[p].proc, name) == 0) {
            free(buffer);
            return p;
          }
      }
      start += lines;
    }
  }
  free(buffer);
  return -1;
}

/* Is it a procedure of the program itself? If that has no debug data (not is_known), those of all others count */
static int is_of_main(int i, int is_known)
{
  return !is_known || is_main_view(&g_views[g_procedures[i].view]);
}

/* The fields of a procedure in the answer to ENTRY */
static void put_procedure(line_t *line, int i)
{
  const procedure_t *found = &g_procedures[i];

  put_int(line, found->view);
  put_int(line, found->line);
  put(line, found->proc);
  put(line, g_views[found->view].view_type);
  if (found->call > 0) {
    put_int(line, found->statement);
    put_int(line, found->call);
  }
}

/*
 * ENTRY procedure: view and line of its first statement, its name and the type of the view, and if there is one, view
 * and line where a call starts, see find_call_line. Several modules can have
 * a local procedure of this name, so each one is a data line. The answer has the first one.
 * Without a name: the main procedure. IBM i only tells its module. In RPG, CL and COBOL it usually has the name of
 * the module, in C it is main. RPG allows any name with MAIN: it is in the source, see find_named_main. If that can't be
 * read, the client has to choose.
 * The name * stands for all procedures that can be the main one, one data line for each. If the module of the main
 * procedure has no debug data, these are all procedures of the program.
 */
static void cmd_entry(int id, char f[][MAX_FIELD])
{
  int    is_all = strcmp(f[2], "*") == 0;
  int    is_name = f[2][0] != '\0' && !is_all;
  int    found = 0;
  int    chosen;
  int    is_known = 0;
  int    is_missing = 0;          /* the module of the main procedure has no debug data */
  int    rank;
  int    i;
  char   module[11];
  char   text[600];
  line_t line;

  module[0] = '\0';
  if (!is_name)
    find_entry_module(module);
  if (module[0] != '\0')
    found = find_procedures("", module);
  if (found == 0) {
    is_missing = module[0] != '\0';
    found = find_procedures(is_name ? f[2] : "", "");
  }
  chosen = found > 0 && (found == 1 || is_name) ? 0 : -1;
  if (chosen < 0 && !is_all && module[0] != '\0' && !is_missing && g_has_main_name)
    chosen = find_named_main(found, module);
  /* Not the main procedure of an additional program, unless the program itself has no debug data */
  for (i = 0; i < found; i++)
    is_known |= is_main_view(&g_views[g_procedures[i].view]);
  /* The names only help if the main procedure can be one of these */
  for (rank = 0; rank < 4 && chosen < 0 && !(is_missing && is_known); rank++) {
    int count = 0;
    for (i = 0; i < found && !is_all; i++) {
      if (g_procedures[i].rank == rank && is_of_main(i, is_known)) {
        chosen = i;
        count++;
      }
    }
    if (count > 1) {
      chosen = -1;
      break;
    }
  }
  for (i = 0; i < found && is_all && chosen < 0; i++)
    if (is_of_main(i, is_known))
      chosen = i;
  if (found == 0) {
    send_error(id, "", is_name ? "This procedure was not found, or it has no debug data" : "The program has no debug data");
    return;
  }
  if (chosen < 0) {
    strcpy(text, "The main procedure is not known. Enter the name of the procedure:");
    for (i = 0; i < found && strlen(text) + strlen(g_procedures[i].proc) + 8 < sizeof(text); i++)
      sprintf(text + strlen(text), "%s %s", i > 0 ? "," : "", g_procedures[i].proc);
    if (i < found)
      strcat(text, ", ...");
    send_error(id, "", text);
    return;
  }
  for (i = 0; i < found && f[2][0] != '\0'; i++) {
    if (is_all && !is_of_main(i, is_known))
      continue;
    begin(&line, "D", id);
    put_procedure(&line, i);
    send_line(&line);
  }
  begin(&line, "R", id);
  put(&line, "OK");
  put_procedure(&line, chosen);
  send_line(&line);
}

/*
 * SEP view line user: catch the next job of this user that comes to this line.
 * No condition here: IBM i accepts SBREAK ... WHEN, but then the job waits forever and the handler
 * is not called (seen on 7.5). The client uses a breakpoint with a condition in the caught job.
 */
static void cmd_service_entry(int id, char f[][MAX_FIELD])
{
  int          index;
  int          program;
  int          size;
  char         command[64];
  char        *result;
  error_code_t ec;

  if (!valid_view(id, f[2], &index))
    return;
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  for (program = 0; program < g_program_count && !is_view_of(&g_views[index], &g_programs[program]); program++)
    ;
  if (program == g_program_count) {
    send_error(id, "", "Unknown view");
    return;
  }
  /* Before: a job can come at once */
  g_programs[program].is_caught = 0;
  g_programs[program].is_entry = 1;
  sprintf(command, "SBREAK %d USER %.10s", atoi(f[3]), f[4]);
  /* The debugger doesn't know SBREAK for OPM programs (seen on 7.5) */
  if (g_views[index].module[0] == '\0') {
    result = submit_command(index, command, &size, &ec);
    if (result == NULL)
      send_error(id, "", "IBM i has no service entry points for OPM programs. Use one in an ILE program that calls it, or attach to the job");
  } else {
    result = debug_command(id, index, command, &size);
  }
  if (result == NULL) {
    g_programs[program].is_entry = 0;
    return;
  }
  free(result);
  send_ok(id);
}
