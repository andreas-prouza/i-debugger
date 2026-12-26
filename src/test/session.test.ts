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
  process: ChildProcess | undefined;
  readonly processes: ChildProcess[] = [];
  private waiting: (() => void)[] = [];
  private seq = 1;
  private readonly session: DebugSession;

  constructor(private readonly options: { job?: string, env?: NodeJS.ProcessEnv, files?: string[],
    /** Called before a host program starts, with their number so far */
    before_open?: (count: number) => Promise<void> } = {}) {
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
      end_job: async job => { this.ended_jobs.push(job); },
      find_files: async file => { this.searched.push(file); return this.options.files ?? []; },
      log: () => undefined,
    }, message => {
      this.messages.push(message as Message);
      this.waiting.splice(0).forEach(callback => callback());
    });
  }

  open(): HostChannel {
    const host = this.process = spawn(HOST, { env: { ...process.env, ...this.options.env } });
    this.processes.push(host);
    host.stderr.on("data", (chunk: Buffer) =>
      this.cl.push(...chunk.toString().split("\n").filter(line => line.startsWith("CL: ")).map(line => line.slice(4))));
    return {
      write: data => host.stdin.write(data),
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
  await client.request("launch", { program: "testlib/orders", ...args });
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
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  await client.request("configurationDone");

  const paused = await client.until_stopped("pause");
  assert.equal(paused.body.reason, "pause");
  assert.equal((await client.top_frame()).name, "TESTLIB/ORDERS");
  await client.request("continue");

  await client.until_stopped("setBreakpoints", { source: { path: MEMBER }, breakpoints: [{ line: 5 }] });
  assert.equal((await client.top_frame()).line, 5);
  await client.until_stopped("continue");

  await client.request("disconnect");
  await client.event("terminated");
  assert.ok(!client.cl.some(command => command.startsWith("RLSJOB") || command.startsWith("ENDJOB")));
  assert.deepEqual(client.cl.slice(-2), ["ENDDBG", "ENDSRVJOB"]);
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
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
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
  await client.request("initialize");
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
  await client.event("initialized");
  await client.set_breakpoints(MEMBER, 5);
  // The job is only stopped while a request is on its way, and the handler reads that request
  for (let i = 0; i < 5; i++) {
    const from = client.messages.length;
    await client.request("pause");
    await client.wait(message => message.event === "stopped", from);
    await client.request("continue");
  }
  await client.request("disconnect");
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
  await client.request("attach", { program: "TESTLIB/ORDERS", job: "123456/ME/LOOP" });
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
  assert.ok(client.messages.some(message => /Waiting until a job of ME calls TESTLIB\/ORDERS \(ADD, line 15\)/.test(message.body?.output)));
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

test("service entry point with a condition: other jobs run on", async () => {
  await wait_for_call({ user: "BEN", procedure: "ADD", condition: "count > 3" });
  assert.ok(client.cl.includes("SBREAK 15 USER BEN"));
  assert.ok(client.messages.some(message => /CALL1 doesn't meet the condition/.test(message.body?.output)));
  // The simulated debugger only knows "="
  assert.ok(client.messages.some(message => /Only the first call of job 123456\/BEN\/CALL1 was checked.*CPF7E12/.test(message.body?.output)));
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
  for (const wrong of [{ condition: "x" }, { hitCondition: "3" }])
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
  assert.match((await set("NOT COUNT = 1")).message, /NOT is not possible/);
  await client.request("continue");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(client.messages.filter(message => message.event === "stopped").length, 6);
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
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE *", "2 LISTING VIEW"]);

  await client.request("selectDebugView", { view: 2 });
  assert.deepEqual((await client.event("invalidated")).body, { areas: ["stacks"] });
  assert.deepEqual(await debug_views({ frameId: 1 }), ["1 SOURCE FILE", "2 LISTING VIEW *"]);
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
  assert.match((await client.raw("selectDebugView", { view: 0 })).message, /Unknown debug view/);
  assert.match((await client.raw("debugViews", { frameId: 3 })).message, /no debug data/);
  await client.request("disconnect");
});

test("debug views: a view that doesn't show the position", async () => {
  await launch({ env: { FAKE_VIEWS: "1" } });
  await client.set_breakpoints(MEMBER, 8, 13);
  await client.until_stopped("configurationDone");
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE *", "3 MAIN/PART", "2 LISTING VIEW"]);
  await client.request("selectDebugView", { view: 3 });
  await client.wait(message => /MAIN\/PART doesn't show the current position/.test(message.body?.output));
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE *", "3 MAIN/PART", "2 LISTING VIEW"]);
  assert.equal((await client.top_frame()).line, 13);

  // The next stop is in it. It has the same file, so the local one is used without a search.
  await client.until_stopped("continue");
  assert.deepEqual(await debug_views(), ["1 SOURCE FILE", "3 MAIN/PART *", "2 LISTING VIEW"]);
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

async function long_variable(kind: string): Promise<{ globals: number, variable: any }> {
  await launch({ env: { FAKE_LONG: kind } });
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
  host.close();
});

test("long variables in Unicode", async () => {
  const fixed = await long_variable("UCS2");
  assert.equal(fixed.variable.value, LONG.slice(0, 1500));
  assert.equal(fixed.variable.presentationHint, undefined);
  await client.request("disconnect");

  // With a varying length, only the start can be read
  const { globals, variable } = await long_variable("UCS2V");
  assert.equal(variable.value, `${LONG.slice(0, 513)} … (cut off)`);
  assert.deepEqual(variable.presentationHint, { attributes: ["readOnly"] });
  assert.equal((await client.request("evaluate", { expression: "name = 'short'", context: "repl" })).result, "short");
  const { variables } = await client.request("variables", { variablesReference: globals });
  assert.equal(variables.find((entry: any) => entry.name === "NAME").value, "short");
  await client.request("disconnect");
});

test("a text is assigned up to the length that IBM i accepts", async () => {
  const { globals } = await long_variable("HUGE");
  const set = (length: number) => client.request("setVariable", { variablesReference: globals, name: "NAME", value: "x".repeat(length) });
  // NAME = '...' has 9 more characters
  for (const length of [7992, 9000, 30000])
    await assert.rejects(set(length), /too long, IBM i accepts up to 8000 characters/);
  // The debugger still works
  assert.ok((await set(7991)).value === "x".repeat(7991));
  await client.request("disconnect");
});

test("a breakpoint that can't be removed doesn't hide the others", async () => {
  await launch({ env: { FAKE_REMOVE_ERROR: "1" } });
  await client.set_breakpoints(MEMBER, 5, 7, 8);
  await client.set_breakpoints(MEMBER);
  await client.wait(message => /breakpoint in line 7 could not be removed. CPF9549/.test(message.body?.output));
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

const evaluate = (expression: string, context = "watch") => client.request("evaluate", { expression, context, frameId: 1 });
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

test("SQL: variables have the names of the SQL source", async () => {
  await launch({ env: { FAKE_C: "1", FAKE_SQL: "1" } });
  const view = reference("*TEXT", "SQL Object Processor Root View");
  // The program doesn't run yet
  const at = async (condition: string) => (await client.request("setBreakpoints", { source: { sourceReference: view }, breakpoints: [{ line: 10, condition }] })).breakpoints[0];
  assert.match((await at("v_name = 'A'")).message, /V_NAME is no number/);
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
  assert.match((await client.raw("evaluate", { expression: "V_NAME = 'x'", context: "repl", frameId: 1 })).message, /V_NAME can't be changed/);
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

test("SQL: the condition of a service entry point can't be checked", async () => {
  await wait_for_call({ condition: "COUNT = 99" }, {}, { FAKE_C: "1", FAKE_SQL: "1", FAKE_MAIN: "main" });
  assert.ok(client.messages.some(message => /can't be checked in SQL.*CALL1 is debugged/.test(message.body?.output)));
  await client.until_stopped("configurationDone");
  await client.request("disconnect");
});
