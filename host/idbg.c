/*
 * IDBG - host program of the i-debugger VS Code extension
 *
 * One program with four entry points, told apart by the number of arguments:
 *
 *   argc 1 or 2  started over SSH:  CALL IDBG PARM('own library')
 *                Reads commands from stdin and writes answers and events to stdout.
 *   argc 4       Debug Session Handler (SRCDBGPGM of STRDBG)
 *   argc 6       Service entry point handler (registered with QteRegSrvEntPntStpHdlr)
 *   argc 8       Program-Stop Handler (registered with QteStartSourceDebug)
 *
 * The program must run in a named activation group: the system calls the handlers
 * while the first call is still active, and all of them share the static variables.
 *
 * The debugged job stays stopped as long as a handler has not returned. So a handler
 * runs its own command loop and returns when the client sends GO, STEP or QUIT.
 *
 * The protocol is described in docs/protocol.md. All bytes on stdin and stdout are UTF-8.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/types.h>
#include <sys/time.h>
#include <iconv.h>
#include <qtqiconv.h>
#include <qtedbgs.h>
#include <qtethrd.h>
#include <qtedmpv.h>

/* The extension installs the host program again if the version is not the one it needs */
#define HOST_VERSION   "0.3.0"
#define PROGRAM_NAME   "IDBG"

/* Bytes of the protocol, always UTF-8. Never compare them with character literals: those are EBCDIC. */
#define U_TAB      0x09
#define U_LF       0x0A
#define U_CR       0x0D
#define U_PERCENT  0x25

#define MAX_FIELDS     8
#define MAX_FIELD      2048
#define MAX_LINE       4096
#define MAX_OUT        8192
#define RING_SIZE      16384
#define TEXT_WIDTH     255
#define TEXT_CHUNK     200
#define MAX_FRAMES     200
#define MAX_NAME       256
#define MAX_PROCEDURES 500
#define MAX_DIMENSIONS 8
#define MAX_WATCHES    256
#define WATCH_LENGTH   128      /* IBM i can't watch more bytes */
#define MAX_EXPRESSION 512

/* Classes of variables, as returned by ATTR and EVAL */
#define CLASS_POINTER  10
#define CLASS_STRUCT   13
#define CLASS_ARRAY    14

/* Statement types of a statement view */
#define STMT_PROC_ENTRY 2
#define STMT_PROC_EXIT  3
#define STMT_NORMAL     5

/* ------------------------------------------------------------------ */
/* Program APIs                                                        */
/* ------------------------------------------------------------------ */

#pragma linkage(QCAPCMD, OS)
#pragma linkage(QMHRTVM, OS)
#pragma linkage(QUSRJOBI, OS)
#pragma linkage(QWVRCSTK, OS)

void QCAPCMD(char *, int *, void *, int *, char *, char *, int *, int *, void *);
void QMHRTVM(void *, int *, char *, char *, char *, char *, int *, char *, char *, void *);
void QUSRJOBI(void *, int *, char *, char *, char *, void *);
void QWVRCSTK(void *, int *, char *, void *, char *, void *);

typedef struct {
  int  provided;
  int  available;
  char msgid[7];
  char reserved;
  char data[512];
} error_code_t;

/* ------------------------------------------------------------------ */
/* State, shared by the three entry points                             */
/* ------------------------------------------------------------------ */

typedef enum { ST_RUNNING, ST_READY, ST_STOPPED } state_t;

typedef struct {
  char pgm[11];
  char lib[11];
  char type[11];
  char module[11];
  char view_type[11];
  char compiler[20];  /* compiler ID: binary, starts with a zero byte, so never handle it as a string */
  char desc[51];
  int  number;
  int  id;            /* view ID, 0 = not registered yet */
  int  lines;
  char *statements;   /* only for a statement view: result of QteRetrieveStatementView */
} view_t;

typedef struct {
  char pgm[11];
  char lib[11];
  char type[11];
  int  loaded;
  int  optional;      /* found in the call stack: no messages if it has no debug data */
} program_t;

/* A line of a view, given by the index of the view */
typedef struct {
  int view;
  int line;
} position_t;

typedef struct {
  position_t *items;
  int         count;
} positions_t;

/* ID of a thread as the APIs use it. All zero = not known */
typedef struct {
  char id[8];
} thread_t;

/* A variable that stops the program when it changes */
typedef struct {
  int      number;        /* number of IBM i, 0 = this entry is free */
  int      view;
  int      is_local;      /* its storage is used for something else when the procedure has ended */
  thread_t thread;        /* the procedure it belongs to */
  int      depth;
  char     module[11];
  char     proc[MAX_NAME];
} watch_t;

/* What ATTR returns */
typedef struct {
  int class;              /* class of the elements if it is an array */
  int bits;
  int dimensions;         /* 0 = not an array */
  int bounds[MAX_DIMENSIONS][2];
} attributes_t;

/* A breakpoint with a condition */
typedef struct {
  position_t  statement;  /* line of the statement view, as in the list of all breakpoints */
  int         view;
  char       *command;    /* debug command that sets it */
} condition_t;

typedef struct {
  char pgm[11];
  char lib[11];
  char module[11];
  char proc[MAX_NAME];
  int  statement;     /* statement number */
  int  depth;         /* number of call stack entries up to this one */
  int  view;          /* view and line of the position, view -1 = no debug data */
  int  line;
  int  statement_view;
  int  is_position;   /* the entry where the program has stopped */
} frame_t;

static char      g_own_lib[11] = "*LIBL";
static char      g_job[29] = "";          /* number/user/name of the debugged job */
static state_t   g_state = ST_RUNNING;
static int       g_attached = 0;
static int       g_started = 0;           /* QteStartSourceDebug was successful */
static int       g_held = 0;              /* the job was attached while it was held */
static int       g_ready = 0;             /* READY was sent */
static int       g_ended = 0;             /* ENDED was sent */
static int       g_resume = 0;            /* leave the command loop of the handler */
static int       g_quit = 0;
static time_t    g_active_since = 0;

static view_t   *g_views = NULL;
static int       g_view_count = 0;
static program_t *g_programs = NULL;
static int       g_program_count = 0;

static int       g_stop_view = -1;        /* view that shows the current stop position */
static int       g_stop_line = 0;         /* line of this view */
static int       g_stop_statement = 0;    /* line of its statement view, 0 = not known */

static char      g_stop_pgm[11] = "";     /* program and module of the stop position */
static char      g_stop_module[11] = "";

static frame_t   g_frames[MAX_FRAMES];
static int       g_frame_count = 0;

static positions_t g_user = { NULL, 0 };  /* breakpoints of the client, as lines of statement views */
static positions_t g_temporary = { NULL, 0 };  /* breakpoints of a step out */
static condition_t *g_conditions = NULL;  /* breakpoints of the client that have a condition */
static int       g_condition_count = 0;
static int       g_stop_frame = 0;        /* call stack entry of the stop position */
static int       g_out_depth = 0;         /* a step out ends at this depth of the call stack, 0 = none */

static thread_t  g_out_thread;            /* thread of the step out */

static thread_t  g_stop_thread;           /* thread that has stopped */
static thread_t  g_thread;                /* thread that EVAL, STEP and WATCH use at the moment */

static watch_t   g_watches[MAX_WATCHES];

static int       g_skipped = 0;           /* steps through generated code */

static int       g_service_entry = 0;     /* this program waits for a service entry point */
static int       g_caught = 0;            /* a job was caught, let all others run */

static iconv_t   g_to_utf8;
static iconv_t   g_from_utf8;

/* Input that was read but not processed yet */
static char      g_ring[RING_SIZE];
static int       g_ring_len = 0;
static int       g_eof = 0;
static int       g_input_flags = -1;

/* A line on its way to the client, with the number of bytes that are written */
typedef struct {
  const char  *b;
  int          n;
  volatile int sent;
} output_t;

static output_t *volatile g_output = NULL;

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

/* Copy a blank padded API field into a null-terminated string */
static void from_api(char *to, const char *from, int len)
{
  while (len > 0 && (from[len - 1] == ' ' || from[len - 1] == '\0'))
    len--;
  memcpy(to, from, (size_t) len);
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

static void init_iconv(void)
{
  QtqCode_T job;
  QtqCode_T utf8;

  memset(&job, 0, sizeof(job));     /* CCSID 0 = CCSID of the job */
  memset(&utf8, 0, sizeof(utf8));
  utf8.CCSID = 1208;
  g_to_utf8 = QtqIconvOpen(&utf8, &job);
  g_from_utf8 = QtqIconvOpen(&job, &utf8);
}

static int convert(iconv_t cd, const char *from, int from_len, char *to, int to_size)
{
  char   *in = (char *) from;
  char   *out = to;
  size_t  in_left = (size_t) from_len;
  size_t  out_left = (size_t) to_size;

  iconv(cd, &in, &in_left, &out, &out_left);
  return to_size - (int) out_left;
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

static void put_n(line_t *line, const char *text, int len)
{
  static const char hex[] = { 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37,
                              0x38, 0x39, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46 };
  char utf8[MAX_FIELD * 3];
  int  i;
  int  n;

  if (len > MAX_FIELD)
    len = MAX_FIELD;
  if (line->n > 0 && line->n < MAX_OUT - 1)
    line->b[line->n++] = U_TAB;

  n = convert(g_to_utf8, text, len, utf8, (int) sizeof(utf8));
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
  ec->provided = (int) sizeof(*ec);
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

/* Run a CL command. Returns 0 if it worked. */
static int run_cl(const char *command, error_code_t *ec)
{
  char control[20];     /* CPOP0100, all zero except the three options */
  char changed[1];
  int  command_len = (int) strlen(command);
  int  control_len = (int) sizeof(control);
  int  changed_size = 0;
  int  changed_len = 0;

  init_error(ec);
  memset(control, 0, sizeof(control));
  control[4] = '0';     /* ignore DBCS */
  control[5] = '0';     /* never prompt */
  control[6] = '0';     /* IBM i syntax */
  QCAPCMD((char *) command, &command_len, control, &control_len, "CPOP0100",
          changed, &changed_size, &changed_len, ec);
  return ec->available > 0;
}

/* ------------------------------------------------------------------ */
/* Programs and views                                                  */
/* ------------------------------------------------------------------ */

/* Returns the index of the program, -1 = not enough storage */
static int add_program(const char *pgm, const char *lib, const char *type, int optional)
{
  int        i;
  program_t *grown;

  for (i = 0; i < g_program_count; i++)
    if (strcmp(g_programs[i].pgm, pgm) == 0 && strcmp(g_programs[i].lib, lib) == 0
        && strcmp(g_programs[i].type, type) == 0)
      return i;

  grown = (program_t *) realloc(g_programs, sizeof(program_t) * (size_t) (g_program_count + 1));
  if (grown == NULL)
    return -1;
  g_programs = grown;
  memset(&g_programs[g_program_count], 0, sizeof(program_t));
  strcpy(g_programs[g_program_count].pgm, pgm);
  strcpy(g_programs[g_program_count].lib, lib);
  strcpy(g_programs[g_program_count].type, type);
  g_programs[g_program_count].optional = optional;
  return g_program_count++;
}

static view_t *append_view(void)
{
  view_t *grown = (view_t *) realloc(g_views, sizeof(view_t) * (size_t) (g_view_count + 1));

  if (grown == NULL)
    return NULL;
  g_views = grown;
  memset(&g_views[g_view_count], 0, sizeof(view_t));
  return &g_views[g_view_count++];
}

/* Read the list of modules and views of a program (format VEWL0100) */
static void load_program_views(program_t *program)
{
  char         qualified[20];
  char         type[10];
  char         returned_lib[10];
  char         small[8];
  char        *buffer;
  int          size = 8;
  int          count;
  int          i;
  error_code_t ec;

  to_api(qualified, program->pgm, 10);
  to_api(qualified + 10, program->lib, 10);
  to_api(type, program->type, 10);

  init_error(&ec);
  QteRetrieveModuleViews((void *) small, (void *) &size, (void *) "VEWL0100", (void *) qualified,
                         (void *) type, (void *) "*ALL      ", (void *) returned_lib, (void *) &ec);
  if (ec.available > 0) {
    if (program->optional)
      program->loaded = 1;            /* don't try it at every stop */
    else
      log_api_error("Views of the program can't be read", &ec);
    return;
  }

  size = get_int(small + 4);
  buffer = (char *) calloc(1, (size_t) size);
  if (buffer == NULL)
    return;
  init_error(&ec);
  QteRetrieveModuleViews((void *) buffer, (void *) &size, (void *) "VEWL0100", (void *) qualified,
                         (void *) type, (void *) "*ALL      ", (void *) returned_lib, (void *) &ec);
  if (ec.available > 0) {
    log_api_error("Views of the program can't be read", &ec);
    free(buffer);
    return;
  }

  count = get_int(buffer + 8);
  for (i = 0; i < count && 12 + (i + 1) * 124 <= size; i++) {
    const char *entry = buffer + 12 + i * 124;
    view_t     *view = append_view();
    if (view == NULL)
      break;
    strcpy(view->pgm, program->pgm);
    from_api(view->lib, returned_lib, 10);
    strcpy(view->type, program->type);
    from_api(view->module, entry, 10);
    from_api(view->view_type, entry + 10, 10);
    memcpy(view->compiler, entry + 20, 20);
    from_api(view->desc, entry + 63, 50);
    view->number = get_int(entry + 116);
  }
  program->loaded = 1;
  free(buffer);
}

static void load_views(void)
{
  int i;
  for (i = 0; i < g_program_count; i++)
    if (!g_programs[i].loaded)
      load_program_views(&g_programs[i]);
}

/* Views are registered when they are needed for the first time. Returns 0 if it worked. */
static int register_view(int index, error_code_t *ec)
{
  view_t *view = &g_views[index];
  char    qualified[20];
  char    type[10];
  char    module[10];
  char    returned_lib[10];
  char    timestamp[13];
  int     id = 0;
  int     lines = 0;
  int     number = view->number;

  init_error(ec);
  if (view->id != 0)
    return 0;
  if (strcmp(view->view_type, "*STATEMENT") == 0)
    number = -1;
  to_api(qualified, view->pgm, 10);
  to_api(qualified + 10, view->lib, 10);
  to_api(type, view->type, 10);
  to_api(module, view->module, 10);
  QteRegisterDebugView((void *) &id, (void *) &lines, (void *) returned_lib, (void *) timestamp,
                       (void *) qualified, (void *) type, (void *) module, (void *) &number, (void *) ec);
  if (ec->available > 0)
    return 1;
  view->id = id;
  view->lines = lines;
  return 0;
}

static int same_module(const view_t *a, const view_t *b)
{
  return strcmp(a->module, b->module) == 0 && strcmp(a->pgm, b->pgm) == 0
      && strcmp(a->lib, b->lib) == 0 && strcmp(a->type, b->type) == 0;
}

/* Index of the statement view that belongs to a view, registered. -1 = not available */
static int statement_view(int index, error_code_t *ec)
{
  int     i;
  view_t *added;
  view_t  model = g_views[index];

  for (i = 0; i < g_view_count; i++)
    if (strcmp(g_views[i].view_type, "*STATEMENT") == 0 && same_module(&g_views[i], &model))
      return register_view(i, ec) == 0 ? i : -1;

  added = append_view();
  if (added == NULL)
    return -1;
  *added = model;
  added->id = 0;
  added->statements = NULL;
  strcpy(added->view_type, "*STATEMENT");
  return register_view(g_view_count - 1, ec) == 0 ? g_view_count - 1 : -1;
}

/* Line of another view for a line of a view. 0 = the other view doesn't show it */
static int map_line(int from, int line, int to)
{
  char         buffer[12 + 8 * 32];
  int          size = (int) sizeof(buffer);
  int          column = 1;
  error_code_t ec;

  if (from == to)
    return line;
  init_error(&ec);
  memset(buffer, 0, sizeof(buffer));
  QteMapViewPosition((void *) buffer, (void *) &size, (void *) &g_views[from].id, (void *) &line,
                     (void *) &column, (void *) &g_views[to].id, (void *) &ec);
  if (ec.available > 0 || get_int(buffer + 8) < 1)
    return 0;
  return get_int(buffer + 12);
}

/* Best view for a stop position: source text first, then the listing */
static int find_stop_view(const char *pgm, const char *lib, const char *type, const char *module,
                          int statement_line, int *view_line)
{
  int          pass;
  int          i;
  int          count;
  int          statement;
  error_code_t ec;

  add_program(pgm, lib, type, 0);
  load_views();
  count = g_view_count;

  for (pass = 0; pass < 2; pass++) {
    const char *wanted = pass == 0 ? "*TEXT" : "*LISTING";
    for (i = 0; i < count; i++) {
      int line;
      if (strcmp(g_views[i].view_type, wanted) != 0 || strcmp(g_views[i].module, module) != 0
          || strcmp(g_views[i].pgm, pgm) != 0 || strcmp(g_views[i].lib, lib) != 0
          || strcmp(g_views[i].type, type) != 0)
        continue;
      if (register_view(i, &ec) != 0)
        continue;
      statement = statement_view(i, &ec);
      if (statement < 0)
        continue;
      line = map_line(statement, statement_line, i);
      if (line > 0) {
        *view_line = line;
        return i;
      }
    }
  }
  return -1;
}

/* ------------------------------------------------------------------ */
/* Statements and call stack                                           */
/* ------------------------------------------------------------------ */

/* Read the statements of a statement view. Returns 0 if it worked. */
static int load_statements(int index, error_code_t *ec)
{
  int   size = 65536;
  int   first = 1;
  int   all = 0;
  int   pass;
  char *buffer = NULL;

  init_error(ec);
  if (g_views[index].statements != NULL)
    return 0;
  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) size);
    if (grown == NULL)
      break;
    buffer = grown;
    memset(buffer, 0, (size_t) size);
    init_error(ec);
    QteRetrieveStatementView((void *) buffer, (void *) &size, (void *) &g_views[index].id,
                             (void *) &first, (void *) &all, (void *) ec);
    if (ec->available > 0)
      break;
    if (get_int(buffer + 4) <= size) {
      g_views[index].statements = buffer;
      return 0;
    }
    size = get_int(buffer + 4);
  }
  free(buffer);
  return 1;
}

static int statement_count(int index)
{
  return get_int(g_views[index].statements + 12);
}

/* Number, type and procedure of a line of a statement view, the lines start with 1 */
static void statement_info(int index, int line, int *number, int *type, char *proc)
{
  const char *b = g_views[index].statements;
  const char *entry = b + get_int(b + 8) + (line - 1) * get_int(b + 16);
  const char *info = b + get_int(entry + 8);
  int         len = get_int(info + 12);

  *number = get_int(entry);
  *type = get_int(entry + 4);
  from_api(proc, b + get_int(info + 8), len < MAX_NAME - 1 ? len : MAX_NAME - 1);
}

/* Procedures that the compilers add: not interesting in a call stack */
static int is_hidden_procedure(const char *proc)
{
  return strncmp(proc, "_QRNP_PEP", 9) == 0 || strcmp(proc, "_CL_PEP") == 0
      || strcmp(proc, "_C_pep") == 0 || strcmp(proc, "_Qln_pep") == 0 || strncmp(proc, "_CXX_PEP", 8) == 0;
}

/* Find the statement view of a module of a program or service program. -1 = no debug data */
static int find_statement_view(const char *pgm, const char *lib, const char *module, char *type)
{
  int          pass;
  int          i;
  error_code_t ec;

  for (pass = 0; pass < 2; pass++) {
    int program;
    strcpy(type, pass == 0 ? "*PGM" : "*SRVPGM");
    program = add_program(pgm, lib, type, 1);
    if (program < 0)
      return -1;
    if (!g_programs[program].loaded)
      load_program_views(&g_programs[program]);
    for (i = 0; i < g_view_count; i++)
      if (strcmp(g_views[i].module, module) == 0 && strcmp(g_views[i].pgm, pgm) == 0
          && strcmp(g_views[i].lib, lib) == 0 && strcmp(g_views[i].type, type) == 0)
        return statement_view(i, &ec);
  }
  return -1;
}

/*
 * Is a name of the call stack the one of a statement view? They are different in C++:
 *
 *   next__5OrderFi    Order::next(int)
 *   __ct__5OrderFi    Order::Order(int)
 *   work__Fi          work(int)
 */
static int same_procedure(const char *stack, const char *proc)
{
  const char *end = strchr(proc, '(');
  const char *name = proc;
  const char *group = NULL;         /* class or namespace */
  const char *p;
  int         len;
  int         group_len = 0;
  char        wanted[MAX_NAME + 8];

  if (strcmp(stack, proc) == 0)
    return 1;
  if (end == NULL)
    return 0;
  for (p = proc; p + 1 < end; p++) {
    if (p[0] == ':' && p[1] == ':') {
      group = name;
      group_len = (int) (p - name);
      name = p + 2;
    }
  }
  len = (int) (end - name);
  if (group != NULL && len == group_len && memcmp(name, group, (size_t) len) == 0)
    strcpy(wanted, "__ct__");
  else if (group != NULL && len == group_len + 1 && memcmp(name + 1, group, (size_t) group_len) == 0)
    strcpy(wanted, "__dt__");
  else
    sprintf(wanted, "%.*s__", len, name);
  if (strncmp(stack, wanted, strlen(wanted)) != 0)
    return 0;
  if (group == NULL)
    return 1;
  p = stack + strlen(wanted);
  sprintf(wanted, "%d%.*s", group_len, group_len, group);
  return strstr(p, wanted) != NULL;
}

/* Fill in view and line of a call stack entry, and use the name of the procedure from the debug data */
static void locate_frame(frame_t *frame)
{
  char         type[11];
  char         proc[MAX_NAME];
  int          number;
  int          kind;
  int          line;
  int          found = 0;
  int          i;
  char         found_proc[MAX_NAME];
  error_code_t ec;

  frame->view = -1;
  frame->line = 0;
  frame->statement_view = -1;
  if (frame->module[0] == '\0' || frame->statement <= 0 || strcmp(frame->lib, "QSYS") == 0)
    return;
  i = find_statement_view(frame->pgm, frame->lib, frame->module, type);
  if (i < 0 || load_statements(i, &ec) != 0)
    return;
  for (line = 1; line <= statement_count(i); line++) {
    statement_info(i, line, &number, &kind, proc);
    if (number != frame->statement || !same_procedure(frame->proc, proc))
      continue;
    if (found == 0 || (frame->is_position && line == g_stop_statement)) {
      found = line;
      strcpy(found_proc, proc);
    } else if (!(frame->is_position && found == g_stop_statement)) {
      return;                       /* functions of C++ with other parameters: better no line than a wrong one */
    }
  }
  if (found == 0)
    return;
  strcpy(frame->proc, found_proc);
  frame->statement_view = i;
  frame->view = find_stop_view(frame->pgm, frame->lib, type, frame->module, found, &frame->line);
}

/* Name of the debugged job as the APIs want it: name, user, number. Returns 0 if it worked. */
static int api_job(char *qualified)
{
  char  parts[29];
  char *user;
  char *name;

  strcpy(parts, g_job);
  user = strchr(parts, '/');
  name = strrchr(parts, '/');
  if (user == NULL || user == name)
    return 1;
  *user++ = '\0';
  *name++ = '\0';
  to_api(qualified, name, 10);
  to_api(qualified + 10, user, 10);
  to_api(qualified + 20, parts, 6);
  return 0;
}

static int same_thread(const thread_t *a, const thread_t *b)
{
  return memcmp(a->id, b->id, sizeof(a->id)) == 0;
}

static int is_known(const thread_t *thread)
{
  static const thread_t none;
  return !same_thread(thread, &none);
}

/* A thread is written with 16 hex digits */
static void put_thread(line_t *line, const thread_t *thread)
{
  char text[17];

  text[0] = '\0';
  if (is_known(thread))
    sprintf(text, "%08X%08X", (unsigned) get_int(thread->id), (unsigned) get_int(thread->id + 4));
  put(line, text);
}

/*
 * List of the debugged threads, format THDL0100: number of threads at 16, offset at 12, length of
 * an entry at 20. An entry has the thread ID, and at 8 the flags current, initial and state.
 * The caller releases it. NULL = error.
 */
static char *read_threads(error_code_t *ec)
{
  char  all[8];
  char *buffer = NULL;
  int   size = 8192;
  int   count = -1;                 /* a special value, not a list */
  int   pass;

  to_api(all, "*ALL", 8);
  init_error(ec);
  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) size);
    if (grown == NULL)
      break;
    buffer = grown;
    memset(buffer, 0, (size_t) size);
    init_error(ec);
    QteRetrieveDebuggedThreads((void *) buffer, (void *) &size, (void *) "THDL0100", (void *) all,
                               (void *) &count, (void *) ec);
    if (ec->available > 0)
      break;
    if (get_int(buffer + 4) <= size)
      return buffer;
    size = get_int(buffer + 4);
  }
  free(buffer);
  return NULL;
}

/* The thread that a pause has stopped */
static void find_current_thread(thread_t *thread)
{
  error_code_t ec;
  char        *list = read_threads(&ec);
  int          i;

  memset(thread, 0, sizeof(*thread));
  if (list == NULL)
    return;
  for (i = 0; i < get_int(list + 16); i++) {
    const char *entry = list + get_int(list + 12) + i * get_int(list + 20);
    if (entry[8] == '1')
      memcpy(thread->id, entry, sizeof(thread->id));
  }
  free(list);
}

/* EVAL, STEP and WATCH work in the current thread. Returns 0 if it worked. */
static int use_thread(const thread_t *thread, error_code_t *ec)
{
  init_error(ec);
  if (!is_known(thread) || same_thread(thread, &g_thread))
    return 0;
  QteChangeCurrentThread((void *) thread->id, (void *) ec);
  if (ec->available > 0)
    return 1;
  g_thread = *thread;
  return 0;
}

/* Read the call stack of a thread into g_frames, without views. Returns 0 if it worked. */
static int read_stack(const thread_t *thread, error_code_t *ec)
{
  char  job[56];
  int   initial_thread = 2;
  int   is_position = g_stop_pgm[0] != '\0' && (same_thread(thread, &g_stop_thread) || !is_known(thread));
  int   size = 65536;
  int   pass;
  int   count;
  int   first = 0;
  int   offset;
  int   i;
  char *buffer = NULL;

  g_frame_count = 0;
  init_error(ec);
  memset(job, 0, sizeof(job));
  if (api_job(job) != 0)
    return 1;
  memset(job + 26, ' ', 16);
  if (is_known(thread))
    memcpy(job + 48, thread->id, sizeof(thread->id));
  else
    memcpy(job + 44, &initial_thread, sizeof(int));

  for (pass = 0; pass < 2; pass++) {
    char *grown = (char *) realloc(buffer, (size_t) size);
    if (grown == NULL) {
      free(buffer);
      return 1;
    }
    buffer = grown;
    memset(buffer, 0, (size_t) size);
    init_error(ec);
    QWVRCSTK(buffer, &size, "CSTK0100", job, "JIDF0100", ec);
    if (ec->available > 0) {
      free(buffer);
      return 1;
    }
    if (get_int(buffer + 4) <= size)
      break;
    size = get_int(buffer + 4);
  }

  /* The entries above the stop position belong to the debugger or to the handling of an error */
  count = get_int(buffer + 16);
  for (pass = 0; pass < 2; pass++) {
    offset = get_int(buffer + 12);
    for (i = 0; i < count && offset > 0 && offset + 58 <= size; i++) {
      const char *entry = buffer + offset;
      char        pgm[11];
      char        module[11];

      from_api(pgm, entry + 24, 10);
      from_api(module, entry + 48, 10);
      if (pass == 0) {
        if (is_position && strcmp(pgm, g_stop_pgm) == 0 && strcmp(module, g_stop_module) == 0)
          break;
        if (!is_position && strncmp(pgm, "QTE", 3) != 0)
          break;
      } else if (i >= first && g_frame_count < MAX_FRAMES) {
        frame_t *frame = &g_frames[g_frame_count];
        int      len = get_int(entry + 16);
        char     number[11];

        memset(frame, 0, sizeof(*frame));
        frame->view = -1;
        frame->statement_view = -1;
        strcpy(frame->pgm, pgm);
        from_api(frame->lib, entry + 34, 10);
        strcpy(frame->module, module);
        if (get_int(entry + 12) > 0 && len > 0)
          from_api(frame->proc, entry + get_int(entry + 12), len < MAX_NAME - 1 ? len : MAX_NAME - 1);
        if (get_int(entry + 8) > 0) {
          from_api(number, entry + get_int(entry + 4), 10);
          frame->statement = atoi(number);
        }
        frame->depth = count - i;
        frame->is_position = is_position && i == first;
        g_frame_count++;
      }
      if (get_int(entry) <= 0)
        break;
      offset += get_int(entry);
    }
    if (pass == 0)
      first = i < count ? i : 0;
  }
  free(buffer);
  return 0;
}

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

  *size = 65536;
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

/* ------------------------------------------------------------------ */
/* Start and end of the debug session                                  */
/* ------------------------------------------------------------------ */

static void start_source_debug(int report)
{
  char         handler[20];
  error_code_t ec;

  if (g_started)
    return;
  to_api(handler, PROGRAM_NAME, 10);
  to_api(handler + 10, g_own_lib, 10);
  init_error(&ec);
  QteStartSourceDebug((void *) handler, (void *) &ec);
  if (ec.available == 0)
    g_started = 1;
  else if (report)
    log_api_error("Source debugging can't be started", &ec);
}

static void send_ready(void)
{
  line_t line;

  if (g_ready)
    return;
  g_ready = 1;
  event(&line, "READY");
  send_line(&line);
}

static void remove_breakpoints(void)
{
  int          i;
  int          k;
  error_code_t ec;

  for (i = 0; i < g_view_count; i++) {
    int done = g_views[i].id == 0;
    for (k = 0; k < i && !done; k++)       /* one call per program is enough */
      done = g_views[k].id != 0 && strcmp(g_views[k].pgm, g_views[i].pgm) == 0
          && strcmp(g_views[k].lib, g_views[i].lib) == 0 && strcmp(g_views[k].type, g_views[i].type) == 0;
    if (!done) {
      init_error(&ec);
      QteRemoveAllBreakpoints((void *) &g_views[i].id, (void *) "*PGM      ", (void *) &ec);
    }
  }
  for (i = 0; i < MAX_WATCHES; i++)
    if (g_watches[i].number != 0)
      clear_watch(&g_watches[i], &ec);
}

static void end_session(void)
{
  error_code_t ec;

  if (g_service_entry) {
    g_service_entry = 0;
    if (run_cl("ENDDBG", &ec) != 0)
      log_api_error("ENDDBG", &ec);
    return;
  }
  if (!g_attached)
    return;
  g_attached = 0;
  if (run_cl("ENDDBG", &ec) != 0)
    log_api_error("ENDDBG", &ec);
  if (run_cl("ENDSRVJOB", &ec) != 0)
    log_api_error("ENDSRVJOB", &ec);
}

/* Status of the debugged job: *JOBQ, *ACTIVE, *OUTQ or empty if it is gone */
static void job_status(char *status)
{
  char         buffer[86];
  char         qualified[26];
  int          size = (int) sizeof(buffer);
  error_code_t ec;

  status[0] = '\0';
  if (api_job(qualified) != 0)
    return;
  init_error(&ec);
  memset(buffer, 0, sizeof(buffer));
  QUSRJOBI(buffer, &size, "JOBI0100", qualified, "                ", &ec);
  if (ec.available == 0)
    from_api(status, buffer + 50, 10);
}

/* Called about once a second: has the job started, has it ended? */
static void check_job(void)
{
  char   status[11];
  line_t line;

  if (!g_attached || g_ended)
    return;
  job_status(status);

  if (status[0] == '\0' || strcmp(status, "*OUTQ") == 0) {
    g_ended = 1;
    g_resume = 1;
    g_quit = 1;
    event(&line, "ENDED");
    send_line(&line);
    return;
  }

  if (g_held && !g_ready && strcmp(status, "*ACTIVE") == 0) {
    if (g_active_since == 0) {
      g_active_since = time(NULL);
    } else if (time(NULL) - g_active_since >= 5) {
      send_log("", "The job is active, but the system did not call the debug session handler with *RLSJOB");
      start_source_debug(1);
      send_ready();
    }
  }
}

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
 * The answer has the line the breakpoint really is on.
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
  send_line(&line);
}

/*
 * EVAL expression [view line [thread]], for example  COUNT  or  COUNT = 5
 * View and line set the scope, for example to a caller. Default: the stop position.
 */
static void cmd_eval(int id, char f[][MAX_FIELD])
{
  char         command[MAX_FIELD + 32];
  char        *buffer;
  int          view = g_stop_view;
  int          scope = g_stop_line;
  int          size;
  int          count;
  int          i;
  char         name[MAX_EXPRESSION];
  thread_t     thread;
  error_code_t ec;
  line_t       line;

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
  /* QUAL sets the scope, otherwise local variables are not found */
  sprintf(command, "QUAL %d EVAL %s", scope, f[2]);
  buffer = debug_command(id, view, command, &size);
  if (buffer == NULL)
    return;

  /* Every value comes as text (7), value (8) and type (9); a structure returns one set per field */
  name[0] = '\0';
  count = get_int(buffer + 8);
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
      while (len > 0 && (buffer[offset + len - 1] == ' ' || buffer[offset + len - 1] == '\0'))
        len--;
      begin(&line, "D", id);
      put(&line, name);
      put_n(&line, buffer + offset, len);
      send_line(&line);
    }
  }
  free(buffer);
  send_ok(id);
}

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

/* Send the variables that EVAL returns for an expression. Returns 0 if it worked. */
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
    } else if (type == 9 && name[0] != '\0' && (with_hidden || !is_hidden_variable(name))) {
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
      if (strcmp(g_frames[i].module, g_views[index].module) == 0 && same_procedure(g_frames[i].proc, proc)) {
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

/* SEPSTART type program: prepare a service entry point. The job that uses it is debugged by a second host program. */
static void cmd_start_service_entry(int id, char f[][MAX_FIELD])
{
  char         command[256];
  char         handler[20];
  error_code_t ec;

  if (g_attached || g_service_entry) {
    send_error(id, "", "Already debugging");
    return;
  }
  sprintf(command, "STRDBG %s(%.21s) DSPMODSRC(*NO) UPDPROD(*YES) SRCDBGPGM(%s/" PROGRAM_NAME ")",
          strcmp(f[2], "*SRVPGM") == 0 ? "SRVPGM" : "PGM", f[3], g_own_lib);
  if (run_cl(command, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  g_service_entry = 1;
  start_source_debug(1);
  to_api(handler, PROGRAM_NAME, 10);
  to_api(handler + 10, g_own_lib, 10);
  init_error(&ec);
  QteRegSrvEntPntStpHdlr((void *) handler, (void *) &ec);
  if (ec.available > 0)
    send_api_error(id, &ec);
  else
    send_ok(id);
}

typedef struct {
  int  view;
  int  line;
  int  rank;          /* 0 = most likely the main procedure */
  char proc[MAX_NAME];
} procedure_t;

static procedure_t g_procedures[MAX_PROCEDURES];

/* Find the procedures of all programs, or only one name, each with its first statement */
static int find_procedures(const char *name)
{
  int          found = 0;
  int          count;
  int          i;
  int          k;
  int          line;
  int          number;
  int          type;
  char         proc[MAX_NAME];
  error_code_t ec;

  load_views();
  count = g_view_count;
  for (i = 0; i < count; i++) {
    int statement;
    if (strcmp(g_views[i].view_type, "*TEXT") != 0 && strcmp(g_views[i].view_type, "*LISTING") != 0)
      continue;
    if (register_view(i, &ec) != 0 || (statement = statement_view(i, &ec)) < 0 || load_statements(statement, &ec) != 0)
      continue;
    for (line = 1; line <= statement_count(statement) && found < MAX_PROCEDURES; line++) {
      int view_line;
      statement_info(statement, line, &number, &type, proc);
      if (type != STMT_NORMAL || strncmp(proc, "_QRN", 4) == 0 || is_hidden_procedure(proc)
          || (name[0] != '\0' && strcmp(proc, name) != 0))
        continue;
      /* A module can have several views */
      for (k = 0; k < found; k++)
        if (strcmp(g_procedures[k].proc, proc) == 0 && same_module(&g_views[g_procedures[k].view], &g_views[i]))
          break;
      if (k < found || (view_line = map_line(statement, line, i)) <= 0)
        continue;
      g_procedures[found].view = i;
      g_procedures[found].line = view_line;
      g_procedures[found].rank = strcmp(proc, "main") == 0 ? 2 : strcmp(proc, g_views[i].module) != 0 ? 3
                               : strcmp(proc, g_views[i].pgm) == 0 ? 0 : 1;
      strcpy(g_procedures[found].proc, proc);
      found++;
    }
  }
  return found;
}

/*
 * ENTRY procedure: view and line of its first statement.
 * Without a name: the main procedure. In RPG, CL and COBOL it usually has the name of the module,
 * in C it is main. RPG allows any name, and no API tells it: then the client has to choose.
 */
static void cmd_entry(int id, char f[][MAX_FIELD])
{
  int    found = find_procedures(f[2]);
  int    chosen = found > 0 && (found == 1 || f[2][0] != '\0') ? 0 : -1;
  int    rank;
  int    i;
  char   text[600];
  line_t line;

  for (rank = 0; rank < 3 && chosen < 0; rank++) {
    int count = 0;
    for (i = 0; i < found; i++) {
      if (g_procedures[i].rank == rank) {
        chosen = i;
        count++;
      }
    }
    if (count > 1) {
      chosen = -1;
      break;
    }
  }
  if (found == 0) {
    send_error(id, "", f[2][0] != '\0' ? "This procedure was not found, or it has no debug data" : "The program has no debug data");
    return;
  }
  if (chosen < 0) {
    strcpy(text, "The main procedure is not known. Enter the name of the procedure:");
    for (i = 0; i < found && strlen(text) + strlen(g_procedures[i].proc) + 8 < sizeof(text); i++)
      sprintf(text + strlen(text), "%s %s", i > 0 ? "," : "", g_procedures[i].proc);
    if (i < found)
      strcat(text, ", ...");
    send_error(id, "", text);
    return;
  }
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, g_procedures[chosen].view);
  put_int(&line, g_procedures[chosen].line);
  put(&line, g_procedures[chosen].proc);
  send_line(&line);
}

/*
 * SEP view line user: catch the next job of this user that comes to this line.
 * No condition here: IBM i accepts SBREAK ... WHEN, but then the job waits forever and the handler
 * is not called (seen on 7.5). The client uses a breakpoint with a condition in the caught job.
 */
static void cmd_service_entry(int id, char f[][MAX_FIELD])
{
  int          index;
  int          size;
  char         command[64];
  char        *result;
  error_code_t ec;

  if (!valid_view(id, f[2], &index))
    return;
  if (register_view(index, &ec) != 0) {
    send_api_error(id, &ec);
    return;
  }
  sprintf(command, "SBREAK %d USER %.10s", atoi(f[3]), f[4]);
  result = debug_command(id, index, command, &size);
  if (result != NULL) {
    free(result);
    g_caught = 0;
    send_ok(id);
  }
}

/* QUIT end-job */
static void cmd_quit(int id, char f[][MAX_FIELD])
{
  char         command[64];
  error_code_t ec;

  if (g_attached && !g_ended) {
    remove_breakpoints();
    if (f[2][0] == '1') {
      sprintf(command, "ENDJOB JOB(%s) OPTION(*IMMED)", g_job);
      if (run_cl(command, &ec) != 0)
        log_api_error("ENDJOB", &ec);
    }
  }
  g_quit = 1;
  g_resume = 1;
  send_ok(id);
}

static void process_line(const char *utf8, int len)
{
  char  f[MAX_FIELDS][MAX_FIELD];
  char  raw[MAX_FIELD];
  int   field = 0;
  int   n = 0;
  int   i;
  int   id;

  memset(f, 0, sizeof(f));
  for (i = 0; i <= len && field < MAX_FIELDS; i++) {
    if (i == len || utf8[i] == U_TAB) {
      int written = convert(g_from_utf8, raw, n, f[field], MAX_FIELD - 1);
      f[field][written] = '\0';
      field++;
      n = 0;
    } else if (n < MAX_FIELD) {
      int c = (unsigned char) utf8[i];
      if (c == U_PERCENT && i + 2 < len) {
        int high = utf8[i + 1];
        int low = utf8[i + 2];
        high = high >= 0x61 ? high - 0x57 : high >= 0x41 ? high - 0x37 : high - 0x30;
        low = low >= 0x61 ? low - 0x57 : low >= 0x41 ? low - 0x37 : low - 0x30;
        c = (high & 0x0F) * 16 + (low & 0x0F);
        i += 2;
      }
      raw[n++] = (char) c;
    }
  }
  if (f[0][0] == '\0')
    return;

  id = atoi(f[0]);
  if (strcmp(f[1], "HELLO") == 0)
    cmd_hello(id);
  else if (strcmp(f[1], "ATTACH") == 0)
    cmd_attach(id, f);
  else if (strcmp(f[1], "VIEWS") == 0)
    cmd_views(id);
  else if (strcmp(f[1], "FILES") == 0)
    cmd_files(id, f);
  else if (strcmp(f[1], "SOURCE") == 0)
    cmd_source(id, f);
  else if (strcmp(f[1], "BREAK") == 0)
    cmd_breakpoint(id, f, 1);
  else if (strcmp(f[1], "CLEAR") == 0)
    cmd_breakpoint(id, f, 0);
  else if (strcmp(f[1], "EVAL") == 0)
    cmd_eval(id, f);
  else if (strcmp(f[1], "STEP") == 0)
    cmd_step(id, f);
  else if (strcmp(f[1], "STACK") == 0)
    cmd_stack(id, f);
  else if (strcmp(f[1], "THREADS") == 0)
    cmd_threads(id);
  else if (strcmp(f[1], "DESCRIBE") == 0)
    cmd_describe(id, f);
  else if (strcmp(f[1], "WATCH") == 0)
    cmd_watch(id, f);
  else if (strcmp(f[1], "UNWATCH") == 0)
    cmd_unwatch(id, f);
  else if (strcmp(f[1], "VARS") == 0)
    cmd_variables(id, f);
  else if (strcmp(f[1], "SEPSTART") == 0)
    cmd_start_service_entry(id, f);
  else if (strcmp(f[1], "ENTRY") == 0)
    cmd_entry(id, f);
  else if (strcmp(f[1], "SEP") == 0)
    cmd_service_entry(id, f);
  else if (strcmp(f[1], "SEPNEXT") == 0) {      /* catch one more job */
    g_caught = 0;
    send_ok(id);
  }
  else if (strcmp(f[1], "PAUSE") == 0)
    cmd_pause(id);
  else if (strcmp(f[1], "QUIT") == 0)
    cmd_quit(id, f);
  else if (strcmp(f[1], "GO") == 0) {
    send_ok(id);
    g_resume = 1;
  } else
    send_error(id, "", "Unknown command");
}

/* ------------------------------------------------------------------ */
/* Command loop                                                        */
/* ------------------------------------------------------------------ */

/* Take one complete line out of the input buffer. Returns its length or -1. */
static int next_line(char *line)
{
  int i;

  for (i = 0; i < g_ring_len; i++) {
    if (g_ring[i] == U_LF) {
      int len = i;
      if (len > 0 && g_ring[len - 1] == U_CR)
        len--;
      if (len > MAX_LINE)
        len = MAX_LINE;
      memcpy(line, g_ring, (size_t) len);
      g_ring_len -= i + 1;
      memmove(g_ring, g_ring + i + 1, (size_t) g_ring_len);
      return len;
    }
  }
  if (g_ring_len == RING_SIZE)      /* no line can be this long */
    g_ring_len = 0;
  return -1;
}

/*
 * Append new input to the buffer. It never waits: a handler can interrupt the program right
 * before this call and read the input that select() has reported. Waiting here would then stop
 * everything, also the detection of a lost connection.
 */
static void read_input(void)
{
  char chunk[4096];
  int  room = RING_SIZE - g_ring_len;
  int  n = (int) read(0, chunk, (size_t) (room < (int) sizeof(chunk) ? room : (int) sizeof(chunk)));

  if (n > 0) {
    memcpy(g_ring + g_ring_len, chunk, (size_t) n);
    g_ring_len += n;
  } else if (n == 0 || (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
    g_eof = 1;
  }
}

/*
 * Runs until the debug session ends (state ST_RUNNING) or until the client lets the
 * program continue (called by a handler).
 *
 * While the program runs, the system interrupts this loop to call a handler. It waits
 * with short timeouts, so there are many points where that can happen.
 */
static void command_loop(state_t state)
{
  char    line[MAX_LINE];
  int     len;
  time_t  last_check = time(NULL);
  state_t previous = g_state;

  g_state = state;
  g_resume = 0;

  while (!g_quit && !(state != ST_RUNNING && g_resume)) {
    fd_set         fds;
    struct timeval timeout;
    int            ready;

    while (!g_quit && !(state != ST_RUNNING && g_resume) && (len = next_line(line)) >= 0)
      process_line(line, len);
    if (g_quit || (state != ST_RUNNING && g_resume))
      break;

    timeout.tv_sec = 0;
    timeout.tv_usec = 200000;
    FD_ZERO(&fds);
    FD_SET(0, &fds);
    ready = select(1, &fds, NULL, NULL, &timeout);
    if (ready > 0)
      read_input();

    if (g_eof) {                    /* VS Code or the SSH connection is gone */
      if (g_attached && !g_ended)
        remove_breakpoints();
      g_quit = 1;
    } else if (time(NULL) != last_check) {
      last_check = time(NULL);
      check_job();
    }
  }

  g_state = previous;
  g_resume = 0;
}

/* ------------------------------------------------------------------ */
/* Entry points                                                        */
/* ------------------------------------------------------------------ */

/* Debug Session Handler: reason CHAR(10), program list CHAR(*), number of programs BINARY(4) */
static int session_handler(char *argv[])
{
  char reason[11];
  int  i;

  from_api(reason, argv[1], 10);

  if (strcmp(reason, "*START") == 0) {
    int count = get_int(argv[3]);
    for (i = 0; i < count; i++) {
      char pgm[11];
      char lib[11];
      char type[11];
      from_api(pgm, argv[2] + i * 30, 10);
      from_api(lib, argv[2] + i * 30 + 10, 10);
      from_api(type, argv[2] + i * 30 + 20, 10);
      add_program(pgm, lib, type, 0);
    }
    start_source_debug(!g_held);
  } else if (strcmp(reason, "*RLSJOB") == 0) {
    start_source_debug(1);
    send_ready();
    command_loop(ST_READY);
  } else if (strcmp(reason, "*STOP") == 0) {
    error_code_t ec;
    if (g_started) {
      init_error(&ec);
      QteEndSourceDebug((void *) &ec);
      g_started = 0;
    }
  }
  return 0;
}

/* Is this line of the statement view the start of a procedure, before the first line with code? */
static int is_procedure_entry(int view, int line)
{
  int          statements;
  int          number;
  int          type;
  char         proc[MAX_NAME];
  error_code_t ec;

  statements = statement_view(view, &ec);
  if (statements < 0 || load_statements(statements, &ec) != 0 || line > statement_count(statements))
    return 0;
  statement_info(statements, line, &number, &type, proc);
  return type == STMT_PROC_ENTRY;
}

/*
 * Where the program has stopped: thread, line of the statement view (0 = not known) and number of the
 * watch. A stop because of a watch has another format than the others.
 */
static int stop_position(char *argv[], const char *reason, thread_t *thread, int *watch)
{
  const char *receiver = argv[5];
  int         count = get_int(argv[6]);

  *watch = 0;
  memset(thread, 0, sizeof(*thread));
  if (reason[6] == '1') {           /* stopped by QteStopDebuggedJob: nothing is returned */
    find_current_thread(thread);
    return 0;
  }
  if (reason[4] == '1' || reason[5] == '1') {
    const char *info = receiver + get_int(receiver + 4);
    *watch = get_int(receiver);
    if (get_int(receiver + 4) <= 0)
      return 0;
    memcpy(thread->id, info + 20, sizeof(thread->id));
    /* '1' = the locations are lines of the statement view */
    return info[16] == '1' && get_int(info + 12) > 0 ? get_int(receiver + get_int(info + 8)) : 0;
  }
  if (count < 1 || count > 3)
    return 0;
  memcpy(thread->id, receiver + count * 4, sizeof(thread->id));
  return get_int(receiver);
}

/* Program-Stop Handler */
static int stop_handler(char *argv[])
{
  char   pgm[11];
  char   lib[11];
  char   type[11];
  char   module[11];
  char   reason[11];
  char   msgid[8];
  char   text[600];
  int    statement_line = 0;
  int    view = -1;
  int    view_line = 0;
  int    i;
  int    number;
  watch_t      *watch = NULL;
  error_code_t ec;
  line_t line;

  if (g_quit)                       /* the session is ending: let the program run */
    return 0;

  g_stop_pgm[0] = g_stop_module[0] = '\0';
  g_stop_view = -1;
  g_stop_frame = 0;
  memcpy(reason, argv[4], 10);
  reason[10] = '\0';
  pgm[0] = lib[0] = type[0] = module[0] = msgid[0] = text[0] = '\0';
  g_stop_statement = statement_line = stop_position(argv, reason, &g_stop_thread, &number);
  g_thread = g_stop_thread;

  if (reason[6] != '1') {           /* 7th flag: stopped by QteStopDebuggedJob, no position */
    from_api(pgm, argv[1], 10);
    from_api(lib, argv[1] + 10, 10);
    from_api(type, argv[2], 10);
    from_api(module, argv[3], 10);
    if (statement_line > 0)
      view = find_stop_view(pgm, lib, type, module, statement_line, &view_line);
    if (reason[0] == '1') {         /* unmonitored exception */
      const char *message = argv[7];
      int         len = get_int(message);
      char        file[20];
      if (len > 512)
        len = 512;
      from_api(msgid, message + 4, 7);
      memcpy(file, message + 11, 20);
      message_text(msgid, file, message + 32, len, text, (int) sizeof(text));
    }
    strcpy(g_stop_pgm, pgm);
    strcpy(g_stop_module, module);
  }
  if (number > 0)
    watch = find_watch(number);

  if (reason[5] == '1' || (watch != NULL && !is_watch_valid(watch))) {
    /* The variable doesn't exist any more: its procedure has ended, or its storage is gone */
    if (watch != NULL)
      clear_watch(watch, &ec);
    event(&line, "UNWATCH");
    put_int(&line, number);
    send_line(&line);
    reason[4] = reason[5] = '0';
    watch = NULL;
    if (memchr(reason, '1', 7) == NULL)
      return 0;                     /* a step goes on by itself */
  }

  /* A new call of the procedure sets the first value of a local variable before its first line */
  if (watch != NULL && watch->is_local && reason[4] == '1' && view >= 0 && memchr(reason, '1', 4) == NULL
      && is_procedure_entry(view, statement_line))
    return 0;

  /* Paused, or the variable was changed in a program without debug data, usually one of the system. */
  /* The first program with debug data is the position.                                               */
  if ((reason[6] == '1' || (watch != NULL && view < 0)) && read_stack(&g_stop_thread, &ec) == 0
      && (i = find_position_frame()) >= 0) {
    view = g_frames[i].view;
    view_line = g_frames[i].line;
    g_stop_frame = i;
  }

  /* Stepping into an RPG program for the first time stops in its generated startup code */
  if (reason[2] == '1' && reason[0] != '1' && reason[1] != '1' && watch == NULL && view >= 0 && g_skipped < 20) {
    int  statements = statement_view(view, &ec);
    int  number;
    int  kind;
    int  one = 1;
    char proc[MAX_NAME];
    if (statements >= 0 && load_statements(statements, &ec) == 0 && statement_line <= statement_count(statements)) {
      statement_info(statements, statement_line, &number, &kind, proc);
      if (strncmp(proc, "_QRN", 4) == 0) {
        init_error(&ec);
        QteStep((void *) &g_views[view].id, (void *) &one, (void *) "*INTO     ", (void *) &ec);
        if (ec.available == 0) {
          g_skipped++;
          return 0;
        }
      }
    }
  }
  g_skipped = 0;

  if (g_out_depth > 0) {
    int statement = view >= 0 ? statement_view(view, &ec) : -1;
    int is_users = find_position(&g_user, statement, statement_line) >= 0;
    int has_condition = find_condition(statement, statement_line) >= 0;
    if (reason[0] != '1' && reason[1] == '1' && watch == NULL && find_position(&g_temporary, statement, statement_line) >= 0
        && (!is_users || has_condition)) {
      /* Another thread, or deeper in the call stack than the caller, which is a recursive call: go on. */
      /* But not at a breakpoint whose condition was replaced: it could be met here, so rather stop     */
      /* once too often.                                                                                 */
      int is_deeper = !same_thread(&g_stop_thread, &g_out_thread)
                   || (read_stack(&g_stop_thread, &ec) == 0 && g_frame_count > 0 && g_frames[0].depth > g_out_depth);
      if (is_deeper && !has_condition)
        return 0;
      if (!is_deeper)
        memcpy(reason, "0010000000", 10);
    }
    end_step_out();
  }

  g_stop_view = view;
  g_stop_line = view_line;
  event(&line, "STOP");
  put(&line, reason);
  put(&line, pgm);
  put(&line, lib);
  put(&line, type);
  put(&line, module);
  put_int(&line, statement_line);
  put_int(&line, view);
  put_int(&line, view_line);
  put(&line, msgid);
  put(&line, text);
  put_thread(&line, &g_stop_thread);
  put_int(&line, watch != NULL ? number : 0);
  send_line(&line);

  command_loop(ST_STOPPED);
  g_stop_view = -1;
  return 0;
}

/*
 * Service entry point handler: program CHAR(20), type CHAR(10), module CHAR(10), stop
 * information, job CHAR(26). The job waits until this returns.
 * IBM documents the job as name, user, number. In fact it is user, name, number.
 */
static int service_entry_handler(char *argv[])
{
  char   part[11];
  char   user[11];
  char   number[7];
  char   job[29];
  line_t line;

  if (g_quit || g_caught)
    return 0;
  g_caught = 1;
  from_api(user, argv[5], 10);
  from_api(part, argv[5] + 10, 10);
  from_api(number, argv[5] + 20, 6);
  sprintf(job, "%s/%s/%s", number, user, part);
  event(&line, "SEP");
  put(&line, job);
  send_line(&line);
  command_loop(ST_READY);
  return 0;
}

int main(int argc, char *argv[])
{
  int    i;
  line_t line;

  if (argc == 4)
    return session_handler(argv);
  if (argc == 6)
    return service_entry_handler(argv);
  if (argc == 8)
    return stop_handler(argv);

  if (argc > 1) {                   /* own library, blank padded or null-terminated */
    for (i = 0; i < 10 && argv[1][i] != ' ' && argv[1][i] != '\0'; i++)
      g_own_lib[i] = argv[1][i];
    g_own_lib[i] = '\0';
  }

  g_input_flags = fcntl(0, F_GETFL, 0);
  if (g_input_flags >= 0)
    fcntl(0, F_SETFL, g_input_flags | O_NONBLOCK);
  init_iconv();
  event(&line, "HOST");
  put(&line, HOST_VERSION);
  send_line(&line);

  command_loop(ST_RUNNING);
  end_session();

  event(&line, "CLOSED");
  send_line(&line);
  if (g_input_flags >= 0)
    fcntl(0, F_SETFL, g_input_flags);
  return 0;
}
