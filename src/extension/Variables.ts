import { check_condition, Comparison, Condition, debugger_condition, has_comparison, host_checks, HostChecks, host_comparison, is_assignment, is_c, is_null_check, is_text, literal_value } from "../shared/condition";
import { global_names } from "../shared/cSource";
import { table_counters } from "../shared/cobolSource";
import { copy_members, CopyMember, file_names, opm_names, opm_variables } from "../shared/opmSource";
import { find_sql_variable, internal_variables, mark_nearest, resolve_sql_names, sql_checks, SqlVariable, sql_variables } from "../shared/sqlRoutine";
import { decimal_format, is_number, is_same_packed, packed, packed_bytes } from "../shared/decimal";
import { assignment_groups, c_text_assignment, CCSID_HEX, C_CHARACTER, C_NUMBERS, C_PACKED, debug_name, element_name, element_of, expression_parts, full_path, has_own_blank, hexadecimal, is_address, is_character, is_null,
  is_null_pointer, is_partial, is_precompiler_field, join_values, length_bytes, length_field, LENGTH_STORAGE, nested_expression, other_character, parse_variable, part_assignments, POINTER_TYPE, preview, quote, readable_start, shown_value,
  single_literal, structure_path, text_assignment, text_capacity, text_part, text_units, TextStorage, tree_level, unquote, value_level, value_path, Variable, whole_value } from "../shared/variables";
import { HostAnswer, HostError } from "./HostClient";
import { Frame, frame_position, SessionContext } from "./sessionTypes";

interface ElementContainer {
  expression: string;
  array: string;
  indexes: number;
  path: string[];
}

/** In C: how many characters this array has. Undefined for everything else */
function characters([variable, ...others]: Variable[]): number | undefined {
  return variable?.kind === "ARRAY" && variable.type === C_CHARACTER && variable.dimensions.length === 1 && others.length === 0
    ? variable.dimensions[0][1] + 1 : undefined;
}

/** The side that is compared with a text in quotes, if it is no value */
function compared_with_text(left: string, right: string): string | undefined {
  const other = is_text(right) ? left : is_text(left) ? right : undefined;
  return other !== undefined && literal_value(other) === undefined ? other : undefined;
}

/** Which elements of an array the program uses: the current occurrence of OCCURS, or the current number of elements */
interface ArrayUse {
  current?: number;
  used?: number;
}

/** What VS Code can expand in the Variables view. Only valid until the program continues. */
type Container = { frame: Frame } & (
  /** Hidden: global variables that have the name of a local one. The debugger only finds the local one. */
  | { kind: "structure", variables: Variable[], path: string, hidden?: Set<string> }
  | { kind: "array", variable: Variable, indexes: number[] }
  /**
   * Whatever EVAL returns: an element of an array of data structures, or a watched expression. Path: labels down to this
   * entry. Indexes: number of those of the element, 0 = it is none
   */
  | ElementContainer & { kind: "element" }
  /** An array of data structures inside of such an element. Last: its highest index */
  | ElementContainer & { kind: "elements", last: number }
  | { kind: "sql", variables: SqlVariable[] }
  | { kind: "message", text: string }
  /** C: the global variables of a source, or what a pointer points to. Only read when it is expanded. */
  | { kind: "globals", locals: Variable[] }
  | { kind: "target", expression: string }
  | { kind: "watch" }
);

export interface Child {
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
  /** An array of characters in C, with its size */
  c_text?: number;
  sql?: SqlVariable;
}

/** Bytes of the text a pointer in C points to that are shown. The length of an array is known. */
const TEXT_LENGTH = 256;
const MAX_TEXT_LENGTH = 65535;
/** The debugger may return only this much of a text */
const EVAL_LENGTH = 1024;
/** Characters of a text in one request TEXT: a field has up to 2047 bytes */
const TEXT_PART = 500;
/** The same in hexadecimal: two digits for each of its up to four bytes */
const HEX_PART = 250;
/** Length of the expressions in one request. The host program reads up to 2047 bytes per field. */
const EXPRESSIONS_LENGTH = 1500;
const NOT_USED = "(not used)";
/** The messages of IBM i for an array without an index, and for a name that doesn't exist */
const INDEX_MISSING = "CPF7E2C";
const UNKNOWN_NAME = "CPF7E12";
/** The message of IBM i for a value behind a pointer that is not set */
const POINTER_NOT_SET = "CPF8E17";
/** ... for a type that the debugger can't assign, for example decimal(9,2) in C. The second one if the value is a decimal, too */
const WRONG_TYPE = ["CPF7E2B", "CPF8E03"];
const to_hex = (text: string): string => Buffer.from(text).toString("hex").toUpperCase();
const text_parts = (text: string, size = TEXT_PART): string[] => text.match(new RegExp(`[\\s\\S]{1,${size}}`, "gu")) ?? [];

/** The values of cached that are not loaded yet */
const pending = new WeakSet<Promise<unknown>>();

/** Load something once. After an error, the next one who needs it tries again. */
export function cached<K, T>(map: Map<K, Promise<T>>, key: K, load: () => Promise<T>): Promise<T> {
  const known = map.get(key);
  if (known)
    return known;
  const value = load();
  map.set(key, value);
  pending.add(value);
  const settled = () => { pending.delete(value); };
  value.then(settled, settled);
  value.catch(() => {
    // The map can have been cleared, and can have a new value
    if (map.get(key) === value)
      map.delete(key);
  });
  return value;
}

/**
 * The program has stopped: a request on its way can be answered only after it goes on. So who needs the data at the
 * stop has to load it again.
 */
export function forget_pending(...maps: Map<unknown, Promise<unknown>>[]): void {
  for (const map of maps)
    for (const [key, value] of map)
      if (pending.has(value))
        map.delete(key);
}

export const NULL_NEEDS_SQL = "IS NULL can only be used for the variables of an SQL routine";

/** The Variables view: scopes, arrays, structures and what pointers point to */
export class Variables {
  /** Watched variables of the debug configuration */
  watched: string[] = [];
  /** Settable: what can be changed. Names: expressions of all entries, for a watch */
  private readonly containers = new Map<number, Container & { settable: Map<string, Target>, names: Map<string, string> }>();
  private next_container = 1;
  private readonly variable_names = new Map<string, Promise<Variable[]>>();
  private readonly global_names = new Map<number, Promise<string[]>>();
  /** COBOL: names of the tables with DEPENDING ON, and the variables with their number of elements */
  private readonly table_counters = new Map<number, Promise<Map<string, string>>>();
  /** What array_use has asked for and doesn't exist */
  private readonly unknown_names = new Set<string>();
  /** The SQL variable that has just changed: SQL sets its indicator only after the value, so it can still be NULL */
  changed: string | undefined;

  constructor(private readonly context: SessionContext) { }

  /** The program goes on: the entries of VS Code are not valid any more */
  forget_stop(): void {
    this.containers.clear();
    this.changed = undefined;
  }

  /** See forget_pending */
  forget_pending(): void {
    forget_pending(this.variable_names, this.global_names, this.table_counters);
  }

  /** Another job is debugged now */
  reset(): void {
    this.variable_names.clear();
    this.global_names.clear();
    this.table_counters.clear();
    this.unknown_names.clear();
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
    const in_c = is_c(this.context.language(frame.view));
    const sql = await this.sql(frame);
    if (sql)
      return { scopes: [...scopes,
        { name: "Locals", presentationHint: "locals", expensive: false, variablesReference: this.add_container({ kind: "sql", variables: sql, frame }) },
        { name: "SQL Internals", expensive: true,
          variablesReference: this.add_container({ kind: "structure", variables: internal_variables(variables, sql), path: "", frame }) }] };

    const locals = variables.filter(variable => variable.scope === "LOCAL");
    const globals = variables.filter(variable => variable.scope === "GLOBAL");
    if (locals.length > 0)
      scopes.push({ name: "Locals", presentationHint: "locals", expensive: false,
        variablesReference: this.add_container({ kind: "structure", variables: locals, path: "", frame }) });
    const is_c_source = in_c && this.context.is_source(frame.view);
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
    const key = [frame.view, frame.procedure, is_c(this.context.language(frame.view)) ? `${frame.line}:${frame.scope ?? 0}` : ""].join("|");
    const [view, line] = frame_position(frame);
    return cached(this.variable_names, key, async () => {
      try {
        const { data } = await this.context.request("VARS", [view, frame.procedure, line, frame.thread]);
        return data.filter(fields => !is_precompiler_field(fields)).map(parse_variable);
      } catch (error) {
        if (!(error instanceof HostError) || error.message_id !== "CPF955F")
          throw error;
        return this.opm_variables(frame);
      }
    });
  }

  /** IBM i can't list the variables of an OPM program, so take the names in its source */
  private async opm_variables(frame: Frame): Promise<Variable[]> {
    const source = (await this.context.request("SOURCE", [frame.view])).data.map(([text = ""]) => text).join("\n");
    const language = this.context.language(frame.view);
    const [fields, ...members] = await Promise.all([
      this.context.request("FIELDS", [frame.view]).then(({ data }) => data.map(([name = ""]) => name), error => {
        this.context.log(`Fields of the files: ${error}`);
        return [];
      }),
      ...copy_members(source, language).map(member => this.copied_source(member, frame.view)),
    ]);
    const names = [...new Set([source, ...members].flatMap(text => opm_names(text, language)).concat(file_names(fields, source, language)))];
    return opm_variables(names, await this.describe(names, frame), language);
  }

  /** The text of a copybook of an OPM program, empty if it isn't found. It can be in the library of the source, too */
  private async copied_source({ library, file, member }: CopyMember, view: number): Promise<string> {
    const read = async (library: string) =>
      (await this.context.request("MEMBER", [library, file, member])).data.map(([text = ""]) => text).join("\n");
    try {
      return await read(library).catch(async error => {
        const [, source = ""] = library ? [] : (await this.context.request("FILES", [view])).data[0] ?? [];
        const parts = source.split("/");
        if (parts.length !== 3)
          throw error;
        return read(parts[0]);
      });
    } catch (error) {
      this.context.log(`Copybook ${file}(${member}): ${error}`);
      return "";
    }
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
    const answers = await Promise.all(requests.map(list => this.context.request("DESCRIBE", [...frame_position(frame), frame.thread, list])));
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

  /** The variables of an SQL source. Undefined if this is no SQL routine. */
  private async sql(frame: Frame): Promise<SqlVariable[] | undefined> {
    const variables = is_c(this.context.language(frame.view)) ? sql_variables(await this.load_variables(frame).catch(() => [])) : undefined;
    // The label has the name of the block if several blocks have a variable with this name
    const is_ambiguous = variables?.some(({ label, name }) => label !== name);
    return variables && is_ambiguous ? mark_nearest(variables, await this.context.sql_blocks(frame.view, frame.line)) : variables;
  }

  /** The CCSID of a text that has an own one. It is only in the listing, so this is not read for other variables */
  private async sql_ccsid({ kind, path }: SqlVariable, frame: Frame): Promise<number | undefined> {
    return kind === "char" || kind === "varchar" ? (await this.context.sql_ccsids(frame.view)).get(path) : undefined;
  }

  /** Names for suggestions in the Debug Console, with a dot between the parts */
  async names(frame: Frame): Promise<string[]> {
    const sql = await this.sql(frame);
    return sql ? sql.map(({ label }) => label) : (await this.load_variables(frame).catch(() => [])).map(({ name }) => name);
  }

  /** An expression of the user as the debugger needs it: V_COUNT in SQL is SQLP_L2.V_COUNT */
  async debugger_expression(expression: string, frame: Frame): Promise<string> {
    const sql = await this.sql(frame);
    return sql ? resolve_sql_names(expression, sql) : expression;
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
        try {
          return await this.expression_child(expression, expression, frame, settable);
        } catch (error) {
          return { name: expression, value: `(${error instanceof Error ? error.message : String(error)})`, variablesReference: 0 };
        }
      }));

    if (container.kind === "sql")
      return Promise.all([...container.variables].sort((a, b) => a.label < b.label ? -1 : 1)
        .map(variable => this.sql_child(variable.label, variable, frame, settable)));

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
      const data = await this.read(container.expression, frame);
      return Promise.all(value_level(data.map(([name]) => name), container.array, container.indexes, container.path).map(async ({ label, path, index, elements, last }) => {
        if (index !== undefined)
          return this.with_text(this.value_child(label, { expression: data[index][0], type: 0 }, data[index], settable), frame);
        if (last && !elements && await this.is_nested_array(container, path))
          return { name: label, value: `Array(${last})`, indexedVariables: last, variablesReference: this.add_container({ ...container, kind: "elements", path, last }) };
        return { name: label, value: elements ? `Array(${elements})` : "", variablesReference: this.add_container({ ...container, path }) };
      }));
    }

    if (container.kind === "elements") {
      const { expression, array, path, last } = container;
      const first = 1 + (Number(args.start) || 0);
      const count = Math.min(Number(args.count) || last, last - first + 1);
      return Array.from({ length: Math.max(0, count) }, (_none, position) => first + position).map(index => {
        const element = nested_expression(expression, path, language, index);
        return { name: `(${index})`, value: "", evaluateName: element, variablesReference: this.add_container({ kind: "element", expression: element,
          array: [value_path(array), ...path].join("."), indexes: container.indexes + 1, path: [], frame }) };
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
    const { current, used = Infinity }: ArrayUse = indexes.length === 0 ? await this.array_use(variable, frame) : {};
    if (variable.kind === "STRUCTS")
      return numbers.map(index => ({ name: label(index), value: index > used ? NOT_USED : index === current ? "(current occurrence)" : "", evaluateName: element(index),
        variablesReference: this.add_container(in_c ? { kind: "target", expression: element(index), frame }
          : { kind: "element", expression: element(index), array: variable.name, indexes: indexes.length + 1, path: [], frame }) }));
    if (in_c && variable.type === POINTER_TYPE) {
      const pointers = await this.describe(numbers.map(element), frame);
      return Promise.all(numbers.map(index => this.variable_child(label(index),
        pointers.find(pointer => pointer.name === element(index)) ?? { ...variable, kind: "SCALAR", name: element(index) }, frame, settable)));
    }

    const range = !in_c && indexes.length === 0 && numbers.length > 1
      ? await this.eval(`${name}(${first}..${last})`, frame).then(answer => answer.data, () => []) : [];
    // If the array is behind a pointer that is not set, only its first element tells so
    const is_missing = range.length === 0 && !in_c && numbers.length > 0
      && is_null(await this.read_value(element_name(name, [...indexes.map((_index, level) => variable.dimensions[level][0]), low], in_c), frame));
    return Promise.all(numbers.map(async (index, position) =>
      index > used ? { name: label(index), value: NOT_USED, evaluateName: element(index), variablesReference: 0, presentationHint: { attributes: ["readOnly"] } }
      : this.value_child(label(index), { expression: element(index), type: variable.type },
        is_missing ? [element(index), "", "NULL"] : range.length === numbers.length ? range[position] : await this.read_value(element(index), frame), settable)));
  }

  /**
   * Is it an array of data structures? The names of the values are the same for a data structure of arrays: both have
   * ITEMS.SUB.A(2,1). But only for the array, the debugger wants an index.
   */
  private async is_nested_array({ expression, indexes, frame }: ElementContainer & { frame: Frame }, path: string[]): Promise<boolean> {
    const language = this.context.language(frame.view);
    if (indexes === 0 || is_c(language))
      return false;
    return this.eval(nested_expression(expression, path, language), frame).then(() => false,
      error => error instanceof HostError && error.message_id === INDEX_MISSING);
  }

  /**
   * Which elements of an array does the program use? The compiler of RPG has variables for that, which EVAL knows, but
   * which are in no list (seen on 7.5). In COBOL, the source has the name of the variable.
   */
  private async array_use(variable: Variable, frame: Frame): Promise<ArrayUse> {
    const language = this.context.language(frame.view);
    if (variable.dimensions.length !== 1)
      return {};
    const read = async (name: string) => {
      const key = [this.context.module_key(frame.view), frame.procedure, name].join("|");
      if (this.unknown_names.has(key))
        return undefined;
      try {
        const value = Number((await this.eval(name, frame)).data[0]?.[1]);
        return value >= 0 && value <= variable.dimensions[0][1] ? value : undefined;
      } catch (error) {
        if (error instanceof HostError && error.message_id === UNKNOWN_NAME)
          this.unknown_names.add(key);
        return undefined;
      }
    };
    if (language === "rpgle") {
      if (variable.name.includes("."))
        return {};
      const [current, used] = await Promise.all([variable.kind === "STRUCTS" ? read(`_QRNU_DSI_${variable.name}`) : undefined, read(`_QRNU_VARDIM_ELEMS_${variable.name}`)]);
      return { current, used };
    }
    if (language !== "cblle" && language !== "cbl")
      return {};
    const counters = await cached(this.table_counters, frame.view, async () =>
      table_counters((await this.context.request("SOURCE", [frame.view])).data.map(([text = ""]) => text).join("\n"))).catch(() => undefined);
    const counter = counters?.get(variable.name.split(".").pop()!.toUpperCase());
    return counter ? { used: await read(counter) } : {};
  }

  /** Entry for a value that can be changed, if it is complete */
  private value_child(label: string, target: Omit<Target, "is_partial">, entry: string[], settable: Map<string, Target>): Child {
    // Behind a pointer that is not set, there is nothing to change. A variable in SQL can get a value.
    const has_storage = !is_null(entry) || target.sql?.indicator !== undefined;
    if (has_storage)
      settable.set(label, { ...target, is_partial: is_partial(entry) });
    return { name: label, value: shown_value(entry), evaluateName: target.expression, variablesReference: 0,
      ...(is_partial(entry) || !has_storage) && { presentationHint: { attributes: ["readOnly"] } } };
  }

  /** An RPG pointer only has an address. If there is a text behind it, show it, too. */
  private async with_text(child: Child, frame: Frame): Promise<Child> {
    if (!child.evaluateName || !is_address(child.value) || is_c(this.context.language(frame.view)))
      return child;
    const [entry] = await this.eval(`${child.evaluateName} :C ${TEXT_LENGTH}`, frame).then(({ data }) => data, () => []);
    const text = readable_start(entry?.[1] ?? "");
    return text ? { ...child, value: `${child.value} "${text}"` } : child;
  }

  /** Entry for a variable of an SQL source */
  private async sql_child(label: string, variable: SqlVariable, frame: Frame, settable: Map<string, Target>, with_all = false): Promise<Child> {
    const { path, kind, type } = variable;
    if (kind === "other") {
      const variables = await this.load_variables(frame);
      const single = variables.find(({ name }) => name === path);
      return { ...single ? await this.variable_child(label, single, frame, settable)
        : { name: label, value: "", variablesReference: this.add_container({ kind: "structure", variables, path, frame }) }, evaluateName: variable.label };
    }
    try {
      const entry = await this.sql_entry(variable, frame, with_all);
      return { ...this.value_child(label, { expression: path, type, sql: variable }, entry, settable), evaluateName: variable.label };
    } catch (error) {
      return { name: label, value: `(${error instanceof Error ? error.message : String(error)})`, evaluateName: variable.label, variablesReference: 0 };
    }
  }

  /** The indicator of a variable that has just changed gets its value later. It isn't NULL any more */
  private async is_sql_null({ path, indicator }: SqlVariable, frame: Frame): Promise<boolean> {
    return indicator !== undefined && path !== this.changed && Number((await this.eval(indicator, frame)).data[0]?.[1]) < 0;
  }

  /** Name, value and state, as from EVAL */
  private async sql_entry(variable: SqlVariable, frame: Frame, with_all = false): Promise<string[]> {
    const { path, kind, size } = variable;
    const read = async (expression: string, ccsid?: number) => (await this.eval(expression, frame, false, ccsid)).data[0] ?? [expression, ""];
    if (await this.is_sql_null(variable, frame))
      return [path, "", "NULL"];
    if (kind === "number")
      return read(path);
    const length = kind === "varchar" ? Number((await read(`${path}.LEN`))[1]) : size;
    if (!(length > 0))
      return [path, ""];
    const all = Math.min(length, size);
    const ccsid = await this.sql_ccsid(variable, frame);
    const data = `${path}${kind === "varchar" ? ".DAT" : ""}`;
    let [, text = "", state = ""] = await read(`*${data} :s ${Math.min(all, MAX_TEXT_LENGTH)}`, ccsid);
    let shown = MAX_TEXT_LENGTH;
    for (; with_all && shown < all && !state; shown += MAX_TEXT_LENGTH) {
      const [, more = "", more_state = ""] = await read(`*(${data}+${shown}) :s ${Math.min(all - shown, MAX_TEXT_LENGTH)}`, ccsid);
      text += more;
      state = more_state;
    }
    return [path, text.trimEnd(), state || (shown < all ? "CUT" : "")];
  }

  /**
   * Entry for an expression of the user, for example in the Watch view. Data structures, arrays and
   * pointers can be expanded. Fails if the debugger doesn't know the expression.
   * With all: also the rest of a text with more than 65535 characters.
   */
  async expression_child(label: string, expression: string, frame: Frame, settable = new Map<string, Target>(), with_all = false): Promise<Child> {
    const language = this.context.language(frame.view);
    const sql = await this.sql(frame);
    const sql_variable = sql && find_sql_variable(expression, sql);
    if (sql_variable)
      return this.sql_child(label, sql_variable, frame, settable, with_all);
    const name = sql ? resolve_sql_names(expression, sql) : expression;

    const in_c = is_c(language);
    const known = in_c ? await this.c_expression(label, name, frame, settable) : await this.named_child(label, name, frame, settable);
    if (known)
      return known;
    const data = await this.read(name, frame, with_all);
    // An element of an array: the index is not repeated for each field
    const element = in_c ? { array: name, indexes: 0 } : element_of(name);
    const array = in_c ? name : full_path(element.array, await this.load_variables(frame).catch(() => []));
    const { indexes } = element;
    // A data structure can have only one field
    if (data.length === 1 && !value_path(data[0][0]).toUpperCase().startsWith(`${value_path(array.toUpperCase())}.`))
      return this.with_text(this.value_child(label, { expression: name, type: 0 }, data[0], settable), frame);
    return { name: label, value: preview(data.map(entry => entry[0]), data.map(shown_value), indexes > 0 ? array : name, indexes), evaluateName: name,
      variablesReference: this.add_container({ kind: "element", expression: name, array: indexes > 0 ? array : name, indexes, path: [], frame }) };
  }

  /** The name of a data structure or an array */
  private async named_child(label: string, name: string, frame: Frame, settable: Map<string, Target>): Promise<Child | undefined> {
    const all = await this.load_variables(frame).catch(() => []);
    const path = full_path(name, all);
    for (const scope of ["LOCAL", "GLOBAL"]) {
      const variables = all.filter(variable => variable.scope === scope);
      const variable = variables.find(entry => entry.name === path);
      if (variable)
        return variable.kind === "SCALAR" ? undefined : this.variable_child(label, variable, frame, settable);
      if (variables.some(entry => entry.name.startsWith(`${path}.`))) {
        const data = await this.read(name, frame).catch(() => []);
        return { name: label, value: data.length > 0 ? preview(data.map(entry => entry[0]), data.map(shown_value), path, 0) : "", evaluateName: name,
          variablesReference: this.add_container({ kind: "structure", variables, path, frame }) };
      }
    }
    return undefined;
  }

  /** A structure, an array or a pointer in C */
  private async c_expression(label: string, name: string, frame: Frame, settable: Map<string, Target>): Promise<Child | undefined> {
    if (!/^[\w.()[\]*>-]+$/.test(name))
      return undefined;
    const variables = await this.describe([name], frame);
    if (variables.length === 0)
      return undefined;
    if (variables.length === 1 && variables[0].name === name)
      return variables[0].kind === "SCALAR" ? undefined : this.variable_child(label, variables[0], frame, settable);
    return { name: label, value: "", evaluateName: name, variablesReference: this.add_container({ kind: "structure", variables,
      path: structure_path(name, variables.map(variable => variable.name)), frame }) };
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
      if (is_null(data[0]))
        return undefined;
      const is_cut = is_partial(data[0]) || text.length < size && (text.length >= length || text.length === EVAL_LENGTH);
      return `"${text}"${is_cut ? " … (cut off)" : ""}`;
    };
    if (variable.kind === "ARRAY" || variable.kind === "STRUCTS") {
      const child = this.array_child(label, { kind: "array", variable, indexes: [], frame }, evaluateName);
      if (is_c(language) && variable.type === C_CHARACTER && variable.dimensions.length === 1) {
        const size = variable.dimensions[0][1] + 1;
        const text = await c_text(Math.min(MAX_TEXT_LENGTH, size), size) ?? (size > TEXT_LENGTH ? await c_text(TEXT_LENGTH, size) : undefined);
        child.value = text ?? child.value;
        if (text !== undefined)
          settable.set(label, { expression: variable.name, type: 0, is_partial: !text.endsWith('"'), c_text: size });
      }
      const { current, used } = await this.array_use(variable, frame);
      child.value += `${used === undefined ? "" : `, ${used} used`}${current ? `, occurrence ${current}` : ""}`;
      return child;
    }
    if (variable.kind === "POINTER") {
      const address = await this.read_value(evaluateName, frame);
      if (is_null(address) || is_null_pointer(address[1] ?? ""))
        return { name: label, value: "NULL", evaluateName, variablesReference: 0 };
      const text = variable.type === C_CHARACTER ? await c_text(TEXT_LENGTH) : undefined;
      return { name: label, value: text ?? shown_value(address), evaluateName,
        variablesReference: this.add_container({ kind: "target", expression: `*${variable.name}`, frame }) };
    }
    return this.with_text(this.value_child(label, { expression: evaluateName, type: variable.type }, await this.read_value(evaluateName, frame), settable), frame);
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

  /** Name, value and state of everything that the expression returns, see join_values. With all: a number is a limit in bytes */
  async eval(expression: string, frame?: Frame, with_all: boolean | number = false, ccsid?: number): Promise<HostAnswer> {
    const all = with_all === true ? "ALL" : with_all ? `ALL ${with_all}` : "";
    const parts = expression_parts(expression);
    const last = parts.pop() ?? "";
    // All at once, so that no other EVAL comes in between. If a part fails, EVAL fails, too.
    for (const part of parts)
      this.context.request("PART", [part]).catch(error => this.context.log(`Expression: ${error}`));
    const answer = await this.context.request("EVAL", [last, ...frame ? [...frame_position(frame), frame.thread] : all ? ["", "", ""] : [], ...all || ccsid ? [all] : [], ...ccsid ? [ccsid] : []]);
    return { ...answer, data: join_values(answer.data) };
  }

  /** The values of an expression. Behind a pointer that is not set, that is one entry with the state NULL. */
  private async read(expression: string, frame: Frame, with_all = false): Promise<string[][]> {
    try {
      const { data } = await this.eval(expression, frame, with_all);
      return Promise.all(data.map(entry => is_partial(entry) || with_all ? this.large_object(entry, frame, with_all) : entry));
    } catch (error) {
      if (error instanceof HostError && error.message_id === POINTER_NOT_SET)
        return [[expression, "", "NULL"]];
      throw error;
    }
  }

  /**
   * A CLOB in RPG has a field with its length: it can be complete, although the field has more bytes than can be
   * read. The length counts bytes, so the host program has to cut off the rest before it converts the text.
   */
  private async large_object(entry: string[], frame: Frame, with_all: boolean): Promise<string[]> {
    const name = length_field(entry[0]);
    if (!name)
      return entry;
    const length = Number(await this.eval(name, frame).then(({ data }) => data[0]?.[1], () => undefined) || NaN);
    if (!(length >= 0) || length > MAX_TEXT_LENGTH && !with_all)
      return entry;
    if (with_all) {
      // Everything was read. A smaller field is shown as it is, as in the Variables view
      const storage = await this.text_storage(entry[0], frame).catch(() => undefined);
      if (!storage || storage.bytes <= MAX_TEXT_LENGTH || length > storage.bytes)
        return entry;
    }
    if (length === 0)
      return [entry[0], "", ""];
    const [text] = await this.eval(entry[0], frame, length).then(({ data }) => data, () => []);
    return text ? [entry[0], text[1], text[2]] : entry;
  }

  /** At the first line of an SQL routine, its parameters have no values yet */
  async is_sql(frame: Frame): Promise<boolean> {
    return await this.sql(frame) !== undefined;
  }

  /**
   * Value of an operand of a condition. Undefined: it is NULL in SQL, so no comparison is true.
   * Only null: any other value is returned as an empty text.
   */
  async operand_value(operand: string, frame?: Frame, only_null = false): Promise<string | undefined> {
    const sql = frame && await this.sql(frame);
    const variable = sql && find_sql_variable(operand, sql);
    if (only_null) {
      if (!variable)
        throw new Error(NULL_NEEDS_SQL);
      return await this.is_sql_null(variable, frame) ? undefined : "";
    }
    if (frame && !sql && is_c(this.context.language(frame.view))) {
      const text = await this.c_operand_text(operand, frame).catch(() => undefined);
      if (text)
        return whole_value(operand, text);
    }
    if (!variable || variable.kind === "other")
      return whole_value(operand, (await this.eval(sql ? resolve_sql_names(operand, sql) : operand, frame)).data);
    const entry = await this.sql_entry(variable, frame);
    return is_null(entry) ? undefined : whole_value(operand, [entry]);
  }

  /** The text of an array of characters in C, or behind a pointer to characters. EVAL only returns the address. */
  private async c_operand_text(operand: string, frame: Frame): Promise<string[][] | undefined> {
    const size = await this.c_text_length(operand, frame);
    if (!size)
      return undefined;
    const { data } = await this.eval(`*${operand} :s ${Math.min(size, MAX_TEXT_LENGTH)}`, frame);
    return data.length === 1 && !is_null(data[0]) ? data : undefined;
  }

  /** How much of it is read. Undefined: it is something else */
  private async c_text_length(operand: string, frame: Frame): Promise<number | undefined> {
    const described = await this.describe([operand], frame);
    const is_pointer = described.length === 1 && described[0].kind === "POINTER" && described[0].type === C_CHARACTER;
    return is_pointer ? TEXT_LENGTH : characters(described);
  }

  /** Checks a condition that IBM i has not checked. Read: how to get the value of an operand */
  is_met(condition: Condition, frame: Frame | undefined, read = (operand: string, only_null: boolean) => this.operand_value(operand, frame, only_null)): Promise<boolean> {
    // The program is stopped, so a variable that is in several comparisons is only read once
    const values = new Map<string, Promise<string | undefined>>();
    return check_condition(condition, (operand, only_null) => cached(values, `${only_null}|${operand}`, () => read(operand, only_null)), {
      result: comparison => this.compare_in_c(comparison, frame),
      bytes: async text => (await this.context.request("CHECK", [text, 1])).fields[1],
      is_text: operand => this.is_text_variable(operand, frame),
    });
  }

  /**
   * What the host program can check of the condition of a watch, see host_checks. It must never rule out a change that
   * is_met would accept. Changed: the variable that is watched.
   */
  async host_checks(condition: Condition, frame: Frame, changed: string): Promise<HostChecks | undefined> {
    const sql = await this.sql(frame);
    const language = this.context.language(frame.view);
    const ccsids = sql ? await this.context.sql_ccsids(frame.view) : undefined;
    return host_checks(condition, async comparison => {
      if (sql)
        return sql_checks(comparison, sql, changed, ccsids);
      if (!is_c(language))
        return host_comparison(comparison);
      // As in compare_in_c
      const { left, operator, right } = comparison;
      const has_literal = literal_value(left) !== undefined || literal_value(right) !== undefined;
      const variable = compared_with_text(left, right) ?? (has_literal ? undefined : left);
      // For a text, the debugger compares the address. Without its type, nobody knows
      const size = variable === undefined ? undefined : await this.c_text_length(variable, frame).catch(() => NaN);
      if (size !== undefined && (!size || !has_literal))
        return undefined;
      if (size)
        return host_comparison({ left: variable === left ? `*${left}` : left, operator, right: variable === right ? `*${right}` : right },
          `:s ${Math.min(size, MAX_TEXT_LENGTH)}`);
      const is_packed = await this.has_packed(left, right, frame);
      if (is_packed !== false)
        return is_packed ? host_comparison(comparison) : undefined;
      const expression = debugger_condition(`${left} ${operator} ${right}`, language);
      return is_null_check(comparison) || is_assignment(expression, language) ? undefined : ["IF", expression];
    });
  }

  /**
   * Is a packed number of C compared with another number? The debugger ignores its decimals if the other one has none
   * (3.25 > 3 is not met, seen on 7.5), and all other comparisons are an error. But it shows the right value.
   * Undefined: nobody knows, because a variable can't be described. An expression never can.
   */
  private async has_packed(left: string, right: string, frame: Frame): Promise<boolean | undefined> {
    const names = [left, right].filter(side => literal_value(side) === undefined);
    if (is_text(left) || is_text(right) || names.length === 0)
      return false;
    const described = await Promise.all(names.map(name => this.describe([name], frame).catch(() => /^\s*[\w.]+\s*$/.test(name) ? undefined : [])));
    if (described.includes(undefined))
      return undefined;
    return (described as Variable[][]).every(([variable, ...others]) => variable?.kind === "SCALAR" && others.length === 0 && C_NUMBERS.includes(variable.type))
      && (described as Variable[][]).some(([variable]) => variable.type === C_PACKED);
  }

  /** Is the operand of a condition a character variable? Its value doesn't tell it: 01 can be a text or a number */
  private async is_text_variable(operand: string, frame: Frame | undefined): Promise<boolean> {
    const sql = frame && await this.sql(frame);
    if (sql) {
      const kind = find_sql_variable(operand, sql)?.kind;
      return kind === "char" || kind === "varchar";
    }
    if (frame && is_c(this.context.language(frame.view)))
      return await this.c_operand_text(operand, frame).catch(() => undefined) !== undefined;
    // As for the value: a watch can have been set at another place than the stop position
    return await this.text_storage(operand, frame).catch(() => frame && this.text_storage(operand)).catch(() => undefined) !== undefined;
  }

  /**
   * In C and C++, the debugger compares: a character is a number there, and a pointer can be 0. Undefined for an array
   * of characters, because C only compares its address, and for a packed number.
   */
  private async compare_in_c({ left, operator, right }: Comparison, frame: Frame | undefined): Promise<boolean | undefined> {
    const language = frame ? this.context.language(frame.view) : "";
    if (!frame || !is_c(language) || await this.sql(frame))
      return undefined;
    const expression = debugger_condition(`${left} ${operator} ${right}`, language);
    try {
      if (await this.has_address(left, right, frame))
        return undefined;
      const result = this.is_true(expression, frame);
      result.catch(() => undefined);
      return await this.has_packed(left, right, frame) ? undefined : await result;
    } catch (error) {
      // An array and a text, or the reason is the same for the shown values
      this.context.log(`${expression}: ${error}`);
      return undefined;
    }
  }

  /** A condition in C that is no comparison of two values, for example  flags & 4 . The debugger has a value for it. */
  async is_true(expression: string, frame: Frame): Promise<boolean> {
    const language = this.context.language(frame.view);
    if (!is_c(language) || is_assignment(expression, language))
      throw new Error("It is no simple comparison, and IBM i can't check it here");
    const value = whole_value(expression, (await this.eval(expression, frame)).data);
    return !is_null_pointer(value) && Number(value) !== 0;
  }

  /** An assignment in the Debug Console, for example  NAME = 'ABC' . Returns the new values. */
  async assign(expression: string, frame?: Frame): Promise<string[][]> {
    const sql = frame && await this.sql(frame);
    if (sql) {
      const [, name = "", value = ""] = /^\s*([^=<>!]+?)\s*=(?!=)\s*(.*?)\s*$/s.exec(expression) ?? [];
      const variable = name ? find_sql_variable(name, sql) : undefined;
      if (variable)
        return [await this.assign_sql(variable, value, frame)];
      return (await this.eval(resolve_sql_names(expression, sql), frame)).data;
    }
    if (is_c(frame ? this.context.language(frame.view) : "")) {
      const text = frame && c_text_assignment(expression);
      const size = text && await this.c_text_size(text.name, frame);
      if (text && size)
        return [await this.assign_c_text(text.name, text.parts, size, frame)];
      const [, name, value] = /^\s*([\w.()[\]*>-]+?)\s*(?<![-*>])=(?!=)\s*(.+?)\s*$/s.exec(expression) ?? [];
      return name && frame ? this.assign_c(name, value, frame) : (await this.eval(expression, frame)).data;
    }
    const text = text_assignment(expression);
    return text ? this.assign_text(text.name, unquote(text.literal), frame) : (await this.eval(expression, frame)).data;
  }

  /** What is needed to assign a text to a variable. Undefined if it is no text. */
  private async text_storage(name: string, frame?: Frame): Promise<TextStorage | undefined> {
    const { fields: [kind, bytes, ccsid] } = await this.context.request("SIZE", [name, ...frame ? [...frame_position(frame), frame.thread] : []]);
    return kind ? { is_varying: kind === "VARYING", bytes: Number(bytes), ccsid: Number(ccsid) } : undefined;
  }

  /**
   * Assign any text to a variable of RPG, COBOL or CL. The debugger has an assignment for it, but it can't
   * do everything: no empty text, not more than 8000 characters, only the characters of the job, and
   * the wrong blanks behind a text in UTF-8. Then the characters are assigned in parts with %SUBSTR.
   */
  private async assign_text(name: string, value: string, frame?: Frame): Promise<string[][]> {
    const part = text_part(name);
    const variable = part?.name ?? name;
    const storage = await this.text_storage(variable, frame);
    if (!storage)
      return (await this.eval(`${name} = ${quote(value)}`, frame)).data;

    const { is_varying, ccsid } = storage;
    const units = text_units(value, ccsid);
    // The debugger counts bytes. In a double-byte CCSID, a character has several, and only the host program knows them
    const is_mixed = ccsid === 0 && /[^\0-\x7f]/.test(value) && await this.check_text(value) !== units.length;
    const check_length = (capacity: number, length = units.length) => {
      if (length > capacity)
        throw new Error(`The value is too long, ${name} has ${capacity} ${is_mixed || ccsid && has_own_blank(ccsid) ? "bytes" : "characters"}`);
    };
    let length_size: Promise<2 | 4> | undefined;
    const get_length_size = () => length_size ??= this.length_size(variable, ccsid, frame);
    // The debugger doesn't check the end of a text with a varying length
    const capacity_for = async (length: number) =>
      text_capacity(storage, is_varying && length > text_capacity(storage, 4) ? await get_length_size() : 2);
    if (part && (part.position < 1 || part.position + part.length - 1 > await capacity_for(part.position + part.length - 1)))
      throw new Error(`${name} is not inside of ${variable}`);
    const fill = (length: number) => [...units, ...Array<string>(length - units.length).fill(" ")];
    const run = async (assignments: string[]) => {
      // Many short ones for a text in Unicode, so don't wait for each of them
      for (const group of assignment_groups(assignments))
        await Promise.all(group.map(assignment => this.eval(assignment, frame)));
    };
    // All others are the same in every CCSID, or are assigned in hexadecimal
    const check_characters = () => this.check_text(units.filter(unit => typeof unit === "string" && unit > "\x7f").join(""));
    if ((ccsid === CCSID_HEX || is_mixed) && frame) {
      const { position, length: count } = part ?? { position: 1, length: await capacity_for(Infinity) };
      const length = await this.check_text(value);
      check_length(count, length);
      if (is_varying && !part)
        await run([`${name} = X'${hexadecimal(length, await get_length_size())}'`]);
      await this.write_characters(variable, is_varying && !part ? value : value + " ".repeat(count - length), position + count - 1, frame, position - 1);
      return (await this.eval(name, frame)).data;
    }
    if (part) {
      const { position, length } = part;
      check_length(length);
      await check_characters();
      await run(part_assignments(variable, fill(length), storage, position));
      return (await this.eval(name, frame)).data;
    }

    check_length(await capacity_for(units.length));
    const literal = single_literal(units, ccsid);
    if (literal && (is_varying || !has_own_blank(ccsid)))
      return (await this.eval(`${name} = ${literal}`, frame)).data;
    await check_characters();
    if (is_varying) {
      // A literal in hexadecimal starts at the length. Only then nothing but the length is changed
      await run([`${name} = X'${hexadecimal(units.length, await get_length_size())}'`, ...part_assignments(name, units, storage)]);
    } else if (has_own_blank(ccsid)) {
      await run(part_assignments(name, fill(storage.bytes), storage));
    } else {
      await run([`${name} = ' '`, ...part_assignments(name, units, storage)]);
    }
    return (await this.eval(name, frame)).data;
  }

  /** Bytes of the current length of a varying text, see other_character. The value is the same afterwards. */
  private async length_size(name: string, ccsid: number, frame?: Frame): Promise<2 | 4> {
    const first = `%SUBSTR(${name} 1 1)`;
    const read = async (expression: string, bytes: number) => (await this.eval(`${expression} :X ${bytes}`, frame)).data[0]?.[1] ?? "";
    const write = (character: string) => this.eval(`${first} = X'${character}'`, frame);
    const [before, character] = await Promise.all([read(name, LENGTH_STORAGE), read(first, 2)]);
    const other = other_character(before, ccsid);
    // All at once: whatever fails or ends in between, the program must not go on with the wrong character
    const [, after] = await Promise.all([write(other), read(name, LENGTH_STORAGE), write(character.slice(0, other.length))]);
    return length_bytes(before, after);
  }

  /**
   * Assign a number or a character in C. The debugger can't assign to a packed number, for example decimal(9,2),
   * but it can write every byte of it. Its format is known from the value: all digits are shown.
   */
  private async assign_c(name: string, value: string, frame: Frame): Promise<string[][]> {
    try {
      return (await this.eval(`${name} = ${value}`, frame)).data;
    } catch (error) {
      if (!(error instanceof HostError) || !WRONG_TYPE.includes(error.message_id) || is_assignment(value, "c"))
        throw error;
      const read = async (expression: string) => (await this.eval(expression, frame)).data[0]?.[1]?.trim() ?? "";
      const old = await read(name);
      const format = decimal_format(old);
      // Better no assignment than one to something else
      if (!format || !is_same_packed(await read(`*(char *)&${name} :x ${packed_bytes(format)}`), packed(old, format)))
        throw error;
      const bytes = packed(is_number(value) ? value : await read(value), format).match(/../g) ?? [];
      await Promise.all(bytes.map((byte, index) => this.eval(`*((char *)&${name}+${index}) = 0x${byte}`, frame)));
      return (await this.eval(name, frame)).data;
    }
  }

  /** Would the debugger compare the address of a text? For < and >, it does that without an error (seen on 7.5) */
  private async has_address(left: string, right: string, frame: Frame): Promise<boolean> {
    const variable = compared_with_text(left, right);
    if (variable && await this.c_text_length(variable, frame).catch(() => undefined))
      return true;
    return literal_value(left) === undefined && literal_value(right) === undefined
      && Boolean(await this.c_text_size(left, frame).catch(() => undefined));
  }

  /** Does the debugger compare something in this condition of a C program in another way than is_met? */
  is_compared_wrong(condition: Condition, frame: Frame): Promise<boolean> {
    return has_comparison(condition, async ({ left, right }) =>
      await this.has_address(left, right, frame) || await this.has_packed(left, right, frame) !== false);
  }

  /** Size of an array of characters in C. Undefined for everything else. */
  private async c_text_size(name: string, frame: Frame): Promise<number | undefined> {
    return characters(await this.describe([name], frame));
  }

  /**
   * Before a text is assigned in several parts: does the job have all its characters? An error in the middle
   * would leave the variable with a mix of the old and the new text. Returns the number of bytes in the job.
   */
  private async check_text(text: string, ccsid?: number): Promise<number> {
    const answers = await Promise.all(text_parts(text, ccsid && HEX_PART).map(part => this.context.request("CHECK", ccsid ? [to_hex(part), "", ccsid] : [part])));
    return answers.reduce((bytes, { fields }) => bytes + Number(fields[0]), 0);
  }

  /**
   * The debugger can't assign a text in C, but the host program writes its bytes. Returns the position behind them.
   * CCSID: that of the variable if it has an own one. The job may not have all characters, so they are sent in hexadecimal.
   */
  private async write_characters(array: string, text: string, size: number, frame: Frame, offset = 0, ccsid?: number): Promise<number> {
    const parts = text_parts(text, ccsid && HEX_PART);
    if (parts.length > 1 && offset + await this.check_text(text, ccsid) > size)
      throw new Error("The text is too long for this variable");
    for (const part of parts) {
      const { fields } = await this.context.request("TEXT", [array, ...frame_position(frame), frame.thread,
        ccsid ? `${offset} ${size} ${ccsid}` : `${offset} ${size}`, ccsid ? to_hex(part) : part]);
      offset += Number(fields[0]);
    }
    return offset;
  }

  /** Parts: texts, and numbers of single bytes */
  private async assign_c_text(array: string, parts: (string | number)[], size: number, frame: Frame): Promise<string[]> {
    // Check all of it before the first part is written
    let length = 0;
    for (const part of parts)
      length += typeof part === "number" ? 1 : parts.length > 1 ? await this.check_text(part) : part.length;
    if (length >= size)
      throw new Error(`The value is too long, ${array} has ${size} bytes, and one is needed for its end`);
    let end = 0;
    for (const part of [...parts, 0]) {
      if (typeof part === "string")
        end = await this.write_characters(array, part, size - 1, frame, end);
      else
        await this.eval(`*(char *)(${array}+${end++}) = ${part}`, frame);
    }
    const [entry] = (await this.eval(`*${array} :s ${size}`, frame)).data;
    return [array, `"${entry?.[1] ?? ""}"`, entry?.[2] ?? ""];
  }

  /** Assign to a variable of an SQL source: NULL, a text in quotes, a number, or another variable */
  private async assign_sql(variable: SqlVariable, value: string, frame: Frame): Promise<string[]> {
    const { path, kind, size, indicator, label } = variable;
    const set_indicator = async (number: number) => { if (indicator) await this.eval(`${indicator} = ${number}`, frame); };
    if (/^null$/i.test(value)) {
      if (!indicator)
        throw new Error(`${label} can't be NULL`);
      await set_indicator(-1);
      if (this.changed === path)
        this.changed = undefined;
      return [path, "", "NULL"];
    }
    if (kind === "char" || kind === "varchar") {
      const text = is_text(value) ? literal_value(value) : await this.operand_value(value, frame);
      if (text === undefined)
        return this.assign_sql(variable, "NULL", frame);
      if (text.length > size)
        throw new Error(`The value is too long, ${label} has ${size} characters`);
      const ccsid = await this.sql_ccsid(variable, frame);
      const length = await this.write_characters(kind === "char" ? path : `${path}.DAT`, text, size, frame, 0, ccsid);
      if (kind === "char")
        await this.write_characters(path, " ".repeat(size - length), size, frame, length, ccsid);
      else
        await this.eval(`${path}.LEN = ${length}`, frame);
    } else {
      const variables = await this.sql(frame) ?? [];
      const source = find_sql_variable(value, variables);
      if (source && source.kind !== "other" && is_null(await this.sql_entry(source, frame)))
        return this.assign_sql(variable, "NULL", frame);
      await this.assign_c(path, resolve_sql_names(value, variables), frame);
    }
    await set_indicator(0);
    return this.sql_entry(variable, frame);
  }

  /** A variable that can't be read must not hide the others */
  private async read_value(expression: string, frame: Frame): Promise<string[]> {
    try {
      return (await this.read(expression, frame))[0] ?? [expression, ""];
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
    const { frame } = container;
    if (target.sql) {
      const { kind } = target.sql;
      const is_null_text = /^\s*null\s*$/i.test(value);
      return { value: shown_value(await this.assign_sql(target.sql, is_null_text ? "NULL" : kind === "number" ? value : quote(value), frame)) };
    }
    if (target.c_text)
      return { value: shown_value(await this.assign_c_text(target.expression, [/^".*"$/s.test(value) ? value.slice(1, -1) : value], target.c_text, frame)) };
    if (!is_c(this.context.language(frame.view)) && await this.text_storage(target.expression, frame).catch(() => undefined))
      return { value: (await this.assign_text(target.expression, unquote(value), frame)).map(shown_value)[0] ?? "" };
    const assign = async (text: string) => {
      const data = is_c(this.context.language(frame.view)) ? await this.assign_c(target.expression, text, frame)
        : (await this.eval(`${target.expression} = ${text}`, frame)).data;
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
