// Session files hold whatever the session held. Known secret shapes are blanked before a report is written.
// This lowers the risk; it does not make a report from a real session safe to publish.

const MARK = '[secret removed]';

// A private key spans many lines. A key whose end is missing (cut short, or the next line not seen yet) is
// removed to the end of the text: a half-hidden key is still a key.
const PEM_HEAD = '-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----';
const PEM_FOOT = '-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----';
const PEM_OPEN = new RegExp(PEM_HEAD);
const PEM_CLOSE = new RegExp(PEM_FOOT);
const PEM_WHOLE = new RegExp(`${PEM_HEAD}[\\s\\S]*?(?:${PEM_FOOT}|$)`, 'g');
const PEM_COMPLETE = new RegExp(`${PEM_HEAD}[\\s\\S]*?${PEM_FOOT}`, 'g');

const PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\bAuthorization["'\\]*\s*[:=]\s*["'\\]*Basic\s+[A-Za-z0-9+/=._~-]{8,}/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/gi,
];

// name = value, name: value, "name":"value" and \"name\":\"value\" (JSON inside a string).
// The value is either quoted (it may hold spaces) or one run of characters with no space or quote.
const WORDS = 'SECRET|TOKEN|PASSWORD|PASSWD|API[-_]?KEY|PRIVATE[-_]?KEY';
const ASSIGN = new RegExp(
  `(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*(?:${WORDS})[A-Za-z0-9_-]*)(\\\\?["']?\\s*[=:]\\s*)`
  + '(?:(\\\\?["\'])(?!\\[secret removed\\])((?:(?!\\3)[^\\r\\n]){6,})\\3'
  + '|(\\\\?["\']?)(?!\\[secret removed\\])([^\\s"\']{6,}))',
  'gi',
);
// What follows these names is often a type, a placeholder or a count, not a secret: `token: string`, `max_tokens: 100000`.
const NOT_A_SECRET = new Set(['string', 'str', 'number', 'num', 'boolean', 'bool', 'int', 'integer', 'float', 'double', 'null', 'none', 'nil',
  'undefined', 'true', 'false', 'any', 'object', 'array', 'bytes', 'unknown', 'optional', 'required', 'void', 'never', 'redacted', 'masked', 'hidden']);
const trivial = (key, v) => {
  const bare = v.replace(/[,;)}\]]+$/, '');
  if (bare.split(/[|,]/).every((p) => !p || NOT_A_SECRET.has(p.toLowerCase()))) return true;
  if (/^\d+$/.test(bare) && !/SECRET|PASSW|PRIVATE|API[-_]?KEY/i.test(key)) return true; // a count, such as max_tokens
  return /^(?:\$\{?[A-Z_][A-Z0-9_]*\}?|<[^>]*>?|\{\{.*)$/i.test(bare);
};

/** Redact one piece of text. A private key whose end is missing is removed to the end of the text. */
export function redactText(s) {
  let n = 0;
  let out = s.replace(PEM_WHOLE, () => { n++; return MARK; });
  for (const re of PATTERNS) out = out.replace(re, () => { n++; return MARK; });
  out = out.replace(ASSIGN, (whole, k, sep, q, quoted, q2, bare) => {
    if (trivial(k, quoted ?? bare)) return whole;
    n++;
    return quoted != null ? `${k}${sep}${q}${MARK}${q}` : `${k}${sep}${q2}${MARK}`;
  });
  return { text: out, count: n };
}

/**
 * Redact a list of lines (a document, or the pages of one) without changing how many there are, so line numbers stay true.
 * A private key can start on one line and end on a later one: every line from the start to the end is replaced.
 * Entries that are not text (a line that was never loaded is null) are kept as they are.
 */
export function redactLines(lines) {
  let count = 0;
  let open = false;
  const out = lines.map((line) => {
    if (typeof line !== 'string') return line;
    let rest = line;
    let head = '';
    if (open) {
      const end = PEM_CLOSE.exec(rest);
      if (!end) return MARK;
      open = false;
      head = MARK;
      rest = rest.slice(end.index + end[0].length);
    } else {
      const done = rest.replace(PEM_COMPLETE, () => { count++; return MARK; });
      const start = PEM_OPEN.exec(done);
      if (start) {
        count++;
        open = true;
        const r = redactText(done.slice(0, start.index));
        count += r.count;
        return r.text + MARK;
      }
      rest = done;
    }
    const r = redactText(rest);
    count += r.count;
    return head + r.text;
  });
  return { lines: out, count };
}

/** Redact every string in a JSON-like value, in place. Returns how many secrets were removed. */
export function redactDeep(v) {
  let total = 0;
  const walk = (x) => {
    if (typeof x === 'string') { const r = redactText(x); total += r.count; return r.text; }
    if (Array.isArray(x)) {
      // Strings in a list may be the lines of one document, so a key can run from one to the next.
      if (x.some((i) => typeof i === 'string')) { const r = redactLines(x); total += r.count; for (let i = 0; i < x.length; i++) x[i] = r.lines[i]; }
      for (let i = 0; i < x.length; i++) if (typeof x[i] !== 'string') x[i] = walk(x[i]);
      return x;
    }
    if (x && typeof x === 'object') { for (const k of Object.keys(x)) x[k] = walk(x[k]); return x; }
    return x;
  };
  walk(v);
  return total;
}
