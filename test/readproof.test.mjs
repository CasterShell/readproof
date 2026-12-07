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
import { coverage, parsePages } from '../src/coverage.js';
import { redactText } from '../src/redact.js';
import { estimatePdfPages } from '../src/pdf.js';
import { loadSession, loadDoc } from '../src/node/load.js';
import { toHtml } from '../src/node/html.js';
import { runJudge, resolveCommand } from '../src/node/judge.js';
import { render } from '../src/render/page.js';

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

/** Build a tiny valid PDF 1.4 document with one Helvetica text line per page. */
function makeInventedPdf(pageTexts) {
  const esc = (s) => String(s).replace(/([\\()])/g, '\\$1');
  const objs = [];
  const kids = pageTexts.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageTexts.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pageTexts.forEach((t, i) => {
    const stream = t ? `BT /F1 12 Tf 72 720 Td (${esc(t)}) Tj ET` : '';
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('pdf coverage: parsePages rejects page 0 and empty specs; RANK and pctMain stay accurate', () => {
  assert.equal(parsePages(''), null);
  assert.equal(parsePages('   '), null);
  assert.equal(parsePages('0'), null);
  assert.equal(parsePages('0-2'), null);
  assert.equal(parsePages('5-2'), null);
  assert.deepEqual([...parsePages('0, 2-3')], [2, 3]);

  const row = (o) => JSON.stringify({ sessionId: 's', ...o });
  // Main model reads pages 1-2, then a helper reads the whole PDF: helper must NOT downgrade pages 1-2 from 'read'.
  const mainText = [
    row({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/d/spec.pdf', pages: '1-2' } }] } }),
    row({ type: 'user', timestamp: '2026-01-01T00:00:02Z', toolUseResult: { type: 'pdf', file: { filePath: '/d/spec.pdf' } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'ok' }] } }),
    row({ type: 'assistant', timestamp: '2026-01-01T00:00:03Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'r0', name: 'Read', input: { file_path: '/d/spec.pdf', pages: '0' } }] } }),
    row({ type: 'user', timestamp: '2026-01-01T00:00:04Z', toolUseResult: { type: 'pdf', file: { filePath: '/d/spec.pdf' } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r0', content: 'ok' }] } }),
  ].join('\n');
  const subText = [
    row({ type: 'assistant', agentId: 'h1', timestamp: '2026-01-01T00:00:05Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'h1', name: 'Read', input: { file_path: '/d/spec.pdf' } }] } }),
    row({ type: 'user', agentId: 'h1', timestamp: '2026-01-01T00:00:06Z', toolUseResult: { type: 'pdf', file: { filePath: '/d/spec.pdf' } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'h1', content: 'ok' }] } }),
  ].join('\n');
  const trace = buildTrace([{ path: 's.jsonl', text: mainText }, { path: 'subagents/agent-h1.jsonl', text: subText }]);
  const [d] = coverage(trace, [{ path: 'spec.pdf', pages: 4 }]);
  assert.deepEqual(d.ranges, [{ from: 1, to: 2, state: 'read' }, { from: 3, to: 4, state: 'helper' }]);
  assert.equal(d.pctMain, 50);
  assert.equal(d.pctLoaded, 100);

  // Without PDF file (total == null), a helper whole-PDF read must NOT report pctMain === 100.
  const helperOnlyTrace = buildTrace([{ path: 'subagents/agent-h1.jsonl', text: subText }]);
  const [dNoTotal] = coverage(helperOnlyTrace);
  assert.equal(dNoTotal.total, null);
  assert.equal(dNoTotal.pctMain, 0);
  assert.equal(dNoTotal.pctLoaded, 100);
});

test('pdf claims: per-page quotes, page refs, judge prompt, and scanned-PDF guard', () => {
  const pageTexts = [
    'Either party may terminate this agreement with thirty days written notice.',
    'The security deposit equals two months of standard rent.',
    'Late fees apply after seven calendar days without payment.',
  ];
  const row = (o) => JSON.stringify({ sessionId: 's', ...o });
  const answer = [
    'The contract says "Either party may terminate this agreement with thirty days written notice."',
    'It also says "Late fees apply after seven calendar days without payment."',
    'It requires "The tenant must repaint every ceiling before moving out."',
    'Page 3 lists the penalty schedule in full.',
    'The deposit is equal to two months of rent.',
  ].join(' ');
  const sessionText = [
    row({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'p1', name: 'Read', input: { file_path: '/d/contract.pdf', pages: '1-2' } }] } }),
    row({ type: 'user', timestamp: '2026-01-01T00:00:02Z', toolUseResult: { type: 'pdf', file: { filePath: '/d/contract.pdf', base64: 'JVBERi0=', originalSize: 512 } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p1', content: [{ type: 'text', text: 'Read pages 1-2' }] }] } }),
    row({ type: 'assistant', timestamp: '2026-01-01T00:00:03Z', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: answer }] } }),
  ].join('\n');
  const trace = buildTrace([{ path: 's.jsonl', text: sessionText }]);

  // 1. Extracted per-page text: real quote on read page -> supported, unread page -> supported_unread, invented -> not_supported, page ref -> unread_part
  const report = buildReport({ trace, docs: [{ path: 'contract.pdf', pageCount: 3, pages: pageTexts }] });
  const qRead = claim(report, /thirty days written notice/);
  const qUnread = claim(report, /seven calendar days/);
  const qInvented = claim(report, /repaint every ceiling/);
  const refUnread = claim(report, /Page 3 lists/);
  const openClaim = claim(report, /deposit is equal/);

  assert.equal(qRead.verdict, 'supported');
  assert.deepEqual(qRead.evidence, { doc: 'contract.pdf', from: 1, to: 1 });
  assert.match(qRead.reason, /page 1/);
  assert.equal(qUnread.verdict, 'supported_unread');
  assert.deepEqual(qUnread.evidence, { doc: 'contract.pdf', from: 3, to: 3 });
  assert.match(qUnread.reason, /page 3/);
  assert.equal(qInvented.verdict, 'not_supported');
  assert.equal(refUnread.verdict, 'unread_part');
  assert.deepEqual(refUnread.evidence, { doc: 'contract.pdf', from: 3, to: 3 });
  assert.equal(openClaim.verdict, 'not_checked');

  // Judge prompt receives PDF pages and applyJudge decides read/unread by page
  const { prompt, ids } = judgePrompt(report.claims, report.documents);
  assert.deepEqual(ids, [openClaim.id]);
  assert.match(prompt, /DOCUMENT: contract\.pdf \(3 pages\)/);
  assert.match(prompt, /Page 2/);
  assert.match(prompt, /security deposit equals two months/);
  applyJudge(report.claims, report.documents, [{ id: openClaim.id, verdict: 'supported', reason: 'Page 2 states it.', doc: 'contract.pdf', from: 2, to: 2 }], 'fake');
  assert.equal(openClaim.verdict, 'supported');
  assert.deepEqual(openClaim.evidence, { doc: 'contract.pdf', from: 2, to: 2 });

  // Judge naming an unread page turns into supported_unread
  const rUnreadJudge = buildReport({ trace, docs: [{ path: 'contract.pdf', pageCount: 3, pages: pageTexts }] });
  const open2 = claim(rUnreadJudge, /deposit is equal/);
  applyJudge(rUnreadJudge.claims, rUnreadJudge.documents, [{ id: open2.id, verdict: 'supported', reason: 'Page 3.', doc: 'contract.pdf', from: 3, to: 3 }], 'fake');
  assert.equal(open2.verdict, 'supported_unread');

  // 2. Scanned/image-only PDF (all pages empty/whitespace): NEVER mark quotes not_supported, and record notChecked note
  const scanned = buildReport({ trace, docs: [{ path: 'contract.pdf', pageCount: 3, pages: ['', '   ', '\n'] }] });
  assert.equal(scanned.documents[0].total, 3);
  assert.equal(scanned.documents[0].pctMain, 67);
  assert.notEqual(claim(scanned, /repaint every ceiling/).verdict, 'not_supported');
  assert.notEqual(claim(scanned, /thirty days written notice/).verdict, 'not_supported');
  assert.ok(scanned.notChecked.some((n) => /scanned|no text/i.test(n)));
  // Direct codeCheck with empty PDF pages is also guarded
  assert.notEqual(codeCheck('It says "Either party may terminate this agreement with thirty days written notice."', [{ kind: 'pdf', unit: 'page', name: 'scan.pdf', total: 2, lines: ['', '  '], ranges: [{ from: 1, to: 2, state: 'read' }] }]).verdict, 'not_supported');

  // 3. PDF without extracted text (e.g. pdfjs-dist not installed or browser mode): records notChecked note
  const noText = buildReport({ trace, docs: [{ path: 'contract.pdf', pages: 3 }] });
  assert.notEqual(claim(noText, /repaint every ceiling/).verdict, 'not_supported');
  assert.ok(noText.notChecked.some((n) => /Text was not extracted from contract\.pdf/i.test(n)));
});

test('pdf loadDoc: extracts per-page text via pdfjs, destroys pdf in finally, and distinguishes missing pdfjs from parse errors', async () => {
  const pageTexts = [
    'Either party may terminate this agreement with thirty days written notice.',
    'The security deposit equals two months of standard rent.',
    'Late fees apply after seven calendar days without payment.',
  ];
  const pdfPath = path.join(dir, 'invented-3page.pdf');
  fs.writeFileSync(pdfPath, makeInventedPdf(pageTexts));
  assert.equal(estimatePdfPages(new Uint8Array(fs.readFileSync(pdfPath))), 3);

  // 1. Direct loadDoc on the invented PDF (either real pdfjs-dist if installed, or clean fallback with exact estimate)
  const direct = await loadDoc(pdfPath);
  assert.equal(direct.pageCount ?? direct.pages, 3);
  if (Array.isArray(direct.pages)) {
    assert.equal(direct.pages.length, 3);
    assert.match(direct.pages[0], /thirty days written notice/);
    assert.match(direct.pages[2], /seven calendar days/);
  } else {
    assert.match(direct.note, /pdfjs-dist/i);
  }

  // 2. Injected pdfjs path: extracts per-page text + exact pageCount and always calls destroy()
  let destroyed = 0;
  const fakePdfjs = {
    getDocument() {
      return {
        promise: Promise.resolve({
          numPages: 3,
          async getPage(n) {
            return {
              async getTextContent() { return { items: [{ str: pageTexts[n - 1], hasEOL: true }] }; },
            };
          },
          async destroy() { destroyed++; },
        }),
      };
    },
  };
  const extracted = await loadDoc(pdfPath, { pdfjs: fakePdfjs });
  assert.equal(extracted.pageCount, 3);
  assert.deepEqual(extracted.pages, pageTexts);
  assert.equal(destroyed, 1);

  // 3. Parse/extraction error mid-way: destroy() still runs in finally, and note does NOT say "Install pdfjs-dist"
  let destroyedOnErr = 0;
  const brokenPdfjs = {
    getDocument() {
      return {
        promise: Promise.resolve({
          numPages: 3,
          async getPage() { throw new Error('corrupt xref stream'); },
          async destroy() { destroyedOnErr++; },
        }),
      };
    },
  };
  const failed = await loadDoc(pdfPath, { pdfjs: brokenPdfjs });
  assert.equal(destroyedOnErr, 1);
  assert.equal(failed.pageCount, 3);
  assert.match(failed.note, /corrupt xref stream/);
  assert.doesNotMatch(failed.note, /Install pdfjs-dist/i);
});

test('pdf adapter and render: adapter reads toolUseResult PDF metadata and page.js labels evidence as page/pages', () => {
  const row = (o) => JSON.stringify({ sessionId: 's', ...o });
  const text = [
    row({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/d/doc-no-ext', pages: '1-2' } }] } }),
    row({ type: 'user', timestamp: '2026-01-01T00:00:02Z', toolUseResult: { type: 'pdf', file: { filePath: '/d/contract.pdf', base64: 'JVBERi0=', originalSize: 100 } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } }),
    row({ type: 'assistant', timestamp: '2026-01-01T00:00:03Z', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'It states "Either party may terminate this agreement with thirty days written notice." Page 3 explains renewal.' }] } }),
  ].join('\n');
  const trace = buildTrace([{ path: 's.jsonl', text }]);
  const readSpan = trace.threads[0].spans.find((s) => s.read);
  assert.equal(readSpan.read.pdf, true);
  assert.equal(readSpan.read.filePath, '/d/contract.pdf');
  assert.equal(readSpan.read.pages, '1-2');

  const report = buildReport({
    trace,
    docs: [{ path: 'contract.pdf', pageCount: 3, pages: ['Either party may terminate this agreement with thirty days written notice.', 'Second page.', 'Third page.'] }],
  });

  // Minimal DOM mock to verify page.js uses textContent and says "page" (not "line") for PDF evidence
  const makeNode = (tag) => {
    const n = { tag, className: '', textContent: '', children: [], dataset: {}, style: {}, attrs: {}, listeners: {},
      append(...kids) { this.children.push(...kids); },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
    };
    return n;
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: makeNode,
    createTextNode: (t) => ({ textContent: t, children: [] }),
    getElementById: () => null,
  };
  try {
    const root = makeNode('div');
    render(report, root);
    const links = [];
    (function walk(n) {
      if (n.tag === 'a' && n.className === 'jump') links.push(n.textContent);
      for (const c of n.children || []) walk(c);
    })(root);
    assert.ok(links.length >= 2);
    assert.ok(links.every((t) => /\bpage\s+\d/.test(t)), `expected page link, got: ${links.join('; ')}`);
    assert.ok(links.every((t) => !/\bline\b/.test(t)), `unexpected "line" in PDF link: ${links.join('; ')}`);
  } finally {
    globalThis.document = prevDoc;
  }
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
