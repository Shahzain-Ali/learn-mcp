import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { expect } from "vitest";
import { callTool, ownerOne, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// Helpers for the year-end report tests (step 13). Runs are started through
// the real start_sales_report tool, so each test also goes through the token
// check, the tenant context and the write limit, like a real client.
// ---------------------------------------------------------------------------

/** The year the demo data covers (orders from Dec 2025 to Nov 2026, plus each test company's secret order in Dec 2026). */
export const YEAR = 2026;

/** Starts a report through the tool and returns its run id. */
export async function startReport(user: TestUser, year = YEAR): Promise<string> {
  const response = await callTool("start_sales_report", { year }, user.token);
  expect(response.isError, response.content?.[0]?.text).toBeFalsy();
  return response.structuredContent.run_id;
}

/** get_report_status as this user. */
// `any`: a tool result, as callTool returns it.
export const reportStatus = (user: TestUser, runId?: string): Promise<any> => callTool("get_report_status", runId ? { run_id: runId } : {}, user.token);

/** The report row, read as the owner (row-level security bypassed), from the company's own database. */
// `any`: each test reads only the columns it checks.
export const reportRow = (user: TestUser, runId: string): Promise<any> =>
  ownerOne("SELECT status, stage, summary, reason, approved_by, published_at FROM reports WHERE org_id = $1 AND run_id = $2", [user.orgId, runId], user.database);

/** Waits until the report row reaches one of these statuses (the Workflow runs in the background). */
export async function waitForRow(user: TestUser, runId: string, statuses: string[], timeoutMs = 30_000): Promise<any> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const row = await reportRow(user, runId);
    if (row && statuses.includes(row.status)) return row;
    if (Date.now() > until) throw new Error(`Report ${runId} is ${row?.status ?? "missing"} (stage: ${row?.stage}); expected ${statuses.join(" or ")}.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The year's totals straight from the orders, as the owner: the ground truth a report must match. */
export async function groundTruth(user: TestUser, year = YEAR): Promise<{ orders: number; revenue: number; units: number }> {
  const row = await ownerOne(
    `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity * i.unit_price), 0)::int AS revenue, coalesce(sum(i.quantity), 0)::int AS units
       FROM orders o LEFT JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`,
    [user.orgId, `${year}-01-01`, `${year + 1}-01-01`],
    user.database,
  );
  return row;
}

/**
 * Captures the Workflow runs started from now on, so a test can change how
 * they behave (fail a step, skip retry waits, deliver or time out the
 * approval) and wait for their end. Always call dispose() in a finally block,
 * so captured runs and changes don't leak into the next test.
 */
export const captureRuns = () => introspectWorkflow(env.REPORT_WORKFLOW);
