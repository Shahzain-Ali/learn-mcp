import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * One connection per tool call: connect, run the queries, close. A Worker must
 * not keep a socket from one request to the next. (Step 6 adds Hyperdrive,
 * which makes connecting cheap.)
 */
export async function withDb<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  // Without a listener, a dropped connection is an unhandled error.
  client.on("error", (error) => console.error("Database connection error:", error.message));
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}
