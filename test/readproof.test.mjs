import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeDemo, MAIN_MODEL, CHECK_MODEL } from '../fixtures/make-demo.mjs';
import { makeCodexDemo, CODEX_MAIN_MODEL, CODEX_CHECK_MODEL } from '../fixtures/make-codex-demo.mjs';
import { buildTrace } from '../src/adapters/claude-code.js';
import { buildTrace as buildCodexTrace } from '../src/adapters/codex.js';
import { detectAdapter, parseSession } from '../src/adapters/index.js';
import { buildReport, summarize } from '../src/report.js';
import { splitClaims, codeCheck, judgePrompt, parseJudgeReply, applyJudge, labelsTemplate, agreement } from '../src/claims.js';
import { render } from '../src/render/page.js';
import { coverage, parsePages } from '../src/coverage.js';
import { redactText, redactDeep, redactLines } from '../src/redact.js';
import { estimatePdfPages } from '../src/pdf.js';
import { loadSession, loadDoc, discoverSessions } from '../src/node/load.js';
import { toHtml, toLabelHtml } from '../src/node/html.js';
import { blindReport, buildLabelsOutput } from '../src/render/label-page.js';
import * as judgeMod from '../src/node/judge.js';
const { runJudge, resolveCommand, BUILTIN_JUDGES } = judgeMod;

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const fakeJudge = path.join(root, 'fixtures', 'fake-judge.mjs');
const cli = path.join(root, 'bin', 'readproof.mjs');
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
  assert.equal(report.claims.length, 8);
  assert.equal(claim(report, /repaint/).verdict, 'not_supported');
  assert.equal(claim(report, /repaint/).decidedBy, 'code');
  const real = claim(report, /"Either party/);
  assert.equal(real.verdict, 'supported'); assert.deepEqual(real.evidence, { doc: 'lease.md', from: 40, to: 40 });
  assert.equal(claim(report, /Lines 265-275/).verdict, 'unread_part');
  assert.equal(claim(report, /Pets/).verdict, 'not_checked');
  assert.ok(claim(report, /Pets/).flags.some((f) => /300/.test(f)), 'a number missing from the document is flagged, not judged');
  const fileClaims = report.claims.filter((c) => c.source?.kind === 'file');
  assert.equal(fileClaims.length, 1);
  assert.equal(fileClaims[0].source.file, 'summary.md');
  assert.match(fileClaims[0].text, /Fees: late fee, cleaning fee/);
  assert.ok(report.proof[fileClaims[0].span]);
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
  assert.equal(ids.length, 4);
  assert.ok(!prompt.split('=== STATEMENTS ===')[1].includes('repaint'));
  const r = spawnSync(process.execPath, [fakeJudge], { input: prompt, encoding: 'utf8' });
  applyJudge(report.claims, report.documents, parseJudgeReply(r.stdout), 'fake');
  report.judge = 'fake'; summarize(report);
  assert.equal(claim(report, /notice period is 60/).verdict, 'supported');
  assert.equal(claim(report, /Pets/).verdict, 'not_supported');
  assert.equal(claim(report, /Pets/).decidedBy, 'judge:fake');
  assert.equal(claim(report, /repaint/).decidedBy, 'code');
  assert.match(report.summary.said, /^2 of 8 statements are not supported/);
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

test('judge: parseJudgeReply unwraps Claude { result } and Gemini { response } JSON envelopes', () => {
  const payload = JSON.stringify([{ id: 'c1', verdict: 'supported', reason: 'stated', doc: 'a.md', from: 1, to: 2 }]);
  const claude = parseJudgeReply(JSON.stringify({ result: payload }));
  assert.equal(claude?.length, 1);
  assert.equal(claude[0].verdict, 'supported');
  const gemini = parseJudgeReply(JSON.stringify({ response: payload, stats: { tokenUsage: { totalTokens: 10 } } }));
  assert.equal(gemini?.length, 1);
  assert.equal(gemini[0].verdict, 'supported');
});

test('judge runner: the prompt never reaches a shell, and unsafe arguments are refused', () => {
  const shim = path.join(dir, 'shim.cmd');
  const mark = path.join(dir, 'pwned.txt');
  fs.writeFileSync(shim, '@echo off\r\nmore\r\n');
  const evil = `x" & echo hacked> "${mark}" & rem %PATH%`;
  const a = runJudge({ name: 'j', cmd: [shim, '{prompt}'] }, evil, { platform: 'win32' });
  assert.equal(a.ok, false); assert.match(a.error, /standard input/);
  const b = runJudge({ name: 'j', cmd: [shim, '--note', 'say "hi"'] }, 'p', { platform: 'win32' });
  assert.equal(b.ok, false); assert.match(b.error, /not safe/);
  const c = runJudge({ name: 'j', cmd: [shim], model: '%COMSPEC%' }, 'p', { platform: 'win32' });
  assert.equal(c.ok, false);
  // Batch-file shell handling is gated on win32 so POSIX never spawns /bin/sh for a .cmd filename.
  const posix = runJudge({ name: 'j', cmd: [shim, '{prompt}'] }, 'p', { platform: 'linux' });
  assert.doesNotMatch(posix.error || '', /runs through a \.cmd or \.bat file/);
  if (process.platform === 'win32') {
    const d = runJudge({ name: 'j', cmd: [shim, '--tools', '', 'a & b | c'] }, evil);
    assert.equal(d.ok, true); assert.ok(d.stdout.includes(evil)); // came back as plain text, on standard input
    // Running a non-shim .cmd via stdin must not emit Node 24's [DEP0190] deprecation warning.
    const check = spawnSync(process.execPath, ['-e',
      `import { runJudge } from './src/node/judge.js'; const r = runJudge({ name: 'j', cmd: [${JSON.stringify(shim)}, '--tools', '', 'a & b | c'] }, 'hello'); if (!r.ok) process.exit(1);`],
      { cwd: root, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.doesNotMatch(check.stderr, /DEP0190/);
  }
  assert.equal(fs.existsSync(mark), false);
});

test('judge runner: unwraps standard npm .cmd shims to spawn Node directly without cmd.exe', () => {
  const npmBin = path.join(dir, 'npm-global');
  const pkgBin = path.join(npmBin, 'node_modules', '@example', 'fake-judge', 'bin');
  const outside = path.join(dir, 'outside.js');
  fs.mkdirSync(pkgBin, { recursive: true });
  const entry = path.join(pkgBin, 'cli.js');
  const echoCode = "let s=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',c=>s+=c); process.stdin.on('end',()=>process.stdout.write(JSON.stringify({argv:process.argv.slice(2),stdin:s})));";
  fs.writeFileSync(entry, echoCode);
  fs.writeFileSync(outside, echoCode);

  const makeNpmShim = (relTarget) => [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relTarget}" %*`,
    '',
  ].join('\r\n');

  const goodShim = path.join(npmBin, 'fake-judge.cmd');
  const classicShim = path.join(npmBin, 'classic-judge.cmd');
  const escapeShim = path.join(npmBin, 'escape.cmd');
  const pnpmShim = path.join(npmBin, 'pnpm-style.cmd');
  fs.writeFileSync(goodShim, makeNpmShim('node_modules\\@example\\fake-judge\\bin\\cli.js'));
  fs.writeFileSync(classicShim, [
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe" --no-deprecation "%~dp0\\node_modules\\@example\\fake-judge\\bin\\cli.js" %*',
    ') ELSE (',
    '  @SETLOCAL',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    '  node --no-deprecation "%~dp0\\node_modules\\@example\\fake-judge\\bin\\cli.js" %*',
    ')',
    '',
  ].join('\r\n'));
  fs.writeFileSync(escapeShim, makeNpmShim('..\\outside.js'));
  fs.writeFileSync(pnpmShim, '@ECHO off\r\nSET NODE_PATH=foo\r\nnode "%~dp0\\node_modules\\@example\\fake-judge\\bin\\cli.js" %*\r\n');

  assert.equal(typeof judgeMod.unwrapNpmCmdShim, 'function');
  const u = judgeMod.unwrapNpmCmdShim(goodShim, { platform: 'win32' });
  assert.ok(u);
  assert.deepEqual(u.prefixArgs, [entry]);
  const uc = judgeMod.unwrapNpmCmdShim(classicShim, { platform: 'win32' });
  assert.ok(uc);
  assert.deepEqual(uc.prefixArgs, ['--no-deprecation', entry]);
  assert.equal(judgeMod.unwrapNpmCmdShim(escapeShim, { platform: 'win32' }), null, 'path traversal outside shim dir is rejected');
  assert.equal(judgeMod.unwrapNpmCmdShim(pnpmShim, { platform: 'win32' }), null, 'non-standard shims are not unwrapped');

  const mark = path.join(dir, 'shim-pwned.txt');
  const evil = `x" & echo hacked> "${mark}" & rem %PATH% $& $$`;
  // Path-traversal shim is NOT unwrapped, so {prompt} is still refused on Windows.
  const refused = runJudge({ name: 'esc', cmd: [escapeShim, '{prompt}'] }, evil, { platform: 'win32' });
  assert.equal(refused.ok, false); assert.match(refused.error, /standard input/);

  // Direct Node execution: {prompt} with $& and $$ must not be corrupted by String.prototype.replace.
  const dollar = runJudge({ name: 'direct', cmd: [process.execPath, entry, '--p', '{prompt}'] }, 'total $& and $$50');
  assert.equal(dollar.ok, true, dollar.error);
  assert.deepEqual(JSON.parse(dollar.stdout).argv, ['--p', 'total $& and $$50']);

  if (process.platform === 'win32') {
    // Stdin via unwrapped npm shim: metacharacters pass verbatim, no cmd.exe.
    const rStdin = runJudge({ name: 'npm', cmd: [goodShim, '--mode', 'stdin'] }, evil);
    assert.equal(rStdin.ok, true, rStdin.error);
    assert.deepEqual(JSON.parse(rStdin.stdout), { argv: ['--mode', 'stdin'], stdin: evil });

    // Inline {prompt} via unwrapped npm shim: Node is spawned directly with shell:false so metacharacters are NOT evaluated.
    const rInline = runJudge({ name: 'npm', cmd: [goodShim, '--prompt', '{prompt}'] }, evil);
    assert.equal(rInline.ok, true, rInline.error);
    assert.deepEqual(JSON.parse(rInline.stdout), { argv: ['--prompt', evil], stdin: '' });
  }
  assert.equal(fs.existsSync(mark), false);
});

test('judge runner: a command is looked up on PATH only, never in the folder readproof is run from', { skip: process.platform !== 'win32' }, () => {
  const here = path.join(dir, 'here'), projBin = path.join(here, 'node_modules', '.bin'), good = path.join(dir, 'good');
  const dirClash = path.join(dir, 'dir-clash');
  for (const d of [projBin, good, path.join(dirClash, 'judge.exe')]) fs.mkdirSync(d, { recursive: true });
  for (const f of [path.join(here, 'judge.cmd'), path.join(projBin, 'judge.exe'), path.join(good, 'judge.cmd')]) fs.writeFileSync(f, '');
  const env = { PATH: ['.', here, projBin, 'bin', dirClash, good].join(';') };
  assert.equal(resolveCommand('judge', { env, cwd: here }), path.join(good, 'judge.cmd'));
  assert.equal(resolveCommand('judge', { env: { path: good }, cwd: here }), path.join(good, 'judge.cmd'));
  assert.equal(resolveCommand('judge', { env: { PATH: `.;${here}` }, cwd: here }), null);
  assert.equal(runJudge({ cmd: ['readproof-no-such-judge'] }, 'p').ok, false);

  // Running from %USERPROFILE% must still find global judges installed under %APPDATA%\npm or %USERPROFILE%\.local\bin.
  const home = path.join(dir, 'fake-home');
  const npmDir = path.join(home, 'AppData', 'Roaming', 'npm');
  const localBin = path.join(home, '.local', 'bin');
  for (const d of [npmDir, localBin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(npmDir, 'codex.cmd'), '');
  fs.writeFileSync(path.join(localBin, 'claude.exe'), '');
  assert.equal(resolveCommand('codex', { env: { PATH: npmDir }, cwd: home }), path.join(npmDir, 'codex.cmd'));
  assert.equal(resolveCommand('claude', { env: { PATH: localBin }, cwd: home }), path.join(localBin, 'claude.exe'));
});

test('example config: codex and gemini send the prompt on stdin, and claude-strong matches built-in isolation flags', () => {
  const example = JSON.parse(fs.readFileSync(path.join(root, 'readproof.example.json'), 'utf8'));
  const byName = new Map(example.judges.map((j) => [j.name, j]));
  for (const name of ['codex', 'gemini']) {
    const j = byName.get(name);
    assert.ok(j, `missing ${name} in readproof.example.json`);
    assert.ok(j.cmd.every((a) => !a.includes('{prompt}')), `${name} must send prompt on stdin, not {prompt}`);
  }
  assert.ok(byName.get('codex').cmd.includes('--skip-git-repo-check'));
  assert.ok(byName.get('codex').cmd.includes('-'));
  assert.ok(byName.get('gemini').cmd.includes('--output-format'));
  assert.deepEqual(byName.get('claude-strong').cmd, BUILTIN_JUDGES[0].cmd);
});

test('agreement: counts matches, human notSupported, provenance (docs + date), and names the dangerous kind', async () => {
  const { report } = await fresh();
  applyJudge(report.claims, report.documents, report.claims.map((c) => ({ id: c.id, verdict: 'supported', reason: 'r', doc: 'lease.md', from: 40, to: 40 })), 'easy');
  const labels = labelsTemplate(report);
  assert.ok(labels.labels.every((l) => !('verdict' in l)));
  for (const l of labels.labels) l.label = /Pets/.test(l.text) ? 'not_supported' : /notice period/.test(l.text) ? 'supported' : '';
  const a = agreement([{ report, labels }], { date: '2026-12-06' });
  assert.equal(a.easy.total, 2);
  assert.equal(a.easy.agree, 1);
  assert.equal(a.easy.notSupported, 1);
  assert.equal(a.easy.dangerous.length, 1);
  assert.deepEqual(a.easy.docs, ['lease.md']);
  assert.equal(a.easy.date, '2026-12-06');

  // Multiple pairs deduplicate docs and accumulate counts
  const a2 = agreement([{ report, labels }, { report, labels }], { date: '2026-12-07T10:00:00Z' });
  assert.equal(a2.easy.total, 4);
  assert.equal(a2.easy.notSupported, 2);
  assert.deepEqual(a2.easy.docs, ['lease.md']);
  assert.equal(a2.easy.date, '2026-12-07');
});

test('agreement: rejects invalid label strings and warns/ignores mismatched id vs text', async () => {
  const { report } = await fresh();
  applyJudge(report.claims, report.documents, report.claims.map((c) => ({ id: c.id, verdict: 'supported', reason: 'r', doc: 'lease.md', from: 40, to: 40 })), 'easy');

  const badLabels = labelsTemplate(report);
  badLabels.labels.find((l) => /Pets/.test(l.text)).label = 'unsupported';
  assert.throws(() => agreement([{ report, labels: badLabels }], { date: '2026-12-06' }), /Invalid label.*unsupported/);

  const wrongCase = labelsTemplate(report);
  wrongCase.labels.find((l) => /Pets/.test(l.text)).label = 'Supported';
  assert.throws(() => agreement([{ report, labels: wrongCase }], { date: '2026-12-06' }), /Invalid label.*Supported/);

  const mismatched = labelsTemplate(report);
  const pets = mismatched.labels.find((l) => /Pets/.test(l.text));
  const notice = mismatched.labels.find((l) => /notice period/.test(l.text));
  pets.label = 'not_supported';
  pets.text = 'A completely different statement from another report.';
  notice.label = 'supported';
  const warnings = [];
  const res = agreement([{ report, labels: mismatched }], { date: '2026-12-06', warn: (m) => warnings.push(m) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(pets.id));
  assert.equal(res.easy.total, 1, 'mismatched statement is ignored');
  assert.equal(res.easy.agree, 1);
  assert.equal(res.easy.notSupported, 0);
  assert.equal(res.easy.dangerous.length, 0);
});

test('calibration provenance: report names measured docs and date, flags different docs, and loads legacy files', async () => {
  const { report } = await fresh();
  report.judge = 'claude';

  // 1. Matching document (case-insensitive basename match)
  report.calibration = {
    claude: { agree: 10, total: 12, notSupported: 5, dangerous: [], docs: ['C:/docs/LEASE.MD'], date: '2026-12-06' },
  };
  summarize(report);
  const sameLine = report.notChecked.find((n) => /The judge \(claude\) agreed/.test(n));
  assert.ok(sameLine, 'expected calibration line in notChecked');
  assert.match(sameLine, /10 of 12 labelled statements/);
  assert.match(sameLine, /passed 0 of 5 that the person failed/);
  assert.match(sameLine, /LEASE\.MD \(2026-12-06\)/);
  assert.doesNotMatch(sameLine, /different document|other documents|not part of/);

  // 2. Different document (lease.md report with committed agreement.md calibration fixture)
  const fixtureCal = JSON.parse(fs.readFileSync(path.join(root, 'fixtures', 'calibration', 'calibration.json'), 'utf8'));
  assert.deepEqual(fixtureCal.claude.docs, ['agreement.md']);
  assert.equal(fixtureCal.claude.date, '2026-12-07');
  assert.equal(fixtureCal.claude.notSupported, 13);
  report.calibration = fixtureCal;
  summarize(report);
  const diffLine = report.notChecked.find((n) => /The judge \(claude\) agreed/.test(n));
  assert.match(diffLine, /24 of 24 labelled statements/);
  assert.match(diffLine, /passed 0 of 13 that the person failed/);
  assert.match(diffLine, /agreement\.md \(2026-12-07\)/);
  assert.match(diffLine, /different document than the one in this report/);

  // 3. Partial overlap (report has lease.md + addendum.md, calibration only has lease.md)
  report.documents.push({ ...report.documents[0], name: 'addendum.md', path: 'addendum.md' });
  report.calibration = {
    claude: { agree: 10, total: 12, notSupported: 5, dangerous: ['bad claim'], docs: ['lease.md'], date: '2026-12-06' },
  };
  summarize(report);
  const partialLine = report.notChecked.find((n) => /The judge \(claude\) agreed/.test(n));
  assert.match(partialLine, /passed 1 of 5 that the person failed/);
  assert.match(partialLine, /addendum\.md in this report was not part of those labels/);

  // 4. Legacy calibration file without docs, date, or notSupported
  report.calibration = { claude: { agree: 22, total: 24, dangerous: [] } };
  summarize(report);
  const legacyLine = report.notChecked.find((n) => /The judge \(claude\) agreed/.test(n));
  assert.match(legacyLine, /22 of 24 labelled statements/);
  assert.match(legacyLine, /which documents were labelled was not recorded/i);
});

test('schema: report.schema.json documents calibration provenance fields', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(root, 'schema', 'report.schema.json'), 'utf8'));
  const calProps = schema.properties.calibration?.additionalProperties?.properties;
  assert.ok(calProps, 'calibration additionalProperties.properties must be defined');
  for (const k of ['agree', 'total', 'notSupported', 'dangerous', 'docs', 'date']) {
    assert.ok(calProps[k], `schema missing calibration.${k}`);
  }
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
  fs.writeFileSync(cfg, JSON.stringify({ judges: [{ name: 'fake', cmd: [process.execPath, fakeJudge] }] }));
  const out = path.join(dir, 'r.html'), json = path.join(dir, 'r.json');
  const r = spawnSync(process.execPath, [cli, 'report', demo.session, '--doc', demo.lease, '--judge', 'fake', '--config', cfg, '--out', out, '--json', json], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /read 41% of lease\.md/);
  assert.match(r.stdout, /2 of 8 statements are not supported/);
  assert.ok(fs.statSync(out).size > 5000);
  assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).judge, 'fake');
  const bad = spawnSync(process.execPath, [cli, 'report', path.join(dir, 'nope.jsonl')], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
});

const walkFiles = (base, skipDir) => {
  const out = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    const full = path.join(base, entry.name);
    if (entry.isDirectory()) {
      if (skipDir && path.resolve(full) === path.resolve(skipDir)) continue;
      out.push(...walkFiles(full, skipDir));
    } else {
      out.push(full);
    }
  }
  return out;
};

test('ci: workflow runs node --test on Windows and Linux for Node 22 and 24 with no install or secrets', () => {
  const wf = path.join(root, '.github', 'workflows', 'test.yml');
  assert.ok(fs.existsSync(wf), '.github/workflows/test.yml must exist');
  const code = fs.readFileSync(wf, 'utf8').replace(/#.*$/gm, '');
  assert.match(code, /^on:\s*[\s\S]*?\bpush\b/m, 'triggers on push');
  assert.match(code, /^on:\s*[\s\S]*?\bpull_request\b/m, 'triggers on pull_request');
  assert.match(code, /\bubuntu-latest\b/, 'runs on Linux');
  assert.match(code, /\bwindows-latest\b/, 'runs on Windows');
  assert.match(code, /\b22\b/, 'tests Node 22');
  assert.match(code, /\b24\b/, 'tests current LTS (Node 24)');
  assert.match(code, /\bnode --test\b/, 'runs node --test');
  assert.doesNotMatch(code, /\bnpm\s+(install|ci|i)\b/, 'needs no install step');
  assert.doesNotMatch(code, /\bsecrets\./, 'uses no secrets');
  assert.match(code, /contents:\s*read/, 'uses read-only contents permission');
});

test('contracts: browser modules import nothing from Node and never use innerHTML', () => {
  const browserFiles = walkFiles(path.join(root, 'src'), path.join(root, 'src', 'node'))
    .filter((f) => /\.(?:m?js)$/.test(f));
  assert.ok(browserFiles.length > 0);
  for (const f of browserFiles) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]node:/, `${path.relative(root, f)} must not import from node:*`);
  }
  const uiFiles = [
    ...walkFiles(path.join(root, 'src', 'render')),
    ...walkFiles(path.join(root, 'web')),
  ].filter((f) => /\.(?:m?js|html)$/.test(f));
  assert.ok(uiFiles.length > 0);
  for (const f of uiFiles) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /\.innerHTML\b/, `${path.relative(root, f)} must not use .innerHTML`);
  }
});

// ---- UI: print fidelity, contrast, disclosure cues, safe jump ids, web intake, dev server ----
const styleCss = () => fs.readFileSync(path.join(root, 'src', 'render', 'style.css'), 'utf8');
// Returns the text between the braces of the first block whose header matches, or null.
const cssBlock = (css, header) => {
  const at = css.indexOf(header);
  if (at < 0) return null;
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return css.slice(open + 1, i);
  }
  return null;
};
// Flat list of [selectors[], body] for rules that contain no nested blocks.
const cssRules = (css) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].split(',').map((s) => s.trim()), m[2]]);
const cssVars = (body) => Object.fromEntries([...body.matchAll(/--([\w-]+)\s*:\s*([^;}]+)/g)].map((m) => [m[1], m[2].trim()]));
const rulesFor = (css, sel) => cssRules(css).filter(([sels]) => sels.includes(sel)).map(([, body]) => body).join('\n');

test('print css: coverage colours print, dark mode prints on light paper, and cards do not split', () => {
  const css = styleCss();
  for (const sel of ['.bar', '.bar i', '.sw', '.track', '.track i']) {
    const body = rulesFor(css, sel);
    assert.match(body, /(?<![-\w])print-color-adjust:\s*exact/, `${sel} needs print-color-adjust: exact`);
    assert.match(body, /-webkit-print-color-adjust:\s*exact/, `${sel} needs -webkit-print-color-adjust: exact`);
  }
  const print = cssBlock(css, '@media print');
  assert.ok(print, 'style.css has an @media print block');
  const light = cssVars(cssBlock(css, ':root'));
  const printRoot = cssVars(cssBlock(print, ':root') || '');
  for (const name of ['bg', 'card', 'ink', 'mute', 'line', 'read', 'helper', 'lost', 'search', 'never', 'ok', 'warn', 'bad', 'dim']) {
    assert.equal(printRoot[name], light[name], `print must force the light value of --${name}`);
  }
  for (const sel of ['.card', '.doc', '.item']) assert.match(rulesFor(print, sel), /break-inside:\s*avoid/, `${sel} must not split across pages`);
  for (const sel of ['.jump', '.drop', '.web-controls', '.files']) assert.match(rulesFor(print, sel), /display:\s*none/, `${sel} must be hidden in print`);
  assert.doesNotMatch(print, /details\.range\s*>\s*\*/, 'print must not force-collapse ranges the reader opened');
});

test('contrast: every light-mode foreground colour is at least 4.5:1 on the page and card backgrounds', () => {
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const css = styleCss();
  const modes = [['light', cssVars(cssBlock(css, ':root'))], ['dark', { ...cssVars(cssBlock(css, ':root')), ...cssVars(cssBlock(cssBlock(css, '@media (prefers-color-scheme: dark)'), ':root')) }]];
  for (const [mode, v] of modes) {
    for (const name of ['ink', 'mute', 'read', 'helper', 'lost', 'search', 'never', 'ok', 'warn', 'bad', 'dim']) {
      assert.match(v[name], /^#[0-9a-f]{6}$/i, `--${name} must be a 6-digit hex`);
      for (const bg of ['bg', 'card']) assert.ok(ratio(v[name], v[bg]) >= 4.5, `${mode} --${name} ${v[name]} on --${bg} ${v[bg]} is ${ratio(v[name], v[bg]).toFixed(2)}:1, needs 4.5:1`);
    }
  }
});

test('coverage states stay distinguishable without colour: five different fills', () => {
  const css = styleCss();
  const fills = {};
  for (const st of ['read', 'helper', 'lost', 'search', 'never']) {
    const body = rulesFor(css, `.sw.s-${st}`) || '';
    fills[st] = (body.match(/background:[^;]+/) || ['solid'])[0].replace(/\s+/g, ' ');
    assert.equal(rulesFor(css, `.bar i.s-${st}`).match(/background:[^;]+/)?.[0].replace(/\s+/g, ' ') ?? 'solid', fills[st], `the bar uses the same fill as the key for ${st}`);
  }
  assert.equal(fills.read, 'solid', 'read stays a plain fill');
  for (const st of ['helper', 'search', 'lost', 'never']) assert.match(fills[st], /gradient/, `${st} needs a pattern`);
  assert.equal(new Set(Object.values(fills)).size, 5, 'all five fills differ');
});

test('disclosure cue: range summaries show a chevron that turns when open', () => {
  const css = styleCss();
  assert.match(rulesFor(css, '.range summary::before'), /content:\s*["'](?:▸|\\25B8)["']/i);
  assert.match(rulesFor(css, '.range[open] > summary::before'), /rotate\(90deg\)/);
});

// A minimal DOM so render() can run in Node. Records ids, attributes, listeners and style.
const uiDom = () => {
  const byId = new Map();
  const makeNode = (tag) => {
    const n = { tag, className: '', textContent: '', children: [], style: {}, dataset: {}, attrs: {}, listeners: {}, open: false,
      append(...items) { for (const x of items) { const k = typeof x === 'string' ? { textContent: x, children: [] } : x; k.parent = this; this.children.push(k); } },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      closest(sel) { for (let p = this; p; p = p.parent) if (p.tag === sel) return p; return null; },
      scrollIntoView(opts) { n.scrolled = [n.closest('details')?.open, opts]; },
    };
    let id = '';
    Object.defineProperty(n, 'id', { get: () => id, set: (v) => { id = v; byId.set(v, n); } });
    return n;
  };
  const prev = globalThis.document, prevLoc = globalThis.location;
  globalThis.document = { createElement: makeNode, createTextNode: (t) => ({ tag: '#text', textContent: String(t), children: [] }), getElementById: (i) => byId.get(i) || null };
  globalThis.location = { hash: '' };
  const walk = (n, out = []) => { out.push(n); for (const c of n.children || []) walk(c, out); return out; };
  return { makeNode, walk, byId, restore() { globalThis.document = prev; globalThis.location = prevLoc; } };
};
const uiReport = (docNames, extra = {}) => ({
  title: 't', harness: 'claude-code', generatedAt: '2026-01-01T00:00:00Z', readRanges: 'exact',
  summary: { read: 'r', failed: 'f', said: 's', second: 'x' },
  documents: docNames.map((name, i) => ({ name, path: `/dir${i}/${name}`, unit: 'line', total: 3, pctMain: 100, notes: [], reads: [], lines: ['a', 'b', 'c'], ranges: [{ from: 1, to: 3, state: 'read' }] })),
  failures: [], claims: [], timeline: [], handoffs: [], notChecked: [], proof: {}, ...extra,
});

test('render: evidence jump ids use the document index, so odd or repeated file names still work', () => {
  const dom = uiDom();
  try {
    const names = ['my lease #1 100%.md', 'notes.md', 'notes.md'];
    const claims = [{ text: 'q', verdict: 'supported', decidedBy: 'code', flags: [], evidence: { doc: 'my lease #1 100%.md', from: 2, to: 2 } }];
    const root = dom.makeNode('main');
    render(uiReport(names, { claims }), root);
    const all = dom.walk(root);
    const ids = all.map((n) => n.id).filter((i) => i && i.startsWith('L-'));
    assert.equal(ids.length, 9, 'three lines in each of three documents');
    assert.equal(new Set(ids).size, 9, 'ids are unique even when two documents share a name');
    for (const id of ids) assert.match(id, /^L-\d+-\d+$/, `unsafe id ${id}`);
    const jump = all.find((n) => n.className === 'jump');
    assert.equal(jump.href, '#L-0-2');
    const target = dom.byId.get('L-0-2');
    const details = dom.makeNode('details'); details.append(target);
    assert.equal(details.open, false);
    let prevented = false;
    jump.listeners.click({ preventDefault() { prevented = true; } });
    assert.ok(prevented || globalThis.location.hash === '#L-0-2');
    assert.equal(details.open, true, 'the range opens');
    assert.deepEqual(target.scrolled, [true, { block: 'center' }], 'scrolls to the line after the range is open');
  } finally { dom.restore(); }
});

test('render: timeline is a labelled region, lanes without times do not draw NaN%, and times are shown in UTC', () => {
  const dom = uiDom();
  try {
    const timeline = [
      { id: 'main', kind: 'main', label: 'Main thread', models: ['m'], start: '2026-01-01T10:00:00Z', end: '2026-01-01T10:10:00Z' },
      { id: 'agent-1', kind: 'sub', label: 'Helper', models: [], start: null, end: undefined },
    ];
    const failures = [{ label: 'Read failed', at: '2026-01-01T10:00:00+02:00', thread: 'main', model: 'm', detail: '' }];
    const root = dom.makeNode('main');
    render(uiReport(['a.md'], { timeline, failures }), root);
    const all = dom.walk(root);
    const tl = all.find((n) => n.className === 'timeline');
    assert.ok(tl, 'timeline drawn');
    assert.equal(tl.attrs.role, 'region');
    assert.ok(tl.attrs['aria-label'], 'timeline has an aria-label');
    for (const n of all) for (const v of Object.values(n.style || {})) assert.doesNotMatch(String(v), /NaN/, 'no NaN in styles');
    const metas = all.filter((n) => n.className === 'meta').map((n) => n.textContent);
    assert.ok(metas.some((t) => t.startsWith('08:00:00 UTC')), `non-UTC offsets are converted: ${metas.join(' | ')}`);
    // a report with no timeline at all still renders
    render(uiReport(['a.md'], { timeline: undefined }), dom.makeNode('main'));
  } finally { dom.restore(); }
});

test('web intake: json files are only reports when they have the report shape; names and extensions are case-insensitive', async () => {
  const { fileKind, isReportShape, decodeUtf8, sortInputs } = await import('../web/intake.js');
  const enc = (s) => new TextEncoder().encode(s);
  assert.equal(fileKind('A.JSONL'), 'session');
  assert.equal(fileKind('agent-1.META.JSON'), 'meta');
  assert.equal(fileKind('x.Json'), 'json');
  assert.equal(fileKind('Lease.PDF'), 'pdf');
  assert.equal(fileKind('lease.md'), 'doc');
  assert.equal(isReportShape({ summary: {}, documents: [], claims: [], failures: [] }), true);
  assert.equal(isReportShape({ summary: {}, documents: [] }), false);
  assert.equal(isReportShape(null), false);
  assert.equal(isReportShape([]), false);

  const goodReport = { summary: { read: '', failed: '', said: '', second: '' }, documents: [], claims: [], failures: [] };
  const withReport = await sortInputs([
    { name: 'config.json', bytes: enc('{"settings":true}') },
    { name: 'report.JSON', bytes: enc(JSON.stringify(goodReport)) },
  ]);
  assert.deepEqual(withReport.report, goodReport);

  const other = await sortInputs([
    { name: 'data.json', bytes: enc('{"rate": 5}') },
    { name: 's.JSONL', bytes: enc('{}\n') },
    { name: 'agent-7.JSONL', bytes: enc('{}\n') },
    { name: 'agent-7.META.JSON', bytes: enc('{"agentType":"x"}') },
  ]);
  assert.equal(other.report, null, 'an unrelated .json is not a report');
  assert.deepEqual(other.docs.map((d) => d.path), ['data.json'], 'an unrelated .json is audited like any document');
  assert.deepEqual(other.docs[0].text, '{"rate": 5}');
  assert.deepEqual(other.sessions.map((s) => s.path), ['s.JSONL', 'subagents/agent-7.JSONL']);
  assert.deepEqual(other.sessions[1].meta, { agentType: 'x' }, 'meta files attach to their helper session');

  const bad = await sortInputs([{ name: 'broken.json', bytes: enc('{nope') }]);
  assert.equal(bad.report, null);
  assert.equal(bad.docs.length, 1, 'broken json is just text');

  assert.equal(decodeUtf8(enc('héllo')), 'héllo');
  assert.equal(decodeUtf8(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0xff, 0xfe])), null);
  assert.equal(decodeUtf8(new Uint8Array([0xc3, 0x28])), null, 'invalid UTF-8 is not text');
  const binary = await sortInputs([{ name: 'contract.docx', bytes: new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0xff]) }, { name: 'ok.md', bytes: enc('hi') }]);
  assert.deepEqual(binary.docs.map((d) => d.path), ['ok.md']);
  assert.equal(binary.skipped.length, 1);
  assert.match(binary.skipped[0], /contract\.docx/);
  assert.match(binary.skipped[0], /not plain text/i);
});

test('web app: clear button, per-file chips, status region, folder drops, and no innerHTML', () => {
  const app = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
  assert.doesNotMatch(app, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
  assert.doesNotMatch(app, /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/);
  assert.match(html, /id="clear"/);
  assert.match(html, /Clear files/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /class="web-controls"/);
  assert.match(app, /input\.value\s*=\s*''/, 'the file input is reset so the same file can be chosen again');
  assert.match(app, /webkitGetAsEntry/, 'folders can be dropped');
  assert.match(app, /from '\.\/intake\.js'/);
  assert.match(app, /getElementById\('clear'\)/);
  assert.match(app, /Remove \$\{/, 'each file chip has a remove button');
  assert.doesNotMatch(app, /\.endsWith\('\.json'\)/, 'classification goes through intake.js, case-insensitively');
});

test('dev server: redirects bare directory urls, rejects bad paths, and stays inside the project', async () => {
  const { spawn } = await import('node:child_process');
  const http = await import('node:http');
  const child = spawn(process.execPath, [path.join(root, 'fixtures', 'serve.mjs'), '0'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (d) => { buf += d; const m = buf.match(/127\.0\.0\.1:(\d+)/); if (m) resolve(+m[1]); });
      child.on('exit', (c) => reject(new Error(`server exited ${c}`)));
      setTimeout(() => reject(new Error('server did not start')), 5000);
    });
    const get = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p }, (res) => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject);
    });
    const r1 = await get('/web');
    assert.ok([301, 302, 307, 308].includes(r1.statusCode), `expected a redirect, got ${r1.statusCode}`);
    assert.equal(r1.headers.location, '/web/');
    assert.equal((await get('/web/')).statusCode, 200);
    assert.equal((await get('/web/app.js')).statusCode, 200);
    assert.equal((await get('/nope.txt')).statusCode, 404);
    assert.equal((await get('/%E0%A4%A')).statusCode, 400, 'a bad percent escape is a 400, not a crash');
    assert.equal((await get('/..%2f..%2fetc')).statusCode, 403);
    assert.equal((await get(`/..%2f${path.basename(root)}-sibling/x`)).statusCode, 403, 'a sibling folder that shares the prefix is outside the root');
    assert.equal((await get('/')).statusCode, 200, 'still alive after the bad requests');
  } finally { child.kill(); }
});

test('package: package.json declares bin, files, engines and repository', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.bin?.readproof, 'bin/readproof.mjs');
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'package.json must set a files allowlist');
  assert.ok(pkg.engines?.node, 'package.json must set engines.node');
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  assert.match(String(repoUrl || ''), /github\.com\/CasterShell\/readproof/);
});

test('package: bin/readproof.mjs uses Unix LF line endings so npx works on Linux and macOS', () => {
  const raw = fs.readFileSync(path.join(root, 'bin', 'readproof.mjs'), 'utf8');
  assert.ok(raw.startsWith('#!/usr/bin/env node\n'), 'shebang must end with LF, not CRLF');
  assert.ok(!raw.includes('\r'), 'bin/readproof.mjs must not contain CR characters');
});

test('package: npm pack includes runtime files and excludes demos, fixtures, tests and web files', () => {
  const r = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm.cmd', 'pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' })
    : spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const [pack] = JSON.parse(r.stdout);
  const paths = pack.files.map((f) => f.path);
  for (const needed of ['bin/readproof.mjs', 'src/report.js', 'src/adapters/claude-code.js', 'src/node/html.js', 'src/render/page.js', 'src/render/style.css', 'readproof.example.json', 'README.md', 'LICENSE']) {
    assert.ok(paths.includes(needed), `expected tarball to include ${needed}`);
  }
  const forbiddenPrefixes = ['examples/', 'fixtures/', 'test/', 'web/', '.claude/', 'demo/', 'schema/'];
  const forbiddenFiles = new Set(['.nojekyll', 'index.html', 'CONTRIBUTING.md', '.gitattributes']);
  for (const p of paths) {
    assert.ok(!forbiddenPrefixes.some((pre) => p.startsWith(pre)) && !forbiddenFiles.has(p), `unexpected file in npm tarball: ${p}`);
  }
});

test('cli: agreement records provenance and rejects invalid labels; report uses --calibration', () => {
  const cfg = path.join(dir, 'cfg2.json');
  fs.writeFileSync(cfg, JSON.stringify({ judges: [{ name: 'fake', cmd: [process.execPath, fakeJudge] }] }));
  const rJson = path.join(dir, 'cal-r.json'), lJson = path.join(dir, 'cal-l.json'), cJson = path.join(dir, 'cal-c.json');
  const rep = spawnSync(process.execPath, [cli, 'report', demo.session, '--doc', demo.lease, '--judge', 'fake', '--config', cfg, '--out', path.join(dir, 'cal-r.html'), '--json', rJson], { encoding: 'utf8' });
  assert.equal(rep.status, 0, rep.stderr);

  const lab = spawnSync(process.execPath, [cli, 'labels', rJson, '--out', lJson], { encoding: 'utf8' });
  assert.equal(lab.status, 0, lab.stderr);
  const labelsObj = JSON.parse(fs.readFileSync(lJson, 'utf8'));
  for (const l of labelsObj.labels) l.label = /Pets/.test(l.text) ? 'not_supported' : /notice period/.test(l.text) ? 'supported' : '';
  fs.writeFileSync(lJson, JSON.stringify(labelsObj));

  const agr = spawnSync(process.execPath, [cli, 'agreement', rJson, lJson, '--out', cJson], { encoding: 'utf8' });
  assert.equal(agr.status, 0, agr.stderr);
  assert.match(agr.stdout, /lease\.md/);
  const cal = JSON.parse(fs.readFileSync(cJson, 'utf8'));
  assert.deepEqual(cal.fake.docs, ['lease.md']);
  assert.match(cal.fake.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(cal.fake.notSupported, 1);

  // Invalid label fails cleanly with exit code 2
  const badLabels = path.join(dir, 'cal-bad.json');
  labelsObj.labels.find((l) => /Pets/.test(l.text)).label = 'nope';
  fs.writeFileSync(badLabels, JSON.stringify(labelsObj));
  const badAgr = spawnSync(process.execPath, [cli, 'agreement', rJson, badLabels], { encoding: 'utf8' });
  assert.equal(badAgr.status, 2);
  assert.match(badAgr.stderr, /Invalid label/);

  // Passing --calibration to report surfaces provenance in report.notChecked
  const r2Json = path.join(dir, 'cal-r2.json');
  const rep2 = spawnSync(process.execPath, [cli, 'report', demo.session, '--doc', demo.lease, '--judge', 'fake', '--config', cfg, '--calibration', cJson, '--out', path.join(dir, 'cal-r2.html'), '--json', r2Json], { encoding: 'utf8' });
  assert.equal(rep2.status, 0, rep2.stderr);
  const r2 = JSON.parse(fs.readFileSync(r2Json, 'utf8'));
  assert.ok(r2.notChecked.some((n) => /Measured on lease\.md/.test(n)));
});

const leaseDoc = () => ({ path: 'C:/work/lease/lease.md', text: fs.readFileSync(demo.lease, 'utf8') });

function makeSession(steps) {
  let n = 0, clock = Date.parse('2026-01-15T09:00:00.000Z');
  const tick = () => new Date((clock += 5000)).toISOString();
  const rows = [];
  for (const st of steps) {
    if (st.say) {
      rows.push({ type: 'assistant', sessionId: 's1', timestamp: tick(), message: { role: 'assistant', model: st.model || 'm', content: [{ type: 'text', text: st.say }] } });
    } else if (st.tool) {
      const id = `t_${++n}`;
      rows.push({ type: 'assistant', sessionId: 's1', timestamp: tick(), message: { role: 'assistant', model: st.model || 'm', content: [{ type: 'tool_use', id, name: st.tool, input: st.input }] } });
      rows.push({ type: 'user', sessionId: 's1', timestamp: tick(), toolUseResult: st.toolUseResult,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: st.output ?? 'ok', ...(st.error ? { is_error: true } : {}) }] } });
    }
  }
  return buildTrace([{ path: 's1.jsonl', text: rows.map((r) => JSON.stringify(r)).join('\n') }]);
}

test('written files: prose file statements written via Write are checked and linked to their step', () => {
  const doc = leaseDoc();
  const lines = doc.text.split('\n');
  const trace = makeSession([
    {
      tool: 'Read',
      input: { file_path: doc.path, limit: 120 },
      output: lines.slice(0, 120).map((l, i) => `${i + 1}\t${l}`).join('\n'),
      toolUseResult: { type: 'text', file: { filePath: doc.path, content: lines.slice(0, 120).join('\n'), numLines: 120, startLine: 1, totalLines: 290 } },
    },
    {
      tool: 'Write',
      input: {
        file_path: 'C:/work/lease/summary.md',
        content: [
          '# Lease summary',
          '',
          '- The lease states: "Either party may end this lease with 60 days written notice."',
          '- The lease states: "The tenant must repaint all walls before leaving the unit."',
          '- Lines 265-275 of lease.md cover early termination by the landlord.',
          '- Pets are allowed with a 300 EUR deposit.',
        ].join('\n'),
      },
      output: 'File created successfully.',
    },
    { say: 'Done.' },
  ]);
  const report = buildReport({ trace, docs: [doc] });
  const invented = claim(report, /repaint/);
  assert.ok(invented, 'invented quote in summary.md should be extracted');
  assert.equal(invented.verdict, 'not_supported');
  assert.equal(invented.decidedBy, 'code');
  assert.deepEqual(invented.source, { kind: 'file', file: 'summary.md' });
  assert.ok(report.proof[invented.span], 'written-file claim must link to a recorded step in report.proof');
  assert.equal(report.proof[invented.span].name, 'Write');
  assert.equal(claim(report, /"Either party/).verdict, 'supported');
  assert.equal(claim(report, /Lines 265-275/).verdict, 'unread_part');
  assert.ok(claim(report, /Pets/).flags.some((f) => /300/.test(f)));
});

test('written files: Edit and MultiEdit use only the last version, failed edits are ignored, and edit-only files check new text', () => {
  const doc = leaseDoc();
  const trace = makeSession([
    {
      tool: 'Write',
      input: {
        file_path: 'C:/work/lease/summary.md',
        content: [
          'The lease states: "The tenant must repaint all walls before leaving the unit."',
          'The notice period is 60 days for either party.',
        ].join('\n'),
      },
    },
    {
      tool: 'Edit',
      input: {
        file_path: 'C:/work/lease/summary.md',
        old_string: 'The lease states: "The tenant must repaint all walls before leaving the unit."',
        new_string: 'The lease states: "The landlord supplies free furniture for every tenant."',
      },
    },
    {
      tool: 'Edit',
      input: {
        file_path: 'C:/work/lease/summary.md',
        old_string: 'The notice period is 60 days for either party.',
        new_string: 'The lease states: "The building has a rooftop swimming pool for tenants."',
      },
      error: true,
      output: 'Error: edit failed',
    },
    {
      tool: 'MultiEdit',
      input: {
        file_path: 'C:/work/lease/summary.md',
        edits: [
          {
            old_string: 'The lease states: "The landlord supplies free furniture for every tenant."',
            new_string: 'The lease states: "Subletting is permitted without any prior written approval."',
          },
          {
            old_string: 'The notice period is 60 days for either party.',
            new_string: 'The notice period is 60 days for both sides.',
          },
        ],
      },
    },
    {
      tool: 'Edit',
      input: {
        file_path: 'C:/work/lease/notes.txt',
        old_string: 'old line',
        new_string: 'The lease states: "Draft quote that will be removed in the next edit."',
      },
    },
    {
      tool: 'Edit',
      input: {
        file_path: 'C:/work/lease/notes.txt',
        old_string: 'The lease states: "Draft quote that will be removed in the next edit."',
        new_string: 'The lease states: "Final edit-only invented quote in a text file."',
      },
    },
  ]);
  const report = buildReport({ trace, docs: [doc] });
  assert.equal(claim(report, /repaint/), undefined, 'overwritten line from Write must not be flagged');
  assert.equal(claim(report, /free furniture/), undefined, 'overwritten line from Edit must not be flagged');
  assert.equal(claim(report, /swimming pool/), undefined, 'failed Edit must be ignored');
  const multi = claim(report, /Subletting is permitted/);
  assert.ok(multi, 'line introduced by MultiEdit must be checked');
  assert.equal(multi.verdict, 'not_supported');
  assert.deepEqual(multi.source, { kind: 'file', file: 'summary.md' });
  assert.equal(report.proof[multi.span].name, 'MultiEdit');

  assert.equal(claim(report, /Draft quote/), undefined, 'overwritten edit-only draft must not be flagged');
  const editOnly = claim(report, /Final edit-only invented quote/);
  assert.ok(editOnly, 'final edited text in an Edit-only prose file must be checked');
  assert.equal(editOnly.verdict, 'not_supported');
  assert.deepEqual(editOnly.source, { kind: 'file', file: 'notes.txt' });
  assert.equal(report.proof[editOnly.span].name, 'Edit');
});

test('written files: replace_all, second Write overwrite, and long files (>1500 chars) link cleanly to proof', () => {
  const doc = leaseDoc();
  const filler = 'Background note paragraph with ordinary words.\n'.repeat(45); // > 2000 chars
  const trace = makeSession([
    {
      tool: 'Write',
      input: {
        file_path: 'C:/work/lease/long.md',
        content: 'The lease states: "Old quote overwritten by a second Write call."',
      },
    },
    {
      tool: 'Write',
      input: {
        file_path: 'C:/work/lease/long.md',
        content: filler + '\nThe lease states: "PLACEHOLDER must repaint all walls before leaving."\nPLACEHOLDER applies everywhere.\n',
      },
    },
    {
      tool: 'Edit',
      input: {
        file_path: 'C:/work/lease/long.md',
        old_string: 'PLACEHOLDER',
        new_string: 'The tenant',
        replace_all: true,
      },
    },
  ]);
  const report = buildReport({ trace, docs: [doc] });
  assert.equal(claim(report, /Old quote overwritten/), undefined, 'second Write replaces earlier Write completely');
  const tail = claim(report, /The tenant must repaint/);
  assert.ok(tail, 'claim past 1500 chars and updated via replace_all must be checked');
  assert.equal(tail.verdict, 'not_supported');
  assert.deepEqual(tail.source, { kind: 'file', file: 'long.md' });
  assert.ok(report.proof[tail.span], 'claim must link to recorded proof step');
  assert.equal(report.proof[tail.span].name, 'Edit');
  // Also verify a claim that stayed untouched in the >1500-char Write still links to its Write proof step
  const first = claim(report, /Background note paragraph/);
  assert.ok(first);
  assert.ok(report.proof[first.span], 'claim from >1500-char Write must still link to recorded proof step');
  assert.equal(report.proof[first.span].name, 'Write');
  assert.match(report.proof[first.span].input, /characters cut/);
});

test('written files: code files and input --doc files are excluded', () => {
  const doc = leaseDoc();
  const quote = 'The lease states: "The tenant must repaint all walls before leaving the unit."';
  const trace = makeSession([
    { tool: 'Write', input: { file_path: 'C:/work/lease/helper.js', content: `// ${quote}\nexport const x = 1;\n` } },
    { tool: 'Write', input: { file_path: 'C:/work/lease/script.py', content: `msg = '${quote}'\n` } },
    { tool: 'Write', input: { file_path: 'C:/work/lease/data.json', content: JSON.stringify({ note: quote }) } },
    { tool: 'Write', input: { file_path: 'C:/work/lease/index.html', content: `<p>${quote}</p>` } },
    { tool: 'Write', input: { file_path: 'C:/work/lease/style.css', content: `/* ${quote} */` } },
    { tool: 'Edit', input: { file_path: 'C:/work/lease/lease.md', old_string: 'Clause text 1', new_string: quote } },
    { tool: 'Write', input: { file_path: 'C:/work/lease/notes.rst', content: quote } },
  ]);
  const report = buildReport({ trace, docs: [doc] });
  assert.equal(report.claims.length, 1);
  assert.deepEqual(report.claims[0].source, { kind: 'file', file: 'notes.rst' });
  assert.equal(report.claims[0].verdict, 'not_supported');
});

test('written files: notChecked reflects prose files and renderer shows file source via textContent only', () => {
  const doc = leaseDoc();
  const trace = makeSession([
    { tool: 'Write', input: { file_path: 'C:/work/lease/<bad>.md', content: 'The lease states: "The tenant must repaint all walls before leaving the unit."' } },
  ]);
  const report = buildReport({ trace, docs: [doc] });
  assert.ok(!report.notChecked.some((n) => /Only the final answer of each turn was checked/i.test(n)), 'notChecked must be updated');
  assert.ok(report.notChecked.some((n) => /prose files/i.test(n)), 'notChecked must mention prose files');

  // Minimal DOM stub to verify render() uses textContent and shows file source + proof step
  const makeNode = (tag) => {
    const node = {
      tag, className: '', textContent: '', children: [], style: {}, dataset: {}, attrs: {},
      append(...items) { for (const x of items) this.children.push(typeof x === 'string' ? { textContent: x, children: [] } : x); },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener() {},
    };
    return node;
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: makeNode,
    createTextNode: (t) => ({ tag: '#text', textContent: String(t), children: [] }),
    getElementById: () => null,
  };
  try {
    const root = makeNode('main');
    render(report, root);
    const texts = [];
    const walk = (n) => {
      assert.equal('innerHTML' in n, false, 'renderer must never assign innerHTML');
      if (n.textContent) texts.push(n.textContent);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    assert.ok(texts.some((t) => t.includes('written to <bad>.md')), 'renderer must show which file the statement came from');
    assert.ok(texts.some((t) => t === 'Show the recorded step'), 'renderer must include the recorded step toggle');
  } finally {
    globalThis.document = prevDoc;
  }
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
  const r = spawnSync(process.execPath, [cli, 'report', codexDemo.sessionDir, '--doc', codexDemo.contract, '--out', out, '--json', json], { encoding: 'utf8' });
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
  checkDir(path.join(root, 'src'));
  for (const p of ['src/render/page.js', 'web/app.js']) {
    const src = fs.readFileSync(path.join(root, p), 'utf8');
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

  const labelSrc = fs.readFileSync(path.join(root, 'src', 'render', 'label-page.js'), 'utf8');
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
  assert.equal(agr.easy.total, 4); // 3 open claims from final answer + 1 from written summary.md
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
  const rHtml = spawnSync(process.execPath, [cli, 'labels', repPath, '--out', htmlOut], { encoding: 'utf8' });
  assert.equal(rHtml.status, 0, rHtml.stderr);
  const html = fs.readFileSync(htmlOut, 'utf8');
  assert.match(html, /^<!doctype html>/i);
  assert.ok(html.includes('Content-Security-Policy'));
  assert.ok(!html.includes('CLI_JUDGE_SECRET'));
  assert.ok(!html.includes('cli-judge'));

  const htmlFlagOut = path.join(dir, 'flag-sheet.out');
  const rFlag = spawnSync(process.execPath, [cli, 'labels', repPath, '--html', '--out', htmlFlagOut], { encoding: 'utf8' });
  assert.equal(rFlag.status, 0, rFlag.stderr);
  assert.match(fs.readFileSync(htmlFlagOut, 'utf8'), /^<!doctype html>/i);

  const defaultHtmlDir = path.join(dir, 'default-html');
  fs.mkdirSync(defaultHtmlDir, { recursive: true });
  const rDefaultHtml = spawnSync(process.execPath, [cli, 'labels', repPath, '--html'], { cwd: defaultHtmlDir, encoding: 'utf8' });
  assert.equal(rDefaultHtml.status, 0, rDefaultHtml.stderr);
  assert.match(fs.readFileSync(path.join(defaultHtmlDir, 'labels.html'), 'utf8'), /^<!doctype html>/i);

  const jsonOut = path.join(dir, 'sheet.json');
  const rJson = spawnSync(process.execPath, [cli, 'labels', repPath, '--out', jsonOut], { encoding: 'utf8' });
  assert.equal(rJson.status, 0, rJson.stderr);
  const parsed = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
  assert.equal(parsed.labels.length, report.claims.length);
  assert.ok(parsed.labels.every((l) => l.label === ''));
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

// ---- privacy redaction and report page hardening (invented keys only) ----
const PEM_BEGIN = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const PEM_END = '-----END ' + 'RSA PRIVATE KEY-----';
const pemBody = (n) => Array.from({ length: n }, (_, i) => Buffer.from(`invented-key-material-line-${String(i).padStart(3, '0')}-`.repeat(2)).toString('base64').slice(0, 64));
const pemText = (n) => [PEM_BEGIN, ...pemBody(n), PEM_END].join('\n');

test('redact: a multi-line private key is removed from documents[].lines, even with redactDeep alone', () => {
  const body = pemBody(3);
  const lines = ['Notes before', PEM_BEGIN, ...body, PEM_END, 'Notes after', null];
  const r = redactLines(lines);
  assert.equal(r.lines.length, lines.length, 'line numbers must not shift');
  assert.equal(r.count, 1);
  assert.equal(r.lines[0], 'Notes before'); assert.equal(r.lines[6], 'Notes after'); assert.equal(r.lines[7], null);
  assert.ok(!r.lines.join('\n').includes(body[0]) && !r.lines.join('\n').includes('PRIVATE KEY'));

  const doc = { documents: [{ name: 'k.md', lines: [...lines] }] };
  assert.equal(redactDeep(doc), 1);
  assert.deepEqual(doc.documents[0].lines.length, lines.length);
  assert.ok(!JSON.stringify(doc).includes(body[1]));
  // an unterminated key hides everything after it, because the end was never seen
  const open = { lines: [PEM_BEGIN, ...body, 'tail'] };
  redactDeep(open);
  assert.ok(!JSON.stringify(open).includes(body[2]));
  // a one-line key and a key with text around it
  assert.equal(redactText(`x ${PEM_BEGIN} ${body[0]} ${PEM_END} y`).text, 'x [secret removed] y');
  assert.equal(redactText(`${PEM_BEGIN}\n${body[0]}`).text, '[secret removed]');
});

test('report: a private key in a document or a truncated 2048-bit key in a step never reaches the report', async () => {
  const keyText = pemText(27); // about 1,800 characters: longer than the 1,500 cut
  assert.ok(keyText.length > 1700);
  const line = (o) => JSON.stringify({ sessionId: 's', ...o });
  const text = [
    line({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'k', name: 'Bash', input: { command: 'cat id_rsa', stdin: keyText } }] } }),
    line({ type: 'user', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'k', is_error: true, content: keyText }] } }),
  ].join('\n');
  const doc = { path: 'notes.md', text: ['# Notes', PEM_BEGIN, ...pemBody(5), PEM_END, 'done'].join('\n') };
  const report = buildReport({ trace: buildTrace([{ path: 's.jsonl', text }]), docs: [doc] });
  const all = JSON.stringify(report);
  for (const piece of [...pemBody(27).filter((_, i) => i % 5 === 0), ...pemBody(5)]) assert.ok(!all.includes(piece), `leaked ${piece}`);
  assert.ok(!all.includes('PRIVATE KEY'));
  assert.ok(Object.keys(report.proof).length > 0 && report.failures.length > 0);
  assert.ok(report.stats.secretsRemoved >= 2);
  assert.ok(!report.documents[0]?.lines?.some((l) => l && /PRIVATE|^[A-Za-z0-9+/]{60,}$/.test(l)));
  assert.ok(report.notChecked.some((n) => /looked like a password or key/.test(n)));
});

test('redact: JSON-quoted and quoted-value assignments are removed; type names and counts are not', () => {
  const must = [
    '{"api_key":"supersecret12345","password":"myPass1234"}',
    '{"api_key": "supersecret12345"}',
    '{\\"api_key\\":\\"supersecret12345\\"}',
    'PASSWORD="correct horse battery"',
    "password: 'correct horse battery'",
    'x-api-key: abcdef123456',
    'X-API-KEY=abcdef123456',
    '{"client_secret":"abcdef123456"}',
    'Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==',
    'aws ASIAABCDEFGHIJKLMNOP here',
    'stripe ' + 'sk_' + 'live_' + 'abcdefghijklmnop1234',
    'stripe ' + 'rk_' + 'test_' + 'abcdefghijklmnop1234',
    'npm_' + 'abcdefghijklmnopqrstuvwxyz0123456789',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef-_',
    'key sk-abcdefghijklmnop-',
  ];
  for (const s of must) {
    const r = redactText(s);
    assert.ok(r.count >= 1, `not removed: ${s}`);
    assert.ok(r.text.includes('[secret removed]'), s);
  }
  const both = redactText('{"api_key":"supersecret12345","password":"myPass1234"}');
  assert.equal(both.count, 2);
  assert.equal(both.text, '{"api_key":"[secret removed]","password":"[secret removed]"}');
  assert.ok(!redactText('PASSWORD="correct horse battery" ok').text.includes('horse'));
  assert.ok(!redactText('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef-_').text.includes('abcdef-_'));

  const keep = [
    'token: string', 'password: boolean', 'max_tokens: 100000', '"max_tokens": 100000', 'secret: null', 'secret: null|true|false',
    'token: string;', 'password: String,', 'api_key: Optional', 'token=$GITHUB_TOKEN', 'password: <your password>', 'secret: undefined',
    'We rotate the password every month', 'the token is valid for an hour',
  ];
  for (const s of keep) assert.deepEqual(redactText(s), { text: s, count: 0 }, s);

  // running it again changes nothing and counts nothing
  for (const s of must) { const once = redactText(s).text; assert.deepEqual(redactText(once), { text: once, count: 0 }, once); }
});

test('cli: a secret echoed by a judge reason is removed before the page and the JSON are written', () => {
  const echo = path.join(dir, 'echo-judge.mjs');
  fs.writeFileSync(echo, [
    "let input = '';",
    'for await (const chunk of process.stdin) input += chunk;',
    "const statements = input.split('=== STATEMENTS ===')[1].trim().split('\\n').map((l) => l.split('\\t'));",
    "const out = statements.map(([id]) => ({ id, verdict: 'not_supported', reason: 'The text says api_key=hunter2hunter2 and sk-abcdefghijklmnopqrstuvwx.' }));",
    "console.log(JSON.stringify({ result: JSON.stringify(out) }));",
    '',
  ].join('\n'));
  const cfg = path.join(dir, 'echo-cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ judges: [{ name: 'echo', cmd: [process.execPath, echo] }] }));
  const out = path.join(dir, 'echo.html'), json = path.join(dir, 'echo.json');
  const r = spawnSync(process.execPath, [cli, 'report', demo.session, '--doc', demo.lease, '--judge', 'echo', '--config', cfg, '--out', out, '--json', json], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const rep = JSON.parse(fs.readFileSync(json, 'utf8'));
  assert.ok(rep.claims.some((c) => c.decidedBy === 'judge:echo' && /\[secret removed\]/.test(c.reason)));
  const rawJson = fs.readFileSync(json, 'utf8');
  assert.ok(!rawJson.includes('hunter2hunter2') && !rawJson.includes('sk-abcdefghijklmnopqrstuvwx'));
  const htmlText = fs.readFileSync(out, 'utf8');
  const b64 = htmlText.match(/atob\("([A-Za-z0-9+/=]+)"\)/)[1];
  const embedded = zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');
  assert.ok(!embedded.includes('hunter2hunter2') && !embedded.includes('sk-abcdefghijklmnopqrstuvwx'));
  assert.ok(rep.stats.secretsRemoved >= 2, 'removed secrets are counted');
  assert.ok(rep.notChecked.some((n) => /looked like a password or key/.test(n)), 'the count reaches the "could not check" list');
});

test('html: report page pins its one inline script by hash, blocks everything else, and still says the four sentences without scripts', async () => {
  const { report } = await fresh();
  report.title = 'A <b>&</b> "title"';
  const html = toHtml(report);
  const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(cspMatch, 'CSP meta tag must be present');
  const csp = cspMatch[1];
  for (const dirv of ["default-src 'none'", "connect-src 'none'", "img-src 'none'", "base-uri 'none'", "form-action 'none'", "style-src 'unsafe-inline'"]) assert.ok(csp.includes(dirv), dirv);
  const hashMatch = csp.match(/script-src 'sha256-([^']+)'$/);
  assert.ok(hashMatch, 'script-src is pinned by sha256');
  assert.equal(html.match(/<script/g).length, 1, 'exactly one script element');
  const scriptMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(!scriptMatch[1].includes('\r'), 'LF only, so the browser hashes the same bytes');
  assert.equal(hashMatch[1], crypto.createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64'));
  assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(html));
  assert.ok(!/\bfetch\(|XMLHttpRequest|import\(/.test(html));
  // boot failure shows plain words through textContent
  assert.match(scriptMatch[1], /try \{[\s\S]*DecompressionStream[\s\S]*\} catch/);
  assert.match(scriptMatch[1], /getElementById\('app'\)\.textContent = /);
  // no-script fallback carries the four sentences, escaped
  const ns = html.match(/<body>\s*<noscript>([\s\S]*?)<\/noscript>\s*<main id="app">/);
  assert.ok(ns, 'a noscript block before the page');
  for (const s of [report.summary.read, report.summary.failed, report.summary.said, report.summary.second]) {
    assert.ok(ns[1].includes(s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))), s);
  }
  assert.ok(!ns[1].includes('<b>'));
  assert.ok(html.includes('&lt;b&gt;&amp;&lt;/b&gt; &quot;title&quot;'));
  // a hostile sentence cannot add markup
  const evil = structuredClone(report);
  evil.summary.read = '<img src=x onerror=alert(1)> & more';
  const evilNs = toHtml(evil).match(/<body>\s*<noscript>([\s\S]*?)<\/noscript>\s*<main id="app">/)[1];
  assert.ok(!evilNs.includes('<img') && evilNs.includes('&lt;img src=x onerror=alert(1)&gt; &amp; more'));
});

test('ci: workflow actions run on the Node 24 runtime (checkout and setup-node v7, not the deprecated Node 20 v4)', () => {
  const code = fs.readFileSync(path.join(root, '.github', 'workflows', 'test.yml'), 'utf8').replace(/#.*$/gm, '');
  for (const name of ['checkout', 'setup-node']) {
    const m = code.match(new RegExp(`uses:\\s*actions/${name}@v(\\d+)\\b`));
    assert.ok(m, `workflow must use actions/${name}@v<major>`);
    assert.ok(Number(m[1]) >= 7, `actions/${name}@v${m[1]} still runs on the deprecated Node 20 runtime; use v7 or later`);
  }
});

const sessionLine = (o) => JSON.stringify(o) + '\n';
function makeHome(home) {
  const old = Date.parse('2026-03-01T09:00:00Z') / 1000;
  const put = (rel, text, secs) => {
    const p = path.join(home, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    fs.utimesSync(p, secs, secs);
    return p;
  };
  const claudeMain = put('.claude/projects/C--work-cleaning/aaaaaaaa-0000-4000-8000-000000000001.jsonl',
    sessionLine({ type: 'summary', summary: 'x' }) + sessionLine({ type: 'user', cwd: 'C:\\work\\cleaning', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001', message: { role: 'user', content: 'hi' } }), old + 300);
  const claudeSub = put('.claude/projects/C--work-cleaning/aaaaaaaa-0000-4000-8000-000000000001/subagents/agent-1.jsonl',
    sessionLine({ type: 'user', cwd: 'C:\\work\\cleaning', message: { role: 'user', content: 'sub' } }), old + 900);
  const claudeNoCwd = put('.claude/projects/-home-ann-mystery/bbbbbbbb-0000-4000-8000-000000000002.jsonl', sessionLine({ type: 'summary', summary: 'y' }), old + 100);
  const codexMain = put('.codex/sessions/2026/03/01/rollout-2026-03-01T09-10-00-cccccccc.jsonl',
    sessionLine({ type: 'session_meta', payload: { id: 'cccccccc', cwd: '/home/ann/maintenance', source: 'cli' } }), old + 600);
  const codexSub = put('.codex/sessions/2026/03/01/rollout-2026-03-01T09-11-00-dddddddd.jsonl',
    sessionLine({ type: 'session_meta', payload: { id: 'dddddddd', cwd: '/home/ann/maintenance', source: { subagent: { thread_spawn: { parent_thread_id: 'cccccccc' } } } } }), old + 700);
  put('.codex/sessions/2026/03/01/notes.txt', 'not a session', old + 800);
  return { claudeMain, claudeSub, claudeNoCwd, codexMain, codexSub };
}

test('discoverSessions: lists main Claude Code and Codex sessions newest first, skipping subagent files', () => {
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  const f = makeHome(home);
  const found = discoverSessions({ homeDir: home });
  assert.deepEqual(found.map((s) => s.path), [f.codexMain, f.claudeMain, f.claudeNoCwd]);
  assert.deepEqual(found.map((s) => s.harness), ['codex', 'claude-code', 'claude-code']);
  assert.deepEqual(found.map((s) => s.project), ['maintenance', 'cleaning', '-home-ann-mystery']);
  assert.ok(found.every((s) => Number.isFinite(s.mtime) && s.size > 0));
  assert.ok(found[0].mtime > found[1].mtime && found[1].mtime > found[2].mtime);
  assert.equal(found[1].size, fs.statSync(f.claudeMain).size);
  assert.deepEqual(discoverSessions({ homeDir: home, limit: 2 }).map((s) => s.path), [f.codexMain, f.claudeMain]);
  assert.deepEqual(discoverSessions({ homeDir: path.join(home, 'nobody') }), [], 'a home with neither tool installed has no sessions');
});

test('cli: list shows recent sessions in plain words; report --latest and latest pick the newest one', () => {
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  const f = makeHome(home);
  const ls = spawnSync(process.execPath, [cli, 'list', '--home', home], { encoding: 'utf8' });
  assert.equal(ls.status, 0, ls.stderr);
  assert.match(ls.stdout, /^\s*1\.\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+Codex\s+maintenance\s+\(\d+ bytes\)$/m);
  assert.match(ls.stdout, /^\s*2\.\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+Claude Code\s+cleaning\s+\(\d+ bytes\)$/m);
  assert.ok(ls.stdout.includes(f.codexMain) && ls.stdout.includes(f.claudeMain));
  assert.ok(!ls.stdout.includes(f.claudeSub) && !ls.stdout.includes(f.codexSub), 'subagent files are not listed');
  const one = spawnSync(process.execPath, [cli, 'list', '--home', home, '--limit', '1'], { encoding: 'utf8' });
  assert.ok(one.stdout.includes(f.codexMain) && !one.stdout.includes(f.claudeMain));
  const viaEnv = spawnSync(process.execPath, [cli, 'list'], { encoding: 'utf8', env: { ...process.env, READPROOF_HOME: home } });
  assert.ok(viaEnv.stdout.includes(f.codexMain), 'READPROOF_HOME works like --home');
  assert.equal(spawnSync(process.execPath, [cli, 'list', '--home', home, '--limit', 'many'], { encoding: 'utf8' }).status, 2);

  const empty = fs.mkdtempSync(path.join(dir, 'home-'));
  const none = spawnSync(process.execPath, [cli, 'list', '--home', empty], { encoding: 'utf8' });
  assert.equal(none.status, 0);
  assert.match(none.stdout, /No Claude Code or Codex sessions found/);

  const latest = spawnSync(process.execPath, [cli, 'latest', '--home', home], { encoding: 'utf8' });
  assert.equal(latest.status, 0, latest.stderr);
  assert.equal(latest.stdout.trim(), f.codexMain);
  assert.equal(spawnSync(process.execPath, [cli, 'latest', '--home', empty], { encoding: 'utf8' }).status, 2);

  // The newest session here is an invented Codex one; report it without being given a path.
  const codexHome = fs.mkdtempSync(path.join(dir, 'home-'));
  const cdemo = makeCodexDemo(path.join(codexHome, '.codex', 'sessions', '2026', '03', '01'));
  const out = path.join(dir, 'latest.html');
  const r = spawnSync(process.execPath, [cli, 'report', '--latest', '--home', codexHome, '--doc', cdemo.contract, '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(out));
  assert.match(r.stderr, /newest session/i);
  const both = spawnSync(process.execPath, [cli, 'report', '--latest', cdemo.sessionDir, '--home', codexHome], { encoding: 'utf8' });
  assert.equal(both.status, 2, 'a path and --latest together is ambiguous');
  const noSessions = spawnSync(process.execPath, [cli, 'report', '--latest', '--home', empty, '--out', path.join(dir, 'never.html')], { encoding: 'utf8' });
  assert.equal(noSessions.status, 2);
  assert.match(noSessions.stderr, /no Claude Code or Codex sessions/i);
});

test('calibration fixture: labels match the invented statements and the document, and calibration.json counts them', async () => {
  const { STATEMENTS, AGREEMENT } = await import('../fixtures/make-calibration.mjs');
  const calDir = path.join(root, 'fixtures', 'calibration');
  const { labels } = JSON.parse(fs.readFileSync(path.join(calDir, 'labels.json'), 'utf8'));
  assert.deepEqual(labels.map((l) => l.text), STATEMENTS);
  const label = (id) => labels.find((l) => l.id === id).label;
  // Clause 23 allows ending only after the first 12 months, so "at any time" contradicts it.
  assert.equal(label('c18'), 'not_supported');
  // Nothing in the agreement mentions arbitration; unmentioned claims are labelled like c20 and c21.
  assert.doesNotMatch(AGREEMENT, /arbitrat/i);
  assert.equal(label('c23'), 'not_supported');
  assert.ok(labels.every((l) => ['supported', 'not_supported'].includes(l.label)), 'every statement here has a settled answer');
  const cal = JSON.parse(fs.readFileSync(path.join(calDir, 'calibration.json'), 'utf8'));
  assert.equal(cal.claude.total, labels.length);
  assert.equal(cal.claude.notSupported, labels.filter((l) => l.label === 'not_supported').length);
  assert.ok(cal.claude.agree <= cal.claude.total);
  assert.ok(cal.claude.dangerous.length <= cal.claude.notSupported);
});

// ---- PR B: core epistemic integrity (quotes, refs, path matching, compaction, tables) ----

const textDoc = (name, lines, state = 'read') => ({ kind: 'text', unit: 'line', name, total: lines.length, lines,
  ranges: [{ from: 1, to: lines.length, state }] });

test('claims: a quote in a script other than Latin is never passed because it normalises to nothing', () => {
  const docs = [textDoc('a.md', ['The tenant pays rent monthly.', 'Арендатор платит аренду каждый месяц вовремя.', '租户必须每月按时支付房租并保持房屋清洁整齐。'])];
  const invented = [
    'It says "这是一个完全虚构的引文内容并不存在于文件里面的任何位置".',
    'It says "Арендатор обязан красить все стены каждый год без исключений".',
    'It says "ΑΥΤΌ ΕΊΝΑΙ ΜΙΑ ΕΠΙΝΟΗΜΈΝΗ ΠΑΡΆΘΕΣΗ ΠΟΥ ΔΕΝ ΥΠΆΡΧΕΙ ΠΟΥΘΕΝΆ".',
    'It says "هذا اقتباس مختلق تماما وغير موجود في الوثيقة على الإطلاق".',
  ];
  for (const t of invented) assert.equal(codeCheck(t, docs).verdict, 'not_supported', t);
  const real = codeCheck('It says "Арендатор платит аренду каждый месяц вовремя."', docs);
  assert.equal(real.verdict, 'supported');
  assert.deepEqual(real.evidence, { doc: 'a.md', from: 2, to: 2 });
  assert.equal(codeCheck('It says "租户必须每月按时支付房租并保持房屋清洁整齐。"', docs).verdict, 'supported');
  // a quote with no letters or digits at all cannot be compared, so it can never pass
  assert.notEqual(codeCheck('It says "★★★★★★★★★★★★★★★★★★★★★★★★".', docs).verdict, 'supported');
});

test('claims: a real quote cannot carry an extra assertion or an invented number past the checks', async () => {
  const doc = leaseDoc();
  const lines = doc.text.split('\n');
  const trace = makeSession([
    { tool: 'Read', input: { file_path: doc.path, limit: 120 }, output: lines.slice(0, 120).map((l, i) => `${i + 1}\t${l}`).join('\n'),
      toolUseResult: { type: 'text', file: { filePath: doc.path, content: lines.slice(0, 120).join('\n'), numLines: 120, startLine: 1, totalLines: 290 } } },
    { say: [
      '- The lease states: "Either party may end this lease with 60 days written notice."',
      '- "Either party may end this lease with 60 days written notice" so the security deposit is $50,000.',
      '- "Either party may end this lease with 60 days written notice" which means the tenant can leave without paying anything.',
      '- The lease says "The landlord may end the lease early with 14 days notice if rent is two months late." and the fee is 999 EUR.',
    ].join('\n') },
  ]);
  const report = buildReport({ trace, docs: [doc] });
  const pure = claim(report, /^The lease states/);
  assert.equal(pure.verdict, 'supported'); assert.equal(pure.decidedBy, 'code');

  const number = claim(report, /50,000/);
  assert.equal(number.decidedBy, null, 'code must not settle a sentence with more in it than the quote');
  assert.equal(number.verdict, 'not_checked');
  assert.ok(number.flags.some((f) => /50000/.test(f)), 'the invented number is still flagged');
  assert.ok(number.flags.some((f) => /quoted words are in lease\.md at line 40/.test(f)), 'the verified quote stays on record');

  const extra = claim(report, /leave without paying/);
  assert.equal(extra.decidedBy, null); assert.equal(extra.verdict, 'not_checked');

  const unread = claim(report, /fee is 999/);
  assert.equal(unread.verdict, 'supported_unread'); assert.equal(unread.decidedBy, 'code');
  assert.ok(unread.flags.some((f) => /999/.test(f)));

  const { prompt, ids } = judgePrompt(report.claims, report.documents);
  assert.ok(ids.includes(number.id) && ids.includes(extra.id), 'the rest of the sentence goes to the judge');
  assert.ok(!ids.includes(pure.id));
  assert.ok(prompt.split('=== STATEMENTS ===')[1].includes('50,000'));
});

test('claims: every line or page reference is checked, and one that is out of range is not supported', async () => {
  const { report } = await fresh();
  const two = codeCheck('Lines 1–10 and lines 265–275 of lease.md cover notice.', report.documents);
  assert.equal(two.verdict, 'unread_part');
  assert.deepEqual(two.evidence, { doc: 'lease.md', from: 265, to: 275 });
  assert.equal(codeCheck('Lines 1–10 and lines 20–30 of lease.md cover notice.', report.documents).verdict, null);

  const beyond = codeCheck('Line 400 of lease.md sets the rent.', report.documents);
  assert.equal(beyond.verdict, 'not_supported'); assert.equal(beyond.decidedBy, 'code');
  assert.match(beyond.reason, /290 lines/);
  assert.equal(codeCheck('Lines 30–10 of lease.md cover notice.', report.documents).verdict, 'not_supported');
  assert.equal(codeCheck('Line 0 of lease.md sets the rent.', report.documents).verdict, 'not_supported');

  const pdf = { kind: 'pdf', unit: 'page', name: 'contract.pdf', total: 10, lines: Array.from({ length: 10 }, (_, i) => `Page ${i + 1} text.`),
    ranges: [{ from: 1, to: 10, state: 'read' }] };
  const gone = codeCheck('Page 99 of the contract sets the rent.', [pdf]);
  assert.equal(gone.verdict, 'not_supported'); assert.match(gone.reason, /10 pages/);
  assert.equal(codeCheck('Page 7 of the contract sets the rent.', [pdf]).verdict, null);
});

test('judge: with no document text there is nothing to send, and a citation is only taken for a document the judge could see', () => {
  const pdfOnly = [{ kind: 'pdf', unit: 'page', name: 'c.pdf', total: 3, lines: null, ranges: [{ from: 1, to: 3, state: 'read' }] }];
  const open = () => [{ id: 'c1', text: 'The contract sets a fee of two months of rent.', decidedBy: null, verdict: 'not_checked' }];
  const none = judgePrompt(open(), pdfOnly);
  assert.deepEqual(none.ids, []); assert.equal(none.prompt, '');
  const claims = open();
  applyJudge(claims, pdfOnly, [{ id: 'c1', verdict: 'supported', reason: 'x', doc: 'c.pdf', from: 1, to: 1 }], 'j');
  assert.equal(claims[0].verdict, 'cant_tell', 'a PDF the judge never saw cannot back a pass');

  const docs = [textDoc('a.md', ['one line here', null, 'three lines here', 'four lines here'])];
  for (const [from, to] of [[1.5, 2], [1, 1.5], [2, 2], ['x', 3], [null, null]]) {
    const c = open();
    applyJudge(c, docs, [{ id: 'c1', verdict: 'supported', reason: 'x', doc: 'a.md', from, to }], 'j');
    assert.equal(c[0].verdict, 'cant_tell', JSON.stringify([from, to]));
  }
  const ok = open();
  applyJudge(ok, docs, [{ id: 'c1', verdict: 'supported', reason: 'x', doc: 'a.md', from: 3, to: 4 }], 'j');
  assert.equal(ok[0].verdict, 'supported');

  // and the report says why nothing was judged
  const row = (o) => JSON.stringify({ sessionId: 's', ...o });
  const trace = buildTrace([{ path: 's.jsonl', text: row({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'The contract sets a fee of two months of rent.' }] } }) }]);
  const report = buildReport({ trace, docs: [{ path: 'c.pdf', pages: 3 }] });
  assert.deepEqual(judgePrompt(report.claims, report.documents).ids, []);
  report.judge = 'j'; summarize(report);
  assert.ok(report.notChecked.some((n) => /judge could not check 1 statement/.test(n)));
  assert.doesNotMatch(report.summary.said, /no judge model was run/);
});

const readSession = (files) => makeSession(files.map(({ path: p, text }) => {
  const rows = text.split('\n');
  return { tool: 'Read', input: { file_path: p }, output: rows.map((l, i) => `${i + 1}\t${l}`).join('\n'),
    toolUseResult: { type: 'text', file: { filePath: p, content: text, numLines: rows.length, startLine: 1, totalLines: rows.length } } };
}));
const fiveLines = 'a\nb\nc\nd\ne';

test('coverage: a file with the same name in another folder does not count as the document', () => {
  const trace = readSession([{ path: '/work/other/README.md', text: fiveLines }]);
  const [d] = coverage(trace, [{ path: 'docs/README.md', text: fiveLines }]);
  assert.equal(d.reads.length, 0); assert.equal(d.pctMain, 0);
  assert.equal(d.path, 'docs/README.md');

  const [hit] = coverage(readSession([{ path: '/work/docs/README.md', text: fiveLines }]), [{ path: 'docs/README.md', text: fiveLines }]);
  assert.equal(hit.pctMain, 100);
  const [win] = coverage(readSession([{ path: 'C:\\work\\docs\\README.md', text: fiveLines }]), [{ path: 'DOCS/readme.md', text: fiveLines }]);
  assert.equal(win.pctMain, 100);
});

test('coverage: two documents with one file name are not both credited with one read', () => {
  const trace = readSession([{ path: '/a/lease.md', text: fiveLines }]);
  const [first, second] = coverage(trace, [{ path: '/a/lease.md', text: fiveLines }, { path: '/b/lease.md', text: fiveLines }]);
  assert.equal(first.pctMain, 100);
  assert.equal(second.pctMain, 0); assert.equal(second.reads.length, 0);
  const [x, y] = coverage(trace, [{ path: '/b/lease.md', text: fiveLines }, { path: '/c/lease.md', text: fiveLines }]);
  assert.equal(x.reads.length, 0, 'a shared file name alone is ambiguous between two documents'); assert.equal(y.reads.length, 0);
});

test('coverage: a unique file name still matches a document kept in another place, and says so', () => {
  const trace = readSession([{ path: 'C:/work/lease/lease.md', text: fiveLines }]);
  const [d] = coverage(trace, [{ path: '/home/me/lease.md', text: fiveLines }]);
  assert.equal(d.pctMain, 100);
  assert.ok(d.notes.some((n) => /file name only/.test(n) && /C:\/work\/lease\/lease\.md/.test(n)));
  const [bare] = coverage(trace, [{ path: 'lease.md', text: fiveLines }]);
  assert.equal(bare.pctMain, 100);
  const [exact] = coverage(trace, [{ path: 'C:\\work\\lease\\lease.md', text: fiveLines }]);
  assert.equal(exact.pctMain, 100); assert.ok(!exact.notes.some((n) => /file name only/.test(n)));

  const two = readSession([{ path: '/a/README.md', text: fiveLines }, { path: '/b/README.md', text: fiveLines }]);
  const [amb] = coverage(two, [{ path: 'README.md', text: fiveLines }]);
  assert.equal(amb.reads.length, 0);
  assert.ok(amb.notes.some((n) => /more than one file named README\.md/.test(n)));
});

test('adapter: a compaction logged as a boundary plus a summary is one compaction', () => {
  const row = (o) => JSON.stringify({ sessionId: 's', ...o });
  const boundary = (t) => row({ type: 'system', subtype: 'compact_boundary', timestamp: t });
  const summary = (t) => row({ type: 'user', isCompactSummary: true, timestamp: t, message: { role: 'user', content: [{ type: 'text', text: 'This session is being continued. Summary: ...' }] } });
  const user = (t, text) => row({ type: 'user', timestamp: t, message: { role: 'user', content: text } });
  const count = (...rows) => buildTrace([{ path: 's.jsonl', text: rows.join('\n') }]).threads[0].spans.filter((s) => s.kind === 'compaction').length;
  assert.equal(count(user('2026-01-01T00:00:00Z', 'hello there'), boundary('2026-01-01T00:00:01Z'), summary('2026-01-01T00:00:02Z')), 1);
  assert.equal(count(user('2026-01-01T00:00:00Z', 'hello there'), summary('2026-01-01T00:00:01Z'), boundary('2026-01-01T00:00:02Z')), 1);
  assert.equal(count(user('2026-01-01T00:00:00Z', 'hello there'), boundary('2026-01-01T00:00:01Z'), summary('2026-01-01T00:00:02Z'),
    user('2026-01-01T00:00:03Z', 'carry on please'), boundary('2026-01-01T00:00:04Z'), summary('2026-01-01T00:00:05Z')), 2);
  assert.equal(count(user('2026-01-01T00:00:00Z', 'hello there'), boundary('2026-01-01T00:00:01Z')), 1);
  assert.equal(count(user('2026-01-01T00:00:00Z', 'hello there'), summary('2026-01-01T00:00:01Z')), 1);
  const trace = buildTrace([{ path: 's.jsonl', text: [boundary('2026-01-01T00:00:01Z'), summary('2026-01-01T00:00:02Z')].join('\n') }]);
  assert.equal(trace.threads[0].spans.length, 1);
});

test('claims: Markdown table rows are not checked, and the report says how many were skipped', () => {
  const table = ['| Item | Fee |', '|------|-----|', '| Late fee | 35 EUR |', '| Cleaning | 180 EUR |'].join('\n');
  const answer = `The lease sets two fees in the table below.\n${table}\nThe notice period is 60 days for either party.`;
  const trace = makeSession([{ say: answer }]);
  const report = buildReport({ trace, docs: [leaseDoc()] });
  assert.equal(report.claims.length, 2);
  assert.equal(report.stats.tableRowsSkipped, 3);
  assert.ok(report.notChecked.some((n) => /3 table rows/.test(n)));
  const none = buildReport({ trace: makeSession([{ say: 'The notice period is 60 days for either party.' }]), docs: [leaseDoc()] });
  assert.equal(none.stats.tableRowsSkipped, 0);
  assert.ok(!none.notChecked.some((n) => /table row/.test(n)));

  const inFile = makeSession([{ tool: 'Write', input: { file_path: 'C:/work/lease/summary.md', content: `# Summary\n${table}\n` }, output: 'File created successfully.' }, { say: 'Done.' }]);
  const fileReport = buildReport({ trace: inFile, docs: [leaseDoc()] });
  assert.equal(fileReport.stats.tableRowsSkipped, 3);
  assert.ok(fileReport.notChecked.some((n) => /3 table rows/.test(n)));
  // a table inside a code block was never going to be checked and is not counted
  assert.equal(buildReport({ trace: makeSession([{ say: '```\n| a | b |\n```\nThe notice period is 60 days for either party.' }]), docs: [leaseDoc()] }).stats.tableRowsSkipped, 0);
});

test('cli: relative --doc path (like npm run demo) still resolves and matches the session read', () => {
  const relDir = path.join(dir, 'rel-demo');
  makeDemo(relDir);
  const r = spawnSync(process.execPath, [cli, 'report', 'rel-demo/11111111-2222-4333-8444-555555555555.jsonl', '--doc', 'rel-demo/lease.md', '--out', path.join(relDir, 'out.html')], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /read 41% of lease\.md/);
});
