import { check_condition, Condition, parse_condition } from "../shared/condition";
import { base_name } from "../shared/variables";
import { Frame, SessionContext } from "./sessionTypes";
import { Variables } from "./Variables";

/** A variable that stops the program when it changes */
export interface Watch {
  id: number;
  /** For the debugger, and as the user knows it: SQLP_L2.V_COUNT and V_COUNT */
  expression: string;
  label: string;
  frame: Frame;
  is_local: boolean;
  /** Number of the host program, 0 = not active */
  number: number;
  condition?: Condition;
}

/** Watches of the host program. VS Code calls them data breakpoints. */
export class Watches {
  /** Everything VS Code has asked for, by the ID it uses for a data breakpoint */
  private readonly watches = new Map<string, Watch>();

  constructor(private readonly context: SessionContext, private readonly variables: Variables) { }

  /** Number: the one of the host program */
  find(number: number): Watch | undefined {
    return number > 0 ? [...this.watches.values()].find(watch => watch.number === number) : undefined;
  }

  /** Can this expression be watched? */
  async info(expression: string | undefined, frame: Frame | undefined): Promise<unknown> {
    if (!expression || !frame || expression.includes("="))
      return { dataId: null, description: "This entry can't be watched" };

    const label = expression;
    expression = await this.variables.debugger_expression(expression, frame);
    const is_local = await this.is_local(expression, frame);
    const id = [expression, frame.view, ...is_local ? [frame.procedure, frame.thread] : []].join("|");
    const old = this.watches.get(id);
    if (!old?.number)
      this.watches.set(id, { id: old?.id ?? this.watches.size + 1, expression, label, frame, is_local, number: 0 });
    return { dataId: id, description: label, accessTypes: ["write"], canPersist: false };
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
    for (const [id, watch] of this.watches)
      if (watch.number && !wanted.some(entry => entry.dataId === id))
        await this.remove(watch);

    const breakpoints: unknown[] = [];
    for (const { dataId, condition, hitCondition } of wanted) {
      const watch = this.watches.get(dataId);
      if (!watch) {
        breakpoints.push({ verified: false, message: "Set it again in the Variables view, while the program is stopped" });
        continue;
      }
      try {
        breakpoints.push({ id: watch.id, verified: true, message: await this.set(watch, condition?.trim(), hitCondition?.trim()) });
      } catch (error) {
        if (watch.number)
          await this.remove(watch);
        breakpoints.push({ id: watch.id, verified: false, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { breakpoints };
  }

  /** Returns a message for the user if only a part of the variable is watched */
  private async set(watch: Watch, condition?: string, hit_condition?: string): Promise<string | undefined> {
    if (hit_condition)
      throw new Error("A hit count is not possible here");
    watch.condition = condition ? parse_condition(condition) : undefined;
    if (watch.number)
      return undefined;

    const { expression, label, frame, is_local } = watch;
    // A global variable can be watched from any thread, and the one of the call stack entry may have ended
    const { fields: [number, watched, size] } = await this.context.request("WATCH",
      [expression, frame.view, frame.line, is_local ? frame.thread : "", is_local ? "1" : "0"]);
    watch.number = Number(number);
    if (Number(watched) >= Number(size))
      return undefined;
    const message = `Only the first ${watched} of ${size} bytes are watched`;
    this.context.output(`${label}: ${message}\n`);
    return message;
  }

  private async remove(watch: Watch): Promise<void> {
    // If it fails, the host program ignores this watch from now on
    await this.context.request("UNWATCH", [watch.number]).catch(error => this.context.log(`${watch.label}: ${error}`));
    watch.number = 0;
  }

  /**
   * IBM i has no conditions for watches, so they are checked after each change. The names are those
   * of the place where the watch was set. If that is not in the call stack, those of the stop position.
   */
  async is_met(watch: Watch, thread: string): Promise<boolean> {
    if (!watch.condition)
      return true;
    const frame = watch.is_local ? watch.frame : { ...watch.frame, thread };
    try {
      return await check_condition(watch.condition, operand =>
        this.variables.operand_value(operand, frame, watch.expression).catch(() => this.variables.operand_value(operand)));
    } catch (error) {
      // Rather stop once too often
      this.context.output(`The condition for ${watch.label} could not be checked. ${error instanceof Error ? error.message : String(error)}\n`);
      return true;
    }
  }

  /** The host program has removed a watch */
  ended(number: number): void {
    const watch = this.find(number);
    if (!watch)
      return;
    watch.number = 0;
    const message = `${watch.label} is not watched any more, because its procedure has ended`;
    this.context.output(`${message}\n`);
    this.context.event("breakpoint", { reason: "changed", breakpoint: { id: watch.id, verified: false, message } });
  }
}
