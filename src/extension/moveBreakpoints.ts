import * as vscode from "vscode";
import { debug_source, debug_source_query, is_same_source } from "../shared/sourceMap";

/**
 * A source that is shown from IBM i has another URI in every session, so VS Code would keep the breakpoints of
 * old sessions as those of different sources, and they are not shown. So a new session takes over those of
 * sessions that have ended.
 * References: the numbers of the debug views in the new session
 */
export function move_breakpoints(session: string, references: number[], active_sessions: Set<string>): void {
  const position = (uri: vscode.Uri, line: number) => `${uri.toString()}|${line}`;
  const known = new Set<string>();
  const remove: vscode.Breakpoint[] = [];
  const add = new Map<string, vscode.Breakpoint>();
  for (const breakpoint of vscode.debug.breakpoints) {
    if (!(breakpoint instanceof vscode.SourceBreakpoint) || breakpoint.location.uri.scheme !== "debug")
      continue;
    const { uri, range } = breakpoint.location;
    const source = debug_source(uri.query);
    const reference = source && references.find(own => is_same_source(own, source.reference));
    if (!source || !reference)
      continue;
    if (source.session === session || active_sessions.has(source.session)) {
      known.add(position(uri, range.start.line));
      continue;
    }
    const moved = uri.with({ query: debug_source_query(session, reference) });
    remove.push(breakpoint);
    // The last one at a line counts
    add.set(position(moved, range.start.line), new vscode.SourceBreakpoint(new vscode.Location(moved, range), breakpoint.enabled,
      breakpoint.condition, breakpoint.hitCondition, breakpoint.logMessage));
  }
  if (remove.length === 0)
    return;
  vscode.debug.removeBreakpoints(remove);
  vscode.debug.addBreakpoints([...add].filter(([key]) => !known.has(key)).map(([, breakpoint]) => breakpoint));
}
