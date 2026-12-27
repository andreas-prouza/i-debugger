/* Part of idbg.c: texts, output lines, errors and CL commands */

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

/* Copy a blank padded API field into a null-terminated string */
static void from_api(char *to, const char *from, int len)
{
  while (len > 0 && (from[len - 1] == ' ' || from[len - 1] == '\0'))
    len--;
  memmove(to, from, (size_t) len);
  to[len] = '\0';
}

/* Copy a string into a blank padded API field */
static void to_api(char *to, const char *from, int len)
{
  int n = (int) strlen(from);
  if (n > len)
    n = len;
  memset(to, ' ', (size_t) len);
  memcpy(to, from, (size_t) n);
}

static int get_int(const char *from)
{
  int value;
  memcpy(&value, from, sizeof(value));
  return value;
}

/* Complete: 0 if a part of the text could not be converted. Returns the length of the result. */
static int convert_all(iconv_t cd, const char *from, int from_len, char *to, int to_size, int *is_complete)
{
  char   *in = (char *) from;
  char   *out = to;
  size_t  in_left = (size_t) from_len;
  size_t  out_left = (size_t) to_size;

  iconv(cd, &in, &in_left, &out, &out_left);
  *is_complete = in_left == 0;
  return to_size - (int) out_left;
}

static int convert(iconv_t cd, const char *from, int from_len, char *to, int to_size)
{
  int is_complete;

  return convert_all(cd, from, from_len, to, to_size, &is_complete);
}

/*
 * Conversion from a CCSID to UTF-8. Shift alternative: each text starts with single-byte characters. Otherwise, a text
 * that ends inside of double-byte characters changes the meaning of all later ones, also of the output lines.
 */
static iconv_t open_iconv(int ccsid)
{
  QtqCode_T from;
  QtqCode_T utf8;

  memset(&from, 0, sizeof(from));
  memset(&utf8, 0, sizeof(utf8));
  from.CCSID = ccsid;
  from.shift_alternative = 1;
  utf8.CCSID = CCSID_UTF8;
  return QtqIconvOpen(&utf8, &from);
}

static void init_iconv(void)
{
  char      sub = U_SUB;
  QtqCode_T job;
  QtqCode_T utf8;

  memset(&job, 0, sizeof(job));     /* CCSID 0 = CCSID of the job */
  job.shift_alternative = 1;        /* see open_iconv */
  memset(&utf8, 0, sizeof(utf8));
  utf8.CCSID = CCSID_UTF8;
  g_to_utf8 = QtqIconvOpen(&utf8, &job);
  g_from_utf8 = QtqIconvOpen(&job, &utf8);
  convert(g_from_utf8, &sub, 1, &g_job_sub, 1);
}

/* Prepare the conversion from the CCSID of a variable. Returns 0 if there is none, so the one of the job is used. */
static int use_ccsid(int ccsid)
{
  QtqCode_T from;
  QtqCode_T utf8;
  char      at = U_AT;
  char      converted[8];
  int       result;

  if (ccsid <= 0 || ccsid == CCSID_HEX)
    return 0;
  if (ccsid == g_ccsid)
    return 1;
  if (g_ccsid != 0)
    iconv_close(g_from_ccsid);
  g_ccsid = 0;
  memset(&from, 0, sizeof(from));
  memset(&utf8, 0, sizeof(utf8));
  from.CCSID = ccsid;
  from.shift_alternative = 1;        /* see open_iconv */
  utf8.CCSID = CCSID_UTF8;
  g_from_ccsid = QtqIconvOpen(&utf8, &from);
  memcpy(&result, &g_from_ccsid, sizeof(result));     /* -1 = error, whatever iconv_t is */
  if (result == -1)
    return 0;
  /* The byte of a blank in EBCDIC is an @ in all others */
  g_ccsid_ascii = convert(g_from_ccsid, &at, 1, converted, (int) sizeof(converted)) == 1 && converted[0] == U_AT;
  g_ccsid = ccsid;
  return 1;
}

/* Number of bytes up to the first one that is no UTF-8 */
static int valid_utf8(const char *text, int len)
{
  int i = 0;

  while (i < len) {
    int c = (unsigned char) text[i];
    int more = c < 0x80 ? 0 : c >= 0xC2 && c < 0xE0 ? 1 : c >= 0xE0 && c < 0xF0 ? 2 : c >= 0xF0 && c < 0xF5 ? 3 : -1;
    int k;

    if (more < 0 || i + more >= len)
      return i;
    for (k = 1; k <= more; k++)
      if (((unsigned char) text[i + k] & 0xC0) != 0x80)
        return i;
    i += more + 1;
  }
  return i;
}

/* ------------------------------------------------------------------ */
/* Output: one line = fields separated by tab                          */
/* ------------------------------------------------------------------ */

/* A line is always built in a local variable and written with one call, */
/* because a handler can interrupt the program at any time.              */
typedef struct {
  char b[MAX_OUT];
  int  n;
} line_t;

/*
 * stdin and stdout can be the same socket, so writing doesn't wait either.
 *
 * A handler can interrupt this at any point. "sent" is set to the end before write() is called,
 * so a handler never repeats a line that is already written. Only while the rest of a line waits
 * for the connection, "sent" tells the handler where to go on.
 */
static void write_rest(output_t *line)
{
  while (line->sent < line->n) {
    int from = line->sent;
    int done;

    line->sent = line->n;
    done = (int) write(1, line->b + from, (size_t) (line->n - from));
    if (done >= line->n - from)
      return;
    if (done < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
      g_eof = 1;
      return;
    }
    line->sent = done > 0 ? from + done : from;
    {
      fd_set         fds;
      struct timeval timeout;
      timeout.tv_sec = 0;
      timeout.tv_usec = 200000;
      FD_ZERO(&fds);
      FD_SET(1, &fds);
      select(2, NULL, &fds, NULL, &timeout);
    }
  }
}

static void write_all(const char *b, int n)
{
  output_t  line;
  output_t *interrupted = g_output;

  /* A line that has not started yet can wait. One that is partly written must be completed first. */
  if (interrupted != NULL && interrupted->sent > 0)
    write_rest(interrupted);
  line.b = b;
  line.n = n;
  line.sent = 0;
  g_output = &line;
  write_rest(&line);
  g_output = interrupted;
}

/* Append a field that is already UTF-8 */
static void put_utf8(line_t *line, const char *utf8, int n)
{
  static const char hex[] = { 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37,
                              0x38, 0x39, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46 };
  int i;

  if (line->n > 0 && line->n < MAX_OUT - 1)
    line->b[line->n++] = U_TAB;

  for (i = 0; i < n && line->n < MAX_OUT - 4; i++) {
    unsigned char c = (unsigned char) utf8[i];
    if (c < 0x20 || c == 0x7F || c == U_PERCENT) {
      line->b[line->n++] = U_PERCENT;
      line->b[line->n++] = hex[c >> 4];
      line->b[line->n++] = hex[c & 0x0F];
    } else {
      line->b[line->n++] = (char) c;
    }
  }
}

static void put_n(line_t *line, const char *text, int len)
{
  char utf8[MAX_FIELD * 3];

  if (len > MAX_FIELD)
    len = MAX_FIELD;
  put_utf8(line, utf8, convert(g_to_utf8, text, len, utf8, (int) sizeof(utf8)));
}

/* The same for a text with another CCSID */
static void put_converted(line_t *line, iconv_t from, const char *text, int len)
{
  char utf8[MAX_FIELD * 3];

  put_utf8(line, utf8, convert(from, text, len < MAX_FIELD ? len : MAX_FIELD, utf8, (int) sizeof(utf8)));
}

static void put(line_t *line, const char *text)
{
  put_n(line, text, (int) strlen(text));
}

static void put_int(line_t *line, int value)
{
  char text[16];
  sprintf(text, "%d", value);
  put(line, text);
}

static void send_line(line_t *line)
{
  line->b[line->n++] = U_LF;
  write_all(line->b, line->n);
  line->n = 0;
}

static void begin(line_t *line, const char *kind, int id)
{
  line->n = 0;
  put(line, kind);
  put_int(line, id);
}

static void event(line_t *line, const char *name)
{
  line->n = 0;
  put(line, "E");
  put(line, name);
}

/*
 * Send a value of any length: name, text and state. All lines but the last one have the state MORE.
 * The state of the last one is the given one, or CUT if a part of the text can't be converted.
 * CCSID: the one of the text, 0 = that of the job. Size: bytes of a variable with a fixed length,
 * 0 = it is varying, -1 = unknown. If it is known, the last line has both: the extension up to 0.4.0
 * needs them for an assignment.
 */
static void send_value(int id, const char *name, const char *text, int len, const char *state, int ccsid, int size_of)
{
  size_t  size = (size_t) len * 3 + 16;
  char   *utf8 = (char *) malloc(size);
  char   *in = (char *) text;
  char   *out = utf8;
  size_t  in_left = (size_t) len;
  size_t  out_left = size;
  int     n = 0;
  int     from = 0;
  int     part;
  line_t  line;

  if (utf8 != NULL && ccsid == CCSID_UTF8) {
    n = valid_utf8(text, len);
    memcpy(utf8, text, (size_t) n);
    in_left = (size_t) (len - n);
  } else if (utf8 != NULL) {
    iconv(ccsid != 0 ? g_from_ccsid : g_to_utf8, &in, &in_left, &out, &out_left);
    n = (int) (size - out_left);
  }
  if (in_left > 0)
    state = "CUT";
  if (n > 1 && utf8[0] == U_SO && utf8[n - 1] == U_SI) {      /* GRAPH */
    from = 1;
    for (n--; n > from && utf8[n - 1] == U_BLANK; n--)
      ;
  }
  do {
    part = n - from;
    if (part > VALUE_PART) {
      part = VALUE_PART;
      while (part > 1 && ((unsigned char) utf8[from + part] & 0xC0) == 0x80)    /* inside of a character */
        part--;
    }
    begin(&line, "D", id);
    put(&line, name);
    put_utf8(&line, utf8 + from, part);
    from += part;
    if (from < n)
      put(&line, "MORE");
    else if (state[0] != '\0' || (ccsid != 0 && size_of >= 0))
      put(&line, state);
    if (from >= n && ccsid != 0 && size_of >= 0) {
      put_int(&line, ccsid);
      put_int(&line, size_of);
    }
    send_line(&line);
  } while (from < n);
  free(utf8);
}

static void send_ok(int id)
{
  line_t line;
  begin(&line, "R", id);
  put(&line, "OK");
  send_line(&line);
}

static void send_error(int id, const char *msgid, const char *text)
{
  line_t line;
  begin(&line, "R", id);
  put(&line, "ERR");
  put(&line, msgid);
  put(&line, text);
  send_line(&line);
}

static void send_log(const char *msgid, const char *text)
{
  line_t line;
  event(&line, "LOG");
  put(&line, msgid);
  put(&line, text);
  send_line(&line);
}

/* ------------------------------------------------------------------ */
/* Errors and CL commands                                              */
/* ------------------------------------------------------------------ */

static void init_error(error_code_t *ec)
{
  memset(ec, 0, sizeof(*ec));
  ec->provided = (int) (sizeof(*ec) - sizeof(ec->tries));
}

/*
 * After a call of the debugger. CPF8E2F, "temporarily unavailable": another debug session with the same program
 * starts or ends at this moment, and nothing was done. Then this waits a little and returns 1 to repeat the call,
 * up to 2 seconds. Otherwise the client would lose a breakpoint, or a part of a new value.
 */
static int try_again(error_code_t *ec)
{
  int            tries = ec->tries;
  struct timeval timeout;

  if (ec->available == 0 || memcmp(ec->msgid, "CPF8E2F", 7) != 0 || tries >= 40)
    return 0;
  timeout.tv_sec = 0;
  timeout.tv_usec = 50000;
  select(0, NULL, NULL, NULL, &timeout);
  init_error(ec);
  ec->tries = tries + 1;
  return 1;
}

/* Text of a message, with its replacement data filled in */
static void message_text(const char *msgid, const char *msgfile, const char *data, int data_len,
                         char *text, int text_size)
{
  char         buffer[24 + 1024];
  int          size = (int) sizeof(buffer);
  int          len;
  char         id[7];
  error_code_t ec;

  init_error(&ec);
  text[0] = '\0';
  memset(buffer, 0, sizeof(buffer));
  to_api(id, msgid, 7);
  QMHRTVM(buffer, &size, "RTVM0100", id, (char *) msgfile, (char *) data, &data_len,
          "*YES      ", "*NO       ", &ec);
  if (ec.available > 0)
    return;
  len = get_int(buffer + 8);
  if (len > 1024)
    len = 1024;
  if (len > text_size - 1)
    len = text_size - 1;
  from_api(text, buffer + 24, len);
}

static void error_details(const error_code_t *ec, char *msgid, char *text, int text_size)
{
  int len = ec->available - 16;

  if (len < 0)
    len = 0;
  if (len > (int) sizeof(ec->data))
    len = (int) sizeof(ec->data);
  from_api(msgid, ec->msgid, 7);
  message_text(msgid, "QCPFMSG   *LIBL     ", ec->data, len, text, text_size);
}

static void send_api_error(int id, const error_code_t *ec)
{
  char msgid[8];
  char text[512];

  error_details(ec, msgid, text, (int) sizeof(text));
  send_error(id, msgid, text);
}

static void log_api_error(const char *what, const error_code_t *ec)
{
  char msgid[8];
  char text[512];
  char full[640];

  error_details(ec, msgid, text, (int) sizeof(text));
  sprintf(full, "%.100s: %.500s", what, text);
  send_log(msgid, full);
}

/* Does this message only tell that a command has failed? The reason is in an earlier one */
static int is_general_message(const char *msgid)
{
  return memcmp(msgid, "CPF0001", 7) == 0 || memcmp(msgid, "CPF0006", 7) == 0 || memcmp(msgid, "CPF1999", 7) == 0;
}

/* Run a CL command. Returns 0 if it worked. */
static int run_cl(const char *command, error_code_t *ec)
{
  char         control[20];     /* CPOP0100, all zero except the three options */
  char         changed[1];
  char         message[48 + sizeof(ec->data)];
  char         key[4];
  int          command_len = (int) strlen(command);
  int          control_len = (int) sizeof(control);
  int          message_len = (int) sizeof(message);
  int          changed_size = 0;
  int          changed_len = 0;
  int          none = 0;
  int          len;
  error_code_t receive;

  init_error(ec);
  memset(control, 0, sizeof(control));
  control[4] = '0';     /* ignore DBCS */
  control[5] = '0';     /* never prompt */
  control[6] = '0';     /* IBM i syntax */
  QCAPCMD((char *) command, &command_len, control, &control_len, "CPOP0100",
          changed, &changed_size, &changed_len, ec);
  if (ec->available <= 0)
    return 0;
  if (!is_general_message(ec->msgid))
    return 1;

  /* The first diagnostic message has the reason, for example CPD0032, not authorized. Only this procedure can receive */
  /* it: the command sends its messages to the call stack entry that has run it.                                     */
  init_error(&receive);
  memset(message, 0, sizeof(message));
  memset(key, ' ', sizeof(key));
  QMHRCVPM(message, &message_len, "RCVM0100", "*         ", &none, "*DIAG     ", key, &none, "*SAME     ", &receive);
  if (receive.available > 0 || get_int(message + 4) <= 8)       /* there is none */
    return 1;
  len = get_int(message + 40);
  if (len < 0 || len > (int) sizeof(ec->data))
    len = 0;
  memcpy(ec->msgid, message + 12, 7);
  memcpy(ec->data, message + 48, (size_t) len);
  ec->available = 16 + len;
  return 1;
}

/* CCSID of a job: the default one if it is 65535. 0 = not known */
static int job_ccsid(char *qualified)
{
  char         buffer[376];
  int          size = (int) sizeof(buffer);
  int          ccsid;
  error_code_t ec;

  init_error(&ec);
  memset(buffer, 0, sizeof(buffer));
  QUSRJOBI(buffer, &size, "JOBI0400", qualified, "                ", &ec);
  if (ec.available > 0)
    return 0;
  ccsid = get_int(buffer + 300);
  return ccsid == CCSID_HEX ? get_int(buffer + 372) : ccsid;
}

/* Returns 0 if it worked */
static int set_own_ccsid(int ccsid, error_code_t *ec)
{
  char command[40];

  init_error(ec);
  if (ccsid == g_own_ccsid)
    return 0;
  sprintf(command, "CHGJOB CCSID(%d)", ccsid);
  if (run_cl(command, ec) != 0)
    return 1;
  g_own_ccsid = ccsid;
  return 0;
}

static void init_ccsid(void)
{
  char own[26];

  to_api(own, "*", 26);
  g_first_ccsid = g_job_ccsid = g_own_ccsid = job_ccsid(own);
}
