import { z } from "zod";
import { IMPORT_LIMITS, type RawRow } from "./import-csv";
import type { TenantEnvelope } from "./tenant-context";

// ---------------------------------------------------------------------------
// THE ORDER-IMPORTS QUEUE (step 12): its names and the shape of a message.
// The names carry the step number, so a later step that copies this config
// gets its own queues and can never take this step's messages (a queue has
// one consumer). They must match wrangler.jsonc.
// ---------------------------------------------------------------------------

export const IMPORT_QUEUE = "learn-mcp-step-12-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-12-order-imports-dlq";

/**
 * One message = up to 50 rows of one import. It carries the tenant envelope
 * (step 7): the company and the person it acts for, and the request that
 * started it, so the consumer knows whose import this is and can re-check
 * that person's rights before it writes anything. Never a role: roles are
 * read from the database when the message is processed, not when it was sent.
 */
export const ImportMessage = z.object({
  v: z.literal(1),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  importId: z.uuid(),
  rows: z
    .array(z.object({ line: z.number().int().min(2), fields: z.array(z.string().max(200)).max(20) }))
    .min(1)
    .max(IMPORT_LIMITS.rowsPerMessage),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

/** Splits an import's rows into messages of IMPORT_LIMITS.rowsPerMessage, each with the envelope. */
export function importMessages(envelope: TenantEnvelope, importId: string, rows: RawRow[]): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += IMPORT_LIMITS.rowsPerMessage) {
    messages.push({ v: 1, envelope, importId, rows: rows.slice(i, i + IMPORT_LIMITS.rowsPerMessage) });
  }
  return messages;
}
