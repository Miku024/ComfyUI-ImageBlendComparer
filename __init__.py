"""ComfyUI-ImageBlendComparer

带实时预览的图像混合对比节点：
拖动 blend_factor / blend_mode 时，前端立即用 CSS 混合模式重绘预览，无需重新排队。
"""

from .nodes import ImageBlendComparer
from .save_api import register as register_save_api

# 节点内「保存」按钮走 /ibc/save，直接把合成好的 PNG 写盘，不经过 Queue
register_save_api()

NODE_CLASS_MAPPINGS = {
    "ImageBlendComparer": ImageBlendComparer,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    # 基准名用英文，各语言的显示名由 locales/<lang>/nodeDefs.json 提供，
    # 跟随「设置 → Comfy → 语言」（默认自动检测浏览器语言）
    "ImageBlendComparer": "Image Blend Comparer",
}

WEB_DIRECTORY = "./web"

__all__ = [
    "NODE_CLASS_MAPPINGS",
    "NODE_DISPLAY_NAME_MAPPINGS",
    "WEB_DIRECTORY",
]
