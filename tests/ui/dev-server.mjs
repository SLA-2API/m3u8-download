// dev-server.mjs — 本地调试服务器：静态文件 + /api/fetch 代理（模拟 Pages Functions）
// 运行：node tests/ui/dev-server.mjs （站点根 = 仓库根）
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.bin': 'application/octet-stream',
};

const readBody = (req) => new Promise((r, j) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => r(Buffer.concat(chunks).toString('utf8')));
  req.on('error', j);
});

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/fetch' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { res.writeHead(400); res.end('bad json'); return; }
    const h = { ...(body.headers || {}) };
    if (!h['User-Agent']) h['User-Agent'] = 'Mozilla/5.0';
    if (body.range) h['Range'] = body.range;
    try {
      const upstream = await fetch(body.url, { headers: h, redirect: 'follow', signal: AbortSignal.timeout(60000) });
      const buf = await upstream.arrayBuffer();
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
        'X-Final-URL': upstream.url,
      });
      res.end(Buffer.from(buf));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end('proxy error: ' + e.message);
    }
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }

  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = resolve(join(ROOT, normalize(p).replace(/^[/\\]+/, '')));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  if (!existsSync(file)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream' });
  res.end(readFileSync(file));
});

const PORT = Number(process.env.PORT || 8788);
server.listen(PORT, '127.0.0.1', () => console.log(`dev server: http://127.0.0.1:${PORT}`));
