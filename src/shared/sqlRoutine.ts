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

import { Comparison, Condition, condition_operands, host_comparison, is_null_check, is_text, literal_value, null_operands } from "./condition";
import { C_CHARACTER, C_PACKED, Variable } from "./variables";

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
  /** Several blocks have a variable with this name, and the position in the source is in this block */
  is_nearest?: boolean;
}

const INDICATOR = /^SQLP_I\d+$/;
/** Members the compiler adds to the block of a FOR loop */
const COMPILER_MEMBER = /^(AT_END|SQLCursorOpen_\d+)$/;
/** If the source declares SQLSTATE or SQLCODE, the variable gets another name */
const RENAMED = /^SQLP_(SQLSTATE|SQLCODE)$/;
/** Bytes of a text that are read at once */
const MAX_HOST_TEXT = 65535;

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
    // SQLP_V_NUM: the buffer of the NUMERIC variable V_NUM
    const is_buffer = name.startsWith("SQLP_") && members.has(`${block}.${name.slice(5)}`);
    if (INDICATOR.test(name) || is_buffer || !indicator && COMPILER_MEMBER.test(name))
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

/**
 * The CCSIDs of variables that have an own one, by their path. Only the listing has them, in comments for the SQL
 * precompiler: EXEC SQL DECLARE :SQLP_L2.V_NAME VARIABLE CCSID 1208
 */
export function listing_ccsids(listing: string): Map<string, number> {
  return new Map([...listing.matchAll(/\bEXEC\s+SQL\s+DECLARE\s+:\s*([^\s*]+)\s+VARIABLE\s+CCSID\s+(\d+)/gi)].map(([, path, ccsid]) => [path, Number(ccsid)]));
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
  const nearest = found.find(variable => variable.is_nearest);
  if (found.length > 1 && !nearest)
    throw new Error(`Several blocks have a variable ${found[0].name}. Use ${found.map(({ label }) => label).join(" or ")}`);
  return nearest ?? found[0];
}

/** Blocks: those around a position in the source, the inner one first */
export function mark_nearest(variables: SqlVariable[], blocks: string[]): SqlVariable[] {
  return variables.map(variable => {
    const others = variables.filter(({ name }) => name === variable.name).map(({ block }) => block);
    return others.length > 1 && blocks.find(block => others.includes(block)) === variable.block ? { ...variable, is_nearest: true } : variable;
  });
}

/**
 * The condition for a breakpoint. In C, a variable that is NULL has any value, so its indicator is compared, too.
 * Undefined: IBM i can't compare this, for example a text. With a packed number, it ignores the decimals: 3.25 > 3 is not met.
 */
export function sql_condition(condition: Condition, variables: SqlVariable[]): string | undefined {
  if ("join" in condition) {
    const parts = condition.parts.map(part => sql_condition(part, variables));
    return parts.includes(undefined) ? undefined : `(${parts.join(condition.join === "OR" ? " || " : " && ")})`;
  }
  if (is_null_check(condition)) {
    // Without an indicator, it is never NULL. The extension knows that, too
    const indicator = find_sql_variable(condition.left, variables)?.indicator;
    return indicator && `(${indicator} ${condition.operator === "IS NULL" ? "<" : ">="} 0)`;
  }
  const used: SqlVariable[] = [];
  const [left, right] = [condition.left, condition.right].map(operand => resolve_sql_names(operand, variables, variable => used.push(variable)));
  if (is_text(left) || is_text(right) || used.some(({ kind, type }) => kind !== "number" || type === C_PACKED))
    return undefined;
  const operator = ({ "=": "==", "<>": "!=" } as Record<string, string>)[condition.operator] ?? condition.operator;
  const indicators = new Set(used.flatMap(({ indicator }) => indicator ? [`${indicator} >= 0`] : []));
  return `(${[...indicators, `${left} ${operator} ${right}`].join(" && ")})`;
}

/**
 * The same for the host program, see host_checks. Changed: the path of the variable that has just been changed. Its
 * indicator is set later, so nobody knows if it is NULL. CCSIDs: see listing_ccsids. The host program doesn't know them.
 */
export function sql_checks(comparison: Comparison, variables: SqlVariable[], changed: string, ccsids = new Map<string, number>()): string[] | undefined {
  const { left, operator, right } = comparison;
  const sides = (is_null_check(comparison) ? [left] : [left, right]).map(operand =>
    ({ operand, variable: literal_value(operand) === undefined ? find_sql_variable(operand, variables) : undefined }));
  if (sides.some(({ operand, variable }) => !variable && literal_value(operand) === undefined))
    return undefined;
  const indicators = sides.flatMap(({ variable }) => variable?.indicator && variable.path !== changed ? [variable.indicator] : []);
  if (is_null_check(comparison))
    return indicators.length > 0 ? [operator === "IS NULL" ? "LT" : "GE", indicators[0], "N", "0"] : undefined;

  const used = sides.flatMap(({ variable }) => variable ?? []);
  let compared: string[] | undefined;
  if (used.every(({ kind }) => kind === "number"))
    compared = is_text(left) || is_text(right) ? undefined : host_comparison({ left: sides[0].variable?.path ?? left, operator, right: sides[1].variable?.path ?? right });
  else if (used.length === 1 && !ccsids.has(used[0].path))
    compared = text_check(comparison, used[0], sides[0].variable !== undefined);
  return compared && [...indicators.map(indicator => ["GE", indicator, "N", "0"]), compared].reduce((all, check) => [...all, ...check, "AND"]);
}

/** A text with a literal, read in the same way as in the extension. Behind the current length, there is old data */
function text_check({ left, operator, right }: Comparison, { path, kind, size }: SqlVariable, is_left: boolean): string[] | undefined {
  if (kind === "other" || size > MAX_HOST_TEXT)
    return undefined;
  const text = kind === "char" ? `*${path}` : `*${path}.DAT`;
  const compared = host_comparison({ left: is_left ? text : left, operator, right: is_left ? right : text }, kind === "char" ? `:s ${size}` : ":s");
  return compared && kind === "varchar" ? ["SIZE", `${path}.LEN`, String(size), ...compared] : compared;
}

/** A wrong name in a condition that is only checked at the breakpoint would be noticed too late */
export function check_sql_names(condition: Condition, variables: SqlVariable[]): void {
  for (const operand of condition_operands(condition))
    if (/^("[^"]+"|[A-Za-z_@#$][\w@#$]*)$/.test(operand) && !find_sql_variable(operand, variables))
      throw new Error(`${operand} is no variable of this SQL routine`);
  for (const operand of null_operands(condition))
    if (!find_sql_variable(operand, variables))
      throw new Error(`IS NULL needs the name of a variable: ${operand}`);
}

interface SqlBlock {
  from: number;
  to: number;
  /** Label of a BEGIN, or name of a FOR loop. As in the source, or in upper case */
  name?: string;
  is_loop: boolean;
  declared: string[];
}

/** A long text or comment is cut off at the end of its line, without its end (seen on 7.5). A comment can contain others */
const SQL_TOKENS = /--[^\n]*|\/\*(?:\/\*[^\n]*?\*\/|[^\n])*?(?:\*\/|(?=\n)|$)|'(?:[^'\n]|'')*'?|"[^"]*"|[\p{L}_@#$][\p{L}\p{N}_@#$]*|\n|[^\s]/gu;
/** A statement can start after these */
const STATEMENT_START = new Set(["", ";", "THEN", "ELSE", "DO", "LOOP", "REPEAT", "BEGIN", "ATOMIC", ":"]);

/** The blocks of an SQL source that can have variables */
function source_blocks(source: string): SqlBlock[] {
  const blocks: SqlBlock[] = [];
  const open: (SqlBlock | undefined)[] = [];          // undefined = CASE
  let line = 1;
  const tokens: { text: string, line: number }[] = [];
  for (const [text] of source.matchAll(SQL_TOKENS)) {
    if (!/^(--|\/\*|\n)/.test(text))
      tokens.push({ text: /^['"]/.test(text) ? text : text.toUpperCase(), line });
    line += text.split("\n").length - 1;
  }
  const at = (index: number) => tokens[index]?.text ?? "";
  const name_of = (text: string) => /^"/.test(text) ? text.slice(1, -1) : /^[\p{L}_@#$]/u.test(text) ? text : undefined;
  tokens.forEach(({ text, line: from }, index) => {
    const label = at(index - 1) === ":" ? name_of(at(index - 2)) : undefined;
    if (text === "BEGIN" || text === "FOR" && STATEMENT_START.has(at(index - 1))) {
      const loop = text === "FOR" && at(index + 2) === "AS" ? name_of(at(index + 1)) : undefined;
      const block: SqlBlock = { from, to: Infinity, name: loop ?? label, is_loop: text === "FOR", declared: [] };
      blocks.push(block);
      open.push(block);
    } else if (text === "CASE" && at(index - 1) !== "END") {
      open.push(undefined);
    } else if (text === "END" && !["IF", "WHILE", "LOOP", "REPEAT"].includes(at(index + 1))) {
      const block = open.pop();
      if (block)
        block.to = from;
    } else if (text === "DECLARE" && !["CONTINUE", "EXIT", "UNDO", "GLOBAL"].includes(at(index + 1))) {
      // DECLARE A, B INTEGER;  but not  DECLARE C1 CURSOR FOR
      const names: string[] = [];
      let next = index + 1;
      for (; name_of(at(next)); next += 2) {
        names.push(name_of(at(next))!);
        if (at(next + 1) !== ",")
          break;
      }
      if (!["CURSOR", "CONDITION", "INSENSITIVE", "SENSITIVE", "ASENSITIVE", "SCROLL", "NO", "DYNAMIC"].includes(at(next + 1)))
        open[open.length - 1]?.declared.push(...names);
    }
  });
  return blocks;
}

/**
 * The structures of the blocks around a line of the source, the inner one first. A block without a label is
 * SQLP_L with a number: they have the order of the source. The number isn't known, so the names of its
 * variables have to match.
 */
export function blocks_at(source: string, line: number, variables: SqlVariable[]): string[] {
  const members = new Map<string, string[]>();
  for (const { block, name } of variables)
    members.set(block, [...members.get(block) ?? [], name]);
  const numbered = [...members.keys()].filter(name => /^SQLP_L\d+$/.test(name)).sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
  const found: { block: SqlBlock, structure: string }[] = [];
  for (const block of source_blocks(source)) {
    if (block.name !== undefined) {
      if (members.has(block.name))
        found.push({ block, structure: block.name });
      continue;
    }
    // The columns of a loop are not known here, but without variables there is no structure
    if (!block.is_loop && block.declared.length === 0)
      continue;
    const index = numbered.findIndex(name => block.declared.every(declared => members.get(name)?.includes(declared)));
    if (index >= 0)
      found.push({ block, structure: numbered.splice(0, index + 1)[index] });
  }
  return found.filter(({ block }) => block.from <= line && line <= block.to).reverse().map(({ structure }) => structure);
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

/** Members of a structure in C. The type is only known for characters and packed numbers. */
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
    const type = /\bchar$/.test(member[1]) ? C_CHARACTER : /^(_Decimal|decimal)\b/.test(member[1]) ? C_PACKED : 0;
    result.push({ scope: "LOCAL", kind: dimensions.length > 0 ? "ARRAY" : "SCALAR", type, dimensions, name: member[2] });
    rest = rest.slice(member[0].length);
  }
}
