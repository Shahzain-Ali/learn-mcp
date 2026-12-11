// npm run db:migrate
// Uses DATABASE_URL from the environment, or else from .dev.vars.
import { Client } from "pg";
import { databaseOf, migrate, setting } from "./lib.ts";

const url = setting("DATABASE_URL");
if (!url) throw new Error("Set DATABASE_URL (in .dev.vars, or in this terminal) first.");

console.log(`Migrating ${databaseOf(url)}`); // so you can see which branch
const client = new Client({ connectionString: url });
client.on("error", (error) => console.error("Database connection error:", error.message));
await client.connect();
try {
  const applied = await migrate(client);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing to apply: already up to date.");
} finally {
  await client.end();
}
