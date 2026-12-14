#!/usr/bin/env node
// Serves site/ on http://127.0.0.1:<port> (default 8080) the way Cloudflare Pages does: / -> index.html,
// /local -> local.html, with the Content-Security-Policy of site/_headers.
// For local testing of the dashboard: start runs with E2EBOT_ORIGINS=http://127.0.0.1:<port>.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const SITE = path.join(import.meta.dirname, '..', 'site');
const port = Number(process.argv[2] || 8080);
const csp = fs.readFileSync(path.join(SITE, '_headers'), 'utf8').match(/Content-Security-Policy: (.*)/)[1];
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const name = p === '/' ? 'index.html' : /^\/[a-z]+$/.test(p) ? p.slice(1) + '.html' : path.basename(p);
  const file = path.join(SITE, name);
  if (name.startsWith('_') || !fs.existsSync(file)) return res.writeHead(404).end('not found');
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'content-security-policy': csp, 'cache-control': 'no-cache' });
  res.end(fs.readFileSync(file));
}).listen(port, '127.0.0.1', () => console.log(`site on http://127.0.0.1:${port}/ (local runs: /local)`));
