import { HostChannel, HostClient, HostError } from "./HostClient";
import { check_condition, Condition, debugger_condition, is_c, parse_condition } from "../shared/condition";
import { global_names } from "../shared/cSource";
import { job_name, object_name, qualified_name, qualified_names } from "../shared/names";
import { parse_stop, StopInfo, StopReason } from "../shared/protocol";
import { best_local_file, file_to_view, match_score, Segment, source_name, view_to_file } from "../shared/sourceMap";
import { string_list } from "../shared/profiles";
import { base_name, C_CHARACTER, debug_name, element_name, field_labels, is_character, parse_variable, POINTER_TYPE, quote, structure_path, tree_level, Variable } from "../shared/variables";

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
  program: string;
  library: string;
  module: string;
  type: string;
  description: string;
  /** Usual file extension, for example rpgle. Empty if the host program doesn't know the language */
  language: string;
}

interface Breakpoint {
  view: number;
  line: number;
}

/** An entry of the call stack. View -1: no debug data */
interface Frame {
  thread: string;
  program: string;
  library: string;
  module: string;
  procedure: string;
  statement: number;
  view: number;
  line: number;
}

/** What VS Code can expand in the Variables view. Only valid until the program continues. */
type Container = { frame: Frame } & (
  /** Hidden: global variables that have the name of a local one. The debugger only finds the local one. */
  | { kind: "structure", variables: Variable[], path: string, hidden?: Set<string> }
  | { kind: "array", variable: Variable, indexes: number[] }
  /** Whatever EVAL returns: an element of an array of data structures, or a watched expression */
  | { kind: "element", expression: string, array: string, is_watched?: boolean }
  | { kind: "message", text: string }
  /** C: the global variables of a source, or what a pointer points to. Only read when it is expanded. */
  | { kind: "globals", locals: Variable[] }
  | { kind: "target", expression: string }
  | { kind: "watch" }
);

interface Child {
  name: string;
  value: string;
  variablesReference: number;
  evaluateName?: string;
  indexedVariables?: number;
}

/** A variable that stops the program when it changes */
interface Watch {
  id: number;
  expression: string;
  frame: Frame;
  is_local: boolean;
  /** Number of the host program, 0 = not active */
  number: number;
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

/** Bytes of a text in C that are shown */
const TEXT_LENGTH = 256;
/** Length of the expressions in one request. The host program reads up to 2047 bytes per field. */
const EXPRESSIONS_LENGTH = 1500;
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
  /** Settable: what can be changed. Names: expressions of all entries, for a watch */
  private readonly containers = new Map<number, Container & { settable: Map<string, { expression: string, type: number }>, names: Map<string, string> }>();
  private next_container = 1;
  private readonly variable_names = new Map<string, Promise<Variable[]>>();
  private readonly global_names = new Map<number, Promise<string[]>>();
  private can_invalidate = false;
  /** Everything VS Code has asked for, by the ID it uses for a data breakpoint */
  private readonly watches = new Map<string, Watch>();
  /** Watched variables of the debug configuration, shown in the Variables view */
  private watch: string[] = [];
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
      this.watch = string_list(args.watch);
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
        return this.in_queue(() => this.replace_watches(args));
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
        return this.scopes(args);
      case "variables":
        return { variables: await this.variables(args) };
      case "setVariable":
        return this.set_variable(args);
      case "source":
        return this.source(args);
      case "evaluate":
        return this.evaluate(args);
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
        if (stop && entry.condition && !await this.is_met(entry.condition)) {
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
    const has_breakpoint = await this.request("BREAK", [view, line, this.view_condition(view, text)]).then(() => true, error => {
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
      if (is_call && await this.is_met(condition)) {
        if (has_breakpoint)
          await this.request("CLEAR", [view, line]);
        return stop;
      }
    }
  }

  private language(view: number): string {
    return this.views.find(entry => entry.index === view)?.language ?? "";
  }

  private view_condition(view: number, condition: string): string {
    return debugger_condition(condition, this.language(view));
  }

  private is_met(condition: Condition): Promise<boolean> {
    return check_condition(condition, async operand => {
      const { data } = await this.eval(operand);
      if (data.length !== 1)
        throw new Error(`${operand} has more than one value and can't be used in the condition`);
      return data[0][1] ?? "";
    });
  }

  /** Let the previous job run on without the debugger and get ready for the next one */
  private async detach(): Promise<void> {
    const host = this.detached = this.host;
    this.host = undefined;
    if (host)
      await this.quit(host, false);
    this.ended = this.attached = false;
    this.views = [];
    this.segments.clear();
    this.variable_names.clear();
    this.global_names.clear();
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
          this.stopped(parse_stop(fields));
        break;
      case "UNWATCH":
        this.watch_ended(Number(fields[0]));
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

  private stopped(stop: StopInfo): void {
    const is = (reason: number) => stop.flags[reason] === "1";
    this.forget_stop();
    this.stop = stop;
    const message = [stop.message_id, stop.message].filter(text => text).join(": ");
    if (is(StopReason.condition_failed))
      this.output("The condition of a breakpoint could not be checked.\n");
    const watch = stop.watch > 0 ? [...this.watches.values()].find(entry => entry.number === stop.watch) : undefined;
    if (watch)
      this.output(`${watch.expression} has changed\n`);
    this.event("stopped", {
      reason: is(StopReason.exception) ? "exception"
        : watch ? "data breakpoint"
        : is(StopReason.breakpoint) ? "breakpoint"
        : is(StopReason.step) ? "step"
        : is(StopReason.paused) ? "pause" : "breakpoint",
      description: watch && `${watch.expression} has changed`,
      text: message || undefined,
      hitBreakpointIds: watch && [watch.id],
      threadId: this.thread_number(stop.thread),
      allThreadsStopped: true,
    });
  }

  // ---- Views and sources ----

  private async load_views(): Promise<void> {
    const answer = await this.request("VIEWS");
    this.views = answer.data.map(([index, program, library, , module, type, description, language = ""]) =>
      ({ index: Number(index), program, library, module, type, description, language }));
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
    if (source.sourceReference)
      return { view: source.sourceReference - 1, file: "" };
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

    for (const old of this.breakpoints.get(key) ?? [])
      await this.request("CLEAR", [old.view, old.line]);
    this.breakpoints.delete(key);
    if (lines.length === 0)
      return { breakpoints: [] };

    const target = await this.find_view(source);
    if (!target)
      return { breakpoints: lines.map(line => ({ verified: false, line, message: "This source is not part of the debugged programs" })) };
    if (source.path && !source.sourceReference)
      this.client_paths.set(`${target.view}|${target.file}`, source.path);

    const segments = target.file ? await this.view_segments(target.view) : [];
    const active: Breakpoint[] = [];
    const breakpoints: unknown[] = [];
    for (const { line, condition } of wanted) {
      const view_line = target.file ? file_to_view(segments, target.file, line) : line;
      if (view_line === undefined) {
        breakpoints.push({ verified: false, line, message: "There is no code at or after this line" });
        continue;
      }
      try {
        const real_line = Number((await this.request("BREAK", [target.view, view_line, ...condition?.trim() ? [this.view_condition(target.view, condition.trim())] : []])).fields[0]);
        active.push({ view: target.view, line: real_line });
        const position = view_to_file(segments, real_line);
        breakpoints.push({ verified: true, line: position.file === target.file ? position.line : line });
      } catch (error) {
        breakpoints.push({ verified: false, line, message: error instanceof Error ? error.message : String(error) });
      }
    }
    this.breakpoints.set(key, active);
    return { breakpoints };
  }

  // ---- Watches: VS Code calls them data breakpoints ----

  /** Can this entry of the Variables view, or this expression, be watched? */
  private async watch_info(args: Record<string, unknown>): Promise<unknown> {
    const name = String(args.name ?? "").trim();
    const container = this.containers.get(Number(args.variablesReference));
    const expression = container ? container.names.get(name) : name;
    const frame = container?.frame ?? (args.frameId ? await this.scope_frame(args.frameId) : undefined);
    if (!expression || !frame || expression.includes("="))
      return { dataId: null, description: "This entry can't be watched" };

    const is_local = await this.is_local(expression, frame);
    const id = [expression, frame.view, ...is_local ? [frame.procedure, frame.thread] : []].join("|");
    const old = this.watches.get(id);
    if (!old?.number)
      this.watches.set(id, { id: old?.id ?? this.watches.size + 1, expression, frame, is_local, number: 0 });
    return { dataId: id, description: expression, accessTypes: ["write"], canPersist: false };
  }

  /** IBM i uses the storage of a local variable for something else when its procedure has ended */
  private async is_local(expression: string, frame: Frame): Promise<boolean> {
    const language = this.language(frame.view);
    const name = base_name(expression, language);
    if (!name)
      return false;
    const variables = await this.load_variables(frame).catch(() => []);
    return variables.some(variable => variable.scope === "LOCAL" && base_name(variable.name, language) === name);
  }

  private async replace_watches(args: Record<string, unknown>): Promise<unknown> {
    const wanted = (args.breakpoints ?? []) as { dataId: string, condition?: string, hitCondition?: string }[];
    for (const [id, watch] of this.watches) {
      if (watch.number && !wanted.some(entry => entry.dataId === id)) {
        await this.request("UNWATCH", [watch.number]);
        watch.number = 0;
      }
    }
    const breakpoints: unknown[] = [];
    for (const { dataId, condition, hitCondition } of wanted) {
      const watch = this.watches.get(dataId);
      if (!watch) {
        breakpoints.push({ verified: false, message: "Set it again in the Variables view, while the program is stopped" });
        continue;
      }
      if (watch.number) {
        breakpoints.push({ id: watch.id, verified: true });
        continue;
      }
      try {
        if (condition || hitCondition)
          throw new Error("A condition is not possible here");
        const { expression, frame, is_local } = watch;
        const { fields: [number, watched, size] } = await this.request("WATCH", [expression, frame.view, frame.line, frame.thread, is_local ? "1" : "0"]);
        watch.number = Number(number);
        const message = Number(watched) < Number(size) ? `Only the first ${watched} of ${size} bytes are watched` : undefined;
        if (message)
          this.output(`${expression}: ${message}\n`);
        breakpoints.push({ id: watch.id, verified: true, message });
      } catch (error) {
        breakpoints.push({ id: watch.id, verified: false, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { breakpoints };
  }

  private watch_ended(number: number): void {
    const watch = [...this.watches.values()].find(entry => entry.number === number);
    if (!watch)
      return;
    watch.number = 0;
    const message = `${watch.expression} is not watched any more, because its procedure has ended`;
    this.output(`${message}\n`);
    this.event("breakpoint", { reason: "changed", breakpoint: { id: watch.id, verified: false, message } });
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
    this.containers.clear();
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
        const known = frames.length > 0 || !stop.program || thread !== stop.thread ? frames : [{ ...stop, procedure: "" }];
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
    if (stop && frames.length === 0 && thread === stop.thread)
      return { stackFrames: [{ id: 1, name: "Stopped (position unknown)", line: 0, column: 0 }], totalFrames: 1 };
    const first = Number(args.startFrame ?? 0);
    const selected = frames.slice(first, args.levels ? first + Number(args.levels) : undefined);
    const result: unknown[] = [];
    for (const frame of selected)
      result.push({ id: this.frames.indexOf(frame) + 1, column: 1, ...await this.describe_frame(frame) });
    return { stackFrames: result, totalFrames: frames.length };
  }

  private async describe_frame(frame: Frame): Promise<{ name: string, line: number, source?: DapSource, presentationHint?: string }> {
    const program = `${frame.library}/${frame.program}`;
    const inside = [frame.module, frame.procedure].filter(name => name && name !== frame.program);
    const name = inside.length > 0 ? `${inside.pop()} (${[program, ...inside].join(", ")})` : program;
    if (frame.view < 0)
      return { name: frame.statement > 0 ? `${name} statement ${frame.statement}` : name, line: 0, presentationHint: "subtle" };

    if (!this.views.some(view => view.index === frame.view))
      await this.load_views();
    const view = this.views.find(entry => entry.index === frame.view);
    const position = view_to_file(view?.type === "*TEXT" ? await this.view_segments(frame.view) : [], frame.line);
    const key = `${frame.view}|${position.file}`;
    if (position.file && !this.client_paths.has(key))
      await this.find_local_file(frame.view, position.file);
    const path = this.client_paths.get(key);
    const source: DapSource = path
      ? { name: path.split(/[\\/]/).pop(), path }
      : {
          // VS Code chooses the syntax highlighting by the extension of the name
          name: [view?.module || frame.program, view?.language].filter(part => part).join("."),
          origin: view?.description || view?.type,
          sourceReference: frame.view + 1,
        };
    return { name, source, line: path ? position.line : frame.line };
  }

  // ---- Variables ----

  private add_container(container: Container): number {
    const reference = this.next_container++;
    this.containers.set(reference, { ...container, settable: new Map(), names: new Map() });
    return reference;
  }

  private async scopes(args: Record<string, unknown>): Promise<unknown> {
    const frame = await this.frame(args.frameId);
    if (!frame || frame.view < 0)
      return { scopes: [] };

    const scopes: unknown[] = [];
    if (this.watch.length > 0)
      scopes.push({ name: "Watched", expensive: false, variablesReference: this.add_container({ kind: "watch", frame }) });

    let variables: Variable[];
    try {
      variables = await this.load_variables(frame);
    } catch (error) {
      const text = error instanceof HostError && error.message_id === "CPF956E"
        ? "IBM i can't list the variables of this language. Use Watch or the Debug Console."
        : error instanceof Error ? error.message : String(error);
      scopes.push({ name: "Locals", expensive: false, variablesReference: this.add_container({ kind: "message", text, frame }) });
      return { scopes };
    }
    const locals = variables.filter(variable => variable.scope === "LOCAL");
    const globals = variables.filter(variable => variable.scope === "GLOBAL");
    if (locals.length > 0)
      scopes.push({ name: "Locals", presentationHint: "locals", expensive: false,
        variablesReference: this.add_container({ kind: "structure", variables: locals, path: "", frame }) });
    const is_c_source = is_c(this.language(frame.view)) && this.views.some(view => view.index === frame.view && view.type === "*TEXT");
    if (is_c_source)
      scopes.push({ name: "Globals", expensive: true, variablesReference: this.add_container({ kind: "globals", locals, frame }) });
    else if (globals.length > 0)
      scopes.push({ name: "Globals", expensive: locals.length > 0,
        variablesReference: this.add_container({ kind: "structure", variables: globals, path: "", frame,
          hidden: new Set(tree_level(locals, "").map(({ label }) => label)) }) });
    return { scopes };
  }

  /** Names of the variables that can be used in the procedure of a call stack entry */
  private load_variables(frame: Frame): Promise<Variable[]> {
    // A block inside of a procedure in C has its own variables
    const key = [frame.view, frame.procedure, is_c(this.language(frame.view)) ? frame.line : ""].join("|");
    let names = this.variable_names.get(key);
    if (!names) {
      names = this.request("VARS", [frame.view, frame.procedure, frame.line, frame.thread]).then(answer => answer.data.map(parse_variable));
      this.variable_names.set(key, names);
    }
    return names;
  }

  /** What C expressions are. Those that the debugger doesn't know are left out. */
  private async describe(expressions: string[], frame: Frame): Promise<Variable[]> {
    const requests: string[] = [];
    for (const expression of expressions) {
      const last = requests.length - 1;
      if (last >= 0 && requests[last].length + expression.length < EXPRESSIONS_LENGTH)
        requests[last] += `,${expression}`;
      else
        requests.push(expression);
    }
    const answers = await Promise.all(requests.map(list => this.request("DESCRIBE", [frame.view, frame.line, frame.thread, list])));
    return answers.flatMap(answer => answer.data.map(parse_variable));
  }

  /** Global variables of C: names in the source that the debugger knows, too */
  private async global_variables(frame: Frame, locals: Variable[]): Promise<Variable[]> {
    let names = this.global_names.get(frame.view);
    if (!names) {
      names = this.request("SOURCE", [frame.view]).then(answer => global_names(answer.data.map(([text = ""]) => text).join("\n")));
      this.global_names.set(frame.view, names);
    }
    const hidden = new Set(tree_level(locals, "").map(({ label }) => label));
    return this.describe((await names).filter(name => !hidden.has(name)), frame);
  }

  private async variables(args: Record<string, unknown>): Promise<Child[]> {
    const container = this.containers.get(Number(args.variablesReference));
    if (!container)
      return [];
    const children = await this.children(container, args);
    for (const { name, evaluateName } of children)
      if (evaluateName)
        container.names.set(name, evaluateName);
    return children;
  }

  private async children(container: Container & { settable: Map<string, { expression: string, type: number }> }, args: Record<string, unknown>): Promise<Child[]> {
    const { frame, settable } = container;
    const language = this.language(frame.view);

    if (container.kind === "message")
      return [{ name: "(not available)", value: container.text, variablesReference: 0 }];

    if (container.kind === "watch")
      return Promise.all(this.watch.map(async expression => {
        if (expression.includes("="))
          return { name: expression, value: "(Not a variable)", variablesReference: 0 };
        const data = await this.eval(expression, frame).then(answer => answer.data,
          error => [[expression, `(${error instanceof Error ? error.message : String(error)})`]]);
        if (data.length !== 1)
          return { name: expression, value: "", evaluateName: expression,
            variablesReference: this.add_container({ kind: "element", expression, array: expression, is_watched: true, frame }) };
        settable.set(expression, { expression, type: 0 });
        return { name: expression, value: data[0][1] ?? "", evaluateName: expression, variablesReference: 0 };
      }));

    if (container.kind === "globals")
      return this.children({ ...container, kind: "structure", path: "", variables: await this.global_variables(frame, container.locals) }, args);

    if (container.kind === "target") {
      const { expression } = container;
      const variables = await this.describe([expression], frame);
      if (variables.length === 0)
        return [{ name: "(not available)", value: await this.value_of(expression, frame), variablesReference: 0 }];
      if (variables.length === 1 && variables[0].name === expression)
        return [await this.variable_child(expression, variables[0], frame, settable)];
      const path = structure_path(expression, variables.map(({ name }) => name));
      return this.children({ ...container, kind: "structure", path, variables }, args);
    }

    if (container.kind === "structure")
      return Promise.all(tree_level(container.variables, container.path).map(async ({ label, path, variable }) => {
        const evaluateName = debug_name(path, language);
        if (container.hidden?.has(label))
          return { name: label, value: "(hidden by the local variable)", variablesReference: 0 };
        if (!variable)
          return { name: label, value: "", evaluateName,
            variablesReference: this.add_container({ kind: "structure", variables: container.variables, path, frame }) };
        return this.variable_child(label, variable, frame, settable);
      }));

    if (container.kind === "element") {
      const { data } = await this.eval(container.expression, frame);
      const labels = field_labels(data.map(([name]) => name), container.array, !container.is_watched);
      return data.map(([name, value = ""], index) => {
        const label = labels[index];
        settable.set(label, { expression: name, type: 0 });
        return { name: label, value, evaluateName: name, variablesReference: 0 };
      });
    }

    const { variable, indexes } = container;
    const [low, high] = variable.dimensions[indexes.length] ?? [1, 0];
    const first = low + (Number(args.start) || 0);
    const last = Math.min(high, args.count ? first + Number(args.count) - 1 : high);
    const numbers = Array.from({ length: Math.max(0, last - first + 1) }, (_none, index) => first + index);
    const name = debug_name(variable.name, language);
    const in_c = is_c(language);
    const element = (index: number) => element_name(name, [...indexes, index], in_c);
    const label = (index: number) => element_name("", [index], in_c);

    if (indexes.length + 1 < variable.dimensions.length)
      return numbers.map(index =>
        this.array_child(label(index), { kind: "array", variable, indexes: [...indexes, index], frame }));
    if (variable.kind === "STRUCTS")
      return numbers.map(index => ({ name: label(index), value: "", evaluateName: element(index),
        variablesReference: this.add_container(in_c ? { kind: "target", expression: element(index), frame }
          : { kind: "element", expression: element(index), array: variable.name, frame }) }));
    if (in_c && variable.type === POINTER_TYPE) {
      const pointers = await this.describe(numbers.map(element), frame);
      return Promise.all(numbers.map(index => this.variable_child(label(index),
        pointers.find(pointer => pointer.name === element(index)) ?? { ...variable, kind: "SCALAR", name: element(index) }, frame, settable)));
    }

    numbers.forEach(index => settable.set(label(index), { expression: element(index), type: variable.type }));
    const range = !in_c && indexes.length === 0 && numbers.length > 1
      ? await this.eval(`${name}(${first}..${last})`, frame).then(answer => answer.data, () => []) : [];
    return Promise.all(numbers.map(async (index, position) => ({
      name: label(index),
      value: range.length === numbers.length ? range[position][1] ?? "" : await this.value_of(element(index), frame),
      evaluateName: element(index),
      variablesReference: 0,
    })));
  }

  /** Entry for a variable. Its label doesn't have the names of the data structures around it. */
  private async variable_child(label: string, variable: Variable, frame: Frame,
      settable: Map<string, { expression: string, type: number }>): Promise<Child> {
    const language = this.language(frame.view);
    const evaluateName = debug_name(variable.name, language);
    /** The text that starts at an address. A pointer can point to anything, so an error is no surprise. */
    const c_text = async (length: number) => {
      const { data } = await this.eval(`*${variable.name} :s ${length}`, frame).catch(() => ({ data: [] as string[][] }));
      return data.length === 1 ? `"${data[0][1] ?? ""}"` : undefined;
    };
    if (variable.kind === "ARRAY" || variable.kind === "STRUCTS") {
      const child = this.array_child(label, { kind: "array", variable, indexes: [], frame }, evaluateName);
      if (is_c(language) && variable.type === C_CHARACTER && variable.dimensions.length === 1)
        child.value = await c_text(Math.min(TEXT_LENGTH, variable.dimensions[0][1] + 1)) ?? child.value;
      return child;
    }
    if (variable.kind === "POINTER") {
      const text = variable.type === C_CHARACTER ? await c_text(TEXT_LENGTH) : undefined;
      return { name: label, value: text ?? await this.value_of(evaluateName, frame), evaluateName,
        variablesReference: this.add_container({ kind: "target", expression: `*${variable.name}`, frame }) };
    }
    settable.set(label, { expression: evaluateName, type: variable.type });
    return { name: label, value: await this.value_of(evaluateName, frame), evaluateName, variablesReference: 0 };
  }

  private array_child(name: string, container: Container & { kind: "array" }, evaluateName?: string): Child {
    const { variable, indexes } = container;
    const [low, high] = variable.dimensions[indexes.length] ?? [1, 0];
    const in_c = is_c(this.language(container.frame.view));
    const size = ([from, to]: [number, number]) => in_c ? to + 1 : from === 1 ? to : `${from}..${to}`;
    return {
      name, evaluateName,
      value: `Array(${variable.dimensions.slice(indexes.length).map(size).join(", ")})`,
      indexedVariables: Math.max(0, high - low + 1),
      variablesReference: this.add_container(container),
    };
  }

  private eval(expression: string, frame?: Frame) {
    return this.request("EVAL", frame ? [expression, frame.view, frame.line, frame.thread] : [expression]);
  }

  /** A variable that can't be read must not hide the others */
  private async value_of(expression: string, frame: Frame): Promise<string> {
    try {
      return (await this.eval(expression, frame)).data[0]?.[1] ?? "";
    } catch (error) {
      return `(${error instanceof Error ? error.message : String(error)})`;
    }
  }

  private async set_variable(args: Record<string, unknown>): Promise<unknown> {
    const container = this.containers.get(Number(args.variablesReference));
    const target = container?.settable.get(String(args.name));
    if (!container || !target)
      throw new Error("This entry can't be changed");
    const value = String(args.value ?? "");
    const assign = async (text: string) => {
      const { data } = await this.eval(`${target.expression} = ${text}`, container.frame);
      return { value: data[0]?.[1] ?? "" };
    };
    if (is_character(target.type))
      return assign(quote(value));
    try {
      return await assign(value);
    } catch (error) {
      // The type of a field in an array is not known: maybe it is text
      if (target.type !== 0 || !(error instanceof HostError))
        throw error;
      return assign(quote(value));
    }
  }

  private async source(args: Record<string, unknown>): Promise<unknown> {
    const reference = Number((args.source as DapSource | undefined)?.sourceReference || args.sourceReference);
    if (!reference)
      throw new Error("This source is not available");
    const answer = await this.request("SOURCE", [reference - 1]);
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
    const { data } = await this.eval(expression, frame);
    if (args.context === "repl" && expression.includes("=") && this.can_invalidate)
      this.event("invalidated", { areas: ["variables"] });
    const result = data.length === 1 ? data[0][1] ?? "" : data.map(([name, value]) => `${name} = ${value ?? ""}`).join("\n");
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
