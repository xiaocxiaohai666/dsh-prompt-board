# 画布（Canvas）· v0.6.5 使用说明

> 面向使用者的完整说明。适用版本：`dsh-prompt-board` **0.6.5**（2026-12-23；画布主体功能同 0.6.0，0.6.1 修复负向词误设单选，0.6.2 负向框增加一键添加全部负向词，0.6.3 无 NSFW 模型时禁用敏感词选项，0.6.4 全功能画布新增黑白底色三档，0.6.5 窄容器右栏收成浮层抽屉并给工具栏让位）。
>
> 画布是 v0.5.0 在旧画板之外**新增**的功能：左侧栏一个「画布」入口、主区一个页面、一套独立的出图队列。**旧画板的 3 个入口（会话标题栏按钮 / 新对话空态胶囊 / 浮层）与旧的 22 条路由全部保留**；旧画板唯一的行为增强是工作流告警改为分级渲染（`classifyWfWarning`，与画布快捷面板共用同一套判定）。本文只讲新增部分；旧画板怎么用见 [`README.md`](../README.md) 与 [`DETAIL.md`](DETAIL.md)。
>
> 本文所有行为按 0.6.0 源码与随包 `data/canvas-catalog.json` 核对；代码是权威，若与本文不一致以代码为准。

---

## 1. 这是什么、入口在哪

### 1.1 入口

| 项 | 说明 |
|---|---|
| 位置 | **左侧栏**出现一行「画布」（`sidebar.panellist`，`order: 2`，与插件 / 插件市场同一列；中文「画布」/ 英文「Canvas」） |
| 打开后 | 切到主区页面（`main` 席位，key `prompt-board-canvas`），**不是浮层**，不覆盖旧画板也不切换会话 |
| 旧入口 | 会话标题栏右上角图标、新对话空态胶囊、`shell.overlay` 浮层——**完全保留不变** |

> **升级后看不到「画布」？** 本版给 Host 新增了 11 条路由，只刷新页面不够。请按 §8 重载插件或重启 DSH，再刷新页面。

### 1.2 页面结构

```
┌ 顶栏：画布  [快捷画布 | 全功能画布]   ● ComfyUI 状态  [在 ComfyUI 打开]  [▶ 运行] [■ 停止] ┐
├──────────────────────────────────────────────────┬───────────────────────────────────┤
│ 主区：快捷画布 = 五类节点卡片                     │ 右侧栏（328px，窄屏折到下方）：    │
│       全功能画布 = 自由节点编辑画布                │ 快捷：底模 / LoRA / 词库 / 资产     │
│                                                   │ 全功能：节点库 / 已存工作流 / 底模 / LoRA / 词库 / 资产 │
├──────────────────────────────────────────────────┴───────────────────────────────────┤
│ 底部队列条：运行中 / 等待中 / 最近 6 条 / 计数 / 外部任务占用标记 / 最后错误          │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

顶栏按钮：

| 按钮 | 行为 |
|---|---|
| **快捷画布 / 全功能画布** | 两种模式切换（见 §2、§3）；切到全功能时按需拉取 ComfyUI `/object_info` 节点库 |
| **状态灯** | 来自 `/canvas/boot` 的 `comfyOk`：「ComfyUI 已连接」/「ComfyUI 未连接」/「正在检查 ComfyUI…」；悬停显示当前 `comfyUrl` |
| **在 ComfyUI 打开** | 新标签打开当前 `comfyUrl`（即 ComfyUI 原生界面，`window.open(..., "_blank", "noopener")`） |
| **▶ 运行** | 把当前模式的内容交给画布队列（快捷模式发 `state`，全功能模式发节点图）；提交中显示「提交中…」 |
| **■ 停止** | 取消队列中**正在运行**的那个任务；队列空闲时禁用 |

页面状态保存在浏览器 `localStorage` 的 **`pb.canvas.v1.<标签 id>`**（模式、快捷画布状态、全功能节点图、全功能视图偏移；拖动等改动防抖 400ms 写入）。标签 id 存在 `sessionStorage` 的 `pb.canvas.tab.v1` 里：每个标签页各自一份，刷新保留，关掉标签页后该标签的状态不再使用（旧全局 key `pb.canvas.v1` 只在第一次打开新标签时做一次性迁移，迁完即删）。同一浏览器不同标签页的画布状态互不覆盖。

---

## 2. 快捷画布

五类固定节点卡片，按 ①→⑤ 排布：

| 卡片 | 内容 |
|---|---|
| **① 提示词** | 正向 textarea、负向 textarea；两个「清空」按钮；负向框头部有「全部负向词·无 NSFW」与「全部负向词·含 NSFW」两枚一键添加按钮（v0.6.2）；「词库追加到：正向/负向」指示（点输入框或词库页顶部按钮切换焦点）；当前模板不支持负向时，负向框下方显示「当前模板未接入负向词」 |
| **② 底模** | 底模家族下拉、模板下拉（同一家族内的模板）、模型文件下拉；下方只读显示该家族的加载器 / CLIP / VAE；家族标记不可用或文件缺失时提示 |
| **③ LoRA** | 已选 LoRA 列表（显示名 + 权重输入 0–2 + × 移除）；「+ 添加 LoRA」跳到右侧「LoRA」页；未选时提示去右侧点选 |
| **④ 采样** | 尺寸预设（832×1216 / 1216×832 / 1024×1024 / 512×512）、宽/高、步数、CFG、种子（旁边 🎲 按钮一键设回 `-1`）、降噪、采样器、调度器 |
| **⑤ 输出** | 文件名前缀（默认 `pbx_`）；「最近任务」状态（来源 user/agent、状态、进度条、label）、失败原因、混合媒体结果：图片（点开看大图）、视频（原生 `<video controls>`）、音频（原生 `<audio controls>`）、3D 模型（`.glb` 点开可关闭的预览弹层，其余扩展名/解析失败降级为文件名 + 下载链接 + 「暂不支持预览」），统一走旧 `/prompt-board/img` 代理 |

「最近任务」优先显示**你自己正在运行**的任务；否则显示最近一条完成/失败的任务；都没有时显示正在跑的 agent 任务（agent 的任务也会显示在这里）。

### 2.0 两种来源：内置模板 / 工作流库

快捷画布顶部整行是「**来源**」下拉，分两组：

| 来源 | 内容 | 说明 |
|---|---|---|
| **内置模板** | 4 个底模家族 · 文生图（§2.1） | 原有的「填表 + 固定节点链」模式，行为不变 |
| **工作流库** | `workflows.json` 里 **API 格式、`exists !== false`、未标注 `disabled`** 的已存工作流（当前 50 条） | 按 `kind` 分组：`t2i`（文生图）/ `i2i`（图生图）/ `edit`（编辑换脸换装）/ `inpaint`（局部重绘）/ `pose`（姿势参考）/ `multistage`（多阶段/精修/高清）/ `upscale`（放大超分）。选项显示中文 label + kind，`needsRef` 的再标「需参考图」 |

选中一条工作流后，前端调 `GET /prompt-board/canvas/quick-template?id=<id>` 拿到它的**能力与当前值**（`supports`/`values`），卡片随之自适应：

- **① 提示词**：有提示词节点才有输入框；`supports.negative=false` 的工作流（如 Krea2/MOSS）隐藏负向框；没有提示词节点的工作流（如放大 `34-upscale-remacri`）两端都隐藏、也不要求填提示词。
- **告警分级**：quick 面板的 warnings 与旧提示词画板共用 `classifyWfWarning` + `renderWfWarnings`，逐条显示 `【正常/异常/待核实】原文` 与 `↳ 理由`；工作流列表用紧凑版 `renderWfWarningInline`（理由进 `title`）。`cfg=1`、单输出编码器这类设计说明判为【正常】，真缺模型/节点/正向接线判为【异常】；选工作流时只对非 `ok` 告警弹顶部提示。
- **② 底模**：显示工作流信息（label / kind / baseModel / family）+ notes/warnings；如果能从 catalog 反推家族且 `supports.model=true`，显示「底模」下拉（**只列同家族模型**）可换底模；否则只读。
- **③ LoRA**：列出该工作流里的 `LoraLoader*` 节点（名字只读 + 权重 0–2 可调）；不显示「添加 LoRA」（不能给已存工作流凭空加 LoRA 节点——要加用全功能画布）。
- **④ 采样**：按 `supports` 显示 seed / steps / cfg / width / height / denoise / sampler / scheduler（`supports.size=false` 的工作流不显示宽高）。采样器/调度器下拉选项来自 `/canvas/models`。
- **参考图**（新增卡片，仅工作流有参考图槽位时显示）：每个 `LoadImage` / `LoadImageMask` 槽位一行，槽位角色**照抄旧画板 `roleOf` 判据**标中文：遮罩图 / 人脸图 / 身体图 / 服装图 / 背景图 / 手部图 / 姿势图 / 原图 / 参考图（多槽且全是「参考图」时按序号 `参考图 1/2`），并保留 `#节点id`；可手动改文件名、**选图**或**上传**（`/prompt-board/ref-import`）。选图弹层与旧画板一致，三个来源页签：**姿势库**（`/prompt-board/poses` + `/prompt-board/pose-img`，带分类筛选与分页 24、点选后 `ref-import {source:"pose",file}`）、**对话里的图**（`/prompt-board/attachments` + `/prompt-board/attachment-img`，点选后 `ref-import {source:"attachment",name:sha}`）、**ComfyUI 已有**（`/prompt-board/refs` + `/prompt-board/ref-img`，点选直接写名）；默认页签按角色：**姿势图 → 姿势库**，其他 → ComfyUI 已有。缩略图用 `/prompt-board/ref-img`。
- **⑤ 输出**：`supports.prefix` 时显示前缀输入框，否则隐藏。

**运行**：`POST /prompt-board/canvas/run`（`mode:"quick"`，`state.workflowId` 非空 + `refs`/`wfLoras`/`wfModel`）。Host 读工作流 JSON，**复用旧画板的 `patchWorkflow()`** 把提示词/采样参数/尺寸/前缀/参考图/LoRA 权重/底模写进对应节点（`overrides`），再入队；label 为「快捷画布 · &lt;工作流中文名&gt;」，`meta={mode:"quick", workflowId}`。转换/写入被跳过的地方（例如节点没有该键）会作为 `warnings` 返回并在页面顶部提示。

**快捷画布的边界（工作流模式）**：

- 只改**已存工作流里已有的节点参数**，不新增/删除节点、不改连线、不换节点类型——要改结构请用全功能画布；
- LoRA 只能调权重，不能换 LoRA 文件；底模只能换**同家族且在 catalog 里**的模型；
- 采样器/调度器/降噪只在采样节点有对应输入键时生效（否则记 warning）；
- 工作流文件里的参考图槽位必须都有文件名（运行前前端校验，缺槽位提示缺失的 `#nodeId`）；
- **UI 格式工作流**不进快捷选择器（`format` 非 api 的条目被过滤；要跑 UI 格式请在全功能画布载入，或按 §8 重扫后确认条目格式）；
- 恢复页面（localStorage）时保留你上次填写的提示词/采样/参考图/权重；工作流文件更新默认值后，需要重新选一次该工作流才会刷新。

通过这个模式，**快捷画布可运行的工作流类型与全功能画布一致**（全工作流库：t2i / i2i / edit / inpaint / pose / multistage / upscale）；结构级自由编辑仍归全功能画布。

### 2.1 四个家族与模板

随包 `data/canvas-catalog.json` 定义 4 个底模家族，每个家族一个文生图模板：

| 家族 | 模板 ID | 显示名 | 默认参数（宽×高 / 步数 / CFG / 采样器 / 调度器 / 降噪） | 负向词 | 节点链 |
|---|---|---|---|---|---|
| `qwen-image-2.1` | `qwen-image-2.1/t2i` | Qwen-Image-2.1 · 文生图 | 832×1216 / 25 / 3 / `er_sde` / `beta` / 1 | **支持** | `UnetLoaderGGUF` + LoRA 链（`LoraLoaderModelOnly`，可空）+ `CLIPLoader` + `VAELoader`；`TextEncodeQwenImage21`（正/负两个输出）+ `EmptySD3LatentImage` → `KSampler` → `VAEDecode` → `SaveImage` |
| `moss-image` | `moss-image/t2i` | MOSS-Image · 文生图 | 1024×1024 / 50 / 3 / `euler` / `simple` / 1 | **不支持**（负向固定接 `ConditioningZeroOut`） | `UNETLoader`（+ LoRA 链）+ `CLIPLoader` + `VAELoader`；`CLIPTextEncode` + `ConditioningZeroOut` + `EmptyLatentImage` → `KSampler` → `VAEDecode` → `SaveImage` |
| `krea2` | `krea2/t2i` | Krea2 turbo · 文生图 | 832×1216 / 8 / 1 / `euler` / `simple` / 1 | **不支持**（同上） | 同 MOSS 链（模型与配套件不同） |
| `sd15` | `sd15/t2i` | SD1.5 · 文生图 | 832×1216 / 30 / 7 / `euler_ancestral` / `normal` / 1 | **支持** | `CheckpointLoaderSimple` → `CLIPSetLastLayer(-2)` → 正/负 `CLIPTextEncode`；`EmptyLatentImage` → `KSampler` → `VAEDecode` → `SaveImage`；**不挂 LoRA** |

各家族的模型文件与固定配套件（取自 catalog，**不能在快捷画布改** CLIP/VAE）：

| 家族 | 加载器 | 可选底模文件 | 配套 CLIP / VAE |
|---|---|---|---|
| Qwen-Image-2.1 | `UnetLoaderGGUF` | `qwen-image-2.1-UC-Q4_K_M.gguf` | `qwen3vl_8b_int8_convrot.safetensors`（type `qwen_image`）/ `qwen_image_2.1_vae_bf16.safetensors` |
| MOSS-Image | `UNETLoader` | `moss_image_sft_int8_convrot.safetensors`（默认）、`dirtyMoss_v2_int8.safetensors` | `qwen3.5_9b_w4a8_gptq.safetensors`（type `moss_image`）/ `flux2-vae_small.safetensors` |
| Krea2 turbo | `UNETLoader` | `krea2_turbo_fp8_scaled.safetensors` | `qwen3vl_4b_fp8_scaled.safetensors`（type `krea2`）/ `qwen_image_vae.safetensors` |
| SD1.5 | `CheckpointLoaderSimple` | `beretMixReal_v120VAE.safetensors` | 随 checkpoint 自带（模板不单独加载 CLIP / VAE） |

### 2.2 切换家族 / 模板 / 模型时什么会变

- **提示词保留**（正向、负向都保留）；**种子与输出前缀保留**。
- **采样参数套回所选模板的默认值**（宽高、步数、CFG、采样器、调度器、降噪）。想自定义请切换后再改。
- **底模**：换家族时自动选新家族第一个可用模型；同家族内换模型只换文件；同家族内换模板保留当前模型。
- **已选 LoRA**：换家族时，catalog 里标为其他家族的 LoRA 会从已选列表里移出；catalog 里找不到归属的条目保留。
- 首次打开（模型清单到达后）默认落在 `qwen-image-2.1`；没有它时取第一个可用家族。

### 2.3 负向词

- 模板标「支持」：Qwen-Image-2.1（`TextEncodeQwenImage21` 的负向输出）与 SD1.5（独立负向 `CLIPTextEncode`）。
- 模板标「不支持」：MOSS-Image 与 Krea2 turbo。界面在模板下拉里标「· 无负向」，负向框下方与底模卡片都会提示「当前模板未接入负向词」；提交时后端也会回一条 warning「当前模板未接入负向词，negative 已忽略」。**填了也不会生效**，要负向词请用 Qwen-Image-2.1 或 SD1.5 模板。
- `cfg=1` 时即使模板支持负向，负向分支在数学上也会被丢（Krea2 默认 `cfg=1`、且它本身也不接负向）。
- **工作流模式（快捷画布）**：`analyzeWorkflow` 读图里实际 `cfg`；`cfg=1` 且负向可写时返回 `supports.negative=false` + `negativeReason:"cfg1"`，界面隐藏负向框并显示「cfg=1：负向提示词不生效（ComfyUI 会丢弃负向分支）；把 CFG 调到大于 1 后才生效」，用户把 CFG 调到 >1 后按当前值动态恢复。单输出编码器（正负共用同一节点）返回 `negativeReason:"unavailable"`，负向框始终隐藏。
- **一键添加全部负向词（v0.6.2）**：负向框头部的两枚按钮「全部负向词·无 NSFW」（只取非敏感负向词）与「全部负向词·含 NSFW」（取全部负向词，含敏感解剖崩坏词）。只追加不覆盖已有内容，按英文词边界去重（词条自带逗号也能正确判重），重复点击幂等；旧画板负向框与快捷画布负向框行为一致。
- **NSFW 模型门控（v0.6.3）**：启动/探测时扫本机模型目录（解禁 LoRA 或 `dirtyMoss` 这类解禁底座）；一个都没检测到时，词库侧栏的敏感词条（正向、负向）与快捷负向框的「全部负向词·含 NSFW」按钮置灰禁用，旧画板的「敏感」筛选同样禁用；探测不到模型目录只算未知，不会误禁。

### 2.4 种子、参数范围与默认值

| 参数 | 界面范围 / 默认 | 后端规则（`buildQuickPrompt`） |
|---|---|---|
| 种子 `seed` | 默认 `-1`；🎲 按钮设回 `-1` | **非负整数**原样使用；`-1`、负数、小数、缺失或非法值一律随机（`0..2^32-1`），提交时由 Host 生成 |
| 宽 / 高 | 64–4096，步进 8 | 限制在 64–4096 并向下取 8 的倍数；非法值回模板默认 |
| 步数 `steps` | 1–400 | 四舍五入并限制在 1–400 |
| CFG | 0–50（界面） | 限制在 0–30 |
| 降噪 `denoise` | 0–1 | 限制在 0–1 |
| LoRA 权重 | 0–2，默认 1 | 限制在 0–2；缺省 1.0；`name` 为空的条目被忽略并告警 |
| 输出前缀 | 默认 `pbx_` | 为空时服务端自动补 `pbx_<时间戳>_<随机>`，避免多个任务互相覆盖同一批图 |

其他实际规则：

- **内置模板模式必须先填正向提示词**，空正向点运行会提示「正向提示词是空的，填了再跑」；**工作流模式**只在 `supports.prompt=true` 时要求正向非空（如放大类工作流无提示词节点也能跑），且参考图槽位必须都有文件名。
- **SD1.5 模板不挂 LoRA**：即使把 SD15 的 LoRA 加进了已选列表，模板也会丢弃它们并回一条 warning「SD1.5 模板不挂 LoRA，已忽略 N 个 LoRA」。
- 模板的节点 id 沿用本机工作流库原工作流（Qwen `02`、MOSS `09`、Krea2 `08`、通用 `18`），旧画板的工作流指纹仍能认领这些提交。

### 2.5 词库（右侧「词库」页）

- 数据来自旧画板的 **`GET /prompt-board/library`**（也就是你现有的词库，不需要另外维护一份）。
- 按旧词库的分组折叠列出；支持按 `en` / `zh` / `tags` 搜索；搜索时自动展开命中的组；展开的组一次最多显示 400 条（超出提示「还有未显示的词条」）。
- **点词条**：追加到**当前聚焦**的正向或负向框（默认正向）。点输入框切换焦点，词库页顶部的「正向 / 负向」按钮也能直接切。
- 追加时沿用旧词库的规则：按该分组的 `join` 连接符拼接；正向的 `multi: false` 单选组再次点同组词条会**替换**上一个，不会并排；**负向词组一律可叠加**（按 `polarity` / `negative_` / `local_neg_` / 名字兜底，词库里误标的 `multi: false` 会被读盘与构建强制纠正）。
- 每条显示为 `English(中文)`；缺中文的只显示英文；敏感词不折叠隐藏，而是在词条末尾以橙色圆点标出（词条 `sensitive: true`）。
- **全功能模式下点词条也写入快捷画布的正向/负向框**（两种模式共用同一份快捷状态与焦点）；要在快捷画布里才能看到、才能运行。

### 2.6 LoRA 列表与兼容分组

- 来源：在线时以 ComfyUI `/object_info` 的 `LoraLoaderModelOnly.lora_name`（节点缺失时退回 `LoraLoader.lora_name`）为权威；离线时按随包 catalog 生成「种子清单」。
- 右侧「LoRA」页：默认**只列当前家族的兼容项**（「仅当前家族」/「全部」切换）；可按名称、显示名、文件夹、备注搜索；每枚显示家族标签与兼容标记（catalog 命中 →「兼容」；未命中 →「待确认」，家族标签为「未归类」）；点一下选中/取消，选中后可调权重。
- **每枚 LoRA 旁边有一句中文简介**（如 `krea2_darkbrush` →「素人快照真实皮肤，与动漫向互斥」）。简介来自随包 `data/canvas-descriptions.json`，Host 的 `/canvas/models` 会把它挂到每个 LoRA 的 `desc` 字段上；「LoRA」页与快捷画布「③ LoRA」卡片都会显示，搜索也会匹配简介文字。没收录的 LoRA 不显示简介。来源：本机实测结论 + 按文件名推断（推断项在数据里带「（据文件名推断）」标注）。
- 随包 catalog 按磁盘文件夹分了 4 组共 **53 枚**：

| 磁盘文件夹（catalog 分组） | 枚数 | 兼容家族（`family`） | 说明 |
|---|---|---|---|
| `Krea2` | 16 | `krea2` | |
| `MOSS` | 6 | `moss-image` | |
| `Qwen-Image` | 19 | `qwen-image-2.1` | |
| `SD15` | 12 | `sd15`（其中 1 枚除外，见下） | SD1.5 模板不挂 LoRA，选了也会被忽略 |
| **合计** | **53** | | |

- **`qwen_MCNL_v1.0.safetensors` 归 Qwen**：文件在磁盘 `SD15` 文件夹里，但 catalog 的 `loraOverrides` 把它标为 `qwen-image-2.1`（备注「文件名像 Qwen LoRA，磁盘放在 SD15 文件夹」）。所以按兼容家族归属是 **Qwen-Image 20 / Krea2 16 / MOSS 6 / SD15 11**；在「仅当前家族」筛选下，选 Qwen 时它会出现、选 SD1.5 时不会。
- **离线种子清单里的 LoRA `name` 是 `文件夹/文件名` 拼出来的，不是 ComfyUI 的真实相对路径**，只能用于展示，不能拿去运行（ComfyUI 会拒绝）。等 ComfyUI 在线后点底模面板「刷新」拿到实时清单再选。
- 怎么增删自己的 LoRA 分组：改 `stateDir/canvas-catalog.json`（整份覆盖随包种子，见 §6）；catalog 在服务启动后缓存，改完需重载插件（或重启 DSH）生效。

---

## 3. 全功能画布

全功能画布是**自由节点编辑器**：节点类型来自 ComfyUI 的 `/object_info`（本机装了哪些节点就有哪些，不限于固定的五类）。它是 **MVP**，边界见 §3.5，务必先读。

### 3.1 能做什么

| 操作 | 怎么做 |
|---|---|
| 加节点 | 右侧「节点库」页：**按中文分类分组折叠/展开**（共 224 个分类，组头显示分类名与节点数；有「展开全部 / 收起全部」，不再截断前 80 个）。顶部搜索框按节点类型名 / 分类 / 说明过滤，**搜索时自动展开命中的分类并列出全部匹配节点**。**两种加法**：① 点一下 → 加到画布中心（连续点会稍微错开）；② 直接**从节点库把条目拖到画布上** → 松手处就是落点（拖进画布时画布会亮一圈蓝框提示）。拖拽走 HTML5 DnD，浏览器不支持时点击照旧可用 |
| 移动节点 | **整个节点卡片都能按住拖动**（标题栏、正文、标签、简介、端口行文字等）；只有输入控件（输入框/下拉/勾选/文本域/按钮）、链接与端口圆点保留自己的交互、不会拖动节点。画布是网格底，网格会跟着平移缩放，方便对齐 |
| 框选 / 多选 | 空白处**左键拖动**拉出虚线选框，松手选中**节点矩形与框有交集**的节点（完全包含或部分交叠都算）；空白处单击（没拖动）清空选择。**Ctrl/Cmd 或 Shift + 点击节点**切换该节点选中态（不启动拖动）。选中节点有蓝色高亮描边；顶栏出现「已选 N 个 / 删除所选 / 取消选择」。普通点击未选中的节点 = 只选中并拖动它；拖动已在选择集里的节点 = **整组一起移动**（保持相对位置），多选里普通单击某个节点（位移 ≤3px）收窄为只选它。选中多个后按 **Delete / Backspace** 删除全部（输入框/可编辑区/弹层打开时不拦截）；批量删除一次撤销，连带清掉相关连线、端口引用、待命连线（源被删时）和选图目标。选择集只在当前画布会话有效，不写入 localStorage；撤销/重做/载入/清空/导入后清空，节点被删后自动剔除失效 id |
| 连线 | 从节点右侧的输出圆点按住拖到目标节点左侧的输入圆点；**也支持点击连线**：先点一下输出圆点（不用拖），再点目标输入圆点即可（没有待命连线时点输入圆点会给操作提示）。输出/输入圆点都有放大的命中区（视觉 12px、可点区域约 24px），悬停会亮；连线待命时画布 `data-linking="1"`，**类型兼容的输入圆点高亮、不兼容的变淡**，提示条带当前连线类型。拦截图：连到自己（不能连同一节点）、**类型不匹配**（提示里写明 `源节点.输出（类型）→ 目标节点.输入（类型）` + 改接提示）、**会形成循环**（`A→…→A`，`fc.cycle`）、源/目标节点已不存在都有对应中文报错；拖动/待命时按 **Esc** 取消；拖动节点卡片（输入控件/按钮/端口除外）会放弃待命连线 |
| 控件转输入口 | 连线待命中，把线**拖到未连线的数值/文本/下拉控件行**（或在待命时**点控件行标签/空白**）→ 该控件自动转成输入口：节点 `inputs` 增加同名字段，卡片多出一行 socket，原控件显示「已连线」并置灰；控件行同样按类型兼容性高亮/变淡（兼容高亮、不兼容变淡），类型不匹配仍走统一报错 |
| 删除连线 | 直接点那条连线即可删除。连线热区用 18px 屏幕像素的非缩放描边（缩放画布也不变细），并在 `pointerdown` 时立即删除，不会被画布拖动「吃掉」点击 |
| 删除节点 | 点节点右上角 **×**（连带删掉与它相连的线）；选中一个或多个节点后按 **Delete / Backspace** 批量删除（顶栏也有「删除所选」） |
| 改参数 | 在节点卡片上直接改：下拉（combo）、数字、勾选、单行文本、多行文本、颜色；被连线占用的控件置灰只读并标「已连线」 |
| 平移 / 缩放 | **按住空格 + 左键拖动**，或 **中键拖动**平移；空白左键拖动是框选（不再平移）；滚轮缩放（0.3–2 倍）；工具栏「适应视图」自动框住全部节点；「100%」复位 |
| 窄容器右栏 | 画布根节点按自身宽度（< 900px，ResizeObserver 测量，不是窗口宽度）自动进入窄布局：右侧栏改为浮在主区右侧的抽屉（宽 `min(300px, 80%)`），主区始终占满；顶栏「面板」按钮可随时开关，展开时有遮罩，点遮罩或 × 收起；抽屉展开时全功能画布工具栏右侧自动留出抽屉宽度，导出/适应视图/100%/底色等按钮不会被盖住。窗口只占半边 / 更窄时不再挤压或裁掉右侧栏 |
| 画布底色（黑白模式） | 工具栏「底色：跟随主题 / 白 / 黑」三态循环切换。选「白」时画布纯白、节点/输入框/连线/文字统一改吃高对比黑白配色（`data-mono="white"`）；选「黑」时画布纯黑（`#000000`）、节点深灰卡片配浅色文字（`data-mono="black"`）。两种模式覆写画布容器上的 `--dsw-alias-*` 令牌，不受当前 DSH 主题影响；自定义节点颜色（`_pbxColor`）仍保留。选择按标签页记在 `pb.canvas.v1.<id>` 的 `mono` 字段里（v0.6.4） |
| 载入已存工作流 | 右侧「已存工作流」页：列出旧 `workflows.json` 里的条目（标 API / UI、底座、是否标注失效、文件是否还在磁盘），点「载入」 |
| 导入本地 JSON | 工具栏「导入 JSON」选文件（见 §3.3） |
| 拖入本地 JSON | 把 `.json` 工作流文件从桌面**直接拖到画布上**松手即导入（与「导入 JSON」同一条转换链）；拖入时画布提示「松开导入工作流（仅支持 .json 文件）」。**一次拖入多个文件时只取第一个 `.json` 导入**，其余在提示里列为「已忽略」；没有任何 `.json` 时给中文报错并最多列前 3 个文件名（超出写「等 N 个」）；>10MB 报错，连续拖同一个文件会提示重复 |
| 清空画布 | 工具栏「清空画布」：确认后清掉全部节点、连线与待命连线（同时丢弃子图 `definitions`/`extra`、复位重复拖入签名），节点/连线序号归零、视图复位，并提示「画布已清空」；**已提交/运行中的任务不会被取消**；「启动工作流」载入途中点清空会被拒绝并提示等它完成；画布本来就空时只提示「画布是空的」 |
| 撤销 / 重做 | 顶栏 `↶` / `↷` 按钮，或 **Ctrl+Z** 撤销、**Ctrl+Y** / **Ctrl+Shift+Z** 重做（输入框内不拦截，仍用浏览器自带撤销）。最多回溯 20 步，覆盖加节点/删节点/连线/删线/改参数/改名改色/清空/导入/载入工作流；一次连续拖动（含整组拖动）或连续打字合并为一步，批量删除也是一步。载入新工作流后也可以撤销回上一张图 |
| 节点执行模式 | 节点标题栏的 `●/◌/⇢` 按钮循环切换：**正常 → 静音（mode 2，跳过）→ 旁路（mode 4，直通）→ 正常**；静音节点变淡虚线、旁路节点点线，Host 转换层按 mode 语义处理（静音/旁路会带 warning）。鼠标悬停按钮看当前模式 |
| 子图可视化展开 | 载入含 `definitions.subgraphs` 的 UI 工作流后，子图实例卡片显示子图名/类型（`data-subgraph="1"`）与「展开子图」按钮（`data-pbx-expand`）；点按钮把该实例替换成可编辑的内部节点：节点 id 用 `${实例id}/${内部id}`、布局在实例附近并避开已有节点、标题带子图名前缀、带 `_pbxSubgraph` 标记与子图颜色，节点模式保留。子图内部 links 重写为画布真实节点/端口：`-10` 输入接到父层实例输入口来源（多个内部消费者各接一条 link），实例该口是 widget 字面量时写入内部节点控件；父层从实例输出口出发的 link 改接到内部输出源（Reroute / Primitive 字面量 / mode 2 / mode 4 / 嵌套实例输出按与 Host 相同口径追溯）；linkId 从 `canvasNextLinkId` 起重新分配并更新 `last_node_id` / `last_link_id`；`definitions` 保留，嵌套子图逐层展开。展开走一步 `onGraphChange`，**Ctrl+Z 一步撤销**。工具栏「展开全部子图」逐层展开到没有可展开实例；空/无效定义/缺失定义给中文提示不改图；定义成环（A→B→A 或自引用）用链标记跳过并告警，不会死循环 |
| 节点改名 / 改色 | **双击节点标题**（标题栏里写着节点类型名那行）或点标题栏的 **`✎` 按钮** → 标题就地变输入框，**Enter 或点别处确认、Esc 取消**，留空恢复默认名（不用 `window.prompt`——DSH 桌面 WebView 禁用了它）；标题栏 `◐` 按钮循环 6 种颜色（画布上给节点加彩色顶边与底色）。两者只改画布显示（`node.title` / `node._pbxColor`），不改工作流结构也不影响出图 |
| 多标签隔离 | 每个浏览器标签独立保存画布状态（左侧栏模式、快捷参数、节点图、视图）：`sessionStorage` 存标签 id，`localStorage` 按 id 分开存；同一浏览器开多个标签不再互相覆盖。刷新保留，关掉标签页后该标签的状态不再使用 |
| 载入启动工作流 | 空白画布中央有「✦ 载入启动工作流」按钮（工具栏也有）：按当前底模家族向 Host 取一条可直接运行的文生图工作流（`GET /canvas/starter`），自动转成可见节点图并适应视图，之后点顶栏「▶ 运行」即可出图。画布已有节点时会先确认是否替换 |
| 节点简介 | 每个节点卡片标题下方显示**中文**简介：`data/canvas-descriptions.json` 已覆盖本机 ComfyUI 全部 **1039 个节点类型**（每个一句中文）；没收录的新节点按「中文分类 + 类节点」兜底，**界面不直接显示英文**（英文原说明只在悬停提示里）。节点库列表也显示简介，**分类显示中文标签**（224 个分类全部有中文名），搜索同时匹配节点名、分类、简介 |
| 导出工作流 JSON | 工具栏「导出工作流」下载 UI 格式的 ComfyUI 工作流（`pb-canvas-<时间戳>.json`，含节点、连线、控件值与 `definitions` 透传）；文件可再被「导入 JSON」读回，也可拿到 ComfyUI 原生界面打开（回导未做真机验证） |
| 导出 API JSON | 工具栏「导出 API JSON」：前端把图归一成 UI 格式发给 Host `/canvas/convert` 转换，下载 API prompt（`pb-canvas-api-<时间戳>.json`）；转换时的 warning 会显示在页面顶部通知里 |
| 运行 | 顶栏「▶ 运行」：要求图里至少有一个节点（否则提示「画布是空的」）；不要求填正向提示词 |
| 媒体输出预览 | 底部出图条与快捷画布「⑤ 输出」都读队列的 `job.media`（图片 / 视频 / 音频 / 3D 模型混合排列，每项带类型标签与文件名 `title`，旧快照没有 `media` 时自动从 `job.images` 推导）。视频 `<video controls preload="metadata" playsinline>`、音频 `<audio controls preload="metadata">` 直接播；3D 模型 `.glb` 点开弹层预览——**手写的最小 GLB(glTF 2.0 二进制) 解析 + WebGL 渲染**，不依赖任何 CDN/外部库：解析 JSON/BIN 块、scene/node 层级（`matrix` 或 TRS）、primitive 的 `POSITION/NORMAL/indices`，没有法线按面法线算并双面渲染；支持拖动旋转、滚轮缩放、关闭按钮/Esc/点遮罩关闭。`.obj/.fbx/.stl/.ply/.usd` 等或解析失败显示「暂不支持预览 / 模型解析失败」+ 文件名 + 下载链接，不抛未捕获异常 |

**提示信息（notice）**：画布的报错/警告/提示显示为**画布主区（左侧大块区域）底部居中的悬浮 toast**，不插在布局流里、不压顶栏与右侧栏，也不会把画布往下挤。最多同时 3 条；同一句提示（同类型同文案）重复触发时合并为 `×N` 计数并重置计时；`info` 3 秒 / `warn` 6 秒 / `error` 15 秒**自动消失**（不需要手动点关闭）；想立刻消掉可以点一下提示本体，或点右上角加大的 `×`（24px 点击区）；超出 3 条时**优先淘汰最旧的 info/warn**，全是 error 时才淘汰最旧 error。

**全功能画布顶栏提示（`fc.hint`）**：滚轮缩放 · 空格+拖动或中键拖动平移 · 空白拖动框选（与框相交即选中），单击空白取消选择 · Ctrl/Shift+点击切换选择 · 整组拖动选中节点、Delete 删除所选 · 从右圆点拖到左圆点连线 · 点击连线删除。

**错误提示口径（2026-12-20 审计补齐）**：
- 所有错误码统一走 `CANVAS_ERR_TEXT`（无重复 key）；模板需要的占位值后端没带时回退后端 `error` 原文，不再出现「找不到底模模型：。」这类空占位文案。
- 宿主断连/重启时提示「连不上宿主（DSH 可能正在重启或被关掉），稍后重试」，不再直接显示浏览器英文 `Failed to fetch`。
- 队列任务失败按 `errorCode` 映射中文主文案（`comfy_rejected / comfy_error / comfy_no_prompt_id / job_lost / canceled_after_submit`），原始英文错误放在悬停提示里。
- 启动体检 `env-probe` 的 `warn`（如 ComfyUI 根目录是猜的/没找到）会弹 warn；缺工作流体检数据时弹 info 提示跑 `node scripts/build-workflow-meta.mjs`。
- 快捷画布的「工作流列表」读取失败会显示错误 + 重试按钮，不再伪装成「工作流库是空的」。
- 出图库「用作参考图」会先把 output/temp 图经 `/prompt-board/ref-import` 导入 ComfyUI `input/`，再把新文件名写进 `LoadImage.image`（只写 output 文件名提交时必被 ComfyUI 拒）。
- 连线待命：载入新工作流/导入会清掉旧待命；点击输入行文字或圆点都能完成连线（输入行不触发拖节点）；点击画布外或按 Esc 取消；sticky 待命时虚线继续跟随鼠标；拖线松手在输出圆点会提示「要从输出圆点拖到输入圆点」。
- 桌面拖 JSON 兼容 `dragover` 阶段 `dataTransfer.files` 为空的保护模式（改看 `types` 里的 `Files`）。
- **最近提示**：顶栏「最近提示」按钮可展开最近 20 条提示记录（`localStorage` **跨会话持久化**：刷新、关标签页再开都在；显示级别/时间/全文），支持「复制全部」「导出记录（TXT）」「清空」；toast 自动消失后仍能回看，不必重新触发。按钮上的小红点数字是最近 error+warn 条数。
- 类型比较与 ComfyUI 前端一致**不区分大小写**（`Image` 与 `IMAGE` 视为同类型；仍 trim 逗号两侧）；输入端口类型判定抽成 `canvasResolveInputType`，连线中高亮与实际连线判定同源。
- 未知节点类型（节点库没有该类型）连线时仍按 `*` 通配放行，但会补一条 warn「端口类型无法预检」。
- 导出 UI/API 下载失败、`window.open` 被浏览器拦截、导出 API 转换没返回结果、pending 源节点被删后再点输入口，均有明确中文提示，不再静默。

### 3.2 载入已存工作流

- 列表来自 `GET /prompt-board/canvas/workflows`：Host 优先读 `stateDir/workflows.json`，没有则读随包 `data/workflows.json`；每条返回 `id / name / format / baseModel / disabled / exists / warnings`。
- 点「载入」→ 前端取 `GET /prompt-board/canvas/workflow?id=<id>` 拿完整文件内容，自动识别：
  - **UI 格式**（顶层有 `nodes` 数组）：按 `/object_info` 的控件顺序把位置数组 `widgets_values` 对齐成带键名的值；位置数组优先，缺的键才用 `widgets_values_named` 补——只有 `COMFY_DYNAMICCOMBO_V3` 这类动态组合节点仍以 named 为准（与 ComfyUI 前端加载口径一致）；
  - **API 格式**（节点是 `{class_type, inputs}` 的字典，或 `{ "prompt": {…} }` 包装）：转成节点图，按依赖层级自动布局。
- 载入成功后自动切到**全功能画布**并停在「已存工作流」页，视图自动适应。
- 文件不存在的条目「载入」按钮禁用；标注 `disabled` 的条目仍可载入查看。

### 3.3 导入本地 JSON

「导入 JSON」接受三种文件：

1. **ComfyUI UI 格式工作流**（顶层 `nodes` 数组）——按当前节点库把控件值对齐命名；
2. **ComfyUI API 格式**（`{nodeId: {class_type, inputs}}`）——转成节点图并自动布局；
3. **`{ "prompt": {…} }` 包装的 API 格式**——自动拆包。

两样都认不出时报「认不出这是 UI 还是 API 格式的工作流」；不是合法 JSON 报「不是合法 JSON 文件」。导入失败不会破坏当前画布上的图。

### 3.4 运行链路

```
全功能画布（内部节点图）
  │  前端按 /object_info 归一成 ComfyUI UI 格式（nodes / links / widgets_values_named / definitions 透传）
  ▼
POST /prompt-board/canvas/run  { source: "user", mode: "full", graph, label }
  │  Host 取自己的 /object_info，调 lib/canvas-uiapi.js 的 uiToApi() 转成 API prompt
  ▼
入队（共享队列，§4）→ 调度器 POST ComfyUI /prompt → 轮询 /queue、/history → 出图
```

- 快捷画布链路更短：`state` → `POST /canvas/run { mode:"quick", state }` → Host 的 `buildQuickPrompt()` 按家族模板生成 API prompt → 入队。
- 节点库来自缓存或不可用时，全功能运行/转换会附带 warning「节点库来自缓存/不可用，转换可能不完整」。
- 运行后进度、结果、取消都在底部**队列条**与快捷画布的「⑤ 输出」卡片里看（图片/视频/音频/3D 预览统一复用旧 `/prompt-board/img` 代理；媒体数量文案显示「个输出」）。
- **资产工作栏（右侧栏「资产」tab，快捷/全功能都有）**：网格展示**最近完成的出图**，点开看大图（灯箱）。数据源是旧插件的 `GET /prompt-board/live`（ComfyUI history 的最近完成项），所以**画布、旧画板、外部任务**出的图都收进来，按 `promptId + filename` 去重；每张带来源标签、完成时间、工作流名与正向提示词。除浏览外还能：**按来源筛选**（全部 / 我的 / Agent / 外部）、**「用作参考图」**（把这张写进全功能画布第一个 `LoadImage` 节点的 image 控件；不在全功能画布或没有 LoadImage 节点会提示）、**下载**（`<a download>`）。刷新按钮重新拉 `/live`。
- **空白画布也能直接出图**：「✦ 载入启动工作流」→ `GET /prompt-board/canvas/starter?family=<当前底模家族>` → Host 调 `buildQuickPrompt()` 生成一条 t2i 工作流（默认 `krea2`，出图最快；可带 `prompt` 提示词）→ 前端 `canvasApiToGraph()` 转成可见节点图 → 顶栏「▶ 运行」走 §3.4 的全功能链路出图。所以空白画布不再是"只能看、不能动"。

### 3.5 能力边界（已支持 / 未支持）

**能力与边界**：

- **框选 / 多选的边界**：框选只收节点（不框连线），判定为节点矩形与框相交即选中；不支持框选累加、全选快捷键和节点成组。选择集不持久化：刷新页面、撤销/重做、载入/清空/导入后都会清空，批量删除后撤销回来也不会保留选择。框选本身和选择变化不进入撤销历史（只有图变更进历史）。待命连线中空白拖动只取消待命、不启动框选。
- **节点旁路 / 静音切换**：已支持——节点标题栏 `●/◌/⇢` 循环正常 / 静音（mode 2）/ 旁路（mode 4），Host 转换层按 mode 正确处理并带 warning。
- **撤销 / 重做**：已支持——顶栏 `↶/↷` 或 Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z，最多 20 步；子图展开是一步历史。
- ~~LoadImage 上传图片~~ **已支持，两个按钮**：`LoadImage` 节点的 `image` 控件右侧是「上传」+「选图」。
  - **上传**：选本地 png/jpg/webp（≤32MB）→ 走旧插件的 `/prompt-board/ref-import`（`source:"upload"`）写进 ComfyUI `input/` → 文件名自动填回该控件。
  - **选图**：弹层与旧画板参考图面板同源三页签——**姿势库**（`/prompt-board/poses`、`/prompt-board/pose-img`，分类+分页）、**对话里的图**（`/prompt-board/attachments`、`/prompt-board/attachment-img`）、**ComfyUI 已有**（`/prompt-board/refs`、`/prompt-board/ref-img`）；姿势/附件点选后走 `ref-import` 再填入，ComfyUI 已有直接填。默认页签：控件当前文件名含 `pose` → 姿势库，否则 ComfyUI 已有。**比下拉更全**：`/object_info` 的 combo 是 ComfyUI 启动时扫的，刚丢进目录、刚上传或刚从姿势库导入的图可能还不在里面。
  - 画布只存文件名，节点上不渲染图片预览；要看图去底部出图条或 ComfyUI 原生界面。
- **子图展开的边界**：**已支持单节点逐层展开与工具栏「展开全部子图」**（见 §3.1）。子图实例卡片显示已有控件值；展开后内部节点可继续拖动/连线/改参/删除，`definitions` 原样保留，运行与导出 API 仍由 Host `uiToApi` 递归展开并覆盖嵌套子图。未支持：在画布上直接编辑/新建子图定义、把展开合并回 `definitions`、一次性创建子图；纯 UI 节点（Reroute / PrimitiveNode / Note / 依赖编辑器状态的节点）不在画布上单独落节点——它们按 Host 同口径被追溯/内联/断开并告警。
- **Reroute / PrimitiveNode / Note 等纯 UI 节点的图形化编辑**：它们不在普通执行节点库里，画布上作为未知节点只读展示；转 API 时由 Host 处理（`Note` / `MarkdownNote` / `Reroute` / `PrimitiveNode` / `ImageCompare` / `Painter` / `PreviewBridge` / `MaskPreview` 跳过；`PrimitiveNode` 的字面量直接写进下游输入；依赖浏览器内存编辑器状态的节点整体丢弃并记 warning）。
- **节点外观类功能**：节点分组框、Note 的可视化便签、节点尺寸调整仍未支持；节点颜色与自定义标题编辑已支持（`title` / `_pbxColor`）。节点卡片固定宽 260px，画布不渲染 ComfyUI 的节点皮肤。
- **视频/音频/3D 工作流的节点适配**：输出预览已支持（见 §3.1，队列按 `outputs` 的 `images/gifs/videos/audio/3d` 等已知键 + 扩展名/`animated` 标记/`format` 归类，未知键里带 `filename+subfolder` 的媒体数组也按扩展名收）；但工作流本身仍按 `/object_info` 的普通控件展示，没有为具体扩展节点的私有控件做专门适配与逐一真机验证，拿不准请走「在 ComfyUI 打开」。
- **全功能画布里的模板/快捷参数面板**：底模、LoRA、词库页只服务于快捷画布；全功能画布有「载入启动工作流」这一条按家族生成文生图节点的入口（见 §3.1），其余用节点库/已存工作流/拖入或导入 JSON、或载入启动工作流后改参数。
- **全功能画布的词库**：点词仍写进快捷画布的正/负向框（见 §2.5），不会直接改节点里的文本控件。

---

## 4. 共享队列与优先级

### 4.1 独立出图

- 画布任务进的是 **Host 侧共享队列**（`lib/canvas-queue.js`，每个 Host 进程一份单例），**不依赖会话或 agent 回合**：没有会话在跑、没选中会话、甚至关掉浏览器标签页，已入队的任务仍由 Host 继续调度（页面只是每秒读一次快照）。
- 队列条每秒刷新一次（页面隐藏时暂停轮询，切回来立即补一次）。

### 4.2 调度规则

| # | 规则 | 说明 |
|---|---|---|
| 1 | **单飞** | 任何时刻本队列最多只有 **1 个**任务在 ComfyUI 运行（针对 8G 显存：GPU 只跑一张我们的任务） |
| 2 | **不抢占** | 正在运行的任务绝不被打断；槽位空了才派下一个 |
| 3 | **agent 优先、同通道 FIFO** | 槽位空出后先取 agent 通道队头，没有 agent 任务才取用户通道队头；同一通道按入队顺序 |
| 4 | **公平上限 `maxAgentBurst`（默认 3）** | **只要有用户任务在等待**：连续派发 3 个 agent 任务后，下一次派发**必须**取 1 个用户任务（即使 agent 队列仍非空），随后计数清零重新开始。**没有用户任务等待时 agent 不受限**。设成 `0` 表示有用户等待时始终优先用户 |
| 5 | **外部任务避让** | 调度器每次派发前先查 ComfyUI `/queue`：只要队列里出现任何**不属于本队列当前 running 任务**的 promptId（agent 直连 8188、旧画板 `/run`、ComfyUI 网页端提交），就视为外部任务，**不把排队中的任务提前塞进 ComfyUI**，等 ComfyUI 队列里只剩自己的任务或清空；此时队列条显示「外部任务占用中」。已在 ComfyUI 里的外部任务无法被 agent 优先/公平上限约束 |
| 6 | **提交失败区分** | 网络失败/连不上：任务留在 queued 并记 `lastError`，下一轮重试（不丢任务）；ComfyUI 明确拒绝（HTTP 非 2xx）：标 `error` + `comfy_rejected`，不无限重试；HTTP 200 但没有 `prompt_id`：标 `error` + `comfy_no_prompt_id` |
| 7 | **完成对账** | 运行中轮询 `/queue`；`promptId` 还在队列里就保持 running；不在队列里就查 `/history/{promptId}`：有输出 → `done` + `media` 媒体列表（`kind: image/video/audio/model3d`；`images` 只保留图片类以兼容旧代码）；`status=error` 或 `execution_error` → `error` + `comfy_error`；连续 2 个 tick 在 `/queue` 与 `/history` 都找不到 → `lost` + `job_lost` |
| 8 | **上限** | 等待队列（pending）上限 **20** 条（running 与最近完成不算在内），满了新提交回 `429 queue_full` |

补充：

- **旧画板 `/prompt-board/run` 保持直连 ComfyUI，不改、不接队列**；它提交的任务被本调度器当作外部任务避让。旧画板的画板按钮/面板不吃队列、不显示在队列条里。
- **agent 通道**：`POST /prompt-board/canvas/run`，请求体带 `"source": "agent"`（不填默认 `"user"`；前端页面只会发 `"user"`）。若 agent 直接 POST ComfyUI 8188，则不进入本队列，只被当作外部任务避让。
- 同源校验沿用旧画板：带 `Origin` 且与 `Host` 不一致回 `403 cross_origin`；`Origin: null` 直接拒；**没有 `Origin` 请求头的本机调用（脚本 / curl）直接放行**——所以本机 agent 脚本可以不带 Origin 调 `/canvas/run`。
- 竞态提醒：调度器在两个 tick 之间若恰好有人直连 ComfyUI，可能有一张用户任务先被送进 ComfyUI；此时后到的 agent 任务会排在它后面（运行中的不抢占）。窗口是毫秒级；**要精确执行 agent 优先与公平上限，agent 应走 `/canvas/run` 的 agent 通道**，不要直连 8188。
- 当前版本（0.6.0）**没有**注册 DSH 工具/命令（插件只注入 `webServer`）；agent 走 HTTP 接口。

### 4.3 队列条（底部）

| 区域 | 内容 |
|---|---|
| 运行中 | 来源标记（`agent` / `用户`）、label、状态、进度条与百分比（WebSocket 进度可用时）、「取消」按钮；空闲时显示「GPU 空闲，没有在跑的任务」 |
| 等待中 | `#位置`、来源（agent 标「agent（优先）」）、label、「取消」按钮 |
| 最近 | 最近 6 条的终态与 label（失败/丢失显示原因前 80 字） |
| 计数 | `排队 N · agent A · 用户 U` |
| 其他 | 「外部任务占用中」标记、最后一条队列错误、`updatedAt` 时间 |

### 4.4 取消语义

| 任务状态 | 取消行为 |
|---|---|
| **排队中**（pending） | 直接从队列移除，状态标 `canceled` |
| **运行中**（running） | 调 ComfyUI `POST /api/jobs/{promptId}/cancel`（原子，仅作用于该 promptId，不会中断整机）。ComfyUI 返回 `cancelled: true` → 本地标 `canceled`；返回 404（版本过旧）→ `502 cancel_unsupported`，**不假装取消成功**，提示去 ComfyUI 界面手动停止；返回 200 但 `cancelled !== true`（多半刚好跑完）→ 去 `/history` 对账：有结果就按 `done`/`error` 结算，否则回 `409 not_running` |
| 已结束 / 不存在 | `404 unknown_job` |
| 缺 `jobId` | `400 missing_job_id` |

- 队列条里**运行中与等待中的每一条**都能点取消（包括 agent 任务）；顶栏「■ 停止」取消的是队列当前 running 的那一条（队列空闲时禁用）。
- 当前本机 ComfyUI 版本（0.43.x）已支持 `/api/jobs/{id}/cancel`；旧版本会走 `cancel_unsupported`。

### 4.5 持久化与重启恢复

- 队列每次变化都落盘到 **`stateDir/canvas-queue.json`**（先写临时文件再 rename；写失败只 warn，不影响运行）。
- 文件内容：`{ version: 1, jobs: [...], recent: [...], consecutiveAgent, savedAt }`；`jobs` 里是 running 与 pending（带完整 `apiPrompt` 以便恢复后继续提交），`recent` 最多 20 条终态（不带 `apiPrompt`）；`consecutiveAgent` 也一起保存。任务上的 `media` 数组（`{kind, filename, subfolder, type}`，单任务最多 64 条、filename/subfolder 截断 512 字符、type 截断 32 字符、同一文件去重并保留更具体 kind）随快照/序列化/恢复一起走；旧 state 文件没有 `media` 时自动从 `images` 推导为 `kind:"image"`。
- 重启后恢复流程：读文件（损坏/格式异常 → 忽略并重建，记一条 warn）→ 只允许一个 running（多出来的降级为 queued）→ **启动对账**：
  - 恢复的 running 仍在 ComfyUI `/queue` 里 → 保持 running 继续跟踪；
  - 不在 `/queue` 但 `/history` 有记录 → 直接结算（`done` / `error`，带 `media` 媒体列表）；
  - `/queue` 与 `/history` 都没有 → 标 `lost`（`job_lost`）；
  - ComfyUI 离线 → 保持原状，等下一轮 ticker 再对账。
- 等待中的任务恢复后继续排队，等 ComfyUI 空闲按同样规则派发。

### 4.6 错误响应与错误码

画布路由失败统一回 `{ ok: false, code, error, ... }`；前端按 `code` 查 `CANVAS_ERR_TEXT` 显示中文/英文文案（未知 code 退回 `data.error`，再退回 HTTP 状态）。常用错误码：

| code | HTTP | 触发场景 |
|---|---|---|
| `comfy_offline` | 503 | `/canvas/object-info` 拿不到节点库且没有内存/磁盘缓存（ComfyUI 未连接） |
| `models_failed` | 500 | `/canvas/models` 内部失败 |
| `object_info_failed` | 500 | `/canvas/object-info` 内部失败 |
| `template_failed` | 500 | 快捷模板生成时抛出无稳定 code 的异常 |
| `missing_canvas_state` | 400 | 快捷模式缺 `state`，或 `state` 里既没 `templateId` 也没 `family` |
| `bad_state` | 400 | `state` 无法序列化或不是对象 |
| `unknown_template` | 400 | 模板 id 不存在，或 `family` / `base.family` 与模板不一致 |
| `unknown_base_model` | 400 | 底模文件不在 catalog 该家族清单里 |
| `bad_source` | 400 | `source` 不是 `user` / `agent` |
| `bad_mode` | 400 | `mode` 不是 `quick` / `full` |
| `missing_graph` | 400 | 全功能模式缺 `graph`（或 `/convert` 缺 `graph`） |
| `empty_graph` | 400 | 模板/节点图没有可提交的节点 |
| `convert_failed` | 400 | `uiToApi` 抛错或没返回 API 工作流 |
| `missing_workflow_id` | 400 | `/canvas/workflow` 缺 `id` |
| `workflow_not_found` | 404 | 已存工作流列表里找不到该 id |
| `workflow_file_missing` | 404 | 工作流条目没有 `path`，或文件读不到 |
| `workflow_path_forbidden` | 403 | `/canvas/workflow` 的 `path` 落在了配置的工作流目录白名单之外（挡路径穿越 / 符号链接逃逸） |
| `unknown_family` | 404 | `/canvas/starter` 的 `family` 不在底层家族清单里（`/canvas/run` 快捷模式同名 code 为 400） |
| `starter_unavailable` | 500 | `/canvas/starter` 生成启动工作流失败（catalog 为空或模板没生成节点） |
| `workflow_disabled` | 400 | `/canvas/run` 选了已标注 `disabled` 的工作流 |
| `workflow_ui_format` | 400 | 选了 UI 格式工作流（`/canvas/quick-template` 与 `/canvas/run` 都拒绝） |
| `workflow_parse_failed` | 500 | 工作流 JSON 解析失败（文件损坏） |
| `queue_full` | 429 | 等待队列已满（20） |
| `missing_job_id` | 400 | `/canvas/cancel` 缺 `jobId` |
| `unknown_job` | 404 | 取消的任务不存在或已清理 |
| `not_running` | 409 | 运行中取消时任务刚好已结束 |
| `cancel_unsupported` | 502 | ComfyUI 没有 `/api/jobs/{id}/cancel`（版本旧） |
| `cancel_failed` | 500 | 取消请求网络失败或 ComfyUI 返回非 2xx |
| `enqueue_failed` | 500 | 入队过程异常 |
| `body_too_large` | 413 | 请求体超限（`/canvas/run` 上限 8 MiB；`/canvas/convert` 等走默认 2 MiB） |
| `bad_json` / `bad_body` | 400 | 请求体不是合法 JSON 或读流失败 |
| `cross_origin` / `bad_origin` | 403 | 同源校验失败 |
| `method_not_allowed` | 405 | 方法不对 |
| `internal_error` | 500 | 未预期异常 |

队列任务自身还会带 `errorCode`（出现在队列快照的 `running` / `recent` 里，不是 HTTP 响应）：`comfy_rejected`、`comfy_no_prompt_id`、`comfy_error`、`job_lost`；`cancel_unsupported` / `not_running` 也会以 HTTP 码形式返回给取消调用方。

---

## 5. Host 路由表（11 条）

全部在 `lib/canvas-routes.js` 注册，路径前缀 `/prompt-board/canvas/`，走旧画板同一套 `sameOriginAllowed` / `sendJson` / `fail` 约定；请求体与响应均为 JSON。失败一律 `{ ok: false, code, error, ... }`。

| 方法 | 路径 | 用途 | 关键响应字段 / 错误 |
|---|---|---|---|
| GET | `/prompt-board/canvas/boot` | 画布页启动信息 | `ok`、`comfyUrl`、`comfyOk`、`comfy:{ok,url,error?}`、`catalogVersion`、`templates:[{id,family,label,negativeSupport,defaults}]`、`nodeDescriptions:{节点类型:中文简介}`、`nodeCategories:{分类:中文标签}`、`env`（宿主 env-probe 结果，可为 null）、`queue`（队列快照） |
| GET | `/prompt-board/canvas/models`（`?refresh=1` 强制刷新） | 底模家族 / LoRA / 采样器 / 调度器清单 | `ok`、`source`（`live` / `cache` / `seed`）、`fetchedAt`、`offline`、`catalogVersion`、`families[]`（含 `models[{name,available}]`、`templates[]`）、`loras[{name,file,folder,family,label,compat,note?,desc?}]`、`samplers[]`、`schedulers[]`、`nodeDescriptions`；失败 `500 models_failed` |
| GET | `/prompt-board/canvas/object-info`（`?refresh=1` 强制刷新） | ComfyUI 节点库（全功能画布用） | `ok`、`objectInfo`、`source`、`fetchedAt`、`offline`；离线但有旧缓存 → `200` + `offline:true`；无任何缓存 → `503 comfy_offline`；内部失败 `500 object_info_failed` |
| GET | `/prompt-board/canvas/workflows` | 已存工作流摘要列表 | `ok`、`workflows:[{id,name,format,baseModel,disabled,exists,warnings[]}]` |
| GET | `/prompt-board/canvas/workflow?id=<id>`（前缀路由） | 读某条已存工作流完整 JSON | `ok`、`workflow:{id,name,format,data,fileMtime}`；缺 id `400 missing_workflow_id`；找不到 `404 workflow_not_found`；文件读不到 `404 workflow_file_missing` |
| GET | `/prompt-board/canvas/starter`（`?family=<家族>&prompt=<可选正向词>`） | 生成一条可直接运行的文生图启动工作流（API prompt） | `ok`、`family`（默认 `krea2`，否则第一个家族）、`templateId`、`label`、`api`、`warnings[]`；未知家族 `404 unknown_family`；catalog 缺失 `500 starter_unavailable` |
| GET | `/prompt-board/canvas/quick-template?id=<工作流 id>` | 快捷画布「工作流模式」：分析一条已存工作流，返回可编辑字段与当前值 | `ok`、`id`、`name`、`label`、`kind`、`baseModel`、`family`、`notes[]`、`supports{prompt,negative,seed,steps,cfg,size,prefix,lora,model,sampler,scheduler,denoise}`、`values{prompt,sampler,refs[],loras[],model{current,nodeId,key,options[]},prefix}`、`warnings[]`；缺 id `400 missing_workflow_id`；找不到 `404 workflow_not_found`；UI 格式 `400 workflow_ui_format`；文件缺失 `404 workflow_file_missing` |
| POST | `/prompt-board/canvas/convert` | 把前端节点图（UI 格式）转成 API prompt（导出 API JSON 用） | 请求 `{graph}`；`ok`、`api`、`warnings[]`；缺图 `400 missing_graph`、转换失败 `400 convert_failed`、请求体上限默认 `maxBodyBytes` |
| POST | `/prompt-board/canvas/run` | 提交任务入队（用户/agent 共用） | 请求 `{source?, mode?, state?, graph?, label?}`；`ok`、`job:{jobId,status,position?,source,label}`、`warnings[]`、`queue`；`mode` 缺省时有 `state` 按 quick、有 `graph` 按 full；请求体上限 8 MiB |
| GET | `/prompt-board/canvas/queue` | 读队列快照 | `ok` + 快照：`updatedAt`、`comfyUrl`、`running`、`pending[]`、`recent[]`（running/recent 项带 `images` 与 `media`）、`counts:{queued,agentQueued,userQueued}`、`waitingExternal`、`fairness:{maxAgentBurst,consecutiveAgent}`、`lastError?` |
| POST | `/prompt-board/canvas/cancel` | 取消任务 | 请求 `{jobId}`；`ok`、`canceled:true`、`job`、`queue`；失败 `400 missing_job_id` / `404 unknown_job` / `409 not_running` / `502 cancel_unsupported` / `500 cancel_failed` |

`running` 快照：`{jobId, source, label, status, promptId, createdAt, startedAt, progress, images, media, warnings?}`；`pending` 项：`{jobId, source, label, position, createdAt, warnings?}`；`recent` 项：`{jobId, source, label, status, promptId, images, media, createdAt, startedAt, finishedAt, error?, errorCode?, meta?, warnings?}`。`media` 每项为 `{kind:"image"|"video"|"audio"|"model3d", filename, subfolder, type}`；`images` 是其中 `kind:"image"` 的子集（旧代码/旧快照仍可只读 `images`）。

旧的 22 条路由（`index.js` 15 条 + `lib/refimage.js` 7 条）路径与行为均未改动；加上画布 11 条，插件现在共注册 **33 条**路由。

---

## 6. 数据来源与离线行为

> **画布复用旧画板的基础设施，不另起一套。** 它和提示词画板是同一个插件（`dsh-prompt-board`），
> 下面这些能力全部来自旧画板已有模块，画布只是调用：
>
> | 能力 | 旧插件的实现 | 画布怎么用 |
> |---|---|---|
> | ComfyUI 端口自动发现 | `lib/comfy-discover.js` + `comfyAlive()`（配置地址不通时扫本机监听端口，命中就改运行时 `CFG.comfyUrl`，不写回配置；失败 15 秒负缓存） | `/canvas/boot` 调 `comfyAlive()`，前端状态条显示真实地址与「端口自动发现」标记；`/canvas/run` 入队前强制探一次，保证和旧画板看的是同一个 ComfyUI |
> | 工作流目录实时扫描 | `lib/sync.js`（文件监听 + `lib/scan-workflows.js`，成功才写 `stateDir/workflows.json`） | `/canvas/workflows` 先催 `SYNCER.refresh()` 再读索引——往目录里新丢的 JSON 不用重启就能出现在「已存工作流」里 |
> | 环境探测 | `lib/env-probe.js`（`/system_stats` 版本/显存 + 各模型目录是否就位 + hints） | `/canvas/boot` 返回 `env` 字段（`skipModels:true`，模型清单画布自己有），30 秒缓存；`level:"error"` 的 hint 在页面顶部提示 |
> | 词库 | `/prompt-board/library` | 画布「词库」页直接读它，不复制一份 |
> | 参考图上传 | `/prompt-board/ref-import`（`source:"upload"`，dataUrl → 写进 ComfyUI `input/`，32MB 上限，png/jpg/webp 文件头校验） | `LoadImage` 节点上的「上传」按钮；传完把文件名写回节点控件 |
> | 参考图选图 | `/prompt-board/poses` + `/prompt-board/pose-img`（姿势库，分类/分页）、`/prompt-board/attachments` + `/prompt-board/attachment-img`（对话附件）、`/prompt-board/refs` + `/prompt-board/ref-img`（ComfyUI input 目录）；姿势/附件选择走 `/prompt-board/ref-import` | 快捷画布工作流参考图槽位与全功能画布 `LoadImage` 的「选图」共用同一套三来源选择器与旧画板角色判据（姿势图→默认姿势库），不另起一套参考图库 |
> | 出图/媒体代理 | `/prompt-board/img?filename=&subfolder=&type=` | 画布所有图片/视频/音频/3D 预览都走它（含 `type=output`）：透传 Range（视频/音频可拖进度），content-type 优先用 ComfyUI `/view` 的，缺失或泛型时按扩展名兜底（mp4/webm/flac/glb 等），206 原样带 `content-range`/`accept-ranges` |
> | 进度跟踪 | `lib/progress-tracker`（WS + `/history` 兜底） | 队列的 `progress` 字段来自它；画布只做百分比渲染 |
> | 节点 / LoRA 简介 | 随包 `data/canvas-descriptions.json`（1039 节点中文简介 + 224 分类中文标签 + 53 LoRA 简介；`stateDir/canvas-descriptions.json` 可整份覆盖） | Host 的 `/canvas/models` 给每枚 LoRA 挂 `desc`、`/canvas/boot` 返回 `nodeDescriptions` / `nodeCategories`；前端节点卡片、节点库、LoRA 页与快捷画布 LoRA 卡片显示 |
>
> 所以画布**没有**自己的端口扫描、工作流扫描、模型目录探测、图片服务。这些都只有一份实现。

### 6.1 节点库 `/object_info`

| 行为 | 细节 |
|---|---|
| 数据来源 | 实时 `GET {comfyUrl}/object_info`（超时 15 秒） |
| 内存缓存 | 30 秒 TTL；并发请求 in-flight 去重；`?refresh=1` 或前端「刷新」绕过缓存 |
| 磁盘缓存 | 成功抓取后写 `stateDir/canvas-object-info.json`（`{fetchedAt, objectInfo}`，tmp + rename） |
| 失败降级顺序 | 内存旧值 → 磁盘缓存 → 无缓存。用旧缓存时返回 `ok:false` + `source:"cache"` + `offline:true`，路由层转成 `200 { ok:true, offline:true, objectInfo }`；**无任何缓存时 `/canvas/object-info` 回 `503 comfy_offline`** |
| 用途 | 全功能画布的节点定义（控件、端口、类型）、快捷画布的模型/LoRA/采样器清单、全功能运行/转换时的 `uiToApi` |

### 6.2 模型清单 `/canvas/models`

返回的 `source` 三种值：

| source | 含义 | 界面表现 |
|---|---|---|
| `live` | 刚从 `/object_info` 抓取 | 底模页标签「实时」+ 更新时间 |
| `cache` | 用了 30 秒内的内存缓存（ComfyUI 在线时）或内存/磁盘里的旧 `/object_info`（ComfyUI 离线，`offline: true`） | 标签「缓存」；离线时另显示「ComfyUI 未连接（显示上次缓存清单）」 |
| `seed` | 完全没有 `/object_info`，按随包 catalog 生成 | 标签「种子清单」；LoRA 的 `name` 是 `文件夹/文件名`，**只能展示、不能运行** |

- 在线时：底模可选性（`available`）与 LoRA 列表都以 `/object_info` 为准；catalog 只提供「谁属于哪个家族」的映射与兜底模型名。
- `source` 只说明本次是否真的去抓了 `/object_info`；ComfyUI 连不连得上要看 `offline` 字段。
- 采样器 / 调度器：在线取 `KSampler` 的 `sampler_name` / `scheduler` 选项；离线用 catalog 的 `samplersFallback`（`euler`、`euler_ancestral`、`er_sde`、`dpmpp_2m`、`dpmpp_2m_sde`、`ddim`）与 `schedulersFallback`（`simple`、`normal`、`beta`、`karras`）。
- `getModels` 永不抛错：即使 ComfyUI 离线也返回 `200 ok:true` + `source: "seed"|"cache"`；模型清单里没有任何可用家族时页面显示「没有可用的底模家族」。

### 6.3 catalog：`data/canvas-catalog.json`

- 随包种子，字段：`version`、`verifiedAt`、`families`（4 个家族：id / label / loader / models / clip / clipType / vae / negative）、`loraGroups`（4 组 53 枚）、`loraOverrides`（人工校正，目前把 `qwen_MCNL_v1.0.safetensors` 归到 `qwen-image-2.1`）、`samplersFallback`、`schedulersFallback`。
- 用户覆盖：把同名文件放到 **`stateDir/canvas-catalog.json`** 即可**整份替换**随包种子（适合加自己的模型/LoRA 分组）；覆盖文件损坏或不是对象时回退随包种子并记 warn。
- 现场清单（2026-12-20 核对自本机 `D:/ComfyUI/ComfyUI_windows_portable/ComfyUI/models`）：4 个家族（模型文件见 §2.1）、有效 LoRA 53 枚（Krea2 16 / MOSS 6 / Qwen-Image 19 / SD15 12，按兼容家族归属 Qwen-Image 20 / Krea2 16 / MOSS 6 / SD15 11）。catalog 的 `version` 会出现在 `/canvas/boot` 的 `catalogVersion` 与 `/canvas/models` 的 `catalogVersion` 里；catalog 在服务启动后缓存，**改完需重载插件（或重启 DSH）生效**，只刷新页面不一定读到新内容。

### 6.4 离线时各块的表现

| 页面区域 | ComfyUI 离线时 |
|---|---|
| 顶栏状态灯 | 红点 +「ComfyUI 未连接」 |
| 底模 / LoRA / 采样器 | 有旧缓存 → 列出缓存并标「缓存」；无缓存 → 列出 catalog 种子并标「种子清单」（LoRA 种子 `name` 不能运行） |
| 节点库（全功能） | 有旧缓存 → 正常列出、可编辑；无缓存 → `503 comfy_offline`，节点库页显示错误 +「重试」，画布里已有/导入的节点按「未知节点」只读展示 |
| 已存工作流 | 不依赖 ComfyUI（读 `workflows.json` 与磁盘文件），照常列出、载入、编辑、导出 |
| 点「运行」 | `/canvas/run` 不先探活，条件满足就**照常入队**（`ok:true`）：快捷模式按当前 state + 模板生成；全功能模式仍会先取一次 `/object_info`，失败则拿空节点库转换（结果可能不完整，甚至 `convert_failed` / `empty_graph`）。入队后调度器发现连不上 ComfyUI 就把任务留在 queued 并记 `lastError`，队列条显示「队列错误：连不上 ComfyUI…」；ComfyUI 启动后自动派发（前提是清单/节点库也在线刷新过） |

---

## 7. 配置

### 7.1 新增：`maxAgentBurst`

| 项 | 说明 |
|---|---|
| 字段 | `maxAgentBurst`，非负整数，**默认 `3`** |
| 作用 | 公平上限：有用户任务等待时，连续派发多少个 agent 任务后放 1 个用户任务（见 §4.2）；`0` = 有用户等待时始终优先用户 |
| 读取位置 | `lib/canvas-routes.js` 的 `resolveBurst()`，直接从插件 `config` 读 |
| 优先级 | `config.maxAgentBurst` > 环境变量 `PROMPT_BOARD_MAX_AGENT_BURST` > 默认 `3`（非法/负数/空串忽略，落到下一级） |

```yaml
- insert:
    - id: dsh-prompt-board
      name: dsh-prompt-board
      config:
        enabled: true
        comfyUrl: http://127.0.0.1:8188
        maxAgentBurst: 3
```

### 7.2 其余配置

沿用旧画板：`comfyUrl`（画布的 ComfyUI 地址、模型/节点库抓取、队列提交、`/canvas/boot` 返回的 `comfyUrl` 都来自它）、`workflowDirs`（画布不直接用它；已存工作流走 `workflows.json` 索引）等，其余字段见 [`README.md`](../README.md#配置)。环境变量 `PROMPT_BOARD_COMFY_URL` 等照旧生效。

**改配置后需要重载插件（插件页关/开）或重启 DSH**：`comfyUrl` 等在原插件启动时解析，`maxAgentBurst` 在画布服务创建时读取；环境变量随 DSH 进程，改后必须重启 DSH。

---

## 8. 启用 / 升级生效

### 8.1 生效步骤

本版在 Host 侧新增了 11 条路由（以及 `client.js` 里的左侧栏入口与主区页面注册），**只刷新页面不会出现画布**：

1. 更新插件源码 / 包到 **0.6.0**（本机：`profile` 的 `profiles/desktop/node_modules/dsh-prompt-board` 是指向 `D:\dsh-plugins-src\dsh-prompt-board` 的符号链接，改 L4 源码即是更新已装版本；其他机器按 README 的安装方式更新）。
2. **重载插件**：在 Plugins（插件）面板把 `dsh-prompt-board` **关掉再打开**；或者直接**重启 DSH**。
3. **刷新页面**。
4. 左侧栏出现「画布」行；点开是主区页面。旧画板的 3 个入口、浮层、22 条路由不受影响。

> 如果没重载插件就刷新页面：页面里只有旧画板的代码，看不到「画布」；若前端已是新版而 Host 还没重载，画布路由会 404，页面提示「接口不存在：宿主版本可能太旧，还没挂载画布路由」。

> **画布挂载失败不会拖垮旧画板。** `index.js` 用动态 `import()` 加载 `lib/canvas-routes.js`：这个模块自身出错（文件缺失、语法问题、依赖导入失败）只会让画布路由缺席，旧画板的 22 条路由与 3 个前端入口照常工作，宿主日志里留一条 `prompt-board 画布模块加载失败（旧画板不受影响）：…` 的警告。看到这条警告就说明画布没起来，旧功能是好的。

### 8.2 数据放在哪

| 数据 | 位置 |
|---|---|
| 队列状态 | `stateDir/canvas-queue.json` |
| 节点库缓存 | `stateDir/canvas-object-info.json` |
| 用户 catalog 覆盖（可选） | `stateDir/canvas-catalog.json` |
| 已存工作流索引（画布读取） | 优先 `stateDir/workflows.json`，没有则读随包 `data/workflows.json` |
| 词库 | 旧画板词库（`GET /prompt-board/library`，用户态 `userDir/library.json`；首次使用从随包 `data/library.json` 播种） |
| 画布页面状态 | 浏览器 `localStorage` 的 `pb.canvas.v1.<标签 id>`（每个标签一份；标签 id 在 `sessionStorage` 的 `pb.canvas.tab.v1`；不在磁盘上） |
| 最近提示历史 | 浏览器 `localStorage` 的 `pb.canvas.notices.v1`（最近 20 条，跨标签页/跨会话共享，不在磁盘上） |

`stateDir` 的取值按 `lib/storage.js` 的规则：

1. 环境变量 `PROMPT_BOARD_STATE_DIR`（`userDir` 对应 `PROMPT_BOARD_USER_DIR`）；
2. `PROMPT_BOARD_DATA_DIR` 下的 `state/` 与 `user/` 子目录；
3. **作者本机**保留原 L5 落点：`stateDir = D:\DeepSeekHar\_dshstate\prompt-board\`，`userDir = D:\DeepSeekHar\_dshdata\prompt-board\`；
4. 其他机器：`~/.dsh/prompt-board/state` 与 `~/.dsh/prompt-board/user`；
5. 都写不了时退回插件包内 `data/` 兜底（`/prompt-board/boot` 会告警：升级/重装会覆盖个人数据，请设 `PROMPT_BOARD_DATA_DIR` 等环境变量）。

---

## 9. 自检与验证

全部离线可跑（命令里的 `node` 用 PATH 里的 Node ≥ 18 即可；作者机上它在 `D:\DeepSeekHar\node\node.exe`）：

| 命令 | 验证什么 | 预期 |
|---|---|---|
| `node scripts/check-canvas-core.mjs` | `canvas-uiapi` / `canvas-templates` / `canvas-models` + catalog 的离线单测（模板状态→API、UI→API 转换、缓存 TTL/in-flight/降级、catalog 覆盖、与参考工作流全等、长尾控件 AUTOGROW/forceInput/自定义控件、Reroute 透传与 mode 2/4 旁路/静音、悬空引用不变量、**嵌套子图 3 层/输出追溯/字面量/环防护/links 双形态**） | `结果：PASS 40 / FAIL 0`（本机有工作流库与 LoRA 目录时多跑静态一致性断言；没有则 SKIP，不算失败） |
| `node scripts/check-canvas-subgraph.mjs` | 前端子图展开纯函数（从 `client.js` 抽取）：识别、单层/逐层嵌套展开、id 前缀与布局、link 重写、`-10` 来源/widget 字面量、输出经 Reroute/Primitive/mode 2/4 追溯、环防护、空/缺失定义错误码；**展开后图直接 `uiToApi` 与原图等价** | `结果：PASS 7 / FAIL 0` |
| `node scripts/check-canvas-queue.mjs` | 队列离线单测（假 ComfyUI：单飞、agent 优先、同通道 FIFO、公平上限、外部任务避让、取消、持久化恢复、对账、错误码、幽灵任务补偿、等待字段、savedAt/version/progress 校验、混合媒体输出分类/去重/上限/快照/持久化/旧 state 兼容） | `29 passed, 0 failed, 29 total` / `ALL PASS` |
| `node scripts/check-canvas-routes.mjs` | 11 条画布路由的离线集成测试（假 helper + 真实队列模块，ComfyUI 地址指向不可达端口；boot 环境探测参数、工作流路径白名单、starter 启动工作流、节点/LoRA 简介、分类中文名、quick-template） | `RESULT 34 passed, 0 failed` |
| `node scripts/check-canvas-features.mjs` | 新功能边界（简介数据契约、1039 节点全量中文、224 分类全中文、拖放 JSON / 清空画布 / 非 JSON 报错 / 节点库分组 / 连线与控件转输入口 / 提示条 / 最近提示 / 视频·音频·3D 预览（canvasJobMedia、video/audio 元素、GLB 解析、WebGL、无 CDN、i18n 中英）/ **B19 子图识别与展开契约**等源码静态检查、资产工作要求、nodes 简介无 HTML、拖放大小/后缀白名单） | `RESULT 199 passed, 0 failed, 0 warned`（其中 1 项 SKIP：旧画板基线由 lead 另验） |
| `node scripts/check-canvas-quick-wf.mjs` | 快捷画布工作流模式（quick-template 字段与错误码、workflows 摘要增强、真实 `patchWorkflow` 写 prompt/ref/lora/model/seed、run quick + workflowId 入队与拒绝码） | `RESULT 43 passed, 0 failed`（缺工作流库/workflows.json 时 SKIP） |
| `node scripts/check-canvas-workflows.mjs --index` | 全功能画布「已存工作流 → 节点图 → UI 格式 → uiToApi」roundtrip 保真（镜像前端 `canvasApiToGraph` / `canvasBuildUiExport`，与在线或缓存的 object_info 比对） | `RESULT 50 passed, 0 failed`（工作流库 41 条 + 索引里 ComfyUI 目录的 API 条目 9 条；UI 格式跳过；无 object_info 时 SKIP） |
| `node scripts/check-canvas-e2e.mjs` | 真机逐类出图（需要 ComfyUI 8188 + 工作流库：i2i / edit / pose / inpaint / upscale / multistage 各跑一条，经转换后提交，验证出图并报告产物路径） | 全量 `RESULT 6 passed, 0 failed`（约 10 分钟；支持 `--only=tag`、`--timeout=` 默认 600 秒；ComfyUI 离线时 SKIP）。本轮 6 类已用手工 runner 全部真机跑通；脚本自身用 `--only=upscale` 实测 PASS |
| `node scripts/check-canvas-ui.mjs` | 真实浏览器 UI e2e（Playwright-core + Chromium，两个真实标签页）：A/B 标签隔离、刷新后各自状态保留、旧全局 key 迁移一次即删、关 A 开 C 全功能画布为空、「最近提示」跨关标签持久化；不依赖 ComfyUI 出图 | `RESULT 11 passed, 0 failed`（2026-12-20 本机实测；详细用法见下方「UI e2e 脚本用法」；缺凭据/浏览器/页面打不开时 SKIP 退出 0） |
| `node scripts/compat-check.mjs --no-net` | 旧画板兼容层 + 语法 + 包元数据 + 物料（`--no-net` 跳过 ComfyUI 在线探测） | `合计 47 项：PASS 45 / WARN 1 / SKIP 1 — 可以发布` |
| `node scripts/verify.mjs --no-net` | 一条命令跑完全部发布前检查（含 compat-check 全量、构建脚本 `--help`、`guard-workflows`、画布离线自检 `check-canvas-core/subgraph/features`） | `统计 61 项：PASS 59 / FAIL 0 / WARN 1 / SKIP 1`，退出码 0（worktree 里需先补齐被 `.gitignore` 的 `data/workflows.json`，并让 `PROMPT_BOARD_STATE_DIR` 指到有 `workflows.json` 的状态目录；否则 `guard-workflows` 会因缺状态文件报错） |

**UI e2e 脚本用法（可选，不进 `verify.mjs` 默认集）**

需要：正在运行的 DSH Web GUI（页面里已加载带「画布」入口的插件）+ 本机 `playwright-core` 与 Chromium。脚本从环境变量读取会话凭据，**不打印、不落盘**；缺凭据 / 缺浏览器 / 页面打不开（HTTP ≥ 400）时打印 SKIP 并退出 0。不依赖 ComfyUI 在线或出图（节点通过「导入 JSON」的真实文件选择链路添加，不提交运行任务）。

```sh
DSH_SESSION_COOKIE=<本次 DSH Web 会话凭据> node scripts/check-canvas-ui.mjs
DSH_SESSION_COOKIE=<本次 DSH Web 会话凭据> node scripts/check-canvas-ui.mjs --only=tabs
DSH_SESSION_COOKIE=<本次 DSH Web 会话凭据> node scripts/check-canvas-ui.mjs --only=tabs,notices
node scripts/check-canvas-ui.mjs --help
```

| 环境变量 | 缺省 | 说明 |
|---|---|---|
| `DSH_SESSION_COOKIE` | 无（必填） | 写进 `dsh-desktop-session` cookie 的会话凭据；脚本只从环境变量读取，不打印、不写进任何文件；缺失 → SKIP 退出 0 |
| `PROMPT_BOARD_UI_URL` | `http://127.0.0.1:54818` | 运行中的 DSH Web 地址 |
| `PROMPT_BOARD_PLAYWRIGHT_PATH` | `D:/Tools/rea/node_modules/playwright-core` | `playwright-core` 包路径（CommonJS `require` 加载） |
| `PROMPT_BOARD_CHROMIUM_EXE` | `D:/Tools/ms-playwright/chromium-1248/chrome-win64/chrome.exe` | Chromium 可执行文件 |
| `PROMPT_BOARD_UI_ARTIFACTS` | `%TEMP%/pb-ui-e2e-<时间戳>/` | 失败截图目录（只在有 FAIL 时创建，路径会打印） |
| `PROMPT_BOARD_UI_HEADED` | 空（headless） | 设为 `1` 时有头运行，方便观察交互 |

三组（可用 `--only=<组名>` 选择，逗号分隔）：

- `tabs`：同一 browser context 开两个真实标签页 A、B（各自独立 `sessionStorage`）。A 切「全功能画布」并导入节点图（101,102）→ B 的全功能画布仍为空（`[data-pbx-node]` 为 0），B 有独立的标签 id / `localStorage` key；B 自己导入节点（201）不影响 A；A、B 各自刷新后节点仍在、标签 id 不变，且 A 的节点不出现在 B、B 的节点不出现在 A。
- `fresh-tab`：先种一个旧全局 key `pb.canvas.v1`（含标记节点 `LegacyMarker`）→ A 首次点开画布时一次性迁移到自己的 key 且旧 key 被删除 → 点「清空画布」（`window.confirm` 自动接受）清空并导入自己的节点 → 关闭 A，新开标签 C：C 是新的标签 id / 新 key，全功能画布为 0 节点，旧全局 key 不会把旧图复活。
- `notices`：空画布点「清空画布」→ 出现「画布是空的…」`warn` 提示并写入全局 `pb.canvas.notices.v1` → 关掉 A 再开 C，点顶栏「最近提示」仍能看到这条历史。

每组用全新的 browser context（脚本自己的浏览器数据，用完即关），不改用户浏览器数据；输出 `PASS  <组>/<检查> · <说明> (<秒>)` / `FAIL ...`，末尾 `RESULT N passed, M failed`；全过 exit 0，有 FAIL exit 1。

说明：

- 唯一 WARN 是本机允许的：源码里的 `D:\` 硬编码默认值（都可被环境变量覆盖/有存在性门控）；干净机器上的项数会略有不同，**只要没有 FAIL 即通过**。
- 上面是 2026-12-20 在本机实跑的结果；改动代码或数据后请重跑。离线 `check-canvas-*.mjs` 自检脚本会自建临时目录、跑完即删，不修改仓库数据（`check-canvas-e2e.mjs` 需 ComfyUI；默认不搬移产物，留在 ComfyUI 输出目录，只有显式设 `PROMPT_BOARD_E2E_SAVE_DIR` 才额外拷贝）。
- **实验草稿清理（2026-12-20）**：工作流库 `_wfconfig/` 里 106 个实验对照/中间稿（cfg 扫描、A/B 对照、风格中间稿等）已移出并备份到 `D:/vibe-coding/生图/_bak/wfconfig-experiments-20261220-170602/`；库内只保留 README 收录的 41 个编号精选（Krea2/MOSS/Qwen/SAM/通用），状态索引重建为 58 条（41 库内 + 17 外部，0 missing）。清掉后 `guard-workflows` 0 硬错误、`verify` 全绿。
- **真机出图已验证（2026-12-20）**：
  - 内置模板 krea2/t2i 出图 `pbx_canvas_test_00001_.png`（1.6MB）；启动工作流 `GET /canvas/starter` 生成的 krea2 工作流出图 `pbx_starter_00001_.png`（1.1MB）。
  - **全功能画布逐类真机**（API prompt 经 `uiToApi` 同链路、ComfyUI 8188）：`i2i-krea`（Krea2 图生图 62s）、`upscale`（Remacri 4K 16s）、`edit-qwen`（Qwen 编辑 305s）、`pose-qwen`（Qwen 姿势参考 ~350s，轮询超时但图已产出）、`inpaint-qwen`（Qwen 局部重绘 171s）、`3stage-krea`（Krea2 三阶段 90s）——6 类各出 1 张图、0 个非图片输出。产物留在 ComfyUI 输出目录（`krea_i2i_00002_`、`qwen_edit_00004_`、`posekit_photo_00001_`、`qwen_inpaint_00003_`、`DSH/34-upscale-4k_0000*_`、`krea3s_00002_`）。
  - **快捷画布工作流模式真机**（走 Host 服务 + 真实队列 + patchWorkflow）：`34-upscale-remacri`（16s）与 `11-krea-i2i`（62s，含参考图 `photo_ref.png`/提示词/LoRA 权重/seed 修补）均 `status=done` 并拿到图，产物 `34-upscale-4k_0000*_` / `krea_i2i_00003_`（ComfyUI 输出目录）。
- **真机取消在途 + 排队顺序（2026-12-20）**：用真实队列服务 + 真实 ComfyUI 8188 跑了一轮 17 项断言全过：① 提交慢任务 A 运行中，再提交用户 B 与 agent C —— pending 顺序为 **C（agent）在 B（user）前**；② 取消在途 A（`POST /canvas/cancel`）返回 200 `canceled:true`，A 进 recent 且 `status=canceled`，ComfyUI 队列里它的 prompt 确实消失；③ A 取消后自动派发 C（agent 优先），C 跑完才轮到 B，C/B 都正常出图；④ 全程 ComfyUI `queue_running` 始终 ≤1（无并发）；⑤ 取消排队中的 E → 从 pending 移除并进 recent(canceled)；收尾取消在途 D 成功。
- **仍未逐一点验**：视频/音频/3D 输出的真机工作流（队列已把产物汇总到 `media`，出图条/快捷输出已支持视频、音频、`.glb` 3D 预览，但本轮未在真机跑这三类工作流，只做了离线队列单测与前端静态断言）；嵌套子图转换已由合成用例覆盖（`check-canvas-core.mjs` / `check-canvas-subgraph.mjs`），但本次未重扫历史 131 个 UI 工作流，也未在 ComfyUI 原生界面逐一带子图工作流回归。

### 9.1 发版前真机回归清单（约 5 分钟）

静态断言覆盖不到交互手感，每次发版前手动过一遍：

- [ ] **整卡拖动**：拖节点标题/简介/标签能移动；拖输入框、下拉、按钮、端口不移动节点。
- [ ] **拖线到输入圆点**：自连/类型不匹配/成环/源节点已删都有明确中文报错；连线中兼容端口高亮、不兼容变淡。
- [ ] **点击连线**：点一下输出圆点再点输入圆点能连上；点输入行文字也能连；点画布外/Esc 取消；sticky 时虚线跟随鼠标。
- [ ] **控件转输入口**：待命中把线拖到未连线的数值/文本/下拉控件行（或点控件行标签）→ 控件变输入口、原控件置灰。
- [ ] **删线**：点连线任意处一次即删（缩放后也要好点）。
- [ ] **提示**：报错显示在主区底部居中、自动消失、不挤布局；「最近提示」能看历史、复制全部、导出 TXT、清空。
- [ ] **拖 JSON**：从桌面拖 `.json` 能导入；非 JSON 文件给中文报错（列出文件名）；拖入时画布高亮；一次拖入多个文件时其余文件有「已忽略」提示。
- [ ] **清空画布**：点「清空画布」→ 确认框可取消；确认后节点/连线清空、提示「画布已清空」；清空后加节点从 1 开始、再拖同一个 JSON 能重新导入；启动工作流载入中不会清空；运行中的任务不被取消。
- [ ] **断网/宿主重启**：点运行/刷新工作流/取消出现「连不上宿主」中文提示；「最近提示」里有记录。
- [ ] **出图库用作参考图**：选一张出图 → 提示正在导入 → 目标 `LoadImage.image` 变成 `ref_*.png` 且 input 目录有该文件。
- [ ] **媒体输出预览**：跑视频节点（PreviewVideo/SaveVideo/VHS_VideoCombine）、音频节点、3D 节点（SaveGLB）各一次 → 底部出图条与快捷画布⑤出现 `<video controls>` / `<audio controls>` / 3D 文件卡片；每项带类型标签，计数文案是「个输出」而不是「张图」；视频/音频能播放且可拖进度（`/prompt-board/img` 返回正确 content-type，支持 Range 时回 206）。
- [ ] **3D 预览**：点 `.glb` 卡片打开弹层 → 拖动旋转、滚轮缩放正常；点 `×` / 按 Esc / 点遮罩均可关闭且不阻塞出图条；`.obj/.fbx/.stl` 或损坏 `.glb` 显示「暂不支持预览」/「模型解析失败」+ 文件名 + 下载链接，控制台无未捕获异常。
- [ ] **旧快照兼容**：用 Playwright `page.route("**/prompt-board/canvas/queue", ...)` 返回只有 `recent[].images`、没有 `media` 的伪造快照 → 出图条仍按图片显示；再返回含 `media`（image/video/audio/model3d）的快照 → 四类元素都渲染。
- [ ] **撤销/重做**：加节点 → Ctrl+Z 撤销 → Ctrl+Y 重做；顶栏 `↶/↷` 同效；在输入框里按 Ctrl+Z 用的是浏览器自带撤销（不会撤销整张图）；载入工作流后 Ctrl+Z 能回到上一张图。
- [ ] **框选 / 多选**：空白左键拖动拉出虚线框 → 松手选中与框相交的节点（蓝色描边、顶栏出现「已选 N 个」）；单击空白清空；Ctrl/Shift+点击节点切换选中且不拖动；拖动选择集内节点整组移动，Ctrl+Z 一步回原位；Delete/Backspace 删除所选（一次撤销可恢复，输入框里按 Delete 不误删节点）；顶栏「删除所选」「取消选择」按钮可用；空格+左键拖动或中键拖动平移，滚轮缩放不变；待命连线中空白拖动不触发框选。
- [ ] **节点模式/改名/改色**：点标题栏 `●` 循环出静音/旁路/正常，运行后查看是否带 warning；双击标题改名；点 `◐` 换色；导出的工作流里 `title` 是改过的显示名但不影响出图。
- [ ] **子图展开**：导入一份含 `definitions.subgraphs` 的 UI JSON → 子图实例卡片显示子图名/类型与「展开子图」按钮；点展开后实例消失、出现带 `实例id/` 前缀的内部节点（标题带子图名前缀、颜色/`data-subgraph="1"`），连线与参数保留；拖动/改参/连线/删除内部节点正常；**Ctrl+Z 一步撤回未展开状态**；有嵌套子图时可对内部子图实例逐层再点展开；工具栏「展开全部子图」可一次展开；对自引用/循环定义的子图点展开只弹中文告警、不卡死；展开后「导出 API JSON」与未展开直接导出结果语义一致。
- [ ] **多标签隔离**（已由 `node scripts/check-canvas-ui.mjs` 的 `tabs` / `fresh-tab` / `notices` 三组自动覆盖；发版前仍可在真实桌面 WebView 里手点一遍）：同一浏览器开两个画布标签，A 加节点，B 看自己的图；刷新各自状态还在；「最近提示」关标签再开仍能看到历史。

---

## 10. 已知限制与后续可做

**当前版本未支持 / 未做**：

- **全功能画布是 MVP**，边界见 §3.5：已支持节点旁路/静音（mode 2/4）、撤销/重做、节点改名/改色、框选/多选与批量拖动/删除、子图逐层展开与「展开全部子图」；仍未支持节点分组框、Note 便签、节点尺寸调整。纯 UI 节点（Reroute / Primitive / Note 等）不在画布上单独落节点，转 API 时由 Host 按同一口径处理。`LoadImage` 上传已支持（走旧插件 `ref-import`）。
- **子图展开的当前边界**：`definitions` 原样保留，画布上按实例逐层展开（单节点按钮或工具栏「展开全部子图」），展开后的内部节点可自由编辑；展开采用与 Host `uiToApi` 相同的追溯口径（Reroute / Primitive 字面量 / mode 2 静音 / mode 4 旁路 / 嵌套实例输出），但**不支持**在画布上新建/编辑子图定义本体、把展开结果合并回 `definitions`，也没有专门承诺 ComfyUI 原生界面能直接打开展开后的画布本体（导出 UI JSON 仍保留 `definitions`，由 Host/ComfyUI 展开）。视频类与依赖官方前端私有控件的长尾扩展节点未专门验证。
- **媒体预览的已知限制**：3D 预览只支持 `.glb`（glTF 2.0 二进制；POSITION/NORMAL/indices、node matrix/TRS；不支持贴图/材质/动画/蒙皮/Draco/meshopt），`.gltf` 外部资源与 `.obj/.fbx/.stl/.ply/.usd` 等降级为下载链接；单任务 `media` 上限 64 条，GLB 预览上限 24 万顶点/25 万三角形（超出显示解析失败，不崩）；媒体分类靠已知输出键 + 扩展名 + `animated` + `format`，无法识别的未知扩展名会被丢弃。资产工作栏（旧 `/prompt-board/live` 数据源）仍只列 `images`，视频/音频/3D 只在画布出图条与快捷画布⑤预览。
- **旧画板按钮不进队列**：旧 `/prompt-board/run` 保持直连；旧画板提交的任务以及 agent 直连 8188、ComfyUI 网页端提交的任务都只被当作「外部任务」避让，不受 agent 优先/公平上限约束。旧画板浮层仍只能提交 API 格式工作流，画布不受此限（UI 格式可载入编辑、转换再运行）。
- **没有注册 DSH 工具/命令**：agent 提交走 `POST /prompt-board/canvas/run`（`source:"agent"`）；计划里的 `canvas_run` 工具、模板/预设管理（`preset` 路由）**当前版本未支持**。
- **快捷画布**：内置模板仍只有 4 个家族文生图；但「工作流库」模式已覆盖全部已存 API 工作流（i2i / 编辑 / 局部重绘 / 放大 / 姿势 / 多阶段），支持参考图槽位选图/上传、提示词/采样参数/尺寸/前缀/LoRA 权重/同家族底模/采样器/降噪。**不能**在快捷模式里新增/删除节点、改连线、换节点类型或换 LoRA 文件（要改结构用全功能画布）；UI 格式工作流不进快捷选择器。
- **嵌套子图悬空引用已修复（2026-12-20）**：已修复 131 个 UI 工作流扫描中 11 个悬空实例的根因——① 内层实例输入来源（同层普通节点/兄弟子图实例）漏加当前层前缀；② 子图输出映射直接拼接原始 `origin_id`，未经 `resolveOrigin` 追溯 Reroute / Primitive 字面量 / mode 2 / mode 4 / 嵌套实例输出；③ 子图实例自身 mode 2/4 的下游透传与告警；④ 定义 A→B→A / 自引用无限递归；⑤ 多层 `-10` portMap、实例 widget 字面量覆盖、links 对象/数组双形态、字符串节点 id、嵌套 `a/b::0` 键改写与全层级引用改写。以上均由 `scripts/check-canvas-core.mjs`（Host 合成用例）与 `scripts/check-canvas-subgraph.mjs`（前端展开纯函数 + Host 等价性）覆盖；`scripts/ui2api.mjs` 已改为直接 import `lib/canvas-uiapi.js`，不再维护第二套转换逻辑。**未重扫历史 131 个工作流**；若仍遇到未覆盖的第三方工作流形态，请用 ComfyUI 原生界面确认。
- **发布状态**：0.4.0（2026-12-20，画布首发）→ 0.4.1 节点库分类分组 → 0.4.2 连线手感 → 0.4.3 交互与报错体验（整卡拖动、连线点删、悬浮提示+最近提示/导出 TXT、错误审计补齐）→ **0.5.0**：控件可拖线变输入口、一键清空画布、拖入非 JSON 明确报错、多 agent 审查修掉的边界问题（清空后重复拖入/子图残留/在途竞态等）→ **0.6.0**：撤销/重做、节点静音/旁路、改名/改色、多标签隔离、框选/多选与批量拖动/删除、子图实例可视化逐层展开与 Host 嵌套子图递归修复、视频/音频/3D（.glb）输出预览、真实两标签 UI e2e 脚本 → **0.6.1**：修复负向词被标成单选（负向·手部 / 负向·解剖崩坏一次只能点进一个）的问题，负向分组在前端/读盘/构建三处统一强制可叠加 → **0.6.2**：负向提示词框新增「全部负向词·无 NSFW / 含 NSFW」一键添加（只追加不覆盖、按英文词去重、旧画板与快捷画布都支持）→ **0.6.3**：本机未检测到 NSFW 模型时，旧画板与画布（快捷负向框、词库侧栏）的敏感词相关选项统一置灰禁用 → **0.6.4**：全功能画布工具栏新增「底色：跟随主题 / 白 / 黑」（黑白两档在画布内覆写主题令牌，节点/输入框/连线/文字/网格统一高对比，按标签页持久化；黑底下主按钮用深色字、网格提亮）→ **0.6.5**：画布按自身容器宽度（< 900px，ResizeObserver）自适应，右侧栏收成浮层抽屉（宽 min(300px, 80%)，带遮罩、顶栏「面板」开关与 ×），抽屉展开时工具栏右侧留出抽屉宽度，不再遮挡导出/适应视图/底色等按钮。均已发布 npm/GitHub；已装用户需重载插件生效（见 §8）。
- **Windows 桌面版内嵌 ComfyUI 未做**：顶栏「在 ComfyUI 打开」只是新标签打开 `comfyUrl`，不内嵌 iframe。
- **画布状态按标签页隔离**（见 §3.1）：`sessionStorage` 记录标签 id，`localStorage` 按 id 分开存（旧全局 `pb.canvas.v1` 会迁移一次后删除）；关闭标签页后该标签的状态不再复用，但会留下自己的 `pb.canvas.v1.<标签 id>` 键且不会自动清理（`localStorage` 会持久保留，数量多了只占少量空间，不影响新标签——新标签用新 id 读自己的空 key）。**选择集不持久化**，只存在当前画布会话内存中，刷新/切换后清空。
- **队列状态单 Host 进程**：队列在 Host 进程内存 + 单份 `canvas-queue.json`；不要同时起两个 DSH 实例共用同一 `stateDir`（未验证，可能互相覆盖）。
- **全功能转换依赖 `/object_info`**：节点库来自缓存/不可用时的转换可能不完整（会带 warning）；未知节点、动态控件与私有控件可能缺参数，遇到请在 ComfyUI 原生界面处理或补齐节点库后重试。
- **离线时不能真出图**：`/canvas/run` 会先入队，但没 ComfyUI 就一直排队；离线种子清单里的 LoRA 名称仅展示、不能运行。

**后续可做（按需排期）**：节点分组框/Note 便签、节点尺寸调整、LoadImage 上传后的节点内预览、子图创建/定义编辑与展开合并、模板/预设、agent 工具入口、旧画板接入队列（需旭明确同意后改旧行为）、Windows 桌面版内嵌 ComfyUI。（框选/多选、节点旁路/静音、撤销/重做、改名改色、子图逐层展开、视频/音频/3D 预览、未连线控件转输入口、最近提示复制全部/导出 TXT 已在 §3.1 支持。）

---

## 11. 文件地图

| 文件 | 变更 | 作用 |
|---|---|---|
| `lib/canvas-routes.js` | 新增 | 画布 Host 服务：11 条 `/prompt-board/canvas/*` 路由、错误码映射、请求体校验；快捷画布工作流模式（quick-template + run quick workflowId） |
| `lib/canvas-quick-wf.js` | 新增 | 快捷画布工作流模式纯函数：工作流分类 `classifyKind`、主模型/采样节点定位、`analyzeWorkflow`（quick-template 描述）、`planWorkflowRun`（运行 payload 与 overrides 计划） |
| `lib/canvas-queue.js` | 新增 | 共享队列调度器（单飞、agent 优先、公平上限、外部避让、取消、持久化、启动对账） |
| `lib/canvas-templates.js` | 新增 | 4 个家族模板 `state → API prompt`、默认参数、参数 clamp |
| `lib/canvas-models.js` | 新增 | catalog 加载/用户覆盖、`/object_info` 内存+磁盘缓存与降级、`/canvas/models` 汇总 |
| `lib/canvas-uiapi.js` | 新增 | 纯函数 UI 格式工作流 → API prompt（唯一转换实现，`scripts/ui2api.mjs` 直接复用：嵌套子图逐层展开、实例前缀、`-10`/`-20` 映射、`resolveOrigin` 追溯 Reroute / Primitive 字面量 / mode 2 / mode 4 / 嵌套实例输出、定义成环防护、widget 对齐、UI_ONLY 跳过、悬空引用消除）。`scripts/ui2api.mjs` 不再自带第二套转换逻辑 |
| `data/canvas-catalog.json` | 新增 | 随包 catalog：4 家族、53 枚 LoRA 分组与兼容归属、`loraOverrides`、采样器/调度器离线兜底 |
| `data/canvas-descriptions.json` | 新增 | 节点中文简介（1039 个节点类型全覆盖）+ 224 个分类中文标签 + LoRA 一句话简介（53 枚，实测/文件名推断标注） |
| `scripts/check-canvas-core.mjs` | 新增 | 画布核心库 + catalog 离线自检（40 PASS；含长尾控件、悬空引用、嵌套子图 3 层/环/字面量输出/links 双形态） |
| `scripts/check-canvas-subgraph.mjs` | 新增 | 前端子图展开纯函数离线自检（从 `client.js` 抽 PBX-SUBGRAPH-PURE 段；7 PASS，含展开后图直接 `uiToApi` 与原图等价） |
| `scripts/check-canvas-queue.mjs` | 新增 | 队列离线自检（29 PASS；含混合媒体分类/去重/上限/恢复） |
| `scripts/check-canvas-routes.mjs` | 新增 | 11 条路由离线集成自检（34 PASS） |
| `scripts/check-canvas-features.mjs` | 新增 | 新功能边界自检（199 PASS；含视频/音频/3D 预览、B19 子图识别/展开、B17 框选/多选静态契约） |
| `scripts/check-canvas-quick-wf.mjs` | 新增 | 快捷画布工作流模式离线自检（43 PASS） |
| `scripts/check-canvas-workflows.mjs` | 新增 | 已存工作流转换 roundtrip 回归（`--index` 156 PASS；`apiToGraph`/`buildUiExport`/`canonicalize` 可复用） |
| `scripts/check-canvas-e2e.mjs` | 新增 | 全功能画布逐类真机出图 e2e（需 ComfyUI + 工作流库，6 类工作流；`--only=` 可选） |
| `scripts/check-canvas-ui.mjs` | 新增 | 真实浏览器两标签 UI e2e（标签隔离 / 刷新持久 / 关标签重开 / 最近提示持久化；Playwright + Chromium，手动/CI 可选，不进 verify 默认集；缺凭据/浏览器/页面时 SKIP） |
| `docs/CANVAS.md` | 新增 | 本文 |
| `client.js` | **追加** | 画布组件（`CanvasPage` / 快捷画布（含工作流库模式、参考图卡片）/ 全功能画布 / 资产栏 / 侧栏面板 / 队列条 / 混合媒体列表与手写 GLB+WebGL 3D 预览弹层）、`pbx-` 前缀 CSS、`prompt-canvas` locale、错误码文案 `CANVAS_ERR_TEXT`；`apply` 末尾注册 `sidebar.panellist`（order 2）与 `main`（key `prompt-board-canvas`）。旧画板代码未改 |
| `index.js` | **追加** | `patchWorkflow` 加 export 并注入 canvas helper；`apply` 末尾新增 `ctx.effect` 调 `createCanvasService({ rawConfig, stateDir, pluginDir, helper, logger })` 并注册 11 条路由；旧 `routeSpecs` 与旧路由不动 |
| `package.json` | 修改 | `version` → `0.6.0`；`files` 增加 `data/canvas-catalog.json`、`data/canvas-descriptions.json`（`lib`/`scripts`/`docs` 整目录本就包含） |
| `README.md` | 修改 | 增加「画布（v0.6.0）」小节、更新路由数与相关说明 |

---

## 12. 常见问题（FAQ）

| 症状 | 原因 / 怎么办 |
|---|---|
| 左侧栏没有「画布」 | 插件还没重载（本版新增了 Host 路由）。插件页关/开 `dsh-prompt-board` 或重启 DSH，再刷新页面 |
| 画布页提示「接口不存在：宿主版本可能太旧」 | 前端已是新版、Host 未重载；同上 |
| 页面顶部/队列条说连不上 ComfyUI | 启动 ComfyUI，确认 `http://127.0.0.1:8188/system_stats` 能打开；端口改过就改配置 `comfyUrl` 并重载插件/重启。离线时可用缓存清单，但不能真出图 |
| 点了运行一直排队，队列条显示「外部任务占用中」 | 当前 ComfyUI `/queue` 里有别的任务（旧画板、agent 直连、ComfyUI 网页端）。调度器等它结束才会派发；要优先就取消或等它跑完 |
| 点运行提示「队列已满」 | 等待队列已有 20 个任务；等跑完一些或先取消 |
| LoRA 标签是「种子清单」，名字像 `SD15/xxx` | 当前离线、按 catalog 生成的种子清单：LoRA `name` 只是展示，不能运行。启动 ComfyUI 后在底模页点「刷新」，拿到实时清单再选 |
| LoRA 标「待确认」/「未归类」 | 这是实时 `/object_info` 里有、但随包 catalog 未收录的 LoRA：能选，但兼容性未确认；可在 `stateDir/canvas-catalog.json` 里补进分组 |
| 选了 SD15 的 LoRA 没效果 | SD1.5 模板不挂 LoRA（CheckpointLoaderSimple 链），提交时会被忽略并回 warning |
| 负向框填了没效果 / 负向框不见了 | 当前模板（MOSS-Image / Krea2 turbo）未接负向；或工作流负向接到了单输出编码节点。工作流模式下 `cfg=1` 时会隐藏负向框并显示「cfg=1：负向提示词不生效」，把 CFG 调到 >1 后自动恢复；换 Qwen-Image-2.1 / SD1.5 模板或带独立负向槽的工作流 |
| 全功能画布运行报 `convert_failed` / 节点只读带「!」 | 节点库没加载或节点类型不在当前 `/object_info` 里；启动 ComfyUI 后点节点库「重试」。Reroute / PrimitiveNode / Note 这类只读节点由 Host 转换处理，不影响运行 |
| 取消运行中的任务报「版本过旧 / 取消不了」 | ComfyUI 不支持 `/api/jobs/{id}/cancel`（`cancel_unsupported`）；去 ComfyUI 界面手动停止 |
| 全功能画布点词库没反应 | 词条写入的是**快捷画布**的正/负向框；切回「快捷画布」就能看到 |
| 刷新/重启后画布上的图或参数丢了 | 画布状态存浏览器 `localStorage`（当前标签的 `pb.canvas.v1.<标签 id>`，标签 id 在 `sessionStorage` 的 `pb.canvas.tab.v1`）；换标签页/换浏览器、清站点数据、无痕窗口会看不到别的标签的图。全功能画布的图请用「导出工作流」存成文件 |
| 重启 DSH 后队列里的任务状态变了 | 队列会与 ComfyUI `/queue`、`/history` 对账：已完成入 recent，找不到的标「任务丢失」`job_lost` |

---

*本文按 `dsh-prompt-board` 0.6.0 源码（`lib/canvas-*.js`、`index.js`、`client.js` 画布追加区、`scripts/check-canvas-*.mjs`、`package.json`）与 `data/canvas-catalog.json` 核对，实跑自检日期 2026-12-20。*
