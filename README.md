# M3U8 → MP4 下载器

基于 Python 的 M3U8 视频下载工具：解析 m3u8 后**并发下载分片**，由 FFmpeg 合并转封装为 MP4。

> 🌐 另有 **纯前端网页版**（`web/` 目录）：浏览器内完成下载与合并，可部署到
> [Cloudflare Pages](https://pages.cloudflare.com/)，无需安装任何软件。详见 [web/README.md](web/README.md)。

## 功能

- 🚀 并发分片下载（默认 16 线程，`-w` 可调），远快于 FFmpeg 单连接串行拉流
- ⏯️ 断点续传：中断后保留已下载分片，再次运行自动续传
- 🔑 支持 User-Agent / Referer / Cookie / 任意请求头（防盗链网站）
- 🎚️ master playlist 清晰度选择（`best` / `lowest` / 序号），支持多音轨
- 🔒 AES-128 加密流（密钥自动下载，解密交给 FFmpeg）
- 📦 fMP4（EXT-X-MAP）与 BYTERANGE 分片流
- 💻 命令行批量下载 + 交互式循环两种模式

## 依赖

- Python 3.8+
- [FFmpeg](https://ffmpeg.org/)（含 ffprobe）：macOS 下 `brew install ffmpeg`
- Python 包：`requests`、`tqdm`

## 使用

```bash
# 首次：创建虚拟环境并安装依赖
python3 -m venv m3u8download
m3u8download/bin/pip install -U tqdm requests

# 启动（交互模式）
./start.sh

# 命令行模式
python3 m3u8_downloader.py https://example.com/video.m3u8 -o 下载 -n 视频名
python3 m3u8_downloader.py -f 列表.txt --referer https://example.com -w 32
python3 m3u8_downloader.py --list-variants https://example.com/master.m3u8
```

### 命令行参数

| 参数 | 说明 |
| --- | --- |
| `urls` | M3U8 链接，可多个，依次下载 |
| `-f, --file` | URL 列表文件，每行一个（`#` 开头为注释） |
| `-o, --output-dir` | 输出目录（默认当前目录） |
| `-n, --name` | 输出文件名（不含扩展名，仅单个 URL 时生效） |
| `--ua / --referer / --cookie` | 请求头 |
| `--header` | 额外请求头，可多次指定，格式 `名称: 值` |
| `-w, --workers` | 并发下载分片数（默认 16） |
| `-y, --force` | 已存在同名文件时直接覆盖，不询问 |
| `-q, --quality` | master playlist 清晰度：`best` / `lowest` / 序号 |
| `--list-variants` | 仅列出链接的清晰度后退出 |

## 说明

- 字幕轨（`SUBTITLES` 组）会被丢弃，避免 mp4 封装失败
- 非 `identity` 的 DRM 加密（如 FairPlay）不支持
- 中断后重新运行同一命令即可续传；源播放列表变化时会自动重新下载分片
