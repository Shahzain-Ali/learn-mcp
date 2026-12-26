// ---------------------------------------------------------------------------
// Loads policy documents and product embeddings for ONE company. Shared by
// npm run embed, npm run eval:retrieval and the tests. Plain Node: no Worker
// imports, so it takes the embedder as an argument.
//
// It runs as the OWNER (which on Neon bypasses row-level security), but it
// still sets the company for the transaction, as the Worker does, so it works
// under the policies too and can only write that company's rows.
// ---------------------------------------------------------------------------
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "pg";
import { passageText, splitPolicy, toSqlVector, type Embedder } from "../src/embedding.ts";
import { DELETE_DOCUMENT_SQL, DELETE_PASSAGES_SQL, INSERT_DOCUMENT_SQL, INSERT_PASSAGES_SQL } from "../src/policy-queries.ts";

type Owner = Pick<Client, "query">;
export type PolicyFile = { documentId: string; text: string };

const asCompany = (db: Owner, orgId: string) => db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

/** Replaces each document for the company, one transaction for all of them. Returns how many rules were loaded. */
export async function loadPolicies(db: Owner, orgId: string, files: PolicyFile[], embedder: Embedder, updatedBy = "npm run embed"): Promise<number> {
  // Split and embed everything first, so the transaction is short.
  const docs = [];
  for (const file of files) {
    const doc = splitPolicy(file.text);
    const vectors = await embedder.embed(doc.passages.map((p) => passageText(doc.title, p.content)));
    docs.push({ ...file, ...doc, vectors });
  }
  let rules = 0;
  await db.query("BEGIN");
  try {
    await asCompany(db, orgId);
    for (const d of docs) {
      await db.query(DELETE_PASSAGES_SQL, [orgId, d.documentId]);
      const old = await db.query<{ version: number }>(DELETE_DOCUMENT_SQL, [orgId, d.documentId]);
      await db.query(INSERT_DOCUMENT_SQL, [orgId, d.documentId, d.title, (old.rows[0]?.version ?? 0) + 1, updatedBy]);
      const inserted = await db.query(INSERT_PASSAGES_SQL, [
        orgId,
        d.documentId,
        d.passages.map((p) => p.line),
        d.passages.map((p) => p.content),
        d.vectors.map(toSqlVector),
      ]);
      rules += inserted.rowCount ?? 0;
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  return rules;
}

/** Embeds the description of every product of the company that has one. Returns how many. */
export async function embedProducts(db: Owner, orgId: string, embedder: Embedder): Promise<number> {
  await db.query("BEGIN");
  try {
    await asCompany(db, orgId);
    const { rows } = await db.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
      [orgId],
    );
    const vectors = rows.length ? await embedder.embed(rows.map((r) => r.description)) : [];
    for (const [i, r] of rows.entries()) {
      await db.query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2", [orgId, r.product_id, toSqlVector(vectors[i]!)]);
    }
    await db.query("COMMIT");
    return rows.length;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

/** The documents of one policy set: policies/<set>/<document id>.md */
export function policyFiles(set: string): PolicyFile[] {
  if (!/^[a-z0-9-]+$/.test(set)) throw new Error("A policy set is a folder name under policies/, e.g. standard.");
  const dir = join("policies", set);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => ({ documentId: f.replace(/\.md$/, ""), text: readFileSync(join(dir, f), "utf8") }));
}

