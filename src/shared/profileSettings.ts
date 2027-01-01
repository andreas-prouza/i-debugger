import { parse_condition } from "./condition";
import { ccsid_number, job_name, object_name, qualified_name } from "./names";

/** The settings of a debug profile that can be changed one by one, see editProfile.ts */

export interface ProfileSetting {
  /** Place in the profile, for example ["configuration", "command"] */
  path: string[];
  label: string;
  /** Value as text. Empty: it is not set */
  text: string;
  /** What happens if it is not set */
  fallback: string;
  prompt: string;
  /** For the input box, if it is another text */
  proposal?: string;
  /** Instead of an input box */
  choices?: { label: string, value: unknown }[];
  /** Value of an entered text. Throws an Error if it is wrong. Undefined: not set */
  parse(text: string): unknown;
}

type Values = Record<string, unknown>;

const values = (value: unknown): Values => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Values : {};
/** For example ${input:program}: only VS Code knows its value, at the start of a session */
const has_variable = (text: string) => text.includes("${");

function default_command(program: unknown): string {
  const name = String(program ?? "").trim();
  return `CALL PGM(${has_variable(name) ? name : name.toUpperCase()})`;
}

/** The job of a debug configuration: VS Code asks for it at every start */
export const ASK_FOR_JOB = "${command:pickJob}";

/** Separated by commas, but not those in parentheses: TAB(3,2) is one variable */
export function split_list(text: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const char of text) {
    depth = Math.max(0, depth + (char === "(" ? 1 : char === ")" ? -1 : 0));
    if (char === "," && depth === 0)
      parts.push("");
    else
      parts[parts.length - 1] += char;
  }
  return parts.map(part => part.trim()).filter(part => part);
}

function value_text(value: unknown): string {
  if (Array.isArray(value))
    return value.filter(entry => typeof entry === "string").join(", ");
  return ["string", "number"].includes(typeof value) ? String(value) : "";
}

/** Empty: not set. A variable can't be checked */
const optional = (check: (text: string) => unknown) => (text: string): unknown => {
  const value = text.trim();
  return value === "" ? undefined : has_variable(value) ? value : check(value);
};

const list = (check: (name: string) => string) => (text: string): string[] | undefined => {
  const names = split_list(text).map(name => has_variable(name) ? name : check(name));
  return names.length > 0 ? [...new Set(names)] : undefined;
};

export function profile_settings(profile: Values): ProfileSetting[] {
  const configuration = values(profile.configuration);
  const { request = "launch", program, serviceEntryPoint } = configuration;
  const entry = values(serviceEntryPoint);
  const is_batch = request === "launch";
  const waits = !is_batch && Boolean(serviceEntryPoint);

  const setting = (path: string[], label: string, prompt: string, fallback: string, parse: ProfileSetting["parse"], proposal?: string): ProfileSetting => {
    const value = path.reduce<unknown>((part, key) => values(part)[key], profile);
    return { path, label, prompt, fallback, parse, proposal, text: value_text(value) };
  };
  const text = (name: string, ...rest: [string, string, string, ProfileSetting["parse"], string?]) => setting(["configuration", name], ...rest);
  const of_entry = (name: string, ...rest: [string, string, string, ProfileSetting["parse"]]) => setting(["configuration", "serviceEntryPoint", name], ...rest);
  const choice = (name: string, label: string, prompt: string, choices: ProfileSetting["choices"] & object): ProfileSetting => {
    const current = choices.find(({ value }) => value === configuration[name]);
    return { path: ["configuration", name], label, prompt, choices, text: current?.value === undefined ? "" : current.label, fallback: choices[0].label, parse: () => undefined };
  };
  const required = (check: ProfileSetting["parse"], message: string) => (typed: string) => {
    const value = check(typed);
    if (value === undefined)
      throw new Error(message);
    return value;
  };

  const program_name = optional(typed => qualified_name(typed, "The program"));
  return [
    text("program", "Program", "LIBRARY/PROGRAM", "none", waits && entry.serviceProgram ? program_name : required(program_name, "Enter the program: LIBRARY/PROGRAM")),
    ...is_batch ? [
      text("command", "Command", "Command that starts the program in the batch job. Empty: call the program without parameters", default_command(program),
        optional(typed => typed), default_command(program)),
      text("jobQueue", "Job queue", "LIBRARY/JOBQUEUE. Empty: the one of the setting i-debugger.jobQueue", "the setting i-debugger.jobQueue", optional(typed => qualified_name(typed, "The job queue"))),
    ] : waits ? [
      of_entry("user", "User profile", "The first job of this user that calls the program is debugged. Empty: the user of the connection", "the user of the connection",
        optional(typed => object_name(typed, "The user profile"))),
      of_entry("serviceProgram", "Service program", "LIBRARY/SERVICEPROGRAM, to wait for a call of one of its procedures. Empty: wait for the program", "none",
        program ? optional(typed => qualified_name(typed, "The service program")) : required(optional(typed => qualified_name(typed, "The service program")), "Enter the service program, or set the program first")),
      of_entry("procedure", "Procedure", `The first job that calls this procedure is debugged${entry.serviceProgram ? "" : ". Empty: the main procedure"}`,
        entry.serviceProgram ? "missing: a service program needs one" : "the main procedure",
        entry.serviceProgram ? required(optional(typed => typed), "A service program needs the name of the procedure") : optional(typed => typed)),
      of_entry("condition", "Condition", "Only debug a job if it is met, for example ORDERID = 4711 AND STATUS <> 'X'. Empty: always", "none",
        optional(typed => { parse_condition(typed); return typed; })),
    ] : [
      { ...text("job", "Job", "NUMBER/USER/NAME of the active job. Empty: ask at every start", "ask at every start", typed => typed.trim() ? optional(job_name)(typed) : ASK_FOR_JOB),
        ...configuration.job === ASK_FOR_JOB && { text: "" } },
    ],
    text("additionalPrograms", "Additional programs", "More programs to debug in the same job, separated by commas: MYLIB/PGM1, MYLIB/PGM2", "none", list(name => qualified_name(name, "The program"))),
    text("servicePrograms", "Service programs to debug", "Separated by commas: MYLIB/SRV1, MYLIB/SRV2. Not needed for those the program is bound to", "none", list(name => qualified_name(name, "The service program"))),
    ...is_batch || waits ? [] : [choice("stopOnAttach", "Stop at once", "Does the job stop as soon as it is debugged, to see where it is?", [{ label: "No", value: undefined }, { label: "Yes", value: true }])],
    // Waiting for a call always stops there
    ...waits ? [] : [choice("stopOnEntry", "Stop at the first statement", "When does the program stop at its first statement?",
      [{ label: "Only if no breakpoint is set", value: undefined }, { label: "Always", value: true }, { label: "Never", value: false }])],
    choice("updateProductionFiles", "Change files in production libraries", "Is the program allowed to change files in production libraries?",
      [{ label: "As in the connection settings of Code for IBM i", value: undefined }, { label: "Yes", value: true }, { label: "No", value: false }]),
    ...is_batch ? [choice("multiThreaded", "Threads", "Is the job allowed to start threads?", [{ label: "No", value: undefined }, { label: "Yes", value: true }])] : [],
    text("debugView", "Debug view", "The view that is shown first: source, listing, or a part of its description, for example copy. Empty: source", "source", optional(typed => typed)),
    text("ccsid", "CCSID", "CCSID of the texts in the variables, for example 1141. Empty: that of the job", "that of the job", optional(typed => Number(ccsid_number(typed)))),
    setting(["watch"], "Watched variables", "Shown under Watched in the Variables view. Separated by commas: COUNT, ORDER.ID", "none", list(name => name)),
  ];
}

/** Returns a copy of the profile with another value. Undefined: the setting is removed */
export function change_setting(profile: Values, path: string[], value: unknown): Values {
  const [key, ...rest] = path;
  if (rest.length > 0) {
    const part = change_setting(values(profile[key]), rest, value);
    // Without details, it still is a service entry point
    const changed = { ...profile, [key]: key === "serviceEntryPoint" && Object.keys(part).length === 0 ? true : part };
    // The command calls the new program, too, with the same parameters. If it calls another one, it stays
    const { program, command } = values(profile[key]);
    const old_call = default_command(program);
    if (path.join(".") === "configuration.program" && value !== undefined && typeof command === "string" && command.trim().toUpperCase().startsWith(old_call.toUpperCase()))
      return change_setting(changed, ["configuration", "command"], default_command(value) + command.trim().slice(old_call.length));
    return changed;
  }
  const { [key]: _old, ...others } = profile;
  // The same order as before
  return value === undefined ? others : { ...profile, [key]: value };
}

/** The number of entries that can only be changed in the settings, for example breakpoints */
export function other_entries({ breakpoints, breakOnChange }: Values): string {
  const count = (value: unknown) => Array.isArray(value) ? value.length : 0;
  return `${count(breakpoints)} breakpoints, ${count(breakOnChange)} breaks on value change`;
}

