import { check_sql_quotes, Condition, host_hit_condition, null_operands, parse_condition, parse_hit_condition } from "../shared/condition";
import { StartWatch } from "../shared/profiles";
import { base_name } from "../shared/variables";
import { HostError } from "./HostClient";
import { EntryProcedure, Frame, frame_position, SessionContext } from "./sessionTypes";
import { NULL_NEEDS_SQL, Variables } from "./Variables";

const OVERLAPS_WATCH = "CPF8E2B";

/** A variable that stops the program when it changes */
export interface Watch {
  id: number;
  /** For the debugger, and as the user knows it: SQLP_L2.V_COUNT and V_COUNT */
  expression: string;
  label: string;
  frame: Frame;
  is_local: boolean;
  /** Global variables: when this procedure is called, they can be at another place */
  entry?: EntryProcedure;
  /** Number of the host program, 0 = not active */
  number: number;
  condition?: Condition;
  condition_text?: string;
  hit?: (hits: number) => boolean;
  hit_text?: string;
  hits: number;
  /** The host program counts them. It can't check a condition, then the extension counts */
  is_counted?: boolean;
  /** VS Code has it in its list */
  is_wanted?: boolean;
  /** From the debug configuration. It comes back when its procedure is called again */
  is_start?: boolean;
  /** Its options there. Those of VS Code are used as long as that has it in its list, too */
  start_options?: [condition?: string, hit_condition?: string];
}

/** Watches of the host program. VS Code calls them data breakpoints. */
export class Watches {
  /** Everything VS Code has asked for, by the ID it uses for a data breakpoint */
  private readonly watches = new Map<string, Watch>();
  /** Those of the debug configuration, "breakOnChange" */
  start: StartWatch[] = [];
  private readonly failed = new Set<StartWatch>();
  /** The one in the list above for each of them */
  private readonly started = new Map<StartWatch, string>();

  /** IBM i watches at least one variable */
  get is_active(): boolean {
    return [...this.watches.values()].some(({ number }) => number);
  }

  constructor(private readonly context: SessionContext, private readonly variables: Variables) { }

  /** Number: the one of the host program */
  find(number: number): Watch | undefined {
    return number > 0 ? [...this.watches.values()].find(watch => watch.number === number) : undefined;
  }

  /** The procedures whose call can move the watched global variables */
  get entries(): EntryProcedure[] {
    return [...this.watches.values()].flatMap(watch => watch.number && (watch.is_wanted || watch.is_start) && watch.entry ? [watch.entry] : []);
  }

  /**
   * Does the host program watch all variables that the debug configuration has for this procedure, without help? It sets
   * those of global variables again in the next call of the program, see renew_watches in DebugSession.
   */
  are_renewed(procedure: string): boolean {
    return this.start.filter(entry => (entry.procedure ?? "") === procedure).every(entry => {
      const watch = this.watches.get(this.started.get(entry) ?? "");
      return watch?.number && watch.entry && !watch.is_local;
    });
  }

  /**
   * The variables that the debug configuration has for this procedure and that can't be watched. None if a local one is
   * watched: that has to be set again in every call.
   */
  missing(procedure: string): string[] {
    const entries = this.start.filter(entry => (entry.procedure ?? "") === procedure);
    const watch_of = (entry: StartWatch) => this.watches.get(this.started.get(entry) ?? "");
    return entries.some(entry => watch_of(entry)?.is_local) ? [] : entries.filter(entry => !watch_of(entry)?.number).map(({ variable }) => variable);
  }

  /** Can this expression be watched? */
  async info(expression: string | undefined, frame: Frame | undefined): Promise<unknown> {
    if (!expression || !frame || expression.includes("="))
      return { dataId: null, description: "This entry can't be watched" };

    const id = await this.prepare(expression, frame);
    return { dataId: id, description: expression, accessTypes: ["write"], canPersist: false };
  }

  private async prepare(label: string, frame: Frame): Promise<string> {
    const expression = await this.variables.debugger_expression(label, frame);
    const is_local = await this.is_local(expression, frame);
    // Not the view: the same procedure can also have lines in the view of a copybook
    const id = [expression, this.context.module_key(frame.view), ...is_local ? [frame.procedure, frame.thread] : []].join("|");
    const old = this.watches.get(id);
    if (!old?.number)
      this.watches.set(id, { ...old, id: old?.id ?? this.watches.size + 1, expression, label, frame, is_local,
        entry: is_local ? undefined : await this.context.entry_procedure(frame), number: 0, hits: old?.hits ?? 0 });
    return id;
  }

  /**
   * At a stop: set the watches of the debug configuration that are not active. Main: the call of the main
   * procedure, if it is in the call stack. New call: the procedure of the stop position has just been called.
   * Is called: is the procedure of this frame in the call stack?
   */
  async set_start(frame: Frame, main: Frame | undefined, is_new_call: boolean, is_called: (frame: Frame) => boolean): Promise<void> {
    for (const entry of this.start) {
      const { variable, procedure } = entry;
      if (procedure && procedure.toUpperCase() !== frame.procedure.toUpperCase())
        continue;
      // Without a procedure, it can also be a global variable of the module at the stop position
      const places = procedure || !main || main === frame ? [frame] : [main, frame];
      let problem: unknown;
      let is_set = false;
      for (const place of places) {
        try {
          is_set = await this.start_watch(entry, place, procedure !== undefined || place === main, is_new_call && place === frame, is_called);
        } catch (error) {
          problem ??= error;
        }
        if (is_set)
          break;
      }
      if (is_set) {
        this.failed.delete(entry);
      } else if (problem !== undefined && !this.failed.has(entry)) {
        this.context.output(`${variable} is not watched${procedure ? "" : " yet"}. ${problem instanceof Error ? problem.message : String(problem)}\n`);
        this.failed.add(entry);
      }
    }
  }

  /** Returns false if it is a local variable, and those of this procedure are not wanted */
  private async start_watch(entry: StartWatch, frame: Frame, with_local: boolean, is_new_call: boolean,
      is_called: (frame: Frame) => boolean): Promise<boolean> {
    const { variable, condition, hitCondition } = entry;
    const id = await this.prepare(variable, frame);
    let watch = this.watches.get(id)!;
    if (watch.is_local && !with_local)
      return false;
    this.started.set(entry, id);
    if (watch.is_local && watch.number && is_new_call) {
      // It still belongs to the storage of the last call. This one can have another place in storage
      await this.remove(watch);
      await this.prepare(variable, frame);
      watch = this.watches.get(id)!;
    }
    if (!watch.number) {
      watch.is_start = true;
      watch.start_options = [condition, hitCondition];
      const options = watch.is_wanted ? [watch.condition_text, watch.hit_text] : watch.start_options;
      try {
        await this.set(watch, ...options);
      } catch (error) {
        if (!(error instanceof HostError) || error.message_id !== OVERLAPS_WATCH)
          throw error;
        // The storage can still belong to the watch of another procedure that has ended
        const ended = [...this.watches.values()].filter(other => other.number && other.is_start && other.is_local
          && other.frame.thread === frame.thread && !is_called(other.frame));
        if (ended.length === 0)
          throw error;
        for (const other of ended)
          await this.remove(other);
        await this.set(watch, ...options);
      }
    }
    return true;
  }

  /** For a debug profile: what stops the program when it changes */
  get saved(): StartWatch[] {
    const active = [...this.watches.values()].filter(watch => watch.is_wanted && !watch.is_start)
      .map(({ label, frame, condition_text, hit_text }) => ({ variable: label, procedure: frame.procedure,
        ...condition_text && { condition: condition_text }, ...hit_text && { hitCondition: hit_text } }));
    return [...this.start, ...active];
  }

  /** IBM i uses the storage of a local variable for something else when its procedure has ended */
  private async is_local(expression: string, frame: Frame): Promise<boolean> {
    const language = this.context.language(frame.view);
    const name = base_name(expression, language);
    if (!name)
      return false;
    const variables = await this.variables.load_variables(frame).catch(() => []);
    return variables.some(variable => variable.scope === "LOCAL" && base_name(variable.name, language) === name);
  }

  async replace(args: Record<string, unknown>): Promise<unknown> {
    const wanted = (args.breakpoints ?? []) as { dataId: string, condition?: string, hitCondition?: string }[];
    for (const [id, watch] of this.watches) {
      const was_wanted = watch.is_wanted;
      watch.is_wanted = wanted.some(entry => entry.dataId === id);
      if (was_wanted && !watch.is_wanted && watch.is_start)
        await this.use_start_options(watch);
      if (!watch.is_wanted && !watch.is_start)
        watch.hits = 0;
      if (watch.number && !watch.is_wanted && !watch.is_start)
        await this.remove(watch);
    }

    const breakpoints: unknown[] = [];
    for (const { dataId, condition, hitCondition } of wanted) {
      const watch = this.watches.get(dataId);
      if (!watch) {
        breakpoints.push({ verified: false, message: "Set it again in the Variables view, while the program is stopped" });
        continue;
      }
      try {
        breakpoints.push({ id: watch.id, verified: true, message: await this.set(watch, condition?.trim() || undefined, hitCondition?.trim() || undefined) });
      } catch (error) {
        if (watch.is_start)
          await this.use_start_options(watch);
        else if (watch.number)
          await this.remove(watch);
        breakpoints.push({ id: watch.id, verified: false, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { breakpoints };
  }

  /** VS Code doesn't have it in its list any more, or with a wrong condition, but the debug configuration has it */
  private async use_start_options(watch: Watch): Promise<void> {
    watch.is_wanted = false;
    if (!watch.number)
      return;
    try {
      await this.set(watch, ...watch.start_options ?? []);
    } catch (error) {
      // The condition in the debug configuration is wrong
      await this.remove(watch);
      this.context.output(`${watch.label} is not watched any more. ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  /** Returns a message for the user if only a part of the variable is watched */
  private async set(watch: Watch, condition?: string, hit_condition?: string): Promise<string | undefined> {
    watch.hit = hit_condition ? parse_hit_condition(hit_condition) : undefined;
    watch.condition = condition ? parse_condition(condition) : undefined;
    if (condition && watch.condition) {
      if (await this.variables.is_sql(watch.frame))
        check_sql_quotes(condition);
      else if (null_operands(watch.condition).length > 0)
        throw new Error(NULL_NEEDS_SQL);
    }
    // As for breakpoints, the count starts again after a change
    const is_changed = watch.condition_text !== condition || watch.hit_text !== hit_condition;
    if (is_changed)
      watch.hits = 0;
    watch.condition_text = condition;
    watch.hit_text = hit_condition;
    if (watch.number) {
      if (is_changed)
        await this.count_hits(watch);
      return undefined;
    }

    const { expression, label, frame, is_local } = watch;
    // A global variable can be watched from any thread, and the one of the call stack entry may have ended
    const request = (scope: Frame) => this.context.request("WATCH",
      [expression, ...frame_position(scope), is_local ? frame.thread : "", is_local ? "1" : "0"]);
    // In the next call of the program, it is watched from the start of this procedure on
    const scope = await this.global_scope(watch);
    const { fields: [number, watched, size] } = scope === frame ? await request(frame) : await request(scope).catch(() => request(frame));
    watch.number = Number(number);
    await this.count_hits(watch);
    if (Number(watched) >= Number(size))
      return undefined;
    const message = `Only the first ${watched} of ${size} bytes are watched`;
    this.context.output(`${label}: ${message}\n`);
    return message;
  }

  /** Where to set the watch of a global variable: in the main procedure, if the name is the same variable there */
  private async global_scope({ expression, frame, entry }: Watch): Promise<Frame> {
    const has_variable_index = /[([][^)\]]*[^\d\s,)\]]/.test(expression);
    if (!entry?.frame || entry.frame === frame || has_variable_index || !base_name(expression, this.context.language(frame.view)))
      return frame;
    return await this.is_local(expression, entry.frame) ? frame : entry.frame;
  }

  private async remove(watch: Watch): Promise<void> {
    // If it fails, the host program ignores this watch from now on
    const hits = await this.context.request("UNWATCH", [watch.number]).then(({ fields }) => fields[0], error => {
      this.context.log(`${watch.label}: ${error}`);
      return "";
    });
    watch.number = 0;
    this.take_hits(watch, hits);
  }

  /** The hits that the host program has counted so far. A watch that nobody wants any more starts again */
  private take_hits(watch: Watch, hits: string | undefined): void {
    if (watch.is_counted && hits && (watch.is_wanted || watch.is_start))
      watch.hits = Number(hits);
  }

  /** The host program counts the changes, so that not each of them has to come here. But it can't check a condition */
  private async count_hits(watch: Watch): Promise<void> {
    const wanted = watch.hit_text && !watch.condition ? host_hit_condition(watch.hit_text) : undefined;
    if (!wanted && !watch.is_counted)
      return;
    // The variable can change before the answer comes
    watch.is_counted = wanted !== undefined;
    await this.context.request("WCOUNT", [watch.number, wanted ?? "", watch.hits]).catch(error => {
      watch.is_counted = false;
      this.context.log(`Hit count of ${watch.label}: ${error}`);
    });
  }

  /**
   * IBM i has no conditions for watches, so they are checked after each change. The names are those
   * of the place where the watch was set. If that is not in the call stack, those of the stop position.
   * Hits: their number if the host program has counted them.
   */
  async is_met(watch: Watch, thread: string, hits?: number): Promise<boolean> {
    if (watch.is_counted && hits !== undefined) {
      watch.hits = hits;
      return !watch.hit || watch.hit(hits);         // It can have been changed since then
    }
    if (!await this.is_condition_met(watch, thread))
      return false;
    watch.hits++;
    if (watch.is_counted)
      await this.count_hits(watch);                 // The host program did not have the hit count yet
    return !watch.hit || watch.hit(watch.hits);
  }

  private async is_condition_met(watch: Watch, thread: string): Promise<boolean> {
    if (!watch.condition)
      return true;
    const frame = watch.is_local ? watch.frame : { ...watch.frame, thread };
    this.variables.changed = watch.expression;
    try {
      return await this.variables.is_met(watch.condition, frame, (operand, only_null) =>
        this.variables.operand_value(operand, frame, only_null).catch(error => {
          if (only_null)
            throw error;
          return this.variables.operand_value(operand);
        }));
    } catch (error) {
      // Rather stop once too often
      this.context.output(`The condition for ${watch.label} could not be checked. ${error instanceof Error ? error.message : String(error)}\n`);
      return true;
    }
  }

  /** The host program has removed a watch */
  ended(number: number, hits?: string): void {
    const watch = this.find(number);
    if (!watch)
      return;
    watch.number = 0;
    this.take_hits(watch, hits);
    if (watch.is_start)
      return;
    const message = `${watch.label} is not watched any more, because its procedure has ended`;
    this.context.output(`${message}\n`);
    this.context.event("breakpoint", { reason: "changed", breakpoint: { id: watch.id, verified: false, message } });
  }
}
