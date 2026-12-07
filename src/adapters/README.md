# Adapters

An adapter turns one agent tool's session files into the neutral trace that the rest of readproof reads. `claude-code.js` and `codex.js` are built in, and `index.js` picks the right adapter from file contents (`detectAdapter` / `parseSession`). To support another tool (Gemini CLI, T3 Code, your own agent), write one more file here that exports the same two things and register it in `index.js`.

```js
export const capabilities = { harness: 'my-tool', readRanges: 'exact' | 'estimated' | 'none' };
export function buildTrace(files) { /* files = [{ path, text, meta? }] */ return { harness, capabilities, threads }; }
```

`readRanges` is a promise about evidence. Say `exact` only if the session records which lines or pages each read returned. If it records only "this file was opened", say `estimated`, and the report tells its reader that coverage is an estimate.

## The trace

The full shape is in `schema/trace.schema.json`. In short:

- **thread**: one model's run. `kind` is `main` or `sub` (a helper agent). A `sub` names its `parent` thread and, if known, the `parentSpan` that started it. `models` lists the models that spoke in it.
- **span**: one thing that happened, in order. `kind` is one of:
  - `user`: a person's message (`text`)
  - `text`: something the model said (`text`, `model`)
  - `think`: the model reasoning (no content kept)
  - `tool`: a step (`name`, `input`, `output`, `error`, `start`, `end`, `model`)
  - `compaction`: the model's earlier context was replaced by a summary
  - `interrupt`: a person stopped the model
- A `tool` span that loaded part of a document carries `read`:
  - text: `{ filePath, startLine, numLines, totalLines | null, content | null }`
  - PDF: `{ filePath, pdf: true, pages: "1-5" | null }` (`null` means the whole file)
- A `tool` span that searched carries `grep: { mode: 'content', content }` with `line:text` or `file:line:text` rows.

Rules an adapter must keep:

1. Take text, never paths, so it runs in a browser too.
2. One step in the session is one span, even if the tool logged it twice.
3. Record the model per span, not per thread.
4. Never invent a range. If the session does not say what was read, leave `read` off.

## Known trace-interface gaps

Building the Codex adapter surfaced a few places where the neutral trace shape could be cleaner in future versions:

- **No neutral `write` or `shell` field on tool spans:** `src/handoffs.js` and `src/report.js` still recognize file writes (`Write`, `Edit`, `apply_patch`, …) and shell steps (`Bash`, `exec_command`, …) by tool name instead of a harness-neutral capability field on the span.
- **Multi-file edits (`apply_patch`):** One patch step can add, update, and delete several files at once; the trace schema has no dedicated `writes: [{ filePath, kind }]` field, so the adapter currently exposes parsed `files` inside `input`.
- **Trace-wide vs per-read `readRanges`:** `capabilities.readRanges` applies to the whole trace (`exact` | `estimated` | `none`), even when a single session mixes exact structured reads (`read_file`, `nl | sed`) with opaque shell commands.
- **Structured shell exit codes and truncation reasons:** Tool spans only have boolean `error` and `persisted` flags, so non-zero shell exit codes and output-truncation counts cannot be represented separately from free-text `output`.
- **Helper-agent thread identification:** `src/render/page.js` previously assumed helper thread IDs started with `agent-`; it now looks up `thread.kind === 'sub'` from `report.timeline`, with the `agent-` check only as a fallback.
