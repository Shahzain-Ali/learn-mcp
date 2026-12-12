import { describe, expect, it } from "vitest";
import { close, connect, forTenant } from "../src/tenant";
import { asOwner, ownerOne, userWithSales, withoutTenant } from "./helpers";

// ---------------------------------------------------------------------------
// The database guards themselves (book lessons 19.8 to 19.10), checked in the
// database catalog of the test branch, which the migrations just rebuilt.
// ---------------------------------------------------------------------------

const SCHEMAS = ["public", "staging"];
// Every table in our schemas except the migrations bookkeeping holds company rows.
const BUSINESS_TABLES_SQL = `
  SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
   WHERE schemaname = ANY($1) AND tablename <> 'schema_migrations' ORDER BY 1`;

const rows = async (sql: string, params: unknown[] = []) => (await asOwner((db) => db.query(sql, params))).rows;

describe("the connector role", () => {
  it("is what the Worker logs in as, through Hyperdrive", async () => {
    const who = await withoutTenant((db) => db.query("SELECT current_user AS u"));
    expect(who.rows[0].u).toBe("stockroom_app");
  });

  it("has no BYPASSRLS and no other way around the policies", async () => {
    const role = await ownerOne("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'");
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
    // Not a member of any role that has them (Neon's console roles join neon_superuser).
    const inherited = await rows(
      `SELECT r.rolname FROM pg_roles r
        WHERE (r.rolbypassrls OR r.rolsuper OR r.rolname IN ('pg_read_all_data', 'pg_write_all_data'))
          AND r.rolname <> 'stockroom_app' AND pg_has_role('stockroom_app', r.oid, 'MEMBER')`,
    );
    expect(inherited).toEqual([]);
  });

  it("can't change the schema or read the migrations table", async () => {
    for (const ddl of ["CREATE TABLE public.sneaky (id int)", "ALTER TABLE orders DISABLE ROW LEVEL SECURITY", "DROP POLICY tenant_isolation ON orders"]) {
      await expect(withoutTenant((db) => db.query(ddl)), ddl).rejects.toMatchObject({ code: "42501" });
    }
    await expect(withoutTenant((db) => db.query("SELECT * FROM schema_migrations"))).rejects.toMatchObject({ code: "42501" });
  });

  it("may only read, insert orders, settings, playbooks and imports, change their values, and replace policy documents: no other UPDATE or DELETE, no TRUNCATE", async () => {
    const grants = await rows(
      `SELECT table_schema || '.' || table_name AS t, string_agg(privilege_type, ',' ORDER BY privilege_type) AS p
         FROM information_schema.role_table_grants WHERE grantee = 'stockroom_app' GROUP BY 1 ORDER BY 1`,
    );
    expect(grants).toEqual([
      { t: "public.categories", p: "SELECT" },
      // Step 10: an admin creates and changes the company's playbook; no DELETE.
      { t: "public.company_playbooks", p: "INSERT,SELECT" },
      { t: "public.company_settings", p: "INSERT,SELECT" },
      { t: "public.customers", p: "SELECT" },
      // Step 15: an event is written once (with its order) and never deleted.
      { t: "public.event_outbox", p: "INSERT,SELECT" },
      // Step 12: imports and their rows are written once and never deleted (retries depend on it).
      { t: "public.import_rows", p: "INSERT,SELECT" },
      { t: "public.imports", p: "INSERT,SELECT" },
      { t: "public.order_items", p: "INSERT,SELECT" },
      { t: "public.orders", p: "INSERT,SELECT" },
      // Step 8: add_policy_document replaces a document (DELETE then INSERT); no UPDATE.
      { t: "public.policy_documents", p: "DELETE,INSERT,SELECT" },
      { t: "public.policy_passages", p: "DELETE,INSERT,SELECT" },
      { t: "public.products", p: "SELECT" },
      // Step 13: a report is recorded once and never deleted; its run only moves it on.
      { t: "public.reports", p: "INSERT,SELECT" },
      { t: "staging.flat_sales", p: "SELECT" },
    ]);
    // Step 7: UPDATE only on company_settings' value columns, never on org_id,
    // so a settings row can't be moved to another company. Step 10: the same
    // for company_playbooks.
    const updates = await rows(
      `SELECT table_name || '.' || column_name AS c FROM information_schema.column_privileges
        WHERE grantee = 'stockroom_app' AND privilege_type = 'UPDATE' ORDER BY 1`,
    );
    expect(updates.map((r: { c: string }) => r.c)).toEqual([
      "company_playbooks.monthly_target_pkr",
      "company_playbooks.product_terms",
      "company_playbooks.signoff_steps",
      "company_playbooks.updated_at",
      "company_playbooks.updated_by",
      "company_settings.currency",
      "company_settings.fiscal_year_start_month",
      "company_settings.sales_threshold_pkr",
      "company_settings.updated_at",
      "company_settings.updated_by",
      // Step 15: only when an event was published; never what it says or whose it is.
      "event_outbox.published_at",
      // Step 12: only an import's status and reason may change (running -> refused or failed).
      "imports.reason",
      "imports.status",
      // Step 13: how far a report got and its result; never its company, id, year or starter.
      "reports.approved_by",
      // Step 14: a report task's order count, progress and last change.
      "reports.order_count",
      "reports.progress",
      "reports.published_at",
      "reports.reason",
      "reports.stage",
      "reports.status",
      "reports.summary",
      "reports.updated_at",
    ]);
  });
});

describe("row-level security", () => {
  it("is enabled AND forced on every business table, with a tenant policy for USING and WITH CHECK", async () => {
    const tables = await rows(BUSINESS_TABLES_SQL, [SCHEMAS]);
    expect(tables.length).toBe(18); // step 7 added company_settings, step 8 policy_documents and policy_passages, step 10 company_playbooks, step 12 imports and import_rows, step 13 reports, step 15 event_outbox
    for (const { name } of tables) {
      const t = await ownerOne("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass", [name]);
      expect(t, name).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const policies = await rows(
        "SELECT policyname, cmd, roles::text[] AS roles, qual, with_check FROM pg_policies WHERE format('%I.%I', schemaname, tablename) = $1",
        [name],
      );
      expect(policies, name).toHaveLength(1);
      const [p] = policies;
      expect(p.cmd, name).toBe("ALL");
      expect(p.roles, name).toEqual(["public"]); // every role, owner included
      for (const clause of [p.qual, p.with_check]) {
        expect(clause, name).toBe("(org_id = current_setting('app.tenant_id'::text, true))");
      }
    }
  });

  it("fails closed: with no company set, the connector sees and writes nothing", async () => {
    const alice = await userWithSales("alice");
    const seen = await withoutTenant((db) => db.query("SELECT count(*)::int AS n FROM orders"));
    expect(seen.rows[0].n).toBe(0);
    await expect(
      withoutTenant((db) => db.query("INSERT INTO orders VALUES ($1, 999999, 1, current_date)", [alice.orgId])),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("forgets the company when the transaction ends, so a reused connection can't leak it", async () => {
    const alice = await userWithSales("alice");
    const client = await connect("shared");
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [alice.orgId]);
      expect((await client.query("SELECT count(*)::int AS n FROM orders")).rows[0].n).toBeGreaterThan(0);
      await client.query("COMMIT");
      // Same connection, next "request": no company, so no rows.
      expect((await client.query("SELECT count(*)::int AS n FROM orders")).rows[0].n).toBe(0);
    } finally {
      await close(client);
    }
  });

  it("forTenant sees exactly the company's own rows", async () => {
    const alice = await userWithSales("alice");
    await userWithSales("bob");
    const own = await ownerOne("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [alice.orgId]);
    const seen = await forTenant(alice, (db) => db.query("SELECT count(*)::int AS n, count(DISTINCT org_id)::int AS companies FROM order_items"));
    expect(seen.rows[0]).toEqual({ n: own.n, companies: 1 });
  });
});

describe("what row-level security doesn't cover (lesson 19.10)", () => {
  it("neither role may TRUNCATE (policies don't apply to it)", async () => {
    const tables = await rows(BUSINESS_TABLES_SQL, [SCHEMAS]);
    for (const { name } of tables) {
      const t = await ownerOne(
        "SELECT has_table_privilege('stockroom_app', $1, 'TRUNCATE') AS app, has_table_privilege(current_user, $1, 'TRUNCATE') AS owner",
        [name],
      );
      expect(t, name).toEqual({ app: false, owner: false });
    }
  });

  it("the connector can't reach a SECURITY DEFINER function, an unsafe view or a materialized view", async () => {
    const definers = await rows(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname = ANY($1) AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
      [SCHEMAS],
    );
    expect(definers).toEqual([]);
    const views = await rows(
      `SELECT c.oid::regclass::text AS v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
          AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)))`,
      [SCHEMAS],
    );
    expect(views).toEqual([]);
  });
});
