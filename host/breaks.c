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

static int is_breakpoint_pending(void);

static int find_position(const positions_t *list, int view, int line)
{
  int i;
  for (i = 0; i < list->count; i++)
    if (list->items[i].view == view && list->items[i].line == line)
      return i;
  return -1;
}

/*
 * The line of a breakpoint in this list where the program has stopped: IBM i reports the last part of a statement, see
 * same_statement. The given line if there is none.
 */
static int listed_line(const positions_t *list, int view, int line)
{
  int i;

  if (find_position(list, view, line) >= 0)
    return line;
  for (i = 0; i < list->count; i++)
    if (list->items[i].view == view && same_statement(view, list->items[i].line, line))
      return list->items[i].line;
  return line;
}

static int is_listed(const positions_t *list, int view, int line)
{
  return find_position(list, view, listed_line(list, view, line)) >= 0;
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
 * A jump label has a statement of its own without code, for example at the end of an SQL loop with a label. IBM i then
 * reports it for a breakpoint at the next statement (seen on 7.5). Returns the line of the breakpoint in this case,
 * otherwise the given one. Not if there can be a breakpoint at the given one, too.
 */
static int skip_label(int statement, int line)
{
  int          number;
  int          type;
  char         proc[MAX_NAME];
  char         next[MAX_NAME];
  error_code_t ec;

  if (find_position(&g_user, statement, line + 1) < 0 || find_position(&g_user, statement, line) >= 0
      || find_position(&g_temporary, statement, line) >= 0 || find_position(&g_renewals, statement, line) >= 0
      || is_breakpoint_pending() || has_parts(statement, line) || load_statements(statement, &ec) != 0 || line < 1 || line >= statement_count(statement))
    return line;
  statement_info(statement, line, &number, &type, proc);
  if (!is_code(type))
    return line;
  statement_info(statement, line + 1, &number, &type, next);
  return strcmp(proc, next) == 0 ? line + 1 : line;
}

/* The loop of a breakpoint by its second check, or by another part of that statement. -1 = none */
static int find_loop(int statement, int line)
{
  int i;
  for (i = 0; i < g_loop_count; i++)
    if (g_loops[i].statement == statement && same_statement(statement, g_loops[i].again, line))
      return i;
  return -1;
}

/*
 * The counter of a breakpoint where the program has stopped, -1 = none. In SQL, a line has many statements, and
 * it can stop at another one than IBM i has told for the breakpoint.
 */
static int find_stop_counter(int view, int statement_line, int view_line)
{
  int          i;
  int          found;
  int          loop;
  int          statement;
  error_code_t ec;

  if (g_counter_count == 0 || view < 0 || (statement = statement_view(view, &ec)) < 0)
    return -1;
  if ((loop = find_loop(statement, statement_line)) >= 0)
    statement_line = g_loops[loop].first;
  found = find_counter(statement, statement_line);
  for (i = 0; i < g_counter_count && found < 0; i++)
    if (g_counters[i].statement.view == statement && same_statement(statement, g_counters[i].statement.line, statement_line))
      found = i;                    /* IBM i reports the last part of the statement */
  for (i = 0; i < g_counter_count && found < 0 && find_position(&g_user, statement, statement_line) < 0; i++)
    if (g_counters[i].view == view && g_counters[i].line == view_line)
      found = i;
  return found;
}

/* A breakpoint is removed that wake_watches could have set. The next change sets it again */
static void drop_wake(int view, int line)
{
  g_wake_views.count = 0;
  drop_position(&g_wakes, view, line);
  drop_position(&g_woken, view, line);
}

static void remove_at(int view, int line)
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

static void remove_statement_breakpoint(int view, int line)
{
  remove_at(view, line);
  drop_wake(view, line);
}

/*
 * SQL: is this the line of a WHILE, maybe with a label? IBM i formats the source, so a statement starts in a line of
 * its own and its words are in upper case.
 */
static int is_loop_line(int view, int line)
{
  char         buffer[16 + TEXT_WIDTH + 1];
  int          size = 16 + TEXT_WIDTH;
  int          count = 1;
  int          width = TEXT_WIDTH;
  const char  *word;
  const char  *end;
  error_code_t ec;

  if (!is_sql_routine(view))
    return 0;
  init_error(&ec);
  memset(buffer, 0, sizeof(buffer));
  do {
    QteRetrieveViewText((void *) buffer, (void *) &size, (void *) &g_views[view].id, (void *) &line,
                        (void *) &count, (void *) &width, (void *) &ec);
  } while (try_again(&ec));
  if (get_int(buffer + 8) < 1)              /* the text is also there with the error that the source was changed */
    return 0;
  word = buffer + 16 + 12;                  /* sequence number */
  word += strspn(word, " ");
  if (word[0] == '"' && (end = strchr(word + 1, '"')) != NULL)
    end++;
  else
    end = word + strcspn(word, " :(");
  end += strspn(end, " ");
  if (end[0] == ':')
    word = end + 1 + strspn(end + 1, " ");
  return strncmp(word, "WHILE", 5) == 0 && (word[5] == ' ' || word[5] == '(' || word[5] == '\0');
}

/*
 * A WHILE of SQL is a for loop in the generated C program. Its condition is checked at two places: before the first
 * pass, and after the last statement of the loop. IBM i only sets a breakpoint at the first one (seen on 7.5).
 * Returns the line of the other one in the statement view, 0 = there is none.
 */
static int second_check(int view, int view_line, int statement, int first)
{
  int          line;
  int          number;
  int          type;
  int          is_left = 0;
  char         proc[MAX_NAME];
  char         other[MAX_NAME];
  error_code_t ec;

  if (statement < 0 || first < 1 || !is_loop_line(view, view_line) || load_statements(statement, &ec) != 0
      || first > statement_count(statement))
    return 0;
  statement_info(statement, first, &number, &type, proc);
  for (line = first + 1; line <= statement_count(statement); line++) {
    statement_info(statement, line, &number, &type, other);
    if (strcmp(proc, other) != 0)
      return 0;
    if (map_line(statement, line, view) != view_line)
      is_left = 1;
    else if (is_left)
      return line;
  }
  return 0;
}

static void remove_second_check(int statement, int line)
{
  remove_statement_breakpoint(statement, line);
  drop_condition(statement, line);
  drop_position(&g_user, statement, line);
}

/* The breakpoint at the first check was removed */
static void drop_loop(int statement, int first)
{
  int i;
  for (i = 0; i < g_loop_count; i++) {
    if (g_loops[i].statement == statement && g_loops[i].first == first) {
      int again = g_loops[i].again;
      g_loops[i] = g_loops[--g_loop_count];
      g_list_changes++;
      remove_second_check(statement, again);
      return;
    }
  }
}

/* The client has set a breakpoint: if it is at a WHILE, also set the second one. Condition: empty = none */
static void add_loop(int view, int view_line, int statement, int first, const char *condition)
{
  int          again = second_check(view, view_line, statement, first);
  int          changes;
  int          capacity;
  int          column = 1;
  int          line;
  int          size;
  int          i;
  char         command[MAX_FIELD + 64];
  char        *result;
  void        *grown;
  error_code_t ec;

  if (again == 0)
    return;
  do {
    changes = g_list_changes;
    if (find_position(&g_user, statement, first) < 0)
      return;                       /* the client has removed the breakpoint at a stop in the meantime */
    for (i = 0; i < g_loop_count && (g_loops[i].statement != statement || g_loops[i].first != first); i++)
      ;
    if (i < g_loop_count)
      break;
    capacity = g_loop_capacity;
    grown = list_with_room(g_loops, i, &capacity, sizeof(loop_t));
    if (grown == NULL)
      return;
  } while (changes != g_list_changes);
  if (i == g_loop_count) {
    g_loops = (loop_t *) grown;
    g_loop_capacity = capacity;
    g_loops[i].statement = statement;
    g_loops[i].first = first;
    g_loops[i].again = again;
    g_loop_count = i + 1;
    g_list_changes++;
  }

  init_error(&ec);
  if (condition[0] != '\0') {
    sprintf(command, "BREAK %d WHEN %s", again, condition);
    add_condition(statement, again, statement, command);
  } else {
    drop_condition(statement, again);
  }
  add_position(&g_user, statement, again);
  if (condition[0] != '\0') {
    result = submit_command(statement, command, &size, &ec);
    free(result);
  } else {
    do {
      QteAddBreakpoint((void *) &g_views[statement].id, (void *) &again, (void *) &column, (void *) &line, (void *) &ec);
    } while (try_again(&ec));
  }
  if (ec.available > 0) {
    drop_loop(statement, first);
    log_api_error("The breakpoint at the WHILE only stops before the first pass", &ec);
  } else if (find_position(&g_user, statement, first) < 0) {
    remove_second_check(statement, again);      /* removed at a stop while the API was running */
  }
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

static watch_t *find_free_watch(void)
{
  int i;
  for (i = 0; i < MAX_WATCHES; i++)
    if (g_watches[i].number == 0 && !g_watches[i].is_kept)
      return &g_watches[i];
  return NULL;
}

/* The same with the number that the client knows */
static watch_t *find_client_watch(int client)
{
  int i;
  for (i = 0; i < MAX_WATCHES; i++)
    if ((g_watches[i].number != 0 || g_watches[i].is_kept) && g_watches[i].client == client)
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

/* Returns 0 if it worked. The entry is free in any case, if it isn't kept: IBM i removes some watches by itself. */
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
 * After an OPM program has ended with LR or STOP RUN, IBM i uses the storage of its variables for something else, but the
 * watch stays for the next call. No other program can change such a variable before that.
 */
static int is_program_gone(const watch_t *watch)
{
  const view_t *view = &g_views[watch->view];
  int           i;
  error_code_t  ec;

  if (watch->is_local || view->module[0] != '\0' || read_stack(&g_stop_thread, &ec) != 0)
    return 0;
  for (i = 0; i < g_frame_count; i++)
    if (strcmp(g_frames[i].pgm, view->pgm) == 0 && strcmp(g_frames[i].lib, view->lib) == 0)
      return 0;
  return g_frame_count > 0 && g_frame_count < MAX_FRAMES;      /* otherwise, there can be more */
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

/*
 * IBM i uses the storage of a procedure again when it has ended. Then the watch of a variable there overlaps with a new
 * one. The kept ones come back with the next call of their procedure. Returns the number of watches that are cleared.
 */
static int clear_ended_watches(void)
{
  int          i;
  int          count = 0;
  error_code_t ec;

  for (i = 0; i < MAX_WATCHES; i++) {
    if (!g_watches[i].is_kept || g_watches[i].number == 0 || is_watch_valid(&g_watches[i]))
      continue;
    clear_watch(&g_watches[i], &ec);
    count++;
  }
  return count;
}
