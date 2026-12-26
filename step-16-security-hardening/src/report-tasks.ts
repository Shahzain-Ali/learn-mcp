import { env } from "cloudflare:workers";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { writeLimit } from "./rate-limit";
import { CREATE_TASK_SQL, END_REPORT_SQL, TASK_SQL, type ReportStatus } from "./report-queries";
import { CONFIRM_ABOVE_MONTHS, CONFIRM_EVENT, periodEnd, type ConfirmationPayload, type ReportParams, type ReportSummary } from "./report-workflow";
import { errorCode, forTenant } from "./tenant";
import { currentTenant, tenantEnvelope, type TenantContext } from "./tenant-context";
import { errorResult } from "./tool-result";
import { showWidget } from "./widgets";

// ---------------------------------------------------------------------------
// REPORTS AS MCP TASKS (step 14). The Tasks extension
// (io.modelcontextprotocol/tasks, https://modelcontextprotocol.io/extensions/tasks/overview)
// is the standard MCP way to run long work: a tools/call answers at once with
// a TASK HANDLE, and the client follows it with tasks/get, answers questions
// with tasks/update and stops it with tasks/cancel. No custom status tools.
//
//   generate_sales_report  records the report (kind 'task'), starts a run of
//                          the step 13 Workflow, and returns the handle
//   tasks/get              the task's state, mapped from the reports row (and
//                          the Workflow engine's own status), with the report
//                          as its result once completed
//   tasks/update           the starter's answer to the size confirmation
//                          (reports over 12 months): sent to the waiting run
//   tasks/cancel           ends the task as cancelled and terminates its run
//
// THE HANDLE IS THE WORKFLOW INSTANCE ID (= the reports row's run_id). The
// task's whole state lives on that row and in that Workflow instance, never in
// this Worker's memory, so any copy of the Worker can answer for any task.
//
// TENANCY. The company and person come from the verified token
// (currentTenant), never from the request. Every handler looks the row up
// through forTenant with org_id in the query, so another company's task id
// gets exactly the same "not found" as a made-up one, and nothing is sent to
// or stopped in its run. Answers are accepted only from the person who started
// the task, and the run re-checks right before it goes on that this person is
// STILL a member (src/report-workflow.ts, confirmTask).
//
// FALLBACK. A client that doesn't declare the Tasks extension never gets a
// task handle (the extension's rule): generate_sales_report answers with a
// plain result and the run_id, and start_sales_report / get_report_status
// (src/report-tools.ts) keep working as in step 13.
// ---------------------------------------------------------------------------

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** How often clients should poll tasks/get. */
export const POLL_INTERVAL_MS = 2000;

const MonthText = z.string().regex(/^(20\d\d)-(0[1-9]|1[0-2])$/, { error: "Use a month as YYYY-MM, e.g. 2025-07." });

const GenerateInput = z.object({
  months: z.number().int().min(1).max(36).default(12).describe("How many months the report covers, 1 to 36. Default 12. Over 12 months the user is asked to confirm the size first."),
  from_month: MonthText.optional().describe("The first month, YYYY-MM. Leave out to end the period with the current month."),
});

/** The parts of the request context these handlers read. */
type Ctx = { mcpReq: { envelope?: Record<string, unknown>; inputResponses?: Record<string, unknown> } };

/** Whether this request's client declared the Tasks extension (checked per request: the 2026-07-28 spec has no handshake). */
export function clientSupportsTasks(ctx: Ctx): boolean {
  const caps = ctx.mcpReq.envelope?.["io.modelcontextprotocol/clientCapabilities"] as { extensions?: Record<string, unknown> } | undefined;
  return Boolean(caps?.extensions && TASKS_EXTENSION in caps.extensions);
}

/** Today's month as YYYY-MM-01 moved by `delta` months. */
function monthStart(delta: number, now = new Date()): string {
  const index = now.getUTCFullYear() * 12 + now.getUTCMonth() + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}-01`;
}

/**
 * The key of a task's confirmation request, SEALED to the company, the person
 * and the task: an HMAC with the server's auth secret. tasks/update accepts an
 * answer only under the key it would have given THIS caller, so an answer
 * built for another person or task doesn't fit.
 */
export async function confirmationKey(orgId: string, userId: string, runId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.BETTER_AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`report-confirmation|${orgId}|${userId}|${runId}`)));
  return `confirm-${btoa(String.fromCharCode(...mac.slice(0, 16))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

type TaskRow = {
  run_id: string;
  started_by: string;
  status: ReportStatus;
  stage: string;
  summary: ReportSummary | null;
  reason: string | null;
  period_start: string;
  months: number;
  order_count: number | null;
  progress: number;
  created_at: string;
  updated_at: string;
};

/** "Task not found": the same for another company's id and a made-up one. */
const notFound = (taskId: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, `Task ${taskId} was not found. Use a task id that generate_sales_report returned to you.`);

const TaskIdParams = z.object({ taskId: z.string().min(1).max(100) });

/** This company's task row, or "not found". */
async function findTask(tenant: TenantContext, taskId: string): Promise<TaskRow> {
  let row: TaskRow | undefined;
  try {
    row = await forTenant(tenant, async (db) => (await db.query<TaskRow>(TASK_SQL, [tenant.orgId, taskId])).rows[0]);
  } catch (error) {
    console.error("Report task could not be read", { orgId: tenant.orgId, requestId: tenant.requestId, code: errorCode(error) });
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database could not be reached. Try again in a moment.");
  }
  if (!row) throw notFound(taskId);
  return row;
}

/** The Workflow engine's own status for a run, or "unknown". */
async function engineStatus(runId: string): Promise<string> {
  try {
    return (await (await env.REPORT_WORKFLOW.get(runId)).status()).status;
  } catch {
    return "unknown";
  }
}

const pkr = (n: number) => `${n.toLocaleString("en-US")} PKR`;
const monthOf = (date: string) => date.slice(0, 7);

/** The period in words, e.g. "18 months (2025-07 to 2026-12)". */
function periodText(row: Pick<TaskRow, "period_start" | "months">): string {
  const end = periodEnd({ start: row.period_start, months: row.months });
  const [y, m] = end.split("-").map(Number) as [number, number];
  const last = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  return `${row.months} month${row.months === 1 ? "" : "s"} (${monthOf(row.period_start)} to ${last})`;
}

/** The finished report as the CallToolResult generate_sales_report would have returned (the task's result). */
export function reportResult(row: TaskRow) {
  const s = row.summary!;
  const best = s.by_month.reduce<ReportSummary["by_month"][number] | null>((b, m) => (m.revenue_pkr > 0 && (!b || m.revenue_pkr > b.revenue_pkr) ? m : b), null);
  const text = [
    `Sales report for ${periodText(row)}: ${s.orders} orders, ${s.units} units, ${pkr(s.revenue_pkr)}.`,
    best ? `Best month: ${best.month} (${pkr(best.revenue_pkr)}).` : "",
    `Top products: ${s.top_products.slice(0, 3).map((p) => `${p.product} (${pkr(p.revenue_pkr)})`).join(", ") || "none"}.`,
    `Top customers: ${s.top_customers.slice(0, 3).map((c) => `${c.customer}, ${c.city} (${pkr(c.revenue_pkr)})`).join("; ") || "none"}.`,
  ].filter(Boolean);
  return {
    content: [{ type: "text" as const, text: text.join("\n") }],
    structuredContent: { run_id: row.run_id, kind: "task", status: "completed", progress: 100, period: { from: monthOf(row.period_start), months: row.months }, summary: s },
  };
}

/** The task's state for tasks/get, mapped from the row and the run. */
export async function taskState(tenant: TenantContext, row: TaskRow) {
  let status = row.status;
  let reason = row.reason;
  // The row says unfinished, but the run itself may have died or been stopped in the dashboard.
  if (status === "running" || status === "awaiting_confirmation") {
    const engine = await engineStatus(row.run_id);
    if (engine === "terminated") [status, reason] = ["cancelled", "Cancelled: the report's background run was stopped."];
    if (engine === "errored") [status, reason] = ["failed", "The report's background run failed. Ask for a new report to try again."];
  }
  const base = { taskId: row.run_id, createdAt: row.created_at, lastUpdatedAt: row.updated_at, ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS };
  switch (status) {
    case "running":
      return { ...base, status: "working" as const, statusMessage: `${row.stage} (${row.progress}%)` };
    case "awaiting_confirmation": {
      // Not counted yet: still working; the form needs the size.
      if (row.order_count === null) return { ...base, status: "working" as const, statusMessage: "counting orders (0%)" };
      // Only the person who started it is asked; anyone else in the company just sees that it waits.
      if (tenant.userId !== row.started_by) {
        return { ...base, status: "working" as const, statusMessage: "waiting for the person who asked for it to confirm its size" };
      }
      const key = await confirmationKey(tenant.orgId, tenant.userId, row.run_id);
      const message = `This sales report covers ${periodText(row)} and ${row.order_count.toLocaleString("en-US")} orders. Reports over ${CONFIRM_ABOVE_MONTHS} months take longer to build. Run it?`;
      return {
        ...base,
        status: "input_required" as const,
        statusMessage: "waiting for you to confirm the report's size",
        inputRequests: {
          [key]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message,
              requestedSchema: {
                type: "object",
                properties: { confirm: { type: "boolean", title: `Run the ${row.months}-month report`, description: message, default: true } },
                required: ["confirm"],
              },
            },
          },
        },
      };
    }
    case "completed":
      return { ...base, status: "completed" as const, statusMessage: "The report is ready.", result: reportResult(row) };
    case "failed":
      return { ...base, status: "failed" as const, statusMessage: reason ?? "The report failed.", error: { code: -32603, message: reason ?? "The report failed." } };
    default:
      // cancelled (and, never for a task, the year-end end states)
      return { ...base, status: "cancelled" as const, statusMessage: reason ?? "Cancelled." };
  }
}

export function registerReportTasks(server: McpServer): void {
  // Declare the extension in server/discover, so clients know they may get task handles.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } } as Parameters<typeof server.server.registerCapabilities>[0]);

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Builds a sales report for the signed-in user's company over 1 to 36 months (orders, units, revenue by month, top 10 products and customers) in the background. " +
        "In apps that support MCP tasks it runs as a task: the app shows its progress and the finished report, and over 12 months the user is asked to confirm the size first. " +
        "Use it when the user asks for a sales report over a period (\"last 6 months\", \"18 months from July 2025\"). " +
        "In apps without tasks it answers with a run_id: follow it with get_report_status. A year-end report that an admin must approve and publish is start_sales_report instead.",
      inputSchema: GenerateInput.strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: showWidget("taskStatus"),
    },
    async ({ months, from_month }, ctx) => {
      const tenant = currentTenant();
      const limited = await writeLimit(tenant, "generate_sales_report"); // the per-user write limit (step 11), before anything else
      if (limited) return limited;
      const tasks = clientSupportsTasks(ctx as unknown as Ctx);
      // What the client said about itself (no personal data): which protocol revision, and which extensions it declared.
      const envelope = (ctx as unknown as Ctx).mcpReq.envelope;
      const caps = envelope?.["io.modelcontextprotocol/clientCapabilities"] as { extensions?: Record<string, unknown> } | undefined;
      console.log("Report task request", {
        orgId: tenant.orgId,
        requestId: tenant.requestId,
        protocolVersion: envelope?.["io.modelcontextprotocol/protocolVersion"] ?? "none",
        client: (envelope?.["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined)?.name ?? "unknown",
        extensions: Object.keys(caps?.extensions ?? {}),
        tasks,
        months,
      });
      const start = from_month ? `${from_month}-01` : monthStart(1 - months);
      if (start > monthStart(0)) return errorResult(`${from_month} hasn't started yet. Choose this month or an earlier one.`);
      if (months > CONFIRM_ABOVE_MONTHS && !tasks) {
        return errorResult(
          `A report over ${CONFIRM_ABOVE_MONTHS} months needs the user's confirmation, and this app doesn't support MCP tasks, so it can't show the confirmation form. ` +
            `Ask for ${CONFIRM_ABOVE_MONTHS} months or fewer (or use start_sales_report for a calendar year). Nothing was started.`,
        );
      }

      // The run id (= the task handle) is decided HERE, outside the Workflow.
      const runId = crypto.randomUUID();
      try {
        await forTenant(tenant, (db) => db.query(CREATE_TASK_SQL, [tenant.orgId, runId, tenant.userId, months, start]));
      } catch (error) {
        console.error("Report task could not be recorded", { orgId: tenant.orgId, requestId: tenant.requestId, code: errorCode(error) });
        return errorResult("The sales database could not be reached, so the report was not started. Try again in a moment.");
      }
      // The run's params carry the tenant envelope, never a role.
      const params: ReportParams = { v: 2, envelope: tenantEnvelope(tenant), runId, start, months };
      try {
        await env.REPORT_WORKFLOW.create({ id: runId, params });
      } catch (error) {
        console.error("Report task's Workflow could not be started", { orgId: tenant.orgId, requestId: tenant.requestId, runId, code: errorCode(error) });
        await forTenant(tenant, (db) => db.query(END_REPORT_SQL, [tenant.orgId, runId, "failed", "The report could not be started. Try again."])).catch(() => undefined);
        return errorResult("The report could not be started. Try again in a moment.");
      }

      const period = periodText({ period_start: start, months });
      if (tasks) {
        // The task exists (row + run) BEFORE we answer, as the extension requires.
        const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
        return {
          resultType: "task",
          taskId: runId,
          status: "working",
          statusMessage: months > CONFIRM_ABOVE_MONTHS ? `counting orders for ${period}; you will be asked to confirm the size` : `counting orders for ${period}`,
          createdAt: now,
          lastUpdatedAt: now,
          ttlMs: null,
          pollIntervalMs: POLL_INTERVAL_MS,
        } as unknown as { content: [] };
      }
      const text = `Sales report for ${period} started (run_id ${runId}). It is being built in the background; call get_report_status with run_id ${runId} to follow it.`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { run_id: runId, kind: "task", status: "running", progress: 0, period: { from: monthOf(start), months }, summary: null },
      };
    },
  );

  server.server.setRequestHandler("tasks/get" as never, { params: TaskIdParams.loose() } as never, (async (params: { taskId: string }) => {
    const tenant = currentTenant();
    const row = await findTask(tenant, params.taskId);
    return { resultType: "complete", ...(await taskState(tenant, row)) };
  }) as never);

  server.server.setRequestHandler("tasks/update" as never, { params: TaskIdParams.loose() } as never, (async (params: { taskId: string }, ctx: Ctx) => {
    const tenant = currentTenant();
    const row = await findTask(tenant, params.taskId);
    // Only the person who started the task may answer it.
    if (row.started_by !== tenant.userId) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Only the person who asked for task ${params.taskId} can answer it.`);
    }
    // Nothing is waiting: the extension says to ignore answers that aren't outstanding.
    if (row.status !== "awaiting_confirmation" || row.order_count === null) return { resultType: "complete" };
    const key = await confirmationKey(tenant.orgId, tenant.userId, row.run_id);
    const answer = ctx.mcpReq.inputResponses?.[key] as { action?: string; content?: { confirm?: unknown } } | undefined;
    if (!answer) return { resultType: "complete" }; // an unknown key (or one sealed for someone else): ignored
    const payload: ConfirmationPayload = {
      orgId: tenant.orgId,
      userId: tenant.userId,
      requestId: tenant.requestId,
      accept: answer.action === "accept" && answer.content?.confirm === true,
    };
    try {
      await (await env.REPORT_WORKFLOW.get(row.run_id)).sendEvent({ type: CONFIRM_EVENT, payload });
    } catch (error) {
      console.error("Confirmation could not be sent", { orgId: tenant.orgId, requestId: tenant.requestId, runId: row.run_id, code: errorCode(error) });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be delivered to the report's run. Try again in a moment.");
    }
    return { resultType: "complete" };
  }) as never);

  server.server.setRequestHandler("tasks/cancel" as never, { params: TaskIdParams.loose() } as never, (async (params: { taskId: string }) => {
    const tenant = currentTenant();
    const row = await findTask(tenant, params.taskId);
    // The person who asked for it, or a company admin, may stop it.
    if (row.started_by !== tenant.userId && tenant.role !== "admin") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Only the person who asked for task ${params.taskId}, or a company admin, can cancel it.`);
    }
    if (row.status !== "running" && row.status !== "awaiting_confirmation") return { resultType: "complete" }; // already finished
    const who = row.started_by === tenant.userId ? "you" : "a company admin";
    await forTenant(tenant, (db) => db.query(END_REPORT_SQL, [tenant.orgId, row.run_id, "cancelled", `Cancelled by ${who}.`]));
    try {
      await (await env.REPORT_WORKFLOW.get(row.run_id)).terminate();
    } catch (error) {
      // Already finished in the meantime: the row says cancelled, and the run's next step stops on it anyway.
      console.warn("Report run could not be terminated", { orgId: tenant.orgId, requestId: tenant.requestId, runId: row.run_id, code: errorCode(error) });
    }
    return { resultType: "complete" };
  }) as never);
}
