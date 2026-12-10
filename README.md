# ComfyUI-ImageBlendComparer    更方便调试的图像混合节点
<img width="2000" height="900" alt="PixPin_2026-12-11_04-24-02" src="https://github.com/user-attachments/assets/a362cf0d-74ca-4588-950d-ea6c499073ba" />

 **总共两个节点：**
 
💡 **fufu ImageBlend Comparer(ViewOnly)：** 融合了图像混合节点和图像对比节点并在此基础上增加了旁路存图和可实时调整透明度的滑块。

💡 **fufu ImageBlend Comparer：** 综合节点，在fufu ImageBlend Comparer(ViewOnly)的基础上加上一个编辑功能——使用多条可以360°旋转的分割线分割图像。可以快速实现以下效果：

<img width="200" alt="image" src="https://github.com/user-attachments/assets/a0405f75-5215-44a1-b4ef-f04656cc3153" />




> ⚠️ **必须关闭 Nodes 2.0（Modern Node Design）**&#8203;，没有支持新的画布，不要开nodes2.0，否则预览区空白。
> 
> 位置：设置 → Comfy → Nodes 2.0；左侧菜单底部的 `Nodes 2.0` 开关也行。
> App Builder 模式下会被强制开启，不要在该模式下使用。

## 两个节点

节点库里搜 `fufu` 就能找到：

| 节点 | 输出 | 保存按钮 | 编辑分割线 |
| --- | --- | --- | --- |
| `fufu 图像混合对比` | `image` + `segmented` | 2 个 | 有 |
| `fufu 图像混合对比（仅查看）` | `image` | 1 个 | 无 |

仅查看版是主节点做减法：预览、混合公式、鼠标对比、滚轮微调、保存路径全部一致，
只是不需要分段结果时不必多接一根线。

## 功能

- **对比**：鼠标划过预览，分割线跟着走；单击钉住。
- **混合**：`blend_factor` / `blend_mode` 实时生效，不用重新排队。
- **多条分割线**：任意条、任意角度，滚轮转倾斜角，奇偶段交替显示原图 / 混合图。
- **双输出**：`image` 整幅混合图，`segmented` 分段交替图，可直接接下游节点。
- **存盘不排队**：底部按钮直接把画面写成 PNG；存出的 PNG 内嵌 workflow，
  拖回 ComfyUI 能还原整张图（和官方「保存图像」一致）。
- **中英双语**：跟随 ComfyUI 的语言设置自动切换。

## 安装

放进 `ComfyUI/custom_nodes`：

    cd ComfyUI/custom_nodes
    git clone https://github.com/Miku024/ComfyUI-ImageBlendComparer.git

重启 ComfyUI。依赖只有自带的 torch / numpy / Pillow，无额外包。
只改前端 JS 时刷新页面即可；改过 `.py` 必须重启进程。

## 参数

| 参数 | 说明 |
| --- | --- |
| `image_a` | 底图，偶数段显示这一张 |
| `image_b` | 叠加层 |
| `blend_factor` | 混合强度 0~1 |
| `blend_mode` | 18 种混合模式，见下 |
| `filename_prefix` | 存盘文件名，**只能落在 output 目录内**，规则同官方「保存图像」，支持 `%width%` `%height%` `%year%` 等占位符 |

节点属性（右键 → Properties）：`split_line_color` 线色（`#000000`、`#4ac` 均可）、
`split_line_alpha` 透明度（`0.72` 或 `72`）。

`split_lines` / `output_lines` 是前端与旧工作流的通道，界面上折叠不显示，不影响结果。

## 交互

- 划过预览 → 浮动线跟随光标；单击 → 钉住
- 「编辑分割线」（仅主节点）→ 单击加线、点已有线删除、滚轮转角度
- 光标停在 `blend_factor` 那一行上下滚轮 → 微调，一格一个 step，按 `Shift` 走 5 格
- 「保存混合图像」→ 纯混合图；「保存混合分割图像」→ 分段图并把线一起画上去
  （1px，颜色与透明度跟预览完全一致）
  
💡如果要指定保存位置，请从节点属性中设置
  <img width="852" height="147" alt="批注 2026-12-11 042825" src="https://github.com/user-attachments/assets/615f4885-6208-425e-842e-e748f20c1598" />


## 混合模式

normal、multiply、screen、overlay、darken、lighten、color-dodge、color-burn、
hard-light、soft-light、difference、exclusion、add、subtract、hue、saturation、color、luminosity

预览、`segmented` 输出、存出的 PNG 走同一套公式：非分离模式按 W3C 的 `SetLum` / `SetSat` 实现，
`subtract` 前端逐像素对齐，三处结果一致。

## 说明

- 预览是 canvas 自绘；A / B 两图由后端先写成 PNG 放到 ComfyUI temp 目录再交给前端，
  所以不需要额外接图片节点。
- 前端拆成入口 `web/blend_comparer.js` + `web/lib/`（几何、样式、自绘控件、合成、文案、滚轮），
  `lib/` 里都是纯函数，可以脱离浏览器单独测试。
- 存盘走 `/ibc/save`，和执行图无关：不触发上游重跑，点一下 output 目录里就有文件。
  该接口没有鉴权，**不要把 ComfyUI 端口直接暴露到公网**。

## 许可

MIT
