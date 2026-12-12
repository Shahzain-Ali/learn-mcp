import { describe, expect, it } from "vitest";
import baselines from "../evals/baseline.json";
import questionSet from "../evals/retrieval.json";
import { regressions, score, summary, type Expect, type QuestionSet } from "../evals/score";
import { asOwner, callTool, userWithSales } from "./helpers";
import { POLICY_SETS, withPolicies } from "./policies";

// ---------------------------------------------------------------------------
// THE RETRIEVAL QUESTION SET IN CI (book lesson 19.16). Asks every question in
// evals/retrieval.json through the real search_sales_policy tool, with the
// test embedder, and fails if found-in-the-top-three or correct abstentions
// drop below evals/baseline.json. A change that makes retrieval worse (a new
// threshold, a different splitter, a broken query) fails the build here,
// before a user sees a wrong citation. The real model is measured with
// npm run eval:retrieval.
// ---------------------------------------------------------------------------

const set = questionSet as QuestionSet;

describe("retrieval question set (test embedder)", () => {
  it("has twelve questions, six per company: five answered and one off-topic", () => {
    expect(set.companies).toHaveLength(2);
    for (const c of set.companies) {
      expect(c.questions).toHaveLength(6);
      expect(c.questions.filter((q) => q.expect === "abstain")).toHaveLength(1);
      expect(Object.keys(POLICY_SETS)).toContain(c.policies);
    }
  });

  it("does not drop below the baseline", async () => {
    const results = [];
    for (const c of set.companies) {
      const user = await userWithSales(`eval-${c.company}`);
      await asOwner((db) => withPolicies(db, user.orgId, c.policies as keyof typeof POLICY_SETS));
      for (const question of c.questions) {
        const out = (await callTool("search_sales_policy", { question: question.question }, user.token)).structuredContent;
        results.push({ company: c.company, question: { ...question, expect: question.expect as Expect }, answer: { passages: out.passages, closest: null } });
      }
    }
    const result = score(results);
    console.log(`Retrieval (test embedder): ${summary(result)}\n${result.misses.map((m) => `  MISS ${m}`).join("\n")}`);
    expect(regressions(result, baselines.test)).toEqual([]);
  });
});
