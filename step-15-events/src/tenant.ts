import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { DatabaseName } from "./tenant-context";

// ---------------------------------------------------------------------------
// The ONLY door from a tool to the sales data (book lessons 19.8, 19.9), and
// the TENANT ROUTER (step 7, book lesson 19.7).
//
// forTenant(tenant, fn):
//   1. connects, through the Hyperdrive config of the company's database
//      (shared, or the company's own dedicated one), as the connector role,
//   2. BEGIN,
//   3. set_config('app.tenant_id', <company from the verified token>, true),
//   4. runs the tool's queries,
//   5. COMMIT (or ROLLBACK if anything threw).
//
// The `true` in set_config makes the setting LOCAL to this transaction. When
// the transaction ends the company is gone, so a pooled connection that
// Hyperdrive hands to the next request never carries this company along.
// Row-level security then filters every query to that company, as a second
// guard behind the `org_id = $1` that every query also has.
// ---------------------------------------------------------------------------

/** What a tool's queries get: query() only, never connect/end/transactions. */
export type Db = Pick<Client, "query">;

/** The Postgres error code (e.g. 42501), never the message, which can carry values. */
export function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "no-code";
}

// The tenant router's whole map: database name -> Hyperdrive binding. A
// company's database name comes from the tenants table in D1 (never from tool
// input), and only names in this list can be reached. Adding a dedicated
// company = a new Hyperdrive config, a binding in wrangler.jsonc, a line here.
const HYPERDRIVES: Record<DatabaseName, () => Hyperdrive> = {
  shared: () => env.HYPERDRIVE,
  enterprise: () => env.HYPERDRIVE_ENTERPRISE,
};

/** Which Hyperdrive config a database name uses. Throws on a name not in the map: fail closed. */
export function hyperdriveFor(database: DatabaseName): Hyperdrive {
  const binding = Object.hasOwn(HYPERDRIVES, database) ? HYPERDRIVES[database]() : undefined;
  if (!binding) throw new Error(`No Hyperdrive binding for database "${database}".`);
  return binding;
}

/** A connection as the connector role, through the given database's Hyperdrive binding. */
export async function connect(database: DatabaseName): Promise<Client> {
  // Hyperdrive keeps the real connections to Neon warm; this "connect" only
  // reaches Hyperdrive, so a new Client per tool call is cheap. Never keep a
  // Client from one request to the next.
  const client = new Client({
    connectionString: hyperdriveFor(database).connectionString,
    connectionTimeoutMillis: 10_000,
    query_timeout: 10_000,
  });
  // Without a listener, a dropped connection is an unhandled error.
  client.on("error", (error) => console.error("Database connection error:", errorCode(error)));
  await client.connect();
  return client;
}

/**
 * Closes a connection. Closing the TLS socket can fire one last "error" event
 * (with no code) as the server hangs up; that is expected, not a failure, so
 * the listener is swapped for a silent one first. A listener must stay, or the
 * event would be an unhandled error.
 */
export async function close(client: Client): Promise<void> {
  client.removeAllListeners("error");
  client.on("error", () => undefined);
  await client.end();
}

/**
 * Runs `run` for one company, in its own database, in one transaction, with the
 * company set. Tools never choose the database: it comes with the tenant
 * context, so no tool code knows which tier it is using. Row-level security
 * stays on in the dedicated database too, as a second guard.
 */
export async function forTenant<T>(who: { orgId: string; database: DatabaseName }, run: (db: Db) => Promise<T>): Promise<T> {
  // Fail closed: no company, no database.
  if (!who.orgId) throw new Error("forTenant needs a company.");
  const client = await connect(who.database);
  try {
    await client.query("BEGIN");
    try {
      // A parameter ($1), never pasted into the SQL.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [who.orgId]);
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    await close(client);
  }
}

/**
 * Step 15: runs `run` once per company of ONE database, each in its own
 * transaction with that company set, on a single connection (so a sweep over
 * many companies doesn't open one connection each). Row-level security
 * applies to every company exactly as in forTenant. A company that fails is
 * logged and skipped; the others still run.
 */
export async function forEachTenant<T>(database: DatabaseName, orgIds: string[], run: (orgId: string, db: Db) => Promise<T>): Promise<Map<string, T>> {
  const results = new Map<string, T>();
  if (orgIds.length === 0) return results;
  const client = await connect(database);
  try {
    for (const orgId of orgIds) {
      if (!orgId) continue; // fail closed: no company, nothing runs
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        results.set(orgId, await run(orgId, client));
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        console.error("Per-company step failed", { orgId, database, code: errorCode(error) });
      }
    }
  } finally {
    await close(client);
  }
  return results;
}
