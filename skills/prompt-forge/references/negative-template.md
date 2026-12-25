# 通用负面词模板

> 底料：`$ASSET_ROOT\文档\笔记\负面素材-崩点分类.md` §11 的 111 条总表（2026-12-11 读，原文按「结构 → 数量 → 材质 → 画质」排序）。
> 本文件把它**按崩点重新分层**，补上「哪个底座取哪几层」的规则。原文仍是权威源，这里只做取用编排。

## 0. 三条铁律（不遵守写了也白写）

1. **77 token 是硬墙。** SD1.5 / Illustrious 塞满 111 条，后面全被静默截断——**你写的后半截等于没写**。A 族最多取 2–3 层，30 条上下。
2. **Qwen 的负面词要 cfg ≥ 3 才存在。** cfg=1 时负分支在数学上被完全丢弃，写一百条也是零。这是参数问题，不归本文件管，见 `comfyui-image-workflows` §3.1。
3. **负面词只挡，不补。** 它能把「塑料脸」压下去，压不出毛孔。要细节得在正向写实体纹理词（`可见毛孔 / 根根发丝 / 织物经纬`）。

## 1. 十层模块（从 111 条重构）

| 层 | 管什么 | 条数 | 什么时候带 |
|---|---|---|---|
| L1 结构 | 手指、肢体、关节的数量与拓扑 | 20 | 有人体就带 |
| L2 比例 | 头身、颈、躯干、胸位、四肢比例 | 9 | 人体图必带 |
| L3 面部 | 眼、耳、牙、鼻、下颌 | 9 | 近景 / 半身 |
| L4 材质 | 塑料、蜡、磨皮、过曝、硅胶感 | 8 | 写实向必带 |
| L5 穿模 | 布料、头发、饰品、道具穿身体 | 8 | 有衣物 / 道具 / 多人 |
| L6 画质 | 低清、模糊、水印、文字 | 4 | 永远带 |
| L7 多人 | 肢体归属、躯干融合、背景多余人 | 8 | 双人及以上 |
| L8 液体 | 重力、接触面、拉丝断裂 | 8 | 画面里有液体 |
| L9 私处 | 解剖结构与左右对称 | 12 | 仅裸露且要解剖正确时 |
| L10 视频 | 跨帧抖动、换脸、纹理爬行 | 8 | 视频生成 |

### L1 结构（20）

```
extra fingers, fused fingers, six fingers, mutated hands, missing thumb, claw hand,
toeless glove hands, hand merging into skin, wrist bent backwards, thumbs on both sides,
knuckle-less fingers, finger count mismatch, palm facing both ways,
extra limbs, third leg, fused legs, elongated limbs, inverted knee, six toes, ankle folded backwards
```

### L2 比例（9）

```
bad proportions, long neck, twisted torso, floating navel, asymmetric breasts,
torso too long, oversized head, inconsistent body scale, hand out of scale with face
```

### L3 面部（9）

```
misaligned eyes, uneven pupils, ear set too low, merged teeth, duplicated jawline,
two nose bridges, iris bleeding into sclera, face wider on one side, nose merging into cheek
```

### L4 材质（8）

```
plastic skin, airbrushed, waxy skin, silicone sheen, poreless uniform skin,
doll-like joints, specular blowout, over-smoothed face
```

### L5 穿模（8）

```
cloth clipping through skin, hair through shoulder, strap sinking into skin, limb through fabric,
jewelry sinking into flesh, sheet cutting through leg, object floating above surface, sharpened cutout edge,
rails resting on platform surface, jagged awning edge
```

### L6 画质（4）

```
lowres, blurry, watermark, text
```

### L7 多人（8）

```
two people sharing one arm, ambiguous limb ownership, merged torsos, extra person in background,
cloned face on two bodies, arm entering from nowhere, three legs on two people, interlocked bodies
```

### L8 液体（8）

```
floating fluid, fluid ignoring gravity, fluid ignoring surface contact, detached stringy fluid,
fluid clipping through skin, gloss without volume, fluid pooling upward, mist instead of droplets
```

### L9 私处（12）

```
deformed genitalia, fused labia, double vagina, extra opening, melting anatomy,
missing clitoral hood, malformed anus, urethra drawn as a second hole, clitoris missing,
labia painted flat, anus merged with vagina, duplicated genitalia
```

### L10 视频（8）

```
temporal flicker, limb jitter, identity swap, face morph, texture crawl,
background warping, snap-zoom distortion, cloth ghost trail
```

## 2. 四套负面词模块（按画风取用）

**这里只复用负面词底料；正向创作词不得套模板，按 `SKILL.md` §0 从白描现写。**

### A · 写实人像（SD1.5 / Illustrious，约 30 条，卡在 77 token 内）

```
extra fingers, fused fingers, mutated hands, missing thumb, extra limbs, fused legs, third leg,
bad proportions, long neck, twisted torso, asymmetric breasts,
plastic skin, airbrushed, waxy skin, poreless skin, over-smoothed face,
lowres, blurry, watermark, text
```

> 这套是「L1+L2+L4+L6」的裁剪版。**要再加就换掉前面的，不要往后追加**——追加的部分会被截断。
> 本机装了 `embedding:easynegative` / `embedding:badhandv4`，用一句 embedding 能顶十几条同义串，**省 token 首选**。别 embedding 和同义 tag 一起堆。

### B · 动漫（Krea2 裸底座 / MOSS + axiom_moss_anime / Illustrious）

```
lowres, worst quality, bad anatomy, extra digits, fewer digits, fused fingers,
too many fingers, extra limbs, missing fingers, mutated hands, poorly drawn face,
long neck, blurry, watermark, signature, text, jpeg artifacts
```

> **动漫向不要带 L4 的材质层。** `plastic skin / waxy skin / poreless` 在平涂风格里会把色块压成渐变、线条压糊，等于自己拆画风。动漫真正的敌人是「写实串味」，要压的是写实词，不是材质词。

### C · 中文自然语言（Qwen / MOSS / Krea2，cfg ≥ 3）

```
画面模糊，低分辨率；多余的手指，畸形的手，指根融合，断肢，三条腿，肢体融合；
五官扭曲，眼距不等，长颈；塑料皮肤，过度磨皮，蜡感；
水印，文字，签名；构图歪斜，人物被裁切
```

> B 族写否定句，不要写 tag 串——它们用自然语言编码器，一句完整的否定句比二十个逗号词更有效。**Qwen 必须 cfg ≥ 3**，否则整段无效。

### D · 非人体题材（风景 / 产品 / 建筑 / 静物）

```
lowres, blurry, watermark, text, logo, signature,
plastic look, over-smoothed, oversaturated, jpeg artifacts, out of focus,
clipping artifacts, floating objects, inconsistent scale
```

> 这条最容易被漏。**画风景却带着 `extra fingers`，会让模型把注意力分给不存在的人体**。没有人的图，人体负面词一条都别带。

## 3. 按题材勾层

| 题材 | 必带 | 别带 |
|---|---|---|
| 单人写实半身 / 全身 | L1 L2 L4 L6 | L7 L8 L9 |
| 手部或面部特写 | L1（全 20 条）+ L4 | L2（比例词会干扰特写） |
| 双人及以上 | L1 L2 L5 L7 | — |
| 裸露且要解剖正确 | L1 L2 L9 L6 | — |
| 动漫 / 赛璐璐 | 模板 B | L4 材质层 |
| 风景 / 产品 / 建筑 | L4 L5 L6（模板 D） | L1 L2 L3 L7 L9 |
| 视频生成 | L1 精简 + L10 | L4（逐帧材质词拖慢且无效） |
| 局部重绘（手 / 脸） | 只取该区域 8–10 条 | 全部其他层 |

**局部重绘的判据**：负面词超过 15 条会稀释权重，mask 区域外的词纯属浪费算力。

## 4. 扩充规则（加新词前先过这四条）

1. **必须肉眼可判**。`hand looks bad` 不行，`finger count mismatch` 可以——判据是「看一眼能不能指出哪里错」。
2. **一个概念只留最具体的那条**。`extra fingers` 与 `six fingers` 同时写，后者更具体、前者被稀释，只留一个。
3. **先归层，再进模板**。归不进任何一层的词不进总表——它多半是正面词或空词。
4. **层内按「越具体越靠前」排**。靠前权重高，把最能致命的那条放第一位。

## 5. 五个已经踩过的误用

| 误用 | 后果 | 正解 |
|---|---|---|
| 111 条全塞进 SD1.5 | 77 token 截断，后半截白写 | 只取 2–3 层，约 30 条 |
| Qwen 用 cfg=1 写一堆负面 | 数学上被丢弃，零效果 | cfg ≥ 3，代价是耗时 ×1.87 |
| 拿负面词补细节 | 压掉塑料感，但压不出毛孔 | 细节写在正向：实体纹理词 + 镜头参数 |
| 动漫图带材质负面 | 平涂被压成渐变、线条糊 | 动漫只压写实串味，不压材质 |
| 局部重绘塞 30 条 | 权重稀释，该修的地方没修动 | 只取该区域 8–10 条 |
| CFG=1 的空负向路线填一堆负面 | ConditioningZeroOut 把负分支置零，写了等于没写 | 先确认路线负向是否真生效（看 cfg 与负向节点），无效就别浪费词；要生效得换路线或改接线，属结构改动 |

**跨路线同病优先于单次崩坏**：视觉审查员 2026-12-18 发现雨棚檐口规则锯齿在 25-photo 与 26-cel 同时出现、钢轨压站台面是物理硬伤——同一缺陷在两条路线复现，说明是模型共性而非种子噪声，这类词比只出现一次的细节崩坏更值得固化进负向模板。

## 6. 与本机 embedding 的配比

本机 `models\embeddings\` 里有五只（`badhandv4` / `easynegative` / `FastNegativeV2` / `negative_hand-neg` / `ng_deepnegative_v1_75t`），只在 **A 族** 有意义，写法是 `embedding:名字`，进的是 `CLIPTextEncode` 的文本，不是 LoRA 加载器。

| 场景 | 写法 | 说明 |
|---|---|---|
| 通用压画质 | `embedding:easynegative` | 一句顶十几条，最省 token |
| 手部专项 | `embedding:badhandv4` + L1 前 6 条 | 双保险，但别把 L1 全 20 条也写上 |
| 写实全身 | `embedding:ng_deepnegative_v1_75t` | 压深度负向特征 |

**embedding 本身占 token**，和同义 tag 叠等于两头挤。一套图里 embedding 最多两只。
