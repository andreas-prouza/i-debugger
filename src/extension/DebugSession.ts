import { HostChannel, HostClient, HostError } from "./HostClient";
import { check_sql_quotes, Condition, debugger_condition, host_hit_condition, is_assignment, is_c, is_own_check, null_operands, parse_condition, parse_hit_condition } from "../shared/condition";
import { blocks_at, check_sql_names, listing_ccsids, listing_variables, mark_nearest, resolve_sql_names, sql_condition, SqlVariable, sql_variables } from "../shared/sqlRoutine";
import { is_embedded_sql, is_only_keyword, is_sql_path, RoutineLines, SqlFile, SqlRoutine, view_routine } from "../shared/sqlSource";
import { WAITS_FOR } from "../shared/jobs";
import { ccsid_number, job_name, object_name, qualified_name, qualified_names } from "../shared/names";
import { parse_stop, StopInfo, StopReason } from "../shared/protocol";
import { best_local_file, file_to_view, find_debug_view, is_full_match, is_only_in, is_precompiler_source, is_same_file, is_same_source, match_score, member_or_path, next_reference, Segment, source_name, source_reference, view_to_file } from "../shared/sourceMap";
import { start_watches, StartWatch, string_list } from "../shared/profiles";
import { EntryHosts, EntryPoint, find_entry } from "./EntryHosts";
import { completions, is_hover_name, log_text, PartialValueError, shown_value } from "../shared/variables";
import { EntryProcedure, Frame, frame_position, SessionContext } from "./sessionTypes";
import { cached, forget_pending, NULL_NEEDS_SQL, Variables } from "./Variables";
import { Watches } from "./Watches";

/**
 * Debug adapter: translates the Debug Adapter Protocol of VS Code into commands for the host program.
 * Doesn't use the vscode module, so it can be tested in plain Node.
 */

export interface DapMessage {
  seq: number;
  type: string;
}

export interface DapRequest extends DapMessage {
  command: string;
  arguments?: Record<string, unknown>;
}

export interface DapSource {
  name?: string;
  path?: string;
  sourceReference?: number;
  origin?: string;
}

export interface JobRequest {
  program: string;
  command: string;
  job_queue?: string;
  /** The job may start threads */
  multi_threaded: boolean;
}

/** What the debug adapter needs from its surroundings */
export interface SessionEnvironment {
  /** Start the host program */
  open_host(): Promise<HostChannel>;
  /** Submit a held batch job and return its qualified name */
  submit_job(request: JobRequest): Promise<string>;
  end_job(job: string): Promise<void>;
  /** Has IBM i ended the debugging of the job in the last seconds? It only tells that in the job log */
  has_lost_debugging(job: string, seconds: number): Promise<boolean>;
  /** Milliseconds until the first question for it, see watch_over */
  lost_check?: number;
  /** User profile of the connection */
  current_user(): Promise<string>;
  /** Setting of the connection: can a debugged program change files in production libraries? */
  update_production_files(): Promise<boolean>;
  /** Files in VS Code that have the name of this source: LIBRARY/FILE/MEMBER or an IFS path */
  find_files(host_file: string): Promise<string[]>;
  /** SQL files in VS Code. Only their text tells which routines they have */
  find_sql_files(): Promise<string[]>;
  /** Text of a file in VS Code, as it is in the editor if it is open */
  read_file(path: string): Promise<string>;
  /** The host programs that wait for service entry points. All sessions can share them */
  entry_hosts?: EntryHosts;
  /** Another number for every session that can be active at the same time, see source_reference */
  session_number?: number;
  /**
   * The debug views are known, with their numbers for VS Code. Called before VS Code sends its breakpoints, and
   * again if the program stops in one that isn't in the debug configuration
   */
  views_loaded?(references: number[]): void;
  log(text: string): void;
}

interface View {
  index: number;
  /** Number for VS Code, see source_reference */
  reference: number;
  program: string;
  library: string;
  /** *PGM or *SRVPGM */
  program_type: string;
  module: string;
  type: string;
  description: string;
  /** Usual file extension, for example rpgle. Empty if the host program doesn't know the language */
  language: string;
  is_opm: boolean;
}

interface Breakpoint {
  view: number;
  line: number;
  /** Line of the statement view. IBM i has one breakpoint per statement, for all views of the module. */
  statement: number;
  /** What the user has entered */
  text: string;
  /** The same for IBM i. Empty: there is none, or IBM i can't check it */
  condition: string;
  /** The same for the extension. Undefined: it can't check it */
  check?: Condition;
  /**
   * In C, IBM i compares some types in a wrong way without an error, and nobody knows the types before the program stops
   * there. So the extension checks the condition until the first stop, and then IBM i gets this one if it can check it.
   */
  untested?: string;
  hit?: (hits: number) => boolean;
  /** The same for the host program */
  host_hit?: string;
  hits: number;
  /** The host program counts the hits and only reports a stop if the hit count is met */
  is_counted: boolean;
  /** Text of a log point: the program goes on */
  log?: string;
  /** Not of the user: the watches of the debug configuration are set here */
  is_start?: boolean;
  /** The same: those of this procedure, when it is called. Empty: the main procedure */
  procedure?: string;
  /** It is at the first statement of the procedure, because the language has none for the call itself: C */
  is_loop?: boolean;
  /** The host program sets these watches by itself, so it doesn't tell these stops */
  is_quiet?: boolean;
  /** How often the program has stopped there */
  passes?: number;
  /** The same in OPM CL: the watches can only be set at the first statement with code, so a breakpoint is set there */
  first?: { view: number, line: number };
  /** ... which is removed when the program comes to it: it can be in a loop */
  is_once?: boolean;
  /** Not of the user either, see renew_watches */
  is_renewal?: boolean;
  /** Not of the user either: stopOnEntry of the debug configuration */
  is_entry?: boolean;
  /** What the user has entered. If VS Code sends it again, the hits are kept */
  key: string;
}

/** What the listing of an SQL routine tells */
interface SqlListing {
  variables: SqlVariable[] | undefined;
  /** See listing_ccsids */
  ccsids: Map<string, number>;
}

interface BreakpointOptions {
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
}

/** View and file of a source. Sure: all folders are the same, not only the name */
interface SourceTarget {
  view: number;
  file: string;
  is_sure: boolean;
  /** The file of the user has other lines */
  lines?: RoutineLines;
}

/** File in VS Code for a file of a debug view */
interface ClientSource {
  path: string;
  /** It has other lines */
  lines?: RoutineLines;
}

type WaitingBreakpoint = { id: number, line: number } & BreakpointOptions;

interface BreakpointState {
  id?: number;
  verified: boolean;
  line: number;
  message?: string;
}

/** Breakpoints of a source that belongs to none of the known programs, or it isn't sure that it is the right source */
interface WaitingSource {
  source: DapSource;
  /** Where its breakpoints are for now. Undefined: they are not set yet */
  target?: SourceTarget;
  /** Its SQL routines. They can belong to several programs */
  routines?: SqlFile;
  breakpoints: WaitingBreakpoint[];
}

interface FunctionBreakpoint {
  id: number;
  name: string;
  options: BreakpointOptions;
  /** View and line of the procedures of this name that have it */
  positions: Set<string>;
}

/** A debug view, or its text although there is a local file */
interface ChosenView {
  view: number;
  as_text: boolean;
}

/** A debug view the user can choose for a module */
export interface DebugViewChoice {
  view: number;
  as_text: boolean;
  module: string;
  description: string;
  is_current: boolean;
}

/** Wait for a call: the first job that comes to this procedure is debugged */
interface ServiceEntry {
  type: "*PGM" | "*SRVPGM";
  program: string;
  procedure: string;
  user: string;
  condition: Condition | undefined;
  condition_text: string;
}

const START_TIMEOUT = 20_000;
const WAIT_NOTICE = 10_000;
/** Milliseconds until the first look into the job log and the longest time between two of them, see watch_over */
const LOST_CHECK = 5_000;
const LOST_CHECK_LIMIT = 60_000;
/** Steps at the start of an SQL routine until its parameters have values. Seen: 10 to 15 */
const PARAMETER_STEPS = 200;
/** Milliseconds for the search of called programs, in the whole session. It can delay the start */
const SEARCH_TIME = 4_000;
/** Names for the views of OPM programs. IBM i has no description for them */
const OPM_VIEWS: Record<string, string> = { "*TEXT": "Source View", "*LISTING": "Listing View" };

/** Keys for the lists of breakpoints that belong to no source */
const FUNCTION_BREAKPOINTS = "function";
const NO_CODE = "There is no code at or after this line";
const UNKNOWN_SOURCE = "This source is not part of the debugged programs or their service programs. Add its program to the debug configuration. Otherwise, the breakpoint is only set after the first stop in it.";
const START_BREAKPOINTS = "start";
const WATCH_BREAKPOINTS = "watch";
const ENTRY_BREAKPOINTS = "entry";
/** For the host program: all procedures */
const ALL_PROCEDURES = "*";
/** A hit count that is never met: the host program lets the job go on by itself */
const NEVER = "< 0";
/** At the first statement of a C function, it can be in a loop. After so many stops, it is removed */
const RENEWAL_LIMIT = "= 2000";
/** The same if a variable can't be watched there. The extension tries it again at each stop, which takes about 0.3 seconds */
const PASS_LIMIT = 20;
/** VS Code uses the same numbers for watches, and those start with 1 */
const FIRST_BREAKPOINT_ID = 100_000;

/** Where a breakpoint stops the program when a procedure is called */
interface CallPosition {
  view: number;
  line: number;
  /** The language has no statement for the call, so it is the first statement. In a loop, the program can come to it very often */
  is_loop: boolean;
  /** The first statement with code */
  first: { view: number, line: number };
}

/** A row of ENTRY */
function call_position([view, line, , , call_view, call_line]: string[]): CallPosition {
  const first = { view: Number(view), line: Number(line) };
  return call_line ? { view: Number(call_view), line: Number(call_line), is_loop: false, first } : { ...first, is_loop: true, first };
}

function entry_key({ module, name }: EntryProcedure): string {
  return `${module}|${name}`;
}

/** Event for the extension, not part of DAP: the job waits for the answer to a message */
export const JOB_WAITS = "i-debugger.waits";
/** The source of a view can't be read: a stream file, a member (both seen on 7.5), and an OPM program. Also if it is only a copybook */
const SOURCE_GONE = ["CPF9598", "CPF9565", "CPF9588"];

export class DebugSession {
  private seq = 1;
  private host: HostClient | undefined;
  private job = "";
  private own_job = false;
  private attached = false;
  private ended = false;
  private terminated = false;
  /** The session is being ended: a host program that is just starting must not be used any more */
  private closing = false;

  private views: View[] = [];
  /** The same by their index, and those with a text by module, see module_views. There can be thousands */
  private readonly views_by_index = new Map<number, View>();
  private readonly views_by_module = new Map<string, View[]>();
  /** Views the user has chosen, by module */
  private readonly chosen_views = new Map<string, ChosenView>();
  /** The one of the debug configuration, for example "listing" */
  private default_view = "";
  private is_default_view_missing = false;
  private readonly segments = new Map<number, Promise<Segment[]>>();
  /** For a file of a view: from a breakpoint in it, or found by its name. The key has the view and the file */
  private readonly client_sources = new Map<string, ClientSource>();
  private readonly searches = new Map<string, Promise<void>>();
  private readonly breakpoints = new Map<string, Breakpoint[]>();
  private breakpoint_queue: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private breakpoint_id = FIRST_BREAKPOINT_ID;
  /** They are set or moved as soon as the program is known. The key is the one of the list in breakpoints */
  private readonly waiting_sources = new Map<string, WaitingSource>();
  private function_breakpoints: FunctionBreakpoint[] = [];
  /** The service programs that the known programs are bound to are known, too */
  private is_bound_known = false;
  /** The same for the programs that they call */
  private is_called_known = false;
  /** Milliseconds that are left to search them */
  private search_time = SEARCH_TIME;
  /** While a job with watches runs, see watch_over */
  private lost_timer: NodeJS.Timeout | undefined;
  private attached_at = 0;
  /** Number of stops so far */
  private stops = 0;
  /** The user has changed it since the start, 0 = that of the job */
  changed_ccsid: number | undefined;

  private stop: StopInfo | undefined;
  /** Call stacks of the threads since the last stop */
  private readonly stacks = new Map<string, Promise<Frame[]>>();
  /** All entries of these call stacks. The number for VS Code is the index + 1. */
  private frames: Frame[] = [];
  /** IDs of the threads. The number for VS Code is the index + 1. */
  private readonly thread_ids: string[] = [];
  private threads: { id: number, name: string }[] = [];
  private readonly variables: Variables;
  private readonly sql_modules = new Map<string, Promise<SqlListing | undefined>>();
  /** The lines of the debug views that were needed so far */
  private readonly texts = new Map<number, Promise<string[]>>();
  /** Views whose source IBM i can't read any more, see needed_listing */
  private readonly unreadable = new Set<number>();
  /** The same for some lines of a view: those of a copybook, for example */
  private readonly missing = new Map<number, Set<number>>();
  /** Files with other statements than their routine: the message comes once */
  private readonly changed_files = new Set<string>();
  private readonly watches: Watches;
  private can_invalidate = false;
  /** The user has chosen Pause, and the program has not stopped since then */
  private is_pause_wanted = false;
  /** The requests for it that have no answer yet */
  private readonly pauses: (() => void)[] = [];
  /** Until the next command of the user. The host program needs the breakpoints of the caller for it, without their conditions */
  private is_step_out = false;
  /** A step in the source of an SQL routine: OVER or INTO. Undefined for all other steps */
  private sql_step: string | undefined;
  /** Breakpoints that were removed since the last stop. The program can have stopped there before that */
  private replaced: Breakpoint[] = [];
  /** It is sent to IBM i, but there is no answer yet */
  private adding: Breakpoint | undefined;
  /** stopOnAttach of the debug configuration: show at once where an active job is */
  private stop_on_attach = false;
  /** stopOnEntry of the debug configuration. Undefined: only if the user has set nothing else that stops the program */
  private stop_on_entry: boolean | undefined;
  /** The program has not stopped at its first statement yet */
  private is_entry_wanted = false;
  /** For the watches of the debug configuration. Undefined: IBM i doesn't tell it */
  private main_procedure: EntryProcedure | undefined;
  /** Procedures that have a breakpoint for renew_watches */
  private renewed = "";
  private is_renewal_told = false;
  /** At least once. Before that, VS Code doesn't ask for its watches */
  has_stopped = false;
  /** What VS Code has in its Watch view: it evaluates these expressions at every stop */
  private vscode_watch = new Set<string>();
  private is_new_stop = true;

  /** The second host program that catches a job at a service entry point */
  private catcher: EntryPoint | undefined;
  private readonly entry_hosts: EntryHosts;
  private entry: ServiceEntry | undefined;
  /** Takes the first stop of a caught job, undefined = the job is gone */
  private entry_stopped: ((stop: StopInfo | undefined) => void) | undefined;
  /** Host program of a job that didn't meet the condition */
  private detached: HostClient | undefined;
  private attach_arguments: string[] = [];
  private caught!: Promise<string>;
  private set_caught!: (job: string) => void;
  private ready!: Promise<void>;
  private set_ready!: () => void;
  private set_failed!: (error: Error) => void;

  constructor(private readonly env: SessionEnvironment, private readonly send: (message: DapMessage) => void) {
    const context: SessionContext = {
      request: (command, args) => this.request(command, args),
      event: (event, body) => this.event(event, body),
      output: text => this.output(text),
      log: text => this.env.log(text),
      language: view => this.language(view),
      module_key: view => this.module_key(view),
      is_source: view => this.views.some(({ index, type }) => index === view && type === "*TEXT"),
      entry_procedure: frame => this.entry_procedure(frame),
      sql_blocks: (view, line) => this.sql_blocks(view, line),
      sql_ccsids: async view => (await this.sql_listing(view))?.ccsids ?? new Map(),
    };
    this.entry_hosts = env.entry_hosts ?? new EntryHosts(() => this.env.open_host(), text => this.env.log(`(service entry point) ${text}`));
    this.variables = new Variables(context);
    this.watches = new Watches(context, this.variables);
    this.expect_ready();
  }

  private expect_ready(): void {
    this.ready = new Promise((resolve, reject) => {
      this.set_ready = resolve;
      this.set_failed = reject;
    });
    this.ready.catch(() => undefined);
  }

  async handle(message: DapMessage): Promise<void> {
    if (message.type !== "request")
      return;
    const request = message as DapRequest;
    try {
      const body = await this.run(request.command, request.arguments ?? {});
      this.respond(request, true, body);
      if (this.entry && this.catcher && request.command === "attach")
        void this.debug_caught_job(this.entry, this.catcher);
      else if (request.command === "launch" || request.command === "attach")
        this.event("initialized");
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.env.log(`${request.command}: ${text}`);
      this.respond(request, false, { error: { id: 1, format: text, showUser: request.command !== "evaluate" } }, text);
      if (request.command === "launch" || request.command === "attach")
        await this.close_host(true);
    }
  }

  get watched_expressions(): string[] {
    return [...this.vscode_watch];
  }

  get saved_watches(): StartWatch[] {
    return this.watches.saved;
  }

  dispose(): void {
    this.closing = true;
    clearTimeout(this.lost_timer);
    void this.catcher?.close();
    this.host?.close();
  }

  private async run(command: string, args: Record<string, unknown>): Promise<unknown> {
    if (command === "launch" || command === "attach") {
      this.variables.watched = string_list(args.watch);
      this.watches.start = start_watches(args.breakOnChange);
      this.default_view = typeof args.debugView === "string" ? args.debugView.trim() : "";
      this.stop_on_attach = args.stopOnAttach === true || args[WAITS_FOR] !== undefined;
      this.stop_on_entry = typeof args.stopOnEntry === "boolean" ? args.stopOnEntry : undefined;
    }
    switch (command) {
      case "initialize":
        this.can_invalidate = args.supportsInvalidatedEvent === true;
        return {
          supportsConfigurationDoneRequest: true,
          supportsEvaluateForHovers: true,
          supportTerminateDebuggee: true,
          supportsConditionalBreakpoints: true,
          supportsSetVariable: true,
          supportsDataBreakpoints: true,
          supportsLogPoints: true,
          supportsHitConditionalBreakpoints: true,
          supportsFunctionBreakpoints: true,
          supportsClipboardContext: true,
          supportsCompletionsRequest: true,
          completionTriggerCharacters: ["."],
        };
      case "launch":
        return this.launch(args);
      case "attach":
        return this.attach(args);
      case "setBreakpoints":
        return this.set_breakpoints(args);
      case "setFunctionBreakpoints":
        return this.in_queue(() => this.change_stops(() => this.replace_function_breakpoints(args)));
      case "dataBreakpointInfo":
        return this.watch_info(args);
      case "setDataBreakpoints":
        return this.in_queue(() => this.change_stops(async () => {
          const result = await this.watches.replace(args);
          await this.renew_watches();
          return result;
        }));
      case "setExceptionBreakpoints":
        return {};
      case "configurationDone":
        return this.start_program();
      case "threads":
        return { threads: await this.list_threads() };
      case "stackTrace":
        return this.stack_trace(args);
      case "scopes":
        return this.variables.scopes(await this.frame(args.frameId));
      case "variables":
        return { variables: await this.variables.variables(args) };
      case "setVariable":
        return this.variables.set_variable(args);
      case "source":
        return this.source(args);
      case "evaluate":
        return this.evaluate(args);
      case "completions":
        return this.completions(args);
      // Not part of DAP: requests of the command "Switch Debug View"
      case "debugViews":
        return { views: await this.list_debug_views(args) };
      case "selectDebugView":
        return this.select_debug_view(args);
      // ... and of "Change CCSID"
      case "changeCcsid":
        return this.change_ccsid(args.ccsid);
      // ... and of "Answer Message"
      case "job":
        return { job: this.job };
      case "continue":
        this.is_step_out = false;
        this.sql_step = undefined;
        this.forget_stop();
        await this.request("GO");
        return { allThreadsContinued: true };
      case "next":
      case "stepIn":
      case "stepOut":
        this.is_step_out = command === "stepOut";
        return this.step(command === "next" ? "OVER" : command === "stepIn" ? "INTO" : "OUT", this.thread(args));
      case "pause":
        await this.pause();
        return undefined;
      case "disconnect":
        // At "Restart", VS Code always wants to end the program. But a job that wasn't started here must run on
        await this.close_host(args.terminateDebuggee === undefined || args.restart === true ? this.own_job : args.terminateDebuggee === true);
        return undefined;
      default:
        throw new Error(`Not supported: ${command}`);
    }
  }

  // ---- Start and end ----

  private async launch(args: Record<string, unknown>): Promise<void> {
    const program = qualified_name(args.program, "program");
    const command = typeof args.command === "string" && args.command.trim() ? args.command.trim() : `CALL PGM(${program})`;
    const job_queue = args.jobQueue ? qualified_name(args.jobQueue, "jobQueue") : undefined;

    const attach_fields = await this.attach_fields(program, args);
    await this.open_host();
    this.job = job_name(await this.env.submit_job({ program, command, job_queue, multi_threaded: args.multiThreaded === true }));
    this.own_job = true;
    await this.attach_to_job(true, attach_fields);
  }

  private async attach(args: Record<string, unknown>): Promise<void> {
    if (args.serviceEntryPoint)
      return this.start_service_entry(args);
    const program = qualified_name(args.program, "program");
    const job = job_name(args.job);
    const attach_fields = await this.attach_fields(program, args);
    await this.open_host();
    this.job = job;
    await this.attach_to_job(false, attach_fields);
  }

  private async attach_fields(program: string, args: Record<string, unknown>, service_program?: string): Promise<string[]> {
    const list = (...names: string[]) => [...new Set(names)].filter(name => name).join(",");
    const others = [
      list(program, ...qualified_names(args.additionalPrograms, "additionalPrograms")),
      list(service_program ?? "", ...qualified_names(args.servicePrograms, "servicePrograms")),
      ccsid_number(args.ccsid),
    ];
    // Not put into the configuration: a profile that is saved from this session still follows the connection
    const is_default = args.updateProductionFiles === undefined;
    const can_update = is_default ? await this.env.update_production_files() : args.updateProductionFiles === true;
    if (is_default && can_update)
      this.output("The program can change files in production libraries: \"Update production files\" is on in the connection settings of Code for IBM i. "
        + "To prevent it, add \"updateProductionFiles\": false to launch.json. If you have started a debug profile, change it with \"Edit Debug Profile\".\n");
    return [can_update ? "1" : "0", ...others];
  }

  private async open_channel(): Promise<HostChannel> {
    const channel = await this.env.open_host();
    if (this.closing) {
      channel.close();
      throw new Error("The debug session has ended");
    }
    return channel;
  }

  private async open_host(): Promise<void> {
    const channel = await this.open_channel();
    const host: HostClient = new HostClient(channel, (name, fields) => {
      if (host === this.host)
        this.host_event(name, fields);
    }, text => this.env.log(text));
    this.host = host;
    void host.closed.then(() => {
      if (host === this.detached)
        return;
      if (this.entry_stopped && this.ended)
        this.entry_stopped(undefined);      // The job has ended while waiting for the condition
      else
        this.host_closed();
    });
    await host.request("HELLO", [], START_TIMEOUT);
  }

  private async pause(): Promise<void> {
    this.is_pause_wanted = true;
    // If the program is at a breakpoint at this moment, the answer only comes after it goes on
    await Promise.race([this.request("PAUSE"), new Promise<void>(resolve => this.pauses.push(resolve))]);
  }

  /** VS Code has sent all breakpoints */
  private async start_program(): Promise<void> {
    // At a service entry point, the program is already at its first statement
    if (this.entry) {
      if (this.stop)
        setImmediate(stop => this.stopped(stop), this.stop);
      return;
    }
    const prepared = this.in_queue(() => this.prepare_entry());
    if (!this.own_job) {
      // The program is running and can stop at any time, so don't wait for an answer
      prepared.catch(error => this.env.log(`First statement: ${error}`));
      if (this.stop_on_attach && !this.stop)
        this.pause().catch(error => this.output(`The job could not be stopped. ${error instanceof Error ? error.message : String(error)}\n`));
      return;
    }
    await prepared;
    await this.request("GO");
  }

  /**
   * Stop at the first statement of the program, like STRDBG shows the source before the program is called. Without
   * a breakpoint, this is the only way to see the source of a program that is not in VS Code.
   */
  private async prepare_entry(): Promise<void> {
    const is_automatic = this.stop_on_entry === undefined;
    const has_text = this.views.some(({ type }) => type === "*TEXT" || type === "*LISTING");
    if (this.stop_on_entry === false || is_automatic && (!has_text || this.stop_on_attach || this.has_own_stops()))
      return;
    this.is_entry_wanted = true;
    const list = this.breakpoint_list(ENTRY_BREAKPOINTS);
    try {
      const add = ([view, line]: string[]) => this.add_breakpoint(list, [], Number(view), Number(line), {}, { is_entry: true });
      const positions = await this.entry_positions();
      // There can be hundreds. The own job is not running yet, so it can't stop while they are set
      if (this.own_job) {
        const refused = (await Promise.allSettled(positions.map(add))).find(({ status }) => status === "rejected");
        if (refused)
          throw (refused as PromiseRejectedResult).reason;
      }
      for (const position of this.own_job ? [] : positions)
        if (this.is_entry_wanted)
          await add(position);
    } catch (error) {
      if (!this.host || this.closing || this.ended)
        return;
      const text = error instanceof Error ? error.message : String(error);
      this.output(`${list.length > 0 ? "Not all procedures of the program can have a breakpoint for the first stop." : "The program can't stop at its first statement."} ${text}\n`);
    }
    if (is_automatic && list.length > 0)
      this.output(`No breakpoint is set, so the program stops at its first statement${this.own_job ? "" : " when it is called"}. Set breakpoints in the source that is shown there. `
        + "To switch this off, add \"stopOnEntry\": false to launch.json, or change it with \"Edit Debug Profile\".\n");
  }

  /** Has the user set something that stops the program? The breakpoints of other sources are not in these lists */
  private has_own_stops(): boolean {
    return this.watches.start.length > 0 || this.watches.is_active
      || [...this.breakpoints].some(([key, list]) => ![START_BREAKPOINTS, WATCH_BREAKPOINTS, ENTRY_BREAKPOINTS].includes(key) && list.length > 0);
  }

  /** The user changes breakpoints. With an own one, the program doesn't have to stop at its first statement any more */
  private async change_stops(action: () => Promise<unknown>): Promise<unknown> {
    const result = await action();
    if (this.is_entry_wanted && this.stop_on_entry === undefined && this.has_own_stops()) {
      this.is_entry_wanted = false;
      await this.clear_entry();
    }
    return result;
  }

  private async clear_entry(): Promise<void> {
    const list = this.breakpoint_list(ENTRY_BREAKPOINTS);
    // All at once, except where another breakpoint has to stay
    await Promise.allSettled(list.filter(({ view, statement }) => this.at_statement(view, statement).length === 1).map(async breakpoint => {
      await this.request("CLEAR", [breakpoint.view, breakpoint.line]);
      list.splice(list.indexOf(breakpoint), 1);
      this.replaced.push(breakpoint);
    }));
    await this.clear_breakpoints(ENTRY_BREAKPOINTS);
  }

  /** The first statement of the main procedure. If IBM i doesn't tell which one it is: those of all, the first call counts */
  private async entry_positions(): Promise<string[][]> {
    const rows = await this.request("ENTRY", [""]).then(({ fields }) => [fields], async error => {
      if (!(error instanceof HostError))
        throw error;
      return (await this.request("ENTRY", [ALL_PROCEDURES])).data;
    });
    await this.load_added_views(rows);
    return rows;
  }

  /** The program has stopped at its first statement: that was the only time */
  private async leave_entry(): Promise<void> {
    this.is_entry_wanted = false;
    const is_idle = this.queued === 0;
    const done = this.in_queue(() => this.clear_entry()).catch(error => this.env.log(`First statement: ${error}`));
    // As in load_new_views
    if (is_idle)
      await done;
  }

  // ---- Service entry point: wait until a job calls a program ----

  private async start_service_entry(args: Record<string, unknown>): Promise<void> {
    const options = (typeof args.serviceEntryPoint === "object" ? args.serviceEntryPoint : {}) as Record<string, unknown>;
    const program = args.program || !options.serviceProgram ? qualified_name(args.program, "program") : "";
    const service_program = options.serviceProgram ? qualified_name(options.serviceProgram, "serviceProgram") : "";
    if (service_program && !options.procedure)
      throw new Error("A service entry point in a service program needs the name of the procedure");
    const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
    const entry: ServiceEntry = {
      type: service_program ? "*SRVPGM" : "*PGM",
      program: service_program || program,
      procedure: text(options.procedure),
      user: object_name(options.user || await this.env.current_user(), "user"),
      condition: options.condition ? parse_condition(text(options.condition)) : undefined,
      condition_text: text(options.condition),
    };
    this.attach_arguments = await this.attach_fields(program, args, service_program);
    if (this.closing)
      throw new Error("The debug session has ended");

    this.expect_caught_job();
    const catcher: EntryPoint = this.catcher = this.entry_hosts.add(entry, {
      caught: job => this.set_caught(job_name(job)),
      message: fields => this.host_event("LOG", fields),
      ended: () => {
        if (this.catcher !== catcher)
          return;
        this.output("The host program that waits for the service entry point has ended.\n");
        this.catcher = undefined;
        void this.close_host(false).then(() => this.terminate());
      },
    });
    await catcher.start().catch(error => {
      // IBM i allows only one session at a time for a procedure and a user (seen on 7.5)
      throw error instanceof HostError && error.message_id === "CPF7102" ? new Error(`IBM i can't wait for a call of ${catcher.procedure} by ${entry.user}. `
        + `Most likely, another debug session or an entry of the view "Service Entry Points" already waits for it: end that one first, or wait for another user profile. ${error.message}`) : error;
    });
    const procedure = entry.procedure = catcher.procedure;
    this.entry = entry;
    this.output(`Waiting until a job of ${entry.user} calls ${entry.program} (${procedure})\n`);
  }

  /** View and line of all procedures of this name, and where a call starts. Several modules can have one */
  private async find_procedures(name: string): Promise<{ view: number, line: number, call: CallPosition }[]> {
    await this.load_bound_programs();
    let problem: unknown;
    const find = async () => {
      const found: string[][] = [];
      for (const wanted of new Set([name, name.toUpperCase()])) {
        try {
          found.push(...(await this.request("ENTRY", [wanted])).data);
        } catch (error) {
          if (!(error instanceof HostError))
            throw error;
          problem = error;
        }
      }
      return found.length > 0 ? found : undefined;
    };
    const found = await find() ?? await this.load_called_programs(find);
    if (!found)
      throw problem;
    await this.load_added_views(found);
    return found.map(fields => ({ view: Number(fields[0]), line: Number(fields[1]), call: call_position(fields) }));
  }

  /** Rows of ENTRY: IBM i doesn't always list the statement views, then the host program has added this one */
  private async load_added_views(rows: string[][]): Promise<void> {
    if (rows.some(([view, , , , call_view = view]) => [view, call_view].some(added => !this.views.some(({ index }) => index === Number(added)))))
      await this.load_views();
  }

  private expect_caught_job(): void {
    this.caught = new Promise(resolve => { this.set_caught = resolve; });
  }

  /**
   * The caught job waits in the first host program until the second one has attached to it. After
   * that, IBM i stops it again at the same line, now in the second one. VS Code gets the session
   * only then, so it can set its breakpoints while the job waits.
   */
  private async debug_caught_job(entry: ServiceEntry, catcher: EntryPoint): Promise<void> {
    const next_stop = () => new Promise<StopInfo | undefined>(resolve => { this.entry_stopped = resolve; });
    try {
      for (;;) {
        const job = await this.caught;
        if (this.closing)
          return;
        this.job = job;
        this.expect_caught_job();
        await this.detach();
        const first_stop = next_stop();
        await this.open_host();
        await this.attach_to_job(false, this.attach_arguments);
        await catcher.go();
        let stop = await first_stop;
        if (stop && entry.condition)
          stop = await this.wait_for_parameters(stop, next_stop);
        if (!stop)
          await catcher.next();
        if (stop && entry.condition && !await this.is_met(entry.condition, stop)) {
          this.output(`Job ${this.job} doesn't meet the condition. Waiting for the next call\n`);
          stop = await this.watch_job(stop, entry.condition, entry.condition_text, entry.procedure, catcher, next_stop);
        }
        if (!stop)
          continue;
        this.entry_stopped = undefined;
        this.stop = stop;
        await this.close_catcher();
        await this.prepare_watches();
        await this.prepare_stop(stop);
        if (!this.closing)
          this.event("initialized");
        return;
      }
    } catch (error) {
      if (this.closing || this.terminated)
        return;
      const text = error instanceof Error ? error.message : String(error);
      this.env.log(`Service entry point: ${text}`);
      this.output(`${text}\n`);
      await this.close_host(false);
      this.terminate();
    }
  }

  /** At the first line of an SQL routine, its parameters have no values yet. They have them at the next line */
  private async wait_for_parameters(first: StopInfo, next_stop: () => Promise<StopInfo | undefined>): Promise<StopInfo | undefined> {
    let stop: StopInfo | undefined = first;
    if (!is_c(this.language(first.view)) || !await this.variables.is_sql({ ...first, procedure: "" }))
      return stop;
    for (let steps = 0; stop && stop.line === first.line && stop.flags[StopReason.exception] !== "1" && steps < PARAMETER_STEPS; steps++) {
      const next = next_stop();
      await this.request("STEP", ["OVER", stop.thread, "LINE"]);
      stop = await next;
    }
    // It still is the call that the user waits for, not a step
    return stop && { ...stop, flags: stop.flags[StopReason.exception] === "1" ? stop.flags : first.flags };
  }

  /**
   * IBM i doesn't catch a job a second time. So a breakpoint with the condition watches its next
   * calls, until another job is caught. Returns the stop if the condition is met.
   */
  private async watch_job(first: StopInfo, condition: Condition, text: string, procedure: string, catcher: EntryPoint,
      next_stop: () => Promise<StopInfo | undefined>): Promise<StopInfo | undefined> {
    const { view, line } = await this.entry_position(first, procedure);
    // In C, IBM i compares some types in a wrong way without an error, see Breakpoint.untested. The call waits, so they are known
    const is_wrong = is_c(this.language(view)) && !await this.sql_declarations(view)
      && await this.stop_frame(first).then(frame => this.variables.is_compared_wrong(condition, frame)).catch(() => true);
    const view_text = is_wrong ? "" : await this.breakpoint_condition(view, line, text).then(({ condition }) => condition, () => text);
    const set = (condition: string) => this.request("BREAK", [view, line, ...condition ? [condition] : []]);
    // Without the condition, the job stops at every call, and only the extension checks it. That is slower
    const has_breakpoint = await set(view_text).catch(error => {
      if (!(error instanceof HostError) || !view_text)
        throw error;
      this.env.log(`IBM i doesn't accept the condition ${view_text}: ${error.message}`);
      return set("");
    }).then(() => true, error => {
      this.output(`Only the first call of job ${this.job} was checked, because there can be no breakpoint. ${error instanceof Error ? error.message : error}\n`);
      return false;
    });
    await catcher.next();
    for (;;) {
      const stopped = next_stop();
      await this.request("GO");
      const stop = await Promise.race([stopped, this.caught.then(() => undefined)]);
      if (!stop)
        return undefined;
      // The job can also stop because of an error in the program. That is not what the user waits for.
      const is_call = stop.flags[StopReason.breakpoint] === "1" && this.is_position(stop, view, line);
      if (is_call && await this.is_met(condition, stop)) {
        if (has_breakpoint)
          await this.request("CLEAR", [view, line]);
        return stop;
      }
    }
  }

  /** The line of a stop can belong to another procedure if no view has the lines of its copybook. Then it is the statement */
  private async entry_position(stop: StopInfo, procedure: string): Promise<{ view: number, line: number }> {
    const fields = await find_entry(this.host!, procedure).then(answer => answer.fields, () => []);
    if (fields[3] === "*STATEMENT")
      await this.load_added_views([fields]);
    // In SQL, it has gone on to the line where the parameters have values
    return fields[3] === "*STATEMENT" && Number(fields[1]) === stop.statement ? { view: Number(fields[0]), line: Number(fields[1]) } : stop;
  }

  /** Is this the position of a stop, in the view that it is shown in or in the statement view? */
  private is_position(stop: StopInfo, view: number, line: number): boolean {
    const is_statement = this.views.some(({ index, type }) => index === view && type === "*STATEMENT");
    return is_statement ? line === stop.statement && this.module_key(view) === this.module_key(stop.view) : view === stop.view && line === stop.line;
  }

  private language(view: number): string {
    return this.views_by_index.get(view)?.language ?? "";
  }

  /** The condition of a breakpoint for IBM i, and for the extension if IBM i can't check it */
  private async breakpoint_condition(view: number, line: number, text: string): Promise<{ condition: string, check?: Condition }> {
    let check: Condition | undefined;
    try {
      check = parse_condition(text);
    } catch {
      // IBM i can also check other expressions
    }
    const declarations = await this.sql_declarations(view);
    if (!declarations) {
      if (check && null_operands(check).length > 0)
        throw new Error(NULL_NEEDS_SQL);
      return { condition: debugger_condition(text, this.language(view)), check };
    }
    check_sql_quotes(text);
    const sql = mark_nearest(declarations, await this.sql_blocks(view, line));
    if (check) {
      check_sql_names(check, sql);
      return { condition: sql_condition(check, sql) ?? "", check };
    }
    return { condition: debugger_condition(resolve_sql_names(text, sql, ({ label, kind }) => {
      if (kind !== "number")
        throw new Error(`${label} is no number. IBM i can't compare it, and the condition is no simple comparison`);
    }), this.language(view)) };
  }

  /** See SessionContext */
  private async sql_blocks(view: number, line: number): Promise<string[]> {
    const is_root = this.views.some(({ index, type, description }) => index === view && type === "*TEXT" && /\bSQL\b/i.test(description));
    const declarations = is_root ? await this.sql_declarations(view) : undefined;
    if (!declarations)
      return [];
    return blocks_at((await this.sql_source(view)).join("\n"), line, declarations);
  }

  private sql_source(view: number): Promise<string[]> {
    return this.cached_text(view).catch(error => {
      this.env.log(`Source of view ${view}: ${error}`);
      return [];
    });
  }

  private cached_text(view: number): Promise<string[]> {
    return cached(this.texts, view, () => this.view_text(view, true));
  }

  /** The lines of a view. In SQL, a comment with several lines is in one line of the view, with its line ends (seen on 7.5) */
  private async view_text(view: number, with_notice = false): Promise<string[]> {
    const { data } = await this.request("SOURCE", [view]);
    const missing = data.flatMap(([, is_missing], index) => is_missing ? [index + 1] : []);
    if (with_notice && missing.length > 0) {
      const files = new Set(await this.missing_files(view, missing));
      if (!this.missing.has(view))
        this.output(`${missing.length} lines of the source of module ${this.views_by_index.get(view)?.module} can't be read${files.size > 0 ? `: ${[...files].join(", ")}` : ""}.${this.listing_for(view) === undefined ? "" : " For positions in them, the listing is shown."}\n`);
      this.missing.set(view, new Set(missing));
    }
    return data.map(([text = ""]) => text.replace(/[\r\n]+/g, " "));
  }

  /** The files of these lines */
  private async missing_files(view: number, lines: number[]): Promise<string[]> {
    const segments = await this.view_segments(view);
    return lines.map(line => view_to_file(segments, line).file).filter(Boolean);
  }

  private is_readable(view: number, line: number): boolean {
    return !this.unreadable.has(view) && !this.missing.get(view)?.has(line);
  }

  /** The message of this job has its answer. If the job waits for another one, that is told again */
  message_answered(job: string): void {
    if (this.host && this.job.toUpperCase() === job.toUpperCase())
      void this.request("WAITS").catch(error => this.env.log(`WAITS: ${error}`));
  }

  /** The variables of an SQL routine, also before it runs. Undefined for all other modules. */
  private async sql_declarations(view: number): Promise<SqlVariable[] | undefined> {
    return (await this.sql_listing(view))?.variables;
  }

  private sql_listing(view: number): Promise<SqlListing | undefined> {
    const views = this.module_views(view);
    const listing = views.find(({ type }) => type === "*LISTING");
    if (!listing || !is_c(this.language(view)) || !views.some(({ description }) => /\bSQL\b/i.test(description)))
      return Promise.resolve(undefined);
    return cached(this.sql_modules, this.module_key(view), async () => {
      const text = (await this.view_text(listing.index)).join("\n");
      return { variables: sql_variables(listing_variables(text)), ccsids: listing_ccsids(text) };
    }).catch(error => {
      this.env.log(`Listing of ${listing.module}: ${error}`);
      return undefined;
    });
  }

  /** Is the condition met at this stop? */
  private async is_met(condition: Condition, stop: StopInfo): Promise<boolean> {
    const frame = is_c(this.language(stop.view)) ? { ...stop, procedure: "" } : undefined;
    try {
      return await this.variables.is_met(condition, frame);
    } catch (error) {
      if (!(error instanceof PartialValueError))
        throw error;
      // Rather debug a job too many than miss the right one
      this.output(`The condition could not be checked, so job ${this.job} is debugged. ${error.message}\n`);
      return true;
    }
  }

  /** Let the previous job run on without the debugger and get ready for the next one */
  private async detach(): Promise<void> {
    const host = this.detached = this.host;
    this.host = undefined;
    if (host)
      await host.quit(false);
    this.ended = this.attached = false;
    this.set_views([]);
    this.is_bound_known = this.is_called_known = false;
    this.renewed = "";
    this.chosen_views.clear();
    this.segments.clear();
    this.variables.reset();
    this.sql_modules.clear();
    this.texts.clear();
    this.unreadable.clear();
    this.missing.clear();
    this.thread_ids.length = 0;
    this.expect_ready();
  }

  private async close_catcher(): Promise<void> {
    const catcher = this.catcher;
    if (!catcher)
      return;
    this.catcher = undefined;
    await catcher.close();
  }

  private async attach_to_job(held: boolean, fields: string[]): Promise<void> {
    this.attached_at = Date.now();
    await this.request("ATTACH", [this.job, held ? "1" : "0", ...fields]);
    this.attached = true;
    this.output(`Debugging job ${this.job}\n`);

    const notice = setTimeout(() => this.output(`Waiting for job ${this.job} to start. Is its job queue active?\n`), WAIT_NOTICE);
    try {
      await this.ready;
    } finally {
      clearTimeout(notice);
    }
    await this.load_views();
    if (!this.views.some(view => view.type === "*TEXT" || view.type === "*LISTING"))
      this.output("The program has no debug views. Compile it with DBGVIEW(*SOURCE), and an OPM program with OPTION(*SRCDBG).\n");
    this.env.views_loaded?.(this.views.map(({ reference }) => reference));
    if (!this.entry_stopped)
      await this.prepare_watches();
  }

  /** The watches of the debug configuration are set when their procedure is called. A breakpoint there stops the program */
  private async prepare_watches(): Promise<void> {
    const host = this.host;
    const start: Breakpoint[] = [];
    this.breakpoints.set(START_BREAKPOINTS, start);
    this.main_procedure = undefined;
    // The main procedure first: that search must not find the procedures of bound service programs
    for (const procedure of [...new Set(this.watches.start.map(entry => entry.procedure ?? ""))].sort()) {
      if (!host)
        return;
      try {
        if (procedure) {
          for (const { call } of await this.find_procedures(procedure))
            await this.add_start_breakpoint(start, call, procedure);
          continue;
        }
        const { fields } = await find_entry(host, procedure);
        await this.load_added_views([fields]);
        const [view, , name] = fields;
        const call = call_position(fields);
        this.main_procedure = { module: this.module_key(Number(view)), name };
        await this.add_start_breakpoint(start, call, procedure);
      } catch (error) {
        const names = this.watches.start.filter(entry => (entry.procedure ?? "") === procedure).map(({ variable }) => variable);
        this.output(`${names.join(", ")}: watched from the next stop on. ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  }

  private async add_start_breakpoint(list: Breakpoint[], { view, line, is_loop, first }: CallPosition, procedure: string): Promise<void> {
    // From the second call on, a watch that is set at the start of an OPM CL program notices nothing (seen on 7.5 and 7.6)
    const is_opm_cl = this.views_by_index.get(first.view)?.is_opm === true && /^cl/i.test(this.language(first.view));
    await this.add_breakpoint(list, [], view, line, {}, { is_start: true, procedure, is_loop, first: is_opm_cl && !is_loop ? first : undefined });
  }

  /** The program has stopped where the watches of the debug configuration are set. Returns false if they can only be set at its first statement */
  private async is_start_reached(stop: StopInfo): Promise<boolean> {
    const here = stop.flags[StopReason.breakpoint] === "1" ? this.at_stop(stop).filter(({ is_start }) => is_start) : [];
    const first = here.find(breakpoint => breakpoint.first)?.first;
    // As in load_new_views: if the breakpoints are being changed, that only goes on after this stop
    if (!first || this.queued > 0)
      return true;
    const list = this.breakpoint_list(START_BREAKPOINTS);
    return this.in_queue(async () => {
      if (!list.some(({ is_once }) => is_once))
        await this.add_breakpoint(list, [], first.view, first.line, {}, { is_start: true, is_once: true });
    }).then(() => false, error => {
      this.env.log(`First statement: ${error}`);
      return true;
    });
  }

  /**
   * When a program has ended, IBM i keeps the watches of its global variables, but in the next call they can be at another
   * place. And in OPM RPG and COBOL, a watch notices nothing until the debugger stops the program again (both seen on
   * 7.5). So it stops when it is called: the host program sets the watches again there and lets it go on.
   */
  private async renew_watches(): Promise<void> {
    // A stop takes much longer here than in the host program
    const start = this.breakpoint_list(START_BREAKPOINTS);
    for (const breakpoint of [...start]) {
      const { procedure, is_loop, passes = 0, is_quiet = false } = breakpoint;
      if (procedure === undefined || breakpoint.first)
        continue;
      const { is_covered, is_kept, missing } = this.watches.coverage(procedure, this.module_key(breakpoint.view));
      const can_be_quiet = is_covered && (missing.length === 0 || is_loop === true && passes >= PASS_LIMIT);
      if (can_be_quiet === is_quiet)
        continue;
      if (can_be_quiet && missing.length > 0)
        this.output(`${missing.join(", ")}: can't be watched, and the program comes to the first statement of the ${procedure ? `function ${procedure}` : "main function"} very often. `
          + "To keep it fast, this is only tried again at the next stop.\n");
      if (can_be_quiet && is_loop && !is_kept) {
        // That of a renewal replaces it, and the host program counts its stops
        await this.remove_breakpoint(start, breakpoint);
        this.renewed = "";
        continue;
      }
      breakpoint.is_quiet = can_be_quiet;
      breakpoint.host_hit = can_be_quiet ? host_hit_condition(NEVER) : undefined;
      await this.set_statement_breakpoint(breakpoint);
    }
    const wanted = new Map(this.watches.entries.map(entry => [entry_key(entry), entry]));
    const key = [...wanted.keys()].join();
    if (key === this.renewed)
      return;
    let problem: unknown;
    const { active } = await this.clear_breakpoints(WATCH_BREAKPOINTS);
    for (const { module, name } of wanted.values()) {
      try {
        const { data } = await this.request("ENTRY", [name]);
        await this.load_added_views(data);
        for (const { view, line, is_loop } of data.map(call_position))
          if (this.module_key(view) === module && !this.breakpoints.get(START_BREAKPOINTS)?.some(other => other.view === view && other.line === line))
            await this.add_breakpoint(active, [], view, line, { hitCondition: is_loop ? RENEWAL_LIMIT : NEVER }, { is_renewal: true });
      } catch (error) {
        this.env.log(`Watches in ${name}: ${error}`);
        problem ??= error;
      }
    }
    // Otherwise it is tried again at the next stop
    this.renewed = problem === undefined ? key : "";
    if (problem !== undefined && !this.is_renewal_told) {
      this.is_renewal_told = true;
      this.output(`Watched variables: changes in the next call of the program can be missed. ${problem instanceof Error ? problem.message : String(problem)}\n`);
    }
  }

  /** See SessionContext. The variables of a service program can move when the program is called that uses it */
  private async entry_procedure(frame: Frame): Promise<EntryProcedure | undefined> {
    const view = (index: number) => this.views.find(entry => entry.index === index);
    const entry = (first: Frame) => {
      const module = this.module_key(first.view);
      return { module, name: first.procedure, frame: module === this.module_key(frame.view) ? first : undefined };
    };
    if (view(frame.view)?.is_opm)
      return entry(frame);
    const frames = await (this.stacks.get(frame.thread) ?? (this.stop ? this.load_frames(this.stop, frame.thread) : []));
    const position = Math.max(0, frames.findIndex(other => other.view === frame.view && other.line === frame.line && other.procedure === frame.procedure));
    const first = frames.findIndex((other, index) => index >= position && view(other.view)?.program_type === "*PGM");
    if (first < 0)
      return undefined;
    const { program, library } = frames[first];
    const end = frames.findIndex((other, index) => index > first && (other.program !== program || other.library !== library));
    return entry(frames.slice(first, end < 0 ? undefined : end).filter(other => other.view >= 0).pop()!);
  }

  /** The program has come to the first statement of a C function very often: most likely, that is a loop */
  private async stop_renewals(breakpoint: Breakpoint): Promise<void> {
    const is_idle = this.queued === 0;
    const done = this.in_queue(async () => {
      const list = this.breakpoint_list(WATCH_BREAKPOINTS);
      if (list.includes(breakpoint))
        await this.remove_breakpoint(list, breakpoint);
    }).catch(error => this.env.log(`Watches: ${error}`));
    // As in load_new_views
    if (is_idle)
      await done;
    if (!this.is_renewal_told)
      this.output("Watched variables: the program comes to the first statement of its main function very often. To keep it fast, "
        + "changes in the next call of the program can be missed.\n");
    this.is_renewal_told = true;
  }

  /** Remove the breakpoint at the first statement of an OPM CL program, see add_start_breakpoint */
  private async leave_start(stop: StopInfo): Promise<void> {
    const list = this.breakpoint_list(START_BREAKPOINTS);
    for (const breakpoint of this.at_stop(stop, list).filter(({ is_once }) => is_once))
      await this.remove_breakpoint(list, breakpoint);
  }

  /** At every stop: the watches of the debug configuration, and the hidden breakpoints that could not be set before */
  private async prepare_stop(stop: StopInfo): Promise<void> {
    if (stop.flags[StopReason.breakpoint] === "1")
      for (const breakpoint of this.at_stop(stop, this.breakpoint_list(START_BREAKPOINTS)))
        breakpoint.passes = (breakpoint.passes ?? 0) + 1;
    if (this.watches.start.length > 0 && await this.is_start_reached(stop))
      await this.set_start_watches(stop);
    const is_idle = this.queued === 0;
    const done = this.in_queue(async () => {
      await this.leave_start(stop);
      await this.renew_watches();
    }).catch(error => this.env.log(`Watches: ${error}`));
    // As in load_new_views
    if (is_idle)
      await done;
  }

  private async set_start_watches(stop: StopInfo): Promise<void> {
    const frames = (await this.load_frames(stop, stop.thread)).filter(({ view }) => view >= 0);
    const frame = frames[0] ?? { ...stop, procedure: "" };
    // If IBM i doesn't tell the main procedure, it is the first one that was called
    const { main_procedure } = this;
    const main = main_procedure ? frames.find(({ view, procedure }) => procedure === main_procedure.name && this.module_key(view) === main_procedure.module) : frames.at(-1);
    const calls = frames.filter(({ view, procedure }) => procedure === frame.procedure && this.module_key(view) === this.module_key(frame.view));
    // If the procedure has called itself, the first call goes on later, with its variables
    const is_new_call = stop.flags[StopReason.breakpoint] === "1" && calls.length === 1 && this.at_stop(stop).some(({ is_start }) => is_start);
    const is_called = (other: Frame) => frames.some(({ view, procedure }) => procedure === other.procedure && this.module_key(view) === this.module_key(other.view));
    // Not in OPM CL: there, the watches are set at another statement
    const call = stop.flags[StopReason.breakpoint] === "1" ? this.at_stop(stop).find(({ procedure, first }) => procedure !== undefined && !first) : undefined;
    await this.watches.set_start(frame, main, is_new_call, is_called, call);
  }

  /**
   * If a job has a watch and another session with the same program starts or ends, IBM i can end the debugging of the
   * job (seen on 7.5). The host program isn't told. So while the program runs, look into its job log, less and less often:
   * the job is interrupted for a moment each time.
   */
  private watch_over(delay = this.env.lost_check ?? LOST_CHECK): void {
    clearTimeout(this.lost_timer);
    this.lost_timer = setTimeout(() => void this.check_debugging(delay), delay);
    this.lost_timer.unref();
  }

  private async check_debugging(delay: number): Promise<void> {
    const { stops, job } = this;
    const is_over = () => !this.host || this.closing || this.ended || this.stops !== stops || this.job !== job;
    if (is_over())
      return;
    try {
      if (this.watches.is_active && await this.env.has_lost_debugging(job, (Date.now() - this.attached_at) / 1000)) {
        if (!is_over())
          this.event("output", { category: "important", output: `IBM i has ended the debugging of job ${job} (CPF1965). The program runs on, but it doesn't stop any more. `
            + "This can happen with \"Break on Value Change\" if another debug session with the same program starts or ends. "
            + "End this session, and attach to the job to debug it again.\n" });
        return;
      }
    } catch (error) {
      this.env.log(`Job log of ${job}: ${error}`);          // For example no authority to it
      return;
    }
    if (!is_over())
      this.watch_over(Math.min(2 * delay, Math.max(delay, LOST_CHECK_LIMIT)));
  }

  private async close_host(end_job: boolean): Promise<void> {
    this.closing = true;
    clearTimeout(this.lost_timer);
    const host = this.host;
    if (this.own_job && !this.attached && end_job)
      await this.env.end_job(this.job).catch(error => this.env.log(String(error)));
    if (!host) {
      const waiting = this.catcher !== undefined;
      await this.close_catcher();
      if (waiting)
        this.terminate();
      return;
    }
    this.host = undefined;
    await Promise.all([host.quit(end_job && this.attached && !this.ended), this.close_catcher()]);
  }

  private host_closed(): void {
    this.set_failed(new Error("The host program has ended"));
    if (!this.ended && this.host)
      this.output("The connection to the host program is closed.\n");
    void this.close_catcher();
    this.terminate();
  }

  private terminate(): void {
    if (this.terminated)
      return;
    this.terminated = true;
    this.event("terminated");
  }

  private host_event(name: string, fields: string[]): void {
    switch (name) {
      case "READY":
        this.set_ready();
        break;
      case "STOP":
        this.stops++;
        clearTimeout(this.lost_timer);
        forget_pending(this.segments, this.sql_modules, this.texts, this.searches);
        this.variables.forget_pending();
        if (this.entry_stopped)
          this.entry_stopped(parse_stop(fields));
        else
          void this.check_stop(parse_stop(fields));
        break;
      case "UNWATCH":
        this.watches.ended(Number(fields[0]), fields[1]);
        break;
      case "ENDED":
        this.ended = true;
        this.set_failed(new Error(`Job ${this.job} has ended`));
        this.output(`Job ${this.job} has ended.\n`);
        break;
      case "WAITS":
        this.output(`Job ${this.job} waits for the answer to a message. Use the command "Answer Message".\n`);
        this.event(JOB_WAITS, { job: this.job });
        break;
      case "LOG":
        this.output(`${fields.filter(field => field).join(": ")}\n`);
        break;
    }
  }

  /**
   * IBM i can't check everything: the conditions of watches, texts in SQL, hit counts and log points. If
   * nothing else is the reason, the program goes on, and VS Code doesn't notice the stop.
   */
  private async check_stop(stop: StopInfo): Promise<void> {
    const is = (reason: number) => stop.flags[reason] === "1";
    const known = this.watches.find(stop.watch);
    // After a step, it still has the call stack of the last stop
    this.stacks.clear();
    try {
      if (stop.view >= 0 && !this.views.some(({ index }) => index === stop.view))
        await this.load_new_views();
      const watch = known?.is_wanted || known?.is_start ? known : undefined;
      const is_watch_met = !(stop.watch > 0) || watch !== undefined && await this.watches.is_met(watch, stop.thread, stop.watch_hits);
      await this.prepare_stop(stop);
      const is_checked = is(StopReason.breakpoint) && this.at_stop(stop).length > 0;
      // In SQL, the breakpoint of a line can be at one of its later statements. The program has already stopped in this line
      const is_breakpoint_met = !is(StopReason.breakpoint) || await this.breakpoint_stops(stop) && !stop.is_same_line;
      this.replaced = [];
      if (!this.host || this.closing)
        return;

      const flags = [...stop.flags];
      if (!is_watch_met)
        flags[StopReason.watch] = "0";
      if (!is_breakpoint_met)
        flags[StopReason.breakpoint] = "0";
      if (is_checked)
        flags[StopReason.condition_failed] = "0";
      const is_entry = flags[StopReason.breakpoint] === "1" && this.is_entry_wanted
        && [...this.at_stop(stop, this.breakpoint_list(ENTRY_BREAKPOINTS)), ...this.changing_at_stop(stop)].some(breakpoint => breakpoint.is_entry);
      if (is_entry) {
        await this.leave_entry();
        if (!this.host || this.closing)
          return;
      }
      // The host program ignores a pause while the job is stopped
      if (!flags.includes("1") && this.is_pause_wanted)
        flags[StopReason.paused] = "1";
      if (flags.indexOf("1") === StopReason.step && flags.lastIndexOf("1") === StopReason.step && !this.is_pause_wanted && await this.is_between_statements(stop)) {
        this.stacks.clear();
        this.variables.forget_stop();
        await this.request("STEP", [this.sql_step!, stop.thread, "LINE"]);
        return;
      }
      if (flags.includes("1") || is_watch_met && is_breakpoint_met)
        return this.stopped({ ...stop, flags: flags.join(""), watch: is_watch_met ? stop.watch : 0 }, is_watch_met ? watch : undefined, is_entry);
      this.stacks.clear();
      this.variables.forget_stop();
      await this.request("SKIP");
    } catch (error) {
      if (!this.host || this.closing)
        return;
      this.env.log(`Stop: ${error}`);
      this.stopped(stop);
    }
  }

  private async stop_frame(stop: StopInfo): Promise<Frame> {
    return (await this.load_frames(stop, stop.thread)).find(({ view }) => view >= 0) ?? { ...stop, procedure: "" };
  }

  /** Does one of the breakpoints at this statement stop the program? Writes the texts of log points. */
  private async breakpoint_stops(stop: StopInfo): Promise<boolean> {
    const current = this.at_stop(stop);
    const breakpoints = current.length > 0 ? current : this.changing_at_stop(stop);
    // IBM i accepts some conditions, and only tells at the stop that it can't check them: a text in C
    const must_check = breakpoints.length > 1 || this.is_step_out || stop.is_unchecked || breakpoints !== current
      || stop.flags[StopReason.condition_failed] === "1";
    let is_stop = breakpoints.length === 0;
    for (const breakpoint of breakpoints) {
      const { text, condition, hit, log } = breakpoint;
      if (breakpoint.is_start || breakpoint.is_entry && !this.is_entry_wanted)
        continue;
      if (breakpoint.is_counted && stop.hits !== undefined) {
        breakpoint.hits = stop.hits;            // The host program has checked everything
      } else {
        if (text && (!condition || must_check) && !await this.is_breakpoint_met(breakpoint, stop))
          continue;
        breakpoint.hits = await this.count_hits(breakpoint, 1);
        if (hit && !hit(breakpoint.hits))
          continue;
      }
      if (breakpoint.is_renewal)
        await this.stop_renewals(breakpoint);
      else if (log === undefined)
        is_stop = true;
      else
        await this.write_log(log, stop);
    }
    if (breakpoints === current)
      for (const breakpoint of current)
        if (breakpoint.untested)
          await this.test_condition(breakpoint, stop);
    return is_stop;
  }

  /** Returns the new number of hits */
  private async count_hits(breakpoint: Breakpoint, hits: number): Promise<number> {
    if (breakpoint.is_counted) {
      try {
        return Number((await this.request("COUNT", [breakpoint.view, breakpoint.line, hits])).fields[0]);
      } catch (error) {
        this.env.log(`Hit count in line ${breakpoint.line}: ${error}`);      // It was just removed
      }
    }
    return breakpoint.hits + hits;
  }

  /**
   * VS Code changes breakpoints while the program runs, and it has stopped at one that was just removed, or that
   * is set at the moment. The answer for that one only comes after the stop, so don't wait for it.
   */
  private changing_at_stop(stop: StopInfo): Breakpoint[] {
    const replaced = this.at_stop(stop, this.replaced);
    const { adding } = this;
    return adding && (replaced.length === 0 || this.is_position(stop, adding.view, adding.line)) ? [adding] : replaced;
  }

  private async is_breakpoint_met(breakpoint: Breakpoint, stop: StopInfo): Promise<boolean> {
    const { check, condition } = breakpoint;
    try {
      const frame = await this.stop_frame(stop);
      return await (check ? this.variables.is_met(check, frame) : this.variables.is_true(condition, frame));
    } catch (error) {
      // Rather stop once too often
      this.output(`The condition of the breakpoint in line ${await this.shown_line(breakpoint)} could not be checked. ${error instanceof Error ? error.message : String(error)}\n`);
      return true;
    }
  }

  /** The line of a breakpoint in the file of the user. The debug view has others, for example with a copybook in it */
  private async shown_line({ view, line }: Breakpoint): Promise<number> {
    const is_text = this.views_by_index.get(view)?.type === "*TEXT";
    const position = view_to_file(is_text ? await this.view_segments(view) : [], line);
    const source = this.client_source(view, position.file);
    return source ? source.lines?.to_file(position.line) ?? position.line : line;
  }

  private async write_log(text: string, stop: StopInfo): Promise<void> {
    const frame = await this.stop_frame(stop);
    const language = this.language(frame.view);
    const output = await log_text(text, async expression => is_assignment(expression, language)
      ? `(${expression} would change the program)` : this.variables.expression_child(expression, expression, frame)
      .then(({ value }) => value, error => `(${error instanceof Error ? error.message : String(error)})`));
    const { source, line } = await this.describe_frame(frame);
    this.event("output", { category: "console", output: `${output}\n`, source, line });
  }

  /** Watch: the reason for the stop */
  private stopped(stop: StopInfo, watch = this.watches.find(stop.watch), is_entry = false): void {
    const is = (reason: number) => stop.flags[reason] === "1";
    this.forget_stop();
    this.stop = stop;
    this.has_stopped = true;
    this.is_pause_wanted = false;
    const pauses = this.pauses.splice(0);
    pauses.forEach(resolve => resolve());
    this.variables.changed = watch?.expression;
    const message = [stop.message_id, stop.message].filter(text => text).join(": ");
    if (is(StopReason.condition_failed))
      this.output("The condition of a breakpoint could not be checked.\n");
    if (watch)
      this.output(`${watch.label} has changed\n`);
    const body = {
      reason: is(StopReason.exception) ? "exception"
        : watch ? "data breakpoint"
        : is_entry ? "entry"
        : is(StopReason.breakpoint) ? "breakpoint"
        : is(StopReason.step) ? "step"
        : is(StopReason.paused) ? "pause" : "breakpoint",
      description: watch && `${watch.label} has changed`,
      text: message || undefined,
      hitBreakpointIds: watch?.is_wanted ? [watch.id] : undefined,
      threadId: this.thread_number(stop.thread),
      allThreadsStopped: true,
    };
    // The responses to these requests must come before the event. They are sent as soon as this has returned
    if (pauses.length > 0)
      setImmediate(() => { if (this.stop === stop) this.event("stopped", body); });
    else
      this.event("stopped", body);
  }

  // ---- Views and sources ----

  private async load_views(): Promise<void> {
    const answer = await this.request("VIEWS");
    const references = new Set<number>();
    this.set_views(answer.data.map(([index, program, library, program_type, module, type, description, language = ""]) => {
      let reference = source_reference([library, program, program_type, module, type, description], this.env.session_number);
      while (references.has(reference))
        reference = next_reference(reference);
      references.add(reference);
      // An OPM program has no module, and its views have no description
      const text = description === type ? OPM_VIEWS[type] ?? type : description;
      return { index: Number(index), reference, program, library, program_type, module: module || program, type, description: text, language, is_opm: module === "" };
    }));
  }

  private set_views(views: View[]): void {
    this.views = views;
    this.views_by_index.clear();
    this.views_by_module.clear();
    for (const view of views)
      this.views_by_index.set(view.index, view);
    // The source first. IBM i may return the listing first
    for (const wanted of ["*TEXT", "*LISTING"]) {
      for (const { index, type } of views) {
        const key = this.module_key(index);
        if (type === wanted)
          this.views_by_module.set(key, [...this.views_by_module.get(key) ?? [], this.views_by_index.get(index)!]);
      }
    }
  }

  /** The program has stopped in one that isn't in the debug configuration. From now on, it can have breakpoints */
  private async load_new_views(): Promise<void> {
    const known = new Set(this.views.map(({ index }) => index));
    await this.load_views();
    if (this.views.every(({ index }) => known.has(index)))
      return;
    this.is_bound_known = this.is_called_known = false;
    const is_idle = this.queued === 0;
    const done = this.in_queue(() => this.set_waiting_breakpoints()).then(
      () => this.env.views_loaded?.(this.views.map(({ reference }) => reference)),
      error => this.env.log(`Breakpoints of a new program: ${error}`));
    // The answer for an earlier breakpoint can be missing until the program goes on, so don't wait for that one
    if (is_idle)
      await done;
  }

  /**
   * The service programs that the known programs are bound to can have breakpoints, too. There can be many of them, so
   * they are only loaded when a breakpoint isn't found otherwise. Returns true if there are more views now.
   */
  private async load_bound_programs(): Promise<boolean> {
    if (this.is_bound_known)
      return false;
    this.is_bound_known = true;
    const added = await this.request("BOUND").then(({ fields }) => Number(fields[0]), error => {
      this.env.log(`Bound service programs: ${error}`);
      return 0;
    });
    if (!(added > 0))
      return false;
    await this.load_views();
    this.env.views_loaded?.(this.views.map(({ reference }) => reference));
    return true;
  }

  /**
   * The programs that the known programs call, and those that these call, until one of them has what is wanted. It takes
   * some time for each program, so this ends after a while.
   */
  private async load_called_programs<T>(find: () => Promise<T | undefined>): Promise<T | undefined> {
    while (!this.is_called_known && this.search_time > 0) {
      const start = Date.now();
      const { stops } = this;
      const { fields: [added = "0", is_more = "0"] } = await this.request("CALLED").catch(error => {
        this.env.log(`Called programs: ${error}`);
        return { fields: [] as string[] };
      });
      // If the program has stopped in the meantime, the answer came when the user let it go on
      if (stops === this.stops)
        this.search_time -= Date.now() - start;
      this.is_called_known = is_more !== "1";
      if (this.search_time <= 0 && !this.is_called_known)
        this.env.log("There are more called programs, but the search for them takes too long");
      if (!(Number(added) > 0))
        continue;
      await this.load_views();
      this.env.views_loaded?.(this.views.map(({ reference }) => reference));
      this.is_bound_known = false;
      await this.load_bound_programs();
      const found = await find();
      if (found !== undefined)
        return found;
    }
    return undefined;
  }

  /** All views with a text of the module a view belongs to, the source first */
  private module_views(index: number): View[] {
    return this.views_by_module.get(this.module_key(index)) ?? [];
  }

  private module_key(index: number): string {
    const view = this.views_by_index.get(index);
    return view ? [view.library, view.program, view.program_type, view.module].join("|") : "";
  }

  /** Where a call stack entry is shown: in the view the user has chosen, if that one has the position */
  private async shown_position(frame: Frame): Promise<ChosenView & { line: number }> {
    const chosen = this.chosen_views.get(this.module_key(frame.view));
    const { view, as_text } = chosen ?? this.default_debug_view(frame.view);
    const line = await this.line_in_view(frame, view);
    const shown = line > 0 ? { view, as_text, line } : { view: frame.view, as_text: false, line: frame.line };
    const listing = chosen ? undefined : await this.needed_listing(frame, shown);
    const listing_line = listing === undefined ? 0 : await this.line_in_view(frame, listing);
    return listing !== undefined && listing_line > 0 ? { view: listing, as_text: false, line: listing_line } : shown;
  }

  /** 0 = the view doesn't have the position */
  private async line_in_view(frame: Frame, view: number): Promise<number> {
    if (view === frame.view)
      return frame.line;
    const line = await this.request("MAP", [...frame_position(frame), view]).then(answer => Number(answer.fields[0]), error => {
      this.env.log(`Position in view ${view}: ${error}`);
      return 0;
    });
    return line > 0 && !await this.is_wrong_line(frame, view, line) ? line : 0;
  }

  /**
   * The listing of the module, if there is no local file and IBM i can't read the source any more. Only the text of the
   * first entry of a call stack is read for this, VS Code needs it anyway. For the others, see source.
   */
  private async needed_listing(frame: Frame, { view, line }: { view: number, line: number }): Promise<number | undefined> {
    const listing = this.listing_for(view);
    if (listing === undefined)
      return undefined;
    const { file } = view_to_file(await this.view_segments(view), line);
    if (file && !this.client_source(view, file))
      await this.find_local_file(view, file);
    if (this.client_source(view, file))
      return undefined;
    if (!this.unreadable.has(view) && this.stop && (await this.load_frames(this.stop, frame.thread)).find(entry => entry.view >= 0) === frame)
      await this.cached_text(view).catch(error => this.is_source_gone(view, error));
    return this.is_readable(view, line) ? undefined : listing;
  }

  /** For a view with a source */
  private listing_for(view: number): number | undefined {
    return this.views_by_index.get(view)?.type === "*TEXT" ? this.module_views(view).find(({ type }) => type === "*LISTING")?.index : undefined;
  }

  /** Is this the error for a source that was deleted, or that the user has no authority to? */
  private is_source_gone(view: number, error: unknown): boolean {
    if (!(error instanceof HostError) || !SOURCE_GONE.includes(error.message_id))
      return false;
    if (!this.unreadable.has(view) && this.listing_for(view) !== undefined)
      this.output(`The source of module ${this.views_by_index.get(view)?.module} can't be read, so its listing is shown. ${error.message}\n`);
    this.unreadable.add(view);
    return true;
  }

  /** For a statement in a copybook, a source view without the copybooks also has a line, but a wrong one */
  private async is_wrong_line(frame: Frame, view: number, line: number): Promise<boolean> {
    const type = (index: number) => this.views.find(entry => entry.index === index)?.type;
    if (type(view) !== "*TEXT")
      return false;
    // The host program only takes the listing if no source view is right
    return type(frame.view) !== "*TEXT" || is_only_in(await this.view_segments(frame.view), frame.line, await this.view_segments(view), line);
  }

  private default_debug_view(view: number): ChosenView {
    const views = this.default_view ? this.module_views(view) : [];
    const found = find_debug_view(views, this.default_view);
    if (views.length > 0 && !found && !this.is_default_view_missing) {
      this.is_default_view_missing = true;
      this.output(`Module ${views[0].module} has no debug view "${this.default_view}". It has: ${views.map(({ description, type }) => description || type).join(", ")}\n`);
    }
    return { view: found?.index ?? view, as_text: false };
  }

  /** The selected entry of the call stack, or the first one with debug data */
  private async view_frame(args: Record<string, unknown>): Promise<Frame> {
    if (!this.stop)
      throw new Error("The program must be stopped to switch the debug view");
    const frame = args.frameId ? await this.scope_frame(args.frameId)
      : (await this.load_frames(this.stop, this.stop.thread)).find(entry => entry.view >= 0);
    if (!frame || frame.view < 0)
      throw new Error("The current position has no debug data");
    if (!this.views.some(view => view.index === frame.view))
      await this.load_new_views();
    return frame;
  }

  private async list_debug_views(args: Record<string, unknown>): Promise<DebugViewChoice[]> {
    const frame = await this.view_frame(args);
    const current = await this.shown_position(frame);
    const choices: DebugViewChoice[] = [];
    for (const { index: view, module, description, type } of this.module_views(frame.view)) {
      // Its text can't be read
      if (type === "*TEXT" && view !== current.view && (await this.view_segments(view)).some(({ file }) => is_precompiler_source(file)))
        continue;
      const add = (as_text: boolean, name: string) =>
        choices.push({ view, as_text, module, description: name, is_current: view === current.view && as_text === current.as_text });
      add(false, description || type);
      // A view with copybooks has several files. Only its text shows them together
      if (type === "*TEXT" && (await this.view_segments(view)).some(({ file }) => this.client_source(view, file)))
        add(true, `${description || type} (text from IBM i)`);
    }
    return choices;
  }

  private async select_debug_view(args: Record<string, unknown>): Promise<void> {
    const frame = await this.view_frame(args);
    const view = this.module_views(frame.view).find(({ index }) => index === args.view);
    if (!view)
      throw new Error("Unknown debug view");
    this.chosen_views.set(this.module_key(frame.view), { view: view.index, as_text: args.as_text === true });
    if ((await this.shown_position(frame)).view !== view.index)
      this.output(`${view.description || view.type} doesn't show the current position, so another view is used here.\n`);
    if (this.can_invalidate)
      this.event("invalidated", { areas: ["stacks"] });
  }

  /** For the texts from now on. Empty: that of the job */
  private async change_ccsid(value: unknown): Promise<{ ccsid: number }> {
    const wanted = Number(ccsid_number(value));
    const { fields } = await this.request("CCSID", [wanted]);
    const ccsid = Number(fields[0]);
    this.changed_ccsid = wanted;
    this.texts.clear();
    this.variables.reset();
    await this.watches.ccsid_changed();
    this.output(`The texts of the job have the CCSID ${ccsid} now${wanted ? "" : ", that of the job"}.\n`);
    if (this.can_invalidate && this.stop)
      this.event("invalidated", { areas: ["variables"] });
    return { ccsid };
  }

  /** File in VS Code for a file of a view. Another view of the module can have the same file. */
  private client_source(view: number, file: string): ClientSource | undefined {
    const own = this.client_sources.get(`${view}|${file}`);
    if (own || !file)
      return own;
    return this.module_views(view).map(({ index }) => this.client_sources.get(`${index}|${file}`)).find(source => source);
  }

  /** VS Code chooses the syntax highlighting by the extension of the name. The views of a module need different names. */
  private view_name(view: View | undefined, program: string): string {
    const is_first = !view || this.module_views(view.index)[0]?.index === view.index;
    const name = view?.module || program;
    const title = is_first ? name : `${name} (${(view.description || view.type).replace(/[\\/]/g, "-")})`;
    // The compiler of an SQL routine is the one of C, but its first view has the SQL source
    const extension = view && this.routine_views().includes(view.index) ? "sql" : view?.language;
    return [title, extension].filter(part => part).join(".");
  }

  private view_segments(view: number): Promise<Segment[]> {
    return cached(this.segments, view, async () =>
      (await this.request("FILES", [view])).data.map(([, file, first_line, count]) =>
        ({ file: member_or_path(file), first_line: Number(first_line), count: Number(count) }))).catch(error => {
      this.env.log(`Files of view ${view}: ${error}`);
      return [];
    });
  }

  /** Looks once for the local file of a source without breakpoints */
  private find_local_file(view: number, file: string): Promise<void> {
    const key = `${view}|${file}`;
    return cached(this.searches, key, async () => {
      const { source, ambiguous } = await this.search_local_file(view, file);
      if (ambiguous)
        this.output(`${file}: several files in VS Code match, so the source of IBM i is shown. Set a breakpoint in the right file to use it.\n`);
      if (!source || this.client_sources.has(key))
        return;
      this.set_client_source(view, file, source);
      this.env.log(`${file}: ${source.path}`);
      // The text isn't needed, but the host program warns if the source was changed after the compilation
      void this.request("SOURCE", [view]).catch(error => this.env.log(`Source of view ${view}: ${error}`));
    }).catch(error => this.env.log(`Search for ${file}: ${error}`));
  }

  private async search_local_file(view: number, file: string): Promise<{ source?: ClientSource, ambiguous?: boolean }> {
    const candidates = await this.env.find_files(file);
    if (this.is_sql_routine(view)) {
      const found = await this.search_sql_file(view, [...this.breakpoints.keys(), ...candidates].filter(is_sql_path));
      if (found.source || found.ambiguous)
        return found;
      const others = await this.search_sql_file(view, await this.env.find_sql_files());
      if (others.source || others.ambiguous)
        return others;
    }
    const { path, ambiguous } = best_local_file(file, candidates.filter(candidate => this.has_same_lines(view, file, candidate)));
    return { source: path ? { path } : undefined, ambiguous };
  }

  /** The file that has the statements of an SQL routine */
  private async search_sql_file(view: number, paths: string[]): Promise<{ source?: ClientSource, ambiguous?: boolean }> {
    const text = await this.sql_source(view);
    const name = view_routine(text)?.name;
    if (!name)
      return {};
    const files = await Promise.all([...new Set(paths)].map(async path => {
      const content = await this.read_file(path);
      const found = content.toUpperCase().includes(name.toUpperCase()) ? new SqlFile(content).find(text) : undefined;
      return found ? [{ path, lines: found.lines, score: found.lines.quality + (found.is_same_schema ? 1 : 0) }] : [];
    }));
    const [first, second] = files.flat().sort((a, b) => b.score - a.score);
    return first && first.score === second?.score ? { ambiguous: true } : { source: first };
  }

  private async read_file(path: string): Promise<string> {
    return this.env.read_file(path).catch(error => {
      this.env.log(`${path}: ${error}`);
      return "";
    });
  }

  private set_client_source(view: number, file: string, { path, lines }: ClientSource): void {
    this.client_sources.set(`${view}|${file}`, { path, lines });
    const key = `${view}|${path}`;
    if (!lines?.is_changed || this.changed_files.has(key))
      return;
    this.changed_files.add(key);
    const module = this.views.find(({ index }) => index === view)?.module;
    this.output(`${path}: this file has other statements than ${module}. If it was changed after the routine was created, breakpoints and stops can be at wrong lines there.\n`);
  }

  /**
   * View and file for a source of VS Code: first by its path, then by the name of the module. It is not sure if
   * there are other folders: a program that isn't known yet can have a source with the same name.
   */
  private async find_view(source: DapSource): Promise<SourceTarget | undefined> {
    if (source.sourceReference) {
      // It can be a source of another program, from an earlier session, or the same one in another session
      const view = this.views.find(({ reference }) => is_same_source(reference, source.sourceReference!));
      return view && { view: view.index, file: "", is_sure: true };
    }
    const path = source.path ?? "";
    let best: { view: number, file: string, score: number } | undefined;

    // All at once: with many modules, waiting for each answer takes too long
    const text_views = await Promise.all(this.views.filter(view => view.type === "*TEXT").map(async view =>
      ({ ...view, files: new Set((await this.view_segments(view.index)).map(segment => segment.file)) })));
    for (const view of text_views) {
      for (const file of view.files) {
        const score = file && !is_precompiler_source(file) && this.has_same_lines(view.index, file, path) ? match_score(path, file) : 0;
        if (score > (best?.score ?? 0))
          best = { view: view.index, file, score };
      }
    }
    if (best)
      return { ...best, is_sure: is_full_match(path, best.file) };

    const name = source_name(path);
    // Not if the file is known: order.h is not the source of the module ORDER with the file order.c
    const by_module = text_views.find(view => view.module === name && !this.is_sql_routine(view.index) && ![...view.files].some(file => source_name(file) === name));
    return by_module && { view: by_module.index, file: "", is_sure: false };
  }

  private async set_breakpoints(args: Record<string, unknown>): Promise<unknown> {
    return this.in_queue(() => this.change_stops(() => this.replace_breakpoints(args)));
  }

  /** One after the other: VS Code sends the breakpoints of several files at once */
  private async in_queue(action: () => Promise<unknown>): Promise<unknown> {
    this.queued++;
    const result = this.breakpoint_queue.then(action).finally(() => { this.queued--; });
    this.breakpoint_queue = result.catch(() => undefined);
    return result;
  }

  private async replace_breakpoints(args: Record<string, unknown>): Promise<unknown> {
    const source = (args.source ?? {}) as DapSource;
    const wanted = (args.breakpoints ?? []) as ({ line: number } & BreakpointOptions)[];
    const key = source.sourceReference ? `#${source.sourceReference}` : source.path ?? "";

    this.waiting_sources.delete(key);
    const { old, active } = await this.clear_breakpoints(key);
    if (wanted.length === 0)
      return { breakpoints: [] };

    const routines = await this.own_routines(source);
    if (routines)
      return { breakpoints: await this.replace_routine_breakpoints(key, source, routines, wanted, active, old) };

    const target = await this.find_target(source);
    const breakpoints = target && await this.set_source_breakpoints(source, target, wanted, active, old);
    if (target?.is_sure)
      return { breakpoints };
    const waiting = wanted.map(breakpoint => ({ ...breakpoint, id: this.breakpoint_id++ }));
    this.waiting_sources.set(key, { source, target, breakpoints: waiting });
    if (breakpoints)
      return { breakpoints: breakpoints.map((state, index) => ({ id: waiting[index].id, ...state })) };
    const message = await this.missing_view_message(source) ?? UNKNOWN_SOURCE;
    return { breakpoints: waiting.map(({ id, line }) => ({ id, verified: false, line, message })) };
  }

  /** The SQL routines of a file, or undefined if it has none */
  private async own_routines({ path, sourceReference }: DapSource): Promise<SqlFile | undefined> {
    if (!path || sourceReference || !is_sql_path(path))
      return undefined;
    const file = new SqlFile(await this.read_file(path));
    return file.routines.length > 0 ? file : undefined;
  }

  private async replace_routine_breakpoints(key: string, source: DapSource, routines: SqlFile, wanted: ({ line: number } & BreakpointOptions)[],
      active: Breakpoint[], old: Breakpoint[]): Promise<BreakpointState[]> {
    const breakpoints = wanted.map(breakpoint => ({ ...breakpoint, id: this.breakpoint_id++ }));
    const states = await this.set_routine_breakpoints(source, routines, breakpoints, active, old);
    const waiting = breakpoints.filter(breakpoint => !states.has(breakpoint));
    if (waiting.length > 0)
      this.waiting_sources.set(key, { source, routines, breakpoints: waiting });
    return Promise.all(breakpoints.map(async breakpoint => states.get(breakpoint)
      ?? { id: breakpoint.id, verified: false, line: breakpoint.line, message: await this.missing_routine_message(routines.routine_at(breakpoint.line)!) }));
  }

  /** Every routine of a file is a program of its own. The result has no breakpoints of routines that aren't known yet */
  private async set_routine_breakpoints(source: DapSource, routines: SqlFile, wanted: WaitingBreakpoint[],
      active: Breakpoint[], old: Breakpoint[]): Promise<Map<WaitingBreakpoint, BreakpointState>> {
    const result = new Map<WaitingBreakpoint, BreakpointState>();
    const missing = new Map<SqlRoutine, WaitingBreakpoint[]>();
    for (const breakpoint of wanted) {
      const routine = routines.routine_at(breakpoint.line);
      if (routine)
        missing.set(routine, [...missing.get(routine) ?? [], breakpoint]);
      else
        result.set(breakpoint, { id: breakpoint.id, verified: false, line: breakpoint.line, message: NO_CODE });
    }
    const find = async () => {
      for (const [routine, target] of await this.find_routines(routines)) {
        const breakpoints = missing.get(routine) ?? [];
        if (!missing.delete(routine))
          continue;
        const states = await this.set_source_breakpoints(source, target, breakpoints, active, old);
        breakpoints.forEach((breakpoint, index) => result.set(breakpoint, { id: breakpoint.id, ...states[index] }));
      }
      return missing.size === 0 ? true : undefined;
    };
    if (missing.size > 0 && !await find() && await this.load_bound_programs())
      await find();
    if (missing.size > 0)
      await this.load_called_programs(find);
    return result;
  }

  /** The debug views of the routines of a file */
  private async find_routines(routines: SqlFile): Promise<Map<SqlRoutine, SourceTarget>> {
    const best = new Map<SqlRoutine, { target: SourceTarget, score: number }>();
    const found = await Promise.all(this.routine_views().map(async view => {
      const [match, [segment]] = [routines.find(await this.sql_source(view)), await this.view_segments(view)];
      return match ? [{ ...match, target: { view, file: segment?.file ?? "", is_sure: true, lines: match.lines } }] : [];
    }));
    for (const { routine, lines, is_same_schema, target } of found.flat()) {
      const score = lines.quality + (is_same_schema ? 1 : 0);
      if (score > (best.get(routine)?.score ?? 0))
        best.set(routine, { target, score });
    }
    return new Map([...best].map(([routine, { target }]) => [routine, target]));
  }

  /** The views with the formatted source of the SQL routines */
  private routine_views(): number[] {
    return this.views.filter(({ index, type }) => type === "*TEXT" && this.is_sql_routine(index) && this.module_views(index)[0].index === index)
      .map(({ index }) => index);
  }

  private async missing_routine_message({ kind, name }: SqlRoutine): Promise<string> {
    for (const view of this.routine_views()) {
      const routine = view_routine(await this.sql_source(view));
      if (routine?.kind === kind && routine.name === name)
        return `${name} was created from another source than this one, so the lines can't be compared. ${await this.right_source(view)}`;
    }
    return UNKNOWN_SOURCE;
  }

  /** Where breakpoints of an SQL routine work in any case */
  private async right_source(view: number): Promise<string> {
    const [segment] = await this.view_segments(view);
    const is_program = this.views.find(({ index }) => index === view)?.program_type === "*PGM";
    return `Set the breakpoint in ${segment?.file ? `the member ${segment.file}` : "the source that is shown at a stop"}${is_program ? ", or a function breakpoint for main" : ""}.`;
  }

  /** Is it a procedure, function or trigger in SQL? */
  private is_sql_routine(view: number): boolean {
    return this.module_views(view).some(({ description }) => /\bSQL Object Processor\b/i.test(description));
  }

  /**
   * IBM i formats the source of an SQL routine, see sqlSource.ts. Without comparing the statements, only the member
   * that it has made of it has the lines of the debug view, not a file of the user.
   */
  private has_same_lines(view: number, file: string, path: string): boolean {
    return !this.is_sql_routine(view) || is_same_file(path, file);
  }

  /** The program is known, but it has no view of this source, only a listing or the temporary one of the SQL precompiler */
  private async missing_view_message(source: DapSource): Promise<string | undefined> {
    const name = source_name(source.path ?? "");
    const routine = this.views.find(({ index, module, type }) => module === name && type === "*TEXT" && this.is_sql_routine(index));
    if (routine)
      return `No CREATE statement was found in this file that can be compared with ${name}. ${await this.right_source(this.module_views(routine.index)[0].index)}`;
    const opm = this.views.find(({ module, type, description }) => module === name && description === OPM_VIEWS[type]);
    if (opm && this.module_views(opm.index).every(({ type }) => type === "*LISTING"))
      return `Program ${opm.program} only has a listing. Compile it with OPTION(*SRCDBG), or set the breakpoint in the listing.`;
    for (const { index, module, type } of this.views) {
      if (type === "*TEXT" && (await this.view_segments(index)).some(({ file }) => is_precompiler_source(file) && [module, source_name(file)].includes(name)))
        return `Module ${module} has no debug view of this source, only of a temporary one of the SQL precompiler. Compile it with DBGVIEW(*SOURCE), in COBOL also from a source member. Or set the breakpoint in the listing.`;
    }
    return undefined;
  }

  /** Returns undefined if none of the known programs has this source */
  private async find_target(source: DapSource): Promise<SourceTarget | undefined> {
    let target = await this.find_view(source);
    if (!target?.is_sure && await this.load_bound_programs())
      target = await this.find_view(source);
    return target ?? this.load_called_programs(() => this.find_view(source));
  }

  private async set_source_breakpoints(source: DapSource, target: SourceTarget, wanted: ({ line: number } & BreakpointOptions)[],
      active: Breakpoint[], old: Breakpoint[]): Promise<BreakpointState[]> {
    if (source.path && !source.sourceReference)
      this.set_client_source(target.view, target.file, { path: source.path, lines: target.lines });

    const segments = target.file ? await this.view_segments(target.view) : [];
    const breakpoints: BreakpointState[] = [];
    for (const breakpoint of wanted) {
      const { line } = breakpoint;
      const file_line = target.lines ? target.lines.to_view(line) : line;
      const view_line = file_line !== undefined && target.file ? file_to_view(segments, target.file, file_line) : file_line;
      if (view_line === undefined) {
        breakpoints.push({ verified: false, line, message: NO_CODE });
        continue;
      }
      try {
        const added = await this.add_breakpoint(active, old, target.view, view_line, breakpoint);
        const position = view_to_file(segments, added.line);
        breakpoints.push({ verified: true, line: position.file === target.file ? target.lines?.to_file(position.line) ?? position.line : line });
      } catch (error) {
        breakpoints.push({ verified: false, line, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return breakpoints;
  }

  /** The breakpoints of a source belong to another one with the same name: remove them there */
  private async leave_target(key: string, { source, target }: WaitingSource): Promise<void> {
    await this.clear_breakpoints(key);
    const place = `${target!.view}|${target!.file}`;
    if (this.client_sources.get(place)?.path !== source.path)
      return;
    // So that one has another local file: one with breakpoints there, or it is searched
    this.client_sources.delete(place);
    this.searches.delete(place);
    const other = [...this.waiting_sources].find(([other_key, { target }]) => other_key !== key && target && `${target.view}|${target.file}` === place);
    if (other?.[1].source.path)
      this.client_sources.set(place, { path: other[1].source.path });
  }

  /** More programs are known: set the breakpoints that belong to them, or move them there, and tell VS Code */
  private async set_waiting_breakpoints(): Promise<void> {
    const changed = (breakpoint: object) => this.event("breakpoint", { reason: "changed", breakpoint });
    for (const [key, waiting] of [...this.waiting_sources]) {
      const { source, routines, breakpoints, target: before } = waiting;
      if (routines) {
        const states = await this.set_routine_breakpoints(source, routines, breakpoints, this.breakpoint_list(key), []);
        waiting.breakpoints = breakpoints.filter(breakpoint => !states.has(breakpoint));
        if (waiting.breakpoints.length === 0)
          this.waiting_sources.delete(key);
        states.forEach(changed);
        continue;
      }
      const target = await this.find_target(source);
      if (!target || before && before.view === target.view && before.file === target.file)
        continue;
      if (before)
        await this.leave_target(key, waiting);
      const result = await this.set_source_breakpoints(source, target, breakpoints, this.breakpoint_list(key), []);
      if (target.is_sure)
        this.waiting_sources.delete(key);
      else
        waiting.target = target;
      result.forEach((state, index) => changed({ id: breakpoints[index].id, ...state }));
    }
    for (const breakpoint of this.function_breakpoints) {
      const was_set = breakpoint.positions.size > 0;
      const message = await this.set_function_breakpoint(breakpoint, this.breakpoint_list(FUNCTION_BREAKPOINTS), []);
      if (!was_set && breakpoint.positions.size > 0)
        changed({ id: breakpoint.id, verified: true, message });
    }
  }

  private breakpoint_list(key: string): Breakpoint[] {
    const list = this.breakpoints.get(key) ?? [];
    this.breakpoints.set(key, list);
    return list;
  }

  /** Breakpoints at the first statement of a procedure */
  private async replace_function_breakpoints(args: Record<string, unknown>): Promise<unknown> {
    const { old, active } = await this.clear_breakpoints(FUNCTION_BREAKPOINTS);
    this.function_breakpoints = ((args.breakpoints ?? []) as ({ name: string } & BreakpointOptions)[])
      .map(({ name, ...options }) => ({ id: this.breakpoint_id++, name: name.trim(), options, positions: new Set() }));
    const breakpoints: unknown[] = [];
    for (const breakpoint of this.function_breakpoints) {
      const message = await this.set_function_breakpoint(breakpoint, active, old);
      breakpoints.push({ id: breakpoint.id, verified: breakpoint.positions.size > 0, message });
    }
    return { breakpoints };
  }

  /** In all procedures of this name that don't have it yet. Returns the message if one of them can't have it */
  private async set_function_breakpoint({ name, options, positions }: FunctionBreakpoint, active: Breakpoint[], old: Breakpoint[]): Promise<string | undefined> {
    if (!name)
      return "Enter the name of a procedure";
    let message: string | undefined;
    try {
      for (const { view, line } of await this.find_procedures(name)) {
        const position = `${view}|${line}`;
        if (positions.has(position))
          continue;
        try {
          await this.add_breakpoint(active, old, view, line, options);
          positions.add(position);
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
      }
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    return message;
  }

  /** Set a breakpoint and add it to a list. Old: the breakpoints before, for their hit counts */
  private async add_breakpoint(list: Breakpoint[], old: Breakpoint[], view: number, line: number, options: BreakpointOptions,
      own: Pick<Breakpoint, "is_start" | "is_entry" | "is_renewal" | "procedure" | "is_loop" | "first" | "is_once"> = {}): Promise<Breakpoint> {
    const [text, hit_text] = [options.condition?.trim() ?? "", options.hitCondition?.trim() ?? ""];
    const hit = hit_text ? parse_hit_condition(hit_text) : undefined;
    const { condition, check } = text ? await this.breakpoint_condition(view, line, text) : { condition: "", check: undefined };
    const key = (line: number) => [view, line, text, hit_text, options.logMessage ?? ""].join("|");
    const hits = (line: number) => old.find(other => other.key === key(line))?.hits ?? 0;
    const breakpoint: Breakpoint = { view, line, statement: 0, text, condition, check, hit, hits: hits(line), is_counted: false,
      host_hit: hit_text ? host_hit_condition(hit_text) : undefined, log: options.logMessage || undefined, ...own, key: key(line) };
    let position: { line: number, statement: number, hits?: number };
    this.adding = breakpoint;
    try {
      position = await this.request_new_breakpoint(breakpoint).catch(async error => {
        // IBM i can't compare everything that is a number in SQL
        if (!check || !condition || !(error instanceof HostError)
            || !is_own_check(error.message_id, check, this.language(view)) && !await this.sql_declarations(view))
          throw error;
        breakpoint.condition = "";
        return this.request_breakpoint(breakpoint, true);
      });
    } finally {
      this.adding = undefined;
    }
    const { line: real_line, statement } = position;
    this.take_hits(view, statement, position.hits);
    Object.assign(breakpoint, { line: real_line, statement, key: key(real_line) });
    if (real_line !== line && hits(real_line) > 0)
      breakpoint.hits = await this.count_hits(breakpoint, hits(real_line));
    // It replaces one at the same statement
    const replaced = list.findIndex(other => other.view === view && other.statement === statement);
    if (replaced >= 0)
      list.splice(replaced, 1);
    list.push(breakpoint);
    if ((breakpoint.condition || breakpoint.is_counted) && this.at_statement(view, statement).length > 1)
      await this.set_statement_breakpoint(breakpoint);
    return breakpoint;
  }

  /**
   * The breakpoints at a stop. In SQL, a line has many statements of the generated C program. IBM i tells the
   * first one for a breakpoint there, but it can stop at the next one.
   */
  private at_stop({ view, line, statement }: StopInfo, all = [...this.breakpoints.values()].flat()): Breakpoint[] {
    const exact = this.at_statement(view, statement, all);
    if (exact.length > 0)
      return exact;
    const same_line = all.find(other => other.view === view && other.line === line);
    return this.at_statement(view, same_line?.statement ?? statement - 1, all);
  }

  /** All breakpoints at a statement: those of other debug views of the module, and of procedures */
  private at_statement(view: number, statement: number, all = [...this.breakpoints.values()].flat()): Breakpoint[] {
    const module = this.module_key(view);
    return statement > 0 ? all.filter(other => other.statement === statement && this.module_key(other.view) === module) : [];
  }

  /**
   * IBM i has only one breakpoint per statement, with one condition. If there are several here, it has no
   * condition and no hit count, and the extension checks them.
   */
  private async set_statement_breakpoint(breakpoint: Breakpoint): Promise<void> {
    const { view, statement } = breakpoint;
    const is_alone = this.at_statement(view, statement).length === 1;
    const { hits } = await this.request_breakpoint(breakpoint, is_alone);
    if (!is_alone)
      this.take_hits(view, statement, hits);
  }

  /** The same for a new one. In C, IBM i only tells if the condition is valid, see Breakpoint.untested */
  private async request_new_breakpoint(breakpoint: Breakpoint): Promise<{ line: number, statement: number, hits?: number }> {
    const { view, line, check, condition } = breakpoint;
    if (!check || !condition || !is_c(this.language(view)) || await this.sql_declarations(view))
      return this.request_breakpoint(breakpoint, true);
    // The program can stop there before the answer comes
    breakpoint.untested = condition;
    breakpoint.condition = "";
    try {
      const { fields } = await this.request("BREAK", [view, line, condition]);
      const position = await this.request_breakpoint(breakpoint, true);
      return { ...position, hits: fields[2] ? Number(fields[2]) : position.hits };
    } catch (error) {
      breakpoint.condition = condition;
      breakpoint.untested = undefined;
      throw error;
    }
  }

  /** The program is at this breakpoint for the first time, so its types are known, see Breakpoint.untested */
  private async test_condition(breakpoint: Breakpoint, stop: StopInfo): Promise<void> {
    const { check, untested = "" } = breakpoint;
    breakpoint.untested = undefined;
    const is_wrong = !check || await this.stop_frame(stop).then(frame => this.variables.is_compared_wrong(check, frame)).catch(() => true);
    if (is_wrong)
      return;
    const is_idle = this.queued === 0;
    const done = this.in_queue(async () => {
      if (!this.at_statement(breakpoint.view, breakpoint.statement).includes(breakpoint))
        return;
      breakpoint.condition = untested;
      await this.set_statement_breakpoint(breakpoint);
    }).catch(error => {
      breakpoint.condition = "";
      this.env.log(`Condition in line ${breakpoint.line}: ${error}`);
    });
    // As in load_new_views
    if (is_idle)
      await done;
  }

  /** The host program can only count if IBM i checks the condition. Hits: those of a breakpoint that was replaced */
  private async request_breakpoint(breakpoint: Breakpoint, is_alone: boolean): Promise<{ line: number, statement: number, hits?: number }> {
    const { view, line, text, condition, host_hit, hits } = breakpoint;
    const count = is_alone && (!text || condition) ? host_hit : undefined;
    const was_counted = breakpoint.is_counted;
    // The program can stop there before the answer comes
    breakpoint.is_counted = was_counted || count !== undefined;
    try {
      const { fields } = await this.request("BREAK", [view, line, ...count ? [condition, count, hits] : is_alone && condition ? [condition] : []]);
      return { line: Number(fields[0]), statement: Number(fields[1]), hits: fields[2] ? Number(fields[2]) : undefined };
    } catch (error) {
      breakpoint.is_counted = was_counted;
      throw error;
    }
  }

  /** The host program doesn't count the hits at this statement any more */
  private take_hits(view: number, statement: number, hits: number | undefined): void {
    for (const breakpoint of this.at_statement(view, statement)) {
      if (breakpoint.is_counted)
        breakpoint.hits = hits ?? breakpoint.hits;
      breakpoint.is_counted = false;
    }
  }

  /**
   * Remove the breakpoints of a source. Returns them, and the new list. That has those that could not be removed:
   * the next time, they are tried again.
   */
  private async clear_breakpoints(key: string): Promise<{ old: Breakpoint[], active: Breakpoint[] }> {
    const old = this.breakpoints.get(key) ?? [];
    // The program may be running, so each one is known until it is removed
    const active = [...old];
    this.breakpoints.set(key, active);
    for (const breakpoint of old)
      await this.remove_breakpoint(active, breakpoint);
    return { old, active };
  }

  /** It stays in its list if it can't be removed */
  private async remove_breakpoint(list: Breakpoint[], breakpoint: Breakpoint): Promise<void> {
    try {
      const { fields: [, , hits] } = await this.request("CLEAR", [breakpoint.view, breakpoint.line]);
      this.take_hits(breakpoint.view, breakpoint.statement, hits ? Number(hits) : undefined);
    } catch (error) {
      this.output(`The breakpoint in line ${await this.shown_line(breakpoint)} could not be removed. ${error instanceof Error ? error.message : String(error)}\n`);
      return;
    }
    list.splice(list.indexOf(breakpoint), 1);
    this.replaced.push(breakpoint);
    // That was also the breakpoint of the others at this statement
    const other = this.at_statement(breakpoint.view, breakpoint.statement).pop();
    if (other)
      await this.set_statement_breakpoint(other)
        .catch(async error => this.output(`The breakpoint in line ${await this.shown_line(other)} of another debug view is lost: ${error}\n`));
  }

  /** Watches are data breakpoints in VS Code */
  private async watch_info(args: Record<string, unknown>): Promise<unknown> {
    const name = String(args.name ?? "").trim();
    const entry = this.variables.entry(Number(args.variablesReference), name)
      ?? { expression: name, frame: args.frameId ? await this.scope_frame(args.frameId) : undefined };
    return this.watches.info(entry.expression, entry.frame);
  }

  // ---- Threads ----

  private thread_number(id: string): number {
    if (!this.thread_ids.includes(id))
      this.thread_ids.push(id);
    return this.thread_ids.indexOf(id) + 1;
  }

  /** ID of the thread in a request, empty = the one that has stopped */
  private thread(args: Record<string, unknown>): string {
    return this.thread_ids[Number(args.threadId) - 1] ?? "";
  }

  /** While the program runs, VS Code gets the threads of the last stop */
  private async list_threads(): Promise<{ id: number, name: string }[]> {
    if (this.stop) {
      const { data } = await this.request("THREADS").catch(error => {
        this.env.log(`Threads: ${error}`);
        return { data: [] as string[][] };
      });
      const name = (id: string, is_initial: boolean) => `${is_initial ? "Initial thread" : "Thread"} ${id.replace(/^0+/, "")}`;
      this.threads = data.map(([id, is_initial]) =>
        ({ id: this.thread_number(id), name: data.length === 1 ? this.job : name(id, is_initial === "1") }));
    }
    return this.threads.length > 0 ? this.threads : [{ id: 1, name: this.job || "Job" }];
  }

  // ---- Call stack ----

  /**
   * A line of an SQL routine has many statements of the generated C program. A step runs all of them. The same for an
   * SQL statement in RPG, COBOL or C: the precompiler makes several statements of it, all with its line (seen on 7.5).
   */
  private async step(type: string, thread: string): Promise<void> {
    this.sql_step = type !== "OUT" && await this.is_sql_shown(thread) ? type : undefined;
    await this.request("STEP", [type, thread, ...this.sql_step ? ["LINE"] : []]);
  }

  /** Not if the user has chosen the listing of the C program */
  private async is_sql_shown(thread: string): Promise<boolean> {
    if (!this.stop)
      return false;
    const frame = (await this.load_frames(this.stop, thread || this.stop.thread).catch(() => [])).find(({ view }) => view >= 0);
    if (frame === undefined || !this.module_views(frame.view).some(({ description }) => /\bSQL\b/i.test(description)))
      return false;
    const { view } = await this.shown_position(frame);
    if (view !== frame.view && this.is_readable(frame.view, frame.line))
      return false;
    return this.routine_views().includes(view) || is_embedded_sql(await this.shown_text(frame));
  }

  /** The current line. A local file is there already, but a long source takes some time to come from IBM i */
  private async shown_text(frame: Frame): Promise<string> {
    const { source, line } = await this.describe_frame(frame);
    const file = source?.path ? await this.env.read_file(source.path).catch(() => undefined) : undefined;
    const shown = await this.shown_position(frame);
    return (file === undefined ? (await this.sql_source(shown.view))[shown.line - 1] : file.split(/\r?\n/)[line - 1]) ?? "";
  }

  /** At the end of a step in SQL: is it a line like THEN? */
  private async is_between_statements({ view, line }: StopInfo): Promise<boolean> {
    return this.sql_step !== undefined && this.routine_views().includes(view) && is_only_keyword((await this.sql_source(view))[line - 1]);
  }

  private forget_stop(): void {
    this.stop = undefined;
    this.stacks.clear();
    this.frames = [];
    this.is_new_stop = true;
    this.variables.forget_stop();
  }

  private load_frames(stop: StopInfo, thread: string): Promise<Frame[]> {
    let stack = this.stacks.get(thread);
    if (stack)
      return stack;
    stack = this.request("STACK", [thread]).then(
      answer => answer.data.map(([program, library, module, procedure, statement, view, line, scope]) =>
        ({ thread, program, library, module, procedure, statement: Number(statement), view: Number(view), line: Number(line), scope: Number(scope ?? 0) })),
      error => {
        this.env.log(`Call stack: ${error}`);
        return [];
      }).then(frames => {
        // Without a program it is a placeholder, so that VS Code shows the program as stopped
        const known = frames.length > 0 || thread !== stop.thread ? frames : [{ ...stop, procedure: "" }];
        if (this.stop === stop)
          this.frames.push(...known);
        return known;
      });
    this.stacks.set(thread, stack);
    return stack;
  }

  private async frame(id: unknown): Promise<Frame | undefined> {
    if (!this.stop)
      throw new Error("The program is running");
    // VS Code can only know the entries of a call stack it has read, but it may ask for the first one early
    if (this.frames.length === 0)
      await this.load_frames(this.stop, this.stop.thread);
    return this.frames[Number(id) - 1];
  }

  /** The system programs above the stop position, for example after a pause, use the position below them */
  private async scope_frame(id: unknown): Promise<Frame | undefined> {
    const selected = await this.frame(id);
    if (!selected || selected.view >= 0)
      return selected;
    const frames = await this.load_frames(this.stop!, selected.thread);
    const position = frames.findIndex(frame => frame.view >= 0);
    if (position < frames.indexOf(selected))
      throw new Error("This entry of the call stack has no debug data");
    return frames[position];
  }

  private async stack_trace(args: Record<string, unknown>): Promise<unknown> {
    const stop = this.stop;
    const thread = this.thread(args) || (stop?.thread ?? "");
    const frames = stop ? await this.load_frames(stop, thread) : [];
    const first = Number(args.startFrame ?? 0);
    const selected = frames.slice(first, args.levels ? first + Number(args.levels) : undefined);
    const result: unknown[] = [];
    for (const frame of selected)
      result.push({ id: this.frames.indexOf(frame) + 1, column: 1, ...await this.describe_frame(frame) });
    return { stackFrames: result, totalFrames: frames.length };
  }

  private async describe_frame(frame: Frame): Promise<{ name: string, line: number, source?: DapSource, presentationHint?: string }> {
    if (!frame.program)
      return { name: "Stopped (position unknown)", line: 0 };
    const program = `${frame.library}/${frame.program}`;
    const inside = [frame.module, frame.procedure].filter(name => name && name !== frame.program);
    const name = inside.length > 0 ? `${inside.pop()} (${[program, ...inside].join(", ")})` : program;
    if (frame.view < 0)
      return { name: frame.statement > 0 ? `${name} statement ${frame.statement}` : name, line: 0, presentationHint: "subtle" };

    if (!this.views.some(view => view.index === frame.view))
      await this.load_new_views();
    const shown = await this.shown_position(frame);
    const view = this.views.find(entry => entry.index === shown.view);
    const position = view_to_file(view?.type === "*TEXT" ? await this.view_segments(shown.view) : [], shown.line);
    if (position.file && !shown.as_text && !this.client_source(shown.view, position.file))
      await this.find_local_file(shown.view, position.file);
    const { path, lines } = (shown.as_text ? undefined : this.client_source(shown.view, position.file)) ?? {};
    const source: DapSource = path
      ? { name: path.split(/[\\/]/).pop(), path }
      : {
          name: this.view_name(view, frame.program),
          origin: view?.description || view?.type,
          sourceReference: view?.reference,
        };
    return { name, source, line: path ? lines?.to_file(position.line) ?? position.line : shown.line };
  }

  private async source(args: Record<string, unknown>): Promise<unknown> {
    const reference = Number((args.source as DapSource | undefined)?.sourceReference || args.sourceReference);
    if (!reference)
      throw new Error("This source is not available");
    const view = this.views.find(entry => is_same_source(entry.reference, reference));
    if (!view)
      throw new Error("This source is from another debug session");
    try {
      const is_new = !this.missing.has(view.index);
      const lines = [...await this.cached_text(view.index)];
      const missing = [...this.missing.get(view.index) ?? []];
      // The first line of every gap tells which file is missing
      const files = await this.missing_files(view.index, missing);
      missing.forEach((line, index) => {
        if (index === 0 || missing[index - 1] !== line - 1 || files[index] !== files[index - 1])
          lines[line - 1] = `(This part of the source can't be read${files[index] ? `: ${files[index]}` : ""})`;
      });
      if (is_new && missing.length > 0)
        this.show_listing(view.index);
      return { content: lines.join("\n") };
    } catch (error) {
      if (!this.unreadable.has(view.index) && !this.chosen_views.has(this.module_key(view.index)) && this.is_source_gone(view.index, error))
        this.show_listing(view.index);
      throw error;
    }
  }

  /** An entry further down in the call stack can't be shown in the source: VS Code reads the call stack again, now with the listing */
  private show_listing(view: number): void {
    const is_needed = this.frames.some(frame => this.module_key(frame.view) === this.module_key(view));
    if (is_needed && !this.chosen_views.has(this.module_key(view)) && this.listing_for(view) !== undefined && this.can_invalidate && this.stop)
      this.event("invalidated", { areas: ["stacks"] });
  }

  private async evaluate(args: Record<string, unknown>): Promise<unknown> {
    const expression = String(args.expression ?? "").trim();
    if (!expression)
      return { result: "", variablesReference: 0 };
    if (args.context === "watch") {
      if (this.is_new_stop)
        this.vscode_watch = new Set();
      this.is_new_stop = false;
      this.vscode_watch.add(expression);
    }
    const frame = args.frameId ? await this.scope_frame(args.frameId) : undefined;
    const is_change = is_assignment(expression, frame ? this.language(frame.view) : "");
    if (args.context === "watch" && is_change) {
      // It would change the variable at every stop
      this.vscode_watch.delete(expression);
      throw new Error("Use the Debug Console to change a variable");
    }
    if (args.context === "hover" && !is_hover_name(expression, frame ? this.language(frame.view) : ""))
      throw new Error("Not a variable");
    if (frame && frame.view >= 0 && !is_change) {
      // Only here, a text is read completely if it is very long. That takes some time
      const with_all = args.context === "repl" || args.context === "clipboard";
      const { value, variablesReference, indexedVariables } = await this.variables.expression_child(expression, expression, frame, undefined, with_all);
      return { result: value, variablesReference, indexedVariables };
    }
    const data = await this.variables.assign(expression, frame);
    if (args.context === "repl" && is_change && this.can_invalidate)
      this.event("invalidated", { areas: ["variables"] });
    const result = data.length === 1 ? shown_value(data[0]) : data.map(entry => `${entry[0]} = ${shown_value(entry)}`).join("\n");
    return { result, variablesReference: 0 };
  }

  /** Suggestions in the Debug Console */
  private async completions(args: Record<string, unknown>): Promise<unknown> {
    const line = String(args.text ?? "").split("\n")[Number(args.line ?? 1) - 1] ?? "";
    const frame = this.stop && await this.scope_frame(args.frameId ?? 1).catch(() => undefined);
    if (!frame || frame.view < 0)
      return { targets: [] };
    const { items, length } = completions(line.slice(0, Number(args.column ?? 1) - 1), await this.variables.names(frame), this.language(frame.view));
    return { targets: items.map(item => ({ ...item, length })) };
  }

  // ---- Messages ----

  private request(command: string, args: (string | number)[] = []) {
    if (!this.host)
      throw new Error("The debug session is not active");
    if (["GO", "STEP", "SKIP"].includes(command))
      this.watch_over();
    return this.host.request(command, args);
  }

  private respond(request: DapRequest, success: boolean, body: unknown, message?: string): void {
    this.post({ type: "response", request_seq: request.seq, command: request.command, success, body, message });
  }

  private event(event: string, body?: unknown): void {
    this.post({ type: "event", event, body });
  }

  private output(text: string): void {
    this.event("output", { category: "console", output: text });
  }

  private post(message: { type: string } & Record<string, unknown>): void {
    this.send({ seq: this.seq++, ...message });
  }
}
