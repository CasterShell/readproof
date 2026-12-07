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

export async function loadDoc(p) {
  if (!/\.pdf$/i.test(p)) return { path: p, text: fs.readFileSync(p, 'utf8') };
  const bytes = new Uint8Array(fs.readFileSync(p));
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: true }).promise;
    return { path: p, pages: pdf.numPages };
  } catch {
    const pages = estimatePdfPages(bytes);
    return { path: p, pages: pages ?? undefined, note: pages ? 'The page count was estimated without a PDF library. Install pdfjs-dist for an exact count.' : 'The page count could not be worked out. Install pdfjs-dist.' };
  }
}
