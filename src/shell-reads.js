// Recognises common whole-file and line-range shell read commands, confirmed against output.
// Browser-safe: takes text only, zero Node imports.

const splitLines = (text) => {
  const l = String(text).replace(/\r\n?/g, '\n').split('\n');
  if (l.length > 1 && l.at(-1) === '') l.pop();
  return l;
};

const posInt = (s) => (/^[1-9]\d*$/.test(s) ? +s : null);
const nonNegInt = (s) => (/^\d+$/.test(s) ? +s : null);

function validPath(p) {
  if (!p || p === '-' || p.startsWith('-')) return false;
  if (/[*?[\],|><;&`$\r\n]/.test(p)) return false;
  if (/\.pdf$/i.test(p)) return false;
  return true;
}

function resolvePath(filePath, cwd) {
  if (/^([/\\]|~|[A-Za-z]:[/\\])/.test(filePath)) return filePath;
  if (!cwd) return filePath.replace(/^\.[\\/]/, '');
  const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
  const base = cwd.replace(/[/\\]+$/, '');
  const parts = base.replace(/\\/g, '/').split('/');
  for (const seg of filePath.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (parts.length > 1) parts.pop(); }
    else parts.push(seg);
  }
  return parts.join(sep);
}

/** Quote-aware tokenizer that rejects unsafe shell operators and splits on unquoted pipes. */
function splitShell(cmd) {
  const segments = [];
  let tokens = [];
  let cur = '';
  let inTok = false;
  let quote = null;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") { quote = null; continue; }
      if (ch === '\n' || ch === '\r') return null;
      cur += ch; inTok = true; continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue; }
      if (ch === '`' || ch === '$' || ch === '\n' || ch === '\r') return null;
      if (ch === '\\' && cmd[i + 1] === '"') { cur += '"'; i++; inTok = true; continue; }
      cur += ch; inTok = true; continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; inTok = true; continue; }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '&' || ch === '>' || ch === '<' || ch === '`' || ch === '$' || ch === '(' || ch === ')') return null;
    if (ch === '|') {
      if (cmd[i + 1] === '|') return null;
      if (inTok) { tokens.push(cur); cur = ''; inTok = false; }
      if (!tokens.length) return null;
      segments.push(tokens);
      tokens = [];
      continue;
    }
    if (/\s/.test(ch)) {
      if (inTok) { tokens.push(cur); cur = ''; inTok = false; }
      continue;
    }
    if (ch === '\\' && cmd[i + 1] === ' ') { cur += ' '; i++; inTok = true; continue; }
    cur += ch; inTok = true;
  }
  if (quote) return null;
  if (inTok) tokens.push(cur);
  if (!tokens.length) return null;
  segments.push(tokens);
  return segments;
}

function parseCat(args) {
  let i = 0;
  if (args[i] === '--') i++;
  if (args.length - i !== 1 || !validPath(args[i])) return null;
  return { kind: 'whole', filePath: args[i], cmd: 'cat' };
}

function parseType(args) {
  if (args.length !== 1 || !validPath(args[0])) return null;
  return { kind: 'whole', filePath: args[0], cmd: 'type' };
}

function parseHead(args) {
  let count = null;
  let filePath = null;
  let endOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && a.startsWith('-')) {
      let n = null;
      if (a === '-n') n = posInt(args[++i] ?? '');
      else if (/^-n\d+$/.test(a)) n = posInt(a.slice(2));
      else if (a === '--lines') n = posInt(args[++i] ?? '');
      else if (a.startsWith('--lines=')) n = posInt(a.slice(8));
      else if (/^-\d+$/.test(a)) n = posInt(a.slice(1));
      else return null;
      if (n == null || count != null) return null;
      count = n;
    } else {
      if (filePath != null || !validPath(a)) return null;
      filePath = a;
    }
  }
  if (!filePath) return null;
  return { kind: 'range', filePath, startLine: 1, maxLines: count ?? 10, cmd: 'head' };
}

function parseTail(args) {
  let mode = null; // 'tail' | 'from'
  let value = null;
  let filePath = null;
  let endOpts = false;
  const setSpec = (spec) => {
    if (mode != null || !spec) return false;
    if (spec.startsWith('+')) {
      const n = posInt(spec.slice(1));
      if (n == null) return false;
      mode = 'from'; value = n; return true;
    }
    const n = posInt(spec);
    if (n == null) return false;
    mode = 'tail'; value = n; return true;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && (a.startsWith('-') || /^\+\d+$/.test(a))) {
      let ok = false;
      if (a === '-n') ok = setSpec(args[++i] ?? '');
      else if (/^-n\+?\d+$/.test(a)) ok = setSpec(a.slice(2));
      else if (a === '--lines') ok = setSpec(args[++i] ?? '');
      else if (a.startsWith('--lines=')) ok = setSpec(a.slice(8));
      else if (/^-\d+$/.test(a)) ok = setSpec(a.slice(1));
      else if (/^\+\d+$/.test(a)) ok = setSpec(a);
      if (!ok) return null;
    } else {
      if (filePath != null || !validPath(a)) return null;
      filePath = a;
    }
  }
  if (!filePath) return null;
  if (mode === 'from') return { kind: 'from', filePath, startLine: value, cmd: 'tail' };
  return { kind: 'tail', filePath, count: value ?? 10, cmd: 'tail' };
}

function parseSed(args) {
  let quiet = false;
  let script = null;
  let filePath = null;
  let endOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && a.startsWith('-')) {
      if (a === '-n' || a === '--quiet' || a === '--silent') { quiet = true; continue; }
      if (a === '-e' || a === '--expression') {
        if (script != null || i + 1 >= args.length) return null;
        script = args[++i]; continue;
      }
      if (a === '-ne' || a === '-en') {
        if (script != null || i + 1 >= args.length) return null;
        quiet = true; script = args[++i]; continue;
      }
      return null;
    }
    if (script == null) { script = a; continue; }
    if (filePath != null || !validPath(a)) return null;
    filePath = a;
  }
  if (!quiet || !script || !filePath) return null;
  const s = script.trim();
  let m = s.match(/^(\d+)\s*,\s*(\d+)\s*p(?:\s*;\s*(\d+)\s*q)?$/);
  if (m) {
    const a = +m[1], b = +m[2], q = m[3] ? +m[3] : null;
    if (a < 1 || b < a || (q != null && q < b)) return null;
    return { kind: 'range', filePath, startLine: a, maxLines: b - a + 1, cmd: 'sed' };
  }
  m = s.match(/^(\d+)\s*p(?:\s*;\s*(\d+)\s*q)?$/);
  if (m) {
    const a = +m[1], q = m[2] ? +m[2] : null;
    if (a < 1 || (q != null && q < a)) return null;
    return { kind: 'range', filePath, startLine: a, maxLines: 1, cmd: 'sed' };
  }
  m = s.match(/^(\d+)\s*,\s*\$\s*p$/);
  if (m) {
    const a = +m[1];
    if (a < 1) return null;
    return { kind: 'from', filePath, startLine: a, cmd: 'sed' };
  }
  return null;
}

function splitPsFlag(arg) {
  const idx = arg.indexOf(':');
  return idx > 0 ? [arg.slice(0, idx).toLowerCase(), arg.slice(idx + 1)] : [arg.toLowerCase(), null];
}

function parseGetContent(args, { wholeOnly = false } = {}) {
  let filePath = null;
  let headCount = null;
  let tailCount = null;
  let raw = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      const [flag, inline] = splitPsFlag(a);
      const next = () => (inline != null ? inline : args[++i] ?? '');
      if (flag === '-path' || flag === '-literalpath') {
        const p = next();
        if (filePath != null || !validPath(p)) return null;
        filePath = p;
      } else if (flag === '-totalcount' || flag === '-head' || flag === '-first') {
        const n = posInt(next());
        if (n == null || headCount != null || tailCount != null || raw || wholeOnly) return null;
        headCount = n;
      } else if (flag === '-tail' || flag === '-last') {
        const n = posInt(next());
        if (n == null || tailCount != null || headCount != null || raw || wholeOnly) return null;
        tailCount = n;
      } else if (flag === '-raw') {
        if (inline != null || headCount != null || tailCount != null || wholeOnly) return null;
        raw = true;
      } else if (flag === '-encoding') {
        if (!next()) return null;
      } else {
        return null;
      }
    } else {
      if (filePath != null || !validPath(a)) return null;
      filePath = a;
    }
  }
  if (!filePath) return null;
  if (headCount != null) return { kind: 'range', filePath, startLine: 1, maxLines: headCount, cmd: 'get-content' };
  if (tailCount != null) return { kind: 'tail', filePath, count: tailCount, cmd: 'get-content' };
  return { kind: 'whole', filePath, cmd: 'get-content' };
}

function parseSelectObject(args) {
  let first = null, skip = null, last = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) return null;
    const [flag, inline] = splitPsFlag(a);
    const next = () => (inline != null ? inline : args[++i] ?? '');
    if (flag === '-first') {
      const n = posInt(next());
      if (n == null || first != null || last != null) return null;
      first = n;
    } else if (flag === '-skip') {
      const n = nonNegInt(next());
      if (n == null || skip != null || last != null) return null;
      skip = n;
    } else if (flag === '-last') {
      const n = posInt(next());
      if (n == null || last != null || first != null || skip != null) return null;
      last = n;
    } else {
      return null;
    }
  }
  if (first == null && skip == null && last == null) return null;
  return { first, skip, last };
}

/** Parses a shell command string into a read descriptor, or null if not a recognised safe read. */
export function parseShellReadCommand(command) {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed) return null;

  // PowerShell array slice: (Get-Content <file>)[A..B] or (Get-Content <file>)[A] (0-indexed -> 1-indexed)
  const slice = trimmed.match(/^\(\s*([^()]+?)\s*\)\s*\[\s*(\d+)(?:\s*\.\.\s*(\d+))?\s*\]$/);
  if (slice) {
    const a = +slice[2], b = slice[3] != null ? +slice[3] : a;
    if (b < a) return null;
    const segs = splitShell(slice[1]);
    if (!segs || segs.length !== 1) return null;
    const [cmd, ...args] = segs[0];
    const low = cmd.toLowerCase();
    if (low !== 'get-content' && low !== 'gc') return null;
    const gc = parseGetContent(args, { wholeOnly: true });
    if (!gc) return null;
    return { kind: 'range', filePath: gc.filePath, startLine: a + 1, maxLines: b - a + 1, cmd: 'get-content' };
  }

  const segs = splitShell(trimmed);
  if (!segs) return null;

  // Safe two-stage PowerShell pipe: Get-Content <file> | Select-Object -First/-Skip/-Last
  if (segs.length === 2) {
    const [c1, ...a1] = segs[0];
    const [c2, ...a2] = segs[1];
    const l1 = c1.toLowerCase(), l2 = c2.toLowerCase();
    if ((l1 !== 'get-content' && l1 !== 'gc') || (l2 !== 'select-object' && l2 !== 'select')) return null;
    const gc = parseGetContent(a1, { wholeOnly: true });
    const sel = parseSelectObject(a2);
    if (!gc || !sel) return null;
    if (sel.last != null) return { kind: 'tail', filePath: gc.filePath, count: sel.last, cmd: 'get-content' };
    const startLine = (sel.skip ?? 0) + 1;
    if (sel.first != null) return { kind: 'range', filePath: gc.filePath, startLine, maxLines: sel.first, cmd: 'get-content' };
    return { kind: 'from', filePath: gc.filePath, startLine, cmd: 'get-content' };
  }

  if (segs.length !== 1) return null;
  const [cmd, ...args] = segs[0];
  if (cmd === 'cat') return parseCat(args);
  if (cmd === 'head') return parseHead(args);
  if (cmd === 'tail') return parseTail(args);
  if (cmd === 'sed') return parseSed(args);
  const low = cmd.toLowerCase();
  if (low === 'type') return parseType(args);
  if (low === 'get-content' || low === 'gc') return parseGetContent(args);
  return null;
}

function looksLikeError(output, cmd) {
  if (/^\s*<persisted-output>/.test(output)) return true;
  if (/^(?:cat|head|tail|sed|bash|sh|zsh|cmd|powershell|pwsh):[^\n]*(?:no such file|cannot open|can't read|is a directory|permission denied|not found|invalid|illegal option|unrecognized option)/i.test(output)) return true;
  if (/^(?:Get-Content|gc)\s*:[^\n]*(?:cannot find path|does not exist|access.*denied|is a directory)/i.test(output)) return true;
  if (/^The system cannot find the (?:file|path) specified\.?\s*$/i.test(output.trim())) return true;
  if (/^Access is denied\.?\s*$/i.test(output.trim())) return true;
  if (cmd === 'type' && !output.trim().includes('\n') && /^[^\n]+\s+is\s+(?:a shell (?:builtin|keyword)|a function|aliased to |hashed |\/)/.test(output.trim())) return true;
  return false;
}

/**
 * Parses a shell command and confirms it against its non-error output.
 * Returns a trace `read` object (with `basis: 'inferred'`, `via: 'shell'`) or null.
 */
export function parseShellRead(command, output, { cwd = '' } = {}) {
  const parsed = parseShellReadCommand(command);
  if (!parsed) return null;
  if (typeof output !== 'string' || !output.trim()) return null;
  if (looksLikeError(output, parsed.cmd)) return null;

  const lines = splitLines(output);
  if (!lines.length) return null;

  const filePath = resolvePath(parsed.filePath, cwd);
  const content = lines.join('\n');
  const meta = { basis: 'inferred', via: 'shell' };

  if (parsed.kind === 'whole') {
    return { filePath, startLine: 1, numLines: lines.length, totalLines: lines.length, content, ...meta };
  }
  if (parsed.kind === 'range') {
    if (lines.length > parsed.maxLines) return null;
    return { filePath, startLine: parsed.startLine, numLines: lines.length, totalLines: null, content, ...meta };
  }
  if (parsed.kind === 'from') {
    return { filePath, startLine: parsed.startLine, numLines: lines.length, totalLines: null, content, ...meta };
  }
  if (parsed.kind === 'tail') {
    if (lines.length > parsed.count) return null;
    return { filePath, fromEnd: true, numLines: lines.length, totalLines: null, content, ...meta };
  }
  return null;
}
