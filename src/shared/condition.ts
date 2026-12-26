/**
 * Condition of a service entry point or a watch, for example  COUNT = 5 AND (NAME = 'ABC' OR NAME = 'XYZ').
 *
 * IBM i can't check it: a job that comes to a service entry point with a condition waits forever.
 * So the extension reads both sides of each comparison and compares them. It never sends the whole
 * condition to the host program, because the debugger of IBM i would read  COUNT = 5  as an assignment.
 */

export interface Comparison {
  left: string;
  operator: string;
  right: string;
}

export type Condition = Comparison | { join: "AND" | "OR", parts: Condition[] };

const OPERAND = String.raw`'(?:[^']|'')*'|[^'<>=]+?`;
const COMPARISON = new RegExp(String.raw`^\s*(${OPERAND})\s*(<>|<=|>=|=|<|>)\s*(${OPERAND})\s*$`);

/** Text in quotes, or AND and OR between two comparisons */
const PARTS = /'(?:[^']|'')*'|(?<=^|[\s)'])(?:AND|OR)(?=[\s(]|$)|[()]/gi;

/** Parts between AND or OR, but not inside of parentheses or quotes */
function split(text: string, word: "AND" | "OR"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const match of text.matchAll(PARTS)) {
    if (match[0] === "(")
      depth++;
    else if (match[0] === ")")
      depth--;
    else if (depth === 0 && match[0].toUpperCase() === word) {
      parts.push(text.slice(start, match.index));
      start = match.index + word.length;
    }
  }
  if (depth !== 0)
    throw wrong_condition(text);
  return [...parts, text.slice(start)];
}

/** An operand like TAB(1), but not one side of  NOT (A = 1) */
function is_operand(text: string): boolean {
  let depth = 0;
  for (const [part] of text.matchAll(PARTS)) {
    depth += part === "(" ? 1 : part === ")" ? -1 : 0;
    if (depth < 0)
      return false;
  }
  return depth === 0 && text.trim() !== "";
}

function wrong_condition(text: string): Error {
  return new Error(`The condition needs comparisons like COUNT = 5, joined with AND or OR: ${text}`);
}

/** The text inside of parentheses that are around all of it. An index like TAB(1) is something else. */
function inside_parentheses(text: string): string | undefined {
  if (!text.startsWith("("))
    return undefined;
  let depth = 0;
  for (const match of text.matchAll(PARTS)) {
    if (match[0] === "(")
      depth++;
    else if (match[0] === ")" && --depth === 0)
      return match.index === text.length - 1 ? text.slice(1, -1) : undefined;
  }
  return undefined;
}

export function parse_condition(text: string): Condition {
  for (const join of ["OR", "AND"] as const) {
    const parts = split(text, join);
    if (parts.length > 1)
      return { join, parts: parts.map(parse_condition) };
  }
  const inner = inside_parentheses(text.trim());
  if (inner !== undefined)
    return parse_condition(inner);
  if (/^\s*\*?NOT(?=[\s(])/i.test(text))
    throw new Error(`NOT is not possible in this condition. Use another comparison, for example <> instead of =: ${text.trim()}`);
  const [, left = "", operator = "", right = ""] = COMPARISON.exec(text) ?? [];
  if (!is_operand(left) || !is_operand(right))
    throw wrong_condition(text);
  return { left, operator, right };
}

/** The value of a variable is only read if the result depends on it. Undefined: NULL, no comparison with it is true */
export async function check_condition(condition: Condition, value: (operand: string) => Promise<string | undefined>): Promise<boolean> {
  if ("join" in condition) {
    for (const part of condition.parts)
      if (await check_condition(part, value) === (condition.join === "OR"))
        return condition.join === "OR";
    return condition.join === "AND";
  }
  const { left, operator, right } = condition;
  const read = async (operand: string) => literal_value(operand) ?? await value(operand);
  const values = [await read(left), await read(right)];
  return values[0] !== undefined && values[1] !== undefined && compare(values[0], operator, values[1], is_text(left) || is_text(right));
}

/** Value of a literal: 'text', a number, *ON or *OFF. Undefined for the name of a variable. */
export function literal_value(operand: string): string | undefined {
  if (is_text(operand))
    return operand.slice(1, -1).replace(/''/g, "'");
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(operand))
    return operand;
  return { "*ON": "1", "*OFF": "0" }[operand.toUpperCase()];
}

/** 'text' in quotes: never compared as a number, because '01' and '1' are different */
export function is_text(operand: string): boolean {
  return operand.startsWith("'");
}

/**
 * The condition for a breakpoint. The debugger uses the operators of the language of the program.
 * In C, "=" would change the variable whenever the program comes to the breakpoint.
 */
export function debugger_condition(condition: string, language: string): string {
  if (!is_c(language))
    return condition;
  const operators: Record<string, string> = { "=": "==", "<>": "!=", "AND": "&&", "OR": "||" };
  // Text in quotes and operators like >= stay as they are
  return condition.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|<>|[-+*/%&|^=!<>]=|=|(?<=[\s)'])(?:AND|OR)(?=[\s(])/gi,
    part => operators[part.toUpperCase()] ?? part);
}

export function is_c(language: string): boolean {
  return language === "c" || language === "cpp";
}

/** Compares numbers as numbers (00005. = 5), everything else as text without trailing blanks */
export function compare(left: string, operator: string, right: string, as_text = false): boolean {
  const number = (value: string) => value.trim() === "" ? NaN : Number(value);
  const numeric = !as_text && !Number.isNaN(number(left)) && !Number.isNaN(number(right));
  const [a, b] = numeric ? [number(left), number(right)] : [left.trimEnd(), right.trimEnd()];
  switch (operator) {
    case "=": return a === b;
    case "<>": return a !== b;
    case "<": return a < b;
    case ">": return a > b;
    case "<=": return a <= b;
    case ">=": return a >= b;
    default: throw new Error(`Unknown operator ${operator}`);
  }
}
