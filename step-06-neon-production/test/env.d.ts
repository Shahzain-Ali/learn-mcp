import type { D1Migration } from "cloudflare:test";

// What vitest.config.ts hands to the tests.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      /** The owner of the TEST branch: for setting up and checking data only. */
      OWNER_DATABASE_URL: string;
    }
  }
}
