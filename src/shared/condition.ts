/**
 * Condition of a service entry point or a watch, for example  COUNT = 5 AND NOT (NAME = 'ABC' OR NAME = 'XYZ').
 * And of a breakpoint if IBM i can't check it, for example for a text in SQL or with AND in OPM CL.
 *
 * IBM i can't check the first ones: a job that comes to a service entry point with a condition waits forever.
 * So the extension reads both sides of each comparison and compares them. It never sends the whole
 * condition to the host program, because the debugger of IBM i would read  COUNT = 5  as an assignment.
 */

export interface Comparison {
  left: string;
  operator: string;
  right: string;
}

/** IS_NULL and IS_NOT_NULL are operators without a right side */
export type Condition = Comparison | { join: "AND" | "OR", parts: Condition[] };

const OPERAND = String.raw`'(?:[^']|'')*'|(?:->|-(?!>)|[^'<>=!-])+?`;
const IS_NULL = "IS NULL";
const IS_NOT_NULL = "IS NOT NULL";
const NULL_CHECK = new RegExp(String.raw`^\s*(${OPERAND})\s+IS\s+(NOT\s+)?NULL\s*$`, "i");
const COMPARISON = new RegExp(String.raw`^\s*(${OPERAND})\s*(<>|!=|<=|>=|==|=|<|>)\s*(${OPERAND})\s*$`);

/** Text in quotes, or AND and OR between two comparisons. C has other operators for the same. */
const PARTS = /'(?:[^']|'')*'|(?<=^|[\s)'])(?:AND|OR)(?=[\s(]|$)|&&|\|\||[()]/gi;
const OPERATORS: Record<string, string> = { "&&": "AND", "||": "OR", "==": "=", "!=": "<>" };
const OPPOSITE: Record<string, string> = { "=": "<>", "<>": "=", "<": ">=", ">=": "<", ">": "<=", "<=": ">", [IS_NULL]: IS_NOT_NULL, [IS_NOT_NULL]: IS_NULL };

const CL_OPERATORS: Record<string, string> = { EQ: "=", NE: "<>", GT: ">", LT: "<", GE: ">=", LE: "<=", NG: "<=", NL: ">=", AND: "AND", OR: "OR" };

/** Operators as in the source of a CL program, which the debugger doesn't know: &CNT *GT 5. Variables of CL start with & */
function translate_cl(condition: string): string {
  return /&[A-Z#$@§]/i.test(condition.replace(/'(?:[^']|'')*'/g, "")) ? condition.replace(/'(?:[^']|'')*'|(?<=[\s)'])\*(EQ|NE|GT|LT|GE|LE|NG|NL|AND|OR)(?=[\s(&'])/gi,
    (part, name?: string) => name ? CL_OPERATORS[name.toUpperCase()] : part) : condition;
}

/** Texts in C and COBOL can be in double quotes */
function single_quotes(condition: string): string {
  return condition.replace(/'(?:[^']|'')*'|"((?:\\.|[^"\\])*)"/g,
    (part, text?: string) => text === undefined ? part : `'${text.replace(/\\(["'\\])/g, "$1").replace(/'/g, "''")}'`);
}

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
    else if (depth === 0 && (OPERATORS[match[0]] ?? match[0].toUpperCase()) === word) {
      parts.push(text.slice(start, match.index));
      start = match.index + match[0].length;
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

/** NOT, without a new kind of condition. A comparison with NULL is never true, and neither is its opposite, as in SQL. */
function opposite(condition: Condition): Condition {
  return "join" in condition ? { join: condition.join === "OR" ? "AND" : "OR", parts: condition.parts.map(opposite) }
    : { ...condition, operator: OPPOSITE[condition.operator] };
}

export function parse_condition(text: string): Condition {
  return parse(translate_cl(single_quotes(text)));
}

function parse(text: string): Condition {
  for (const join of ["OR", "AND"] as const) {
    const parts = split(text, join);
    if (parts.length > 1)
      return { join, parts: parts.map(parse) };
  }
  const inner = inside_parentheses(text.trim());
  if (inner !== undefined)
    return parse(inner);
  const [not] = /^\s*(?:\*?NOT(?=[\s(])|!(?=\s*\())/i.exec(text) ?? [];
  if (not)
    return opposite(parse(text.slice(not.length)));
  const [, operand = "", is_not] = NULL_CHECK.exec(text) ?? [];
  if (operand && is_operand(operand) && literal_value(operand) === undefined)
    return { left: operand, operator: is_not ? IS_NOT_NULL : IS_NULL, right: "" };
  const [, left = "", operator = "", right = ""] = COMPARISON.exec(text) ?? [];
  if (!is_operand(left) || !is_operand(right) || NULL_CHECK.test(right))
    throw wrong_condition(text);
  return { left, operator: OPERATORS[operator] ?? operator, right };
}

export function is_null_check({ operator }: Comparison): boolean {
  return operator === IS_NULL || operator === IS_NOT_NULL;
}

/** The names that a condition compares with NULL */
export function null_operands(condition: Condition): string[] {
  return "join" in condition ? condition.parts.flatMap(null_operands) : is_null_check(condition) ? [condition.left] : [];
}

/** Hit count of a breakpoint: 10 or = 10 (only the tenth time), >= 10, % 10 (every tenth time), ... */
export function parse_hit_condition(text: string): (hits: number) => boolean {
  const { operator, number } = hit_condition(text);
  return hits => operator === "%" ? hits % number === 0 : compare(String(hits), operator, String(number));
}

const HOST_OPERATORS: Record<string, string> = { "=": "EQ", "<>": "NE", "<": "LT", "<=": "LE", ">": "GT", ">=": "GE", "%": "MOD" };
const MAX_HOST_NUMBER = 1_000_000_000;

/** The same for the host program, for example GE 10. Undefined: it can't count so far */
export function host_hit_condition(text: string): string | undefined {
  const { operator, number } = hit_condition(text);
  return number <= MAX_HOST_NUMBER ? `${HOST_OPERATORS[operator]} ${number}` : undefined;
}

function hit_condition(text: string): { operator: string, number: number } {
  const [, operator, digits] = /^\s*(>=|<=|==|=|>|<|%)?\s*(\d+)\s*$/.exec(text) ?? [];
  const number = Number(digits);
  if (!digits || operator === "%" && number === 0)
    throw new Error(`The hit count needs a number, for example 10, >= 10 or % 10: ${text}`);
  return { operator: OPERATORS[operator] ?? operator ?? "=", number };
}

/** The other operator if both sides are exchanged */
const MIRRORED: Record<string, string> = { "=": "=", "<>": "<>", "<": ">", ">": "<", "<=": ">=", ">=": "<=" };

/** A comparison with a number, a text or another variable that the host program can check, for example EQ COUNT N 5. Format: of the variable */
export function host_comparison({ left, operator, right }: Comparison, format = ""): string[] | undefined {
  const [a, b] = [literal_value(left), literal_value(right)];
  if (!MIRRORED[operator] || a !== undefined && b !== undefined)
    return undefined;
  if (a !== undefined)
    return host_comparison({ left: right, operator: MIRRORED[operator], right: left }, format);
  // A format of the debugger like  NAME :X  changes the value
  if (left.includes(":") || b === undefined && right.includes(":"))
    return undefined;
  return [HOST_OPERATORS[operator], format ? `${left} ${format}` : left, b === undefined ? "V" : is_text(right) ? "T" : "N", b ?? right];
}

export interface HostChecks {
  /** The operators AND and OR come after both sides */
  checks: string[];
  /** If they are met, the whole condition is met, too */
  is_complete: boolean;
}

/**
 * What a condition needs at least, for the host program: if this isn't met, the condition isn't met either. Undefined:
 * there is nothing that the host program can check.
 */
export async function host_checks(condition: Condition, check: (comparison: Comparison) => Promise<string[] | undefined>): Promise<HostChecks | undefined> {
  if (!("join" in condition)) {
    const checks = await check(condition);
    return checks && { checks, is_complete: true };
  }
  const parts: HostChecks[] = [];
  for (const part of condition.parts) {
    const checks = await host_checks(part, check);
    if (checks)
      parts.push(checks);
    else if (condition.join === "OR")
      return undefined;
  }
  return parts.length === 0 ? undefined : {
    checks: parts.map(({ checks }) => checks).reduce((all, part) => [...all, ...part, condition.join]),
    is_complete: parts.length === condition.parts.length && parts.every(({ is_complete }) => is_complete),
  };
}

/** The names and expressions that a condition compares, without literals */
export function condition_operands(condition: Condition): string[] {
  return "join" in condition ? condition.parts.flatMap(condition_operands)
    : [condition.left, condition.right].filter(operand => operand && literal_value(operand) === undefined);
}

/** What only IBM i knows about a comparison */
export interface Comparer {
  /** The result of the debugger. Undefined: the shown values have to be compared */
  result?(comparison: Comparison): Promise<boolean | undefined>;
  /** The bytes of a text in the CCSID of the job, in hexadecimal. Undefined: not known */
  bytes?(text: string): Promise<string | undefined>;
  /** Is this variable a text? Only asked if its value looks like a number */
  is_text?(operand: string): Promise<boolean>;
}

/**
 * The value of a variable is only read if the result depends on it. Undefined: NULL, no comparison with it is true.
 * Only null: it doesn't matter which value it is.
 */
export async function check_condition(condition: Condition, value: (operand: string, only_null: boolean) => Promise<string | undefined>,
    comparer: Comparer = {}): Promise<boolean> {
  if ("join" in condition) {
    for (const part of condition.parts)
      if (await check_condition(part, value, comparer) === (condition.join === "OR"))
        return condition.join === "OR";
    return condition.join === "AND";
  }
  const { left, operator, right } = condition;
  if (is_null_check(condition))
    return (await value(left, true) === undefined) === (operator === IS_NULL);
  const result = await comparer.result?.(condition);
  if (result !== undefined)
    return result;
  const read = async (operand: string) => literal_value(operand) ?? await value(operand, false);
  const [a, b] = [await read(left), await read(right)];
  if (a === undefined || b === undefined)
    return false;
  let as_text = is_text(left) || is_text(right);
  // The texts 01 and 1 are different, but not the numbers
  if (!as_text && comparer.is_text && are_numbers(a, b) && literal_value(left) === undefined && literal_value(right) === undefined)
    as_text = await comparer.is_text(left) && await comparer.is_text(right);
  if (comparer.bytes && /[<>]/.test(operator) && operator !== "<>" && (as_text || !are_numbers(a, b)))
    return compare(String(await text_order(a, b, comparer.bytes)), operator, "0");
  return compare(a, operator, b, as_text);
}

/**
 * The order of two texts in the CCSID of the job: in EBCDIC, letters are less than digits. Less than 0: the left one
 * is first. Only the first difference counts. The character before it tells if it is inside of double-byte characters.
 */
async function text_order(left: string, right: string, bytes: (text: string) => Promise<string | undefined>): Promise<number> {
  const [a, b] = [[...left.trimEnd()], [...right.trimEnd()]];
  let at = 0;
  // The shorter one is filled up with blanks
  while (at < Math.max(a.length, b.length) && (a[at] ?? " ") === (b[at] ?? " "))
    at++;
  if (at >= Math.max(a.length, b.length))
    return 0;
  const [x, y] = [a, b].map(text => (text[at - 1] ?? "") + (text[at] ?? " "));
  const [first = x, second = y] = await Promise.all([bytes(x), bytes(y)]);
  return first < second ? -1 : first > second ? 1 : 0;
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
  if (language === "clp" || language === "clle")
    condition = translate_cl(condition);
  const code = condition.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "''");
  if ((is_c(language) ? /\bNOT\b/i : /==|!=|&&|\|\||!\s*\(|\*NOT\b/i).test(code)) {
    try {
      condition = condition_text(parse_condition(condition));
    } catch {
      // The debugger tells what is wrong
    }
  }
  if (!is_c(language))
    return condition;
  const operators: Record<string, string> = { "=": "==", "<>": "!=", "AND": "&&", "OR": "||" };
  // Text in quotes and operators like >= stay as they are
  return condition.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|<>|[-+*/%&|^=!<>]=|=|(?<=[\s)'])(?:AND|OR)(?=[\s(])/gi,
    part => operators[part.toUpperCase()] ?? part);
}

/** With the operators that all languages but C have. NOT is part of the operators, see opposite */
function condition_text(condition: Condition): string {
  return "join" in condition ? condition.parts.map(part => "join" in part ? `(${condition_text(part)})` : condition_text(part)).join(` ${condition.join} `)
    : [condition.left, condition.operator, condition.right].map(part => part.trim()).join(" ").trim();
}

/**
 * Would the debugger change a variable? "=" is only a comparison in a condition, not in an expression. Other languages
 * than C have no comparisons in an expression: the debugger returns a syntax error for them.
 */
export function is_assignment(expression: string, language: string): boolean {
  const code = expression.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "");
  return is_c(language) ? /(?<![=!<>])=(?!=)|<<=|>>=|\+\+|--/.test(code) : /(?<![<>])=/.test(code);
}

/** The names in double quotes of SQL would become texts */
export function check_sql_quotes(condition: string): void {
  if (condition.replace(/'(?:[^']|'')*'/g, "").includes('"'))
    throw new Error(`A text needs single quotes in SQL, and names in double quotes are not possible here: ${condition}`);
}

/**
 * IBM i has refused a condition of a breakpoint, but only because it can't check it: OPM programs can only have one
 * comparison, and C can't compare an array of characters with a text. Then the extension can do it.
 */
export function is_own_check(message_id: string, condition: Condition, language: string): boolean {
  if (is_c(language))
    return ["CPF8E03", "CPF7E2A"].includes(message_id) && has_text(condition) || message_id === "CPF7E2B";
  return message_id === "CPF7E15" && "join" in condition && ["clp", "cbl", "rpg"].includes(language);
}

/** Has the condition a comparison for which this is true? */
export async function has_comparison(condition: Condition, is_wanted: (comparison: Comparison) => Promise<boolean>): Promise<boolean> {
  if (!("join" in condition))
    return is_wanted(condition);
  for (const part of condition.parts)
    if (await has_comparison(part, is_wanted))
      return true;
  return false;
}

function has_text(condition: Condition): boolean {
  return "join" in condition ? condition.parts.some(has_text) : is_text(condition.left) || is_text(condition.right);
}

export function is_c(language: string): boolean {
  return language === "c" || language === "cpp";
}

function are_numbers(...values: string[]): boolean {
  return values.every(value => value.trim() !== "" && !Number.isNaN(Number(value)));
}

/** Compares numbers as numbers (00005. = 5), everything else as text without trailing blanks */
export function compare(left: string, operator: string, right: string, as_text = false): boolean {
  const [a, b] = !as_text && are_numbers(left, right) ? [Number(left), Number(right)] : [left.trimEnd(), right.trimEnd()];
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
