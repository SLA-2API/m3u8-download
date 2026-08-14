# M3U8 在线下载器（纯前端版）

浏览器内完成 m3u8 解析、并发分片下载、AES-128 解密与合并，**无需安装任何软件**。
本分支（`web`）的仓库根目录即网站根目录，可直接部署到任意静态托管平台；
跨域请求通过 `functions/` 目录中的 CORS 代理（Cloudflare Pages 原生支持）解决。

## 能力

- ✅ m3u8 / master playlist 解析，清晰度选择（默认最高码率）
- ✅ 并发分片下载（8 并发）
- ✅ AES-128 加密流解密（WebCrypto，密钥自动拉取，支持显式 IV 与序号 IV）
- ✅ MPEG-TS 流：逐字节拼接 → `.ts`；可选 mux.js 转封装 → `.mp4`
- ✅ fMP4 流（EXT-X-MAP）：init + 分片组装 → `.mp4`
- ✅ BYTERANGE 分片（HTTP Range 并发直取，服务器忽略 Range 时自动本地切片）
- ✅ User-Agent / Referer / Cookie / 任意请求头

## 已知限制

- 独立音轨组（`EXT-X-MEDIA` AUDIO 分离的多音轨流）暂不下载，只取视频轨
- 非 `identity` DRM（FairPlay 等）不支持
- 大文件在浏览器内存中组装（数百 MB 级别可用；超大视频建议用命令行版）
- 代理为开放代理，未做来源限制，仅供个人使用

## 部署

### Cloudflare Pages（推荐，代理开箱即用）

1. Cloudflare 控制台 → Workers & Pages → Create → Pages → **Connect to Git**
2. 选择本仓库，Production branch 选 `web`，构建配置：
   - **Root directory**：留空（仓库根，本站文件已在根目录）
   - Build command：留空
   - Build output directory：留空
3. 部署完成后，`functions/api/fetch.js` 自动变成 `/api/fetch` 路由（CORS 代理）

### 腾讯 EdgeOne Pages（需手动配置边缘函数）

> ⚠️ EdgeOne Pages **不识别** `functions/` 目录约定（会当静态文件发布），
> 且仓库根目录部署时页面引用会 404（本站文件已在分支根目录，重新部署后资源路径即正常）。
> 跨域代理需要手动创建"边缘函数"：

1. 连接 GitHub 仓库，分支选 `web`，根目录留空，重新部署（资源 404 即解决）
2. EdgeOne 控制台 → **边缘函数** → 新建函数 `fetch-proxy`，代码如下（API 与 Workers 兼容）：

```js
export default {
  async fetch(request) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let url, headers = {}, range = null;
    try {
      const body = await request.json();
      url = body.url; headers = body.headers || {}; range = body.range || null;
    } catch { return new Response('bad json', { status: 400, headers: cors }); }
    if (!url) return new Response('missing url', { status: 400, headers: cors });
    const h = { ...headers, 'User-Agent': headers['User-Agent'] || 'Mozilla/5.0' };
    if (range) h['Range'] = range;
    try {
      const resp = await fetch(url, { headers: h, redirect: 'follow' });
      return new Response(resp.body, {
        status: resp.status,
        headers: { ...cors, 'Content-Type': resp.headers.get('content-type') || 'application/octet-stream', 'X-Final-URL': resp.url },
      });
    } catch (e) {
      return new Response('upstream error: ' + e.message, { status: 502, headers: cors });
    }
  },
};
```

3. 为该函数绑定路由：`/api/fetch`，请求方法 `GET/POST/OPTIONS`，执行方式"直通"

### Wrangler CLI（Cloudflare）

```bash
npx wrangler login
npx wrangler pages deploy . --project-name m3u8-downloader
```

## 本地开发

```bash
# 方式一：Cloudflare 本地模拟（推荐，函数也生效）
npx wrangler pages dev .
# 方式二：零依赖本地服务器（仅静态 + 模拟代理）
node tests/ui/dev-server.mjs
# 打开 http://localhost:8788
```

## 测试（Node）

```bash
# 先准备本地确定性测试流（ffmpeg 生成 20 片明文 TS）
mkdir -p /tmp/hls_plain && cd /tmp/hls_plain
ffmpeg -f lavfi -i "testsrc=duration=40:size=160x120:rate=10" -f lavfi -i "sine=frequency=440:duration=40" \
  -c:v mpeg2video -c:a aac -shortest \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_filename "seg_%03d.ts" plain.m3u8

node tests/test_core.mjs      # 解析/并发下载/解密/fMP4 组装（远端主机不可达时自动跳过）
node tests/test_enc_seqiv.mjs # 默认 IV(媒体序号) 解密路径，自包含
node tests/mux_test.mjs       # mux.js TS→MP4 重封装（需先跑 test_core.mjs 与 /tmp/mux-test 安装 mux.js）
# 显式 IV 解密与代理测试需要本地服务：
python3 -m http.server 8731 --directory /tmp/hls_enc --bind 127.0.0.1
python3 -m http.server 8732 --directory /tmp/hls_plain --bind 127.0.0.1
node tests/test_enc_local.mjs # 解密逐字节基准（/tmp/hls_enc 需先用 ffmpeg 生成）
node tests/test_proxy.mjs     # 代理逻辑
# UI 布局审计（需本机安装 Edge/Chrome 与 playwright）：
node tests/ui/dev-server.mjs &   # 另开终端
node tests/ui/audit.mjs
```

### 生成本地加密测试流

```bash
mkdir -p /tmp/hls_enc && cd /tmp/hls_enc
python3 -c "open('key.bin','wb').write(bytes(range(16)))"
printf 'key.bin\nkey.bin\n' > keyinfo
ffmpeg -f lavfi -i "testsrc=duration=40:size=160x120:rate=10" -f lavfi -i "sine=frequency=440:duration=40" \
  -c:v mpeg2video -c:a aac -shortest \
  -f hls -hls_time 2 -hls_playlist_type vod -hls_key_info_file keyinfo \
  -hls_segment_filename "seg_%03d.ts" enc.m3u8
# 同参数不带 keyinfo 生成孪生明文流做逐字节基准
```

## 文件结构

```
（仓库根 = 网站根）
├── index.html          # 页面
├── app.js              # UI 逻辑
├── style.css
├── core.js             # 纯逻辑：解析/下载/解密/组装（无 DOM，可测试）
├── functions/
│   └── api/fetch.js    # Cloudflare Pages Function：CORS 转发代理（/api/fetch）
└── tests/              # Node 测试（含 tests/ui/ 的 UI 审计与本地服务器）
```
