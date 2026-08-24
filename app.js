// app.js — M3U8 下载器界面逻辑
import * as core from './core.js';

const $ = (id) => document.getElementById(id);

const els = {
  url: $('url'), ua: $('ua'), referer: $('referer'), cookie: $('cookie'), extra: $('extra'),
  proxy: $('proxy'), workers: $('workers'), fname: $('fname'),
  parseBtn: $('parseBtn'), dlBtn: $('dlBtn'), cancelBtn: $('cancelBtn'),
  step1: $('step1'), step2: $('step2'), step3: $('step3'),
  vcount: $('vcount'), variants: $('variants'),
  infoChips: $('infoChips'), readyBox: $('readyBox'),
  progressBox: $('progressBox'), barFill: $('barFill'), stats: $('stats'),
  phase: $('phase'), spark: $('spark'),
  doneBox: $('doneBox'), doneName: $('doneName'), doneMeta: $('doneMeta'),
  saveBtn: $('saveBtn'), againBtn: $('againBtn'),
  logBox: $('logBox'), log: $('log'), toast: $('toast'),
  remuxCb: $('remuxCb'),
};

// ---------- 小工具 ----------
const fmtTime = (sec) => {
  sec = Math.floor(sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
           : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};
const fmtBytes = (n) => n >= 1073741824
  ? (n / 1073741824).toFixed(2) + ' GB'
  : (n / 1048576).toFixed(1) + ' MB';

function log(msg, cls = '') {
  els.logBox.hidden = false;
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = msg;
  els.log.appendChild(line);
  els.log.scrollTop = els.log.scrollHeight;
}

let toastTimer = null;
function toast(msg, kind = '') {
  els.toast.textContent = msg;
  els.toast.className = 'toast' + (kind ? ' ' + kind : '');
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, 6000);
}
els.toast.addEventListener('click', () => { els.toast.hidden = true; });

function chip(text, cls = '') {
  const c = document.createElement('span');
  c.className = 'chip' + (cls ? ' ' + cls : '');
  c.textContent = text;
  return c;
}

// ---------- 请求头 ----------
function collectHeaders() {
  const h = {};
  if (els.ua.value.trim()) h['User-Agent'] = els.ua.value.trim();
  if (els.referer.value.trim()) h['Referer'] = els.referer.value.trim();
  if (els.cookie.value.trim()) h['Cookie'] = els.cookie.value.trim();
  for (const line of els.extra.value.trim().split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) h[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return h;
}

// ---------- 代理 / 并发数 ----------
// 代理默认用同源 /api/fetch（Cloudflare Pages 的 functions/ 与 EdgeOne 的 edge-functions/ 自动生效）；
// 其他平台可填写任意 Serverless 平台的代理地址。两者都保存在本地。
const PROXY_KEY = 'm3u8dl.proxy';
const WORKERS_KEY = 'm3u8dl.workers';
try {
  els.proxy.value = localStorage.getItem(PROXY_KEY) || '';
  els.workers.value = localStorage.getItem(WORKERS_KEY) || '8';
} catch { /* 隐私模式 */ }

els.proxy.addEventListener('change', () => {
  try {
    const v = els.proxy.value.trim();
    if (v) localStorage.setItem(PROXY_KEY, v);
    else localStorage.removeItem(PROXY_KEY);
  } catch { /* 忽略 */ }
});
els.workers.addEventListener('change', () => {
  try {
    localStorage.setItem(WORKERS_KEY, String(getWorkers()));
  } catch { /* 忽略 */ }
});

/** 读取并钳制并发数（1–16，默认 8） */
function getWorkers() {
  const n = parseInt(els.workers.value, 10);
  if (!Number.isFinite(n) || n < 1) return 8;
  return Math.min(16, n);
}

/** 计算最终文件名：自定义优先，否则用链接派生；扩展名跟随实际格式自动补齐 */
function resolveFileName(defaultBase, ext) {
  const raw = els.fname.value.trim();
  if (!raw) return `${defaultBase}.${ext}`;
  // 去掉路径分隔与系统不友好字符
  const clean = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^_+|_+$/g, '') || defaultBase;
  return /\.(ts|mp4|m4s|mkv|mov)$/i.test(clean) ? clean : `${clean}.${ext}`;
}

const getFetchFn = () => core.makeBrowserFetchFn(els.proxy.value.trim() || '/api/fetch');

/** 代理失败时的友好提示 */
function proxyHint(e) {
  return `（代理不可用：${e.message}。Cloudflare Pages 部署自带 /api/fetch；其他平台请在高级选项中填写代理地址）`;
}

async function fetchText(url, headers) {
  const fetchFn = getFetchFn();
  const r = await fetchFn(url, { headers });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  return { text: new TextDecoder().decode(await r.arrayBuffer()), finalUrl: r.url };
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
let state = null; // { segments, map, isFmp4, encrypted, headers, baseName, duration }
let abort = null;
let speedSamples = [];

function resetView() {
  els.step2.hidden = true;
  els.step3.hidden = true;
  els.infoChips.innerHTML = '';
  els.variants.innerHTML = '';
  els.readyBox.hidden = false;
  els.progressBox.hidden = true;
  els.doneBox.hidden = true;
  els.logBox.hidden = true;
  els.log.innerHTML = '';
  els.barFill.classList.remove('indeterminate');
  els.barFill.style.width = '0%';
  els.spark.hidden = true;
  els.phase.className = 'chip';
  els.phase.textContent = '';
  state = null;
}

// ---------- 第一步：解析 ----------
els.parseBtn.addEventListener('click', doParse);
els.url.addEventListener('keydown', (e) => { if (e.key === 'Enter') doParse(); });

async function doParse() {
  const url = els.url.value.trim();
  if (!url) { toast('请先粘贴 M3U8 链接', 'err'); els.url.focus(); return; }
  resetView();
  setParsing(true);
  log(`🔍 解析：${url}`);
  try {
    const headers = collectHeaders();
    const { text, finalUrl } = await fetchText(url, headers);
    const master = core.parsePlaylist(text, finalUrl);

    if (master.isMaster) {
      if (!master.variants.length) throw new Error('播放列表中没有可用流');
      state = {
        isMaster: true,
        variants: master.variants,
        headers,
        baseName: deriveName(url),
        bestIdx: core.pickBestVariant(master.variants).idx,
      };
      renderVariants(master.variants);
      els.step2.hidden = false;
    } else {
      state = buildState(master, headers, deriveName(url));
    }
    els.step3.hidden = false;
    els.step3.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    log(`✅ 解析完成：${master.isMaster ? `${master.variants.length} 个清晰度` : '单路视频流'}`, 'ok');
  } catch (e) {
    const hint = /proxy|fetch|代理|网络|Failed to fetch/i.test(String(e && e.message))
      ? proxyHint(e) : '';
    toast(`解析失败：${e.message}${hint}`, 'err');
    log(`❌ ${e.message}`, 'err');
    els.step3.hidden = true;
  } finally {
    setParsing(false);
  }
}

function setParsing(on) {
  els.parseBtn.disabled = on;
  els.parseBtn.textContent = on ? '解析中…' : '解析链接';
}

function renderVariants(variants) {
  els.variants.innerHTML = '';
  els.vcount.hidden = false;
  els.vcount.textContent = `${variants.length} 个可选`;
  const best = core.pickBestVariant(variants).idx;
  for (const v of variants) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'variant';
    radio.value = String(v.idx);
    radio.checked = v.idx === best;

    const main = document.createElement('span');
    main.className = 'variant-main';
    const res = document.createElement('span');
    res.className = 'variant-res';
    res.textContent = v.attrs.RESOLUTION || `清晰度 ${v.idx + 1}`;
    const sub = document.createElement('span');
    sub.className = 'variant-sub';
    const bw = (parseInt(v.attrs.BANDWIDTH, 10) / 1000).toFixed(0);
    sub.textContent = `${isNaN(bw) ? '?' : bw} kbps ${v.attrs.CODECS ? ' · ' + v.attrs.CODECS.split(',')[0] : ''}`;
    main.append(res, sub);

    const tick = document.createElement('span');
    tick.className = 'variant-tick';
    tick.textContent = '✓';

    label.append(radio, main, tick);
    label.addEventListener('click', () => selectVariant(label));
    if (radio.checked) label.classList.add('selected');
    els.variants.appendChild(label);
  }
}

function selectVariant(label) {
  for (const l of els.variants.querySelectorAll('label')) l.classList.toggle('selected', l === label);
}

// ---------- 第三步：下载 ----------
els.dlBtn.addEventListener('click', doDownload);
els.cancelBtn.addEventListener('click', () => abort && abort.abort());
els.againBtn.addEventListener('click', () => {
  els.url.value = '';
  resetView();
  els.step1.scrollIntoView({ behavior: 'smooth' });
  els.url.focus();
});
els.saveBtn.addEventListener('click', () => state && triggerDownload(state.blob, state.fname));

async function doDownload() {
  if (!state) return;
  abort = new AbortController();
  speedSamples = [];
  els.readyBox.hidden = true;
  els.doneBox.hidden = true;
  els.progressBox.hidden = false;
  els.dlBtn.disabled = true;
  els.parseBtn.disabled = true;
  els.cancelBtn.hidden = false;
  els.barFill.classList.remove('indeterminate');
  els.barFill.style.width = '0%';

  const t0 = performance.now();
  let lastBytes = 0;
  let lastT = t0;

  try {
    let segments = state.segments;
    let map = state.map;

    // master 流：取所选清晰度
    if (state.isMaster) {
      const chosen = document.querySelector('input[name="variant"]:checked');
      const v = state.variants[Number(chosen ? chosen.value : state.bestIdx)];
      const bw = (parseInt(v.attrs.BANDWIDTH, 10) / 1000).toFixed(0);
      log(`🎚️ 清晰度：${bw} kbps ${v.attrs.RESOLUTION || ''}`);
      setPhase(`获取 ${v.attrs.RESOLUTION || '所选'} 视频信息…`);
      const { text, finalUrl } = await fetchText(v.url, state.headers);
      const media = core.parsePlaylist(text, finalUrl);
      if (media.isMaster) throw new Error('该清晰度仍是多路列表，请换一个试试');
      const p = buildState(media, state.headers, state.baseName);
      segments = p.segments;
      map = p.map;
      state.isFmp4 = p.isFmp4;
      state.encrypted = p.encrypted;
      log(`✅ ${p.summary}`, 'ok');
    }

    if (!segments.length) throw new Error('播放列表中没有分片');

    const workers = getWorkers();
    setPhase(`下载分片中 0/${segments.length}`);
    log(`⏬ 开始下载 ${segments.length} 个分片（并发 ${workers}）...`);
    const fetchFn = getFetchFn();

    let parts = await core.downloadSegments(fetchFn, segments, state.headers, {
      concurrency: workers,
      signal: abort.signal,
      onProgress: ({ done, total, bytes }) => {
        const now = performance.now();
        const dt = (now - lastT) / 1000;
        let speed = 0;
        if (dt > 0.7) {
          speed = (bytes - lastBytes) / dt / 1048576;
          lastBytes = bytes;
          lastT = now;
          speedSamples.push(speed);
          if (speedSamples.length > 60) speedSamples.shift();
          drawSpark();
        }
        const pct = Math.round((done / total) * 100);
        els.barFill.style.width = pct + '%';
        els.stats.textContent =
          `${fmtBytes(bytes)} · ${speed.toFixed(1)} MB/s · ${done}/${total} 分片`;
        setPhase(`下载分片中 ${done}/${total}`);
      },
    });

    // 解密
    if (state.encrypted) {
      setIndeterminate('解密视频流中…');
      log('🔑 解密 AES-128 ...');
      parts = await core.decryptSegments(fetchFn, segments, parts, state.headers);
    }

    // 组装：fMP4 直接出 .mp4；TS 默认自动转封装 MP4（本机完成），失败或勾选"不转换"则存 .ts
    const totalBytes = parts.reduce((a, p) => a + p.byteLength, 0);
    let result;
    if (state.isFmp4) {
      setIndeterminate('组装视频文件中…');
      result = await core.assembleFmp4(fetchFn, map, parts, state.headers);
    } else if (els.remuxCb.checked) {
      setIndeterminate('合并分片中…');
      result = core.concatParts(parts, 'video/mp2t', 'ts');
    } else {
      setIndeterminate('自动转换 MP4 格式中…');
      log(`🔄 自动转封装 TS → MP4（共 ${fmtBytes(totalBytes)}，需要一点时间）...`);
      try {
        const muxjs = await loadMux();
        result = await core.remuxTsToMp4(parts, muxjs);
      } catch (e) {
        toast(`MP4 转换失败（${e.message}），已改为保存 .ts`, 'err');
        log(`❌ MP4 转换失败，回退 .ts：${e.message}`, 'err');
        setIndeterminate('回退：保存原始 .ts…');
        result = core.concatParts(parts, 'video/mp2t', 'ts');
      }
    }

    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    const fname = resolveFileName(state.baseName, result.ext);

    state.blob = result.blob;
    state.fname = fname;

    els.progressBox.hidden = true;
    els.doneBox.hidden = false;
    els.doneName.textContent = fname;
    els.doneMeta.textContent = `${fmtBytes(totalBytes)} · 用时 ${secs} 秒`;
    log(`✅ 完成：${fname}（${fmtBytes(totalBytes)}，用时 ${secs}s）`, 'ok');
    toast(`下载完成：${fname}`, 'ok');
    els.step3.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    els.progressBox.hidden = true;
    els.readyBox.hidden = false;
    if (e && e.name === 'AbortError') {
      log('⏹ 已取消', 'dim');
    } else {
      const hint = /proxy|fetch|代理|网络|Failed to fetch/i.test(String(e && e.message))
        ? proxyHint(e) : '';
      toast(`下载失败：${e.message}${hint}`, 'err');
      log(`❌ 下载失败：${e.message}`, 'err');
    }
  } finally {
    abort = null;
    els.dlBtn.disabled = false;
    els.parseBtn.disabled = false;
    els.cancelBtn.hidden = true;
  }
}

function setPhase(text) {
  els.phase.className = 'chip';
  els.phase.textContent = text;
}
function setIndeterminate(text) {
  els.barFill.classList.add('indeterminate');
  els.stats.textContent = '';
  setPhase(text);
}

function drawSpark() {
  const canvas = els.spark;
  if (speedSamples.length < 2) return;
  canvas.hidden = false;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  canvas.width = w * dpr;
  canvas.height = 44 * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, 44);
  const max = Math.max(...speedSamples, 0.1);
  const pad = 3;
  ctx.beginPath();
  speedSamples.forEach((v, i) => {
    const x = pad + (i / (speedSamples.length - 1)) * (w - pad * 2);
    const y = 40 - (v / max) * 34;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#6366f1';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();
  // 填充渐变
  ctx.lineTo(w - pad, 44);
  ctx.lineTo(pad, 44);
  ctx.closePath();
  const g = ctx.createLinearGradient(0, 0, 0, 44);
  g.addColorStop(0, 'rgba(99,102,241,0.25)');
  g.addColorStop(1, 'rgba(99,102,241,0)');
  ctx.fillStyle = g;
  ctx.fill();
}

// ---------- 状态构建 ----------
function buildState(media, headers, baseName) {
  const totalDur = media.segments.reduce((a, s) => a + (s.duration || 0), 0);
  const encrypted = media.segments.some((s) => s.key && s.key.method === 'AES-128');
  const isFmp4 = !!media.map;
  const summary = `${media.segments.length} 个分片 · ${fmtTime(totalDur)}`;
  const chips = [];
  chips.push(chip(`⏱ ${totalDur ? fmtTime(totalDur) : '时长未知'}`));
  chips.push(chip(`${media.segments.length} 分片`));
  chips.push(chip(isFmp4 ? 'fMP4' : 'TS 流'));
  if (encrypted) chips.push(chip('🔒 加密流', 'ok'));
  if (media.segments.some((s) => s.br)) chips.push(chip('BYTERANGE'));
  els.infoChips.replaceChildren(...chips);
  return { isMaster: false, segments: media.segments, map: media.map, isFmp4, encrypted,
           headers, baseName, duration: totalDur, summary };
}

// ---------- 保存 ----------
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

// mux.js 多 CDN 容错加载（jsdelivr → jsdelivr fastly 线 → unpkg → 国内 npmmirror）
const MUX_CDNS = [
  'https://cdn.jsdelivr.net/npm/mux.js@7/dist/mux.min.js',
  'https://fastly.jsdelivr.net/npm/mux.js@7/dist/mux.min.js',
  'https://unpkg.com/mux.js@7.0.3/dist/mux.min.js',
  'https://registry.npmmirror.com/mux.js/7.0.3/files/dist/mux.min.js',
];

function loadMux() {
  return new Promise((resolve, reject) => {
    if (window.muxjs) return resolve(window.muxjs);
    const tryLoad = (i) => {
      if (i >= MUX_CDNS.length) {
        return reject(new Error('mux.js 加载失败（尝试了多个 CDN）'));
      }
      const s = document.createElement('script');
      s.src = MUX_CDNS[i];
      s.onload = () => {
        if (window.muxjs) resolve(window.muxjs);
        else tryLoad(i + 1);
      };
      s.onerror = () => tryLoad(i + 1);
      document.head.appendChild(s);
    };
    tryLoad(0);
  });
}
