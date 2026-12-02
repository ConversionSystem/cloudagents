// Each account's sandbox: one container that runs Core. This creates it at first use, wakes it when the app or an
// agent's work needs it, and stops it once nothing has used it for a while.
import { randomBytes } from "node:crypto";
import type { Config } from "./config.ts";
import type { Db, Sandbox } from "./db.ts";
import type { SandboxProvider } from "./provider.ts";

const CORE_PORT = 9840;
const READY_WAIT_MS = 90_000;
/** After a failed start, requests get the same answer for this long instead of each starting it again. */
const RETRY_AFTER_MS = 15_000;
/** Runs as root inside the sandbox; a second start is a no-op (core/install/sandbox-start.sh). The script takes its
 *  pid file as proof that Core's supervisor runs, but a container keeps /run across a stop, and after a restart that
 *  pid may belong to any process. So a pid file that does not name a running sandbox-start.sh is removed first. */
const START_CORE = [
  "pidfile=/run/cloudroom-supervisor.pid",
  'pid=$(cat "$pidfile" 2>/dev/null)',
  'if [ -n "$pid" ] && ! grep -qs sandbox-start.sh "/proc/$pid/cmdline"; then rm -f "$pidfile"; fi',
  "nohup /usr/local/lib/cloudroom/sandbox-start.sh >> /var/log/cloudroom-start.log 2>&1 &",
].join("; ");

export class SandboxError extends Error {}

export type CoreAddress = { host: string; port: number };

export class Sandboxes {
  readonly #db: Db;
  readonly #config: Config;
  readonly #provider: SandboxProvider;
  /** One wake or sleep at a time per sandbox; later callers share the one in flight. */
  readonly #waking = new Map<string, Promise<CoreAddress>>();
  readonly #sleeping = new Map<string, Promise<boolean>>();
  /** Open gateway connections per sandbox: streams and terminals keep a sandbox awake. */
  readonly #open = new Map<string, number>();
  readonly #failed = new Map<string, { at: number; message: string }>();
  #sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(db: Db, config: Config, provider: SandboxProvider) {
    this.#db = db;
    this.#config = config;
    this.#provider = provider;
  }

  /** The account's sandbox record, made at first use. Nothing runs until its first wake. */
  ensure(accountId: string): Sandbox {
    const existing = this.#db.sandboxOfAccount(accountId);
    if (existing) return existing;
    const id = randomBytes(10).toString("hex");
    this.#db.createSandbox(id, accountId, `room-${id}`, randomBytes(32).toString("hex"));
    // Another request may have made it first; the account's row is the one that counts.
    return this.#db.sandboxOfAccount(accountId)!;
  }

  /** The address the app uses for this sandbox's Core, stable for the account's lifetime. */
  publicUrl(sandbox: Sandbox): string {
    return `${this.#config.url}/c/${sandbox.id}`;
  }

  /** Core's settings inside the sandbox. sandbox-start.sh parses these lines; it never sources the file. */
  #coreEnv(sandbox: Sandbox): string {
    const settings: Record<string, string> = {
      CLOUDROOM_TOKEN: sandbox.coreToken,
      CLOUDROOM_STORE: sandbox.id,
      // Docker publishes this port on the host's loopback only; nothing else can reach it.
      CLOUDROOM_LISTEN: `0.0.0.0:${CORE_PORT}`,
      CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP: "1",
      CLOUDROOM_STATE_DIR: "/var/lib/cloudroom/history",
      CLOUDROOM_ACCOUNT_HOME: "/home/cloudroom-agent",
      CLOUDROOM_REPOSITORY: "/code",
      ...(this.#config.history === "platform" ? { CLOUDROOM_API_URL: this.#config.coreApiUrl } : { CLOUDROOM_LOCAL_HISTORY: "1" }),
    };
    return Object.entries(settings).map(([key, value]) => `${key}=${value}\n`).join("");
  }

  /** Starts the sandbox if it isn't running and waits until its Core answers. */
  wake(sandbox: Sandbox): Promise<CoreAddress> {
    const running = this.#waking.get(sandbox.id);
    if (running) return running;
    const wake = (async () => {
      // A sleep in flight finishes first, so a wake never races the stop it would undo.
      await this.#sleeping.get(sandbox.id)?.catch(() => {});
      try {
        await this.#provider.create(sandbox.name, this.#config.sandboxImage);
        const port = await this.#provider.start(sandbox.name);
        await this.#provider.writeFiles(sandbox.name, [{ path: "/etc/cloudroom/core.env", content: Buffer.from(this.#coreEnv(sandbox)) }]);
        await this.#provider.exec(sandbox.name, START_CORE, { sudo: true, detached: true });
        const address = { host: this.#config.sandboxHost, port };
        await this.#ready(sandbox, address);
        this.#db.setSandboxState(sandbox.id, "running", port);
        this.#db.touchSandbox(sandbox.id, Date.now());
        this.#failed.delete(sandbox.id);
        return address;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#failed.set(sandbox.id, { at: Date.now(), message });
        this.#db.setSandboxState(sandbox.id, "failed", null, message.slice(0, 500));
        throw error instanceof SandboxError ? error : new SandboxError(message);
      }
    })().finally(() => this.#waking.delete(sandbox.id));
    this.#waking.set(sandbox.id, wake);
    return wake;
  }

  async #ready(sandbox: Sandbox, address: CoreAddress): Promise<void> {
    const deadline = Date.now() + READY_WAIT_MS;
    let last = "no answer";
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://${address.host}:${address.port}/v1/ready`, {
          headers: { authorization: `Bearer ${sandbox.coreToken}` },
          signal: AbortSignal.timeout(5_000),
        });
        await response.body?.cancel();
        if (response.ok) return;
        last = `HTTP ${response.status}`;
        // A token Core refuses will never start working by waiting.
        if (response.status === 401) break;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new SandboxError(`The sandbox started, but its Core did not become ready (${last}). Its log is /var/log/cloudroom/core.log inside the sandbox.`);
  }

  /** Where the sandbox's Core is, waking it first when asked. Null: asleep, and the caller didn't ask to wake it. */
  async address(sandbox: Sandbox, wake: boolean): Promise<CoreAddress | null> {
    const fresh = this.#db.sandboxById(sandbox.id);
    if (fresh?.state === "running" && fresh.port !== null && !this.#sleeping.has(sandbox.id)) return { host: this.#config.sandboxHost, port: fresh.port };
    if (!wake) return null;
    const failed = this.#failed.get(sandbox.id);
    if (failed && Date.now() - failed.at < RETRY_AFTER_MS && !this.#waking.has(sandbox.id)) throw new SandboxError(failed.message);
    return this.wake(sandbox);
  }

  /** The gateway found the saved address dead (the VPS rebooted, say): the next request wakes it again. */
  lost(sandbox: Sandbox): void {
    if (this.#db.sandboxById(sandbox.id)?.state === "running") this.#db.setSandboxState(sandbox.id, "asleep", null);
  }

  /** Marks use. The returned function ends it; a sandbox with open connections never sleeps. */
  use(sandbox: Sandbox): () => void {
    this.#db.touchSandbox(sandbox.id, Date.now());
    this.#open.set(sandbox.id, (this.#open.get(sandbox.id) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.#open.get(sandbox.id) ?? 1) - 1;
      if (left > 0) this.#open.set(sandbox.id, left);
      else this.#open.delete(sandbox.id);
      this.#db.touchSandbox(sandbox.id, Date.now());
    };
  }

  /** Stops the sandbox if Core says nothing is running. True when it now sleeps. */
  sleep(sandbox: Sandbox): Promise<boolean> {
    const running = this.#sleeping.get(sandbox.id);
    if (running) return running;
    const sleep = (async () => {
      await this.#waking.get(sandbox.id)?.catch(() => {});
      const current = this.#db.sandboxById(sandbox.id);
      if (!current || current.state !== "running" || current.port === null) return current?.state === "asleep";
      if (this.#open.has(sandbox.id)) return false;
      const core = `http://${this.#config.sandboxHost}:${current.port}/v1/drain`;
      const drain = async (hold: boolean): Promise<{ drained?: unknown } | null> => {
        try {
          const response = await fetch(core, {
            method: "POST",
            headers: { authorization: `Bearer ${current.coreToken}`, "content-type": "application/json" },
            body: JSON.stringify({ hold }),
            signal: AbortSignal.timeout(15_000),
          });
          return response.ok ? ((await response.json()) as { drained?: unknown }) : null;
        } catch {
          return null;
        }
      };
      const answer = await drain(true);
      // Busy: an agent, a transfer or a background job is still at work. Core took no hold, so nothing to release.
      if (answer && answer.drained !== true) return false;
      // No answer at all means Core is already gone; stopping the container loses nothing more.
      try {
        await this.#provider.stop(sandbox.name);
      } catch (error) {
        if (answer) await drain(false);
        throw error;
      }
      this.#db.setSandboxState(sandbox.id, "asleep", null);
      return true;
    })().finally(() => this.#sleeping.delete(sandbox.id));
    this.#sleeping.set(sandbox.id, sleep);
    return sleep;
  }

  /** Stops sandboxes nobody has used for the idle time. Busy ones stay up: Core refuses the drain. */
  async sweep(now = Date.now()): Promise<void> {
    for (const sandbox of this.#db.sandboxesInState("running")) {
      if (now - sandbox.lastActiveAt < this.#config.idleMs || this.#open.has(sandbox.id)) continue;
      await this.sleep(sandbox).catch((error: unknown) => console.error(JSON.stringify({ sleep_failed: sandbox.id, error: String(error) })));
    }
  }

  /** Waits for wakes and sleeps in flight, so a shutdown never leaves one half done. */
  async settled(): Promise<void> {
    while (this.#waking.size || this.#sleeping.size) {
      await Promise.allSettled([...this.#waking.values(), ...this.#sleeping.values()]);
    }
  }

  startSweeping(): void {
    this.#sweeper ??= setInterval(() => void this.sweep(), 60_000);
    this.#sweeper.unref();
  }

  stopSweeping(): void {
    clearInterval(this.#sweeper);
    this.#sweeper = undefined;
  }
}
