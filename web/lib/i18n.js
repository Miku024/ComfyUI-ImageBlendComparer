// 前端语言判定 + 画布文案字典。
// 节点名 / 说明走 ComfyUI 官方的 i18n（locales/<lang>/nodeDefs.json），
// 跟着「设置 → Comfy → 语言」走，那一项的默认值是「自动检测浏览器语言」。
// 画在画布上的按钮和提示前端翻不到（自定义前端组件的 i18n 还没开放），
// 这里自己判断一次再查字典。

// 注意这一行是三个 `../`：扩展被挂在 /extensions/<name>/<file>，
// 从 /extensions/<name>/lib/ 往上退三层才到站点根，/scripts/app.js 在那里。
// （入口 web/blend_comparer.js 在 /extensions/<name>/，退两层就够，所以是 `../../`。）
import { app } from "../../../scripts/app.js";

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
    saveHint: "Writes the image straight to the filename_prefix path, no queue needed",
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
    saveHint: "点击直接把图片写到 filename_prefix 指定的位置，不需要入队列",
  },
};

// blend_mode 下拉框的显示名。
// 后端的选项值是「中文名 english_key」这种混排（它是协议的一部分，老工作流存的就是这串
// 字符串，改了会 "Value not in list"），但**显示**可以按界面语言换：
// ComfyUI 的 COMBO widget 支持 options.getOptionLabel，画布上的文字和下拉菜单都走它，
// 提交给后端的值不变。所以英文界面看到的是 Multiply，中文界面是正片叠底。
// key 与 CSS mix-blend-mode / nodes.py 的 BLEND_MODE_LABELS 一一对应。
const MODE_NAMES = {
  normal: { en: "Normal", zh: "正常" },
  multiply: { en: "Multiply", zh: "正片叠底" },
  screen: { en: "Screen", zh: "滤色" },
  overlay: { en: "Overlay", zh: "叠加" },
  darken: { en: "Darken", zh: "变暗" },
  lighten: { en: "Lighten", zh: "变亮" },
  "color-dodge": { en: "Color Dodge", zh: "颜色减淡" },
  "color-burn": { en: "Color Burn", zh: "颜色加深" },
  "hard-light": { en: "Hard Light", zh: "强光" },
  "soft-light": { en: "Soft Light", zh: "柔光" },
  difference: { en: "Difference", zh: "差值" },
  exclusion: { en: "Exclusion", zh: "排除" },
  add: { en: "Add", zh: "相加" },
  subtract: { en: "Subtract", zh: "相减" },
  hue: { en: "Hue", zh: "色相" },
  saturation: { en: "Saturation", zh: "饱和度" },
  color: { en: "Color", zh: "颜色" },
  luminosity: { en: "Luminosity", zh: "明度" },
};

// 传进来的是机器 key（"multiply"）；认不出来就原样返回，不让它变成空白
export function modeLabel(key) {
  const n = MODE_NAMES[String(key ?? "").trim().toLowerCase()];
  if (!n) return String(key ?? "");
  return currentLang() === "zh" ? n.zh : n.en;
}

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
let langCache = { at: -1e9, lang: "en" };
function currentLang() {
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (now - langCache.at < 500) return langCache.lang;
  const lang = resolveLang(rawLocale());
  langCache = { at: now, lang };
  return lang;
}

// {name} 这种占位符在调用处替换，语序不同的语言也不用在外面拼字符串
export function tx(key, vars) {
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
