import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ownerOne } from "../helpers";
import { captureRuns } from "../report-helpers";
import { acceptAll, answerTask, cancelTask, engineStatus, getTask, startTaskId, taskHttp, taskRow, waitForTask } from "../task-helpers";
import { dedicatedCompany, memberOf, SECRET, sharedCompany } from "./fixtures";

// ---------------------------------------------------------------------------
// REPORT TASKS STAY IN THEIR COMPANY (step 14). A task id is a Workflow
// instance id. tasks/get, tasks/update and tasks/cancel find a task only
// inside the caller's company (from the verified token), so another company's
// id reads as "not found", exactly like a made-up one, and nothing reaches or
// stops its run. AUTHORITY AT RUN TIME: a task that waits for its starter's
// answer re-checks, right before it goes on, that the starter is STILL a
// member; one removed while it waited is cancelled with a clear reason.
// ---------------------------------------------------------------------------

const MADE_UP = "00000000-0000-4000-8000-000000000000";
const removeFromCompany = (userId: string, orgId: string) =>
  env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(userId, orgId).run();

describe("another company's task id is refused by tasks/get, tasks/update and tasks/cancel", () => {
  for (const [label, makeA] of [
    ["shared", sharedCompany],
    ["dedicated", dedicatedCompany],
  ] as const) {
    it(`a ${label}-tier company's task: C gets "not found" exactly like a made-up id, and A's run is untouched`, async () => {
      const a = await makeA("A");
      const c = await sharedCompany("C");
      const runs = await captureRuns();
      try {
        const taskId = await startTaskId(a, { months: 18, from_month: "2025-07" });
        const waiting = await waitForTask(a, taskId, ["input_required"]);

        const peek = await getTask(c, taskId);
        const madeUp = await getTask(c, MADE_UP);
        expect(peek.result).toBeUndefined();
        expect(peek.error.code).toBe(madeUp.error.code);
        expect(peek.error.message).toBe(madeUp.error.message.replace(MADE_UP, taskId));
        expect(JSON.stringify(peek)).not.toContain(SECRET("A"));

        // C tries to answer A's form (even with A's own key) and to cancel A's task.
        const answer = await answerTask(c, taskId, acceptAll(waiting));
        expect(answer.error.message).toBe(madeUp.error.message.replace(MADE_UP, taskId));
        const cancel = await cancelTask(c, taskId);
        expect(cancel.error.message).toBe(madeUp.error.message.replace(MADE_UP, taskId));

        // A's run is exactly as it was: still waiting, not terminated, nothing read.
        expect(await taskRow(a, taskId)).toMatchObject({ status: "awaiting_confirmation", progress: 0, summary: null });
        expect(await engineStatus(taskId)).not.toBe("terminated");
        expect((await getTask(a, taskId)).result.status).toBe("input_required");
        // And C has no report rows at all.
        expect(await ownerOne("SELECT 1 AS found FROM reports WHERE org_id = $1", [c.orgId])).toBeUndefined();
      } finally {
        await runs.dispose();
      }
    });
  }

  it("each company's finished task holds only its own orders", async () => {
    const a = await sharedCompany("A");
    await sharedCompany("C");
    const runs = await captureRuns();
    try {
      const taskId = await startTaskId(a, { months: 13, from_month: "2025-12" });
      const waiting = await waitForTask(a, taskId, ["input_required"]);
      await answerTask(a, taskId, acceptAll(waiting));
      const done = await waitForTask(a, taskId, ["completed", "cancelled", "failed"]);
      const text = JSON.stringify(done.result);
      expect(text).toContain(SECRET("A")); // A's own December customer
      expect(text).not.toContain(SECRET("C"));
    } finally {
      await runs.dispose();
    }
  });
});

describe("authority at run time: the starter is removed while the task waits in input_required", () => {
  it("answered, then removed before the run goes on: cancelled with a clear reason, and no orders are read", async () => {
    const a = await sharedCompany("A");
    const starter = await memberOf(a, "starter");
    const runs = await captureRuns();
    try {
      // The first try of "check confirmation" fails (Neon dropped), so its retry runs AFTER the removal.
      await runs.modifyAll(async (m) => {
        await m.mockStepError({ name: "check confirmation" }, new Error("Neon dropped the connection"), 1);
      });
      const taskId = await startTaskId(starter, { months: 18, from_month: "2025-07" });
      const waiting = await waitForTask(starter, taskId, ["input_required"]);
      await answerTask(starter, taskId, acceptAll(waiting)); // a real "yes" from the right person
      await removeFromCompany(starter.userId, a.orgId);

      const [run] = await runs.get();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ status: "cancelled" });
      const row = await taskRow(a, taskId);
      expect(row).toMatchObject({ status: "cancelled", progress: 0, summary: null });
      expect(row.reason).toBe("Cancelled: the person who asked for this report is no longer a member of this company, so it was not run.");
      // The company's admin sees the task cancelled, with that reason.
      expect((await getTask(a, taskId)).result).toMatchObject({ status: "cancelled", statusMessage: row.reason });
    } finally {
      await runs.dispose();
    }
  });

  it("removed before answering: the removed person can't answer at all, and a stale answer reaching the run still cancels it", async () => {
    const a = await sharedCompany("A");
    const starter = await memberOf(a, "starter");
    const runs = await captureRuns();
    try {
      const taskId = await startTaskId(starter, { months: 18, from_month: "2025-07" });
      const waiting = await waitForTask(starter, taskId, ["input_required"]);
      await removeFromCompany(starter.userId, a.orgId);

      // The token check (membership re-read from D1 on every request) stops them before any handler runs.
      const refused = await taskHttp(starter, "tasks/update", { taskId, inputResponses: acceptAll(waiting) });
      expect([401, 403]).toContain(refused.status);
      expect((await taskRow(a, taskId)).status).toBe("awaiting_confirmation");

      // An answer the person sent just before they were removed, delivered to the run late.
      await (await env.REPORT_WORKFLOW.get(taskId)).sendEvent({
        type: "report-confirmation",
        payload: { orgId: a.orgId, userId: starter.userId, requestId: "sent-before-removal", accept: true },
      });
      const done = await waitForTask(a, taskId, ["cancelled", "completed"]);
      expect(done.statusMessage).toMatch(/no longer a member of this company, so it was not run/);
      expect((await taskRow(a, taskId)).summary).toBeNull();
    } finally {
      await runs.dispose();
    }
  });

  it("an answer that names another company or another person never continues the task", async () => {
    const a = await sharedCompany("A");
    const c = await sharedCompany("C");
    const runs = await captureRuns();
    try {
      await runs.modifyAll(async (m) => {
        await m.mockEvent({ type: "report-confirmation", payload: { orgId: c.orgId, userId: c.userId, requestId: "forged", accept: true } });
      });
      const taskId = await startTaskId(a, { months: 18, from_month: "2025-07" });
      const done = await waitForTask(a, taskId, ["cancelled", "completed"]);
      expect(done.statusMessage).toMatch(/did not come from the person who asked for this report/);
      expect((await taskRow(a, taskId)).summary).toBeNull();
    } finally {
      await runs.dispose();
    }
  });
});
