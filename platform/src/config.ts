// Everything the platform reads from its environment. Nothing else reads process.env.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type SignupMode = "open" | "invite" | "closed";

export type Config = {
  /** The public origin people and the desktop app use, like https://agents.example.com. */
  url: string;
  listen: { host: string; port: number };
  dataDir: string;
  brand: string;
  signup: SignupMode;
  inviteCode: string | null;
  /** The VPS service (gui/apps/vps) that runs the sandboxes' containers. */
  vps: { url: string; token: string };
  sandboxImage: string;
  /** Where a started sandbox's Core port is reachable from this process. */
  sandboxHost: string;
  /** What a sandbox's Core calls to save history: an https URL, or loopback in tests (Core's own rule). */
  coreApiUrl: string;
  /** "platform": Core saves history here. "local": it stays on the sandbox's disk only. */
  history: "platform" | "local";
  idleMs: number;
  /** Signs upload links and form tokens. Kept in the data folder, never in the database. */
  secret: Buffer;
};

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;

function origin(name: string, value: string): string {
  const trimmed = value.trim().replace(/\/$/, "");
  if (!URL.canParse(trimmed) || new URL(trimmed).origin !== trimmed || !(trimmed.startsWith("https://") || LOOPBACK.test(trimmed))) {
    throw new Error(`${name} must be an https:// origin without a path, like https://agents.example.com (http://127.0.0.1:PORT for development).`);
  }
  return trimmed;
}

function loadSecret(dataDir: string): Buffer {
  const path = join(dataDir, "secret.key");
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  const secret = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
  if (secret.length !== 32) throw new Error(`${path} is not a 32-byte key. Delete it to make a new one; open sign-ins and upload links then end.`);
  return secret;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required.`);
    return value;
  };
  const url = origin("PLATFORM_URL", need("PLATFORM_URL"));
  const [host = "127.0.0.1", port = "8080"] = (env.PLATFORM_LISTEN?.trim() || "127.0.0.1:8080").split(":");
  if (!/^\d{1,5}$/.test(port)) throw new Error("PLATFORM_LISTEN must be HOST:PORT.");

  const signup = (env.PLATFORM_SIGNUP?.trim() || "invite") as SignupMode;
  if (!["open", "invite", "closed"].includes(signup)) throw new Error("PLATFORM_SIGNUP must be open, invite or closed.");
  const inviteCode = env.PLATFORM_INVITE_CODE?.trim() || null;
  if (signup === "invite" && (!inviteCode || inviteCode.length < 12)) {
    throw new Error("PLATFORM_SIGNUP=invite needs PLATFORM_INVITE_CODE of at least 12 characters. Each account gets its own sandbox, so sign-up is never open by default.");
  }

  const vpsToken = need("PLATFORM_VPS_TOKEN");
  if (!/^[a-f0-9]{64}$/.test(vpsToken)) throw new Error("PLATFORM_VPS_TOKEN must be the VPS service's token: 64 lowercase hex characters.");
  const vpsUrl = (env.PLATFORM_VPS_URL?.trim() || "http://127.0.0.1:9850").replace(/\/$/, "");
  if (!URL.canParse(vpsUrl)) throw new Error("PLATFORM_VPS_URL must be a URL.");

  const history = (env.PLATFORM_HISTORY?.trim() || "platform") as Config["history"];
  if (!["platform", "local"].includes(history)) throw new Error("PLATFORM_HISTORY must be platform or local.");
  const coreApiUrl = (env.PLATFORM_CORE_API_URL?.trim() || `${url}/api/core`).replace(/\/$/, "");
  if (history === "platform" && !(coreApiUrl.startsWith("https://") || /^http:\/\/(127\.0\.0\.1|localhost):/.test(coreApiUrl))) {
    throw new Error("PLATFORM_CORE_API_URL must be https:// (Core refuses anything else but loopback).");
  }

  const idleMinutes = Number(env.PLATFORM_IDLE_MINUTES?.trim() || "30");
  if (!Number.isFinite(idleMinutes) || idleMinutes < 1) throw new Error("PLATFORM_IDLE_MINUTES must be 1 or more.");

  const dataDir = resolve(env.PLATFORM_DATA_DIR?.trim() || "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);

  return {
    url,
    listen: { host, port: Number(port) },
    dataDir,
    brand: env.PLATFORM_BRAND?.trim() || "Cloud Agents",
    signup,
    inviteCode,
    vps: { url: vpsUrl, token: vpsToken },
    sandboxImage: env.PLATFORM_SANDBOX_IMAGE?.trim() || "cloudagents/sandbox:latest",
    sandboxHost: env.PLATFORM_SANDBOX_HOST?.trim() || "127.0.0.1",
    coreApiUrl,
    history,
    idleMs: idleMinutes * 60_000,
    secret: loadSecret(dataDir),
  };
}
