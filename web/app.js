// app.js — M3U8 在线下载器 UI 逻辑
import * as core from './core.js';

const $ = (id) => document.getElementById(id);

const els = {
  url: $('url'),
  ua: $('ua'),
  referer: $('referer'),
  cookie: $('cookie'),
  extra: $('extra'),
  parseBtn: $('parseBtn'),
  dlBtn: $('dlBtn'),
  cancelBtn: $('cancelBtn'),
  variants: $('variants'),
  variantBox: $('variantBox'),
  summary: $('summary'),
  progressBox: $('progressBox'),
  bar: $('bar'),
  stats: $('stats'),
  log: $('log'),
  remuxCb: $('remuxCb'),
};

const log = (msg, cls = '') => {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = msg;
  els.log.appendChild(line);
  els.log.scrollTop = els.log.scrollHeight;
};

const fmtTime = (sec) => {
  sec = Math.floor(sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

const fmtBytes = (n) => (n / 1048576).toFixed(1) + ' MB';

function collectHeaders() {
  const h = {};
  if (els.ua.value.trim()) h['User-Agent'] = els.ua.value.trim();
  if (els.referer.value.trim()) h['Referer'] = els.referer.value.trim();
  if (els.cookie.value.trim()) h['Cookie'] = els.cookie.value.trim();
  const extra = els.extra.value.trim();
  if (extra) {
    for (const line of extra.split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) h[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return h;
}

const fetchFn = core.makeBrowserFetchFn('/api/fetch');

async function fetchText(url, headers) {
  const r = await fetchFn(url, { headers });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  const buf = await r.arrayBuffer();
  return { text: new TextDecoder().decode(buf), finalUrl: r.url };
}

function deriveName(url) {
  try {
    const path = decodeURIComponent(new URL(url).pathname);
    const base = path.split('/').pop() || '';
    const name = base.replace(/\.m3u8$/i, '').replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '');
    return name || 'video';
  } catch {
    return 'video';
  }
}

// ---------- 状态 ----------
let state = null; // { segments, map, isFmp4, headers, baseName, duration }
let abort = null;

// ---------- ① 解析 ----------
els.parseBtn.addEventListener('click', async () => {
  const url = els.url.value.trim();
  if (!url) return log('请先输入 M3U8 链接', 'err');
  els.log.textContent = '';
  els.parseBtn.disabled = true;
  try {
    log(`🔍 解析：${url}`);
    const headers = collectHeaders();
    const { text, finalUrl } = await fetchText(url, headers);
    const master = core.parsePlaylist(text, finalUrl);

    if (master.isMaster) {
      if (!master.variants.length) throw new Error('master playlist 中没有可用流');
      els.variants.innerHTML = '';
      for (const v of master.variants) {
        const bw = (parseInt(v.attrs.BANDWIDTH, 10) / 1000).toFixed(0) || '?';
        const label = document.createElement('label');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'variant';
        radio.value = String(v.idx);
        radio.checked = v.idx === core.pickBestVariant(master.variants).idx;
        label.append(radio, document.createTextNode(
          ` ${bw} kbps  ${v.attrs.RESOLUTION || '?'}  ${v.attrs.CODECS || ''}`));
        els.variants.appendChild(label);
      }
      els.variantBox.hidden = false;
      state = { master: true, variants: master.variants, headers, baseName: deriveName(url), duration: null };
      els.summary.textContent = `${master.variants.length} 个清晰度，请选择后下载`;
    } else {
      state = prepareMediaState(master, headers, deriveName(url));
      els.variantBox.hidden = true;
      els.summary.textContent = state.summary;
    }
    els.dlBtn.disabled = false;
    log(`✅ 解析完成：${state.summary}`, 'ok');
  } catch (e) {
    log(`❌ 解析失败：${e.message}`, 'err');
    els.dlBtn.disabled = true;
  } finally {
    els.parseBtn.disabled = false;
  }
});

function prepareMediaState(media, headers, baseName) {
  const totalDur = media.segments.reduce((a, s) => a + (s.duration || 0), 0);
  const encrypted = media.segments.some((s) => s.key && s.key.method === 'AES-128');
  const isFmp4 = !!media.map;
  const parts = [];
  if (media.map) parts.push('fMP4(EXT-X-MAP)');
  if (encrypted) parts.push('AES-128 加密');
  if (media.segments.some((s) => s.br)) parts.push('BYTERANGE');
  parts.push(isFmp4 ? '输出 .mp4' : 'TS 流');
  return {
    isMaster: false,
    segments: media.segments,
    map: media.map,
    isFmp4,
    encrypted,
    headers,
    baseName,
    duration: totalDur,
    summary: `${media.segments.length} 个分片 · ${fmtTime(totalDur)} · ${parts.join(' · ')}`,
  };
}

// ---------- ② 下载 ----------
els.dlBtn.addEventListener('click', async () => {
  if (!state) return;
  abort = new AbortController();
  els.dlBtn.disabled = true;
  els.parseBtn.disabled = true;
  els.cancelBtn.hidden = false;
  els.progressBox.hidden = false;
  els.bar.value = 0;

  try {
    let segments = state.segments;
    let map = state.map;

    if (state.isMaster) {
      const chosen = document.querySelector('input[name="variant"]:checked');
      const v = state.variants[Number(chosen ? chosen.value : 0)];
      if (!v) throw new Error('未选择清晰度');
      const bw = (parseInt(v.attrs.BANDWIDTH, 10) / 1000).toFixed(0);
      log(`🎚️ 清晰度：${bw} kbps ${v.attrs.RESOLUTION || ''}`);
      const { text, finalUrl } = await fetchText(v.url, state.headers);
      const media = core.parsePlaylist(text, finalUrl);
      if (media.isMaster) throw new Error('变体仍为 master playlist');
      const p = prepareMediaState(media, state.headers, state.baseName);
      segments = p.segments;
      map = p.map;
      state.isFmp4 = p.isFmp4;
      state.encrypted = p.encrypted;
      log(`✅ ${p.summary}`, 'ok');
    }

    const t0 = performance.now();
    let lastBytes = 0;
    let lastT = t0;

    if (!segments.length) throw new Error('playlist 中没有分片');

    log(`⏬ 开始下载 ${segments.length} 个分片（并发 8）...`);

    let parts = await core.downloadSegments(fetchFn, segments, state.headers, {
      concurrency: 8,
      signal: abort.signal,
      onProgress: ({ done, total, bytes }) => {
        const now = performance.now();
        const dt = (now - lastT) / 1000;
        let speed = 0;
        if (dt > 0.8) {
          speed = (bytes - lastBytes) / dt / 1048576;
          lastBytes = bytes;
          lastT = now;
        }
        els.bar.value = (done / total) * 100;
        els.stats.textContent =
          `${done}/${total} 分片 · ${fmtBytes(bytes)} · ${speed.toFixed(1)} MB/s`;
      },
    });

    // 解密
    if (state.encrypted) {
      log('🔑 解密 AES-128 ...');
      parts = await core.decryptSegments(fetchFn, segments, parts, state.headers);
    }

    // 组装
    let result;
    if (state.isFmp4) {
      log('📦 组装 fMP4 → .mp4');
      result = await core.assembleFmp4(fetchFn, map, parts, state.headers);
    } else if (els.remuxCb.checked) {
      log('🔄 加载 mux.js 并转封装 TS → MP4 ...');
      const muxjs = await loadMux();
      result = await core.remuxTsToMp4(parts, muxjs);
    } else {
      result = core.concatParts(parts, 'video/mp2t', 'ts');
    }

    const totalBytes = parts.reduce((a, p) => a + p.byteLength, 0);
    const secs = (performance.now() - t0) / 1000;
    const fname = `${state.baseName}.${result.ext}`;

    triggerDownload(result.blob, fname);
    log(`✅ 完成：${fname}（${fmtBytes(totalBytes)}，耗时 ${secs.toFixed(0)}s）`, 'ok');
    els.summary.textContent = '已开始下载文件';
  } catch (e) {
    if (e && e.name === 'AbortError') {
      log('⏹ 已取消', 'dim');
    } else {
      log(`❌ 下载失败：${e.message}`, 'err');
    }
  } finally {
    abort = null;
    els.dlBtn.disabled = false;
    els.parseBtn.disabled = false;
    els.cancelBtn.hidden = true;
  }
});

els.cancelBtn.addEventListener('click', () => abort && abort.abort());

function triggerDownload(blob, fname) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fname;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function loadMux() {
  return new Promise((resolve, reject) => {
    if (window.muxjs) return resolve(window.muxjs);
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/mux.js@7/dist/mux.min.js';
    s.onload = () => resolve(window.muxjs);
    s.onerror = () => reject(new Error('mux.js 加载失败（无法访问 CDN）'));
    document.head.appendChild(s);
  });
}
