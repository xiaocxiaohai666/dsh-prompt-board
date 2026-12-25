# 附带的实战经验（skills/）

这里放的是作者在本机实际跑图过程中沉淀下来的**操作手册**，一共 6 份。它们**不是**这个插件运行所需的东西——插件本身只依赖 `index.js` / `client.js` / `lib/` / `data/`，把 `skills/` 整个删掉插件照样工作。放在这里是因为这套工具链牵涉的坑（底座选型、节点接线、提示词密度、素材检索）光看代码看不出来，直接拿走能少走很多弯路。

每份 skill 都是一个目录：`SKILL.md` 是正文（含分派表，先看它决定读哪节），`references/` 是按需翻阅的长文，`README.md` 说明这份 skill 解决什么问题、什么时候读、目录里有什么、以及公开化时改了哪些地方。

## 索引

| skill | 一句话作用 | 文件数 | 体积 |
|---|---|---|---|
| [`comfyui-image-workflows`](comfyui-image-workflows/README.md) | ComfyUI 出图全链路：底座选型、`/prompt` 提交、显存、排错、手部判据、两段采样权重、正式路线与极光造物 | 18 | 157.4 KB |
| [`comfyui-node-reference`](comfyui-node-reference/README.md) | 一千多个节点的分工与接线速查：采样器、加载器、条件、遮罩、放大链、视频/3D/音频、云端 | 8 | 461.5 KB |
| [`prompt-forge`](prompt-forge/README.md) | 把口语需求锻成高密度提示词：八槽位骨架、底座分流、量规、密度自检、反推与经认证样本 | 7 | 63.9 KB |
| [`adult-framing`](adult-framing/README.md) | 成人影像构图与镜头语言：机位、光型、画幅、解剖安全与防崩裁切 | 5 | 55.2 KB |
| [`stable-diffusion`](stable-diffusion/README.md) | SD WebUI 7860 链路：7 秒草稿、openpose 关节控制、局部重绘、LoRA/CFG 调参 | 2 | 22.1 KB |
| [`person-asset-library`](person-asset-library/README.md) | 人物出图素材检索：真片构图库、姿势线稿库、RandomPerson 属性词库的用法与隔离红线 | 2 | 32.4 KB |

合计 42 个文件、约 792 KB（加上本索引共 43 个文件）。

## 怎么读

- **只想知道一张图怎么出**：`comfyui-image-workflows` 的分派表。
- **接线卡住了**：`comfyui-node-reference`，它开头有「十条最容易踩的」。
- **词写不出来 / 写得太笼统**：`prompt-forge`。
- **出得像商业写真、构图不对、肢体崩**：`adult-framing`。
- **只想要 7 秒草稿或精确关节角度**：`stable-diffusion`。
- **找不到参考图、不知道该选哪张、要按发型体型取词**：`person-asset-library`。

## 内容说明

部分内容面向成人向图像生成（`adult-framing`、`person-asset-library`、以及 `comfyui-image-workflows` 里与 LoRA / 敏感词相关的小节），照原样保留，未做删改——它们本来就是这套工具链的一部分。

## 来源与适配

六份都来自同一位作者的本机环境（Windows + ComfyUI 8188 + SD WebUI 7860），原先是 DSH 的 skill 目录里供 agent 加载的卡片。打包进这个仓库时做了统一的公开化处理：

1. **绝对路径 → 占位符**。`$COMFY_ROOT`（ComfyUI 安装目录）、`$COMFY_PORTABLE`（Windows 便携包根，含 `python_embeded/`）、`$SD_ROOT`（SD WebUI 根）、`$OUT_DIR`（出图落盘目录）、`$ASSET_ROOT`（自建素材库）、`$POSE_GALLERY`（姿势线稿库）、`$TOOLS_DIR`（辅助脚本目录）、`$WORKSPACE`（工作区）、`$PYTHON` / `$ADB` / `$NODE`（解释器、adb 与 node）、`$PROXY_PORT`（本机代理端口）。每份 `SKILL.md` 开头都有一段说明这些占位符。
2. **个人标识脱敏**：用户名与个人署名替换成 `<用户名>` / 「作者」。
3. **未改动的部分**：所有判据、参数、实测数字、节点名、端口（`127.0.0.1:8188`、`127.0.0.1:7860`）。样本库的张数、体积这类会漂移的数字本来就写成「现场取」，没有补入实测值。

逐份的具体改动记在各自的 `README.md` 里。
