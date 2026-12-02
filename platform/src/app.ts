// Every route of the platform, wired to its parts. main.ts gives it a real server; tests give it fakes.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { Auth, sameSecret, sha256 } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { Gateway, gatewayTarget } from "./gateway.ts";
import { History } from "./history.ts";
import { clientAddress, HttpError, isRecord, readForm, readJson, redirect, sendEmpty, sendJson } from "./http.ts";
import { dashboardPage, desktopPage, homePage, loginPage, messagePage, sendPage, signupPage } from "./pages.ts";
import type { SandboxProvider } from "./provider.ts";
import { Sandboxes } from "./sandboxes.ts";

const HEX64 = /^[a-f0-9]{64}$/;
/** The desktop app listens for its sign-in on this computer only, on a port it picked (account.ts). */
const CALLBACK = /^http:\/\/127\.0\.0\.1:([1-9]\d{1,4})\/cloudroom\/return$/;
const HANDOFF_MS = 5 * 60_000;

/** Where a sign-in may send the browser next: only back to this site's desktop sign-in or its home page. */
function safeNext(next: string | null): string {
  return next && /^\/desktop\?[A-Za-z0-9%&=._~:/-]{1,600}$/.test(next) ? next : "";
}

export class App {
  readonly sandboxes: Sandboxes;
  readonly #config: Config;
  readonly #db: Db;
  readonly #auth: Auth;
  readonly #gateway: Gateway;
  readonly #history: History;

  constructor(config: Config, db: Db, provider: SandboxProvider) {
    this.#config = config;
    this.#db = db;
    this.#auth = new Auth(db, config);
    this.sandboxes = new Sandboxes(db, config, provider);
    this.#gateway = new Gateway(db, this.sandboxes);
    this.#history = new History(db, config);
  }

  /** Node's request listener. */
  readonly handle = (request: IncomingMessage, response: ServerResponse): void => {
    this.#route(request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(JSON.stringify({ request_failed: request.url?.split("?")[0], error: String(error) }));
      if (response.headersSent) return void response.destroy();
      const message = error instanceof HttpError ? error.message : "Something went wrong on our side. Try again.";
      const page = !["/api/", "/files/", "/c/"].some((prefix) => request.url?.startsWith(prefix));
      if (page) sendPage(response, status, this.#config.brand, "Problem", messagePage("That didn't work", message));
      else sendJson(response, status, { error: message });
    });
  };

  /** Node's "upgrade" listener: only the gateway takes WebSockets. */
  readonly upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const target = gatewayTarget(request.url ?? "/");
    if (!target) return void socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    void this.#gateway.upgrade(request, socket, head, target);
  };

  async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const raw = request.url ?? "/";
    const target = gatewayTarget(raw);
    if (target) return this.#gateway.handle(request, response, target);

    const url = new URL(raw, this.#config.url);
    const path = url.pathname, method = request.method ?? "GET";
    if (path.startsWith("/api/core/")) return this.#history.api(request, response, path.slice("/api/core/".length), url.searchParams);
    if (path.startsWith("/files/")) return this.#history.put(request, response, path.slice("/files/".length), url.searchParams);
    if (path.startsWith("/api/desktop/")) return this.#desktopApi(request, response, path.slice("/api/desktop/".length));
    if (path === "/healthz" && method === "GET") return sendJson(response, 200, { ok: true });

    const session = this.#auth.session(request);
    const page = (status: number, title: string, body: string) =>
      sendPage(response, status, this.#config.brand, title, body, session ? { email: session.account.email, formToken: session.formToken } : null);
    const signupOpen = this.#config.signup !== "closed";

    if (path === "/" && method === "GET") {
      if (!session) return page(200, "Welcome", homePage(this.#config.brand, signupOpen));
      const sandbox = this.sandboxes.ensure(session.account.id);
      return page(200, "Your sandbox", dashboardPage({ url: this.#config.url, formToken: session.formToken, state: sandbox.state, lastError: sandbox.lastError, notice: url.searchParams.get("notice") }));
    }

    if (path === "/login" || path === "/signup") {
      const signup = path === "/signup";
      if (signup && !signupOpen) throw new HttpError(403, "Sign-up is closed.");
      if (method === "GET") {
        const next = safeNext(url.searchParams.get("next"));
        if (session) return redirect(response, next || "/");
        return page(200, signup ? "Create an account" : "Sign in", signup ? signupPage(null, next, this.#config.signup === "invite") : loginPage(null, next, "", signupOpen));
      }
      if (method !== "POST") throw new HttpError(405, "Method not allowed.");
      const form = await readForm(request);
      this.#auth.checkForm(request, form, null);
      const next = safeNext(form.get("next")), email = form.get("email") ?? "";
      try {
        const account = signup
          ? await this.#auth.signUp(email, form.get("password") ?? "", form.get("invite") ?? "")
          : await this.#auth.signIn(email, form.get("password") ?? "", clientAddress(request));
        return redirect(response, next || "/", { "set-cookie": this.#auth.startSession(account.id) });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return page(error.status, signup ? "Create an account" : "Sign in", signup ? signupPage(error.message, next, this.#config.signup === "invite", email) : loginPage(error.message, next, email, signupOpen));
      }
    }

    if (path === "/logout" && method === "POST") {
      const form = await readForm(request);
      this.#auth.checkForm(request, form, session);
      return redirect(response, "/", { "set-cookie": this.#auth.endSession(request) });
    }

    if ((path === "/sandbox/wake" || path === "/sandbox/sleep") && method === "POST") {
      if (!session) return redirect(response, "/login");
      const form = await readForm(request);
      this.#auth.checkForm(request, form, session);
      const sandbox = this.sandboxes.ensure(session.account.id);
      // The page says what happened from a fixed list: nothing typed into the address bar is ever shown as ours.
      let notice = "";
      try {
        if (path === "/sandbox/wake") await this.sandboxes.wake(sandbox);
        else if (!(await this.sandboxes.sleep(sandbox))) notice = "busy";
      } catch {
        // A failed wake is saved on the sandbox and shown with its reason.
        if (path === "/sandbox/sleep") notice = "sleep-failed";
      }
      return redirect(response, notice ? `/?notice=${notice}` : "/");
    }

    if (path === "/desktop") return this.#desktopSignIn(request, response, url, session, page);
    throw new HttpError(404, "There is no page at this address.");
  }

  /** The desktop app's sign-in (gui/apps/server/src/services/cloudroom/account.ts). The app opens this page with a
   *  loopback callback, a state and a challenge; after the person confirms, the browser returns to the app with a
   *  one-use code, which the app trades (with the challenge's verifier) for the account and its sandbox. */
  async #desktopSignIn(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    session: ReturnType<Auth["session"]>,
    page: (status: number, title: string, body: string) => void,
  ): Promise<void> {
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "POST") throw new HttpError(405, "Method not allowed.");
    const form = method === "POST" ? await readForm(request) : null;
    const from = form ?? url.searchParams;
    const callback = from.get("callback") ?? "", state = from.get("state") ?? "", challenge = from.get("challenge") ?? "";
    const port = Number(CALLBACK.exec(callback)?.[1] ?? 0);
    if (port < 1024 || port > 65_535 || !HEX64.test(state) || !HEX64.test(challenge)) {
      throw new HttpError(400, "This sign-in link is incomplete. Start sign-in again from the desktop app.");
    }
    if (!session) return redirect(response, `/login?next=${encodeURIComponent(`/desktop?${new URLSearchParams({ callback, state, challenge })}`)}`);
    if (!form) return page(200, "Connect the desktop app", desktopPage({ email: session.account.email, formToken: session.formToken, callback, state, challenge }));
    this.#auth.checkForm(request, form, session);
    this.sandboxes.ensure(session.account.id);
    const code = randomBytes(32).toString("hex");
    this.#db.createHandoff(sha256(code), session.account.id, challenge, Date.now() + HANDOFF_MS);
    redirect(response, `${callback}?${new URLSearchParams({ state, code })}`);
  }

  async #desktopApi(request: IncomingMessage, response: ServerResponse, call: string): Promise<void> {
    if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
    if (call === "redeem") {
      const body = await readJson(request, 4096);
      const code = isRecord(body) && typeof body.code === "string" ? body.code : "", verifier = isRecord(body) && typeof body.verifier === "string" ? body.verifier : "";
      if (!HEX64.test(code) || !HEX64.test(verifier)) throw new HttpError(401, "Sign-in expired or was already used.");
      const claimed = this.#db.claimHandoff(sha256(code));
      // A wrong verifier still spends the code: whoever holds a code without its verifier is not the app that asked.
      if (!claimed || !sameSecret(sha256(verifier), claimed.challenge)) throw new HttpError(401, "Sign-in expired or was already used.");
      const account = this.#db.accountById(claimed.accountId);
      if (!account) throw new HttpError(401, "Sign-in expired or was already used.");
      const sandbox = this.sandboxes.ensure(account.id);
      // Start it now, so it is ready by the time the app's first request arrives. Failures show on the dashboard.
      void this.sandboxes.wake(sandbox).catch(() => {});
      return sendJson(response, 200, { account: { id: account.id, email: account.email }, connection: { url: this.sandboxes.publicUrl(sandbox), token: sandbox.coreToken } });
    }
    // The app reports usage events and its own sign-out here. Neither is kept: this platform collects no telemetry.
    if (call === "events" || call === "sign-out") {
      request.resume();
      return sendEmpty(response, 204);
    }
    throw new HttpError(404, "This platform does not offer that yet.");
  }
}
