# data/ 说明

这个目录放提示词画板的全部**数据**：词库、工作流索引、姿势库索引、工作流体检结果。它们都不属于代码，由脚本从本机素材生成，或者由面板自己写入。

## 文件清单

| 文件 | 来源 | 该不该提交 | 作用 |
|---|---|---|---|
| `library.json` | **随插件发布的默认词库**（当前 69 组 / 1440 条）；`node scripts/build-library.mjs` 可覆盖重生成 | **提交** | 词库本体：`groups` 定义分组（顺序、是否单选、正负向），`terms` 是词条（`en` / `zh` / `sensitive` / `source`）。画板「词库」分页读它 |
| `workflows.json` | `node scripts/build-workflows.mjs` 生成 | **不提交** | 工作流索引：每个工作流在磁盘上的绝对路径、格式（api / ui）、正向与负向提示词写到哪个节点的哪个键、种子/步数/CFG/尺寸/LoRA 的节点映射、默认参数，以及画缩略图用的 `graph.nodes` / `graph.edges`。「工作流」分页读它 |
| `poses.json` | `node scripts/build-poses.mjs` 生成 | **不提交** | 姿势库索引：分类骨架 + 每条图的缩略图与原图文件名。「姿势」相关接口（`/prompt-board/poses`、`/prompt-board/pose-img`）读它 |
| `workflow-meta.json` | `node scripts/build-workflow-meta.mjs` 生成 | **不提交** | 工作流体检 + 中文功能标注：`runnable` / `fixable` / `broken` 三档、缺哪个模型、负向槽是否接错。画板用它决定「这个工作流现在能不能跑」 |
| `zh-map.json` | 人工维护（也可被 build 脚本读取） | **提交** | 英文词条的官方中文对照。只收人工确认过的译法，未收录的条目在词条上标 `zh_missing: true`，不机翻 |
| `zh-map-extra.json` | 人工维护 | **提交** | `zh-map.json` 的补充表（398 条专名，国籍/族裔为主），按同样的键值结构追加 |
| `nsfw-map.json` | 人工整理 | **提交** | 词库构建器的输入之一：成人向补充组（私处 / 乳首 / 阴毛，39 条）与胸型对照。随包发布是为了让「这些词从哪来」可查；没有它时 `build-library.mjs` 正常跳过，只缺那一部分分组 |
| `vocab-local.json` | 人工整理（已脱敏） | **提交** | 另一个输入：本地素材库提取的词表（9 组 / 838 条），每条 `src` 只保留「分组#编号」不含素材文件名 |
| `library.example.json` | 手写示例 | **提交** | 小规模示例词库（14 组 / 74 条普通肖像与摄影词）。想从空白起盘、或只想验证界面时用它替换 `library.json` |
| `workflows.example.json` | 手写示例 | **提交** | 两条结构完整的工作流索引示例，`path` 是相对占位路径、`exists: false` |
| `README.md` | 本文件 | **提交** | 这张表 |

`*.bak-*`（面板保存词库前的自动备份、以及手工留的回滚点）一律不提交。

## library.json 是默认词库

`data/library.json` **跟着插件一起发布**，装好就能用，不需要先跑任何构建脚本：画板打开即有词条，`data/` 里也不必再复制示例。它当前是 69 个分组、1440 条词条，其中 755 条 `sensitive: true`（成人向解剖、体位、接触点、体液与本地负向词），默认不在画板上列出。

注意：

- **`build-library.mjs` 会覆盖它。** 脚本输出名就是 `data/library.json`，跑一次就把默认词库换成按你本机素材生成的那一份。覆盖前先自己留一份：
  ```
  cp data/library.json data/library.local-bak.json
  ```
  （`data/*.bak-*` 与 `data/library.local-bak.json` 都不进仓库，属于本地备份。）
- 面板里的 `POST /prompt-board/library` 也会写这个文件，写前自动留 `library.bak-<时间戳>.json`。
- 想恢复出厂默认词库：从仓库重新取一份 `data/library.json` 即可（`git checkout data/library.json`）。

## 示例文件与真实文件的关系

`*.example.json` 是「出厂示例」，`library.json` 是「出厂默认」：

- `library.json` 随包发布、装完即可用，画板打开就有词条——不需要复制任何示例。
- 画板只读 `library.json` / `workflows.json` / `poses.json` / `workflow-meta.json`，**不会**自动去读 `.example.json`。
- 只有 `workflows.json` 必须自己生成（它含本机绝对路径，没法随包发布）。生成前工作流分页是空的，点「运行工作流」会拿到 `409 no_workflows`——那是「还没扫描过」，不是装坏了。
- 想用最小示例替换默认词库（例如只想验证界面、或要把敏感词全部换掉）：
  ```
  cp data/library.example.json data/library.json
  cp data/workflows.example.json data/workflows.json
  ```
  示例工作流那两条 `path` 是占位路径，提交会得到 `workflow_file_missing`，只能用来验证界面。
- 之后跑真实构建脚本会覆盖同名文件，示例文件本身不会被改动。

## 从零生成

前置：Node ≥ 18；ComfyUI 在本机跑着（默认 `http://127.0.0.1:8188`）。各脚本的源目录与探测根都在 `scripts/*.mjs` 顶部用常量或环境变量给出，路径不同时改脚本或设环境变量，不要改 `index.js`。

```
node scripts/build-library.mjs          # 词库：读本机人物词库与姿势库分类 → data/library.json
node scripts/build-workflows.mjs        # 工作流索引：扫描 ComfyUI 目录 → data/workflows.json
node scripts/build-poses.mjs            # 姿势库索引 → data/poses.json（没有姿势库时可不跑）
node scripts/build-workflow-meta.mjs    # 工作流体检 → data/workflow-meta.json（需要 ComfyUI 在线）
```

四个脚本都是「纯读源目录 + 覆盖写自己的输出」，不会改动任何既有词库或工作流文件。跑完想确认没问题：

```
node scripts/verify.mjs
```

它会依次跑兼容层检查、语法检查、包元数据与物料检查，并只用 `--help` 验证四个构建脚本能被解析（不会真的生成数据）。

## 手改注意事项

- 四个 JSON 都必须能被 `JSON.parse` 解析。暂停写盘时画板会退回空骨架并显示「数据文件解析失败」，看着像插件没装好。
- `library.json` 的 `groups[].id` 与 `terms[].group` 必须闭合：词条指向不存在的分组，筛选时整组会消失。`POST /prompt-board/library` 在写盘前就会挡住这种数据和缺 `en` 的词条。
- `workflows.json` 的条目以 `name` 为唯一键（`id` 在真实数据里存在重名），`path` 必须是绝对路径。
- 面板通过文件的 mtime 判断数据是否变化，手工替换文件也会触发刷新，不用重启。
