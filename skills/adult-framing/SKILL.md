---
name: adult-framing
description: 成人影像构图与镜头语言参考：从真实站点采样得出的机位/光位/画幅/质感规律，直接转成出图提示词，并附 Qwen 实跑验证过的露骨配方（口交、骑乘、后入、俯视特写）与防崩裁切法。本机真片样本库在 $ASSET_ROOT（正向按机位/光型/接触点分，反向为崩点样本）。触发：镜头语言、机位、POV 构图、怎么拍才像真的、出图太假、像商业写真、构图不标准、成人片怎么拍、出黄图、露骨照片、口交特写、骑乘、素人感、竖屏还是横屏、暖光还是冷光、肢体畸形、解剖崩坏、手脚乱、接触点怎么构图、看真片参考。不触发：出图参数与工具调用（走 stable-diffusion / comfyui-image-workflows）、素材目录结构与检索命令（走 person-asset-library）、非成人向的普通写实人像。
metadata:
  version: "1"
---

> **通用化说明**：本文件原为作者本机环境（Windows 单机 + 本机 ComfyUI / SD WebUI）的实录，后来只做了脱敏与占位符化，判据与方法未改动。
> 文中的绝对路径已换成占位符，按自己的环境替换即可：
> `$COMFY_ROOT` = ComfyUI 安装目录（含 `models/`、`input/`、`output/`、`custom_nodes/`）；`$COMFY_PORTABLE` = Windows 便携包根（含 `python_embeded/`）；
> `$SD_ROOT` = Stable Diffusion WebUI 根；`$OUT_DIR` = 出图落盘目录；`$ASSET_ROOT` = 自建真片/构图素材库；`$POSE_GALLERY` = 姿势线稿库；
> `$TOOLS_DIR` = 本机辅助脚本目录；`$WORKSPACE` = 工作区；`$PYTHON` / `$ADB` / `$NODE` = 解释器、adb 与 node 可执行文件；`$PROXY_PORT` = 本机代理端口。
> `127.0.0.1:8188`（ComfyUI）、`127.0.0.1:7860`（SD WebUI）是默认本机端口，未做替换。

# 成人影像构图参考

数据来源：对 Pornhub 的实测采样（列表页 + 详情页 + 封面逐张看构图）。采到的是**分析方法与可复用的判据**，不是一次性数字。具体统计值会过期，用法不会。

**本机现成的真片样本库**：`$ASSET_ROOT\`（分正向 / 反向两库，张数现场取）。下面这些判据的**原始出处就在那里**——要具体看「窗光长什么样」「接触点怎么夹框」「崩成什么样」时，直接去翻图，不要只读文字。目录结构、检索方式（`工具\素材检录.html` 四维筛选）、加图流程见 skill `person-asset-library` §1。

**写正向提示词前先加载 skill `prompt-forge` 并遵守其 §0 硬规**：不管哪种生图方式，原创与复刻提示词同密度；原创从白描现写，不得套模板或复用旧词句。本文件的「配方 / 样例 / 速查卡」只作拆解与检查，不是填空模板，整段词句必须为当前图现写。

| 想看什么 | 翻哪里 |
|---|---|
| 机位与构图（贴脸 / 胯前平视 / 后侧低位 / 腿间仰视 / 自拍俯视） | `正向\其他\构图机位\` |
| 光型（窗光 / 斑驳 / 条纹 / 烛光 / 逆光 / 双色温） | `正向\其他\光\` |
| 插入接触点瞬间怎么构图 | `正向\刚到那里\` |
| 液体形态（白浆成团 / 拉丝 / 液珠 / 湿亮成膜 / 泡沫） | `正向\爱液\` |
| 动作与 POV、指压 | `正向\其他\动作与液体\` |
| 手部正样本与崩点 | `正向\其他\手部\` |
| 崩点反例（写负面词、验收对照） | `反向\` 各崩点类别（`原始/` 是未标注池，不算类别） |
| 场景（病房 / 车内 / 浴室 / 沙滩 / 车厢） | `正向\其他\场景\` |

张数会随加图漂移，本表不写数字；要数量现场取：`ls -1 "$ASSET_ROOT\正向\<目录>" | wc -l`。

**先读速查卡再看本文件**：`$ASSET_ROOT\文档\速查\PROMPT速查.md`（五段骨架、身材四层、私处九件套）与 `PROMPT速查-迷你.md`（手机一屏版、验收九条）。本文件管「为什么这么拍」，速查卡管「查哪些词素与检查项」——整段正向词按 `prompt-forge` §0 现写，不照抄卡片。

## 0. 分派

| 用户说什么 | 看哪节 |
|---|---|
| 出的图太假 / 像商业写真 / 不标准 | §1 三个核心偏差 + §3 词库 |
| 要 POV / 第一人称 | §2 POV 六条规律 |
| 竖屏还是横屏 / 画幅 | §2.5 画幅 |
| 暖光还是冷光 | §2.4 光位 |
| 肢体畸形 / 手脚乱 / 三条腿 | §4 解剖安全（硬约束） |
| 要查构图范式与样例（只作拆解） | §5 三套构图范式 |
| 想自己再采样本 | §6 采集方法（含代理坑） |

## 1. 三个「不标准」的根因

对照过真实影像后，AI 出图显得假，几乎都出在这三处，**不在露多少**：

| 症状 | 根因 | 改法 |
|---|---|---|
| 像影楼写真 | 没给机位，模型回落到默认「美女正脸全身居中」 | 显式写机位词，见 §3.1 |
| 皮肤太干净 | 负向 `plastic skin` 压过头，正向缺汗与毛孔 | 正向加 `sweat / pores / flushed`，负向改 `over-smoothed` |
| 比例完美到假 | CFG 偏高（7 以上），向理想化收敛 | **CFG 降到 6.5** |

真实影像的共同点不是脏和暗，是**构图的不完美**：头被裁、脚过大、手挡镜头、光太平。

## 2. POV 六条规律（实测 8 张封面）

### 2.1 必然俯视，没有平视
机位 = 男主眼睛高度。她躺着 → 90° 正俯；她跪着 → 45° 斜俯。八张里六张俯拍。

```
pov from above, 90 degree top-down, high angle looking down at her
```

### 2.2 男方身体必须入画，否则不是 POV
这是「我在场」的唯一视觉证据。位置高度固定：**右下角**（手臂/大腿）、**下方正中**（腹部）、**左上角**（髋）、**右侧**（抓脚踝）。缺了就掉出代入。

```
(his arm entering frame:1.2), (his thigh at bottom edge:1.15), man's hand gripping her ankle
```

### 2.3 头部经常被裁
八张里一半看不到完整脸：头全出框、只留下巴和嘴、眼睛以上出框。镜头是眼睛不是摄影师，所以不会把构图摆好。

### 2.4 光是冷白实用光，不是暖黄 ⚠️
八张的光源：窗帘日光 3、白墙白床单反射 4、冷白顶灯 2、偏暖仅 1。
**色温 4500–6000K，高亮、低反差、几乎无影。**

「暖黄床头灯 2700K + 强反差」是**欧美厂牌**的做法，不是 POV/素人这一支。同一构图只换光，风格立刻分裂。

```
bright indoor daylight, white wall bounce, (cool white 5000K:1.1), flat lighting, low contrast
负向：warm orange lamp light, candlelight, moody lighting, dramatic shadow
```

### 2.5 画幅：POV 反而很少竖屏
全站竖屏约两成，**POV 只有约六分之一**。因为 POV 要在一个画面里同时装下「我的身体」和「她」，竖屏装不下横向关系。

- POV → **横屏 768×512（或 1280×768）**
- 手机自拍感 → 竖屏 512×768，并主动加 `noise, slight motion blur, out of focus`

竖屏 POV 的画质劣化是特征不是缺陷。

**换模型的尺寸换算**：上面是 SD 1.5 的口径（潜在空间 512）。Qwen / Krea2 / MOSS 走 832×1216 竖版、1216×832 横版，且**必须 16 的倍数**；Qwen 直接出 1024 系也不会崩，SD 1.5 超 512 系则必出多头多肢。比例不变，只是把短边从 512 提到 832。

### 2.6 透视夸张
躺着被俯视时，脚在最前景被放大到和上身同宽，头缩得很小。SD/MOSS 默认画标准比例，必须显式写：

```
(extreme foreshortening:1.2), (feet large in foreground:1.15), 24mm wide angle
```

## 3. 提示词词库

### 3.1 机位
```
pov, pov from above, pov from below, first person view,
close-up, extreme close-up, macro shot,
low angle, high angle, dutch angle, over-the-shoulder,
from behind, side view, profile view, handheld, off-center composition,
(framing cut at chest:1.1), (face partly out of frame:1.1)
```

### 3.2 光线
```
warm bedside lamp light, single light source, window light from left,
backlit hair, rim light, dim bedroom, hard shadows, underexposed corners,
phone screen glow, cool blue light, bright indoor daylight, white wall bounce
```

### 3.3 质感
```
sweat beads on collarbone, glistening wet skin, (flushed skin:1.15),
messy hair stuck to cheek, hair clinging to neck,
natural skin texture, visible pores, slight redness on knees,
imperfect, unretouched
```

### 3.4 场景（按真实片出现频次排优先级）
1. 卧室床（默认背景，靠光线与凌乱度区分）
2. 酒店房（陌生感 + 短暂关系）
3. 沙发（客厅、白天）
4. 浴室（水汽、瓷砖、镜面）
5. 办公室 / 健身房 / 海滩（公共空间的紧张感）

### 3.5 负向（关键增补）
```
posing, studio lighting, professional photoshoot,
over-smoothed skin, plastic face, airbrushed,
symmetrical face, looking directly at camera,
perfect makeup, commercial photography, fashion editorial
```
**`looking directly at camera` 只在非 POV 场景加。** POV 必须保留直视镜头。

### 3.6 质量词替换
| 别用 | 用 |
|---|---|
| `masterpiece, ultra high res` | `amateur photo, candid, phone camera` |
| 单写 `(photorealistic:1.4)` | `(photorealistic:1.5), skin texture, pores` |

## 4. 解剖安全规则（MOSS-Image 实测，硬约束）

**崩坏程度 = 关节折叠数 × 入画肢体数。**

| 写法 | 结果 |
|---|---|
| 双腿抬起压向胸口 + 双手按膝 + 下身入画 | ❌ 膝盖断裂、两腿融合、手错位 |
| 侧位只拍下半身，双腿抬起 | ❌ 四条腿糊成一团 |
| 侧躺，单腿弯曲，一只手在腰上 | ✅ 完整 |
| **双腿伸直向两侧自然分开，没有弯曲** | ✅ **最稳** |
| 站立腰以下，双腿并拢站直 | ✅ 结构干净 |
| 正面骑乘：双手撑在对方躯干、双腿分跪两侧、低头看镜头 | ✅ 实测稳（MOSS 5B 与 Qwen 都能出，手和腿全在） |
| 侧躺，一条腿伸直一条腿微屈，一只手放在两腿之间 | ✅ 稳（自慰类首选，MOSS 出得干净） |

> **「MOSS 5B 多肢体交叠必崩」这条被推翻了一半**（实测）：崩的是**叠在同一个平面上、还要各自折叠**的姿势（压胸+按膝）；**骑乘这种有明确上下层次**的交叠反而不崩——一层压一层，模型能分得清谁在哪。判据不是「肢体数」，是「肢体在画面里有没有清晰的空间层级」。

四条规避：

1. **少折叠**：用「伸直 / 并拢 / 自然分开」，不要「压向胸口 / 抱膝 / 折叠」
2. **少肢体**：一帧最多两双腿 + 一只手，别同时要「双手按膝」和「下身入画」
3. **给边界**：「两条腿分开，中间留出空隙」比「双腿抬起」安全，模型需要知道哪儿断开
4. **拆图**：复杂姿势拆两张，一张拍脸一张拍结合处

负向必加：
```
多余肢体, 三条腿, 断肢, 融合的身体, 扭曲的关节, 变形的大腿, 多手, 多脚
```

适用模型：5B 级 DiT（MOSS-Image）最敏感；SD 1.5 次之（表现为多指、长颈）；更大的模型宽松些但仍需遵守。**这条不是提示词技巧能补的，只能靠改构图绕开。**

### 4.5 用姿势库当底图（实测过，有边界）

本机有 `$POSE_GALLERY`（线稿骨架，分类含**传教士/后入/骑乘/侧卧/跪立四肢着地**，每姿势 5 视角含**俯视**；张数与分类现场取）。检索与调用见 skill `person-asset-library`。

**实测结论（SD 1.5 + majicMIX）：这条路在双人构图上不可靠。**

| denoise | 结果 |
|---|---|
| 0.75 | 结构保住了，但**整张出黑白**——线稿灰度污染了色彩，负向压 `monochrome` 也压不住 |
| 0.84 | 彩色了，但**姿势散掉**（腿搭肩变骑乘）、**双人塌成单人**（SD 1.5 会把两个人合成一个） |

根因：线稿是黑白 + 双人轮廓，SD 1.5 的 img2img 既没法从灰度里恢复色彩，也没法从两个交叠的轮廓里分出两个人。

**能用的场合**：单人性感系（`full_sexy_*`）的姿势图，denoise 0.55–0.65，没有双人合并问题，姿势能保住。

**要真正锁住双人骨架，只有 ControlNet**：`openpose` 或 `lineart`。

权重已补齐（`body_pose_model.pth` / `hand_pose_model.pth` / `facenet.pth`，均从 `hf-mirror.com/lllyasviel/Annotators` 取，`torch.load` 验过键名）。**落点不是 `annotator\openpose\`，是 `annotator\downloads\openpose\`**——`annotator\annotator_path.py` 里 `models_path` 默认 `annotator/downloads`，`openpose\__init__.py` 再拼一层 `openpose`。放到代码目录旁边等于没放，SD WebUI 不会报错，只会静默重新去下载。

剩下的约束**已被推翻（实测）**：DSH 的 `sd_txt2img` 工具确实不认 `alwayson_scripts`，但**直接 POST `/sdapi/v1/txt2img` 可以**，ControlNet 单元照样进得去。整条链不需要开页面：

```python
payload = {
    "prompt": "...", "negative_prompt": "...",
    "steps": 28, "cfg_scale": 6.5, "width": 768, "height": 512,
    "sampler_name": "DPM++ 2M", "scheduler": "Karras", "seed": SEED,
    "alwayson_scripts": {"ControlNet": {"args": [{
        "enabled": True,
        "input_image": base64_of_skeleton_png,   # module="none" 时这就是检测图本身
        "module": "none",
        "model": "control_v11p_sd15_openpose_fp16 [73c2b67d]",
        "weight": 0.85, "resize_mode": 1, "low_vram": False,
        "processor_res": 768, "guidance_start": 0.0, "guidance_end": 1.0,
        "control_mode": 0, "pixel_perfect": True}]}}
}
```

**骨架从哪来**：`POST /controlnet/detect`（`controlnet_module=openpose_full`）从任意一张图抽即可（骑乘正面用 body 18 点）。注：早期记录的 `pose_cowgirl_skeleton.png` 早已不存在，别照那个找。

**两个坑**：

- `sampler_name` 只能填 `/sdapi/v1/samplers` 返回的裸名（`DPM++ 2M`），Karras 是独立的 `scheduler` 字段，写成 `DPM++ 2M Karras` 直接 404 `Sampler not found`。
- **ControlNet 只约束它认得出的那个人**。单张骨架里没有男方，所以出图会丢掉 POV 里的「他在场」——男方的视觉存在得靠 prompt 或第二个 ControlNet 单元补，别指望 openpose 帮你放进去。

## 5. 三套构图范式（采样样例，只供拆解）

> 下面是 SD 1.5 口径的构图范式，只用于拆解机位、光位与构图关系，**不是可原样照抄的填空模板**；原创出图按 `prompt-forge` §0 从白描现写，复刻参照图也按同密度写满。
>
> 三处内容的定位，别混：**本节 = SD 1.5 口径的构图骨架（768×512）**；**§9 = Qwen-Image 口径的实跑成品（832×1216，含裁切防崩与 cfg3 负向）**；`references/03` 的五节 = 下面这些范式的原始采样记录（PH 封面逐张测量）。改一处不必三处同步——它们是「摘要 / 变体 / 原始数据」，不是同一份东西的三份副本。

### A｜俯视压腿（POV 标准式，注意 §4 的折叠限制）
```
pov from above, (90 degree top-down:1.15),
woman lying flat on white sheets, arms above head,
(legs raised, feet large in foreground:1.2), extreme foreshortening,
man's hand gripping her ankle at right edge,
bright white bedding, cool daylight, flat lighting,
24mm wide angle, amateur photo, phone camera
```

### B｜仰躺直腿（解剖最稳，优先用这个）
```
第一人称正上方俯视，女人仰躺，双腿伸直向两侧自然分开，没有弯曲，
男人身体从画面最下方入画，结合处在画面中心，
冷白日光，平光低反差，24mm 广角，真实皮肤，皮肤有汗
```

### C｜跪姿斜俯
```
pov, high angle 45 degrees looking down,
woman kneeling below camera, face tilted up toward lens,
(his thigh entering frame bottom right:1.15),
hand reaching into frame, bright white room bounce light,
shallow depth of field, candid
```

## 6. 自己采样本的方法（含网络坑）

这台机器直连 Pornhub 是 RST，必须走 Clash 的 SOCKS5，且 curl 必须带 `--ssl-no-revoke`（Windows schannel 吊销列表离线会直接握手失败）：

```bash
P="socks5h://127.0.0.1:$PROXY_PORT"
UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"
curl -sS --proxy $P --ssl-no-revoke -A "$UA" -o v.html "https://www.pornhub.com/video?c=41&page=1"
```

关键字段（都实测过）：

| 要什么 | 字段 |
|---|---|
| 分类 ID | `/video?c=<id>` 的 `<title>` 里带分类名，可批量探测 |
| 标准标签 | `categories_in_video' : '...'`（**不在 JSON-LD 里**） |
| 封面图 | `og:image`（`data-main-thumb` 已是空壳） |
| 时长 | `<var class="duration">mm:ss</var>` |

常见 ID：`41 POV · 3 Amateur · 4 Big Ass · 1 Asian · 8 Big Tits · 15 Creampie · 21 Hardcore · 35 Anal · 59 Small Tits · 67 Rough`

坑：

- TLS 抖动率约 40%，必须重试 3–5 次
- 搜索页 `/video/search?search=` 会被降级到首页，**用分类页更可靠**
- `cat_*.html` 里的标签统计别用 `awk '{print $2}'`——"Big Ass" 会被空格切碎，用 sed 输出
- 图片 CDN 也是 `phncdn.com`，走同一代理；路径含 `(` `)` `=`，用 `-o` 指定文件名

## 7. 排错

| 现象 | 先查 |
|---|---|
| 图还是像写真 | 提示词里有没有机位词；`amateur photo` 在不在最前面 |
| 光不对 | 是不是被默认的暖光先验盖住了，负向有没有压 `warm orange lamp light` |
| 手脚畸形 | §4，先减折叠、减肢体，再谈提示词 |
| 人太大/太小 | 景别词：`extreme close-up` vs `medium shot` vs `full body` |
| 一张图塞不下 | 拆成两张，别在一张里同时要脸、要手、要结合处 |

## 8. references（原始采样数据，按需读）

本 SKILL.md 只留判据。完整统计表、逐张构图记录、分类 ID 全表在 references 里，需要具体数字时再读：

| 文件 | 内容 |
|---|---|
| `references/01-词库与标签体系.md` | 时长分布、标签热度、120 个分类全表、标题词频、四类机位与三档光线 |
| `references/02-分类指纹与叙事结构.md` | 分类 ID 探测脚本、8 个分类的标签指纹对比、播放量与时长关系、标题钩子结构、地点优先级 |
| `references/03-POV构图与解剖安全.md` | 8 张封面逐张构图记录、六条 POV 规律、解剖崩坏的实证对照、三套构图范式（只供拆解） |

读取时机：SKILL.md 的判据不够用时（要具体数值、要分类 ID、要原始对照表）。日常出图只看 SKILL.md 就够。

## 9. Qwen 实测要点（实跑，只供拆解）

验证环境：Qwen-Image-2.1 越狱版 + `nsfw_qwen_21` LoRA 1.0，工作流 `$WORKSPACE\\ComfyUI\我的工作流-Qwen21越狱版-negcfg3.json`，25 步 / cfg 3.0，832×1216 或 1216×832，单张约 200 秒。接线与模型说明在 `comfyui-image-workflows`，本节只写「怎么让它不崩、怎么出成品」。

> 下面的成品样例是实跑记录，用来拆「哪些词兑现了、哪些词崩了」，**不是原创模板**；原创按 `prompt-forge` §0 现写，不得照抄或改几个词复用。

### 9.1 防崩第一原则：用景别把易崩部位裁出画面

这是本轮最大的改进，**优先级高于 §4 的减肢体**。实测崩坏集中区是**脚趾、脚踝、折叠的膝盖、翘起的臀部**——不是手。手 Qwen 画得最好，脚趾最差。

| 做法 | 结果 |
|---|---|
| 跪姿翘臀 + 小腿入画（旧）| ❌ 臀部和小腿融合成一块，多出一段腿 |
| **画面下缘切在小腿中部、脚完全在画面外**（新）| ✅ 一次就对，零畸形 |
| **画面下缘切在大腿根部、膝盖以下全出画**（骑乘特写）| ✅ 一次就对 |
| **只拍到肩和上胸**（侧躺/口交特写）| ✅ 一次就对 |

提示词的写法是**把裁切线明说出来**，Qwen 中文服从度高，照写就生效：

```
特写构图，画面下缘切在小腿中部，两只脚完全在画面外看不到
特写构图，只拍到腰部以上，画面下缘切在大腿根部，膝盖和小腿完全在画面外
侧面近景，只拍到肩膀和上胸，胸部以下全部出画
```

配套：**一帧只留两双腿 + 一只手**；画面里出现了谁的肢体要交代清楚（"男人的腹部和双腿从画面下方入画，胸以上不在画面里"），否则模型会把肢体接到错的人身上。

### 9.2 cfg 必须提到 3.0，负向才真正生效

cfg=1.0 时负向分支在数学上被完全丢弃（实测像素差 0.0），写多少词都白写。用 negcfg3 工作流：节点 4 填 `negative_prompt`、`KSampler.negative` 接 `["4", 1]`、cfg 3.0。代价 116s → 217s。

本轮验证有效的中文负向词（可按需取用；负向词素可复用，正向仍须现写）：

```
多余肢体，三条腿，多余的脚，多出来的手，多余手指，畸形的手，畸形的嘴，
扭曲的嘴唇，两颗头，多出来的头，融合的面部，错位的人脸，牙齿错乱，
解剖错误，两个人融合成一团，卡通，动漫，插画，3D渲染，塑料皮肤，过度磨皮，文字，水印
```

口交/面部特写再补：`一条腿搭在肩上，来源不明的肢体`——不加这句，侧躺镜头会凭空多出一条横在肩上的腿。

### 9.3 实跑成品样例（只供拆解，不得照抄）

**A｜骑乘特写（最稳，脸+结合处同框）**
```
第一人称视角，躺在床上从下往上看，特写构图，只拍到腰部以上，画面下缘切在大腿根部，膝盖和小腿完全在画面外，
一个二十出头的娇小东亚女生跨坐在镜头上方，双手撑在男人胸口两侧，低头看向镜头、眼神迷离，
黑色长直发垂下来，圆脸、大眼睛、嘴唇张开、脸颊潮红、锁骨和额头有汗珠，皮肤白嫩真实有毛孔，
全身赤裸，小巧的胸、肚脐、小腹和耻部正对镜头，一个成年男人的一只手扶在她腰侧，男人的胸口从画面下方入画，
冷白日光、白墙白床单反光、平光低反差几乎没有影子，手机随手拍的业余照片、浅景深、真实照片质感
```

**B｜正上方俯视（全身敞开，脚裁出画）**
```
第一人称正上方九十度俯视，特写构图，画面下缘切在小腿中部、两只脚完全在画面外看不到，
一个二十出头的娇小东亚女生仰躺在凌乱的白色床单上，黑色长直发散在枕头上，圆脸大眼睛、嘴唇微张、脸颊潮红、身上出汗，
皮肤白嫩真实有毛孔和细微瑕疵，全身赤裸，小巧的胸，双腿自然向两侧分开、没有弯曲、中间留出空隙，私处正面清晰，
一个成年男人的身体从画面最下方俯身贴上来，男人的手臂从画面底部进入，
冷白日光、白墙白床单反光、平光低反差，广角透视、手机业余照片、浅景深、真实照片
```

**C｜口交特写·正上方（抬头看镜头，最直接）**
```
第一人称视角，趴着从正上方往下看，近距离特写，画面只有她的头部、肩膀和男人的下半身，
一个二十出头的娇小东亚女生跪在男人两腿之间，抬起头看向镜头，嘴里含着男人的阴茎，嘴唇包住，脸颊鼓起，
她的长发被一只手从后面抓住，几缕碎发贴在脸颊上，眼睛向上看着镜头、眼角泛红、脸颊潮红、额头有汗，
她的两只手扶着男人的大腿根部，男人的腹部和双腿从画面下方入画、胸以上不在画面里，
白色床单背景，冷白日光、白墙反光、平光低反差、浅景深、真实皮肤毛孔和汗水、手机随手拍的业余照片
```

**D｜口交特写·侧面（解剖最干净，适合挑脸）**
```
侧面近距离特写，画面只到她的头、肩膀和男人的下半身，
一个二十出头的娇小东亚女生跪着低头，侧脸对着镜头，嘴里含着男人的阴茎，嘴唇被撑开，鼻子几乎贴到腹部，
黑色长直发垂下来，眼睛半闭、睫毛很长、脸颊泛红、皮肤白嫩有毛孔和汗珠，
她的一只手扶着男人的根部，男人的小腹和大腿从画面右侧入画，
白色床单，冷白日光从窗帘透进来、平光低反差、极浅景深、真实照片质感、轻微噪点
```

### 9.4 交付口径

- 一次出 3 张不同景别（正俯 / 侧 / 特写），让用户挑脸，别只给一张。
- **报 seed**：用户满意后要靠这个 seed 保证同一个人脸不漂；换 seed = 换人。
- 出图落 `ComfyUI\output\`（唯一出图点）；要在对话内联展示，先把图从 output 复制/移到工作区，再写 `![说明]($WORKSPACE/工作区/xxx.png)`（正斜杠），不需要 `/sd-image/` 路由。
- 服务被后台任务收尾带走时，用独立进程拉起，见 `comfyui-image-workflows` §1。
- **本机隐私执行流**：`$TOOLS_DIR\run.py` + `promptlib\` 已封装本地 preset 流（默认 cfg3、`--list/--check`、提示词不回显；当前 preset 用 `--list` 现场看）。preset 只作复刻/固定系列/对照，原创仍按 `prompt-forge` §0 现写；用法见 `$TOOLS_DIR\文档\NSFW生图流-使用手册.md`。

### 9.5 迭代顺序（照这个顺序改，别乱试参数）

1. 先加裁切线（§9.1）—— 解决 80% 的畸形
2. 仍崩 → 减肢体数量、删掉多余描述
3. 仍崩 → cfg 提到 3.0 上负向词
4. 最后才动步数/采样器，那两个对解剖基本无效
