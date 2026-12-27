/**
 * The tables of a COBOL source with  OCCURS ... DEPENDING ON , and the names of the variables with their number of
 * elements. The debugger always returns all elements. A name that belongs to several tables is left out.
 *
 * The source can also be a listing: then the lines start with numbers, which are no names.
 */
export function table_counters(source: string): Map<string, string> {
  const text = source.toUpperCase().split("\n").filter(line => !/^.{6}[*/]/.test(line)).map(line => line.replace(/\*>.*/, "")).join(" ")
    .replace(/'(?:[^']|\'\')*'|"[^"]*"/g, " ");
  const counters = new Map<string, string>();
  const names = new Set<string>();
  for (const sentence of text.split(/\.(?=\s|$)/)) {
    const [, name] = /(?<![\w-])\d{1,2}\s+([A-Z][A-Z0-9-]*)(?=\s.*\bOCCURS\b)/.exec(sentence) ?? [];
    if (!name)
      continue;
    const [, counter] = /\bOCCURS\b.*?\bDEPENDING\s+(?:ON\s+)?([A-Z0-9-]+(?:\s+(?:OF|IN)\s+[A-Z0-9-]+)*)/.exec(sentence) ?? [];
    if (counter && !names.has(name))
      counters.set(name, counter.replace(/\s+(?:OF|IN)\s+/g, " OF "));
    else
      counters.delete(name);
    names.add(name);
  }
  return counters;
}
