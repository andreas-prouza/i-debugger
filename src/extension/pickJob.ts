import * as vscode from "vscode";
import { ActiveJob, CalledProgram, is_waiting } from "../shared/jobs";
import { job_name } from "../shared/names";

/** If it isn't in the list, only its name is known */
export type PickedJob = Pick<ActiveJob, "job"> & Partial<ActiveJob>;

interface JobItem extends vscode.QuickPickItem {
  job?: ActiveJob;
}

interface ProgramItem extends vscode.QuickPickItem {
  program?: string;
}

function job_items(jobs: ActiveJob[]): JobItem[] {
  const items: JobItem[] = [];
  const groups: [string, (entry: ActiveJob) => boolean][] = [
    ["Waiting for an answer to a message", is_waiting],
    ["5250 sessions", entry => !is_waiting(entry) && entry.interactive],
    ["Batch jobs", entry => !is_waiting(entry) && !entry.interactive],
  ];
  for (const [label, is_in_group] of groups) {
    const group = jobs.filter(is_in_group);
    if (group.length > 0)
      items.push({ label, kind: vscode.QuickPickItemKind.Separator });
    for (const entry of group) {
      const [number, user, name] = entry.job.split("/");
      items.push({
        label: name,
        description: `${user}  ${number}`,
        detail: [entry.function, entry.status, entry.subsystem, entry.message ?? ""].filter(text => text !== "").join("  ·  "),
        job: entry,
      });
    }
  }
  return items;
}

/** For launch.json. Returns NUMBER/USER/NAME, undefined = cancelled */
export async function pick_job(list: () => Promise<ActiveJob[]>): Promise<string | undefined> {
  return (await pick_active_job(list))?.job;
}

/** Choose an active job, or type its name. Undefined = cancelled */
export async function pick_active_job(list: () => Promise<ActiveJob[]>): Promise<PickedJob | undefined> {
  // The list opens at once and is filled later. If it can't be read, the name can still be typed.
  let known: ActiveJob[] = [];
  const items = list().then(jobs => known = jobs).then(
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
  const job = typed && job_name(typed);
  return job ? known.find(entry => entry.job === job) ?? { job } : undefined;
}

/**
 * Choose a program of the call stack, the active one first. The others are debugged, too. Returns undefined if the user
 * has cancelled, and an empty text for another program.
 */
export async function pick_called_program(called: CalledProgram[], job: string, message?: string): Promise<string | undefined> {
  const programs = called.filter(({ is_service_program }) => !is_service_program);
  const items: ProgramItem[] = programs.map(entry => {
    const place = [entry.procedure && !entry.name.endsWith(`/${entry.procedure}`) ? `procedure ${entry.procedure}` : "", entry.statement ? `statement ${entry.statement}` : ""];
    return { label: entry.name, description: [entry === called[0] ? "active" : "", ...place].filter(text => text).join("  ·  "), program: entry.name };
  });
  const picked = await vscode.window.showQuickPick<ProgramItem>([...items, { label: "", kind: vscode.QuickPickItemKind.Separator }, { label: "$(edit) Enter another program..." }], {
    title: `Program to debug in ${job}`,
    placeHolder: message ?? "The call stack of the job, the active program first",
    ignoreFocusOut: true,
  });
  return picked && (picked.program ?? "");
}
