import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import Module from "node:module";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { HOST_FILES, host_checksum } from "../shared/hostProgram";
import { source_reference } from "../shared/sourceMap";

/** Loads the bundled extension with a stub of the vscode module and a stub of Code for IBM i */

const HOST = path.join(__dirname, "../../host/test/out/idbg");
const processes: ChildProcess[] = [];
after(() => processes.forEach(entry => entry.kill()));

test("the extension runs a session over the connection of Code for IBM i", async () => {
  const commands: string[] = [];
  const cl: string[] = [];
  const registered: string[] = [];
  const handlers = new Map<string, (element?: unknown) => Promise<unknown>>();
  const views = new Map<string, any>();
  const setting_listeners: ((event: any) => void)[] = [];
  let rows: (statement: string) => Promise<Record<string, unknown>[]> = async () => [];
  let stack: () => Promise<Record<string, unknown>[]> = async () => [];
  let choose: (items: any[]) => unknown = () => undefined;
  let typed: string | undefined;
  let started: any;
  let can_start = true;
  const last_started = () => started;
  /** Answers for the input boxes of the profile settings, by title */
  let inputs: Record<string, string> = {};
  const executed_commands: unknown[][] = [];
  let factory: any;
  let change_checkbox: (event: unknown) => Promise<void> = async () => undefined;
  let receive_custom: (event: unknown) => void = () => undefined;
  let hover: any;
  // Host program
  let program: Record<string, unknown>[] = [];
  let shell = (_command: string) => ({ code: 0, output: "" });
  const written: string[] = [];
  /** The text of the program that build.sh creates from the copied files */
  const built_text = () => `i-debugger host program ${/#define HOST_VERSION\s+"(.*)"/.exec(written[1])![1]} `
    + host_checksum(written.slice(1, HOST_FILES.length + 1).map(text => Buffer.from(text)));
  let answer: string | undefined;
  let offered: string[] = [];
  const dialogs: string[] = [];
  const dialog = async (text: string, ...items: any[]) => {
    dialogs.push(items[0]?.detail ? `${text} ${items[0].detail}` : text);
    offered = items.filter(item => typeof item === "string");
    return answer;
  };
  // Settings and breakpoints
  const settings: Record<string, Record<string, unknown> | undefined> = {};
  const user_settings: Record<string, unknown> = {};
  let breakpoints: any[] = [];
  const providers: any[] = [];
  class SourceBreakpoint {
    constructor(readonly location: any, readonly enabled = true, readonly condition?: string, readonly hitCondition?: string, readonly logMessage?: string) { }
  }
  class FunctionBreakpoint {
    constructor(readonly functionName: string, readonly enabled = true, readonly condition?: string, readonly hitCondition?: string, readonly logMessage?: string) { }
  }
  const uri = (name: string): any => ({ scheme: "file", path: name, fsPath: name, toString: () => `file://${name}` });
  const debug_uri = (query: string): any => ({ scheme: "debug", path: "ORDERS", query, toString: () => `debug:ORDERS?${query}`, with: (change: { query: string }) => debug_uri(change.query) });
  const storage = new Map<string, any>();
  const ended_listeners: ((session: unknown) => Promise<void>)[] = [];
  const stack_listeners = new Set<() => void>();
  const patterns: string[] = [];
  /** The check if a missing host program only is one without authority */
  const checks: string[] = [];
  let check_result = "CPF9810";
  let connection_settings: object = {};

  const connection = {
    client: {
      connection: {
        exec: (command: string, callback: (error: undefined, stream: unknown) => void) => {
          commands.push(command);
          if (!command.includes("/system -ebs ")) {
            // A shell command of the installation
            const listeners = new Map<string, (value: unknown) => void>();
            const text = [] as Uint8Array[];
            callback(undefined, {
              write: (data: Uint8Array) => text.push(data),
              on: (event: string, listener: (value: unknown) => void) => listeners.set(event, listener),
              stderr: { on: () => undefined },
              end: () => {
                written.push(Buffer.concat(text).toString());
                const { code, output } = shell(command);
                listeners.get("data")!(Buffer.from(output));
                listeners.get("close")!(code);
              },
            });
            return;
          }
          const host = spawn(HOST);
          processes.push(host);
          callback(undefined, {
            write: (data: string) => host.stdin.write(data),
            on: (event: string, listener: () => void) => event === "data" ? host.stdout.on("data", listener) : host.on("close", listener),
            stderr: host.stderr,
            close: () => host.kill(),
          });
        },
      },
    },
    getConfig: () => ({ libraryList: ["TESTLIB", "QGPL"], currentLibrary: "TESTLIB", ...connection_settings }),
    currentUser: "ANNA",
    runSQL: async (statement: string) => /STACK_INFO/.test(statement) ? stack() : /OBJECT_STATISTICS/.test(statement) ? program : rows(statement),
    runCL: async (command: string) => {
      if (command.startsWith("CHKOBJ")) {
        checks.push(command);
        return { success: false, data: [{ id: check_result, text: "" }] };
      }
      cl.push(command);
      return { success: true, data: [{ id: "CPC1221", text: "Job 123456/ME/ORDERS wurde an Jobwarteschlange QUSRNOMAX übergeben." }] };
    },
  };
  const disposable = { dispose: () => undefined };
  const vscode = {
    EventEmitter: class {
      private listeners: ((value: unknown) => void)[] = [];
      event = (listener: (value: unknown) => void) => { this.listeners.push(listener); return disposable; };
      fire(value: unknown) { this.listeners.forEach(listener => listener(value)); }
      dispose() { this.listeners = []; }
    },
    DebugAdapterInlineImplementation: class { constructor(readonly implementation: unknown) { } },
    languages: { registerEvaluatableExpressionProvider: (_selector: unknown, provider: unknown) => { hover ??= provider; return disposable; } },
    EvaluatableExpression: class { constructor(readonly range: unknown) { } },
    Range: class { constructor(readonly line: number, readonly from: number, readonly end_line: number, readonly to: number) { } },
    window: { createOutputChannel: () => ({ ...disposable, debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, show: () => undefined }),
      showInformationMessage: dialog, showErrorMessage: dialog, showWarningMessage: dialog,
      withProgress: (_options: unknown, task: (progress: unknown) => Promise<void>) => task({ report: () => undefined }),
      registerTreeDataProvider: (id: string, provider: unknown) => { views.set(id, provider); return disposable; },
      createTreeView: (id: string, { treeDataProvider }: { treeDataProvider: unknown }) => {
        views.set(id, treeDataProvider);
        return { ...disposable, onDidChangeCheckboxState: (listener: (event: unknown) => Promise<void>) => { change_checkbox = listener; return disposable; } };
      },
      showQuickPick: async (items: Promise<any[]>) => choose(await items),
      showInputBox: async (options: { title: string, value?: string, validateInput?: (value: string) => string | undefined }) => {
        const { [options.title]: input } = inputs;
        if (input !== undefined) {
          const problem = options.validateInput?.(input);
          if (problem)
            dialogs.push(problem);
          return problem ? undefined : input;
        }
        return options.title === "Job" ? typed
        : options.title === "User profile" ? "ben" : options.title === "Save Debug Profile" ? "night run"
          : options.title === "Procedure" ? typed : options.title === "Command for the batch job" ? options.value : "TESTLIB/ORDERS";
      },
    },
    TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
    TreeItem: class { constructor(readonly label: string) { } },
    ThemeIcon: class { constructor(readonly id: string) { } },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    DebugConfigurationProviderTriggerKind: { Dynamic: 2 },
    Uri: { joinPath: (base: any, ...parts: string[]) => uri([base.path, ...parts].join("/")), parse: (text: string) => uri(text.replace("file://", "")), file: (name: string) => uri(name) },
    Position: class { constructor(readonly line: number, readonly character: number) { } },
    Location: class { readonly range: any; constructor(readonly uri: any, start: any) { this.range = start.start ? start : { start }; } },
    SourceBreakpoint,
    FunctionBreakpoint,
    workspace: {
      fs: { readFile: async (file: any) => readFileSync(file.path) },
      textDocuments: [{ uri: uri("/work/orders/open.sql"), getText: () => "not saved yet" }],
      findFiles: async (pattern: string) => { patterns.push(pattern); return [{ ...uri("/work/orders/a.sql"), fsPath: "/work/orders/a.sql" }, { scheme: "member", toString: () => "member:/L/QSQLSRC/B.SQL" }]; },
      workspaceFolders: [{ name: "orders", uri: uri("/work/orders") }],
      getWorkspaceFolder: (file: any) => file.path.startsWith("/work/orders/") ? {} : undefined,
      asRelativePath: (file: any) => file.path.replace("/work/orders/", ""),
      getConfiguration: () => ({
        get: (key: string, fallback: unknown) => settings[key] ?? fallback,
        inspect: (key: string) => ({ workspaceValue: settings[key], globalValue: user_settings[key] }),
        update: async (key: string, value: any, target: number) => {
          (target === 1 ? user_settings : settings)[key] = value;
          setting_listeners.forEach(listener => listener({ affectsConfiguration: (name: string) => name === `i-debugger.${key}` }));
        },
      }),
      onDidChangeConfiguration: (listener: (event: any) => void) => { setting_listeners.push(listener); return disposable; },
    },
    extensions: { getExtension: () => ({ isActive: true, exports: { instance: { getConnection: () => connection } } }) },
    commands: { executeCommand: async (name: string, ...args: unknown[]) => {
      if (/settings/i.test(name)) {
        executed_commands.push([name, ...args]);
        return;
      }
      assert.equal(name, "workbench.action.debug.callStackDown");
      const item = (vscode.debug as any).activeStackItem;
      // Later than the command, as in VS Code
      setTimeout(() => {
        (vscode.debug as any).activeStackItem = { ...item, frameId: item.frameId + 1 };
        [...stack_listeners].forEach(listener => listener());
      }, 10);
    }, registerCommand: (name: string, handler: (element?: unknown) => Promise<unknown>) => { registered.push(name); handlers.set(name, handler); return disposable; } },
    debug: {
      registerDebugAdapterDescriptorFactory: (_type: string, value: unknown) => { factory = value; return disposable; },
      registerDebugConfigurationProvider: (_type: string, provider: unknown) => { providers.push(provider); return disposable; },
      onDidTerminateDebugSession: (listener: (session: unknown) => Promise<void>) => { ended_listeners.push(listener); return disposable; },
      onDidReceiveDebugSessionCustomEvent: (listener: (event: unknown) => void) => { receive_custom = listener; return disposable; },
      onDidChangeActiveStackItem: (listener: () => void) => { stack_listeners.add(listener); return { dispose: () => stack_listeners.delete(listener) }; },
      get breakpoints() { return breakpoints; },
      addBreakpoints: (added: any[]) => { breakpoints = [...breakpoints, ...added]; },
      removeBreakpoints: (removed: any[]) => { breakpoints = breakpoints.filter(entry => !removed.includes(entry)); },
      startDebugging: async (_folder: unknown, configuration: unknown) => { started = configuration; return can_start; },
    },
  };

  const loader = Module as any;
  const original = loader._load;
  loader._load = (request: string, ...rest: unknown[]) => request === "vscode" ? vscode : original(request, ...rest);
  const extension = require("../../out/extension.js");
  loader._load = original;

  extension.activate({ subscriptions: [], extensionUri: uri(path.join(__dirname, "../..")), workspaceState: { get: (key: string) => storage.get(key), update: async (key: string, value: unknown) => { storage.set(key, value); } } });
  // Hover in COBOL: the whole name
  const found = ["  CUST-NAME.", "  ."].map(text => hover.provideEvaluatableExpression({ lineAt: () => ({ text }) }, { line: 4, character: 2 })?.range);
  assert.deepEqual({ ...found[0] }, { line: 4, from: 2, end_line: 4, to: 11 });
  assert.equal(found[1], undefined);
  const { commands: contributed, debuggers: [{ variables }] } = require("../../package.json").contributes;
  assert.deepEqual(registered.sort(), [...contributed.map((entry: { command: string }) => entry.command), ...Object.values(variables)].sort());

  // Choose a job from the list
  rows = async () => [
    { JOB_NAME: "100001/ANNA/NIGHTRUN", JOB_TYPE: "BCH", JOB_STATUS: "RUN", SUBSYSTEM: "QBATCH", FUNCTION_TYPE: "PGM", FUNCTION: "NIGHT" },
    { JOB_NAME: "100002/BEN/QPADEV0001", JOB_TYPE: "INT", JOB_STATUS: "DSPW", SUBSYSTEM: "QINTER", FUNCTION_TYPE: null, FUNCTION: null },
  ];
  let shown: any[] = [];
  choose = items => { shown = items; return items.find(item => item.label === "QPADEV0001"); };
  await handlers.get("i-debugger.attach")!();
  assert.deepEqual(shown.map(item => item.label), ["5250 sessions", "QPADEV0001", "Batch jobs", "NIGHTRUN", "", "$(edit) Enter the job name..."]);
  assert.equal(started.job, "100002/BEN/QPADEV0001");
  assert.equal(started.program, "TESTLIB/ORDERS");

  // Cancelled: nothing starts
  started = undefined;
  choose = () => undefined;
  await handlers.get("i-debugger.attach")!();
  assert.equal(started, undefined);

  // The list can't be read: the name can still be typed
  rows = async () => { throw new Error("No authority"); };
  typed = "100003/anna/qpadev0002";
  choose = items => { shown = items; return items[0]; };
  assert.equal(await handlers.get("i-debugger.pickJob")!(), "100003/ANNA/QPADEV0002");
  assert.match(shown[0].detail, /No authority/);

  // The program comes from the call stack of the job. One that waits for an answer is stopped at once
  const entry = (position: number, name: string, type: string, procedure = name) => ({ ORDINAL_POSITION: position, ENTRY_TYPE: "ILE", PROGRAM_LIBRARY_NAME: "SHOPLIB",
    PROGRAM_NAME: name, PROCEDURE_NAME: procedure, STATEMENT_IDENTIFIERS: `000000000${position}`, OBJTYPE: type });
  const attached = async (job_name: string, program_name?: string) => {
    const lists: any[][] = [];
    started = undefined;
    choose = items => { lists.push(items); return items.find(item => item.label === (lists.length === 1 ? job_name : program_name)); };
    await handlers.get("i-debugger.attach")!();
    const { type: _type, request: _request, name: _name, ...configuration } = started ?? {};
    return { lists, configuration };
  };
  rows = async statement => {
    if (!/JOBLOG_INFO/.test(statement))
      return ["RUN 1", "MSGW 2", "MSGW 3"].map(text => text.split(" ")).map(([status, number]) =>
        ({ JOB_NAME: `10000${number}/ANNA/JOB${number}`, JOB_TYPE: "BCH", JOB_STATUS: status, SUBSYSTEM: "QBATCH", FUNCTION_TYPE: null, FUNCTION: null }));
    if (/100003/.test(statement))
      throw new Error("No authority");
    return [{ MESSAGE_ID: "RNQ0102", MESSAGE_TEXT: "Divide by zero" }];
  };
  stack = async () => [entry(2, "INVOICE", "*PGM"), entry(3, "TAXSRV", "*SRVPGM", "ADDTAX")];
  const waiting_job = await attached("JOB2");
  assert.deepEqual(waiting_job.lists.map(items => items.map(({ label }) => label)), [["Waiting for an answer to a message", "JOB3", "JOB2", "Batch jobs", "JOB1", "", "$(edit) Enter the job name..."]]);
  assert.deepEqual(waiting_job.lists[0].slice(1, 3).map(({ detail }) => detail), ["MSGW  ·  QBATCH", "MSGW  ·  QBATCH  ·  RNQ0102: Divide by zero"]);
  assert.deepEqual(waiting_job.configuration, { job: "100002/ANNA/JOB2", program: "SHOPLIB/INVOICE", servicePrograms: ["SHOPLIB/TAXSRV"], __waitsFor: "RNQ0102: Divide by zero" });
  const told = () => dialogs.filter(text => /Job 100002\/ANNA\/JOB2 waits for an answer: RNQ0102: Divide by zero/.test(text)).length;
  assert.equal(told(), 1);
  // Not if the session can't start
  can_start = false;
  await attached("JOB2");
  can_start = true;
  assert.equal(told(), 1);

  // Several programs, or a job that doesn't wait: choose
  const running = await attached("JOB1", "SHOPLIB/INVOICE");
  assert.deepEqual(running.lists[1].map(({ label, description }) => [label, description]),
    [["SHOPLIB/INVOICE", "statement 2"], ["", undefined], ["$(edit) Enter another program...", undefined]]);
  assert.deepEqual(running.configuration, { job: "100001/ANNA/JOB1", program: "SHOPLIB/INVOICE", servicePrograms: ["SHOPLIB/TAXSRV"] });
  stack = async () => [entry(2, "MENU", "*PGM"), entry(3, "INVOICE", "*PGM", "PRINT")];
  const several = await attached("JOB3", "SHOPLIB/MENU");
  assert.deepEqual(several.lists[1].slice(0, 2).map(({ label, description }) => [label, description]),
    [["SHOPLIB/INVOICE", "active  ·  procedure PRINT  ·  statement 3"], ["SHOPLIB/MENU", "statement 2"]]);
  assert.deepEqual(several.configuration, { job: "100003/ANNA/JOB3", program: "SHOPLIB/MENU", additionalPrograms: ["SHOPLIB/INVOICE"], __waitsFor: "" });
  assert.deepEqual((await attached("JOB3")).configuration, {});
  // Another program, no program at all, or the call stack can't be read: enter it. The job is stopped at once, too
  assert.deepEqual((await attached("JOB3", "$(edit) Enter another program...")).configuration,
    { job: "100003/ANNA/JOB3", program: "TESTLIB/ORDERS", additionalPrograms: ["SHOPLIB/INVOICE", "SHOPLIB/MENU"], __waitsFor: "" });
  for (const no_program of [async () => [], async () => { throw new Error("No authority"); }]) {
    stack = no_program;
    const { lists, configuration } = await attached("JOB2");
    assert.equal(lists.length, 1);
    assert.deepEqual(configuration, { job: "100002/ANNA/JOB2", program: "TESTLIB/ORDERS", __waitsFor: "RNQ0102: Divide by zero" });
  }
  choose = items => items.find(item => item.label === "JOB2");
  await handlers.get("i-debugger.attach")!({ object: { library: "SHOPLIB", name: "MENU", type: "*PGM" } });
  assert.deepEqual([last_started().program, last_started().__waitsFor], ["SHOPLIB/MENU", "RNQ0102: Divide by zero"]);

  // A job log that takes too long: the list has no text for this job, and there are never many queries at the same time
  let [open, most] = [0, 0];
  rows = async statement => {
    if (!/JOBLOG_INFO/.test(statement))
      return Array.from({ length: 9 }, (_, i) => ({ JOB_NAME: `10000${i}/ANNA/JOB${i}`, JOB_TYPE: "BCH", JOB_STATUS: "MSGW", SUBSYSTEM: "QBATCH", FUNCTION_TYPE: null, FUNCTION: null }));
    most = Math.max(most, ++open);
    if (/100005/.test(statement))
      return new Promise(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 5));
    open--;
    return [{ MESSAGE_ID: "RNQ0102", MESSAGE_TEXT: "Divide by zero" }];
  };
  const { lists: [slow_list] } = await attached("none");
  assert.deepEqual(slow_list.filter(({ job }) => job && !job.message).map(({ label }) => label), ["JOB5"]);
  assert.equal(most, 4);
  rows = async () => { throw new Error("No authority"); };

  // Wait for a call
  await handlers.get("i-debugger.waitForCall")!();
  const waiting = last_started();
  assert.deepEqual([waiting.request, waiting.program, waiting.serviceEntryPoint], ["attach", "TESTLIB/ORDERS", { user: "BEN" }]);

  // From the Object Browser of Code for IBM i: the program is known
  const node = (name: string, type = "*PGM") => ({ object: { library: "SHOPLIB", name, type, attribute: "RPGLE", text: "" }, path: `SHOPLIB/${name}` });
  await handlers.get("i-debugger.debugBatch")!(node("INVOICE"));
  assert.deepEqual([last_started().request, last_started().program, last_started().command], ["launch", "SHOPLIB/INVOICE", "CALL PGM(SHOPLIB/INVOICE)"]);
  choose = items => items.find(item => item.label === "$(edit) Enter the job name...");
  await handlers.get("i-debugger.attach")!(node("INVOICE"));
  assert.deepEqual([last_started().job, last_started().program], ["100003/ANNA/QPADEV0002", "SHOPLIB/INVOICE"]);
  await handlers.get("i-debugger.waitForCall")!(node("INVOICE"));
  assert.deepEqual([last_started().program, last_started().serviceEntryPoint], ["SHOPLIB/INVOICE", { user: "BEN" }]);
  // A service program needs a procedure
  typed = "addTax";
  await handlers.get("i-debugger.waitForCall")!(node("TAXSRV", "*SRVPGM"));
  const { name: waiting_name, program: no_program, serviceEntryPoint: point } = last_started();
  assert.deepEqual([waiting_name, no_program, point], ["Wait for a call of addTax in SHOPLIB/TAXSRV", undefined, { user: "BEN", serviceProgram: "SHOPLIB/TAXSRV", procedure: "addTax" }]);
  started = typed = undefined;
  await handlers.get("i-debugger.waitForCall")!(node("TAXSRV", "*SRVPGM"));
  assert.equal(started, undefined);
  // Anything else: the program is asked for as usual
  await handlers.get("i-debugger.debugBatch")!(node("ORDERS", "*FILE"));
  assert.equal(last_started().program, "TESTLIB/ORDERS");

  // The host program is missing: nothing happens without the consent of the user
  const configuration = { type: "i-debugger", request: "launch", name: "Orders", program: "TESTLIB/ORDERS", watch: ["COUNT"] };
  const resolve = (value: object = configuration) => providers[0].resolveDebugConfigurationWithSubstitutedVariables(undefined, value);
  answer = undefined;
  assert.equal(await resolve(), undefined);
  assert.match(dialogs.at(-1)!, /Install the host program/);
  assert.equal(commands.length, 0);

  // SQL also returns nothing if the user has no authority to the library. Then an installation can't work
  assert.deepEqual(checks, ["CHKOBJ OBJ(IDEBUGGER/IDBG) OBJTYPE(*PGM) AUT(*USE)"]);
  for (const id of ["CPF9820", "CPF9821"]) {
    check_result = id;
    offered = [];
    assert.equal(await resolve(), undefined);
    assert.match(dialogs.at(-1)!, /You have no authority to IDEBUGGER\/IDBG/);
    assert.deepEqual(offered, []);
  }
  assert.equal(commands.length, 0);
  check_result = "CPF9801";

  // The user agrees: upload, build, clean up, check
  answer = "Install";
  shell = command => {
    if (command.includes("build.sh\" "))
      program = [{ OBJTEXT: `${built_text()}   ` }];
    return { code: 0, output: "" };
  };
  assert.equal(await resolve(), configuration);
  assert.equal(commands.length, HOST_FILES.length + 3);
  assert.match(commands[0], /umask 077; mkdir/);
  assert.match(written[1], /int main\(int argc/);
  assert.match(written[HOST_FILES.length], /CRTCMOD/);
  assert.match(commands.at(-2)!, /build\.sh" '\\''IDEBUGGER'\\''/);
  assert.match(commands.at(-1)!, /rmdir/);
  assert.match(dialogs.at(-1)!, /is installed/);

  // It is there now: no more questions
  const count = dialogs.length;
  await resolve();
  assert.equal(dialogs.length, count);

  // The same version from other sources: the user decides
  const uploaded = commands.length;
  program = [{ OBJTEXT: built_text().replace(/\d+$/, "1") }];
  answer = undefined;
  assert.equal(await resolve(), undefined);
  assert.match(dialogs.at(-1)!, /^Update the host program .* built from other sources/);
  assert.deepEqual(offered, ["Update", "Start Anyway"]);
  answer = "Start Anyway";
  assert.equal(await resolve(), configuration);
  assert.equal(commands.length, uploaded);
  answer = undefined;
  await handlers.get("i-debugger.installHost")!();
  assert.match(dialogs.at(-1)!, /^Update the host program .* built from other sources/);
  assert.deepEqual(offered, ["Update"]);
  answer = "Update";
  assert.equal(await resolve(), configuration);
  assert.match(dialogs.at(-1)!, /is installed/);
  assert.deepEqual(program, [{ OBJTEXT: `${built_text()}   ` }]);
  // The files arrive changed: this must not look like a success
  program = [{ OBJTEXT: built_text().replace(/\d+$/, "1") }];
  const build = shell;
  shell = () => ({ code: 0, output: "" });
  assert.equal(await resolve(), undefined);
  assert.match(dialogs.at(-1)!, /could not be installed. .* from other sources/);
  shell = build;

  // The build fails: the session doesn't start, the messages are shown and the files are removed
  program = [{ OBJTEXT: "i-debugger host program" }];
  answer = "Update";
  shell = command => command.includes("build.sh\" ") ? { code: 1, output: "The ILE C compiler is not installed\n" } : { code: 0, output: "" };
  assert.equal(await resolve(), undefined);
  assert.match(dialogs.at(-1)!, /could not be installed. The ILE C compiler is not installed/);
  assert.match(commands.at(-1)!, /rmdir/);

  // A newer program: no downgrade, but the session starts
  program = [{ OBJTEXT: "i-debugger host program 99.0.0" }];
  const executed = commands.length;
  assert.equal(await resolve(), configuration);
  assert.match(dialogs.at(-1)!, /is newer than this extension/);
  await handlers.get("i-debugger.installHost")!();
  assert.equal(commands.length, executed);

  // A program of somebody else is never replaced
  program = [{ OBJTEXT: "Something else" }];
  assert.equal(await resolve(), undefined);
  assert.match(dialogs.at(-1)!, /is not the host program/);
  commands.length = 0;

  // Breakpoints of the source from IBM i that sessions have set before: two of them at the same line
  const saved_breakpoints = breakpoints;
  const text_source = source_reference(["TESTLIB", "ORDERS", "*PGM", "ORDERS", "*TEXT", "SOURCE FILE"]);
  const in_session = (session: string, line: number, reference: number, condition?: string) =>
    new SourceBreakpoint({ uri: debug_uri(`session=${session}&ref=${reference}`), range: { start: { line } } }, true, condition);
  breakpoints = [in_session("old1", 5, text_source), in_session("old2", 5, text_source, "COUNT = 1"), in_session("old2", 7, text_source), in_session("old2", 5, 99),
    in_session("s1", 7, text_source + 1), in_session("active", 9, text_source + 3), in_session("old3", 11, text_source + 4)];
  // Another session with this source is active
  const other_adapter = factory.createDebugAdapterDescriptor({ id: "active", name: "Orders", configuration: { ...configuration, job: "123456/ME/X" } }).implementation;
  const vscode_session = { id: "s1", name: "Orders", configuration: { ...configuration, job: "123456/ME/X" } };
  const adapter = factory.createDebugAdapterDescriptor(vscode_session).implementation;
  const messages: any[] = [];
  adapter.onDidSendMessage((message: unknown) => messages.push(message));
  const wait = async (matches: (message: any) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const found = messages.find(matches);
      if (found)
        return found;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`Timeout: ${JSON.stringify(messages)}`);
  };

  adapter.handleMessage({ seq: 1, type: "request", command: "launch", arguments: { program: "TESTLIB/ORDERS", stopOnEntry: false } });
  const response = await wait(message => message.request_seq === 1);
  assert.ok(response.success, response.message);
  await wait(message => message.event === "initialized");
  assert.deepEqual(breakpoints.map(entry => [entry.location.uri.query, entry.location.range.start.line, entry.condition]).sort(), [
    [`session=active&ref=${text_source + 3}`, 9, undefined],
    ["session=old2&ref=99", 5, undefined],                 // another source
    // The number of the new session
    [`session=s1&ref=${text_source + 1}`, 11, undefined],
    [`session=s1&ref=${text_source + 1}`, 5, "COUNT = 1"],
    [`session=s1&ref=${text_source + 1}`, 7, undefined],
  ]);
  breakpoints = saved_breakpoints;
  other_adapter.dispose();

  // Answer the message of a job: that of the session, or directly after the start
  const answer_message = handlers.get("i-debugger.answerMessage")!;
  await answer_message();
  assert.match(dialogs.at(-1)!, /no active debug session/);
  let job = "123456/ANNA/ORDERS";
  Object.assign(vscode.debug, { activeDebugSession: { id: "1", type: "i-debugger", customRequest: async () => ({ job }) } });
  const inquiry = { MESSAGE_QUEUE_LIBRARY: "SHOPLIB", MESSAGE_QUEUE_NAME: "SHOPQ", MESSAGE_KEY: "000001F0", MESSAGE_ID: "RNQ0102", MESSAGE_TEXT: "Divide by zero", MESSAGE_FILE_LIBRARY: "QSYS",
    MESSAGE_FILE_NAME: "QRNXMSG", MESSAGE_SECOND_LEVEL_TEXT: "&B C -- Cancel. &B G -- Go on." };
  let queries: string[] = [];
  rows = async statement => {
    queries.push(statement);
    // It is in another message queue, and the message file can't be read
    if (/MESSAGE_FILE_DATA/.test(statement))
      throw new Error("No authority");
    return /QSYSOPR/.test(statement) ? [] : [inquiry];
  };
  const commands_before = cl.length;
  const sent = () => cl.splice(commands_before);
  choose = items => { shown = items; return items[1]; };
  await answer_message();
  assert.deepEqual(shown.map(({ label, detail }) => [label, detail]), [["C", "Cancel."], ["G", "Go on."], ["", undefined], ["$(edit) Enter another answer...", undefined]]);
  assert.deepEqual(sent(), ["SNDRPY MSGKEY(X'000001F0') MSGQ(SHOPLIB/SHOPQ) RPY('G') RMV(*NO)"]);
  assert.match(dialogs.at(-1)!, /has the answer G/);
  assert.equal(queries.length, 3);
  // Typed, also if nothing is known about the answers
  inputs = { "Answer for job 123456/ANNA/ORDERS": "it's" };
  choose = items => items.at(-1);
  await answer_message();
  rows = async () => [{ ...inquiry, MESSAGE_ID: null, MESSAGE_SECOND_LEVEL_TEXT: null }];
  choose = () => assert.fail("no list");
  await answer_message();
  assert.deepEqual(sent(), Array(2).fill("SNDRPY MSGKEY(X'000001F0') MSGQ(SHOPLIB/SHOPQ) RPY('it''s') RMV(*NO)"));
  inputs = {};
  // Cancelled, no message, an error, and no job yet
  rows = async () => [inquiry];
  choose = () => undefined;
  await answer_message();
  rows = async () => [];
  await answer_message();
  assert.match(dialogs.at(-1)!, /No message queue has a message of job 123456\/ANNA\/ORDERS/);
  rows = async () => { throw new Error("No authority"); };
  await answer_message();
  assert.equal(dialogs.at(-1), "No authority");
  job = "";
  await answer_message();
  assert.match(dialogs.at(-1)!, /no active debug session/);
  Object.assign(vscode.debug, { activeDebugSession: undefined });
  // The button of the message for a job that waits
  rows = async statement => /ACTIVE_JOB_INFO/.test(statement) ? [{ JOB_NAME: "100002/ANNA/JOB2", JOB_TYPE: "BCH", JOB_STATUS: "MSGW" }] : /JOBLOG_INFO/.test(statement) ? [] : (queries.push(statement), [inquiry]);
  queries = [];
  answer = "Answer Message";
  choose = items => items.find(item => item.label === "JOB2" || item.label === "C");
  await handlers.get("i-debugger.attach")!();
  for (const end = Date.now() + 2_000; cl.length === commands_before && Date.now() < end;)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(queries[0], /100002\/ANNA\/JOB2/);
  assert.deepEqual(sent(), ["SNDRPY MSGKEY(X'000001F0') MSGQ(SHOPLIB/SHOPQ) RPY('C') RMV(*NO)"]);
  // The same when the job waits later. Not if the session was attached to a waiting job and has not stopped yet, nor for another debugger
  const dialogs_before = dialogs.length;
  receive_custom({ session: { id: "9", type: "i-debugger", configuration: last_started() }, event: "i-debugger.waits", body: { job: "100002/ANNA/JOB2" } });
  receive_custom({ session: { id: "9", type: "node", configuration: {} }, event: "i-debugger.waits", body: { job: "100002/ANNA/JOB2" } });
  assert.equal(dialogs.length, dialogs_before);
  receive_custom({ session: { id: "9", type: "i-debugger", configuration: {} }, event: "i-debugger.waits", body: { job: "100002/ANNA/JOB2" } });
  assert.match(dialogs.at(-1)!, /^Job 100002\/ANNA\/JOB2 waits for the answer to a message/);
  for (const end = Date.now() + 2_000; cl.length === commands_before && Date.now() < end;)
    await new Promise(resolve => setTimeout(resolve, 5));
  answer = undefined;
  assert.deepEqual(sent(), ["SNDRPY MSGKEY(X'000001F0') MSGQ(SHOPLIB/SHOPQ) RPY('C') RMV(*NO)"]);

  // Switch the debug view: without a session, with one view, with several
  const switch_view = handlers.get("i-debugger.switchView")!;
  const custom: unknown[] = [];
  let debug_views: object[] = [{ view: 1, module: "ORDERS", description: "SOURCE", is_current: true }];
  await switch_view();
  assert.match(dialogs.at(-1)!, /no active debug session/);
  const active = { id: "1", type: "i-debugger", customRequest: async (name: string, args: object) => {
    custom.push([name, args]);
    // VS Code reads the call stack again and selects its top
    if (name === "selectDebugView") setTimeout(() => {
      Object.assign(vscode.debug, { activeStackItem: { session: active, threadId: 1, frameId: 1 } });
      [...stack_listeners].forEach(listener => listener());
    }, 10);
    return { views: debug_views };
  } };
  Object.assign(vscode.debug, { activeDebugSession: active, activeStackItem: { session: active, threadId: 1, frameId: 4 } });
  await switch_view();
  assert.match(dialogs.at(-1)!, /ORDERS has only one debug view/);
  debug_views = [...debug_views, { view: 2, module: "ORDERS", description: "LISTING", is_current: false }];
  choose = items => { shown = items; return items[1]; };
  custom.length = 0;
  await switch_view();
  assert.deepEqual(shown.map(({ label, description }) => [label, description]), [["SOURCE", "current"], ["LISTING", undefined]]);
  assert.deepEqual(custom, [["debugViews", { frameId: 4 }], ["selectDebugView", { frameId: 4, view: 2, as_text: undefined }]]);
  assert.equal((vscode.debug as any).activeStackItem.frameId, 4);
  assert.equal(stack_listeners.size, 0);
  active.customRequest = async () => { throw new Error("The program must be stopped"); };
  await switch_view();
  assert.match(dialogs.at(-1)!, /must be stopped/);

  adapter.handleMessage({ seq: 2, type: "request", command: "configurationDone" });
  await wait(message => message.event === "terminated");
  adapter.dispose();

  assert.deepEqual(commands, ["/QOpenSys/usr/bin/env -i QIBM_MULTI_THREADED=N /QOpenSys/usr/bin/system -ebs 'CALL PGM(IDEBUGGER/IDBG) PARM('\\''IDEBUGGER'\\'')'"]);
  assert.deepEqual(cl, ["SBMJOB CMD(CALL PGM(TESTLIB/ORDERS)) JOB(ORDERS) JOBQ(QSYS/QUSRNOMAX) HOLD(*YES) INLLIBL(TESTLIB QGPL) CURLIB(TESTLIB) MSGQ(*USRPRF)"]);

  // Threads are only allowed if the user wants them
  const threads = factory.createDebugAdapterDescriptor({ id: "s2", name: "Threads", configuration: { ...configuration, job: "123456/ME/X", multiThreaded: true } }).implementation;
  threads.handleMessage({ seq: 1, type: "request", command: "launch", arguments: { program: "TESTLIB/ORDERS", multiThreaded: true } });
  while (cl.length < 2)
    await new Promise(resolve => setTimeout(resolve, 20));
  threads.dispose();
  assert.match(cl[1], / ALWMLTTHD\(\*YES\)$/);

  // The view in the activity bar: empty until a profile is saved
  const { views: { "i-debugger": [{ id: view_id }, { id: entries_id }, { id: history_id }] }, menus, breakpoints: languages } = require("../../package.json").contributes;
  // Languages in which VS Code lets the user click a breakpoint
  assert.ok(["rpgle", "sqlrpgle", "sql", "cl", "c", "cpp"].every(language => languages.some((entry: any) => entry.language === language)));
  const view = views.get(view_id);
  let refreshed = 0;
  view.onDidChangeTreeData(() => refreshed++);
  assert.deepEqual(view.getChildren(), []);
  // Which commands the Object Browser shows. OPM programs can't have a service entry point.
  const object_menu = (item: string) => [menus["view/item/context"].find((entry: any) => entry.submenu === "i-debugger.object"), ...menus["i-debugger.object"]]
    .filter(({ when }) => new RegExp(/viewItem =~ \/(.*)\/$/.exec(when)![1]).test(item)).map(({ submenu, command }) => submenu ? "menu" : command.replace("i-debugger.", ""));
  const every_command = ["menu", "debugBatch", "attach", "waitForCall", "addServiceEntry", "createProfile"];
  const for_opm = [...every_command.slice(0, 3), "createProfile"];
  for (const [item, expected] of [["object.pgm.RPGLE", every_command], ["object.pgm.CLE_readonly", every_command], ["object.pgm.CLP", for_opm],
      ["object.pgm.RPG", for_opm], ["object.srvpgm.CLLE", ["menu", "waitForCall", "addServiceEntry", "createProfile"]], ["object.file.PF", []]] as [string, string[]][])
    assert.deepEqual(object_menu(item), expected, item);

  for (const { command, when } of [...menus["view/title"], ...menus["view/item/context"].filter((entry: any) => !entry.submenu)]) {
    assert.ok(registered.includes(command), command);
    assert.ok(when.includes(`view == ${view_id}`) || when.includes(`view == ${history_id}`) || when.includes(`view == ${entries_id}`));
  }

  // Save the session as a profile
  const at = (file: string, line: number, enabled = true, condition?: string) =>
    new SourceBreakpoint({ uri: uri(file), range: { start: { line } } }, enabled, condition);
  breakpoints = [at("/work/orders/src/orders.rpgle", 11, true, "COUNT = 5"), at("/other/lib.rpgle", 0, false)];

  // The history: the first session was before the one with threads. It gets the breakpoints of its end.
  const history = views.get(history_id);
  assert.deepEqual(history.getChildren().map((entry: any) => entry.name), ["Threads", "Orders"]);
  await ended_listeners[0](vscode_session);
  await ended_listeners[0](vscode_session);                // twice doesn't matter
  const [latest, ...earlier] = history.getChildren();
  assert.deepEqual([latest.name, earlier.length], ["Orders", 1]);
  assert.deepEqual(history.getChildren(latest), []);
  assert.deepEqual(latest.profile, {
    configuration: { request: "launch", program: "TESTLIB/ORDERS", job: "${command:pickJob}" },
    breakpoints: [{ source: "src/orders.rpgle", line: 12, condition: "COUNT = 5" }, { source: "file:///other/lib.rpgle", line: 1, enabled: false }],
    watch: ["COUNT"],
  });
  assert.match(history.getTreeItem(latest).description, /TESTLIB\/ORDERS$/);
  const at_the_end = breakpoints;
  breakpoints = [at("/work/orders/src/mine.rpgle", 3)];
  await handlers.get("i-debugger.startHistory")!(latest);
  assert.equal(breakpoints.length, 1);                     // the user can still cancel the question for the job
  assert.equal(await resolve(last_started()), undefined);  // the host program is missing
  assert.equal(breakpoints.length, 1);
  program = [{ OBJTEXT: built_text() }];
  const from_history = await resolve(last_started());
  assert.deepEqual(from_history, { type: "i-debugger", request: "launch", name: "Orders", program: "TESTLIB/ORDERS", job: "${command:pickJob}", watch: ["COUNT"] });
  assert.equal(breakpoints.length, 3);                     // the own one stays
  breakpoints = [];
  await resolve(last_started());
  assert.equal(breakpoints.length, 0);                     // not again when the session is restarted
  choose = items => { shown = items; return items[1]; };
  await handlers.get("i-debugger.deleteHistory")!();
  assert.deepEqual(shown.map(({ label }) => label), ["Orders", "Threads"]);
  assert.equal(history.getChildren().length, 1);
  await handlers.get("i-debugger.saveHistory")!(latest);
  assert.deepEqual((settings.profiles as any)["night run"], latest.profile);
  settings.profiles = undefined;
  answer = undefined;
  await handlers.get("i-debugger.clearHistory")!();
  assert.equal(history.getChildren().length, 1);
  answer = "Remove";
  await handlers.get("i-debugger.clearHistory")!();
  assert.deepEqual(history.getChildren(), []);
  for (let i = 0; i < 25; i++)
    await ended_listeners[0]({ id: `h${i}`, name: `h${i}`, configuration: {} });
  assert.deepEqual(history.getChildren(), []);             // unknown sessions
  breakpoints = at_the_end;
  refreshed = 0;

  // Breakpoints of all kinds and watches
  breakpoints = [new FunctionBreakpoint("ADD", true, undefined, "% 3", "in ADD"), ...at_the_end];
  storage.set("lastProfile", undefined);
  await handlers.get("i-debugger.saveProfile")!();
  assert.deepEqual((settings.profiles as any)["night run"].breakpoints[0], { function: "ADD", hitCondition: "% 3", logMessage: "in ADD" });
  (settings.profiles as any)["night run"].breakOnChange = ["COUNT"];
  breakpoints = [];
  await handlers.get("i-debugger.startProfile")!("night run");
  assert.deepEqual(last_started().breakOnChange, [{ variable: "COUNT" }]);
  program = [{ OBJTEXT: built_text() }];
  await resolve(last_started());
  assert.ok(breakpoints.length === 3 && breakpoints[0] instanceof FunctionBreakpoint && breakpoints[0].logMessage === "in ADD");
  settings.profiles = undefined;
  breakpoints = at_the_end;
  refreshed = 0;
  await handlers.get("i-debugger.saveProfile")!();
  assert.deepEqual(settings.profiles, { "night run": {
    configuration: { request: "launch", program: "TESTLIB/ORDERS", job: "${command:pickJob}", multiThreaded: true },
    breakpoints: [{ source: "src/orders.rpgle", line: 12, condition: "COUNT = 5" }, { source: "file:///other/lib.rpgle", line: 1, enabled: false }],
    watch: ["COUNT"],
  } });

  assert.equal(refreshed, 1);
  assert.deepEqual(view.getChildren(), ["night run"]);
  const item = view.getTreeItem("night run");
  assert.deepEqual([item.label, item.description, item.contextValue], ["night run", "TESTLIB/ORDERS", "profile"]);
  assert.match(item.tooltip, /2 breakpoints {2}· {2}1 watched variables/);
  assert.deepEqual(view.getChildren("night run"), []);

  // Start it from the list and from "Run and Debug"
  program = [{ OBJTEXT: built_text() }];
  breakpoints = [at("/work/orders/src/orders.rpgle", 11), at("/work/orders/src/mine.rpgle", 3)];
  choose = items => { shown = items; return items[0]; };
  await handlers.get("i-debugger.startProfile")!();
  assert.equal(shown[0].detail, "2 breakpoints  ·  1 watched variables");
  assert.deepEqual(started, { type: "i-debugger", request: "launch", name: "night run", program: "TESTLIB/ORDERS",
    job: "${command:pickJob}", profile: "night run", multiThreaded: true, watch: ["COUNT"] });
  assert.deepEqual(providers[1].provideDebugConfigurations(), [started]);
  // From the view: without a question
  const from_list = started;
  started = undefined;
  choose = () => { throw new Error("No list expected"); };
  await handlers.get("i-debugger.startProfile")!("night run");
  assert.deepEqual(last_started(), from_list);
  await resolve(started);
  assert.deepEqual(breakpoints.map(entry => [entry.location.uri.path, entry.location.range.start.line, entry.enabled, entry.condition]), [
    ["/work/orders/src/mine.rpgle", 3, true, undefined],
    ["/work/orders/src/orders.rpgle", 11, true, "COUNT = 5"],
    ["/other/lib.rpgle", 0, false, undefined],
  ]);

  // A profile that doesn't exist: no session, and no breakpoint is lost
  const before = breakpoints;
  assert.equal(await resolve({ ...last_started(), profile: "nix" }), undefined);
  assert.match(dialogs.at(-1)!, /no debug profile "nix"/);
  assert.deepEqual(breakpoints, before);

  // The same name in the user settings: the one of the workspace is used
  user_settings.profiles = { "night run": { configuration: { request: "launch", program: "OTHER/PGM", jobQueue: "A/B" }, breakpoints: [] } };
  assert.deepEqual(providers[1].provideDebugConfigurations(), [started]);
  user_settings.profiles = undefined;

  // Change its settings: the list comes again after each change, until it is closed
  const edit = async (name: string | undefined, picks: string[], texts: Record<string, string> = {}) => {
    const wanted = [...picks];
    inputs = texts;
    const lists: any[][] = [];
    choose = items => {
      lists.push(items);
      const label = wanted.shift();
      const item = items.find(entry => entry.label === label);
      assert.ok(label === undefined || item, label);
      return item;
    };
    await handlers.get("i-debugger.editProfile")!(name);
    inputs = {};
    assert.deepEqual(wanted, []);
    return lists.map(items => Object.fromEntries(items.map(({ label, description }) => [label, description])));
  };
  const profile = (name = "night run") => (settings.profiles as any)[name];
  const before_edit = profile();
  settings.profiles = { first: before_edit, "night run": before_edit, last: { configuration: 1 } };
  let lists = await edit("night run", ["Command", "Stop at the first statement", "Never"], { Command: "CALL PGM(TESTLIB/ORDERS) PARM('A')" });
  assert.equal(lists[0].Command, "(CALL PGM(TESTLIB/ORDERS))");
  assert.equal(lists[1].Command, "CALL PGM(TESTLIB/ORDERS) PARM('A')");
  assert.equal(lists[2]["Only if no breakpoint is set"], "current");
  assert.equal(lists[3]["Stop at the first statement"], "Never");
  assert.equal(lists[3]["$(json) Open settings.json"], "Everything else: 2 breakpoints, 0 breaks on value change");
  assert.deepEqual(profile(), { ...before_edit, configuration: { ...before_edit.configuration, command: "CALL PGM(TESTLIB/ORDERS) PARM('A')", stopOnEntry: false } });
  assert.equal(before_edit.configuration.command, undefined);            // the settings of VS Code must not be changed in place
  await handlers.get("i-debugger.startProfile")!("night run");
  assert.deepEqual([last_started().command, last_started().stopOnEntry], ["CALL PGM(TESTLIB/ORDERS) PARM('A')", false]);
  // Wrong or cancelled: nothing changes
  const kept = settings.profiles;
  await edit("night run", ["Program"], { Program: "ORDERS" });
  assert.match(dialogs.at(-1)!, /LIBRARY\/OBJECT/);
  // launch.json with the name of a profile
  const complete = (value: object) => providers[0].resolveDebugConfiguration(undefined, value);
  const named = { type: "i-debugger", request: "launch", name: "n", profile: "night run" };
  const completed = complete(named);
  assert.ok(completed.program && completed.profile === "night run" && completed.name === "n", JSON.stringify(completed));
  assert.equal(complete({ ...named, program: "L/OTHER" }).program, "L/OTHER");
  // A wrong name is reported later
  const wrong = { ...named, profile: "unknown" };
  assert.equal(complete(wrong), wrong);
  await edit("night run", ["Name"], { Name: "last" });
  assert.match(dialogs.at(-1)!, /already is a profile/);
  await edit("nix", []);
  assert.equal(settings.profiles, kept);
  // Rename: it stays at its place in the list, and the next change is for the new name
  lists = await edit(undefined, ["night run", "Name", "Job queue"], { Name: " day run ", "Job queue": "a/b" });
  assert.equal(lists[2].Name, "day run");
  assert.deepEqual(Object.keys(settings.profiles as object), ["first", "day run", "last"]);
  assert.equal(profile("day run").configuration.jobQueue, "A/B");
  assert.equal(storage.get("profile"), "day run");
  // The breakpoints are in the settings
  await edit("day run", ["$(json) Open settings.json"]);
  assert.deepEqual(executed_commands, [["workbench.action.openWorkspaceSettingsFile", { revealSetting: { key: "i-debugger.profiles", edit: true } }]]);
  // A profile of the user settings stays there
  user_settings.profiles = { mine: { configuration: { request: "launch", program: "A/B" } } };
  const workspace_profiles = settings.profiles;
  await edit("mine", ["Program", "$(json) Open settings.json"], { Program: "A/C" });
  assert.deepEqual(user_settings.profiles, { mine: { configuration: { request: "launch", program: "A/C" } } });
  assert.equal(settings.profiles, workspace_profiles);
  assert.equal(executed_commands[1][0], "workbench.action.openSettingsJson");
  user_settings.profiles = undefined;
  settings.profiles = { "night run": before_edit };
  choose = () => { throw new Error("No list expected"); };

  // A new one without a session. Its settings can be changed at once
  const create = async (picks: string[], texts: Record<string, string> = {}, item?: unknown) => {
    const wanted = [...picks];
    const titles: string[] = [];
    inputs = texts;
    choose = items => {
      titles.push(items[0].label);
      const label = wanted.shift();
      return items.find(entry => entry.label === label);
    };
    await handlers.get("i-debugger.createProfile")!(item);
    inputs = {};
    assert.deepEqual(wanted, []);
    return titles.length;
  };
  breakpoints = [at("/work/orders/src/mine.rpgle", 3)];
  const NEW = "Create Debug Profile";
  assert.equal(await create(["Debug a program in batch", "Command"], { [NEW]: " new one ", Command: "CALL TESTLIB/ORDERS", "Program to debug": " testlib/orders " }), 3);
  assert.deepEqual(profile("new one"), { configuration: { request: "launch", program: "TESTLIB/ORDERS", command: "CALL TESTLIB/ORDERS" }, breakpoints: [], watch: [] });
  await create(["Attach to a job"], { [NEW]: "job" }, node("INVOICE"));
  assert.deepEqual(profile("job").configuration, { request: "attach", program: "SHOPLIB/INVOICE", job: "${command:pickJob}" });
  await create(["Wait for a program call"], { [NEW]: "call" }, node("INVOICE"));
  assert.deepEqual(profile("call").configuration, { request: "attach", program: "SHOPLIB/INVOICE", serviceEntryPoint: { user: "BEN" } });
  // A service program can only wait for a call, so the only list is the one of the settings
  assert.equal(await create([], { [NEW]: "service", Procedure: "addTax" }, node("TAXSRV", "*SRVPGM")), 1);
  assert.deepEqual(profile("service").configuration, { request: "attach", serviceEntryPoint: { user: "BEN", serviceProgram: "SHOPLIB/TAXSRV", procedure: "addTax" } });
  assert.deepEqual(["job", "service"].map(name => view.getTreeItem(name).description), ["SHOPLIB/INVOICE", "SHOPLIB/TAXSRV"]);
  // They start like the others
  await handlers.get("i-debugger.startProfile")!("new one");
  assert.deepEqual(last_started(), { type: "i-debugger", request: "launch", name: "new one", program: "TESTLIB/ORDERS", command: "CALL TESTLIB/ORDERS", watch: [], profile: "new one" });
  // Cancelled, or the name is used already: nothing is saved
  const all = settings.profiles;
  await create([]);
  await create(["Debug a program in batch"], { [NEW]: "job" });
  assert.match(dialogs.at(-1)!, /already is a profile/);
  assert.equal(settings.profiles, all);
  settings.profiles = { "night run": before_edit };
  choose = () => { throw new Error("No list expected"); };

  // Delete it in the view, but only after a confirmation
  answer = undefined;
  await handlers.get("i-debugger.deleteProfile")!("night run");
  assert.deepEqual(view.getChildren(), ["night run"]);
  answer = "Delete";
  await handlers.get("i-debugger.deleteProfile")!("night run");
  assert.equal(settings.profiles, undefined);
  assert.deepEqual(view.getChildren(), []);

  // A session that never stops the program doesn't know its watches. The history keeps those of the last time
  const breakOnChange = [{ variable: "TOTAL", procedure: "ADD", hitCondition: "% 100" }];
  storage.set("history", [{ name: "Again", time: 1, profile: { configuration: { request: "launch", program: "TESTLIB/NIX" }, breakpoints: [], watch: ["COUNT"], breakOnChange } }]);
  const failed = { id: "s3", name: "Again", configuration: { type: "i-debugger", name: "Again", request: "launch", program: "TESTLIB/NIX" } };
  const failing = factory.createDebugAdapterDescriptor(failed).implementation;
  const watches = () => history.getChildren().map(({ profile }: any) => [profile.watch, profile.breakOnChange]);
  assert.deepEqual(watches(), [[["COUNT"], breakOnChange]]);
  failing.dispose();
  await ended_listeners[0](failed);
  assert.deepEqual(watches(), [[["COUNT"], breakOnChange]]);
  assert.ok(history.getChildren()[0].time > 1);

  // SQL files: the text in the editor comes before the one on the disk
  const { env } = factory.createDebugAdapterDescriptor({ id: "files", configuration: {} }).implementation.session;
  assert.deepEqual(await env.find_sql_files(), ["/work/orders/a.sql", "member:/L/QSQLSRC/B.SQL"]);
  assert.match(patterns[0], /^\*\*\/\*\.\{sql,SQL,/);
  assert.equal(await env.read_file("/work/orders/open.sql"), "not saved yet");
  assert.match(await env.read_file(__filename), /the text in the editor comes before/);
  await assert.rejects(env.read_file("/work/orders/missing.sql"));

  // A setting of the connection, read again for every session. Older versions may not have it
  assert.equal(await env.update_production_files(), false);
  connection_settings = { debugUpdateProductionFiles: true };
  assert.equal(await env.update_production_files(), true);

  // The job log tells whether IBM i has ended the debugging of a job
  rows = async () => [];
  assert.equal(await env.has_lost_debugging("123456/ME/X", 10), false);
  rows = async () => [{ MESSAGE_ID: "CPF1965" }];
  assert.equal(await env.has_lost_debugging("123456/ME/X", 10), true);

  // A service entry point from the Object Browser: the view waits, and VS Code only gets a session for the job that calls
  connection_settings = {};
  const entries = views.get("i-debugger.serviceEntries");
  choose = () => { throw new Error("No list expected"); };
  const open_adapters: any[] = [];
  const handed_over: any[] = [];
  vscode.debug.startDebugging = async (_folder: unknown, value: any) => {
    program = [];                                            // a question for the host program would be too late now
    const resolved = await resolve(value);
    const { implementation } = await factory.createDebugAdapterDescriptor({ id: `sep${open_adapters.length}`, name: value.name, configuration: resolved });
    open_adapters.push(implementation);
    implementation.onDidSendMessage((message: unknown) => handed_over.push(message));
    implementation.handleMessage({ seq: 1, type: "request", command: "attach", arguments: resolved });
    return true;
  };
  program = [{ OBJTEXT: built_text() }];
  await handlers.get("i-debugger.addServiceEntry")!({ object: { library: "TESTLIB", name: "ORDERS", type: "*PGM" } });
  for (let i = 0; i < 300 && handed_over.length === 0; i++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([handed_over[0].type, handed_over[0].request_seq, handed_over[0].success], ["response", 1, true]);
  assert.ok(handed_over.some(({ event }) => event === "initialized"));
  const [entry_in_view] = entries.getChildren();
  assert.deepEqual([entry_in_view.program, entry_in_view.user, entries.getTreeItem(entry_in_view).description], ["TESTLIB/ORDERS", "BEN", "debugging  ·  BEN"]);
  assert.equal(history.getChildren()[0].name, "Wait for a call of TESTLIB/ORDERS");
  assert.deepEqual(history.getChildren()[0].profile.configuration, { request: "attach", program: "TESTLIB/ORDERS", serviceEntryPoint: { user: "BEN" } });
  await change_checkbox({ items: [[entry_in_view, 0]] });
  open_adapters.forEach(implementation => implementation.dispose());
  assert.equal(entries.getTreeItem(entry_in_view).description, "BEN");
  await handlers.get("i-debugger.deleteServiceEntry")!(entry_in_view);
  assert.deepEqual(entries.getChildren(), []);
});
