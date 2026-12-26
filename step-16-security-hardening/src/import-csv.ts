import { z } from "zod";

// ---------------------------------------------------------------------------
// THE CSV FORMAT for bulk_import_orders (step 12), in one place: the header,
// the size limits, how a line is split into fields, and how one row is
// checked. The tool uses the first three before it queues anything; the queue
// consumer checks each row (src/import-consumer.ts).
//
// One CSV row = one order with one product line. That keeps every row
// independent of every other row, which is what lets 50-row messages be
// processed in any order, on any copy of the Worker, and retried on their own.
// ---------------------------------------------------------------------------

/** The header, exactly (case and spaces around names don't matter). unit_price_pkr may be left empty: today's list price. */
export const CSV_HEADER = ["order_ref", "order_date", "customer_id", "product_id", "quantity", "unit_price_pkr"] as const;

export const IMPORT_LIMITS = {
  /** The CSV travels inside the tool call, so through the model's context: keep it small. */
  maxChars: 200_000,
  maxRows: 1_000,
  /** Rows per queue message: one message = one database transaction in the consumer. */
  rowsPerMessage: 50,
  /** The oldest order date accepted. */
  earliestDate: "2000-01-01",
} as const;

/** One CSV row, as it travels in a queue message: its line number and its raw fields. */
export type RawRow = { line: number; fields: string[] };

/**
 * Splits CSV text into lines of fields. Supports "quoted, fields" and "" for a
 * quote inside quotes. Blank lines are skipped. Returns an error message
 * instead of throwing, so the tool can pass it straight to the model.
 */
export function parseCsv(text: string): { lines: RawRow[] } | { error: string } {
  const lines: RawRow[] = [];
  const physical = text.replace(/^﻿/, "").split(/\r?\n/); // a spreadsheet's BOM is not part of the header
  for (let i = 0; i < physical.length; i++) {
    const line = physical[i]!;
    if (!line.trim()) continue;
    const fields: string[] = [];
    let field = "";
    let quoted = false;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c]!;
      if (quoted) {
        if (ch === '"' && line[c + 1] === '"') { field += '"'; c++; }
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"' && field === "") quoted = true;
      else if (ch === ",") { fields.push(field); field = ""; }
      else field += ch;
    }
    if (quoted) return { error: `Line ${i + 1} has a quote that is never closed. Fix the CSV and try again. Nothing was imported.` };
    fields.push(field);
    lines.push({ line: i + 1, fields: fields.map((f) => f.trim()) });
  }
  return { lines };
}

/** Checks the header line. Returns an error message for the model, or null when it matches. */
export function headerError(header: RawRow | undefined): string | null {
  const got = (header?.fields ?? []).map((f) => f.toLowerCase());
  if (got.length === CSV_HEADER.length && CSV_HEADER.every((name, i) => got[i] === name)) return null;
  return `The first line must be exactly this header: ${CSV_HEADER.join(",")} (got: ${got.join(",") || "nothing"}). Fix the CSV and try again. Nothing was imported.`;
}

// ---- checking one row (in the consumer) ----

const Int = (what: string, min: number, max: number) =>
  z.string().regex(/^\d+$/, { error: `${what} must be a whole number` }).transform(Number).pipe(
    z.number().int().min(min, { error: `${what} must be at least ${min}` }).max(max, { error: `${what} must be at most ${max}` }),
  );

const RowSchema = z.object({
  order_ref: z.string().min(1, { error: "order_ref is empty" }).max(40, { error: "order_ref is longer than 40 characters" }),
  order_date: z.iso.date({ error: "order_date must look like 2026-11-30" }),
  customer_id: Int("customer_id", 1, 2_147_483_647),
  product_id: Int("product_id", 1, 2_147_483_647),
  quantity: Int("quantity", 1, 10_000),
  unit_price_pkr: z.union([z.literal("").transform(() => null), Int("unit_price_pkr", 1, 10_000_000)]),
});
export type ImportRow = z.infer<typeof RowSchema> & { line: number };

/** A row's fields checked on their own (not yet against the database). Returns the reason it is bad, or the typed row. */
export function checkRow(raw: RawRow, today: string): ImportRow | { reason: string } {
  if (raw.fields.length !== CSV_HEADER.length) return { reason: `has ${raw.fields.length} fields, expected ${CSV_HEADER.length}` };
  const parsed = RowSchema.safeParse(Object.fromEntries(CSV_HEADER.map((name, i) => [name, raw.fields[i]!])));
  if (!parsed.success) return { reason: parsed.error.issues.map((i) => i.message).join("; ").slice(0, 200) };
  if (parsed.data.order_date > today) return { reason: `order_date ${parsed.data.order_date} is in the future` };
  if (parsed.data.order_date < IMPORT_LIMITS.earliestDate) return { reason: `order_date is before ${IMPORT_LIMITS.earliestDate}` };
  return { ...parsed.data, line: raw.line };
}
