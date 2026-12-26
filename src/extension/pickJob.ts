import * as vscode from "vscode";
import { ActiveJob } from "../shared/jobs";
import { job_name } from "../shared/names";

interface JobItem extends vscode.QuickPickItem {
  job?: string;
}

function job_items(jobs: ActiveJob[]): JobItem[] {
  const items: JobItem[] = [];
  for (const interactive of [true, false]) {
    const group = jobs.filter(entry => entry.interactive === interactive);
    if (group.length > 0)
      items.push({ label: interactive ? "5250 sessions" : "Batch jobs", kind: vscode.QuickPickItemKind.Separator });
    for (const entry of group) {
      const [number, user, name] = entry.job.split("/");
      items.push({
        label: name,
        description: `${user}  ${number}`,
        detail: [entry.function, entry.status, entry.subsystem].filter(text => text !== "").join("  ·  "),
        job: entry.job,
      });
    }
  }
  return items;
}

/** Choose an active job, or type its name. Returns NUMBER/USER/NAME, undefined = cancelled. */
export async function pick_job(list: () => Promise<ActiveJob[]>): Promise<string | undefined> {
  // The list opens at once and is filled later. If it can't be read, the name can still be typed.
  const items = list().then(
    jobs => [...job_items(jobs), { label: "", kind: vscode.QuickPickItemKind.Separator }, { label: "$(edit) Enter the job name..." }],
    (error: unknown): JobItem[] => [{
      label: "$(edit) Enter the job name...",
      detail: `The jobs can't be listed: ${error instanceof Error ? error.message : String(error)}`,
    }]);
  const picked = await vscode.window.showQuickPick<JobItem>(items, {
    title: "Job to debug",
    placeHolder: "Device, user or program",
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });
  if (!picked || picked.job)
    return picked?.job;

  const typed = await vscode.window.showInputBox({
    title: "Job",
    prompt: "NUMBER/USER/NAME of the active job. In a 5250 session, DSPJOB shows it.",
    ignoreFocusOut: true,
    validateInput: value => {
      try {
        job_name(value);
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
  return typed && job_name(typed);
}
