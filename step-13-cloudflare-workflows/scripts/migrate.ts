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

// Step 13: a NEW Neon project has only neondb. Create every other tenant
// database (stockroom_enterprise) first, from neondb, if it is missing. On a
// branch copied from an earlier step they already exist and nothing happens.
{
  const admin = new Client({ connectionString: onDatabase(url, "shared") });
  admin.on("error", (error) => console.error("Database connection error:", error.message));
  await admin.connect();
  try {
    for (const database of Object.values(TENANT_DATABASES)) {
      const exists = (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database])).rowCount;
      if (exists) continue;
      // The name comes from the fixed TENANT_DATABASES list, never from input; CREATE DATABASE takes no parameters.
      await admin.query(`CREATE DATABASE ${database}`);
      console.log(`Created database ${database}.`);
    }
  } finally {
    await admin.end();
  }
}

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
