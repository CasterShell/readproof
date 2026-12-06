// A tiny static server for looking at the web app and the demo report locally. Not part of the tool.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd(), port = +process.argv[2] || 4173;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.md': 'text/plain; charset=utf-8', '.jsonl': 'text/plain; charset=utf-8' };
http.createServer((req, res) => {
  let p = path.normalize(path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
  if (!p.startsWith(root)) { res.writeHead(403).end(); return; }
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');
  if (!fs.existsSync(p)) { res.writeHead(404).end('not found'); return; }
  res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' }).end(fs.readFileSync(p));
}).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/web/`));
