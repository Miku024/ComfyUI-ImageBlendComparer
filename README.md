ComfyUI-ImageBlendComparer
固定尺寸图像对比 + 实时混合节点，交互风格参考 rgthree Image Comparer

## ✨ 功能简介
- 图像对比：鼠标划过生成分割线，单击锁定分割线
- 图像混合：`blend_factor`、`blend_mode` 实时控制A、B图混合效果
- 多分割线编辑：可添加多条任意角度分割线，滚轮调整倾斜角度，奇偶段交替展示原图/混合图
- 一键保存：两个保存按钮直接输出图片，无需入队列；支持将分割线渲染进图片，可调整线宽、颜色、羽化
- 双输出：`image` 完整混合图、`segmented` 分段交替图，可直接对接下游节点
- 中英双语，跟随ComfyUI语言设置自动切换

> ⚠️ 前置要求：**关闭 Nodes 2.0（Modern Node Design）**，否则预览面板空白失效，rgthree对比器同样有这个限制。App Builder模式不推荐使用。
<img width="500" alt="image" src="https://github.com/user-attachments/assets/c6d0cf26-0dcc-42cd-a572-9d8b50363f13" />

<img width="500" alt="image" src="https://github.com/user-attachments/assets/128a1469-7af7-41cc-877d-142a75300683" />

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
| filename_prefix | 保存文件名前缀，支持相对路径/绝对路径 |
| line_width | 分割线宽度，1~24px |
| line_color | 分割线颜色，支持十六进制色号 |
| line_feather | 分割边缘羽化，0~64 |

### 输出
- `image`：完整混合图像
- `segmented`：按分割线交替分段图像

## 🖱️ 交互操作
- 鼠标划过预览：浮动分割线跟随光标
- 单击预览：锁定当前分割线
- 编辑分割线：新增、点击删除已有分割线，滚轮旋转浮动线
- 保存混合图像：输出整张混合图（不带分割线）
- 保存混合分割图像：输出分段图，渲染分割线；鼠标悬停该按钮滚轮调线宽

## 🧩 使用流程
连接image_a、image_b → 执行一次队列加载预览 → 调节混合参数、添加分割线 → 点击按钮保存；需要下游节点接收图像再入队执行。
<img width="600" alt="image" src="https://github.com/user-attachments/assets/5e18d7eb-0ee4-4980-9bca-6331227a4b8a" />



## 🧪 支持混合模式
normal、multiply、screen、overlay、darken、lighten、color-dodge、color-burn、hard-light、soft-light、difference、exclusion、add、subtract、hue、saturation、color、luminosity

## 📁 项目文件结构
```
ComfyUI-ImageBlendComparer/
├── __init__.py
├── nodes.py
├── save_api.py
├── locales/
│   ├── en/nodeDefs.json
│   └── zh/nodeDefs.json
└── web/
    └── blend_comparer.js
```
