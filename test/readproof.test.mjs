import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { makeDemo, MAIN_MODEL, CHECK_MODEL } from '../fixtures/make-demo.mjs';
import { buildTrace } from '../src/adapters/claude-code.js';
import { buildReport, summarize } from '../src/report.js';
import { splitClaims, codeCheck, judgePrompt, parseJudgeReply, applyJudge, labelsTemplate, agreement } from '../src/claims.js';
import { coverage } from '../src/coverage.js';
import { redactText } from '../src/redact.js';
import { estimatePdfPages } from '../src/pdf.js';
import { loadSession, loadDoc } from '../src/node/load.js';
import { toHtml, toLabelHtml } from '../src/node/html.js';
import { blindReport, buildLabelsOutput } from '../src/render/label-page.js';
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

test('label page: self-contained HTML has strict CSP with matching script hash and zero network or markup sinks', async () => {
  const { report } = await fresh();
  const html = toLabelHtml(report);
  assert.ok(!/(src|href)="https?:/.test(html), 'no external http(s) URLs');
  assert.ok(!/\bfetch\(|XMLHttpRequest|import\(/.test(html), 'no network calls or dynamic imports');
  assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(html), 'textContent-only DOM');
  assert.ok(!/url\(\s*['"]?https?:/i.test(html), 'no external CSS urls');

  const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(cspMatch, 'CSP meta tag must be present');
  const csp = cspMatch[1];
  for (const dir of ["default-src 'none'", "connect-src 'none'", "img-src 'none'", "base-uri 'none'", "form-action 'none'", "style-src 'unsafe-inline'"]) {
    assert.ok(csp.includes(dir), `CSP missing directive: ${dir}`);
  }
  const hashMatch = csp.match(/script-src 'sha256-([^']+)'/);
  assert.ok(hashMatch, 'CSP must pin inline script by sha256 hash');

  const scriptMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'inline module script must be present');
  assert.ok(!scriptMatch[1].includes('\r'), 'inline script uses LF line endings so browser CSP hash matches');
  const expectedHash = crypto.createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64');
  assert.equal(hashMatch[1], expectedHash, 'CSP sha256 hash must match exact inline script bytes');

  const labelSrc = fs.readFileSync(path.resolve('src/render/label-page.js'), 'utf8');
  assert.ok(!/from\s+['"]node:/.test(labelSrc), 'src/render/label-page.js imports nothing from Node');
});

test('label page: strictly blinds judge answers, code verdicts, reasons, and flags while preserving docs and statements', async () => {
  const { report } = await fresh();
  applyJudge(
    report.claims,
    report.documents,
    report.claims.map((c) => ({
      id: c.id,
      verdict: 'not_supported',
      reason: 'UNIQUE_JUDGE_REASON_MARKER_98765',
      doc: 'lease.md',
      from: 40,
      to: 40,
    })),
    'secret-judge-xyz',
  );
  report.judge = 'secret-judge-xyz';
  summarize(report);

  const html = toLabelHtml(report);
  for (const leak of [
    'secret-judge-xyz',
    'UNIQUE_JUDGE_REASON_MARKER_98765',
    'The quoted words are not anywhere',
    'does not appear in the document',
    'decidedBy',
    'supported_unread',
    'unread_part',
  ]) {
    assert.ok(!html.includes(leak), `blinded HTML leaked forbidden string: ${leak}`);
  }

  const dataMatch = html.match(/atob\("([A-Za-z0-9+/=]+)"\)/);
  assert.ok(dataMatch, 'embedded gzipped payload must be present');
  const payload = JSON.parse(zlib.gunzipSync(Buffer.from(dataMatch[1], 'base64')).toString('utf8'));

  assert.deepEqual(Object.keys(payload).sort(), ['claims', 'documents', 'title']);
  assert.equal(payload.documents.length, 1);
  assert.deepEqual(Object.keys(payload.documents[0]).sort(), ['lines', 'name', 'unit']);
  assert.equal(payload.documents[0].name, 'lease.md');
  assert.equal(payload.documents[0].unit, 'line');
  assert.equal(payload.documents[0].lines.length, 290);
  assert.ok(payload.documents[0].lines[39].includes('60 days written notice'));

  assert.equal(payload.claims.length, report.claims.length);
  for (let i = 0; i < report.claims.length; i++) {
    assert.deepEqual(Object.keys(payload.claims[i]).sort(), ['id', 'text']);
    assert.equal(payload.claims[i].id, report.claims[i].id);
    assert.equal(payload.claims[i].text, report.claims[i].text);
  }
});

test('label page: blindReport handles missing docs and PDFs without extracted text', () => {
  const empty = blindReport({ title: 'No docs', documents: [], claims: [{ id: 'c1', text: 'A statement here.', verdict: 'supported', reason: 'secret' }] });
  assert.deepEqual(empty.documents, []);
  assert.deepEqual(empty.claims, [{ id: 'c1', text: 'A statement here.' }]);

  const pdf = blindReport({
    title: 'PDF doc',
    documents: [{ name: 'contract.pdf', unit: 'page', kind: 'pdf', lines: null, total: 8, pctMain: 25 }],
    claims: [{ id: 'c1', text: 'Page 2 says yes.', verdict: 'cant_tell', flags: ['hint'] }],
  });
  assert.deepEqual(pdf.documents, [{ name: 'contract.pdf', unit: 'page', lines: null }]);
  assert.deepEqual(pdf.claims, [{ id: 'c1', text: 'Page 2 says yes.' }]);
});

test('label page: refuses to build labels.json when any statement is unlabelled, and valid output works with agreement()', async () => {
  const { report } = await fresh();
  applyJudge(
    report.claims,
    report.documents,
    report.claims.map((c) => ({ id: c.id, verdict: 'supported', reason: 'r', doc: 'lease.md', from: 40, to: 40 })),
    'easy',
  );
  const payload = blindReport(report);

  const partial = new Map();
  partial.set(payload.claims[0].id, 'supported');
  const refused = buildLabelsOutput(payload, partial);
  assert.equal(refused.ok, false);
  assert.equal(refused.missing.length, payload.claims.length - 1);
  assert.equal(refused.missing[0].index, 1);
  assert.equal(refused.missing[0].id, payload.claims[1].id);
  assert.match(refused.error, /still needs? a label/);

  const invalid = new Map(payload.claims.map((c) => [c.id, 'supported']));
  invalid.set(payload.claims[2].id, 'bogus');
  const refusedInvalid = buildLabelsOutput(payload, invalid);
  assert.equal(refusedInvalid.ok, false);
  assert.deepEqual(refusedInvalid.missing, [{ index: 2, id: payload.claims[2].id }]);

  const complete = new Map(
    payload.claims.map((c) => [
      c.id,
      /Pets/.test(c.text) ? 'not_supported' : /notice period/.test(c.text) ? 'supported' : 'cant_tell',
    ]),
  );
  const built = buildLabelsOutput(payload, complete, '2026-12-07T12:00:00.000Z');
  assert.equal(built.ok, true);
  assert.equal(built.data.labelledAt, '2026-12-07T12:00:00.000Z');
  assert.deepEqual(built.data.docs, ['lease.md']);
  assert.equal(built.data.labels.length, payload.claims.length);

  const agr = agreement([{ report, labels: built.data }]);
  assert.equal(agr.easy.total, 3);
  assert.equal(agr.easy.agree, 1);
  assert.equal(agr.easy.dangerous.length, 1);
  assert.match(agr.easy.dangerous[0], /Pets/);
});

test('cli: readproof labels writes HTML for --out *.html or --html and keeps JSON backward-compatible', async () => {
  const { report } = await fresh();
  applyJudge(
    report.claims,
    report.documents,
    report.claims.map((c) => ({ id: c.id, verdict: 'not_supported', reason: 'CLI_JUDGE_SECRET', doc: 'lease.md', from: 40, to: 40 })),
    'cli-judge',
  );
  report.judge = 'cli-judge';
  summarize(report);
  const repPath = path.join(dir, 'labels-report.json');
  fs.writeFileSync(repPath, JSON.stringify(report));

  const htmlOut = path.join(dir, 'sheet.html');
  const rHtml = spawnSync(process.execPath, ['bin/readproof.mjs', 'labels', repPath, '--out', htmlOut], { encoding: 'utf8' });
  assert.equal(rHtml.status, 0, rHtml.stderr);
  const html = fs.readFileSync(htmlOut, 'utf8');
  assert.match(html, /^<!doctype html>/i);
  assert.ok(html.includes('Content-Security-Policy'));
  assert.ok(!html.includes('CLI_JUDGE_SECRET'));
  assert.ok(!html.includes('cli-judge'));

  const htmlFlagOut = path.join(dir, 'flag-sheet.out');
  const rFlag = spawnSync(process.execPath, ['bin/readproof.mjs', 'labels', repPath, '--html', '--out', htmlFlagOut], { encoding: 'utf8' });
  assert.equal(rFlag.status, 0, rFlag.stderr);
  assert.match(fs.readFileSync(htmlFlagOut, 'utf8'), /^<!doctype html>/i);

  const defaultHtmlDir = path.join(dir, 'default-html');
  fs.mkdirSync(defaultHtmlDir, { recursive: true });
  const rDefaultHtml = spawnSync(process.execPath, [path.resolve('bin/readproof.mjs'), 'labels', repPath, '--html'], { cwd: defaultHtmlDir, encoding: 'utf8' });
  assert.equal(rDefaultHtml.status, 0, rDefaultHtml.stderr);
  assert.match(fs.readFileSync(path.join(defaultHtmlDir, 'labels.html'), 'utf8'), /^<!doctype html>/i);

  const jsonOut = path.join(dir, 'sheet.json');
  const rJson = spawnSync(process.execPath, ['bin/readproof.mjs', 'labels', repPath, '--out', jsonOut], { encoding: 'utf8' });
  assert.equal(rJson.status, 0, rJson.stderr);
  const parsed = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
  assert.equal(parsed.labels.length, report.claims.length);
  assert.ok(parsed.labels.every((l) => l.label === ''));
});
