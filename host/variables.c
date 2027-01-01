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

/* The expression was refused: TOO_LONG or NO_CHARACTER */
static void send_refused(int id, int reason)
{
  char text[80];

  sprintf(text, "The expression is too long, IBM i accepts up to %d characters", MAX_COMMAND);
  send_error(id, "", reason == NO_CHARACTER ? NO_CHARACTER_TEXT : text);
}

/* PART text: the first parts of an expression that is too long for one line. EVAL has the last one. */
static void cmd_part(int id, char f[][MAX_FIELD])
{
  int   len = (int) strlen(f[2]);
  char *grown = NULL;

  if (g_expression_len >= 0 && g_expression_len + len <= MAX_COMMAND)
    grown = (char *) realloc(g_expression, (size_t) (g_expression_len + len + 1));
  if (grown == NULL) {
    if (g_expression_len != NO_CHARACTER)
      g_expression_len = TOO_LONG;  /* the next EVAL must not run without this part */
    send_refused(id, g_expression_len);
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
 * Current: this length. Returns the state of the value, as read_long_value.
 */
static const char *read_varying(const char *storage, int read, int bytes, const char **text, int *len, int *current)
{
  const unsigned char *b = (const unsigned char *) storage;
  int                  short_length;
  int                  long_length;
  int                  is_short;
  int                  is_long;
  int                  prefix;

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
      && (short_length != 0 || (storage[2] == ' ' && storage[3] == ' '))) {
    /* Blanks at the end are not shown, so this is empty in both cases */
    if (text_length(storage + 2, short_length < read - 2 ? short_length : read - 2) > 0
        || text_length(storage + 4, long_length < read - 4 ? long_length : read - 4) > 0 || long_length > read - 4)
      return "CUT";
    is_long = 0;
  }
  prefix = is_long ? 4 : 2;
  *current = is_long ? long_length : short_length;
  *text = storage + prefix;
  *len = *current < read - prefix ? *current : read - prefix;
  return *len == *current ? "" : "CUT";
}

static int hex_digit(char c)
{
  return c >= '0' && c <= '9' ? c - '0' : c >= 'A' && c <= 'F' ? c - 'A' + 10 : 0;
}

/* Two digits are one byte */
static void from_hex(char *to, const char *digits, int count)
{
  int i;

  for (i = 0; i + 1 < count; i += 2)
    *to++ = (char) (hex_digit(digits[i]) * 16 + hex_digit(digits[i + 1]));
}

/*
 * A text has more bytes than EVAL returns at once. "known" is its start. Returns all of it in a new
 * buffer, or NULL. Format C returns bytes, and X hexadecimal digits: "unit" bytes per character.
 * Lengths are in characters.
 */
static char *read_rest(int view, int scope, const char *name, const char *known, int len, int total, int unit)
{
  char *all = (char *) malloc((size_t) total * (size_t) unit);

  if (all != NULL)
    memcpy(all, known, (size_t) (len * unit));
  while (all != NULL && len < total) {
    char        part[MAX_EXPRESSION + 40];
    char       *buffer;
    int         read = 0;
    int         wanted = total - len < MAX_VALUE / unit ? total - len : MAX_VALUE / unit;
    const char *text;

    sprintf(part, "%%SUBSTR(%s %d %d)", name, len + 1, wanted);
    text = eval_format(view, scope, part, unit == 1 ? "C" : "X", wanted * unit, &read, &buffer);
    if (text != NULL && unit == 1 && read == wanted) {
      memcpy(all + len, text, (size_t) read);
    } else if (text != NULL && unit == 2 && read == wanted * 4) {
      from_hex(all + len * 2, text, read);
    } else {
      free(all);
      all = NULL;
    }
    free(buffer);
    len += wanted;
  }
  return all;
}

/*
 * EVAL returns only the start of a long character variable. Read all of it, in the scope of the
 * last QUAL. Returns the state of the value for the client: "" = text and len are the complete
 * value, CUT = only the start is known. If *buffer is set, it has the text and must be freed.
 * Limit: not more than this number of bytes, 0 = all. Size_of: as for send_value.
 */
static const char *read_long_value(int view, int scope, char *name, int with_all, int limit, const char **text, int *len, char **buffer, int *size_of)
{
  const char  *storage;
  const char  *state = "";
  char        *all;
  int          read = 0;
  int          length;
  int          current;                         /* length of the value, also of a varying one */
  attributes_t attributes;

  *buffer = NULL;
  variable_name(name);
  if (read_attributes(view, name, &attributes) != 0)
    return *len < EVAL_LENGTH ? "" : "CUT";
  length = attributes.bits / 8;
  if (attributes.class == CLASS_FIXED || attributes.class == CLASS_VARYING)
    *size_of = attributes.class == CLASS_FIXED ? length : 0;
  if (length <= *len)
    return "";

  storage = eval_format(view, scope, name, "C", length < MAX_VALUE ? length : MAX_VALUE, &read, buffer);
  if (storage == NULL || read < *len)
    return "CUT";
  if (attributes.class == CLASS_VARYING) {
    current = 0;
    state = read_varying(storage, read, length, text, len, &current);
  } else {
    /* It must start with what is already known */
    if (attributes.class != CLASS_FIXED || memcmp(storage, *text, (size_t) text_length(*text, *len)) != 0)
      return "CUT";
    current = limit > 0 && limit < length ? limit : length;
    *text = storage;
    *len = read < current ? read : current;
    state = read >= current ? "" : "CUT";
  }
  if (with_all && *len < current && current <= MAX_ALL && (all = read_rest(view, scope, name, *text, *len, current, 1)) != NULL) {
    free(*buffer);
    *buffer = all;
    *text = all;
    *len = current;
    state = "";
  }
  return state;
}

/* Does UTF-16 have this text? Only blanks are compared, because the CCSID of the job doesn't have all characters */
static int is_unicode_text(const unsigned char *utf16, int available, const char *text, int len)
{
  int i;

  for (i = 0; i < len && i < available; i++)
    if ((text[i] == ' ' || text[i] == '\0') != (utf16[i * 2] == 0 && (utf16[i * 2 + 1] == U_BLANK || utf16[i * 2 + 1] == 0)))
      return 0;
  return len <= available;
}

static int is_blank_utf16(const unsigned char *utf16, int len, int available)
{
  int i;

  for (i = 0; i < len; i++)
    if (i >= available || utf16[i * 2] != 0 || (utf16[i * 2 + 1] != U_BLANK && utf16[i * 2 + 1] != 0))
      return 0;
  return 1;
}

/* Returns the number of bytes in UTF-8 */
static int utf16_to_utf8(char *to, const unsigned char *from, int count)
{
  int n = 0;
  int i;

  for (i = 0; i < count; i++) {
    unsigned long c = from[i * 2] * 256UL + from[i * 2 + 1];

    if (c >= 0xD800 && c < 0xDC00 && i + 1 < count) {
      i++;
      c = 0x10000UL + (c - 0xD800) * 0x400 + (from[i * 2] * 256UL + from[i * 2 + 1] - 0xDC00);
    }
    if (c < 0x80) {
      to[n++] = (char) c;
    } else if (c < 0x800) {
      to[n++] = (char) (0xC0 | (c >> 6));
      to[n++] = (char) (0x80 | (c & 0x3F));
    } else if (c < 0x10000UL) {
      to[n++] = (char) (0xE0 | (c >> 12));
      to[n++] = (char) (0x80 | ((c >> 6) & 0x3F));
      to[n++] = (char) (0x80 | (c & 0x3F));
    } else {
      to[n++] = (char) (0xF0 | ((c >> 18) & 0x07));
      to[n++] = (char) (0x80 | ((c >> 12) & 0x3F));
      to[n++] = (char) (0x80 | ((c >> 6) & 0x3F));
      to[n++] = (char) (0x80 | (c & 0x3F));
    }
  }
  return n;
}

/*
 * EVAL converts UCS-2 to the CCSID of the job and returns only its start. So read the storage in
 * hexadecimal. Text and len are what EVAL has returned. Returns the state as read_long_value. If
 * *buffer is set, it has the text in UTF-8.
 */
static const char *read_unicode(int view, int scope, char *name, int with_all, const char **text, int *len, char **buffer)
{
  char          *hex_buffer = NULL;
  char          *all;
  unsigned char *b;
  const char    *hex;
  const char    *state = "";
  int            known = text_length(*text, *len);
  int            size;                          /* bytes of the variable */
  int            read = 0;
  int            prefix = 0;
  int            current;                       /* characters of the value */
  int            available;
  attributes_t   attributes;
  error_code_t   ec;

  *buffer = NULL;
  variable_name(name);
  if (set_scope(view, scope, &ec) != 0)
    return "CUT";
  if (read_attributes(view, name, &attributes) != 0) {        /* a part of a variable */
    if (*len >= UNICODE_LENGTH)
      return "CUT";
    attributes.class = CLASS_FIXED;
    attributes.bits = *len * 16;
  }
  if (attributes.class != CLASS_FIXED && attributes.class != CLASS_VARYING)
    return "CUT";
  size = attributes.bits / 8;
  hex = eval_format(view, scope, name, "X", size < MAX_VALUE - 1 ? size : MAX_VALUE - 1, &read, &hex_buffer);
  b = hex != NULL && read >= 4 ? (unsigned char *) malloc((size_t) read / 2 + 1) : NULL;
  if (b == NULL) {
    free(hex_buffer);
    return "CUT";
  }
  from_hex((char *) b, hex, read);
  free(hex_buffer);
  read /= 2;
  current = size / 2;
  if (attributes.class == CLASS_VARYING) {
    int short_length = b[0] * 256 + b[1];
    int long_length = read < 4 || b[0] > 0 ? -1 : (b[1] * 256 + b[2]) * 256 + b[3];
    int is_short = short_length >= known && short_length <= (size - 2) / 2
                && is_unicode_text(b + 2, (read - 2) / 2, *text, known);
    int is_long = long_length >= known && long_length <= (size - 4) / 2
               && is_unicode_text(b + 4, (read - 4) / 2, *text, *len < long_length ? *len : long_length);

    /* Blanks at the end are not shown, so a text with nothing else is empty in both cases */
    if (is_short && is_long && is_blank_utf16(b + 2, short_length, (read - 2) / 2) && is_blank_utf16(b + 4, long_length, (read - 4) / 2))
      is_long = 0;
    else if (is_short == is_long && (!is_short || short_length != long_length)) {
      free(b);
      return "CUT";
    }
    prefix = is_long ? 4 : 2;
    current = is_long ? long_length : short_length;
  }
  available = (read - prefix) / 2 < current ? (read - prefix) / 2 : current;
  if (available < current)
    state = "CUT";
  if (with_all && available < current && current <= MAX_ALL / 2
      && (all = read_rest(view, scope, name, (char *) b + prefix, available, current, 2)) != NULL) {
    free(b);
    b = (unsigned char *) all;
    prefix = 0;
    available = current;
    state = "";
  }
  *buffer = (char *) malloc((size_t) available * 3 + 1);
  if (*buffer != NULL) {
    *len = utf16_to_utf8(*buffer, b + prefix, available);
    while (*len > 0 && ((*buffer)[*len - 1] == U_BLANK || (*buffer)[*len - 1] == '\0'))
      (*len)--;
    *text = *buffer;
  }
  free(b);
  return *buffer != NULL ? state : "CUT";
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
 * The fields 3 to 5 of a command: view, line (see exact_scope) and thread set the scope, for example to a caller.
 * Default: the stop position. Returns 0 after an error.
 */
static int valid_scope(int id, char f[][MAX_FIELD], int *view, int *scope)
{
  thread_t     thread;
  error_code_t ec;

  *view = g_stop_view;
  *scope = g_stop_line;
  if (f[3][0] != '\0') {
    if (!valid_view(id, f[3], view))
      return 0;
    *scope = atoi(f[4]);
  }
  if (g_state != ST_STOPPED || *view < 0) {
    send_error(id, "", "The program is not stopped at a source line");
    return 0;
  }
  if (register_view(*view, &ec) != 0) {
    send_api_error(id, &ec);
    return 0;
  }
  exact_scope(view, scope, f[4]);
  return valid_thread(id, f[5], &thread);
}

/*
 * EVAL expression [view line [thread]] [ALL [bytes]], for example  COUNT  or  COUNT = 5
 * ALL: read more than MAX_VALUE bytes of a long text. With a number, only so many of a fixed length: what is
 * behind them can be old data that ends inside of a character.
 * Behind ALL, there can be the CCSID of a text that is read with format s. The debugger doesn't know it.
 */
static void cmd_eval(int id, char f[][MAX_FIELD])
{
  char        *command;
  char        *buffer;
  int          first_len = g_expression_len;
  int          view;
  int          scope;
  int          size;
  int          count;
  int          with_format;
  int          with_all = strncmp(f[6], "ALL", 3) == 0;
  int          limit = with_all ? atoi(f[6] + 3) : 0;
  int          values = 0;
  int          known_ccsid = 0;
  int          i;
  char         name[MAX_EXPRESSION];
  char         known_name[MAX_EXPRESSION];
  error_code_t ec;

  g_expression_len = 0;             /* also after an error: the parts are only for this command */
  if (first_len < 0 || first_len + (int) strlen(f[2]) > MAX_COMMAND) {
    send_refused(id, first_len < 0 ? first_len : TOO_LONG);
    return;
  }
  if (!valid_scope(id, f, &view, &scope))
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
      int          ccsid = class == CLASS_FIXED ? get_int(record + 20) : class == CLASS_STRING ? atoi(f[7]) : 0;
      int          is_unicode = class == CLASS_UNICODE;
      int          has_asterisks = only_asterisks(text, text_length(text, len));
      int          is_ascii;
      int          is_trimmed = 0;
      int          size_of = -1;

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
      if (!with_format && is_unicode && (len >= UNICODE_LENGTH || memchr(text, g_job_sub, (size_t) len) != NULL)) {
        state = read_unicode(view, scope, name, with_all, &text, &len, &long_value);
        if (long_value != NULL) {
          ccsid = CCSID_UTF8;       /* it is converted already */
          is_trimmed = 1;
        }
      } else if (!with_format && !is_unicode && (len >= 1000 || is_ascii)) {
        state = set_scope(view, scope, &ec) == 0
          ? read_long_value(view, scope, name, with_all, limit, &text, &len, &long_value, &size_of) : "CUT";
      }
      if (!is_ascii && !is_trimmed) {
        len = text_length(text, len);
      } else if (is_ascii) {
        /* Format s ends at a zero, and the rest has blanks of EBCDIC */
        if (class == CLASS_STRING && memchr(text, '\0', (size_t) len) != NULL)
          len = (int) ((const char *) memchr(text, '\0', (size_t) len) - text);
        if (state[0] != '\0')
          len = text_length(text, len);
        while (len > 0 && (text[len - 1] == U_BLANK || text[len - 1] == '\0'))
          len--;
      }
      send_value(id, name, text, len, state, ccsid, is_ascii ? size_of : -1);
      free(long_value);
    }
  }
  free(buffer);
  send_ok(id);
}

/*
 * SIZE variable [view line [thread]]: what is needed to assign a text to it. FIXED, VARYING or nothing for
 * everything that is no text, its size in bytes, with the bytes of the length of a varying one, and its
 * CCSID: 0 = that of the job, 1200 for UCS-2.
 */
static void cmd_size(int id, char f[][MAX_FIELD])
{
  char         command[MAX_FIELD + 32];
  char        *buffer;
  const char  *kind = "";
  int          view;
  int          scope;
  int          size;
  int          values = 0;
  int          class = 0;
  int          ccsid = 0;
  int          i;
  attributes_t attributes;
  error_code_t ec;
  line_t       line;

  if (strchr(f[2], '=') != NULL) {
    send_error(id, "", "This is no variable");
    return;
  }
  if (!valid_scope(id, f, &view, &scope))
    return;
  sprintf(command, "QUAL %d EVAL %s", scope, f[2]);
  buffer = debug_command(id, view, command, &size);
  if (buffer == NULL)
    return;
  for (i = 0; i < get_int(buffer + 8) && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = buffer + 12 + i * 12;
    if (record[0] == 9) {
      values++;
      class = (unsigned char) record[4];
      ccsid = get_int(record + 8);
    }
  }
  free(buffer);
  attributes.bits = 0;
  if (values == 1 && (class == CLASS_FIXED || class == CLASS_UNICODE)) {
    if (set_scope(view, scope, &ec) != 0 || read_attributes(view, f[2], &attributes) != 0) {
      send_error(id, "", "The size of this variable is not known");
      return;
    }
    kind = attributes.class == CLASS_VARYING ? "VARYING" : attributes.class == CLASS_FIXED ? "FIXED" : "";
  }
  if (class == CLASS_UNICODE)
    ccsid = CCSID_UTF16;
  else if (class != CLASS_FIXED || (ccsid != CCSID_HEX && (!use_ccsid(ccsid) || !g_ccsid_ascii)))
    ccsid = 0;                      /* the debugger converts to all CCSIDs with the blank of the job */
  begin(&line, "R", id);
  put(&line, "OK");
  put(&line, kind);
  put_int(&line, attributes.bits / 8);
  put_int(&line, ccsid);
  send_line(&line);
}

/*
 * A text of the client for a variable with an own CCSID: the digits are its bytes in UTF-8, because the job may not have
 * all its characters. Returns the number of bytes in this CCSID, -1 = it can't be converted, and the error was sent.
 */
static int from_client_text(int id, const char *digits, int ccsid, char *to, int to_size)
{
  char      utf8[MAX_FIELD];
  char      back[MAX_FIELD * 2];
  int       utf8_len = (int) strlen(digits) / 2;
  int       len = 0;
  int       opened = -1;
  int       is_complete = 0;
  iconv_t   cd;
  QtqCode_T from;
  QtqCode_T target;

  from_hex(utf8, digits, utf8_len * 2);
  if (use_ccsid(ccsid)) {
    memset(&from, 0, sizeof(from));
    memset(&target, 0, sizeof(target));
    from.CCSID = CCSID_UTF8;
    target.CCSID = ccsid;
    target.shift_alternative = 1;      /* see open_iconv */
    cd = QtqIconvOpen(&target, &from);
    memcpy(&opened, &cd, sizeof(opened));
  }
  if (opened != -1) {
    len = convert_all(cd, utf8, utf8_len, to, to_size, &is_complete);
    iconv_close(cd);
  }
  /* Instead of a character that it doesn't have, there can also be a similar one */
  if (!is_complete || convert_all(g_from_ccsid, to, len, back, (int) sizeof(back), &is_complete) != utf8_len
      || memcmp(utf8, back, (size_t) utf8_len) != 0) {
    send_error(id, "", "The CCSID of the variable doesn't have all characters of this text");
    return -1;
  }
  return len;
}

/*
 * CHECK text [bytes] [ccsid]: does the CCSID of the job have all its characters? If not, the command was refused already.
 * The answer is the number of bytes there. With a CCSID, it is this one, and the text is in hexadecimal.
 */
static void cmd_check(int id, char f[][MAX_FIELD])
{
  char   bytes[2 * 32 + 1];
  char   converted[MAX_FIELD * 2];
  const char *text = f[2];
  int    len = (int) strlen(f[2]);
  int    i;
  line_t line;

  if (f[4][0] != '\0') {
    len = from_client_text(id, f[2], atoi(f[4]), converted, (int) sizeof(converted));
    if (len < 0)
      return;
    text = converted;
  }
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, len);
  if (f[3][0] != '\0') {
    bytes[0] = '\0';
    for (i = 0; i < len && i < 32; i++)
      sprintf(bytes + 2 * i, "%02X", (unsigned char) text[i]);
    put(&line, bytes);
  }
  send_line(&line);
}

/*
 * TEXT variable view line thread position text: write the bytes of a text into a variable. For what the
 * debugger has no assignment for: an array of characters in C, where it can write numbers with 8 bytes, and
 * a variable without a CCSID. Position: the offset in the variable and the end of what may be written, with
 * a blank between them. The answer is the number of bytes. If a CCSID is behind the end, the text is in
 * hexadecimal, see from_client_text.
 */
static void cmd_text(int id, char f[][MAX_FIELD])
{
  char  command[MAX_FIELD + 128];
  char  converted[MAX_FIELD * 2];
  const char *text = f[7];
  char *result;
  int   view;
  int   scope;
  int   size;
  int   offset = 0;
  int   end = 0;
  int   ccsid = 0;
  int   len = (int) strlen(f[7]);
  int   i;
  int   k;
  line_t line;

  sscanf(f[6], "%d %d %d", &offset, &end, &ccsid);
  if (ccsid > 0) {
    len = from_client_text(id, f[7], ccsid, converted, (int) sizeof(converted));
    if (len < 0)
      return;
    text = converted;
  }
  if (offset < 0 || offset + len > end) {
    send_error(id, "", "The text is too long for this variable");
    return;
  }
  if (!valid_scope(id, f, &view, &scope))
    return;
  for (i = 0; i < len; i += k) {
    if (is_c(&g_views[view])) {
      k = len - i >= 8 ? 8 : 1;
      sprintf(command, "QUAL %d EVAL *(%s *)(%s+%d) = 0x", scope, k == 8 ? "long long" : "char", f[2], offset + i);
    } else {
      k = len - i < 32 ? len - i : 32;        /* a longer literal damages the debugger */
      sprintf(command, "QUAL %d EVAL %%SUBSTR(%s %d %d) = X'", scope, f[2], offset + i + 1, k);
    }
    for (size = 0; size < k; size++)
      sprintf(command + strlen(command), "%02X", (unsigned char) text[i + size]);
    strcat(command, !is_c(&g_views[view]) ? "'" : k == 8 ? "LL" : "");
    result = debug_command(id, view, command, &size);
    if (result == NULL)
      return;
    free(result);
  }
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, len);
  send_line(&line);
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
    if (is_code(type) && strcmp(proc, name) == 0)
      return map_line(statements, line, view);
  }
  return 0;
}

/*
 * The variables of a procedure in C and C++: no API lists them, but the debugger evaluates them all.
 * That fails if one of them has a name the debugger can't read, for example "null". Then the
 * variables of an inner block are left out. Returns 0 if it worked.
 */
static int local_variables(int id, int view, int statements, const char *proc, const char *position)
{
  static const char all[] = "%LOCALVARS";
  int          first;
  int          line = atoi(position);
  error_code_t ec;

  exact_scope(&view, &line, position);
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
  int          line;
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
  line = atoi(f[3]);
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  exact_scope(&index, &line, f[3]);
  if (set_scope(index, line, &ec) != 0) {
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

/* Result of QteDumpModuleVariables for the module of a view, NULL = error */
static char *dump_variables(int index, error_code_t *ec)
{
  int   size = 262144;
  int   names_only = 0;
  int   pass;
  char  qualified[20];
  char  type[10];
  char  module[10];
  char *buffer = NULL;

  to_api(qualified, g_views[index].pgm, 10);
  to_api(qualified + 10, g_views[index].lib, 10);
  to_api(type, g_views[index].type, 10);
  to_api(module, g_views[index].module, 10);
  init_error(ec);
  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) size);
    if (grown == NULL) {
      free(buffer);
      return NULL;
    }
    buffer = grown;
    memset(buffer, 0, (size_t) size);
    init_error(ec);
    do {
      QteDumpModuleVariables((void *) buffer, (void *) &size, (void *) "DMPV0100", (void *) qualified,
                             (void *) type, (void *) module, (void *) &names_only,
                             (void *) "                ", (void *) ec);
    } while (try_again(ec));
    if (ec->available > 0) {
      free(buffer);
      return NULL;
    }
    if (get_int(buffer + 4) <= size)
      break;
    size = get_int(buffer + 4);
  }
  return buffer;
}

/* Is this name, or the part up to its first dot, in an expression? Rather yes once too often */
static int has_name(const char *expression, const char *name, int with_case)
{
  int len = (int) strcspn(name, ".");
  int i;
  int k;

  for (i = 0; expression[i] != '\0' && len > 0; i++) {
    for (k = 0; k < len && (with_case ? expression[i + k] == name[k]
                                      : toupper((unsigned char) expression[i + k]) == toupper((unsigned char) name[k])); k++)
      ;
    if (k == len && (i == 0 || (!isalnum((unsigned char) expression[i - 1]) && expression[i - 1] != '_'))
        && !isalnum((unsigned char) expression[i + len]) && expression[i + len] != '_')
      return 1;
  }
  return 0;
}

/*
 * The variables of a procedure in the result of dump_variables, and the global ones. They are sent. Or with an
 * expression: returns 1 if it has the name of a local one.
 */
static int walk_variables(int id, const char *buffer, int statements, const char *proc, const char *expression, int with_case)
{
  const char *scope = "";
  int         count = get_int(buffer + 8);
  int         section = 48;
  int         i;

  /* The variables follow the block they belong to. The fields of an array are not in this chain. */
  for (i = 0; i < count && section >= 48 && section + 12 <= get_int(buffer); i++) {
    const char *entry = buffer + section + 12;
    int         kind = get_int(buffer + section + 8);
    char        name[MAX_NAME];

    if (kind == 2) {
      int len = get_int(entry + 8);
      from_api(name, buffer + get_int(entry + 4), len < MAX_NAME - 1 ? len : MAX_NAME - 1);
      if (name[0] == '\0')
        scope = "GLOBAL";
      else if (strcmp(name, proc) == 0)
        scope = "LOCAL";
      else if (strcmp(scope, "LOCAL") != 0 || is_procedure(statements, name))
        scope = "";                 /* otherwise it is a block inside of the procedure */
    } else if (expression == NULL) {
      if (scope[0] != '\0')
        send_variable(id, buffer, section, scope);
    } else if (strcmp(scope, "LOCAL") == 0) {
      int len = get_int(entry + 20);
      from_api(name, buffer + get_int(entry + (kind == 1 ? 12 : 16)), len < MAX_NAME - 1 ? len : MAX_NAME - 1);
      if (has_name(expression, name, with_case))
        return 1;
    }
    if (get_int(buffer + section + 4) <= section)
      break;
    section = get_int(buffer + section + 4);
  }
  return 0;
}

/*
 * Does an expression have the name of a local variable of the procedure at a line of a statement view? In C, the
 * procedure must be in the call stack. If it isn't known, the answer is also 1.
 */
static int uses_local(int statement, int line, const char *expression)
{
  int          number;
  int          type;
  int          size;
  int          count;
  int          i;
  int          found = 0;
  char         proc[MAX_NAME];
  char         name[MAX_NAME];
  char        *buffer;
  error_code_t ec;

  statement_info(statement, line, &number, &type, proc);
  if (!is_c(&g_views[statement])) {
    buffer = dump_variables(statement, &ec);
    if (buffer == NULL)
      return 1;
    found = walk_variables(0, buffer, statement, proc, expression, 0);
    free(buffer);
    return found;
  }
  if (set_scope(statement, line, &ec) != 0)
    return 1;
  buffer = submit_command(statement, "EVAL %LOCALVARS", &size, &ec);
  if (buffer == NULL)
    return 1;
  count = get_int(buffer + 8);
  for (i = 0; i < count && 12 + (i + 1) * 12 <= size && !found; i++) {
    const char *record = buffer + 12 + i * 12;
    int         offset = get_int(record + 4);
    int         len = get_int(record + 8);
    if ((unsigned char) record[0] == 7 && offset >= 0 && len >= 0 && offset + len <= size && len < MAX_NAME) {
      from_api(name, buffer + offset, len);
      found = has_name(expression, name, 1);
    }
  }
  free(buffer);
  return found;
}

/*
 * VARS view procedure [line thread]: names of the variables that can be used in a procedure, without
 * values. The line is the position in the procedure, it is needed for C and C++.
 */
static void cmd_variables(int id, char f[][MAX_FIELD])
{
  int          index;
  int          statements;
  char        *buffer;
  thread_t     thread;
  error_code_t ec;

  if (!valid_view(id, f[2], &index))
    return;
  if (register_view(index, &ec) != 0 || (statements = statement_view(index, &ec)) < 0
      || load_statements(statements, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  buffer = dump_variables(index, &ec);
  if (buffer == NULL) {
    if (memcmp(ec.msgid, "CPF956E", 7) == 0 && g_state == ST_STOPPED && f[4][0] != '\0') {
      if (!valid_thread(id, f[5], &thread))
        return;
      if (local_variables(id, index, statements, f[3], f[4]) == 0) {
        send_ok(id);
        return;
      }
    }
    if (ec.available > 0)
      send_api_error(id, &ec);
    else
      send_error(id, "", "Not enough storage");
    return;
  }

  walk_variables(id, buffer, statements, f[3], NULL, 0);
  free(buffer);
  send_ok(id);
}
