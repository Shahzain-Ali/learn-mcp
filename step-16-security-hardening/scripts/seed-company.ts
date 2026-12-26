// npm run db:seed -- <your company id>
// Uses DATABASE_URL (owner string) from the environment, or else from .db.vars.
import { Client } from "pg";
import { databaseOf, setting } from "./lib.ts";
import { copyDemoData } from "./seed.ts";

const url = setting("DATABASE_URL");
const orgId = process.argv[2];
if (!url) throw new Error("Set DATABASE_URL (in .db.vars, or in this terminal) first.");
if (!orgId) throw new Error("Usage: npm run db:seed -- <your company id>");

console.log(`Seeding ${databaseOf(url)}`);
const client = new Client({ connectionString: url });
client.on("error", (error) => console.error("Database connection error:", error.message));
await client.connect();
try {
  console.log(`Copied ${await copyDemoData(client, orgId)} demo rows into company ${orgId}.`);
} finally {
  await client.end();
}
