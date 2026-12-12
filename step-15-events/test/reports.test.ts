import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { endReport, pageTotals, publishReport, saveReport, summarize, ORDERS_PER_PAGE } from "../src/report-workflow";
import { asOwner, callTool } from "./helpers";
import { captureRuns, groundTruth, reportRow, reportStatus, startReport, waitForRow, YEAR } from "./report-helpers";
import { memberOf, sharedCompany } from "./tenancy/fixtures";

// ---------------------------------------------------------------------------
// YEAR-END REPORTS (step 13): the three tools, the Workflow's steps, retries,
// the approval wait and its timeout, and idempotent steps. Isolation between
// companies and authority at run time are in tenancy/workflow-isolation.test.ts.
// ---------------------------------------------------------------------------

describe("start_sales_report starts a durable run and answers at once", () => {
  it("returns a run id straight away; the run reads every page, saves totals that match the orders, and waits for approval", async () => {
    const admin = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const response = await callTool("start_sales_report", { year: YEAR }, admin.token);
      expect(response.structuredContent).toMatchObject({ year: YEAR, status: "running", already_running: false });
      const runId = response.structuredContent.run_id;
      expect(runId).toMatch(/^[0-9a-f-]{36}$/);

      const row = await waitForRow(admin, runId, ["awaiting_approval"]);
      const truth = await groundTruth(admin);
      // 78 demo orders in 2026 plus the company's own December order: two pages of 50.
      expect(truth.orders).toBeGreaterThan(ORDERS_PER_PAGE);
      const [run] = await runs.get();
      expect(await run!.waitForStepResult({ name: "read orders page 2" })).toMatchObject({ refused: false, more: false });
      expect(row.summary).toMatchObject({ year: YEAR, orders: truth.orders, units: truth.units, revenue_pkr: truth.revenue });
      expect(row.summary.by_month).toHaveLength(12);
      expect(row.summary.by_month.reduce((sum: number, m: { revenue_pkr: number }) => sum + m.revenue_pkr, 0)).toBe(truth.revenue);
      expect(row.summary.top_products.length).toBeLessThanOrEqual(10);
      // The instance is now paused on step.waitForEvent (no CPU while it waits): not finished, not failed.
      // (Deployed, its status reads "waiting"; the local test engine reports "running".)
      expect(["waiting", "running"]).toContain((await (await env.REPORT_WORKFLOW.get(runId)).status()).status);

      const status = await reportStatus(admin, runId);
      expect(status.structuredContent).toMatchObject({ run_id: runId, status: "awaiting_approval", finished: false, started_by_you: true, published_at: null });
      expect(status.structuredContent.summary.revenue_pkr).toBe(truth.revenue);
      expect(status.content[0].text).toMatch(/waiting for a company admin to approve them with approve_report/);
    } finally {
      await runs.dispose();
    }
  });

  it("an admin's approval publishes it; get_report_status then shows it published", async () => {
    const admin = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const runId = await startReport(admin);
      await waitForRow(admin, runId, ["awaiting_approval"]);
      const approved = await callTool("approve_report", { run_id: runId }, admin.token);
      expect(approved.structuredContent).toEqual({ run_id: runId, status: "approval_sent" });
      const row = await waitForRow(admin, runId, ["published", "refused"]);
      expect(row).toMatchObject({ status: "published", approved_by: admin.userId });
      expect(row.published_at).not.toBeNull();
      const [run] = await runs.get();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ status: "published" });
      const status = await reportStatus(admin); // no id: the company's latest
      expect(status.structuredContent).toMatchObject({ run_id: runId, status: "published", finished: true, approved_by_you: true });
      // Once published it can't be approved again.
      const again = await callTool("approve_report", { run_id: runId }, admin.token);
      expect(again.content[0].text).toMatch(/is published, so it can't be approved/);
    } finally {
      await runs.dispose();
    }
  });

  it("a member can start a report but not approve it; an admin of the same company can", async () => {
    const admin = await sharedCompany("A");
    const member = await memberOf(admin);
    const runs = await captureRuns();
    try {
      const runId = await startReport(member);
      await waitForRow(admin, runId, ["awaiting_approval"]);
      const refused = await callTool("approve_report", { run_id: runId }, member.token);
      expect(refused.content[0].text).toMatch(/403 Forbidden: approve_report is for company admins only/);
      // The admin sees the member's report (reports are company-wide) and approves it.
      expect((await reportStatus(admin, runId)).structuredContent).toMatchObject({ status: "awaiting_approval", started_by_you: false });
      await callTool("approve_report", { run_id: runId }, admin.token);
      expect(await waitForRow(admin, runId, ["published", "refused"])).toMatchObject({ status: "published", approved_by: admin.userId });
    } finally {
      await runs.dispose();
    }
  });

  it("asking twice for the same year returns the unfinished run instead of starting another", async () => {
    const admin = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      const first = await startReport(admin);
      const second = await callTool("start_sales_report", { year: YEAR }, admin.token);
      expect(second.structuredContent).toMatchObject({ run_id: first, already_running: true });
      expect(await runs.get()).toHaveLength(1);
    } finally {
      await runs.dispose();
    }
  });

  it("refuses a future year, a bad run id and an unknown run, with a message that says what to do", async () => {
    const admin = await sharedCompany("A");
    expect((await callTool("start_sales_report", { year: 2099 }, admin.token)).content[0].text).toMatch(/hasn't started yet/);
    expect((await reportStatus(admin)).content[0].text).toMatch(/no year-end reports yet\. Use start_sales_report/);
    const bad = await callTool("get_report_status", { run_id: "not-a-uuid" }, admin.token);
    expect(bad.isError || bad.error).toBeTruthy();
    const unknown = await reportStatus(admin, crypto.randomUUID());
    expect(unknown.content[0].text).toMatch(/No report .* was found in this company/);
  });
});

describe("durable steps: retries, failures and the approval timeout", () => {
  it("a step that fails once is retried, and the run still finishes with the right totals", async () => {
    const admin = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      await runs.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read orders page 1" }, new Error("Neon dropped the connection"), 1);
      });
      const runId = await startReport(admin);
      const row = await waitForRow(admin, runId, ["awaiting_approval", "failed"]);
      expect(row.status).toBe("awaiting_approval");
      expect(row.summary.revenue_pkr).toBe((await groundTruth(admin)).revenue);
    } finally {
      await runs.dispose();
    }
  });

  it("a step that keeps failing ends the run as failed, and get_report_status says so", async () => {
    const admin = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      await runs.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read orders page 1" }, new Error("Neon is down"));
      });
      const runId = await startReport(admin);
      const [run] = await runs.get();
      await run!.waitForStatus("errored");
      const row = await waitForRow(admin, runId, ["failed"]);
      expect(row.reason).toMatch(/kept failing after several attempts/);
      const status = await reportStatus(admin, runId);
      expect(status.structuredContent).toMatchObject({ status: "failed", finished: true, summary: null });
      expect(status.content[0].text).toMatch(/Start a new report to try again/);
      // A failed report is finished, so the same year can be started again.
      expect(await startReport(admin)).not.toBe(runId);
    } finally {
      await runs.dispose();
    }
  });

  it("nobody approves in time: the wait times out and the report expires unpublished", async () => {
    const admin = await sharedCompany("A");
    const runs = await captureRuns();
    try {
      await runs.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for approval" });
      });
      const runId = await startReport(admin);
      const row = await waitForRow(admin, runId, ["expired", "published"]);
      expect(row).toMatchObject({ status: "expired", approved_by: null, published_at: null });
      expect(row.reason).toMatch(/No company admin approved this report within 7 days/);
      const [run] = await runs.get();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toEqual({ status: "expired" });
    } finally {
      await runs.dispose();
    }
  });
});

describe("every step is idempotent: running it twice changes nothing more", () => {
  it("saving the same totals twice leaves one report with the same totals", async () => {
    const admin = await sharedCompany("A");
    const runId = crypto.randomUUID();
    await asOwner((db) => db.query("INSERT INTO reports (org_id, run_id, year, started_by, period_start, months) VALUES ($1, $2, $3, $4, make_date($3, 1, 1), 12)", [admin.orgId, runId, YEAR, admin.userId]));
    const envelope = { orgId: admin.orgId, userId: admin.userId, requestId: "test" };
    const summary = summarize(YEAR, []);
    expect(await saveReport(envelope, runId, summary)).toBe("awaiting_approval");
    expect(await saveReport(envelope, runId, summary)).toBe("awaiting_approval");
    expect((await reportRow(admin, runId)).summary).toEqual(summary);
  });

  it("publishing twice keeps the first publish time; ending a published report changes nothing", async () => {
    const admin = await sharedCompany("A");
    const runId = crypto.randomUUID();
    await asOwner((db) => db.query("INSERT INTO reports (org_id, run_id, year, started_by, period_start, months) VALUES ($1, $2, $3, $4, make_date($3, 1, 1), 12)", [admin.orgId, runId, YEAR, admin.userId]));
    const envelope = { orgId: admin.orgId, userId: admin.userId, requestId: "test" };
    await saveReport(envelope, runId, summarize(YEAR, []));
    const approval = { orgId: admin.orgId, approverId: admin.userId, requestId: "test" };
    expect(await publishReport(envelope, runId, approval)).toBe("published");
    const first = (await reportRow(admin, runId)).published_at;
    expect(await publishReport(envelope, runId, approval)).toBe("published");
    expect(await endReport(envelope, runId, "failed", "late failure")).toBe("published");
    expect(await reportRow(admin, runId)).toMatchObject({ status: "published", published_at: first, reason: null });
  });

  it("the totals are pure arithmetic: an order with no lines still counts, and pages add up to the whole", () => {
    const line = (order_id: number, month: number, product_id: number | null, quantity: number | null, unit_price: number | null) => ({
      order_id, month, customer_id: 1, customer: "Karachi Foods", city: "Karachi", product_id, product: product_id ? `P${product_id}` : null, quantity, unit_price,
    });
    const one = pageTotals([line(1, 1, 7, 2, 100), line(1, 1, 8, 1, 50), line(2, 3, null, null, null)]);
    expect(one).toMatchObject({ lastOrderId: 2, more: false });
    expect(one.totals).toMatchObject({ orders: 2, units: 3, revenue: 250 });
    const two = pageTotals([line(3, 3, 7, 1, 100)]);
    const report = summarize(YEAR, [one.totals, two.totals]);
    expect(report).toMatchObject({ orders: 3, units: 4, revenue_pkr: 350 });
    expect(report.by_month[2]).toEqual({ month: "2026-03", orders: 2, revenue_pkr: 100 });
    expect(report.top_products[0]).toEqual({ product: "P7", units: 3, revenue_pkr: 300 });
    expect(report.top_customers[0]).toEqual({ customer: "Karachi Foods", city: "Karachi", orders: 3, revenue_pkr: 350 });
    expect(summarize(YEAR, [one.totals, two.totals])).toEqual(report);
  });
});
