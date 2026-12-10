ComfyUI-ImageBlendComparer
固定尺寸图像对比 + 实时混合节点，交互风格参考 rgthree Image Comparer
<img width="1658" height="1006" alt="PixPin_2026-12-09_08-16-06" src="https://github.com/user-attachments/assets/1c9c7798-b9ed-4268-985d-7a8ee9ee73f0" />

## ✨ 功能简介
- 图像对比：鼠标划过生成分割线，单击锁定分割线
- 图像混合：`blend_factor`、`blend_mode` 实时控制A、B图混合效果
- 多分割线编辑：可添加多条任意角度分割线，滚轮调整倾斜角度，奇偶段交替展示原图/混合图
- 一键保存：两个保存按钮直接输出图片，无需入队列；支持将分割线渲染进图片（半透明细条，所见即所得）
- 保存即带工作流：存出的 PNG 内嵌 workflow 文本块，拖回 ComfyUI 能还原整张图（和官方「保存图像」一致）
- 双输出：`image` 完整混合图、`segmented` 分段交替图，可直接对接下游节点
- 中英双语，跟随ComfyUI语言设置自动切换

### 两个节点
节点库里两个名字都带 `fufu` 前缀，搜 `fufu` 就能找到：

| 节点 | 输出 | 保存按钮 | 编辑分割线 |
| ---- | ---- | ---- | ---- |
| `fufu 图像混合对比` | `image` + `segmented` | 两个（混合 / 混合分割） | 有 |
| `fufu 图像混合对比（仅查看）` | 只有 `image` | 一个（混合） | 无 |

仅查看版就是主节点做减法：预览、混合公式、鼠标对比、滚轮微调、保存路径全部一样，
只是不需要分段结果时不用多接一根线、也不用担心误点「编辑分割线」。

> ⚠️ 前置要求：**关闭 Nodes 2.0（Modern Node Design）**，否则预览面板空白失效，rgthree对比器同样有这个限制。App Builder模式不推荐使用。
<img  height="550" alt="PixPin_2026-12-09_07-28-52" src="https://github.com/user-attachments/assets/a490e0e1-7a18-497c-8875-62d58421f4b2" />
<img  height="550" alt="PixPin_2026-12-09_07-32-05" src="https://github.com/user-attachments/assets/8fbd92a5-ed2f-4e3d-8e3e-ff52f82d23b4" />



## 📦 安装
放到 ComfyUI `custom_nodes`，二选一
```bash
cd ComfyUI/custom_nodes
git clone https://github.com/Miku024/ComfyUI-ImageBlendComparer.git
```
或者直接复制整个文件夹放入 `custom_nodes`
- 修改py文件：重启ComfyUI
- 仅修改前端js：刷新浏览器页面即可
- 依赖：仅ComfyUI自带 torch、numpy、pillow，无额外包

## 🎛️ 参数说明
| 参数 | 说明 |
| ---- | ---- |
| image_a | 底图，分割偶数段展示原图 |
| image_b | 叠加图层 |
| blend_factor | 混合强度 0~1 |
| blend_mode | 混合模式（正片叠底、滤色、叠加、差值等） |
| filename_prefix | 保存文件名前缀，**只能是 output 目录下的相对路径**（与官方「保存图像」节点一致，绝对路径和越出 output 的路径会被拒绝），支持 `%width%` `%height%` `%year%` `%month%` `%day%` `%hour%` `%minute%` `%second%` 占位符 |

> `split_lines` / `output_lines` 是给前端和旧工作流用的通道，界面上折叠不显示，值不影响结果。
> `output_lines` 取机器值 `with_lines` / `hidden_lines`；旧工作流里存的中文值会在加载时自动升级，
> 不需要手动改。只有直接把旧 API 格式的 prompt JSON 提交给后端时才需要自己换成机器值。

### 节点属性（右键 → Properties）
| 属性 | 说明 |
| ---- | ---- |
| split_line_color | 分割线颜色，十六进制（`#000000`，`#` 可省，也支持 `#4ac` 简写） |
| split_line_alpha | 分割线透明度，`0.72` 或 `72`（百分数）都行，0 为全透明、1 为不透明 |

### 输出
- `image`：完整混合图像
- `segmented`：按分割线交替分段图像

## 🖱️ 交互操作
- 鼠标划过预览：浮动分割线跟随光标
- 单击预览：锁定当前分割线
- 编辑分割线：新增、点击删除已有分割线，滚轮旋转浮动线
- 混合强度滚轮微调：光标停在 `blend_factor` 那一行（滑轨）上下滚动即可，一格一个 `step`（默认 0.01），按住 `Shift` 一次走 5 格
- 保存混合图像：输出整张混合图（不带分割线）
- 保存混合分割图像：输出分段图并渲染分割线（1px 细条，颜色/透明度与预览完全一致）

> 分割线样式对齐 ComfyUI 官方 `Compare Images` 节点（`comfy_extras/nodes_image_compare.py`）的叠加观感：细、半透明、不抢画面。粗细固定为 1 屏幕像素；颜色和透明度在节点属性里改（`split_line_color` / `split_line_alpha`），改完即时生效，保存时同款烤进图片。

## 🧩 使用流程
连接image_a、image_b → 执行一次队列加载预览 → 调节混合参数、添加分割线 → 点击按钮保存；需要下游节点接收图像再入队执行。

<img height="650" alt="PixPin_2026-12-09_07-33-12" src="https://github.com/user-attachments/assets/3fe1e2ff-4ffe-4bbc-acfd-ceae68187dea" />

## 🧪 支持混合模式
normal、multiply、screen、overlay、darken、lighten、color-dodge、color-burn、hard-light、soft-light、difference、exclusion、add、subtract、hue、saturation、color、luminosity

## 📁 项目文件结构
```
ComfyUI-ImageBlendComparer/
├── __init__.py              节点注册 + 保存接口注册（注册失败只降级，不连累节点）
├── nodes.py                 混合 / 切段 / 预览图，节点本体
├── save_api.py              /ibc/save、/ibc/meta 路由与落盘
├── locales/
│   ├── en/nodeDefs.json
│   └── zh/nodeDefs.json
└── web/
    ├── blend_comparer.js    入口：节点生命周期（建节点 / 绘制 / 鼠标滚轮 / 保存）
    └── lib/                 纯函数，可脱离浏览器单独测试
        ├── geo.js           角度、直线几何、直线与矩形求交
        ├── style.js         分割线颜色与透明度、节点主题色
        ├── ui.js            画布自绘按钮的尺寸与绘制
        ├── composite.js     奇偶切段合成（预览与存图共用）
        ├── i18n.js          画布文案的语言判定与字典
        └── wheel.js         滚轮事件的全局捕获与分发
```

> 前端按职责拆成「入口 + lib」：`blend_comparer.js` 只管节点自己的生命周期，纯函数全部搬进 `lib/`。
> 两点注意：① `web/` 下**所有** `.js` 都会被 ComfyUI 递归列成扩展入口再 import 一次
> （浏览器 ESM 按 URL 缓存，只执行一次，纯导出的模块没有副作用）；② `scripts/app.js` 的相对层数取决于文件所在深度
> —— `web/*.js` 用 `../../scripts/app.js`，`web/lib/*.js` 要用 `../../../scripts/app.js`
> （扩展挂在 `/extensions/<name>/`，退到站点根才能命中 `/scripts/app.js`，ComfyUI 没有 importmap 兜底）。
