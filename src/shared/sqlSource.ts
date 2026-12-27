/**
 * Lines of the user's own file for SQL procedures, functions and triggers.
 *
 * IBM i formats the source of a routine before it compiles it, and the debug view has these lines (seen on 7.5):
 * - one statement in each line, and THEN, ELSE and DO in lines of their own. The DO of a WHILE is missing
 * - comments between statements are gone. Those inside of a statement are kept, but without the end of their line:
 *   SELECT NAME FROM T -- the table WHERE ID = 1;
 * - lines with more than about 150 characters go on in the next one, and a longer text or comment is cut off
 * - triggers: some words of the header are missing, and variables have the name of their block, SQLP_L3 . V_T
 *
 * So both are compared word by word. After a difference, the comparison goes on at the next words that are the same.
 */

/** Usual file extensions of SQL sources */
export const SQL_EXTENSIONS = ["sql", "sqlprc", "sqlproc", "sqludf", "sqludtf", "sqltrg", "procedure", "function", "trigger"];

/** Can this file have SQL routines? Not those with embedded SQL, for example .sqlrpgle */
export function is_sql_path(path: string): boolean {
  return new RegExp(`\\.(?:${SQL_EXTENSIONS.join("|")})(?:[?#].*)?$`, "i").test(path);
}

interface Word {
  text: string;
  line: number;
  /** In a view: it can belong to a comment that the file doesn't have */
  is_unsure?: boolean;
}

/** CREATE PROCEDURE, FUNCTION or TRIGGER of a file, with everything up to the next one */
export interface SqlRoutine {
  kind: string;
  schema: string;
  name: string;
  words: Word[];
  /** Texts of the comments that start with -- */
  comments: string[];
}

/** The same routine in a file of the user and in the debug view */
export interface RoutineLines {
  /** Part of the view that was found in the file: 1 = everything */
  quality: number;
  /** The file has other statements than the view: it was changed after the routine was created */
  is_changed: boolean;
  /** Line of the view for a line of the file. If there is no statement: the next one. Undefined: the routine ends before */
  to_view(line: number): number | undefined;
  to_file(view_line: number): number;
}

/** So many equal words after a difference show that both are at the same place again */
const SAME_WORDS = 3;
/** Texts are cut off in the view */
const TEXT_LENGTH = 40;
/** With less in common, it is another routine with the same name */
const MIN_QUALITY = 0.5;
/** So many words in sequence that the view doesn't have are a change. IBM i leaves out single ones, for example DO */
const CHANGED_WORDS = 4;

const WORD = /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|[\p{L}\p{N}_@#$]+|\S/uy;

/** The words without comments. Comment: called with the text after --, returns how many characters belong to the comment */
function scan(text: string, comment: (rest: string) => number, add: (word: string, position: number) => void): void {
  for (let i = 0; i < text.length;) {
    if (/\s/.test(text[i])) {
      i++;
    } else if (text.startsWith("--", i)) {
      i += 2 + comment(text.slice(i + 2));
    } else if (text.startsWith("/*", i)) {
      i = end_of_comment(text, i);
    } else {
      WORD.lastIndex = i;
      const word = WORD.exec(text)![0];
      add(normal(word), i);
      i += word.length;
    }
  }
}

/** Comments can contain others */
function end_of_comment(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const two = text.slice(i, i + 2);
    if (two !== "/*" && two !== "*/")
      continue;
    depth += two === "/*" ? 1 : -1;
    i++;
    if (depth === 0)
      return i + 1;
  }
  return text.length;
}

function normal(word: string): string {
  if (word.startsWith("'"))
    return word.split(/[\r\n]/)[0].slice(0, TEXT_LENGTH);
  if (word.startsWith('"'))
    return /^"[A-Z@#$][A-Z0-9_@#$]*"$/.test(word) ? word.slice(1, -1) : word;
  return word.toUpperCase();
}

/** Position of the name after CREATE OR REPLACE PROCEDURE, or undefined */
function routine_name(words: Word[], index: number): number | undefined {
  const at = (offset: number) => words[index + offset]?.text;
  if (at(0) !== "CREATE")
    return undefined;
  const kind = at(1) === "OR" && at(2) === "REPLACE" ? 3 : 1;
  return ["PROCEDURE", "FUNCTION", "TRIGGER"].includes(at(kind) ?? "") && words[index + kind + 1] ? index + kind + 1 : undefined;
}

function describe(words: Word[], name: number): { kind: string, schema: string, name: string } {
  const is_qualified = [".", "/"].includes(words[name + 1]?.text ?? "") && words[name + 2] !== undefined;
  return { kind: words[name - 1].text, schema: is_qualified ? words[name].text : "", name: words[is_qualified ? name + 2 : name].text };
}

/** An SQL file of the user. It can have several routines, and other statements */
export class SqlFile {
  readonly routines: SqlRoutine[] = [];
  private readonly first_line: number;

  constructor(text: string) {
    const words: Word[] = [];
    const comments: string[] = [];
    let [line, counted] = [1, 0];
    scan(text, rest => {
      const length = /^[^\r\n]*/.exec(rest)![0].length;
      comments.push(rest.slice(0, length).trim());
      return length;
    }, (word, position) => {
      for (; counted < position; counted++)
        if (text[counted] === "\n" || text[counted] === "\r" && text[counted + 1] !== "\n")
          line++;
      words.push({ text: word, line });
    });
    const starts = words.flatMap((_, index) => {
      const name = routine_name(words, index);
      return name === undefined ? [] : [{ index, name }];
    });
    starts.forEach(({ index, name }, position) =>
      this.routines.push({ ...describe(words, name), words: words.slice(index, starts[position + 1]?.index), comments }));
    // Other statements before the first routine
    this.first_line = starts.length > 0 && starts[0].index > 0 ? words[starts[0].index - 1].line + 1 : 1;
  }

  /** The routine at a line, or after it if there are only comments between */
  routine_at(line: number): SqlRoutine | undefined {
    return line < this.first_line ? undefined : this.routines.find(({ words }) => words[words.length - 1].line >= line);
  }

  /** The routine of a debug view. Several functions can have the same name, so the most similar one is taken */
  find(view: string[]): { routine: SqlRoutine, lines: RoutineLines, is_same_schema: boolean } | undefined {
    const wanted = view_routine(view);
    if (!wanted)
      return undefined;
    let best: { routine: SqlRoutine, lines: RoutineLines, is_same_schema: boolean } | undefined;
    for (const routine of this.routines) {
      if (routine.kind !== wanted.kind || routine.name !== wanted.name)
        continue;
      const lines = compare(routine, view);
      if (lines.quality >= MIN_QUALITY && lines.quality > (best?.lines.quality ?? 0))
        best = { routine, lines, is_same_schema: !routine.schema || routine.schema === wanted.schema };
    }
    return best;
  }
}

/** Kind and name of the routine of a debug view, for example PROCEDURE and MYPROC */
export function view_routine(view: string[]): { kind: string, schema: string, name: string } | undefined {
  const header = view_words(view.slice(0, 5), []);
  const name = routine_name(header, 0);
  return name === undefined ? undefined : describe(header, name);
}

/** Lines of the debug view that are only a part of a statement, although the program stops there */
export function is_only_keyword(text: string | undefined): boolean {
  return /^(?:THEN|ELSE|DO)$/.test(text?.trim() ?? "");
}

/** The words of the debug view. Comments: those of the file, because the view doesn't have their end */
function view_words(view: string[], comments: string[]): Word[] {
  const words: Word[] = [];
  view.forEach((text, index) => {
    let is_unsure = false;
    scan(text, rest => {
      const blanks = rest.length - rest.trimStart().length;
      const known = comments.filter(comment => comment !== "" && rest.startsWith(comment, blanks)).map(comment => blanks + comment.length);
      if (comments.some(comment => comment.startsWith(rest.trim())))
        known.push(rest.length);            // it is cut off
      is_unsure ||= known.length === 0;
      return known.reduce((longest, length) => Math.max(longest, length), 0);
    }, word => words.push({ text: word, line: index + 1, is_unsure }));
  });
  return words.filter(({ text }, index) => {
    const is_block = (at: number) => /^SQLP_L\d+$/.test(words[at]?.text ?? "") && words[at + 1]?.text === ".";
    return !is_block(index) && !(text === "." && is_block(index - 1));
  });
}

/** For each word of the view, the same word of the file, or undefined */
function same_words(file: Word[], view: Word[]): (number | undefined)[] {
  const key = (words: Word[], index: number) => words.slice(index, index + SAME_WORDS).map(({ text }) => text).join("\n");
  const places = new Map<string, number[]>();
  for (let index = 0; index + SAME_WORDS <= view.length; index++) {
    const known = places.get(key(view, index));
    if (known)
      known.push(index);
    else
      places.set(key(view, index), [index]);
  }
  const result: (number | undefined)[] = view.map(() => undefined);
  let [i, j] = [0, 0];
  while (i < file.length && j < view.length) {
    if (file[i].text === view[j].text) {
      result[j++] = i++;
      continue;
    }
    let next: { i: number, j: number, distance: number } | undefined;
    for (let skipped = 0; skipped < (next?.distance ?? Infinity) && i + skipped + SAME_WORDS <= file.length; skipped++) {
      // The last words before the difference can belong to it: the ; before the last END
      const place = places.get(key(file, i + skipped))?.find(index => index > j - SAME_WORDS);
      const distance = skipped + Math.abs((place ?? 0) - j);
      if (place !== undefined && distance < (next?.distance ?? Infinity))
        next = { i: i + skipped, j: place, distance };
    }
    if (!next)
      break;
    ({ i, j } = next);
    // The same for the words before: the SET of a new statement isn't the one of the next statement
    for (let back = 1; back <= j && file[i - back]?.text === view[j - back].text && result[j - back] !== i - back; back++)
      result[j - back] = i - back;
  }
  // A ; alone can be the end of a new statement
  return result.map((word, index) => word !== undefined && view[index].text === ";" && result[index - 1] !== word - 1 ? undefined : word);
}

function compare({ words: file, comments }: SqlRoutine, text: string[]): RoutineLines {
  const view = view_words(text, comments);
  const matches = same_words(file, view);
  /** Line of the view for each word of the file */
  const view_lines = new Map<number, number>();
  /** For each line of the view, its first word in the file */
  const first_words = new Map<number, number>();
  matches.forEach((word, index) => {
    if (word === undefined)
      return;
    const { line } = view[index];
    view_lines.set(word, line);
    if (!first_words.has(line))
      first_words.set(line, word);
  });
  const starts = new Set(first_words.values());
  // The words of an unknown comment say nothing about the statements
  const compared = view.filter(({ is_unsure }, index) => !is_unsure || matches[index] !== undefined).length;
  const last = matches.reduce<number>((before, word) => word ?? before, -1);

  return {
    quality: compared > 0 ? view_lines.size / compared : 0,
    is_changed: is_changed(text, view, matches, last),
    to_view(line) {
      const next = file.findIndex(word => word.line >= line);
      if (next < 0 || next > last)
        return undefined;
      // A statement that starts in this line comes before the end of another one
      for (let index = next; file[index]?.line === file[next].line; index++)
        if (starts.has(index))
          return view_lines.get(index);
      for (let index = next; index <= last; index++)
        if (view_lines.has(index))
          return view_lines.get(index);
      return undefined;
    },
    to_file(view_line) {
      for (let line = view_line; line > 0; line--)
        if (first_words.has(line))
          return file[first_words.get(line)!].line;
      return file[0].line;
    },
  };
}

function is_changed(text: string[], view: Word[], matches: (number | undefined)[], last: number): boolean {
  // The header is not compared: IBM i leaves out parts of it. It ends at the first line that isn't the rest of another one
  const body = text.findIndex((line, index) => index > 0 && !line.startsWith("     ")) + 1;
  const start = view.findIndex(({ line }, index) => line >= body && matches[index] !== undefined);
  if (body === 0 || start < 0)
    return false;
  const missing = new Map<number, number>();
  const count = new Map<number, number>();
  view.slice(start).forEach(({ line, is_unsure }, index) => {
    if (is_unsure)
      return;
    count.set(line, (count.get(line) ?? 0) + 1);
    if (matches[start + index] === undefined)
      missing.set(line, (missing.get(line) ?? 0) + 1);
  });
  if ([...missing].some(([line, words]) => words * 2 > count.get(line)!))
    return true;
  const known = new Set(matches);
  let sequence = 0;
  for (let index = matches[start]!; index <= last; index++) {
    sequence = known.has(index) ? 0 : sequence + 1;
    if (sequence >= CHANGED_WORDS)
      return true;
  }
  return false;
}

/** Is it a line of an SQL statement in RPG, COBOL or C where IBM i stops? In fixed format, that is the last one */
export function is_embedded_sql(line: string): boolean {
  return /\bEXEC\s+SQL\b|\bEND-EXEC\b/i.test(line);
}
