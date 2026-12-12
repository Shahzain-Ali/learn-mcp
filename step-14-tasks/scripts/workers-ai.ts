// ---------------------------------------------------------------------------
// bge-m3 from YOUR machine (npm run embed, npm run eval:retrieval), through the
// Workers AI REST API. The Worker itself uses the AI binding instead and needs
// no token.
//
// The token is WORKERS_AI_API_TOKEN, not CLOUDFLARE_API_TOKEN: Wrangler reads a
// CLOUDFLARE_API_TOKEN it finds and would use it for deploys too. Make it in
// the dashboard (Workers AI > Use REST API > Create a Workers AI API Token),
// which grants only Workers AI Read and Edit. It lives in .db.vars
// (git-ignored) or this terminal, never in git.
// ---------------------------------------------------------------------------
import { checkVectors, EMBEDDING_MODEL, testEmbedder, THRESHOLDS, type Embedder, type EmbedderName } from "../src/embedding.ts";
import { setting } from "./lib.ts";

// Small batches keep each request well inside the model's limits.
const BATCH = 20;

export function realEmbedder(): Embedder {
  const account = setting("CLOUDFLARE_ACCOUNT_ID");
  const token = setting("WORKERS_AI_API_TOKEN");
  if (!account || !token) throw new Error("Set CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .db.vars (see .db.vars.example).");
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`;
  return {
    name: "bge-m3",
    threshold: THRESHOLDS["bge-m3"],
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => ({}))) as { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] };
        if (!response.ok || !body.success) {
          // Never print the token; the API's own error message is safe to show.
          throw new Error(`Workers AI answered ${response.status}: ${body.errors?.map((e) => e.message).join("; ") || "no details"}`);
        }
        out.push(...checkVectors(body.result?.data, batch.length));
      }
      return out;
    },
  };
}

/** --embedder test|bge-m3 from the command line; bge-m3 (the real model) by default. */
export function embedderFromArgs(args: string[]): Embedder {
  const i = args.indexOf("--embedder");
  const name = (i >= 0 ? args[i + 1] : "bge-m3") as EmbedderName;
  if (name === "test") return testEmbedder;
  if (name === "bge-m3") return realEmbedder();
  throw new Error('--embedder must be "bge-m3" or "test".');
}
