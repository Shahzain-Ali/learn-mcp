import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, ownerOne, setRole } from "../helpers";
import { captureRuns, reportStatus, startReport, waitForRow } from "../report-helpers";
import { dedicatedCompany, memberOf, SECRET, sharedCompany } from "./fixtures";

// ---------------------------------------------------------------------------
// REPORT RUNS STAY IN THEIR COMPANY (step 13). Every Workflow run carries the
// tenant envelope; its steps read and write only that company, through the
// tenant router. The status and approval tools find runs only inside the
// caller's company. And AUTHORITY AT RUN TIME: right before publishing, the
// run re-checks in D1 that the approver is still an admin and the starter
// still a member, so a demotion or removal while it waits stops the publish.
// ---------------------------------------------------------------------------

const removeFromCompany = (userId: string, orgId: string) =>
  env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(userId, orgId).run();

describe("status and approval tools refuse another company's runs", () => {
  it("another company's run id reads as not found, exactly like a made-up one, and can't be approved", async () => {
    const a = await sharedCompany("A");
    const c = await sharedCompany("C");
    const runs = await captureRuns();
    try {
      const runId = await startReport(a);
      await waitForRow(a, runId, ["awaiting_approval"]);

      const peek = await reportStatus(c, runId);
      const madeUp = await reportStatus(c, "00000000-0000-4000-8000-000000000000");
      expect(peek.isError).toBe(true);
      expect(peek.content[0].text).toBe(madeUp.content[0].text.replace("00000000-0000-4000-8000-000000000000", runId));
      // C has no reports, so "latest" is not A's either.
      expect((await reportStatus(c)).content[0].text).toMatch(/no year-end reports yet/);

      // C's admin tries to approve A's run: not found, and no event is sent.
      const approve = await callTool("approve_report", { run_id: runId }, c.token);
      expect(approve.content[0].text).toMatch(/No report .* was found in this company/);
      expect((await waitForRow(a, runId, ["awaiting_approval"])).approved_by).toBeNull();
      expect(await runs.get()).toHaveLength(1); // C's calls started nothing
    } finally {
      await runs.dispose();
    }
  });

  it("each company's report holds only its own orders", async () => {
    const a = await sharedCompany("A");
    const c = await sharedCompany("C");
    const runs = await captureRuns();
    try {
      const runId = await startReport(a);
      const { summary } = await waitForRow(a, runId, ["awaiting_approval"]);
      const names = summary.top_customers.map((c: { customer: string }) => c.customer).join(" | ");
      expect(names).toContain(SECRET("A")); // A's own secret customer, who ordered in December
      expect(names).not.toContain(SECRET("C"));
      expect(JSON.stringify(summary)).not.toContain(SECRET("C"));
      expect(await ownerOne("SELECT 1 AS found FROM reports WHERE org_id = $1", [c.orgId])).toBeUndefined();
    } finally {
      await runs.dispose();
    }
  });

  it("a dedicated company's run reads and writes its own database only", async () => {
    const b = await dedicatedCompany("B");
    const runs = await captureRuns();
    try {
      const runId = await startReport(b);
      const row = await waitForRow(b, runId, ["awaiting_approval"]); // read from the enterprise database
      expect(row.summary.top_customers.map((c: { customer: string }) => c.customer).join(" | ")).toContain(SECRET("B"));
      expect(await ownerOne("SELECT 1 AS found FROM reports WHERE run_id = $1", [runId], "shared")).toBeUndefined();
    } finally {
      await runs.dispose();
    }
  });

  it("an approval event that names another company is refused, and nothing is published", async () => {
    const a = await sharedCompany("A");
    const c = await sharedCompany("C");
    const runs = await captureRuns();
    try {
      // As if C's admin's approval reached A's run (the tool can't do this; the run checks anyway).
      await runs.modifyAll(async (m) => {
        await m.mockEvent({ type: "report-approval", payload: { orgId: c.orgId, approverId: c.userId, requestId: "forged" } });
      });
      const runId = await startReport(a);
      const row = await waitForRow(a, runId, ["refused", "published"]);
      expect(row).toMatchObject({ status: "refused", approved_by: null, published_at: null });
      expect(row.reason).toMatch(/did not come from this company/);
    } finally {
      await runs.dispose();
    }
  });
});

describe("authority at run time: rights are re-checked right before publishing", () => {
  it("the approver is demoted between approval and publish: the report is not published", async () => {
    const a = await sharedCompany("A");
    const approver = await memberOf(a, "approver");
    await setRole(approver.userId, a.orgId, "admin");
    const runs = await captureRuns();
    try {
      // The publish step's first try fails (as if Neon dropped), so its retry
      // runs 5 seconds later. That gap is where the demotion happens: after
      // approve_report accepted the approval, before the publish really runs.
      await runs.modifyAll(async (m) => {
        await m.mockStepError({ name: "check approval and publish" }, new Error("Neon dropped the connection"), 1);
      });
      const runId = await startReport(a);
      await waitForRow(a, runId, ["awaiting_approval"]);
      const approved = await callTool("approve_report", { run_id: runId }, approver.token);
      expect(approved.structuredContent).toMatchObject({ status: "approval_sent" }); // they were an admin when they approved
      await setRole(approver.userId, a.orgId, "member");

      const row = await waitForRow(a, runId, ["refused", "published"]);
      expect(row).toMatchObject({ status: "refused", approved_by: null, published_at: null });
      expect(row.reason).toMatch(/approved this report is no longer a company admin/);
      const status = await reportStatus(a, runId);
      expect(status.structuredContent).toMatchObject({ status: "refused", finished: true, published_at: null });
    } finally {
      await runs.dispose();
    }
  });

  it("the approver is removed from the company before publish: not published", async () => {
    const a = await sharedCompany("A");
    const approver = await memberOf(a, "approver");
    await setRole(approver.userId, a.orgId, "admin");
    const runs = await captureRuns();
    try {
      await runs.modifyAll(async (m) => {
        await m.mockEvent({ type: "report-approval", payload: { orgId: a.orgId, approverId: approver.userId, requestId: "approved-then-removed" } });
      });
      await removeFromCompany(approver.userId, a.orgId); // removed after the approval was sent, before the run publishes
      const runId = await startReport(a);
      const row = await waitForRow(a, runId, ["refused", "published"]);
      expect(row.status).toBe("refused");
      expect(row.reason).toMatch(/approved this report is no longer a member/);
    } finally {
      await runs.dispose();
    }
  });

  it("the person who started it is removed before publish: not published, even with a valid admin approval", async () => {
    const a = await sharedCompany("A");
    const starter = await memberOf(a, "starter");
    const runs = await captureRuns();
    try {
      await runs.modifyAll(async (m) => {
        await m.mockStepError({ name: "check approval and publish" }, new Error("Neon dropped the connection"), 1);
      });
      const runId = await startReport(starter);
      await waitForRow(a, runId, ["awaiting_approval"]);
      await callTool("approve_report", { run_id: runId }, a.token);
      await removeFromCompany(starter.userId, a.orgId);
      const row = await waitForRow(a, runId, ["refused", "published"]);
      expect(row.status).toBe("refused");
      expect(row.reason).toMatch(/started this report is no longer a member/);
    } finally {
      await runs.dispose();
    }
  });

  it("the starter is removed while the run is still reading: it stops before saving any totals", async () => {
    const a = await sharedCompany("A");
    const starter = await memberOf(a, "starter");
    const runs = await captureRuns();
    try {
      // Page 1 fails once; the starter is removed before its retry.
      await runs.modifyAll(async (m) => {
        await m.mockStepError({ name: "read orders page 1" }, new Error("Neon dropped the connection"), 1);
      });
      const runId = await startReport(starter);
      await removeFromCompany(starter.userId, a.orgId);
      const row = await waitForRow(a, runId, ["refused", "awaiting_approval"]);
      expect(row).toMatchObject({ status: "refused", summary: null });
      expect(row.reason).toMatch(/started this report is no longer a member/);
    } finally {
      await runs.dispose();
    }
  });
});
