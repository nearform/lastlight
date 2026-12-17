/**
 * Process entry: boot the server (`./server.ts`), shut it down on
 * SIGINT/SIGTERM, and map a boot failure onto an exit code Docker's restart
 * policy understands.
 */
import { startServer } from "./server.js";
import { logger } from "./logging/logger.js";

startServer()
  .then((server) => {
    const shutdown = async () => {
      await server.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  })
  .catch((err) => {
    logger("main").fatal("Fatal error", { err });
    // Exit 78 (EX_CONFIG) to signal Docker restart policy that looping won't help.
    // Common causes: bad PEM, wrong App ID, missing env vars, and any config
    // value the loader rejects ("Invalid config: …").
    const msg = err?.message || "";
    const isConfig = msg.startsWith("Invalid config") ||
      msg.includes("could not be decoded") ||
      msg.includes("not found") ||
      msg.includes("ENOENT") ||
      msg.includes("required");
    process.exit(isConfig ? 78 : 1);
  });
