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

const CHARACTER_TYPES = [1, 11, 25];

export function is_character(type: number): boolean {
  return CHARACTER_TYPES.includes(type);
}

export function quote(value: string): string {
  return /^'.*'$/s.test(value) ? value : `'${value.replace(/'/g, "''")}'`;
}
