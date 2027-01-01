import * as vscode from "vscode";
import { Inquiry, Reply, reply_problem } from "../shared/jobs";

interface ReplyItem extends vscode.QuickPickItem {
  reply?: Reply;
}

/** Access to IBM i */
export interface MessageAccess {
  find: (job: string) => Promise<{ inquiry: Inquiry, replies: Reply[] } | undefined>;
  send: (inquiry: Inquiry, reply: string) => Promise<void>;
  /** Called after that */
  answered: (job: string) => void;
}

/** Undefined = cancelled */
async function ask_reply({ id, text }: Inquiry, replies: Reply[], job: string): Promise<string | undefined> {
  const title = `Answer for job ${job}`;
  const message = [id, text].filter(part => part).join(": ");
  if (replies.length > 0) {
    const items: ReplyItem[] = replies.map(reply => ({ label: reply.value, description: reply.is_default ? "default" : undefined, detail: reply.meaning || undefined, reply }));
    const picked = await vscode.window.showQuickPick<ReplyItem>([...items, { label: "", kind: vscode.QuickPickItemKind.Separator }, { label: "$(edit) Enter another answer..." }],
      { title, placeHolder: message, ignoreFocusOut: true });
    if (!picked || picked.reply)
      return picked?.reply?.value;
  }
  return vscode.window.showInputBox({ title, prompt: message, ignoreFocusOut: true, validateInput: reply_problem });
}

/** Answer the message that a job waits for, as with WRKMSG. Without a job: that of the active debug session */
export async function answer_message(type: string, { find, send, answered }: MessageAccess, known_job?: string): Promise<void> {
  try {
    const session = vscode.debug.activeDebugSession;
    const job = known_job ?? (session?.type === type ? (await session.customRequest("job") as { job: string }).job : "");
    if (!job) {
      void vscode.window.showInformationMessage("There is no active debug session with a job on IBM i.");
      return;
    }
    const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Looking for the message of ${job}` }, () => find(job));
    if (!found) {
      void vscode.window.showInformationMessage(`No message queue has a message of job ${job} that waits for an answer. Answer a message on a 5250 screen there.`);
      return;
    }
    const reply = await ask_reply(found.inquiry, found.replies, job);
    if (reply === undefined)
      return;
    await send(found.inquiry, reply);
    answered(job);
    void vscode.window.showInformationMessage(`Job ${job} has the answer ${reply}. If it is stopped in the debugger, choose Continue.`);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}
