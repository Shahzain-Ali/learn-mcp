-- 0011: BULK ORDER IMPORTS (step 12). bulk_import_orders records an import
-- here, puts its rows on the order-imports queue in messages of 50, and the
-- queue consumer writes the orders in the background (src/import-consumer.ts).
--
--   imports      one row per import: who started it, how many rows, its state
--   import_rows  one row per CSV row the consumer has finished with, done or
--                failed (with the reason). Its key (org_id, import_id,
--                row_number) is what makes the consumer IDEMPOTENT: a message
--                delivered twice finds its rows already here and writes
--                nothing new, so a retry never creates a duplicate order.
--
-- Like every business table: org_id on every row, row-level security forced,
-- and the connector role gets only what the tools and the consumer need.

-- The order's number in the customer's old system, kept so a person can match
-- an imported order to their CSV. NULL for orders made in the app.
ALTER TABLE orders ADD COLUMN source_ref text CHECK (char_length(source_ref) <= 40);

CREATE TABLE imports (
  org_id      text NOT NULL,
  import_id   text NOT NULL,
  -- The user who started it (an id from the auth database). The consumer
  -- re-checks that this user is still an admin of org_id before every write.
  started_by  text NOT NULL,
  total_rows  int  NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  -- running: rows are still being written. refused: the starter lost the right
  -- to import, so the remaining rows were not written. failed: the rows could
  -- not be queued at all. "Finished" is worked out from import_rows.
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'refused', 'failed')),
  reason      text CHECK (char_length(reason) <= 300),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);
-- get_import_status with no id shows the caller's latest import.
CREATE INDEX imports_by_starter ON imports (org_id, started_by, created_at DESC);

CREATE TABLE import_rows (
  org_id      text NOT NULL,
  import_id   text NOT NULL,
  -- The row's line in the CSV, counting the header as line 1, so the number
  -- matches what a person sees in a spreadsheet.
  row_number  int  NOT NULL CHECK (row_number >= 2),
  status      text NOT NULL CHECK (status IN ('done', 'failed')),
  reason      text CHECK (char_length(reason) <= 200),
  order_id    int,
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  -- A done row always points at its order; a failed row always says why.
  CHECK ((status = 'done' AND order_id IS NOT NULL) OR (status = 'failed' AND reason IS NOT NULL AND order_id IS NULL))
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.imports', 'public.import_rows'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END $$;

-- Least privilege. An import's rows are written once and never changed or
-- deleted (that is what keeps retries safe); only an import's status and
-- reason may change, and never its company, starter or size.
GRANT SELECT, INSERT ON imports, import_rows TO stockroom_app;
GRANT UPDATE (status, reason) ON imports TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM CURRENT_USER;
