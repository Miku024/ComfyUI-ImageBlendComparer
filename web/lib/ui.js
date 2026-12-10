// 画布上那几排自绘按钮的尺寸与绘制。只用标准 Canvas2D API，不依赖 ComfyUI。

export const SEG_H = 20;   // 与 ComfyUI 默认 widget 行高一致
export const SEG_X = 10;   // 左右各留 10px，和 blend_factor / blend_mode 对齐
export const PILL_GAP = 4; // 一行多个按钮时的间隙
export const INFO_H = 17;  // 底部尺寸文字占高

// 圆角矩形路径
export function rr(ctx, x, y, w, h, r) {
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

// 与 slider / combo 严格等宽的可用区
export function rowGeom(node) {
  const maxW = Math.max(40, node.size[0] - SEG_X * 2);
  const ref = (node.widgets || []).find((w) => w && w.name === "blend_mode");
  let w = maxW;
  if (ref && typeof ref.width === "number" && ref.width > 0) {
    w = Math.min(ref.width, maxW);
  }
  return { x: SEG_X, w, h: SEG_H - 2 };
}

// 一行 n 个等宽按钮：第 k 个的 x / 宽度
export function pillBox(g, k, n) {
  const gap = n > 1 ? PILL_GAP : 0;
  const w = (g.w - gap * (n - 1)) / n;
  return { x: g.x + k * (w + gap), w };
}

// 点在 n 等分里的第几格
export function slotAt(x, gx, gw, n) {
  return Math.min(n - 1, Math.max(0, Math.floor((x - gx) / (gw / n))));
}

export function drawPills(ctx, g, top, h, items) {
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
    // 英文标签比中文长，给一个宽度上限，超了就让 canvas 横向压一点，不往隔壁按钮上溢
    ctx.fillText(it.label, b.x + b.w / 2, top + h / 2 + 0.5, Math.max(12, b.w - 8));
  });
}
