import { HostAnswer } from "./HostClient";

/** An entry of the call stack. View -1: no debug data */
export interface Frame {
  thread: string;
  program: string;
  library: string;
  module: string;
  procedure: string;
  statement: number;
  view: number;
  line: number;
  /** Line of the statement view: if a line has several statements, it tells which one it is. 0 or undefined = not known */
  scope?: number;
}

/** View and line of a call stack entry for the host program, as the scope of variables */
export function frame_position({ view, line, scope }: Frame): (string | number)[] {
  return [view, scope ? `${line}:${scope}` : line];
}

/** A procedure that is called first when its program is called */
export interface EntryProcedure {
  /** Key of its module */
  module: string;
  name: string;
  /** Its call stack entry, if it is in the same module as the variable */
  frame?: Frame;
}

/** What the parts of a debug session need from it */
export interface SessionContext {
  request(command: string, args?: (string | number)[]): Promise<HostAnswer>;
  event(event: string, body?: unknown): void;
  output(text: string): void;
  log(text: string): void;
  /** Usual file extension of the language of a view */
  language(view: number): string;
  /** The same for all views of a module */
  module_key(view: number): string;
  /** Is it the source, not a listing? */
  is_source(view: number): boolean;
  /** The procedure that is called first when the program of a call stack entry is called. Undefined: not known */
  entry_procedure(frame: Frame): Promise<EntryProcedure | undefined>;
  /** Structures of the blocks of an SQL source around a position, the inner one first */
  sql_blocks(view: number, line: number): Promise<string[]>;
  /** The CCSIDs of the texts of an SQL routine that have an own one, by their path */
  sql_ccsids(view: number): Promise<Map<string, number>>;
}
