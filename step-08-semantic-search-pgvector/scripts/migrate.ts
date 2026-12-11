// npm run db:migrate
// Runs as the OWNER role, on EVERY business database (step 7): the shared one
// and each dedicated company's own, so they always have the same schema.
// Uses DATABASE_URL (the owner's connection string to the shared database,
// neondb) and APP_DB_PASSWORD (the connector role's password) from the
// terminal's environment, or else from .db.vars. The other databases are on
// the same branch, so their strings are made from DATABASE_URL.
import { Client } from "pg";
import { databaseOf, migrate, onDatabase, setAppPassword, setting, TENANT_DATABASES, type TenantDatabase } from "./lib.ts";

const url = setting("DATABASE_URL");
if (!url) throw new Error("Set DATABASE_URL (in .db.vars, or in this terminal) first.");
const password = setting("APP_DB_PASSWORD");

for (const name of Object.keys(TENANT_DATABASES) as TenantDatabase[]) {
  const target = onDatabase(url, name);
  console.log(`Migrating ${name}: ${databaseOf(target)}`); // so you can see which branch and database
  const client = new Client({ connectionString: target });
  client.on("error", (error) => console.error("Database connection error:", error.message));
  await client.connect();
  try {
    const applied = await migrate(client);
    console.log(applied.length ? `  Applied: ${applied.join(", ")}` : "  Nothing to apply: already up to date.");
    // The connector role is one per branch (Postgres roles belong to the
    // server, not a database), so setting it once would do; doing it on each
    // keeps the script simple and harmless.
    if (password) await setAppPassword(client, password);
  } finally {
    await client.end();
  }
}
console.log(password ? "Set the stockroom_app password." : "APP_DB_PASSWORD not set: stockroom_app's password left unchanged.");
