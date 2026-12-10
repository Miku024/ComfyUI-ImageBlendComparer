"""ComfyUI-ImageBlendComparer

带实时预览的图像混合对比节点：
拖动 blend_factor / blend_mode 时，前端立即用 CSS 混合模式重绘预览，无需重新排队。
"""

import logging

from .nodes import ImageBlendComparer, ImageBlendComparerViewer
from .save_api import register as register_save_api

# 节点内「保存」按钮走 /ibc/save，直接把合成好的 PNG 写盘，不经过 Queue。
# 路由注册失败（PromptServer 还没起来 / aiohttp 版本差异 / 路由名被占用）不能连累整个插件：
# 那样节点本身会一起消失，界面上连报错都没有。这里兜住并打日志 —— 节点照常可用，
# 只是节点内保存按钮失效，用户仍可以用下游的「保存图像」节点。
# register() 内部遇到 PromptServer 未就绪会在后台重试几次，所以正常启动不会走到这里。
try:
    if not register_save_api():
        logging.getLogger(__name__).warning(
            "[ImageBlendComparer] 保存接口尚未就绪（后台会重试）；"
            "节点本身可用，节点内保存按钮在注册成功前不可用"
        )
except Exception:
    logging.getLogger(__name__).exception(
        "[ImageBlendComparer] 保存接口注册失败，节点内保存按钮不可用（节点本身仍可使用）"
    )

NODE_CLASS_MAPPINGS = {
    "ImageBlendComparer": ImageBlendComparer,
    # 仅查看版：只有 image 一个输出，没有分割线编辑，没有「保存混合分割图像」
    "ImageBlendComparerViewer": ImageBlendComparerViewer,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    # 基准名用英文，各语言的显示名由 locales/<lang>/nodeDefs.json 提供，
    # 跟随「设置 → Comfy → 语言」（默认自动检测浏览器语言）
    # 名字前面的 fufu 是固定的前缀，方便在节点库里一眼找到这两个节点
    "ImageBlendComparer": "fufu Image Blend Comparer",
    "ImageBlendComparerViewer": "fufu Image Blend Comparer (View Only)",
}

WEB_DIRECTORY = "./web"

__all__ = [
    "NODE_CLASS_MAPPINGS",
    "NODE_DISPLAY_NAME_MAPPINGS",
    "WEB_DIRECTORY",
]
