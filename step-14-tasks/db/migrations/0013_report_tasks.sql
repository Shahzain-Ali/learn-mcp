-- 0013: REPORTS AS MCP TASKS (step 14). generate_sales_report starts the same
-- Workflow as start_sales_report, but for a period of 1 to 36 months, and the
-- client follows it as a standard MCP task (tasks/get, tasks/update,
-- tasks/cancel) instead of with our own status tool. A task's handle IS its
-- run_id (the Workflow instance id), so the task's state lives on this row and
-- any copy of the Worker can answer for it.
--
-- New columns:
--   kind          'year_end' (start_sales_report: waits for an admin's approval
--                 and is published) or 'task' (generate_sales_report: returned
--                 to the person who asked, no approval)
--   period_start  first day of the period; months: how many months it covers
--   order_count   how many orders the period holds, counted before the run
--                 reads them (shown in the confirmation form and the progress)
--   progress      0 to 100, written by the Workflow's steps
--   updated_at    when anything on the row last changed (the task's lastUpdatedAt)
--
-- New statuses:
--   awaiting_confirmation  a task over 12 months waits for its starter to
--                          confirm the size (the task is input_required)
--   completed              a task's report is saved and returned
--   cancelled              the starter declined or cancelled it, or lost the
--                          right to it while it waited
-- Year-end rows keep using the step 13 statuses.

ALTER TABLE reports
  ADD COLUMN kind         text NOT NULL DEFAULT 'year_end' CHECK (kind IN ('year_end', 'task')),
  ADD COLUMN period_start date,
  ADD COLUMN months       int CHECK (months BETWEEN 1 AND 36),
  ADD COLUMN order_count  int CHECK (order_count >= 0),
  ADD COLUMN progress     int NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  ADD COLUMN updated_at   timestamptz NOT NULL DEFAULT now();

-- Year-end rows written before this migration cover a calendar year.
UPDATE reports SET period_start = make_date(year, 1, 1), months = 12 WHERE period_start IS NULL;
ALTER TABLE reports ALTER COLUMN period_start SET NOT NULL, ALTER COLUMN months SET NOT NULL;

ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check CHECK (
  status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'awaiting_confirmation', 'completed', 'cancelled')
);
-- Each kind has only its own statuses.
ALTER TABLE reports ADD CONSTRAINT reports_status_fits_kind CHECK (
  (kind = 'year_end' AND status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed'))
  OR (kind = 'task' AND status IN ('awaiting_confirmation', 'running', 'completed', 'cancelled', 'failed'))
);
-- A completed task always has its totals.
ALTER TABLE reports ADD CONSTRAINT reports_completed_has_summary CHECK (status <> 'completed' OR summary IS NOT NULL);

-- "One unfinished report per company and year" is about year-end reports only:
-- a company may run several task reports for different periods at once.
DROP INDEX reports_one_open_per_year;
CREATE UNIQUE INDEX reports_one_open_per_year ON reports (org_id, year) WHERE kind = 'year_end' AND status IN ('running', 'awaiting_approval');

-- Least privilege, as in 0012: the new facts are written once, at INSERT (the
-- table-wide INSERT grant covers them); only how far the run got may change.
GRANT UPDATE (order_count, progress, updated_at) ON reports TO stockroom_app;
