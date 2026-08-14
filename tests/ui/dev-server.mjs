// dev-server.mjs — 本地调试服务器：静态文件 + /api/fetch 边缘函数（直接调用真实的
// edge-functions/api/fetch.js，本地测试即生产代码验证）
// 运行：node tests/ui/dev-server.mjs （站点根 = 仓库根，PORT 环境变量可改端口）
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequest } from '../../edge-functions/api/fetch.js';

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
  req.on('end', () => r(Buffer.concat(chunks)));
  req.on('error', j);
});

/** 把 node 请求转换为 Web Request 并交给边缘函数处理 */
async function runEdgeFunction(req, url) {
  const body = req.method === 'POST' ? await readBody(req) : undefined;
  const webReq = new Request(`http://localhost${url.pathname}${url.search}`, {
    method: req.method,
    headers: req.headers,
    body,
  });
  const resp = await onRequest({ request: webReq });
  const buf = Buffer.from(await resp.arrayBuffer());
  const headers = {};
  resp.headers.forEach((v, k) => { headers[k] = v; });
  return { status: resp.status, headers, body: buf };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname.startsWith('/api/fetch')) {
    try {
      const out = await runEdgeFunction(req, url);
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('edge function error: ' + e.message);
    }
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
