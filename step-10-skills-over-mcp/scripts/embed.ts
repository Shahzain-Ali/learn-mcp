// npm run embed -- <company id> <standard|premium> --local    (your dev branch + local D1)
// npm run embed -- <company id> <standard|premium> --remote   (production: step-10 branch + deployed D1)
//
// Loads one company's sales policies (policies/<set>/*.md) as one passage per
// rule, each embedded with bge-m3, and embeds the descriptions of the
// company's products. Safe to run again: each document replaces its previous version.
//
//   1. asks D1's tenants table which database the company lives in (shared,
//      or its own dedicated one), exactly as the Worker's tenant router does;
//   2. embeds the rules and descriptions through the Workers AI REST API
//      (WORKERS_AI_API_TOKEN, see scripts/workers-ai.ts);
//   3. writes them as the owner, with the company set for the transaction.
//
// --remote reads DATABASE_URL from THIS TERMINAL only (the step-10 owner
// string), never from .db.vars, so production can't be pointed at dev by accident.
import { spawnSync } from "node:child_process";
import { Client } from "pg";
import { databaseOf, onDatabase, setting, TENANT_DATABASES, type TenantDatabase } from "./lib.ts";
import { embedProducts, loadPolicies, policyFiles } from "./policy-loader.ts";
import { embedderFromArgs } from "./workers-ai.ts";

const AUTH_DB = "learn-mcp-step-10-auth";

/** Which business database the company is in, from D1's tenants table (no row = shared). */
function databaseOfCompany(orgId: string, where: "--local" | "--remote"): TenantDatabase {
  const sql = `SELECT database FROM tenants WHERE org_id = '${orgId}'`; // orgId is checked below: letters, digits, - and _ only
  const result = spawnSync("npx", ["wrangler", "d1", "execute", AUTH_DB, where, "--json", `--command="${sql}"`], { encoding: "utf8", shell: true });
  if (result.status !== 0) throw new Error(`wrangler d1 execute failed:\n${result.stderr}`);
  const rows = (JSON.parse(result.stdout) as { results: { database: string }[] }[])[0]?.results ?? [];
  const database = rows[0]?.database ?? "shared";
  if (!Object.hasOwn(TENANT_DATABASES, database)) throw new Error(`Unknown database "${database}" in the tenants table.`);
  return database as TenantDatabase;
}

const args = process.argv.slice(2);
const [orgId, set] = args;
const where = args.includes("--remote") ? "--remote" : args.includes("--local") ? "--local" : undefined;
if (!orgId || !set || !where) throw new Error("Usage: npm run embed -- <company id> <standard|premium> --local|--remote");
// Company ids are Better Auth ids: letters, digits, - and _. Checked because it goes into a SQL command above.
if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) throw new Error("That doesn't look like a company id.");

const ownerUrl = where === "--remote" ? process.env.DATABASE_URL : setting("DATABASE_URL");
if (!ownerUrl) throw new Error(where === "--remote" ? "Set $env:DATABASE_URL (step-10 owner string) in this terminal first." : "Set DATABASE_URL in .db.vars first.");

const files = policyFiles(set);
const database = databaseOfCompany(orgId, where);
const target = onDatabase(ownerUrl, database);
console.log(`Company ${orgId}: ${database} database ${databaseOf(target)}; policies/${set} (${files.map((f) => f.documentId).join(", ")})`);

const embedder = embedderFromArgs(args);
const client = new Client({ connectionString: target });
client.on("error", (error) => console.error("Database connection error:", error.message));
await client.connect();
try {
  console.log(`  Loaded ${await loadPolicies(client, orgId, files, embedder)} rules, embedded with ${embedder.name}.`);
  console.log(`  Embedded ${await embedProducts(client, orgId, embedder)} product descriptions.`);
} finally {
  await client.end();
}
