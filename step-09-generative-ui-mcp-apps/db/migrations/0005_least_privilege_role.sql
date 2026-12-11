-- 0005: TWO ROLES. Run by the OWNER role (neondb_owner), which owns the tables
-- and runs every migration. This file creates the CONNECTOR role the Worker
-- logs in as (through Hyperdrive). It can read and write business rows, but it
-- can't change the schema and it has no BYPASSRLS.
--
-- Why in SQL and not in the Neon console: a role made in the console or API
-- joins neon_superuser and gets BYPASSRLS, which skips every policy. A role
-- made here with NOBYPASSRLS gets only what we grant below.
--
-- No password here (this file is committed). scripts/migrate.ts sets it from
-- APP_DB_PASSWORD, which lives only in a git-ignored file or the terminal.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    -- New roles are already NOSUPERUSER NOCREATEDB NOCREATEROLE; say NOBYPASSRLS out loud.
    CREATE ROLE stockroom_app LOGIN NOBYPASSRLS;
  END IF;
END $$;
-- Also correct a role that already existed with the wrong powers.
ALTER ROLE stockroom_app LOGIN NOBYPASSRLS;

-- Nobody but the owner may create objects in our schemas.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- Least privilege: exactly what the tools need, nothing more.
--   read:  every table a tool reads
--   write: only orders and order_items (create_order). No UPDATE, no DELETE.
GRANT SELECT ON categories, customers, products, orders, order_items TO stockroom_app;
GRANT INSERT ON orders, order_items TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app; -- read by compare_designs
-- No grant at all on schema_migrations or the other staging tables.

-- Row-level security does not apply to TRUNCATE, so NEITHER role may run it.
-- The owner gets every privilege on its own tables by default; take this one back.
REVOKE TRUNCATE ON categories, customers, products, orders, order_items,
  staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.products_2nf, staging.order_lines_2nf
  FROM CURRENT_USER;
