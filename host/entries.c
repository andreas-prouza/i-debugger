/* Part of idbg.c: commands for service entry points */

/* SEPSTART type program: prepare a service entry point. The job that uses it is debugged by a second host program. */
static void cmd_start_service_entry(int id, char f[][MAX_FIELD])
{
  char         command[256];
  char         handler[20];
  error_code_t ec;

  if (g_attached || g_service_entry) {
    send_error(id, "", "Already debugging");
    return;
  }
  sprintf(command, "STRDBG %s(%.21s) DSPMODSRC(*NO) OPMSRC(*YES) UPDPROD(*YES) SRCDBGPGM(%s/" PROGRAM_NAME ")",
          strcmp(f[2], "*SRVPGM") == 0 ? "SRVPGM" : "PGM", f[3], g_own_lib);
  if (run_cl(command, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  g_service_entry = 1;
  start_source_debug(1);
  to_api(handler, PROGRAM_NAME, 10);
  to_api(handler + 10, g_own_lib, 10);
  init_error(&ec);
  do {
    QteRegSrvEntPntStpHdlr((void *) handler, (void *) &ec);
  } while (try_again(&ec));
  if (ec.available > 0)
    send_api_error(id, &ec);
  else
    send_ok(id);
}

typedef struct {
  int  view;
  int  line;
  int  rank;          /* 0 = most likely the main procedure */
  char proc[MAX_NAME];
} procedure_t;

static procedure_t g_procedures[MAX_PROCEDURES];

/*
 * Find the procedures of all programs, or only one name, each with its first statement. The view is the one a stop
 * there has. If no view has the lines of its copybook, their line belongs to another procedure. Then it is the
 * statement view, which is always right.
 */
static int find_procedures(const char *name)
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
  for (i = 0; i < count; i++) {
    int    statement;
    int    view;
    view_t wanted = g_views[i];             /* a handler can add views and move the list */
    if (strcmp(g_views[i].view_type, "*TEXT") != 0 && strcmp(g_views[i].view_type, "*LISTING") != 0)
      continue;
    if (register_view(i, &ec) != 0 || (statement = statement_view(i, &ec)) < 0 || load_statements(statement, &ec) != 0)
      continue;
    for (line = 1; line <= statement_count(statement) && found < MAX_PROCEDURES; line++) {
      int view_line;
      statement_info(statement, line, &number, &type, proc);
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
      found++;
    }
  }
  return found;
}

/*
 * ENTRY procedure: view and line of its first statement, its name and the type of the view. Several modules can have
 * a local procedure of this name, so each one is a data line. The answer has the first one.
 * Without a name: the main procedure. In RPG, CL and COBOL it usually has the name of the module,
 * in C it is main. RPG allows any name, and no API tells it: then the client has to choose.
 */
static void cmd_entry(int id, char f[][MAX_FIELD])
{
  int    found = find_procedures(f[2]);
  int    chosen = found > 0 && (found == 1 || f[2][0] != '\0') ? 0 : -1;
  int    is_known = 0;
  int    rank;
  int    i;
  char   text[600];
  line_t line;

  /* Not the main procedure of an additional program, unless the program itself has no debug data */
  for (i = 0; i < found; i++)
    is_known |= strcmp(g_views[g_procedures[i].view].pgm, g_main_pgm) == 0;
  for (rank = 0; rank < 4 && chosen < 0; rank++) {
    int count = 0;
    for (i = 0; i < found; i++) {
      if (g_procedures[i].rank == rank && (!is_known || strcmp(g_views[g_procedures[i].view].pgm, g_main_pgm) == 0)) {
        chosen = i;
        count++;
      }
    }
    if (count > 1) {
      chosen = -1;
      break;
    }
  }
  if (found == 0) {
    send_error(id, "", f[2][0] != '\0' ? "This procedure was not found, or it has no debug data" : "The program has no debug data");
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
    begin(&line, "D", id);
    put_int(&line, g_procedures[i].view);
    put_int(&line, g_procedures[i].line);
    put(&line, g_procedures[i].proc);
    put(&line, g_views[g_procedures[i].view].view_type);
    send_line(&line);
  }
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, g_procedures[chosen].view);
  put_int(&line, g_procedures[chosen].line);
  put(&line, g_procedures[chosen].proc);
  put(&line, g_views[g_procedures[chosen].view].view_type);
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
  sprintf(command, "SBREAK %d USER %.10s", atoi(f[3]), f[4]);
  /* The debugger doesn't know SBREAK for OPM programs (seen on 7.5) */
  if (g_views[index].module[0] == '\0') {
    result = submit_command(index, command, &size, &ec);
    if (result == NULL)
      send_error(id, "", "IBM i has no service entry points for OPM programs. Use one in an ILE program that calls it, or attach to the job");
  } else {
    result = debug_command(id, index, command, &size);
  }
  if (result != NULL) {
    free(result);
    g_caught = 0;
    send_ok(id);
  }
}
