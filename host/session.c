/* Part of idbg.c: start and end of the debug session, status of the job */

/* ------------------------------------------------------------------ */
/* Start and end of the debug session                                  */
/* ------------------------------------------------------------------ */

static void start_source_debug(int report)
{
  char         handler[20];
  error_code_t ec;

  if (g_started)
    return;
  to_api(handler, PROGRAM_NAME, 10);
  to_api(handler + 10, g_own_lib, 10);
  init_error(&ec);
  do {
    QteStartSourceDebug((void *) handler, (void *) &ec);
  } while (try_again(&ec));
  if (ec.available == 0)
    g_started = 1;
  else if (report)
    log_api_error("Source debugging can't be started", &ec);
}

static void send_ready(void)
{
  line_t line;

  if (g_ready)
    return;
  g_ready = 1;
  event(&line, "READY");
  send_line(&line);
}

static void remove_breakpoints(void)
{
  int          i;
  int          k;
  error_code_t ec;

  for (i = 0; i < g_view_count; i++) {
    int done = g_views[i].id == 0;
    for (k = 0; k < i && !done; k++)       /* one call per program is enough */
      done = g_views[k].id != 0 && strcmp(g_views[k].pgm, g_views[i].pgm) == 0
          && strcmp(g_views[k].lib, g_views[i].lib) == 0 && strcmp(g_views[k].type, g_views[i].type) == 0;
    if (!done) {
      init_error(&ec);
      do {
        QteRemoveAllBreakpoints((void *) &g_views[i].id, (void *) "*PGM      ", (void *) &ec);
      } while (try_again(&ec));
    }
  }
  for (i = 0; i < MAX_WATCHES; i++)
    if (g_watches[i].number != 0)
      clear_watch(&g_watches[i], &ec);
}

static void end_session(void)
{
  error_code_t ec;

  if (g_service_entry) {
    g_service_entry = 0;
    if (run_cl("ENDDBG", &ec) != 0)
      log_api_error("ENDDBG", &ec);
    return;
  }
  if (!g_attached)
    return;
  g_attached = 0;
  if (run_cl("ENDDBG", &ec) != 0)
    log_api_error("ENDDBG", &ec);
  if (run_cl("ENDSRVJOB", &ec) != 0)
    log_api_error("ENDSRVJOB", &ec);
}

/* Use a CCSID for the texts of the debugged job. Returns 0 if it worked */
static int take_ccsid(int ccsid, error_code_t *ec)
{
  if (set_own_ccsid(ccsid, ec) != 0)
    return 1;
  if (ccsid != g_job_ccsid) {
    g_job_ccsid = ccsid;
    init_iconv();
  }
  return 0;
}

/*
 * The debugged job can have another CCSID than this one, and its variables have the characters of that. So this job
 * takes it over: then all texts, commands and values are converted in the same way. The job can change it at any time.
 */
static void use_job_ccsid(void)
{
  char         qualified[26];
  int          ccsid;
  error_code_t ec;

  if (g_wanted_ccsid > 0) {
    if (take_ccsid(g_wanted_ccsid, &ec) == 0)
      return;
    g_wanted_ccsid = 0;
    log_api_error("The CCSID of the configuration can't be used, so that of the job is taken", &ec);
  }
  if (api_job(qualified) != 0)
    return;
  ccsid = job_ccsid(qualified);
  if (ccsid <= 0 || ccsid == g_refused_ccsid)
    ccsid = g_job_ccsid;
  if (take_ccsid(ccsid, &ec) != 0) {
    g_refused_ccsid = ccsid;
    log_api_error("The CCSID of the job can't be used, so its texts can be wrong", &ec);
  }
}

/* Status of the debugged job: *JOBQ, *ACTIVE, *OUTQ or empty if it is gone */
static void job_status(char *status)
{
  char         buffer[86];
  char         qualified[26];
  int          size = (int) sizeof(buffer);
  error_code_t ec;

  status[0] = '\0';
  if (api_job(qualified) != 0)
    return;
  init_error(&ec);
  memset(buffer, 0, sizeof(buffer));
  QUSRJOBI(buffer, &size, "JOBI0100", qualified, "                ", &ec);
  if (ec.available == 0)
    from_api(status, buffer + 50, 10);
}

/* Does the debugged job wait for the answer to a message? */
static int is_waiting(void)
{
  char         buffer[130];
  char         qualified[26];
  int          size = (int) sizeof(buffer);
  error_code_t ec;

  if (api_job(qualified) != 0)
    return 0;
  init_error(&ec);
  memset(buffer, 0, sizeof(buffer));
  QUSRJOBI(buffer, &size, "JOBI0200", qualified, "                ", &ec);
  return ec.available == 0 && memcmp(buffer + 107, "MSGW", 4) == 0;
}

/*
 * Tell the client once that the job waits for an answer. Only after two seconds: programs of the system can answer a
 * message by themselves. At a stop, the job waits for the client and not for an answer.
 */
static void check_waiting(void)
{
  line_t line;

  if (g_state != ST_RUNNING || !g_ready || g_ended)
    return;
  if (!is_waiting()) {
    g_waits = 0;
  } else if (g_waits < WAITS_TOLD && ++g_waits == WAITS_TOLD) {
    event(&line, "WAITS");
    send_line(&line);
  }
}

/* Called about once a second: has the job started, has it ended? */
static void check_job(void)
{
  char   status[11];
  line_t line;

  if (!g_attached || g_ended)
    return;
  job_status(status);

  if (status[0] == '\0' || strcmp(status, "*OUTQ") == 0) {
    g_ended = 1;
    g_resume = 1;
    g_quit = 1;
    event(&line, "ENDED");
    send_line(&line);
    return;
  }

  if (g_held && !g_ready && strcmp(status, "*ACTIVE") == 0) {
    if (g_active_since == 0) {
      g_active_since = time(NULL);
    } else if (time(NULL) - g_active_since >= 5) {
      send_log("", "The job is active, but the system did not call the debug session handler with *RLSJOB");
      start_source_debug(1);
      send_ready();
    }
  }
  check_waiting();
}
