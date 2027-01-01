import { HostChannel, HostClient, HostError } from "./HostClient";

/** Each one needs a channel of the SSH connection. IBM i allows 10 (seen on 7.5), also for Code for IBM i and the debug sessions */
const MAX_HOSTS = 5;
const START_TIMEOUT = 20_000;
/** Since this version, a host program can wait for calls of several programs */
const SHARED_SINCE = [0, 5, 4];

/** The call that is waited for */
export interface EntryCall {
  /** *PGM or *SRVPGM */
  type: string;
  program: string;
  /** Empty: the main procedure */
  procedure: string;
  user: string;
}

export interface EntryListener {
  /** This job has called the program and waits until go() */
  caught(job: string): void;
  message(fields: string[]): void;
  /** The host program has ended by itself */
  ended(): void;
}

/** The names of most languages are in upper case, but not those of C */
export async function find_entry(host: HostClient, procedure: string) {
  try {
    return await host.request("ENTRY", [procedure]);
  } catch (error) {
    if (!(error instanceof HostError) || procedure === procedure.toUpperCase())
      throw error;
    return host.request("ENTRY", [procedure.toUpperCase()]);
  }
}

function can_share(version = ""): boolean {
  const parts = version.split(".").map(Number);
  const other = SHARED_SINCE.findIndex((part, index) => part !== (parts[index] || 0));
  return other < 0 || (parts[other] || 0) > SHARED_SINCE[other];
}

/** A host program that waits for the calls of several programs */
class EntryHost {
  /** By type and name of the program: IBM i only tells these for a call, so there can't be two entries of a program */
  readonly points = new Map<string, EntryPoint>();
  /** An old host program can only wait for one */
  is_old = false;
  private client: HostClient | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  /** A caught job is in the host program at the moment, and maybe the answers of other commands are missing until it goes on */
  private held: Promise<void> | undefined;
  private release: () => void = () => undefined;
  /** The entry that the current commands are for */
  private current: EntryPoint | undefined;
  readonly ready: Promise<void>;

  constructor(open: () => Promise<HostChannel>, private readonly log: (text: string) => void, private readonly ended: () => void) {
    this.ready = this.start(open);
    this.ready.catch(() => this.end());
  }

  private async start(open: () => Promise<HostChannel>): Promise<void> {
    const client = this.client = new HostClient(await open(), (name, fields) => this.host_event(name, fields), this.log);
    void client.closed.then(() => this.end());
    const { fields: [version] } = await client.request("HELLO", [], START_TIMEOUT);
    this.is_old = !can_share(version);
  }

  private end(): void {
    this.ended();
    this.held = undefined;
    this.release();
    for (const point of this.points.values())
      point.host_ended();
    this.points.clear();
  }

  private host_event(name: string, [job = "", type, program]: string[]): void {
    if (name === "LOG")
      (this.current ? [this.current] : [...this.points.values()]).forEach(point => point.listener.message([job, type, program].filter(field => field !== undefined)));
    if (name !== "SEP")
      return;
    this.held = new Promise(resolve => { this.release = resolve; });
    const point = type ? this.points.get(`${type} ${program}`) : [...this.points.values()][0];
    if (!point?.set_caught(job))
      void this.go().catch(error => this.log(`GO: ${error}`));
  }

  /** The caught job goes on */
  async go(): Promise<void> {
    try {
      await this.client?.request("GO");
    } finally {
      this.held = undefined;
      this.release();
    }
  }

  request(command: string, args: string[]) {
    return this.client!.request(command, args);
  }

  /** The commands of one entry after those of another one, and not while a caught job waits */
  in_queue<T>(point: EntryPoint, action: (client: HostClient) => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      while (this.held)
        await this.held;
      this.current = point;
      try {
        return await action(this.client!);
      } finally {
        this.current = undefined;
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  async quit(): Promise<void> {
    await this.ready.catch(() => undefined);
    await this.client?.quit(false);
  }

  dispose(): void {
    this.client?.close();
  }
}

/** A service entry point: waits for the calls of a program */
export class EntryPoint {
  /** The name that IBM i knows, also of the main procedure */
  procedure: string;
  private host: EntryHost | undefined;
  private is_closed = false;
  private is_started = false;
  private closed_text = "The debug session has ended";
  /** The caught job waits in the host program */
  private is_held = false;
  private first_call: () => void = () => undefined;

  constructor(private readonly hosts: EntryHosts, private readonly call: EntryCall, readonly listener: EntryListener) {
    this.procedure = call.procedure;
  }

  private get key(): string {
    return `${this.call.type} ${this.call.program}`;
  }

  /** Resolves when IBM i is ready to catch a job */
  async start(): Promise<void> {
    for (;;) {
      this.check();
      const host = this.host = this.hosts.find(this.key);
      host.points.set(this.key, this);
      await host.ready;
      if (!host.is_old || [...host.points.values()][0] === this)
        break;
      host.points.delete(this.key);
    }
    const called = new Promise<void>(resolve => { this.first_call = resolve; });
    const started = this.host.in_queue(this, async client => {
      this.check();
      await client.request("SEPSTART", [this.call.type, this.call.program]);
      this.check();
      const [view, line, procedure] = (await find_entry(client, this.call.procedure)).fields;
      this.procedure = procedure;
      this.check();
      await client.request("SEP", [view, line, this.call.user]);
    });
    // A job can already be there before the answer, and then that one only comes when the job goes on
    await Promise.race([started, called]);
    this.check();
    this.is_started = true;
  }

  private check(): void {
    if (this.is_closed)
      throw new Error(this.closed_text);
  }

  /** False = nobody waits for it any more */
  set_caught(job: string): boolean {
    if (this.is_closed)
      return false;
    this.is_held = true;
    this.first_call();
    this.listener.caught(job);
    return true;
  }

  host_ended(): void {
    if (this.is_closed)
      return;
    this.is_closed = true;
    this.closed_text = "The host program has ended";
    // Otherwise, start() reports it
    if (this.is_started)
      this.listener.ended();
  }

  /** Another host program has the caught job now, or it isn't wanted: it goes on */
  async go(): Promise<void> {
    if (!this.is_held)
      return;
    this.is_held = false;
    await this.host?.go();
  }

  /** Catch one more job */
  async next(): Promise<void> {
    await this.host?.request("SEPNEXT", [this.call.type, this.call.program]);
  }

  /** Don't wait any more. A caught job goes on */
  async close(): Promise<void> {
    const host = this.host;
    if (this.is_closed)
      return;
    this.is_closed = true;
    if (!host || host.points.get(this.key) !== this)
      return;
    const gone = this.go().catch(() => undefined);
    if (host.points.size === 1) {
      // No other entry may choose it from now on
      this.hosts.remove(host);
      await host.quit();
      return;
    }
    await gone;
    // Until then, no other entry of this program can use this host program
    await host.ready.then(() => host.in_queue(this, client => client.request("SEPEND", [this.call.type, this.call.program]))).catch(() => undefined);
    host.points.delete(this.key);
    if (host.points.size === 0)
      await this.hosts.close(host);
  }
}

/** All service entry points share the same host programs. Doesn't use the vscode module */
export class EntryHosts {
  private readonly hosts = new Set<EntryHost>();

  constructor(private readonly open: () => Promise<HostChannel>, private readonly log: (text: string) => void) { }

  add(call: EntryCall, listener: EntryListener): EntryPoint {
    return new EntryPoint(this, call, listener);
  }

  /** A host program that has no entry of this program yet */
  find(key: string): EntryHost {
    const found = [...this.hosts].find(({ points, is_old }) => !points.has(key) && !is_old);
    if (found)
      return found;
    if (this.hosts.size >= MAX_HOSTS)
      throw new Error(`Only ${MAX_HOSTS} service entry points of the same program can wait at the same time, because each one needs its own channel of the SSH connection. Switch off another one first.`);
    const host: EntryHost = new EntryHost(this.open, this.log, () => this.hosts.delete(host));
    this.hosts.add(host);
    return host;
  }

  remove(host: EntryHost): void {
    this.hosts.delete(host);
  }

  async close(host: EntryHost): Promise<void> {
    if (this.hosts.delete(host))
      await host.quit();
  }

  dispose(): void {
    for (const host of this.hosts)
      host.dispose();
    this.hosts.clear();
  }
}
