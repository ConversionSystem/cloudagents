// The platform's own records, in one SQLite file. History itself is files (history.ts), not rows.
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Account = { id: string; email: string; passwordHash: string; createdAt: number };
export type SandboxState = "new" | "running" | "asleep" | "failed";
export type Sandbox = {
  id: string;
  accountId: string;
  /** The container's name on the VPS service: room-<id>. */
  name: string;
  /** Core's API token. The desktop app gets it at sign-in; the gateway and the history API check it. */
  coreToken: string;
  state: SandboxState;
  port: number | null;
  lastActiveAt: number;
  lastError: string | null;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS handoffs (
  code_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  challenge TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS sandboxes (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE, name TEXT NOT NULL UNIQUE,
  core_token TEXT NOT NULL, state TEXT NOT NULL, port INTEGER, last_active_at INTEGER NOT NULL, last_error TEXT);
CREATE TABLE IF NOT EXISTS threads (
  store TEXT NOT NULL, session TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (store, session));
CREATE TABLE IF NOT EXISTS diagnostics (
  id INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS diagnostics_at ON diagnostics (at);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
`;

type Row = Record<string, string | number | null>;

const account = (row: Row | undefined): Account | null =>
  row ? { id: String(row.id), email: String(row.email), passwordHash: String(row.password_hash), createdAt: Number(row.created_at) } : null;

const sandbox = (row: Row | undefined): Sandbox | null =>
  row
    ? {
        id: String(row.id),
        accountId: String(row.account_id),
        name: String(row.name),
        coreToken: String(row.core_token),
        state: String(row.state) as SandboxState,
        port: row.port === null ? null : Number(row.port),
        lastActiveAt: Number(row.last_active_at),
        lastError: row.last_error === null ? null : String(row.last_error),
      }
    : null;

export class Db {
  readonly #db: DatabaseSync;

  constructor(dataDir: string | null) {
    const path = dataDir === null ? ":memory:" : join(dataDir, "platform.db");
    this.#db = new DatabaseSync(path);
    // The file holds each sandbox's Core token, so only this account may read it.
    if (dataDir !== null) chmodSync(path, 0o600);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  #one(sql: string, ...values: (string | number | null)[]): Row | undefined {
    return this.#db.prepare(sql).get(...values) as Row | undefined;
  }

  #all(sql: string, ...values: (string | number | null)[]): Row[] {
    return this.#db.prepare(sql).all(...values) as Row[];
  }

  #run(sql: string, ...values: (string | number | null)[]): number {
    return Number(this.#db.prepare(sql).run(...values).changes);
  }

  // Accounts
  /** Null when the email is taken. */
  createAccount(id: string, email: string, passwordHash: string): Account | null {
    try {
      this.#run("INSERT INTO accounts (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)", id, email, passwordHash, Date.now());
    } catch (error) {
      if (String(error).includes("UNIQUE")) return null;
      throw error;
    }
    return this.accountById(id);
  }
  accountByEmail(email: string): Account | null {
    return account(this.#one("SELECT * FROM accounts WHERE email = ?", email));
  }
  accountById(id: string): Account | null {
    return account(this.#one("SELECT * FROM accounts WHERE id = ?", id));
  }

  // Browser sign-ins
  createWebSession(tokenHash: string, accountId: string, expiresAt: number): void {
    this.#run("INSERT INTO web_sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)", tokenHash, accountId, expiresAt);
  }
  webSessionAccount(tokenHash: string): Account | null {
    return account(
      this.#one("SELECT a.* FROM web_sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ?", tokenHash, Date.now()),
    );
  }
  deleteWebSession(tokenHash: string): void {
    this.#run("DELETE FROM web_sessions WHERE token_hash = ?", tokenHash);
  }

  // Desktop sign-in codes
  createHandoff(codeHash: string, accountId: string, challenge: string, expiresAt: number): void {
    this.#run("INSERT INTO handoffs (code_hash, account_id, challenge, expires_at) VALUES (?, ?, ?, ?)", codeHash, accountId, challenge, expiresAt);
  }
  /** Takes a code once. The update is the claim, so two redeems of one code never both succeed. */
  claimHandoff(codeHash: string): { accountId: string; challenge: string } | null {
    const now = Date.now();
    if (!this.#run("UPDATE handoffs SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?", now, codeHash, now)) return null;
    const row = this.#one("SELECT account_id, challenge FROM handoffs WHERE code_hash = ?", codeHash);
    return row ? { accountId: String(row.account_id), challenge: String(row.challenge) } : null;
  }

  // Sandboxes
  createSandbox(id: string, accountId: string, name: string, coreToken: string): void {
    this.#run(
      "INSERT OR IGNORE INTO sandboxes (id, account_id, name, core_token, state, last_active_at) VALUES (?, ?, ?, ?, 'new', ?)",
      id, accountId, name, coreToken, Date.now(),
    );
  }
  sandboxById(id: string): Sandbox | null {
    return sandbox(this.#one("SELECT * FROM sandboxes WHERE id = ?", id));
  }
  sandboxOfAccount(accountId: string): Sandbox | null {
    return sandbox(this.#one("SELECT * FROM sandboxes WHERE account_id = ?", accountId));
  }
  sandboxesInState(state: SandboxState): Sandbox[] {
    return this.#all("SELECT * FROM sandboxes WHERE state = ?", state).map((row) => sandbox(row)!);
  }
  setSandboxState(id: string, state: SandboxState, port: number | null, error: string | null = null): void {
    this.#run("UPDATE sandboxes SET state = ?, port = ?, last_error = ? WHERE id = ?", state, port, error, id);
  }
  touchSandbox(id: string, at: number): void {
    this.#run("UPDATE sandboxes SET last_active_at = ? WHERE id = ?", at, id);
  }

  // What Cores report besides history
  saveThread(store: string, session: string, data: string): void {
    this.#run(
      "INSERT INTO threads (store, session, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (store, session) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
      store, session, data, Date.now(),
    );
  }
  saveDiagnostics(store: string, items: string[]): void {
    const now = Date.now();
    for (const item of items) this.#run("INSERT INTO diagnostics (store, at, data) VALUES (?, ?, ?)", store, now, item);
  }
  saveReport(store: string, data: string): void {
    this.#run("INSERT INTO reports (store, at, data) VALUES (?, ?, ?)", store, Date.now(), data);
  }
  /** Old rows nobody reads again: diagnostics after a week, spent sign-ins and codes once expired. */
  prune(now: number): void {
    this.#run("DELETE FROM diagnostics WHERE at < ?", now - 7 * 86_400_000);
    this.#run("DELETE FROM web_sessions WHERE expires_at < ?", now);
    this.#run("DELETE FROM handoffs WHERE expires_at < ?", now - 86_400_000);
  }
  count(table: "accounts" | "diagnostics" | "reports" | "threads"): number {
    return Number(this.#one(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0);
  }
}
