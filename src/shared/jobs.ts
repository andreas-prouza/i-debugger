/** The list of jobs to attach to */

import { job_name, object_name, qualified_name } from "./names";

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

/** A message that waits for an answer */
export interface Inquiry {
  /** LIBRARY/QUEUE */
  queue: string;
  /** 8 hexadecimal digits */
  key: string;
  id: string;
  text: string;
  /** The explanation, with the formatting of IBM i (&N, &P, &B) */
  help: string;
  /** LIBRARY/FILE, empty if it is an immediate message */
  message_file: string;
}

/** A possible answer */
export interface Reply {
  value: string;
  /** Empty if the message doesn't explain it */
  meaning: string;
  is_default: boolean;
}

/** An answer can be so long */
export const MAX_REPLY = 132;

/**
 * The messages of a job that have no answer yet, the last one first. All message queues take three times as long as the
 * two where the message is in most cases: the one of the operator, and the one of the user.
 */
export function inquiry_sql(job: string, is_everywhere: boolean): string {
  const name = job_name(job);
  return "SELECT Q.MESSAGE_QUEUE_LIBRARY, Q.MESSAGE_QUEUE_NAME, HEX(Q.MESSAGE_KEY) AS MESSAGE_KEY, Q.MESSAGE_ID, Q.MESSAGE_TEXT,"
    + " Q.MESSAGE_SECOND_LEVEL_TEXT, Q.MESSAGE_FILE_LIBRARY, Q.MESSAGE_FILE_NAME FROM QSYS2.MESSAGE_QUEUE_INFO Q"
    + ` WHERE Q.MESSAGE_TYPE = 'INQUIRY' AND Q.FROM_JOB = '${name}'`
    + (is_everywhere ? "" : ` AND Q.MESSAGE_QUEUE_NAME IN ('QSYSOPR', '${name.split("/")[1]}')`)
    + " AND NOT EXISTS (SELECT 1 FROM QSYS2.MESSAGE_QUEUE_INFO R WHERE R.MESSAGE_QUEUE_LIBRARY = Q.MESSAGE_QUEUE_LIBRARY"
    + " AND R.MESSAGE_QUEUE_NAME = Q.MESSAGE_QUEUE_NAME AND R.MESSAGE_TYPE = 'REPLY' AND R.ASSOCIATED_MESSAGE_KEY = Q.MESSAGE_KEY)"
    + " ORDER BY Q.MESSAGE_TIMESTAMP DESC FETCH FIRST ROW ONLY";
}

export function to_inquiry(rows: Record<string, unknown>[]): Inquiry | undefined {
  if (rows.length === 0)
    return undefined;
  const text = (name: string) => String(rows[0][name] ?? "").trim();
  const key = text("MESSAGE_KEY").toUpperCase();
  if (!/^[0-9A-F]{8}$/.test(key))
    throw new Error(`The message has no valid key: ${JSON.stringify(key)}`);
  const file = `${text("MESSAGE_FILE_LIBRARY")}/${text("MESSAGE_FILE_NAME")}`;
  return {
    queue: qualified_name(`${text("MESSAGE_QUEUE_LIBRARY")}/${text("MESSAGE_QUEUE_NAME")}`, "The message queue"),
    key,
    id: text("MESSAGE_ID"),
    text: text("MESSAGE_TEXT"),
    help: text("MESSAGE_SECOND_LEVEL_TEXT"),
    message_file: text("MESSAGE_ID") && !file.startsWith("/") && !file.endsWith("/") ? qualified_name(file, "The message file") : "",
  };
}

/** The valid answers of a message description */
export function valid_replies_sql({ message_file, id }: Inquiry): string {
  const [library, file] = message_file.split("/");
  return "SELECT DEFAULT_REPLY, VALID_REPLY_VALUES FROM QSYS2.MESSAGE_FILE_DATA"
    + ` WHERE MESSAGE_FILE_LIBRARY = '${library}' AND MESSAGE_FILE = '${file}' AND MESSAGE_ID = '${object_name(id, "The message ID")}'`;
}

/** Each valid answer has 32 characters, with a separator after it */
const REPLY_WIDTH = 33;

/** The answers of the message description, or those that the message explains: "&B C -- Cancel." */
export function possible_replies(rows: Record<string, unknown>[], help: string): Reply[] {
  const meanings = new Map<string, string>();
  for (const [, value, meaning] of help.matchAll(/&B\s*(\S{1,32})\s+--\s+(.*?)\s*(?=&[NPB]\s|$)/gs))
    meanings.set(value, meaning.replace(/\s+/g, " "));
  const valid = String(rows[0]?.VALID_REPLY_VALUES ?? "");
  const values: string[] = [];
  for (let start = 0; start < valid.length; start += REPLY_WIDTH)
    values.push(valid.slice(start, start + REPLY_WIDTH - 1).trim());
  const found = values.filter(value => value);
  const preset = String(rows[0]?.DEFAULT_REPLY ?? "").trim();
  return [...new Set(found.length > 0 ? found : meanings.keys())].map(value =>
    ({ value, meaning: meanings.get(value) ?? "", is_default: value === preset }));
}

/** Error text for an answer that the user types, or undefined */
export function reply_problem(reply: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  return reply.trim() === "" ? "Enter an answer" : reply.length > MAX_REPLY ? `Not more than ${MAX_REPLY} characters` : /[\x00-\x1f\x7f]/.test(reply) ? "Not in several lines" : undefined;
}

/** RMV(*NO): the message and the answer stay in the message queue, as with WRKMSG */
export function reply_command({ queue, key }: Inquiry, reply: string): string {
  const problem = reply_problem(reply);
  if (problem)
    throw new Error(problem);
  return `SNDRPY MSGKEY(X'${key}') MSGQ(${queue}) RPY('${reply.replace(/'/g, "''")}') RMV(*NO)`;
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
