// The app reaches a sandbox's Core through here: https://<platform>/c/<sandbox id>/v1/... is forwarded to the
// sandbox's Core port on the VPS's loopback. Core's own token is the key: a request without it never wakes or reaches
// a sandbox. Responses are streamed as they come, so live event streams and terminals work.
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { sameSecret } from "./auth.ts";
import type { Db, Sandbox } from "./db.ts";
import { bearer, sendJson } from "./http.ts";
import type { CoreAddress, Sandboxes } from "./sandboxes.ts";

const ROUTE = /^\/c\/([a-f0-9]{20})(\/.*)?$/;
/** Headers that describe one connection, not the request, plus what a proxy in front may have added. */
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]);

export function gatewayTarget(url: string): { id: string; path: string } | null {
  const [pathname = "", search] = url.split("?", 2);
  const match = ROUTE.exec(pathname);
  if (!match) return null;
  return { id: match[1]!, path: `${match[2] ?? "/"}${search === undefined ? "" : `?${search}`}` };
}

export class Gateway {
  readonly #db: Db;
  readonly #sandboxes: Sandboxes;

  constructor(db: Db, sandboxes: Sandboxes) {
    this.#db = db;
    this.#sandboxes = sandboxes;
  }

  /** The sandbox a request may reach, or null. An unknown sandbox and a wrong token answer alike. */
  #authorize(request: IncomingMessage, id: string): Sandbox | null {
    const sandbox = this.#db.sandboxById(id);
    const token = bearer(request);
    // Compare even without a sandbox, so timing does not tell which IDs exist.
    const ok = sameSecret(token, sandbox?.coreToken ?? "no such sandbox");
    return sandbox && token && ok ? sandbox : null;
  }

  #headers(request: IncomingMessage, address: CoreAddress): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(request.headers)) if (value !== undefined && !HOP.has(name)) headers[name] = value;
    // This site's own sign-in cookie stays here: agents in a sandbox can read what reaches its Core.
    if (typeof headers.cookie === "string") {
      const kept = headers.cookie.split(";").map((part) => part.trim()).filter((part) => part && !/^(__Host-)?session=/.test(part));
      if (kept.length) headers.cookie = kept.join("; ");
      else delete headers.cookie;
    }
    headers.host = `${address.host}:${address.port}`;
    return headers;
  }

  async handle(request: IncomingMessage, response: ServerResponse, target: { id: string; path: string }): Promise<void> {
    const sandbox = this.#authorize(request, target.id);
    if (!sandbox) return sendJson(response, 401, { error: "Unauthorized" });
    const done = this.#sandboxes.use(sandbox);
    response.once("close", done);
    let address: CoreAddress;
    try {
      address = (await this.#sandboxes.address(sandbox, true))!;
    } catch (error) {
      return sendJson(response, 503, { error: `This sandbox could not start: ${error instanceof Error ? error.message : String(error)}` });
    }
    // A body can be sent only once, so only requests without one are tried again after a wake.
    const retriable = request.method === "GET" || request.method === "HEAD";
    const forward = (to: CoreAddress, again: boolean): void => {
      const upstream = httpRequest({ host: to.host, port: to.port, method: request.method, path: target.path, headers: this.#headers(request, to) }, (answer) => {
        const headers = { ...answer.headers };
        delete headers.connection;
        delete headers["keep-alive"];
        response.writeHead(answer.statusCode ?? 502, headers);
        // Event streams must leave at once, not when a buffer fills.
        response.flushHeaders();
        answer.pipe(response);
        answer.once("error", () => response.destroy());
      });
      upstream.once("error", (error: NodeJS.ErrnoException) => {
        if (response.headersSent) return void response.destroy();
        // The saved port is dead: the container stopped behind our back (a VPS reboot, say). Wake it and try once more.
        if (again && retriable && (error.code === "ECONNREFUSED" || error.code === "ECONNRESET")) {
          this.#sandboxes.lost(sandbox);
          this.#sandboxes.address(sandbox, true).then(
            (fresh) => forward(fresh!, false),
            (failure: unknown) => sendJson(response, 503, { error: `This sandbox could not start: ${failure instanceof Error ? failure.message : String(failure)}` }),
          );
          return;
        }
        if (error.code === "ECONNREFUSED") this.#sandboxes.lost(sandbox);
        sendJson(response, 502, { error: "The sandbox did not answer. Try again." });
      });
      response.once("close", () => upstream.destroy());
      request.pipe(upstream);
    };
    forward(address, true);
  }

  /** WebSocket and other upgrades (terminals): after the same check, the two sockets are joined byte for byte. */
  async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, target: { id: string; path: string }): Promise<void> {
    const refuse = (status: number, text: string) => socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on("error", () => {});
    const sandbox = this.#authorize(request, target.id);
    if (!sandbox) return void refuse(401, "Unauthorized");
    const done = this.#sandboxes.use(sandbox);
    socket.once("close", done);
    let address: CoreAddress;
    try {
      address = (await this.#sandboxes.address(sandbox, true))!;
    } catch {
      return void refuse(503, "Service Unavailable");
    }
    const upstream = connect(address.port, address.host, () => {
      const lines = [`${request.method} ${target.path} HTTP/1.1`];
      for (const [name, value] of Object.entries(this.#headers(request, address))) {
        for (const each of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${each}`);
      }
      lines.push("Connection: Upgrade", `Upgrade: ${request.headers.upgrade ?? "websocket"}`, "", "");
      upstream.write(lines.join("\r\n"));
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.once("error", () => {
      if (!upstream.bytesRead) refuse(502, "Bad Gateway");
      else socket.destroy();
    });
    // The server's sockets stay half-open after the other side hangs up, so a hang-up on either side ends both:
    // otherwise a closed terminal would keep its sandbox awake for ever.
    socket.once("end", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.once("close", () => socket.destroy());
  }
}
