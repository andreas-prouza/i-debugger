import * as vscode from "vscode";
import { DebugViewChoice } from "./DebugSession";

/** Choose the debug view in which the module of the selected call stack entry is shown */
export async function switch_debug_view(type: string): Promise<void> {
  const session = vscode.debug.activeDebugSession;
  if (session?.type !== type) {
    await vscode.window.showInformationMessage("There is no active debug session for IBM i.");
    return;
  }
  const item = vscode.debug.activeStackItem;
  const frameId = item && "frameId" in item && item.session.id === session.id ? item.frameId : undefined;
  try {
    const { views } = await session.customRequest("debugViews", { frameId }) as { views: DebugViewChoice[] };
    if (views.length < 2) {
      await vscode.window.showInformationMessage(
        `Module ${views[0]?.module ?? ""} has only one debug view. DBGVIEW(*ALL) compiles a program with all of them.`);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      views.map(({ view, description, is_current }) => ({ label: description, description: is_current ? "current" : undefined, view })),
      { title: `Debug view of module ${views[0].module}`, placeHolder: "Show the module in this view" });
    if (picked)
      await session.customRequest("selectDebugView", { frameId, view: picked.view });
  } catch (error) {
    await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}
