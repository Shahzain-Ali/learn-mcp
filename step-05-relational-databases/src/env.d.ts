// Secrets aren't in wrangler.jsonc, so `wrangler types` can't always see them.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    DATABASE_URL: string; // Neon connection string: a Wrangler secret
  }
}
