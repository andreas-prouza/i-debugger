/* Part of idbg.c: breakpoints, step out and watches */

/* ------------------------------------------------------------------ */
/* Lists of breakpoints                                                */
/* ------------------------------------------------------------------ */

static int find_position(const positions_t *list, int view, int line)
{
  int i;
  for (i = 0; i < list->count; i++)
    if (list->items[i].view == view && list->items[i].line == line)
      return i;
  return -1;
}

static void add_position(positions_t *list, int view, int line)
{
  position_t *grown;

  if (find_position(list, view, line) >= 0)
    return;
  grown = (position_t *) realloc(list->items, sizeof(position_t) * (size_t) (list->count + 1));
  if (grown == NULL)
    return;
  list->items = grown;
  list->items[list->count].view = view;
  list->items[list->count].line = line;
  list->count++;
}

static void drop_position(positions_t *list, int view, int line)
{
  int i = find_position(list, view, line);
  if (i >= 0)
    list->items[i] = list->items[--list->count];
}

/* Submit a debug command like BREAK or EVAL. Returns the result, NULL = error. */
static char *submit_command(int view, const char *command, int *size, error_code_t *ec)
{
  char *buffer = NULL;
  int   pass;
  int   len = (int) strlen(command);

  *size = 65536 + len;              /* after an assignment, the result has the whole command */
  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) *size);
    init_error(ec);
    if (grown == NULL) {
      free(buffer);
      return NULL;
    }
    buffer = grown;
    memset(buffer, 0, (size_t) *size);
    QteSubmitDebugCommand((void *) buffer, (void *) size, (void *) &g_views[view].id, (void *) command,
                          (void *) &len, (void *) g_views[view].compiler, (void *) ec);
    if (ec->available > 0) {
      free(buffer);
      return NULL;
    }
    /* Never run a command twice that changes something */
    if (get_int(buffer + 4) <= *size || strchr(command, '=') != NULL)
      break;
    *size = get_int(buffer + 4);
  }
  return buffer;
}

static int find_condition(int view, int line)
{
  int i;
  for (i = 0; i < g_condition_count; i++)
    if (g_conditions[i].statement.view == view && g_conditions[i].statement.line == line)
      return i;
  return -1;
}

static void drop_condition(int view, int line)
{
  int i = find_condition(view, line);
  if (i >= 0) {
    char *command = g_conditions[i].command;
    g_conditions[i] = g_conditions[--g_condition_count];
    free(command);                  /* last: a handler can read the list at any time */
  }
}

static void add_condition(int statement_view, int statement_line, int view, const char *command)
{
  condition_t *old = g_conditions;
  condition_t *grown;
  char        *copy = (char *) malloc(strlen(command) + 1);

  drop_condition(statement_view, statement_line);
  grown = (condition_t *) malloc(sizeof(condition_t) * (size_t) (g_condition_count + 1));
  if (grown == NULL || copy == NULL) {
    free(grown);
    free(copy);
    return;
  }
  if (g_condition_count > 0)
    memcpy(grown, g_conditions, sizeof(condition_t) * (size_t) g_condition_count);
  g_conditions = grown;
  free(old);
  strcpy(copy, command);
  g_conditions[g_condition_count].statement.view = statement_view;
  g_conditions[g_condition_count].statement.line = statement_line;
  g_conditions[g_condition_count].view = view;
  g_conditions[g_condition_count].command = copy;
  g_condition_count++;
}

static void remove_statement_breakpoint(int view, int line)
{
  int          column = 1;
  int          statement;
  error_code_t ec;

  init_error(&ec);
  QteRemoveBreakpoint((void *) &g_views[view].id, (void *) &line, (void *) &column,
                      (void *) &statement, (void *) &ec);
}

/* Remove the breakpoints of a step out, but not those of the client */
static void end_step_out(void)
{
  g_out_depth = 0;
  while (g_temporary.count > 0) {
    position_t item = g_temporary.items[g_temporary.count - 1];
    int        condition = find_condition(item.view, item.line);

    if (find_position(&g_user, item.view, item.line) < 0) {
      remove_statement_breakpoint(item.view, item.line);
    } else if (condition >= 0) {
      int          size;
      error_code_t ec;
      char        *result;

      remove_statement_breakpoint(item.view, item.line);
      result = submit_command(g_conditions[condition].view, g_conditions[condition].command, &size, &ec);
      if (result == NULL)
        log_api_error("A breakpoint with a condition could not be set again", &ec);
      free(result);
    }
    g_temporary.count--;
  }
}

/* Breakpoints on all statements of the procedure of a call stack entry. Returns their number. */
static int start_step_out(const frame_t *frame)
{
  int          view = frame->statement_view;
  int          line;
  int          number;
  int          type;
  int          column = 1;
  int          statement;
  int          found = 0;
  char         proc[MAX_NAME];
  error_code_t ec;

  for (line = 1; line <= statement_count(view); line++) {
    statement_info(view, line, &number, &type, proc);
    if ((type != STMT_NORMAL && type != STMT_PROC_EXIT) || strcmp(proc, frame->proc) != 0)
      continue;
    if (find_position(&g_user, view, line) < 0 || find_condition(view, line) >= 0) {
      /* One with a condition may not stop, so it is replaced until the end of the step */
      if (find_condition(view, line) >= 0)
        remove_statement_breakpoint(view, line);
      init_error(&ec);
      QteAddBreakpoint((void *) &g_views[view].id, (void *) &line, (void *) &column,
                       (void *) &statement, (void *) &ec);
      if (ec.available > 0)
        continue;
      add_position(&g_temporary, view, line);
    }
    found++;
  }
  if (found > 0) {
    g_out_depth = frame->depth;
    g_out_thread = g_thread;
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Watches                                                             */
/* ------------------------------------------------------------------ */

static watch_t *find_watch(int number)
{
  int i;
  for (i = 0; i < MAX_WATCHES; i++)
    if (g_watches[i].number == number)
      return &g_watches[i];
  return NULL;
}

/* Returns 0 if it worked. The entry is free in any case: IBM i removes some watches by itself. */
static int clear_watch(watch_t *watch, error_code_t *ec)
{
  char  command[40];
  char *result;
  int   size;

  sprintf(command, "CLEAR WATCH %d", watch->number);
  watch->number = 0;
  result = submit_command(watch->view, command, &size, ec);
  free(result);
  return result == NULL;
}

/*
 * Is the storage still the one of the variable? A local variable is gone when its procedure has
 * ended. A static one belongs to a procedure, too, but that can be called from another place: then
 * the procedure itself is at the stop position.
 */
static int is_watch_valid(const watch_t *watch)
{
  int          i;
  int          found = 0;
  error_code_t ec;

  if (!watch->is_local)
    return 1;
  if (read_stack(&g_stop_thread, &ec) == 0 && g_frame_count > 0
      && strcmp(g_frames[0].module, watch->module) == 0 && strcmp(g_frames[0].proc, watch->proc) == 0)
    return 1;
  if (read_stack(&watch->thread, &ec) != 0)
    return 0;
  for (i = 0; i < g_frame_count && !found; i++)
    found = g_frames[i].depth == watch->depth && strcmp(g_frames[i].module, watch->module) == 0
         && strcmp(g_frames[i].proc, watch->proc) == 0;
  return found;
}

/*
 * Is the stop position in a new call of the procedure of a watch, which has got the same storage? Not
 * if the procedure has called itself: then the call with the watched variable is still in the stack.
 */
static int is_new_call(const watch_t *watch)
{
  int          i;
  error_code_t ec;

  if (!watch->is_local || !same_thread(&watch->thread, &g_stop_thread) || read_stack(&g_stop_thread, &ec) != 0)
    return 0;
  for (i = 0; i < g_frame_count; i++) {
    int is_same = strcmp(g_frames[i].module, watch->module) == 0 && strcmp(g_frames[i].proc, watch->proc) == 0;
    if (i == 0 ? !is_same : is_same && g_frames[i].depth == watch->depth)
      return 0;
  }
  return g_frame_count > 0;
}
