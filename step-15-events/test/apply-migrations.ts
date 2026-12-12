import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Runs before the tests: creates Better Auth's tables in the test D1 database
// from migrations/, the same files `wrangler d1 migrations apply` uses.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
