// Copies the demo company's sales into another company, so a signed-in
// account has data to ask about. Safe to run twice.
//
// It runs as the owner, which on Neon can bypass row-level security, but it
// still sets the company the same way the Worker does, so it works under the
// policies too: read the demo rows as company "demo", then write them as the
// target company, all in one transaction.
import type { Client } from "pg";

export const DEMO_ORG = "demo";

// Parents before children, so every foreign key finds its row.
const TABLES: [table: string, columns: string][] = [
  ["staging.flat_sales", "row_no, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, category_manager, unit_price, quantity"],
  ["categories", "category_id, name, manager"],
  ["customers", "customer_id, name, email, city"],
  ["products", "product_id, category_id, name, list_price, description, description_embedding"],
  ["orders", "order_id, customer_id, order_date"],
  ["order_items", "order_id, product_id, unit_price, quantity"],
];

const asCompany = (client: Pick<Client, "query">, orgId: string) =>
  client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

export async function copyDemoData(client: Pick<Client, "query">, orgId: string): Promise<number> {
  if (!orgId.trim() || orgId === DEMO_ORG) throw new Error("Give the id of your own company, not the demo company.");
  let copied = 0;
  await client.query("BEGIN");
  try {
    for (const [table, columns] of TABLES) {
      // Table and column names come from the fixed list above, never from input.
      await asCompany(client, DEMO_ORG);
      // json_agg in SQL keeps dates as plain "2026-01-05" text: no time zone can shift them.
      const { rows } = await client.query<{ rows: unknown }>(
        `SELECT coalesce(json_agg(t), '[]'::json) AS rows FROM (SELECT ${columns} FROM ${table} WHERE org_id = $1) AS t`,
        [DEMO_ORG],
      );
      await asCompany(client, orgId);
      const result = await client.query(
        `INSERT INTO ${table} (org_id, ${columns})
         SELECT $1, ${columns} FROM json_populate_recordset(NULL::${table}, $2::json)
         ON CONFLICT DO NOTHING`,
        [orgId, JSON.stringify(rows[0]!.rows)],
      );
      copied += result.rowCount ?? 0;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return copied;
}
