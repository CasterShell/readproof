// The web app: the same modules as the command-line tool, run in the browser on dropped files.
// No fetch, no upload. Statement judging needs a model, so here statements get code checks only,
// unless the dropped file is a report.json that the command-line tool already judged.
import { parseSession } from '../src/adapters/index.js';
import { buildReport } from '../src/report.js';
import { render } from '../src/render/page.js';
import { sortInputs } from './intake.js';

const drop = document.getElementById('drop');
const input = document.getElementById('input');
const list = document.getElementById('files');
const app = document.getElementById('app');
const status = document.getElementById('status');
const clear = document.getElementById('clear');
const held = new Map(); // key (folder path or name) -> File, so files can be added in more than one drop
const MAX_FILES = 300; // a dropped folder is read to this many files, so a huge folder cannot freeze the page
let latest = 0; // each run gets a number, so a slow older run cannot overwrite a newer one

document.getElementById('pick').addEventListener('click', () => input.click());
input.addEventListener('change', () => {
  const picked = [...input.files].map((f) => ({ file: f, key: f.webkitRelativePath || f.name }));
  input.value = ''; // so choosing the same file again still fires a change
  take(picked);
});
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => {
  // Everything that reads the drop must happen now: the browser empties it once this handler returns.
  const dt = e.dataTransfer;
  const entries = [...(dt.items || [])].map((i) => (typeof i.webkitGetAsEntry === 'function' ? i.webkitGetAsEntry() : null));
  const plain = [...dt.files].map((f) => ({ file: f, key: f.webkitRelativePath || f.name }));
  take(entries.length && entries.every(Boolean) ? readEntries(entries) : plain);
});
clear.addEventListener('click', () => {
  latest++;
  held.clear();
  input.value = '';
  app.textContent = '';
  status.textContent = '';
  showFiles();
});

// ---- folders: walk dropped directories, keeping files only
async function readEntries(entries) {
  const out = [];
  const state = { capped: false };
  const walk = async (entry) => {
    if (out.length >= MAX_FILES) { state.capped = true; return; }
    if (entry.name.startsWith('.')) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, key: (entry.fullPath || file.name).replace(/^\//, '') });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child);
      }
    }
  };
  for (const e of entries) await walk(e);
  out.capped = state.capped;
  return out;
}

async function take(pending) {
  const mine = ++latest;
  try {
    const found = await pending;
    for (const { file, key } of found) held.set(key, file);
    if (found.capped) setStatus(`Only the first ${MAX_FILES} files in that folder were read.`);
    showFiles();
    await run(mine, found.capped ? `Only the first ${MAX_FILES} files in that folder were read.` : '');
  } catch (err) {
    if (mine === latest) { app.textContent = ''; setStatus(`Could not read those files: ${err.message}`); }
  }
}

function showFiles() {
  list.textContent = '';
  for (const [key, file] of held) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = key;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${key}`);
    remove.addEventListener('click', () => {
      held.delete(key);
      showFiles();
      if (!held.size) { latest++; app.textContent = ''; status.textContent = ''; return; }
      const mine = ++latest;
      run(mine, '').catch((err) => { if (mine === latest) { app.textContent = ''; setStatus(`Could not read those files: ${err.message}`); } });
    });
    li.append(name, remove);
    list.append(li);
  }
  clear.hidden = held.size === 0;
}

// The status line is a polite live region, so screen readers announce what changed.
function setStatus(...parts) { status.textContent = parts.filter(Boolean).join(' '); }
function say(text, extra) { app.textContent = ''; setStatus(text, extra); }

async function run(mine, extra) {
  const items = [];
  for (const f of held.values()) items.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  if (mine !== latest) return; // a newer drop or a Clear came in while this one was reading
  const { report, sessions, docs, skipped } = await sortInputs(items);
  const notes = [extra, ...skipped].filter(Boolean).join(' ');
  if (report) { setStatus(notes); return render(report, app); }
  if (!sessions.length) return say('Add a session file (.jsonl) to make a report.', notes);
  const trace = parseSession(sessions);
  if (!trace.threads.length) return say('No supported session records (Claude Code or Codex) were found in that file.', notes);
  setStatus(notes);
  render(buildReport({ trace, docs, generatedAt: new Date().toISOString(), title: docs.map((d) => d.path).join(', ') }), app);
}
