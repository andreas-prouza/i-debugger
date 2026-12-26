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
  data: string[][];
  resolve: (answer: HostAnswer) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT = 60_000;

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
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The host program did not answer to ${command}`));
      }, timeout);
      this.pending.set(id, { data: [], resolve, reject, timer });
      this.channel.write(line);
    });
  }

  close(): void {
    this.channel.close();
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
      if (line.ok)
        pending.resolve({ fields: line.fields, data: pending.data });
      else
        pending.reject(new HostError(line.fields[0] ?? "", line.fields[1] || "The host program reported an error"));
    }
  }
}
