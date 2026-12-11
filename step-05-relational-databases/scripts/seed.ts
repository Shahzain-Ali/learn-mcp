// Copies the demo company's sales into another company, so a signed-in
// account has data to ask about. Safe to run twice.
import type { Client } from "pg";

export const DEMO_ORG = "demo";

// Parents before children, so every foreign key finds its row.
const TABLES: [table: string, columns: string][] = [
  ["staging.flat_sales", "row_no, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, category_manager, unit_price, quantity"],
  ["categories", "category_id, name, manager"],
  ["customers", "customer_id, name, email, city"],
  ["products", "product_id, category_id, name, list_price"],
  ["orders", "order_id, customer_id, order_date"],
  ["order_items", "order_id, product_id, unit_price, quantity"],
];

export async function copyDemoData(client: Pick<Client, "query">, orgId: string): Promise<number> {
  if (!orgId.trim() || orgId === DEMO_ORG) throw new Error("Give the id of your own company, not the demo company.");
  let copied = 0;
  await client.query("BEGIN");
  try {
    for (const [table, columns] of TABLES) {
      // Table and column names come from the fixed list above, never from input.
      const result = await client.query(
        `INSERT INTO ${table} (org_id, ${columns}) SELECT $1, ${columns} FROM ${table} WHERE org_id = $2 ON CONFLICT DO NOTHING`,
        [orgId, DEMO_ORG],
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
