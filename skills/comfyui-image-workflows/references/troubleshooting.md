## 7. 排错

**解剖崩坏先看构图，不是先调参数**：MOSS-Image 是 5B 单流 DiT，多肢体交叠必崩（腿部断裂、两条腿融合、多手）。经验式：崩坏程度 = 关节折叠数 × 入画肢体数。改法在 skill `adult-framing` §4（少折叠、少肢体、给边界、拆图），负向词 `多余肢体, 三条腿, 断肢, 融合的身体`。**降步数、调 CFG、换采样器都救不了这个问题。**

| 现象 | 先查 |
|---|---|
| 8188 连不上 | 没起服务；用 §1 的命令行起，注意 `python_embeded` 不是系统 python |
| 腿/手畸形、人融合 | 构图复杂度超模型能力 → 见 `adult-framing` §4，别在提示词上加权重硬顶 |
| `c10.dll` 报错 | 缺 VC++ 运行库，装 `https://aka.ms/vs/17/release/vc_redist.x64.exe` |
| 提交后立刻 400 | 提交的是 UI 格式；或 `prompt` 键里塞的是提示词字符串而不是工作流 |
| `Saving image outside the output folder is not allowed` | `SaveImage.filename_prefix` 写成了**绝对路径**（如 `$OUT_DIR/.../ref`）。0.43.0 只允许存到自己的 `output/` 内。改成纯相对前缀，取图后用 `/view` 搬到目标目录 |
| 脚本轮询 `/history` 永远等不到 `outputs`、卡死 | 任务其实 `status_str=error` 失败了。轮询必须同时检查 `status.status_str=='error'` 并打印 `exception_message`，失败即抛，别只等 `outputs`——否则任何失败都变成死等 |
| `value not in list`（模型名） | 工作流里的文件名与 `models\` 下实际文件不一致 |
| `TypeError: e is not iterable` | 把 API 格式放进了侧栏 |
| 侧栏看不到新工作流 | 文件没放进 `user\default\workflows\`，或格式是 API |
| 出图极慢 / 卡住 | 内存不足在换页；关掉 sqlservr、LeSearch、浏览器 |
| 图在哪里找不到 | 就在 `ComfyUI\output\`（唯一出图点，不往别处搬） |
| 8188 忽然连不上、`netstat` 只剩 `TIME_WAIT` | 起服务的那个后台 job 收尾把子进程带走了，见 §1 的 `Start-Process` 独立拉起 |
| 客户端提交脚本被杀，队列还在跑 | 正常：采样在服务端，`/prompt` 已受理的任务会跑完，图落 `output\`，重新搬一次即可 |
| 每张图完全一样 | `seed` 写死（Qwen 默认 42） |
| 负面提示词没反应 | Qwen 需同时满足三条：`KSampler.negative` 接 `['4', 1]`、`negative_prompt` 非空、`cfg` ≥ 3.0。缺一条就完全无效（cfg=1 时实测像素差 0.0） |
| LoRA 控制台刷 `shape '[...]' is invalid for input of size N` | LoRA 与本机 UNet 维度不匹配，正在静默跳过。核 `lora_A.weight` 第二维：Qwen-Image 2.1 是 4096，3072 的挂不上 |
| LoRA 下拉里看不到某个文件 | 放错子目录不会隐藏（官方递归扫子目录）；真看不到是文件不在 `models\loras\` 下，或扩展名不是 `.safetensors`。embedding 类 `.pt` 放 `models\embeddings\` |
| MCNL 挂上去像没挂 | 见 §3.4 实测作废，它是 hidden 3072，本机 4096，无修复路径 |
| 出图比预期慢一倍 | `cfg > 1` 每步跑两次前向，217 秒 vs 116 秒。要速度就用 cfg=1 主工作流 |
| MOSS 出的字糊 / 位置乱 | 用 `布局定位` 工作流 + bbox，别指望纯文字描述 |
| 参考图接上了但姿势没跟随 | 判据只看**输出尺寸**：等于参考图 32 对齐尺寸才算接通（900×1200 → 896×1184）。尺寸仍是 1024×1024 = 图压根没进去，回 §3.1b 换点号路径写法 |
