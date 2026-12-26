/*
 * Simulated IBM i for tests on Linux: the debugger APIs, a few CL commands and one "job"
 * that runs the program TESTLIB/ORDERS. Parameters and formats follow the IBM documentation.
 *
 * What it can't show: how the real system behaves where the documentation says nothing,
 * for example when exactly the handlers are called.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <unistd.h>
#include "qtqiconv.h"
#include "qtedbgs.h"
#include "qtethrd.h"
#include "qtedmpv.h"

int idbg_main(int argc, char *argv[]);

typedef struct { int provided, available; char msgid[7]; char reserved; char data[512]; } ec_t;

static const char *SOURCE[] = {
  "**free",                                  /*  1  file 0 line  1 */
  "dcl-s count int(10);",                    /*  2  file 0 line  2 */
  "dcl-s name char(20) inz('M\xC3\xBCller 100%');", /*  3  file 0 line  3 */
  "// constants",                            /*  4  file 1 line  1 */
  "dcl-c MAX 3;",                            /*  5  file 1 line  2 */
  "count = 1;",                              /*  6  file 0 line  4  statement 1 */
  "name = 'A';",                             /*  7  file 0 line  5  statement 2 */
  "// a comment",                            /*  8  file 0 line  6 */
  "count = count + 1;",                      /*  9  file 0 line  7  statement 3 */
  "dsply name;",                             /* 10  file 0 line  8  statement 4 */
  "*inlr = *on;",                            /* 11  file 0 line  9  statement 5 */
  "return;",                                 /* 12  file 0 line 10  statement 6 */
  "dcl-proc add;",                           /* 13  file 0 line 11 */
  "  dcl-s extra int(10) inz(1);",           /* 14  file 0 line 12 */
  "  count += extra;",                       /* 15  file 0 line 13  statement 7 */
  "end-proc;"                                /* 16  file 0 line 14  statement 8, end of the procedure */
};
/* FAKE_C: the same statements in C */
static const char *C_SOURCE[] = {
  "#include <stdio.h>", "static int count; /* int comment; */", "struct { int a; char *b; } ds = { 1 }, unused;", "typedef struct item { int id; } item_t;",
  "extern int printf(const char *, ...); char name[] = \"int fake;\";", "int main(void) { count = 1;", "strcpy(name, \"A\");", "/* text", "*/ count = add(count);", "puts(name);", "count = 0;", "return 0; }",
  "static int add(int extra) {", "  item_t *item; int grid[2][3];", "  count += extra;", "}"
};
#define SOURCE_LINE(i) (getenv("FAKE_C") ? C_SOURCE[i] : SOURCE[i])
#define LINES 16
#define PART_LINES 12
#define STATEMENTS 8
#define MAIN_STATEMENTS 6
static const int LINE_OF[STATEMENTS + 1] = { 0, 6, 7, 9, 10, 11, 12, 15, 16 };
/* Statement 3 calls the procedure ADD. With FAKE_RECURSION, ADD calls itself up to this depth. */
#define RECURSION 4
/* FAKE_SAME_NUMBER: the statements 2 and 3 have the same number */
#define NUMBER_OF(s) ((getenv("FAKE_SAME_NUMBER") && (s) == 2 ? 3 : (s)) * 100)

static char handler[21], session_program[64];
static int  serviced, held, debug_mode, source_debug, active, ended, released, loops;
static char bp_condition[STATEMENTS + 1][200];
static int  bp[STATEMENTS + 1], step_pending, step_depth, stop_requested;
static int  pc[RECURSION + 1] = { 0, 1 }, depth = 1;      /* statement per call level */
#define statement (pc[depth])
static int  sep_statement, sep_handler, sep_calls, sep_ticks, caught; static char sep_user[11];
static int  count_value; static char name_value[21] = "M\xC3\xBCller 100%";
static int  in_handler;
/* Watches: 1 = COUNT, 2 = NAME, 3 = EXTRA. The storage of EXTRA is used again after ADD has ended. */
static int  watched[4], watch_hit;
/* FAKE_THREADS: a second thread that waits in ADD. It runs one statement of ORDERS while the first one is in ADD. */
static int  stopped_thread = 1, current_thread = 1, thread2_pc = 7, thread2_runs, thread2_steps, qual_line;
static int  is_paused;                     /* the last stop was a pause */
/* FAKE_MAIN: another name for the main procedure */
/* FAKE_SQL, together with FAKE_C: the C program of an SQL procedure. Its declarations are at the end of the listing. */
static const char *SQL_LISTING[] = {
  "       typedef struct {", "       long COUNT;", "       short SQLP_I1;", "       struct { short int LEN; char DAT[20]; }", "       V_NAME;", "       short SQLP_I2;",
  "       /***$$$", "       EXEC SQL BEGIN DECLARE SECTION }", "       $$$***/", "       decimal(9,2) DUP;", "       short SQLP_I3;", "         } SQLP_L2_T;",
  "       typedef struct {", "       long DUP;", "       short SQLP_I4;", "       short AT_END;", "         } INNER1_T;",
  "       SQLP_L2_T SQLP_L2;", "       SQLP_L2_T * SQLP_L2_x;", "       INNER1_T INNER1;", "       INNER1_T * INNER1_x;" };
#define SQL_LINES (getenv("FAKE_SQL") ? (int) (sizeof(SQL_LISTING) / sizeof(SQL_LISTING[0])) : 0)
static const char *main_name(void) { return getenv("FAKE_OVERLOAD") ? "Order::add(char)" : getenv("FAKE_MAIN") ? getenv("FAKE_MAIN") : "ORDERS"; }
/* FAKE_OVERLOAD, with FAKE_CPP: the main procedure and ADD have the same name, but other parameters */
static const char *main_stack_name(void) { return getenv("FAKE_OVERLOAD") ? "add__5OrderFc" : main_name(); }
/* FAKE_THREAD_ENDS, with FAKE_THREADS: the second thread has ended at the third stop */
static int stops;
static int thread_count(void) { return getenv("FAKE_THREADS") && !(getenv("FAKE_THREAD_ENDS") && stops > 2) ? 2 : 1; }
/* FAKE_ENTRY: this statement is the start of a procedure. Default: the last one */
static int entry_statement(void) { return !getenv("FAKE_ENTRY") ? 0 : atoi(getenv("FAKE_ENTRY")) > 1 ? atoi(getenv("FAKE_ENTRY")) : STATEMENTS; }

/* FAKE_CPP: the procedure ADD is a function of a class in C++. The call stack has another name for it. */
static const char *add_name(void) { return getenv("FAKE_CPP") ? "Order::add(int)" : "ADD"; }
static const char *add_stack_name(void) { return getenv("FAKE_CPP") ? "add__5OrderFi" : "ADD"; }

static void fail(void *e, const char *id) { ec_t *ec = e; ec->available = 16; memcpy(ec->msgid, id, 7); }
static void put_int_at(void *b, int off, int v) { memcpy((char *) b + off, &v, 4); }
static void pad(char *to, const char *from, int n) { int l = (int) strlen(from); memset(to, ' ', n); memcpy(to, from, l > n ? n : l); }

iconv_t QtqIconvOpen(QtqCode_T *to, QtqCode_T *from) { (void) to; return iconv_open("UTF-8", from->CCSID == 819 ? "ISO-8859-1" : "UTF-8"); }

/* ---- handlers ---- */
static void call_session(const char *why) {
  char reason[10], list[30]; int n = 1; char *argv[4];
  pad(reason, why, 10); pad(list, "ORDERS", 10); pad(list + 10, "TESTLIB", 10); pad(list + 20, "*PGM", 10);
  argv[0] = "IDBG"; argv[1] = reason; argv[2] = list; argv[3] = (char *) &n;
  idbg_main(4, argv);
}
static void put_thread_at(char *b, int off, int thread) { put_int_at(b, off, 0); put_int_at(b, off + 4, thread); }
/* Watches have another format than the other stops, and no number of lines */
static void call_stop(int flag) {
  char pgm[20], type[10], module[10], reason[10], recv[200], msg[544]; int n = 1; char *argv[8];
  pad(pgm, "ORDERS", 10); pad(pgm + 10, "TESTLIB", 10); pad(type, "*PGM", 10); pad(module, "ORDERS", 10);
  memset(reason, '0', 10); if (flag < 0) reason[1] = reason[2] = '1'; else reason[flag] = '1';
  memset(recv, 0, sizeof(recv)); put_int_at(recv, 0, stopped_thread == 1 ? statement : thread2_runs ? 4 : thread2_pc); put_thread_at(recv, 4, stopped_thread);
  current_thread = stopped_thread; qual_line = 0;
  /* FAKE_MANY_LINES: a stop with five lines of the statement view. The thread is not where it is otherwise. */
  if (getenv("FAKE_MANY_LINES")) { for (n = 1; n < 25; n++) put_int_at(recv, n * 4, 7777); n = 5; }
  if (watch_hit) {
    if (flag >= 0 && flag != 4) reason[4] = '1';
    memset(recv, 0, sizeof(recv)); n = 0x40404040;
    put_int_at(recv, 0, watch_hit); put_int_at(recv, 4, 12); put_int_at(recv, 8, 40);
    put_int_at(recv, 20, 140); put_int_at(recv, 24, 1); recv[28] = '1'; put_thread_at(recv, 32, stopped_thread); put_int_at(recv, 140, statement);
    watch_hit = 0;
  }
  if (flag == 6) memset(recv, 0, sizeof(recv));
  memset(msg, 0, 544); put_int_at(msg, 0, 4); memcpy(msg + 4, "MCH1211", 7); pad(msg + 11, "QCPFMSG", 10); pad(msg + 21, "*LIBL", 10); memcpy(msg + 32, "DATA", 4);
  argv[0] = "IDBG"; argv[1] = pgm; argv[2] = type; argv[3] = module; argv[4] = reason; argv[5] = recv; argv[6] = (char *) &n; argv[7] = msg;
  is_paused = flag == 6;
  stops++; in_handler = 1; idbg_main(8, argv); in_handler = 0;
  stopped_thread = 1;
}
/* The simulated debugger only knows COUNT = number, joined with AND and OR of the language */
static int condition_met(const char *text, int *is_valid) {
  int is_c = getenv("FAKE_C") != NULL, result = 0, all = 1, number, n; char name[20], op[3], word[4];
  *is_valid = 0;
  for (;;) {
    if (sscanf(text, " %19[A-Z_a-z0-9.] %2[=<>!] %d%n", name, op, &number, &n) != 3 || strcasecmp(name, getenv("FAKE_SQL") ? "SQLP_L2.COUNT" : "count") || strcmp(op, is_c ? "==" : "=")) return 0;
    all = all && count_value == number; text += n;
    if (sscanf(text, " %3s%n", word, &n) != 1) break;
    text += n;
    if (!strcasecmp(word, is_c ? "||" : "or")) { result = result || all; all = 1; }
    else if (strcasecmp(word, is_c ? "&&" : "and")) return 0;
  }
  *is_valid = 1;
  return result || all;
}

/* Two jobs come to the service entry point, the second one half a second later */
static void call_service_entry(void) {
  char pgm[20], type[10], module[10], stop[20], job[31]; char *argv[6];
  pad(pgm, "ORDERS", 10); pad(pgm + 10, "TESTLIB", 10); pad(type, "*PGM", 10); pad(module, "ORDERS", 10);
  memset(stop, 0, 20); put_int_at(stop, 8, 16); put_int_at(stop, 12, 1); put_int_at(stop, 16, sep_statement);
  pad(job, sep_user, 10); pad(job + 10, ++sep_calls == 1 ? "CALL1" : "CALL2", 10); pad(job + 20, "123456", 10);
  argv[0] = "IDBG"; argv[1] = pgm; argv[2] = type; argv[3] = module; argv[4] = stop; argv[5] = job;
  in_handler = 1; idbg_main(6, argv); in_handler = 0;
  fprintf(stderr, "CL: job %d runs on\n", sep_calls);
}

/* ---- the debugged job: runs one statement whenever the host waits for input ---- */
static void tick(void) {
  int valid, before_count = count_value; char before_name[21];
  strcpy(before_name, name_value);
  if (sep_handler && sep_statement && !getenv("FAKE_NO_CALLS") && !in_handler && sep_calls < 2 && sep_ticks++ % 150 == 0) { call_service_entry(); return; }
  if (!serviced || ended || in_handler) return;
  if (released && !active) {
    active = 1;
    if (!getenv("FAKE_NO_RLSJOB")) { in_handler = 1; call_session("*RLSJOB"); in_handler = 0; }
    return;
  }
  if (!active) return;
  /* FAKE_SYSTEM_CALL: a pause stops in a system program that the procedure ADD has called */
  if (stop_requested && (!getenv("FAKE_SYSTEM_CALL") || depth > 1)) { stop_requested = 0; call_stop(6); if (ended) return; }
  if (source_debug) {
    if (caught) { caught = 0; call_stop(-1); }
    else if (thread2_steps) { thread2_steps = 0; thread2_pc = 8; stopped_thread = 2; call_stop(2); }
    else if (step_pending && (step_pending == 2 || depth <= step_depth)) { step_pending = 0; call_stop(2); }
    else if (bp[statement] && (!bp_condition[statement][0] || condition_met(bp_condition[statement], &valid))) call_stop(1);
    else if (watch_hit) call_stop(4);
    if (ended) return;
    /* The second thread passes statement 4 while the first one is in ADD */
    if (getenv("FAKE_THREADS") && depth > 1 && bp[4] && !thread2_runs) { thread2_runs = 1; stopped_thread = 2; call_stop(1); }
    thread2_runs = depth > 1;
    if (ended) return;
  }
  switch (statement) {
    case 1: count_value = 1; break;
    case 2: strcpy(name_value, "A"); break;
    case 3: pc[++depth] = 7; return;
    case 4: if (watched[3]) watch_hit = 3; if (strcmp(name_value, "BOOM") == 0 && source_debug) { call_stop(0); strcpy(name_value, "A"); } break;
    case 7: count_value++; if (watched[3]) watch_hit = 3; if (getenv("FAKE_RECURSION") && depth < RECURSION) { pc[++depth] = 7; return; } break;
    case 8: depth--; break;
    default: break;
  }
  if (watched[1] && count_value != before_count) watch_hit = 1;
  if (watched[2] && strcmp(before_name, name_value)) watch_hit = 2;
  if (++statement > MAIN_STATEMENTS && depth == 1) { statement = 1; if (!loops) { active = 0; ended = 1; } }
}
int fake_select(int n, fd_set *r, fd_set *w, fd_set *e, struct timeval *t) {
  int ready;
  /* Worst case of a real system: a handler runs after select() has reported input, and reads it */
  int late = getenv("FAKE_LATE_HANDLER") != NULL;
  if (!late) tick();
  t->tv_sec = 0; t->tv_usec = 3000;
  ready = select(n, r, w, e, t);
  if (late && ready > 0 && !in_handler) { int i, before = stops; for (i = 0; i < 50 && stops == before; i++) tick(); }
  return ready;
}

/* FAKE_WRITE: every second line is written in two parts. A handler runs between them and after every line. */
ssize_t fake_write(int fd, const void *b, size_t n) {
  static int calls; int part; ssize_t done;
  if (!getenv("FAKE_WRITE") || in_handler) return write(fd, b, n);
  part = calls++ % 3 == 1 && n > 1;
  done = write(fd, b, part ? n / 2 : n);
  if (!part) { int i, before = stops; for (i = 0; i < 20 && stops == before; i++) tick(); }
  return done;
}

/* ---- program APIs ---- */
void QCAPCMD(char *cmd, int *len, void *cb, int *cblen, char *fmt, char *changed, int *size, int *used, void *e) {
  char c[5000]; (void) cblen; (void) changed; (void) size; (void) used;
  snprintf(c, sizeof(c), "%.*s", *len, cmd);
  fprintf(stderr, "CL: %s\n", c);
  if (memcmp(fmt, "CPOP0100", 8) != 0 || memcmp((char *) cb + 4, "000", 3) != 0) { fail(e, "CPF3CF1"); return; }
  if (!strncmp(c, "STRSRVJOB", 9)) { if (strstr(c, "/WRONG)")) { fail(e, "CPF3520"); return; } serviced = 1; loops = strstr(c, "/LOOP)") != NULL;
    /* A job that was caught at a service entry point stops there again, with or without a breakpoint */
    if (strstr(c, "/CALL")) { loops = caught = 1; pc[depth = 2] = 7; count_value = strstr(c, "/CALL2)") ? 5 : 0;
      if (getenv("FAKE_ERROR")) { strcpy(name_value, "BOOM"); pc[1] = 3; } }      /* the program fails after the first stop */
    active = loops; }
  else if (!strncmp(c, "STRDBG", 6)) {
    if (!strstr(c, "TESTLIB/ORDERS") && !strstr(c, "SRVPGM(TESTLIB/")) { fail(e, "CPF7102"); return; }
    if (!strstr(c, "SRCDBGPGM(IDEBUGGER/IDBG)")) { fail(e, "CPF9811"); return; }
    debug_mode = 1; snprintf(session_program, sizeof(session_program), "IDBG"); held = serviced && !active; call_session("*START");
  }
  else if (!strncmp(c, "RLSJOB", 6)) released = 1;
  else if (!strncmp(c, "ENDDBG", 6)) { if (!debug_mode) fail(e, "CPF9541"); else { call_session("*STOP"); debug_mode = 0; } }
  else if (!strncmp(c, "ENDSRVJOB", 9)) { if (!serviced) fail(e, "CPF3911"); serviced = 0; }
  else if (!strncmp(c, "ENDJOB", 6)) { ended = 1; active = 0; }
  else fail(e, "CPD0030");
}
void QMHRTVM(void *b, int *size, char *fmt, char *id, char *file, char *data, int *dlen, char *r, char *c, void *e) {
  char t[200]; (void) fmt; (void) file; (void) data; (void) dlen; (void) r; (void) c; (void) e;
  snprintf(t, sizeof(t), "Text of message %.7s", id);
  put_int_at(b, 8, (int) strlen(t));
  if (*size > 24 + (int) strlen(t)) memcpy((char *) b + 24, t, strlen(t));
}
void QUSRJOBI(void *b, int *size, char *fmt, char *job, char *internal, void *e) {
  (void) size; (void) fmt; (void) internal; (void) e;
  if (memcmp(job + 20, "123456", 6) != 0) { fail(e, "CPF3C53"); return; }
  pad((char *) b + 50, ended ? "*OUTQ" : active ? "*ACTIVE" : "*JOBQ", 10);
}

/* ---- debugger APIs ---- */
#define NEED_DEBUG(e) if (!source_debug) { fail(e, "CPF9541"); return; } if (held && !active && !ended) { fail(e, "CPF1938"); return; }
void QteStartSourceDebug(char *pgm, void *e) {
  if (!debug_mode) { fail(e, "CPF9541"); return; }
  if (held && !active) { fail(e, "CPF1938"); return; }
  if (memcmp(pgm, "IDBG      IDEBUGGER ", 20) != 0) { fail(e, "CPF9811"); return; }
  memcpy(handler, pgm, 20); source_debug = 1;
}
void QteEndSourceDebug(void *e) { (void) e; source_debug = 0; }
void QteStopDebuggedJob(void *e) { (void) e; stop_requested = 1; }

/* As on a real system: 4 binary bytes, the first one is zero */
static const char RPG_COMPILER[20] = { 0x00, 0x17, 0x00, 0x02 }, C_COMPILER[20] = { 0x00, 0x05 }, CPP_COMPILER[20] = { 0x00, 0x05, 0x00, 0x01 };
/* FAKE_C: the program is written in C */
static const char *compiler_id(void) { return getenv("FAKE_CPP") ? CPP_COMPILER : getenv("FAKE_C") ? C_COMPILER : RPG_COMPILER; }
static void view_entry(char *b, int i, const char *type, const char *desc, int no) {
  char *p = b + 12 + i * 124;
  pad(p, "ORDERS", 10); pad(p + 10, type, 10); memcpy(p + 20, compiler_id(), 20); pad(p + 40, "*MAIN", 10);
  pad(p + 50, "1261224120000", 13); pad(p + 63, desc, 50); memset(p + 113, 0, 3); put_int_at(p, 116, no); put_int_at(p, 120, 3);
}
/* FAKE_VIEWS: one more source view */
#define VIEWS (getenv("FAKE_VIEWS") ? 4 : 3)
void QteRetrieveModuleViews(void *b, int *size, char *fmt, char *pgm, char *type, char *module, char *lib, void *e) {
  (void) module; NEED_DEBUG(e)
  if (memcmp(type, "*PGM      ", 10)) { fail(e, "CPF9549"); return; }
  if (memcmp(fmt, "VEWL0100", 8) != 0 || memcmp(pgm, "ORDERS    TESTLIB   ", 20) != 0) { fail(e, "CPF9549"); return; }
  put_int_at(b, 4, 12 + VIEWS * 124); pad(lib, "TESTLIB", 10);
  if (*size < 12 + VIEWS * 124) return;
  put_int_at(b, 0, *size); put_int_at(b, 8, VIEWS);
  view_entry(b, 0, "*STATEMENT", "Statement view", 1);
  /* FAKE_LISTING_FIRST: as RPG on a real system */
  view_entry(b, getenv("FAKE_LISTING_FIRST") ? 2 : 1, "*TEXT", getenv("FAKE_SQL") ? "SQL Object Processor Root View" : "SOURCE FILE", 2);
  view_entry(b, getenv("FAKE_LISTING_FIRST") ? 1 : 2, "*LISTING", "LISTING VIEW", 3);
  if (VIEWS > 3) view_entry(b, 3, "*TEXT", "MAIN/PART", 4);
}
/* View IDs: 101 statement, 102 text, 103 listing (one line more at the top), 104 text without the procedure ADD */
void QteRegisterDebugView(int *id, int *lines, char *lib, char *ts, char *pgm, char *type, char *module, int *no, void *e) {
  (void) ts; (void) type; (void) module; NEED_DEBUG(e)
  if (memcmp(pgm, "ORDERS    TESTLIB   ", 20) != 0) { fail(e, "CPF9549"); return; }
  *id = *no == -1 ? 101 : 100 + *no; *lines = *id == 101 ? STATEMENTS : *id == 102 ? LINES : *id == 104 ? PART_LINES : LINES + 1 + SQL_LINES; pad(lib, "TESTLIB", 10);
}
static int to_statement(int id, int line) { int s; if (id == 101) return line; if (id == 103) line--; for (s = 1; s <= STATEMENTS; s++) if (LINE_OF[s] == line) return s; return 0; }
void QteMapViewPosition(void *b, int *size, int *from, int *line, int *col, int *to, void *e) {
  int s = to_statement(*from, *line); (void) size; (void) col; NEED_DEBUG(e)
  if (*to == 104 && s > MAIN_STATEMENTS) s = 0;
  put_int_at(b, 8, s ? 1 : 0);
  if (s) { put_int_at(b, 12, *to == 101 ? s : *to == 102 || *to == 104 ? LINE_OF[s] : LINE_OF[s] + 1); put_int_at(b, 16, 1); }
}
void QteRetrieveViewText(void *b, int *size, int *id, int *start, int *count, int *width, void *e) {
  int i, n = 0, off = *id == 103 ? 0 : 12, max = *id == 102 ? LINES : *id == 104 ? PART_LINES : LINES + 1 + SQL_LINES; NEED_DEBUG(e)
  if (*count > 5) *count = 5;                 /* return less than requested */
  for (i = *start; i <= max && n < *count && 16 + (n + 1) * *width <= *size; i++, n++) {
    char *p = (char *) b + 16 + n * *width; const char *t = *id != 103 ? SOURCE_LINE(i - 1) : i == 1 ? "Listing" : i > LINES + 1 ? SQL_LISTING[i - LINES - 2] : SOURCE_LINE(i - 2);
    memset(p, ' ', *width); memcpy(p + off, t, strlen(t));
  }
  put_int_at(b, 8, n); put_int_at(b, 12, *width);
  if (getenv("FAKE_SOURCE_CHANGED")) fail(e, "CPF9597");      /* a warning: the text is returned anyway */
}
void QteRetrieveViewFile(void *t, int *tsize, void *f, int *fsize, char *fmt, int *id, void *e) {
  static const int seg[3][3] = { { 0, 1, 3 }, { 1, 1, 2 }, { 0, 4, 11 } };
  const char *ifs = "/home/dev/orders/includes/consts.rpgleinc"; int i, nl = (int) strlen(ifs); (void) fmt; NEED_DEBUG(e)
  if (*id != 102 && *id != 104) { fail(e, "CPF9542"); return; }
  put_int_at(t, 4, 12 + 36); put_int_at(f, 4, 12 + 64 + 30 + nl);
  if (*tsize < 48 || *fsize < 106 + nl) return;
  put_int_at(t, 8, 3); for (i = 0; i < 3; i++) { put_int_at(t, 12 + i * 12, seg[i][0]); put_int_at(t, 16 + i * 12, seg[i][1]); put_int_at(t, 20 + i * 12, seg[i][2]); }
  put_int_at(f, 8, 2);
  put_int_at(f, 12, 0); put_int_at(f, 16, 30); memcpy((char *) f + 20, "RTVF0100", 8);
  put_int_at(f, 44, 30); put_int_at(f, 48, nl); memcpy((char *) f + 52, "RTVF0200", 8);
  pad((char *) f + 76, "QRPGLESRC", 10); pad((char *) f + 86, "TESTLIB", 10); pad((char *) f + 96, "ORDERS", 10); memcpy((char *) f + 106, ifs, nl);
}
void QteAddBreakpoint(int *id, int *line, int *col, int *stmt, void *e) {
  int l, s = 0; NEED_DEBUG(e)
  if (*col != 1) { fail(e, "CPF9549"); return; }
  for (l = *line; l <= LINES + 1 && !s; l++) s = to_statement(*id, l);
  if (!s) { fail(e, "CPF7102"); return; }
  bp[s] = 1; bp_condition[s][0] = 0; *stmt = s;
}
void QteRemoveBreakpoint(int *id, int *line, int *col, int *stmt, void *e) { int s; (void) col; NEED_DEBUG(e)
  /* FAKE_REMOVE_ERROR: the first one fails */
  { static int calls; if (getenv("FAKE_REMOVE_ERROR") && !calls++) { fail(e, "CPF9549"); return; } }
  s = to_statement(*id, *line); bp[s] = 0; *stmt = s; }
void QteRemoveAllBreakpoints(int *id, char *type, void *e) { (void) id; if (memcmp(type, "*PGM      ", 10)) { fail(e, "CPF9549"); return; } memset(bp, 0, sizeof(bp)); }
void QteStep(int *id, int *count, char *type, void *e) { (void) id; NEED_DEBUG(e) if (*count != 1 || (memcmp(type, "*OVER     ", 10) && memcmp(type, "*INTO     ", 10))) { fail(e, "CPF9549"); return; }
  if (current_thread == 2) { thread2_steps = 1; return; }
  step_pending = memcmp(type, "*INTO", 5) ? 1 : 2; step_depth = depth; }

/* One line per statement: number, type and procedure. The formats of the offsets as documented. */
void QteRetrieveStatementView(char *b, int *size, int *id, int *start, int *count, void *e) {
  int s, need = 32 + STATEMENTS * 12 + 2 * 48; char *names = b + 32 + STATEMENTS * 12; NEED_DEBUG(e)
  if (*id != 101 || *start != 1 || *count != 0) { fail(e, "CPF9549"); return; }
  put_int_at(b, 4, need); if (*size < need) return;
  put_int_at(b, 0, need); put_int_at(b, 8, 32); put_int_at(b, 12, STATEMENTS); put_int_at(b, 16, 12);
  for (s = 1; s <= STATEMENTS; s++) {
    char *p = b + 32 + (s - 1) * 12;
    put_int_at(p, 0, NUMBER_OF(s)); put_int_at(p, 4, s == entry_statement() ? 2 : s == MAIN_STATEMENTS || s == STATEMENTS ? 3 : 5);
    put_int_at(p, 8, 32 + STATEMENTS * 12 + (s > MAIN_STATEMENTS ? 48 : 0));
  }
  for (s = 0; s < 2; s++) {
    put_int_at(names + s * 48, 8, (int) (names - b) + s * 48 + 16); put_int_at(names + s * 48, 12, (int) strlen(s ? add_name() : main_name()));
    memcpy(names + s * 48 + 16, s ? add_name() : main_name(), strlen(s ? add_name() : main_name()));
  }
}
static char *stack_entry(char *b, char *p, const char *pgm, const char *lib, const char *module, const char *proc, int number) {
  int len = 60 + (((int) strlen(proc) + 10 + 3) & ~3); char text[11];
  put_int_at(p, 0, len); pad(p + 24, pgm, 10); pad(p + 34, lib, 10); pad(p + 48, module, 10);
  if (number) { put_int_at(p, 4, 60); put_int_at(p, 8, 1); sprintf(text, "%010d", number); memcpy(p + 60, text, 10); }
  if (*proc) { put_int_at(p, 12, 70); put_int_at(p, 16, (int) strlen(proc)); memcpy(p + 70, proc, strlen(proc)); }
  put_int_at(b, 16, *(int *) (void *) (b + 16) + 1);
  return p + len;
}
void QWVRCSTK(char *b, int *size, char *fmt, char *job, char *jobfmt, void *e) {
  char *p = b + 32; int d;
  int indicator, thread;
  memcpy(&indicator, job + 44, 4); memcpy(&thread, job + 52, 4);
  if (memcmp(fmt, "CSTK0100", 8) || memcmp(jobfmt, "JIDF0100", 8) || memcmp(job + 20, "123456                ", 22)
      || !(indicator == 0 && (thread == 1 || (thread == 2 && getenv("FAKE_THREADS")))) || *size < 2000
      || (thread == 1 && getenv("FAKE_NO_STACK"))) { fail(e, "CPF3C53"); return; }
  put_int_at(b, 4, 2000); put_int_at(b, 12, 32); put_int_at(b, 16, 0); b[28] = ' ';
  if (thread == 2) {
    if (stopped_thread == 2) p = stack_entry(b, p, "QTEVSIRF", "QSYS", "", "", 0);
    p = stack_entry(b, p, "ORDERS", "TESTLIB", "ORDERS", stopped_thread == 2 && thread2_runs ? main_name() : "ADD", NUMBER_OF(stopped_thread == 2 && thread2_runs ? 4 : thread2_pc));
    stack_entry(b, p, "QLESPI", "QSYS", "", "", 0);
    return;
  }
  p = stack_entry(b, p, "QTEVSIRF", "QSYS", "", "", 0);
  if (is_paused && getenv("FAKE_SYSTEM_CALL")) p = stack_entry(b, p, "QRNXIO", "QSYS", "", "", 0);
  for (d = depth; d > 0; d--) p = stack_entry(b, p, "ORDERS", "TESTLIB", "ORDERS", d > 1 ? add_stack_name() : main_stack_name(), NUMBER_OF(pc[d]));
  p = stack_entry(b, p, "ORDERS", "TESTLIB", "ORDERS", "_QRNP_PEP_ORDERS", 0);
  p = stack_entry(b, p, "CALLER", "TESTLIB", "CALLER", "CALLER", 500);          /* has no debug data */
  stack_entry(b, p, "QCMD", "QSYS", "", "", 0);
}

/* Names of the variables: header of 48 bytes, then a chain of sections */
static int variable(char *b, int o, int type, const char *name, int next) {
  int len = 56 + (((int) strlen(name) + 3) & ~3);
  put_int_at(b, o, len); put_int_at(b, o + 4, next < 0 ? 0 : next ? next : o + len); put_int_at(b, o + 8, 0);
  put_int_at(b, o + 12, type); put_int_at(b, o + 28, o + 56); put_int_at(b, o + 32, (int) strlen(name)); memcpy(b + o + 56, name, strlen(name));
  return o + len;
}
static int block(char *b, int o, int number, const char *name) {
  int len = 24 + (((int) strlen(name) + 3) & ~3);
  put_int_at(b, o, len); put_int_at(b, o + 4, o + len); put_int_at(b, o + 8, 2);
  put_int_at(b, o + 12, number); put_int_at(b, o + 16, o + 24); put_int_at(b, o + 20, (int) strlen(name)); memcpy(b + o + 24, name, strlen(name));
  return o + len;
}
/* The fields of an array follow it, but the chain of the sections goes around them */
static int array(char *b, int o, int elements, const char *name, int fields, const char *field1, const char *field2) {
  int f = o + 48 + 32, end;
  put_int_at(b, o, 80); put_int_at(b, o + 8, 1);
  put_int_at(b, o + 12, fields); put_int_at(b, o + 16, f); put_int_at(b, o + 20, o + 36); put_int_at(b, o + 24, o + 48);
  put_int_at(b, o + 28, 1); put_int_at(b, o + 32, (int) strlen(name)); put_int_at(b, o + 36, 1); put_int_at(b, o + 40, elements);
  memcpy(b + o + 48, name, strlen(name));
  end = variable(b, f, 7, field1, fields == 1 ? -1 : 0);
  if (fields == 2) end = variable(b, end, 11, field2, -1);
  put_int_at(b, o + 4, end);
  return end;
}
void QteDumpModuleVariables(char *b, int *size, char *fmt, char *pgm, char *type, char *module, int *option, char *handle, void *e) {
  int o = 48; NEED_DEBUG(e)
  if (memcmp(fmt, "DMPV0100", 8) || memcmp(pgm, "ORDERS    TESTLIB   ", 20) || memcmp(type, "*PGM      ", 10)
      || memcmp(module, "ORDERS    ", 10) || memcmp(handle, "                ", 16)) { fail(e, "CPF9549"); return; }
  if (*option != 0) { fail(e, "CPF9574"); return; }
  if (getenv("FAKE_NO_VARIABLES") || getenv("FAKE_C")) { fail(e, "CPF956E"); return; }
  if (*size < 4000) { put_int_at(b, 4, 4000); return; }
  o = block(b, o, 0, "     ");
  o = variable(b, o, 1, "*ind_id.*INLR", 0); o = variable(b, o, 7, "COUNT", 0); o = variable(b, o, 11, "NAME", 0);
  o = variable(b, o, 7, "DS.A", 0); o = variable(b, o, 11, "DS.SUB.B", 0);
  if (getenv("FAKE_UTF8")) { o = variable(b, o, 11, "UTF", 0); o = variable(b, o, 25, "UTFV", 0); }
  o = array(b, o, 250, "TAB", 1, "", NULL); o = array(b, o, 3, "LINES", 2, "LINES.QTY", "LINES.ITEM");
  o = block(b, o, 1, "ADD"); o = variable(b, o, 1, "FLAG I", 0); o = variable(b, o, 7, "EXTRA", 0);
  o = block(b, o, 2, "2"); o = variable(b, o, 7, getenv("FAKE_SAME_NAME") ? "NAME" : "INNER", 0);
  o = block(b, o, 3, "ORDERS"); o = variable(b, o, 7, "MAINVAR", 0);
  put_int_at(b, o - 64 + 4, 0);
  put_int_at(b, 0, o); put_int_at(b, 4, o); put_int_at(b, 8, getenv("FAKE_UTF8") ? 17 : 15);
}

void QteRegSrvEntPntStpHdlr(char *pgm, void *e) {
  if (!source_debug || serviced) { fail(e, "CPF9541"); return; }
  if (memcmp(pgm, "IDBG      IDEBUGGER ", 20)) { fail(e, "CPF9811"); return; }
  sep_handler = 1;
}

void QteRetrieveDebuggedThreads(char *b, int *size, char *fmt, char *list, int *n, void *e) {
  int i, count = thread_count(); NEED_DEBUG(e)
  if (memcmp(fmt, "THDL0100", 8) || memcmp(list, "*ALL    ", 8) || *n != -1 || *size < 200) { fail(e, "CPF9549"); return; }
  put_int_at(b, 4, 24 + count * 16); put_int_at(b, 12, 24); put_int_at(b, 16, count); put_int_at(b, 20, 16);
  for (i = 1; i <= count; i++) {
    char *p = b + 24 + (i - 1) * 16;
    put_thread_at(p, 0, i); p[8] = i == current_thread ? '1' : '0'; p[9] = i == 1 ? '1' : '0'; p[10] = i == stopped_thread ? '1' : '2'; p[11] = '1';
  }
}
void QteChangeCurrentThread(char *id, void *e) {
  int thread; memcpy(&thread, id + 4, 4); NEED_DEBUG(e)
  if (thread < 1 || thread > thread_count()) { fail(e, "CPF9589"); return; }
  current_thread = thread;
}

/* As on a real system: the type is one byte, the other three are not used. Values are padded with blanks. */
static void put_type(char *b, int r, int type) { memset(b + r, 0x55, 4); b[r] = (char) type; }
static int get_bits(const char *b) { int v; memcpy(&v, b + 20, 4); return v; }
static int add_class(char *b, int n, int *str, const char *name, const char *value, int class) {
  int r = 12 + n * 12;
  put_type(b, r, 6); put_int_at(b, r + 4, 4);
  put_type(b, r + 12, 7); put_int_at(b, r + 16, *str); put_int_at(b, r + 20, (int) strlen(name)); strcpy(b + *str, name); *str += (int) strlen(name) + 1;
  put_type(b, r + 24, 8); put_int_at(b, r + 28, *str); put_int_at(b, r + 32, strlen(value) > 30 ? (int) strlen(value) : 30); sprintf(b + *str, "%-30s", value); *str += (strlen(value) > 30 ? (int) strlen(value) : 30) + 1;
  put_type(b, r + 36, 9); put_int_at(b, r + 40, 0); b[r + 40] = (char) class;
  return n + 4;
}
static int add_value(char *b, int n, int *str, const char *name, const char *value) { return add_class(b, n, str, name, value, 7); }
static int add_record(char *b, int n, int type, int a, int c) { put_type(b, 12 + n * 12, type); put_int_at(b, 16 + n * 12, a); put_int_at(b, 20 + n * 12, c); return n + 1; }
/*
 * FAKE_LONG: NAME has 3000 bytes, and EVAL returns 1024 of them without a length. HUGE: 65000 bytes.
 * CUT: a length is an error.
 * VARYING, VARYING4: 1500 bytes belong to the value, or what was assigned. With a length, EVAL returns the
 * storage: the current length in 2 or 4 bytes, the value and old data. BLANK4: it starts with 1100 blanks.
 * UCS2, UCS2V: 1500 characters in Unicode, fixed or varying. EVAL returns 513 of them.
 */
#define LONG_BYTES 3000
static int long_length = 1500;
static int is_long(const char *kind) { return !strcmp(getenv("FAKE_LONG"), kind); }
static int long_bytes(void) { return is_long("HUGE") ? 65000 : LONG_BYTES; }
static int long_varying(void) { return is_long("VARYING") || is_long("UCS2V") ? 2 : is_long("VARYING4") || is_long("BLANK4") ? 4 : 0; }
static char *long_value(void) {
  static char v[65001]; int i;
  if (!v[0]) {
    for (i = 0; i < long_bytes(); i++) v[i] = (char) (i < 1100 && is_long("BLANK4") ? ' ' : 'a' + i % 26);
    memcpy(v + 2047, "\xC3\xBC", 2);
  }
  return v;
}
static int evaluate_long(char *b, int *size, int n, int *str, const char *c, void *e) {
  static char filler[65001]; char *value, format = 0, hex[9]; const char *name = strncmp(c, "NAME = ", 7) ? "NAME" : c;
  int varying = long_varying(), is_unicode = !strncmp(getenv("FAKE_LONG"), "UCS2", 4), length = is_unicode ? 513 : 1024, l;
  if (!strncasecmp(c, "name = '", 8)) {
    /* An empty text is an error, as on a real system */
    l = (int) strlen(c + 8); if (l < 2 || c[8 + l - 1] != '\'') { fail(e, "CPF7E15"); return 0; }
    long_length = l - 1; if (varying) memcpy(long_value(), c + 8, l - 1);
    else { pad(long_value(), c + 8, long_bytes()); if (l <= long_bytes()) long_value()[l - 1] = ' '; }
  }
  if (sscanf(c + 4, " :%c %d", &format, &length) == 2 && (is_long("CUT") || (is_unicode ? format == 'C' : format != 'C'))) { fail(e, "CPF7E15"); return 0; }
  if (format == 'X') { sprintf(hex, "%04X0058", long_length); return add_class(b, n, str, name, hex, 100); }
  l = *str + (int) strlen(name) + length + 100; put_int_at(b, 4, l); if (l > *size) { put_int_at(b, 12, 0); return 0; }
  memset(filler, '.', length); filler[length] = 0; value = b + *str + strlen(name) + 1;
  n = add_class(b, n, str, name, filler, is_unicode ? 31 : 30);
  if (!varying) memcpy(value, long_value(), length);
  else if (format) {
    memset(value, 0, varying); value[varying - 2] = (char) (long_length / 256); value[varying - 1] = (char) (long_length % 256);
    memcpy(value + varying, long_value(), length - varying);
  } else { memset(value, ' ', length); memcpy(value, long_value(), long_length < length ? long_length : length); }
  return n;
}
/*
 * FAKE_UTF8: UTF has CCSID 1208 and 20 bytes, UTFV up to 20 bytes. As on a real system, a literal is padded
 * with the wrong blanks (0x40), and one in hexadecimal overwrites the length of UTFV. The field B has CCSID 819.
 */
static char utf[21] = "Gr\xC3\xBC\xC3\x9F" "e             ", utfv[23] = { 0, 2, '\xC3', '\xBC' };
static int add_bytes(char *b, int n, int *str, const char *name, const char *bytes, int len, int ccsid) {
  n = add_class(b, n, str, name, "", 30); memcpy(b + *str - 31, bytes, len);
  put_int_at(b, 12 + (n - 2) * 12 + 8, len); put_int_at(b, 12 + (n - 1) * 12 + 8, ccsid); return n;
}
static int evaluate_utf8(char *b, int n, int *str, const char *c, void *e) {
  char name[10] = "", literal[64], bytes[64], all[23]; int from = 1, count = 20, len = 0, k, hex = 0, byte, varying, is_part;
  if (!strcmp(c, "DS.SUB.B")) return add_bytes(b, n, str, c, "\xFC  ", 3, 819);
  is_part = sscanf(c, "%%SUBSTR(%9[A-Z] %d %d) = %n", name, &from, &count, &k) == 3;
  if (!is_part && sscanf(c, "%9[A-Za-z]%n", name, &k) != 1) return 0;
  varying = !strcasecmp(name, "UTFV"); if (!varying && strcasecmp(name, "UTF")) return 0;
  if (!strncmp(c + k, " = ", 3)) k += 3; else if (!is_part) {
    if (sscanf(c + k, " :C %d", &count) == 1) return add_bytes(b, n, str, c, varying ? utfv : utf, count < 22 ? count : 22, 1208);
    memset(all, ' ', 20); if (varying) memcpy(all, utfv + 2, utfv[1]); return add_bytes(b, n, str, c, varying ? all : utf, 20, 1208);
  }
  if (c[k] == 'X') { hex = 1; k++; }
  if (sscanf(c + k, "'%63[^']'", literal) != 1) { fail(e, "CPF7E15"); return 0; }
  if (hex) for (; sscanf(literal + len * 2, "%2x", &byte) == 1 && literal[len * 2]; len++) bytes[len] = (char) byte;
  else { len = (int) strlen(literal); memcpy(bytes, literal, len); }
  if (len > count) len = count;
  if (is_part) memcpy((varying ? utfv + 2 : utf) + from - 1, bytes, len);
  else if (varying) { memcpy(utfv + (hex ? 0 : 2), bytes, len); if (!hex) utfv[1] = (char) len; }
  else { memset(utf, 0x40, 20); memcpy(utf, bytes, len); }
  return add_bytes(b, n, str, c, bytes, len, 1208);
}
/* FAKE_NULL_DS: DS, LINES and TAB are based on a pointer that is not set */
static int evaluate_null(char *b, int n, int *str, const char *c, void *e) {
  char name[20]; int i = 1;
  if (!strcasecmp(c, "ds")) { n = add_value(b, n, str, "DS.A", "**********"); return add_class(b, n, str, "DS.SUB.B", "***", 30); }
  if (sscanf(c, "LINES(%d)", &i) == 1) { sprintf(name, "LINES.QTY(%d)", i); return add_value(b, n, str, name, "**********"); }
  if (sscanf(c, "LINES.QTY(%d)", &i) == 1 || sscanf(c, "TAB(%d", &i) == 1 || !strncasecmp(c, "ds.", 3)) fail(e, i > 1 ? "CPF8E1E" : "CPF8E17");
  return 0;
}
/* Attributes of a variable: class, size in bits, bounds, class of the elements */
static int attributes(char *b, const char *name) {
  static const struct { const char *name; int class, bits, dimensions, high[2], element; } LIST[] = {
    { "count", 7, 32, 0, { 0, 0 }, 0 }, { "extra", 7, 32, 0, { 0, 0 }, 0 }, { "item", 10, 128, 0, { 0, 0 }, 0 }, { "*item", 13, 200, 0, { 0, 0 }, 0 },
    { "(*item).code", 14, 80, 1, { 9, 0 }, 1 }, { "(*item).next", 10, 128, 0, { 0, 0 }, 0 }, { "*(*item).next", 13, 200, 0, { 0, 0 }, 0 },
    { "grid", 14, 192, 2, { 1, 2 }, 7 }, { "words", 14, 256, 1, { 1, 0 }, 10 }, { "words[0]", 10, 128, 0, { 0, 0 }, 0 }, { "words[1]", 10, 128, 0, { 0, 0 }, 0 },
    { "*words[0]", 1, 8, 0, { 0, 0 }, 0 }, { "*words[1]", 1, 8, 0, { 0, 0 }, 0 }, { "parts", 14, 400, 1, { 1, 0 }, 0 }, { "name", 14, 1600, 1, { 199, 0 }, 1 }, { "ds.b", 10, 128, 0, { 0, 0 }, 0 },
    { "SQLP_L2.V_NAME.DAT", 14, 160, 1, { 19, 0 }, 1 }, { "SQLP_L2_x", 10, 128, 0, { 0, 0 }, 0 }, { "INNER1_x", 10, 128, 0, { 0, 0 }, 0 }, { "SQLP_L2.COUNT", 7, 32, 0, { 0, 0 }, 0 } };
  int i, d, n = 0;
  if (!getenv("FAKE_C")) {
    if (!strcasecmp(name, "utf")) return add_record(b, 0, 12, 30, 160);
    if (!strcasecmp(name, "utfv")) return add_record(b, 0, 12, 42, 176);
    if (!strcasecmp(name, "count") || !strcasecmp(name, "extra")) return add_record(b, 0, 12, 7, 32);
    if (!strcasecmp(name, "name") && getenv("FAKE_LONG")) return add_record(b, 0, 12, long_varying() ? 42 : 30, long_bytes() * 8);
    if (!strcasecmp(name, "name")) return add_record(b, 0, 12, 30, 160);
    if (strcasecmp(name, "tab")) return 0;
    add_record(b, 0, 12, 14, 8000); add_record(b, 1, 14, 1, 0); add_record(b, 2, 15, 1, 250); return add_record(b, 3, 12, 7, 32);
  }
  for (i = 0; i < (int) (sizeof(LIST) / sizeof(LIST[0])); i++) {
    if (strcmp(LIST[i].name, name)) continue;
    n = add_record(b, n, 12, LIST[i].class, LIST[i].bits);
    if (LIST[i].dimensions) {
      n = add_record(b, n, 14, LIST[i].dimensions, 0);
      for (d = 0; d < LIST[i].dimensions; d++) n = add_record(b, n, 15, 0, !strcmp(name, "name") && getenv("FAKE_LONG") ? LONG_BYTES - 1 : LIST[i].high[d]);
      n = add_record(b, n, 12, LIST[i].element, 0);
    }
  }
  return n;
}
/* EVAL in C. Arrays and pointers return an address */
static int evaluate_c(char *b, int n, int *str, const char *c, int line, void *e) {
  char v[64]; int i, k;
#define ADDRESS "SPP:C01253FC3C001110"
  if (getenv("FAKE_SQL")) {
    static struct { const char *name; int value; } SQL[] = { { "SQLP_L2.COUNT", 0 }, { "SQLP_L2.SQLP_I1", 0 }, { "SQLP_L2.V_NAME.LEN", 4 }, { "SQLP_L2.V_NAME.DAT", -9 },
      { "SQLP_L2.SQLP_I2", 0 }, { "SQLP_L2.DUP", 7 }, { "SQLP_L2.SQLP_I3", 0 }, { "SQLP_L2_x", -9 }, { "INNER1.DUP", 8 }, { "INNER1.SQLP_I4", -1 }, { "INNER1.AT_END", 0 }, { "INNER1_x", -9 }, { "argc", 1 }, { "SQLCODE", 100 } };
    int all = !strcmp(c, "%LOCALVARS"), assigned; SQL[0].value = count_value; if (getenv("FAKE_SQL_NULL")) SQL[1].value = -1;
    if (!strcmp(c, "*SQLP_L2.V_NAME.DAT :s 4")) return add_class(b, n, str, c, "bolt", 16);
    for (i = k = 0; i < (int) (sizeof(SQL) / sizeof(SQL[0])); i++) {
      int len = (int) strlen(SQL[i].name);
      if (!all && strncmp(c, SQL[i].name, len)) continue;
      if (!all && sscanf(c + len, " = %d", &assigned) == 1) { SQL[i].value = assigned; if (!i) count_value = assigned; } else if (!all && c[len]) continue;
      sprintf(v, "%d", SQL[i].value); k++;
      n = SQL[i].value == -9 ? add_class(b, n, str, SQL[i].name, ADDRESS, 10) : add_value(b, n, str, all ? SQL[i].name : c, v);
    }
    if (!k) fail(e, "CPF7E12");
    return n;
  }
  if (!strcmp(c, "%LOCALVARS")) {
    /* FAKE_NO_LOCALS: they can't be read. If it is a number, only so many times. */
    static int failed; const char *limit = getenv("FAKE_NO_LOCALS");
    if (limit && (!atoi(limit) || failed < atoi(limit))) { failed++; fail(e, "CPF7E15"); return 0; }
    if (getenv("FAKE_UNDERSCORE")) { n = add_class(b, n, str, "__func__", ADDRESS, 10); return add_value(b, n, str, "_extra", "1"); }
    /* A name like "null" in the block can't be read */
    if (line < 13) return add_class(b, n, str, "__func__", ADDRESS, 10);
    if (getenv("FAKE_NULL") && line == 16) { fail(e, "CPF7E15"); return 0; }
    n = add_class(b, n, str, "__func__", ADDRESS, 10); n = add_value(b, n, str, "extra", "1"); n = add_class(b, n, str, "grid", ADDRESS, 10);
    n = add_class(b, n, str, "item", ADDRESS, 10); n = add_class(b, n, str, "parts", ADDRESS, 10); return add_class(b, n, str, "words", ADDRESS, 10);
  }
  if (!strcmp(c, "count")) { sprintf(v, "%d", count_value); return add_value(b, n, str, "count", v); }
  if (!strcmp(c, "ds")) { n = add_value(b, n, str, "ds.a", "1"); return add_class(b, n, str, "ds.b", ADDRESS, 10); }
  if (!strcmp(c, "name")) return add_class(b, n, str, "name", ADDRESS, 10);
  if (!strncmp(c, "*name :s ", 9) && getenv("FAKE_LONG")) {
    static char text[LONG_BYTES + 1]; i = atoi(c + 9);
    if (i > 1024 && !strcmp(getenv("FAKE_LONG"), "CUT")) { fail(e, "CPF7E15"); return 0; }
    sprintf(text, "%.*s", i, long_value()); return add_class(b, n, str, c, text, 16);
  }
  if (!strncmp(c, "*name :s ", 9)) return add_class(b, n, str, c, name_value, 16);
  if (line >= 13) {
    if (!strcmp(c, "extra")) return add_value(b, n, str, "extra", "1");
    if (!strcmp(c, "*item")) { n = add_value(b, n, str, "(*item).id", "5"); n = add_class(b, n, str, "(*item).code", ADDRESS, 10); return add_class(b, n, str, "(*item).next", "SYP:*NULL", 10); }
    if (!strcmp(c, "(*item).id")) return add_value(b, n, str, c, "5");
    if (!strcmp(c, "(*item).next")) return add_class(b, n, str, c, "SYP:*NULL", 10);
    if (!strncmp(c, "*(*item).code :s ", 17)) return add_class(b, n, str, c, "bolt", 16);
    if (!strcmp(c, "item") || !strcmp(c, "words[0]") || !strcmp(c, "words[1]")) return add_class(b, n, str, c, ADDRESS, 10);
    if (!strncmp(c, "*words[0] :s ", 13)) return add_class(b, n, str, c, "one", 16);
    if (sscanf(c, "grid[%d][%d]", &i, &k) == 2 && i < 2 && k < 3) { sprintf(v, "%d", i * 3 + k + 1); return add_value(b, n, str, c, v); }
    if (!strcmp(c, "parts[1]")) return add_value(b, n, str, "(parts[1]).id", "21");
    if (!strcmp(c, "(parts[1]).id")) return add_value(b, n, str, c, "21");
  }
  fail(e, "CPF7E12"); return 0;
}
/* WATCH variable [: length]. Not more than 128 bytes, and no arrays in C */
static int add_watch(char *b, int *str, const char *c, int line, void *e) {
  static const char *NAMES[] = { "", "count", "name", "extra" };
  char name[64] = "", copy[100]; int i, n, length = 0, is_c = getenv("FAKE_C") != NULL, bits, is_array;
  snprintf(copy, sizeof(copy), "%s", c); sscanf(copy, "%63s : %d", name, &length);
  n = attributes(b, name + (name[0] == '*')); if (!n) { fail(e, "CPF7E12"); return 0; }
  bits = get_bits(b); is_array = n > 1; if (is_c && is_array && name[0] != '*') { fail(e, "CPF7E62"); return 0; }
  if (length > 128 || (!length && bits > 1024)) { fail(e, "CPF7E63"); return 0; }
  for (i = 1; i <= 3 && strcasecmp(NAMES[i], name + (name[0] == '*')); i++) ;
  if (!strcmp(name, "SQLP_L2.COUNT")) i = 1;
  if (i > 3 || (i == 3 && line < 13)) { fail(e, "CPF7E12"); return 0; }
  if (watched[i]) { fail(e, "CPF8E2B"); return 0; }
  watched[i] = 1;
  add_record(b, 0, 16, 4, 0); add_record(b, 1, 17, i, length ? length : bits / 8); (void) str;
  return 2;
}
static int command_position(char *b, int id, int type, int line, void *e) {
  int s = to_statement(id, line);
  if (!s) { fail(e, "CPF7E24"); return 0; }
  put_type(b, 12, type); put_int_at(b, 16, line); put_int_at(b, 8, 1);
  return s;
}
void QteSubmitDebugCommand(void *rb, int *size, int *id, char *cmd, int *len, char *compiler, void *e) {
  static char c[70000]; char v[64], n2[64]; char *b = rb; int line = 0, skip = 0, n = 0, str = 12 + 12 * 12 * 12, from, to, i, s; NEED_DEBUG(e)
  if (memcmp(compiler, compiler_id(), 20)) { fail(e, "CPF9549"); return; }
  snprintf(c, sizeof(c), "%.*s", *len, cmd);
  put_int_at(b, 4, *size);
  /* A text of 8020 characters is still assigned on a real system, but every command after it fails */
  { static int damaged; if (damaged) { fail(e, "CPF7E2E"); return; } damaged = *len > 8040; }
  if (sscanf(c, "SBREAK %d USER %10s%n", &line, v, &skip) == 2) {
    /* With WHEN, a real system accepts the command, but the job hangs */
    if (c[skip]) { fail(e, "CPF7E15"); return; }
    if (!strcmp(v, "NOBODY")) { fail(e, "CPF0609"); return; }
    if ((s = command_position(b, *id, 2, line, e)) != 0) { sep_statement = s; strcpy(sep_user, v); fprintf(stderr, "CL: %s\n", c); }
    return;
  }
  if (sscanf(c, "BREAK %d WHEN %n", &line, &skip) == 1 && skip) {
    condition_met(c + skip, &i);
    if (!i) { fail(e, "CPF7E12"); return; }
    if ((s = command_position(b, *id, 5, line, e)) != 0) { bp[s] = 1; snprintf(bp_condition[s], sizeof(bp_condition[s]), "%s", c + skip); }
    return;
  }
  if (sscanf(c, "CLEAR WATCH %d", &i) == 1) {
    if (i < 1 || i > 3 || !watched[i]) { fail(e, "CPF7E64"); return; }
    if (getenv("FAKE_CLEAR_ERROR")) { fail(e, "CPF7E64"); return; }
    /* FAKE_LATE_WATCH: the variable changes right before its watch is removed */
    if (getenv("FAKE_LATE_WATCH") && !in_handler) { watch_hit = i; call_stop(4); }
    watched[i] = 0; put_type(b, 12, 18); put_int_at(b, 16, i); put_int_at(b, 8, 1); return;
  }
  /* QUAL alone is remembered. Only the procedure ADD runs in the second thread */
  skip = 0;
  if (sscanf(c, "QUAL %d%n", &line, &skip) == 1 && !c[skip]) {
    if (current_thread == 2 && line < 13) { fail(e, "CPF8E25"); return; }
    qual_line = line; put_type(b, 12, 10); put_int_at(b, 16, line); put_int_at(b, 8, 1); return;
  }
  if (!strncmp(c, "ATTR ", 5) || !strncmp(c, "WATCH ", 6) || (getenv("FAKE_C") && !strncmp(c, "EVAL ", 5))) {
    if (!qual_line) { fail(e, "CPF7E12"); return; }
    n = c[0] == 'A' ? attributes(b, c + 5) : c[0] == 'W' ? add_watch(b, &str, c + 6, qual_line, e) : evaluate_c(b, 0, &str, c + 5, qual_line, e);
    if (!n && !((ec_t *) e)->available) fail(e, "CPF7E12");
    put_int_at(b, 8, n); return;
  }
  /* Local variables are only found after QUAL with a line of their procedure */
  if (sscanf(c, "QUAL %d %n", &line, &skip) != 1 || line < 1 || !skip) { fail(e, "CPF7E12"); return; }
  memmove(c, c + skip, strlen(c + skip) + 1);
  if (current_thread == 2 && line < 13) { fail(e, "CPF8E25"); return; }
  put_type(b, 12, 10); put_int_at(b, 16, line); n = 1;    /* record of QUAL */
  if (getenv("FAKE_C") && !strncmp(c, "EVAL ", 5)) { put_int_at(b, 8, evaluate_c(b, n, &str, c + 5, line, e)); return; }
  if (getenv("FAKE_UTF8") && (i = evaluate_utf8(b, n, &str, c + 5, e)) != 0) { put_int_at(b, 8, i); return; }
  if (getenv("FAKE_NULL_DS") && ((i = evaluate_null(b, n, &str, c + 5, e)) != 0 || ((ec_t *) e)->available)) { put_int_at(b, 8, i); return; }
  if (getenv("FAKE_LONG") && !strncasecmp(c, "EVAL name", 9)) { put_int_at(b, 8, evaluate_long(b, size, n, &str, c + 5, e)); return; }
  if (!strncasecmp(c, "EVAL count = ", 13)) count_value = atoi(c + 13);
  else if (!strncasecmp(c, "EVAL name = ", 12)) {
    if (c[12] != '\'') { fail(e, "CPF7E12"); return; }
    snprintf(name_value, 21, "%s", c + 13); name_value[strcspn(name_value, "'")] = 0;
  }
  if (!strncasecmp(c, "EVAL count", 10)) { sprintf(v, "%d", count_value); n = add_value(b, n, &str, strchr(c, '=') ? c + 5 : "COUNT", v); }
  else if (!strncasecmp(c, "EVAL name", 9)) { sprintf(v, "%-20s", name_value); n = add_value(b, n, &str, strchr(c, '=') ? c + 5 : "NAME", v); }
  else if (!strcasecmp(c, "EVAL ds.a")) n = add_value(b, n, &str, "DS.A", "1");
  else if (!strcasecmp(c, "EVAL ds.sub.b")) n = add_value(b, n, &str, "DS.SUB.B", "x\ty");
  else if (!strcasecmp(c, "EVAL ds") && getenv("FAKE_UTF8")) { n = add_value(b, n, &str, "DS.A", "1"); n = add_bytes(b, n, &str, "DS.SUB.B", "\xFC  ", 3, 0); }
  else if (!strcasecmp(c, "EVAL ds")) { n = add_value(b, n, &str, "DS.A", "1"); n = add_value(b, n, &str, "DS.SUB.B", "x\ty"); }
  else if (!strcasecmp(c, "EVAL extra")) {
    if (line < 13 || (*id == 103 && line < 14)) { fail(e, "CPF7E12"); return; }
    n = add_value(b, n, &str, "EXTRA", current_thread == 2 ? "2" : "1");
  } else if (sscanf(c, "EVAL TAB(%d..%d)", &from, &to) == 2 && from >= 1 && to <= 250) {
    str = 12 + 12 * (1 + 4 * (to - from + 1));
    for (i = from; i <= to; i++) { sprintf(n2, "TAB(%d)", i); sprintf(v, "%d", i * 10); n = add_value(b, n, &str, n2, v); }
  } else if (sscanf(c, "EVAL LINES(%d)", &i) == 1 && i >= 1 && i <= 3) {
    sprintf(n2, "LINES.QTY(%d)", i); n = add_value(b, n, &str, n2, "5"); sprintf(n2, "LINES.ITEM(%d)", i); n = add_value(b, n, &str, n2, "nut");
  } else { fail(e, "CPF7E12"); return; }
  put_int_at(b, 8, n);
}

int main(void) { char *argv[2]; argv[0] = "IDBG"; argv[1] = "IDEBUGGER "; return idbg_main(2, argv); }
