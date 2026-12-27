import * as vscode from "vscode";
import { DebugViewChoice } from "./DebugSession";

/** VS Code reads the call stack again: at first, and between two changes */
const STACK_TIMEOUT = 2_000;
const CHANGE_TIMEOUT = 300;
const SELECT_TIMEOUT = 5_000;

function active_frame(session: vscode.DebugSession): number | undefined {
  const item = vscode.debug.activeStackItem;
  return item && "frameId" in item && item.session.id === session.id ? item.frameId : undefined;
}

/** Does the selected entry of the call stack change in this time? */
function stack_change(timeout: number): Promise<boolean> {
  return new Promise(resolve => {
    const done = (is_changed: boolean) => { clearTimeout(timer); listener.dispose(); resolve(is_changed); };
    const listener = vscode.debug.onDidChangeActiveStackItem(() => done(true));
    const timer = setTimeout(() => done(false), timeout);
  });
}

/**
 * VS Code selects the top of the call stack when it reads it again, maybe several times. Go down to the
 * entry the user had selected. There is no other command for it.
 */
async function select_frame(session: vscode.DebugSession, frame: number): Promise<void> {
  for (const end = Date.now() + SELECT_TIMEOUT; Date.now() < end;) {
    const current = active_frame(session) ?? 0;
    if (current > frame)
      return;
    const change = stack_change(CHANGE_TIMEOUT);
    if (current > 0 && current < frame)
      await vscode.commands.executeCommand("workbench.action.debug.callStackDown");
    if (!await change && current === frame)
      return;
  }
}

/** Choose the debug view in which the module of the selected call stack entry is shown */
export async function switch_debug_view(type: string): Promise<void> {
  const session = vscode.debug.activeDebugSession;
  if (session?.type !== type) {
    await vscode.window.showInformationMessage("There is no active debug session for IBM i.");
    return;
  }
  const frameId = active_frame(session);
  try {
    const { views } = await session.customRequest("debugViews", { frameId }) as { views: DebugViewChoice[] };
    if (views.length < 2) {
      await vscode.window.showInformationMessage(
        `Module ${views[0]?.module ?? ""} has only one debug view. DBGVIEW(*ALL) compiles a program with all of them.`);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      views.map(({ view, as_text, description, is_current }) => ({ label: description, description: is_current ? "current" : undefined, view, as_text })),
      { title: `Debug view of module ${views[0].module}`, placeHolder: "Show the module in this view" });
    if (picked) {
      const change = stack_change(STACK_TIMEOUT);
      await session.customRequest("selectDebugView", { frameId, view: picked.view, as_text: picked.as_text });
      if (await change && frameId !== undefined)
        await select_frame(session, frameId);
    }
  } catch (error) {
    await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}
