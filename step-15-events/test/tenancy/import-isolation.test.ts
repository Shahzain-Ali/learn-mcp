import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, ownerOne, setRole } from "../helpers";
import { deliver, goodCsv, HEADER, importedOrdersOf, messagesFor, ordersOf, startImport, status } from "../import-helpers";
import { dedicatedCompany, memberOf, SECRET_IDS, sharedCompany } from "./fixtures";

// ---------------------------------------------------------------------------
// IMPORTS STAY IN THEIR COMPANY (step 12). Every queue message carries the
// tenant envelope; the consumer re-checks it, and the import's own company
// and starter, before it writes. And AUTHORITY AT RUN TIME: the starter's
// membership and role are read again before every batch, so a user removed
// or demoted mid-import stops the remaining batches.
// ---------------------------------------------------------------------------

const removeFromCompany = (userId: string, orgId: string) =>
  env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(userId, orgId).run();

describe("the tenant envelope is re-checked before every write", () => {
  it("a message that names another company can't write into either company", async () => {
    const a = await sharedCompany("A");
    const c = await sharedCompany("C");
    const csv = goodCsv(10);
    const importId = await startImport(a, csv);
    const [message] = messagesFor(a, importId, csv);
    const [aBefore, cBefore] = [await ordersOf(a), await ordersOf(c)];
    // The same import, but the envelope says company C (and C's admin).
    const result = await deliver([{ ...message!, envelope: { ...message!.envelope, orgId: c.orgId, userId: c.userId } }]);
    expect(result.explicitAcks).toHaveLength(1); // dropped, not retried: retrying can't make it C's import
    expect([await ordersOf(a), await ordersOf(c)]).toEqual([aBefore, cBefore]);
    expect((await ownerOne("SELECT count(*)::int AS n FROM import_rows WHERE import_id = $1", [importId])).n).toBe(0);
  });

  it("a message whose user isn't the import's starter writes nothing, even within the right company", async () => {
    const a = await sharedCompany("A");
    const otherAdmin = await memberOf(a, "other-admin");
    await setRole(otherAdmin.userId, a.orgId, "admin");
    const csv = goodCsv(10);
    const importId = await startImport(a, csv);
    const [message] = messagesFor(a, importId, csv);
    const before = await ordersOf(a);
    await deliver([{ ...message!, envelope: { ...message!.envelope, userId: otherAdmin.userId } }]);
    expect(await ordersOf(a)).toBe(before);
  });

  it("another company's customer and product ids read as unknown, so nothing is written for that company", async () => {
    const a = await sharedCompany("A");
    const c = await sharedCompany("C");
    const csv = [HEADER, `STEAL-1,2026-03-01,${SECRET_IDS.C.id},1,1,`, `STEAL-2,2026-03-01,1,${SECRET_IDS.C.id},1,`].join("\n");
    const importId = await startImport(a, csv);
    const cBefore = await ordersOf(c);
    await deliver(messagesFor(a, importId, csv));
    expect((await status(a, importId)).failed_rows).toEqual([
      { line: 2, reason: `unknown customer: customer_id ${SECRET_IDS.C.id} was not found` },
      { line: 3, reason: `unknown product: product_id ${SECRET_IDS.C.id} was not found` },
    ]);
    expect(await ordersOf(c)).toBe(cBefore);
  });

  it("a dedicated company's import is written to its own database only", async () => {
    const b = await dedicatedCompany("B");
    const csv = goodCsv(5);
    const importId = await startImport(b, csv);
    const before = await ordersOf(b);
    await deliver(messagesFor(b, importId, csv));
    expect(await ordersOf(b)).toBe(before + 5);
    expect((await ownerOne("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [b.orgId], "shared")).n).toBe(0);
    expect((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [b.orgId], "shared")).n).toBe(0);
    expect((await status(b, importId)).rows_done).toBe(5);
  });
});

describe("get_import_status shows only the caller's own imports", () => {
  it("another company's admin, and a member of the same company, can't see an import they didn't start", async () => {
    const a = await sharedCompany("A");
    const c = await sharedCompany("C");
    const member = await memberOf(a);
    const importId = await startImport(a, goodCsv(3));
    for (const who of [c, member]) {
      const response = await callTool("get_import_status", { import_id: importId }, who.token);
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toMatch(/No import .* was found among the imports you started in this company/);
      expect(JSON.stringify(response)).not.toContain("OLD-");
    }
  });
});

describe("authority at run time: the starter's rights are re-checked before every batch", () => {
  it("a user removed mid-import: the batches already written stay, the remaining ones are refused, not written", async () => {
    const a = await sharedCompany("A");
    const csv = goodCsv(120); // 3 messages: 50, 50, 20
    const importId = await startImport(a, csv);
    const [first, second, third] = messagesFor(a, importId, csv);
    const before = await ordersOf(a);
    await deliver([first]);
    expect(await ordersOf(a)).toBe(before + 50);

    await removeFromCompany(a.userId, a.orgId); // removed while the import runs

    const result = await deliver([second, third]);
    expect(result.explicitAcks).toHaveLength(2); // refused for good, not retried
    expect(await ordersOf(a)).toBe(before + 50);
    expect(await importedOrdersOf(a, importId)).toBe(50);
    const row = await ownerOne("SELECT status, reason FROM imports WHERE org_id = $1 AND import_id = $2", [a.orgId, importId]);
    expect(row).toEqual({ status: "refused", reason: expect.stringMatching(/no longer a member of this company/) });
    // A late redelivery of a refused import still writes nothing.
    await deliver([third]);
    expect(await ordersOf(a)).toBe(before + 50);
  });

  it("a user demoted to member mid-import: the remaining batches are refused", async () => {
    const a = await sharedCompany("A");
    const csv = goodCsv(100);
    const importId = await startImport(a, csv);
    const [first, second] = messagesFor(a, importId, csv);
    const before = await ordersOf(a);
    await deliver([first]);
    await setRole(a.userId, a.orgId, "member");
    await deliver([second]);
    expect(await ordersOf(a)).toBe(before + 50);
    // The status tool still answers them (reading is allowed), and says why it stopped.
    const s = await status(a, importId);
    expect(s).toMatchObject({ status: "refused", finished: true, rows_done: 50, rows_failed: 0, rows_waiting: 50 });
    expect(s.reason).toMatch(/no longer a company admin/);
  });
});
