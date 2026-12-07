import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeDemo, MAIN_MODEL, CHECK_MODEL } from '../fixtures/make-demo.mjs';
import { makeCodexDemo, CODEX_MAIN_MODEL, CODEX_CHECK_MODEL } from '../fixtures/make-codex-demo.mjs';
import { buildTrace } from '../src/adapters/claude-code.js';
import { buildTrace as buildCodexTrace } from '../src/adapters/codex.js';
import { detectAdapter, parseSession } from '../src/adapters/index.js';
import { buildReport, summarize } from '../src/report.js';
import { render } from '../src/render/page.js';
import { splitClaims, codeCheck, judgePrompt, parseJudgeReply, applyJudge, labelsTemplate, agreement } from '../src/claims.js';
import { coverage } from '../src/coverage.js';
import { redactText } from '../src/redact.js';
import { estimatePdfPages } from '../src/pdf.js';
import { loadSession, loadDoc } from '../src/node/load.js';
import { toHtml } from '../src/node/html.js';
import { runJudge, resolveCommand } from '../src/node/judge.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readproof-test-'));
const demo = makeDemo(dir);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const fresh = async (withDoc = true) => {
  const trace = buildTrace(loadSession(demo.session));
  return { trace, report: buildReport({ trace, docs: withDoc ? [await loadDoc(demo.lease)] : [], generatedAt: '2026-01-15T10:00:00.000Z' }) };
};
const claim = (r, re) => r.claims.find((c) => re.test(c.text));

test('adapter: threads, per-step models and the helper link', async () => {
  const { trace } = await fresh();
  assert.equal(trace.threads.length, 2);
  const [main, sub] = trace.threads;
  assert.equal(main.kind, 'main'); assert.equal(sub.kind, 'sub');
  assert.deepEqual(main.models, [MAIN_MODEL]); assert.deepEqual(sub.models, [CHECK_MODEL]);
  assert.equal(sub.parent, main.id);
  assert.equal(main.spans.find((s) => s.id === sub.parentSpan).name, 'Agent');
  const read = main.spans.find((s) => s.read);
  assert.deepEqual([read.read.startLine, read.read.numLines, read.read.totalLines], [1, 120, 290]);
});

test('coverage: 120 of 290 lines is 41%, with every state in its place', async () => {
  const { report } = await fresh();
  const d = report.documents[0];
  assert.equal(d.pctMain, 41);
  assert.equal(d.pctLoaded, 90);
  assert.deepEqual(d.counts, { never: 30, search: 0, lost: 0, helper: 140, read: 120 });
  assert.deepEqual(d.ranges, [{ from: 1, to: 120, state: 'read' }, { from: 121, to: 260, state: 'helper' }, { from: 261, to: 290, state: 'never' }]);
  assert.match(report.summary.read, /read 41% of lease\.md \(lines 1–120 of 290\)/);
});

test('coverage: a search hit is not a read, and a read before compaction is "lost"', () => {
  const line = (o) => JSON.stringify({ sessionId: 's', ...o });
  const text = [
    line({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/d/x.md', limit: 2 } }] } }),
    line({ type: 'user', timestamp: '2026-01-01T00:00:02Z', toolUseResult: { type: 'text', file: { filePath: '/d/x.md', content: 'one\ntwo', numLines: 2, startLine: 1, totalLines: 10 } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: '1\tone\n2\ttwo' }] } }),
    line({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-01-01T00:00:03Z' }),
    line({ type: 'assistant', timestamp: '2026-01-01T00:00:04Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'b', name: 'Grep', input: { pattern: 'six', path: '/d/x.md' } }] } }),
    line({ type: 'user', timestamp: '2026-01-01T00:00:05Z', toolUseResult: { mode: 'content', content: '6:six' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: '6:six' }] } }),
  ].join('\n');
  const [d] = coverage(buildTrace([{ path: 's.jsonl', text }]));
  assert.deepEqual(d.counts, { never: 7, search: 1, lost: 2, helper: 0, read: 0 });
  assert.equal(d.pctMain, 0);
  assert.equal(d.lines[0], 'one'); assert.equal(d.lines[5], null); // unread text stays unknown, never guessed
});

test('adapter: a message logged twice is one step, and numbered lines stand in for a missing range block', () => {
  const use = { type: 'assistant', sessionId: 's', agentId: 'a1', timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/d/y.md', offset: 5 } }] } };
  const res = { type: 'user', sessionId: 's', agentId: 'a1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '5\tfive\n6\tsix\n7\tseven' }] } };
  const again = { ...use, timestamp: undefined };
  const trace = buildTrace([{ path: 'subagents/agent-a1.jsonl', text: [use, res, again, res].map((o) => JSON.stringify(o)).join('\n') }]);
  const tools = trace.threads[0].spans.filter((s) => s.kind === 'tool');
  assert.equal(tools.length, 1);
  assert.notEqual(tools[0].end, null);
  assert.deepEqual([tools[0].read.startLine, tools[0].read.numLines, tools[0].read.totalLines], [5, 3, null]);
  const [d] = coverage(trace);
  assert.equal(d.totalKnown, false); assert.equal(d.pctMain, null);
  assert.ok(d.notes.some((n) => /did not record how long/.test(n)));
});

test('adapter: a result saved to a file is "partial" even after a blank line, and only at the very start', () => {
  const run = (output) => {
    const rows = [
      { type: 'assistant', sessionId: 's', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'p', name: 'Bash', input: { command: 'cat big.log' } }] } },
      { type: 'user', sessionId: 's', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p', content: output }] } },
    ];
    return buildTrace([{ path: 's.jsonl', text: rows.map((o) => JSON.stringify(o)).join('\n') }]).threads[0].spans.find((s) => s.kind === 'tool');
  };
  assert.equal(run('\n  <persisted-output>\nOutput too large. Saved to: x.txt').persisted, true);
  assert.equal(run('ss<persisted-output> is a tag the docs mention').persisted, undefined);
  assert.equal(run('The docs mention <persisted-output> in passing').persisted, undefined);
});

test('coverage: a document that was given but never opened is 0%', async () => {
  const trace = buildTrace(loadSession(demo.session));
  const r = buildReport({ trace, docs: [{ path: 'never-opened.md', text: 'a\nb\nc\n' }] });
  assert.equal(r.documents[0].pctMain, 0);
  assert.match(r.summary.read, /never opened never-opened\.md/);
});

test('coverage: a provided file that differs from what was read is called out', async () => {
  const trace = buildTrace(loadSession(demo.session));
  const changed = fs.readFileSync(demo.lease, 'utf8').replace('60 days', '90 days');
  const [d] = coverage(trace, [{ path: 'lease.md', text: changed }]);
  assert.ok(d.notes.some((n) => /differ from the file you provided/.test(n)));
});

test('failures: the missing file is found and described in plain words', async () => {
  const { report } = await fresh();
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].kind, 'missing');
  assert.match(report.failures[0].detail, /schedule-b\.md/);
  assert.equal(report.summary.failed, '1 step failed.');
});

test('claims: code catches the invented quote, the real quote and the unread lines', async () => {
  const { report } = await fresh();
  assert.equal(report.claims.length, 7);
  assert.equal(claim(report, /repaint/).verdict, 'not_supported');
  assert.equal(claim(report, /repaint/).decidedBy, 'code');
  const real = claim(report, /"Either party/);
  assert.equal(real.verdict, 'supported'); assert.deepEqual(real.evidence, { doc: 'lease.md', from: 40, to: 40 });
  assert.equal(claim(report, /Lines 265-275/).verdict, 'unread_part');
  assert.equal(claim(report, /Pets/).verdict, 'not_checked');
  assert.ok(claim(report, /Pets/).flags.some((f) => /300/.test(f)), 'a number missing from the document is flagged, not judged');
});

test('claims: a real quote from a part nobody loaded is "supported, but unread"', async () => {
  const { report } = await fresh();
  const c = codeCheck('The lease says "The landlord may end the lease early with 14 days notice if rent is two months late."', report.documents);
  assert.equal(c.verdict, 'supported_unread');
  assert.deepEqual(c.evidence, { doc: 'lease.md', from: 270, to: 270 });
});

test('claims: a real quote cannot hide an invented one in the same sentence', async () => {
  const { report } = await fresh();
  const both = 'It says "Either party may end this lease with 60 days written notice" and also "The tenant must repaint all walls before leaving the unit".';
  assert.equal(codeCheck(both, report.documents).verdict, 'not_supported');
  assert.deepEqual(splitClaims('The notes say: "The budget is 500 EUR." They also say: "The board cut it to zero."').length, 2);
});

test('claims: without the document, a missing quote is not called invented', async () => {
  const { report } = await fresh(false);
  assert.equal(claim(report, /repaint/).verdict, 'not_checked');
  assert.ok(claim(report, /repaint/).flags.length);
});

test('claims: a number with a thousands comma is found; an invented number is still flagged', () => {
  const docs = [{ kind: 'text', name: 'a.md', total: 1, lines: ['The monthly fee is 1,850 GBP plus VAT.'], ranges: [{ from: 1, to: 1, state: 'read' }] }];
  assert.deepEqual(codeCheck('The monthly fee is 1,850 GBP before VAT.', docs).flags, []);
  assert.deepEqual(codeCheck('The monthly fee is 1850 GBP.', docs).flags, []);
  assert.match(codeCheck('The fee has applied since 2019.', docs).flags[0], /2019/);
});

test('claims: splitting keeps statements and drops headings, questions and code', () => {
  const got = splitClaims('## Title\n\n- The fee is 3.5 percent of the total. It applies e.g. to late rent.\n```\ncode here is ignored fully\n```\nShall I go on with it?');
  assert.deepEqual(got, ['The fee is 3.5 percent of the total.', 'It applies e.g. to late rent.']);
});

test('judge: only open statements are sent, code verdicts survive, and "read or not" is decided by code', async () => {
  const { report } = await fresh();
  const { prompt, ids } = judgePrompt(report.claims, report.documents);
  assert.equal(ids.length, 3);
  assert.ok(!prompt.split('=== STATEMENTS ===')[1].includes('repaint'));
  const r = spawnSync(process.execPath, ['fixtures/fake-judge.mjs'], { input: prompt, encoding: 'utf8' });
  applyJudge(report.claims, report.documents, parseJudgeReply(r.stdout), 'fake');
  report.judge = 'fake'; summarize(report);
  assert.equal(claim(report, /notice period is 60/).verdict, 'supported');
  assert.equal(claim(report, /Pets/).verdict, 'not_supported');
  assert.equal(claim(report, /Pets/).decidedBy, 'judge:fake');
  assert.equal(claim(report, /repaint/).decidedBy, 'code');
  assert.match(report.summary.said, /^2 of 7 statements are not supported/);
  assert.ok(report.notChecked.some((n) => /not been compared with a person/.test(n)));
});

test('judge: a broken or dishonest reply never becomes a pass', async () => {
  const { report } = await fresh();
  assert.equal(parseJudgeReply('sorry, I cannot'), null);
  applyJudge(report.claims, report.documents, [{ id: claim(report, /Pets/).id, verdict: 'supported', reason: 'trust me' }], 'j');
  assert.equal(claim(report, /Pets/).verdict, 'cant_tell', '"supported" with no lines is not accepted');
  assert.equal(claim(report, /notice period/).verdict, 'cant_tell', 'no answer is not a pass');
  const { report: r2 } = await fresh();
  applyJudge(r2.claims, r2.documents, [{ id: claim(r2, /Pets/).id, verdict: 'supported', reason: 'x', doc: 'lease.md', from: 270, to: 270 }], 'j');
  assert.equal(claim(r2, /Pets/).verdict, 'supported_unread');
});

test('judge runner: the prompt never reaches a shell, and unsafe arguments are refused', () => {
  const shim = path.join(dir, 'shim.cmd');
  const mark = path.join(dir, 'pwned.txt');
  fs.writeFileSync(shim, '@echo off\r\nmore\r\n');
  const evil = `x" & echo hacked> "${mark}" & rem %PATH%`;
  const a = runJudge({ name: 'j', cmd: [shim, '{prompt}'] }, evil);
  assert.equal(a.ok, false); assert.match(a.error, /standard input/);
  const b = runJudge({ name: 'j', cmd: [shim, '--note', 'say "hi"'] }, 'p');
  assert.equal(b.ok, false); assert.match(b.error, /not safe/);
  const c = runJudge({ name: 'j', cmd: [shim], model: '%COMSPEC%' }, 'p');
  assert.equal(c.ok, false);
  if (process.platform === 'win32') {
    const d = runJudge({ name: 'j', cmd: [shim, '--tools', '', 'a & b | c'] }, evil);
    assert.equal(d.ok, true); assert.ok(d.stdout.includes(evil)); // came back as plain text, on standard input
  }
  assert.equal(fs.existsSync(mark), false);
});

test('judge runner: a command is looked up on PATH only, never in the folder readproof is run from', { skip: process.platform !== 'win32' }, () => {
  const here = path.join(dir, 'here'), sub = path.join(here, 'bin'), good = path.join(dir, 'good');
  for (const d of [sub, good]) fs.mkdirSync(d, { recursive: true });
  for (const f of [path.join(here, 'judge.cmd'), path.join(sub, 'judge.exe'), path.join(good, 'judge.cmd')]) fs.writeFileSync(f, '');
  const env = { PATH: ['.', here, sub, 'bin', good].join(';') };
  assert.equal(resolveCommand('judge', { env, cwd: here }), path.join(good, 'judge.cmd'));
  assert.equal(resolveCommand('judge', { env: { PATH: `.;${here}` }, cwd: here }), null);
  assert.equal(runJudge({ cmd: ['readproof-no-such-judge'] }, 'p').ok, false);
});

test('agreement: counts matches and names the dangerous kind', async () => {
  const { report } = await fresh();
  applyJudge(report.claims, report.documents, report.claims.map((c) => ({ id: c.id, verdict: 'supported', reason: 'r', doc: 'lease.md', from: 40, to: 40 })), 'easy');
  const labels = labelsTemplate(report);
  assert.ok(labels.labels.every((l) => !('verdict' in l)));
  for (const l of labels.labels) l.label = /Pets/.test(l.text) ? 'not_supported' : /notice period/.test(l.text) ? 'supported' : '';
  const a = agreement([{ report, labels }]);
  assert.equal(a.easy.total, 2); assert.equal(a.easy.agree, 1); assert.equal(a.easy.dangerous.length, 1);
});

test('handoffs: the other model\'s check is recorded, the rewrite after it is inferred', async () => {
  const { report } = await fresh();
  const check = report.handoffs.find((h) => h.kind === 'checked');
  assert.equal(check.by, CHECK_MODEL); assert.equal(check.otherModel, true); assert.equal(check.basis, 'recorded');
  const rep = report.handoffs.find((h) => h.kind === 'replaced');
  assert.equal(rep.basis, 'inferred'); assert.match(rep.label, /summary\.md was rewritten in part/);
  assert.match(report.summary.second, /different model \(model-b-large\) checked the work, and 1 file was rewritten/);
});

test('report: every flag keeps its recorded step, and secrets are blanked', async () => {
  const { report } = await fresh();
  for (const id of [...report.failures.map((f) => f.span), ...report.claims.map((c) => c.span), ...report.handoffs.map((h) => h.span)]) assert.ok(report.proof[id], id);
  assert.equal(redactText('API_KEY=abcdef123456 and sk-abcdefghijklmnopqrstuv').count, 2);
  assert.ok(!redactText('token ghp_abcdefghijklmnopqrstuvwxyz0123').text.includes('ghp_'));
});

test('html: one self-contained file with no outside address in it', async () => {
  const { report } = await fresh();
  const html = toHtml(report);
  assert.ok(!/(src|href)="https?:/.test(html)); assert.ok(!/\bfetch\(|XMLHttpRequest|import\(/.test(html));
  assert.ok(html.includes('DecompressionStream'));
});

test('pdf: page ranges give page coverage; page count estimate works on a simple file', () => {
  const pdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj<</Type /Pages /Count 3 /Kids[]>>endobj\n2 0 obj<</Type /Page>>endobj 3 0 obj<</Type/Page>>endobj 4 0 obj<</Type /Page >>endobj');
  assert.equal(estimatePdfPages(pdf), 3);
  const line = (o) => JSON.stringify({ sessionId: 's', ...o });
  const text = [
    line({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/d/r.pdf', pages: '1-2' } }] } }),
    line({ type: 'user', timestamp: '2026-01-01T00:00:02Z', toolUseResult: { type: 'pdf', file: {} }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'pdf' }] } }),
  ].join('\n');
  const [d] = coverage(buildTrace([{ path: 's.jsonl', text }]), [{ path: 'r.pdf', pages: 8 }]);
  assert.equal(d.unit, 'page'); assert.equal(d.pctMain, 25);
  assert.deepEqual(d.ranges, [{ from: 1, to: 2, state: 'read' }, { from: 3, to: 8, state: 'never' }]);
});

test('cli: writes the page and prints the four sentences; a judge from a config file is used', () => {
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ judges: [{ name: 'fake', cmd: [process.execPath, path.resolve('fixtures/fake-judge.mjs')] }] }));
  const out = path.join(dir, 'r.html'), json = path.join(dir, 'r.json');
  const r = spawnSync(process.execPath, ['bin/readproof.mjs', 'report', demo.session, '--doc', demo.lease, '--judge', 'fake', '--config', cfg, '--out', out, '--json', json], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /read 41% of lease\.md/);
  assert.match(r.stdout, /2 of 7 statements are not supported/);
  assert.ok(fs.statSync(out).size > 5000);
  assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).judge, 'fake');
  const bad = spawnSync(process.execPath, ['bin/readproof.mjs', 'report', 'nope.jsonl'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
});

test('adapter auto-detection: picks Claude Code or Codex from content, not filename', () => {
  const claudeText = JSON.stringify({ type: 'user', sessionId: 's1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'Hello' } });
  const codexText = [
    JSON.stringify({ timestamp: '2026-02-01T00:00:00Z', type: 'session_meta', payload: { id: 'c1', cwd: '/tmp', source: 'cli' } }),
    JSON.stringify({ timestamp: '2026-02-01T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] } }),
  ].join('\n');
  // Deliberately misleading filenames to prove detection uses content, not filenames.
  assert.equal(detectAdapter([{ path: 'rollout-codex-name.jsonl', text: claudeText }]).capabilities.harness, 'claude-code');
  assert.equal(detectAdapter([{ path: 'agent-claude-name.jsonl', text: codexText }]).capabilities.harness, 'codex');
  assert.equal(detectAdapter([{ path: 'empty.jsonl', text: '{"unrelated":true}\n' }]), null);
  assert.equal(parseSession([{ path: 'x.jsonl', text: claudeText }]).harness, 'claude-code');
  assert.equal(parseSession([{ path: 'y.jsonl', text: codexText }]).harness, 'codex');
  assert.deepEqual(parseSession([{ path: 'z.jsonl', text: '' }]).threads, []);
});

test('codex adapter: coverage, failures, claims, handoffs and deduplication on invented fixture', async () => {
  const codexDemo = makeCodexDemo(dir);
  const trace = parseSession(loadSession(codexDemo.sessionDir));
  assert.equal(trace.harness, 'codex');
  assert.equal(trace.capabilities.readRanges, 'estimated');
  assert.equal(trace.threads.length, 2);
  const [main, sub] = trace.threads;
  assert.equal(main.kind, 'main');
  assert.equal(sub.kind, 'sub');
  assert.deepEqual(main.models, [CODEX_MAIN_MODEL]);
  assert.deepEqual(sub.models, [CODEX_CHECK_MODEL]);
  assert.equal(sub.parent, main.id);
  assert.ok(sub.parentSpan, 'subagent should link to its spawn_agent span');

  // Deduplication: user prompt, reasoning, and final answer were logged in both response_item and event_msg.
  assert.equal(main.spans.filter((s) => s.kind === 'user').length, 1);
  assert.equal(main.spans.filter((s) => s.kind === 'think').length, 1);
  assert.equal(main.spans.filter((s) => s.kind === 'text').length, 1);

  const report = buildReport({ trace, docs: [await loadDoc(codexDemo.contract)], generatedAt: '2026-02-10T12:00:00.000Z' });
  const d = report.documents[0];
  assert.equal(d.pctMain, 50);
  assert.equal(d.pctLoaded, 80);
  assert.deepEqual(d.counts, { never: 40, search: 0, lost: 0, helper: 60, read: 100 });
  assert.deepEqual(d.ranges, [{ from: 1, to: 100, state: 'read' }, { from: 101, to: 160, state: 'helper' }, { from: 161, to: 200, state: 'never' }]);
  assert.match(report.summary.read, /estimated 50% of contract\.md/);
  assert.ok(report.notChecked.some((n) => /estimate/i.test(n)));

  // Failures: missing file with exit code 1.
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].kind, 'missing');
  assert.match(report.failures[0].detail, /appendix-c\.md/);

  // Claims: real quote supported, invented quote not_supported, unread lines flagged, ungrounded number flagged.
  assert.equal(claim(report, /Either party may cancel/).verdict, 'supported');
  assert.equal(claim(report, /repaint the lobby/).verdict, 'not_supported');
  assert.equal(claim(report, /Lines 175-185/).verdict, 'unread_part');
  assert.equal(claim(report, /Parking permits/).verdict, 'not_checked');
  assert.ok(claim(report, /Parking permits/).flags.some((f) => /220/.test(f)));

  // Handoffs: different model checked and apply_patch rewrite inferred.
  const check = report.handoffs.find((h) => h.kind === 'checked');
  assert.equal(check.by, CODEX_CHECK_MODEL);
  assert.equal(check.otherModel, true);
  const rep = report.handoffs.find((h) => h.kind === 'replaced');
  assert.ok(rep, 'apply_patch rewrite after reviewer should be detected');
  assert.match(rep.label, /brief\.md/);
});

test('codex adapter: model switch, compaction, interruption, truncation and unparsed shell touch', () => {
  const rows = [
    { timestamp: '2026-02-01T00:00:00Z', type: 'session_meta', payload: { id: 'cx-edge', cwd: '/proj', source: 'cli' } },
    { timestamp: '2026-02-01T00:00:01Z', type: 'turn_context', payload: { model: 'codex-m1', cwd: '/proj' } },
    { timestamp: '2026-02-01T00:00:02Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'head -n 2 notes.md' }) } },
    { timestamp: '2026-02-01T00:00:03Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 0\nOutput:\nline one\nline two\n' } },
    { timestamp: '2026-02-01T00:00:04Z', type: 'compacted', payload: { message: 'Summary of earlier turn.' } },
    { timestamp: '2026-02-01T00:00:05Z', type: 'event_msg', payload: { type: 'context_compacted' } },
    { timestamp: '2026-02-01T00:00:06Z', type: 'turn_context', payload: { model: 'codex-m2', cwd: '/proj' } },
    { timestamp: '2026-02-01T00:00:07Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c2', arguments: JSON.stringify({ cmd: 'python3 inspect.py notes.md' }) } },
    { timestamp: '2026-02-01T00:00:08Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', output: 'Process exited with code 0\nOutput:\nok\n' } },
    { timestamp: '2026-02-01T00:00:09Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c3', arguments: JSON.stringify({ cmd: 'cat notes.md' }) } },
    { timestamp: '2026-02-01T00:00:10Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c3', output: 'Process exited with code 0\nOutput:\nline one\n…500 chars truncated…\nline ten\n' } },
    { timestamp: '2026-02-01T00:00:11Z', type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } },
  ];
  const trace = buildCodexTrace([{ path: 'edge.jsonl', text: rows.map((r) => JSON.stringify(r)).join('\n') }]);
  const report = buildReport({ trace, docs: [{ path: 'notes.md', text: 'line one\nline two\nline three\nline four\n' }] });
  assert.deepEqual(trace.threads[0].models, ['codex-m1', 'codex-m2']);
  assert.equal(report.documents[0].counts.lost, 2, 'read before compaction is marked lost');
  assert.equal(report.documents[0].counts.read, 0, 'truncated cat does not invent read coverage');
  assert.ok(report.failures.some((f) => f.kind === 'compacted'));
  assert.equal(report.failures.filter((f) => f.kind === 'compacted').length, 1, 'duplicate compaction markers collapse to one');
  assert.ok(report.failures.some((f) => f.kind === 'partial'), 'truncated shell output is flagged as partial');
  assert.ok(report.failures.some((f) => f.kind === 'interrupted'), 'turn_aborted is recorded as interrupted');
  assert.ok(report.handoffs.some((h) => h.kind === 'switched' && h.of === 'codex-m1' && h.by === 'codex-m2'));
  assert.ok(report.notChecked.some((n) => /shell or web step.*notes\.md/i.test(n)), 'unparsed python3 shell touch is reported in notChecked');
});

test('report: honest readRanges wording for exact, estimated, and none, plus optional field guards', () => {
  const mkTrace = (readRanges) => ({
    harness: 'other',
    capabilities: { readRanges },
    threads: [
      {
        id: 't-main', kind: 'main', models: ['m1'],
        spans: [{ id: 't-main#0', thread: 't-main', kind: 'text', start: '2026-01-01T00:00:01Z', model: 'm1', text: 'The contract ends after 30 days.' }],
      },
      {
        id: 'sub-1', kind: 'sub', parent: 't-main', models: ['m2'],
        spans: [{ id: 'sub-1#0', thread: 'sub-1', kind: 'text', start: '2026-01-01T00:00:02Z', model: 'm2', text: 'Checked.' }],
      },
    ],
  });

  const noneReport = buildReport({ trace: mkTrace('none'), docs: [{ path: 'doc.md', text: 'line 1\nline 2\n' }] });
  assert.ok(!Number.isNaN(noneReport.stats.badLines), 'missing badLines must not produce NaN');
  assert.ok(!noneReport.handoffs.some((h) => /undefined/.test(h.label)), 'missing agentType/description must not produce "undefined"');
  assert.match(noneReport.summary.read, /does not record which lines were read/i);
  assert.ok(!/never opened/i.test(noneReport.summary.read), 'readRanges:none must not falsely claim the model never opened the doc');
  assert.ok(noneReport.notChecked.some((n) => /does not record which lines were read/i.test(n)));
  assert.ok(!noneReport.notChecked.some((n) => /is an estimate/i.test(n)), 'readRanges:none must not say coverage is an estimate');

  const estReport = buildReport({ trace: mkTrace('estimated'), docs: [{ path: 'doc.md', text: 'line 1\nline 2\n' }] });
  assert.match(estReport.summary.read, /estimate/i);
  assert.ok(estReport.notChecked.some((n) => /estimate/i.test(n)));
});

test('cli: auto-detects and reports on a Codex session directory', () => {
  const codexDemo = makeCodexDemo(dir);
  const out = path.join(dir, 'codex.html'), json = path.join(dir, 'codex.json');
  const r = spawnSync(process.execPath, ['bin/readproof.mjs', 'report', codexDemo.sessionDir, '--doc', codexDemo.contract, '--out', out, '--json', json], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /estimated 50% of contract\.md/);
  assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).harness, 'codex');
  assert.ok(fs.statSync(out).size > 5000);
});

test('browser safety: no node:* imports under src/ outside src/node/, and textContent-only in renderer/web', () => {
  const checkDir = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node') checkDir(p); }
      else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) {
        const src = fs.readFileSync(p, 'utf8');
        assert.ok(!/from\s+['"]node:/.test(src), `${p} must not import node:*`);
      }
    }
  };
  checkDir(path.resolve('src'));
  for (const p of ['src/render/page.js', 'web/app.js']) {
    const src = fs.readFileSync(path.resolve(p), 'utf8');
    assert.ok(!/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(src), `${p} must use textContent only`);
  }
});

test('codex adapter: handles read_file, nl|sed, shell argv arrays, and VS Code item_completed deduplication', () => {
  const rows = [
    { timestamp: '2026-02-02T00:00:00Z', type: 'session_meta', payload: { id: 'cx-var', cwd: '/repo', source: 'vscode' } },
    { timestamp: '2026-02-02T00:00:01Z', type: 'turn_context', payload: { model: 'codex-v2' } },
    { timestamp: '2026-02-02T00:00:02Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'input_text', text: 'Check spec.md' }] } } },
    { timestamp: '2026-02-02T00:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check spec.md' }] } },
    { timestamp: '2026-02-02T00:00:03Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 's1', arguments: JSON.stringify({ command: ['bash', '-lc', "nl -ba spec.md | sed -n '2,3p'"] }) } },
    { timestamp: '2026-02-02T00:00:04Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 's1', output: JSON.stringify({ output: '     2\talpha\n     3\tbeta\n', metadata: { exit_code: 0 } }) } },
    { timestamp: '2026-02-02T00:00:05Z', type: 'response_item', payload: { type: 'function_call', name: 'read_file', call_id: 's2', arguments: JSON.stringify({ path: 'spec.md', offset: 4 }) } },
    { timestamp: '2026-02-02T00:00:06Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 's2', output: 'L4: gamma\nL5: delta\n' } },
    { timestamp: '2026-02-02T00:00:07Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All four lines checked carefully.' }] } },
    { timestamp: '2026-02-02T00:00:07Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'a1', content: [{ type: 'output_text', text: 'All four lines checked carefully.' }] } } },
  ];
  const trace = buildCodexTrace([{ path: 'var.jsonl', text: rows.map((r) => JSON.stringify(r)).join('\n') }]);
  const spans = trace.threads[0].spans;
  assert.equal(spans.filter((s) => s.kind === 'user').length, 1);
  assert.equal(spans.filter((s) => s.kind === 'text').length, 1);
  const [d] = coverage(trace, [{ path: 'spec.md', text: 'zero\nalpha\nbeta\ngamma\ndelta\n' }]);
  assert.deepEqual(d.ranges, [{ from: 1, to: 1, state: 'never' }, { from: 2, to: 5, state: 'read' }]);
  assert.equal(d.pctMain, 80);
});

test('render: adapts readRanges wording for estimated/none and labels non-agent helper threads accurately', () => {
  const mkNode = (tag = '') => {
    const n = {
      tag, className: '', style: {}, dataset: {}, children: [], attrs: {}, _text: '',
      set textContent(v) { this._text = String(v); this.children = []; },
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      append(...kids) { this.children.push(...kids); },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener() {},
    };
    return n;
  };
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (t) => mkNode(t), createTextNode: (t) => ({ textContent: String(t) }) };
  try {
    const traceNone = {
      harness: 'other', capabilities: { readRanges: 'none' },
      threads: [
        { id: 'main-uuid', kind: 'main', start: '2026-01-01T00:00:00Z', end: '2026-01-01T00:00:10Z', models: ['m1'], spans: [] },
        { id: 'sub-uuid', kind: 'sub', parent: 'main-uuid', start: '2026-01-01T00:00:02Z', end: '2026-01-01T00:00:05Z', models: ['m2'],
          spans: [{ id: 'sub-uuid#0', thread: 'sub-uuid', kind: 'tool', name: 'exec', input: {}, output: 'not found', error: true, start: '2026-01-01T00:00:03Z', end: '2026-01-01T00:00:04Z', model: 'm2' }] },
      ],
    };
    const rootNone = mkNode('div');
    render(buildReport({ trace: traceNone, docs: [{ path: 'doc.md', text: 'a\nb\n' }] }), rootNone);
    const txtNone = rootNone.textContent;
    assert.match(txtNone, /coverage could not be measured/i);
    assert.ok(!/0% read by the model/i.test(txtNone), 'readRanges:none should not display a misleading 0% badge');
    assert.match(txtNone, /helper agent/, 'non-agent- subagent thread should still render as helper agent');

    const traceEst = {
      harness: 'codex', capabilities: { readRanges: 'estimated' },
      threads: [
        { id: 'cx-1', kind: 'main', start: '2026-01-01T00:00:00Z', end: '2026-01-01T00:00:10Z', models: ['m1'],
          spans: [{ id: 'cx-1#0', thread: 'cx-1', kind: 'tool', name: 'exec_command', input: { cmd: 'cat doc.md' }, output: 'a\nb\n', error: false, start: '2026-01-01T00:00:01Z', end: '2026-01-01T00:00:02Z', model: 'm1',
            read: { filePath: 'doc.md', startLine: 1, numLines: 2, totalLines: null, content: 'a\nb' } }] },
      ],
    };
    const rootEst = mkNode('div');
    render(buildReport({ trace: traceEst, docs: [{ path: 'doc.md', text: 'a\nb\n' }] }), rootEst);
    assert.match(rootEst.textContent, /100% estimated read by the model/i);
  } finally {
    globalThis.document = prevDoc;
  }
});
