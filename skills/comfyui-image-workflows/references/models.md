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

所以负面词真正生效需要三件事同时成立：接 `['4', 1]`、填 `negative_prompt`、`cfg` 提到 **3.0**。现成文件 `$WORKSPACE\\ComfyUI\我的工作流-Qwen21越狱版-negcfg3.json`（cfg=3.0 + 预填负面词 + 前缀 `qwen21_neg`）。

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

### 3.1d 换装换景的三段式写法（实测有效，结构方法不是照抄模板）

> 三段只定结构；整段词句按 `prompt-forge` §0 现写，不得照抄样例或套用固定模板。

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

