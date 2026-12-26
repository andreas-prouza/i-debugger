/**
 * Condition of a service entry point, for example  COUNT = 5  or  NAME <> 'ABC'.
 *
 * IBM i can't check it: a job that comes to a service entry point with a condition waits forever.
 * So the extension reads both sides and compares them. It never sends the whole condition to the
 * host program, because the debugger of IBM i would read  COUNT = 5  as an assignment.
 */

export interface Condition {
  left: string;
  operator: string;
  right: string;
}

const OPERAND = String.raw`'(?:[^']|'')*'|[^'<>=]+?`;
const CONDITION = new RegExp(String.raw`^\s*(${OPERAND})\s*(<>|<=|>=|=|<|>)\s*(${OPERAND})\s*$`);

export function parse_condition(text: string): Condition {
  const match = CONDITION.exec(text);
  const [, left = "", operator = "", right = ""] = match ?? [];
  if (!match || !left.trim() || !right.trim() || [left, right].some(side => /^[^'].*\s(?:AND|OR)\s/i.test(side)))
    throw new Error(`The condition of a service entry point must be one comparison, for example COUNT = 5: ${text}`);
  return { left, operator, right };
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
  if (language !== "c" && language !== "cpp")
    return condition;
  // Text in quotes and operators like >= stay as they are
  return condition.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|<>|[-+*/%&|^=!<>]=|=/g,
    part => part === "=" ? "==" : part === "<>" ? "!=" : part);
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
