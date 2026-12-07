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
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(report.title || 'Session report')} · readproof</title>
<style>${css}</style>
</head>
<body>
<main id="app"><p>Loading the report…</p></main>
<script type="module">
${js}
const bytes = Uint8Array.from(atob("${data}"), (c) => c.charCodeAt(0));
const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
render(JSON.parse(text), document.getElementById('app'));
</script>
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
