// Secrets aren't in wrangler.jsonc, so `wrangler types` can't always see them.
// The database is NOT here: the Worker reaches Neon only through the HYPERDRIVE
// binding (typed by `wrangler types`) and holds no connection string.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    CONFIRMATION_SECRET: string;
    /** "test" only in vitest.config.ts: use the test embedder instead of Workers AI. Unset in production. */
    EMBEDDER?: string;
  }
}
