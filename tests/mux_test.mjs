import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
// 读取 /tmp/mux_in/seg*.ts（由 test_core.mjs 生成），transmux 后检查输出为合法 MP4 结构

const muxjs = require('/tmp/mux-test/node_modules/mux.js');

const parts = [0, 1, 2].map((i) => new Uint8Array(readFileSync(`/tmp/mux_in/seg${i}.ts`)));
console.log('输入分片大小:', parts.map((p) => p.byteLength).join(', '));

const chunks = [];
const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
const done = new Promise((resolve, reject) => {
  transmuxer.on('data', (seg) => {
    if (seg.initSegment) chunks.push(new Uint8Array(seg.initSegment));
    chunks.push(new Uint8Array(seg.data));
  });
  transmuxer.on('done', resolve);
  transmuxer.on('error', reject);
});
for (const p of parts) transmuxer.push(p);
transmuxer.flush();
await done;
if (transmuxer.dispose) transmuxer.dispose();

const out = Buffer.concat(chunks);
console.log('输出大小:', out.length);
console.log('ftyp @0-4:', out.subarray(4, 8).toString());
console.log('moov 存在:', out.includes(Buffer.from('moov')));
console.log('moof 存在:', out.includes(Buffer.from('moof')));
console.log('mdat 存在:', out.includes(Buffer.from('mdat')));
console.log('H.264(avc1) 轨:', out.includes(Buffer.from('avc1')));
console.log('AAC(mp4a) 轨:', out.includes(Buffer.from('mp4a')));
const ok = out.subarray(4, 8).toString() === 'ftyp'
  && out.includes(Buffer.from('moov'))
  && out.includes(Buffer.from('mdat'))
  && out.includes(Buffer.from('avc1'))   // 视频轨真实存在
  && out.includes(Buffer.from('mp4a'));  // 音频轨真实存在
console.log(ok ? '✅ mux.js 重封装有效（含 H.264+AAC 轨）' : '❌ 输出异常');
process.exit(ok ? 0 : 1);
