// 滚轮事件的全局捕获与分发。
// 编辑模式下滚轮要改角度、blend_factor 那一行要改数值，都不能让它缩放画布。
// 各版本前端对 node.onMouseWheel 的调用时机不一致，这里直接在 window 上捕获，
// 命中检测交给节点自己（node._ibcWheel），处理完就掐掉事件传播。
// Ctrl + 滚轮仍然放行（照常缩放）。
// 三个 `../`：本文件在 /extensions/<name>/lib/，退三层才到站点根的 /scripts/app.js
import { app } from "../../../scripts/app.js";

let bound = false;

export function ensureWheelBinding() {
  if (bound) return;
  bound = true;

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
