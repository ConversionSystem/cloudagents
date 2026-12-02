# Platform

The hosted side that the desktop app (`gui/`) and Core (`core/`) expect but this repository did not include: accounts, a cloud sandbox per account, a gateway to it, and saved history. It is a first version; [what it leaves out](#what-is-not-here-yet) is listed below.

It is one Node.js service with no runtime dependencies. It uses the two open parts unchanged:

- **Core** runs the agents inside each sandbox.
- **The VPS service** (`gui/apps/vps`) runs each sandbox as a Docker container. The platform drives it over its HTTP API and never touches Docker itself.

```
desktop app ──HTTPS──▶ platform ──▶ VPS service ──▶ Docker ──▶ sandbox (Core + agent CLIs)
                         │  ▲                                     │
                         │  └────────── saved history ◀───────────┘
                         └── /c/<sandbox>/… gateway ──▶ the sandbox's Core
```

## What it does

| Part | What happens |
| --- | --- |
| Accounts | Email and password sign-up (invite code by default), sign-in, sign-out. |
| Desktop sign-in | The app opens `/desktop`; the person confirms; the app receives its account and its sandbox's address and token. This is the app's own sign-in flow, so the app needs no change: start it with `CLOUDROOM_WEBSITE_URL` set to this platform's address. |
| Sandboxes | One container per account, created at first use from the sandbox image. Its Core gets its own token and settings. |
| Wake and sleep | A request for a sleeping sandbox starts it and waits for Core. A sandbox unused for 30 minutes is stopped, but only if Core says no agent, transfer or background job is running. Files and logins in the sandbox survive sleep. |
| Gateway | `https://<platform>/c/<sandbox>/…` forwards to that sandbox's Core, including live event streams and terminals. Only a request with that sandbox's token gets through. |
| Saved history | Core saves each session's records here as gzip files. A sandbox that is lost and recreated reads its sessions back. |

## Run it on one server

You need an Ubuntu 24.04 server with Docker, Node.js 24 and pnpm, a domain name pointing at it, and this repository checked out at `/opt/cloudagents`. The files in [`deploy/`](deploy/) are starting points; they have not been run on a real server yet.

1. **Build the sandbox image** (compiles Core; takes several minutes):

   ```sh
   cd /opt/cloudagents
   docker build -f platform/sandbox/Dockerfile -t cloudagents/sandbox:latest .
   ```

2. **Build and configure the VPS service:**

   ```sh
   cd /opt/cloudagents/gui
   pnpm install --frozen-lockfile --ignore-scripts --filter "@cloudroom/vps..." --filter "."
   (cd apps/vps && pnpm build)
   sudo install -d -m 0700 /var/lib/cloudagents-vps
   TOKEN=$(openssl rand -hex 32)
   printf '{"token":"%s","name":"main","relay":"http://127.0.0.1:1"}' "$TOKEN" | sudo install -m 0600 /dev/stdin /var/lib/cloudagents-vps/config.json
   ```

   Keep `$TOKEN` for the next step. `relay` is unused: the unit sets `NO_TUNNEL=1` because the platform runs on the same server.

3. **Configure the platform:** copy [`deploy/platform.env.example`](deploy/platform.env.example) to `/etc/cloudagents/platform.env`, set your address, an invite code and the VPS token, and make it readable only by the `cloudagents` account. Create that account and its data folder:

   ```sh
   sudo useradd --system --user-group --home-dir /var/lib/cloudagents --create-home --shell /usr/sbin/nologin cloudagents
   sudo chmod 0700 /var/lib/cloudagents
   ```

4. **Start both services** with the two units in `deploy/`, and put [Caddy](deploy/Caddyfile) (or any HTTPS proxy that does not buffer responses) in front of port 8080.

5. **Connect:** open the site, create an account with the invite code, then start the desktop app with `CLOUDROOM_WEBSITE_URL=https://your-address` and choose Sign in.

Back up `/var/lib/cloudagents`: it holds the accounts, each sandbox's token, and all saved history.

## Settings

All settings are environment variables; [`deploy/platform.env.example`](deploy/platform.env.example) explains each. `PLATFORM_URL`, `PLATFORM_VPS_TOKEN` and (with invite sign-up) `PLATFORM_INVITE_CODE` are required.

## Develop and test

Node.js 22.18 or newer runs the TypeScript directly; there is no build step.

```sh
cd platform
npm install            # the type checker only
npm run typecheck
npm test
```

`npm test` runs three groups:

- **`platform.test.ts`**: everything against in-process stand-ins. Always runs.
- **`core.e2e.test.ts`**: the platform against the real Core binary, with Core's own Codex fixture as the agent. Runs when Core is built (`cargo build --locked` in `core/`).
- **`docker.e2e.test.ts`**: real containers through the VPS service. Needs Docker, the built VPS service and the sandbox image, and runs only with `PLATFORM_DOCKER_E2E=1`.

## Security notes

- **One sandbox per account, never shared.** Agents have sudo inside their container and run without approval prompts, so the container is the boundary. Everything in a sandbox, including the agent logins stored there, is readable by that account's agents. Docker's default isolation is weaker than a virtual machine; do not give accounts to people you would not give a shell on that server's containers.
- **Core's token is the key to a sandbox.** The platform stores it in its database (file mode 0600) because the app, the gateway and the history calls all need it. Protect and back up the data folder accordingly.
- **Sandbox ports are published on the server's loopback only**, so the gateway is the one way in from outside.
- **Sign-up is by invite unless you change it**, because every account costs compute.
- Passwords are hashed with scrypt; sign-in tries are limited per address and email; forms carry a per-session token.

## What is not here yet

Compared with the hosted product the app was written for:

- One sandbox per **account**, not per thread. The app runs in its "cloud VM" mode, so the hosted-only features do not appear: per-thread sandboxes, cloud loops, cross-sandbox child threads, teams, Director, GPU rental, computer use, phone access through a relay.
- No billing, credits or usage metering.
- No password reset, email verification, or Google/GitHub sign-in. There is no admin page; accounts are managed in the database.
- No way to rotate a sandbox's token or delete an account from the web pages.
- History is stored on the server's disk, not object storage.
- One server. Sandboxes on other machines would use the VPS service's relay, which is not set up here.
- The sandbox image ships Claude Code only. Add other agent CLIs to `sandbox/Dockerfile` as you need them.

The names `cloudroom` and `CLOUDROOM_*` remain where Core and the app define them (environment variables, paths, the `/cloudroom/return` callback). They are interfaces of the upstream code, not branding of this service.
