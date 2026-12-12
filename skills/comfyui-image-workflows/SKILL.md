---
name: comfyui-image-workflows
description: 本机 ComfyUI（8188）出图，写实人像与动漫画风的默认链路：Qwen-Image-2.1（GGUF 越狱版，真照片质感、参考图锁姿势）、MOSS-Image + axiom_moss_anime（动漫赛璐璐平涂、中文贴字面）、Krea2 turbo（48 秒快图；**裸底座即动漫底座**）、Illustrious（半写实厚涂）的模型文件、工作流与 /prompt API 调用法。触发：画一张 / 写实人像 / 照片级、动漫 / 二次元 / 赛璐璐 / 平涂 / 动漫立绘、用 Qwen 画、MOSS 出图、Krea2、ComfyUI 生图、跑工作流、锁姿势、LoRA 装了没用 / 挂了没效果 / 维度对不上、动画 LoRA 出成超写实、手指几根 / 手部崩 / 怎么数手、8188。不触发：7 秒草稿与 openpose 骨架（走 stable-diffusion）、姿势与发型素材（走 person-asset-library）、成人构图机位（走 adult-framing）。
metadata:
  version: "1"
---

> **通用化说明**：本文件原为作者本机环境（Windows 单机 + 本机 ComfyUI / SD WebUI）的实录，后来只做了脱敏与占位符化，判据与方法未改动。
> 文中的绝对路径已换成占位符，按自己的环境替换即可：
> `$COMFY_ROOT` = ComfyUI 安装目录（含 `models/`、`input/`、`output/`、`custom_nodes/`）；`$COMFY_PORTABLE` = Windows 便携包根（含 `python_embeded/`）；
> `$SD_ROOT` = Stable Diffusion WebUI 根；`$OUT_DIR` = 出图落盘目录；`$ASSET_ROOT` = 自建真片/构图素材库；`$POSE_GALLERY` = 姿势线稿库；
> `$TOOLS_DIR` = 本机辅助脚本目录；`$WORKSPACE` = 工作区；`$PYTHON` / `$ADB` = 解释器与 adb 可执行文件。
> `127.0.0.1:8188`（ComfyUI）、`127.0.0.1:7860`（SD WebUI）是默认本机端口，未做替换。

# 本机 ComfyUI 出图

同一台机器上有两条互不相通的出图链路，分工按实测能力定，不按「谁启动快」定：

| 链路 | 端口 | 模型 | 调用方式 | 管它的地方 |
|---|---|---|---|---|
| ComfyUI | 8188 | Qwen-Image-2.1、MOSS-Image、Krea2 | 工作流 JSON + `/prompt` HTTP | 本 skill |
| SD WebUI（秋叶整合） | 7860 | majicMIX v7（唯一 checkpoint，SD 1.5） | `sd_txt2img` / `sd_img2img` 工具 | skill `stable-diffusion` |

「画一张」不点名模型时走 **Qwen**（116 秒，写实度全机最强）。只说「先看个构图 / 快出几张试」才走 SD 1.5（6–7 秒）。SD 已降级为草稿与骨架工具，不再是写实主力。

## 0. 分派

| 需求 | 走哪节 |
|---|---|
| 画一张写实人像 / 照片（默认） | §3.1 |
| 锁姿势、同一角色出多张、拿一张图照着改 | §3.1b |
| **拿参考图换衣服 / 换背景 / 换场景，只留姿势** | **§3.1c–3.1d** |
| 参考图没生效、复刻像不像原图分不清 | §3.1e |
| 中文描述要精准、要 1 分钟内出图 | §3.3 Krea2 |
| 版式文字、海报、bbox 布局定位 | §3.2 MOSS |
| 用 Qwen 画、越狱版、qwen21 | §3.1 |
| **照着别人的图复现风格 / 反推提示词 / 对比相似度** | **§10** |
| **中文提示词换英文会不会变、哪个基座吃中文** | **§9** |
| **动漫 / 二次元 / 赛璐璐 / 平涂 / 动漫立绘该走哪条链** | **§11**（§11.1 分派、§11.5 Krea2 裸底座） |
| **手崩 / 手指几根 / 手部到底能不能用 / 怎么数手** | **§12** |
| 「这个工作流怎么用 API 跑」 | §4 |
| 出图很慢 / OOM / 显存爆 | §5 |
| 7 秒草稿、openpose 调关节、局部重绘 | 转 `stable-diffusion` |
| 哪个模型适合什么 | §8 |

## 1. 后端

- 端口 **8188**，`/prompt` 是提交入口，界面在 `http://127.0.0.1:8188`。
- 三个启动脚本指向**同一个实例、同一套模型目录**，内容只差标题：`$TOOLS_DIR\启动-Qwen-Image.bat`、`启动-MOSS-Image.bat`；底层都是
  `$COMFY_PORTABLE\python_embeded\python.exe -s ComfyUI\main.py --windows-standalone-build --lowvram --port 8188`。
  起一次，Qwen / MOSS / Krea2 都能用，不需要分别启动。
- **切链路用 `$TOOLS_DIR\genimg.cmd`**：`genimg comfy` 先杀 7860 再起 8188 并轮询到接口 200，`genimg sd` 反向，`genimg status` 查端口与显存。手写 kill 容易漏，两条链抢显存必炸。
- **别把 `genimg.cmd comfy` 挂在会被回收的后台 job 里**：它是个 cmd 包装，job 一收尾连 python 子进程一起带走，8188 静默死掉（表现为 `curl` 返回 `000`，`netstat` 只剩 `TIME_WAIT`）。要常驻就用独立进程拉起：
  ```
  powershell -NoProfile -Command "Start-Process -FilePath '$COMFY_PORTABLE\python_embeded\python.exe' -ArgumentList '-s','ComfyUI\main.py','--windows-standalone-build','--lowvram','--port','8188' -WorkingDirectory '$COMFY_PORTABLE' -WindowStyle Hidden"
  ```
  实测 10 秒内 `system_stats` 回 200。批处理里跑长任务时，客户端脚本被杀不影响服务端队列，图仍会出，只是没人搬运——去 `ComfyUI\output\` 取。
- 版本 0.43.0（`ComfyUI\comfyui_version.py` 现场读，不是恒值）。Krea2 是原生支持（`comfy\ldm\krea2\`），不靠自定义节点。
- **输出落 `$COMFY_ROOT/output\`，不是 `$OUT_DIR`。** 出图后必须搬过去，否则下次找不到。落盘规则见 AGENTS.md 出图段。

## 2. 工作流两种格式，放错就跑不了

| 格式 | 长相 | 能放哪 |
|---|---|---|
| **UI 格式** | 顶层有 `nodes` 数组 + `links` / `groups` | 只能进界面：侧栏工作流面板、拖进画布、模板库 |
| **API 格式** | 顶层是 `{"1": {"class_type": ..., "inputs": {...}}}`，键为节点 id 字符串 | 只能 `POST /prompt` |

把 API 格式丢进侧栏会抛 `TypeError: e is not iterable`，界面弹「由于重新加载工作流数据出错，加载被中止」——前端要遍历 `definitions`（子图定义），API 格式没有这个字段。反过来，UI 格式直接 POST 给 `/prompt` 会被判 400。

**新工作流必须落盘（硬规矩）**：任何一条新跑通、有新价值的工作流（新底座 / 新链路 / 新节点解法 / 新 LoRA 组合），**当场存成 `工作流库\<底座子目录>\<下一个编号>-<短名>.json`（API 格式），并同步在 `工作流库\README.md` 清单一行 + 踩坑表（如有）**；工作流库已按底座分成 `Qwen\` `Krea2\` `MOSS\` `SAM\` `通用\` 五个二级目录，新工作流按主底座放进对应目录；编号取全部子目录里现有最大号 +1，别复用旧号。禁止只跑一次性内联脚本验证完就删脚本走人——2026-12-09 的 beretMixReal / PersonalMix 两条就是这样差点丢了，事后才补存成 18/19 号。**注意：子目录里增删 json 后画板不会实时感知（watcher 只看顶层），需重启 dsh 刷新。**

**存完必须连带更新相关文件（同样当场做，别等下一轮）**，逐条对照：

| 关联文件 | 什么时候必须更新 |
|---|---|
| `工作流库\README.md` | **每次**——清单一行 + 踩坑表（有新坑才加） |
| `$TOOLS_DIR\本机模型清单.md` | 用到了**新模型 / 新底座 / 新 LoRA**——加模型表行、选型速查行、硬约束 |
| **本 skill** | 出现了**新知识**（新底座判据、新接线解法、新模型的定位）——写进对应节（§3.x / §8），别只写 README |
| `agents\<对应 lab>\report.md` | 只有当这条工作流是某个 agent 分项实验的产物时才更新 |

改任何一个 `.md` 前照惯例留 `.bak-before-*<日期>` 备份。**判据是「这条改动影响了哪些描述文件」——凡是声称描述现状的文件，都要跟到一致，别只改主文件留一堆过期引用。**

现有文件位置：

| 路径 | 格式 | 内容 |
|---|---|---|
| `$COMFY_ROOT/我的工作流-Qwen21越狱版.json` | API | Qwen-Image-2.1 + nsfw LoRA，cfg=1.0，日常主力 |
| `$COMFY_ROOT/我的工作流-Qwen21越狱版-negcfg3.json` | API | 同参数但 cfg=3.0 + 预填负面词，需要排除元素时用，耗时 1.87× |
| `$COMFY_ROOT/我的工作流-Qwen21越狱版-MCNL.json` | API | **已失效**：接的 `qwen_MCNL` 维度不匹配，见 §3.4 |
| `$COMFY_ROOT/_moss_setup/api_workflows\Qwen21越狱版-文生图(API格式).json` | API | Qwen 旧版（20 步 euler、无 LoRA） |
| `$COMFY_ROOT/_moss_setup/api_workflows\MOSS文生图(API格式).json` | API | MOSS（25 步、无 SLG） |
| `$COMFY_ROOT/user\default\workflows\*.json` | UI | MOSS 七个模板，侧栏可见 |
| `ComfyUI\user\default\workflows\MOSS-文生图-扁平版.json` | UI | 参数摊平、按官方设置，日常首选 |

备份：`...bak-20261014.json`（改 LoRA 之前）、`...bak-negfix-20261114.json`（修 negative 端口之前）。两份都不要删。

## 3. 模型详解

### 3.1 Qwen-Image-2.1 越狱版

四件套都在 `ComfyUI\models\` 下，文件名与工作流里一字不差：

| 角色 | 文件 | 位置 |
|---|---|---|
| UNet（GGUF 量化） | `qwen-image-2.1-UC-Q4_K_M.gguf` | `diffusion_models\`，靠 `ComfyUI-GGUF` 自定义节点加载 |
| 文本编码器 | `qwen3vl_8b_int8_convrot.safetensors` | `text_encoders\`，`type` 必须选 `qwen_image` |
| VAE | `qwen_image_2.1_vae_bf16.safetensors` | `vae\`（`qwen_image_vae.safetensors` 是 2.0 的，别混） |
| LoRA（越狱） | `nsfw_qwen_21.safetensors` | `loras\`，`strength_model` **0.6 起**（0→0.4 是画质断崖，0.4 后平台区；越往上越糊、1.2 最糊，代价见 §3.4「画质代价」） |

节点结构与改参位置（节点 id 就是 JSON 的键）：

| id | class_type | 改什么 |
|---|---|---|
| 1 | `UnetLoaderGGUF` | `unet_name` |
| 2 | `CLIPLoader` | `clip_name` / `type=qwen_image` |
| 3 | `VAELoader` | `vae_name` |
| 4 | `TextEncodeQwenImage21` | **`prompt`（中文直接写）、`resolution=1024`** |
| 5 | `EmptySD3LatentImage` | `width` / `height` / `batch_size` |
| 9 | `LoraLoaderModelOnly` | `lora_name` / `strength_model` |
| 6 | `KSampler` | **`seed` / `steps` / `cfg` / `sampler_name` / `scheduler`** |
| 7 | `VAEDecode` | 不动 |
| 8 | `SaveImage` | `filename_prefix`（用来认领输出文件） |

默认参数：`steps=25`、`cfg=1.0`、`er_sde`、`beta`、`denoise=1.0`、`1024×1024`、`seed=42`。

**实测耗时（832×1216，8G 卡）**：25 步 / cfg1 **116s**；同参数带参考图 **141.5s**（896×1184）；cfg3 负向版 **217s**。512×512 / 8 步只需 42.5s，可用作快速验证接线。

**文字本身就是姿势控制器**：只写「一只手举到头部后方、另一只手叉在腰上、双腿分开」，20 步一次到位，无需参考图、无需 ControlNet。常见姿势优先靠 prompt，只有复杂交叠或要精确复刻某张图时才上 §3.1b。

**负面词有两道锁，只开一道没用**（2026-11-14 像素级实测）：

1. **端口**：`TextEncodeQwenImage21` 有 positive / negative 两个输出。旧版工作流把 `KSampler.negative` 接成 `['4', 0]`（positive 输出），负分支根本没进采样器。正确是 `['4', 1]`。现用 `我的工作流-Qwen21越狱版.json` 已改成 `['4', 1]`，备份在同名 `.bak-negfix-20261114.json`。
2. **cfg**：`cfg=1.0` 时负分支被数学上完全丢弃。实测「负向接错端口 + 空负向词」与「负向接对 + 填负向词」两组图**平均像素差 0.0、差异 bbox 为 None**，逐像素相同。

所以负面词真正生效需要三件事同时成立：接 `['4', 1]`、填 `negative_prompt`、`cfg` 提到 **3.0**。现成文件 `$COMFY_ROOT/我的工作流-Qwen21越狱版-negcfg3.json`（cfg=3.0 + 预填负面词 + 前缀 `qwen21_neg`）。

代价：**耗时 116 秒 → 217 秒（1.87×）**，因为 cfg>1 每步要跑两次前向。cfg=3.0 实测不出过曝、不崩结构，细节反而更实。cfg 2.0 是折中档，未实测画质。

想零成本排除元素，仍然只能靠正面描述绕开。

`seed=42` 是工作流里写死的固定种子，批量出图必须自己换，否则每张一模一样。

### 3.1b 参考图锁姿势（2026-11-14 实测确认，接线易错；控制权法则见 3.1c）

`TextEncodeQwenImage21` 除了文生图，还能吃参考图：**给的图会作为 VAE latent 拼进序列**，模型照着它复刻姿势，也能带出人物外貌（发型、脸型、配饰）。效果与 ControlNet 同级，实测线稿素体 → 真人照的姿势完全一致。

**接线只有一种写法对**（`wf` 为 API 格式 dict，`11` 是 LoadImage 节点）：

```python
wf['11'] = {'class_type': 'LoadImage', 'inputs': {'image': 'ref.png', 'upload': 'image'}}
wf['4']['inputs']['vae'] = ['3', 0]                    # 必给，否则图编码不进去
wf['4']['inputs']['images.image_1'] = ['11', 0]        # 点号路径，不是嵌套 dict
wf['6']['inputs']['latent_image'] = ['4', 2]           # 第 3 个输出，按参考图尺寸出 latent
```

四种候选写法只有最后一种生效，另外三种都会静默出错：

| 写法 | 结果 |
|---|---|
| `inputs['image_1'] = ['11', 0]` | 执行时报 `execute() got an unexpected keyword argument 'image_1'. Did you mean 'images'?` |
| `inputs['images'] = {'image_1': ['11', 0]}` | **静默忽略**，输出与无参考图逐像素相同（diff 0.0） |
| `inputs['images'] = {'image_1': {'image': ['11', 0]}}` | 静默忽略，出图回落 1024×1024 |
| `inputs['images.image_1'] = ['11', 0]` | ✅ 正确，出图尺寸随参考图（900×1200 → 896×1184） |

**判据用尺寸，不要看报错**：提交阶段的 `node_errors` 对前三种写法都是空的（ComfyUI 对多余键宽容），只有把 `latent_image` 接到节点 4 的 slot 2、看输出尺寸是否等于参考图尺寸，才能确定接线通了。

参考图槽最多 16 个（`image_1`…`image_16`）。

**提示词里不要重复描述姿势**。写成「保持参考图中人物的姿势」即可；把姿势细节（"一只手举到头部后方"）也写进 prompt 时，无参考图也能出同样姿势，反而没法判断参考图是否生效——这是实测踩过的坑。

### 3.1c 参考图的控制权法则（2026-12-09 实测，8 张对照）

本节回答一个实操里必然撞上的问题：**怎么用文字把参考图的复刻拆开——留姿势、换衣服、换场景。**

**核心规律一句话：提示词长度 = 你从参考图手里抢回多少控制权。**

同一张参考图、同 seed（768×1488 / 25 步 / cfg1），三种写法的量化结果：

| 写法 | 提示词 | 对原图 SSIM | MAE | 现象 |
|---|---|---|---|---|
| 参考图 + **完整**服装场景词 | 百余字，三段式 | 0.450 | 42.6 | 服装被改写、背景被重绘、截图浮层被抹掉，姿势骨架与景别保住 |
| 参考图 + **极简**一句 | 22 字「写实摄影，一位年轻东亚女性，真实皮肤质感，85mm，f1.8」 | **0.679** | **13.9** | 整张原图原样重绘，**连原图手机截图的「图片暂时无法下载」浮层和底部图标栏都画出来了** |
| **无**参考图 + 完整词 | 同一套，另写死姿势 | 0.330 | 79.6 | 风格对（绿裙/金饰/树林逆光都在），但几何全丢 |

判据看**梯度相关**（结构对应），比 SSIM 更说明问题：有参考图 vs 无参考图 **≈ 0.00**（实测 −0.004 / 0.0012）——纯文生图与参考图之间**没有任何几何对应**，那点 SSIM 全来自「绿色调 + 树林」的颜色分布巧合。

**推论，三条都验过：**

1. **提示词不写足，参考图就贡献全部。** 极简提示词时 VAE latent 的权重压倒性高于文本，文本只当「限定介质与镜头」用，原图的瑕疵（截图 UI、水印、裁切）一并继承。**想让参考图只贡献姿势，提示词必须写足；写少了它不是「只借姿势」，是把整张图的著作权交给它。**
2. **文字能定「穿什么、在哪」，定不住「从哪个角度、什么焦距、头往哪边歪」。** 纯文生图丢的是四样几何：机位距离、头部朝向、身体转轴、背景虚化结构。这四样只能靠参考图锁。
3. **景别必须单独写死。** 第一段只写「保持构图 / 保持镜头角度」时，实测会把「胸口以上近景」画成「到大腿的立像」。要写成「近景、腰部以上裁切」这种可判定的措辞。

### 3.1d 换装换景的三段式配方（实测有效）

```
第一段（保留）：保持参考图中人物的姿态、构图、镜头角度与光线方向。
              【景别写死】中景 / 近景、腰部以上裁切 / 全身
第二段（禁止）：【必须完全替换的部分】不要保留：<原图服装逐项>、<原图场景逐项>、
              <原图前景物件逐项>
第三段（新内容）：人物外貌 → 服装（材质+领型+颜色+层次，四样都要）
              → 场景 → 光线 → 摄影参数
```

**第二段是关键，且服装与场景的作用不对称（实测）：**

| 想换的东西 | 要不要逐项禁掉 | 实测结果 |
|---|---|---|
| **服装** | 不必，但新服装必须给到材质+领型+颜色+层次 | 只写「换现代衣服」会保留原裙型轮廓；写「黑高领细针织 + 浅灰羊毛大衣敞开不扣」→ 古装、刺绣、金饰**零残留** |
| **场景** | **必须**，且要点名到画面里的**前景/中景具体物件** | 只写「换树林」不够——原图前景垂挂的水晶珠串会自己跟过来。点名为「垂挂水晶珠串」才清掉 |
| **只换背景、留服装** | 服装侧要拆成 色→材质→工艺→配饰 四层点名 | 能拿到接近 1:1（渐变+刺绣+纹样+纱袖全中），代价是手会被宽袖遮掉 |

**跨场能力实测**：同一张「银发闭眼仰头·蓝天」参考图，一次换到「霓虹雨夜·皮夹克」、一次换到「中式宫殿·红织金」，两个色温/材质/光源方向完全相反的场景，**姿势 100% 保住、银发零残留**。姿势是唯一锚点，其余全可换。

**参考图会把原图的手部瑕疵一起继承。** 原图手部本身被截图浮层遮了一半、是半虚化的，参考图路径就把这种模糊也编码进来了：带参考图的两张出现糊拳/指根粘连，纯文生图那张反而手最稳。**要出稳手：裁掉参考图的手部区域，或在第三段明确写手的动作，别指望参考图给对手指。**

### 3.1e 验证参考图是否真生效

- **尺寸判据**：出图尺寸随参考图（768×1488 的参考图 → 同尺寸出图），说明 latent 真的拼进序列了。
- **极简对照**：固定一句极简提示词，分别带/不带参考图各跑一张。带上后 SSIM 从 0.33 跳到 0.68 量级即证明生效；反过来，如果两张几乎一样，说明接线被静默忽略了（见上一节的四种错误写法）。
- **不要用报错判**：`node_errors` 对错误接线是空的。

### 3.1f 耗时与素材来源

**耗时**：896×1184 / 20 步 / cfg 1.0 实测 141.5s（含参考图编码），同条件无参考图 87.3s（832×1216）。参考图本身带来约 15–20s 编码开销。768×1488 / 25 步 / cfg1 实测 130–155s。

**参考图从哪来（三套素材库，按目的挑）**：

| 目的 | 取哪套 | 位置 |
|---|---|---|
| 要真人姿势 / 机位 / 光型 / 接触点构图 | **真片库** | `$ASSET_ROOT\正向\`（876 张，按部位与机位分） |
| 要干净骨架、不带衣服背景干扰 | 姿势线稿库 | `$POSE_GALLERY\img`（1439 张线稿素体） |
| 要抄崩点写负面词 | 真片库反向 | `$ASSET_ROOT\反向\`（237 张） |

两套都要**先复制一份到 `ComfyUI\input\`** 才能被 `LoadImage` 读到——不能挂 junction（`get_annotated_filepath` 会 realpath 判越界抛 `Invalid file path`）。检索方法与目录结构见 `person-asset-library`。

**真片当参考图和线稿当参考图的差别（别混用口径）**：线稿是灰度 + 纯轮廓，出图会带上黑白污染（见 `person-asset-library` §0 的双人边界）；真片带完整色彩与光影，Qwen 会连服装、肤色、光线一起复刻——**想只借姿势，提示词里要显式改掉服装与场景**，否则会出「同一个人同一个房间」。


### 3.2 MOSS-Image

复旦 OpenMOSS 开源的 5B 单流 DiT，跑 FLUX.2 latent 空间。卖点是**中文/英文文字渲染准**和 **bbox 布局控制**，不是写实人像的首选。

| 角色 | 文件 | 位置 |
|---|---|---|
| DiT | `moss_image_sft_int8_convrot.safetensors` | `diffusion_models\` |
| 文本编码器 | `qwen3.5_9b_w4a8_gptq.safetensors` | `text_encoders\`，`type` 选 `moss_image` |
| VAE | `flux2-vae_small.safetensors` | `vae\` |

**`diffusion_models\` 里另有一份 `dirtyMoss_v2_int8.safetensors`（社区微调，不是官方 SFT）。** 2026-12-11 读头部核实：756 个张量、键全为 `model.diffusion_model.layers.*`、hidden 3072、带 `weight_scale`（int8 量化），形态与 `moss_image_sft_int8_convrot` 同属单体 DiT，换掉加载器里的模型名就能走同一条 MOSS 链，编码器与 VAE 不变。**本机尚未实跑对照**，`__metadata__` 为空、没有版本与触发词说明；用之前先出 512² 小图确认不报维度错，再与 SFT 版同 prompt 同 seed 比一次。别默认它更好。

侧栏七个工作流：`MOSS-文生图-扁平版`（日常首选）、`MOSS-文生图`（官方原版，SLG 默认关）、`MOSS-文生图-布局定位`、`MOSS-Base版-文生图`、`MOSS-Base版-布局定位`、`MOSS-色彩深度控制`、`MOSS-图像编辑`。后两个要的两个官方 LoRA（`moss_image_color_depth_control` / `moss_image_edit_lora_rank_64_bf16`）**2026-12-05 已补齐**，见 §3.4，现在能直接跑。

扁平版默认参数（已按官方调好，别乱改）：`steps=50`、`cfg=3.0`、`Euler`、`simple`、SLG 单层 22（0→0.5）、1024×1024、种子 fixed。8G 显存实测 **1024×1024 75 秒、832×1216 84 秒**。

官方原版是 25 步 / 2.5 / `er_sde`，且 **SLG 开关默认关闭** —— 文档里写的跳层引导 22 在原版里没生效。想让原版贴近官方样张要手动开。

要点：

- 分辨率宽高必须是 **16 的倍数**；按像素算，1M / 1.5M / 2M 三档。
- 文字渲染把要显示的字用**双引号括起来**写进提示词，中英文都行，换行用 `\n`。
- API 格式文件里的参数是 25 步旧配置，跟扁平版不一致，脚本调用前先改。
- **中文服从度全机最高**：同一条中文描述 6 项约束命中 6 项（年龄 / 体型 / 服装 / 配件 / 动作 / 场景），比 Qwen 与 Krea2 更贴字面。质感比 Qwen 软一档，汗水质感亮但皮肤细节不如 Qwen。
- **手部是明显短板**：手部特写实测指根融合、结构糊成一片，同 prompt 下弱于 Qwen 与 Krea2。要手部结构别用 MOSS。
- **双人以上必须分层描述**（上下 / 左右分开说），同平面肢体折叠必崩；抬腿压胸 + 双手按膝这类一定坏。

### 3.3 Krea2 turbo

`krea2_turbo_fp8_scaled.safetensors`（`diffusion_models\`）+ `krea2_darkbrush.safetensors`（`loras\`）。ComfyUI 原生支持它的架构（`comfy\ldm\krea2\`）。

**已实测跑通，832×1216 只需 48 秒**，是全机最快的「中文提示词 + 能看」组合。本机没有存 Krea2 的 UI 工作流，用下面这份 API 版直接提交：

| 角色 | 文件 | 位置 |
|---|---|---|
| UNet | `krea2_turbo_fp8_scaled.safetensors` | `diffusion_models\` |
| 文本编码器 | `qwen3vl_4b_fp8_scaled.safetensors` | `text_encoders\`，`type` 选 `krea2`（实测就配这个，4B 够用） |
| VAE | `qwen_image_vae.safetensors` | `vae\`（注意是 **2.0** 那只，不是 Qwen 2.1 的） |
| LoRA | `krea2_darkbrush.safetensors` | `loras\`，`strength_model` 0.8 |

```python
def krea2_wf(prompt, seed, prefix, w=832, h=1216, lora=0.8):
    wf = {
        '1': {'class_type': 'UNETLoader',
              'inputs': {'unet_name': 'krea2_turbo_fp8_scaled.safetensors', 'weight_dtype': 'default'}},
        '2': {'class_type': 'CLIPLoader',
              'inputs': {'clip_name': 'qwen3vl_4b_fp8_scaled.safetensors', 'type': 'krea2', 'device': 'default'}},
        '3': {'class_type': 'VAELoader', 'inputs': {'vae_name': 'qwen_image_vae.safetensors'}},
        '4': {'class_type': 'CLIPTextEncode', 'inputs': {'text': prompt, 'clip': ['2', 0]}},
        '5': {'class_type': 'ConditioningZeroOut', 'inputs': {'conditioning': ['4', 0]}},
        '6': {'class_type': 'EmptyLatentImage', 'inputs': {'width': w, 'height': h, 'batch_size': 1}},
        '7': {'class_type': 'KSampler',
              'inputs': {'model': ['9', 0] if lora else ['1', 0],
                         'positive': ['4', 0], 'negative': ['5', 0], 'latent_image': ['6', 0],
                         'seed': seed, 'steps': 8, 'cfg': 1.0,
                         'sampler_name': 'euler', 'scheduler': 'simple', 'denoise': 1.0}},
        '8': {'class_type': 'VAEDecode', 'inputs': {'samples': ['7', 0], 'vae': ['3', 0]}},
        '10': {'class_type': 'SaveImage', 'inputs': {'images': ['8', 0], 'filename_prefix': prefix}},
    }
    if lora:
        wf['9'] = {'class_type': 'LoraLoaderModelOnly',
                   'inputs': {'model': ['1', 0], 'lora_name': 'krea2_darkbrush.safetensors',
                              'strength_model': lora}}
    return wf
```

它是 turbo 架构，**8 步就够**，别按 25 步跑。`cfg=1.0` 时负向被丢弃，要负面词得提 cfg 并接真正的负向编码。

模板库里另有 `image_krea2_turbo_t2i.json`（`Krea2ImageNode` 单节点，提示词与采样封装在子图里）与 `api_krea2_t2i.json`、`image_krea2_style_reference.json`。名字带 `api_` 的那个其实也是 UI 格式，判断格式只看有没有 `nodes` 数组。

**表现**：皮肤质感强、汗水质感真实，比 MOSS 硬、比 Qwen 软一档；手部结构对但指头偏软；中文理解好；双人 4 臂 4 腿干净。素人快照感突出，不像影棚成片。

#### Krea2 系的 checkpoint 放哪

C 站上的 Krea2「大模型」全是 **DiT 单件**，不是 SDXL 那种打包全量包：文件里只有 `diffusion_model.*`，没有文本编码器、没有 VAE。所以它们**放 `models\diffusion_models\`，走 `UNETLoader`**，不能放 `models\checkpoints\` 用 `CheckpointLoaderSimple`（会报缺 CLIP/VAE 键）。文本编码器与 VAE 仍用上面那两件（`qwen3vl_4b_fp8_scaled` + `qwen_image_vae`），换 DiT 不换编码器。

判据：读 safetensors 头，键以 `diffusion_model.` 开头、且**没有** `conditioner.` / `first_stage_model.` 前缀 → 是 DiT 单件。反过来 SDXL 全量包的键一定同时含 `conditioner.embedders.0/1`（双 CLIP）与 `first_stage_model.*`（VAE）。

### 3.4 LoRA（2026-12-05 全量重写）

**按基底分子目录放，一个子目录一个基底家族。** ComfyUI 0.43.0 原生递归扫子目录（走 `folder_paths.recursive_search` 的 `os.walk`），下拉里显示成 `Qwen-Image\xxx.safetensors`。这是官方能力，**不是手改补丁**——升级 ComfyUI 不会让子目录 LoRA 消失。

```
models\loras\
├─ Qwen-Image\   Qwen-Image / Qwen-Image-2.1
├─ Krea2\        Krea-2-Raw 训练、Krea-2-Turbo 推理
├─ MOSS\         MOSS-Image
├─ Flux\         Flux.1 / Flux.2 Klein
├─ SDXL\         SDXL 1.0（含 Pony / Illustrious）
└─ SD15\         SD 1.5
```

**放错子目录不报错，只是挂上无效。** 两种判基底的办法，**优先用第二种**：

**① 输入维度（首选，直接判能不能挂）** — 跑 `python $TOOLS_DIR\lora-dim.py <目录>`，它读 safetensors header 里 `lora_A/down` 的 `shape[1]`：

| 目录 | 必须命中 | 说明 |
|---|---|---|
| Qwen-Image | `in=4096,12288` | 命中即可挂 2.1 |
| Krea2 | 含 `6144` 与 `16384` | 三层结构，缺一不成 |
| MOSS | `in=3072,8192` | |
| SD15 | 含 `320,640,768,1280` | |

**`3072` 是 FLUX 维，不是 Qwen** —— 这条最容易误判。实测 `The Look` 的 Qwen 版挂到 Qwen-Image-2.1 上，同 seed 同 prompt 下与「完全不挂 LoRA」**逐像素完全相同（mean 0.0 / max 0.0）**，是静默失效而非效果弱。凡 C 站/哩布标注「Qwen」但落在 3072 维的，都是 Qwen-Image **1.0** 时代的条，2.1 用不了。同名模型往往有多版本（如 The Look 有 Qwen / Krea2 / MOSS / Flux / Illustrious 七个版本），下之前先查 `modelVersions[].baseModel`。

**② tensor 数（辅助，用来查历史件）** — 读 safetensors header 第一行 JSON 的键数：

| tensor 数 | 基底 |
|---|---|
| 1680 | Qwen-Image **初代**（`transformer_blocks` 0–59，含 `add_k_proj`） |
| 384 / 448 / 480 | Qwen-Image **2.1** |
| 2958 / 2166 | SDXL（2958 带双 CLIP `lora_te1_`+`lora_te2_`） |
| 792 | SD1.5（单 CLIP `lora_te_`） |
| 224 | Flux.2 Klein 9B |
| 342 | Flux.1 |
| 328 / 504 / 512 / 526 | MOSS |

**用 `LoraLoaderModelOnly`，不用 `LoraLoader`。** 本机 21 个 DiT LoRA（Qwen/Krea2/MOSS/Flux）**没有一个携带文本编码器键**，`LoraLoader` 的 `clip` 侧输入对它们完全无意义。只有 SD15/SDXL 那批带 `lora_te*` 的才需要 `LoraLoader`。

#### Qwen-Image

**文件清单与体积不维护在本节**，现场取：`ls models\loras\Qwen-Image`。下表只记「哪个能用、干什么用、有什么坑」：

| 文件 | 维度 | 用途与注意事项 |
|---|---|---|
| `nsfw_qwen_21` | 4096 ✅ | **在用**：「越狱版」就来自它。**权重有画质代价，见本节「画质代价」** |
| `QWEN-2.1-Unchained-V1` | 4096 ✅ | 解禁向，可替 nsfw_qwen_21 |
| `flymy_realism` | 3072 ❌ | 写实皮肤，**FLUX 维，挂 2.1 无效**（历史件，留着待换） |
| `Qwen-Image-2.1-Natural-Exposure` | 4096 ✅ | 通透度，§10.3 双 LoRA 串联用的就是它，0.5 |
| `lenovo` | 3072 ❌ | UltraReal 人像，无效 |
| `qwen_image_lora_poster` | 3072 ❌ | 海报排版，无效 |
| `qwen_detail_fix_v2` | 4096 ✅ | 细节锐化，补 p3x 之外的另一路 |
| `p3x_qwen21_genitalia_anatomy_fix` | 4096 ✅ | 解剖修正（2.1 版） |
| `p3x_qwen21_tumblr_nudeshot_v3` | 4096 ✅ | 私房写实构图 |
| `chatrlabs_qwen21_omni_uncensored` | 4096 ✅ | 解禁向，rank 128，压得动重口 |
| `wba_qwen21_anything2real` | 4096 ✅ | 二次元转真人 |
| `akhaliq_qwen21_multi_angles` | 4096 ✅ | 多角度镜头控制 |
| `ausboss_qwen21_outfit_swap` | 4096 ✅ | 换装；做「同一角色多套衣服」时比纯提示词稳 |
| `bmads_qwen21_battle_pose_gear` | 4096 ✅ | 战斗姿态与装备 |
| `qwen21_hisilk_fishnet` | Z-Image ❌ | 实际是 Z-Image 维，**目录放错、底座不对，挂不上** |
| `xianxia_gufeng_meixue` | 4096 ✅ | **仙侠古风 v3.0**，C 站 2979853。风格化很强，**0.6 就会把原服装细节压掉一档，建议 0.4–0.5 起** |
| `RealStockings_QWEN` | 4096 ✅ | 真实尼龙丝袜质感，0.7。出图不破坏画面，安全 |
| `The_Look_Qwen1.0_3072dim` | 3072 ❌ | 表情/眼神，**Qwen-Image 1.0 版，2.1 用不了**。要这个效果改挂 Krea2 版 |

#### Krea2

同样现场取：`ls models\loras\Krea2`。判据 `in` 含 6144 与 16384。

| 文件 | 用途与注意事项 |
|---|---|
| `krea2_darkbrush` | **在用**：§3.3 工作流节点 9，`strength_model` 0.8 |
| `krea2_nsfw_v02` | 解禁向 |
| `lenovo_krea2` / `nicegirls_krea2` | 人像 |
| `krea2_pantyhose_218M` / `rh_stocking_pantyhose_footjob_krea2` | 丝袜质感 |
| `krea2_rainywindow` / `krea2_sunsetblur` | 雨窗 / 日落逆光氛围 |
| `krea2_textfusion_unlock` | 文字渲染解锁 |
| `Detailer-KREA2` | 细节增强滑块，rank 4，权重小 |
| `TheLook-Krea2Turbo` | **表情/眼神**，触发词 `LookDaal`，1.0。Qwen 侧的 The Look 是 3072 维无效，**要这个效果只能用这张** |
| `k2_nice_body` | **身材曲线**（C 站 2745000）。**无触发词**，靠描述词生效：`fuller breasts` / `slim waist` / `defined hips` / `curvy figure`。0.6–0.8，常用 0.8 |
| `neo_cheongsam-KreaTurob` | **新中式旗袍**（C 站 2906054），触发词 `neo_cheongsam`，0.8。文件名里的 `Turob` 是官方拼错的，别改名 |
| `neo_tangzhuang-KreaRaw-V2` | **古装/汉服/唐装**（C 站 2882559），触发词 `neo_tangzhuang`，0.8。作者原话：汉服细节难描述时可省略服装描述直接用触发词 |
| `Krea2PersonalMix_loraVERSION` | **μKrea2 Personal Mix 的纯 LoRA 版**（C 站 3069063）。893 MB，rank 混用 1/64/128。**无触发词**，挂上就换脸换肤质，0.8。**不必下 12.5 GB 整包**，这条是那套底模的低成本替身 |

#### MOSS

现场取：`ls models\loras\MOSS`。判据 `in=3072,8192`。

| 文件 | 用途 |
|---|---|
| `moss_image_color_depth_control` | **官方件**，补 `MOSS-色彩深度控制.json` 的缺文件 |
| `moss_image_edit_lora_rank_64_bf16` | **官方件**，补 `MOSS-图像编辑.json` 的缺文件 |
| `lenovo_moss` | 人像，触发词 `l3n0v0` |
| `nicegirls_v2_moss` | 人像 |
| `axiom_moss_anime` | **动漫向主力**，触发词 `moss_seinen_style`，推荐 strength **1.0**（0.8 偏弱/1.2 过冲）。71MB / r=16 / 504 张量。用法与参数矩阵见 §11.2 |
| `The Look Moss_000002750` | **表情/眼神**，触发词 `LookDaal`。MOSS 侧这一条实测出图脸光都对（窗边托腮那张），是三条 The Look 里唯一在 MOSS 上跑通的 |

前两个来自 HuggingFace `Comfy-Org/MOSS-Image` 仓库的 `loras/` 子目录。**这两条工作流之前跑到 LoraLoader 就报缺文件，现在能跑了。**

#### Flux

`A2R_Klein_Standard`(79M) / `Samsung_fluxklein9b`(79M) / `undressing_flux_v3`(65.8M, Flux1) / `klein_fixer_slider`(19.8M) / `klein_slider_anatomy`(19.8M)。

**本机没有 Flux 底模**（`diffusion_models` 只有 krea2/moss/qwen），这 5 个暂时挂着跑不了。

#### SDXL

现场取：`ls models\loras\SDXL`。要点：`add-detail-xl` / `Detail Enhancer SDXL` / `Hourglass Body Shape XL`（沙漏体型）/ `Realistic Insta Influencers` / `DetailN_XL` / `8.BSS_Detail_Enhancer_v3Best`。

**注意 `8.BSS_Detail_Enhancer_v3Best`**：tensor 只有 1038，无 `lora_te1_/te2_` 双 CLIP，**结构接近 SD1.5 而非 SDXL**。挂 SDXL 前先小图试。

#### SD15

现场取：`ls models\loras\SD15`。要点：`pantyhose_c1` / `pantyhose_v20` / `jacquard_pantyhose_v3` / `Twill_pantyhose`（四件丝袜）/ `polyhedron_new_skin_v1.1`（皮肤）/ `jk uniform` / `Chinese style illustration v2` / `bridalLingerieClothes` / `add_detail` / `more_details`。

**`qwen_MCNL_v1.0` 虽在本目录但实际是 3072 维**，见下方「废件」条。

#### 负面 embedding（放 `models\embeddings\` 不是 loras）

`ng_deepnegative_v1_75t.pt` / `FastNegativeV2.pt` / `negative_hand-neg.pt` / `badhandv4.pt` / `easynegative.safetensors`。

**放 `loras\` 里不报错但永远调不到**——embedding 走 `CLIPTextEncode` 的文本引用（写 `embedding:名字`），不走 `LoraLoader`。

#### 装新 LoRA 的四步（2026-12-09 实测流程）

1. **查版本底座**：同名模型常有 5–8 个底座版本，先看 `modelVersions[].baseModel` 挑「Qwen 2.1 / Krea 2 / MOSS Image」。挑错版本是最高频的时间浪费。
2. **下载通道**：`civitai.com` 主站在本机可能全域不通（DNS 污染、TLS reset）。按这个顺序试：
   - `civitaiarchive.com/api/models/<id>?modelVersionId=<vid>` — 读 `mirrors` 字段看有没有第三方镜像（**空数组就是这个文件全平台只有 civitai 一个源，直接放弃**）
   - `hf-mirror.com` 全文检索模型名 / 触发词 / 模型 id — 实测 `mossloras/moss-image-lora-archive` 这类归档仓库按「日期/基底/模型ID_名/版本ID/文件名」存了全平台 MOSS LoRA，LFS oid 与官方 SHA256 一致
   - `modelscope.cn`（`/api/v1/models/<owner>/<name>` 单模型可读，**没有搜索接口**，得先知道 owner/name）
   - 探测判据：带 `Range: bytes=0-99`，返 `206 + content-range` 可下；`text/html` 是登录墙；401 是匿名被拒。
   - **TensorArt 系（tensor.art / tensorart.me / tusi.cn）在本机全不可达**，标了 `exclusive` 的条连国内站也不收录，遇到直接列手动清单，别耗时间。
   - **civitai 的 `/api/download/models/<vid>` 一律 307 跳 `/login?reason=download-auth`**，匿名拿不到任何文件——这不是封站，是登录墙。判定：读 `Location` 头，含 `reason=download-auth` 就是墙。
   - **HF 上有按基底分的自动归档仓库，是绕开登录墙的正路**。实测 `k2loras/krea2-lora-archive`（Krea2）与 `mossloras/moss-image-lora-archive`（MOSS）的目录结构都是 `<日期>/<基底>/<modelId>_<模型名>/<versionId>/<文件名>`。找法：先拉 `/tree/main?recursive=true&limit=1000` 并按 `Link` 头翻页（单页 1000 上限，全库约 2 万条），在路径里 grep modelId 或 versionId；找到后直接 `resolve/main/<路径>` 下载，LFS oid 与官方 SHA256 一致。
   - **中文 C 站（哩布 liblib.art）≠ Civitai 中文站（civitai.me）**。截图上的中文标题大多来自 civitai.me 的收录页，去 liblib 搜必然落空。判据：liblib 的搜索接口 `POST /api/www/model/search` 匿名一律返回 `{"code":500}`，搜索页是纯客户端渲染，SSR 里没有结果列表——**在 liblib 上搜不到不等于模型不存在**。
   - **单线程慢/断流就上多线程分段下载**（2026-12-09 实测）：`hf-mirror.com` 会限速抽风，大文件（数百 MB 的 LoRA）单线程可能长时间不动或服务端提前断流。**触发判据**：单线程速率长时间偏低、或下载 complete 后 size 小于直链 `Content-Length`（断流残件）。**方法**：把文件大小按 `Range: bytes=<s>-<e>` 拆成约 8 段并发下载，每段写独立 part 文件（支持段内续传），全部完成后按序拼接成一个临时文件。**Clash 梯子对 hf-mirror 无效**——它是国内镜像，Clash 规则通常不走境外节点，挂代理反而更慢；HF 官方 `huggingface.co` 直连则不通，别在两者间反复切。**校验必须做，通过才替换**：读 safetensors 头拿各张量 `data_offsets[1]` 的最大值，判 `8 + header_len + max_end == 文件大小`，且张量数合理；不符就把残件留在临时名供续传、绝不动目标文件。替换前先把旧目标备份成 `.bad-<日期>` 保留回滚。清理时删掉分段目录与临时文件。
3. **维度校验**：`lora-dim.py` 跑一遍，对不上就不要挂，改名 `原名.NOMATCH.safetensors` 留档（别删，将来换底座可能用得上）。
4. **确认可见 + 实跑一张**：`/object_info/LoraLoaderModelOnly` 读 `lora_name` 数组确认文件名出现（0.43.0 热扫子目录，**新文件会自动出现，不用重启**）；然后真出一张图，不报错才算装成。

#### 两个接线坑（都是踩过的）

1. **`lora_name` 必须用反斜杠**：写成 `Qwen-Image\\xxx.safetensors`（JSON 里是双反斜杠）。写成正斜杠 `Qwen-Image/xxx` 会 `400 value_not_in_list`，报错信息里只说「不在列表」，不告诉你是斜杠问题。**当前工作流库全部 31 个 json 的 lora_name 已统一成反斜杠（2026-12-11 核实 28 处全对、零正斜杠）**，本机自带工作流不用再查；只有从别处抄来的老工作流、或手写新节点时才要防这条。
2. **API 返回的 `lora_name` 原样用最稳**：从 `/object_info/LoraLoaderModelOnly` 读出来的字符串（`repr` 是 `'Qwen-Image\\\\xxx.safetensors'`）直接塞回工作流，比手拼斜杠可靠。

#### 另两个必须记住的坑

1. **`qwen_MCNL_v1.0` 是废件**：`lora_A.weight` 是 `[32, 3072]`，本机 Qwen-Image-2.1 是 4096 维。挂上去控制台逐层刷 `shape '[4096,4096]' is invalid for input of size 9437184`（9437184 = 3072²），**ComfyUI 只记日志不中断，出图正常但 LoRA 效果为零**。判据是输出字节：`strength` 0.6 与 0.8 出的图逐字节相同。它的 metadata 写 `sd_1.5` 是 ai-toolkit 0.4.0 的默认值没改，不是真实底模——**别信 metadata，看张量名和维度**。
2. **调权重就是改节点 9 的 `strength_model`**：0.6–0.8 弱化、1.0 默认、1.2+ 容易过曝崩结构、0 等价关闭。彻底关掉还可以把节点 6 的 `model` 从 `["9",0]` 改回 `["1",0]`。

叠加多个就串联 `LoraLoaderModelOnly`：前一个的 `model` 输出接后一个的 `model` 输入。**8G 上 Qwen 同时只挂 1–2 个，SDXL 能挂 3 个。**

#### 画质代价：`nsfw_qwen_21` 的权重不是免费的（2026-12-11 实测）

**结论：这个 LoRA 权重越高，细节越少。** 同 prompt 同 seed / 832×1216 / 25 步 / cfg1.0 / er_sde+beta，只改 `strength_model`。两组独立实验（不同 prompt）方向一致：

**实验 A（窗外托腮 prompt，seed 7001/7002）：**

| 权重 | 拉普拉斯方差 | Sobel 均值 | 高频能量比 | 唯一色 |
|---|---|---|---|---|
| **0.0（裸跑）** | **152.0 / 194.9** | **27.2 / 30.1** | **0.0126 / 0.0162** | 1394 / 1358 |
| 0.7 | 128.4 / 181.7 | 26.7 / 28.4 | 0.0109 / 0.0155 | 1212 / 1548 |
| 1.0 | 120.6 / 139.9 | 24.4 / 28.1 | 0.0097 / 0.0120 | 1252 / 1757 |

**实验 B（背带实体纹理词的 prompt「可见毛孔/根根发丝/织物经纬」，seed 7101，验证「权重曲线形状」）：**

| 权重 | 0.0 | 0.4 | 0.6 | 0.8 | 1.0 | 1.2 |
|---|---|---|---|---|---|---|
| lap | **127** | 103 | 99 | 104 | 98 | 90 |
| bstd | 8.57 | 7.57 | 7.67 | 7.79 | 7.39 | 7.17 |

**实验 B 揭示一个更重要的规律：断崖在 0→0.4（-19%），之后 0.4→1.2 基本平台（103→90，缓慢下滑）。** 也就是说「挂 vs 不挂」是最大的画质分水岭，挂上以后从 0.4 加到 1.2 的额外损失没有想象中大。这跟实验 A 的"0.7 vs 1.0 差距不大"互相印证。seed7102 复现同样形状（0.6→1.0 = 92→83→77）。

**为什么会这样**：解禁 LoRA 的训练目标是「让模型敢画」，训练数据的高频细节密度不如原始预训练集，权重越高越把底模往那边拽。这是设计取舍，不是 bug。

**实操口径（经实验 B 修正）**：
- **要最高画质** → 裸跑（w=0）。2026-12-11 前工作流全部写死 @1.0，用户反馈「不如刚下载时清楚」，主因就是这个 LoRA 一直开满。
- **要解禁但也要画质** → **0.6**（不是 0.8）。因为 0.4 以后是平台区，0.6 已经能拿到绝大部分解禁强度，细节损失比 0.8 小。0.8 只比 0.6 多一点点解禁、却更糊。
- **真的需要露骨内容** → 1.0。日常写实不要开满。
- **补细节有真解法（实验修正，但见视觉限定）**：串联 `qwen_detail_fix_v2` **在指标上能补回一部分**——`nsfw@0.8 + detail_fix@0.5` 把 lap 从 104.1（纯 nsfw@0.8）拉回 **112.8**，+8.4%；detail_fix@0.3 也能拉到 109。detail_fix 单独挂时几乎不降质（0.5 时 lap 127.2→131.6，+3.4%）。
  - **视觉监督限定（2026-12-11，47 张目视）**：那 +8.4% lap 是**高频噪声**，不是毛孔回归——人眼在 `nsfw@0.8 + detail@0.5` 上**看不到皮肤质感恢复**，只看到衣褶变碎、脸仍塑料。它是**锐化器，不是真实感还原器**。要真修皮肤质感走 `16-sam-handfix` / inpaint，别指望叠 LoRA。这条是"指标对、结论被眼睛推翻"的典型。
- **别叠 Natural-Exposure 补画质**：`nsfw@0.8 + Natural-Exposure@0.45` 实验实测 lap 从 104 暴跌到 **60**（-42%），它和 nsfw 叠加是灾难，不是补药。§10.3 说的"双 LoRA 串联补质感"要看清配的是哪两个——Natural-Exposure 单用行，跟 nsfw 一起用不行。

**这件事的普适教训**：任何「功能向 LoRA」（解禁、换装、风格）都可能在压画质。换 LoRA 或调权重后如果觉得糊了，第一个要试的是**把权重降下来或直接关掉**，而不是加负面词或调 sampler。补细节优先用 `qwen_detail_fix_v2`（安全），别用 Natural-Exposure 去救 nsfw。

#### 节点细节去哪查

LoRA 相关的加载器分工（`LoraLoader` / `LoraLoaderModelOnly` / `LoraModelLoader` / `LoadLoraModel` / `LoadLoraTextEncoder` / `LoraLoaderBypass` 五兄弟怎么选）、`model/patch` 里哪些对 DiT 真有效，见 skill `comfyui-node-reference` 的 `references/02-模型与潜空间.md`。


## 4. 用 API 跑工作流

三个端点：

| 端点 | 方法 | 作用 |
|---|---|---|
| `/prompt` | POST | 提交 API 格式工作流，返回 `prompt_id` |
| `/history/{prompt_id}` | GET | 查状态与输出，节点跑完才出现 `outputs` |
| `/view?filename=&subfolder=&type=output` | GET | 取图片字节 |

提交体是 `{"prompt": <工作流 dict 本身>, "client_id": "<任意字符串>"}`。注意外层键叫 `prompt`，里面装的是整份工作流，不是提示词。

```python
import json, time, os, urllib.request, urllib.parse, uuid

HOST = 'http://127.0.0.1:8188'
WF   = r'$COMFY_ROOT/我的工作流-Qwen21越狱版.json'
OUT  = r'$OUT_DIR'

wf = json.load(open(WF, encoding='utf-8'))
wf['4']['inputs']['prompt'] = '银发少女站在雨夜霓虹街头，电影感光效，写实风格'
wf['6']['inputs']['seed']   = 123456789
wf['8']['inputs']['filename_prefix'] = 'qwen21_test'

req = urllib.request.Request(
    HOST + '/prompt',
    data=json.dumps({'prompt': wf, 'client_id': uuid.uuid4().hex}).encode(),
    headers={'Content-Type': 'application/json'})
pid = json.load(urllib.request.urlopen(req))['prompt_id']
print('prompt_id', pid)

deadline = time.time() + 600
while True:
    h = json.load(urllib.request.urlopen(f'{HOST}/history/{pid}'))
    entry = h.get(pid)
    if entry and entry.get('outputs'):
        break
    if time.time() > deadline:
        raise TimeoutError('10 分钟没出图，去看 ComfyUI 控制台')
    time.sleep(2)

for node_out in entry['outputs'].values():
    for img in node_out.get('images', []):
        q = urllib.parse.urlencode({'filename': img['filename'],
                                    'subfolder': img.get('subfolder', ''),
                                    'type': img.get('type', 'output')})
        data = urllib.request.urlopen(f'{HOST}/view?{q}').read()
        dst = os.path.join(OUT, img['filename'])
        open(dst, 'wb').write(data)
        print(dst, len(data) // 1024, 'KB')
```

要点：

- 提交失败先看返回体里的 `node_errors`，它直接指出哪个节点的哪个字段不合法（缺模型文件最常见）。
- 队列里还有任务时 `/prompt` 照样收，`prompt_id` 有效但 `outputs` 迟迟不出现，不是超时逻辑有问题。
- `SaveImage` 的 `filename_prefix` 决定文件名，换模型时改成能一眼认出的前缀（现有习惯：Qwen 用 `qwen21uc_nsfw`、MOSS 用 `moss_image`、对比实验用 `cmp_`）。
- 取图优先用 `/history` 返回的 `filename`，不要自己拼 `ComfyUI\output\` 路径 —— 轮转与子目录会让人猜错。
- 出图后把文件搬到 `$OUT_DIR`，并回报 seed 与所用模型。

## 5. 显存与内存

机器是 RTX 4060 Laptop 8G 显存 + 16G 内存。

- 启动必须带 `--lowvram`（脚本已带）。ComfyUI 自己开 `DynamicVRAM`，文本编码器与 DiT 按需换入换出；MOSS 的 7002MB encoder + 5162MB DiT 在 8G 卡上实测不 OOM。
- **内存是真瓶颈**，不是显存。跑之前关 `sqlservr`、`LeSearch` 和没用的浏览器页签，可用内存拉到 6GB 以上更稳。
- **一次只加载一个扩散模型**。切模型时 ComfyUI 会自行卸载上一个，但同时开 SD WebUI 一起抢显存必炸。总体积随增删模型变化，不维护具体数——需要时现场 `du -sh` 或看目录。
- Qwen 用 `UC-Q4_K_M` 这个 GGUF 是 8G 卡跑得动的唯一形态，换 fp16 原版一定爆。
- **实测耗时（统一 832×1216 / 8G 卡）**：Krea2 8 步 **48s**；MOSS 50 步 **84s**（25 步 40s）；Qwen 25 步 / cfg1 **116s**；同条件带参考图 **141.5s**；cfg3 负向版 **217s**。慢先怀疑内存换页，不是模型坏了。
- 512×512 / 8 步的 Qwen 只需 42.5s（cfg3 为 63.4s），验证接线、试提示词用这个尺寸，别拿 1024 全尺寸当调试成本。

## 6. 红线

1. **不覆盖已有工作流 JSON**。要改参数就改内存里的 dict 再提交，或另存 `-我的调整-<日期>.json`。`我的工作流-Qwen21越狱版.json` 只有两份历史备份：`.bak-20261014.json`（改 LoRA 前）与 `.bak-negfix-20261114.json`（修 negative 端口前）。
2. **模型文件不移动、不重命名**。工作流按文件名引用，改一个名字整条链断，报 `value not in list`。
3. **UI 格式与 API 格式不混放**。API 格式别塞进侧栏目录，UI 格式别直接 POST。
4. **新建工作流记得另存进 `user\default\workflows\`**，否则侧栏看不到、下次会话找不回。
5. **不改 ComfyUI 源码**。唯一动过的是 `nodes.py` 的 `LoadImage` 递归扫描（姿势库要用，见 `person-asset-library`），备份 `nodes.py.bak-pose-gallery-20261028`。

## 7. 排错

**解剖崩坏先看构图，不是先调参数**：MOSS-Image 是 5B 单流 DiT，多肢体交叠必崩（腿部断裂、两条腿融合、多手）。经验式：崩坏程度 = 关节折叠数 × 入画肢体数。改法在 skill `adult-framing` §4（少折叠、少肢体、给边界、拆图），负向词 `多余肢体, 三条腿, 断肢, 融合的身体`。**降步数、调 CFG、换采样器都救不了这个问题。**

| 现象 | 先查 |
|---|---|
| 8188 连不上 | 没起服务；用 §1 的命令行起，注意 `python_embeded` 不是系统 python |
| 腿/手畸形、人融合 | 构图复杂度超模型能力 → 见 `adult-framing` §4，别在提示词上加权重硬顶 |
| `c10.dll` 报错 | 缺 VC++ 运行库，装 `https://aka.ms/vs/17/release/vc_redist.x64.exe` |
| 提交后立刻 400 | 提交的是 UI 格式；或 `prompt` 键里塞的是提示词字符串而不是工作流 |
| `Saving image outside the output folder is not allowed` | `SaveImage.filename_prefix` 写成了**绝对路径**（如 `$OUT_DIR/.../ref`）。0.43.0 只允许存到自己的 `output/` 内。改成纯相对前缀，取图后用 `/view` 搬到目标目录 |
| 脚本轮询 `/history` 永远等不到 `outputs`、卡死 | 任务其实 `status_str=error` 失败了。轮询必须同时检查 `status.status_str=='error'` 并打印 `exception_message`，失败即抛，别只等 `outputs`——否则任何失败都变成死等 |
| `value not in list`（模型名） | 工作流里的文件名与 `models\` 下实际文件不一致 |
| `TypeError: e is not iterable` | 把 API 格式放进了侧栏 |
| 侧栏看不到新工作流 | 文件没放进 `user\default\workflows\`，或格式是 API |
| 出图极慢 / 卡住 | 内存不足在换页；关掉 sqlservr、LeSearch、浏览器 |
| 图在哪里找不到 | 在 `ComfyUI\output\`，没搬到 `$OUT_DIR` |
| 8188 忽然连不上、`netstat` 只剩 `TIME_WAIT` | 起服务的那个后台 job 收尾把子进程带走了，见 §1 的 `Start-Process` 独立拉起 |
| 客户端提交脚本被杀，队列还在跑 | 正常：采样在服务端，`/prompt` 已受理的任务会跑完，图落 `output\`，重新搬一次即可 |
| 每张图完全一样 | `seed` 写死（Qwen 默认 42） |
| 负面提示词没反应 | Qwen 需同时满足三条：`KSampler.negative` 接 `['4', 1]`、`negative_prompt` 非空、`cfg` ≥ 3.0。缺一条就完全无效（cfg=1 时实测像素差 0.0） |
| LoRA 控制台刷 `shape '[...]' is invalid for input of size N` | LoRA 与本机 UNet 维度不匹配，正在静默跳过。核 `lora_A.weight` 第二维：Qwen-Image 2.1 是 4096，3072 的挂不上 |
| LoRA 下拉里看不到某个文件 | 放错子目录不会隐藏（官方递归扫子目录）；真看不到是文件不在 `models\loras\` 下，或扩展名不是 `.safetensors`。embedding 类 `.pt` 放 `models\embeddings\` |
| MCNL 挂上去像没挂 | 见 §3.4 实测作废，它是 hidden 3072，本机 4096，无修复路径 |
| 出图比预期慢一倍 | `cfg > 1` 每步跑两次前向，217 秒 vs 116 秒。要速度就用 cfg=1 主工作流 |
| MOSS 出的字糊 / 位置乱 | 用 `布局定位` 工作流 + bbox，别指望纯文字描述 |
| 参考图接上了但姿势没跟随 | 判据只看**输出尺寸**：等于参考图 32 对齐尺寸才算接通（900×1200 → 896×1184）。尺寸仍是 1024×1024 = 图压根没进去，回 §3.1b 换点号路径写法 |

## 8. 选型对照（2026-11-14 实测，现役模型）

统一口径：832×1216、8G 卡、同一条中文描述（25 岁东亚女性 / 齐肩短发 / 银耳环 / 米色开衫 / 蓝书 / 书架）。

| 维度 | Qwen-Image-2.1 | Krea2 turbo | MOSS-Image SFT | SD1.5 majicMIX |
|---|---|---|---|---|
| 耗时 | 116s | **48s** | 84s | **6–7s** |
| 皮肤 / 写实度 | **最强**，毛孔、汗珠、体毛、轻微失焦 | 强，素人快照感 | 中，比 Qwen 软一档 | 最弱，一律偏白偏滑像蜡 |
| 手部结构 | 写实向 **10 指全对**，甲床清晰；**动漫向按构图分档，见 §12** | 对，指头偏软 | 弱，指根融合 | 6–7 指，细长如枝 |
| 中文提示词 | 好，中英等价（§9） | 好，形制类词会漂 | **最贴字面**（6/6 命中），但 seed 噪声大 | **无效**，CLIP 无中文对齐 |
| 双人同框 | 4 臂 4 腿干净 | 干净 | 干净，但要求上下分层 | 横版可，脚趾崩 |
| 负面词 | 需 cfg≥3 + 接 `['4',1]`，代价 1.87× | cfg1 时被丢弃 | 有效（cfg 3.0） | 有效 |
| 独占能力 | **参考图锁姿势 + 锁人物外貌**（§3.1b） | 最快 | 版式文字、bbox 布局 | openpose 关节级控制 |

一句话选型：**写实与手部 → Qwen（画质优先就裸跑，要解禁用 0.6）；要快又要中文 → Krea2；要文字排版 → MOSS；要 7 秒试构图或调关节 → SD1.5；动漫画风 → 最快纯赛璐璐走 Krea2 裸底座、要手绘厚涂质感走 MOSS + `axiom_moss_anime`（§11）。**

**画质不是「换个模型」的问题，是「挂了什么 LoRA、正向写了什么词」的问题。** 2026-12-11 实测两件事，都反直觉：

1. **LoRA 权重是画质的一等变量**（§3.4「画质代价」）：`nsfw_qwen_21` 从 0.0 到 1.0，拉普拉斯方差掉 20–30%。历史图里它一直焊死 1.0——所以「改成裸跑明显变清楚」成立，但「历史清晰度随时间退化」不成立（见 §10.5b，那是画幅与题材切换）；别把这两句话混成一句因果。
2. **正向词写不写实体纹理，差别比换模型还大**：`可见的皮肤毛孔 / 根根分明的发丝 / 可见的织物经纬` 这类词直接把细节密度顶上去。负面词只能挡塑料感，挡不出细节——**负向管「别画什么」，正向才管「要画什么」**。

**语言维度单独成节**：同一条提示词换语言，四个基座的反应差 2–3 倍量级——Qwen 几乎不变（SSIM 0.772 / edgeNCC 0.634），Illustrious 直接跳出无关的图（edgeNCC −0.046，等同换了一条提示词）。判据、seed 噪声基线、长度控制实验全在 **§9**。跨基座搬提示词前先看那一节，尤其「中文在 CLIP 系上无效」这条。

已裁掉的 SDXL（`deepblueXL_v020`）不进对照表：画手比 SD1.5 更差（5–6 指、指甲染蓝）、宽度上限 1024、皮肤是精修滤镜，被 Qwen 全面覆盖。历史数据在 skill `stable-diffusion` 的「8G 上的三条死线」一节，日后装回 XL 时再参考。

### 8.1 Illustrious 系（SDXL 血脉）的独立定位

`beretMixReal_v120VAE` 是本机唯一常驻的 Illustrious checkpoint（C 站 1360673 v12，6.46 GiB 全量包，CLIP+VAE 都在里面）。它和上面四家**不是同一类东西**：

| 维度 | 它强在哪 | 它弱在哪 |
|---|---|---|
| 审美 | **日系甜美脸**是权重里带的，不写脸型词也是那一种；皮肤磨得像精修写真 | 磨皮过头，毛孔/汗珠/体毛全没有，写实度打不过 Krea2 |
| 中文 | CLIP 无中文对齐，**中文提示词基本无效**，必须英文 | — |
| 采样 | Euler a / 30 步 / cfg 7 / **CLIP skip 2**（`CLIPSetLastLayer` 设 -2，这是 Illustrious 与 SDXL 的关键差异） | 30 步 × 6.46 GiB 在 8G 上比 Krea2 慢 3–4 倍 |
| 尺寸 | 832×1216 稳，1024 宽是上限 | — |

接线：`CheckpointLoaderSimple` → `CLIPSetLastLayer(stop_at_clip_layer=-2)` → 两个 `CLIPTextEncode` → `KSampler(euler_ancestral, normal, 30 步, cfg 7)`。**`stop_at_clip_layer` 漏了会明显发灰发平**，这是 Illustrious 最常见的踩坑。

选型：**要「日系甜妹写真」这种成片感 → 它；要真实照片质感 → Krea2/Qwen。** 两家不重叠，不是替代关系。

**没有严格 A/B**：三个新模型出图尺寸相同、SD1.5 为 512×768，prompt 语义一致但非逐字相同，判断来自看图经验而非控制变量实验。要下严格结论需同 prompt / 同尺寸 / 同 seed 重跑。

**全量资产清单**（每个目录几个文件、体积、哪些删不得、8G 硬约束）见 `$TOOLS_DIR\本机模型清单.md`。本 skill 只写能力、接线与排错，数量会变，不在这里维护。

## 9. 提示词语言对基座的影响（2026-12-09 实测，40 张对照）

同一份提示词的中英文版，喂给本机四个基座差别有多大——不是感觉问题，是可量化问题。本节全部数据来自一次控制变量实验：**832×1216 / 同 seed / 同参数 / 同 LoRA 组合**，只换语言。

两组提示词：
- **A 普通写实**（咖啡馆、25 岁东亚女性、齐肩黑发、米白开衫、右手托腮、左手持带裂纹白瓷杯、右侧窗光、85mm f1.8、半身）——考「日常描述」。
- **B 文化特定**（明制汉服、织金马面裙、深红缎带、冰糖葫芦、北方胡同、灰砖红门、冰凌、35mm、全身）——考「中文独有词汇」有没有被真理解。

四个基座：Qwen-Image-2.1（GGUF + nsfw LoRA 1.0）/ Krea2 turbo（darkbrush 0.8）/ MOSS-Image SFT / Illustrious beretMixReal（CLIP skip -2）。

### 9.1 一句话结论

**语言差异的大小，完全由该基座的文本编码器是不是多语言大模型决定；不是由参数、也不是由提示词写得好不好决定。**

| 基座 | 文本编码器 | 中英同 prompt 的几何一致性（SSIM / 边NCC） | 判定 |
|---|---|---|---|
| **Qwen-Image-2.1** | qwen3vl-8b | **0.772 / +0.634**（汉服 0.784 / +0.640） | **语言几乎无影响**，中英是同一件事的两种说法 |
| **Krea2 turbo** | qwen3vl-4b | 0.621 / +0.306（汉服 0.465 / +0.193） | 有影响，但构图、服装、景别仍守得住 |
| **MOSS-Image SFT** | qwen3.5-9b | 0.582 / +0.289（汉服 0.424 / +0.392） | 有影响，中文更贴字面（见 9.4） |
| **Illustrious** | SDXL 双 CLIP | **0.321 / −0.046**（汉服 0.316 / −0.008） | **中文基本无效**：两张图之间没有任何几何对应 |

判据看 **edgeNCC（梯度图归一化互相关）**，不是 SSIM。SSIM 会被「都是米白开衫 + 木架背景 + 暖色调」这类颜色统计巧合抬高；edgeNCC 接近 0 就是「结构上毫无关系」。Illustrious 那 −0.046 意味着中文版和英文版出的是两张**互不相关**的图。

### 9.2 关键对照：语言差异必须跟 seed 噪声比

单看「zh vs en 的 SSIM = 0.62」，无法判断这算大还是算小。必须拿**同语言换 seed** 的噪声当基线：

| 基座 | 中英 SSIM | 同语言换 seed SSIM（噪声基线） | 语言效应 | 解读 |
|---|---|---|---|---|
| Qwen-Image-2.1 | 0.772 | 0.354 | **−0.418** | 差距真实存在但比 seed 噪声小得多 → 语言是「扰动」不是「换题」 |
| Krea2 turbo | 0.621 | 0.409 | −0.212 | 文字在这里的权重比 Qwen 高 |
| MOSS-Image SFT | 0.582 | 0.498 | −0.084 | 语言影响与 seed 噪声同量级 → 几乎可忽略 |
| Illustrious | 0.321 | 0.338 | **+0.017** | **语言差异 ≈ seed 噪声**，即中文提示词对它是纯随机扰动 |

这条读法很重要：**MOSS 的 0.582 看起来比 Qwen 差，但它的 seed 噪声也大（0.498），扣掉基线后语言效应只有 0.084；Qwen 的 0.772 看着好，其实是它的 seed 更稳。** 不扣基线的横向比较是错的。

### 9.3 长度不是混杂变量（已排除）

常见质疑：中文 173 字、英文 654 字，会不会是「长度」而不是「语言」在起作用？实测排除。

用内置分词器实测（`comfy/text_encoders/qwen25_tokenizer` 与 `qwen35_tokenizer`，BPE 直接编码）：

| 提示词 | 字符数 | qwen25 token | qwen35 token |
|---|---|---|---|
| 中文·咖啡馆 | 173 | 133 | 121 |
| 英文·咖啡馆 | 654 | 156 | 156 |
| 中文·汉服 | 125 | 103 | 89 |
| 英文·汉服 | 492 | 124 | 123 |

**字符数差 3.8 倍，token 数只差 15–30%。** 中文 1 字 ≈ 1.3–1.4 token，英文 1 词 ≈ 4 token——所以「英文写得更长所以更准」这个直觉在 token 层面根本不成立。

再加一组长度对调控制实验（Qwen / Krea2 各两张）：

| 操作 | Qwen SSIM | Krea2 SSIM |
|---|---|---|
| 原始（中文简练 vs 英文啰嗦） | 0.772 | 0.621 |
| 中文展开到英文的啰嗦度 vs 英文压缩到中文的简练度 | 0.761 | 0.497 |

Qwen **几乎不动**（0.772→0.761，差 0.011 在噪声内）；Krea2 反而下降。**结论：把中文写长不会让 Krea2 变准，把英文写短也不会让它变差。** 语言差异来自编码器对两种文字的语义表征，不来自长度。

### 9.4 四个基座的具体差异（按可操作性排序）

**① Qwen-Image-2.1：中英可以随意混写、互相翻译**
两组提示词、两个 seed，中英版都是「同一个人、同一个姿势、同一套衣服、同一个机位」。差异只在次要细节：中文版杯身裂纹更明显、英文版窗框阴影更清楚；汉服场景中文版马面裙褶更规整、英文版 tanghulu 被理解成山楂串但糖衣画得更亮。
**实操**：中文写就行，不用为它翻译。要精确控制某个词时，中英混写（`米白色粗针织开衫 chunky knit cardigan`）不会打架。

**② Krea2 turbo：中文能守大结构，细粒度会漂**
咖啡馆组中英差异小（衣服、姿势、光位全对）；汉服组差得明显——中文版是「浅青色马面裙 + 深红缎带」的规整明制，英文版把 Mamianqun 理解成「半身长裙 + 横向金色织带」，裙型变成了筒裙。
**实操**：中文可用；涉及形制、纹样这类**没有英文对等词的概念**时，中文优先，别为了「更准确」去翻成英文。

**③ MOSS-Image SFT：中文服从度最高，但语言差异被 seed 噪声淹没**
汉服组的中文版是四个基座里最贴字面的（马面裙形制、织金、缎带、冰糖葫芦的糖衣全中），英文版则把汉服画成了「和服式交领 + 百褶长裙」。但它的 seed 噪声也最大（0.498），所以「语言效应」数值上最小。
**实操**：要逐项约束的中文描述 → 用它；同一个提示词重跑会大变脸，别指望它稳定复现。

**④ Illustrious（SDXL 血统）：中文提示词完全无效，必须英文**
中文版两次 seed 都出**内衣写真**，与提示词内容（咖啡馆/汉服）毫无关系——这是 CLIP 对中文 token 无对齐时的典型表现：文字被当成噪声，采样完全交给 seed 先验。英文版则严格照做（咖啡馆坐窗边、汉服站门前）。
**实操**：这条线只写英文。任何「中文提示词在 SDXL 上不生效」的怀疑，用这个实验就能定性——不是权重问题，是 CLIP 词表里就没有中文。

### 9.5 复现这套实验的最小脚本要点

- 四个基座的工作流直接用 `工作流库\Qwen\01`（Qwen）、`工作流库\Krea2\08`（Krea2）、`工作流库\MOSS\09`（MOSS）、`工作流库\通用\18`（Illustrious）号，只改 `text` / `prompt` 字段、尺寸、seed、`filename_prefix`。
- **`lora_name` 必须从 `/object_info/LoraLoaderModelOnly` 读回来再塞**（见 §3.4 接线坑 1），手写正斜杠会 400。
- **判据组合**：SSIM（整体）+ edgeNCC（结构对应）+ 同语言换 seed 基线。只有 edgeNCC 能区分「颜色巧合」和「真的同一张构图」。
- 单张耗时（832×1216，8G）：Qwen 112–122s / Krea2 50–56s / MOSS 76–107s / Illustrious 22–30s。40 张全跑约 45 分钟。
- 对照图与原始数据：`$OUT_DIR\cmp-lang\`（`metrics_summary.csv`、对比图 A/B/C）。

### 9.6 一句话选型补充

**同一条提示词的英文版，在 Qwen 上 ≈ 中文版；在 Illustrious 上 ≈ 换了一个完全不同的提示词。** 跨基座搬运提示词时，先确认目标基座的编码器是不是多语言的（Qwen3-VL / Qwen3.5 系 → 是；SDXL/SD1.5 系 CLIP → 否），再决定要不要翻译。

## 10. 拿参考图复现风格（2026-12-08 实测，两组案例）

别人用别的模型出的图，想在本机复现到「像同一批作品」。实测两组（国风玄幻+巨兽同框 / 纯蓝天+薄纱+逆光），结论是**能复现，且相似度可以很高**，但成败几乎全在提示词写法的具体程度上，不在采样参数。

### 10.1 复现流程（六步，顺序别调）

1. **逐张视觉分析**，不靠印象。拆成六个维度逐项写：构图（机位/占画比例/景深层次）、光线（主光方向/过曝区位置/光斑种类）、材质（织物/金属/皮肤各自的反射特性）、色彩（背景占比/唯一暖色点缀/肤色冷暖）、人物（脸型/年龄观感/妆感/发丝状态）、镜头瑕疵（光圈形状/眩光/色散/雾霭）。少写一维，后面就少一层效果。
2. **量化影调基准**：读参考图的明度均值、过曝像素占比（≥245）、暗部占比（<40）、对比标准差。这四个数决定「像不像那一类片」，比肉眼判断可靠——很多复现失败是整体影调跑偏，不是内容不对。
3. **反推 3–4 个提示词变体**，每版针对一类不确定点：结构解剖型（逐项列可见元素）、术语型（用摄影/渲染术语当主轴）、极简型（测「最少要几个词才站得住」）、锁定型（针对前一版失败点追加约束）。
4. **每变体跑 2 个 seed**，同尺寸同参数，只看变体间差异。
5. **对照基准量化**，同时肉眼比对，两者都说好才算成。
6. **定位差距归属**：分成「提示词能补的」与「模型上限」两类，后者不要继续调词硬顶。

### 10.2 实测有效的提示词写法（每条都验过前后差异）

| 想控的东西 | 写不到位会怎样 | 必须写成的样子 |
|---|---|---|
| **机位纵深** | 写成「X 占前景」，模型给并排关系，压迫感全丢 | 「超广角近距离、镜头几乎贴着主体、从画面左下角斜向伸入、鼻尖贴近镜头、边缘因景深明显失焦」——**这一条占复现度约一半** |
| **过曝** | 只写「高对比」，出来暗部 27% | 「大面积白色过曝光晕、高光区完全过曝为纯白、放射状光芒」→ 过曝 3.3%、暗部 6.8% |
| **镜头光学瑕疵** | 概括写「光晕」，只出一层 | 逐项列清单：六角形光圈 / 彩虹眩光条纹 / 色散 / 闪粉 / 雾霭。漏一项少一层 |
| **裙长** | 中文「纱裙」默认理解成及地长裙 | 「短款蓬蓬裙 + 裙摆掀起露出双腿 + 露出整条腿」才收得住 |
| **脸型年龄** | 「少女」默认出 24–26 岁 | 「娃娃脸、脸只有巴掌大、眼距略宽的大眼睛、十九岁」立刻收敛 |
| **前景占比** | 「有虚化花瓣」只剩左下角一点 | 「前景下缘大量虚化的白色花瓣与散景光斑」面积才铺得开 |
| **多主体关系** | 平铺描述会合成一个 | 分层描述（上下 / 前后分开说），并明确「A 占前景 40%、B 位于右上方」 |

**通用原则：中文的词义粒度直接决定可控性。** 同一个概念，模糊词给默认值，精确词给指定值。这不是玄学，是实测可重复的。

**有参考图时另外两条适用（详见 §3.1c–3.1d）**：

| 想控的东西 | 写不到位会怎样 | 必须写成的样子 |
|---|---|---|
| **景别** | 只写「保持构图 / 保持镜头角度」，把「胸口以上近景」画成「到大腿的立像」 | 「近景、腰部以上裁切」这种可判定的措辞，单独占一行 |
| **换掉原图元素** | 只写「换成现代场景」，原图前景的垂挂物会自己跟过来 | 把原图的前景/中景具体物件逐项点名写进「不要保留」段 |

### 10.3 双 LoRA 串联（补质感，已验证接线）

主模型 + 一个质感向 LoRA 串联，能补掉单挂越狱 LoRA 时的「磨砂哑光」问题：

```python
wf["10"] = {"class_type": "LoraLoaderModelOnly",
            "inputs": {"model": ["9", 0],                    # 前一个 LoRA 的 model 输出
                       "lora_name": "Qwen-Image\\Qwen-Image-2.1-Natural-Exposure-LoRA-4000.safetensors",
                       "strength_model": 0.5}}
wf["6"]["inputs"]["model"] = ["10", 0]                       # KSampler 改接第二个
```

效果实测：皮肤从磨砂哑光变成油亮湿润带汗光，金铜铠甲从糊团变成可辨镜面浮雕。**8G 卡上 Qwen 挂 2 个是上限，别再加第三个。**

### 10.4 本机模型上限（提示词补不动，别硬顶）

这几项不是提示词问题，继续改词只会浪费算力：

1. **高频刺绣纹理**：参考图是密到发糊的手工刺绣，Q4 量化 + 中等分辨率下退化成「可辨认的花卉图案」。要追只能提分辨率或二采重绘。
2. **单根发丝穿脸**：参考图有几十根发丝各自沿不同方向越过脸颊，属分层渲染。扩散模型只能做到「成束同向飘」。
3. **半透明织物的边缘消解**：参考在过曝处碎成点状光，本机出整片半透明白，缺高频闪烁粒子。
4. **二次元插画式脸**：眼线/睫毛/唇线是锐利笔触叠照片质感，属 anime-real 混训底模的活。纯写实底模到某个幼度就开始崩五官比例。
5. **分辨率密度**：参考尺寸远大于本机单次出图，细节密度天然差一截，靠放大只能补锐度不能补信息。

### 10.5 分辨率与放大策略

- **调试档**：512×512 / 8 步，几十秒出图，只用来验接线与试提示词方向。
- **正稿档**：宽 768–816 的竖构图，25 步，单张两三分钟。
- **放大**：lanczos 插值到目标宽度 + UnsharpMask（radius 1.4 / percent 60 上下 / threshold 2）能补锐度、控体积；要真补细节得用二采重绘，耗时约为正稿的数倍。
- **放大不改变构图风险**：如果原图有解剖问题，放大只会让它更明显，先修原图再放大。

### 10.5b 「画质」到底由什么决定（2026-12-11 审计，266 张历史图 + 对照实验）

用户反馈「Qwen 现在不如刚下载时清楚」。**先把两件事分开，别混为一谈**：

1. **历史序列里「清晰度」有没有退化？没有。** 266 张历史图逐帧审计（见 `$OUT_DIR\2026-12-11-quality-audit\report.md`）：底座、LoRA、步数、cfg、sampler 从 12-07 到 12-11 完全一致；统一长边 512 口径下，12-09 的相对 12-07 是 **+207.5%**（p<0.00001），任何一天都没有低于基线。所谓「起点」是 12-09 14:07 的**画幅切换点 + 题材切换点**（832×1216 → 736×1440/768×1488，动漫平涂 → 真人摄影），不是清晰度衰减。
2. **那为什么主观上还是觉得「不如刚下载时清楚」？** 因为「刚下载时」是**裸跑**，后来工作流把越狱 LoRA 焊死在 1.0。这是「当下设置 vs 一个更好的可用设置」的差距，不是「现在 vs 过去」的时间退化。同 prompt 同 seed 的对照实验证明（§3.4）：

| 变量 | 影响量级 | 说明 |
|---|---|---|
| **LoRA 权重**（对照实验，非时间序列） | **−20~30%** 细节密度 | `nsfw_qwen_21` 从 0.0 到 1.0 单调下降。历史图里它一直是 1.0 没变——所以这一项解释的是「为什么你改成裸跑会明显变清楚」，不是「历史曲线为什么掉」 |
| **正向词里有没有实体纹理词** | **±20%** | `可见毛孔 / 根根发丝 / 织物经纬` 是最有效的三项；负面词写再全也挡不出细节 |
| **画幅 / 题材**（历史序列主因） | 隐性但最大 | 换竖幅后同 prompt 细节密度被摊薄；题材从动漫平涂换成真人摄影，拉普拉斯方差天然降低。带参考图时 `TextEncodeQwenImage21` 还会把尺寸覆写成 32 对齐值 |

**判据口径（重要，别再用错）**：

- **拉普拉斯方差受尺寸影响极大**，跨尺寸比是无效比较。同图 lanczos 放大到 1248 后，方差从 722 掉到 182——纯粹是采样密度变了。
- 要跨尺寸比，先统一缩到**全库最小长边**（512）再用 `INTER_AREA`（只降不升）。用 `INTER_AREA` 放大时会退化成最近邻，制造块状边缘、虚抬方差，是踩过的坑。
- 更稳的替代：**Sobel 梯度均值**（对尺寸不敏感）+ **唯一色数** + **bytes/pixel**（压缩率代理，锐利图在同格式下更大）。实测 `bytes/pixel` 与细节量的相关系数 **ρ=+0.773**，够用。

**要把画质顶上去，按这个顺序做**（成本从低到高）：

1. **降 LoRA 权重**或裸跑——零成本，收益最大。
2. **正向补实体纹理词**——零成本。写 `可见的皮肤毛孔、根根分明的发丝、可见的织物经纬、清晰的微对比`。
3. **加镜头参数**——`85mm f/1.8`、`浅景深`、`轻微的色散`、`细腻的胶片颗粒`。Qwen 对焦距与光圈的服从度很高。
4. **写「介质」词**——`原片、未经修图、未经调色`。这条最常被漏，但能明显减少 AI 感。
5. **提画幅**——832×1216 是甜点，再大要配合二采。
6. **二采精修**（`21-qwen-anime-hires` 那套）——只提锐度，不改结构。

画板词库里有对应分组：`画质·分辨率` / `画质·微细节` / `画质·镜头光学` / `画质·介质与后期`（order 8，正向）。

### 10.6 交付口径

- 单图与对比图**都要出**：单图给看效果，对比图给看差距。
- 对比图带标题 + 「参考原图 / 本机复现」标注 + 中间细分隔线，读的人不用猜哪边是哪个。
- 成图落 `$OUT_DIR\<日期>-<项目名>\`，过程图与参考图留在工作区项目目录，报告写清配方、量化数据、差距归属与下一轮改进顺序。
- **本机会话里推图用 `present` 工具**，不要用 Markdown 图片链接指向 `/api/file?path=...`——那个路由要站点登录 cookie，图片标签加载时不带 cookie，必返 401。

### 10.7 案例索引（方法论之外的原始数据）

本文只写可复用的规律。具体某次项目的完整过程记录（逐张视觉分析、全部提示词变体、每张的 seed 与量化值、agent 汇报原文）留在项目目录，不进 skill：

- 2026-12-08 抖音收藏两组（国风玄幻+巨兽 / 纯蓝天+薄纱）：`$WORKSPACE\日常\抖音复现\复现报告.md`，成图在 `$OUT_DIR\2026-12-09-douyin-repro\`。
- 2026-12-09 参考图控制权与换装换景（4 组 8 张对照，含 SSIM/MAE/梯度相关）：成图与四组拼图在 `$OUT_DIR\换装演示-1209\`、`$OUT_DIR\仙侠复刻-1209\`。

新做一次复现时，按 §10.1 六步走，把过程记到当次项目目录下的报告里，再把新发现的**通用**规律回填到 §10.2–§10.5。

## 11. 动漫画风专线（2026-12-11 实测，四个底座并行）

**结论先行：动漫感靠 LoRA + 触发词，不靠 prompt 堆词。** 纯手绘厚涂动漫（要质感层次）走 MOSS + `axiom_moss_anime`；**要最快出纯赛璐璐平涂，走 Krea2 裸底座（不挂 LoRA，48 秒）**，见 §11.5；Qwen 能硬拉出赛璐璐但手不稳；Illustrious 是半写实厚涂，线条平涂为零。

### 11.1 分派：动漫画风走哪条

| 需求 | 用什么 | 关键参数 |
|---|---|---|
| **最快出纯赛璐璐平涂（48 秒）** | **Krea2 裸底座，不挂任何 LoRA** | 8 步 / cfg1 / euler+simple / 832×1216；prompt 写「赛璐璐平涂、清晰黑色轮廓线、色块」；**别挂 darkbrush**（§11.5） |
| **纯动漫 / 赛璐璐平涂 / 动漫立绘（画风纯度优先）** | **MOSS + `axiom_moss_anime`**（`20-moss-anime.json`） | 触发词 `moss_seinen_style` + strength **1.0** + 短边 **512–768** + **14–20 步** |
| 动漫感 + 手在做事（托/握/捏/持特写） | Qwen + `nsfw_qwen_21`（`01-qwen-t2i.json`） | cfg 1.0 / 25 步 / 手占画面 ≥40%；prompt 三词骨架见 §11.6 |
| 动漫场景 + 强光效 + 材质（机能/古风立绘） | Illustrious `beretMixReal_v120VAE`（`18-illustrious-checkpoint.json`） | euler_ancestral / 30 步 / cfg 7 / **CLIPSetLastLayer(-2)** |
| 动漫成片要 1.5× 尺寸 + 更挺描边 | Qwen 两段精修（`21-qwen-anime-hires.json`） | 第二段 **dn 0.45**；**只提清晰度、不改结构** |
| 纯真实感快照（非动漫） | Krea2 turbo | 见 §3.3 |

### 11.2 MOSS 动漫链的最优参数（四项钉死，缺一项就掉档）

| 项 | 取值 | 依据（同 prompt 同 seed 对照） |
|---|---|---|
| **触发词** | `moss_seinen_style`（放 prompt 最前） | 缺了它，挂 0.8 也出超写实像 |
| **strength_model** | **1.0** | 0.8 偏弱（头像仍半写实）、1.2 过冲（细节变密往厚涂走） |
| **步数** | **14–20**，别用 50 | 50 是 MOSS 写实版默认值，步数越高越往纹理细节走、平涂被稀释 |
| **尺寸** | 短边 512–768 | **分辨率是最大的哑变量**：同 prompt 同 0.8，512² = 纯赛璐璐，832×1216 = 半写实插画 |

**闭环证据**：同 prompt 同 seed，0.0 与 0.8 的 MAD 16.25/255、差异像素 70.06%、bbox 全图；边缘密度 **1.370 → 3.020（+120%）**，拉普拉斯 3.175 → 6.971。0.0 是近单色淡描，0.8 是多一倍边缘的赛璐璐图——**多出来的那一倍边缘就是轮廓线与色块分界**。判据是结构性的（噪声不会让全局边缘密度翻倍），不是像素噪声。

### 11.3 两个最反直觉的坑（这次各踩一次）

1. **写实向词会抵消动漫 LoRA。** `半写实 / 厚涂光影 / 次表面散射 / 浅景深 / 电影级光效 / 发光粒子` 这些词把底模拉回写实像，71 MB 的 LoRA 压不住 5.4 G 底模。写动漫要写 `赛璐璐平涂 / 清晰黑色轮廓线 / 色块 / 动画截图画质 / 线条干净`。
2. **prompt 里写「动漫 / 二次元」不能代替触发词。** 触发词是 LoRA 特征的唯一开关，任何自然语言同义词都不激活它。

### 11.4 每个 LoRA 先读元数据，别猜触发词

safetensors 头部 `__metadata__` 里直接有触发词与推荐强度：

```python
import json, struct
with open(path, "rb") as f:
    n = struct.unpack("<Q", f.read(8))[0]
    meta = json.loads(f.read(n)).get("__metadata__", {})
print(meta.get("trigger"), meta.get("recommended_strength_model"))
```

`axiom_moss_anime` 读出：`trigger = moss_seinen_style`、`recommended_strength_model = 1`、`format = comfyui-native-moss-image-lora`（已是 ComfyUI 原生格式，不用再转）。
**挂了 LoRA 但画风没变，第一个要查的就是触发词有没有用上，不是先怀疑接线。**

### 11.5 Krea2 的动漫画风（2026-12-11 重测，推翻前一天结论）

**前一天的判负是测量错误，不是能力问题。** 旧结论「Krea2 只能到 BJD 人偶 / 零线稿」是在**挂着 `krea2_darkbrush` @0.8** 的条件下测的——而 `darkbrush` 恰恰是把 Krea2 往写实快照方向拽的那一枚。拿它测动漫画风，等于给动漫底模戴了写实滤镜再下结论。

**裸底座实测（同 prompt / 同 seed 8801 / 832×1216 / 8 步 / cfg1）：**

| 组 | LoRA | 拉普拉斯方差 | 边缘像素占比(>30) | 唯一色 | 现象 |
|---|---|---|---|---|---|
| K1 | **无** | 903 | 0.106 | 1177 | **纯赛璐璐**：闭合黑色轮廓线完整、平涂色块、二分硬阴影 |
| K2 | darkbrush 0.8 | 1941 | 0.124 | 1558 | 描边变碎、色块被打成喷枪渐变，往「厚涂插画」走 |
| K3 | 无（seed 8802） | 769 | 0.090 | 1198 | 复现 K1，纯赛璐璐 |
| K4 | 无 + 动漫强化词 | 827 | 0.096 | 1166 | 与 K1 同向，强化词只微调，不改画风归属 |

**判据要看清边结构，不是看总边缘量。** K2 的拉普拉斯方差是 K1 的两倍多，但那是**高频噪声**（布纹、笔触碎点）堆出来的，不是线条。数「暗色硬边连通域」才分得开：

| 组 | 暗色硬边占比 | 暗色长条(>500px)数 | 笔画半宽 p95 |
|---|---|---|---|
| K1 无 LoRA | 0.0437 | 4 | 142.4 |
| K2 darkbrush | 0.0376 | 6 | **67.2** |
| K4 无+强化词 | 0.0432 | 6 | 142.4 |

K2 的笔画半宽从 142 掉到 67——**线条被切成碎段**，这正好是「喷枪感」的量化表现。

**结论与选型**：
- **Krea2 裸底座就是动漫底座**，48 秒出纯赛璐璐，是全机最快的动漫链路（MOSS+anime LoRA 要 60–90 秒）。
- **`krea2_darkbrush` 不要用在动漫题材上**，它专门服务于「素人快照 / 真实皮肤」。用它做动漫是拿错工具。
- 要 Krea2 做动漫：**不挂 LoRA 直接跑**，prompt 写 `赛璐璐平涂 / 清晰黑色轮廓线 / 动画截图画质 / 色块`，**别写** `半写实 / 厚涂 / 次表面散射`。
- 天花板：Krea2 的赛璐璐偏「现代日式 TV 动画」而非「90 年代赛璐璐」，阴影只有一层二分、没有中间的过渡层。要更厚的手绘感走 §11.2 的 MOSS。

负面样本保留在 `2026-12-11-anime/out/A-krea2/`（那是带 darkbrush 的旧样本，正因为挂了写实 LoRA 才判负）。本轮四张在 `$OUT_DIR\2026-12-11-krea2-base\`。

### 11.6 Qwen 硬拉动漫的 prompt 骨架（实测有效）

Qwen 是写实底模，动漫感靠三个中文词硬拉出来，缺一个就回写实：

```
二次元动漫插画，日式赛璐璐上色，手绘线稿 + <角色与场景描述> + <光影词>
```

实测 `B-D1-8802` / `B-D2-8802` 两条已到「干净日式赛璐璐」：线条分束、硬边二分平涂、粗眼线加细睫毛。**但头发丝状高光仍留写实痕迹**——这是底模先验，靠词压不掉。

**反向证据**：`qwen_detail_fix_v2 @0.5` 能挂（维度对），但在动漫题材上**减分**——细节上去了、赛璐璐感下来了，从厚涂推成写实渲染。要动漫感就裸跑，只挂 `nsfw_qwen_21`。

**Krea2 的动漫能力见上一节 §11.5**（2026-12-11 重测已推翻旧判负：裸底座就是动漫底座，判负来自误挂 darkbrush）。

## 12. 手部判据（2026-12-11 实测，跨底座 3 轮互相推翻后的定版）

**一句话：像素量决定「能不能画清」，底座先验决定「画出来是什么」。** 前者是通用规律，后者不能跨模型搬。

### 12.1 四档实测（证据强度已标注）

| 档位（手占画面） | Qwen（写实底座） | Illustrious（动漫底座） |
|---|---|---|
| 全身 ~40×70px | 崩（融指、无甲床） | 崩（融成 3–4 根） |
| 半身 ~120×180px | 右手 5 指全对；**左手不可判定**（长发同色系+肩甲遮挡） | **不可判定**（原判「对象丢失」已撤回） |
| 特写·**张开五指** ~300×400px | **不稳定 1/3**（8805 对，8807/8808 各 6 指） | 7 指（两手融合共用一个掌根，单 seed 待复现） |
| 特写·**握持/遮挡** | **稳定 2/2**（8806/8809 全对） | 稳（单 seed） |

**「张开五指是最差姿态」是跨底座通用规律**，只是写实底座失败率低。两个底座在握持/遮挡姿态都明显更稳。

### 12.2 手部能力是三个正交轴，报数必须分轴

| 轴 | 定义 | 谁失败 |
|---|---|---|
| ① **对象存在性** | 该画几只、画出几只，以及**能否验证** | Illustrious 特写档：两只手融合成一个对象 |
| ② **数量正确性** | 每只手几根指 | Qwen 张开五指 1/3 错（6 指）；Illustrious 半身 4 根、特写 7 指 |
| ③ **结构完整性** | 指节 / 指甲 / 掌纹 / 拇指对掌 | Qwen 半身丢拇指对掌；Illustrious 半身全丢 |

**对象轴有第四态：不可判定。** 这是**观测限制，不是模型缺陷**——把「看不清」写成「画不好」会冤枉模型，写成「画得好」会放过缺陷。写结论时必须标「不可判定」，不许给数字。

### 12.3 数手六步流程（禁止肉眼估数）

1. **先判可数性**：目标被遮挡超 1/3、指根不可见 → 直接判「不可判定」，省掉后面五次白跑。**握拳、托腮、手指交叠这类"手指互相遮挡"姿势，无论放大多少倍都判不可判定**——指根被遮挡是构图问题不是分辨率问题，放大救不回（实测 dual-lora 9张 + p3x 3张全落此类；只有四指并拢平放能数）。缩略尺度下别下"可数"结论——视觉监督曾把 p3x 握拳误判成"五指清晰可数"，放大 8× 才发现只有拇指食指清楚、其余三指叠合。
2. **裁切只留目标**：指尖带或手部区域，不带手掌（掌纹干扰）、不带背景（护甲高光、晶体折射、发丝都会伪装成指尖）。
3. **≥6× 放大 + 网格**：LANCZOS 放大后在**原图坐标系**上叠 50px 网格，读出每个指尖的原始像素坐标。
4. **圈编号**：ImageDraw 逐个圈出来标号，再逐个数。**别用肉眼估读指尖坐标**——视觉监督实测圈编号失败 4 次（目视估读偏差 100–400px），正确做法是工具化：HSV 肤色分割 → 距离变换 → 局部极大值找指尖，再回写坐标（这步没工具化就老实判「不可判定」，别硬报数字）。
5. **回看验证**：把编号图与原图逐点对一遍——**所有出错都发生在这一步**。
6. **每个数字必须能指回标注图**；指不回去就不许写数字。

### 12.4 四条教训（都是三方各自翻车换来的）

1. **单 seed 只能标「待复现」，不能叫结论。** 一张对了是单张侥幸，一张崩了是待复现。
2. **数量对 ≠ 证据对。** 报「7 指」数量正确、但两个坐标点在护甲板上——数量对也可能全错。
3. **拿局部推全局是最常见的错。** 「看了一只右手，推左手同数」和「看了一张图，推一个姿态」是同一个结构。
4. **同一个人同一个数字能错三次，且方向各不相同。** 唯一有效防线是「多 seed + 每张标注图 + 回看验证」这个组合，任何单点证据都不够。

### 12.5 要真修手，走 inpaint 不走精修

- **两段精修（`21-qwen-anime-hires.json`）结构零变化**：三档 dn 下手部 bbox 74/75/73px 几乎相同，指数恒为 3。它的价值只是边缘对比（比纯 lanczos 锐 17%–22%），高频占比 29.1%→30.6% 几乎不动——**没有生成新细节频带**。
- **放大不修结构**：崩的手放大后只是崩得更清晰；还会放大画风偏差（小图糊时掩盖的 3D 娃娃感，放大后锐化更明显）。
- **要修手走 `16-sam-handfix` 或 ControlNet hand / inpaint 分块重绘**，别指望精修链。

### 12.6 手部美观判据：数量对 ≠ 手好看（2026-12-11 视觉监督追加）

作者的硬标准：**没有畸形是基本，画面必须美**。所以手过检要**双及格线**——「不畸形」和「美观」都过才算及格（7 分以上），只满足前者最多 6 分。

**⚠️ "真实"和"美"是两个独立维度，别混（作者明确，2026-12-11）**：

| 维度 | 含义 | 判据 |
|---|---|---|
| **真实** | 像照片、结构对、皮肤像真人的 | 不畸形即可，是**及格线**不是满分线 |
| **美** | 画质、质地的细节足、值得看 | **细节少 = 丑**；这才是打分的真正依据 |

**真实 ≠ 美，而且真实不等于好。** 一张"真实但平淡、没细节、没氛围"的图是**丑的**（w0.5 纪实向真实但平淡 = 7 分）。真正的美 = 皮肤匀净有质感、发丝分明有空气感、眼神有光、质地扎实（w1.2 写真向 = 8.5 分）。**"像照片"只是及格，不是美；把真实当成美是这一轮最大的理解偏差。**

判分方向：**本项目默认写真向（细节/质地优先），不是纪实向（真实但平淡）**。同一个 lap=757 的 darkbrush 图，纪实向看"头发乱=缺点"，写真向看"头发蓬松有空气感、发丝分层清楚=优点"——**先定美向再评分**，别拿"真实"当"美"套。

**"好看的手"四条**（数量正确之后才谈）：
1. **指节不堆叠**：指根、指节层次分明，不是一根肉柱上并排几个甲床。
2. **腕掌有转折**：手腕到手掌有明确的腕骨过渡，不是前臂直接接一团掌。
3. **指尖服务视线**：指尖朝向引导画面焦点，不是各自乱指分散注意力。
4. **自然弯曲**：手指有符合用力的弧度，僵直并拢或全张都不是"美手"。

**手部畸形两种，判据不同**（视觉监督 8 批定版，9 张样本全可归入两类）：
- **"糊"（细节丢失）**：指根看得见但数不清 → 判**不可判定**；`sobel/lap` **降**。分辨率/遮挡问题，放大或改姿势可能救。
- **"错"（结构凭空生成/缺失）**：三根粗细均匀的圆柱并列当手指、肉团中段多出无法对应解剖的尖凸起、掌腕转折消失 → 判**畸形**；`sobel` **可能反而升**（凭空边缘抬高梯度）。`p3x_tumblr` 左手三圆柱、`p3x_anatomy` w1.2 尖凸起属此类。**"数出来是错的"比"数不清"更严重，指标还测不出，只能人眼看结构。**
- **单档崩 ≠ LoRA 崩**：p3x_tumblr w0.5 三圆柱崩（3.5 分）、w0.8 正常握拳（6.5 分）——同一 LoRA 相邻档差 3 分，低权重的崩多是单档 seed 随机性。判 LoRA 好坏至少看两档，别凭一档一票否决。

**可数性也是早预警**：视觉监督发现 `aurora` 场景 w1.3 时 `overexp_ratio` 才 0.0017（指标看着没过曝），但**手部已经因高光糊到不可数**；w1.6 指标才冲到 0.0103。**手比 overexp 指标更早暴露过曝**——手部不可数时就算指标没报，也要警惕高光溢出（见 §15 早期预警）。

**手部最优权重 ≠ 整体最优权重**：aurora 场景组按锐度指标 1.3/1.6 高，但**手部在 w1.0 才稳**（四指并拢可数、无黏连），1.3/1.6 手指糊到不可判定。要出手部特写别照整体 lap 峰值选权重。

**姿势复杂度决定手部成败（比权重更重要）**：视觉监督多批实测——**简单姿势手部更容易成立**（aurora 四指并拢平放 w1.0 可数），**复杂姿势是手崩高发区**（托腮、握拳抓握、手指交叠几乎全部不可判定：拇指被挡、指根不可见）。曾以为 p3x 解剖 LoRA 下"双手下垂五指可数"，放大 8× 后发现是握拳抓裤腰、只有拇指食指清楚、其余三指叠合——**缩略尺度别下"可数"结论**。要干净的手，先把姿势改成"四指并拢平放 / 自然下垂张开"，比调权重或加负面词有效得多。

### 12.7 全身构图优先查脚，不是查手（2026-12-11 视觉监督批次13）

之前所有人体判据都围绕"手"建。这批暴露盲区：**全身构图（含脚）时，脚趾比手指更高危**。
- **理由**：① 手常被遮挡（插兜/握拳/托腮）本就不可判定；② 脚通常完全暴露（赤脚/凉鞋/拖鞋）；③ 脚的训练样本远少于手；④ 脚在画面底部、面积小、常被忽略，脚趾数错比手指数错更隐蔽。
- **判据（硬判据，2026-12-11 批次14 升级）**：**全身图必须先放大脚部数趾，5 趾为及格线，数量不对直接判畸形、不给分。** 实测 ausboss_outfit_swap w0.5 左脚只 4 趾（缺小趾）、右脚 5 趾排列乱（大趾偏小、三四趾融合、末端疑似第六趾），w0.8 又出现左脚 4 趾、右脚疑似 6 趾 + 双手糊成一团——**两档 lap 637.6/648.8 连续全场第一、第二，人眼全废**。全身构图不查脚 = 必然漏判。
- **"指标全场第一却难看"标本已累计 5 个**：akhaliq w0.5/w0.8/w1.2（多出人头）、ausboss w0.5/w0.8（脚趾错）——**细节越密集（卷发/牛仔布/脚趾）指标越高，而密集处恰是最易画错处**。全身/多细节构图，指标越高越要人眼查。

## 13. 双采（两段采样）的权重怎么配（2026-12-11 实测，Qwen 832×1216）

**结论先行：双采里 B 段（第二段）的 LoRA 权重基本不用细调，它影响远小于 denoise。** 把力气全花在 dn 上。

两段采样结构（`21-qwen-anime-hires` / 双采实验用同一套）：A 段首采全重绘出构图 → lanczos 1.5× 放大 → VAEEncode → B 段低 dn 收细节。A/B 两段各挂一个 `LoraLoaderModelOnly`，权重可独立。

**实测二维表**（A 段固定 nsfw@1.0，seed 7101，只扫 dn × B 段权重）：

| dn | B=0.0 lap | B=0.5 lap | B=1.0 lap | b0→b1 变化 |
|---|---|---|---|---|
| 0.30 | 35.4 | 35.5 | 35.6 | **+0.6%** |
| 0.40 | 36.5 | 36.2 | 36.1 | **−1.1%** |
| 0.50 | 39.0 | 38.2 | 37.6 | **−3.6%** |

**三条硬结论**：

1. **B 段权重作用极小**：哪怕 dn=0.30，b 从 0 拉到 1.0，lap 只动 +0.6%（在噪声内）。**别指望靠调 B 段权重"补细节"——补不出来。**
2. **方向是反的**：dn≥0.40 时，B 权重越高 lap 反而越低（-1.1% / -3.6%）。和单采一致——`nsfw_qwen_21` 权重越高越糊。**B 段权重宁低勿高**，要省事先设 0 或 0.5。
3. **dn 才是主变量**：dn 0.30→0.50，lap 35.4→39.0（+10%），sobel 23.1→24.9，bstd 6.49→6.85。**dn 越高，二采重绘越狠、锐度越高**（但也越可能改结构，ssim 0.86→0.75 可证）。dn 是双采里唯一需要认真调的旋钮。

**实操默认**：A 段 dn=1.0 全重绘；B 段 **dn 0.45、LoRA 权重设 0.5 或干脆关掉（0.0）**。想更锐利就把 dn 提到 0.5（代价是结构保真度下降，ssim 从 0.86 掉到 0.75）。想要"结构不变只补锐"就 dn 压到 0.3。

## 14. 极光旧梦（AURORAL Nostalgia）权重曲线（2026-12-11 实测，Krea2 双采骨架）

Civitai model 3001800，`baseModel: Krea 2`，无触发词，rank32（`in=2560,6144,6912,16384`，与其它 Krea2 LoRA 同档）。作者建议 1.0、官方样张 1.5、量化底模可 +0.1~0.2。**实测曲线比作者建议更陡**：

用 24 号双采骨架（A段10步 + lanczos1.5× + B段dn0.45/6步），seed 8801，只改权重：

**A 组（人像 prompt，拉普拉斯方差 / 过曝占比）：**

| 权重 | 0.0 | 0.6 | 1.0 | 1.3 | 1.6 |
|---|---|---|---|---|---|
| lap | 11.3 | 13.9 | 20.5 | 26.9 | **51.6** |
| sobel | 14.1 | 12.9 | 14.7 | 15.7 | **20.2** |
| bstd | 3.75 | 3.24 | 3.77 | 4.35 | **5.60** |
| 过曝% | 0.07% | 0.04% | 0.05% | 0.23% | **1.03%** |

**B 组（场景 prompt）：**

| 权重 | 0.0 | 0.6 | 1.0 | 1.3 | 1.6 |
|---|---|---|---|---|---|
| lap | 61.5 | 63.7 | 61.9 | **96.6** | **102.7** |
| sobel | 19.5 | 20.4 | 21.8 | 22.8 | 22.5 |
| bstd | 3.17 | 3.44 | 4.08 | 4.12 | 4.56 |

seed 8802 复现：人像 w1.6 → lap 53.1（与 8801 的 51.6 一致）；场景 w1.6 → lap 94.5（与 102.7 同量级）。**曲线可复现。**

**区间→效果结论（这是用户要的"什么区间什么效果"）：**

- **0.0–0.6：锐度指标几乎不动，但风格已明显生效**（人像 lap 11.3→13.9、场景 61.5→63.7 都在噪声内；但**47 张逐张目视确认：0.6 已明显暖调 + 对比增强 + 胶片颗粒，人眼 8.5/10**）。**"没效果"只在锐度/细节维度成立，风格维度一眼可见差别**——别按字面把 0.6 当裸跑。@0.7 上架得到的就是这种"轻微氛围预设"。
- **1.0–1.3：人像最讨喜、场景开始崩结构**（人像 20.5→26.9；场景 61.9→96.6）。目视：人像 1.0 最讨喜；场景 1.3 起"电影感"开始往"橙化 CG"滑——**场景 prompt 建议封顶 1.3**。
- **1.3–1.6：指标"锐度翻倍"是假象，脸反而更蜡**（人像 lap 26.9→51.6 翻倍，但**高频绝大部分来自光斑边缘与尘埃粒子，不是皮肤纹理**；脸部 ROI 的明暗层次 std 81→52，−36%，皮肤纹理在退）。过曝是**局部高光**（overexp 0.23%→1.03%，相对 1.3 是 4.5×；整图平均亮度反而 111.6→99.7 下降），人眼读作"高光雾化 + 蜡感"，不是"整张过曝"。**1.6 的 lap 双冠是"指标最高但其实最不能交付"**——别照指标选它。
- **12 张出图的 MAD（8 张有基准对照）全在 20–65 且随权重单调增**（0.6 的 MAD≈34 → 1.6 的 MAD≈65），证明 LoRA 真的挂上了、不是没生效。

**人像 vs 场景差异**：人像组 1.6 才在指标上爆发（其实是光斑），场景组 1.3 就到 96.6——**场景对它的响应更早，但早到的是"开始崩结构"，不是"变好"**。

**指标口径警告（视觉监督证实）**：极光的 `lap_var/sobel_mean` 上升主要来自光斑边界与尘埃粒子，不是画质提升。`overexp_ratio` 在低基数上做比值会放大成噪声（B 组 0.0016%→0.29% 是 180× 但都在"几乎无过曝"区间）。**这个 LoRA 的"画质"结论必须以人眼为准，指标只能证明"挂上了、有变化"，不能证明"变好看了"。**

**和 darkbrush 定位差异**：darkbrush 是"素人快照/真实皮肤"（写实向），极光是"复古胶片 / 电影光影增强"（风格向）。两者都可以挂在 Krea2 上，但**8G 卡别同时挂两个再叠双采**——算力和显存吃紧，且风格会打架。日常二选一：要真实皮肤走 darkbrush，要电影光影走极光。

**上架建议**：24 号工作流默认 @0.7 是用户指定，但实测 0.7 效果弱。**若要明显光影效果，建议提到 1.0–1.3**；保持 0.7 则当作"轻微氛围预设"用。两者都合理，取决于要"明显"还是"克制"。

## 15. 参数速查总表（本机所有实测权重的"区间→效果"索引）

一张表查完，不用翻各节：

| 参数 | 区间 | 效果 | 出处 |
|---|---|---|---|
| **Qwen nsfw_qwen_21 权重** | 0（裸跑） | 画质最高，lap 127；人眼最真 | §3.4 |
| | 0→0.4 | **照片感→美颜感切换点**（−19% lap，仍可交付；措辞非"崩坏"） | §3.4 |
| | 0.4→1.2 | 平台缓降（103→90），解禁强度渐增 | §3.4 |
| | 0.6 | 解禁甜点：全曲线人眼最舒服、解禁够用 | §3.4 |
| | **0.8** | **塑料感断点**（指标反升 +5% 不报，人眼掉一档：下颌平/唇薄/眼窝浅） | §3.4 |
| | 1.0–1.2 | 最糊最差（1.2 lap 89.9 < 1.0 lap 98.5），只在需极露骨时用 | §3.4 |
| **qwen_detail_fix_v2** | 0→0.7 | 指标微升但人眼四张同图（噪声区排名） | §3.4 |
| | 叠 nsfw@0.8 | lap +8.4% 是**高频噪声非补细节**；脸仍塑料只衣褶碎，是锐化不是还原 | §3.4 |
| **Natural-Exposure** | 叠 nsfw@0.8 @0.45 | **灾难 −42%**（104→60），别用来救 nsfw | §3.4 |
| **双采 B 段权重** | 任意 dn | 影响 <±4%，人眼只剩磨皮差别；宁低勿高 | §13 |
| **双采 denoise(B段)** | 0.30 | 结构保真高（ssim 0.86），人眼最真 | §13 |
| | 0.45 | 默认平衡 | §13 |
| | 0.50 | 指标最锐（lap 39）但人眼是"更平更亮"非更锐，结构漂（ssim 0.75） | §13 |
| **极光旧梦权重** | **0→0.7** | **锐度没动但风格已生效**（暖调/对比/颗粒人眼一眼可见；"没效果"只对锐度成立） | §14 |
| | 1.0→1.3 | 人像 1.0 最讨喜；场景 1.3 起"开始崩结构"（非"变好"） | §14 |
| | 1.3→1.6 | **指标锐度翻倍是光斑边缘假象**，脸更蜡、脸ROI −36%；场景封顶1.3 | §14 |

| **Krea2 动漫** | 挂 darkbrush | 打碎线条、喷枪感，**判负** | §11.5 |
| | **裸底座** | 纯赛璐璐平涂，48 秒，**正解** | §11.5 |
| **MOSS 动漫** | axiom 1.0 + 短边512-768 + 14-20步 | 纯赛璐璐；50步/大尺寸退回半写实 | §11.2 |
| **角色/身份类 LoRA** | 选权重前 | **先跑 w0.5 与 w1.2 两张对照**：看 prompt 未指定身份时，高权重档有没有改变发色/脸型——"换人"是 LoRA 个体属性，不是通病（Unchained 1.2 换人黑→金棕；f23gg 1.2 不换人） | §15 下 |

**指标可信度分级（视觉监督 5 批过片的元结论）**：
- **可信（指标与人眼完全同向的标准样本）**：`chatrlabs` 权重越高越糊——lap 单调降 45%、w0.8 人眼最优，指标人眼一致。它和「Krea2 overexp 背景污染」构成正反对照：**同一指标在不同场景可信度不同，先判场景再信指标**。其余可信项：nsfw 越高越糊（大方向）、极光挂没挂上（MAD）、Natural-Exposure 灾难、跨底座真实度排序。
- **不可尽信**：一切"锐度提升"结论——高频可能来自光斑/尘埃/衣褶噪声而非真实细节；`lap/sobel` 只能证明"有变化"，不能证明"变好看"。
- **⚠️ `lap_var` 高的三重成因，且要看"美向"才知道好坏**（批次15→16 修正）：`lap_var` 是 Laplacian 方差、对边缘密度敏感。lap 高有三种来源：①**实体细节丰富**（好，毛孔/发丝/织纹这类可画的具体细节）；②**边缘混乱**（坏，如 akhaliq 悬空发团）；③**该有的细节做足了**（好，空气感/发丝层次/皮肤高光）。**注意"实体细节"≠"真实"：真实只是像照片，实体细节才是美。****关键：同一个数字，判好坏取决于你要哪种美。** darkbrush Krea2 w1.2 lap=757：**纪实向看是"头发乱"（缺点），写真向看是"头发蓬松有空气感"（优点，8.5分）**。所以 lap 不只要看图，还要先定"美向"——**指标既不知道画面该长什么样，也不知道你要哪种美**。
- **⚠️ 作者的"必须美"是广义的：画质、质地的细节少 = 丑**（核心审美锚点）。美不是"真实平淡"，是"细节足、质地扎实"。w0.5 虽真实但平淡无氛围=7分；w1.2 发丝分明/皮肤匀净/眼神有光=8.5分。**判美学必须定方向**：纪实向（真实有瑕疵）/ 写真向（精致匀净有氛围）/ 氛围向（光影情绪色彩），三者标准互相冲突；**本项目默认走写真向**（细节/质地优先）。不先定美向，评分没有意义。
- **⚠️ 指标在三档间"完全不动"时，结构差异可能极大——bmads 标本（2026-12-12）**：三档 lap 973/1005/984（波动仅 3%）、sobel 66.3/68.5/65.9（波动 4%），数字上像"没差别"；但人眼看到的是 **w1.2 剑退化成细黑杆（护手剑柄全消失）、w0.8 剑还在、w0.5 边缘最干净**——**结构性错误在指标上完全隐形**。成因：全图高频被"碎甲边缘+破布褶皱"这类大面积纹理占满，一把剑的消失只占极小像素比例，全图统计根本感知不到。**铁律：指标只用来判"糊/不糊"（高频是否流失），绝不用来判"错/不错"（结构是否还在）。结构错误必须看图，且要看局部放大图。**
- **⚠️ "细节多"≠"好看"，材质本身廉价也是丑**：bmads 三档 lap 高达 973–1005（Qwen 中位数才 199，它是 5 倍），但装甲看起来像**廉价塑料 cosplay**、破布裙糊成泥——**高频是有的，但是"廉价材质的高频"，不是"精致材质的高频"**。判美观不能只看"有没有纹理"，还要看**纹理像不像那个材质**（金属该有硬边高光与反射、皮革该有细腻粒面、丝绸该有柔顺垂坠）。像不像 = 只能人眼判。
- **⚠️ prompt 与 LoRA 风格对立 = 整组数据无效**：darkbrush 是"暗黑笔刷"风格，若配"自然光线、真实皮肤质感"的 prompt，风格维度被完全压住。铁证：三档 `dark_ratio` 20.05%→18.99%→16.24%——**权重升高暗部反而减少**，若 LoRA 真在起暗黑作用暗部该变多。此时它只贡献"头发画得更碎"一个副作用，这组数据不能用来评价该 LoRA。**风格类 LoRA（笔刷/胶片/暗调/雨窗/日落）必须配匹配的 prompt，否则量到的是 prompt 的锅不是 LoRA 的。** 汇总时要标注，别误读成"darkbrush 高权重会崩"。
- **⚠️ 高分图往往是"风险部位没进画面"**：8/8.5 分的高分图全是半身或手被遮住（手脚不在画面），而唯一露全手脚的 ausboss 三档全崩。**不是画对了，是没画。** 评高分前先确认"该露的风险部位（手/脚/脸）是否真入画"。
- **⚠️ 病根：全局统计量对局部结构崩坏无感**。Krea2 overexp 背景污染、hi_share 自我推翻、p3x 手崩三件事同源——`lap_var` 量的是全图平均高频，**降在不同部位后果天差地别**：chatrlabs lap 降 45% 人眼没崩（降的是皮肤纹理、该降），p3x lap 降 40% 却崩了（降的是手指边界、不该降）。**所以"降幅百分比"不能判崩没崩**，`lap_var` 只能判整体高频是升是降，崩没崩必须分区看（手部/脸部 ROI）。
- **指标能判"退化方向"，判不了"最优点"**：视觉监督 5 批里四组人眼最优全在 `w0.8 或更低`、无一在 w1.2，但**指标从不在 w0.8 给极值**。`lap` 的极值常落在噪声区或光斑区，不是审美最优点。**结论：指标筛掉明显崩的档，最优权重还得人眼在 w0.5–0.8 之间挑。**
- **`unique_colors` 只留"相对偏移"，绝对阈值已废弃**：**相对该 LoRA w0.5 偏移 >25%** = 色彩分布显著偏移，需人眼复核（xianxia 降=塑料、wba 升=染色杂——升也坏降也坏）。⚠️ 曾有"绝对值<1000=扁平"的阈值判据，被 p3x_tumblr 推翻：w0.8 的 773（更低）人眼反而比 w0.5 的 873 好 3 分——**绝对值受构图/题材影响太大**（全身裸体白墙天然色少），不可用。
- **单档崩 ≠ LoRA 崩，判好坏至少看两档**：p3x_tumblr w0.5 崩（3.5）、w0.8 好（6.5），相邻两档差 3 分——低权重崩往往是**单档 seed 随机性**，不是 LoRA 固有缺陷。曾提"w0.5 崩就一票否决该 LoRA"的早停判据，已证伪撤销。**别用单档下结论。**
- **手崩判据：分"糊"和"错"，指标只能判糊、判不了错**（2026-12-11 视觉监督 8 批定版，9 张样本全可归入两类）：
  | 类型 | 定义 | `sobel/lap` 表现 | 判法 |
  |---|---|---|---|
  | **糊** | 高频丢失，结构还在但看不清 | **降** | 指标可判（aurora w1300/w1600） |
  | **错** | 结构凭空生成或缺失 | **可能升**（凭空边缘抬高 sobel） | **只能人眼看**（p3x_tumblr 三圆柱、p3x_anatomy w1.2 凸起） |
  ⚠️ 曾试「手部ROI sobel ÷ 整图sobel」比值判崩，**实测不成立**：OK 组 0.933–1.934 与崩组 0.533–1.306 完全重叠，而且方向反（p3x 崩档 1.126 比 OK 档 0.958 还高）；更致命的是 ROI 必须每张手动框（9张框3轮），比直接看手还慢。**已废弃，别再用全局/比值指标判"错"类结构崩。**
- **纯换色 LoRA 结构指标全盲**：wba 三档 `lap/sobel/blocks_std` 全平（波动 <1.5%）但人眼分 7.5/8/7 明显有差异——它只改颜色不改结构。**当三个结构指标全平但人眼有差异时，转看 `unique_colors`，不能判"无影响"。**
- **⚠️ 多角度/多人 LoRA 必须单独验收，否则会被当"画质第一"推荐出去**（2026-12-11 视觉监督 11–12 批，akhaliq 两档验证）：
  - **识别**：LoRA 名含 `multi_angles` / `multi_view` / `turnaround` / `character_sheet` / `360`。
  - **表现**：画面边缘凭空出现**半个人头 / 一团头发 / 半个身体**，与主体无连接——那团头发画得极好（发丝清晰）但没身体没脸。
  - **指标特征**：`lap_var/sobel` **不降反高**（akhaliq w0.5 lap 536、sobel 75.9 全场第一；w0.8 lap 516、sobel 74.9 第二），`overexp` 可能完美——**指标把"多出的一坨不该有的东西"当成"画质高"**。
  - **宽幅决定性证据（批次13，同 LoRA/同 seed 8809/同 prompt，只改画幅）**：竖构图 832×1216 = 左边缘只有一团悬空头发、右侧视角不存在、**4 分**；宽幅 1216×832 = 左中右三视角完整（背面全身/正面半身/侧面）、**7.5 分**。**根因彻底坐实：不是模型缺陷，是竖构图装不下三个视角。** 而且宽幅人眼更好、`lap_var` 大概率更低（多余高频没了）——铁证"指标爆表量的是被裁碎的多余视角"。w1.2 还从"一团头发"升级成"一个完整侧脸人头但身体消失"（3.5 分）。
  - **判定**：这是 LoRA 设计意图（一画面塞多视角）与单人竖构图冲突，**调权重救不了**（w0.5→w0.8 指标几乎不动、人眼同病 4 分）。处理：①换宽幅（≥1:1 或 16:9）重跑；②prompt 显式限定"单人正面半身"；③都不行判"不适配竖构图"，不给分、不占样本。
  - **病根同源**：这是"全局统计不知道画面里什么该有什么不该有"的第三个变体——前两个是 Krea2 overexp 7.26% / RealStockings overexp 11.93%（指标冤枉好图），这个是指标吹捧坏图，方向相反、病根同一个。
- **指标会反向**：nsfw 0.6→0.8（lap 反升 +5% 但人眼掉档）、detail_fix +8.4%（噪声不是补细节）。
- **指标测不出／测不准的两种退化**：
  - **"换人"（发色/脸型漂移）**：Unchained 三档 lap 263/257/273（±3% 看着没变），人眼却看到 1.2 黑→金棕、脸型变窄。**lap/sobel/MAD 全测不到**；但"换人"是 LoRA 个体属性（f23gg 1.2 就不换人），**不是解禁类通病**。选权重前跑 w0.5 / w1.2 两张对照即可判定，别套硬规则。
  - **"越来越油"（塑料/油光）**：全图 `lap/sobel` 测不到，可看**脸部 ROI 的 `overexp_ratio`（阈值245）**——Unchained 全图 overexp 0.156→0.486→2.19% 单调升、与人眼"越来越油"同向；f23gg 没到过曝（油亮是中高光对比塌陷），要靠**脸部 `std_lum` 下降**侦测。
  - **不要用一个高频指标跨 LoRA 比"变油/变糊"**：曾试 `hi_share`（亮度>180 像素占比），同一个"变油"退化 Unchained 降、f23gg 升（方向反），因为它被背景亮度污染、跨构图不可比，已废弃。
- **早期过曝预警：手比指标先糊**。视觉监督实测 aurora 场景 w1.3 时 `overexp_ratio` 才 0.0017（指标看着没过曝），但手部已因高光糊到不可数；w1.6 指标才冲到 0.0103。**手部可数性是比 overexp 更早的过曝预警**——手指糊了就算指标没报，也要怀疑高光溢出。手部最优权重也≠整体 lap 峰值档（aurora 手部 w1.0 才稳，1.3/1.6 不可判定）。
- **6/7 分边界锚点（作者的"必须美"硬标准）**：**6 分** = 不畸形但不美（如握拳托腮，手指被挡、姿态不舒展）；**7 分** = 不畸形且姿态舒展好看（如 aurora w1.0 四指并拢可数）。"没畸形"是及格线不是满分线，到了 7 分还要过美观四条（§12.6）。
- **度量口径铁律**：`lap_var` 跨底座/跨分辨率不可比（Qwen368 / MOSS74 / Krea2 43，差 8.5 倍；同 seed 832 与 1248 天然差 2 倍）；`overexp_ratio` 低基数比值会放大成噪声，且**全图过曝要算脸部 ROI**（Krea2 基线 overexp 7.26% 全在窗外背景、人眼无问题）。脸部 ROI 坐标 `(0.28, 0.72, 0.05, 0.35)` 仅适用 832×1216 胸像，脸偏转>30° 或大半年身框不准就退回全图。**这类审美判断以人眼为准，指标只做相对比较。**
- **⚠️ 绝不用全图统计做"一票否决/早停"**：评分错了还能改，早停错了**图根本不生成、连打错分的机会都没有，且没人知道错过了什么**。RealStockings w0.5 全图 overexp 11.93% 看着吓人，实际全来自白墙背景（腿部皮肤区 0% 过曝），人眼反而是全场最好的一张（8 分）；unique_colors 629 不是"扁平"是"腿+黑丝+白墙三色系内容简单"。**用受题材影响的全图指标早停 = 系统性歧视白背景 + 单调构图题材（丝袜/内衣/素人写真恰恰全是这类）**。判据只用于"评分时提示复核"，不用于"跳过生成"。

### 15.0 全 LoRA 权重速查表（2026-12-11 fullscan 28 个 LoRA × 3 档实测）

**用法**：按底座查，每个 LoRA 给推荐权重 + 依据。「目视」= 视觉监督逐张看过；「指标」= 档位间相对趋势外推，未逐一目视，用时建议自己再看一张。「⚠️废图」= 指标高但人眼废，别被 lap 骗。**所有推荐按写真向（细节/质地=美）判。**

**Qwen-Image-2.1：**

| LoRA | 推荐权重 | 依据 |
|---|---|---|
| `nsfw_qwen_21` | **0.6** | §3.4 画质断崖 0→0.4、0.4 后平台，0.6 甜点 |
| `Unchained`（解禁） | **0.8** | 目视：0.5–0.8 可交付，**1.2 换人**（黑→金棕） |
| `akhaliq_multi_angles` | **⚠️废图** | 多角度 LoRA 不适配竖构图（lap536双料第一=废），宽幅 1216×832 才 7.5 分 |
| `ausboss_outfit_swap` | **半身0.5 / 全身弃** | ⚠️全身脚趾崩（lap637双料第一=废），半身可用 |
| `bmads_battle_gear`（战损装备） | **⚠️不建议用 / 上限0.5** | 目视三档**全不合格**：装甲像廉价塑料cosplay、破布裙糊成一团泥、脸平无毛孔。**lap 973/1005/984 波动仅3%却结构差异巨大——指标完全失效的标本**（全图高频来自碎甲边缘+破布褶皱，不是可画的质感细节）。w1.2 装甲细节最好但**剑退化成细黑杆**（护手剑柄消失）；w0.8 折中、剑还在但脸仍平；w0.5 边缘最干净。**要战损质感宁可正向词堆「划痕/凹痕/锈迹/皮革磨损」也不挂它**。C站/HF 源：`Bmads/Qwen-Image-2.1-broken-battle-pose-LoRA`（`gear_experiment_000002000.safetensors`，159436376B，rank32/dim(32,4096)(32,12288)，step2000） |
| `chatrlabs` | **0.8** | 目视最优；越重越闷（lap158→86 单调降） |
| `f23gg_NSFW` | **0.8** | lap峰值、不换人（0.8 最稳） |
| `p3x_anatomy` | **0.5** | lap单调降、**1.2 手崩**（尖凸起）；0.5 最稳 |
| `p3x_tumblr` | **0.8** | 目视：w0.5崩3.5→w0.8好6.5，**单档崩≠LoRA崩** |
| `wba_anything2real` | **0.8** | 目视最优8分；纯换色、结构指标全平 |
| `xianxia_gufeng`（仙侠古风） | **0.8** | 目视最优8分；1.2 塑料化（unique_colors 1464→1165） |
| `RealStockings`（丝袜） | **0.5–0.8** | 目视三档全好（w0.5=8分），丝袜网纹细密 |

**Krea2 turbo：**

| LoRA | 推荐权重 | 依据 |
|---|---|---|
| `darkbrush`（暗黑笔刷） | **1.0–1.2**（按需） | 修prompt后暗黑笔刷激活，lap 402→1015→2079 是笔刷边缘（写真向=美）；w1.2 笔刷最重 |
| `Detailer`（细节器） | **1.2** | lap117 最高、细节最强 |
| `PersonalMix`（换脸肤） | **0.8–1.2** | lap295@1.2，换人换肤 |
| `k2_nice_body`（身材） | **0.8** | 指标平，靠描述词（fuller breasts/slim waist）生效 |
| `krea2_nsfw_v02`（解禁） | **0.8–1.2** | lap37@1.2 微升 |
| `neo_cheongsam`（旗袍） | **0.8** | dark_ratio 5%→23%→28%，越重越出形制 |
| `neo_tangzhuang`（唐装） | **0.8** | lap285@0.8，古装细节 |
| `nicegirls` | **0.5** | lap78 最高，越重降 |
| `pantyhose`（丝袜） | **0.8** | lap116 最高 |
| `rainywindow`（雨窗） | **1.2** | 氛围类，lap316→414 升 |
| `rh_stocking_footjob`（足丝袜） | **0.5** | lap48 最高 |
| `sunsetblur`（日落柔光） | **0.8** | 氛围向，指标低是柔光正常 |
| `textfusion`（文字解锁） | **0.8–1.2** | lap221→267，文字渲染 |

**MOSS-Image：**

| LoRA | 推荐权重 | 依据 |
|---|---|---|
| `axiom_anime`（动漫） | **1.0** + 短边512-768/14-20步 | §11.2；lap 715→742，配赛璐璐词 |
| `color_depth`（调色） | **0.8** | lap519@0.8，色彩层次 |
| `lenovo`（人像） | **0.5** | lap171 最高 |
| `nicegirls_v2` | **0.5** | lap202 最高 |
| `TheLook`（眼神） | **1.0–1.2** | lap234→405，眼神张力 |

> **通用铁律**：① 同一底座内比档位趋势，别跨底座比 lap（差 8.5 倍）；② 指标给"退化方向"，最优点优先取目视结果，纯指标推荐的用前自己看一张；③ 角色/身份类选权重前跑 w0.5/w1.2 两张对照防换人；④ 全身图优先查脚、多角度 LoRA 别套竖构图。

### 15.1 权重扫描脚本的两个必踩坑（2026-12-11 视觉监督揪出）
自己写 LoRA 权重扫描脚本时，两条会让整批数据作废的坑：

1. **基线必须同 seed 同 prompt**：基线用 seed8800+穿衣prompt、测试用 seed8801+裸prompt → mad 与权重无因果、非单调（1.2 的 mad 反而小于 0.8），照读得反向结论。**要么每个 LoRA 跑自己的 w0.0 私有基线，要么把 mad 三列置空只留同 seed 档位间比较。**
2. **别造跨 LoRA 不可比的高频指标**：曾想用 `hi_share`（亮度>180 像素占比）测"变油"，实测 Unchained 降、f23gg 升（同一退化方向相反），因为它被背景亮度污染、跨构图不可比——**废弃**。正确做法：给已有 `overexp_ratio`（阈值245）补脸部 ROI 版 `overexp_face`；没到过曝的油亮靠脸部 `std_lum` 下降侦测。脸部 ROI `(0.28,0.72,0.05,0.35)` 只对 832×1216 胸像有效。
3. **弱效判定按底座分别设阈值**：Qwen 基准 lap ~368、MOSS ~74、Krea2 ~43（差 8.5 倍），统一 MAD<3 会把 Qwen 的弱效误判成有效。分底座阈值 + 档位间相对趋势（w0.5/w0.8/w1.2 同 seed 同 prompt 才有可比性）。

