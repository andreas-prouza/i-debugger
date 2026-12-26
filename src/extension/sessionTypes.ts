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
}

/** What the parts of a debug session need from it */
export interface SessionContext {
  request(command: string, args?: (string | number)[]): Promise<HostAnswer>;
  event(event: string, body?: unknown): void;
  output(text: string): void;
  log(text: string): void;
  /** Usual file extension of the language of a view */
  language(view: number): string;
  /** Is it the source, not a listing? */
  is_source(view: number): boolean;
}
