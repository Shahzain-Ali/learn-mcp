// npm run dev
// Starts `wrangler dev` with BOTH Hyperdrive bindings pointed at your DEV
// branch, as the connector role: HYPERDRIVE at its shared database and
// HYPERDRIVE_ENTERPRISE at its enterprise database. Wrangler reads each local
// connection string from CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<binding>;
// we build them here from .db.vars so the password never goes into
// wrangler.jsonc or .dev.vars.
import { spawn } from "node:child_process";
import { appConnectionString, databaseOf, onDatabase, setting } from "./lib.ts";

const owner = setting("DATABASE_URL");
const password = setting("APP_DB_PASSWORD");
if (!owner || !password) throw new Error("Set DATABASE_URL and APP_DB_PASSWORD in .db.vars first (see .db.vars.example).");

const shared = appConnectionString(onDatabase(owner, "shared"), password);
const enterprise = appConnectionString(onDatabase(owner, "enterprise"), password);
console.log(`HYPERDRIVE            -> stockroom_app @ ${databaseOf(shared)}`);
console.log(`HYPERDRIVE_ENTERPRISE -> stockroom_app @ ${databaseOf(enterprise)}`);
const child = spawn("npx", ["wrangler", "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: true, // finds npx.cmd on Windows
  env: {
    ...process.env,
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: shared,
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE: enterprise,
  },
});
child.on("exit", (code) => process.exit(code ?? 0));
