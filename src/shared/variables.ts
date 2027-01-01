/**
 * The names of the variables of a procedure as a tree for the Variables view.
 * The host program only returns the lowest level: ORDER.ID, ORDER.CUSTOMER.NAME, ...
 */

export type VariableKind = "SCALAR" | "ARRAY" | "STRUCTS" | "POINTER";

export interface Variable {
  scope: "LOCAL" | "GLOBAL";
  kind: VariableKind;
  /** Type number of IBM i, 0 = unknown. For an array the one of its elements, for a pointer the one of its target */
  type: number;
  /** Bounds of an array, for example [1, 500] */
  dimensions: [number, number][];
  name: string;
}

/** One entry below a scope or a data structure */
export interface TreeNode {
  label: string;
  /** Name from the top: ORDER.CUSTOMER */
  path: string;
  /** Not set for a data structure */
  variable?: Variable;
}

export function parse_variable(fields: string[]): Variable {
  const [scope, kind, type, dimensions = "", name = ""] = fields;
  return {
    scope: scope === "LOCAL" ? "LOCAL" : "GLOBAL",
    kind: kind === "ARRAY" || kind === "STRUCTS" || kind === "POINTER" ? kind : "SCALAR",
    type: Number(type) || 0,
    dimensions: dimensions.split(",").filter(part => part).map(part => {
      const [low, high] = part.split(":").map(Number);
      return [low, high];
    }),
    // The fields of a data structure without a name are used without it, as in the program: .COUNT is COUNT
    name: name.replace(/^\./, ""),
  };
}

/** SQL_00012: the SQL precompiler of RPG has a data structure without a name for each statement */
export function is_precompiler_field(fields: string[]): boolean {
  return /^\.SQL_\d{5}$/.test(fields[4] ?? "");
}

/** The next level below a data structure, or the top level if the path is empty. Sorted by name. */
export function tree_level(variables: Variable[], path: string): TreeNode[] {
  const prefix = path ? `${path}.` : "";
  const nodes = new Map<string, TreeNode>();
  for (const variable of variables) {
    if (!variable.name.startsWith(prefix))
      continue;
    const rest = variable.name.slice(prefix.length);
    const dot = rest.indexOf(".");
    const label = dot < 0 ? rest : rest.slice(0, dot);
    if (dot < 0)
      nodes.set(label, { label, path: variable.name, variable });
    else if (!nodes.has(label))
      nodes.set(label, { label, path: prefix + label });
  }
  return [...nodes.values()].sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
}

/** Path of a data structure or a variable. The name can be without the data structures around it if it is unique. */
export function full_path(name: string, variables: Variable[]): string {
  const path = value_path(name.toUpperCase());
  const paths = new Set(variables.flatMap(variable => {
    const parts = variable.name.split(".");
    return parts.map((_part, index) => parts.slice(0, index + 1).join("."));
  }));
  const matches = paths.has(path) ? [] : [...paths].filter(other => other.endsWith(`.${path}`));
  return matches.length === 1 ? matches[0] : path;
}

function is_cobol_language(language: string): boolean {
  return language === "cbl" || language === "cblle";
}

/**
 * Names in a source, for the text under the mouse. Without them, VS Code would take CUST-NAME in COBOL for two names, and
 * CUST#, which can be another variable than CUST, for CUST. The indicators of RPG start with a star: *IN50, *INLR.
 */
export const HOVER_NAMES: { languages: string[], extensions: string[], name: RegExp }[] = [
  { languages: ["cobol"], extensions: ["cbl", "cblle", "sqlcbl", "sqlcblle"], name: /[A-Za-z0-9@#$§][\w@#$§-]*/g },
  { languages: ["cl"], extensions: ["cl", "clp", "clle"], name: /&[A-Za-z@#$§][\w@#$§]*/g },
  { languages: ["rpg", "rpgle", "sql"], extensions: ["rpg", "sqlrpg", "rpgle", "sqlrpgle", "rpgleinc", "sql"], name: /(?<![\w@#$§)])\*IN(?:\(\d\d?\)|[A-Z0-9]{2})?(?![\w@#$§])|[A-Za-z_@#$§][\w@#$§]*(?:\.[A-Za-z_@#$§][\w@#$§]*)*/gi },
];

/** Start and end of the name at a column: of DS.PART.CODE at PART, it is DS.PART */
export function hover_range(line: string, column: number, name: RegExp): [number, number] | undefined {
  for (const { 0: text, index } of line.matchAll(name)) {
    if (column < index || column > index + text.length)
      continue;
    // A field of an array element, LINES(2).CODE: CODE alone would be another variable
    if (line[index - 1] === ".")
      return undefined;
    const dot = text.indexOf(".", column - index);
    return [index, dot < 0 ? index + text.length : index + dot];
  }
  return undefined;
}

/** Is the text under the mouse the name of a variable, maybe with an index? CL: &CNT, COBOL: CUST-NAME */
export function is_hover_name(text: string, language: string): boolean {
  const name = is_cobol_language(language) ? /^[\w@#$§.%()-]+$/ : language === "clp" || language === "clle" ? /^&?[\w@#$§.%()]+$/ : /^(?:\*IN(?:\(\d\d?\)|[A-Z0-9]{2})?|[\w@#$§.%()]+)$/i;
  return name.test(text);
}

/** How the debugger of a language wants the name. COBOL: NAME OF CUSTOMER OF ORDER */
export function debug_name(path: string, language: string): string {
  return is_cobol_language(language) ? path.split(".").reverse().join(" OF ") : path;
}

/**
 * Labels for the values that the debugger returns for a structure or an array.
 * Indexes: if they belong to one element of the array, the number of its indexes. They are left out:
 * LINES.ITEM(2) below LINES(2) becomes ITEM, and LINES.PART(2,3) becomes PART(3).
 * Labels are never equal: otherwise the wrong variable would be changed.
 */
export function field_labels(names: string[], array: string, indexes: number): string[] {
  const labels = names.map(name => field_label(name, array, indexes));
  return labels.map((label, index) => labels.indexOf(label) === labels.lastIndexOf(label) ? label : names[index]);
}

function field_label(name: string, array: string, indexes: number): string {
  const [first, ...groups] = name.split(" OF ");
  // COBOL: the index is at the end of ITEM OF LINES(2)
  const field = groups.length > 0 ? first + (/\([^()]*\)$/.exec(name)?.[0] ?? "") : first;
  const own = field.toUpperCase().startsWith(`${array}.`.toUpperCase()) ? field.slice(array.length + 1) : field;
  if (indexes === 0)
    return own;
  return own.replace(/\(([^()]*)\)$/, (_all, list: string) => {
    const others = list.split(",").slice(indexes).join(",");
    return others ? `(${others.trim()})` : "";
  });
}

/** Type of the elements of an array of pointers in C */
export const POINTER_TYPE = 10;
/** One character in C. An array of them, or a pointer to one, usually is a text */
export const C_CHARACTER = 1;
/** decimal(9,2) */
export const C_PACKED = 17;
/** All numbers of C: unsigned int, int, double and decimal. Not a character, its value is shown as a letter */
export const C_NUMBERS = [5, 7, 9, C_PACKED];

/** Element of an array: TAB(1,2), in C grid[1][2] */
export function element_name(array: string, indexes: number[], is_c: boolean): string {
  return is_c ? array + indexes.map(index => `[${index}]`).join("") : `${array}(${indexes.join(",")})`;
}

/** The debugger returns the fields of  *item  as  (*item).id  and those of  order  as  order.id */
export function structure_path(expression: string, names: string[]): string {
  return names.every(name => name.startsWith(`(${expression}).`)) ? `(${expression})` : expression;
}

/**
 * Name of the variable an expression belongs to, for example ORDER for ORDER.ID(3).
 * Undefined for the target of a pointer in C: that doesn't end with the procedure.
 */
export function base_name(expression: string, language: string): string | undefined {
  if (language === "c" || language === "cpp")
    return /\*|->/.test(expression) ? undefined : /[A-Za-z_]\w*/.exec(expression)?.[0];
  return (expression.split(/\s+OF\s+/i).pop() ?? "").trim().split(/[.(]/)[0].toUpperCase();
}

/**
 * Path of a value that the debugger returns for a data structure, and its index. The names have several forms:
 * OUTER.LIST.CODE(2), FIELD OF GROUP OF REC(2), and for a structure in another one OUTER.DEEP OF INNER(2).
 */
export function value_path(name: string): string {
  const [, text, index] = /^(.*?)(\([^()]*\))?$/s.exec(name) ?? ["", name, ""];
  const [first, ...groups] = text.split(/\s+OF\s+/);
  const dot = first.lastIndexOf(".");
  return [...dot < 0 ? [] : [first.slice(0, dot)], ...groups.reverse(), first.slice(dot + 1)].join(".") + (index ?? "");
}

/** An entry below a data structure: a value, or a group of values */
export interface ValueNode {
  label: string;
  /** Labels from the data structure down to this entry */
  path: string[];
  /** Index of the value, undefined = a group */
  index?: number;
  /** Number of elements if this is an array */
  elements?: number;
  /** A group whose values all have an index: the highest one. It can be an array of data structures, or a data structure of arrays */
  last?: number;
}

/**
 * The array that an expression belongs to, and the number of its indexes: ITEMS.SUB and 2 for ITEMS(2).SUB(1), in COBOL
 * SUB OF ITEMS(2,1). No indexes: it is no single element.
 */
export function element_of(expression: string): { array: string, indexes: number } {
  const lists = [...expression.matchAll(/\(([^()]*)\)/g)].map(([, list]) => list);
  return lists.some(list => list.includes("..")) ? { array: expression, indexes: 0 }
    : { array: expression.replace(/\([^()]*\)/g, ""), indexes: lists.reduce((count, list) => count + list.split(",").length, 0) };
}

/** A data structure inside of an array element, maybe with an index of its own: ITEMS(2).SUB(1), in COBOL SUB OF ITEMS(2,1) */
export function nested_expression(element: string, path: string[], language: string, index?: number): string {
  if (!is_cobol_language(language))
    return `${element}.${path.join(".")}${index === undefined ? "" : `(${index})`}`;
  const [, name = element, indexes = ""] = /^(.*?)\s*\(([^()]*)\)$/s.exec(element) ?? [];
  return `${[...path].reverse().join(" OF ")} OF ${name}(${[...indexes ? [indexes] : [], ...index === undefined ? [] : [index]].join(",")})`;
}

/** The next level of the values the debugger has returned for a data structure */
export function value_level(names: string[], structure: string, indexes: number, path: string[]): ValueNode[] {
  const labels = field_labels(names.map(value_path), value_path(structure), indexes);
  // The elements of an array become a group, too, unless there is nothing else
  const arrays = new Map<string, number>();
  const base = (label: string) => /^(.+)\([^()]*\)$/.exec(label)?.[1];
  for (const label of labels)
    arrays.set(base(label) ?? "", (arrays.get(base(label) ?? "") ?? 0) + 1);
  const split = labels.map(label => {
    const array = base(label);
    return array && arrays.size > 1 && (arrays.get(array) ?? 0) > 1 ? [...array.split("."), label.slice(array.length)] : label.split(".");
  });

  const nodes = new Map<string, ValueNode>();
  split.forEach((parts, index) => {
    if (parts.length <= path.length || path.some((part, level) => parts[level] !== part))
      return;
    const label = parts[path.length];
    if (parts.length === path.length + 1) {
      nodes.set(label, { label, path: parts, index });
      return;
    }
    const own_index = Number(/\((\d+)[^()]*\)$/.exec(labels[index])?.[1] ?? NaN);
    const node = nodes.get(label) ?? { label, path: [...path, label], last: 0 };
    node.last = node.last === undefined || Number.isNaN(own_index) ? undefined : Math.max(node.last, own_index);
    if (parts.length === path.length + 2 && parts[path.length + 1].startsWith("("))
      node.elements = (node.elements ?? 0) + 1;
    nodes.set(label, node);
  });
  return [...nodes.values()];
}

/** The values of a data structure in one line, for an entry that is not expanded */
export function preview(names: string[], values: string[], structure: string, indexes: number): string {
  const labels = field_labels(names.map(value_path), value_path(structure), indexes);
  const text = labels.map((label, index) => `${label} = ${values[index]}`).join(", ");
  return `{${text.length > 100 ? `${text.slice(0, 100)}…` : text}}`;
}

/**
 * A long value comes in several lines with the state MORE. The state of the result is empty,
 * CUT if only the start of the value is known, or NULL if it belongs to a pointer that is not set.
 */
export function join_values(data: string[][]): string[][] {
  const values: string[][] = [];
  let is_open = false;
  for (const [name, text = "", state = ""] of data) {
    if (is_open)
      values[values.length - 1][1] += text;
    else
      values.push([name, text, ""]);
    is_open = state === "MORE";
    if (!is_open)
      values[values.length - 1][2] = state;
  }
  return values;
}

/** Is a part of the value missing? Then it must not be assigned to the variable. */
export function is_partial([, , state = ""]: string[]): boolean {
  return state !== "" && state !== "NULL";
}

/** The value is behind a pointer that is not set, or it is NULL in SQL */
export function is_null([, , state]: string[]): boolean {
  return state === "NULL";
}

/** A pointer that is not set */
export function is_null_pointer(value: string): boolean {
  return /^S[PY]P:\*NULL$/.test(value);
}

export function shown_value(entry: string[]): string {
  if (is_null(entry) || is_null_pointer(entry[1] ?? ""))
    return "NULL";
  return `${entry[1] ?? ""}${is_partial(entry) ? " … (cut off)" : ""}`;
}

/** Only the start of a value is known */
export class PartialValueError extends Error { }

/** The value of an operand of a condition */
export function whole_value(operand: string, data: string[][]): string {
  if (data.length !== 1)
    throw new Error(`${operand} has more than one value and can't be used in the condition`);
  if (is_partial(data[0]))
    throw new PartialValueError(`${operand} is too long to be used in the condition`);
  if (is_null(data[0]))
    throw new Error(`${operand} has no value, because its pointer is not set`);
  return data[0][1] ?? "";
}

/** Parts of an expression that fit into a line of the protocol: up to 2000 bytes each, never inside of a character */
export function expression_parts(expression: string): string[] {
  return expression.match(/[\s\S]{1,500}/gu) ?? [""];
}

const CHARACTER_TYPES = [1, 11, 25];

export function is_character(type: number): boolean {
  return CHARACTER_TYPES.includes(type);
}

export function quote(value: string): string {
  return /^'.*'$/s.test(value) ? value : `'${value.replace(/'/g, "''")}'`;
}

/** The text of a literal like 'it''s', or the value itself if it has no quotes */
export function unquote(value: string): string {
  return /^'.*'$/s.test(value) ? value.slice(1, -1).replace(/''/g, "'") : value;
}

/** What the host program knows about a text (SIZE) */
export interface TextStorage {
  is_varying: boolean;
  /** All bytes, with those of the current length if it is varying */
  bytes: number;
  /** 0 = that of the job */
  ccsid: number;
}

const UTF8 = 1208;
const UCS2 = 1200;
/** Bytes without a CCSID. The debugger can't assign a literal in quotes to them (CPF7E10). */
export const CCSID_HEX = 65535;

/** Is a blank 0x20 there? Then the debugger fills up a literal with the wrong blanks: 0x40 is an @. */
export function has_own_blank(ccsid: number): boolean {
  return ccsid !== 0 && ccsid !== UCS2;
}

/** Characters that fit into a text, at most: the bytes of a length can be 2 or 4 */
export function text_capacity({ is_varying, bytes, ccsid }: TextStorage, length_bytes = 2): number {
  return Math.floor((bytes - (is_varying ? length_bytes : 0)) / (ccsid === UCS2 ? 2 : 1));
}

/**
 * The characters as %SUBSTR counts them: bytes in UTF-8. A number is a code that must be assigned in
 * hexadecimal, because a literal only has the characters of the job.
 */
export function text_units(value: string, ccsid: number): (string | number)[] {
  if (ccsid === UTF8)
    return Array.from(new TextEncoder().encode(value), byte => byte < 0x80 ? String.fromCharCode(byte) : byte);
  if (ccsid === UCS2)
    return value.split("").map(character => character < "\x80" ? character : character.charCodeAt(0));
  return [...value];
}

/** Characters in one literal, so that the expression is not longer than the debugger accepts */
const LITERAL_UNITS = 3500;
/** The debugger only converts 2048 characters to another CCSID. The rest becomes the wrong blanks. */
const LITERAL_UNITS_CONVERTED = 2000;
/** Characters of the assignments that are sent without waiting for the answers */
const GROUP_LENGTH = 60000;
/** Bytes in one literal in hexadecimal. A longer one damages the debugger: every other one with 100 bytes fails. */
const HEXADECIMAL_BYTES = 32;

/** The literal for a whole text. Undefined if it is empty, too long, or not only has characters of the job. */
export function single_literal(units: (string | number)[], ccsid: number): string | undefined {
  return units.length > 0 && units.length <= (has_own_blank(ccsid) ? LITERAL_UNITS_CONVERTED : LITERAL_UNITS) && units.every(unit => typeof unit === "string") ? literal(units, 0) : undefined;
}

function literal(units: (string | number)[], ccsid: number, only_hexadecimal = false): string {
  if (!only_hexadecimal && units.every(unit => typeof unit === "string"))
    return `'${units.join("").replace(/'/g, "''")}'`;
  return `X'${units.map(unit => hexadecimal(typeof unit === "string" ? unit.charCodeAt(0) : unit, ccsid === UCS2 ? 2 : 1)).join("")}'`;
}

export function hexadecimal(value: number, bytes: number): string {
  return value.toString(16).toUpperCase().padStart(bytes * 2, "0");
}

/**
 * Assignments for the characters of a variable, starting at a position: %SUBSTR(NAME 1 3500) = '...'
 * In a UCS-2 variable with a varying length, the debugger would write the length of a literal in quotes, too.
 */
export function part_assignments(name: string, units: (string | number)[], { ccsid, is_varying }: Omit<TextStorage, "bytes">, position = 1): string[] {
  const only_hexadecimal = is_varying && ccsid === UCS2;
  const max = has_own_blank(ccsid) ? LITERAL_UNITS_CONVERTED : LITERAL_UNITS;
  const max_hexadecimal = ccsid === UCS2 ? HEXADECIMAL_BYTES / 2 : HEXADECIMAL_BYTES;
  const result: string[] = [];
  for (let start = 0; start < units.length;) {
    let end = start;
    while (!only_hexadecimal && end < units.length && end - start < max && typeof units[end] === "string")
      end++;
    // A short text before other characters goes with them
    if (end < units.length && end - start < max_hexadecimal)
      end = Math.min(start + max_hexadecimal, units.length);
    const part = units.slice(start, end);
    result.push(`%SUBSTR(${name} ${position + start} ${part.length}) = ${literal(part, ccsid, only_hexadecimal)}`);
    start = end;
  }
  return result;
}

/** Bytes of the storage of a varying text that are needed for length_bytes */
export const LENGTH_STORAGE = 6;

/**
 * The debugger doesn't tell if the current length of a varying text has 2 or 4 bytes. So its first character is
 * changed for a moment: this is another one, in hexadecimal. Storage: the first bytes of the variable
 */
export function other_character(storage: string, ccsid: number): string {
  const other = hexadecimal(255 - parseInt(storage.slice(4, 6), 16), 1);
  return ccsid === UCS2 ? other + storage.slice(6, 8) : other;
}

/** From the storage before and after the first character was changed */
export function length_bytes(before: string, after: string): 2 | 4 {
  return before.slice(4, 6) === after.slice(4, 6) ? 4 : 2;
}

/** Groups of assignments that are sent at once: many short ones, but not too much text */
export function assignment_groups(assignments: string[]): string[][] {
  const groups: string[][] = [];
  let length = Infinity;
  for (const assignment of assignments) {
    if (length + assignment.length > GROUP_LENGTH) {
      groups.push([]);
      length = 0;
    }
    groups[groups.length - 1].push(assignment);
    length += assignment.length;
  }
  return groups;
}

/** %SUBSTR(NAME 1 5) : a part of a variable */
export function text_part(name: string): { name: string, position: number, length: number } | undefined {
  const [, variable, position, length] = /^\s*%SUBSTR\(\s*(.+?)[\s:]+(\d+)[\s:]+(\d+)\s*\)\s*$/i.exec(name) ?? [];
  return variable ? { name: variable, position: Number(position), length: Number(length) } : undefined;
}

/** NAME = 'ABC' : the variable and the literal. Undefined for everything else. */
export function text_assignment(expression: string): { name: string, literal: string } | undefined {
  const [, name, literal] = /^\s*([^'"=:]+?)\s*=\s*('(?:[^']|'')*')\s*$/s.exec(expression) ?? [];
  return name ? { name, literal } : undefined;
}

/** Escape sequences of C: the bytes of EBCDIC, as the debugger has them for a character like '\\n' */
const C_ESCAPES: Record<string, number> = { a: 0x2F, b: 0x16, f: 0x0C, n: 0x15, r: 0x0D, t: 0x05, v: 0x0B };

/** NAME = "ABC" in C: the array and its new content, texts and the numbers of single bytes */
export function c_text_assignment(expression: string): { name: string, parts: (string | number)[] } | undefined {
  const [, name, text = ""] = /^\s*([\w.()[\]*>-]+?)\s*(?<![-*>])=\s*"((?:[^"\\]|\\.)*)"\s*$/s.exec(expression) ?? [];
  if (!name)
    return undefined;
  const parts: (string | number)[] = [];
  for (const [part, octal, hex, other] of text.matchAll(/\\(?:([0-7]{1,3})|x([0-9a-f]+)|(.))|[^\\]+/gis)) {
    const byte = octal ? parseInt(octal, 8) : hex ? parseInt(hex, 16) : C_ESCAPES[other];
    if (byte > 255 || other && byte === undefined && !`"'?\\`.includes(other))
      throw new Error(`${part} is not a valid character in C`);
    const added = byte ?? other ?? part;
    if (typeof added === "string" && typeof parts.at(-1) === "string")
      parts.push(String(parts.pop()) + added);
    else
      parts.push(added);
  }
  return { name, parts };
}

/** A pointer that is set, as the debugger shows it. The text behind it, if it is one: up to the first other character */
export function is_address(value: string): boolean {
  return /^S[PY]P:[0-9A-F]{8,}$/.test(value);
}

export function readable_start(text: string): string {
  // eslint-disable-next-line no-control-regex
  return (/^[^\x00-\x1f\x7f-\x9f\ufffd]*/.exec(text)?.[0] ?? "").trimEnd();
}

/** A CLOB in RPG has the fields NAME_LEN and NAME_DATA. Name of the first one if this is the second one */
export function length_field(name: string): string | undefined {
  return /_DATA(?=$|[\s(])/i.test(name) ? name.replace(/_DATA(?=$|[\s(])/i, "_LEN") : undefined;
}

export interface Completion {
  label: string;
  type: "variable" | "field";
}

/** Names that can follow the text before the cursor in the Debug Console, and how many characters of it they replace */
export function completions(text: string, names: string[], language: string): { items: Completion[], length: number } {
  const is_cobol = is_cobol_language(language);
  const word = (is_cobol ? /[\p{L}\p{N}_@#$§-]*$/u : /[\p{L}\p{N}_@#$§&*]*$/u).exec(text)?.[0] ?? "";
  const before = text.slice(0, text.length - word.length);
  const path = /([\p{L}\p{N}_@#$§.]+)\.$/u.exec(before)?.[1];
  const same = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();
  const labels = new Set<string>();
  for (const name of names) {
    const parts = name.split(".");
    if (is_cobol)       // ITEM OF ORDER
      parts.forEach(part => labels.add(part));
    else if (path === undefined)
      labels.add(parts[0]);
    else if (parts.length > path.split(".").length && same(parts.slice(0, path.split(".").length).join("."), path))
      labels.add(parts[path.split(".").length]);
  }
  const items = [...labels].filter(label => same(label.slice(0, word.length), word)).sort()
    .map((label): Completion => ({ label, type: path === undefined ? "variable" : "field" }));
  return { items, length: word.length };
}

/** Text of a log point: what is in braces is replaced by its value */
export async function log_text(message: string, value: (expression: string) => Promise<string>): Promise<string> {
  const parts = message.split(/\{([^{}]*)\}/);
  return (await Promise.all(parts.map((part, index) => index % 2 === 1 && part.trim() ? value(part.trim()) : part))).join("");
}
