/**
 * Finds the right debug view for a source that is open in VS Code and converts line numbers.
 *
 * A view can contain lines of several files (copybooks). The host program returns its
 * segments in the order of the view lines.
 */

export interface Segment {
  /** LIBRARY/FILE/MEMBER or an IFS path; empty if the text has no file */
  file: string;
  first_line: number;
  count: number;
}

/**
 * Number of a view for VS Code. VS Code sends the breakpoints of a listing in later sessions, too, with the
 * number of that time. So it must be the same in every session, and another one for every other program.
 */
export function source_reference(view: string[]): number {
  let hash = 0x811c9dc5;                        // FNV-1a
  for (const char of view.join("|"))
    hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  return (hash >>> 1) || 1;
}

export function view_to_file(segments: Segment[], view_line: number): { file: string, line: number } {
  let before = 0;
  for (const segment of segments) {
    if (view_line <= before + segment.count && segment.file)
      return { file: segment.file, line: segment.first_line + view_line - before - 1 };
    if (view_line <= before + segment.count)
      break;
    before += segment.count;
  }
  return { file: "", line: view_line };
}

/** Line of the view for a line of a file. If the view doesn't have it: the next line of that file. */
export function file_to_view(segments: Segment[], file: string, line: number): number | undefined {
  let before = 0;
  let next: { distance: number, view_line: number } | undefined;

  for (const segment of segments) {
    if (segment.file === file) {
      if (line >= segment.first_line && line < segment.first_line + segment.count)
        return before + line - segment.first_line + 1;
      const distance = segment.first_line - line;
      if (distance > 0 && (!next || distance < next.distance))
        next = { distance, view_line: before + 1 };
    }
    before += segment.count;
  }
  return next?.view_line;
}

/** Path segments in upper case, the last one without its extensions: orders.rpgle.pgm -> ORDERS */
function normalize(path: string): string[] {
  const plain = decode_uri(path).replace(/^[A-Za-z][A-Za-z0-9+.-]+:/, "").replace(/[?#].*$/, "");
  const parts = plain.split(/[\\/]+/).filter(part => part !== "").map(part => part.toUpperCase());
  const last = parts.pop();
  if (last)
    parts.push(last.replace(/(?<=.)\..*$/, ""));
  return parts;
}

function decode_uri(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Number of equal path segments counted from the end, 0 = different source */
export function match_score(client_path: string, host_file: string): number {
  const client = normalize(client_path);
  const host = normalize(host_file);
  let score = 0;
  while (score < client.length && score < host.length
      && client[client.length - 1 - score] === host[host.length - 1 - score])
    score++;
  return score;
}

export function source_name(path: string): string {
  return normalize(path).pop() ?? "";
}

/** Last part of a path */
function base_name(path: string): string {
  return path.split(/[\\/]/).pop() ?? "";
}

/**
 * Glob pattern for files in VS Code that can be the source of a view, in upper or lower case.
 * An IFS file has the same name locally. A member has no extension, so any extension is possible.
 */
export function search_pattern(host_file: string): string {
  const name = base_name(host_file)
    .replace(/[^\w.#$@§-]/gu, "?")
    .replace(/[a-z]/gi, letter => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);
  return base_name(host_file).includes(".") ? `**/${name}` : `**/{${name},${name}.*}`;
}

/** The local file that is most likely the source of a view. Several equally good files are no result. */
export function best_local_file(host_file: string, candidates: string[]): { path?: string, ambiguous?: boolean } {
  const name = base_name(host_file).toUpperCase();
  const is_member = !name.includes(".");
  let best: { path: string, score: number } | undefined;
  let ambiguous = false;

  for (const path of name ? candidates : []) {
    if (!is_member && base_name(path).toUpperCase() !== name)
      continue;
    const score = match_score(path, host_file);
    // A copybook can have the name of a member: its folder must be the source file of the member
    if (score < (is_member ? 2 : 1) || score < (best?.score ?? 0))
      continue;
    ambiguous = score === best?.score;
    best = { path, score };
  }
  if (!best)
    return {};
  return ambiguous ? { ambiguous } : { path: best.path };
}
