import { Variable } from "./variables";

/**
 * Names of the variables in the source of an OPM program: RPG III, CL and COBOL. No API of IBM i lists them.
 *
 * It only finds candidates: the debugger is asked for each of them, so a wrong name does no harm.
 */
export function opm_names(source: string, language: string): string[] {
  // Not toUpperCase for all of it: ß would become two characters, and in RPG the columns count
  const lines = source.replace(/[a-z]+/g, letters => letters.toUpperCase()).split("\n");
  const names = language === "clp" ? cl_names(lines.join("\n"))
    : language === "rpg" ? rpg_names(lines)
    : lines.filter(line => !/^.{6}[*/]/.test(line)).join("\n").replace(QUOTED, " ").match(/[A-Z0-9][A-Z0-9-]{0,29}/g) ?? [];
  return [...new Set(names)].filter(name => !/^\d+$/.test(name));
}

/**
 * The names of the fields in the files of an OPM program, as the program can have them. In CL, they start with &, and a
 * file with OPNID has this name before them.
 */
export function file_names(fields: string[], source: string, language: string): string[] {
  // The compiler of COBOL adds -DDS to a field with the name of a reserved word
  if (language === "cbl")
    return fields.flatMap(field => [field, `${field}-DDS`]);
  if (language !== "clp")
    return fields;
  const files = [...cl_code(source.toUpperCase()).matchAll(/\bOPNID\s*\(\s*([A-Z#$@§][A-Z0-9#$@§_]*)/g)].map(([, name]) => name);
  return fields.flatMap(field => [`&${field}`, ...files.map(file => `&${file}_${field}`)]);
}

/** A member of a source file that is copied into an OPM program. Library: empty = library list */
export interface CopyMember {
  library: string;
  file: string;
  member: string;
}

const NAME = "[A-Z#$@§][A-Z0-9#$@§_]{0,9}";
const RPG_COPY = new RegExp(String.raw`^.{6}/COPY\s+(?:(?:(${NAME})/)?(${NAME}),)?(${NAME})(?=\s|$)`);
const COBOL_COPY = new RegExp(String.raw`(?<![\w-])COPY\s+["']?(${NAME})["']?(?:\s+(?:OF|IN)\s+["']?(?:(${NAME})-)?(${NAME})["']?)?(?=[\s.])`, "g");

/** The /COPY members of RPG III and those of COPY in COBOL. The view of the source doesn't have their lines */
export function copy_members(source: string, language: string): CopyMember[] {
  const lines = source.toUpperCase().split("\n").filter(line => !/^.{6}\*/.test(line));
  if (language === "rpg")
    return lines.flatMap(line => {
      const [, library = "", file = "QRPGSRC", member] = RPG_COPY.exec(line) ?? [];
      return member ? [{ library, file, member }] : [];
    });
  // Behind COPY can also be DDS-ALL-FORMATS and the like: that is a file, not a source
  return language !== "cbl" ? [] : [...lines.join("\n").matchAll(COBOL_COPY)]
    .map(([, member, library = "", file = "QLBLSRC"]) => ({ library, file, member }));
}

/** Texts, in which a quote is doubled. They end in their line */
const QUOTED = /'(?:[^'\n]|'')*'?/g;

function cl_names(source: string): string[] {
  return cl_code(source).match(/&[A-Z#$@§][A-Z0-9#$@§_]*/g) ?? [];
}

/** Without comments and texts */
function cl_code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, " ");
}

/** First and last column with names, for each kind of specification */
const RPG_COLUMNS: Record<string, [number, number][]> = {
  E: [[27, 32], [46, 51]],
  I: [[7, 12], [53, 58]],
  C: [[18, 27], [33, 42], [43, 48]],
  O: [[32, 37]],
  H: [], F: [], L: [],
};
const RPG_NAME = /(?<![A-Z0-9#$@§])[A-Z#$@§][A-Z0-9#$@§]{0,5}(?![A-Z0-9#$@§])/g;

function rpg_names(lines: string[]): string[] {
  const names = ["*IN", "*INLR"];
  // Behind this line are the values of arrays
  const end = lines.findIndex(line => /^\*\*(?: |$)/.test(line));
  for (const line of end < 0 ? lines : lines.slice(0, end)) {
    const columns = RPG_COLUMNS[line[5]];
    if (line[6] === "*" || line[6] === "/")
      continue;
    if (line[5] === "C" && line[6] === "+")
      names.push(...[...line.matchAll(/:\s*([A-Z#$@§][A-Z0-9#$@§]{0,5})/g)].map(([, name]) => name));       // SQL
    else if (columns)
      names.push(...columns.flatMap(([first, last]) => line.slice(first - 1, last).replace(QUOTED, " ").match(RPG_NAME) ?? []));
    else
      names.push(...line.replace(QUOTED, " ").match(RPG_NAME) ?? []);        // A listing: its cross-reference has the names
  }
  return names;
}

/**
 * The debugger returns the elements of an array: make one variable of them. Fields of groups in COBOL are left out.
 * Only CL has local variables: their storage is used for something else when the program has ended.
 */
export function opm_variables(names: string[], described: Variable[], language: string): Variable[] {
  const scope = language === "clp" ? "LOCAL" : "GLOBAL";
  const wanted = new Set(names);
  const variables = new Map<string, Variable>();
  for (const variable of described) {
    const [, name, index] = /^([^()]+?)(?:\(([\d, ]+)\))?$/.exec(variable.name) ?? [];
    if (!wanted.has(name))
      continue;
    const last = index ? index.split(",").map(Number) : [];
    const bounds = variables.get(name)?.dimensions ?? [];
    const dimensions = last.map((value, level): [number, number] => [1, Math.max(value, bounds[level]?.[1] ?? 1)]);
    variables.set(name, { ...variable, scope, name, kind: index ? "ARRAY" : variable.kind, dimensions });
  }
  return [...variables.values()];
}
