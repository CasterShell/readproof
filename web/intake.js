// Sorts dropped files into sessions, helper metadata, documents and a pre-built report.
// Pure: it takes names and bytes and returns data. No DOM, no Node imports, no network.
import { estimatePdfPages } from '../src/pdf.js';

// What a file is, judged by its name alone. Extensions are matched without regard to case.
export function fileKind(name) {
  const n = String(name).toLowerCase();
  if (n.endsWith('.meta.json')) return 'meta';
  if (n.endsWith('.jsonl')) return 'session';
  if (n.endsWith('.json')) return 'json';
  if (n.endsWith('.pdf')) return 'pdf';
  return 'doc';
}

// A .json file counts as a finished report only if it has all four parts a report has.
export function isReportShape(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
    && !!v.summary && typeof v.summary === 'object'
    && Array.isArray(v.documents) && Array.isArray(v.claims) && Array.isArray(v.failures);
}

// Text, or null when the bytes are not UTF-8 text (a Word or Excel file, an image, and so on).
export function decodeUtf8(bytes) {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}

const skipNote = (name) => `${name} was left out: it is not plain text (a Word or Excel file, for example). Save it as a .txt, .md or PDF file and add it again.`;
const lower = (s) => s.toLowerCase();

// items: [{ name, bytes: Uint8Array }]. Returns { report, sessions, docs, skipped }.
export async function sortInputs(items) {
  const skipped = [], docs = [], sessions = [], metas = new Map();
  const texts = new Map();
  let report = null;
  for (const it of items) {
    if (it.name.startsWith('.')) continue; // hidden files such as .DS_Store
    const kind = fileKind(it.name);
    if (kind === 'pdf') continue;
    const text = decodeUtf8(it.bytes);
    if (text == null) { skipped.push(skipNote(it.name)); continue; }
    texts.set(it, text);
  }
  for (const it of items) {
    const kind = fileKind(it.name), text = texts.get(it);
    if (it.name.startsWith('.')) continue;
    if (kind === 'pdf') {
      const pages = estimatePdfPages(it.bytes);
      docs.push({ path: it.name, pages: pages ?? undefined, note: pages ? 'The page count is an estimate made in the browser.' : 'The page count could not be worked out in the browser.' });
    } else if (text == null) continue;
    else if (kind === 'meta') {
      try { metas.set(lower(it.name.replace(/\.meta\.json$/i, '')), JSON.parse(text)); } catch { /* ignore a broken meta file */ }
    } else if (kind === 'session') {
      sessions.push({ name: it.name, text });
    } else if (kind === 'json') {
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* not JSON: audit it as text */ }
      if (!report && isReportShape(parsed)) report = parsed;
      else docs.push({ path: it.name, text });
    } else docs.push({ path: it.name, text });
  }
  if (report) return { report, sessions: [], docs: [], skipped };
  return {
    report: null,
    sessions: sessions.map((s) => ({
      path: (/^agent-/i.test(s.name) ? 'subagents/' : '') + s.name,
      text: s.text,
      meta: metas.get(lower(s.name.replace(/\.jsonl$/i, ''))),
    })),
    docs,
    skipped,
  };
}
