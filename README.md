# readproof

**What did the model actually read?**

**[See an example report](https://castershell.github.io/readproof/examples/lease-demo.html)** (made from an invented session) · **[Check a session in your browser](https://castershell.github.io/readproof/web/)** (nothing is uploaded)

You gave an AI model a document and it gave you an answer. readproof takes the recording of that session and shows, in plain words:

1. **How much of the document it read.** Line by line, or page by page for PDFs.
2. **Where it failed.** Steps that errored, results too big to fit, loops.
3. **What it said that the document does not support.** Invented quotes, claims about parts it never read.
4. **Where another model came in** to check its work, and what was rewritten afterwards.

The result is one HTML file you can open, print or mail. No server.

```
The model read 41% of lease.md (lines 1–120 of 290). A helper agent read another 140 lines; the main model only got its report. 30 lines were never loaded.
1 step failed.
2 of 8 statements are not supported by the document; 1 is about parts it never read.
A different model (model-b-large) checked the work, and 1 file was rewritten afterwards.
```

Every flag in the report opens to the recorded step behind it, and the report ends with a list of what it could not check.

## Try it

Needs Node 22 or later. Nothing to install.

```
npm run demo
```

This writes an invented session to `demo/` and a report to `demo/report.html`. Open that file.

## Use it on a real session

Today readproof reads [Claude Code](https://claude.com/claude-code) sessions (`~/.claude/projects/<project>/<session id>.jsonl`) and [Codex](https://github.com/openai/codex) sessions (`~/.codex/sessions/.../rollout-*.jsonl`), detecting the format from the file's contents.

You do not need to know where those files are. To see your recent sessions, newest first, with the folder each one ran in:

```
npx readproof list
```

To report on the newest one without typing its path:

```
npx readproof report --latest --doc <the document> --out report.html
```

`readproof latest` prints just the newest session's path. `list --limit 20` shows more than the default ten. Helper threads (subagents) are not listed separately; they are read along with the session that started them. To look somewhere other than your home folder, add `--home <folder>` or set `READPROOF_HOME`. readproof only reads these folders; it changes nothing in them.

```
npx readproof report <session.jsonl> --doc <the document> --out report.html
```

Or, from a local copy of this repository:

```
node bin/readproof.mjs report <session.jsonl> --doc <the document> --out report.html
```

- `--doc` is the document the model was given. Repeat it for more than one. Without it, readproof lists every file the session read, but cannot show the text of unread parts.
- `--judge claude` asks a second model about the statements that code checks could not settle. It runs through the Claude Code command line, so it uses your existing sign-in and needs no API key.
- `--json report.json` also writes the data behind the page.

**A report made from a real session holds what that session held**, which can include file contents and secrets. readproof blanks common key and password shapes, but that is a safety net, not a guarantee. Read a report before you share it.

## The web app

`web/index.html` is the same code running in a browser. Drop a session file and the document onto the page. Everything is worked out inside the page; the page's own security policy forbids every network call, so nothing can be uploaded.

Serve the repository folder with any static server and open `/web/`. For a local look: `node fixtures/serve.mjs`.

The web app runs the code checks only. To see a judge model's answers there, make `report.json` with the command line and drop that file on the page.

## How statements are checked

Code goes first, because code is repeatable:

- **A quote must exist in the document.** If it does not, the statement is "not supported". If it exists but in a part the model never loaded, the report says so.
- **A statement about "lines 265–275" or "page 9"** is flagged when the model never loaded those lines or that page.
- **A number that appears nowhere in the document** is flagged as a hint, not a verdict, because a count or a sum can be worked out.

A judge model only gets what code could not settle, and it cannot overturn a code check. It answers "supported", "not supported" or "can't tell", with a reason and the lines it relied on. Whether those lines were ever read is then decided by code, not by the judge. A reply that is malformed, or says "supported" without naming lines, becomes "can't tell", never a pass.

### Any model can be the judge

A judge is a command that takes a prompt on standard input and prints an answer. Copy `readproof.example.json`, put in the command for your tool, and pass `--config`. A judge from a different model family than the one that did the work is the better choice where you have one, because the two are less likely to make the same mistake.

What has actually been run for real:

| Judge | Status | Systems tested |
|---|---|---|
| `claude` (built-in) | Run for real against Claude Code | Windows |
| `claude-strong` (`readproof.example.json`) | Same command as `claude` with `--model opus`; not run separately | — |
| `codex` (`readproof.example.json`) | Built from current Codex CLI docs (`codex exec --skip-git-repo-check --sandbox read-only -`); not run live here | — |
| `gemini` (`readproof.example.json`) | Built from current Gemini CLI docs (`gemini -p ... --output-format json` with standard input); not run live here | — |

On Windows, if a judge resolves to a standard npm `.cmd` shim, readproof runs Node directly on the underlying script so the prompt never passes through `cmd.exe`. Other `.cmd` or `.bat` files take the prompt on standard input only and refuse `{prompt}`.

### Check the judge against yourself

A judge is another model and can be wrong. Before you trust one:

```
npx readproof labels report.json --out labels.html
# open labels.html in your browser, mark each statement beside the document, and save labels.json
npx readproof agreement report.json labels.json --out calibration.json
npx readproof report <session> --doc <doc> --judge claude --calibration calibration.json
```

(From a local checkout, replace `npx readproof` with `node bin/readproof.mjs`.) `labels.html` is one self-contained page with no judge answers on it and no network calls; pass `--html` to write `labels.html` directly, or `--out labels.json` if you prefer to edit the JSON sheet by hand.

The report then states how often the judge agreed with a person, and how often it passed something the person failed. Without this, the report says the judge's error rate is unknown.

#### One measured result so far

`fixtures/make-calibration.mjs` writes an invented session in which a model reads a 28-clause cleaning agreement and makes 24 plain statements about it: some right, some wrong in a small way, some about things the agreement never mentions. One person labelled all 24 on 2026-12-06 without seeing the judge's answers (`fixtures/calibration/labels.json`). A later review found two of those labels wrong: "Either side can end the agreement at any time with 60 days notice" contradicts clause 23 (only after the first 12 months), and "Disputes go to arbitration in London" is about something the agreement never mentions, like the other unmentioned statements. Both labels were corrected to "not supported" on 2026-12-07. Those two corrections were made after seeing the judge's answers, so they are not blind labels. With the corrected labels the built-in Claude judge was run again on the same invented session on 2026-12-07: it agreed on 24 of 24 and passed none of the 13 that the person failed (`fixtures/calibration/calibration.json`). That is a small, invented, easy set and one run, so it says little about real documents.

This is a small test: one judge, one labeller, one short and clear document, and statements written for the purpose. It says nothing yet about long or messy documents. Label your own sessions before you rely on a judge for them.

## What the five colours mean

| State | Meaning |
|---|---|
| Read by the model | A read step returned these lines to the main model. |
| Read only by a helper agent | A helper read them. The main model got the helper's report, not the text. |
| Read, then possibly forgotten | Read before the model's memory was replaced by a summary. |
| Seen only as a search hit | A search printed this one line. Nothing around it was loaded. |
| Never loaded | No step in the session returned these lines. |

## Limits

- Reading a line is not the same as using it. readproof shows what was loaded, not what was understood.
- Common shell read commands (`cat`, `head`, `tail`, `sed -n`, `type`, `Get-Content`) are counted when their output confirms what was shown, and are marked as worked out from the command rather than recorded exactly. Other shell commands and web fetches are not counted; the report says when they mention your document.
- Only final answers and the last version of prose files the model wrote or edited are checked, not code files or what the model said along the way.
- Helper-agent files record the lines read but not the file's length. Pass `--doc` to get a percentage for those.
- PDF coverage is by page. A whole-file PDF read is confirmed against real sessions. A read by page range is built from the documented request shape and has not been confirmed against a real session. Exact page counts and PDF text checking need `pdfjs-dist` installed on the command line; without it the count is an estimate and PDF statements are not checked against the text.
- The "replaced" finding is worked out from the order of events and is labelled as such.

## Other agent tools

Each tool's session format is handled by one adapter file. See `src/adapters/README.md` for the trace shape and the four rules an adapter must keep. An adapter states how exact its evidence is, and the report passes that on to the reader.

## Layout

```
bin/readproof.mjs        command line
src/adapters/            session files -> neutral trace
src/shell-reads.js       recognising file reads done through shell steps
src/coverage.js          which lines and pages were loaded
src/failures.js          what went wrong
src/claims.js            statements, code checks, judge prompt, agreement
src/handoffs.js          where another model came in
src/report.js            the report object and its four sentences
src/render/              the page (shared by the HTML file and the web app)
src/node/                disk, judge process, HTML writer
web/                     the drag-and-drop page
fixtures/                an invented session with a known truth, and a stand-in judge
test/                    node --test
```

No dependencies. `pdfjs-dist` is optional.

## Where the ideas come from

The design follows lessons from the MEGA.dev course on agent traces and evals: record what the model actually processed, do not take a model's own account as proof, let code decide what code can decide, check a judge against your own labels, and say plainly what was not checked. No course material is included here.

## Licence

MIT.
