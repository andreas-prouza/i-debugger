/* Part of idbg.c: conditions of watches. IBM i has none, so the program stops at every change of the variable. */

/*
 * This program only finds the changes that certainly don't meet the condition, and lets the program run on. Whenever
 * it is not sure, for example because a variable can't be read, the client gets the stop and checks the condition.
 */
typedef enum { NOT_MET, MET, NOT_SURE } check_t;

#define MAX_CHECKS 32
/* So many digits are the same number in the client, which has numbers in floating point */
#define MAX_DIGITS 15
#define MAX_EXPONENT 300

/* 0.digits with the exponent, for example 125 and 2 for 12.5. Without zeros at both ends, so equal numbers are the same */
typedef struct {
  int  sign;              /* -1, 0 or 1 */
  int  exponent;
  char digits[MAX_DIGITS + 1];
} decimal_t;

/* The value of an expression. Free it with free_value */
typedef struct {
  const char *text;       /* in the CCSID of the job */
  int         len;        /* without blanks at the end */
  int         class;
  char       *result;     /* of the debug command */
  char       *rest;       /* of a long text, or one with another CCSID */
} value_t;

static int is_digit(char c)
{
  return c >= '0' && c <= '9';
}

/* A number as EVAL returns it or as the client sends it: 00012.50, -5. or 1.5E+003. Returns 0 if it is something else */
static int read_decimal(const char *text, int len, decimal_t *number)
{
  char digits[80];
  int  count = 0;
  int  scale = 0;
  int  exponent = 0;
  int  is_fraction = 0;
  int  has_digit = 0;
  int  i = 0;

  memset(number, 0, sizeof(*number));
  while (len > 0 && text[len - 1] == ' ')
    len--;
  while (i < len && text[i] == ' ')
    i++;
  number->sign = 1;
  if (i < len && (text[i] == '-' || text[i] == '+'))
    number->sign = text[i++] == '-' ? -1 : 1;
  for (; i < len && (is_digit(text[i]) || (text[i] == '.' && !is_fraction)); i++) {
    if (text[i] == '.') {
      is_fraction = 1;
      continue;
    }
    has_digit = 1;
    scale += is_fraction;
    if (count == 0 && text[i] == '0')
      continue;
    if (count == (int) sizeof(digits))
      return 0;
    digits[count++] = text[i];
  }
  if (!has_digit)
    return 0;
  if (i < len && (text[i] == 'E' || text[i] == 'e')) {
    int is_negative;
    i++;
    is_negative = i < len && text[i] == '-';
    if (i < len && (text[i] == '-' || text[i] == '+'))
      i++;
    if (i == len)
      return 0;
    for (; i < len && is_digit(text[i]) && exponent <= MAX_EXPONENT; i++)
      exponent = exponent * 10 + (text[i] - '0');
    if (exponent > MAX_EXPONENT)
      return 0;
    if (is_negative)
      exponent = -exponent;
  }
  if (i < len)
    return 0;
  exponent += count - scale;
  while (count > 0 && digits[count - 1] == '0')
    count--;
  if (count > MAX_DIGITS)
    return 0;
  if (count == 0) {
    number->sign = 0;
    return 1;
  }
  number->exponent = exponent;
  memcpy(number->digits, digits, (size_t) count);
  return 1;
}

/* Less than 0: a is less than b */
static int compare_decimals(const decimal_t *a, const decimal_t *b)
{
  if (a->sign != b->sign)
    return a->sign - b->sign;
  if (a->exponent != b->exponent)
    return a->exponent < b->exponent ? -a->sign : a->sign;
  return strcmp(a->digits, b->digits) * a->sign;
}

static check_t check_order(const char *operator, int order)
{
  int is_met;

  if (strcmp(operator, "EQ") == 0)
    is_met = order == 0;
  else if (strcmp(operator, "NE") == 0)
    is_met = order != 0;
  else if (strcmp(operator, "LT") == 0)
    is_met = order < 0;
  else if (strcmp(operator, "LE") == 0)
    is_met = order <= 0;
  else if (strcmp(operator, "GT") == 0)
    is_met = order > 0;
  else if (strcmp(operator, "GE") == 0)
    is_met = order >= 0;
  else
    return NOT_SURE;
  return is_met ? MET : NOT_MET;
}

/*
 * Not if the client could ignore the last character, or if the text has double-byte characters, or some that the CCSID
 * of the job doesn't have: all of these are the same one here.
 */
static int is_plain_text(const char *text, int len)
{
  return memchr(text, 0x0E, (size_t) len) == NULL && memchr(text, g_job_sub, (size_t) len) == NULL
    && (len == 0 || (unsigned char) text[len - 1] > (unsigned char) ' ' + 1);
}

/* In the order of the CCSID of the job. The shorter one is filled up with blanks */
static check_t compare_texts(const char *operator, const char *a, int a_len, const char *b, int b_len)
{
  int order = 0;
  int i;

  if (!is_plain_text(a, a_len) || !is_plain_text(b, b_len))
    return NOT_SURE;
  for (i = 0; order == 0 && (i < a_len || i < b_len); i++)
    order = (int) (unsigned char) (i < a_len ? a[i] : ' ') - (int) (unsigned char) (i < b_len ? b[i] : ' ');
  return check_order(operator, order);
}

static void free_value(value_t *value)
{
  free(value->result);
  free(value->rest);
  value->result = value->rest = NULL;
}

/* A text in the CCSID of use_ccsid: convert it to the one of the job. Returns 0 if it is not the same text there */
static int to_job_text(value_t *value)
{
  int   size = value->len * 4 + 16;
  char *utf8 = (char *) malloc((size_t) size);
  char *back = (char *) malloc((size_t) size);
  char *text = (char *) malloc((size_t) size);
  int   is_complete = 0;
  int   len = 0;
  int   utf8_len;

  if (utf8 != NULL && back != NULL && text != NULL) {
    utf8_len = convert_all(g_from_ccsid, value->text, value->len, utf8, size, &is_complete);
    if (is_complete)
      len = convert_all(g_from_utf8, utf8, utf8_len, text, size, &is_complete);
    /* Instead of a character that it doesn't have, there can also be a similar one */
    if (is_complete)
      is_complete = convert_all(g_to_utf8, text, len, back, size, &is_complete) == utf8_len && memcmp(utf8, back, (size_t) utf8_len) == 0;
  }
  free(utf8);
  free(back);
  if (!is_complete) {
    free(text);
    return 0;
  }
  free(value->rest);
  value->rest = text;
  value->text = text;
  value->len = len;
  return 1;
}

/* A text as cmd_eval reads it, but in the CCSID of the job. Returns 0 if not all of it is known */
static int read_text_value(int view, int line, const char *name, int ccsid, value_t *value)
{
  int          has_ccsid = value->class == CLASS_FIXED && ccsid > 0 && ccsid != CCSID_HEX;
  int          is_ascii;
  int          size_of;
  char         variable[MAX_EXPRESSION];
  error_code_t ec;

  if (value->class == CLASS_UNICODE && value->len >= UNICODE_LENGTH)
    return 0;                       /* only the start */
  if (has_ccsid && !use_ccsid(ccsid))
    return 0;
  is_ascii = has_ccsid && g_ccsid_ascii;
  if (value->class == CLASS_FIXED && !has_format(name) && (value->len >= 1000 || is_ascii)) {
    if (strlen(name) >= sizeof(variable) || set_scope(view, line, &ec) != 0)
      return 0;
    strcpy(variable, name);
    if (read_long_value(view, line, variable, 0, 0, &value->text, &value->len, &value->rest, &size_of)[0] != '\0')
      return 0;
  }
  if (is_ascii)
    while (value->len > 0 && (value->text[value->len - 1] == U_BLANK || value->text[value->len - 1] == '\0'))
      value->len--;
  else
    value->len = text_length(value->text, value->len);
  return !has_ccsid || ccsid == g_job_ccsid || to_job_text(value);
}

/* Returns 0 if the expression has no value, more than one, or if not all of it is known. It must be freed in any case */
static int read_value(int view, int line, const char *name, value_t *value)
{
  char         command[MAX_FIELD + 64];
  int          size;
  int          count;
  int          values = 0;
  int          ccsid = 0;
  int          i;
  error_code_t ec;

  memset(value, 0, sizeof(*value));
  sprintf(command, "QUAL %d EVAL %s", line, name);
  value->result = submit_command(view, command, &size, &ec);
  if (value->result == NULL)
    return 0;
  count = get_int(value->result + 8);
  for (i = 0; i < count && 12 + (i + 1) * 12 <= size; i++) {
    const char *record = value->result + 12 + i * 12;
    int         offset = get_int(record + 4);
    int         len = get_int(record + 8);

    if (record[0] == 9) {
      value->class = (unsigned char) record[4];
      ccsid = len;
    } else if (record[0] == 8) {
      if (offset < 0 || len < 0 || offset + len > size)
        return 0;
      values++;
      value->text = value->result + offset;
      value->len = len;
    }
  }
  /* Asterisks: a pointer is not set */
  return values == 1 && !only_asterisks(value->text, text_length(value->text, value->len)) && read_text_value(view, line, name, ccsid, value);
}

/* Is the value shown in the same way as in the client, and is it no address? */
static int is_known_class(int class)
{
  return class != 0 && class != CLASS_POINTER && class != CLASS_STRUCT && class != CLASS_ARRAY;
}

/* Certainly no number for the client: it also knows 0x1F, 0b1, 0o7 and Infinity, and ignores what looks like a blank */
static int is_no_number(const value_t *value)
{
  int is_empty = 1;
  int i;

  for (i = 0; i < value->len; i++) {
    unsigned char c = (unsigned char) value->text[i];
    /* The first character, and any other one */
    if (c > (unsigned char) ' ' + 1 && strchr(is_empty ? "0123456789+-.I" : "0123456789+-.abcdefxoABCDEFXOInity", c) == NULL)
      return 1;
    is_empty = is_empty && c == ' ';
  }
  return is_empty;
}

/* An expression of C: 0 = it isn't met */
static check_t check_expression(int view, int line, const char *expression)
{
  value_t   value;
  decimal_t number;
  check_t   result = NOT_SURE;

  if (read_value(view, line, expression, &value) && read_decimal(value.text, value.len, &number))
    result = number.sign == 0 ? NOT_MET : MET;
  free_value(&value);
  return result;
}

/*
 * Two variables. 01 and 1 are different texts, but the same number. The client compares them as texts if both are
 * variables with a text, which it can't find out for an expression.
 */
static check_t compare_values(const char *operator, const value_t *a, const value_t *b, int has_expression)
{
  int       are_texts = (a->class == CLASS_FIXED || a->class == CLASS_UNICODE) && (b->class == CLASS_FIXED || b->class == CLASS_UNICODE);
  check_t   as_texts = compare_texts(operator, a->text, a->len, b->text, b->len);
  check_t   as_numbers;
  decimal_t first;
  decimal_t second;

  if (is_no_number(a) || is_no_number(b) || (are_texts && !has_expression))
    return as_texts;
  if (!read_decimal(a->text, a->len, &first) || !read_decimal(b->text, b->len, &second))
    return NOT_SURE;
  as_numbers = check_order(operator, compare_decimals(&first, &second));
  return are_texts && as_texts != as_numbers ? NOT_SURE : as_numbers;
}

/* Kind: N = a number, T = a text, V = another variable */
static check_t check_comparison(int view, int line, const char *operator, const char *name, const char *kind, const char *other)
{
  value_t   value;
  value_t   second;
  decimal_t a;
  decimal_t b;
  int       len = text_length(other, (int) strlen(other));
  check_t   result = NOT_SURE;

  memset(&second, 0, sizeof(second));
  if (!read_value(view, line, name, &value) || !is_known_class(value.class)) {
    free_value(&value);
    return NOT_SURE;
  }
  if (kind[0] == 'T') {
    result = compare_texts(operator, value.text, value.len, other, len);
  } else if (kind[0] == 'V') {
    if (read_value(view, line, other, &second) && is_known_class(second.class))
      result = compare_values(operator, &value, &second, strpbrk(name, "(%") != NULL || strpbrk(other, "(%") != NULL);
  } else if (kind[0] == 'N') {
    if (is_no_number(&value))
      result = compare_texts(operator, value.text, value.len, other, len);
    else if (read_decimal(value.text, value.len, &a) && read_decimal(other, len, &b))
      result = check_order(operator, compare_decimals(&a, &b));
  }
  free_value(&value);
  free_value(&second);
  return result;
}

/*
 * A text in SQL that has its current length in another variable. Behind it, there is old data, so only read so much.
 * Returns 0 if the length is not known, or if it is more than max, because nobody has set it yet. Name: with space for
 * a number at its end
 */
static int add_length(int view, int line, const char *length, int max, char *name, int *is_empty)
{
  value_t   value;
  decimal_t number;
  char      digits[12];
  int       size = -1;

  if (read_value(view, line, length, &value) && value.len < (int) sizeof(digits) && read_decimal(value.text, value.len, &number)) {
    memcpy(digits, value.text, (size_t) value.len);
    digits[value.len] = '\0';
    size = atoi(digits);
  }
  free_value(&value);
  if (size < 0 || size > max)
    return 0;
  *is_empty = size == 0;
  sprintf(name + strlen(name), " %d", size);
  return 1;
}

static check_t join_checks(int is_and, check_t a, check_t b)
{
  check_t decides = is_and ? NOT_MET : MET;

  if (a == decides || b == decides)
    return decides;
  return a == NOT_SURE || b == NOT_SURE ? NOT_SURE : a;
}

/* The next part of a text with tabs. *rest is NULL behind the last one */
static char *next_part(char **rest)
{
  static char empty[1] = "";
  char       *part = *rest;
  char       *end;

  if (part == NULL)
    return empty;
  end = strchr(part, '\t');
  if (end != NULL)
    *end++ = '\0';
  *rest = end;
  return part;
}

/* The comparison of a text with a current length: SIZE, its variable, the highest one, and then as all others */
static check_t check_sized(const watch_t *watch, char **rest)
{
  char  name[MAX_FIELD + 16];
  char *length = next_part(rest);
  int   max = atoi(next_part(rest));
  char *operator = next_part(rest);
  char *kind;
  char *other;
  int   is_empty;

  strcpy(name, next_part(rest));
  kind = next_part(rest);
  other = next_part(rest);
  if (kind[0] == 'V' || !add_length(watch->check_view, watch->check_line, length, max, name, &is_empty))
    return NOT_SURE;
  return is_empty ? compare_texts(operator, "", 0, other, text_length(other, (int) strlen(other)))
                  : check_comparison(watch->check_view, watch->check_line, operator, name, kind, other);
}

static check_t run_checks(const watch_t *watch)
{
  char    text[MAX_FIELD];
  char   *rest = text;
  check_t checks[MAX_CHECKS];
  int     count = 0;

  strcpy(text, watch->condition);
  while (rest != NULL) {
    char *operator = next_part(&rest);
    int   is_and = strcmp(operator, "AND") == 0;

    if (is_and || strcmp(operator, "OR") == 0) {
      if (count < 2)
        return NOT_SURE;
      count--;
      checks[count - 1] = join_checks(is_and, checks[count - 1], checks[count]);
      continue;
    }
    if (count == MAX_CHECKS)
      return NOT_SURE;
    if (strcmp(operator, "IF") == 0) {
      checks[count++] = check_expression(watch->check_view, watch->check_line, next_part(&rest));
    } else if (strcmp(operator, "SIZE") == 0) {
      checks[count++] = check_sized(watch, &rest);
    } else {
      char *name = next_part(&rest);
      char *kind = next_part(&rest);
      checks[count++] = check_comparison(watch->check_view, watch->check_line, operator, name, kind, next_part(&rest));
    }
  }
  return count == 1 ? checks[0] : NOT_SURE;
}

/* The program has stopped because of this watch: are its checks met? */
static check_t check_watch(const watch_t *watch)
{
  check_t      result;
  error_code_t ec;

  /* Its texts have the CCSID that the job had then */
  if (watch->condition_id == 0 || watch->condition_ccsid != g_job_ccsid)
    return NOT_SURE;
  if (watch->is_local && use_thread(&watch->thread, &ec) != 0)
    return NOT_SURE;
  result = run_checks(watch);
  if (use_thread(&g_stop_thread, &ec) != 0)
    log_api_error("Thread", &ec);
  return result;
}

/*
 * WCOND number [view line checks]: what the condition of a watch needs at least, in the scope of this line. Without
 * checks, the client gets all stops. They are in one field with tabs between them: EQ name N 5 (or T text, V name),
 * SIZE length max EQ name T text, IF expression, and after two of them AND or OR.
 */
static void cmd_watch_condition(int id, char f[][MAX_FIELD])
{
  watch_t     *watch = atoi(f[2]) > 0 ? find_client_watch(atoi(f[2])) : NULL;
  int          index;
  int          line;
  error_code_t ec;

  if (watch == NULL) {
    send_error(id, "", "There is no such watch");
    return;
  }
  watch->condition_id = 0;
  if (f[5][0] == '\0') {
    send_ok(id);
    return;
  }
  if (!valid_view(id, f[3], &index))
    return;
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  if (watch->condition == NULL && (watch->condition = (char *) malloc(MAX_FIELD)) == NULL) {
    send_error(id, "", "Not enough storage");
    return;
  }
  line = atoi(f[4]);
  exact_scope(&index, &line, f[4]);
  watch->check_view = index;
  watch->check_line = line;
  watch->condition_ccsid = g_job_ccsid;
  strcpy(watch->condition, f[5]);
  /* A handler has read another condition in the meantime, and both are mixed now: the client checks all */
  watch->condition_id = watch->condition_id == 0 ? id : 0;
  send_ok(id);
}
