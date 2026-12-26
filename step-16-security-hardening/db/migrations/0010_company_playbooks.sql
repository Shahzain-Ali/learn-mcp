-- 0010: EACH COMPANY'S SALES PLAYBOOK (step 10). The settings an admin types
-- with update_company_playbook, which the server turns into that company's own
-- company-playbook skill (src/skills.ts). Plain data, never code or prompts:
-- src/playbook.ts renders it as quoted data under a heading that says so.
--
-- Like every business table: org_id on every row, row-level security forced,
-- the connector role may only read, create its company's row and change the
-- values. A company with no row has no playbook skill.

CREATE TABLE company_playbooks (
  org_id text PRIMARY KEY,
  -- The company's monthly sales target in PKR. 0 = no target.
  monthly_target_pkr int NOT NULL DEFAULT 0 CHECK (monthly_target_pkr BETWEEN 0 AND 1000000000),
  -- Product terms (delivery, payment, minimums), as one short paragraph.
  -- No backticks: the text is shown inside a code block, so it can't close it.
  product_terms text NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 600 AND product_terms !~ '`'),
  -- Who signs off what, in order: at most 5 short single-line steps.
  signoff_steps text[] NOT NULL DEFAULT '{}' CHECK (
    cardinality(signoff_steps) <= 5
    AND char_length(array_to_string(signoff_steps, '')) <= 600
    AND array_to_string(signoff_steps, '') !~ '[`\n\r]'
  ),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- The admin who last changed it (an id from the auth database).
  updated_by text NOT NULL
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: no UPDATE on org_id (a row can never move to another
-- company), no DELETE, no TRUNCATE.
GRANT SELECT, INSERT ON company_playbooks TO stockroom_app;
GRANT UPDATE (monthly_target_pkr, product_terms, signoff_steps, updated_at, updated_by) ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM CURRENT_USER;
