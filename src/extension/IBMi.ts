import * as vscode from "vscode";
import { ACTIVE_JOBS_SQL, ActiveJob, call_stack_sql, CalledProgram, Inquiry, inquiry_sql, is_waiting, lost_debugging_sql, possible_replies, Reply, reply_command, to_active_jobs, to_called_programs, to_inquiry,
  valid_replies_sql, waiting_message, waiting_message_sql } from "../shared/jobs";
import { host_check_command, host_state, host_state_sql, HostState, is_not_authorized } from "../shared/hostProgram";
import { find_job_name, host_command, object_name, qualified_name } from "../shared/names";
import { created_at, created_sql, ServiceEntryPoint } from "../shared/serviceEntry";
import { search_pattern } from "../shared/sourceMap";
import { SQL_EXTENSIONS } from "../shared/sqlSource";
import { JobRequest, SessionEnvironment } from "./DebugSession";
import { EntryHosts } from "./EntryHosts";
import { HostChannel } from "./HostClient";

/** The parts of the Code for IBM i API that are used here */
interface SshStream {
  write(data: string | Uint8Array): void;
  end(): void;
  on(event: "data", callback: (chunk: Buffer) => void): void;
  on(event: "close", callback: (code?: number | null) => void): void;
  stderr: { on(event: "data", callback: (chunk: Buffer) => void): void };
  close(): void;
}

interface Connection {
  client?: { connection?: { exec(command: string, callback: (error: Error | undefined, stream: SshStream) => void): void } | null };
  currentUser?: string;
  getConfig(): { libraryList: string[], currentLibrary: string, debugUpdateProductionFiles?: boolean };
  runSQL(statement: string): Promise<Record<string, unknown>[]>;
  runCL(command: string): Promise<{ success: boolean, error?: string, data: { id: string, text: string }[] }>;
}

interface CodeForIBMi {
  instance: { getConnection(): Connection | undefined };
}

/** The messages of the waiting jobs: milliseconds for all of them, and queries at the same time */
const MESSAGE_TIME = 2_000;
const MESSAGE_QUERIES = 4;

const CODE_FOR_IBMI = "halcyontechltd.code-for-ibmi";

async function get_connection(): Promise<Connection> {
  const extension = vscode.extensions.getExtension<CodeForIBMi>(CODE_FOR_IBMI);
  if (!extension)
    throw new Error("The extension Code for IBM i is not installed");
  const api = extension.isActive ? extension.exports : await extension.activate();
  const connection = api.instance.getConnection();
  if (!connection)
    throw new Error("Connect to an IBM i in Code for IBM i first");
  if (typeof connection.runCL !== "function")
    throw new Error("Code for IBM i 3 or later is needed");
  return connection;
}

export async function list_active_jobs(): Promise<ActiveJob[]> {
  const connection = await get_connection();
  const jobs = to_active_jobs(await connection.runSQL(ACTIVE_JOBS_SQL));
  // Each one is a query, and a job log can be very large. The list doesn't wait longer: then there is no text
  const waiting = jobs.filter(is_waiting);
  const read = async () => {
    for (let entry = waiting.shift(); entry; entry = waiting.shift())
      // The job log of another user can need more authority
      entry.message = await connection.runSQL(waiting_message_sql(entry.job)).then(waiting_message, () => undefined);
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(Array.from({ length: MESSAGE_QUERIES }, read)), new Promise(resolve => timer = setTimeout(resolve, MESSAGE_TIME))]);
  clearTimeout(timer);
  waiting.length = 0;
  return jobs;
}

/** The own programs in the call stack of a job, the active one first */
export async function list_called_programs(job: string): Promise<CalledProgram[]> {
  return to_called_programs(await (await get_connection()).runSQL(call_stack_sql(job)));
}

/** The message that a job waits for, with its possible answers */
export async function find_inquiry(job: string): Promise<{ inquiry: Inquiry, replies: Reply[] } | undefined> {
  const connection = await get_connection();
  const inquiry = to_inquiry(await connection.runSQL(inquiry_sql(job, false))) ?? to_inquiry(await connection.runSQL(inquiry_sql(job, true)));
  // Without authority to the message file, the answer can still be typed
  const rows = inquiry?.message_file ? await connection.runSQL(valid_replies_sql(inquiry)).catch(() => []) : [];
  return inquiry && { inquiry, replies: possible_replies(rows, inquiry.help) };
}

export async function send_reply(inquiry: Inquiry, reply: string): Promise<void> {
  const { success, error, data } = await (await get_connection()).runCL(reply_command(inquiry, reply));
  if (!success)
    throw new Error(`The answer was not sent. ${data.map(({ id, text }) => `${id}: ${text}`).join(" ") || error || ""}`.trim());
}

/** An entry of the Object Browser of Code for IBM i that was right-clicked */
export function browser_object(node: unknown): { name: string, is_service_program: boolean } | undefined {
  const { library, name, type } = (node as { object?: Record<string, unknown> } | undefined)?.object ?? {};
  const is_service_program = type === "*SRVPGM";
  if (type !== "*PGM" && !is_service_program)
    return undefined;
  return { name: qualified_name(`${library}/${name}`, "The object"), is_service_program };
}

/** When the program of each entry was created */
export async function get_created(entries: ServiceEntryPoint[]): Promise<(string | undefined)[]> {
  const rows = await (await get_connection()).runSQL(created_sql(entries));
  return entries.map(entry => created_at(rows, entry));
}

export function host_library(): string {
  return object_name(vscode.workspace.getConfiguration("i-debugger").get("hostLibrary", "IDEBUGGER"), "The host library");
}

export async function get_host_state(library: string, checksum: string): Promise<HostState> {
  const connection = await get_connection();
  const state = host_state(await connection.runSQL(host_state_sql(library)), checksum);
  if (state !== "missing" && state !== "other program")
    return state;
  const { data } = await connection.runCL(host_check_command(library));
  return is_not_authorized(data.map(({ id }) => id)) ? "no authority" : state;
}

export async function get_current_user(): Promise<string> {
  return (await get_connection()).currentUser ?? "";
}

async function open_channel(command: string): Promise<SshStream> {
  const ssh = (await get_connection()).client?.connection;
  if (!ssh)
    throw new Error("The SSH connection of Code for IBM i is not available");
  return new Promise((resolve, reject) => ssh.exec(command, (error, channel) => error ? reject(error) : resolve(channel)));
}

/** Runs a shell command, with a file as its input */
export async function run_shell(command: string, input?: Uint8Array): Promise<{ code: number, text: string }> {
  const stream = await open_channel(command);
  const chunks: Buffer[] = [];
  return new Promise(resolve => {
    stream.on("data", chunk => { chunks.push(chunk); });
    stream.stderr.on("data", chunk => { chunks.push(chunk); });
    stream.on("close", code => resolve({ code: code ?? -1, text: Buffer.concat(chunks).toString("utf8") }));
    if (input)
      stream.write(input);
    stream.end();
  });
}

/** They are all read to find a routine */
const MAX_SQL_FILES = 1000;

async function find_paths(pattern: string, limit?: number): Promise<string[]> {
  // Folders like .git or .obi contain copies and build results with the names of the sources
  const files = await vscode.workspace.findFiles(pattern, "{**/.*/**,**/node_modules/**}", limit);
  return files.map(uri => uri.scheme === "file" ? uri.fsPath : uri.toString());
}

/** Runs everything over the SSH connection of Code for IBM i: no own password, port or certificate */
export class IBMiEnvironment implements SessionEnvironment {
  constructor(private readonly output: vscode.LogOutputChannel,
    /** The debug views of a program are known, by their source references */
    readonly views_loaded: (references: number[]) => void,
    readonly session_number: number,
    readonly entry_hosts?: EntryHosts) { }

  log(text: string): void {
    this.output.debug(text);
  }

  async open_host(): Promise<HostChannel> {
    const command = host_command(host_library());
    this.output.info(command);
    const stream = await open_channel(command);
    return {
      write: data => stream.write(data),
      on_data: callback => stream.on("data", callback),
      on_error_data: callback => stream.stderr.on("data", callback),
      on_close: callback => stream.on("close", () => callback()),
      close: () => stream.close(),
    };
  }

  async submit_job(request: JobRequest): Promise<string> {
    const connection = await get_connection();
    const config = connection.getConfig();
    const queue = request.job_queue
      ?? qualified_name(vscode.workspace.getConfiguration("i-debugger").get("jobQueue", "QSYS/QUSRNOMAX"), "The job queue");
    const libraries = config.libraryList.map(library => object_name(library, "The library list")).join(" ");
    const current = config.currentLibrary ? object_name(config.currentLibrary, "The current library") : "*CRTDFT";
    const command = `SBMJOB CMD(${request.command}) JOB(${request.program.split("/")[1]}) JOBQ(${queue})`
      + ` HOLD(*YES) INLLIBL(${libraries || "*CURRENT"}) CURLIB(${current}) MSGQ(*USRPRF)`
      + (request.multi_threaded ? " ALWMLTTHD(*YES)" : "");

    this.output.info(command);
    const result = await connection.runCL(command);
    const texts = result.data.map(message => `${message.id}: ${message.text}`);
    const submitted = result.data.find(message => message.id === "CPC1221");
    const job = submitted && find_job_name(submitted.text);
    if (!result.success || !job)
      throw new Error(`The job could not be submitted. ${texts.join(" ") || result.error || ""}`.trim());
    return job;
  }

  find_files(host_file: string): Promise<string[]> {
    return find_paths(search_pattern(host_file));
  }

  find_sql_files(): Promise<string[]> {
    return find_paths(`**/*.{${SQL_EXTENSIONS.flatMap(extension => [extension, extension.toUpperCase()]).join(",")}}`, MAX_SQL_FILES);
  }

  async read_file(path: string): Promise<string> {
    // c: is a drive
    const uri = /^[A-Za-z][A-Za-z0-9+.-]+:/.test(path) ? vscode.Uri.parse(path) : vscode.Uri.file(path);
    const editor = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
    return editor ? editor.getText() : new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  }

  current_user(): Promise<string> {
    return get_current_user();
  }

  async update_production_files(): Promise<boolean> {
    return (await get_connection()).getConfig().debugUpdateProductionFiles === true;
  }

  async end_job(job: string): Promise<void> {
    await (await get_connection()).runCL(`ENDJOB JOB(${job}) OPTION(*IMMED)`);
  }

  async has_lost_debugging(job: string, seconds: number): Promise<boolean> {
    return (await (await get_connection()).runSQL(lost_debugging_sql(job, seconds))).length > 0;
  }
}
