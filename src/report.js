// Puts the four answers into one report object: the only thing the page reads.

import { coverage, baseName } from './coverage.js';
import { failures, isRealFailure } from './failures.js';
import { extractClaims, tableRowsSkipped } from './claims.js';
import { handoffs } from './handoffs.js';
import { redactDeep, redactText } from './redact.js';

export const REPORT_VERSION = 1;
const CUT = 1500;
// Secrets are blanked before the cut, so a key whose end falls past the cut is still caught. tally.n counts them.
const cut = (v, tally) => {
  const r = redactText(typeof v === 'string' ? v : JSON.stringify(v ?? ''));
  tally.n += r.count;
  const s = r.text;
  return s.length <= CUT ? s : `${s.slice(0, CUT)} …[+${s.length - CUT} characters cut]`;
};
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const span = (r) => (r.from === r.to ? `${r.from}` : `${r.from}–${r.to}`);

/** trace + docs -> report. docs = [{ path, text?, pages? }]. Pass generatedAt so the output is repeatable. */
export function buildReport({ trace, docs = [], generatedAt = '', title = '' }) {
  const documents = coverage(trace, docs);
  const report = {
    version: REPORT_VERSION, generatedAt, title, harness: trace.harness, readRanges: trace.capabilities.readRanges,
    docsProvided: docs.length > 0, judge: null, calibration: null,
    documents, failures: failures(trace), claims: extractClaims(trace, documents, { inputDocs: docs }), handoffs: handoffs(trace),
    timeline: trace.threads.map((t) => ({ id: t.id, kind: t.kind, start: t.start, end: t.end, models: t.models,
      label: t.kind === 'main' ? 'Main model' : t.description || t.agentType || 'Helper agent' })),
    proof: {}, summary: null, notChecked: [], stats: {},
  };

  const shell = trace.threads.flatMap((t) => t.spans).filter((s) => s.kind === 'tool' && !s.read && !s.grep && /^(Bash|PowerShell|WebFetch|exec_command|shell_command|shell|local_shell_call)$/.test(s.name));
  report.stats = {
    badLines: trace.threads.reduce((n, t) => n + (t.badLines || 0), 0),
    tableRowsSkipped: tableRowsSkipped(trace, documents, { inputDocs: docs }),
    shellTouches: documents.map((d) => {
      const counted = new Set(d.reads.filter((r) => r.via === 'shell').map((r) => r.span));
      return { name: d.name, n: shell.filter((s) => !counted.has(s.id) && JSON.stringify(s.input).includes(d.name)).length };
    }).filter((x) => x.n),
  };

  // Keep the recorded step behind every flag, so a reader can go from a claim to what was stored.
  const spans = new Map(trace.threads.flatMap((t) => t.spans.map((s) => [s.id, s])));
  const wanted = new Set([...documents.flatMap((d) => d.reads.map((r) => r.span)), ...report.failures.map((f) => f.span),
    ...report.claims.map((c) => c.span), ...report.handoffs.map((h) => h.span)].filter(Boolean));
  const tally = { n: 0 };
  for (const id of wanted) {
    const s = spans.get(id);
    if (!s) continue;
    report.proof[id] = { at: s.start, thread: s.thread, model: s.model || null, kind: s.kind, name: s.name || null,
      input: s.kind === 'tool' ? cut(s.input, tally) : null, output: s.kind === 'tool' ? cut(s.output, tally) : null, text: s.text ? cut(s.text, tally) : null };
  }

  report.stats.secretsRemoved = tally.n + redactDeep(report);
  return summarize(report);
}

const docList = (names) => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

function calibrationSentence(judgeName, c, docs) {
  const agree = c.agree ?? c.agreed ?? 0;
  const dang = Array.isArray(c.dangerous) ? c.dangerous.length : 0;
  let head = `The judge (${judgeName}) agreed with a person on ${agree} of ${c.total} labelled statements`;
  if (Number.isInteger(c.notSupported)) {
    head += c.notSupported === 0 && dang === 0
      ? ' (none were failed by the person).'
      : `, and passed ${dang} of ${c.notSupported} that the person failed.`;
  } else {
    head += dang ? `, and passed ${dang} that the person failed.` : ', and passed none that the person failed.';
  }

  const calDocs = Array.isArray(c.docs) ? c.docs.map((d) => baseName(d).trim()).filter(Boolean) : [];
  const rawDate = c.date || c.measuredAt;
  const date = typeof rawDate === 'string' && rawDate.trim() ? rawDate.trim().slice(0, 10) : '';
  if (!calDocs.length) {
    return `${head} ${date ? `Measured on ${date}; which documents were labelled was not recorded.` : 'Which documents were labelled was not recorded.'}`;
  }

  const measured = `Measured on ${docList(calDocs)}${date ? ` (${date})` : ''}`;
  const repDocs = [...new Set(docs.map((d) => baseName(d.name || d.path).trim()).filter(Boolean))];
  if (!repDocs.length) return `${head} ${measured}.`;

  const calSet = new Set(calDocs.map((d) => d.toLowerCase()));
  const missing = repDocs.filter((d) => !calSet.has(d.toLowerCase()));
  if (!missing.length) return `${head} ${measured}.`;
  if (missing.length === repDocs.length) {
    const other = calDocs.length === 1 ? 'a different document' : 'other documents';
    const target = repDocs.length === 1 ? 'the one in this report' : 'the ones in this report';
    return `${head} ${measured}; those labels were made on ${other} than ${target}.`;
  }
  return `${head} ${measured}; ${docList(missing)} in this report ${missing.length === 1 ? 'was' : 'were'} not part of those labels.`;
}

/** (Re)write the four plain sentences and the list of what was not checked. Call again after a judge has run. */
export function summarize(report) {
  const { documents: docs, claims, handoffs: hs } = report;

  const primary = report.docsProvided ? docs : docs.slice().sort((a, b) => (b.total || 0) - (a.total || 0)).slice(0, 3);
  const est = report.readRanges === 'estimated';
  let read;
  if (report.readRanges === 'none') {
    read = 'This session format does not record which lines were read, so coverage cannot be measured.';
  } else {
    const readParts = primary.map((d) => {
      const unit = d.unit;
      if (!d.reads.length) return est ? `No clear read of ${d.name} was recorded (coverage is an estimate for this session format).` : `The model never opened ${d.name}.`;
      const hasShell = d.reads.some((r) => r.via === 'shell' || r.basis === 'inferred');
      const onlyShell = hasShell && d.reads.every((r) => r.via === 'shell' || r.basis === 'inferred');
      const shellNote = !hasShell ? '' : onlyShell
        ? ' Coverage was worked out from shell commands, not recorded exactly.'
        : ' Part of this coverage was worked out from shell commands, not recorded exactly.';
      if (d.total == null) return d.pctLoaded === 100
        ? (d.pctMain === 100 ? `The model loaded ${est ? 'an estimated ' : ''}all of ${d.name}.` : `The session loaded ${est ? 'an estimated ' : ''}all of ${d.name}, though not by the main model in full memory.`)
        : `The model read ${est ? 'an estimated ' : ''}${unit}s ${d.ranges.filter((r) => r.state !== 'never').map(span).join(', ')} of ${d.name}; the total is unknown.`;
      const mine = d.ranges.filter((r) => r.state === 'read');
      if (d.totalKnown === false) {
        const loadedRanges = d.ranges.filter((r) => r.state !== 'never' && r.state !== 'search');
        if (!loadedRanges.length) return `The session read the end of ${d.name} through a shell command, but the file's full length was not recorded.`;
        return `The session loaded ${est ? 'an estimated ' : ''}${unit}s ${loadedRanges.slice(0, 3).map(span).join(', ')} of ${d.name}; the file's full length was not recorded.${shellNote}`;
      }
      let s = d.counts.read
        ? `The model read ${est ? 'an estimated ' : ''}${d.pctMain}% of ${d.name} (${unit}s ${mine.slice(0, 3).map(span).join(', ')}${mine.length > 3 ? ', …' : ''} of ${d.total}).`
        : `The main model read none of ${d.name} itself${est ? ' directly' : ''}.`;
      if (d.counts.helper) s += ` A helper agent read another ${plural(d.counts.helper, unit)}; the main model only got its report.`;
      if (d.counts.lost) s += ` ${plural(d.counts.lost, unit)} ${d.counts.lost === 1 ? 'was' : 'were'} read before its memory was summarized and may be forgotten.`;
      if (d.counts.never + d.counts.search) s += ` ${plural(d.counts.never + d.counts.search, unit)} ${d.counts.never + d.counts.search === 1 ? 'was' : 'were'} never loaded.`;
      return s + shellNote;
    });
    read = readParts.length ? readParts.join(' ') : (est ? 'No clear document reads were recorded (coverage is an estimate for this session format).' : 'The session read no documents.');
  }

  const real = report.failures.filter(isRealFailure);
  const other = report.failures.length - real.length;
  const failed = (real.length ? `${plural(real.length, 'step')} failed.` : 'No step failed.')
    + (other ? ` ${plural(other, 'other event')} worth knowing (a person stepping in, or memory being summarized).` : '');

  const n = (v) => claims.filter((c) => c.verdict === v).length;
  let said;
  if (!claims.length) said = 'The model made no statements to check.';
  else {
    const bits = [`${n('not_supported')} of ${plural(claims.length, 'statement')} ${n('not_supported') === 1 || claims.length === 1 ? 'is' : 'are'} not supported by the document`];
    if (n('unread_part') + n('supported_unread')) bits.push(`${n('unread_part') + n('supported_unread')} ${n('unread_part') + n('supported_unread') === 1 ? 'is' : 'are'} about parts it never read`);
    if (n('cant_tell')) bits.push(`${n('cant_tell')} could not be decided`);
    if (n('not_checked')) bits.push(`${n('not_checked')} ${n('not_checked') === 1 ? 'was' : 'were'} not checked (${report.judge ? 'no document text was available for the judge' : 'no judge model was run'})`);
    said = bits.join('; ') + '.';
  }

  const checks = hs.filter((h) => h.kind === 'checked'), replaced = hs.filter((h) => h.kind === 'replaced'), helpers = hs.filter((h) => h.kind === 'delegated');
  let second;
  if (checks.length) {
    const who = checks.some((c) => c.otherModel) ? `A different model (${checks.find((c) => c.otherModel).by})` : 'A second agent on the same model';
    second = `${who} checked the work${checks.length > 1 ? ` ${checks.length} times` : ''}`
      + (replaced.length ? `, and ${plural(replaced.length, 'file')} ${replaced.length === 1 ? 'was' : 'were'} rewritten afterwards.` : ', and nothing was rewritten afterwards.');
  } else if (replaced.length) second = `No check was recorded, but ${plural(replaced.length, 'file')} written by one agent ${replaced.length === 1 ? 'was' : 'were'} rewritten after another stepped in.`;
  else second = 'No other model checked this work.';
  if (helpers.length) second += ` ${plural(helpers.length, 'part')} of the job ${helpers.length === 1 ? 'was' : 'were'} handed to helper agents.`;

  report.summary = { read, failed, said, second };

  const nc = [];
  if (report.readRanges === 'none') nc.push('This kind of session does not record which lines were read, so document coverage could not be measured.');
  else if (report.readRanges === 'estimated') nc.push('This kind of session does not record exact read ranges, so coverage is an estimate.');
  if (!report.docsProvided) nc.push('No document was provided. Unread parts are shown as blank, and a quote missing from the read parts cannot be ruled out.');
  if (!report.judge && claims.some((c) => c.verdict === 'not_checked')) nc.push('No judge model was run. Only quotes and line or page references were checked, by code.');
  if (report.judge && n('not_checked')) nc.push(`The judge could not check ${plural(n('not_checked'), 'statement')} because no document text was available.`);
  if (report.stats.tableRowsSkipped) nc.push(`${plural(report.stats.tableRowsSkipped, 'table row')} in Markdown tables ${report.stats.tableRowsSkipped === 1 ? 'was' : 'were'} not checked.`);
  if (report.judge && !report.calibration?.[report.judge]) nc.push(`The judge (${report.judge}) has not been compared with a person's own labels, so its error rate is unknown. A judge is another model and can be wrong.`);
  if (report.judge && report.calibration?.[report.judge]) nc.push(calibrationSentence(report.judge, report.calibration[report.judge], docs));
  if (report.judgeCut) nc.push('The documents were too long to show the judge in full, so some statements were judged against the first part only.');
  nc.push('Only final answers and the last version of prose files the model wrote or edited were checked, not code files or what the model said along the way.');
  const shellDocs = docs.filter((d) => d.reads.some((r) => r.via === 'shell' || r.basis === 'inferred'));
  if (shellDocs.length) nc.push(`Coverage for ${shellDocs.map((d) => d.name).join(', ')} includes reading worked out from shell commands, not recorded exactly.`);
  for (const t of report.stats.shellTouches || []) nc.push(`${plural(t.n, 'shell or web step')} mentioned ${t.name}. Reading done that way is not counted as coverage.`);
  if (docs.some((d) => d.kind === 'pdf')) nc.push('For PDFs, coverage is by page. Whether the model took in every word on a page is not known.');
  for (const d of docs.filter((x) => x.kind === 'pdf' && x.textStatus === 'empty'))
    nc.push(`No text could be extracted from ${d.name} (it may be scanned images), so statements were not checked against its text.`);
  for (const d of docs.filter((x) => x.kind === 'pdf' && !x.lines && x.textStatus !== 'empty'))
    nc.push(`Text was not extracted from ${d.name}, so statements were not checked against its text. Install pdfjs-dist to check PDF text on the command line.`);
  nc.push('Reading a line is not the same as using it. This report shows what was loaded, not what was understood.');
  if (report.stats.badLines) nc.push(`${plural(report.stats.badLines, 'line')} of the session file could not be read.`);
  if (report.stats.secretsRemoved) nc.push(`${plural(report.stats.secretsRemoved, 'thing')} that looked like a password or key ${report.stats.secretsRemoved === 1 ? 'was' : 'were'} removed. Others may remain: check before you share this report.`);
  report.notChecked = nc;
  return report;
}

export { baseName };
