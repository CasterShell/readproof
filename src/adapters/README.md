# Adapters

An adapter turns one agent tool's session files into the neutral trace that the rest of readproof reads. `claude-code.js` is the first. To support another tool (Codex, Gemini CLI, T3 Code, your own agent), write one more file here that exports the same two things.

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
