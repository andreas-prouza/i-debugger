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
  if (*index >= 0 && *index < g_view_count)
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

/* ATTACH job held update-production programs service-programs */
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

  sprintf(command, "STRSRVJOB JOB(%s)", g_job);
  if (run_cl(command, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }

  strcpy(command, "STRDBG");
  append_list(command, "PGM", f[5]);
  append_list(command, "SRVPGM", f[6]);
  strcat(command, " DSPMODSRC(*NO) OPMSRC(*YES) UPDPROD(");
  strcat(command, f[4][0] == '1' ? "*YES" : "*NO");
  strcat(command, ") SRCDBGPGM(");
  strcat(command, g_own_lib);
  strcat(command, "/" PROGRAM_NAME ")");
  if (run_cl(command, &ec) != 0) {
    send_api_error(id, &ec);
    run_cl("ENDSRVJOB", &ec);
    return;
  }
  g_attached = 1;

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
    if (strcmp(g_views[i].view_type, "*STATEMENT") == 0)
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
  char         small_text[8];
  char         small_files[8];
  char        *text;
  char        *files;
  int          text_size = 8;
  int          files_size = 8;
  int          count;
  int          file_count;
  int          i;
  error_code_t ec;
  line_t       line;

  if (!valid_view(id, f[2], &index))
    return;
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  init_error(&ec);
  QteRetrieveViewFile((void *) small_text, (void *) &text_size, (void *) small_files, (void *) &files_size,
                      (void *) "RVFN0100", (void *) &g_views[index].id, (void *) &ec);
  if (ec.available > 0) {
    send_api_error(id, &ec);
    return;
  }
  text_size = get_int(small_text + 4);
  files_size = get_int(small_files + 4);
  if (text_size < 12)
    text_size = 12;
  if (files_size < 12)
    files_size = 12;
  text = (char *) calloc(1, (size_t) text_size);
  files = (char *) calloc(1, (size_t) files_size);
  if (text == NULL || files == NULL) {
    free(text);
    free(files);
    send_error(id, "", "Not enough storage");
    return;
  }
  init_error(&ec);
  QteRetrieveViewFile((void *) text, (void *) &text_size, (void *) files, (void *) &files_size,
                      (void *) "RVFN0100", (void *) &g_views[index].id, (void *) &ec);
  if (ec.available > 0) {
    send_api_error(id, &ec);
    free(text);
    free(files);
    return;
  }

  count = get_int(text + 8);
  file_count = get_int(files + 8);
  for (i = 0; i < count && 12 + (i + 1) * 12 <= text_size; i++) {
    const char *segment = text + 12 + i * 12;
    int         file = get_int(segment);
    char        name[1024];

    name[0] = '\0';
    /* Index 0 is the first file, -1 is text without a file. The names follow the entries, */
    /* and their offsets count from there.                                                  */
    if (file >= 0 && file < file_count && 12 + file_count * 32 <= files_size) {
      const char *entry = files + 12 + file * 32;
      int         offset = 12 + file_count * 32 + get_int(entry);
      int         len = get_int(entry + 4);
      if (offset >= 0 && len >= 0 && offset + len <= files_size) {
        if (memcmp(entry + 8, "RTVF0100", 8) == 0 && len >= 30) {
          char file_name[11];
          char lib[11];
          char member[11];
          from_api(file_name, files + offset, 10);
          from_api(lib, files + offset + 10, 10);
          from_api(member, files + offset + 20, 10);
          sprintf(name, "%s/%s/%s", lib, file_name, member);
        } else {
          from_api(name, files + offset, len < (int) sizeof(name) - 1 ? len : (int) sizeof(name) - 1);
        }
      }
    }
    begin(&line, "D", id);
    put_int(&line, file);
    put(&line, name);
    put_int(&line, get_int(segment + 4));
    put_int(&line, get_int(segment + 8));
    send_line(&line);
  }
  free(text);
  free(files);
  send_ok(id);
}

/* The source was changed after the compilation. Only a warning: the text is returned anyway. */
static int source_changed(const error_code_t *ec)
{
  return memcmp(ec->msgid, "CPF9566", 7) == 0 || memcmp(ec->msgid, "CPF9597", 7) == 0;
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
  char         text[160];
  error_code_t ec;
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
    int count = TEXT_CHUNK;
    int width = TEXT_WIDTH;
    int returned;
    int returned_width;
    int i;

    init_error(&ec);
    memset(buffer, 0, (size_t) size);
    QteRetrieveViewText((void *) buffer, (void *) &size, (void *) &g_views[index].id, (void *) &start,
                        (void *) &count, (void *) &width, (void *) &ec);
    if (ec.available > 0 && source_changed(&ec)) {
      changed = 1;
    } else if (ec.available > 0) {
      send_api_error(id, &ec);
      free(buffer);
      return;
    }
    returned = get_int(buffer + 8);
    returned_width = get_int(buffer + 12);
    if (returned < 1 || returned_width < 1)
      break;
    for (i = 0; i < returned && 16 + (i + 1) * returned_width <= size; i++) {
      const char *row = buffer + 16 + i * returned_width;
      int         len = returned_width;
      while (len > skip && (row[len - 1] == ' ' || row[len - 1] == '\0'))
        len--;
      begin(&line, "D", id);
      put_n(&line, row + skip, len > skip ? len - skip : 0);
      send_line(&line);
    }
    start += returned;
  }
  free(buffer);
  if (changed) {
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

/* The next line with code, starting with the given one. 0 = none */
static int line_with_code(int view, int line, int statement)
{
  int last = line + 500;

  if (last > g_views[view].lines)
    last = g_views[view].lines;
  for (; line <= last; line++) {
    /* A line without code can map to the statement after it, so map it back */
    int statement_line = map_line(view, line, statement);
    if (statement_line > 0) {
      int real_line = map_line(statement, statement_line, view);
      return real_line > 0 ? real_line : line;
    }
  }
  return 0;
}

/*
 * BREAK view line condition / CLEAR view line
 * The answer has the line the breakpoint really is on, and its line in the statement view:
 * breakpoints in several views can be the same one.
 */
static void cmd_breakpoint(int id, char f[][MAX_FIELD], int add)
{
  int          index;
  int          line_number;
  int          column = 1;
  int          statement_line = 0;
  int          statement;
  int          real_line = 0;
  error_code_t ec;
  line_t       line;

  if (!valid_view(id, f[2], &index))
    return;
  line_number = atoi(f[3]);
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  statement = statement_view(index, &ec);

  if (add && f[4][0] != '\0') {
    char  command[MAX_FIELD + 64];
    char *result;
    int   size;

    if (statement >= 0)
      real_line = line_with_code(index, line_number, statement);
    if (real_line == 0) {
      send_error(id, "", "There is no code at or after this line");
      return;
    }
    sprintf(command, "BREAK %d WHEN %s", real_line, f[4]);
    result = debug_command(id, index, command, &size);
    if (result == NULL)
      return;
    free(result);
    statement_line = map_line(index, real_line, statement);
    add_condition(statement, statement_line, index, command);
  } else {
    init_error(&ec);
    if (add)
      QteAddBreakpoint((void *) &g_views[index].id, (void *) &line_number, (void *) &column,
                       (void *) &statement_line, (void *) &ec);
    else
      QteRemoveBreakpoint((void *) &g_views[index].id, (void *) &line_number, (void *) &column,
                          (void *) &statement_line, (void *) &ec);
    if (ec.available > 0) {
      send_api_error(id, &ec);
      return;
    }
    if (add && statement >= 0)
      real_line = map_line(statement, statement_line, index);
    drop_condition(statement, statement_line);
  }

  if (add)
    add_position(&g_user, statement, statement_line);
  else
    drop_position(&g_user, statement, statement_line);
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, real_line > 0 ? real_line : line_number);
  put_int(&line, statement_line);
  send_line(&line);
}
