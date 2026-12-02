// The platform against the real Core binary (core/target/debug/cloudroom, or CLOUDROOM_BIN), with Core's own Codex
// fixture as the agent, so no model is called. Skipped when the binary has not been built.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ContainerStatus, ExecOptions, ExecResult, SandboxProvider } from "../src/provider.ts";
import { signUp, startPlatform, type Platform } from "./helpers.ts";

const CORE = resolve(import.meta.dirname, "../../core");
const BINARY = process.env.CLOUDROOM_BIN ?? join(CORE, "target/debug/cloudroom");

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

/** A "VPS" whose one sandbox is the real Core, started on this machine with the core.env the platform wrote.
 *  Only what a container fixes differently is replaced: the paths, the listen address, and the agent binary. */
class HostCore implements SandboxProvider {
  process: ChildProcess | null = null;
  port = 0;
  env = "";
  log = "";
  /** Stands for the sandbox's disk. `wipe()` loses it, as when a container is deleted. */
  root = mkdtempSync(join(tmpdir(), "platform-core-"));

  wipe(): void {
    rmSync(this.root, { recursive: true, force: true });
    this.root = mkdtempSync(join(tmpdir(), "platform-core-"));
  }

  async create(): Promise<{ created: boolean }> {
    return { created: false };
  }
  async status(): Promise<ContainerStatus> {
    return this.process ? "running" : "stopped";
  }
  async start(): Promise<number> {
    if (!this.process) this.port = await freePort();
    return this.port;
  }
  async writeFiles(_name: string, files: { path: string; content: Buffer }[]): Promise<void> {
    this.env = files.find((file) => file.path === "/etc/cloudroom/core.env")!.content.toString();
  }
  /** The platform's "start Core" command. */
  async exec(_name: string, _command: string, _options?: ExecOptions): Promise<ExecResult> {
    if (this.process) return { exitCode: null, stdout: null, timedOut: false };
    const written = Object.fromEntries(this.env.trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string]));
    const home = join(this.root, "home"), repo = join(this.root, "code");
    for (const folder of [join(home, ".codex"), repo, join(this.root, "state")]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(home, ".codex/config.toml"), 'model_reasoning_effort = "low"\n');
    this.process = spawn(BINARY, [], {
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        ...written,
        CLOUDROOM_UNPROTECTED_TEST_MODE: "1",
        CLOUDROOM_LISTEN: `127.0.0.1:${this.port}`,
        CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP: "",
        CLOUDROOM_STATE_DIR: join(this.root, "state"),
        CLOUDROOM_ACCOUNT_HOME: home,
        CLOUDROOM_REPOSITORY: repo,
        CLOUDROOM_CODEX_BINARY: join(CORE, "tests/core_fixture.py"),
        CLOUDROOM_CODEX_HOME: join(home, ".codex"),
        CLOUDROOM_MODEL: "fixture-model",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process.stdout!.on("data", (data: Buffer) => (this.log += data.toString()));
    this.process.stderr!.on("data", (data: Buffer) => (this.log += data.toString()));
    this.process.once("exit", () => (this.process = null));
    return { exitCode: null, stdout: null, timedOut: false };
  }
  async stop(): Promise<void> {
    const running = this.process;
    if (!running) return;
    const gone = new Promise((done) => running.once("exit", done));
    running.kill("SIGTERM");
    await gone;
  }
  async remove(): Promise<void> {
    await this.stop();
    rmSync(this.root, { recursive: true, force: true });
  }
}

describe("with the real Core", { skip: existsSync(BINARY) ? false : `Core is not built (${BINARY})` }, () => {
  let platform: Platform;
  let url = "", token = "", store = "";
  const provider = new HostCore();
  const call = async (path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> => {
    const response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: (await response.json()) as Record<string, any> };
  };
  async function until<T>(what: string, check: () => Promise<T | null | false | undefined>, ms = 30_000): Promise<T> {
    for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
      const found = await check();
      if (found) return found;
      await new Promise((done) => setTimeout(done, 150));
    }
    throw new Error(`Timed out waiting for ${what}.\n${provider.log.slice(-2000)}`);
  }
  const receipt = (session: string, request: string) =>
    until(`${request} to finish`, async () => {
      const state = (await call(`/v1/sessions/${session}/requests/${request}`)).json.state;
      assert.ok(!["failed", "unknown", "interrupted"].includes(state), `${request} ended as ${state}\n${provider.log.slice(-2000)}`);
      return state === "completed";
    });
  const historyOf = async (session: string): Promise<{ sequence: number; kind: string }[]> => {
    const response = await fetch(`${platform.url}/api/core/records?session=${session}&after=0&limit=1000`, { headers: { authorization: `Bearer ${token}`, "x-cloudroom-store": store } });
    return ((await response.json()) as { records: { sequence: number; kind: string }[] }).records;
  };

  before(async () => {
    platform = await startPlatform(provider);
    await signUp(platform);
    const sandbox = platform.app.sandboxes.ensure(platform.db.accountByEmail("ada@example.com")!.id);
    ({ id: store, coreToken: token } = sandbox);
    url = platform.app.sandboxes.publicUrl(sandbox);
  });
  after(async () => {
    await platform.stop();
    await provider.remove();
  });

  test("the first request wakes the sandbox, and Core accepts the settings the platform wrote", async () => {
    const ready = await call("/v1/ready");
    assert.equal(ready.status, 200, provider.log);
    assert.equal(ready.json.ready, true);
    const capabilities = await call("/v1/capabilities?models=false");
    assert.equal(capabilities.status, 200);
    assert.equal((await fetch(`${url}/v1/ready`, { headers: { authorization: `Bearer ${"f".repeat(64)}` } })).status, 401);
  });

  test("a session runs through the gateway and its history is saved on the platform", async () => {
    assert.equal((await call("/v1/sessions", { request_id: "e2e", harness: "codex" })).status, 202);
    await until("the session to be idle", async () => (await call("/v1/sessions/cr_e2e")).json.session?.state === "idle");
    assert.equal((await call("/v1/sessions/cr_e2e/prompts", { request_id: "hello", text: "Say hello." })).status, 202);
    await receipt("cr_e2e", "hello");

    const local = (await call("/v1/sessions/cr_e2e/events?after=0")).json.events as { sequence: number; kind: string }[];
    assert.ok(local.length > 3, "Core recorded the turn");
    const remote = await until("history to reach the platform", async () => {
      const records = await historyOf("cr_e2e");
      return records.length >= local.length ? records : null;
    });
    // Core may have recorded more since `local` was read; what was read must be saved, record for record.
    assert.deepEqual(remote.slice(0, local.length).map((record) => [record.sequence, record.kind]), local.map((record) => [record.sequence, record.kind]));
    assert.ok(readdirSync(join(platform.dataDir, "history", store, "cr_e2e")).every((name) => /^\d{20}-\d{20}\.jsonl\.gz$/.test(name)));
  });

  test("the live stream passes through and resumes from a sequence", async () => {
    const response = await fetch(`${url}/v1/sessions/cr_e2e/stream?after=2`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = response.body!.getReader();
    let text = "";
    while (!/\nid: ?\d+/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    assert.match(text, /event: ?record/);
    assert.ok(Number(/\nid: ?(\d+)/.exec(text)![1]) > 2, "the stream resumed after the sequence asked for");
  });

  test("sleep stops an idle Core; waking it brings the session back", async () => {
    const sandbox = platform.db.sandboxById(store)!;
    assert.equal(await until("Core to drain", () => platform.app.sandboxes.sleep(sandbox)), true);
    assert.equal(provider.process, null, "Core stopped");
    assert.equal(platform.db.sandboxById(store)!.state, "asleep");

    const session = await call("/v1/sessions/cr_e2e");
    assert.equal(session.status, 200, "the request woke it");
    assert.equal(platform.db.sandboxById(store)!.state, "running");
    assert.equal((await call("/v1/sessions/cr_e2e/prompts", { request_id: "again", text: "Say hello again." })).status, 202);
    await receipt("cr_e2e", "again");
  });

  test("history outlives the sandbox's disk", async () => {
    const sandbox = platform.db.sandboxById(store)!;
    assert.equal(await until("Core to drain", () => platform.app.sandboxes.sleep(sandbox)), true);
    const before = await historyOf("cr_e2e");
    assert.ok(before.length > 10);
    provider.wipe();
    assert.equal((await call("/v1/ready")).status, 200, "a fresh, empty sandbox started");
    assert.deepEqual((await historyOf("cr_e2e")).map((record) => record.sequence), before.map((record) => record.sequence));
    // The new Core has never seen this session; it reads it back from the platform.
    const restored = await call("/v1/sessions/cr_e2e/events?after=0");
    assert.equal(restored.status, 200);
    const events = restored.json.events as { sequence: number; kind: string }[];
    assert.deepEqual(events.map((record) => [record.sequence, record.kind]), before.slice(0, events.length).map((record) => [record.sequence, record.kind]));
    assert.ok(events.length > 10);
  });
});
