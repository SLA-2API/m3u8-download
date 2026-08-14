// test_edgefn.mjs — EdgeOne Pages 边缘函数（edge-functions/api/fetch.js）逻辑验证
// 直接调用 onRequest 处理器，无需本地服务模拟
import { onRequest } from '../edge-functions/api/fetch.js';

let failed = 0;
function check(name, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failed++;
}
const mkReq = (method, body) => new Request('http://localhost/api/fetch', {
  method,
  headers: { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

// OPTIONS 预检
const pre = await onRequest({ request: mkReq('OPTIONS') });
check('OPTIONS 204 + CORS 头', pre.status === 204 &&
  pre.headers.get('access-control-allow-origin') === '*' &&
  pre.headers.get('access-control-allow-headers')?.includes('Content-Type'));

// 非 POST → 405
const bad = await onRequest({ request: mkReq('GET') });
check('GET → 405', bad.status === 405);

// 缺 url → 400
const noUrl = await onRequest({ request: mkReq('POST', { headers: {} }) });
check('缺 url → 400', noUrl.status === 400);

// 正常代理：本地加密流 playlist
const ok = await onRequest({ request: mkReq('POST', { url: 'http://127.0.0.1:8731/enc.m3u8' }) });
const text = await ok.text();
check('POST 代理 200 + playlist 内容', ok.status === 200 && text.includes('#EXT-X-KEY'));
check('X-Final-URL 头', !!ok.headers.get('x-final-url'));

// Range 透传（本地 http.server 忽略 Range → 200 整包，由 core 本地切片）
const rng = await onRequest({ request: mkReq('POST', {
  url: 'http://127.0.0.1:8731/seg_000.ts', range: 'bytes=0-15' }) });
const buf = new Uint8Array(await rng.arrayBuffer());
check('Range 请求透传（服务器忽略时返回 200 整包）', rng.status === 200 && buf.byteLength > 16);

// 自定义请求头透传
const hdr = await onRequest({ request: mkReq('POST', {
  url: 'http://127.0.0.1:8731/plain-nope.m3u8', headers: { 'X-Test': 'abc' } }) });
check('上游 404 透传', hdr.status === 404);

console.log(failed ? `\n❌ ${failed} 项失败` : '\n✅ 全部通过');
process.exit(failed ? 1 : 0);
