import { DapMessage, DapRequest, DebugSession, SessionEnvironment } from "./DebugSession";

/** Messages for the Debug Console that are kept until VS Code knows the session */
const MAX_MESSAGES = 100;

type Message = DapMessage & { event?: string, body?: { output?: string }, request_seq?: number, success?: boolean, message?: string };

/**
 * A debug session that can already run before VS Code knows it: it waits at a service entry point, and VS Code only
 * gets it when a job was caught. Without start(), it is an ordinary session, and all messages just pass through.
 * Doesn't use the vscode module.
 */
export class BackgroundSession {
  readonly session: DebugSession;
  /** VS Code gets the events at once. Before that, they are kept */
  private is_open = true;
  private kept: Message[] = [];
  private is_caught = false;
  private is_stopped = false;
  private last_output = "";
  private send: ((message: DapMessage) => void) | undefined;
  private views_loaded: ((references: number[]) => void) | undefined;
  private references: number[] | undefined;
  private readonly answers = new Map<number, (answer: Message) => void>();
  private on_caught: () => void = () => undefined;
  private on_ended: (text: string) => void = () => undefined;

  constructor(create_environment: (views_loaded: (references: number[]) => void) => SessionEnvironment) {
    this.session = new DebugSession(create_environment(references => {
      if (this.views_loaded)
        this.views_loaded(references);
      else
        this.references = references;
    }), message => this.receive(message as Message));
  }

  /**
   * Wait in the background until a job calls the program. Resolves when IBM i is ready to catch one.
   * Caught: a job waits, and it meets the condition. Ended: nothing will be caught any more, with the reason.
   */
  async start(configuration: Record<string, unknown>, caught: () => void, ended: (text: string) => void): Promise<void> {
    this.is_open = false;
    this.on_caught = caught;
    this.on_ended = ended;
    await this.ask("initialize", {});
    await this.ask("attach", configuration);
  }

  /** From now on, the session belongs to VS Code */
  listen(send: (message: DapMessage) => void, views_loaded: (references: number[]) => void): void {
    this.send = send;
    this.views_loaded = views_loaded;
    if (this.references)
      views_loaded(this.references);
    this.references = undefined;
  }

  handle(message: DapMessage): Promise<void> {
    const { command, seq } = message as DapRequest;
    if (this.is_open || command !== "attach")
      return this.session.handle(message);
    // It has attached long ago. VS Code now gets everything that has happened since then
    this.send?.({ seq: 0, type: "response", request_seq: seq, command, success: true } as DapMessage);
    this.is_open = true;
    this.kept.splice(0).forEach(kept => this.send?.(kept));
    return Promise.resolve();
  }

  /** Don't wait any more. A job that was caught runs on */
  async stop(): Promise<void> {
    this.is_stopped = true;
    await this.session.handle({ seq: 0, type: "request", command: "disconnect", arguments: { terminateDebuggee: false } } as DapRequest);
    this.dispose();
  }

  dispose(): void {
    this.is_stopped = true;
    this.session.dispose();
  }

  /** The numbers of these requests are negative, so they are never those of VS Code */
  private async ask(command: string, args: Record<string, unknown>): Promise<void> {
    const seq = -1 - this.answers.size;
    const answer = new Promise<Message>(resolve => this.answers.set(seq, resolve));
    void this.session.handle({ seq, type: "request", command, arguments: args } as DapRequest);
    const { success, message } = await answer;
    if (!success)
      throw new Error(message);
  }

  private receive(message: Message): void {
    if (message.type === "response") {
      const answer = this.answers.get(message.request_seq ?? 0);
      if (answer) {
        // The caller gets the reason, so the end of the session is no news
        this.is_stopped ||= !message.success;
        answer(message);
      }
      else if (message.request_seq !== 0)
        this.send?.(message);
      return;
    }
    if (this.is_open) {
      this.send?.(message);
      return;
    }
    this.kept.push(message);
    if (message.event === "output")
      this.last_output = message.body?.output?.trim() || this.last_output;
    if (this.kept.length > MAX_MESSAGES)
      this.kept.splice(this.kept.findIndex(({ event }) => event === "output"), 1);
    if (this.is_stopped || this.is_caught)
      return;
    if (message.event === "initialized") {
      this.is_caught = true;
      this.on_caught();
    } else if (message.event === "terminated") {
      this.is_stopped = true;
      this.on_ended(this.last_output);
    }
  }
}
