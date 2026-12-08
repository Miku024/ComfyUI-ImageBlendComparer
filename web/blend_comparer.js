import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const TARGET = "ImageBlendComparer";

const NODE_W = 340;
const NODE_H = 630;

// ---------------------------------------------------------------- 语言
// 节点名 / 说明走 ComfyUI 官方的 i18n（locales/<lang>/nodeDefs.json），
// 跟着「设置 → Comfy → 语言」走，那一项的默认值是「自动检测浏览器语言」，也就是跟随系统。
// 画在画布上的按钮和提示前端翻不到（自定义前端组件的 i18n 还没开放），这里自己判断一次再查字典。
const I18N = {
  en: {
    saveBlend: "Save blend",
    saveSplit: "Save split",
    editLines: "Edit lines",
    saveExit: "Save & exit",
    discardExit: "Discard",
    clearExit: "Clear",
    menuProps: "Save path / line style…",
    emptyPreview: "Queue once to preview",
    needQueue: "Queue once to get an image",
    savingSplit: "Saving (with lines)…",
    savingBlend: "Saving blended image…",
    saved: "Saved {name}",
    saveFailed: "Save failed: {msg}",
    encodeFailed: "Canvas export failed (image too large?)",
    lineWidth: "Line width {w} px",
    colorEditOnly: "Line color only affects lines drawn in edit mode",
    widthEditOnly: "Line width only affects lines drawn in edit mode",
  },
  zh: {
    saveBlend: "保存混合图像",
    saveSplit: "保存混合分割图像",
    editLines: "编辑分割线",
    saveExit: "保存并退出",
    discardExit: "不保存退出",
    clearExit: "清除并退出",
    menuProps: "保存路径 / 线条样式…",
    emptyPreview: "Queue 一次后显示",
    needQueue: "先 Queue 一次拿到图片",
    savingSplit: "正在保存（含分割线）…",
    savingBlend: "正在保存（混合图像）…",
    saved: "已保存 {name}",
    saveFailed: "保存失败：{msg}",
    encodeFailed: "画布转码失败（图片可能过大）",
    lineWidth: "分割线粗细 {w} px",
    colorEditOnly: "线色只作用于编辑模式新拉的线",
    widthEditOnly: "线宽只作用于编辑模式新拉的线",
  },
};

// ComfyUI 把语言选择存在 Comfy.Locale 里，值就是语言代码（"en" / "zh" / "zh-TW" …）；
// 有的版本还允许 "auto"（自动检测浏览器语言），猜不出来时才退到 navigator / <html lang>。
function rawLocale() {
  try {
    const ui = app && app.ui;
    const v =
      ui && ui.settings && ui.settings.getSettingValue
        ? ui.settings.getSettingValue("Comfy.Locale")
        : null;
    if (typeof v === "string" && v.trim()) return v.trim();
  } catch (e) {
    /* 老前端没有这项设置，往下退 */
  }
  try {
    const v = localStorage.getItem("Comfy.Settings.Comfy.Locale");
    if (v) return String(v).replace(/^"|"$/g, "");
  } catch (e) {
    /* 隐私模式下 localStorage 会抛错 */
  }
  return "";
}

function resolveLang(raw) {
  const s = String(raw || "").toLowerCase();
  if (s && s !== "auto") return s.startsWith("zh") ? "zh" : "en";
  // 设置里是 auto（或读不到设置）时，和前端一样看浏览器/系统语言
  const langs = (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]) || [];
  for (const l of langs) {
    const v = String(l || "").toLowerCase();
    if (v) return v.startsWith("zh") ? "zh" : "en";
  }
  try {
    const v = String((document.documentElement && document.documentElement.lang) || "").toLowerCase();
    if (v) return v.startsWith("zh") ? "zh" : "en";
  } catch (e) {
    /* ignore */
  }
  return "en";
}

// 切语言时前端会重载节点定义并刷新当前工作流，画布文字下一帧就能读到新语言；
// 加个 0.5s 缓存只是为了别每帧都去读一次设置对象。
let ibcLangCache = { at: -1e9, lang: "en" };
function currentLang() {
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (now - ibcLangCache.at < 500) return ibcLangCache.lang;
  const lang = resolveLang(rawLocale());
  ibcLangCache = { at: now, lang };
  return lang;
}

// {name} 这种占位符在调用处替换，语序不同的语言也不用在外面拼字符串
function tx(key, vars) {
  const dict = I18N[currentLang()] || I18N.en;
  let s = dict[key];
  if (typeof s !== "string") {
    s = typeof I18N.en[key] === "string" ? I18N.en[key] : String(key);
  }
  if (vars) {
    s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined ? m : String(vars[k])));
  }
  return s;
}

const OUT_VALUES = ["带线条输出", "隐藏线条输出"];

// 底部两个按钮：点击即落盘，不经过 Queue
//   mark = true 的那个会把分割线本身（黑线）一起烤进图片
// 文字在绘制时才取，切语言后不用重建这两个对象
const SAVE_SLOTS = [
  { get label() { return tx("saveBlend"); }, withLines: false, mark: false },
  { get label() { return tx("saveSplit"); }, withLines: true, mark: true },
];
const SAVE_GAP = 260;   // 两个入口（widget.mouse / onMouseDown）双触发去抖

const LINE_W_PROP = "line_width";  // 分割线粗细（输出像素），存在节点属性里
const LINE_W_DEFAULT = 3;
const LINE_W_MIN = 1;
const LINE_W_MAX = 24;

const LINE_COLOR_PROP = "line_color";        // 分割线颜色，"#rrggbb"
const LINE_COLOR_DEFAULT = "#000000";
const LINE_FEATHER_PROP = "line_feather";    // 切段边缘羽化半径（输出像素）
const LINE_FEATHER_DEFAULT = 0;
const LINE_FEATHER_MAX = 64;

// 查看模式（普通模式）那条跟随光标的线是「固定样式」：1px 灰色实线，
// 不跟 line_width / line_color 走 —— 那两项只管编辑模式里拉出来的线。
const NORMAL_LINE_W = 1;
const NORMAL_LINE_HEX = "#808080";                  // 灰：亮底暗底都看得见
const NORMAL_LINE_COLOR = "rgba(128,128,128,0.9)";  // 屏幕上稍微透一点，别抢画面

const SEG_H = 20;   // 与 ComfyUI 默认 widget 行高一致
const SEG_X = 10;   // 左右各留 10px，和 blend_factor / blend_mode 对齐
const PILL_GAP = 4; // 一行多个按钮时的间隙

const INFO_H = 17;        // 底部尺寸文字占高
const PREFIX_PROP = "filename_prefix";  // 保存路径存在 node.properties 里
const PREFIX_DEFAULT = "ComfyUI";       // 路径为空时的兜底值
const RESIZE_GRAB = 20;   // 右下角缩放判定范围（框架原生 resizeHandleSize = 15）
const MIN_W = 240;
const MIN_H = 300;

const ROT_STEP = 5;       // 滚轮每格旋转角度（度）
const HIT_PX = 6;         // 命中已有分割线的像素距离
const LIVE_GAP = 6;       // 固定一条线后，鼠标要移动多远浮动线才重新出现

const CSS_MODES = new Set([
  "normal", "multiply", "screen", "overlay", "darken", "lighten",
  "color-dodge", "color-burn", "hard-light", "soft-light",
  "difference", "exclusion", "hue", "saturation", "color", "luminosity",
]);

function modeKey(label) {
  const raw = String(label ?? "normal").trim();
  return raw.split(/\s+/).pop().toLowerCase();
}

function cssMode(label) {
  const key = modeKey(label);
  if (key === "normal") return "source-over";
  if (CSS_MODES.has(key)) return key;
  if (key === "add") return "plus-lighter";
  // subtract 不是 canvas 的 composite op，paintSegmented 里走逐像素实现
  if (key === "subtract") return "subtract";
  return "source-over";
}

function viewUrl(info) {
  if (!info || !info.filename) return "";
  const q = new URLSearchParams({
    filename: info.filename,
    subfolder: info.subfolder ?? "",
    type: info.type ?? "temp",
  });
  return api.apiURL("/view?" + q.toString());
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
}

// ---------------------------------------------------------------- 颜色工具
// 属性面板里颜色就是一个文本框，这里把各种写法都收成 "#rrggbb"
function normHexColor(v) {
  const s = String(v ?? "").trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return "#" + s.slice(1).split("").map((c) => c + c).join("").toLowerCase();
  }
  if (/^[0-9a-f]{6}$/i.test(s)) return "#" + s.toLowerCase();
  if (/^[0-9a-f]{3}$/i.test(s)) {
    return "#" + s.split("").map((c) => c + c).join("").toLowerCase();
  }
  return LINE_COLOR_DEFAULT;
}

function hexToRgb(hex) {
  const s = normHexColor(hex);
  return {
    r: parseInt(s.slice(1, 3), 16),
    g: parseInt(s.slice(3, 5), 16),
    b: parseInt(s.slice(5, 7), 16),
  };
}

// 给颜色套一个透明度，hex 和 "rgb(...)" 都吃
function withAlpha(color, a) {
  const s = String(color || "").trim();
  if (s.startsWith("#")) {
    const { r, g, b } = hexToRgb(s);
    return `rgba(${r},${g},${b},${a})`;
  }
  const m = s.match(/^rgba?\(([^)]+)\)$/i);
  if (m) {
    const p = m[1].split(",").map((x) => x.trim());
    const r = Number(p[0]) || 0;
    const g = Number(p[1]) || 0;
    const b = Number(p[2]) || 0;
    return `rgba(${r},${g},${b},${a})`;
  }
  return `rgba(0,0,0,${a})`;
}

// 角度规整到 (-180, 180]，滚轮转够一圈就接着往下转，没有硬上限
function wrapAng(v) {
  let a = Number(v);
  if (!Number.isFinite(a)) a = 0;
  a = ((a + 180) % 360 + 360) % 360;
  return a - 180;
}

// 圆角矩形路径
function rr(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, h / 2, w / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

// ---------------------------------------------------------------- 主题色
// 按钮 / 提示文字以前写死成 #1d1d1d / #7d838c，和深色节点背景几乎一个亮度，字看不清。
// 现在直接用 LiteGraph.WIDGET_* —— 也就是官方 widget 自己用的那组颜色，
// 主题一切换（含浅色）前端会改这几个变量，节点不用自己维护两套配色。
// 万一某个版本没有这几个变量，才退回「节点底色 + 文字色按比例混」的老办法。
function safeHex(v, fb) {
  const s = String(v || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return "#" + s.slice(1).split("").map((c) => c + c).join("");
  }
  return fb;
}

function mixHex(a, b, t) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  const m = (u, v) => Math.round(u + (v - u) * t);
  return `rgb(${m(x.r, y.r)},${m(x.g, y.g)},${m(x.b, y.b)})`;
}

function uiTheme(node) {
  const L = typeof LiteGraph !== "undefined" ? LiteGraph : {};
  const bg = safeHex(
    node && node.bgcolor ? node.bgcolor : L.NODE_DEFAULT_BGCOLOR,
    "#353535"
  );
  const fg = safeHex(L.NODE_TEXT_COLOR, "#dddddd");
  // 底色 / 文字色直接复用官方 widget 的那三个变量（LiteGraph.WIDGET_*），
  // 也就是 ComfyUI 自己画按钮和输入框用的同一套：深色主题是 #222 底 + #DDD 字，
  // 浅色主题前端会把它们换成浅底深字，两边都不用自己按比例混，对比度和原生控件一致。
  const widgetBg = safeHex(L.WIDGET_BGCOLOR, "");
  const widgetFg = safeHex(L.WIDGET_TEXT_COLOR, "");
  // 描边用官方 widget 的 outline 灰（深色主题 #666），和 slider / combo 那一圈边框同色；
  // 一定是 6 位 hex（fallback 也走 hex），后面混出 hover 用的亮一档的灰。
  const outline = safeHex(L.WIDGET_OUTLINE_COLOR, "#666");
  return {
    fill: widgetBg || mixHex(bg, fg, 0.10),
    text: widgetFg || mixHex(bg, fg, 0.92),
    muted: safeHex(L.WIDGET_SECONDARY_TEXT_COLOR, "") || mixHex(bg, fg, 0.55),
    stroke: outline,
    strokeHi: mixHex(outline, fg, 0.55),
  };
}

// 与 slider / combo 严格等宽的可用区
function rowGeom(node) {
  const maxW = Math.max(40, node.size[0] - SEG_X * 2);
  const ref = (node.widgets || []).find((w) => w && w.name === "blend_mode");
  let w = maxW;
  if (ref && typeof ref.width === "number" && ref.width > 0) {
    w = Math.min(ref.width, maxW);
  }
  return { x: SEG_X, w, h: SEG_H - 2 };
}

// 一行 n 个等宽按钮：第 k 个的 x / 宽度
function pillBox(g, k, n) {
  const gap = n > 1 ? PILL_GAP : 0;
  const w = (g.w - gap * (n - 1)) / n;
  return { x: g.x + k * (w + gap), w };
}

// 点在 n 等分里的第几格
function slotAt(x, gx, gw, n) {
  return Math.min(n - 1, Math.max(0, Math.floor((x - gx) / (gw / n))));
}

function drawPills(ctx, g, top, h, items) {
  const n = items.length;
  items.forEach((it, k) => {
    const b = pillBox(g, k, n);
    rr(ctx, b.x, top, b.w, h, 6);
    ctx.fillStyle = it.fill;
    ctx.fill();
    // 一圈灰色描边，和 combo / slider 的边框同一色（光标压上去时亮一档）
    ctx.strokeStyle = (it.hover && it.strokeHi) || it.stroke;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = it.color;
    if (it.meta) {
      // 右侧小字（当前线宽），主文字让出右边这一小块
      const room = it.swatch ? 40 : 26;
      ctx.fillText(it.label, b.x + (b.w - room) / 2, top + h / 2 + 0.5, Math.max(20, b.w - room - 6));
      ctx.save();
      ctx.font = "10px sans-serif";
      ctx.textAlign = "right";
      ctx.fillStyle = it.metaColor || "#8b8b8b";
      ctx.fillText(it.meta, b.x + b.w - 6, top + h / 2 + 0.5);
      if (it.swatch) {
        // 线色的小色块：颜色只能在属性面板里改，这里给个即时反馈
        const tw = ctx.measureText(it.meta).width;
        rr(ctx, b.x + b.w - 6 - tw - 11, top + h / 2 - 4, 8, 8, 2);
        ctx.fillStyle = it.swatch;
        ctx.fill();
        ctx.strokeStyle = it.swatchStroke || it.stroke;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.restore();
    } else {
      // 英文标签比中文长，给一个宽度上限，超了就让 canvas 横向压一点，不往隔壁按钮上溢
      ctx.fillText(it.label, b.x + b.w / 2, top + h / 2 + 0.5, Math.max(12, b.w - 8));
    }
  });
}

// 一条分割线由「法线方向的偏移」+「角度」确定，没有 tan 奇点，任意角度都成立。
// x = 0.5 表示穿过画面中心；ang = 0 是竖线，可以一直转下去。
function lineGeom(l, f) {
  const A = ((Number(l.ang) || 0) * Math.PI) / 180;
  const n = { x: Math.cos(A), y: -Math.sin(A) };   // 法线
  const d = { x: Math.sin(A), y: Math.cos(A) };    // 方向
  const cx = f.x + f.w / 2;
  const cy = f.y + f.h / 2;
  const s = (Number(l.x) - 0.5) * f.w;
  return { p0: { x: cx + n.x * s, y: cy + n.y * s }, d, n, A };
}

// 让指定角度的线正好穿过光标，反推归一化位置
function xThroughPoint(pos, f, ang) {
  const A = ((Number(ang) || 0) * Math.PI) / 180;
  const n = { x: Math.cos(A), y: -Math.sin(A) };
  const s = (pos[0] - (f.x + f.w / 2)) * n.x + (pos[1] - (f.y + f.h / 2)) * n.y;
  const x = 0.5 + s / f.w;
  return Math.min(5, Math.max(-4, x));
}

// 点到直线的垂直距离
function distToLine(pos, g) {
  return Math.abs((pos[0] - g.p0.x) * g.n.x + (pos[1] - g.p0.y) * g.n.y);
}

// 直线与矩形求交（Liang-Barsky），返回可见线段或 null
function clipLineToRect(g, r) {
  const { p0, d } = g;
  let t0 = -Infinity;
  let t1 = Infinity;
  const p = [-d.x, d.x, -d.y, d.y];
  const q = [p0.x - r.x, r.x + r.w - p0.x, p0.y - r.y, r.y + r.h - p0.y];

  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-9) {
      if (q[i] < 0) return null;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) { if (t > t0) t0 = t; }
      else if (t < t1) t1 = t;
    }
  }
  if (t0 > t1) return null;
  return [
    p0.x + t0 * d.x, p0.y + t0 * d.y,
    p0.x + t1 * d.x, p0.y + t1 * d.y,
  ];
}

// ---------------------------------------------------------------- 切段合成
// 预览和存图共用这一个函数，保证所见即所得。
// 调用前 ctx 里已经画好了 A；(ox, oy, ow, oh) 是图片在 ctx 里的位置和尺寸。
// feather = 0 走硬裁剪（快）；> 0 时把切段蒙版模糊一次，得到软边过渡。
const ibcScratch = {
  mask: null, soft: null, blend: null, subA: null, subB: null, subOut: null,
};

function ibcScratchCanvas(key, w, h) {
  let cv = ibcScratch[key];
  if (!cv) {
    cv = document.createElement("canvas");
    ibcScratch[key] = cv;
  }
  if (cv.width !== w || cv.height !== h) {
    cv.width = w;
    cv.height = h;
  } else {
    cv.getContext("2d").clearRect(0, 0, w, h);
  }
  return cv;
}

// canvas 没有 subtract 这个 composite 操作（cssMode 以前拿 difference 顶着，
// 所以预览和存图 / image 输出对不上）。这里按逐像素公式算：
//   out = a - α·(mask)·min(a, b)
// 它和 nodes.py 的 clip(a - b) 再按 α 线性插值是同一个式子（测试里差 < 2e-16），
// 蒙版透明度直接折进 α，羽化边缘也能平滑过渡。预览和存图走的是同一条路径。
function paintSubtract(ctx, ox, oy, ow, oh, A, layer, alpha) {
  const w = Math.max(1, layer.width);
  const h = Math.max(1, layer.height);
  if (!A) return false;
  if (w * h > 64_000_000) return false;   // 极端大图别硬算，退回近似

  const ac = ibcScratchCanvas("subA", w, h).getContext("2d");
  ac.drawImage(A, 0, 0, w, h);
  const lc = layer.getContext("2d");
  const oc = ibcScratchCanvas("subOut", w, h).getContext("2d");

  const step = 512;                        // 分块，避免两张整图 ImageData
  for (let y = 0; y < h; y += step) {
    const bh = Math.min(step, h - y);
    const ad = ac.getImageData(0, y, w, bh);
    const bd = lc.getImageData(0, y, w, bh);
    const pa = ad.data;
    const pb = bd.data;
    for (let i = 0; i < pa.length; i += 4) {
      const k = alpha * (pb[i + 3] / 255);
      if (k <= 0) continue;                // 蒙版外：保留 A 原样
      for (let c = 0; c < 3; c++) {
        const av = pa[i + c];
        const bv = pb[i + c];
        pa[i + c] = av - k * (av < bv ? av : bv);
      }
      pa[i + 3] = 255;
    }
    oc.putImageData(ad, 0, y);
  }

  ctx.drawImage(ibcScratch.subOut, ox, oy, ow, oh);
  return true;
}

function paintSegmented(ctx, ox, oy, ow, oh, lines, A, B, par, feather) {
  if (!B) return;

  const f = { x: 0, y: 0, w: ow, h: oh };
  const bw = Math.max(1, Math.round(ow));
  const bh = Math.max(1, Math.round(oh));

  // 没有线：整幅叠加
  if (!lines.length) {
    if (par.mode === "subtract") {
      const layer = ibcScratchCanvas("subB", bw, bh);
      layer.getContext("2d").drawImage(B, 0, 0, bw, bh);
      if (paintSubtract(ctx, ox, oy, ow, oh, A, layer, par.alpha)) return;
    }
    ctx.save();
    // subtract 是逐像素算的，canvas 没有对应 op；极端大图退化时才用 difference 近似
    ctx.globalCompositeOperation = par.mode === "subtract" ? "difference" : par.mode;
    ctx.globalAlpha = par.alpha;
    ctx.drawImage(B, ox, oy, ow, oh);
    ctx.restore();
    return;
  }

  const L = (ow + oh) * 4;
  const buildPath = (c) => {
    c.beginPath();
    for (const l of lines) {
      const g = lineGeom(l, f);
      const ax = g.p0.x - g.d.x * L;
      const ay = g.p0.y - g.d.y * L;
      const bx = g.p0.x + g.d.x * L;
      const by = g.p0.y + g.d.y * L;
      c.moveTo(ax, ay);
      c.lineTo(bx, by);
      c.lineTo(bx + g.n.x * L, by + g.n.y * L);
      c.lineTo(ax + g.n.x * L, ay + g.n.y * L);
      c.closePath();
    }
  };

  const ff = Math.max(0, Number(feather) || 0);
  if (ff < 0.05) {
    // subtract 需要拿到「被蒙版切过」的 B，再逐像素算，不能直接走 composite op
    if (par.mode === "subtract") {
      const layer = ibcScratchCanvas("subB", bw, bh);
      const lctx = layer.getContext("2d");
      lctx.save();
      buildPath(lctx);
      lctx.clip("evenodd");
      lctx.drawImage(B, 0, 0, bw, bh);
      lctx.restore();
      if (paintSubtract(ctx, ox, oy, ow, oh, A, layer, par.alpha)) return;
    }
    // 和以前完全一致的 even-odd 半平面硬切
    ctx.save();
    ctx.translate(ox, oy);
    buildPath(ctx);
    ctx.clip("evenodd");
    ctx.globalCompositeOperation = par.mode === "subtract" ? "difference" : par.mode;
    ctx.globalAlpha = par.alpha;
    ctx.drawImage(B, 0, 0, ow, oh);
    ctx.restore();
    return;
  }

  // 羽化：白蒙版 → 高斯模糊 → 直接当 B 的 alpha 用。
  // 蒙版画布四周要往外扩一圈，否则贴着画布边缘的那段会被模糊吃掉一条边。
  const pad = Math.ceil(ff * 2) + 2;
  const mw = bw + pad * 2;
  const mh = bh + pad * 2;

  const mk = ibcScratchCanvas("mask", mw, mh);
  const mc = mk.getContext("2d");
  mc.save();
  mc.translate(pad, pad);
  buildPath(mc);
  mc.fillStyle = "#fff";
  mc.fill("evenodd");
  mc.restore();

  const soft = ibcScratchCanvas("soft", mw, mh);
  const sc = soft.getContext("2d");
  sc.filter = `blur(${ff}px)`;
  sc.drawImage(mk, 0, 0);
  sc.filter = "none";

  const bc = ibcScratchCanvas("blend", bw, bh);
  const bctx = bc.getContext("2d");
  bctx.drawImage(B, 0, 0, bw, bh);
  bctx.globalCompositeOperation = "destination-in";
  bctx.drawImage(soft, -pad, -pad);
  bctx.globalCompositeOperation = "source-over";

  if (par.mode === "subtract" && paintSubtract(ctx, ox, oy, ow, oh, A, bc, par.alpha)) {
    return;
  }

  ctx.save();
  ctx.globalCompositeOperation = par.mode === "subtract" ? "difference" : par.mode;
  ctx.globalAlpha = par.alpha;
  ctx.drawImage(bc, ox, oy, ow, oh);
  ctx.restore();
}

// 编辑模式下滚轮要改角度，不能让它缩放画布。
// 各版本前端对 node.onMouseWheel 的调用时机不一致，这里直接在 window 上捕获，
// 命中检测自己做，处理完就掐掉事件传播。Ctrl + 滚轮仍然放行（照常缩放）。
let ibcWheelBound = false;

function ensureWheelBinding() {
  if (ibcWheelBound) return;
  ibcWheelBound = true;

  window.addEventListener("wheel", (e) => {
    if (e.ctrlKey) return;

    const c = app.canvas;
    const g = c && c.graph;
    if (!g || !g._nodes || !g._nodes.length) return;

    let p = null;
    try {
      if (typeof c.convertEventToCanvasOffset === "function") {
        p = c.convertEventToCanvasOffset(e);
      }
    } catch (err) { p = null; }
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) p = c.graph_mouse;
    if (!p) return;

    // 取最上层命中的节点（_nodes 顺序即层级顺序）
    let target = null;
    for (const n of g._nodes) {
      if (!n || typeof n._ibcWheel !== "function") continue;
      if (p[0] >= n.pos[0] && p[0] <= n.pos[0] + n.size[0] &&
          p[1] >= n.pos[1] && p[1] <= n.pos[1] + n.size[1]) {
        target = n;
      }
    }
    if (!target || !target._ibcWheel(e, p)) return;

    e.preventDefault();
    e.stopPropagation();
  }, { passive: false, capture: true });
}

app.registerExtension({
  name: "ImageBlendComparer.LivePreview",

  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== TARGET) return;
    ensureWheelBinding();

    // -------------------------------------------------- 创建
    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const ret = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;
      const node = this;

      const imgA = new Image();
      const imgB = new Image();
      imgA.decoding = "async";
      imgB.decoding = "async";
      const onLoad = () => node.setDirtyCanvas(true, true);
      imgA.addEventListener("load", onLoad);
      imgB.addEventListener("load", onLoad);

      const st = (node._ibc = {
        imgA,
        imgB,
        lines: [],                                        // 已固定的线 [{x, ang, w, c}]
        live: { on: false, x: 0.5, ang: 0, pinned: false }, // 跟随鼠标的浮动线
        snapshot: null,     // 进编辑模式时的快照，用于「不保存退出」
        alpha: 0.5,
        cssMode: "multiply",
        edit: false,        // 编辑模式
        needMove: null,     // 固定后，鼠标要离开这个点 LIVE_GAP 才重现浮动线
        delHit: -1,         // 编辑模式下光标悬停到的已有线（点击即删除）
        keepPinned: false,  // 固定住的线被鼠标移出过，下次移入时解除固定
        notice: null,       // 底部信息条临时提示（保存结果等）
        lineW: LINE_W_DEFAULT, // 分割线烤进图片时的粗细（原图像素），滚轮可调
        lineColor: LINE_COLOR_DEFAULT, // 分割线颜色（属性 line_color）
        feather: LINE_FEATHER_DEFAULT, // 切段边缘羽化半径（属性 line_feather）
        hoverSave: -1,      // 光标停在哪颗保存按钮上（0 / 1 / -1）
      });

      let outRef = null;
      let editRef = null;
      let lastRowTs = 0;

      // ---------------------------------------------- 分割线数据
      // 每条线带上「拉出来那一刻」的线色 / 线宽（输出像素），
      // 这样编辑模式退出后，查看模式里看到的还是当时定下来的样子。
      const copyLines = (src) =>
        src.map((l) => {
          const o = { x: l.x, ang: l.ang };
          const w = Number(l.w);
          if (Number.isFinite(w)) o.w = w;
          if (typeof l.c === "string" && l.c) o.c = l.c;
          return o;
        });

      // 把当前线写进后端参数，segmented 输出才能按同样的方式切段。
      // 收录的线 = 编辑模式固定下来的全部线 + 普通模式里钉住的那一条；
      // 跟着光标走的浮动线不进输出（否则鼠标每动一下都要改一次 widget 值）。
      const backendLines = () => {
        const out = st.lines.map((l) => ({ x: l.x, ang: l.ang }));
        if (st.live && st.live.on && st.live.pinned) {
          out.push({ x: st.live.x, ang: st.live.ang });
        }
        return out;
      };

      const syncLinesToBackend = () => {
        const w = (node.widgets || []).find((x) => x && x.name === "split_lines");
        if (!w) return;
        const json = JSON.stringify(
          backendLines().map((l) => ({
            x: +Number(l.x).toFixed(5),
            ang: +wrapAng(l.ang).toFixed(3),
          }))
        );
        if (w.value !== json) w.value = json;
      };

      const bindLines = () => {
        node.properties = node.properties || {};
        let src = node.properties.ibc_lines;

        // 兼容旧版本只存了竖线位置的情况
        if (!Array.isArray(src) && Array.isArray(node.properties.ibc_splits)) {
          src = node.properties.ibc_splits.map((v) => ({ x: v, ang: 0 }));
        }
        if (!Array.isArray(src)) src = [];

        const out = [];
        for (const it of src) {
          if (typeof it === "number") {
            out.push({ x: clamp01(it), ang: 0 });
          } else if (it && typeof it === "object") {
            const x = Number(it.x);
            if (!Number.isFinite(x)) continue;
            out.push({
              x: Math.min(5, Math.max(-4, x)),
              ang: wrapAng(it.ang),
              w: Number(it.w),
              c: typeof it.c === "string" ? it.c : undefined,
            });
          }
        }

        st.lines = out;
        syncLinesToBackend();
      };

      // 编辑过程中只改内存，点「保存并退出」才写回 properties
      const persistLines = () => {
        node.properties = node.properties || {};
        node.properties.ibc_lines = copyLines(st.lines);
        syncLinesToBackend();
      };

      const resetLive = () => {
        st.live.on = false;
        st.live.pinned = false;
        st.needMove = null;
        st.delHit = -1;
        st.keepPinned = false;
      };

      // 鼠标离开图片 / 节点时：
      // 普通模式下「单击固定」的那条线留在画面上（下次移入才解除固定）；
      // 没固定的浮动线直接隐藏。编辑模式一律收起来。
      const leaveImage = () => {
        if (st.edit) {
          resetLive();
          return;
        }
        if (st.live.pinned) {
          st.live.on = true;
          st.keepPinned = true;
        } else {
          st.live.on = false;
        }
        st.needMove = null;
        st.delHit = -1;
      };

      // widgets 底部 y，用来算预览区
      const widgetBottom = () => {
        let y = 30;
        const ws = node.widgets || [];
        for (const w of ws) {
          let hh = SEG_H;
          try {
            const cs = w.computeSize ? w.computeSize(node.size[0] - 20) : null;
            if (cs && typeof cs[1] === "number") hh = cs[1];
          } catch (err) { /* ignore */ }
          const ly = typeof w.last_y === "number" && w.last_y > 0 ? w.last_y : y;
          y = ly + hh + 4;
        }
        return Math.min(y, node.size[1] - 40);
      };

      node._ibcRect = () => {
        const pad = 8;
        const top = widgetBottom() + 2;
        // 图片下面只留一行尺寸文字
        const h = Math.max(20, node.size[1] - top - pad - INFO_H);
        return {
          x: pad,
          y: top,
          w: Math.max(20, node.size[0] - pad * 2),
          h,
          infoY: node.size[1] - pad - INFO_H / 2 - 1,
        };
      };

      node._ibcFit = (r, iw, ih) => {
        const s = Math.min(r.w / iw, r.h / ih);
        const w = iw * s;
        const h = ih * s;
        return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h };
      };

      // 当前可用的图片显示框；A 没加载完返回 null
      const boxOf = () => {
        const r = node._ibcRect();
        const A = st.imgA;
        if (!A || !A.complete || !A.naturalWidth) return null;
        return { r, f: node._ibcFit(r, A.naturalWidth, A.naturalHeight) };
      };

      const insideBox = (pos, f) =>
        pos[0] >= f.x && pos[0] <= f.x + f.w && pos[1] >= f.y && pos[1] <= f.y + f.h;

      // 光标是否压在已有线上；返回索引，找不到 -1
      const hitPinned = (pos, f) => {
        let best = -1;
        let bestD = Infinity;
        for (let i = 0; i < st.lines.length; i++) {
          const d = distToLine(pos, lineGeom(st.lines[i], f));
          if (d < bestD) { bestD = d; best = i; }
        }
        return bestD <= HIT_PX ? best : -1;
      };

      // ---------------------------------------------- widget 原位替换
      // 把 ComfyUI 生成的 COMBO widget 整个换掉：只要它还是 combo（有 options.values），
      // 前端点一下就会弹出选项菜单。必须原位替换，删了再 push 会打乱 widgets_values 索引。
      const installWidget = (ref) => {
        const ws = node.widgets || [];
        const i = ws.findIndex((w) => w && w.name === ref.name);
        if (i < 0) return false;

        const cur = ws[i];
        const isSave = ref.type === "ibc_save";
        if (cur === ref) {
          // 保存按钮的 value 恒定，旧工作流里存的「带线条输出」也归一到隐藏线条
          if (isSave) ref.value = "隐藏线条输出";
          return true;
        }

        // 保留工作流里存下来的值，widgets_values 索引和顺序都不变。
        // 保存按钮例外：它只是两个动作，value 恒为「隐藏线条输出」，
        // 后端已经不看这个参数了（第二个输出口 segmented 固定带切段），
        // 留着只是为了老工作流的控件顺序不整体错位。
        const keep = isSave
          ? ref.value
          : (cur && cur.value !== undefined ? cur.value : ref.value);
        ws.splice(i, 1, ref);
        ref.value = keep;
        return true;
      };

      // ---------------------------------------------- 保存路径（节点属性）
      // 存在 node.properties.filename_prefix 里：属性面板（右键 → Properties Panel）
      // 会把 properties 的每一项都渲染成原生输入框，能选中、能 Ctrl+V、能右键粘贴，
      // 比自己画一个假输入框靠谱得多。widget 仍然保留（折叠成 0 高），
      // 只为让 widgets_values 的索引不变，值跟着属性同步。
      const prefixWidget = () =>
        (node.widgets || []).find((w) => w && w.name === PREFIX_PROP);

      const normPrefix = (v) => {
        const s = typeof v === "string" ? v.trim() : "";
        return s || PREFIX_DEFAULT;
      };

      const prefixValue = () => {
        const p = node.properties ? node.properties[PREFIX_PROP] : undefined;
        if (typeof p === "string" && p.trim()) return p.trim();
        const w = prefixWidget();
        if (w && typeof w.value === "string" && w.value.trim()) return w.value.trim();
        return PREFIX_DEFAULT;
      };

      const setPrefix = (v) => {
        const s = normPrefix(v);
        if (!node.properties) node.properties = {};
        node.properties[PREFIX_PROP] = s;
        const w = prefixWidget();
        if (w) w.value = s;
      };

      // 旧工作流里路径只在 widget 上（甚至是个 false），搬进 property，之后以 property 为准
      const ensurePrefix = () => {
        if (!node.properties) node.properties = {};
        const p = node.properties[PREFIX_PROP];
        const w = prefixWidget();
        const wv = w && typeof w.value === "string" ? w.value : "";
        if (typeof p !== "string" || !p.trim()) {
          node.properties[PREFIX_PROP] = normPrefix(wv);
        }
        if (w) w.value = node.properties[PREFIX_PROP];
      };

      // 属性面板里改完会走 setProperty → onPropertyChanged，这里同步回 widget
      const origPropChanged = node.onPropertyChanged;
      node.onPropertyChanged = function (name, value) {
        const out = typeof origPropChanged === "function"
          ? origPropChanged.apply(this, arguments)
          : undefined;
        if (name === PREFIX_PROP) {
          const s = normPrefix(value);
          if (!this.properties) this.properties = {};
          if (this.properties[PREFIX_PROP] !== s) this.properties[PREFIX_PROP] = s;
          const w = prefixWidget();
          if (w) w.value = s;
          this.setDirtyCanvas(true, true);
        } else if (name === LINE_COLOR_PROP) {
          const c = normHexColor(value);
          if (!this.properties) this.properties = {};
          if (this.properties[LINE_COLOR_PROP] !== c) this.properties[LINE_COLOR_PROP] = c;
          st.lineColor = c;
          if (!st.edit && st.lines.length) notice(tx("colorEditOnly"), true);
          this.setDirtyCanvas(true, true);
        } else if (name === LINE_FEATHER_PROP || name === LINE_W_PROP) {
          const n = Math.min(
            name === LINE_FEATHER_PROP ? LINE_FEATHER_MAX : LINE_W_MAX,
            Math.max(0, Math.round(Number(value) || 0))
          );
          if (!this.properties) this.properties = {};
          this.properties[name] = n;
          if (name === LINE_FEATHER_PROP) st.feather = n;
          else st.lineW = Math.max(LINE_W_MIN, n);
          if (name === LINE_W_PROP && !st.edit && st.lines.length) {
            notice(tx("widthEditOnly"), true);
          }
          this.setDirtyCanvas(true, true);
        }
        return out;
      };

      // 右键菜单多一项，省得去翻属性面板在哪
      const origExtraMenu = node.getExtraMenuOptions;
      node.getExtraMenuOptions = function (canvas) {
        const out = typeof origExtraMenu === "function"
          ? origExtraMenu.apply(this, arguments)
          : undefined;
        const extra = Array.isArray(out) ? out : [];
        extra.push(null, {
          content: tx("menuProps"),
          callback: () => {
            const c = canvas && typeof canvas.showShowNodePanel === "function"
              ? canvas
              : app.canvas;
            if (c && typeof c.showShowNodePanel === "function") c.showShowNodePanel(node);
          },
        });
        return extra;
      };

      // 分割线粗细（输出像素）：存在 node.properties 里，随工作流保存
      const readLineW = () => {
        const v = Number(node.properties && node.properties[LINE_W_PROP]);
        if (!Number.isFinite(v)) return LINE_W_DEFAULT;
        return Math.min(LINE_W_MAX, Math.max(LINE_W_MIN, Math.round(v)));
      };

      const setLineW = (v) => {
        const w = Math.min(LINE_W_MAX, Math.max(LINE_W_MIN, Math.round(Number(v) || 0)));
        st.lineW = w;
        if (!node.properties) node.properties = {};
        node.properties[LINE_W_PROP] = w;
        // 粗细微调不需要弹提示每一格，太吵；只在变化时刷新按钮上的小字
        node.setDirtyCanvas(true, true);
      };

      // 分割线颜色 / 羽化：同样存在 node.properties 里，属性面板直接改
      const readLineColor = () =>
        normHexColor(node.properties ? node.properties[LINE_COLOR_PROP] : "");

      const readFeather = () => {
        const v = Number(node.properties ? node.properties[LINE_FEATHER_PROP] : 0);
        if (!Number.isFinite(v)) return LINE_FEATHER_DEFAULT;
        return Math.min(LINE_FEATHER_MAX, Math.max(0, Math.round(v)));
      };

      // 新建节点 / 打开旧工作流时补齐这两个属性，属性面板里才会出现这两行
      const ensureStyleProps = () => {
        if (!node.properties) node.properties = {};
        if (typeof node.properties[LINE_COLOR_PROP] !== "string") {
          node.properties[LINE_COLOR_PROP] = LINE_COLOR_DEFAULT;
        } else {
          node.properties[LINE_COLOR_PROP] = normHexColor(node.properties[LINE_COLOR_PROP]);
        }
        if (!Number.isFinite(Number(node.properties[LINE_FEATHER_PROP]))) {
          node.properties[LINE_FEATHER_PROP] = LINE_FEATHER_DEFAULT;
        } else {
          node.properties[LINE_FEATHER_PROP] = readFeather();
        }
        if (!Number.isFinite(Number(node.properties[LINE_W_PROP]))) {
          node.properties[LINE_W_PROP] = LINE_W_DEFAULT;
        }
        st.lineColor = readLineColor();
        st.feather = readFeather();
      };

      // 底部信息条：尺寸 / 保存结果，几秒后自动恢复
      const notice = (text, ok) => {
        st.notice = {
          text: String(text),
          ok: !!ok,
          until: performance.now() + 4500,
        };
        node.setDirtyCanvas(true, true);
        if (notice._t) clearTimeout(notice._t);
        notice._t = setTimeout(() => node.setDirtyCanvas(true, true), 4600);
      };

      // ---------------------------------------------- 保存到磁盘
      // 存哪些线：编辑里已经点下来的线全算；普通模式里钉住的那条也算。
      // 编辑模式里跟着鼠标的虚线还没确定，不参与保存。
      // 每条线带上自己的线色 / 线宽，存图才和预览一致。
      const collectSaveLines = () => {
        const out = st.lines.map((l) => {
          const w = Number(l.w);
          return {
            x: l.x,
            ang: l.ang,
            w: Number.isFinite(w) ? Math.min(LINE_W_MAX, Math.max(LINE_W_MIN, w)) : st.lineW,
            c: typeof l.c === "string" && l.c ? normHexColor(l.c) : st.lineColor,
          };
        });
        if (st.live.on && st.live.pinned) {
          // 查看模式钉住的那条画在屏幕上是 1px（1 / 画布缩放 个画布单位），
          // 换算成输出像素时把画布缩放也除掉，存出来才会是同样的视觉比例。
          const bx = boxOf();
          const kOut = bx && st.imgA.naturalWidth ? bx.f.w / st.imgA.naturalWidth : 1;
          const sc = (app.canvas && app.canvas.ds && app.canvas.ds.scale) || 1;
          out.push({
            x: st.live.x,
            ang: st.live.ang,
            w: Math.min(
              LINE_W_MAX,
              Math.max(1, Math.round(NORMAL_LINE_W / Math.max(0.02, kOut * sc)))
            ),
            c: NORMAL_LINE_HEX,
          });
        }
        return out;
      };

      const readParams = () => {
        let alpha = st.alpha;
        let mode = st.cssMode;
        for (const w of node.widgets || []) {
          if (w.name === "blend_factor") alpha = clamp01(w.value);
          else if (w.name === "blend_mode") mode = cssMode(w.value);
        }
        return { alpha, mode };
      };

      // 滑块渲染是 `${label}  ${value}`。某些状态里 blend_factor 的 label 被存成了
      // 「blend_factor: 0.55」这种自带数值的字符串，于是同一个数字被画两遍。
      // 把 label 清空，让渲染回落到 widget 名，数值就只剩一个。
      const normalizeFactorLabel = () => {
        const w = (node.widgets || []).find((x) => x && x.name === "blend_factor");
        if (!w) return;
        const raw = typeof w.label === "string" ? w.label : "";
        if (!raw) return;
        const stripped = raw.replace(/[:：]\s*[-+]?\d*\.?\d+\s*$/, "").trim();
        const next = stripped && stripped !== w.name ? stripped : "";
        if (w.label !== next) w.label = next;
      };

      // 按原图分辨率离屏重画一遍，和预览共用 paintSegmented，
      // 所以线宽 / 线色 / 羽化在预览和存出来的文件里是同一套结果。
      // mark = true 时把分割线本身也画上去（颜色 line_color，粗细 line_width）。
      const buildComposite = (withLines, mark) => {
        const A = st.imgA;
        const B = st.imgB;
        const w = A.naturalWidth;
        const h = A.naturalHeight;

        const cv = document.createElement("canvas");
        cv.width = w;
        cv.height = h;
        const ctx = cv.getContext("2d");
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(A, 0, 0, w, h);

        if (!B || !B.complete || !B.naturalWidth) return cv;

        const par = readParams();
        const lines = withLines ? collectSaveLines() : [];
        const feather = withLines ? st.feather : 0;

        paintSegmented(ctx, 0, 0, w, h, lines, A, B, par, feather);

        if (mark && lines.length) {
          // 分割线本身：每条线用自己的线色 / 线宽，只画在图片范围内
          const f = { x: 0, y: 0, w, h };
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, w, h);
          ctx.clip();
          ctx.lineCap = "butt";
          for (const l of lines) {
            const lw = Math.max(1, Math.round(Number(l.w) || st.lineW));
            // 两端各多探出去 lw，让线被画布边界垂直切断；
            // 端点正好停在边界上的话，粗斜线会缺掉一个三角口，看着像断了一截。
            const pad = lw + 2;
            const seg = clipLineToRect(lineGeom(l, f), {
              x: -pad,
              y: -pad,
              w: w + pad * 2,
              h: h + pad * 2,
            });
            if (!seg) continue;
            ctx.strokeStyle = l.c || st.lineColor;
            ctx.lineWidth = lw;
            ctx.beginPath();
            ctx.moveTo(seg[0], seg[1]);
            ctx.lineTo(seg[2], seg[3]);
            ctx.stroke();
          }
          ctx.restore();
        }

        return cv;
      };

      let saveBusy = false;
      let saveTs = 0;

      const doSave = async (slot) => {
        if (!slot) return;
        const now = performance.now();
        // widget.mouse 和节点 onMouseDown 会各来一次，去抖掉重复的那次
        if (saveBusy || now - saveTs < SAVE_GAP) return;
        saveTs = now;

        const A = st.imgA;
        if (!A || !A.complete || !A.naturalWidth) {
          notice(tx("needQueue"), false);
          return;
        }

        // 路径可能是空值或旧工作流里的脏数据，存之前归一一次，
        // 避免存出 false_00001_.png 这种文件
        setPrefix(prefixValue());
        const prefix = prefixValue();

        saveBusy = true;
        notice(slot.mark ? tx("savingSplit") : tx("savingBlend"), true);
        try {
          const cv = buildComposite(slot.withLines, slot.mark);
          // 直接发 PNG 二进制：比 dataURL 少 33% 体积，也省掉 JSON 大字符串的解析和转义
          const blob = await new Promise((resolve, reject) => {
            cv.toBlob((b) => {
              if (b) resolve(b);
              else reject(new Error(tx("encodeFailed")));
            }, "image/png");
          });
          if (!blob.size) throw new Error(tx("encodeFailed"));

          const url = api.apiURL("/ibc/save?prefix=" + encodeURIComponent(prefix));
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "image/png" },
            body: blob,
          });

          let j = null;
          try { j = await res.json(); } catch (err) { j = null; }
          if (!res.ok || !j || !j.ok) {
            throw new Error((j && j.error) || ("HTTP " + res.status));
          }
          notice(tx("saved", { name: j.filename }), true);
        } catch (err) {
          // 控制台日志给开发者看，统一用英文
          console.warn("[IBC] save failed", err);
          notice(tx("saveFailed", { msg: (err && err.message) || err }), false);
        } finally {
          saveBusy = false;
        }
      };

      node._ibcSave = doSave;

      // 底部两个按钮：保存混合图像 / 保存混合分割图像。
      // 它们占着原来 output_lines 那个 widget 的位置（这个参数现在只为兼容旧工作流保留，
      // 值不参与运算），第二个输出口 segmented 固定提供给下游。
      outRef = {
        name: "output_lines",
        type: "ibc_save",
        value: "隐藏线条输出",
        options: {},
        y: 0,
        last_y: 0,
        computeSize(width) {
          return [width, SEG_H];
        },
        draw(ctx, n, width, y) {
          const g = rowGeom(n);
          const top = y + 1;
          const h = g.h;
          const th = uiTheme(n);

          ctx.save();
          ctx.font = "12px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          drawPills(ctx, g, top, h, [
            {
              label: SAVE_SLOTS[0].label,
              fill: th.fill,
              stroke: th.stroke,
              strokeHi: th.strokeHi,
              color: th.text,
              hover: st.hoverSave === 0,
            },
            {
              label: SAVE_SLOTS[1].label,
              fill: th.fill,
              stroke: th.stroke,
              strokeHi: th.strokeHi,
              color: th.text,
              hover: st.hoverSave === 1,
              meta: `${st.lineW}px`,
              metaColor: st.hoverSave === 1 ? th.text : th.muted,
              swatch: st.lineColor,
            },
          ]);
          ctx.restore();
        },
        mouse(e, pos) {
          const t = e && e.type;
          if (t !== "pointerdown" && t !== "mousedown") return false;
          const k = hitSaveRow(pos);
          if (k < 0) return false;
          doSave(SAVE_SLOTS[k]);
          return true;
        },
      };

      // 命保存那行按钮时返回槽位，否则 -1
      // 注意 last_y 初始值是 0（还没画过），不能只判 typeof —— 否则布局前点标题栏
      // （local y≈10）会命中这颗按钮，直接把图写盘。
      function hitSaveRow(pos) {
        if (!(outRef.last_y > 0)) return -1;
        if (pos[1] < outRef.last_y - 2 || pos[1] > outRef.last_y + SEG_H + 2) return -1;
        const g = rowGeom(node);
        if (pos[0] < g.x - 2 || pos[0] > g.x + g.w + 2) return -1;
        return slotAt(pos[0], g.x, g.w, SAVE_SLOTS.length);
      }

      // split_lines 不在界面上显示，但要保留这一行 widget，否则 widgets_values 索引错位
      const hideLinesWidget = () => {
        const w = (node.widgets || []).find((x) => x && x.name === "split_lines");
        if (!w) return;
        w.type = "ibc_hidden";
        w.computeSize = () => [0, -4];
        w.draw = () => {};
      };

      // 路径那条 widget 折叠成 0 高：值只通过「右键 → 保存路径…」的属性面板改
      const hidePrefixWidget = () => {
        const w = prefixWidget();
        if (!w) return;
        w.type = "ibc_hidden";
        w.computeSize = () => [0, -4];
        w.draw = () => {};
      };

      // ---------------------------------------------- 编辑模式
      const enterEdit = () => {
        st.snapshot = copyLines(st.lines);
        st.edit = true;
        resetLive();
        st.live.ang = 0;
        syncLinesToBackend();   // 进编辑模式后钉住的那条不再参与切段，后端同步一次
        node.setDirtyCanvas(true, true);
      };

      const saveEdit = () => {
        persistLines();
        st.snapshot = null;
        st.edit = false;
        resetLive();
        st.live.ang = 0;
        node.setDirtyCanvas(true, true);
      };

      const cancelEdit = () => {
        if (Array.isArray(st.snapshot)) st.lines = copyLines(st.snapshot);
        st.snapshot = null;
        st.edit = false;
        resetLive();
        st.live.ang = 0;
        syncLinesToBackend();   // 回到快照后的线集合
        node.setDirtyCanvas(true, true);
      };

      // 清空所有线并退出：这是一次明确的「我要全清」，所以直接落盘
      const clearEdit = () => {
        st.lines = [];
        persistLines();
        st.snapshot = null;
        st.edit = false;
        resetLive();
        st.live.ang = 0;
        node.setDirtyCanvas(true, true);
      };

      // 点在这行按钮的哪个位置：
      // 0 没命中 / 1 单个「编辑分割线」 / 2 「保存并退出」 / 3 「不保存退出」 / 4 「清除并退出」
      const editRowHit = (pos) => {
        if (!editRef || !(editRef.last_y > 0)) return 0;
        if (pos[1] < editRef.last_y - 2 || pos[1] > editRef.last_y + SEG_H + 2) return 0;
        const g = rowGeom(node);
        if (pos[0] < g.x - 2 || pos[0] > g.x + g.w + 2) return 0;
        if (!st.edit) return 1;
        return 2 + slotAt(pos[0], g.x, g.w, 3);
      };

      const runEditRow = (hit) => {
        // widget.mouse 和节点 onMouseDown 都可能走到这里（不同前端版本调用顺序不同），
        // 去抖一下，否则「保存并退出」刚把 edit 置 false，第二个入口会立刻又进编辑模式。
        const now = performance.now();
        if (now - lastRowTs < 150) return;
        lastRowTs = now;

        if (hit === 1) enterEdit();
        else if (hit === 2) saveEdit();
        else if (hit === 3) cancelEdit();
        else if (hit === 4) clearEdit();
      };

      const installEditButton = () => {
        const ws = node.widgets || [];
        const old = ws.find((w) => w && w.name === "ibc_edit");
        if (old) {
          editRef = old;
          return;
        }

        const btn = {
          name: "ibc_edit",
          type: "ibc_action",
          value: false,
          options: { serialize: false },
          y: 0,
          last_y: 0,
          computeSize(width) {
            return [width, SEG_H];
          },
          draw(ctx, n, width, y) {
            const g = rowGeom(n);
            const top = y + 1;
            const h = g.h;
            const on = !!(n._ibc && n._ibc.edit);
            const th = uiTheme(n);

            ctx.save();
            ctx.font = "12px sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";

            if (!on) {
              drawPills(ctx, g, top, h, [
                {
                  label: tx("editLines"),
                  fill: th.fill,
                  stroke: th.stroke,
                  strokeHi: th.strokeHi,
                  color: th.text,
                },
              ]);
            } else {
              drawPills(ctx, g, top, h, [
                {
                  label: tx("saveExit"),
                  fill: "#3a5f8a",
                  stroke: "#6fa8dc",
                  strokeHi: "#a9d2f0",
                  color: "#ffffff",
                },
                {
                  label: tx("discardExit"),
                  fill: th.fill,
                  stroke: th.stroke,
                  strokeHi: th.strokeHi,
                  color: th.text,
                },
                {
                  label: tx("clearExit"),
                  fill: "#552a2a",
                  stroke: "#9c5858",
                  strokeHi: "#c98a8a",
                  color: "#f0c6c6",
                },
              ]);
            }
            ctx.restore();
          },
          mouse(e, pos, n) {
            const t = e && e.type;
            if (t !== "pointerdown" && t !== "mousedown") return false;
            const b = (n.widgets || []).find((x) => x && x.name === "ibc_edit");
            if (!b || !(b.last_y > 0)) return false;
            if (pos[1] < b.last_y - 2 || pos[1] > b.last_y + SEG_H + 2) return false;
            const g = rowGeom(n);
            if (pos[0] < g.x - 2 || pos[0] > g.x + g.w + 2) return false;
            const hit = n._ibc && n._ibc.edit ? 2 + slotAt(pos[0], g.x, g.w, 3) : 1;
            if (n._ibcRunEditRow) n._ibcRunEditRow(hit);
            return true;
          },
        };

        ws.push(btn);
        editRef = btn;
      };

      node._ibcRunEditRow = runEditRow;

      // ---------------------------------------------- 缩放：交给框架自己的机制
      // 官方节点的缩放不是节点自己算的：processMouseDown 里先问
      // node.findResizeDirection(x, y) 命中了哪个角，然后由画布层的指针拖拽接管
      // （指针捕获在 canvas 元素上），所以拖到节点外面松手也不会断，松手后光标自动还原。
      // 我们要做的只有两件事：把右下角判定范围放大一点，以及在缩放期间别抢事件。
      const origFindResize = node.findResizeDirection;
      node.findResizeDirection = function (x, y) {
        const lx = x - this.pos[0];
        const ly = y - this.pos[1];
        if (
          lx > this.size[0] - RESIZE_GRAB && lx <= this.size[0] &&
          ly > this.size[1] - RESIZE_GRAB && ly <= this.size[1]
        ) {
          return this.resizable === false ? undefined : "SE";
        }
        return typeof origFindResize === "function"
          ? origFindResize.call(this, x, y)
          : undefined;
      };

      // 框架缩放的上下限来自 computeSize()，这里再加一道最小尺寸，防止拖成一条缝
      const origSetSize = node.setSize;
      node.setSize = function (size) {
        const w = Math.max(MIN_W, size[0]);
        const h = Math.max(MIN_H, size[1]);
        return origSetSize.call(this, [w, h]);
      };

      const inGrabCorner = (pos) =>
        pos[0] > node.size[0] - RESIZE_GRAB && pos[1] > node.size[1] - RESIZE_GRAB;

      // ---------------------------------------------- 鼠标事件
      node.onMouseDown = function (e, pos) {
        const k = hitSaveRow(pos);
        if (k >= 0) {
          doSave(SAVE_SLOTS[k]);
          return true;
        }

        // 编辑模式那一行
        const hitRow = editRowHit(pos);
        if (hitRow) {
          runEditRow(hitRow);
          return true;
        }

        // 右下角：直接放行，让框架按 findResizeDirection 的结果去缩放
        if (inGrabCorner(pos)) return false;

        const bx = boxOf();
        if (!bx || !insideBox(pos, bx.f)) return false;

        if (st.edit) {
          // 编辑模式：压在已有线上 → 删掉；否则在这个位置固定一条新线
          const hit = hitPinned(pos, bx.f);
          if (hit >= 0) {
            st.lines.splice(hit, 1);
          } else {
            // 固定下来这条，颜色 / 粗细就是「拉出来这一刻」属性面板里的值
            st.lines.push({
              x: xThroughPoint(pos, bx.f, st.live.ang),
              ang: st.live.ang,
              w: st.lineW,
              c: st.lineColor,
            });
          }
          st.needMove = { x: pos[0], y: pos[1] };
          st.live.on = false;
          st.delHit = -1;
        } else {
          // 普通模式：单击把浮动线钉在原地
          if (!st.live.on) st.live.x = xThroughPoint(pos, bx.f, st.live.ang);
          st.live.on = true;
          st.live.pinned = true;
          st.keepPinned = false;
          st.needMove = null;
          // 钉住的这条已经参与预览切段了，同步给后端，
          // 否则 segmented 输出里少了它，预览和输出就对不上
          syncLinesToBackend();
        }

        node.setDirtyCanvas(true, true);
        return true;
      };

      node.onMouseMove = function (e, pos) {
        // 缩放进行中：框架在改尺寸，别再动线，也别抢光标
        if (inGrabCorner(pos)) return false;

        // 悬停在哪颗保存按钮上（用来把「保存混合分割图像」右边那行线宽小字点亮）
        const hs = hitSaveRow(pos);
        if (hs !== st.hoverSave) {
          st.hoverSave = hs;
          node.setDirtyCanvas(true, false);
        }

        const bx = boxOf();
        const inside = !!bx && insideBox(pos, bx.f);

        if (!inside) {
          // 鼠标离开图片 → 固定住的那条线留着，浮动线隐藏
          // （已经处于「留着」状态时不重复处理，免得每帧都重绘）
          const kept = st.keepPinned && st.live.pinned;
          if (!kept && (st.live.on || st.live.pinned || st.needMove || st.delHit >= 0)) {
            leaveImage();
            node.setDirtyCanvas(true, true);
          }
          return false;
        }

        // 从外面移回来：解除上次留下的固定，线重新跟随光标
        if (st.keepPinned) {
          st.keepPinned = false;
          st.live.pinned = false;
          syncLinesToBackend();     // 钉住的那条不再算切段线，后端也要跟着去掉
        }

        // 固定后要先挪开一点，浮动线才重新出现，避免和刚钉下的线重叠
        if (st.needMove) {
          const dx = pos[0] - st.needMove.x;
          const dy = pos[1] - st.needMove.y;
          if (Math.hypot(dx, dy) < LIVE_GAP) return false;
          st.needMove = null;
        }

        if (st.edit) {
          const hit = hitPinned(pos, bx.f);
          if (hit !== st.delHit) st.delHit = hit;

          // 光标压在已有线上时收起浮动线，让「点击删除」这一步看得清
          if (hit >= 0) {
            if (st.live.on) {
              st.live.on = false;
              node.setDirtyCanvas(true, true);
            }
            return false;
          }

          st.live.on = true;
          st.live.x = xThroughPoint(pos, bx.f, st.live.ang);
          node.setDirtyCanvas(true, false);
          return false;
        }

        // 普通模式：钉住了就不再跟随
        if (st.live.pinned) return false;

        st.live.on = true;
        st.live.x = xThroughPoint(pos, bx.f, st.live.ang);
        node.setDirtyCanvas(true, false);
        return false;
      };

      // 编辑模式下滚轮只旋转「还没固定」的浮动线。
      // 光标压在已有线上时（那条线显示红色）滚轮不做事——已固定的线只能点击删除，
      // 返回 false 让事件继续走，画布照常缩放。
      node._ibcWheel = function (e, graphPos) {
        const local = [graphPos[0] - node.pos[0], graphPos[1] - node.pos[1]];

        // 光标压在「保存混合分割图像」上时，滚轮 = 调分割线粗细（烤进图片的那根黑线）
        if (hitSaveRow(local) === 1) {
          const d = (e && (e.deltaY || e.detail)) || 0;
          if (!d) return false;
          const next = st.lineW + (d < 0 ? 1 : -1);
          setLineW(next);
          notice(tx("lineWidth", { w: st.lineW }), true);
          return true;
        }

        if (!st.edit) return false;
        const bx = boxOf();
        if (!bx) return false;

        if (!insideBox(local, bx.f)) return false;

        if (hitPinned(local, bx.f) >= 0) return false;

        const dy = (e && (e.deltaY || e.detail)) || 0;
        if (!dy) return false;
        const step = dy < 0 ? ROT_STEP : -ROT_STEP;

        st.live.ang = wrapAng(st.live.ang + step);
        st.live.x = xThroughPoint(local, bx.f, st.live.ang);
        st.live.on = true;
        st.needMove = null;

        node.setDirtyCanvas(true, true);
        return true;
      };

      node.onMouseLeave = function () {
        // 光标交给框架：它每次 mousemove 都会按 resizeDirection / 悬停对象重算
        // 离开节点 → 固定住的线保留，下次移入再解除固定
        if (st.hoverSave !== -1) st.hoverSave = -1;
        leaveImage();
        node.setDirtyCanvas(true, true);
      };

      // 加载 / 新建
      installWidget(outRef);
      hideLinesWidget();
      hidePrefixWidget();
      installEditButton();
      ensurePrefix();
      bindLines();
      st.lineW = readLineW();
      ensureStyleProps();
      normalizeFactorLabel();

      // 上一版还有个 preview_mode 参数（对比 / 混合两个按钮），现在整块删掉了。
      // 旧工作流存的 widgets_values 是 [factor, mode, preview_mode, split_lines, output_lines]，
      // 按新顺序读会把 preview_mode 的标签塞进 split_lines。这里把第 3 项摘掉。
      const migrateWidgetValues = (info) => {
        const vals = info && info.widgets_values;
        if (!Array.isArray(vals) || vals.length !== 5) return;

        const third = String(vals[2] ?? "");
        const last = String(vals[4] ?? "");
        const isOldPreview = (third === "对比" || third === "混合") &&
          OUT_VALUES.indexOf(last) >= 0;
        if (!isOldPreview) return;

        const next = [vals[0], vals[1], vals[3], vals[4]];
        info.widgets_values = next;
        node.widgets_values = next;

        // widgets 已经按旧数组的顺序赋过值了，逐项搬回来
        const setW = (name, v) => {
          const w = (node.widgets || []).find((x) => x && x.name === name);
          if (w && v !== undefined) w.value = v;
        };
        setW("blend_factor", vals[0]);
        setW("blend_mode", vals[1]);
        setW("split_lines", vals[3]);
        setW("output_lines", vals[4]);
      };

      const origOnConfigure = node.onConfigure;
      node.onConfigure = function () {
        const out = typeof origOnConfigure === "function"
          ? origOnConfigure.apply(this, arguments)
          : undefined;
        st.edit = false;
        st.snapshot = null;
        migrateWidgetValues(arguments[0]);
        installWidget(outRef);
        hideLinesWidget();
        hidePrefixWidget();
        installEditButton();
        ensurePrefix();
        bindLines();
        st.lineW = readLineW();
        ensureStyleProps();
        normalizeFactorLabel();
        resetLive();
        node.setDirtyCanvas(true, true);
        return out;
      };

      // 路径编辑是原生输入框，节点删掉时这里没有要清理的东西，不用再包一层 onRemoved

      for (const name of ["blend_factor", "blend_mode"]) {
        const w = node.widgets ? node.widgets.find((x) => x.name === name) : null;
        if (!w) continue;
        const orig = w.callback;
        w.callback = function () {
          const out = typeof orig === "function" ? orig.apply(this, arguments) : undefined;
          node.setDirtyCanvas(true, true);
          return out;
        };
      }

      const origWidgetChanged = node.onWidgetChanged;
      node.onWidgetChanged = function () {
        const out = typeof origWidgetChanged === "function"
          ? origWidgetChanged.apply(this, arguments)
          : undefined;
        node.setDirtyCanvas(true, true);
        return out;
      };

      node.setSize([NODE_W, NODE_H]);
      requestAnimationFrame(() => node.setDirtyCanvas(true, true));
      return ret;
    };

    // -------------------------------------------------- 绘制
    nodeType.prototype.onDrawForeground = function (ctx) {
      const st = this._ibc;
      if (!st) return;

      const r = this._ibcRect();
      if (r.w < 24 || r.h < 24) return;

      for (const w of this.widgets || []) {
        if (w.name === "blend_factor") {
          st.alpha = clamp01(w.value);
        } else if (w.name === "blend_mode") {
          st.cssMode = cssMode(w.value);
        }
      }

      const scale = (app.canvas && app.canvas.ds && app.canvas.ds.scale) || 1;
      const A = st.imgA;
      const B = st.imgB;
      const aReady = A && A.complete && A.naturalWidth > 0;
      const bReady = B && B.complete && B.naturalWidth > 0;

      // 留白区域跟随节点自身背景色
      const bg = this.bgcolor ||
        (typeof LiteGraph !== "undefined" && LiteGraph.NODE_DEFAULT_BGCOLOR) ||
        "#353535";

      ctx.save();
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
      ctx.fillStyle = bg;
      ctx.fillRect(r.x, r.y, r.w, r.h);

      if (!aReady) {
        ctx.fillStyle = uiTheme(this).muted;
        ctx.font = "12px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(tx("emptyPreview"), r.x + r.w / 2, r.y + r.h / 2, Math.max(20, r.w - 8));
        ctx.restore();
        return;
      }

      const f = this._ibcFit(r, A.naturalWidth, A.naturalHeight);
      ctx.drawImage(A, f.x, f.y, f.w, f.h);

      // -------------------------------------------------- 收集线
      const list = [];
      st.lines.forEach((l, i) =>
        list.push({ x: l.x, ang: l.ang, w: l.w, c: l.c, live: false, idx: i })
      );
      if (st.live.on) {
        list.push({ x: st.live.x, ang: st.live.ang, live: true, pinned: st.live.pinned });
      }

      const items = list.map((l) => ({ l, g: lineGeom(l, f) }));

      // 画面上一条线都没有时，在「保存混合分割图像」上滚轮调粗细是看不出效果的，
      // 所以悬停那颗按钮时临时画一条居中的参考线（只画线，不参与切段）。
      if (st.hoverSave === 1 && !st.edit && !st.live.on && !st.lines.length) {
        const ruler = { x: 0.5, ang: 0, live: true, ruler: true, idx: -1 };
        items.push({ l: ruler, g: lineGeom(ruler, f) });
      }

      // -------------------------------------------------- 奇偶交替的 A / 混合结果
      // 每条线贡献一个「法线正方向」的半平面，用 even-odd 填充规则取异或：
      // 被奇数条线覆盖的地方叠上混合结果，偶数条（含 0）保持 A 原图。
      // 合成函数和存图共用，羽化半径按预览缩放折算成同样的视觉比例。
      if (bReady) {
        const kScale = A.naturalWidth ? f.w / A.naturalWidth : 1;
        const par = { alpha: st.alpha, mode: st.cssMode };
        paintSegmented(
          ctx,
          f.x,
          f.y,
          f.w,
          f.h,
          list.map((l) => ({ x: l.x, ang: l.ang })),
          A,
          B,
          par,
          st.feather * kScale
        );
      }

      ctx.restore();

      // -------------------------------------------------- 分割线本身
      // 只画在图片矩形里：图片外面（控件区下方留白、底部尺寸栏、节点左右边缘）一律不画。
      // 端点先沿方向多探出「线宽 + 2」再交给 ctx.clip() 切掉 —— 线的端点如果正好停在
      // 矩形边上，粗斜线出口处会缺掉一个三角口（看着像断了一截），多探出一点就是垂直
      // 贴边的整齐断口。
      const kOut = A.naturalWidth ? f.w / A.naturalWidth : 1;
      // 预览里的线宽 = 输出像素 × 预览缩放（f.w / 原图宽），和存图是同一个比例：
      // 存出来是 N px 的线，在节点里就该正好占 N × kOut 个画布单位（再乘画布缩放 = 屏幕像素）。
      // 之前这里用过 `1 + (N-1) × 缩放` 的补偿式，还带了个 0.3 的下限，结果节点里看着 2.5px、
      // 存出来只相当于 1.4px —— 两边对不上。现在只有「不足 0.75 屏幕像素」时才给可见下限，
      // 免得 1px 的线在小节点里彻底看不见。
      const hair = 0.75 / Math.max(0.05, scale);
      const lwOf = (v) => {
        const n = Number(v);
        const px = Number.isFinite(n) && n > 0 ? n : st.lineW;
        return Math.max(hair, Math.min(LINE_W_MAX, Math.max(LINE_W_MIN, px)) * kOut);
      };
      const lwProp = lwOf(st.lineW);
      // 查看模式固定样式：除以 scale 让它在任何缩放下看上去都是 1px 屏幕像素
      const lwFixed = Math.max(0.5, NORMAL_LINE_W / scale);

      // 一条线「当时定下来的」样式 → 预览像素；旧工作流没存 w/c 就回落到当前属性
      const lineWOf = (l) => lwOf(l && l.w);
      const lineCOf = (l) =>
        typeof l.c === "string" && l.c ? normHexColor(l.c) : st.lineColor;

      // 每条线用哪套样式：
      //   查看模式 · 跟随光标的线 / 单击钉住的线 → 固定 1px 灰色实线，属性改不动它
      //   编辑模式 · 跟着光标的预览虚线         → 当下属性（颜色 + 粗细 + 虚线）
      //   已经拉出来的线（编辑 / 查看模式都一样）→ 它自己的线色 / 线宽，也就是「拉出来那一刻」的设置
      //   悬停「保存混合分割图像」的参考线       → 当下属性，等于预览存出来的那根线
      //   光标压在已有线上准备删除              → 红色高亮，一次性反馈，不占属性
      const styleOf = (l) => {
        if (l.ruler) {
          return { color: withAlpha(st.lineColor, 0.78), width: lwProp, dash: null };
        }
        if (l.live) {
          if (st.edit) {
            return {
              color: withAlpha(st.lineColor, 0.95),
              width: lwProp,
              dash: [5 / scale, 4 / scale],
            };
          }
          return { color: NORMAL_LINE_COLOR, width: lwFixed, dash: null };
        }
        if (st.edit && l.idx === st.delHit) {
          return { color: "rgba(255,107,107,0.95)", width: lineWOf(l), dash: null };
        }
        return { color: lineCOf(l), width: lineWOf(l), dash: null };
      };

      if (items.length) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(f.x, f.y, f.w, f.h);
        ctx.clip();
        for (const it of items) {
          const sty = styleOf(it.l);
          const pad = sty.width + 2;
          const seg = clipLineToRect(it.g, {
            x: f.x - pad,
            y: f.y - pad,
            w: f.w + pad * 2,
            h: f.h + pad * 2,
          });
          if (!seg) continue;
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(seg[0], seg[1]);
          ctx.lineTo(seg[2], seg[3]);
          if (sty.dash) ctx.setLineDash(sty.dash);
          ctx.lineCap = "butt";
          ctx.strokeStyle = sty.color;
          ctx.lineWidth = sty.width;
          ctx.stroke();
          ctx.restore();
        }
        ctx.restore();
      }

      // -------------------------------------------------- 底部信息：分辨率 / 保存结果
      const dim = bReady ? B : A;
      if (dim) {
        ctx.save();
        ctx.font = "11px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";

        let text = `${dim.naturalWidth} × ${dim.naturalHeight}`;
        let color = uiTheme(this).muted;
        if (st.notice && performance.now() < st.notice.until) {
          text = st.notice.text;
          color = st.notice.ok ? "#6fbe7e" : "#e08a8a";
        }
        ctx.fillStyle = color;
        ctx.fillText(text, r.x + r.w / 2, r.infoY, Math.max(20, r.w - 8));
        ctx.restore();
      }
    };

    // 绘制里任何一处抛错都会让整帧失败、节点变白，而且每帧刷一次控制台。
    // 包一层：报一次错就停画，节点至少还是原样，不会被刷屏。
    const ibcDrawFrame = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function (ctx) {
      if (this._ibcDrawErr) return;
      try {
        return ibcDrawFrame.call(this, ctx);
      } catch (err) {
        this._ibcDrawErr = err;
        console.error("[IBC] preview draw failed, stopped repainting (reload the page to retry):", err);
      }
    };

    // -------------------------------------------------- 执行结果
    const onExecuted = nodeType.prototype.onExecuted;
    nodeType.prototype.onExecuted = function (message) {
      const ret = onExecuted ? onExecuted.apply(this, arguments) : undefined;

      const st = this._ibc;
      if (!st) return ret;

      const pick = (key) => {
        const v = (message && message[key]) ?? (message && message.ui && message.ui[key]);
        if (Array.isArray(v) && v.length) return v[0];
        if (v && v.filename) return v;
        return null;
      };

      const a = pick("a_image");
      const b = pick("b_image");

      if (a) {
        const url = viewUrl(a);
        if (st.imgA.src !== url) st.imgA.src = url;
      }
      if (b) {
        const url = viewUrl(b);
        if (st.imgB.src !== url) st.imgB.src = url;
      }

      this.setDirtyCanvas(true, true);
      return ret;
    };
  },
});
