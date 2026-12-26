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
      send_ok(id);
      g_resume = 1;
      return;
    }
  }
  send_error(id, "", "No caller has debug data, so there is nothing to step out to");
}

/* STEP type [thread] */
static void cmd_step(int id, char f[][MAX_FIELD])
{
  int          count = 1;
  int          view = g_stop_view;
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
    }
  }
  if (view < 0) {
    send_error(id, "", "The program is not stopped at a source line");
    return;
  }
  end_step_out();                   /* one that a watch has interrupted */
  if (is_out) {
    cmd_step_out(id, position);
    return;
  }
  to_api(type, strcmp(f[2], "INTO") == 0 ? "*INTO" : "*OVER", 10);
  init_error(&ec);
  QteStep((void *) &g_views[view].id, (void *) &count, (void *) type, (void *) &ec);
  if (ec.available > 0) {
    send_api_error(id, &ec);
    return;
  }
  g_step_active = 1;                /* it replaces one that has not ended */
  g_step_dropped = 0;
  send_ok(id);
  g_resume = 1;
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
  int          statement;
  int          number;
  int          kind;
  int          size;
  int          count;
  int          bytes = 0;
  int          watched = 0;
  int          i;
  thread_t     thread;
  attributes_t attributes;
  error_code_t ec;
  line_t       line;
  watch_t      *watch = find_watch(0);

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
  if (register_view(index, &ec) != 0 || set_scope(index, atoi(f[4]), &ec) != 0) {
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
  result = submit_command(index, command, &size, &ec);
  if (result == NULL && memcmp(ec.msgid, "CPF7E63", 7) == 0) {       /* its size was not known */
    sprintf(command, "WATCH %s : %d", f[2], WATCH_LENGTH);
    result = submit_command(index, command, &size, &ec);
  }
  if (result == NULL) {
    send_api_error(id, &ec);
    return;
  }

  number = 0;
  count = get_int(result + 8);
  for (i = 0; i < count && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = result + 12 + i * 12;
    if ((unsigned char) record[0] == 17) {
      number = get_int(record + 4);
      watched = get_int(record + 8);
    }
  }
  free(result);
  if (number == 0) {
    send_error(id, "", "The debugger did not return the number of the watch");
    return;
  }

  memset(watch, 0, sizeof(*watch));
  watch->view = index;
  watch->thread = thread;
  if (f[6][0] == '1' && (statement = statement_view(index, &ec)) >= 0 && load_statements(statement, &ec) == 0
      && (i = map_line(index, atoi(f[4]), statement)) > 0 && read_stack(&thread, &ec) == 0) {
    statement_info(statement, i, &kind, &kind, proc);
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
  watch->number = number;
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, number);
  put_int(&line, watched);
  put_int(&line, bytes > watched ? bytes : watched);
  send_line(&line);
}

/* UNWATCH number */
static void cmd_unwatch(int id, char f[][MAX_FIELD])
{
  int          number = atoi(f[2]);
  watch_t     *watch = number > 0 ? find_watch(number) : NULL;
  error_code_t ec;

  if (watch != NULL && clear_watch(watch, &ec) != 0)
    send_api_error(id, &ec);
  else
    send_ok(id);
}

/* SKIP: go on as if the watch had not stopped the program. A step goes on by itself. */
static void cmd_skip(int id)
{
  if (g_state != ST_STOPPED) {
    send_error(id, "", "The program is not stopped");
    return;
  }
  send_ok(id);
  g_resume = 1;
}

static void cmd_pause(int id)
{
  error_code_t ec;

  if (g_state != ST_RUNNING) {
    send_ok(id);
    return;
  }
  init_error(&ec);
  QteStopDebuggedJob((void *) &ec);
  if (ec.available > 0)
    send_api_error(id, &ec);
  else
    send_ok(id);
}
