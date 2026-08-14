// EdgeOne Pages 边缘函数：CORS 转发代理
// 目录约定：/edge-functions/api/fetch.js → 路由 /api/fetch（与 Cloudflare Pages 的
// functions/api/fetch.js 路由一致，页面默认代理地址无需改动）
// 说明：若 Edge Functions 路由与静态资源冲突，静态资源优先（本仓库无 /api/fetch 静态文件）

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

export function onRequest(context) {
  const req = context.request;

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (req.method !== 'POST') {
    return new Response('仅支持 POST', { status: 405, headers: CORS });
  }

  return req.json().then(async (body) => {
    const url = typeof body.url === 'string' ? body.url : null;
    if (!url) {
      return new Response('缺少 url 参数', { status: 400, headers: CORS });
    }

    const headers = body.headers && typeof body.headers === 'object' ? body.headers : {};
    const range = typeof body.range === 'string' && body.range ? body.range : null;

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
  });
}
