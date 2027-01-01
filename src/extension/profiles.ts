import * as vscode from "vscode";
import { breakpoint_changes, merge_profiles, Profile, read_profiles, saved_configuration, SavedBreakpoint, start_watches, StartWatch, string_list } from "../shared/profiles";

const SECTION = "i-debugger";
export const LAST_PROFILE = "profile";

export function all_profiles(): Map<string, Profile> {
  const { globalValue, workspaceValue } = vscode.workspace.getConfiguration(SECTION).inspect("profiles") ?? {};
  return merge_profiles(globalValue, workspaceValue);
}

/** Save or delete a profile. The settings of the workspace and of the user can both have profiles. */
export async function store_profile(name: string, profile: Profile | undefined): Promise<void> {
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

function stored_settings(): { target: vscode.ConfigurationTarget, value: Record<string, unknown> }[] {
  const { workspaceValue, globalValue } = vscode.workspace.getConfiguration(SECTION).inspect<Record<string, unknown>>("profiles") ?? {};
  return [{ target: vscode.ConfigurationTarget.Workspace, value: workspaceValue ?? {} }, { target: vscode.ConfigurationTarget.Global, value: globalValue ?? {} }];
}

/** Also those with errors, which all_profiles leaves out */
export function stored_names(): string[] {
  return stored_settings().flatMap(({ value }) => Object.keys(value));
}

/** A profile as it is in the settings, and which ones. The same that all_profiles has */
export function stored_profile(name: string): { target: vscode.ConfigurationTarget, profile: Record<string, unknown> } | undefined {
  const found = stored_settings().find(({ value }) => read_profiles(value).has(name));
  return found && { target: found.target, profile: found.value[name] as Record<string, unknown> };
}

/** Change or rename a profile. It stays in the same settings, at the same place */
export async function replace_profile(name: string, new_name: string, profile: Record<string, unknown>): Promise<void> {
  const target = stored_profile(name)?.target;
  const { value } = stored_settings().find(settings => settings.target === target) ?? {};
  if (value)
    await vscode.workspace.getConfiguration(SECTION).update("profiles",
      Object.fromEntries(Object.entries(value).map(([key, old]) => key === name ? [new_name, profile] : [key, old])), target);
}

type ProfileBreakpoint = vscode.SourceBreakpoint | vscode.FunctionBreakpoint;

/** Paths in the workspace are saved without the folder, so others can use the profile, too */
function to_saved(breakpoint: ProfileBreakpoint): SavedBreakpoint {
  const { condition, hitCondition, logMessage, enabled } = breakpoint;
  const options = { ...condition && { condition }, ...hitCondition && { hitCondition }, ...logMessage && { logMessage }, ...!enabled && { enabled } };
  if (breakpoint instanceof vscode.FunctionBreakpoint)
    return { function: breakpoint.functionName, ...options };
  const { uri, range } = breakpoint.location;
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  return {
    source: folder ? vscode.workspace.asRelativePath(uri, (vscode.workspace.workspaceFolders?.length ?? 0) > 1) : uri.toString(),
    line: range.start.line + 1,
    ...options,
  };
}

function to_breakpoint({ source = "", line = 1, function: name, condition, hitCondition, logMessage, enabled = true }: SavedBreakpoint): ProfileBreakpoint | undefined {
  if (name)
    return new vscode.FunctionBreakpoint(name, enabled, condition, hitCondition, logMessage);
  const uri = to_uri(source);
  return uri && new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line - 1, 0)), enabled, condition, hitCondition, logMessage);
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

function current_breakpoints(): ProfileBreakpoint[] {
  return vscode.debug.breakpoints.filter((entry): entry is ProfileBreakpoint =>
    entry instanceof vscode.SourceBreakpoint || entry instanceof vscode.FunctionBreakpoint);
}

/** What a debug session tells about its watches, see DebugSession */
export interface SessionState {
  watched_expressions: string[];
  saved_watches: StartWatch[];
  changed_ccsid?: number;
}

/** Everything that is needed to start a session again */
export function session_profile(configuration: vscode.DebugConfiguration, session: SessionState | undefined): Profile {
  const watches = start_watches(session?.saved_watches ?? configuration.breakOnChange);
  const { ccsid, ...others } = configuration;
  const used_ccsid = session?.changed_ccsid === undefined ? ccsid : session.changed_ccsid || undefined;
  return {
    configuration: saved_configuration({ ...others, ...used_ccsid !== undefined && { ccsid: used_ccsid } }),
    breakpoints: current_breakpoints().map(to_saved),
    watch: [...new Set([...string_list(configuration.watch), ...session?.watched_expressions ?? []])],
    ...watches.length > 0 && { breakOnChange: watches },
  };
}

/** Set the breakpoints of a profile before its session starts. Returns false if there is no such profile. */
export function restore_breakpoints(name: string, profiles = all_profiles()): boolean {
  if (!profiles.has(name)) {
    void vscode.window.showErrorMessage(`There is no debug profile "${name}". Check the name in launch.json, or remove "profile" there.`);
    return false;
  }
  const current = current_breakpoints().map(breakpoint => ({ breakpoint, ...to_saved(breakpoint) }));
  const { add, remove } = breakpoint_changes(name, profiles, current);
  vscode.debug.removeBreakpoints(current.filter(entry => remove.includes(entry)).map(entry => entry.breakpoint));
  vscode.debug.addBreakpoints(add.flatMap(saved => to_breakpoint(saved) ?? []));
  return true;
}

/** Debug configuration that starts a profile */
export function profile_configuration(type: string, name: string, profile: Profile): vscode.DebugConfiguration {
  return { ...start_configuration(type, name, profile), profile: name };
}

/** The same without the name of a profile, for example for a session of the history */
export function start_configuration(type: string, name: string, { configuration, watch, breakOnChange }: Profile): vscode.DebugConfiguration {
  return { request: "launch", ...configuration, type, name, watch, ...breakOnChange && { breakOnChange } };
}

/** Save the last session: how it was started, the breakpoints and the watched variables */
export async function save_profile(context: vscode.ExtensionContext, configuration: vscode.DebugConfiguration | undefined,
    session: SessionState | undefined): Promise<void> {
  if (!configuration) {
    void vscode.window.showInformationMessage("Start a debug session first. The profile saves how it was started, its breakpoints and the watched variables.");
    return;
  }
  await save_as_profile(context, String(configuration.profile ?? context.workspaceState.get(LAST_PROFILE) ?? configuration.name),
    () => session_profile(configuration, session));
}

export async function save_as_profile(context: vscode.ExtensionContext, default_name: string, content: () => Profile): Promise<void> {
  const name = (await vscode.window.showInputBox({
    title: "Save Debug Profile",
    prompt: "Name of the profile. An existing profile with this name is replaced.",
    value: default_name,
    ignoreFocusOut: true,
    validateInput: value => value.trim() ? undefined : "Enter a name",
  }))?.trim();
  if (!name)
    return;
  const profile = content();
  await store_profile(name, profile);
  await context.workspaceState.update(LAST_PROFILE, name);
  void vscode.window.showInformationMessage(`Profile "${name}" is saved: ${counts(profile).join(", ")}.`);
}

function counts({ breakpoints, watch, breakOnChange = [] }: Profile): string[] {
  return [`${breakpoints.length} breakpoints`, `${watch.length} watched variables`,
    ...breakOnChange.length > 0 ? [`${breakOnChange.length} breaks on value change`] : []];
}

/** Texts for the lists of profiles */
export function profile_texts(profile: Profile): { description: string, detail: string } {
  const { configuration } = profile;
  const { serviceProgram } = (configuration.serviceEntryPoint ?? {}) as Record<string, unknown>;
  return {
    description: String(configuration.program ?? serviceProgram ?? ""),
    detail: [configuration.command, ...counts(profile)].filter(text => text).join("  ·  "),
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
  await store_profile(name, undefined);
}
