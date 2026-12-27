import * as vscode from "vscode";
import { ccsid_number } from "../shared/names";

/** Another CCSID for the texts of the debugged job, without starting the session again */
export async function change_ccsid(type: string): Promise<void> {
  const session = vscode.debug.activeDebugSession;
  if (session?.type !== type) {
    await vscode.window.showInformationMessage("There is no active debug session for IBM i.");
    return;
  }
  const value = await vscode.window.showInputBox({
    title: "Change CCSID",
    prompt: "CCSID of the texts in the debugged job, for example 1141. Empty: that of the job.",
    ignoreFocusOut: true,
    validateInput: text => {
      try {
        ccsid_number(text.trim());
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
  if (value === undefined)
    return;
  try {
    const { ccsid } = await session.customRequest("changeCcsid", { ccsid: value.trim() }) as { ccsid: number };
    void vscode.window.showInformationMessage(`The texts of the debugged job have the CCSID ${ccsid} now.`);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}
