// npm run hyperdrive:create
// Creates the step's Hyperdrive config, with query caching OFF, pointed at the
// branch in DATABASE_URL (use the step-06 owner string) and logging in as
// stockroom_app with APP_DB_PASSWORD. Both come from this terminal only.
// Prints the id to put in wrangler.jsonc.
import { spawnSync } from "node:child_process";
import { appConnectionString, databaseOf } from "./lib.ts";

const owner = process.env.DATABASE_URL;
const password = process.env.APP_DB_PASSWORD;
if (!owner || !password) {
  throw new Error("In this terminal, set $env:DATABASE_URL (step-06 owner string) and $env:APP_DB_PASSWORD first. .db.vars is NOT used here, so you can't point production at your dev branch by accident.");
}
const target = appConnectionString(owner, password);
console.log(`Creating Hyperdrive learn-mcp-step-06-db -> stockroom_app @ ${databaseOf(target)} (caching disabled)`);
const result = spawnSync(
  "npx",
  ["wrangler", "hyperdrive", "create", "learn-mcp-step-06-db", `--connection-string="${target}"`, "--caching-disabled"],
  { stdio: "inherit", shell: true },
);
process.exit(result.status ?? 1);
