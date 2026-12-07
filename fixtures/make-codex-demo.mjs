// Writes an invented Codex session with a known truth, so tests can check every number in the report.
// Nothing here comes from a real session. Usage: node fixtures/make-codex-demo.mjs [out dir]
import fs from 'node:fs';
import path from 'node:path';

export const CODEX_SESSION = '22222222-3333-4444-8555-666666666666';
export const CODEX_SUB_SESSION = '22222222-3333-4444-8555-777777777777';
export const CODEX_MAIN_MODEL = 'codex-model-a';
export const CODEX_CHECK_MODEL = 'codex-model-b';

export function contractText() {
  const lines = [];
  for (let i = 1; i <= 200; i++) {
    if (i === 1) lines.push('# Building Maintenance Agreement: Oak Court');
    else if (i === 25) lines.push('3. Either party may cancel this agreement with 45 days written notice.');
    else if (i === 70) lines.push('8. The monthly retainer is 1,250 EUR, payable on the first business day.');
    else if (i === 140) lines.push('16. Emergency call-outs are billed at 95 EUR per hour.');
    else if (i === 180) lines.push('20. Annual roof inspection is included at no extra cost.');
    else lines.push(i % 10 === 0 ? '' : `Section text ${i}: standard maintenance duties apply as agreed by both parties.`);
  }
  return lines.join('\n') + '\n';
}

export function makeCodexDemo(dir) {
  const contract = contractText();
  const L = contract.split('\n').slice(0, 200);
  const cwd = 'C:/work/maintenance';
  let clock = Date.parse('2026-02-10T11:00:00.000Z');
  const tick = (s = 5) => new Date((clock += s * 1000)).toISOString();
  let callNum = 0;
  const cid = () => `call_${String(++callNum).padStart(4, '0')}`;

  const main = [];
  const sub = [];

  const rec = (to, type, payload, dt = 5) => to.push({ timestamp: tick(dt), type, payload });
  const execCall = (to, cmd, exitCode, output, workdir = cwd) => {
    const call_id = cid();
    rec(to, 'response_item', {
      type: 'function_call',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd, workdir }),
      call_id,
    });
    const formatted = [
      `Chunk ID: chk_${call_id}`,
      'Wall time: 0.0310 seconds',
      `Process exited with code ${exitCode}`,
      'Output:',
      output,
    ].join('\n');
    rec(to, 'response_item', { type: 'function_call_output', call_id, output: formatted }, 2);
    return call_id;
  };
  const patchCall = (to, patchText, exitCode, output) => {
    const call_id = cid();
    rec(to, 'response_item', {
      type: 'custom_tool_call',
      status: 'completed',
      call_id,
      name: 'apply_patch',
      input: patchText,
    });
    rec(to, 'response_item', {
      type: 'custom_tool_call_output',
      call_id,
      output: JSON.stringify({ output, metadata: { exit_code: exitCode, duration_seconds: 0.02 } }),
    }, 2);
    return call_id;
  };

  // --- main Codex thread
  rec(main, 'session_meta', { id: CODEX_SESSION, timestamp: tick(0), cwd, originator: 'codex_cli_rs', cli_version: '0.1.0', source: 'cli' }, 0);
  rec(main, 'turn_context', { turn_id: 'turn-1', cwd, model: CODEX_MAIN_MODEL }, 1);
  // Harness boilerplate wrapper that should be ignored
  rec(main, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>C:/work/maintenance</cwd>\n</environment_context>' }] }, 1);
  // Real user prompt logged as both response_item and event_msg (must deduplicate to 1 span)
  const prompt = 'Summarize contract.md. What is the cancellation notice period and what fees apply?';
  rec(main, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }, 1);
  rec(main, 'event_msg', { type: 'user_message', message: prompt }, 0);
  // Reasoning logged as both response_item and event_msg (must deduplicate)
  rec(main, 'response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspect the agreement.' }] }, 1);
  rec(main, 'event_msg', { type: 'agent_reasoning', text: 'Inspect the agreement.' }, 0);

  // Read lines 1..100 of contract.md via sed (50% of 200 lines)
  execCall(main, "sed -n '1,100p' contract.md", 0, L.slice(0, 100).join('\n') + '\n');
  // Search for Emergency via rg -n (search hit on line 140)
  execCall(main, "rg -n 'Emergency' contract.md", 0, `140:${L[139]}\n`);
  // Failed step: missing file (non-zero exit code)
  execCall(main, 'cat appendix-c.md', 1, 'cat: appendix-c.md: No such file or directory\n');
  // Write initial brief.md via apply_patch
  patchCall(
    main,
    '*** Begin Patch\n*** Add File: brief.md\n+# Maintenance brief\n+Notice: 45 days.\n+Roof inspection costs 500 EUR.\n*** End Patch\n',
    0,
    'Success. Updated the following files:\nA brief.md\n',
  );

  // Spawn a reviewer helper agent on a different model
  const spawnId = cid();
  rec(main, 'response_item', {
    type: 'function_call',
    name: 'spawn_agent',
    arguments: JSON.stringify({ agent_type: 'reviewer', message: 'Review brief.md against contract.md.' }),
    call_id: spawnId,
  });

  // --- subagent rollout
  rec(sub, 'session_meta', {
    id: CODEX_SUB_SESSION,
    timestamp: tick(1),
    cwd,
    originator: 'codex_cli_rs',
    cli_version: '0.1.0',
    source: { subagent: { thread_spawn: { parent_thread_id: CODEX_SESSION, depth: 1, agent_nickname: 'Review the maintenance brief', agent_role: 'reviewer' } } },
  }, 0);
  rec(sub, 'turn_context', { turn_id: 'sub-1', cwd, model: CODEX_CHECK_MODEL }, 1);
  rec(sub, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review brief.md against contract.md.' }] }, 1);
  execCall(sub, 'cat brief.md', 0, '# Maintenance brief\nNotice: 45 days.\nRoof inspection costs 500 EUR.\n');
  // Helper reads lines 101..160 (60 lines -> helper state; lines 161..200 never loaded)
  execCall(sub, "sed -n '101,160p' contract.md", 0, L.slice(100, 160).join('\n') + '\n');
  rec(sub, 'response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'I could not confirm the roof fee in lines 101 to 160.' }] }, 2);

  rec(main, 'response_item', {
    type: 'function_call_output',
    call_id: spawnId,
    output: JSON.stringify({ agent_id: CODEX_SUB_SESSION, status: 'completed', output: 'I could not confirm the roof fee in lines 101 to 160.' }),
  }, 2);

  // Main rewrites brief.md after reviewer finishes (inferred replacement)
  patchCall(
    main,
    '*** Begin Patch\n*** Update File: brief.md\n@@\n-Roof inspection costs 500 EUR.\n+Emergency call-outs are 95 EUR per hour.\n*** End Patch\n',
    0,
    'Success. Updated the following files:\nM brief.md\n',
  );

  // Final answer logged as both response_item and event_msg (must deduplicate)
  const answer = [
    '## Maintenance agreement summary',
    '',
    '- The cancellation notice period is 45 days for either party.',
    '- The agreement states: "Either party may cancel this agreement with 45 days written notice."',
    '- The agreement states: "The contractor must repaint the lobby every spring at no charge."',
    '- Lines 175-185 of contract.md cover the annual roof inspection.',
    '- Parking permits cost 220 EUR per quarter.',
  ].join('\n');
  rec(main, 'response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: answer }] }, 2);
  rec(main, 'event_msg', { type: 'agent_message', message: answer }, 0);
  rec(main, 'event_msg', { type: 'task_complete', turn_id: 'turn-1', last_agent_message: answer }, 0);

  const sessionDir = path.join(dir, 'codex-session');
  fs.mkdirSync(sessionDir, { recursive: true });
  const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const mainFile = path.join(sessionDir, `rollout-${CODEX_SESSION}.jsonl`);
  const subFile = path.join(sessionDir, `rollout-${CODEX_SUB_SESSION}.jsonl`);
  const contractFile = path.join(dir, 'contract.md');
  fs.writeFileSync(mainFile, jsonl(main));
  fs.writeFileSync(subFile, jsonl(sub));
  fs.writeFileSync(contractFile, contract);
  return { sessionDir, session: mainFile, subSession: subFile, contract: contractFile };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const dir = process.argv[2] || 'demo-codex';
  const r = makeCodexDemo(dir);
  console.log(`Invented Codex session written to ${dir}\n  node bin/readproof.mjs report ${r.sessionDir} --doc ${r.contract} --out ${path.join(dir, 'report.html')}`);
}
