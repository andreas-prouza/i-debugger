import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { DapMessage, DebugSession, JobRequest } from "../extension/DebugSession";
import { HostChannel, HostClient } from "../extension/HostClient";
import { source_reference } from "../shared/sourceMap";

/**
 * Whole debug sessions: the debug adapter talks to the real host program (host/idbg.c),
 * which runs against the simulated IBM i in host/test/fake_api.c.
 */

const HOST = path.join(__dirname, "../../host/test/out/idbg");
const MEMBER = "member:/TESTLIB/QRPGLESRC/ORDERS.RPGLE";
/** Numbers of the debug views for VS Code */
const reference = (type: string, description: string) => source_reference(["TESTLIB", "ORDERS", "*PGM", "ORDERS", type, description]);
const TEXT = reference("*TEXT", "SOURCE FILE");
const LISTING = reference("*LISTING", "LISTING VIEW");
const PART = reference("*TEXT", "MAIN/PART");
const COPYBOOK = "/work/orders/includes/consts.rpgleinc";

type Message = DapMessage & Record<string, any>;

class Client {
  readonly messages: Message[] = [];
  readonly cl: string[] = [];
  readonly ended_jobs: string[] = [];
  readonly submitted: JobRequest[] = [];
  readonly searched: string[] = [];
  /** Commands for the host program, without their numbers */
  readonly commands: string[] = [];
  process: ChildProcess | undefined;
  readonly processes: ChildProcess[] = [];
  private waiting: (() => void)[] = [];
  private seq = 1;
  readonly session: DebugSession;

  constructor(private readonly options: { job?: string, env?: NodeJS.ProcessEnv, files?: string[],
    /** SQL files with their texts */
    texts?: Record<string, string>,
    /** Called before a host program starts, with their number so far */
    before_open?: (count: number) => Promise<void>,
    /** An old host program doesn't know this command */
    refused?: string,
    /** Setting of the connection */
    update_production_files?: boolean,
    /** Has IBM i ended the debugging of the job? Called for every look into the job log */
    is_lost?: (job: string, seconds: number) => Promise<boolean> } = {}) {
    this.session = new DebugSession({
      open_host: async () => {
        await this.options.before_open?.(this.processes.length);
        return this.open();
      },
      submit_job: async request => {
        this.submitted.push(request);
        return this.options.job ?? "123456/ME/ORDERS";
      },
      current_user: async () => "me",
      update_production_files: async () => this.options.update_production_files ?? false,
      end_job: async job => { this.ended_jobs.push(job); },
      has_lost_debugging: async (job, seconds) => this.options.is_lost?.(job, seconds) ?? false,
      lost_check: 20,
      find_files: async file => { this.searched.push(file); return this.options.files ?? []; },
      find_sql_files: async () => Object.keys(this.options.texts ?? {}),
      read_file: async file => this.options.texts?.[file] ?? Promise.reject(new Error("not found")),
      log: text => { this.commands.push(...text.startsWith("> ") ? [text.replace(/^> \d+\t/, "")] : []); },
    }, message => {
      this.messages.push(message as Message);
      this.waiting.splice(0).forEach(callback => callback());
    });
  }

  /** Milliseconds that are left to search called programs */
  set search_time(ms: number) {
    Object.assign(this.session, { search_time: ms });
  }

  open(): HostChannel {
    const host = this.process = spawn(HOST, { env: { ...process.env, ...this.options.env } });
    this.processes.push(host);
    host.stderr.on("data", (chunk: Buffer) =>
      this.cl.push(...chunk.toString().split("\n").filter(line => line.startsWith("CL: ")).map(line => line.slice(4))));
    return {
      write: data => host.stdin.write(this.options.refused ? String(data).replace(`\t${this.options.refused}\t`, "\tUNKNOWN\t") : data),
      on_data: callback => host.stdout.on("data", callback),
      on_error_data: () => undefined,
      on_close: callback => host.on("close", () => callback()),
      close: () => host.kill(),
    };
  }

  async raw(command: string, args: object = {}): Promise<Message> {
    const seq = this.seq++;
    void this.session.handle({ seq, type: "request", command, arguments: args } as DapMessage);
    return this.wait(message => message.type === "response" && message.request_seq === seq);
  }

  async request(command: string, args: object = {}): Promise<any> {
    const response = await this.raw(command, args);
    assert.ok(response.success, `${command}: ${response.message}`);
    return response.body;
  }

  async wait(matches: (message: Message) => boolean, from = 0): Promise<Message> {
    const limit = Date.now() + 9_000;
    for (;;) {
      const found = this.messages.slice(from).find(matches);
      if (found)
        return found;
      assert.ok(Date.now() < limit, `Timeout. Messages: ${JSON.stringify(this.messages.slice(-5))}`);
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 200);
        this.waiting.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  /** Run a request that lets the program continue and wait for the next stop */
  async until_stopped(command: string, args: object = {}): Promise<Message> {
    const from = this.messages.length;
    await this.request(command, args);
    const stopped = await this.wait(message => message.type === "event" && message.event === "stopped", from);
    const response = this.messages.findIndex(message => message.type === "response" && message.command === command && this.messages.indexOf(message) >= from);
    assert.ok(response < this.messages.indexOf(stopped), "the response must come before the stopped event");
    return stopped;
  }

  get saved_watches() {
    return this.session.saved_watches;
  }

  get changed_ccsid() {
    return this.session.changed_ccsid;
  }

  /** A command for the host program */
  session_request(command: string, args: (string | number)[]): Promise<unknown> {
    return (this.session as unknown as { request(command: string, args: (string | number)[]): Promise<unknown> }).request(command, args);
  }

  event(name: string): Promise<Message> {
    return this.wait(message => message.type === "event" && message.event === name);
  }

  async top_frame(): Promise<any> {
    return (await this.request("stackTrace", { threadId: 1 })).stackFrames[0];
  }

  set_breakpoints(source: string, ...lines: number[]): Promise<any> {
    return this.request("setBreakpoints", { source: { path: source }, breakpoints: lines.map(line => ({ line })) });
  }
}

let client: Client;
afterEach(() => { client?.processes.forEach(entry => entry.kill()); });

async function launch(options: ConstructorParameters<typeof Client>[0] = {}, args: object = {}): Promise<Client> {
  client = new Client(options);
  await client.request("initialize");
  await client.request("launch", { program: "testlib/orders", stopOnEntry: false, ...args });
  await client.event("initialized");
  return client;
}

test("batch: breakpoint, evaluate, step, continue, end of the job", async () => {
  await launch();
  assert.deepEqual(client.submitted, [{ program: "TESTLIB/ORDERS", command: "CALL PGM(TESTLIB/ORDERS)", job_queue: undefined, multi_threaded: false }]);

  // Line 6 of the member is a comment, the next statement is line 7
  const { breakpoints } = await client.set_breakpoints(MEMBER, 6);
  assert.deepEqual(breakpoints, [{ verified: true, line: 7 }]);

  const stopped = await client.until_stopped("configurationDone");
  assert.equal(stopped.body.reason, "breakpoint");
  let frame = await client.top_frame();
  assert.equal(frame.line, 7);
  assert.equal(frame.source.path, MEMBER);

  assert.equal((await client.request("evaluate", { expression: "count" })).result, "1");
  assert.equal((await client.request("evaluate", { expression: "count = 40", context: "repl" })).result, "40");
  assert.equal((await client.request("evaluate", { expression: "ds" })).result, "DS.A = 1\nDS.SUB.B = x\ty");
  const unknown = await client.raw("evaluate", { expression: "nix" });
  assert.equal(unknown.success, false);
  assert.match(unknown.message, /CPF7E12/);

  assert.equal((await client.until_stopped("next")).body.reason, "step");
  frame = await client.top_frame();
  assert.equal(frame.line, 8);
  assert.equal((await client.request("evaluate", { expression: "count" })).result, "41");

  await client.request("continue");
  await client.event("terminated");
  assert.deepEqual(client.cl, [
    "STRSRVJOB JOB(123456/ME/ORDERS)",
    "STRDBG PGM(TESTLIB/ORDERS) DSPMODSRC(*NO) OPMSRC(*YES) UPDPROD(*NO) SRCDBGPGM(IDEBUGGER/IDBG)",
    "RLSJOB JOB(123456/ME/ORDERS)",
    "ENDDBG",
    "ENDSRVJOB",
  ]);
  await client.request("disconnect");
});

test("breakpoints are replaced, also in a copybook", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 4, 5);
  assert.deepEqual((await client.set_breakpoints(MEMBER, 8)).breakpoints, [{ verified: true, line: 8 }]);
  // The constants have no code: the breakpoint moves to the next statement, which is in the member
  assert.equal((await client.set_breakpoints(COPYBOOK, 1)).breakpoints[0].verified, true);
  await client.set_breakpoints(COPYBOOK);
  assert.equal((await client.set_breakpoints("/work/customer.rpgle", 1)).breakpoints[0].verified, false);

  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 8);
  await client.request("disconnect", { terminateDebuggee: true });
});

test("a source without a file in VS Code is shown from the debug view", async () => {
  await launch();
  await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 9 }] });
  await client.until_stopped("configurationDone");
  const frame = await client.top_frame();
  assert.equal(frame.line, 9);
  assert.equal(frame.source.sourceReference, TEXT);
  assert.equal(frame.source.name, "ORDERS.rpgle");      // VS Code takes the language from the extension
  assert.equal(frame.source.origin, "SOURCE FILE");
  const { content } = await client.request("source", { source: frame.source, sourceReference: TEXT });
  assert.equal(content.split("\n").length, 16);
  assert.match(content, /inz\('Müller 100%'\)/);
  await client.request("disconnect");
  assert.ok(client.cl.includes("ENDJOB JOB(123456/ME/ORDERS) OPTION(*IMMED)"));
});

test("the local file is found without a breakpoint in it", async () => {
  const local = "/work/orders/src/testlib/qrpglesrc/orders.rpgle";
  await launch({ files: ["/work/orders/src/testlib/qcpysrc/orders.rpgle", local], env: { FAKE_SOURCE_CHANGED: "1" } });
  await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 9 }] });
  await client.until_stopped("configurationDone");
  const frame = await client.top_frame();
  assert.equal(frame.source.path, local);
  assert.equal(frame.source.sourceReference, undefined);
  assert.equal(frame.line, 7);              // line of the file, not of the view
  // The text of the view isn't shown, but the warning about a changed source still is
  await client.wait(message => message.event === "output" && /changed after/.test(message.body.output));

  assert.equal((await client.top_frame()).source.path, local);
  assert.deepEqual(client.searched, ["TESTLIB/QRPGLESRC/ORDERS"]);
  await client.request("disconnect");
});

test("equal local files are not guessed", async () => {
  await launch({ files: ["/a/qrpglesrc/orders.rpgle", "/b/qrpglesrc/orders.rpgle"] });
  await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 9 }] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).source.sourceReference, TEXT);
  await client.wait(message => message.event === "output" && /several files/.test(message.body.output));
  await client.request("disconnect");
});

test("a source that was changed after the compilation is shown with a warning", async () => {
  await launch({ env: { FAKE_SOURCE_CHANGED: "1" } });
  const { content } = await client.request("source", { sourceReference: TEXT });
  assert.equal(content.split("\n").length, 16);
  // Events come after the response, and only one although the text is read in several parts
  const is_warning = (message: Message) => message.event === "output" && /changed after/.test(message.body.output);
  await client.wait(is_warning);
  await client.request("disconnect");
  assert.equal(client.messages.filter(is_warning).length, 1);
});

test("an error in the program stops the debugger", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  await client.request("evaluate", { expression: "name = 'BOOM'", context: "repl" });
  const stopped = await client.until_stopped("continue");
  assert.equal(stopped.body.reason, "exception");
  assert.equal(stopped.body.text, "MCH1211: Text of message MCH1211");
  await client.request("disconnect");
});

test("attach: breakpoint while the program runs, pause, detach without ending the job", async () => {
  client = new Client();
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", stopOnEntry: false });
  await client.event("initialized");
  await client.request("configurationDone");

  const paused = await client.until_stopped("pause");
  assert.equal(paused.body.reason, "pause");
  // Anywhere in the loop
  assert.match((await client.top_frame()).name, /^(ADD \(TESTLIB\/ORDERS\)|TESTLIB\/ORDERS)$/);
  await client.request("continue");

  await client.until_stopped("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 5 }] });
  assert.equal((await client.top_frame()).line, 5);
  await client.until_stopped("continue");

  await client.request("disconnect");
  await client.event("terminated");
  assert.ok(!client.cl.some(command => command.startsWith("RLSJOB") || command.startsWith("ENDJOB")));
  assert.deepEqual(client.cl.slice(-2), ["ENDDBG", "ENDSRVJOB"]);
});

test("files in production libraries: the configuration comes before the setting of the connection", async () => {
  const runs: [boolean, unknown, string, number][] = [
    [false, undefined, "NO", 0], [true, undefined, "YES", 1], [true, false, "NO", 0], [false, true, "YES", 0], [true, true, "YES", 0],
    // Not a boolean: never allowed by mistake
    [true, "no", "NO", 0],
  ];
  for (const [update_production_files, updateProductionFiles, expected, notices] of runs) {
    await launch({ update_production_files }, { updateProductionFiles });
    const text = JSON.stringify([update_production_files, updateProductionFiles]);
    assert.match(client.cl.find(command => command.startsWith("STRDBG"))!, new RegExp(` UPDPROD\\(\\*${expected}\\) `), text);
    assert.equal(client.messages.filter(({ event, body }) => event === "output" && /production libraries.*connection settings/.test(body.output)).length, notices, text);
    await client.request("disconnect", { terminateDebuggee: true });
  }
  // An active job, and one that is caught at a service entry point
  client = new Client({ update_production_files: true });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", stopOnEntry: false });
  assert.ok(client.commands.some(command => command.startsWith("ATTACH\t123456/ME/LOOP\t0\t1\t")));
  await client.request("disconnect");
  client = new Client({ update_production_files: true });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: true });
  await client.event("initialized");
  assert.ok(client.commands.some(command => /^ATTACH\t[^\t]+\t0\t1\t/.test(command)));
  await client.request("disconnect");
});

test("a failed start ends the submitted job", async () => {
  client = new Client({ job: "123456/ME/WRONG" });
  await client.request("initialize");
  const response = await client.raw("launch", { program: "TESTLIB/ORDERS" });
  assert.equal(response.success, false);
  assert.match(response.message, /CPF3520/);
  await client.event("terminated");
  assert.deepEqual(client.ended_jobs, ["123456/ME/WRONG"]);
});

test("a failed start tells the reason, not only that a command has failed", async () => {
  const start = async (command: string, args: object, env = {}) => {
    client = new Client({ env });
    await client.request("initialize");
    const { success, message } = await client.raw(command, { program: "TESTLIB/ORDERS", ...args });
    assert.equal(success, false);
    return message;
  };
  // IBM i returns CPF0001 and CPF1999, the message before that has the reason
  assert.match(await start("launch", {}, { FAKE_NO_AUTHORITY: "STRSRVJOB" }), /^CPD0032: /);
  await client.event("terminated");
  assert.deepEqual(client.ended_jobs, ["123456/ME/ORDERS"]);
  assert.match(await start("launch", {}, { FAKE_NO_AUTHORITY: "STRDBG" }), /^CPD0032: /);
  await client.event("terminated");
  // It comes from another stream than the answer
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(client.cl.includes("ENDSRVJOB"));
  assert.match(await start("attach", { serviceEntryPoint: { user: "ME" } }, { FAKE_NO_AUTHORITY: "STRDBG" }), /^CPD0032: /);
  assert.equal(await start("launch", { program: "TESTLIB/NOPE" }), "CPF1912: Program NOPE in library TESTLIB cannot be accessed.");
  // All others have the reason themselves
  client = new Client({ job: "123456/ME/WRONG" });
  await client.request("initialize");
  assert.match((await client.raw("launch", { program: "TESTLIB/ORDERS" })).message, /^CPF3520: /);
});

test("wrong input is rejected before a job is submitted", async () => {
  client = new Client();
  assert.equal((await client.raw("launch", { program: "ORDERS" })).success, false);
  assert.equal((await client.raw("launch", { program: "A/B", servicePrograms: ["A/B) X("] })).success, false);
  assert.equal((await client.raw("attach", { program: "A/B", job: "ME" })).success, false);
  assert.equal(client.submitted.length, 0);
});

test("without *RLSJOB the session still starts, with a message", async () => {
  await launch({ env: { FAKE_NO_RLSJOB: "1" }, job: "123456/ME/LOOP" });
  const log = await client.wait(message => message.event === "output" && /RLSJOB/.test(message.body.output));
  assert.ok(log);
  await client.request("disconnect");
});

test("the host program cleans up if the connection is lost", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  client.process!.stdin!.end();
  await client.event("terminated");
  assert.deepEqual(client.cl.slice(-2), ["ENDDBG", "ENDSRVJOB"]);
});

/** Names of the call stack: the current position first */
async function stack(): Promise<string[]> {
  const { stackFrames, totalFrames } = await client.request("stackTrace", { threadId: 1 });
  assert.equal(totalFrames, stackFrames.length);
  return stackFrames.map((frame: any) => `${frame.name}:${frame.line}`);
}

test("call stack, and the variables of each entry", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  assert.deepEqual(await stack(), [
    "ADD (TESTLIB/ORDERS):13", "TESTLIB/ORDERS:7", "TESTLIB/CALLER statement 500:0", "QSYS/QCMD:0",
  ]);
  const { stackFrames } = await client.request("stackTrace", { threadId: 1, startFrame: 1, levels: 1 });
  assert.deepEqual(stackFrames.map((frame: any) => [frame.id, frame.line, frame.source.path]), [[2, 7, MEMBER]]);

  assert.equal((await client.request("evaluate", { expression: "extra", frameId: 1 })).result, "1");
  assert.match((await client.raw("evaluate", { expression: "extra", frameId: 2 })).message, /CPF7E12/);

  const names = async (frameId: number) => {
    const result: Record<string, string[]> = {};
    for (const scope of (await client.request("scopes", { frameId })).scopes)
      result[scope.name] = (await client.request("variables", { variablesReference: scope.variablesReference }))
        .variables.map((variable: any) => `${variable.name}=${variable.value}`);
    return result;
  };
  const globals = ["COUNT=1", "DS=", "LINES=Array(3)", "NAME=A", "TAB=Array(250)"];
  assert.deepEqual(await names(1), { Locals: ["EXTRA=1", "INNER=(CPF7E12: Text of message CPF7E12)"], Globals: globals });
  assert.deepEqual(await names(2), { Locals: ["MAINVAR=(CPF7E12: Text of message CPF7E12)"], Globals: globals });
  assert.deepEqual((await client.request("scopes", { frameId: 3 })).scopes, []);
  await client.request("disconnect");
});

test("structures and arrays are expanded, values can be changed", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  const { scopes } = await client.request("scopes", { frameId: 1 });
  const globals = scopes.find((scope: any) => scope.name === "Globals").variablesReference;
  const open = async (variablesReference: number, args = {}) =>
    (await client.request("variables", { variablesReference, ...args })).variables as any[];
  const find = (list: any[], name: string) => list.find(variable => variable.name === name);
  const top = await open(globals);

  const ds = await open(find(top, "DS").variablesReference);
  assert.deepEqual(ds.map(variable => variable.name), ["A", "SUB"]);
  const [b] = await open(find(ds, "SUB").variablesReference);
  assert.deepEqual([b.name, b.value, b.evaluateName], ["B", "x\ty", "DS.SUB.B"]);

  // VS Code reads large arrays in parts
  const tab = find(top, "TAB");
  assert.equal(tab.indexedVariables, 250);
  const part = await open(tab.variablesReference, { filter: "indexed", start: 200, count: 50 });
  assert.equal(part.length, 50);
  assert.deepEqual([part[0].name, part[0].value, part[49].evaluateName, part[49].value], ["(201)", "2010", "TAB(250)", "2500"]);

  const lines = await open(find(top, "LINES").variablesReference);
  assert.deepEqual(lines.map(variable => variable.name), ["(1)", "(2)", "(3)"]);
  assert.deepEqual((await open(lines[1].variablesReference)).map(field => [field.name, field.value, field.evaluateName]),
    [["QTY", "5", "LINES.QTY(2)"], ["ITEM", "nut", "LINES.ITEM(2)"]]);

  // Text gets its quotes by itself, a number doesn't
  assert.equal((await client.request("setVariable", { variablesReference: globals, name: "NAME", value: "Bolt" })).value, "Bolt");
  assert.equal((await client.request("setVariable", { variablesReference: globals, name: "COUNT", value: "12" })).value, "12");
  assert.equal((await client.request("evaluate", { expression: "count", frameId: 1 })).result, "12");
  assert.equal((await client.raw("setVariable", { variablesReference: globals, name: "DS", value: "1" })).success, false);
  await client.request("disconnect");
});

test("a language without a list of variables shows a message", async () => {
  await launch({ env: { FAKE_NO_VARIABLES: "1" } });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  const { scopes: [scope] } = await client.request("scopes", { frameId: 1 });
  const { variables: [message] } = await client.request("variables", { variablesReference: scope.variablesReference });
  assert.match(message.value, /can't list the variables/);
  await client.request("disconnect");
});

test("step into a procedure and out of it", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  await client.until_stopped("stepIn");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):13");
  const stopped = await client.until_stopped("stepOut");
  assert.equal(stopped.body.reason, "step");
  assert.equal((await stack())[0], "TESTLIB/ORDERS:8");

  // The caller of the program has no debug data
  const failed = await client.raw("stepOut");
  assert.match(failed.message, /No caller has debug data/);
  // No breakpoint is left over: the program runs to its end
  await client.request("continue");
  await client.event("terminated");
});

test("step out of a recursive procedure stops in the right call", async () => {
  await launch({ env: { FAKE_RECURSION: "1" } });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  await client.until_stopped("stepIn");
  await client.until_stopped("stepIn");
  assert.deepEqual((await stack()).slice(0, 3), ["ADD (TESTLIB/ORDERS):13", "ADD (TESTLIB/ORDERS):13", "TESTLIB/ORDERS:7"]);
  // The deeper call of ADD passes the same statements first
  await client.until_stopped("stepOut");
  assert.deepEqual((await stack()).slice(0, 2), ["ADD (TESTLIB/ORDERS):14", "TESTLIB/ORDERS:7"]);
  await client.request("disconnect");
});

test("a breakpoint ends a step out, and stays", async () => {
  client = new Client();
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", stopOnEntry: false });
  await client.event("initialized");
  await client.request("configurationDone");
  await client.until_stopped("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 13 }] });
  await client.set_breakpoints(MEMBER, 8, 13, 14);
  assert.equal((await client.top_frame()).line, 13);
  assert.equal((await client.until_stopped("stepOut")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 14);
  assert.equal((await client.until_stopped("stepOut")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 8);
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 13);
  await client.request("disconnect");
});

test("conditional breakpoint", async () => {
  await launch();
  const { breakpoints } = await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [
    { line: 4, condition: "count = 77" }, { line: 6, condition: "count = 1" }, { line: 8, condition: "nix = 1" },
  ] });
  assert.deepEqual(breakpoints.map((entry: any) => [entry.verified, entry.line]), [[true, 4], [true, 7], [false, 8]]);
  assert.match(breakpoints[2].message, /CPF7E12/);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 7);
  await client.request("continue");
  await client.event("terminated");
});

test("C program: = compares in a condition, it doesn't change the variable", async () => {
  await launch({ env: { FAKE_C: "1" } });
  const { breakpoints } = await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 7, condition: "count = 1" }] });
  assert.equal(breakpoints[0].verified, true, breakpoints[0].message);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 7);
  await client.request("disconnect");
});

test("a handler that runs between select() and read() doesn't block the host program", async () => {
  client = new Client({ env: { FAKE_LATE_HANDLER: "1" } });
  const events: string[] = [];
  const host = new HostClient(client.open(), name => events.push(name), () => undefined);
  const wait = async (name: string) => {
    for (const limit = Date.now() + 9_000; !events.includes(name); await new Promise(resolve => setTimeout(resolve, 5)))
      assert.ok(Date.now() < limit, `No event ${name}`);
    events.length = 0;
  };
  await host.request("ATTACH", ["123456/ME/LOOP", "0", "0", "TESTLIB/ORDERS"]);
  const { data: views } = await host.request("VIEWS");
  await host.request("BREAK", [views.find(fields => fields.includes("*TEXT"))![0], 9]);
  // The job is only stopped while a request is on its way, and the handler reads that request.
  // Afterwards, the host program has to wait for input again (event of the simulation).
  for (let i = 0; i < 5; i++) {
    const paused = host.request("PAUSE");
    await wait("STOP");
    await host.request("GO");
    await wait("WAITING");
    await paused;
  }
});

test("lines are complete and not repeated when a handler interrupts the output", async () => {
  client = new Client({ env: { FAKE_WRITE: "1" } });
  let stops = 0;
  let is_done = false;
  const host = new HostClient(client.open(), name => {
    if (name === "STOP" && !is_done) {
      stops++;
      host.request("GO").catch(() => undefined);
    }
  }, () => undefined);
  await host.request("ATTACH", ["123456/ME/LOOP", "0", "0", "TESTLIB/ORDERS"]);
  const { data: views } = await host.request("VIEWS");
  const view = views.find(fields => fields.includes("*TEXT"))![0];
  const { data: expected } = await host.request("SOURCE", [view]);
  assert.equal(expected.length, 16);
  await host.request("BREAK", [view, 9]);
  for (let i = 0; i < 20; i++)
    assert.deepEqual((await host.request("SOURCE", [view])).data, expected);
  assert.ok(stops > 20, `${stops} stops`);
  is_done = true;
  await host.request("QUIT").catch(() => undefined);
});

test("step out stops at a breakpoint whose condition isn't met, and the condition stays", async () => {
  client = new Client();
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", stopOnEntry: false });
  await client.event("initialized");
  await client.request("configurationDone");
  await client.until_stopped("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 8, condition: "count = 77" }, { line: 13 }] });
  assert.equal((await client.top_frame()).line, 13);
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.equal((await client.top_frame()).line, 8);
  // Not met: line 8 is passed
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 13);
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 13);
  // Met
  await client.request("evaluate", { expression: "count = 76", context: "repl" });
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 8);
  await client.request("disconnect");
});

test("paused in a system program: step out and the call stack start at the program", async () => {
  client = new Client({ env: { FAKE_SYSTEM_CALL: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  await client.request("configurationDone");
  await client.until_stopped("pause");
  const { stackFrames } = await client.request("stackTrace", { threadId: 1 });
  const id = (name: string) => stackFrames.find((frame: any) => frame.name.startsWith(name)).id;
  assert.equal((await client.request("evaluate", { expression: "extra", frameId: id("QSYS/QRNXIO") })).result, "1");
  assert.match((await client.raw("evaluate", { expression: "count", frameId: id("TESTLIB/CALLER") })).message, /no debug data/);
  // Out of ADD, not to the next statement of ADD. Line 10 of the view is line 8 of the member.
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.equal((await stack())[0], "TESTLIB/ORDERS:10");
  await client.request("disconnect");
});

test("a global variable with the name of a local one is not shown with the wrong value", async () => {
  await launch({ env: { FAKE_SAME_NAME: "1" } });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  const { scopes } = await client.request("scopes", { frameId: 1 });
  const globals = scopes.find((scope: any) => scope.name === "Globals").variablesReference;
  const { variables } = await client.request("variables", { variablesReference: globals });
  const name = variables.find((variable: any) => variable.name === "NAME");
  assert.deepEqual([name.value, name.evaluateName], ["(hidden by the local variable)", undefined]);
  assert.equal((await client.raw("setVariable", { variablesReference: globals, name: "NAME", value: "x" })).success, false);
  await client.request("disconnect");
});

async function wait_for_call(serviceEntryPoint: unknown, args: object = {}, env: NodeJS.ProcessEnv = {}): Promise<void> {
  client = new Client({ env });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint, ...args });
  await client.event("initialized");
}

test("service entry point: the first job that calls the program is debugged", async () => {
  await wait_for_call({ procedure: "add" });
  assert.ok(client.messages.some(message => /Waiting until a job of ME calls TESTLIB\/ORDERS \(ADD\)/.test(message.body?.output)));
  assert.ok(client.cl.includes("SBREAK 15 USER ME"));
  await client.set_breakpoints(MEMBER, 8);
  assert.ok(!client.messages.some(message => message.event === "stopped"));
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):13");
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 8);
  // The job doesn't stop at the entry point again
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 8);
  await client.request("disconnect");
  await client.event("terminated");
  assert.equal(client.cl.filter(command => /^STRSRVJOB/.test(command)).length, 1);
  assert.equal(client.cl.filter(command => command === "ENDDBG").length, 2);
  assert.ok(!client.cl.some(command => command.startsWith("ENDJOB")));
});

test("restart: a job that was not started by the session runs on", async () => {
  const restart = { restart: true, terminateDebuggee: true };
  for (const start of [() => wait_for_call(true), async () => {
    client = new Client();
    await client.request("initialize");
    await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/X" });
  }]) {
    await start();
    await client.request("disconnect", restart);
    assert.ok(client.cl.includes("ENDSRVJOB"));
    assert.ok(!client.cl.some(command => command.startsWith("ENDJOB")));
  }
  // An own batch job is started again, so the old one must end
  client = new Client();
  await client.request("initialize");
  await client.request("launch", { program: "TESTLIB/ORDERS" });
  await client.request("disconnect", restart);
  assert.ok(client.cl.some(command => command.startsWith("ENDJOB")));
});

test("service entry point with a condition: other jobs run on", async () => {
  await wait_for_call({ user: "BEN", procedure: "ADD", condition: "count < 9 and count > 3" });
  assert.ok(client.cl.includes("SBREAK 15 USER BEN"));
  assert.ok(client.messages.some(message => /CALL1 doesn't meet the condition/.test(message.body?.output)));
  // The simulated debugger doesn't know "<", so the breakpoint has no condition
  assert.equal(messages_like(/Only the first call/), 0);
  await client.until_stopped("configurationDone");
  assert.equal((await client.request("evaluate", { expression: "count" })).result, "5");
  assert.equal((await client.request("threads")).threads[0].name, "123456/BEN/CALL2");
  await client.request("disconnect");
  await client.event("terminated");
  assert.deepEqual(client.cl.filter(command => /SRVJOB/.test(command)),
    ["STRSRVJOB JOB(123456/BEN/CALL1)", "ENDSRVJOB", "STRSRVJOB JOB(123456/BEN/CALL2)", "ENDSRVJOB"]);
});

test("service entry point with a condition that a later call of the same job meets", async () => {
  await wait_for_call({ procedure: "ADD", condition: "count = 1" });
  await client.set_breakpoints(MEMBER, 8);
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):13");
  assert.equal((await client.request("evaluate", { expression: "count" })).result, "1");
  assert.equal((await client.request("threads")).threads[0].name, "123456/ME/CALL1");
  // Only the breakpoint of the user is left
  for (let i = 0; i < 3; i++) {
    await client.until_stopped("continue");
    assert.equal((await client.top_frame()).line, 8);
  }
  await client.request("disconnect");
});

test("service entry point with a condition that IBM i refuses: a later call of the same job is still found", async () => {
  for (const condition of ["NOT (count <> 1)", "count == 1", "!(count != 1)"]) {
    await wait_for_call({ procedure: "ADD", condition });
    await client.until_stopped("configurationDone");
    assert.equal((await client.request("evaluate", { expression: "count" })).result, "1");
    assert.equal((await client.request("threads")).threads[0].name, "123456/ME/CALL1");
    assert.equal(messages_like(/Only the first call/), 0);
    assert.equal(client.commands.some(command => /^BREAK\t\d+\t\d+\tcount = 1$/i.test(command)), condition !== "NOT (count <> 1)");
    await client.request("disconnect");
  }
});

test("service entry point in C: IBM i doesn't check later calls of the job if it compares something in a wrong way", async () => {
  // The price is -12.34, and IBM i ignores its decimals
  for (const [condition, is_given] of [["count == 1 && price < -12", false], ["count == 1 && price == -12.34", false], ["count == 1 && name > '0'", false], ["count == 1", true]] as const) {
    await wait_for_call({ procedure: "add", condition }, {}, { FAKE_C: "1", FAKE_DECIMAL: "1" });
    await client.until_stopped("configurationDone");
    assert.equal((await client.request("threads")).threads[0].name, "123456/ME/CALL1", condition);
    assert.equal((await evaluate("count")).result, "1");
    assert.deepEqual(client.commands.filter(command => command.startsWith("BREAK\t")).map(command => command.split("\t")[3] ?? ""), [is_given ? condition : ""], condition);
    await client.request("disconnect");
  }
});

test("service entry point with a condition: an error in the program is not the call", async () => {
  await wait_for_call({ procedure: "ADD", condition: "count = 1" }, {}, { FAKE_ERROR: "1" });
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):15");
  assert.equal((await client.request("evaluate", { expression: "count" })).result, "1");
  await client.request("disconnect");
});

test("service entry point: the main procedure", async () => {
  await wait_for_call(true);
  assert.ok(client.cl.includes("SBREAK 6 USER ME"));
  await client.request("disconnect");
  client.processes.forEach(entry => entry.kill());
  await wait_for_call(true, {}, { FAKE_MAIN: "main" });
  assert.ok(client.cl.includes("SBREAK 6 USER ME"));
  await client.request("disconnect");
  client.processes.forEach(entry => entry.kill());
  // Any other name: the wrong procedure would never be called, so the user has to choose
  client = new Client({ env: { FAKE_MAIN: "PROCESS" } });
  assert.match((await client.raw("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: true })).message, /name of the procedure: PROCESS, ADD/);
});

test("service entry point: disconnect while the caught job is taken over", async () => {
  let go_on = () => { };
  let is_opening = () => { };
  const opening = new Promise<void>(resolve => { is_opening = resolve; });
  client = new Client({ before_open: count => count === 0 ? Promise.resolve() : new Promise(resolve => { go_on = resolve; is_opening(); }) });
  await client.request("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: true });
  await opening;
  const disconnected = client.request("disconnect");
  go_on();
  await disconnected;
  await client.event("terminated");
  await client.wait(() => client.processes.every(entry => entry.exitCode !== null || entry.signalCode !== null));
  assert.equal(client.processes.length, 2);
  // The second host program never got hold of the job, and the first one let it run on
  assert.ok(!client.cl.some(command => command.startsWith("STRSRVJOB")));
  assert.ok(client.cl.includes("CL: job 1 runs on".slice(4)));
  assert.ok(!client.messages.some(message => message.event === "initialized"));
});

test("service entry point: a condition that can't be checked ends the session, not the job", async () => {
  client = new Client();
  await client.request("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: { condition: "nix = 1" } });
  await client.event("terminated");
  assert.ok(client.messages.some(message => /CPF7E12/.test(message.body?.output)));
  assert.ok(!client.cl.some(command => command.startsWith("ENDJOB")));
  assert.equal(client.cl.filter(command => command === "ENDSRVJOB").length, 1);
});

test("service entry point: errors at the start", async () => {
  client = new Client();
  assert.match((await client.raw("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: { user: "NOBODY" } })).message, /CPF0609/);
  await client.request("disconnect");
  client = new Client();
  await client.request("initialize");
  assert.match((await client.raw("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: { user: "TAKEN" } })).message, /call of ORDERS by TAKEN. Most likely, another debug session .*CPF7102/);
  await client.event("terminated");
  client = new Client();
  assert.match((await client.raw("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: { procedure: "nix" } })).message, /not found/);
  client = new Client();
  assert.match((await client.raw("attach", { serviceEntryPoint: { serviceProgram: "TESTLIB/SRV" } })).message, /name of the procedure/);
  assert.match((await client.raw("attach", { program: "A/B", serviceEntryPoint: { condition: "A = 1 AND B" } })).message, /needs comparisons/);
});

test("service entry point: disconnect while waiting", async () => {
  client = new Client({ env: { FAKE_NO_CALLS: "1" } });
  await client.request("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: true });
  await client.request("disconnect");
  await client.event("terminated");
  assert.equal(client.cl.at(-1), "ENDDBG");
});

test("the elements of a watched array can be told apart", async () => {
  await launch({}, { watch: ["TAB(1..3)"] });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  const { scopes: [scope] } = await client.request("scopes", { frameId: 1 });
  const { variables: [tab] } = await client.request("variables", { variablesReference: scope.variablesReference });
  const { variables } = await client.request("variables", { variablesReference: tab.variablesReference });
  assert.deepEqual(variables.map((entry: any) => `${entry.name}=${entry.value}`), ["TAB(1)=10", "TAB(2)=20", "TAB(3)=30"]);
  await client.request("disconnect");
});

test("watched variables", async () => {
  await launch({}, { watch: ["count", "ds", "nix", "count = 9"] });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  const { scopes: [scope] } = await client.request("scopes", { frameId: 1 });
  assert.equal(scope.name, "Watched");
  const { variables } = await client.request("variables", { variablesReference: scope.variablesReference });
  assert.deepEqual(variables.map((variable: any) => `${variable.name}: ${variable.value}`),
    ["count: 1", "ds: {A = 1, SUB.B = x\ty}", "nix: (CPF7E12: Text of message CPF7E12)", "count = 9: (Not a variable)"]);
  const ds = await client.request("variables", { variablesReference: variables[1].variablesReference });
  assert.deepEqual(ds.variables.map((field: any) => field.name), ["A", "SUB"]);
  assert.equal((await client.request("setVariable", { variablesReference: scope.variablesReference, name: "count", value: "3" })).value, "3");

  // An expression in the Watch view is evaluated at every stop and must not change anything
  assert.equal((await client.raw("evaluate", { expression: "count = 9", context: "watch", frameId: 1 })).success, false);
  assert.equal((await client.request("evaluate", { expression: "count", context: "watch", frameId: 1 })).result, "3");
  await client.request("disconnect");
});

/** The variables of a scope, or of an entry in it */
async function children(variablesReference: number, args = {}): Promise<any[]> {
  return (await client.request("variables", { variablesReference, ...args })).variables;
}

async function scope(name: string, frameId = 1): Promise<number> {
  return (await client.request("scopes", { frameId })).scopes.find((entry: any) => entry.name === name).variablesReference;
}

/** Choose "Break on Value Change" for a variable */
async function watch(scope_name: string, name: string): Promise<string> {
  const variablesReference = await scope(scope_name);
  await children(variablesReference);
  return (await client.request("dataBreakpointInfo", { variablesReference, name })).dataId;
}

test("watch: the program stops when a variable changes", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 4);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  for (const wrong of [{ condition: "x" }, { hitCondition: "x" }])
    assert.equal((await client.request("setDataBreakpoints", { breakpoints: [{ dataId, ...wrong }] })).breakpoints[0].verified, false);
  const { breakpoints } = await client.request("setDataBreakpoints", { breakpoints: [{ dataId }, { dataId: "from another session" }] });
  assert.deepEqual(breakpoints.map((entry: any) => entry.verified), [true, false]);

  let stopped = await client.until_stopped("continue");
  assert.equal(stopped.body.reason, "data breakpoint");
  assert.equal(stopped.body.description, "COUNT has changed");
  assert.deepEqual(stopped.body.hitBreakpointIds, [breakpoints[0].id]);
  assert.equal((await client.top_frame()).line, 5);

  // Another one doesn't change the first one. IBM i would refuse to set it twice.
  const name = (await client.request("dataBreakpointInfo", { name: "name", frameId: 1 })).dataId;
  const both = await client.request("setDataBreakpoints", { breakpoints: [{ dataId }, { dataId: name }] });
  assert.deepEqual(both.breakpoints.map((entry: any) => entry.verified), [true, true]);
  stopped = await client.until_stopped("next");
  assert.equal(stopped.body.description, "name has changed");
  assert.equal((await client.top_frame()).line, 7);

  await client.request("setDataBreakpoints", { breakpoints: [] });
  await client.request("continue");
  await client.event("terminated");
});

test("watch: a breakpoint at the same line, and entries that can't be watched", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 4, 5);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  assert.equal((await client.request("dataBreakpointInfo", { name: "COUNT = 5", frameId: 1 })).dataId, null);
  assert.equal((await client.request("dataBreakpointInfo", { name: "nix", variablesReference: await scope("Globals") })).dataId, null);
  const unknown = (await client.request("dataBreakpointInfo", { name: "nix", frameId: 1 })).dataId;
  const { breakpoints } = await client.request("setDataBreakpoints", { breakpoints: [{ dataId }, { dataId: unknown }] });
  assert.match(breakpoints[1].message, /CPF7E12/);
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.equal((await client.top_frame()).line, 5);
  await client.request("disconnect");
});

test("watch: a local variable is not watched any more when its procedure has ended", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Locals", "EXTRA");
  const { breakpoints: [{ id }] } = await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):14");

  // Its storage is used for something else later. That is no change of the variable, so nothing stops.
  const from = client.messages.length;
  await client.request("continue");
  await client.event("terminated");
  assert.ok(!client.messages.slice(from).some(message => message.event === "stopped"));
  const lost = client.messages.find(message => message.event === "breakpoint")!;
  assert.deepEqual([lost.body.breakpoint.id, lost.body.breakpoint.verified], [id, false]);
  assert.match(lost.body.breakpoint.message, /EXTRA is not watched any more/);
});

test("watch: the first value of a local variable in a new call is no change", async () => {
  await launch({ env: { FAKE_ENTRY: "1" } });
  await client.set_breakpoints(MEMBER, 13, 8);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Locals", "EXTRA");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  // Not at line 14, which looks like the start of a procedure here
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 8);
  await client.request("disconnect");
});

test("watch: the end of a local variable doesn't end a step", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 13, 8);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Locals", "EXTRA");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  await client.until_stopped("next");
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 8);
  assert.equal((await client.until_stopped("next")).body.reason, "step");
  assert.equal((await client.top_frame()).line, 9);
  assert.ok(client.messages.some(message => message.event === "breakpoint"));
  await client.request("disconnect");
});

test("several threads: call stack, variables and step of each", async () => {
  await launch({ env: { FAKE_THREADS: "1" } }, { multiThreaded: true });
  assert.equal(client.submitted[0].multi_threaded, true);
  await client.set_breakpoints(MEMBER, 7);
  assert.equal((await client.until_stopped("configurationDone")).body.threadId, 1);
  assert.deepEqual((await client.request("threads")).threads, [{ id: 1, name: "Initial thread 1" }, { id: 2, name: "Thread 2" }]);

  const { stackFrames: [first] } = await client.request("stackTrace", { threadId: 1 });
  const { stackFrames: [second] } = await client.request("stackTrace", { threadId: 2 });
  assert.deepEqual([first.name, first.line, second.name, second.line], ["TESTLIB/ORDERS", 7, "ADD (TESTLIB/ORDERS)", 13]);
  assert.notEqual(first.id, second.id);
  assert.equal((await client.request("evaluate", { expression: "extra", frameId: second.id })).result, "2");
  assert.equal((await client.request("evaluate", { expression: "count", frameId: first.id })).result, "1");
  assert.match((await client.raw("evaluate", { expression: "extra", frameId: first.id })).message, /CPF7E12/);
  assert.deepEqual((await children(await scope("Locals", second.id))).map(entry => `${entry.name}=${entry.value}`)[0], "EXTRA=2");

  const stepped = await client.until_stopped("next", { threadId: 2 });
  assert.deepEqual([stepped.body.reason, stepped.body.threadId], ["step", 2]);
  const { stackFrames: [top] } = await client.request("stackTrace", { threadId: 2 });
  assert.deepEqual([top.name, top.line], ["ADD (TESTLIB/ORDERS)", 14]);
  await client.request("disconnect");
});

test("several threads: another thread doesn't end a step out", async () => {
  await launch({ env: { FAKE_THREADS: "1" } });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  // The second thread passes line 8 before the procedure returns there
  const stopped = await client.until_stopped("stepOut", { threadId: 1 });
  assert.deepEqual([stopped.body.reason, stopped.body.threadId], ["step", 1]);
  assert.equal((await stack())[0], "TESTLIB/ORDERS:8");
  await client.request("disconnect");
});

async function launch_c(line: number, env: NodeJS.ProcessEnv = {}): Promise<void> {
  await launch({ env: { FAKE_C: "1", ...env } });
  await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line }] });
  await client.until_stopped("configurationDone");
}

test("C: local and global variables, arrays, pointers and texts", async () => {
  await launch_c(15);
  const text = (list: any[]) => list.map(({ name, value }) => `${name}=${value}`);
  const find = (list: any[], name: string) => list.find(entry => entry.name === name).variablesReference;
  const locals = await scope("Locals");
  const list = await children(locals);
  assert.deepEqual(text(list), ["extra=1", "grid=Array(2, 3)", "item=SPP:C01253FC3C001110", "parts=Array(2)", "words=Array(2)"]);

  // What a pointer points to. The next one is NULL.
  const item = await children(find(list, "item"));
  assert.deepEqual(text(item), ["code=\"bolt\"", "id=5", "next=NULL"]);
  assert.deepEqual(item.map(entry => entry.evaluateName), ["(*item).code", "(*item).id", "(*item).next"]);
  assert.equal(find(item, "next"), 0);

  const row = (await children(find(list, "grid")))[1];
  assert.deepEqual(text(await children(row.variablesReference)), ["[0]=4", "[1]=5", "[2]=6"]);
  const parts = await children(find(list, "parts"));
  assert.deepEqual(text(await children(parts[1].variablesReference)), ["id=21"]);
  // An address that can't be read as a text is shown as it is
  assert.deepEqual(text(await children(find(list, "words"))), ["[0]=\"one\"", "[1]=SPP:C01253FC3C001110"]);

  // Names in the source that the debugger doesn't know are left out
  const globals = await scope("Globals");
  assert.deepEqual(text(await children(globals)), ["count=1", "ds=", "name=\"A\""]);
  await client.request("disconnect");
});

test("C: variables of a block with a name the debugger can't read", async () => {
  await launch_c(16, { FAKE_NULL: "1" });
  assert.deepEqual((await children(await scope("Locals"))).map(entry => entry.name), ["extra", "grid", "item", "parts", "words"]);
  await client.request("disconnect");
});

test("C++: the names in the call stack are those of the source", async () => {
  await launch_c(15, { FAKE_CPP: "1" });
  assert.deepEqual((await stack()).slice(0, 2), ["Order::add(int) (TESTLIB/ORDERS):15", "TESTLIB/ORDERS:9"]);
  const dataId = await watch("Locals", "extra");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.equal((await stack())[0], "TESTLIB/ORDERS:10");
  await client.request("disconnect");
});

const set_text_breakpoints = (...lines: number[]) =>
  client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: lines.map(line => ({ line })) });

/** FAKE_LAST: a program that runs again and again, with a watch for its global variable */
async function attach_with_watch(kind: string, env: NodeJS.ProcessEnv = {}): Promise<void> {
  client = new Client({ env: { FAKE_C: "1", FAKE_LAST: kind, ...env } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", stopOnEntry: false });
  await client.event("initialized");
  await client.request("configurationDone");
  await client.until_stopped("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 6 }] });
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId: await watch("Globals", "count") }] });
  await set_text_breakpoints();
}

test("C: a watch notices each change by the last statement of a function", async () => {
  await attach_with_watch("1");
  const values: number[] = [];
  for (let i = 0; i < 4; i++) {
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
    values.push(+(await client.request("evaluate", { expression: "count", context: "repl" })).result);
  }
  assert.deepEqual(values, [0, 100, 200, 300].map(more => values[0] + more));

  // A breakpoint of the user in this function stops as usual, and also after the watch was removed
  await set_text_breakpoints(15);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  await client.request("setDataBreakpoints", { breakpoints: [] });
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  await set_text_breakpoints(6);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 6);
  await client.request("disconnect");
});

test("C: the own breakpoints of a watch don't stop at a condition over several lines", async () => {
  await attach_with_watch("1", { FAKE_PARTS: "1" });
  for (let i = 0; i < 4; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  // The host program doesn't even tell them. The extension would let the program go on
  assert.deepEqual(client.commands.filter(command => command.startsWith("SKIP")), []);
  // One of the user does, once in each pass
  await set_text_breakpoints(6);
  const reasons: string[] = [];
  for (let i = 0; i < 4; i++)
    reasons.push((await client.until_stopped("continue")).body.reason);
  assert.deepEqual(reasons, ["breakpoint", "data breakpoint", "breakpoint", "data breakpoint"]);
  await client.request("disconnect");
});

test("C: a function that is called very often doesn't make a job with a watch slow for ever", async () => {
  await attach_with_watch("MANY");
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  await client.request("continue");
  await client.wait(message => message.event === "output" && /called very often/.test(message.body.output));
  await client.request("disconnect");
});

test("C: watch of an array", async () => {
  await launch_c(6);
  const dataId = await watch("Globals", "name");
  const { breakpoints: [entry] } = await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  assert.deepEqual([entry.verified, entry.message], [true, "Only the first 128 of 200 bytes are watched"]);
  assert.equal((await client.until_stopped("continue")).body.description, "name has changed");
  assert.equal((await client.top_frame()).line, 9);
  await client.request("disconnect");
});

test("conditions with AND and OR", async () => {
  await launch();
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [
    { line: 7, condition: "count = 1 AND count = 2" }, { line: 13, condition: "count = 5 or count = 1" }] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 13);
  await client.request("disconnect");

  await launch({ env: { FAKE_C: "1" } });
  const { breakpoints } = await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 7, condition: "count = 2 OR count = 1" }] });
  assert.equal(breakpoints[0].verified, true, breakpoints[0].message);
  await client.until_stopped("configurationDone");
  await client.request("disconnect");
});

test("service entry point with AND and OR in the condition", async () => {
  await wait_for_call({ procedure: "ADD", condition: "count = 0 and extra = 5 OR (count = 5 AND name <> 'X')" });
  await client.until_stopped("configurationDone");
  assert.equal((await client.request("threads")).threads[0].name, "123456/ME/CALL2");
  await client.request("disconnect");

  // A later call of the first job: the breakpoint gets the whole condition
  await wait_for_call({ procedure: "ADD", condition: "count = 99 OR count = 1" });
  await client.until_stopped("configurationDone");
  assert.equal((await client.request("threads")).threads[0].name, "123456/ME/CALL1");
  assert.ok(!client.messages.some(message => /Only the first call/.test(message.body?.output)));
  await client.request("disconnect");
});

/** Attach to a job that runs in a loop, without VS Code: for what only the host program knows */
async function loop(env: NodeJS.ProcessEnv): Promise<{ host: HostClient, view: string, events: [string, ...string[]][], next: (name: string) => Promise<string[]> }> {
  client = new Client({ env });
  const events: [string, ...string[]][] = [];
  const host = new HostClient(client.open(), (name, fields) => { events.push([name, ...fields]); }, () => undefined);
  let position = 0;
  const next = async (name: string) => {
    for (const limit = Date.now() + 9_000; Date.now() < limit; await new Promise(resolve => setTimeout(resolve, 10)))
      while (position < events.length) {
        const event = events[position++];
        if (event[0] === name)
          return event.slice(1);
      }
    throw new Error(`No ${name}: ${JSON.stringify(events)}`);
  };
  await host.request("ATTACH", ["123456/ME/LOOP", "0", "0", "TESTLIB/ORDERS"]);
  const view = (await host.request("VIEWS")).data.find(fields => fields.includes("*TEXT"))![0];
  return { host, view, events, next };
}

test("call stack: two statements of a procedure with the same number", async () => {
  await launch({ env: { FAKE_SAME_NUMBER: "1" } });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  // Statement 300 is at line 5 and at line 7. The first one is shown, as there is no way to know it.
  assert.deepEqual((await stack()).slice(0, 2), ["ADD (TESTLIB/ORDERS):13", "TESTLIB/ORDERS:5"]);
  await client.request("disconnect");
});

test("a stop with many lines of the statement view", async () => {
  await launch({ env: { FAKE_MANY_LINES: "1", FAKE_THREADS: "1" } });
  await client.set_breakpoints(MEMBER, 13);
  const stopped = await client.until_stopped("configurationDone");
  assert.deepEqual([stopped.body.reason, stopped.body.threadId], ["breakpoint", 1]);
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):13");
  assert.deepEqual((await client.request("threads")).threads.map((thread: any) => thread.name), ["Initial thread 1", "Thread 2"]);
  await client.request("disconnect");
});

test("watch: a change right before another procedure starts is a stop", async () => {
  // The last line of ADD looks like the start of a procedure. The watch belongs to its caller.
  const { host, view, next } = await loop({ FAKE_ENTRY: "1" });
  await host.request("BREAK", [view, 9]);
  await next("STOP");
  await host.request("CLEAR", [view, 9]);
  await host.request("WATCH", ["count", view, 9, "", "1"]);
  await host.request("GO");
  const stop = await next("STOP");
  assert.deepEqual([stop[0], stop[5]], ["0000100000", "8"]);
  await host.request("QUIT");
});

test("watch: a procedure that calls itself doesn't hide a change", async () => {
  await launch({ env: { FAKE_ENTRY: "7", FAKE_RECURSION: "1" } });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Locals", "EXTRA");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  await client.set_breakpoints(MEMBER);
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  // In the first call after the change, not after all of them
  assert.equal((await stack()).filter(entry => entry.startsWith("ADD")).length, 2);
  await client.request("disconnect");
});

test("watch: C++ functions with the same name", async () => {
  // Stopped in Order::add(int), the watch is for its caller Order::add(char)
  const { host, view, events, next } = await loop({ FAKE_C: "1", FAKE_CPP: "1", FAKE_OVERLOAD: "1" });
  await host.request("BREAK", [view, 15]);
  await next("STOP");
  await host.request("CLEAR", [view, 15]);
  await host.request("WATCH", ["count", view, 9, "", "1"]);
  // The next changes are in Order::add(int), then at statement 1 of the next round
  for (const statement of ["8", "2"]) {
    await host.request("GO");
    assert.equal((await next("STOP"))[5], statement);
  }
  assert.ok(!events.some(([name]) => name === "UNWATCH"));
  await host.request("QUIT");
});

test("watch: no stop for a watch that is being removed", async () => {
  for (const env of [{ FAKE_LATE_WATCH: "1" }, { FAKE_CLEAR_ERROR: "1" }] as NodeJS.ProcessEnv[]) {
    const { host, view, events, next } = await loop(env);
    await host.request("BREAK", [view, 9]);
    await next("STOP");
    const { fields: [number] } = await host.request("WATCH", ["count", view, 9, "", "0"]);
    await host.request("CLEAR", [view, 9]);
    await host.request("GO");
    await next("STOP");
    await host.request("GO");
    const before = events.length;
    await host.request("UNWATCH", [number]).catch(error => assert.match(String(error), /CPF7E64/));
    await new Promise(resolve => setTimeout(resolve, 300));
    // A stop that came before UNWATCH is right
    assert.ok(events.slice(before).length === 0, JSON.stringify(events));
    await host.request("QUIT");
  }
});

test("watch: an error while one is removed doesn't stop the others", async () => {
  await launch({ env: { FAKE_CLEAR_ERROR: "1" } });
  await client.set_breakpoints(MEMBER, 4);
  await client.until_stopped("configurationDone");
  const count = await watch("Globals", "COUNT");
  const name = await watch("Globals", "NAME");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId: count }] });
  const { breakpoints } = await client.request("setDataBreakpoints", { breakpoints: [{ dataId: name }] });
  assert.equal(breakpoints[0].verified, true, breakpoints[0].message);
  // COUNT changes first, but it isn't watched any more
  assert.equal((await client.until_stopped("continue")).body.description, "NAME has changed");
  await client.request("disconnect");
});

test("watch: a global variable after the end of the thread it was set in", async () => {
  await launch({ env: { FAKE_THREADS: "1", FAKE_THREAD_ENDS: "1" } });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  assert.equal((await client.request("threads")).threads.length, 2);
  const { stackFrames: [second] } = await client.request("stackTrace", { threadId: 2 });
  const { dataId } = await client.request("dataBreakpointInfo", { name: "count", frameId: second.id });
  const set = async (...breakpoints: object[]) => (await client.request("setDataBreakpoints", { breakpoints })).breakpoints;
  assert.equal((await set({ dataId }))[0].verified, true);
  await set();
  await client.until_stopped("next");
  await client.until_stopped("next");
  assert.equal((await client.request("threads")).threads.length, 1);
  const [again] = await set({ dataId });
  assert.equal(again.verified, true, again.message);
  await client.request("disconnect");
});

test("a stop at an unknown position doesn't show another thread", async () => {
  await launch({ env: { FAKE_THREADS: "1", FAKE_NO_STACK: "1" } });
  await client.request("configurationDone");
  await client.until_stopped("pause");
  assert.equal((await client.request("threads")).threads.length, 2);
  const { stackFrames: [second] } = await client.request("stackTrace", { threadId: 2 });
  const { stackFrames: [unknown] } = await client.request("stackTrace", { threadId: 1 });
  assert.equal(unknown.name, "Stopped (position unknown)");
  assert.notEqual(unknown.id, second.id);
  assert.deepEqual((await client.request("scopes", { frameId: unknown.id })).scopes, []);
  await client.request("disconnect");
});

test("C: local variables that start with an underscore", async () => {
  await launch_c(15, { FAKE_UNDERSCORE: "1" });
  assert.deepEqual((await children(await scope("Locals"))).map(entry => entry.name), ["_extra"]);
  await client.request("disconnect");
});

test("C: global variables if the local ones can't be read, and another try", async () => {
  await launch_c(15, { FAKE_NO_LOCALS: "2" });
  assert.match((await children(await scope("Locals")))[0].value, /can't list the variables|CPF7E15/);
  assert.deepEqual((await children(await scope("Globals"))).map(entry => entry.name), ["count", "ds", "name"]);
  assert.equal((await children(await scope("Locals")))[0].name, "extra");
  await client.request("disconnect");
});

/** Attach to a job in which COUNT is 1 and 2 by turns, and watch COUNT */
async function watch_count(condition: string, env: NodeJS.ProcessEnv = {}): Promise<{ dataId: string, set: (condition?: string) => Promise<any> }> {
  client = new Client({ env });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  const from = client.messages.length;
  await client.set_breakpoints(MEMBER, 7);
  await client.request("configurationDone");
  await client.wait(message => message.event === "stopped", from);
  const dataId = await watch("Globals", "COUNT");
  const set = async (text?: string) => (await client.request("setDataBreakpoints", { breakpoints: [{ dataId, condition: text }] })).breakpoints[0];
  assert.deepEqual(await set(condition), { id: 1, verified: true, message: undefined });
  await client.set_breakpoints(MEMBER);
  return { dataId, set };
}
const count_is = async () => (await client.request("evaluate", { expression: "count", frameId: (await client.top_frame()).id })).result;

test("watch with a condition: two texts that look like numbers", async () => {
  const { set } = await watch_count("VAR = VAR4", { FAKE_TEXTS: "1" });
  for (const [value, is_stop] of [["01", false], ["1", true]] as const) {
    for (const expression of [`VAR = '${value}'`, "VAR4 = '1'"])
      await client.request("evaluate", { expression, frameId: (await client.top_frame()).id, context: "repl" });
    await set("VAR = VAR4");
    const from = client.messages.length;
    await client.request("continue");
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(client.messages.slice(from).some(({ event }) => event === "stopped"), is_stop, value);
    if (!is_stop)
      await client.until_stopped("pause", { threadId: 1 });
  }
  await client.request("disconnect");
});

test("watch with a condition", async () => {
  const { set } = await watch_count("COUNT = 1");
  for (let i = 0; i < 2; i++) {
    const { body } = await client.until_stopped("continue");
    assert.deepEqual([body.reason, body.description, await count_is()], ["data breakpoint", "COUNT has changed", "1"]);
  }
  // Another condition for an active watch. IBM i would refuse to set the watch twice.
  assert.deepEqual(await set("COUNT > 1 AND NAME = 'A'"), { id: 1, verified: true, message: undefined });
  await client.until_stopped("continue");
  assert.equal(await count_is(), "2");
  // Without a condition, it stops at every change again
  await set();
  await client.until_stopped("continue");
  assert.equal(await count_is(), "1");
  await client.until_stopped("continue");
  assert.equal(await count_is(), "2");
  // A wrong one ends the watch
  assert.match((await set("NOT COUNT")).message, /needs comparisons/);
  await client.request("continue");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(client.messages.filter(message => message.event === "stopped").length, 6);
  await client.request("disconnect");
});

/** The commands WCOND, without the number of the watch and its position */
const sent_checks = () => client.commands.filter(command => command.startsWith("WCOND")).map(command => decodeURIComponent(command.split("\t").slice(4).join()).replace(/\t/g, " "));
const skips = () => client.commands.filter(command => command === "SKIP").length;

test("the host program rules out changes that don't meet the condition of a watch", async () => {
  // COUNT is 1 and 2 by turns, VAR is "some text", VAR4 is "text"
  for (const [condition, checks, stops] of [
    ["COUNT = 99", "EQ COUNT N 99", false],
    ["3 <= COUNT", "GE COUNT N 3", false],
    ["NOT (COUNT <> 2.0)", "EQ COUNT N 2.0", true],
    ["COUNT = -1 OR COUNT > 2 AND VAR = 'some text'", "EQ COUNT N -1 GT COUNT N 2 EQ VAR T some text AND OR", false],
    ["VAR <> 'some text '", "NE VAR T some text", false],
    ["VAR = 'some'", "EQ VAR T some", false],
    ["VAR = VAR4", "EQ VAR V VAR4", false],
    ["VAR = 'some text' AND COUNT = 1", "EQ VAR T some text EQ COUNT N 1 AND", true],
    ["VAR < 'a'", "LT VAR T a", false],
    ["VAR >= 'some texts'", "GE VAR T some texts", false],
    ["'some' > VAR", "LT VAR T some", false],
    ["VAR > 'some'", "GT VAR T some", true],
    ["VAR <= VAR4", "LE VAR V VAR4", true],
    // Different types are compared as texts, except for two numbers
    ["VAR = COUNT", "EQ VAR V COUNT", false],
    ["VAR = 5", "EQ VAR N 5", false],
    ["VAR <> 5", "NE VAR N 5", true],
    ["COUNT = 'x'", "EQ COUNT T x", false],
    ["COUNT = 99 OR VAR > 'zzz'", "EQ COUNT N 99 GT VAR T zzz OR", false],
    // Unicode and other CCSIDs
    ["UNI = VAR", "EQ UNI V VAR", false],
    ["UNI = 'abc' AND COUNT = 2", "EQ UNI T abc EQ COUNT N 2 AND", true],
    ["UNI > 'abd'", "GT UNI T abd", false],
    ["UTF = 'Grüße'", "EQ UTF T Grüße", true],
    ["UTF <> 'Grüße'", "NE UTF T Grüße", false],
    ["UTFV = 'ü '", "EQ UTFV T ü", true],
    ["UTFV > 'ü'", "GT UTFV T ü", false],
    ["UTFL = 'longer'", "EQ UTFL T longer", false],
    ["UTFL = 'long'", "EQ UTFL T long", true],
    // A variable that doesn't exist: the other part is not met in any case
    ["NIX = 1 AND COUNT = 99", "EQ NIX N 1 EQ COUNT N 99 AND", false],
  ] as const) {
    await watch_count(condition, { FAKE_TEXTS: "1", FAKE_UTF8: "1" });
    await client.request("continue");
    const stop = () => client.messages.filter(({ event }) => event === "stopped").length > 1;
    for (const limit = Date.now() + (stops ? 9_000 : 300); !stop() && Date.now() < limit;)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(stop(), stops, condition);
    assert.deepEqual(sent_checks(), [checks]);
    assert.equal(skips(), 0, condition);
    await client.request("disconnect");
  }
});

test("the host program isn't sure about the condition of a watch: it is checked in the extension", async () => {
  for (const [condition, checks] of [["COUNT = 12345678901234567", ["EQ COUNT N 12345678901234567"]], ["P = 'x'", ["EQ P T x"]],
    // A character at the end that could be ignored
    ["VAR = 'some text\u0001'", ["EQ VAR T some text\u0001"]]] as const) {
    await watch_count(condition, { FAKE_TEXTS: "1" });
    await client.request("continue");
    for (const limit = Date.now() + 9_000; skips() < 3 && Date.now() < limit;)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(skips() >= 3, condition);
    assert.deepEqual(sent_checks(), checks);
    assert.equal(client.messages.filter(({ event }) => event === "stopped").length, 1);
    await client.request("disconnect");
  }
});

test("another condition of a watch, another CCSID and wrong commands", async () => {
  const { set } = await watch_count("COUNT = 99");
  await set("COUNT = 2");
  assert.deepEqual(sent_checks(), ["EQ COUNT N 99", "", "EQ COUNT N 2"]);
  await client.until_stopped("continue");
  assert.equal(await count_is(), "2");
  // Its texts have to be converted again
  await client.request("changeCcsid", { ccsid: 819 });
  assert.deepEqual(sent_checks().slice(3), ["", "EQ COUNT N 2"]);
  await set();
  assert.deepEqual(sent_checks().slice(5), [""]);
  const view = client.commands.filter(command => command.startsWith("WCOND")).map(command => command.split("\t"))[0][2];
  await assert.rejects(client.session_request("WCOND", [99, view, 7, "EQ\tCOUNT\tN\t1"]), /no such watch/);
  await assert.rejects(client.session_request("WCOND", [1, 999, 7, "EQ\tCOUNT\tN\t1"]), /Unknown view/);
  // Whatever it doesn't understand is no reason to hide a change
  for (const wrong of ["AND", "EQ", "XX\tCOUNT\tN\t99", "EQ\tCOUNT\tN\t99\tEQ\tCOUNT\tN\t99", "EQ\tCOUNT\tN\t99\tAND", "EQ\tCOUNT\tX\t99", "EQ\tCOUNT\tN\t", "EQ\tCOUNT\tN\t1E999", "IF\tNIX", "EQ\tCOUNT\tN\t99\t",
    Array.from({ length: 40 }, () => "EQ\tCOUNT\tN\t99").join("\t") + "\tAND".repeat(39)]) {
    await client.session_request("WCOND", [1, view, 7, wrong]);
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint", wrong);
  }
  // All of these are numbers that are not equal to COUNT
  for (const right of ["EQ\tCOUNT\tN\t0.1E+1\tEQ\tCOUNT\tN\t+002.00\tAND", "LT\tCOUNT\tN\t-3", "GT\tCOUNT\tN\t10", "EQ\tCOUNT\tN\t-1", "LE\tCOUNT\tN\t0.5"]) {
    await client.session_request("WCOND", [1, view, 7, right]);
    const from = client.messages.length;
    await client.request("continue");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(!client.messages.slice(from).some(({ event }) => event === "stopped"), right);
    await client.until_stopped("pause");
  }
  await client.request("disconnect");
});

test("a host program without WCOND: the extension checks the condition", async () => {
  client = new Client({ refused: "WCOND" });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "COUNT", condition: "COUNT = 2" }] });
  await client.event("initialized");
  for (const command of ["configurationDone", "continue"]) {
    assert.equal((await client.until_stopped(command)).body.reason, "data breakpoint");
    assert.equal(await count_is(), "2");
  }
  assert.ok(skips() >= 1);
  await client.request("disconnect");
});

test("watch with a condition that can't be checked: rather stop", async () => {
  await watch_count("NIX = 1");
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.ok(client.messages.some(message => /The condition for COUNT could not be checked. CPF7E12/.test(message.body?.output)));
  await client.request("disconnect");
});

test("watch with a condition: a pause, a breakpoint and steps work as usual", async () => {
  await watch_count("COUNT = 99");
  await client.request("continue");
  for (let i = 0; i < 5; i++) {
    assert.equal((await client.until_stopped("pause")).body.reason, "pause");
    await client.request("continue");
  }
  await client.until_stopped("pause");
  // A breakpoint at the line where the watch is reported: COUNT is changed in line 4
  await client.set_breakpoints(MEMBER, 5);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 5);

  // COUNT is changed in ADD, during the step over its call and during the step out
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("continue");
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("continue");
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.equal((await client.top_frame()).line, 8);
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("continue");
  await client.set_breakpoints(MEMBER);
  assert.equal((await client.until_stopped("next")).body.reason, "step");
  assert.equal((await client.top_frame()).line, 8);
  await client.request("disconnect");
});

test("watch with a condition: step out of a procedure that calls itself", async () => {
  await launch({ env: { FAKE_RECURSION: "1" } });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId, condition: "COUNT = 99" }] });
  await client.until_stopped("continue");
  await client.set_breakpoints(MEMBER);
  assert.equal((await stack()).filter(entry => entry.startsWith("ADD")).length, 2);
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.equal((await stack()).filter(entry => entry.startsWith("ADD")).length, 1);
  await client.request("disconnect");
});

test("continue ends a step that was interrupted", async () => {
  // By a breakpoint in the called procedure
  await launch();
  await client.set_breakpoints(MEMBER, 7, 13);
  await client.until_stopped("configurationDone");
  assert.equal((await client.until_stopped("next")).body.reason, "breakpoint");
  await client.set_breakpoints(MEMBER, 9);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 9);
  assert.equal((await client.until_stopped("next")).body.reason, "step");
  await client.request("disconnect");

  // By a watch, and a new step replaces the first one
  for (const command of ["continue", "stepOut"]) {
    await launch();
    await client.set_breakpoints(MEMBER, 7);
    await client.until_stopped("configurationDone");
    const dataId = await watch("Globals", "COUNT");
    await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
    await client.set_breakpoints(MEMBER, 9);
    assert.equal((await client.until_stopped("next")).body.reason, "data breakpoint");
    assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):14");
    assert.equal((await client.until_stopped(command)).body.reason, command === "continue" ? "breakpoint" : "step");
    assert.equal((await client.top_frame()).line, command === "continue" ? 9 : 8);
    await client.request("disconnect");
  }
});

/** Descriptions of the debug views, the current one with a star */
async function debug_views(args: object = {}): Promise<string[]> {
  return (await client.request("debugViews", args)).views.map((view: any) => `${view.view} ${view.description}${view.is_current ? " *" : ""}`);
}

test("debug views: the listing instead of the source, and back", async () => {
  client = new Client();
  await client.request("initialize", { supportsInvalidatedEvent: true });
  await client.request("launch", { program: "TESTLIB/ORDERS" });
  await client.event("initialized");
  assert.match((await client.raw("debugViews")).message, /must be stopped/);
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE *", "1 SOURCE FILE (text from IBM i)", "2 LISTING VIEW"]);

  await client.request("selectDebugView", { view: 2 });
  assert.deepEqual((await client.event("invalidated")).body, { areas: ["stacks"] });
  assert.deepEqual(await debug_views({ frameId: 1 }), ["1 SOURCE FILE", "1 SOURCE FILE (text from IBM i)", "2 LISTING VIEW *"]);
  const frame = await client.top_frame();
  assert.deepEqual([frame.line, frame.source], [16, { name: "ORDERS (LISTING VIEW).rpgle", origin: "LISTING VIEW", sourceReference: LISTING }]);
  assert.match((await client.request("source", { source: frame.source })).content, /^Listing\n/);
  // The caller is in the same module. The variables are those of the procedure, as before.
  assert.deepEqual((await stack()).slice(0, 2), ["ADD (TESTLIB/ORDERS):16", "TESTLIB/ORDERS:10"]);
  assert.equal((await client.request("evaluate", { expression: "extra", frameId: 1 })).result, "1");
  assert.deepEqual((await client.request("scopes", { frameId: 1 })).scopes.map((scope: any) => scope.name), ["Locals", "Globals"]);

  // The choice stays after a step
  await client.until_stopped("next", { threadId: 1 });
  assert.equal((await client.top_frame()).line, 17);

  await client.request("selectDebugView", { view: 1 });
  assert.deepEqual([(await client.top_frame()).source.path, (await client.top_frame()).line], [MEMBER, 14]);
  // The text of the view, although there is a local file
  await client.request("selectDebugView", { view: 1, as_text: true });
  const text = await client.top_frame();
  assert.deepEqual([text.source.sourceReference, text.line], [TEXT, 16]);
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE", "1 SOURCE FILE (text from IBM i) *", "2 LISTING VIEW"]);
  assert.match((await client.raw("selectDebugView", { view: 0 })).message, /Unknown debug view/);
  assert.match((await client.raw("debugViews", { frameId: 3 })).message, /no debug data/);
  await client.request("disconnect");
});

test("debug views: a view that doesn't show the position", async () => {
  await launch({ env: { FAKE_VIEWS: "1" } });
  await client.set_breakpoints(MEMBER, 8, 13);
  await client.until_stopped("configurationDone");
  const texts = (name: string) => `${name} (text from IBM i)`;
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE *", texts("1 SOURCE FILE"), "3 MAIN/PART", texts("3 MAIN/PART"), "2 LISTING VIEW"]);
  await client.request("selectDebugView", { view: 3 });
  await client.wait(message => /MAIN\/PART doesn't show the current position/.test(message.body?.output));
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE *", texts("1 SOURCE FILE"), "3 MAIN/PART", texts("3 MAIN/PART"), "2 LISTING VIEW"]);
  assert.equal((await client.top_frame()).line, 13);

  // The next stop is in it. It has the same file, so the local one is used without a search.
  await client.until_stopped("continue");
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE", texts("1 SOURCE FILE"), "3 MAIN/PART *", texts("3 MAIN/PART"), "2 LISTING VIEW"]);
  const frame = await client.top_frame();
  assert.deepEqual([frame.source.path, frame.line], [MEMBER, 8]);
  assert.deepEqual(client.searched, []);
  await client.request("disconnect");
});

test("debug views: a source view without a local file has its own name", async () => {
  await launch({ env: { FAKE_VIEWS: "1" } });
  await client.request("setBreakpoints", { source: { sourceReference: PART }, breakpoints: [{ line: 9 }] });
  await client.until_stopped("configurationDone");
  await client.request("selectDebugView", { view: 3 });
  const { source } = await client.top_frame();
  assert.deepEqual([source.name, source.sourceReference], ["ORDERS (MAIN-PART).rpgle", PART]);
  await client.request("disconnect");
});

test("debug views: the source comes first, also if IBM i returns the listing first", async () => {
  await launch({ env: { FAKE_LISTING_FIRST: "1" } });
  await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 9 }] });
  await client.until_stopped("configurationDone");
  assert.deepEqual(await debug_views(), ["2 SOURCE FILE *", "1 LISTING VIEW"]);
  assert.equal((await client.top_frame()).source.name, "ORDERS.rpgle");
  await client.request("selectDebugView", { view: 1 });
  assert.equal((await client.top_frame()).source.name, "ORDERS (LISTING VIEW).rpgle");
  await client.request("disconnect");
});

test("debug views: breakpoints of two views at the same statement", async () => {
  await launch();
  const listing = (...lines: number[]) =>
    client.request("setBreakpoints", { source: { sourceReference: LISTING }, breakpoints: lines.map(line => ({ line })) });
  // The lines 5 and 8 of the member are 8 and 11 in the listing
  await client.request("setBreakpoints", { source: { path: MEMBER },
    breakpoints: [{ line: 5, condition: "count = 99" }, { line: 8, condition: "count = 2" }] });
  assert.deepEqual((await listing(8, 11)).breakpoints, [{ verified: true, line: 8 }, { verified: true, line: 11 }]);
  // Without those of the listing, those of the source are still there, with their conditions
  await listing();
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 8);

  // The other way round
  await client.set_breakpoints(MEMBER, 9);
  await listing(12);
  await client.set_breakpoints(MEMBER);
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 9);

  // Both are gone: the program doesn't stop there any more
  await client.set_breakpoints(MEMBER, 10);
  await listing(13);
  await client.set_breakpoints(MEMBER);
  await listing();
  const from = client.messages.length;
  await client.request("continue");
  await client.event("terminated");
  assert.ok(!client.messages.slice(from).some(message => message.event === "stopped"));
  await client.request("disconnect");
});

/** The variable NAME of the simulated program with 3000 bytes. One character has two bytes. */
const LONG = Array.from({ length: 3000 }, (_none, index) => String.fromCharCode(97 + index % 26)).join("");
const LONG_VALUE = `${LONG.slice(0, 2047)}ü${LONG.slice(2049)}`;

async function long_variable(kind: string, env: NodeJS.ProcessEnv = {}): Promise<{ globals: number, variable: any }> {
  await launch({ env: { FAKE_LONG: kind, ...env } });
  await client.set_breakpoints(MEMBER, 8);
  await client.until_stopped("configurationDone");
  const globals = (await client.request("scopes", { frameId: 1 })).scopes[1].variablesReference;
  const { variables } = await client.request("variables", { variablesReference: globals });
  assert.equal(variables.find((entry: any) => entry.name === "COUNT").presentationHint, undefined);
  return { globals, variable: variables.find((entry: any) => entry.name === "NAME") };
}

test("a long variable is shown completely and can be changed", async () => {
  const { globals, variable } = await long_variable("FIXED");
  assert.equal(variable.value, LONG_VALUE);
  assert.equal(variable.presentationHint, undefined);
  assert.equal((await client.request("evaluate", { expression: "name", context: "hover", frameId: 1 })).result, LONG_VALUE);

  // The new value needs several lines, with characters of one, two and three bytes and with those that are encoded
  const text = "ä%€x".repeat(420);
  const { value } = await client.request("setVariable", { variablesReference: globals, name: "NAME", value: text });
  assert.equal(value, text);
  assert.equal((await client.request("evaluate", { expression: "name" })).result, text);
  // The parts are gone: the next expression is not mixed with them
  assert.equal((await client.request("evaluate", { expression: "count" })).result, "2");
  // A format of the user is not replaced
  assert.equal((await client.request("evaluate", { expression: "name :C 1099" })).result, text.slice(0, 157 * 4));
  // In the middle of a character
  assert.equal((await client.request("evaluate", { expression: "name :C 1100" })).result, `${text.slice(0, 157 * 4)} … (cut off)`);
  await client.request("disconnect");
});

test("a long variable of which only the start is known can't be overwritten", async () => {
  const { globals, variable } = await long_variable("CUT");
  assert.equal(variable.value, `${LONG.slice(0, 1024)} … (cut off)`);
  assert.deepEqual(variable.presentationHint, { attributes: ["readOnly"] });
  const response = await client.raw("setVariable", { variablesReference: globals, name: "NAME", value: "x" });
  assert.equal(response.success, false);
  assert.match(response.message, /not shown completely.*%SUBSTR\(NAME 1 3\)/);
  assert.match((await client.request("evaluate", { expression: "name" })).result, /^abc.* … \(cut off\)$/);
  await client.request("disconnect");
});

test("watch with a condition: a part of a long variable is not compared", async () => {
  await launch({ env: { FAKE_LONG: "CUT" } });
  await client.set_breakpoints(MEMBER, 5);
  await client.until_stopped("configurationDone");
  const { dataId } = await client.request("dataBreakpointInfo", { name: "COUNT", frameId: 1 });
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId, condition: "NAME = 'A'" }] });
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.ok(client.messages.some(message => /could not be checked. NAME is too long/.test(message.body?.output)));
  await client.request("disconnect");
});

test("C: a long text in an array", async () => {
  const text = async (kind: string) => {
    await launch({ env: { FAKE_C: "1", FAKE_LONG: kind } });
    await client.set_breakpoints(MEMBER, 8);
    await client.until_stopped("configurationDone");
    const { scopes } = await client.request("scopes", { frameId: 1 });
    const { variables } = await client.request("variables",
      { variablesReference: scopes.find((scope: any) => scope.name === "Globals").variablesReference });
    await client.request("disconnect");
    return variables.find((variable: any) => variable.name === "name").value;
  };
  assert.equal(await text("FIXED"), `"${LONG_VALUE}"`);
  // The debugger refuses the length: only the start is shown
  assert.equal(await text("CUT"), `"${LONG.slice(0, 256)}" … (cut off)`);
});

test("a long variable with a varying length", async () => {
  for (const kind of ["VARYING", "VARYING4", "BLANK4"]) {
    const { globals, variable } = await long_variable(kind);
    assert.equal(variable.value, kind === "BLANK4" ? " ".repeat(1100) + LONG.slice(1100, 1500) : LONG.slice(0, 1500));
    assert.equal(variable.presentationHint, undefined);
    // There is old data after a short value
    for (const value of ["tiny", "y".repeat(1024), "z".repeat(2900)]) {
      assert.equal((await client.request("setVariable", { variablesReference: globals, name: "NAME", value })).value, value);
      assert.equal((await client.request("evaluate", { expression: "name" })).result, value);
    }
    await client.request("disconnect");
  }
});

test("commands that are too long are refused, not cut off", async () => {
  const host = new HostClient(new Client().open(), () => undefined, () => undefined);
  await assert.rejects(host.request("EVAL", [`NAME = '${"x".repeat(2100)}'`]), /too long/);
  await assert.rejects(host.request("EVAL", ["%".repeat(1500)]), /too long/);
  await assert.rejects(host.request("PART", ["x".repeat(3000)]), /too long/);
  // The other part is there, but the expression is not complete
  await assert.rejects(host.request("PART", ["x"]), /too long/);
  await assert.rejects(host.request("EVAL", ["COUNT"]), /expression is too long/);
  await assert.rejects(host.request("EVAL", ["COUNT"]), /not stopped/);
  // Also a line that is longer than the input buffer of the host program. The next command isn't lost
  for (const length of [4000, 16370, 16384, 20000, 100000]) {
    const answers = [host.request("BREAK", [0, 7, "x".repeat(length)], 5000), host.request("HELLO", [], 5000)];
    await assert.rejects(answers[0], /too long/, String(length));
    assert.equal((await answers[1]).fields.length, 1);
  }
  host.close();
});

test("a very long condition of a breakpoint is refused at once", async () => {
  await launch();
  const condition = Array.from({ length: 2000 }, (_, number) => `COUNT = ${number}`).join(" OR ");
  const { breakpoints } = await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 7, condition }, { line: 8 }] });
  assert.deepEqual(breakpoints.map(({ verified }: any) => verified), [false, true]);
  assert.match(breakpoints[0].message, /too long/);
  await client.request("disconnect");
});

test("a condition of a breakpoint that can't be checked stops the program, with a message", async () => {
  // IBM i refuses AND in an OPM program, so the wrong name is only noticed at the stop
  await launch({ env: { FAKE_OPM: "1" } });
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 7, condition: "COUNT > 0 AND NIX = 2" }] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 7);
  assert.equal(outputs(/condition of the breakpoint in line 7 could not be checked/).length, 1);
  await client.request("disconnect");
});

test("a variable that is in a condition several times is only read once", async () => {
  await launch({ env: { FAKE_OPM: "1" } });
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 7, condition: "COUNT > 0 AND (COUNT = 8 OR COUNT = 9 OR COUNT <> 7)" }] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 7);
  assert.equal(client.commands.filter(text => /^EVAL\tCOUNT\b/.test(text)).length, 1);
  await client.request("disconnect");
});

test("service entry point: a watch of the debug configuration is set in the caught job", async () => {
  await wait_for_call({ procedure: "ADD" }, { breakOnChange: [{ variable: "EXTRA", procedure: "ADD" }] });
  await client.until_stopped("configurationDone");
  const { body } = await client.until_stopped("continue");
  assert.deepEqual([body.reason, body.description], ["data breakpoint", "EXTRA has changed"]);
  // Already the change in this call, not only that in the next one
  assert.equal((await client.request("evaluate", { expression: "COUNT" })).result, "1");
  await client.request("disconnect");
});

test("long variables in Unicode", async () => {
  const fixed = await long_variable("UCS2");
  assert.equal(fixed.variable.value, LONG.slice(0, 1500));
  assert.equal(fixed.variable.presentationHint, undefined);
  await client.request("disconnect");

  const { globals, variable } = await long_variable("UCS2V");
  assert.equal(variable.value, LONG.slice(0, 1500));
  assert.equal(variable.presentationHint, undefined);
  assert.equal((await client.request("evaluate", { expression: "%SUBSTR(name 2 3) = 'XY'", context: "repl" })).result, "XY");
  assert.ok((await client.request("evaluate", { expression: "name", frameId: 1 })).result.startsWith("aXY efgh"));
  assert.equal((await setter(globals)("NAME", "漢".repeat(700))), "漢".repeat(700));
  assert.equal((await client.request("evaluate", { expression: "name = 'short'", context: "repl" })).result, "short");
  const { variables } = await client.request("variables", { variablesReference: globals });
  assert.equal(variables.find((entry: any) => entry.name === "NAME").value, "short");
  await client.request("disconnect");
});

test("a text with any length is assigned", async () => {
  const { globals } = await long_variable("HUGE");
  const set = (length: number) => client.request("setVariable", { variablesReference: globals, name: "NAME", value: "x".repeat(length) });
  // The debugger accepts 8000 characters at once
  for (const length of [3500, 3501, 7991, 7992, 30000, 65000, 5])
    assert.ok((await set(length)).value === "x".repeat(length), String(length));
  await assert.rejects(set(65001), /too long, NAME has 65000 characters/);
  await client.request("disconnect");
});

test("a breakpoint that can't be removed doesn't hide the others", async () => {
  await launch({ env: { FAKE_REMOVE_ERROR: "1" } });
  await client.set_breakpoints(MEMBER, 5, 7, 8);
  await client.set_breakpoints(MEMBER);
  await client.wait(message => /breakpoint in line 5 could not be removed. CPF9549/.test(message.body?.output));
  // Only the first one is left, and it is removed the next time
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 5);
  await client.set_breakpoints(MEMBER);
  await client.request("continue");
  await client.event("terminated");
  assert.equal(client.messages.filter(message => message.event === "stopped").length, 1);
});

test("debug views: the last of several breakpoints at a statement comes back", async () => {
  await launch();
  // Line 6 of the member is a comment: both breakpoints are at the statement of line 7
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 6, condition: "count = 99" }, { line: 7, condition: "count = 1" }] });
  await client.request("setBreakpoints", { source: { sourceReference: LISTING }, breakpoints: [{ line: 10 }] });
  await client.request("setBreakpoints", { source: { sourceReference: LISTING }, breakpoints: [] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 7);
  await client.request("disconnect");
});

test("a breakpoint in a source of another program is not used", async () => {
  await launch();
  const other = source_reference(["TESTLIB", "OTHER", "*PGM", "OTHER", "*LISTING", "LISTING VIEW"]);
  for (const sourceReference of [other, 2])
    assert.equal((await client.request("setBreakpoints", { source: { name: "OTHER.rpgle", path: "OTHER.rpgle", sourceReference }, breakpoints: [{ line: 8 }] }))
      .breakpoints[0].verified, false);
  assert.match((await client.raw("source", { sourceReference: other })).message, /another debug session/);
  await client.request("configurationDone");
  await client.event("terminated");
  assert.ok(!client.messages.some(message => message.event === "stopped"));
});

test("service entry point: a condition with a value that can't be read completely", async () => {
  await wait_for_call({ procedure: "ADD", condition: "NAME = 'A'" }, {}, { FAKE_LONG: "CUT" });
  assert.ok(client.messages.some(message => /could not be checked, so job .*CALL1 is debugged. NAME is too long/.test(message.body?.output)));
  await client.until_stopped("configurationDone");
  await client.request("disconnect");
});

/** Stop in the main program and return the global variables */
async function globals_with(env: NodeJS.ProcessEnv): Promise<{ globals: number, list: any[] }> {
  await launch({ env });
  await client.set_breakpoints(MEMBER, 5);
  await client.until_stopped("configurationDone");
  const globals = await scope("Globals");
  return { globals, list: await children(globals) };
}

const evaluate = (expression: string, context = "watch", frameId = 1) => client.request("evaluate", { expression, context, frameId });
const labels = (list: any[]) => list.map(({ name, value }) => `${name}=${value}`);

test("data structures and arrays can be expanded in Watch", async () => {
  await globals_with({});
  const ds = await evaluate("ds");
  assert.equal(ds.result, "{A = 1, SUB.B = x\ty}");
  const fields = await children(ds.variablesReference);
  assert.deepEqual(labels(fields), ["A=1", "SUB="]);
  assert.deepEqual(labels(await children(fields[1].variablesReference)), ["B=x\ty"]);
  assert.deepEqual(labels(await children((await evaluate("ds.sub", "repl")).variablesReference)), ["B=x\ty"]);

  const lines = await evaluate("lines");
  assert.deepEqual([lines.result, lines.indexedVariables], ["Array(3)", 3]);
  const line = await evaluate("LINES(2)", "hover");
  assert.equal(line.result, "{QTY = 5, ITEM = nut}");
  assert.deepEqual(labels(await children(line.variablesReference)), ["QTY=5", "ITEM=nut"]);
  assert.equal((await evaluate("count")).variablesReference, 0);
  await client.request("disconnect");
});

test("text with another CCSID is converted, also in a data structure", async () => {
  const { globals, list } = await globals_with({ FAKE_UTF8: "1" });
  assert.deepEqual(labels(list.filter(({ name }) => /^UTF/.test(name))), ["UTF=Grüße", "UTFV=ü"]);
  assert.equal((await evaluate("ds")).result, "{A = 1, SUB.B = ü}");

  const set = async (name: string, value: string) => (await client.request("setVariable", { variablesReference: globals, name, value })).value;
  // The wrong blanks of the debugger would be shown as @
  for (const [name, value] of [["UTF", "abc"], ["UTF", "漢字 €"], ["UTFV", "abc"], ["UTFV", "ß漢"], ["UTFV", "a@"]])
    assert.equal(await set(name, value), value);
  assert.equal((await evaluate("utf = 'äö'", "repl")).result, "äö");
  assert.equal((await evaluate("utfv")).result, "a@");
  await assert.rejects(set("UTF", "漢字漢字漢字漢"), /too long, UTF has 20 bytes/);
  await client.request("disconnect");
});

test("a pointer that is not set is shown as NULL", async () => {
  const { globals, list } = await globals_with({ FAKE_NULL_DS: "1" });
  const find = (name: string) => list.find(entry => entry.name === name).variablesReference;
  assert.equal((await evaluate("ds")).result, "{A = NULL, SUB.B = NULL}");
  const [a] = await children(find("DS"));
  assert.deepEqual([a.name, a.value, a.presentationHint], ["A", "NULL", { attributes: ["readOnly"] }]);
  assert.match((await client.raw("setVariable", { variablesReference: find("DS"), name: "A", value: "1" })).message, /can't be changed/);
  const tab = await children(find("TAB"), { start: 100, count: 3 });
  assert.deepEqual(labels(tab), ["(101)=NULL", "(102)=NULL", "(103)=NULL"]);
  const [, line] = await children(find("LINES"));
  assert.deepEqual(labels(await children(line.variablesReference)), ["QTY=NULL"]);
  assert.equal((await client.request("setVariable", { variablesReference: globals, name: "COUNT", value: "3" })).value, "3");
  await client.request("disconnect");
});

test("SQL: without the text of a file, only the member of IBM i has the lines of the debug view", async () => {
  await launch({ env: { FAKE_C: "1", FAKE_SQL: "1" }, files: ["/work/qrpglesrc/orders.sql"] });
  const own = (await client.set_breakpoints("/work/sql/orders.sql", 7)).breakpoints[0];
  assert.equal(own.verified, false);
  assert.match(own.message, /No CREATE statement was found in this file.*ORDERS.*the member TESTLIB\/QRPGLESRC\/ORDERS, or a function breakpoint for main/);
  const member = "member:/TESTLIB/QRPGLESRC/ORDERS.SQL";
  assert.deepEqual((await client.set_breakpoints(member, 7)).breakpoints, [{ verified: true, line: 7 }]);
  await client.until_stopped("configurationDone");
  assert.deepEqual([(await client.top_frame()).source.path, (await client.top_frame()).line], [member, 7]);
  await client.request("disconnect");

  // Nor is a file in VS Code shown at a stop
  await launch({ env: { FAKE_C: "1", FAKE_SQL: "1" }, files: ["/work/qrpglesrc/orders.sql"] });
  await client.request("setBreakpoints", { source: { sourceReference: reference("*TEXT", "SQL Object Processor Root View") }, breakpoints: [{ line: 7 }] });
  await client.until_stopped("configurationDone");
  assert.ok((await client.top_frame()).source.sourceReference > 0);
  await client.request("disconnect");
});

/** A routine of the simulated IBM i as a user writes it */
const routine = (name: string) => `create procedure testlib.${name} ()  -- it's a comment
  language sql
begin
  declare count integer;
  declare v_name varchar(20);

  declare dup decimal(9, 2);
  set count
      = 1;
  -- a comment
  set v_name = 'A';
  call add (count);
  set dup = 7;
  set count = 0;
  return;
  inner1: begin
    declare dup integer;
    set count = count + 1;
  end inner1;
end;
`;
const INSTALL = `-- Two routines
create or replace table t (id integer);

${routine("taxes")}
${routine("orders")}
grant all on t to public;
`;
/** Line of the file, counted from the first line of ORDERS or TAXES */
const install_line = (name: string, line: number) => INSTALL.split("\n").findIndex(text => text.includes(`testlib.${name}`)) + line;
const SQL_ENV = { FAKE_C: "1", FAKE_SQL: "1", FAKE_SQL_SOURCE: "1" };

test("SQL: breakpoints and stops in the user's own file", async () => {
  const file = "/work/install.sql";
  await launch({ env: SQL_ENV, texts: { [file]: INSTALL } });
  const [taxes, orders] = [install_line("taxes", 11), (line: number) => install_line("orders", line)];
  const { breakpoints } = await client.set_breakpoints(file, 2, taxes, orders(9), orders(10), orders(13), orders(22));
  assert.deepEqual(breakpoints.map(({ verified, line }: any) => [verified, line]),
    [[false, 2], [false, taxes], [true, orders(8)], [true, orders(11)], [true, orders(13)], [false, orders(22)]]);
  assert.match(breakpoints[0].message, /There is no code/);
  assert.match(breakpoints[1].message, /not part of the debugged programs/);
  assert.match(breakpoints[5].message, /There is no code/);
  assert.ok(client.commands.includes("BREAK\t1\t6"), client.commands.join("\n"));
  await client.until_stopped("configurationDone");
  const position = async () => { const { source, line } = await client.top_frame(); return [source.path, line]; };
  assert.deepEqual(await position(), [file, orders(8)]);
  await client.until_stopped("next", { threadId: 1 });
  assert.deepEqual(await position(), [file, orders(11)]);
  await client.until_stopped("next", { threadId: 1 });
  assert.deepEqual(await position(), [file, orders(12)]);
  await client.until_stopped("stepIn", { threadId: 1 });
  assert.deepEqual(await position(), [file, orders(18)]);
  assert.deepEqual((await client.request("stackTrace", { threadId: 1 })).stackFrames.map(({ line }: any) => line).slice(0, 2), [orders(18), orders(12)]);
  // Its text from IBM i has other lines
  const text = (await client.request("debugViews")).views.find(({ description }: any) => /text from IBM i/.test(description));
  await client.request("selectDebugView", text);
  const { source, line } = await client.top_frame();
  assert.deepEqual([source.path, line], [undefined, 15]);
  // The program has other statements than this file: the message comes once
  assert.equal(client.messages.filter(({ event, body }) => event === "output" && /other statements than ORDERS/.test(body.output)).length, 0);
  await client.request("disconnect");
});

test("SQL: the file of a routine is found by its text", async () => {
  const at_stop = async (texts: Record<string, string>, files: string[] = []) => {
    await launch({ env: SQL_ENV, texts, files });
    await client.request("setBreakpoints", { source: { sourceReference: reference("*TEXT", "SQL Object Processor Root View") }, breakpoints: [{ line: 7 }] });
    await client.until_stopped("configurationDone");
    const { source, line } = await client.top_frame();
    const output = client.messages.filter(({ event }) => event === "output").map(({ body }) => body.output).join("");
    // A comment with two lines doesn't move the lines after it
    const { content } = await client.request("source", { source: { sourceReference: reference("*TEXT", "SQL Object Processor Root View") } });
    assert.equal(content.split("\n")[6], "SET V_NAME = 'A';");
    await client.request("disconnect");
    return { path: source.path, line, output };
  };
  const other = "create procedure testlib.orders () begin delete from x where a = 5; end";
  const { path, line } = await at_stop({ "/a/orders.sql": other, "/a/all.sql": INSTALL, "/a/no.sql": "select * from orders" }, ["/a/orders.sql"]);
  assert.deepEqual([path, line], ["/a/all.sql", install_line("orders", 11)]);
  // The one in the right schema, and the one that has the name first
  assert.equal((await at_stop({ "/a/x.sql": INSTALL.replace("testlib.orders", "prod.orders"), "/a/all.sql": INSTALL })).path, "/a/all.sql");
  assert.equal((await at_stop({ "/a/orders.sql": INSTALL, "/a/all.sql": INSTALL }, ["/a/orders.sql"])).path, "/a/orders.sql");
  const two = await at_stop({ "/a/one.sql": INSTALL, "/a/two.sql": INSTALL });
  assert.deepEqual([two.path, two.line], [undefined, 7]);
  assert.match(two.output, /several files in VS Code match/);
  const changed = await at_stop({ "/a/all.sql": INSTALL.replace(routine("orders"), routine("orders").replace("  set dup = 7;", "  set dup = 7;\n  insert into t values (5, 6, 7);")) });
  assert.equal(changed.line, install_line("orders", 11));
  assert.match(changed.output, /all.sql: this file has other statements than ORDERS/);
});

/** The statements 2 and 3 of the C program are in line 7. The third one calls ADD */
async function step_in_sql(env: NodeJS.ProcessEnv = {}, breakpoints: object[] = [], job?: string): Promise<{ steps: () => string[], line: () => Promise<number>, stops: () => number }> {
  client = new Client({ env: { ...SQL_ENV, FAKE_SAME_LINE: "1", ...env } });
  await client.request("initialize");
  await client.request(job ? "attach" : "launch", { program: "TESTLIB/ORDERS", job });
  await client.event("initialized");
  const source = { sourceReference: reference("*TEXT", "SQL Object Processor Root View") };
  await client.request("setBreakpoints", { source, breakpoints: [{ line: 6 }, ...breakpoints] });
  await client.until_stopped("configurationDone");
  return {
    steps: () => client.commands.filter(command => /^(STEP|SKIP)/.test(command)).map(command => command.replace(/\t\w{16}/, "")),
    line: async () => (await client.top_frame()).line,
    stops: () => client.messages.filter(({ event }) => event === "stopped").length,
  };
}

test("SQL: a step runs all statements of a line", async () => {
  const { steps, line } = await step_in_sql();
  const lines = [await line()];
  for (const command of ["next", "next", "next"]) {
    assert.equal((await client.until_stopped(command, { threadId: 1 })).body.reason, "step");
    lines.push(await line());
  }
  assert.deepEqual(lines, [6, 7, 10, 11]);
  assert.deepEqual(steps(), ["STEP\tOVER\tLINE", "STEP\tOVER\tLINE", "STEP\tOVER\tLINE"]);
  await client.request("continue");
  await client.event("terminated");
  await client.request("disconnect");
});

test("SQL: step into the procedure that is called in a line, and out of it", async () => {
  const { steps, line } = await step_in_sql();
  await client.until_stopped("next", { threadId: 1 });
  await client.until_stopped("stepIn", { threadId: 1 });
  assert.equal(await line(), 15);
  await client.until_stopped("stepOut", { threadId: 1 });
  assert.equal(await line(), 10);
  assert.deepEqual(steps(), ["STEP\tOVER\tLINE", "STEP\tINTO\tLINE", "STEP\tOUT"]);
  await client.request("disconnect");
});

test("SQL: a breakpoint at a later statement of the line doesn't stop a step again", async () => {
  for (const [options, output] of [[{}, []], [{ logMessage: "at {COUNT}" }, ["at 1\n"]], [{ condition: "COUNT = 1" }, []], [{ hitCondition: "1" }, []]] as const) {
    const { line, stops } = await step_in_sql({}, [{ line: 7, ...options }]);
    await client.until_stopped("next", { threadId: 1 });
    assert.equal(await line(), 7);
    await client.until_stopped("next", { threadId: 1 });
    assert.deepEqual([await line(), stops()], [10, 3], JSON.stringify(options));
    assert.deepEqual(outputs(/^at /).map(({ output }) => output), output);
    await client.request("disconnect");
  }
  // Without a step it stops there
  const { line } = await step_in_sql({}, [{ line: 7 }]);
  await client.until_stopped("continue");
  assert.equal(await line(), 7);
  await client.request("disconnect");
});

test("SQL: a breakpoint in the called procedure interrupts a step", async () => {
  const { line, steps } = await step_in_sql({}, [{ line: 15 }]);
  await client.until_stopped("next", { threadId: 1 });
  assert.equal((await client.until_stopped("next", { threadId: 1 })).body.reason, "breakpoint");
  assert.equal(await line(), 15);
  // The step has not ended yet, but the user has chosen something else
  const from = client.messages.length;
  await client.request("continue");
  await client.event("terminated");
  assert.equal(client.messages.slice(from).some(({ event }) => event === "stopped"), false);
  assert.equal(steps().length, 2);
  await client.request("disconnect");

  // A log point there: the step goes on to the next line
  const logged = await step_in_sql({}, [{ line: 15, logMessage: "in ADD" }]);
  await client.until_stopped("next", { threadId: 1 });
  await client.until_stopped("next", { threadId: 1 });
  assert.deepEqual([await logged.line(), outputs(/^in ADD/).length], [10, 1]);
  await client.request("disconnect");
});

/** Steps over the lines 6 and 7 of an RPG program. Line 7 has two statements. Returns the commands and the lines */
async function step_in_rpg(env: NodeJS.ProcessEnv, options: { view?: RegExp, texts?: Record<string, string>, count?: number } = {}): Promise<{ steps: string[], lines: number[], sources: number }> {
  await launch({ env: { FAKE_SAME_LINE: "1", ...env }, texts: options.texts });
  await client.request("setBreakpoints", options.texts ? { source: { path: MEMBER }, breakpoints: [{ line: 4 }] } : { source: { path: "/none.rpgle" }, breakpoints: [] });
  if (!options.texts)
    await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "ORDERS" }] });
  await client.until_stopped("configurationDone");
  if (options.view)
    await client.request("selectDebugView", (await client.request("debugViews")).views.find(({ description }: any) => options.view!.test(description)));
  const lines = [(await client.top_frame()).line];
  for (let i = 0; i < (options.count ?? 2); i++) {
    assert.equal((await client.until_stopped("next", { threadId: 1 })).body.reason, "step");
    lines.push((await client.top_frame()).line);
  }
  await client.request("disconnect");
  const sent = (name: string) => client.commands.filter(command => command.startsWith(name)).map(command => command.replace(/\t\w{16}/, ""));
  return { steps: sent("STEP"), lines, sources: sent("SOURCE").length };
}

test("embedded SQL: a step runs the whole SQL statement, but only there", async () => {
  assert.deepEqual(await step_in_rpg({ FAKE_EMBEDDED: "1" }), { steps: ["STEP\tOVER", "STEP\tOVER\tLINE"], lines: [6, 7, 10], sources: 1 });
  // Several RPG statements in a line, and a program without SQL. Its source is only read to show it
  assert.deepEqual(await step_in_rpg({}, { count: 3 }), { steps: ["STEP\tOVER", "STEP\tOVER", "STEP\tOVER"], lines: [6, 7, 7, 10], sources: 1 });
  // In the listing, the statements of the precompiler can be seen
  const listing = await step_in_rpg({ FAKE_EMBEDDED: "1" }, { view: /LISTING/, count: 3 });
  assert.deepEqual([listing.steps, listing.sources], [["STEP\tOVER", "STEP\tOVER", "STEP\tOVER"], 1]);
});

test("embedded SQL: the text of a local file is enough", async () => {
  // Line 7 of the view is line 5 there, because of the copybook
  const text = (line: string) => ({ [MEMBER]: ["", "", "", "count = 1;", line, "", ""].join("\r\n") });
  const local = await step_in_rpg({ FAKE_EMBEDDED: "1" }, { texts: text("exec sql set :name = 'A';") });
  assert.deepEqual(local, { steps: ["STEP\tOVER", "STEP\tOVER\tLINE"], lines: [4, 5, 8], sources: 0 });
  const other = await step_in_rpg({ FAKE_EMBEDDED: "1" }, { texts: text("name = 'A';") });
  assert.deepEqual(other.steps, ["STEP\tOVER", "STEP\tOVER"]);
  // It can't be read: the source of IBM i counts
  const missing = await step_in_rpg({ FAKE_EMBEDDED: "1" }, { texts: {} });
  assert.deepEqual([missing.steps, missing.sources], [["STEP\tOVER", "STEP\tOVER\tLINE"], 1]);
});

test("SQL: a line that is only THEN is no step", async () => {
  const { line, steps, stops } = await step_in_sql({ FAKE_SQL_SOURCE: "THEN" });
  await client.until_stopped("next", { threadId: 1 });
  await client.until_stopped("next", { threadId: 1 });
  assert.deepEqual([await line(), stops(), steps().length], [11, 3, 3]);
  await client.request("disconnect");
  // But a breakpoint works there
  const second = await step_in_sql({ FAKE_SQL_SOURCE: "THEN" }, [{ line: 10 }]);
  await client.until_stopped("next", { threadId: 1 });
  await client.until_stopped("next", { threadId: 1 });
  assert.equal(await second.line(), 10);
  await client.request("disconnect");
});

test("SQL: in the listing of the C program, a step runs one statement", async () => {
  const { steps, line } = await step_in_sql();
  const listing = (await client.request("debugViews")).views.find(({ description }: any) => /LISTING/.test(description));
  await client.request("selectDebugView", listing);
  await client.until_stopped("next", { threadId: 1 });
  await client.until_stopped("next", { threadId: 1 });
  assert.equal(await line(), 8);
  assert.deepEqual(steps(), ["STEP\tOVER", "STEP\tOVER"]);
  await client.request("disconnect");
});

test("SQL: pause and end while a step doesn't leave its line", async () => {
  const { line } = await step_in_sql({ FAKE_SAME_LINE: "ALL" }, [], "123456/ME/LOOP");
  for (let i = 0; i < 2; i++) {
    const from = client.messages.length;
    await client.request("next", { threadId: 1 });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(client.messages.slice(from).some(({ event }) => event === "stopped"), false);
    assert.equal((await client.until_stopped("pause", { threadId: 1 })).body.reason, "pause");
    assert.equal(await line(), 6);
  }
  await client.request("next", { threadId: 1 });
  await client.request("disconnect");
});

test("SQL: a file that has another routine of the same name", async () => {
  await launch({ env: SQL_ENV, texts: { "/a/orders.sql": "create procedure testlib.orders () begin delete from x where a = 5; end" } });
  const { breakpoints: [{ verified, message }] } = await client.set_breakpoints("/a/orders.sql", 1);
  assert.equal(verified, false);
  assert.match(message, /ORDERS was created from another source.*the member TESTLIB\/QRPGLESRC\/ORDERS, or a function breakpoint for main/);
  await client.request("disconnect");
});

for (const env of [{ FAKE_TAXES: "1", FAKE_BOUND: "1" }, { FAKE_TAXES: "1", FAKE_CALLED: "1" }])
  test(`SQL: one file with the routines of several programs, ${Object.keys(env).pop()}`, async () => {
    const file = "/work/install.sql";
    await launch({ env: { ...SQL_ENV, ...env }, texts: { [file]: INSTALL } });
    const { breakpoints } = await client.set_breakpoints(file, install_line("taxes", 11), install_line("orders", 8));
    assert.deepEqual(breakpoints.map(({ verified, line, message }: any) => [verified, line, message]),
      [[true, install_line("taxes", 11), undefined], [true, install_line("orders", 8), undefined]]);
    const views = client.commands.filter(command => /^BREAK/.test(command)).map(command => command.split("\t")[1]);
    assert.equal(new Set(views).size, 2);
    await client.request("disconnect");
  });

test("SQL: variables have the names of the SQL source", async () => {
  await launch({ env: { FAKE_C: "1", FAKE_SQL: "1" } });
  const view = reference("*TEXT", "SQL Object Processor Root View");
  // The program doesn't run yet
  const at = async (condition: string) => (await client.request("setBreakpoints", { source: { sourceReference: view }, breakpoints: [{ line: 10, condition }] })).breakpoints[0];
  assert.match((await at("substr(v_name) = 'A' + (")).message, /V_NAME is no number/);
  assert.match((await at("nix = 5")).message, /nix is no variable/);
  assert.match((await at("DUP = 1")).message, /Several blocks have a variable DUP. Use SQLP_L2.DUP or INNER1.DUP/);
  assert.equal((await at("count = 99 OR Count = 2")).verified, true);
  await client.until_stopped("configurationDone");
  const { scopes } = await client.request("scopes", { frameId: 1 });
  assert.deepEqual(scopes.map((entry: any) => entry.name), ["Locals", "SQL Internals"]);
  const [locals, internals] = scopes.map((entry: any) => entry.variablesReference);
  assert.deepEqual(labels(await children(locals)), ["COUNT=2", "INNER1.DUP=NULL", "SQLCODE=100", "SQLP_L2.DUP=7", "V_NAME=bolt"]);
  assert.deepEqual((await children(internals)).map(entry => entry.name), ["INNER1", "INNER1_x", "SQLP_L2", "SQLP_L2_x", "argc"]);

  assert.equal((await evaluate("v_name")).result, "bolt");
  assert.match((await client.raw("evaluate", { expression: "dup", frameId: 1 })).message, /Several blocks/);
  const set = async (name: string, value: string) => (await client.request("setVariable", { variablesReference: locals, name, value })).value;
  assert.equal(await set("INNER1.DUP", "5"), "5");
  assert.equal((await evaluate("inner1.dup")).result, "5");
  assert.equal(await set("INNER1.DUP", "null"), "NULL");
  assert.equal((await evaluate("INNER1.DUP = 6", "repl")).result, "6");
  assert.equal((await evaluate("INNER1.DUP")).result, "6");
  // A text is written byte by byte
  assert.equal(await set("V_NAME", "a longer text"), "a longer text");
  assert.equal((await evaluate("v_name = 'it''s'", "repl")).result, "it's");
  assert.equal(await set("V_NAME", ""), "");
  assert.equal(await set("V_NAME", "null"), "NULL");
  assert.equal(await set("V_NAME", "Müller"), "Müller");
  assert.equal((await evaluate("V_NAME")).result, "Müller");
  await assert.rejects(set("V_NAME", "x".repeat(21)), /too long, V_NAME has 20 characters/);
  await client.request("disconnect");
});

test("SQL: a watch with a condition, although the variable is still NULL", async () => {
  await launch({ env: { FAKE_C: "1", FAKE_SQL: "1", FAKE_SQL_NULL: "1" } });
  await client.request("setBreakpoints", { source: { sourceReference: reference("*TEXT", "SQL Object Processor Root View") }, breakpoints: [{ line: 7 }] });
  await client.until_stopped("configurationDone");
  assert.equal((await evaluate("count")).result, "NULL");
  const { dataId, description } = await client.request("dataBreakpointInfo", { name: "count", frameId: 1 });
  assert.equal(description, "count");
  assert.equal((await client.request("setDataBreakpoints", { breakpoints: [{ dataId, condition: "COUNT = 2" }] })).breakpoints[0].verified, true);
  assert.equal((await client.until_stopped("continue")).body.description, "count has changed");
  await client.request("disconnect");
});

test("SQL: the condition of a service entry point is checked when the parameters have values", async () => {
  // COUNT is 0 in the first job and 5 in the second one, and has changed in the first line
  await wait_for_call({ condition: "COUNT = 6" }, {}, { FAKE_C: "1", FAKE_SQL: "1", FAKE_MAIN: "main" });
  assert.ok(client.messages.some(message => /CALL1 doesn't meet the condition/.test(message.body?.output)));
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  assert.equal((await evaluate("COUNT")).result, "6");
  await client.request("disconnect");
});

async function launch_sql(lines: { line: number, condition?: string }[], env: NodeJS.ProcessEnv = {}): Promise<any[]> {
  await launch({ env: { FAKE_C: "1", FAKE_SQL: "1", ...env } });
  const source = { sourceReference: reference("*TEXT", "SQL Object Processor Root View") };
  return (await client.request("setBreakpoints", { source, breakpoints: lines })).breakpoints;
}

test("SQL: conditions of breakpoints with a text and with NULL", async () => {
  await launch_sql([{ line: 10, condition: "V_NAME = 'nix'" }, { line: 11, condition: "V_NAME = 'bolt' AND COUNT = 2" }]);
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 11);
  assert.ok(!client.messages.some(message => message.event === "output" && /condition/.test(message.body.output)));
  await client.request("disconnect");

  // The number in storage is 2, but the variable is NULL
  await launch_sql([{ line: 10, condition: "COUNT = 2" }, { line: 11, condition: "NOT COUNT = 9" }], { FAKE_SQL_NULL: "1" });
  await client.request("configurationDone");
  await client.event("terminated");
  assert.ok(!client.messages.some(message => message.event === "stopped"));
});

test("SQL: a text with its own CCSID", async () => {
  // The job has no UTF-8. Only the listing tells the CCSID
  const env = { FAKE_SQL_CCSID: "\u00fc4\u20ac", FAKE_LATIN1: "1" };
  await launch_sql([{ line: 10, condition: "V_NAME = '\u00fc5'" }, { line: 11, condition: "V_NAME = '\u00fc4\u20ac'" }], env);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 11);
  const entry = async () => (await children(await scope("Locals"))).find(({ name }) => name === "V_NAME").value;
  assert.equal(await entry(), "\u00fc4\u20ac");
  for (const value of ["\u6f22 \u0416!", "abc", "x".repeat(20)]) {
    await entry();
    const variablesReference = await scope("Locals");
    await children(variablesReference);
    assert.equal((await client.request("setVariable", { variablesReference, name: "V_NAME", value })).value, value);
    assert.equal(await entry(), value);
  }
  const variablesReference = await scope("Locals");
  await children(variablesReference);
  assert.match((await client.raw("setVariable", { variablesReference, name: "V_NAME", value: "\u6f22".repeat(7) })).message, /too long/);
  await client.request("disconnect");
  client.processes.forEach(process => process.kill());

  // The host program doesn't know the CCSID, so it leaves the condition of a watch to the extension
  client = new Client({ env: { FAKE_C: "1", FAKE_SQL: "1", ...env } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "COUNT", condition: "V_NAME = '\u00fc4\u20ac'" }] });
  await client.event("initialized");
  await client.until_stopped("configurationDone");
  assert.deepEqual(sent_checks(), []);
  await client.request("disconnect");
});

test("SQL: IS NULL in conditions", async () => {
  for (const [env, line] of [[{ FAKE_SQL_NULL: "1" }, 10], [{}, 11]] as const) {
    const breakpoints = await launch_sql([{ line: 10, condition: "COUNT IS NULL" }, { line: 11, condition: "COUNT is not null and V_NAME = 'bolt'" }], env);
    assert.deepEqual(breakpoints.map(({ verified }) => verified), [true, true]);
    assert.ok(client.commands.some(command => /^BREAK\t\d+\t10\t\(SQLP_L2.SQLP_I1 < 0\)$/.test(command)), client.commands.join("\n"));
    await client.until_stopped("configurationDone");
    assert.equal((await client.top_frame()).line, line);
    await client.request("continue");
    await client.event("terminated");
  }
  const [wrong] = await launch_sql([{ line: 10, condition: "COUNT + 1 IS NULL" }]);
  assert.match(wrong.message, /IS NULL needs the name of a variable/);
  await client.request("disconnect");

  await launch();
  const { breakpoints: [rpg] } = await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 7, condition: "NAME IS NULL" }] });
  assert.match(rpg.message, /only be used for the variables of an SQL routine/);
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  const { dataId } = await client.request("dataBreakpointInfo", { name: "COUNT", frameId: 1 });
  assert.match((await client.request("setDataBreakpoints", { breakpoints: [{ dataId, condition: "COUNT IS NULL" }] })).breakpoints[0].message, /SQL routine/);
  await client.request("disconnect");
});

test("SQL: a watch and a service entry point with IS NULL", async () => {
  await launch_sql([{ line: 7 }], { FAKE_SQL_NULL: "1" });
  await client.until_stopped("configurationDone");
  const { dataId } = await client.request("dataBreakpointInfo", { name: "V_NAME", frameId: 1 });
  assert.ok(dataId);
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId: (await client.request("dataBreakpointInfo", { name: "COUNT", frameId: 1 })).dataId, condition: "COUNT IS NOT NULL" }] });
  assert.equal((await client.until_stopped("continue")).body.description, "COUNT has changed");
  await client.request("disconnect");
  await wait_for_call({ condition: "COUNT IS NOT NULL AND COUNT = 6" }, {}, { FAKE_C: "1", FAKE_SQL: "1", FAKE_MAIN: "main" });
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  assert.equal((await evaluate("COUNT")).result, "6");
  await client.request("disconnect");
});

test("SQL: the block around the position tells which variable is meant", async () => {
  const breakpoints = await launch_sql([{ line: 10, condition: "DUP = 7" }, { line: 15 }], { FAKE_SQL_SOURCE: "1" });
  assert.equal(breakpoints[0].verified, true);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 15);
  assert.equal((await evaluate("DUP")).result, "NULL");
  assert.equal((await evaluate("DUP = 3", "repl")).result, "3");
  assert.equal((await evaluate("INNER1.DUP")).result, "3");
  assert.equal((await evaluate("DUP", undefined, 2)).result, "7");
  // Outside of the loop, it is the other one again
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 10);
  assert.equal((await evaluate("DUP")).result, "7");
  await client.request("disconnect");
});

test("SQL: a variable that was NULL has its value at Break on Value Change", async () => {
  await launch_sql([{ line: 7 }], { FAKE_SQL_NULL: "1" });
  await client.until_stopped("configurationDone");
  const { dataId } = await client.request("dataBreakpointInfo", { name: "count", frameId: 1 });
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  assert.equal((await client.until_stopped("continue")).body.description, "count has changed");
  assert.equal((await evaluate("COUNT")).result, "2");
  await client.request("disconnect");
});

const setter = (globals: number) => async (name: string, value: string): Promise<string> =>
  (await client.request("setVariable", { variablesReference: globals, name, value })).value;

test("a text can be cleared", async () => {
  const { globals, list } = await globals_with({ FAKE_TEXTS: "1", FAKE_UTF8: "1" });
  assert.deepEqual(labels(list.filter(({ name }) => /^(VAR|UNI)/.test(name))), ["UNI=abc", "VAR=some text", "VAR4=text"]);
  const set = setter(globals);
  for (const name of ["VAR", "VAR4", "UNI", "UTF", "UTFV", "NAME"]) {
    assert.equal(await set(name, ""), "", name);
    assert.equal((await evaluate(name)).result, "", name);
    assert.equal(await set(name, "again"), "again", name);
  }
  assert.equal((await evaluate("VAR = ''", "repl")).result, "");
  // The length is 0, not 1 with a blank
  assert.match((await evaluate("VAR :X 3", "repl")).result, /^0000/);
  assert.match((await evaluate("VAR4 = ''", "repl")).result, /^$/);
  assert.match((await evaluate("VAR4 :X 5", "repl")).result, /^00000000/);
  await client.request("disconnect");
});

test("texts that the debugger can't assign at once", async () => {
  const { globals } = await globals_with({ FAKE_TEXTS: "1" });
  const set = setter(globals);
  for (const text of ["z".repeat(3000), "漢字".repeat(500), `${"x".repeat(2500)}é`, ""])
    assert.ok(await set("UTFL", text) === text, text.slice(0, 5));
  // Without a CCSID
  for (const text of ["x".repeat(40), "it's", ""])
    assert.equal(await set("HEXA", text), text);
  await assert.rejects(set("HEXA", "x".repeat(41)), /too long, HEXA has 40/);
  assert.equal((await evaluate("%SUBSTR(HEXA 3 4) = 'ab'", "repl")).result, "ab");
  assert.equal((await evaluate("HEXA")).result, "  ab");
  await client.request("disconnect");
});

test("a part of a text", async () => {
  const { globals } = await globals_with({ FAKE_TEXTS: "1", FAKE_UTF8: "1" });
  // The debugger would fill it up with @
  await setter(globals)("UTF", "Grusse");
  assert.equal((await evaluate("%SUBSTR(UTF 1 5) = 'ab'", "repl")).result, "ab");
  assert.equal((await evaluate("UTF")).result, "ab   e");
  await assert.rejects(evaluate("%SUBSTR(UTF 1 2) = 'abc'", "repl"), /too long/);
  // The debugger would write behind the variable
  await assert.rejects(evaluate("%SUBSTR(VAR 19 5) = 'ab'", "repl"), /is not inside of VAR/);
  assert.equal(await setter(globals)("VAR", "x".repeat(20)), "x".repeat(20));
  await assert.rejects(setter(globals)("VAR", "x".repeat(21)), /too long, VAR has 20 characters/);
  await client.request("disconnect");
});

test("GRAPH variables and texts behind pointers", async () => {
  const { list } = await globals_with({ FAKE_TEXTS: "1" });
  assert.deepEqual(labels(list.filter(({ name }) => /^(GRA|P\d?)$/.test(name))),
    ["GRA=üx", 'P=SPP:C01253FC3C001110 "behind it"', "P2=SPP:C01253FC3C001110"]);
  assert.equal((await evaluate("P")).result, 'SPP:C01253FC3C001110 "behind it"');
  await client.request("disconnect");
});

test("characters that the CCSID of the job doesn't have", async () => {
  const { globals } = await globals_with({ FAKE_TEXTS: "1", FAKE_UTF8: "1", FAKE_LATIN1: "1" });
  const set = setter(globals);
  await assert.rejects(set("NAME", "漢字"), /CCSID of the job does not have all characters/);
  await assert.rejects(evaluate("VAR = '€'", "repl"), /CCSID of the job does not have all characters/);
  assert.equal(await set("VAR", "über"), "über");
  await assert.rejects(set("HEXA", "漢"), /CCSID of the job does not have all characters/);
  // They don't depend on the CCSID of the job
  assert.equal(await set("UNI", "漢字 €"), "漢字 €");
  assert.equal((await evaluate("UNI")).result, "漢字 €");
  assert.equal(await set("UTFV", "漢字"), "漢字");
  await client.request("disconnect");
});

test("a text with more than 65535 characters", async () => {
  const { variable } = await long_variable("HUGER");
  assert.ok(variable.value.endsWith(" … (cut off)"));
  assert.deepEqual(variable.presentationHint, { attributes: ["readOnly"] });
  assert.equal((await evaluate("NAME")).result.length, variable.value.length);
  // The Debug Console and "Copy Value" read all of it
  for (const context of ["repl", "clipboard"]) {
    const { result } = await evaluate("NAME", context);
    assert.equal(result.length, 149_999, context);         // one character has two bytes
    assert.equal(result.slice(-10), Array.from({ length: 10 }, (_none, index) => String.fromCharCode(97 + (149_990 + index) % 26)).join(""));
  }
  await client.request("disconnect");
});

test("C program: a text is assigned", async () => {
  await launch_c(10);
  const globals = await scope("Globals");
  await children(globals);
  assert.equal(await setter(globals)("name", "a longer text"), '"a longer text"');
  assert.equal((await evaluate("name = \"x\"", "repl")).result, '"x"');
  assert.equal(await setter(globals)("name", ""), '""');
  await assert.rejects(setter(globals)("name", "x".repeat(200)), /too long, name has 200 bytes/);
  await client.request("disconnect");
});

const outputs = (pattern: RegExp) => client.messages.filter(message => message.event === "output" && pattern.test(message.body.output)).map(message => message.body);

test("log points write a text, and the program goes on", async () => {
  await launch();
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 5, logMessage: "COUNT is {COUNT}, {nix}" }, { line: 7, logMessage: "never", condition: "COUNT = 9" }, { line: 8 }] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 8);
  const [{ output, source, line }, ...others] = outputs(/COUNT is|never/);
  assert.match(output, /^COUNT is 1, \(.*CPF7E12.*\)\n$/);
  assert.deepEqual([source.path, line, others], [MEMBER, 5, []]);
  assert.equal(client.messages.filter(message => message.event === "stopped").length, 1);
  // A step ends at a log point as at every other line
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 9, logMessage: "log" }] });
  assert.equal((await client.until_stopped("next")).body.reason, "step");
  assert.equal(outputs(/^log\n$/).length, 1);
  await client.request("disconnect");
});

/** Attach to a job that runs in a loop */
async function attach_loop(env: NodeJS.ProcessEnv = {}): Promise<void> {
  client = new Client({ env });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
}

test("hit counts", async () => {
  await attach_loop();
  const set = async (options: object) => (await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 7, ...options }] })).breakpoints[0];
  assert.match((await set({ hitCondition: "often" })).message, /The hit count needs a number/);
  await set({ logMessage: "pass" });
  await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "add", hitCondition: "% 3" }] });
  await client.until_stopped("configurationDone");
  // Two of the loops did not stop. The log point was before it each time
  assert.equal((await client.top_frame()).line, 13);
  assert.equal(outputs(/^pass/).length, 3);
  await client.until_stopped("continue");
  assert.equal(outputs(/^pass/).length, 6);
  // The count goes on if VS Code sends the same breakpoints again
  await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "add", hitCondition: "% 3" }] });
  await client.until_stopped("continue");
  assert.equal(outputs(/^pass/).length, 9);
  await client.request("disconnect");
});

test("the host program counts the hits", async () => {
  await attach_loop();
  const set = async (...breakpoints: object[]) => (await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints })).breakpoints;
  const skipped = () => client.commands.filter(command => command === "SKIP").length;
  const breaks = () => client.commands.filter(command => command.startsWith("BREAK"));
  await set({ line: 7, hitCondition: "% 50" });
  await client.until_stopped("configurationDone");
  await client.until_stopped("continue");
  assert.deepEqual([skipped(), breaks()], [0, ["BREAK\t1\t9\t\tMOD 50\t0"]]);
  // The number of hits is kept if VS Code sends it again, together with another one
  await set({ line: 7, hitCondition: "% 50" }, { line: 8, condition: "COUNT = 2", hitCondition: "2" });
  assert.deepEqual(breaks().slice(1), ["BREAK\t1\t9\t\tMOD 50\t100", "BREAK\t1\t10\tCOUNT = 2\tEQ 2\t0"]);
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 8);
  // A log point with a hit count, and the condition is not met
  await set({ line: 7, hitCondition: "% 50", logMessage: "pass" }, { line: 8, condition: "COUNT = 9", hitCondition: "1" });
  await client.request("continue");
  await client.wait(() => outputs(/^pass/).length > 1);
  assert.ok(skipped() <= 3, `${skipped()} stops for 2 texts`);
  const from = client.messages.length;
  await client.request("pause");
  assert.equal((await client.wait(message => message.event === "stopped", from)).body.reason, "pause");
  await client.request("disconnect");
});

test("a pause while the host program counts hits", async () => {
  // The API is not needed for it. A stop of the API that comes when the program already goes on is ignored
  for (const kind of ["1", "LATE"]) {
    await attach_loop({ FAKE_LOST_PAUSE: kind });
    const set = (hitCondition: string) => client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 7, hitCondition }] });
    await set("1000000");
    await client.request("configurationDone");
    const stopped = () => client.messages.filter(message => message.event === "stopped").map(message => message.body.reason);
    await client.request("pause");
    await client.event("stopped");
    assert.deepEqual(stopped(), ["pause"]);
    await set("% 300");
    await client.until_stopped("continue");
    assert.deepEqual(stopped(), ["pause", "breakpoint"]);
    await client.request("disconnect");
  }
});

test("a pause while the host program goes on at all stops itself", async () => {
  // A local variable is watched that only gets a value when its procedure is called
  await attach_loop({ FAKE_INIT_ONLY: "1", FAKE_ENTRY: "7" });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  const { dataId } = await client.request("dataBreakpointInfo", { name: "EXTRA", frameId: (await client.top_frame()).id });
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  await client.set_breakpoints(MEMBER);
  const from = client.messages.length;
  await client.request("continue");
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.ok(!client.messages.slice(from).some(message => message.event === "stopped"));
  await client.request("pause");
  assert.equal((await client.wait(message => message.event === "stopped", from)).body.reason, "pause");
  // The watch stays, and the program can be paused again
  const again = client.messages.length;
  await client.request("continue");
  await client.request("pause");
  assert.equal((await client.wait(message => message.event === "stopped", again)).body.reason, "pause");
  await client.request("disconnect");
});

test("a pause while another session with the same program starts", async () => {
  await attach_loop({ FAKE_UNAVAILABLE: "PAUSE" });
  await client.request("configurationDone");
  const from = client.messages.length;
  await client.request("pause");
  assert.equal((await client.wait(message => message.event === "stopped", from)).body.reason, "pause");
  assert.deepEqual(outputs(/could not be paused/), []);
  await client.request("disconnect");
});

test("hit counts of two breakpoints at one statement", async () => {
  await attach_loop();
  const set_function = (...breakpoints: object[]) => client.request("setFunctionBreakpoints", { breakpoints });
  const last_break = () => client.commands.filter(command => command.startsWith("BREAK")).pop();
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 13, hitCondition: "% 4" }] });
  await client.until_stopped("configurationDone");
  // From now on, the extension has to count
  await set_function({ name: "ADD", hitCondition: "= 2" });
  assert.equal(last_break(), "BREAK\t1\t15");
  await client.until_stopped("continue");
  // 4 + 2 hits: the function breakpoint. Without it, the host program goes on with 6
  await set_function();
  assert.equal(last_break(), "BREAK\t1\t15\t\tMOD 4\t6");
  const skipped = client.commands.filter(command => command === "SKIP").length;
  await client.until_stopped("continue");
  assert.equal(client.commands.filter(command => command === "SKIP").length, skipped);
  await client.set_breakpoints(MEMBER);
  await client.request("disconnect");
});

test("a hit count with a condition that is replaced for a step out", async () => {
  client = new Client({ env: { FAKE_RECURSION: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  const calls = async () => (await stack()).filter(entry => entry.startsWith("ADD")).length;
  await client.set_breakpoints(MEMBER, 10);
  await client.until_stopped("configurationDone");
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 13, condition: "COUNT > 0", hitCondition: "% 2" }] });
  // ADD is called three times in a pass
  await client.until_stopped("continue");
  assert.equal(await calls(), 2);
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.ok(client.commands.some(command => command.startsWith("COUNT")));
  // The third call was a hit, too, so the fourth one is the first call of the next pass
  await client.until_stopped("continue");
  assert.equal(await calls(), 1);
  await client.request("disconnect");
});

test("a watch with a hit count", async () => {
  await watch_count("COUNT = 1");
  await client.request("setDataBreakpoints", { breakpoints: [] });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("continue");
  await client.set_breakpoints(MEMBER);
  const dataId = await watch("Globals", "COUNT");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId, hitCondition: ">= 3" }] });
  // It changes to 2, to 1 and then to 2 again
  await client.until_stopped("continue");
  assert.equal(await count_is(), "2");
  await client.until_stopped("continue");
  assert.equal(await count_is(), "1");
  await client.request("disconnect");
});

test("function breakpoints", async () => {
  await launch();
  const set = async (...breakpoints: object[]) => (await client.request("setFunctionBreakpoints", { breakpoints })).breakpoints;
  assert.deepEqual((await set({ name: "add" }, { name: "nix" })).map(({ verified }: any) => verified), [true, false]);
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  // Line 15 of the view, because nothing has asked for the local file
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):15");
  await set();
  await client.request("continue");
  await client.event("terminated");
});

const TAXES = "member:/TESTLIB/QRPGLESRC/TAXES.RPGLE";
const breakpoint_events = () => client.messages.filter(message => message.event === "breakpoint").map(({ body }) => body.breakpoint);

test("a function breakpoint in all procedures of this name", async () => {
  // Both programs have a procedure ADD, and only the one of the service program is called
  await launch({ env: { FAKE_TAXES: "1" } }, { servicePrograms: ["TESTLIB/TAXES"] });
  const { breakpoints } = await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "add" }] });
  assert.equal(breakpoints[0].verified, true);
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  assert.deepEqual((await stack()).slice(0, 2), ["ADD (TESTLIB/TAXES):15", "TESTLIB/ORDERS:9"]);
  await client.request("setFunctionBreakpoints", { breakpoints: [] });
  await client.request("continue");
  await client.event("terminated");
});

test("watches of the configuration in all procedures of this name", async () => {
  await launch({ env: { FAKE_TAXES: "1" } }, { servicePrograms: ["TESTLIB/TAXES"], breakOnChange: [{ variable: "EXTRA", procedure: "add" }] });
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "data breakpoint");
  assert.match((await stack())[0], /^ADD \(TESTLIB\/TAXES\)/);
  await client.request("disconnect");
});

test("a watch in the storage of a procedure that has ended", async () => {
  // Both procedures ADD are called in turns, and their local variables have the same storage
  client = new Client({ env: { FAKE_TAXES: "BOTH", FAKE_STORAGE: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", servicePrograms: ["TESTLIB/TAXES"],
    breakOnChange: [{ variable: "EXTRA", procedure: "ADD" }] });
  await client.event("initialized");
  const programs = [];
  for (const command of ["configurationDone", "continue", "continue", "continue"]) {
    assert.equal((await client.until_stopped(command)).body.reason, "data breakpoint");
    programs.push(/TESTLIB\/(\w+)/.exec((await stack())[0])![1]);
  }
  // The job runs already, so any of them can be the first one
  assert.deepEqual(programs, programs[0] === "TAXES" ? ["TAXES", "ORDERS", "TAXES", "ORDERS"] : ["ORDERS", "TAXES", "ORDERS", "TAXES"]);
  assert.deepEqual(outputs(/not watched/), []);
  await client.request("disconnect");
});

test("breakpoints in a service program that isn't in the configuration", async () => {
  await launch({ env: { FAKE_TAXES: "1" } });
  const { breakpoints: [waiting] } = await client.request("setBreakpoints", { source: { path: TAXES }, breakpoints: [{ line: 14 }] });
  assert.equal(waiting.verified, false);
  assert.match(waiting.message, /not part of the debugged programs/);
  const { breakpoints: [other] } = await client.set_breakpoints("/work/nix.rpgle", 1);
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  assert.deepEqual(breakpoint_events(), []);

  // It is set before VS Code notices the stop
  await client.until_stopped("stepIn");
  assert.deepEqual(breakpoint_events(), [{ id: waiting.id, verified: true, line: 14 }]);
  assert.notEqual(other.id, waiting.id);
  const frame = await client.top_frame();
  assert.deepEqual([frame.source.path, frame.line], [TAXES, 13]);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 14);

  // From now on, it is one like all others
  assert.deepEqual((await client.set_breakpoints(TAXES, 13)).breakpoints, [{ verified: true, line: 13 }]);
  await client.request("continue");
  await client.event("terminated");
});

test("function breakpoints in a service program that isn't in the configuration", async () => {
  // Line 7 calls ADD again and again
  client = new Client({ env: { FAKE_TAXES: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "ADD" }, { name: "nix" }] });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  await client.until_stopped("stepIn");
  await client.set_breakpoints(MEMBER);
  // It was already active in ORDERS, so nothing has changed for VS Code
  assert.deepEqual(breakpoint_events(), []);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.match((await stack())[0], /^ADD \(TESTLIB\/TAXES\)/);
  await client.request("disconnect");
});

test("breakpoints in a service program that the program is bound to", async () => {
  await launch({ env: { FAKE_TAXES: "1", FAKE_BOUND: "1" } });
  // Not needed so far
  await client.set_breakpoints(MEMBER, 7);
  assert.ok(!client.commands.includes("BOUND"));
  assert.deepEqual((await client.set_breakpoints(TAXES, 14)).breakpoints, [{ verified: true, line: 14 }]);
  assert.equal((await client.set_breakpoints("/work/nix.rpgle", 1)).breakpoints[0].verified, false);
  assert.equal(client.commands.filter(command => command === "BOUND").length, 1);
  await client.set_breakpoints(MEMBER);
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  assert.match((await stack())[0], /^ADD \(TESTLIB\/TAXES\)/);
  await client.request("continue");
  await client.event("terminated");
});

test("a source with the same name in a service program that the program is bound to", async () => {
  await launch({ env: { FAKE_TAXES: "1", FAKE_BOUND: "1", FAKE_SAME_NAME: "1" } });
  const taxes = "/work/taxes/includes/consts.rpgleinc";
  assert.equal((await client.set_breakpoints(taxes, 1)).breakpoints[0].verified, true);
  const breaks = () => client.commands.filter(command => command.startsWith("BREAK")).map(command => Number(command.split("\t")[1]));
  const known = client.commands.filter(command => command.startsWith("FILES")).map(command => Number(command.split("\t")[1]));
  assert.ok(known.length === 2);
  assert.deepEqual(breaks(), [known[1]]);
  // The one of the program itself
  await client.set_breakpoints("/work/orders/includes/consts.rpgleinc", 1);
  assert.deepEqual(breaks(), [known[1], known[0]]);
  assert.equal(client.commands.filter(command => command === "BOUND").length, 1);
  await client.request("disconnect");
});

test("a source with the same name in a program that is only known after its first stop", async () => {
  await launch({ env: { FAKE_TAXES: "1", FAKE_SAME_NAME: "1" } });
  const breaks = () => client.commands.filter(command => /^(BREAK|CLEAR)/.test(command)).map(command => command.split("\t").slice(0, 3).join(" "));
  const paths = async () => (await client.request("stackTrace", { threadId: 1 })).stackFrames.map(({ source }: any) => source?.path);
  const [orders, taxes] = ["/work/src/qrpglesrc/orders.rpgle", "/work/taxlib/qrpglesrc/orders.rpgle"];
  await client.set_breakpoints(orders, 7);
  const { breakpoints: [moved] } = await client.set_breakpoints(taxes, 8);
  assert.equal(moved.verified, true);
  await client.until_stopped("configurationDone");
  // Both are in the same source so far, and the last one is shown
  assert.deepEqual([(await paths())[0], breaks(), breakpoint_events()], [taxes, ["BREAK 1 9", "BREAK 1 10"], []]);

  await client.until_stopped("stepIn");
  const [clear, set, ...more] = breaks().slice(2);
  assert.equal(clear, "CLEAR 1 10");
  assert.match(set, /^BREAK [3-9] 10$/);
  assert.deepEqual([more, breakpoint_events()], [[], [{ id: moved.id, verified: true, line: 8 }]]);
  assert.deepEqual((await paths()).slice(0, 2), [taxes, orders]);
  // Each source has its own breakpoints now
  await client.set_breakpoints(orders);
  await client.set_breakpoints(taxes);
  assert.deepEqual(breaks().slice(4), ["CLEAR 1 9", set.replace("BREAK", "CLEAR")]);
  await client.request("continue");
  await client.event("terminated");
});

test("function breakpoints and watches in a service program that the program is bound to", async () => {
  await launch({ env: { FAKE_TAXES: "1", FAKE_BOUND: "1" } }, { breakOnChange: [{ variable: "EXTRA", procedure: "add" }, { variable: "NAME" }] });
  assert.deepEqual(outputs(/watched from the next stop on/), []);
  assert.equal((await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "add" }] })).breakpoints[0].verified, true);
  assert.equal((await client.until_stopped("configurationDone")).body.description, "NAME has changed");
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.match((await stack())[0], /^ADD \(TESTLIB\/TAXES\)/);
  assert.equal((await client.until_stopped("continue")).body.description, "EXTRA has changed");
  await client.request("disconnect");
});

test("a removed breakpoint of an unknown source is not set later", async () => {
  await launch({ env: { FAKE_TAXES: "1" } });
  await client.set_breakpoints(TAXES, 14);
  await client.set_breakpoints(TAXES);
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  await client.until_stopped("stepIn");
  assert.deepEqual(breakpoint_events(), []);
  await client.request("continue");
  await client.event("terminated");
});

test("several breakpoints at one statement", async () => {
  // One in the source with a condition that is never met, and one of the procedure
  await launch();
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 13, condition: "COUNT = 99" }] });
  await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "ADD", condition: "COUNT = 1" }] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 13);
  await client.request("disconnect");

  await launch();
  await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "ADD" }] });
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 13, condition: "COUNT = 99" }] });
  // The other one is still there, with its condition
  await client.request("setFunctionBreakpoints", { breakpoints: [] });
  await client.request("configurationDone");
  await client.event("terminated");
  assert.ok(!client.messages.some(message => message.event === "stopped"));
});

test("the default debug view", async () => {
  await launch({}, { debugView: "listing" });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  const frame = await client.top_frame();
  assert.deepEqual([frame.source.sourceReference, frame.line], [LISTING, 10]);
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE", "1 SOURCE FILE (text from IBM i)", "2 LISTING VIEW *"]);
  await client.request("disconnect");

  await launch({}, { debugView: "nix" });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 7);
  await client.top_frame();
  assert.deepEqual(outputs(/no debug view "nix"/).map(({ output }) => output), ['Module ORDERS has no debug view "nix". It has: SOURCE FILE, LISTING VIEW\n']);
  await client.request("disconnect");
});

test("suggestions in the Debug Console", async () => {
  await launch();
  const complete = async (text: string) => (await client.request("completions", { frameId: 1, text, column: text.length + 1 })).targets;
  assert.deepEqual(await complete("C"), []);
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  assert.deepEqual(await complete("n"), [{ label: "NAME", type: "variable", length: 1 }]);
  assert.deepEqual((await complete("COUNT + ds.")).map(({ label }: any) => label), ["A", "SUB"]);
  assert.deepEqual((await complete("e")).map(({ label }: any) => label), ["EXTRA"]);
  await client.request("disconnect");
});

test("watches of the debug configuration", async () => {
  await launch({}, { breakOnChange: ["COUNT", { variable: "EXTRA", procedure: "ADD" }, { variable: "NIX", procedure: "NIX" }] });
  assert.equal(outputs(/^NIX: watched from the next stop on/).length, 1);
  assert.equal((await client.until_stopped("configurationDone")).body.description, "COUNT has changed");
  assert.equal((await client.top_frame()).line, 7);        // of the view
  const second = await client.until_stopped("continue");
  assert.match(second.body.description, /^(EXTRA|COUNT) has changed$/);
  assert.equal(client.messages.filter(message => message.event === "stopped").length, 2);
  await client.request("disconnect");
});

test("watches of the debug configuration with a condition", async () => {
  await launch({}, { breakOnChange: [{ variable: "COUNT", condition: "COUNT = 2" }] });
  await client.until_stopped("configurationDone");
  assert.equal(await count_is(), "2");
  await client.request("disconnect");
});

test("a step out goes on after a log point in a procedure that was called", async () => {
  await launch({ env: { FAKE_RECURSION: "1" } });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  await client.until_stopped("continue");
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 13, logMessage: "deeper" }] });
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.equal((await stack()).filter(entry => entry.startsWith("ADD")).length, 1);
  assert.equal(outputs(/^deeper/).length, 1);
  await client.request("disconnect");
});

test("a breakpoint that stops at another part of its statement", async () => {
  for (const view of [TEXT, LISTING]) {
    await launch({ env: { FAKE_SAME_LINE: "PARTS" } });
    const line = view === TEXT ? 7 : 8;
    await client.request("setBreakpoints", { source: { sourceReference: view }, breakpoints: [{ line, logMessage: "passed" }, { line: line + 3 }] });
    await client.until_stopped("configurationDone");
    assert.equal((await client.top_frame()).line, 10);
    assert.equal(outputs(/^passed/).length, 1);
    await client.request("disconnect");
  }
});

/** Lets the job run until the breakpoint in line 7 has stopped it so often */
async function run_passes(count: number): Promise<void> {
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  for (let i = 1; i < count; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 7);
}

for (const parts of ["1", "SHORT"]) test(`a condition over two lines stops once, ${parts}`, async () => {
  // In every second pass, the first part can be false. So it is no solution to ignore every second stop
  await attach_loop({ FAKE_PARTS: parts });
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 4, logMessage: "pass" }, { line: 7 }] });
  await run_passes(6);
  const passes = outputs(/^pass/).length;
  assert.ok(passes === 6 || passes === 5, `${passes}`);         // The job runs since it was attached
  await client.until_stopped("continue");
  await client.until_stopped("continue");
  assert.equal(outputs(/^pass/).length, passes + 2);
  await client.request("disconnect");
});

test("a condition over two lines: hit count, step and condition", async () => {
  await attach_loop({ FAKE_PARTS: "1" });
  const set = (...breakpoints: object[]) => client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints });
  await set({ line: 7 });
  await run_passes(1);
  await set({ line: 7, logMessage: "seven" }, { line: 4, hitCondition: "3" });
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 5);
  assert.equal(outputs(/^seven/).length, 2);
  // One step for the whole statement
  await set();
  assert.equal((await client.until_stopped("next")).body.reason, "step");
  assert.equal((await client.top_frame()).line, 7);
  assert.equal((await client.until_stopped("next")).body.reason, "step");
  assert.equal((await client.top_frame()).line, 8);
  await client.request("disconnect");
});

test("a hit count at the first line of a condition over two lines", async () => {
  // IBM i reports the second line
  await attach_loop({ FAKE_PARTS: "1", FAKE_C: "1" });
  await set_text_breakpoints(12);
  await client.until_stopped("configurationDone");
  await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 6, hitCondition: "3" }, { line: 12, logMessage: "pass" }] });
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 7);
  assert.equal(outputs(/^pass/).length, 2);
  // Only the log point needs the extension
  assert.equal(client.commands.filter(command => command.startsWith("SKIP")).length, 2);
  await client.request("disconnect");
});

test("a statement with several lines that calls a procedure with a breakpoint", async () => {
  // Statement 3 calls ADD, and IDBG steps over it by itself
  await attach_loop({ FAKE_SAME_LINE: "PARTS" });
  await client.set_breakpoints(MEMBER, 5, 13);
  await client.until_stopped("configurationDone");
  const lines = [(await client.top_frame()).line];
  for (let i = 0; i < 5; i++) {
    assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
    lines.push((await client.top_frame()).line);
  }
  const from = lines[0] === 13 ? 1 : 0;
  assert.deepEqual(lines.slice(from, from + 4), [5, 13, 5, 13]);
  // The own step has not ended yet. A step out replaces it, and its end is no stop of its own
  if ((await client.top_frame()).line !== 13)
    await client.until_stopped("continue");
  await client.set_breakpoints(MEMBER, 10);
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.equal((await client.top_frame()).line, 8);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 10);
  await client.request("disconnect");
});

for (const kind of ["1", "LABEL"]) test(`SQL: a breakpoint at a WHILE stops in every pass, ${kind}`, async () => {
  client = new Client({ env: { ...SQL_ENV, FAKE_WHILE: kind } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  const source = { sourceReference: reference("*TEXT", "SQL Object Processor Root View") };
  const set = (...breakpoints: object[]) => client.request("setBreakpoints", { source, breakpoints });
  await set({ line: 12 });
  await client.until_stopped("configurationDone");
  // Statement 2 is the first check, statement 5 the next one, after the call of ADD
  await set({ line: 7, logMessage: "at {COUNT}" }, { line: 12 });
  await client.until_stopped("continue");
  assert.deepEqual(outputs(/^at/).map(({ output }) => output), ["at 1\n", "at 2\n"]);
  for (const options of [{ condition: "COUNT = 2" }, { hitCondition: "2" }]) {
    await set({ line: 7, ...options }, { line: 12 });
    assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
    const { line, id: frameId } = await client.top_frame();
    assert.equal(line, 7);
    assert.equal((await client.request("evaluate", { expression: "COUNT", frameId, context: "repl" })).result, "2");
    await client.until_stopped("continue");
    assert.equal((await client.top_frame()).line, 12);
  }
  // Both are gone
  await set({ line: 12 });
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 12);
  await client.request("disconnect");
});

test("a breakpoint in the statement view, before any other view was used", async () => {
  const { host } = await loop({});
  const views = (await host.request("VIEWS")).data;
  const statements = views.find(fields => fields.includes("*STATEMENT"));
  assert.ok(statements);
  assert.deepEqual((await host.request("BREAK", [statements[0], 7])).fields, ["7", "7"]);
  await host.request("QUIT", [0]);
});

test("IBM i has ended the debugging of a job with a watch", async () => {
  const checks: [string, number][] = [];
  let has_watch = false;
  client = new Client({ is_lost: async (job, seconds) => { assert.ok(has_watch); checks.push([job, seconds]); return checks.length === 3; } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", stopOnEntry: false });
  await client.event("initialized");
  await client.request("configurationDone");
  assert.equal((await client.until_stopped("pause")).body.reason, "pause");
  // No question without a watch
  await client.request("continue");
  await new Promise(resolve => setTimeout(resolve, 100));
  await client.until_stopped("pause");
  const dataId = await watch("Globals", "NAME");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId, condition: "NAME = 'NEVER'" }] });
  has_watch = true;
  // At a stop, nobody asks
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(checks.length, 0);
  await client.request("continue");
  const { body } = await client.wait(({ event, body }) => event === "output" && /CPF1965/.test(body.output));
  assert.equal(body.category, "important");
  assert.match(body.output, /ended the debugging of job 123456\/ME\/LOOP .*attach to the job/);
  assert.equal(checks[0][0], "123456/ME/LOOP");
  assert.ok(checks[0][1] > 0 && checks[0][1] < 9);
  // It is told once
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(checks.length, 3);
  await client.request("disconnect");
});

test("the job log can't be read, or nothing is lost", async () => {
  for (const is_lost of [async () => { throw new Error("no authority"); }, async () => false]) {
    let checks = 0;
    client = new Client({ is_lost: async () => { checks++; return is_lost(); } });
    await client.request("initialize");
    await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
    await client.event("initialized");
    await client.set_breakpoints(MEMBER, 7);
    await client.until_stopped("configurationDone");
    const dataId = await watch("Globals", "NAME");
    await client.request("setDataBreakpoints", { breakpoints: [{ dataId, condition: "NAME = 'NEVER'" }] });
    await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [] });
    await client.request("continue");
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(outputs(/CPF1965|authority/), []);
    assert.ok(checks > 0);
    await client.request("disconnect");
    const before = checks;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(checks, before);
  }
});

test("SQL: the source is shown as SQL, the other views as C", async () => {
  await launch({ env: { ...SQL_ENV, FAKE_SOURCE_CHANGED: "1" } });
  const source = { sourceReference: reference("*TEXT", "SQL Object Processor Root View") };
  await client.request("setBreakpoints", { source, breakpoints: [{ line: 7 }] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).source.name, "ORDERS.sql");
  await client.request("source", { source, ...source });
  // HostClient passes messages on later than answers
  await client.wait(({ body }) => /SQL routine TESTLIB\/ORDERS was changed .* SPECIFIC$/m.test(body?.output));
  await client.request("selectDebugView", (await client.request("debugViews")).views.find(({ description }: any) => /LISTING/.test(description)));
  assert.match((await client.top_frame()).source.name, /^ORDERS \(.*\)\.c$/);
  await client.request("disconnect");
});

test("a log point after a step has the variables of its own procedure", async () => {
  await launch();
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  await stack();
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 13, logMessage: "EXTRA is {EXTRA}" }] });
  assert.equal((await client.until_stopped("next")).body.reason, "step");
  assert.deepEqual(outputs(/^EXTRA/).map(({ output }) => output), ["EXTRA is 1\n"]);
  await client.request("disconnect");
});

test("a condition is also checked during a step out", async () => {
  await launch({ env: { FAKE_RECURSION: "1" } });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  await client.until_stopped("continue");
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 13, condition: "COUNT = 99" }] });
  assert.equal((await client.until_stopped("stepOut")).body.reason, "step");
  assert.equal((await stack()).filter(entry => entry.startsWith("ADD")).length, 1);
  await client.request("disconnect");
});

test("a log point doesn't change the program", async () => {
  await launch();
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 5, logMessage: "five: {COUNT = 5}, {COUNT}" }, { line: 7 }] });
  await client.until_stopped("configurationDone");
  assert.equal(await count_is(), "1");
  assert.deepEqual(outputs(/^five/).map(({ output }) => output), ["five: (COUNT = 5 would change the program), 1\n"]);
  await client.request("disconnect");

  // In C, == is a comparison
  await launch({ env: { FAKE_C: "1" } });
  await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 10, logMessage: "{count == 2} {count = 5} {count++}" }, { line: 11 }] });
  await client.until_stopped("configurationDone");
  assert.deepEqual(outputs(/would/).map(({ output }) => output), ["1 (count = 5 would change the program) (count++ would change the program)\n"]);
  assert.equal((await evaluate("count")).result, "2");
  await client.request("disconnect");
});

test("a text that is refused doesn't change the variable", async () => {
  const { globals } = await globals_with({ FAKE_TEXTS: "1", FAKE_LONG: "VARYING", FAKE_LATIN1: "1" });
  const set = setter(globals);
  // The parts before this character would be assigned already
  for (const [name, old] of [["NAME", "o".repeat(1450)], ["HEXA", "old"]]) {
    assert.equal(await set(name, old), old);
    await assert.rejects(set(name, `${"n".repeat(name === "NAME" ? 1400 : 30)}漢`), /does not have all characters/);
    assert.equal((await evaluate(name)).result, old, name);
  }
  await client.request("disconnect");

  const fixed = await long_variable("HUGE", { FAKE_LATIN1: "1" });
  const old = fixed.variable.value;
  await assert.rejects(setter(fixed.globals)("NAME", `${"n".repeat(4000)}漢${"n".repeat(500)}`), /does not have all characters/);
  assert.equal((await evaluate("NAME")).result, old);
  await assert.rejects(evaluate(`%SUBSTR(NAME 1 5000) = '${"n".repeat(4000)}漢'`, "repl"), /does not have all characters/);
  assert.equal((await evaluate("NAME")).result, old);
  // What the job has is still possible
  const text = `${"ü".repeat(4000)}ß`;
  assert.equal(await setter(fixed.globals)("NAME", text), text);
  await client.request("disconnect");
});

test("a varying text without a CCSID", async () => {
  await globals_with({ FAKE_TEXTS: "1", FAKE_LATIN1: "1" });
  for (const [name, length] of [["HEXV", "0005"], ["HEXV4", "00000005"]]) {
    const set = (value: string, target = name) => evaluate(`${target} = '${value}'`, "repl").then(({ result }) => result);
    assert.equal(await set("üb''er"), "üb'er");
    assert.ok((await evaluate(`${name} :X 6`)).result.startsWith(length), name);
    assert.equal(await set("ab", `%SUBSTR(${name} 2 3)`), "ab");
    assert.equal((await evaluate(name)).result, "üab r");
    // Not one byte more than there is
    assert.equal(await set("x".repeat(40)), "x".repeat(40));
    await assert.rejects(set("y".repeat(41)), /too long, HEXV4? has 40 bytes/);
    await assert.rejects(set("y", `%SUBSTR(${name} 40 2)`), /is not inside of/);
    await assert.rejects(set("y漢"), /does not have all characters/);
    assert.equal((await evaluate(name)).result, "x".repeat(40));
    assert.equal(await set(""), "");
    assert.match((await evaluate(`${name} :X 4`)).result, /^0000/);
  }
  await client.request("disconnect");
});

test("the end of a varying text, if its length has 4 bytes", async () => {
  const { globals } = await globals_with({ FAKE_TEXTS: "1" });
  await assert.rejects(setter(globals)("VAR4", "x".repeat(21)), /too long, VAR4 has 20 characters/);
  await assert.rejects(evaluate("%SUBSTR(VAR4 20 2) = 'ab'", "repl"), /is not inside of VAR4/);
  assert.equal((await evaluate("VAR4")).result, "text");
  assert.equal(await setter(globals)("VAR4", "x".repeat(20)), "x".repeat(20));
  await client.request("disconnect");
});

test("a decimal in C and in SQL is changed", async () => {
  await launch_c(10, { FAKE_DECIMAL: "1" });
  assert.equal((await evaluate("price")).result, "-0000012.34");
  for (const [value, result] of [["5", "0000005.00"], ["-1234567.8", "-1234567.80"], ["count", "0000002.00"], ["price", "0000002.00"]])
    assert.equal((await evaluate(`price = ${value}`, "repl")).result, result);
  await assert.rejects(evaluate("price = 1.234", "repl"), /only have 2 digits/);
  await assert.rejects(evaluate("price = nix", "repl"), /CPF7E12/);
  assert.equal((await evaluate("price")).result, "0000002.00");
  await client.request("disconnect");

  await launch_sql([{ line: 10 }], { FAKE_DECIMAL: "1" });
  await client.until_stopped("configurationDone");
  const locals = await scope("Locals");
  assert.ok(labels(await children(locals)).includes("PRICE=-0000012.34"));
  assert.equal(await setter(locals)("PRICE", "99.5"), "0000099.50");
  assert.equal(await setter(locals)("PRICE", "NULL"), "NULL");
  assert.equal((await evaluate("price = SQLP_L2.dup", "repl")).result, "0000007.00");
  // NULL has a number in storage, too
  assert.equal((await evaluate("price = INNER1.DUP", "repl")).result, "NULL");
  await client.request("disconnect");
});

test("another session with the same program starts or ends", async () => {
  // IBM i refuses every third call for a moment. Nothing gets lost
  await launch({ env: { FAKE_UNAVAILABLE: "1", FAKE_TEXTS: "1" } });
  assert.deepEqual((await client.set_breakpoints(MEMBER, 5, 7)).breakpoints.map((entry: any) => entry.verified), [true, true]);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 5);
  const globals = await scope("Globals");
  const set = setter(globals);
  assert.ok((await children(globals)).length > 5);
  for (const [name, text] of [["COUNT", "5"], ["HEXA", "x".repeat(40)], ["UTFL", "漢字".repeat(500)], ["NAME", "abc"]])
    assert.equal(await set(name, text), text);
  await client.until_stopped("next");
  assert.equal((await client.top_frame()).line, 7);
  await client.request("disconnect");

  // The list of threads, and the call stack of another one
  await launch({ env: { FAKE_UNAVAILABLE: "1", FAKE_THREADS: "1" } }, { multiThreaded: true });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  for (let i = 0; i < 4; i++) {
    assert.equal((await client.request("threads")).threads.length, 2);
    for (const threadId of [1, 2])
      assert.ok((await client.request("stackTrace", { threadId })).stackFrames.length > 1);
  }
  await client.request("disconnect");

  // It doesn't wait forever
  await launch({ env: { FAKE_UNAVAILABLE: "ALWAYS" } });
  const [{ verified, message }] = (await client.set_breakpoints(MEMBER, 5)).breakpoints;
  assert.deepEqual([verified, /CPF8E2F/.test(message)], [false, true]);
  await client.request("disconnect");
});

test("breakpoints of two sessions in the same source from IBM i", async () => {
  await launch();
  const other = source_reference(["TESTLIB", "ORDERS", "*PGM", "ORDERS", "*TEXT", "SOURCE FILE"], 5);
  const set = (sourceReference: number, ...lines: number[]) =>
    client.request("setBreakpoints", { source: { sourceReference }, breakpoints: lines.map(line => ({ line })) }).then(({ breakpoints }) => breakpoints.map((entry: any) => entry.verified));
  assert.deepEqual([await set(TEXT, 7, 10), await set(other, 9, 10)], [[true, true], [true, true]]);
  const line = async (command: string) => { await client.until_stopped(command); return (await client.top_frame()).line; };
  // Those of the other session don't replace the own ones
  assert.equal(await line("configurationDone"), 7);
  assert.equal(await line("continue"), 9);
  // Removed in one of them only
  await set(other);
  assert.equal(await line("continue"), 10);
  assert.equal((await client.request("source", { sourceReference: other })).content, (await client.request("source", { sourceReference: TEXT })).content);
  await client.request("disconnect");
});

test("a CLOB ends after its number of bytes", async () => {
  await globals_with({ FAKE_TEXTS: "1" });
  for (const context of ["watch", "repl", "clipboard"])
    assert.equal((await evaluate("DOC_DATA", context)).result, "Grüße", context);
  // More than can be read at once
  assert.equal((await evaluate("DOC_LEN = 65540", "repl")).result, "65540");
  assert.equal((await evaluate("DOC_DATA", "repl")).result.trimEnd(), "Grüßezzzz");
  assert.match((await evaluate("DOC_DATA")).result, /^Grüßezzzz.*cut off/s);
  await evaluate("DOC_LEN = 0", "repl");
  assert.equal((await evaluate("DOC_DATA", "repl")).result, "");
  // Two bytes for each character: 65535 is inside of one, and the old data starts with a half one
  for (const context of ["repl", "clipboard"])
    assert.ok((await evaluate("KANJI_DATA", context)).result === "日本".repeat(16385), context);
  await client.request("disconnect");
});

test("the host program sends what the extension 0.4.0 needs to assign a text", async () => {
  const host = new HostClient(new Client({ env: { FAKE_UTF8: "1" } }).open(), () => undefined, () => undefined);
  await host.request("ATTACH", ["123456/ME/LOOP", "0", "0", "TESTLIB/ORDERS", ""]);
  for (let i = 0; ; i++) {
    try {
      const { data } = await host.request("BREAK", ["*TEXT", 7]).then(() => host.request("EVAL", ["UTF"]));
      assert.deepEqual(data, [["UTF", "Grüße", "", "1208", "20"]]);
      break;
    } catch (error) {
      // Not attached or not stopped yet
      if (error instanceof assert.AssertionError || i > 300)
        throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  assert.deepEqual((await host.request("EVAL", ["UTFV"])).data, [["UTFV", "ü", "", "1208", "0"]]);
  assert.deepEqual((await host.request("EVAL", ["COUNT"])).data[0].length, 2);
  assert.deepEqual((await host.request("CHECK", ["über"])).fields, ["5"]);
  await host.request("QUIT", ["0"]);
  host.close();
});

test("breakOnChange without a procedure is only for the main procedure", async () => {
  // EXTRA only is in ADD, and the program stops there
  await launch({}, { breakOnChange: ["EXTRA"] });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).line, 13);
  await client.request("continue");
  await client.event("terminated");
  assert.equal(client.messages.filter(message => message.event === "stopped").length, 1);
  assert.equal(outputs(/^EXTRA is not watched yet/).length, 1);

  // A global variable is watched from any place, also if the main procedure is not known
  for (const env of [{}, { FAKE_MAIN: "RUN" }]) {
    await launch({ env }, { breakOnChange: [{ variable: "COUNT", condition: "COUNT = 2" }] });
    await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 5, logMessage: "start" }] });
    await client.until_stopped("configurationDone");
    assert.equal(await count_is(), "2");
    await client.request("disconnect");
  }
});

test("a watch of the debug configuration is set again if the variable has another place", async () => {
  client = new Client({ env: { FAKE_STORAGE: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "EXTRA", procedure: "ADD", hitCondition: ">= 2" }] });
  await client.event("initialized");
  assert.equal((await client.until_stopped("configurationDone")).body.description, "EXTRA has changed");
  // Every call is noticed: nothing else has stopped the program, and there are two loops for two stops
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 5, logMessage: "loop" }] });
  for (let i = 1; i <= 2; i++) {
    assert.equal((await client.until_stopped("continue")).body.description, "EXTRA has changed");
    assert.equal(outputs(/^loop/).length, i);
  }
  await client.request("disconnect");
});

for (const [name, env] of [["runs", {}], ["is busy", { FAKE_BUSY: "1" }]] as const) test(`breakpoints are changed while the program ${name}`, async () => {
  await attach_loop(env);
  const set = (...lines: number[]) => client.request("setBreakpoints", { source: { path: MEMBER },
    breakpoints: [{ line: 7, logMessage: "pass" }, { line: 5, hitCondition: ">= 100000" }, { line: 13, condition: "COUNT = 99" }, ...lines.map(line => ({ line, condition: "COUNT = 98" }))] });
  await set();
  await client.request("configurationDone");
  for (let i = 0; i < 60; i++)
    await set(...i % 2 ? [8] : []);
  await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [] });
  assert.ok(outputs(/^pass/).length > 0);
  assert.deepEqual(client.messages.filter(message => message.event === "stopped"), []);
  // It still runs and can be stopped
  await client.set_breakpoints(MEMBER, 8);
  await client.event("stopped");
  await client.request("disconnect");
});

test("C: conditions that are no simple comparison", async () => {
  const both = async (condition: string) => {
    await launch({ env: { FAKE_C: "1" } });
    // Two at the first statement of the function: the extension has to check them
    const { breakpoints } = await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 15, condition }] });
    assert.equal(breakpoints[0].verified, true, condition);
    await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "ADD", condition: "count == 99" }] });
    await client.request("configurationDone");
    const { event } = await client.wait(message => message.event === "stopped" || message.event === "terminated");
    assert.deepEqual(outputs(/could not be checked/), []);
    await client.request("disconnect");
    return event;
  };
  assert.equal(await both("p->count == 5"), "terminated");
  assert.equal(await both("p->count == 1"), "stopped");
  assert.equal(await both("count & 1"), "stopped");
  assert.equal(await both("count & 1 && count == 7"), "terminated");
  // The debugger shows SPP:*NULL and A
  assert.equal(await both("nothing == 0"), "stopped");
  assert.equal(await both("nothing != 0"), "terminated");
  assert.equal(await both("letter = 193 AND count = 1"), "stopped");
});

test("a comparison in the Watch view is no assignment", async () => {
  await launch_c(10);
  const count = (await evaluate("count")).result;
  for (const [expression, result] of [["nothing == 0", "1"], ["nothing != 0", "0"], ["count >= 1", "1"], ["count == 99", "0"]])
    assert.equal((await evaluate(expression)).result, result, expression);
  assert.equal((await evaluate("nothing == 0", "repl")).result, "1");
  // These would change it at every stop
  for (const expression of ["count = 5", "count++", "--count", "count += 1", "count <<= 1"])
    await assert.rejects(evaluate(expression), /Use the Debug Console to change a variable/, expression);
  assert.equal((await evaluate("count")).result, count);
  await client.request("disconnect");
});

test("RPG: only an assignment in the Watch view tells to use the Debug Console", async () => {
  await globals_with({});
  await assert.rejects(evaluate("COUNT = 5"), /Use the Debug Console/);
  await assert.rejects(evaluate("NAME = '>='"), /Use the Debug Console/);
  await assert.rejects(evaluate("COUNT >= 5"), /CPF7E/);
  await client.request("disconnect");
});

test("C: the text of an array of characters in the condition of a watch", async () => {
  for (const [condition, stops] of [["name = 'A' AND count > 0", true], ["name = 'B'", false], ["name > 'Z'", false], ["name < 'Z'", true], ["nothing = 0", true], ["nothing <> 0", false]] as const) {
    await launch({ env: { FAKE_C: "1" } }, { breakOnChange: [{ variable: "count", condition }] });
    await client.request("configurationDone");
    const { event } = await client.wait(message => message.event === "stopped" || message.event === "terminated");
    assert.equal(event, stops ? "stopped" : "terminated", condition);
    assert.deepEqual(outputs(/could not be checked|not watched/), []);
    await client.request("disconnect");
  }
});

test("the wrong condition of a watch of the debug configuration doesn't keep the watch of the Variables view", async () => {
  await launch({}, { breakOnChange: [{ variable: "COUNT", condition: "COUNT >" }] });
  await client.set_breakpoints(MEMBER, 6);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  assert.equal((await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] })).breakpoints[0].verified, true);
  assert.deepEqual(await client.request("setDataBreakpoints", { breakpoints: [] }), { breakpoints: [] });
  assert.equal(outputs(/^COUNT is not watched any more\. The condition needs/).length, 1);
  await client.set_breakpoints(MEMBER);
  await client.request("continue");
  await client.event("terminated");
  assert.equal(client.messages.filter(({ event }) => event === "stopped").length, 1);
});

test("a job with double-byte characters", async () => {
  await globals_with({ FAKE_TEXTS: "1", FAKE_JAPANESE: "1", FAKE_LONG: "VARYING" });
  // The text behind the pointer is cut inside of these characters. The answers after it must stay readable
  assert.match((await evaluate("P")).result, /"漢/);
  assert.equal((await evaluate("VAR")).result, "some text");
  const set = (target: string, value: string) => evaluate(`${target} = '${value}'`, "repl").then(({ result }) => result);
  assert.equal(await set("VAR", "漢字"), "漢字");
  // 6 bytes for the shift sequences, and 2 for each character
  assert.equal(await set("VAR", "漢字漢字漢字漢"), "漢字漢字漢字漢");
  await assert.rejects(set("VAR", "漢字漢字漢字漢字"), /too long, VAR has 20 bytes/);
  assert.equal(await set("VAR", "0123456789012"), "0123456789012");
  await assert.rejects(set("%SUBSTR(VAR 3 7)", "漢"), /too long, %SUBSTR\(VAR 3 7\) has 7 bytes/);
  assert.equal(await set("%SUBSTR(VAR 3 9)", "漢"), "漢");
  assert.equal((await evaluate("VAR")).result, "01漢 12");
  const text = "漢字".repeat(700);
  assert.equal(await set("NAME", text), text);
  await client.request("disconnect");
});

test("the bytes of a text in the CCSID of the job", async () => {
  const { host } = await loop({});
  assert.deepEqual((await host.request("CHECK", ["ü 1"])).fields, ["4"]);
  assert.deepEqual((await host.request("CHECK", ["ü 1", 1])).fields, ["4", "C3BC2031"]);
});

test("a watch of the debug configuration keeps its condition if the variable is also watched in the Variables view for some time", async () => {
  client = new Client();
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "COUNT", condition: "COUNT = 2" }] });
  await client.event("initialized");
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  while ((await client.until_stopped("continue")).body.reason !== "data breakpoint")
    ;
  assert.equal(await count_is(), "2");
  await client.set_breakpoints(MEMBER);
  const next = async () => { await client.until_stopped("continue"); return count_is(); };
  const dataId = await watch("Globals", "COUNT");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  assert.deepEqual([await next(), await next()], ["1", "2"]);
  await client.request("setDataBreakpoints", { breakpoints: [] });
  assert.deepEqual([await next(), await next()], ["2", "2"]);
  // The same after a condition that can't be used
  const { breakpoints: [wrong] } = await client.request("setDataBreakpoints", { breakpoints: [{ dataId, condition: "COUNT" }] });
  assert.equal(wrong.verified, false);
  assert.deepEqual([await next(), await next()], ["2", "2"]);
  await client.request("disconnect");
});

test("a hit count that is added to a watch starts at zero", async () => {
  await attach_loop();
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  await client.set_breakpoints(MEMBER);
  const dataId = await watch("Globals", "COUNT");
  const set = (options: object) => client.request("setDataBreakpoints", { breakpoints: [{ dataId, ...options }] });
  await set({});
  for (let i = 0; i < 3; i++)
    await client.until_stopped("continue");
  await set({ hitCondition: "2" });
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.deepEqual(client.saved_watches, [{ variable: "COUNT", procedure: "ORDERS", hitCondition: "2" }]);
  await client.request("disconnect");
});

test("a breakpoint in a file that only has another extension", async () => {
  await launch();
  const { breakpoints: [wrong] } = await client.set_breakpoints("/home/dev/orders/includes/consts.rpgle", 1);
  assert.equal(wrong.verified, false);
  assert.match(wrong.message, /not part of the debugged programs/);
  assert.deepEqual((await client.set_breakpoints("/home/dev/orders/includes/consts.rpgleinc", 1)).breakpoints[0].verified, true);
  await client.request("disconnect");
});

test("the files of a view are read again after an error", async () => {
  await launch({ env: { FAKE_FILES_ERROR: "1" } });
  await client.set_breakpoints(COPYBOOK, 1);
  assert.equal((await client.set_breakpoints(COPYBOOK, 1)).breakpoints[0].verified, true);
  await client.request("disconnect");
});

test("SQL: the variables are read again after an error", async () => {
  await launch({ env: { FAKE_C: "1", FAKE_SQL: "1", FAKE_TEXT_ERROR: "1" } });
  const view = reference("*TEXT", "SQL Object Processor Root View");
  const at = async (condition: string) => (await client.request("setBreakpoints", { source: { sourceReference: view }, breakpoints: [{ line: 10, condition }] })).breakpoints[0];
  await at("nix = 5");
  assert.match((await at("nix = 5")).message, /nix is no variable/);
  assert.equal((await at("count = 2")).verified, true);
  await client.request("disconnect");
});

for (const api of ["QteRegisterDebugView", "QteRetrieveStatementView"]) test(`the program stops inside of ${api}`, async () => {
  // At the stop, the views of TAXES are added, so the list of views moves while the API runs
  await attach_loop({ FAKE_TAXES: "BOTH", FAKE_STOP_IN: api });
  await client.set_breakpoints(MEMBER, 13);
  const from = client.messages.length;
  const answer = client.request("setFunctionBreakpoints", { breakpoints: [{ name: "ORDERS" }] });
  await client.wait(message => message.event === "stopped", from);
  await client.request("continue");
  assert.equal((await answer).breakpoints[0].verified, true);
  await client.wait(message => message.event === "stopped" && client.messages.filter(({ event }) => event === "stopped").length === 2);
  assert.ok((await stack()).length > 0);
  await client.request("disconnect");
});

test("a stop in the middle of a command doesn't count for its time limit", async () => {
  let receive: (chunk: Buffer) => void = () => undefined;
  const host = new HostClient({ write: () => undefined, on_data: callback => { receive = callback; }, on_error_data: () => undefined, on_close: () => undefined, close: () => undefined },
    () => undefined, () => undefined);
  const say = (line: string) => receive(Buffer.from(`${line}\n`));
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const outcome = (answer: Promise<{ fields: string[] }>) => answer.then(({ fields }) => fields.join(), (error: Error) => error.message);

  const [first, lost] = [1, 2].map(() => outcome(host.request("ENTRY", ["ADD"], 80)));
  say("E\tSTOP\t0100000000");
  // A command at the stop is answered at once, so it still has a time limit
  assert.match(await outcome(host.request("STACK", [], 80)), /did not answer to STACK/);
  await pause(120);
  const go = host.request("GO");
  say("R\t4\tOK");
  await go;
  say("R\t1\tOK\t3");
  assert.equal(await first, "3");
  // When the program runs again, the limit starts again
  assert.match(await lost, /did not answer to ENTRY/);

  // The job can also end at the stop. Then the answer never comes
  const last = outcome(host.request("BOUND", [], 80));
  say("E\tSTOP\t0100000000");
  await pause(120);
  say("E\tENDED");
  assert.match(await Promise.race([last, pause(2000).then(() => "nothing")]), /did not answer to BOUND/);
});

/** The procedure ADD is in a copybook, and the main source view has a wrong position for it */
for (const [name, env] of [["RPG", {}], ["C", { FAKE_C: "1" }]] as const) test(`${name}: a stop in a copybook is shown in the copybook`, async () => {
  await launch({ env: { FAKE_HEADER: "1", ...env } });
  await client.set_breakpoints(MEMBER, 7);
  const { breakpoints: [breakpoint] } = await client.set_breakpoints(COPYBOOK, 5);
  assert.deepEqual([breakpoint.verified, breakpoint.line], [true, 5]);
  await client.until_stopped("configurationDone");
  const { source, line } = await client.top_frame();
  assert.deepEqual([source.path, line], [MEMBER, 7]);
  await client.until_stopped("continue");
  const { stackFrames: [top, caller] } = await client.request("stackTrace", { threadId: 1 });
  assert.deepEqual([top.source.path, top.line, caller.source.path, caller.line], [COPYBOOK, 5, MEMBER, 7]);
  assert.equal((await evaluate("extra", top.id)).result, "1");
  await client.until_stopped("next");
  assert.deepEqual([(await client.top_frame()).source.path, (await client.top_frame()).line], [COPYBOOK, 6]);
  await client.request("disconnect");
});

for (const [name, env] of [["RPG", {}], ["C", { FAKE_C: "1" }]] as const) test(`${name}: variables in a header without its own view`, async () => {
  await launch({ env: { FAKE_HEADER: "LISTING", ...env } });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).source.path, MEMBER);
  await client.until_stopped("stepIn");
  // The listing has the line of the #include
  const top = await client.top_frame();
  assert.deepEqual([top.source.origin, top.line], ["LISTING VIEW", 2]);
  assert.equal((await evaluate("extra", top.id)).result, "1");
  const { scopes } = await client.request("scopes", { frameId: top.id });
  const variable = (await children(scopes[0].variablesReference)).find(entry => /^extra$/i.test(entry.name));
  const { dataId } = await client.request("dataBreakpointInfo", { name: variable!.name, variablesReference: scopes[0].variablesReference });
  assert.equal((await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] })).breakpoints[0].verified, true);
  await client.request("disconnect");
});

for (const kind of ["1", "LISTING"]) test(`the main source view is chosen, but it doesn't have the copybook: ${kind}`, async () => {
  await launch({ env: { FAKE_HEADER: kind } }, { debugView: "root source" });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).source.path, MEMBER);
  await client.until_stopped("stepIn");
  const { source, line } = await client.top_frame();
  assert.deepEqual([source.origin, line], kind === "1" ? ["Include view", 15] : ["LISTING VIEW", 2]);
  await client.request("disconnect");
});

const WRONG_LINE = /The shown line of the procedure ADD is wrong/;
const messages_like = (text: RegExp) => client.messages.filter(message => text.test(message.body?.output)).length;
const set_function = async (name: string) => (await client.request("setFunctionBreakpoints", { breakpoints: [{ name }] })).breakpoints[0];

for (const [name, env] of [["RPG", {}], ["C", { FAKE_C: "1" }]] as const) test(`${name}: a function breakpoint in a copybook`, async () => {
  await launch({ env: { FAKE_HEADER: "1", ...env } });
  assert.equal((await set_function("add")).verified, true);
  await client.set_breakpoints(COPYBOOK, 3);        // so that its local file is known
  await client.until_stopped("configurationDone");
  const { name: procedure, source, line } = await client.top_frame();
  assert.deepEqual([procedure, source.path, line], ["ADD (TESTLIB/ORDERS)", COPYBOOK, 5]);
  assert.equal(messages_like(WRONG_LINE), 0);
  await client.request("disconnect");
});

for (const [name, env, option] of [["RPG", {}, /DBGVIEW\(\*COPY\)/], ["C", { FAKE_C: "1" }, /OPTION\(\*SHOWUSR\)/]] as const) test(`${name}: a function breakpoint in a copybook without a view`, async () => {
  await launch({ env: { FAKE_HEADER: "SOURCE", ...env } });
  assert.equal((await set_function("add")).verified, true);
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):1");
  assert.equal(messages_like(WRONG_LINE), 1);
  assert.equal(messages_like(option), 1);
  // Only once
  await client.until_stopped("next");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):1");
  assert.equal(messages_like(WRONG_LINE), 1);
  await client.request("disconnect");
});

test("a function breakpoint with a condition and a hit count in a copybook without a view", async () => {
  await launch({ env: { FAKE_HEADER: "SOURCE" } });
  const { breakpoints: [{ verified }] } = await client.request("setFunctionBreakpoints", { breakpoints: [{ name: "ADD", condition: "COUNT = 1", hitCondition: "1" }] });
  assert.equal(verified, true);
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):1");
  await client.request("setFunctionBreakpoints", { breakpoints: [] });
  await client.request("continue");
  await client.event("terminated");
});

test("SQL: a line with statements of several procedures is no wrong line", async () => {
  await launch({ env: { FAKE_HEADER: "LISTING", FAKE_C: "1", FAKE_SQL: "1" } });
  assert.equal((await set_function("add")).verified, true);
  await client.until_stopped("configurationDone");
  const { name, source, line } = await client.top_frame();
  assert.deepEqual([name, source.origin, line], ["ADD (TESTLIB/ORDERS)", "SQL Object Processor Root View", 1]);
  assert.equal(messages_like(WRONG_LINE), 0);
  await client.request("disconnect");
});

test("no message about the line if it belongs to the procedure", async () => {
  await launch({ env: { FAKE_HEADER: "SOURCE" } });
  await set_function("orders");
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "TESTLIB/ORDERS:1");
  await client.until_stopped("next");
  assert.equal(messages_like(WRONG_LINE), 0);
  await client.request("disconnect");
});

for (const [name, env] of [["RPG", {}], ["C", { FAKE_C: "1" }]] as const) test(`${name}: variables of a caller in the same line`, async () => {
  await launch({ env: { FAKE_HEADER: "SOURCE", ...env } });
  await set_function("add");
  await client.until_stopped("configurationDone");
  const { stackFrames: [top, caller] } = await client.request("stackTrace", { threadId: 1 });
  assert.equal(top.line, caller.line);
  assert.equal((await evaluate("extra", "watch", top.id)).result, "1");
  // It only exists in ADD
  assert.equal((await client.raw("evaluate", { expression: "extra", context: "watch", frameId: caller.id })).success, false);
  assert.equal((await evaluate("count", "watch", caller.id)).result, "1");
  await client.request("disconnect");
});

test("breakOnChange in a procedure of a copybook without a view", async () => {
  await launch({ env: { FAKE_HEADER: "SOURCE" } }, { breakOnChange: [{ variable: "EXTRA", procedure: "ADD" }] });
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "data breakpoint");
  assert.match((await stack())[0], /^ADD/);
  await client.request("disconnect");
});

for (const condition of ["", "COUNT > 0"]) test(`C: a breakpoint above the first statement of a function stops in it${condition && ", with a condition"}`, async () => {
  await launch({ env: { FAKE_HEADER: "1", FAKE_C: "1" } });
  const { breakpoints: [breakpoint] } = await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 3, condition }] });
  assert.deepEqual([breakpoint.verified, breakpoint.line], [true, 4]);
  if (!condition) {
    await client.until_stopped("configurationDone");
    const { source, line } = await client.top_frame();
    assert.deepEqual([source.path, line], [MEMBER, 4]);
  }
  await client.request("disconnect");
});

test("a copybook that is a member, given as a path", async () => {
  await launch({ env: { FAKE_HEADER: "1", FAKE_QSYS: "/QSYS.LIB/TESTLIB.LIB/H.FILE/CONSTS.MBR" } });
  const copybook = "member:/TESTLIB/H/CONSTS.RPGLEINC";
  const { breakpoints: [breakpoint] } = await client.set_breakpoints(copybook, 5);
  assert.deepEqual([breakpoint.verified, breakpoint.line], [true, 5]);
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).source.path, copybook);
  await client.request("disconnect");
});

test("service entry point in a copybook", async () => {
  await wait_for_call({ procedure: "add" }, {}, { FAKE_HEADER: "1" });
  assert.ok(client.cl.includes("SBREAK 15 USER ME"));
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):15");
  await client.request("disconnect");
});

test("service entry point in a copybook without a view, with a condition that a later call meets", async () => {
  for (const env of [{}, { FAKE_UNLISTED: "1" }]) {
  await wait_for_call({ procedure: "add", condition: "COUNT = 1" }, {}, { FAKE_HEADER: "SOURCE", ...env });
  // Line 7 of the statement view: that is no line for the user
  assert.ok(client.cl.includes("SBREAK 7 USER ME"));
  assert.equal(messages_like(/calls TESTLIB\/ORDERS \(ADD\)/), 1);
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "ADD (TESTLIB/ORDERS):1");
  assert.equal((await evaluate("count")).result, "1");
  assert.equal((await client.request("threads")).threads[0].name, "123456/ME/CALL1");
  await client.request("disconnect");
  }
});

test("breakpoints are not set in the temporary source of the SQL precompiler", async () => {
  await launch({ env: { FAKE_QSYS: "/QSYS.LIB/QTEMP.LIB/QSQLTEMP.FILE/OTHER.MBR" } });
  const { breakpoints: [breakpoint] } = await client.set_breakpoints("/work/other.sqlcblle", 2);
  assert.equal(breakpoint.verified, false);
  await client.request("disconnect");
});

test("the fields of a data structure without a name", async () => {
  await launch({ env: { FAKE_NO_NAME: "1" } });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  assert.ok((await client.request("scopes", { frameId: 1 })).scopes.every(({ name }: any) => name !== "Locals"));
  const variablesReference = await scope("Globals");
  assert.deepEqual((await children(variablesReference)).map(({ name }) => name), ["COUNT", "DS", "LINES", "NAME", "TAB"]);
  assert.equal((await client.request("setVariable", { variablesReference, name: "COUNT", value: "8" })).value, "8");
  await client.request("disconnect");
});

test("only the temporary source of the SQL precompiler: a stop is shown in the listing", async () => {
  await launch({ env: { FAKE_PRECOMPILED: "1" } });
  const { breakpoints: [breakpoint] } = await client.set_breakpoints(MEMBER, 7);
  assert.equal(breakpoint.verified, false);
  assert.match(breakpoint.message, /only of a temporary one of the SQL precompiler/);
  assert.match((await client.set_breakpoints("/work/customer.rpgle", 7)).breakpoints[0].message, /not part of the debugged programs/);
  await set_function("orders");
  await client.until_stopped("configurationDone");
  const { source, line } = await client.top_frame();
  assert.deepEqual([source.origin, line], ["LISTING VIEW", 7]);
  assert.match((await client.request("source", { source })).content, /count = 1;/);
  const { views } = await client.request("debugViews");
  assert.deepEqual(views.map(({ description }: any) => description), ["LISTING VIEW"]);
  // The breakpoint in the listing, and a step
  await client.request("setBreakpoints", { source, breakpoints: [{ line: 10 }] });
  await client.until_stopped("continue");
  assert.equal((await client.top_frame()).line, 10);
  await client.until_stopped("next");
  assert.equal((await client.top_frame()).source.origin, "LISTING VIEW");
  assert.equal((await evaluate("count")).result, "2");
  await client.request("disconnect");
});

test("only the temporary source of the SQL precompiler: a copybook has its own file", async () => {
  await launch({ env: { FAKE_PRECOMPILED: "1", FAKE_HEADER: "1" } });
  assert.equal((await client.set_breakpoints(COPYBOOK, 5)).breakpoints[0].verified, true);
  await client.until_stopped("configurationDone");
  const { stackFrames: [top, caller] } = await client.request("stackTrace", { threadId: 1 });
  assert.deepEqual([top.source.path, top.line, caller.source.origin], [COPYBOOK, 5, "LISTING VIEW"]);
  await client.request("disconnect");
});

test("only the temporary source of the SQL precompiler, and no listing", async () => {
  await launch({ env: { FAKE_PRECOMPILED: "1", FAKE_HEADER: "SOURCE" } });
  await set_function("orders");
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).source.origin, "Root source view");
  await client.request("disconnect");
});

const list_notices = () => client.messages.filter(({ body }) => /its listing is shown/.test(body?.output)).map(({ body }) => body.output);

test("the job of the session, for the command that answers its message", async () => {
  await launch();
  assert.deepEqual(await client.request("job"), { job: "123456/ME/ORDERS" });
  await client.request("disconnect");
});

test("the source is gone: the listing is shown, and told once", async () => {
  client = new Client({ env: { FAKE_NO_SOURCE: "ORDERS" } });
  await client.request("initialize", { supportsInvalidatedEvent: true });
  await client.request("launch", { program: "TESTLIB/ORDERS" });
  await client.event("initialized");
  await set_function("orders");
  await client.until_stopped("configurationDone");
  const { source, line } = await client.top_frame();
  assert.deepEqual([source.origin, source.sourceReference, line], ["LISTING VIEW", LISTING, 7]);
  assert.match((await client.request("source", { source })).content, /count = 1;/);
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE", "2 LISTING VIEW *"]);
  await client.request("setBreakpoints", { source, breakpoints: [{ line: 10 }] });
  await client.until_stopped("continue");
  assert.deepEqual([(await client.top_frame()).source.origin, (await client.top_frame()).line], ["LISTING VIEW", 10]);
  assert.match(list_notices().join(), /^The source of module ORDERS can't be read, so its listing is shown\. CPF9598: .*\n$/);
  // The text was read once only
  assert.equal(client.commands.filter(command => command === "SOURCE\t1").length, 1);

  // The user can still choose the source, and gets the error
  const events = client.messages.filter(({ event }) => event === "invalidated").length;
  await client.request("selectDebugView", { view: 1 });
  const { source: chosen } = await client.top_frame();
  assert.equal(chosen.origin, "SOURCE FILE");
  assert.match((await client.raw("source", { source: chosen })).message, /CPF9598/);
  assert.equal(client.messages.filter(({ event }) => event === "invalidated").length, events + 1);
  await client.request("disconnect");
});

test("the source is gone: further down in the call stack, it is noticed when it is opened", async () => {
  client = new Client({ env: { FAKE_TAXES: "1", FAKE_NO_SOURCE: "ORDERS", FAKE_NO_MEMBER: "1" } });
  await client.request("initialize", { supportsInvalidatedEvent: true });
  await client.request("launch", { program: "TESTLIB/ORDERS", servicePrograms: ["TESTLIB/TAXES"] });
  await client.event("initialized");
  await set_function("add");
  await client.until_stopped("configurationDone");
  const sources = async () => (await client.request("stackTrace", { threadId: 1 })).stackFrames.slice(0, 2).map(({ source, line }: any) => [source.origin, line]);
  assert.deepEqual(await sources(), [["SOURCE FILE", 15], ["SOURCE FILE", 9]]);
  // No other text than that of the first entry was read, and that one only once
  const [top, caller] = (await client.request("stackTrace", { threadId: 1 })).stackFrames;
  await client.request("source", { source: top.source });
  assert.equal(client.commands.filter(command => command.startsWith("SOURCE")).length, 1);
  assert.match((await client.raw("source", { source: caller.source })).message, /CPF9565/);
  assert.deepEqual((await client.event("invalidated")).body, { areas: ["stacks"] });
  assert.deepEqual(await sources(), [["SOURCE FILE", 15], ["LISTING VIEW", 10]]);
  assert.equal(list_notices().length, 1);
  await client.request("disconnect");
});

test("the source is gone: a local file is still used", async () => {
  await launch({ env: { FAKE_NO_SOURCE: "ORDERS" }, files: ["/work/qrpglesrc/orders.rpgle"] });
  await set_function("orders");
  await client.until_stopped("configurationDone");
  const { source, line } = await client.top_frame();
  assert.deepEqual([source.path, line], ["/work/qrpglesrc/orders.rpgle", 4]);
  assert.deepEqual(list_notices(), []);
  await client.request("disconnect");
});

test("the source is gone: a step still runs a whole SQL statement", async () => {
  assert.deepEqual(await step_in_rpg({ FAKE_EMBEDDED: "1", FAKE_NO_SOURCE: "ORDERS" }), { steps: ["STEP\tOVER", "STEP\tOVER\tLINE"], lines: [7, 8, 11], sources: 2 });
});

const gap_notices = () => client.messages.filter(({ body }) => /lines of the source/.test(body?.output)).map(({ body }) => body.output);

test("a part of the source is gone: the rest is shown, with the same line numbers", async () => {
  client = new Client({ env: { FAKE_GAP: "4-5" } });
  await client.request("initialize", { supportsInvalidatedEvent: true });
  await client.request("launch", { program: "TESTLIB/ORDERS" });
  await client.event("initialized");
  await set_function("orders");
  await client.until_stopped("configurationDone");
  const { source, line } = await client.top_frame();
  assert.deepEqual([source.origin, line], ["SOURCE FILE", 6]);
  const lines = (await client.request("source", { source })).content.split("\n");
  assert.match(lines[3], /^\(This part of the source can't be read: .*consts/);
  assert.equal(lines[4], "");
  assert.match(lines[5], /count = 1;/);
  assert.equal(gap_notices().length, 1);
  assert.match(gap_notices()[0], /^2 lines of the source of module ORDERS can't be read: .*consts.* For positions in them, the listing is shown\.\n$/);
  assert.deepEqual(list_notices(), []);
  await client.request("disconnect");
});

test("a part of the source is gone: the listing is only shown for positions in it", async () => {
  client = new Client({ env: { FAKE_GAP: "1-7" } });
  await client.request("initialize", { supportsInvalidatedEvent: true });
  await client.request("launch", { program: "TESTLIB/ORDERS" });
  await client.event("initialized");
  await set_function("orders");
  await client.until_stopped("configurationDone");
  const position = async () => { const { source, line } = await client.top_frame(); return [source.origin, line]; };
  assert.deepEqual(await position(), ["LISTING VIEW", 7]);
  const positions = [];
  for (let i = 0; i < 3; i++) {
    await client.until_stopped("next");
    positions.push(await position());
  }
  assert.deepEqual(positions, [["LISTING VIEW", 8], ["SOURCE FILE", 9], ["SOURCE FILE", 10]]);
  assert.equal(gap_notices().length, 1);
  await client.request("disconnect");
});

test("a part of the source is gone: an entry further down in the call stack", async () => {
  client = new Client({ env: { FAKE_TAXES: "1", FAKE_GAP: "8-10" } });
  await client.request("initialize", { supportsInvalidatedEvent: true });
  await client.request("launch", { program: "TESTLIB/ORDERS", servicePrograms: ["TESTLIB/TAXES"] });
  await client.event("initialized");
  await set_function("add");
  await client.until_stopped("configurationDone");
  const frames = async () => (await client.request("stackTrace", { threadId: 1 })).stackFrames.slice(0, 2);
  const [, caller] = await frames();
  assert.deepEqual([caller.source.origin, caller.line], ["SOURCE FILE", 9]);
  assert.match((await client.request("source", { source: caller.source })).content, /This part of the source can't be read/);
  assert.deepEqual((await client.event("invalidated")).body, { areas: ["stacks"] });
  const [, again] = await frames();
  assert.deepEqual([again.source.origin, again.line], ["LISTING VIEW", 10]);
  await client.request("disconnect");
});

test("all files of the source are gone: this is an error as before", async () => {
  client = new Client({ env: { FAKE_GAP: "1-16" } });
  await client.request("initialize", {});
  await client.request("launch", { program: "TESTLIB/ORDERS" });
  await client.event("initialized");
  await set_function("orders");
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).source.origin, "LISTING VIEW");
  assert.match(list_notices().join(), /CPF9598/);
  assert.deepEqual(gap_notices(), []);
  await client.request("disconnect");
});

test("the job waits for the answer to a message: it is told once, and again after an answer", async () => {
  await launch({ job: "123456/ME/LOOP", env: { FAKE_MSGW: "1" } });
  await client.request("configurationDone");
  assert.deepEqual((await client.event("i-debugger.waits")).body, { job: "123456/ME/LOOP" });
  const waits = () => client.messages.filter(({ event }) => event === "i-debugger.waits").length;
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(waits(), 1);
  client.session.message_answered("123456/ME/OTHER");
  client.session.message_answered("123456/me/loop");
  for (const end = Date.now() + 8_000; waits() < 2 && Date.now() < end;)
    await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(waits(), 2);
  assert.match(client.messages.find(({ body }) => /waits for the answer/.test(body?.output))!.body.output, /^Job 123456\/ME\/LOOP waits .*"Answer Message"\.\n$/);
  await client.request("disconnect");
});

test("OPM: source, variables, watches and steps", async () => {
  await launch({ env: { FAKE_OPM: "1" } });
  await client.set_breakpoints(MEMBER, 8);
  await client.until_stopped("configurationDone");
  const { name, source, line } = await client.top_frame();
  assert.deepEqual([name, source.path, line], ["TESTLIB/ORDERS", MEMBER, 8]);
  // The names are from the source: EXTRA is only known in the procedure of the simulated program
  const variablesReference = await scope("Globals");
  const variables = await children(variablesReference);
  // CITY is only in a file that the program uses
  assert.deepEqual(variables.map(({ name }) => name), ["CITY", "COUNT", "NAME", "TAB"]);
  assert.deepEqual(variables.map(({ value }) => value), ["WIEN", "2", "A", "Array(250)"]);
  assert.equal((await children(variables[3].variablesReference, { filter: "indexed", start: 1, count: 2 }))[1].value, "30");
  assert.equal((await client.request("setVariable", { variablesReference, name: "COUNT", value: "8" })).value, "8");
  assert.equal((await evaluate("count")).result, "8");
  const { dataId } = await client.request("dataBreakpointInfo", { name: "COUNT", variablesReference });
  assert.equal((await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] })).breakpoints[0].verified, true);
  assert.deepEqual((await debug_views()), ["1 Source View *", "1 Source View (text from IBM i)", "2 Listing View"]);
  assert.equal((await client.until_stopped("next")).body.reason, "data breakpoint");
  assert.equal((await client.top_frame()).line, 9);
  await client.request("disconnect");
});

test("OPM: the caller, a function breakpoint and a step out", async () => {
  await launch({ env: { FAKE_OPM: "1", FAKE_TAXES: "1" } }, { servicePrograms: ["TESTLIB/TAXES"] });
  assert.equal((await set_function("taxes")).verified, true);
  await client.set_breakpoints("member:/TESTLIB/QRPGLESRC/TAXES.RPG", 13);
  await client.until_stopped("configurationDone");
  // In the simulated program, TAXES starts in line 15. The caller waits in the statement of the call
  const frames = (await client.request("stackTrace", { threadId: 1 })).stackFrames;
  assert.deepEqual(frames.slice(0, 2).map(({ name, line }: any) => `${name}:${line}`), ["TESTLIB/TAXES:13", "TESTLIB/ORDERS:9"]);
  await client.until_stopped("stepOut");
  assert.match((await stack())[0], /^TESTLIB\/ORDERS/);
  await client.request("disconnect");
});

test("OPM: a program that only has a listing", async () => {
  await launch({ env: { FAKE_OPM: "LISTING" } });
  const { breakpoints: [breakpoint] } = await client.set_breakpoints(MEMBER, 7);
  assert.match(breakpoint.message, /only has a listing.*\*SRCDBG/);
  await set_function("orders");
  await client.until_stopped("configurationDone");
  const { source, line } = await client.top_frame();
  assert.deepEqual([source.origin, line], ["Listing View", 7]);
  await client.request("disconnect");
});

test("OPM: a service entry point is refused with a message", async () => {
  client = new Client({ env: { FAKE_OPM: "1" } });
  await client.request("initialize");
  const { success, message } = await client.raw("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: true });
  assert.equal(success, false);
  assert.match(message, /no service entry points for OPM programs/);
  assert.ok(client.cl.some(command => /^STRDBG .*OPMSRC\(\*YES\) UPDPROD\(\*YES\)/.test(command)));
});

test("OPM: a stop in a line without a statement number", async () => {
  await launch({ env: { FAKE_OPM: "1" } });
  await client.set_breakpoints(MEMBER, 10);
  await client.until_stopped("configurationDone");
  assert.equal((await stack())[0], "TESTLIB/ORDERS:10");
  await client.request("disconnect");
});

test("breakOnChange without a procedure: the main procedure of the program, not of an additional one", async () => {
  await launch({ env: { FAKE_OPM: "1", FAKE_TAXES: "1" } }, { servicePrograms: ["TESTLIB/TAXES"], breakOnChange: ["COUNT"] });
  assert.equal(messages_like(/main procedure is not known/), 0);
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "data breakpoint");
  assert.match((await stack())[0], /^TESTLIB\/ORDERS/);
  await client.request("disconnect");
});

test("a function breakpoint at a first statement that is a call", async () => {
  await launch({ env: { FAKE_CALLS: "1" } });
  assert.equal((await set_function("orders")).verified, true);
  await client.until_stopped("configurationDone");
  assert.match((await stack())[0], /^TESTLIB\/ORDERS:6$/);
  await client.request("disconnect");
});

test("a program that only has calls is found by its name", async () => {
  await launch({ env: { FAKE_CALLS: "123456" } }, { breakOnChange: ["COUNT"] });
  assert.ok(client.commands.some(command => /^BREAK\t\d+\t6\b/.test(command)));
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "data breakpoint");
  await client.request("disconnect");
});

test("a step out stops at a call that follows in the caller", async () => {
  await launch({ env: { FAKE_CALLS: "34" } });
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  await client.until_stopped("stepOut");
  assert.equal((await stack())[0], "TESTLIB/ORDERS:8");
  await client.request("disconnect");
});

test("OPM CL: the variables are local, and a watch ends with the program", async () => {
  await launch({ env: { FAKE_OPM: "CL", FAKE_TAXES: "1" } }, { servicePrograms: ["TESTLIB/TAXES"] });
  await set_function("taxes");
  await client.until_stopped("configurationDone");
  const dataId = await watch("Locals", "&EXTRA");
  assert.equal((await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] })).breakpoints[0].verified, true);
  assert.equal((await evaluate("&COUNT", "hover")).result, "1");
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  const from = client.messages.length;
  await client.request("continue");
  await client.event("terminated");
  assert.ok(!client.messages.slice(from).some(message => message.event === "stopped"));
  assert.equal(messages_like(/&EXTRA is not watched any more/), 1);
});

test("a watch also works if the program has its variables at another place in the next call", async () => {
  client = new Client({ env: { FAKE_ACTIVATION: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  await client.set_breakpoints(MEMBER);
  // It has the same number for the extension all the time
  for (let i = 0; i < 6; i++) {
    const { body } = await client.until_stopped("continue");
    assert.equal(body.reason, "data breakpoint");
    assert.equal(body.description, "COUNT has changed");
  }
  await client.request("setDataBreakpoints", { breakpoints: [] });
  assert.ok(client.commands.includes("UNWATCH\t1"));
  await client.request("disconnect");
});

test("a watch of a variable based on a pointer that is not set at the start of the next call", async () => {
  const start = async (env: NodeJS.ProcessEnv) => {
    client = new Client({ env: { FAKE_ACTIVATION: "1", ...env } });
    await client.request("initialize");
    await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
    await client.event("initialized");
    await client.set_breakpoints(MEMBER, 7);
    await client.until_stopped("configurationDone");
    const dataId = await watch("Globals", "COUNT");
    await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  };
  await start({ FAKE_BASED: "3" });
  await client.set_breakpoints(MEMBER);
  for (let i = 0; i < 6; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.equal(outputs(/is not watched in this call/).length, 0);
  await client.request("disconnect");

  // A breakpoint of the user where the watch is set again. Without it, the watch still is
  await start({ FAKE_BASED: "3" });
  await client.set_breakpoints(MEMBER, 6);
  while ((await client.until_stopped("continue")).body.reason !== "breakpoint")
    ;
  await client.set_breakpoints(MEMBER, 6, 7, 13);
  await client.set_breakpoints(MEMBER, 6);
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  await client.request("disconnect");

  // It is never set: one message. The breakpoint stops the program as before
  await start({ FAKE_BASED: "4" });
  for (let i = 0; i < 4; i++)
    await client.until_stopped("continue");
  assert.equal(outputs(/^CPF8E17: COUNT is not watched in this call so far/i).length, 1);
  await client.request("disconnect");
});

test("a watch in a service program also works if it has its variables at another place in the next call", async () => {
  client = new Client({ env: { FAKE_ACTIVATION: "1", FAKE_TAXES: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", servicePrograms: ["TESTLIB/TAXES"] });
  await client.event("initialized");
  await client.set_breakpoints("member:/TESTLIB/QRPGLESRC/TAXES.RPGLE", 13);
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  await client.set_breakpoints("member:/TESTLIB/QRPGLESRC/TAXES.RPGLE");
  const lines: number[] = [];
  for (let i = 0; i < 4; i++) {
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
    lines.push((await client.top_frame()).line);
  }
  assert.deepEqual(lines, [14, 14, 14, 14]);
  await client.request("disconnect");
});

test("a breakpoint with a condition doesn't prevent that a watch is set again in the next call", async () => {
  const TAXES = "member:/TESTLIB/QRPGLESRC/TAXES.RPGLE";
  const start = async (breakpoint: object) => {
    client = new Client({ env: { FAKE_ACTIVATION: "1", FAKE_TAXES: "1" } });
    await client.request("initialize");
    await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", servicePrograms: ["TESTLIB/TAXES"] });
    await client.event("initialized");
    await client.set_breakpoints(TAXES, 13);
    await client.until_stopped("configurationDone");
    const dataId = await watch("Globals", "COUNT");
    await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
    await client.request("setBreakpoints", { source: { path: TAXES }, breakpoints: [{ line: 13, ...breakpoint }] });
  };
  const next = async (count: number) => {
    const reasons: string[] = [];
    while (reasons.length < count)
      reasons.push((await client.until_stopped("continue")).body.reason);
    return reasons;
  };
  const data = "data breakpoint";
  await start({ condition: "COUNT = 77" });
  assert.deepEqual(await next(4), [data, data, data, data]);
  // As soon as the watch is set again, IBM i checks the condition: the extension has read nothing more
  assert.deepEqual(outputs(/condition/), []);
  await client.request("disconnect");
  // It is met in every call, or only every second time
  await start({ condition: "COUNT = 1" });
  assert.deepEqual(await next(5), [data, "breakpoint", data, "breakpoint", data]);
  await client.request("disconnect");
  await start({ condition: "COUNT = 1", hitCondition: "% 2" });
  assert.deepEqual(await next(5), [data, data, "breakpoint", data, data]);
  await client.request("disconnect");
  // Changed while the watch is old
  await start({ condition: "COUNT = 77" });
  await client.set_breakpoints(MEMBER, 6);
  assert.deepEqual(await next(2), [data, "breakpoint"]);
  await client.request("setBreakpoints", { source: { path: TAXES }, breakpoints: [{ line: 13, condition: "COUNT = 78" }] });
  await client.set_breakpoints(MEMBER);
  assert.deepEqual(await next(3), [data, data, data]);
  await client.request("disconnect");
});

test("breakOnChange also works if the program has its variables at another place in the next call", async () => {
  client = new Client({ env: { FAKE_ACTIVATION: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: ["COUNT"] });
  await client.event("initialized");
  await client.until_stopped("configurationDone");
  for (let i = 0; i < 6; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  await client.request("disconnect");
});

/** Commands for breakpoints, those of IBM i's statement view have the view 2 */
const break_commands = () => client.commands.filter(command => /^(BREAK|CLEAR)\t/.test(command));

test("breakOnChange: the hidden breakpoint is at the call of the procedure, not at its first statement", async () => {
  client = new Client({ env: { FAKE_ENTRY: "MAIN", FAKE_ACTIVATION: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: ["COUNT"] });
  await client.event("initialized");
  await client.until_stopped("configurationDone");
  // The second time, the host program gets a hit count that is never met: from then on, it does everything by itself
  assert.deepEqual(break_commands().map(command => command.replace(/^BREAK\t\d+/, "")), ["\t1", "\t1\t\tLT 0\t0"]);
  // Also in the next calls, with the variables at another place
  for (let i = 0; i < 6; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.equal(client.commands.filter(command => command === "SKIP").length, 1);
  await client.request("disconnect");
});

test("breakOnChange: the host program sets the watch of a local variable again in every call", async () => {
  client = new Client({ env: { FAKE_STORAGE: "1", FAKE_FAST: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "EXTRA", procedure: "ADD", hitCondition: "% 100" }] });
  await client.event("initialized");
  const count = (command: string) => client.commands.filter(text => text.startsWith(command)).length;
  for (const command of ["configurationDone", "continue", "continue"])
    assert.equal((await client.until_stopped(command)).body.description, "EXTRA has changed");
  assert.deepEqual([count("WATCH"), count("WKEEP"), count("UNWATCH"), count("SKIP")], [1, 1, 0, 1]);
  assert.match((await stack())[0], /^ADD/);

  // With a breakpoint of the user at the same statement, the program stops there, and the watch still works
  const source = { path: MEMBER };
  await client.request("setBreakpoints", { source, breakpoints: [{ line: 13, hitCondition: "= 3" }] });
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 13);
  await client.request("setBreakpoints", { source, breakpoints: [] });
  const skips = count("SKIP");
  assert.equal((await client.until_stopped("continue")).body.description, "EXTRA has changed");
  assert.equal(count("SKIP"), skips);
  assert.deepEqual([count("WATCH"), count("UNWATCH")], [1, 0]);
  assert.deepEqual(outputs(/not watched/), []);
  await client.request("disconnect");
});

test("breakOnChange: the first value of a local variable in the next call is no change", async () => {
  client = new Client({ env: { FAKE_ENTRY: "7", FAKE_INIT_ONLY: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "EXTRA", procedure: "ADD" }] });
  await client.event("initialized");
  // After the call
  await client.set_breakpoints(MEMBER, 8);
  await client.until_stopped("configurationDone");
  // The variable gets its value at the statement of the hidden breakpoint
  for (let i = 0; i < 4; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.ok(client.commands.some(command => /^WATCH\tEXTRA\t/.test(command)));
  await client.request("disconnect");
});

test("OPM CL: breakOnChange in every call of the program", async () => {
  client = new Client({ env: { FAKE_OPM: "CL", FAKE_TAXES: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", servicePrograms: ["TESTLIB/TAXES"],
    breakOnChange: [{ variable: "&EXTRA", procedure: "TAXES" }] });
  await client.event("initialized");
  await client.until_stopped("configurationDone");
  for (let i = 0; i < 5; i++)
    assert.equal((await client.until_stopped("continue")).body.description, "&EXTRA has changed");
  // The one at the first statement with code is only there until the program comes to it
  const [call, ...others] = break_commands().map(command => command.split("\t").slice(0, 3).join(" "));
  assert.match(call, /^BREAK \d+ 1$/);
  assert.ok(others.length >= 6 && others.every((command, i) => command.startsWith(i % 2 ? "CLEAR" : "BREAK") && command.slice(5) === others[0].slice(5)), others.join());
  assert.ok(others[0] !== call);
  assert.deepEqual(outputs(/not watched/), []);
  await client.request("disconnect");
});

test("C: a watch doesn't slow down a program whose first statement is a loop", async () => {
  client = new Client({ env: { FAKE_C: "1", FAKE_FAST: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "count", hitCondition: "> 100000000" }] });
  await client.event("initialized");
  await client.request("configurationDone");
  await client.wait(() => outputs(/comes to the first statement of its main function very often/).length > 0);
  // C has no statement for the call. The extension only gets the first stop, the host program counts the others
  await client.wait(() => break_commands().length === 4);
  const [first, removed, second, last] = break_commands().map(command => command.split("\t"));
  assert.deepEqual([first[0], removed[0], second[0], last[0]], ["BREAK", "CLEAR", "BREAK", "CLEAR"]);
  assert.ok(second.includes("EQ 2000"), second.join());
  assert.ok([removed, second, last].every(([, view, line]) => view === first[1] && line === first[2]));
  assert.ok(client.commands.filter(command => /^SKIP/.test(command)).length <= 3);
  await client.until_stopped("pause");
  assert.equal(outputs(/very often/).length, 1);
  await client.request("disconnect");
});

test("C: a variable that can't be watched doesn't slow down such a program either", async () => {
  client = new Client({ env: { FAKE_C: "1", FAKE_FAST: "1" } });
  await client.request("initialize");
  // The other one is still set again in the next call: the host program has its own breakpoint for that
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: ["missing", { variable: "count", hitCondition: "> 100000000" }] });
  await client.event("initialized");
  await client.request("configurationDone");
  await client.wait(() => outputs(/^missing: can't be watched, and the program comes to the first statement of the main function very often/).length > 0);
  await client.wait(() => break_commands().length >= 3);
  const skips = () => client.commands.filter(command => /^SKIP/.test(command)).length;
  assert.ok(skips() >= 19 && skips() <= 21, String(skips()));
  const [first, removed, second] = break_commands().map(command => command.split("\t"));
  assert.deepEqual([first[0], removed[0], second[0]], ["BREAK", "CLEAR", "BREAK"]);
  assert.ok(second.includes("EQ 2000"), second.join());
  await client.until_stopped("pause");
  assert.equal(outputs(/^missing: can't/).length, 1);
  await client.request("disconnect");
});

test("C: a local variable stays watched, however often its function is called", async () => {
  client = new Client({ env: { FAKE_C: "1", FAKE_FAST: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP",
    breakOnChange: [{ variable: "extra", procedure: "add", hitCondition: "> 100000000" }, { variable: "missing", procedure: "add" }] });
  await client.event("initialized");
  await client.request("configurationDone");
  // The other one can't be watched, and after 20 calls, that is only tried again at a stop
  await client.wait(() => outputs(/^missing: can't be watched, and the program comes to the first statement of the function add very often/).length > 0);
  await client.wait(() => break_commands().length === 2);
  assert.match(break_commands()[1], /^BREAK\t\d+\t\d+\t\tLT 0\t/);
  assert.equal(client.commands.filter(command => /^WATCH\textra\t/i.test(command)).length, 1);
  await client.until_stopped("pause");
  const skips = client.commands.filter(command => /^SKIP/.test(command)).length;
  assert.ok(skips >= 19 && skips <= 21, String(skips));
  await client.request("disconnect");
});

test("attach: a program that can't be debugged is left out", async () => {
  const start = async (env: Record<string, string>, configuration: Record<string, unknown>) => {
    client = new Client({ env });
    await client.request("initialize");
    return client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", ...configuration });
  };
  await start({ FAKE_TAXES: "1" }, { additionalPrograms: ["OTHERLIB/MENU", "TESTLIB/INVOICE", "OTHERLIB/LAST"], servicePrograms: ["OTHERLIB/TOOLS", "TESTLIB/TAXES"] });
  await client.event("initialized");
  assert.deepEqual(outputs(/is not debugged/).map(({ output }) => output.split(":").slice(0, 2).join()).sort(),
    ["CPF1910, OTHERLIB/LAST is not debugged", "CPF1910, OTHERLIB/MENU is not debugged", "CPF1910, OTHERLIB/TOOLS is not debugged"]);
  await client.set_breakpoints(MEMBER, 7);
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  assert.equal((await client.set_breakpoints(TAXES, 13)).breakpoints[0].verified, true);
  await client.request("disconnect");

  // The message has no name
  await start({ FAKE_REFUSED: "unnamed" }, { servicePrograms: ["OTHERLIB/TOOLS"] });
  assert.equal(outputs(/Only TESTLIB\/ORDERS is debugged/).length, 1);
  await client.request("disconnect");

  // The program itself, and a job that has not started yet: that is an error
  await assert.rejects(start({}, { program: "OTHERLIB/MENU", additionalPrograms: ["TESTLIB/ORDERS"] }), /CPF1910/);
  client = new Client();
  await client.request("initialize");
  await assert.rejects(client.request("launch", { program: "TESTLIB/ORDERS", additionalPrograms: ["OTHERLIB/MENU"] }), /CPF1910/);
});

for (const setting of [{ stopOnAttach: true }, { __waitsFor: "" }]) test(`${Object.keys(setting)[0]}: an active job shows at once where it is`, async () => {
  client = new Client();
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", ...setting });
  await client.event("initialized");
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "pause");
  assert.ok((await client.top_frame()).line > 0);
  // It is no reason to stop at the first statement, too
  assert.deepEqual(outputs(/first statement/), []);
  assert.ok(!client.commands.some(command => /^BREAK/.test(command)));
  // Later, it stops as usual
  await client.set_breakpoints(MEMBER, 7);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  await client.request("disconnect");
});

test("a pause is answered if the answer of the host program only comes after the program goes on", async () => {
  await attach_loop({ FAKE_STOP_IN: "answer2" });
  await client.set_breakpoints(MEMBER, 7);
  const answer = await client.raw("pause", { threadId: 1 });
  assert.ok(answer.success);
  // First the response, then the event
  assert.ok(client.messages.indexOf(answer) < client.messages.indexOf(await client.event("stopped")));
  assert.equal((await client.top_frame()).line, 7);
  await client.until_stopped("continue");
  await client.request("disconnect");
});

test("a job with another CCSID", async () => {
  await launch({ env: { FAKE_JOB_LATIN1: "1" } });
  await client.set_breakpoints(MEMBER, 4);
  await client.until_stopped("configurationDone");
  assert.equal((await children(await scope("Globals"))).find(({ name }) => name === "NAME")?.value, "Müller 100%");
  await client.request("disconnect");
});

test("several sessions at the same time, with jobs of different CCSIDs", async () => {
  // [CCSID of the job is 819 instead of 1208, "ccsid" of the configuration, CCSID that is set during the session]
  const jobs = ([[false], [true], [false, 819], [true, 1208], [false, undefined, 819], [true, undefined, 1208]] as [boolean, number?, number?][])
    .map(([is_latin1, ccsid, later], index) => ({ is_latin1, ccsid, later, index, job: `123456/USER${index}/JOB${index}`,
      own: new Client({ job: `123456/USER${index}/JOB${index}`, env: is_latin1 ? { FAKE_JOB_LATIN1: "1" } : {} }) }));
  try {
    const results = await Promise.all(jobs.map(async ({ own, ccsid, later, index }) => {
      await own.request("initialize");
      await own.request("launch", { program: "TESTLIB/ORDERS", ccsid });
      await own.event("initialized");
      // Each session has its own breakpoints in the same source
      await own.set_breakpoints(MEMBER, ...index % 2 ? [5, 9] : [4, 7]);
      const lines: number[] = [];
      const evaluate_in = async (expression: string, context = "watch") =>
        (await own.request("evaluate", { expression, context, frameId: (await own.top_frame()).id })).result;
      await own.until_stopped("configurationDone");
      lines.push((await own.top_frame()).line);
      const names = [await evaluate_in("NAME")];
      if (later)
        await own.request("changeCcsid", { ccsid: later });
      await evaluate_in(`NAME = 'Grüße ${index}'`, "repl");
      names.push(await evaluate_in("NAME"));
      await own.until_stopped("continue");
      lines.push((await own.top_frame()).line);
      const { content } = await own.request("source", { sourceReference: TEXT, source: { sourceReference: TEXT } });
      await own.request("disconnect");
      return { lines, names: names.map(name => name.trimEnd()), has_source: /inz\('Müller 100%'\)/.test(content),
        ccsids: own.cl.filter(line => line.startsWith("CHGJOB CCSID")).map(line => Number(/\d+/.exec(line)![0])),
        serviced: own.cl.filter(line => line.startsWith("STRSRVJOB")).map(line => /JOB\((.*?)\)/.exec(line)![1]) };
    }));
    for (const [index, { lines, names, has_source, ccsids, serviced }] of results.entries()) {
      const { job, is_latin1, ccsid, later } = jobs[index];
      assert.deepEqual(lines, index % 2 ? [5, 9] : [4, 7], job);
      assert.deepEqual(names, ["Müller 100%", `Grüße ${index}`], job);
      assert.ok(has_source, job);
      assert.deepEqual(serviced, [job]);
      // The host program has 1208 at first
      assert.equal(ccsids.includes(819), later === 819 || (ccsid ?? (is_latin1 ? 819 : 1208)) === 819, job);
    }
  } finally {
    jobs.forEach(({ own }) => own.processes.forEach(entry => entry.kill()));
  }
});

test("a source has all characters, also if the CCSID of the job doesn't have them", async () => {
  for (const env of [{ FAKE_JOB_LATIN1: "1" }, { FAKE_SOURCE_CCSID: "1399" }, { FAKE_JOB_LATIN1: "1", FAKE_SOURCE_CCSID: "1399" }]) {
    await launch({ env });
    await client.set_breakpoints(MEMBER, 4);
    await client.until_stopped("configurationDone");
    const { content } = await client.request("source", { sourceReference: TEXT, source: { sourceReference: TEXT } });
    assert.match(content, /inz\('Müller 100%'\)/);
    // The variables still have the CCSID of the job
    assert.equal((await children(await scope("Globals"))).find(({ name }) => name === "NAME")?.value, "Müller 100%");
    await client.request("disconnect");
  }
});

test("a CCSID that can't be used", async () => {
  await launch({ env: { FAKE_JOB_LATIN1: "1", FAKE_CCSID_ERROR: "1" } });
  await client.set_breakpoints(MEMBER, 4);
  await client.until_stopped("configurationDone");
  assert.equal(client.messages.filter(({ event, body }) => event === "output" && /The CCSID of the job can't be used/.test(body.output)).length, 1);
  await client.request("disconnect");
});

test("the CCSID of the configuration is used instead of that of the job", async () => {
  const name = async (args: object, env: NodeJS.ProcessEnv = {}) => {
    await launch({ env }, args);
    await client.set_breakpoints(MEMBER, 4);
    await client.until_stopped("configurationDone");
    const value = (await children(await scope("Globals"))).find(entry => entry.name === "NAME")?.value;
    const errors = client.messages.filter(({ event, body }) => event === "output" && /CCSID/.test(body.output)).length;
    await client.request("disconnect");
    return [value, errors, client.cl.includes("CHGJOB CCSID(819)")];
  };
  assert.deepEqual(await name({ ccsid: 819 }), ["Müller 100%", 0, true]);
  assert.deepEqual(await name({ ccsid: "819" }), ["Müller 100%", 0, true]);
  assert.deepEqual((await name({ ccsid: 1208 }, { FAKE_JOB_LATIN1: "1" })).slice(1), [0, false]);
  // IBM i refuses it: one message, and that of the job is used
  assert.deepEqual(await name({ ccsid: 1200 }, { FAKE_JOB_LATIN1: "1" }), ["Müller 100%", 1, true]);

  // Also with attach and a service entry point
  for (const args of [{ job: "123456/ME/LOOP" }, { serviceEntryPoint: true }]) {
    client = new Client({ env: { FAKE_SEP: "1" } });
    await client.request("initialize");
    void client.raw("attach", { program: "TESTLIB/ORDERS", ccsid: 819, ...args });
    await client.event("initialized");
    if (args.serviceEntryPoint)
      void client.raw("configurationDone");
    await client.wait(() => client.commands.some(command => /^ATTACH\t.*\t819$/.test(command)));
    await client.request("disconnect");
  }

  client = new Client();
  await client.request("initialize");
  assert.match((await client.raw("launch", { program: "testlib/orders", ccsid: "x" })).message, /ccsid must be a number from 1 to 65534/);
  assert.deepEqual(client.submitted, []);
});

test("OPM CL: the first value in a new call is no change", async () => {
  client = new Client({ env: { FAKE_OPM: "CL", FAKE_TAXES: "1", FAKE_INIT_ONLY: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", servicePrograms: ["TESTLIB/TAXES"] });
  await client.event("initialized");
  await set_function("taxes");
  await client.until_stopped("configurationDone");
  const dataId = await watch("Locals", "&EXTRA");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  await client.request("setFunctionBreakpoints", { breakpoints: [] });
  // The end of TAXES: only there, this breakpoint stops the program in every call
  await client.set_breakpoints("member:/TESTLIB/QRPGLESRC/TAXES.CLP", 14);
  for (let i = 0; i < 3; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  await client.request("disconnect");
});

test("OPM RPG: a watch also works in the next call of the program", async () => {
  client = new Client({ env: { FAKE_OPM: "1", FAKE_TAXES: "1", FAKE_SLEEP: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", servicePrograms: ["TESTLIB/TAXES"] });
  await client.event("initialized");
  await set_function("taxes");
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  // At the same statement as the silent breakpoint
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  await client.request("setFunctionBreakpoints", { breakpoints: [] });
  for (let i = 0; i < 3; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  // Without the watch, nothing stops the program there
  await client.request("setDataBreakpoints", { breakpoints: [] });
  assert.ok(/^CLEAR\t/.test(client.commands.at(-1)!));
  await client.request("disconnect");
});

test("OPM RPG: no stop after the program of a watch has ended", async () => {
  // Then something else uses the storage of the variable
  client = new Client({ env: { FAKE_OPM: "1", FAKE_TAXES: "1", FAKE_SLEEP: "REUSED" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", servicePrograms: ["TESTLIB/TAXES"] });
  await client.event("initialized");
  await set_function("taxes");
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  await client.request("setFunctionBreakpoints", { breakpoints: [] });
  for (let i = 0; i < 3; i++) {
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
    assert.match((await stack())[0], /^TESTLIB\/TAXES/);
  }
  await client.request("disconnect");
});

test("OPM RPG: a hidden breakpoint for the watches is tried again after an error", async () => {
  client = new Client({ env: { FAKE_OPM: "1", FAKE_TAXES: "1", FAKE_SLEEP: "1", FAKE_BREAK_ERROR: "2" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", servicePrograms: ["TESTLIB/TAXES"] });
  await client.event("initialized");
  await set_function("taxes");
  await client.until_stopped("configurationDone");
  const dataId = await watch("Globals", "COUNT");
  await client.request("setDataBreakpoints", { breakpoints: [{ dataId }] });
  // At the same statement as the silent breakpoint
  assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  await client.request("setFunctionBreakpoints", { breakpoints: [] });

  for (let i = 0; i < 3; i++)
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
  assert.equal(outputs(/changes in the next call of the program can be missed/).length, 1);
  await client.request("disconnect");
});

for (const [name, options, calls] of [["hit count", { hitCondition: ">= 2" }, 4], ["condition", { condition: "COUNT > 0" }, 6]] as const)
  for (let call = 1; call <= calls; call++) test(`the program comes to a breakpoint with a ${name} while the host program notes it (${call})`, async () => {
    await attach_loop({ FAKE_STOP_IN: `malloc${call}` });
    // The lists have an entry, so they grow
    const others = client.raw("setFunctionBreakpoints", { breakpoints: [{ name: "add", ...options }] });
    const answer = client.raw("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 7, ...options }] });
    const seen: number[] = [];
    for (let from = 0; seen.length < 5;) {
      const stopped = await client.wait(message => message.event === "stopped", from);
      from = client.messages.indexOf(stopped) + 1;
      seen.push((await client.top_frame()).line);
      await client.request("continue");
    }
    // One after the other, none is lost
    assert.ok(["7,13,7,13,7", "13,7,13,7,13"].includes(seen.join()), seen.join());
    assert.equal((await others).body.breakpoints[0].verified, true);
    assert.equal((await answer).body.breakpoints[0].verified, true);
    await client.request("disconnect");
  });

test("a pause while the program comes to a breakpoint doesn't stop it twice", async () => {
  await attach_loop({ FAKE_STOP_IN: "write2" });
  await client.set_breakpoints(MEMBER, 7);
  void client.raw("pause", { threadId: 1 });
  await client.event("stopped");
  await client.set_breakpoints(MEMBER);
  await client.request("continue");
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(client.messages.filter(({ event }) => event === "stopped").length, 1);
  await client.until_stopped("pause", { threadId: 1 });
  await client.request("disconnect");
});

test("a log point doesn't wait for a request that the stop has interrupted", async () => {
  await attach_loop({ FAKE_STOP_IN: "QteRegisterDebugView" });
  await client.request("setBreakpoints", { source: { sourceReference: LISTING }, breakpoints: [{ line: 7, logMessage: "pass" }] });
  assert.equal((await client.set_breakpoints(MEMBER, 9)).breakpoints[0].verified, true);
  await client.event("stopped");
  assert.ok(outputs(/^pass$/m).length > 0);
  await client.request("disconnect");
});

test("breakOnChange in a procedure with lines in the view of a copybook", async () => {
  await launch({ env: { FAKE_VIEWS: "PART" } }, { breakOnChange: ["COUNT"] });
  await client.request("setBreakpoints", { source: { sourceReference: LISTING }, breakpoints: [{ line: 7 }, { line: 8 }] });
  await client.until_stopped("configurationDone");
  assert.equal((await client.top_frame()).source.name, "ORDERS.rpgle");
  await client.until_stopped("next", { threadId: 1 });
  assert.equal((await client.top_frame()).source.name, "ORDERS (MAIN-PART).rpgle");
  assert.deepEqual(outputs(/not watched/), []);
  assert.equal(client.commands.filter(command => command.startsWith("WATCH")).length, 1);
  await client.request("disconnect");
});

test("Debug Console: operators of C without blanks are no assignment to another name", async () => {
  await launch({ env: { FAKE_C: "1" } });
  await client.set_breakpoints(MEMBER, 7);
  await client.until_stopped("configurationDone");
  const { id: frameId } = await client.top_frame();
  for (const expression of ["count>=5", "count-=5", "count*=2", "p->x>=3"]) {
    await client.raw("evaluate", { expression, frameId, context: "repl" });
    assert.ok(client.commands.some(command => command.startsWith(`EVAL\t${expression}\t`)), client.commands.filter(command => command.startsWith("EVAL")).join("; "));
  }
  await client.request("disconnect");
});

test("OPM: the names of a /COPY member", async () => {
  for (const library of ["OTHERLIB", "NIXLIB"]) {
    await launch({ env: { FAKE_OPM: "1", FAKE_MEMBER: library } });
    await client.set_breakpoints(MEMBER, 8);
    await client.until_stopped("configurationDone");
    const names = (await children(await scope("Globals"))).map(({ name }) => name);
    assert.deepEqual(names, ["CITY", "COUNT", "NAME", "TAB", ...library === "OTHERLIB" ? ["ZIP"] : []]);
    // Not in the library list: also in the library of the source
    assert.deepEqual(client.commands.filter(command => command.startsWith("MEMBER")).map(command => command.split("\t")[1]),
      library === "OTHERLIB" ? [""] : ["", "TESTLIB"]);
    await client.request("disconnect");
  }
});

test("OPM CL: operators of CL and several comparisons in a condition", async () => {
  for (const [condition, stops, sent] of [["&COUNT *GT 0", 1, "COUNT > 0"], ["&COUNT *GT 5", 0, "COUNT > 5"],
      ["&COUNT *GT 0 *AND &NAME *EQ 'A'", 1, ""], ["&COUNT *GT 0 *AND *NOT (&NAME *EQ 'A')", 0, ""]] as const) {
    await launch({ env: { FAKE_OPM: "CL" } });
    const { breakpoints: [breakpoint] } = await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 8, condition }] });
    assert.equal(breakpoint.verified, true, breakpoint.message);
    assert.equal(client.commands.filter(command => command.startsWith("BREAK")).pop()!.split("\t")[3]?.replace("&", "") ?? "", sent);
    const from = client.messages.length;
    await client.request("configurationDone");
    await client.wait(({ event }) => event === "stopped" || event === "terminated", from);
    assert.equal(client.messages.filter(({ event }) => event === "stopped").length, stops, condition);
    await client.request("disconnect");
  }
  // A real mistake is still reported
  await launch({ env: { FAKE_OPM: "CL" } });
  const { breakpoints: [wrong] } = await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 8, condition: "&NIX = 1" }] });
  assert.match(wrong.message, /CPF7E12/);
  await client.request("disconnect");
});

test("C: a breakpoint with a text in its condition", async () => {
  for (const [condition, is_met] of [["name == 'A'", true], ['name == "A" && count > 0', true], ["name == 'B'", false]] as const) for (const hitCondition of [undefined, "1"]) {
    await launch({ env: { FAKE_C: "1" } });
    const { breakpoints: [breakpoint] } = await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 8, condition, hitCondition }] });
    assert.equal(breakpoint.verified, true, breakpoint.message);
    const from = client.messages.length;
    await client.request("configurationDone");
    const { event } = await client.wait(({ event }) => event === "stopped" || event === "terminated", from);
    assert.equal(event, is_met ? "stopped" : "terminated", condition);
    assert.equal(messages_like(/could not be checked/), 0);
    await client.request("disconnect");
  }
});

test("C: IBM i gets the condition of a breakpoint when its types are known, and only if it compares them right", async () => {
  // The price is -12.34. The debugger takes the address of a text for < and >
  for (const [condition, is_met, is_given] of [["count > 0", true, true], ["count >= 9", false, true], ['name > "B"', false, false], ['name > "0" && count > 0', true, false],
    ["price > -13", true, false], ["price > -12", false, false], ["price > -12.5", true, false], ["price > -12.3", false, false]] as const) for (const hitCondition of [undefined, "2"]) {
    client = new Client({ env: { FAKE_C: "1", FAKE_DECIMAL: "1" } });
    await client.request("initialize");
    await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
    await client.event("initialized");
    const { breakpoints: [breakpoint] } = await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 8, condition, hitCondition }] });
    assert.equal(breakpoint.verified, true, breakpoint.message);
    const stopped = () => client.messages.some(({ event }) => event === "stopped");
    await client.request("configurationDone");
    for (const limit = Date.now() + (is_met ? 9_000 : 300); !stopped() && Date.now() < limit;)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(stopped(), is_met, condition);
    const sent = client.commands.filter(command => command.startsWith("BREAK\t")).map(command => command.split("\t")[3] ?? "");
    assert.deepEqual(sent, [condition, "", ...is_given ? [condition] : []], condition);
    assert.equal(messages_like(/could not be checked/), 0);
    await client.request("disconnect");
  }
  // A wrong name is still refused at once
  await launch({ env: { FAKE_C: "1" } });
  assert.match((await client.request("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 8, condition: "nix > 1" }] })).breakpoints[0].message, /CPF7E12/);
  await client.request("disconnect");
});

test("arrays inside of arrays, the current occurrence and the used elements", async () => {
  await launch({ env: { FAKE_NESTED: "1" } });
  await client.set_breakpoints(MEMBER, 8);
  await client.until_stopped("configurationDone");
  const texts = (list: any[]) => list.map(({ name, value }) => `${name} ${value}`.trim());
  const globals = await children(await scope("Globals"));
  const entry = (name: string) => globals.find(variable => variable.name === name);
  assert.deepEqual([entry("LINES").value, entry("TAB").value], ["Array(3), occurrence 2", "Array(250), 3 used"]);
  assert.deepEqual(texts(await children(entry("TAB").variablesReference, { filter: "indexed", start: 1, count: 4 })),
    ["(2) 20", "(3) 30", "(4) (not used)", "(5) (not used)"]);
  const lines = await children(entry("LINES").variablesReference, { filter: "indexed", start: 0, count: 3 });
  assert.deepEqual(texts(lines), ["(1)", "(2) (current occurrence)", "(3)"]);

  // SUB is an array of data structures, PLAIN is a data structure with an array
  const fields = await children(lines[1].variablesReference);
  assert.deepEqual(texts(fields), ["QTY 5", "SUB Array(2)", "PLAIN"]);
  const elements = await children(fields[1].variablesReference, { filter: "indexed", start: 0, count: 2 });
  assert.deepEqual(elements.map(({ name, evaluateName }) => [name, evaluateName]), [["(1)", "LINES(2).SUB(1)"], ["(2)", "LINES(2).SUB(2)"]]);
  assert.deepEqual(texts(await children(elements[1].variablesReference)), ["A 22", "B xyz"]);
  assert.deepEqual(texts(await children(fields[2].variablesReference)), ["C Array(2)"]);
  assert.equal((await evaluate("LINES(2).SUB(1)")).result, "{A = 21, B = xyz}");
  // What doesn't exist is only asked for once
  const asked = () => client.commands.filter(command => /_QRNU_VARDIM_ELEMS_LINES/.test(command)).length;
  assert.equal(asked(), 1);
  await children(await scope("Globals"));
  assert.equal(asked(), 1);
  await client.request("disconnect");
});

test("the host program counts the changes of a variable", async () => {
  const { dataId } = await watch_count("COUNT = 1");
  const set = (hitCondition?: string, condition?: string) => client.request("setDataBreakpoints", { breakpoints: [{ dataId, hitCondition, condition }] });
  await client.until_stopped("continue");
  const skips = () => client.commands.filter(command => command === "SKIP").length;
  const before = skips();
  await set("% 4");
  // COUNT is 1 and 2 in turns, and it is 1 now
  for (let i = 0; i < 3; i++) {
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
    assert.equal(await count_is(), "1");
  }
  assert.equal(skips(), before);
  // Another one starts again
  await set("= 3");
  await client.until_stopped("continue");
  assert.equal(await count_is(), "2");
  assert.equal(skips(), before);
  // It also counts the changes that meet a condition. COUNT is 2 now
  await set("= 2", "COUNT = 2");
  await client.until_stopped("continue");
  assert.deepEqual([await count_is(), skips()], ["2", before]);
  // It is not met any more, so only a pause stops the program
  await client.request("continue");
  assert.equal((await client.until_stopped("pause")).body.reason, "pause");
  await set("> 1000000");
  await client.request("continue");
  assert.equal((await client.until_stopped("pause")).body.reason, "pause");
  await assert.rejects(client.session_request("WCOUNT", [1, "XX 3", 0]), /Wrong hit count/);
  await assert.rejects(client.session_request("WCOUNT", [99, "EQ 3", 0]), /no such watch/);
  await client.request("disconnect");
});

test("the hit count of a watch with a condition that the host program is not always sure about", async () => {
  const { dataId } = await watch_count("COUNT = 1");
  const set = (condition: string, hitCondition: string) => client.request("setDataBreakpoints", { breakpoints: [{ dataId, hitCondition, condition }] });
  await client.until_stopped("continue");
  // The host program counts if COUNT is 1, and the extension if it is 2. COUNT is 1 now
  await set("COUNT = 1 OR COUNT <> 12345678901234567", "% 5");
  for (const count of ["2", "1", "2"]) {
    assert.equal((await client.until_stopped("continue")).body.reason, "data breakpoint");
    assert.equal(await count_is(), count);
  }
  assert.ok(skips() > 0);
  // With another condition, it starts again
  await set("COUNT = 1", "2");
  await client.until_stopped("continue");
  assert.equal(await count_is(), "1");
  const counts = client.commands.filter(command => command.startsWith("WCOUNT")).map(command => decodeURIComponent(command.split("\t").slice(2).join()).replace(/\t/g, " "));
  assert.deepEqual([counts[0], counts.slice(-2)], ["MOD 5,0,1", [",0", "EQ 2,0,1"]]);
  await client.request("disconnect");
});

test("the host program checks texts and packed numbers in C and SQL", async () => {
  // count is 1 and 2 by turns
  for (const [env, condition, checks, stops] of [
    [{}, 'name == "nix"', "EQ *name :s 200 T nix", false],
    [{}, 'count == 2 && "A" <= name', "IF count == 2 GE *name :s 200 T A AND", true],
    [{}, 'name > "B"', "GT *name :s 200 T B", false],
    [{ FAKE_LONG: "1" }, "name = 'abc'", "EQ *name :s 3000 T abc", false],
    [{ FAKE_DECIMAL: "1" }, "price > 5", "GT price N 5", false],
    // The debugger ignores the decimals: -12.34 < -12 isn't met there
    [{ FAKE_DECIMAL: "1" }, "price < -12", "LT price N -12", true],
    [{ FAKE_DECIMAL: "1" }, "price == -12.34", "EQ price N -12.34", true],
    [{ FAKE_SQL: "1" }, "V_NAME = 'nix'", "GE SQLP_L2.SQLP_I2 N 0 SIZE SQLP_L2.V_NAME.LEN 20 EQ *SQLP_L2.V_NAME.DAT :s T nix AND", false],
    [{ FAKE_SQL: "1" }, "V_NAME >= 'bolt'", "GE SQLP_L2.SQLP_I2 N 0 SIZE SQLP_L2.V_NAME.LEN 20 GE *SQLP_L2.V_NAME.DAT :s T bolt AND", true],
    [{ FAKE_SQL: "1" }, "COUNT = 99 AND COUNT IS NOT NULL", "EQ SQLP_L2.COUNT N 99", false],
  ] as const) for (const hitCondition of [undefined, "1"]) {
    client = new Client({ env: { FAKE_C: "1", ...env } });
    await client.request("initialize");
    await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "FAKE_SQL" in env ? "COUNT" : "count", condition, hitCondition }] });
    await client.event("initialized");
    const stop = () => client.messages.some(({ event, body }) => event === "stopped" && body.reason === "data breakpoint");
    await client.request("configurationDone");
    for (const limit = Date.now() + (stops ? 9_000 : 400); !stop() && Date.now() < limit;)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(stop(), stops, condition);
    assert.deepEqual(sent_checks(), [checks]);
    // The extension only skips the call of the program, where the watch is set
    assert.equal(skips(), 1, condition);
    const counts = client.commands.filter(command => command.startsWith("WCOUNT")).length;
    assert.equal(counts, hitCondition && !condition.includes("NULL") ? 1 : 0, condition);
    await client.request("disconnect");
  }
});

test("the hits of a watch from the configuration go on in the next call", async () => {
  // As in "a local variable in the configuration": every call has its variables at another place
  client = new Client({ env: { FAKE_STORAGE: "1" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP", breakOnChange: [{ variable: "EXTRA", procedure: "ADD", hitCondition: "= 3" }] });
  await client.event("initialized");
  await client.set_breakpoints(MEMBER, 13);
  await client.until_stopped("configurationDone");
  const reasons: string[] = [];
  for (let i = 0; i < 6 && !reasons.includes("data breakpoint"); i++)
    reasons.push((await client.until_stopped("continue")).body.reason);
  assert.deepEqual(reasons, ["breakpoint", "breakpoint", "data breakpoint"]);
  assert.deepEqual(client.commands.filter(command => command.startsWith("WCOUNT")).map(command => command.split("\t").slice(1).join(" ")), ["1 EQ 3 0"]);
  await client.request("disconnect");
});

for (const called of ["1", "DEEP"]) test(`breakpoints in a program that is only called${called === "DEEP" ? " by a called one" : ""}`, async () => {
  const env = { FAKE_TAXES: "1", FAKE_CALLED: called };
  await launch({ env });
  await client.set_breakpoints(MEMBER, 7);
  assert.ok(!client.commands.includes("CALLED"));
  assert.deepEqual((await client.set_breakpoints(TAXES, 14)).breakpoints, [{ verified: true, line: 14 }]);
  assert.equal(client.commands.filter(command => command === "CALLED").length, called === "DEEP" ? 2 : 1);
  // Everything is known after one more level
  assert.equal((await client.set_breakpoints("/work/nix.rpgle", 1)).breakpoints[0].verified, false);
  assert.equal((await client.set_breakpoints("/work/nix2.rpgle", 1)).breakpoints[0].verified, false);
  assert.ok(client.commands.filter(command => command === "CALLED").length <= 3);
  await client.set_breakpoints(MEMBER);
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  assert.match((await stack())[0], /^ADD \(TESTLIB\/TAXES\)/);
  await client.request("disconnect");

  // A procedure that none of the known programs has
  await launch({ env });
  assert.equal((await set_function("TAXES")).verified, false);
  assert.ok(client.commands.includes("CALLED"));
  await client.request("disconnect");
});

test("the time of a stop doesn't count for the search of called programs", async () => {
  // The program stops while the host program searches, so the answer comes when the user lets it go on
  client = new Client({ env: { FAKE_TAXES: "1", FAKE_CALLED: "DEEP", FAKE_STOP_IN: "DSPPGMREF" } });
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  client.search_time = 1000;
  await client.set_breakpoints(MEMBER, 7);
  const answer = client.raw("setBreakpoints", { source: { path: TAXES }, breakpoints: [{ line: 14 }] });
  await client.event("stopped");
  await new Promise(resolve => setTimeout(resolve, 1300));
  await client.request("continue");
  assert.deepEqual((await answer).body.breakpoints, [{ verified: true, line: 14 }]);
  await client.request("disconnect");
});

test("change the CCSID during a session", async () => {
  client = new Client({ env: { FAKE_JOB_LATIN1: "1" } });
  await client.request("initialize", { supportsInvalidatedEvent: true });
  await client.request("launch", { program: "TESTLIB/ORDERS", ccsid: 1208 });
  await client.event("initialized");
  await client.set_breakpoints(MEMBER, 4);
  await client.until_stopped("configurationDone");
  const change = (ccsid: unknown) => client.request("changeCcsid", { ccsid });
  // It comes from another stream than the answer
  const last = () => new Promise(resolve => setTimeout(resolve, 50)).then(() => client.cl.filter(command => command.startsWith("CHGJOB")).pop());
  assert.equal(client.changed_ccsid, undefined);
  assert.deepEqual([await change(""), await last()], [{ ccsid: 819 }, "CHGJOB CCSID(819)"]);
  assert.equal(client.changed_ccsid, 0);
  assert.equal((await evaluate("name")).result, "Müller 100%");
  assert.deepEqual([await change("1208"), await last()], [{ ccsid: 1208 }, "CHGJOB CCSID(1208)"]);
  // It stays as it was
  await assert.rejects(change(1200), /CPF1854/);
  await assert.rejects(change("x"), /ccsid must be a number/);
  assert.equal(client.changed_ccsid, 1208);
  assert.equal(client.messages.filter(({ event, body }) => event === "invalidated" && body.areas[0] === "variables").length, 2);
  await client.request("disconnect");
});

// ---- Stop at the first statement ----

async function start(args: object, env: NodeJS.ProcessEnv = {}, breakpoints: object[] = [], source: object = { path: MEMBER }): Promise<void> {
  client = new Client({ env });
  await client.request("initialize");
  await client.request("job" in args ? "attach" : "launch", { program: "TESTLIB/ORDERS", ...args });
  await client.event("initialized");
  if (breakpoints.length > 0)
    await client.request("setBreakpoints", { source, breakpoints });
}
const stop_events = () => client.messages.filter(({ event }) => event === "stopped").length;
const entry_commands = () => client.commands.filter(text => /^ENTRY\b/.test(text));
const LOOP = { job: "123456/ME/LOOP" };

for (const [name, env] of [["RPG", {}], ["C", { FAKE_C: "1", FAKE_MAIN: "main" }], ["OPM", { FAKE_OPM: "1" }], ["CL", { FAKE_OPM: "CL" }],
  ["SQL", { FAKE_C: "1", FAKE_SQL: "1", FAKE_SQL_SOURCE: "1", FAKE_MAIN: "main" }], ["listing", { FAKE_OPM: "LISTING" }]] as [string, NodeJS.ProcessEnv][])
  test(`${name}: without a breakpoint, the program stops at its first statement and shows the source of IBM i`, async () => {
    await start({}, env);
    assert.equal((await client.until_stopped("configurationDone")).body.reason, "entry");
    assert.equal(messages_like(/^No breakpoint is set, so the program stops at its first statement\. /), 1);
    const { line, source } = await client.top_frame();
    assert.equal(line, name === "listing" ? 7 : 6);
    assert.ok(source.sourceReference > 0);
    const text = (await client.request("source", { source, sourceReference: source.sourceReference })).content.split("\n");
    assert.ok(text.length > 10);
    // Now breakpoints can be set there
    const { breakpoints } = await client.request("setBreakpoints", { source, breakpoints: [{ line: 11 }] });
    assert.equal(breakpoints[0].verified, true);
    assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
    assert.equal((await client.top_frame()).line, 11);
    await client.request("disconnect");
  });

test("a breakpoint of the user or stopOnEntry: false: no stop at the first statement", async () => {
  const runs: [object, object[], object?][] = [[{}, [{ line: 7 }]], [{}, [{ line: 7, logMessage: "here" }]], [{ stopOnEntry: false }, []], [{ breakOnChange: ["COUNT"] }, []]];
  for (const [args, breakpoints] of runs) {
    await start(args, {}, breakpoints);
    await client.request("configurationDone");
    await client.wait(({ event, body }) => event === "terminated" || event === "stopped" && body.reason !== "entry");
    assert.ok(!client.messages.some(({ event, body }) => event === "stopped" && body.reason === "entry"));
    assert.equal(messages_like(/first statement/), 0);
    client.processes.forEach(entry => entry.kill());
  }
  await start({});
  await set_function("ADD");
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "breakpoint");
  assert.match((await client.top_frame()).name, /^ADD /);
  await client.request("disconnect");
});

test("a breakpoint in a source of another program doesn't count: the program stops at its first statement", async () => {
  await start({}, {}, [{ line: 7 }], { path: "/work/other/customer.rpgle" });
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "entry");
  await client.request("disconnect");
});

test("stopOnEntry: true stops with breakpoints, too, and those stay", async () => {
  await start({ stopOnEntry: true }, {}, [{ line: 6 }, { line: 7 }]);
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "entry");
  assert.equal(messages_like(/No breakpoint is set/), 0);
  assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
  assert.equal((await client.top_frame()).line, 7);
  await client.request("disconnect");
});

test("a breakpoint with a hit count at the first statement works after the first stop", async () => {
  await start(LOOP);
  await client.request("configurationDone");
  await client.wait(({ event, body }) => event === "stopped" && body.reason === "entry");
  await client.request("setBreakpoints", { source: { sourceReference: TEXT }, breakpoints: [{ line: 6, hitCondition: "% 2" }, { line: 15 }] });
  const lines: number[] = [];
  for (let i = 0; i < 6; i++) {
    assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
    lines.push((await client.top_frame()).line);
  }
  assert.deepEqual(lines, [15, 15, 6, 15, 15, 6]);
  await client.request("disconnect");
});

test("attach without a breakpoint: the next call stops once", async () => {
  await start(LOOP);
  await client.request("configurationDone");
  await client.wait(({ event, body }) => event === "stopped" && body.reason === "entry");
  assert.equal((await client.top_frame()).line, 6);
  await client.request("continue");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(stop_events(), 1);
  assert.equal(messages_like(/first statement when it is called/), 1);
  await client.request("disconnect");
  assert.ok(!client.messages.some(({ body }) => /could not be removed/.test(body?.output)));
});

test("attach without a breakpoint, then the user sets one: only that one stops", async () => {
  await start(LOOP);
  await client.until_stopped("pause");
  await client.request("configurationDone");
  await client.wait(({ body }) => /first statement when it is called/.test(body?.output));
  const from = client.commands.length;
  await client.set_breakpoints(MEMBER, 13);
  assert.deepEqual(client.commands.slice(from).filter(text => /^(BREAK|CLEAR)/.test(text)).map(text => text.split("\t")[0]), ["BREAK", "CLEAR"]);
  for (let i = 0; i < 3; i++) {
    assert.equal((await client.until_stopped("continue")).body.reason, "breakpoint");
    assert.equal((await client.top_frame()).line, 13);
  }
  await client.request("disconnect");
});

test("the main procedure is not known: the first procedure that is called stops, and only once", async () => {
  await start(LOOP, { FAKE_MAIN: "PROCESS" });
  await client.request("configurationDone");
  await client.wait(({ event, body }) => event === "stopped" && body.reason === "entry");
  assert.deepEqual(entry_commands().map(text => text.split("\t")[1] ?? ""), ["", "*"]);
  assert.equal(client.commands.filter(text => /^BREAK\t/.test(text)).length, 2);
  await client.request("continue");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(stop_events(), 1);
  assert.equal(client.commands.filter(text => /^CLEAR\t/.test(text)).length, 2);
  await client.request("disconnect");
});

test("the main procedure is not known: not the procedures of a service program", async () => {
  await start({ servicePrograms: ["TESTLIB/TAXES"] }, { FAKE_MAIN: "PROCESS", FAKE_TAXES: "1" });
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "entry");
  assert.equal(client.commands.filter(text => /^BREAK\t/.test(text)).length, 2);
  assert.match((await client.top_frame()).name, /^PROCESS|ORDERS/);
  await client.request("disconnect");
});

test("RPG with MAIN(...): the source has the name of the main procedure", async () => {
  // The other procedure has the name of the module
  for (const control of ["ctl-opt dftactgrp(*no) Main( process );", "     H DEBUG MAIN(PROCESS)", "ctl-opt copyright('a; // main(orders)') main(process);", "  10 ctl-opt main(process); // main(orders)"]) {
    await start({}, { FAKE_MAIN: "PROCESS", FAKE_CONTROL: control });
    assert.equal((await client.until_stopped("configurationDone")).body.reason, "entry");
    assert.match((await client.top_frame()).name, /^PROCESS /, control);
    assert.deepEqual(entry_commands().map(text => text.split("\t")[1] ?? ""), [""]);
    await client.request("disconnect");
  }
  // No name that is a procedure: as without MAIN(...)
  for (const control of ["// ctl-opt main(process);", "ctl-opt text('a'); // main(process)", "     H* MAIN(PROCESS)", "ctl-opt main(other);", "dcl-s domain char(1);", "main(process);"]) {
    await start({}, { FAKE_MAIN: "PROCESS", FAKE_CONTROL: control });
    assert.equal((await client.until_stopped("configurationDone")).body.reason, "entry");
    assert.doesNotMatch((await client.top_frame()).name, /^PROCESS /, control);
    await client.request("disconnect");
  }
});

test("no breakpoint is possible at the first statement: the program runs, with a message", async () => {
  await start({}, { FAKE_BREAK_ERROR: "1" });
  await client.request("configurationDone");
  await client.event("terminated");
  assert.equal(messages_like(/can't stop at its first statement/), 1);
  assert.equal(messages_like(/No breakpoint is set/), 0);
});

test("the main procedure is not known, and one procedure can't have a breakpoint: the others stop", async () => {
  await start({}, { FAKE_MAIN: "PROCESS", FAKE_BREAK_ERROR: "1" });
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "entry");
  assert.match((await client.top_frame()).name, /^ADD /);
  assert.equal(messages_like(/Not all procedures of the program can have a breakpoint/), 1);
  await client.request("disconnect");
});

test("the main procedure is in a module without debug data: no other procedure is taken for it", async () => {
  await start({}, { FAKE_ENTRY_MODULE: "STARTER" });
  assert.equal((await client.until_stopped("configurationDone")).body.reason, "entry");
  assert.equal(client.commands.filter(text => /^BREAK\t/.test(text)).length, 2);
  assert.ok(client.commands.includes("ENTRY\t*"));
  await client.request("disconnect");
  client.processes.forEach(entry => entry.kill());
  // A service entry point needs one procedure, so the user has to choose
  client = new Client({ env: { FAKE_ENTRY_MODULE: "STARTER" } });
  assert.match((await client.raw("attach", { program: "TESTLIB/ORDERS", serviceEntryPoint: true })).message, /name of the procedure: ORDERS, ADD/);
});

test("IBM i doesn't tell the module of the main procedure: the names decide", async () => {
  await wait_for_call(true, {}, { FAKE_ENTRY_MODULE: "NONE" });
  assert.ok(client.messages.some(({ body }) => /TESTLIB\/ORDERS \(ORDERS\)/.test(body?.output)));
  await client.request("disconnect");
});
