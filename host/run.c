/* Part of idbg.c: commands for threads, call stack, steps and watches */

/* THREADS: thread ID, initial thread (0/1), state (0 = runs, 1 = stopped, 2 = waits for the stopped one) */
static void cmd_threads(int id)
{
  int          i;
  error_code_t ec;
  char        *list = read_threads(&ec);
  line_t       line;

  if (list == NULL) {
    if (ec.available > 0)
      send_api_error(id, &ec);
    else
      send_error(id, "", "Not enough storage");
    return;
  }
  for (i = 0; i < get_int(list + 16); i++) {
    const char *entry = list + get_int(list + 12) + i * get_int(list + 20);
    thread_t    thread;
    memcpy(thread.id, entry, sizeof(thread.id));
    begin(&line, "D", id);
    put_thread(&line, &thread);
    put_n(&line, entry + 9, 1);
    put_n(&line, entry + 10, 1);
    send_line(&line);
  }
  free(list);
  send_ok(id);
}

/* STACK [thread]: the call stack of a thread, the current position first */
static void cmd_stack(int id, char f[][MAX_FIELD])
{
  int          i;
  thread_t     thread;
  error_code_t ec;
  line_t       line;

  if (g_state != ST_STOPPED) {
    send_error(id, "", "The program is not stopped");
    return;
  }
  if (!valid_thread(id, f[2], &thread))
    return;
  if (read_stack(&thread, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  for (i = 0; i < g_frame_count; i++) {
    frame_t *frame = &g_frames[i];
    if (is_hidden_procedure(frame->proc))
      continue;
    locate_frame(frame);
    begin(&line, "D", id);
    put(&line, frame->pgm);
    put(&line, frame->lib);
    put(&line, frame->module);
    put(&line, frame->proc);
    put_int(&line, frame->statement);
    put_int(&line, frame->view);
    put_int(&line, frame->line);
    put_int(&line, frame->view >= 0 ? frame->statement_line : 0);
    send_line(&line);
  }
  send_ok(id);
}

/* First call stack entry of a thread that has debug data. -1 = none */
static int find_position_frame(void)
{
  int i;
  for (i = 0; i < g_frame_count; i++) {
    locate_frame(&g_frames[i]);
    if (g_frames[i].view >= 0)
      return i;
  }
  return -1;
}

/* STEP OUT: IBM i has no function for it, so the statements of the caller get breakpoints */
static void cmd_step_out(int id, int position)
{
  int i;

  for (i = position + 1; i < g_frame_count; i++) {
    if (is_hidden_procedure(g_frames[i].proc))
      continue;
    locate_frame(&g_frames[i]);
    if (g_frames[i].view >= 0 && start_step_out(&g_frames[i]) > 0) {
      g_step_dropped = g_step_active;
      g_pause = PAUSE_NONE;
      send_ok(id);
      g_resume = 1;
      return;
    }
  }
  send_error(id, "", "No caller has debug data, so there is nothing to step out to");
}

/* One statement. Type: *OVER or *INTO */
static int step_statement(int view, const char *type, error_code_t *ec)
{
  int count = 1;

  init_error(ec);
  do {
    QteStep((void *) &g_views[view].id, (void *) &count, (void *) type, (void *) ec);
  } while (try_again(ec));
  if (ec->available > 0)
    return 1;
  g_step_active = 1;                /* it replaces one that has not ended */
  return 0;
}

static void end_line_step(void)
{
  g_line_step.is_active = g_line_step.is_open = 0;
}

/* The program is still in the line of a STEP with LINE */
static void step_on(void)
{
  error_code_t ec;

  if (use_thread(&g_line_step.thread, &ec) != 0 || step_statement(g_line_step.view, g_line_step.type, &ec) != 0) {
    end_line_step();
    log_api_error("The step could not go on", &ec);
  }
}

/*
 * IBM i stops at every part of a statement for one breakpoint, always with the same position, and a step ends at each of
 * them (seen on 7.5), see same_statement. Nothing tells whether a stop is at the next part or in the next pass of a loop.
 * Only a step does: until it ends at another statement, the program is still in this one. So if the client lets the
 * program go on from a breakpoint at such a statement, IDBG steps to its end without telling the client.
 *
 * Remembers the statement for a step that starts now. Returns 1 if it has several parts.
 */
static int start_parts(int view, int line, const thread_t *thread, const char *type, int is_own)
{
  error_code_t ec;
  int          statement = view >= 0 && line > 0 ? statement_view(view, &ec) : -1;

  if (statement < 0 || !has_parts(statement, line) || read_stack(thread, &ec) != 0 || g_frame_count < 1)
    return 0;
  g_parts.is_open = 0;
  g_parts.is_own = is_own;
  g_parts.view = view;
  g_parts.statement = statement;
  g_parts.line = line;
  g_parts.depth = g_frames[0].depth;
  g_parts.thread = *thread;
  memcpy(g_parts.type, type, 10);
  g_parts.is_active = 1;
  return 1;
}

static void end_parts(void)
{
  g_parts.is_active = g_parts.is_open = 0;
}

/* Is a stop at another part of the statement that is stepped through? Not in another call of its procedure */
static int is_same_parts(int view, int statement_line)
{
  error_code_t ec;

  return view >= 0 && same_module(&g_views[view], &g_views[g_parts.statement]) && same_thread(&g_stop_thread, &g_parts.thread)
      && same_statement(g_parts.statement, g_parts.line, statement_line)
      && read_stack(&g_stop_thread, &ec) == 0 && g_frame_count > 0 && g_frames[0].depth == g_parts.depth;
}

/*
 * A step has ended: is it one through the parts of a statement? Removes the reasons from the flags that the client must
 * not get. Not the one of the step if STEP with LINE goes on by itself. Returns 1 at another part.
 */
static int pass_parts(char *reason, int view, int statement_line)
{
  int is_part = reason[0] != '1' && is_same_parts(view, statement_line);

  if (is_part) {
    reason[1] = reason[3] = '0';
    g_parts.is_open = !g_line_step.is_active;
  } else {
    g_parts.is_active = 0;
  }
  if (g_parts.is_open || g_parts.is_own)
    reason[2] = '0';
  return is_part;
}

/* The handler of a stop returns: does the program have to go through the other parts of this statement? */
static void step_parts(void)
{
  error_code_t ec;

  if (g_parts.is_open)
    g_parts.is_open = 0;
  /* A step of the client that has not ended is more important. A log point can then be written twice */
  else if (g_here.line <= 0 || g_out_depth > 0 || (g_step_active && !g_step_dropped && !(g_parts.is_active && g_parts.is_own))
           || !start_parts(g_here.view, g_here.line, &g_stop_thread, "*OVER     ", 1))
    return;
  if (use_thread(&g_parts.thread, &ec) != 0 || step_statement(g_parts.view, g_parts.type, &ec) != 0) {
    end_parts();
    log_api_error("The step through a statement with several lines could not go on", &ec);
    return;
  }
  g_step_dropped = 0;
}

/* The client has chosen GO. A step through the parts of a statement goes on, but not for the client */
static void drop_step(void)
{
  g_parts.is_own = g_parts.is_active;
  memcpy(g_parts.type, "*OVER     ", 10);
  g_step_dropped = g_step_active && !g_parts.is_active;
}

/* STEP type [thread] [LINE] */
static void cmd_step(int id, char f[][MAX_FIELD])
{
  int          view = g_stop_view;
  int          view_line = g_stop_line;
  int          position = g_stop_frame;
  int          is_out = strcmp(f[2], "OUT") == 0;
  char         type[10];
  thread_t     thread;
  error_code_t ec;

  if (g_state != ST_STOPPED) {
    send_error(id, "", "The program is not stopped");
    return;
  }
  if (!valid_thread(id, f[3], &thread))
    return;
  if (is_out || !same_thread(&thread, &g_stop_thread)) {
    if (read_stack(&thread, &ec) != 0) {
      send_api_error(id, &ec);
      return;
    }
    if (!same_thread(&thread, &g_stop_thread)) {
      position = find_position_frame();
      view = position >= 0 ? g_frames[position].view : -1;
      view_line = position >= 0 ? g_frames[position].line : 0;
    }
  }
  if (view < 0) {
    send_error(id, "", "The program is not stopped at a source line");
    return;
  }
  end_step_out();                   /* one that a watch or a breakpoint has interrupted */
  end_line_step();
  end_parts();
  if (is_out) {
    cmd_step_out(id, position);
    return;
  }
  to_api(type, strcmp(f[2], "INTO") == 0 ? "*INTO" : "*OVER", 10);
  if (step_statement(view, type, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  if (same_thread(&thread, &g_stop_thread) && position == 0)
    start_parts(view, g_stop_statement, &thread, type, 0);
  if (strcmp(f[4], "LINE") == 0) {
    g_line_step.is_active = 1;
    g_line_step.view = view;
    g_line_step.line = view_line;
    g_line_step.thread = thread;
    memcpy(g_line_step.type, type, 10);
  }
  g_pause = PAUSE_NONE;
  g_step_dropped = 0;
  send_ok(id);
  g_resume = 1;
}

/* Has the program at the stop position just been called? Then this is the first line with code of its main procedure */
static int is_program_start(int view, int statement_line)
{
  int          statement;
  int          line;
  int          number;
  int          type;
  int          i;
  char         proc[MAX_NAME];
  char         other[MAX_NAME];
  error_code_t ec;

  if (view < 0 || strcmp(g_views[view].type, "*PGM") != 0 || (statement = statement_view(view, &ec)) < 0
      || load_statements(statement, &ec) != 0 || statement_line < 1 || statement_line > statement_count(statement))
    return 0;
  statement_info(statement, statement_line, &number, &type, proc);
  for (line = 1; line < statement_line; line++) {
    statement_info(statement, line, &number, &type, other);
    if (is_code(type) && strcmp(proc, other) == 0)
      return 0;
  }
  if (read_stack(&g_stop_thread, &ec) != 0)
    return 0;
  for (i = 1; i < g_frame_count && strcmp(g_frames[i].pgm, g_views[view].pgm) == 0
              && strcmp(g_frames[i].lib, g_views[view].lib) == 0; i++) {
    locate_frame(&g_frames[i]);
    if (g_frames[i].view >= 0)
      return 0;
  }
  return 1;
}

/* Set a watch again at the place where its variable is now, with this scope. Returns 0 if it is right then. */
static int renew_watch(watch_t *watch, int view, int line, error_code_t *ec)
{
  char         command[40];
  char        *result;
  int          size;
  int          number;
  int          watched;

  if (set_scope(view, line, ec) != 0)
    return 1;
  result = submit_command(view, watch->command, &size, ec);
  if (result == NULL)               /* Overlaps: the variable is still at the same place, and the old watch stays */
    return memcmp(ec->msgid, "CPF8E2B", 7) != 0;
  number = watch_number(result, size, &watched);
  free(result);
  if (number == 0)
    return 1;
  sprintf(command, "CLEAR WATCH %d", watch->number);
  watch->number = number;
  free(submit_command(watch->view, command, &size, ec));
  return 0;
}

static int is_same_procedure(int statement, int line, int other_line)
{
  int  number;
  int  type;
  char proc[MAX_NAME];
  char other[MAX_NAME];

  statement_info(statement, line, &number, &type, proc);
  statement_info(statement, other_line, &number, &type, other);
  return strcmp(proc, other) == 0;
}

/*
 * A breakpoint that only sets old watches again. One of the client with a condition may not stop, so it is replaced
 * until the watches are set again. Until then, the client checks its condition.
 */
static void add_renewal(int view, int line)
{
  int          has_condition = find_condition(view, line) >= 0;
  int          column = 1;
  int          statement;
  error_code_t ec;

  if ((find_position(&g_user, view, line) >= 0 && !has_condition) || find_position(&g_renewals, view, line) >= 0)
    return;
  if (has_condition)
    remove_statement_breakpoint(view, line);
  init_error(&ec);
  do {
    QteAddBreakpoint((void *) &g_views[view].id, (void *) &line, (void *) &column, (void *) &statement, (void *) &ec);
  } while (try_again(&ec));
  if (ec.available == 0)
    add_position(&g_renewals, view, line);
  else if (has_condition)
    restore_condition(view, line);
}

/* A breakpoint at the first line with code of the procedures of a module, but not of all if there are very many */
static void at_procedures(int view, void (*add)(int view, int line))
{
  char *known = (char *) calloc(MAX_RENEWALS, MAX_NAME);
  int   count = 0;
  int   line;
  int   number;
  int   type;
  int   i;
  char  proc[MAX_NAME];

  for (line = 1; line <= statement_count(view) && known != NULL && count < MAX_RENEWALS; line++) {
    statement_info(view, line, &number, &type, proc);
    if (!is_code(type) || strncmp(proc, "_QRN", 4) == 0 || is_hidden_procedure(proc))
      continue;
    for (i = count - 1; i >= 0 && strcmp(known + i * MAX_NAME, proc) != 0; i--)
      ;
    if (i >= 0)
      continue;
    strcpy(known + count++ * MAX_NAME, proc);
    add(view, line);
  }
  free(known);
}

/* Where an old watch can be set again */
static void add_watch_renewals(const watch_t *watch)
{
  add_renewal(watch->start.view, watch->start.line);
  if (!watch->uses_local)
    at_procedures(watch->start.view, add_renewal);
  if (watch->failures > 0 && watch->own_line > 0)
    add_renewal(watch->start.view, watch->own_line);
}

/* The client has removed or changed its breakpoint at a statement, but an old watch can still need one there */
static void restore_renewal(int view, int line)
{
  int i;

  drop_wake(view, line);
  drop_position(&g_renewals, view, line);
  for (i = 0; i < MAX_WATCHES; i++)
    if (g_watches[i].number != 0 && g_watches[i].is_old && g_watches[i].start.view == view)
      add_watch_renewals(&g_watches[i]);
}

/*
 * An old watch in a call of its procedure, or of another one of its module. If it fails, for example because the
 * variable is based on a pointer that is not set yet, the next breakpoint tries it again. One of them is where the
 * user has set the watch. But not for ever: each one costs time.
 */
static void try_renewal(watch_t *watch, int view, int line, int is_own_line)
{
  char         text[100];
  error_code_t ec;

  watch->is_old = renew_watch(watch, view, line, &ec);
  if (!watch->is_old) {
    watch->failures = 0;
    return;
  }
  if (++watch->failures >= MAX_RENEWALS)
    watch->is_old = 0;
  if (!watch->is_told && (is_own_line || !watch->is_old)) {
    watch->is_told = 1;
    sprintf(text, "%.40s is not watched in this call so far", watch->command + 6);
    log_api_error(text, &ec);
  }
}

/* Remove those that no old watch needs any more */
static void drop_renewals(void)
{
  int i;
  int k;

  for (i = g_renewals.count - 1; i >= 0; i--) {
    position_t item = g_renewals.items[i];
    int        is_needed = 0;

    for (k = 0; k < MAX_WATCHES && !is_needed; k++) {
      const watch_t *watch = &g_watches[k];
      is_needed = watch->number != 0 && watch->is_old && watch->start.view == item.view
               && (!watch->uses_local || watch->start.line == item.line
                   || (watch->failures > 0 && watch->own_line == item.line));
    }
    if (is_needed)
      continue;
    if (find_position(&g_temporary, item.view, item.line) < 0) {
      if (find_position(&g_user, item.view, item.line) < 0)
        remove_statement_breakpoint(item.view, item.line);
      else
        restore_condition(item.view, item.line);
    }
    drop_position(&g_renewals, item.view, item.line);
  }
}

/*
 * C and C++: if the last statement of a function changes a watched variable, IBM i stops the program after the return,
 * at a position without a statement. From then on, it doesn't notice other changes (seen on 7.5), except when something
 * else stops the program at the same moment. What helps is a breakpoint in the function that makes the next change, but
 * only one that was set after the last stop of a watch. So the functions of the module have own breakpoints, and those
 * that were used are set again after each change.
 */
static int is_other_breakpoint(int view, int line)
{
  return is_listed(&g_user, view, line) || is_listed(&g_temporary, view, line) || is_listed(&g_renewals, view, line);
}

static int set_wake(int view, int line)
{
  int          column = 1;
  int          statement;
  error_code_t ec;

  init_error(&ec);
  do {
    QteAddBreakpoint((void *) &g_views[view].id, (void *) &line, (void *) &column, (void *) &statement, (void *) &ec);
  } while (try_again(&ec));
  return ec.available > 0;
}

static void add_wake(int view, int line)
{
  if (!is_other_breakpoint(view, line) && find_position(&g_wakes, view, line) < 0 && set_wake(view, line) == 0)
    add_position(&g_wakes, view, line);
}

static void add_wakes(int view)
{
  int          statement;
  error_code_t ec;

  if (view < 0 || !is_c(&g_views[view]) || is_sql_routine(view) || (statement = statement_view(view, &ec)) < 0
      || find_position(&g_wake_views, statement, 0) >= 0 || load_statements(statement, &ec) != 0)
    return;
  at_procedures(statement, add_wake);
  add_position(&g_wake_views, statement, 0);
}

static void drop_wakes(void)
{
  while (g_wakes.count > 0) {
    position_t item = g_wakes.items[g_wakes.count - 1];
    if (is_other_breakpoint(item.view, item.line))
      drop_wake(item.view, item.line);
    else
      remove_statement_breakpoint(item.view, item.line);
  }
}

/* The program has stopped at a breakpoint. Returns 1 if it is only one of wake_watches */
static int is_wake(int view, int statement_line)
{
  int          statement;
  error_code_t ec;

  if (g_wakes.count == 0 || view < 0 || (statement = statement_view(view, &ec)) < 0)
    return 0;
  statement_line = listed_line(&g_wakes, statement, statement_line);
  if (find_position(&g_wakes, statement, statement_line) < 0)
    return 0;
  add_position(&g_woken, statement, statement_line);
  g_wake_stops++;
  return !is_other_breakpoint(statement, statement_line);
}

/* The handler of a stop returns */
static void wake_watches(void)
{
  int i;
  int is_watching = 0;

  for (i = 0; i < MAX_WATCHES && !is_watching; i++)
    is_watching = g_watches[i].number != 0;
  if (!is_watching || (g_wake_view < 0 && g_wake_stops >= MAX_WAKE_STOPS)) {
    /* A function that is called very often would make the program too slow */
    if (is_watching && !g_is_wake_told) {
      g_is_wake_told = 1;
      send_log("", "The functions of the program are called very often without a change of a watched variable. To keep it fast, "
               "IBM i now watches alone: it can miss a change by the last statement of a function");
    }
    drop_wakes();
    g_wake_stops = 0;
  } else if (g_wake_view >= 0) {
    g_wake_stops = 0;
    for (i = 0; i < g_woken.count; i++) {
      position_t item = g_woken.items[i];
      if (is_other_breakpoint(item.view, item.line))
        continue;
      remove_at(item.view, item.line);
      set_wake(item.view, item.line);
    }
    g_woken.count = 0;
    add_wakes(g_wake_view);
    for (i = 0; i < MAX_WATCHES; i++)
      if (g_watches[i].number != 0)
        add_wakes(g_watches[i].view);
  }
  g_wake_view = -1;
}

/*
 * If the activation group of a program has ended, its global variables are at another place in the next call, but IBM i
 * still watches the old one (seen on 7.5). So they are watched again as soon as a procedure of their module runs: the
 * debugger only knows the variables of modules in the call stack. Until then, these procedures have a breakpoint.
 * Returns 1 if the program has only stopped for that. Is unchecked: it has stopped at a breakpoint of the client, but
 * its condition was replaced.
 */
static int renew_watches(int view, int statement_line, int is_breakpoint, int *is_unchecked)
{
  int          statement;
  int          is_start = -1;
  int          is_renewal;
  int          renewal_line;
  int          i;
  error_code_t ec;

  *is_unchecked = 0;
  if (view < 0 || statement_line < 1 || (statement = statement_view(view, &ec)) < 0
      || load_statements(statement, &ec) != 0 || statement_line > statement_count(statement))
    return 0;
  renewal_line = is_breakpoint ? listed_line(&g_renewals, statement, statement_line) : 0;
  is_renewal = is_breakpoint && find_position(&g_renewals, statement, renewal_line) >= 0;
  *is_unchecked = is_renewal && find_condition(statement, renewal_line) >= 0;
  is_renewal = is_renewal && !is_listed(&g_user, statement, renewal_line) && !is_listed(&g_temporary, statement, renewal_line);
  for (i = 0; i < MAX_WATCHES; i++) {
    watch_t *watch = &g_watches[i];
    view_t  *own = &g_views[watch->view];

    if (watch->number == 0 || watch->is_local || watch->command == NULL || watch->start.line == 0)
      continue;
    if (is_breakpoint && (strcmp(own->type, "*SRVPGM") == 0
                          || (strcmp(own->pgm, g_views[view].pgm) == 0 && strcmp(own->lib, g_views[view].lib) == 0))) {
      if (is_start < 0)
        is_start = is_program_start(view, statement_line);
      watch->is_old |= is_start;
      if (is_start)
        watch->failures = 0;
    }
    if (watch->is_old && watch->start.view == statement) {
      if (is_same_procedure(statement, watch->start.line, statement_line)) {
        try_renewal(watch, watch->view, watch->line, statement_line == watch->own_line);
      } else if (!watch->uses_local && !uses_local(statement, statement_line, watch->command + 6)) {
        try_renewal(watch, statement, statement_line, 0);
      }
    }
    if (watch->is_old)
      add_watch_renewals(watch);
  }
  if (g_renewals.count > 0)
    drop_renewals();
  return is_renewal;
}

/* The command of a watch, after set_scope with the same view and line */
static char *submit_watch(int view, int line, const char *command, int *size, error_code_t *ec)
{
  error_code_t ignored;
  char        *result = submit_command(view, command, size, ec);

  if (result == NULL && memcmp(ec->msgid, "CPF8E2B", 7) == 0 && clear_ended_watches() > 0 && set_scope(view, line, &ignored) == 0)
    result = submit_command(view, command, size, ec);
  return result;
}

/* The procedure of a watch has just been called: watch the variable of this call. Without one, the next call tries it again */
static void keep_watch(watch_t *watch)
{
  char         text[100];
  char        *result = NULL;
  int          size;
  int          watched;
  int          i;
  error_code_t ec;

  if (read_stack(&g_stop_thread, &ec) != 0 || g_frame_count == 0)
    return;
  /* It has called itself: the first call goes on later, with its variable */
  for (i = 1; i < g_frame_count && watch->number != 0; i++)
    if (strcmp(g_frames[i].module, watch->module) == 0 && strcmp(g_frames[i].proc, watch->proc) == 0)
      return;
  watch->depth = g_frames[0].depth;
  if (watch->number != 0)
    clear_watch(watch, &ec);
  if (set_scope(watch->view, watch->line, &ec) == 0)
    result = submit_watch(watch->view, watch->line, watch->command, &size, &ec);
  if (result != NULL) {
    watch->number = watch_number(result, size, &watched);
    free(result);
  } else if (!watch->is_told) {
    watch->is_told = 1;
    sprintf(text, "%.40s is not watched in this call", watch->command + 6);
    log_api_error(text, &ec);
  }
}

/*
 * The program has stopped at a breakpoint. If a procedure with kept watches is called there, they are set again. Returns
 * 1 if the client has to do that, because they are all for other threads.
 */
static int keep_watches(int view, int statement_line)
{
  int          statement;
  int          i;
  int          is_known = 0;
  int          is_own = 0;
  error_code_t ec;

  if (view < 0 || statement_line < 1 || (statement = statement_view(view, &ec)) < 0
      || load_statements(statement, &ec) != 0 || statement_line > statement_count(statement))
    return 0;
  for (i = 0; i < MAX_WATCHES; i++) {
    watch_t *watch = &g_watches[i];
    if (!watch->is_kept || watch->call.view != statement || !same_statement(statement, watch->call.line, statement_line))
      continue;
    is_known = 1;
    if (!same_thread(&watch->thread, &g_stop_thread))
      continue;
    is_own = 1;
    keep_watch(watch);
  }
  return is_known && !is_own;
}

/*
 * WKEEP number view line: the client has a breakpoint at this line, where the procedure of a local variable is called.
 * From now on, this program sets the watch again there. The line is one of the statement view of this module.
 */
static void cmd_keep_watch(int id, char f[][MAX_FIELD])
{
  watch_t     *watch = atoi(f[2]) > 0 ? find_client_watch(atoi(f[2])) : NULL;
  int          index;
  int          statement;
  error_code_t ec;

  if (!valid_view(id, f[3], &index))
    return;
  if (watch == NULL || !watch->is_local || watch->command == NULL) {
    send_error(id, "", "There is no such watch of a local variable");
    return;
  }
  if ((statement = statement_view(index, &ec)) < 0) {
    send_api_error(id, &ec);
    return;
  }
  watch->call.view = statement;
  watch->call.line = atoi(f[4]);
  watch->is_kept = 1;
  send_ok(id);
}

/*
 * WATCH expression view line thread local: stop when a variable changes. The answer has the number of
 * the watch, the number of watched bytes and the size of the variable.
 */
static void cmd_watch(int id, char f[][MAX_FIELD])
{
  char         command[MAX_FIELD + MAX_DIMENSIONS + 32];
  char         stars[MAX_DIMENSIONS + 1];
  char         proc[MAX_NAME];
  char        *result;
  int          index;
  int          scope;
  int          statement;
  int          number;
  int          number_of;
  int          kind;
  int          position;
  int          size;
  int          bytes = 0;
  int          watched = 0;
  int          i;
  thread_t     thread;
  attributes_t attributes;
  error_code_t ec;
  line_t       line;
  watch_t      *watch = find_free_watch();

  if (!valid_view(id, f[3], &index))
    return;
  if (g_state != ST_STOPPED) {
    send_error(id, "", "The program is not stopped");
    return;
  }
  if (watch == NULL) {
    send_error(id, "", "Too many watches");
    return;
  }
  if (!valid_thread(id, f[5], &thread))
    return;
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  scope = atoi(f[4]);
  exact_scope(&index, &scope, f[4]);
  if (set_scope(index, scope, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }

  /* The debugger watches only the first element of a large array, and no array of C at all */
  stars[0] = '\0';
  if (read_attributes(index, f[2], &attributes) == 0) {
    bytes = (attributes.bits + 7) / 8;
    if (attributes.dimensions > 0 && is_c(&g_views[index]))
      for (i = 0; i < attributes.dimensions; i++)
        strcat(stars, "*");
  }
  sprintf(command, "WATCH %s%s", stars, f[2]);
  if (stars[0] != '\0' || bytes > WATCH_LENGTH)
    sprintf(command + strlen(command), " : %d", bytes > WATCH_LENGTH ? WATCH_LENGTH : bytes);
  result = submit_watch(index, scope, command, &size, &ec);
  if (result == NULL && memcmp(ec.msgid, "CPF7E63", 7) == 0) {       /* its size was not known */
    sprintf(command, "WATCH %s : %d", f[2], WATCH_LENGTH);
    result = submit_watch(index, scope, command, &size, &ec);
  }
  if (result == NULL) {
    send_api_error(id, &ec);
    return;
  }

  number = watch_number(result, size, &watched);
  free(result);
  if (number == 0) {
    send_error(id, "", "The debugger did not return the number of the watch");
    return;
  }

  free(watch->command);
  free(watch->condition);
  memset(watch, 0, sizeof(*watch));
  watch->client = ++g_watch_count;
  watch->view = index;
  watch->line = scope;
  watch->command = (char *) malloc(strlen(command) + 1);
  if (watch->command != NULL)
    strcpy(watch->command, command);
  watch->thread = thread;
  position = (statement = statement_view(index, &ec)) >= 0 && load_statements(statement, &ec) == 0
             ? map_line(index, scope, statement) : 0;
  /* The first line with code can also come after the position, if that is the call of the procedure */
  for (i = 1; position > 0 && i <= statement_count(statement) && watch->start.line == 0; i++) {
    statement_info(statement, i, &number_of, &kind, proc);
    if (is_code(kind) && is_same_procedure(statement, i, position)) {
      watch->start.view = statement;
      watch->start.line = i;
      watch->own_line = position;
    }
  }
  if (f[6][0] == '1' && position > 0 && read_stack(&thread, &ec) == 0) {
    statement_info(statement, position, &kind, &kind, proc);
    for (i = 0; i < g_frame_count && !watch->is_local; i++) {
      /* Functions of C++ can have the same name, only the statement tells which one it is */
      frame_t frame = g_frames[i];
      if (strcmp(frame.module, g_views[index].module) != 0 || !same_procedure(frame.proc, proc))
        continue;
      locate_frame(&frame);
      if (strcmp(frame.proc, proc) == 0) {
        watch->is_local = 1;
        watch->depth = g_frames[i].depth;
        strcpy(watch->module, g_frames[i].module);
        strcpy(watch->proc, g_frames[i].proc);
      }
    }
  }
  /* With a local index, for example, the expression means something else in another procedure */
  watch->uses_local = watch->start.line == 0 || (!watch->is_local && uses_local(watch->start.view, position, watch->command != NULL ? watch->command + 6 : ""));
  watch->number = number;
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, watch->client);
  put_int(&line, watched);
  put_int(&line, bytes > watched ? bytes : watched);
  send_line(&line);
}

static void send_number(int id, int number)
{
  line_t line;

  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, number);
  send_line(&line);
}

/* UNWATCH number. The answer is the number of hits, if it had a hit count */
static void cmd_unwatch(int id, char f[][MAX_FIELD])
{
  int          number = atoi(f[2]);
  watch_t     *watch = number > 0 ? find_client_watch(number) : NULL;
  int          hits = watch != NULL && watch->counter.kind != HIT_NONE ? watch->counter.hits : -1;
  error_code_t ec;

  if (watch != NULL)
    watch->is_kept = 0;
  if (watch != NULL && watch->number != 0 && clear_watch(watch, &ec) != 0)
    send_api_error(id, &ec);
  else if (hits >= 0)
    send_number(id, hits);
  else
    send_ok(id);
}

/*
 * WCOUNT number count hits [1]: the hit count of a watch as for BREAK, empty = none. The answer is the number of hits
 * of the last one. 1: only count the changes that meet WCOND. If that is not sure, the client gets the stop.
 */
static void cmd_count_watch(int id, char f[][MAX_FIELD])
{
  watch_t  *watch = atoi(f[2]) > 0 ? find_client_watch(atoi(f[2])) : NULL;
  counter_t counter;
  hit_t     kind;
  int       hits;

  if (watch == NULL) {
    send_error(id, "", "There is no such watch");
    return;
  }
  if (parse_hit_count(f[3], &counter) != 0) {
    send_error(id, "", "Wrong hit count");
    return;
  }
  counter.hits = atoi(f[4]);
  /* A handler must not count with only a part of it */
  kind = counter.kind;
  counter.kind = HIT_NONE;
  hits = watch->counter.hits;
  watch->counter.kind = HIT_NONE;
  watch->counts_met = f[5][0] == '1';
  watch->counter = counter;
  watch->counter.kind = kind;
  send_number(id, hits);
}

/* SKIP: go on as if the watch or breakpoint had not stopped the program. A step goes on by itself. */
static void cmd_skip(int id)
{
  if (g_state != ST_STOPPED) {
    send_error(id, "", "The program is not stopped");
    return;
  }
  send_ok(id);
  g_resume = 1;
}

static int is_stopping_often(void)
{
  struct timeval now;
  long           passed;

  gettimeofday(&now, NULL);
  passed = (long) (now.tv_sec - g_last_stop.tv_sec);
  if (passed < 0 || passed > PAUSE_DELAY / 1000 + 1)
    return 0;
  return passed * 1000 + (long) (now.tv_usec - g_last_stop.tv_usec) / 1000 < PAUSE_DELAY;
}

/*
 * Stop the program for a PAUSE. If a breakpoint calls the stop handler inside of QteStopDebuggedJob, IBM i holds
 * the job for ever, and nothing can release it (seen on 7.5). So if the program always comes to breakpoints and
 * goes on, the stop handler makes a pause of the next one, and this only runs when there was none for a while.
 */
static void send_pause(void)
{
  error_code_t ec;

  if (g_pause != PAUSE_WANTED || g_state != ST_RUNNING || is_stopping_often())
    return;
  g_pause = PAUSE_SENT;
  init_error(&ec);
  do {
    if (g_pause != PAUSE_SENT)      /* while try_again has waited, another stop was the pause */
      return;
    QteStopDebuggedJob((void *) &ec);
  } while (try_again(&ec));
  if (ec.available > 0) {
    g_pause = PAUSE_NONE;
    log_api_error("The program could not be paused", &ec);
  }
}

static void cmd_pause(int id)
{
  if (g_state == ST_RUNNING)
    g_pause = PAUSE_WANTED;         /* before the answer: a stop in between is the pause */
  send_ok(id);                      /* before the API: from then on, the program can stop at any time */
  send_pause();
}
