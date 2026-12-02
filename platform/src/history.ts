// Saved history: the calls a sandbox's Core makes under CLOUDROOM_API_URL (core/src/session/history.rs,
// core/tests/fake_api.py). Core asks for upload links, writes each batch of records as one gzip JSONL file, and reads
// records back when it restores a session. Files live under <data>/history/<store>/<session>/; object storage can
// replace this folder later without changing what Core sees.
import { createHmac } from "node:crypto";
import { link, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { sameSecret } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Db, Sandbox } from "./db.ts";
import { bearer, HttpError, isRecord, readBody, readJson, sendEmpty, sendJson } from "./http.ts";

const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const STORE = /^[a-f0-9]{20}$/;
const FILE = /^(\d{20})-(\d{20})\.jsonl\.gz$/;
const LINK_MS = 10 * 60_000;
const MAX_FILE = 64 * 1024 * 1024;
/** What one file may unpack to when read back: well above Core's largest batch, far below this server's memory. */
const MAX_UNPACKED = 256 * 1024 * 1024;
const MAX_PAGE = 1000;
/** A page's records together stay under this, so one answer never grows without bound. */
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
const pad = (sequence: number) => String(sequence).padStart(20, "0");

type Stored = { sequence: number; [key: string]: unknown };

export class History {
  readonly #db: Db;
  readonly #config: Config;
  readonly #root: string;

  constructor(db: Db, config: Config) {
    this.#db = db;
    this.#config = config;
    this.#root = join(config.dataDir, "history");
  }

  /** The sandbox whose Core is calling: its token, and the store name it was given. */
  #caller(request: IncomingMessage): Sandbox {
    const store = request.headers["x-cloudroom-store"];
    const sandbox = typeof store === "string" && STORE.test(store) ? this.#db.sandboxById(store) : null;
    const token = bearer(request);
    if (!sameSecret(token, sandbox?.coreToken ?? "no such store") || !sandbox || !token) throw new HttpError(401, "This Core is not signed in to this platform.");
    return sandbox;
  }

  #sign(key: string, expires: number): string {
    return createHmac("sha256", this.#config.secret).update(`upload ${key} ${expires}`).digest("hex");
  }

  /** Routes /api/core/<call>. */
  async api(request: IncomingMessage, response: ServerResponse, call: string, query: URLSearchParams): Promise<void> {
    const sandbox = this.#caller(request);
    if (request.method === "GET" && call === "records") {
      const session = query.get("session") ?? "";
      if (!SESSION.test(session)) throw new HttpError(400, "A session is required.");
      const after = Number(query.get("after") ?? 0), limit = Math.min(Number(query.get("limit") ?? MAX_PAGE), MAX_PAGE);
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new HttpError(400, "after and limit must be whole numbers.");
      return sendJson(response, 200, await this.records(sandbox.id, session, after, limit));
    }
    if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
    const body = await readJson(request, 8 * 1024 * 1024);
    if (call === "uploads") {
      const chunks = isRecord(body) && Array.isArray(body.chunks) ? body.chunks : null;
      if (!chunks || chunks.length > 1000) throw new HttpError(400, "chunks are required.");
      const expires = Date.now() + LINK_MS;
      const uploads = chunks.map((chunk: unknown) => {
        if (!isRecord(chunk) || typeof chunk.session !== "string" || !SESSION.test(chunk.session)) throw new HttpError(400, "Each chunk names its session.");
        const { first, last } = chunk;
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || (first as number) < 0 || (last as number) < (first as number)) throw new HttpError(400, "Each chunk needs its first and last sequence.");
        const key = `${sandbox.id}/${chunk.session}/${pad(first as number)}-${pad(last as number)}.jsonl.gz`;
        return { url: `${this.#filesBase()}/files/${key}?expires=${expires}&signature=${this.#sign(key, expires)}` };
      });
      return sendJson(response, 200, { uploads });
    }
    if (call === "diagnostics") {
      const items = Array.isArray(body) ? body : [];
      this.#db.saveDiagnostics(sandbox.id, items.slice(0, 1000).map((item) => JSON.stringify(item)));
      return sendJson(response, 200, { saved: items.length });
    }
    if (call === "report") {
      this.#db.saveReport(sandbox.id, JSON.stringify(body));
      return sendJson(response, 200, { sent: true });
    }
    if (call === "thread") {
      // Core reports each session's turn state and switches here. One sandbox per account means there is no other
      // sandbox to hand a thread to, so every report applies.
      if (!isRecord(body) || typeof body.session !== "string" || !SESSION.test(body.session)) throw new HttpError(400, "A session is required.");
      this.#db.saveThread(sandbox.id, body.session, JSON.stringify(body));
      return sendJson(response, 200, { applied: true });
    }
    // Automations, cross-sandbox children, teams, GPUs and the rest of the hosted product are not built here yet.
    // A 404 is a refusal Core takes as final (it retries 5xx for as long as 30 minutes), and its text reaches the
    // agent that asked.
    throw new HttpError(404, `This platform does not offer "${call}" yet.`);
  }

  /** Upload links point back at this server, at the address sandboxes use to reach it. */
  #filesBase(): string {
    return this.#config.coreApiUrl.replace(/\/api\/core$/, "");
  }

  /** PUT /files/<store>/<session>/<first>-<last>.jsonl.gz with a signed link. Never replaces a file. */
  async put(request: IncomingMessage, response: ServerResponse, key: string, query: URLSearchParams): Promise<void> {
    const [store = "", session = "", file = "", ...rest] = key.split("/");
    if (rest.length || !STORE.test(store) || !SESSION.test(session) || !FILE.test(file)) throw new HttpError(404, "Not found.");
    const expires = Number(query.get("expires"));
    if (!Number.isSafeInteger(expires) || expires < Date.now() || !sameSecret(query.get("signature") ?? "", this.#sign(key, expires))) throw new HttpError(403, "This upload link is not valid any more.");
    if (request.method !== "PUT") throw new HttpError(405, "Method not allowed.");
    const data = await readBody(request, MAX_FILE);
    const folder = join(this.#root, store, session);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    // Written under a temporary name, then linked into place: the link fails if the file exists, so a file that is
    // there is always whole and is never overwritten.
    const temporary = join(folder, `.${file}.${process.pid}.${Date.now()}.tmp`);
    await writeFile(temporary, data, { mode: 0o600, flush: true });
    try {
      await link(temporary, join(folder, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return sendEmpty(response, 412);
      throw error;
    } finally {
      await unlink(temporary).catch(() => {});
    }
    sendEmpty(response, 200);
  }

  /** A session's saved records after `after`, oldest first, each sequence once. */
  async records(store: string, session: string, after: number, limit: number): Promise<{ records: Stored[]; more: boolean }> {
    const folder = join(this.#root, store, session);
    const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => FILE.test(name)).sort();
    const found = new Map<number, Stored>();
    let bytes = 0, highest = 0;
    for (const name of names) {
      const [, first = "0", last = "0"] = FILE.exec(name) ?? [];
      if (Number(last) <= after) continue;
      // Files are in sequence order, so once a page is full, later files can only hold later records.
      if (found.size > limit && Number(first) > highest) break;
      const text = gunzipSync(await readFile(join(folder, name)), { maxOutputLength: MAX_UNPACKED }).toString("utf8");
      for (const line of text.split("\n")) {
        if (!line) continue;
        const record = JSON.parse(line) as Stored;
        if (record.sequence > after && !found.has(record.sequence)) {
          found.set(record.sequence, record);
          highest = Math.max(highest, record.sequence);
        }
      }
    }
    const ordered = [...found.keys()].sort((a, b) => a - b);
    const records: Stored[] = [];
    for (const sequence of ordered) {
      if (records.length >= limit) break;
      const record = found.get(sequence)!;
      bytes += JSON.stringify(record).length;
      if (records.length && bytes > MAX_PAGE_BYTES) break;
      records.push(record);
    }
    return { records, more: records.length < ordered.length };
  }
}
