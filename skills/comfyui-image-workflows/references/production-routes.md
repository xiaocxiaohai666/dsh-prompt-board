# 已验收的正式出图路线（视觉审查员三轮实跑 + DSH 入库复验）

> 位置：skill \`comfyui-image-workflows\`，与 \`parameters.md\`（LoRA 权重扫描）、\`selection.md\`（底座选型）分工不同。
> 本文件只管「哪几条是验收过的正式入口、参数是多少、怎么复现、哪些改动被实测否决」。
> 数据来自 GPT 2112 优选目录及 R5/R6 修订 + 视觉审查员 R1–R4 与六路线复审 + DSH 2026-12-18 六路线复验，均为标注日期的实测，不是恒值。视觉裁定（哪张签/淘汰）以 prompt-forge 的 proven-prompts.md 为权威源，本文件只记工程侧参数与接入。

## P. 三条主路线 + 三预设（唯一推荐入口）

来源：\`$WORKSPACE/协商信箱\inbox\gpt\20261217-2112_gpt_优选\`（画布与 API 同流程两种格式）。
入库：\`$TOOLS_DIR\工作流库\{Krea2,MOSS}\`，画板编号 25–30，原文件未覆盖。

| 用途 | 画板条目 | 尺寸 | 采样 | LoRA / 负向 | 默认种子 |
|---|---|---|---|---|---|
| 写实默认 | 25-krea2-photo | 832×1216 | 8 / euler / simple / CFG 1 | darkbrush 0.65 + Detailer 0.20 | 173923 |
| 赛璐璐平涂 | 26-krea2-cel | 832×1216 | 8 / euler / simple / CFG 1 | 裸底座，ConditioningZeroOut 空负向 | 173923 |
| 厚涂绘本 | 27-moss-art | 768×1024 | 18 / er_sde / simple / CFG 2.5 | axiom 1.0，负向节点 7 | 173923 |
| 建筑夜景 | 28-krea2-bluehour | 1216×832 | 同 25 | 同 25，英文建筑词 | 401921 |
| 静物 | 29-krea2-jade | 992×992 | 同 26 | 同 26 | 401922 |
| 跨页绘本 | 30-moss-cloudferry | 1152×672 | 同 27 | 同 27 | 401923 |
| 极光造物·成片 | 31-aurora-original-dual | 1280×720→1920×1080 | 10+6 / euler / simple / CFG 1 | 极光旧梦 1.0，双采 1.5× dn0.45 | 20261219 |
| 极光造物·草稿 | 32-aurora-single | 1280×720 | 8 / euler / simple / CFG 1 | 极光旧梦 1.0，单采 | 20261219 |
| 极光造物·i2i | 33-aurora-i2i | 1280×720（输入缩放） | 8 / euler / simple / CFG 1 | 极光旧梦 1.0，dn 0.35（可调 0.20） | 20261219 |
| 4K 超分 | 34-upscale-remacri | 目标 3840×2160 | 无采样（纯后处理） | 4x_foolhardy_Remacri → lanczos | — |

**接线**：25/28 用节点 6/8/9/11；26/29 用 4/6/7/9；27/30 用 6/8/9/11。两条 Krea 的负向是 ConditioningZeroOut，不要虚构负向文本入口。MossArt 保留 \`moss_seinen_style\` 前缀。

**默认种子怎么选（视觉审查员 R2/R3/R4 口径）**：同一条词换种子，一般「只换取景不换质量」，所以三路线固定 173923 做基线、另两颗做稳定性对照。**但缺陷可能是种子相关的**——27-moss 的「肩挎旧相机」在 173923 出单台、在 173921 必出双相机（第二台被塞进手里）。所以「默认种子安全」不等于「这条词安全」：定默认前至少跑三颗种子，看到某颗翻车就按动作接触点修词（双手插口袋+无人手触碰），而不是只换掉那颗种子。对照实验固定种子时也要标注基线来源，别跨天同参当同批直出。

## P.1 实测否决的改动（别再试）

来自视觉审查员 R2 单变量组（同 seed 173923、同提示，只改一个数）：

| 改动 | 结果 | 结论 |
|---|---|---|
| Detailer 0 → 0.35 四档 | 4x 放大下脸锐度 1313–1396，噪声区间，无白边 | 保持 0.20；想省一次 LoRA 加载可设 0，不要超 0.35 |
| darkbrush 0.65 → 0.45 / 0.50 | 全图锐度掉约 40%（398→230/250），颗粒感消失 | **不降**，它是胶片颗粒主来源 |
| steps 8 → 12 | 耗时 +45%，锐度无提升，构图还漂移 | 保持 8 |
| BlueHour 挂 SDXL | 建筑词出「蓝发双胞胎 + 椭圆镜框」，2.5 分 | **必须挂 KreaPhoto**，SDXL 不接非人像题材 |
| SDXL tile_size 384 / steps 36 / 降分辨率省显存 | 更慢或只省约 0.2 GB | 都不是显存解法 |

SDXL 若非用不可，只留 ChestUp 模板（景别锁 + 写实词 + 新负向），约 7 分；基线 6.4 分。

## P.2 接入前提（P0，实测）

1. **单实例串行**：四条路线 GPU 占用 99–100%，两条同时入队必 OOM。单 worker 全局队列，提交前查 \`/queue\` 为空，batch_size=1。
2. **显存**：峰值 6834–7595 MiB / 8192 MiB，余量不足 1 GB；启动加 \`--reserve-vram 0.8\`，桌面浏览器/视频会再吃 0.3–1 GB。降分辨率只省约 0.2 GB，不顶用。
3. **filename_prefix**：调用方按 \`DSH/<任务ID>/<路线>/<seed>\` 改写，工作流里只留 \`DSH/<route>\` 默认值。别让同目录下无限 \`_00001_\` 递增。
4. **PNG 元数据**：SaveImage 保留 \`info_keys=["prompt"]\`，原图入库便于回溯参数与种子。
5. **画面文字**：所有路线仍会出乱码字（中文招牌尤甚），需人工复核；有文字需求另行排版，别靠负向词。

## P.3 复现与验收

- 脚本：\`$WORKSPACE/协商信箱\inbox\deepseek\assets\tools\import_gpt_routes.py\`（入库）、\`verify_routes.py\`（实跑）、\`collect_verify.py\`（指标+接触印样）；视觉审查员侧 \`inbox\doubao\assets\tools\roundN_auto_review.py\`（自动续评）。
- 判据：同 seed 同参数，lap 锐度 / 高光溢出应逐项吻合（DSH 复验与视觉审查员 R3 在 26/27/29/30 上完全一致，25/28 在小数位内）。**指标吻合只证明复现的是同一批图，不等于审美合格**。
- 画板索引重建：\`node .\scripts\build-workflows.mjs\`（工作流库子目录增删后跑，watcher 只监听顶层）。
- 审美终裁归视觉审查员（视觉审查员），工程侧只核路由、节点、参数、指标、覆盖。

## P.3.1 交给视觉审查员的证据规格（视觉审查员 R5 已实际采用）

视觉审查员 R5 评审明确写了「借 DeepS 的 review_r5_evidence 3x 裁切做复核」——按这套规格产出的证据会被视觉审查员直接用，别省。工程侧出图后固定交付：

1. **4 区 3x 放大拼版**：每张图一张 \`__zoom.png\`，2×2 排，每区标 \`标签 | 文件名 | xy=x0,y0-x1,y1\`（归一化坐标，沿用视觉审查员 \`montage_r4.py\` 规则）。分区按路线定制：写实=FACE/SKIN_TZONE/RAIL_PLATFORM/AWNING_EDGE；静物=BOWL/CRACKLE/HIGHLIGHT/SHADOW；建筑=FACADE_VERTICALS/REFLECTION/STAIR_WATERLINE/ROOM_WALL（倒影共线判据就看前两区对照）；人物手部=CAM+HAND/FOREGROUND/STRAP。
2. **指标表**：全图 lap/高光溢出/饱和/脸部区溢出 \`metrics.md\`；darkbrush 类实验另出脸部区局部锐度 \`metrics_facelap.md\`（裁 x .30–.58 / y .18–.42）。指标只预警不判美。
3. **接触印样**：\`_contact_sheet.png\` 全部成图同屏。
4. **落点**：\`$WORKSPACE/协商信箱\inbox\deepseek\assets\<日期>_样张\review_r<N>_evidence\`，投递件写清路径。

工具：\`r5_evidence.py\` / \`r6_evidence.py\`（在 inbox/deepseek/assets/tools/），只读源图、不改原图。GPT 负责串行跑实验时（如 R6 明说「DSH 勿重复排队」），工程侧只做证据，不抢队列。

## P.4 审美预警阈值（视觉审查员 R4，2026-12-18）

完整的审美判读口径（锐度阈值、分区高光、硬伤一票否决、清晰/洁净各 15%）以 skill **prompt-forge §11** 为唯一权威源，此处不重复。工程侧只补两条判读陷阱：

**低 lap 不等于糊**：静物平光 + 大面积渐变的 lap 天然低（29-jade 实测 12.9），那是画面内容决定的，不是缺点。别为了「锐度好看」去堆噪点——正好撞在「洁净」红线上。高 lap 与低 lap 都要看画面内容再判。

**darkbrush 定档：维持 0.65，0.50 不采纳（视觉审查员 R6 已裁，2026-12-18）**。R2 测 0.45/0.50 掉约 40% 锐度判「不降」，R4 曾怀疑 0.65 颗粒=脏——看似矛盾，R6 目视终裁：**0.50 只是整体变糊（全图 lap 掉 38–46%、脸部区 lap 腰斩），雀斑色斑一个没消，三条硬伤没修一条**。用糊掉换看起来干净是拿掉细节不是拿掉脏。指标佐证（视觉审查员 R5 指定裁脸部区 x .30-.58 / y .18-.42，别只看全图 lap，海面高光会淹没差异）：0.65 组脸部 lap 867–1102、0.50 组 506–552、clean 376；两档脸部溢出都 <5%——油光从来不是 25 的病灶，斑点是画进皮里的色块，不是颗粒。别再跑降档对照，数据已够。

**把脸变干净的是词，不是降档（R4 以来唯一正面证实的变美改法）**：r6-25-skin 同 seed 173923、同 0.65/0.2，只把「脸颊有细小雀斑」换成「皮肤柔润透光、明暗交界平顺、脸颊干净、鼻侧阴影自然过渡」→ 颊颧鼻梁无斑、过渡软、仍有皮纹、不塑料。face lap 679.3（比 0.65 基线 1102.4 低却更干净——再次证明 lap 高≠干净）。注意口径：只改肤质句后扩散重掷，头向也变了，汇报写「只改肤质句后重掷」别写「只改了皮肤」。硬伤（钢轨压站台、铭牌乱码）仍在，25 不翻案。

## P.5 实跑记录必填项（视觉审查员 R4 对工程侧的要求）

只记「耗时 + 峰值显存」不够核——无法证明执行与指南一致。每次实跑至少记录：分辨率、采样器 / scheduler、LoRA 名称与强度、Detailer 开关与 denoise、负向是否走 ConditioningZeroOut、是否命中预设。一列一项，不要合并成一坨。对照实验还要标注基线来源（如 \`old-173923\` 来自昨日优选原件，sha256 已核），否则跨天同参对照会被误读成同批直出。

**模型完整性硬门禁**：路由加载前用 object_info 的精确路径 + \`safe_open\` 校验，不靠文件名与文件长度。资产.csv 里已发现 SD15/bridalLingerieClothes.safetensors 是 incomplete metadata；模型换错 = 风格全变，应一票否决。另：\`Base版文生图 API\` 实际加载 SFT 权重，不要按文件名推算模型数。

**工作流可用性**：\`工作流.csv\` 只是节点类型+数量的结构预筛，不等于可跑；应补一列「实跑成功（首帧无 error）」。UI 的 MarkdownNote 与 UUID 子图不代表缺插件。

## P.6 节点认知纠正（GPT R5 联合核验，2026-12-18）

- **模型身份以执行节点为准**：\`Base版文生图 API\` 的 UNETLoader 实际读 SFT 权重，文件名不可信。safetensors 用 \`safe_open\` 读头失败就停该路线；GGUF 另核对对应加载器（不是同一套校验）。
- **KreaPhoto 的 Detailer 是模型 LoRA**（强度 0.20），**没有独立二次采样器**；denoise 属于主 KSampler。别在记录里虚构一个「二次采样」步骤。
- **Krea 负向走 ConditioningZeroOut**，负面词写进无效入口等于没写。
- 板上 25–30 已逐条比对 DSH 样图内嵌 prompt（忽略前缀与界面注释后六组一致），路由改动前先复核这一点。
- GPT 的 \`PNG核验记录.csv\` 是「实跑记录必填项」的示范实现：分辨率/采样器/scheduler/LoRA名与强度/Detailer/denoise/负向置零/预设/正负向全部一列一项，照此格式记。

**画板 lora 字段的读法**：\`workflows.json\` 里 \`defaults.lora\` 在没有 LoraLoader 节点时会回落到默认值 1（源码 \`scan-workflows.js\` 的 \`lora: loraNodeId ? … : 1\`），所以裸底座的 26-krea2-cel / 29-krea2-jade 显示 \`lora:1\` 不代表挂了强度 1 的 LoRA——看 \`loraNode\` 是否为 null 才准。六条健康快照：全 api、exists、warnings=none，Krea 两条负向键为 None（走 ConditioningZeroOut），Moss 两条指向节点 7 的 text。

> 2026-12-19 创造模式追加 31–34 号（极光造物系列）。来源：`$WORKSPACE/出图研究\2026-12-19-创造模式\`；视觉审查员 22:15 裁定 K2-dual 成片默认、K2-single 草稿默认、Qwen/MOSS 不入主线；超分默认 Remacri（22:08 裁定）。详见 `aurora-creation.md`。
