import type { D1Migration } from "cloudflare:test";

// The migrations vitest.config.ts reads from disk and hands to the tests.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
