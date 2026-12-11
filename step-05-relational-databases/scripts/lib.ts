// ---------------------------------------------------------------------------
// Shared by the migrate and seed scripts and by the tests. No Worker imports,
// so plain Node can run it.
// ---------------------------------------------------------------------------
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { Client } from "pg";

/** A setting from the environment, or else from .dev.vars. */
export function setting(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  return existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8"))[name] : undefined;
}

/** Which database a connection string points at, without the user or password. */
export function databaseOf(connectionString: string): string {
  const url = new URL(connectionString);
  // Neon's pooled and direct hostnames differ only by "-pooler".
  return `${url.hostname.replace("-pooler", "")}:${url.port || "5432"}${url.pathname}`;
}

/**
 * Applies db/migrations/*.sql in name order, each once, each in its own
 * transaction, and records it in schema_migrations. Returns what it applied.
 */
export async function migrate(client: Client, dir = "db/migrations"): Promise<string[]> {
  // One migration run at a time, even if two terminals start together.
  await client.query("SELECT pg_advisory_lock(hashtext('schema_migrations'))");
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(join(dir, name), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${name} failed and was rolled back: ${(error as Error).message}`);
      }
      applied.push(name);
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('schema_migrations'))");
  }
}
