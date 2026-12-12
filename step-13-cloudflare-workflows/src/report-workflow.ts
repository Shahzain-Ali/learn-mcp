import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import {
  END_REPORT_SQL,
  ORDER_PAGE_SQL,
  PUBLISH_REPORT_SQL,
  RUN_SQL,
  SAVE_REPORT_SQL,
  SET_STAGE_SQL,
  type ReportStatus,
} from "./report-queries";
import { errorCode, forTenant, type Db } from "./tenant";
import { rightNow, type DatabaseName, type TenantEnvelope } from "./tenant-context";

// ---------------------------------------------------------------------------
// THE generate_sales_report WORKFLOW (step 13). One run builds one company's
// year-end sales report as a series of DURABLE STEPS:
//
//   read orders page 1..n   one page of the year's orders each, keyset-paged;
//                           returns only that page's small partial totals
//   compute totals          adds the pages up (no database: pure arithmetic)
//   save report             writes the totals to the reports row, which now
//                           waits for approval
//   wait for approval       step.waitForEvent: the instance sleeps (no CPU,
//                           no cost) until approve_report sends the event,
//                           or APPROVAL_TIMEOUT passes
//   check approval and publish
//                           re-checks in D1 that the approver is STILL an
//                           admin and the starter STILL a member, then
//                           publishes, or ends the run as refused
//
// Cloudflare saves each step's return value. If the Worker crashes or is
// redeployed mid-run, the run resumes: finished steps are not run again, their
// saved results are handed back. A step that throws is retried (STEP_CONFIG).
// So every step must be IDEMPOTENT (same result if it runs twice):
//   - the page reads only read, and keyset paging reads the same orders again;
//   - compute totals is pure: same pages in, same totals out;
//   - save, publish and end are UPDATEs of ONE row (org_id, run_id) to fixed
//     values, guarded by the status they move from, so a second run changes
//     nothing (db/migrations/0012_reports.sql).
// Anything that differs between runs (ids, the time) is decided OUTSIDE the
// steps by the tool, or by Postgres inside the one UPDATE that keeps it.
//
// TENANCY: the run's params carry the tenant envelope (company, starter,
// request), never a role. Every step that touches data re-reads the person's
// right in D1 first (rightNow) and runs its queries through forTenant, the
// tenant router, with the company from the envelope.
// ---------------------------------------------------------------------------

/** The event type approve_report sends and the wait step listens for. */
export const APPROVAL_EVENT = "report-approval";
/** How long a saved report waits for an admin before it expires. */
export const APPROVAL_TIMEOUT = "7 days";
/** Orders per page: small pages keep each step short and its saved result small (well under the 1 MiB step limit). */
export const ORDERS_PER_PAGE = 50;
/** At most this many pages (20,000 orders), so a run can never loop forever. */
export const MAX_PAGES = 400;
/** How many products and customers the report lists. */
export const TOP_N = 10;

/** Retries for every step that does work: 3 more tries, waiting 5 s, 10 s, 20 s, each try cut off after 1 minute. */
const STEP_CONFIG: WorkflowStepConfig = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" };

/** The run's params. Checked again here, because a Workflow can be started by anything holding the binding. */
export const ReportParams = z.object({
  v: z.literal(1),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  runId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof ReportParams>;

/** What approve_report sends: which company it is for and who approved. Never a role. */
export const ApprovalPayload = z.object({ orgId: z.string().min(1), approverId: z.string().min(1), requestId: z.string().min(1) });
export type ApprovalPayload = z.infer<typeof ApprovalPayload>;

/** Partial totals of one page (or, added up, of the whole year). Keys are ids as text. */
export type Totals = {
  orders: number;
  units: number;
  revenue: number;
  /** Index 0 = January. */
  monthOrders: number[];
  monthRevenue: number[];
  products: Record<string, { name: string; units: number; revenue: number }>;
  customers: Record<string, { name: string; city: string; orders: number; revenue: number }>;
};

/** The finished report: what is saved on the reports row and shown by get_report_status. */
export type ReportSummary = {
  year: number;
  orders: number;
  units: number;
  revenue_pkr: number;
  by_month: { month: string; orders: number; revenue_pkr: number }[];
  top_products: { product: string; units: number; revenue_pkr: number }[];
  top_customers: { customer: string; city: string; orders: number; revenue_pkr: number }[];
};

type PageResult = { refused: true } | { refused: false; totals: Totals; lastOrderId: number; more: boolean };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ status: ReportStatus }> {
    const parsed = ReportParams.safeParse(event.payload);
    // Can't tell whose run it is, so nothing can be recorded. Retrying won't fix it.
    if (!parsed.success) throw new NonRetryableError("The report run's params are malformed.");
    const { envelope, runId, year } = parsed.data;
    const log = { orgId: envelope.orgId, requestId: envelope.requestId, runId };

    try {
      // 1. Read the year's orders, one page per step.
      const pages: Totals[] = [];
      let cursor = 0;
      for (let n = 1; n <= MAX_PAGES; n++) {
        const after = cursor; // the value this step was planned with, even if the step is replayed
        const page = await step.do(`read orders page ${n}`, STEP_CONFIG, () => readPage(envelope, runId, year, after, n));
        if (page.refused) return { status: "refused" };
        pages.push(page.totals);
        cursor = page.lastOrderId;
        if (!page.more) break;
      }

      // 2. Add the pages up. Pure, but still a step, so its result is saved and shows as a stage.
      const summary = await step.do("compute totals", STEP_CONFIG, async () => summarize(year, pages));

      // 3. Save the totals; the run now waits for an admin.
      const saved = await step.do("save report", STEP_CONFIG, () => saveReport(envelope, runId, summary));
      if (saved !== "awaiting_approval") return { status: saved };

      // 4. Wait for approve_report. A paused instance uses no CPU while it waits.
      let approval: unknown;
      try {
        approval = (await step.waitForEvent<ApprovalPayload>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
      } catch {
        // The only way the wait throws is its timeout: nobody approved in time.
        const ended = await step.do("mark expired", STEP_CONFIG, () =>
          endReport(envelope, runId, "expired", `No company admin approved this report within ${APPROVAL_TIMEOUT}. Start a new report to try again.`),
        );
        console.warn("Report expired", log);
        return { status: ended };
      }

      // 5. Authority at run time, then publish.
      const outcome = await step.do("check approval and publish", STEP_CONFIG, () => publishReport(envelope, runId, approval));
      console.log("Report run finished", { ...log, status: outcome });
      return { status: outcome };
    } catch (error) {
      // A step kept failing after its retries (or failed for good). Record it,
      // so get_report_status tells the user what happened, then let the
      // instance end as errored (visible in the Cloudflare dashboard).
      console.error("Report run failed", { ...log, code: errorCode(error) });
      await step
        .do("mark failed", STEP_CONFIG, () =>
          endReport(envelope, runId, "failed", "A step of this report kept failing after several attempts, so it was stopped. Start a new report to try again."),
        )
        .catch(() => undefined);
      throw error;
    }
  }
}

/** The starter's company database, if they are still a member; otherwise ends the run as refused. */
async function starterDatabase(envelope: TenantEnvelope, runId: string): Promise<DatabaseName | null> {
  const right = await rightNow(envelope.orgId, envelope.userId);
  if (!right.database) throw new NonRetryableError("The company's database is unknown.");
  if (!right.role) {
    await endReport(envelope, runId, "refused", "Stopped: the person who started this report is no longer a member of this company, so it was not finished.", right.database);
    return null;
  }
  return right.database;
}

/** STEP: one page of orders after `after`, as partial totals. Reads only (plus the stage text), so it is safe to repeat. */
export async function readPage(envelope: TenantEnvelope, runId: string, year: number, after: number, n: number): Promise<PageResult> {
  const database = await starterDatabase(envelope, runId);
  if (!database) return { refused: true };
  return forTenant({ orgId: envelope.orgId, database }, async (db) => {
    const run = (await db.query<{ status: ReportStatus }>(RUN_SQL, [envelope.orgId, runId])).rows[0];
    // The row must be THIS company's (the query and row-level security both say so).
    if (!run) throw new NonRetryableError("No report row for this run in this company.");
    if (run.status !== "running") return { refused: true };
    await db.query(SET_STAGE_SQL, [envelope.orgId, runId, `reading orders (page ${n})`]);
    const rows = (
      await db.query<{ order_id: number; month: number; customer_id: number; customer: string; city: string; product_id: number | null; product: string | null; quantity: number | null; unit_price: number | null }>(
        ORDER_PAGE_SQL,
        [envelope.orgId, `${year}-01-01`, `${year + 1}-01-01`, after, ORDERS_PER_PAGE],
      )
    ).rows;
    return { refused: false, ...pageTotals(rows) };
  });
}

/** Turns one page's rows (one per order line) into partial totals. Exported for tests. */
export function pageTotals(
  rows: { order_id: number; month: number; customer_id: number; customer: string; city: string; product_id: number | null; product: string | null; quantity: number | null; unit_price: number | null }[],
): { totals: Totals; lastOrderId: number; more: boolean } {
  const totals = emptyTotals();
  const orders = new Set<number>();
  const customerOrders = new Set<string>();
  for (const r of rows) {
    const m = r.month - 1;
    const customer = (totals.customers[String(r.customer_id)] ??= { name: r.customer, city: r.city, orders: 0, revenue: 0 });
    if (!orders.has(r.order_id)) {
      orders.add(r.order_id);
      totals.orders += 1;
      totals.monthOrders[m]! += 1;
    }
    if (!customerOrders.has(`${r.customer_id}:${r.order_id}`)) {
      customerOrders.add(`${r.customer_id}:${r.order_id}`);
      customer.orders += 1;
    }
    if (r.product_id === null || r.quantity === null || r.unit_price === null) continue; // an order with no lines
    const revenue = r.quantity * r.unit_price;
    totals.units += r.quantity;
    totals.revenue += revenue;
    totals.monthRevenue[m]! += revenue;
    customer.revenue += revenue;
    const product = (totals.products[String(r.product_id)] ??= { name: r.product ?? "", units: 0, revenue: 0 });
    product.units += r.quantity;
    product.revenue += revenue;
  }
  const lastOrderId = rows.length ? rows[rows.length - 1]!.order_id : 0;
  // A full page may have more after it; a short page is the last.
  return { totals, lastOrderId, more: orders.size === ORDERS_PER_PAGE };
}

function emptyTotals(): Totals {
  return { orders: 0, units: 0, revenue: 0, monthOrders: Array(12).fill(0), monthRevenue: Array(12).fill(0), products: {}, customers: {} };
}

/** STEP (pure): adds the pages up into the finished report. Same pages in, same report out. Exported for tests. */
export function summarize(year: number, pages: Totals[]): ReportSummary {
  const all = emptyTotals();
  for (const p of pages) {
    all.orders += p.orders;
    all.units += p.units;
    all.revenue += p.revenue;
    for (let m = 0; m < 12; m++) {
      all.monthOrders[m]! += p.monthOrders[m] ?? 0;
      all.monthRevenue[m]! += p.monthRevenue[m] ?? 0;
    }
    for (const [id, x] of Object.entries(p.products)) {
      const t = (all.products[id] ??= { name: x.name, units: 0, revenue: 0 });
      t.units += x.units;
      t.revenue += x.revenue;
    }
    for (const [id, x] of Object.entries(p.customers)) {
      const t = (all.customers[id] ??= { name: x.name, city: x.city, orders: 0, revenue: 0 });
      t.orders += x.orders;
      t.revenue += x.revenue;
    }
  }
  // Ties are broken by name, so the same data always gives the same order.
  const byRevenue = <T extends { revenue: number; name: string }>(a: T, b: T) => b.revenue - a.revenue || a.name.localeCompare(b.name);
  return {
    year,
    orders: all.orders,
    units: all.units,
    revenue_pkr: all.revenue,
    by_month: all.monthOrders.map((orders, m) => ({ month: `${year}-${String(m + 1).padStart(2, "0")}`, orders, revenue_pkr: all.monthRevenue[m]! })),
    top_products: Object.values(all.products)
      .sort(byRevenue)
      .slice(0, TOP_N)
      .map((p) => ({ product: p.name, units: p.units, revenue_pkr: p.revenue })),
    top_customers: Object.values(all.customers)
      .sort(byRevenue)
      .slice(0, TOP_N)
      .map((c) => ({ customer: c.name, city: c.city, orders: c.orders, revenue_pkr: c.revenue })),
  };
}

/** STEP: saves the totals and moves the run to awaiting_approval. Returns the run's status afterwards. */
export async function saveReport(envelope: TenantEnvelope, runId: string, summary: ReportSummary): Promise<ReportStatus> {
  const database = await starterDatabase(envelope, runId);
  if (!database) return "refused";
  return forTenant({ orgId: envelope.orgId, database }, async (db) => {
    await db.query(SAVE_REPORT_SQL, [envelope.orgId, runId, JSON.stringify(summary)]);
    return statusOf(db, envelope.orgId, runId);
  });
}

/**
 * STEP: the approval has arrived. Right before publishing, re-check in D1 that
 * the approver is STILL an admin of this company and the starter is STILL a
 * member: either may have lost the right while the run waited. If so, the run
 * ends as refused with the reason, and nothing is published.
 */
export async function publishReport(envelope: TenantEnvelope, runId: string, payload: unknown): Promise<ReportStatus> {
  const approval = ApprovalPayload.safeParse(payload);
  // An approval must be for THIS run's company. Only approve_report sends
  // events, to runs of the caller's own company, so this should never happen;
  // if it does, fail closed.
  if (!approval.success || approval.data.orgId !== envelope.orgId) {
    return endReport(envelope, runId, "refused", "Refused: the approval did not come from this company, so the report was not published.");
  }
  const approver = await rightNow(envelope.orgId, approval.data.approverId);
  const starter = await rightNow(envelope.orgId, envelope.userId);
  if (!starter.database) throw new NonRetryableError("The company's database is unknown.");
  if (approver.role !== "admin") {
    const reason = approver.role
      ? "Refused: the person who approved this report is no longer a company admin, so it was not published. Ask a current admin to start and approve a new report."
      : "Refused: the person who approved this report is no longer a member of this company, so it was not published. Ask a current admin to start and approve a new report.";
    console.warn("Report refused at publish time", { orgId: envelope.orgId, requestId: approval.data.requestId, runId, approverRole: approver.role ?? "none" });
    return endReport(envelope, runId, "refused", reason, starter.database);
  }
  if (!starter.role) {
    return endReport(envelope, runId, "refused", "Refused: the person who started this report is no longer a member of this company, so it was not published.", starter.database);
  }
  return forTenant({ orgId: envelope.orgId, database: starter.database }, async (db) => {
    await db.query(PUBLISH_REPORT_SQL, [envelope.orgId, runId, approval.data.approverId]);
    return statusOf(db, envelope.orgId, runId);
  });
}

/** STEP: ends an unfinished run as refused, expired or failed. A finished run is left as it is. Returns the status afterwards. */
export async function endReport(
  envelope: TenantEnvelope,
  runId: string,
  status: "refused" | "expired" | "failed",
  reason: string,
  database?: DatabaseName,
): Promise<ReportStatus> {
  const where = database ?? (await rightNow(envelope.orgId, envelope.userId)).database;
  if (!where) throw new NonRetryableError("The company's database is unknown.");
  return forTenant({ orgId: envelope.orgId, database: where }, async (db) => {
    await db.query(END_REPORT_SQL, [envelope.orgId, runId, status, reason]);
    return statusOf(db, envelope.orgId, runId);
  });
}

async function statusOf(db: Db, orgId: string, runId: string): Promise<ReportStatus> {
  const row = (await db.query<{ status: ReportStatus }>(RUN_SQL, [orgId, runId])).rows[0];
  if (!row) throw new NonRetryableError("No report row for this run in this company.");
  return row.status;
}
