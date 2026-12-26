import { describe, expect, it } from "vitest";
import { LIST_ORDERS_SQL, ORDER_STATEMENTS } from "../src/order-queries";
import type { Statement } from "../src/statement";
import { forTenant } from "../src/tenant";
import { asOwner, withoutTenant } from "./helpers";
import { runDataMatrix, twoCompanies, viaForTenant, type Runner } from "./matrix";
import { checkStatements } from "./query-check";

// ---------------------------------------------------------------------------
// A check that has never failed proves nothing. Each test here PLANTS a bug,
// shows which check catches it, then removes the bug. (vitest runs one file
// at a time, so no other test runs while a bug is planted.)
//
//   bug                                   data matrix   query check
//   1. a policy with WITH CHECK (true)    catches       -
//   2. a query outside forTenant          catches       -
//   3. a tool query with no org_id filter misses        catches
// ---------------------------------------------------------------------------

const GOOD_CHECK = "(org_id = current_setting('app.tenant_id', true))";

describe("planted bug 1: a policy whose WITH CHECK is true", () => {
  it("the data matrix catches it", async () => {
    const { a, b } = await twoCompanies();
    await asOwner((db) => db.query("ALTER POLICY tenant_isolation ON public.orders WITH CHECK (true)"));
    try {
      const failures = await runDataMatrix(viaForTenant, a.orgId, b.orgId);
      expect(failures).toContain("public.orders: A wrote a row for company B");
    } finally {
      // Remove the bug, then prove the matrix is green again.
      await asOwner((db) => db.query(`ALTER POLICY tenant_isolation ON public.orders WITH CHECK ${GOOD_CHECK}`));
    }
    expect(await runDataMatrix(viaForTenant, a.orgId, b.orgId)).toEqual([]);
  });
});

describe("planted bug 2: a query outside forTenant", () => {
  it("the data matrix catches it: with no company set, A can't even see its own rows", async () => {
    const { a, b } = await twoCompanies();
    // The bug: connect as the connector role but skip set_config.
    const outsideForTenant: Runner = (_orgId, run) => withoutTenant(run);
    const failures = await runDataMatrix(outsideForTenant, a.orgId, b.orgId);
    expect(failures).toEqual(expect.arrayContaining([expect.stringMatching(/^public\.orders: A saw 0 of its own \d+ row\(s\)$/)]));
  });
});

describe("planted bug 3: a tool query with no org_id in its WHERE clause", () => {
  const buggy: Statement = {
    name: "list_orders (planted bug: no org_id filter)",
    // Keep $1 in the SQL (Postgres needs every parameter used) but drop the filter.
    sql: LIST_ORDERS_SQL.replace("WHERE o.org_id = $1 AND", "WHERE $1::text IS NOT NULL AND"),
    sample: ORDER_STATEMENTS.find((s) => s.name === "list_orders")!.sample,
  };

  it("the data matrix CAN'T catch it, because row-level security still hides B's rows", async () => {
    const { a, b } = await twoCompanies();
    expect(buggy.sql).not.toBe(LIST_ORDERS_SQL);
    const params = buggy.sample(a.orgId);
    // Through forTenant the buggy query answers exactly like the correct one...
    const viaBuggy = await forTenant(a, (db) => db.query(buggy.sql, params));
    const viaGood = await forTenant(a, (db) => db.query(LIST_ORDERS_SQL, params));
    expect(viaBuggy.rows).toEqual(viaGood.rows);
    // ...and the matrix, which only sees what forTenant lets through, stays green.
    expect(await runDataMatrix(viaForTenant, a.orgId, b.orgId)).toEqual([]);
  });

  it("the query check catches it", async () => {
    const { a } = await twoCompanies();
    const failures = await checkStatements([buggy], a.orgId);
    expect(failures).toEqual([
      `${buggy.name}: no "org_id = $1" filter in its SQL`,
      `${buggy.name}: returns other companies' rows when row-level security is off`,
    ]);
  });
});
