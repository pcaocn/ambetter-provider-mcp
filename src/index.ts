#!/usr/bin/env node
import { startServer } from "./server.js";

startServer().catch((err: unknown) => {
  console.error(`[ambetter-mcp] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
