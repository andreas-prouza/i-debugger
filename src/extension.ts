import * as vscode from "vscode";
import { DapMessage, DebugSession } from "./extension/DebugSession";
import { History } from "./extension/history";
import { browser_object, get_current_user, IBMiEnvironment, list_active_jobs, list_called_programs } from "./extension/IBMi";
import { edit_profile } from "./extension/editProfile";
import { ensure_host } from "./extension/installHost";
import { move_breakpoints } from "./extension/moveBreakpoints";
import { pick_active_job, pick_called_program, pick_job } from "./extension/pickJob";
import { change_ccsid } from "./extension/changeCcsid";
import { switch_debug_view } from "./extension/pickView";
import { all_profiles, delete_profile, pick_profile, profile_configuration, ProfileView, restore_breakpoints, save_profile, session_profile } from "./extension/profiles";
import { is_waiting } from "./shared/jobs";
import { object_name, qualified_name } from "./shared/names";
import { HOVER_NAMES, hover_range } from "./shared/variables";

const DEBUG_TYPE = "i-debugger";

class InlineAdapter implements vscode.DebugAdapter {
  private readonly emitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.emitter.event;
  readonly session: DebugSession;

  constructor(output: vscode.LogOutputChannel, views_loaded: (references: number[]) => void, session_number: number) {
    this.session = new DebugSession(new IBMiEnvironment(output, views_loaded, session_number), message => this.emitter.fire(message));
  }

  handleMessage(message: vscode.DebugProtocolMessage): void {
    void this.session.handle(message as DapMessage);
  }

  dispose(): void {
    this.session.dispose();
    this.emitter.dispose();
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
    const program = browser_object(node)?.name ?? await vscode.window.showInputBox({
      title: "Program to debug",
      prompt: "LIBRARY/PROGRAM, compiled with DBGVIEW(*SOURCE)",
      value: context.workspaceState.get<string>("program"),
      ignoreFocusOut: true,
      validateInput: check(value => qualified_name(value, "The program")),
    });
    if (program)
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
    const configuration = (job: string, program: string) => ({ type: DEBUG_TYPE, request: "attach", name: `Attach to ${job}`, job, program });
    if (browser_object(node)) {
      const program = await ask_program(node);
      const job = program && await pick_job(list_active_jobs);
      return program && job ? configuration(job, program) : undefined;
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
    const programs = called.filter(({ is_service_program }) => !is_service_program).map(({ name }) => name);
    const waits = is_waiting({ status });
    const program = programs.length === 0 ? "" : programs.length === 1 && waits ? programs[0] : await pick_called_program(called, job, message);
    if (program === undefined)
      return undefined;
    if (!program) {
      const other = await ask_program(undefined);
      return other ? configuration(job, other) : undefined;
    }
    const others = programs.filter(name => name !== program);
    const service_programs = called.filter(({ is_service_program }) => is_service_program).map(({ name }) => name);
    if (waits)
      void vscode.window.showInformationMessage(`Job ${job} waits for an answer${message ? `: ${message}` : ""}. The debugger shows where. Set breakpoints, choose Continue and answer the message on IBM i.`);
    return {
      ...configuration(job, program),
      ...others.length > 0 && { additionalPrograms: others },
      ...service_programs.length > 0 && { servicePrograms: service_programs },
      // It waits anyway
      ...waits && { stopOnAttach: true },
    };
  };

  /** The first job that calls a program is debugged: a service entry point */
  const wait_for_call = async (node?: unknown): Promise<vscode.DebugConfiguration | undefined> => {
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
    return user ? {
      type: DEBUG_TYPE, request: "attach", name: `Wait for a call of ${procedure ? `${procedure} in ` : ""}${program}`,
      ...!service_program && { program },
      serviceEntryPoint: { user: user.trim().toUpperCase(), ...service_program && { serviceProgram: service_program, procedure } },
    } : undefined;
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

  const start = async (configuration: vscode.DebugConfiguration | undefined) => {
    if (configuration)
      await vscode.debug.startDebugging(undefined, configuration);
  };

  // The view passes the name of the selected profile. The command palette passes nothing.
  const selected_name = (element: unknown) => typeof element === "string" ? element : undefined;
  const profile_view = new ProfileView();

  context.subscriptions.push(
    output,
    profile_view,
    history,
    vscode.window.registerTreeDataProvider("i-debugger.history", history),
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
        // A session that is restarted has the same ID, so its sources stay the same
        const number = session_numbers.get(session.id) ?? session_numbers.size;
        session_numbers.set(session.id, number);
        const adapter = new InlineAdapter(output, references => move_breakpoints(session.id, references, new Set(sessions.keys())), number);
        last_configuration = session.configuration;
        last_session = adapter.session;
        sessions.set(session.id, adapter.session);
        void history.add(session.name, session_profile(session.configuration, undefined), false);
        return new vscode.DebugAdapterInlineImplementation(adapter);
      },
    }),
    vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, {
      // F5 without launch.json: VS Code passes an empty configuration
      resolveDebugConfiguration: (_folder, configuration) => configuration.type ? configuration : debug_batch(),
      // After the questions of the configuration, for example for the job
      resolveDebugConfigurationWithSubstitutedVariables: async (_folder, configuration) => {
        if (!await ensure_host(context, output))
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
    vscode.commands.registerCommand("i-debugger.startProfile", async (element: unknown) => start(await start_profile(selected_name(element)))),
    vscode.commands.registerCommand("i-debugger.saveProfile", () => save_profile(context, last_configuration, last_session)),
    vscode.commands.registerCommand("i-debugger.editProfile", (element: unknown) => edit_profile(context, selected_name(element))),
    vscode.commands.registerCommand("i-debugger.deleteProfile", (element: unknown) => delete_profile(selected_name(element))),
    vscode.commands.registerCommand("i-debugger.startHistory", async (element: unknown) => start(await history.start(DEBUG_TYPE, element))),
    vscode.commands.registerCommand("i-debugger.saveHistory", (element: unknown) => history.save_profile(element)),
    vscode.commands.registerCommand("i-debugger.deleteHistory", (element: unknown) => history.delete(element)),
    vscode.commands.registerCommand("i-debugger.clearHistory", () => history.clear()),
    vscode.commands.registerCommand("i-debugger.installHost", () => ensure_host(context, output, true)),
    vscode.commands.registerCommand("i-debugger.switchView", () => switch_debug_view(DEBUG_TYPE)),
    vscode.commands.registerCommand("i-debugger.changeCcsid", () => change_ccsid(DEBUG_TYPE)),
    // For launch.json: "job": "${command:pickJob}"
    vscode.commands.registerCommand("i-debugger.pickJob", () => pick_job(list_active_jobs)),
  );
}
