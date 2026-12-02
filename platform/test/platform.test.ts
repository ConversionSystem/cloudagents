import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { after, before, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { Browser, FakeProvider, signUp, startPlatform, type Platform } from "./helpers.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CALLBACK = "http://127.0.0.1:45123/cloudroom/return";

/** What the desktop app sends when it opens the sign-in page (gui/apps/server/src/services/cloudroom/account.ts). */
function desktopRequest() {
  const state = randomBytes(32).toString("hex"), verifier = randomBytes(32).toString("hex");
  const challenge = createHash("sha256").update(verifier).digest("hex");
  return { state, verifier, challenge, query: `/desktop?${new URLSearchParams({ callback: CALLBACK, state, challenge })}` };
}

/** Takes a signed-in browser through the desktop sign-in and returns the one-use code the app receives. */
async function approve(browser: Browser, request: ReturnType<typeof desktopRequest>): Promise<string> {
  const page = await browser.get(request.query);
  assert.equal(page.status, 200);
  const done = await browser.post("/desktop", { form_token: Browser.formToken(await page.text()), callback: CALLBACK, state: request.state, challenge: request.challenge });
  assert.equal(done.status, 303);
  const back = new URL(done.headers.get("location")!);
  assert.equal(`${back.origin}${back.pathname}`, CALLBACK);
  assert.equal(back.searchParams.get("state"), request.state);
  return back.searchParams.get("code")!;
}

const redeem = (platform: Platform, code: string, verifier: string) =>
  fetch(`${platform.url}/api/desktop/redeem`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, verifier }) });

type Handoff = { account: { id: string; email: string }; connection: { url: string; token: string } };

async function connected(platform: Platform, email?: string): Promise<{ browser: Browser; handoff: Handoff }> {
  const browser = await signUp(platform, email);
  const request = desktopRequest();
  const response = await redeem(platform, await approve(browser, request), request.verifier);
  assert.equal(response.status, 200);
  return { browser, handoff: (await response.json()) as Handoff };
}

describe("accounts", () => {
  let platform: Platform;
  const provider = new FakeProvider();
  before(async () => { platform = await startPlatform(provider); });
  after(async () => { await platform.stop(); await provider.closeAll(); });

  test("sign-up needs the invite code", async () => {
    const browser = new Browser(platform.url);
    const refused = await browser.post("/signup", { email: "eve@example.com", password: "long enough password", invite: "wrong", next: "" });
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /invite code is not valid/);
    assert.equal(platform.db.accountByEmail("eve@example.com"), null);
  });

  test("sign-up, sign-out and sign-in", async () => {
    const browser = await signUp(platform, "Ada@Example.com");
    const home = await browser.get("/");
    const html = await home.text();
    assert.match(html, /Your cloud sandbox/);
    assert.match(html, /Not started yet/);
    assert.equal((await browser.post("/logout", { form_token: Browser.formToken(html) })).status, 303);
    assert.match(await (await browser.get("/")).text(), /Sign in/);

    const wrong = await browser.post("/login", { email: "ada@example.com", password: "not the password", next: "" });
    assert.equal(wrong.status, 401);
    assert.equal((await browser.post("/login", { email: "ADA@example.com", password: "correct horse battery", next: "" })).status, 303);
    assert.match(await (await browser.get("/")).text(), /Your cloud sandbox/);
  });

  test("a taken email, a short password and a second sign-up are refused", async () => {
    const browser = new Browser(platform.url);
    const fields = { invite: "test-invite-code", next: "" };
    assert.equal((await browser.post("/signup", { ...fields, email: "ada@example.com", password: "another long password" })).status, 409);
    assert.equal((await browser.post("/signup", { ...fields, email: "bob@example.com", password: "short" })).status, 400);
    assert.equal((await browser.post("/signup", { ...fields, email: "not an email", password: "long enough password" })).status, 400);
  });

  test("forms from another site are refused", async () => {
    const browser = await signUp(platform, "carol@example.com");
    const token = Browser.formToken(await (await browser.get("/")).text());
    assert.equal((await browser.post("/sandbox/wake", { form_token: token }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await browser.post("/sandbox/wake", { form_token: "0".repeat(64) })).status, 403);
    assert.equal((await browser.post("/sandbox/wake", { form_token: token }, { origin: platform.url, "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal(provider.calls.length, 0, "nothing was started");
    // What Chromium sends for a page's own form when the page's referrer policy hides the origin.
    const own = await browser.post("/logout", { form_token: token }, { origin: "null", "sec-fetch-site": "same-origin" });
    assert.equal(own.status, 303);
  });

  test("repeated wrong passwords are slowed down", async () => {
    await signUp(platform, "dave@example.com");
    const browser = new Browser(platform.url);
    let last = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) last = (await browser.post("/login", { email: "dave@example.com", password: "guess number " + attempt, next: "" })).status;
    assert.equal(last, 429);
  });
});

describe("desktop sign-in", () => {
  let platform: Platform;
  const provider = new FakeProvider();
  before(async () => { platform = await startPlatform(provider); });
  after(async () => { await platform.stop(); await provider.closeAll(); });

  test("a signed-out browser signs in first, then confirms", async () => {
    await signUp(platform, "ada@example.com");
    const browser = new Browser(platform.url);
    const request = desktopRequest();
    const first = await browser.get(request.query);
    assert.equal(first.status, 303);
    const login = new URL(first.headers.get("location")!, platform.url);
    assert.equal(login.pathname, "/login");
    const signedIn = await browser.post("/login", { email: "ada@example.com", password: "correct horse battery", next: login.searchParams.get("next")! });
    assert.equal(signedIn.status, 303);
    assert.equal(signedIn.headers.get("location"), request.query);
    const code = await approve(browser, request);

    const response = await redeem(platform, code, request.verifier);
    assert.equal(response.status, 200);
    const handoff = (await response.json()) as Handoff;
    // The app's handoffSchema is strict: exactly these keys, a UUID, a URL and a token of 32 characters or more.
    assert.deepEqual(Object.keys(handoff).sort(), ["account", "connection"]);
    assert.deepEqual(Object.keys(handoff.account).sort(), ["email", "id"]);
    assert.deepEqual(Object.keys(handoff.connection).sort(), ["token", "url"]);
    assert.match(handoff.account.id, UUID);
    assert.equal(handoff.account.email, "ada@example.com");
    assert.match(handoff.connection.url, new RegExp(`^${platform.url}/c/[a-f0-9]{20}$`));
    assert.match(handoff.connection.token, /^[a-f0-9]{64}$/);

    assert.equal((await redeem(platform, code, request.verifier)).status, 401, "a code works once");
  });

  test("a code without its verifier is useless, and is spent by the attempt", async () => {
    const browser = await signUp(platform, "bob@example.com");
    const request = desktopRequest();
    const code = await approve(browser, request);
    assert.equal((await redeem(platform, code, randomBytes(32).toString("hex"))).status, 401);
    assert.equal((await redeem(platform, code, request.verifier)).status, 401);
  });

  test("only the app's loopback callback is accepted", async () => {
    const browser = await signUp(platform, "carol@example.com");
    const request = desktopRequest();
    for (const callback of ["https://evil.example/cloudroom/return", "http://127.0.0.1:45123/other", "http://127.0.0.1.evil.example:45123/cloudroom/return", "http://localhost:45123/cloudroom/return"]) {
      const response = await browser.get(`/desktop?${new URLSearchParams({ callback, state: request.state, challenge: request.challenge })}`);
      assert.equal(response.status, 400, callback);
    }
  });

  test("the same account always gets the same sandbox address and token", async () => {
    const browser = await signUp(platform, "dora@example.com");
    const handoffs: Handoff[] = [];
    for (let round = 0; round < 2; round += 1) {
      const request = desktopRequest();
      handoffs.push((await (await redeem(platform, await approve(browser, request), request.verifier)).json()) as Handoff);
    }
    assert.deepEqual(handoffs[0], handoffs[1]);
  });
});

describe("gateway and sandbox lifecycle", () => {
  let platform: Platform;
  let handoff: Handoff;
  let browser: Browser;
  const provider = new FakeProvider();
  const core = (path: string, init: RequestInit = {}) =>
    fetch(`${handoff.connection.url}${path}`, { ...init, headers: { authorization: `Bearer ${handoff.connection.token}`, ...(init.headers as Record<string, string> | undefined) } });
  const sandbox = () => platform.db.sandboxOfAccount(handoff.account.id)!;

  before(async () => {
    platform = await startPlatform(provider);
    ({ handoff, browser } = await connected(platform));
  });
  after(async () => { await platform.stop(); await provider.closeAll(); });

  test("signing in starts the sandbox and configures its Core", async () => {
    const response = await core("/v1/ready");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ready: true });
    const container = provider.containers.get(sandbox().name)!;
    assert.equal(provider.calls.filter((call) => call.startsWith("create")).length, 1);
    assert.match(provider.calls[0]!, / test\/sandbox:1$/);
    const env = container.files.get("/etc/cloudroom/core.env")!;
    assert.match(env, new RegExp(`^CLOUDROOM_TOKEN=${handoff.connection.token}$`, "m"));
    assert.match(env, new RegExp(`^CLOUDROOM_STORE=${sandbox().id}$`, "m"));
    assert.match(env, new RegExp(`^CLOUDROOM_API_URL=${platform.url}/api/core$`, "m"));
    assert.match(env, /^CLOUDROOM_LISTEN=0\.0\.0\.0:9840$/m);
    assert.deepEqual(container.execs.at(-1)?.options, { sudo: true, detached: true });
    assert.match(container.execs.at(-1)!.command, /sandbox-start\.sh/);
    assert.equal(sandbox().state, "running");
  });

  test("requests need the sandbox's own token", async () => {
    const url = `${handoff.connection.url}/v1/ready`;
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { authorization: `Bearer ${"f".repeat(64)}` } })).status, 401);
    assert.equal((await fetch(`${platform.url}/c/${"0".repeat(20)}/v1/ready`, { headers: { authorization: `Bearer ${handoff.connection.token}` } })).status, 401);
    // Core's second header, for proxies that replace Authorization.
    assert.equal((await fetch(url, { headers: { "x-cloudroom-token": handoff.connection.token } })).status, 401, "Core itself still wants Authorization");
  });

  test("method, path, query and body pass through unchanged", async () => {
    const response = await core("/v1/sessions/cr_demo/prompts?x=1&y=two%20words", { method: "POST", body: JSON.stringify({ request_id: "demo", text: "hi" }), headers: { "content-type": "application/json", "x-forwarded-for": "6.6.6.6" } });
    const seen = (await response.json()) as { method: string; url: string; body: string; headers: Record<string, string> };
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/v1/sessions/cr_demo/prompts?x=1&y=two%20words");
    assert.deepEqual(JSON.parse(seen.body), { request_id: "demo", text: "hi" });
    assert.equal(seen.headers["x-forwarded-for"], undefined, "a caller's forwarding headers never reach Core");
  });

  test("this site's sign-in cookie never reaches a sandbox; other cookies do", async () => {
    const seen = (await (await core("/v1/echo", { headers: { cookie: "session=aaa; _port_auth=gate; __Host-session=bbb" } })).json()) as { headers: Record<string, string> };
    assert.equal(seen.headers.cookie, "_port_auth=gate");
    const none = (await (await core("/v1/echo", { headers: { cookie: "__Host-session=bbb" } })).json()) as { headers: Record<string, string> };
    assert.equal(none.headers.cookie, undefined);
  });

  test("event streams arrive as they are sent", async () => {
    const response = await core("/v1/stream");
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    const reader = response.body!.getReader();
    const started = Date.now();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /data: one/);
    assert.doesNotMatch(first, /data: two/);
    assert.ok(Date.now() - started < 300, "the first event did not wait for the stream to end");
    let rest = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += new TextDecoder().decode(chunk.value);
    assert.match(rest, /data: two/);
  });

  test("terminals: an upgrade is joined to the sandbox", async () => {
    const { hostname, port, pathname } = new URL(handoff.connection.url);
    const talk = (token: string) => new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => socket.write(`GET ${pathname}/v1/terminals/t1 HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${token}\r\n\r\n`));
      let seen = "";
      socket.on("data", (data: Buffer) => {
        seen += data.toString();
        if (seen.includes("101 Switching Protocols") && !seen.includes("echo:")) socket.write("ping");
        if (seen.includes("echo:ping") || seen.includes(" 401 ")) { socket.destroy(); resolve(seen); }
      });
      socket.on("error", reject);
    });
    assert.match(await talk(handoff.connection.token), /echo:ping/);
    assert.match(await talk("f".repeat(64)), /^HTTP\/1\.1 401 /);
    // The platform sees the hang-up a moment after this side closes.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  test("a busy sandbox is not put to sleep; an idle one is, and the next request wakes it", async () => {
    const container = provider.containers.get(sandbox().name)!;
    container.busy = true;
    assert.equal(await platform.app.sandboxes.sleep(sandbox()), false);
    assert.equal(container.status, "running");
    assert.equal(container.held, false, "a refused drain holds nothing");

    container.busy = false;
    const page = await browser.get("/");
    assert.equal((await browser.post("/sandbox/sleep", { form_token: Browser.formToken(await page.text()) })).status, 303);
    assert.equal(container.status, "stopped");
    assert.equal(sandbox().state, "asleep");
    assert.match(await (await browser.get("/")).text(), /Asleep/);
    const spoofed = await (await browser.get("/?notice=%3Cb%3Epay%20me%3C/b%3E&problem=pay%20me")).text();
    assert.doesNotMatch(spoofed, /pay me/, "the page shows only its own notices");

    const before = provider.calls.length;
    assert.equal((await core("/v1/ready")).status, 200);
    assert.deepEqual(provider.calls.slice(before).map((call) => call.split(" ")[0]), ["create", "start"]);
    assert.equal(sandbox().state, "running");
  });

  test("the sweep stops only sandboxes idle past the limit", async () => {
    const container = provider.containers.get(sandbox().name)!;
    await platform.app.sandboxes.sweep(Date.now() + 30_000);
    assert.equal(container.status, "running", "used 30 seconds ago: stays up");
    const stream = await core("/v1/stream");
    await platform.app.sandboxes.sweep(Date.now() + 10 * 60_000);
    assert.equal(container.status, "running", "an open stream keeps it up");
    await stream.body!.cancel();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await platform.app.sandboxes.sweep(Date.now() + 10 * 60_000);
    assert.equal(container.status, "stopped");
  });

  test("a sandbox that stopped behind the platform's back is woken by the next read", async () => {
    assert.equal((await core("/v1/ready")).status, 200);
    await provider.stop(sandbox().name);
    assert.equal(sandbox().state, "running", "the platform has not noticed yet");
    assert.equal((await core("/v1/ready")).status, 200);
  });

  test("a sandbox that cannot start says why", async () => {
    await platform.app.sandboxes.sleep(sandbox());
    provider.failStart = true;
    const response = await core("/v1/ready");
    assert.equal(response.status, 503);
    assert.match(((await response.json()) as { error: string }).error, /no memory left/);
    assert.match(await (await browser.get("/")).text(), /Could not start[\s\S]*no memory left/);
    provider.failStart = false;
    const calls = provider.calls.length;
    assert.equal((await core("/v1/ready")).status, 503, "requests right after a failed start are not each a new attempt");
    assert.equal(provider.calls.length, calls);
    // The person's own Wake button always tries.
    const page = await browser.get("/");
    assert.equal((await browser.post("/sandbox/wake", { form_token: Browser.formToken(await page.text()) })).status, 303);
    assert.equal((await core("/v1/ready")).status, 200);
  });

  test("two accounts never share a sandbox", async () => {
    const other = (await connected(platform, "second@example.com")).handoff;
    assert.notEqual(other.connection.url, handoff.connection.url);
    assert.notEqual(other.connection.token, handoff.connection.token);
    const crossed = await fetch(`${handoff.connection.url}/v1/ready`, { headers: { authorization: `Bearer ${other.connection.token}` } });
    assert.equal(crossed.status, 401);
  });
});

describe("saved history", () => {
  let platform: Platform;
  let handoff: Handoff;
  let store: string;
  const provider = new FakeProvider();
  const api = (path: string, init: RequestInit = {}, token = handoff.connection.token) =>
    fetch(`${platform.url}/api/core/${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "x-cloudroom-store": store, "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
  const record = (sequence: number, text = `record ${sequence}`) => ({ sequence, session_id: "cr_demo", kind: "output", data: { text } });
  const file = (records: object[]) => gzipSync(records.map((each) => JSON.stringify(each) + "\n").join(""));
  const put = (url: string, body: Buffer) => fetch(url, { method: "PUT", headers: { "if-none-match": "*", "content-type": "application/gzip" }, body });
  async function link(first: number, last: number, session = "cr_demo"): Promise<string> {
    const response = await api("uploads", { method: "POST", body: JSON.stringify({ chunks: [{ session, first, last }] }) });
    assert.equal(response.status, 200);
    return ((await response.json()) as { uploads: { url: string }[] }).uploads[0]!.url;
  }

  before(async () => {
    platform = await startPlatform(provider);
    ({ handoff } = await connected(platform));
    store = platform.db.sandboxOfAccount(handoff.account.id)!.id;
  });
  after(async () => { await platform.stop(); await provider.closeAll(); });

  test("a batch is uploaded through its link and read back in order", async () => {
    assert.equal((await put(await link(1, 3), file([record(1), record(2), record(3)]))).status, 200);
    assert.equal((await put(await link(4, 5), file([record(4), record(5)]))).status, 200);
    const page = (await (await api("records?session=cr_demo&after=0&limit=1000")).json()) as { records: { sequence: number }[]; more: boolean };
    assert.deepEqual(page.records.map((each) => each.sequence), [1, 2, 3, 4, 5]);
    assert.equal(page.more, false);
    assert.deepEqual(page.records[0], record(1));
  });

  test("pages follow after and limit", async () => {
    const first = (await (await api("records?session=cr_demo&after=1&limit=2")).json()) as { records: { sequence: number }[]; more: boolean };
    assert.deepEqual(first.records.map((each) => each.sequence), [2, 3]);
    assert.equal(first.more, true);
    const last = (await (await api("records?session=cr_demo&after=3&limit=2")).json()) as { records: { sequence: number }[]; more: boolean };
    assert.deepEqual(last.records.map((each) => each.sequence), [4, 5]);
    assert.equal(last.more, false);
    assert.deepEqual(await (await api("records?session=cr_unknown&after=0&limit=10")).json(), { records: [], more: false });
  });

  test("a saved file is never replaced", async () => {
    const again = await put(await link(1, 3), file([record(1, "changed"), record(2), record(3)]));
    assert.equal(again.status, 412);
    const page = (await (await api("records?session=cr_demo&after=0&limit=1")).json()) as { records: object[] };
    assert.deepEqual(page.records[0], record(1), "the first copy stands");
  });

  test("upload links are signed, expire, and only fit their own file", async () => {
    const url = new URL(await link(6, 7));
    const body = file([record(6), record(7)]);
    const tampered = new URL(url);
    tampered.searchParams.set("signature", "0".repeat(64));
    assert.equal((await put(tampered.href, body)).status, 403);
    const moved = new URL(url);
    moved.pathname = moved.pathname.replace("cr_demo", "cr_other");
    assert.equal((await put(moved.href, body)).status, 403);
    const old = new URL(url);
    old.searchParams.set("expires", String(Date.now() - 1000));
    assert.equal((await put(old.href, body)).status, 403);
    const away = new URL(url);
    away.pathname = "/files/../../etc/passwd";
    assert.notEqual((await put(away.href, body)).status, 200);
    assert.equal((await put(url.href, body)).status, 200);
  });

  test("only the sandbox's own Core may call", async () => {
    assert.equal((await api("records?session=cr_demo", {}, "f".repeat(64))).status, 401);
    const other = (await connected(platform, "second@example.com")).handoff;
    assert.equal((await api("records?session=cr_demo", {}, other.connection.token)).status, 401, "another account's token does not open this store");
    assert.equal((await api("uploads", { method: "POST", body: JSON.stringify({ chunks: [{ session: "../x", first: 1, last: 2 }] }) })).status, 400);
  });

  test("diagnostics, feedback and thread reports are kept; hosted-only calls are refused for good", async () => {
    assert.deepEqual(await (await api("diagnostics", { method: "POST", body: JSON.stringify([{ a: 1 }, { b: 2 }]) })).json(), { saved: 2 });
    assert.deepEqual(await (await api("report", { method: "POST", body: JSON.stringify({ message: "hello", context: {} }) })).json(), { sent: true });
    assert.deepEqual(await (await api("thread", { method: "POST", body: JSON.stringify({ request_id: "turn_1", session: "cr_demo", turn_state: "idle" }) })).json(), { applied: true });
    assert.equal(platform.db.count("diagnostics"), 2);
    assert.equal(platform.db.count("reports"), 1);
    assert.equal(platform.db.count("threads"), 1);
    const automation = await api("automation", { method: "POST", body: JSON.stringify({ action: "list" }) });
    assert.equal(automation.status, 404);
    assert.match(((await automation.json()) as { error: string }).error, /does not offer "automation" yet/);
  });
});
