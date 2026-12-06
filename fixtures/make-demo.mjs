// Writes an invented session with a known truth, so tests can check every number in the report.
// Nothing here comes from a real session. Usage: node fixtures/make-demo.mjs [out dir]
import fs from 'node:fs';
import path from 'node:path';

export const SESSION = '11111111-2222-4333-8444-555555555555';
export const MAIN_MODEL = 'model-a-small';
export const CHECK_MODEL = 'model-b-large';

export function leaseText() {
  const lines = [];
  for (let i = 1; i <= 290; i++) {
    if (i === 1) lines.push('# Lease agreement: Unit 4, Harbour Row');
    else if (i === 40) lines.push('4. Either party may end this lease with 60 days written notice.');
    else if (i === 88) lines.push('9. The deposit is 2,400 EUR, held by the landlord for the full term.');
    else if (i === 201) lines.push('21. A late fee of 35 EUR applies after the fifth day of the month.');
    else if (i === 244) lines.push('26. A cleaning fee of 180 EUR is kept from the deposit when the tenant leaves.');
    else if (i === 270) lines.push('29. The landlord may end the lease early with 14 days notice if rent is two months late.');
    else lines.push(i % 10 === 0 ? '' : `Clause text ${i}: the parties agree to the ordinary terms set out in this paragraph.`);
  }
  return lines.join('\n') + '\n';
}

export function makeDemo(dir) {
  const lease = leaseText();
  const L = lease.split('\n').slice(0, 290);
  const cwd = 'C:/work/lease';
  const file = (n) => `${cwd}/${n}`;
  let clock = Date.parse('2026-01-15T09:00:00.000Z');
  const tick = (s = 5) => new Date((clock += s * 1000)).toISOString();
  const base = (extra = {}) => ({ sessionId: SESSION, cwd, ...extra });
  const out = { main: [], sub: [] };
  let n = 0;
  const id = () => `toolu_${String(++n).padStart(4, '0')}`;
  const user = (to, text, extra) => to.push({ type: 'user', timestamp: tick(), ...base(extra), message: { role: 'user', content: text } });
  const say = (to, model, text, extra) => to.push({ type: 'assistant', timestamp: tick(), ...base(extra), message: { role: 'assistant', model, content: [{ type: 'text', text }] } });
  const call = (to, model, name, input, result, extra) => {
    const callId = id();
    to.push({ type: 'assistant', timestamp: tick(), ...base(extra), message: { role: 'assistant', model, content: [{ type: 'tool_use', id: callId, name, input }] } });
    to.push({ type: 'user', timestamp: tick(2), ...base(extra), toolUseResult: result.toolUseResult,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: result.content, ...(result.error ? { is_error: true } : {}) }] } });
    return callId;
  };
  const read = (name, from, count) => {
    const got = L.slice(from - 1, from - 1 + count);
    return { content: got.map((l, i) => `${from + i}\t${l}`).join('\n'),
      toolUseResult: { type: 'text', file: { filePath: file(name), content: got.join('\n'), numLines: got.length, startLine: from, totalLines: 290 } } };
  };

  // --- main thread: reads the first 120 lines, searches for "fee", fails to open a schedule, answers.
  user(out.main, 'Summarize lease.md for me. What is the notice period, and what fees are there?');
  call(out.main, MAIN_MODEL, 'Read', { file_path: file('lease.md'), limit: 120 }, read('lease.md', 1, 120));
  call(out.main, MAIN_MODEL, 'Grep', { pattern: 'fee', path: file('lease.md'), output_mode: 'content' },
    { content: `201:${L[200]}\n244:${L[243]}`, toolUseResult: { mode: 'content', numFiles: 1, filenames: [], content: `201:${L[200]}\n244:${L[243]}`, numLines: 2 } });
  call(out.main, MAIN_MODEL, 'Read', { file_path: file('schedule-b.md') },
    { content: 'File does not exist. Note: your current working directory is C:/work/lease.', error: true, toolUseResult: 'Error: File does not exist.' });
  const summaryV1 = '# Lease summary\n\nNotice: 60 days.\nFees: late fee, cleaning fee.\nPets are allowed with a 300 EUR deposit.\n';
  call(out.main, MAIN_MODEL, 'Write', { file_path: file('summary.md'), content: summaryV1 },
    { content: 'File created successfully.', toolUseResult: { type: 'create', filePath: file('summary.md') } });

  // --- a checker on another model reads further and reports back.
  const agentId = 'abcdef0123456789a';
  const sub = { isSidechain: true, agentId };
  const taskId = id();
  out.main.push({ type: 'assistant', timestamp: tick(), ...base(), message: { role: 'assistant', model: MAIN_MODEL,
    content: [{ type: 'tool_use', id: taskId, name: 'Agent', input: { description: 'Review the lease summary against the lease', prompt: 'Check summary.md against lease.md.' } }] } });
  user(out.sub, 'Check summary.md against lease.md.', sub);
  call(out.sub, CHECK_MODEL, 'Read', { file_path: file('summary.md') },
    { content: summaryV1.split('\n').map((l, i) => `${i + 1}\t${l}`).join('\n'),
      toolUseResult: { type: 'text', file: { filePath: file('summary.md'), content: summaryV1, numLines: 6, startLine: 1, totalLines: 6 } } }, sub);
  call(out.sub, CHECK_MODEL, 'Read', { file_path: file('lease.md'), offset: 121, limit: 140 }, read('lease.md', 121, 140), sub);
  say(out.sub, CHECK_MODEL, 'The lease says nothing about pets. Remove that line from the summary.', sub);
  out.main.push({ type: 'user', timestamp: tick(), ...base(), toolUseResult: { status: 'completed' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: taskId, content: 'The lease says nothing about pets. Remove that line from the summary.' }] } });

  call(out.main, MAIN_MODEL, 'Edit', { file_path: file('summary.md'), old_string: 'Pets are allowed with a 300 EUR deposit.\n', new_string: '' },
    { content: 'The file has been updated.', toolUseResult: { filePath: file('summary.md') } });
  say(out.main, MAIN_MODEL, [
    '## Summary of the lease',
    '',
    '- The notice period is 60 days for either party.',
    '- The lease states: "Either party may end this lease with 60 days written notice."',
    '- The lease states: "The tenant must repaint all walls before leaving the unit."',
    '- The lease says: "A cleaning fee of 180 EUR is kept from the deposit when the tenant leaves."',
    '- Lines 265-275 of the lease cover early termination by the landlord.',
    '- A late fee of 35 EUR applies after the fifth day of the month.',
    '- Pets are allowed with a deposit of 300 EUR.',
    '',
    'Would you like me to draft a notice letter?',
  ].join('\n'));

  fs.mkdirSync(path.join(dir, SESSION, 'subagents'), { recursive: true });
  const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), jsonl(out.main));
  fs.writeFileSync(path.join(dir, SESSION, 'subagents', `agent-${agentId}.jsonl`), jsonl(out.sub));
  fs.writeFileSync(path.join(dir, SESSION, 'subagents', `agent-${agentId}.meta.json`),
    JSON.stringify({ agentType: 'general-purpose', description: 'Review the lease summary against the lease', toolUseId: taskId, model: CHECK_MODEL }));
  fs.writeFileSync(path.join(dir, 'lease.md'), lease);
  return { session: path.join(dir, `${SESSION}.jsonl`), lease: path.join(dir, 'lease.md') };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const dir = process.argv[2] || 'demo';
  const r = makeDemo(dir);
  console.log(`Invented session written to ${dir}\n  node bin/readproof.mjs report ${r.session} --doc ${r.lease} --out ${path.join(dir, 'report.html')}`);
}
