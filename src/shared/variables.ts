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
    name,
  };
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

/** How the debugger of a language wants the name. COBOL: NAME OF CUSTOMER OF ORDER */
export function debug_name(path: string, language: string): string {
  return language === "cbl" || language === "cblle" ? path.split(".").reverse().join(" OF ") : path;
}

/**
 * Labels for the values that the debugger returns for a structure or an array.
 * With is_element, they belong to one element of the array, so its index is left out:
 * LINES.ITEM(2) below LINES(2) becomes ITEM, and LINES.PART(2,3) becomes PART(3).
 * Labels are never equal: otherwise the wrong variable would be changed.
 */
export function field_labels(names: string[], array: string, is_element: boolean): string[] {
  const labels = names.map(name => field_label(name, array, is_element));
  return labels.map((label, index) => labels.indexOf(label) === labels.lastIndexOf(label) ? label : names[index]);
}

function field_label(name: string, array: string, is_element: boolean): string {
  const [first, ...groups] = name.split(" OF ");
  // COBOL: the index is at the end of ITEM OF LINES(2)
  const field = groups.length > 0 ? first + (/\([^()]*\)$/.exec(name)?.[0] ?? "") : first;
  const own = field.toUpperCase().startsWith(`${array}.`.toUpperCase()) ? field.slice(array.length + 1) : field;
  if (!is_element)
    return own;
  return own.replace(/\(([^()]*)\)$/, (_all, indexes: string) => {
    const others = indexes.split(",").slice(1).join(",");
    return others ? `(${others.trim()})` : "";
  });
}

/** Type of the elements of an array of pointers in C */
export const POINTER_TYPE = 10;
/** One character in C. An array of them, or a pointer to one, usually is a text */
export const C_CHARACTER = 1;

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
}

/** The next level of the values the debugger has returned for a data structure */
export function value_level(names: string[], structure: string, is_element: boolean, path: string[]): ValueNode[] {
  const labels = field_labels(names.map(value_path), value_path(structure), is_element);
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
    const node = nodes.get(label) ?? { label, path: [...path, label] };
    if (parts.length === path.length + 2 && parts[path.length + 1].startsWith("("))
      node.elements = (node.elements ?? 0) + 1;
    nodes.set(label, node);
  });
  return [...nodes.values()];
}

/** The values of a data structure in one line, for an entry that is not expanded */
export function preview(names: string[], values: string[], structure: string, is_element: boolean): string {
  const labels = field_labels(names.map(value_path), value_path(structure), is_element);
  const text = labels.map((label, index) => `${label} = ${values[index]}`).join(", ");
  return `{${text.length > 100 ? `${text.slice(0, 100)}…` : text}}`;
}

/**
 * A long value comes in several lines with the state MORE. The state of the result is empty,
 * CUT if only the start of the value is known, or NULL if it belongs to a pointer that is not set.
 * If a text has another CCSID, this and its size follow, see encoded_assignments.
 */
export function join_values(data: string[][]): string[][] {
  const values: string[][] = [];
  let is_open = false;
  for (const [name, text = "", state = "", ...encoding] of data) {
    if (is_open)
      values[values.length - 1][1] += text;
    else
      values.push([name, text, ""]);
    is_open = state === "MORE";
    if (!is_open)
      values[values.length - 1].splice(2, 1, state, ...encoding);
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

/** Bytes in one literal. In hexadecimal, that is half of what the host program accepts. */
const LITERAL_BYTES = 3500;
const UTF8 = 1208;

/**
 * Assign a text to a variable whose blanks are 0x20, for example with CCSID(*UTF8). The debugger
 * converts a literal, but fills the rest of the variable with 0x40, which is an @ there. And the
 * literal only has the characters of the job. So all bytes of the variable are assigned, and those
 * of other characters in hexadecimal.
 * Size: bytes of a variable with a fixed length, 0 = varying. That one gets its length first,
 * because a literal in hexadecimal would overwrite the length.
 */
export function encoded_assignments(name: string, value: string, ccsid: number, size: number): string[] {
  const is_utf8 = ccsid === UTF8;
  // Characters of other CCSIDs have one byte, and the debugger converts them
  const bytes: (number | string)[] = is_utf8 ? [...new TextEncoder().encode(value)] : [...value];
  if (size > 0 && bytes.length > size)
    throw new Error(`The value is too long, ${name} has ${size} bytes`);
  const is_ascii = bytes.every(byte => typeof byte === "string" || byte < 0x80);
  const literal = (part: (number | string)[]) => part.every(byte => typeof byte === "string" || byte < 0x80)
    ? `'${part.map(byte => typeof byte === "string" ? byte : String.fromCharCode(byte)).join("").replace(/'/g, "''")}'`
    : `X'${part.map(byte => Number(byte).toString(16).toUpperCase().padStart(2, "0")).join("")}'`;

  if (size === 0 && is_ascii)
    return [`${name} = ${literal(bytes)}`];
  const all = size > 0 ? [...bytes, ...Array<number | string>(size - bytes.length).fill(is_utf8 ? 0x20 : " ")] : bytes;
  const first = size === 0 ? [`${name} = '${"x".repeat(all.length)}'`] : [];
  if (size > 0 && all.length <= LITERAL_BYTES)
    return [`${name} = ${literal(all)}`];
  const parts: string[] = [];
  for (let from = 0; from < all.length; from += LITERAL_BYTES) {
    const part = all.slice(from, from + LITERAL_BYTES);
    parts.push(`%SUBSTR(${name} ${from + 1} ${part.length}) = ${literal(part)}`);
  }
  return [...first, ...parts];
}

/** NAME = 'ABC' : the variable and the literal. Undefined for everything else. */
export function text_assignment(expression: string): { name: string, literal: string } | undefined {
  const [, name, literal] = /^\s*([^'"=:]+?)\s*=\s*('(?:[^']|'')*')\s*$/s.exec(expression) ?? [];
  return name ? { name, literal } : undefined;
}
