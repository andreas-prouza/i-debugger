import { StringDecoder } from "node:string_decoder";
import { encode_command, parse_line } from "../shared/protocol";

/** Streams of the host program: an SSH channel, or a local process in the tests */
export interface HostChannel {
  write(data: string): void;
  on_data(callback: (chunk: Buffer) => void): void;
  on_error_data(callback: (chunk: Buffer) => void): void;
  on_close(callback: () => void): void;
  close(): void;
}

export class HostError extends Error {
  constructor(readonly message_id: string, text: string) {
    super(message_id ? `${message_id}: ${text}` : text);
  }
}

export interface HostAnswer {
  fields: string[];
  data: string[][];
}

interface Pending {
  command: string;
  data: string[][];
  resolve: (answer: HostAnswer) => void;
  reject: (error: Error) => void;
  timeout: number;
  timer?: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT = 60_000;
const QUIT_TIMEOUT = 5_000;
/** The job has stopped, maybe in the middle of a command. The answer of that one only comes when the job goes on. */
const STOP_EVENTS = ["STOP", "SEP"];
const RUN_COMMANDS = ["GO", "STEP", "SKIP"];

export class HostClient {
  private readonly pending = new Map<number, Pending>();
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private next_id = 1;
  private is_closed = false;
  private last_output = "";
  readonly closed: Promise<void>;

  constructor(
    private readonly channel: HostChannel,
    private readonly on_event: (name: string, fields: string[]) => void,
    private readonly log: (text: string) => void,
  ) {
    channel.on_data(chunk => this.receive(this.decoder.write(chunk)));
    channel.on_error_data(chunk => this.other_output(chunk.toString("utf8")));
    this.closed = new Promise(resolve => channel.on_close(() => {
      this.is_closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(this.closed_error());
      }
      this.pending.clear();
      resolve();
    }));
  }

  request(command: string, args: (string | number)[] = [], timeout = DEFAULT_TIMEOUT): Promise<HostAnswer> {
    if (this.is_closed)
      return Promise.reject(this.closed_error());

    const id = this.next_id++;
    const line = encode_command(id, command, args);
    this.log(`> ${line.trimEnd()}`);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { command, data: [], resolve, reject, timeout });
      this.start_timer(id);
      this.channel.write(line);
    });
  }

  private start_timer(id: number): void {
    const pending = this.pending.get(id)!;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      this.pending.delete(id);
      pending.reject(new Error(`The host program did not answer to ${pending.command}`));
    }, pending.timeout);
  }

  /** The user can look at a stopped program for any time. Requests that are sent at the stop are answered at once. */
  private hold_timers(): void {
    for (const pending of this.pending.values())
      clearTimeout(pending.timer);
  }

  private restart_timers(): void {
    for (const id of this.pending.keys())
      this.start_timer(id);
  }

  close(): void {
    this.channel.close();
  }

  /** Let it end by itself, so that IBM i forgets the debug session. Closes the channel if that takes too long */
  async quit(end_job: boolean): Promise<void> {
    const limit = new Promise<void>(resolve => setTimeout(resolve, QUIT_TIMEOUT).unref());
    await Promise.race([this.request("QUIT", [end_job ? "1" : "0"]).then(() => this.closed).catch(() => undefined), limit]);
    this.close();
  }

  private closed_error(): Error {
    return new Error(`The host program has ended.${this.last_output ? ` Last output: ${this.last_output}` : ""}`);
  }

  private other_output(text: string): void {
    const trimmed = text.trim();
    if (trimmed) {
      this.last_output = trimmed;
      this.log(`! ${trimmed}`);
    }
  }

  private receive(text: string): void {
    this.buffer += text;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";

    for (const raw of lines) {
      const line = parse_line(raw);
      if (!line) {
        this.other_output(raw);
        continue;
      }
      if (line.kind === "event") {
        this.log(`< ${raw}`);
        if (STOP_EVENTS.includes(line.name))
          this.hold_timers();
        else if (line.name === "ENDED")
          this.restart_timers();
        // Later than the promises of answers in the same chunk: VS Code must get the response to
        // "next" before the "stopped" event, otherwise it shows the program as running.
        setImmediate(() => this.on_event(line.name, line.fields));
        continue;
      }
      const pending = this.pending.get(line.id);
      if (line.kind === "data") {
        pending?.data.push(line.fields);
        continue;
      }
      this.log(`< ${raw}`);
      if (!pending)
        continue;
      clearTimeout(pending.timer);
      this.pending.delete(line.id);
      if (line.ok && RUN_COMMANDS.includes(pending.command))
        this.restart_timers();
      if (line.ok)
        pending.resolve({ fields: line.fields, data: pending.data });
      else
        pending.reject(new HostError(line.fields[0] ?? "", line.fields[1] || "The host program reported an error"));
    }
  }
}
