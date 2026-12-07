// How much of each document was actually loaded, line by line (pages for PDFs).
// Built only from recorded reads: an attached file that was never read counts as 0%.

export const normPath = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
export const baseName = (p) => String(p || '').replace(/\\/g, '/').split('/').pop();

// Strongest state wins. "helper": only a helper agent read it, the main model got that helper's report.
// "lost": read, but before the model's memory was compacted, so the detail may be gone.
export const STATES = ['never', 'search', 'lost', 'helper', 'read'];
const RANK = Object.fromEntries(STATES.map((s, i) => [s, i]));
export const LOADED = new Set(['read', 'helper', 'lost']);

const splitLines = (text) => { const l = text.replace(/\r\n?/g, '\n').split('\n'); if (l.length > 1 && l.at(-1) === '') l.pop(); return l; };

export function parsePages(spec) {
  if (spec == null || !String(spec).trim()) return null;
  const out = new Set();
  for (const part of String(spec).split(',')) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) continue;
    const a = +m[1], b = +(m[2] ?? m[1]);
    if (a < 1 || b < a) continue;
    for (let i = a; i <= b && out.size < 5000; i++) out.add(i);
  }
  return out.size ? out : null;
}

function runs(states) {
  const out = [];
  for (let i = 0; i < states.length; i++) {
    const last = out.at(-1);
    if (last && last.state === states[i]) last.to = i + 1; else out.push({ from: i + 1, to: i + 1, state: states[i] });
  }
  return out;
}

const cleanPath = (p) => normPath(p).replace(/^(?:\.\/)+/, '');
const isAbsolute = (p) => /^(?:[a-z]:)?\//.test(p) || p.startsWith('~');

/**
 * How well two paths name the same file: 3 exact, 2 one ends with the other's folders and name,
 * 1 same file name only (the folders are unknown or differ), 0 not the same file.
 * A relative path with a folder in it ("docs/README.md") says where the file is, so another folder never matches it.
 */
export function pathMatch(a, b) {
  const x = cleanPath(a), y = cleanPath(b);
  if (!x || !y) return 0;
  if (x === y) return 3;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.includes('/') && long.endsWith('/' + short)) return 2;
  if (baseName(x) !== baseName(y)) return 0;
  const pinned = (p, other) => !isAbsolute(p) && p.includes('/') && other.includes('/');
  return pinned(x, y) || pinned(y, x) ? 0 : 1;
}

/** Pick, for each wanted document, the recorded files that are it. A file name alone only counts when it is unambiguous. */
function matchDocs(docs, records) {
  const sameName = (d) => docs.filter((o) => baseName(cleanPath(o.path)) === baseName(cleanPath(d.path))).length;
  return docs.map((doc) => {
    const scored = records.map((r) => ({ r, tier: pathMatch(doc.path, r.path) })).filter((x) => x.tier);
    const strong = scored.filter((x) => x.tier >= 2).map((x) => x.r);
    if (strong.length) return { doc, recs: strong, notes: [] };
    const weak = scored.map((x) => x.r);
    if (!weak.length) return { doc, recs: [], notes: [] };
    const name = baseName(doc.path);
    if (sameName(doc) > 1) return { doc, recs: [], notes: [`More than one document is named ${name}, so a read of a file with that name alone was not counted. Give each document its full path.`] };
    if (weak.length > 1) return { doc, recs: [], notes: [`The session read more than one file named ${name} (${weak.map((r) => r.path).join(', ')}), so none was counted for this document.`] };
    const placed = cleanPath(doc.path).includes('/');
    return { doc, recs: weak, notes: placed ? [`Matched to ${weak[0].path} by file name only: the session read it from a different folder than ${doc.path}.`] : [] };
  });
}

/**
 * docs = [{ path, text?, pages? }] the documents the person cares about (optional).
 * With no docs, every file the session read is reported.
 */
export function coverage(trace, docs = []) {
  const threads = new Map(trace.threads.map((t) => [t.id, t]));
  const found = new Map(); // normPath -> { path, reads, hits }
  const entry = (p) => { const k = normPath(p); if (!found.has(k)) found.set(k, { path: p, reads: [], hits: [] }); return found.get(k); };

  for (const th of trace.threads) {
    const compactions = th.spans.filter((s) => s.kind === 'compaction').map((s) => s.start);
    for (const s of th.spans) {
      if (s.kind !== 'tool' || s.error) continue;
      if (s.read) {
        const lost = compactions.some((c) => c > s.start);
        entry(s.read.filePath).reads.push({ span: s.id, at: s.start, model: s.model, thread: th.id,
          state: lost ? 'lost' : th.kind === 'sub' ? 'helper' : 'read', ...s.read });
      } else if (s.grep && s.grep.mode === 'content') {
        const single = /\.[a-z0-9]{1,6}$/i.test(s.input?.path || '') ? s.input.path : null;
        for (const line of s.grep.content.split('\n')) {
          const multi = line.match(/^(.+?\.[A-Za-z0-9]{1,6})[:-](\d+)[:-]/);
          const one = single && line.match(/^(\d+)[:-]/);
          if (multi) entry(multi[1]).hits.push({ span: s.id, line: +multi[2] });
          else if (one) entry(single).hits.push({ span: s.id, line: +one[1] });
        }
      }
    }
  }

  const wanted = docs.length
    ? matchDocs(docs, [...found.values()])
    : [...found.values()].filter((f) => f.reads.length).map((f) => ({ doc: { path: f.path }, recs: [f], notes: [] }));

  return wanted.map(({ doc, recs, notes: matchNotes }) => {
    const reads = recs.flatMap((r) => r.reads).sort((a, b) => (a.at < b.at ? -1 : 1));
    const hits = recs.flatMap((r) => r.hits);
    const out = { path: recs[0]?.path || doc.path, name: baseName(doc.path), provided: doc.text != null || doc.pages != null || doc.pageCount != null,
      notes: [...(doc.note ? [doc.note] : []), ...matchNotes], reads: [] };

    if (/\.pdf$/i.test(doc.path) || reads.some((r) => r.pdf)) {
      out.reads = reads.map((r) => ({ span: r.span, at: r.at, model: r.model, thread: r.thread, state: r.state,
        helper: threads.get(r.thread)?.kind === 'sub', basis: r.basis || 'recorded', via: r.via || 'read', pages: r.pages }));
      return pdfCoverage(out, doc, reads);
    }

    const fileLines = doc.text != null ? splitLines(doc.text) : null;
    const totals = [...new Set(reads.map((r) => r.totalLines).filter(Number.isFinite))];
    const totalKnown = !!fileLines || totals.length > 0;
    const total = fileLines ? fileLines.length : totals.at(-1) ?? Math.max(0, ...reads.filter((r) => Number.isFinite(r.startLine)).map((r) => r.startLine + r.numLines - 1));
    if (!totalKnown) out.notes.push('The session did not record how long this file is. Provide the file to get a percentage.');
    if (totals.length > 1) out.notes.push(`The file changed length during the session (${totals.join(' → ')} lines).`);
    if (fileLines && totals.length && totals.at(-1) !== fileLines.length)
      out.notes.push(`The file you provided has ${fileLines.length} lines, but the session saw ${totals.at(-1)}. It may have changed since; line positions can be off.`);

    const resolvedReads = reads.map((r) => {
      if (!r.fromEnd) return r;
      if (!totalKnown) return { ...r, startLine: null };
      const numLines = Math.min(r.numLines, total);
      return { ...r, startLine: Math.max(1, total - numLines + 1), numLines };
    });

    out.reads = resolvedReads.map((r) => ({ span: r.span, at: r.at, model: r.model, thread: r.thread, state: r.state,
      helper: threads.get(r.thread)?.kind === 'sub', basis: r.basis || 'recorded', via: r.via || 'read',
      ...(Number.isFinite(r.startLine) ? { from: r.startLine, to: r.startLine + r.numLines - 1 }
        : r.fromEnd ? { tailLines: r.numLines } : {}) }));

    const inferredReads = resolvedReads.filter((r) => r.basis === 'inferred' || r.via === 'shell');
    if (inferredReads.length) {
      out.notes.push(inferredReads.length === resolvedReads.length
        ? 'Coverage for this file was worked out from shell commands, not recorded exactly.'
        : 'Part of this file\'s coverage was worked out from shell commands, not recorded exactly.');
    }
    if (resolvedReads.some((r) => r.fromEnd && !Number.isFinite(r.startLine))) {
      out.notes.push('A shell command read the end of this file, but its line numbers could not be placed without the file\'s full length. Provide the file to count those lines.');
    }

    const states = new Array(total).fill('never');
    const lines = fileLines ? fileLines.slice() : new Array(total).fill(null);
    const up = (i, st) => { if (i >= 0 && i < total && RANK[st] > RANK[states[i]]) states[i] = st; };
    let mismatch = 0;
    for (const r of resolvedReads) {
      if (!Number.isFinite(r.startLine)) continue;
      const got = r.content != null ? splitLines(r.content) : [];
      const offset = r.fromEnd ? Math.max(0, got.length - r.numLines) : 0;
      for (let k = 0; k < r.numLines; k++) {
        const i = r.startLine - 1 + k;
        up(i, r.state);
        if (i < total && got[offset + k] != null) { if (fileLines) { if (fileLines[i] !== got[offset + k]) mismatch++; } else lines[i] = got[offset + k]; }
      }
    }
    if (mismatch) out.notes.push(`${mismatch} line(s) the session read differ from the file you provided, so the file changed after it was read.`);
    for (const h of hits) up(h.line - 1, 'search');

    const count = (st) => states.filter((s) => s === st).length;
    const main = count('read');
    const loaded = main + count('helper') + count('lost');
    return { ...out, kind: 'text', unit: 'line', total, totalKnown, lines,
      counts: Object.fromEntries(STATES.map((s) => [s, count(s)])),
      pctMain: totalKnown ? pct(main, total) : null, pctLoaded: totalKnown ? pct(loaded, total) : null, ranges: runs(states) };
  });
}

function pdfCoverage(out, doc, reads) {
  const pageText = Array.isArray(doc.pages) ? doc.pages.map((p) => (p == null ? null : String(p))) : null;
  const total = Number.isFinite(doc.pageCount) ? doc.pageCount
    : Number.isFinite(doc.pages) ? doc.pages
      : pageText ? pageText.length : null;
  const hasText = !!(pageText && pageText.some((p) => p && p.trim()));
  const textStatus = hasText ? 'extracted' : pageText ? 'empty' : 'none';
  if (textStatus === 'empty') {
    out.notes.push('No text could be extracted from this PDF (it may be scanned images). Quotes and statements could not be checked against its text.');
  }
  const states = new Array(total ?? 0).fill('never');
  let whole = false;
  let wholeState = 'never';
  const seen = new Map();
  for (const r of reads) {
    if (r.pages == null) {
      whole = true;
      if (RANK[r.state] > RANK[wholeState]) wholeState = r.state;
      if (total) {
        for (let i = 0; i < total; i++) if (RANK[r.state] > RANK[states[i]]) states[i] = r.state;
      }
      continue;
    }
    const pages = parsePages(r.pages);
    if (!pages) continue;
    for (const p of pages) {
      if (!seen.has(p) || RANK[r.state] > RANK[seen.get(p)]) seen.set(p, r.state);
      if (total && p <= total && RANK[r.state] > RANK[states[p - 1]]) states[p - 1] = r.state;
    }
  }
  const base = { ...out, kind: 'pdf', unit: 'page', total, lines: hasText ? pageText : null, textStatus };
  if (total == null) {
    if (whole) {
      out.notes.push(wholeState === 'read'
        ? 'The session read this PDF without naming pages, so it loaded the whole file.'
        : wholeState === 'helper'
          ? 'A helper agent read this PDF without naming pages, so it loaded the whole file; the main model only got its report.'
          : 'The session read this PDF without naming pages before its memory was summarized, so it loaded the whole file, though detail may be forgotten.');
    } else {
      out.notes.push('Total page count is unknown. Provide the PDF to get a percentage.');
    }
    const pagesRead = [...seen.keys()].sort((a, b) => a - b);
    const anyMain = [...seen.values()].includes('read');
    const pctMain = whole ? (wholeState === 'read' ? 100 : anyMain ? null : 0) : null;
    return { ...base, counts: null, pctMain, pctLoaded: whole ? 100 : null,
      ranges: runs(pagesRead.length ? Array.from({ length: pagesRead.at(-1) }, (_, i) => seen.get(i + 1) || 'never') : []) };
  }
  const count = (st) => states.filter((s) => s === st).length;
  const main = count('read'), loaded = main + count('helper') + count('lost');
  return { ...base, counts: Object.fromEntries(STATES.map((s) => [s, count(s)])),
    pctMain: pct(main, total), pctLoaded: pct(loaded, total), ranges: runs(states) };
}

const pct = (n, total) => (total ? Math.round((n / total) * 100) : 0);

/** State of one line or page of a covered document. */
export function stateAt(doc, n) {
  const r = doc.ranges.find((x) => n >= x.from && n <= x.to);
  return r ? r.state : 'never';
}
