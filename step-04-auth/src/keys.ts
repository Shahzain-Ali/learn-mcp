import type { Identity } from "./identity";

// ---------------------------------------------------------------------------
// Every notes key in Workers KV starts with the company and the owner:
//
//   org:<orgId>:user:<userId>:note:<noteId>
//
// Both IDs come from the verified token (see identity.ts), never from tool
// input, and every read, list and delete builds its key here. So a user can
// only ever reach keys under their own prefix: another user's note id simply
// points at a key that isn't in their space.
// ---------------------------------------------------------------------------

export function notesPrefix(who: Pick<Identity, "orgId" | "userId">): string {
  return `org:${who.orgId}:user:${who.userId}:note:`;
}

export function noteKey(who: Pick<Identity, "orgId" | "userId">, noteId: string): string {
  return `${notesPrefix(who)}${noteId}`;
}
