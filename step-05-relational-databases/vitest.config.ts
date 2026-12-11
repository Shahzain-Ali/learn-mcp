import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { setting } from "./scripts/lib.ts";

// Runs the tests inside the real Workers runtime (workerd), against a REAL
// Postgres: TEST_DATABASE_URL, a database the test run owns and rebuilds.
export default defineConfig(async () => {
  const testDatabase = setting("TEST_DATABASE_URL");
  if (!testDatabase) throw new Error("Set TEST_DATABASE_URL in .dev.vars (your Neon test branch). See .dev.vars.example.");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            // Test-only values, so tests never touch your dev data or a real secret.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            DATABASE_URL: testDatabase,
            // Better Auth's tables, applied by test/apply-migrations.ts.
            TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"], // rebuilds the sales tables once
      setupFiles: ["./test/apply-migrations.ts"],
      testTimeout: 30_000,
    },
  };
});
