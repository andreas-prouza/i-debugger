import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import Module from "node:module";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { BackgroundSession } from "../extension/BackgroundSession";
import { DapMessage } from "../extension/DebugSession";
import type { ServiceEntries } from "../extension/serviceEntries";
import { created_at, created_sql, entry_configuration, is_same_entry, SERVICE_ENTRY, ServiceEntryPoint } from "../shared/serviceEntry";

/** The view Service Entry Points with the real host program against the simulated IBM i, and a stub of VS Code */

const HOST = path.join(__dirname, "../../host/test/out/idbg");

let input: string | undefined;
let input_problem: string | undefined;
let picks: string[] = [];
const messages: string[] = [];
const show = async (text: string) => { messages.push(text); };
let start_debugging: (configuration: Record<string, any>) => Promise<boolean> = async () => true;

const vscode = {
  EventEmitter: class { event = () => ({ dispose: () => undefined }); fire() { /* nobody listens */ } dispose() { /* nothing */ } },
  TreeItem: class { constructor(readonly label: string) { } },
  ThemeIcon: class { constructor(readonly id: string) { } },
  TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
  window: {
    showInformationMessage: show, showWarningMessage: show, showErrorMessage: show,
    showQuickPick: async (items: any[]) => { const wanted = picks.shift(); return items.find(({ label }) => label === wanted); },
    showInputBox: async ({ validateInput }: { validateInput(text: string): string | undefined }) => {
      input_problem = input === undefined ? undefined : validateInput(input);
      return input_problem ? undefined : input;
    },
  },
  debug: { startDebugging: (_folder: unknown, configuration: Record<string, any>) => start_debugging(configuration) },
};
const loader = Module as any;
const original = loader._load;
loader._load = (request: string, ...rest: unknown[]) => request === "vscode" ? vscode : original(request, ...rest);
const { ServiceEntries: View } = require("../extension/serviceEntries") as { ServiceEntries: typeof ServiceEntries };
loader._load = original;

const ORDERS = { program: "TESTLIB/ORDERS", user: "ME" };

/** One window of VS Code with the view */
class Window {
  readonly processes: ChildProcess[] = [];
  readonly cl: string[] = [];
  readonly references: number[][] = [];
  readonly storage = new Map<string, unknown>();
  created: (string | undefined)[] = ["2027-01-01"];
  has_host = true;
  /** What VS Code has got from the last session */
  received: any[] = [];
  started: Record<string, any>[] = [];
  session: BackgroundSession | undefined;
  readonly view: ServiceEntries;
  private seq = 1;

  constructor(private readonly env: NodeJS.ProcessEnv = {}) {
    const context = { workspaceState: { get: (key: string) => this.storage.get(key), update: async (key: string, value: unknown) => { this.storage.set(key, value); } } };
    this.view = new View(context as any, { type: "i-debugger", create_session: () => this.create(), ensure_host: async () => this.has_host,
      created: async entries => entries.map(() => this.created[0]), check_time: 50 });
    start_debugging = async configuration => {
      this.started.push(configuration);
      await this.take(configuration);
      return true;
    };
  }

  create(): BackgroundSession {
    return new BackgroundSession(views_loaded => ({
      open_host: async () => {
        const host = spawn(HOST, { env: { ...process.env, ...this.env } });
        this.processes.push(host);
        host.stderr.on("data", (chunk: Buffer) => this.cl.push(...chunk.toString().split("\n").filter(line => line.startsWith("CL: ")).map(line => line.slice(4))));
        return { write: data => host.stdin.write(data), on_data: callback => host.stdout.on("data", callback), on_error_data: () => undefined,
          on_close: callback => host.on("close", () => callback()), close: () => host.kill() };
      },
      submit_job: async () => "", end_job: async () => undefined, has_lost_debugging: async () => false, current_user: async () => "me",
      update_production_files: async () => false, find_files: async () => [], find_sql_files: async () => [], read_file: async () => "", log: () => undefined, views_loaded,
    }));
  }

  /** VS Code starts a session */
  async take(configuration: Record<string, any>): Promise<void> {
    this.received = [];
    const session = this.session = await this.view.take(configuration[SERVICE_ENTRY], () => this.create());
    session.listen(message => this.received.push(message), references => this.references.push(references));
    await this.request("initialize", { supportsInvalidatedEvent: true });
    await this.request("attach", configuration);
  }

  async request(command: string, args: object = {}): Promise<any> {
    const seq = this.seq++;
    void this.session!.handle({ seq, type: "request", command, arguments: args } as DapMessage);
    const answer = await until(() => this.received.find(({ type, request_seq }) => type === "response" && request_seq === seq), command);
    assert.ok(answer.success, answer.message);
    return answer.body;
  }

  event(name: string): Promise<any> {
    return until(() => this.received.find(({ event }) => event === name), name);
  }

  /** The user stops the session */
  async disconnect(): Promise<void> {
    await this.request("disconnect");
    this.session!.dispose();
    this.view.ended(this.session!);
  }

  get entries(): ServiceEntryPoint[] {
    return this.view.getChildren();
  }

  /** Text of the first entry in the view */
  get shown(): string {
    return String(this.view.getTreeItem(this.entries[0]).description);
  }

  shows(state: string): Promise<unknown> {
    return until(() => this.shown.startsWith(state), `${state} instead of ${this.shown}`);
  }

  get running(): number {
    return this.processes.filter(({ exitCode, signalCode }) => exitCode === null && signalCode === null).length;
  }
}

async function until<T>(find: () => T, what: string): Promise<NonNullable<T>> {
  for (const limit = Date.now() + 9_000; Date.now() < limit;) {
    const found = find();
    if (found)
      return found;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timeout: ${what}. ${messages.join(" ")}`);
}

let window: Window;
afterEach(() => {
  window.view.dispose();
  window.processes.forEach(entry => entry.kill());
  input = undefined;
  picks = [];
  messages.length = 0;
});

const WAITS = { FAKE_NO_CALLS: "1" };

test("service entry view: a caught job gets a debug session, and after it the entry waits again", async () => {
  window = new Window();
  await window.view.add(ORDERS);
  const { view } = window;
  await window.event("initialized");
  const [configuration] = window.started;
  assert.deepEqual(configuration, { ...entry_configuration("i-debugger", ORDERS), [SERVICE_ENTRY]: window.entries[0].id });
  // Everything that has happened before VS Code knew the session
  assert.equal(window.received.findIndex(({ command }) => command === "attach") + 1, window.received.findIndex(({ event }) => event === "output"));
  assert.ok(window.received.some(({ body }) => /Waiting until a job of ME calls TESTLIB\/ORDERS/.test(body?.output)));
  assert.ok(window.received.some(({ body }) => /Debugging job 123456\/ME\/CALL1/.test(body?.output)));
  assert.equal(window.references.length, 1);
  assert.ok(window.references[0].length > 0);
  assert.equal(window.shown, "debugging  ·  ME");
  assert.ok(!window.received.some(({ event }) => event === "stopped"));
  await window.request("configurationDone");
  await window.event("stopped");
  assert.equal((await window.request("stackTrace", { threadId: 1 })).stackFrames[0].line, 15);

  // Only one job at a time. It waits for the next one when the session has ended
  assert.equal(window.cl.filter(text => text.startsWith("SBREAK")).length, 1);
  await window.disconnect();
  await until(() => window.started.length === 2 && window.shown.startsWith("debugging"), "second call");
  await window.event("initialized");
  assert.equal(window.cl.filter(text => text.startsWith("SBREAK")).length, 2);

  // Switched off while it is debugged: the session goes on, but then nothing waits
  await view.change([[window.entries[0], 0]]);
  assert.equal(window.shown, "ME");
  await window.request("configurationDone");
  await window.event("stopped");
  await window.disconnect();
  await until(() => window.running === 0, "end of the host programs");
  assert.equal(window.started.length, 2);
  assert.deepEqual(messages, []);
});

test("service entry view: with a condition, VS Code only gets the job that meets it", async () => {
  window = new Window();
  await window.view.add({ ...ORDERS, procedure: "ADD", condition: "count < 9 and count > 3" });
  await window.event("initialized");
  assert.equal(window.started.length, 1);
  assert.ok(window.received.some(({ body }) => /CALL1 doesn't meet the condition/.test(body?.output)));
  assert.match(window.shown, /^debugging {2}· {2}ME {2}· {2}count < 9 and count > 3$/);
  assert.equal(window.references.length, 1);
  await window.request("configurationDone");
  assert.equal((await window.request("threads")).threads[0].name, "123456/ME/CALL2");
  await window.disconnect();
});

test("service entry view: a caught job runs on if VS Code starts no session", async () => {
  for (const start of [async () => false, async () => { throw new Error("no window"); }]) {
    window = new Window();
    start_debugging = start;
    await window.view.add(ORDERS);
    await window.shows("failed");
    assert.match(messages.at(-1)!, /The job runs on/);
    await until(() => window.running === 0, "end of the host programs");
    // Not for ever: the user can switch it on again
    assert.equal(window.view.getTreeItem(window.entries[0]).checkboxState, 0);
    assert.match(String(window.view.getTreeItem(window.entries[0]).tooltip), /The job runs on/);
  }
  // The same if it is switched off at this moment
  window = new Window();
  let release = () => undefined as void;
  start_debugging = () => new Promise(resolve => { release = () => resolve(false); });
  messages.length = 0;
  await window.view.add(ORDERS);
  await window.shows("call found");
  assert.ok(window.view.has_caught(window.entries[0].id));
  await window.view.change([[window.entries[0], 0]]);
  release();
  await until(() => window.running === 0, "end of the host programs");
  assert.equal(window.shown, "ME");
  assert.deepEqual(messages, []);
});

test("service entry view: switch on and off", async () => {
  window = new Window(WAITS);
  const { view } = window;
  await view.add(ORDERS);
  assert.equal(window.shown, "waiting  ·  ME");
  assert.ok(!view.has_caught(window.entries[0].id) && !view.has_caught(undefined));
  // The same once more: there is no second entry
  await view.add(ORDERS);
  assert.deepEqual([window.entries.length, window.processes.length], [1, 1]);

  // Very fast: only the last one counts, and never two at the same time
  const [entry] = window.entries;
  await Promise.all([0, 1, 0, 1, 0, 1].map(state => view.change([[entry, state]])));
  await window.shows("waiting");
  await until(() => window.running === 1, "one host program");
  await Promise.all([0, 1, 0].map(state => view.change([[entry, state]])));
  await until(() => window.running === 0, "no host program");
  assert.equal(window.shown, "ME");

  // No host program on IBM i, and the user doesn't want to install it
  window.has_host = false;
  const before = window.processes.length;
  await view.switch_on(entry.id);
  assert.deepEqual([window.shown, window.processes.length], ["ME", before]);
  window.has_host = true;

  // Each one needs a channel
  for (let i = 1; i < 7; i++)
    await view.add({ program: `TESTLIB/ORDERS`, user: `USER${i}` });
  assert.equal(window.running, 5);
  assert.match(messages.at(-1)!, /Only 5 service entry points/);
  await view.change(window.entries.map(other => [other, 0]));
  await until(() => window.running === 0, "no host program");
  assert.equal(window.entries.length, 7);

  await view.switch_on(entry.id);
  await view.delete(entry);
  await until(() => window.running === 0, "no host program");
  assert.equal(window.entries.length, 6);
});

test("service entry view: errors switch an entry off", async () => {
  window = new Window(WAITS);
  await window.view.add({ ...ORDERS, user: "TAKEN" });
  assert.equal(window.shown, "failed  ·  TAKEN");
  assert.match(messages.at(-1)!, /CPF7102/);
  assert.match(messages.at(-1)!, /view "Service Entry Points"/);
  await window.view.delete(window.entries[0]);

  // The connection is lost
  await window.view.add(ORDERS);
  assert.equal(window.shown, "waiting  ·  ME");
  window.processes.at(-1)!.kill();
  await window.shows("failed");
  assert.match(messages.at(-1)!, /host program/);
  await window.view.switch_on(window.entries[0].id);
  assert.equal(window.shown, "waiting  ·  ME");
});

test("service entry view: a program that was compiled again gets a new entry point", async () => {
  window = new Window(WAITS);
  await window.view.add(ORDERS);
  const count = () => window.cl.filter(text => text.startsWith("SBREAK")).length;
  await until(() => count() === 1, "entry point");
  // The program is missing during the compilation
  window.created = [undefined];
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(window.processes.length, 1);
  window.created = ["2027-01-02"];
  await until(() => count() === 2, "new entry point");
  await window.shows("waiting");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual([window.processes.length, window.running], [2, 1]);
});

test("service entry view: a session that is started again waits itself", async () => {
  window = new Window();
  await window.view.add(ORDERS);
  await window.event("initialized");
  const [configuration] = window.started;
  // VS Code ends the old session and starts one with the same configuration. The entry must not wait at the same time
  await window.disconnect();
  start_debugging = async () => { throw new Error("The entry has caught a job"); };
  await window.take(configuration);
  await window.event("initialized");
  await window.request("configurationDone");
  await window.event("stopped");
  assert.equal(window.shown, "debugging  ·  ME");
  assert.equal(window.running, 1);

  // Also if the entry is off
  await window.view.switch_off(window.entries[0].id);
  await window.disconnect();
  await window.take(configuration);
  await window.event("initialized");
  assert.equal(window.shown, "ME");
  await window.disconnect();
  assert.deepEqual(messages, []);
});

test("service entry view: edit an entry", async () => {
  window = new Window(WAITS);
  const { view } = window;
  await view.add(ORDERS);
  await view.add({ ...ORDERS, user: "BEN" });
  const edit = async (label: string, text: string) => {
    picks = [label];
    input = text;
    await view.edit(window.entries[0]);
    return input_problem;
  };
  assert.match((await edit("User profile", "A B"))!, /not a valid name/);
  assert.match((await edit("User profile", "ben"))!, /already is/);
  assert.match((await edit("Condition", "COUNT"))!, /comparison/);
  assert.equal(window.processes.length, 2);
  assert.equal(await edit("Condition", " COUNT = 5 "), undefined);
  assert.equal(window.entries[0].condition, "COUNT = 5");
  await window.shows("waiting");
  assert.deepEqual([window.processes.length, window.running], [3, 2]);       // it waits with the new condition
  await edit("Procedure", "ADD");
  assert.equal(view.getTreeItem(window.entries[0]).label, "ADD in TESTLIB/ORDERS");
  await edit("Procedure", "");
  await edit("Condition", "");
  const { id } = window.entries[0];
  assert.deepEqual(JSON.parse(JSON.stringify(window.entries[0])), { id, ...ORDERS });
  // Without a selection, the user picks one
  picks = ["TESTLIB/ORDERS"];
  await view.delete(undefined);
  assert.deepEqual(window.entries.map(({ user }) => user), ["BEN"]);
  await view.delete(window.entries[0]);
  await view.delete(undefined);
  assert.match(messages.at(-1)!, /no service entry points/);
  await view.add({ program: "TESTLIB/SRV", is_service_program: true, procedure: "ADD", user: "ME" });
  assert.match((await edit("Procedure", " "))!, /Enter the name/);
});

test("service entry points: configuration and creation time", () => {
  const service = { program: "A/SRV", is_service_program: true, procedure: "addTax", user: "BEN" };
  assert.deepEqual(entry_configuration("x", service), { type: "x", request: "attach", name: "Wait for a call of addTax in A/SRV",
    serviceEntryPoint: { user: "BEN", serviceProgram: "A/SRV", procedure: "addTax" } });
  assert.ok(is_same_entry(ORDERS, { ...ORDERS, condition: "A = 1", is_service_program: false, procedure: "" }));
  assert.ok(!is_same_entry(service, { ...service, procedure: "ADDTAX" }));
  const sql = created_sql([ORDERS, { ...ORDERS }, service]);
  assert.equal(sql.split(" UNION ALL ").length, 2);
  assert.match(sql, /OBJECT_STATISTICS\('A', '\*SRVPGM', 'SRV'\)/);
  assert.throws(() => created_sql([{ program: "A/B')" }]), /not a valid name/);
  const rows = [{ PROGRAM: "*SRVPGM A/SRV", CREATED: "2027" }];
  assert.deepEqual([created_at(rows, service), created_at(rows, { program: "A/SRV" })], ["2027", undefined]);
});
