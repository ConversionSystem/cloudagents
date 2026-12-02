// The platform's few web pages. Plain HTML from the server: no client script, so the content policy allows none.
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { SandboxState } from "./db.ts";

const escape = (text: string): string => text.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);

const STYLE = `
:root{--ground:#f6f5f1;--card:#fff;--ink:#16181d;--muted:#5d6370;--line:#dedcd5;--accent:#1f4fd8;--on-accent:#fff;--good:#1a7f4b;--warn:#a15c00;--bad:#b3261e}
@media(prefers-color-scheme:dark){:root{--ground:#101216;--card:#181b21;--ink:#eceef2;--muted:#9aa1ae;--line:#2a2e37;--accent:#8fb0ff;--on-accent:#0d1220;--good:#5fd39a;--warn:#f0b35a;--bad:#ff8a80}}
*{box-sizing:border-box}
body{margin:0;min-height:100svh;background:var(--ground);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;max-width:760px;margin:0 auto;padding:24px 16px}
.brand{font-weight:700;font-size:18px;letter-spacing:-.2px;color:inherit;text-decoration:none}
main{max-width:760px;margin:0 auto;padding:8px 16px 64px}
.narrow{max-width:440px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px;margin:0 0 16px}
h1{font-size:clamp(26px,5vw,34px);line-height:1.15;letter-spacing:-.6px;margin:8px 0 12px;text-wrap:balance}
h2{font-size:18px;margin:0 0 8px}
p{margin:0 0 12px;color:var(--muted)}
p.plain{color:var(--ink)}
label{display:block;font-size:14px;font-weight:600;margin:14px 0 6px}
input{width:100%;padding:11px 12px;font:inherit;color:inherit;background:var(--ground);border:1px solid var(--line);border-radius:8px}
input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button,.button{display:inline-block;padding:11px 18px;font:inherit;font-weight:600;color:var(--on-accent);background:var(--accent);border:1px solid var(--accent);border-radius:8px;cursor:pointer;text-decoration:none}
button.quiet,.button.quiet{color:var(--ink);background:transparent;border-color:var(--line)}
form.inline{display:inline}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:16px}
.notice{border-left:3px solid var(--bad);padding:8px 12px;margin:0 0 16px;background:var(--card);color:var(--ink);border-radius:0 8px 8px 0}
.state{display:inline-flex;align-items:center;gap:8px;font-weight:600}
.dot{width:10px;height:10px;border-radius:50%;background:var(--muted)}
.running .dot{background:var(--good)}.failed .dot{background:var(--bad)}.asleep .dot,.new .dot{background:var(--warn)}
code,pre{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
pre{margin:8px 0 0;padding:12px;background:var(--ground);border:1px solid var(--line);border-radius:8px;overflow-x:auto}
ol{margin:0;padding-left:20px;color:var(--muted)}li{margin:0 0 8px}
a{color:var(--accent)}
.fine{font-size:13px}
`;

export function sendPage(response: ServerResponse, status: number, brand: string, title: string, body: string, account: { email: string; formToken: string } | null = null): void {
  const nonce = randomBytes(16).toString("hex");
  const menu = account
    ? `<form class="inline" method="post" action="/logout"><input type="hidden" name="form_token" value="${account.formToken}"><button class="quiet" type="submit">Sign out</button></form>`
    : "";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${escape(title)} | ${escape(brand)}</title><style nonce="${nonce}">${STYLE}</style></head>
<body><header><a class="brand" href="/">${escape(brand)}</a>${menu}</header><main>${body}</main></body></html>`;
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self' http://127.0.0.1:*; frame-ancestors 'none'`,
  });
  response.end(html);
}

const notice = (message: string | null): string => (message ? `<p class="notice" role="alert">${escape(message)}</p>` : "");
const hidden = (fields: Record<string, string>): string => Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`).join("");

export function homePage(brand: string, signupOpen: boolean): string {
  return `<div class="card"><h1>Coding agents that keep working in the cloud</h1>
<p>${escape(brand)} gives your account its own cloud sandbox. Start an agent from the desktop app, close your laptop, and the work carries on. The sandbox sleeps when nothing is running and wakes when you come back.</p>
<div class="row"><a class="button" href="/login">Sign in</a>${signupOpen ? '<a class="button quiet" href="/signup">Create an account</a>' : ""}</div></div>`;
}

export function loginPage(error: string | null, next: string, email = "", signupOpen = true): string {
  return `<div class="narrow"><div class="card"><h1>Sign in</h1>${notice(error)}
<form method="post" action="/login">${hidden({ next })}
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required value="${escape(email)}">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button type="submit">Sign in</button></div></form></div>
${signupOpen ? `<p class="fine">New here? <a href="/signup${next ? `?next=${encodeURIComponent(next)}` : ""}">Create an account</a>.</p>` : ""}</div>`;
}

export function signupPage(error: string | null, next: string, invite: boolean, email = ""): string {
  return `<div class="narrow"><div class="card"><h1>Create an account</h1>${notice(error)}
<form method="post" action="/signup">${hidden({ next })}
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required value="${escape(email)}">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="10" maxlength="200" required>
<p class="fine">At least 10 characters.</p>
${invite ? '<label for="invite">Invite code</label><input id="invite" name="invite" type="text" autocomplete="off" required>' : ""}
<div class="row"><button type="submit">Create account</button></div></form></div>
<p class="fine">Already have an account? <a href="/login${next ? `?next=${encodeURIComponent(next)}` : ""}">Sign in</a>.</p></div>`;
}

const STATE_TEXT: Record<SandboxState, [string, string]> = {
  new: ["Not started yet", "It is created the first time you wake it or start a cloud thread from the app."],
  running: ["Running", "It sleeps by itself once nothing has used it for a while and no agent is working."],
  asleep: ["Asleep", "Your files and history are kept. It wakes when the app needs it."],
  failed: ["Could not start", "Waking it again usually fixes this. If it keeps failing, the message below says why."],
};

const NOTICES: Record<string, string> = {
  busy: "The sandbox is still busy: an agent is working or the app is connected. It was left running.",
  "sleep-failed": "The sandbox could not be stopped just now. Try again in a minute.",
};

export function dashboardPage(input: { url: string; formToken: string; state: SandboxState; lastError: string | null; notice: string | null }): string {
  const [label, help] = STATE_TEXT[input.state];
  const token = hidden({ form_token: input.formToken });
  const action = input.state === "running"
    ? `<form class="inline" method="post" action="/sandbox/sleep">${token}<button class="quiet" type="submit">Put to sleep</button></form>`
    : `<form class="inline" method="post" action="/sandbox/wake">${token}<button type="submit">Wake sandbox</button></form>`;
  return `${notice(NOTICES[input.notice ?? ""] ?? null)}<div class="card"><h2>Your cloud sandbox</h2>
<p class="state ${input.state} plain"><span class="dot" aria-hidden="true"></span>${label}</p><p>${help}</p>
${input.state === "failed" && input.lastError ? `<pre>${escape(input.lastError)}</pre>` : ""}
<div class="row">${action}</div></div>
<div class="card"><h2>Connect the desktop app</h2>
<ol><li>Start the desktop app with this website's address set:<pre>CLOUDROOM_WEBSITE_URL=${escape(input.url)}</pre></li>
<li>In the app, choose <strong>Sign in</strong>. Your browser opens here to confirm.</li>
<li>Sign in to Claude Code from the app's settings. That login is stored in your sandbox.</li></ol></div>`;
}

export function desktopPage(input: { email: string; formToken: string; callback: string; state: string; challenge: string }): string {
  return `<div class="narrow"><div class="card"><h1>Connect the desktop app?</h1>
<p>The desktop app on this computer is asking to use the cloud sandbox of <strong>${escape(input.email)}</strong>.</p>
<p>Only continue if you just chose Sign in in the app. It will be able to run agents and read files in your sandbox.</p>
<form method="post" action="/desktop">${hidden({ form_token: input.formToken, callback: input.callback, state: input.state, challenge: input.challenge })}
<div class="row"><button type="submit">Connect</button><a class="button quiet" href="/">Cancel</a></div></form></div></div>`;
}

export function messagePage(title: string, message: string): string {
  return `<div class="narrow"><div class="card"><h1>${escape(title)}</h1><p>${escape(message)}</p><div class="row"><a class="button quiet" href="/">Back</a></div></div></div>`;
}
