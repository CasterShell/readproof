import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeDemo, MAIN_MODEL, CHECK_MODEL } from '../fixtures/make-demo.mjs';
import { buildTrace } from '../src/adapters/claude-code.js';
import { buildReport, summarize } from '../src/report.js';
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

const shellTrace = (steps, cwd = '') => {
  const rows = [];
  let sec = 1;
  const ts = () => `2026-01-01T00:00:${String(sec++).padStart(2, '0')}Z`;
  steps.forEach((st, i) => {
    const id = `t${i}`;
    rows.push(JSON.stringify({
      type: 'assistant', sessionId: 's', ...(cwd ? { cwd } : {}), timestamp: ts(),
      message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id, name: st.tool || 'Bash', input: { command: st.command } }] },
    }));
    rows.push(JSON.stringify({
      type: 'user', sessionId: 's', ...(cwd ? { cwd } : {}), timestamp: ts(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: st.output ?? '', ...(st.error ? { is_error: true } : {}) }] },
    }));
  });
  return buildTrace([{ path: 's.jsonl', text: rows.join('\n') }]);
};

const tenLines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1} of the agreement.`).join('\n');

test('shell reads: cat, type, and Get-Content count whole-file reads and mark them as inferred', () => {
  for (const [tool, command] of [
    ['Bash', 'cat lease.md'],
    ['Bash', 'type lease.md'],
    ['PowerShell', 'Get-Content lease.md'],
    ['PowerShell', 'gc "C:\\docs\\lease.md"'],
  ]) {
    const trace = shellTrace([{ tool, command, output: tenLines }]);
    const report = buildReport({ trace, docs: [{ path: 'lease.md', text: tenLines }] });
    const d = report.documents[0];
    assert.equal(d.pctMain, 100, command);
    assert.deepEqual(d.ranges, [{ from: 1, to: 10, state: 'read' }], command);
    assert.equal(d.reads.length, 1, command);
    assert.equal(d.reads[0].basis, 'inferred', command);
    assert.equal(d.reads[0].via, 'shell', command);
    assert.ok(d.notes.some((n) => /worked out from shell command/i.test(n)), command);
    assert.match(report.summary.read, /worked out from shell command/i, command);
    assert.ok(report.notChecked.some((n) => /worked out from shell command/i.test(n)), command);
    assert.deepEqual(report.stats.shellTouches, [], `${command} should not stay in unrecognised shellTouches`);
  }
});

test('shell reads: head, tail (+N and -n N), sed -n, and Get-Content line ranges count exact slices', () => {
  const slice = (a, b) => tenLines.split('\n').slice(a - 1, b).join('\n');
  const cases = [
    ['Bash', 'head -n 3 lease.md', slice(1, 3), 1, 3],
    ['Bash', 'head -4 lease.md', slice(1, 4), 1, 4],
    ['Bash', 'head lease.md', tenLines, 1, 10],
    ['Bash', 'tail -n +8 lease.md', slice(8, 10), 8, 10],
    ['Bash', 'tail -n 2 lease.md', slice(9, 10), 9, 10],
    ['Bash', "sed -n '4,6p' lease.md", slice(4, 6), 4, 6],
    ['Bash', "sed -n '5p' lease.md", slice(5, 5), 5, 5],
    ['PowerShell', 'Get-Content lease.md -TotalCount 3', slice(1, 3), 1, 3],
    ['PowerShell', 'Get-Content lease.md -Head 2', slice(1, 2), 1, 2],
    ['PowerShell', 'Get-Content lease.md -First 4', slice(1, 4), 1, 4],
    ['PowerShell', 'Get-Content lease.md -Tail 3', slice(8, 10), 8, 10],
    ['PowerShell', '(Get-Content lease.md)[2..4]', slice(3, 5), 3, 5],
    ['PowerShell', 'Get-Content lease.md | Select-Object -Skip 2 -First 3', slice(3, 5), 3, 5],
  ];
  for (const [tool, command, output, from, to] of cases) {
    const trace = shellTrace([{ tool, command, output }]);
    const report = buildReport({ trace, docs: [{ path: 'lease.md', text: tenLines }] });
    const d = report.documents[0];
    assert.equal(d.reads.length, 1, command);
    assert.equal(d.reads[0].from, from, command);
    assert.equal(d.reads[0].to, to, command);
    assert.equal(d.reads[0].basis, 'inferred', command);
    assert.equal(d.reads[0].via, 'shell', command);
    assert.equal(d.counts.read, to - from + 1, command);
  }
});

test('shell reads: tail -n N without a known total does not invent line numbers', () => {
  const trace = shellTrace([{ tool: 'Bash', command: 'tail -n 2 lease.md', output: 'Line 9 of the agreement.\nLine 10 of the agreement.' }]);
  const report = buildReport({ trace });
  const d = report.documents[0];
  assert.equal(d.totalKnown, false);
  assert.equal(d.counts.read, 0);
  assert.equal(d.reads.length, 1);
  assert.equal(d.reads[0].from, undefined);
  assert.ok(d.notes.some((n) => /full length/i.test(n)));
});

test('shell reads: unsafe, piped, multi-file, failed, empty, persisted, or mention-only commands never count', () => {
  const rejected = [
    { command: 'ls lease.md', output: 'lease.md' },
    { command: 'wc -l lease.md', output: '10 lease.md' },
    { command: 'echo lease.md', output: 'lease.md' },
    { command: 'git status lease.md', output: 'On branch main' },
    { command: 'cat lease.md | grep agreement', output: 'Line 1 of the agreement.' },
    { command: 'cat lease.md | wc -l', output: '10' },
    { command: 'cat lease.md > copy.md', output: tenLines },
    { command: 'cat lease.md && echo done', output: tenLines },
    { command: 'cat lease.md other.md', output: tenLines },
    { command: 'head -c 20 lease.md', output: 'Line 1 of the agreem' },
    { command: 'tail -c 20 lease.md', output: 'e 10 of the agreemen' },
    { command: 'head -n 2 lease.md', output: tenLines }, // output has 10 lines, contradicts head -n 2
    { command: 'cat lease.md', output: 'cat: lease.md: No such file or directory', error: true },
    { command: 'cat lease.md', output: '' },
    { command: 'cat lease.md', output: '<persisted-output>\nOutput too large. Saved to: out.txt' },
  ];
  for (const step of rejected) {
    const trace = shellTrace([step]);
    const report = buildReport({ trace, docs: [{ path: 'lease.md', text: tenLines }] });
    const d = report.documents[0];
    assert.equal(d.reads.length, 0, `${step.command} must not count as a read`);
    assert.equal(d.pctMain, 0, `${step.command} must leave coverage at 0%`);
    assert.equal(report.stats.shellTouches.length, 1, `${step.command} must remain in shellTouches`);
    assert.ok(report.notChecked.some((n) => /lease\.md/.test(n) && /not counted as coverage/i.test(n)), `${step.command} must appear in notChecked`);
  }
});

test('shell reads: deduplicates recognised reads from shellTouches while keeping unrecognised ones in notChecked', () => {
  const trace = shellTrace([
    { command: 'head -n 4 lease.md', output: tenLines.split('\n').slice(0, 4).join('\n') },
    { command: 'cat lease.md | grep agreement', output: 'Line 1 of the agreement.' },
  ]);
  const report = buildReport({ trace, docs: [{ path: 'lease.md', text: tenLines }] });
  const d = report.documents[0];
  assert.equal(d.pctMain, 40);
  assert.deepEqual(report.stats.shellTouches, [{ name: 'lease.md', n: 1 }]);
  assert.ok(report.notChecked.some((n) => /1 .*shell or web step mentioned lease\.md/i.test(n)));
  assert.ok(report.notChecked.some((n) => /worked out from shell command/i.test(n)));
  const html = toHtml(report);
  assert.ok(html.includes('worked out from a shell command'));
});

test('shell reads: extra edge cases (sed $p/q, tail with Read total, cwd join, unix type builtin, pdf rejection)', () => {
  const slice = (a, b) => tenLines.split('\n').slice(a - 1, b).join('\n');
  // sed -n '8,$p' and sed -n '1,3p;3q'
  const t1 = shellTrace([
    { command: "sed -n '1,3p;3q' lease.md", output: slice(1, 3) },
    { command: "sed -n '8,$p' lease.md", output: slice(8, 10) },
  ]);
  const [d1] = coverage(t1, [{ path: 'lease.md', text: tenLines }]);
  assert.deepEqual(d1.ranges, [{ from: 1, to: 3, state: 'read' }, { from: 4, to: 7, state: 'never' }, { from: 8, to: 10, state: 'read' }]);

  // tail -n 2 resolves using totalLines from an earlier Read step even without --doc, and cwd joins relative paths
  const line = (o) => JSON.stringify({ sessionId: 's', cwd: '/docs', ...o });
  const mixedText = [
    line({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/docs/lease.md', limit: 2 } }] } }),
    line({ type: 'user', timestamp: '2026-01-01T00:00:02Z', toolUseResult: { type: 'text', file: { filePath: '/docs/lease.md', content: slice(1, 2), numLines: 2, startLine: 1, totalLines: 10 } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: '1\tLine 1 of the agreement.\n2\tLine 2 of the agreement.' }] } }),
    line({ type: 'assistant', timestamp: '2026-01-01T00:00:03Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'tail -n 2 ./lease.md' } }] } }),
    line({ type: 'user', timestamp: '2026-01-01T00:00:04Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: slice(9, 10) }] } }),
  ].join('\n');
  const mixedReport = buildReport({ trace: buildTrace([{ path: 's.jsonl', text: mixedText }]) });
  assert.equal(mixedReport.documents.length, 1);
  const d2 = mixedReport.documents[0];
  assert.equal(d2.pctMain, 40);
  assert.deepEqual(d2.ranges, [{ from: 1, to: 2, state: 'read' }, { from: 3, to: 8, state: 'never' }, { from: 9, to: 10, state: 'read' }]);
  assert.equal(d2.reads[0].basis, 'recorded');
  assert.equal(d2.reads[1].basis, 'inferred');
  assert.equal(d2.reads[1].via, 'shell');
  assert.match(mixedReport.summary.read, /Part of this coverage was worked out from shell commands/);

  // Unix `type` builtin output and binary PDF shell cat must never count
  const t3 = shellTrace([
    { command: 'type ls', output: 'ls is /usr/bin/ls' },
    { command: 'cat report.pdf', output: '%PDF-1.4\nbinary stuff' },
    { command: 'cat lease.md; echo hi', output: tenLines },
    { command: 'cat $(echo lease.md)', output: tenLines },
    { command: "sed '1,3p' lease.md", output: slice(1, 3) },
    { command: 'Get-Content lease.md -Raw | Select-Object -First 3', output: slice(1, 3) },
  ]);
  assert.equal(coverage(t3).length, 0);
});
