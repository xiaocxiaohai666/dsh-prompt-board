---
name: person-asset-library
description: 本机人物出图素材检索（多套并行，非唯一源）：真实影像构图库 $ASSET_ROOT（正向按部位/机位/光型分，反向为崩点样本）＋姿势线稿库 $POSE_GALLERY（img2img/ControlNet 底图）＋ComfyUI_RandomPerson 发型/发色/身材/服装词库。触发：要出图/画图/生成图片前先查库、出图前先看素材、写提示词前查正向词与反向词、找参考图、构图参考、机位参考、光型参考、找姿势、姿势库、崩点、负面样本、正向素材、反向素材、<采集目录>、$ASSET_ROOT、头发库、换发型、改发色、身材、体型、胸部局部、乳晕乳头、私处结构、随机人物、RandomPerson、选哪张图当参考图、参考图把手带糊了、真片还是线稿。不触发：出图参数与工具调用（走 stable-diffusion）。
metadata:
  version: "1"
---

> **通用化说明**：本文件原为作者本机环境（Windows 单机 + 本机 ComfyUI / SD WebUI）的实录，后来只做了脱敏与占位符化，判据与方法未改动。
> 文中的绝对路径已换成占位符，按自己的环境替换即可：
> `$COMFY_ROOT` = ComfyUI 安装目录（含 `models/`、`input/`、`output/`、`custom_nodes/`）；`$COMFY_PORTABLE` = Windows 便携包根（含 `python_embeded/`）；
> `$SD_ROOT` = Stable Diffusion WebUI 根；`$OUT_DIR` = 出图落盘目录；`$ASSET_ROOT` = 自建真片/构图素材库；`$POSE_GALLERY` = 姿势线稿库；
> `$TOOLS_DIR` = 本机辅助脚本目录；`$WORKSPACE` = 工作区；`$PYTHON` / `$ADB` / `$NODE` = 解释器、adb 与 node 可执行文件；`$PROXY_PORT` = 本机代理端口。
> `127.0.0.1:8188`（ComfyUI）、`127.0.0.1:7860`（SD WebUI）是默认本机端口，未做替换。

# 本机人物出图素材库

**三套资产，互不替代**——没有哪一套是"唯一素材库"，各自管不同的事：

| 套 | 位置 | 是什么 | 什么时候用 |
|---|---|---|---|
| **真实影像参考库** | `$ASSET_ROOT\` | 真片截图，正向（按部位/机位/光型分）+ 反向（崩点样本）；张数现场 `find` 取 | 定机位、定光型、找接触点构图、取崩点写负面词 |
| **姿势线稿库** | `$POSE_GALLERY\` | 线稿素体（张数与分类现场取，见 §2.2），每姿势 5 视角 | img2img / ControlNet 锁骨架 |
| **人物属性词库** | `ComfyUI_RandomPerson\data\` | 发型/发色/身材/服装 17 类 JSON 词条 | 写人物描述的取词 |

- **出图**（skill `stable-diffusion` / `comfyui-image-workflows`）：模型、采样器、提示词骨架、重绘幅度、落盘规则。
- **构图判据**（skill `adult-framing`）：机位/光位/画幅/解剖安全。真片库是那些判据的**原始出处**，要具体样本回这里取。

参数表不在此重复，一律回 `stable-diffusion` 取。

**写正向提示词前先加载 skill `prompt-forge` 并遵守其 §0 硬规**：不管哪种生图方式，原创与复刻提示词同密度；原创从白描现写，不得套模板或复用旧词句。速查卡里的骨架只作检查清单，不是填空模板。

## 0. 分派

| 需求信号 | 去哪 |
|---|---|
| 找参考图、这个机位长什么样、光怎么打的 | §1 <采集目录> 真片库 |
| 崩点、负面样本、这条负面词对应哪种崩 | §1.3 反向库 |
| 找姿势、这个动作叫什么、有没有坐姿/回头/躺的参考 | §2.3 姿势库检索 |
| 想看图挑图（线稿） | §2.4 画廊 |
| 按某张姿势图出图 | §3.1 img2img 直接吃 |
| 严格锁骨架、要 ControlNet | §3.2 |
| ComfyUI 里怎么选姿势图 | §3.3 |
| 换发型 / 发色 / 发长 / 加胡须 | §4.2 + §4.4 |
| 改体型、肩膀、胸围 | §4.3（先看默认 off 的坑） |
| 随机一个人物描述 | §4.4 直接查 JSON，不必开 ComfyUI |
| 出图参数、CFG、重绘多少 | 转 `stable-diffusion` / `comfyui-image-workflows` |
| 构图、机位、光位、画幅，或出图显得假 | 转 `adult-framing` |
| **要出图 / 画一张 / 写提示词** | **先走 §0.5 的四步，再动笔** |
| **当参考图用哪张图、真片还是线稿** | **§3.4** |

### 0.5 出图前必须先查库（硬规则）

**先看素材，再写词。不许凭空想。**

出任何一张图之前，四步走完，一步不跳：

1. **查速查卡** — `文档\速查\PROMPT速查.md`（五段骨架、身材四层、§2.1 胸部局部层、私处九件套）+ `PROMPT速查-迷你.md`（一屏版、验收九条）；只查词素、结构与验收项，整段正向词按 `prompt-forge` §0 现写，不照抄卡片
2. **查正向样本** — 按要画的部位翻实拍图：胸→`正向\胸部\`、私处→`正向\阴部\`、接触点→`正向\刚到那里\`、液体→`正向\爱液\`、机位→`正向\其他\构图机位\`、光型→`正向\其他\光\`
3. **查反向崩点** — `反向\` 对应类别，看同类构图崩成什么样，据此写负向词（见 §1.3）
4. **才写提示词**，写完回头核：每个细节能不能在样本里指到一张实拍图

**判据一句话**：提示词里每一个「真实感细节」，都必须能在库里指出来源。指不出来的删掉——**凭印象编的细节比不写更糟**。

两个真实翻车实例：

| 错法 | 结果 |
|---|---|
| 只写「小巧的胸廓」，漏掉局部层 | 出图乳头乳晕全没有，胸是一片抹平的皮肤。负向写「没有乳头」救不了，正向没写就画不出来 |
| 凭想象写「能看见极浅的青色血管」 | 出暴起的蓝色静脉，瘆人失真。实拍样本里胸部根本没有可见血管 |

**通则**：加细节前先去库里找一张实拍对照。分不清的时候回库里翻图，不要推理。

### 0.6 出完图必须验收（别自己夸自己）

图出来先对照，**不要看一眼觉得「挺好看」就交**。按 `PROMPT速查-迷你.md` 的**验收九条**逐条过：

> 不对称 / 液体有方向 / 接触有阴影线 / 布料受力变形 / 单一光向 / 瑕疵配平 / 器官数量 / 手三条线 / 脚趾数

再补两条本轮实测最常翻车的：

| 查什么 | 怎么判 |
|---|---|
| **该有的部件在不在** | 乳头、乳晕、肚脐、手指、脚趾，逐个点数。缺了就是正向漏写，不是模型问题 |
| **多出来的部件在不在** | 三条腿、多一只手、两颗头。有就加负向并减肢体 |

判不准的，拿 `反向\` 同类崩图对照——比只看文字判据准（§1.3）。

**报结果时说缺陷**：哪块崩了、哪块糊了、下次怎么改，一起说。只说「画好了」等于没验收。

**双人姿势图的实际边界（实测）**：`pair60_*` 这类双人线稿走 img2img，denoise 0.75 会出黑白（线稿灰度污染），0.84 会姿势散掉 + 双人塌成单人。**单人性感系（`full_sexy_*`）反而稳**，denoise 0.55–0.65 能保住姿势。要锁双人骨架只能上 ControlNet openpose（见 §3.2）。细节与规避写在 `adult-framing` §4.5。

## 1. 真实影像参考库 `$ASSET_ROOT\`

平板采集的真片截图，已重整为**正向 / 反向**两分。平板侧同一份在 `/sdcard/Download/<采集目录>`（**平板上的目录名仍是 <采集目录>，电脑上是 $ASSET_ROOT，别按同一个名字找**）。

### 1.1 结构

```
$ASSET_ROOT\
├── 正向\        可用参考
│   ├── 阴部\  胸部\  服装\  刚到那里\  爱液\  其他\
│   └── 其他\ 下分十个子目录：光 / 动作与液体 / 场景 / 手部 / 杂项 /
│                 构图机位 / 版式 / 短剧与杂项 / 群像 / 表情
│                 （另有散图直接躺在 其他\ 根部，不属任何子目录）
├── 反向\        崩点样本
│   └── 原始 / 脸部 / 手部 / 私处 / 材质 / 比例 / 多人 / 穿模 / 肢腿 / 液体 / 其他
├── 文档\        笔记\  速查\  索引\
├── 工具\        素材检录.html（单文件检索页，按需打开）
├── 归档\        历史 tar / zip / apk
├── AGENTS.md    库内工作约定（加图四步、目录纪律、adb 坑）
├── 目录说明.md  结构说明与归类规则
└── 整理映射-1122.txt   11-22 整理的原路径 → 新路径
```

**张数一律不写在本文件**——加图就漂。要数量现场取：

```bash
cd $ASSET_ROOT && find 正向 -name '*.jpg' | wc -l && find 反向 -name '*.jpg' | wc -l
for d in 正向/*/ 正向/其他/*/ 反向/*/; do printf '%-16s %s\n' "$d" "$(ls -1 "$d"*.jpg 2>/dev/null | wc -l)"; done
```

两个特殊分类：

- **刚到那里**——插入接触点那一瞬，机位贴着结合处，常以四肢/大腿/膝弯夹框把接触点推到画面正中。做「接触点构图」直接翻这里。
- **爱液**——有明确液体形态（白浆成团/拉丝/滴落/液珠/湿亮成膜/泡沫）且液体是视觉重点。**从其他分类复制而来，原图仍在原处，允许重复**，文件名带来源前缀（`阴部__xxx.jpg`）。查重时别把它当独立来源。

### 1.2 检索：走检录工具，不要 walk 磁盘

`工具\素材检录.html` 是单文件网页，双击即用，**全库每条记录都在内** + base64 缩略图内嵌，按**库 / 部位 / 机位 / 光型 / 崩点**五维筛选（同维 OR，跨维 AND），顶部搜索框搜文件名与崩点关键词。

**它体积大（几 MB 级，现场 `ls -lh` 取），塞进上下文等于烧光整轮**——只在需要按标签检索时打开，不自动读、不主动提。

「库」维直接分正向 / 反向；卡片右上角徽标区分 `小鱼`（人工描述最全）、`未索引`（反向库，描述由文件名反推）、`原件`（`raw_xy_*` 无损件）、`副本`（`爱液/` 跨分类副本）。

不要用文件名猜内容：命名里带构图与要点描述（`xiaoyu_r1_09_私处正面夹框_无码外阴湿亮白浆丝.jpg`），但**只有进了 `文档\索引\INDEX.md` 的图才有完整描述**。索引条目格式是 `- \`文件名\``，需要精确描述时按关键词 grep 索引：

```bash
cd $ASSET_ROOT && grep -n '窗光\|压胸\|骑乘' 文档/索引/INDEX.md | head -20
```

索引顶部统计表是**硬约束**：各目录张数必须与磁盘一致，章节标题括号里的数字同样要对得上磁盘。`文档\索引\` 里还有 `1_INDEX.md`、`INDEX-旧三目录版.md`、`统计-200.md`——**只有 `INDEX.md` 是现役**，其余是历史，路径已失效。

**查重按「最小子文件夹」判**：同一个叶子目录内不允许出现内容相同的两张图，MD5 一致即删一份——留 `编号_分类名_描述.jpg` 规范命名那份，删 `编号_账号名_描述.jpg` 旧命名那份。**跨目录的副本是刻意保留的**：`爱液/`（跨分类主题副本）、`反向/原始/`（与已分类目录并存的原图池）、`raw_xy_*`（与 `xiaoyu_r1_*` 互为无损原件与重编码版）。这三类删了会丢入口或掉画质，不要当重复删。删图后必须同步清掉别处的 `（同图：…）` 悬空标注，再跑 `update.py` 确认「失效索引 0」。

### 1.3 反向库怎么用

反向库不是废图，是**负面词与验收的对照样本**，按崩点分 **9 类**（类别码 H/L/G/F/M/Q/T/X/P，权威表在 `文档\笔记\负面素材-崩点分类.md`）。`反向\其他\` 是杂项、`反向\原始\` 是未逐个标注的池子，这两个不算类别。

- 要写负面词 → 先看 `文档\笔记\负面素材-崩点分类.md` 的九问表，再看对应类别的图确认「崩成什么样」。
- 验收出图 → 拿同类崩图对照，比只看文字判据准。
- `反向\原始\` 是还没逐个标注的池子，要挑典型再进对应类别。

### 1.4 速查卡（做图前先看这三页，别翻 1000+ 行笔记）

| 文件 | 内容 |
|---|---|
| `文档\速查\PROMPT速查.md` | 五段骨架、身材四层、私处九件套、动作三段 |
| `文档\速查\PROMPT速查-迷你.md` | 手机一屏版：机位四选、光二分、真实感三样、验收九条 |
| `文档\速查\PROMPT卡-1119.md` | 单页卡片版 |

### 1.5 加图流程（库内 AGENTS.md 的硬约束，改库前必读）

任何一次加图必须走完四步，缺一步等于没入库：

1. **归位** — 进 `正向\` 对应子目录或 `反向\` 对应崩点类别。拿不准进 `正向\其他\杂项\`。**根目录、`正向\` 根、`反向\` 根都不许直接放图。**
2. **进索引** — 在 `文档\索引\INDEX.md` 对应分类章节追加 `- \`文件名\``，写明机位、光型、崩点。只放图不进索引 = 不存在。
3. **跑更新** — `$PYTHON $WORKSPACE/素材检录\tools\update.py`（平板有新图先 `--pull`，要推回平板 `--push`）。判据只有一条：`[2/6]` 行的**「失效索引」必须是 0**。
4. **回推** — 带 `--push` 会自动把 `素材检录.html` 推回平板。

脚本已按 `正向/反向` 结构改好（实测跑通，全库进页无遗漏；张数会随加图变化，勿当恒值）。`[2/6]` 行各数含义不同，只有一个是错：

| 数 | 含义 | 是不是问题 |
|---|---|---|
| **已索引** | INDEX.md 有条目、磁盘也有 | — |
| **未索引** | 磁盘有、INDEX.md 没条目（绝大多数在 `反向/`，该库不进索引是设计） | 不是错，工具照常检索，带 `未索引` 徽标 |
| **原件** | `正向/其他/raw_xy_*` 无损件 | 正常 |
| **副本** | `正向/爱液/*` 跨分类副本 | 正常 |
| **失效索引** | INDEX.md 有条目、磁盘没文件 | **必须 0** |

**INDEX.md 只覆盖 `正向/`，`反向/` 不进索引，这是设计**：章节名已与磁盘目录对齐，章节计数 = 磁盘实测。脚本按**文件名**匹配（全库文件名无重复，现场 `find | wc -l` 与 `sort -u` 比对可验），不按路径比。所以新图**不补索引也能跑出检录页**，只是缺人工描述、描述从文件名反推。补索引是为了检索质量，不是前置条件。

### 1.6 adb 取图的两个坑（本机踩过）

串号 `<设备串号>`，adb 在 `$ADB`。

1. **每条命令加环境前缀**，否则 `/sdcard/...` 被 MSYS 改写：`MSYS2_ARG_CONV_EXCL='*' MSYS_NO_PATHCONV=1 adb shell "..."`。
2. **拉整个目录不要用 `adb pull <dir>`** — 中文名会报 `Illegal byte sequence` / `Invalid empty pathname`，只下来零星几个文件。正确做法：设备侧 `tar` 打包 → 拉单个 tar → 本地 Python `tarfile` 按 UTF-8 + surrogateescape 解包。Windows 自带 `tar.exe` 同样解不出中文名，别用它。

## 2. 姿势线稿库

### 2.1 位置（三处指向同一批文件）

| 位置 | 形态 | 用途 |
|---|---|---|
| `$POSE_GALLERY\` | **母本**。`img\` 原图 PNG（900×1200）、`thumbs\` 缩略图 JPG（300×400）、`data\` 元数据、`index.html` 画廊 | 唯一真实副本 |
| `$COMFY_ROOT\input\pose-gallery\` | **硬链接**逐个指向 `img\` 下的图 | ComfyUI `LoadImage` 下拉可见 |
| `$SD_ROOT\pose-gallery` | **目录联接**（junction）→ `$POSE_GALLERY\img` | 文件管理器里挑图拖进 WebUI |

改图只改母本。另外两处是视图，不额外占空间，也不要往里写东西。硬链接条数与 junction 指向关系都可现场验：`python -c "import os;print(len(os.listdir(r'$COMFY_ROOT/input/pose-gallery')))"`，`Get-Item '$SD_ROOT\pose-gallery' | Select LinkType,Target`。

### 2.2 命名规则

`<体系>_P<编号>_<视角>.png`，例：`full_sexy_P001_front.png`

| 体系前缀 | 含义 |
|---|---|
| `full_sexy` | 全身单人・性感系 |
| `full_single` | 全身单人・标准系 |
| `upper80v2` | 上半身单人 |
| `pair60` | 双人组合 |

视角 5 种，文件名 / 中文 / 含义：`front` 正面、`diag` 斜侧、`high` 俯视、`low` 仰视、`side` 侧面。每组姿势都有 5 个视角，同姿势换视角只改后缀。

分类与姿势名以 `data\pose-zh.json` 为准（体系数、分类数、组数、张数都会随增删漂移，不在此记）。现场复核，一条命令出总数与体系分布：

```bash
python -c "import os,glob,collections;print('total',len(glob.glob(r'$POSE_GALLERY/img/*.png')));print(dict(collections.Counter(os.path.basename(p).split('_P')[0] for p in glob.glob(r'$POSE_GALLERY/img/*.png'))))"
```

### 2.3 检索（不用开画廊，直接查 JSON）

`data\pose-zh.json` 每条含：`id / 体系 / 姿势编号 / 分类 / 姿势名称 / 角度 / 缩略图 / 原图 / 检索`。`检索` 字段是拼接好的中文关键词串，做模糊匹配用它。

```bash
python - <<'EOF'
import json
rows = json.load(open(r'$POSE_GALLERY\data\pose-zh.json', encoding='utf-8'))
kw = '坐'                      # 换成要找的词
for r in rows:
    if kw in r['检索'] and r['角度'] == '正面':
        print(r['id'], '|', r['体系'], '|', r['分类'], '|', r['姿势名称'])
EOF
```

- `id` 去掉后缀就是 `img\` 里的文件名，可直接拿去出图。
- 按体系筛：`r['体系'] == '全身单人・性感系'`。按分类筛：`r['分类'] == '坐姿'`。视角筛：`r['角度'] == '正面'`。
- 只想要一个代表图就固定 `角度 == '正面'`，否则同一姿势会返 5 条。
- 日文原始数据在 `data\pose.json`（字段为 `系統` / `分類` / `ポーズ名` / `アングル`），中文查不到再回退日文。

### 2.4 浏览挑图

双击 `$TOOLS_DIR\打开AI姿势图库.cmd`，起 `http://127.0.0.1:8799/`（python 静态服务，指向母本）。支持体系页签、分类筛选、5 视角切换、`/` 聚焦搜索、原图下载。

画廊必须走 http，直接双击 `index.html` 会白屏（`fetch` 被 `file://` 拦）。关掉那个最小化命令行窗口即停服务。

不给图只给 id 也够用 —— 用户报 id 时不必先截图确认。

## 3. 姿势接进出图

### 3.1 img2img 直接吃（唯一在 API 侧能走通的路）

`sd_img2img` 的 `image` 参数接受**绝对本地路径**，DSH 插件本身会读文件转 base64：

```
sd_img2img(
  image="$POSE_GALLERY\img\full_sexy_P016_front.png",
  prompt="<完整人物描述，不是姿势名>",
  denoising_strength=0.6,
  width=576, height=768
)
```

三条硬约束：

1. **插件 payload 里没有 ControlNet**。`runGeneration()` 只组 `prompt / negative_prompt / steps / cfg_scale / width / height / seed / batch_size / sampler_name`，img2img 追加 `init_images` 与 `denoising_strength`，没有 `alwayson_scripts`。想加 ControlNet 只能开 WebUI 页面手动跑，API 加不进去。
2. **尺寸按原图比例给**。母本 900×1200 = 3:4，出 576×768 或 768×1024；给 512×768 会拉伸。宽度高度都必须是 8 的倍数。
3. **prompt 要写完整人物**，不能只写「坐姿」。img2img 保的是结构，内容按 prompt 重画。姿势名只用来挑图，不进提示词。

`denoising_strength` 取值：

| 目的 | 值 |
|---|---|
| 只要姿势轮廓，人彻底换 | 0.65–0.75 |
| 借姿势 + 保留服装/体型大致走向 | 0.55–0.65 |
| 同一张图换脸/换发色，构图不动 | 0.30–0.45 |

超过 0.8 姿势就散了，低于 0.3 会明显看出原图痕迹。可复现靠 `seed`，出图后按 `stable-diffusion` 的规则回报 seed 与路径。

### 3.2 WebUI 页面 + ControlNet（权重已补齐，落点在 downloads）

| 件 | 状态 |
|---|---|
| 模型 `models\ControlNet\control_v11p_sd15_openpose_fp16.safetensors` | ✅ 在 |
| 预处理器代码 `extensions\sd-webui-controlnet\annotator\openpose\` | ✅ 在 |
| 预处理器权重 `body_pose_model.pth` / `hand_pose_model.pth` / `facenet.pth` | ✅ 在（`annotator\downloads\openpose\`） |

核在位一条命令：

```bash
ls "$WORKSPACE/stable diffusion/SD.4.8/SD.4.8/extensions/sd-webui-controlnet/annotator/downloads/openpose/"
```

**落点是 `annotator\downloads\openpose\`，不是 `annotator\openpose\`**——`annotator_path.py` 里 `models_path` 默认 `annotator/downloads`，`openpose\__init__.py` 再拼一层。放到代码目录旁边等于没放，SD 不报错，只会静默重新去 GitHub 下载（表现为选预处理器一直转圈）。国内直连 GitHub 走不通，用 `gh-proxy.com` 前缀或 hf-mirror。

用法：页面里选 `OpenPose` + `openpose_full`（写 `openpose` 会静默不生效），权重 0.6–0.9，配合 img2img 的 denoise 0.5–0.7。API 侧走 `alwayson_scripts` 直 POST，写法见 `adult-framing` §4.5。


`models\ControlNet` 做过裁剪，模型会随增删漂移，本文件不维护保留/已裁清单。用前先 `ls models\ControlNet` 现场取，缺了重新下载。注意 `duchaitenniji_cuteV235` 是完整 SD 1.5 checkpoint，不是 ControlNet。

### 3.3 ComfyUI 侧

- `LoadImage` 下拉里显示为 `pose-gallery/xxx.png`，可搜索、可直接加载。实测加载 `pose-gallery/full_sexy_P001_diag.png` 得 tensor `(1, 1200, 900, 3)`。
- 能选到子目录的图，是因为 `ComfyUI\nodes.py` 的 `LoadImage` 已被改成 `os.walk(input_dir, followlinks=True)` 递归扫描。**升级 ComfyUI 会覆盖**，判据：`grep -n "os.walk(input_dir" ComfyUI\nodes.py` 无输出就是被还原了。备份为 `nodes.py.bak-pose-gallery-20261028`。
- 不能用 junction 挂目录：`folder_paths.get_annotated_filepath` 会 realpath，判定越出 input 目录直接抛 `ValueError: Invalid file path`——能列出来但读不了。硬链接是真实文件节点，没这问题。
- `ComfyUI\models\controlnet\` 里只有占位文件，没有实际模型。ComfyUI 侧同样跑不了 ControlNet，除非把 SD 那边的模型共享过去（复制或硬链接，别移动）。

ComfyUI 侧的出图模型与工作流调用（Qwen-Image-2.1 / MOSS-Image / Krea2，8188 + `/prompt`）见 skill `comfyui-image-workflows`。姿势图进 ComfyUI 只有一步：`LoadImage` 选到 `pose-gallery/` 下的文件，往后的采样与落盘归那个 skill。

#### 3.4 真片 / 线稿当参考图，选哪套（2026-12-09 实测校准）

Qwen-Image-2.1 的参考图是 **VAE 编码成 latent 拼进序列**，它带过来的东西远超「姿势」一项。选哪套素材，取决于你想让它带多少：

| 你要的 | 选哪套 | 会一起被带过来的 |
|---|---|---|
| 只借**骨架几何** | 姿势线稿库 | 灰度污染（出图偏黑白）、纯轮廓、无服装信息 |
| 借**姿势 + 机位 + 光型 + 接触点** | 真片库（按部位/机位分的那批） | 服装、肤色、场景、光线方向、**以及原图的手部形态（含瑕疵）** |
| 只借**姿势**、其余全换 | 真片库 + **写足提示词** | 提示词写得不够时它会连服装场景一起给（见 `comfyui-image-workflows` §3.1c） |

**实测结论，三条：**

1. **真片库的图，本身的手部质量会被继承。** 原图手部若被遮挡/半虚化，参考图路径把这种模糊也编码进来，出图的手会跟着软。**要出稳手，先从真片库里挑手部完整的那张当参考图**，或裁掉手部区域。
2. **真片库图的截图 UI 也会被继承。** 用手机截图当参考图时，若提示词极简，模型会把状态栏/浮层/底部图标一起画出来。**入 `ComfyUI\input\` 之前先裁掉 UI 区**（本次做法：裁掉顶部状态栏与底部导航，再等比缩到 16 的倍数）。
3. **挑参考图的新判据：看「你想保留的那一项」在这张图里有多清晰。** 想要 3/4 侧脸就挑侧脸清晰的；想要手就挑手完整的；想要某种光型就挑那光型打在主光位的。参考图会把**画面里所有清晰的东西**都带过来，不只你心里想的那一项。

## 4. 人物属性词库

### 4.1 位置与目录分工

目录 `$COMFY_ROOT\custom_nodes\ComfyUI_RandomPerson\data\`，三个子目录：`female\` 与 `male\` 各一份性别化词条，`shared\` 男女同池。类别名就是文件名去 `.json`；`face_feature` 三处都有。

条数与枚举值都不维护——插件升级、增删词条都会变。一条命令列全（类别=条数）：

```bash
cd $COMFY_ROOT\custom_nodes\ComfyUI_RandomPerson\data
python -c "import os,json;[print(g+':',', '.join(f'{f[:-5]}={len(json.load(open(os.path.join(g,f),encoding=\"utf-8\")))}' for f in sorted(os.listdir(g)) if f.endswith('.json'))) for g in ('female','male','shared')]"
```

要具体取值而不是条数，走 §4.4 的取样脚本，`random.sample` 换成遍历。

条目格式统一为 `{"label": "...", "description": "..."}`。**进提示词的是 `description`**，`label` 只在节点下拉框里用。`shared\face_feature.json` 例外，是纯字符串列表。

### 4.2 六个节点

Add Node → Random Person：

| 节点类名 | 管什么 | 输出引脚 |
|---|---|---|
| `RandomPersonNode` | 全属性合一（AIO） | `full_description` |
| `RandomPersonIdentity` | 国籍 / 肤色 / 肤质 / 年龄 | `full_identity_description` |
| `RandomPersonFace` | 脸型 / 眼 / 眉 / 鼻 / 嘴 / 面纹 / 表情 | `full_face_description` |
| `RandomPersonHair` | **发色 / 发型 / 发长 / 胡须** | `full_hair_description` |
| `RandomPersonBody` | **体型 / 肩 / 胸 / 胸围大小 & 形状** | `full_body_description` |
| `RandomPersonStyle` | 服装 / 配饰 / 妆容 / 鞋 | `full_style_description` |

输出是英文逗号片段，例 `muscular build, broad shoulders, barrel chest`，直接连 CLIP Text Encode 的 text。

### 4.3 四种模式与三个坑

每个属性有 `random`（按 seed 随机）/ `allow_list`（只从白名单抽，逗号分隔，空=全量）/ `fixed`（锁死下拉框选中的值）/ `off`（完全不输出）。改 `randomize=true` → `false` 才会认 `seed`，否则每次重抽。

**坑一：13 个属性默认 `off`**，不手动开就永远不出现：

```
skin_texture  eyebrows  face_feature  facial_hair  expression
accessories   makeup    shoulders     chest        bust_size
bust_shape    clothing  footwear
```

「怎么永远只有 slim build」就是这个原因 —— `body_type` 默认 `random` 会变，但 `shoulders` / `chest` / `bust_*` 默认关着。要写身材必须显式把 `chest_mode`、`bust_size_mode`、`shoulders_mode` 设成 `random` 或 `fixed`。

这份清单是源码常量 `DEFAULT_OFF` 的内容，升级后按 `grep -n "DEFAULT_OFF = " nodes.py` 复核。补集默认 `random`。

**坑二：年龄硬夹 ≥ 21**。库里 `age.json` 有 18–20 的条目，节点侧 `lo = max(age_min, 21)`、`age_fixed = max(age_fixed_val, 21)`，取不到。要写年轻感就用 `late teens` 之类的 `group` 描述，别指望数值。判据：`grep -n "max(age_min, 21)" nodes.py` 有输出即仍生效。

**坑三：发型与发长联动**。`_STYLE_LENGTHS` 给每个发型限定了合法发长，如 `buzz cut` 只在 `very short` / `short` 里抽，`locs long` 只在 `long` / `very long`。锁死「buzz cut + very long」这种矛盾组合会被静默改掉。判据：`grep -n "_STYLE_LENGTHS" nodes.py`；不在表里的发型对任意非 `shaved` 发长都成立。

另外：多节点串联时把各节点的 `sex` 设成同一个值，否则性别各自随机、描述打架。

### 4.4 不开 ComfyUI 也能用：直接查 JSON

写提示词时更需要「挑一个发型」，而不是跑整条工作流。直接读 JSON 取 `description`：

```bash
python - <<'EOF'
import json, random, os
base = r'$COMFY_ROOT\custom_nodes\ComfyUI_RandomPerson\data'
def pick(sex, cat, n=3):
    rows = json.load(open(os.path.join(base, sex, cat + '.json'), encoding='utf-8'))
    for r in random.sample(rows, min(n, len(rows))):
        print(f"{cat:12s} {r.get('label',''):18s} -> {r.get('description','')}")
for c in ('hair_style', 'hair_color', 'hair_length', 'body_type'):
    pick('female', c)
EOF
```

列出全部枚举值（挑词用）：把 `random.sample` 换成遍历打印即可。`shared` 目录同理，只是路径段换成 `shared`。

手写提示词时的落点：发型 2–3 个词就够（风格 + 长度 + 发色），堆超过 4 个词 SD 1.5 会互相打架；体型类一次只写 1–2 个描述（`slim build` 与 `muscular build` 同时出现会出中间态）。

## 5. 隔离红线

1. **素材只读**。不改 `data\*.json`、不改 `img\` 里的图、不在 `img\` / `pose-gallery\` 里写任何产物。要加词条只能加在 `data\<sex>\<category>.json`，改前备份，改完重启 ComfyUI 才生效。
2. **结果图不落素材目录**。落盘规则（唯一出图点 `ComfyUI\output\`）由 AGENTS.md 出图段定义，此处不重复；本 skill 只加一条局部约束：不往 `img\`、`pose-gallery\`、`ComfyUI\input\`、`$ASSET_ROOT\` 里丢任何产物。
3. **母本只有一份**。发现第二份 `img\` 或第二份 `pose-gallery` 实体副本时先报，不要手工同步。真片库同理：平板 `/sdcard/Download/<采集目录>` 与电脑 `$ASSET_ROOT` 是**同一批内容的两地副本**（平板是采集端，电脑是工作端），不是两个库；改哪边都要同步另一边。
4. **硬链接重建属高危**。清空 `input\pose-gallery\` 再重建 = 批量删除上千个文件节点，必须事先确认。动手前先记下 `ls | wc -l` 的基线，重建后数量必须与之相等，少了就是母本被覆盖过。
5. **不复制 `stable-diffusion` 的参数**。采样器、CFG、Steps、负面词以那个 skill 为唯一权威源，这里只写与素材接入相关的差异值（如尺寸按原图比例）。
6. **不动 ComfyUI 源码其它部分**。现有 `nodes.py` 只改了 `LoadImage` 的递归扫描这一处，备份在 `nodes.py.bak-pose-gallery-20261028`。
7. **真片库的结构改动要三处同改**：磁盘目录、`目录说明.md`、`文档\索引\INDEX.md` 顶部统计表。只改磁盘不改说明，下一个会话就会按过期说明找图。

## 6. 服务与端口

| 端口 | 服务 | 启动 |
|---|---|---|
| 7860 | SD WebUI API | `$TOOLS_DIR\启动-SD-WebUI-API.bat`（带 `--api --port 7860 --disable-safe-unpickle`） |
| 8188 | ComfyUI | `$COMFY_PORTABLE\run_nvidia_gpu.bat` |
| 8799 | 姿势画廊 | `$TOOLS_DIR\打开AI姿势图库.cmd` |

三个默认都不常驻。出图前先探端口，全 closed 时按上表起；只走 img2img 借姿势不需要开 ComfyUI 和画廊，开 7860 就够。SD WebUI 冷启动较慢，`sd_status` 报连不上先等再判故障。

真片库 `$ASSET_ROOT\工具\素材检录.html` 是纯静态单文件，双击即用，**不需要端口、不需要服务**。

## 7. 排错

| 现象 | 先查 |
|---|---|
| 画廊白屏 | 是不是双击了 `index.html`；必须走 8799 的 http |
| ComfyUI 里搜不到姿势图 | `nodes.py` 的 `os.walk` 补丁是否被升级覆盖 |
| `LoadImage` 报 `Invalid file path` | 是不是把 junction 挂进了 input（要用硬链接） |
| ControlNet 卡在下载 / 报预处理器失败 | 三个 `.pth` 是不是放进了 `annotator\downloads\openpose\`（不是 `annotator\openpose\`），见 §3.2 |
| 图生图出来姿势全散 | `denoising_strength` 过高；或尺寸比例与原图不一致 |
| 身材描述永远只有 slim | `shoulders` / `chest` / `bust_*` 默认 `off`，没打开 |
| RandomPerson 每次结果都变 | `randomize` 没关 |
| 节点下拉里没有发型 | `custom_nodes\ComfyUI_RandomPerson\__init__.py` 是否被加载；ComfyUI 是否重启过 |
| 描述词进提示词没效果 | 用了 `label` 而不是 `description`；或单段超 77 token 被截断 |
| 真片库找不到某张图 | 先 `grep` `文档/索引/INDEX.md`；索引里没有就是没入库，不是文件丢了 |
| **出图缺部件（没乳头/没肚脐）** | 正向漏写局部层，不是模型问题。见速查卡 §2.1 |
| **出图多出怪细节（暴起的青筋）** | 正向写了样本里不存在的「想象细节」。删掉该词，别靠负向压 |
| `adb pull` 目录只下来几个文件 | 中文名 `Illegal byte sequence`；改用设备侧 tar 打包 + Python tarfile 解包，见 §1.6 |
| 检录工具搜不到刚加的图 | 没跑 `update.py`。跑了还搜不到，看 `[2/6]` 的「失效索引」是否为 0；「未索引」不为 0 不影响检索 |
| `update.py --pull` 报 `打包失败` | 平板没连上或 `DEVICE_ROOT` 路径变了。先 `adb devices` 看串号 `<设备串号>` 在不在，再 `ls /sdcard/Download/<采集目录>` 核目录名 |
