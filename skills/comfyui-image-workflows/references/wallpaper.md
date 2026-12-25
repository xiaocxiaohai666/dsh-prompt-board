# 17. 静态壁纸链路（2026-12-22/23 实测）

> 动态壁纸链路（Wan2.2 图生视频、ComfyUI-wallpaper-engine WebGL 场景）已按作者要求卸载（2026-12-23）：模型、节点包、工作流与输出不再保留；以下只保留静态部分。

## 分派

| 需求 | 工作流（工作流库下） | 说明 |
|---|---|---|
| 保脸超分 | `通用\36-upscale-4k-wallpaper.json` | Remacri 4x + `ImageScaleToTotalPixels`（保比例，不拉伸） |
| 扩成手机比例 | `通用\37-outpaint-wallpaper.json` | 512-inpainting-ema，顶部外扩 480 → 1440×3200 |
| 补质感 | `通用\38-sd15-tile-detail.json` | majicMIX + ControlNet Tile，denoise 0.15 |
| 动漫桌面壁纸 1440p | `Krea2\41-anime-wallpaper-1440p.json` | Krea2 turbo → 4x-AnimeSharp → 2560×1440 |
| 动漫桌面壁纸 4K | `Krea2\45-anime-wallpaper-4k.json` | 同 41 号，输出 3840×2160 |

## 硬坑（实跑验证）

- **Outpaint 的 denoise 必须 1.0**：`VAEEncodeForInpaint` + denoise<1.0 时遮罩区只出灰块。
- **只往没有人体肢体的一侧扩**：原图底缘有半只手，向下扩会顺着续画出畸形手；只向上扩 480 时书架衔接无接缝。
- **SD1.5 + Tile 会改脸**：dn 0.4 明显换脸（眼型、唇色、耳环颜色都变），dn 0.2 仍轻微美颜；只建议 dn≤0.15，或保脸只用 36。
- **36 用 `ImageScaleToTotalPixels` 保比例**：固定 `ImageScale` 到 3840×2160 且 crop disabled 会把竖图拉伸；要换比例走 37 扩图。
- **动漫 41**：1536×864（16:9）/ 8步 / cfg 1 / euler+simple，`4x-AnimeSharp` 放大后 lanczos 到 2560×1440；角色放左或右，另一侧留白给图标。

## 节点与模型

- 静态链路不依赖额外自定义节点包。
- 模型落点：512-inpainting-ema → `checkpoints\`；`control_v11f1e_sd15_tile_fp16` → `controlnet\`（从 SD WebUI 目录复制）；`4x-AnimeSharp.pth` → `upscale_models\`。

实测成品在 `ComfyUI\output\DSH\`：36-wallpaper-4k_00002_.png、37-outpaint-top480_00001_.png、38-tile-detail-dn015_00001_.png、41-anime-wallpaper-1440p_00001_.png、45-anime-wallpaper-4k_00001_.png。
