import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { HOST_FILES, HOST_VERSION, host_checksum, host_check_command, host_state, host_state_sql, install_commands, is_not_authorized } from "../shared/hostProgram";
import { change_setting, profile_settings, split_list } from "../shared/profileSettings";
import { breakpoint_changes, free_name, merge_profiles, read_profiles, saved_configuration, start_watches, with_profile, with_watches } from "../shared/profiles";
import { check_condition, compare, condition_operands, debugger_condition, host_checks, host_comparison, host_hit_condition, is_assignment, is_text, literal_value, parse_condition, parse_hit_condition, check_sql_quotes, is_own_check } from "../shared/condition";
import { global_names } from "../shared/cSource";
import { blocks_at, check_sql_names, find_sql_variable, listing_ccsids, listing_variables, mark_nearest, resolve_sql_names, sql_checks, sql_condition, sql_variables } from "../shared/sqlRoutine";
import { decimal_format, is_number, is_same_packed, packed, packed_bytes } from "../shared/decimal";
import { element_of, nested_expression, HOVER_NAMES, hover_range, assignment_groups, base_name, debug_name, element_name, c_text_assignment, completions, is_address, is_hover_name, length_bytes, length_field, log_text, other_character, part_assignments, readable_start, single_literal, text_capacity, text_part, text_units, field_labels, full_path, value_level, value_path, text_assignment, parse_variable, quote, structure_path, tree_level, expression_parts, join_values, whole_value } from "../shared/variables";
import { test } from "node:test";
import { copy_members, file_names, opm_names, opm_variables } from "../shared/opmSource";
import { table_counters } from "../shared/cobolSource";
import { ccsid_number, find_job_name, host_command, job_name, qualified_name } from "../shared/names";
import { call_stack_sql, inquiry_sql, lost_debugging_sql, other_programs, possible_replies, reply_command, reply_problem, to_active_jobs, to_called_programs, to_inquiry, valid_replies_sql, waiting_message, waiting_message_sql } from "../shared/jobs";
import { is_embedded_sql, is_sql_path, SqlFile } from "../shared/sqlSource";
import { SQL_FILE, SQL_VIEWS } from "./sqlViews";
import { decode_field, encode_command, encode_field, parse_line } from "../shared/protocol";
import { debug_source, debug_source_query, file_to_view, find_debug_view, is_full_match, is_same_source, is_precompiler_source, match_score, member_or_path, next_reference, source_reference, Segment, view_to_file, best_local_file, search_pattern } from "../shared/sourceMap";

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
  assert.equal(host_command("idebugger"), "/QOpenSys/usr/bin/env -i QIBM_MULTI_THREADED=N /QOpenSys/usr/bin/system -ebs 'CALL PGM(IDEBUGGER/IDBG) PARM('\\''IDEBUGGER'\\'')'");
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
  assert.equal(is_full_match("member:/TESTLIB/QRPGLESRC/ORDERS.RPGLE?readonly=true", "TESTLIB/QRPGLESRC/ORDERS"), true);
  assert.equal(is_full_match("src/orders.rpgle", "/home/me/build/src/orders.rpgle"), true);
  assert.equal(is_full_match("/work/src/orders.rpgle", "/home/me/build/src/orders.rpgle"), false);
});

test("sources with the same name and another extension are different", () => {
  assert.equal(match_score("/work/src/order.h", "/home/me/src/order.c"), 0);
  assert.equal(is_full_match("/work/src/order.h", "/work/src/order.c"), false);
  assert.equal(match_score("/work/src/orders.rpgleinc", "/home/me/src/orders.rpgle"), 0);
  assert.equal(match_score("/work/src/Order.C", "/home/me/src/order.c"), 2);
  // Members have no extension on IBM i, but a name can have a period
  assert.equal(match_score("/work/qcsrc/order.sqlc.pgm", "TESTLIB/QCSRC/ORDER"), 2);
  assert.equal(match_score("member:/TESTLIB/QCSRC/ORDER.A.C", "TESTLIB/QCSRC/ORDER.A"), 3);
  assert.equal(match_score("member:/TESTLIB/QCSRC/ORDER.A.C", "TESTLIB/QCSRC/ORDER.B"), 0);
  assert.equal(match_score("member:/TESTLIB/QCSRC/ORDERS.C", "TESTLIB/QCSRC/ORDER"), 0);
});

test("special characters in the path of a source", () => {
  assert.equal(match_score("member:/TESTLIB/QRPGLESRC/ORD%231.RPGLE", "TESTLIB/QRPGLESRC/ORD#1"), 3);
  assert.equal(match_score("member:/TESTLIB/QRPGLESRC/ORD%232.RPGLE", "TESTLIB/QRPGLESRC/ORD#1"), 0);
  assert.equal(match_score("member:/LIB%231/QRPGLESRC/%23%40%24.RPGLE?readonly=true", "LIB#1/QRPGLESRC/#@$"), 3);
  assert.equal(match_score("/home/me/c#projects/src/orders.rpgle", "/home/me/c#projects/src/orders.rpgle"), 5);
  assert.equal(match_score("c:\\c#\\100%25\\orders.rpgle", "/x/c#/100%25/orders.rpgle"), 3);
  assert.deepEqual(best_local_file("/home/me/src/ord#1.rpgle", ["vscode-vfs://host/work/src/ord%231.rpgle"]), { path: "vscode-vfs://host/work/src/ord%231.rpgle" });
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

test("job log: the question whether IBM i has ended the debugging", () => {
  const sql = lost_debugging_sql("123456/me/orders", 7.2);
  assert.match(sql, /JOBLOG_INFO\('123456\/ME\/ORDERS'\)/);
  assert.match(sql, /'CPF1965'.* - 8 SECONDS/);
  assert.throws(() => lost_debugging_sql("123456/ME/A')) --", 1));
});

test("the call stack of a job: its own programs, the active one first", () => {
  type Entry = [string, string | null, string | null, (string | null)[], string?];
  const rows = (...entries: Entry[]) => entries.flatMap(([name, procedure, statement, types, type = "ILE"], i) => types.map(object => {
    const [library, program] = name.split("/");
    return { ORDINAL_POSITION: i + 2, ENTRY_TYPE: type, PROGRAM_LIBRARY_NAME: library, PROGRAM_NAME: program, PROCEDURE_NAME: procedure, STATEMENT_IDENTIFIERS: statement, OBJTYPE: object };
  }));
  const short = (...entries: Entry[]) => to_called_programs(rows(...entries))
    .map(({ name, is_service_program, procedure, statement }) => `${name}${is_service_program ? " (service program)" : ""} ${procedure} ${statement}`.trim());
  // As seen on 7.5
  assert.deepEqual(short(["L/MWR", "_QRNP_PEP_MWR", null, ["*PGM"]], ["L/MWR", "MWR", "0000000008", ["*PGM"]], ["L/MWS", "ASK", "0000000010", ["*SRVPGM"]]),
    ["L/MWS (service program) ASK 10", "L/MWR MWR 8"]);
  assert.deepEqual(short(["L/MWO", null, "0000000300", ["*PGM"], "OPM"], ["L/MWC", "_CL_PEP", null, ["*PGM"]], ["L/MWC", "MWC", "0000000400", ["*PGM"]]),
    ["L/MWC MWC 400", "L/MWO  300"]);
  // A program and a service program with the same name: the program entry procedure tells which one it is
  const both = ["*PGM", "*SRVPGM"];
  assert.deepEqual(short(["L/A", "_C_pep", null, both], ["L/A", "main", "3", both], ["L/B", "x", "4", ["*SRVPGM"]], ["L/A", "sub", "5", both]),
    ["L/A (service program) sub 5", "L/B (service program) x 4", "L/A main 3"]);
  // The type can't be read. Without an entry procedure, it is not known
  assert.deepEqual(short(["L/A", "_CL_PEP", null, [null]], ["L/A", "A", "3", [null]], ["L/B", "x", "4", [null]]), ["L/A A 3"]);
  // Called twice: the later call counts
  assert.deepEqual(short(["L/A", "A", "1", ["*PGM"]], ["L/B", "B", "2", ["*PGM"]], ["L/A", "A", "7", ["*PGM"]]), ["L/A A 7", "L/B B 2"]);
  assert.deepEqual(short(["/A", "A", "1", ["*PGM"]]), []);
  assert.deepEqual(to_called_programs([]), []);
});

test("the other programs of a call stack: STRDBG accepts 20 of each type", () => {
  const entries = (count: number, is_service_program: boolean) => Array.from({ length: count }, (_, i) => ({ name: `L/${is_service_program ? "S" : "P"}${i}`, is_service_program, procedure: "", statement: "" }));
  assert.deepEqual(other_programs(entries(1, false), "L/P0"), {});
  assert.deepEqual(other_programs([...entries(2, false), ...entries(1, true)], " l/p0 "), { additionalPrograms: ["L/P1"], servicePrograms: ["L/S0"] });
  const { additionalPrograms = [], servicePrograms = [] } = other_programs([...entries(30, false), ...entries(30, true)], "L/P25");
  // With the program itself, there are 20. The last called ones come first
  assert.deepEqual([additionalPrograms.length, additionalPrograms[0], additionalPrograms[18]], [19, "L/P0", "L/P18"]);
  assert.deepEqual([servicePrograms.length, servicePrograms[19]], [20, "L/S19"]);
});

test("launch.json takes what is missing there from the debug profile", () => {
  const profile = { configuration: { request: "launch", program: "L/ORDERS", command: "CALL PGM(L/ORDERS) PARM('1')", jobQueue: "L/Q", updateProductionFiles: true, ccsid: 1141 }, breakpoints: [], watch: ["A"],
    breakOnChange: [{ variable: "B" }] };
  const base = { type: "i-debugger", name: "n", request: "launch", profile: "p" };
  const { request: _request, ...settings } = profile.configuration;
  assert.deepEqual(with_profile(base, profile), { ...base, ...settings, watch: ["A"], breakOnChange: [{ variable: "B" }] });
  // launch.json comes first. The same when it is done again, for example if the session is restarted
  const own = { ...base, program: "l/orders", updateProductionFiles: false, watch: ["X"], breakOnChange: [] };
  const merged = with_profile(own, profile);
  assert.deepEqual(merged, { ...settings, ...own });
  assert.deepEqual(with_profile(merged, profile), merged);
  // The command calls another program, or VS Code asks for the program later
  for (const program of ["L/OTHER", "${input:program}"])
    assert.equal("command" in with_profile({ ...base, program }, profile), false);

  // Another way to start
  const attach = { ...base, request: "attach", job: "${command:pickJob}" };
  assert.deepEqual(with_profile(attach, { ...profile, watch: [], breakOnChange: undefined }), { ...attach, program: "L/ORDERS", updateProductionFiles: true, ccsid: 1141 });
  const waits = { configuration: { request: "attach", program: "L/P", serviceEntryPoint: { user: "ME" } }, breakpoints: [], watch: [] };
  assert.equal("serviceEntryPoint" in with_profile(attach, waits), false);
  assert.deepEqual(with_profile({ ...base, request: "attach" }, waits), { ...base, ...waits.configuration });
  const active = { configuration: { request: "attach", program: "L/P", job: "${command:pickJob}", stopOnAttach: true }, breakpoints: [], watch: [] };
  assert.deepEqual(with_profile({ ...base, request: "attach", serviceEntryPoint: true }, active), { ...base, request: "attach", serviceEntryPoint: true, program: "L/P" });
});

test("queries about a job only accept its name", () => {
  for (const sql of [call_stack_sql, waiting_message_sql, (job: string) => inquiry_sql(job, true), (job: string) => inquiry_sql(job, false)]) {
    assert.match(sql("123456/me/orders"), /'123456\/ME\/ORDERS'/);
    assert.throws(() => sql("123456/ME/A')) --"));
  }
  assert.equal(waiting_message([{ MESSAGE_ID: "RNQ0102", MESSAGE_TEXT: "Attempt to divide by zero " }]), "RNQ0102: Attempt to divide by zero");
  assert.equal(waiting_message([{ MESSAGE_ID: null, MESSAGE_TEXT: "Go on?" }]), "Go on?");
  assert.equal(waiting_message([]), undefined);
});

/** As QSYS2.MESSAGE_QUEUE_INFO returns it on 7.5 */
const INQUIRY = { MESSAGE_QUEUE_LIBRARY: "QSYS", MESSAGE_QUEUE_NAME: "QSYSOPR", MESSAGE_KEY: "00009CB0", MESSAGE_ID: "RNQ0102", MESSAGE_TEXT: "Attempt to divide by zero (C G D F).",
  MESSAGE_FILE_LIBRARY: "QSYS", MESSAGE_FILE_NAME: "QRNXMSG", MESSAGE_SECOND_LEVEL_TEXT: "&N Cause . . . . . :   RPG procedure A in program L/A at statement 6 tried to divide by zero. &N Possible choices"
    + " for replying to message . . . . . . . . . . . . . . . :   &B D -- Obtain RPG formatted dump. &B S -- Obtain system dump. &B G -- Continue processing at *GETIN. &B C -- Cancel. &B F -- Obtain full formatted dump." };

test("the message that a job waits for, and its answers", () => {
  const inquiry = to_inquiry([INQUIRY])!;
  assert.deepEqual([inquiry.queue, inquiry.key, inquiry.message_file], ["QSYS/QSYSOPR", "00009CB0", "QSYS/QRNXMSG"]);
  assert.match(inquiry_sql("123456/me/orders", false), /MESSAGE_QUEUE_NAME IN \('QSYSOPR', 'ME'\)/);
  assert.match(valid_replies_sql(inquiry), /MESSAGE_FILE_LIBRARY = 'QSYS' AND MESSAGE_FILE = 'QRNXMSG' AND MESSAGE_ID = 'RNQ0102'/);

  // The list of the message description counts, each entry has 32 characters
  const VALID_REPLY_VALUES = ["D", "S", "G", "C", "F"].map(value => value.padEnd(32)).join(" ");
  const replies = possible_replies([{ DEFAULT_REPLY: "D", VALID_REPLY_VALUES }], inquiry.help);
  assert.deepEqual(replies.map(({ value, meaning, is_default }) => [value, meaning, is_default]), [["D", "Obtain RPG formatted dump.", true], ["S", "Obtain system dump.", false],
    ["G", "Continue processing at *GETIN.", false], ["C", "Cancel.", false], ["F", "Obtain full formatted dump.", false]]);
  // It can't be read: those that the message explains
  assert.deepEqual(possible_replies([], inquiry.help).map(({ value }) => value), ["D", "S", "G", "C", "F"]);
  assert.deepEqual(possible_replies([{ DEFAULT_REPLY: null, VALID_REPLY_VALUES: null }], ""), []);

  assert.equal(reply_command(inquiry, "C"), "SNDRPY MSGKEY(X'00009CB0') MSGQ(QSYS/QSYSOPR) RPY('C') RMV(*NO)");
  assert.match(reply_command(inquiry, "it's') RMV(*YES"), / RPY\('it''s''\) RMV\(\*YES'\) RMV\(\*NO\)$/);
  assert.equal(reply_problem("x".repeat(132)), undefined);
  for (const reply of ["", "  ", "x".repeat(133), "a\nb"]) {
    assert.ok(reply_problem(reply));
    assert.throws(() => reply_command(inquiry, reply));
  }

  assert.equal(to_inquiry([]), undefined);
  // An immediate message has no message file
  assert.equal(to_inquiry([{ ...INQUIRY, MESSAGE_ID: null, MESSAGE_FILE_LIBRARY: null, MESSAGE_FILE_NAME: null }])!.message_file, "");
  assert.throws(() => to_inquiry([{ ...INQUIRY, MESSAGE_KEY: "X') --" }]), /no valid key/);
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
  for (const wrong of ["", "COUNT", "= 5", "A = 'x", "A = B = C", "A = 1 AND", "AND A = 1", "A = 1 OR (B = 2", "A = 1 AND OR B = 2", "()", "(A) AND B = 1"])
    assert.throws(() => parse_condition(wrong), /needs comparisons/, wrong);
  // AND binds stronger than OR. An index and a text are not part of the structure.
  assert.deepEqual(parse_condition("*NOT A == 1"), { left: "A", operator: "<>", right: "1" });
  for (const wrong of ["TAB(A = 1)", "A) = (1"])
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
  // Operators of other languages, as the extension understands them
  assert.equal(debugger_condition("a == 5 && !(b = 1 || c != 'x == y')", "rpgle"), "a = 5 AND (b <> 1 AND c = 'x == y')");
  assert.equal(debugger_condition("NOT (a = 5 OR b < 2)", "c"), "a != 5 && b >= 2");
  assert.equal(debugger_condition("NOT (a = 5)", "rpgle"), "NOT (a = 5)");
  assert.equal(debugger_condition("a == 5 && b", "rpgle"), "a == 5 && b");
  for (const same of ["a == 5", "s == \" NOT \"", "a != 5", "a >= 5 || b <= 3", "c == '='", "s == \"a = \\\"b\""])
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
  assert.deepEqual(field_labels(["LINES.ITEM(2)", "LINES.PART(2,3)", "LINES.PART(2,4)"], "LINES", 1), ["ITEM", "PART(3)", "PART(4)"]);
  assert.deepEqual(field_labels(["ITEM OF LINES(2)"], "LINES", 1), ["ITEM"]);
  // Not an element: without the index, all would look the same
  assert.deepEqual(field_labels(["TAB(1)", "TAB(2)"], "tab", 0), ["TAB(1)", "TAB(2)"]);
  assert.deepEqual(field_labels(["ITEM OF LINES(1)", "ITEM OF LINES(2)"], "LINES", 0), ["ITEM(1)", "ITEM(2)"]);
  assert.deepEqual(field_labels(["ID OF A OF REC", "ID OF B OF REC"], "REC", 0), ["ID OF A OF REC", "ID OF B OF REC"]);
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
  const state = (OBJTEXT: string | null) => host_state([{ OBJTEXT }], "4038471504");
  assert.equal(host_state([], "4038471504"), "missing");
  assert.equal(state(`i-debugger host program ${HOST_VERSION} 4038471504  `), "current");
  assert.equal(state(`i-debugger host program ${HOST_VERSION} 403847150`), "changed");
  // Built before there was a checksum
  assert.equal(state(`i-debugger host program ${HOST_VERSION}  `), "changed");
  // The version comes first
  assert.equal(state("i-debugger host program"), "outdated");
  assert.equal(state("i-debugger host program 0.1.10"), "outdated");
  assert.equal(state("i-debugger host program 0.1.10 4038471504"), "outdated");
  assert.equal(state(`i-debugger host program ${HOST_VERSION}.1`), "newer");
  assert.equal(state("i-debugger host program 10.0 4038471504"), "newer");
  assert.equal(state(null), "other program");
  assert.match(host_state_sql("mylib"), /'MYLIB', '\*PGM', 'IDBG'/);
  assert.throws(() => host_state_sql("A'B"));
  assert.equal(host_check_command("mylib"), "CHKOBJ OBJ(MYLIB/IDBG) OBJTYPE(*PGM) AUT(*USE)");
  assert.throws(() => host_check_command("A)B"));
  assert.ok(["CPF9802", "CPF9820", "CPF9821"].every(id => is_not_authorized(["CPD0001", id])));
  assert.ok(!is_not_authorized(["CPF9801", "CPF9810"]) && !is_not_authorized([]));
  assert.throws(() => install_commands("MY LIB", "00ff"));
  assert.throws(() => install_commands("MYLIB", "../x"));
  assert.throws(() => install_commands("MYLIB", "00ff").write("../x"));
});

test("the extension and build.sh have the same checksum", () => {
  // Values of the command cksum
  assert.equal(host_checksum([]), "4294967295");
  assert.equal(host_checksum([Buffer.from("abc")]), "1219131554");
  assert.equal(host_checksum([Buffer.from("a"), Buffer.from("bc")]), "1219131554");

  const folder = path.join(__dirname, "../../host");
  const files = HOST_FILES.map(file => readFileSync(path.join(folder, file)));
  const command = /^CHECKSUM=.*$/m.exec(files.at(-1)!.toString())![0];
  const checksum = execFileSync("sh", ["-c", `DIR=$1; ${command}; echo "$CHECKSUM"`, "sh", folder]).toString().trim();
  assert.equal(host_checksum(files), checksum);
  // IBM i cuts off the text of an object after 50 characters
  assert.ok(`i-debugger host program ${HOST_VERSION} 4294967295`.length <= 50);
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
  assert.deepEqual([free_name("A", ["B"]), free_name("A", ["A"]), free_name("A", ["A 2", "A"])], ["A", "A 2", "A 3"]);
  assert.deepEqual(saved_configuration({ type: "i-debugger", name: "n", request: "attach", job: "123456/A/B", program: "L/P", __sessionId: "x", __waitsFor: "", watch: [], profile: "p" }),
    { request: "attach", job: "${command:pickJob}", program: "L/P" });
});

test("the CCSID of a configuration", () => {
  assert.deepEqual([undefined, null, "", 37, "1141", " 65534 "].map(ccsid_number), ["", "", "", "37", "1141", "65534"]);
  for (const value of [0, -1, 1.5, 65535, "*JOB", " ", true, [37]])
    assert.throws(() => ccsid_number(value), /ccsid must be a number/);
  // It is kept in debug profiles and in the history
  const [profile] = read_profiles({ p: { configuration: saved_configuration({ name: "n", request: "launch", program: "L/P", ccsid: 1141 }) } }).values();
  assert.equal(profile.configuration.ccsid, 1141);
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
  const level = (...path: string[]) => value_level(names, "OUTER", 0, path).map(({ label, index, elements }) => [label, index, elements]);
  assert.deepEqual(level(), [["ID", 0, undefined], ["INNER", undefined, undefined]]);
  assert.deepEqual(level("INNER"), [["NAME", 1, undefined], ["DEEP", undefined, 2]]);
  assert.deepEqual(level("INNER", "DEEP"), [["(1)", 2, undefined], ["(2)", 3, undefined]]);
});

test("a name without the data structures around it", () => {
  const variables = ["REC.LINS", "REC.CUST.CITY", "OTHER.CUST.CITY", "CNT"].map(name => parse_variable(["GLOBAL", "SCALAR", "7", "", name]));
  assert.deepEqual(["lins", "LINS OF REC", "cnt", "rec.cust", "CUST", "NIX"].map(name => full_path(name, variables)),
    ["REC.LINS", "REC.LINS", "CNT", "REC.CUST", "CUST", "NIX"]);
});

test("assignments for texts", () => {
  const fixed = (ccsid: number) => ({ ccsid, is_varying: false });
  assert.equal(single_literal(text_units("it's", 0), 0), "'it''s'");
  assert.equal(single_literal(text_units("", 0), 0), undefined);
  assert.equal(single_literal(text_units("ü", 1208), 1208), undefined);
  assert.equal(single_literal(text_units("ü", 0), 0), "'ü'");
  assert.equal(single_literal(text_units("x".repeat(3501), 0), 0), undefined);
  assert.equal(single_literal(text_units("x".repeat(2001), 1208), 1208), undefined);
  // Only a few bytes at once in hexadecimal, and the text around them in quotes
  assert.deepEqual(part_assignments("U", text_units(`${"x".repeat(40)}漢${"y".repeat(40)}`, 1200), fixed(1200)),
    [`%SUBSTR(U 1 40) = '${"x".repeat(40)}'`, `%SUBSTR(U 41 16) = X'6F22${"0079".repeat(15)}'`, `%SUBSTR(U 57 25) = '${"y".repeat(25)}'`]);
  assert.deepEqual(part_assignments("U", text_units("ü".repeat(20), 1208), fixed(1208)).map(part => part.length), [21 + 64, 21 + 16]);
  // Bytes in UTF-8, 16 bit units in UCS-2
  assert.deepEqual(part_assignments("U", text_units("ab", 1200), { ccsid: 1200, is_varying: true }), ["%SUBSTR(U 1 2) = X'00610062'"]);
  assert.deepEqual(part_assignments("U", text_units("ab", 1200), fixed(1200)), ["%SUBSTR(U 1 2) = 'ab'"]);
  assert.deepEqual(part_assignments("U", text_units("aü", 1208), fixed(1208)), ["%SUBSTR(U 1 3) = X'61C3BC'"]);
  assert.deepEqual(part_assignments("U", text_units("a漢", 1200), fixed(1200), 5), ["%SUBSTR(U 5 2) = X'00616F22'"]);
  assert.deepEqual(part_assignments("U", text_units("ab'", 1208), fixed(1208)), ["%SUBSTR(U 1 3) = 'ab'''"]);
  assert.deepEqual(part_assignments("U", text_units("x".repeat(5000), 0), fixed(0)).map(part => part.slice(0, 21)), ["%SUBSTR(U 1 3500) = '", "%SUBSTR(U 3501 1500) "]);
  assert.equal(text_capacity({ is_varying: true, bytes: 42, ccsid: 1200 }), 20);
  assert.equal(text_capacity({ is_varying: true, bytes: 24, ccsid: 0 }, 4), 20);
  assert.equal(text_capacity({ is_varying: false, bytes: 20, ccsid: 1208 }), 20);
  // The first character is behind a length of 2 or 4 bytes
  assert.equal(other_character("000381828384", 0), "7E");
  assert.equal(other_character("000300610062", 1200), "FF61");
  assert.equal(length_bytes("000381828384", "00037E828384"), 2);
  assert.equal(length_bytes("000000038182", "00000003FC82"), 4);
  assert.equal(length_bytes("000300610062", "0003FF610062"), 2);
  assert.equal(length_bytes("000000030061", "00000003FF03"), 4);
  assert.deepEqual(assignment_groups(["a".repeat(50000), "b".repeat(9000), "c".repeat(2000), "d".repeat(70000), "e"]).map(group => group.map(text => text[0])),
    [["a", "b"], ["c"], ["d"], ["e"]]);
  assert.deepEqual(assignment_groups([]), []);
  assert.deepEqual(text_part("%SUBSTR(DS.A(1) 2 5)"), { name: "DS.A(1)", position: 2, length: 5 });
  assert.equal(text_part("NAME"), undefined);
  assert.deepEqual(c_text_assignment(String.raw`item.name[1] = "a\"b" `), { name: "item.name[1]", parts: ['a"b'] });
  const c_parts = (text: string) => c_text_assignment(`x = "${text}"`)?.parts;
  assert.deepEqual(c_parts(""), []);
  assert.deepEqual(c_parts(String.raw`a\nb\\n\'\?`), ["a", 0x15, "b\\n'?"]);
  assert.deepEqual(c_parts(String.raw`\0\101\x4Fg\t\r`), [0, 65, 0x4F, "g", 5, 13]);
  for (const wrong of [String.raw`\q`, String.raw`\xg`, String.raw`\x100`, String.raw`\777`])
    assert.throws(() => c_parts(wrong), /is not a valid character in C/);
  assert.equal(c_text_assignment("a == \"b\""), undefined);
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

test("what the host program can check of a condition", async () => {
  const checks = async (text: string) => (await host_checks(parse_condition(text), async comparison => host_comparison(comparison)))?.checks.join(" ");
  assert.equal(await checks("A = 1"), "EQ A N 1");
  assert.equal(await checks("5 < A"), "GT A N 5");
  assert.equal(await checks("'x' <> A"), "NE A T x");
  assert.equal(await checks("*ON = A"), "EQ A N 1");
  assert.equal(await checks("A >= B"), "GE A V B");
  for (const nothing of ["1 = 1", "A :X = 1", "A = B :X", "A IS NULL", "A = 1 OR B IS NULL", "A IS NULL AND B IS NULL"])
    assert.equal(await checks(nothing), undefined, nothing);
  // With AND, one part is enough
  assert.equal(await checks("A IS NULL AND B = 1"), "EQ B N 1");
  assert.equal(await checks("A > 'x' AND 'x' >= B"), "GT A T x LE B T x AND");
  assert.deepEqual(host_comparison({ left: "'x'", operator: "<", right: "*A" }, ":s 5"), ["GT", "*A :s 5", "T", "x"]);
  assert.equal(await checks("A = 1 AND B = 2 AND C = 3"), "EQ A N 1 EQ B N 2 AND EQ C N 3 AND");
  assert.equal(await checks("A = 1 OR (B = 2 AND C IS NULL)"), "EQ A N 1 EQ B N 2 OR");

  // All of it, so the host program also knows which changes meet it
  const is_complete = async (text: string) => (await host_checks(parse_condition(text), async comparison => host_comparison(comparison)))?.is_complete;
  for (const [text, all] of [["A = 1", true], ["A = 1 AND B = 2 OR C = 3", true], ["A = 1 AND C IS NULL", false], ["A = 1 OR (B = 2 AND C IS NULL)", false],
    ["(A = 1 AND C IS NULL) AND B = 2", false]] as const)
    assert.equal(await is_complete(text), all, text);

  // It never rules out what the condition accepts
  const values: Record<string, string>[] = [];
  for (const A of ["1", "2"]) for (const B of ["1", "2"]) for (const C of ["a", "z"]) values.push({ A, B, C });
  const comparisons = ["A = 1", "B <> A", "C > 'm'", "2 > B", "D IS NULL"];
  for (const a of comparisons) for (const b of comparisons) for (const c of comparisons) for (const text of [`${a} AND ${b} OR ${c}`, `NOT (${a} OR ${b}) AND ${c}`, `${a} AND (${b} OR NOT (${c}))`]) {
    const found = await host_checks(parse_condition(text), async comparison => host_comparison(comparison));
    const wanted = found?.checks;
    for (const value of values) {
      const stack: boolean[] = [];
      for (let i = 0; i < (wanted?.length ?? 0);) {
        if (wanted![i] === "AND" || wanted![i] === "OR") {
          const [right, left] = [stack.pop()!, stack.pop()!];
          stack.push(wanted![i++] === "AND" ? left && right : left || right);
          continue;
        }
        const [operator, left, kind, right] = wanted!.slice(i, i += 4);
        stack.push(compare(value[left], { EQ: "=", NE: "<>", LT: "<", GT: ">", LE: "<=", GE: ">=" }[operator]!, kind === "V" ? value[right] : right, kind === "T"));
      }
      const is_met = await check_condition(parse_condition(text), async name => value[name]);
      assert.ok(!is_met || !wanted || stack.length === 1 && stack[0], `${text} ${JSON.stringify(value)} ${wanted}`);
      assert.ok(is_met || !found?.is_complete || !stack[0], `${text} ${JSON.stringify(value)} ${wanted}`);
    }
  }
});

test("SQL: the CCSIDs in a listing", () => {
  const ccsids = listing_ccsids([
    "       /***$$$", "       EXEC SQL DECLARE :SQLX.PU VARIABLE CCSID 1208", "       $$$***/", "       EXEC SQL DECLARE :*SQLX_x.PU VARIABLE CCSID 1208",
    "       EXEC SQL DECLARE :SQLP_L2.VB VARIABLE FOR BIT DATA", "       EXEC SQL DECLARE :SQLP_L2.\u00c4_$1 VARIABLE CCSID 37"].join("\n"));
  assert.deepEqual([...ccsids], [["SQLX.PU", 1208], ["SQLP_L2.\u00c4_$1", 37]]);
});

test("what the host program can check of a condition in SQL", () => {
  const variable = (name: string, kind: "number" | "varchar" | "char" | "other", indicator?: string) => ({ label: name, name, block: "L2", path: `L2.${name}`, kind, size: 10, indicator, type: 7 });
  const variables = [variable("A", "number", "L2.I1"), variable("B", "number"), variable("T", "varchar", "L2.I3"), variable("C", "char"), variable("O", "other"), { ...variable("LONG", "char"), size: 100_000 }];
  const checks = (text: string, changed = "") => sql_checks(parse_condition(text) as any, variables, changed)?.join(" ");
  assert.equal(checks("A = 5"), "GE L2.I1 N 0 EQ L2.A N 5 AND");
  assert.equal(checks("b < a"), "GE L2.I1 N 0 LT L2.B V L2.A AND");
  assert.equal(checks("B = 5"), "EQ L2.B N 5");
  // The indicator is set after the value
  assert.equal(checks("A = 5", "L2.A"), "EQ L2.A N 5");
  assert.equal(checks("A IS NULL"), "LT L2.I1 N 0");
  assert.equal(checks("T IS NOT NULL"), "GE L2.I3 N 0");
  for (const nothing of ["A IS NULL", "A IS NOT NULL"])
    assert.equal(checks(nothing, "L2.A"), undefined);
  // Only the current length of a text, as in the extension
  assert.equal(checks("T = 'x'"), "GE L2.I3 N 0 SIZE L2.T.LEN 10 EQ *L2.T.DAT :s T x AND");
  assert.equal(checks("'x' < T", "L2.T"), "SIZE L2.T.LEN 10 GT *L2.T.DAT :s T x");
  assert.equal(checks("c <> 'x'"), "NE *L2.C :s 10 T x");
  assert.equal(checks("C = 5"), "EQ *L2.C :s 10 N 5");
  for (const nothing of ["T = C", "T = B", "O = 'x'", "O = 1", "O = B", "LONG = 'x'", "B IS NULL", "B = 'x'", "'x' = B", "NIX = 1", "B + 1 = 2", "1 = 1"])
    assert.equal(checks(nothing), undefined, nothing);
});

test("NOT and the operators of C in conditions", async () => {
  const values: Record<string, string | undefined> = { A: "1", B: "2", N: undefined };
  const check = (text: string) => check_condition(parse_condition(text), async name => values[name.trim()]);
  for (const [text, result] of [["NOT A = 1", false], ["NOT (A = 1 AND B = 3)", true], ["not(A > 1)", true], ["A = 1 AND NOT B = 3", true],
    ["!(A == 1) || B != 2", false], ["A == 1 && B == 2", true], ["NOT NOT A = 1", true], ["N = 0", false], ["NOT N = 0", false]] as const)
    assert.equal(await check(text), result, text);
  // A name, not the operator
  assert.deepEqual(condition_operands(parse_condition("NOTE = 5 AND X = 'A'")), ["NOTE", "X"]);
  for (const wrong of ["NOT", "NOT A", "A = 1 AND", "(A = 1"])
    assert.throws(() => parse_condition(wrong), wrong);
});

test("IS NULL in conditions", async () => {
  const read: [string, boolean][] = [];
  const check = (text: string) => check_condition(parse_condition(text), async (name, only_null) => { read.push([name, only_null]); return ({ A: "1", E: "" } as Record<string, string>)[name]; });
  for (const [text, result] of [["N IS NULL", true], ["N is  not null", false], ["A IS NULL", false], ["E IS NULL", false], ["NOT A IS NULL", true],
    ["NOT (N IS NOT NULL OR A = 2)", true], ["A = 1 AND N IS NULL", true], ["A = 'N IS NULL'", false]] as const)
    assert.equal(await check(text), result, text);
  assert.deepEqual(read[0], ["N", true]);
  assert.deepEqual(condition_operands(parse_condition("N IS NULL AND A = 1")), ["N", "A"]);
  for (const wrong of ["IS NULL", "'A' IS NULL", "5 IS NULL", "A = 1 IS NULL", "N IS"])
    assert.throws(() => parse_condition(wrong), /The condition needs/, wrong);
});

test("hit counts", () => {
  assert.deepEqual(["3", "== 3", ">= 5", "%2", "<3"].map(host_hit_condition), ["EQ 3", "EQ 3", "GE 5", "MOD 2", "LT 3"]);
  assert.equal(host_hit_condition("9999999999"), undefined);
  const hits = (text: string) => [1, 2, 3, 4, 5, 6].filter(parse_hit_condition(text));
  assert.deepEqual([hits("3"), hits("= 3"), hits(">= 5"), hits("%2"), hits("<3")], [[3], [3], [5, 6], [2, 4, 6], [1, 2]]);
  for (const wrong of ["", "x", "% 0", "3 4", "-1"])
    assert.throws(() => parse_hit_condition(wrong), /The hit count needs/, wrong);
});

test("texts of log points", async () => {
  assert.equal(await log_text("COUNT is {COUNT}, { NAME }{}.", async name => `<${name}>`), "COUNT is <COUNT>, <NAME>.");
  assert.equal(await log_text("no value", async () => "x"), "no value");
});

test("suggestions for the Debug Console", () => {
  const names = ["ORDER.ID", "ORDER.CUSTOMER.NAME", "ORDER.CUSTOMER.CITY", "OTHER", "COUNT"];
  const labels = (text: string, language = "rpgle") => completions(text, names, language).items.map(({ label }) => label);
  assert.deepEqual(labels("o"), ["ORDER", "OTHER"]);
  assert.deepEqual(labels("COUNT + order."), ["CUSTOMER", "ID"]);
  assert.deepEqual(completions("order.customer.n", names, "rpgle"), { items: [{ label: "NAME", type: "field" }], length: 1 });
  assert.deepEqual(labels("c", "cblle"), ["CITY", "COUNT", "CUSTOMER"]);
  assert.deepEqual(labels("nix"), []);
  assert.deepEqual(completions("MOVE CUST-N", ["CUST-NAME", "CUST"], "cbl"), { items: [{ label: "CUST-NAME", type: "variable" }], length: 6 });
  assert.deepEqual(completions("CNT-C", ["CNT"], "rpgle").length, 1);
});

test("names under the mouse", () => {
  const texts = ["CNT", "&CNT", "CUST-NAME", "TAB(1)", "A = 1", "&A &B"];
  const names = (language: string) => texts.filter(text => is_hover_name(text, language));
  assert.deepEqual(names("rpgle"), ["CNT", "TAB(1)"]);
  assert.deepEqual([names("clp"), names("clle")], [["CNT", "&CNT", "TAB(1)"], ["CNT", "&CNT", "TAB(1)"]]);
  assert.deepEqual([names("cbl"), names("cblle")], [["CNT", "CUST-NAME", "TAB(1)"], ["CNT", "CUST-NAME", "TAB(1)"]]);
  // | is the mouse
  const under = (language: string, text: string) => {
    const line = text.replace("|", "");
    const range = hover_range(line, text.indexOf("|"), HOVER_NAMES.find(({ languages }) => languages.includes(language))!.name);
    return range && line.slice(...range);
  };
  assert.deepEqual(["  CU|ST-NAME.", "  CUST-N|AME.", "ADD 1 TO |2ND-QTY", "  |."].map(text => under("cobol", text)), ["CUST-NAME", "CUST-NAME", "2ND-QTY", undefined]);
  assert.deepEqual(["CHGVAR &C|NT# (&A)", "&A*CAT|&B", "CHG|VAR &A 1"].map(text => under("cl", text)), ["&CNT#", "&B", undefined]);
  assert.deepEqual(["C|UST# = 1;", "CUST#| = 1;", "x = A|$B;", "or|der.part.code", "order.p|art.code", "order.part.c|ode", "lines(2).c|ode", "x*§|K", "1|5"].map(text => under("rpgle", text)),
    ["CUST#", "CUST#", "A$B", "order", "order.part", "order.part.code", undefined, "§K", undefined]);
  // What is found is also accepted
  assert.ok(is_hover_name("CUST#", "rpgle") && is_hover_name("order.part", "rpgle") && is_hover_name("&CNT#", "clle"));
});

test("texts behind pointers and lengths of LOBs", () => {
  assert.deepEqual(["SYP:*NULL", "SPP:D9CB8B0F25001000", "5"].map(is_address), [false, true, false]);
  assert.equal(readable_start("Müller \0rest"), "Müller");
  assert.equal(readable_start("\x01abc"), "");
  assert.deepEqual(["DOC_DATA", "DS.DOC_DATA", "DOC_DATA(1)", "DATA_X"].map(length_field), ["DOC_LEN", "DS.DOC_LEN", "DOC_LEN(1)", undefined]);
});

test("the default debug view", () => {
  const views = [{ type: "*TEXT", description: "Root Source View" }, { type: "*TEXT", description: "Copy File View" }, { type: "*LISTING", description: "Listing View" }];
  assert.equal(find_debug_view(views as never, "listing"), views[2]);
  assert.equal(find_debug_view(views as never, "Copy"), views[1]);
  assert.equal(find_debug_view(views as never, "nix"), undefined);
});

test("sources without a file in VS Code", () => {
  assert.deepEqual(debug_source(debug_source_query("a&b", 12)), { session: "a&b", reference: 12 });
  assert.equal(debug_source("ref=5"), undefined);
  assert.equal(debug_source("session=x"), undefined);
});

test("function breakpoints, log points and watches in profiles", () => {
  const profiles = read_profiles({ a: { configuration: {}, breakpoints: [{ function: "ADD", hitCondition: "3" }, { function: " " }, { source: "a", line: 1, logMessage: "x" }],
    breakOnChange: ["COUNT", { variable: "EXTRA", procedure: "ADD", condition: "EXTRA > 1", other: 1 }, {}, 5] } });
  assert.equal(profiles.get("a")?.breakpoints.length, 2);
  assert.deepEqual(profiles.get("a")?.breakOnChange, [{ variable: "COUNT" }, { variable: "EXTRA", procedure: "ADD", condition: "EXTRA > 1" }]);
  assert.deepEqual(breakpoint_changes("a", profiles, [{ function: "ADD" }, { source: "a", line: 1, logMessage: "x" }]),
    { add: [{ function: "ADD", hitCondition: "3" }], remove: [{ function: "ADD" }] });
  assert.deepEqual(start_watches(undefined), []);
  assert.deepEqual(start_watches([{ variable: "TOTAL", hitCondition: "% 100" }]), [{ variable: "TOTAL", hitCondition: "% 100" }]);
});

test("the watches of an earlier session are added", () => {
  const profile = (watch: string[], breakOnChange?: { variable: string }[]) => ({ configuration: {}, breakpoints: [], watch, ...breakOnChange && { breakOnChange } });
  assert.deepEqual(with_watches(profile(["A"]), profile(["B", "A"], [{ variable: "X" }])), profile(["B", "A"], [{ variable: "X" }]));
  assert.deepEqual(with_watches(profile([], [{ variable: "X" }]), profile([], [{ variable: "X" }, { variable: "Y" }])).breakOnChange, [{ variable: "X" }, { variable: "Y" }]);
  assert.deepEqual(with_watches(profile([]), profile([])), profile([]));
  // Another condition replaces the old one, but not that of another procedure
  const total = (condition: string, procedure?: string) => ({ variable: "TOTAL", condition, ...procedure && { procedure } });
  assert.deepEqual(with_watches(profile([], [total("TOTAL > 900")]), profile([], [total("TOTAL > 500"), total("TOTAL = 1", "SUB")])).breakOnChange,
    [total("TOTAL > 900"), total("TOTAL = 1", "SUB")]);
});

test("expressions that would change a variable", () => {
  const is = (language: string, ...expressions: string[]) => expressions.map(expression => is_assignment(expression, language));
  assert.deepEqual(is("rpgle", "COUNT", "COUNT = 5", "TAB(1) + 2", "%SUBSTR(NAME 1 3)", "COUNT >= 5", "NAME = '<='"), [false, true, false, false, false, true]);
  assert.deepEqual(is("c", "a == 5", "a <= 5", "a != b", "p->count", "'='", "a = 5", "a += 5", "a <<= 1", "a++", "--a"),
    [false, false, false, false, false, true, true, true, true, true]);
});

test("packed numbers", () => {
  const format = decimal_format("0000012.34")!;
  assert.deepEqual([format, packed_bytes(format)], [{ digits: 9, positions: 2 }, 5]);
  assert.deepEqual(decimal_format("-00000077."), { digits: 8, positions: 0 });
  for (const other of ["12", "1.500000e+00", "SPP:*NULL", ".", ""])
    assert.equal(decimal_format(other), undefined, other);
  for (const [value, bytes] of [["12.34", "000001234F"], ["-1.5", "000000150D"], ["+7", "000000700F"], ["0", "000000000F"], ["-0.00", "000000000F"], [".5", "000000050F"],
    ["0000012.3400", "000001234F"], ["9999999.99d", "999999999F"], ["1.5e+03", "000150000F"], ["1.5e-01", "000000015F"], ["-1.000000e+01", "000001000D"]])
    assert.equal(packed(value, format), bytes, value);
  // An even number of digits: the first half byte is not used
  assert.equal(packed("77", { digits: 8, positions: 0 }), "000000077F");
  assert.equal(packed("-1.5", { digits: 31, positions: 10 }), "0000000000000000000015000000000D");
  assert.throws(() => packed("12345678", format), /can have 7 digits before/);
  assert.throws(() => packed("1.234", format), /can only have 2 digits behind/);
  for (const text of ["", ".", "-", "abc", "1.2.3", "5 + 1", "'5'", "e5"]) {
    assert.equal(is_number(text), false, text);
    assert.throws(() => packed(text, format), /is no number/, text);
  }
  assert.deepEqual([is_same_packed("001C", "001F"), is_same_packed("001D", "001B"), is_same_packed("001D", "001F"), is_same_packed("", ""), is_same_packed("0010", "0010")],
    [true, true, false, false, true]);
});

test("a source has another number in every session", () => {
  const view = ["LIB", "PGM", "*PGM", "PGM", "*TEXT", "SOURCE"];
  const numbers = [0, 1, 127].map(session => source_reference(view, session));
  assert.equal(new Set(numbers).size, 3);
  assert.ok(numbers.every(number => number > 0 && number < 2 ** 31 && is_same_source(number, numbers[0])));
  assert.equal(source_reference(view, 128), numbers[0]);
  assert.ok(!is_same_source(numbers[0], source_reference([...view, "X"])));
  assert.ok(!is_same_source(numbers[0], next_reference(numbers[0])));
});

test("SQL: the buffer of a NUMERIC is no variable of the source", () => {
  const variable = (name: string, kind = "SCALAR", type = 7, dimensions = "") => parse_variable(["LOCAL", kind, String(type), dimensions, name]);
  const list = [variable("SQLP_L2.SQLP_V_NUM", "ARRAY", 1, "0:6"), variable("SQLP_L2.V_NUM", "SCALAR", 17), variable("SQLP_L2.SQLP_I1"), variable("SQLP_L2_x", "POINTER", 13)];
  assert.deepEqual(sql_variables(list)!.map(({ name, indicator }) => [name, indicator]), [["V_NUM", "SQLP_L2.SQLP_I1"]]);
});

test("a pointer in a condition", () => {
  assert.deepEqual(parse_condition("p->count >= 5 && a>b->c"), { join: "AND", parts: [
    { left: "p->count", operator: ">=", right: "5" }, { left: "a", operator: ">", right: "b->c" }] });
  assert.throws(() => parse_condition("p->flags & 4"), /The condition needs comparisons/);
  assert.deepEqual(parse_condition("A-1 > -5"), { left: "A-1", operator: ">", right: "-5" });
});

test("NULL and texts in conditions of SQL routines", () => {
  const variables = sql_variables(listing_variables(`
    typedef struct { long V_COUNT; short SQLP_I1; char V_CODE[3]; short SQLP_I2; decimal(9,2) V_PRICE; short SQLP_I3; } SQLP_L2_T;
    SQLP_L2_T SQLP_L2; SQLP_L2_T * SQLP_L2_x;`))!;
  const condition = (text: string) => sql_condition(parse_condition(text), variables);
  assert.equal(condition("v_count = 5"), "(SQLP_L2.SQLP_I1 >= 0 && SQLP_L2.V_COUNT == 5)");
  // IBM i ignores the decimals
  assert.equal(condition("V_PRICE > 3"), undefined);
  assert.equal(condition("V_COUNT = 1 AND 3 < V_PRICE"), undefined);
  assert.equal(condition("NOT v_count = 5 OR V_COUNT > 9"),
    "((SQLP_L2.SQLP_I1 >= 0 && SQLP_L2.V_COUNT != 5) || (SQLP_L2.SQLP_I1 >= 0 && SQLP_L2.V_COUNT > 9))");
  assert.equal(condition("V_CODE IS NULL OR NOT V_COUNT IS NULL"), "((SQLP_L2.SQLP_I2 < 0) || (SQLP_L2.SQLP_I1 >= 0))");
  assert.throws(() => check_sql_names(parse_condition("NIX IS NULL"), variables), /NIX is no variable/);
  assert.equal(condition("V_CODE = 'ABC'"), undefined);
  assert.equal(condition("V_COUNT = 1 AND V_CODE = 'ABC'"), undefined);
  assert.throws(() => check_sql_names(parse_condition("NIX = 5"), variables), /NIX is no variable/);
  check_sql_names(parse_condition("V_CODE = 'NIX'"), variables);
});

test("the block of an SQL source around a line", () => {
  const block = (name: string, member = "V_X") => ({ label: `${name}.${member}`, name: member, block: name, path: `${name}.${member}`, kind: "number" as const, size: 0, type: 7 });
  const variables = [block("SQLP_L1"), block("SQLP_L2"), block("SQLP_L10", "V_Y"), block("SQLP_L10"), block("F1"), block("LAB")];
  const source = `CREATE PROCEDURE P () LANGUAGE SQL
BEGIN
  DECLARE V_X INT; -- DECLARE NIX INT
  BEGIN
    DECLARE V_X INT;
    SET V_X = CASE WHEN 1 = 1 THEN 1 ELSE 2 END;
  END;
  BEGIN
    DECLARE V_Y, V_X INT;
    IF V_Y = 1 THEN SET V_X = 1; END IF;
  END;
  FOR F1 AS C1 CURSOR FOR SELECT V_X FROM T DO
    SET V_X = 1;
  END FOR;
  LAB: BEGIN
    DECLARE V_X INT;
  END LAB;
  SET V_X = 2;
END`;
  const nearest = (line: number) => find_sql_variable("v_x", mark_nearest(variables, blocks_at(source, line, variables)))?.path;
  assert.deepEqual([3, 6, 10, 13, 16, 18].map(nearest),
    ["SQLP_L1.V_X", "SQLP_L2.V_X", "SQLP_L10.V_X", "F1.V_X", "LAB.V_X", "SQLP_L1.V_X"]);
  assert.throws(() => nearest(1), /Several blocks/);

  // Several names in one DECLARE: only the second one tells the blocks apart
  const others = [block("SQLP_L1"), block("SQLP_L2"), block("SQLP_L2", "V_Y"), block("SQLP_L3"), block("SQLP_L3", "V_Z")];
  const lines = ["CREATE PROCEDURE P () LANGUAGE SQL", "BEGIN", "BEGIN", "DECLARE V_X, V_Z INT;", "SET V_X = 1;", "END;", "END"].join("\n");
  assert.deepEqual(blocks_at(lines, 5, others)[0], "SQLP_L3");
});

test("a member that is given as a path", () => {
  assert.equal(member_or_path("/QSYS.LIB/MYLIB.LIB/H.FILE/CALC.MBR"), "MYLIB/H/CALC");
  assert.equal(member_or_path("/iasp1/qsys.lib/mylib.lib/h.file/calc.mbr"), "MYLIB/H/CALC");
  assert.equal(member_or_path("/QSYS.LIB/H.FILE/STDIO.MBR"), "QSYS/H/STDIO");
  for (const file of ["/home/me/calc.mbr", "/home/me/QSYS.LIB/a/b/calc.h", "MYLIB/H/CALC", ""])
    assert.equal(member_or_path(file), file);
  assert.equal(match_score("/work/h/calc.h", member_or_path("/QSYS.LIB/MYLIB.LIB/H.FILE/CALC.MBR")), 2);
});

test("the temporary source of the SQL precompiler", () => {
  assert.ok(["QTEMP/QSQLTEMP/ORDERS", member_or_path("/QSYS.LIB/QTEMP.LIB/QSQLTEMP.FILE/ORDERS.MBR"), "QTEMP/QSQLTEMP1/ORDERS"].every(is_precompiler_source));
  assert.ok(!["QTEMP/QRPGLESRC/ORDERS", "MYLIB/QSQLTEMP/ORDERS", "/home/me/QTEMP/QSQLTEMP/orders.rpgle"].some(is_precompiler_source));
});

test("names of variables in RPG III", () => {
  const spec = (columns: Record<number, string>) => Object.entries(columns).reduce((line, [column, text]) => line.padEnd(Number(column) - 1) + text, "");
  const source = [
    spec({ 6: "FORDERS  IF  E                    DISK" }),
    spec({ 6: "E", 27: "ARR", 36: "   5", 40: "  3", 44: "0", 46: "ALT" }),
    spec({ 6: "ICUST", 19: "DS" }), spec({ 6: "I", 53: "CNAME" }), spec({ 6: "I", 21: "'CONST'", 43: "C", 53: "KTXT" }),
    spec({ 6: "C", 28: "MOVELCNAME", 43: "FIRST", 49: "10" }), spec({ 6: "C* OLD", 33: "GONE" }), spec({ 6: "C/COPY MEMBER" }),
    spec({ 6: "C", 18: "ARR,IX", 28: "IFEQ", 33: "'IT''S'" }), spec({ 6: "C", 18: "#KEY", 28: "CHAIN$FILE@" }),
    spec({ 6: "C/EXEC SQL" }), spec({ 6: "C+ SELECT NAME INTO :HOST FROM T" }), spec({ 6: "O", 24: "B", 32: "TOTAL", 45: "'TEXT'" }),
    "** VALUES", "     C                     MOVE NEVER"].join("\n");
  assert.deepEqual(opm_names(source, "rpg"), ["*IN", "*INLR", "ARR", "ALT", "CUST", "CNAME", "KTXT", "FIRST", "IX", "#KEY", "$FILE@", "HOST", "TOTAL"]);
});

test("the columns of RPG III stay the same behind a character that has two in upper case", () => {
  assert.deepEqual(opm_names("     C                     MOVEL'Straße'  FIELD1", "rpg").slice(2), ["FIELD1"]);
});

test("names of variables in an old CL program and in COBOL", () => {
  const source = "PGM PARM(&P1) /* &GONE\n &GONE2 */\nDCL &cnt *DEC\nCHGVAR &P1 ('&TEXT it''s &TEXT2' *CAT &FILE_FLD)";
  assert.deepEqual(opm_names(source, "clp"), ["&P1", "&CNT", "&FILE_FLD"]);
  assert.deepEqual(opm_names("       01  CUST-NAME PIC X(5).\n      * GONE\n           MOVE 'TEXT' TO N1.", "cbl"),
    ["01", "CUST-NAME", "PIC", "X", "5", "MOVE", "TO", "N1"].filter(name => !/^\d+$/.test(name)));
});

test("arrays of OPM programs come as their elements", () => {
  const described = ["CNT", "ARR(1)", "ARR(2)", "ARR(3)", "T(1,1)", "T(1,2)", "T(2,1)", "T(2,2)", "X OF G(1)"].map(name => parse_variable(["GLOBAL", "SCALAR", "17", "", name]));
  assert.deepEqual(opm_variables(["CNT", "ARR", "T", "G"], described, "rpg").map(({ name, kind, dimensions }) => [name, kind, dimensions]),
    [["CNT", "SCALAR", []], ["ARR", "ARRAY", [[1, 3]]], ["T", "ARRAY", [[1, 2], [1, 2]]]]);
  // Only CL has local variables
  assert.deepEqual(["rpg", "cbl", "clp"].map(language => opm_variables(["CNT"], described, language)[0].scope), ["GLOBAL", "GLOBAL", "LOCAL"]);
});

test("texts are compared in the order of the CCSID of the job", async () => {
  // Like EBCDIC: lower case, upper case, digits. The Japanese characters are between shift-out and shift-in
  const code = (character: string) => (0x40 + " abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".indexOf(character)).toString(16).toUpperCase();
  const asked: string[] = [];
  const bytes = async (text: string) => {
    asked.push(text);
    return text.replace(/[^\0-\x7f]+|[^]/g, part => part > "\x7f" ? `0E${[...part].map(character => character.charCodeAt(0).toString(16).toUpperCase()).join("")}0F` : code(part));
  };
  const check = (text: string, value = "") => check_condition(parse_condition(text), async () => value, { bytes });
  assert.ok(await check("V >= 'A'", "5"));
  assert.ok(!await check("V < 'A'", "5"));
  assert.ok(await check("V > 'a'", "A"));
  assert.ok(await check("V < 'AB1'", "ABC"));
  assert.ok(await check("V < 'AB'", "A  "));
  assert.ok(await check("V <= 'AB'", "AB  "));
  assert.ok(!await check("V < 'AB'", "AB"));
  // The blank inside of a text is not its end
  assert.ok(await check("V > 'AB'", "AB C"));
  assert.ok(await check("V < 'AB C'", "AB"));
  // At the start, the shift-out is less than a letter, but after another one, the shift-in is less
  assert.ok(await check("V < 'A'", "漢"));
  assert.ok(await check("V < '漢字'", "漢A"));
  assert.deepEqual(asked.slice(0, 2), ["5", "A"]);
  // Numbers, and = and <>, don't need it
  asked.length = 0;
  assert.ok(await check("V < 10", "9"));
  assert.ok(await check("V <> 'A'", "5"));
  assert.deepEqual(asked, []);
  // An older host program doesn't tell the bytes
  assert.ok(await check_condition(parse_condition("V < 'A'"), async () => "5", { bytes: async () => undefined }));
});

test("two text variables that look like numbers", async () => {
  const values: Record<string, string> = { A: "01", B: "1", N: "1", M: "10" };
  const asked: string[] = [];
  const check = (text: string) => check_condition(parse_condition(text), async name => values[name],
    { is_text: async name => { asked.push(name); return name === "A" || name === "B"; } });
  assert.deepEqual([await check("A = B"), await check("A <> B"), await check("A = A"), await check("N = B"), await check("B = N"), await check("N < M")],
    [false, true, true, true, true, true]);
  // The kind of a variable doesn't matter next to a literal
  asked.length = 0;
  assert.deepEqual([await check("A = 1"), await check("A = '1'"), await check("N = 01")], [true, false, true]);
  assert.deepEqual(asked, []);
});

test("indicators of RPG on hover", () => {
  const { name } = HOVER_NAMES.find(({ languages }) => languages.includes("rpgle"))!;
  const at = (line: string, column: number) => { const range = hover_range(line, column, name); return range && line.slice(...range); };
  assert.equal(at("  if *in50 = *on;", 7), "*in50");
  assert.equal(at("  *INLR = *on;", 3), "*INLR");
  assert.equal(at("  *in(50) = *on;", 4), "*in(50)");
  assert.equal(at("  x = a*in50;", 9), "in50");
  assert.equal(at("  x = *index;", 8), "index");
  assert.equal(at("  if *in50 = *on;", 14), "on");
  assert.deepEqual(["*IN50", "*inlr", "*IN(50)", "*IN", "*ON", "A*B", "*INLRX"].map(text => is_hover_name(text, "rpgle")), [true, true, true, true, false, false, false]);
  assert.equal(is_hover_name("*IN50", "c"), true);
});

test("conditions with the operators of CL", () => {
  assert.equal(debugger_condition("&CNT *GT 5 *AND &NAME *EQ ' *EQ '", "clle"), "&CNT > 5 AND &NAME = ' *EQ '");
  assert.equal(debugger_condition("&A *NG 5 *or (&B *NL 1)", "clp"), "&A <= 5 OR (&B >= 1)");
  assert.equal(debugger_condition("*NOT (&A *EQ 5)", "clp"), "&A <> 5");
  assert.equal(debugger_condition("A *GT = 5", "rpgle"), "A *GT = 5");
  assert.deepEqual(parse_condition("&CNT *LE 5"), { left: "&CNT", operator: "<=", right: "5" });
  // A text in double quotes
  assert.deepEqual(parse_condition('name == "it\'s \\"A\\""'), { left: "name", operator: "=", right: "'it''s \"A\"'" });
  assert.throws(() => check_sql_quotes('"Name" = 5'), /single quotes/);
  check_sql_quotes("NAME = 'say \"A\"'");
});

test("conditions that IBM i refuses, but the extension can check", () => {
  const can = (id: string, text: string, language: string) => is_own_check(id, parse_condition(text), language);
  assert.deepEqual([can("CPF7E15", "&A = 1 AND &B = 2", "clp"), can("CPF7E15", "&A = 1", "clp"), can("CPF7E12", "&A = 1 OR &B = 2", "clp"),
    can("CPF7E15", "A = 1 AND B = 2", "rpgle")], [true, false, false, false]);
  assert.deepEqual([can("CPF8E03", "name == 'ABC'", "c"), can("CPF7E2A", "n == 1 && name == 'ABC'", "cpp"), can("CPF8E03", "a == b", "c"),
    can("CPF7E12", "name == 'ABC'", "c")], [true, true, false, false]);
});

test("COBOL tables with DEPENDING ON", () => {
  const source = `       01  CNT        PIC S9(4) COMP-4.
      * 05 OLD OCCURS 1 TO 3 TIMES DEPENDING ON CNT.
       01  TAB.
           05  ENTRY-X OCCURS 1 TO 10 TIMES DEPENDING ON CNT.
              10  CODE-A   PIC X(3) VALUE 'A. OCCURS'.
              10  PLAIN    PIC 9 OCCURS 4 TIMES.
       01  LISTE.
           05  LTXT   PIC X(4) OCCURS 1 TO 6 TIMES
                      DEPENDING LCNT OF LISTE.`;
  const expected = [["ENTRY-X", "CNT"], ["LTXT", "LCNT OF LISTE"]];
  assert.deepEqual([...table_counters(source)], expected);
  // A listing has numbers before the lines
  const listing = source.split("\n").map((line, index) => `  ${String(index + 1).padStart(4)} ${String(index * 100).padStart(6, "0")}  ${line.slice(6)}`).filter(line => !line.includes("OLD"));
  assert.deepEqual([...table_counters(listing.join("\n"))], expected);
  // Two tables with the same name
  assert.deepEqual([...table_counters(`${source}\n       05 LTXT PIC X OCCURS 5.`)], [["ENTRY-X", "CNT"]]);
});

test("elements of arrays inside of arrays", () => {
  assert.deepEqual(element_of("ITEMS(2).SUB(1)"), { array: "ITEMS.SUB", indexes: 2 });
  assert.deepEqual(element_of("SUB OF ITEMS(2,1)"), { array: "SUB OF ITEMS", indexes: 2 });
  assert.deepEqual(element_of("TAB(1..5)"), { array: "TAB(1..5)", indexes: 0 });
  assert.equal(nested_expression("ITEMS(2)", ["INFO", "SUB"], "rpgle", 3), "ITEMS(2).INFO.SUB(3)");
  assert.equal(nested_expression("ITEMS(2)", ["SUB"], "rpgle"), "ITEMS(2).SUB");
  assert.equal(nested_expression("ITEMS OF TAB(2)", ["INFO", "SUB"], "cblle", 3), "SUB OF INFO OF ITEMS OF TAB(2,3)");
  assert.equal(nested_expression("ITEMS(2)", ["SUB"], "cblle"), "SUB OF ITEMS(2)");
  const names = ["ITEMS.ID(2)", "ITEMS.SUB.A(2,1)", "ITEMS.SUB.C(2,1,4)", "ITEMS.SUB.A(2,2)", "ITEMS.INFO.X(2)", "ITEMS.INFO.Y(2,1)"];
  assert.deepEqual(value_level(names, "ITEMS", 1, []).map(({ label, last }) => [label, last]), [["ID", undefined], ["SUB", 2], ["INFO", undefined]]);
  assert.deepEqual(value_level(names.slice(1, 3), "ITEMS.SUB", 2, []).map(({ label }) => label), ["A", "C(4)"]);
});

test("names in the files and copybooks of an OPM program", () => {
  assert.deepEqual(file_names(["ID", "NAME"], "DCLF F OPNID(X)", "rpg"), ["ID", "NAME"]);
  assert.deepEqual(file_names(["ID"], "", "cbl"), ["ID", "ID-DDS"]);
  assert.deepEqual(file_names(["ID"], "DCLF FILE(A)\nDCLF FILE(B) OPNID(two) /* OPNID(NO) */", "clp"), ["&ID", "&TWO_ID"]);
  assert.deepEqual(copy_members(["     C/COPY QRPGSRC,CONSTS", "     I/copy mylib/src,abc  text", "     C/COPY ONE", "     C*/COPY NO"].join("\n"), "rpg"),
    [{ library: "", file: "QRPGSRC", member: "CONSTS" }, { library: "MYLIB", file: "SRC", member: "ABC" }, { library: "", file: "QRPGSRC", member: "ONE" }]);
  assert.deepEqual(copy_members("           COPY CUST OF QLBLSRC.\n      *    COPY NO.\n           COPY ONE.\n           COPY TWO IN MYLIB-SRC.\n           COPY DDS-ALL-FORMATS OF ORDERF.", "cbl"),
    [{ library: "", file: "QLBLSRC", member: "CUST" }, { library: "", file: "QLBLSRC", member: "ONE" }, { library: "MYLIB", file: "SRC", member: "TWO" }]);
  assert.deepEqual(copy_members("PGM", "clp"), []);
});

/** For each line of a view: the text of its line in the file */
function file_lines(text: string, view: string[]): string[] {
  const { lines } = new SqlFile(text).find(view)!;
  return view.map((_, index) => text.split("\n")[lines.to_file(index + 1) - 1].trim());
}

test("SQL routines: the lines of the user's file", () => {
  const file = new SqlFile(SQL_FILE);
  assert.deepEqual(file.routines.map(({ kind, schema, name }) => [kind, schema, name].join(" ")),
    ["PROCEDURE IDBGDEV HARD1", "FUNCTION IDBGDEV OVER", "FUNCTION IDBGDEV OVER", "TRIGGER IDBGDEV MAPTRG"]);
  const texts = SQL_FILE.split("\n");
  const line_of = (text: string, from = 0) => texts.findIndex((line, index) => index >= from && line.includes(text)) + 1;
  const { HARD1: view, MAPTRG: trigger, OVER1: first, OVER2: second } = SQL_VIEWS;

  const { lines, routine } = file.find(view)!;
  assert.deepEqual([lines.quality, lines.is_changed, routine], [1, false, file.routines[0]]);
  // In both directions, every statement of the view starts with the first words of the line of the file
  const shown = file_lines(SQL_FILE, view);
  view.forEach((text, index) => {
    if (/^(SET|DECLARE|DROP|SIGNAL|GET|VALUES|PREPARE|GOTO|FIN|BEGIN|ELSE$)/.test(text) && !/ATOMIC/.test(view[index + 1] ?? ""))
      assert.ok(shown[index].toUpperCase().includes(text.split(" ").slice(0, 2).join(" ").replace(/ :$/, ":").slice(0, 12)), `${text}: ${shown[index]}`);
  });
  const to_view = (text: string) => view[lines.to_view(line_of(text))! - 1];
  assert.equal(to_view("set x = -x"), "SET X = - X;");
  assert.equal(to_view("-- it's before a statement"), "SET V =");
  assert.equal(to_view("it's here */ + 31"), view[8], "a statement with several lines");
  assert.equal(to_view("-- the last comment"), "END;");
  assert.equal(to_view("goto fin"), "GOTO FIN;");
  assert.equal(lines.to_view(line_of("call idbgdev")), undefined);
  assert.equal(shown[7], "set x = p + q + 1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10 + 11 + 12 + 13 + 14 + 15 + 16");

  // Functions with the same name
  assert.deepEqual([first, second].map(rows => file.routines.indexOf(file.find(rows)!.routine)), [1, 2]);
  // IBM i changes the header and the variables of a trigger
  assert.equal(file.find(trigger)!.lines.is_changed, false);
  assert.deepEqual(file_lines(SQL_FILE, trigger).slice(1), ["WHEN (N.NAME <> O.NAME)", "BEGIN", "DECLARE V_T INTEGER;", "SET V_T = 1;", "SET V_T = V_T + 1;", "END;"]);

  // Which routine a line belongs to
  const at = (line: number) => file.routine_at(line) && file.routines.indexOf(file.routine_at(line)!);
  assert.deepEqual([1, 2, 3, line_of("call idbgdev"), line_of("-- the functions"), texts.length + 5].map(at), [undefined, 0, 0, 0, 1, undefined]);

  // Windows line ends, upper case, another schema or none
  assert.equal(new SqlFile(SQL_FILE.replace(/\n/g, "\r\n")).find(view)!.lines.to_file(38), lines.to_file(38));
  assert.equal(new SqlFile(SQL_FILE.toUpperCase()).find(second)!.lines.to_file(4), file.find(second)!.lines.to_file(4));
  assert.deepEqual(["other.", ""].map(schema => file && new SqlFile(SQL_FILE.replace(/idbgdev\./g, schema)).find(view)!.is_same_schema), [false, true]);
  assert.deepEqual(["a.sql", "/B.SQL", "member:/L/F/M.SQLPRC", "x.sqlrpgle", "sql", "x.sqlc"].map(is_sql_path), [true, true, true, false, false, false]);
});

test("SQL routines: the file was changed after the routine was created", () => {
  const view = SQL_VIEWS.HARD1;
  const changed = SQL_FILE.replace("  goto fin;", "  set q = q * 100;\n  update t set id = 5 where id = 6;\n  goto fin;").replace("  values x into p;\n", "");
  const { lines } = new SqlFile(changed).find(view)!;
  assert.equal(lines.is_changed, true);
  const shown = file_lines(changed, view);
  assert.deepEqual([shown[35], shown[36], shown[37]], ["prepare s1 from 'select 1 from sysibm.sysdummy1';", "goto fin;", "set x = 100;"]);
  // A new statement isn't in the program: the next one that is
  const line = changed.split("\n").findIndex(text => text.includes("set q = q")) + 1;
  assert.equal(view[lines.to_view(line)! - 1], "GOTO FIN;");
  // Another routine with this name
  assert.equal(new SqlFile("create procedure hard1 (out a char(1)) language sql begin delete from x; end").find(view), undefined);
  assert.equal(new SqlFile("select 'create procedure hard1 ()' from t -- create procedure hard1").routines.length, 0);
});

test("SQL: a comment that is cut off in the debug view doesn't hide the blocks after it", () => {
  const variable = (block: string) => ({ label: `${block}.V_A`, name: "V_A", block, path: `${block}.V_A`, kind: "number" as const, size: 0, type: 0 });
  const variables = [variable("SQLP_L2"), variable("SQLP_L3")];
  // Real rows of 7.5: the first comment has no end, a later one has. And a comment can contain others
  for (const comment of [`/* the rule for the end of the case ${"or the begin ".repeat(8)}`, "/* a /* b */ end; begin */", "/* short */"]) {
    const source = ["CREATE PROCEDURE L . P ( ) LANGUAGE SQL", "BEGIN", "DECLARE V_A INTEGER DEFAULT 10;", "SET V_A = V_A", `     ${comment}`, "     + 1;",
      "BEGIN", "DECLARE V_A INTEGER DEFAULT 500;", "SET V_A = V_A + 1;", "END;", "SET V_A = V_A /* ok */ + 3;", "END;"].join("\n");
    assert.deepEqual([6, 9, 11].map(line => blocks_at(source, line, variables)), [["SQLP_L2"], ["SQLP_L3", "SQLP_L2"], ["SQLP_L2"]], comment);
  }
});

test("SQL: long comments inside of statements don't make it another routine", () => {
  const long = "this comment explains the business rule for the customer and the discount of the order ".repeat(3).trim();
  const create = (comment: string) => ["CREATE PROCEDURE L.P (IN P_ID INTEGER)", "LANGUAGE SQL", "BEGIN", "  DECLARE V_A INTEGER;", `  SET V_A = 1 -- ${comment}`, `    + P_ID -- ${comment}`,
    `    + 2 -- ${comment}`, "    + 3;", "  SET V_A = 7;", "END;"].join("\n");
  // Real rows of 7.5: such a comment is cut off
  const row = `     -- ${long.slice(0, 138)}`;
  const view = ["CREATE PROCEDURE L . P ( IN P_ID INTEGER ) LANGUAGE SQL", "BEGIN", "DECLARE V_A INTEGER;", "SET V_A = 1", row, "     + P_ID", row, "     + 2", row, "     + 3;", "SET V_A = 7;", "END;"];
  const { lines } = new SqlFile(create(long)).find(view)!;
  assert.deepEqual([lines.quality, lines.is_changed, lines.to_view(9), lines.to_file(11), lines.to_file(10)], [1, false, 11, 9, 8]);
  // If the comments in the file are others now, the statements still have their lines
  const others = new SqlFile(create("changed")).find(view)!.lines;
  assert.deepEqual([others.to_view(9), others.to_file(11)], [11, 9]);
});

test("SQL: a text that is cut off in the debug view doesn't hide the blocks after it", () => {
  const source = ["CREATE PROCEDURE P ( )", "BEGIN", "DECLARE A INTEGER;", "SET V =", "     'a long text", "INNER1 : BEGIN", "DECLARE A INTEGER;", "SET A = 1;", "END INNER1;", "SET B = 'x';", "END;"].join("\n");
  const variable = (block: string) => ({ label: "A", name: "A", block, path: `${block}.A`, kind: "number" as const, size: 0, type: 0 });
  assert.deepEqual(blocks_at(source, 8, [variable("SQLP_L2"), variable("INNER1")]), ["INNER1", "SQLP_L2"]);
});

test("the settings of a debug profile can be changed one by one", () => {
  const find = (profile: Record<string, unknown>, label: string) => profile_settings(profile).find(setting => setting.label === label)!;
  const change = (profile: Record<string, unknown>, label: string, text: string) => change_setting(profile, find(profile, label).path, find(profile, label).parse(text));
  const configuration = { request: "launch", program: "MYLIB/ORDERS", command: "call pgm(mylib/orders) PARM('a')", own: 1 };
  const batch = { configuration, breakpoints: [{ function: "ADD" }], watch: ["TAB(3,2)", "COUNT"] };

  assert.deepEqual(profile_settings(batch).slice(0, 3).map(({ label, text, fallback }) => [label, text, fallback]), [["Program", "MYLIB/ORDERS", "none"],
    ["Command", "call pgm(mylib/orders) PARM('a')", "CALL PGM(MYLIB/ORDERS)"], ["Job queue", "", "the setting i-debugger.jobQueue"]]);
  assert.deepEqual(change(batch, "Command", " CALL PGM(MYLIB/ORDERS) PARM('B, C') "), { ...batch, configuration: { ...configuration, command: "CALL PGM(MYLIB/ORDERS) PARM('B, C')" } });
  // Empty: the default. Nothing else is lost, also not what the extension doesn't know
  assert.deepEqual(change(batch, "Command", " "), { ...batch, configuration: { request: "launch", program: "MYLIB/ORDERS", own: 1 } });
  assert.equal(find(change(batch, "Command", ""), "Command").proposal, "CALL PGM(MYLIB/ORDERS)");
  // The parameters stay for another program, and so does a command that calls something else
  assert.deepEqual(change(batch, "Program", "mylib/orders2"), { ...batch, configuration: { ...configuration, program: "MYLIB/ORDERS2", command: "CALL PGM(MYLIB/ORDERS2) PARM('a')" } });
  const starter = { configuration: { program: "MYLIB/ORDERS", command: "CALL PGM(MYLIB/START)" } };
  assert.deepEqual(change(starter, "Program", "MYLIB/NEW"), { configuration: { program: "MYLIB/NEW", command: "CALL PGM(MYLIB/START)" } });
  assert.deepEqual(change({ configuration: { program: "A/B" } }, "Program", "A/C"), { configuration: { program: "A/C" } });

  // The same checks as at the start of a session. The place in the order stays
  assert.throws(() => change(batch, "Program", "ORDERS"), /LIBRARY\/OBJECT/);
  assert.throws(() => change(batch, "Program", ""), /Enter the program/);
  assert.throws(() => change(batch, "Job queue", "A/B) X("), /not a valid name/);
  assert.throws(() => change(batch, "CCSID", "65535"), /ccsid must be/);
  assert.throws(() => change(batch, "Service programs to debug", "A/B, C"), /LIBRARY\/OBJECT/);
  assert.equal((change(batch, "CCSID", " 1141 ").configuration as { ccsid: number }).ccsid, 1141);
  assert.deepEqual((change(batch, "Service programs to debug", "a/b, A/B,c/d,").configuration as { servicePrograms: string[] }).servicePrograms, ["A/B", "C/D"]);
  assert.deepEqual((change(batch, "Program", "${input:program}").configuration as { program: string }).program, "${input:program}");
  assert.equal((change(batch, "Program", "${input:program}").configuration as { command: string }).command, "CALL PGM(${input:program}) PARM('a')");
  assert.deepEqual((change(change(batch, "Program", "${input:program}"), "Program", "A/B").configuration as { command: string }).command, "CALL PGM(A/B) PARM('a')");
  // Next to a variable, the other names are checked, too
  assert.deepEqual((change(batch, "Additional programs", "a/c, ${input:x}").configuration as { additionalPrograms: string[] }).additionalPrograms, ["A/C", "${input:x}"]);
  assert.throws(() => change(batch, "Additional programs", "C, ${input:x}"), /LIBRARY\/OBJECT/);
  assert.equal(Object.keys(change(batch, "Program", "A/B").configuration as object)[1], "program");
  assert.equal(find(batch, "Watched variables").text, "TAB(3,2), COUNT");
  assert.deepEqual(change(batch, "Watched variables", "TAB(3, 2) , X").watch, ["TAB(3, 2)", "X"]);
  assert.equal(change(batch, "Watched variables", "").watch, undefined);
  assert.deepEqual(split_list("A(1,B(2,3)),C)),D"), ["A(1,B(2,3))", "C))", "D"]);

  // A choice: "not set" is one of the values
  const stops = find(batch, "Stop at the first statement");
  assert.deepEqual([stops.text, stops.fallback, stops.choices!.map(({ value }) => value)], ["", "Only if no breakpoint is set", [undefined, true, false]]);
  const never = change_setting(batch, stops.path, false);
  assert.equal(find(never, "Stop at the first statement").text, "Never");
  assert.deepEqual(change_setting(never, stops.path, undefined), batch);
  // "No" must be stored: without it, the setting of the connection counts
  const production = find(batch, "Change files in production libraries");
  assert.deepEqual([production.text, production.fallback, production.choices!.map(({ value }) => value)], ["", "As in the connection settings of Code for IBM i", [undefined, true, false]]);
  assert.equal(find(change_setting(batch, production.path, false), "Change files in production libraries").text, "No");

  // Attach: no command, but a job
  const attached = { configuration: { request: "attach", program: "A/B", job: "${command:pickJob}" } };
  const labels = (profile: Record<string, unknown>) => profile_settings(profile).map(({ label }) => label);
  assert.ok(!labels(attached).includes("Command") && !labels(attached).includes("Threads"));
  assert.deepEqual([find(attached, "Job").text, find(attached, "Job").fallback], ["", "ask at every start"]);
  const fixed = change(attached, "Job", "123456/me/qpadev0001");
  assert.equal(find(fixed, "Job").text, "123456/ME/QPADEV0001");
  assert.throws(() => change(attached, "Job", "ME"), /NUMBER\/USER\/NAME/);
  assert.deepEqual(change(fixed, "Job", ""), attached);

  // Service entry point: true is the short form
  const waiting = { configuration: { request: "attach", program: "A/B", serviceEntryPoint: true } };
  assert.ok(!labels(waiting).includes("Job") && !labels(waiting).includes("Stop at the first statement"));
  const with_user = change(waiting, "User profile", "anna");
  assert.deepEqual(with_user.configuration, { request: "attach", program: "A/B", serviceEntryPoint: { user: "ANNA" } });
  assert.deepEqual(change(with_user, "User profile", ""), waiting);
  assert.throws(() => change(waiting, "Condition", "COUNT ="));
  const service = change(waiting, "Service program", "A/SRV");
  assert.match(find(service, "Procedure").fallback, /missing/);
  assert.throws(() => change(service, "Procedure", ""), /needs the name of the procedure/);
  const without_program = change(service, "Program", "");
  assert.deepEqual(without_program.configuration, { request: "attach", serviceEntryPoint: { serviceProgram: "A/SRV" } });
  assert.throws(() => change(without_program, "Service program", ""), /set the program first/);
});

test("SQL statements in RPG, COBOL and C", () => {
  for (const line of ["  exec sql set :c = 1;", "Exec  Sql", "     C/EXEC SQL SET :CNT = 5", "     C/END-EXEC", "           END-EXEC.", "  EXEC SQL SELECT 7 INTO :n FROM T;"])
    assert.ok(is_embedded_sql(line), line);
  for (const line of ["", "count += 1;", "execsql = 1;", "sqlcode = exec;", "     C+ SELECT 7"])
    assert.ok(!is_embedded_sql(line), line);
});
