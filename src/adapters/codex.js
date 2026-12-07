// OpenAI Codex session files -> the neutral trace every other module reads.
// Runs in Node and in the browser: it takes file text, never file paths.
// Codex reads files primarily via shell commands rather than a structured read tool with
// guaranteed line-range metadata, so readRanges is honestly reported as 'estimated'.

export const capabilities = { harness: 'codex', readRanges: 'estimated' };

const SHELL_TOOLS = new Set(['exec_command', 'shell_command', 'shell', 'local_shell_call']);
const READ_TOOLS = new Set(['read_file', 'view_file', 'Read']);

const textOf = (v) =>
  typeof v === 'string' ? v
    : Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? x.text ?? '' : String(x))).join('\n')
      : v == null ? '' : JSON.stringify(v);

const isWrapper = (s) => { const t = s.trim(); return t.startsWith('<') && t.endsWith('>'); };
const isAgentsInstructions = (s) => /^#\s*AGENTS\.md instructions\b/i.test(s.trim());
const isTurnAborted = (s) => /^<turn_aborted>[\s\S]*<\/turn_aborted>$/i.test(s.trim());

const splitBodyLines = (text) => {
  const s = String(text || '').replace(/\r\n?/g, '\n');
  if (!s) return [];
  const lines = s.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines;
};

/** Consecutive numbered lines ("12\ttext", "12→text", "L12: text", "12: text") -> { startLine, numLines, content }. */
function fromNumberedLines(output) {
  const rows = [];
  for (const line of String(output || '').replace(/\r\n?/g, '\n').split('\n')) {
    const m = line.match(/^\s*(?:L)?(\d+)(?:\t|→|: ?)(.*)$/);
    if (!m) { if (rows.length) break; continue; }
    if (rows.length && +m[1] !== rows.at(-1).n + 1) break;
    rows.push({ n: +m[1], text: m[2] });
  }
  return rows.length ? { startLine: rows[0].n, numLines: rows.length, content: rows.map((r) => r.text).join('\n') } : null;
}

function unquote(s) {
  const t = String(s || '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function resolvePath(cwd, fp) {
  const p = unquote(fp).replace(/\\/g, '/');
  if (!p) return '';
  if (p.startsWith('/') || p.startsWith('~/') || /^[A-Za-z]:\//.test(p)) return p;
  const base = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return base ? `${base}/${p.replace(/^\.\//, '')}` : p;
}

/** Simple shell tokenizer for single commands (no subshells/pipes). */
function tokenize(cmd) {
  const out = [];
  let cur = '', quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { raw };
  } catch {
    return { raw };
  }
}

function parsePatchInput(raw, cwd) {
  const patch = typeof raw === 'string' ? raw : textOf(raw);
  const files = [];
  for (const line of patch.replace(/\r\n?/g, '\n').split('\n')) {
    const m = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/);
    if (m) {
      const fp = resolvePath(cwd, m[1].trim());
      if (fp && !files.includes(fp)) files.push(fp);
    }
  }
  return { patch, files, ...(files.length === 1 ? { file_path: files[0] } : {}) };
}

function unwrapCommand(input) {
  const raw = input?.cmd ?? input?.command;
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw) && raw.length) {
    const bin = String(raw[0] || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
    if (/^(?:bash|sh|zsh)$/.test(bin) && /^-[a-z]*c$/i.test(String(raw[1] || '')) && typeof raw[2] === 'string') return raw[2].trim();
    if (/^(?:powershell|pwsh)(?:\.exe)?$/.test(bin) && /^-c(?:ommand)?$/i.test(String(raw[1] || '')) && typeof raw[2] === 'string') return raw[2].trim();
    return raw.map((x) => (/\s/.test(String(x)) ? JSON.stringify(String(x)) : String(x))).join(' ');
  }
  return '';
}

function parseToolOutput(raw) {
  let text = textOf(raw);
  let body = text;
  let exitCode = null;
  let error = false;

  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && typeof obj.output === 'string' && obj.metadata && typeof obj.metadata === 'object') {
        body = obj.output;
        text = obj.output;
        if (Number.isInteger(obj.metadata.exit_code)) {
          exitCode = obj.metadata.exit_code;
          error = exitCode !== 0;
        }
      }
    } catch { /* plain text */ }
  }

  if (exitCode === null) {
    const norm = text.replace(/\r\n?/g, '\n');
    const codeMatch = norm.match(/(?:^|\n)(?:Process exited with code|Exit code:)\s*(-?\d+)/);
    if (codeMatch) {
      exitCode = +codeMatch[1];
      error = exitCode !== 0;
    }
    const outIdx = norm.search(/(?:^|\n)Output:\n/);
    if (outIdx >= 0) {
      body = norm.slice(outIdx).replace(/^\n?Output:\n/, '');
    } else if (codeMatch) {
      body = '';
    }
  }

  if (exitCode === null) {
    if (/^(?:error:|execution error:|apply_patch verification failed|failed to|command timed out|tool call failed|rejected by user|user denied|aborted by user)/i.test(body.trim())) {
      error = true;
    }
  }

  const truncated = /(?:…|\.\.\.)\s*\d+\s*(?:chars?|tokens?|lines?)\s*truncated|\[output truncated|\bTotal output lines:\s*\d+/i.test(text);
  return { text, body, exitCode, error, truncated };
}

/** Extract a verifiable read range from a simple, single-file shell command. Never invents ranges. */
function parseShellRead(cmd, body, cwd, truncated) {
  if (!cmd || truncated || !body) return null;
  if (/[\n;<>`]|&&|\|\||\$\(/.test(cmd)) return null;

  if (cmd.includes('|')) {
    const stages = cmd.split('|').map((s) => s.trim());
    if (stages.length !== 2) return null;
    const [a, b] = stages;
    const nlFirst = a.match(/^nl(?:\s+-[a-zA-Z0-9]+)*\s+(.+)$/) && /^sed\s+-n\b/.test(b);
    const sedFirst = a.match(/^sed\s+-n\s+['"]?\d+(?:,\d+)?p['"]?\s+(.+)$/) && /^nl\b/.test(b);
    const fileToken = nlFirst ? tokenize(a).filter((t) => !t.startsWith('-')).slice(1)
      : sedFirst ? tokenize(a).slice(3) : [];
    if (fileToken.length !== 1) return null;
    const numbered = fromNumberedLines(body);
    return numbered ? { filePath: resolvePath(cwd, fileToken[0]), ...numbered, totalLines: null } : null;
  }

  const tok = tokenize(cmd);
  if (tok.length < 2) return null;
  const [prog] = tok;

  if (prog === 'sed' && tok[1] === '-n' && tok.length === 4) {
    const m = tok[2].match(/^(\d+)(?:,(\d+))?p$/);
    if (!m) return null;
    const lines = splitBodyLines(body);
    if (!lines.length) return null;
    return { filePath: resolvePath(cwd, tok[3]), startLine: +m[1], numLines: lines.length, totalLines: null, content: lines.join('\n') };
  }

  if (prog === 'head') {
    let file = null;
    if (tok.length === 4 && tok[1] === '-n' && /^\d+$/.test(tok[2])) file = tok[3];
    else if (tok.length === 3 && /^-\d+$/.test(tok[1])) file = tok[2];
    if (!file || file.startsWith('-')) return null;
    const lines = splitBodyLines(body);
    if (!lines.length) return null;
    return { filePath: resolvePath(cwd, file), startLine: 1, numLines: lines.length, totalLines: null, content: lines.join('\n') };
  }

  if (prog === 'nl') {
    const files = tok.slice(1).filter((t) => !t.startsWith('-'));
    if (files.length !== 1) return null;
    const numbered = fromNumberedLines(body);
    return numbered ? { filePath: resolvePath(cwd, files[0]), ...numbered, totalLines: null } : null;
  }

  if (prog === 'cat') {
    if (tok.length === 3 && tok[1] === '-n' && !tok[2].startsWith('-')) {
      const numbered = fromNumberedLines(body);
      return numbered ? { filePath: resolvePath(cwd, tok[2]), ...numbered, totalLines: null } : null;
    }
    if (tok.length === 2 && !tok[1].startsWith('-')) {
      const lines = splitBodyLines(body);
      if (!lines.length) return null;
      return { filePath: resolvePath(cwd, tok[1]), startLine: 1, numLines: lines.length, totalLines: null, content: lines.join('\n') };
    }
  }

  return null;
}

function parseShellGrep(cmd, body, cwd) {
  if (!cmd || !body || /[\n;|&<>`]|\$\(/.test(cmd)) return null;
  const tok = tokenize(cmd);
  if (tok[0] !== 'rg' && tok[0] !== 'grep') return null;

  const VALUE_FLAGS = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '-g', '-t', '-T', '--glob', '--type', '--max-count']);
  const positional = [];
  let hasLineNumbers = false;
  for (let i = 1; i < tok.length; i++) {
    const t = tok[i];
    if (t === '--') { positional.push(...tok.slice(i + 1)); break; }
    if (t.startsWith('-')) {
      if (t === '-n' || t === '--line-number' || (/^-[a-zA-Z]+$/.test(t) && t.includes('n'))) hasLineNumbers = true;
      if (VALUE_FLAGS.has(t)) i++;
      continue;
    }
    positional.push(t);
  }
  if (!hasLineNumbers && tok[0] !== 'rg') return null;
  const targets = positional.slice(1);
  const singleFile = targets.length === 1 && /\.[a-z0-9]{1,6}$/i.test(targets[0]) ? resolvePath(cwd, targets[0]) : null;
  const rows = [];
  for (const line of splitBodyLines(body)) {
    if (/^.+?\.[A-Za-z0-9]{1,6}[:-]\d+[:-]/.test(line)) rows.push(line);
    else if (singleFile && /^\d+[:-]/.test(line)) rows.push(`${singleFile}:${line}`);
  }
  return rows.length ? { mode: 'content', content: rows.join('\n') } : null;
}

/** One Codex rollout file -> one thread. file = { path, text, meta? }. */
export function parseThread(file) {
  const meta = file.meta || {};
  const th = {
    id: '', path: file.path, kind: 'main', sessionId: null, parentSessionId: meta.parent ?? null,
    parent: null, parentSpan: null, parentToolUseId: meta.toolUseId ?? null,
    description: meta.description ?? '', agentType: meta.agentType ?? '',
    cwd: '', start: '', end: '', models: [], spans: [], badLines: 0,
  };

  const open = new Map();
  const seenCalls = new Set();
  const turnAssistantTexts = new Set();
  let lastUserText = null;
  let currentModel = null;
  let lastT = '';

  const recordModel = (m) => {
    if (!m || typeof m !== 'string' || m.startsWith('<')) return;
    currentModel = m;
    if (!th.models.includes(m)) th.models.push(m);
  };
  const add = (s) => { th.spans.push(s); return s; };
  const addUser = (t, text) => {
    const clean = text.trim();
    if (!clean) return;
    if (isTurnAborted(clean)) { addInterrupt(t); return; }
    if (isWrapper(clean) || isAgentsInstructions(clean)) return;
    if (clean === lastUserText) return;
    lastUserText = clean;
    turnAssistantTexts.clear();
    add({ kind: 'user', start: t, end: t, text });
  };
  const addAssistant = (t, text, model) => {
    const clean = text.trim();
    if (!clean) return;
    if (turnAssistantTexts.has(clean)) return;
    turnAssistantTexts.add(clean);
    lastUserText = null;
    add({ kind: 'text', start: t, end: t, model: model || currentModel, text });
  };
  const addThink = (t, model) => {
    if (th.spans.at(-1)?.kind === 'think') return;
    add({ kind: 'think', start: t, end: t, model: model || currentModel });
  };
  const addCompaction = (t) => {
    if (th.spans.at(-1)?.kind === 'compaction') return;
    add({ kind: 'compaction', start: t, end: t });
  };
  const addInterrupt = (t) => {
    if (th.spans.at(-1)?.kind === 'interrupt') return;
    add({ kind: 'interrupt', start: t, end: t });
  };
  const addToolCall = (t, name, input, callId, model) => {
    if (callId && seenCalls.has(callId)) return;
    if (callId) seenCalls.add(callId);
    lastUserText = null;
    const s = add({
      kind: 'tool', name: name || '', input: input ?? {}, callId: callId || null,
      start: t, end: null, model: model || currentModel, output: null, error: false,
    });
    if (callId) open.set(callId, s);
    return s;
  };
  const finishToolCall = (t, callId, rawOutput) => {
    const s = open.get(callId);
    if (!s) return;
    open.delete(callId);
    s.end = t;
    const parsed = parseToolOutput(rawOutput);
    s.output = parsed.text;
    s.error = parsed.error;
    if (parsed.truncated) s.persisted = true;
    if (s.error) return;

    const workdir = s.input?.workdir || s.input?.working_directory || th.cwd;
    if (READ_TOOLS.has(s.name)) {
      const fp = resolvePath(workdir, s.input?.file_path || s.input?.path || '');
      if (!fp) return;
      if (/\.pdf$/i.test(fp)) {
        s.read = { filePath: fp, pdf: true, pages: s.input?.pages ?? null };
      } else {
        const numbered = fromNumberedLines(parsed.body);
        if (numbered) {
          s.read = { filePath: fp, ...numbered, totalLines: null };
        } else if (!parsed.truncated) {
          const lines = splitBodyLines(parsed.body);
          if (lines.length) {
            const startLine = Number(s.input?.offset ?? s.input?.start_line ?? 1);
            s.read = { filePath: fp, startLine: Number.isFinite(startLine) && startLine >= 1 ? startLine : 1, numLines: lines.length, totalLines: null, content: lines.join('\n') };
          }
        }
      }
    } else if (SHELL_TOOLS.has(s.name)) {
      const cmd = unwrapCommand(s.input);
      const read = parseShellRead(cmd, parsed.body, workdir, parsed.truncated);
      if (read) s.read = read;
      else {
        const grep = parseShellGrep(cmd, parsed.body, workdir);
        if (grep) s.grep = grep;
      }
    }
  };

  for (const raw of file.text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { th.badLines++; continue; }
    if (!o || typeof o !== 'object' || !o.payload || typeof o.payload !== 'object') continue;
    const p = o.payload;
    const t = o.timestamp || p.timestamp || lastT;
    lastT = t;
    if (t) { if (!th.start || t < th.start) th.start = t; if (t > th.end) th.end = t; }

    if (o.type === 'session_meta') {
      th.sessionId ??= p.id || p.session_id || null;
      th.cwd ||= p.cwd || '';
      if (p.model) recordModel(p.model);
      if (p.source && typeof p.source === 'object' && p.source.subagent) {
        th.kind = 'sub';
        const sub = p.source.subagent;
        if (sub && typeof sub === 'object' && sub.thread_spawn) {
          th.parentSessionId ??= sub.thread_spawn.parent_thread_id || null;
          th.agentType ||= sub.thread_spawn.agent_role || '';
          th.description ||= sub.thread_spawn.agent_nickname || '';
        } else if (typeof sub === 'string') {
          th.agentType ||= sub;
        }
      }
      continue;
    }

    if (o.type === 'turn_context') {
      if (p.model) recordModel(p.model);
      th.cwd ||= p.cwd || '';
      continue;
    }

    if (o.type === 'compacted') {
      addCompaction(t);
      continue;
    }

    if (o.type === 'response_item') {
      if (p.model) recordModel(p.model);
      if (p.type === 'message') {
        const text = textOf(p.content);
        if (p.role === 'user') addUser(t, text);
        else if (p.role === 'assistant') addAssistant(t, text, p.model || currentModel);
      } else if (p.type === 'reasoning') {
        addThink(t, p.model || currentModel);
      } else if (p.type === 'function_call') {
        const input = p.name === 'apply_patch' ? parsePatchInput(p.arguments, th.cwd) : parseArgs(p.arguments);
        addToolCall(t, p.name, input, p.call_id || p.id, p.model || currentModel);
      } else if (p.type === 'function_call_output') {
        finishToolCall(t, p.call_id || p.id, p.output);
      } else if (p.type === 'custom_tool_call') {
        const input = p.name === 'apply_patch' ? parsePatchInput(p.input, th.cwd) : parseArgs(p.input);
        addToolCall(t, p.name, input, p.call_id || p.id, p.model || currentModel);
      } else if (p.type === 'custom_tool_call_output') {
        finishToolCall(t, p.call_id || p.id, p.output);
      } else if (p.type === 'local_shell_call') {
        addToolCall(t, 'local_shell_call', p.action || {}, p.call_id || p.id, p.model || currentModel);
      } else if (p.type === 'web_search_call') {
        const s = addToolCall(t, 'web_search', p.action || {}, p.call_id || p.id, p.model || currentModel);
        if (s && p.status === 'completed') { s.end = t; s.output = ''; open.delete(s.callId); }
      }
      continue;
    }

    if (o.type === 'event_msg') {
      if (p.type === 'user_message' && typeof p.message === 'string') {
        addUser(t, p.message);
      } else if (p.type === 'agent_message' && typeof p.message === 'string') {
        addAssistant(t, p.message, currentModel);
      } else if (p.type === 'agent_reasoning') {
        addThink(t, currentModel);
      } else if (p.type === 'context_compacted') {
        addCompaction(t);
      } else if (p.type === 'turn_aborted') {
        addInterrupt(t);
      } else if (p.type === 'item_completed' && p.item) {
        if (p.item.type === 'UserMessage') addUser(t, textOf(p.item.content));
        else if (p.item.type === 'AgentMessage') addAssistant(t, textOf(p.item.content), currentModel);
      }
    }
  }

  const p = (file.path || '').replace(/\\/g, '/');
  const base = p.split('/').pop() || '';
  th.id = th.sessionId || base.replace(/\.jsonl$/, '') || (th.kind === 'sub' ? 'sub' : 'session');
  th.spans.forEach((s, i) => { s.id = `${th.id}#${i}`; s.thread = th.id; });
  return th;
}

/** files = [{ path, text, meta? }] -> { harness, capabilities, threads }. */
export function buildTrace(files) {
  const threads = files.map(parseThread).filter((t) => t.spans.length);
  const mains = threads.filter((t) => t.kind === 'main');
  for (const sub of threads.filter((t) => t.kind === 'sub')) {
    const parent = mains.find((m) => m.sessionId && m.sessionId === sub.parentSessionId) || (mains.length === 1 ? mains[0] : null);
    if (!parent) continue;
    sub.parent = parent.id;
    const byId = sub.parentToolUseId && parent.spans.find((s) => s.callId === sub.parentToolUseId);
    const byOutput = !byId && sub.sessionId && parent.spans.find((s) => s.kind === 'tool' && typeof s.output === 'string' && s.output.includes(sub.sessionId));
    const call = byId || byOutput || null;
    if (call) {
      sub.parentSpan = call.id;
      sub.description ||= call.input?.description || call.input?.message || call.input?.prompt || '';
      sub.agentType ||= call.input?.agent_type || '';
    }
  }
  threads.sort((a, b) => (a.kind === b.kind ? (a.start < b.start ? -1 : 1) : a.kind === 'main' ? -1 : 1));
  return { harness: capabilities.harness, capabilities, threads };
}
