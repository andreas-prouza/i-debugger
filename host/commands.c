/* Part of idbg.c: commands for programs, sources and breakpoints */

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/* A view is given by its index, or as *TEXT for the first source view */
static int valid_view(int id, const char *field, int *index)
{
  if (strcmp(field, "*TEXT") == 0) {
    load_views();
    for (*index = 0; *index < g_view_count; (*index)++)
      if (strcmp(g_views[*index].view_type, "*TEXT") == 0)
        return 1;
  } else {
    *index = atoi(field);
  }
  if (*index >= 0 && *index < g_view_count && g_views[*index].pgm[0] != '\0')
    return 1;
  send_error(id, "", "Unknown view");
  return 0;
}

/* The thread of a command, as in put_thread. Empty: the one that has stopped. Reports errors. */
static int valid_thread(int id, const char *field, thread_t *thread)
{
  error_code_t ec;

  *thread = g_stop_thread;
  if (strlen(field) == 16) {
    char     part[9];
    unsigned value;
    int      i;
    for (i = 0; i < 2; i++) {
      memcpy(part, field + i * 8, 8);
      part[8] = '\0';
      value = (unsigned) strtoul(part, NULL, 16);
      memcpy(thread->id + i * 4, &value, 4);
    }
  } else if (field[0] != '\0') {
    send_error(id, "", "Unknown thread");
    return 0;
  }
  if (use_thread(thread, &ec) == 0)
    return 1;
  send_api_error(id, &ec);
  return 0;
}

static void cmd_hello(int id)
{
  line_t line;

  begin(&line, "R", id);
  put(&line, "OK");
  put(&line, HOST_VERSION);
  send_line(&line);
}

/* A comma separated list becomes a blank separated list for the CL command */
static void append_list(char *command, const char *keyword, const char *list)
{
  char *p;

  if (list[0] == '\0')
    return;
  strcat(command, " ");
  strcat(command, keyword);
  strcat(command, "(");
  p = command + strlen(command);
  strcat(command, list);
  for (; *p != '\0'; p++)
    if (*p == ',')
      *p = ' ';
  strcat(command, ")");
}

/* Keep the name of the first program of a list */
static void first_program(const char *list)
{
  const char *name = strchr(list, '/');

  name = name != NULL ? name + 1 : list;
  sprintf(g_main_pgm, "%.*s", (int) (strcspn(name, ",") < 10 ? strcspn(name, ",") : 10), name);
}

static void restore_renewal(int view, int line);

/* Remove a program from a comma separated list. The first one can have to stay. Returns 0 if nothing was removed */
static int remove_program(char *list, const char *name, int is_first_needed)
{
  char *p = list;

  while (*p != '\0') {
    size_t len = strcspn(p, ",");
    if (len == strlen(name) && strncmp(p, name, len) == 0) {
      if (p == list && is_first_needed)
        return 0;
      if (p[len] == ',')
        memmove(p, p + len + 1, strlen(p + len + 1) + 1);
      else
        *(p == list ? p : p - 1) = '\0';
      return 1;
    }
    p += len;
    if (*p == ',')
      p++;
  }
  return 0;
}

/*
 * STRDBG refuses all programs if one can't be debugged, for example without authority to it (CPF1910). Its name is in
 * the message: leave this one out. If the message has none of the names, only the first program stays. Returns 0 if
 * nothing can be left out.
 */
static int leave_out_program(char *programs, char *service_programs, const error_code_t *ec)
{
  char  name[22];
  char  pgm[11];
  char  lib[11];
  char  text[80];
  char *first = programs[0] != '\0' ? programs : service_programs;

  name[0] = '\0';
  if (ec->available >= 16 + 20) {
    from_api(pgm, ec->data, 10);
    from_api(lib, ec->data + 10, 10);
    sprintf(name, "%s/%s", lib, pgm);
  }
  if (remove_program(service_programs, name, first == service_programs) || remove_program(programs, name, 1)) {
    sprintf(text, "%s is not debugged", name);
  } else {
    size_t len = strcspn(first, ",");
    if ((len == strlen(name) && strncmp(first, name, len) == 0)
        || (first[len] == '\0' && (first == service_programs || service_programs[0] == '\0')))
      return 0;
    first[len] = '\0';
    if (first == programs)
      service_programs[0] = '\0';
    sprintf(text, "Only %.21s is debugged", first);
  }
  log_api_error(text, ec);
  return 1;
}

/* ATTACH job held update-production programs service-programs ccsid */
static void cmd_attach(int id, char f[][MAX_FIELD])
{
  char         command[2 * MAX_FIELD + 256];
  error_code_t ec;

  if (g_attached) {
    send_error(id, "", "Already attached to a job");
    return;
  }
  if (strlen(f[2]) > sizeof(g_job) - 1) {
    send_error(id, "", "Job name is too long");
    return;
  }
  strcpy(g_job, f[2]);
  g_held = f[3][0] == '1';
  g_wanted_ccsid = atoi(f[7]);
  first_program(f[5]);

  sprintf(command, "STRSRVJOB JOB(%s)", g_job);
  if (run_cl(command, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }

  for (;;) {
    strcpy(command, "STRDBG");
    append_list(command, "PGM", f[5]);
    append_list(command, "SRVPGM", f[6]);
    strcat(command, " DSPMODSRC(*NO) OPMSRC(*YES) UPDPROD(");
    strcat(command, f[4][0] == '1' ? "*YES" : "*NO");
    strcat(command, ") SRCDBGPGM(");
    strcat(command, g_own_lib);
    strcat(command, "/" PROGRAM_NAME ")");
    if (run_cl(command, &ec) == 0)
      break;
    /* A held job has not started yet: there, the user can correct the names */
    if (g_held || !leave_out_program(f[5], f[6], &ec)) {
      send_api_error(id, &ec);
      run_cl("ENDSRVJOB", &ec);
      return;
    }
  }
  g_attached = 1;
  use_job_ccsid();                  /* not before STRDBG: that converts the listings */

  if (!g_held) {
    start_source_debug(1);
    send_ok(id);
    send_ready();
    return;
  }

  /* The session handler is called with *RLSJOB as soon as the job starts */
  sprintf(command, "RLSJOB JOB(%s)", g_job);
  if (run_cl(command, &ec) != 0) {
    send_api_error(id, &ec);
    end_session();
    return;
  }
  send_ok(id);
}

/* CCSID number: use another CCSID for the texts of the debugged job from now on, 0 = that of the job. The answer has it */
static void cmd_ccsid(int id, char f[][MAX_FIELD])
{
  int          wanted = atoi(f[2]);
  int          before = g_job_ccsid;
  error_code_t ec;
  error_code_t ignored;
  line_t       line;

  if (wanted > 0 && take_ccsid(wanted, &ec) != 0) {
    take_ccsid(before, &ignored);
    send_api_error(id, &ec);
    return;
  }
  g_wanted_ccsid = wanted;
  g_refused_ccsid = 0;
  use_job_ccsid();
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, g_job_ccsid);
  send_line(&line);
}

/* Usual file extension for the language of a view. The compiler IDs are documented by IBM. */
static const char *language(const view_t *view)
{
  const unsigned char *id = (const unsigned char *) view->compiler;

  switch ((id[0] << 24) | (id[1] << 16) | (id[2] << 8) | id[3]) {
    case 0x00050000: return "c";
    case 0x00050001: return "cpp";
    case 0x00060000: return "clle";
    case 0x00060001: return "clp";
    case 0x00070000: return "cbl";
    case 0x00070001: return "cblle";
    case 0x00170001: return "rpg";
    case 0x00170002: return "rpgle";
    default:         return "";
  }
}

static int is_c(const view_t *view)
{
  return strcmp(language(view), "c") == 0 || strcmp(language(view), "cpp") == 0;
}

static void cmd_views(int id)
{
  int    i;
  line_t line;

  load_views();
  for (i = 0; i < g_view_count; i++) {
    if (g_views[i].pgm[0] == '\0')          /* see forget_program_views */
      continue;
    begin(&line, "D", id);
    put_int(&line, i);
    put(&line, g_views[i].pgm);
    put(&line, g_views[i].lib);
    put(&line, g_views[i].type);
    put(&line, g_views[i].module);
    put(&line, g_views[i].view_type);
    put(&line, g_views[i].desc);
    put(&line, language(&g_views[i]));
    send_line(&line);
  }
  send_ok(id);
}

/* FILES view: which source files the lines of a view come from */
static void cmd_files(int id, char f[][MAX_FIELD])
{
  int          index;
  int          i;
  error_code_t ec;

  if (!valid_view(id, f[2], &index))
    return;
  if (register_view(index, &ec) != 0 || load_files(index, &ec) != 0) {
    if (ec.available > 0)
      send_api_error(id, &ec);
    else
      send_error(id, "", "Not enough storage");
    return;
  }
  for (i = 0; i < segment_count(index); i++) {
    int    file;
    int    first;
    int    count;
    char   name[MAX_PATH_NAME];
    line_t line;

    segment_info(index, i, &file, name, &first, &count);
    begin(&line, "D", id);
    put_int(&line, file);
    put(&line, name);
    put_int(&line, first);
    put_int(&line, count);
    send_line(&line);
  }
  send_ok(id);
}

/* The source was changed after the compilation. Only a warning: the text is returned anyway. */
static int source_changed(const error_code_t *ec)
{
  return memcmp(ec->msgid, "CPF9566", 7) == 0 || memcmp(ec->msgid, "CPF9597", 7) == 0;
}

/* A stream file, a member or a file of the source can't be read, for example because it was deleted */
static int is_source_gone(const error_code_t *ec)
{
  return memcmp(ec->msgid, "CPF9598", 7) == 0 || memcmp(ec->msgid, "CPF9565", 7) == 0 || memcmp(ec->msgid, "CPF9588", 7) == 0;
}

/*
 * A view can have lines of several files, and only some of them can be read. Then IBM i returns the lines up to the
 * first one that is missing, together with the error. Only if there are none, the last 4 bytes of the data of the
 * message have the number of lines that are missing from there on (seen on 7.5). Returns 0 if it isn't known.
 */
static int missing_lines(int index, int start, const error_code_t *ec)
{
  int at = ec->available - 16 - 4;
  int count;

  if (!is_source_gone(ec) || at < 0 || at > (int) sizeof(ec->data) - 4)
    return 0;
  count = get_int(ec->data + at);
  return count > 0 && count <= g_views[index].lines - start + 1 ? count : 0;
}

static int count_missing(const char *buffer, int size)
{
  int len = get_int(buffer + 8) * get_int(buffer + 12);
  int count = 0;
  int i;

  for (i = 16; i < 16 + len && i < size; i++)
    count += buffer[i] == g_job_sub;
  return count;
}

/* Read lines of a view while this job has a CCSID. Returns 0 if it worked. */
static int read_lines(int index, int start, char *buffer, int size, int ccsid, error_code_t *ec)
{
  int count = TEXT_CHUNK;
  int width = TEXT_WIDTH;
  int tries;

  for (tries = 0; tries < 5; tries++) {
    if (set_own_ccsid(ccsid, ec) != 0)
      return 1;
    init_error(ec);
    memset(buffer, 0, (size_t) size);
    do {
      QteRetrieveViewText((void *) buffer, (void *) &size, (void *) &g_views[index].id, (void *) &start,
                          (void *) &count, (void *) &width, (void *) ec);
    } while (try_again(ec));
    if (g_own_ccsid == ccsid)       /* otherwise, a stop has changed it in the meantime */
      return ec->available > 0 && !source_changed(ec) && !(is_source_gone(ec) && get_int(buffer + 8) > 0);
  }
  return 1;
}

/*
 * Read lines of a view, and return the CCSID of the text, 0 = error. IBM i converts a source to the CCSID of this job,
 * and characters that this one doesn't have are lost. That of the user is most likely the best one, better than that of
 * the debugged job. If there are characters missing, the CCSIDs with several bytes have more of them, also letters with
 * accents. This doesn't help for a listing, because it was converted before, see register_view.
 */
static int read_text(int index, int start, char *buffer, int size, error_code_t *ec)
{
  int   ccsids[5];
  int   best = g_first_ccsid;
  int   missing;
  int   i;
  char *other;

  ccsids[0] = g_job_ccsid;
  ccsids[1] = 1399;
  ccsids[2] = 1388;
  ccsids[3] = 1364;
  ccsids[4] = 1371;
  if (read_lines(index, start, buffer, size, best, ec) != 0)
    return 0;
  missing = count_missing(buffer, size);
  if (missing == 0 || (other = (char *) malloc((size_t) size)) == NULL)
    return best;
  for (i = 0; i < 5 && missing > 0; i++) {
    error_code_t ignored;
    int          count;
    if (ccsids[i] == best || read_lines(index, start, other, size, ccsids[i], &ignored) != 0)
      continue;
    count = count_missing(other, size);
    if (count < missing) {
      missing = count;
      best = ccsids[i];
      memcpy(buffer, other, (size_t) size);
    }
  }
  free(other);
  return best;
}

/* Lines that can't be read: the client needs them for the numbers of the others */
static void send_missing(int id, int count)
{
  line_t line;

  while (count-- > 0) {
    begin(&line, "D", id);
    put(&line, "");
    put(&line, "1");
    send_line(&line);
  }
}

/* SOURCE view: all lines of a view */
static void cmd_source(int id, char f[][MAX_FIELD])
{
  int          index;
  int          start = 1;
  int          size = 16 + TEXT_CHUNK * TEXT_WIDTH;
  char        *buffer;
  int          skip;
  int          changed = 0;
  int          from_ccsid = 0;
  int          missing = 0;         /* not sent yet: if there are no others, the answer is the error */
  int          is_readable = 0;
  iconv_t      from;
  char         text[400];
  error_code_t ec;
  error_code_t gone;                /* the error of the first line that is missing */
  error_code_t ignored;
  line_t       line;

  if (!valid_view(id, f[2], &index))
    return;
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  buffer = (char *) malloc((size_t) size);
  if (buffer == NULL) {
    send_error(id, "", "Not enough storage");
    return;
  }
  skip = strcmp(g_views[index].view_type, "*TEXT") == 0 ? 12 : 0;    /* sequence number */

  while (start <= g_views[index].lines) {
    int returned;
    int returned_width;
    int i;
    int ccsid = read_text(index, start, buffer, size, &ec);

    if (ccsid == 0 && (i = missing_lines(index, start, &ec)) > 0) {
      if (!is_readable && missing == 0)
        gone = ec;
      missing += i;
      start += i;
      continue;
    }
    if (ccsid == 0) {
      set_own_ccsid(g_job_ccsid, &ignored);
      send_api_error(id, &ec);
      free(buffer);
      if (from_ccsid != 0)
        iconv_close(from);
      return;
    }
    changed |= source_changed(&ec);
    if (ccsid != from_ccsid) {
      if (from_ccsid != 0)
        iconv_close(from);
      from = open_iconv(ccsid);
      from_ccsid = ccsid;
    }
    returned = get_int(buffer + 8);
    returned_width = get_int(buffer + 12);
    if (returned < 1 || returned_width < 1)
      break;
    send_missing(id, missing);
    missing = 0;
    is_readable = 1;
    for (i = 0; i < returned && 16 + (i + 1) * returned_width <= size; i++) {
      const char *row = buffer + 16 + i * returned_width;
      int         len = returned_width;
      while (len > skip && (row[len - 1] == ' ' || row[len - 1] == '\0'))
        len--;
      begin(&line, "D", id);
      put_converted(&line, from, row + skip, len > skip ? len - skip : 0);
      send_line(&line);
    }
    start += returned;
  }
  /* Two routines can use the same member. If it is too short now, it belongs to the other one */
  if (is_sql_routine(index) && start <= g_views[index].lines)
    changed = 1;
  free(buffer);
  if (from_ccsid != 0)
    iconv_close(from);
  set_own_ccsid(g_job_ccsid, &ignored);
  if (missing > 0 && !is_readable) {
    send_api_error(id, &gone);
    return;
  }
  send_missing(id, missing);
  if (changed) {
    if (is_sql_routine(index))      /* the source member has the name of the routine, not the specific one (seen on 7.5) */
      sprintf(text, "The source member of the SQL routine %s/%s was changed after it was created, so its source and lines can be wrong. "
              "If there is another routine with this name and other parameters, both use the same member: it has the source of the last "
              "one. Create this one again, or give each of them its own name with SPECIFIC",
              g_views[index].lib, g_views[index].pgm);
    else
      sprintf(text, "The source of %s/%s, module %s, was changed after the compilation. Lines may not match, compile it again",
              g_views[index].lib, g_views[index].pgm, g_views[index].module);
    send_log("", text);
  }
  send_ok(id);
}

/* MAP view line view: the same position in another view of the module. Line 0 = it isn't shown there */
static void cmd_map(int id, char f[][MAX_FIELD])
{
  int          from;
  int          to;
  int          statement = -1;
  int          statement_line;
  error_code_t ec;
  line_t       line;

  if (!valid_view(id, f[2], &from) || !valid_view(id, f[4], &to))
    return;
  if (!same_module(&g_views[from], &g_views[to])) {
    send_error(id, "", "The views belong to different modules");
    return;
  }
  if (register_view(from, &ec) == 0 && register_view(to, &ec) == 0)
    statement = statement_view(from, &ec);
  if (statement < 0) {
    send_api_error(id, &ec);
    return;
  }
  statement_line = exact_line(f[3]);
  if (statement_line <= 0)
    statement_line = map_line(from, atoi(f[3]), statement);
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, statement_line > 0 ? map_line(statement, statement_line, to) : 0);
  send_line(&line);
}

/* The same for a command of the client: an error is reported */
static char *debug_command(int id, int view, const char *command, int *size)
{
  error_code_t ec;
  char        *result = submit_command(view, command, size, &ec);

  if (result == NULL && ec.available > 0)
    send_api_error(id, &ec);
  else if (result == NULL)
    send_error(id, "", "Not enough storage");
  return result;
}

/*
 * The next line with code, starting with the given one. 0 = none
 * In C, the lines above the first statement of a function can map to the first statement of a header that this view
 * doesn't have (seen on 7.5). They are skipped, and is_skipped tells it.
 */
static int line_with_code(int view, int line, int statement, int *is_skipped)
{
  int last = line + 500;

  *is_skipped = 0;
  if (last > g_views[view].lines)
    last = g_views[view].lines;
  for (; line <= last; line++) {
    /* A line without code can map to the statement after it, so map it back */
    int statement_line = map_line(view, line, statement);
    if (statement_line > 0) {
      int real_line = map_line(statement, statement_line, view);
      if (is_c(&g_views[view]) && is_in_other_file(view, real_line > 0 ? real_line : line, statement, statement_line)) {
        *is_skipped = 1;
        continue;
      }
      return real_line > 0 ? real_line : line;
    }
  }
  return 0;
}

/*
 * The BREAK that runs at the moment. The job can come to the breakpoint before its answer is sent: then the
 * stop handler runs inside of this command, and the answer would only follow when the program goes on.
 */
typedef struct {
  int         id;
  int         view;
  int         line;
  int         statement;            /* the statement view */
  const char *command;              /* with a condition, otherwise NULL */
  int         is_answered;
  counter_t   counter;              /* kind HIT_NONE: no hit count */
} pending_t;

static pending_t *g_pending = NULL;

static int is_breakpoint_pending(void)
{
  return g_pending != NULL && !g_pending->is_answered;
}

/*
 * The answer has the line the breakpoint really is on, and its line in the statement view. If one with a hit
 * count was there before, also its number of hits.
 */
static void send_position(int id, int real_line, int statement_line, int hits)
{
  line_t line;

  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, real_line);
  put_int(&line, statement_line);
  if (hits >= 0)
    put_int(&line, hits);
  send_line(&line);
}

static void finish_breakpoint(pending_t *pending, int real_line, int statement_line)
{
  int hits;

  if (pending->is_answered)         /* by the stop handler */
    return;
  if (pending->command != NULL)
    add_condition(pending->statement, statement_line, pending->view, pending->command);
  else
    drop_condition(pending->statement, statement_line);
  add_position(&g_user, pending->statement, statement_line);
  hits = drop_counter(pending->statement, statement_line);
  if (pending->counter.kind != HIT_NONE) {
    pending->counter.statement.view = pending->statement;
    pending->counter.statement.line = statement_line;
    pending->counter.view = pending->view;
    pending->counter.line = real_line > 0 ? real_line : pending->line;
    add_counter(&pending->counter);
  }
  send_position(pending->id, real_line > 0 ? real_line : pending->line, statement_line, hits);
  /* Not earlier: the handler can come right before the line is written. The client ignores a second answer. */
  pending->is_answered = 1;
}

/* The program has stopped at the breakpoint that is set at the moment: answer now */
static void answer_pending(int view, int statement_line)
{
  pending_t *pending = g_pending;
  int        real_line;
  int        first;
  int        is_skipped;

  if (pending == NULL || pending->is_answered || view < 0 || pending->statement < 0 || !same_module(&g_views[pending->view], &g_views[view]))
    return;
  real_line = line_with_code(pending->view, pending->line, pending->statement, &is_skipped);
  if (real_line == 0)
    return;
  first = map_line(pending->view, real_line, pending->statement);
  if (!same_statement(pending->statement, first, statement_line))
    return;
  finish_breakpoint(pending, real_line, first);
}

/*
 * BREAK view line condition hit-count hits / CLEAR view line
 * Breakpoints in several views can be the same one, only the line in the statement view tells it.
 */
static void cmd_breakpoint(int id, char f[][MAX_FIELD], int add)
{
  char         command[MAX_FIELD + 64];
  int          index;
  int          line_number;
  int          column = 1;
  int          statement_line = 0;
  int          real_line = 0;
  int          is_skipped = 0;
  pending_t    pending;
  pending_t   *outer = g_pending;    /* the client can set others at the stop */
  error_code_t ec;

  if (!valid_view(id, f[2], &index))
    return;
  line_number = atoi(f[3]);
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  pending.id = id;
  pending.view = index;
  pending.line = line_number;
  pending.statement = statement_view(index, &ec);
  pending.command = NULL;
  pending.is_answered = 0;
  if (parse_hit_count(add ? f[5] : "", &pending.counter) != 0) {
    send_error(id, "", "Wrong hit count");
    return;
  }
  pending.counter.hits = atoi(f[6]);

  init_error(&ec);
  if (!add) {
    do {
      QteRemoveBreakpoint((void *) &g_views[index].id, (void *) &line_number, (void *) &column,
                          (void *) &statement_line, (void *) &ec);
    } while (try_again(&ec));
    if (ec.available > 0) {
      send_api_error(id, &ec);
      return;
    }
    drop_condition(pending.statement, statement_line);
    drop_position(&g_user, pending.statement, statement_line);
    drop_loop(pending.statement, statement_line);
    restore_renewal(pending.statement, statement_line);
    send_position(id, line_number, statement_line, drop_counter(pending.statement, statement_line));
    return;
  }

  if (pending.statement >= 0 && (f[4][0] != '\0' || is_c(&g_views[index])))
    real_line = line_with_code(index, line_number, pending.statement, &is_skipped);
  if (real_line == 0 && (f[4][0] != '\0' || is_skipped)) {
    send_error(id, "", "There is no code at or after this line");
    return;
  }
  if (f[4][0] != '\0') {
    char *result;
    int   size;

    sprintf(command, "BREAK %d WHEN %s", real_line, f[4]);
    pending.command = command;
    g_pending = &pending;
    result = submit_command(index, command, &size, &ec);
    if (result == NULL) {
      g_pending = outer;
      if (ec.available > 0)
        send_api_error(id, &ec);
      else
        send_error(id, "", "Not enough storage");
      return;
    }
    free(result);
    statement_line = map_line(index, real_line, pending.statement);
  } else {
    if (is_skipped)
      line_number = real_line;
    g_pending = &pending;
    do {
      QteAddBreakpoint((void *) &g_views[index].id, (void *) &line_number, (void *) &column,
                       (void *) &statement_line, (void *) &ec);
    } while (try_again(&ec));
    if (ec.available > 0) {
      g_pending = outer;
      send_api_error(id, &ec);
      return;
    }
    if (pending.statement >= 0)
      real_line = map_line(pending.statement, statement_line, index);
  }
  finish_breakpoint(&pending, real_line, statement_line);
  g_pending = outer;
  add_loop(index, real_line > 0 ? real_line : line_number, pending.statement, statement_line, f[4]);
  if (f[4][0] != '\0')
    restore_renewal(pending.statement, statement_line);
}

/*
 * COUNT view line hits: add hits to a breakpoint with a hit count. The client has counted them, because it had to
 * check the condition. The answer is the new number.
 */
static void cmd_count(int id, char f[][MAX_FIELD])
{
  int    i;
  line_t line;

  for (i = 0; i < g_counter_count; i++) {
    if (g_counters[i].view == atoi(f[2]) && g_counters[i].line == atoi(f[3])) {
      g_counters[i].hits += atoi(f[4]);
      begin(&line, "R", id);
      put(&line, "OK");
      put_int(&line, g_counters[i].hits);
      send_line(&line);
      return;
    }
  }
  send_error(id, "", "There is no breakpoint with a hit count");
}
