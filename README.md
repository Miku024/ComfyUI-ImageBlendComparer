# ComfyUI-ImageBlendComparer

滑块调节即时反馈的**图像混合**节点。

<img width="2000" height="900" alt="节点预览" src="https://github.com/user-attachments/assets/a362cf0d-74ca-4588-950d-ea6c499073ba" />

## 两个节点

- 💡 **fufu Image Blend Comparer (View Only)**&#8203; —— 图像混合 + 旁路存图：`blend_factor` / `blend_mode` 实时生效，底部按钮直接把画面写成 PNG，不经过队列。
- 💡 **fufu Image Blend Comparer** —— 在它基础上加「编辑分割线」：任意条、任意角度的分割线把画面切成奇偶段，交替显示原图 / 混合结果。可以快速实现以下效果：

<img width="200" alt="分割线切段效果" src="https://github.com/user-attachments/assets/a0405f75-5215-44a1-b4ef-f04656cc3153" />

> ⚠️ **必须关闭 Nodes 2.0（Modern Node Design）**&#8203;。本节点用 canvas 自绘，新版渲染不执行自绘代码，开着会看到空白预览区。
>
> 位置：设置 → Comfy → Nodes 2.0；左侧菜单底部的 `Nodes 2.0` 开关同样可以。
> App Builder 模式会自动把它打开，不要在该模式下使用。
## 可调节的节点属性

| 属性 | 说明 |
| --- | --- |
| `filename_prefix` | 存盘路径，**只能写在 `output` 内**，规则同官方「保存图像」。例：`混合图像-%year%%month%%day%%hour%%minute%%second%` |
| `split_line_color` | 分割线颜色，`#000000`、`#000`、`#4ac` 均可；仅主节点可见 |
| `split_line_alpha` | 分割线透明度，`0.72` 或 `72` 都行；仅主节点可见 |
| `wheel_band_px` | 图片外侧滚轮环宽度（屏幕像素，默认 5，`0` 关闭，上限 64）；两个节点都生效 |
<img height="180" alt="image" src="https://github.com/user-attachments/assets/f50dcbd2-cdb1-4d9a-a182-2f6736878add" />

## 节点对照

节点库里搜 `fufu` 就能找到：

| 节点 | 输出 | 保存按钮 | 编辑分割线 |
| --- | --- | --- | --- |
| `fufu 图像混合对比` | `image` + `segmented` | 2 个 | 有 |
| `fufu 图像混合对比（仅查看）` | `image` | 1 个 | 无 |

仅查看版是主节点做减法：预览、混合公式、存图路径完全一致，只是没有分割线对比和 `segmented` 输出，
不需要分段结果时少接一根线，也不会误点到「编辑分割线」。

## 功能

- **实时混合**：`blend_factor` / `blend_mode` 改完立刻重绘，不用重新排队。
- **滚轮调透明度**：光标停在 `blend_factor` 那一行上下滚，或直接放在图片外侧那圈留白上滚（默认 5px），视线不用离开画面。
- **对比**（仅主节点）：鼠标划过预览，分割线跟随光标；单击钉住；鼠标移出仍保留。
- **多条分割线**（仅主节点）：任意条、任意角度，滚轮转倾斜角，奇偶段交替显示原图 / 混合图。
- **双输出**：`image` 整幅混合图，`segmented` 分段交替图。
- **存盘不排队**：底部按钮直接把画面写成 PNG；PNG 内嵌 workflow，拖回 ComfyUI 能还原整张图。
- **中英双语**：跟随 ComfyUI 语言设置自动切换。

## 安装以及使用

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/Miku024/ComfyUI-ImageBlendComparer.git

进入ComfyUI
节点库里搜 `fufu` 一般就能找到两个节点

