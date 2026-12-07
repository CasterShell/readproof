// Claude Code session files -> the neutral trace every other module reads.
// Runs in Node and in the browser: it takes file text, never file paths.

import { parseShellRead } from '../shell-reads.js';

export const capabilities = { harness: 'claude-code', readRanges: 'exact' };

const textOf = (v) =>
  typeof v === 'string' ? v
    : Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? x.text ?? '' : String(x))).join('\n')
      : v == null ? '' : JSON.stringify(v);

/** "12\ttext" lines, as the Read tool shows them to the model -> { startLine, numLines, content }. */
function fromNumberedLines(output) {
  const rows = [];
  for (const line of String(output || '').split('\n')) {
    const m = line.match(/^\s*(\d+)(?:\t|→)(.*)$/);
    if (!m) { if (rows.length) break; continue; }
    if (rows.length && +m[1] !== rows.at(-1).n + 1) break;
    rows.push({ n: +m[1], text: m[2] });
  }
  return rows.length ? { startLine: rows[0].n, numLines: rows.length, content: rows.map((r) => r.text).join('\n') } : null;
}

const isWrapper = (s) => { const t = s.trim(); return t.startsWith('<') && t.endsWith('>'); };

/** One session file -> one thread. file = { path, text, meta? } (meta = the subagent's .meta.json). */
export function parseThread(file) {
  const meta = file.meta || {};
  const th = {
    id: '', path: file.path, kind: 'main', sessionId: null, agentId: null, parent: null, parentSpan: null,
    parentToolUseId: meta.toolUseId ?? null, description: meta.description ?? '', agentType: meta.agentType ?? '',
    cwd: '', start: '', end: '', models: [], spans: [], badLines: 0,
  };
  const open = new Map();
  const seen = new Set(); // Claude Code logs some messages twice; a second copy must not become a second step
  let lastT = '';
  const add = (s) => { th.spans.push(s); return s; };

  for (const raw of file.text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { th.badLines++; continue; }
    if (!o || typeof o !== 'object' || (o.payload && !o.message)) continue; // another harness's record
    const t = o.timestamp || lastT;
    lastT = t;
    if (t) { if (!th.start || t < th.start) th.start = t; if (t > th.end) th.end = t; }
    th.sessionId ??= o.sessionId ?? null;
    th.agentId ??= o.agentId ?? null;
    th.cwd ||= o.cwd || '';

    const addCompaction = (time) => {
      const prev = th.spans.at(-1);
      if (prev && prev.kind === 'compaction') return;
      add({ kind: 'compaction', start: time, end: time });
    };
    if (o.type === 'system' && /compact/i.test(o.subtype || '')) { addCompaction(t); continue; }
    const msg = o.message;
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role || o.type;
    const model = role === 'assistant' ? msg.model || null : null;
    if (model && !model.startsWith('<') && !th.models.includes(model)) th.models.push(model);
    const blocks = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];

    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      if (role === 'assistant' && (msg.id || b.id)) {
        const key = b.type === 'tool_use' ? 'use|' + b.id : `${msg.id}|${b.type}|${b.text ?? b.thinking ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      if (b.type === 'text') {
        const text = b.text || '';
        if (!text.trim()) continue;
        if (role === 'assistant') add({ kind: 'text', start: t, end: t, model, text, advisor: o.advisorModel || null });
        else if (o.isCompactSummary) addCompaction(t);
        else if (/^\[Request interrupted by user/.test(text.trim())) add({ kind: 'interrupt', start: t, end: t });
        else if (!o.isMeta && !isWrapper(text)) add({ kind: 'user', start: t, end: t, text });
      } else if (b.type === 'thinking') {
        add({ kind: 'think', start: t, end: t, model });
      } else if (b.type === 'tool_use') {
        const s = add({ kind: 'tool', name: b.name || '', input: b.input ?? {}, callId: b.id, start: t, end: null, model,
          output: null, error: false, advisor: o.advisorModel || null });
        if (b.id) open.set(b.id, s);
      } else if (b.type === 'tool_result') {
        const s = open.get(b.tool_use_id);
        if (!s) continue;
        open.delete(b.tool_use_id);
        s.end = t;
        s.output = textOf(b.content);
        s.error = !!b.is_error;
        if (/^\s*<persisted-output>/.test(s.output)) s.persisted = true;
        const r = o.toolUseResult && typeof o.toolUseResult === 'object' ? o.toolUseResult : {};
        if (s.error) continue;
        if (s.name === 'Read') {
          const f = r.file || {};
          const numbered = fromNumberedLines(s.output);
          if (r.type === 'text' && Number.isFinite(f.numLines)) {
            s.read = { filePath: f.filePath || s.input.file_path, startLine: f.startLine ?? s.input.offset ?? 1,
              numLines: f.numLines, totalLines: f.totalLines ?? null, content: typeof f.content === 'string' ? f.content : null };
          } else if (r.type === 'pdf' || /\.pdf$/i.test(f.filePath || s.input.file_path || '')) {
            const rawPages = s.input.pages ?? f.pages ?? r.pages ?? null;
            s.read = { filePath: f.filePath || s.input.file_path, pdf: true, pages: rawPages == null ? null : String(rawPages) };
          } else if (numbered) {
            // Helper-agent files keep no line-range block; the numbered lines the model was shown say the same thing.
            s.read = { filePath: s.input.file_path, ...numbered, totalLines: null };
          }
        } else if (s.name === 'Grep' && typeof r.content === 'string') {
          s.grep = { mode: r.mode || '', content: r.content, filenames: r.filenames || [] };
        } else if ((s.name === 'Bash' || s.name === 'PowerShell') && !s.persisted) {
          const sr = parseShellRead(s.input?.command, s.output, { cwd: th.cwd });
          if (sr) s.read = sr;
        }
      }
    }
  }

  const p = (file.path || '').replace(/\\/g, '/');
  const base = p.split('/').pop() || '';
  if (th.agentId || p.includes('/subagents/') || base.startsWith('agent-')) {
    th.kind = 'sub';
    th.agentId ??= base.replace(/^agent-/, '').replace(/\.jsonl$/, '');
    th.id = 'agent-' + th.agentId;
  } else {
    th.id = th.sessionId || base.replace(/\.jsonl$/, '') || 'session';
  }
  th.spans.forEach((s, i) => { s.id = `${th.id}#${i}`; s.thread = th.id; });
  return th;
}

/** files = [{ path, text, meta? }] -> { harness, capabilities, threads }. */
export function buildTrace(files) {
  const threads = files.map(parseThread).filter((t) => t.spans.length);
  const mains = threads.filter((t) => t.kind === 'main');
  for (const sub of threads.filter((t) => t.kind === 'sub')) {
    const parent = mains.find((m) => m.sessionId && m.sessionId === sub.sessionId) || (mains.length === 1 ? mains[0] : null);
    if (!parent) continue;
    sub.parent = parent.id;
    const call = sub.parentToolUseId && parent.spans.find((s) => s.callId === sub.parentToolUseId);
    if (call) { sub.parentSpan = call.id; sub.description ||= call.input?.description || ''; }
  }
  threads.sort((a, b) => (a.kind === b.kind ? (a.start < b.start ? -1 : 1) : a.kind === 'main' ? -1 : 1));
  return { harness: capabilities.harness, capabilities, threads };
}

export const allSpans = (trace) => trace.threads.flatMap((t) => t.spans);
