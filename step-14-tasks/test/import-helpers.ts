import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import { parseCsv } from "../src/import-csv";
import { IMPORT_DLQ, IMPORT_QUEUE, importMessages, type ImportMessage } from "../src/import-queue";
import { callTool, ownerOne, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// Driving the queue by hand. In tests the producer sends to a queue nobody
// consumes (vitest.config.ts), so nothing runs on a timer. These helpers build
// the same messages bulk_import_orders sent (the same pure functions) and hand
// them to the Worker's real queue() handler, one batch at a time, so a test
// can remove a user between batches or deliver a batch twice.
// ---------------------------------------------------------------------------

export const HEADER = "order_ref,order_date,customer_id,product_id,quantity,unit_price_pkr";

/** A CSV of `n` good rows for the demo customers and products (ids 1-10 and 1-13). */
export function goodCsv(n: number, prefix = "OLD"): string {
  const lines = Array.from({ length: n }, (_, i) => `${prefix}-${i + 1},2026-0${(i % 9) + 1}-15,${(i % 10) + 1},${(i % 13) + 1},${(i % 5) + 1},`);
  return [HEADER, ...lines].join("\n");
}

/** Starts an import through the real tool and returns its id. */
export async function startImport(user: TestUser, csv: string): Promise<string> {
  const response = await callTool("bulk_import_orders", { csv }, user.token);
  if (response.isError) throw new Error(`bulk_import_orders failed: ${response.content[0].text}`);
  return response.structuredContent.import_id;
}

/** The messages bulk_import_orders sent for this import, rebuilt. */
export function messagesFor(user: TestUser, importId: string, csv: string): ImportMessage[] {
  const parsed = parseCsv(csv);
  if ("error" in parsed) throw new Error(parsed.error);
  return importMessages({ orgId: user.orgId, userId: user.userId, requestId: "test-request" }, importId, parsed.lines.slice(1));
}

let messageCount = 0;

/** Hands `bodies` to the Worker's queue() handler as one batch from `queue`, and returns what it acked and retried. */
export async function deliver(bodies: unknown[], queue = IMPORT_QUEUE, attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: `msg-${++messageCount}`, timestamp: Date.now(), attempts, body })),
  );
  const ctx = createExecutionContext();
  // The handler only reads the batch, but Cloudflare always passes all three, as here.
  await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch, env, ctx);
  return getQueueResult(batch, ctx);
}

export const deliverDeadLetters = (bodies: unknown[]) => deliver(bodies, IMPORT_DLQ, 1);

export async function status(user: TestUser, importId?: string) {
  return (await callTool("get_import_status", importId ? { import_id: importId } : {}, user.token)).structuredContent;
}

export const ordersOf = async (user: TestUser): Promise<number> =>
  (await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.orgId], user.database)).n;

export const importedOrdersOf = async (user: TestUser, importId: string): Promise<number> =>
  (await ownerOne("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1 AND import_id = $2 AND status = 'done'", [user.orgId, importId], user.database)).n;
