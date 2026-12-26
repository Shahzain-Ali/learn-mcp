import { approvalFields, confirmAction } from "./confirmation";
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { writeLimit } from "./rate-limit";
import { CREATE_REPORT_SQL, END_REPORT_SQL, OPEN_REPORT_SQL, REPORT_SQL, REPORT_STATUSES, type ReportStatus } from "./report-queries";
import { APPROVAL_EVENT, type ApprovalPayload, type ReportParams, type ReportSummary } from "./report-workflow";
import { errorCode, forTenant } from "./tenant";
import { currentTenant, tenantEnvelope } from "./tenant-context";
import { errorResult, runTool, ToolError } from "./tool-result";

// ---------------------------------------------------------------------------
// YEAR-END REPORTS (step 13). Three plain tools drive the
// generate_sales_report Workflow (src/report-workflow.ts), so they work in
// every client today. Step 14 puts the standard MCP Tasks extension on top
// (src/report-tasks.ts: generate_sales_report); these stay as the fallback for
// clients without Tasks support, and get_report_status also reads tasks:
//
//   start_sales_report  records the report, starts a Workflow run with the
//                       tenant envelope as its params, and answers at once
//                       with the run id
//   get_report_status   where the run is, any error, and the totals once saved
//   approve_report      admins only: sends the approval event the run waits for
//
// None of them takes a company or user id: both come from the verified token
// (currentTenant). Reports are company-wide (an admin must see a member's
// report to approve it), and every lookup goes through forTenant, so another
// company's run id reads as "not found", exactly like a made-up one.
// ---------------------------------------------------------------------------

const RunId = z.uuid({ error: "Use the run_id that start_sales_report returned." });

const StartInput = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("The calendar year to report on, e.g. 2026. Leave out for the current year."),
});

const StartOutput = z.object({
  run_id: z.string(),
  year: z.number(),
  status: z.enum(REPORT_STATUSES),
  already_running: z.boolean().describe("True when this company already had an unfinished report for that year; its run_id is returned instead of starting a second one."),
});

const StatusInput = z.object({
  run_id: RunId.optional().describe("The report to check. Leave out for the company's latest report."),
});

const Summary = z.object({
  year: z.number(),
  orders: z.number(),
  units: z.number(),
  revenue_pkr: z.number(),
  best_month: z.object({ month: z.string(), revenue_pkr: z.number() }).nullable(),
  top_products: z.array(z.object({ product: z.string(), units: z.number(), revenue_pkr: z.number() })),
  top_customers: z.array(z.object({ customer: z.string(), city: z.string(), orders: z.number(), revenue_pkr: z.number() })),
  by_month: z.array(z.object({ month: z.string(), orders: z.number(), revenue_pkr: z.number() })),
});

const StatusOutput = z.object({
  run_id: z.string(),
  year: z.number(),
  kind: z.enum(["year_end", "task"]).describe("year_end: from start_sales_report (approved and published). task: from generate_sales_report (an MCP task)."),
  period: z.object({ from: z.string(), months: z.number() }),
  progress: z.number().describe("0 to 100."),
  status: z.enum(REPORT_STATUSES),
  stage: z.string().describe("What the run is doing now, in words."),
  finished: z.boolean(),
  started_at: z.string(),
  started_by_you: z.boolean(),
  published_at: z.string().nullable(),
  approved_by_you: z.boolean().nullable(),
  reason: z.string().nullable().describe("Why the report was refused, expired or failed, if it was."),
  summary: Summary.nullable().describe("The totals, once they are saved (awaiting_approval or published)."),
});

const ApproveInput = z.object({ run_id: RunId.describe("The report to approve: a run_id from start_sales_report or get_report_status.") });

const ApproveOutput = z.object({ run_id: z.string(), status: z.literal("approval_sent") });

/** The text the model reads for each status, so it knows what to do next. */
const NEXT_STEP: Record<ReportStatus, string> = {
  running: "Still building: check again in a few seconds with get_report_status.",
  awaiting_approval: "The totals are ready and waiting for a company admin to approve them with approve_report. It is not published until then.",
  published: "",
  refused: "Not published. Start a new report if it is still needed.",
  expired: "Not published. Start a new report if it is still needed.",
  failed: "Not published. Start a new report to try again.",
  // Report tasks (step 14).
  awaiting_confirmation: "It waits for the person who asked for it to confirm its size in their client (an MCP task in input_required).",
  completed: "",
  cancelled: "It was not finished. Ask for a new report if it is still needed.",
};

/** A finished report changes no more. */
const isFinished = (status: ReportStatus) => !["running", "awaiting_approval", "awaiting_confirmation"].includes(status);

export function registerReportTools(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Starts building the signed-in user's company's year-end sales report in the background and answers at once with a run_id. " +
        "The report adds up the year's orders (totals, revenue by month, top 10 products and customers), then waits for a company admin to approve it before it is published. " +
        "Use it when the user asks for a year-end, annual or yearly sales report. Then call get_report_status with the run_id to follow it, and approve_report (admins) to publish it. " +
        "If the company already has an unfinished report for that year, its run_id is returned instead of starting another. For quick numbers without approval use get_sales_summary instead.",
      inputSchema: StartInput.strict(),
      outputSchema: StartOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const tenant = currentTenant();
      const limited = await writeLimit(tenant, "start_sales_report"); // the per-user write limit (step 11), before anything else
      if (limited) return limited;
      const reportYear = year ?? new Date().getUTCFullYear();
      if (reportYear > new Date().getUTCFullYear()) return errorResult(`${reportYear} hasn't started yet. Choose this year or an earlier one.`);

      // The run id is decided HERE, outside the Workflow, so a retried step can't make a new one.
      const runId = crypto.randomUUID();
      let open: { run_id: string; status: ReportStatus } | undefined;
      try {
        open = await forTenant(tenant, async (db) => {
          const created = (await db.query(CREATE_REPORT_SQL, [tenant.orgId, runId, reportYear, tenant.userId])).rowCount;
          if (created) return undefined;
          return (await db.query<{ run_id: string; status: ReportStatus }>(OPEN_REPORT_SQL, [tenant.orgId, reportYear])).rows[0];
        });
      } catch (error) {
        console.error("Report could not be recorded", { orgId: tenant.orgId, requestId: tenant.requestId, code: errorCode(error) });
        return errorResult("The sales database could not be reached, so the report was not started. Try again in a moment.");
      }
      if (open) {
        const text = `Your company already has an unfinished ${reportYear} report (run_id ${open.run_id}, ${open.status}), so no second one was started. Call get_report_status with that run_id.`;
        return { content: [{ type: "text" as const, text }], structuredContent: { run_id: open.run_id, year: reportYear, status: open.status, already_running: true } };
      }

      // The Workflow's params carry the tenant envelope, never a role: each step re-reads the right in D1.
      const params: ReportParams = { v: 1, envelope: tenantEnvelope(tenant), runId, year: reportYear };
      try {
        await env.REPORT_WORKFLOW.create({ id: runId, params });
      } catch (error) {
        console.error("Report Workflow could not be started", { orgId: tenant.orgId, requestId: tenant.requestId, runId, code: errorCode(error) });
        await forTenant(tenant, (db) => db.query(END_REPORT_SQL, [tenant.orgId, runId, "failed", "The report could not be started. Try again."])).catch(() => undefined);
        return errorResult("The report could not be started. Try again in a moment.");
      }

      const text =
        `Year-end report for ${reportYear} started (run_id ${runId}). It is being built in the background and will then wait for a company admin's approval. ` +
        `Call get_report_status with run_id ${runId} to follow it.`;
      return { content: [{ type: "text" as const, text }], structuredContent: { run_id: runId, year: reportYear, status: "running" as const, already_running: false } };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Sales report status",
      description:
        "Shows where one of the company's sales reports is: a year-end report (status running, awaiting_approval, published, refused, expired or failed) or a report task from generate_sales_report (running, awaiting_confirmation, completed, cancelled or failed), " +
        "with its progress, what it is doing now, why it stopped if it did, " +
        "and, once the totals are saved, a short summary (orders, revenue, best month, top products and customers). " +
        "Use it after start_sales_report, or when the user asks how a report is going. Leave out run_id for the company's latest report. If it is still running, wait a few seconds before checking again.",
      inputSchema: StatusInput.strict(),
      outputSchema: StatusOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      const tenant = currentTenant();
      return runTool("get_report_status", tenant, async (db) => {
        // Only this company's reports: the query says so, and row-level security backs it.
        const row = (
          await db.query<{
            run_id: string;
            year: number;
            kind: "year_end" | "task";
            period_start: string;
            months: number;
            progress: number;
            started_by: string;
            status: ReportStatus;
            stage: string;
            summary: ReportSummary | null;
            reason: string | null;
            approved_by: string | null;
            started_at: string;
            published_at: string | null;
          }>(REPORT_SQL, [tenant.orgId, run_id ?? null])
        ).rows[0];
        if (!row) {
          throw new ToolError(
            run_id
              ? `No report ${run_id} was found in this company. Use the run_id that start_sales_report returned.`
              : "Your company has no year-end reports yet. Use start_sales_report to start one.",
          );
        }
        // If the row still says running but the Workflow itself has died (for
        // example it was terminated in the dashboard), say so instead of "running" forever.
        let status = row.status;
        let reason = row.reason;
        if (!isFinished(status)) {
          const engine = await workflowStatus(row.run_id);
          if (engine === "errored" || engine === "terminated") {
            status = row.kind === "task" && engine === "terminated" ? "cancelled" : "failed";
            reason = `The report's background run ${engine === "errored" ? "failed" : "was stopped"}. Start a new report to try again.`;
          }
        }
        const summary = row.summary ? shortSummary(row.summary) : null;
        const finished = isFinished(status);
        const what = row.kind === "task" ? `${row.months}-month report from ${row.period_start.slice(0, 7)}` : `${row.year} year-end report`;
        const lines = [
          `${what} ${row.run_id} (started ${row.started_at}${row.started_by === tenant.userId ? " by you" : ""}): ${status}${finished ? "" : `, ${row.stage}, ${row.progress}%`}.`,
          reason ?? "",
          summary
            ? `Totals: ${summary.orders} orders, ${summary.units} units, ${summary.revenue_pkr.toLocaleString("en-US")} PKR` +
              (summary.best_month ? `; best month ${summary.best_month.month} (${summary.best_month.revenue_pkr.toLocaleString("en-US")} PKR)` : "") +
              `.\nTop products: ${summary.top_products.slice(0, 3).map((p) => `${p.product} (${p.revenue_pkr.toLocaleString("en-US")} PKR)`).join(", ") || "none"}.` +
              `\nTop customers: ${summary.top_customers.slice(0, 3).map((c) => `${c.customer}, ${c.city} (${c.revenue_pkr.toLocaleString("en-US")} PKR)`).join("; ") || "none"}.`
            : "",
          row.published_at ? `Published ${row.published_at}${row.approved_by === tenant.userId ? ", approved by you" : ""}.` : "",
          NEXT_STEP[status],
        ];
        return {
          text: lines.filter(Boolean).join("\n"),
          data: {
            run_id: row.run_id,
            year: row.year,
            kind: row.kind,
            period: { from: row.period_start.slice(0, 7), months: row.months },
            progress: row.progress,
            status,
            stage: row.stage,
            finished,
            started_at: row.started_at,
            started_by_you: row.started_by === tenant.userId,
            published_at: row.published_at,
            approved_by_you: row.approved_by ? row.approved_by === tenant.userId : null,
            reason,
            summary,
          },
        };
      });
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a year-end report",
      description:
        "Approves one of the company's year-end sales reports that is awaiting_approval, so its run publishes it. Company admins only; for anyone else it returns a 403 error that says so. " +
        "Use it only when an admin user clearly asks to approve or publish a report, after they have seen its totals with get_report_status. " +
        "Publishing happens a moment later in the background, after the approver's admin role is checked again; call get_report_status to confirm it was published.",
      inputSchema: ApproveInput.strict().safeExtend(approvalFields),
      outputSchema: ApproveOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const { run_id } = input;
      const tenant = currentTenant();
      const pending = await confirmAction("approve_report", input, ctx, confirmation);
      if (pending) return pending;
      const limited = await writeLimit(tenant, "approve_report");
      if (limited) return limited;
      // The role is re-read from D1 on this request; the run checks it AGAIN right before it publishes.
      if (tenant.role !== "admin") {
        return errorResult(`403 Forbidden: approve_report is for company admins only, and your role is "${tenant.role}". Tell the user to ask an admin of their company to approve it.`);
      }
      let row: { status: ReportStatus } | undefined;
      try {
        // The run must be THIS company's: another company's run id is "not found", like a made-up one.
        row = await forTenant(tenant, async (db) => (await db.query<{ status: ReportStatus }>(REPORT_SQL, [tenant.orgId, run_id])).rows[0]);
      } catch (error) {
        console.error("Report could not be read", { orgId: tenant.orgId, requestId: tenant.requestId, code: errorCode(error) });
        return errorResult("The sales database could not be reached, so nothing was approved. Try again in a moment.");
      }
      if (!row) return errorResult(`No report ${run_id} was found in this company. Use a run_id from start_sales_report or get_report_status.`);
      if (row.status === "running") return errorResult(`Report ${run_id} is still being built, so there is nothing to approve yet. Check get_report_status again in a few seconds.`);
      if (row.status !== "awaiting_approval") return errorResult(`Report ${run_id} is ${row.status}, so it can't be approved. ${NEXT_STEP[row.status]}`);

      // The event names the company and the approver; never a role.
      const payload: ApprovalPayload = { orgId: tenant.orgId, approverId: tenant.userId, requestId: tenant.requestId };
      try {
        const instance = await env.REPORT_WORKFLOW.get(run_id);
        await instance.sendEvent({ type: APPROVAL_EVENT, payload });
      } catch (error) {
        console.error("Approval could not be sent", { orgId: tenant.orgId, requestId: tenant.requestId, runId: run_id, code: errorCode(error) });
        return errorResult("The approval could not be delivered to the report's run. Try again in a moment; if it keeps failing, check get_report_status.");
      }
      const text = `Approval sent for report ${run_id}. It is published in the background once your admin role is checked again; call get_report_status to confirm.`;
      return { content: [{ type: "text" as const, text }], structuredContent: { run_id, status: "approval_sent" as const } };
    },
  );
}

/** The Workflow engine's own status for a run, or "unknown" if it can't be read. */
async function workflowStatus(runId: string): Promise<string> {
  try {
    return (await (await env.REPORT_WORKFLOW.get(runId)).status()).status;
  } catch {
    return "unknown";
  }
}

/** The saved report, with its best month worked out, for the model. */
function shortSummary(s: ReportSummary): z.infer<typeof Summary> {
  const best = s.by_month.reduce<ReportSummary["by_month"][number] | null>((b, m) => (m.revenue_pkr > 0 && (!b || m.revenue_pkr > b.revenue_pkr) ? m : b), null);
  return { ...s, best_month: best ? { month: best.month, revenue_pkr: best.revenue_pkr } : null };
}
