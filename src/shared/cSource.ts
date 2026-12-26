/**
 * Names of the global variables in a C or C++ source. No API of IBM i lists them.
 *
 * It only finds candidates: the debugger is asked for each of them, so a wrong name does no harm.
 */

const KEYWORDS = new Set(["const", "volatile", "struct", "union", "enum", "class", "int", "char", "long", "short", "double", "float",
  "signed", "unsigned", "void", "bool", "static", "extern", "register", "auto", "inline"]);
/** Comments, texts and lines for the preprocessor, also those that are continued */
const NO_CODE = /\/\*[\s\S]*?\*\/|\/\/.*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|^[ \t]*#(?:\\\r?\n|.)*/gm;

export function global_names(source: string): string[] {
  const names = new Set<string>();
  for (const { text: declaration, prefix } of declarations(source.replace(NO_CODE, text => text.startsWith("\"") ? "\"\"" : " "))) {
    if (/^\s*(typedef|using|template|friend)\b/.test(declaration))
      continue;
    for (const part of split_list(declaration)) {
      // A function has parentheses before the initial value
      const name = part.replace(/=[\s\S]*$/, "").replace(/\[[^\]]*\]/g, " ");
      const last = name.includes("(") ? undefined : /([A-Za-z_]\w*)\s*$/.exec(name)?.[1];
      if (last && !KEYWORDS.has(last))
        names.add(prefix + last);
    }
  }
  return [...names];
}

/** Everything outside of functions, one entry per semicolon, with its namespace. The text in braces is left out. */
function declarations(code: string): { text: string, prefix: string }[] {
  const result: { text: string, prefix: string }[] = [];
  const open: string[] = [];
  let text = "";
  let depth = 0;
  for (const c of code) {
    if (c === "{") {
      // The content of extern "C" { } and of a namespace is outside of functions, too
      const block = depth === 0 ? /^\s*(?:extern\s*""|(?:inline\s+)?namespace\b\s*([\w:]*))\s*$/.exec(text) : null;
      if (block) {
        open.push(block[1] ? `${block[1]}::` : "");
        text = "";
      } else {
        depth++;
      }
    } else if (c === "}") {
      if (depth === 0) {
        open.pop();
        text = "";
      } else if (--depth === 0 && /\)[\w\s]*$/.test(text)) {
        text = "";                          // the end of a function has no semicolon
      }
    } else if (depth === 0 && c === ";") {
      result.push({ text, prefix: open.join("") });
      text = "";
    } else if (depth === 0) {
      text += c;
    }
  }
  return result;
}

/** Splits  int a, b[2], c  but not the commas in parentheses */
function split_list(text: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const c of text) {
    if ("([<".includes(c))
      depth++;
    else if (")]>".includes(c))
      depth--;
    if (c === "," && depth === 0)
      parts.push("");
    else
      parts[parts.length - 1] += c;
  }
  return parts;
}
