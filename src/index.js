require("dotenv").config();

const app = require("./app");
const { CLIENT_ORIGINS } = require("./config/env");

const PORT = Number(process.env.PORT) || 3000;

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`City Insight API listening on port ${PORT}`);
  console.log(`CORS allowlist: ${CLIENT_ORIGINS.join(", ")}`);
});

server.on("error", (err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});

/**
 * Render sends SIGTERM on deploys and when a free instance spins down.
 * Stop accepting connections, let in-flight requests finish, then exit
 * (forced after 10s so a hung request can't block the shutdown).
 */
function shutdown(signal) {
  console.log(`${signal} received, shutting down…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
  process.exit(1);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  process.exit(1);
});
