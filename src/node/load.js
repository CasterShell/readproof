// The only module that touches the disk. Everything else takes text.
import fs from 'node:fs';
import path from 'node:path';
import { estimatePdfPages } from '../pdf.js';
import { parseSession } from '../adapters/index.js';

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const sessionFile = (p) => ({ path: p, text: fs.readFileSync(p, 'utf8'), meta: readJson(p.replace(/\.jsonl$/, '.meta.json')) });

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

/** A session .jsonl (its subagent threads are found beside it) or a folder of session files. */
export function loadSession(p) {
  const st = fs.statSync(p);
  if (st.isDirectory()) return walk(p).sort().map(sessionFile);
  const files = [sessionFile(p)];
  const side = p.replace(/\.jsonl$/, '');
  if (fs.existsSync(side) && fs.statSync(side).isDirectory()) files.push(...walk(side).sort().map(sessionFile));
  return files;
}

/** Load session files from disk and auto-detect the harness adapter from their contents. */
export function loadTrace(p) {
  return parseSession(loadSession(p));
}

function joinPdfItems(items) {
  let out = '';
  for (const it of items) {
    if (typeof it?.str !== 'string') continue;
    if (out && it.str && !/\s$/.test(out) && !/^\s/.test(it.str)) out += ' ';
    out += it.str;
    if (it.hasEOL) out += '\n';
  }
  return out.trim();
}

export async function loadDoc(p, opts) {
  if (!/\.pdf$/i.test(p)) return { path: p, text: fs.readFileSync(p, 'utf8') };
  const bytes = new Uint8Array(fs.readFileSync(p));
  const injected = opts && typeof opts === 'object' ? opts.pdfjs : null;
  let pdfjs = injected;
  if (!pdfjs) {
    try {
      pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    } catch (err) {
      const pageCount = estimatePdfPages(bytes);
      const missing = err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND';
      const note = missing
        ? (pageCount
          ? 'The page count was estimated without a PDF library, and PDF text could not be extracted. Install pdfjs-dist for exact page counts and text checking.'
          : 'The page count and text could not be read without a PDF library. Install pdfjs-dist.')
        : `Could not load pdfjs-dist (${err?.message || 'load error'}).${pageCount ? ' The page count was estimated from the raw file, and PDF text could not be checked.' : ' Page count and text could not be read.'}`;
      return { path: p, pageCount: pageCount ?? undefined, pages: pageCount ?? undefined, note };
    }
  }
  let loadingTask, pdf;
  try {
    loadingTask = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: true, verbosity: 0 });
    pdf = await loadingTask.promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      try {
        const content = await page.getTextContent();
        pages.push(joinPdfItems(content?.items || []));
      } finally {
        if (typeof page.cleanup === 'function') page.cleanup();
      }
    }
    return { path: p, pageCount: pdf.numPages, pages };
  } catch (err) {
    const pageCount = estimatePdfPages(bytes);
    const note = `Could not read this PDF (${err?.message || 'parse error'}).${pageCount ? ' The page count was estimated from the raw file, and PDF text could not be checked.' : ' Page count and text could not be read.'}`;
    return { path: p, pageCount: pageCount ?? undefined, pages: pageCount ?? undefined, note };
  } finally {
    try {
      if (pdf && typeof pdf.destroy === 'function') await pdf.destroy();
      else if (loadingTask && typeof loadingTask.destroy === 'function') await loadingTask.destroy();
    } catch { /* ignore cleanup errors */ }
  }
}
