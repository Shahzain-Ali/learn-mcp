import type { Statement } from "./statement";
import type { Db } from "./tenant";

// ---------------------------------------------------------------------------
// SQL for search by meaning (step 8). Same rules as queries.ts: every
// statement written out in full, values as parameters, $1 is ALWAYS the
// caller's company and every join repeats org_id. The question's embedding
// travels as $2, in pgvector's text form "[0.1, ...]".
//
// <=> is pgvector's COSINE DISTANCE: 0 = same direction (same meaning),
// 2 = opposite. Similarity = 1 - distance, so 1 is a perfect match.
// The Node scripts (eval) import this file too, so it has no Worker imports.
// ---------------------------------------------------------------------------

/** The three nearest passages of the company, closest first. $3 = how many. */
export const SEARCH_POLICY_SQL = `
SELECT p.document_id, d.title, p.line, p.content,
       (1 - (p.embedding <=> $2::vector))::float8 AS similarity
  FROM policy_passages p
  JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
 WHERE p.org_id = $1
 ORDER BY p.embedding <=> $2::vector
 LIMIT $3`;

/** The nearest products by their description. $3 = how many. */
export const FIND_PRODUCTS_SQL = `
SELECT p.product_id, p.name, c.name AS category, p.list_price, p.description,
       (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
 WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
 ORDER BY p.description_embedding <=> $2::vector
 LIMIT $3`;

/** The company's documents, for the "what can I search?" part of the answer. */
export const LIST_DOCUMENTS_SQL = `
SELECT document_id, title, version, (SELECT count(*)::int FROM policy_passages p
                                      WHERE p.org_id = d.org_id AND p.document_id = d.document_id) AS rules
  FROM policy_documents d
 WHERE d.org_id = $1
 ORDER BY document_id`;

// Replacing a document (add_policy_document), in ONE transaction: delete the
// old passages and the document (which hands back its version), then insert
// the new ones. No UPDATE grant exists, so a row can't be moved to another company.
export const DELETE_PASSAGES_SQL = `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`;
export const DELETE_DOCUMENT_SQL = `DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2 RETURNING version`;
/** $4 = the new version. The NOT EXISTS makes a second insert of the same document a no-op, not a crash. */
export const INSERT_DOCUMENT_SQL = `
INSERT INTO policy_documents (org_id, document_id, title, version, updated_by)
SELECT $1, $2, $3, $4, $5
 WHERE NOT EXISTS (SELECT 1 FROM policy_documents WHERE org_id = $1 AND document_id = $2)`;
/**
 * All passages in one statement: $3 lines, $4 contents, $5 embeddings, as
 * parallel arrays. The join to the company's own document means a passage can
 * only be added under a document this company has.
 */
export const INSERT_PASSAGES_SQL = `
INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
SELECT d.org_id, d.document_id, x.line, x.content, x.embedding::vector
  FROM unnest($3::int[], $4::text[], $5::text[]) AS x(line, content, embedding)
  JOIN policy_documents d ON d.org_id = $1 AND d.document_id = $2`;

/** A unit vector for the query check's samples: any 1,024 numbers will do. */
const SAMPLE_VECTOR = JSON.stringify(Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)));

/** Registered for the query check (test/query-check.ts). */
export const POLICY_STATEMENTS: Statement[] = [
  { name: "search_sales_policy", sql: SEARCH_POLICY_SQL, sample: (org) => [org, SAMPLE_VECTOR, 3] },
  { name: "find_products", sql: FIND_PRODUCTS_SQL, sample: (org) => [org, SAMPLE_VECTOR, 5] },
  { name: "list_policy_documents", sql: LIST_DOCUMENTS_SQL, sample: (org) => [org] },
  { name: "delete_passages", sql: DELETE_PASSAGES_SQL, sample: (org) => [org, "x"], writes: true },
  { name: "delete_document", sql: DELETE_DOCUMENT_SQL, sample: (org) => [org, "x"], writes: true },
  { name: "insert_document", sql: INSERT_DOCUMENT_SQL, sample: (org) => [org, "x", "X", 1, "u"], writes: true },
  { name: "insert_passages", sql: INSERT_PASSAGES_SQL, sample: (org) => [org, "x", [], [], []], writes: true },
];

// ---------------------------------------------------------------------------
// The search itself, shared by search_sales_policy (inside forTenant) and the
// eval script (a connection as stockroom_app with the company set the same way).
// ---------------------------------------------------------------------------

export const TOP_K = 3;

/**
 * pgvector's iterative index scan (0.8+): with an HNSW index, keep scanning until
 * enough rows pass the org_id filter, so a small company in a big shared table
 * still gets its 3 nearest passages. LOCAL to this transaction, like the company.
 */
export const ITERATIVE_SCAN_SQL = "SELECT set_config('hnsw.iterative_scan', 'strict_order', true)";

type PassageRow = { document_id: string; title: string; line: number; content: string; similarity: number };
export type FoundPassage = { documentId: string; title: string; line: number; text: string; similarity: number };

/** The company's nearest passages at or above the threshold, and the closest similarity seen (for tuning). */
export async function searchPolicy(db: Db, orgId: string, vector: string, threshold: number): Promise<{ passages: FoundPassage[]; closest: number | null }> {
  await db.query(ITERATIVE_SCAN_SQL);
  const { rows } = await db.query<PassageRow>(SEARCH_POLICY_SQL, [orgId, vector, TOP_K]);
  const passages = rows
    .filter((r) => r.similarity >= threshold)
    .map((r) => ({ documentId: r.document_id, title: r.title, line: r.line, text: r.content, similarity: Math.round(r.similarity * 1000) / 1000 }));
  return { passages, closest: rows[0]?.similarity ?? null };
}
