// Runs once, in Node, before the tests: deletes this project's tables in the
// TEST database and builds them again from db/migrations, so every run proves
// the migrations (roles, grants and row-level security included) work on an
// empty database.
import { Client } from "pg";
import { databaseOf, migrate, onDatabase, setAppPassword, setting, TENANT_DATABASES, type TenantDatabase } from "../scripts/lib.ts";

export default async function () {
  const url = setting("TEST_DATABASE_URL")!;
  // Refuse to wipe the database you develop on or serve from.
  const dev = setting("DATABASE_URL");
  if (dev && databaseOf(dev) === databaseOf(url)) {
    throw new Error("TEST_DATABASE_URL points at the same database as DATABASE_URL. Use a separate test branch.");
  }
  // Step 7: every business database on the test branch, shared and dedicated.
  for (const name of Object.keys(TENANT_DATABASES) as TenantDatabase[]) {
    const client = new Client({ connectionString: onDatabase(url, name) });
    client.on("error", (error) => console.error("Database connection error:", error.message));
    await client.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
      await client.query("DROP TABLE IF EXISTS event_outbox, reports, import_rows, imports, company_playbooks, policy_passages, policy_documents, company_settings, order_items, orders, products, customers, categories, schema_migrations");
      await migrate(client);
      const again = await migrate(client);
      if (again.length) throw new Error(`Migrations ran twice on ${name}.`);
      // vitest.config.ts made this password for this run.
      await setAppPassword(client, process.env.TEST_APP_DB_PASSWORD!);
    } finally {
      await client.end();
    }
  }
}
