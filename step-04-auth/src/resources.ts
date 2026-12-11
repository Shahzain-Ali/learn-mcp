import { env } from "cloudflare:workers";
import { ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { currentIdentity } from "./identity";
import { noteKey, notesPrefix } from "./keys";
import { Note, NoteId, type NoteMetadata, UNTRUSTED, formatNote } from "./tools";

// ---------------------------------------------------------------------------
// Resources: each note is also published as read-only data at note://<id>.
// The difference from get_note is WHO decides: the model calls get_note when
// it wants a note; with a resource, the user (or the app) picks a note from a
// menu and attaches it to the chat on purpose. Same data, different control.
// ---------------------------------------------------------------------------

// resources/list returns one page. 100 notes is plenty for this step; the
// model can still reach every note through list_notes, which pages.
const MAX_LISTED = 100;

export function registerResources(server: McpServer): void {
  server.registerResource(
    "note",
    // A resource template: one registration covers every note://<id> URI.
    new ResourceTemplate("note://{id}", {
      // Called for resources/list, so clients can show the notes in a picker.
      // It reads only the KV metadata (title, tags, date), never note bodies.
      list: async () => {
        // Only the caller's own notes, like list_notes.
        const prefix = notesPrefix(currentIdentity());
        const page = await env.NOTES.list<NoteMetadata>({ prefix, limit: MAX_LISTED });
        return {
          resources: page.keys.map((k) => {
            const id = k.name.slice(prefix.length);
            const title = k.metadata?.title ?? "(untitled)";
            const tags = k.metadata?.tags ?? [];
            return {
              uri: `note://${id}`,
              name: title,
              title,
              description: `Saved ${k.metadata?.createdAt ?? "(unknown date)"}${tags.length > 0 ? `, tags: ${tags.join(", ")}` : ""}.`,
              mimeType: "text/plain",
            };
          }),
        };
      },
    }),
    {
      title: "Note",
      description: "One saved account note (title, tags, date and full text), to attach to the conversation." + UNTRUSTED,
      mimeType: "text/plain",
    },
    // Called for resources/read with the {id} taken from the URI.
    async (uri, { id }) => {
      // The URI comes from the client, so check it like any other input.
      const parsedId = NoteId.safeParse(id);
      if (!parsedId.success) {
        throw new ResourceNotFoundError(uri.href, `${uri.href} is not a note URI. Use a URI from resources/list, such as note://<id>.`);
      }
      const parsed = Note.safeParse(await env.NOTES.get(noteKey(currentIdentity(), parsedId.data), "json"));
      if (!parsed.success) {
        throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}. It may have been deleted; list the resources again.`);
      }
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: formatNote(parsed.data) }] };
    },
  );
}
