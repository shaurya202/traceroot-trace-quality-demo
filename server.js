'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const HOST = '127.0.0.1';
const PORT =
  process.env.PORT !== undefined && process.env.PORT !== ''
    ? Number(process.env.PORT)
    : 4173;
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

const STATIC_FILES = new Map([
  ['/', { file: path.join(__dirname, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: path.join(__dirname, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/checks.js', { file: path.join(__dirname, 'checks.js'), type: 'application/javascript; charset=utf-8' }],
]);

function readFixtures() {
  const names = fs
    .readdirSync(FIXTURES_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort();
  return names.map((name) => ({
    name,
    data: JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')),
  }));
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const rawUrl = req.url || '/';
  if (rawUrl.includes('..') || /%2e/i.test(rawUrl)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const reqUrl = new URL(rawUrl, `http://${HOST}`);
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  if (reqUrl.pathname === '/api/fixtures') {
    try {
      sendJson(res, 200, readFixtures());
    } catch (err) {
      sendJson(res, 500, { error: `Failed to load fixtures: ${err.message}` });
    }
    return;
  }

  const asset = STATIC_FILES.get(reqUrl.pathname);
  if (!asset) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  fs.readFile(asset.file, (err, content) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal server error');
      return;
    }
    res.writeHead(200, {
      'Content-Type': asset.type,
      'Cache-Control': 'no-store',
    });
    res.end(content);
  });
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  console.log(`Local mock trace-quality demo running at http://${HOST}:${addr.port}`);
  console.log('Loopback only. Mock traces only. Press Ctrl+C to stop.');
});
