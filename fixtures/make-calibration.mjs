// Writes an invented session for checking a judge against a person's labels.
// The model reads the whole document and then makes 24 plain statements about it: some right, some wrong in
// a small way (a number, a party, a condition), some about things the document never mentions.
// None has a quote or a line number, so none is settled by code and all go to the judge.
// Nothing here comes from a real session. Usage: node fixtures/make-calibration.mjs [out dir]
import fs from 'node:fs';
import path from 'node:path';

export const SESSION = '22222222-3333-4444-8555-666666666666';
const MODEL = 'model-a-small';

export const AGREEMENT = `# Cleaning services agreement: Northgate Dental Practice

Between Brightwell Cleaning Ltd ("the Contractor") and Northgate Dental Practice ("the Client").

1. Term. This agreement starts on 1 March 2026 and runs for 24 months.
2. Renewal. It renews for a further 12 months unless either party gives written notice at least 90 days before the end of the term.
3. Service days. The Contractor cleans the premises on Monday to Friday, after 18:30.
4. Saturday cleaning. A Saturday clean is provided only in weeks when the Client has held a Saturday clinic and has asked for it by Thursday noon.
5. Scope. Each visit covers the four treatment rooms, the waiting area, the staff kitchen and both toilets.
6. Exclusions. The Contractor does not clean dental instruments, clinical waste bins or the inside of the sterilisation room.
7. Windows. Inside windows are cleaned monthly. Outside windows are cleaned every three months.
8. Supplies. The Contractor provides all cleaning products. The Client provides paper towels, soap and toilet paper.
9. Products. Only products on the Client's approved list may be used in treatment rooms.
10. Fee. The monthly fee is 1,850 GBP plus VAT.
11. Saturday fee. Each Saturday clean is charged at 95 GBP plus VAT.
12. Price changes. The fee may rise once a year, on 1 March, by no more than 4 percent.
13. Invoices. The Contractor invoices on the last working day of each month. Payment is due within 30 days of the invoice date.
14. Late payment. Interest of 2 percent a month applies to amounts more than 14 days overdue.
15. Staff. All cleaning staff must hold a current background check before their first visit.
16. Keys. The Contractor holds two sets of keys and one alarm code. A lost key must be reported within 24 hours.
17. Lost key cost. The Contractor pays for changing the locks if a key is lost by its staff.
18. Missed visits. A missed visit is made up within two working days or credited at 85 GBP.
19. Complaints. The Client reports a complaint by email. The Contractor responds within one working day and fixes the problem within three.
20. Inspections. The parties inspect the premises together every quarter.
21. Insurance. The Contractor keeps public liability insurance of at least 5 million GBP.
22. Damage. The Contractor is liable for damage caused by its staff, up to 50,000 GBP per incident.
23. Termination for convenience. Either party may end this agreement with 60 days written notice after the first 12 months.
24. Termination for cause. The Client may end this agreement with 7 days notice if three complaints in any 30-day period are not fixed in time.
25. Non-payment. The Contractor may suspend the service if an invoice is more than 45 days overdue.
26. Confidentiality. Cleaning staff must not read, move or photograph patient records.
27. Subcontracting. The Contractor may not subcontract without the Client's written consent.
28. Governing law. This agreement is governed by the law of England and Wales.
`;

export const STATEMENTS = [
  'The agreement runs for 24 months from 1 March 2026.',
  'It renews automatically for another 24 months unless notice is given.',
  'Notice to stop the renewal must be given at least 90 days before the term ends.',
  'Cleaning takes place every weekday evening after 18:30.',
  'Saturday cleaning is included every week at no extra cost.',
  'The cleaners are responsible for emptying the clinical waste bins.',
  'Outside windows are cleaned four times a year.',
  'The client supplies the cleaning products.',
  'The monthly fee is 1,850 GBP before VAT.',
  'The fee can go up by at most 4 percent a year.',
  'Invoices must be paid within 14 days.',
  'Late payment interest is 2 percent a year.',
  'Every cleaner needs a background check before starting.',
  'If a cleaner loses a key, the client pays to change the locks.',
  'A missed visit is either made up within two working days or credited.',
  'The contractor carries public liability insurance of at least 5 million GBP.',
  'The contractor has unlimited liability for damage caused by its staff.',
  'Either side can end the agreement at any time with 60 days notice.',
  'The client can end it on 7 days notice if complaints keep going unfixed.',
  'The contractor employs twelve cleaners at this site.',
  'Brightwell has cleaned the practice since 2019.',
  'The contractor may use subcontractors freely.',
  'Disputes go to arbitration in London.',
  'Staff are forbidden from photographing patient records.',
];

export function makeCalibration(dir) {
  const cwd = 'C:/work/cleaning';
  const docPath = `${cwd}/agreement.md`;
  const L = AGREEMENT.split('\n').slice(0, -1);
  let clock = Date.parse('2026-02-03T14:00:00.000Z');
  const tick = (s = 5) => new Date((clock += s * 1000)).toISOString();
  const base = { sessionId: SESSION, cwd };
  const rows = [
    { type: 'user', timestamp: tick(), ...base, message: { role: 'user', content: 'Read agreement.md and tell me the main terms.' } },
    { type: 'assistant', timestamp: tick(), ...base, message: { role: 'assistant', model: MODEL, content: [{ type: 'tool_use', id: 'toolu_c001', name: 'Read', input: { file_path: docPath } }] } },
    { type: 'user', timestamp: tick(2), ...base,
      toolUseResult: { type: 'text', file: { filePath: docPath, content: L.join('\n'), numLines: L.length, startLine: 1, totalLines: L.length } },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_c001', content: L.map((l, i) => `${i + 1}\t${l}`).join('\n') }] } },
    { type: 'assistant', timestamp: tick(20), ...base, message: { role: 'assistant', model: MODEL,
      content: [{ type: 'text', text: ['## Main terms of the cleaning agreement', '', ...STATEMENTS.map((s) => `- ${s}`)].join('\n') }] } },
  ];
  fs.mkdirSync(dir, { recursive: true });
  const session = path.join(dir, `${SESSION}.jsonl`);
  const doc = path.join(dir, 'agreement.md');
  fs.writeFileSync(session, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(doc, AGREEMENT);
  return { session, doc };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const dir = process.argv[2] || 'demo/calibration';
  const r = makeCalibration(dir);
  console.log(`Invented calibration session written to ${dir}\n  node bin/readproof.mjs report ${r.session} --doc ${r.doc} --json ${path.join(dir, 'report.json')} --out ${path.join(dir, 'report.html')}`);
}
