// Runs a local embedded PostgreSQL server for development when Docker is not available.
// Usage: pnpm db:local  (keeps running; Ctrl+C to stop)
//
// Development only: the credentials are the published local defaults from
// apps/api/.env.example, so the server is pinned to 127.0.0.1. Set
// OPENPRESS_PG_PORT to use a different port (and update DATABASE_URL to match).
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = path.join(root, ".pgdata");
// A cluster is initialised only when PG_VERSION exists. A leftover empty or
// half-created .pgdata directory must be initialised, not started as-is.
const firstRun = !existsSync(path.join(dataDir, "PG_VERSION"));
const port = Number(process.env.OPENPRESS_PG_PORT ?? 5432);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`OPENPRESS_PG_PORT must be a valid port number, got "${process.env.OPENPRESS_PG_PORT}".`);
  process.exit(1);
}

function portInUse(candidate) {
  return new Promise((resolvePromise) => {
    const socket = connect({ host: "127.0.0.1", port: candidate });
    socket.once("connect", () => {
      socket.destroy();
      resolvePromise(true);
    });
    socket.once("error", () => resolvePromise(false));
  });
}

if (await portInUse(port)) {
  console.error(
    `Port ${port} is already in use — another PostgreSQL (Docker Compose?) is probably running. ` +
      `Stop it, or run OPENPRESS_PG_PORT=<free port> pnpm db:local and update DATABASE_URL in apps/api/.env.`,
  );
  process.exit(1);
}

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: "openpress",
  password: "openpress",
  port,
  persistent: true,
  // PostgreSQL refuses to run as root (common in containers/CI); let
  // embedded-postgres create and drop to an unprivileged user there.
  createPostgresUser: typeof process.getuid === "function" && process.getuid() === 0,
  postgresFlags: ["-c", "listen_addresses=127.0.0.1"],
});

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  console.log("Stopping PostgreSQL...");
  try {
    await pg.stop();
  } catch {
    // Already stopped; exiting is still correct.
  }
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  if (firstRun) {
    console.log("Initialising embedded PostgreSQL cluster...");
    await pg.initialise();
  }
  await pg.start();
  if (firstRun) {
    await pg.createDatabase("openpress");
  }
} catch (error) {
  console.error(
    `Embedded PostgreSQL failed to start on port ${port}: ${error instanceof Error ? error.message : error}`,
  );
  console.error(
    "If .pgdata is corrupt or from an incompatible PostgreSQL version, move it aside and retry. " +
      "Alternatively use Docker: docker compose up -d",
  );
  process.exit(1);
}
console.log(
  `PostgreSQL running on 127.0.0.1:${port} (db=openpress user=openpress, local development only). Press Ctrl+C to stop.`,
);
