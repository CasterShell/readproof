// Blind labelling page: lets a person mark every statement beside the document, without seeing any judge answers.
// No imports: the CLI inlines this file into the single-file HTML page.
// Every value goes into the DOM with textContent, never as markup.

export const VALID_LABELS = ['supported', 'not_supported', 'cant_tell'];

const CHOICES = [
  { key: '1', value: 'supported', label: 'Supported', tone: 'ok',
    rubric: 'The document states it.' },
  { key: '2', value: 'not_supported', label: 'Not supported', tone: 'bad',
    rubric: 'The document contradicts it, or it is a claim about the document that the document does not contain.' },
  { key: '3', value: 'cant_tell', label: "Can't tell", tone: 'dim',
    rubric: "It is not a claim about the document (an offer, an opinion, or a note about the model's own steps), or the text shown here is not enough to decide. When unsure, choose Can't tell." },
];

const CHOICE_MAP = Object.fromEntries(CHOICES.map((c) => [c.value, c]));

/** Strip a report down to ONLY what a person needs to label blindly: title, document text, and statements. */
export function blindReport(report) {
  return {
    title: String(report?.title || 'Label statements'),
    documents: (report?.documents || []).map((d) => ({
      name: String(d?.name || ''),
      unit: d?.unit === 'page' ? 'page' : 'line',
      lines: Array.isArray(d?.lines) ? d.lines.map((l) => (l == null ? null : String(l))) : null,
    })),
    claims: (report?.claims || []).map((c) => ({
      id: String(c?.id ?? ''),
      text: String(c?.text ?? ''),
    })),
  };
}

/** Validate that every statement has a valid label and build the labels.json object accepted by `readproof agreement`. */
export function buildLabelsOutput(payload, answers, now = new Date().toISOString()) {
  const claims = payload?.claims || [];
  const missing = [];
  const labels = [];
  for (let i = 0; i < claims.length; i++) {
    const c = claims[i];
    const label = answers instanceof Map ? answers.get(c.id) : answers?.[c.id];
    if (!VALID_LABELS.includes(label)) missing.push({ index: i, id: c.id });
    else labels.push({ id: c.id, text: c.text, label });
  }
  if (missing.length) {
    const left = missing.length;
    return {
      ok: false,
      missing,
      error: `${left} of ${claims.length} statement${claims.length === 1 ? '' : 's'} still ${left === 1 ? 'needs' : 'need'} a label. Mark every statement before saving.`,
    };
  }
  return {
    ok: true,
    data: {
      how: 'For each statement set "label" to supported, not_supported or cant_tell. Do this before you look at the judge\'s answers.',
      labelledAt: now,
      docs: (payload?.documents || []).map((d) => d.name).filter(Boolean),
      labels,
    },
  };
}

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

/** Render the interactive blind labelling page into `root`. */
export function renderLabelPage(payload, root) {
  root.textContent = '';
  const claims = payload.claims || [];
  const docs = payload.documents || [];
  const answers = new Map();
  let activeIdx = 0;
  let activeDoc = 0;
  let hits = [];
  let hitIdx = -1;

  // ---- header
  const head = el('header', 'label-head');
  head.append(el('p', 'eyebrow', 'readproof · blind labelling'));
  head.append(el('h1', null, payload.title || 'Label statements'));
  head.append(el('p', 'meta', 'Check each statement against the document yourself. No judge answers are in this page.'));
  root.append(head);

  // ---- plain-language 3-class rubric
  const rubric = el('section', 'rubric');
  rubric.setAttribute('aria-label', 'How to label each statement');
  for (const ch of CHOICES) {
    const box = el('div', 'rubric-item t-' + ch.tone);
    const title = el('p', 'rubric-title');
    title.append(el('kbd', 'keycap', ch.key), el('span', 'pill t-' + ch.tone, ch.label));
    box.append(title, el('p', 'rubric-desc', ch.rubric));
    rubric.append(box);
  }
  root.append(rubric);

  // ---- sticky progress & save toolbar
  const bar = el('section', 'label-bar');
  const barTop = el('div', 'label-bar-top');
  const progWrap = el('div', 'progress-wrap');
  const progText = el('p', 'progress-text', `0 of ${claims.length} labelled`);
  const progTrack = el('div', 'progress-track');
  progTrack.setAttribute('role', 'progressbar');
  progTrack.setAttribute('aria-valuemin', '0');
  progTrack.setAttribute('aria-valuemax', String(claims.length));
  progTrack.setAttribute('aria-valuenow', '0');
  const progFill = el('div', 'progress-fill');
  progTrack.append(progFill);
  progWrap.append(progText, progTrack);

  const actions = el('div', 'label-actions');
  const nextBtn = el('button', 'btn-secondary', 'Next unlabelled');
  nextBtn.type = 'button';
  const saveBtn = el('button', 'btn-primary', 'Save labels.json');
  saveBtn.type = 'button';
  actions.append(nextBtn, saveBtn);
  barTop.append(progWrap, actions);

  const keysHint = el('p', 'meta keys-hint', 'Keyboard: 1 Supported · 2 Not supported · 3 Can\'t tell · j / k or ↑ / ↓ move between statements · / search document');
  const status = el('p', 'status-msg');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  bar.append(barTop, keysHint, status);
  root.append(bar);

  // ---- two-column side-by-side workspace
  const work = el('div', 'label-workspace');
  const claimsPane = el('section', 'claims-pane');
  claimsPane.setAttribute('aria-label', 'Statements to label');
  const docPane = el('aside', 'doc-pane');
  docPane.setAttribute('aria-label', 'Document');
  work.append(claimsPane, docPane);
  root.append(work);

  // ---- claims list
  const cardRefs = [];

  function setStatus(msg, tone) {
    status.textContent = msg;
    status.className = 'status-msg' + (tone ? ' is-' + tone : '');
  }

  function updateProgress() {
    const done = answers.size;
    progText.textContent = `${done} of ${claims.length} labelled`;
    progTrack.setAttribute('aria-valuenow', String(done));
    progFill.style.width = claims.length ? `${(done / claims.length) * 100}%` : '100%';
    nextBtn.disabled = done >= claims.length;
  }

  function setActive(idx) {
    if (!cardRefs.length) return;
    activeIdx = Math.max(0, Math.min(cardRefs.length - 1, idx));
    cardRefs.forEach((ref, i) => ref.fieldset.classList.toggle('is-active', i === activeIdx));
  }

  function focusClaim(idx, moveFocus = true) {
    if (!cardRefs.length) return;
    setActive(idx);
    const ref = cardRefs[activeIdx];
    ref.fieldset.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (moveFocus) {
      const checked = ref.radios.find((r) => r.checked);
      (checked || ref.radios[0]).focus({ preventScroll: true });
    }
  }

  function pickLabel(idx, value, focusRadio = false) {
    const ref = cardRefs[idx];
    if (!ref) return;
    const radio = ref.radios.find((r) => r.value === value);
    if (!radio) return;
    radio.checked = true;
    answers.set(ref.claim.id, value);
    const ch = CHOICE_MAP[value];
    ref.state.textContent = ch.label;
    ref.state.className = 'pill t-' + ch.tone;
    ref.fieldset.classList.remove('is-missing');
    ref.fieldset.classList.add('is-labelled');
    setActive(idx);
    if (focusRadio) radio.focus({ preventScroll: true });
    updateProgress();
    if (answers.size === claims.length && status.classList.contains('is-error')) setStatus('', '');
  }

  if (!claims.length) {
    claimsPane.append(el('p', 'none', 'This report has no statements to label.'));
  } else {
    claims.forEach((c, idx) => {
      const fs = el('fieldset', 'claim-card' + (idx === 0 ? ' is-active' : ''));
      fs.dataset.claimId = c.id;
      const leg = el('legend', 'claim-legend');
      const num = el('span', 'claim-num', `Statement ${idx + 1} of ${claims.length}`);
      const state = el('span', 'claim-state meta', 'Not labelled yet');
      leg.append(num, state);
      fs.append(leg);
      fs.append(el('p', 'quote', c.text));

      const group = el('div', 'choices');
      const radios = [];
      for (const ch of CHOICES) {
        const lbl = el('label', 'choice t-' + ch.tone);
        const inp = el('input');
        inp.type = 'radio';
        inp.name = `claim-${idx}`;
        inp.value = ch.value;
        inp.addEventListener('change', () => { if (inp.checked) pickLabel(idx, ch.value, false); });
        lbl.append(inp, el('kbd', 'keycap', ch.key), el('span', null, ch.label));
        group.append(lbl);
        radios.push(inp);
      }
      fs.append(group);
      fs.addEventListener('focusin', () => setActive(idx));
      fs.addEventListener('click', () => setActive(idx));
      claimsPane.append(fs);
      cardRefs.push({ claim: c, fieldset: fs, state, radios });
    });
  }

  updateProgress();

  nextBtn.addEventListener('click', () => {
    const first = claims.findIndex((c) => !answers.has(c.id));
    if (first >= 0) focusClaim(first, true);
  });

  saveBtn.addEventListener('click', () => {
    const res = buildLabelsOutput(payload, answers);
    if (!res.ok) {
      const missingIds = new Set(res.missing.map((m) => m.id));
      for (const ref of cardRefs) ref.fieldset.classList.toggle('is-missing', missingIds.has(ref.claim.id));
      setStatus(res.error, 'error');
      focusClaim(res.missing[0].index, true);
      return;
    }
    for (const ref of cardRefs) ref.fieldset.classList.remove('is-missing');
    const json = JSON.stringify(res.data, null, 1) + '\n';
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = el('a');
    a.href = url;
    a.download = 'labels.json';
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(`Saved labels.json (${res.data.labels.length} statement${res.data.labels.length === 1 ? '' : 's'}). Next, run: readproof agreement <report.json> labels.json`, 'ok');
  });

  // ---- document viewer pane
  const docHead = el('div', 'doc-pane-head');
  docHead.append(el('h2', null, docs.length > 1 ? 'Documents' : 'Document'));
  docPane.append(docHead);

  let searchInput = null;

  if (!docs.length) {
    docPane.append(el('p', 'none', 'No document text is included in this file. Open the document alongside this page to check each statement.'));
  } else {
    const tabButtons = [];
    if (docs.length > 1) {
      const tabs = el('div', 'doc-tabs');
      tabs.setAttribute('role', 'tablist');
      tabs.setAttribute('aria-label', 'Documents');
      docs.forEach((d, i) => {
        const b = el('button', 'doc-tab' + (i === 0 ? ' is-selected' : ''), d.name || `Document ${i + 1}`);
        b.type = 'button';
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
        b.addEventListener('click', () => {
          activeDoc = i;
          tabButtons.forEach((tb, j) => {
            tb.classList.toggle('is-selected', j === i);
            tb.setAttribute('aria-selected', j === i ? 'true' : 'false');
          });
          renderDoc();
        });
        tabs.append(b);
        tabButtons.push(b);
      });
      docPane.append(tabs);
    } else {
      docPane.append(el('p', 'doc-single-name', docs[0].name || 'Document'));
    }

    const searchBar = el('div', 'doc-search');
    searchInput = el('input', 'search-input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search document text…';
    searchInput.setAttribute('aria-label', 'Search document text');

    const prevHit = el('button', 'btn-small', '↑');
    prevHit.type = 'button';
    prevHit.title = 'Previous match';
    prevHit.setAttribute('aria-label', 'Previous match');
    const nextHit = el('button', 'btn-small', '↓');
    nextHit.type = 'button';
    nextHit.title = 'Next match';
    nextHit.setAttribute('aria-label', 'Next match');

    const filterLabel = el('label', 'search-toggle');
    const filterOnly = el('input');
    filterOnly.type = 'checkbox';
    filterLabel.append(filterOnly, document.createTextNode(' Only matching lines'));

    const searchCount = el('span', 'meta search-count', '');
    searchBar.append(searchInput, prevHit, nextHit, filterLabel, searchCount);
    docPane.append(searchBar);

    const docBody = el('div', 'doc-body');
    docBody.setAttribute('role', 'region');
    docBody.setAttribute('aria-label', 'Document text');
    docPane.append(docBody);

    function highlightHit(idx) {
      if (!hits.length) return;
      hitIdx = (idx + hits.length) % hits.length;
      hits.forEach((m, i) => m.classList.toggle('is-current', i === hitIdx));
      hits[hitIdx].scrollIntoView({ block: 'center', behavior: 'smooth' });
      searchCount.textContent = `${hitIdx + 1} of ${hits.length} match${hits.length === 1 ? '' : 'es'}`;
    }

    function appendHighlighted(target, line, query) {
      if (!query) { target.textContent = line; return; }
      const lower = line.toLowerCase();
      const q = query.toLowerCase();
      let pos = 0;
      while (pos < line.length) {
        const at = lower.indexOf(q, pos);
        if (at < 0) { target.append(document.createTextNode(line.slice(pos))); break; }
        if (at > pos) target.append(document.createTextNode(line.slice(pos, at)));
        const m = el('mark', 'hit', line.slice(at, at + q.length));
        target.append(m);
        hits.push(m);
        pos = at + q.length;
      }
    }

    function renderDoc() {
      docBody.textContent = '';
      hits = [];
      hitIdx = -1;
      const doc = docs[activeDoc];
      const q = searchInput.value.trim();
      const onlyMatches = filterOnly.checked && q.length > 0;

      if (!Array.isArray(doc.lines)) {
        searchCount.textContent = '';
        prevHit.disabled = true;
        nextHit.disabled = true;
        docBody.append(el('p', 'none', `Page text is not included for this PDF (${doc.name}). Open the PDF alongside this page to check each statement.`));
        return;
      }
      if (doc.lines.every((l) => l == null)) {
        searchCount.textContent = '';
        prevHit.disabled = true;
        nextHit.disabled = true;
        docBody.append(el('p', 'none', `The text of ${doc.name} was not included in this report. Pass --doc when creating the report, or open the file alongside this page.`));
        return;
      }

      const pre = el('pre', 'doc-text');
      const lowerQ = q.toLowerCase();
      let gapStart = null;
      let shownLines = 0;

      const flushGap = (endLine) => {
        if (gapStart == null) return;
        const msg = gapStart === endLine
          ? `Line ${gapStart} was not included in this file.`
          : `Lines ${gapStart}–${endLine} were not included in this file.`;
        pre.append(el('span', 'doc-gap', msg + '\n'));
        gapStart = null;
      };

      doc.lines.forEach((line, i) => {
        const n = i + 1;
        if (line == null) {
          if (!onlyMatches) gapStart ??= n;
          return;
        }
        if (onlyMatches && !line.toLowerCase().includes(lowerQ)) return;
        flushGap(n - 1);
        const row = el('span', 'ln');
        row.dataset.n = String(n);
        appendHighlighted(row, line, q);
        row.append(document.createTextNode('\n'));
        pre.append(row);
        shownLines++;
      });
      flushGap(doc.lines.length);

      if (onlyMatches && shownLines === 0) {
        docBody.append(el('p', 'none', `No lines match "${q}".`));
      } else {
        docBody.append(pre);
      }

      prevHit.disabled = hits.length === 0;
      nextHit.disabled = hits.length === 0;
      if (!q) searchCount.textContent = `${doc.lines.filter((l) => l != null).length} lines`;
      else if (!hits.length) searchCount.textContent = 'No matches';
      else highlightHit(0);
    }

    searchInput.addEventListener('input', renderDoc);
    filterOnly.addEventListener('change', renderDoc);
    prevHit.addEventListener('click', () => highlightHit(hitIdx - 1));
    nextHit.addEventListener('click', () => highlightHit(hitIdx + 1));
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && hits.length) {
        e.preventDefault();
        highlightHit(e.shiftKey ? hitIdx - 1 : hitIdx + 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        searchInput.blur();
        focusClaim(activeIdx, true);
      }
    });

    renderDoc();
  }

  // ---- keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = e.target?.tagName;
    const isTextInput = tag === 'TEXTAREA' || (tag === 'INPUT' && (e.target.type === 'search' || e.target.type === 'text'));
    if (isTextInput) return;

    if (e.key === '/' && searchInput) {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
      return;
    }
    if (!claims.length) return;

    if (e.key === '1' || e.key === '2' || e.key === '3') {
      e.preventDefault();
      pickLabel(activeIdx, CHOICES[Number(e.key) - 1].value, true);
    } else if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault();
      focusClaim(activeIdx + 1, true);
    } else if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault();
      focusClaim(activeIdx - 1, true);
    }
  });
}
