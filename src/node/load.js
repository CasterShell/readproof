// The only module that touches the disk. Everything else takes text.
import fs from 'node:fs';
import os from 'node:os';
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

const HEAD_BYTES = 256 * 1024;
const readHead = (p) => {
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
  } finally { fs.closeSync(fd); }
};
const lastFolder = (cwd) => String(cwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';

/** The folder a session ran in, taken from the start of the file, and whether it is a Codex helper thread. */
function peek(p) {
  let head = '';
  try { head = readHead(p); } catch { return { folder: '', helper: false }; }
  const m = head.match(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/);
  let folder = '';
  try { folder = m ? lastFolder(JSON.parse(m[1])) : ''; } catch { /* unreadable folder name */ }
  const first = head.split('\n', 1)[0];
  return { folder, helper: /"source"\s*:\s*\{\s*"subagent"/.test(first) };
}

function jsonlFiles(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'subagents') jsonlFiles(p, out); } else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

/**
 * The Claude Code and Codex sessions kept under a home folder, newest first.
 * Helper (subagent) threads are left out: they are found beside their main session when it is loaded.
 * Returns { path, harness, mtime (ms since 1970), project (the folder it ran in), size (bytes) }.
 */
export function discoverSessions({ homeDir = os.homedir(), limit } = {}) {
  const found = [];
  const claudeRoot = path.join(homeDir, '.claude', 'projects');
  for (const p of jsonlFiles(claudeRoot)) {
    found.push({ p, harness: 'claude-code', hash: path.relative(claudeRoot, p).split(path.sep)[0] });
  }
  for (const p of jsonlFiles(path.join(homeDir, '.codex', 'sessions'))) found.push({ p, harness: 'codex', hash: '' });
  const out = [];
  for (const f of found) {
    let st;
    try { st = fs.statSync(f.p); } catch { continue; }
    out.push({ path: f.p, harness: f.harness, mtime: st.mtimeMs, size: st.size, hash: f.hash });
  }
  out.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
  const result = [];
  for (const s of out) {
    if (Number.isInteger(limit) && limit >= 0 && result.length >= limit) break;
    const { folder, helper } = peek(s.path);
    if (s.harness === 'codex' && helper) continue;
    result.push({ path: s.path, harness: s.harness, mtime: s.mtime, project: folder || s.hash, size: s.size });
  }
  return result;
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
  const full = path.resolve(p);
  if (!/\.pdf$/i.test(full)) return { path: full, text: fs.readFileSync(full, 'utf8') };
  const bytes = new Uint8Array(fs.readFileSync(full));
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
      return { path: full, pageCount: pageCount ?? undefined, pages: pageCount ?? undefined, note };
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
    return { path: full, pageCount: pdf.numPages, pages };
  } catch (err) {
    const pageCount = estimatePdfPages(bytes);
    const note = `Could not read this PDF (${err?.message || 'parse error'}).${pageCount ? ' The page count was estimated from the raw file, and PDF text could not be checked.' : ' Page count and text could not be read.'}`;
    return { path: full, pageCount: pageCount ?? undefined, pages: pageCount ?? undefined, note };
  } finally {
    try {
      if (pdf && typeof pdf.destroy === 'function') await pdf.destroy();
      else if (loadingTask && typeof loadingTask.destroy === 'function') await loadingTask.destroy();
    } catch { /* ignore cleanup errors */ }
  }
}
