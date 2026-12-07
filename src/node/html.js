// One self-contained HTML file: styles, page code and the report data inside it. No server, no network.
import fs from 'node:fs';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { blindReport } from '../render/label-page.js';

const here = (f) => new URL(f, import.meta.url);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function toHtml(report) {
  const css = fs.readFileSync(here('../render/style.css'), 'utf8');
  const js = fs.readFileSync(here('../render/page.js'), 'utf8').replace(/^export /gm, '');
  const data = zlib.gzipSync(Buffer.from(JSON.stringify(report))).toString('base64');
  // If the report cannot be unpacked (an old browser, a damaged file), say so in plain words instead of loading forever.
  const failure = 'This report could not be opened in this browser. Try a current version of Chrome, Edge, Firefox or Safari.';
  const scriptBody = `\n${js}\ntry {\n  const bytes = Uint8Array.from(atob("${data}"), (c) => c.charCodeAt(0));\n  const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();\n  render(JSON.parse(text), document.getElementById('app'));\n} catch (e) {\n  document.getElementById('app').textContent = ${JSON.stringify(failure)};\n}\n`.replace(/\r\n?/g, '\n');
  const hash = crypto.createHash('sha256').update(scriptBody, 'utf8').digest('base64');
  const csp = `default-src 'none'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'`;
  // A mail preview or a locked-down viewer may not run scripts. The four plain sentences are still worth showing.
  const sentences = Object.values(report.summary || {}).filter((s) => typeof s === 'string' && s).map((s) => `<p>${esc(s)}</p>`).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${esc(report.title || 'Session report')} · readproof</title>
<style>${css}</style>
<noscript><style>#app { display: none; }</style></noscript>
</head>
<body>
<noscript>
<section>
<h1>${esc(report.title || 'Session report')}</h1>
${sentences}
<p>Turn on scripts, or open this file in a web browser, to see the full report.</p>
</section>
</noscript>
<main id="app"><p>Loading the report…</p></main>
<script type="module">${scriptBody}</script>
</body>
</html>
`;
}

export function toLabelHtml(report) {
  const payload = blindReport(report);
  const css = [
    fs.readFileSync(here('../render/style.css'), 'utf8'),
    fs.readFileSync(here('../render/label-page.css'), 'utf8'),
  ].join('\n').replace(/\r\n?/g, '\n');
  const js = fs.readFileSync(here('../render/label-page.js'), 'utf8').replace(/^export /gm, '');
  const data = zlib.gzipSync(Buffer.from(JSON.stringify(payload))).toString('base64');
  const scriptBody = `\n${js}\nconst bytes = Uint8Array.from(atob("${data}"), (c) => c.charCodeAt(0));\nconst text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();\nrenderLabelPage(JSON.parse(text), document.getElementById('app'));\n`.replace(/\r\n?/g, '\n');
  const hash = crypto.createHash('sha256').update(scriptBody, 'utf8').digest('base64');
  const csp = `default-src 'none'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${esc(payload.title || 'Label statements')} · readproof</title>
<style>${css}</style>
</head>
<body>
<main id="app"><p>Loading the labelling page…</p></main>
<script type="module">${scriptBody}</script>
</body>
</html>
`;
}
