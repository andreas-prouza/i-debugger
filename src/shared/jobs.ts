/** The list of jobs to attach to */

import { job_name } from "./names";

export interface ActiveJob {
  /** NUMBER/USER/NAME */
  job: string;
  interactive: boolean;
  status: string;
  subsystem: string;
  /** For example "PGM-ORDERS" */
  function: string;
}

const SYSTEM_SUBSYSTEMS = ["QCMN", "QHTTPSVR", "QSERVER", "QSPL", "QSYSWRK", "QUSRWRK"];

/** 5250 sessions and batch jobs of all users, without the jobs that belong to IBM i itself */
export const ACTIVE_JOBS_SQL = "SELECT JOB_NAME, JOB_TYPE, JOB_STATUS, SUBSYSTEM, FUNCTION_TYPE, FUNCTION"
  + " FROM TABLE(QSYS2.ACTIVE_JOB_INFO())"
  + " WHERE JOB_TYPE = 'INT' OR (JOB_TYPE = 'BCH' AND NOT (AUTHORIZATION_NAME LIKE 'Q%'"
  + ` AND SUBSYSTEM IN (${SYSTEM_SUBSYSTEMS.map(name => `'${name}'`).join(", ")})))`;

/** Rows if IBM i has ended the debugging of the job in this time: CPF1965, "This job is no longer being debugged" */
export function lost_debugging_sql(job: string, seconds: number): string {
  return `SELECT MESSAGE_ID FROM TABLE(QSYS2.JOBLOG_INFO('${job_name(job)}')) WHERE MESSAGE_ID = 'CPF1965'`
    + ` AND MESSAGE_TIMESTAMP > CURRENT TIMESTAMP - ${Math.ceil(seconds)} SECONDS FETCH FIRST ROW ONLY`;
}

/** 5250 sessions first, then batch jobs, the newest job number first. Rows without a valid job name are left out. */
export function to_active_jobs(rows: Record<string, unknown>[]): ActiveJob[] {
  const text = (value: unknown) => value === null || value === undefined ? "" : String(value).trim();
  const jobs: ActiveJob[] = [];
  for (const row of rows) {
    let job: string;
    try {
      job = job_name(text(row.JOB_NAME));
    } catch {
      continue;
    }
    jobs.push({
      job,
      interactive: text(row.JOB_TYPE) === "INT",
      status: text(row.JOB_STATUS),
      subsystem: text(row.SUBSYSTEM),
      function: [text(row.FUNCTION_TYPE), text(row.FUNCTION)].filter(part => part !== "").join("-"),
    });
  }
  return jobs.sort((a, b) => Number(b.interactive) - Number(a.interactive) || (a.job < b.job ? 1 : a.job > b.job ? -1 : 0));
}
