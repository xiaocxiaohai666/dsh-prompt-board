---
name: stable-diffusion
description: 本机 Stable Diffusion WebUI（7860，majicMIX realistic v7 / SD 1.5，唯一 checkpoint）的快速草稿、openpose 骨架控制、局部重绘，以及 sampler / CFG / denoising / LoRA / ControlNet 参数操作。触发：几秒出个草图、先出几张看构图、openpose 摆姿势、调关节角度、改这张图的局部、重绘、放大、inpaint、换风格、LoRA 权重、SD 参数。画写实人像、要照片级皮肤与正确手部、要锁某张图的姿势或人物 → 走 comfyui-image-workflows（Qwen-Image-2.1，本机写实主力）。不触发：纯文字排版、代码生成、与绘图无关的图片识别。
metadata:
  version: "1"
  plugin: dsh-tool-stable-diffusion
---

> **通用化说明**：本文件原为作者本机环境（Windows 单机 + 本机 ComfyUI / SD WebUI）的实录，后来只做了脱敏与占位符化，判据与方法未改动。
> 文中的绝对路径已换成占位符，按自己的环境替换即可：
> `$COMFY_ROOT` = ComfyUI 安装目录（含 `models/`、`input/`、`output/`、`custom_nodes/`）；`$COMFY_PORTABLE` = Windows 便携包根（含 `python_embeded/`）；
> `$SD_ROOT` = Stable Diffusion WebUI 根；`$OUT_DIR` = 出图落盘目录；`$ASSET_ROOT` = 自建真片/构图素材库；`$POSE_GALLERY` = 姿势线稿库；
> `$TOOLS_DIR` = 本机辅助脚本目录；`$WORKSPACE` = 工作区；`$PYTHON` / `$ADB` / `$NODE` = 解释器、adb 与 node 可执行文件；`$PROXY_PORT` = 本机代理端口。
> `127.0.0.1:8188`（ComfyUI）、`127.0.0.1:7860`（SD WebUI）是默认本机端口，未做替换。

# 本机 Stable Diffusion 出图

出图属于**按需能力**：本文件不进常驻上下文，被触发时读完再动手。

**定位（2026-11-14 六模型实测后调整）**：SD 1.5 已不是写实主力。写实人像、皮肤质感、正确手部全部输给 Qwen-Image-2.1（116 秒）；锁姿势也不再独占（Qwen 参考图同级且画质更高）。SD 只保留三件事：

| 只在这里做的事 | 理由 |
|---|---|
| **7 秒草稿** | 同一想法试五个构图，SD 35 秒跑完，Krea2 要 4 分钟、Qwen 要 10 分钟 |
| **openpose 关节级控制** | Qwen 是从整张图复刻姿势，改不了单个关节角度、指定不了指型 |
| **局部重绘 / inpaint** | 本机装了 inpaint-anything + ADetailer，SD 侧独有的工作流 |

其余需求转 `comfyui-image-workflows`。

## 环境事实

- WebUI API：`http://127.0.0.1:7860`（AUTOMATIC1111 / Forge，需带 `--api` 启动）
- 主力模型：**majicMIX realistic 麦橘写实 v7**（SD 1.5，hash `7c819b6d13`），也是唯一 checkpoint
- 图片统一保存到：**ComfyUI 的 `$OUT_DIR\`（唯一出图点，不往 `$OUT_DIR` 搬，`$OUT_DIR` 已删为快照）**（不要输出到别处）
- 出图失败时**先调 `sd_status`** 确认后端是否在线，不要直接告诉用户"无法生成"
- 切链路用 `$TOOLS_DIR\genimg.cmd`：`genimg sd` 起 7860 并先杀 8188，`genimg comfy` 反向，`genimg status` 查端口与显存。两条链抢显存必炸，别手写 kill。
- 全量资产清单（几个 checkpoint / LoRA / ControlNet、哪些删不得）见 `$TOOLS_DIR\本机模型清单.md`。

## 可用工具（插件 `dsh-tool-stable-diffusion`）

| 工具 | 用途 |
|---|---|
| `sd_txt2img` | 文生图 |
| `sd_img2img` | 图生图 / 重绘 |
| `sd_models` | 列模型 / 切模型 |
| `sd_status` | 查后端是否在线 |

用自然对话触发即可，不必显式报出工具名。用户说"画一张…"就应该调用生图工具。

## 出图参数（majicMIX 官方推荐）

| 项 | 值 |
|---|---|
| 分辨率 | `512×768` 人像 / `768×512` 横版 / `768×384` 超宽 |
| 采样器 | **Euler a**（或 Euler、Restart） |
| Steps | 24（区间 20–32） |
| CFG | 7（区间 7–12） |
| Clip Skip | 2 |
| VAE | `vae-ft-mse-840000-ema-pruned.safetensors` |

通用教程常推 `DPM++ 2M Karras`，但 majicMIX 作者明确推荐 Euler 系，**本机以此为准**。

## 提示词写法

**密度与原创禁套模板的硬规以 `prompt-forge` §0/§3 为准：不管哪个底座，都按复刻别人图的密度写；原创也从白描现写，不得套模板。** 下面的五段只定顺序。

五段式，按重要性从前往后（靠前 token 权重更高）：

```
质量词 → 主体 → 主体细节 → 环境/动作 → 光线 → 镜头/风格 → 画质
```

- **用英文**，逗号分隔短标签，不要写完整句子（SD 1.5 对标签响应更好）
- 权重写法 `(term:1.3)` 提权、`(term:0.7)` 降权，**安全区 0.7–1.5**，超过 1.8 必崩
- 推荐开头：`Best quality, masterpiece, ultra high res, (photorealistic:1.4)`
- 单段 77 token 硬限制，超长会被静默丢弃
- 避免 `beautiful / amazing / gorgeous` 这类无信息量形容词，写具体视觉描述
- 用户用中文描述需求时，**先翻译成英文提示词**再调用工具

## 默认负面提示词

```
(worst quality:2), (low quality:2), (normal quality:2), lowres, watermark, text,
signature, bad anatomy, bad hands, missing fingers, extra fingers, extra digit,
mutated hands, poorly drawn face, deformed, ugly, blurry, jpeg artifacts, long neck,
cloned face, plastic skin, oversaturated, cartoon, 3d render, CGI, illustration,
anime, doll-like, airbrushed
```

## LoRA

权重在 `$SD_ROOT\models\Lora\`，同一目录里另有同名 `.jpg` 只是预览图，真正加载的是 `.safetensors`。现有 14 个 `.safetensors`（2026-11-14 现场列，会增删）：

| 用途 | 调用名（文件名去掉 `.safetensors`） |
|---|---|
| 身材 | `【麻瓜lora】身材调节器S-shape body(1.5-2.5)_v1.0(1)` |
| 腿部 | `真实感修长双腿_v 10(1)` ⚠️ 见下方「文件名陷阱」 |
| 手部修正 | `Realhands真实手部_v1.0(1)`（实测 @0.8 出现分指结构，是最好的）、`Xian-T-Betterhand-v1.1`（@0.9 改善不明显） |
| 丝袜 | `pantyhose_xl_v1(1)` — **SDXL 专用**，SD 1.5 挂不上；且 @0.7 在「白背心灰短裤」类提示词下被完全压制，提示词需出现丝袜相关词 |
| 脸型调整 | `【麻瓜lora】人脸调节神器合集_【麻瓜lora】脸型大小调节神器(1)` |
| 笑容调整 | `【麻瓜lora】人脸调节神器合集_【麻瓜lora】笑容大小调节神器(1)` |
| 风格 / 场景 | `国风山水_v1.0`、`赛博朋克_v1.0`、`赛博朋克场景_v1.0`、`自然美妆场景_v1.0`、`釉彩·麻袋调色盘_v1.0` |
| 未确认用途 | `39_v1.0`、`View01` |

**文件名陷阱**：`真实感修长双腿_v` 与 `10(1)` 之间是 **U+2006（SIX-PER-EM SPACE）**，不是普通空格。用普通空格手写调用名会静默匹配失败。可靠做法是让脚本从 `os.listdir()` 取真实文件名拼进提示词，不要手打。

`sd_txt2img` / `sd_img2img` **没有 lora 参数**，payload 只把 prompt 透传给 A1111。调用只能写进提示词：

```
<lora:39_v1.0:0.8>
<lora:"【麻瓜lora】身材调节器S-shape body(1.5-2.5)_v1.0(1)":0.7>
```

- 调用名是**文件名去掉扩展名**，不带路径、不带 `.jpg`。
- 名字里有中文、空格、括号、全角字符时**必须用双引号包住**，否则解析失败且静默不生效。
- 权重 0.6–0.9 稳妥，1.0 是满强度，>1.2 出彩块，>1.5 必崩。风格类用 0.5–0.7，人物/身体类 0.7–0.9。
- 一次最多叠 2–3 个，再多互相打架；身体调节和脸型调节同时开要各降 0.1。
- 出图没变化先查名字拼写，不要怀疑模型。
- **本机曾有三只 LoRA 被错放在 `models\Stable-diffusion\`**（当权重模型目录用），A1111 不会报错、但用 `<lora:名字>` 也永远调不到：`Realhands真实手部_v1.0(1)`（SD 1.5 LoRA，底模 majicmixRealistic v6，rank 64）、`pantyhose_xl_v1(1)`（**SDXL** LoRA，`lora_unet_*`、底模 juggernautXL v6、rank 128，不是 checkpoint）、`真实感修长双腿_v 10(1)`。2026-11-14 已各复制一份进 `models\Lora\`，随后删除重复的原件（`Lora\` 里的副本完好，逐个核过）。SDXL 的 LoRA 名字进 1.5 提示词里也不会生效，判据看张量名有没有 `conditioner.embedders`；且本机 SDXL 已裁，`pantyhose_xl` 暂时无用武之地。
- **手部 LoRA 实测效果有限**（2026-11-14）：`Realhands` @0.8 能让搭在腿上的手出现分指结构；`Xian-T-Betterhand` @0.9 改善不明显，垂在身侧的手仍断。别指望 LoRA 单独解决手，改构图（让手有事可做）比权重更有效。

逐层权重与按步开关（本机装了 `sd-webui-lora-block-weight`，需在其设置里启用）：

```
<lora:name:1:lbw=ALL:stop=10>       # 第 10 步后关闭，保构图、少染色
<lora:name:1:lbw=ALL:start=8>       # 第 8 步才生效
<lora:name:1:lbw=ALL:step=5-10>     # 只在 5–10 步之间生效
```

`ALL` 是全部层统一设，`IN02` 之类是预设名。角色/构图类 LoRA 用前 10 步足够，之后关掉能减轻对画风的污染。

## 硬性规则

1. **不要直接生成超过 512 系的大图**。SD 1.5 潜在空间是 512，直接出大图会产生双头、长颈、多肢体。要更大就走 Hires.fix（2× 放大，denoising 0.1–0.15）。
2. **防画风漂移**：写实模型在高 CFG 下会往 CG / 塑料感跑，负面词里 `cartoon, 3d render, plastic skin` 不可删。
3. **不要用 Face Restoration**。majicMIX 官方警告它会把脸修坏；要修脸用 After Detailer 或 img2img 低重绘局部重画。
4. **每次出图后必须回报**：种子 `seed`、文件保存路径、所用模型。种子是复现的关键。
5. **图片必须内联贴进回复正文**。`sd_txt2img` / `sd_img2img` 返回结果里已带 Markdown 图片引用（`![...](/sd-image/raw/...)`），**必须原样贴进正文，不能吞掉**；只报一句「已保存到 $OUT_DIR」让他自己去文件夹翻，等于没给图。自己拼路径时用 `![简短描述](<$OUT_DIR/文件名.png>)`（中文/空格路径用尖括号包住）。一次多张全部内联并加简短说明区分；参数 / seed / 模型等文字信息放在图片之后，别把图埋在文字堆里。回顾旧图、展示历史产出同样适用。
6. 改图前先确认用户要改**哪一张**（给路径），不要凭"上一张"猜。

## 图生图重绘幅度（denoising strength）

| 目标 | 值 |
|---|---|
| 修手 / 修脸瑕疵 | 0.15–0.30 |
| 改姿势、改表情 | 0.35–0.55 |
| 换衣服 / 换材质 | 0.50–0.65 |
| 换背景 / 换场景 | 0.60–0.75 |
| 风格迁移 | 0.75–0.90 |

## 常用场景提示词结构示例（不是可照抄模板）

> 下面只是结构示例（字段顺序与写法示范）；整段正向词按 `prompt-forge` §0 从白描现写，原创不得照抄或改几个词复用，复刻参照图也按同密度写满。

- **写实人像**：`Best quality, masterpiece, ultra high res, (photorealistic:1.4), 1girl, <外貌>, <服装>, <环境>, <光线>, shallow depth of field, 85mm lens f/1.8, natural skin texture, film grain`
- **赛博朋克街景**：`masterpiece, cinematic shot of a rain-soaked cyberpunk alley at midnight, neon signs reflecting on wet asphalt, (atmospheric fog:1.2), volumetric lighting, anamorphic lens flare, film grain`
- **产品静物**：`masterpiece, product photography, <产品>, <台面>, soft studio lighting, sharp focus, clean and minimal, commercial photography, 8k`
- **自然风景**：`masterpiece, epic landscape, <场景>, golden hour, <天空>, ultra-wide angle, high dynamic range, breathtaking detail`

**构图 / 机位 / 光位不在这里**：想要真实影像质感（不要写真感）、POV 视角、素人光、画幅怎么选，走 skill `adult-framing`。那个 skill 管「拍什么、怎么摆」，这个 skill 只管「用哪个模型、什么参数」。两个一起用：先按 adult-framing 写提示词骨架，再按本文件调 sampler / CFG / 尺寸。

## 模型注意事项

**本机只有一个 checkpoint**：`写实：majicMIX realistic 麦橘写实_v7`（SD 1.5，2.0G）。2026-11-14 裁掉了 `deepblueXL_v020`（SDXL）、`动漫ReVAnimated_v1.1`、`AWPainting_v1.2`、`anything-v5-PrtRE`、`二次元：dark sushi mix`、`duchaitenniji_cuteV235`，共 19.85GB，暂存后已**彻底删除**（`<临时回收目录>\` 于同日清空，D 盘回收 31GB）。所以**不再有 SDXL 链路**，SDXL 相关参数（1024 分辨率、CFG 5–7、CLIP skip 1）暂时用不上；若哪天加回 SDXL 模型，`--medvram-sdxl` 已在 `webui-user.bat` 里，模型与 `sdxl_vae` 需重新下载。

**名字带 XL 不等于 SDXL 大模型**：`pantyhose_xl_v1(1)` 是 SDXL 的 LoRA（2166 张量、`lora_unet_*` 前缀、rank 128、底模 juggernautXL v6），已归位到 `models\Lora\`；`Realhands真实手部_v1.0(1)`（SD 1.5 LoRA，rank 64，底模 majicmixRealistic v6）与 `真实感修长双腿_v 10(1)` 同样在 `Lora\`。这三个曾错放在 checkpoint 目录，会以模型身份出现在切换列表、选中即报错。

SD 现在的定位已经不是主力：写实走 Qwen，锁姿势走 Qwen 参考图（见 `comfyui-image-workflows` §3.1b）。SD 只剩三样——**7 秒草稿**、**openpose 的关节级骨架控制**、以及局部重绘。

硬件约束：RTX 4060 Laptop 8G 显存 + 16G 内存。SD 1.5 全量加载后接口就绪约 40 秒、单张 512×768 只用 6 秒，压力不在 SD 侧——**内存与显存瓶颈都在 ComfyUI**（模型权重合计约 44GB，一次只能加载一个，Qwen 必须用 GGUF Q4）。两条链不要同时开。

## 排错

| 现象 | 先查什么 |
|---|---|
| 调用直接报错 / 超时 | `sd_status`；再看 7860 是否在听、是否带 `--api` |
| 出图全黑 / 纯噪 | VAE 未加载或模型与 VAE 不匹配 |
| 人物畸形、多头多肢 | 分辨率超出 512 系、或 denoising 过高 |
| 提示词没生效 | 超过 77 token 被截断；权重 >1.8 崩坏 |
| 画风变 CG / 塑料 | CFG 过高；负面词缺失 |
| `RuntimeError: Expected all tensors to be on the same device, but found at least two devices, cpu and cuda:0!` | **两个成因，别搞混**。①**显存被别的东西占了，部分模块被 offload 到 CPU**——最常见是同时开着 ComfyUI（8188），kill 掉 8188 重启 WebUI。②**调过 `POST /sdapi/v1/unload-checkpoint`**（2026-11-14 实测撞上）：这个端点会把权重卸到 CPU，之后不会自己回到 GPU，**连普通 txt2img 都会报同一个错**，表现是「服务活着、接口 200、一出图就 device mismatch」。判据：不加载任何别的东西、只发一次 4 步 512×512 的纯文本请求，还报这个错 = 是 ②。修复只有一条：kill 7860 的 PID → 重跑 `webui-user.bat` → 轮询到 200 再发请求（实测冷启动约 140 秒）。**以后想腾显存别调 unload-checkpoint，去 kill 8188** |
| 出图到一半崩、进程退出 | 同上，显存不足；查 `nvidia-smi` 剩余，别只看启动时成功 |

**SD 与 ComfyUI 抢显存的正确姿势**：同一时刻只跑一条链。要切换时先 `netstat -ano | grep ':8188'` 找 PID → `taskkill //PID <pid> //F`，再起另一条。`--lowvram` 只能救 ComfyUI 自己，救不了两个进程共存。

## SDXL 与 ControlNet（2026-11-14 本机实测）

- **本机已无 SDXL 模型**：`deepblueXL_v020`（6.6G）与配套的 `sdxl_vae` 已于 2026-11-14 裁掉，checkpoint 只剩 SD1.5 的 majicMIX。以下 XL 实测数据保留，供日后装回 XL 时直接套用。
- **跑 SDXL 必须给 WebUI 加 `--medvram-sdxl`**（`webui-user.bat` 已加好）：
  不加时 1024×1024 / 28 步实测**单步 35s、ETA 约 800s**，显存 7.7G/8G 只剩 195MB，属于换页硬磨；
  加上之后同参数 **63.8s**，832×1216 **117s**。切模型用 `POST /sdapi/v1/options`，同时换对应 `sd_vae`、CLIP skip 1、CFG 6。**恢复 XL 需重新下载模型与 `sdxl_vae`**。
- **ControlNet 模块名有坑**：本机**只剩 6 个模型，全是 `sd15`**：`openpose` / `depth` / `canny` / `lineart` / `tile` / `inpaint`（2026-11-14 裁掉 8.82GB 低频模型）。写 `openpose` 时该 unit **静默不生效**（输出与不加 ControlNet 逐字节一致，耗时也只差 0.1s）；必须用 `openpose_full`，模型名带 hash（`control_v11p_sd15_openpose_fp16 [73c2b67d]`），weight 1.0–1.1。判据同样是输出字节：两张图字节完全相同 = ControlNet 根本没跑。
- **`control_v11p_sd15_inpaint` 不能删**：inpaint-anything 扩展的自由选区重绘依赖它，删了功能失效。
- **openpose 预处理权重的位置有坑**：`body_pose_model.pth` / `hand_pose_model.pth` / `facenet.pth` 必须放在 `extensions\sd-webui-controlnet\annotator\downloads\openpose\`，**不是** `annotator\openpose\`。放错位置 SD 不报错，只会静默重新去 GitHub 下载，表现为「选了预处理器一直转圈」。`annotator_path.py` 里 `models_path` 默认 `annotator/downloads`，`openpose\__init__.py` 再拼一层。核在位：`ls ...\annotator\downloads\openpose\` 应见三个 `.pth`。
- **写实度排序（同 prompt / 同 seed 12345，现役模型）**：Qwen-Image-2.1 ≳ MOSS-Image ≳ Krea2 > majicMIX v7。已裁的 deepblueXL 与四个二次元 checkpoint 不在排序内——前者被 Qwen 全面覆盖，后者不画。
- **换 checkpoint 必核 `sd_vae`**：`config.json` 的 `sd_vae` 曾残留 `sdxl_vae.safetensors` 而底模是 SD1.5，手动出图会灰化。现指向 `vae-ft-mse-840000-ema-pruned.safetensors`，且 VAE 目录只剩这一只。

### 8G 上的三条死线（2026-11-14 三组场景 × 六模型实测）

- **SDXL 宽度上限 1024，1216 会卡死**：1216×832 / 28 步在第 27 步卡住，显存 7884/8188 MiB 只剩 73MB，10 分钟零进展。1024×768 才稳（38.7–74.6s）。中断后 A1111 内部状态必坏——`interrupt` 返回 200，但随后 `txt2img` 120 秒无响应（curl code 000），**只能 kill 进程重启**。所以宁可一开始就用 1024。
- **SDXL 画手比 SD1.5 更差**：手部特写同 prompt 下，SDXL 出 5–6 指、指根糊成一片、指甲被染蓝；SD1.5 出 6–7 指、指头细长如枝但结构尚可辨。deepblueXL 是「亚洲美女写真」向模型，1024 的细节预算全给了脸。要 SDXL 出手必须配 SDXL 版手部 LoRA，本机只有 SD 1.5 版 `Realhands`，挂不上。
- **SD1.5 喂中文 = 无效输入**：同一段中文描述（25 岁东亚女性 / 齐肩短发 / 银色耳环 / 米色开衫 / 蓝书 / 书架），SD1.5 出的是长发、无耳环、白背心牛仔短裤、户外庭院，与描述零相关。CLIP 没中文对齐，输入被当随机 token。必须翻成英文标签式。SDXL 语义跟随明显好于 SD1.5（6 项约束命中 4 项），但仍无毛孔、是精修滤镜。
- **Hires.fix 与 ADetailer 只提锐度，不提真实感**：Hires 2× / denoise 0.38 让毛线纹理、发丝、睫毛变清晰，**皮肤依旧无毛孔**；ADetailer（face+hand yolov8n）脸部略加实、下颌线有重绘痕迹、手无实质改善。真实感只能换模型。
- **SD1.5 画双人不会必然合一**：横版 768×512 + 明确写「两个女性并排」时，人数、4 臂 4 腿都对，崩的是脚趾。旧说法「SD1.5 一定把人合成一个」只适用于单人竖版加多人描述。

## 扩展：局部重绘与修脸

这两条是 SD 侧独有能力，ComfyUI 没有对应链路。

### inpaint-anything（自由选区重绘）

- SAM 权重只剩 **`sam_vit_h_4b8939.pth`**（2.4G）。`sam_vit_l_0b3195.pth`（1.19G）精度低一档、已被 vit_h 覆盖，2026-11-14 删除。
- 删 vit_l 必须**三处同改**，缺一处启动就报 `IndexError: list index out of range`（ini 里存的旧索引 1 超出过滤后列表长度 1）：

| 文件 | 改动 | 备份 |
|---|---|---|
| `ia_ui_items.py` | `get_sam_model_ids()` 过滤掉本地不存在的模型文件 | `.bak-20261114` |
| `scripts/inpaint_anything.py` | 下拉默认值加索引边界保护 | `.bak-20261114` |
| `ia_config.ini` | 两处 `sam_model_id` 指向 `sam_vit_h_4b8939.pth` | `.bak-20261114` |

- 判断扩展是否活着：看页面 HTML 里的 `inpaint_anything*` elem_id（`inpaint_anything`、`_sam_oncpu`、`_offline_inpainting`、`_padding_fill`、`_save_folder`）。**它不出现在 `/sdapi/v1/script-info` 里是正常的**——走 ui_tabs 注册而非 alwayson_script，别拿 script-info 查空当故障。
- 重绘依赖 `control_v11p_sd15_inpaint`，那个 ControlNet 删了功能直接哑。

### ADetailer（自动检测重绘）

- 四个模型固定在 `models\adetailer\`：`face_yolov8n.pt`、`face_yolov8s.pt`、`hand_yolov8n.pt`、`person_yolov8n-seg.pt`。原本只在 `.cache\sdwebuilauncher\hfmirror\refs\` 里，缓存一清就失效。
- **效果别高估**：face + hand 双开实测是脸部略加实、下颌线有重绘痕迹、手无实质改善。真实感不是后处理补得出来的，只能换模型。

## 相关 skill

- **素材（三套并行，非唯一源）**：真片构图库 `$ASSET_ROOT`（正向 876 / 反向 237，定机位光型与崩点）、姿势线稿库 `$POSE_GALLERY`（img2img / ControlNet 底图）、人物属性词库（发型 / 发色 / 体型 JSON）的检索与接入 → `person-asset-library`
- **构图判据**：机位、光位、画幅、解剖安全、露骨配方 → `adult-framing`
- **另一条后端**：ComfyUI（8188）上的 Qwen-Image-2.1 越狱版 / MOSS-Image / Krea2，走工作流 JSON + `/prompt`，模型与调用方式完全不同 → `comfyui-image-workflows`

参数与调用只覆盖 SD WebUI（7860）这条链。不点名模型时说"画一张"，走这里。

## 完整指南

细节查证见 `$TOOLS_DIR/dsh-tool-stable-diffusion\docs\stable-diffusion-guide.md`（含完整排错速查表、Hires.fix 配置、8 个场景预设）。
