// 纯数学：角度规整、直线几何、直线与矩形求交。
// 不碰 DOM / canvas / ComfyUI，可以脱离浏览器直接单测。

// 混合强度夹到 0~1，非法值退回 0.5（和 blend_factor 的默认值一致）
export function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
}

// 角度规整到 (-180, 180]，滚轮转够一圈就接着往下转，没有硬上限
export function wrapAng(v) {
  let a = Number(v);
  if (!Number.isFinite(a)) a = 0;
  a = ((a + 180) % 360 + 360) % 360;
  return a - 180;
}

// 一条分割线由「法线方向的偏移」+「角度」确定，没有 tan 奇点，任意角度都成立。
// x = 0.5 表示穿过画面中心；ang = 0 是竖线，可以一直转下去。
export function lineGeom(l, f) {
  const A = ((Number(l.ang) || 0) * Math.PI) / 180;
  const n = { x: Math.cos(A), y: -Math.sin(A) };   // 法线
  const d = { x: Math.sin(A), y: Math.cos(A) };    // 方向
  const cx = f.x + f.w / 2;
  const cy = f.y + f.h / 2;
  const s = (Number(l.x) - 0.5) * f.w;
  return { p0: { x: cx + n.x * s, y: cy + n.y * s }, d, n, A };
}

// 让指定角度的线正好穿过光标，反推归一化位置
export function xThroughPoint(pos, f, ang) {
  const A = ((Number(ang) || 0) * Math.PI) / 180;
  const n = { x: Math.cos(A), y: -Math.sin(A) };
  const s = (pos[0] - (f.x + f.w / 2)) * n.x + (pos[1] - (f.y + f.h / 2)) * n.y;
  const x = 0.5 + s / f.w;
  return Math.min(5, Math.max(-4, x));
}

// 点到直线的垂直距离
export function distToLine(pos, g) {
  return Math.abs((pos[0] - g.p0.x) * g.n.x + (pos[1] - g.p0.y) * g.n.y);
}

// 直线与矩形求交（Liang-Barsky），返回可见线段或 null
export function clipLineToRect(g, r) {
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
