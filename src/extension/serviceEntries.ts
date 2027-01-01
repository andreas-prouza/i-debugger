import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { parse_condition } from "../shared/condition";
import { object_name } from "../shared/names";
import { Profile } from "../shared/profiles";
import { entry_configuration, is_same_entry, SERVICE_ENTRY, ServiceEntryPoint } from "../shared/serviceEntry";
import { BackgroundSession } from "./BackgroundSession";

const KEY = "serviceEntries";
/** They share host programs, see EntryHosts. Many more would be a mistake, for example all entries of an old project */
const MAX_ACTIVE = 50;
/** Milliseconds: if the connection is lost, all entries fail together */
const PROBLEM_TIME = 50;
/** Milliseconds between two looks at the programs, see check_programs */
const CHECK_TIME = 15_000;

/** An entry that is switched on */
interface Run {
  state: "starting" | "waiting" | "caught" | "debugging";
  /** Another number for each time it starts to wait: whatever belongs to an older one doesn't count any more */
  turn: number;
  /** Waits for a job, or has caught one that VS Code doesn't know yet */
  waiting?: BackgroundSession;
  /** The session of VS Code that debugs the caught job. When it ends, the entry waits again */
  session?: BackgroundSession;
  /** Creation time of the program */
  created?: string;
  /** What it waits with */
  configuration?: vscode.DebugConfiguration;
}

export interface ServiceEntryTools {
  type: string;
  create_session(): BackgroundSession;
  /** Is the host program there? */
  ensure_host(): Promise<boolean>;
  /** The creation time of the program of each entry */
  created(entries: ServiceEntryPoint[]): Promise<(string | undefined)[]>;
  profiles(): Map<string, Profile>;
  check_time?: number;
}

const ICONS = { off: "circle-outline", failed: "error", starting: "loading~spin", waiting: "debug-breakpoint-function", caught: "loading~spin", debugging: "debug-alt" };
const TEXTS = { off: "", failed: "failed", starting: "starting", waiting: "waiting", caught: "call found", debugging: "debugging" };

/** The service entry points of the workspace. Those that are switched on wait for a call without a debug session */
export class ServiceEntries implements vscode.TreeDataProvider<ServiceEntryPoint>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly runs = new Map<string, Run>();
  /** Why an entry was switched off */
  private readonly problems = new Map<string, string>();
  /** IBM i only lets one wait for the same call, so the old one must have ended first */
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly timer: NodeJS.Timeout;
  private is_checking = false;
  /** Programs by the text of their problem, until the message is shown */
  private readonly failed = new Map<string, Set<string>>();

  constructor(private readonly context: vscode.ExtensionContext, private readonly tools: ServiceEntryTools) {
    this.timer = setInterval(() => void this.check_programs(), tools.check_time ?? CHECK_TIME);
    this.timer.unref();
  }

  private get entries(): ServiceEntryPoint[] {
    return this.context.workspaceState.get<ServiceEntryPoint[]>(KEY) ?? [];
  }

  private async store(entries: ServiceEntryPoint[]): Promise<void> {
    await this.context.workspaceState.update(KEY, entries);
    this.emitter.fire();
  }

  getChildren(parent?: ServiceEntryPoint): ServiceEntryPoint[] {
    return parent ? [] : this.entries;
  }

  getTreeItem({ id, program, procedure, user, condition, profile }: ServiceEntryPoint): vscode.TreeItem {
    const problem = this.problems.get(id);
    const state = this.runs.get(id)?.state ?? (problem ? "failed" : "off");
    const item = new vscode.TreeItem(procedure ? `${procedure} in ${program}` : program);
    item.id = id;
    item.description = [TEXTS[state], user, condition, profile && `profile ${profile}`].filter(text => text).join("  ·  ");
    item.tooltip = [item.label, `Jobs of ${user}`, condition && `Condition: ${condition}`, profile && `Settings of the debug profile ${profile}`, problem].filter(text => text).join("\n");
    item.iconPath = new vscode.ThemeIcon(ICONS[state]);
    item.checkboxState = this.runs.has(id) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    item.contextValue = "serviceEntry";
    return item;
  }

  /** The checkboxes of the view */
  async change(items: readonly [ServiceEntryPoint, vscode.TreeItemCheckboxState][]): Promise<void> {
    await Promise.all(items.map(([{ id }, state]) => state === vscode.TreeItemCheckboxState.Checked ? this.switch_on(id) : this.switch_off(id)));
  }

  /** Add an entry and switch it on */
  async add(values: Omit<ServiceEntryPoint, "id"> | undefined): Promise<void> {
    if (!values)
      return;
    const entries = this.entries;
    let entry = entries.find(other => is_same_entry(other, values));
    if (!entry) {
      entry = { id: randomUUID(), ...values };
      await this.store([...entries, entry]);
    }
    await this.switch_on(entry.id);
  }

  async switch_on(id: string): Promise<void> {
    if (this.runs.has(id))
      return;
    this.problems.delete(id);
    if (this.runs.size >= MAX_ACTIVE) {
      this.emitter.fire();
      void vscode.window.showWarningMessage(`Only ${MAX_ACTIVE} service entry points can wait at the same time. Switch off another one first.`);
      return;
    }
    const run: Run = { state: "starting", turn: 0 };
    this.runs.set(id, run);
    this.emitter.fire();
    if (await this.tools.ensure_host())
      await this.wait(id, run);
    else if (this.runs.get(id) === run)
      await this.switch_off(id);
  }

  /** A job that is debugged at the moment stays in the debugger */
  async switch_off(id: string): Promise<void> {
    const run = this.runs.get(id);
    this.runs.delete(id);
    this.problems.delete(id);
    this.emitter.fire();
    if (run)
      await this.stop_waiting(id, run);
  }

  private async stop_waiting(id: string, run: Run): Promise<void> {
    run.turn++;
    const { waiting } = run;
    run.waiting = undefined;
    if (waiting) {
      const stopped = Promise.all([this.stopping.get(id), waiting.stop()]).then(() => undefined);
      this.stopping.set(id, stopped);
    }
    await this.stopping.get(id);
  }

  private async wait(id: string, run: Run): Promise<void> {
    const turn = ++run.turn;
    const is_current = () => this.runs.get(id) === run && run.turn === turn;
    run.state = "starting";
    run.session = undefined;
    this.emitter.fire();
    await this.stopping.get(id);
    const entry = this.entries.find(other => other.id === id);
    if (!entry || !is_current())
      return;
    // Before it waits, so that no compilation is missed
    const [created] = await this.tools.created([entry]).catch(() => [undefined]);
    if (!is_current())
      return;
    run.created = created;
    try {
      const configuration = run.configuration = this.configuration(entry);
      const waiting = run.waiting = this.tools.create_session();
      await waiting.start(configuration, () => void (is_current() && this.debug(entry, run, is_current)),
        text => { if (is_current()) this.fail(entry, run, text || "The host program has ended"); });
    } catch (error) {
      if (is_current())
        this.fail(entry, run, error instanceof Error ? error.message : String(error));
      return;
    }
    // A job can already have been caught
    if (is_current() && run.state === "starting") {
      run.state = "waiting";
      this.emitter.fire();
    }
  }

  private configuration(entry: ServiceEntryPoint): vscode.DebugConfiguration {
    const profile = entry.profile === undefined ? undefined : this.tools.profiles().get(entry.profile);
    if (entry.profile !== undefined && !profile)
      throw new Error(`There is no debug profile "${entry.profile}". Choose another one with Edit Service Entry Point`);
    return entry_configuration(this.tools.type, entry, profile);
  }

  /** The debug profiles were changed: those that wait with other settings of their profile start again */
  async profiles_changed(): Promise<void> {
    await Promise.all(this.entries.map(async entry => {
      const run = this.runs.get(entry.id);
      if (entry.profile === undefined || !run?.configuration || run.state !== "waiting" && run.state !== "starting")
        return;
      let configuration: vscode.DebugConfiguration | undefined;
      try {
        configuration = this.configuration(entry);
      } catch {
        // The entry tells it when it starts again
      }
      if (JSON.stringify(configuration) !== JSON.stringify(run.configuration))
        await this.restart(entry.id);
    }));
  }

  /** Before the profile has its new name in the settings */
  async profile_renamed(name: string, new_name: string): Promise<void> {
    if (this.entries.some(({ profile }) => profile === name))
      await this.store(this.entries.map(entry => entry.profile === name ? { ...entry, profile: new_name } : entry));
  }

  private fail(entry: ServiceEntryPoint, run: Run, text: string): void {
    this.runs.delete(entry.id);
    this.problems.set(entry.id, text);
    this.emitter.fire();
    void this.stop_waiting(entry.id, run);
    this.report(entry.program, text);
  }

  /** One message for all entries that fail for the same reason at the same time */
  private report(program: string, text: string): void {
    const programs = this.failed.get(text);
    if (programs) {
      programs.add(program);
      return;
    }
    const added = new Set([program]);
    this.failed.set(text, added);
    setTimeout(() => {
      this.failed.delete(text);
      const names = [...added];
      void vscode.window.showErrorMessage(`Service entry point${names.length > 1 ? "s" : ""} ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}: ${text}`);
    }, PROBLEM_TIME);
  }

  /** A job has called the program and waits. VS Code starts a session, which takes it over: see take */
  private async debug(entry: ServiceEntryPoint, run: Run, is_current: () => boolean): Promise<void> {
    run.state = "caught";
    this.emitter.fire();
    let problem = "";
    try {
      await vscode.debug.startDebugging(undefined, { ...run.configuration!, [SERVICE_ENTRY]: entry.id });
    } catch (error) {
      problem = ` ${error instanceof Error ? error.message : String(error)}`;
    }
    // Otherwise, take has changed it. The job must never stay stopped
    if (is_current() && (run as Run).state === "caught")
      this.fail(entry, run, `A job has called it, but VS Code has not started the debug session. The job runs on.${problem}`);
  }

  /** Has the entry of this debug configuration caught a job that waits for its debug session? */
  has_caught(id: unknown): boolean {
    return typeof id === "string" && this.runs.get(id)?.state === "caught";
  }

  /**
   * The session for VS Code. If the user restarts one, there is no caught job: it is an ordinary session that waits for
   * the next call itself, so the entry must not do that at the same time.
   */
  async take(id: string, create_session: () => BackgroundSession): Promise<BackgroundSession> {
    const run = this.runs.get(id);
    if (!run)
      return create_session();
    const session = run.session = (run.state === "caught" ? run.waiting : undefined) ?? create_session();
    run.state = "debugging";
    if (run.waiting === session)
      run.waiting = undefined;
    else
      await this.stop_waiting(id, run);
    this.emitter.fire();
    return session;
  }

  /** VS Code has ended a session. If it is one of an entry, that waits for the next call */
  ended(session: BackgroundSession): void {
    for (const [id, run] of this.runs)
      if (run.session === session)
        void this.wait(id, run);
  }

  /** After a compilation, IBM i never stops at the old entry point again, and it doesn't tell that: set it again */
  private async check_programs(): Promise<void> {
    const waiting = this.entries.flatMap(entry => {
      const run = this.runs.get(entry.id);
      return run?.state === "waiting" && run.created ? [{ entry, run, turn: run.turn }] : [];
    });
    if (waiting.length === 0 || this.is_checking)
      return;
    this.is_checking = true;
    try {
      const created = await this.tools.created(waiting.map(({ entry }) => entry));
      await Promise.all(waiting.map(async ({ entry: { id }, run, turn }, i) => {
        if (!created[i] || created[i] === run.created || run.turn !== turn || run.state !== "waiting")
          return;
        await this.stop_waiting(id, run);
        if (this.runs.get(id) === run)
          await this.wait(id, run);
      }));
    } catch {
      // Without a connection, the host programs end, too
    } finally {
      this.is_checking = false;
    }
  }

  /** The entry of the view, or the one the user picks: the command palette passes nothing */
  private async pick(selected: unknown, title: string): Promise<ServiceEntryPoint | undefined> {
    const entries = this.entries;
    const entry = entries.find(({ id }) => id === (selected as ServiceEntryPoint | undefined)?.id);
    if (entry)
      return entry;
    if (entries.length === 0) {
      void vscode.window.showInformationMessage("There are no service entry points yet. Run \"Set Service Entry Point\".");
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(entries.map(found => {
      const { label, description } = this.getTreeItem(found);
      return { label: String(label), description: String(description), found };
    }), { title, matchOnDescription: true });
    return picked?.found;
  }

  /** User, procedure, condition and the other settings. For another program, add another entry */
  async edit(selected: unknown): Promise<void> {
    const id = (await this.pick(selected, "Edit Service Entry Point"))?.id;
    for (;;) {
      const entry = this.entries.find(other => other.id === id);
      if (!entry)
        return;
      const settings = [
        { label: "User profile", field: "user", prompt: "Only jobs of this user profile are debugged", value: entry.user, fallback: "",
          parse: (text: string) => object_name(text, "The user profile") },
        { label: "Procedure", field: "procedure", prompt: entry.is_service_program ? "Name of the procedure" : "Name of the procedure. Empty: the main procedure", value: entry.procedure ?? "", fallback: "the main procedure",
          parse: (text: string) => {
            if (!text.trim() && entry.is_service_program)
              throw new Error("Enter the name of the procedure");
            return text.trim() || undefined;
          } },
        { label: "Condition", field: "condition", prompt: "Jobs that don't meet it run on, for example COUNT = 5 AND NAME = 'ABC'. Empty: none", value: entry.condition ?? "", fallback: "none",
          parse: (text: string) => {
            if (text.trim())
              parse_condition(text.trim());
            return text.trim() || undefined;
          } },
      ];
      const picked = await vscode.window.showQuickPick([...settings.map(setting => ({ label: setting.label, description: setting.value || `(${setting.fallback})`, setting })),
        { label: "Other settings", description: entry.profile ? `of the debug profile ${entry.profile}` : "(none)", setting: undefined }], {
        title: `Edit Service Entry Point: ${entry.program}`, placeHolder: "Choose a setting to change it. Escape closes the list", ignoreFocusOut: true,
      });
      if (!picked)
        return;
      if (!picked.setting) {
        const profile = await this.pick_settings();
        if (profile && profile.name !== entry.profile)
          await this.replace(entry.id, "profile", profile.name);
        continue;
      }
      const { label, prompt, value, field, parse } = picked.setting;
      const check = (text: string) => {
        try {
          const changed = { ...entry, [field]: parse(text) };
          return this.entries.some(other => other.id !== id && is_same_entry(other, changed)) ? "There already is a service entry point for this procedure and user" : undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      };
      const text = await vscode.window.showInputBox({ title: label, prompt, value, ignoreFocusOut: true, validateInput: check });
      if (text === undefined || text === value)
        continue;
      await this.replace(entry.id, field, parse(text));
    }
  }

  private async replace(id: string, field: string, value: unknown): Promise<void> {
    await this.store(this.entries.map(other => other.id === id ? { ...other, [field]: value } : other));
    await this.restart(id);
  }

  /** The profile with the other settings. Undefined = cancelled */
  private async pick_settings(): Promise<{ name?: string } | undefined> {
    const names = [...this.tools.profiles().keys()].sort((a, b) => a.localeCompare(b));
    const items: (vscode.QuickPickItem & { name?: string })[] = [{ label: "None" }, { label: "", kind: vscode.QuickPickItemKind.Separator }, ...names.map(name => ({ label: name, name }))];
    return vscode.window.showQuickPick(items, { title: "Other settings", ignoreFocusOut: true,
      placeHolder: "A debug profile for more programs, watched variables, breaks on value change, ... Its breakpoints are not set" });
  }

  /** The entry was changed. A job that is debugged at the moment stays in the debugger: the change counts for the next one */
  private async restart(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run || run.state === "debugging")
      return;
    await this.stop_waiting(id, run);
    if (this.runs.get(id) === run)
      await this.wait(id, run);
  }

  async delete(selected: unknown): Promise<void> {
    const entry = await this.pick(selected, "Delete Service Entry Point");
    if (!entry)
      return;
    await this.store(this.entries.filter(({ id }) => id !== entry.id));
    await this.switch_off(entry.id);
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const { waiting } of this.runs.values())
      waiting?.dispose();
    this.runs.clear();
    this.emitter.dispose();
  }
}
