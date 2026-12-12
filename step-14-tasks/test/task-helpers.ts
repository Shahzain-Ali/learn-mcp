import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { mcpRequest, ownerOne, rpc, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// Helpers for the report task tests (step 14). They act as a client that
// declares the MCP Tasks extension: generate_sales_report through tools/call,
// then tasks/get, tasks/update and tasks/cancel, each its own HTTP request
// with the user's token, like Claude after sign-in. The spec puts the task id
// in the Mcp-Name header of every tasks/* request.
// ---------------------------------------------------------------------------

/** The clientCapabilities of a client that supports MCP Tasks. */
export const TASKS_CLIENT = { extensions: { "io.modelcontextprotocol/tasks": {} } };

/** generate_sales_report as a Tasks client. Returns the JSON-RPC result (a task handle, or an error result). */
// `any`: JSON-RPC results are loosely shaped; each test reads the fields it checks.
export async function startTask(user: TestUser, args: Record<string, unknown>): Promise<any> {
  return (await rpc("tools/call", { name: "generate_sales_report", arguments: args }, "generate_sales_report", user.token, TASKS_CLIENT)).result;
}

/** Starts a task and returns its id, checking that a task handle came back. */
export async function startTaskId(user: TestUser, args: Record<string, unknown>): Promise<string> {
  const handle = await startTask(user, args);
  expect(handle?.resultType, JSON.stringify(handle)).toBe("task");
  return handle.taskId;
}

/** A tasks/* request: the whole JSON-RPC response (result or error). */
export const taskRpc = (user: TestUser, method: "tasks/get" | "tasks/update" | "tasks/cancel", params: Record<string, unknown>): Promise<any> =>
  rpc(method, params, String(params.taskId), user.token, TASKS_CLIENT);

export const getTask = (user: TestUser, taskId: string) => taskRpc(user, "tasks/get", { taskId });
export const cancelTask = (user: TestUser, taskId: string) => taskRpc(user, "tasks/cancel", { taskId });
export const answerTask = (user: TestUser, taskId: string, inputResponses: Record<string, unknown>) => taskRpc(user, "tasks/update", { taskId, inputResponses });

/** The raw HTTP response of a tasks/* request (for a caller the token check refuses). */
export const taskHttp = (user: TestUser, method: string, params: Record<string, unknown>): Promise<Response> =>
  mcpRequest(method, params, String(params.taskId), user.token, TASKS_CLIENT);

/** Polls tasks/get (as a client would) until the task reaches one of these statuses; returns that task. */
export async function waitForTask(user: TestUser, taskId: string, statuses: string[], timeoutMs = 30_000): Promise<any> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const response = await getTask(user, taskId);
    const task = response.result;
    if (task && statuses.includes(task.status)) return task;
    if (Date.now() > until) throw new Error(`Task ${taskId} is ${task?.status ?? JSON.stringify(response.error)} (${task?.statusMessage}); expected ${statuses.join(" or ")}.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** An "accept, run it" answer to the one confirmation request a task shows. */
export function acceptAll(task: { inputRequests: Record<string, unknown> }, confirm = true): Record<string, unknown> {
  const [key] = Object.keys(task.inputRequests);
  return { [key!]: { action: "accept", content: { confirm } } };
}

/** The report row behind a task, as the owner. */
// `any`: each test reads the columns it checks.
export const taskRow = (user: TestUser, taskId: string): Promise<any> =>
  ownerOne("SELECT kind, status, stage, reason, summary, order_count, progress, months FROM reports WHERE org_id = $1 AND run_id = $2", [user.orgId, taskId], user.database);

/** The Workflow engine's own status for a run. */
export const engineStatus = async (taskId: string): Promise<string> => (await (await env.REPORT_WORKFLOW.get(taskId)).status()).status;

/** Orders in a period straight from the database (the ground truth), as the owner. */
export async function periodTruth(user: TestUser, start: string, end: string): Promise<{ orders: number; revenue: number }> {
  return ownerOne(
    `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity * i.unit_price), 0)::int AS revenue
       FROM orders o LEFT JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`,
    [user.orgId, start, end],
    user.database,
  );
}
