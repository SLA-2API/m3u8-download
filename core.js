// core.js — M3U8 下载器纯逻辑（无 DOM 依赖，可在 Node 中测试）
// 浏览器中通过 Pages Functions 代理转发请求（/api/fetch），测试时注入直接 fetch。

// ==========================
// 工具
// ==========================

export function resolveUrl(base, ref) {
  try {
    return new URL(ref, base).href;
  } catch {
    return ref;
  }
}

export function parseAttrs(s) {
  const out = {};
  const re = /([A-Za-z0-9\-]+)=("[^"]*"|[^,]+)/g;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    out[m[1].toUpperCase()] = v;
  }
  return out;
}

export function parseByterange(s) {
  if (!s) return null;
  const m = s.trim().match(/^(\d+)(?:@(\d+))?$/);
  if (!m) return null;
  return { len: parseInt(m[1], 10), off: m[2] ? parseInt(m[2], 10) : null };
}

export function hexToBytes(hex) {
  if (hex.length % 2 !== 0) hex = '0' + hex;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** AES-128 默认 IV：媒体序号的大端 16 字节表示 */
export function defaultIv(seq) {
  const iv = new Uint8Array(16);
  let v = seq;
  for (let i = 15; i >= 8 && v > 0; i--) {
    iv[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  return iv;
}

// ==========================
// m3u8 解析
// ==========================

/**
 * 解析 playlist。
 * master: { isMaster:true, variants:[{idx,url,attrs,raw}], media:[{attrs,raw}] }
 * media:  { isMaster:false, segments:[{url,duration,br,key,seq}], map, mediaSequence }
 */
export function parsePlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const isMaster = text.includes('#EXT-X-STREAM-INF');

  if (isMaster) {
    const variants = [];
    const media = [];
    let pending = null;
    for (const raw of lines) {
      const s = raw.trim();
      if (!s) continue;
      if (s.startsWith('#EXT-X-STREAM-INF')) {
        pending = { attrs: parseAttrs(s.slice('#EXT-X-STREAM-INF:'.length)), raw: s };
      } else if (s.startsWith('#EXT-X-MEDIA')) {
        media.push({ attrs: parseAttrs(s.slice('#EXT-X-MEDIA:'.length)), raw: s });
      } else if (!s.startsWith('#') && pending) {
        variants.push({
          idx: variants.length,
          url: resolveUrl(baseUrl, s),
          attrs: pending.attrs,
          raw: pending.raw,
        });
        pending = null;
      }
    }
    return { isMaster: true, variants, media };
  }

  const segments = [];
  let map = null;
  let mediaSequence = 0;
  let currentKey = null;
  let pendingBr = null;
  let extinf = null;
  const resOffsets = new Map(); // BYTERANGE 无偏移时同一资源的累计位置

  for (const raw of lines) {
    const s = raw.trim();
    if (!s) continue;
    if (s.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(s.slice('#EXT-X-KEY:'.length));
      const method = a.METHOD || 'NONE';
      currentKey = method === 'NONE'
        ? null
        : {
            method,
            uri: a.URI ? resolveUrl(baseUrl, a.URI) : null,
            iv: a.IV ? a.IV.replace(/^0x/i, '') : null,
            keyformat: a.KEYFORMAT || 'identity',
          };
    } else if (s.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(s.slice('#EXT-X-MAP:'.length));
      const mbr = parseByterange(a.BYTERANGE);
      if (mbr && mbr.off === null) mbr.off = 0; // MAP 无偏移时从资源开头取
      map = { uri: resolveUrl(baseUrl, a.URI), br: mbr };
    } else if (s.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(s.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
    } else if (s.startsWith('#EXT-X-BYTERANGE:')) {
      pendingBr = parseByterange(s.slice('#EXT-X-BYTERANGE:'.length));
    } else if (s.startsWith('#EXTINF:')) {
      const m = s.match(/#EXTINF:\s*([0-9.]+)/);
      extinf = m ? parseFloat(m[1]) : 0;
    } else if (!s.startsWith('#')) {
      const su = resolveUrl(baseUrl, s);
      let br = null;
      if (pendingBr) {
        // 无显式偏移时按规范累计：同一资源上一次分片的结束位置
        if (pendingBr.off === null) pendingBr.off = resOffsets.get(su) || 0;
        resOffsets.set(su, pendingBr.off + pendingBr.len);
        br = pendingBr;
        pendingBr = null;
      }
      segments.push({
        url: su,
        duration: extinf || 0,
        br,
        key: currentKey ? { ...currentKey } : null,
        seq: mediaSequence + segments.length,
      });
      extinf = null;
    }
  }

  return { isMaster: false, segments, map, mediaSequence };
}

export function pickBestVariant(variants) {
  const bw = (v) => parseInt(v.attrs.BANDWIDTH, 10) || 0;
  return variants.reduce((a, b) => (bw(b) > bw(a) ? b : a));
}

// ==========================
// 网络（fetchFn 可注入）
// ==========================

/**
 * fetchFn(url, { headers, range }) → Promise<{ url, status, arrayBuffer() }>
 * 浏览器版走 Pages Functions 代理；Node 测试直接 fetch。
 */
export function makeBrowserFetchFn(proxyBase = '/api/fetch') {
  return async function (url, { headers = {}, range = null } = {}) {
    const body = { url, headers, range };
    const resp = await fetch(proxyBase, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      throw new Error(`代理请求失败 HTTP ${resp.status}`);
    }
    const finalUrl = resp.headers.get('x-final-url') || url;
    return { url: finalUrl, status: resp.status, arrayBuffer: () => resp.arrayBuffer() };
  };
}

export async function fetchBinary(fetchFn, url, headers, range, retries = 3, desc = '') {
  let last = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const r = await fetchFn(url, { headers, range });
      if (r.status === 200 || r.status === 206) {
        let buf = new Uint8Array(await r.arrayBuffer());
        if (range && r.status === 200) {
          // 服务器忽略 Range：整包返回，本地切片
          const m = range.match(/bytes=(\d+)-(\d+)/);
          const off = parseInt(m[1], 10);
          const len = parseInt(m[2], 10) - off + 1;
          buf = buf.slice(off, off + len);
        }
        if (range) {
          const m = range.match(/bytes=(\d+)-(\d+)/);
          const want = parseInt(m[2], 10) - parseInt(m[1], 10) + 1;
          if (buf.byteLength !== want) {
            throw new Error(`范围长度不符 ${buf.byteLength} != ${want}`);
          }
        }
        return buf;
      }
      throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      last = e;
      if (attempt < retries - 1) await sleep(500 * (attempt + 1));
    }
  }
  throw new Error(`${desc || url} 下载失败（${last?.message || last}）`);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==========================
// 并发分片下载
// ==========================

/**
 * 并发下载全部分片，返回与 segments 等长的 Uint8Array 数组（按序）。
 * onProgress({done,total,bytes,current})
 */
export async function downloadSegments(fetchFn, segments, headers, {
  concurrency = 8,
  onProgress = null,
  signal = null,
} = {}) {
  const results = new Array(segments.length);
  let done = 0;
  let bytes = 0;
  let next = 0;

  const worker = async () => {
    while (true) {
      if (signal && signal.aborted) throw new DOMException('aborted', 'AbortError');
      const i = next++;
      if (i >= segments.length) return;
      const seg = segments[i];
      let data;
      try {
        data = await fetchBinary(
          fetchFn, seg.url, headers,
          seg.br ? `bytes=${seg.br.off}-${seg.br.off + seg.br.len - 1}` : null,
          3, `分片 ${i}`,
        );
      } catch (e) {
        throw new Error(`分片 ${i} 下载失败：${e.message}`);
      }
      results[i] = data;
      bytes += data.length;
      done++;
      if (onProgress) onProgress({ done, total: segments.length, bytes, current: i });
    }
  };

  const n = Math.min(concurrency, segments.length) || 1;
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

// ==========================
// AES-128 解密（WebCrypto）
// ==========================

/** 获取全部唯一密钥。返回 Map<keyUri, Uint8Array(16)> */
export async function fetchKeys(fetchFn, segments, headers) {
  const cache = new Map();
  for (const seg of segments) {
    if (!seg.key || seg.key.method !== 'AES-128' || !seg.key.uri) continue;
    if (cache.has(seg.key.uri)) continue;
    const kb = await fetchBinary(fetchFn, seg.key.uri, headers, null, 3, '密钥');
    if (kb.length !== 16) throw new Error(`密钥长度异常：${kb.length} 字节（应为 16）`);
    cache.set(seg.key.uri, kb);
  }
  return cache;
}

export async function decryptSegment(data, keyBytes, ivBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  const out = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, key, data);
  return new Uint8Array(out);
}

/** 就地解密所有加密分片。返回新的 Uint8Array 数组。 */
export async function decryptSegments(fetchFn, segments, parts, headers) {
  const anyEncrypted = segments.some((s) => s.key && s.key.method === 'AES-128');
  if (!anyEncrypted) return parts;
  const keys = await fetchKeys(fetchFn, segments, headers);
  const out = new Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    const seg = segments[i];
    if (seg.key && seg.key.method === 'AES-128') {
      const kb = keys.get(seg.key.uri);
      if (!kb) throw new Error(`分片 ${i} 缺少密钥`);
      const iv = seg.key.iv ? hexToBytes(seg.key.iv) : defaultIv(seg.seq);
      if (iv.length !== 16) throw new Error(`分片 ${i} 的 IV 长度异常`);
      out[i] = await decryptSegment(parts[i], kb, iv);
    } else {
      out[i] = parts[i];
    }
  }
  return out;
}

// ==========================
// 组装
// ==========================

/** TS 流：分片逐字节拼接（MPEG-TS 天然可拼接） */
export function concatParts(parts, mime, ext) {
  const blob = new Blob(parts, { type: mime });
  return { blob, ext };
}

/** fMP4 流：EXT-X-MAP 初始化段 + 各分片按序拼接（合法分片 MP4） */
export async function assembleFmp4(fetchFn, map, parts, headers) {
  const chunks = [];
  if (map) {
    const init = await fetchBinary(
      fetchFn, map.uri, headers,
      map.br ? `bytes=${map.br.off}-${map.br.off + map.br.len - 1}` : null,
      3, 'init',
    );
    chunks.push(init);
  }
  for (const p of parts) chunks.push(p);
  return { blob: new Blob(chunks, { type: 'video/mp4' }), ext: 'mp4' };
}

/**
 * TS → MP4 重封装（可选增强，需在页面加载 mux.js 后调用）。
 * remuxer 形如 muxjs.mp4.Transmuxer 实例的包装：
 *   muxRemux(tsParts) → Promise<{blob, ext}>
 */
export async function remuxTsToMp4(tsParts, muxjs) {
  const chunks = [];
  const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
  const done = new Promise((resolve, reject) => {
    transmuxer.on('data', (segment) => {
      if (segment.initSegment) chunks.push(segment.initSegment);
      chunks.push(segment.data);
    });
    transmuxer.on('done', resolve);
    transmuxer.on('error', reject);
  });
  try {
    for (const p of tsParts) transmuxer.push(p);
    transmuxer.flush();
    await done;
  } finally {
    if (transmuxer.dispose) transmuxer.dispose();
  }
  return { blob: new Blob(chunks, { type: 'video/mp4' }), ext: 'mp4' };
}
