/**
 * Lines exchanged with the host program IDBG, see docs/protocol.md.
 * Fields are separated by tab; control characters and % are written as %XX.
 */

export type HostLine =
  | { kind: "answer", id: number, ok: boolean, fields: string[] }
  | { kind: "data", id: number, fields: string[] }
  | { kind: "event", name: string, fields: string[] };

export interface StopInfo {
  /** One flag per reason, see StopReason */
  flags: string;
  program: string;
  library: string;
  type: string;
  module: string;
  statement: number;
  /** Index of the view that shows the position, -1 if there is none */
  view: number;
  line: number;
  message_id: string;
  message: string;
  /** ID of the thread that has stopped, empty = not known */
  thread: string;
  /** Number of the watch whose variable has changed, 0 = none */
  watch: number;
  /** The host program has checked the hit count of a breakpoint: the number of hits. Undefined: there is none */
  hits?: number;
  /** IBM i has not checked the condition of the breakpoint, because the host program needed a stop there */
  is_unchecked: boolean;
  /** The same as hits, for the watch */
  watch_hits?: number;
  /** A step with LINE has not left its line yet */
  is_same_line: boolean;
}

export const StopReason = {
  exception: 0,
  breakpoint: 1,
  step: 2,
  condition_failed: 3,
  watch: 4,
  watch_failed: 5,
  paused: 6,
} as const;

export function encode_field(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1f\x7f%]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

export function decode_field(value: string): string {
  return value.replace(/%([0-9A-Fa-f]{2})/g, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

export function encode_command(id: number, command: string, args: (string | number)[]): string {
  return [String(id), command, ...args.map(arg => encode_field(String(arg)))].join("\t") + "\n";
}

/** Returns undefined for anything that is not part of the protocol, for example messages of the system command */
export function parse_line(line: string): HostLine | undefined {
  const fields = line.replace(/\r$/, "").split("\t").map(decode_field);
  const [kind, second] = fields;

  if (kind === "E" && second)
    return { kind: "event", name: second, fields: fields.slice(2) };

  const id = Number(second);
  if (!second || !Number.isInteger(id))
    return undefined;
  if (kind === "D")
    return { kind: "data", id, fields: fields.slice(2) };
  if (kind === "R" && (fields[2] === "OK" || fields[2] === "ERR"))
    return { kind: "answer", id, ok: fields[2] === "OK", fields: fields.slice(3) };
  return undefined;
}

export function parse_stop(fields: string[]): StopInfo {
  const [flags = "", program = "", library = "", type = "", module = "", statement, view, line, message_id = "", message = "", thread = "", watch, hits, unchecked, watch_hits, same_line] = fields;
  return {
    flags, program, library, type, module, message_id, message, thread,
    statement: Number(statement ?? 0),
    view: Number(view ?? -1),
    line: Number(line ?? 0),
    watch: Number(watch ?? 0),
    hits: hits ? Number(hits) : undefined,
    is_unchecked: unchecked === "1",
    watch_hits: watch_hits ? Number(watch_hits) : undefined,
    is_same_line: same_line === "1",
  };
}
