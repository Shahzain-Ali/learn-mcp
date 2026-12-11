import { describe, expect, it } from "vitest";
import sampleCsv from "../samples/orders-import.csv?raw";
import { DEAD_LETTER_REASON, retryDelay } from "../src/import-consumer";
import { asOwner, callTool, ownerOne } from "./helpers";
import { deliver, deliverDeadLetters, goodCsv, HEADER, messagesFor, ordersOf, startImport, status } from "./import-helpers";
import { memberOf, sharedCompany } from "./tenancy/fixtures";

// ---------------------------------------------------------------------------
// BULK IMPORTS (step 12): the tool's checks, batching, the idempotent
// consumer, bad rows, retries and the dead-letter queue, and the status tool.
// Isolation and authority at run time are in tenancy/import-isolation.test.ts.
// ---------------------------------------------------------------------------

describe("bulk_import_orders checks the CSV before queuing anything", () => {
  it("refuses a wrong header, no rows, too many rows and a member, with a message that says what to do", async () => {
    const admin = await sharedCompany("A");
    const cases: [string, RegExp][] = [
      ["order,date\nX,2026-01-01", /first line must be exactly this header/],
      [HEADER, /header but no rows/],
      [goodCsv(1001), /1001 rows; the limit is 1000/],
      [`${HEADER}\n"unclosed,2026-01-01,1,1,1,`, /quote that is never closed/],
    ];
    for (const [csv, message] of cases) {
      const response = await callTool("bulk_import_orders", { csv }, admin.token);
      expect(response.isError, csv.slice(0, 30)).toBe(true);
      expect(response.content[0].text).toMatch(message);
    }
    const member = await memberOf(admin);
    const refused = await callTool("bulk_import_orders", { csv: goodCsv(2) }, member.token);
    expect(refused.content[0].text).toMatch(/403 Forbidden: bulk_import_orders is for company admins only/);
    expect((await ownerOne("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [admin.orgId])).n).toBe(0);
  });

  it("answers at once with an import id, records the import and splits 120 rows into 3 messages of at most 50", async () => {
    const admin = await sharedCompany("A");
    const before = await ordersOf(admin);
    const response = await callTool("bulk_import_orders", { csv: goodCsv(120) }, admin.token);
    expect(response.structuredContent).toMatchObject({ total_rows: 120, batches: 3, status: "running" });
    // Nothing is written yet: the tool only queued the work.
    expect(await ordersOf(admin)).toBe(before);
    expect(await status(admin)).toMatchObject({ status: "running", finished: false, rows_done: 0, rows_waiting: 120 });
    const messages = messagesFor(admin, response.structuredContent.import_id, goodCsv(120));
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(messages[0]!.envelope).toMatchObject({ orgId: admin.orgId, userId: admin.userId });
  });
});

describe("the queue consumer", () => {
  it("writes every good row as an order and finishes the import", async () => {
    const admin = await sharedCompany("A");
    const csv = goodCsv(120);
    const importId = await startImport(admin, csv);
    const before = await ordersOf(admin);
    const result = await deliver(messagesFor(admin, importId, csv));
    expect(result.explicitAcks).toHaveLength(3);
    expect(await ordersOf(admin)).toBe(before + 120);
    expect(await status(admin, importId)).toMatchObject({ status: "finished", finished: true, rows_done: 120, rows_failed: 0, rows_waiting: 0 });
    // The CSV's order number is kept, and an empty price means today's list price.
    const first = await ownerOne(
      `SELECT o.source_ref, o.order_date::text AS order_date, i.unit_price, i.quantity, p.list_price
         FROM import_rows r JOIN orders o ON o.org_id = r.org_id AND o.order_id = r.order_id
         JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE r.org_id = $1 AND r.import_id = $2 AND r.row_number = 2`,
      [admin.orgId, importId],
    );
    expect(first).toMatchObject({ source_ref: "OLD-1", order_date: "2026-01-15", quantity: 1 });
    expect(first.unit_price).toBe(first.list_price);
  });

  it("is idempotent: the same message delivered twice creates no duplicate orders", async () => {
    const admin = await sharedCompany("A");
    const csv = goodCsv(50);
    const importId = await startImport(admin, csv);
    const before = await ordersOf(admin);
    const [message] = messagesFor(admin, importId, csv);
    await deliver([message]);
    // A redelivery, as after a crash before the ack: skipped AND acked, not retried
    // (if it only failed on import_rows' key it would be retried until the dead-letter queue).
    const again = await deliver([message], undefined, 2);
    expect(again.explicitAcks).toHaveLength(1);
    expect(again.retryMessages).toHaveLength(0);
    const twice = await deliver([message, message]); // and twice in one batch
    expect(twice.explicitAcks).toHaveLength(2);
    expect(await ordersOf(admin)).toBe(before + 50);
    expect(await status(admin, importId)).toMatchObject({ rows_done: 50, rows_failed: 0, finished: true });
  });

  it("records bad rows with their line and a reason, writes the good ones, and never retries a bad row", async () => {
    const admin = await sharedCompany("A");
    const csv = [
      HEADER,
      "GOOD-1,2026-03-01,1,1,2,500", // line 2: good, with its own old price
      "BAD-QTY,2026-03-01,1,1,abc,", // line 3
      "BAD-CUST,2026-03-01,999,1,1,", // line 4
      "BAD-PROD,2026-03-01,1,999,1,", // line 5
      "BAD-DATE,2099-01-01,1,1,1,", // line 6
      "BAD-FIELDS,2026-03-01,1", // line 7
      `"Quoted, ref",2026-03-02,2,3,1,`, // line 8: good, a comma inside quotes
    ].join("\n");
    const importId = await startImport(admin, csv);
    const result = await deliver(messagesFor(admin, importId, csv));
    expect(result.retryMessages).toHaveLength(0);
    const s = await status(admin, importId);
    expect(s).toMatchObject({ status: "finished", rows_done: 2, rows_failed: 5, rows_waiting: 0 });
    expect(s.failed_rows).toEqual([
      { line: 3, reason: expect.stringMatching(/^bad data: quantity must be a whole number/) },
      { line: 4, reason: "unknown customer: customer_id 999 was not found" },
      { line: 5, reason: "unknown product: product_id 999 was not found" },
      { line: 6, reason: expect.stringMatching(/^bad data: order_date 2099-01-01 is in the future/) },
      { line: 7, reason: "bad data: has 3 fields, expected 6" },
    ]);
    expect(s.failures_by_kind).toEqual(expect.arrayContaining([{ kind: "bad data", rows: 3 }, { kind: "unknown customer", rows: 1 }, { kind: "unknown product", rows: 1 }]));
    expect(await ownerOne("SELECT i.unit_price FROM orders o JOIN order_items i USING (org_id, order_id) WHERE o.org_id = $1 AND o.source_ref = 'GOOD-1'", [admin.orgId])).toEqual({ unit_price: 500 });
    expect(await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND source_ref = 'Quoted, ref'", [admin.orgId])).toEqual({ n: 1 });
  });

  it("asks for a retry, with a growing delay, when a write fails, and leaves nothing half-written", async () => {
    const admin = await sharedCompany("A");
    const csv = goodCsv(5);
    const importId = await startImport(admin, csv);
    const before = await ordersOf(admin);
    const [message] = messagesFor(admin, importId, csv);
    // Break the database for a moment, like Neon refusing a write: the
    // connector loses INSERT on import_rows (fileParallelism is off, so no other test runs now).
    await asOwner((db) => db.query("REVOKE INSERT ON import_rows FROM stockroom_app"));
    try {
      const result = await deliver([message], undefined, 3);
      expect(result.explicitAcks).toHaveLength(0);
      expect(result.retryMessages).toHaveLength(1);
    } finally {
      await asOwner((db) => db.query("GRANT INSERT ON import_rows TO stockroom_app"));
    }
    // The orders were rolled back with the failed transaction, so the retry writes them exactly once.
    expect(await ordersOf(admin)).toBe(before);
    await deliver([message], undefined, 4);
    expect(await ordersOf(admin)).toBe(before + 5);
    // The delay grows with each attempt, up to a minute. (The test harness doesn't report the delay it was given.)
    expect([1, 3, 6, 9].map(retryDelay)).toEqual([10, 30, 60, 60]);
  });

  it("the dead-letter consumer marks a dead message's unfinished rows failed, so the import still finishes", async () => {
    const admin = await sharedCompany("A");
    const csv = goodCsv(60);
    const importId = await startImport(admin, csv);
    const [first, second] = messagesFor(admin, importId, csv);
    await deliver([first]);
    // The second message ran out of retries and was moved to the dead-letter queue.
    const result = await deliverDeadLetters([second]);
    expect(result.explicitAcks).toHaveLength(1);
    const s = await status(admin, importId);
    expect(s).toMatchObject({ status: "finished", finished: true, rows_done: 50, rows_failed: 10, rows_waiting: 0 });
    expect(s.failed_rows[0]).toEqual({ line: 52, reason: DEAD_LETTER_REASON });
    // A dead letter for rows that WERE written changes nothing.
    await deliverDeadLetters([first]);
    expect(await status(admin, importId)).toMatchObject({ rows_done: 50, rows_failed: 10 });
  });

  it("drops a malformed message instead of retrying it forever", async () => {
    const result = await deliver([{ hello: "world" }, "not even an object"]);
    expect(result.explicitAcks).toHaveLength(2);
    expect(result.retryMessages).toHaveLength(0);
  });
});

describe("the sample CSV used for testing in Claude and ChatGPT", () => {
  it("imports 7 rows and reports 5 failed rows, on lines 5, 6, 7, 8 and 12", async () => {
    const admin = await sharedCompany("A");
    const importId = await startImport(admin, sampleCsv);
    await deliver(messagesFor(admin, importId, sampleCsv));
    const s = await status(admin, importId);
    expect(s).toMatchObject({ status: "finished", total_rows: 12, rows_done: 7, rows_failed: 5 });
    expect(s.failed_rows.map((f: { line: number }) => f.line)).toEqual([5, 6, 7, 8, 12]);
  });
});

describe("get_import_status", () => {
  it("keeps the answer small: 10 failed rows listed, the rest counted by kind", async () => {
    const admin = await sharedCompany("A");
    const lines = Array.from({ length: 30 }, (_, i) => `BAD-${i},2026-03-01,999,1,1,`);
    const csv = [HEADER, ...lines].join("\n");
    const importId = await startImport(admin, csv);
    await deliver(messagesFor(admin, importId, csv));
    const response = await callTool("get_import_status", { import_id: importId }, admin.token);
    expect(response.structuredContent.failed_rows).toHaveLength(10);
    expect(response.structuredContent.failures_by_kind).toEqual([{ kind: "unknown customer", rows: 30 }]);
    expect(response.content[0].text).toMatch(/20 more failed row\(s\): unknown customer 30/);
  });

  it("with no id shows the caller's latest import, and says so when there is none", async () => {
    const admin = await sharedCompany("A");
    const none = await callTool("get_import_status", {}, admin.token);
    expect(none.content[0].text).toMatch(/haven't started any imports/);
    await startImport(admin, goodCsv(1, "FIRST"));
    const latest = await startImport(admin, goodCsv(2, "SECOND"));
    expect((await status(admin)).import_id).toBe(latest);
  });
});
