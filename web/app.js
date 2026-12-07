// The web app: the same modules as the command-line tool, run in the browser on dropped files.
// No fetch, no upload. Statement judging needs a model, so here statements get code checks only,
// unless the dropped file is a report.json that the command-line tool already judged.
import { parseSession } from '../src/adapters/index.js';
import { buildReport } from '../src/report.js';
import { estimatePdfPages } from '../src/pdf.js';
import { render } from '../src/render/page.js';

const drop = document.getElementById('drop');
const input = document.getElementById('input');
const list = document.getElementById('files');
const app = document.getElementById('app');
const held = new Map(); // name -> File, so files can be added in more than one drop

document.getElementById('pick').addEventListener('click', () => input.click());
input.addEventListener('change', () => take(input.files));
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => take(e.dataTransfer.files));

async function take(files) {
  for (const f of files) held.set(f.name, f);
  list.textContent = '';
  for (const name of held.keys()) { const li = document.createElement('li'); li.textContent = name; list.append(li); }
  try { await run(); } catch (err) { say(`Could not read those files: ${err.message}`); }
}

function say(text) { app.textContent = ''; const p = document.createElement('p'); p.className = 'note'; p.textContent = text; app.append(p); }

async function run() {
  const all = [...held.values()];
  const ready = all.find((f) => f.name.endsWith('.json') && !f.name.endsWith('.meta.json'));
  if (ready) {
    const report = JSON.parse(await ready.text());
    if (report && report.summary && Array.isArray(report.documents)) return render(report, app);
  }
  const metas = new Map();
  for (const f of all.filter((x) => x.name.endsWith('.meta.json'))) { try { metas.set(f.name.replace(/\.meta\.json$/, ''), JSON.parse(await f.text())); } catch { /* ignore a broken meta file */ } }
  const sessions = [];
  for (const f of all.filter((x) => x.name.endsWith('.jsonl'))) {
    const isSub = f.name.startsWith('agent-');
    sessions.push({ path: (isSub ? 'subagents/' : '') + f.name, text: await f.text(), meta: metas.get(f.name.replace(/\.jsonl$/, '')) });
  }
  if (!sessions.length) return say('Add a session file (.jsonl) to make a report.');
  const docs = [];
  for (const f of all.filter((x) => !x.name.endsWith('.jsonl') && !x.name.endsWith('.json'))) {
    if (/\.pdf$/i.test(f.name)) {
      const pages = estimatePdfPages(new Uint8Array(await f.arrayBuffer()));
      docs.push({ path: f.name, pages: pages ?? undefined, note: pages ? 'The page count is an estimate made in the browser.' : 'The page count could not be worked out in the browser.' });
    } else docs.push({ path: f.name, text: await f.text() });
  }
  const trace = parseSession(sessions);
  if (!trace.threads.length) return say('No supported session records (Claude Code or Codex) were found in that file.');
  render(buildReport({ trace, docs, generatedAt: new Date().toISOString(), title: docs.map((d) => d.path).join(', ') }), app);
}
