import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import {
  COMPLETE_TASK_SQL,
  CONFIRM_TASK_SQL,
  COUNT_ORDERS_SQL,
  END_REPORT_SQL,
  ORDER_PAGE_SQL,
  PUBLISH_REPORT_SQL,
  RUN_SQL,
  SAVE_REPORT_SQL,
  SET_COUNT_SQL,
  SET_STAGE_SQL,
  SET_WAITING_STAGE_SQL,
  type ReportKind,
  type ReportStatus,
} from "./report-queries";
import { errorCode, forTenant, type Db } from "./tenant";
import { rightNow, type DatabaseName, type TenantEnvelope } from "./tenant-context";

// ---------------------------------------------------------------------------
// THE generate_sales_report WORKFLOW (step 13, extended in step 14). One run
// builds one company's sales report as a series of DURABLE STEPS. Two kinds
// of run share it:
//   year_end (start_sales_report, params v1): a calendar year, then an admin
//            approves it and it is published (step 13);
//   task     (generate_sales_report, params v2): 1 to 36 months, followed as
//            an MCP task; over 12 months the starter must first confirm the
//            size; the saved report is the task's result (step 14).
//
//   count orders            how many orders the period holds (for progress
//                           and the confirmation form)
//   wait for confirmation   (task over 12 months) step.waitForEvent until the
//                           starter answers through tasks/update
//   check confirmation      re-checks in D1 that the starter is STILL a member,
//                           then continues, or ends the task as cancelled
//   read orders page 1..n   one page of the period's orders each, keyset-paged;
//                           returns only that page's small partial totals
//   compute totals          adds the pages up (no database: pure arithmetic)
//   save report             writes the totals to the reports row: a task is
//                           now completed; a year-end report waits for approval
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
/** The event type tasks/update sends when the starter answers the size confirmation (step 14). */
export const CONFIRM_EVENT = "report-confirmation";
/** How long a task over 12 months waits for its starter's answer before it is cancelled. */
export const CONFIRM_TIMEOUT = "1 day";
/** Reports longer than this many months need the starter's confirmation first. */
export const CONFIRM_ABOVE_MONTHS = 12;
/** Orders per page: small pages keep each step short and its saved result small (well under the 1 MiB step limit). */
export const ORDERS_PER_PAGE = 50;
/** At most this many pages (20,000 orders), so a run can never loop forever. */
export const MAX_PAGES = 400;
/** How many products and customers the report lists. */
export const TOP_N = 10;

/** Retries for every step that does work: 3 more tries, waiting 5 s, 10 s, 20 s, each try cut off after 1 minute. */
const STEP_CONFIG: WorkflowStepConfig = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" };

const Envelope = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) });

/**
 * The run's params. Checked again here, because a Workflow can be started by
 * anything holding the binding. v1: a year-end report (step 13). v2: a report
 * task over a period (step 14).
 */
export const ReportParams = z.discriminatedUnion("v", [
  z.object({ v: z.literal(1), envelope: Envelope, runId: z.uuid(), year: z.number().int().min(2000).max(2100) }),
  z.object({
    v: z.literal(2),
    envelope: Envelope,
    runId: z.uuid(),
    /** First day of the period's first month, YYYY-MM-01. */
    start: z.string().regex(/^(20\d\d)-(0[1-9]|1[0-2])-01$/),
    months: z.number().int().min(1).max(36),
  }),
]);
export type ReportParams = z.infer<typeof ReportParams>;

/** The span a report covers: its first day and how many whole months. */
export type Period = { start: string; months: number };

/** The calendar year as a period. */
export const yearPeriod = (year: number): Period => ({ start: `${year}-01-01`, months: 12 });

/** First day after the period, YYYY-MM-DD. */
export function periodEnd(period: Period): string {
  const [y, m] = period.start.split("-").map(Number) as [number, number];
  const index = y * 12 + (m - 1) + period.months;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}-01`;
}

/** The period's first month as year * 12 + month - 1 (ORDER_PAGE_SQL's $6), so its months count from 1. */
const firstMonthIndex = (period: Period): number => {
  const [y, m] = period.start.split("-").map(Number) as [number, number];
  return y * 12 + (m - 1);
};

/** What tasks/update sends when the starter answers: which company and person, and the answer. */
export const ConfirmationPayload = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1), accept: z.boolean() });
export type ConfirmationPayload = z.infer<typeof ConfirmationPayload>;

/** What approve_report sends: which company it is for and who approved. Never a role. */
export const ApprovalPayload = z.object({ orgId: z.string().min(1), approverId: z.string().min(1), requestId: z.string().min(1) });
export type ApprovalPayload = z.infer<typeof ApprovalPayload>;

/** Partial totals of one page (or, added up, of the whole year). Keys are ids as text. */
export type Totals = {
  orders: number;
  units: number;
  revenue: number;
  /** Index 0 = the period's first month (January for a year-end report). */
  monthOrders: number[];
  monthRevenue: number[];
  products: Record<string, { name: string; units: number; revenue: number }>;
  customers: Record<string, { name: string; city: string; orders: number; revenue: number }>;
};

/** The finished report: what is saved on the reports row and shown by get_report_status (and, for a task, returned by tasks/get). */
export type ReportSummary = {
  /** The year the period starts in. */
  year: number;
  /** The period covered: first month, last month (YYYY-MM) and how many months. */
  period?: { from: string; to: string; months: number };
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
    const params = parsed.data;
    const { envelope, runId } = params;
    const kind: ReportKind = params.v === 1 ? "year_end" : "task";
    const period: Period = params.v === 1 ? yearPeriod(params.year) : { start: params.start, months: params.months };
    const year = Number(period.start.slice(0, 4));
    const log = { orgId: envelope.orgId, requestId: envelope.requestId, runId, kind };

    try {
      // 1. How many orders? Gives the progress its scale and the confirmation form its size.
      const counted = await step.do("count orders", STEP_CONFIG, () => countOrders(envelope, runId, period, kind));
      if (counted.refused) return { status: counted.status };

      // 2. A task over 12 months waits for its starter to confirm the size (the task is input_required).
      if (kind === "task" && period.months > CONFIRM_ABOVE_MONTHS) {
        let answer: unknown;
        try {
          answer = (await step.waitForEvent<ConfirmationPayload>("wait for confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT })).payload;
        } catch {
          const ended = await step.do("mark unconfirmed", STEP_CONFIG, () =>
            endReport(envelope, runId, "cancelled", `Cancelled: nobody confirmed this ${period.months}-month report within ${CONFIRM_TIMEOUT}. Ask for it again if it is still needed.`),
          );
          return { status: ended };
        }
        // Authority at run time: the answer must be the starter's, and the starter still a member NOW.
        const confirmed = await step.do("check confirmation", STEP_CONFIG, () => confirmTask(envelope, runId, answer));
        if (confirmed !== "running") return { status: confirmed };
      }

      // 3. Read the period's orders, one page per step.
      const totalPages = Math.max(1, Math.ceil(counted.orders / ORDERS_PER_PAGE));
      const pages: Totals[] = [];
      let cursor = 0;
      for (let n = 1; n <= MAX_PAGES; n++) {
        const after = cursor; // the value this step was planned with, even if the step is replayed
        const progress = pageProgress(n, totalPages);
        const page = await step.do(`read orders page ${n}`, STEP_CONFIG, () => readPage(envelope, runId, period, after, n, progress, kind));
        if (page.refused) return { status: kind === "task" ? "cancelled" : "refused" };
        pages.push(page.totals);
        cursor = page.lastOrderId;
        if (!page.more) break;
      }

      // 4. Add the pages up. Pure, but still a step, so its result is saved and shows as a stage.
      const summary = await step.do("compute totals", STEP_CONFIG, async () => summarize(year, pages, period));

      // 5. Save the totals. A task is now completed: its result is this report.
      if (kind === "task") {
        const done = await step.do("save report", STEP_CONFIG, () => completeTask(envelope, runId, summary));
        console.log("Report task finished", { ...log, status: done });
        return { status: done };
      }
      // A year-end report now waits for an admin.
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

/** How a run that lost its starter ends: a year-end report is refused, a task is cancelled. */
const stoppedStatus = (kind: ReportKind) => (kind === "task" ? "cancelled" : "refused");

/** The starter's company database, if they are still a member; otherwise ends the run (refused, or cancelled for a task). */
async function starterDatabase(envelope: TenantEnvelope, runId: string, kind: ReportKind = "year_end"): Promise<DatabaseName | null> {
  const right = await rightNow(envelope.orgId, envelope.userId);
  if (!right.database) throw new NonRetryableError("The company's database is unknown.");
  if (!right.role) {
    const verb = kind === "task" ? "Cancelled" : "Stopped";
    await endReport(envelope, runId, stoppedStatus(kind), `${verb}: the person who started this report is no longer a member of this company, so it was not finished.`, right.database);
    return null;
  }
  return right.database;
}

/** Progress after page n of about `total`: 5% for counting, up to 90% while reading, the rest for adding up and saving. */
export const pageProgress = (n: number, total: number): number => Math.min(90, 5 + Math.floor((85 * (n - 1)) / Math.max(1, total)));

type CountResult = { refused: true; status: ReportStatus } | { refused: false; orders: number };

/** STEP: counts the period's orders and saves the count. Reads (and writes the same count) only, so it is safe to repeat. */
export async function countOrders(envelope: TenantEnvelope, runId: string, period: Period, kind: ReportKind = "year_end"): Promise<CountResult> {
  const database = await starterDatabase(envelope, runId, kind);
  if (!database) return { refused: true, status: stoppedStatus(kind) };
  return forTenant({ orgId: envelope.orgId, database }, async (db) => {
    const run = (await db.query<{ status: ReportStatus }>(RUN_SQL, [envelope.orgId, runId])).rows[0];
    if (!run) throw new NonRetryableError("No report row for this run in this company.");
    if (run.status !== "running" && run.status !== "awaiting_confirmation") return { refused: true, status: run.status };
    const orders = (await db.query<{ orders: number }>(COUNT_ORDERS_SQL, [envelope.orgId, period.start, periodEnd(period)])).rows[0]?.orders ?? 0;
    await db.query(SET_COUNT_SQL, [envelope.orgId, runId, orders]);
    if (run.status === "awaiting_confirmation") {
      await db.query(SET_WAITING_STAGE_SQL, [envelope.orgId, runId]);
    } else {
      await db.query(SET_STAGE_SQL, [envelope.orgId, runId, `counted ${orders} orders`, 5]);
    }
    return { refused: false, orders };
  });
}

/**
 * STEP: the starter's answer has arrived (through tasks/update). Right before
 * the task goes on, check that the answer is for THIS company and from the
 * person who started it, and re-check in D1 that they are STILL a member: they
 * may have been removed while the task waited. Otherwise, or if they declined,
 * the task ends as cancelled with the reason, and no orders are read.
 */
export async function confirmTask(envelope: TenantEnvelope, runId: string, payload: unknown): Promise<ReportStatus> {
  const answer = ConfirmationPayload.safeParse(payload);
  if (!answer.success || answer.data.orgId !== envelope.orgId || answer.data.userId !== envelope.userId) {
    return endReport(envelope, runId, "cancelled", "Cancelled: the confirmation did not come from the person who asked for this report, so it was not run.");
  }
  const starter = await rightNow(envelope.orgId, envelope.userId);
  if (!starter.database) throw new NonRetryableError("The company's database is unknown.");
  if (!starter.role) {
    console.warn("Report task cancelled at confirmation", { orgId: envelope.orgId, requestId: answer.data.requestId, runId });
    return endReport(envelope, runId, "cancelled", "Cancelled: the person who asked for this report is no longer a member of this company, so it was not run.", starter.database);
  }
  if (!answer.data.accept) {
    return endReport(envelope, runId, "cancelled", "Cancelled: you chose not to run this report.", starter.database);
  }
  return forTenant({ orgId: envelope.orgId, database: starter.database }, async (db) => {
    await db.query(CONFIRM_TASK_SQL, [envelope.orgId, runId]);
    return statusOf(db, envelope.orgId, runId);
  });
}

/** STEP: one page of orders after `after`, as partial totals. Reads only (plus the stage text), so it is safe to repeat. */
export async function readPage(
  envelope: TenantEnvelope,
  runId: string,
  period: Period,
  after: number,
  n: number,
  progress = 0,
  kind: ReportKind = "year_end",
): Promise<PageResult> {
  const database = await starterDatabase(envelope, runId, kind);
  if (!database) return { refused: true };
  return forTenant({ orgId: envelope.orgId, database }, async (db) => {
    const run = (await db.query<{ status: ReportStatus }>(RUN_SQL, [envelope.orgId, runId])).rows[0];
    // The row must be THIS company's (the query and row-level security both say so).
    if (!run) throw new NonRetryableError("No report row for this run in this company.");
    if (run.status !== "running") return { refused: true };
    await db.query(SET_STAGE_SQL, [envelope.orgId, runId, `reading orders (page ${n})`, progress]);
    const rows = (
      await db.query<{ order_id: number; month: number; customer_id: number; customer: string; city: string; product_id: number | null; product: string | null; quantity: number | null; unit_price: number | null }>(
        ORDER_PAGE_SQL,
        [envelope.orgId, period.start, periodEnd(period), after, ORDERS_PER_PAGE, firstMonthIndex(period)],
      )
    ).rows;
    return { refused: false, ...pageTotals(rows, period.months) };
  });
}

/** Turns one page's rows (one per order line) into partial totals. Exported for tests. */
export function pageTotals(
  rows: { order_id: number; month: number; customer_id: number; customer: string; city: string; product_id: number | null; product: string | null; quantity: number | null; unit_price: number | null }[],
  months = 12,
): { totals: Totals; lastOrderId: number; more: boolean } {
  const totals = emptyTotals(months);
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

function emptyTotals(months = 12): Totals {
  return { orders: 0, units: 0, revenue: 0, monthOrders: Array(months).fill(0), monthRevenue: Array(months).fill(0), products: {}, customers: {} };
}

/** YYYY-MM of the period's month number i (0 = its first month). */
function monthLabel(period: Period, i: number): string {
  const index = firstMonthIndex(period) + i;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** STEP (pure): adds the pages up into the finished report. Same pages in, same report out. Exported for tests. */
export function summarize(year: number, pages: Totals[], period: Period = yearPeriod(year)): ReportSummary {
  const months = period.months;
  const all = emptyTotals(months);
  for (const p of pages) {
    all.orders += p.orders;
    all.units += p.units;
    all.revenue += p.revenue;
    for (let m = 0; m < months; m++) {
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
    period: { from: monthLabel(period, 0), to: monthLabel(period, months - 1), months },
    orders: all.orders,
    units: all.units,
    revenue_pkr: all.revenue,
    by_month: all.monthOrders.map((orders, m) => ({ month: monthLabel(period, m), orders, revenue_pkr: all.monthRevenue[m]! })),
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

/** STEP (task): saves the totals and completes the task; this report is its result. Returns the status afterwards. */
export async function completeTask(envelope: TenantEnvelope, runId: string, summary: ReportSummary): Promise<ReportStatus> {
  const database = await starterDatabase(envelope, runId, "task");
  if (!database) return "cancelled";
  return forTenant({ orgId: envelope.orgId, database }, async (db) => {
    await db.query(COMPLETE_TASK_SQL, [envelope.orgId, runId, JSON.stringify(summary)]);
    return statusOf(db, envelope.orgId, runId);
  });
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

/** STEP: ends an unfinished run as refused, expired, failed or (a task) cancelled. A finished run is left as it is. Returns the status afterwards. */
export async function endReport(
  envelope: TenantEnvelope,
  runId: string,
  status: "refused" | "expired" | "failed" | "cancelled",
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
