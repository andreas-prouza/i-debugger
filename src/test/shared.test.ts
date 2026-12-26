import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { HOST_FILES, HOST_VERSION, host_state, host_state_sql, install_commands } from "../shared/hostProgram";
import { breakpoint_changes, merge_profiles, read_profiles, saved_configuration } from "../shared/profiles";
import { check_condition, compare, debugger_condition, is_text, literal_value, parse_condition } from "../shared/condition";
import { global_names } from "../shared/cSource";
import { find_sql_variable, listing_variables, resolve_sql_names, sql_variables } from "../shared/sqlRoutine";
import { base_name, debug_name, element_name, encoded_assignments, field_labels, full_path, value_level, value_path, text_assignment, parse_variable, quote, structure_path, tree_level, expression_parts, join_values, whole_value } from "../shared/variables";
import { test } from "node:test";
import { find_job_name, host_command, job_name, qualified_name } from "../shared/names";
import { to_active_jobs } from "../shared/jobs";
import { decode_field, encode_command, encode_field, parse_line } from "../shared/protocol";
import { file_to_view, match_score, Segment, view_to_file, best_local_file, search_pattern } from "../shared/sourceMap";

test("fields survive encoding", () => {
  const text = "100% a\tb\nMüller €";
  assert.equal(decode_field(encode_field(text)), text);
  assert.equal(encode_command(3, "EVAL", ["A\tB"]), "3\tEVAL\tA%09B\n");
});

test("lines that are not part of the protocol are ignored", () => {
  assert.equal(parse_line("CPC1221: Job submitted"), undefined);
  assert.equal(parse_line("R\tx\tOK"), undefined);
  assert.deepEqual(parse_line("R\t4\tERR\tCPF0001\ttext\r"), { kind: "answer", id: 4, ok: false, fields: ["CPF0001", "text"] });
});

test("names can't add CL or shell code", () => {
  assert.equal(qualified_name("mylib/ord#1", "program"), "MYLIB/ORD#1");
  for (const bad of ["MYLIB", "MYLIB/A B", "MYLIB/PGM) CMD(X", "MYLIB/TOOLONGNAME1", "A/B/C", "MYLIB/A'B", 5])
    assert.throws(() => qualified_name(bad, "program"));
  assert.equal(job_name(" 123456/me/qpadev0001 "), "123456/ME/QPADEV0001");
  assert.throws(() => job_name("12345/ME/X"));
  assert.throws(() => host_command("A'; rm -rf /"));
  assert.equal(host_command("idebugger"), "/QOpenSys/usr/bin/system -bs 'CALL PGM(IDEBUGGER/IDBG) PARM('\\''IDEBUGGER'\\'')'");
});

test("the job name is found in every language", () => {
  assert.equal(find_job_name("Job 123456/ANDREAS/ORDERS wurde an Jobwarteschlange QUSRNOMAX in Bibliothek QSYS übergeben."), "123456/ANDREAS/ORDERS");
  assert.equal(find_job_name("nothing"), undefined);
});

const segments: Segment[] = [
  { file: "A", first_line: 1, count: 3 },
  { file: "B", first_line: 1, count: 2 },
  { file: "A", first_line: 4, count: 7 },
];

test("lines are mapped through copybooks", () => {
  assert.deepEqual(view_to_file(segments, 3), { file: "A", line: 3 });
  assert.deepEqual(view_to_file(segments, 5), { file: "B", line: 2 });
  assert.deepEqual(view_to_file(segments, 6), { file: "A", line: 4 });
  for (let line = 1; line <= 10; line++)
    assert.deepEqual(view_to_file(segments, file_to_view(segments, "A", line)!), { file: "A", line });
  assert.equal(file_to_view(segments, "A", 11), undefined);
  assert.equal(file_to_view([{ file: "A", first_line: 1, count: 2 }, { file: "A", first_line: 6, count: 2 }], "A", 4), 3);
  assert.deepEqual(view_to_file([], 7), { file: "", line: 7 });
});

test("sources are matched by path", () => {
  assert.equal(match_score("member:/TESTLIB/QRPGLESRC/ORDERS.RPGLE", "TESTLIB/QRPGLESRC/ORDERS"), 3);
  assert.equal(match_score("member:/TESTLIB/QRPGLESRC/ORDERS.RPGLE?readonly=true", "TESTLIB/QRPGLESRC/ORDERS"), 3);
  assert.equal(match_score("c:\\work\\src\\orders.sqlrpgle.pgm", "/home/me/build/src/orders.sqlrpgle.pgm"), 2);
  assert.equal(match_score("/work/src/customer.rpgle", "TESTLIB/QRPGLESRC/ORDERS"), 0);
});

test("jobs are sorted for the list", () => {
  const row = (JOB_NAME: unknown, JOB_TYPE: string, FUNCTION: unknown = null) =>
    ({ JOB_NAME, JOB_TYPE, JOB_STATUS: "DSPW", SUBSYSTEM: "QINTER", FUNCTION_TYPE: FUNCTION === null ? null : "PGM", FUNCTION });
  const jobs = to_active_jobs([
    row("100001/ANNA/NIGHTRUN", "BCH"), row("100002/BEN/QPADEV0001", "INT", "ORDERS    "), row("100003/ANNA/QPADEV0002", "INT"), row(null, "INT"),
  ]);
  assert.deepEqual(jobs.map(entry => entry.job), ["100003/ANNA/QPADEV0002", "100002/BEN/QPADEV0001", "100001/ANNA/NIGHTRUN"]);
  assert.deepEqual(jobs.map(entry => entry.function), ["", "PGM-ORDERS", ""]);
  assert.deepEqual(jobs.map(entry => entry.interactive), [true, true, false]);
});

test("the local file of a source is found", () => {
  const ifs = "/home/me/build/src/mylib/qrpglesrc/logger.sqlrpgle.srvpgm";
  const local = "/work/shop/src/mylib/qrpglesrc/logger.sqlrpgle.srvpgm";
  const other = "/work/shop/src/other/qrpglesrc/logger.sqlrpgle.srvpgm";
  const copybook = "/work/shop/src/mylib/qcpysrc/logger.rpgle.cpy";
  assert.deepEqual(best_local_file(ifs, [copybook, other, local]), { path: local });
  assert.deepEqual(best_local_file(ifs, [copybook]), {});
  assert.deepEqual(best_local_file(ifs, ["c:\\shop\\LOGGER.SQLRPGLE.SRVPGM"]), { path: "c:\\shop\\LOGGER.SQLRPGLE.SRVPGM" });
  // Two files match equally well: no guess
  assert.deepEqual(best_local_file(ifs, [local, "/work/copy/src/mylib/qrpglesrc/logger.sqlrpgle.srvpgm"]), { ambiguous: true });
  // A member has no extension, so its source file must match as well
  assert.deepEqual(best_local_file("MYLIB/QRPGLESRC/LOGGER", [copybook, local]), { path: local });
  assert.deepEqual(best_local_file("MYLIB/QRPGLESRC/LOGGER", [copybook, "/work/logger.txt"]), {});
  assert.deepEqual(best_local_file("", [local]), {});
});

test("the search pattern ignores upper and lower case", () => {
  assert.equal(search_pattern("/src/log1.rpgle"), "**/[lL][oO][gG]1.[rR][pP][gG][lL][eE]");
  assert.equal(search_pattern("MYLIB/QRPGLESRC/A#[1"), "**/{[aA]#?1,[aA]#?1.*}");
});

test("condition of a service entry point", async () => {
  assert.deepEqual(parse_condition(" ORDER.ID >= 10 "), { left: "ORDER.ID", operator: ">=", right: "10" });
  assert.deepEqual(parse_condition("NAME <> 'a = ''b'''"), { left: "NAME", operator: "<>", right: "'a = ''b'''" });
  for (const wrong of ["", "COUNT", "= 5", "A = 'x", "A == 5", "A = B = C", "A = 1 AND", "AND A = 1", "A = 1 OR (B = 2", "A = 1 AND OR B = 2", "()", "(A) AND B = 1"])
    assert.throws(() => parse_condition(wrong), /needs comparisons/, wrong);
  // AND binds stronger than OR. An index and a text are not part of the structure.
  for (const wrong of ["NOT (A = 1)", "not(A = 1) AND B = 2", "*NOT A = 1", "B = 2 OR NOT A = 1"])
    assert.throws(() => parse_condition(wrong), /NOT is not possible/, wrong);
  for (const wrong of ["TAB(A = 1)", "!(A = 1)", "A) = (1"])
    assert.throws(() => parse_condition(wrong), /needs comparisons/, wrong);
  assert.deepEqual(parse_condition("NOTE = 1"), { left: "NOTE", operator: "=", right: "1" });
  const both = parse_condition("tab(i) = 1 or (A = 'x OR (y' OR B<2)and C > 3");
  assert.deepEqual(both, { join: "OR", parts: [
    { left: "tab(i)", operator: "=", right: "1" },
    { join: "AND", parts: [
      { join: "OR", parts: [{ left: "A", operator: "=", right: "'x OR (y'" }, { left: "B", operator: "<", right: "2" }] },
      { left: "C", operator: ">", right: "3" },
    ] },
  ] });
  assert.deepEqual(parse_condition("ORDER = 5 AND FORAND = 1"), { join: "AND", parts: [{ left: "ORDER", operator: "=", right: "5" }, { left: "FORAND", operator: "=", right: "1" }] });
  assert.deepEqual(parse_condition("(A = 1)"), { left: "A", operator: "=", right: "1" });
  assert.deepEqual(parse_condition("(A + B) * 2 = (C)"), { left: "(A + B) * 2", operator: "=", right: "(C)" });
  const read: string[] = [];
  const check = (text: string) => check_condition(parse_condition(text), async name => { read.push(name); return { A: "1", B: "0005.", C: "x  " }[name] ?? ""; });
  assert.ok(await check("A = 1 AND B = 5 AND C = 'x'"));
  assert.ok(await check("A = 2 AND B = 5 OR C = 'x'"));
  assert.ok(!await check("A = 2 AND (B = 5 OR C = 'x')"));
  // Only what is needed is read
  assert.deepEqual(read, ["A", "B", "C", "A", "C", "A"]);
  assert.equal(literal_value("'it''s'"), "it's");
  assert.equal(literal_value("-1.5"), "-1.5");
  assert.equal(literal_value("*on"), "1");
  assert.equal(literal_value("COUNT"), undefined);
  assert.ok(compare("00005.", "=", "5"));
  assert.ok(compare("9", "<", "10"));
  assert.ok(compare("ABC", "=", "ABC  "));
  assert.ok(!compare("", "=", "0"));
  // Text in quotes is never a number
  assert.ok(is_text("'01'") && !is_text("01"));
  assert.ok(!compare("1", "=", "01", true));
  assert.ok(!compare("9", "<", "10", true));
  // C has other operators
  assert.equal(debugger_condition("count = 5", "rpgle"), "count = 5");
  assert.equal(debugger_condition("count = 5", "c"), "count == 5");
  assert.equal(debugger_condition("a <> 5 && b=1", "cpp"), "a != 5 && b==1");
  assert.equal(debugger_condition("(a = 5) and b = ' and ' OR order = 1", "c"), "(a == 5) && b == ' and ' || order == 1");
  assert.equal(debugger_condition("a = 5 AND b = 1", "rpgle"), "a = 5 AND b = 1");
  for (const same of ["a == 5", "a != 5", "a >= 5 || b <= 3", "c == '='", "s == \"a = \\\"b\""])
    assert.equal(debugger_condition(same, "c"), same);
});

test("variables as a tree", () => {
  const variables = [["LOCAL", "SCALAR", "11", "", "INFO.SUB.CODE"], ["LOCAL", "ARRAY", "6", "1:4,0:2", "INFO.LIST"], ["GLOBAL", "SCALAR", "7", "", "COUNT"]]
    .map(parse_variable);
  assert.deepEqual(variables[1].dimensions, [[1, 4], [0, 2]]);
  assert.deepEqual(tree_level(variables, "").map(node => [node.label, node.variable?.type]), [["COUNT", 7], ["INFO", undefined]]);
  assert.deepEqual(tree_level(variables, "INFO").map(node => node.path), ["INFO.LIST", "INFO.SUB"]);
  assert.equal(debug_name("REC.CUSTOMER.NAME", "cblle"), "NAME OF CUSTOMER OF REC");
  assert.equal(debug_name("REC.NAME", "rpgle"), "REC.NAME");
  assert.deepEqual(field_labels(["LINES.ITEM(2)", "LINES.PART(2,3)", "LINES.PART(2,4)"], "LINES", true), ["ITEM", "PART(3)", "PART(4)"]);
  assert.deepEqual(field_labels(["ITEM OF LINES(2)"], "LINES", true), ["ITEM"]);
  // Not an element: without the index, all would look the same
  assert.deepEqual(field_labels(["TAB(1)", "TAB(2)"], "tab", false), ["TAB(1)", "TAB(2)"]);
  assert.deepEqual(field_labels(["ITEM OF LINES(1)", "ITEM OF LINES(2)"], "LINES", false), ["ITEM(1)", "ITEM(2)"]);
  assert.deepEqual(field_labels(["ID OF A OF REC", "ID OF B OF REC"], "REC", false), ["ID OF A OF REC", "ID OF B OF REC"]);
  assert.equal(quote("it's"), "'it''s'");
  assert.equal(quote("'x'"), "'x'");
});

test("names of variables in C", () => {
  assert.equal(element_name("grid", [1, 2], true), "grid[1][2]");
  assert.equal(element_name("TAB", [1, 2], false), "TAB(1,2)");
  assert.equal(structure_path("*item", ["(*item).id", "(*item).pos.x"]), "(*item)");
  assert.equal(structure_path("order.pos", ["order.pos.x"]), "order.pos");
  // The target of a pointer outlives the procedure, so it isn't a local variable
  assert.deepEqual(["one.id", "(items[1]).id", "*p", "item->id", "(*item).id"].map(name => base_name(name, "c")), ["one", "items", undefined, undefined, undefined]);
  assert.deepEqual(["rec.id", "tab(3)", "tab(3).x"].map(name => base_name(name, "rpgle")), ["REC", "TAB", "TAB"]);
  assert.equal(base_name("ITEM OF LINES OF ORDER(2)", "cblle"), "ORDER");
  assert.equal(base_name("&NAME", "clle"), "&NAME");
});

test("global variables in a C source", () => {
  assert.deepEqual(global_names(`
    #include <stdio.h>
    #define MAX(a, b) \\
      int not_this;
    /* int comment; */ // int comment2;
    static int total = 5, *pointer, list[3] = { 1, 2, 3 };
    const char *text = "int quoted;", c = ';';
    typedef struct item { int id; } item_t;
    struct point { int x; } origin = { 1 }, target;
    struct point;
    extern int printf(const char *format, ...);
    extern "C" {
      int in_c;
      int add(int a, int b) { int local; return a; }
    }
    static int work(item_t *item)
    {
      int local2 = '{';
      for (;;) { }
    }
    namespace shop { int stock = 3; namespace { int inner; } struct box { int x; } first; }
    std::map<int, char> lookup;
    item_t after;
  `), ["total", "pointer", "list", "text", "c", "origin", "target", "point", "in_c", "shop::stock", "shop::inner", "shop::first", "lookup", "after"]);
});

test("version of the host program", () => {
  const source = readFileSync(path.join(__dirname, "../../host/idbg.c"), "utf8");
  assert.equal(/#define HOST_VERSION\s+"(.*)"/.exec(source)?.[1], HOST_VERSION);
  assert.equal(host_state([]), "missing");
  assert.equal(host_state([{ OBJTEXT: `i-debugger host program ${HOST_VERSION}  ` }]), "current");
  assert.equal(host_state([{ OBJTEXT: "i-debugger host program" }]), "outdated");
  assert.equal(host_state([{ OBJTEXT: "i-debugger host program 0.1.10" }]), "outdated");
  assert.equal(host_state([{ OBJTEXT: `i-debugger host program ${HOST_VERSION}.1` }]), "newer");
  assert.equal(host_state([{ OBJTEXT: "i-debugger host program 10.0" }]), "newer");
  assert.equal(host_state([{ OBJTEXT: null }]), "other program");
  assert.match(host_state_sql("mylib"), /'MYLIB', '\*PGM', 'IDBG'/);
  assert.throws(() => host_state_sql("A'B"));
  assert.throws(() => install_commands("MY LIB", "00ff"));
  assert.throws(() => install_commands("MYLIB", "../x"));
  assert.throws(() => install_commands("MYLIB", "00ff").write("../x"));
});

test("files of the host program", () => {
  const folder = path.join(__dirname, "../../host");
  const sources = readdirSync(folder).filter(file => /\.[ch]$/.test(file));
  assert.deepEqual([...sources, "build.sh"].sort(), [...HOST_FILES].sort());
  const main = readFileSync(path.join(folder, "idbg.c"), "utf8");
  for (const file of sources) {
    assert.ok(file === "idbg.c" || main.includes(`#include "${file}"`), file);
    // The compiler reads the source in ASCII. These characters are different in the EBCDIC code pages.
    const text = readFileSync(path.join(folder, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^#include.*$/gm, "");
    assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(text), `${file} is not ASCII`);
    for (const [literal] of text.matchAll(/"(?:\\.|[^"\\\n])*"/g))
      assert.doesNotMatch(literal.replace(/\\[0n"]/g, ""), /[[\]{}\\^~|#@$!]/, `${file}: ${literal}`);
  }
});

test("debug profiles", () => {
  const profiles = read_profiles({
    a: { configuration: { program: "L/A" }, breakpoints: [{ source: "a.rpgle", line: 5 }, { source: "both.rpgle", line: 1 }, { line: 3 }, { source: "x", line: 0 }], watch: ["COUNT", 5] },
    b: { configuration: {}, breakpoints: [{ source: "b.rpgle", line: 7 }, { source: "both.rpgle", line: 1, condition: "X = 1" }] },
    wrong: { breakpoints: [] },
    text: "x",
  });
  assert.deepEqual([...profiles.keys()], ["a", "b"]);
  assert.deepEqual(profiles.get("a")?.watch, ["COUNT"]);
  assert.equal(profiles.get("a")?.breakpoints.length, 2);
  assert.equal(read_profiles(undefined).size, 0);

  // From b to a: those of b go, also the one with another condition. The own one stays.
  const current = [{ source: "b.rpgle", line: 7 }, { source: "both.rpgle", line: 1, condition: "X = 1" }, { source: "own.rpgle", line: 2 }, { source: "a.rpgle", line: 5 }];
  assert.deepEqual(breakpoint_changes("a", profiles, current), {
    add: [{ source: "both.rpgle", line: 1 }],
    remove: [{ source: "b.rpgle", line: 7 }, { source: "both.rpgle", line: 1, condition: "X = 1" }],
  });
  // An unknown name must not remove the breakpoints of all profiles
  assert.deepEqual(breakpoint_changes("nix", profiles, current), { add: [], remove: [] });
  // The workspace has its own "a": nothing of the user's "a" is left in it
  const merged = merge_profiles({ a: { configuration: { program: "L/A", job: "x" } }, b: { configuration: {} } }, { a: { configuration: { program: "W/A" } } });
  assert.deepEqual([...merged.keys()], ["a", "b"]);
  assert.deepEqual(merged.get("a")?.configuration, { program: "W/A" });
  assert.equal(merge_profiles(undefined, undefined).size, 0);
  assert.deepEqual(saved_configuration({ type: "i-debugger", name: "n", request: "attach", job: "123456/A/B", program: "L/P", __sessionId: "x", watch: [], profile: "p" }),
    { request: "attach", job: "${command:pickJob}", program: "L/P" });
});

test("long values and expressions", () => {
  assert.deepEqual(join_values([["A", "1"], ["B", "x", "MORE"], ["B", "y", "MORE"], ["B", "z", "CUT"], ["C"]]),
    [["A", "1", ""], ["B", "xyz", "CUT"], ["C", "", ""]]);
  assert.equal(whole_value("A", [["A", "1", ""]]), "1");
  assert.throws(() => whole_value("B", [["B", "xyz", "CUT"]]), /B is too long/);
  assert.throws(() => whole_value("DS", [["A", "1"], ["B", "2"]]), /more than one value/);

  assert.deepEqual(expression_parts("COUNT"), ["COUNT"]);
  assert.deepEqual(expression_parts(""), [""]);
  const text = `${"x".repeat(499)}😀\n${"€".repeat(700)}`;
  const parts = expression_parts(text);
  assert.equal(parts.join(""), text);
  assert.equal(parts[0].endsWith("😀"), true);
  assert.ok(parts.every(part => Buffer.byteLength(part) <= 2000));
});

test("values of a data structure as a tree", () => {
  assert.deepEqual(["OUTER.LIST.CODE(2)", "FIELD OF GROUP OF REC(2)", "OUTER.DEEP OF INNER(1)", "COUNT"].map(value_path),
    ["OUTER.LIST.CODE(2)", "REC.GROUP.FIELD(2)", "OUTER.INNER.DEEP(1)", "COUNT"]);
  const names = ["OUTER.ID", "OUTER.INNER.NAME", "OUTER.INNER.DEEP(1)", "OUTER.INNER.DEEP(2)"];
  const level = (...path: string[]) => value_level(names, "OUTER", false, path).map(({ label, index, elements }) => [label, index, elements]);
  assert.deepEqual(level(), [["ID", 0, undefined], ["INNER", undefined, undefined]]);
  assert.deepEqual(level("INNER"), [["NAME", 1, undefined], ["DEEP", undefined, 2]]);
  assert.deepEqual(level("INNER", "DEEP"), [["(1)", 2, undefined], ["(2)", 3, undefined]]);
});

test("a name without the data structures around it", () => {
  const variables = ["REC.LINS", "REC.CUST.CITY", "OTHER.CUST.CITY", "CNT"].map(name => parse_variable(["GLOBAL", "SCALAR", "7", "", name]));
  assert.deepEqual(["lins", "LINS OF REC", "cnt", "rec.cust", "CUST", "NIX"].map(name => full_path(name, variables)),
    ["REC.LINS", "REC.LINS", "CNT", "REC.CUST", "CUST", "NIX"]);
});

test("assignments for text with another CCSID", () => {
  assert.deepEqual(encoded_assignments("U", "it's", 1208, 6), ["U = 'it''s  '"]);
  assert.deepEqual(encoded_assignments("U", "ü", 1208, 4), ["U = X'C3BC2020'"]);
  assert.deepEqual(encoded_assignments("U", "ab", 1208, 0), ["U = 'ab'"]);
  // In hexadecimal, a varying text would lose its length
  assert.deepEqual(encoded_assignments("U", "ü", 1208, 0), ["U = 'xx'", "%SUBSTR(U 1 2) = X'C3BC'"]);
  assert.deepEqual(encoded_assignments("U", "ü", 819, 3), ["U = 'ü  '"]);
  assert.throws(() => encoded_assignments("U", "üü", 1208, 3), /U has 3 bytes/);
  const parts = encoded_assignments("U", "", 1208, 5000);
  assert.deepEqual(parts.map(part => part.slice(0, 24)), ["%SUBSTR(U 1 3500) = '   ", "%SUBSTR(U 3501 1500) = '"]);
  assert.deepEqual(text_assignment(" DS.A(1) = 'x=''y' "), { name: "DS.A(1)", literal: "'x=''y'" });
  for (const other of ["A = B", "A = 5", "'A' = 'B'", "A <> 'B'", "A :X 2 = 'B'"])
    assert.equal(text_assignment(other), undefined, other);
});

test("names of an SQL routine", () => {
  const variables = sql_variables(listing_variables(`
    typedef struct { long OTHER; } NOT_A_BLOCK_T;
    typedef struct { long P_ID; short SQLP_I1; } PROC_T;
    typedef struct {
      long V_COUNT; short SQLP_I2;
      struct { short int LEN; char DAT[50]; }
      V_TEXT_T; short SQLP_I3;
      /***$$$ EXEC SQL } $$$***/
      char mixedCase[5]; short SQLP_I4;
      char SQLP_SQLSTATE[5]; unsigned SQLCursorOpen_0 :1;
    } SQLP_L2_T;
    typedef struct { long V_COUNT; short SQLP_I5; short AT_END; } F1_T;
    NOT_A_BLOCK_T NOT_A_BLOCK; PROC_T PROC; PROC_T * PROC_x; SQLP_L2_T SQLP_L2; SQLP_L2_T * SQLP_L2_x; F1_T F1; F1_T * F1_x;`))!;
  assert.deepEqual(variables.map(({ label, path, kind, size, indicator }) => [label, path, kind, size, indicator]), [
    ["P_ID", "PROC.P_ID", "number", 0, "PROC.SQLP_I1"],
    ["SQLP_L2.V_COUNT", "SQLP_L2.V_COUNT", "number", 0, "SQLP_L2.SQLP_I2"],
    ["V_TEXT_T", "SQLP_L2.V_TEXT_T", "varchar", 50, "SQLP_L2.SQLP_I3"],
    ["mixedCase", "SQLP_L2.mixedCase", "char", 5, "SQLP_L2.SQLP_I4"],
    ["SQLSTATE", "SQLP_L2.SQLP_SQLSTATE", "char", 5, undefined],
    ["F1.V_COUNT", "F1.V_COUNT", "number", 0, "F1.SQLP_I5"]]);
  assert.equal(resolve_sql_names("p_id = 5 AND f1.v_count <> 'p_id' OR %abs(P_ID) > 1.5e3", variables),
    "PROC.P_ID = 5 AND F1.V_COUNT <> 'p_id' OR %abs(PROC.P_ID) > 1.5e3");
  assert.equal(resolve_sql_names("SQLP_L2.V_TEXT_T.LEN + argc", variables), "SQLP_L2.V_TEXT_T.LEN + argc");
  assert.equal(find_sql_variable('"mixedCase"', variables)?.path, "SQLP_L2.mixedCase");
  assert.equal(find_sql_variable('"p_id"', variables), undefined);
  assert.throws(() => resolve_sql_names("V_COUNT = 1", variables), /Use SQLP_L2.V_COUNT or F1.V_COUNT/);
  // Any other C program
  assert.equal(sql_variables(listing_variables("typedef struct { long a; } X_T; X_T X; X_T * X_x;")), undefined);
});
