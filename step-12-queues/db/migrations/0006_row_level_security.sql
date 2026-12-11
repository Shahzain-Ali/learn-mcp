-- 0006: ROW-LEVEL SECURITY on every business table (book lessons 19.8, 19.9).
--
-- ENABLE turns the policies on. FORCE applies them to the table's OWNER too,
-- so no role we connect as skips them by accident. (Neon's owner role also has
-- BYPASSRLS, which beats FORCE; that is why the Worker never uses it.)
--
-- One policy per table, for ALL roles and ALL commands:
--   USING      which rows a query may see, update or delete
--   WITH CHECK which rows a query may write
-- Both compare org_id with the company the tool set for THIS transaction:
--   SELECT set_config('app.tenant_id', <company from the token>, true)
-- current_setting('app.tenant_id', true) is NULL (or '') when no company is
-- set, and org_id = NULL is never true, so a query with no company sees
-- nothing and writes nothing: it fails closed.
--
-- WITH CHECK is written out even though PostgreSQL would reuse USING without
-- it: a WITH CHECK of `true` would let one company write rows for another.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END $$;
