// Where the run went wrong, from recorded facts only. No model is asked.

const KINDS = [
  [/doesn't want to proceed|was rejected|user denied|permission to use/i, 'stopped', 'A person stopped this step'],
  [/does not exist|no such file|ENOENT|not found/i, 'missing', 'It looked for something that was not there'],
  [/exceeds maximum|too large|too long|token limit/i, 'too_big', 'The content was too big to load'],
  [/timed? ?out/i, 'timeout', 'The step ran out of time'],
];

const what = (s) => {
  const i = s.input || {};
  const target = i.file_path || i.path || i.url || i.pattern || i.command || i.cmd || i.description || '';
  return `${s.name}${target ? ': ' + String(target).slice(0, 120) : ''}`;
};

export function failures(trace) {
  const out = [];
  for (const th of trace.threads) {
    const seen = new Map();
    for (const s of th.spans) {
      const base = { span: s.id, at: s.start, thread: th.id, model: s.model || null };
      if (s.kind === 'interrupt') out.push({ ...base, kind: 'interrupted', label: 'A person interrupted the model mid-answer', detail: '' });
      if (s.kind === 'compaction') out.push({ ...base, kind: 'compacted', label: 'The model ran out of room and replaced its earlier work with a summary', detail: 'Anything read before this point may no longer be remembered in detail.' });
      if (s.kind !== 'tool') continue;
      if (s.end === null) out.push({ ...base, kind: 'no_result', label: 'A step never returned a result', detail: what(s) });
      if (s.error) {
        const hit = KINDS.find(([re]) => re.test(s.output || ''));
        out.push({ ...base, kind: hit ? hit[1] : 'error', label: hit ? hit[2] : 'A step failed', detail: `${what(s)} — ${(s.output || '').slice(0, 300)}` });
      } else if (s.persisted) {
        out.push({ ...base, kind: 'partial', label: 'A result was too big, so the model saw only the start of it', detail: what(s) });
      }
      // The same step with the same result three times is a loop. The same step with new results (re-running tests) is not.
      const key = s.name + '\u0000' + JSON.stringify(s.input) + '\u0000' + (s.output || '');
      const n = (seen.get(key) || 0) + 1;
      seen.set(key, n);
      if (n === 3) out.push({ ...base, kind: 'repeat', label: 'It repeated the exact same step three or more times and got the same result each time', detail: what(s) });
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** Failures that are the run's own, not a person's choice or routine housekeeping. */
export const isRealFailure = (f) => !['stopped', 'interrupted', 'compacted'].includes(f.kind);
