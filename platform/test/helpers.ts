// Test doubles: a provider whose "containers" are small in-process servers that answer like Core, and a platform
// started on a free port with its data in a temporary folder.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { Db } from "../src/db.ts";
import type { ContainerStatus, ExecOptions, ExecResult, SandboxProvider } from "../src/provider.ts";

export const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

const close = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

type Container = { status: ContainerStatus; port: number; server: Server | null; files: Map<string, string>; execs: { command: string; options: ExecOptions }[]; busy: boolean; held: boolean };

/** Stands in for the VPS service. Each started sandbox is a server that checks the token from its core.env. */
export class FakeProvider implements SandboxProvider {
  readonly containers = new Map<string, Container>();
  readonly calls: string[] = [];
  failStart = false;

  #get(name: string): Container {
    const found = this.containers.get(name);
    if (!found) throw new Error(`No sandbox ${name}`);
    return found;
  }

  async create(name: string, image: string): Promise<{ created: boolean }> {
    this.calls.push(`create ${name} ${image}`);
    if (this.containers.has(name)) return { created: false };
    this.containers.set(name, { status: "stopped", port: 0, server: null, files: new Map(), execs: [], busy: false, held: false });
    return { created: true };
  }

  async status(name: string): Promise<ContainerStatus> {
    return this.containers.get(name)?.status ?? "missing";
  }

  async start(name: string): Promise<number> {
    this.calls.push(`start ${name}`);
    if (this.failStart) throw new Error("The VPS has no memory left.");
    const container = this.#get(name);
    if (container.status === "running") return container.port;
    const token = () => /^CLOUDROOM_TOKEN=(.+)$/m.exec(container.files.get("/etc/cloudroom/core.env") ?? "")?.[1] ?? randomBytes(8).toString("hex");
    const allowed = (request: IncomingMessage) => request.headers.authorization === `Bearer ${token()}`;
    const server = createServer((request, response) => {
      if (!allowed(request)) return void response.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
      const json = (value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (request.url === "/v1/ready") return json({ ready: true });
      if (request.url === "/v1/drain") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const { hold } = JSON.parse(Buffer.concat(chunks).toString()) as { hold: boolean };
          if (!hold) container.held = false;
          else if (!container.busy) container.held = true;
          json(hold && container.busy ? { drained: false, reason: "session_busy" } : { drained: hold });
        });
        return;
      }
      if (request.url === "/v1/stream") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("event: record\nid: 1\ndata: one\n\n");
        // The second event comes only after the client has had time to read the first.
        setTimeout(() => response.end("event: record\nid: 2\ndata: two\n\n"), 400);
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => json({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() }));
    });
    server.on("upgrade", (request, socket) => {
      if (!allowed(request)) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      socket.on("data", (data: Buffer) => socket.write(Buffer.concat([Buffer.from("echo:"), data])));
      socket.on("end", () => socket.destroy());
      socket.on("error", () => socket.destroy());
    });
    container.port = await listen(server);
    container.server = server;
    container.status = "running";
    return container.port;
  }

  async stop(name: string): Promise<void> {
    this.calls.push(`stop ${name}`);
    const container = this.#get(name);
    if (container.server) await close(container.server);
    container.server = null;
    container.status = "stopped";
  }

  async remove(name: string): Promise<void> {
    await this.stop(name).catch(() => {});
    this.containers.delete(name);
  }

  async exec(name: string, command: string, options: ExecOptions = {}): Promise<ExecResult> {
    this.#get(name).execs.push({ command, options });
    return { exitCode: options.detached ? null : 0, stdout: options.detached ? null : "", timedOut: false };
  }

  async writeFiles(name: string, files: { path: string; content: Buffer }[]): Promise<void> {
    for (const file of files) this.#get(name).files.set(file.path, file.content.toString());
  }

  async closeAll(): Promise<void> {
    for (const name of [...this.containers.keys()]) await this.remove(name);
  }
}

export type Platform = { url: string; app: App; db: Db; config: Config; dataDir: string; stop(): Promise<void> };

export async function startPlatform(provider: SandboxProvider, overrides: Partial<Config> = {}): Promise<Platform> {
  const dataDir = mkdtempSync(join(tmpdir(), "platform-test-"));
  const server = createServer();
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}`;
  const config: Config = {
    url,
    listen: { host: "127.0.0.1", port },
    dataDir,
    brand: "Test Agents",
    signup: "invite",
    inviteCode: "test-invite-code",
    vps: { url: "http://127.0.0.1:1", token: "0".repeat(64) },
    sandboxImage: "test/sandbox:1",
    sandboxHost: "127.0.0.1",
    coreApiUrl: `${url}/api/core`,
    history: "platform",
    idleMs: 60_000,
    secret: randomBytes(32),
    ...overrides,
  };
  const db = new Db(dataDir);
  const app = new App(config, db, provider);
  server.on("request", app.handle);
  server.on("upgrade", app.upgrade);
  return {
    url,
    app,
    db,
    config,
    dataDir,
    async stop() {
      await app.sandboxes.settled();
      await close(server);
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** A browser, as far as these tests need one: it keeps cookies and never follows redirects by itself. */
export class Browser {
  readonly #base: string;
  #cookie = "";

  constructor(base: string) {
    this.#base = base;
  }

  async #send(path: string, init: RequestInit): Promise<Response> {
    const response = await fetch(path.startsWith("http") ? path : `${this.#base}${path}`, {
      ...init,
      redirect: "manual",
      headers: { ...(init.headers as Record<string, string> | undefined), ...(this.#cookie ? { cookie: this.#cookie } : {}) },
    });
    const set = response.headers.getSetCookie()[0];
    if (set) this.#cookie = /Max-Age=0/.test(set) ? "" : set.split(";")[0]!;
    return response;
  }

  get(path: string): Promise<Response> {
    return this.#send(path, {});
  }

  post(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
    return this.#send(path, { method: "POST", body: new URLSearchParams(fields), headers: { origin: this.#base, ...headers } });
  }

  /** The hidden form token on a page. */
  static formToken(html: string): string {
    return /name="form_token" value="([a-f0-9]{64})"/.exec(html)?.[1] ?? "";
  }
}

export async function signUp(platform: Platform, email = "ada@example.com", password = "correct horse battery"): Promise<Browser> {
  const browser = new Browser(platform.url);
  const response = await browser.post("/signup", { email, password, invite: "test-invite-code", next: "" });
  if (response.status !== 303) throw new Error(`Sign-up failed: ${response.status} ${await response.text()}`);
  return browser;
}
