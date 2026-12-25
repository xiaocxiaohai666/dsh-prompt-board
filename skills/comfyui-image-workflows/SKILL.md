---
name: comfyui-image-workflows
description: 本机 ComfyUI（8188）出图，写实人像与动漫画风的默认链路：Qwen-Image-2.1（GGUF 越狱版，真照片质感、参考图锁姿势）、MOSS-Image + axiom_moss_anime（动漫赛璐璐平涂、中文贴字面）、Krea2 turbo（48 秒快图；**裸底座即动漫底座**）、Illustrious（半写实厚涂）的模型文件、工作流与 /prompt API 调用法；壁纸链路（静态：4K超分 / 扩图 / Tile补质感 / 动漫1440p / 4K）。触发：画一张 / 写实人像 / 照片级、动漫 / 二次元 / 赛璐璐 / 平涂 / 动漫立绘、用 Qwen 画、MOSS 出图、Krea2、ComfyUI 生图、跑工作流、锁姿势、LoRA 装了没用 / 挂了没效果 / 维度对不上、动画 LoRA 出成超写实、手指几根 / 手部崩 / 怎么数手、8188、壁纸、扩图、超分、动漫壁纸、4K壁纸。不触发：7 秒草稿与 openpose 骨架（走 stable-diffusion）、姿势与发型素材（走 person-asset-library）、成人构图机位（走 adult-framing）。
metadata:
  version: "1"
---

> **通用化说明**：本文件原为作者本机环境（Windows 单机 + 本机 ComfyUI / SD WebUI）的实录，后来只做了脱敏与占位符化，判据与方法未改动。
> 文中的绝对路径已换成占位符，按自己的环境替换即可：
> `$COMFY_ROOT` = ComfyUI 安装目录（含 `models/`、`input/`、`output/`、`custom_nodes/`）；`$COMFY_PORTABLE` = Windows 便携包根（含 `python_embeded/`）；
> `$SD_ROOT` = Stable Diffusion WebUI 根；`$OUT_DIR` = 出图落盘目录；`$ASSET_ROOT` = 自建真片/构图素材库；`$POSE_GALLERY` = 姿势线稿库；
> `$TOOLS_DIR` = 本机辅助脚本目录；`$WORKSPACE` = 工作区；`$PYTHON` / `$ADB` / `$NODE` = 解释器、adb 与 node 可执行文件；`$PROXY_PORT` = 本机代理端口。
> `127.0.0.1:8188`（ComfyUI）、`127.0.0.1:7860`（SD WebUI）是默认本机端口，未做替换。

# 本机 ComfyUI 出图

同一台机器上有两条互不相通的出图链路，分工按实测能力定，不按「谁启动快」定：

| 链路 | 端口 | 模型 | 调用方式 | 管它的地方 |
|---|---|---|---|---|
| ComfyUI | 8188 | Qwen-Image-2.1、MOSS-Image、Krea2 | 工作流 JSON + `/prompt` HTTP | 本 skill |
| SD WebUI（秋叶整合） | 7860 | majicMIX v7（唯一 checkpoint，SD 1.5） | `sd_txt2img` / `sd_img2img` 工具 | skill `stable-diffusion` |

「画一张」不点名模型时走 **Qwen**（116 秒，写实度全机最强）。只说「先看个构图 / 快出几张试」才走 SD 1.5（6–7 秒）。SD 已降级为草稿与骨架工具，不再是写实主力。

**写任何正向提示词前先加载 skill `prompt-forge`，遵守其 §0 硬规：不管哪种生图方式，原创与复刻同密度，原创不得套模板。**

## 0. 分派

| 需求 | 走哪节 |
|---|---|
| 画一张写实人像 / 照片（默认） | §3.1 |
| 锁姿势、同一角色出多张、拿一张图照着改 | §3.1b |
| **拿参考图换衣服 / 换背景 / 换场景，只留姿势** | **§3.1c–3.1d** |
| 参考图没生效、复刻像不像原图分不清 | §3.1e |
| 中文描述要精准、要 1 分钟内出图 | §3.3 Krea2 |
| 版式文字、海报、bbox 布局定位 | §3.2 MOSS |
| 用 Qwen 画、越狱版、qwen21 | §3.1 |
| **照着别人的图复现风格 / 反推提示词 / 对比相似度** | **§10** |
| **中文提示词换英文会不会变、哪个基座吃中文** | **§9** |
| **动漫 / 二次元 / 赛璐璐 / 平涂 / 动漫立绘该走哪条链** | **§11**（§11.1 分派、§11.5 Krea2 裸底座） |
| **手崩 / 手指几根 / 手部到底能不能用 / 怎么数手** | **§12** |
| **已验收的正式出图路线 / KreaPhoto/KreaCel/MossArt 参数 / 哪些改动被实测否决 / 画板入库编号** | **[references/production-routes.md](references/production-routes.md)** |
| **画板黄色告警怎么判真假 / 改了工作流文件告警不消失** | **§2.1** |
| **做静态壁纸：4K超分 / 扩图变比例 / Tile补质感 / 动漫1440p / 4K** | **[references/wallpaper.md](references/wallpaper.md)** |
| 「这个工作流怎么用 API 跑」 | §4 |
| 出图很慢 / OOM / 显存爆 | §5 |
| 7 秒草稿、openpose 调关节、局部重绘 | 转 `stable-diffusion` |
| 哪个模型适合什么 | §8 |

## 1. 后端

- 端口 **8188**，`/prompt` 是提交入口，界面在 `http://127.0.0.1:8188`。
- 三个启动脚本指向**同一个实例、同一套模型目录**，内容只差标题：`$TOOLS_DIR\脚本\启动-Qwen-Image.bat`、`启动-MOSS-Image.bat`；底层都是
  `$COMFY_PORTABLE\python_embeded\python.exe -s ComfyUI\main.py --windows-standalone-build --lowvram --port 8188`。
  起一次，Qwen / MOSS / Krea2 都能用，不需要分别启动。
- **切链路用 `$TOOLS_DIR\genimg.cmd`**：`genimg comfy` 先杀 7860 再起 8188 并轮询到接口 200，`genimg sd` 反向，`genimg status` 查端口与显存。手写 kill 容易漏，两条链抢显存必炸。
- **别把 `genimg.cmd comfy` 挂在会被回收的后台 job 里**：它是个 cmd 包装，job 一收尾连 python 子进程一起带走，8188 静默死掉（表现为 `curl` 返回 `000`，`netstat` 只剩 `TIME_WAIT`）。要常驻就用独立进程拉起：
  ```
  powershell -NoProfile -Command "Start-Process -FilePath '$COMFY_PORTABLE\python_embeded\python.exe' -ArgumentList '-s','ComfyUI\main.py','--windows-standalone-build','--lowvram','--port','8188' -WorkingDirectory '$COMFY_PORTABLE' -WindowStyle Hidden"
  ```
  实测 10 秒内 `system_stats` 回 200。批处理里跑长任务时，客户端脚本被杀不影响服务端队列，图仍会出，只是没人搬运——去 `ComfyUI\output\` 取。
- 版本 0.43.0（`ComfyUI\comfyui_version.py` 现场读，不是恒值）。Krea2 是原生支持（`comfy\ldm\krea2\`），不靠自定义节点。
- **输出落 `$OUT_DIR\`，这是唯一出图点**：图原生落这里，不搬运、不复制到 `$OUT_DIR`（那是历史存档、不再增长）。`run.py` 的 `locate()` 只回报路径，日志 `_prompt.log` 与图同在 output。落盘规则见 AGENTS.md 出图段。

## 出图资产目录（详见 skill `dir-hygiene` §8）

出图统一落 `output\`（唯一出图点，不往 `$OUT_DIR` 搬），工作流存 `工作流库\<底座>\`。**画图资产的目录分流规程在 skill `dir-hygiene` 第 8 节**——整理画图目录时它会命中，本 skill 的 description 只覆盖"画一张"，不覆盖"整理目录"，所以规程放那边才不会漏路由。

## 6. 红线

1. **不覆盖已有工作流 JSON**。要改参数就改内存里的 dict 再提交，或另存 `-我的调整-<日期>.json`。`我的工作流-Qwen21越狱版.json` 只有两份历史备份：`.bak-20261014.json`（改 LoRA 前）与 `.bak-negfix-20261114.json`（修 negative 端口前）。
2. **模型文件不移动、不重命名**。工作流按文件名引用，改一个名字整条链断，报 `value not in list`。
3. **UI 格式与 API 格式不混放**。API 格式别塞进侧栏目录，UI 格式别直接 POST。
4. **新建工作流记得另存进 `user\default\workflows\`**，否则侧栏看不到、下次会话找不回。
5. **不改 ComfyUI 源码**。唯一动过的是 `nodes.py` 的 `LoadImage` 递归扫描（姿势库要用，见 `person-asset-library`），备份 `nodes.py.bak-pose-gallery-20261028`。


## 按任务读取资料

收到任务后按下列编号选择对应资料。各节交叉引用沿用原编号。

- [2. 工作流两种格式，放错就跑不了](references/formats.md)
- [3. 模型详解](references/models.md)
- [4. 用 API 跑工作流](references/api.md)
- [5. 显存与内存](references/memory.md)
- [7. 排错](references/troubleshooting.md)
- [8. 选型对照（2026-11-14 实测，现役模型）](references/selection.md)
- [9. 提示词语言对基座的影响（2026-12-09 实测，40 张对照）](references/language.md)
- [10. 拿参考图复现风格（2026-12-08 实测，两组案例）](references/reference-style.md)
- [11. 动漫画风专线（2026-12-11 实测，四个底座并行）](references/anime.md)
- [12. 手部判据（2026-12-11 实测，跨底座 3 轮互相推翻后的定版）](references/anatomy.md)
- [13. 双采（两段采样）的权重怎么配（2026-12-11 实测，Qwen 832×1216）](references/sampling.md)
- [14. 极光旧梦（AURORAL Nostalgia）权重曲线（2026-12-11 实测，Krea2 双采骨架）](references/weights.md)
- [15. 参数速查总表（本机所有实测权重的"区间→效果"索引）](references/parameters.md)
- [16. 极光造物 / 旧梦极光工作流（双采/单采/i2i/超分，2026-12-19 创造模式）](references/aurora-creation.md)
- [17. 静态壁纸链路（4K超分/扩图/Tile/动漫 1440p/4K，2026-12-22/23 实测）](references/wallpaper.md)
