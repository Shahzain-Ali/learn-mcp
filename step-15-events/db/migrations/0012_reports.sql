-- 0012: YEAR-END SALES REPORTS (step 13). start_sales_report records a report
-- here and starts a run of the generate_sales_report Workflow
-- (src/report-workflow.ts). The Workflow reads the year's orders in pages,
-- computes the totals, saves them on this row, waits for an admin's approval
-- and then publishes the report. get_report_status reads this row.
--
-- One row per run. Its key (org_id, run_id) is what keeps the Workflow's
-- steps IDEMPOTENT: every step updates THIS row to the same values however
-- many times it runs, so a retried step never makes a second report.
--
-- Like every business table: org_id on every row, row-level security forced,
-- and the connector role gets only what the tools and the Workflow need.

CREATE TABLE reports (
  org_id        text NOT NULL,
  -- The Workflow instance id (a UUID), so a run and its row share one id.
  run_id        text NOT NULL,
  year          int  NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- The user who started it (an id from the auth database). The Workflow
  -- re-checks that this user is still a member of org_id before it saves or
  -- publishes anything.
  started_by    text NOT NULL,
  -- running: the Workflow is reading and computing.
  -- awaiting_approval: the totals are saved; it waits for a company admin.
  -- published: an admin approved it and was still an admin at publish time.
  -- refused: the starter or the approver lost the right before it finished.
  -- expired: nobody approved it in time. failed: a step kept failing.
  status        text NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- What the run is doing now, in words, for get_report_status.
  stage         text NOT NULL DEFAULT 'starting' CHECK (char_length(stage) <= 80),
  -- The finished totals (by month, top products, top customers), once saved.
  summary       jsonb,
  reason        text CHECK (char_length(reason) <= 300),
  -- The admin whose approval published it (checked again right before publishing).
  approved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (org_id, run_id),
  -- A published report always has its totals, its approver and a time.
  CHECK (status <> 'published' OR (summary IS NOT NULL AND approved_by IS NOT NULL AND published_at IS NOT NULL))
);
-- get_report_status with no id shows the company's latest report.
CREATE INDEX reports_latest ON reports (org_id, created_at DESC);
-- At most ONE unfinished report per company and year, so asking twice (or a
-- client retrying start_sales_report) doesn't start a second Workflow.
CREATE UNIQUE INDEX reports_one_open_per_year ON reports (org_id, year) WHERE status IN ('running', 'awaiting_approval');

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege. A report is never deleted, and its company, id, year and
-- starter never change; only how far it got and its result may change.
GRANT SELECT, INSERT ON reports TO stockroom_app;
GRANT UPDATE (status, stage, summary, reason, approved_by, published_at) ON reports TO stockroom_app;
REVOKE TRUNCATE ON reports FROM CURRENT_USER;
