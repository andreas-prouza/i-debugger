/**
 * Debug profiles: the start of a session together with its breakpoints and watched variables.
 * They are stored in the setting i-debugger.profiles, so they can be edited and shared.
 */

export interface SavedBreakpoint {
  /** Path in the workspace folder, or a complete URI */
  source?: string;
  /** First line is 1 */
  line?: number;
  /** Name of a procedure, instead of source and line */
  function?: string;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
  /** Only saved if it is false */
  enabled?: boolean;
}

/** A variable that stops the program when it changes. It is set when its procedure is called. */
export interface StartWatch {
  variable: string;
  /** Default: the main procedure */
  procedure?: string;
  condition?: string;
  hitCondition?: string;
}

export interface Profile {
  /** Everything of a debug configuration except its name and type */
  configuration: Record<string, unknown>;
  breakpoints: SavedBreakpoint[];
  watch: string[];
  breakOnChange?: StartWatch[];
}

const is_object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function string_list(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "") : [];
}

/** The setting and launch.json can be edited by hand. A single name is enough. */
export function start_watches(value: unknown): StartWatch[] {
  const text = (part: unknown) => typeof part === "string" && part.trim() ? part.trim() : undefined;
  return (Array.isArray(value) ? value : []).flatMap(entry => {
    const values: Record<string, unknown> = is_object(entry) ? entry : { variable: entry };
    const variable = text(values.variable);
    const others = (["procedure", "condition", "hitCondition"] as const).flatMap(field => text(values[field]) ? [[field, text(values[field])]] : []);
    return variable ? [{ variable, ...Object.fromEntries(others) }] : [];
  });
}

/** The same with the watches of an earlier session that are not in it. The same variable can have another condition now */
export function with_watches(profile: Profile, earlier: Profile): Profile {
  const current = profile.breakOnChange ?? [];
  const old = earlier.breakOnChange ?? [];
  const find = (watches: StartWatch[], { variable, procedure }: StartWatch) => watches.find(other => variable === other.variable && procedure === other.procedure);
  const watches = [...old.map(watch => find(current, watch) ?? watch), ...current.filter(watch => !find(old, watch))];
  return { ...profile, watch: [...new Set([...earlier.watch, ...profile.watch])], ...watches.length > 0 && { breakOnChange: watches } };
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
      .filter((entry): entry is SavedBreakpoint => is_object(entry) && (typeof entry.function === "string" && entry.function.trim() !== ""
        || typeof entry.source === "string" && Number.isInteger(entry.line) && Number(entry.line) > 0));
    const watches = start_watches(value.breakOnChange);
    profiles.set(name, { configuration: value.configuration, breakpoints, watch: string_list(value.watch), ...watches.length > 0 && { breakOnChange: watches } });
  }
  return profiles;
}

/** Settings of a session that make sense the next time, too */
export function saved_configuration(configuration: Record<string, unknown>): Record<string, unknown> {
  const saved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(configuration))
    if (!["name", "type", "profile", "watch", "breakOnChange"].includes(key) && !key.startsWith("__"))
      saved[key] = value;
  // The number of a job is different every time
  if (typeof saved.job === "string")
    saved.job = "${command:pickJob}";
  return saved;
}

/** Settings that only belong to one way to start a session */
const ONLY_FOR: Record<string, string[]> = { launch: ["command", "jobQueue", "multiThreaded"], attach: ["job", "stopOnAttach", "serviceEntryPoint"] };

/**
 * A configuration of launch.json with the name of a profile: what is missing there comes from the profile. Not what
 * belongs to another way to start the session, or to another program.
 */
export function with_profile<T extends Record<string, unknown>>(configuration: T, profile: Profile): T {
  const request = configuration.request ?? "launch";
  const unused = ["type", "name", "request", "profile", ...Object.entries(ONLY_FOR).flatMap(([other, names]) => other === request ? [] : names)];
  const program = (value: unknown) => String(value ?? "").trim().toUpperCase();
  if (configuration.program !== undefined && program(configuration.program) !== program(profile.configuration.program))
    unused.push("command");
  // Either a job or a call
  if (configuration.serviceEntryPoint)
    unused.push("job", "stopOnAttach");
  if (configuration.job !== undefined)
    unused.push("serviceEntryPoint");
  const settings = Object.entries(profile.configuration).filter(([name]) => !unused.includes(name) && !name.startsWith("__"));
  return { ...Object.fromEntries(settings), ...profile.watch.length > 0 && { watch: profile.watch }, ...profile.breakOnChange && { breakOnChange: profile.breakOnChange }, ...configuration };
}

/** A name for a new profile, for example "ORDERS 2" if there already is "ORDERS" */
export function free_name(name: string, used: string[]): string {
  let number = 1;
  const numbered = () => number === 1 ? name : `${name} ${number}`;
  while (used.includes(numbered()))
    number++;
  return numbered();
}

const key = (breakpoint: SavedBreakpoint) => breakpoint.function ? `${breakpoint.function}()` : `${breakpoint.source}|${breakpoint.line}`;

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
  const same = (a: SavedBreakpoint, b: SavedBreakpoint) => (a.enabled ?? true) === (b.enabled ?? true)
    && (["condition", "hitCondition", "logMessage"] as const).every(field => (a[field] ?? "") === (b[field] ?? ""));

  const remove = current.filter(breakpoint => {
    const wanted = own.get(key(breakpoint));
    return wanted ? !same(wanted, breakpoint) : others.has(key(breakpoint));
  });
  const kept = new Set(current.filter(breakpoint => !remove.includes(breakpoint)).map(key));
  return { add: [...own.values()].filter(breakpoint => !kept.has(key(breakpoint))), remove };
}
