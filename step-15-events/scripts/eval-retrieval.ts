// npm run eval:retrieval                       (the real model, bge-m3: needs WORKERS_AI_API_TOKEN)
// npm run eval:retrieval -- --embedder test    (the test embedder, no network)
// add --update-baseline to record today's numbers in evals/baseline.json
//
// Measures retrieval with the fixed question set in evals/retrieval.json (book
// lesson 19.16), on your DEV branch (DATABASE_URL in .db.vars):
//   1. loads each question-set company's policies (policies/<set>/) into two
//      evaluation companies, "eval-standard" and "eval-premium", embedded with
//      the chosen embedder;
//   2. asks every question the way search_sales_policy does: as stockroom_app,
//      in a transaction with the company set, under row-level security;
//   3. reports found-in-the-top-three and abstentions, plus a threshold sweep
//      so you can choose THRESHOLDS["bge-m3"] in src/embedding.ts;
//   4. fails (exit 1) if either number is below evals/baseline.json.
import { readFileSync, writeFileSync } from "node:fs";
import { Client } from "pg";
import { toSqlVector, type Embedder } from "../src/embedding.ts";
import { searchPolicy } from "../src/policy-queries.ts";
import { regressions, score, summary, type Answer, type Question, type QuestionSet } from "../evals/score.ts";
import { appConnectionString, databaseOf, onDatabase, setting } from "./lib.ts";
import { loadPolicies, policyFiles } from "./policy-loader.ts";
import { embedderFromArgs } from "./workers-ai.ts";

const args = process.argv.slice(2);
const ownerUrl = setting("DATABASE_URL");
const password = setting("APP_DB_PASSWORD");
if (!ownerUrl || !password) throw new Error("Set DATABASE_URL (your dev branch) and APP_DB_PASSWORD in .db.vars first, and run npm run db:migrate.");
const shared = onDatabase(ownerUrl, "shared");
const set = JSON.parse(readFileSync("evals/retrieval.json", "utf8")) as QuestionSet;
const embedder: Embedder = embedderFromArgs(args);
const evalCompany = (company: string) => `eval-${company}`;

console.log(`Retrieval eval with ${embedder.name} on ${databaseOf(shared)} (threshold ${embedder.threshold})\n`);

// 1. Load the policies, as the owner.
const owner = new Client({ connectionString: shared });
owner.on("error", (error) => console.error("Database connection error:", error.message));
await owner.connect();
try {
  for (const c of set.companies) await loadPolicies(owner, evalCompany(c.company), policyFiles(c.policies), embedder, "npm run eval:retrieval");
} finally {
  await owner.end();
}

// 2. Ask every question as the connector role, company set, like the tool. Threshold -1
// returns the raw top three, so the sweep below can try other thresholds.
const app = new Client({ connectionString: appConnectionString(shared, password) });
app.on("error", (error) => console.error("Database connection error:", error.message));
await app.connect();
const raw: { company: string; question: Question; answer: Answer }[] = [];
try {
  for (const c of set.companies) {
    const vectors = await embedder.embed(c.questions.map((q) => q.question));
    for (const [i, question] of c.questions.entries()) {
      await app.query("BEGIN");
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [evalCompany(c.company)]);
      const answer = await searchPolicy(app, evalCompany(c.company), toSqlVector(vectors[i]!), -1);
      await app.query("COMMIT");
      raw.push({ company: c.company, question, answer });
    }
  }
} finally {
  await app.end();
}

const at = (threshold: number) =>
  raw.map((r) => ({ ...r, answer: { ...r.answer, passages: r.answer.passages.filter((p) => p.similarity >= threshold) } }));

// 3. Report.
for (const r of raw) {
  const top = r.answer.passages.map((p) => `${p.documentId}:${p.line} ${p.similarity.toFixed(3)}`).join(" | ");
  const want = r.question.expect === "abstain" ? "abstain" : `${r.question.expect.document}:${r.question.expect.line}`;
  console.log(`[${r.company}] ${r.question.question}\n    want ${want}; top 3: ${top}`);
}
const result = score(at(embedder.threshold));
console.log(`\nAt threshold ${embedder.threshold}: ${summary(result)}`);
for (const miss of result.misses) console.log(`  MISS ${miss}`);

console.log("\nThreshold sweep (pick one in the MIDDLE of the band that keeps found-in-top-3 and abstains on every off-topic question, so a reworded question does not tip it over):");
for (let t = 0.2; t <= 0.8001; t += 0.05) console.log(`  ${t.toFixed(2)}  ${summary(score(at(t)))}`);

// 4. Compare with the baseline.
const baselineFile = "evals/baseline.json";
const baselines = JSON.parse(readFileSync(baselineFile, "utf8")) as Record<string, { foundTop3: number; abstained: number; threshold: number }>;
if (args.includes("--update-baseline")) {
  baselines[embedder.name] = { foundTop3: result.foundTop3, abstained: result.abstained, threshold: embedder.threshold };
  writeFileSync(baselineFile, `${JSON.stringify(baselines, null, 2)}\n`);
  console.log(`\nRecorded the ${embedder.name} baseline in ${baselineFile}.`);
} else if (baselines[embedder.name]) {
  const dropped = regressions(result, baselines[embedder.name]!);
  if (dropped.length) {
    console.error(`\nFAILED: ${dropped.join("; ")} (baseline in ${baselineFile}).`);
    process.exit(1);
  }
  console.log("\nNo regression against the baseline.");
}
