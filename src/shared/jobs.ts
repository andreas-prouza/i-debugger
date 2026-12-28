/** The list of jobs to attach to */

import { job_name, qualified_name } from "./names";

export interface ActiveJob {
  /** NUMBER/USER/NAME */
  job: string;
  interactive: boolean;
  status: string;
  subsystem: string;
  /** For example "PGM-ORDERS" */
  function: string;
  /** It waits for the answer to this message, if it could be read */
  message?: string;
}

/** An own program or service program in the call stack of a job */
export interface CalledProgram {
  /** LIBRARY/PROGRAM */
  name: string;
  is_service_program: boolean;
  /** Its last call: empty for OPM programs */
  procedure: string;
  /** Empty if IBM i doesn't tell it */
  statement: string;
}

/** Internal field of a debug configuration: the job waits for the answer to this message, which can be unknown (empty) */
export const WAITS_FOR = "__waitsFor";

/** STRDBG accepts so many programs, and as many service programs */
const MAX_PROGRAMS = 20;

/** The other programs of a call stack for the debug configuration. If there are too many, the last called ones */
export function other_programs(called: CalledProgram[], program: string): { additionalPrograms?: string[], servicePrograms?: string[] } {
  const names = (is_wanted: boolean) => called.filter(({ is_service_program }) => is_service_program === is_wanted).map(({ name }) => name);
  const programs = names(false).filter(name => name !== program.trim().toUpperCase()).slice(0, MAX_PROGRAMS - 1);
  const service_programs = names(true).slice(0, MAX_PROGRAMS);
  return { ...programs.length > 0 && { additionalPrograms: programs }, ...service_programs.length > 0 && { servicePrograms: service_programs } };
}

/** The job waits for the answer to a message */
export function is_waiting({ status }: Pick<ActiveJob, "status">): boolean {
  return status === "MSGW";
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

/** The message that a waiting job has sent, with its ID */
export function waiting_message_sql(job: string): string {
  return `SELECT MESSAGE_ID, MESSAGE_TEXT FROM TABLE(QSYS2.JOBLOG_INFO('${job_name(job)}'))`
    + " WHERE MESSAGE_TYPE IN ('SENDER', 'INQUIRY') ORDER BY ORDINAL_POSITION DESC FETCH FIRST ROW ONLY";
}

export function waiting_message(rows: Record<string, unknown>[]): string | undefined {
  const [id, message] = [rows[0]?.MESSAGE_ID, rows[0]?.MESSAGE_TEXT].map(value => String(value ?? "").trim());
  return [id, message].filter(part => part).join(": ") || undefined;
}

/**
 * The call stack of a job, the first call first. The libraries with Q belong to IBM i, except QGPL. If a program and a
 * service program have the same name, an entry has two rows.
 */
export function call_stack_sql(job: string): string {
  return "SELECT S.ORDINAL_POSITION, S.ENTRY_TYPE, S.PROGRAM_LIBRARY_NAME, S.PROGRAM_NAME, S.PROCEDURE_NAME, S.STATEMENT_IDENTIFIERS, O.OBJTYPE"
    + ` FROM TABLE(QSYS2.STACK_INFO('${job_name(job)}')) S`
    + " LEFT JOIN LATERAL (SELECT OBJTYPE FROM TABLE(QSYS2.OBJECT_STATISTICS(S.PROGRAM_LIBRARY_NAME, '*PGM *SRVPGM', S.PROGRAM_NAME)) X) O ON 1 = 1"
    + " WHERE S.PROGRAM_LIBRARY_NAME NOT LIKE 'Q%' OR S.PROGRAM_LIBRARY_NAME = 'QGPL' ORDER BY S.ORDINAL_POSITION";
}

/** The own programs of a call stack, each one once and the active one first */
export function to_called_programs(rows: Record<string, unknown>[]): CalledProgram[] {
  const text = (value: unknown) => String(value ?? "").trim();
  const entries = new Map<string, { name: string, procedure: string, statement: string, is_opm: boolean, types: string[] }>();
  for (const row of rows) {
    const position = text(row.ORDINAL_POSITION);
    let name: string;
    try {
      name = qualified_name(`${text(row.PROGRAM_LIBRARY_NAME)}/${text(row.PROGRAM_NAME)}`, "The program");
    } catch {
      continue;
    }
    const entry = entries.get(position) ?? { name, procedure: text(row.PROCEDURE_NAME), is_opm: text(row.ENTRY_TYPE) === "OPM", types: [],
      statement: text(row.STATEMENT_IDENTIFIERS).split(/[\s,]+/)[0].replace(/^0+/, "") };
    entry.types.push(text(row.OBJTYPE));
    entries.set(position, entry);
  }

  const programs = new Map<string, CalledProgram>();
  let last = { name: "", is_program: false };
  for (const { name, procedure, statement, is_opm, types } of entries.values()) {
    // A call of an ILE program starts with its program entry procedure: _QRNP_PEP_ORDERS, _CL_PEP, _C_pep
    const starts_program = is_opm || /_pep(_|$)/i.test(procedure);
    const known = types.filter(type => type);
    const is_program = known.length === 1 ? known[0] === "*PGM" : starts_program || last.name === name && last.is_program;
    last = { name, is_program };
    if (known.length === 0 && !is_program)
      continue;
    // The later call replaces an earlier one, also in the order
    const key = `${name} ${is_program}`;
    programs.delete(key);
    programs.set(key, { name, is_service_program: !is_program, procedure: starts_program ? "" : procedure, statement });
  }
  return [...programs.values()].reverse();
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
