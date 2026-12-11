https://learn-mcp-step-08.shahzain-ali.workers.dev/mcp

# Step 08: Search by meaning with pgvector

**Defence video:** _add the link here before tagging_

## What I built

The step 07 multi-tenant sales server now answers policy questions from each company's own documents, and finds products by meaning:

- **`search_sales_policy`** (read-only): embeds the question with bge-m3, finds the 3 closest rules of the signed-in company, and returns each with its document, line and similarity. Below the threshold it returns `abstained: true` and tells the model to say the policies don't cover the question.
- **`find_products`** (read-only): finds products from their descriptions ("something for deep frying" → Cooking Oil 3L, Banaspati Ghee 1kg).
- **`add_policy_document`** (admins only, destructive because it replaces): splits a document into one passage per numbered rule, embeds it through the Worker's `AI` binding and replaces the previous version in one transaction.
- **Storage:** `policy_documents` and `policy_passages` (`embedding vector(1024)`) plus `products.description` and `description_embedding`, in the same Neon tables and databases as the rest of the business data (migrations `0008_pgvector.sql`, `0009_hnsw_index.sql`).
- **Measuring:** `evals/retrieval.json` has 12 questions, six per company (five the policies answer, one they don't). `npm run eval:retrieval` measures the real model; CI runs the same set with a test embedder and fails if the numbers drop below `evals/baseline.json`.

## Choices

- **One passage per rule**, stored with the line it is on in the file, so every answer cites "(document, line)". The document's title is embedded in front of each rule, so a short rule still carries its topic.
- **One model for passages and questions:** `@cf/baai/bge-m3` on Workers AI (1,024 numbers). `embed()` fails loudly unless every vector has 1,024 numbers.
- **Threshold 0.55.** The threshold sweep with the real model:

  | Threshold | Found in top 3 | Correct abstentions |
  |---|---|---|
  | 0.20 to 0.30 | 10/10 | 0/2 |
  | 0.35 to 0.45 | 10/10 | 1/2 |
  | **0.50 to 0.65** | **10/10** | **2/2** |
  | 0.70 | 5/10 | 2/2 |

  I chose 0.55, in the middle of the safe band, so a reworded question doesn't tip it over. The test embedder (word matching only, for CI) scores 8/10 and 2/2 at its own threshold of 0.2. Its two misses are synonyms ("send back", "interest") that bge-m3 finds.
- **Two policy sets:** "standard" (Ali Traders: at most 10% off, 5% for a new customer) and "premium" (Sara Mart: at most 15%, 10% for a new customer with approval), so the same question gets a different rule per company.
- **Both live companies are on the shared tier**; the dedicated tier is covered by the tests.
- **`add_policy_document` limits:** 20 KB, 50 rules, 1,000 characters per rule.
- **No hybrid search:** search by meaning already found 10/10, so search by words added nothing here.
- **Index and cost:** `EXPLAIN` on the step-08 database shows Postgres reads a company's 16 rules through the `org_id` primary key and sorts them (0.2 to 12 ms). It doesn't use the HNSW index, even when pushed to, because 16 rows are faster to scan. HNSW starts to matter at many thousands of passages per company, and `hnsw.iterative_scan` keeps the company filter working then. Embedding 1,000 passages (about 25 tokens each) costs about $0.0003 (about 27 of the 10,000 free Neurons a day). Storage is about 4 KB per vector (measured), so roughly 8 to 10 MB per 1,000 passages with the index (estimate).

## Tenant isolation

Passages and embeddings are under **forced row-level security** like every other table: `USING` and `WITH CHECK` on `app.tenant_id`, set per transaction from the verified token, never from tool input. The search query also filters on `org_id = $1`, and the company is part of every key, so two companies can both have a `discounts` document. The connector role may SELECT, INSERT and DELETE on the policy tables but never UPDATE. `test/tenancy/search-isolation.test.ts` proves that one company's search never returns another company's passage (shared and dedicated tier), that the same question gets each company's own rule, and that replacing a document never touches another company's document with the same id. The data matrix and the query check cover both new tables.

## Run, test and deploy

```powershell
npm ci
npm run typecheck
npm test                      # 125 tests, uses TEST_DATABASE_URL in .db.vars
npm run db:migrate            # dev branch (DATABASE_URL in .db.vars)
npm run eval:retrieval        # real model; needs CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .db.vars
npm run embed -- <company id> <standard|premium> --remote   # load a company's policies in production
npm run deploy
```

Tests: 125/125 passed on a local Postgres 16 with pgvector. A full run on my Neon test branch was cut short by network drops (all failures were connection errors). The full suite runs in GitHub Actions (`.github/workflows/step-08.yml`) on every push.

## One change I made to Claude's proposal and why

For this step, Claude asked my permission to create the Neon branches (step-08 and dev-08) through the Neon connector, so the connector had write access. With that same write access, Claude also fetched the Neon owner connection string and wrote passwords into my files itself. I stopped this: I reset the `neondb_owner` password on step-08 and dev-08, put my own passwords in, and made it a rule that every kind of secret is my job, not Claude's: passwords, connection strings, API tokens and auth secrets. Claude only leaves placeholders, and I fill them in. The reason is least privilege: creating branches doesn't need an AI with write access, because I can do it myself in the Neon console, and write access is what let Claude read the password.

## Reflection

- **What I learned:** I learned how to search company policies by meaning. When I asked, "Do we charge interest when a customer pays late?", the tool found the rule "Late invoices are charged 1% a month after the due date", even though the rule never uses the word "interest". The test embedder, which only matches words, missed it, but bge-m3 found it. Workers AI turns both the question and the policy passages into embeddings, and pgvector finds the closest passages within my company's documents only. The citation (credit-terms, line 7) lets me check the answer against the original wording.
- **What was hard and how I got past it:** The tricky part was deciding when a search result was good enough to use. A question about staff lunch breaks could still weakly match a discount rule that mentions "sales staff". I worked through it with the threshold sweep over my 12 test questions: the off-topic questions only stopped matching from 0.50, and real answers started being dropped at 0.70. So I chose 0.55, in the middle, where all 10 real questions were found and both off-topic questions abstained. That's why the tool needs a similarity threshold and a clear "the policies don't cover this" answer.
- **What I will learn next on my own:** I want to learn how an MCP tool links to its React widget (a `ui://` resource) and how Claude and ChatGPT show it when the tool runs. I'd like to show a policy answer next to its source passage, so someone can check it directly in the chat.
