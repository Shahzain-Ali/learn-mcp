// ---------------------------------------------------------------------------
// Shared by the migrate and seed scripts and by the tests. No Worker imports,
// so plain Node can run it.
// ---------------------------------------------------------------------------
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { Client } from "pg";

/**
 * A database setting from the terminal's environment, or else from .db.vars.
 * Database strings live in .db.vars, NOT .dev.vars: `wrangler dev` hands every
 * .dev.vars value to the Worker, and the Worker must hold no connection string.
 */
export function setting(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  return existsSync(".db.vars") ? parseEnv(readFileSync(".db.vars", "utf8"))[name] : undefined;
}

/**
 * EVERY BUSINESS DATABASE (step 7): the shared one and each dedicated company's
 * own. Keys match DATABASES in src/tenant-context.ts; values are the Postgres
 * database names on the same Neon branch. Migrations run on all of them.
 */
export const TENANT_DATABASES = { shared: "neondb", enterprise: "stockroom_enterprise" } as const;
export type TenantDatabase = keyof typeof TENANT_DATABASES;

/** The same server and login, another database: e.g. neondb -> stockroom_enterprise. */
export function onDatabase(connectionString: string, database: TenantDatabase): string {
  const url = new URL(connectionString);
  url.pathname = `/${TENANT_DATABASES[database]}`;
  return url.toString();
}

/** The connector role (see db/migrations/0005). The Worker logs in as this role. */
export const APP_ROLE = "stockroom_app";

/**
 * The connector role's connection string for the same database as an owner
 * string: same host and database, user stockroom_app, the given password.
 * Uses the DIRECT host (no "-pooler"): Hyperdrive does the pooling itself.
 */
export function appConnectionString(ownerUrl: string, password: string): string {
  const url = new URL(ownerUrl);
  url.hostname = url.hostname.replace("-pooler", "");
  url.username = APP_ROLE;
  url.password = encodeURIComponent(password);
  // Keep only sslmode (Neon strings say require). Hyperdrive doesn't use the rest.
  url.search = `?sslmode=${url.searchParams.get("sslmode") ?? "require"}`;
  return url.toString();
}

/** Sets the connector role's password. Run as the owner; the value is never logged. */
export async function setAppPassword(client: Client, password: string): Promise<void> {
  // Neon refuses weak passwords for roles made in SQL; insist on a long one.
  if (password.length < 24) throw new Error("APP_DB_PASSWORD must be at least 24 characters (use the command in .db.vars.example).");
  // DDL can't take $1, so escape it as a SQL literal.
  await client.query(`ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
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
