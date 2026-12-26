import * as vscode from "vscode";
import { DapMessage, DebugSession } from "./extension/DebugSession";
import { get_current_user, IBMiEnvironment, list_active_jobs } from "./extension/IBMi";
import { ensure_host } from "./extension/installHost";
import { pick_job } from "./extension/pickJob";
import { switch_debug_view } from "./extension/pickView";
import { all_profiles, delete_profile, pick_profile, profile_configuration, ProfileView, restore_breakpoints, save_profile } from "./extension/profiles";
import { object_name, qualified_name } from "./shared/names";

const DEBUG_TYPE = "i-debugger";

class InlineAdapter implements vscode.DebugAdapter {
  private readonly emitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.emitter.event;
  readonly session: DebugSession;

  constructor(output: vscode.LogOutputChannel) {
    this.session = new DebugSession(new IBMiEnvironment(output), message => this.emitter.fire(message));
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

  const ask_program = async (): Promise<string | undefined> => {
    const program = await vscode.window.showInputBox({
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

  const debug_batch = async (): Promise<vscode.DebugConfiguration | undefined> => {
    const program = await ask_program();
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

  const attach = async (): Promise<vscode.DebugConfiguration | undefined> => {
    const program = await ask_program();
    if (!program)
      return undefined;
    const job = await pick_job(list_active_jobs);
    return job ? { type: DEBUG_TYPE, request: "attach", name: `Attach to ${job}`, job, program } : undefined;
  };

  /** The first job that calls a program is debugged: a service entry point */
  const wait_for_call = async (): Promise<vscode.DebugConfiguration | undefined> => {
    const program = await ask_program();
    if (!program)
      return undefined;
    const user = await vscode.window.showInputBox({
      title: "User profile",
      prompt: "The first job of this user that calls the program is debugged",
      value: await get_current_user().catch(() => ""),
      ignoreFocusOut: true,
      validateInput: check(value => object_name(value, "The user profile")),
    });
    return user ? {
      type: DEBUG_TYPE, request: "attach", name: `Wait for a call of ${program}`, program,
      serviceEntryPoint: { user: user.trim().toUpperCase() },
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
    vscode.window.registerTreeDataProvider("i-debugger.profiles", profile_view),
    vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, {
      createDebugAdapterDescriptor: session => {
        const adapter = new InlineAdapter(output);
        last_configuration = session.configuration;
        last_session = adapter.session;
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
        return configuration;
      },
    }),
    // The profiles are in the list of the view Run and Debug
    vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, {
      provideDebugConfigurations: () => [...all_profiles()].map(([name, profile]) => profile_configuration(DEBUG_TYPE, name, profile)),
    }, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
    vscode.commands.registerCommand("i-debugger.debugBatch", async () => start(await debug_batch())),
    vscode.commands.registerCommand("i-debugger.attach", async () => start(await attach())),
    vscode.commands.registerCommand("i-debugger.waitForCall", async () => start(await wait_for_call())),
    vscode.commands.registerCommand("i-debugger.startProfile", async (element: unknown) => start(await start_profile(selected_name(element)))),
    vscode.commands.registerCommand("i-debugger.saveProfile", () => save_profile(context, last_configuration, last_session?.watched_expressions ?? [])),
    vscode.commands.registerCommand("i-debugger.deleteProfile", (element: unknown) => delete_profile(selected_name(element))),
    vscode.commands.registerCommand("i-debugger.installHost", () => ensure_host(context, output, true)),
    vscode.commands.registerCommand("i-debugger.switchView", () => switch_debug_view(DEBUG_TYPE)),
    // For launch.json: "job": "${command:pickJob}"
    vscode.commands.registerCommand("i-debugger.pickJob", () => pick_job(list_active_jobs)),
  );
}
