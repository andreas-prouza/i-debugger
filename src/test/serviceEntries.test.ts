import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import Module from "node:module";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { BackgroundSession } from "../extension/BackgroundSession";
import { DapMessage } from "../extension/DebugSession";
import { EntryHosts } from "../extension/EntryHosts";
import type { HostChannel } from "../extension/HostClient";
import type { ServiceEntries } from "../extension/serviceEntries";
import { Profile } from "../shared/profiles";
import { HOST_VERSION } from "../shared/hostProgram";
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
  QuickPickItemKind: { Separator: -1, Default: 0 },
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
  readonly profiles = new Map<string, Profile>();
  /** What VS Code has got from the last session */
  received: any[] = [];
  started: Record<string, any>[] = [];
  session: BackgroundSession | undefined;
  /** Of the host program, if it is not the current one */
  version = "";
  readonly entry_hosts = new EntryHosts(() => this.open_host(), () => undefined);
  readonly view: ServiceEntries;
  private seq = 1;

  constructor(private readonly env: NodeJS.ProcessEnv = {}) {
    const context = { workspaceState: { get: (key: string) => this.storage.get(key), update: async (key: string, value: unknown) => { this.storage.set(key, value); } } };
    this.view = new View(context as any, { type: "i-debugger", create_session: () => this.create(), ensure_host: async () => this.has_host,
      created: async entries => entries.map(() => this.created[0]), profiles: () => this.profiles, check_time: 50 });
    start_debugging = async configuration => {
      this.started.push(configuration);
      await this.take(configuration);
      return true;
    };
  }

  async open_host(): Promise<HostChannel> {
    const host = spawn(HOST, { env: { ...process.env, ...this.env } });
    this.processes.push(host);
    // At the end of a test, it is killed while its entry is being closed
    host.stdin.on("error", () => undefined);
    host.stderr.on("data", (chunk: Buffer) => this.cl.push(...chunk.toString().split("\n").filter(line => line.startsWith("CL: ")).map(line => line.slice(4))));
    return { write: data => host.stdin.write(data), on_error_data: () => undefined,
      on_data: callback => host.stdout.on("data", (chunk: Buffer) => callback(this.version ? Buffer.from(chunk.toString().replaceAll(HOST_VERSION, this.version)) : chunk)),
      on_close: callback => host.on("close", () => callback()), close: () => host.kill() };
  }

  create(): BackgroundSession {
    return new BackgroundSession(views_loaded => ({
      open_host: () => this.open_host(), entry_hosts: this.entry_hosts,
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
    messages.length = 0;
    window = new Window();
    start_debugging = start;
    await window.view.add(ORDERS);
    await window.shows("failed");
    await until(() => /The job runs on/.test(messages.at(-1) ?? ""), "message");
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

  // IBM i only tells the program of a call, so each one needs its own host program
  for (let i = 1; i < 7; i++)
    await view.add({ program: `TESTLIB/ORDERS`, user: `USER${i}` });
  assert.equal(window.running, 5);
  await until(() => /^Service entry point TESTLIB\/ORDERS: Only 5 service entry points of the same program/.test(messages.at(-1)!), "message");
  await view.change(window.entries.map(other => [other, 0]));
  await until(() => window.running === 0, "no host program");
  assert.equal(window.entries.length, 7);

  await view.switch_on(entry.id);
  await view.delete(entry);
  await until(() => window.running === 0, "no host program");
  assert.equal(window.entries.length, 6);
});

test("service entry view: entries of different programs share a host program", async () => {
  window = new Window(WAITS);
  const { view } = window;
  const names = ["ORDERS", "PGM1", "PGM2", "PGM3", "PGM4", "PGM5", "PGM6"];
  await Promise.all(names.map(name => view.add({ program: `TESTLIB/${name}`, user: "ME" })));
  const states = () => window.entries.map(entry => String(view.getTreeItem(entry).description));
  assert.deepEqual(states(), names.map(() => "waiting  ·  ME"));
  assert.equal(window.processes.length, 1);
  assert.equal(window.cl.filter(text => text.startsWith("STRDBG")).length, 1);
  assert.equal(window.cl.filter(text => text.startsWith("SBREAK")).length, 7);
  // The same program for another user: a second one
  await view.add({ program: "TESTLIB/PGM1", user: "BEN" });
  assert.equal(window.running, 2);
  await view.change(window.entries.slice(0, 7).map(entry => [entry, 0]));
  await until(() => window.running === 1, "end of the first host program");
  assert.deepEqual(states(), [...names.map(() => "ME"), "waiting  ·  BEN"]);
  // Another one joins it. When that one is switched off, the first one still waits
  await view.switch_on(window.entries[0].id);
  await view.switch_off(window.entries[7].id);
  assert.deepEqual([window.processes.length, window.running, states()[0]], [2, 1, "waiting  ·  ME"]);

  // The connection is lost: one message for all
  await view.switch_on(window.entries[1].id);
  await view.switch_on(window.entries[2].id);
  window.processes.at(-1)!.kill();
  await until(() => messages.length > 0, "message");
  assert.match(messages.join("|"), /^Service entry points TESTLIB\/ORDERS, TESTLIB\/PGM1, TESTLIB\/PGM2: [^|]*host program/);
  assert.match(states()[1], /^failed/);
  await view.switch_on(window.entries[1].id);
  assert.match(states()[1], /^waiting/);
});

test("service entry view: two programs are called, and both jobs are debugged", async () => {
  window = new Window();
  const sessions: BackgroundSession[] = [];
  const output = new Map<BackgroundSession, string>();
  start_debugging = async configuration => {
    const session = await window.view.take(configuration[SERVICE_ENTRY], () => window.create());
    sessions.push(session);
    session.listen(message => output.set(session, `${output.get(session) ?? ""}${(message as any).event ?? ""} ${(message as any).body?.output ?? ""}`), () => undefined);
    await session.handle({ seq: 1, type: "request", command: "attach", arguments: configuration } as DapMessage);
    return true;
  };
  await Promise.all(["PGM1", "PGM2"].map(name => window.view.add({ program: `TESTLIB/${name}`, user: "ME" })));
  await until(() => sessions.length === 2 && [...output.values()].every(text => text.includes("initialized")), "two sessions");
  assert.deepEqual(window.entries.map(entry => String(window.view.getTreeItem(entry).description)), ["debugging  ·  ME", "debugging  ·  ME"]);
  // Each one knows its own program
  assert.deepEqual(sessions.map(session => /calls TESTLIB\/(\w+)/.exec(output.get(session)!)![1]).sort(), ["PGM1", "PGM2"]);
  // The shared host program has ended, and two debug the jobs
  await until(() => window.running === 2, "two host programs");
  assert.deepEqual(messages, []);
  sessions.forEach(session => session.dispose());
});

test("service entry view: an old host program waits for one program only", async () => {
  window = new Window(WAITS);
  window.version = "0.5.3";
  await Promise.all(["ORDERS", "PGM1", "PGM2"].map(name => window.view.add({ program: `TESTLIB/${name}`, user: "ME" })));
  assert.deepEqual(window.entries.map(entry => String(window.view.getTreeItem(entry).description)), Array(3).fill("waiting  ·  ME"));
  assert.equal(window.running, 3);
  await window.view.switch_off(window.entries[1].id);
  assert.equal(window.running, 2);
});

test("service entry view: errors switch an entry off", async () => {
  window = new Window(WAITS);
  await window.view.add({ ...ORDERS, user: "TAKEN" });
  assert.equal(window.shown, "failed  ·  TAKEN");
  await until(() => messages.length > 0, "message");
  assert.match(messages.at(-1)!, /CPF7102/);
  assert.match(messages.at(-1)!, /view "Service Entry Points"/);
  await window.view.delete(window.entries[0]);

  // The connection is lost
  await window.view.add(ORDERS);
  assert.equal(window.shown, "waiting  ·  ME");
  window.processes.at(-1)!.kill();
  await window.shows("failed");
  await until(() => /host program/.test(messages.at(-1)!), "message");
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

test("service entry view: the other settings come from a debug profile", async () => {
  window = new Window();
  const { view, profiles } = window;
  const settings = (values: object, others: object = {}): Profile => ({ configuration: { request: "launch", program: "OTHER/PGM", command: "CALL OTHER/PGM", ...values }, breakpoints: [], watch: [], ...others });
  profiles.set("night run", settings({ updateProductionFiles: true }, { watch: ["COUNT"], breakOnChange: [{ variable: "COUNT" }] }));
  await view.add({ ...ORDERS, profile: "night run" });
  await window.shows("debugging");
  await window.event("initialized");
  // The ones that VS Code gets are those that the host program has waited with. Program and user are those of the entry
  const { name: _name, ...configuration } = window.started[0];
  assert.deepEqual(configuration, { type: "i-debugger", request: "attach", program: "TESTLIB/ORDERS", serviceEntryPoint: { user: "ME" }, updateProductionFiles: true, watch: ["COUNT"],
    breakOnChange: [{ variable: "COUNT" }], [SERVICE_ENTRY]: window.entries[0].id });
  assert.ok(window.cl.some(command => /UPDPROD\(\*YES\)/.test(command)), window.cl.join());
  // A session that is running doesn't care about changes
  const { length } = window.processes;
  profiles.set("night run", settings({}));
  await view.profiles_changed();
  assert.equal(window.processes.length, length);
  await view.switch_off(window.entries[0].id);
  await window.disconnect();
});

test("service entry view: a debug profile that is changed, renamed or deleted", async () => {
  window = new Window(WAITS);
  const { view, profiles } = window;
  const profile = (configuration: Record<string, unknown>): Profile => ({ configuration, breakpoints: [], watch: [] });
  profiles.set("a", profile({ debugView: "listing" })).set("b", profile({ ccsid: 1141 })).set("c", profile({ additionalPrograms: ["${input:program}"] }));
  await view.add(ORDERS);
  const choose_profile = async (name: string) => {
    picks = ["Other settings", name];
    await view.edit(window.entries[0]);
  };
  await choose_profile("a");
  await window.shows("waiting");
  assert.equal(window.entries[0].profile, "a");
  assert.match(window.shown, /profile a$/);
  assert.equal(window.processes.length, 2);
  // Cancelled, the same one, and changes that don't matter: it goes on waiting
  await choose_profile("unknown");
  await choose_profile("a");
  profiles.set("a", profile({ debugView: "listing", jobQueue: "L/Q" })).set("b", profile({}));
  await view.profiles_changed();
  await view.profile_renamed("a", "z");
  profiles.set("z", profiles.get("a")!).delete("a");
  await view.profiles_changed();
  assert.equal(window.entries[0].profile, "z");
  assert.equal(window.processes.length, 2);
  // Another setting
  profiles.set("z", profile({ debugView: "source" }));
  await view.profiles_changed();
  await window.shows("waiting");
  assert.equal(window.processes.length, 3);
  await until(() => window.running === 1, "the old host programs end");
  // Deleted
  profiles.delete("z");
  await view.profiles_changed();
  assert.match(window.shown, /^failed/);
  await until(() => /There is no debug profile "z"/.test(messages.at(-1) ?? ""), "message");
  await until(() => window.running === 0, "no host program is left");
  // VS Code would have to ask for the value
  await choose_profile("c");
  await view.switch_on(window.entries[0].id);
  await until(() => /has \$\{input:program\}/.test(messages.at(-1) ?? ""), "message");
  await choose_profile("None");
  assert.deepEqual(JSON.parse(JSON.stringify(window.entries[0])), { id: window.entries[0].id, ...ORDERS });
  await view.switch_on(window.entries[0].id);
  await window.shows("waiting");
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
