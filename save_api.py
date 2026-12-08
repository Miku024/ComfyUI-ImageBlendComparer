"""节点内「保存」按钮的后端落盘接口。

前端把按原图分辨率重新合成的 PNG **二进制**直接 POST 过来
（`Content-Type: image/png`，保存路径走 `?prefix=...`），这里直接写磁盘，
不走 Queue、不走执行图，所以点一下按钮 output 目录里立刻就有文件。

要点：
- 请求体是流式读的（`request.content.iter_chunked`），不经过 aiohttp 的
  `_client_max_size`，所以不用为了大图去改全局上限；
- 解码 / 编码 / 写盘全部丢到线程池（`run_in_executor`），
  不会卡住 ComfyUI 的事件循环（WebSocket 进度条、其他请求）；
- 编号用 `open(path, "xb")` 原子占位，两个 tab 同时点保存也不会互相覆盖。
"""

import asyncio
import base64
import io
import os
import re
import tempfile
import threading

from PIL import Image

import folder_paths

try:
    from server import PromptServer
except Exception:  # 脱离 ComfyUI 时（例如单独 import 测试）静默跳过
    PromptServer = None


_LOADED = False

# 文件名里不能出现的字符（Windows 下最严格，按它来）
_BAD_CHARS = re.compile(r'[<>:"|?*\x00-\x1f]')

# 同一进程内串行化「找编号 + 占位」，跨进程靠 O_EXCL 兜底
_WRITE_LOCK = threading.Lock()

# 二进制通道每块读多少字节
_CHUNK = 256 * 1024

# 超过这个体积（解压后的内存图）就直接报错，避免把机器拖垮
_MAX_PIXELS = 200_000_000


def _parse_prefix(prefix):
    """把 filename_prefix 拆成 (目录, 文件名主干)。

    - "ComfyUI"            -> <output>/ComfyUI
    - "sub/dir/name"       -> <output>/sub/dir/name
    - "D:/pics/name"       -> D:/pics/name      （绝对路径直接用，参数与保存节点一致）
    """
    raw = str(prefix or "").strip().replace("\\", "/").rstrip("/")
    if not raw:
        raw = "ComfyUI"

    if os.path.isabs(raw):
        folder = os.path.dirname(raw)
        name = os.path.basename(raw)
        if not folder:
            folder = os.path.abspath(os.sep)
    else:
        base = folder_paths.get_output_directory()
        head = os.path.dirname(raw)
        folder = os.path.join(base, head) if head else base
        name = os.path.basename(raw)

    name = _BAD_CHARS.sub("_", name or "").strip() or "ComfyUI"
    return folder, name


def _next_counter(folder, name):
    """扫描目录里已有的 name_00001_ 序列，接在后面继续编号。"""
    pattern = re.compile(
        r"^" + re.escape(name) + r"_(\d+)_?\.(png|jpg|jpeg|webp)$", re.IGNORECASE
    )
    top = 0
    try:
        for fn in os.listdir(folder):
            m = pattern.match(fn)
            if m:
                top = max(top, int(m.group(1)))
    except OSError:
        pass
    return top + 1


def _write_unique(folder, name, payload):
    """原子写：先 O_EXCL 占住文件名，再写内容，绝不覆盖已有文件。"""
    counter = _next_counter(folder, name)
    while True:
        filename = f"{name}_{counter:05d}_.png"
        path = os.path.join(folder, filename)
        try:
            fh = open(path, "xb")       # 已存在就抛 FileExistsError
        except FileExistsError:
            counter += 1
            continue
        try:
            with fh:
                fh.write(payload)
        except Exception:
            try:
                os.unlink(path)
            except OSError:
                pass
            raise
        return path, filename


def _encode_png(raw):
    """校验收到的图片；已经是 PNG 就原样落盘（省一次重编码）。

    报错信息统一用英文：前端会把它们拼在「保存失败：」/「Save failed:」后面，
    前缀已经是本地化的，这里保持技术性的中性文本。
    """
    try:
        img = Image.open(io.BytesIO(raw))
    except Image.DecompressionBombError as exc:   # 超过 PIL 自己的硬上限
        raise ValueError("image too large to decode") from exc

    w, h = img.size
    # 先看尺寸再 load()：load() 会把整张图解进内存，走到那里再判就等于没防住
    if w * h > _MAX_PIXELS:
        raise ValueError(f"image too large: {w}x{h}")

    img.load()          # 先把数据读出来，后面 close 掉 BytesIO 也不影响
    if img.format == "PNG" and img.mode in ("RGB", "RGBA"):
        return raw
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="PNG", compress_level=4)
    return buf.getvalue()


def save_image(raw, prefix="ComfyUI"):
    """同步落盘：raw 是图片原始字节（PNG / JPEG 都行）。"""
    if not raw:
        raise ValueError("empty image payload")

    payload = _encode_png(raw)
    folder, name = _parse_prefix(prefix)
    os.makedirs(folder, exist_ok=True)

    with _WRITE_LOCK:
        path, filename = _write_unique(folder, name, payload)

    return {
        "ok": True,
        "path": os.path.abspath(path),
        "folder": os.path.abspath(folder),
        "filename": filename,
    }


def save_data_url(data_url, prefix="ComfyUI"):
    """旧版（JSON + base64）通道，保留给缓存里的老前端。"""
    if not isinstance(data_url, str) or not data_url:
        raise ValueError("empty image payload")

    if data_url.startswith("data:"):
        if "," not in data_url:
            raise ValueError("malformed data URL")
        b64 = data_url.split(",", 1)[1]
    else:
        b64 = data_url

    return save_image(base64.b64decode(b64), prefix)


async def _read_body_async(request):
    """流式读请求体，边读边写临时文件。"""
    tmp = tempfile.NamedTemporaryFile(prefix="ibc_", suffix=".img", delete=False)
    try:
        async for chunk in request.content.iter_chunked(_CHUNK):
            tmp.write(chunk)          # 写本地临时文件，OS 缓存吸收，很快
        tmp.close()
        return tmp.name
    except Exception:
        tmp.close()
        try:
            os.unlink(tmp.name)
        except OSError:
            pass
        raise


def register():
    """把 /ibc/save 挂到 ComfyUI 的 aiohttp 应用上（只挂一次）。"""
    global _LOADED
    if _LOADED:
        return
    if PromptServer is None or not getattr(PromptServer, "instance", None):
        print("[IBC] /ibc/save not registered: PromptServer is not ready, the save buttons will not work")
        return

    instance = PromptServer.instance
    app = getattr(instance, "app", None)
    if app is None:
        print("[IBC] /ibc/save not registered: aiohttp app not found")
        return

    _LOADED = True

    # 二进制通道是流式读的，不吃 _client_max_size，所以这里只在旧的 JSON 通道
    # 明显不够用时才抬高，且不动用户用 --max-upload-size 配的更大值。
    try:
        cur = int(getattr(app, "_client_max_size", 0) or 0)
        if cur < 24 * 1024 * 1024:
            app._client_max_size = 24 * 1024 * 1024
    except Exception:
        pass

    from aiohttp import web

    def _run_sync(fn, *args):
        """把阻塞的落盘动作丢到线程池，别卡事件循环。"""
        return asyncio.get_running_loop().run_in_executor(None, fn, *args)

    @instance.routes.post("/ibc/save")
    async def _ibc_save(request):
        prefix = request.query.get("prefix") or None
        ctype = (request.headers.get("Content-Type") or "").lower()

        # ---------- 新通道：请求体就是图片二进制 ----------
        if ctype.startswith("image/"):
            tmp_path = None
            try:
                tmp_path = await _read_body_async(request)

                def _work():
                    with open(tmp_path, "rb") as fh:
                        raw = fh.read()
                    return save_image(raw, prefix)

                result = await _run_sync(_work)
            except Exception as exc:
                return web.json_response(
                    {"ok": False, "error": f"{type(exc).__name__}: {exc}"}, status=500
                )
            finally:
                if tmp_path:
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass
            return web.json_response(result)

        # ---------- 旧通道：JSON + dataURL（兼容缓存里的老前端） ----------
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"ok": False, "error": "invalid request body"}, status=400)

        try:
            image = body.get("image")
            result = await _run_sync(
                save_data_url, image, body.get("filename_prefix") or prefix
            )
        except Exception as exc:
            return web.json_response(
                {"ok": False, "error": f"{type(exc).__name__}: {exc}"}, status=500
            )
        return web.json_response(result)
