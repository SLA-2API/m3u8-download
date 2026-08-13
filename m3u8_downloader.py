#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
M3U8 → MP4 下载工具 v2.0

功能：
- 解析 m3u8 后并发下载分片（比 FFmpeg 单连接串行下载快数倍）
- 断点续传：中断后已下载分片保留，再次运行自动续传
- 支持 User-Agent / Referer / Cookie / 任意请求头
- master playlist 清晰度选择（含多音轨）
- 加密流（AES-128）支持，解密交给 FFmpeg
- 命令行批量下载 + 交互式循环两种模式
- 文件存在时询问覆盖 / 续传 / 改名

依赖：requests、tqdm（可选）、ffmpeg
"""

import argparse
import hashlib
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import urljoin, urlparse, unquote

try:
    import requests
except ImportError:
    requests = None

try:
    from tqdm import tqdm
except ImportError:
    tqdm = None

VERSION = "2.0"
DEFAULT_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)
DEFAULT_WORKERS = 16


# ==========================
# 基础检查
# ==========================

def check_ffmpeg():
    for tool in ("ffmpeg", "ffprobe"):
        if shutil.which(tool) is None:
            print(f"❌ 找不到 {tool}")
            print("安装：brew install ffmpeg")
            sys.exit(1)


def check_deps():
    if requests is None:
        print("❌ 未安装 requests")
        print("安装：pip install requests")
        sys.exit(1)


class DownloadError(Exception):
    """下载过程中的可预期错误。"""


# ==========================
# 时间格式
# ==========================

def format_time(sec):
    sec = int(sec)
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h:02}:{m:02}:{s:02}"
    return f"{m:02}:{s:02}"


# ==========================
# HTTP 请求
# ==========================

def make_session(headers):
    """headers: dict，值为空串的项会被忽略。"""
    session = requests.Session()
    h = {"User-Agent": DEFAULT_UA}
    h.update({k: v for k, v in headers.items() if v})
    session.headers.update(h)
    return session


def http_get(session, url, retries=3, timeout=60, desc=""):
    """带重试的 GET，失败抛出 DownloadError。"""
    label = desc or url
    last = None
    for attempt in range(retries):
        try:
            r = session.get(url, timeout=timeout)
            r.raise_for_status()
            return r
        except requests.RequestException as e:
            last = e
            if attempt < retries - 1:
                time.sleep(1.0 * (attempt + 1))
    raise DownloadError(f"请求失败：{label}（{last}）")


def http_get_range(session, url, offset, length, desc="", retries=3,
                   timeout=60):
    """带重试的 Range GET（BYTERANGE 分片用，避免整包下载大资源）。
    服务器不支持 Range 时退回整包本地切片。"""
    label = desc or url
    last = None
    for attempt in range(retries):
        try:
            r = session.get(url, headers={"Range": f"bytes={offset}-{offset + length - 1}"},
                            timeout=timeout)
            if r.status_code == 206:
                data = r.content
            elif r.status_code == 200:
                data = r.content[offset:offset + length]  # 服务器忽略 Range
            else:
                r.raise_for_status()
                data = None
            if data is not None and len(data) == length:
                return data
            raise DownloadError(
                f"范围响应长度不符：{len(data) if data is not None else 0} "
                f"!= {length}"
            )
        except requests.RequestException as e:
            last = e
            if attempt < retries - 1:
                time.sleep(1.0 * (attempt + 1))
    raise DownloadError(f"请求失败：{label}（{last}）")


# ==========================
# m3u8 解析
# ==========================

ATTR_RE = re.compile(r'([A-Za-z0-9\-]+)=("[^"]*"|[^,]+)')


def parse_attrs(s):
    """解析 #EXT-X-KEY:... 形式的属性列表，键统一转大写。"""
    out = {}
    for m in ATTR_RE.finditer(s):
        k, v = m.group(1).upper(), m.group(2)
        if v.startswith('"') and v.endswith('"'):
            v = v[1:-1]
        out[k] = v
    return out


def is_master(text):
    return "#EXT-X-STREAM-INF" in text


def parse_master(text, base_url):
    """解析 master playlist。
    返回 (variants, media_entries)，每个元素为 (index, url, attrs, 原始行)。"""
    variants, media = [], []
    pending_inf = None
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("#EXT-X-STREAM-INF"):
            pending_inf = (parse_attrs(s[len("#EXT-X-STREAM-INF:"):]), s)
        elif s.startswith("#EXT-X-MEDIA"):
            media.append((parse_attrs(s[len("#EXT-X-MEDIA:"):]), s))
        elif not s.startswith("#") and pending_inf is not None:
            attrs, raw = pending_inf
            variants.append((len(variants), urljoin(base_url, s), attrs, raw))
            pending_inf = None
    return variants, media


def pick_variant(variants, quality=None):
    """quality: None/best 取最高码率，lowest 取最低，数字为序号。"""
    def bw(v):
        try:
            return int(v[2].get("BANDWIDTH", 0))
        except ValueError:
            return 0

    if quality == "lowest":
        return min(variants, key=bw)
    if quality not in (None, "best"):
        try:
            idx = int(quality)
        except ValueError:
            raise DownloadError(
                f"无效的清晰度：{quality}（应为 best / lowest / 序号）"
            )
        if not 0 <= idx < len(variants):
            raise DownloadError(f"清晰度序号越界：{idx}（共 {len(variants)} 个）")
        return variants[idx]
    return max(variants, key=bw)


def fmt_bandwidth(attrs):
    bw = attrs.get("BANDWIDTH")
    if bw:
        try:
            return f"{int(bw) / 1000:.0f} kbps"
        except ValueError:
            return str(bw)
    return "?"


def parse_byterange(s):
    """'1234@5678' → (1234, 5678)；'1234' → (1234, None)。"""
    if not s:
        return None
    m = re.match(r"(\d+)(?:@(\d+))?", s.strip())
    if not m:
        return None
    return int(m.group(1)), int(m.group(2)) if m.group(2) else None


# ==========================
# 分片下载
# ==========================

def _download_one_segment(session, part_dir, local, url,
                          br_len, br_off, is_fmp4):
    """下载单个分片。已存在（续传）直接跳过。返回 (local, 字节数)。"""
    path = os.path.join(part_dir, local)
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return local, 0
    if br_len is not None:
        data = http_get_range(session, url, br_off, br_len, desc=local)
    else:
        data = http_get(session, url, desc=local).content
        if not is_fmp4 and len(data) < 188:  # 小于一个 TS 包，几乎必然是错误响应
            raise DownloadError(f"分片过小（{len(data)} 字节），疑似下载错误")
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)
    return local, len(data)


def _download_segments(session, part_dir, seg_files, workers, is_fmp4):
    """并发下载分片列表：[(local, url, (len, off)|None)]。
    返回 (跳过数, 字节数)，失败抛出 DownloadError（保留已下载分片供续传）。"""
    skipped = 0
    futures = {}
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for local, url, br in seg_files:
            path = os.path.join(part_dir, local)
            if os.path.exists(path) and os.path.getsize(path) > 0:
                skipped += 1
                continue
            br_len = br_off = None
            if br is not None:
                br_len, br_off = br
            fut = ex.submit(_download_one_segment, session, part_dir, local,
                            url, br_len, br_off, is_fmp4)
            futures[fut] = local

        total = len(futures)
        done = 0
        done_bytes = 0
        failed = []
        samples = []  # (时间, 累计字节)，用于估算速度

        bar = None
        if tqdm:
            bar = tqdm(total=total, unit="片", desc="下载")

        try:
            for fut in as_completed(futures):
                name = futures[fut]
                done += 1
                try:
                    _local, n = fut.result()
                    done_bytes += n
                except DownloadError as e:
                    failed.append((name, str(e)))
                except Exception as e:  # 网络库内部异常等
                    failed.append((name, str(e)))
                if bar is not None:
                    bar.update(1)
                    now = time.time()
                    samples.append((now, done_bytes))
                    while len(samples) > 2 and samples[0][0] < now - 2:
                        samples.pop(0)
                    dt = samples[-1][0] - samples[0][0]
                    speed = ((samples[-1][1] - samples[0][1]) / dt / 1048576
                             if dt > 0 else 0)
                    bar.set_postfix_str(
                        f"{done_bytes / 1048576:.1f}MB {speed:.1f}MB/s"
                    )
                elif total and done % 10 == 0:
                    print(f"\r已下载 {done}/{total} 片...", end="")
        except KeyboardInterrupt:
            ex.shutdown(cancel_futures=True)
            raise
        if bar is not None:
            bar.close()
        if total and bar is None:
            print()

    if failed:
        detail = "；".join(f"{n}（{e}）" for n, e in failed[:5])
        more = f" 等 {len(failed)} 个" if len(failed) > 5 else ""
        raise DownloadError(
            f"{len(failed)} 个分片下载失败：{detail}{more}。"
            f"已下载的分片已保留，重新运行可续传。"
        )
    return skipped, done_bytes


def _download_init(session, part_dir, url, br, local):
    """下载 EXT-X-MAP 初始化段（fMP4 流）。"""
    path = os.path.join(part_dir, local)
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return
    if br is not None:
        length, off = br
        off = off if off is not None else 0
        data = http_get_range(session, url, off, length, desc="init")
    else:
        data = http_get(session, url, desc="init").content
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def _invalidate_prefix(part_dir, prefix):
    """源播放列表已变化时，清掉该前缀对应的旧分片/密钥文件。"""
    for name in list(os.listdir(part_dir)):
        if name.startswith(prefix):
            os.remove(os.path.join(part_dir, name))


def download_media_playlist(url, session, part_dir, workers, local_path,
                            prefix="seg_"):
    """下载一个媒体 playlist 的全部分片并生成本地可播放的 playlist。
    返回 (local_path, 总时长)。"""
    r = http_get(session, url, desc="playlist")
    r.encoding = "utf-8"
    base = r.url
    text = r.text
    if is_master(text):
        raise DownloadError("预期是媒体 playlist，实际收到 master playlist")

    # 源内容变了则清掉旧分片，保证续传正确性
    hash_path = os.path.join(part_dir, f"{prefix}hash.txt")
    new_hash = hashlib.sha1(text.encode("utf-8")).hexdigest()
    if os.path.exists(hash_path):
        with open(hash_path, encoding="utf-8") as f:
            if f.read().strip() != new_hash:
                print("⚠️ 源播放列表已变化，重新下载分片")
                _invalidate_prefix(part_dir, prefix)
    with open(hash_path, "w", encoding="utf-8") as f:
        f.write(new_hash)

    is_fmp4 = "#EXT-X-MAP" in text
    ext = ".m4s" if is_fmp4 else ".ts"

    out_lines = []
    seg_files = []        # (local, url, (len, off)|None)
    keys = {}             # key_url -> 本地密钥文件名
    key_urls = []
    init_map = []         # (url, (len, off)|None, local)
    pending_br = None
    res_offsets = {}      # BYTERANGE 无偏移时的累计位置
    total_duration = 0.0
    n = 0

    for raw in text.splitlines():
        s = raw.strip()
        if not s:
            continue
        if s.startswith("#EXT-X-KEY:"):
            attrs = parse_attrs(s[len("#EXT-X-KEY:"):])
            method = attrs.get("METHOD", "NONE")
            if method != "NONE":
                if method != "AES-128":
                    raise DownloadError(f"不支持的加密方式：{method}")
                if attrs.get("KEYFORMAT", "identity").lower() != "identity":
                    raise DownloadError(
                        f"不支持的 KEYFORMAT：{attrs.get('KEYFORMAT')}"
                    )
                ku = urljoin(base, attrs["URI"])
                if ku not in keys:
                    keys[ku] = f"{prefix}key_{len(keys)}.bin"
                    key_urls.append(ku)
                out_lines.append(
                    re.sub(r'URI="[^"]*"', f'URI="{keys[ku]}"', s)
                )
            else:
                out_lines.append(s)
        elif s.startswith("#EXT-X-MAP:"):
            attrs = parse_attrs(s[len("#EXT-X-MAP:"):])
            mu = urljoin(base, attrs["URI"])
            br = parse_byterange(attrs.get("BYTERANGE"))
            local = f"{prefix}init_{len(init_map)}.m4s"
            init_map.append((mu, br, local))
            out_lines.append(f'#EXT-X-MAP:URI="{local}"')
        elif s.startswith("#EXT-X-BYTERANGE:"):
            pending_br = parse_byterange(s[len("#EXT-X-BYTERANGE:"):])
        elif s.startswith("#EXTINF:"):
            m = re.match(r"#EXTINF:\s*([0-9.]+)", s)
            if m:
                total_duration += float(m.group(1))
            out_lines.append(s)
        elif s.startswith("#"):
            out_lines.append(s)  # 其余标签原样保留
        else:
            su = urljoin(base, s)
            local = f"{prefix}{n:06d}{ext}"
            n += 1
            br = None
            if pending_br is not None:
                length, off = pending_br
                if off is None:
                    off = res_offsets.get(su, 0)
                res_offsets[su] = off + length
                br = (length, off)
                pending_br = None
            seg_files.append((local, su, br))
            out_lines.append(local)

    if not any(l.strip() == "#EXT-X-ENDLIST" for l in out_lines):
        out_lines.append("#EXT-X-ENDLIST")

    # 密钥与初始化段
    for ku in key_urls:
        data = http_get(session, ku, desc="密钥").content
        with open(os.path.join(part_dir, keys[ku]), "wb") as f:
            f.write(data)
    for mu, br, local in init_map:
        _download_init(session, part_dir, mu, br, local)

    # 并发下载分片
    print(f"共 {len(seg_files)} 个分片" +
          ("（加密流）" if key_urls else ""))
    skipped, _ = _download_segments(session, part_dir, seg_files,
                                    workers, is_fmp4)
    if skipped:
        print(f"⏭ 续传：跳过 {skipped} 个已下载分片")

    with open(local_path, "w", encoding="utf-8") as f:
        f.write("\n".join(out_lines) + "\n")
    return local_path, total_duration


# ==========================
# master playlist 处理
# ==========================

def prepare_playlist(url, session, part_dir, workers, quality=None,
                     interactive_choice=None):
    """拉取并准备本地可播放的 playlist（处理 master / 多音轨）。
    返回 (playlist_path, 总时长)。"""
    r = http_get(session, url, desc="playlist")
    r.encoding = "utf-8"
    base = r.url
    text = r.text

    if not is_master(text):
        local = os.path.join(part_dir, "playlist.m3u8")
        return download_media_playlist(url, session, part_dir, workers, local)

    variants, media = parse_master(text, base)
    if not variants:
        raise DownloadError("master playlist 中没有找到可用流")

    if interactive_choice is not None and len(variants) > 1:
        chosen = interactive_choice(variants)
    else:
        chosen = pick_variant(variants, quality)
    _idx, vurl, vattrs, vraw = chosen
    print(f"清晰度：{fmt_bandwidth(vattrs)} {vattrs.get('RESOLUTION', '')}")

    # 多音轨：把该变体引用的音频组一并下载（字幕组刻意丢弃，避免 mp4 封装失败）
    group = vattrs.get("AUDIO")
    audio_entries = [
        e for e in media
        if e[0].get("TYPE") == "AUDIO" and e[0].get("URI")
        and group and e[0].get("GROUP-ID") == group
    ]
    audio_lines = []
    for i, (eattrs, eraw) in enumerate(audio_entries):
        eurl = urljoin(base, eattrs["URI"])
        alocal = os.path.join(part_dir, f"audio_{i}.m3u8")
        download_media_playlist(eurl, session, part_dir, workers, alocal,
                                prefix=f"aud_{i}_")
        audio_lines.append(
            re.sub(r'URI="[^"]*"', f'URI="audio_{i}.m3u8"', eraw)
        )

    vlocal = os.path.join(part_dir, "video.m3u8")
    _vpath, duration = download_media_playlist(
        vurl, session, part_dir, workers, vlocal, prefix="seg_"
    )

    # 生成本地 master playlist
    lines = ["#EXTM3U"] + audio_lines + [vraw, "video.m3u8"]
    playlist_path = os.path.join(part_dir, "playlist.m3u8")
    with open(playlist_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    return playlist_path, duration


# ==========================
# FFmpeg 合并转封装
# ==========================

def merge_to_mp4(playlist_path, part_dir, output, total_duration):
    """用 FFmpeg 读取本地 playlist（含解密）并转封装为 mp4。
    返回是否成功。stderr 写入日志文件，避免管道死锁。"""
    out_part = os.path.join(part_dir, "merged.mp4")
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel", "error",
        "-y",
        "-allowed_extensions", "m3u8,ts,m4s,aac,vtt,mp4,bin",
        "-i", playlist_path,
        "-c", "copy",
        "-bsf:a", "aac_adtstoasc",
        "-max_muxing_queue_size", "4096",
        "-movflags", "+faststart",
        "-progress", "pipe:1",
        "-f", "mp4",
        out_part,
    ]
    log_path = os.path.join(part_dir, "ffmpeg.log")

    print("\n开始合并转封装...\n")
    with open(log_path, "w", encoding="utf-8", errors="replace") as logf:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=logf,          # stderr 进文件，不占管道
            text=True,
            bufsize=1,
        )

        current_time = 0.0
        speed = "0x"
        finished = False

        def reader():
            nonlocal current_time, speed, finished
            try:
                for line in proc.stdout:
                    line = line.strip()
                    if line.startswith("out_time_ms="):
                        try:
                            current_time = int(line.split("=", 1)[1]) / 1_000_000
                        except ValueError:
                            pass
                    elif line.startswith("speed="):
                        speed = line.split("=", 1)[1]
            finally:
                finished = True

        t = threading.Thread(target=reader, daemon=True)
        t.start()

        try:
            if tqdm and total_duration > 0:
                with tqdm(total=total_duration, unit="s", desc="合并") as bar:
                    last = 0.0
                    while not finished:
                        time.sleep(0.2)
                        if current_time > last:
                            remain = max(0.0, total_duration - bar.n)
                            bar.update(min(current_time - last, remain))
                            last = current_time
                        bar.set_postfix_str(
                            f"{format_time(current_time)}/"
                            f"{format_time(total_duration)} 速度:{speed}"
                        )
                    bar.update(max(0.0, total_duration - bar.n))
            else:
                while not finished:
                    time.sleep(0.5)
                    print(f"\r合并中：{format_time(current_time)} 速度:{speed}",
                          end="")
                print()
        except KeyboardInterrupt:
            print("\n⏹ 合并中断，正在清理...")
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            if os.path.exists(out_part):
                os.remove(out_part)
            return False

        t.join()
        proc.wait()

    if proc.returncode != 0:
        print("\n❌ FFmpeg 合并失败：")
        try:
            with open(log_path, encoding="utf-8", errors="replace") as f:
                print(f.read()[-2000:])
        except OSError:
            pass
        if os.path.exists(out_part):
            os.remove(out_part)
        return False

    os.replace(out_part, output)
    return True


# ==========================
# 输出文件处理
# ==========================

def ensure_mp4(name):
    """补齐 .mp4 扩展名（大小写不敏感）。"""
    name = name.strip()
    if not name.lower().endswith(".mp4"):
        name += ".mp4"
    return name


def resolve_output_file(filename, part_dir, force=False):
    """决定最终输出文件名与是否覆盖。

    返回 (final_name, restart) 或 None（用户取消）。
    restart=True 表示丢弃临时目录重新下载；False 表示续传或新文件。
    """
    filename = ensure_mp4(filename)
    while True:
        has_file = os.path.exists(filename)
        has_part = os.path.isdir(part_dir)
        if force:
            return filename, True
        if not has_file and not has_part:
            return filename, False

        print()
        if has_part:
            print(f"⚠️ 检测到未完成的下载：{part_dir}")
        if has_file:
            print(f"⚠️ 文件已存在：{filename}")
        print("请选择：")
        if has_part:
            print("  r  续传（跳过已下载的分片）")
        print("  y  覆盖（重新下载）")
        print("  n  输入新文件名")
        print("  q  取消")

        choice = input(">>> ").strip().lower()

        if choice == "r" and has_part:
            return filename, False
        if choice == "y":
            return filename, True
        if choice == "n":
            new_name = input("请输入新的文件名（不含扩展名）：").strip()
            if new_name:
                new_name = ensure_mp4(new_name)
                filename = new_name
                part_dir = filename + ".part.d"
                continue
        if choice == "q":
            return None


# ==========================
# 下载主流程
# ==========================

def download_one(url, headers, output, workers=DEFAULT_WORKERS, quality=None,
                 restart=False, interactive_choice=None):
    """下载单个 URL 到 output。返回是否成功。"""
    session = make_session(headers)
    part_dir = output + ".part.d"
    if restart:
        shutil.rmtree(part_dir, ignore_errors=True)
    os.makedirs(part_dir, exist_ok=True)

    print(f"🎬 目标文件：{output}")
    try:
        playlist, duration = prepare_playlist(
            url, session, part_dir, workers, quality, interactive_choice
        )
    except DownloadError as e:
        print(f"\n❌ {e}")
        if os.path.isdir(part_dir) and not os.listdir(part_dir):
            os.rmdir(part_dir)  # 什么都没下成功，不留空目录
        return False
    except KeyboardInterrupt:
        print("\n⏹ 已中断。已下载的分片保留在临时目录，重新运行可续传。")
        return False

    if duration:
        print(f"视频时长：{format_time(duration)}")
    else:
        print("⚠️ 无法确定视频时长")

    ok = merge_to_mp4(playlist, part_dir, output, duration)
    if ok:
        shutil.rmtree(part_dir, ignore_errors=True)
        size = os.path.getsize(output) / 1024 / 1024
        print(f"\n✅ 完成：{output}")
        print(f"文件大小：{size:.2f} MB")
    return ok


# ==========================
# 交互模式
# ==========================

def ask_headers():
    """交互式输入请求头，返回 dict。"""
    need = input("需要请求头吗？(y/N，回车跳过)：").strip().lower()
    if need != "y":
        return {}
    headers = {}
    ua = input("User-Agent（回车用默认）：").strip()
    if ua:
        headers["User-Agent"] = ua
    referer = input("Referer（可空）：").strip()
    if referer:
        headers["Referer"] = referer
    cookie = input("Cookie（可空）：").strip()
    if cookie:
        headers["Cookie"] = cookie
    print("其他请求头：每行输入「名称: 值」，空行结束")
    while True:
        line = input("  > ").strip()
        if not line:
            break
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip()] = v.strip()
        else:
            print("  ⚠️ 格式应为「名称: 值」，已忽略")
    return headers


def ask_variant(variants):
    """交互式选择清晰度。"""
    print("发现多个清晰度：")
    for idx, _u, attrs, _raw in variants:
        print(f"  [{idx}] {fmt_bandwidth(attrs)} {attrs.get('RESOLUTION', '?')}")
    ans = input("选择序号（回车=最高清晰度）：").strip()
    if ans:
        try:
            return variants[int(ans)]
        except (ValueError, IndexError):
            print("⚠️ 无效序号，使用最高清晰度")
    return pick_variant(variants, "best")


def interactive_mode():
    print("=" * 60)
    print("       M3U8 → MP4 下载工具")
    print("  输入 q / quit 退出")
    print("  批量模式：python m3u8_downloader.py <url> ... -h 查看帮助")
    print("=" * 60)

    last_headers = None
    counter = 1

    try:
        while True:
            print()
            url = input("📎 M3U8链接：").strip()
            if url.lower() in ("q", "quit", "exit"):
                break
            if not url:
                continue

            headers = {}
            if last_headers is not None:
                reuse = input("复用上次的请求头？(y/N)：").strip().lower()
                if reuse == "y":
                    headers = last_headers
            if not headers:
                headers = ask_headers()
                if headers:
                    last_headers = headers

            name = input("输出文件名（回车自动命名）：").strip()
            if not name:
                name = f"video_{counter}"
            counter += 1
            name = ensure_mp4(name)

            resolved = resolve_output_file(name, name + ".part.d")
            if resolved is None:
                print("已取消")
                continue
            name, restart = resolved

            download_one(url, headers, name, DEFAULT_WORKERS, None,
                         restart, interactive_choice=ask_variant)
    except (KeyboardInterrupt, EOFError):
        print("\n👋 已退出")


# ==========================
# 命令行模式
# ==========================

def derive_name(url, counter):
    """从 URL 推断文件名，失败则用 video_N。"""
    try:
        path = unquote(urlparse(url).path)
        base = os.path.basename(path)
        base = re.sub(r"\.m3u8$", "", base, flags=re.I)
        base = re.sub(r"[^\w\-]+", "_", base).strip("_")
        if base:
            return base
    except ValueError:
        pass
    return f"video_{counter}"


def build_headers(args):
    headers = {}
    if args.ua:
        headers["User-Agent"] = args.ua
    if args.referer:
        headers["Referer"] = args.referer
    if args.cookie:
        headers["Cookie"] = args.cookie
    for h in args.header:
        if ":" in h:
            k, v = h.split(":", 1)
            headers[k.strip()] = v.strip()
        else:
            print(f"⚠️ 忽略无效请求头：{h}")
    return headers


def list_variants_cmd(url, headers):
    session = make_session(headers)
    r = http_get(session, url, desc="master playlist")
    r.encoding = "utf-8"
    if not is_master(r.text):
        print("ℹ️ 该链接不是 master playlist（没有多清晰度列表）")
        return
    variants, _media = parse_master(r.text, r.url)
    for idx, _u, attrs, _raw in variants:
        print(f"[{idx}] {fmt_bandwidth(attrs)} "
              f"{attrs.get('RESOLUTION', '?')} {attrs.get('CODECS', '')}")


def run_cli(args, urls, headers):
    os.makedirs(args.output_dir, exist_ok=True)
    counter = 1
    failed = 0

    for url in urls:
        print("\n" + "=" * 60)
        print(f"▶ 下载：{url}")
        if args.name and len(urls) == 1:
            name = ensure_mp4(args.name)
        else:
            name = ensure_mp4(derive_name(url, counter))
        counter += 1

        output = os.path.join(args.output_dir, name)
        part_dir = output + ".part.d"

        if args.force:
            restart = True
        elif sys.stdin.isatty():
            resolved = resolve_output_file(output, part_dir)
            if resolved is None:
                print("⏭ 已跳过")
                continue
            output, restart = resolved
        else:
            # 非交互（管道/脚本）环境：已有成品则跳过，否则自动续传
            if os.path.exists(output):
                print(f"⏭ 已存在，跳过：{output}（加 -y 可强制覆盖）")
                continue
            restart = False

        if not download_one(url, headers, output, args.workers,
                            args.quality, restart):
            failed += 1

    print("\n" + "=" * 60)
    if failed:
        print(f"⚠️ 完成，但有 {failed} 个下载失败")
        return 1
    print("✅ 全部完成")
    return 0


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        prog=os.path.basename(sys.argv[0]),
        description="M3U8 → MP4 下载工具：并发分片下载、断点续传、支持请求头。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "示例：\n"
            "  python3 m3u8_downloader.py https://example.com/a.m3u8 -o 下载 -n 视频名\n"
            "  python3 m3u8_downloader.py -f 列表.txt --referer https://example.com -w 32\n"
            "  python3 m3u8_downloader.py --list-variants https://example.com/master.m3u8\n"
            "  直接运行（不带参数）进入交互模式\n"
        ),
    )
    parser.add_argument("urls", nargs="*", help="M3U8 链接（可多个，依次下载）")
    parser.add_argument("-f", "--file", help="URL 列表文件，每行一个（# 开头为注释）")
    parser.add_argument("-o", "--output-dir", default=".",
                        help="输出目录（默认当前目录）")
    parser.add_argument("-n", "--name",
                        help="输出文件名（不含扩展名，仅单个 URL 时生效）")
    parser.add_argument("--ua", help="User-Agent")
    parser.add_argument("--referer", help="Referer")
    parser.add_argument("--cookie", help="Cookie")
    parser.add_argument("--header", action="append", default=[],
                        metavar="名称: 值", help="额外请求头，可多次指定")
    parser.add_argument("-w", "--workers", type=int, default=DEFAULT_WORKERS,
                        help=f"并发下载分片数（默认 {DEFAULT_WORKERS}）")
    parser.add_argument("-y", "--force", action="store_true",
                        help="已存在同名文件时直接覆盖，不询问")
    parser.add_argument("-q", "--quality",
                        help="master playlist 清晰度：best / lowest / 序号")
    parser.add_argument("--list-variants", action="store_true",
                        help="仅列出链接的清晰度后退出")
    parser.add_argument("--version", action="version",
                        version=f"%(prog)s {VERSION}")
    args = parser.parse_args(argv)
    if args.workers < 1:
        parser.error("-w/--workers 必须 ≥ 1")
    return args


def main():
    check_deps()
    check_ffmpeg()
    args = parse_args()

    headers = build_headers(args)

    urls = list(args.urls)
    if args.file:
        try:
            with open(args.file, encoding="utf-8") as f:
                for line in f:
                    s = line.strip()
                    if s and not s.startswith("#"):
                        urls.append(s)
        except OSError as e:
            print(f"❌ 无法读取列表文件：{e}")
            return 1

    if args.list_variants:
        if not urls:
            print("❌ --list-variants 需要提供一个 URL")
            return 1
        list_variants_cmd(urls[0], headers)
        return 0

    if not urls:
        interactive_mode()
        return 0

    return run_cli(args, urls, headers)


if __name__ == "__main__":
    sys.exit(main())
