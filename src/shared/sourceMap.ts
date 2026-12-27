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

/** The last digits of a reference are the number of the session */
const SESSIONS = 128;

/**
 * Number of a view for VS Code. VS Code sends the breakpoints of a listing to other sessions, too, now and later,
 * with this number. So it tells the view, which is the same in every session, and the session: otherwise the
 * breakpoints of two sessions would look like those of one source, and would replace each other.
 */
export function source_reference(view: string[], session = 0): number {
  let hash = 0x811c9dc5;                        // FNV-1a
  for (const char of view.join("|"))
    hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  return (hash >>> 1 & -SESSIONS || SESSIONS) + session % SESSIONS;
}

/** The next free number for a view if two have the same one */
export function next_reference(reference: number): number {
  return reference + SESSIONS;
}

/** Are these numbers of the same view, maybe in different sessions? */
export function is_same_source(a: number, b: number): boolean {
  return Math.floor(a / SESSIONS) === Math.floor(b / SESSIONS);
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

/**
 * Does another view show a position in a file that this view doesn't have, for example in a copybook? Then IBM i
 * returns a wrong line for this one. The other one must also have the file of this one, see is_better_view in host/views.c.
 */
export function is_only_in(other: Segment[], other_line: number, segments: Segment[], line: number): boolean {
  const { file } = view_to_file(segments, line);
  const wanted = view_to_file(other, other_line).file;
  return file !== "" && wanted !== "" && !segments.some(segment => segment.file === wanted) && other.some(segment => segment.file === file);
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

/** A path of VS Code or IBM i as it is. Only a URI has escaped characters, and a query or fragment at its end. */
function plain_path(path: string): string {
  const uri = /^[A-Za-z][A-Za-z0-9+.-]+:(.*)$/s.exec(path);      // c: is a drive
  return uri ? decode_uri(uri[1].replace(/[?#].*$/s, "")) : path;
}

function decode_uri(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Path segments in upper case */
function segments_of(path: string): string[] {
  return plain_path(path).split(/[\\/]+/).filter(part => part !== "").map(part => part.toUpperCase());
}

/** order.h and order.c are different files of the IFS. A member has no extension, but its name can have a period. */
function is_same_name(client_name: string, host_name: string, host_file: string): boolean {
  if (client_name === host_name)
    return true;
  const has_extension = host_file.startsWith("/") && host_name.includes(".");
  return !has_extension && client_name.startsWith(`${host_name}.`);
}

/** /QSYS.LIB/MYLIB.LIB/QCSRC.FILE/ORDER.MBR is the member MYLIB/QCSRC/ORDER. Compilers can return it, for example for #include */
export function member_or_path(host_file: string): string {
  const member = /^(?:\/[^/]+)?\/QSYS\.LIB\/(?:([^/]+)\.LIB\/)?([^/]+)\.FILE\/([^/]+)\.MBR$/i.exec(host_file);
  return member ? `${member[1] ?? "QSYS"}/${member[2]}/${member[3]}`.toUpperCase() : host_file;
}

/** The SQL precompiler gives this source to the compiler and deletes it afterwards. Its lines are not those of the user's source */
export function is_precompiler_source(host_file: string): boolean {
  return /^QTEMP\/QSQLTEMP/i.test(host_file);
}

/** Number of equal path segments counted from the end, 0 = different source */
export function match_score(client_path: string, host_file: string): number {
  const client = segments_of(client_path).reverse();
  const host = segments_of(host_file).reverse();
  if (client.length === 0 || host.length === 0 || !is_same_name(client[0], host[0], host_file))
    return 0;
  let score = 1;
  while (score < client.length && score < host.length && client[score] === host[score])
    score++;
  return score;
}

/** Are all folders of one of them the same? Otherwise, another source can have the same name */
export function is_full_match(client_path: string, host_file: string): boolean {
  return match_score(client_path, host_file) === Math.min(segments_of(client_path).length, segments_of(host_file).length);
}

/** Is it this file of IBM i itself, with its library and source file, and not only one with the same name? */
export function is_same_file(client_path: string, host_file: string): boolean {
  return host_file !== "" && match_score(client_path, host_file) === segments_of(host_file).length;
}

/** Name of a file in upper case without its extensions: orders.rpgle.pgm -> ORDERS */
export function source_name(path: string): string {
  return (segments_of(path).pop() ?? "").replace(/(?<=.)\..*$/, "");
}

/** Last part of a path */
function base_name(path: string): string {
  return plain_path(path).split(/[\\/]/).pop() ?? "";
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

/** A debug view by a part of its description, or "source" and "listing" by its type */
export function find_debug_view<T extends { type: string, description: string }>(views: T[], name: string): T | undefined {
  const text = name.toLowerCase();
  const type = ({ source: "*TEXT", listing: "*LISTING" } as Record<string, string>)[text];
  return views.find(({ description }) => description.toLowerCase().includes(text)) ?? views.find(view => view.type === type);
}

/** The query of a debug: URI of VS Code, for a source without a file: session=...&ref=... */
export function debug_source(query: string): { session: string, reference: number } | undefined {
  const values = new Map(query.split("&").map((part): [string, string] => {
    const [name, value = ""] = part.split("=");
    return [name, decodeURIComponent(value)];
  }));
  const reference = Number(values.get("ref"));
  return values.has("session") && reference > 0 ? { session: values.get("session")!, reference } : undefined;
}

export function debug_source_query(session: string, reference: number): string {
  return `session=${encodeURIComponent(session)}&ref=${reference}`;
}
