
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { appConnectionString, onDatabase } from "./scripts/lib.ts";

// Runs the tests inside the real Workers runtime (workerd), against a REAL
// Postgres: TEST_DATABASE_URL, a database the test run owns and rebuilds.
export default defineConfig(async () => {
  const smoke = process.env.STEP16_SMOKE === "1";
  const testDatabase = smoke ? "postgresql://localhost:1/neondb?sslmode=disable" : process.env.TEST_DATABASE_URL;
  if (!testDatabase) throw new Error("Use scripts/dev-setup.ps1 with isolated local PostgreSQL. See .db.vars.example.");
  // The public test fixture below is only for an isolated local container.
  if (!["127.0.0.1", "localhost"].includes(new URL(testDatabase).hostname)) throw new Error("Full suite requires local PostgreSQL.");
  process.env.TEST_APP_DB_PASSWORD = "local-only-unit-test-fixture-connector";
  const appDatabase = appConnectionString(onDatabase(testDatabase, "shared"), process.env.TEST_APP_DB_PASSWORD);
  // The dedicated company has its own database in the same container.
  const enterpriseOwner = onDatabase(testDatabase, "enterprise");
  const appEnterprise = appConnectionString(enterpriseOwner, process.env.TEST_APP_DB_PASSWORD);
  // Wrangler's way to give a Hyperdrive binding a local database.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = appDatabase;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = appEnterprise;
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Step 8: no remote bindings (the AI binding would need a Cloudflare
        // login and the network). EMBEDDER=test below swaps in the test embedder.
        remoteBindings: false,
        miniflare: {
          // Tools reach the test branch exactly as in production: through the
          // HYPERDRIVE binding, as stockroom_app, under row-level security.
          hyperdrives: { HYPERDRIVE: appDatabase, HYPERDRIVE_ENTERPRISE: appEnterprise },
          // Step 12: in tests the producer sends to a queue nobody consumes, so
          // no batch runs on its own timer. Each test hands the messages to the
          // Worker's queue() handler itself (test/imports.test.ts), which lets
          // it change things between batches, such as removing the user.
          // Step 15: the same for events; tests hand them to queue() themselves.
          queueProducers: {
            ORDER_IMPORTS: { queueName: "learn-mcp-step-16-test-unconsumed" },
            EVENTS: { queueName: "learn-mcp-step-16-test-unconsumed-events" },
          },
          bindings: {
            // Test-only values, so tests never touch your dev data or a real secret.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // The deterministic test embedder (src/embedding.ts), so no test calls Workers AI.
            CONFIRMATION_SECRET: "test-fixture-only-approval-key-000000000",
            EMBEDDER: "test",
            // The OWNER role, only for tests to set up and inspect data. On
            // Neon it has BYPASSRLS; no tool ever uses it.
            OWNER_DATABASE_URL: onDatabase(testDatabase, "shared"),
            OWNER_ENTERPRISE_DATABASE_URL: enterpriseOwner,
            // Better Auth's tables, applied by test/apply-migrations.ts.
            TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          },
        },
      }),
    ],
    test: {
      ...(smoke ? { include: ["test/hardening.test.ts", "test/auth.test.ts", "test/cimd-fetch.test.ts", "test/tenancy/context.test.ts", "test/tenancy/picker.test.ts"] } : { globalSetup: ["./test/global-setup.ts"] }), // rebuilds the sales tables once
      setupFiles: ["./test/apply-migrations.ts"],
      // Generous: the test branch is a real Neon database, possibly far away,
      // and the data matrix opens a fresh connection for every probe.
      testTimeout: 180_000,
      hookTimeout: 180_000,
      // One test file at a time: planted-bugs.test.ts briefly breaks a policy
      // on the test branch, and no other test may run while it is broken.
      fileParallelism: false,
    },
  };
});
