// test_enc_local.mjs — 本地 ffmpeg 生成的 AES-128 加密流解密验证
// 前置：/tmp/hls_enc 已由 ffmpeg -hls_key_info_file 生成并通过 http.server 提供
import * as core from '../core.js';

const fetchFn = async (url, { headers = {}, range = null } = {}) => {
  const h = { ...headers };
  if (range) h['Range'] = range;
  const r = await fetch(url, { headers: h, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  return { url: r.url, status: r.status, arrayBuffer: () => r.arrayBuffer() };
};

const dec = (buf) => new TextDecoder().decode(buf);
let failed = 0;
function check(name, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failed++;
}

const BASE = 'http://127.0.0.1:8731';
const r = await fetchFn(`${BASE}/enc.m3u8`);
const media = core.parsePlaylist(dec(await r.arrayBuffer()), r.url);
check('解析本地加密 playlist', !media.isMaster && media.segments.length === 3);
check('分片均带 AES-128 key', media.segments.every((s) => s.key && s.key.method === 'AES-128'));
check('解析到显式 IV', media.segments[0].key.iv === '0'.repeat(32));

// 密文验证
const seg = media.segments[0];
const raw = await core.fetchBinary(fetchFn, seg.url, {}, null);
check('密文首字节不是 0x47', raw[0] !== 0x47);

// 解密验证
const keys = await core.fetchKeys(fetchFn, media.segments, {});
const kb = keys.get(seg.key.uri);
check('密钥 16 字节', kb && kb.byteLength === 16);
const iv = seg.key.iv ? core.hexToBytes(seg.key.iv) : core.defaultIv(seg.seq);
const plain = await core.decryptSegment(raw, kb, iv);
check('解密后 TS 同步字节 0x47', plain[0] === 0x47);

// 全量解密
const parts = await core.downloadSegments(fetchFn, media.segments, {}, { concurrency: 4 });
const decParts = await core.decryptSegments(fetchFn, media.segments, parts, {});
check('全部分片解密后同步字节正确', decParts.every((p) => p[0] === 0x47));

// 与同参数无加密孪生流对比（磁盘上的 seg_000.ts 是密文，明文基准取孪生流）
const PLAIN_BASE = 'http://127.0.0.1:8732';
const oracle = await fetchFn(`${PLAIN_BASE}/seg_000.ts`);
const oracleBytes = new Uint8Array(await oracle.arrayBuffer());
const sameLen = oracleBytes.byteLength === plain.byteLength;
const sameBytes = sameLen && oracleBytes.every((b, i) => b === plain[i]);
check('解密结果与孪生明文流逐字节一致', sameBytes,
  sameLen ? '' : `长度 ${plain.byteLength} vs ${oracleBytes.byteLength}`);

// 拼接产物 = 孪生流三个明文分片拼接
const sizes = [];
for (let i = 0; i < 3; i++) {
  sizes.push((await fetchFn(`${PLAIN_BASE}/seg_00${i}.ts`)).arrayBuffer());
}
const partsTotal = (await Promise.all(sizes)).reduce((a, b) => a + b.byteLength, 0);
const joined = new Blob(decParts).size;
check('拼接总字节与孪生流一致', joined === partsTotal,
  `${joined} vs ${partsTotal}`);

console.log(failed ? `\n❌ ${failed} 项失败` : '\n✅ 全部通过');
process.exit(failed ? 1 : 0);
