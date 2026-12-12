// ---------------------------------------------------------------------------
// Scoring the retrieval question set (book lesson 19.16). Shared by
// npm run eval:retrieval (the real model) and test/retrieval.test.ts (the
// test embedder, in CI). No Worker or Node imports.
// ---------------------------------------------------------------------------

export type Expect = { document: string; line: number } | "abstain";
export type Question = { question: string; expect: Expect };
export type CompanySet = { company: string; policies: string; questions: Question[] };
export type QuestionSet = { companies: CompanySet[] };

/** What one search returned: the passages at or above the threshold (empty = abstained), and the closest similarity. */
export type Answer = { passages: { documentId: string; line: number; similarity: number }[]; closest: number | null };

export type Score = {
  /** Questions the policies answer whose expected passage came back in the top three. */
  foundTop3: number;
  answerable: number;
  /** Off-topic questions where the search abstained, as it should. */
  abstained: number;
  offTopic: number;
  /** Answerable questions where the search wrongly abstained (a sign the threshold is too high). */
  wrongAbstentions: number;
  misses: string[];
};

export function score(results: { company: string; question: Question; answer: Answer }[]): Score {
  const s: Score = { foundTop3: 0, answerable: 0, abstained: 0, offTopic: 0, wrongAbstentions: 0, misses: [] };
  for (const { company, question, answer } of results) {
    const { expect } = question;
    if (expect === "abstain") {
      s.offTopic++;
      if (answer.passages.length === 0) s.abstained++;
      else s.misses.push(`[${company}] "${question.question}" should abstain, but returned ${answer.passages.map((p) => `${p.documentId}:${p.line}`).join(", ")}`);
      continue;
    }
    s.answerable++;
    if (answer.passages.length === 0) s.wrongAbstentions++;
    if (answer.passages.some((p) => p.documentId === expect.document && p.line === expect.line)) s.foundTop3++;
    else s.misses.push(`[${company}] "${question.question}" expected ${expect.document}:${expect.line}, got ${answer.passages.map((p) => `${p.documentId}:${p.line}`).join(", ") || "nothing (abstained)"}`);
  }
  return s;
}

export const summary = (s: Score) =>
  `found in top 3: ${s.foundTop3}/${s.answerable}, correct abstentions: ${s.abstained}/${s.offTopic}, wrong abstentions: ${s.wrongAbstentions}`;

/** CI's rule: neither number may drop below the recorded baseline. Returns what dropped. */
export function regressions(s: Score, baseline: { foundTop3: number; abstained: number }): string[] {
  const dropped: string[] = [];
  if (s.foundTop3 < baseline.foundTop3) dropped.push(`found-in-top-3 dropped from ${baseline.foundTop3} to ${s.foundTop3}`);
  if (s.abstained < baseline.abstained) dropped.push(`correct abstentions dropped from ${baseline.abstained} to ${s.abstained}`);
  return dropped;
}
