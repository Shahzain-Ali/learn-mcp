// npm run hyperdrive:create
// Creates the step's TWO Hyperdrive configs (step 7), both with query caching
// OFF and logging in as stockroom_app with APP_DB_PASSWORD:
//   learn-mcp-step-12-db             -> the shared database (neondb)
//   learn-mcp-step-12-enterprise-db  -> the enterprise company's own database
// DATABASE_URL must be the step-12 branch's OWNER string to neondb. Both come
// from this terminal only. Prints the ids to put in wrangler.jsonc.
import { spawnSync } from "node:child_process";
import { appConnectionString, databaseOf, onDatabase } from "./lib.ts";

const owner = process.env.DATABASE_URL;
const password = process.env.APP_DB_PASSWORD;
if (!owner || !password) {
  throw new Error("In this terminal, set $env:DATABASE_URL (step-12 owner string) and $env:APP_DB_PASSWORD first. .db.vars is NOT used here, so you can't point production at your dev branch by accident.");
}
const configs = [
  { name: "learn-mcp-step-12-db", database: "shared", binding: "HYPERDRIVE" },
  { name: "learn-mcp-step-12-enterprise-db", database: "enterprise", binding: "HYPERDRIVE_ENTERPRISE" },
] as const;
for (const { name, database, binding } of configs) {
  const target = appConnectionString(onDatabase(owner, database), password);
  console.log(`\nCreating Hyperdrive ${name} (binding ${binding}) -> stockroom_app @ ${databaseOf(target)} (caching disabled)`);
  const result = spawnSync("npx", ["wrangler", "hyperdrive", "create", name, `--connection-string="${target}"`, "--caching-disabled"], {
    stdio: "inherit",
    shell: true,
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
