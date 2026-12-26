import * as vscode from "vscode";
import { ACTIVE_JOBS_SQL, ActiveJob, to_active_jobs } from "../shared/jobs";
import { host_state, host_state_sql, HostState } from "../shared/hostProgram";
import { find_job_name, host_command, object_name, qualified_name } from "../shared/names";
import { search_pattern } from "../shared/sourceMap";
import { JobRequest, SessionEnvironment } from "./DebugSession";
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
  getConfig(): { libraryList: string[], currentLibrary: string };
  runSQL(statement: string): Promise<Record<string, unknown>[]>;
  runCL(command: string): Promise<{ success: boolean, error?: string, data: { id: string, text: string }[] }>;
}

interface CodeForIBMi {
  instance: { getConnection(): Connection | undefined };
}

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
  return to_active_jobs(await (await get_connection()).runSQL(ACTIVE_JOBS_SQL));
}

export function host_library(): string {
  return object_name(vscode.workspace.getConfiguration("i-debugger").get("hostLibrary", "IDEBUGGER"), "The host library");
}

export async function get_host_state(library: string): Promise<HostState> {
  return host_state(await (await get_connection()).runSQL(host_state_sql(library)));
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

/** Runs everything over the SSH connection of Code for IBM i: no own password, port or certificate */
export class IBMiEnvironment implements SessionEnvironment {
  constructor(private readonly output: vscode.LogOutputChannel) { }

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

  async find_files(host_file: string): Promise<string[]> {
    // Folders like .git or .obi contain copies and build results with the names of the sources
    const files = await vscode.workspace.findFiles(search_pattern(host_file), "{**/.*/**,**/node_modules/**}");
    return files.map(uri => uri.scheme === "file" ? uri.fsPath : uri.toString());
  }

  current_user(): Promise<string> {
    return get_current_user();
  }

  async end_job(job: string): Promise<void> {
    await (await get_connection()).runCL(`ENDJOB JOB(${job}) OPTION(*IMMED)`);
  }
}
