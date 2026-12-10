"""节点内「保存」按钮的后端落盘接口。

前端把按原图分辨率重新合成的 PNG **二进制**直接 POST 过来
（`Content-Type: image/png`，保存路径走 `?prefix=...`），这里直接写磁盘，
不走 Queue、不走执行图，所以点一下按钮 output 目录里立刻就有文件。

要点：
- 请求体是流式读的（`request.content.iter_chunked`），不经过 aiohttp 的
  `_client_max_size`，所以不用为了大图去改全局上限；
- 解码 / 编码 / 写盘全部丢到线程池（`run_in_executor`），
  不会卡住 ComfyUI 的事件循环（WebSocket 进度条、其他请求）；
- 编号用 `open(path, "xb")` 原子占位，两个 tab 同时点保存也不会互相覆盖；
- 路径完全交给 `folder_paths.get_save_image_path()`，也就是「保存图像」节点那一套规则
  （%width% 之类的展开、越界拦截、编号扫描）。**只允许写在 output 目录里**，
  绝对路径和 UNC 路径一律拒绝，和官方 SaveImage 一致；
- 保存前前端会先 POST 一次 `/ibc/meta` 把 workflow 交上来，落盘时写进 PNG
  的文本块，存出来的图拖回 ComfyUI 能还原整张图（和官方 SaveImage 一致）。
"""

import asyncio
import base64
import io
import json
import logging
import os
import re
import tempfile
import threading
import time

from PIL import Image
from PIL.PngImagePlugin import PngInfo

import folder_paths

try:
    from server import PromptServer
except Exception:  # 脱离 ComfyUI 时（例如单独 import 测试）静默跳过
    PromptServer = None


_LOG = logging.getLogger(__name__)

_LOADED = False

# 文件名里不能出现的字符（Windows 下最严格，按它来）
_BAD_CHARS = re.compile(r'[<>:"|?*\x00-\x1f]')

# 同一进程内串行化「找编号 + 占位」，跨进程靠 O_EXCL 兜底
_WRITE_LOCK = threading.Lock()

# 二进制通道每块读多少字节
_CHUNK = 256 * 1024

# 单个请求体上限。流式读虽然绕过了 aiohttp 的 _client_max_size，
# 但也意味着没有别的地方兜底了：不设上限，一个乱发的请求就能把磁盘写满。
# 注意：落盘前整个文件还是会读回内存交给 PIL，所以这是「磁盘 + 内存」的双重上限，
# 不要指望靠它省内存。
_MAX_BYTES = 256 * 1024 * 1024

# 解压后的像素数上限。必须留在 PIL 自己的硬上限以内 ——
# PIL 默认 MAX_IMAGE_PIXELS = 89.5M，超过给 DecompressionBombWarning，
# 超过它的 2 倍（约 179M）直接抛 DecompressionBombError。定在 120M 是为了
# 「先由我们给出统一的报错」，而不是让 PIL 先炸、报错信息还不一致。
# 120M ≈ 12000×10000，解成 RGBA 约 480MB，已经是能接受的边界。
_MAX_PIXELS = 120_000_000

# 保存附带的 workflow 走「先 POST /ibc/meta 换 token，再带着 token 发图」两小步：
# 图片通道保持纯二进制流式，不必为了塞几十 KB 的 JSON 改成 multipart。
# 只留最近几次，取用即删，超时作废（用户点了保存又去干别的，回来再点也无所谓）。
_META_TTL = 120.0
_META_MAX = 8
_META = {}
_META_LOCK = threading.Lock()

# 注册失败（PromptServer 还没起来）时的重试：不能就这么放弃，
# 否则节点内保存按钮会永久失效、且界面上没有任何提示。
_RETRY_DELAYS = (0.2, 0.5, 1.0, 2.0, 4.0)   # 累计约 7.7s
_RETRY = {"running": False, "exhausted": False}
_RETRY_LOCK = threading.Lock()


class PayloadTooLarge(Exception):
    pass


class PrefixRejected(Exception):
    """filename_prefix 指向了 output 目录之外。"""
    pass


# 绝对路径 / UNC 路径的字面特征。官方 get_save_image_path 里的 is_within_directory
# 同样会拦，但它先 realpath 再比对；对 \\host\share 这种路径，realpath 可能真的去连一次
# SMB，等于把本机 NTLM 凭据送出去。所以这里按字面先判掉，压根不交给它。
_ABS_PREFIX = re.compile(r"^(?:[A-Za-z]:|/)")


def _store_meta(token, meta):
    if not token or not isinstance(meta, dict):
        return False
    now = time.time()
    with _META_LOCK:
        for key in [k for k, (ts, _v) in _META.items() if now - ts > _META_TTL]:
            _META.pop(key, None)
        _META[token] = (now, meta)
        while len(_META) > _META_MAX:
            _META.pop(next(iter(_META)), None)
    return True


def _take_meta(token):
    if not token:
        return None
    with _META_LOCK:
        item = _META.pop(token, None)
    if not item:
        return None
    ts, meta = item
    if time.time() - ts > _META_TTL:
        return None
    return meta


def _norm_prefix(prefix):
    """统一成「正斜杠、无尾斜杠」，空值兜底成 ComfyUI。"""
    raw = str(prefix or "").strip().replace("\\", "/").rstrip("/")
    return raw or "ComfyUI"


def _reject_absolute(raw):
    """按字面拒掉绝对路径 / UNC 路径（已 normalize 过的 raw）。"""
    if _ABS_PREFIX.match(raw):
        raise PrefixRejected(
            "filename_prefix must stay inside the output directory "
            "(absolute and UNC paths are not allowed)"
        )


def _resolve_target(prefix, image_width=0, image_height=0):
    """把 filename_prefix 解析成 (目录, 文件名主干, 起始编号)。

    - "ComfyUI"            -> <output>/ComfyUI
    - "sub/dir/name"       -> <output>/sub/dir/name
    - "D:/pics/name"       -> 拒绝
    - "//host/share/name"  -> 拒绝

    只允许写在 output 目录里，和官方「保存图像」节点完全一致（官方在
    `folder_paths.get_save_image_path()` 里用 `is_within_directory` 拦越界）。
    路径解析整段交给它：%width% / %height% / %year% ... 的展开、子目录、
    越界拦截、已有编号扫描全都是官方那套规则。
    """
    raw = _norm_prefix(prefix)
    _reject_absolute(raw)

    try:
        folder, name, counter, _subfolder, _base = folder_paths.get_save_image_path(
            raw, folder_paths.get_output_directory(), image_width, image_height
        )
    except Exception as exc:
        raise PrefixRejected(
            "filename_prefix must stay inside the output directory"
        ) from exc

    return folder, _BAD_CHARS.sub("_", name or "").strip() or "ComfyUI", counter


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


def _write_unique(folder, name, payload, start=None):
    """原子写：先 O_EXCL 占住文件名，再写内容，绝不覆盖已有文件。

    start 给了就用它当起点（来自官方 get_save_image_path 的编号扫描），
    没给就自己扫一遍；两种情况下 O_EXCL 的冲突重试都兜得住并发。
    """
    counter = start if isinstance(start, int) and start > 0 else _next_counter(folder, name)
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


def _build_pnginfo(meta):
    """按官方 SaveImage 的规则拼 PNG 文本块（prompt / workflow）。

    workflow 那一块是前端拖回 ComfyUI 时还原整张图用的；prompt 是 API 格式，
    有就一起写。`--disable-metadata` 的时候和官方一样什么都不写。
    """
    if not isinstance(meta, dict):
        return None
    try:
        from comfy.cli_args import args as cli_args
        if getattr(cli_args, "disable_metadata", False):
            return None
    except Exception:
        pass

    info = PngInfo()
    added = False
    for key in ("prompt", "workflow"):
        value = meta.get(key)
        if isinstance(value, (dict, list)):
            info.add_text(key, json.dumps(value))
            added = True
    return info if added else None


def _encode_png(raw, pnginfo=None):
    """校验收到的图片，返回 (PNG 字节, 宽, 高)。

    已经是 PNG 且不需要写元数据时原样返回（省一次重编码）；要嵌 workflow 就只能
    重新编一次，代价是原图分辨率下多一次压缩（4K 大约几百毫秒，在线程池里跑）。

    报错信息统一用英文：前端会把它们拼在「保存失败：」/「Save failed:」后面，
    前缀已经是本地化的，这里保持技术性的中性文本。
    """
    try:
        img = Image.open(io.BytesIO(raw))
    except Image.DecompressionBombError as exc:   # 超过 PIL 自己的硬上限
        raise ValueError("image too large to decode") from exc
    except (OSError, ValueError) as exc:
        # UnidentifiedImageError 是 OSError 的子类：空体 / 截断 / 根本不是图片。
        # 统一成一句人能看懂的话，别把 Python 异常名直接甩到界面上的「保存失败：」后面
        raise ValueError("cannot decode image") from exc

    w, h = img.size
    # 先看尺寸再 load()：load() 会把整张图解进内存，走到那里再判就等于没防住
    if w * h > _MAX_PIXELS:
        raise ValueError(f"image too large: {w}x{h}")

    try:
        img.load()     # 先把数据读出来，后面 close 掉 BytesIO 也不影响
    except OSError as exc:   # 截断 / 非法数据，给前端一个能看懂的原因
        raise ValueError("cannot decode image") from exc
    if pnginfo is None and img.format == "PNG" and img.mode in ("RGB", "RGBA"):
        return raw, w, h
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="PNG", compress_level=4, pnginfo=pnginfo)
    return buf.getvalue(), w, h


def save_image(raw, prefix="ComfyUI", meta=None):
    """同步落盘：raw 是图片原始字节（PNG / JPEG 都行），meta 是附带的 workflow。"""
    if not raw:
        raise ValueError("empty image payload")

    payload, w, h = _encode_png(raw, _build_pnginfo(meta))
    folder, name, counter = _resolve_target(prefix, w, h)
    os.makedirs(folder, exist_ok=True)

    with _WRITE_LOCK:
        path, filename = _write_unique(folder, name, payload, counter)

    # 只回相对 output 的子目录，不回绝对路径：这个值会原样回到浏览器，
    # 没必要把本机的目录结构交出去（前端只用 filename 显示）
    try:
        subfolder = os.path.relpath(folder, folder_paths.get_output_directory())
        subfolder = "" if subfolder == "." else subfolder.replace("\\", "/")
    except (ValueError, OSError):
        subfolder = ""

    return {
        "ok": True,
        "subfolder": subfolder,
        "filename": filename,
        "metadata": bool(meta),
    }


def save_data_url(data_url, prefix="ComfyUI", meta=None):
    """旧版（JSON + base64）通道，保留给缓存里的老前端。"""
    if not isinstance(data_url, str) or not data_url:
        raise ValueError("empty image payload")

    if data_url.startswith("data:"):
        if "," not in data_url:
            raise ValueError("malformed data URL")
        b64 = data_url.split(",", 1)[1]
    else:
        b64 = data_url

    return save_image(base64.b64decode(b64), prefix, meta)


async def _read_body_async(request):
    """流式读请求体，边读边写临时文件；超过 _MAX_BYTES 立刻中止。"""
    tmp = tempfile.NamedTemporaryFile(prefix="ibc_", suffix=".img", delete=False)
    total = 0
    try:
        async for chunk in request.content.iter_chunked(_CHUNK):
            total += len(chunk)
            if total > _MAX_BYTES:
                raise PayloadTooLarge(f"request body over {_MAX_BYTES // (1024 * 1024)}MB")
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


def _is_json(request):
    """请求体必须是 application/json。

    aiohttp 的 `request.json()` 根本不看 Content-Type，而 `text/plain` 属于 CORS 的
    「简单请求」：任意网页不需要预检就能跨站 POST 到 127.0.0.1:8188，往 output 目录里
    写文件。ComfyUI 自己没有 CSRF 防护，所以这两条 JSON 通道必须自己把关 ——
    `application/json` 不在 CORS 安全白名单里，浏览器会先发预检，预检不过就被拦住了。
    """
    ctype = (request.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    return ctype == "application/json"


def _schedule_retry(reason):
    """PromptServer 还没就绪：过一会儿再试，别直接把保存按钮判死刑。

    自定义节点一般在 server 建好之后才加载，所以这条路径主要出现在
    「单独 import 测试」或非常规启动顺序下。留在后台线程里重试，
    成功就正常挂上；几次都失败才打一条明确的日志。
    """
    with _RETRY_LOCK:
        if _RETRY["running"] or _RETRY["exhausted"]:
            return
        _RETRY["running"] = True

    def _worker():
        ok = False
        try:
            for delay in _RETRY_DELAYS:
                time.sleep(delay)
                if _LOADED or register():
                    ok = True
                    return
        except Exception:
            _LOG.exception("[IBC] 重试注册保存接口时出错")
        finally:
            with _RETRY_LOCK:
                _RETRY["running"] = False
                if not ok:
                    _RETRY["exhausted"] = True
                    _LOG.warning(
                        "[IBC] /ibc/save 注册失败（%s），节点内保存按钮不可用；"
                        "节点本身和下游「保存图像」不受影响", reason,
                    )

    threading.Thread(target=_worker, name="ibc-register-retry", daemon=True).start()


def register():
    """把 /ibc/save 和 /ibc/meta 挂到 ComfyUI 的 aiohttp 应用上（只挂一次）。

    返回是否已挂上。两步走：先确认 PromptServer / app 就绪，再真正装路由；
    没就绪就排一次后台重试（见 _schedule_retry），不再静默永久失效。
    """
    global _LOADED
    if _LOADED:
        return True

    if PromptServer is None or not getattr(PromptServer, "instance", None):
        _schedule_retry("PromptServer is not ready")
        return False

    instance = PromptServer.instance
    app = getattr(instance, "app", None)
    if app is None:
        _schedule_retry("aiohttp app not found")
        return False

    try:
        _install(instance, app)
    except Exception:
        # aiohttp 的路由在 server 启动后就冻结了（add_route 会抛 RuntimeError），
        # 这种情况下只能报错，不能再指望重试
        _LOG.exception("[IBC] 保存接口注册失败，节点内保存按钮不可用")
        return False

    _LOADED = True
    return True


def _install(instance, app):
    """真正挂路由：这里只做一件事，成功与否由 register() 决定。"""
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

    @instance.routes.post("/ibc/meta")
    async def _ibc_meta(request):
        """保存前的元数据暂存：前端把 graph.serialize() 交上来，换一个 token。"""
        token = request.query.get("token") or None
        if not token:
            return web.json_response({"ok": False, "error": "missing token"}, status=400)
        if not _is_json(request):
            return web.json_response({"ok": False, "error": "unsupported content type"}, status=415)
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"ok": False, "error": "invalid request body"}, status=400)
        if not _store_meta(token, body):
            return web.json_response({"ok": False, "error": "invalid metadata"}, status=400)
        return web.json_response({"ok": True})

    @instance.routes.post("/ibc/save")
    async def _ibc_save(request):
        prefix = request.query.get("prefix") or None
        ctype = (request.headers.get("Content-Type") or "").lower()

        # ---------- 新通道：请求体就是图片二进制 ----------
        if ctype.startswith("image/"):
            # 先按字面拒掉绝对路径 / UNC：别为了一个注定被拒的请求先落 256MB 临时文件
            try:
                _reject_absolute(_norm_prefix(prefix))
            except PrefixRejected as exc:
                return web.json_response({"ok": False, "error": str(exc)}, status=400)

            # 元数据先取出（取用即删）：老前端不带 wid，拿不到就是 None，
            # 行为和以前完全一样，只是 PNG 里少了 workflow 文本块
            meta = _take_meta(request.query.get("wid"))
            tmp_path = None
            try:
                tmp_path = await _read_body_async(request)

                def _work():
                    with open(tmp_path, "rb") as fh:
                        raw = fh.read()
                    return save_image(raw, prefix, meta)

                result = await _run_sync(_work)
            except PayloadTooLarge as exc:
                return web.json_response({"ok": False, "error": str(exc)}, status=413)
            except PrefixRejected as exc:
                return web.json_response({"ok": False, "error": str(exc)}, status=400)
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
        if not _is_json(request):
            return web.json_response({"ok": False, "error": "unsupported content type"}, status=415)
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"ok": False, "error": "invalid request body"}, status=400)

        try:
            image = body.get("image")
            meta = body.get("meta")
            if not isinstance(meta, dict):
                meta = {k: body.get(k) for k in ("prompt", "workflow") if body.get(k)}
            result = await _run_sync(
                save_data_url, image, body.get("filename_prefix") or prefix, meta
            )
        except PrefixRejected as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)
        except Exception as exc:
            return web.json_response(
                {"ok": False, "error": f"{type(exc).__name__}: {exc}"}, status=500
            )
        return web.json_response(result)
