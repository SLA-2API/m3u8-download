// test_core.mjs — core.js 逻辑验证
// 运行：node web/tests/test_core.mjs
// 依赖：本地 /tmp/hls_plain（ffmpeg 生成，见 web/README.md）；部分远端测试不可达时自动跳过
import * as core from '../core.js';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const fetchFn = async (url, { headers = {}, range = null } = {}) => {
  const h = { ...headers };
  if (range) h['Range'] = range;
  const r = await fetch(url, { headers: h, redirect: 'follow', signal: AbortSignal.timeout(60000) });
  return { url: r.url, status: r.status, arrayBuffer: () => r.arrayBuffer() };
};

const dec = (buf) => new TextDecoder().decode(buf);
let failed = 0;
function check(name, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failed++;
}

// 网络段：公共 CDN 不稳定时跳过（逻辑断言失败仍会报错）
async function netSection(name, fn) {
  try {
    await fn();
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/timeout|abort|fetch|connect|network|ECONN|UND_ERR|SSL/i.test(msg)) {
      console.log(`⚠️ 跳过 ${name}（网络不可达：${msg.slice(0, 90)}）`);
    } else {
      throw e;
    }
  }
}

// ---------- 单元 ----------
check('byterange 解析', core.parseByterange('100@50').len === 100 && core.parseByterange('100@50').off === 50);
check('byterange 无偏移', core.parseByterange('100').off === null);
check('hexToBytes', core.hexToBytes('0a0b0c')[2] === 0x0c);
check('默认 IV 大端', core.defaultIv(1)[15] === 1 && core.defaultIv(0x0102)[14] === 1 && core.defaultIv(0x0102)[15] === 2);
check('resolveUrl 相对路径', core.resolveUrl('https://a.com/x/master.m3u8', 'v1/index.m3u8') === 'https://a.com/x/v1/index.m3u8');

// ---------- ① x36xhzz master 解析 ----------
await netSection('x36xhzz 解析', async () => {
  const r1 = await fetchFn('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8');
  const master = core.parsePlaylist(dec(await r1.arrayBuffer()), r1.url);
  check('x36xhzz master：5 个变体', master.isMaster && master.variants.length === 5);

  const v1 = master.variants[1]; // 246 kbps 档，与 Python 版测试一致
  check('变体1 码率', parseInt(v1.attrs.BANDWIDTH, 10) === 246440);
  const r2 = await fetchFn(v1.url);
  const media = core.parsePlaylist(dec(await r2.arrayBuffer()), r2.url);
  check('v1 媒体流：64 分片（与 Python 版一致）', !media.isMaster && media.segments.length === 64);
  check('v1 无加密无 MAP', !media.map && media.segments.every((s) => !s.key));
});

// ---------- ①b TS 并发下载 + 拼接（本地确定性流）----------
const PLAIN_DIR = '/tmp/hls_plain';
if (readFileSync(join(PLAIN_DIR, 'plain.m3u8'), 'utf8')) {
  const server = createServer((req, res) => {
    try {
      const data = readFileSync(join(PLAIN_DIR, decodeURIComponent(req.url.split('?')[0])));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const localFn = async (url, { headers = {}, range = null } = {}) => {
    const h = { ...headers };
    if (range) h['Range'] = range;
    const r = await fetch(url, { headers: h });
    return { url: r.url, status: r.status, arrayBuffer: () => r.arrayBuffer() };
  };

  const r = await localFn(`${base}/plain.m3u8`);
  const tsMedia = core.parsePlaylist(dec(await r.arrayBuffer()), r.url);
  check('本地 TS 流：20 分片', !tsMedia.isMaster && tsMedia.segments.length === 20);
  const parts = await core.downloadSegments(localFn, tsMedia.segments, {}, { concurrency: 8 });
  check('全部 20 片下载完成', parts.length === 20 && parts.every(Boolean));
  check('所有分片 TS 同步字节 0x47', parts.every((p) => p[0] === 0x47));
  const totalBytes = parts.reduce((a, p) => a + p.byteLength, 0);
  console.log(`   （合计 ${(totalBytes / 1048576).toFixed(1)} MB）`);
  const joined = new Blob(parts).size;
  const expect = tsMedia.segments
    .map((s) => readFileSync(join(PLAIN_DIR, s.url.split('/').pop())).byteLength)
    .reduce((a, b) => a + b, 0);
  check('拼接字节与源一致', joined === expect, `${joined} vs ${expect}`);

  // 为 mux.js 测试保存前 3 片
  mkdirSync('/tmp/mux_in', { recursive: true });
  parts.slice(0, 3).forEach((p, i) => writeFileSync(`/tmp/mux_in/seg${i}.ts`, p));

  // BYTERANGE 累计偏移（无显式 @offset）解析与下载
  const rb = await localFn(`${base}/byterange.m3u8`);
  const brMedia = core.parsePlaylist(dec(await rb.arrayBuffer()), rb.url);
  check('BYTERANGE：4 分片且偏移已解析',
    brMedia.segments.length === 4 &&
    brMedia.segments.every((s) => s.br && Number.isInteger(s.br.off)));
  const brParts = await core.downloadSegments(localFn, brMedia.segments, {}, { concurrency: 4 });
  const brJoined = new Blob(brParts).size;
  const mainBytes = readFileSync(join(PLAIN_DIR, 'main.ts')).byteLength;
  check('BYTERANGE 拼接字节与资源一致', brJoined === mainBytes, `${brJoined} vs ${mainBytes}`);
  const seg0 = readFileSync(join(PLAIN_DIR, 'seg_000.ts'));
  check('BYTERANGE 首片字节一致', brParts[0].every((b, i) => b === seg0[i]));

  server.close();
} else {
  console.log('⚠️ 跳过本地 TS 下载测试（缺少 /tmp/hls_plain，见 web/README.md）');
}

// ---------- ② oceans_aes 加密流（公共主机，不可达时跳过）----------
await netSection('oceans_aes 加密流', async () => {
  const r3 = await fetchFn('https://playertest.longtailvideo.com/adaptive/oceans_aes/oceans_aes.m3u8');
  const m3 = core.parsePlaylist(dec(await r3.arrayBuffer()), r3.url);
  const v0 = m3.variants[0];
  const r4 = await fetchFn(v0.url);
  const encMedia = core.parsePlaylist(dec(await r4.arrayBuffer()), r4.url);
  check('加密流：所有分片带 AES-128 key', encMedia.segments.every((s) => s.key && s.key.method === 'AES-128'));

  const seg0 = encMedia.segments[0];
  const raw = await core.fetchBinary(fetchFn, seg0.url, {}, null);
  check('密文首字节不是 0x47', raw[0] !== 0x47);

  const keys = await core.fetchKeys(fetchFn, encMedia.segments, {});
  const kb = keys.get(seg0.key.uri);
  check('密钥 16 字节', kb && kb.byteLength === 16);
  const iv = seg0.key.iv ? core.hexToBytes(seg0.key.iv) : core.defaultIv(seg0.seq);
  const plain = await core.decryptSegment(raw, kb, iv);
  check('解密后 TS 同步字节 0x47', plain[0] === 0x47);

  const encParts = await core.downloadSegments(fetchFn, encMedia.segments, {}, { concurrency: 8 });
  const decParts = await core.decryptSegments(fetchFn, encMedia.segments, encParts, {});
  check('加密流全量解密后均可拼接（同步字节）', decParts.every((p) => p[0] === 0x47));
});

// ---------- ③ bipbop v7 BYTERANGE + fMP4 ----------
await netSection('bipbop v7', async () => {
  const r5 = await fetchFn('https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/v7/prog_index.m3u8');
  const fmp4 = core.parsePlaylist(dec(await r5.arrayBuffer()), r5.url);
  check('v7：100 分片 + EXT-X-MAP', !fmp4.isMaster && fmp4.segments.length === 100 && !!fmp4.map);
  check('v7 分片均带 BYTERANGE', fmp4.segments.every((s) => s.br && s.br.off !== null));

  const init = await core.fetchBinary(
    fetchFn, fmp4.map.uri, {},
    fmp4.map.br ? `bytes=${fmp4.map.br.off}-${fmp4.map.br.off + fmp4.map.br.len - 1}` : null,
  );
  check('init 以 ftyp 开头', dec(init.subarray(4, 8)) === 'ftyp');

  const s0 = fmp4.segments[0];
  const frag0 = await core.fetchBinary(
    fetchFn, s0.url, {}, `bytes=${s0.br.off}-${s0.br.off + s0.br.len - 1}`);
  check('分片 0 含 moof', dec(frag0.subarray(4, 8)) === 'moof');

  const last = fmp4.segments[fmp4.segments.length - 1];
  const fragLast = await core.fetchBinary(
    fetchFn, last.url, {}, `bytes=${last.br.off}-${last.br.off + last.br.len - 1}`);
  check('尾片 > 100KB', fragLast.byteLength > 100000);

  const assembled = await core.assembleFmp4(fetchFn, fmp4.map, [frag0, fragLast], {});
  check('组装产物类型 video/mp4', assembled.blob.type === 'video/mp4' && assembled.ext === 'mp4');
});

console.log(failed ? `\n❌ ${failed} 项失败` : '\n✅ 全部通过');
process.exit(failed ? 1 : 0);
