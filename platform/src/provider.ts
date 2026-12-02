// Where sandboxes run. The one real provider is the VPS service in gui/apps/vps: it owns the Docker socket, and this
// process only speaks its HTTP API, so the platform itself never needs Docker rights.

export type ContainerStatus = "running" | "stopped" | "missing";
export type ExecResult = { exitCode: number | null; stdout: string | null; timedOut: boolean };
export type ExecOptions = { sudo?: boolean; detached?: boolean; timeoutMs?: number };

export interface SandboxProvider {
  /** Makes a stopped sandbox from `image`. An existing one is kept. */
  create(name: string, image: string): Promise<{ created: boolean }>;
  status(name: string): Promise<ContainerStatus>;
  /** Starts the sandbox if needed and returns the host port its Core is published on. */
  start(name: string): Promise<number>;
  stop(name: string): Promise<void>;
  remove(name: string): Promise<void>;
  exec(name: string, command: string, options?: ExecOptions): Promise<ExecResult>;
  /** Writes files as root, mode 0600. */
  writeFiles(name: string, files: { path: string; content: Buffer }[]): Promise<void>;
}

export class ProviderError extends Error {}

export class VpsProvider implements SandboxProvider {
  readonly #url: string;
  readonly #token: string;

  constructor(url: string, token: string) {
    this.#url = url;
    this.#token = token;
  }

  async #call(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.#url}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.#token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ProviderError(`The VPS service did not answer (${error instanceof Error ? error.message : String(error)}).`);
    }
    const value = (await response.json().catch(() => null)) as { error?: unknown } | null;
    if (!response.ok) throw new ProviderError(`The VPS service refused ${method} ${path.split("?")[0]}: ${typeof value?.error === "string" ? value.error : `HTTP ${response.status}`}`);
    return value;
  }

  async create(name: string, image: string): Promise<{ created: boolean }> {
    // The very first create may wait for the image to download.
    const result = (await this.#call("PUT", `/sandboxes/${name}`, { image }, 15 * 60_000)) as { created?: unknown };
    return { created: result.created === true };
  }

  async status(name: string): Promise<ContainerStatus> {
    const result = (await this.#call("GET", `/sandboxes/${name}`)) as { status?: unknown };
    if (result.status !== "running" && result.status !== "stopped" && result.status !== "missing") throw new ProviderError("The VPS service gave an unknown sandbox status.");
    return result.status;
  }

  async start(name: string): Promise<number> {
    const result = (await this.#call("POST", `/sandboxes/${name}/start`)) as { port?: unknown };
    if (typeof result.port !== "number" || !Number.isInteger(result.port) || result.port < 1 || result.port > 65_535) throw new ProviderError("The VPS service gave no port for the sandbox.");
    return result.port;
  }

  async stop(name: string): Promise<void> {
    await this.#call("POST", `/sandboxes/${name}/stop`);
  }

  async remove(name: string): Promise<void> {
    await this.#call("DELETE", `/sandboxes/${name}`);
  }

  async exec(name: string, command: string, options: ExecOptions = {}): Promise<ExecResult> {
    return (await this.#call("POST", `/sandboxes/${name}/exec`, { command, ...options }, (options.timeoutMs ?? 30_000) + 15_000)) as ExecResult;
  }

  async writeFiles(name: string, files: { path: string; content: Buffer }[]): Promise<void> {
    await this.#call("POST", `/sandboxes/${name}/files`, { files: files.map((file) => ({ path: file.path, content: file.content.toString("base64") })) });
  }
}
