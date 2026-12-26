// Full suite only. Require empty, local databases and leave any existing data untouched.
import { Client } from "pg";
import { migrate, onDatabase, setAppPassword, TENANT_DATABASES, type TenantDatabase } from "../scripts/lib.ts";

export default async function () {
  const url = process.env.TEST_DATABASE_URL!;
  const target = new URL(url);
  if (!["localhost", "127.0.0.1"].includes(target.hostname) || target.search !== "?sslmode=disable" || target.username !== "neondb_owner") throw new Error("Expected isolated local test server.");
  // Exercise both shared and dedicated databases in this test container.
  for (const name of Object.keys(TENANT_DATABASES) as TenantDatabase[]) {
    const client = new Client({ connectionString: onDatabase(url, name) });
    client.on("error", (error) => console.error("Database connection error:", error.message));
    await client.connect();
    try {
      const existing = await client.query("SELECT 1 FROM pg_tables WHERE schemaname IN ('public', 'staging') LIMIT 1");
      if (existing.rowCount) throw new Error("Existing tables found. Use a fresh local test container.");
      await migrate(client);
      const again = await migrate(client);
      if (again.length) throw new Error(`Migrations ran twice on ${name}.`);
      // Match the local-only connector fixture used by the test bindings.
      await setAppPassword(client, process.env.TEST_APP_DB_PASSWORD!);
    } finally {
      await client.end();
    }
  }
}
