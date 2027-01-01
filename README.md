# 提示词画板 · Prompt board

A DSH plugin that puts a prompt-term board inside the DeepSeek Harness page. Pick terms from a local library, they are appended to the positive or negative prompt box, then submit the selected workflow to ComfyUI running on the same machine. No ComfyUI tab, no new browser window, no navigation. Results are listed back in the panel.

- Entry: an icon button at the top right of the conversation header; press **Esc** to close.
- Requires a local ComfyUI (default `http://127.0.0.1:8188`).
- Terms and the workflow index are read from the plugin's own `data/` directory.
- Canvas (v0.6.0): a new left-sidebar entry with **Quick canvas** and **Full canvas** modes plus a shared, agent-prioritized job queue — see [docs/CANVAS.md](docs/CANVAS.md) (Chinese).
- Fix (v0.6.1): negative prompt terms are always additive — clicking several terms in the same negative group no longer replaces the previous one.
- Feature (v0.6.2): one-click "add all negative terms" buttons inside the negative prompt box, with two variants — **no NSFW** (non-sensitive negative terms only) and **with NSFW** (all negative terms, including sensitive anatomy terms).
- Feature (v0.6.5): narrow-container adaptive layout — when the canvas container itself is narrower than 900px, the right panel (nodes / workflows / library / assets) collapses into a floating drawer (width `min(300px, 80%)`) with backdrop and a top-bar「面板」toggle; the Full-canvas toolbar reserves space for the drawer so its buttons are not covered. Works when the DSH window is only half (or narrower) of the screen.
- Feature (v0.6.4): canvas background can be forced to **white** or **black** from the Full-canvas toolbar ("底色：跟随主题 / 白 / 黑"). White/black override the theme tokens inside the canvas (nodes, inputs, links, text, grid) for high contrast, independent of the current DSH theme.
- Feature (v0.6.3): NSFW-model gate — when no NSFW-capable model (unlock LoRA or uncensored base) is detected on the machine, the "sensitive" filter, sensitive terms in both positive and negative libraries, and the "all negatives · with NSFW" button are disabled, on both the classic board and the canvas. Unknown environment (ComfyUI root not found) never disables anything.
- Fix (v0.6.6): completed queue outputs (`recent`) are no longer restored after a DSH restart, so the output card never shows stale images from a previous session; when an image file is gone on disk, the card shows a "Image unavailable" placeholder instead of the raw filename as broken-image alt text.

> 仓库地址：https://github.com/xiaocxiaohai666/dsh-prompt-board

---

## 它是什么

在 DSH 页面里点词、填提示词、把本机 ComfyUI 的工作流跑起来。画板是帧级浮层，盖在三栏之上，不占用会话区域，也不切换当前会话。

**能力清单**

- 词库分页：按分组列出提示词，每条显示成 `English(中文)`；缺中文的条目带 `EN` 角标，不假装有译名。可按分组、正负向、敏感/常规、关键字筛选。
- 点词入框：点一下就把词条追加进「正向」或「负向」输入框；正向的单选组（体型、发长这类）再点第二个会替换第一个，不并排；**负向词组一律可叠加**，同一个负向组里可以连续点进多条崩点词。
- 一键添加全部负向词（v0.6.2）：负向提示词框上方有两枚按钮——「全部负向词·无 NSFW」（只加非敏感负向词）与「全部负向词·含 NSFW」（全部负向词，含敏感解剖崩坏词）。只追加不覆盖已有内容，按英文词自动去重，重复点击幂等；画布快捷模式的负向框同样支持。
- NSFW 模型门控（v0.6.3）：启动/探测时扫本机模型目录（解禁 LoRA，或 `dirtyMoss` 这类解禁底座）。一个都没检测到时，词库的「敏感」筛选与敏感词条（正向、负向都一样）、以及「全部负向词·含 NSFW」按钮全部置灰禁用；探测不到模型目录只算未知，不会误禁。旧画板与画布（快捷负向框、词库侧栏）共用同一套判定。
- 工作流分页：选工作流，按工作流 JSON 的真实节点与连线画缩略图，显示节点数与所用模型文件。
- 运行与进度：点「运行工作流」后由 Host 读取工作流 JSON、把种子/步数/CFG/尺寸/LoRA 写进对应节点、修正 `lora_name` 的斜杠，再提交给 ComfyUI；画板每 2 秒查一次状态，运行中节点呼吸式发光、走过的节点描边转绿、图下方有细进度条。
- 出图分页：按 ComfyUI 返回的文件名逐张列出结果，可看最近完成的外部任务（不是从本面板提交的也算）。
- 参考图：从 ComfyUI `input` 目录、对话附件、姿势库或直接上传中选图，导入后写进 `LoadImage` 节点；多图位工作流按节点分别指定。
- 草稿接管：`POST /prompt-board/draft` 可由 agent 先填好工作流与正负提示词，画板下一轮轮询取走。
- 同步：监听工作流源目录，磁盘上新增/删除工作流后列表自动跟着变。
- 面板外观：拖左边缘改宽度（会记住）；底部滑块调面板底色透明度 35%–100%，文字始终不透明。

## 画布（v0.6.0）

- **框选 / 多选与批量操作**（v0.6.0）：空白左键拖动拉框选节点（节点矩形与框有交集即选中），Ctrl/Cmd/Shift+点击切换选中，顶栏出现「已选 N 个 / 删除所选 / 取消选择」工具条；拖动任一选中节点整组移动，Delete/Backspace 批量删除（输入框内不拦截）；**空格+左键拖动或中键拖动平移**，滚轮缩放。选择集不持久化。
- **窄容器右栏自适应（v0.6.5）**：画布按自身可用宽度（< 900px）把右侧栏（节点 / 工作流 / 词库 / 已存工作流 / 资产）自动收成较窄的浮层抽屉（宽 min(300px, 80%)），主区始终占满宽度；顶栏「面板」按钮可随时开关，抽屉带遮罩，点遮罩或 × 收起；抽屉展开时全功能画布工具栏右侧自动留白，不会遮住导出/适应视图/底色等按钮。窗口只占半边或更窄时不再挤压 / 遮挡画布。
- **重启不遗留旧图（v0.6.6）**：队列 `recent` 不再跨 DSH 重启恢复，输出卡片不会复活上次会话的旧图；图片文件已不在磁盘时显示「图已不在」占位，不再把文件名当裂图 alt 文本糊出来。
- **画布底色（黑白模式，v0.6.4）**：全功能画布工具栏「底色：跟随主题 / 白 / 黑」三态循环。选「白」画布纯白、「黑」画布纯黑，节点/输入框/连线/文字在画布内统一改吃高对比黑白配色，不随当前 DSH 主题变化（按标签页持久化）。黑底模式的主按钮强制用深色字，网格线/点也提高对比度，避免看不见。
- **撤销 / 重做 · 节点静音/旁路 · 改名/改色**：顶栏 `↶/↷` 或 Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z（最多 20 步）；节点标题栏 `●/◌/⇢` 循环 正常→静音(mode 2)→旁路(mode 4)；双击标题或 `✎` 改名（Enter 确认 / Esc 取消）；`◐` 换色。
- **子图可视化展开**：子图实例卡片显示子图名与「展开子图」按钮，工具栏也有「展开全部子图」；展开后内部节点 id 带 `实例id/` 前缀、保留连线与参数、可继续编辑，Ctrl+Z 一步撤销；`definitions` 保留，Host `uiToApi` 递归处理嵌套子图定义（实例前缀、`-10`/`-20`、Reroute/Primitive/mode 2/4 追溯、防成环）。
- **视频 / 音频 / 3D 输出预览**：队列汇总 `job.media`，出图条与快捷画布⑤用原生 `<video>`/`<audio>` 播放；`.glb` 3D 模型用手写 GLB 解析 + WebGL 预览（拖动旋转、滚轮缩放），其它 3D 扩展名或解析失败降级为文件名+下载链接；`/prompt-board/img` 透传 Range 并按扩展名兜底 content-type。
- **多标签隔离**：每个浏览器标签独立保存画布状态（`sessionStorage` 标签 id + 按 id 分开的 `localStorage` key），刷新保留、关标签不复用；「最近提示」用全局面板历史（关标签再开仍可回看）。
- **入口**：左侧栏新增「画布」行（与插件市场同列），点开是主区页面；**双模式**——「快捷画布」（五类卡片：提示词 / 底模 / LoRA / 采样 / 输出；**两种来源**：4 个内置家族文生图模板 + 工作流库全部 API 格式已存工作流——i2i/编辑/局部重绘/放大/姿势/多阶段；参考图槽位与旧画板同源：**姿势库 / 对话里的图 / ComfyUI 已有 / 上传**，槽位按旧画板规则标「姿势图/遮罩图/人脸图…」）与「全功能画布」（从 ComfyUI `/object_info` 取全部节点，自由增删节点、连线、改控件，**节点可从节点库拖到画布上落点新建**，载入已存工作流、拖入/导入 JSON、一键载入启动工作流），顶栏有「运行 / 停止 / 在 ComfyUI 打开（新标签）」。
- **独立出图队列**：画布任务进 Host 侧共享队列，不依赖会话或 agent 回合；任何时刻 GPU 只跑一张、运行中不抢占；agent 通道优先、同通道 FIFO，公平上限 `maxAgentBurst` 默认 3（有用户任务等待时，连续 3 个 agent 之后放 1 个用户任务）；外部任务（agent 直连 8188、旧画板 `/run`、ComfyUI 网页端）出现时调度器等待避让。
- **旧功能不动**：旧画板 3 个入口与浮层、旧 22 条路由全部保留；旧 `/prompt-board/run` 保持直连、不接队列。
- **复用旧画板的基础设施**：画布不另起一套——ComfyUI 端口自动发现（`lib/comfy-discover.js`）、工作流目录实时扫描（`lib/sync.js`，画布「重扫目录」会催它重扫）、环境探测（`lib/env-probe.js`）、词库、参考图（姿势库 `/prompt-board/poses`、对话附件 `/prompt-board/attachments`、ComfyUI input `/prompt-board/refs`、导入 `/prompt-board/ref-import`，角色判据同旧画板）、出图代理（`/prompt-board/img`）、进度跟踪（`lib/progress.js`）全部沿用旧实现，只有一份代码。
- **资产工作栏**：右侧栏「资产」tab（快捷/全功能都有）网格展示最近完成的出图，点开看大图。数据源复用旧 `/prompt-board/live`，画布/旧画板/外部任务出的图都收进来；还能按来源筛选（全部/我的/Agent/外部）、**用作参考图**（填入全功能画布第一个 LoadImage 节点）、下载。
- **拖入 JSON**：把 `.json` 工作流文件从桌面直接拖到画布上即导入成可见节点图（与「导入 JSON」同一条转换链；>10MB 报错；非 JSON 文件给中文报错并列出前 3 个文件名；一次拖多个文件只导入第一个 `.json`，其余提示已忽略）。
- **节点与 LoRA 简介**：全功能画布每个节点卡片标题下显示**中文**简介——`data/canvas-descriptions.json` 覆盖本机 ComfyUI 全部 1039 个节点类型，没收录的新节点按中文分类兜底（英文原说明只放悬停提示）；节点库列表也显示简介并带中文分类名；LoRA 列表与快捷画布 LoRA 卡片显示一句话中文简介（53 枚）。
- **空白画布一键启动工作流**：空白画布中央「✦ 载入启动工作流」按当前底模家族生成一条可直接运行的文生图工作流（`GET /prompt-board/canvas/starter`），转成节点图后点「运行」出图。
- **升级生效**：本版新增了 Host 路由——装好后需**重载插件**（插件页关/开 `dsh-prompt-board`）或重启 DSH，并刷新页面，左侧栏才会出现「画布」。
- 完整说明（双模式功能、快捷画布工作流模式、队列与错误码、11 条画布路由、数据来源与离线行为、配置、已知限制）见 [`docs/CANVAS.md`](docs/CANVAS.md)。

---

## 前置条件

| 项 | 要求 |
|---|---|
| DSH | `dsh.engines.dsh` 声明为 `>=0.2.1-rc.1 <0.3.0`；插件要注册 `conversation.session.header.utilities`、`conversation.hero.frame`、`shell.overlay`、`sidebar.panellist` 与 `main` 五个席位 |
| ComfyUI | 必须在本机跑着，默认 `http://127.0.0.1:8188`。前端不直连它，一切经 Host 中转 |
| Node | ≥ 18（`package.json` 的 `engines.node`）。只用于跑构建/自检脚本，插件运行时用 dsh 自带的运行时 |
| 数据 | `data/library.json` 与 `data/workflows.json` 至少有一个可解析版本；没有时按「首次使用」一节处理 |

---

## 安装

### 方式 A：从 npm 安装（推荐，支持自动更新提示）

插件管理器只对通过 npm 包名安装的副本检查 registry 版本。要接收"可更新"提示，用它安装：

- **桌面版**：打开 **Plugins**（插件）面板 → **Add plugin**，输入 `dsh-prompt-board`，点「安装」。
- **其他 profile（web / tui / headless 等）**：
  ```sh
  dsh plugin --profile web add dsh-prompt-board
  ```

之前用本地目录或 GitHub 地址装成 `link:` / git 来源的副本不会自动检查版本；先卸载，再用 npm 包名装一次即可进入更新通道。之后每次发布新版本，插件管理器会显示「可更新」和「更新到 x.y.z」。

画板面板内也会显示一条很轻的更新角标：只有通过 npm 包名安装的副本才会检查 npm 上的最新版本，打开画板时最多查一次、结果缓存几小时；查出更高版本时显示「有新版本 x.y.z · 去插件管理器更新」，点击复制更新指引。查询失败完全静默，不打扰使用。

### 方式 B：从本地目录安装（开发、内测）

**B-1 桌面版**

Desktop 的 `desktop` profile 由 App 独占，命令行管不了它——`dsh plugin --profile desktop ...` 会被直接拒绝，报 `profile "desktop" is managed exclusively by the Electron application`。所以在桌面版里只能在 App 内装：

1. 打开 **Plugins**（插件）面板 → **Add plugin**（添加插件）。
2. 输入框接受三种写法：npm 包名、GitHub 仓库地址、**本地目录的绝对路径**。填入 clone 后仓库目录的绝对路径，例如：
   ```
   <仓库绝对路径>\dsh-prompt-board
   ```
   路径必须是绝对路径（相对路径会被拒：`a local path must be absolute`）。装的是 `link:` 形式，本地改动即时生效，不必重装。
3. 点「安装」，等它把依赖装好并选中这个组合包。新装的 bundle 会通过 HMR 激活；**替换已装版本需要重启**才会加载新的 JavaScript 模块。
4. 回到任意会话，标题栏右上角出现图标按钮即装好。

**B-2 其他 profile（web / tui / headless 等）走 CLI**

`dsh plugin` 只是把参数转发给 profile 目录里的 pnpm。将 `<仓库绝对路径>` 替换为实际 clone 目录：

```sh
# Windows 写法
dsh plugin --profile web add "link:<仓库绝对路径>"

# macOS / Linux 写法
dsh plugin --profile web add "link:<仓库绝对路径>"
```

也可以传普通绝对路径，pnpm 会把它记成 `link:`。给 agent 装的时候，走 `plugin_manager` 的 `install_bundle`，`target` 传绝对目录，让它自己去装包和选中组合包，不要用 shell 复现这两步。

### 方式 C：从 GitHub clone 后安装

```sh
git clone https://github.com/xiaocxiaohai666/dsh-prompt-board.git
```

然后按方式 B 装 clone 下来的那个目录：桌面版在 **Plugins → Add plugin** 里填该目录的绝对路径；其他 profile 用

```sh
dsh plugin --profile web add "link:<clone 下来的绝对路径>"
```

也可以直接把 Git 仓库地址交给安装器（命令行或 App 的输入框都认 `git+https://...` 与 `github:owner/repo`）。注意 Git 来源的包会在安装时执行它的 `prepare` 脚本，pnpm 默认会拦下来并要求把 key 加进 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds`；本包没有任何安装/构建脚本，正常不会触发。

装完重启 dsh（或等 App 的 HMR 生效），在会话标题栏右上角能看到画板图标。

---

## 配置

配置写在 profile 的 `cordis.patch.yml` 里该插件条目的 `config` 下。本仓库的 `cordis.patch.yml` 只开了 `enabled: true`，其余字段全部走默认值：

```yaml
- insert:
    - id: dsh-prompt-board
      name: dsh-prompt-board
      config:
        enabled: true
        comfyUrl: http://127.0.0.1:8188
        workflowDirs:
          - <ComfyUI 目录>\user\default\workflows
          - <自定义工作流目录>
```

**只配 `comfyUrl` 与 `workflowDirs` 两项就能跑。** 其余路径都能推导：`comfyInputDir` 从 ComfyUI 根推、`attachmentsDir` 从 `$DSH_HOME` 推，`poseRoot` 是可选功能。装在非默认位置（如 `/opt/ComfyUI` 或其他盘的 ComfyUI 目录）时，把 `workflowDirs` 指对即可，`/prompt-board/env` 会反推出真正的安装根并显示在提示条里。上面两个路径仅为示意，按实际环境替换。

十个字段（前九个默认值取自 `index.js` 顶部的 `default*` 函数与 `resolveConfig`；`maxAgentBurst` 由 `lib/canvas-routes.js` 直接读取）：

| 字段 | 类型 | 默认值 | 作用 |
|---|---|---|---|
| `comfyUrl` | string | `http://127.0.0.1:8188`（环境变量 `PROMPT_BOARD_COMFY_URL` 优先） | ComfyUI 的 API 基地址。末尾斜杠会被去掉；非 http/https 或解析不了会在 boot 的 `warnings` 里报 error，所有请求都会失败 |
| `workflowDirs` | string[] | 由 ComfyUI 根候选推导：`<root>` 与 `<root>/user/default/workflows` 成对展开。环境变量 `PROMPT_BOARD_WORKFLOW_DIRS`（`;` 或换行分隔）给了就完全替代推导结果；`PROMPT_BOARD_EXTRA_WORKFLOW_DIRS` 在其后追加 | 要扫描工作流 JSON 的目录。同步模块监听这些目录，新增/删除工作流后列表自动更新。**不存在的目录逐条进 `warnings`** |
| `comfyInputDir` | string | 按根候选逐个试 `<root>/input`，取第一个存在的；都没有就留空（`PROMPT_BOARD_COMFY_INPUT`） | ComfyUI 的 `input` 目录。参考图列表从这里读，导入的参考图也写到这里；`/prompt-board/ref-img` 只能读这个目录里的纯文件名 |
| `poseRoot` | string | 空；存在预置目录时自动采用（`PROMPT_BOARD_POSE_ROOT`） | 姿势库根目录（含 `poses.json`、`img/`、`thumbs/`）。未配置或不存在时：`/prompt-board/boot` 里姿势分类为空，`/prompt-board/poses` 回 `500 dir_unset` / `dir_missing`，**其余功能不受影响** |
| `attachmentsDir` | string | `$DSH_HOME/attachments`（没有 `DSH_HOME` 时退回 `~/.dsh/attachments`；`PROMPT_BOARD_ATTACHMENTS`） | 对话附件目录。参考图可以从这里挑，`/prompt-board/attachments` 列出其中的图片 |
| `maxBodyBytes` | number | `2097152`（2 MiB） | 单个请求体上限。`Content-Length` 超限直接 413，读流过程中超限也 413 |
| `jobTtlMs` | number | `21600000`（6 小时） | 内存里任务记录的保留时长，超时清理 |
| `draftTtlMs` | number | `600000`（10 分钟） | 草稿有效期。过期的草稿在 `/prompt-board/state` 里被丢弃，避免几小时前的推送突然改掉输入框 |
| `maxJobs` | number | `500` | 任务记录条数上限，超了按开始时间从旧到新删 |
| `maxAgentBurst` | number | `3`（环境变量 `PROMPT_BOARD_MAX_AGENT_BURST` 次之） | 画布公平上限：有用户任务等待时，连续派发多少个 agent 任务后放 1 个用户任务；`0` 表示有用户等待时始终优先用户。非负整数，改后需重载插件/重启 |

共同规则（前九个字段）：字符串留空 / 非数组 / 数字 ≤ 0 一律退回默认值，不抛错；路径配错不拦插件加载，而是收进 `warnings` 让 `/prompt-board/boot` 与 `/prompt-board/ping` 如实回报。`maxAgentBurst` 例外：`0` 是合法取值（有用户等待时始终优先用户），负数与非数字才退回默认 3。

### 环境变量

不改配置文件也能覆盖，**优先级：`config` > 环境变量 > 内置默认值**：

| 变量 | 覆盖什么 |
|---|---|
| `PROMPT_BOARD_COMFY_URL` | `comfyUrl` |
| `PROMPT_BOARD_COMFY_ROOT` | ComfyUI 安装根候选的**首选**（其余候选仍会依次尝试） |
| `PROMPT_BOARD_WORKFLOW_DIRS` | `workflowDirs`，`;` 或换行分隔，给了就**完全替代**推导结果 |
| `PROMPT_BOARD_EXTRA_WORKFLOW_DIRS` | 在推导结果之后**追加**工作流目录 |
| `PROMPT_BOARD_COMFY_INPUT` | `comfyInputDir` |
| `PROMPT_BOARD_POSE_ROOT` | `poseRoot` |
| `PROMPT_BOARD_ATTACHMENTS` | `attachmentsDir` |
| `PROMPT_BOARD_LORA_ROOT` | LoRA 校验用的 `models/loras` 根（只影响告警文案校正，不影响出图） |
| `PROMPT_BOARD_MAX_AGENT_BURST` | 画布队列公平上限 `maxAgentBurst`（默认 3） |

构建与自检脚本（`scripts/*.mjs`）另有一组变量，跑 `<script> --help` 会列出该脚本支持的全部参数与当前生效值。

---

## 数据文件

全部在 `data/` 下，每个文件干什么、怎么重新生成见 [`data/README.md`](data/README.md)。摘要：

| 文件 | 内容 | 来源 |
|---|---|---|
| `library.json` | 词库：`groups` + `terms`。**随插件发布的默认词库**，69 组 / 1440 条，其中 755 条 `sensitive: true` | 随包发布；`node scripts/build-library.mjs` 会覆盖它 |
| `workflows.json` | 工作流索引：路径、格式、节点映射、默认参数、缩略图用的 graph | `node scripts/build-workflows.mjs`（必须本地生成，含绝对路径） |
| `poses.json` | 姿势库索引：分类 + 缩略图/原图文件名 | `node scripts/build-poses.mjs` |
| `workflow-meta.json` | 工作流体检（runnable / fixable / broken）与中文功能标注 | `node scripts/build-workflow-meta.mjs`。**画板会在快照过期时自动重建**（见下） |
| `zh-map.json`、`zh-map-extra.json` | 人工确认的英文→中文对照（398 条国籍/族裔等专名） | **随包发布**，人工维护 |
| `nsfw-map.json` | 成人向补充组（私处 / 乳首 / 阴毛，39 条）与胸型对照 | **随包发布**，人工维护 |
| `vocab-local.json` | 本地素材库提取的词表（9 组 / 838 条），每条带 `src` 可溯源 | **随包发布**；`build-library.mjs` 会读它 |
| `canvas-catalog.json` | 画布随包 catalog：4 个底模家族、4 组 53 枚 LoRA 与兼容归属（`qwen_MCNL_v1.0` 归 Qwen-Image-2.1）、采样器/调度器离线兜底 | **随包发布**；用户可放 `stateDir/canvas-catalog.json` 整份覆盖（见 `docs/CANVAS.md`） |
| `library.example.json`、`workflows.example.json` | 小规模示例（14 组 / 74 条词 + 2 条工作流条目） | 手写，随仓库提交 |

四个构建脚本只读源目录、只覆盖写自己的输出，不改任何既有词库或工作流。**唯一要注意的是 `build-library.mjs` 的输出名就是 `data/library.json`，会把随包默认词库换成按本地素材生成的那份**——重生成前先 `cp data/library.json data/library.local-bak.json` 留一份（`.gitignore` 已覆盖这个名字）。

`zh-map` / `nsfw-map` / `vocab-local` 三个映射文件是 `build-library.mjs` 的输入。随包发布它们的意义是：**不跑构建脚本也能读懂词库是怎么来的、中文译名依据什么**；跑了则能在自己机器上重新生成一份完整词库。缺任何一个时 `build-library.mjs` 都会跳过对应来源并打 `[WARN]`，不会崩。

---

## 解禁机制（敏感词为什么能出图）

> **适用范围声明**：以下工作流、模型组合、`skills/` 手册与权重数值，全部来自某套特定环境（ComfyUI 0.43.0、8G 显存、指定底座与 LoRA）的实测记录，**仅作为配置思路的参考**。每台主机的显卡、显存、ComfyUI 版本、已装底座与工作流都不相同，直接照搬参数未必能得到相同结果。应按本机实际环境替换底座、模型、工作流与词库。

一句话：**安全对齐让底座「学会了不画」，解禁 LoRA 是把它往「敢画」的方向拉回来的一层低秩补丁，代价是画质。**

完整说明见 [`docs/UNLOCK.md`](docs/UNLOCK.md)，含三条路线的权重、耗时、画质代价，`nsfw_qwen_21` 从 0 到 1.2 的实测曲线，以及负向词生效的三个条件。这里只给最常用的四条：

| 场景 | 用什么 | 权重 |
|---|---|---|
| 要解禁 + 要画质 | Qwen-Image-2.1 + `nsfw_qwen_21` | **0.6**（0→0.4 是画质断崖，0.6 是甜点） |
| 要解禁 + 要极限 | 同上 | 1.0，接受细节明显下降 |
| 要快 + 要解禁 | Krea2 + `krea2_nsfw_v02` | 0.8–1.2 |
| 要 MOSS 的排版能力 | `dirtyMoss`（自带解禁微调） | 不额外挂 LoRA |

**负向词要生效必须三个条件同时成立**：`TextEncodeQwenImage21` 的 negative 输出接 `['4', 1]`、`negative_prompt` 非空、`cfg` 提到 3.0。缺一个就静默失效——实测「接错端口 + 空负向词」与「接对 + 填词」两组图**逐像素相同**。

面板会直接标出每条工作流靠什么解禁：工作流下拉里显示 `［高·nsfw_qwen_21@1］`，选中后敏感适用性区块展开显示文件名与权重。

> **In English**: Safety alignment teaches the base model not to draw nudity; an unlock LoRA is a low-rank patch that pulls the same concepts back, at the cost of high-frequency detail. `nsfw_qwen_21` at 0.6 is the quality/uncensoring sweet spot; above 1.0 the image gets visibly soft. Negative prompts only take effect when the negative output slot is wired to `['4', 1]`, `negative_prompt` is non-empty, and `cfg` is raised to 3.0 — miss one and it silently does nothing. Full detail in `docs/UNLOCK.md`.

---

## 首次使用

> **使用前提（必读）**：敏感词默认不在画板上列出，需要点词库顶部的「敏感词·未解锁」才会展开；而这些词要出正常结果，**必须配 NSFW 相关的工作流**（示例环境采用 Qwen-Image-2.1 越狱版与 MOSS 系列），用普通的、经过安全对齐的底座去跑敏感词，会被过滤或直接出废图。
>
> **Prerequisite**: Sensitive terms stay collapsed until you click **"Sensitive terms · locked"** at the top of the library tab, and they only produce usable output with an NSFW-capable workflow (here: the uncensored Qwen-Image-2.1 build, or the MOSS family). Running them through a safety-aligned base model gets filtered, or yields garbage.

装好即可用：`data/library.json` 随包发布，词库分页一打开就有词条。只有工作流这一块需要本地生成一次。

刚装好、还没跑过 `build-workflows.mjs` 时：

- `/prompt-board/boot` 能读到默认词库，但 `workflows.json` 不存在，回的是空骨架 `{workflows: []}`，`warnings` 里列出「数据文件不存在：…」。
- 面板表现是**词库有词、工作流 0 个**，点「运行工作流」会拿到 `409 no_workflows`，提示先跑 `scripts/build-workflows.mjs`。
- 这是「尚未扫描本地工作流」，不是装坏了。两种走法：
  1. 直接生成真实索引：`node scripts/build-workflows.mjs`（`workflowDirs` 指对之后，它会把磁盘上的工作流 JSON 扫进来）。要连体检结论一起有，再跑 `node scripts/build-workflow-meta.mjs`。
  2. 只想先验证界面：把 `data/workflows.example.json` 复制成 `data/workflows.json`。那两条 `path` 是占位路径，提交会得到 `workflow_file_missing`，只能用来验证界面。

示例条目不会被构建覆盖（写的是正式文件名），可以留着当参考。

### 与示例环境的唯一差异

示例环境执行过 `node scripts/build-workflow-meta.mjs`，因而附带一份 `data/workflow-meta.json`。它提供三样东西：

| 少了它会怎样 | 补上后 |
|---|---|
| 工作流下拉里只有文件名 | 多一段中文功能标注（例：`真人·写实·竖屏`） |
| 「敏感适用」筛选只有「全部」 | 出现高 / 中 / 低三档，按机检结果分类 |
| 工作流不可用时只显示「跑不了」 | 写明原因（缺参考图 / LoRA 路径写错 / 负向槽接错 / 节点类型不存在）与修法 |

**这只是「跑没跑过分析脚本」的差别，不是版本差异。** 想完全对齐，跑一次：

```
node scripts/build-workflow-meta.mjs
```

它读 `data/workflows.json`、各工作流源文件、`models/`、`input/`，并 `GET` ComfyUI 的 `/object_info`，只写 `data/workflow-meta.json`，不动任何工作流文件。ComfyUI 没开时可以用 `--oi <object_info.json>` 离线跑。不跑也能正常出图。

面板顶部的探测提示条会在缺这份数据时给出这条提示，所以不用记命令。

---

## 私人特色化：换成自己的词库与工作流

随包附带的词库、工作流、模型标注与 `skills/` 手册都是**示例配置**，可以直接用，也可以整体替换。由于每台主机的底座、模型、工作流与素材都不同，替换成自己的配置才能发挥这个插件的实际价值。下面按「改什么 → 怎么改 → 注意什么」给完整步骤。

### 一、换成自己的工作流

工作流索引由 `scripts/build-workflows.mjs` 从磁盘上的工作流 JSON 生成，索引里记录的是**绝对路径**，所以必须在本机生成，不能直接复制示例。

1. 把 ComfyUI 的工作流 `.json` 文件放到一个固定目录（例如 `<ComfyUI>/user/default/workflows`）。
2. 在 profile 的 `cordis.patch.yml` 里把 `workflowDirs` 指向该目录，或用环境变量 `PROMPT_BOARD_WORKFLOW_DIRS` 指定（多个目录用 `;` 分隔）。
3. 生成索引：
   ```
   node scripts/build-workflows.mjs --dirs=<工作流目录> --out=data/workflows.json
   ```
   不传 `--dirs` 时用内置推导规则；跑 `node scripts/build-workflows.mjs --help` 可查看全部参数与当前生效值。
4. 打开面板，工作流分页会自动列出扫描到的条目。只接受 **API 格式**工作流；UI 格式需要在 ComfyUI 界面里导出为 API 格式。

可选：再跑 `node scripts/build-workflow-meta.mjs` 生成体检数据，得到中文标注、敏感度分级与不可用原因。ComfyUI 未启动时用 `--oi <object_info.json>` 离线跑。

### 自动重建（改完工作流，告警自己消失）

`/prompt-board/boot` 在返回数据前会先调 `rebuildMetaIfStale()`：

1. 扫一遍 `workflowDirs` 顶层的 `*.json`，取最大 mtime；
2. 跟 `data/workflow-meta.json` 的 mtime 比；
3. 有文件更新 → `execFile` 跑 `scripts/build-workflow-meta.mjs` 重建，然后返回新数据；
4. 没更新 → 直接返回旧快照。

返回体里带 `metaRebuild: { rebuilt, reason, trigger?, ms? }`，排障时看这个字段就知道是「没触发」还是「触发了但失败」。重建失败**不阻断** boot，照常返回旧快照。

`lib/scan-workflows.js` 那边同步做了两件事，两者缺一不可：

- 扫描时给每条记 `fileMtime`；重扫发现磁盘 mtime 变了（或老基线没有该字段）就**丢弃旧条目重新解析**。原来对基线已有条目是原样沿用，改了源文件也永远拿旧 `graph`/`models`。
- 重解析时**继承原 id**，并做一次全局 id 去重。`slug()` 会把纯中文名过滤成空串（`MOSS-文生图` / `MOSS-图像编辑` 全塌缩成 `moss`），而前端按 id 建字典，重名会互相覆盖、点 A 跑成 B。

仍需要手动跑脚本的情况：改了 `build-workflow-meta.mjs` 里的 `VERDICTS`/`LABELS` 表（那是脚本自身逻辑，不体现在任何工作流的 mtime 上）。

### 工作流防线（`scripts/guard-workflows.mjs`）

`build-workflow-meta.mjs` 负责**描述现状**，`guard-workflows.mjs` 负责**判定对错**：exit code 非 0 就是有真问题，可直接接 CI 或提交前钩子。

```bash
node scripts/guard-workflows.mjs              # 全量检查，有问题 exit 1
node scripts/guard-workflows.mjs --json       # 机器可读
node scripts/guard-workflows.mjs --only qwen  # 只看 id 含 qwen 的
node scripts/guard-workflows.mjs --strict     # fixable 也算失败（提交前用）
```

检查项每一项都对应一次真实踩坑：

| 码 | 检查 | 为什么必须查 |
|---|---|---|
| G1 | 模型文件存在性（含正/反斜杠两种写法、子目录前缀） | 文件名写错、文件在子目录里却只写了裸名 |
| G2 | **LoRA 维度匹配** | 文件在盘上但维度不对（3072 挂 4096 底模）会**静默失效**——不报错、无效果，是最难发现的一类 |
| G3 | 节点类型已注册 | `custom_nodes` 没装对应插件，提交必失败 |
| G4 | 连线槽位合法 | slot 越界（如 `GroundingDinoSAMSegment` 是 IMAGE=0 / MASK=1，接反必错） |
| G5 | 参考图就位 | `LoadImage` 指向 `input/` 里不存在的文件，提交即 400 |
| G6 | UI 格式标记 | 画板只提交 API 格式 |
| G7 | **无重复 id** | 前端按 id 建字典，重名会互相覆盖、点 A 跑成 B |
| G8 | **无孤立节点** | 节点在、参数对、图能跑，但输出没进任何下游——接了参考图却没连出去时，参考图等于没接 |
| G9 | **无占位/空提示词** | `"test portrait"` 这类占位串残留在生产文件里，能跑但出的是泛化结果 |
| G10 | **cfg=1 却填了负向词** | `comfy/samplers.py` 在 `cfg≈1.0` 时把 uncond 置 None，负向词 100% 无效——以为在防崩其实没防 |
| G11 | **无恒等遮罩链** | `A OR (X AND A) ≡ A`，算了半天等于没算。中间量非零、看起来链路是通的，肉眼和校验都发现不了 |
| G12 | 单输出槽编码器配 cfg=1 | 设计边界（如 `TextEncodeQwenImageEdit` 只有 1 个输出槽），只作**提示**不计告警 |

#### UI 格式转 API 格式（`scripts/ui2api.mjs`）

画板只提交 API 格式，所以 UI 格式的工作流在面板里永远显示"不能提交"。手工在 ComfyUI 里「导出(API)」对**带子图**的工作流经常导不出来（子图会被拍平但端口映射容易错），所以插件自带一个转换器。

```bash
# 转换 + 落地 + 让 ComfyUI 当场验一次（推荐）
node scripts/ui2api.mjs --src MOSS-文生图.json --out MOSS-文生图-API.json --verify

# 只转换看结果，不写文件
node scripts/ui2api.mjs --src MOSS-文生图.json

# 扫出所有 UI 格式工作流
node scripts/ui2api.mjs --scan
```

**子图展开规则**（实测得出，不是猜的）：

| 现象 | 含义 |
|---|---|
| 顶层节点 `type` 是 UUID | 这是**子图实例**，不是注册节点 |
| 实例的 `widgets_values` | 按子图 `inputs[].name` 顺序对齐 |
| 子图连线 `origin_id === -10` | 来自**子图外部输入**，`origin_slot` 是 `inputs` 下标 |
| 子图连线 `target_id === -20` | 送到**子图输出** |

> 转换实现只有一套：`scripts/ui2api.mjs` 直接 import `lib/canvas-uiapi.js` 的 `uiToApi`（画布运行/导出 API 也走同一个函数）。嵌套子图按实例逐层展开（id 前缀递归），输出源统一经 `resolveOrigin` 追溯 Reroute / Primitive 字面量 / mode 2 静音 / mode 4 旁路 / 嵌套实例输出；定义成环（A→B→A 或自引用）会告警并安全跳过。相关合成用例在 `scripts/check-canvas-core.mjs` 与 `scripts/check-canvas-subgraph.mjs`。

转换时四类节点要特殊处理，每一条都是踩出来的：

| 节点 | 处理 | 为什么 |
|---|---|---|
| 同时有 `widgets_values_named` 和位置数组的普通节点 | **位置数组优先**（按 `/object_info` 的 widgetOrder 对齐），位置数组缺的键才用 named 补 | ComfyUI 前端只认 `widgets_values` 位置数组，named 只是便利视图、可能过期。2026-12-20 实测：`MOSS-文生图-扁平版.json` 的 named 写 25 步/2.5/er_sde，位置数组与节点说明都是 50 步/3.0/euler；旧实现按 named 转出的 API 参数与 label 冲突 |
| `COMFY_DYNAMICCOMBO_V3` 这类"一个 widget 展开成多个子键"的节点 | 仍以 `widgets_values_named` 为准 | 位置数组在这种节点上会错位。实测 `TextGenerate` 的 `0.95` 被写给了 `mtp` |
| `PrimitiveNode` | 收成「id → 字面量」映射，**不产出节点** | 丢了它会让下游指向不存在的 id（实测报 `'18/13'`、`'25'`） |
| `ImageCompare` / `Painter` / `CreateBoundingBoxes` | **整节点丢弃** | 必填输入（`compare_view` / `editor_state` / `last_incoming`）是浏览器内存里的编辑器状态，无法序列化 |
| `PreviewAny` | **必须保留** | 它输出 STRING 且会被 `CLIPTextEncode` 消费；丢了会让下游断链（实测报 `'18/13'`） |

`--verify` 会真的 POST 一次 `/prompt`，拿到 `prompt_id` 后立刻撤单，不留测试任务。**验证失败的文件不会落地**，避免留下一个"看起来有但跑不了"的 API 文件。

已转出的 API 版（实测 ComfyUI 全部接受）：`MOSS-文生图-API`、`MOSS-图像编辑-API`、`MOSS-文生图-扁平版-API`、`MOSS-Base版-文生图-API`。

**转不了的两类，原因是资源而非代码**：

| 工作流 | 卡在哪 |
|---|---|
| `MOSS-文生图-布局定位`、`MOSS-Base版-布局定位` | 核心是 `CreateBoundingBoxes` 手动画框节点，输入是浏览器内存里的编辑器状态，**天生不能进 API** |
| `MOSS-色彩深度控制` | 缺 MoGe 3 权重（`models\geometry_estimation\` 只有 0 字节占位文件）+ 缺参考图 `surreal_portrait_blueskinned_1013_00001_.png` |

ComfyUI 未启动时 G3/G4 自动跳过（拿不到 `/object_info`）。`default_workflow.json`（ComfyUI 出厂空模板）不参与检查，但会在输出的「已排除」段明确列出——**不是静默跳过**。

**凡是要看参数值的检查（G8~G12），都从工作流源文件读节点，不读 `data/workflows.json`。** 后者里的 `graph` 只有 `{id,type,x,y}` + `edges`，没有 `inputs`——早期版本按 graph 判，这几项检查会静默全部跳过。

#### 防线在运行时也会自动跑

`/prompt-board/boot` 的响应里带一个 `guard` 字段：

```json
{
  "guard": {
    "available": true,
    "ok": true,
    "total": 44,
    "hardErrors": 0,
    "softWarns": 0,
    "dupIds": [],
    "problems": [{ "id": "...", "name": "...", "issues": [{ "code": "G2", "level": "error", "msg": "...", "hint": "..." }] }],
    "at": 1765638000000
  }
}
```

设计取舍：

- **缓存 60 秒**，不做成每次 boot 都起子进程；快照刚重建过时强制失效（工作流刚变，缓存必须重跑）。
- **失败绝不阻断 boot**：guard 崩了、node 找不到、ComfyUI 没开，都只让 `guard.available` 变成 `false`，画板照常出数据。防线是增益，不是闸门。
- **exit 1 不算运行失败**，那是「查出了真问题」，`findings` 会照常带回。
- `problems` 只带有问题的条目（每条只留 `id`/`name`/`issues`），实测 44 条全通过时约 3.5KB。

这样改完任何工作流，点开画板就能看到「这条到底能不能真跑」，不必等某个记得跑脚本的人来发现。

### 二、换成自己的词库

词库本体是 `data/library.json`，结构为 `{ groups: [...], terms: [...] }`。三种改法，按工作量递增：

**方式 1 — 直接编辑（最快）**

按现有结构增删词条即可，字段含义见 [`data/README.md`](data/README.md)：

```json
{
  "id": "分组标识",
  "name": "分组显示名",
  "nameEn": "group-name",
  "order": 1,
  "join": ", ",
  "multi": false,
  "sensitive": false,
  "polarity": "positive"
}
```

```json
{
  "id": "分组.词条标识",
  "group": "分组标识",
  "en": "english term",
  "zh": "中文译名",
  "sensitive": false,
  "source": "来源说明"
}
```

要点：`group` 必须指向一个存在的分组；`multi: false` 的正向分组内点第二个词会替换第一个（单选）；**负向分组不设单选**，即使词库里写了 `multi: false`，读盘/构建/前端三处都会按 `polarity` / `negative_` / `local_neg_` / 名字兜底强制可叠加；`sensitive: true` 的词条默认不显示，需点「敏感词·未解锁」。`en` 是提交给 ComfyUI 的实际文本，`zh` 只用于显示。

**方式 2 — 通过构建脚本从素材重建**

`scripts/build-library.mjs` 从四类来源合成词库：`ComfyUI_RandomPerson` 数据目录、`zh-map*.json` 中文对照、`nsfw-map.json` 成人向补充、`vocab-local.json` 本地词表。合并后写入 `data/library.json`。

```
node scripts/build-library.mjs --help     # 查看全部输入路径与当前生效值
node scripts/build-library.mjs
```

**此脚本会覆盖 `data/library.json`**，执行前先备份：`cp data/library.json data/library.local-bak.json`（该文件名已被 `.gitignore` 忽略）。缺任一输入源时脚本跳过该来源并打 `[WARN]`，不会中断。

**方式 3 — 从空壳起盘**

只想验证界面时，把 `data/library.example.json` 复制成 `data/library.json`，得到一份 14 组 / 74 条的普通词库，再逐条替换。

### 三、词条中文译名的维护

`en → zh` 对照放在 `data/zh-map.json` 与 `data/zh-map-extra.json`，键必须与词条的 `en` **逐字节一致**。未收录的词条会标 `zh_missing: true`，界面显示纯英文加 `EN` 角标，不做机翻。新增译名时追加到这两个文件，再跑一次 `build-library.mjs` 或直接改 `library.json` 里对应词条的 `zh` 字段。

### 四、私密词库与公开仓库的分离

`data/library.json` 会随插件发布。若词库含不希望公开的内容，不要把改动提交进仓库：

1. 在 `.gitignore` 中确认 `data/library.json` 已被忽略（公开仓库默认不忽略它，因为随包发布）。
2. 用本地副本 `data/library.local-bak.json` 保存私有词库，该文件已被忽略。
3. 每次启动前把私有副本覆盖回 `data/library.json`，或用环境变量指向自定义数据目录（见下）。

### 五、路径与端口的个性化

全部路径都支持三层覆盖，优先级为 **`config` > 环境变量 > 内置推导**：

```
comfyUrl          ComfyUI API 地址，默认 http://127.0.0.1:8188
workflowDirs      工作流 JSON 所在目录
comfyInputDir     ComfyUI 的 input 目录（参考图来源）
poseRoot          姿势库根目录（可选）
attachmentsDir    对话附件目录，默认 $DSH_HOME/attachments
```

ComfyUI 不在默认位置时，只需把 `workflowDirs` 指对，`/prompt-board/env` 会自动反推安装根目录并显示在面板提示条里。改变 `comfyUrl` 端口后，面板顶部指示灯与离线提示会同步显示新地址。

### 六、改完之后的验证

1. 面板顶部提示条：应显示工作流数量、可跑数量与识别到的底座家族；有缺失项会逐条写明。
2. `GET /prompt-board/boot`：检查 `workflows.workflows` 条数、`library.terms` 条数、`warnings` 是否为空。
3. `GET /prompt-board/env`：检查 `models.families` 是否列出本机已装底座，`root.path` 是否正确反推。
4. 完整自检：`node scripts/verify.mjs`，无 FAIL 项即可。

---

## 自动探测

插件启动时会把「这台机器上到底有什么」探一遍（`lib/env-probe.js`，只 `stat` / `readdir` / 发 `GET`），结果汇总成**面板顶部的一条提示条**，缺什么就写什么，无需手动翻查配置文件与 ComfyUI 目录。每条提示带三样东西：`level`（`error` 挡住操作 / `warn` 提醒 / `info` 陈述）、`field`（对应哪个配置项，便于定位需要修改的配置项）、`code`（机器可读的原因）。

| 探测项 | 怎么探 | 探不到时的表现 |
|---|---|---|
| ComfyUI 是否在本机运行 | `GET {comfyUrl}/system_stats`，4 秒超时 | 面板顶部指示灯变红，「运行工作流」按钮禁用，提示条写明「连不上 ComfyUI（`http://127.0.0.1:8188`）：… 启动 ComfyUI 后刷新，或改配置里的 comfyUrl」 |
| ComfyUI 安装根目录 | 先按 `comfyInputDir` 的上级目录反推，不成再按 `workflowDirs` 的上级反推，最后试常见安装路径候选 | 三种都没命中时报「没找到 ComfyUI 安装目录……参考图与模型探测会失效，请手动配置 comfyInputDir」；只是猜出来而没确认时，提示条会说明它是按哪条线索猜的，便于核对 |
| 已装的工作流 JSON | 读 `workflows.json` 索引做统计（目录扫描由 `scripts/build-workflows.mjs` 与 `lib/sync.js` 负责） | 索引为空报「工作流索引是空的，先跑 `scripts/build-workflows.mjs`」；有索引但没有一条能跑时，报出 UI 格式 / 已失效 / 文件缺失各多少条；正常时给一条 info：「工作流 N 条，可跑 M 条，覆盖底座：…」 |
| 已装的模型底座 | 扫 ComfyUI 安装目录下的 `models/`：`checkpoints`、`diffusion_models`、`unet`、`loras`、`vae`、`clip`、`text_encoders`（顺带也数 `controlnet`、`upscale_models`、`embeddings`） | 报告每个目录的文件数与从文件名识别出的底座家族：Qwen-Image-2.1 / Qwen-Image / MOSS-Image（含 dirtyMoss 微调）/ Krea2 / Krea / Illustrious、Pony、SDXL / FLUX / SD1.5。`models/` 里一个权重都没有时直接报「没有模型的工作流一提交就会被 ComfyUI 判 `value_not_in_list`」 |

提示条把「有模型但没工作流」和「有工作流但缺模型」分开说——这两种情况修法完全不同。探测只读，不写文件、不改配置；模型目录可能有上千个文件，所以结果按目录 `mtime` 缓存、**并叠加 60 秒 TTL**，目录没变且未超时就复用上次结果，不会每轮轮询都重扫。

---

## HTTP 接口

Host 侧注册 `webServer.register`，全部走同源校验：带 `Origin` 且与 `Host` 不一致时回 `403 cross_origin`。共 33 条（旧画板 22 条 + 画布 11 条）。

**`index.js` 的 `routeSpecs`（15 条）**

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/prompt-board/boot` | 一次取齐：词库、工作流索引、ComfyUI 是否在线、姿势分类与总数、工作流中文标注、参考图槽位、数据文件版本（mtime）、功能开关、配置健康度 `warnings` |
| GET | `/prompt-board/checks` | 后台体检快照：工作流元信息与 guard 结果、存储落点（`stateDir`/`userDir`/是否退回随包目录） |
| GET | `/prompt-board/update` | 检查 npm 上的新版本（只对 npm 包名安装的副本生效；查询失败静默返回 `updateAvailable: false`） |
| GET | `/prompt-board/state` | 轮询用：数据版本、当前任务进度、待取草稿、ComfyUI 在线状态 |
| POST | `/prompt-board/draft` | 推一份草稿（`workflowId`、`positive`、`negative`、`seed`、`steps`、`size`、`refImage`、`note`），画板下一轮取走并填进输入框 |
| GET / POST | `/prompt-board/personal` | 读写用户个人数据 `personal.json`（GET 读；POST 只接受 `runs` / `presets` / `recent` / `favorites` 四个数组字段） |
| GET / POST | `/prompt-board/library` | GET 读词库；POST 整体写词库（写前备份 `library.bak-<时间戳>.json`，先写临时文件再 rename，并校验 `terms` 非空、每条有 `en`、`group` 必须在 `groups` 里存在） |
| GET | `/prompt-board/workflows` | 读工作流索引 |
| POST | `/prompt-board/run` | 提交任务：按 `workflowId`（先匹配 `name` 再退回 `id`）读工作流 JSON、写入提示词与参数、修正 `lora_name` 斜杠、POST 给 ComfyUI，返回 `promptId` 与被跳过的字段 `skipped` |
| GET | `/prompt-board/live` | 实时队列：队首任务（含来源是本面板还是外部）、排队中的前 8 条、最近完成的前 6 条与出图文件名 |
| GET | `/prompt-board/job?id=<promptId>` | 单任务状态：`running` / `done` / `error` / `lost`，带出图列表与 ComfyUI 的报错原文 |
| POST | `/prompt-board/cancel`（前缀路由） | 取消任务。走 ComfyUI 的原子端点 `POST /api/jobs/{id}/cancel`；空 `promptId` 一律拒绝，避免误触整机中断 |
| GET | `/prompt-board/img`（前缀路由） | 代理出图：`filename` + 可选 `subfolder` + `type`（只允许 `output` / `temp`），挡 `..`、绝对路径与 `\0` |
| GET | `/prompt-board/ping` | 诊断：ComfyUI 状态、内存里任务数、各目录是否存在、`warnings` 条数 |
| GET | `/prompt-board/env` | 环境探测：ComfyUI 是否在线及版本、安装根目录及其推定来源、各模型目录文件数与底座家族、工作流条数与可跑条数，以及汇总后的 `hints`。`?fresh=1` 强制重扫（清缓存），`?models=0` 跳过模型目录扫描（首屏用） |

**`lib/refimage.js` 注册的 7 条**

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/prompt-board/poses` | 姿势库分页列表，支持 `offset` / `limit` / `category` |
| GET | `/prompt-board/pose-img` | 姿势图代理，`file` 为纯文件名，`size=thumb`（默认）或 `full` |
| GET | `/prompt-board/refs` | 列出 ComfyUI `input` 目录里的图片 |
| GET | `/prompt-board/ref-img` | 代理 `input` 目录里的单张图，`name` 必须是纯文件名 |
| POST | `/prompt-board/ref-import` | 导入参考图到 `input` 目录，`source` 支持 `pose` / `attachment` / `upload`（`dataUrl`）；按文件头嗅探 png/jpg/webp，不猜扩展名 |
| GET | `/prompt-board/attachments` | 列出对话附件里的图片 |
| GET | `/prompt-board/attachment-img` | 代理单张附件图，`sha` 或 `name` |

**画布 `lib/canvas-routes.js` 注册的 11 条**（路径前缀 `/prompt-board/`，明细与字段见 [`docs/CANVAS.md`](docs/CANVAS.md) §5）：`GET /canvas/boot`、`GET /canvas/models`、`GET /canvas/object-info`、`GET /canvas/workflows`、`GET /canvas/workflow?id=`、`GET /canvas/starter`、`GET /canvas/quick-template?id=`、`POST /canvas/convert`、`POST /canvas/run`、`GET /canvas/queue`、`POST /canvas/cancel`。

错误统一为 `{ ok: false, code, error, ... }`，`code` 可分类显示（`no_workflows`、`workflow_not_found`、`workflow_ui_format`、`comfy_offline`、`comfy_rejected`、`workflow_file_missing` 等）。环境探测那条不报错，任何一项探不到都只把原因写进 `hints`，保证面板总能拿到可渲染的数据。

---

## 故障排查

| 症状 | 原因 | 怎么办 |
|---|---|---|
| 面板顶部黄色提示条说某个目录不存在（同一份内容也在 `/prompt-board/boot` 的 `warnings` 里） | `workflowDirs` / `comfyInputDir` / `poseRoot` / `attachmentsDir` 里有路径在本机不存在。插件刻意不因此加载失败，改把每条收进 `warnings`，字段名直接写在消息里 | 先 `GET /prompt-board/ping` 看 `config` 里哪一项为 `false`（它按目录是否存在回报布尔值），再将 `config` 中该项改为实际路径。工作流目录指向 ComfyUI 存放 `*.json` 的目录；`comfyInputDir` 指向 ComfyUI 安装下的 `input` |
| 头部指示灯变红，显示「连不上 ComfyUI」/「127.0.0.1:8188 连不上」 | ComfyUI 没开，或端口不是 8188，或 `comfyUrl` 写错 | 先在浏览器打开 `http://127.0.0.1:8188/system_stats` 确认能出 JSON；用 `--port` 换过端口就改 `comfyUrl`。提交时会得到 `503 comfy_offline` |
| 提交被拒，提示 `value_not_in_list` | 工作流里写的模型文件在本机没有：UNet / CLIP / VAE / checkpoint / LoRA 哪个不在就对应该类提示（`hint` 会说明是 LoRA 还是主模型） | 把对应文件放进 ComfyUI 的 `models\unet`、`models\clip`、`models\vae`、`models\checkpoints`、`models\loras`，文件名与工作流里的字符串逐字一致（LoRA 用的是反斜杠 `Qwen-Image\xxx.safetensors`）。放好后重开面板，`workflow-meta.json` 也要重跑才更新体检结论 |
| 提交被拒或运行报错 `Invalid image file` | 工作流 `LoadImage` 节点的默认文件名（`src.png` / `body.png` 之类）在本机 `input` 目录里不存在 | 在「参考图」里选一张，或用 `/prompt-board/ref-import` 导入。`/prompt-board/boot` 的 `refSlots` 已经标了每个槽位 `missing: true`，选好后变 `false` |
| 出图页显示「任务已丢失」 | `/prompt-board/job` 在 ComfyUI 的 `/history` 和 `/queue` 里都找不到这个 `promptId`——通常是 ComfyUI 重启过、历史被清过 | 重新提交即可。这个状态是刻意的，不会一直报 `running` 把运行按钮永久灰掉 |
| 工作流分页提示「该工作流是 UI 格式，不能提交」 | `workflows.json` 里这条 `format` 不是 `api`。UI 格式只能在 ComfyUI 界面里打开 | 在 ComfyUI 里用「导出（API）」重新存一份 API 格式 JSON，再跑 `node scripts/build-workflows.mjs` 重建索引，或手工把该条的 `path` 指到 API 文件 |
| 面板打不开 / 标题栏图标消失 | 宿主升级后 `conversation.session.header.utilities` 或 `shell.overlay` 席位改名/移位，或主题令牌缺失 | 跑 `node scripts/compat-check.mjs`（`node scripts/verify.mjs` 也会包它）：它会逐项检查 `dsh.engines.dsh` 是否仍覆盖宿主版本、5 个 slot 是否还在官方目录、用到的 16 个主题令牌、`webServer.register` 与 `locale.register/bind` 是否还在。哪项 `FAIL` 就按它指的名字改 |
| 左侧栏没有「画布」/ 画布页提示「接口不存在：宿主版本可能太旧」 | v0.5.0 新增了 Host 路由，只刷新页面不会加载 | 在插件页把 `dsh-prompt-board` 关掉再打开，或重启 DSH，然后刷新页面；旧画板不受影响。详见 [`docs/CANVAS.md`](docs/CANVAS.md) §8 |
| 词库、工作流都显示 0 | `data/library.json` / `data/workflows.json` 不存在或 JSON 坏了（少一个括号就会解析失败，退回空骨架） | `GET /prompt-board/ping`，或看 `/prompt-board/boot` 的 `warnings` 里有没有「数据文件解析失败」；有就修 JSON，或跑对应构建脚本重生成 |
| 写了词库但面板不刷新 | 面板按文件 mtime 判断变化 | 手工改完文件后 mtime 会变，正常会刷新；如果是替换成了相同 mtime 的副本，重开面板 |
| 负向框填了但没效果 | `cfg=1.0` 时负向分支数学上被丢弃；或负向接到了单输出编码节点、没有负向槽 | 画布快捷模式在 `cfg=1` 时会隐藏负向框并给出「cfg=1：负向提示词不生效」，把 CFG 调到 >1 后自动恢复；单输出编码器工作流则不显示负向框。告警区按【正常/异常】分级并附理由，设计说明不再用告警色吓人 |

---

## 已知限制

- **只有 API 格式的工作流能被提交。** UI 格式（只能在 ComfyUI 界面里打开的那种）会在工作流分页给出提示，运行按钮不会提交它，后端直接回 `400 workflow_ui_format`。
- **不判断词条之间的语义冲突。** 正向分组只按 `multi: false` 处理显式互斥（同组单选替换）；负向分组始终可叠加（崩点词彼此不互斥，旧词库里的两个单选负向组已修正，老用户词库读盘时也会自动纠正）。「穿西装 + 泳装」这类跨组矛盾不会拦。
- **一键添加全部负向词可能很长。** 两档都会把上百条负向词一次拼进框里（数量随词库变化），可能超出模型的文本窗口而被截断；这是为了让用户自己裁剪，插件不做长度截断。
- **出图只列表，不做后处理。** 没有放大、局部重绘、抠图、批量重跑这类操作，要这些请回 ComfyUI。
- **进度是增强项，不是硬依赖。** 节点级进度来自 ComfyUI 的 WebSocket 事件；`lib/progress.js` 缺失或连不上时，画板退回只显示「运行中 / 完成 / 失败」，出图不受影响。工作流目录同步（`lib/sync.js`）同理，坏了只是列表不自动更新。
- **任务表是纯内存的。** dsh 重启后 `/prompt-board/job` 里的历史任务记录消失；已经在 ComfyUI `/history` 里的任务仍能在「实时」页看到，只是来源标成外部任务。
- **参考图只能是 png / jpg / webp**，按文件头嗅探，不按扩展名猜。单张导入上限 32 MiB（超过回 413），`ref-import` 的请求体另有 48 MiB 上限；`maxBodyBytes` 只管 `index.js` 那条路由族，管不到参考图接口。
- **参考图写入只填节点本来就有的输入键。** 工作流没有负向输入键、没有对应参数键时不会被硬塞，提交结果里的 `skipped` 会列出哪些键被跳过。
- **`/prompt-board/cancel` 依赖 ComfyUI 的 `/api/jobs/{id}/cancel`。** 版本过旧时该端点 404，画板会明确回报「需要手动停止」，不假装取消成功。
- **不保证多实例共存。** 两个 ComfyUI 同时挂着时只取 `workflowDirs` 的第一个，不做合并，否则列表会出现重复条目。
- **中文本地化只覆盖词库里确有译法的部分。** 未收录的条目保持 `zh_missing: true`，显示成纯英文加 `EN` 角标，不机翻。
- **配置告警只有一处权威来源。** 目录不存在、`comfyUrl` 写错、数据文件解析失败都汇总在 `/prompt-board/boot` 的 `warnings` 里；排障时以它和 `/prompt-board/ping` 为准，不要靠面板上的空列表反推。
- **`/prompt-board/*` 走同源校验，不走宿主登录态。** 每个请求都检查 `Origin` 与 `Host` 是否一致（跨源回 `403 cross_origin`，`Origin: null` 直接拒），但不校验宿主 cookie —— 宿主自己的 401 只作用在 `/`、`/connect`、`/plugins/*` 上，插件的自定义路由拿不到那个中间件。所以**任何能在本机发请求的进程都能调这些接口**，和 ComfyUI 的 8188 是同一级别。这决定了它只适合绑在 `127.0.0.1`：`webServer` 一旦监听公网地址，这些接口就等于对外开放，包括 `/prompt-board/ref-import`（往 ComfyUI 的 input 目录写图）与 `/prompt-board/run`（提交任务）。**不要把 dsh 的 Web 服务暴露到局域网或公网。**
- **`ref-import` 能把图写进 ComfyUI 的 `input` 目录。** 三个来源：姿势库、对话附件、前端直传的 dataURL。写入前统一按文件头嗅探格式、限 32 MiB、重名加序号、Windows 保留名加前缀。这是设计功能，但意味着调用方能往 ComfyUI 的工作目录落文件 —— 结合上一条，别把服务暴露出去。
- **画布（v0.5.0 起，v0.6.0 完善）的全功能编辑。** 已支持：节点旁路/静音切换（mode 2/4）、撤销/重做、节点改名/改色、**框选/多选与批量拖动/删除**（空白左键拖动拉框选节点，Ctrl/Shift/Cmd+点击增删选中，删除所选/取消选择工具条，Delete/Backspace 批量删除，空格+左键或中键平移）、**子图实例可视化逐层展开**（卡片显示子图名/类型 + 「展开子图」按钮，工具栏「展开全部子图」，展开后节点 id 带 `实例id/` 前缀、保留连线与参数、Ctrl+Z 一步撤销；`definitions` 原样保留，运行/导出 API 仍由 Host `uiToApi` 递归展开）与**视频/音频/3D 输出预览**（队列汇总 `job.media`，出图条与快捷画布⑤用原生 `<video>`/`<audio>` 播放，`.glb` 用手写 GLB+WebGL 预览，其它 3D 扩展名或解析失败降级为下载链接）。当前未支持：节点分组框/Note 便签、节点尺寸调整、在画布上新建/编辑子图定义或把展开合并回 `definitions`、依赖官方前端私有控件的长尾扩展控件；纯 UI 节点（Reroute / Primitive / Note 等）不在画布上单独落节点，转换时按 Host 同口径处理。快捷画布内置模板仍是 4 个家族文生图，但工作流库模式已能跑全部已存 API 工作流（i2i/编辑/局部重绘/放大/姿势/多阶段），不支持在快捷模式里增删节点/改连线/换节点类型/换 LoRA 文件。`LoadImage` 已可上传本地图片（走旧插件 `/prompt-board/ref-import`）。旧画板按钮不进队列。完整边界见 [`docs/CANVAS.md`](docs/CANVAS.md) §2.0、§3.5 与 §10。

---

## 附带的实战经验（skills/）

仓库里另有 `skills/` 目录，放着 6 份出图实战中沉淀的操作手册：ComfyUI 出图全链路、节点接线速查、提示词锻造、成人向构图与镜头语言、SD WebUI 链路、人物素材检索。

**这些手册与随包的工作流、词库一样，仅起借鉴作用。** 它们记录的是特定环境下的实测判据，不是通用配置；删除 `skills/` 不影响插件运行，`package.json` 的 `files` 中也不包含它。可按需单独取用或修改。

- 总索引与占位符对照表：[`skills/README.md`](skills/README.md)
- 每份 skill 一个目录，目录内 `README.md` 说明它解决什么问题、什么时候读、公开化时改了哪些地方
- 部分内容面向成人向图像生成，照原样保留

---

## 开发

**目录结构**

```
dsh-prompt-board/
├─ index.js              Host 侧：注册 /prompt-board/* 路由（旧画板 22 条 + 画布 11 条），代理 ComfyUI，写工作流节点
├─ client.js             Client 侧：旧画板三个入口（标题栏图标按钮 / 新对话胶囊 / shell.overlay 浮层）+ 画布入口（sidebar.panellist 左侧栏行 + main 页面）
├─ cordis.patch.yml      组合包 patch：insert 一行 dsh-prompt-board 条目
├─ package.json          清单：exports / files / dsh.bundle / dsh.client / dsh.engines
├─ icon.svg              插件图标，64×64 viewBox，经 exports["./icon"] 暴露（见下）
├─ LICENSE               MIT
├─ locale/
│  ├─ en.json            Plugin Manager 读的 meta.title / meta.description（英文）
│  └─ zh.json            同上，中文
├─ lib/
│  ├─ refimage.js        参考图/姿势库/附件七条路由 + 文件头嗅探
│  ├─ env-probe.js       启动与开面板时的环境探测（ComfyUI / 安装根 / 工作流 / 模型底座）
│  ├─ progress.js        ComfyUI WebSocket 节点级进度
│  ├─ sync.js            工作流目录监听与索引重建
│  ├─ scan-workflows.js  工作流 JSON 解析：找采样器、正负向键、尺寸节点、graph
│  ├─ neg-wiring.js      负向接线体检
│  ├─ canvas-routes.js   画布 Host 路由（11 条 /prompt-board/canvas/*）与错误码映射
│  ├─ canvas-queue.js    画布共享出图队列（单飞 / agent 优先 / 公平上限 / 持久化对账）
│  ├─ canvas-templates.js 画布 4 个底模家族模板（state → API prompt）
│  ├─ canvas-models.js   画布 catalog + /object_info 缓存与降级
│  └─ canvas-uiapi.js    画布 UI 格式图 → API prompt 转换库（uiToApi）
├─ scripts/
│  ├─ build-library.mjs  build-workflows.mjs  build-poses.mjs  build-workflow-meta.mjs
│  ├─ guard-workflows.mjs   # 工作流防线：模型/LoRA维度/节点/槽位/孤立节点/占位词/恒等遮罩链
│  │                        # 12 项判定，exit 1 = 有真问题。已接进 verify.mjs 与 boot 运行时
│  ├─ ui2api.mjs            # UI 格式转 API 格式：展开子图、还原 widget、丢编辑器节点
│  │                        # --verify 会真的 POST 一次 /prompt 验证后立刻撤单
│  ├─ compat-check.mjs   兼容层 + 语法 + 包元数据 + 物料检查
│  ├─ verify.mjs         一条命令跑完全部检查
│  ├─ check-canvas-core.mjs  check-canvas-subgraph.mjs  check-canvas-features.mjs  画布离线自检
│  ├─ check-canvas-queue.mjs  check-canvas-routes.mjs  check-canvas-quick-wf.mjs  check-canvas-workflows.mjs  队列/路由/工作流自检
│  └─ check-canvas-ui.mjs     真实浏览器两标签 UI e2e（Playwright + Chromium；需运行中的 DSH Web 与会话凭据，缺环境 SKIP）
├─ data/                 数据与示例（见 data/README.md）
├─ skills/               6 份实战手册（不参与打包，见 skills/README.md）
└─ docs/
   ├─ DETAIL.md          功能细节说明
   ├─ UNLOCK.md          解禁机制说明书：三条路线的权重、代价、负向词生效条件
   └─ CANVAS.md          画布（v0.5.0）使用说明：双模式、队列、路由、数据与限制
```

`icon.svg` 是 64×64 `viewBox` 的内联 SVG，带 `xmlns`、`viewBox`、`role="img"` 与 `aria-label`，体积远低于 dsh 的 256 KiB 上限，`exports["./icon"]` 指向它——Plugin Manager 与 Settings 会直接读这个导出，不需要激活插件。

**自检**

```sh
node scripts/verify.mjs        # 全部检查 + 汇总表，任一 FAIL 退出码 1
node scripts/compat-check.mjs  # 只跑兼容层/语法/元数据/物料
node scripts/verify.mjs --no-net   # 无 ComfyUI 的环境（CI）
node scripts/verify.mjs --json     # 机器可读
```

`verify.mjs` 先用 `import { runChecks }` 复用 `compat-check.mjs` 的全部检查（dsh 版本与引擎范围、5 个 slot 席位、主题令牌、`webServer.register` 与 `locale.register/bind`、ComfyUI 在线、`index.js`/`client.js`/`lib/*.js` 的 `node --check`、`package.json` 字段与 `files` 各项存在性、`data/*.json` 可解析、`locale` 双语 `meta`、`icon.svg` 合法性、`*.bak-*` 残留、源码里残留的硬编码盘符），再用 `--help` 验证构建脚本能被解析（不会真生成数据），并**自动跑画布离线自检** `check-canvas-core.mjs`、`check-canvas-subgraph.mjs`、`check-canvas-features.mjs`（预期结果见 [`docs/CANVAS.md`](docs/CANVAS.md) §9）。画布另有 `check-canvas-queue.mjs`、`check-canvas-routes.mjs`、`check-canvas-quick-wf.mjs`、`check-canvas-workflows.mjs`、`check-canvas-e2e.mjs` 等专项脚本。

**画布 UI e2e（可选，不进 `verify.mjs`）**

需要一个正在运行的 DSH Web GUI（页面已加载带「画布」入口的插件）和本机 `playwright-core` + Chromium。凭据只从环境变量读、不落盘；缺凭据 / 缺浏览器 / 页面打不开时 SKIP 并退出 0。

```sh
DSH_SESSION_COOKIE=<本次 DSH Web 会话凭据> node scripts/check-canvas-ui.mjs
DSH_SESSION_COOKIE=<本次 DSH Web 会话凭据> node scripts/check-canvas-ui.mjs --only=tabs
node scripts/check-canvas-ui.mjs --help
```

覆盖同一浏览器上下文两个真实标签页 A/B 的画布隔离、各自刷新后的状态保留、旧全局 key 迁移一次即删、关闭标签后新开标签全功能画布为空，以及「最近提示」跨关标签持久化。三组 `tabs` / `fresh-tab` / `notices` 可用 `--only=` 选择；环境变量（`PROMPT_BOARD_UI_URL`、`PROMPT_BOARD_PLAYWRIGHT_PATH`、`PROMPT_BOARD_CHROMIUM_EXE`、`PROMPT_BOARD_UI_ARTIFACTS`）与失败截图说明见 [`docs/CANVAS.md`](docs/CANVAS.md) §9。

**改代码的边界**

- 改插件行为改这里（L4 源码），不要改 profile 的 `node_modules`。
- 配置走 `cordis.patch.yml` 的 `config`，不要为了改一个路径去改 `index.js` 里的默认值。
- 发布前把 `*.bak-*` 清掉、把 `data/` 下的真实数据换成 `*.example.json`。

---

## 许可

MIT，见 [LICENSE](LICENSE)。Copyright (c) 2026 YG。
