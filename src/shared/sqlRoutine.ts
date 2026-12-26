/**
 * Variables of SQL procedures, functions and triggers.
 *
 * IBM i makes a C program from the SQL source. Every block (BEGIN, FOR, the parameters) becomes a
 * structure, for example SQLP_L2, with a pointer SQLP_L2_x. A variable is a member of it, and the
 * next member is its indicator: a negative number means NULL.
 *
 *   SQLP_L2.V_COUNT       number
 *   SQLP_L2.SQLP_I5       its indicator
 *   SQLP_L2.V_NAME.LEN    text with a varying length
 *   SQLP_L2.V_NAME.DAT
 */

import { C_CHARACTER, Variable } from "./variables";

export interface SqlVariable {
  /** As in the SQL source. With its block if several blocks have a variable with this name. */
  label: string;
  name: string;
  block: string;
  /** For the debugger: SQLP_L2.V_COUNT */
  path: string;
  /** Other: whatever is no single value */
  kind: "number" | "char" | "varchar" | "other";
  /** Characters of a char */
  size: number;
  indicator?: string;
  type: number;
}

const INDICATOR = /^SQLP_I\d+$/;
/** Members the compiler adds to the block of a FOR loop */
const COMPILER_MEMBER = /^(AT_END|SQLCursorOpen_\d+)$/;
/** If the source declares SQLSTATE or SQLCODE, the variable gets another name */
const RENAMED = /^SQLP_(SQLSTATE|SQLCODE)$/;

/** The variables of the SQL source. Undefined if this is no SQL routine. */
export function sql_variables(variables: Variable[]): SqlVariable[] | undefined {
  const names = new Set(variables.map(({ name }) => name));
  if (![...names].some(name => /^SQLP_|\.SQLP_/.test(name)))
    return undefined;

  /** Block and member, with everything below it. In the order of the declarations. */
  const members = new Map<string, { block: string, name: string, parts: Variable[] }>();
  for (const variable of variables) {
    const [block, name] = variable.name.split(".");
    if (!name || block === "SQL_RETURN" || !names.has(`${block}_x`))
      continue;
    const path = `${block}.${name}`;
    const member = members.get(path) ?? { block, name, parts: [] };
    member.parts.push(variable);
    members.set(path, member);
  }
  if (members.size === 0)
    return undefined;

  const list = [...members.entries()];
  const result = list.flatMap(([path, { block, name, parts }], index): SqlVariable[] => {
    const next = list[index + 1];
    const indicator = next && next[1].block === block && INDICATOR.test(next[1].name) ? next[0] : undefined;
    if (INDICATOR.test(name) || !indicator && COMPILER_MEMBER.test(name))
      return [];
    const shown = !indicator && RENAMED.exec(name)?.[1] || name;
    return [{ label: shown, name: shown, block, path, indicator, type: parts[0].type, ...member_kind(path, parts) }];
  });
  for (const code of ["SQLCODE", "SQLSTATE"]) {
    const variable = variables.find(({ name }) => name === code);
    if (variable && !result.some(({ name }) => name === code))
      result.push({ label: code, name: code, block: "", path: code, type: variable.type, ...member_kind(code, [variable]) });
  }
  return result.map(variable => result.some(other => other !== variable && other.name === variable.name)
    ? { ...variable, label: `${variable.block}.${variable.name}` } : variable);
}

function member_kind(path: string, parts: Variable[]): { kind: SqlVariable["kind"], size: number } {
  const text = (variable: Variable | undefined) => variable?.kind === "ARRAY" && variable.type === C_CHARACTER && variable.dimensions.length === 1;
  const size = (variable: Variable) => variable.dimensions[0][1] + 1;
  if (parts.length === 1 && parts[0].name === path && parts[0].kind === "SCALAR")
    return { kind: "number", size: 0 };
  if (parts.length === 1 && parts[0].name === path && text(parts[0]))
    return { kind: "char", size: size(parts[0]) };
  const data = parts.find(({ name }) => name === `${path}.DAT`);
  if (parts.length === 2 && data && text(data) && parts.some(({ name }) => name === `${path}.LEN`))
    return { kind: "varchar", size: size(data) };
  return { kind: "other", size: 0 };
}

/** Variables of the compiler. They are only interesting for someone who knows the generated C program. */
export function internal_variables(variables: Variable[], sql: SqlVariable[]): Variable[] {
  return variables.filter(({ name }) => !sql.some(({ path }) => name === path || name.startsWith(`${path}.`)));
}

/** A variable by its name, as SQL finds it: upper and lower case are the same, but not in "quotes" */
export function find_sql_variable(name: string, variables: SqlVariable[]): SqlVariable | undefined {
  const matches = (wanted: string) => {
    return variables.filter(variable => wanted.includes(".") ? `${variable.block}.${variable.name}` === wanted || variable.path === wanted
      : variable.name === wanted);
  };
  const quoted = /^"([^"]+)"$/.exec(name)?.[1];
  const exact = matches(quoted ?? name);
  const found = exact.length > 0 || quoted ? exact : matches(name.toUpperCase());
  if (found.length > 1)
    throw new Error(`Several blocks have a variable ${found[0].name}. Use ${found.map(({ label }) => label).join(" or ")}`);
  return found[0];
}

/** Text in quotes, numbers, %functions, formats like :x, and names with or without a block */
const TOKENS = /'(?:[^']|'')*'|"(?:[^"])*"|%\w+|:\s*\w+|\d[\w.]*|(?:->|\.)\s*[A-Za-z_]\w*|[A-Za-z_@#$]\w*(?:\.[A-Za-z_@#$]\w*)*/g;

/** Replace the names of an SQL source by those of the debugger. What is unknown stays as it is. */
export function resolve_sql_names(expression: string, variables: SqlVariable[], check?: (variable: SqlVariable) => void): string {
  return expression.replace(TOKENS, token => {
    if (!/^[A-Za-z_@#$]/.test(token))
      return token;
    const [block, member, ...rest] = token.split(".");
    const variable = find_sql_variable(rest.length > 0 ? `${block}.${member}` : token, variables);
    if (!variable)
      return token;
    if (rest.length === 0)
      check?.(variable);
    return [variable.path, ...rest].join(".");
  });
}

/**
 * The declarations in the listing of the generated C program. The debugger only lists variables
 * while the program is stopped, but the condition of a breakpoint is needed before.
 */
export function listing_variables(listing: string): Variable[] {
  const text = listing.replace(/\/\*[\s\S]*?\*\//g, " ");
  const structures = new Map<string, Variable[]>();
  for (const { index, 0: start } of text.matchAll(/\btypedef\s+(?:_Packed\s+)?struct\s*\{/g)) {
    const end = closing_brace(text, index + start.length);
    const name = /^\s*(\w+)_T\s*;/.exec(text.slice(end + 1, end + 300))?.[1];
    if (name)
      structures.set(name, declarations(text.slice(index + start.length, end)));
  }
  const result: Variable[] = [];
  for (const [structure, members] of structures)
    for (const [, block] of text.matchAll(new RegExp(String.raw`\b${structure}_T\s+(\w+)\s*;`, "g")))
      if (new RegExp(String.raw`\b${structure}_T\s*\*\s*${block}_x\s*;`).test(text))
        result.push(...members.map(member => ({ ...member, name: `${block}.${member.name}` })),
          { scope: "LOCAL", kind: "POINTER", type: 13, dimensions: [], name: `${block}_x` });
  return result;
}

function closing_brace(text: string, from: number): number {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "{")
      depth++;
    else if (text[i] === "}" && --depth === 0)
      return i;
  }
  return text.length;
}

/** Members of a structure in C. The type is only known for characters. */
function declarations(text: string): Variable[] {
  const result: Variable[] = [];
  let rest = text;
  for (;;) {
    const structure = /^\s*(?:_Packed\s+)?struct\s*\{/.exec(rest);
    if (structure) {
      const end = closing_brace(rest, structure[0].length);
      const name = /^\s*(\w+)[^;]*;/.exec(rest.slice(end + 1));
      if (!name)
        return result;
      result.push(...declarations(rest.slice(structure[0].length, end)).map(member => ({ ...member, name: `${name[1]}.${member.name}` })));
      rest = rest.slice(end + 1 + name[0].length);
      continue;
    }
    const member = /^\s*([^;{}]*?)\s*([A-Za-z_@#$]\w*)\s*((?:\[\s*\d+\s*\])*)\s*(?::\s*\d+\s*)?;/.exec(rest);
    if (!member)
      return result;
    const dimensions = [...member[3].matchAll(/\d+/g)].map(([size]): [number, number] => [0, Number(size) - 1]);
    result.push({ scope: "LOCAL", kind: dimensions.length > 0 ? "ARRAY" : "SCALAR", type: /\bchar$/.test(member[1]) ? C_CHARACTER : 0, dimensions, name: member[2] });
    rest = rest.slice(member[0].length);
  }
}
