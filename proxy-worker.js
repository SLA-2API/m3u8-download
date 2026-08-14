// proxy-worker.js — 独立 CORS 代理（Cloudflare Workers / Deno Deploy / Vercel 等通用）
// 部署后把地址填进页面「高级选项 → 代理地址」。
// Cloudflare Workers 部署：控制台新建 Worker 粘贴本文件，或 wrangler deploy
// （注意：文件需命名为 index.js 或按平台要求，wrangler 支持任意文件名+配置）

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    let url = null;
    let headers = {};
    let range = null;

    if (request.method === 'POST') {
      try {
        const body = await request.json();
        url = typeof body.url === 'string' ? body.url : null;
        headers = body.headers && typeof body.headers === 'object' ? body.headers : {};
        range = typeof body.range === 'string' && body.range ? body.range : null;
      } catch {
        return new Response('无效的 JSON', { status: 400, headers: CORS });
      }
    } else {
      const u = new URL(request.url);
      url = u.searchParams.get('url');
      range = u.searchParams.get('range');
    }

    if (!url) {
      return new Response('缺少 url 参数', { status: 400, headers: CORS });
    }

    const h = {};
    for (const [k, v] of Object.entries(headers)) {
      if (v) h[k] = String(v);
    }
    h['User-Agent'] = h['User-Agent'] || DEFAULT_UA;
    if (range) h['Range'] = range;

    try {
      const resp = await fetch(url, { headers: h, redirect: 'follow' });
      return new Response(resp.body, {
        status: resp.status,
        headers: {
          ...CORS,
          'Content-Type': resp.headers.get('content-type') || 'application/octet-stream',
          'X-Final-URL': resp.url,
        },
      });
    } catch (e) {
      return new Response('上游请求失败：' + (e && e.message ? e.message : e), {
        status: 502,
        headers: CORS,
      });
    }
  },
};
