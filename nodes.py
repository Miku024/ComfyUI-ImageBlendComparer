import hashlib
import json
import os

import numpy as np
import torch
from PIL import Image

import folder_paths

# ---------------------------------------------------------------- 混合模式表
# key 与 CSS mix-blend-mode / Canvas globalCompositeOperation 保持一致，
# 前端可以直接复用这个名字做实时预览。
BLEND_MODE_LABELS = {
    "normal": "正常 normal",
    "multiply": "正片叠底 multiply",
    "screen": "滤色 screen",
    "overlay": "叠加 overlay",
    "darken": "变暗 darken",
    "lighten": "变亮 lighten",
    "color-dodge": "颜色减淡 color-dodge",
    "color-burn": "颜色加深 color-burn",
    "hard-light": "强光 hard-light",
    "soft-light": "柔光 soft-light",
    "difference": "差值 difference",
    "exclusion": "排除 exclusion",
    "add": "相加 add",
    "subtract": "相减 subtract",
    "hue": "色相 hue",
    "saturation": "饱和度 saturation",
    "color": "颜色 color",
    "luminosity": "明度 luminosity",
}

BLEND_MODES = tuple(BLEND_MODE_LABELS.values())
LABEL_TO_KEY = {v: k for k, v in BLEND_MODE_LABELS.items()}

# output_lines 是历史遗留的占位参数（不再影响结果），但它的值会跟着 prompt 一起提交，
# 所以用稳定的机器值而不是中文标签 —— 中文标签只适合显示，不适合当协议。
# 旧工作流里存的是中文，由前端在加载时换成机器值（见 web/blend_comparer.js 的 normOutputLines）。
OUTPUT_MODES = ("with_lines", "hidden_lines")

_EPS = 1e-8


# ---------------------------------------------------------------- 非分离混合
# 和浏览器 canvas / CSS mix-blend-mode 用的是同一套 W3C 公式
# （https://www.w3.org/TR/compositing-1/#blendingnonseparable）：
#   Lum(C) = 0.3R + 0.59G + 0.11B，SetLum / SetSat / ClipColor。
# 之前这里用 HSL 近似，hue / saturation / color / luminosity 四个模式和
# 预览（canvas）的结果肉眼可辨 —— 现在两边的公式逐项对齐。
def _lum(c):
    return c[..., 0] * 0.3 + c[..., 1] * 0.59 + c[..., 2] * 0.11


def _clip_color(c):
    l = _lum(c)[..., None]
    n = np.min(c, axis=-1, keepdims=True)
    x = np.max(c, axis=-1, keepdims=True)

    lo = l - n
    lo_ok = lo > _EPS
    c1 = np.where(
        (n < 0.0) & lo_ok, l + (c - l) * (l / np.where(lo_ok, lo, 1.0)), c
    )

    hi = x - l
    hi_ok = hi > _EPS
    c2 = np.where(
        (x > 1.0) & hi_ok,
        l + (c1 - l) * ((1.0 - l) / np.where(hi_ok, hi, 1.0)),
        c1,
    )
    return np.clip(c2, 0.0, 1.0)


def _set_lum(c, l):
    return _clip_color(c + (l - _lum(c))[..., None])


def _sat(c):
    return np.max(c, axis=-1) - np.min(c, axis=-1)


def _set_sat(c, s):
    """把 c 的最大/最小通道拉到 s / 0，中间通道按比例缩放。"""
    mn = np.min(c, axis=-1, keepdims=True)
    mx = np.max(c, axis=-1, keepdims=True)
    rng = mx - mn
    ok = rng > _EPS
    scale = np.where(ok, s[..., None] / np.where(ok, rng, 1.0), 0.0)
    return np.clip((c - mn) * scale, 0.0, 1.0)


# ---------------------------------------------------------------- 混合公式
def _blend(a, b, mode):
    """返回 B 覆盖在 A 上、完全不透明时的混合结果（float32, 0~1）。"""
    if mode == "normal":
        return b
    if mode == "multiply":
        return a * b
    if mode == "screen":
        return 1.0 - (1.0 - a) * (1.0 - b)
    if mode == "overlay":
        return np.where(a <= 0.5, 2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b))
    if mode == "darken":
        return np.minimum(a, b)
    if mode == "lighten":
        return np.maximum(a, b)
    if mode == "color-dodge":
        den = np.maximum(1.0 - b, _EPS)
        return np.where(a <= 0.0, 0.0,
                        np.where(b >= 1.0, 1.0, np.minimum(1.0, a / den)))
    if mode == "color-burn":
        den = np.maximum(b, _EPS)
        return np.where(a >= 1.0, 1.0,
                        np.where(b <= 0.0, 0.0, 1.0 - np.minimum(1.0, (1.0 - a) / den)))
    if mode == "hard-light":
        return np.where(b <= 0.5, 2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b))
    if mode == "soft-light":
        d = np.where(a <= 0.25, ((16.0 * a - 12.0) * a + 4.0) * a, np.sqrt(np.maximum(a, 0.0)))
        return np.where(b <= 0.5,
                        a - (1.0 - 2.0 * b) * a * (1.0 - a),
                        a + (2.0 * b - 1.0) * (d - a))
    if mode == "difference":
        return np.abs(a - b)
    if mode == "exclusion":
        return a + b - 2.0 * a * b
    if mode == "add":
        return np.clip(a + b, 0.0, 1.0)
    if mode == "subtract":
        return np.clip(a - b, 0.0, 1.0)
    # 非分离模式：Cs = 上层 B，Cb = 底层 A（和 CSS 的 source / backdrop 一致）
    if mode == "hue":
        return _set_lum(_set_sat(b, _sat(a)), _lum(a))
    if mode == "saturation":
        return _set_lum(_set_sat(a, _sat(b)), _lum(a))
    if mode == "color":
        return _set_lum(b, _lum(a))
    if mode == "luminosity":
        return _set_lum(a, _lum(b))
    return b


# ---------------------------------------------------------------- 张量工具
def _fit(t, h, w):
    if int(t.shape[1]) == h and int(t.shape[2]) == w:
        return t
    x = t.permute(0, 3, 1, 2)
    x = torch.nn.functional.interpolate(
        x, size=(h, w), mode="bilinear", align_corners=False, antialias=True
    )
    return x.permute(0, 2, 3, 1)


def _match_batch(t, n):
    if int(t.shape[0]) == n:
        return t
    idx = torch.arange(n, device=t.device) % int(t.shape[0])
    return t[idx]


def _save_preview(t, prefix):
    arr = np.clip(t.detach().cpu().numpy(), 0.0, 1.0)[..., :3]
    # 单通道的 IMAGE（灰度 / 蒙版当图用）在这里会留下 HxWx1，PIL 的 fromarray
    # 只认 HxW / HxWx3 / HxWx4，直接抛 "Cannot handle this data type"。
    # blend 主路径在下面已经处理过 C==1，这里补上，两边保持一致。
    if arr.shape[-1] == 1:
        arr = np.repeat(arr, 3, axis=-1)
    elif arr.shape[-1] != 3:
        arr = np.repeat(arr[..., :1], 3, axis=-1)
    u8 = (arr * 255.0 + 0.5).astype(np.uint8)
    img = Image.fromarray(u8)   # u8 本来就是 HxWx3，不用再指定 mode

    tag = hashlib.md5(u8.tobytes()).hexdigest()[:16]
    filename = f"ibc_{prefix}_{tag}.png"

    temp_dir = folder_paths.get_temp_directory()
    os.makedirs(temp_dir, exist_ok=True)
    path = os.path.join(temp_dir, filename)
    if not os.path.exists(path):
        img.save(path, compress_level=1)

    return {"filename": filename, "subfolder": "", "type": "temp"}


# ---------------------------------------------------------------- 分割线
# 每条线 = 一个半平面：{x, ang}
#   x   —— 线沿法线方向相对画面中心的偏移，(x - 0.5) * 图宽 = 中心到线的距离
#   ang —— 相对竖直方向的旋转角度（度），可以任意转，没有 90° 奇点
# 画面被奇数条线覆盖的地方显示 B，偶数条（含 0）显示 A，和前端预览完全一致。
def _parse_lines(lines_json):
    """解析前端传来的分割线 JSON；任何脏数据都直接跳过，不抛异常。"""
    if not lines_json:
        return []

    try:
        raw = json.loads(lines_json)
    except (ValueError, TypeError):
        return []
    if not isinstance(raw, list):
        return []

    out = []
    for it in raw:
        if isinstance(it, dict):
            try:
                x = float(it["x"])
                a = float(it.get("ang", 0) or 0)
            except (KeyError, TypeError, ValueError):
                continue
        elif isinstance(it, (int, float)) and not isinstance(it, bool):
            x, a = float(it), 0.0     # 兼容只存了竖线位置的旧数据
        else:
            continue
        if not (np.isfinite(x) and np.isfinite(a)):
            continue
        # 和前端 xThroughPoint 的夹取范围一致：超出这个范围的线整条都在画面外，
        # 会让整幅图退化成「全是 B」或「全是 A」，看起来像节点坏了
        x = min(5.0, max(-4.0, x))
        out.append((x, a))
    return out


def _split_parity(lines, h, w):
    """返回 (h, w) 的 bool 数组：True = 落在奇数条线下（该像素显示 B）。

    像素中心取 i + 0.5（canvas 里第 i 个像素覆盖 [i, i+1)，中心就是 i+0.5），
    之前用整数坐标相当于整体偏了半格，近竖直 / 近水平的线会整列错 1px。
    按行分块计算，避免为 4K 图各开一张 float64 全图数组。
    """
    parity = np.zeros((h, w), dtype=bool)
    if not lines:
        return parity

    xs = np.arange(w, dtype=np.float64) + 0.5
    ys = np.arange(h, dtype=np.float64) + 0.5
    step = max(1, min(h, int(4_000_000 // max(1, w))))  # 一块约 4M 个采样点

    for x, ang in lines:
        A = np.deg2rad(ang)
        nx, ny = float(np.cos(A)), float(-np.sin(A))   # 单位法线
        s0 = (x - 0.5) * w                             # p0 = 中心 + n * s0
        p0x = w / 2.0 + nx * s0
        p0y = h / 2.0 + ny * s0
        dx = xs - p0x
        for y0 in range(0, h, step):
            y1 = min(h, y0 + step)
            s = dx[None, :] * nx + (ys[y0:y1, None] - p0y) * ny
            parity[y0:y1] ^= s > 0                     # +n 半平面 → 翻转一次

    return parity


def _apply_split(out, arr_a, lines, parity=None):
    """按分割线切段：偶数段 A 原图，奇数段是混合结果（和预览里看到的完全一致）。

    parity 可以由调用方算一次复用（同一批图 h/w 相同、线也相同，
    逐帧重算等于把整幅图的半平面判定做 N 遍，纯浪费）。
    """
    if not lines:
        # 没有线 → 整幅都是混合结果，不切。
        # 但必须复制一份：直接返回 out 会让 image / segmented 两个输出
        # 指向同一块 numpy 内存（两个 tensor 互为别名，下游原地改一个另一个也变）。
        return out.copy()

    h, w = int(out.shape[1]), int(out.shape[2])
    if parity is None:
        parity = _split_parity(lines, h, w)
    return np.where(parity[None, :, :, None], out, arr_a)


# ---------------------------------------------------------------- 节点
class ImageBlendComparer:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image_a": ("IMAGE", {"tooltip": "Base image. Even segments of the preview and of the segmented output show this one."}),
                "image_b": ("IMAGE", {"tooltip": "Overlay image, blended onto image_a by blend_factor / blend_mode."}),
                "blend_factor": ("FLOAT", {
                    "default": 0.5, "min": 0.0, "max": 1.0, "step": 0.01, "display": "slider",
                    "tooltip": "Blend strength 0~1. Takes effect in the preview immediately, no queue needed.",
                }),
                "blend_mode": (list(BLEND_MODES), {
                    "default": "正片叠底 multiply",
                    "tooltip": "Blend formula. Add / subtract have no CSS equivalent and are emulated in the preview.",
                }),
                # 前端分割线数据的传输通道（JSON），节点上折叠成 0 高度，不显示这一行
                "split_lines": ("STRING", {
                    "default": "[]", "multiline": False,
                    "tooltip": "Divider lines as JSON, written by the node UI. Not meant to be edited by hand.",
                }),
                # 旧工作流的兼容参数：第二个输出口现在是固定的，这个值不再参与运算，
                # 只保留它在 widgets_values 里的位置，免得老工作流的控件顺序整体错位。
                # 值用机器值；老工作流里的中文由前端加载时升级。
                "output_lines": (list(OUTPUT_MODES), {
                    "default": "with_lines",
                    "tooltip": "Deprecated. Kept only so old workflows keep their widget order; it no longer changes the result.",
                }),
                # 节点内保存按钮用的文件名 / 路径，规则和「保存图像」节点一致：
                #   ComfyUI            -> <output>/ComfyUI_00001_.png
                #   sub/dir/name       -> <output>/sub/dir/name_00001_.png
                #   D:/pics/name       -> 拒绝（只允许写在 output 目录里）
                #   支持 %width% %height% %year% %month% %day% %hour% %minute% %second%
                "filename_prefix": ("STRING", {
                    "default": "ComfyUI", "multiline": False,
                    "tooltip": "Save name/path for the node's save buttons, same rules as Save Image: relative to the output folder only. Supports %width% %height% and %year% %month% %day% %hour% %minute% %second%.",
                }),
            }
        }

    RETURN_TYPES = ("IMAGE", "IMAGE")
    RETURN_NAMES = ("image", "segmented")
    OUTPUT_TOOLTIPS = (
        "The whole blended image: image_a mixed with image_b by blend_factor / blend_mode.",
        "Same blend, split by the divider lines: even segments show image_a, odd segments show the blend.",
    )
    SEARCH_ALIASES = [
        "fufu", "image compare", "compare", "before after", "blend", "mix", "blend modes",
        "图像对比", "对比", "混合",
    ]
    FUNCTION = "blend"
    OUTPUT_NODE = True
    CATEGORY = "image/blend"

    # 基准语言用英文；中文在 locales/zh/nodeDefs.json 里，跟随前端语言设置切换
    DESCRIPTION = (
        "Two outputs of the same blend:\n"
        "1) image     -- the full blended image (A and B mixed by blend_factor / blend_mode);\n"
        "2) segmented -- split by the divider lines: even segments show A, odd segments show the blend,\n"
        "                exactly as previewed.\n"
        "blend_factor / blend_mode update live in the preview; both outputs and the saved PNG share one\n"
        "set of formulas.\n"
        "Compare: move the mouse over the preview and the divider follows the cursor; click to pin it;\n"
        "it stays after the cursor leaves.\n"
        "Edit lines pins any number of dividers: the wheel rotates the floating line, click pins it,\n"
        "click an existing line to delete it; on exit choose save / discard / clear.\n"
        "The two buttons at the bottom write the canvas straight to disk, no Queue needed:\n"
        "  - Save blend -- pure blend result;\n"
        "  - Save split -- segmented result with the divider lines drawn on top.\n"
        "The save location comes from filename_prefix, same rules as the Save Image node:\n"
        "  ComfyUI        -> output/ComfyUI_00001_.png;\n"
        "  sub/name       -> output/sub/name_00001_.png;\n"
        "  absolute paths and paths escaping output are rejected.\n"
        "The node is freely resizable: the preview follows the node size, B's resolution is shown at the bottom."
    )

    def blend(self, image_a, image_b, blend_factor, blend_mode,
              split_lines="[]", output_lines="with_lines", **kwargs):
        # **kwargs 兜住前端可能多塞的界面控件值（例如「编辑分割线」按钮），
        # 免得旧版前端不支持 options.serialize=false 时直接 TypeError。
        # output_lines 只是为了老工作流的控件位置兼容，值本身不再影响结果。
        key = LABEL_TO_KEY.get(blend_mode, "normal")
        alpha = float(min(1.0, max(0.0, float(blend_factor))))
        lines = _parse_lines(split_lines)

        h, w = int(image_a.shape[1]), int(image_a.shape[2])
        b = _fit(image_b, h, w)

        n = max(int(image_a.shape[0]), int(b.shape[0]))
        a = _match_batch(image_a, n)
        b = _match_batch(b, n)

        # 半平面判定只跟 h / w / 线有关，整批共用一份，别逐帧重算
        parity = _split_parity(lines, h, w) if lines else None

        # 逐帧处理：整批一次性转成 float32 numpy，4K × N 张光输入数组就是
        # N × 200MB 起，blend 内部还有若干同尺寸临时数组。改成先按帧算、写进
        # 预分配的输出缓冲，峰值只跟单帧大小有关；结果与整批算法逐位相同
        # （全是逐元素运算，没有跨帧耦合）。
        full = np.empty((n, h, w, 3), dtype=np.float32)
        seg = np.empty((n, h, w, 3), dtype=np.float32)

        for i in range(n):
            arr_a = a[i:i + 1, ..., :3].to(torch.float32).cpu().numpy()
            arr_b = b[i:i + 1, ..., :3].to(torch.float32).cpu().numpy()
            if arr_a.shape[-1] == 1:
                arr_a = np.repeat(arr_a, 3, axis=-1)
            if arr_b.shape[-1] == 1:
                arr_b = np.repeat(arr_b, 3, axis=-1)

            blended = _blend(arr_a, arr_b, key)
            frame = np.clip(arr_a * (1.0 - alpha) + blended * alpha, 0.0, 1.0)
            full[i] = frame[0]
            seg[i] = _apply_split(frame, arr_a, lines, parity)[0]

        full_t = torch.from_numpy(full).to(dtype=a.dtype, device=a.device)
        seg_t = torch.from_numpy(seg).to(dtype=a.dtype, device=a.device)

        ui = {
            "a_image": [_save_preview(a[0], "a")],
            "b_image": [_save_preview(b[0], "b")],
        }
        return {"ui": ui, "result": (full_t, seg_t)}


# ---------------------------------------------------------------- 仅查看版
class ImageBlendComparerViewer(ImageBlendComparer):
    """「图像混合对比（仅查看）」：同一个混合，但只有 image 一个输出。

    和主节点的差别只有三处，都只做减法：
      1) 没有 segmented 输出 —— 没有下游要切段图；
      2) 没有「保存混合分割图像」按钮 —— 前端只画一个保存按钮；
      3) 没有分割线对比，也没有「编辑分割线」—— 预览就是整幅混合结果。
    调透明度可以用滑轨那一行，也可以把光标放在图片外侧的窄留白上滚，视线不用离开图片
    （宽度默认 5 像素，存在 node.properties.wheel_band_px，可按像素改，0 = 关闭）；
    图片内部的滚轮仍然归画布缩放。
    混合公式和预览链路与主节点共用同一份实现，结果逐位一致（有测试对比过）。
    """

    @classmethod
    def INPUT_TYPES(cls):
        # 输入和主节点保持一致：split_lines / output_lines / filename_prefix 在
        # 这边也不参与运算（前两个只为前端控件顺序和按钮留位置），
        # 保持同样的输入名，前端那套代码就不用为这边分叉。
        return ImageBlendComparer.INPUT_TYPES()

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("image",)
    OUTPUT_TOOLTIPS = (
        "The whole blended image: image_a mixed with image_b by blend_factor / blend_mode.",
    )
    SEARCH_ALIASES = [
        "fufu", "image compare", "compare", "before after", "blend", "mix", "blend modes",
        "图像对比", "对比", "混合", "仅查看",
    ]

    # 基准语言用英文；中文在 locales/zh/nodeDefs.json 里
    DESCRIPTION = (
        "View-only version of Image Blend Comparer: same live preview and the same blend maths,\n"
        "with just one output and one save button.\n"
        "1) output      -- image: the full blended image (A and B mixed by blend_factor / blend_mode);\n"
        "                  there is no segmented output here.\n"
        "blend_factor / blend_mode update live in the preview, no queue needed.\n"
        "Blend strength: scroll over the blend_factor slider row, or over the thin margin just\n"
        "outside the image (5px by default; node property wheel_band_px, 0 disables it).\n"
        "One button at the bottom writes the blended canvas straight to disk, no Queue needed.\n"
        "The save location comes from filename_prefix, same rules as the Save Image node:\n"
        "  ComfyUI        -> output/ComfyUI_00001_.png;\n"
        "  sub/name       -> output/sub/name_00001_.png;\n"
        "  absolute paths and paths escaping output are rejected.\n"
        "The node is freely resizable: the preview follows the node size, B's resolution is shown at the bottom."
    )

    def blend(self, image_a, image_b, blend_factor, blend_mode,
              split_lines="[]", output_lines="with_lines", **kwargs):
        # split_lines / output_lines 只是为前端控件顺序留的参数，这里不参与计算
        # （没有 segmented 输出，切段没有意义）。其余每一步都和主节点完全相同。
        key = LABEL_TO_KEY.get(blend_mode, "normal")
        alpha = float(min(1.0, max(0.0, float(blend_factor))))

        h, w = int(image_a.shape[1]), int(image_a.shape[2])
        b = _fit(image_b, h, w)

        n = max(int(image_a.shape[0]), int(b.shape[0]))
        a = _match_batch(image_a, n)
        b = _match_batch(b, n)

        # 只分配混合结果这一块缓冲：主节点还有一个等大的 seg，这里不需要
        full = np.empty((n, h, w, 3), dtype=np.float32)

        for i in range(n):
            arr_a = a[i:i + 1, ..., :3].to(torch.float32).cpu().numpy()
            arr_b = b[i:i + 1, ..., :3].to(torch.float32).cpu().numpy()
            if arr_a.shape[-1] == 1:
                arr_a = np.repeat(arr_a, 3, axis=-1)
            if arr_b.shape[-1] == 1:
                arr_b = np.repeat(arr_b, 3, axis=-1)

            blended = _blend(arr_a, arr_b, key)
            full[i] = np.clip(arr_a * (1.0 - alpha) + blended * alpha, 0.0, 1.0)[0]

        full_t = torch.from_numpy(full).to(dtype=a.dtype, device=a.device)

        ui = {
            "a_image": [_save_preview(a[0], "a")],
            "b_image": [_save_preview(b[0], "b")],
        }
        return {"ui": ui, "result": (full_t,)}
