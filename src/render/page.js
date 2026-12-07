// Draws a report into the page. No imports: the CLI inlines this file into the single-file report.
// Every value goes in with textContent, so nothing a session said can become markup.

const VERDICT = {
  supported: ['ok', 'Supported by the document'],
  supported_unread: ['warn', 'In the document, but in a part the model never read'],
  unread_part: ['warn', 'About a part the model never read'],
  not_supported: ['bad', 'Not supported by the document'],
  cant_tell: ['dim', "Can't tell"],
  not_checked: ['dim', 'Not checked'],
};
const STATE = {
  read: 'Read by the model',
  helper: 'Read only by a helper agent',
  lost: 'Read, then possibly forgotten',
  search: 'Seen only as a search hit',
  never: 'Never loaded',
};
const HANDOFF = { checked: 'Checked', replaced: 'Replaced', delegated: 'Handed off', switched: 'Model changed', advised: 'Advisor' };

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
// Always show UTC, even when a timestamp carries another offset (10:00+02:00 is 08:00 UTC).
const time = (t) => {
  if (!t) return '';
  const ms = Date.parse(t);
  if (Number.isFinite(ms)) return `${new Date(ms).toISOString().slice(11, 19)} UTC`;
  const m = /^\d{4}-\d\d-\d\d[T ](\d\d:\d\d:\d\d)/.exec(String(t));
  return m ? `${m[1]} UTC` : '';
};
const range = (r) => (r.from === r.to ? `${r.from}` : `${r.from}–${r.to}`);

export function render(report, root) {
  root.textContent = '';
  const threadKind = new Map((report.timeline || []).map((t) => [t.id, t.kind]));
  const threadLabel = (id) => (threadKind.get(id) === 'sub' || id?.startsWith('agent-') ? 'helper agent' : 'main thread');
  const proofOf = (id, note) => {
    const p = report.proof?.[id];
    if (!p) return null;
    const d = el('details', 'proof');
    d.append(el('summary', null, 'Show the recorded step'));
    const who = [time(p.at), p.model, threadLabel(p.thread)].filter(Boolean).join(' · ');
    d.append(el('p', 'meta', who));
    if (p.name) d.append(el('p', 'meta', `Tool: ${p.name}`));
    if (note) d.append(el('p', 'meta', note));
    for (const [k, v] of [['Sent', p.input], ['Came back', p.output], ['Said', p.text]]) if (v) { d.append(el('p', 'k', k)); d.append(el('pre', null, v)); }
    return d;
  };

  // ---- header and the four sentences
  const head = el('header');
  head.append(el('p', 'eyebrow', 'What the model actually read'));
  head.append(el('h1', null, report.title || 'Session report'));
  head.append(el('p', 'meta', [report.generatedAt && `Made ${report.generatedAt.slice(0, 10)}`, `Source: ${report.harness} session`,
    report.judge ? `Judge: ${report.judge}` : 'No judge model'].filter(Boolean).join(' · ')));
  root.append(head);

  const s = report.summary;
  const cards = el('section', 'cards');
  for (const [href, k, v] of [['#docs', 'How much it read', s.read], ['#fail', 'Where it failed', s.failed], ['#said', 'What it said', s.said], ['#second', 'Who checked it', s.second]]) {
    const a = el('a', 'card'); a.href = href; a.append(el('h2', null, k), el('p', null, v)); cards.append(a);
  }
  root.append(cards);

  // ---- documents
  const docs = section(root, 'docs', 'How much of each document it read');
  const isNone = report.readRanges === 'none';
  const isEst = report.readRanges === 'estimated';
  if (isNone) docs.append(el('p', 'note', 'This session format does not record which lines were read, so coverage could not be measured.'));
  else if (isEst) docs.append(el('p', 'note', 'This session format does not record exact read ranges, so the figures below are an estimate.'));
  if (!isNone) {
    const legend = el('p', 'legend');
    for (const st of Object.keys(STATE)) { const i = el('span', 'key'); i.append(el('i', 'sw s-' + st), document.createTextNode(STATE[st])); legend.append(i); }
    docs.append(legend);
  }
  if (!report.documents.length && !isNone) docs.append(el('p', 'none', isEst ? 'No clear document reads were recorded.' : 'The session read no documents.'));
  for (const [docIdx, d] of report.documents.entries()) {
    const box = el('article', 'doc');
    const h = el('h3', null, d.name);
    if (isNone) h.append(el('span', 'meta', d.total != null ? `coverage not recorded · ${d.total} ${d.unit}${d.total === 1 ? '' : 's'}` : 'coverage not recorded'));
    else if (d.total != null && d.pctMain != null) h.append(el('span', 'big', `${d.pctMain}%`), el('span', 'meta', ` ${isEst ? 'estimated ' : ''}read by the model · ${d.total} ${d.unit}${d.total === 1 ? '' : 's'}`));
    else h.append(el('span', 'meta', 'full length not recorded'));
    box.append(h);
    box.append(el('p', 'path', d.path));
    if (!isNone && d.total && d.pctMain != null) {
      const bar = el('div', 'bar'); bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', d.ranges.map((r) => `${d.unit}s ${range(r)}: ${STATE[r.state]}`).join('; '));
      for (const r of d.ranges) { const seg = el('i', 's-' + r.state); seg.style.flexGrow = String(r.to - r.from + 1); seg.title = `${d.unit}s ${range(r)}: ${STATE[r.state]}`; bar.append(seg); }
      box.append(bar);
    }
    for (const n of d.notes) box.append(el('p', 'note', n));
    if (!isNone) for (const r of d.ranges) {
      const det = el('details', 'range s-' + r.state);
      const sum = el('summary');
      const reads = d.reads.filter((x) => (x.from != null ? x.from <= r.to && x.to >= r.from : !x.tailLines) && r.state !== 'never' && r.state !== 'search');
      const inferred = reads.filter((x) => x.basis === 'inferred' || x.via === 'shell');
      sum.append(el('b', null, `${d.unit === 'page' ? 'Pages' : 'Lines'} ${range(r)}`), el('span', 'tag', STATE[r.state]), el('span', 'meta', `${r.to - r.from + 1} ${d.unit}${r.to > r.from ? 's' : ''}`));
      if (inferred.length) sum.append(el('span', 'meta', inferred.length === reads.length ? 'worked out from a shell command' : 'partly worked out from a shell command'));
      det.append(sum);
      if (d.lines) {
        const known = d.lines.slice(r.from - 1, r.to);
        if (known.every((l) => l == null)) det.append(el('p', 'none', 'The session never loaded this part and the document was not provided, so its text is unknown.'));
        else { const pre = el('pre', 'text'); known.forEach((l, i) => { const row = el('span', 'ln'); row.dataset.n = String(r.from + i); row.id = lineId(docIdx, r.from + i); row.textContent = (l ?? '') + '\n'; pre.append(row); }); det.append(pre); }
      } else det.append(el('p', 'none', d.textStatus === 'empty' ? 'No text could be extracted from these pages (the PDF may be scanned images).' : 'Page text was not extracted for this PDF.'));
      for (const x of reads.slice(0, 3)) {
        const p = proofOf(x.span, x.basis === 'inferred' || x.via === 'shell' ? 'Worked out from a shell command, not recorded exactly.' : null);
        if (p) det.append(p);
      }
      box.append(det);
    }
    for (const x of d.reads.filter((r) => r.tailLines)) {
      const p = proofOf(x.span, 'Worked out from a shell command, not recorded exactly.');
      if (p) box.append(p);
    }
    docs.append(box);
  }

  // ---- failures
  const fail = section(root, 'fail', 'Where it failed');
  if (!report.failures.length) fail.append(el('p', 'none', 'No failed step was recorded.'));
  for (const f of report.failures) {
    const row = el('article', 'item');
    row.append(el('p', 'label', f.label));
    row.append(el('p', 'meta', [time(f.at), threadLabel(f.thread), f.model].filter(Boolean).join(' · ')));
    if (f.detail) row.append(el('p', 'detail', f.detail));
    const p = proofOf(f.span); if (p) row.append(p);
    fail.append(row);
  }

  // ---- statements
  const said = section(root, 'said', 'What it said, checked against the document');
  if (!report.claims.length) said.append(el('p', 'none', 'The model made no statements to check.'));
  const order = ['not_supported', 'unread_part', 'supported_unread', 'cant_tell', 'not_checked', 'supported'];
  for (const c of report.claims.slice().sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict))) {
    const [tone, label] = VERDICT[c.verdict] || VERDICT.cant_tell;
    const row = el('article', 'item claim t-' + tone);
    row.append(el('p', 'quote', c.text));
    const v = el('p', 'verdict'); v.append(el('span', 'pill t-' + tone, label));
    const meta = [
      c.source?.kind === 'file' && c.source.file ? `written to ${c.source.file}` : null,
      c.decidedBy === 'code' ? 'decided by a code check' : c.decidedBy ? `judged by ${c.decidedBy.slice(6)}` : 'no check ran',
    ].filter(Boolean).join(' · ');
    v.append(el('span', 'meta', meta));
    row.append(v);
    if (c.reason) row.append(el('p', 'detail', c.reason));
    for (const f of c.flags || []) row.append(el('p', 'note', f));
    if (c.evidence) {
      const docIdx = report.documents.findIndex((d) => d.name === c.evidence.doc);
      const unit = report.documents[docIdx]?.unit || 'line';
      const a = el('a', 'jump', `Go to ${c.evidence.doc}, ${c.evidence.from === c.evidence.to ? unit : unit + 's'} ${range(c.evidence)}`);
      if (docIdx >= 0) {
        const id = lineId(docIdx, c.evidence.from);
        a.href = `#${id}`;
        a.addEventListener('click', (e) => {
          const t = document.getElementById(id);
          if (!t) return;
          e.preventDefault?.();
          const d = t.closest('details'); if (d) d.open = true;
          if (typeof location !== 'undefined') location.hash = id;
          t.scrollIntoView?.({ block: 'center' });
        });
      }
      row.append(a);
    }
    const p = proofOf(c.span); if (p) row.append(p);
    said.append(row);
  }

  // ---- second model
  const second = section(root, 'second', 'Where another model came in');
  const lanes = report.timeline || [];
  const t0 = Math.min(...lanes.map((t) => Date.parse(t.start)).filter(Number.isFinite));
  const t1 = Math.max(...lanes.map((t) => Date.parse(t.end)).filter(Number.isFinite));
  if (Number.isFinite(t0) && t1 > t0) {
    const tl = el('div', 'timeline');
    tl.setAttribute('role', 'region'); tl.setAttribute('aria-label', 'When the main thread and any helper agents were working');
    for (const t of lanes) {
      const row = el('div', 'lane');
      row.append(el('span', 'who', `${t.label}${t.models?.length ? ' · ' + t.models.join(', ') : ''}`));
      const track = el('span', 'track');
      const [s, e] = [Date.parse(t.start), Date.parse(t.end)];
      if (Number.isFinite(s) && Number.isFinite(e)) { // a lane with no usable times gets an empty track, never NaN%
        const bar = el('i', t.kind === 'main' ? 'main' : 'sub');
        bar.style.left = `${Math.min(100, Math.max(0, ((s - t0) / (t1 - t0)) * 100))}%`;
        bar.style.width = `${Math.min(100, Math.max(0.8, ((e - s) / (t1 - t0)) * 100))}%`;
        track.append(bar);
      }
      row.append(track); tl.append(row);
    }
    second.append(tl);
  }
  if (!report.handoffs.length) second.append(el('p', 'none', 'No other model or agent took part.'));
  for (const h of report.handoffs) {
    const row = el('article', 'item');
    const l = el('p', 'label'); l.append(el('span', 'pill t-' + (h.kind === 'replaced' ? 'warn' : 'ok'), HANDOFF[h.kind] || h.kind), document.createTextNode(' ' + h.label)); row.append(l);
    row.append(el('p', 'meta', [time(h.at), h.basis === 'inferred' ? 'worked out from the order of events, not stated in the session' : 'stated in the session'].join(' · ')));
    const p = proofOf(h.span); if (p) row.append(p);
    second.append(row);
  }

  // ---- limits
  const nc = section(root, 'limits', 'What this report could not check');
  const ul = el('ul'); for (const n of report.notChecked) ul.append(el('li', null, n)); nc.append(ul);
}

// Element ids use the document's position, not its file name: names can hold spaces, # or %, and two documents can share one.
function lineId(docIdx, n) { return `L-${docIdx}-${n}`; }

function section(root, id, title) { const s = el('section', 'block'); s.id = id; s.append(el('h2', null, title)); root.append(s); return s; }
