// Where another model or agent came in: to help, to check, or to replace work.
// "recorded" = the session says so directly. "inferred" = worked out from the order of events.

import { normPath, baseName } from './coverage.js';

const CHECKER = /\b(review|verif|check|critic|audit|judge|refute|validate|second opinion|fact.?check)/i;
const WRITES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write_file', 'edit_file']);
const filesOf = (s) => {
  if (Array.isArray(s.input?.files) && s.input.files.length) return s.input.files.filter(Boolean);
  const one = s.input?.file_path || s.input?.notebook_path || s.input?.path || null;
  return one ? [one] : [];
};

export function handoffs(trace) {
  const out = [];
  const byId = new Map(trace.threads.map((t) => [t.id, t]));
  const mainModel = (t) => t.models[0] || null;

  for (const th of trace.threads) {
    // A model switch inside one thread.
    let prev = null;
    for (const s of th.spans) {
      if (!s.model || s.model.startsWith('<')) continue;
      if (prev && s.model !== prev) out.push({ kind: 'switched', basis: 'recorded', at: s.start, span: s.id, by: s.model, of: prev,
        label: `The work moved from ${prev} to ${s.model}` });
      prev = s.model;
    }
    // An advisor model consulted on a step.
    const advisors = new Map();
    for (const s of th.spans) if (s.advisor && s.advisor !== s.model && !advisors.has(s.advisor)) advisors.set(s.advisor, s);
    for (const [adv, s] of advisors) out.push({ kind: 'advised', basis: 'recorded', at: s.start, span: s.id, by: adv, of: s.model,
      label: `${adv} was on call as an advisor to ${s.model || 'the model'}` });
  }

  for (const sub of trace.threads.filter((t) => t.kind === 'sub')) {
    const parent = byId.get(sub.parent);
    const role = `${sub.agentType || ''} ${sub.description || ''}`.trim();
    const checker = CHECKER.test(role);
    const by = mainModel(sub), of = parent ? mainModel(parent) : null;
    const other = by && of && by !== of;
    out.push({ kind: checker ? 'checked' : 'delegated', basis: 'recorded', at: sub.start, span: sub.parentSpan || sub.spans[0]?.id, thread: sub.id,
      by, of, otherModel: !!other,
      label: checker
        ? `${other ? 'A different model' : 'A second agent on the same model'} (${by || 'unknown model'}) was brought in to check the work${sub.description ? `: "${sub.description}"` : ''}`
        : `Part of the job was handed to ${other ? 'a different model' : 'a helper agent'} (${by || 'unknown model'})${sub.description ? `: "${sub.description}"` : ''}` });

    // Replaced: the helper read a file someone else wrote, and that file was rewritten after the helper finished.
    if (!parent) continue;
    const readBySub = new Set(sub.spans.filter((s) => s.read).map((s) => normPath(s.read.filePath)));
    const done = new Set();
    for (const s of parent.spans) {
      if (s.kind !== 'tool' || !WRITES.has(s.name) || s.error || s.start <= sub.end) continue;
      for (const f of filesOf(s)) {
        if (!readBySub.has(normPath(f)) || done.has(normPath(f))) continue;
        const before = parent.spans.find((x) => x.kind === 'tool' && WRITES.has(x.name) && filesOf(x).some((xf) => normPath(xf) === normPath(f)) && x.start < sub.start);
        if (!before) continue;
        done.add(normPath(f));
        out.push({ kind: 'replaced', basis: 'inferred', at: s.start, span: s.id, by: s.model, of: before.model, file: f,
          label: `After that ${checker ? 'check' : 'helper'} finished, ${baseName(f)} was rewritten${s.name === 'Write' || s.name === 'write_file' ? ' in full' : ' in part'}` });
      }
    }
    // Replaced by the helper itself.
    for (const s of sub.spans) {
      if (s.kind !== 'tool' || !WRITES.has(s.name) || s.error) continue;
      for (const f of filesOf(s)) {
        if (done.has('sub:' + normPath(f))) continue;
        const before = parent.spans.find((x) => x.kind === 'tool' && WRITES.has(x.name) && filesOf(x).some((xf) => normPath(xf) === normPath(f)) && x.start < s.start);
        if (!before) continue;
        done.add('sub:' + normPath(f));
        out.push({ kind: 'replaced', basis: 'recorded', at: s.start, span: s.id, by: s.model, of: before.model, file: f,
          label: `${other ? 'The second model' : 'The helper agent'} rewrote ${baseName(f)}, which the first had written` });
      }
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
