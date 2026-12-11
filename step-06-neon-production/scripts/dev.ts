// npm run dev
// Starts `wrangler dev` with the HYPERDRIVE binding pointed at your DEV branch,
// as the connector role. Wrangler reads that local connection string from the
// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE environment
// variable; we build it here from .db.vars so the password never goes into
// wrangler.jsonc or .dev.vars.
import { spawn } from "node:child_process";
import { appConnectionString, databaseOf, setting } from "./lib.ts";

const owner = setting("DATABASE_URL");
const password = setting("APP_DB_PASSWORD");
if (!owner || !password) throw new Error("Set DATABASE_URL and APP_DB_PASSWORD in .db.vars first (see .db.vars.example).");

const local = appConnectionString(owner, password);
console.log(`HYPERDRIVE -> stockroom_app @ ${databaseOf(local)}`);
const child = spawn("npx", ["wrangler", "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: true, // finds npx.cmd on Windows
  env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: local },
});
child.on("exit", (code) => process.exit(code ?? 0));
