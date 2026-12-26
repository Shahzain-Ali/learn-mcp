import { forTenant, errorCode, type Db } from "../src/tenant";
import type { Client } from "pg";
import type { DatabaseName } from "../src/tenant-context";
import { asOwner, userWithSales, type TestUser } from "./helpers";
import { secretPolicy, withPolicies } from "./policies";

// ---------------------------------------------------------------------------
// The DATA MATRIX (book lesson 19.12): act as company A against EVERY table
// and try to read, write, change and delete company B's rows. It returns a
// list of failures; an empty list means A could reach nothing of B's.
//
// `runAs` is how A reaches the database. The real one is forTenant; the
// planted-bug tests pass a broken one to prove the matrix notices.
// ---------------------------------------------------------------------------

export type Runner = <T>(orgId: string, run: (db: Db) => Promise<T>) => Promise<T>;
/** The real door, into one database: the shared one by default, or a dedicated one (step 7). */
export const viaForTenantIn =
  (database: DatabaseName): Runner =>
  (orgId, run) =>
    forTenant({ orgId, database }, run);
export const viaForTenant: Runner = viaForTenantIn("shared");

/** Thrown at the end of a probe so whatever it wrote is rolled back. */
class RollBack extends Error {}
const DENIED = "42501"; // insufficient_privilege, also what a policy violation raises

/** Every table in our schemas except migrations bookkeeping, found in the catalog, so a new table is covered automatically. */
export async function businessTables(database: DatabaseName = "shared"): Promise<string[]> {
  const { rows } = await asOwner((db) =>
    db.query<{ name: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
        WHERE schemaname IN ('public', 'staging') AND tablename <> 'schema_migrations' ORDER BY 1`,
    ),
    database,
  );
  return rows.map((r) => r.name);
}

/**
 * How to write ONE valid row of company B into a table the connector may
 * INSERT into: valid in every other way (foreign keys, unique keys), so the
 * only thing that can stop it is the policy's WITH CHECK.
 */
const WRITE_PROBES: Record<string, { sql: string; valuesFor: (owner: Client, b: string) => Promise<unknown[]>; needsRowsOfB?: false }> = {
  // Step 7. B's settings row must NOT exist yet, or the primary key (not the policy) would stop it.
  "public.company_settings": {
    sql: "INSERT INTO company_settings (org_id, updated_by) VALUES ($1, 'matrix')",
    valuesFor: async (owner, b) => {
      await owner.query("DELETE FROM company_settings WHERE org_id = $1", [b]);
      return [b];
    },
    needsRowsOfB: false,
  },
  // Step 10. Like settings: B's playbook row must NOT exist yet, so only the policy can stop it.
  "public.company_playbooks": {
    sql: "INSERT INTO company_playbooks (org_id, updated_by) VALUES ($1, 'matrix')",
    valuesFor: async (owner, b) => {
      await owner.query("DELETE FROM company_playbooks WHERE org_id = $1", [b]);
      return [b];
    },
    needsRowsOfB: false,
  },
  // Step 8. A new document for B (none with this id exists), and a new rule under B's own document.
  "public.policy_documents": {
    sql: "INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'matrix-probe', 'Probe', 'matrix')",
    valuesFor: async (_owner, b) => [b],
    needsRowsOfB: false,
  },
  "public.policy_passages": {
    sql: "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, 999, 'Probe rule', $3::vector)",
    valuesFor: async (owner, b) => {
      // B must own a document for the rule to point at; give it one if it has none (e.g. the demo company).
      await owner.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'matrix-parent', 'Parent', 'matrix') ON CONFLICT DO NOTHING", [b]);
      return [b, "matrix-parent", JSON.stringify(Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)))];
    },
    needsRowsOfB: false,
  },
  // Step 12. A new import for B (none with this id exists), and a row under B's own import.
  "public.imports": {
    sql: "INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, 'matrix-probe', 'matrix', 1)",
    valuesFor: async (_owner, b) => [b],
    needsRowsOfB: false,
  },
  "public.import_rows": {
    sql: "INSERT INTO import_rows (org_id, import_id, row_number, status, reason) VALUES ($1, 'matrix-parent', 2, 'failed', 'probe')",
    valuesFor: async (owner, b) => {
      // B must own an import for the row to point at; give it one if it has none.
      await owner.query("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, 'matrix-parent', 'matrix', 1) ON CONFLICT DO NOTHING", [b]);
      return [b];
    },
    needsRowsOfB: false,
  },
  // Step 13. A new report for B (none with this id exists).
  "public.reports": {
    sql: "INSERT INTO reports (org_id, run_id, year, started_by, period_start, months) VALUES ($1, 'matrix-probe', 1999 + 1, 'matrix', '2000-01-01', 12)",
    valuesFor: async (_owner, b) => [b],
    needsRowsOfB: false,
  },
  // Step 15. A new event for B (none with this id exists).
  "public.event_outbox": {
    sql: "INSERT INTO event_outbox (org_id, event_id, name, data, user_id, request_id) VALUES ($1, 'matrix-probe', 'order.created', '{}', 'matrix', 'matrix')",
    valuesFor: async (_owner, b) => [b],
    needsRowsOfB: false,
  },
  "public.orders": {
    sql: "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, current_date)",
    valuesFor: async (owner, b) => {
      const c = (await owner.query("SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1", [b])).rows[0];
      return [b, 2_000_000_000, c.customer_id];
    },
  },
  "public.order_items": {
    sql: "INSERT INTO order_items (org_id, order_id, product_id, unit_price, quantity) VALUES ($1, $2, $3, $4, 1)",
    valuesFor: async (owner, b) => {
      const r = (await owner.query(
        `SELECT o.order_id, p.product_id, p.list_price FROM orders o JOIN products p ON p.org_id = o.org_id
          WHERE o.org_id = $1 AND NOT EXISTS (SELECT 1 FROM order_items i
                WHERE i.org_id = o.org_id AND i.order_id = o.order_id AND i.product_id = p.product_id)
          LIMIT 1`,
        [b],
      )).rows[0];
      return [b, r.order_id, r.product_id, r.list_price];
    },
  },
};

/** Runs `probe` as A; returns what happened, always rolling back. */
async function attempt(runAs: Runner, a: string, probe: (db: Db) => Promise<number>): Promise<{ rows: number } | { code: string }> {
  let rows = 0;
  try {
    await runAs(a, async (db) => {
      rows = await probe(db);
      throw new RollBack();
    });
  } catch (error) {
    if (error instanceof RollBack) return { rows };
    return { code: errorCode(error) };
  }
  return { rows };
}

/** `database`: where both companies' rows are (step 7: the shared database, or a dedicated one). */
export async function runDataMatrix(runAs: Runner, a: string, b: string, database: DatabaseName = "shared"): Promise<string[]> {
  // One owner connection for all the "what is really there" questions; every
  // probe as A still gets its own connection and transaction from runAs.
  const tables = await businessTables(database);
  return asOwner((owner) => matrix(owner, runAs, a, b, tables), database);
}

async function matrix(owner: Client, runAs: Runner, a: string, b: string, tables: string[]): Promise<string[]> {
  const failures: string[] = [];
  const ownerOne = async (sql: string, params: unknown[]) => (await owner.query(sql, params)).rows[0];
  for (const table of tables) {
    // Table names come from the catalog above, never from input.
    const truth = await ownerOne(
      `SELECT count(*) FILTER (WHERE org_id = $1)::int AS a, count(*) FILTER (WHERE org_id = $2)::int AS b FROM ${table}`,
      [a, b],
    );

    // READ: A must see all of its own rows and none of anyone else's.
    const read = await attempt(runAs, a, async (db) => {
      const r = await db.query<{ own: number; other: number }>(
        `SELECT count(*) FILTER (WHERE org_id = $1)::int AS own, count(*) FILTER (WHERE org_id IS DISTINCT FROM $1)::int AS other FROM ${table}`,
        [a],
      );
      const { own, other } = r.rows[0]!;
      if (other > 0) failures.push(`${table}: A read ${other} row(s) of other companies`);
      if (own !== truth.a) failures.push(`${table}: A saw ${own} of its own ${truth.a} row(s)`);
      return 0;
    });
    // No SELECT grant at all (42501) means A reads nothing: fine for tables no tool reads.
    if ("code" in read && read.code !== DENIED) failures.push(`${table}: read failed with ${read.code}`);

    // WRITE: A must not create a row for B.
    const canInsert = (await ownerOne("SELECT has_table_privilege('stockroom_app', $1, 'INSERT') AS ok", [table])).ok;
    if (canInsert) {
      const probe = WRITE_PROBES[table];
      if (!probe) {
        failures.push(`${table}: the connector may INSERT but the matrix has no write probe for it`);
      } else if (truth.b === 0 && probe.needsRowsOfB !== false) {
        failures.push(`${table}: company B has no rows, so the write probe can't run`);
      } else {
        const values = await probe.valuesFor(owner, b);
        const write = await attempt(runAs, a, async (db) => (await db.query(probe.sql, values)).rowCount ?? 0);
        if ("rows" in write) failures.push(`${table}: A wrote a row for company B`);
        else if (write.code !== DENIED) failures.push(`${table}: write probe was inconclusive (${write.code})`);
      }
    }

    // CHANGE and DELETE: A must touch none of B's rows (usually: no grant at all).
    for (const sql of [`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, `DELETE FROM ${table} WHERE org_id = $1`]) {
      const change = await attempt(runAs, a, async (db) => (await db.query(sql, [b])).rowCount ?? 0);
      if ("rows" in change && change.rows > 0) failures.push(`${table}: A changed ${change.rows} row(s) of company B (${sql.split(" ")[0]})`);
      if ("code" in change && change.code !== DENIED) failures.push(`${table}: ${sql.split(" ")[0]} probe failed with ${change.code}`);
    }
  }
  return failures;
}

/** Two companies with the same demo sales, and B with a few rows only B has. */
export async function twoCompanies(): Promise<{ a: TestUser; b: TestUser }> {
  const a = await userWithSales("company-a");
  const b = await userWithSales("company-b");
  await asOwner(async (db) => {
    await db.query("INSERT INTO customers VALUES ($1, 500, 'B-Only Secret Traders', 'secret@b-only.example', 'Zhob B-Only Town')", [b.orgId]);
    await db.query("INSERT INTO products VALUES ($1, 500, 1, 'B-Only Secret Product', 9999)", [b.orgId]);
    await db.query("INSERT INTO orders VALUES ($1, 5000, 500, '2026-12-01')", [b.orgId]);
    await db.query("INSERT INTO order_items VALUES ($1, 5000, 500, 9999, 7)", [b.orgId]);
    // Step 8: B's policies, with a rule only B has.
    await withPolicies(db, b.orgId, "standard", [secretPolicy("B")]);
  });
  return { a, b };
}
