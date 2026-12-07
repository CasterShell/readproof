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
import * as judgeMod from '../src/node/judge.js';
const { runJudge, resolveCommand, BUILTIN_JUDGES } = judgeMod;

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
      { encoding: 'utf8' });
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
  const example = JSON.parse(fs.readFileSync(path.resolve('readproof.example.json'), 'utf8'));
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
