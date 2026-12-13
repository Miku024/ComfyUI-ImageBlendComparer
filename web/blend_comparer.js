import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// 纯函数都搬到了 ./lib/ 下，这个文件只负责节点本身的生命周期：
// 建节点 → 装控件 → 画预览 → 处理鼠标 / 滚轮 → 处理执行结果 → 保存。
// 注意 "../../scripts/app.js" 的层数不是随便写的：ComfyUI 没有 importmap，
// 靠的是扩展被挂在 /extensions/<name>/<file>，往上退两层正好到站点根的 /scripts/app.js。
// 所以本文件（直接在 web/ 下）用 `../../`，lib/ 里的文件要多退一层，用 `../../../`。
import { tx, modeLabel } from "./lib/i18n.js";
import { cssMode, paintSegmented, modeKey } from "./lib/composite.js";
import { ensureWheelBinding } from "./lib/wheel.js";
import {
  clamp01, wrapAng, lineGeom, xThroughPoint, distToLine, clipLineToRect,
} from "./lib/geo.js";
import {
  LINE_COLOR_PROP, LINE_COLOR_DEFAULT, LINE_ALPHA_PROP, LINE_ALPHA_DEFAULT,
  SPLIT_LINE_W, SPLIT_LINE_HOT, LEGACY_STYLE_PROPS,
  normHexColor, normAlpha, nodeLineRgba, uiTheme,
} from "./lib/style.js";
import { SEG_H, INFO_H, rowGeom, slotAt, drawPills } from "./lib/ui.js";

const TARGET = "ImageBlendComparer";
// 仅查看版：同一个预览与交互，但只有 image 一个输出、只有一个保存按钮、没有编辑分割线。
// 两个节点共用这一份前端代码，差异集中在下面的 isViewer 分支里。
const VIEWER = "ImageBlendComparerViewer";

const NODE_W = 340;
const NODE_H = 630;

// 旧版 output_lines 的两个中文值：只在「识别旧工作流」时用到，见 normOutputLines
const OUT_VALUES = ["带线条输出", "隐藏线条输出"];

// output_lines 现在存机器值（with_lines / hidden_lines），不再把中文当协议。
// 旧工作流里存的是中文，加载时必须换掉：这个值会跟着 prompt 一起提交，
// 后端的 combo 只认机器值，不然报 "Value not in list" 直接不给跑。
function normOutputLines(v) {
  const s = String(v ?? "").trim();
  if (s === "hidden_lines" || s === OUT_VALUES[1]) return "hidden_lines";
  return "with_lines";
}

// 底部两个按钮：点击即落盘，不经过 Queue
//   mark = true 的那个会把分割线本身一起烤进图片
// 文字在绘制时才取，切语言后不用重建这两个对象
const SAVE_SLOTS = [
  { get label() { return tx("saveBlend"); }, withLines: false, mark: false },
  { get label() { return tx("saveSplit"); }, withLines: true, mark: true },
];
const SAVE_GAP = 260;   // 两个入口（widget.mouse / onMouseDown）双触发去抖

const PREFIX_PROP = "filename_prefix";  // 保存路径存在 node.properties 里
const PREFIX_DEFAULT = "ComfyUI";       // 路径为空时的兜底值
// 图片外侧那圈滚轮判定区的宽度（屏幕像素），也存 node.properties，方便日后按像素调；
// 0 = 关掉这一圈（只留滑轨行），不要写负数。
const BAND_PROP = "wheel_band_px";
const BAND_MAX = 64;      // 上限，防止误写一个巨大值把整块节点都变成判定区
const RESIZE_GRAB = 20;   // 右下角缩放判定范围（框架原生 resizeHandleSize = 15）
const MIN_W = 240;
const MIN_H = 300;

const ROT_STEP = 5;       // 滚轮每格旋转角度（度）
const HIT_PX = 6;         // 命中已有分割线的像素距离
const LIVE_GAP = 6;       // 固定一条线后，鼠标要移动多远浮动线才重新出现
const WHEEL_BAND_PX = 5;  // 图片外侧滚轮环的默认宽度（像素，存 properties 后可改）

// 画布缩放：图片矩形是节点局部单位，判断「几个屏幕像素」要折算成局部单位
function canvasScale() {
  const s = Number(app && app.canvas && app.canvas.ds && app.canvas.ds.scale);
  return Number.isFinite(s) && s > 0 ? s : 1;
}

// 后端执行完回传的图片信息 → 可以 <img src> 的地址
function viewUrl(info) {
  if (!info || !info.filename) return "";
  const q = new URLSearchParams({
    filename: info.filename,
    subfolder: info.subfolder ?? "",
    type: info.type ?? "temp",
  });
  return api.apiURL("/view?" + q.toString());
}

app.registerExtension({
  name: "ImageBlendComparer.LivePreview",

  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== TARGET && nodeData.name !== VIEWER) return;
    ensureWheelBinding();

    // true = 仅查看版：跳过编辑分割线、只留第一个保存按钮、节点矮一行
    const isViewer = nodeData.name === VIEWER;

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
        lines: [],                                        // 已固定的线 [{x, ang}]
        live: { on: false, x: 0.5, ang: 0, pinned: false }, // 跟随鼠标的浮动线
        snapshot: null,     // 进编辑模式时的快照，用于「不保存退出」
        alpha: 0.5,
        cssMode: "multiply",
        edit: false,        // 编辑模式
        needMove: null,     // 固定后，鼠标要离开这个点 LIVE_GAP 才重现浮动线
        delHit: -1,         // 编辑模式下光标悬停到的已有线（点击即删除）
        keepPinned: false,  // 固定住的线被鼠标移出过，下次移入时解除固定
        notice: null,       // 底部信息条临时提示（保存结果等）
      });

      let outRef = null;
      let editRef = null;
      let lastRowTs = 0;

      // 仅查看版只有「保存混合图像」：没有 segmented 输出，也就没有切段图可存
      const saveSlots = isViewer ? SAVE_SLOTS.slice(0, 1) : SAVE_SLOTS;

      // ---------------------------------------------- 分割线数据
      // 线只有几何：位置 + 角度。样式是全局固定的，不随线存。
      // （旧工作流里可能还带着 w / c，读的时候直接丢掉，见 bindLines）
      const copyLines = (src) => src.map((l) => ({ x: l.x, ang: l.ang }));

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
            });
          }
        }

        st.lines = out;
        syncLinesToBackend();
      };

      // 写 node.properties 统一走 setProperty：litegraph 的 setProperty 会通知属性面板，
      // 并把工作流标脏（不标脏的话改完保存路径 / 线集合，关标签页前的「未保存」提示不亮，
      // 用户的设置会悄悄丢掉）。老前端没有这个方法时退回直接写。
      const writeProp = (k, v) => {
        if (!node.properties) node.properties = {};
        if (typeof node.setProperty === "function") {
          try {
            node.setProperty(k, v);
          } catch (err) {
            // 个别版本在 onConfigure 阶段不让 setProperty，退回直接写
          }
        }
        if (!node.properties) node.properties = {};
        if (node.properties[k] !== v) node.properties[k] = v;
      };

      // 编辑过程中只改内存，点「保存并退出」才写回 properties
      const persistLines = () => {
        writeProp("ibc_lines", copyLines(st.lines));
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
          if (isSave) ref.value = "hidden_lines";
          return true;
        }

        // 保留工作流里存下来的值，widgets_values 索引和顺序都不变。
        // 保存按钮例外：它只是两个动作，value 恒为 hidden_lines，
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
        writeProp(PREFIX_PROP, s);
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
          // 面板里可能存成 "#ABC" / "abc" / 空串，这里统一成 "#rrggbb"，认不出就回默认色
          const c = normHexColor(value, LINE_COLOR_DEFAULT);
          if (!this.properties) this.properties = {};
          if (this.properties[LINE_COLOR_PROP] !== c) this.properties[LINE_COLOR_PROP] = c;
          this.setDirtyCanvas(true, true);
        } else if (name === LINE_ALPHA_PROP) {
          const a = normAlpha(value);
          if (!this.properties) this.properties = {};
          if (this.properties[LINE_ALPHA_PROP] !== a) this.properties[LINE_ALPHA_PROP] = a;
          this.setDirtyCanvas(true, true);
        }
        return out;
      };

      // ---------------------------------------------- 分割线线色 / 透明度（节点属性）
      // 只作用于「存图时烤进去的那条线」和画布上的分割线本身，不参与切段。
      const readLineColor = () =>
        normHexColor(node.properties ? node.properties[LINE_COLOR_PROP] : "", LINE_COLOR_DEFAULT);

      const readLineAlpha = () =>
        normAlpha(node.properties ? node.properties[LINE_ALPHA_PROP] : LINE_ALPHA_DEFAULT);

      const lineRgba = () => nodeLineRgba(node);

      // 新建节点 / 打开旧工作流时补齐这两个属性，属性面板里才会出现这两行
      const ensureLineStyleProps = () => {
        if (!node.properties) node.properties = {};
        // 老工作流里如果有 line_color（上一版的属性），先搬过来再用，别让用户白设一次
        if (!node.properties[LINE_COLOR_PROP] && typeof node.properties.line_color === "string") {
          const legacy = normHexColor(node.properties.line_color, "");
          if (legacy) node.properties[LINE_COLOR_PROP] = legacy;
        }
        node.properties[LINE_COLOR_PROP] = readLineColor();
        node.properties[LINE_ALPHA_PROP] = readLineAlpha();
      };

      // 滚轮环宽度也进 properties：默认 5，用户可以按像素改（0 = 关掉这一圈）。
      // 只在缺失 / 非法时才补，别把人手动调的值冲掉。
      const ensureBandProp = () => {
        if (!node.properties) node.properties = {};
        const raw = node.properties[BAND_PROP];
        const v = Number(raw);
        if (raw === undefined || raw === null || raw === "" || !Number.isFinite(v) || v < 0) {
          writeProp(BAND_PROP, WHEEL_BAND_PX);
        }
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

      // 上一版开放过 line_width / line_color / line_feather 三个属性，后来改成固定样式。
      // 现在颜色和透明度换成了 split_line_color / split_line_alpha，老键名已经没有意义：
      // 留着它们属性面板会画出改半天没反应的输入框，所以在加载时清掉。
      const stripLegacyStyleProps = () => {
        if (!node.properties) return;
        for (const k of LEGACY_STYLE_PROPS) {
          if (k in node.properties) delete node.properties[k];
        }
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
      // 线本身只有几何，样式固定，存图时按屏幕上的观感换算粗细。
      const collectSaveLines = () => {
        const out = st.lines.map((l) => ({ x: l.x, ang: l.ang }));
        if (st.live.on && st.live.pinned) {
          out.push({ x: st.live.x, ang: st.live.ang });
        }
        return out;
      };

      // 屏幕上的线是固定的 SPLIT_LINE_W 个屏幕像素。
      // 存图时按「预览缩放 × 画布缩放」把它折算回输出像素，存出来的线在视觉上等粗；
      // 折算结果不足 1 像素时保底 1，免得大图上的细线直接消失。
      const bakedLineWidth = () => {
        const bx = boxOf();
        const kOut = bx && st.imgA.naturalWidth ? bx.f.w / st.imgA.naturalWidth : 1;
        const sc = (app.canvas && app.canvas.ds && app.canvas.ds.scale) || 1;
        return Math.max(1, SPLIT_LINE_W / Math.max(0.02, kOut * sc));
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

      // 滑块渲染出来是「<label>  <value>」。某些状态下 blend_factor 的 label 被写成了
      // 「blend_factor: 0.50」这种自带数值的字符串，原生渲染再把值画一遍，同一行就出现
      // 两个 0.50。这里把 label 换成「写入即清洗」的访问器：不管谁往里塞，存下来的只有名字，
      // 和 widget 名一样时留空，交给原生渲染回落到名字。
      const FACTOR_LABEL_TAIL = /[:：]\s*[-+]?\d*\.?\d+\s*$/;
      const normalizeFactorLabel = () => {
        const w = (node.widgets || []).find((x) => x && x.name === "blend_factor");
        if (!w) return;

        const clean = (v) => {
          const s = typeof v === "string" ? v.replace(FACTOR_LABEL_TAIL, "").trim() : v;
          return s === w.name ? "" : s;
        };

        if (w._ibcLabelHook) {
          w._ibcLabel = clean(w._ibcLabel);
          return;
        }
        w._ibcLabelHook = true;
        w._ibcLabel = clean(typeof w.label === "string" ? w.label : "");
        Object.defineProperty(w, "label", {
          configurable: true,
          enumerable: true,
          get() { return this._ibcLabel; },
          set(v) {
            this._ibcLabel = clean(v);
          },
        });
      };

      // blend_mode 的选项值是「中文名 english_key」这种混排。它是协议的一部分 ——
      // 老工作流存的、后端 combo 认的都是这串字符串，改成纯 key 会让旧图报
      // "Value not in list"，所以值不动，只换**显示名**。
      // ComfyUI 的 COMBO widget 支持 options.getOptionLabel：控件上那行文字和点开的
      // 下拉菜单都走它（逐帧求值，切语言立刻生效），提交给后端的值仍是原字符串。
      // 于是英文界面看到 Multiply，中文界面看到正片叠底。
      // 不支持这个扩展点的老前端会照旧显示混排，不算回退。
      const localizeModeWidget = () => {
        const w = (node.widgets || []).find((x) => x && x.name === "blend_mode");
        if (!w) return;
        if (!w.options || typeof w.options !== "object") w.options = {};
        if (w._ibcModeLabel) return;
        w._ibcModeLabel = true;
        w.options.getOptionLabel = (v) => modeLabel(modeKey(v));
      };

      // 悬停提示只保留在节点上（标题区 / 描述），参数控件一律不出提示。
      // 前端 NodeTooltip 的取值是 `widget.tooltip ?? nodeDef.inputs[name].tooltip`，
      // 用 `??` 而不是 `||`，所以这里把 widget.tooltip 定义成空字符串就能拦住整条链路：
      // showTooltip('') 直接 return，既不会回落到后端写的参数说明，也不会盖住下面一行控件。
      // 不能用直接赋值 —— 有的 widget 的 tooltip 是只有 getter 的访问器（例如保存按钮那行
      // 返回 tx("saveHint")），严格模式下赋值会抛 TypeError。
      const silenceWidgetTooltips = () => {
        for (const w of node.widgets || []) {
          if (!w) continue;
          try {
            Object.defineProperty(w, "tooltip", {
              configurable: true,
              enumerable: true,
              get() { return ""; },
              set() {},
            });
          } catch (e) {
            // 真的定义不上就算了，最多是某个控件还带着悬停提示，不影响功能
          }
        }
      };

      // 画布上的标题加 fufu 前缀，两个节点一眼就能找到。
      // display_name 里已经带了前缀（locales），正常情况下这里什么都不做；
      // 只有在标题仍是「默认值」时才补 —— 有的前端 / 翻译插件会把标题退回节点类型名。
      // 用户自己改过标题（不等于任何一个默认值）就不碰，title 会跟着工作流存下来。
      const TITLE_PREFIX = "fufu";
      const DEFAULT_TITLES = isViewer
        ? ["ImageBlendComparerViewer", "Image Blend Comparer (View Only)", "图像混合对比（仅查看）"]
        : ["ImageBlendComparer", "Image Blend Comparer", "图像混合对比"];
      const ensureTitle = () => {
        const cur = typeof node.title === "string" ? node.title.trim() : "";
        if (!cur) return;
        if (cur.toLowerCase().startsWith(TITLE_PREFIX)) return;
        if (DEFAULT_TITLES.indexOf(cur) < 0) return;
        node.title = TITLE_PREFIX + " " + cur;
      };

      // 按原图分辨率离屏重画一遍，和预览共用 paintSegmented 与同一组样式常量，
      // 所以存出来的文件里切段和分割线跟屏幕上看到的是同一套结果。
      // mark = true 时把分割线本身也画上去（半透明钢蓝，1 屏幕像素折算回输出像素）。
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

        paintSegmented(ctx, 0, 0, w, h, lines, A, B, par);

        if (mark && lines.length) {
          // 分割线本身：颜色 / 透明度与预览完全相同，只画在图片范围内
          const f = { x: 0, y: 0, w, h };
          const lw = bakedLineWidth();
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, w, h);
          ctx.clip();
          ctx.lineCap = "butt";
          for (const l of lines) {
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
            ctx.strokeStyle = lineRgba();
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
        const B = st.imgB;
        // 两个输入都得在：只有 A 的时候 buildComposite 会直接返回纯 A 的图，
        // 那样「保存混合图像」会静默存成一张没混合过的图，比报错更难查
        if (!A || !A.complete || !A.naturalWidth ||
            !B || !B.complete || !B.naturalWidth) {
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

          // 先把 workflow 交给后端换个 token（图片通道保持纯二进制流式），
          // 后端落盘时把它写进 PNG 文本块 —— 存出来的图拖回 ComfyUI 能还原整张图，
          // 和官方 SaveImage 的行为一致。失败不影响存图，只是少个文本块。
          const wid = "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
          try {
            await fetch(api.apiURL("/ibc/meta?token=" + wid), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ workflow: app.graph.serialize() }),
            });
          } catch (err) {
            console.warn("[IBC] workflow metadata skipped", err);
          }

          const url = api.apiURL(
            "/ibc/save?prefix=" + encodeURIComponent(prefix) + "&wid=" + wid
          );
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
        value: "hidden_lines",
        options: {},
        // 前端悬停提示的顺序是：先读 widget.tooltip，取不到才去 nodeDef 里按 widget 名字
        // 查 inputs[name].tooltip。这颗假 widget 顶着 output_lines 的名字，
        // 不显式覆盖就会把后端那条「Deprecated…」的参数说明吸过来。
        get tooltip() {
          return tx("saveHint");
        },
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
          // 仅查看版只有一个按钮，占满整行；完整版是两个平分
          drawPills(ctx, g, top, h, saveSlots.map((s) => ({
            label: s.label,
            fill: th.fill,
            stroke: th.stroke,
            strokeHi: th.strokeHi,
            color: th.text,
          })));
          ctx.restore();
        },
        mouse(e, pos) {
          const t = e && e.type;
          if (t !== "pointerdown" && t !== "mousedown") return false;
          const k = hitSaveRow(pos);
          if (k < 0) return false;
          doSave(saveSlots[k]);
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
        return slotAt(pos[0], g.x, g.w, saveSlots.length);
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
          doSave(saveSlots[k]);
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

        // 仅查看版没有分割线：图片区域不接管点击，交给框架正常选中 / 拖动节点
        if (isViewer) return false;

        const bx = boxOf();
        if (!bx || !insideBox(pos, bx.f)) return false;

        if (st.edit) {
          // 编辑模式：压在已有线上 → 删掉；否则在这个位置固定一条新线
          const hit = hitPinned(pos, bx.f);
          if (hit >= 0) {
            st.lines.splice(hit, 1);
          } else {
            // 样式是固定的，这里只记几何
            st.lines.push({
              x: xThroughPoint(pos, bx.f, st.live.ang),
              ang: st.live.ang,
            });
          }
          st.needMove = { x: pos[0], y: pos[1] };
          st.live.on = false;
          st.delHit = -1;
          // 编辑过程中线集合也可能变（新增 / 删除）。这里顺手同步一次，
          // 否则此刻入队执行，segmented 输出用的还是进编辑前的线，和画面不符。
          syncLinesToBackend();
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
        // 仅查看版没有分割线，光标在图片上不需要任何跟随 / 固定逻辑
        if (isViewer) return false;

        // 缩放进行中：框架在改尺寸，别再动线，也别抢光标
        if (inGrabCorner(pos)) return false;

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

      // blend_factor 那一行的命中判定。widget.last_y 是上一帧画控件时记下的节点局部坐标，
      // 还没画过（缺失 / 为 0）就返回 null —— 否则会在节点标题栏上误吃滚轮。
      const factorRowHit = (local) => {
        const w = (node.widgets || []).find((x) => x && x.name === "blend_factor");
        if (!w) return null;
        const top = Number(w.last_y);
        if (!Number.isFinite(top) || top <= 0) return null;
        const h = (w.size && Number(w.size[1])) || SEG_H;
        if (local[1] < top - 1 || local[1] > top + h + 1) return null;
        if (local[0] < 2 || local[0] > node.size[0] - 2) return null;
        return w;
      };

      // 环宽从 node.properties 读，缺省回落到默认值。改属性立刻生效，不用重建节点。
      const readBandPx = () => {
        const raw = node.properties ? node.properties[BAND_PROP] : undefined;
        if (raw === undefined || raw === null || raw === "") return WHEEL_BAND_PX;
        const v = Number(raw);
        if (!Number.isFinite(v) || v < 0) return WHEEL_BAND_PX;
        return Math.min(v, BAND_MAX);
      };

      // 图片外侧那一圈「滚轮带」：宽度按屏幕像素算（readBandPx），换算成节点局部单位
      // 要除以画布缩放。四边各自裁到节点边框为止 —— 图片贴边的那一侧外扩量自然变成 0，
      // 也就等于「这块留白不存在就不启用」，和节点/图片尺寸无所谓。
      const bandHit = (local, f) => {
        if (!f) return false;
        if (insideBox(local, f)) return false;    // 图片内部不算，滚轮留给画布缩放
        const px = readBandPx();
        if (px <= 0) return false;                // 0 = 关闭这一圈
        const want = px / canvasScale();
        const l = Math.min(want, Math.max(0, f.x));
        const t = Math.min(want, Math.max(0, f.y));
        const r = Math.min(want, Math.max(0, node.size[0] - (f.x + f.w)));
        const b = Math.min(want, Math.max(0, node.size[1] - (f.y + f.h)));
        if (l <= 0 && t <= 0 && r <= 0 && b <= 0) return false;
        return (
          local[0] >= f.x - l && local[0] <= f.x + f.w + r &&
          local[1] >= f.y - t && local[1] <= f.y + f.h + b
        );
      };

      // 把 blend_factor 按格微调（一格 = widget 自己的 step，默认 0.01；Shift 一次走 5 格）。
      // 返回 true 表示值确实变了。
      const nudgeFactor = (fw, dir, mult) => {
        const opt = fw.options || {};
        const min = Number.isFinite(Number(opt.min)) ? Number(opt.min) : 0;
        const max = Number.isFinite(Number(opt.max)) ? Number(opt.max) : 1;
        const stp = Number(opt.step) > 0 ? Number(opt.step) : 0.01;
        const prev = Number(fw.value);
        let next = prev + dir * stp * mult;
        next = Math.min(max, Math.max(min, Math.round(next / stp) * stp));
        next = Number(next.toFixed(4));
        if (next === prev) return false;

        fw.value = next;
        // 两条通知都发：widget.callback 给监听 widget 的扩展，
        // node.onWidgetChanged 给用新版 API 的前端 / 别的插件。
        if (typeof fw.callback === "function") fw.callback(next, app.canvas, node, [0, 0]);
        if (typeof node.onWidgetChanged === "function") {
          try {
            node.onWidgetChanged(fw.name, next, prev, fw);
          } catch (err) {
            // 第三方实现抛错不该影响滚轮本身
          }
        }
        node.setDirtyCanvas(true, true);
        return true;
      };

      // 滚轮做三件事：滑轨行微调 blend_factor、图片外侧窄环微调 blend_factor、
      // 编辑模式下旋转浮动线。光标压在已有线上时（那条线显示红色）滚轮不做事 ——
      // 已固定的线只能点击删除，返回 false 让事件继续走，画布照常缩放。
      node._ibcWheel = function (e, graphPos) {
        const local = [graphPos[0] - node.pos[0], graphPos[1] - node.pos[1]];

        // 光标压在 blend_factor 那一行（截图里那条滑轨）→ 滚轮微调数值，不用去拖那个小圆点。
        const fw = factorRowHit(local);
        if (fw) {
          const dy0 = (e && (e.deltaY || e.detail)) || 0;
          if (!dy0) return true;
          nudgeFactor(fw, dy0 < 0 ? 1 : -1, e && e.shiftKey ? 5 : 1);
          return true;   // 吃掉滚轮，别让画布跟着缩放
        }

        // 非编辑模式（含仅查看版）：图片外侧那圈留白也认滚轮，视线在图上时不用再跑上去瞄滑轨。
        // 编辑模式不走这条 —— 那里的滚轮要留给「旋转浮动线」。
        // 右下角是缩放抓手，先让出去，免得想拖尺寸结果改了数值。
        if (!st.edit) {
          const fb = boxOf();
          if (fb && !inGrabCorner(local) && bandHit(local, fb.f)) {
            const dyb = (e && (e.deltaY || e.detail)) || 0;
            if (!dyb) return true;
            const bw = (node.widgets || []).find((x) => x && x.name === "blend_factor");
            if (!bw) return false;
            nudgeFactor(bw, dyb < 0 ? 1 : -1, e && e.shiftKey ? 5 : 1);
            return true;   // 同样吃掉滚轮
          }
          return false;
        }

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
        if (isViewer) return;   // 没有浮动线要收
        // 光标交给框架：它每次 mousemove 都会按 resizeDirection / 悬停对象重算
        // 离开节点 → 固定住的线保留，下次移入再解除固定
        leaveImage();
        node.setDirtyCanvas(true, true);
      };

      // 加载 / 新建
      installWidget(outRef);
      hideLinesWidget();
      hidePrefixWidget();
      if (!isViewer) installEditButton();   // 仅查看版没有编辑分割线这一行
      ensurePrefix();
      ensureLineStyleProps();
      ensureBandProp();
      if (!isViewer) bindLines();           // 仅查看版没有分割线，不加载也不写回线集合
      stripLegacyStyleProps();
      normalizeFactorLabel();
      localizeModeWidget();
      fixOutputLines();
      ensureTitle();
      silenceWidgetTooltips();   // 必须放在最后：installWidget / installEditButton 建的 widget 也要覆盖到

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

        const next = [vals[0], vals[1], vals[3], normOutputLines(vals[4])];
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
        setW("output_lines", normOutputLines(vals[4]));
      };

      // output_lines 的值会跟 prompt 一起提交，后端只认机器值。
      // 旧工作流的 widgets_values 里存的是中文，这里就地改写（widget 值和缓存数组都改，
      // 前者决定提交内容，后者决定再保存时写回工作流的内容）。
      // 用函数声明而不是 const 箭头：onNodeCreated 末尾就要调它，声明会提升，const 不会。
      function fixOutputLines() {
        const w = (node.widgets || []).find((x) => x && x.name === "output_lines");
        if (w) {
          const v = normOutputLines(w.value);
          if (w.value !== v) w.value = v;
        }
        const arr = node.widgets_values;
        if (Array.isArray(arr)) {
          for (let i = 0; i < arr.length; i++) {
            if (typeof arr[i] === "string" && OUT_VALUES.indexOf(arr[i]) >= 0) {
              arr[i] = normOutputLines(arr[i]);
            }
          }
        }
      }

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
        if (!isViewer) installEditButton();
        ensurePrefix();
        ensureLineStyleProps();
        ensureBandProp();
        if (!isViewer) bindLines();
        stripLegacyStyleProps();
        normalizeFactorLabel();
        localizeModeWidget();
        fixOutputLines();
        ensureTitle();
        silenceWidgetTooltips();   // configure 后 widget 可能被重建，钩子会丢，这里补上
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

      // 仅查看版少一行（没有「编辑分割线」），高度也少一行
      node.setSize([NODE_W, isViewer ? NODE_H - SEG_H - 6 : NODE_H]);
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

      // -------------------------------------------------- 收集线
      // 仅查看版不做分割线对比：这里恒为空集，paintSegmented 收到空线集就整幅叠加，
      // 预览就是纯粹的混合结果（和它唯一的 image 输出一致），下面画线那一段也自动跳过。
      const list = [];
      if (!isViewer) {
        st.lines.forEach((l, i) => list.push({ x: l.x, ang: l.ang, live: false, idx: i }));
        if (st.live.on) {
          list.push({ x: st.live.x, ang: st.live.ang, live: true, pinned: st.live.pinned });
        }
      }

      const items = list.map((l) => ({ l, g: lineGeom(l, f) }));

      // -------------------------------------------------- 奇偶交替的 A / 混合结果（离屏缓存）
      // 每条线贡献一个「法线正方向」的半平面，用 even-odd 填充规则取异或：
      // 被奇数条线覆盖的地方叠上混合结果，偶数条（含 0）保持 A 原图。
      // 合成函数和存图共用。
      //
      // 为什么缓存：LiteGraph 只要鼠标在画布上动一下就整帧重画，这个函数是每帧都跑的，
      // 每帧要 drawImage(A) + 裁切 + 复合 B，subtract 模式还要逐像素 getImageData /
      // putImageData。这里按「输入签名」把结果缓存成一张位图，签名没变就直接贴回去；
      // 签名变了照旧重画，所以画面和以前一样，只是不再重复算。
      // 缓存画布按「画布单位 × 真实设备缩放」开，贴回来是 1:1，不会糊。
      const devScale = (() => {
        try {
          const s = Math.abs(ctx.getTransform().a);
          if (s > 0) return s;
        } catch (err) {
          // 极老的前端没有 getTransform，退回节点缩放
        }
        return Math.max(0.01, scale);
      })();
      const cw = Math.max(1, Math.round(f.w * devScale));
      const ch = Math.max(1, Math.round(f.h * devScale));

      // 像素太多就不缓存（放大到很大时缓存画布本身就很占显存，不划算）
      let sig = null;
      if (cw * ch <= 16000000) {
        sig =
          cw + "x" + ch + "|" + st.alpha.toFixed(4) + "|" + st.cssMode + "|" +
          (bReady ? "1" : "0") + "|" + A.src + "|" + (bReady ? B.src : "");
        for (const l of list) sig += "|" + l.x.toFixed(5) + "," + l.ang.toFixed(4);
      }

      const cache = (st.cache = st.cache || { sig: null, cv: null });

      if (sig && cache.sig === sig && cache.cv) {
        ctx.drawImage(cache.cv, f.x, f.y, f.w, f.h);
      } else {
        let target = ctx;
        let cv = null;
        if (sig) {
          cv = cache.cv || (cache.cv = document.createElement("canvas"));
          const cc = cv.getContext("2d");
          if (cv.width !== cw || cv.height !== ch) {
            cv.width = cw;              // 改尺寸会自动清空画布，并把状态重置成默认值
            cv.height = ch;
          } else {
            // 必须先回到单位变换再清，否则用的是上一帧留下的 translate(-f.x, -f.y)，
            // 清不到左上角那一块，会留下上一帧的残影
            cc.setTransform(1, 0, 0, 1, 0, 0);
            cc.clearRect(0, 0, cw, ch);
          }
          cc.globalAlpha = 1;
          cc.globalCompositeOperation = "source-over";
          cc.scale(devScale, devScale);
          cc.translate(-f.x, -f.y);   // 用和主画布一致的坐标画，下游代码一个字都不用改
          target = cc;
        }

        target.drawImage(A, f.x, f.y, f.w, f.h);

        if (bReady) {
          paintSegmented(
            target,
            f.x,
            f.y,
            f.w,
            f.h,
            list.map((l) => ({ x: l.x, ang: l.ang })),
            A,
            B,
            { alpha: st.alpha, mode: st.cssMode },
            // subtract / add 的逐像素层按这个倍数开到设备分辨率，
            // HiDPI 下才和缓存画布（cw×ch）、和存图结果同分辨率
            devScale
          );
        }

        if (cv) {
          ctx.drawImage(cv, f.x, f.y, f.w, f.h);
          cache.sig = sig;
        } else if (cache.sig) {
          cache.sig = null;
        }
      }

      ctx.restore();

      // -------------------------------------------------- 分割线本身
      // 只画在图片矩形里：图片外面（控件区下方留白、底部尺寸栏、节点左右边缘）一律不画。
      // 端点先沿方向多探出「线宽 + 2」再交给 ctx.clip() 切掉 —— 线的端点如果正好停在
      // 矩形边上，粗斜线出口处会缺掉一个三角口（看着像断了一截），多探出一点就是垂直
      // 贴边的整齐断口。
      //
      // 样式对齐官方 Compare Images：1 屏幕像素的半透明细条，不跟画布缩放变化
      // （所以除以 scale），也没有圆手柄。粗细固定，颜色和透明度读节点属性。
      const lwLine = Math.max(0.5, SPLIT_LINE_W / scale);
      const splitRgba = nodeLineRgba(this);   // 每帧算一次，同一帧里所有线共用一个字符串

      // 三种状态只有颜色和虚实不同，粗细是同一个：
      //   编辑模式 · 跟着光标的预览线   → 虚线（还没固定，虚一下才看得出「预览」）
      //   光标压在已有线上准备删除      → 红色高亮，一次性反馈
      //   其余（普通模式浮动线 / 钉住的线 / 编辑模式已固定的线）→ 同一条半透明细条
      const styleOf = (l) => {
        if (l.live && st.edit) {
          return { color: splitRgba, width: lwLine, dash: [5 / scale, 4 / scale] };
        }
        if (st.edit && l.idx === st.delHit) {
          return { color: SPLIT_LINE_HOT, width: lwLine, dash: null };
        }
        return { color: splitRgba, width: lwLine, dash: null };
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

    // 绘制里任何一处抛错都会让整帧失败、节点变白。
    // 但「报一次错就永久停画」会把一个小错误放大成永久白板（只能刷页面才好），
    // 上一版就是用 lineRgba() 踩了这个坑：一处 ReferenceError → 之后再也不重绘。
    // 所以改成：同一个错误只打一条日志，连续失败到 DRAW_FAIL_LIMIT 帧才熔断，
    // 中间只要有一帧画成功就清零 —— 偶发错误能自动恢复，稳定错误也不会刷屏。
    const DRAW_FAIL_LIMIT = 90;   // 60fps 下大约 1.5 秒

    const ibcDrawFrame = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function (ctx) {
      if (this._ibcDrawErr) return;
      try {
        const ret = ibcDrawFrame.call(this, ctx);
        this._ibcDrawFails = 0;
        return ret;
      } catch (err) {
        const n = (this._ibcDrawFails = (this._ibcDrawFails || 0) + 1);
        if (n === 1) {
          console.error(
            "[IBC] preview draw failed, keep retrying (" + DRAW_FAIL_LIMIT + " frames max):",
            err
          );
        }
        if (n >= DRAW_FAIL_LIMIT) {
          this._ibcDrawErr = err;
          console.error("[IBC] preview draw keeps failing, repaint stopped until page reload:", err);
        }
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
