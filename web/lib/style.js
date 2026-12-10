// 分割线样式 + 节点主题色。
// 分割线的颜色 / 透明度存在 node.properties 里，随工作流保存；粗细固定。

// 对齐 ComfyUI 官方「Compare Images」节点（comfy_extras/nodes_image_compare.py，
// 前端组件 WidgetImageCompare）：它的分割线不是画在图上的一根实体线，而是一层
// 半透明覆盖条 —— 1px、bg-white/30，两张图靠 clip-path 裁切开。
export const SPLIT_LINE_W = 1;                  // 屏幕像素，不随画布缩放变化
export const SPLIT_LINE_HOT = "rgba(255,107,107,0.95)";  // 编辑模式下「点一下会删掉」的高亮

// 线色 / 透明度存在 node.properties 里，随工作流保存：
//   split_line_color = "#4696c8"（也接受不带 # 的写法、三位简写 #4ac）
//   split_line_alpha = 0.72      （0 ~ 1，0 完全透明，1 不透明）
export const LINE_COLOR_PROP = "split_line_color";
export const LINE_COLOR_DEFAULT = "#4696c8";
export const LINE_ALPHA_PROP = "split_line_alpha";
export const LINE_ALPHA_DEFAULT = 0.72;

// 老版本的三个样式属性，现在只用于从旧工作流里清理掉（见 stripLegacyStyleProps）
export const LEGACY_STYLE_PROPS = ["line_width", "line_color", "line_feather"];

// 各种写法都收成 "#rrggbb"；认不出来就回落到默认色，不做静默变黑。
export function normHexColor(v, fallback) {
  const s = String(v ?? "").trim();
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (!m) return fallback || LINE_COLOR_DEFAULT;
  let h = m[1].toLowerCase();
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  return "#" + h;
}

// 透明度统一成 0~1：面板里敲 0.72 就是 72%，敲 72 也当 72%（省得每次自己换算）
export function normAlpha(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return LINE_ALPHA_DEFAULT;
  const x = n > 1 && n <= 100 ? n / 100 : n;
  return Math.min(1, Math.max(0, x));
}

// hex + 透明度 → "rgba(r,g,b,a)"，canvas 和存图共用同一个字符串
export function hexToRgba(hex, alpha) {
  const h = normHexColor(hex, LINE_COLOR_DEFAULT);
  return (
    "rgba(" +
    parseInt(h.slice(1, 3), 16) + "," +
    parseInt(h.slice(3, 5), 16) + "," +
    parseInt(h.slice(5, 7), 16) + "," +
    normAlpha(alpha) +
    ")"
  );
}

// 节点属性 → "rgba(r,g,b,a)"。
// 注意：绘制函数挂在 prototype 上，拿不到 onNodeCreated 闭包里的变量，
// 所以这里必须是模块级函数，靠传进来的 node 自己读属性。
export function nodeLineRgba(node) {
  const p = (node && node.properties) || {};
  return hexToRgba(p[LINE_COLOR_PROP], p[LINE_ALPHA_PROP]);
}

// ---------------------------------------------------------------- 主题色
// 按钮 / 提示文字以前写死成 #1d1d1d / #7d838c，和深色节点背景几乎一个亮度，字看不清。
// 现在直接用 LiteGraph.WIDGET_* —— 也就是官方 widget 自己用的那组颜色，
// 主题一切换（含浅色）前端会改这几个变量，节点不用自己维护两套配色。
// 万一某个版本没有这几个变量，才退回「节点底色 + 文字色按比例混」的老办法。
export function safeHex(v, fb) {
  const s = String(v || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return "#" + s.slice(1).split("").map((c) => c + c).join("");
  }
  return fb;
}

export function hexToRgb(hex) {
  const s = safeHex(hex, "#000000");
  return {
    r: parseInt(s.slice(1, 3), 16),
    g: parseInt(s.slice(3, 5), 16),
    b: parseInt(s.slice(5, 7), 16),
  };
}

export function mixHex(a, b, t) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  const m = (u, v) => Math.round(u + (v - u) * t);
  return `rgb(${m(x.r, y.r)},${m(x.g, y.g)},${m(x.b, y.b)})`;
}

export function uiTheme(node) {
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
