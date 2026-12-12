# stable-diffusion

**解决什么**：SD WebUI（7860）这条链路怎么用——7 秒草稿、openpose 关节级骨架控制、局部重绘与修脸、sampler/CFG/denoising/LoRA/ControlNet 参数怎么调，以及 SD 1.5 与 SDXL 的取舍、端口与显存冲突排错。

**什么时候读**：只想快速试构图、要摆特定姿势或改单个关节角度、要局部重绘、调 LoRA 权重、WebUI 起不来。**要写实人像与照片级皮肤/手部**，走 `comfyui-image-workflows`。

**目录**：`SKILL.md`（20 KB，14 节）。

**来源与适配**：作者本机（秋叶整合包 + majicMIX realistic v7）实测。公开化把 SD 根、出图目录、辅助脚本、素材库换成 `$SD_ROOT`、`$OUT_DIR`、`$TOOLS_DIR`、`$ASSET_ROOT`、`$POSE_GALLERY`，用户名换 `<用户名>`。
