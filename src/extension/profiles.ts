import * as vscode from "vscode";
import { breakpoint_changes, merge_profiles, Profile, saved_configuration, SavedBreakpoint, string_list } from "../shared/profiles";

const SECTION = "i-debugger";
const LAST_PROFILE = "profile";

export function all_profiles(): Map<string, Profile> {
  const { globalValue, workspaceValue } = vscode.workspace.getConfiguration(SECTION).inspect("profiles") ?? {};
  return merge_profiles(globalValue, workspaceValue);
}

/** Save or delete a profile. The settings of the workspace and of the user can both have profiles. */
async function store(name: string, profile: Profile | undefined): Promise<void> {
  const settings = vscode.workspace.getConfiguration(SECTION);
  const { workspaceValue, globalValue } = settings.inspect<Record<string, unknown>>("profiles") ?? {};
  const save_in = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  for (const [target, value] of [[vscode.ConfigurationTarget.Workspace, workspaceValue], [vscode.ConfigurationTarget.Global, globalValue]] as const) {
    const { [name]: old, ...others } = value ?? {};
    if (profile && target === save_in)
      await settings.update("profiles", { ...others, [name]: profile }, target);
    else if (!profile && old !== undefined)
      await settings.update("profiles", Object.keys(others).length > 0 ? others : undefined, target);
  }
}

/** Paths in the workspace are saved without the folder, so others can use the profile, too */
function to_saved(breakpoint: vscode.SourceBreakpoint): SavedBreakpoint {
  const { uri, range } = breakpoint.location;
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  return {
    source: folder ? vscode.workspace.asRelativePath(uri, (vscode.workspace.workspaceFolders?.length ?? 0) > 1) : uri.toString(),
    line: range.start.line + 1,
    ...breakpoint.condition ? { condition: breakpoint.condition } : {},
    ...breakpoint.enabled ? {} : { enabled: false },
  };
}

function to_uri(source: string): vscode.Uri | undefined {
  if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(source))
    return vscode.Uri.parse(source);
  const folders = vscode.workspace.workspaceFolders ?? [];
  const [first, ...rest] = source.split("/");
  const named = folders.length > 1 ? folders.find(folder => folder.name === first) : undefined;
  const base = named ?? folders[0];
  return base && vscode.Uri.joinPath(base.uri, ...named ? rest : [source]);
}

function source_breakpoints(): vscode.SourceBreakpoint[] {
  return vscode.debug.breakpoints.filter((entry): entry is vscode.SourceBreakpoint => entry instanceof vscode.SourceBreakpoint);
}

/** Set the breakpoints of a profile before its session starts. Returns false if there is no such profile. */
export function restore_breakpoints(name: string): boolean {
  if (!all_profiles().has(name)) {
    void vscode.window.showErrorMessage(`There is no debug profile "${name}". Check the name in launch.json, or remove "profile" there.`);
    return false;
  }
  const current = source_breakpoints().map(breakpoint => ({ breakpoint, ...to_saved(breakpoint) }));
  const { add, remove } = breakpoint_changes(name, all_profiles(), current);
  vscode.debug.removeBreakpoints(current.filter(entry => remove.includes(entry)).map(entry => entry.breakpoint));
  vscode.debug.addBreakpoints(add.flatMap(({ source, line, condition, enabled }) => {
    const uri = to_uri(source);
    return uri ? [new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line - 1, 0)), enabled ?? true, condition)] : [];
  }));
  return true;
}

/** Debug configuration that starts a profile */
export function profile_configuration(type: string, name: string, profile: Profile): vscode.DebugConfiguration {
  return { request: "launch", ...profile.configuration, type, name, profile: name, watch: profile.watch };
}

/** Save the last session: how it was started, the breakpoints and the watched variables */
export async function save_profile(context: vscode.ExtensionContext, configuration: vscode.DebugConfiguration | undefined,
    watched: string[]): Promise<void> {
  if (!configuration) {
    void vscode.window.showInformationMessage("Start a debug session first. The profile saves how it was started, its breakpoints and the watched variables.");
    return;
  }
  const name = (await vscode.window.showInputBox({
    title: "Save Debug Profile",
    prompt: "Name of the profile. An existing profile with this name is replaced.",
    value: String(configuration.profile ?? context.workspaceState.get(LAST_PROFILE) ?? configuration.name),
    ignoreFocusOut: true,
    validateInput: value => value.trim() ? undefined : "Enter a name",
  }))?.trim();
  if (!name)
    return;
  const breakpoints = source_breakpoints().map(to_saved);
  const watch = [...new Set([...string_list(configuration.watch), ...watched])];
  await store(name, { configuration: saved_configuration(configuration), breakpoints, watch });
  await context.workspaceState.update(LAST_PROFILE, name);
  void vscode.window.showInformationMessage(`Profile "${name}" is saved: ${breakpoints.length} breakpoints, ${watch.length} watched variables.`);
}

/** Texts for the lists of profiles */
function profile_texts({ configuration, breakpoints, watch }: Profile): { description: string, detail: string } {
  return {
    description: String(configuration.program ?? ""),
    detail: [configuration.command, `${breakpoints.length} breakpoints`, `${watch.length} watched variables`].filter(text => text).join("  ·  "),
  };
}

/** View in the activity bar. An element is the name of a profile, and the commands of the view get it. */
export class ProfileView implements vscode.TreeDataProvider<string>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  // The profiles can also be changed in the settings
  private readonly listener = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration(`${SECTION}.profiles`))
      this.emitter.fire();
  });

  getChildren(parent?: string): string[] {
    return parent === undefined ? [...all_profiles().keys()].sort((a, b) => a.localeCompare(b)) : [];
  }

  getTreeItem(name: string): vscode.TreeItem {
    const item = new vscode.TreeItem(name);
    const profile = all_profiles().get(name);
    if (profile) {
      const { description, detail } = profile_texts(profile);
      item.description = description;
      item.tooltip = `${name}\n${detail}`;
    }
    item.iconPath = new vscode.ThemeIcon("bug");
    item.contextValue = "profile";
    return item;
  }

  dispose(): void {
    this.listener.dispose();
    this.emitter.dispose();
  }
}

export async function pick_profile(title: string): Promise<string | undefined> {
  const profiles = all_profiles();
  if (profiles.size === 0) {
    void vscode.window.showInformationMessage("There are no debug profiles yet. Start a debug session and run \"Save Debug Profile\".");
    return undefined;
  }
  const picked = await vscode.window.showQuickPick([...profiles].map(([name, profile]) => ({ label: name, ...profile_texts(profile) })), { title, matchOnDescription: true, matchOnDetail: true });
  return picked?.label;
}

export async function delete_profile(selected?: string): Promise<void> {
  const name = selected ?? await pick_profile("Delete Debug Profile");
  if (!name || await vscode.window.showWarningMessage(`Delete the debug profile "${name}"?`, { modal: true }, "Delete") !== "Delete")
    return;
  await store(name, undefined);
}
