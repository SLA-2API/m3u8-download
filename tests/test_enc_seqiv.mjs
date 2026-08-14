// test_enc_seqiv.mjs — 默认 IV（媒体序号）路径验证：自包含，无需外部服务
// 用 WebCrypto 按 HLS 规范（IV = 大端媒体序号）加密明文孪生流，再用 core 解密比对
import * as core from '../core.js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const PLAIN_DIR = '/tmp/hls_plain';
const OUT_DIR = '/tmp/hls_seqiv';
mkdirSync(OUT_DIR, { recursive: true });

// ① 生成 seq-IV 加密流（playlist 不含 IV 属性）
const keyBytes = new Uint8Array(16).fill(7);
const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt']);
const playlist = [
  '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:0',
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
];
const plainFiles = [];
for (let i = 0; i < 3; i++) {
  const plain = new Uint8Array(readFileSync(join(PLAIN_DIR, `seg_00${i}.ts`)));
  plainFiles.push(plain);
  const iv = core.defaultIv(i);
  const enc = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, plain));
  writeFileSync(join(OUT_DIR, `seg_00${i}.ts`), enc);
  playlist.push('#EXTINF:2.4,', `seg_00${i}.ts`);
}
playlist.push('#EXT-X-ENDLIST');
writeFileSync(join(OUT_DIR, 'key.bin'), keyBytes);
writeFileSync(join(OUT_DIR, 'enc.m3u8'), playlist.join('\n') + '\n');

// ② 内联 HTTP 服务
const server = createServer((req, res) => {
  const file = join(OUT_DIR, decodeURIComponent(req.url.split('?')[0]));
  try {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(readFileSync(file));
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const fetchFn = async (url, { headers = {}, range = null } = {}) => {
  const h = { ...headers };
  if (range) h['Range'] = range;
  const r = await fetch(url, { headers: h, signal: AbortSignal.timeout(10000) });
  return { url: r.url, status: r.status, arrayBuffer: () => r.arrayBuffer() };
};

let failed = 0;
function check(name, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failed++;
}

try {
  const r = await fetchFn(`${BASE}/enc.m3u8`);
  const media = core.parsePlaylist(new TextDecoder().decode(await r.arrayBuffer()), r.url);
  check('解析：3 分片 + AES-128 key', !media.isMaster && media.segments.length === 3 &&
    media.segments.every((s) => s.key && s.key.method === 'AES-128'));
  check('playlist 无显式 IV', media.segments.every((s) => !s.key.iv));

  const keys = await core.fetchKeys(fetchFn, media.segments, {});
  const kb = keys.get(media.segments[0].key.uri);
  check('密钥 16 字节', kb && kb.byteLength === 16);

  const parts = await core.downloadSegments(fetchFn, media.segments, {}, { concurrency: 4 });
  const decParts = await core.decryptSegments(fetchFn, media.segments, parts, {});
  for (let i = 0; i < 3; i++) {
    const same = decParts[i].byteLength === plainFiles[i].byteLength &&
      decParts[i].every((b, j) => b === plainFiles[i][j]);
    check(`分片 ${i} 按默认 IV(序号) 解密后与明文一致`, same);
  }
  check('解密后 TS 同步字节', decParts.every((p) => p[0] === 0x47));
} finally {
  server.close();
}

console.log(failed ? `\n❌ ${failed} 项失败` : '\n✅ 全部通过');
process.exit(failed ? 1 : 0);
