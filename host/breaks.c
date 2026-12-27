/* Part of idbg.c: breakpoints, step out and watches */

/* ------------------------------------------------------------------ */
/* Lists of breakpoints                                                */
/* ------------------------------------------------------------------ */

/*
 * Room for one more entry of a list. A handler can change the list at any time, also while malloc runs. So the caller
 * starts again if g_list_changes is another number then. The old list is never released, because it can still be in
 * use. The size doubles, so that is not more than the new one.
 */
static void *list_with_room(void *list, int count, int *capacity, size_t size)
{
  void *grown;

  if (count < *capacity)
    return list;
  *capacity = count > 0 ? 2 * count : FIRST_ENTRIES;
  grown = malloc(size * (size_t) *capacity);
  if (grown != NULL && count > 0)
    memcpy(grown, list, size * (size_t) count);
  return grown;
}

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
  void *grown;
  int   changes;
  int   capacity;
  int   i;

  do {
    changes = g_list_changes;
    if (find_position(list, view, line) >= 0)
      return;
    i = list->count;
    capacity = list->capacity;
    grown = list_with_room(list->items, i, &capacity, sizeof(position_t));
    if (grown == NULL)
      return;
  } while (changes != g_list_changes);
  list->items = (position_t *) grown;
  list->capacity = capacity;                /* after the list: a handler must not expect more room than there is */
  list->items[i].view = view;
  list->items[i].line = line;
  list->count = i + 1;
  g_list_changes++;
}

static void drop_position(positions_t *list, int view, int line)
{
  int i = find_position(list, view, line);
  if (i >= 0) {
    list->items[i] = list->items[--list->count];
    g_list_changes++;
  }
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
    do {
      QteSubmitDebugCommand((void *) buffer, (void *) size, (void *) &g_views[view].id, (void *) command,
                            (void *) &len, (void *) g_views[view].compiler, (void *) ec);
    } while (try_again(ec));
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
    g_list_changes++;
    free(command);                  /* last: a handler can read the list at any time */
  }
}

static void add_condition(int statement_view, int statement_line, int view, const char *command)
{
  void *grown;
  char *copy = (char *) malloc(strlen(command) + 1);
  int   changes;
  int   capacity;
  int   i;

  if (copy == NULL)
    return;
  strcpy(copy, command);
  do {
    drop_condition(statement_view, statement_line);     /* also one that a handler has just added */
    changes = g_list_changes;
    i = g_condition_count;
    capacity = g_condition_capacity;
    grown = list_with_room(g_conditions, i, &capacity, sizeof(condition_t));
    if (grown == NULL) {
      free(copy);
      return;
    }
  } while (changes != g_list_changes);
  g_conditions = (condition_t *) grown;
  g_condition_capacity = capacity;
  g_conditions[i].statement.view = statement_view;
  g_conditions[i].statement.line = statement_line;
  g_conditions[i].view = view;
  g_conditions[i].command = copy;
  g_condition_count = i + 1;
  g_list_changes++;
}

static int find_counter(int view, int line)
{
  int i;
  for (i = 0; i < g_counter_count; i++)
    if (g_counters[i].statement.view == view && g_counters[i].statement.line == line)
      return i;
  return -1;
}

/* Returns the number of hits so far, -1 = it had no hit count */
static int drop_counter(int view, int line)
{
  int i = find_counter(view, line);
  int hits = i >= 0 ? g_counters[i].hits : -1;
  if (i >= 0) {
    g_counters[i] = g_counters[--g_counter_count];
    g_list_changes++;
  }
  return hits;
}

static void add_counter(const counter_t *counter)
{
  void *grown;
  int   changes;
  int   capacity;
  int   i;

  do {
    changes = g_list_changes;
    if (find_counter(counter->statement.view, counter->statement.line) >= 0)
      return;                       /* a handler has just added it and may have counted */
    i = g_counter_count;
    capacity = g_counter_capacity;
    grown = list_with_room(g_counters, i, &capacity, sizeof(counter_t));
    if (grown == NULL)
      return;
  } while (changes != g_list_changes);
  g_counters = (counter_t *) grown;
  g_counter_capacity = capacity;
  g_counters[i] = *counter;
  g_counter_count = i + 1;
  g_list_changes++;
}

static int is_count_met(const counter_t *counter)
{
  switch (counter->kind) {
    case HIT_EQ:  return counter->hits == counter->number;
    case HIT_NE:  return counter->hits != counter->number;
    case HIT_LT:  return counter->hits < counter->number;
    case HIT_LE:  return counter->hits <= counter->number;
    case HIT_GT:  return counter->hits > counter->number;
    case HIT_GE:  return counter->hits >= counter->number;
    case HIT_MOD: return counter->hits % counter->number == 0;
    default:      return 1;
  }
}

/* A hit count like GE 10. Returns 0 if it is valid. */
static int parse_hit_count(const char *text, counter_t *counter)
{
  static const char *NAMES[] = { "", "EQ", "NE", "LT", "LE", "GT", "GE", "MOD" };
  char name[4];
  int  i;

  memset(counter, 0, sizeof(*counter));
  if (text[0] == '\0')
    return 0;
  if (sscanf(text, "%3s %d", name, &counter->number) != 2 || counter->number < 0)
    return 1;
  for (i = 1; i <= HIT_MOD; i++)
    if (strcmp(NAMES[i], name) == 0)
      counter->kind = (hit_t) i;
  return counter->kind == HIT_NONE || (counter->kind == HIT_MOD && counter->number == 0);
}

/*
 * The counter of a breakpoint where the program has stopped, -1 = none. In SQL, a line has many statements, and
 * it can stop at another one than IBM i has told for the breakpoint.
 */
static int find_stop_counter(int view, int statement_line, int view_line)
{
  int          i;
  int          found;
  int          statement;
  error_code_t ec;

  if (g_counter_count == 0 || view < 0 || (statement = statement_view(view, &ec)) < 0)
    return -1;
  found = find_counter(statement, statement_line);
  for (i = 0; i < g_counter_count && found < 0 && find_position(&g_user, statement, statement_line) < 0; i++)
    if (g_counters[i].view == view && g_counters[i].line == view_line)
      found = i;
  return found;
}

static void remove_statement_breakpoint(int view, int line)
{
  int          column = 1;
  int          statement;
  error_code_t ec;

  init_error(&ec);
  do {
    QteRemoveBreakpoint((void *) &g_views[view].id, (void *) &line, (void *) &column,
                        (void *) &statement, (void *) &ec);
  } while (try_again(&ec));
}

/* A breakpoint of the client had no condition for some time. Set it again as the client wants it */
static void restore_condition(int view, int line)
{
  int          condition = find_condition(view, line);
  char         command[MAX_FIELD + 64];
  int          size;
  char        *result;
  error_code_t ec;

  if (condition < 0)
    return;
  strcpy(command, g_conditions[condition].command);     /* a handler can change the list while the APIs run */
  condition = g_conditions[condition].view;
  remove_statement_breakpoint(view, line);
  result = submit_command(condition, command, &size, &ec);
  if (result == NULL)
    log_api_error("A breakpoint with a condition could not be set again", &ec);
  free(result);
}

/* Remove the breakpoints of a step out, but not those of the client, and not those of old watches, see add_renewal */
static void end_step_out(void)
{
  g_out_depth = 0;
  while (g_temporary.count > 0) {
    position_t item = g_temporary.items[g_temporary.count - 1];

    if (find_position(&g_renewals, item.view, item.line) < 0) {
      if (find_position(&g_user, item.view, item.line) < 0)
        remove_statement_breakpoint(item.view, item.line);
      else
        restore_condition(item.view, item.line);
    }
    g_temporary.count--;
    g_list_changes++;
  }
}

/* Can the program go on here when a procedure returns to its caller? */
static int is_return_position(int type)
{
  return is_code(type) || type == STMT_PROC_EXIT || type == STMT_BLOCK_END || type == STMT_END;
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
    if (!is_return_position(type) || strcmp(proc, frame->proc) != 0)
      continue;
    if (find_position(&g_user, view, line) < 0 || find_condition(view, line) >= 0) {
      /* One with a condition may not stop, so it is replaced until the end of the step */
      if (find_condition(view, line) >= 0)
        remove_statement_breakpoint(view, line);
      init_error(&ec);
      do {
        QteAddBreakpoint((void *) &g_views[view].id, (void *) &line, (void *) &column,
                         (void *) &statement, (void *) &ec);
      } while (try_again(&ec));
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

/* The same with the number that the client knows */
static watch_t *find_client_watch(int client)
{
  int i;
  for (i = 0; i < MAX_WATCHES; i++)
    if (g_watches[i].number != 0 && g_watches[i].client == client)
      return &g_watches[i];
  return NULL;
}

/* Number of IBM i in the result of WATCH, 0 = there is none */
static int watch_number(const char *result, int size, int *watched)
{
  int number = 0;
  int count = get_int(result + 8);
  int i;

  for (i = 0; i < count && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = result + 12 + i * 12;
    if ((unsigned char) record[0] == 17) {
      number = get_int(record + 4);
      *watched = get_int(record + 8);
    }
  }
  return number;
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
