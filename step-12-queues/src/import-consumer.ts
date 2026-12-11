import { env } from "cloudflare:workers";
import { checkRow, type ImportRow } from "./import-csv";
import {
  FAIL_LEFTOVER_ROWS_SQL,
  FIND_IMPORT_SQL,
  INSERT_IMPORT_ROWS_SQL,
  INSERT_IMPORTED_ITEMS_SQL,
  INSERT_IMPORTED_ORDERS_SQL,
  KNOWN_CUSTOMERS_SQL,
  KNOWN_PRODUCTS_SQL,
  LAST_ORDER_ID_SQL,
  ROWS_ALREADY_DONE_SQL,
  STOP_IMPORT_SQL,
} from "./import-queries";
import { ImportMessage } from "./import-queue";
import { LOCK_ORDERS_SQL, TODAY_SQL } from "./order-queries";
import { errorCode, forTenant, type Db } from "./tenant";
import { DATABASES, type DatabaseName, type TenantEnvelope } from "./tenant-context";

// ---------------------------------------------------------------------------
// THE QUEUE CONSUMERS (step 12). Cloudflare calls the Worker's queue() handler
// (src/index.ts) with a batch of messages; this file decides, for each one,
// whether it is finished (ack) or should be tried again later (retry).
//
// Delivery is AT LEAST ONCE: a message can arrive twice, for example when the
// Worker wrote its rows but crashed before the ack. So every write is
// idempotent: each CSV row is recorded in import_rows under (company, import,
// line), in the SAME transaction as its order, and a row already recorded is
// skipped. Writing a message twice therefore changes nothing the second time.
//
// Which errors retry?
//   - RETRY: anything that may work later: Neon or Hyperdrive unreachable, a
//     timeout, D1 not answering. After max_retries (wrangler.jsonc) the
//     message goes to the dead-letter queue (handleDeadLetters, below).
//   - DON'T RETRY (ack): anything that will fail the same way every time: a
//     bad row (recorded as failed, with its reason), a malformed message, an
//     import that isn't this company's, or a user who lost the right to import
//     (the import is stopped and marked refused). Retrying those would only
//     waste attempts and then land in the dead-letter queue anyway.
// ---------------------------------------------------------------------------

type Outcome = "ack" | "retry";

/** Who may run an import: the role re-read from the auth database right now. */
const IMPORT_ROLE = "admin";

/** Seconds to wait before the next attempt: a little longer each time, so a database that is waking up gets time. */
export const retryDelay = (attempts: number): number => Math.min(60, 10 * attempts);

/** The main queue: each message is one transaction of up to 50 rows. */
export async function handleImportBatch(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const outcome = await processImportMessage(message.body);
    if (outcome === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
    else message.ack();
  }
}

export async function processImportMessage(body: unknown): Promise<Outcome> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) {
    // Can't tell whose it is, so it can't be written or recorded anywhere. Retrying won't fix it.
    console.error("Import message is malformed; dropped", { issues: parsed.error.issues.length });
    return "ack";
  }
  const { envelope, importId, rows } = parsed.data;
  const log = { orgId: envelope.orgId, requestId: envelope.requestId, importId };

  try {
    // AUTHORITY AT RUN TIME: this message may run minutes after the tool call,
    // so the starter's membership and role are read again now, never taken
    // from the message. D1 is read outside the Neon transaction to keep it short.
    const right = await startersRight(envelope);
    if (!right.database) {
      console.error("Import message for a company with an unknown database; dropped", log);
      return "ack";
    }
    return await forTenant<Outcome>({ orgId: envelope.orgId, database: right.database }, async (db) => {
      // One writer per company at a time: the same lock create_order takes, so
      // order ids can't collide, and a duplicate delivery of this message waits
      // here and then finds its rows already done.
      await db.query(LOCK_ORDERS_SQL, [envelope.orgId]);

      // The import must be THIS company's (the query and row-level security
      // both say org_id = the envelope's company) and started by THIS person.
      const found = (await db.query<{ started_by: string; status: string }>(FIND_IMPORT_SQL, [envelope.orgId, importId])).rows[0];
      if (!found || found.started_by !== envelope.userId) {
        console.error("Import message doesn't match an import of this company and user; dropped", log);
        return "ack";
      }
      if (found.status !== "running") return "ack"; // already refused or failed: write nothing more

      if (right.role !== IMPORT_ROLE) {
        const reason = right.role
          ? `Stopped: the person who started this import is no longer a company admin, so the remaining rows were not imported.`
          : `Stopped: the person who started this import is no longer a member of this company, so the remaining rows were not imported.`;
        await db.query(STOP_IMPORT_SQL, [envelope.orgId, importId, "refused", reason]);
        console.warn("Import refused at run time", { ...log, role: right.role ?? "none" });
        return "ack";
      }

      const result = await writeRows(db, envelope.orgId, importId, rows);
      console.log("Import batch written", { ...log, ...result });
      return "ack";
    });
  } catch (error) {
    // Logged by code only: never the rows, the message or a connection string.
    console.error("Import batch failed; will retry", { ...log, code: errorCode(error) });
    return "retry";
  }
}

/** The starter's role in the company right now (null = not a member) and which database the company uses. */
async function startersRight(envelope: TenantEnvelope): Promise<{ role: string | null; database: DatabaseName | undefined }> {
  const row = await env.AUTH_DB.prepare(
    `SELECT coalesce((SELECT t.database FROM tenants t WHERE t.org_id = ?1), 'shared') AS database,
            (SELECT m.role FROM member m WHERE m.organizationId = ?1 AND m.userId = ?2) AS role`,
  )
    .bind(envelope.orgId, envelope.userId)
    .first<{ database: string; role: string | null }>();
  // Fail closed on a database name the router doesn't know.
  return { role: row?.role ?? null, database: DATABASES.find((d) => d === row?.database) };
}

/** Checks and writes one message's rows, inside the caller's transaction. Returns how many were done, failed or skipped. */
async function writeRows(db: Db, orgId: string, importId: string, rows: ImportMessage["rows"]) {
  // Idempotency: rows this message already finished on an earlier delivery.
  const already = new Set(
    (await db.query<{ row_number: number }>(ROWS_ALREADY_DONE_SQL, [orgId, importId, rows.map((r) => r.line)])).rows.map((r) => r.row_number),
  );
  const todo = rows.filter((r) => !already.has(r.line));
  if (todo.length === 0) return { done: 0, failed: 0, skipped: rows.length };

  const today = (await db.query<{ today: string }>(TODAY_SQL, [orgId])).rows[0]!.today;
  const failed: { line: number; reason: string }[] = [];
  const checked: ImportRow[] = [];
  for (const raw of todo) {
    const row = checkRow(raw, today);
    if ("reason" in row) failed.push({ line: raw.line, reason: `bad data: ${row.reason}` });
    else checked.push(row);
  }

  // Customers and products must exist IN THIS COMPANY. Another company's id
  // reads as "not found", exactly like a made-up one (book lesson 19.10).
  const customers = new Set(
    (await db.query<{ customer_id: number }>(KNOWN_CUSTOMERS_SQL, [orgId, [...new Set(checked.map((r) => r.customer_id))]])).rows.map((r) => r.customer_id),
  );
  const prices = new Map(
    (await db.query<{ product_id: number; list_price: number }>(KNOWN_PRODUCTS_SQL, [orgId, [...new Set(checked.map((r) => r.product_id))]])).rows.map((r) => [r.product_id, r.list_price]),
  );
  const valid: ImportRow[] = [];
  for (const row of checked) {
    if (!customers.has(row.customer_id)) failed.push({ line: row.line, reason: `unknown customer: customer_id ${row.customer_id} was not found` });
    else if (!prices.has(row.product_id)) failed.push({ line: row.line, reason: `unknown product: product_id ${row.product_id} was not found` });
    else valid.push(row);
  }

  // New order ids follow the company's highest one (we hold the orders lock).
  const last = (await db.query<{ last: number }>(LAST_ORDER_ID_SQL, [orgId])).rows[0]!.last;
  const orderIds = valid.map((_, i) => last + 1 + i);
  if (valid.length) {
    const orders = await db.query(INSERT_IMPORTED_ORDERS_SQL, [orgId, importId, orderIds, valid.map((r) => r.customer_id), valid.map((r) => r.order_date), valid.map((r) => r.order_ref)]);
    // Belt and braces: if the import stopped or isn't this company's, the join wrote nothing; roll everything back.
    if (orders.rowCount !== valid.length) throw new Error("import wrote fewer orders than rows");
    const items = await db.query(INSERT_IMPORTED_ITEMS_SQL, [
      orgId,
      orderIds,
      valid.map((r) => r.product_id),
      // The CSV's price when given (old orders had old prices), else today's list price.
      valid.map((r) => r.unit_price_pkr ?? prices.get(r.product_id)!),
      valid.map((r) => r.quantity),
    ]);
    if (items.rowCount !== valid.length) throw new Error("import wrote fewer order lines than rows");
  }

  // Record every finished row, in the same transaction as its order.
  const finished = [
    ...valid.map((r, i) => ({ line: r.line, status: "done", reason: null, orderId: orderIds[i]! as number | null })),
    ...failed.map((f) => ({ line: f.line, status: "failed", reason: f.reason.slice(0, 200), orderId: null })),
  ];
  await db.query(INSERT_IMPORT_ROWS_SQL, [orgId, importId, finished.map((f) => f.line), finished.map((f) => f.status), finished.map((f) => f.reason), finished.map((f) => f.orderId)]);
  return { done: valid.length, failed: failed.length, skipped: already.size };
}

// ---------------------------------------------------------------------------
// THE DEAD-LETTER QUEUE. A message lands here after failing max_retries times
// on the main queue. Without a consumer it would sit for the retention period
// and then be deleted, and its import would wait forever. This consumer marks
// each of its rows that was never finished as failed, with a reason, so the
// import still finishes and get_import_status tells the user what to redo.
// It writes only import bookkeeping (never an order), so it needs no admin
// right; the company still comes from the envelope and the import must be
// that company's, or nothing is written.
// ---------------------------------------------------------------------------

export const DEAD_LETTER_REASON = "not imported: this row's batch could not be written after several attempts; import these rows again";

export async function handleDeadLetters(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = ImportMessage.safeParse(message.body);
    if (!parsed.success) {
      console.error("Dead-letter message is malformed; dropped", { issues: parsed.error.issues.length });
      message.ack();
      continue;
    }
    const { envelope, importId, rows } = parsed.data;
    const log = { orgId: envelope.orgId, requestId: envelope.requestId, importId };
    try {
      const { database } = await startersRight(envelope);
      if (!database) {
        console.error("Dead-letter message for a company with an unknown database; dropped", log);
        message.ack();
        continue;
      }
      const marked = await forTenant({ orgId: envelope.orgId, database }, async (db) =>
        (await db.query(FAIL_LEFTOVER_ROWS_SQL, [envelope.orgId, importId, rows.map((r) => r.line), DEAD_LETTER_REASON])).rowCount ?? 0,
      );
      console.warn("Dead-letter rows marked failed", { ...log, rows: marked });
      message.ack();
    } catch (error) {
      console.error("Dead-letter batch failed; will retry", { ...log, code: errorCode(error) });
      message.retry({ delaySeconds: 30 });
    }
  }
}
