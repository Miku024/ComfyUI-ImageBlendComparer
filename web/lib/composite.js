// 切段合成：预览和存图共用同一条路径，保证所见即所得。
// 依赖 ./geo.js 的 lineGeom，只碰 Canvas2D，不依赖 ComfyUI。
import { lineGeom } from "./geo.js";

const CSS_MODES = new Set([
  "normal", "multiply", "screen", "overlay", "darken", "lighten",
  "color-dodge", "color-burn", "hard-light", "soft-light",
  "difference", "exclusion", "hue", "saturation", "color", "luminosity",
]);

export function modeKey(label) {
  const raw = String(label ?? "normal").trim();
  return raw.split(/\s+/).pop().toLowerCase();
}

// 后端 blend_mode 的标签是「中文名 english_key」，取最后一段当 key
export function cssMode(label) {
  const key = modeKey(label);
  if (key === "normal") return "source-over";
  if (CSS_MODES.has(key)) return key;
  if (key === "add") return "plus-lighter";
  // subtract 不是 canvas 的 composite op，paintSegmented 里走逐像素实现
  if (key === "subtract") return "subtract";
  return "source-over";
}

const ibcScratch = {
  subA: null, subB: null, subOut: null, addMix: null,
};

// 逐像素 / 整层合成最多处理多少像素（按设备像素算）。超了就别硬算，
// 调用方退回 composite op 的近似结果 —— 近似总比卡死主线程好。
const RASTER_MAX_PIXELS = 64_000_000;

export function ibcScratchCanvas(key, w, h) {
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
// 蒙版透明度直接折进 α。预览和存图走的是同一条路径。
//
// layer 是「被蒙版裁过的 B」：(w, h) 由调用方按设备像素决定，蒙版外是透明的。
export function paintSubtract(ctx, ox, oy, ow, oh, A, layer, alpha) {
  const w = Math.max(1, layer.width);
  const h = Math.max(1, layer.height);
  if (!A) return false;
  if (w * h > RASTER_MAX_PIXELS) return false;   // 极端大图别硬算，退回近似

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

// add 以前直接用 plus-lighter，但它的公式是 min(1, a + α·b)，
// 后端是 a·(1-α) + α·clip(a+b) —— α<1 时两边对不上（a=b=0.8、α=0.5：
// plus-lighter 给 1.0，后端给 0.9）。这里按后端公式分两步：
//   mix = clip(a + b)          A 打底，用 lighter 把（被蒙版裁过的）B 加上去
//   结果 = mix·α + a·(1-α)     贴着画布上已有的 A 按 α 盖一层
// 蒙版外 layer 是透明的，mix 就等于 a，盖一层仍然是 a，不用特判。
export function paintAdd(ctx, ox, oy, ow, oh, A, layer, alpha) {
  const w = Math.max(1, layer.width);
  const h = Math.max(1, layer.height);
  if (!A) return false;
  if (w * h > RASTER_MAX_PIXELS) return false;   // 极端大图别硬算，退回 plus-lighter 近似

  // 注意：每次 ibcScratchCanvas 都会清空，所以这里只取一次引用，别重复调用
  const mix = ibcScratchCanvas("addMix", w, h);
  const mc = mix.getContext("2d");
  mc.drawImage(A, 0, 0, w, h);
  mc.globalCompositeOperation = "lighter";
  mc.drawImage(layer, 0, 0);
  mc.globalCompositeOperation = "source-over";

  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = alpha;
  ctx.drawImage(mix, ox, oy, ow, oh);
  ctx.restore();
  return true;
}

// scale 是「花到画布上的物理像素 / CSS 像素」的倍数（HiDPI 预览时是 2）。
// 不传就是 1（存图路径，本来就是原生分辨率）。
export function paintSegmented(ctx, ox, oy, ow, oh, lines, A, B, par, scale) {
  if (!B) return;

  // 逐像素 / 整层合成的离屏画布按设备像素开。以前统一按 CSS 像素开，
  // HiDPI 屏上等于「先降采样再放大」，subtract 和 add 的细节会糊，
  // 而且和存图（原生分辨率）的结果对不上。
  const k = Number(scale) > 0 ? Number(scale) : 1;
  const bw = Math.max(1, Math.round(ow * k));
  const bh = Math.max(1, Math.round(oh * k));

  const isSub = par.mode === "subtract";
  const isAdd = par.mode === "plus-lighter" || par.mode === "add";
  // 退化路径用的 composite op：subtract 没有对应 op，退回 difference
  const fallbackOp = isSub ? "difference" : (isAdd ? "plus-lighter" : par.mode);

  // 路径按目标画布尺寸算：主画布调用前已经 translate 过，原点在图片左上角；
  // 离屏层则直接用设备像素。两种情况都从 (0, 0) 起算。
  const buildPath = (c, W, H) => {
    const g0 = { x: 0, y: 0, w: W, h: H };
    const L = (W + H) * 4;
    c.beginPath();
    for (const l of lines) {
      const g = lineGeom(l, g0);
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

  // 只在图片矩形内合成：每条线的半平面会一直延伸出去，不裁就会盖到预览的
  // 留白区（缓存命中时最外层那句 drawImage 恰好把它裁掉了，非缓存路径没有）。
  ctx.save();
  ctx.beginPath();
  ctx.rect(ox, oy, ow, oh);
  ctx.clip();
  try {
    // 没有线：整幅叠加
    if (!lines.length) {
      if (isSub || isAdd) {
        const layer = ibcScratchCanvas("subB", bw, bh);
        layer.getContext("2d").drawImage(B, 0, 0, bw, bh);
        const done = isSub
          ? paintSubtract(ctx, ox, oy, ow, oh, A, layer, par.alpha)
          : paintAdd(ctx, ox, oy, ow, oh, A, layer, par.alpha);
        if (done) return;
      }
      ctx.save();
      ctx.globalCompositeOperation = fallbackOp;
      ctx.globalAlpha = par.alpha;
      ctx.drawImage(B, ox, oy, ow, oh);
      ctx.restore();
      return;
    }

    // subtract / add 需要先拿到「被蒙版切过」的 B，再整层算，不能直接走 composite op
    if (isSub || isAdd) {
      const layer = ibcScratchCanvas("subB", bw, bh);
      const lctx = layer.getContext("2d");
      lctx.save();
      buildPath(lctx, bw, bh);
      lctx.clip("evenodd");
      lctx.drawImage(B, 0, 0, bw, bh);
      lctx.restore();
      const done = isSub
        ? paintSubtract(ctx, ox, oy, ow, oh, A, layer, par.alpha)
        : paintAdd(ctx, ox, oy, ow, oh, A, layer, par.alpha);
      if (done) return;
    }

    ctx.save();
    ctx.translate(ox, oy);
    buildPath(ctx, ow, oh);
    ctx.clip("evenodd");
    ctx.globalCompositeOperation = fallbackOp;
    ctx.globalAlpha = par.alpha;
    ctx.drawImage(B, 0, 0, ow, oh);
    ctx.restore();
  } finally {
    ctx.restore();
  }
}
