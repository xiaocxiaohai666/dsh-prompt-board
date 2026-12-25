---
name: comfyui-node-reference
description: "本机 ComfyUI 0.43.0 一千多个节点的分工、接线与参数速查。触发：节点怎么用、该选哪个采样器、scheduler 选什么、KSampler 参数、LoRA 挂不上、LoraLoader 和 LoraLoaderModelOnly 区别、空 latent 用哪个、ModelSampling 怎么配、ConditioningCombine 和 Concat 区别、区域提示词、遮罩怎么接、放大链怎么搭、VAEDecodeTiled、局部重绘接线、抽帧重绘、StartLoop 循环、ComfySwitchNode 分支。不触发：出图参数与 API 调用（走 comfyui-image-workflows）、成人构图（走 adult-framing）、素材检索（走 person-asset-library）、SD WebUI。"
---

> **通用化说明**：本文件原为作者本机环境（Windows 单机 + 本机 ComfyUI / SD WebUI）的实录，后来只做了脱敏与占位符化，判据与方法未改动。
> 文中的绝对路径已换成占位符，按自己的环境替换即可：
> `$COMFY_ROOT` = ComfyUI 安装目录（含 `models/`、`input/`、`output/`、`custom_nodes/`）；`$COMFY_PORTABLE` = Windows 便携包根（含 `python_embeded/`）；
> `$SD_ROOT` = Stable Diffusion WebUI 根；`$OUT_DIR` = 出图落盘目录；`$ASSET_ROOT` = 自建真片/构图素材库；`$POSE_GALLERY` = 姿势线稿库；
> `$TOOLS_DIR` = 本机辅助脚本目录；`$WORKSPACE` = 工作区；`$PYTHON` / `$ADB` / `$NODE` = 解释器、adb 与 node 可执行文件；`$PROXY_PORT` = 本机代理端口。
> `127.0.0.1:8188`（ComfyUI）、`127.0.0.1:7860`（SD WebUI）是默认本机端口，未做替换。

# ComfyUI 节点参考（本机 0.43.0）

一千多个节点看着吓人，**日常真正会碰的不到 200 个**，其余是同族变体。这份 skill 只给判据和分派，具体表格在 `references/`。

**与 `comfyui-image-workflows` 的分工**：那个管「怎么出一张图」（模型选型、API 调用、耗时、排错）；这个管「节点怎么接、参数填多少」。要出图先看那个，接线卡住了再翻这里。

## 0. 分派

| 你卡在哪 | 读哪份 |
|---|---|
| 采样器选哪个、scheduler 怎么调、蒸馏模型配多少步、guider 什么时候要 | `references/01-采样与调度.md` |
| 加载器选哪个、LoRA 挂法、patch 节点能不能用、空 latent 用哪个、显存怎么省 | `references/02-模型与潜空间.md` |
| 提示词怎么写、区域控制、条件混合、文本处理节点 | `references/03-条件与文本.md` |
| 缩放裁剪、遮罩、合成、放大链、局部重绘接线 | `references/04-图像与遮罩.md` |
| 抽帧重绘、拼视频、3D 渲染、音频处理 | `references/05-视频3D音频.md` |
| 云端 API 节点、循环/分支/参数外提等胶水层 | `references/06-云端与工具.md` |
| 想查某个节点的真实输入输出 | 本文 §5 现场查法 |

## 1. 十条最容易踩的（全部实测，违反就出错）

1. **蒸馏模型（Krea2 turbo / LCM / Lightning）必须 `cfg=1.0` + 少步 + 一阶采样器**。配 `dpmpp_2m` 这类二阶会糊。Krea2 是 8 步。
2. **`ModelSamplingSD3` 接本机三个模型必坏** —— 它把 timestep 再乘 1000，落到 0~10⁶ 区间，出灰图。该用 `ModelSamplingAuraFlow`（Krea2 μ1.15 ≡ α3.16、Qwen μ0.69 ≡ α1.99、MOSS α5.0 ≡ μ1.61）。
3. **DiT 架构不认 SD 系的 patch 节点**：`FreeU` / `FreeU_V2`（KeyError `model_channels`）、`HyperTile` / `TomePatchModel`（KeyError `original_shape`）、`RenormCFG`（无 `in_channels`）全部报错；`PAG` / `PatchModelAddDownscale` 不报错但静默无效。
4. **本机 DiT LoRA 一律用 `LoraLoaderModelOnly`**，不用 `LoraLoader`。36 个 LoRA 里 21 个 DiT 件**没有一个携带文本编码器键**，`LoraLoader` 的 clip 侧输入对它们无意义。只有 SD15/SDXL 那 15 个带 `lora_te*` 的才需要 `LoraLoader`。
5. **`ConditioningCombine` 是加权平均不是相加**：`Σ UNet(x,cᵢ)·mᵢ / Σ mᵢ`。想让两段都满权重生效用 `Concat`（`torch.cat`），别用 Combine。
6. **`ConditioningSetArea` 存的是 `(h//8, w//8, y//8, x//8)` 顺序**，不是 `(x,y,w,h)`。写错不报错，只出怪图。且 `conditioning_set_values` 是覆盖写，所以顺序必须是**先 area 后 strength**。
7. **空 latent 三个模型各用各的**：Krea2 用 `EmptyLatentImage`、Qwen-Image-2.1 用 `EmptySD3LatentImage`、MOSS 用 `EmptyFlux2LatentImage`。用错报维度错或出噪点。
8. **`VAEDecodeTiled` 是 8G 上 Krea2 的默认路径**：Krea2 1024² 整图解码 4.30 GiB → tiled(512/64) 1.07 GiB。Qwen 1.76→0.44、MOSS 1.06→0.27。**显式接 tiled 才真省**——源码的自动 fallback 按「总显存×0.8」算预算，Krea2 1024² 时算出来正好等于整图大小，fallback 实际仍按整图跑。
9. **`APG` 在 cfg=1.0 下不是空操作**，实测把引导放大 1.29 倍（`|modified|/|cond| = 1.2869`）。而 `CFGZeroStar` / `CFGNorm` / `Mahiro` / `TCFG` 在 cfg=1.0 下都是精确空操作。
10. **`SkipLayerGuidance*` 挂 Krea2 上不报错、图能出、完全无效果** —— Krea2 只认 `block_index` 整数键，不认 `("double_block", 7)` 元组键。

## 2. 跨卷速查（要细节翻 references）

### 2.1 采样器：45 个名字，8 个真算法族

`ddim ≡ euler`；四个 `*_gpu` 与不带后缀的数学完全相同（只把 Brownian tree 搬进显存，8G 上多占 40–310 MB）；7 个 `*_cfg_pp` 在 cfg=1.0 时退化成基础采样器。选错的成本是 2–3 倍时间。完整决策表见 `references/01` §1.4。

**本机三个模型的默认组合**：

| 模型 | 采样器 | scheduler | steps | cfg |
|---|---|---|---|---|
| Krea2 turbo | `euler` | `simple` | 8 | 1.0 |
| Qwen-Image-2.1 | `er_sde` | `beta` | 25 | 1.0（要负面词提到 3.0） |
| MOSS-Image | `euler` | `simple` | 50 | 3.0 |

### 2.2 四个 KSampler 的分工

`KSampler` 够用 90% 场景；`KSamplerAdvanced` 做两段接力；`SamplerCustom` 换 sigmas 曲线；**`SamplerCustomAdvanced` 是唯一能换 guider 和 noise 的入口**——要接 `DualCFGGuider`（参考图弱引导 + 文本强引导）、`BasicGuider`、`PerpNegGuider` 只能用这个。

### 2.3 放大链（8G 实测）

`ImageUpscaleWithModel` → `ImageScale` 回目标尺寸。四个模型实测（同图）：

| 模型 | 耗时 | 特点 |
|---|---|---|
| `4x-UltraSharp` | 4.8s | 最锐，写实人像首选 |
| `4x_foolhardy_Remacri` | 4.6s | 通用首选，细节保留好 |
| `4x_NMKD-Siax_200k` | 4.1s | 最柔，低质源用 |
| `RealESRGAN_x4plus` | 4.3s | 最保守 |

2048² 放大链 56.9s 不 OOM；batch=2 是 116.9s。**VAE 解码交叉点在 3072–4096**：4096² plain 450.5s / tiled 113.4s（快 4 倍）。

### 2.4 视频抽帧重绘（本机唯一能跑的视频链）

本机 18 个 video 节点**全部是纯后处理，不需要视频扩散模型**。关键：`VideoFrameSample` 等输出的是 **VIDEO 类型不是 IMAGE**，必须过 `GetVideoComponents` 才能变图像批次；`CreateVideo` 只收 RGB，接 VAEDecode 的 RGBA 会报 `Unexpected numpy array shape (512,512,4)`，中间要插 `SplitImageWithAlpha`。

实测上限：512 下 32 帧 338s（系统内存剩 0.3 GB）；768 下 16 帧 284s。**瓶颈是 16 GB 系统内存不是 8 GB 显存。**

### 2.5 胶水层三件套（搭复杂工作流必用）

- `ComfySwitchNode` + `ComfyAndNode`/`OrNode`/`NotNode` —— **惰性求值**，未选中侧上游完全不执行，8G 上用它挡住第二个大模型避免双载 OOM。
- `StartLoop` / `EndLoop` —— 批量跑不同提示词。`LoopIteration`/`LoopProgress`/`LoopResult` 是引擎自动生成的，**不能手放**。
- `PrimitiveString` / `PrimitiveInt` / `PrimitiveFloat` —— 参数外提，改一处全图生效。

## 3. 本机模型的节点配对

| 模型 | 加载 | 文本编码 | 空 latent | 默认解码 |
|---|---|---|---|---|
| **Qwen-Image-2.1** | `UnetLoaderGGUF` | `TextEncodeQwenImage21`（正/负/空 latent 三输出） | `EmptySD3LatentImage` | `VAEDecode`（1.76 GiB 可接受） |
| **MOSS-Image** | `UNETLoader` | 通用 `CLIPTextEncode` ×2 | `EmptyFlux2LatentImage` | `VAEDecodeTiled` |
| **Krea2 turbo** | `UNETLoader` | 通用 `CLIPTextEncode` + `ConditioningZeroOut` | `EmptyLatentImage` | **`VAEDecodeTiled`**（整图 4.30 GiB） |

`CLIPLoader` 的 `type` 必须选对：Qwen 选 `qwen_image`、MOSS 选 `moss_image`、Krea2 选 `krea2`。**选错不报错，表现为「图完全不听提示词」。**

## 4. 本机缺什么（决定哪些节点标「不可用」）

`checkpoints` / `clip` / `unet` / `style_models` / `clip_vision` **全空**。所以：

- `CheckpointLoaderSimple`（整合包）、`StyleModelLoader`（T2I-Adapter）、`CLIPVisionLoader`（IPAdapter）、`HypernetworkLoader` 在本机不可用。
- **三个 SD1.5 ControlNet 文件在，但没有 SD1.5 底模**，且 SD1.5 是 4 通道 latent 而 MOSS/Krea2 是 128 通道 DiT —— 挂上去报 `expected input[1,128,32,32] to have 4 channels, but got 128`。ControlNet 目前只能当边缘图生成器用，或给 SD WebUI 出底图。
- 视频生成类（Wan / LTXV / HunyuanVideo / Cosmos / SVD）与 324 个 partner 云端节点全部缺模型或缺 key。

## 5. 现场查某个节点（别凭记忆）

```js
const j = await (await fetch("http://127.0.0.1:8188/object_info")).json();
const n = j["KSampler"];
// n.input.required  / n.input.optional  / n.output / n.output_name
// n.category      / n.description      / n.input_order
```

单节点：`/object_info/<节点名>`。**这是唯一权威源**——references 里的表格是 2026-12-05 的快照，ComfyUI 升级后可能变。

```powershell
# 命令行版
(Invoke-RestMethod http://127.0.0.1:8188/object_info/KSampler).KSampler.input.required
```

## 6. references 索引

六份正文都是 2026-12-05 现场实测，**不是恒值**。每份开头有出处标注。

| 文件 | 行数 | 覆盖 |
|---|---|---|
| `references/01-采样与调度.md` | 641 | 53 个 sampling + 16 个 advanced 引导 |
| `references/02-模型与潜空间.md` | 655 | 38 loaders + 36 patch + 30 merging + 80 latent |
| `references/03-条件与文本.md` | 891 | 140 conditioning + 28 text |
| `references/04-图像与遮罩.md` | 469 | 119 个 image |
| `references/05-视频3D音频.md` | 283 | 18 video + 41 3d + 15 audio |
| `references/06-云端与工具.md` | 1232 | 324 partner + 25 utilities + 26 其他 |

合计约 4170 行、覆盖约 900 个节点。**只在卡住时读对应那一份**，不要一次全读。
