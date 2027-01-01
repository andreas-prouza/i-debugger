/* Part of idbg.c: constants, types and the variables that all entry points share */

/* Bytes of the protocol, always UTF-8. Never compare them with character literals: those are EBCDIC. */
#define U_TAB      0x09
#define U_LF       0x0A
#define U_CR       0x0D
#define U_PERCENT  0x25
#define U_BLANK    0x20
#define U_AT       0x40
#define U_SUB      0x1A     /* stands for a character that another CCSID doesn't have */
#define U_SO       0x0E     /* around a GRAPH value */
#define U_SI       0x0F

#define MAX_FIELDS     8
#define MAX_FIELD      2048
#define MAX_LINE       4096
#define MAX_OUT        8192
#define RING_SIZE      16384
#define TEXT_WIDTH     255
#define TEXT_CHUNK     200
#define MAX_FRAMES     200
#define MAX_NAME       256
#define MAX_PATH_NAME  1024     /* source file of a view */
#define MAX_PROCEDURES 500
#define MAX_CONTROL_LINES 500   /* of a source, for the name in MAIN(...) */
#define MAX_DIMENSIONS 8
#define MAX_WATCHES    256
#define MAX_RENEWALS   100      /* procedures of a module, see renew_watches */
#define MAX_WAKE_STOPS 2000   /* own stops until a watch stops the program again, see wake_watches */
#define MAX_STOP_LINES 3
#define WATCH_LENGTH   128      /* IBM i can't watch more bytes */
#define MAX_EXPRESSION 512
#define MAX_VALUE      65535    /* longest value that is read */
#define MAX_ALL        4000000  /* the same if the client wants all of it */
#define MAX_COMMAND    8000     /* longest expression. A little more damages the debugger of IBM i, see docs/protocol.md */
#define VALUE_PART     2048     /* bytes of a value in one line */
#define EVAL_LENGTH    1024     /* EVAL returns only this much of a character variable */
#define UNICODE_LENGTH 512      /* the same for UCS-2, or one more */

/* Classes of variables, as returned by ATTR and EVAL */
#define CLASS_CHARACTER 1       /* one character: also an indicator of RPG and a logical variable of CL */
#define CLASS_POINTER  10
#define CLASS_STRUCT   13
#define CLASS_ARRAY    14
#define CLASS_STRING   16       /* in C, with the format :s */
#define CLASS_FIXED    30       /* character variable with a fixed length */
#define CLASS_UNICODE  31       /* UCS-2, only in the result of EVAL */
#define CCSID_HEX      65535    /* never converted */
#define CCSID_UTF8     1208
#define CCSID_UTF16    1200
#define CLASS_VARYING  42       /* character variable with a varying length, only in the result of ATTR */

/* Statement types of a statement view (seen on 7.5, no documentation has them) */
#define STMT_PROC_ENTRY 2
#define STMT_PROC_EXIT  3
#define STMT_NORMAL     5
#define STMT_BLOCK      6      /* start of a block: PGM in CL, a subroutine in RPG, a paragraph in COBOL */
#define STMT_BLOCK_END  7      /* ENDPGM in ILE CL */
#define STMT_END        8      /* STOP RUN and GOBACK in COBOL */
#define STMT_CALL       10     /* only calls something. In C and OPM CL, these are normal ones */

/* ------------------------------------------------------------------ */
/* Program APIs                                                        */
/* ------------------------------------------------------------------ */

#pragma linkage(QCAPCMD, OS)
#pragma linkage(QMHRTVM, OS)
#pragma linkage(QMHRCVPM, OS)
#pragma linkage(QUSRJOBI, OS)
#pragma linkage(QWVRCSTK, OS)
#pragma linkage(QUSROBJD, OS)
#pragma linkage(QUSCRTUS, OS)
#pragma linkage(QUSPTRUS, OS)
#pragma linkage(QBNLPGMI, OS)
#pragma linkage(QBNLSPGM, OS)
#pragma linkage(QCLRPGMI, OS)
#pragma linkage(QUSLFLD, OS)

void QCAPCMD(char *, int *, void *, int *, char *, char *, int *, int *, void *);
void QMHRTVM(void *, int *, char *, char *, char *, char *, int *, char *, char *, void *);
void QMHRCVPM(void *, int *, char *, char *, int *, char *, char *, int *, char *, void *);
void QUSRJOBI(void *, int *, char *, char *, char *, void *);
void QWVRCSTK(void *, int *, char *, void *, char *, void *);
void QUSROBJD(void *, int *, char *, char *, char *, void *);
void QUSCRTUS(char *, char *, int *, char *, char *, char *, char *, void *);
void QUSPTRUS(char *, void *, void *);
void QBNLPGMI(char *, char *, char *, void *);
void QBNLSPGM(char *, char *, char *, void *);
void QCLRPGMI(char *, int *, char *, char *, void *);
void QUSLFLD(char *, char *, char *, char *, char *, void *);

typedef struct {
  int  provided;
  int  available;
  char msgid[7];
  char reserved;
  char data[512];
  int  tries;                       /* not part of the API, see try_again */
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
  char *segments;     /* files of the view: results of QteRetrieveViewFile, NULL = not read yet */
  int   segments_size;
  char *files;
  int   files_size;
  int   is_warned;    /* only for a statement view, see warn_wrong_line */
} view_t;

typedef struct {
  char pgm[11];
  char lib[11];
  char type[11];
  int  loaded;
  int  optional;      /* found in the call stack, or bound: no messages if it has no debug data */
  int  bound;         /* its service programs were added */
  int  called;        /* the programs it calls were added */
  int  is_entry;      /* this program waits for a service entry point in it, see cmd_start_service_entry */
  int  is_caught;     /* a job was caught there, let all others run */
} program_t;

/* A line of a view, given by the index of the view */
typedef struct {
  int view;
  int line;
} position_t;

typedef struct {
  position_t *items;
  int         capacity;
  int         count;
} positions_t;

/* ID of a thread as the APIs use it. All zero = not known */
typedef struct {
  char id[8];
} thread_t;

/* Hit counts of breakpoints and watches */
typedef enum { HIT_NONE, HIT_EQ, HIT_NE, HIT_LT, HIT_LE, HIT_GT, HIT_GE, HIT_MOD } hit_t;

/* A breakpoint with a hit count: it only stops the program if this number of hits is met. For a watch, see watch_t */
typedef struct {
  position_t statement;   /* line of the statement view */
  int        view;        /* view and line of the client */
  int        line;
  hit_t      kind;
  int        number;
  int        hits;
} counter_t;

/* A variable that stops the program when it changes */
typedef struct {
  int      number;        /* number of IBM i, 0 = it doesn't watch at the moment. The entry is free if it isn't kept either */
  int      client;        /* number for the client: it stays the same if IBM i gets another one, see renew_watches */
  int      view;
  int      line;          /* its scope */
  char    *command;       /* debug command that sets it */
  position_t start;       /* first line with code of the procedure of its scope, in the statement view. Line 0 = not known */
  int      uses_local;    /* its expression has the name of a local variable of this procedure, for example an index */
  int      is_old;        /* the program was called again since then: the variable can be at another place */
  int      own_line;      /* its scope in the statement view, 0 = not known. The variable was there when the watch was set */
  int      failures;      /* it could not be set again so often since then, for example because a pointer is not set yet */
  int      is_told;       /* the user knows about that */
  int      is_local;      /* its storage is used for something else when the procedure has ended */
  int      is_kept;       /* a local variable that is watched again in every call of its procedure, see keep_watches */
  position_t call;        /* where the program stops for that, in the statement view */
  thread_t thread;        /* the procedure it belongs to */
  int      depth;
  char     module[11];
  char     proc[MAX_NAME];
  counter_t counter;      /* its hit count, only the kind and the numbers. It counts the changes */
  int      counts_met;    /* only the changes that meet the condition */
  char    *condition;     /* see cmd_watch_condition. It has MAX_FIELD bytes */
  int      condition_id;  /* the command that has set it, 0 = no condition */
  int      condition_ccsid;
  int      check_view;    /* its scope */
  int      check_line;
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
  int  instruction;   /* OPM: number of the machine instruction */
  int  depth;         /* number of call stack entries up to this one */
  int  view;          /* view and line of the position, view -1 = no debug data */
  int  line;
  int  statement_view;
  int  statement_line; /* line of the statement view, 0 = not known */
  int  is_position;   /* the entry where the program has stopped */
} frame_t;

static char      g_own_lib[11] = "*LIBL";
static char      g_job[29] = "";          /* number/user/name of the debugged job */
static char      g_main_pgm[11] = "";     /* program that the client debugs: the first one of ATTACH */
static state_t   g_state = ST_RUNNING;
static int       g_attached = 0;
static int       g_started = 0;           /* QteStartSourceDebug was successful */
static int       g_held = 0;              /* the job was attached while it was held */
static int       g_ready = 0;             /* READY was sent */
static int       g_ended = 0;             /* ENDED was sent */
static int       g_resume = 0;            /* leave the command loop of the handler */
static int       g_quit = 0;
static time_t    g_active_since = 0;
static int       g_waits = 0;             /* checks since the job waits for an answer, see check_waiting */
#define WAITS_TOLD 2

static view_t   *g_views = NULL;
static int       g_view_count = 0;
static program_t *g_programs = NULL;
static int       g_program_count = 0;

static int       g_stop_view = -1;        /* view that shows the current stop position */
static int       g_stop_line = 0;         /* line of this view */
static int       g_stop_scope = 0;        /* line of its statement view for this position, 0 = not known */
static int       g_stop_statement = 0;    /* line of its statement view, 0 = not known */

static char      g_stop_pgm[11] = "";     /* program and module of the stop position */
static char      g_stop_module[11] = "";

static frame_t   g_frames[MAX_FRAMES];
static int       g_frame_count = 0;

static positions_t g_user = { NULL, 0, 0 };  /* breakpoints of the client, as lines of statement views */
static positions_t g_temporary = { NULL, 0, 0 };  /* breakpoints of a step out */
static condition_t *g_conditions = NULL;  /* breakpoints of the client that have a condition */
static int       g_condition_count = 0;
static int       g_condition_capacity = 0;
static counter_t *g_counters = NULL;      /* breakpoints of the client that have a hit count */
static int       g_counter_count = 0;
static int       g_counter_capacity = 0;
static volatile int g_list_changes = 0;  /* number of changes of these lists, see list_with_room */
static int       g_stop_frame = 0;        /* call stack entry of the stop position */
static int       g_out_depth = 0;         /* a step out ends at this depth of the call stack, 0 = none */

static thread_t  g_out_thread;            /* thread of the step out */

static thread_t  g_stop_thread;           /* thread that has stopped */
static thread_t  g_thread;                /* thread that EVAL, STEP and WATCH use at the moment */

static watch_t   g_watches[MAX_WATCHES];
static positions_t g_renewals = { NULL, 0, 0 };  /* breakpoints that only set old watches again */
static int       g_watch_count = 0;       /* watches that were set, for their number */
static positions_t g_wakes = { NULL, 0, 0 };  /* own breakpoints so that IBM i notices all changes, see wake_watches */
static positions_t g_woken = { NULL, 0, 0 };  /* those of them where the program has stopped since the last change */
static positions_t g_wake_views = { NULL, 0, 0 };  /* statement views of the modules that have them, line 0 */
static int       g_wake_stops = 0;        /* stops at them since the last change */
static int       g_wake_view = -1;        /* a watch has stopped the program: view of the position, or of the watch */
static int       g_is_wake_told = 0;

static int       g_step_active = 0;       /* a step has not ended yet, maybe because of another stop */
static int       g_step_dropped = 0;      /* the client has chosen GO since then: it is no stop when it ends */

/* STEP with LINE: it goes on until the program is in another line */
typedef struct {
  int      is_active;
  int      is_open;     /* at this stop, a statement has ended, but the program is still in the line */
  int      view;
  int      line;
  char     type[10];
  thread_t thread;
} line_step_t;
static line_step_t g_line_step;

/* A step through the parts of a statement, see pass_parts */
typedef struct {
  int      is_active;
  int      is_open;     /* at this stop, the program is at another part of it */
  int      is_own;      /* no step of the client: it isn't told when it ends */
  int      view;
  int      statement;   /* the statement view, and one of its lines */
  int      line;
  int      depth;       /* call stack entries */
  char     type[10];
  thread_t thread;
} parts_t;
static parts_t g_parts;
static position_t g_here = { -1, 0 };     /* the breakpoint of this stop: view, and line of its statement view. Line 0 = none */

/* SQL: a WHILE checks its condition at two places, see add_loop */
typedef struct {
  int statement;        /* the statement view */
  int first;            /* the first check. The breakpoint is known by it */
  int again;            /* the check before the next pass */
} loop_t;
static loop_t   *g_loops = NULL;          /* breakpoints of the client on such a line */
static int       g_loop_count = 0;
static int       g_loop_capacity = 0;
typedef enum { PAUSE_NONE, PAUSE_WANTED, PAUSE_SENT } pause_t;
static pause_t   g_pause = PAUSE_NONE;    /* the client wants to pause, and the program has not stopped since then */
static struct timeval g_last_stop;        /* end of the last stop */
#define PAUSE_DELAY 500                   /* milliseconds without a stop, see send_pause */
static int       g_skipped = 0;           /* steps through generated code */

static int       g_service_entry = 0;     /* this program waits for a service entry point */
static int       g_entry = -1;            /* the program of the last SEPSTART, for ENTRY. -1 = there was none */

static int       g_wanted_ccsid = 0;      /* CCSID that the client wants instead of that of the debugged job, 0 = none */
static int       g_first_ccsid = 0;       /* CCSID of this job at its start: that of the SSH connection */
static int       g_job_ccsid = 0;         /* CCSID of the debugged job, as far as this job could take it over */
static int       g_own_ccsid = 0;         /* CCSID of this job at the moment: another one while a source is read */
static int       g_refused_ccsid = 0;     /* CCSID of the debugged job that this job could not take over */
static iconv_t   g_to_utf8;               /* never closed: a handler can change them while they are used */
static iconv_t   g_from_utf8;
static char      g_job_sub;                /* U_SUB in the CCSID of the job */
static iconv_t   g_from_ccsid;      /* from the CCSID of the last variable that had an own one to UTF-8 */
static int       g_ccsid = 0;       /* this CCSID, 0 = none */
static int       g_ccsid_ascii;     /* is a blank 0x20 in it? */

/* First parts of a long expression, for the next EVAL. Length -1 = one of them is missing */
static char     *g_expression = NULL;
static int       g_expression_len = 0;    /* or one of these: a part was refused */
#define TOO_LONG     -1
#define NO_CHARACTER -2
#define NO_CHARACTER_TEXT "The CCSID of the job does not have all characters of this text"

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
