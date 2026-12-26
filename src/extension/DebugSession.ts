import { HostChannel, HostClient, HostError } from "./HostClient";
import { check_condition, Condition, debugger_condition, is_c, parse_condition } from "../shared/condition";
import { listing_variables, resolve_sql_names, SqlVariable, sql_variables } from "../shared/sqlRoutine";
import { job_name, object_name, qualified_name, qualified_names } from "../shared/names";
import { parse_stop, StopInfo, StopReason } from "../shared/protocol";
import { best_local_file, file_to_view, match_score, Segment, source_name, source_reference, view_to_file } from "../shared/sourceMap";
import { string_list } from "../shared/profiles";
import { PartialValueError, shown_value } from "../shared/variables";
import { Frame, SessionContext } from "./sessionTypes";
import { Variables } from "./Variables";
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
  /** User profile of the connection */
  current_user(): Promise<string>;
  /** Files in VS Code that have the name of this source: LIBRARY/FILE/MEMBER or an IFS path */
  find_files(host_file: string): Promise<string[]>;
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
}

interface Breakpoint {
  view: number;
  line: number;
  /** Line of the statement view. IBM i has one breakpoint per statement, for all views of the module. */
  statement: number;
  condition: string;
}

/** A debug view the user can choose for a module */
export interface DebugViewChoice {
  view: number;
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
  /** Views the user has chosen, by module */
  private readonly chosen_views = new Map<string, number>();
  private readonly segments = new Map<number, Promise<Segment[]>>();
  /** Path in VS Code for a file of a view: from a breakpoint in it, or found by its name */
  private readonly client_paths = new Map<string, string>();
  private readonly searches = new Map<string, Promise<void>>();
  private readonly breakpoints = new Map<string, Breakpoint[]>();
  private breakpoint_queue: Promise<unknown> = Promise.resolve();

  private stop: StopInfo | undefined;
  /** Call stacks of the threads since the last stop */
  private readonly stacks = new Map<string, Promise<Frame[]>>();
  /** All entries of these call stacks. The number for VS Code is the index + 1. */
  private frames: Frame[] = [];
  /** IDs of the threads. The number for VS Code is the index + 1. */
  private readonly thread_ids: string[] = [];
  private threads: { id: number, name: string }[] = [];
  private readonly variables: Variables;
  private readonly sql_modules = new Map<string, Promise<SqlVariable[] | undefined>>();
  private readonly watches: Watches;
  private can_invalidate = false;
  /** The user has chosen Pause, and the program has not stopped since then */
  private is_pause_wanted = false;
  /** What VS Code has in its Watch view: it evaluates these expressions at every stop */
  private vscode_watch = new Set<string>();
  private is_new_stop = true;

  /** The second host program that catches a job at a service entry point */
  private catcher: HostClient | undefined;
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
      is_source: view => this.views.some(({ index, type }) => index === view && type === "*TEXT"),
    };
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

  dispose(): void {
    this.closing = true;
    this.catcher?.close();
    this.host?.close();
  }

  private async run(command: string, args: Record<string, unknown>): Promise<unknown> {
    if (command === "launch" || command === "attach")
      this.variables.watched = string_list(args.watch);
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
        };
      case "launch":
        return this.launch(args);
      case "attach":
        return this.attach(args);
      case "setBreakpoints":
        return this.set_breakpoints(args);
      case "dataBreakpointInfo":
        return this.watch_info(args);
      case "setDataBreakpoints":
        return this.in_queue(() => this.watches.replace(args));
      case "setExceptionBreakpoints":
        return {};
      case "configurationDone":
        if (this.own_job)
          await this.request("GO");
        if (this.entry && this.stop)
          setImmediate(stop => this.stopped(stop), this.stop);
        return undefined;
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
      // Not part of DAP: requests of the command "Switch Debug View"
      case "debugViews":
        return { views: await this.list_debug_views(args) };
      case "selectDebugView":
        return this.select_debug_view(args);
      case "continue":
        this.forget_stop();
        await this.request("GO");
        return { allThreadsContinued: true };
      case "next":
      case "stepIn":
      case "stepOut":
        await this.request("STEP", [command === "next" ? "OVER" : command === "stepIn" ? "INTO" : "OUT", this.thread(args)]);
        return undefined;
      case "pause":
        this.is_pause_wanted = true;
        await this.request("PAUSE");
        return undefined;
      case "disconnect":
        await this.close_host(args.terminateDebuggee === undefined ? this.own_job : args.terminateDebuggee === true);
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

    const attach_fields = this.attach_fields(program, args);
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
    const attach_fields = this.attach_fields(program, args);
    await this.open_host();
    this.job = job;
    await this.attach_to_job(false, attach_fields);
  }

  private attach_fields(program: string, args: Record<string, unknown>, service_program?: string): string[] {
    const list = (...names: string[]) => [...new Set(names)].filter(name => name).join(",");
    return [
      args.updateProductionFiles === true ? "1" : "0",
      list(program, ...qualified_names(args.additionalPrograms, "additionalPrograms")),
      list(service_program ?? "", ...qualified_names(args.servicePrograms, "servicePrograms")),
    ];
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
    this.attach_arguments = this.attach_fields(program, args, service_program);

    this.expect_caught_job();
    const catcher = this.catcher = new HostClient(await this.open_channel(), (name, fields) => {
      if (name === "SEP")
        this.set_caught(job_name(fields[0]));
      else if (name === "LOG")
        this.host_event(name, fields);
    }, line => this.env.log(`(service entry point) ${line}`));
    void catcher.closed.then(() => {
      if (this.catcher === catcher) {
        this.output("The host program that waits for the service entry point has ended.\n");
        this.catcher = undefined;
        void this.close_host(false).then(() => this.terminate());
      }
    });
    await catcher.request("HELLO", [], START_TIMEOUT);
    await catcher.request("SEPSTART", [entry.type, entry.program]);
    const [view, line, procedure] = (await this.find_entry(catcher, entry.procedure)).fields;
    entry.procedure = procedure;
    await catcher.request("SEP", [view, line, entry.user]);
    this.entry = entry;
    this.output(`Waiting until a job of ${entry.user} calls ${entry.program} (${procedure}, line ${line})\n`);
  }

  /** The names of most languages are in upper case, but not those of C */
  private async find_entry(catcher: HostClient, procedure: string) {
    try {
      return await catcher.request("ENTRY", [procedure]);
    } catch (error) {
      if (!(error instanceof HostError) || procedure === procedure.toUpperCase())
        throw error;
      return catcher.request("ENTRY", [procedure.toUpperCase()]);
    }
  }

  private expect_caught_job(): void {
    this.caught = new Promise(resolve => { this.set_caught = resolve; });
  }

  /**
   * The caught job waits in the first host program until the second one has attached to it. After
   * that, IBM i stops it again at the same line, now in the second one. VS Code gets the session
   * only then, so it can set its breakpoints while the job waits.
   */
  private async debug_caught_job(entry: ServiceEntry, catcher: HostClient): Promise<void> {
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
        await catcher.request("GO");
        let stop = await first_stop;
        if (!stop)
          await catcher.request("SEPNEXT");
        if (stop && entry.condition && !await this.is_met(entry.condition, stop)) {
          this.output(`Job ${this.job} doesn't meet the condition. Waiting for the next call\n`);
          stop = await this.watch_job(stop, entry.condition, entry.condition_text, catcher, next_stop);
        }
        if (!stop)
          continue;
        this.entry_stopped = undefined;
        this.stop = stop;
        await this.close_catcher();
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

  /**
   * IBM i doesn't catch a job a second time. So a breakpoint with the condition watches its next
   * calls, until another job is caught. Returns the stop if the condition is met.
   */
  private async watch_job({ view, line }: StopInfo, condition: Condition, text: string, catcher: HostClient,
      next_stop: () => Promise<StopInfo | undefined>): Promise<StopInfo | undefined> {
    const view_text = await this.view_condition(view, text).catch(() => text);
    const has_breakpoint = await this.request("BREAK", [view, line, view_text]).then(() => true, error => {
      this.output(`Only the first call of job ${this.job} was checked, because IBM i doesn't accept the condition as a breakpoint. ${error instanceof Error ? error.message : error}\n`);
      return false;
    });
    await catcher.request("SEPNEXT");
    for (;;) {
      const stopped = next_stop();
      await this.request("GO");
      const stop = await Promise.race([stopped, this.caught.then(() => undefined)]);
      if (!stop)
        return undefined;
      // The job can also stop because of an error in the program. That is not what the user waits for.
      const is_call = stop.flags[StopReason.breakpoint] === "1" && stop.view === view && stop.line === line;
      if (is_call && await this.is_met(condition, stop)) {
        if (has_breakpoint)
          await this.request("CLEAR", [view, line]);
        return stop;
      }
    }
  }

  private language(view: number): string {
    return this.views.find(entry => entry.index === view)?.language ?? "";
  }

  private async view_condition(view: number, condition: string): Promise<string> {
    const sql = await this.sql_declarations(view);
    const checked = sql ? resolve_sql_names(condition, sql, ({ label, kind }) => {
      if (kind !== "number")
        throw new Error(`${label} is no number. IBM i can't compare it in the condition of a breakpoint in SQL`);
    }) : condition;
    return debugger_condition(checked, this.language(view));
  }

  /** The variables of an SQL routine, also before it runs. Undefined for all other modules. */
  private sql_declarations(view: number): Promise<SqlVariable[] | undefined> {
    const views = this.module_views(view);
    const listing = views.find(({ type }) => type === "*LISTING");
    if (!listing || !is_c(this.language(view)) || !views.some(({ description }) => /\bSQL\b/i.test(description)))
      return Promise.resolve(undefined);
    const key = this.module_key(view);
    let variables = this.sql_modules.get(key);
    if (!variables) {
      variables = this.request("SOURCE", [listing.index]).then(
        ({ data }) => sql_variables(listing_variables(data.map(([text = ""]) => text).join("\n"))),
        error => {
          this.env.log(`Listing of ${listing.module}: ${error}`);
          return undefined;
        });
      this.sql_modules.set(key, variables);
    }
    return variables;
  }

  /** Is the condition met at this stop? */
  private async is_met(condition: Condition, stop: StopInfo): Promise<boolean> {
    const frame = is_c(this.language(stop.view)) ? { ...stop, procedure: "" } : undefined;
    if (frame && await this.variables.is_sql(frame)) {
      this.output(`The condition can't be checked in SQL, because the parameters have no values yet at the entry. So job ${this.job} is debugged.\n`);
      return true;
    }
    try {
      return await check_condition(condition, operand => this.variables.operand_value(operand, frame));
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
      await this.quit(host, false);
    this.ended = this.attached = false;
    this.views = [];
    this.chosen_views.clear();
    this.segments.clear();
    this.variables.reset();
    this.sql_modules.clear();
    this.thread_ids.length = 0;
    this.expect_ready();
  }

  private async close_catcher(): Promise<void> {
    const catcher = this.catcher;
    if (!catcher)
      return;
    this.catcher = undefined;
    await this.quit(catcher, false);
  }

  private async attach_to_job(held: boolean, fields: string[]): Promise<void> {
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
      this.output("The program has no debug views. Compile it with DBGVIEW(*SOURCE).\n");
  }

  private async close_host(end_job: boolean): Promise<void> {
    this.closing = true;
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
    await Promise.all([this.quit(host, end_job && this.attached && !this.ended), this.close_catcher()]);
  }

  private async quit(host: HostClient, end_job: boolean): Promise<void> {
    const limit = new Promise<void>(resolve => setTimeout(resolve, 5_000).unref());
    await Promise.race([
      host.request("QUIT", [end_job ? "1" : "0"]).then(() => host.closed).catch(() => undefined),
      limit,
    ]);
    host.close();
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
        if (this.entry_stopped)
          this.entry_stopped(parse_stop(fields));
        else
          void this.check_stop(parse_stop(fields));
        break;
      case "UNWATCH":
        this.watches.ended(Number(fields[0]));
        break;
      case "ENDED":
        this.ended = true;
        this.set_failed(new Error(`Job ${this.job} has ended`));
        this.output(`Job ${this.job} has ended.\n`);
        break;
      case "LOG":
        this.output(`${fields.filter(field => field).join(": ")}\n`);
        break;
    }
  }

  /** A stop because of a watch only counts if its condition is met */
  private async check_stop(stop: StopInfo): Promise<void> {
    const watch = this.watches.find(stop.watch);
    if (!watch?.condition)
      return this.stopped(stop);
    const is_met = await this.watches.is_met(watch, stop.thread);
    if (!this.host || this.closing)
      return;
    if (is_met)
      return this.stopped(stop);
    // Something else can be the reason, too. And the host program ignores a pause while the job is stopped.
    if (stop.flags.slice(0, StopReason.watch).includes("1"))
      return this.stopped({ ...stop, watch: 0 });
    if (this.is_pause_wanted)
      return this.stopped({ ...stop, watch: 0, flags: "0000001000" });
    await this.request("SKIP").catch(error => this.env.log(`${watch.label}: ${error}`));
  }

  private stopped(stop: StopInfo): void {
    const is = (reason: number) => stop.flags[reason] === "1";
    this.forget_stop();
    this.stop = stop;
    this.is_pause_wanted = false;
    const message = [stop.message_id, stop.message].filter(text => text).join(": ");
    if (is(StopReason.condition_failed))
      this.output("The condition of a breakpoint could not be checked.\n");
    const watch = this.watches.find(stop.watch);
    if (watch)
      this.output(`${watch.label} has changed\n`);
    this.event("stopped", {
      reason: is(StopReason.exception) ? "exception"
        : watch ? "data breakpoint"
        : is(StopReason.breakpoint) ? "breakpoint"
        : is(StopReason.step) ? "step"
        : is(StopReason.paused) ? "pause" : "breakpoint",
      description: watch && `${watch.label} has changed`,
      text: message || undefined,
      hitBreakpointIds: watch && [watch.id],
      threadId: this.thread_number(stop.thread),
      allThreadsStopped: true,
    });
  }

  // ---- Views and sources ----

  private async load_views(): Promise<void> {
    const answer = await this.request("VIEWS");
    const references = new Set<number>();
    this.views = answer.data.map(([index, program, library, program_type, module, type, description, language = ""]) => {
      let reference = source_reference([library, program, program_type, module, type, description]);
      while (references.has(reference))
        reference++;
      references.add(reference);
      return { index: Number(index), reference, program, library, program_type, module, type, description, language };
    });
  }

  /** All views with a text of the module a view belongs to, the source first. IBM i may return the listing first. */
  private module_views(index: number): View[] {
    const key = this.module_key(index);
    const views = this.views.filter(view => this.module_key(view.index) === key);
    return ["*TEXT", "*LISTING"].flatMap(type => views.filter(view => view.type === type));
  }

  private module_key(index: number): string {
    const view = this.views.find(entry => entry.index === index);
    return view ? [view.library, view.program, view.program_type, view.module].join("|") : "";
  }

  /** Where a call stack entry is shown: in the view the user has chosen, if that one has the position */
  private async shown_position(frame: Frame): Promise<{ view: number, line: number }> {
    const view = this.chosen_views.get(this.module_key(frame.view)) ?? frame.view;
    if (view !== frame.view) {
      const line = await this.request("MAP", [frame.view, frame.line, view]).then(answer => Number(answer.fields[0]), error => {
        this.env.log(`Position in view ${view}: ${error}`);
        return 0;
      });
      if (line > 0)
        return { view, line };
    }
    return { view: frame.view, line: frame.line };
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
      await this.load_views();
    return frame;
  }

  private async list_debug_views(args: Record<string, unknown>): Promise<DebugViewChoice[]> {
    const frame = await this.view_frame(args);
    const current = (await this.shown_position(frame)).view;
    return this.module_views(frame.view).map(({ index, module, description, type }) =>
      ({ view: index, module, description: description || type, is_current: index === current }));
  }

  private async select_debug_view(args: Record<string, unknown>): Promise<void> {
    const frame = await this.view_frame(args);
    const view = this.module_views(frame.view).find(({ index }) => index === args.view);
    if (!view)
      throw new Error("Unknown debug view");
    this.chosen_views.set(this.module_key(frame.view), view.index);
    if ((await this.shown_position(frame)).view !== view.index)
      this.output(`${view.description || view.type} doesn't show the current position, so another view is used here.\n`);
    if (this.can_invalidate)
      this.event("invalidated", { areas: ["stacks"] });
  }

  /** Path in VS Code for a file of a view. Another view of the module can have the same file. */
  private client_path(view: number, file: string): string | undefined {
    const own = this.client_paths.get(`${view}|${file}`);
    if (own || !file)
      return own;
    return this.module_views(view).map(({ index }) => this.client_paths.get(`${index}|${file}`)).find(path => path);
  }

  /** VS Code chooses the syntax highlighting by the extension of the name. The views of a module need different names. */
  private view_name(view: View | undefined, program: string): string {
    const is_first = !view || this.module_views(view.index)[0]?.index === view.index;
    const name = view?.module || program;
    const title = is_first ? name : `${name} (${(view.description || view.type).replace(/[\\/]/g, "-")})`;
    return [title, view?.language].filter(part => part).join(".");
  }

  private view_segments(view: number): Promise<Segment[]> {
    let segments = this.segments.get(view);
    if (!segments) {
      segments = this.request("FILES", [view]).then(
        answer => answer.data.map(([, file, first_line, count]) =>
          ({ file, first_line: Number(first_line), count: Number(count) })),
        error => {
          this.env.log(`Files of view ${view}: ${error}`);
          return [];
        });
      this.segments.set(view, segments);
    }
    return segments;
  }

  /** Looks once for the local file of a source without breakpoints */
  private find_local_file(view: number, file: string): Promise<void> {
    const key = `${view}|${file}`;
    let search = this.searches.get(key);
    if (!search) {
      search = this.env.find_files(file).then(candidates => {
        const { path, ambiguous } = best_local_file(file, candidates);
        if (ambiguous)
          this.output(`${file}: several files in VS Code match, so the source of IBM i is shown. Set a breakpoint in the right file to use it.\n`);
        if (!path || this.client_paths.has(key))
          return;
        this.client_paths.set(key, path);
        this.env.log(`${file}: ${path}`);
        // The text isn't needed, but the host program warns if the source was changed after the compilation
        void this.request("SOURCE", [view]).catch(error => this.env.log(`Source of view ${view}: ${error}`));
      }).catch(error => this.env.log(`Search for ${file}: ${error}`));
      this.searches.set(key, search);
    }
    return search;
  }

  /** View and file for a source of VS Code: first by its path, then by the name of the module */
  private async find_view(source: DapSource): Promise<{ view: number, file: string } | undefined> {
    if (source.sourceReference) {
      // It can be a source of another program, from an earlier session
      const view = this.views.find(({ reference }) => reference === source.sourceReference);
      return view && { view: view.index, file: "" };
    }
    const path = source.path ?? "";
    let best: { view: number, file: string, score: number } | undefined;

    const text_views = this.views.filter(view => view.type === "*TEXT");
    for (const view of text_views) {
      for (const file of new Set((await this.view_segments(view.index)).map(segment => segment.file))) {
        const score = file ? match_score(path, file) : 0;
        if (score > (best?.score ?? 0))
          best = { view: view.index, file, score };
      }
    }
    if (best)
      return best;

    const name = source_name(path);
    const by_module = text_views.find(view => view.module === name);
    return by_module && { view: by_module.index, file: "" };
  }

  private async set_breakpoints(args: Record<string, unknown>): Promise<unknown> {
    return this.in_queue(() => this.replace_breakpoints(args));
  }

  /** One after the other: VS Code sends the breakpoints of several files at once */
  private async in_queue(action: () => Promise<unknown>): Promise<unknown> {
    const result = this.breakpoint_queue.then(action);
    this.breakpoint_queue = result.catch(() => undefined);
    return result;
  }

  private async replace_breakpoints(args: Record<string, unknown>): Promise<unknown> {
    const source = (args.source ?? {}) as DapSource;
    const wanted = (args.breakpoints ?? []) as { line: number, condition?: string }[];
    const lines = wanted.map(breakpoint => breakpoint.line);
    const key = source.sourceReference ? `#${source.sourceReference}` : source.path ?? "";

    const not_cleared = await this.clear_breakpoints(key);
    if (lines.length === 0)
      return { breakpoints: [] };

    const target = await this.find_view(source);
    if (!target)
      return { breakpoints: lines.map(line => ({ verified: false, line, message: "This source is not part of the debugged programs" })) };
    if (source.path && !source.sourceReference)
      this.client_paths.set(`${target.view}|${target.file}`, source.path);

    const segments = target.file ? await this.view_segments(target.view) : [];
    let active = not_cleared;
    const breakpoints: unknown[] = [];
    for (const { line, condition } of wanted) {
      const view_line = target.file ? file_to_view(segments, target.file, line) : line;
      if (view_line === undefined) {
        breakpoints.push({ verified: false, line, message: "There is no code at or after this line" });
        continue;
      }
      try {
        const checked = condition?.trim() ? await this.view_condition(target.view, condition.trim()) : "";
        const { fields } = await this.request("BREAK", [target.view, view_line, ...checked ? [checked] : []]);
        const real_line = Number(fields[0]);
        const statement = Number(fields[1]);
        // It replaces one at the same statement
        active = active.filter(other => other.view !== target.view || other.statement !== statement);
        active.push({ view: target.view, line: real_line, statement, condition: checked });
        const position = view_to_file(segments, real_line);
        breakpoints.push({ verified: true, line: position.file === target.file ? position.line : line });
      } catch (error) {
        breakpoints.push({ verified: false, line, message: error instanceof Error ? error.message : String(error) });
      }
    }
    this.breakpoints.set(key, active);
    return { breakpoints };
  }

  /** Remove the breakpoints of a source. Returns those that are still there: they are removed the next time. */
  private async clear_breakpoints(key: string): Promise<Breakpoint[]> {
    const old = this.breakpoints.get(key) ?? [];
    const not_cleared: Breakpoint[] = [];
    this.breakpoints.delete(key);
    for (const breakpoint of old) {
      try {
        await this.request("CLEAR", [breakpoint.view, breakpoint.line]);
      } catch (error) {
        not_cleared.push(breakpoint);
        this.output(`The breakpoint in line ${breakpoint.line} could not be removed. ${error instanceof Error ? error.message : String(error)}\n`);
        continue;
      }
      await this.restore_breakpoint(breakpoint);
    }
    if (not_cleared.length > 0)
      this.breakpoints.set(key, not_cleared);
    return not_cleared;
  }

  /**
   * The breakpoint of a statement was removed, but another view of the module can have one there, too.
   * If there are several, the last one counts, as before.
   */
  private async restore_breakpoint(removed: Breakpoint): Promise<void> {
    const module = this.module_key(removed.view);
    const other = [...this.breakpoints.values()].flat().reverse().find(({ view, statement }) =>
      statement > 0 && statement === removed.statement && this.module_key(view) === module);
    if (other)
      await this.request("BREAK", [other.view, other.line, ...other.condition ? [other.condition] : []])
        .catch(error => this.output(`The breakpoint in line ${other.line} of another debug view is lost: ${error}\n`));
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
      answer => answer.data.map(([program, library, module, procedure, statement, view, line]) =>
        ({ thread, program, library, module, procedure, statement: Number(statement), view: Number(view), line: Number(line) })),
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
      await this.load_views();
    const shown = await this.shown_position(frame);
    const view = this.views.find(entry => entry.index === shown.view);
    const position = view_to_file(view?.type === "*TEXT" ? await this.view_segments(shown.view) : [], shown.line);
    if (position.file && !this.client_path(shown.view, position.file))
      await this.find_local_file(shown.view, position.file);
    const path = this.client_path(shown.view, position.file);
    const source: DapSource = path
      ? { name: path.split(/[\\/]/).pop(), path }
      : {
          name: this.view_name(view, frame.program),
          origin: view?.description || view?.type,
          sourceReference: view?.reference,
        };
    return { name, source, line: path ? position.line : shown.line };
  }

  private async source(args: Record<string, unknown>): Promise<unknown> {
    const reference = Number((args.source as DapSource | undefined)?.sourceReference || args.sourceReference);
    if (!reference)
      throw new Error("This source is not available");
    const view = this.views.find(entry => entry.reference === reference);
    if (!view)
      throw new Error("This source is from another debug session");
    const answer = await this.request("SOURCE", [view.index]);
    return { content: answer.data.map(([text = ""]) => text).join("\n") };
  }

  private async evaluate(args: Record<string, unknown>): Promise<unknown> {
    const expression = String(args.expression ?? "").trim();
    if (!expression)
      return { result: "", variablesReference: 0 };
    if (args.context === "hover" && !/^[\w@#$§.%()]+$/u.test(expression))
      throw new Error("Not a variable");
    if (args.context === "watch") {
      // It would change the variable at every stop
      if (expression.includes("="))
        throw new Error("Use the Debug Console to change a variable");
      if (this.is_new_stop)
        this.vscode_watch = new Set();
      this.is_new_stop = false;
      this.vscode_watch.add(expression);
    }
    const frame = args.frameId ? await this.scope_frame(args.frameId) : undefined;
    if (frame && frame.view >= 0 && !expression.includes("=")) {
      const { value, variablesReference, indexedVariables } = await this.variables.expression_child(expression, expression, frame);
      return { result: value, variablesReference, indexedVariables };
    }
    const data = await this.variables.assign(expression, frame);
    if (args.context === "repl" && expression.includes("=") && this.can_invalidate)
      this.event("invalidated", { areas: ["variables"] });
    const result = data.length === 1 ? shown_value(data[0]) : data.map(entry => `${entry[0]} = ${shown_value(entry)}`).join("\n");
    return { result, variablesReference: 0 };
  }

  // ---- Messages ----

  private request(command: string, args: (string | number)[] = []) {
    if (!this.host)
      throw new Error("The debug session is not active");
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
