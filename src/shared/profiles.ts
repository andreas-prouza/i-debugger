/**
 * Debug profiles: the start of a session together with its breakpoints and watched variables.
 * They are stored in the setting i-debugger.profiles, so they can be edited and shared.
 */

export interface SavedBreakpoint {
  /** Path in the workspace folder, or a complete URI */
  source: string;
  /** First line is 1 */
  line: number;
  condition?: string;
  /** Only saved if it is false */
  enabled?: boolean;
}

export interface Profile {
  /** Everything of a debug configuration except its name and type */
  configuration: Record<string, unknown>;
  breakpoints: SavedBreakpoint[];
  watch: string[];
}

const is_object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function string_list(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "") : [];
}

/** A profile of the workspace replaces the one of the user. VS Code would mix the settings of both. */
export function merge_profiles(...settings: unknown[]): Map<string, Profile> {
  return new Map(settings.flatMap(setting => [...read_profiles(setting)]));
}

/** The setting can be edited by hand, so wrong entries are left out */
export function read_profiles(setting: unknown): Map<string, Profile> {
  const profiles = new Map<string, Profile>();
  for (const [name, value] of Object.entries(is_object(setting) ? setting : {})) {
    if (!is_object(value) || !is_object(value.configuration))
      continue;
    const breakpoints = (Array.isArray(value.breakpoints) ? value.breakpoints : [])
      .filter((entry): entry is SavedBreakpoint => is_object(entry) && typeof entry.source === "string"
        && Number.isInteger(entry.line) && Number(entry.line) > 0);
    profiles.set(name, { configuration: value.configuration, breakpoints, watch: string_list(value.watch) });
  }
  return profiles;
}

/** Settings of a session that make sense the next time, too */
export function saved_configuration(configuration: Record<string, unknown>): Record<string, unknown> {
  const saved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(configuration))
    if (!["name", "type", "profile", "watch"].includes(key) && !key.startsWith("__"))
      saved[key] = value;
  // The number of a job is different every time
  if (typeof saved.job === "string")
    saved.job = "${command:pickJob}";
  return saved;
}

const key = ({ source, line }: SavedBreakpoint) => `${source}|${line}`;

/**
 * What has to change before a profile starts. Breakpoints of other profiles are removed, because
 * they can be restored. Breakpoints that are in no profile stay.
 */
export function breakpoint_changes(name: string, profiles: Map<string, Profile>, current: SavedBreakpoint[]):
    { add: SavedBreakpoint[], remove: SavedBreakpoint[] } {
  // Without the profile, all its breakpoints would look like those of others
  if (!profiles.has(name))
    return { add: [], remove: [] };
  const own = new Map((profiles.get(name)?.breakpoints ?? []).map(breakpoint => [key(breakpoint), breakpoint]));
  const others = new Set([...profiles].filter(([other]) => other !== name)
    .flatMap(([, profile]) => profile.breakpoints.map(key)));
  const same = (a: SavedBreakpoint, b: SavedBreakpoint) =>
    (a.condition ?? "") === (b.condition ?? "") && (a.enabled ?? true) === (b.enabled ?? true);

  const remove = current.filter(breakpoint => {
    const wanted = own.get(key(breakpoint));
    return wanted ? !same(wanted, breakpoint) : others.has(key(breakpoint));
  });
  const kept = new Set(current.filter(breakpoint => !remove.includes(breakpoint)).map(key));
  return { add: [...own.values()].filter(breakpoint => !kept.has(key(breakpoint))), remove };
}
