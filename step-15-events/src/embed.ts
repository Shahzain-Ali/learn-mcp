import { env } from "cloudflare:workers";
import { checkVectors, EMBEDDING_MODEL, testEmbedder, THRESHOLDS, type Embedder } from "./embedding";

// ---------------------------------------------------------------------------
// The Worker's embedder: bge-m3 through the AI binding, or the deterministic
// test embedder when EMBEDDER=test (only vitest.config.ts sets it, so tests
// and CI need no network and no Cloudflare login).
// ---------------------------------------------------------------------------

const bgeM3: Embedder = {
  name: "bge-m3",
  threshold: THRESHOLDS["bge-m3"],
  async embed(texts) {
    // The binding answers { shape: [n, 1024], data: number[][] } for a list of texts.
    const out = (await env.AI.run(EMBEDDING_MODEL, { text: texts })) as { data?: unknown };
    return checkVectors(out.data, texts.length);
  },
};

export function workerEmbedder(): Embedder {
  return env.EMBEDDER === "test" ? testEmbedder : bgeM3;
}
