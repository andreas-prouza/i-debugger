import { is_c } from "../shared/condition";
import { global_names } from "../shared/cSource";
import { C_CHARACTER, debug_name, element_name, expression_parts, field_labels, is_character, is_partial, join_values, parse_variable, POINTER_TYPE, quote,
  shown_value, structure_path, tree_level, Variable } from "../shared/variables";
import { HostAnswer, HostError } from "./HostClient";
import { Frame, SessionContext } from "./sessionTypes";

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
  presentationHint?: { attributes: string[] };
}

/** What can be changed. Partial: the value that is shown is not the one of the variable, so it can't be assigned. */
interface Target {
  expression: string;
  type: number;
  is_partial: boolean;
}

/** Bytes of the text a pointer in C points to that are shown. The length of an array is known. */
const TEXT_LENGTH = 256;
const MAX_TEXT_LENGTH = 65535;
/** The debugger may return only this much of a text */
const EVAL_LENGTH = 1024;
/** Length of the expressions in one request. The host program reads up to 2047 bytes per field. */
const EXPRESSIONS_LENGTH = 1500;
/** Load something once. After an error, the next one who needs it tries again. */
function cached<K, T>(map: Map<K, Promise<T>>, key: K, load: () => Promise<T>): Promise<T> {
  let value = map.get(key);
  if (!value) {
    value = load();
    map.set(key, value);
    value.catch(() => map.delete(key));
  }
  return value;
}

/** The Variables view: scopes, arrays, structures and what pointers point to */
export class Variables {
  /** Watched variables of the debug configuration */
  watched: string[] = [];
  /** Settable: what can be changed. Names: expressions of all entries, for a watch */
  private readonly containers = new Map<number, Container & { settable: Map<string, Target>, names: Map<string, string> }>();
  private next_container = 1;
  private readonly variable_names = new Map<string, Promise<Variable[]>>();
  private readonly global_names = new Map<number, Promise<string[]>>();

  constructor(private readonly context: SessionContext) { }

  /** The program goes on: the entries of VS Code are not valid any more */
  forget_stop(): void {
    this.containers.clear();
  }

  /** Another job is debugged now */
  reset(): void {
    this.variable_names.clear();
    this.global_names.clear();
  }

  /** The expression of an entry, for a watch */
  entry(reference: number, name: string): { expression: string | undefined, frame: Frame } | undefined {
    const container = this.containers.get(reference);
    return container && { expression: container.names.get(name), frame: container.frame };
  }

  private add_container(container: Container): number {
    const reference = this.next_container++;
    this.containers.set(reference, { ...container, settable: new Map(), names: new Map() });
    return reference;
  }

  async scopes(frame: Frame | undefined): Promise<unknown> {
    if (!frame || frame.view < 0)
      return { scopes: [] };

    const scopes: unknown[] = [];
    if (this.watched.length > 0)
      scopes.push({ name: "Watched", expensive: false, variablesReference: this.add_container({ kind: "watch", frame }) });

    let variables: Variable[] = [];
    try {
      variables = await this.load_variables(frame);
    } catch (error) {
      const text = error instanceof HostError && error.message_id === "CPF956E"
        ? "IBM i can't list the variables of this language. Use Watch or the Debug Console."
        : error instanceof Error ? error.message : String(error);
      scopes.push({ name: "Locals", expensive: false, variablesReference: this.add_container({ kind: "message", text, frame }) });
    }
    const locals = variables.filter(variable => variable.scope === "LOCAL");
    const globals = variables.filter(variable => variable.scope === "GLOBAL");
    if (locals.length > 0)
      scopes.push({ name: "Locals", presentationHint: "locals", expensive: false,
        variablesReference: this.add_container({ kind: "structure", variables: locals, path: "", frame }) });
    const is_c_source = is_c(this.context.language(frame.view)) && this.context.is_source(frame.view);
    if (is_c_source)
      scopes.push({ name: "Globals", expensive: true, variablesReference: this.add_container({ kind: "globals", locals, frame }) });
    else if (globals.length > 0)
      scopes.push({ name: "Globals", expensive: locals.length > 0,
        variablesReference: this.add_container({ kind: "structure", variables: globals, path: "", frame,
          hidden: new Set(tree_level(locals, "").map(({ label }) => label)) }) });
    return { scopes };
  }

  /** Names of the variables that can be used in the procedure of a call stack entry */
  load_variables(frame: Frame): Promise<Variable[]> {
    // A block inside of a procedure in C has its own variables
    const key = [frame.view, frame.procedure, is_c(this.context.language(frame.view)) ? frame.line : ""].join("|");
    return cached(this.variable_names, key, async () =>
      (await this.context.request("VARS", [frame.view, frame.procedure, frame.line, frame.thread])).data.map(parse_variable));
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
    const answers = await Promise.all(requests.map(list => this.context.request("DESCRIBE", [frame.view, frame.line, frame.thread, list])));
    return answers.flatMap(answer => answer.data.map(parse_variable));
  }

  /** Global variables of C: names in the source that the debugger knows, too */
  private async global_variables(frame: Frame, locals: Variable[]): Promise<Variable[]> {
    const names = await cached(this.global_names, frame.view, async () =>
      global_names((await this.context.request("SOURCE", [frame.view])).data.map(([text = ""]) => text).join("\n")));
    const hidden = new Set(tree_level(locals, "").map(({ label }) => label));
    return this.describe(names.filter(name => !hidden.has(name)), frame);
  }

  async variables(args: Record<string, unknown>): Promise<Child[]> {
    const container = this.containers.get(Number(args.variablesReference));
    if (!container)
      return [];
    const children = await this.children(container, args);
    for (const { name, evaluateName } of children)
      if (evaluateName)
        container.names.set(name, evaluateName);
    return children;
  }

  private async children(container: Container & { settable: Map<string, Target> }, args: Record<string, unknown>): Promise<Child[]> {
    const { frame, settable } = container;
    const language = this.context.language(frame.view);

    if (container.kind === "message")
      return [{ name: "(not available)", value: container.text, variablesReference: 0 }];

    if (container.kind === "watch")
      return Promise.all(this.watched.map(async expression => {
        if (expression.includes("="))
          return { name: expression, value: "(Not a variable)", variablesReference: 0 };
        const data = await this.eval(expression, frame).then(answer => answer.data,
          error => [[expression, `(${error instanceof Error ? error.message : String(error)})`]]);
        if (data.length !== 1)
          return { name: expression, value: "", evaluateName: expression,
            variablesReference: this.add_container({ kind: "element", expression, array: expression, is_watched: true, frame }) };
        return this.value_child(expression, { expression, type: 0 }, data[0], settable);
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
      return data.map((entry, index) => this.value_child(labels[index], { expression: entry[0], type: 0 }, entry, settable));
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

    const range = !in_c && indexes.length === 0 && numbers.length > 1
      ? await this.eval(`${name}(${first}..${last})`, frame).then(answer => answer.data, () => []) : [];
    return Promise.all(numbers.map(async (index, position) =>
      this.value_child(label(index), { expression: element(index), type: variable.type },
        range.length === numbers.length ? range[position] : await this.read_value(element(index), frame), settable)));
  }

  /** Entry for a value that can be changed, if it is complete */
  private value_child(label: string, target: { expression: string, type: number }, entry: string[], settable: Map<string, Target>): Child {
    settable.set(label, { ...target, is_partial: is_partial(entry) });
    return { name: label, value: shown_value(entry), evaluateName: target.expression, variablesReference: 0,
      ...is_partial(entry) && { presentationHint: { attributes: ["readOnly"] } } };
  }

  /** Entry for a variable. Its label doesn't have the names of the data structures around it. */
  private async variable_child(label: string, variable: Variable, frame: Frame,
      settable: Map<string, Target>): Promise<Child> {
    const language = this.context.language(frame.view);
    const evaluateName = debug_name(variable.name, language);
    /** The text that starts at an address. A pointer can point to anything, so an error is no surprise. */
    const c_text = async (length: number, size = Infinity) => {
      const { data } = await this.eval(`*${variable.name} :s ${length}`, frame).catch(() => ({ data: [] as string[][] }));
      if (data.length !== 1)
        return undefined;
      const text = data[0][1] ?? "";
      const is_cut = is_partial(data[0]) || text.length < size && (text.length >= length || text.length === EVAL_LENGTH);
      return `"${text}"${is_cut ? " … (cut off)" : ""}`;
    };
    if (variable.kind === "ARRAY" || variable.kind === "STRUCTS") {
      const child = this.array_child(label, { kind: "array", variable, indexes: [], frame }, evaluateName);
      if (is_c(language) && variable.type === C_CHARACTER && variable.dimensions.length === 1) {
        const size = variable.dimensions[0][1] + 1;
        child.value = await c_text(Math.min(MAX_TEXT_LENGTH, size), size)
          ?? (size > TEXT_LENGTH ? await c_text(TEXT_LENGTH, size) : undefined) ?? child.value;
      }
      return child;
    }
    if (variable.kind === "POINTER") {
      const text = variable.type === C_CHARACTER ? await c_text(TEXT_LENGTH) : undefined;
      return { name: label, value: text ?? await this.value_of(evaluateName, frame), evaluateName,
        variablesReference: this.add_container({ kind: "target", expression: `*${variable.name}`, frame }) };
    }
    return this.value_child(label, { expression: evaluateName, type: variable.type }, await this.read_value(evaluateName, frame), settable);
  }

  private array_child(name: string, container: Container & { kind: "array" }, evaluateName?: string): Child {
    const { variable, indexes } = container;
    const [low, high] = variable.dimensions[indexes.length] ?? [1, 0];
    const in_c = is_c(this.context.language(container.frame.view));
    const size = ([from, to]: [number, number]) => in_c ? to + 1 : from === 1 ? to : `${from}..${to}`;
    return {
      name, evaluateName,
      value: `Array(${variable.dimensions.slice(indexes.length).map(size).join(", ")})`,
      indexedVariables: Math.max(0, high - low + 1),
      variablesReference: this.add_container(container),
    };
  }

  /** Name, value and state of everything that the expression returns, see join_values */
  async eval(expression: string, frame?: Frame): Promise<HostAnswer> {
    const parts = expression_parts(expression);
    const last = parts.pop() ?? "";
    // All at once, so that no other EVAL comes in between. If a part fails, EVAL fails, too.
    for (const part of parts)
      this.context.request("PART", [part]).catch(error => this.context.log(`Expression: ${error}`));
    const answer = await this.context.request("EVAL", frame ? [last, frame.view, frame.line, frame.thread] : [last]);
    return { ...answer, data: join_values(answer.data) };
  }

  /** A variable that can't be read must not hide the others */
  private async read_value(expression: string, frame: Frame): Promise<string[]> {
    try {
      return (await this.eval(expression, frame)).data[0] ?? [expression, ""];
    } catch (error) {
      return [expression, `(${error instanceof Error ? error.message : String(error)})`];
    }
  }

  private async value_of(expression: string, frame: Frame): Promise<string> {
    return shown_value(await this.read_value(expression, frame));
  }

  async set_variable(args: Record<string, unknown>): Promise<unknown> {
    const container = this.containers.get(Number(args.variablesReference));
    const target = container?.settable.get(String(args.name));
    if (!container || !target)
      throw new Error("This entry can't be changed");
    if (target.is_partial) {
      const example = is_c(this.context.language(container.frame.view)) ? "" : `, for example %SUBSTR(${target.expression} 1 3) = 'ABC'`;
      throw new Error(`The value of ${target.expression} is not shown completely, so the rest would be lost. Change a part of it in the Debug Console${example}`);
    }
    const value = String(args.value ?? "");
    const assign = async (text: string) => {
      const { data } = await this.eval(`${target.expression} = ${text}`, container.frame);
      return { value: data[0] ? shown_value(data[0]) : "" };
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
}
