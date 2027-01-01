/*
 * IDBG - host program of the i-debugger VS Code extension
 *
 * One program with four entry points, told apart by the number of arguments:
 *
 *   argc 1 or 2  started over SSH:  CALL IDBG PARM('own library')
 *                Reads commands from stdin and writes answers and events to stdout.
 *   argc 4       Debug Session Handler (SRCDBGPGM of STRDBG)
 *   argc 6       Service entry point handler (registered with QteRegSrvEntPntStpHdlr)
 *   argc 8       Program-Stop Handler (registered with QteStartSourceDebug)
 *
 * The program must run in a named activation group: the system calls the handlers
 * while the first call is still active, and all of them share the static variables.
 *
 * The debugged job stays stopped as long as a handler has not returned. So a handler
 * runs its own command loop and returns when the client sends GO, STEP or QUIT.
 *
 * The protocol is described in docs/protocol.md. All bytes on stdin and stdout are UTF-8.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <time.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/types.h>
#include <sys/time.h>
#include <iconv.h>
#include <recio.h>
#include <qtqiconv.h>
#include <qtedbgs.h>
#include <qtethrd.h>
#include <qtedmpv.h>

/* The extension installs the host program again if the version is not the one it needs */
#define HOST_VERSION   "0.5.4"
#define PROGRAM_NAME   "IDBG"

/* The parts are included, so that they stay one module: they share static variables */
#include "state.h"
#include "text.c"
#include "views.c"
#include "breaks.c"
#include "session.c"
#include "commands.c"
#include "variables.c"
#include "run.c"
#include "conditions.c"
#include "entries.c"
#include "bound.c"

/* QUIT end-job */
static void cmd_quit(int id, char f[][MAX_FIELD])
{
  char         command[64];
  error_code_t ec;

  if (g_attached && !g_ended) {
    remove_breakpoints();
    if (f[2][0] == '1') {
      sprintf(command, "ENDJOB JOB(%s) OPTION(*IMMED)", g_job);
      if (run_cl(command, &ec) != 0)
        log_api_error("ENDJOB", &ec);
    }
  }
  g_quit = 1;
  g_resume = 1;
  send_ok(id);
}

static void process_line(const char *utf8, int len)
{
  char  f[MAX_FIELDS][MAX_FIELD];
  char  raw[MAX_FIELD];
  int   field = 0;
  int   n = 0;
  int   too_long = len >= MAX_LINE;
  int   is_lossy = 0;
  int   i;
  int   id;

  memset(f, 0, sizeof(f));
  for (i = 0; i <= len && field < MAX_FIELDS; i++) {
    if (i == len || utf8[i] == U_TAB) {
      int is_complete;
      int written = convert_all(g_from_utf8, raw, n, f[field], MAX_FIELD - 1, &is_complete);
      is_lossy = is_lossy || !is_complete
              || (memchr(f[field], g_job_sub, (size_t) written) != NULL && memchr(raw, U_SUB, (size_t) n) == NULL);
      f[field][written] = '\0';
      field++;
      n = 0;
    } else if (n >= MAX_FIELD - 1) {
      too_long = 1;
    } else {
      int c = (unsigned char) utf8[i];
      if (c == U_PERCENT && i + 2 < len) {
        int high = utf8[i + 1];
        int low = utf8[i + 2];
        high = high >= 0x61 ? high - 0x57 : high >= 0x41 ? high - 0x37 : high - 0x30;
        low = low >= 0x61 ? low - 0x57 : low >= 0x41 ? low - 0x37 : low - 0x30;
        c = (high & 0x0F) * 16 + (low & 0x0F);
        i += 2;
      }
      raw[n++] = (char) c;
    }
  }
  if (f[0][0] == '\0')
    return;

  id = atoi(f[0]);
  if (too_long || is_lossy) {       /* never run a command that is cut off, or with other characters */
    if (strcmp(f[1], "PART") == 0)
      g_expression_len = too_long ? TOO_LONG : NO_CHARACTER;
    else if (strcmp(f[1], "EVAL") == 0)
      g_expression_len = 0;
    send_error(id, "", too_long ? "The command is too long" : NO_CHARACTER_TEXT);
  } else if (strcmp(f[1], "HELLO") == 0)
    cmd_hello(id);
  else if (strcmp(f[1], "ATTACH") == 0)
    cmd_attach(id, f);
  else if (strcmp(f[1], "VIEWS") == 0)
    cmd_views(id);
  else if (strcmp(f[1], "FILES") == 0)
    cmd_files(id, f);
  else if (strcmp(f[1], "SOURCE") == 0)
    cmd_source(id, f);
  else if (strcmp(f[1], "MAP") == 0)
    cmd_map(id, f);
  else if (strcmp(f[1], "BREAK") == 0)
    cmd_breakpoint(id, f, 1);
  else if (strcmp(f[1], "CLEAR") == 0)
    cmd_breakpoint(id, f, 0);
  else if (strcmp(f[1], "COUNT") == 0)
    cmd_count(id, f);
  else if (strcmp(f[1], "BOUND") == 0)
    cmd_bound(id);
  else if (strcmp(f[1], "CALLED") == 0)
    cmd_called(id);
  else if (strcmp(f[1], "FIELDS") == 0)
    cmd_fields(id, f);
  else if (strcmp(f[1], "MEMBER") == 0)
    cmd_member(id, f);
  else if (strcmp(f[1], "CCSID") == 0)
    cmd_ccsid(id, f);
  else if (strcmp(f[1], "PART") == 0)
    cmd_part(id, f);
  else if (strcmp(f[1], "EVAL") == 0)
    cmd_eval(id, f);
  else if (strcmp(f[1], "SIZE") == 0)
    cmd_size(id, f);
  else if (strcmp(f[1], "CHECK") == 0)
    cmd_check(id, f);
  else if (strcmp(f[1], "TEXT") == 0)
    cmd_text(id, f);
  else if (strcmp(f[1], "STEP") == 0)
    cmd_step(id, f);
  else if (strcmp(f[1], "STACK") == 0)
    cmd_stack(id, f);
  else if (strcmp(f[1], "THREADS") == 0)
    cmd_threads(id);
  else if (strcmp(f[1], "DESCRIBE") == 0)
    cmd_describe(id, f);
  else if (strcmp(f[1], "WATCH") == 0)
    cmd_watch(id, f);
  else if (strcmp(f[1], "UNWATCH") == 0)
    cmd_unwatch(id, f);
  else if (strcmp(f[1], "WCOUNT") == 0)
    cmd_count_watch(id, f);
  else if (strcmp(f[1], "WCOND") == 0)
    cmd_watch_condition(id, f);
  else if (strcmp(f[1], "WKEEP") == 0)
    cmd_keep_watch(id, f);
  else if (strcmp(f[1], "VARS") == 0)
    cmd_variables(id, f);
  else if (strcmp(f[1], "SEPSTART") == 0)
    cmd_start_service_entry(id, f);
  else if (strcmp(f[1], "ENTRY") == 0)
    cmd_entry(id, f);
  else if (strcmp(f[1], "SEP") == 0)
    cmd_service_entry(id, f);
  else if (strcmp(f[1], "SEPNEXT") == 0)
    cmd_next_service_entry(id, f);
  else if (strcmp(f[1], "SEPEND") == 0)
    cmd_end_service_entry(id, f);
  else if (strcmp(f[1], "WAITS") == 0) {        /* tell it again: the client has answered the message */
    g_waits = 0;
    send_ok(id);
  }
  else if (strcmp(f[1], "PAUSE") == 0)
    cmd_pause(id);
  else if (strcmp(f[1], "QUIT") == 0)
    cmd_quit(id, f);
  else if (strcmp(f[1], "SKIP") == 0)
    cmd_skip(id);
  else if (strcmp(f[1], "GO") == 0) {
    end_step_out();                 /* one that a watch or a breakpoint has interrupted */
    end_line_step();
    drop_step();
    g_pause = PAUSE_NONE;
    send_ok(id);
    g_resume = 1;
  } else
    send_error(id, "", "Unknown command");
}

/* ------------------------------------------------------------------ */
/* Command loop                                                        */
/* ------------------------------------------------------------------ */

/* Take one complete line out of the input buffer. Returns its length or -1. */
static int next_line(char *line)
{
  int i;

  for (i = 0; i < g_ring_len; i++) {
    if (g_ring[i] == U_LF) {
      int len = i;
      if (len > 0 && g_ring[len - 1] == U_CR)
        len--;
      if (len > MAX_LINE)
        len = MAX_LINE;
      memcpy(line, g_ring, (size_t) len);
      g_ring_len -= i + 1;
      memmove(g_ring, g_ring + i + 1, (size_t) g_ring_len);
      return len;
    }
  }
  /* No command can be this long. Its start has the number for the answer, and is still too long when the rest has come */
  if (g_ring_len == RING_SIZE)
    g_ring_len = MAX_LINE + 1;
  return -1;
}

/*
 * Append new input to the buffer. It never waits: a handler can interrupt the program right
 * before this call and read the input that select() has reported. Waiting here would then stop
 * everything, also the detection of a lost connection.
 */
static void read_input(void)
{
  char chunk[4096];
  int  room = RING_SIZE - g_ring_len;
  int  n = (int) read(0, chunk, (size_t) (room < (int) sizeof(chunk) ? room : (int) sizeof(chunk)));

  if (n > 0) {
    memcpy(g_ring + g_ring_len, chunk, (size_t) n);
    g_ring_len += n;
  } else if (n == 0 || (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
    g_eof = 1;
  }
}

/*
 * Runs until the debug session ends (state ST_RUNNING) or until the client lets the
 * program continue (called by a handler).
 *
 * While the program runs, the system interrupts this loop to call a handler. It waits
 * with short timeouts, so there are many points where that can happen.
 */
static void command_loop(state_t state)
{
  char    line[MAX_LINE];
  int     len;
  time_t  last_check = time(NULL);
  state_t previous = g_state;

  g_state = state;
  g_resume = 0;

  while (!g_quit && !(state != ST_RUNNING && g_resume)) {
    fd_set         fds;
    struct timeval timeout;
    int            ready;

    while (!g_quit && !(state != ST_RUNNING && g_resume) && (len = next_line(line)) >= 0)
      process_line(line, len);
    if (g_quit || (state != ST_RUNNING && g_resume))
      break;

    send_pause();
    timeout.tv_sec = 0;
    timeout.tv_usec = g_pause == PAUSE_WANTED ? 50000 : 200000;
    FD_ZERO(&fds);
    FD_SET(0, &fds);
    ready = select(1, &fds, NULL, NULL, &timeout);
    if (ready > 0)
      read_input();

    if (g_eof) {                    /* VS Code or the SSH connection is gone */
      if (g_attached && !g_ended)
        remove_breakpoints();
      g_quit = 1;
    } else if (time(NULL) != last_check) {
      last_check = time(NULL);
      check_job();
    }
  }

  g_state = previous;
  g_resume = 0;
}

/* ------------------------------------------------------------------ */
/* Entry points                                                        */
/* ------------------------------------------------------------------ */

/* Debug Session Handler: reason CHAR(10), program list CHAR(*), number of programs BINARY(4) */
static int session_handler(char *argv[])
{
  char reason[11];
  int  i;

  from_api(reason, argv[1], 10);

  if (strcmp(reason, "*START") == 0) {
    int count = get_int(argv[3]);
    for (i = 0; i < count; i++) {
      char pgm[11];
      char lib[11];
      char type[11];
      from_api(pgm, argv[2] + i * 30, 10);
      from_api(lib, argv[2] + i * 30 + 10, 10);
      from_api(type, argv[2] + i * 30 + 20, 10);
      add_program(pgm, lib, type, 0);
    }
    start_source_debug(!g_held);
  } else if (strcmp(reason, "*RLSJOB") == 0) {
    start_source_debug(1);
    send_ready();
    command_loop(ST_READY);
  } else if (strcmp(reason, "*STOP") == 0) {
    error_code_t ec;
    if (g_started) {
      init_error(&ec);
      do {
        QteEndSourceDebug((void *) &ec);
      } while (try_again(&ec));
      g_started = 0;
    }
  }
  return 0;
}

/*
 * Is this line of the statement view the start of a procedure, before the first line with code? In ILE CL, that is PGM.
 * OPM CL has no position for it: there, it is the first line with code (seen on 7.5).
 */
static int is_procedure_entry(int view, int line)
{
  int          statements;
  int          number;
  int          type;
  char         proc[MAX_NAME];
  error_code_t ec;

  statements = statement_view(view, &ec);
  if (statements < 0 || load_statements(statements, &ec) != 0 || line > statement_count(statements))
    return 0;
  statement_info(statements, line, &number, &type, proc);
  if (type == STMT_PROC_ENTRY)
    return 1;
  if (strncmp(language(&g_views[view]), "cl", 2) != 0)
    return 0;
  if (type == STMT_BLOCK && line == 1)
    return 1;
  if (strcmp(language(&g_views[view]), "clp") != 0 || !is_code(type))
    return 0;
  while (--line >= 1) {
    statement_info(statements, line, &number, &type, proc);
    if (is_code(type))
      return 0;
  }
  return 1;
}

/*
 * Where the program has stopped: thread, line of the statement view (0 = not known) and number of the
 * watch. A stop because of a watch has another format than the others.
 */
static int stop_position(char *argv[], const char *reason, thread_t *thread, int *watch)
{
  const char *receiver = argv[5];
  int         count = get_int(argv[6]);

  *watch = 0;
  memset(thread, 0, sizeof(*thread));
  if (reason[6] == '1') {           /* stopped by QteStopDebuggedJob: nothing is returned */
    find_current_thread(thread);
    return 0;
  }
  if (reason[4] == '1' || reason[5] == '1') {
    const char *info = receiver + get_int(receiver + 4);
    *watch = get_int(receiver);
    if (get_int(receiver + 4) <= 0)
      return 0;
    memcpy(thread->id, info + 20, sizeof(thread->id));
    /* '1' = the locations are lines of the statement view */
    return info[16] == '1' && get_int(info + 12) > 0 ? get_int(receiver + get_int(info + 8)) : 0;
  }
  if (memchr(reason, '1', 4) == NULL)
    count = 0;
  /* The thread follows the lines. So many lines were never seen, so then rather ask for the thread. */
  if (count >= 1 && count <= MAX_STOP_LINES)
    memcpy(thread->id, receiver + count * 4, sizeof(thread->id));
  else
    find_current_thread(thread);
  return count >= 1 ? get_int(receiver) : 0;
}

/*
 * Without a view that has the lines of a copybook, IBM i returns a line of another procedure for its statements. It
 * doesn't tell the right one, so tell it the user, once per module. Not for procedures that the compilers add, nor for
 * SQL routines, see is_sql_routine.
 */
static void warn_wrong_line(int view, int view_line, int statement_line)
{
  int          statement;
  int          number;
  int          type;
  char         proc[MAX_NAME];
  char         text[600];
  error_code_t ec;

  if (view < 0 || statement_line <= 0 || (statement = statement_view(view, &ec)) < 0 || g_views[statement].is_warned
      || !is_other_procedure(view, view_line, statement, statement_line))
    return;
  statement_info(statement, statement_line, &number, &type, proc);
  if (proc[0] == '_' || is_sql_routine(view))
    return;
  g_views[statement].is_warned = 1;
  sprintf(text, "The shown line of the procedure %.200s is wrong. It is in a copybook or header, and module %s has no debug view with its lines.%s",
          proc, g_views[view].module,
          is_c(&g_views[view]) ? " Compile it with OPTION(*SHOWUSR)." :
          strncmp(language(&g_views[view]), "rpg", 3) == 0 ? " Compile it with DBGVIEW(*COPY) or DBGVIEW(*ALL)." : "");
  send_log("", text);
}

/* A number of hits, -1 = there is none */
static void put_count(line_t *line, int hits)
{
  if (hits >= 0)
    put_int(line, hits);
  else
    put(line, "");
}

/* Decide whether a stop is one for the client. If it is, wait until the client lets the program go on. */
static int handle_stop(char *argv[])
{
  char   pgm[11];
  char   lib[11];
  char   type[11];
  char   module[11];
  char   reason[11];
  char   msgid[8];
  char   text[600];
  int    statement_line = 0;
  int    view = -1;
  int    view_line = 0;
  int    scope;                     /* line of the statement view for this position */
  int    i;
  int    number;
  int    is_only_watch;
  int    hits = -1;
  int    watch_hits = -1;
  int    is_replaced;               /* the condition of the breakpoint was replaced for a step out or an old watch */
  int    is_unchecked;              /* the same, only for an old watch */
  int    is_other_part = 0;         /* of the statement where it has stopped before */
  int    is_other_thread = 0;       /* the client sets the watches for this call, see keep_watches */
  check_t       met = NOT_SURE;    /* the condition of the watch */
  watch_t      *watch = NULL;
  error_code_t ec;
  line_t line;

  g_line_step.is_open = g_parts.is_open = 0;
  g_here.line = 0;
  if (g_quit)                       /* the session is ending: let the program run */
    return 0;

  if (g_own_ccsid != g_job_ccsid)   /* the program has stopped while a source is read, see read_text */
    use_job_ccsid();
  g_stop_pgm[0] = g_stop_module[0] = '\0';
  g_stop_view = -1;
  g_stop_frame = 0;
  memcpy(reason, argv[4], 10);
  reason[10] = '\0';
  if (reason[3] == '1')             /* a condition could not be checked: without the flag of the breakpoint (seen on 7.5) */
    reason[1] = '1';
  pgm[0] = lib[0] = type[0] = module[0] = msgid[0] = text[0] = '\0';
  g_stop_statement = statement_line = stop_position(argv, reason, &g_stop_thread, &number);
  g_thread = g_stop_thread;
  scope = statement_line;

  if (reason[6] != '1') {           /* 7th flag: stopped by QteStopDebuggedJob, no position */
    from_api(pgm, argv[1], 10);
    from_api(lib, argv[1] + 10, 10);
    from_api(type, argv[2], 10);
    from_api(module, argv[3], 10);
    if (statement_line > 0)
      view = find_stop_view(pgm, lib, type, module, statement_line, &view_line);
    if (reason[1] == '1' && reason[0] != '1' && view >= 0 && (i = statement_view(view, &ec)) >= 0
        && (i = skip_label(i, statement_line)) != statement_line) {
      g_stop_statement = scope = statement_line = i;
      view = find_stop_view(pgm, lib, type, module, statement_line, &view_line);
    }
    if (reason[0] == '1') {         /* unmonitored exception */
      const char *message = argv[7];
      int         len = get_int(message);
      char        file[20];
      if (len > 512)
        len = 512;
      from_api(msgid, message + 4, 7);
      memcpy(file, message + 11, 20);
      message_text(msgid, file, message + 32, len, text, (int) sizeof(text));
    }
    strcpy(g_stop_pgm, pgm);
    strcpy(g_stop_module, module);
  }
  if (number > 0)
    watch = find_watch(number);

  /* The program has stopped for another reason before this pause, and the client has let it go on since then */
  if (reason[6] == '1' && g_pause == PAUSE_NONE) {
    reason[6] = '0';
    if (memchr(reason, '1', 7) == NULL)
      return 0;
  }

  /* A step goes on after a breakpoint, a watch or a pause. No API ends it, so ignore it. */
  if (reason[2] == '1') {
    g_step_active = 0;
    if (g_step_dropped) {
      g_step_dropped = 0;
      reason[2] = '0';
      if (memchr(reason, '1', 7) == NULL)
        return 0;
    }
  }

  if (reason[2] == '1' && g_parts.is_active) {
    is_other_part = pass_parts(reason, view, statement_line);
    if (memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
      return 0;
  }
  if (watch != NULL && reason[4] == '1')
    g_wake_view = view >= 0 ? view : watch->view;
  if (reason[1] == '1' && reason[0] != '1' && is_wake(view, statement_line)) {
    reason[1] = '0';
    if (memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
      return 0;
  }
  if (reason[1] == '1' && !is_other_part) {
    g_here.view = view;
    g_here.line = statement_line;
  }

  /* STEP with LINE: whatever else has stopped the program here, the step isn't at its end. See step_on */
  if (reason[2] == '1' && g_line_step.is_active) {
    if (reason[0] != '1' && view == g_line_step.view && view_line == g_line_step.line && same_thread(&g_stop_thread, &g_line_step.thread)) {
      g_line_step.is_open = 1;
      reason[2] = '0';
    } else {
      end_line_step();
    }
  }

  if (reason[5] == '1' || (watch != NULL && !is_watch_valid(watch))) {
    /* The variable doesn't exist any more: its procedure has ended, or its storage is gone */
    if (watch != NULL)
      clear_watch(watch, &ec);
    if (watch == NULL || !watch->is_kept) {
      event(&line, "UNWATCH");
      put_int(&line, watch != NULL ? watch->client : 0);
      if (watch != NULL && watch->counter.kind != HIT_NONE)
        put_int(&line, watch->counter.hits);
      send_line(&line);
    }
    reason[4] = reason[5] = '0';
    watch = NULL;
    if (memchr(reason, '1', 7) == NULL)
      return 0;                     /* a step goes on by itself */
  }

  /* The client has just removed this watch, or IBM i could not remove it */
  if (watch == NULL && number > 0 && reason[4] == '1') {
    reason[4] = '0';
    if (memchr(reason, '1', 7) == NULL)
      return 0;
  }

  if (renew_watches(view, statement_line, reason[1] == '1' && reason[0] != '1', &is_unchecked)) {
    reason[1] = '0';
    if (memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
      return 0;                     /* a step goes on by itself */
  }

  if (g_line_step.is_open && memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
    return 0;

  if (watch != NULL && reason[4] == '1' && is_program_gone(watch)) {
    reason[4] = '0';
    watch = NULL;
    if (memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
      return 0;                     /* a step goes on by itself */
  }

  /* A new call of the procedure sets the first value of a local variable before its first line. There can also be a */
  /* breakpoint for the call, or a step ends there: that is still a stop.                                           */
  if (watch != NULL && reason[4] == '1' && view >= 0 && reason[0] != '1' && is_procedure_entry(view, statement_line)
      && is_new_call(watch)) {
    reason[4] = '0';
    watch = NULL;
    if (memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
      return 0;                     /* a step goes on by itself. In a loop, there can be no other stop for a pause */
  }

  if (reason[1] == '1' && reason[0] != '1')
    is_other_thread = keep_watches(view, statement_line);

  if (watch != NULL && reason[4] == '1')
    met = check_watch(watch);
  if (met == NOT_MET) {
    reason[4] = '0';
    watch = NULL;
    if (memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
      return 0;                     /* a step goes on by itself */
  }

  /* The hit count of a watch, as for a breakpoint below */
  if (watch != NULL && reason[4] == '1' && watch->counter.kind != HIT_NONE && (!watch->counts_met || met == MET)) {
    watch_hits = ++watch->counter.hits;
    if (!is_count_met(&watch->counter)) {
      reason[4] = '0';
      watch = NULL;
      watch_hits = -1;
      if (memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
        return 0;                   /* a step goes on by itself */
    }
  }

  /* Paused, or the variable was changed in a program without debug data, usually one of the system. */
  /* The first program with debug data is the position.                                               */
  if ((reason[6] == '1' || ((watch != NULL || g_pause != PAUSE_NONE) && view < 0)) && read_stack(&g_stop_thread, &ec) == 0
      && (i = find_position_frame()) >= 0) {
    view = g_frames[i].view;
    view_line = g_frames[i].line;
    scope = g_frames[i].statement_line;
    g_stop_frame = i;
  }

  /* Stepping into an RPG program for the first time stops in its generated startup code */
  if (reason[2] == '1' && reason[0] != '1' && reason[1] != '1' && watch == NULL && view >= 0 && g_skipped < 20) {
    int  statements = statement_view(view, &ec);
    int  number;
    int  kind;
    char proc[MAX_NAME];
    if (statements >= 0 && load_statements(statements, &ec) == 0 && statement_line <= statement_count(statements)) {
      statement_info(statements, statement_line, &number, &kind, proc);
      if (strncmp(proc, "_QRN", 4) == 0) {
        if (step_statement(view, "*INTO     ", &ec) == 0) {
          g_skipped++;
          return 0;
        }
      }
    }
  }
  g_skipped = 0;

  is_replaced = is_unchecked;

  /* A step out goes on if the client skips the stop because of a watch or a breakpoint */
  is_only_watch = watch != NULL && memchr(reason, '1', 4) == NULL && reason[6] != '1';
  if (g_out_depth > 0 && !is_only_watch) {
    int statement = view >= 0 ? statement_view(view, &ec) : -1;
    int is_users = find_position(&g_user, statement, statement_line) >= 0;
    int has_condition = find_condition(statement, statement_line) >= 0;
    int is_breakpoint = reason[0] != '1' && reason[1] == '1';
    /* Another thread, or deeper in the call stack than the caller */
    int is_deeper;

    is_replaced |= has_condition && find_position(&g_temporary, statement, statement_line) >= 0;
    is_deeper = is_breakpoint && (!same_thread(&g_stop_thread, &g_out_thread)
                 || (read_stack(&g_stop_thread, &ec) == 0 && g_frame_count > 0 && g_frames[0].depth > g_out_depth));
    if (is_breakpoint && find_position(&g_temporary, statement, statement_line) >= 0 && (!is_users || has_condition)) {
      /* Deeper is a recursive call here: go on. But not at a breakpoint whose condition was replaced: */
      /* it could be met here, so rather stop once too often.                                          */
      if (is_deeper && !has_condition) {
        if (watch == NULL && g_pause == PAUSE_NONE)
          return 0;
        memcpy(reason, watch != NULL ? "0000100000" : "0000000000", 10);
        is_only_watch = 1;
      } else if (!is_deeper) {
        memcpy(reason, watch != NULL ? "0010100000" : "0010000000", 10);
      }
    } else if (is_breakpoint && !is_deeper) {
      reason[2] = '1';              /* a breakpoint of the client where the step out ends */
    }
    if (!is_only_watch && !is_deeper)
      end_step_out();
  }

  answer_pending(view, statement_line);

  /* A hit count is checked here, because the client is far away. It only gets the stops that are wanted. */
  i = reason[1] == '1' && reason[0] != '1' && reason[3] != '1' && !is_replaced ? find_stop_counter(view, statement_line, view_line) : -1;
  if (i >= 0) {
    g_counters[i].hits++;
    if (is_count_met(&g_counters[i])) {
      hits = g_counters[i].hits;
    } else if (!is_other_thread) {
      reason[1] = '0';
      if (memchr(reason, '1', 7) == NULL && g_pause == PAUSE_NONE)
        return 0;                   /* a step goes on by itself */
    }
  }

  if (g_pause != PAUSE_NONE)        /* also if the client would let the program go on */
    reason[6] = '1';
  g_stop_view = view;
  g_stop_line = view_line;
  g_stop_scope = scope;
  warn_wrong_line(view, view_line, scope);
  use_job_ccsid();
  event(&line, "STOP");
  put(&line, reason);
  put(&line, pgm);
  put(&line, lib);
  put(&line, type);
  put(&line, module);
  put_int(&line, statement_line);
  put_int(&line, view);
  put_int(&line, view_line);
  put(&line, msgid);
  put(&line, text);
  put_thread(&line, &g_stop_thread);
  put_int(&line, watch != NULL ? watch->client : 0);
  /* The others are optional */
  number = g_line_step.is_open ? 4 : watch_hits >= 0 ? 3 : is_unchecked ? 2 : hits >= 0 ? 1 : 0;
  if (number >= 1)
    put_count(&line, hits);
  if (number >= 2)
    put(&line, is_unchecked ? "1" : "");
  if (number >= 3)
    put_count(&line, watch_hits);
  if (number >= 4)
    put(&line, "1");
  send_line(&line);

  command_loop(ST_STOPPED);
  g_stop_view = -1;
  return 0;
}

/* Program-Stop Handler */
static int stop_handler(char *argv[])
{
  int result = handle_stop(argv);

  if (g_line_step.is_open && !g_quit)      /* the client has not chosen anything else since then */
    step_on();
  else if (!g_quit)
    step_parts();
  if ((g_wake_view >= 0 || g_wakes.count > 0) && !g_quit)
    wake_watches();
  gettimeofday(&g_last_stop, NULL);
  return result;
}

/*
 * Service entry point handler: program CHAR(20), type CHAR(10), module CHAR(10), stop
 * information, job CHAR(26). The job waits until this returns.
 * IBM documents the job as name, user, number. In fact it is user, name, number.
 */
static int service_entry_handler(char *argv[])
{
  char   part[11];
  char   user[11];
  char   number[7];
  char   job[29];
  char   pgm[11];
  char   lib[11];
  char   type[11];
  char   name[22];
  int    program;
  line_t line;

  from_api(pgm, argv[1], 10);
  from_api(lib, argv[1] + 10, 10);
  from_api(type, argv[2], 10);
  sprintf(name, "%s/%s", lib, pgm);
  program = find_program(type, name);
  if (g_quit || program < 0 || !g_programs[program].is_entry || g_programs[program].is_caught)
    return 0;
  g_programs[program].is_caught = 1;
  from_api(user, argv[5], 10);
  from_api(part, argv[5] + 10, 10);
  from_api(number, argv[5] + 20, 6);
  sprintf(job, "%s/%s/%s", number, user, part);
  event(&line, "SEP");
  put(&line, job);
  put(&line, type);
  put(&line, name);
  send_line(&line);
  command_loop(ST_READY);
  return 0;
}

int main(int argc, char *argv[])
{
  int    i;
  line_t line;

  if (argc == 4)
    return session_handler(argv);
  if (argc == 6)
    return service_entry_handler(argv);
  if (argc == 8)
    return stop_handler(argv);

  if (argc > 1) {                   /* own library, blank padded or null-terminated */
    for (i = 0; i < 10 && argv[1][i] != ' ' && argv[1][i] != '\0'; i++)
      g_own_lib[i] = argv[1][i];
    g_own_lib[i] = '\0';
  }

  g_input_flags = fcntl(0, F_GETFL, 0);
  if (g_input_flags >= 0)
    fcntl(0, F_SETFL, g_input_flags | O_NONBLOCK);
  init_iconv();
  init_ccsid();
  event(&line, "HOST");
  put(&line, HOST_VERSION);
  send_line(&line);

  command_loop(ST_RUNNING);
  end_session();

  event(&line, "CLOSED");
  send_line(&line);
  if (g_input_flags >= 0)
    fcntl(0, F_SETFL, g_input_flags);
  return 0;
}
