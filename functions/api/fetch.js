// Cloudflare Pages Function：CORS 转发代理
// 路由 /api/fetch —— 浏览器跨域拉取 m3u8 / 分片 / 密钥
// 注意：这是开放代理，仅适合个人工具；正式对外可加来源白名单。

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

export async function onRequest(context) {
  const req = context.request;

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  let url = null;
  let headers = {};
  let range = null;

  if (req.method === 'POST') {
    try {
      const body = await req.json();
      url = typeof body.url === 'string' ? body.url : null;
      headers = body.headers && typeof body.headers === 'object' ? body.headers : {};
      range = typeof body.range === 'string' && body.range ? body.range : null;
    } catch {
      return new Response('无效的 JSON', { status: 400, headers: CORS });
    }
  } else {
    const u = new URL(req.url);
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
    const body = await resp.arrayBuffer();
    return new Response(body, {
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
}
