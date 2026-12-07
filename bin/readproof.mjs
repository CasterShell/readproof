#!/usr/bin/env node
// readproof: what did the model actually read?
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildReport, summarize } from '../src/report.js';
import { redactDeep } from '../src/redact.js';
import { judgePrompt, parseJudgeReply, applyJudge, labelsTemplate, agreement } from '../src/claims.js';
import { loadTrace, loadDoc, discoverSessions } from '../src/node/load.js';
import { runJudge, BUILTIN_JUDGES } from '../src/node/judge.js';
import { toHtml, toLabelHtml } from '../src/node/html.js';

const HELP = `readproof: what did the model actually read?

  readproof list [--limit N] [--home DIR]
      your recent Claude Code and Codex sessions, newest first, with the folder each ran in and where the file is

  readproof latest [--home DIR]
      the path of your newest session

  readproof report <session.jsonl | folder | --latest> [--doc <file>]... [options]
      --latest              use your newest Claude Code or Codex session instead of giving a path
      --home DIR            look for sessions under DIR instead of your home folder (or set READPROOF_HOME)
      --doc <file>          a document the model was given (repeat for more). Text or PDF.
      --judge <name>        ask a judge model about statements code could not settle (e.g. claude)
      --config <file>       judges defined in a JSON file (see readproof.example.json)
      --calibration <file>  agreement figures made by "readproof agreement"
      --title <text>        heading for the report
      --out <file.html>     where to write the page (default: report.html)
      --json <file.json>    also write the report data

  readproof labels <report.json> [--out labels.json | labels.html] [--html]
      a sheet or self-contained HTML page for a person to mark each statement, without the judge's answers on it

  readproof agreement <report.json> <labels.json> [<report.json> <labels.json>]... [--out calibration.json]
      how often each judge agreed with the person

A report made from a real session holds what that session held. Check it before you share it.`;

const FLAGS = new Set(['html', 'latest']);

function parseArgs(argv) {
  const pos = [], opt = { doc: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (FLAGS.has(k)) { opt[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined) fail(`--${k} needs a value`);
    if (k === 'doc') opt.doc.push(v); else opt[k] = v;
  }
  return { pos, opt };
}
function fail(msg) { console.error(`readproof: ${msg}`); process.exit(2); }
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { fail(`cannot read ${p}: ${e.message}`); } };
const write = (p, s) => { fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true }); fs.writeFileSync(p, s); };

const [cmd, ...rest] = process.argv.slice(2);
const { pos, opt } = parseArgs(rest);

if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); process.exit(0); }

const HARNESS = { 'claude-code': 'Claude Code', codex: 'Codex' };
const two = (n) => String(n).padStart(2, '0');
const stamp = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };
const size = (b) => (b < 1024 ? `${b} bytes` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);
const home = () => opt.home || process.env.READPROOF_HOME || undefined;
const sessions = (limit) => discoverSessions({ homeDir: home(), limit });
const noSessions = () => `no Claude Code or Codex sessions found under ${path.join(home() || os.homedir(), '.claude', 'projects')} or ${path.join(home() || os.homedir(), '.codex', 'sessions')}`;
const newest = () => sessions(1)[0] || fail(noSessions());

if (cmd === 'list') {
  let limit = 10;
  if (opt.limit !== undefined) {
    if (!/^\d+$/.test(opt.limit) || +opt.limit < 1) fail('--limit needs a whole number of 1 or more');
    limit = +opt.limit;
  }
  const found = sessions(limit);
  if (!found.length) console.log(`No Claude Code or Codex sessions found. Looked in ${path.join(home() || os.homedir(), '.claude', 'projects')} and ${path.join(home() || os.homedir(), '.codex', 'sessions')}.`);
  else {
    console.log(`Your most recent sessions, newest first:\n`);
    found.forEach((s, i) => {
      console.log(`${String(i + 1).padStart(2)}. ${stamp(s.mtime)}  ${HARNESS[s.harness].padEnd(11)}  ${s.project || '(unknown folder)'}  (${size(s.size)})`);
      console.log(`    ${s.path}`);
    });
    console.log(`\nTo report on one: readproof report <path> --doc <the document>   (or: readproof report --latest --doc <the document>)`);
  }
} else if (cmd === 'latest') {
  console.log(newest().path);
} else if (cmd === 'report') {
  if (opt.latest && pos.length) fail('give either a session path or --latest, not both');
  if (!opt.latest && pos.length !== 1) fail('report needs one session file or folder (or --latest)');
  if (opt.latest) {
    const s = newest();
    pos.push(s.path);
    console.error(`Using your newest session: ${s.path} (${HARNESS[s.harness]}, ${s.project || 'unknown folder'}, ${stamp(s.mtime)})`);
  }
  if (!fs.existsSync(pos[0])) fail(`no such file or folder: ${pos[0]}`);
  for (const d of opt.doc) if (!fs.existsSync(d)) fail(`no such document: ${d}`);
  const trace = loadTrace(pos[0]);
  if (!trace.threads.length) fail('no supported session records (Claude Code or Codex) found in that file');
  const docs = await Promise.all(opt.doc.map(loadDoc));
  const report = buildReport({ trace, docs, generatedAt: new Date().toISOString(), title: opt.title || docs.map((d) => path.basename(d.path)).join(', ') });

  if (opt.judge) {
    const judges = [...(opt.config ? readJson(opt.config).judges || [] : []), ...BUILTIN_JUDGES];
    const judge = judges.find((j) => j.name === opt.judge);
    if (!judge) fail(`no judge named "${opt.judge}". Known: ${judges.map((j) => j.name).join(', ')}`);
    const { prompt, ids, cut } = judgePrompt(report.claims, report.documents);
    if (ids.length) {
      console.error(`Asking judge "${judge.name}" about ${ids.length} statement(s)…`);
      const r = runJudge(judge, prompt);
      const answers = r.ok ? parseJudgeReply(r.stdout) : null;
      if (!r.ok) console.error(`readproof: ${r.error}`);
      else if (!answers) console.error('readproof: the judge reply was not the JSON asked for; those statements are marked "can\'t tell".');
      applyJudge(report.claims, report.documents, answers || [], judge.name);
    }
    report.judge = judge.name;
    report.judgeCut = cut;
    if (opt.calibration) report.calibration = readJson(opt.calibration);
    // A judge can repeat a secret in its reason, so everything is checked again before anything is written.
    report.stats.secretsRemoved = (report.stats.secretsRemoved || 0) + redactDeep(report);
    summarize(report);
  }

  const out = opt.out || 'report.html';
  write(out, toHtml(report));
  if (opt.json) write(opt.json, JSON.stringify(report, null, 1));
  const s = report.summary;
  console.log([s.read, s.failed, s.said, s.second].join('\n'));
  console.log(`\nReport: ${out}`);
} else if (cmd === 'labels') {
  if (pos.length !== 1) fail('labels needs one report.json');
  const asHtml = Boolean(opt.html) || /\.html?$/i.test(opt.out || '');
  const out = opt.out || (asHtml ? 'labels.html' : 'labels.json');
  if (asHtml) {
    write(out, toLabelHtml(readJson(pos[0])));
    console.log(`Open ${out} in a browser to label each statement and save labels.json, then run: readproof agreement ${pos[0]} labels.json`);
  } else {
    write(out, JSON.stringify(labelsTemplate(readJson(pos[0])), null, 1));
    console.log(`Fill in the "label" of each statement in ${out}, then run: readproof agreement ${pos[0]} ${out}`);
  }
} else if (cmd === 'agreement') {
  if (!pos.length || pos.length % 2) fail('agreement needs pairs: <report.json> <labels.json>');
  const pairs = [];
  for (let i = 0; i < pos.length; i += 2) pairs.push({ report: readJson(pos[i]), labels: readJson(pos[i + 1]) });
  let res;
  try {
    res = agreement(pairs, { warn: (m) => console.error(`readproof: ${m}`) });
  } catch (e) {
    fail(e.message);
  }
  if (!Object.keys(res).length) console.log('No statement has both a judge answer and a label.');
  for (const [name, j] of Object.entries(res)) {
    const where = j.docs?.length ? ` on ${j.docs.join(', ')}` : '';
    const when = j.date ? ` (${j.date})` : '';
    const failed = Number.isInteger(j.notSupported) ? `; passed ${j.dangerous.length} of ${j.notSupported} failed by the person` : '';
    console.log(`${name}: agreed with the person on ${j.agree} of ${j.total}${where}${when}${failed}`);
    for (const t of j.dangerous) console.log(`  judge passed, person failed: ${t}`);
  }
  if (opt.out) write(opt.out, JSON.stringify(res, null, 1));
} else fail(`unknown command "${cmd}". Run: readproof help`);
