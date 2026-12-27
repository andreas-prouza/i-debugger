import * as vscode from "vscode";
import { Profile, with_watches } from "../shared/profiles";
import { all_profiles, profile_texts, restore_breakpoints, save_as_profile, start_configuration } from "./profiles";

const KEY = "history";
const MAX_ENTRIES = 20;
/** Internal field of a debug configuration: the number of a start */
const START = "__historyStart";

/** A debug session of the past: everything that is needed to start it again */
interface HistoryEntry {
  name: string;
  /** Milliseconds */
  time: number;
  profile: Profile;
}

/** The last debug sessions of the workspace, the newest first. View in the activity bar */
export class History implements vscode.TreeDataProvider<HistoryEntry>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;

  /** The profile that starts at the moment, and the number of its start */
  private starting: { number: number, profile: Profile } | undefined;
  private starts = 0;

  constructor(private readonly context: vscode.ExtensionContext) { }

  private get entries(): HistoryEntry[] {
    return this.context.workspaceState.get<HistoryEntry[]>(KEY) ?? [];
  }

  private async store(entries: HistoryEntry[] | undefined): Promise<void> {
    await this.context.workspaceState.update(KEY, entries?.slice(0, MAX_ENTRIES));
    this.emitter.fire();
  }

  /**
   * At the start and at the end of a session. The same session is only once in the list. Has stopped: until
   * then, the session can't know its watches, so those of the last time stay.
   */
  async add(name: string, profile: Profile, has_stopped: boolean): Promise<void> {
    const is_same = (entry: HistoryEntry) => JSON.stringify(entry.profile.configuration) === JSON.stringify(profile.configuration);
    const last = this.entries.find(is_same);
    await this.store([{ name, time: Date.now(), profile: last && !has_stopped ? with_watches(profile, last.profile) : profile },
      ...this.entries.filter(entry => !is_same(entry))]);
  }

  getChildren(parent?: HistoryEntry): HistoryEntry[] {
    return parent ? [] : this.entries;
  }

  getTreeItem({ name, time, profile }: HistoryEntry): vscode.TreeItem {
    const item = new vscode.TreeItem(name);
    const { description, detail } = profile_texts(profile);
    item.description = [new Date(time).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }), description].filter(text => text).join("  ·  ");
    item.tooltip = `${name}\n${detail}`;
    item.iconPath = new vscode.ThemeIcon("history");
    item.contextValue = "history";
    return item;
  }

  /** The entry of the view, or the one the user picks: the command palette passes nothing */
  private async pick(selected: unknown, title: string): Promise<HistoryEntry | undefined> {
    const entries = this.entries;
    const entry = entries.find(({ time }) => time === (selected as HistoryEntry | undefined)?.time);
    if (entry)
      return entry;
    if (entries.length === 0) {
      void vscode.window.showInformationMessage("There was no debug session in this workspace yet.");
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(entries.map(found => {
      const { label, description, tooltip } = this.getTreeItem(found);
      return { label: String(label), description: String(description), detail: String(tooltip).split("\n").pop(), found };
    }), { title, matchOnDescription: true, matchOnDetail: true });
    return picked?.found;
  }

  /** See set_breakpoints */
  async start(type: string, selected: unknown): Promise<vscode.DebugConfiguration | undefined> {
    const entry = await this.pick(selected, "Start a Session of the History");
    if (!entry)
      return undefined;
    this.starting = { number: ++this.starts, profile: entry.profile };
    return { ...start_configuration(type, entry.name, entry.profile), [START]: this.starts };
  }

  /**
   * The breakpoints of the session are set again, too, as for a profile. Only when VS Code has asked all questions of
   * the configuration, because the user can cancel them. And only once, not when the session is restarted.
   */
  set_breakpoints(configuration: vscode.DebugConfiguration): vscode.DebugConfiguration {
    const { [START]: number, ...others } = configuration;
    if (number === undefined)
      return configuration;
    const { starting } = this;
    if (starting && starting.number === number) {
      // No profile can have this name
      restore_breakpoints("", new Map([...all_profiles(), ["", starting.profile]]));
      this.starting = undefined;
    }
    return others as vscode.DebugConfiguration;
  }

  async save_profile(selected: unknown): Promise<void> {
    const entry = await this.pick(selected, "Save a Session of the History as Debug Profile");
    if (entry)
      await save_as_profile(this.context, entry.name, () => entry.profile);
  }

  async delete(selected: unknown): Promise<void> {
    const entry = await this.pick(selected, "Remove a Session from the History");
    if (entry)
      await this.store(this.entries.filter(({ time }) => time !== entry.time));
  }

  async clear(): Promise<void> {
    if (await vscode.window.showWarningMessage("Remove all debug sessions from the history?", { modal: true }, "Remove") === "Remove")
      await this.store(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
