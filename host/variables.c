/* Part of idbg.c: commands for values and names of variables */

/* Is this the name of a procedure of the module? */
static int is_procedure(int statements, const char *name)
{
  int  line;
  int  number;
  int  type;
  char proc[MAX_NAME];

  for (line = 1; line <= statement_count(statements); line++) {
    statement_info(statements, line, &number, &type, proc);
    if (strcmp(proc, name) == 0)
      return 1;
  }
  return 0;
}

/* Names that the compilers add, and the indicators *IN of RPG */
static int is_hidden_variable(const char *name)
{
  return name[0] == '\0' || name[0] == '*' || name[0] == '_' || strchr(name, ' ') != NULL;
}

/* Send one entry of the result of QteDumpModuleVariables */
static void send_variable(int id, const char *b, int section, const char *scope)
{
  const char *entry = b + section + 12;
  int         is_array = get_int(b + section + 8) == 1;
  int         offset = get_int(entry + (is_array ? 12 : 16));
  int         len = get_int(entry + 20);
  int         type = 0;
  const char *kind = "SCALAR";
  char        name[MAX_NAME];
  char        dimensions[MAX_DIMENSIONS * 24 + 1];
  line_t      line;

  from_api(name, b + offset, len < MAX_NAME - 1 ? len : MAX_NAME - 1);
  if (is_hidden_variable(name))
    return;
  dimensions[0] = '\0';
  if (is_array) {
    const char *field = b + get_int(entry + 4);
    int         count = get_int(entry + 16);
    int         i;

    for (i = 0; i < count && i < MAX_DIMENSIONS; i++)
      sprintf(dimensions + strlen(dimensions), "%s%d:%d", i > 0 ? "," : "",
              get_int(b + get_int(entry + 8) + i * 8), get_int(b + get_int(entry + 8) + i * 8 + 4));
    /* An array of a data structure has one entry per field; the entry of a simple array has no name */
    kind = "ARRAY";
    if (get_int(entry) != 1 || get_int(field + 8) != 0 || get_int(field + 12 + 20) > 0)
      kind = "STRUCTS";
    else
      type = get_int(field + 12);
  } else {
    type = get_int(entry);
  }
  begin(&line, "D", id);
  put(&line, scope);
  put(&line, kind);
  put_int(&line, type);
  put(&line, dimensions);
  put(&line, name);
  send_line(&line);
}

/* Read the class and the bounds of a variable in the scope of the last QUAL. Returns 0 if it worked. */
static int read_attributes(int view, const char *name, attributes_t *result)
{
  char         command[MAX_EXPRESSION + 16];
  char        *buffer;
  int          size;
  int          count;
  int          bounds = 0;
  int          i;
  error_code_t ec;

  memset(result, 0, sizeof(*result));
  if (strlen(name) > MAX_EXPRESSION)
    return 1;
  sprintf(command, "ATTR %s", name);
  buffer = submit_command(view, command, &size, &ec);
  if (buffer == NULL)
    return 1;
  /* A class (12) and its size. An array has its dimensions (14), bounds (15) and a class for the elements */
  count = get_int(buffer + 8);
  for (i = 0; i < count && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = buffer + 12 + i * 12;
    int         type = (unsigned char) record[0];

    if (type == 12) {
      result->class = get_int(record + 4);
      if (result->dimensions == 0)
        result->bits = get_int(record + 8);
    } else if (type == 14) {
      result->dimensions = get_int(record + 4);
    } else if (type == 15 && bounds < MAX_DIMENSIONS) {
      result->bounds[bounds][0] = get_int(record + 4);
      result->bounds[bounds++][1] = get_int(record + 8);
    }
  }
  if (result->dimensions > bounds)
    result->dimensions = bounds;
  free(buffer);
  return 0;
}

/* Send one variable that EVAL has returned. Arrays and pointers of C both have the class of a pointer. */
static void send_evaluated(int id, int view, const char *name, int class, const char *scope)
{
  attributes_t attributes;
  char         dimensions[MAX_DIMENSIONS * 24 + 1];
  char         target[MAX_EXPRESSION + 8];
  const char  *kind = "SCALAR";
  int          i;
  line_t       line;

  dimensions[0] = '\0';
  if (class == CLASS_POINTER && read_attributes(view, name, &attributes) == 0) {
    if (attributes.dimensions > 0) {
      for (i = 0; i < attributes.dimensions; i++)
        sprintf(dimensions + strlen(dimensions), "%s%d:%d", i > 0 ? "," : "",
                attributes.bounds[i][0], attributes.bounds[i][1]);
      class = attributes.class;
      kind = class == 0 || class == CLASS_STRUCT ? "STRUCTS" : "ARRAY";
    } else {
      kind = "POINTER";
      sprintf(target, "*%s", name);
      class = read_attributes(view, target, &attributes) == 0 && attributes.dimensions == 0 ? attributes.class : 0;
    }
  }
  begin(&line, "D", id);
  put(&line, scope);
  put(&line, kind);
  put_int(&line, class);
  put(&line, dimensions);
  put(&line, name);
  send_line(&line);
}

/*
 * Send the variables that EVAL returns for an expression. Names with two underscores belong to the
 * compiler, for example __func__. Returns 0 if it worked.
 */
static int describe(int id, int view, const char *expression, const char *scope, int with_hidden, error_code_t *ec)
{
  char  command[MAX_FIELD + 16];
  char  name[MAX_EXPRESSION];
  char *buffer;
  int   size;
  int   count;
  int   i;

  strcpy(command, "EVAL ");
  strcat(command, expression);
  buffer = submit_command(view, command, &size, ec);
  if (buffer == NULL)
    return 1;
  name[0] = '\0';
  count = get_int(buffer + 8);
  for (i = 0; i < count && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = buffer + 12 + i * 12;
    int         type = (unsigned char) record[0];
    int         offset = get_int(record + 4);
    int         len = get_int(record + 8);

    if (type == 7) {
      name[0] = '\0';
      if (offset >= 0 && len >= 0 && offset + len <= size && len < (int) sizeof(name))
        from_api(name, buffer + offset, len);
    } else if (type == 9 && name[0] != '\0' && (with_hidden || strncmp(name, "__", 2) != 0)) {
      send_evaluated(id, view, name, (unsigned char) record[4], scope);
    }
  }
  free(buffer);
  return 0;
}

/* Set the scope for the next commands. The debugger doesn't accept everything after QUAL in one command. */
static int set_scope(int view, int line, error_code_t *ec)
{
  char  command[32];
  int   size;
  char *result;

  sprintf(command, "QUAL %d", line);
  result = submit_command(view, command, &size, ec);
  free(result);
  return result == NULL;
}

static void send_too_long(int id)
{
  char text[80];

  sprintf(text, "The expression is too long, IBM i accepts up to %d characters", MAX_COMMAND);
  send_error(id, "", text);
}

/* PART text: the first parts of an expression that is too long for one line. EVAL has the last one. */
static void cmd_part(int id, char f[][MAX_FIELD])
{
  int   len = (int) strlen(f[2]);
  char *grown = NULL;

  if (g_expression_len >= 0 && g_expression_len + len <= MAX_COMMAND)
    grown = (char *) realloc(g_expression, (size_t) (g_expression_len + len + 1));
  if (grown == NULL) {
    g_expression_len = -1;          /* the next EVAL must not run without this part */
    send_too_long(id);
    return;
  }
  g_expression = grown;
  strcpy(g_expression + g_expression_len, f[2]);
  g_expression_len += len;
  send_ok(id);
}

/* Has the expression a format, for example  NAME :C 2000 ? Not in a text, and not the :: of C++ */
static int has_format(const char *expression)
{
  const char *p;
  char        quote = '\0';

  for (p = expression; *p != '\0'; p++) {
    if (quote != '\0') {
      if (*p == quote)
        quote = '\0';
    } else if (*p == '\'' || *p == '"') {
      quote = *p;
    } else if (*p == ':' && p[1] == ':') {
      p++;
    } else if (*p == ':') {
      return 1;
    }
  }
  return 0;
}

/* The variable of an expression: EVAL returns  NAME = 'ABC'  as the name after an assignment */
static void variable_name(char *name)
{
  char *p;
  char  quote = '\0';

  for (p = name; *p != '\0'; p++) {
    if (quote != '\0') {
      if (*p == quote)
        quote = '\0';
    } else if (*p == '\'' || *p == '"') {
      quote = *p;
    } else if (*p == '=') {
      from_api(name, name, (int) (p - name));
      return;
    }
  }
}

/* Length of a text without the blanks and zero bytes at its end */
static int text_length(const char *text, int len)
{
  while (len > 0 && (text[len - 1] == ' ' || text[len - 1] == '\0'))
    len--;
  return len;
}

/* EVAL name :format count. Returns the text of the value or NULL. *buffer must be freed in any case. */
static const char *eval_format(int view, int scope, const char *name, const char *format, int count, int *len, char **buffer)
{
  char         command[MAX_EXPRESSION + 64];
  int          size;
  int          i;
  error_code_t ec;

  sprintf(command, "QUAL %d EVAL %s :%s %d", scope, name, format, count);
  *buffer = submit_command(view, command, &size, &ec);
  if (*buffer == NULL)
    return NULL;
  for (i = 0; i < get_int(*buffer + 8) && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = *buffer + 12 + i * 12;
    int         offset = get_int(record + 4);

    *len = get_int(record + 8);
    if ((unsigned char) record[0] == 8 && offset >= 0 && *len >= 0 && offset + *len <= size)
      return *buffer + offset;
  }
  return NULL;
}

/* Can a varying variable have this length, and its text start at "data"? Text and len are what EVAL has returned. */
static int is_length(int current, int max, const char *data, int data_len, const char *text, int len)
{
  int compared = current < len ? current : len;

  return current >= text_length(text, len) && current <= max && compared <= data_len
      && memcmp(data, text, (size_t) compared) == 0;
}

/*
 * The storage of a varying variable is the current length in 2 or 4 bytes, the text and then old data.
 * Returns the state of the value, as read_long_value.
 */
static const char *read_varying(const char *storage, int read, int bytes, const char **text, int *len)
{
  const unsigned char *b = (const unsigned char *) storage;
  int                  short_length;
  int                  long_length;
  int                  is_short;
  int                  is_long;
  int                  prefix;
  int                  current;

  if (read < 4)
    return "CUT";
  short_length = b[0] * 256 + b[1];
  long_length = b[0] > 0 ? -1 : (b[1] * 256 + b[2]) * 256 + b[3];
  is_short = is_length(short_length, bytes - 2, storage + 2, read - 2, *text, *len);
  is_long = is_length(long_length, bytes - 4, storage + 4, read - 4, *text, *len);
  if (!is_short && !is_long)
    return "CUT";
  /* Both are possible if the text starts with many blanks. A short length 0 is not likely then, */
  /* unless there are blanks as old data behind it.                                              */
  if (is_short && is_long && short_length != long_length
      && (short_length != 0 || (storage[2] == ' ' && storage[3] == ' ')))
    return "CUT";
  prefix = is_long ? 4 : 2;
  current = is_long ? long_length : short_length;
  *text = storage + prefix;
  *len = current < read - prefix ? current : read - prefix;
  return *len == current ? "" : "CUT";
}

/*
 * EVAL returns only the start of a long character variable. Read all of it, in the scope of the
 * last QUAL. Returns the state of the value for the client: "" = text and len are the complete
 * value, CUT = only the start is known. If *buffer is set, it has the text and must be freed.
 */
static const char *read_long_value(int view, int scope, char *name, int is_unicode, const char **text, int *len,
                                   char **buffer, attributes_t *attributes)
{
  const char *storage;
  int         read = 0;
  int         length;                           /* in characters, with the current length of a varying one */

  *buffer = NULL;
  variable_name(name);
  if (read_attributes(view, name, attributes) != 0)
    return *len < (is_unicode ? UNICODE_LENGTH : EVAL_LENGTH) ? "" : "CUT";
  length = attributes->bits / (is_unicode ? 16 : 8);
  if (length <= *len)
    return "";

  if (is_unicode && attributes->class != CLASS_FIXED) {
    /* Its length can only be read in hexadecimal, 2 or 4 bytes. Is the value longer than what EVAL returns? */
    char hex[9];
    int  known = text_length(*text, *len);
    int  short_length;
    int  long_length;
    int  is_short;
    int  is_long;

    storage = eval_format(view, scope, name, "X", 4, &read, buffer);
    if (attributes->class != CLASS_VARYING || storage == NULL || read < 8)
      return "CUT";
    memcpy(hex, storage, 8);
    hex[8] = '\0';
    long_length = (int) strtoul(hex, NULL, 16);
    hex[4] = '\0';
    short_length = (int) strtoul(hex, NULL, 16);
    is_short = short_length >= known && short_length < length;
    is_long = long_length >= known && long_length < length;
    if ((!is_short && !is_long) || (is_short && short_length > *len) || (is_long && long_length > *len))
      return "CUT";
    return "";
  }

  storage = eval_format(view, scope, name, is_unicode ? "U" : "C", length < MAX_VALUE ? length : MAX_VALUE, &read, buffer);
  if (storage == NULL || read < *len)
    return "CUT";
  if (attributes->class == CLASS_VARYING)
    return read_varying(storage, read, length, text, len);
  /* It must start with what is already known */
  if (attributes->class != CLASS_FIXED || memcmp(storage, *text, (size_t) text_length(*text, *len)) != 0)
    return "CUT";
  *text = storage;
  *len = read;
  return read >= length ? "" : "CUT";
}

/* A text without everything in parentheses: the elements of an array have the same attributes */
static void without_indexes(char *to, const char *name)
{
  int depth = 0;

  for (; *name != '\0'; name++) {
    if (*name == ')')
      depth--;
    if (depth == 0)
      *to++ = *name;
    if (*name == '(')
      depth++;
  }
  *to = '\0';
}

/*
 * EVAL returns the CCSID of a text only if it is the only value, and not for the fields of a data
 * structure. If a data structure is based on a pointer that is not set, its fields are full of
 * asterisks, and only a field alone is an error (CPF8E17, or CPF8E1E for the elements of an array
 * after the first one). So read this field alone.
 * Returns the CCSID, 0 = that of the job, NOT_SET = the pointer is not set.
 */
#define NOT_SET -1
static int field_ccsid(int view, int scope, const char *name, int has_asterisks)
{
  char         command[MAX_EXPRESSION + 32];
  char        *buffer;
  int          size;
  int          result = 0;
  int          i;
  error_code_t ec;

  sprintf(command, "QUAL %d EVAL %s", scope, name);
  buffer = submit_command(view, command, &size, &ec);
  if (buffer == NULL)
    return has_asterisks && ec.available > 0 ? NOT_SET : 0;
  for (i = 0; i < get_int(buffer + 8) && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = buffer + 12 + i * 12;
    if (record[0] == 9 && (unsigned char) record[4] == CLASS_FIXED)
      result = get_int(record + 8);
  }
  free(buffer);
  return result;
}

static int only_asterisks(const char *text, int len)
{
  int i;

  for (i = 0; i < len; i++)
    if (text[i] != '*')
      return 0;
  return len > 0;
}

/*
 * EVAL expression [view line [thread]], for example  COUNT  or  COUNT = 5
 * View and line set the scope, for example to a caller. Default: the stop position.
 */
static void cmd_eval(int id, char f[][MAX_FIELD])
{
  char        *command;
  char        *buffer;
  int          first_len = g_expression_len;
  int          view = g_stop_view;
  int          scope = g_stop_line;
  int          size;
  int          count;
  int          with_format;
  int          values = 0;
  int          known_ccsid = 0;
  int          i;
  char         name[MAX_EXPRESSION];
  char         known_name[MAX_EXPRESSION];
  thread_t     thread;
  error_code_t ec;

  g_expression_len = 0;             /* also after an error: the parts are only for this command */
  if (first_len < 0 || first_len + (int) strlen(f[2]) > MAX_COMMAND) {
    send_too_long(id);
    return;
  }
  if (f[3][0] != '\0') {
    if (!valid_view(id, f[3], &view))
      return;
    scope = atoi(f[4]);
  }
  if (g_state != ST_STOPPED || view < 0) {
    send_error(id, "", "The program is not stopped at a source line");
    return;
  }
  if (register_view(view, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  if (!valid_thread(id, f[5], &thread))
    return;
  command = (char *) malloc((size_t) first_len + strlen(f[2]) + 32);
  if (command == NULL) {
    send_error(id, "", "Not enough storage");
    return;
  }
  /* QUAL sets the scope, otherwise local variables are not found */
  sprintf(command, "QUAL %d EVAL ", scope);
  if (first_len > 0)
    strcat(command, g_expression);
  strcat(command, f[2]);
  with_format = has_format(command);
  buffer = debug_command(id, view, command, &size);
  free(command);
  if (buffer == NULL)
    return;

  /* Every value comes as text (7), value (8) and type (9); a structure returns one set per field */
  name[0] = '\0';
  known_name[0] = '\0';
  count = get_int(buffer + 8);
  for (i = 0; i < count && 12 + (i + 1) * 12 <= size; i++)
    values += buffer[12 + i * 12] == 8;
  for (i = 0; i < count && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = buffer + 12 + i * 12;
    int         type = (unsigned char) record[0];     /* an enum of one byte, the next three are not used */
    int         offset = get_int(record + 4);
    int         len = get_int(record + 8);

    if ((type == 7 || type == 8) && (offset < 0 || len < 0 || offset + len > size))
      continue;
    if (type == 7) {
      from_api(name, buffer + offset, len < (int) sizeof(name) - 1 ? len : (int) sizeof(name) - 1);
    } else if (type == 8) {
      const char  *text = buffer + offset;
      const char  *state = "";
      char        *long_value = NULL;
      int          has_class = i + 1 < count && 12 + (i + 2) * 12 <= size && record[12] == 9;
      int          class = has_class ? (unsigned char) record[16] : 0;
      int          ccsid = class == CLASS_FIXED ? get_int(record + 20) : 0;
      int          is_unicode = class == CLASS_UNICODE;
      int          has_asterisks = only_asterisks(text, text_length(text, len));
      int          is_ascii;
      attributes_t attributes;

      attributes.class = 0;
      /* Never evaluate an assignment again */
      if (!with_format && strchr(name, '=') == NULL && ((values > 1 && class == CLASS_FIXED && ccsid == 0) || has_asterisks)) {
        char field[MAX_EXPRESSION];

        without_indexes(field, name);
        if (strcmp(field, known_name) != 0 || has_asterisks)
          known_ccsid = field_ccsid(view, scope, name, has_asterisks);
        strcpy(known_name, field);
        ccsid = known_ccsid;
      }
      if (ccsid == NOT_SET) {
        send_value(id, name, "", 0, "NULL", 0, -1);
        continue;
      }
      if (!use_ccsid(ccsid))
        ccsid = 0;
      is_ascii = ccsid != 0 && g_ccsid_ascii;
      /* A varying one is padded with blanks of EBCDIC in any case, so read its length */
      if ((len >= (is_unicode ? UNICODE_LENGTH : 1000) || is_ascii) && !with_format)
        state = set_scope(view, scope, &ec) == 0
          ? read_long_value(view, scope, name, is_unicode, &text, &len, &long_value, &attributes) : "CUT";
      if (!is_ascii) {
        len = text_length(text, len);
      } else {
        if (state[0] != '\0')
          len = text_length(text, len);
        while (len > 0 && (text[len - 1] == U_BLANK || text[len - 1] == '\0'))
          len--;
      }
      send_value(id, name, text, len, state, ccsid, !is_ascii ? -1 : attributes.class == CLASS_FIXED ? attributes.bits / 8
        : attributes.class == CLASS_VARYING ? 0 : -1);
      free(long_value);
    }
  }
  free(buffer);
  send_ok(id);
}

/* First line with code of a procedure, 0 = not found */
static int first_line(int view, int statements, const char *name)
{
  int  line;
  int  number;
  int  type;
  char proc[MAX_NAME];

  for (line = 1; line <= statement_count(statements); line++) {
    statement_info(statements, line, &number, &type, proc);
    if (type == STMT_NORMAL && strcmp(proc, name) == 0)
      return map_line(statements, line, view);
  }
  return 0;
}

/*
 * The variables of a procedure in C and C++: no API lists them, but the debugger evaluates them all.
 * That fails if one of them has a name the debugger can't read, for example "null". Then the
 * variables of an inner block are left out. Returns 0 if it worked.
 */
static int local_variables(int id, int view, int statements, const char *proc, int line)
{
  static const char all[] = "%LOCALVARS";
  int          first;
  error_code_t ec;

  if (set_scope(view, line, &ec) == 0 && describe(id, view, all, "LOCAL", 0, &ec) == 0)
    return 0;
  first = first_line(view, statements, proc);
  return first == 0 || first == line || set_scope(view, first, &ec) != 0
      || describe(id, view, all, "LOCAL", 0, &ec) != 0;
}

/*
 * DESCRIBE view line thread expressions: kind and class of C expressions, separated by commas.
 * What the debugger doesn't know is left out: the client guesses the names of global variables.
 */
static void cmd_describe(int id, char f[][MAX_FIELD])
{
  int          index;
  char        *expression = f[5];
  thread_t     thread;
  error_code_t ec;

  if (!valid_view(id, f[2], &index))
    return;
  if (g_state != ST_STOPPED) {
    send_error(id, "", "The program is not stopped");
    return;
  }
  if (!valid_thread(id, f[4], &thread))
    return;
  if (register_view(index, &ec) != 0 || set_scope(index, atoi(f[3]), &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  while (expression != NULL && expression[0] != '\0') {
    char *next = strchr(expression, ',');
    if (next != NULL)
      *next++ = '\0';
    describe(id, index, expression, "GLOBAL", 1, &ec);
    expression = next;
  }
  send_ok(id);
}

/*
 * VARS view procedure [line thread]: names of the variables that can be used in a procedure, without
 * values. The line is the position in the procedure, it is needed for C and C++.
 */
static void cmd_variables(int id, char f[][MAX_FIELD])
{
  int          index;
  int          statements;
  int          size = 262144;
  int          names_only = 0;
  int          pass;
  int          section;
  int          i;
  int          count;
  char         qualified[20];
  char         type[10];
  char         module[10];
  const char  *scope = "";
  char        *buffer = NULL;
  thread_t     thread;
  error_code_t ec;

  if (!valid_view(id, f[2], &index))
    return;
  if (register_view(index, &ec) != 0 || (statements = statement_view(index, &ec)) < 0
      || load_statements(statements, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  to_api(qualified, g_views[index].pgm, 10);
  to_api(qualified + 10, g_views[index].lib, 10);
  to_api(type, g_views[index].type, 10);
  to_api(module, g_views[index].module, 10);

  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) size);
    if (grown == NULL) {
      free(buffer);
      send_error(id, "", "Not enough storage");
      return;
    }
    buffer = grown;
    memset(buffer, 0, (size_t) size);
    init_error(&ec);
    QteDumpModuleVariables((void *) buffer, (void *) &size, (void *) "DMPV0100", (void *) qualified,
                           (void *) type, (void *) module, (void *) &names_only,
                           (void *) "                ", (void *) &ec);
    if (ec.available > 0) {
      free(buffer);
      if (memcmp(ec.msgid, "CPF956E", 7) == 0 && g_state == ST_STOPPED && f[4][0] != '\0') {
        if (!valid_thread(id, f[5], &thread))
          return;
        if (local_variables(id, index, statements, f[3], atoi(f[4])) == 0) {
          send_ok(id);
          return;
        }
      }
      send_api_error(id, &ec);
      return;
    }
    if (get_int(buffer + 4) <= size)
      break;
    size = get_int(buffer + 4);
  }

  /* The variables follow the block they belong to. The fields of an array are not in this chain. */
  count = get_int(buffer + 8);
  section = 48;
  for (i = 0; i < count && section >= 48 && section + 12 <= get_int(buffer); i++) {
    if (get_int(buffer + section + 8) == 2) {
      const char *entry = buffer + section + 12;
      int         len = get_int(entry + 8);
      char        block[MAX_NAME];

      from_api(block, buffer + get_int(entry + 4), len < MAX_NAME - 1 ? len : MAX_NAME - 1);
      if (block[0] == '\0')
        scope = "GLOBAL";
      else if (strcmp(block, f[3]) == 0)
        scope = "LOCAL";
      else if (strcmp(scope, "LOCAL") != 0 || is_procedure(statements, block))
        scope = "";                   /* otherwise it is a block inside of the procedure */
    } else if (scope[0] != '\0') {
      send_variable(id, buffer, section, scope);
    }
    if (get_int(buffer + section + 4) <= section)
      break;
    section = get_int(buffer + section + 4);
  }
  free(buffer);
  send_ok(id);
}
