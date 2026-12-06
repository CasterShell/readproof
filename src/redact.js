// Session files hold whatever the session held. Known secret shapes are blanked before a report is written.
// This lowers the risk; it does not make a report from a real session safe to publish.

const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/gi,
];
const ASSIGN = /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY)[A-Z0-9_]*)(\s*[=:]\s*)(["']?)([^\s"']{6,})\3/gi;

export function redactText(s) {
  let n = 0;
  let out = s;
  for (const re of PATTERNS) out = out.replace(re, () => { n++; return '[secret removed]'; });
  out = out.replace(ASSIGN, (_, k, sep) => { n++; return `${k}${sep}[secret removed]`; });
  return { text: out, count: n };
}

/** Redact every string in a JSON-like value, in place. Returns how many secrets were removed. */
export function redactDeep(v) {
  let total = 0;
  const walk = (x) => {
    if (typeof x === 'string') { const r = redactText(x); total += r.count; return r.text; }
    if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) x[i] = walk(x[i]); return x; }
    if (x && typeof x === 'object') { for (const k of Object.keys(x)) x[k] = walk(x[k]); return x; }
    return x;
  };
  walk(v);
  return total;
}
