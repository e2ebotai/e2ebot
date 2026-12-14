#!/usr/bin/env node
// Serves src/ui/ (plus site/_headers and site/404.html) on http://127.0.0.1:<port> (default 8080) the way Cloudflare Pages does: / -> index.html,
// /local -> local.html, anything else -> 404.html with status 404, with the Content-Security-Policy of site/_headers.
// For local testing of the dashboard: start runs with E2EBOT_ORIGINS=http://127.0.0.1:<port>.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const SITE = path.join(import.meta.dirname, '..', 'site');
const UI = path.join(import.meta.dirname, '..', 'src', 'ui');
const port = Number(process.argv[2] || 8080);
const csp = fs.readFileSync(path.join(SITE, '_headers'), 'utf8').match(/Content-Security-Policy: (.*)/)[1];
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const name = p === '/' ? 'index.html' : /^\/[a-z]+$/.test(p) ? p.slice(1) + '.html' : path.basename(p);
  const file = path.join(UI, name);
  const found = !name.startsWith('_') && name !== '404.html' && fs.existsSync(file);
  res.writeHead(found ? 200 : 404, { 'content-type': types[found ? path.extname(file) : '.html'] || 'application/octet-stream', 'content-security-policy': csp, 'cache-control': 'no-cache' });
  res.end(fs.readFileSync(found ? file : path.join(SITE, '404.html')));
}).listen(port, '127.0.0.1', () => console.log(`site on http://127.0.0.1:${port}/ (local runs: /local)`));
