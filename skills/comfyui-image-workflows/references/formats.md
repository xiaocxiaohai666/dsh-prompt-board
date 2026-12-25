## 2. 工作流两种格式，放错就跑不了

| 格式 | 长相 | 能放哪 |
|---|---|---|
| **UI 格式** | 顶层有 `nodes` 数组 + `links` / `groups` | 只能进界面：侧栏工作流面板、拖进画布、模板库 |
| **API 格式** | 顶层是 `{"1": {"class_type": ..., "inputs": {...}}}`，键为节点 id 字符串 | 只能 `POST /prompt` |

把 API 格式丢进侧栏会抛 `TypeError: e is not iterable`，界面弹「由于重新加载工作流数据出错，加载被中止」——前端要遍历 `definitions`（子图定义），API 格式没有这个字段。反过来，UI 格式直接 POST 给 `/prompt` 会被判 400。

**新工作流必须落盘（硬规矩）**：任何一条新跑通、有新价值的工作流（新底座 / 新链路 / 新节点解法 / 新 LoRA 组合），**当场存成 `工作流库\<底座子目录>\<下一个编号>-<短名>.json`（API 格式），并同步在 `工作流库\README.md` 清单一行 + 踩坑表（如有）**；工作流库按底座分成 `Qwen\` `Krea2\` `MOSS\` `SAM\` `通用\` 五个二级目录，新工作流按主底座放进对应目录；编号取全部子目录里现有最大号 +1，别复用旧号。禁止只跑一次性内联脚本验证完就删脚本走人——2026-12-09 的 beretMixReal / PersonalMix 两条就是这样差点丢了，事后才补存成 18/19 号。**注意：子目录里增删 json 后画板不会实时感知（watcher 只看顶层），需重启 dsh 刷新。**

### 2.1 画板告警：改了工作流文件却不消失（2026-12-13 实测闭环）

提示词画板（`dsh-prompt-board`）在工作流旁显示的黄色告警，来源是**两个静态基线快照**，不是实时扫磁盘工作流文件：

- `dsh-prompt-board\data\workflows.json` —— 条目本体 + `warnings` 数组（boot 的 `workflows` 字段读它）
- `dsh-prompt-board\data\workflow-meta.json` —— 体检表，结构为 `items[]`，`reason` / `status` 在这里（boot 的 `workflowMeta` 字段读它）

**所以直接改磁盘上的 `*.json` 工作流文件，告警不会跟着消失**——画板读的是上面两份快照。改完必须重建两个基线，且顺序固定：

```
# ① 从 workflows.json 里剔除已改的条目（scanWorkflows 对"基线已有"的条目是原样沿用，重扫不会刷新它的 warnings）
#    用 python 按 name/path 删掉那几条，保留其余 —— 然后：
node scripts\build-workflows.mjs        # 剔除的条目按新文件现场解析，added=N 才算重建成功
node scripts\build-workflow-meta.mjs    # 读 workflows.json + 磁盘源文件 + live /object_info 全量重算 items[]
```

两个脚本都在 `.\scripts\`，用 `$NODE` 跑。重建后再 `curl /prompt-board/boot` 核对告警，`/prompt-board/live` 只看队列、不反映告警。

**三个必须记住的坑（都栽过）：**

1. **`build-workflow-meta.mjs` 里有张写死的 `VERDICTS` 覆盖表**（按 name/id 索引），它的 `reason` 优先级**高于实时体检**（源码 `if (v.reason) { status="broken"; reason=v.reason; }`）。工作流本体改好了，只要名字还在 VERDICTS 里带着旧 reason，就永远报 broken。**改缺件必须先 grep 脚本里的 VERDICTS，把对应条目的 reason 删掉/改成 notes**，否则白改。同一张表的 `LABELS` 管中文 label，缺 label 会让构建末尾报 `SELFCHECK FAIL <id> 缺 label`（只影响日志，不影响写出）。
2. **UI 工作流的加载点在 `definitions.subgraphs` 里**，不在顶层节点。替换缺失模型名要把整份文件当字符串全局替换（`text.replace(old,new)`），只改顶层 `widgets_values` 会漏掉子图内十几处——用 `grep`/计数确认旧名残留归零（现场：`base=0 clip_int8=0`）。
3. **告警不等于真故障**，先分类再动手：通用设计说明（cfg=1 负向被丢弃、负向接单输出编码节点、widgets_values_named 不一致、LoRA 仅文件名命中需子目录前缀、参考图占位未上传）都是正常的，画板忠实转述而已；真缺件只有两类——模型名在 ComfyUI `/object_info` 的下拉里查不到、节点类型未注册。判真缺件一律现场 `curl /object_info` 核对，别看文案猜。

**修法优先"指向本机已有等价件"，零下载**：MOSS 缺 `moss_image_base_int8_convrot` → 换本机 `moss_image_sft_int8_convrot`（官方同 graph、edit LoRA 通用）；缺 `qwen3.5_9b_int8_convrot` → 换 `qwen3.5_9b_w4a8_gptq`（官方标 drop-in swap）；SAM2 节点（本机没装）→ 换 `SAMModelLoader (segment anything)` + `GroundingDinoModelLoader (segment anything)` + `GroundingDinoSAMSegment (segment anything)`（本机 comfyui_segment_anything 已注册、模型齐全）。**注意 `GroundingDinoSAMSegment` 输出槽：slot 0=IMAGE、slot 1=MASK**，下游 GrowMask 要接 slot 1，接 slot 0 会 `return_type_mismatch`。

**验收硬标准是提交阶段 `node_errors={}`**（POST `/prompt` 拿到 prompt_id），不是看画板标签转绿。8G 卡上 SAM+Qwen 全图重绘首次加载多个大模型会极慢、显存打满，别把"出图慢"误判成链路坏。所有改动前给工作流文件、两个基线 json、脚本各留一份带时间戳 `.bak-before-*`。

### 2.2 自动重建：改完工作流，告警自己消失（2026-12-13 已实现）

§2.1 那套「手动剔除 + 跑两个脚本」是**兜底手段**，日常不用再做。画板现在会自己发现过期并重建。

**三处改动（都在 `dsh-prompt-board`）：**

| 位置 | 改动 | 为什么 |
|---|---|---|
| `lib/scan-workflows.js` | 扫描时给每条记 `fileMtime`；重扫发现磁盘 mtime 变了（或老基线没有 `fileMtime`）就**丢弃旧条目重新解析** | 原来对基线已有条目是 `{...prev}` 原样沿用，改了源文件也永远拿旧 `graph`/`models` |
| 同上 | 重解析时**继承原 id**：先从 `usedIds` 摘掉再走 `uniqueId` | 不继承会被 `uniqueId` 加 `-2` 后缀（`qwen21-mcnl` → `qwen21-mcnl-2`），前端按 id 匹配、VERDICTS 按 id 索引全失效 |
| `index.js` boot | 读 meta 前先调 `rebuildMetaIfStale()`：扫被监听目录顶层 `.json`，任一比 `workflow-meta.json` 新就 `execFile` 跑 `build-workflow-meta.mjs` | 只重建 `workflows.json` 不够——告警的 `reason`/`status` 在 meta 里 |

**关键设计取舍：**

- **为什么不 import 那个脚本**：`build-workflow-meta.mjs` 是带顶层副作用的执行体（模块加载即 `parseArgs`、读盘、写文件），import 会当场跑一遍且拿不到结果。只能起子进程。
- **为什么不每次 boot 都全量体检**：全量体检要读所有工作流 + 拉 `/object_info` 比对模型，慢。只在「过期」时才跑，判据保守（宁可多重算一次，因为漏算的代价是告警骗人）。
- **失败不阻断 boot**：重建失败照常返回旧快照，原因写进 `boot.metaRebuild` 字段（`{rebuilt, reason, trigger, ms}`），排障时看这个字段就知道是「没触发」还是「触发了但失败」。

**验证方法（改完工作流后）：**

```
# 1) 碰一下工作流文件的 mtime，然后请求 boot，看 metaRebuild
curl -s http://127.0.0.1:<port>/prompt-board/boot | jq .metaRebuild
# 期望：{"rebuilt":true,"trigger":"<刚改的文件>",...}
# 紧接着再请求一次，期望：{"rebuilt":false,"reason":"快照是最新的"}
```

`rebuilt:false / 快照是最新的` 是**正常态**，不是没生效。

**仍然需要手动跑脚本的情况**：改了 `build-workflow-meta.mjs` 里的 `VERDICTS`/`LABELS` 表（那是脚本自身逻辑，不体现在任何工作流的 mtime 上），或者要一次性清掉历史脏数据。改完脚本照旧跑一次 `node scripts\build-workflow-meta.mjs`。

### 2.3 工作流防线：`guard-workflows.mjs`（改任何工作流后必跑）

`build-workflow-meta.mjs` 只**描述现状**（status/reason/label），它查的是「文件在不在」。**文件在盘上但挂不上去**的那类问题它一个都抓不到——这是历史上反复踩坑的真正病根。

`node scripts\guard-workflows.mjs` 专门判对错，exit code 非 0 就是有真问题。改完任何工作流**必须跑一次**，不许靠肉眼。

| 码 | 检查 | 对应的真实坑 |
|---|---|---|
| G1 | 模型文件存在性（正/反斜杠两种写法、子目录前缀都试） | 文件在 `loras\MOSS\` 下，工作流只写了裸文件名 |
| G2 | **LoRA 维度匹配**（读 safetensors 头 `lora_A.shape[1]`） | 3072 维件挂 4096 维底模 → **静默失效**，不报错、无效果，最难发现 |
| G3 | 节点类型已注册 | `custom_nodes` 没装，提交必失败 |
| G4 | 连线槽位合法 | slot 越界；`GroundingDinoSAMSegment` 是 IMAGE=0 / MASK=1 |
| G5 | 参考图就位 | `LoadImage` 指向 `input\` 里不存在的文件 → 提交即 400 |
| G6 | UI 格式标记 | 画板只提交 API 格式 |
| G7 | **无重复 id** | `slug()` 把纯中文名过滤成空串，`MOSS-文生图`/`MOSS-图像编辑` 全塌缩成 `moss`；前端按 id 建字典 → 互相覆盖 → **点 A 跑成 B** |
| G8 | **无孤立节点** | 节点在、参数对、图能跑，但输出没进任何下游。`23-pose-anime-moss` 的 `LoadImage(pose_ref.png)` 就是这样——提示词写着「保持参考图姿势」，节点却没有任何下游，参考图 100% 没进模型 |
| G9 | **无占位/空提示词** | `09c-dirty-moss-fast` 的 `text="test portrait"`（13 字符）；`21-qwen-anime-hires` 的两个 `prompt=""` |
| G10 | **cfg=1 却填了负向词** | `comfy/samplers.py` 的 `math.isclose(cond_scale,1.0)` 分支把 uncond 置 None → 负向 100% 无效 |
| G11 | **无恒等遮罩链** | `A OR (X AND A) ≡ A`。`17-auto-undress-{up,low}` 的节点 64 用 `or` 把节点 23 整个加回来，蓝通道抠背景那一步净贡献为 0；中间量非零所以看起来是通的 |
| G12 | 单输出槽编码器配 cfg=1 | 设计边界（`TextEncodeQwenImageEdit` 只有 1 个输出槽），只作**提示**不计告警 |

**必须知道的一件事**：凡是要看参数值的检查（G8~G12），`guard-workflows.mjs` 读的是**工作流源文件**，不是 `data/workflows.json`。后者的 `graph` 只有 `{id,type,x,y}` + `edges`、**没有 `inputs`**——早期版本按 graph 判，这几项会静默全部跳过，等于白写。

**防线在三个地方自动跑，不需要你记得手动调**：

1. `node scripts\guard-workflows.mjs` —— 手动全量，exit 1 = 有真问题
2. `node scripts\verify.mjs` —— 发布前必跑入口，内部会调它，FAIL 直接让 verify 退出码非 0
3. **`/prompt-board/boot` 的 `guard` 字段** —— 画板每次启动带回来（缓存 60 秒，快照重建过则强制重跑）
   - `guard.available=false` 表示防线自己没跑起来（node 找不到 / 脚本缺失），不是「工作流没问题」
   - `guard.ok=false` 才是「查出了真问题」，明细在 `guard.problems`
   - 防线失败**绝不阻断**画板启动，这是刻意的：增益不是闸门

### §2.4 UI 格式转 API 格式（`scripts/ui2api.mjs`）

画板只提交 API 格式。UI 格式的工作流在面板里永远显示"不能提交"，**不管模型装得多齐**。手工在 ComfyUI 里「导出(API)」对带子图的工作流经常导不出来（子图被拍平但端口映射容易错），所以插件自带转换器：

```bash
node scripts/ui2api.mjs --src <ui.json> --out <api.json> --verify   # 转 + 落地 + 当场验
node scripts/ui2api.mjs --src <ui.json>                             # 只转不写
node scripts/ui2api.mjs --scan                                      # 扫出所有 UI 格式
```

**子图展开规则**（实测得出，不是猜的）：

| 现象 | 含义 |
|---|---|
| 顶层节点 `type` 是 UUID | 这是**子图实例**，不是注册节点 |
| 实例的 `widgets_values` | 按子图 `inputs[].name` 顺序对齐 |
| 子图连线 `origin_id === -10` | 来自**子图外部输入**，`origin_slot` 是 `inputs` 下标 |
| 子图连线 `target_id === -20` | 送到**子图输出** |

**四类节点必须特殊处理，每一条都是踩出来的**：

| 节点 | 处理 | 不这么做会怎样 |
|---|---|---|
| 有 `widgets_values_named` 的节点 | **优先用它**，别用位置数组 | 位置数组遇 `COMFY_DYNAMICCOMBO_V3` 必然错位。实测 `TextGenerate` 的 `0.95` 被写给了 `mtp`，报 `value_not_in_list` |
| `PrimitiveNode` | 收成「id → 字面量」映射，**不产出节点** | 下游指向不存在的 id，报 `KeyError: '18/13'`、`'25'` |
| `ImageCompare` / `Painter` / `CreateBoundingBoxes` | **整节点丢弃** | 必填输入（`compare_view` / `editor_state` / `last_incoming`）是浏览器内存里的编辑器状态，无法序列化，报 `required_input_missing` / `bad_linked_input` |
| `PreviewAny` | **必须保留** | 它输出 STRING 且会被 `CLIPTextEncode` 消费；丢了下游断链，报 `KeyError: '18/13'` |

`--verify` 会真 POST 一次 `/prompt`，拿到 `prompt_id` 立刻撤单，不留测试任务。**验证失败的文件不落地**——避免留下"看起来有但跑不了"的 API 文件。

**转不了的两类，卡在资源不在代码**：

| 工作流 | 卡在哪 |
|---|---|
| `MOSS-文生图-布局定位`、`MOSS-Base版-布局定位` | 核心是 `CreateBoundingBoxes` 手动画框节点，输入是浏览器内存状态，**天生不能进 API** |
| `MOSS-色彩深度控制` | 缺 MoGe 3 权重（`models\geometry_estimation\` 只有 0 字节占位文件）+ 缺参考图 |

**已知底模维度**（写死在脚本 `BASE_DIMS`，架构参数不漂移）：Qwen-Image-2.1 = **4096**、Qwen-Image-1.0 = **3072**、Krea2 = **2560**、Z-Image = 3840、MOSS-Image = **3072**（看 `ffn_down`/`o`，别拿 `ffn_up_gate` 的 16384 当隐层）、SD15 = 768、SDXL = 2048。

**本机实测的维度错件**（挂上去静默失效，别用）：`The_Look_Qwen1.0_3072dim`（3072）、`qwen_image_lora_poster`（3072）、`flymy_realism`（3072）、`lenovo`（3072）、`qwen21_hisilk_fishnet`（3840，Z-Image 结构）、`SD15\qwen_MCNL_v1.0`（3072 且是初代 1680 张量结构）。

**两类「看起来坏其实不是」**，别误修：
- `MarkdownNote` / `Note` / `Reroute` / `PrimitiveNode` 是纯 UI 节点，API 提交时被前端过滤，报「未注册」是假阳性——脚本已内置白名单。
- `LoadImage.inputs.upload = "image"` 是前端 widget 值，`execution.get_input_data` 对未声明键直接跳过，不报错。

**ComfyUI 出厂模板 `default_workflow.json`** 不参与检查（它不是任何人写的工作流，本机也没装它要的 Z-Image 三个模型），但脚本会在输出的「已排除」段明确列出——**不是静默跳过**。

**「参考图未就位」不等于坏**：`LoadImage` 指向 `input\src.png` 这类占位名，只要把图放进去就能跑。批量修法是把占位名映射到 `input\` 里已有的真实图（本机常用 `photo_ref.png` / `pose_ref.png` / `ref_a_green.png` / `landscape_snow__00001_.png`）。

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
| `$WORKSPACE\\ComfyUI\我的工作流-Qwen21越狱版.json` | API | Qwen-Image-2.1 + nsfw LoRA，cfg=1.0，日常主力 |
| `$WORKSPACE\\ComfyUI\我的工作流-Qwen21越狱版-negcfg3.json` | API | 同参数但 cfg=3.0 + 预填负面词，需要排除元素时用，耗时 1.87× |
| `$WORKSPACE\\ComfyUI\我的工作流-Qwen21越狱版-MCNL.json` | API | **已失效**：接的 `qwen_MCNL` 维度不匹配，见 §3.4 |
| `$WORKSPACE\\ComfyUI\_moss_setup\api_workflows\Qwen21越狱版-文生图(API格式).json` | API | Qwen 旧版（20 步 euler、无 LoRA） |
| `$WORKSPACE\\ComfyUI\_moss_setup\api_workflows\MOSS文生图(API格式).json` | API | MOSS（25 步、无 SLG） |
| `$COMFY_ROOT\user\default\workflows\*.json` | UI | MOSS 七个模板，侧栏可见 |
| `ComfyUI\user\default\workflows\MOSS-文生图-扁平版.json` | UI | 参数摊平、按官方设置，日常首选 |

备份：`...bak-20261014.json`（改 LoRA 之前）、`...bak-negfix-20261114.json`（修 negative 端口之前）。两份都不要删。
