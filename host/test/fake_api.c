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
#include "recio.h"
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
/* FAKE_SQL_SOURCE, with FAKE_SQL: the lines have the same statements as in C. INNER1 is a FOR loop */
static const char *SQL_SOURCE[] = {
  "CREATE PROCEDURE ORDERS ()", "LANGUAGE SQL", "BEGIN", "DECLARE COUNT INTEGER; DECLARE V_NAME VARCHAR(20);", "DECLARE DUP DECIMAL(9, 2);", "SET COUNT = 1;", "SET V_NAME = 'A';", "-- END;",
  "CALL ADD (COUNT);", "SET DUP = 7;", "SET COUNT = 0;", "RETURN;", "INNER1: BEGIN", "DECLARE DUP INTEGER;", "SET COUNT = COUNT + 1;", "END INNER1; END"
};
/*
 * FAKE_OPM: ORDERS is an OPM program (RPG III). It has no module and no procedures, and no API lists its variables. The
 * statement view has the numbers of the machine instructions, and the call stack also has them. LISTING: without a source view.
 * CL: it is written in CL.
 */
static const char *OPM_SOURCE[] = {
  "     E                    TAB       250  5 0", "     ICUST        DS", "     I                                        1  20 NAME", "     C* COMMENT   MOVE OLD       NOTHNG", "     C           *ENTRY    PLIST",
  "     C                     Z-ADD1         COUNT   50", "     C                     MOVEL'ORDERS'  NAME", "     C* A COMMENT", "     C                     CALL 'TAXES'", "     C           NAME      DSPLY", "     C                     MOVE *ON       *INLR", "     C                     RETRN",
  "     C           ADD       BEGSR", "     C/COPY QRPGSRC,CONSTS", "     C                     ADD  EXTRA     COUNT", "     C                     ENDSR"
};
static const char *OPM_CL_SOURCE[] = {
  "PGM", "", "DCL &NAME *CHAR 20", "DCL &COUNT *DEC 5", "", "CHGVAR &COUNT 1", "CHGVAR &NAME 'A'", "/* A COMMENT */", "CALL TAXES", "SNDPGMMSG &NAME", "CHGVAR &COUNT 0", "RETURN",
  "DCL &EXTRA *DEC 5", "", "CHGVAR &COUNT (&COUNT + &EXTRA)", "ENDPGM"
};
static int is_opm(void) { return getenv("FAKE_OPM") != NULL; }
static int is_opm_cl(void) { return is_opm() && !strcmp(getenv("FAKE_OPM"), "CL"); }
/* FAKE_CALLS: the numbers of statements that only call something, for example 14 for the statements 1 and 4 */
static int is_call(int s) { return getenv("FAKE_CALLS") && strchr(getenv("FAKE_CALLS"), '0' + s); }
/*
 * FAKE_SLEEP: after TAXES has ended, its watch notices nothing until the debugger stops there, as in OPM RPG. REUSED: but
 * before that, something else uses the storage of its variable.
 */
static int is_asleep;
/* FAKE_EMBEDDED: SQL in RPG. Line 7 is an SQL statement, with FAKE_SAME_LINE it has two statements */
#define SOURCE_LINE(i) (getenv("FAKE_CONTROL") && (i) == 0 ? getenv("FAKE_CONTROL") : getenv("FAKE_EMBEDDED") && (i) == 6 ? "Exec SQL set :name = 'A';" : is_opm_cl() ? OPM_CL_SOURCE[i] : is_opm() ? OPM_SOURCE[i] : getenv("FAKE_SQL_SOURCE") ? SQL_SOURCE[i] : getenv("FAKE_C") ? C_SOURCE[i] : SOURCE[i])
#define LINES 16
#define PART_LINES 12
#define STATEMENTS 8
#define MAIN_STATEMENTS 6
/*
 * FAKE_SAME_LINE: the statements 2 and 3 are in the same line. PARTS: they are also parts of one statement, see
 * FAKE_PARTS. ALL: all statements of ORDERS are in one line.
 */
static const int STATEMENT_LINES[STATEMENTS + 1] = { 0, 6, 7, 9, 10, 11, 12, 15, 16 };
/*
 * FAKE_WHILE, with FAKE_SQL_SOURCE: line 7 is a WHILE. Statement 5 checks its condition again, in the same line. LABEL:
 * statement 4 is only a jump label, so IBM i reports it for a breakpoint at statement 5.
 */
#define HAS_LABEL (getenv("FAKE_WHILE") && !strcmp(getenv("FAKE_WHILE"), "LABEL"))
#define LINE_OF(s) (getenv("FAKE_WHILE") && (s) == 5 ? STATEMENT_LINES[2] : !getenv("FAKE_SAME_LINE") ? STATEMENT_LINES[s] : !strcmp(getenv("FAKE_SAME_LINE"), "ALL") ? STATEMENT_LINES[(s) > MAIN_STATEMENTS ? (s) : 1] : (s) == 3 ? STATEMENT_LINES[2] : STATEMENT_LINES[s])
/* Statement 3 calls the procedure ADD. With FAKE_RECURSION, ADD calls itself up to this depth. */
#define RECURSION 4
/*
 * FAKE_PARTS: the statements 1 and 2 are the parts of one statement with a condition over two lines. A breakpoint at one
 * of them stops at both, and both stops are reported for the second one. SHORT: the first part is false in every second
 * pass, so the program doesn't come to the second one.
 */
#define IN_LINE_7 (getenv("FAKE_SAME_LINE") && !strcmp(getenv("FAKE_SAME_LINE"), "PARTS"))
#define HAS_PARTS(s) (getenv("FAKE_PARTS") ? (s) <= 2 : IN_LINE_7 && ((s) == 2 || (s) == 3))
#define REPORTED(s) (!HAS_PARTS(s) ? (s) : getenv("FAKE_PARTS") ? 2 : 3)
/* FAKE_SAME_NUMBER: the statements 2 and 3 have the same number */
#define NUMBER_OF(s) ((getenv("FAKE_SAME_NUMBER") && (s) == 2 ? 3 : REPORTED(s)) * 100)

/* FAKE_OPM: the statements of a subroutine come first */
#define INSTRUCTION_OF(s) ((s) > MAIN_STATEMENTS ? (s) * 10 : (s) * 10 + 100)

static char handler[21], session_program[64];
static int  serviced, held, debug_mode, source_debug, active, ended, released, loops;
static char bp_condition[STATEMENTS + 1][200];
static int  bp[STATEMENTS + 1], step_pending, step_depth, stop_requested, late_pause;
static int  pc[RECURSION + 1] = { 0, 1 }, depth = 1;      /* statement per call level */
#define statement (pc[depth])
static int  sep_handler, caught;
/* Service entry points, one for each program. The programs PGM1, PGM2, ... are like ORDERS, but their view IDs are higher */
#define MAX_SEPS 20
static struct { char pgm[20], type[10], user[11]; int ids, line, calls, ticks; } seps[MAX_SEPS];
static int  sep_count;
#define IDS(id) ((id) / 10000 * 10000 + ((id) % 10000 > 200 ? 1 : 0))      /* the same for all views of a program */
#define PLAIN(id) int plain_##id = *id % 10000; id = &plain_##id;
static int  count_value; static char name_value[21] = "M\xC3\xBCller 100%";
static int  in_handler;
/* Watches: 1 = COUNT, 2 = NAME, 3 = EXTRA. The storage of EXTRA is used again after ADD has ended. */
static int  watched[4], watch_hit;
/* FAKE_OPM=CL: from the second call on, a watch that is set at the start of the program notices nothing (seen on 7.5 and 7.6) */
static int  is_deaf;
/*
 * FAKE_LAST: the last statement of ADD changes COUNT. The watch stops after the return, without a statement, and then only
 * notices the next change if the program stops at a breakpoint in ADD that was set since then. FAKE_LAST=MANY: ADD is
 * called 50 times as often, without changes.
 */
static int  is_drowsy, is_fresh;
/* FAKE_ACTIVATION: every call of ORDERS has its global variables at another place, and the old watches notice nothing */
static int  activation, watch_activation[4];
static int  is_in_place(int i) { return watch_activation[i] == activation; }
#define WATCH_NUMBER(i) ((i) + 10 * watch_activation[i])
/* FAKE_JOB_LATIN1: the debugged job has the CCSID 819, this one has 1208 until CHGJOB */
static int  own_ccsid = 1208, new_ccsid;
/* FAKE_STORAGE: every call of ADD has its variables at another place. A watch of EXTRA belongs to the call it was set in. */
static int  add_calls, watched_call;
/* FAKE_INIT_ONLY: EXTRA only gets a value when ADD is called */
/* FAKE_THREADS: a second thread that waits in ADD. It runs one statement of ORDERS while the first one is in ADD. */
static int  stopped_thread = 1, current_thread = 1, thread2_pc = 7, thread2_runs, thread2_steps, qual_line;
static int  is_paused;                     /* the last stop was a pause */
static int  passes;
/*
 * FAKE_MAIN: another name for the main procedure. FAKE_CONTROL: the module has MAIN(...), and this is the first line of its
 * source. Then it has the procedure _QRNI_GLOBAL, and the other procedure has the name of the module.
 */
#define CONTROL_ROWS (getenv("FAKE_CONTROL") ? 1 : 0)
/* FAKE_SQL, together with FAKE_C: the C program of an SQL procedure. Its declarations are at the end of the listing. */
static const char *SQL_LISTING[] = {
  "       typedef struct {", "       long COUNT;", "       short SQLP_I1;", "       struct { short int LEN; char DAT[20]; }", "       V_NAME;", "       short SQLP_I2;",
  "       /***$$$", "       EXEC SQL BEGIN DECLARE SECTION }", "       $$$***/", "       decimal(9,2) DUP;", "       short SQLP_I3;", "         } SQLP_L2_T;",
  "       typedef struct {", "       long DUP;", "       short SQLP_I4;", "       short AT_END;", "         } INNER1_T;",
  "       SQLP_L2_T SQLP_L2;", "       SQLP_L2_T * SQLP_L2_x;", "       INNER1_T INNER1;", "       INNER1_T * INNER1_x;",
  "       /***$$$", "       EXEC SQL DECLARE :SQLP_L2.V_NAME VARIABLE CCSID 1208", "       $$$***/" };
/* FAKE_SQL_CCSID: V_NAME has this text in UTF-8 and the CCSID 1208 */
#define SQL_LINES (getenv("FAKE_SQL") ? (int) (sizeof(SQL_LISTING) / sizeof(SQL_LISTING[0])) - (getenv("FAKE_SQL_CCSID") ? 0 : 3) : 0)
static const char *main_name(void) { return getenv("FAKE_OVERLOAD") ? "Order::add(char)" : getenv("FAKE_MAIN") ? getenv("FAKE_MAIN") : "ORDERS"; }
/* FAKE_OVERLOAD, with FAKE_CPP: the main procedure and ADD have the same name, but other parameters */
static const char *main_stack_name(void) { return getenv("FAKE_OVERLOAD") ? "add__5OrderFc" : main_name(); }
/* FAKE_THREAD_ENDS, with FAKE_THREADS: the second thread has ended at the third stop */
static int stops;
static int thread_count(void) { return getenv("FAKE_THREADS") && !(getenv("FAKE_THREAD_ENDS") && stops > 2) ? 2 : 1; }
/* FAKE_ENTRY: this statement is the start of a procedure. MAIN: the first one. Default: the last one */
static int entry_statement(void) { return !getenv("FAKE_ENTRY") ? 0 : !strcmp(getenv("FAKE_ENTRY"), "MAIN") ? 1 : atoi(getenv("FAKE_ENTRY")) > 1 ? atoi(getenv("FAKE_ENTRY")) : STATEMENTS; }

/*
 * FAKE_TAXES: ORDERS calls the procedure ADD of the service program TAXES. Both programs have the same views and
 * a procedure ADD, but the one of ORDERS is never called. The view IDs of TAXES are 100 higher.
 * With BOTH, ORDERS calls them in turns, and they share the breakpoints.
 */
static int calls_both(void) { return getenv("FAKE_TAXES") && !strcmp(getenv("FAKE_TAXES"), "BOTH"); }
static int in_taxes(int s) { return getenv("FAKE_TAXES") && s > MAIN_STATEMENTS && (!calls_both() || add_calls % 2); }
static int lists_taxes;                    /* it is in the debug configuration */
static int is_program(const char *pgm) { return !memcmp(pgm, "ORDERS    TESTLIB   ", 20) || (!memcmp(pgm, "PGM", 3) && !memcmp(pgm + 10, "TESTLIB   ", 10)) || (getenv("FAKE_TAXES") && !memcmp(pgm, "TAXES     TESTLIB   ", 20)); }
/* Can the job come to this statement in the program of the view? */
static int is_reached(int id, int s) { return !getenv("FAKE_TAXES") || (calls_both() && s > MAIN_STATEMENTS) || in_taxes(s) == (id > 200); }
#define OWN_ID(id) ((id) > 200 ? (id) - 100 : (id))
/* FAKE_OPM: the first statement of TAXES is the start of the program. It comes there once per call, before its first line with code */
static int start_breakpoint, is_starting;
static int is_start_statement(int id, int s) { return is_opm() && id > 200 && s == 1; }

/* FAKE_CPP: the procedure ADD is a function of a class in C++. The call stack has another name for it. */
static const char *add_name(void) { return getenv("FAKE_CONTROL") ? "ORDERS" : getenv("FAKE_CPP") ? "Order::add(int)" : "ADD"; }
static const char *add_stack_name(void) { return getenv("FAKE_CONTROL") ? "ORDERS" : getenv("FAKE_CPP") ? "add__5OrderFi" : "ADD"; }

static void fail(void *e, const char *id) { ec_t *ec = e; ec->available = 16; memcpy(ec->msgid, id, 7); }
static void put_int_at(void *b, int off, int v) { memcpy((char *) b + off, &v, 4); }
static void pad(char *to, const char *from, int n) { int l = (int) strlen(from); memset(to, ' ', n); memcpy(to, from, l > n ? n : l); }

/* FAKE_LATIN1: the CCSID of the job doesn't have all characters */
/* FAKE_JAPANESE: the CCSID of the job has double-byte characters between shift sequences, as 1399 has on a real system */
static struct { iconv_t cd; int to_job, resets; } conversions[64]; static int conversion_count;
iconv_t QtqIconvOpen(QtqCode_T *to, QtqCode_T *from) { const char *job = getenv("FAKE_JAPANESE") ? "ISO-2022-JP" : getenv("FAKE_LATIN1") || own_ccsid == 819 ? "ISO-8859-1" : "UTF-8";
  iconv_t cd = iconv_open(to->CCSID == 1208 ? "UTF-8" : job, from->CCSID == 819 ? "ISO-8859-1" : from->CCSID == 1208 ? "UTF-8" : from->CCSID == 932 ? "SHIFT_JIS" : job);
  int i; for (i = 0; i < conversion_count && conversions[i].cd != cd; i++) ; if (i == conversion_count && i < 63) conversion_count++;
  conversions[i].cd = cd; conversions[i].to_job = to->CCSID != 1208; conversions[i].resets = from->shift_alternative; return cd; }
/* As on a real system: the shift state stays without shift_alternative, and a text for the job ends with its shift-in */
size_t fake_iconv(iconv_t cd, char **in, size_t *in_left, char **out, size_t *out_left) {
  int i; size_t result; for (i = 0; i < conversion_count - 1 && conversions[i].cd != cd; i++) ;
  if (conversions[i].resets) iconv(cd, NULL, NULL, NULL, NULL);
  result = iconv(cd, in, in_left, out, out_left);
  if (conversions[i].to_job) iconv(cd, NULL, NULL, out, out_left);
  return result; }

/* ---- handlers ---- */
static void call_session(const char *why) {
  char reason[10], list[60]; int n = lists_taxes ? 2 : 1; char *argv[4];
  pad(reason, why, 10); pad(list, "ORDERS", 10); pad(list + 10, "TESTLIB", 10); pad(list + 20, "*PGM", 10);
  pad(list + 30, "TAXES", 10); pad(list + 40, "TESTLIB", 10); pad(list + 50, "*SRVPGM", 10);
  argv[0] = "IDBG"; argv[1] = reason; argv[2] = list; argv[3] = (char *) &n;
  idbg_main(4, argv);
}
static void put_thread_at(char *b, int off, int thread) { put_int_at(b, off, 0); put_int_at(b, off + 4, thread); }
static int also_step;                      /* a step ends at this breakpoint */
/* Watches have another format than the other stops, and no number of lines */
static void call_stop(int flag) {
  char pgm[20], type[10], module[10], reason[10], recv[200], msg[544]; int n = 1; char *argv[8];
  pad(pgm, "ORDERS", 10); pad(pgm + 10, "TESTLIB", 10); pad(type, "*PGM", 10); pad(module, "ORDERS", 10);
  if (in_taxes(statement)) { pad(pgm, "TAXES", 10); pad(type, "*SRVPGM", 10); pad(module, "TAXES", 10); }
  if (is_opm()) pad(module, "", 10);
  if (in_taxes(statement)) is_asleep = 0;
  memset(reason, '0', 10); if (flag < 0) reason[1] = reason[2] = '1'; else reason[flag] = '1';
  if (also_step) reason[2] = '1';
  also_step = 0;
  memset(recv, 0, sizeof(recv)); put_int_at(recv, 0, is_starting ? 1 : stopped_thread == 1 ? REPORTED(statement) : thread2_runs ? 4 : thread2_pc); put_thread_at(recv, 4, stopped_thread);
  current_thread = stopped_thread; qual_line = 0;
  /* FAKE_MANY_LINES: a stop with five lines of the statement view. The thread is not where it is otherwise. */
  if (getenv("FAKE_MANY_LINES")) { for (n = 1; n < 25; n++) put_int_at(recv, n * 4, 7777); n = 5; }
  if (watch_hit) {
    if (flag >= 0 && flag != 4) reason[4] = '1';
    memset(recv, 0, sizeof(recv)); n = 0x40404040;
    put_int_at(recv, 0, WATCH_NUMBER(watch_hit)); put_int_at(recv, 4, 12); put_int_at(recv, 8, 40);
    put_int_at(recv, 20, 140); put_int_at(recv, 24, 1); recv[28] = '1'; put_thread_at(recv, 32, stopped_thread); put_int_at(recv, 140, getenv("FAKE_LAST") && watch_hit == 1 && flag == 4 ? 0 : statement);
    if (getenv("FAKE_LAST")) { is_drowsy = 1; is_fresh = 0; }
    watch_hit = 0;
  }
  if (flag == 6) memset(recv, 0, sizeof(recv));
  memset(msg, 0, 544); put_int_at(msg, 0, 4); memcpy(msg + 4, "MCH1211", 7); pad(msg + 11, "QCPFMSG", 10); pad(msg + 21, "*LIBL", 10); memcpy(msg + 32, "DATA", 4);
  argv[0] = "IDBG"; argv[1] = pgm; argv[2] = type; argv[3] = module; argv[4] = reason; argv[5] = recv; argv[6] = (char *) &n; argv[7] = msg;
  is_paused = flag == 6;
  stops++; in_handler = 1; idbg_main(8, argv); in_handler = 0;
  stopped_thread = 1;
}
/*
 * The simulated debugger compares COUNT and its indicator in SQL with a number, joined with the operators of
 * the language. Only C has parentheses here.
 */
static const char *condition_text; static int condition_valid;
static int is_word(const char *word) { while (*condition_text == ' ') condition_text++; if (strncasecmp(condition_text, word, strlen(word))) return 0; condition_text += strlen(word); return 1; }
static int any_condition(void);
static int one_condition(void) {
  int is_c = getenv("FAKE_C") != NULL, number, n = 0, left, result; char name[20], op[3];
  if (is_c && is_word("(")) { result = any_condition(); if (!is_word(")")) condition_valid = 0; return result; }
  /* In C, everything that is not 0 is true, and a variable can be behind a pointer */
  if (is_c && is_word("count & 1")) return count_value & 1;
  /* A null pointer is 0, and a character is a number */
  if (is_c && (is_word("nothing == 0") || is_word("letter == 193"))) return 1;
  if (is_c && is_word("nothing != 0")) return 0;
  /* As on a real system: for < and >, the address of a text is compared, and a decimal without its decimals. See evaluate_decimal */
  if (is_c && is_word("name > ")) { condition_text += strcspn(condition_text, "&|"); return 1; }
  if (is_c && getenv("FAKE_DECIMAL") && sscanf(condition_text, " price %1[<>] %d%n", op, &number, &n) == 2) { condition_text += n; return *op == '<' ? -12 < number : -12 > number; }
  if (is_c && is_word("p->")) ;
  if (sscanf(condition_text, " %19[A-Z_a-z0-9.] %2[=<>!] %d%n", name, op, &number, &n) != 3) { condition_valid = 0; return 0; }
  condition_text += n;
  if (!strcasecmp(name, getenv("FAKE_SQL") ? "SQLP_L2.COUNT" : "count")) left = count_value;
  else if (getenv("FAKE_SQL") && !strcmp(name, "SQLP_L2.SQLP_I1")) left = getenv("FAKE_SQL_NULL") ? -1 : 0;
  else { condition_valid = 0; return 0; }
  if (!strcmp(op, is_c ? "==" : "=")) return left == number;
  if (!strcmp(op, is_c ? "!=" : "<>")) return left != number;
  if (!strcmp(op, ">=")) return left >= number;
  if (!strcmp(op, ">")) return left > number;
  if (!strcmp(op, "<") && getenv("FAKE_SQL")) return left < number;
  condition_valid = 0; return 0;
}
static int all_conditions(void) { int result = one_condition(); while (condition_valid && is_word(getenv("FAKE_C") ? "&&" : "and ")) result = one_condition() && result; return result; }
static int any_condition(void) { int result = all_conditions(); while (condition_valid && is_word(getenv("FAKE_C") ? "||" : "or ")) result = all_conditions() || result; return result; }
static int condition_met(const char *text, int *is_valid) {
  int result; condition_text = text; condition_valid = 1; result = any_condition();
  while (*condition_text == ' ') condition_text++;
  *is_valid = condition_valid && !*condition_text;
  return *is_valid && result;
}

/* Two jobs come to each service entry point, the second one half a second later */
static void call_service_entry(int i) {
  char pgm[20], type[10], module[10], stop[20], job[31]; char *argv[6];
  memcpy(pgm, seps[i].pgm, 20); memcpy(type, seps[i].type, 10); pad(module, is_opm() ? "" : seps[i].ids % 10 ? "TAXES" : "ORDERS", 10);
  memset(stop, 0, 20); put_int_at(stop, 8, 16); put_int_at(stop, 12, 1); put_int_at(stop, 16, seps[i].line);
  pad(job, seps[i].user, 10); pad(job + 10, ++seps[i].calls == 1 ? "CALL1" : "CALL2", 10); pad(job + 20, "123456", 10);
  argv[0] = "IDBG"; argv[1] = pgm; argv[2] = type; argv[3] = module; argv[4] = stop; argv[5] = job;
  in_handler = 1; idbg_main(6, argv); in_handler = 0;
  fprintf(stderr, "CL: job %d runs on\n", seps[i].calls);
}

/*
 * FAKE_STOP_IN: name of an API. The job only runs while this one is called, and comes to a breakpoint there. So the
 * stop handler runs inside of the API, and the command is not answered before the job goes on. Later, it runs as usual.
 * DSPPGMREF is a command. Write: after a line was written. Answer: before that. malloc3, write2: only in the third or second call of this function since there is a breakpoint.
 */
static int runs_in_api, has_stopped_in_api;
static int is_job_waiting(void) { return active && getenv("FAKE_STOP_IN") && !runs_in_api && !has_stopped_in_api; }
static void tick(void);
static void stop_in(const char *api) {
  int i, before = stops, has_breakpoint = 0;
  for (i = 1; i <= STATEMENTS; i++) has_breakpoint |= bp[i];
  const char *wanted = getenv("FAKE_STOP_IN"); static int calls;
  if (!wanted || strncmp(wanted, api, strlen(api)) || in_handler || has_stopped_in_api || !has_breakpoint) return;
  if (++calls < atoi(wanted + strlen(api))) return;
  runs_in_api = 1; for (i = 0; i < 60 && stops == before; i++) tick(); runs_in_api = 0;
  has_stopped_in_api = stops != before;
}

void *fake_malloc(size_t size) { void *memory = malloc(size); stop_in("malloc"); return memory; }

/* ---- the debugged job: runs one statement whenever the host waits for input ---- */
static void tick(void) {
  int valid = 1, before_count = count_value; char before_name[21];
  strcpy(before_name, name_value);
  if (sep_handler && !getenv("FAKE_NO_CALLS") && !in_handler) {
    int i; for (i = 0; i < sep_count; i++) if (seps[i].line && seps[i].calls < 2 && seps[i].ticks++ % 150 == 0) { call_service_entry(i); return; }
  }
  if (!serviced || ended || in_handler || is_job_waiting()) return;
  if (released && !active) {
    active = 1;
    if (!getenv("FAKE_NO_RLSJOB")) { in_handler = 1; call_session("*RLSJOB"); in_handler = 0; }
    return;
  }
  if (!active) return;
  if (late_pause > 0 && !--late_pause) stop_requested = 1;
  /* FAKE_SYSTEM_CALL: a pause stops in a system program that the procedure ADD has called */
  if (stop_requested && (!getenv("FAKE_SYSTEM_CALL") || depth > 1)) { stop_requested = 0; call_stop(6); if (ended) return; }
  if (is_starting) {
    if (source_debug && start_breakpoint) call_stop(1);
    is_starting = 0;
    if (ended) return;
  }
  if (source_debug) {
    int at = HAS_LABEL && statement == 4 && !bp[4] ? 5 : HAS_LABEL && statement == 5 && !bp[4] ? 0 : statement;
    int is_break = bp[at] && (!bp_condition[at][0] || condition_met(bp_condition[at], &valid));
    if (caught) { caught = 0; call_stop(-1); }
    else if (thread2_steps) { thread2_steps = 0; thread2_pc = 8; stopped_thread = 2; call_stop(2); }
    else if (step_pending && (step_pending == 2 || depth <= step_depth)) { step_pending = 0; also_step = is_break; call_stop(is_break ? 1 : 2); }
    else if (is_break) call_stop(1);
    else if (bp[statement] && !valid) call_stop(3);
    else if (watch_hit) call_stop(4);
    if (ended) return;
    /* The second thread passes statement 4 while the first one is in ADD */
    if (getenv("FAKE_THREADS") && depth > 1 && bp[4] && !thread2_runs) { thread2_runs = 1; stopped_thread = 2; call_stop(1); }
    thread2_runs = depth > 1;
    if (ended) return;
  }
  switch (statement) {
    case 1: if (!getenv("FAKE_LAST")) count_value = 1; if (HAS_PARTS(1) && !strcmp(getenv("FAKE_PARTS"), "SHORT") && passes++ % 2) statement = 2; break;
    case 2: strcpy(name_value, "A"); break;
    case 3: pc[++depth] = 7; add_calls++; is_starting = is_opm() && in_taxes(7); if (getenv("FAKE_INIT_ONLY") && watched[3]) watch_hit = 3; return;
    case 4: if (watched[1] && is_asleep && !strcmp(getenv("FAKE_SLEEP"), "REUSED")) watch_hit = 1;
      if (watched[3] && !is_deaf && !getenv("FAKE_INIT_ONLY") && !getenv("FAKE_STORAGE")) watch_hit = 3; if (strcmp(name_value, "BOOM") == 0 && source_debug) { call_stop(0); strcpy(name_value, "A"); } break;
    case 7:
      if (getenv("FAKE_LAST")) {
        static int calls, last;
        int is_quiet = !strcmp(getenv("FAKE_LAST"), "MANY") && ++calls % 5000;
        if (!is_quiet) { count_value = ++last * 100; if (watched[1] && (!is_drowsy || is_fresh)) watch_hit = 1; }
        if (!is_quiet) { depth--; statement = 4; }
        return;
      }
      count_value++; if (watched[3] && !is_deaf && !getenv("FAKE_INIT_ONLY") && (!getenv("FAKE_STORAGE") || watched_call == add_calls)) watch_hit = 3; if (getenv("FAKE_RECURSION") && depth < RECURSION) { pc[++depth] = 7; return; } break;
    case 8: is_asleep = getenv("FAKE_SLEEP") != NULL; depth--; break;
    default: break;
  }
  if (watched[1] && count_value != before_count && !is_asleep && is_in_place(1)) watch_hit = 1;
  if (watched[2] && strcmp(before_name, name_value)) watch_hit = 2;
  if (++statement > MAIN_STATEMENTS && depth == 1) { statement = 1; if (getenv("FAKE_ACTIVATION")) activation++; if (!loops) { active = 0; ended = 1; } }
}
/* FAKE_FAST: the job runs many statements in this time */
int fake_select(int n, fd_set *r, fd_set *w, fd_set *e, struct timeval *t) {
  int ready;
  /* Worst case of a real system: a handler runs after select() has reported input, and reads it */
  int late = getenv("FAKE_LATE_HANDLER") != NULL;
  if (!late) { int i, count = getenv("FAKE_FAST") || (getenv("FAKE_LAST") && !strcmp(getenv("FAKE_LAST"), "MANY")) ? 200 : 1; for (i = 0; i < count; i++) tick(); }
  /* Tells the test that the program waits for input again after a stop */
  if (late && !in_handler) { static int known; if (known != stops) { known = stops; if (write(1, "E\tWAITING\n", 10) < 0) return -1; } }
  t->tv_sec = 0; t->tv_usec = 3000;
  ready = select(n, r, w, e, t);
  if (late && ready > 0 && !in_handler) { int i, before = stops; for (i = 0; i < 50 && stops == before; i++) tick(); }
  return ready;
}

/* FAKE_WRITE: every second line is written in two parts. A handler runs between them and after every line. */
ssize_t fake_write(int fd, const void *b, size_t n) {
  static int calls; int part; ssize_t done;
  if (!getenv("FAKE_WRITE") || in_handler) { ssize_t written; stop_in("answer"); written = write(fd, b, n); stop_in("write"); return written; }
  part = calls++ % 3 == 1 && n > 1;
  done = write(fd, b, part ? n / 2 : n);
  if (!part) { int i, before = stops; for (i = 0; i < 20 && stops == before; i++) tick(); }
  return done;
}

/* ---- record I/O: the output file of DSPPGMREF, and the members of source files ---- */
/*
 * FAKE_CALLED: ORDERS calls the program TAXES, which is no service program then. With DEEP, it calls STEP, and that one
 * calls TAXES. All of them use the file ORDERF. FAKE_MEMBER: the library that has the copybook QRPGSRC(CONSTS)
 */
static const char *taxes_type(void) { return getenv("FAKE_CALLED") ? "*PGM      " : "*SRVPGM   "; }
struct fake_records { char records[12][200]; int count, next; };
static struct fake_records files[2];
static void reference(struct fake_records *f, const char *program, const char *name, const char *lib, const char *type, const char *format) {
  char *r = f->records[f->count++]; memset(r, ' ', 200);
  pad(r, "TESTLIB", 10); pad(r + 10, program, 10); pad(r + 88, name, 11); pad(r + 99, lib, 11); pad(r + 126, format, 10); pad(r + 155, type, 10);
}
static int list_references(const char *c) {
  char lib[11], pgm[11], type[11]; const char *called = getenv("FAKE_CALLED"); struct fake_records *f; int file;
  if (sscanf(c, "DSPPGMREF PGM(%10[^/]/%10[^)]) OUTPUT(*OUTFILE) OBJTYPE(%10[^)]) OUTFILE(QTEMP/IDBGREF%d)", lib, pgm, type, &file) != 4 || file > 2) return 0;
  if (strcmp(lib, "TESTLIB")) return 0;
  f = &files[file - 1]; f->count = f->next = 0;
  if (!strcmp(pgm, "ORDERS")) {
    reference(f, pgm, "&PROGRAM", "*LIBL", "*PGM", ""); reference(f, pgm, "*VARIABLE", "", "*PGM", ""); reference(f, pgm, "QRNXIE", "QSYS", "*SRVPGM", "");
    reference(f, pgm, "GONE", "*LIBL", "*PGM", ""); reference(f, pgm, "ORDERS", "TESTLIB", "*PGM", "");
    reference(f, pgm, "ORDERF", "*LIBL", "*FILE", "ORDERR"); reference(f, pgm, "PRINTF", "TESTLIB", "*FILE", "");
    if (called) reference(f, pgm, !strcmp(called, "DEEP") ? "STEP" : "TAXES", !strcmp(called, "DEEP") ? "TESTLIB" : "*LIBL", "*PGM", "");
  } else if (!strcmp(pgm, "STEP") && called) reference(f, pgm, "TAXES", "TESTLIB", "*PGM", "");
  return 1;
}
_RFILE *_Ropen(const char *name, const char *mode, ...) {
  int file; static struct fake_records member; char text[60];
  if (strcmp(mode, "rr")) return NULL;
  if (sscanf(name, "QTEMP/IDBGREF%d", &file) == 1 && file <= 2) { files[file - 1].next = 0; return &files[file - 1]; }
  if (!getenv("FAKE_MEMBER")) return NULL;
  snprintf(text, sizeof(text), "%s/QRPGSRC(CONSTS)", getenv("FAKE_MEMBER")); if (strcmp(name, text)) return NULL;
  member.count = 2; member.next = 0;
  pad(member.records[0], "000100261227     C                     MOVEL'A1010'   ZIP     5", 200); pad(member.records[1], "000200261227", 200);
  return &member;
}
_RIOFB_T *_Rreadn(_RFILE *f, void *b, size_t size, int options) {
  static _RIOFB_T result; (void) options; result.num_bytes = -1;
  if (f->next < f->count) { result.num_bytes = (int) (size < 200 ? size : 200); memcpy(b, f->records[f->next++], result.num_bytes); }
  return &result;
}
int _Rclose(_RFILE *f) { (void) f; return 0; }

/* ---- program APIs ---- */
/* As on a real system: the reason is in a diagnostic message before the one that QCAPCMD returns. The ID and the data.
 * FAKE_NO_AUTHORITY: this command can't be used, for example STRSRVJOB */
static char diagnostic[60];
void QMHRCVPM(void *b, int *size, char *fmt, char *entry, int *counter, char *type, char *key, int *wait, char *action, void *e) {
  int n = (int) strlen(diagnostic); (void) size;
  if (memcmp(fmt, "RCVM0100", 8) || memcmp(entry, "*         ", 10) || *counter || memcmp(type, "*DIAG     ", 10) || memcmp(key, "    ", 4) || *wait || memcmp(action, "*SAME     ", 10)) { fail(e, "CPF2401"); return; }
  put_int_at(b, 4, n ? 48 + n - 7 : 8); if (!n) return;
  memcpy((char *) b + 12, diagnostic, 7); put_int_at(b, 40, n - 7); memcpy((char *) b + 48, diagnostic + 7, n - 7);
}
void QCAPCMD(char *cmd, int *len, void *cb, int *cblen, char *fmt, char *changed, int *size, int *used, void *e) {
  char c[5000]; (void) cblen; (void) changed; (void) size; (void) used;
  snprintf(c, sizeof(c), "%.*s", *len, cmd);
  fprintf(stderr, "CL: %s\n", c);
  if (memcmp(fmt, "CPOP0100", 8) != 0 || memcmp((char *) cb + 4, "000", 3) != 0) { fail(e, "CPF3CF1"); return; }
  diagnostic[0] = 0;
  if (getenv("FAKE_NO_AUTHORITY") && !strncmp(c, getenv("FAKE_NO_AUTHORITY"), strlen(getenv("FAKE_NO_AUTHORITY")))) { strcpy(diagnostic, "CPD0032"); fail(e, "CPF0001"); return; }
  if (!strncmp(c, "STRSRVJOB", 9)) { if (strstr(c, "/WRONG)")) { fail(e, "CPF3520"); return; } serviced = 1; loops = strstr(c, "/LOOP)") != NULL;
    /* A job that was caught at a service entry point stops there again, with or without a breakpoint */
    if (strstr(c, "/CALL")) { loops = caught = 1; pc[depth = 2] = 7; count_value = strstr(c, "/CALL2)") ? 5 : 0;
      if (getenv("FAKE_ERROR")) { strcpy(name_value, "BOOM"); pc[1] = 3; } }      /* the program fails after the first stop */
    active = loops; }
  else if (!strncmp(c, "STRDBG", 6)) {
    if (!strstr(c, "TESTLIB/ORDERS") && !strstr(c, "PGM(*NONE)") && !strstr(c, "TESTLIB/PGM") && !strstr(c, "SRVPGM(TESTLIB/")) { strcpy(diagnostic, "CPF1912NOPE      TESTLIB   "); fail(e, "CPF1999"); return; }
    if (!strstr(c, "SRCDBGPGM(IDEBUGGER/IDBG)")) { fail(e, "CPF9811"); return; }
    /* FAKE_REFUSED: no authority to the programs of the library OTHERLIB, or a message without a name */
    { const char *other = strstr(c, "OTHERLIB/"); int is_named = getenv("FAKE_REFUSED") == NULL || strcmp(getenv("FAKE_REFUSED"), "unnamed") != 0;
      if (other != NULL) { snprintf(diagnostic, sizeof(diagnostic), is_named ? "CPF1910%-10.*sOTHERLIB  " : "CPD0045", (int) strcspn(other + 9, " )"), other + 9); fail(e, "CPF1999"); return; } }
    lists_taxes = strstr(c, "SRVPGM(TESTLIB/TAXES)") != NULL;
    debug_mode = 1; snprintf(session_program, sizeof(session_program), "IDBG"); held = serviced && !active; call_session("*START");
  }
  else if (sscanf(c, "CHGJOB CCSID(%d)", &new_ccsid) == 1) { if (getenv("FAKE_CCSID_ERROR") || new_ccsid == 1200) { fail(e, new_ccsid == 1200 ? "CPF1854" : "CPF1846"); return; } own_ccsid = new_ccsid; if (own_ccsid == 819) strcpy(name_value, "M\xFCller 100%"); }
  else if (!strncmp(c, "RLSJOB", 6)) released = 1;
  else if (!strncmp(c, "ENDDBG", 6)) { if (!debug_mode) fail(e, "CPF9541"); else { call_session("*STOP"); debug_mode = 0; } }
  else if (!strncmp(c, "ENDSRVJOB", 9)) { if (!serviced) fail(e, "CPF3911"); serviced = 0; }
  else if (!strncmp(c, "ENDJOB", 6)) { ended = 1; active = 0; }
  else if (!strncmp(c, "DSPPGMREF ", 10)) { stop_in("DSPPGMREF"); if (!list_references(c)) fail(e, "CPF3033"); }
  else fail(e, "CPD0030");
}
void QMHRTVM(void *b, int *size, char *fmt, char *id, char *file, char *data, int *dlen, char *r, char *c, void *e) {
  char t[200]; (void) fmt; (void) file; (void) r; (void) c; (void) e;
  snprintf(t, sizeof(t), "Text of message %.7s", id);
  if (!memcmp(id, "CPF1912", 7) && *dlen == 20) snprintf(t, sizeof(t), "Program %.4s in library %.7s cannot be accessed.", data, data + 10);
  put_int_at(b, 8, (int) strlen(t));
  if (*size > 24 + (int) strlen(t)) memcpy((char *) b + 24, t, strlen(t));
}
void QUSRJOBI(void *b, int *size, char *fmt, char *job, char *internal, void *e) {
  (void) size; (void) fmt; (void) internal; (void) e;
  if (job[0] != '*' && memcmp(job + 20, "123456", 6) != 0) { fail(e, "CPF3C53"); return; }
  if (!memcmp(fmt, "JOBI0700", 8)) {
    put_int_at(b, 64, 1); put_int_at(b, 76, 2); pad((char *) b + 80, "QSYS", 11); pad((char *) b + 91, "OTHERLIB", 11); pad((char *) b + 102, "TESTLIB", 11);
    return;
  }
  if (!memcmp(fmt, "JOBI0400", 8)) { put_int_at(b, 300, 65535); put_int_at(b, 372, job[0] == '*' ? own_ccsid : getenv("FAKE_JOB_LATIN1") ? 819 : 1208); return; }
  /* FAKE_MSGW: the job waits for the answer to a message, from this check on */
  if (!memcmp(fmt, "JOBI0200", 8)) { static int checks; pad((char *) b + 107, getenv("FAKE_MSGW") && ++checks >= atoi(getenv("FAKE_MSGW")) ? "MSGW" : "RUN", 4); return; }
  pad((char *) b + 50, ended ? "*OUTQ" : active ? "*ACTIVE" : "*JOBQ", 10);
}

/*
 * FAKE_BOUND, with FAKE_TAXES: ORDERS is bound to TAXES in *LIBL, and to a service program of the system. TAXES
 * is bound to itself in TESTLIB and to one that has no debug data.
 */
static char user_space[1024], field_space[1024];
void QUSCRTUS(char *name, char *attribute, int *size, char *value, char *authority, char *text, char *replace, void *e) {
  (void) attribute; (void) size; (void) value; (void) authority; (void) text;
  if ((memcmp(name, "IDBGBOUND QTEMP     ", 20) && memcmp(name, "IDBGFIELDSQTEMP     ", 20)) || memcmp(replace, "*YES      ", 10)) fail(e, "CPF9870");
}
void QUSPTRUS(char *name, char **pointer, void *e) { (void) e; *pointer = memcmp(name, "IDBGFIELDS", 10) ? user_space : field_space; }
void QUSROBJD(void *b, int *size, char *fmt, char *object, char *type, void *e) {
  (void) b; (void) size; (void) fmt;
  if (!memcmp(object, "ORDERF    TESTLIB   ", 20) && !memcmp(type, "*FILE     ", 10)) return;
  if ((memcmp(object, "TAXES     TESTLIB   ", 20) || memcmp(type, taxes_type(), 10)) && memcmp(object, "QRNXIE    QSYS      ", 20)) fail(e, "CPF9801");
}
void QUSLFLD(char *space, char *fmt, char *file, char *format, char *override, void *e) {
  static const char *FIELDS[] = { "NAME", "CITY", "NOTUSED" }; int i;
  if (memcmp(space, "IDBGFIELDSQTEMP     ", 20) || memcmp(fmt, "FLDL0100", 8) || *override != '0' || memcmp(file, "ORDERF    TESTLIB   ", 20) || memcmp(format, "ORDERR    ", 10)) { fail(e, "CPF3C21"); return; }
  space = field_space; put_int_at(space, 124, 200); put_int_at(space, 132, 3); put_int_at(space, 136, 100);
  for (i = 0; i < 3; i++) pad(space + 200 + i * 100, FIELDS[i], 10);
}
static void bound_entry(const char *name, const char *lib) {
  int n; char *p; memcpy(&n, user_space + 132, 4); p = user_space + 200 + n * 56;
  pad(p + 20, name, 10); pad(p + 30, lib, 10); if (lib[0] == '*') memset(p + 30, 0, 10); put_int_at(user_space, 132, n + 1);
}
void QBNLPGMI(char *space, char *fmt, char *pgm, void *e) {
  (void) space; fprintf(stderr, "LIST: %.20s\n", pgm);
  if (memcmp(fmt, "PGML0200", 8) || memcmp(pgm, "ORDERS    TESTLIB   ", 20)) { fail(e, "CPF3C21"); return; }
  put_int_at(user_space, 124, 200); put_int_at(user_space, 132, 0); put_int_at(user_space, 136, 56);
  bound_entry("QRNXIE", "QSYS"); if (getenv("FAKE_BOUND")) { bound_entry("QRNXIE", "*LIBL"); bound_entry("GONE", "*LIBL"); bound_entry("TAXES", "*LIBL"); }
}
/* FAKE_ENTRY_MODULE: the main procedure is in another module, which has no debug data. NONE: no authority to the program */
void QCLRPGMI(char *info, int *size, char *fmt, char *pgm, void *e) {
  const char *module = getenv("FAKE_ENTRY_MODULE"); fprintf(stderr, "PROGRAM: %.20s\n", pgm);
  if (memcmp(fmt, "PGMI0100", 8) || *size < 536 || !is_program(pgm) || (module && !strcmp(module, "NONE"))) { fail(e, "CPF9802"); return; }
  memset(info, 0, 536); put_int_at(info, 0, 536); put_int_at(info, 4, 536); pad(info + 348, module ? module : "ORDERS", 10);
}
void QBNLSPGM(char *space, char *fmt, char *pgm, void *e) {
  (void) space; fprintf(stderr, "LIST: %.20s\n", pgm);
  if (memcmp(fmt, "SPGL0200", 8) || memcmp(pgm, "TAXES     TESTLIB   ", 20)) { fail(e, "CPF3C21"); return; }
  put_int_at(user_space, 132, 0); bound_entry("TAXES", "TESTLIB"); bound_entry("NODATA", "TESTLIB");
}

/* ---- debugger APIs ---- */
/*
 * FAKE_UNAVAILABLE: every third call of an API fails, because another session with the same program starts or ends.
 * With ALWAYS, all calls of QteAddBreakpoint fail. With PAUSE, only the first two of QteStopDebuggedJob.
 */
static int is_unavailable(void *e, const char *api) {
  static int calls; const char *kind = getenv("FAKE_UNAVAILABLE");
  if (kind && !strcmp(kind, "PAUSE")) { if (strcmp(api, "QteStopDebuggedJob") || ++calls > 2) return 0; }
  else if (!kind || (strcmp(kind, "ALWAYS") ? ++calls % 3 != 0 : strcmp(api, "QteAddBreakpoint") != 0)) return 0;
  fail(e, "CPF8E2F"); return 1;
}
#define NEED_DEBUG(e) if (is_unavailable(e, __func__)) return; if (!source_debug) { fail(e, "CPF9541"); return; } if (held && !active && !ended) { fail(e, "CPF1938"); return; }
void QteStartSourceDebug(char *pgm, void *e) {
  if (is_unavailable(e, __func__)) return;
  if (!debug_mode) { fail(e, "CPF9541"); return; }
  if (held && !active) { fail(e, "CPF1938"); return; }
  if (memcmp(pgm, "IDBG      IDEBUGGER ", 20) != 0) { fail(e, "CPF9811"); return; }
  memcpy(handler, pgm, 20); source_debug = 1;
}
void QteEndSourceDebug(void *e) { if (is_unavailable(e, __func__)) return; source_debug = 0; }
/* FAKE_LOST_PAUSE: as on a real system if the job always comes to breakpoints. With LATE, it comes later */
void QteStopDebuggedJob(void *e) { const char *lost = getenv("FAKE_LOST_PAUSE"); if (is_unavailable(e, __func__)) return; if (!lost) stop_requested = 1; else if (!strcmp(lost, "LATE")) late_pause = 100;
  else if (!in_handler) { int i, before = stops; for (i = 0; i < 20 && stops == before; i++) tick(); } }

/* As on a real system: 4 binary bytes, the first one is zero */
static const char RPG_COMPILER[20] = { 0x00, 0x17, 0x00, 0x02 }, C_COMPILER[20] = { 0x00, 0x05 }, CPP_COMPILER[20] = { 0x00, 0x05, 0x00, 0x01 };
/* FAKE_C: the program is written in C */
static const char OPM_COMPILER[20] = { 0x00, 0x17, 0x00, 0x01 };
static const char OPM_CL_COMPILER[20] = { 0x00, 0x06, 0x00, 0x01 };
static const char *compiler_id(void) { return is_opm_cl() ? OPM_CL_COMPILER : is_opm() ? OPM_COMPILER : getenv("FAKE_CPP") ? CPP_COMPILER : getenv("FAKE_C") ? C_COMPILER : RPG_COMPILER; }
static void view_entry(char *b, int i, const char *module, const char *type, const char *desc, int no) {
  char *p = b + 12 + i * 124;
  if (is_opm()) { module = "          "; desc = type; }
  if (!memcmp(module, "PGM", 3)) module = "ORDERS    ";
  memcpy(p, module, 10); pad(p + 10, type, 10); memcpy(p + 20, compiler_id(), 20); pad(p + 40, "*MAIN", 10);
  pad(p + 50, "1261224120000", 13); pad(p + 63, desc, 50); memset(p + 113, 0, 3); put_int_at(p, 116, no); put_int_at(p, 120, 3);
}
/*
 * FAKE_HEADER: the procedure ADD is in the copybook. The first source view doesn't have its lines, but it returns the
 * position 1 for all of its statements, as C on a real system. The second one is the include view. With LISTING, there
 * is none, and the listing has the position 2 for all of them. With SOURCE, there is only the first source view, and all
 * statements are in the copybook, also those of ORDERS. In C, line 3 of the first source view maps to the first
 * statement of ADD, as the line of a function above its first statement.
 */
static int has_header(void) { return getenv("FAKE_HEADER") != NULL; }
static int is_header_listing(void) { return has_header() && !strcmp(getenv("FAKE_HEADER"), "LISTING"); }
static int is_source_only(void) { return has_header() && !strcmp(getenv("FAKE_HEADER"), "SOURCE"); }
/* Line of the source for a line in QUAL */
static int scope_line(int id, int line) { return id == 101 ? (line < 1 || line > STATEMENTS ? 0 : LINE_OF(line)) : is_header_listing() && id == 103 && line == 2 ? LINE_OF(7) + 1 : line; }
/* FAKE_VIEWS: one more source view. PART: the second statement is only in this one */
#define VIEWS (is_source_only() || (is_opm() && !strcmp(getenv("FAKE_OPM"), "LISTING")) ? 2 : getenv("FAKE_VIEWS") || (has_header() && !is_header_listing()) ? 4 : 3)
void QteRetrieveModuleViews(void *b, int *size, char *fmt, char *pgm, char *type, char *module, char *lib, void *e) {
  (void) module; NEED_DEBUG(e)
  if (memcmp(type, memcmp(pgm, "TAXES", 5) ? "*PGM      " : taxes_type(), 10)) { fail(e, "CPF9549"); return; }
  if (memcmp(fmt, "VEWL0100", 8) != 0 || !is_program(pgm)) { fail(e, "CPF9549"); return; }
  put_int_at(b, 4, 12 + VIEWS * 124); pad(lib, "TESTLIB", 10);
  if (*size < 12 + VIEWS * 124) return;
  put_int_at(b, 0, *size); put_int_at(b, 8, VIEWS);
  view_entry(b, 0, pgm, "*STATEMENT", "Statement view", 1);
  /* FAKE_UNLISTED: IBM i doesn't list the statement view */
  if (getenv("FAKE_UNLISTED")) view_entry(b, 0, pgm, "*TEXT", getenv("FAKE_SQL") ? "SQL Object Processor Root View" : "Root source view", 4);
  if (has_header()) {
    view_entry(b, 1, pgm, "*TEXT", getenv("FAKE_SQL") ? "SQL Object Processor Root View" : "Root source view", 4); if (VIEWS > 2) view_entry(b, 2, pgm, "*LISTING", "LISTING VIEW", 3);
    if (VIEWS > 3) view_entry(b, 3, pgm, "*TEXT", "Include view", 2);
    return;
  }
  if (VIEWS == 2) { view_entry(b, 1, pgm, "*LISTING", "LISTING VIEW", 3); return; }
  /* FAKE_LISTING_FIRST: as RPG on a real system */
  view_entry(b, getenv("FAKE_LISTING_FIRST") ? 2 : 1, pgm, "*TEXT", getenv("FAKE_SQL") ? "SQL Object Processor Root View" : getenv("FAKE_EMBEDDED") ? "SQL Root Source View" : "SOURCE FILE", 2);
  view_entry(b, getenv("FAKE_LISTING_FIRST") ? 1 : 2, pgm, "*LISTING", "LISTING VIEW", 3);
  if (VIEWS > 3) view_entry(b, 3, pgm, "*TEXT", "MAIN/PART", 4);
}
/* View IDs: 101 statement, 102 text, 103 listing (one line more at the top), 104 text without the procedure ADD */
static char registered_pgm[20], registered_type[10];
static int registered, is_statement_first;   /* the statement view was the first one that was registered */
void QteRegisterDebugView(int *id, int *lines, char *lib, char *ts, char *pgm, char *type, char *module, int *no, void *e) {
  (void) ts; (void) type; (void) module; NEED_DEBUG(e)
  if (!is_program(pgm)) { fail(e, "CPF9549"); return; }
  stop_in(__func__);
  *id = *no == -1 ? 101 : 100 + *no; *lines = *id == 101 ? STATEMENTS + CONTROL_ROWS : *id == 102 ? LINES : *id == 104 ? PART_LINES : LINES + 1 + SQL_LINES; pad(lib, "TESTLIB", 10);
  if (!registered++) is_statement_first = *no == -1;
  if (!memcmp(pgm, "TAXES", 5)) *id += 100;
  if (!memcmp(pgm, "PGM", 3)) *id += atoi(pgm + 3) * 10000;
  memcpy(registered_pgm, pgm, 20); memcpy(registered_type, type, 10);
}
static int to_statement(int id, int line) { int s; id = OWN_ID(id); if (id == 101) return line >= 1 && line <= STATEMENTS ? line : 0; if (has_header() && id == 104 && line == 1) return 1; if (is_source_only() && id == 104) return 0; if (has_header() && getenv("FAKE_C") && id == 104 && line == 3) return 7; if (is_header_listing() && id == 103 && line == 2) return 7; if (id == 103) line--; for (s = 1; s <= STATEMENTS; s++) if (LINE_OF(s) == line) return s; return 0; }
void QteMapViewPosition(void *b, int *size, int *from, int *line, int *col, int *to, void *e) { PLAIN(from) PLAIN(to)
  if (is_statement_first) exit(3);            /* as a real system */
  int s = to_statement(*from, *line), own = OWN_ID(*to); (void) size; (void) col; to = &own; NEED_DEBUG(e)
  if (has_header() && (s > MAIN_STATEMENTS || (s && is_source_only())) && (*to == 104 || (*to == 103 && is_header_listing()))) { put_int_at(b, 8, 1); put_int_at(b, 12, *to == 104 ? 1 : 2); put_int_at(b, 16, 1); return; }
  if (*to == 104 && s > MAIN_STATEMENTS) s = 0;
  if (*to == 102 && s == 2 && getenv("FAKE_VIEWS") && !strcmp(getenv("FAKE_VIEWS"), "PART")) s = 0;
  put_int_at(b, 8, s ? 1 : 0);
  if (s) { put_int_at(b, 12, *to == 101 ? s : *to == 102 || *to == 104 ? LINE_OF(s) : LINE_OF(s) + 1); put_int_at(b, 16, 1); }
}
void QteRetrieveViewText(void *b, int *size, int *id, int *start, int *count, int *width, void *e) { PLAIN(id)
  int own = OWN_ID(*id), taxes = *id > 200, i, n = 0, off = own == 103 ? 0 : 12, max = own == 102 ? LINES : own == 104 ? PART_LINES : LINES + 1 + SQL_LINES; id = &own; NEED_DEBUG(e)
  /* FAKE_TEXT_ERROR: the first call fails */
  { static int calls; if (getenv("FAKE_TEXT_ERROR") && !calls++) { fail(e, "CPF8E2D"); return; } }
  if (getenv("FAKE_PRECOMPILED") && own != 103) { fail(e, "CPF9598"); return; }
  /* FAKE_NO_SOURCE: the source of this program was deleted, a stream file or with FAKE_NO_MEMBER a member */
  if (getenv("FAKE_NO_SOURCE") && own != 103 && !strcmp(getenv("FAKE_NO_SOURCE"), taxes ? "TAXES" : "ORDERS")) { fail(e, getenv("FAKE_NO_MEMBER") ? "CPF9565" : "CPF9598"); return; }
  /* FAKE_GAP: these lines of the source view, first-last, are of a file that was deleted. The data of the message has their number */
  { int first = 0, last = 0; if (getenv("FAKE_GAP") && own == 102 && sscanf(getenv("FAKE_GAP"), "%d-%d", &first, &last) == 2 && *start <= last) {
      if (*start >= first) { ec_t *ec = e; fail(e, "CPF9598"); ec->available = 80; put_int_at(ec->data, 60, last - *start + 1); return; }
      if (first - *start < (*count > 5 ? 5 : *count)) { *count = first - *start; fail(e, "CPF9598"); }
    } }
  if (*count > 5) *count = 5;                 /* return less than requested */
  for (i = *start; i <= max && n < *count && 16 + (n + 1) * *width <= *size; i++, n++) {
    char row[80], *p = (char *) b + 16 + n * *width; const char *t = *id != 103 ? SOURCE_LINE(i - 1) : i == 1 ? "Listing" : i > LINES + 1 ? SQL_LISTING[i - LINES - 2] : SOURCE_LINE(i - 2);
    /* FAKE_SQL_SOURCE: TAXES is another routine. A comment with two lines is in one row */
    if (getenv("FAKE_SQL_SOURCE") && own == 102 && i == 1) { sprintf(row, "CREATE PROCEDURE TESTLIB . %s ( ) /* one\n two */", taxes ? "TAXES" : "ORDERS"); t = row; }
    /* THEN: the statement 4 is a line without an own statement */
    if (getenv("FAKE_SQL_SOURCE") && !strcmp(getenv("FAKE_SQL_SOURCE"), "THEN") && own == 102 && i == 10) t = "THEN";
    if (getenv("FAKE_WHILE") && own == 102 && i == 7) t = HAS_LABEL ? "\"a : while\" : WHILE COUNT < 5" : "WHILE COUNT < 5";
    memset(p, ' ', *width); memcpy(p + off, t, strlen(t));
    /* FAKE_SOURCE_CCSID: with every other CCSID of this job, the source has no umlauts */
    if (getenv("FAKE_SOURCE_CCSID") && own_ccsid != atoi(getenv("FAKE_SOURCE_CCSID"))) { char *u; while ((u = strstr(p, "\xC3\xBC")) != NULL && u < p + *width) memcpy(u, "\x1A ", 2); }
  }
  put_int_at(b, 8, n); put_int_at(b, 12, *width);
  if (getenv("FAKE_SOURCE_CHANGED")) fail(e, "CPF9597");      /* a warning: the text is returned anyway */
}
void QteRetrieveViewFile(void *t, int *tsize, void *f, int *fsize, char *fmt, int *id, void *e) { PLAIN(id)
  static const int plain[4][3] = { { 0, 1, 3 }, { 1, 1, 2 }, { 0, 4, 11 } }, header[4][3] = { { 0, 1, 3 }, { 1, 1, 2 }, { 0, 4, 7 }, { 1, 3, 4 } }, root[4][3] = { { 0, 1, 3 }, { -1, 0, 2 }, { 0, 4, 7 } }, sql[4][3] = { { 0, 1, 16 } };
  const int (*seg)[3] = getenv("FAKE_SQL_SOURCE") ? sql : !has_header() ? plain : *id == 104 ? root : header; int count = seg == sql ? 1 : seg == header ? 4 : 3;
  /* FAKE_QSYS: another path of the copybook, for example of a member */
  const char *ifs = getenv("FAKE_QSYS") ? getenv("FAKE_QSYS") : "/home/dev/orders/includes/consts.rpgleinc"; int i, nl = (int) strlen(ifs); (void) fmt; NEED_DEBUG(e)
  /* FAKE_FILES_ERROR: the first call fails */
  { static int calls; if (getenv("FAKE_FILES_ERROR") && !calls++) { fail(e, "CPF8E2D"); return; } }
  if (OWN_ID(*id) != 102 && *id != 104) { fail(e, "CPF9542"); return; }
  put_int_at(t, 4, 12 + count * 12); put_int_at(f, 4, 12 + 64 + 30 + nl);
  if (*tsize < 12 + count * 12 || *fsize < 106 + nl) return;
  put_int_at(t, 8, count); for (i = 0; i < count; i++) { put_int_at(t, 12 + i * 12, seg[i][0]); put_int_at(t, 16 + i * 12, seg[i][1]); put_int_at(t, 20 + i * 12, seg[i][2]); }
  put_int_at(f, 8, 2);
  put_int_at(f, 12, 0); put_int_at(f, 16, 30); memcpy((char *) f + 20, "RTVF0100", 8);
  put_int_at(f, 44, 30); put_int_at(f, 48, nl); memcpy((char *) f + 52, "RTVF0200", 8);
  /* FAKE_PRECOMPILED: the main source is the temporary one of the SQL precompiler */
  pad((char *) f + 76, getenv("FAKE_PRECOMPILED") ? "QSQLTEMP1" : "QRPGLESRC", 10); pad((char *) f + 86, getenv("FAKE_PRECOMPILED") ? "QTEMP" : "TESTLIB", 10); pad((char *) f + 96, *id > 200 ? "TAXES" : "ORDERS", 10); memcpy((char *) f + 106, ifs, nl);
  /* FAKE_SAME_NAME: the sources of TAXES are other ones with the same names */
  if (getenv("FAKE_SAME_NAME") && *id > 200) { memcpy((char *) f + 106 + 10, "taxes/", 6); pad((char *) f + 86, "TAXLIB", 10); pad((char *) f + 96, "ORDERS", 10); }
}
static void set_breakpoint(int s, const char *condition) {
  int i; for (i = 1; i <= STATEMENTS; i++) if (i == s || (HAS_PARTS(i) && HAS_PARTS(s))) { bp[i] = 1; snprintf(bp_condition[i], sizeof(bp_condition[i]), "%s", condition); }
}
void QteAddBreakpoint(int *id, int *line, int *col, int *stmt, void *e) { PLAIN(id)
  int l, s = 0; NEED_DEBUG(e)
  if (*col != 1) { fail(e, "CPF9549"); return; }
  /* FAKE_BREAK_ERROR: this call fails, for example the second one */
  { static int calls; if (getenv("FAKE_BREAK_ERROR") && ++calls == atoi(getenv("FAKE_BREAK_ERROR"))) { fail(e, "CPF9549"); return; } }
  for (l = *line; l <= LINES + 1 && !s; l++) s = to_statement(*id, l);
  if (!s) { fail(e, "CPF7102"); return; }
  *stmt = s; if (is_start_statement(*id, s)) start_breakpoint = 1;
  if (!is_reached(*id, s)) return;
  set_breakpoint(s, ""); if (s == 7) is_fresh = 1;
  /* FAKE_BUSY: as on a real system, the job can come to the breakpoint before this has returned */
  if (getenv("FAKE_BUSY") && !in_handler) { int before = stops; for (l = 0; l < 12 && stops == before; l++) tick(); }
}
void QteRemoveBreakpoint(int *id, int *line, int *col, int *stmt, void *e) { PLAIN(id) int s; (void) col; NEED_DEBUG(e)
  /* FAKE_REMOVE_ERROR: the first one fails */
  { static int calls; if (getenv("FAKE_REMOVE_ERROR") && !calls++) { fail(e, "CPF9549"); return; } }
  s = to_statement(*id, *line); if (!s) { fail(e, "CPF7102"); return; } *stmt = s; if (is_start_statement(*id, s)) start_breakpoint = 0;
  if (is_reached(*id, s)) { int i; for (i = 1; i <= STATEMENTS; i++) if (i == s || (HAS_PARTS(i) && HAS_PARTS(s))) bp[i] = 0; } }
void QteRemoveDebugView(int *id, void *e) { NEED_DEBUG(e) fprintf(stderr, "REMOVED VIEW: %d\n", *id); }
void QteRemoveAllBreakpoints(int *id, char *type, void *e) { int i; for (i = 0; i < sep_count; i++) if (seps[i].ids == IDS(*id)) seps[i].line = 0;
  if (memcmp(type, "*PGM      ", 10) && memcmp(type, "*SRVPGM   ", 10)) { fail(e, "CPF9549"); return; } memset(bp, 0, sizeof(bp)); start_breakpoint = 0; }
void QteStep(int *id, int *count, char *type, void *e) { (void) id; NEED_DEBUG(e) if (*count != 1 || (memcmp(type, "*OVER     ", 10) && memcmp(type, "*INTO     ", 10))) { fail(e, "CPF9549"); return; }
  if (current_thread == 2) { thread2_steps = 1; return; }
  step_pending = memcmp(type, "*INTO", 5) ? 1 : 2; step_depth = depth; }

/* One line per statement: number, type and procedure. The formats of the offsets as documented. */
void QteRetrieveStatementView(char *b, int *size, int *id, int *start, int *count, void *e) { PLAIN(id)
  int rows = STATEMENTS + CONTROL_ROWS, s, need = 32 + rows * 12 + 3 * 48; char *names = b + 32 + rows * 12; NEED_DEBUG(e)
  stop_in(__func__);
  if (OWN_ID(*id) != 101 || *start != 1 || *count != 0) { fail(e, "CPF9549"); return; }
  put_int_at(b, 4, need); if (*size < need) return;
  put_int_at(b, 0, need); put_int_at(b, 8, 32); put_int_at(b, 12, rows); put_int_at(b, 16, 12);
  for (s = 1; s <= rows; s++) {
    char *p = b + 32 + (s - 1) * 12;
    put_int_at(p, 0, is_opm() ? INSTRUCTION_OF(s) : NUMBER_OF(s)); put_int_at(p, 4, s == entry_statement() || s > STATEMENTS ? 2 : is_opm() && *id > 200 && s <= MAIN_STATEMENTS ? 6 : is_call(s) ? 10 : s == MAIN_STATEMENTS || (s == STATEMENTS && entry_statement() != s - 1) ? 3 : 5);
    put_int_at(p, 8, 32 + rows * 12 + (s > STATEMENTS ? 96 : s > MAIN_STATEMENTS ? 48 : 0));
  }
  for (s = 0; s < 3; s++) {
    const char *name = s == 2 ? "_QRNI_GLOBAL" : s ? add_name() : main_name();
    put_int_at(names + s * 48, 8, (int) (names - b) + s * 48 + 16); put_int_at(names + s * 48, 12, is_opm() ? 0 : (int) strlen(name));
    memcpy(names + s * 48 + 16, name, strlen(name));
  }
}
static char *stack_entry(char *b, char *p, const char *pgm, const char *lib, const char *module, const char *proc, int number) {
  /* The instruction in a statement, not only its first one */
  int instruction = is_opm() && *module ? INSTRUCTION_OF(number / 100) + 3 : 0; if (is_opm()) module = proc = "";
  int len = 60 + (((int) strlen(proc) + 10 + 3) & ~3); char text[11];
  put_int_at(p, 0, len); put_int_at(p, 44, instruction); pad(p + 24, pgm, 10); pad(p + 34, lib, 10); pad(p + 48, module, 10);
  /* FAKE_OPM: as in a /COPY member, statement 4 has no number */
  if (number && !(is_opm() && number == 400)) { put_int_at(p, 4, 60); put_int_at(p, 8, 1); sprintf(text, "%010d", number); memcpy(p + 60, text, 10); }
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
  for (d = depth; d > 0; d--) p = stack_entry(b, p, in_taxes(pc[d]) ? "TAXES" : "ORDERS", "TESTLIB", in_taxes(pc[d]) ? "TAXES" : "ORDERS", d > 1 ? add_stack_name() : main_stack_name(), NUMBER_OF(pc[d]));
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
  if (is_opm()) { fail(e, "CPF955F"); return; }
  if (memcmp(fmt, "DMPV0100", 8) || !is_program(pgm) || memcmp(type, memcmp(pgm, "TAXES", 5) ? "*PGM      " : taxes_type(), 10)
      || memcmp(module, pgm, 10) || memcmp(handle, "                ", 16)) { fail(e, "CPF9549"); return; }
  if (*option != 0) { fail(e, "CPF9574"); return; }
  if (getenv("FAKE_NO_VARIABLES") || getenv("FAKE_C")) { fail(e, "CPF956E"); return; }
  if (*size < 4000) { put_int_at(b, 4, 4000); return; }
  o = block(b, o, 0, "     ");
  o = variable(b, o, 1, "*ind_id.*INLR", 0); /* FAKE_NO_NAME: a data structure without a name, and one of the SQL precompiler */
  o = variable(b, o, 7, getenv("FAKE_NO_NAME") ? ".COUNT" : "COUNT", 0); o = variable(b, o, 11, "NAME", 0);
  o = variable(b, o, 7, "DS.A", 0); o = variable(b, o, 11, "DS.SUB.B", 0);
  if (getenv("FAKE_UTF8")) { o = variable(b, o, 11, "UTF", 0); o = variable(b, o, 25, "UTFV", 0); }
  if (getenv("FAKE_TEXTS")) { o = variable(b, o, 11, "UNI", 0); o = variable(b, o, 25, "VAR", 0); o = variable(b, o, 25, "VAR4", 0); o = variable(b, o, 11, "GRA", 0); o = variable(b, o, 10, "P", 0); o = variable(b, o, 10, "P2", 0); o = variable(b, o, 11, "HEXA", 0); o = variable(b, o, 11, "UTFL", 0); }
  o = array(b, o, 250, "TAB", 1, "", NULL); o = array(b, o, 3, "LINES", 2, "LINES.QTY", "LINES.ITEM");
  o = block(b, o, 1, "ADD"); o = variable(b, o, 1, "FLAG I", 0); o = variable(b, o, 7, "EXTRA", 0);
  o = block(b, o, 2, "2"); o = variable(b, o, 7, getenv("FAKE_SAME_NAME") ? "NAME" : "INNER", 0);
  o = block(b, o, 3, "ORDERS"); o = variable(b, o, 7, getenv("FAKE_NO_NAME") ? ".SQL_00001" : "MAINVAR", 0);
  put_int_at(b, o - 64 + 4, 0);
  put_int_at(b, 0, o); put_int_at(b, 4, o); put_int_at(b, 8, 15 + (getenv("FAKE_UTF8") ? 2 : 0) + (getenv("FAKE_TEXTS") ? 8 : 0));
}

void QteRegSrvEntPntStpHdlr(char *pgm, void *e) {
  if (is_unavailable(e, __func__)) return;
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
static int add_value(char *b, int n, int *str, const char *name, const char *value) {
  char variable[300]; if (is_opm_cl()) { snprintf(variable, sizeof(variable), "&%s", name); name = variable; }
  return add_class(b, n, str, name, value, 7); }
static int add_record(char *b, int n, int type, int a, int c) { put_type(b, 12 + n * 12, type); put_int_at(b, 16 + n * 12, a); put_int_at(b, 20 + n * 12, c); return n + 1; }
/*
 * Variables with real storage. FAKE_LONG: NAME has 3000 bytes, and EVAL returns 1024 of them without a length.
 *   HUGE, HUGER: 65000 and 150000 bytes. CUT: a length is an error.
 *   VARYING, VARYING4: 1500 bytes belong to the value, the length has 2 or 4 bytes. BLANK4: it starts with 1100 blanks.
 *   UCS2, UCS2V: 1500 characters in Unicode, fixed or varying. EVAL returns 513 of them.
 * FAKE_UTF8: UTF has CCSID 1208 and 20 bytes, UTFV up to 20 bytes. The field B has CCSID 819.
 * FAKE_TEXTS: UNI (10 characters of UCS-2), VAR (up to 20 bytes), GRA (GRAPH) and P (pointer to a text).
 *   DOC is a CLOB in UTF-8 with 7 bytes and old data behind them. KANJI is one in CCSID 932
 *   with 65540 bytes. HEXV and HEXV4: varying, with CCSID(*HEX).
 */
#define LONG_BYTES 3000
typedef struct { const char *name; int bytes, prefix, unit, ccsid; unsigned char *b; } store_t;
static store_t stores[16]; static int store_count;
static int is_long(const char *kind) { return getenv("FAKE_LONG") && !strcmp(getenv("FAKE_LONG"), kind); }
static void set_length(store_t *v, int n) { int i; for (i = 0; i < v->prefix; i++) v->b[i] = (unsigned char) (n >> (8 * (v->prefix - 1 - i))); }
static int get_length(const store_t *v) { int i, n = 0; if (!v->prefix) return v->bytes / v->unit; for (i = 0; i < v->prefix; i++) n = n * 256 + v->b[i]; return n; }
static store_t *add_store(const char *name, int bytes, int prefix, int unit, int ccsid, const char *text, int len) {
  store_t *v = &stores[store_count++]; int i;
  v->name = name; v->bytes = bytes + prefix; v->prefix = prefix; v->unit = unit; v->ccsid = ccsid; v->b = calloc(1, bytes + prefix + 1);
  for (i = 0; i < bytes / unit; i++) v->b[prefix + i * unit + unit - 1] = (unsigned char) (i < len ? text[i] : ' ');
  if (prefix) set_length(v, len);
  return v;
}
static store_t *find_store(const char *name) {
  int i;
  if (!store_count) {
    if (getenv("FAKE_LONG")) {
      int bytes = is_long("HUGE") ? 65000 : is_long("HUGER") ? 150000 : LONG_BYTES, prefix = is_long("VARYING") || is_long("UCS2V") ? 2 : is_long("VARYING4") || is_long("BLANK4") ? 4 : 0;
      char *text = malloc(bytes); store_t *v;
      for (i = 0; i < bytes; i++) text[i] = (char) (i < 1100 && is_long("BLANK4") ? ' ' : 'a' + i % 26);
      if (strncmp(getenv("FAKE_LONG"), "UCS2", 4)) memcpy(text + 2047, "\xC3\xBC", 2);
      v = add_store("NAME", bytes, prefix, strncmp(getenv("FAKE_LONG"), "UCS2", 4) ? 1 : 2, 0, text, bytes); free(text);
      if (prefix && bytes == LONG_BYTES) set_length(v, 1500);
    }
    if (getenv("FAKE_UTF8")) { add_store("UTF", 20, 0, 1, 1208, "Gr\xC3\xBC\xC3\x9F" "e", 7); add_store("UTFV", 20, 2, 1, 1208, "\xC3\xBC", 2); }
    if (getenv("FAKE_TEXTS")) { add_store("UNI", 20, 0, 2, 0, "abc", 3); add_store("VAR", 20, 2, 1, 0, "some text", 9); add_store("VAR4", 20, 4, 1, 0, "text", 4); add_store("HEXA", 40, 0, 1, 65535, "hex", 3); add_store("UTFL", 3000, 0, 1, 1208, "long", 4);
      { store_t *v = add_store("KANJI_DATA", 70000, 0, 1, 932, "", 0); int i; for (i = 0; i < 65540; i += 4) memcpy(v->b + i, "\x93\xFA\x96\x7B", 4); v->b[65540] = 0x93; }
      add_store("HEXV", 40, 2, 1, 65535, "hex", 3); add_store("HEXV4", 40, 4, 1, 65535, "hex", 3); add_store("DOC_DATA", 70000, 0, 1, 1208, "Gr\xC3\xBC\xC3\x9F" "ezzzz", 11); }
    if (!store_count) add_store("", 1, 0, 1, 0, "", 0);
  }
  for (i = 0; i < store_count; i++) if (stores[i].name[0] && !strcasecmp(stores[i].name, name)) return &stores[i];
  return NULL;
}
static int add_bytes(char *b, int n, int *str, const char *name, const unsigned char *bytes, int len, int class, int ccsid) {
  n = add_class(b, n, str, name, "", class); memcpy(b + *str - 31, bytes, len); *str += len;
  put_int_at(b, 12 + (n - 2) * 12 + 8, len); put_int_at(b, 12 + (n - 1) * 12 + 8, ccsid); return n;
}
/*
 * EVAL of a variable with storage. As on a real system: a literal is padded with 0x40 if the CCSID is not that
 * of the job, one in hexadecimal is not padded and overwrites the length, an empty one is an error, and
 * %SUBSTR of a varying variable is not checked. Unicode is returned in the CCSID of the job.
 */
static int needs_more;                     /* the result doesn't fit: only its size is returned */
static int evaluate_store(char *b, int *size, int n, int *str, const char *c, void *e) {
  char name[20] = "", format = 0; int from = 1, count = 0, length = 0, k = 0, is_part, i, cs; store_t *v; unsigned char *at, *out; const char *p;
  if (getenv("FAKE_UTF8") && !strcmp(c, "DS.SUB.B")) return add_bytes(b, n, str, c, (const unsigned char *) "\xFC  ", 3, 30, 819);
  if (getenv("FAKE_TEXTS")) {
    static const unsigned char GRAPH[] = { 0x0E, 0xC3, 0xBC, 'x', ' ', ' ', 0x0F };
    static char doc_length[12] = "7"; if (sscanf(c, "DOC_LEN = %11s", doc_length) == 1 || !strcasecmp(c, "doc_len")) return add_value(b, n, str, c, doc_length);
    if (!strcasecmp(c, "kanji_len")) return add_value(b, n, str, c, "65540");
    if (!strcasecmp(c, "gra")) return add_bytes(b, n, str, c, GRAPH, sizeof(GRAPH), 30, 0);
    if (!strcasecmp(c, "p") || !strcasecmp(c, "p2")) return add_class(b, n, str, c, "SPP:C01253FC3C001110", 10);
    /* It ends inside of double-byte characters */
    if (!strncasecmp(c, "p :C ", 5) && getenv("FAKE_JAPANESE")) return add_bytes(b, n, str, c, (const unsigned char *) "\x1b$B4A;", 6, 30, 0);
    if (!strncasecmp(c, "p :C ", 5)) return add_bytes(b, n, str, c, (const unsigned char *) "behind it\0\1rest", 16, 30, 0);
    if (!strncasecmp(c, "p2 :C ", 6)) return add_bytes(b, n, str, c, (const unsigned char *) "\1\2", 2, 30, 0);
  }
  is_part = sscanf(c, "%%SUBSTR(%19[A-Za-z0-9_] %d %d)%n", name, &from, &count, &k) == 3 && k;
  if (!is_part && sscanf(c, "%19[A-Za-z0-9_]%n", name, &k) != 1) return 0;
  if (!(v = find_store(name))) return 0;
  if (!is_part) count = (v->bytes - v->prefix) / v->unit;
  if (is_part && !v->prefix && from - 1 + count > v->bytes / v->unit) { fail(e, "CPF7E5A"); return 0; }
  at = v->b + (is_part ? v->prefix + (from - 1) * v->unit : v->prefix);
  p = c + k; cs = v->unit == 2 ? 31 : 30;
  if (!strncmp(p, " = ", 3)) {
    p += 3;
    /* A long literal damages the debugger. Without a CCSID, there is no conversion. More than 2048 characters are not converted. */
    if (*p == 'X' && strlen(p) > 3 + 128) { fail(e, "CPF7E23"); return 0; }
    if (*p != 'X' && v->ccsid == 65535) { fail(e, "CPF7E10"); return 0; }
    if (*p == 'X') { int byte; unsigned char *to = is_part ? at : v->b; for (p += 2, i = 0; sscanf(p, "%2x", &byte) == 1; p += 2, i++) to[i] = (unsigned char) byte; }
    else {
      const char *end = strrchr(p, '\''); int len = 0; if (*p != '\'' || end == p || end == p + 1) { fail(e, "CPF7E15"); return 0; }
      for (p++; p < end && len < count && !(v->ccsid && len == 2048); p++, len++) { if (*p == '\'') p++; memset(at + len * v->unit, 0, v->unit); at[len * v->unit + v->unit - 1] = (unsigned char) *p; }
      /* As on a real system: the length is written into a part of varying Unicode, too */
      if (v->prefix && v->unit == 2 && is_part) { memmove(at + 2, at, (len - 1) * 2); at[0] = 0; at[1] = (unsigned char) len; }
      if (v->prefix && !is_part) set_length(v, len); else for (; len < count; len++) { memset(at + len * v->unit, 0, v->unit); at[len * v->unit + v->unit - 1] = v->ccsid ? 0x40 : ' '; }
    }
  } else if (sscanf(p, " :%c %d", &format, &length) == 2) {
    if (is_long("CUT")) { fail(e, "CPF7E15"); return 0; }
    if (length > 65535) { fail(e, "CPF7E5B"); return 0; }
    if (!is_part) at = v->b;
  }
  /* The result: with a format the storage, without one the value, padded */
  i = format == 'X' ? length * 2 : format ? length : count > (v->unit == 2 ? 513 : 1024) ? (v->unit == 2 ? 513 : 1024) : count;
  put_int_at(b, 4, *str + (int) strlen(c) + i + 100); if (*str + (int) strlen(c) + i + 100 > *size) { needs_more = 1; return 0; }
  out = calloc(1, i + 1);
  if (format) { int all = (int) (v->b + v->bytes - at), used = length < all ? length : all; if (format == 'X') { memset(out, '0', i); for (k = 0; k < used; k++) { char h[3]; sprintf(h, "%02X", at[k]); memcpy(out + k * 2, h, 2); } } else memcpy(out, at, used); }
  else { int used = v->prefix && !is_part ? get_length(v) : i;
    for (k = 0; k < i; k++) out[k] = k >= used ? ' ' : v->unit == 1 ? at[k] : at[k * 2] ? 0x1A : at[k * 2 + 1]; }
  n = add_bytes(b, n, str, c, out, i, format ? 30 : cs, v->ccsid); free(out);
  return n;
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
    { "SQLP_L2.V_NAME.DAT", 14, 160, 1, { 19, 0 }, 1 }, { "SQLP_L2_x", 10, 128, 0, { 0, 0 }, 0 }, { "INNER1_x", 10, 128, 0, { 0, 0 }, 0 }, { "SQLP_L2.COUNT", 7, 32, 0, { 0, 0 }, 0 }, { "price", 17, 40, 0, { 0, 0 }, 0 } };
  int i, d, n = 0;
  if (!getenv("FAKE_C")) {
    { store_t *v = find_store(name); if (v) return add_record(b, 0, 12, v->prefix ? 42 : 30, v->bytes * 8); }
    if (!strcasecmp(name, "count") || !strcasecmp(name, "extra")) return add_record(b, 0, 12, 7, 32);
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
/* The texts in C: the debugger can only write numbers into them, the first byte is the highest one */
static char sql_name[21] = "bolt";
static int sql_length = 4;
static int write_c(char *b, int n, int *str, const char *c, void *e) {
  char type[12], name[40], *to; int offset, end = 0, size, i, count; unsigned long long value;
  if (sscanf(c, "*(%11[a-z ] *)(%39[A-Z_a-z0-9.]+%d) = %n", type, name, &offset, &end) != 3 || !end) return 0;
  if (sscanf(c + end, "%lli", (long long *) &value) != 1) return 0;
  count = strncmp(type, "char", 4) ? 8 : 1;
  if (count == 8 && !strstr(c + end, "LL")) value &= 0xFFFFFFFFUL;       /* as on a real system */
  to = !strcmp(name, "SQLP_L2.V_NAME.DAT") ? sql_name : !strcmp(name, "name") ? name_value : NULL; size = 20;
  if (!to || offset < 0 || offset + count > size + (to == name_value)) { fail(e, "CPF7E12"); return 0; }
  for (i = 0; i < count; i++) to[offset + i] = (char) (value >> (8 * (count - 1 - i)));
  return add_value(b, n, str, c, "0");
}
/*
 * FAKE_DECIMAL: a decimal(9,2) in C and in SQL. As on a real system, all digits are shown, and it can't be
 * assigned, but its bytes can be read and written. A comparison with a whole number ignores its decimals.
 */
static unsigned char decimal_bytes[] = { 0x00, 0x00, 0x01, 0x23, 0x4D };
static int evaluate_decimal(char *b, int n, int *str, const char *c, void *e) {
  char text[40], digits[11], *name = getenv("FAKE_SQL") ? "SQLP_L2.PRICE" : "price"; int i, byte, length = (int) strlen(name);
  for (i = 0; i < 5; i++) sprintf(digits + i * 2, "%02X", decimal_bytes[i]);
  if (!strcmp(c, name)) { sprintf(text, "%s%.7s.%.2s", digits[9] == 'D' ? "-" : "", digits, digits + 7); return add_class(b, n, str, name, text, 17); }
  if (!strncmp(c, name, length) && (!strncmp(c + length, " < ", 3) || !strncmp(c + length, " > ", 3))) {
    if (strchr(c + length, '.')) { fail(e, "CPF7E2B"); return 0; }
    sprintf(text, "%.7s", digits); i = atoi(text) * (digits[9] == 'D' ? -1 : 1); byte = atoi(c + length + 3);
    return add_value(b, n, str, c, (c[length + 1] == '<' ? i < byte : i > byte) ? "1" : "0");
  }
  if (!strncmp(c, name, length) && !strncmp(c + length, " = ", 3)) { fail(e, strcmp(c + length + 3, name) ? "CPF7E2B" : "CPF8E03"); return 0; }
  sprintf(text, "*(char *)&%s :x 5", name); if (!strcmp(c, text)) return add_class(b, n, str, c, digits, 16);
  sprintf(text, "*((char *)&%s+%%d) = 0x%%x", name);
  if (sscanf(c, text, &i, &byte) == 2 && i >= 0 && i < 5) { decimal_bytes[i] = (unsigned char) byte; return add_value(b, n, str, c, "0"); }
  return 0;
}
/* EVAL in C. Arrays and pointers return an address */
static int evaluate_c(char *b, int n, int *str, const char *c, int line, void *e) {
  char v[64]; int i, k;
#define ADDRESS "SPP:C01253FC3C001110"
  if (getenv("FAKE_DECIMAL") && ((i = evaluate_decimal(b, n, str, c, e)) != 0 || ((ec_t *) e)->available)) return i;
  if (!strncmp(c, "*(char *)", 9) || !strncmp(c, "*(long long *)", 14)) return write_c(b, n, str, c, e);
  if (getenv("FAKE_SQL")) {
    static struct { const char *name; int value; } SQL[] = { { "SQLP_L2.COUNT", 0 }, { "SQLP_L2.SQLP_I1", 0 }, { "SQLP_L2.V_NAME.LEN", 0 }, { "SQLP_L2.V_NAME.DAT", -9 },
      { "SQLP_L2.SQLP_I2", 0 }, { "SQLP_L2.DUP", 7 }, { "SQLP_L2.SQLP_I3", 0 }, { "SQLP_L2_x", -9 }, { "SQLP_L2.PRICE", -8 }, { "SQLP_L2.SQLP_I5", 0 }, { "INNER1.DUP", 8 }, { "INNER1.SQLP_I4", -1 }, { "INNER1.AT_END", 0 }, { "INNER1_x", -9 }, { "argc", 1 }, { "SQLCODE", 100 } };
    int all = !strcmp(c, "%LOCALVARS"), assigned; SQL[0].value = count_value; SQL[2].value = sql_length;
    if (getenv("FAKE_SQL_CCSID")) { static int is_set; if (!is_set++) { strcpy(sql_name, getenv("FAKE_SQL_CCSID")); SQL[2].value = sql_length = (int) strlen(sql_name); } } { static int is_set; if (getenv("FAKE_SQL_NULL") && !is_set) SQL[1].value = -1; is_set = 1; }
    if (sscanf(c, "*SQLP_L2.V_NAME.DAT :s %d", &i) == 1) { sprintf(v, "%.*s", i, sql_name); return add_class(b, n, str, c, v, 16); }
    for (i = k = 0; i < (int) (sizeof(SQL) / sizeof(SQL[0])); i++) {
      int len = (int) strlen(SQL[i].name);
      if (!getenv("FAKE_DECIMAL") && (!strcmp(SQL[i].name, "SQLP_L2.PRICE") || !strcmp(SQL[i].name, "SQLP_L2.SQLP_I5"))) continue;
      if (!all && strncmp(c, SQL[i].name, len)) continue;
      if (SQL[i].value == -8) { k++; n = evaluate_decimal(b, n, str, SQL[i].name, e); continue; }
      if (!all && sscanf(c + len, " = %d", &assigned) == 1) { SQL[i].value = assigned; if (!i) count_value = assigned; if (i == 2) sql_length = assigned; } else if (!all && c[len]) continue;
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
  /* A comparison has the value 1 or 0 */
  if (!strcmp(c, "nothing")) return add_class(b, n, str, c, "SPP:*NULL", 10);
  if (!strcmp(c, "letter")) return add_class(b, n, str, c, "A", 30);
  /* As on a real system: this compares the address */
  if (!strncmp(c, "name > ", 7) || !strncmp(c, "name < ", 7)) return add_value(b, n, str, c, c[5] == '>' ? "1" : "0");
  if (strstr(c, " == ") || strstr(c, " != ") || strstr(c, " & ") || strstr(c, " >= ")) { k = condition_met(c, &i); if (!i) { fail(e, "CPF7E12"); return 0; } return add_value(b, n, str, c, k ? "1" : "0"); }
  if (!strcmp(c, "count") || !strcmp(c, "p->count")) { sprintf(v, "%d", count_value); return add_value(b, n, str, "count", v); }
  if (!strcmp(c, "ds")) { n = add_value(b, n, str, "ds.a", "1"); return add_class(b, n, str, "ds.b", ADDRESS, 10); }
  if (!strcmp(c, "name")) return add_class(b, n, str, "name", ADDRESS, 10);
  if (!strncmp(c, "*name :s ", 9) && getenv("FAKE_LONG")) {
    static char text[LONG_BYTES + 1]; i = atoi(c + 9);
    if (i > 1024 && !strcmp(getenv("FAKE_LONG"), "CUT")) { fail(e, "CPF7E15"); return 0; }
    sprintf(text, "%.*s", i, (char *) find_store("NAME")->b); return add_class(b, n, str, c, text, 16);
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
/* FAKE_BASED: the variables are based on a pointer that is set by this statement of the main procedure, but it is set at the first WATCH */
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
  if (getenv("FAKE_BASED") && watched[i] && !is_in_place(i) && pc[1] < atoi(getenv("FAKE_BASED"))) { fail(e, "CPF8E17"); return 0; }
  if (watched[i] && is_in_place(i)) { fail(e, "CPF8E2B"); return 0; }
  watched[i] = 1; watch_activation[i] = activation; if (i == 3) { watched_call = add_calls; is_deaf = is_opm_cl() && is_starting && add_calls > 1; }
  add_record(b, 0, 16, 4, 0); add_record(b, 1, 17, WATCH_NUMBER(i), length ? length : bits / 8); (void) str;
  return 2;
}
static int command_position(char *b, int id, int type, int line, void *e) {
  int s = to_statement(id, line);
  if (!s) { fail(e, "CPF7E24"); return 0; }
  put_type(b, 12, type); put_int_at(b, 16, line); put_int_at(b, 8, 1);
  return s;
}
void QteSubmitDebugCommand(void *rb, int *size, int *id, char *cmd, int *len, char *compiler, void *e) {
  static char c[70000]; char v[64], n2[64]; char *b = rb; int line = 0, skip = 0, n = 0, str = 12 + 12 * 12 * 12, from, to, i, s; int ids = IDS(*id); PLAIN(id) NEED_DEBUG(e)
  if (memcmp(compiler, compiler_id(), 20)) { fail(e, "CPF9549"); return; }
  snprintf(c, sizeof(c), "%.*s", *len, cmd);
  if (is_opm_cl()) { char *to = c, *p = c; for (; *p; p++) if (*p != '&') *to++ = *p; *to = 0; }
  put_int_at(b, 4, *size);
  /* A text of 8020 characters is still assigned on a real system, but every command after it fails */
  { static int damaged; if (damaged) { fail(e, "CPF7E2E"); return; } damaged = *len > 8040; }
  if (sscanf(c, "SBREAK %d USER %10s%n", &line, v, &skip) == 2) {
    /* With WHEN, a real system accepts the command, but the job hangs */
    if (c[skip]) { fail(e, "CPF7E15"); return; }
    if (is_opm()) { fail(e, "CPF7E15"); return; }
    if (!strcmp(v, "NOBODY")) { fail(e, "CPF0609"); return; }
    if (!strcmp(v, "TAKEN")) { fail(e, "CPF7102"); return; }           /* another session waits for this user */
    if ((s = command_position(b, *id, 2, line, e)) != 0) {
      for (i = 0; i < sep_count && seps[i].ids != ids; i++) ;
      if (i == sep_count) sep_count++;
      seps[i].ids = ids; seps[i].line = s; seps[i].calls = seps[i].ticks = 0; strcpy(seps[i].user, v);
      memcpy(seps[i].pgm, registered_pgm, 20); memcpy(seps[i].type, registered_type, 10); fprintf(stderr, "CL: %s\n", c);
    }
    return;
  }
  if (sscanf(c, "BREAK %d WHEN %n", &line, &skip) == 1 && skip) {
    condition_met(c + skip, &i);
    if (getenv("FAKE_DECIMAL") && strstr(c, "price > ") && strchr(c, '.')) { fail(e, "CPF7E2B"); return; }
    /* OPM: only one comparison */
    if (is_opm() && (strstr(c, " AND ") || strstr(c, " OR "))) { fail(e, "CPF7E15"); return; }
    /* It is accepted with a text in single quotes, but it can't be checked, see tick */
    if (!i && !(getenv("FAKE_C") && strchr(c, '\''))) { fail(e, getenv("FAKE_C") && strchr(c, '"') ? "CPF7E2A" : "CPF7E12"); return; }
    if ((s = command_position(b, *id, 5, line, e)) != 0 && is_reached(*id, s)) set_breakpoint(s, c + skip);
    return;
  }
  if (sscanf(c, "CLEAR WATCH %d", &i) == 1) {
    int own = i; i %= 10;
    if (i < 1 || i > 3 || !watched[i]) { fail(e, "CPF7E64"); return; }
    if (own != WATCH_NUMBER(i)) { put_type(b, 12, 18); put_int_at(b, 16, own); put_int_at(b, 8, 1); return; }      /* the one before */
    if (getenv("FAKE_CLEAR_ERROR")) { fail(e, "CPF7E64"); return; }
    /* FAKE_LATE_WATCH: the variable changes right before its watch is removed */
    if (getenv("FAKE_LATE_WATCH") && !in_handler) { watch_hit = i; call_stop(4); }
    watched[i] = 0; put_type(b, 12, 18); put_int_at(b, 16, i); put_int_at(b, 8, 1); return;
  }
  /* QUAL alone is remembered. Only the procedure ADD runs in the second thread */
  skip = 0;
  if (sscanf(c, "QUAL %d%n", &line, &skip) == 1 && !c[skip]) {
    if (current_thread == 2 && line < 13) { fail(e, "CPF8E25"); return; }
    line = scope_line(*id, line);
    if (getenv("FAKE_ACTIVATION") && line >= 13 && depth == 1) { fail(e, "CPF8E25"); return; }      /* ADD is not in the call stack */
    qual_line = line; put_type(b, 12, 10); put_int_at(b, 16, line); put_int_at(b, 8, 1); return;
  }
  if (!strncmp(c, "ATTR ", 5) || !strncmp(c, "WATCH ", 6) || (getenv("FAKE_C") && !strncmp(c, "EVAL ", 5))) {
    if (!qual_line) { fail(e, "CPF7E12"); return; }
    n = c[0] == 'A' ? attributes(b, c + 5) : c[0] == 'W' ? add_watch(b, &str, c + 6, qual_line, e) : evaluate_c(b, 0, &str, c + 5, qual_line, e);
    if (!n && !((ec_t *) e)->available) fail(e, "CPF7E12");
    put_int_at(b, 8, n); return;
  }
  if (is_opm() && qual_line && !strncmp(c, "EVAL ", 5)) {        /* DESCRIBE */
    if (!strcmp(c, "EVAL TAB")) strcpy(c, "EVAL TAB(1..250)");
    snprintf(v, sizeof(v), "%.63s", c); sprintf(c, "QUAL %d %s", qual_line, v);
  }
  /* Local variables are only found after QUAL with a line of their procedure */
  if (sscanf(c, "QUAL %d %n", &line, &skip) != 1 || line < 1 || !skip) { fail(e, "CPF7E12"); return; }
  line = scope_line(*id, line);
  memmove(c, c + skip, strlen(c + skip) + 1);
  if (current_thread == 2 && line < 13) { fail(e, "CPF8E25"); return; }
  put_type(b, 12, 10); put_int_at(b, 16, line); n = 1;    /* record of QUAL */
  if (getenv("FAKE_C") && !strncmp(c, "EVAL ", 5)) { put_int_at(b, 8, evaluate_c(b, n, &str, c + 5, line, e)); return; }
  needs_more = 0;
  if ((i = evaluate_store(b, size, n, &str, c + 5, e)) != 0 || needs_more || ((ec_t *) e)->available) { put_int_at(b, 8, i); return; }
  if (getenv("FAKE_NULL_DS") && ((i = evaluate_null(b, n, &str, c + 5, e)) != 0 || ((ec_t *) e)->available)) { put_int_at(b, 8, i); return; }
  /* Only C has comparisons in an expression */
  if (!strncmp(c, "EVAL ", 5) && strstr(c, " >= ")) { fail(e, "CPF7E15"); return; }
  if (!strncasecmp(c, "EVAL count = ", 13)) count_value = atoi(c + 13);
  else if (!strncasecmp(c, "EVAL name = ", 12)) {
    if (c[12] != '\'') { fail(e, "CPF7E12"); return; }
    snprintf(name_value, 21, "%s", c + 13); name_value[strcspn(name_value, "'")] = 0;
  }
  if (!strncasecmp(c, "EVAL count", 10)) { sprintf(v, "%d", count_value); n = add_value(b, n, &str, strchr(c, '=') ? c + 5 : "COUNT", v); }
  else if (!strncasecmp(c, "EVAL name", 9)) { sprintf(v, "%-20s", name_value); n = add_value(b, n, &str, strchr(c, '=') ? c + 5 : "NAME", v); }
  else if (!strcasecmp(c, "EVAL ds.a")) n = add_value(b, n, &str, "DS.A", "1");
  else if (!strcasecmp(c, "EVAL ds.sub.b")) n = add_value(b, n, &str, "DS.SUB.B", "x\ty");
  else if (!strcasecmp(c, "EVAL ds") && getenv("FAKE_UTF8")) { n = add_value(b, n, &str, "DS.A", "1"); n = add_bytes(b, n, &str, "DS.SUB.B", (const unsigned char *) "\xFC  ", 3, 30, 0); }
  else if (!strcasecmp(c, "EVAL ds")) { n = add_value(b, n, &str, "DS.A", "1"); n = add_value(b, n, &str, "DS.SUB.B", "x\ty"); }
  else if (!strcasecmp(c, "EVAL extra")) {
    if (line < 13 || (*id == 103 && line < 14)) { fail(e, "CPF7E12"); return; }
    n = add_value(b, n, &str, "EXTRA", current_thread == 2 ? "2" : "1");
  } else if (sscanf(c, "EVAL TAB(%d..%d)", &from, &to) == 2 && from >= 1 && to <= 250) {
    str = 12 + 12 * (1 + 4 * (to - from + 1));
    for (i = from; i <= to; i++) { sprintf(n2, "TAB(%d)", i); sprintf(v, "%d", i * 10); n = add_value(b, n, &str, n2, v); }
  } else if (is_opm() && !strcasecmp(c, "EVAL CITY")) n = add_value(b, n, &str, "CITY", "WIEN");
  else if (is_opm() && getenv("FAKE_MEMBER") && !strcasecmp(c, "EVAL ZIP")) n = add_value(b, n, &str, "ZIP", "A1010");
  /* FAKE_NESTED: LINES has the current occurrence 2, an array of data structures SUB and a data structure of arrays PLAIN */
  else if (getenv("FAKE_NESTED") && !strcmp(c, "EVAL _QRNU_DSI_LINES")) n = add_value(b, n, &str, c + 5, "2");
  else if (getenv("FAKE_NESTED") && !strcmp(c, "EVAL _QRNU_VARDIM_ELEMS_TAB")) n = add_value(b, n, &str, c + 5, "3");
  else if (getenv("FAKE_NESTED") && !strcmp(c, "EVAL LINES(2).SUB")) { fail(e, "CPF7E2C"); return; }
  else if (getenv("FAKE_NESTED") && (sscanf(c, "EVAL LINES(2).SUB(%d)", &i) == 1 || !strcmp(c, "EVAL LINES(2)") || !strcmp(c, "EVAL LINES(2).PLAIN"))) {
    int is_sub = strstr(c, "SUB") != NULL, is_all = strchr(c, '.') == NULL;
    if (is_all) n = add_value(b, n, &str, "LINES.QTY(2)", "5");
    for (from = is_sub ? i : 1; (is_sub || is_all) && from <= (is_sub ? i : 2); from++) {
      sprintf(n2, "LINES.SUB.A(2,%d)", from); sprintf(v, "%d", 20 + from); n = add_value(b, n, &str, n2, v);
      sprintf(n2, "LINES.SUB.B(2,%d)", from); n = add_value(b, n, &str, n2, "xyz");
    }
    for (from = 1; !is_sub && from <= 2; from++) { sprintf(n2, "LINES.PLAIN.C(2,%d)", from); n = add_value(b, n, &str, n2, "7"); }
  } else if (sscanf(c, "EVAL LINES(%d)", &i) == 1 && i >= 1 && i <= 3) {
    sprintf(n2, "LINES.QTY(%d)", i); n = add_value(b, n, &str, n2, "5"); sprintf(n2, "LINES.ITEM(%d)", i); n = add_value(b, n, &str, n2, "nut");
  } else { fail(e, "CPF7E12"); return; }
  put_int_at(b, 8, n);
}

int main(void) { char *argv[2]; argv[0] = "IDBG"; argv[1] = "IDEBUGGER "; return idbg_main(2, argv); }
