# 提示词词库

> 取词原则：**优先用现成的、被大量出图验证过的词**，别临场自造。自造词在 CLIP 系上大概率落空，在 B 族上会被模型「理解成差不多的东西」而稀释精度。
> 本文件只管「有什么词」，怎么组、组多少见 `../SKILL.md` §3–§5。

## 1. 介质与画质（槽 1）

**摄影介质**
`35mm film photograph` `medium format` `digital camera original` `phone snapshot` `Polaroid` `cinematic film still` `documentary photo` `raw photo, unedited`

**质感**
`fine film grain` `slight chromatic aberration` `natural skin texture` `visible pores` `stray hair strands` `fabric weave visible` `micro-contrast`

**B 族中文对应**
`原片、未经修图、未经调色` / `35mm 胶片颗粒` / `可见的皮肤毛孔` / `根根分明的发丝` / `可见的织物经纬` / `轻微色散` / `细腻的微对比`

> **「原片 / 未经修图」这一类词最常被漏，但压 AI 感最有效。** 写实向几乎每次都该带一个。

## 2. 主体（槽 2）

| 维度 | 词 |
|---|---|
| 年龄观感 | `in her early twenties` `late twenties` `mid thirties` `teenage`（慎用） |
| 脸型 | `oval face` `heart-shaped face` `round face` `angular jawline` `soft jaw` `high cheekbones` `freckles` |
| 眼 | `wide-set eyes` `monolid` `double eyelid` `slightly downturned eyes` `tired eyes` `catchlight in eyes` |
| 眉 | `thick straight brows` `arched brows` `one brow slightly higher` |
| 发 | `shoulder-length bob` `waist-length straight hair` `messy bun` `wet hair` `baby hairs at temples` `split ends` |
| 体态 | `slender` `athletic` `soft curves` `broad shoulders` `long neck` `collarbone visible` |
| 皮肤状态 | `bare skin, no makeup` `dewy skin` `flushed cheeks` `slight sunburn` `goosebumps` |
| 表情 | `neutral expression` `half-smile` `biting lower lip` `looking away from camera` `eyes closed` |

**B 族写法**：把这些拆成短句串起来，别用顿号堆标签。
> `二十三四岁东亚女性，鹅蛋脸，眼距略宽，锁骨发刚好及肩，发梢有点分叉，右耳戴一只细银圈，几乎没有妆。`

## 3. 服饰与材质（槽 3）

**四层法**：材质 → 织法/工艺 → 领型/版型 → 层次。**四层缺一层，衣服就会退回默认款。**

| 层 | 词 |
|---|---|
| 材质 | `coarse knit` `mulberry silk` `linen` `wool` `denim` `leather` `chiffon` `satin` `cashmere` |
| 织法/工艺 | `cable knit` `ribbed cuffs` `jacquard` `embroidered` `pleated` `quilted` `distressed` `raw hem` |
| 领型/版型 | `V-neck` `crew neck` `turtleneck` `oversized` `fitted` `A-line` `wrap front` `off-shoulder` |
| 层次 | `layered over a camisole` `open, unbuttoned` `tucked in` `belted at waist` |

**中文形制词（Krea2 上保留中文更准）**：`马面裙` `唐装` `旗袍` `交领右衽` `云肩` `立领盘扣` `织金缎`

## 4. 动作与接触点（槽 4）

`weight on left leg` `leaning against the wall` `hand resting on windowsill` `fingers curled around a cup` `arms crossed` `hand behind head` `chin propped on palm` `adjusting a sleeve` `mid-step` `looking over shoulder`

**要点**：写「手在做什么」比写「手很漂亮」有用一百倍。**手闲着的图最容易崩手；给手一个任务，崩手率直接掉。**

## 5. 环境（槽 5）

`second-floor window seat` `wooden window frame` `plane trees outside` `water ring on the table` `peeling paint` `hanging sheer curtain in the foreground` `narrow alley, wet asphalt` `neon reflections in puddles` `bookshelf, spine-out paperbacks` `tiled bathroom, condensation on mirror`

**前景遮挡物是纵深的关键**：`foreground blurred leaves` `out-of-focus shoulder in the near foreground` `hanging beads partially blocking the view`

## 6. 光（槽 6）

**必须同时给方向和色温。**

| 项 | 词 |
|---|---|
| 方向 | `single window light from the right` `backlit` `rim light` `top-down light` `side-lit` `light from below` |
| 质量 | `soft diffused light` `hard direct light` `dappled light through leaves` `glow from a screen` |
| 色温 | `3200K warm tungsten` `4300K neutral` `6500K daylight` `mixed color temperature` |
| 对比 | `low key, deep shadows` `high key, airy` `shadow detail preserved` `crushed blacks` |
| 特殊 | `volumetric light shafts` `practical light source in frame` `bounced fill from a white wall` |

## 7. 镜头（槽 7）

| 焦段 | 效果 | 什么时候用 |
|---|---|---|
| `24mm` / `超广角` | 夸张透视、环境压迫 | 要纵深、要空间感 |
| `35mm` | 接近人眼、纪实感 | 日常、街拍 |
| `50mm` | 中性、不夸张 | 通用 |
| `85mm f/1.8` | 半身人像标准、背景奶油化 | 人像首选 |
| `135mm` | 压缩空间、背景极虚 | 干净背景、突出脸 |
| `macro` | 极近距离细节 | 手、眼、织物特写 |

| 项 | 词 |
|---|---|
| 景别 | `extreme close-up` `close-up` `medium close-up` `medium shot` `cowboy shot` `full body` `wide shot` |
| 机位 | `eye level` `slightly below eye level` `high angle looking down` `over-the-shoulder` `POV` |
| 景深 | `shallow depth of field` `deep focus` `background fully blurred` |

> **景别要写成可判定的裁切位置**：`medium close-up, cropped at the waist` 比 `close-up` 稳得多——后者常被画成到大腿的立像。

## 8. 色彩与影调（槽 8）

`teal and orange` `muted earth tones` `desaturated` `high contrast, punchy` `milky low contrast` `warm highlights, cool shadows` `single accent color` `monochrome with one red element`

**B 族**：`奶咖主色、低饱和、高光微黄、整体偏低对比` / `青橙调、暗部偏冷` / `单一暖色点缀、其余压成灰`

## 9. 负面词

### A 族 · 写实通用（SD1.5 / 写实向）

```
(worst quality:2), (low quality:2), lowres, watermark, text, signature,
bad anatomy, bad hands, missing fingers, extra fingers, extra digit, mutated hands,
poorly drawn face, deformed, blurry, jpeg artifacts, long neck, cloned face,
plastic skin, oversaturated, cartoon, 3d render, CGI, illustration
```

### A 族 · 动漫向（Illustrious）

```
lowres, worst quality, low quality, bad anatomy, bad hands, extra digits, fewer digits,
fused fingers, too many fingers, extra limbs, missing fingers, long neck, mutated hands,
poorly drawn face, blurry, watermark, signature, username, text, error, jpeg artifacts
```

### A 族 · 撞车词（和正向打架，只在确认要压时才放）

`anime`（写实时） / `photorealistic`（动漫时） / `smooth skin`（要毛孔时） / `bokeh`（要大景深时）

### B 族 · 中文自然语言否定句

> 注意：Qwen 上负面词要 **cfg ≥ 3** 才真正生效，cfg=1 时数学上被丢弃——那是参数问题，见 `comfyui-image-workflows`。

```
画面模糊，低分辨率；多余的手指，畸形的手，断肢，三条腿，肢体融合；
五官扭曲，重复的人脸；水印，文字，签名；塑料皮肤，过度磨皮；
过曝，色彩失真；构图歪斜，人物被裁切
```

## 10. 空词黑名单（出现就删）

`beautiful` `gorgeous` `stunning` `amazing` `perfect` `high quality` `best quality`（仅作质量词开头一次性使用）`masterpiece`（同上）
`高级感` `氛围感` `电影感` `大片感` `质感很好` `很有气质` `非常漂亮`

**判据**：这个词删掉之后，画面有没有任何一处会变？不会变就是空词。

## 11. 起稿骨架（只作自检，原创不得照抄）

**下面的分段与顺序只是检查项，不是可填空的模板；整段词句按 SKILL.md §0 从白描现写，不得沿用上一张的词句与固定句式。**

**A 族（SD1.5 / Illustrious，全英文）**

```
[质量词], [介质], [主体 6 项], [服饰 4 层], [动作 + 手在做什么],
[环境 4 项], [光: 方向 + 色温 + 对比], [镜头: 景别 + 机位 + 焦段], [色彩 3 项]
```
> 78 token 上下就满了。**镜头和色彩最先被截，写的时候往前挪，或者拆段编码。**

**B 族（Qwen / MOSS / Krea2，中文分段）**

```
第一段 介质与画质：原片、未经修图，35mm 胶片颗粒，可见的皮肤毛孔与根根分明的发丝。
第二段 主体：二十三四岁东亚女性，鹅蛋脸，眼距略宽，锁骨发及肩，右耳一只细银圈。
第三段 服饰：米白粗针织开衫，麻花绞花，袖口罗纹收口，内搭黑色真丝吊带。
第四段 动作与环境：重心压在左腿，右手扶着木窗框，左手捏着杯沿；临街二层窗边，窗外有梧桐。
第五段 光与镜头：右侧单侧窗光，6500K，暗部保留细节；半身，平视略低，85mm f/1.8，背景虚化成奶油块。
```
> Qwen 的目标是 120–220 字。**五段各自独立可读**，别写成一个长句——分段本身就在帮模型分配注意力。
