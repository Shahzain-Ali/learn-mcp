import { describe, expect, it } from "vitest";
import { callTool, ownerOne, rpc } from "./helpers";
import { captureRuns } from "./report-helpers";
import { acceptAll, answerTask, cancelTask, engineStatus, getTask, periodTruth, startTask, startTaskId, taskRow, TASKS_CLIENT, waitForTask } from "./task-helpers";
import { memberOf, sharedCompany } from "./tenancy/fixtures";

// ---------------------------------------------------------------------------
// REPORTS AS MCP TASKS (step 14): generate_sales_report returns a task handle
// (= the Workflow instance id) to a client with the Tasks extension; tasks/get
// shows progress and then the report; over 12 months the task asks its starter
// to confirm the size (input_required) and continues or stops on the answer
// from tasks/update; tasks/cancel terminates the run. Clients without Tasks get
// a plain result, and the step 13 tools keep working.
// ---------------------------------------------------------------------------

describe("the Tasks extension is offered, and only to clients that declare it", () => {
  it("server/discover lists io.modelcontextprotocol/tasks", async () => {
    const a = await sharedCompany("A");
    const { result } = await rpc("server/discover", {}, undefined, a.token);
    expect(result.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]);
  });

  it("a Tasks client gets a task handle at once; a client without Tasks gets a plain result with the run_id", async () => {
    const a = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const handle = await startTask(a, { months: 12, from_month: "2025-12" });
      expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 2000 });
      expect(handle.taskId).toMatch(/^[0-9a-f-]{36}$/);
      // The handle IS a Workflow instance, created before the answer came back.
      expect(await runs.get()).toHaveLength(1);
      expect(["queued", "running", "waiting", "complete"]).toContain(await engineStatus(handle.taskId));

      const plain = await callTool("generate_sales_report", { months: 12, from_month: "2025-12" }, a.token);
      expect(plain.resultType ?? "complete").toBe("complete");
      expect(plain.structuredContent).toMatchObject({ kind: "task", status: "running" });
      expect(plain.content[0].text).toMatch(/call get_report_status with run_id/);
    } finally {
      await runs.dispose();
    }
  });

  it("over 12 months without Tasks: refused, because the confirmation can't be shown; nothing is recorded", async () => {
    const a = await sharedCompany("A");
    const response = await callTool("generate_sales_report", { months: 18, from_month: "2025-07" }, a.token);
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toMatch(/doesn't support MCP tasks.*Nothing was started/s);
    expect(await ownerOne("SELECT count(*)::int AS n FROM reports WHERE org_id = $1", [a.orgId])).toEqual({ n: 0 });
  });

  it("refuses a period that hasn't started", async () => {
    const a = await sharedCompany("A");
    const response = await startTask(a, { months: 3, from_month: "2099-01" });
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toMatch(/hasn't started yet/);
  });
});

describe("the task lifecycle", () => {
  it("12 months: working with progress, then completed with the report as its result, matching the orders", async () => {
    const a = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const taskId = await startTaskId(a, { months: 12, from_month: "2025-12" });
      const done = await waitForTask(a, taskId, ["completed", "failed", "cancelled"]);
      expect(done.status).toBe("completed");
      expect(done.resultType).toBe("complete");
      const truth = await periodTruth(a, "2025-12-01", "2026-12-01");
      // The result is what the tool would have returned: a CallToolResult.
      expect(done.result.structuredContent).toMatchObject({ run_id: taskId, status: "completed", progress: 100, period: { from: "2025-12", months: 12 } });
      expect(done.result.structuredContent.summary).toMatchObject({ orders: truth.orders, revenue_pkr: truth.revenue, period: { from: "2025-12", to: "2026-11", months: 12 } });
      expect(done.result.structuredContent.summary.by_month.map((m: { month: string }) => m.month)).toEqual([
        "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
      ]);
      expect(done.result.content[0].text).toMatch(/Sales report for 12 months \(2025-12 to 2026-11\)/);
      const [run] = await runs.get();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ status: "completed" });
      // Progress was written step by step.
      expect(await run!.waitForStepResult({ name: "count orders" })).toEqual({ refused: false, orders: truth.orders });
      expect(await taskRow(a, taskId)).toMatchObject({ kind: "task", status: "completed", progress: 100, order_count: truth.orders });
      // The fallback status tool reads the same task.
      const status = await callTool("get_report_status", { run_id: taskId }, a.token);
      expect(status.structuredContent).toMatchObject({ kind: "task", status: "completed", progress: 100, finished: true });
    } finally {
      await runs.dispose();
    }
  });

  it("18 months: input_required with a form that states the size; accepting it runs the report", async () => {
    const a = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const taskId = await startTaskId(a, { months: 18, from_month: "2025-07" });
      const waiting = await waitForTask(a, taskId, ["input_required"]);
      const truth = await periodTruth(a, "2025-07-01", "2027-01-01");
      const [key, request] = Object.entries(waiting.inputRequests as Record<string, any>)[0]!;
      expect(key).toMatch(/^confirm-/);
      expect(request.method).toBe("elicitation/create");
      expect(request.params.mode).toBe("form");
      expect(request.params.message).toContain(`18 months (2025-07 to 2026-12) and ${truth.orders} orders`);
      expect(request.params.requestedSchema.required).toEqual(["confirm"]);
      // Nothing is read while it waits.
      expect((await taskRow(a, taskId)).progress).toBe(0);

      expect(await answerTask(a, taskId, acceptAll(waiting))).toMatchObject({ result: { resultType: "complete" } });
      const done = await waitForTask(a, taskId, ["completed", "cancelled", "failed"]);
      expect(done.status).toBe("completed");
      expect(done.result.structuredContent.summary).toMatchObject({ orders: truth.orders, revenue_pkr: truth.revenue, period: { months: 18 } });
      expect(done.result.structuredContent.summary.by_month).toHaveLength(18);
    } finally {
      await runs.dispose();
    }
  });

  it("declining the form cancels the task with a clear reason; no orders are read", async () => {
    const a = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const taskId = await startTaskId(a, { months: 24, from_month: "2025-01" });
      const waiting = await waitForTask(a, taskId, ["input_required"]);
      await answerTask(a, taskId, acceptAll(waiting, false));
      const done = await waitForTask(a, taskId, ["cancelled", "completed"]);
      expect(done).toMatchObject({ status: "cancelled", statusMessage: "Cancelled: you chose not to run this report." });
      expect((await taskRow(a, taskId)).summary).toBeNull();
    } finally {
      await runs.dispose();
    }
  });

  it("nobody answers in time: cancelled", async () => {
    const a = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      await runs.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for confirmation" });
      });
      const taskId = await startTaskId(a, { months: 18, from_month: "2025-07" });
      const done = await waitForTask(a, taskId, ["cancelled", "completed"]);
      expect(done.statusMessage).toMatch(/nobody confirmed this 18-month report/);
    } finally {
      await runs.dispose();
    }
  });

  it("tasks/cancel ends the task as cancelled AND terminates its Workflow run", async () => {
    const a = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const taskId = await startTaskId(a, { months: 18, from_month: "2025-07" });
      await waitForTask(a, taskId, ["input_required"]);
      expect(await cancelTask(a, taskId)).toMatchObject({ result: { resultType: "complete" } });
      expect(await engineStatus(taskId)).toBe("terminated");
      const task = (await getTask(a, taskId)).result;
      expect(task).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by you." });
      // Terminal: a second cancel and a late answer change nothing.
      await cancelTask(a, taskId);
      await answerTask(a, taskId, { anything: { action: "accept", content: { confirm: true } } });
      expect(await taskRow(a, taskId)).toMatchObject({ status: "cancelled", reason: "Cancelled by you.", summary: null });
    } finally {
      await runs.dispose();
    }
  });

  it("another member of the same company sees the task wait, but can't answer it; an admin may cancel it", async () => {
    const a = await sharedCompany("A"); // a is the company's admin
    const starter = await memberOf(a, "starter");
    const other = await memberOf(a, "other");
    const runs = await captureRuns();
    try {
      const taskId = await startTaskId(starter, { months: 18, from_month: "2025-07" });
      const waiting = await waitForTask(starter, taskId, ["input_required"]);
      const seen = (await getTask(other, taskId)).result;
      expect(seen).toMatchObject({ status: "working", statusMessage: "waiting for the person who asked for it to confirm its size" });
      expect(seen.inputRequests).toBeUndefined();
      const answer = await answerTask(other, taskId, acceptAll(waiting));
      expect(answer.error.message).toMatch(/Only the person who asked for task/);
      expect(await cancelTask(other, taskId)).toMatchObject({ error: { message: expect.stringMatching(/or a company admin, can cancel it/) } });
      expect((await taskRow(starter, taskId)).status).toBe("awaiting_confirmation");
      await cancelTask(a, taskId);
      expect((await getTask(starter, taskId)).result).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by a company admin." });
    } finally {
      await runs.dispose();
    }
  });

  it("an answer under a key that wasn't given to this caller is ignored (the key is sealed to company, person and task)", async () => {
    const a = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const taskId = await startTaskId(a, { months: 18, from_month: "2025-07" });
      await waitForTask(a, taskId, ["input_required"]);
      await answerTask(a, taskId, { "confirm-made-up-key": { action: "accept", content: { confirm: true } } });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect((await taskRow(a, taskId)).status).toBe("awaiting_confirmation");
      expect((await getTask(a, taskId)).result.status).toBe("input_required");
    } finally {
      await runs.dispose();
    }
  });

  it("a year-end run id is not a task", async () => {
    const a = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const yearEnd = (await callTool("start_sales_report", { year: 2026 }, a.token)).structuredContent.run_id;
      expect((await rpc("tasks/get", { taskId: yearEnd }, yearEnd, a.token, TASKS_CLIENT)).error.message).toMatch(/was not found/);
    } finally {
      await runs.dispose();
    }
  });
});
