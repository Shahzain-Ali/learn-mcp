import { env } from "cloudflare:workers";
import { Client } from "pg";

// ---------------------------------------------------------------------------
// The ONLY door from a tool to the sales database (book lessons 19.8, 19.9).
//
// forTenant(identity, fn):
//   1. connects through Hyperdrive as the connector role (stockroom_app),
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

/** A connection as the connector role, through the Hyperdrive binding. */
export async function connect(): Promise<Client> {
  // Hyperdrive keeps the real connections to Neon warm; this "connect" only
  // reaches Hyperdrive, so a new Client per tool call is cheap. Never keep a
  // Client from one request to the next.
  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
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

export async function forTenant<T>(who: { orgId: string }, run: (db: Db) => Promise<T>): Promise<T> {
  // Fail closed: no company, no database.
  if (!who.orgId) throw new Error("forTenant needs a company.");
  const client = await connect();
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
