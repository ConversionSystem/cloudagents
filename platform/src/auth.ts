// Browser accounts: passwords, the sign-in cookie, form tokens, and a brake on password guessing.
import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Config } from "./config.ts";
import type { Account, Db } from "./db.ts";
import { cookies, HttpError } from "./http.ts";

const SESSION_MS = 30 * 86_400_000;
const SCRYPT = { N: 32_768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

export const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

/** Compares two secrets without leaking where they differ. Hashing first makes the lengths equal. */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password.normalize("NFKC"), salt, 32, SCRYPT, (error, key) => (error ? reject(error) : resolve(key))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${SCRYPT.N}$${salt.toString("hex")}$${(await derive(password, salt)).toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, cost, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || Number(cost) !== SCRYPT.N || !salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  return expected.length === 32 && timingSafeEqual(await derive(password, Buffer.from(salt, "hex")), expected);
}

/** A hash of nothing real, so a sign-in for an unknown email takes as long as one for a known email. */
const decoy = hashPassword(randomBytes(16).toString("hex"));

export class Auth {
  readonly #attempts = new Map<string, { count: number; resetAt: number }>();
  readonly #db: Db;
  readonly #config: Config;
  readonly #secure: boolean;

  constructor(db: Db, config: Config) {
    this.#db = db;
    this.#config = config;
    this.#secure = config.url.startsWith("https://");
  }

  get #cookie(): string {
    // __Host- pins the cookie to this exact host over HTTPS; plain http (development) can't use the prefix.
    return this.#secure ? "__Host-session" : "session";
  }

  async signUp(email: string, password: string, invite: string): Promise<Account> {
    const mode = this.#config.signup;
    if (mode === "closed") throw new HttpError(403, "Sign-up is closed.");
    if (mode === "invite" && !sameSecret(invite, this.#config.inviteCode ?? "")) throw new HttpError(403, "That invite code is not valid.");
    const address = email.trim().toLowerCase();
    if (!EMAIL.test(address)) throw new HttpError(400, "Enter a valid email address.");
    if (password.length < 10 || password.length > 200) throw new HttpError(400, "Use a password of 10 to 200 characters.");
    const created = this.#db.createAccount(randomUUID(), address, await hashPassword(password));
    if (!created) throw new HttpError(409, "An account with that email already exists. Sign in instead.");
    return created;
  }

  async signIn(email: string, password: string, client: string): Promise<Account> {
    const address = email.trim().toLowerCase();
    this.#brake(`${client} ${address}`);
    this.#brake(client, 50);
    const found = this.#db.accountByEmail(address);
    const ok = await verifyPassword(password, found?.passwordHash ?? (await decoy));
    if (!found || !ok) throw new HttpError(401, "That email and password don't match.");
    return found;
  }

  /** At most `limit` tries per key in 15 minutes. In memory: a restart forgets it, which only helps the person. */
  #brake(key: string, limit = 10): void {
    const now = Date.now();
    if (this.#attempts.size > 10_000) for (const [each, entry] of this.#attempts) if (entry.resetAt < now) this.#attempts.delete(each);
    const entry = this.#attempts.get(key);
    if (!entry || entry.resetAt < now) return void this.#attempts.set(key, { count: 1, resetAt: now + 15 * 60_000 });
    entry.count += 1;
    if (entry.count > limit) throw new HttpError(429, "Too many sign-in attempts. Wait 15 minutes and try again.");
  }

  /** Starts a browser sign-in and returns its Set-Cookie header. */
  startSession(accountId: string): string {
    const token = randomBytes(32).toString("hex");
    this.#db.createWebSession(sha256(token), accountId, Date.now() + SESSION_MS);
    return this.#setCookie(token, SESSION_MS / 1000);
  }

  endSession(request: IncomingMessage): string {
    const token = cookies(request).get(this.#cookie);
    if (token) this.#db.deleteWebSession(sha256(token));
    return this.#setCookie("", 0);
  }

  #setCookie(value: string, maxAge: number): string {
    return `${this.#cookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${this.#secure ? "; Secure" : ""}`;
  }

  /** Who the browser is signed in as, and the token its forms must carry. */
  session(request: IncomingMessage): { account: Account; formToken: string } | null {
    const token = cookies(request).get(this.#cookie);
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const account = this.#db.webSessionAccount(sha256(token));
    return account ? { account, formToken: this.#formToken(token) } : null;
  }

  #formToken(sessionToken: string): string {
    return createHmac("sha256", this.#config.secret).update(`form ${sessionToken}`).digest("hex");
  }

  /** A form post must come from this site's own pages: same origin, and for signed-in forms the session's token. */
  checkForm(request: IncomingMessage, form: URLSearchParams, session: { formToken: string } | null): void {
    // Browsers say where a request came from in Sec-Fetch-Site; that is believed first. Origin is the fallback for
    // clients without it (a browser may send "Origin: null" for its own page's form, so it is no proof by itself).
    const site = request.headers["sec-fetch-site"], origin = request.headers.origin;
    const own = site !== undefined ? site === "same-origin" : origin === undefined || origin === this.#config.url;
    if (!own) throw new HttpError(403, "This form was sent from another site.");
    if (session && !sameSecret(form.get("form_token") ?? "", session.formToken)) throw new HttpError(403, "This form expired. Go back, reload the page and try again.");
  }
}
