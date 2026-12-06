// A stand-in judge for tests: no model, fixed rules. Reads the prompt on standard input.
let input = '';
for await (const chunk of process.stdin) input += chunk;
const statements = input.split('=== STATEMENTS ===')[1].trim().split('\n').map((l) => l.split('\t'));
const out = statements.map(([id, text]) => {
  if (/60 days/.test(text)) return { id, verdict: 'supported', reason: 'Clause 4 gives 60 days.', doc: 'lease.md', from: 40, to: 40 };
  if (/pets/i.test(text)) return { id, verdict: 'not_supported', reason: 'The lease does not mention pets.' };
  if (/late fee/i.test(text)) return { id, verdict: 'supported', reason: 'Clause 21 sets the late fee.', doc: 'lease.md', from: 201, to: 201 };
  return { id, verdict: 'cant_tell', reason: 'Not a claim about the document.' };
});
console.log(JSON.stringify({ result: 'Here you go:\n' + JSON.stringify(out) }));
