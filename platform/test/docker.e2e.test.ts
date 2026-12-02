// The whole chain with real containers: platform -> the VPS service (gui/apps/vps) -> Docker -> the sandbox image ->
// Core. Needs Docker, a built VPS service (`pnpm build` in gui/apps/vps) and the sandbox image, so it runs only when
// asked for:  PLATFORM_DOCKER_E2E=1 node --test test/docker.e2e.test.ts
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { VpsProvider } from "../src/provider.ts";
import { signUp, startPlatform, type Platform } from "./helpers.ts";

const VPS = resolve(import.meta.dirname, "../../gui/apps/vps/dist/main.js");
const IMAGE = process.env.PLATFORM_SANDBOX_IMAGE ?? "cloudagents/sandbox:latest";
const skip = process.env.PLATFORM_DOCKER_E2E !== "1" ? "set PLATFORM_DOCKER_E2E=1 to run" : !existsSync(VPS) ? `the VPS service is not built (${VPS})` : false;

describe("with real containers", { skip }, () => {
  let platform: Platform;
  let vps: ChildProcess;
  let vpsLog = "";
  let url = "", token = "", name = "", id = "";
  const vpsToken = randomBytes(32).toString("hex");
  const vpsData = mkdtempSync(join(tmpdir(), "platform-vps-"));
  const provider = new VpsProvider("http://127.0.0.1:9850", vpsToken);
  const core = async (path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> => {
    const response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(120_000),
    });
    return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
  };
  const inside = async (command: string, sudo = false) => (await provider.exec(name, command, { sudo })).stdout?.trim();

  before(async () => {
    writeFileSync(join(vpsData, "config.json"), JSON.stringify({ token: vpsToken, name: "e2e", relay: "http://127.0.0.1:1" }), { mode: 0o600 });
    vps = spawn(process.execPath, [VPS], { env: { ...process.env, DATA_DIR: vpsData, NO_TUNNEL: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    vps.stdout!.on("data", (data: Buffer) => (vpsLog += data.toString()));
    vps.stderr!.on("data", (data: Buffer) => (vpsLog += data.toString()));
    for (const deadline = Date.now() + 15_000; !vpsLog.includes("listening on"); ) {
      assert.ok(Date.now() < deadline && vps.exitCode === null, `the VPS service did not start:\n${vpsLog}`);
      await new Promise((done) => setTimeout(done, 100));
    }
    // Core in a container cannot reach a platform on this machine's loopback, and Core accepts no other plain-http
    // address, so history stays in the sandbox here. test/core.e2e.test.ts covers saving it on the platform.
    platform = await startPlatform(provider, { sandboxImage: IMAGE, history: "local" });
    await signUp(platform);
    const sandbox = platform.app.sandboxes.ensure(platform.db.accountByEmail("ada@example.com")!.id);
    ({ id, name, coreToken: token } = sandbox);
    url = platform.app.sandboxes.publicUrl(sandbox);
  });
  after(async () => {
    await provider.remove(name).catch(() => {});
    await platform?.stop();
    vps?.kill("SIGTERM");
    rmSync(vpsData, { recursive: true, force: true });
  });

  test("the first request creates the container and starts Core in it", async () => {
    const ready = await core("/v1/ready");
    assert.equal(ready.status, 200, `${JSON.stringify(ready.json)}\n${await inside("tail -n 30 /var/log/cloudroom/core.log /var/log/cloudroom-start.log", true)}\n${vpsLog}`);
    assert.equal(await provider.status(name), "running");
    assert.equal(platform.db.sandboxById(id)!.state, "running");
  });

  test("Core runs as the agent account, and its token file is root's alone", async () => {
    assert.equal(await inside("ps -o user= -C cloudroom | sort -u"), "cloudroom-agent");
    assert.equal(await inside("id -un"), "cloudroom-agent");
    assert.equal(await inside("stat -c '%U %a' /etc/cloudroom/core.env", true), "root 600");
    assert.notEqual((await provider.exec(name, "cat /etc/cloudroom/core.env")).exitCode, 0, "the agent cannot read it without sudo");
  });

  test("Core is healthy, offers Claude Code, and asks for its login before any work", async () => {
    const health = await core("/v1/health");
    assert.equal(health.status, 200);
    const capabilities = await core("/v1/capabilities?models=false");
    assert.equal(capabilities.status, 200);
    assert.match(JSON.stringify(capabilities.json), /claude-code/);
    const started = await core("/v1/sessions", { request_id: "e2e", harness: "claude-code" });
    assert.match(JSON.stringify(started.json), /claude_auth_required|claude_auth_unavailable/, `HTTP ${started.status}`);
  });

  test("only the gateway reaches Core: its port is published on loopback alone", async () => {
    const port = platform.db.sandboxById(id)!.port!;
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/ready`)).status, 401, "even there it wants the token");
    const bindings = await new Promise<string>((done) => {
      let out = "";
      const docker = spawn("docker", ["port", name]);
      docker.stdout.on("data", (data: Buffer) => (out += data.toString()));
      docker.on("close", () => done(out));
    });
    assert.match(bindings, new RegExp(`^9840/tcp -> 127\\.0\\.0\\.1:${port}\\s*$`));
  });

  test("sleep stops the container; files survive; the next request wakes it", async () => {
    await inside("echo kept > /code/note.txt");
    // A container keeps /run across a stop. Process 1 always exists after the restart, so this pid file is the
    // worst case of a stale one: it must not be taken for a running Core.
    await inside("echo 1 > /run/cloudroom-supervisor.pid", true);
    assert.equal(await platform.app.sandboxes.sleep(platform.db.sandboxById(id)!), true);
    assert.equal(await provider.status(name), "stopped");
    assert.equal(platform.db.sandboxById(id)!.state, "asleep");

    const ready = await core("/v1/ready");
    assert.equal(ready.status, 200, await inside("tail -n 30 /var/log/cloudroom/core.log", true));
    assert.equal(await provider.status(name), "running");
    assert.equal(await inside("cat /code/note.txt"), "kept");
  });
});
