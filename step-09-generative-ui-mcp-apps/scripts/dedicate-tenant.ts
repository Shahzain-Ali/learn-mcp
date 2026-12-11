// npm run tenant:dedicate -- <company id> --remote   (production: step-09 branch + deployed D1)
// npm run tenant:dedicate -- <company id> --local    (your dev branch + local D1)
//
// Puts ONE company on the dedicated ("enterprise") tier (step 7):
//   1. copies the demo sales into the enterprise database for that company,
//      after checking that database holds no OTHER company (a dedicated
//      database serves exactly one company);
//   2. records the company in the tenants table in D1, so the tenant router
//      sends its queries to HYPERDRIVE_ENTERPRISE from its next call on.
// For a NEW company. Moving an existing shared company would also mean copying
// its real rows and deleting them from the shared database; not done here.
//
// --remote reads DATABASE_URL from THIS TERMINAL only (the step-09 owner
// string), never from .db.vars, so production can't be pointed at dev by accident.
import { spawnSync } from "node:child_process";
import { Client } from "pg";
import { databaseOf, onDatabase, setting } from "./lib.ts";
import { copyDemoData, DEMO_ORG } from "./seed.ts";

const [orgId, flag] = process.argv.slice(2);
if (!orgId || (flag !== "--remote" && flag !== "--local")) {
  throw new Error("Usage: npm run tenant:dedicate -- <company id> --remote|--local");
}
const where: "--remote" | "--local" = flag;
// Company ids are Better Auth ids: letters, digits, - and _. Checked because it goes into a SQL command below.
if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) throw new Error("That doesn't look like a company id.");

const ownerUrl = where === "--remote" ? process.env.DATABASE_URL : setting("DATABASE_URL");
if (!ownerUrl) throw new Error(where === "--remote" ? "Set $env:DATABASE_URL (step-09 owner string) in this terminal first." : "Set DATABASE_URL in .db.vars first.");

const target = onDatabase(ownerUrl, "enterprise");
console.log(`1. Enterprise database: ${databaseOf(target)}`);
const client = new Client({ connectionString: target });
client.on("error", (error) => console.error("Database connection error:", error.message));
await client.connect();
try {
  // As the owner (BYPASSRLS on Neon), so this sees every company's rows.
  const { rows } = await client.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders WHERE org_id NOT IN ($1, $2)", [DEMO_ORG, orgId]);
  if (rows.length > 0) throw new Error(`The enterprise database already holds ${rows.length} other company(ies). A dedicated database serves one company only.`);
  console.log(`   Copied ${await copyDemoData(client, orgId)} demo rows into company ${orgId}.`);
} finally {
  await client.end();
}

console.log(`2. Registering ${orgId} as dedicated in D1 (${where.slice(2)})`);
const sql =
  `INSERT INTO tenants (org_id, tier, database) VALUES ('${orgId}', 'dedicated', 'enterprise') ` +
  `ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', database = 'enterprise'`;
const result = spawnSync("npx", ["wrangler", "d1", "execute", "learn-mcp-step-09-auth", where, `--command="${sql}"`], {
  stdio: "inherit",
  shell: true, // finds npx.cmd on Windows
});
process.exit(result.status ?? 1);
