# Bad vs good: `save` vs `create_note`

`src/bad-tools.ts` holds a deliberately bad version of `create_note`. It is never registered, so the deployed server only offers the good tools in `src/tools.ts`.

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| Name | `save`: could mean a file, a setting or a draft | `create_note`: uses the user's own word, "note" |
| Description | none | says what it does and when to use it ("note, save, remember, record or jot down") |
| Input | one optional free-text `data` string, no limits | required `title` (1–120 chars) and `body` (1–2,000), trimmed |
| Id | the model's text decides the KV key, so notes can overwrite each other | the server makes a UUID, so ids never collide |
| Output | the text `"ok"` | a short summary plus structured `{ id, title, body, createdAt }` |
| Annotations | none | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| Errors | an empty call still "succeeds" and saves nothing useful | a bad call returns `isError` with the fix, such as "title must be 120 characters or fewer" |

## Why the good version gets called correctly more often

- **The model picks from the name and description.** Some clients, claude.ai among them, show the model only the tools whose names and first words match the user's request. "Note this down" matches `create_note`, but the bare name `save` gives the model nothing to go on, so it may never be picked, or be picked for the wrong job.
- **The schema guides the call.** Named, required fields with limits tell the model exactly what to send. A single optional string invites anything, including an empty call.
- **The output enables the next step.** Returning the id lets the model call `get_note` or `delete_note` later. `"ok"` is a dead end.
- **Annotations make the host safe.** Hints let Claude and ChatGPT decide when to ask the user first. With none, the host has to guess.
- **Errors teach.** A message that names the field and the limit lets the model fix its own call on the next try instead of giving up.
