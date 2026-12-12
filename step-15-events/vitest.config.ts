import { randomBytes } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { appConnectionString, onDatabase, setting } from "./scripts/lib.ts";

// Runs the tests inside the real Workers runtime (workerd), against a REAL
// Postgres: TEST_DATABASE_URL, a database the test run owns and rebuilds.
export default defineConfig(async () => {
  const testDatabase = setting("TEST_DATABASE_URL");
  if (!testDatabase) throw new Error("Set TEST_DATABASE_URL in .db.vars (your Neon test branch). See .db.vars.example.");
  // A fresh password for the connector role on the TEST branch, every run.
  // global-setup.ts sets it on the branch; the HYPERDRIVE binding logs in with it.
  process.env.TEST_APP_DB_PASSWORD ??= randomBytes(24).toString("base64url");
  const appDatabase = appConnectionString(onDatabase(testDatabase, "shared"), process.env.TEST_APP_DB_PASSWORD);
  // Step 7: the dedicated company's database, on the same test branch.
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
            ORDER_IMPORTS: { queueName: "learn-mcp-step-15-test-unconsumed" },
            EVENTS: { queueName: "learn-mcp-step-15-test-unconsumed-events" },
          },
          bindings: {
            // Test-only values, so tests never touch your dev data or a real secret.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // The deterministic test embedder (src/embedding.ts), so no test calls Workers AI.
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
      globalSetup: ["./test/global-setup.ts"], // rebuilds the sales tables once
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
