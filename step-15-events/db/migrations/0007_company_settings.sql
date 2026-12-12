-- 0007: PER-COMPANY SETTINGS (step 7, book lesson 19.11). Each company's own
-- rules as data, not as per-company code. Like every business table it carries
-- org_id and is guarded by row-level security; scripts/migrate-all.ts applies
-- it to the shared database AND to every dedicated company database.
--
-- A company with no row uses the defaults below (the tool shows them), so a
-- new company needs no setup step.

CREATE TABLE company_settings (
  org_id text PRIMARY KEY,
  -- ISO 4217 code the company reports in. Amounts in the sales tables stay in PKR.
  currency text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  -- First month of the financial year (Pakistan's runs July to June).
  fiscal_year_start_month int NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Orders at or above this total (PKR) count as "large" for this company. 0 = no threshold.
  sales_threshold_pkr int NOT NULL DEFAULT 0 CHECK (sales_threshold_pkr BETWEEN 0 AND 1000000000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- The user who last changed them (an id from the auth database).
  updated_by text NOT NULL
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: read, create the company's row, and change the values only.
-- No UPDATE on org_id, so a row can never be moved to another company. No DELETE.
GRANT SELECT, INSERT ON company_settings TO stockroom_app;
GRANT UPDATE (currency, fiscal_year_start_month, sales_threshold_pkr, updated_at, updated_by) ON company_settings TO stockroom_app;
-- Row-level security does not apply to TRUNCATE.
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER;
