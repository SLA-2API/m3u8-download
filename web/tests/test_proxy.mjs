// test_proxy.mjs — Pages Functions 代理逻辑验证（本地 http.server 提供上游）
import { onRequest } from '../functions/api/fetch.js';
import * as core from '../core.js';

let failed = 0;
function check(name, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failed++;
}

// OPTIONS 预检
const pre = await onRequest({ request: new Request('http://x/api/fetch', { method: 'OPTIONS' }) });
check('OPTIONS 204 + CORS', pre.status === 204 && pre.headers.get('access-control-allow-origin') === '*');

// POST 拉取本地 playlist
const req = new Request('http://x/api/fetch', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ url: 'http://127.0.0.1:8731/enc.m3u8', headers: { 'User-Agent': 'test' } }),
});
const resp = await onRequest({ request: req });
const text = await resp.text();
check('POST 代理返回 200 + playlist 内容', resp.status === 200 && text.includes('#EXT-X-KEY'));
check('返回 X-Final-URL', !!resp.headers.get('x-final-url'));
check('CORS 头', resp.headers.get('access-control-allow-origin') === '*');

// Range 请求透传（本地 http.server 不支持 Range，用支持 Range 的 Apple CDN 验证）
const r2 = new Request('http://x/api/fetch', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url: 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/v7/main.mp4',
    range: 'bytes=0-15',
  }),
});
const resp2 = await onRequest({ request: r2 });
const buf2 = new Uint8Array(await resp2.arrayBuffer());
check('Range 透传 206 + 16 字节', resp2.status === 206 && buf2.byteLength === 16);

// 上游忽略 Range 时（本地 http.server 返回 200 整包）→ 代理原样透传，由 core 本地切片
const r2b = new Request('http://x/api/fetch', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ url: 'http://127.0.0.1:8731/seg_000.ts', range: 'bytes=0-15' }),
});
const resp2b = await onRequest({ request: r2b });
check('上游忽略 Range 时透传 200 整包', resp2b.status === 200);
const fakeFn = async () => ({
  url: 'http://127.0.0.1:8731/seg_000.ts',
  status: 200,
  arrayBuffer: () => resp2b.arrayBuffer(),
});
const sliced = await core.fetchBinary(fakeFn, 'x', {}, 'bytes=0-15', 1);
check('core 本地切片回退', sliced.byteLength === 16);

// 缺 url 参数
const r3 = await onRequest({ request: new Request('http://x/api/fetch', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }) });
check('缺 url 返回 400', r3.status === 400);

// 上游 404
const r4 = await onRequest({ request: new Request('http://x/api/fetch', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ url: 'http://127.0.0.1:8731/nope.m3u8' }) }) });
check('上游 404 透传', r4.status === 404);

console.log(failed ? `\n❌ ${failed} 项失败` : '\n✅ 全部通过');
process.exit(failed ? 1 : 0);
