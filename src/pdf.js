// Page count without a PDF library: counts page objects in the raw bytes.
// Right for simple PDFs; a PDF that packs its objects into compressed streams hides them, so the result is an estimate.
export function estimatePdfPages(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 65536) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 65536));
  const pages = (s.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
  const declared = [...s.matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)/g)].map((m) => +m[1]);
  return Math.max(pages, ...declared, 0) || null;
}
