# Contributing to readproof

Pull requests are welcome, from people and from coding agents. Open issues list work that is ready to pick up.

## Rules a pull request must meet

1. **No real session data.** Never commit a real session file, or a report, labels file or screenshot made from one. Sessions hold whatever the model saw, including secrets. Only invented fixtures go in the repository; `fixtures/make-demo.mjs` shows how to write one.
2. **A test for every change.** Add or change a test in `test/readproof.test.mjs`. Run the new test against the old code first and see it fail, then make it pass. Say in the pull request that you did.
3. **`node --test` passes.** Node 22 or later. There is nothing to install.
4. **No new dependencies** and no build step. The same modules run in Node and in the browser. Code under `src/` (outside `src/node/`) takes text, never file paths, and imports nothing from Node.
5. **Nothing leaves the page.** The report and the web page make no network request. Every value from a session goes into the page with `textContent`, never as markup.
6. **Untrusted text stays out of shells.** A judge's prompt holds document text and model output. It goes on standard input, never through a shell.

## What the report may claim

- A recorded fact (a read range, a failed step, a model name) is stated plainly.
- Anything worked out from the order of events is labelled as inferred.
- A code check outranks a judge model. A judge reply that is malformed, or says "supported" without valid lines, becomes "can't tell", never a pass.
- If something was not checked, the report says so in "What this report could not check". Add a line there when your change leaves a gap.

## Writing for the reader

The report is for people who are not engineers. Use short plain sentences and avoid jargon in anything the page shows.

## Adding a harness

See `src/adapters/README.md` and `schema/trace.schema.json`. An adapter states how exact its read ranges are (`exact`, `estimated` or `none`), and the report words coverage to match. Include an invented fixture in that harness's format.

## Pull request text

Lead with the problem, then what changed, then how you checked it. Name anything you could not verify.
