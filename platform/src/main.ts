// Starts the platform: one HTTP server for the pages, the desktop app's sign-in, the gateway and saved history.
// TLS is the job of the reverse proxy in front (deploy/Caddyfile); this listens on loopback by default.
import { createServer } from "node:http";
import { App } from "./app.ts";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { VpsProvider } from "./provider.ts";

let config;
try {
  config = loadConfig();
} catch (error) {
  // A wrong setting: say which, without a stack trace.
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const db = new Db(config.dataDir);
const app = new App(config, db, new VpsProvider(config.vps.url, config.vps.token));

const server = createServer(app.handle);
server.on("upgrade", app.upgrade);
// Event streams stay open for hours; only the headers have a deadline.
server.requestTimeout = 0;
server.headersTimeout = 30_000;
server.keepAliveTimeout = 65_000;

server.listen(config.listen.port, config.listen.host, () => {
  console.log(JSON.stringify({ listening: `${config.listen.host}:${config.listen.port}`, url: config.url, signup: config.signup, history: config.history }));
});
app.sandboxes.startSweeping();
setInterval(() => db.prune(Date.now()), 3_600_000).unref();

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    app.sandboxes.stopSweeping();
    // Sandboxes keep running without the platform; open streams end and the app reconnects.
    server.close(() => {
      void app.sandboxes.settled().then(() => {
        db.close();
        process.exit(0);
      });
    });
    server.closeAllConnections();
    // Terminals are raw sockets the server no longer tracks; don't wait for them.
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
