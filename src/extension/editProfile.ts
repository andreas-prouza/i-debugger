import * as vscode from "vscode";
import { change_setting, other_entries, profile_settings, ProfileSetting } from "../shared/profileSettings";
import { free_name, saved_configuration } from "../shared/profiles";
import { LAST_PROFILE, pick_profile, replace_profile, store_profile, stored_profile, stored_names } from "./profiles";

interface SettingItem extends vscode.QuickPickItem {
  /** Changes it. Returns the name of the profile, undefined = the list isn't needed any more */
  run?: () => Promise<string | undefined>;
}

function check(parse: (text: string) => unknown): (text: string) => string | undefined {
  return text => {
    try {
      parse(text);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
}

const name_problem = (value: string, current?: string) => !value.trim() ? "Enter a name"
  : value.trim() !== current && stored_names().includes(value.trim()) ? "There already is a profile with this name" : undefined;

/** Called before a profile gets its new name */
export type Renamed = (name: string, new_name: string) => Promise<void>;

/**
 * A profile that no session was saved for. The list for its other settings opens at once. It has no breakpoints: those
 * that are set at the moment can belong to other programs.
 */
export async function create_profile(context: vscode.ExtensionContext, configuration: Record<string, unknown>, program: string, renamed: Renamed): Promise<void> {
  const name = (await vscode.window.showInputBox({
    title: "Create Debug Profile",
    prompt: "Name of the profile",
    value: free_name(program.split("/")[1], stored_names()),
    ignoreFocusOut: true,
    validateInput: value => name_problem(value),
  }))?.trim();
  if (!name)
    return;
  await store_profile(name, { configuration: saved_configuration(configuration), breakpoints: [], watch: [] });
  await edit_profile(context, renamed, name);
}

/** The list stays open until the user closes it. Every change is saved at once */
export async function edit_profile(context: vscode.ExtensionContext, renamed: Renamed, selected?: string): Promise<void> {
  let name = selected ?? await pick_profile("Edit Debug Profile");
  while (name !== undefined) {
    const current = name;
    const profile = stored_profile(current)?.profile;
    if (!profile)
      return;
    const items: SettingItem[] = [
      { label: "Name", description: current, run: () => rename(context, current, renamed) },
      ...profile_settings(profile).map(setting => ({
        label: setting.label,
        description: setting.text || `(${setting.fallback})`,
        run: () => change(current, setting),
      })),
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      { label: "$(json) Open settings.json", description: `Everything else: ${other_entries(profile)}`, run: () => open_settings(current) },
    ];
    const picked: SettingItem | undefined = await vscode.window.showQuickPick(items, {
      title: `Edit Debug Profile: ${current}`,
      placeHolder: "Choose a setting to change it. Escape closes the list",
      matchOnDescription: true,
      ignoreFocusOut: true,
    });
    name = await picked?.run?.();
  }
}

async function change(name: string, { path, label, prompt, text, fallback, proposal, choices, parse }: ProfileSetting): Promise<string> {
  let value: unknown;
  if (choices) {
    const picked = await vscode.window.showQuickPick(choices.map(choice => ({ ...choice, description: choice.label === (text || fallback) ? "current" : undefined })), { title: label, placeHolder: prompt });
    if (!picked)
      return name;
    value = picked.value;
  } else {
    const typed = await vscode.window.showInputBox({ title: label, prompt, value: text || proposal, ignoreFocusOut: true, validateInput: check(parse) });
    if (typed === undefined)
      return name;
    value = parse(typed);
  }
  // It can have been changed in the settings in the meantime
  const stored = stored_profile(name);
  if (stored)
    await replace_profile(name, name, change_setting(stored.profile, path, value));
  return name;
}

async function rename(context: vscode.ExtensionContext, name: string, renamed: Renamed): Promise<string> {
  const typed = (await vscode.window.showInputBox({
    title: "Name",
    prompt: "Name of the profile. If launch.json uses the profile, change the name there, too",
    value: name,
    ignoreFocusOut: true,
    validateInput: value => name_problem(value, name),
  }))?.trim();
  const stored = stored_profile(name);
  if (!typed || typed === name || !stored)
    return name;
  await renamed(name, typed);
  await replace_profile(name, typed, stored.profile);
  if (context.workspaceState.get(LAST_PROFILE) === name)
    await context.workspaceState.update(LAST_PROFILE, typed);
  return typed;
}

async function open_settings(name: string): Promise<undefined> {
  const is_workspace = stored_profile(name)?.target === vscode.ConfigurationTarget.Workspace;
  await vscode.commands.executeCommand(is_workspace ? "workbench.action.openWorkspaceSettingsFile" : "workbench.action.openSettingsJson",
    { revealSetting: { key: "i-debugger.profiles", edit: true } });
}
