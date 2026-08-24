// shot.mjs — Playwright 页面截图与交互冒烟测试
import { chromium } from '../../tools/pw/node_modules/playwright/index.mjs';
import { mkdirSync } from 'node:fs';

mkdirSync('/tmp/shots', { recursive: true });
const browser = await chromium.launch({ channel: 'msedge' });

async function shoot(name, page) {
  await page.screenshot({ path: `/tmp/shots/${name}.png`, fullPage: true });
  console.log('shot:', name);
}

// ---------- 浅色主题 ----------
{
  const page = await browser.newPage({ viewport: { width: 960, height: 1500 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));

  await page.goto('http://127.0.0.1:8788');
  await page.waitForTimeout(600);
  await shoot('1_initial_light', page);

  // 解析媒体流（直接 playlist）
  await page.fill('#url', 'http://127.0.0.1:8732/plain.m3u8');
  await page.click('#parseBtn');
  await page.waitForTimeout(1200);
  await shoot('2_parsed_light', page);

  // 下载中（20 片小分片，很快，抓中间状态难 → 用本地慢点的方式：直接等待完成）
  await page.click('#dlBtn');
  await page.waitForTimeout(3000);
  await shoot('3_done_light', page);

  // 再来一个：master 流（清晰度选择）
  await page.click('#againBtn');
  await page.fill('#url', 'http://127.0.0.1:8732/master.m3u8');
  await page.click('#parseBtn');
  await page.waitForTimeout(1200);
  await shoot('4_master_light', page);
  await page.click('#dlBtn');
  await page.waitForTimeout(3000);
  await shoot('5_done_light', page);

  console.log('light errors:', errors.length ? errors : '无');
  await page.close();
}

// ---------- 深色主题 ----------
{
  const page = await browser.newPage({ viewport: { width: 960, height: 1500 }, colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('http://127.0.0.1:8788');
  await page.waitForTimeout(600);
  await shoot('6_initial_dark', page);
  await page.fill('#url', 'http://127.0.0.1:8732/master.m3u8');
  await page.click('#parseBtn');
  await page.waitForTimeout(1200);
  await shoot('7_master_dark', page);
  console.log('dark errors:', errors.length ? errors : '无');
  await page.close();
}

// ---------- 移动端宽度 ----------
{
  const page = await browser.newPage({ viewport: { width: 390, height: 1200 } });
  await page.goto('http://127.0.0.1:8788');
  await page.waitForTimeout(600);
  await shoot('8_mobile', page);
  await page.fill('#url', 'http://127.0.0.1:8732/master.m3u8');
  await page.click('#parseBtn');
  await page.waitForTimeout(1200);
  await shoot('9_mobile_master', page);
  await page.close();
}

// ---------- 错误场景（坏链接） ----------
{
  const page = await browser.newPage({ viewport: { width: 960, height: 1500 } });
  await page.goto('http://127.0.0.1:8788');
  await page.fill('#url', 'http://127.0.0.1:8732/nope.m3u8');
  await page.click('#parseBtn');
  await page.waitForTimeout(1200);
  await shoot('10_error_toast', page);
  await page.close();
}

await browser.close();
console.log('done');
