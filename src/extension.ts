import * as vscode from "vscode";
import { answer_message } from "./extension/answerMessage";
import { BackgroundSession } from "./extension/BackgroundSession";
import { DapMessage, DebugSession, JOB_WAITS } from "./extension/DebugSession";
import { EntryHosts } from "./extension/EntryHosts";
import { History } from "./extension/history";
import { browser_object, find_inquiry, get_created, get_current_user, IBMiEnvironment, list_active_jobs, list_called_programs, send_reply } from "./extension/IBMi";
import { create_profile, edit_profile } from "./extension/editProfile";
import { ensure_host } from "./extension/installHost";
import { move_breakpoints } from "./extension/moveBreakpoints";
import { pick_active_job, pick_called_program, pick_job, PickedJob } from "./extension/pickJob";
import { change_ccsid } from "./extension/changeCcsid";
import { switch_debug_view } from "./extension/pickView";
import { all_profiles, delete_profile, pick_profile, profile_configuration, ProfileView, restore_breakpoints, save_profile, session_profile } from "./extension/profiles";
import { ServiceEntries } from "./extension/serviceEntries";
import { is_waiting, other_programs, WAITS_FOR } from "./shared/jobs";
import { object_name, qualified_name } from "./shared/names";
import { entry_configuration, SERVICE_ENTRY, ServiceEntryPoint } from "./shared/serviceEntry";
import { ASK_FOR_JOB } from "./shared/profileSettings";
import { with_profile } from "./shared/profiles";
import { HOVER_NAMES, hover_range } from "./shared/variables";

const DEBUG_TYPE = "i-debugger";

class InlineAdapter implements vscode.DebugAdapter {
  private readonly emitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.emitter.event;
  readonly session: DebugSession;

  constructor(private readonly background: BackgroundSession, views_loaded: (references: number[]) => void, private readonly ended: () => void) {
    this.session = background.session;
    background.listen(message => this.emitter.fire(message), views_loaded);
  }

  handleMessage(message: vscode.DebugProtocolMessage): void {
    void this.background.handle(message as DapMessage);
  }

  dispose(): void {
    this.background.dispose();
    this.emitter.dispose();
    this.ended();
  }
}

/** Error text for an input box, or undefined if the value is valid */
function check(validate: (value: string) => unknown): (value: string) => string | undefined {
  return value => {
    try {
      validate(value);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("i-debugger", { log: true });

  /** Node: the program in the Object Browser, if the command was started there */
  const ask_program = async (node: unknown): Promise<string | undefined> => {
    const typed = browser_object(node)?.name ?? await vscode.window.showInputBox({
      title: "Program to debug",
      prompt: "LIBRARY/PROGRAM, compiled with DBGVIEW(*SOURCE)",
      value: context.workspaceState.get<string>("program"),
      ignoreFocusOut: true,
      validateInput: check(value => qualified_name(value, "The program")),
    });
    if (!typed)
      return undefined;
    const program = qualified_name(typed, "The program");
    await context.workspaceState.update("program", program);
    return program;
  };

  const debug_batch = async (node?: unknown): Promise<vscode.DebugConfiguration | undefined> => {
    const program = await ask_program(node);
    if (!program)
      return undefined;
    const key = `command:${program.toUpperCase()}`;
    const command = await vscode.window.showInputBox({
      title: "Command for the batch job",
      prompt: "Runs in a submitted job",
      value: context.workspaceState.get<string>(key) ?? `CALL PGM(${program.toUpperCase()})`,
      ignoreFocusOut: true,
    });
    if (!command)
      return undefined;
    await context.workspaceState.update(key, command);
    return { type: DEBUG_TYPE, request: "launch", name: `Debug ${program} in batch`, program, command };
  };

  const attach = async (node?: unknown): Promise<vscode.DebugConfiguration | undefined> => {
    // A job that waits is stopped at once: it does nothing anyway
    const configuration = ({ job, status = "", message = "" }: PickedJob, program: string) =>
      ({ type: DEBUG_TYPE, request: "attach", name: `Attach to ${job}`, job, program, ...is_waiting({ status }) && { [WAITS_FOR]: message } });
    if (browser_object(node)) {
      const program = await ask_program(node);
      const picked = program && await pick_active_job(list_active_jobs);
      return program && picked ? configuration(picked, program) : undefined;
    }

    // The program is in the call stack of the job, if it runs already
    const picked = await pick_active_job(list_active_jobs);
    if (!picked)
      return undefined;
    const { job, status = "", message } = picked;
    const called = await list_called_programs(job).catch((error: unknown) => {
      output.warn(`Call stack of ${job}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    });
    const programs = called.filter(({ is_service_program }) => !is_service_program);
    const chosen = programs.length === 0 ? "" : programs.length === 1 && is_waiting({ status }) ? programs[0].name : await pick_called_program(called, job, message);
    if (chosen === undefined)
      return undefined;
    const program = chosen || await ask_program(undefined);
    return program ? { ...configuration(picked, program), ...other_programs(called, program) } : undefined;
  };

  /** The first job that calls a program is debugged: a service entry point */
  const ask_entry = async (node?: unknown): Promise<Omit<ServiceEntryPoint, "id"> | undefined> => {
    const object = browser_object(node);
    const service_program = object?.is_service_program ? object.name : undefined;
    const program = service_program ?? await ask_program(node);
    if (!program)
      return undefined;
    const procedure = service_program && (await vscode.window.showInputBox({
      title: "Procedure",
      prompt: `The first job that calls this procedure of ${service_program} is debugged`,
      ignoreFocusOut: true,
      validateInput: value => value.trim() ? undefined : "Enter the name of the procedure",
    }))?.trim();
    if (service_program && !procedure)
      return undefined;
    const user = await vscode.window.showInputBox({
      title: "User profile",
      prompt: "The first job of this user that calls the program is debugged",
      value: await get_current_user().catch(() => ""),
      ignoreFocusOut: true,
      validateInput: check(value => object_name(value, "The user profile")),
    });
    return user ? { program, user: user.trim().toUpperCase(), ...service_program && { is_service_program: true, procedure } } : undefined;
  };

  const wait_for_call = async (node?: unknown): Promise<vscode.DebugConfiguration | undefined> => {
    const entry = await ask_entry(node);
    return entry && entry_configuration(DEBUG_TYPE, entry);
  };

  /** For a service program, there is no choice: it can only wait for a call */
  const new_profile = async (node?: unknown): Promise<void> => {
    const batch = { label: "Debug a program in batch", detail: "Submits a job that calls the program" };
    const active = { label: "Attach to a job", detail: "Debugs the program in an active job, for example a 5250 session. You choose the job at every start" };
    const call = { label: "Wait for a program call", detail: "Debugs the first job that calls the program, for example a web service" };
    const picked = browser_object(node)?.is_service_program ? call
      : await vscode.window.showQuickPick([batch, active, call], { title: "Create Debug Profile", placeHolder: "How does the session start?", ignoreFocusOut: true });
    if (!picked)
      return;
    const entry = picked === call ? await ask_entry(node) : undefined;
    const program = entry?.program ?? (picked === call ? undefined : await ask_program(node));
    if (program)
      await create_profile(context, entry ? entry_configuration(DEBUG_TYPE, entry)
        : picked === active ? { request: "attach", program, job: ASK_FOR_JOB } : { request: "launch", program }, program, renamed);
  };

  const start_profile = async (selected?: string): Promise<vscode.DebugConfiguration | undefined> => {
    const name = selected ?? await pick_profile("Start Debug Profile");
    const profile = name === undefined ? undefined : all_profiles().get(name);
    return name !== undefined && profile ? profile_configuration(DEBUG_TYPE, name, profile) : undefined;
  };

  // For "Save Debug Profile", also after the session has ended
  let last_configuration: vscode.DebugConfiguration | undefined;
  let last_session: DebugSession | undefined;
  /** By the ID of VS Code */
  const sessions = new Map<string, DebugSession>();
  /** See source_reference */
  const session_numbers = new Map<string, number>();
  const history = new History(context);

  /** Also of the service entry points that wait */
  let next_number = 0;
  const numbers = new WeakMap<BackgroundSession, number>();
  const entry_hosts = new EntryHosts(() => new IBMiEnvironment(output, () => undefined, -1).open_host(), text => output.debug(`(service entry points) ${text}`));
  const create_session = (number = next_number++) => {
    const session = new BackgroundSession(views_loaded => new IBMiEnvironment(output, views_loaded, number, entry_hosts));
    numbers.set(session, number);
    return session;
  };
  const service_entries = new ServiceEntries(context, { type: DEBUG_TYPE, create_session, ensure_host: () => ensure_host(context, output), created: get_created, profiles: all_profiles });
  const renamed = (name: string, new_name: string) => service_entries.profile_renamed(name, new_name);
  const entry_view = vscode.window.createTreeView("i-debugger.serviceEntries", { treeDataProvider: service_entries, manageCheckboxStateManually: true });

  const start_session = (session: vscode.DebugSession, background: BackgroundSession) => {
    session_numbers.set(session.id, numbers.get(background)!);
    const adapter = new InlineAdapter(background, references => move_breakpoints(session.id, references, new Set(sessions.keys())), () => service_entries.ended(background));
    last_configuration = session.configuration;
    last_session = adapter.session;
    sessions.set(session.id, adapter.session);
    void history.add(session.name, session_profile(session.configuration, undefined), false);
    return new vscode.DebugAdapterInlineImplementation(adapter);
  };

  const messages = { find: find_inquiry, send: send_reply, answered: (job: string) => sessions.forEach(session => session.message_answered(job)) };
  const offer_answer = (job: string, text: string) => {
    const answer = "Answer Message";
    void vscode.window.showInformationMessage(text, answer).then(picked => picked === answer ? answer_message(DEBUG_TYPE, messages, job) : undefined);
  };
  const start = async (configuration: vscode.DebugConfiguration | undefined) => {
    if (!configuration || !await vscode.debug.startDebugging(undefined, configuration))
      return;
    const message = configuration[WAITS_FOR];
    if (typeof message !== "string")
      return;
    offer_answer(String(configuration.job), `Job ${configuration.job} waits for an answer${message ? `: ${message}` : ""}. The debugger shows where. Set breakpoints, answer the message and choose Continue.`);
  };

  // The view passes the name of the selected profile. The command palette passes nothing.
  const selected_name = (element: unknown) => typeof element === "string" ? element : undefined;
  const profile_view = new ProfileView();

  context.subscriptions.push(
    output,
    profile_view,
    history,
    service_entries,
    entry_hosts,
    entry_view,
    entry_view.onDidChangeCheckboxState(({ items }) => service_entries.change(items)),
    vscode.workspace.onDidChangeConfiguration(event => event.affectsConfiguration("i-debugger.profiles") ? service_entries.profiles_changed() : undefined),
    vscode.window.registerTreeDataProvider("i-debugger.history", history),
    vscode.debug.onDidReceiveDebugSessionCustomEvent(({ session, event, body }) => {
      // Attached to a job that waits: that was already told, see start
      const is_told = typeof session.configuration[WAITS_FOR] === "string" && !sessions.get(session.id)?.has_stopped;
      if (session.type === DEBUG_TYPE && event === JOB_WAITS && !is_told)
        offer_answer(body.job, `Job ${body.job} waits for the answer to a message, and the program doesn't run until then.`);
    }),
    vscode.debug.onDidTerminateDebugSession(async session => {
      const ended = sessions.get(session.id);
      if (!ended)
        return;
      sessions.delete(session.id);
      // Again: now with the breakpoints and watches of the end
      await history.add(session.name, session_profile(session.configuration, ended), ended.has_stopped);
    }),
    vscode.window.registerTreeDataProvider("i-debugger.profiles", profile_view),
    vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, {
      createDebugAdapterDescriptor: session => {
        const { [SERVICE_ENTRY]: entry } = session.configuration;
        // A session that is restarted has the same ID, so its sources stay the same
        const create = () => create_session(session_numbers.get(session.id));
        return typeof entry === "string" ? service_entries.take(entry, create).then(background => start_session(session, background)) : start_session(session, create());
      },
    }),
    vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, {
      // F5 without launch.json: VS Code passes an empty configuration
      // Here, because the settings of the profile can have variables, too. A wrong name is reported later
      resolveDebugConfiguration: (_folder, configuration) => {
        if (!configuration.type)
          return debug_batch();
        const profile = typeof configuration.profile === "string" ? all_profiles().get(configuration.profile) : undefined;
        return profile ? with_profile(configuration, profile) : configuration;
      },
      // After the questions of the configuration, for example for the job
      resolveDebugConfigurationWithSubstitutedVariables: async (_folder, configuration) => {
        // A caught job waits, so there must be no question
        if (!service_entries.has_caught(configuration[SERVICE_ENTRY]) && !await ensure_host(context, output))
          return undefined;
        if (typeof configuration.profile === "string" && !restore_breakpoints(configuration.profile))
          return undefined;
        return history.set_breakpoints(configuration);
      },
    }),
    // The profiles are in the list of the view Run and Debug
    vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, {
      provideDebugConfigurations: () => [...all_profiles()].map(([name, profile]) => profile_configuration(DEBUG_TYPE, name, profile)),
    }, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
    ...HOVER_NAMES.map(({ languages, extensions, name }) => vscode.languages.registerEvaluatableExpressionProvider(
      [...languages.map(language => ({ language })), { pattern: `**/*.{${[...extensions, ...extensions.map(text => text.toUpperCase())].join(",")}}` }], {
        provideEvaluatableExpression: (document, { line, character }) => {
          const [start, end] = hover_range(document.lineAt(line).text, character, name) ?? [];
          return start === undefined || end === undefined ? undefined : new vscode.EvaluatableExpression(new vscode.Range(line, start, line, end));
        },
      })),
    vscode.commands.registerCommand("i-debugger.debugBatch", async (node: unknown) => start(await debug_batch(node))),
    vscode.commands.registerCommand("i-debugger.attach", async (node: unknown) => start(await attach(node))),
    vscode.commands.registerCommand("i-debugger.waitForCall", async (node: unknown) => start(await wait_for_call(node))),
    vscode.commands.registerCommand("i-debugger.addServiceEntry", async (node: unknown) => service_entries.add(await ask_entry(node))),
    vscode.commands.registerCommand("i-debugger.editServiceEntry", (element: unknown) => service_entries.edit(element)),
    vscode.commands.registerCommand("i-debugger.deleteServiceEntry", (element: unknown) => service_entries.delete(element)),
    vscode.commands.registerCommand("i-debugger.startProfile", async (element: unknown) => start(await start_profile(selected_name(element)))),
    vscode.commands.registerCommand("i-debugger.saveProfile", () => save_profile(context, last_configuration, last_session)),
    vscode.commands.registerCommand("i-debugger.createProfile", (node: unknown) => new_profile(node)),
    vscode.commands.registerCommand("i-debugger.editProfile", (element: unknown) => edit_profile(context, renamed, selected_name(element))),
    vscode.commands.registerCommand("i-debugger.deleteProfile", (element: unknown) => delete_profile(selected_name(element))),
    vscode.commands.registerCommand("i-debugger.startHistory", async (element: unknown) => start(await history.start(DEBUG_TYPE, element))),
    vscode.commands.registerCommand("i-debugger.saveHistory", (element: unknown) => history.save_profile(element)),
    vscode.commands.registerCommand("i-debugger.deleteHistory", (element: unknown) => history.delete(element)),
    vscode.commands.registerCommand("i-debugger.clearHistory", () => history.clear()),
    vscode.commands.registerCommand("i-debugger.installHost", () => ensure_host(context, output, true)),
    vscode.commands.registerCommand("i-debugger.switchView", () => switch_debug_view(DEBUG_TYPE)),
    vscode.commands.registerCommand("i-debugger.changeCcsid", () => change_ccsid(DEBUG_TYPE)),
    vscode.commands.registerCommand("i-debugger.answerMessage", () => answer_message(DEBUG_TYPE, messages)),
    // For launch.json: "job": "${command:pickJob}"
    vscode.commands.registerCommand("i-debugger.pickJob", () => pick_job(list_active_jobs)),
  );
}
