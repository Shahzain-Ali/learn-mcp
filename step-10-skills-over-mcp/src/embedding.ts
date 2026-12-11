// ---------------------------------------------------------------------------
// SEARCH BY MEANING, the parts with no Worker imports (book lessons 19.13 to
// 19.15), so the Worker, the npm scripts (plain Node) and the tests share them:
//   - the model and its 1,024 dimensions, and the check every vector must pass
//   - the deterministic TEST embedder (no network) for unit tests and CI
//   - the splitter that turns a policy document into one passage per rule
//   - the threshold below which a search abstains
// ---------------------------------------------------------------------------

/** The embeddings model (Workers AI). Passages AND questions must use the same one. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
/** bge-m3 makes 1,024 numbers per text; the columns are vector(1024) to match. */
export const DIMENSIONS = 1024;

export type EmbedderName = "bge-m3" | "test";

/**
 * The lowest similarity (1 - cosine distance) a passage needs to be returned.
 * Below it, the search abstains instead of offering the closest wrong rule.
 * Each embedder spreads its similarities differently, so each has its own:
 *   bge-m3: 0.55, chosen from the `npm run eval:retrieval` sweep (10/10 found and
 *           2/2 abstained from 0.50 to 0.65); the middle of that band, see NOTES.md.
 *   test:   tuned on the same question set with the test embedder, for CI.
 */
export const THRESHOLDS: Record<EmbedderName, number> = { "bge-m3": 0.55, test: 0.2 };

/** An embedder: many texts in, one checked 1,024-number vector out per text. */
export type Embedder = { name: EmbedderName; threshold: number; embed: (texts: string[]) => Promise<number[][]> };

/**
 * Fails LOUDLY unless there is exactly one vector per text and every vector has
 * 1,024 finite numbers. A wrong-sized vector would otherwise fail deep inside
 * Postgres, or worse, a different model would quietly give meaningless matches.
 */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Embedding failed: expected ${expected} vector(s), got ${Array.isArray(vectors) ? vectors.length : typeof vectors}.`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding failed: vector ${i} has ${Array.isArray(v) ? v.length : 0} numbers, not ${DIMENSIONS}.`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form of a vector: "[0.1,0.2,...]". Sent as a query parameter, never pasted into SQL. */
export const toSqlVector = (v: number[]): string => JSON.stringify(v);

// ---------------------------------------------------------------------------
// THE TEST EMBEDDER. Not a real model: it hashes each word's stem and its
// three-letter pieces into 1,024 slots, so texts that share words (or word
// pieces: "discount" and "discounts") point the same way. It knows no
// synonyms, so it is worse than bge-m3, but it is the SAME every run, needs no
// network or Cloudflare login, and is good enough to catch a change that
// breaks retrieval. The real model is measured with `npm run eval:retrieval`.
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its may me my no not of on or our than that the their them then there this to up was we what when which who will with you your".split(" "),
);

/** FNV-1a: a small, fast, deterministic string hash. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A crude stem: "returns" -> "return", "discounted" -> "discount". Enough for a test embedder. */
const stem = (word: string) => word.replace(/(ing|ed|es|s)$/, "") || word;

export function testEmbed(text: string): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  const add = (feature: string, weight: number) => {
    const h = hash(feature);
    v[h % DIMENSIONS]! += (h & 0x80000000 ? -1 : 1) * weight; // a signed slot, so unrelated features cancel out
  };
  const words = (text.toLowerCase().match(/[a-z0-9%]+/g) ?? []).filter((w) => !STOP_WORDS.has(w));
  for (const word of words) {
    const s = stem(word);
    add(`w:${s}`, 1);
    for (let i = 0; i + 3 <= s.length; i++) add(`t:${s.slice(i, i + 3)}`, 0.3);
  }
  const length = Math.hypot(...v) || 1;
  return v.map((n) => n / length); // unit length, so cosine similarity is just the dot product
}

export const testEmbedder: Embedder = {
  name: "test",
  threshold: THRESHOLDS.test,
  embed: async (texts) => checkVectors(texts.map(testEmbed), texts.length),
};

// ---------------------------------------------------------------------------
// ONE PASSAGE PER RULE. A policy document is Markdown: a "# Title" line and
// numbered rules ("1. Discounts above 10% need ..."). Each rule becomes one
// passage, stored with its document and the LINE it is on in the file, so an
// answer can cite exactly where it came from. Anything else (blank lines,
// notes) is not a rule and is skipped.
// ---------------------------------------------------------------------------

export const LIMITS = { maxBytes: 20_000, maxRules: 50, maxRuleChars: 1_000 } as const;

export type Passage = { line: number; content: string };
export type SplitDocument = { title: string; passages: Passage[] };

/** Splits a document into its title and one passage per numbered rule. Throws a message the model can show the user. */
export function splitPolicy(text: string): SplitDocument {
  if (new TextEncoder().encode(text).length > LIMITS.maxBytes) {
    throw new Error(`The document is larger than ${LIMITS.maxBytes / 1000} KB. Split it into smaller documents.`);
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const title = lines.find((l) => /^#\s+\S/.test(l))?.replace(/^#\s+/, "").trim();
  if (!title) throw new Error('The document needs a title line starting with "# ".');
  const passages: Passage[] = [];
  lines.forEach((l, i) => {
    const rule = /^\s*\d+[.)]\s+(.+?)\s*$/.exec(l);
    if (rule) passages.push({ line: i + 1, content: rule[1]! });
  });
  if (passages.length === 0) throw new Error('The document has no numbered rules (lines like "1. Discounts above 10% need approval.").');
  if (passages.length > LIMITS.maxRules) throw new Error(`The document has ${passages.length} rules; the limit is ${LIMITS.maxRules}.`);
  const long = passages.find((p) => p.content.length > LIMITS.maxRuleChars);
  if (long) throw new Error(`The rule on line ${long.line} is longer than ${LIMITS.maxRuleChars} characters. Split it into shorter rules.`);
  return { title, passages };
}

/**
 * What gets EMBEDDED for a passage: the rule with its document's title in front,
 * so "3. Within 7 days of delivery." still carries "Returns" in its meaning.
 * What gets STORED and shown is the rule alone.
 */
export const passageText = (title: string, content: string) => `${title}: ${content}`;
