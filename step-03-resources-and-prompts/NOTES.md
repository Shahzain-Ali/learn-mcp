https://learn-mcp-step-03.shahzain-ali.workers.dev/mcp

# Step 03: Resources and Prompts

## What I built

The step 02 notes server, deployed as `learn-mcp-step-03` with its own KV namespace, now reaches the same notes in all three MCP ways:

- **Tools** (`create_note`, `list_notes`, `get_note`, `delete_note`), which the model calls. Notes can now carry up to 5 tags.
- **Resources**: every note is published at `note://{id}` (a resource template), so a user or app can attach one exact note.
- **Prompt**: `summarize_notes`, with an optional `tag`, gives the model ready-made steps for summarizing the last 7 days of notes.

Creating or deleting a note sends `notifications/resources/list_changed`, so clients know to list the resources again.

## Choices

- **Tags are stored with each note and in its KV metadata.** `list_notes` shows them, and the model filters by tag itself. KV can't filter by metadata, and filtering inside each page would break the cursors.
- **`resources/list` shows up to 100 notes.** The model can still reach every note through `list_notes`, which pages.
- **The prompt fills in today's date** when it is fetched, so "the last 7 days" means the same thing to every model. The `tag` must be letters, digits or `-`, so it can't smuggle text into the prompt.
- **The notification only reaches listeners on the same copy of the Worker.** `handler.notify` uses an in-memory event bus, so a client connected to another copy doesn't hear it. That is fine here: it is only a hint to list again, and every list and read comes fresh from KV.
- **Tests check that the notification is sent, not the stream itself.** The test runtime can't hold a `subscriptions/listen` stream across two requests, so the tests check that create and delete publish it and that nothing else does. Two curl commands against `npm run dev` showed the stream receiving it.

## How to run, test and deploy

```powershell
cd step-03-resources-and-prompts
npm ci
npm run dev        # local server at http://localhost:8787/mcp
npm test           # 16 tests in the Workers runtime
npm run deploy     # publishes learn-mcp-step-03
```

To watch the notification: hold a `subscriptions/listen` request open with `resourcesListChanged: true`, then create a note in another window. The open stream receives `notifications/resources/list_changed`.

## How Claude and ChatGPT show resources and prompts (December 2026)

- **claude.ai:** the connector can only be switched on or off from the + menu. It showed no notes to attach and no prompt in the `/` menu. The tools work: `claude.png` (saving notes) and `claude-2.png` (the karachi summary through `list_notes` and `get_note`).
- **ChatGPT (developer mode):** OpenAI's developer-mode docs describe support for MCP tools only, and the MCP client capability list shows ChatGPT with tools but no resources or prompts. The tools work: `chatgpt.png`.
- **MCP Inspector:** shows both. `inspector-resource.png` shows the note listed at `note://{id}` and read in full, and `inspector-prompt.png` shows `summarize_notes` run with `tag = karachi`.

## Why MCP prompts are rarely used, and what replaces them

A prompt only helps if the person finds it and picks it. Each client shows prompts in its own way (a slash menu, a + menu, or not at all), so the same prompt works in one app and is invisible in another. The model can't use a prompt on its own; it waits for a person to start it. That is why prompts are still in the spec but most servers no longer ship them.

A skill served over MCP (step 10) carries the same know-how, but:

- **Who picks it:** the model, when the task needs it, not the user from a menu.
- **When it loads:** only its name and description are seen up front; the full instructions load when the model decides to use it, so it costs little until needed.
- **Why it travels better:** it is a `skill://` resource read with `resources/read`, so it doesn't depend on a client showing a prompt menu.

## Tool, resource or prompt?

| Feature | Primitive | Why |
|---|---|---|
| `create_note` | Tool | Changes data; the model decides when to save |
| `delete_note` | Tool | Destructive, marked so the host can ask first |
| `list_notes` | Tool | The model chooses limit and cursor, and filters by tag and date itself |
| `get_note` | Tool | The model fetches a note on its own (for example inside the summary), and it works in clients that don't show resources |
| `note://{id}` | Resource | The user picks one exact note to attach; nothing runs and nothing changes |
| `summarize_notes` | Prompt | A task the user repeats and starts on purpose |

**Should anything move?** `get_note` and the resource return the same text on purpose: the tool is for the model, the resource is for the user. Nothing should move now. Later, `summarize_notes` could become a skill, which the model loads by itself instead of waiting for the user to pick it.

## Reflection

- **What I learned:** I learned how tools, resources, and prompts work together in my notes app. `list_notes` helps the model find notes, `note://{id}` lets me attach a specific note, and `summarize_notes` gives it reusable instructions for writing a summary. Asking for key points, follow-ups, and urgent items from my Karachi notes made those roles concrete.
- **What was hard and how I got past it:** I found it confusing that a page could contain zero `karachi` matches even when more matching notes might exist. What helped was understanding the cursor as a bookmark in the full list of notes. Since KV lists notes by key, the model needs to check the tags on each page and follow the cursor before concluding it has found every match.
- **What I will learn next on my own:** Add sign-in with Better Auth and D1 and learn how companies and roles control access. I want to test a practical question in my notes app: when someone from Karachi Foods signs in, can they read their company's notes while Lahore Traders' notes stay private?
