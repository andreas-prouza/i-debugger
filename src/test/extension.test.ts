import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import Module from "node:module";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { HOST_FILES } from "../shared/hostProgram";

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
  let rows: () => Promise<Record<string, unknown>[]> = async () => [];
  let choose: (items: any[]) => unknown = () => undefined;
  let typed: string | undefined;
  let started: any;
  const last_started = () => started;
  let factory: any;
  // Host program
  let program: Record<string, unknown>[] = [];
  let shell = (_command: string) => ({ code: 0, output: "" });
  const written: string[] = [];
  let answer: string | undefined;
  const dialogs: string[] = [];
  const dialog = async (text: string) => { dialogs.push(text); return answer; };
  // Settings and breakpoints
  const settings: Record<string, Record<string, unknown> | undefined> = {};
  const user_settings: Record<string, unknown> = {};
  let breakpoints: any[] = [];
  const providers: any[] = [];
  class SourceBreakpoint {
    constructor(readonly location: any, readonly enabled = true, readonly condition?: string) { }
  }
  const uri = (name: string): any => ({ scheme: "file", path: name, fsPath: name, toString: () => `file://${name}` });

  const connection = {
    client: {
      connection: {
        exec: (command: string, callback: (error: undefined, stream: unknown) => void) => {
          commands.push(command);
          if (!command.includes("/system -bs ")) {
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
    getConfig: () => ({ libraryList: ["TESTLIB", "QGPL"], currentLibrary: "TESTLIB" }),
    currentUser: "ANNA",
    runSQL: async (statement: string) => /OBJECT_STATISTICS/.test(statement) ? program : rows(),
    runCL: async (command: string) => {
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
    window: { createOutputChannel: () => ({ ...disposable, debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, show: () => undefined }),
      showInformationMessage: dialog, showErrorMessage: dialog, showWarningMessage: dialog,
      withProgress: (_options: unknown, task: (progress: unknown) => Promise<void>) => task({ report: () => undefined }),
      registerTreeDataProvider: (id: string, provider: unknown) => { views.set(id, provider); return disposable; },
      showQuickPick: async (items: Promise<any[]>) => choose(await items),
      showInputBox: async (options: { title: string }) => options.title === "Job" ? typed
        : options.title === "User profile" ? "ben" : options.title === "Save Debug Profile" ? "night run" : "TESTLIB/ORDERS",
    },
    TreeItem: class { constructor(readonly label: string) { } },
    ThemeIcon: class { constructor(readonly id: string) { } },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    DebugConfigurationProviderTriggerKind: { Dynamic: 2 },
    Uri: { joinPath: (base: any, ...parts: string[]) => uri([base.path, ...parts].join("/")), parse: (text: string) => uri(text.replace("file://", "")) },
    Position: class { constructor(readonly line: number, readonly character: number) { } },
    Location: class { readonly range: any; constructor(readonly uri: any, start: any) { this.range = { start }; } },
    SourceBreakpoint,
    workspace: {
      fs: { readFile: async (file: any) => readFileSync(file.path) },
      workspaceFolders: [{ name: "orders", uri: uri("/work/orders") }],
      getWorkspaceFolder: (file: any) => file.path.startsWith("/work/orders/") ? {} : undefined,
      asRelativePath: (file: any) => file.path.replace("/work/orders/", ""),
      getConfiguration: () => ({
        get: (key: string, fallback: unknown) => settings[key] ?? fallback,
        inspect: (key: string) => ({ workspaceValue: settings[key], globalValue: user_settings[key] }),
        update: async (key: string, value: any) => {
          settings[key] = value;
          setting_listeners.forEach(listener => listener({ affectsConfiguration: (name: string) => name === `i-debugger.${key}` }));
        },
      }),
      onDidChangeConfiguration: (listener: (event: any) => void) => { setting_listeners.push(listener); return disposable; },
    },
    extensions: { getExtension: () => ({ isActive: true, exports: { instance: { getConnection: () => connection } } }) },
    commands: { registerCommand: (name: string, handler: (element?: unknown) => Promise<unknown>) => { registered.push(name); handlers.set(name, handler); return disposable; } },
    debug: {
      registerDebugAdapterDescriptorFactory: (_type: string, value: unknown) => { factory = value; return disposable; },
      registerDebugConfigurationProvider: (_type: string, provider: unknown) => { providers.push(provider); return disposable; },
      get breakpoints() { return breakpoints; },
      addBreakpoints: (added: any[]) => { breakpoints = [...breakpoints, ...added]; },
      removeBreakpoints: (removed: any[]) => { breakpoints = breakpoints.filter(entry => !removed.includes(entry)); },
      startDebugging: async (_folder: unknown, configuration: unknown) => { started = configuration; },
    },
  };

  const loader = Module as any;
  const original = loader._load;
  loader._load = (request: string, ...rest: unknown[]) => request === "vscode" ? vscode : original(request, ...rest);
  const extension = require("../../out/extension.js");
  loader._load = original;

  extension.activate({ subscriptions: [], extensionUri: uri(path.join(__dirname, "../..")), workspaceState: { get: () => undefined, update: async () => undefined } });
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

  // Wait for a call
  await handlers.get("i-debugger.waitForCall")!();
  const waiting = last_started();
  assert.deepEqual([waiting.request, waiting.program, waiting.serviceEntryPoint], ["attach", "TESTLIB/ORDERS", { user: "BEN" }]);

  // The host program is missing: nothing happens without the consent of the user
  const configuration = { type: "i-debugger", request: "launch", name: "Orders", program: "TESTLIB/ORDERS", watch: ["COUNT"] };
  const resolve = (value: object = configuration) => providers[0].resolveDebugConfigurationWithSubstitutedVariables(undefined, value);
  answer = undefined;
  assert.equal(await resolve(), undefined);
  assert.match(dialogs.at(-1)!, /Install the host program/);
  assert.equal(commands.length, 0);

  // The user agrees: upload, build, clean up, check
  answer = "Install";
  shell = command => {
    if (command.includes("build.sh\" "))
      program = [{ OBJTEXT: `i-debugger host program ${/#define HOST_VERSION\s+"(.*)"/.exec(written[1])![1]}   ` }];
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

  const adapter = factory.createDebugAdapterDescriptor({ configuration: { ...configuration, job: "123456/ME/X" } }).implementation;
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

  adapter.handleMessage({ seq: 1, type: "request", command: "launch", arguments: { program: "TESTLIB/ORDERS" } });
  const response = await wait(message => message.request_seq === 1);
  assert.ok(response.success, response.message);

  // Switch the debug view: without a session, with one view, with several
  const switch_view = handlers.get("i-debugger.switchView")!;
  const custom: unknown[] = [];
  let debug_views: object[] = [{ view: 1, module: "ORDERS", description: "SOURCE", is_current: true }];
  await switch_view();
  assert.match(dialogs.at(-1)!, /no active debug session/);
  const active = { id: "1", type: "i-debugger", customRequest: async (name: string, args: object) => {
    custom.push([name, args]);
    return { views: debug_views };
  } };
  Object.assign(vscode.debug, { activeDebugSession: active, activeStackItem: { session: active, threadId: 1, frameId: 2 } });
  await switch_view();
  assert.match(dialogs.at(-1)!, /ORDERS has only one debug view/);
  debug_views = [...debug_views, { view: 2, module: "ORDERS", description: "LISTING", is_current: false }];
  choose = items => { shown = items; return items[1]; };
  custom.length = 0;
  await switch_view();
  assert.deepEqual(shown.map(({ label, description }) => [label, description]), [["SOURCE", "current"], ["LISTING", undefined]]);
  assert.deepEqual(custom, [["debugViews", { frameId: 2 }], ["selectDebugView", { frameId: 2, view: 2 }]]);
  active.customRequest = async () => { throw new Error("The program must be stopped"); };
  await switch_view();
  assert.match(dialogs.at(-1)!, /must be stopped/);

  adapter.handleMessage({ seq: 2, type: "request", command: "configurationDone" });
  await wait(message => message.event === "terminated");
  adapter.dispose();

  assert.deepEqual(commands, ["/QOpenSys/usr/bin/system -bs 'CALL PGM(IDEBUGGER/IDBG) PARM('\\''IDEBUGGER'\\'')'"]);
  assert.deepEqual(cl, ["SBMJOB CMD(CALL PGM(TESTLIB/ORDERS)) JOB(ORDERS) JOBQ(QSYS/QUSRNOMAX) HOLD(*YES) INLLIBL(TESTLIB QGPL) CURLIB(TESTLIB) MSGQ(*USRPRF)"]);

  // Threads are only allowed if the user wants them
  const threads = factory.createDebugAdapterDescriptor({ configuration: { ...configuration, job: "123456/ME/X" } }).implementation;
  threads.handleMessage({ seq: 1, type: "request", command: "launch", arguments: { program: "TESTLIB/ORDERS", multiThreaded: true } });
  while (cl.length < 2)
    await new Promise(resolve => setTimeout(resolve, 20));
  threads.dispose();
  assert.match(cl[1], / ALWMLTTHD\(\*YES\)$/);

  // The view in the activity bar: empty until a profile is saved
  const { views: { "i-debugger": [{ id: view_id }] }, menus } = require("../../package.json").contributes;
  const view = views.get(view_id);
  let refreshed = 0;
  view.onDidChangeTreeData(() => refreshed++);
  assert.deepEqual(view.getChildren(), []);
  for (const { command, when } of [...menus["view/title"], ...menus["view/item/context"]]) {
    assert.ok(registered.includes(command), command);
    assert.ok(when.includes(`view == ${view_id}`));
  }

  // Save the session as a profile
  const at = (file: string, line: number, enabled = true, condition?: string) =>
    new SourceBreakpoint({ uri: uri(file), range: { start: { line } } }, enabled, condition);
  breakpoints = [at("/work/orders/src/orders.rpgle", 11, true, "COUNT = 5"), at("/other/lib.rpgle", 0, false)];
  await handlers.get("i-debugger.saveProfile")!();
  assert.deepEqual(settings.profiles, { "night run": {
    configuration: { request: "launch", program: "TESTLIB/ORDERS", job: "${command:pickJob}" },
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
  program = [{ OBJTEXT: `i-debugger host program ${/#define HOST_VERSION\s+"(.*)"/.exec(written[1])![1]}` }];
  breakpoints = [at("/work/orders/src/orders.rpgle", 11), at("/work/orders/src/mine.rpgle", 3)];
  choose = items => { shown = items; return items[0]; };
  await handlers.get("i-debugger.startProfile")!();
  assert.equal(shown[0].detail, "2 breakpoints  ·  1 watched variables");
  assert.deepEqual(started, { type: "i-debugger", request: "launch", name: "night run", program: "TESTLIB/ORDERS",
    job: "${command:pickJob}", profile: "night run", watch: ["COUNT"] });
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

  // Delete it in the view, but only after a confirmation
  answer = undefined;
  await handlers.get("i-debugger.deleteProfile")!("night run");
  assert.deepEqual(view.getChildren(), ["night run"]);
  answer = "Delete";
  await handlers.get("i-debugger.deleteProfile")!("night run");
  assert.equal(settings.profiles, undefined);
  assert.deepEqual(view.getChildren(), []);
});
