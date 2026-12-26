import { approvalFields, confirmAction } from "./confirmation";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { workerEmbedder } from "./embed";
import { LIMITS, passageText, splitPolicy, toSqlVector, type Embedder } from "./embedding";
import {
  DELETE_DOCUMENT_SQL,
  DELETE_PASSAGES_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_DOCUMENT_SQL,
  INSERT_PASSAGES_SQL,
  LIST_DOCUMENTS_SQL,
  ITERATIVE_SCAN_SQL,
  searchPolicy,
} from "./policy-queries";
import { currentTenant, type TenantContext } from "./tenant-context";
import { writeLimit } from "./rate-limit";
import { errorResult, runTool, ToolError } from "./tool-result";

// ---------------------------------------------------------------------------
// SEARCH BY MEANING (step 8, book lessons 19.13 to 19.15).
//
//   search_sales_policy  the company's policy rules closest to a question,
//                        each with document, line and similarity, or an
//                        abstention when nothing is close enough
//   find_products        the company's products closest to a description
//   add_policy_document  (admins) adds or replaces one policy document
//
// Same rules as every other tool: no company or user id in any input; the
// company comes from currentTenant() (the verified token); every query runs in
// forTenant (via runTool) under row-level security, and still filters on
// org_id = $1. The question is embedded BEFORE the transaction opens, so no
// database connection waits on Workers AI.
// ---------------------------------------------------------------------------

const ABSTAIN_MESSAGE =
  "No policy passage is close enough to this question. Tell the user plainly that the company's policies don't cover it, and suggest they ask a manager. Do not answer from general knowledge or guess a rule.";

const Similarity = z.number().describe("1 - cosine distance: 1 is the same meaning, around 0 is unrelated.");
const Passage = z.object({
  documentId: z.string().describe("Cite this, e.g. \"discounts\"."),
  title: z.string(),
  line: z.number().int().describe("The line of the rule in the document. Cite it with the document."),
  text: z.string().describe("The rule, word for word."),
  similarity: Similarity,
});
const SearchOutput = z.object({
  abstained: z.boolean().describe("true when no passage reached the threshold: say the policies don't cover it."),
  threshold: z.number(),
  passages: z.array(Passage).describe("Closest first. Empty when abstained."),
  message: z.string(),
});

const Product = z.object({
  productId: z.number().int(),
  name: z.string(),
  category: z.string(),
  listPricePkr: z.number(),
  description: z.string(),
  similarity: Similarity,
});
const FindProductsOutput = z.object({ abstained: z.boolean(), threshold: z.number(), products: z.array(Product), message: z.string() });

type ProductRow = { product_id: number; name: string; category: string; list_price: number; description: string; similarity: number };

/** Embeds one text. A failure becomes a recoverable message, never the model's own guess. */
async function embedOne(embedder: Embedder, text: string): Promise<string> {
  const [vector] = await embedder.embed([text]);
  return toSqlVector(vector!);
}

const embedFailed = (tenant: TenantContext, tool: string, error: unknown) => {
  // Log the company and request, never the question (it may hold customer details).
  console.error("Embedding failed", { orgId: tenant.orgId, requestId: tenant.requestId, tool, error: (error as Error).message });
  return errorResult("The search service (Workers AI) could not be reached. Try again in a moment.");
};

export function registerPolicyTools(server: McpServer): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies",
      description:
        "Searches the signed-in company's own sales policies (discounts, returns, credit terms and any document an admin added) BY MEANING, so the question can use the user's own words. Returns up to 3 rules, closest first, each with its document, line and similarity. Answer ONLY from the returned rules and cite each one you use as (document, line), e.g. \"discounts, line 4\". If abstained is true, the policies don't cover the question: say so plainly and suggest asking a manager; never guess a rule. Use it for any question about what is allowed, required or the company's rule for something.",
      inputSchema: z.object({
        question: z.string().trim().min(3).max(500).describe("The user's policy question, in their own words, e.g. \"can I give a new customer 15% off?\""),
      }).strict(),
      outputSchema: SearchOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      const tenant = currentTenant();
      const embedder = workerEmbedder();
      let vector: string;
      try {
        vector = await embedOne(embedder, question);
      } catch (error) {
        return embedFailed(tenant, "search_sales_policy", error);
      }
      return runTool("search_sales_policy", tenant, async (db) => {
        const { passages, closest } = await searchPolicy(db, tenant.orgId, vector, embedder.threshold);
        if (passages.length === 0) {
          const docs = (await db.query<{ document_id: string }>(LIST_DOCUMENTS_SQL, [tenant.orgId])).rows.map((d) => d.document_id);
          const note = docs.length ? `The company's policy documents are: ${docs.join(", ")}.` : "This company has no policy documents yet; an admin can add them with add_policy_document.";
          return {
            text: `Abstained (closest similarity ${closest === null ? "none" : closest.toFixed(3)}, threshold ${embedder.threshold}). ${ABSTAIN_MESSAGE} ${note}`,
            data: { abstained: true, threshold: embedder.threshold, passages: [], message: `${ABSTAIN_MESSAGE} ${note}` },
          };
        }
        const message = "Answer only from these rules, and cite each one you use as (document, line).";
        const text =
          `${passages.length} matching rule(s):\n` +
          passages.map((p) => `- [${p.documentId}, line ${p.line}] ${p.text} (similarity ${p.similarity})`).join("\n") +
          `\n${message}`;
        return { text, data: { abstained: false, threshold: embedder.threshold, passages, message } };
      });
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Finds products in the signed-in company's catalogue whose descriptions are closest IN MEANING to what the user describes, e.g. \"something for frying\" or \"a cold drink for summer\". Returns up to 5 products with id, name, category, list price (PKR), description and similarity. Mention the product names and ids you use. If abstained is true, nothing in the catalogue fits: say so rather than suggesting an unrelated product. For exact names or ids, use the sales tools instead.",
      inputSchema: z.object({
        description: z.string().trim().min(3).max(300).describe("What the user is looking for, in their own words."),
        limit: z.number().int().min(1).max(5).default(3).describe("How many products to return, 1 to 5. Default 3."),
      }).strict(),
      outputSchema: FindProductsOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ description, limit }) => {
      const tenant = currentTenant();
      const embedder = workerEmbedder();
      let vector: string;
      try {
        vector = await embedOne(embedder, description);
      } catch (error) {
        return embedFailed(tenant, "find_products", error);
      }
      return runTool("find_products", tenant, async (db) => {
        await db.query(ITERATIVE_SCAN_SQL);
        const { rows } = await db.query<ProductRow>(FIND_PRODUCTS_SQL, [tenant.orgId, vector, limit]);
        const products = rows
          .filter((r) => r.similarity >= embedder.threshold)
          .map((r) => ({
            productId: r.product_id,
            name: r.name,
            category: r.category,
            listPricePkr: r.list_price,
            description: r.description,
            similarity: Math.round(r.similarity * 1000) / 1000,
          }));
        if (products.length === 0) {
          const message = "No product in the catalogue is close enough. Tell the user the catalogue has nothing that fits; don't suggest an unrelated product.";
          return { text: `Abstained (threshold ${embedder.threshold}). ${message}`, data: { abstained: true, threshold: embedder.threshold, products: [], message } };
        }
        const message = "Mention the product names and ids you use.";
        const text =
          `${products.length} product(s):\n` +
          products.map((p) => `- #${p.productId} ${p.name} (${p.category}, PKR ${p.listPricePkr}): ${p.description} (similarity ${p.similarity})`).join("\n");
        return { text, data: { abstained: false, threshold: embedder.threshold, products, message } };
      });
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        `Company admins only. Adds a policy document to the signed-in company, or REPLACES the company's previous version of the document with the same documentId (its old rules are deleted). The text is Markdown: a "# Title" line, then one numbered rule per line ("1. Discounts above 10% need manager approval."). Each rule becomes one searchable passage, cited by its line. Limits: ${LIMITS.maxBytes / 1000} KB, ${LIMITS.maxRules} rules, ${LIMITS.maxRuleChars} characters per rule. Before replacing an existing document, confirm with the user.`,
      inputSchema: z.object({
        documentId: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lowercase letters, digits and dashes, e.g. \"returns\" or \"credit-terms\".")
          .describe("A short id for the document, e.g. \"returns\". Using an existing id replaces that document."),
        text: z.string().min(1).max(LIMITS.maxBytes * 2).describe("The whole document: a \"# Title\" line and numbered rules."),
      }).strict().safeExtend(approvalFields),
      outputSchema: z.object({ documentId: z.string(), title: z.string(), version: z.number().int(), rules: z.number().int(), replaced: z.boolean() }),
      // Replaces the previous version: destructive. The same text twice gives the same rules: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const { documentId, text } = input;
      const tenant = currentTenant();
      const pending = await confirmAction("add_policy_document", input, ctx, confirmation);
      if (pending) return pending;
      const limited = await writeLimit(tenant, "add_policy_document"); // step 11: the per-user write limit, before anything else
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return errorResult(`403 Forbidden: add_policy_document is for company admins only, and your role is "${tenant.role}". Tell the user to ask an admin of their company.`);
      }
      let doc;
      try {
        doc = splitPolicy(text);
      } catch (error) {
        return errorResult(`The document was not added: ${(error as Error).message}`);
      }
      // Embed every rule before the transaction opens.
      const embedder = workerEmbedder();
      let vectors: number[][];
      try {
        vectors = await embedder.embed(doc.passages.map((p) => passageText(doc.title, p.content)));
      } catch (error) {
        return embedFailed(tenant, "add_policy_document", error);
      }
      return runTool("add_policy_document", tenant, async (db) => {
        // One transaction (forTenant): old version out, new version in, or nothing at all.
        await db.query(DELETE_PASSAGES_SQL, [tenant.orgId, documentId]);
        const old = await db.query<{ version: number }>(DELETE_DOCUMENT_SQL, [tenant.orgId, documentId]);
        const version = (old.rows[0]?.version ?? 0) + 1;
        await db.query(INSERT_DOCUMENT_SQL, [tenant.orgId, documentId, doc.title, version, tenant.userId]);
        const inserted = await db.query(INSERT_PASSAGES_SQL, [
          tenant.orgId,
          documentId,
          doc.passages.map((p) => p.line),
          doc.passages.map((p) => p.content),
          vectors.map(toSqlVector),
        ]);
        if (inserted.rowCount !== doc.passages.length) throw new ToolError("The document could not be saved. Nothing was changed. Try again.");
        const replaced = old.rows.length > 0;
        return {
          text: `${replaced ? "Replaced" : "Added"} "${doc.title}" (${documentId}), version ${version}, with ${doc.passages.length} rule(s). search_sales_policy can find them now.`,
          data: { documentId, title: doc.title, version, rules: doc.passages.length, replaced },
        };
      });
    },
  );
}
