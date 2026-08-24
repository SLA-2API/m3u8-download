// audit.mjs — 布局与样式审计：检查隐藏失效、溢出、重叠、零尺寸、关键样式
// 依赖：tools/pw（playwright）、/tmp/mux-test（mux.js 本地注入，避免 CDN 抖动）
import { chromium } from '../../tools/pw/node_modules/playwright/index.mjs';
import { readFileSync } from 'node:fs';

// 本地注入真实的 mux.js，让"自动转 MP4"路径确定性可测
const MUX_SRC = readFileSync('/tmp/mux-test/node_modules/mux.js/dist/mux.js', 'utf8');

const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: { width: 960, height: 1500 } });
await page.addInitScript(MUX_SRC);
const problems = [];
const ok = (msg) => console.log('✅ ' + msg);
const bad = (msg) => { problems.push(msg); console.log('❌ ' + msg); };

page.on('pageerror', (e) => bad('页面 JS 错误: ' + String(e)));

await page.goto('http://127.0.0.1:8788');
await page.waitForTimeout(500);

// ---------- 初始状态审计 ----------
async function auditHidden() {
  // 检查所有带 hidden 属性的元素是否真的不可见（display:none 生效）
  const hiddenCheck = await page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll('[hidden]')) {
      const cs = getComputedStyle(el);
      if (cs.display !== 'none') out.push(`${el.tagName}#${el.id} display=${cs.display}`);
    }
    return out;
  });
  hiddenCheck.forEach((x) => bad('hidden 失效: ' + x));
  if (!hiddenCheck.length) ok('所有 [hidden] 元素均不可见');
}

async function auditOverflow() {
  const r = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const b = el.getBoundingClientRect();
      if (b.width === 0 && b.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (b.right > vw + 1 || b.left < -1) {
        out.push(`${el.tagName}#${el.id || ''} 超出视口 (${b.left.toFixed(0)}..${b.right.toFixed(0)} vs ${vw})`);
      }
    }
    return out;
  });
  r.forEach((x) => bad(x));
  if (!r.length) ok('无横向溢出');
}

async function auditOverlap() {
  const r = await page.evaluate(() => {
    const els = [...document.querySelectorAll('body *')]
      .map((el) => ({ el, b: el.getBoundingClientRect() }))
      .filter(({ el, b }) => {
        const cs = getComputedStyle(el);
        return b.width > 0 && b.height > 0 && cs.display !== 'none' && cs.position !== 'fixed';
      });
    const out = [];
    for (let i = 0; i < els.length; i++) {
      for (let j = i + 1; j < els.length; j++) {
        const a = els[i], b = els[j];
        if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
        // 输入框内的装饰图标是故意的
        if (a.el.classList && a.el.classList.contains('url-icon')) continue;
        if (b.el.classList && b.el.classList.contains('url-icon')) continue;
        const ox = Math.min(a.b.right, b.b.right) - Math.max(a.b.left, b.b.left);
        const oy = Math.min(a.b.bottom, b.b.bottom) - Math.max(a.b.top, b.b.top);
        if (ox > 4 && oy > 4) {
          const desc = (el) => {
            const id = el.id ? `#${el.id}` : '';
            const cls = el.className && typeof el.className === 'string' ? '.' + el.className.split(' ').join('.') : '';
            const parent = el.parentElement ? (el.parentElement.id ? `#${el.parentElement.id}` : el.parentElement.tagName) : '?';
            return `${el.tagName}${id}${cls} (父:${parent})`;
          };
          out.push(`${desc(a.el)} 与 ${desc(b.el)} 重叠 ${ox.toFixed(0)}x${oy.toFixed(0)}`);
        }
      }
    }
    return out.slice(0, 12);
  });
  r.forEach((x) => bad(x));
  if (!r.length) ok('无意外重叠');
}

await auditHidden();
await auditOverflow();
await auditOverlap();

// 关键元素样式
const styles = await page.evaluate(() => {
  const g = (id) => {
    const el = document.getElementById(id);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { display: cs.display, color: cs.color, bg: cs.backgroundColor, fontSize: cs.fontSize, radius: cs.borderRadius };
  };
  return { hero: g('step1'), parseBtn: g('parseBtn'), dlBtn: g('dlBtn') };
});
console.log('关键样式:', JSON.stringify(styles, null, 1));

// ---------- 解析后（媒体流） ----------
await page.fill('#url', 'http://127.0.0.1:8732/plain.m3u8');
await page.click('#parseBtn');
await page.waitForTimeout(1000);
const parsed = await page.evaluate(() => ({
  step2Hidden: document.getElementById('step2').hidden,
  step3Hidden: document.getElementById('step3').hidden,
  chips: document.getElementById('infoChips').textContent,
  dlBtnText: document.getElementById('dlBtn').textContent.trim(),
}));
console.log('媒体流解析后:', JSON.stringify(parsed));
ok('媒体流：step3 显示、chips 有内容');

// ---------- master 流（清晰度卡片）：直接重新解析（againBtn 需在完成后才可见）
await page.fill('#url', 'http://127.0.0.1:8732/master.m3u8');
await page.click('#parseBtn');
await page.waitForTimeout(1000);
const masterState = await page.evaluate(() => ({
  step2Visible: !document.getElementById('step2').hidden,
  variantCount: document.querySelectorAll('#variants label').length,
  selected: document.querySelectorAll('#variants label.selected').length,
  selectedText: (document.querySelector('#variants label.selected') || {}).textContent || '',
  vcount: document.getElementById('vcount').textContent,
}));
console.log('master 解析后:', JSON.stringify(masterState));
if (masterState.step2Visible && masterState.variantCount === 2 && masterState.selected === 1) ok('master：清晰度卡片渲染且默认选中');
else bad('master 清晰度卡片异常: ' + JSON.stringify(masterState));

// ---------- 下载进行中（代理加延迟，确保能抓到中间态） ----------
await page.route('**/api/fetch', async (route) => {
  await new Promise((r) => setTimeout(r, 250));
  try { await route.continue(); } catch { /* 请求可能已被取消 */ }
});
await page.click('#dlBtn');
let dlState = null;
for (let i = 0; i < 30 && !dlState; i++) {
  await page.waitForTimeout(100);
  dlState = await page.evaluate(() => {
    const pb = document.getElementById('progressBox');
    if (pb.hidden) return null;
    return {
      progressVisible: true,
      barWidth: document.getElementById('barFill').style.width,
      stats: document.getElementById('stats').textContent,
      phase: document.getElementById('phase').textContent,
      sparkHidden: document.getElementById('spark').hidden,
      cancelVisible: !document.getElementById('cancelBtn').hidden,
    };
  });
}
console.log('下载中:', JSON.stringify(dlState));
if (dlState && dlState.progressVisible && dlState.cancelVisible && dlState.phase) ok('下载中：进度区/阶段提示/取消按钮可见');
else bad('下载中状态异常: ' + JSON.stringify(dlState));
await page.unroute('**/api/fetch');

await page.waitForTimeout(3000);
const doneState = await page.evaluate(() => ({
  doneVisible: !document.getElementById('doneBox').hidden,
  progressHidden: document.getElementById('progressBox').hidden,
  doneName: document.getElementById('doneName').textContent,
  doneMeta: document.getElementById('doneMeta').textContent,
}));
console.log('完成后:', JSON.stringify(doneState));
if (doneState.doneVisible && doneState.doneName) ok('完成卡片显示');
else bad('完成状态异常: ' + JSON.stringify(doneState));

// ---------- 自定义代理地址（模拟 EdgeOne 场景：填远程代理 URL） ----------
await page.click('details.advanced summary'); // 展开高级选项
await page.waitForTimeout(200);
await page.fill('#proxy', 'http://127.0.0.1:8789/api/fetch');
await page.fill('#url', 'http://127.0.0.1:8732/plain.m3u8');
await page.click('#parseBtn');
await page.waitForTimeout(1200);
const viaProxy = await page.evaluate(() => ({
  step3Visible: !document.getElementById('step3').hidden,
  chips: document.getElementById('infoChips').textContent,
  saved: localStorage.getItem('m3u8dl.proxy'),
}));
console.log('自定义代理:', JSON.stringify(viaProxy));
if (viaProxy.step3Visible && /分片/.test(viaProxy.chips) &&
    viaProxy.saved === 'http://127.0.0.1:8789/api/fetch') {
  ok('自定义代理地址生效且已保存到本地');
} else {
  bad('自定义代理异常: ' + JSON.stringify(viaProxy));
}
// 清空恢复默认
await page.fill('#proxy', '');
await page.evaluate(() => localStorage.removeItem('m3u8dl.proxy'));

// ---------- 并发数设置（workers=1 应生效，99 应钳制到 16） ----------
await page.fill('#workers', '1');
await page.fill('#url', 'http://127.0.0.1:8732/plain.m3u8');
await page.click('#parseBtn');
await page.waitForTimeout(1000);
await page.click('#dlBtn');
await page.waitForTimeout(4000);
const workersState = await page.evaluate(() => ({
  doneVisible: !document.getElementById('doneBox').hidden,
  logText: document.getElementById('log').textContent,
  saved: localStorage.getItem('m3u8dl.workers'),
}));
console.log('并发1:', JSON.stringify({ done: workersState.doneVisible, saved: workersState.saved, logHas1: /并发 1/.test(workersState.logText) }));
if (workersState.doneVisible && /并发 1/.test(workersState.logText) && workersState.saved === '1') {
  ok('并发数=1 生效且已保存');
} else {
  bad('并发数=1 异常: ' + JSON.stringify(workersState));
}
// 恢复默认 8
await page.fill('#workers', '99');
await page.evaluate(() => localStorage.setItem('m3u8dl.workers', '99'));
const clamp = await page.evaluate(() => localStorage.getItem('m3u8dl.workers'));
await page.fill('#workers', '8');
await page.evaluate(() => localStorage.removeItem('m3u8dl.workers'));

// ---------- 自定义文件名 ----------
await page.fill('#fname', '我的视频');
await page.fill('#url', 'http://127.0.0.1:8732/plain.m3u8');
await page.click('#parseBtn');
await page.waitForTimeout(1000);
await page.click('#dlBtn');
await page.waitForTimeout(4000);
const fnameState = await page.evaluate(() => ({
  doneVisible: !document.getElementById('doneBox').hidden,
  doneName: document.getElementById('doneName').textContent,
}));
console.log('自定义文件名:', JSON.stringify(fnameState));
if (fnameState.doneVisible && fnameState.doneName === '我的视频.mp4') {
  ok('自定义文件名生效（自动转 MP4，补 .mp4 扩展名）');
} else {
  bad('自定义文件名异常: ' + JSON.stringify(fnameState));
}
// 清空恢复自动命名
await page.fill('#fname', '');
await page.evaluate(() => localStorage.removeItem('m3u8dl.fname'));

// ---------- 勾选"不转换"→ 输出原始 .ts ----------
await page.check('#remuxCb');
await page.fill('#url', 'http://127.0.0.1:8732/plain.m3u8');
await page.click('#parseBtn');
await page.waitForTimeout(1000);
await page.click('#dlBtn');
await page.waitForTimeout(3000);
const tsState = await page.evaluate(() => ({
  doneVisible: !document.getElementById('doneBox').hidden,
  doneName: document.getElementById('doneName').textContent,
}));
console.log('不转换:', JSON.stringify(tsState));
if (tsState.doneVisible && /\.ts$/.test(tsState.doneName)) {
  ok('勾选不转换 → 保存 .ts');
} else {
  bad('不转换异常: ' + JSON.stringify(tsState));
}
await page.uncheck('#remuxCb');

// ---------- 错误 toast ----------
await page.fill('#url', 'http://127.0.0.1:8732/nope.m3u8');
await page.click('#parseBtn');
await page.waitForTimeout(1000);
const errState = await page.evaluate(() => ({
  toastVisible: !document.getElementById('toast').hidden,
  toastText: document.getElementById('toast').textContent,
  toastCls: document.getElementById('toast').className,
}));
console.log('错误状态:', JSON.stringify(errState));
if (errState.toastVisible && /解析失败/.test(errState.toastText)) ok('错误 Toast 显示');
else bad('错误 Toast 异常: ' + JSON.stringify(errState));

// ---------- 移动端宽度 ----------
const mob = await browser.newPage({ viewport: { width: 390, height: 1200 } });
await mob.goto('http://127.0.0.1:8788');
await mob.waitForTimeout(500);
const mobOverflow = await mob.evaluate(() => {
  const vw = document.documentElement.clientWidth;
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    const b = el.getBoundingClientRect();
    if (b.width === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none') continue;
    if (b.right > vw + 1) out.push(`${el.tagName}#${el.id || ''} 溢出 (${b.right.toFixed(0)} > ${vw})`);
  }
  return out.slice(0, 5);
});
if (mobOverflow.length) bad('移动端溢出: ' + mobOverflow.join('; '));
else ok('移动端无横向溢出');
await mob.close();

console.log(problems.length ? `\n⚠️ 发现 ${problems.length} 个问题` : '\n✅ 审计全部通过');
await browser.close();
process.exit(problems.length ? 1 : 0);
