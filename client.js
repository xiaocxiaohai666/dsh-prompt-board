/**
 * dsh-prompt-board —— 提示词画板（Client 侧）
 *
 * 界面入口：
 *   - conversation.session.header.utilities → 会话标题栏右上角、… 菜单左边的图标按钮
 *   - conversation.hero.frame（hero=true）→ 新对话空态页右下角的画板入口（无会话/空白草稿会话）
 *   - shell.overlay → 点击后展开的画板浮层（帧级，不新开窗口、不新开网址）
 *
 * 数据与动作全部经 Host 的 /prompt-board/* 路由，前端不直连 ComfyUI。
 *
 * 面板能力：左边界拖动改宽、透明度可调、设置记在 localStorage；
 * 运行中按 /prompt-board/state 拉节点级进度，在工作流缩略图上流光。
 */
window.__ModuleLoader__.load({
  id: "dsh-prompt-board",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const NS = "prompt-board";
    let t = (key) => key;

    /**
     * 后端错误码 → 中英双语文案。
     *
     * 为什么不直接显示后端的 error 串：那是给日志看的，常常是
     * 「ComfyUI 未就绪：fetch failed」这种半截话，用户读完不知道下一步做什么。
     * 也不能拿中文 error 文本做匹配——后端改一个字前端就失配（踩过）。
     * 所以只认 code，且**只在 code 命中时接管文案**：没命中（老后端 / 新加的码）
     * 仍然退回 data.error，最后才退 `HTTP <status>`，三种后端形态都能显示。
     *
     * 这张表同时是 i18n 的唯一源：下面的循环把它灌进 ZH / EN 的
     * board.errcode.<code>，两处不会漂移。
     * 文案里的 {url} {path} {name} 由 errTextOf() 从响应体补齐。
     */
    const ERR_TEXT = {
      comfy_offline: [
        "连不上 ComfyUI（{url}），确认它已经启动、端口没被别的进程占着",
        "Cannot reach ComfyUI ({url}) — make sure it is running and the port is free",
      ],
      comfy_unreachable: [
        "连不上 ComfyUI（{url}），检查它是否还在跑、防火墙有没有拦本地端口",
        "Cannot reach ComfyUI ({url}) — check that it is running and the local port is not blocked",
      ],
      comfy_timeout: [
        "ComfyUI 响应超时（{url}），它可能正卡在某个节点上；去 ComfyUI 界面看队列",
        "ComfyUI timed out ({url}) — it may be stuck on a node; check its queue view",
      ],
      comfy_rejected: [
        "ComfyUI 拒绝了这次提交，通常是模型或 LoRA 文件缺失、节点类型没装；看工作流页的「不可用原因」",
        "ComfyUI rejected this submission — usually a missing model/LoRA file or node type; see the workflow tab's reason line",
      ],
      comfy_no_prompt_id: [
        "ComfyUI 收下了请求却没返回 prompt_id，这次任务跟不了进度；去 ComfyUI 界面确认它有没有真的在跑",
        "ComfyUI accepted the request but returned no prompt_id, so progress cannot be tracked; check its queue view",
      ],
      workflow_not_found: [
        "找不到工作流：{name}。它可能刚被删或改了名，刷新工作流列表后重选",
        "Workflow not found: {name}. It may have been deleted or renamed — reload the list and pick again",
      ],
      workflow_disabled: [
        "工作流已标注失效：{name}。换一个能跑的，或修好后在 workflows.json 里去掉 disabled",
        "Workflow marked unusable: {name}. Pick another, or fix it and drop disabled from workflows.json",
      ],
      workflow_ui_format: [
        "这是 UI 格式的工作流，只能进 ComfyUI 界面打开，面板提交不了",
        "This is a UI-format workflow — it only opens inside ComfyUI and cannot be submitted from the panel",
      ],
      workflow_file_missing: [
        "工作流文件不在了：{path}。跑 node scripts/build-workflows.mjs 重建索引",
        "Workflow file is gone: {path}. Run node scripts/build-workflows.mjs to rebuild the index",
      ],
      workflow_no_path: [
        "工作流条目没有 path 字段：{name}。索引坏了，重跑 node scripts/build-workflows.mjs",
        "Workflow entry has no path field: {name}. The index is broken — rerun node scripts/build-workflows.mjs",
      ],
      no_workflows: [
        "工作流索引是空的。先跑 node scripts/build-workflows.mjs",
        "The workflow index is empty. Run node scripts/build-workflows.mjs first",
      ],
      missing_workflow: [
        "这次提交没带 workflowId，先在工作流页选一个再运行",
        "This submission carried no workflowId — pick a workflow on the workflow tab first",
      ],
      body_too_large: [
        "请求体太大被宿主拒收。参考图请走「对话里的图」导入，别把 base64 直接塞进请求",
        "Request body too large — import reference images from chat instead of inlining base64",
      ],
      bad_json: [
        "请求体不是合法 JSON，检查引号与逗号（手改过 data 目录里的文件？）",
        "Request body is not valid JSON — check quotes and commas (did you hand-edit a file under data/?)",
      ],
      missing_id: [
        "请求缺 id，刷新面板再试",
        "The request is missing an id — reload the panel and retry",
      ],
      bad_id: [
        "id 里有非法字符，只允许字母、数字、下划线与连字符",
        "The id contains illegal characters — only letters, digits, underscore and hyphen are allowed",
      ],
      missing_prompt_id: [
        "请求缺 promptId。先点运行，等任务真的提交上去再点停止",
        "The request is missing promptId — run first, wait until the job is really submitted, then stop",
      ],
      cancel_failed: [
        "取消没成功：任务可能已经跑完，或 ComfyUI 没响应。去 ComfyUI 队列确认它还在不在",
        "Cancel did not take effect — the job may have finished, or ComfyUI is unresponsive; check its queue",
      ],
      image_gone: [
        "这张图已不在 ComfyUI 输出目录（被清盘或换过目录），换一张或重新出图",
        "This image is gone from ComfyUI's output directory (cleared or moved) — pick another or generate again",
      ],
      /* ── 参考图路由：lib/refimage.js 的 7 条主交互面返回的码 ── */

      dir_unset: [
        "相关目录还没配置（插件设置里是空值）。去插件设置里把参考图 / 姿势库 / 附件目录填上再试",
        "The directory is not configured (empty in settings) — set the reference / pose / attachment directory in the plugin settings, then retry",
      ],
      dir_not_dir: [
        "配置的路径不是目录（可能指到了文件，或路径中间某一层被改名了）。改成真实存在的文件夹",
        "The configured path is not a directory (it may point at a file, or a parent folder was renamed) — point it at a real folder",
      ],
      dir_forbidden: [
        "这个目录没有访问权限。用能读它的身份跑 dsh，或换一个当前用户有权限的目录",
        "No permission to access this directory — run dsh as a user that can read it, or pick a directory you do have access to",
      ],
      dir_missing: [
        "目标目录不存在。先在设置里确认路径，目录建好再导入",
        "Target directory does not exist — fix the configured path, then import again",
      ],
      dir_unreadable: [
        "目录读取失败（I/O 错误或权限）。确认目录还在、盘没掉线，再重试",
        "Reading this directory failed (I/O error or permissions) — make sure the directory still exists and the drive is online, then retry",
      ],
      file_missing: [
        "文件不在了（被移走或删掉）。刷新列表重选，或重新导入一张",
        "The file is gone (moved or deleted) — reload the list and pick another, or import it again",
      ],
      file_not_image: [
        "这个文件不是 png/jpg/webp 图片（按文件头判断，不看扩展名），也可能不是普通文件。换一张真图片",
        "This file is not a PNG/JPEG/WebP image (checked by header, not extension), or is not a regular file — pick a real image",
      ],
      file_empty: [
        "这个文件是空的（0 字节），换一张图",
        "This file is empty (0 bytes) — pick another image",
      ],
      file_too_large: [
        "文件超过参考图 32 MB 上限。压小或裁小之后再导入",
        "The file exceeds the 32 MB reference-image limit — shrink or crop it, then import again",
      ],
      file_forbidden: [
        "这个文件没有访问权限。换一个当前用户能读的文件，或修一下它的 ACL",
        "No permission to read this file — pick one the current user can read, or fix its ACL",
      ],
      file_unreadable: [
        "文件读取失败（I/O 错误或权限）。确认文件还在、没被别的程序独占",
        "Reading this file failed (I/O error or permissions) — make sure it still exists and is not locked by another program",
      ],
      path_escape: [
        "文件名指向了允许目录之外，被拦下了。只传不带路径的文件名，别带 .. 或盘符",
        "The filename resolves outside the allowed directory and was blocked — pass a bare filename with no .. or drive letter",
      ],
      poses_missing: [
        "姿势库索引还没生成（poses.json）。跑一次 node scripts/build-poses.mjs",
        "The pose index (poses.json) has not been generated yet — run node scripts/build-poses.mjs once",
      ],
      poses_unreadable: [
        "poses.json 读不了（权限或文件被占用）。确认 data/poses.json 存在且可读，必要时重跑 build-poses.mjs",
        "poses.json cannot be read (permissions or a lock) — make sure data/poses.json exists and is readable; rerun build-poses.mjs if unsure",
      ],
      poses_bad_json: [
        "poses.json 不是合法 JSON（手改坏了？）。重跑 node scripts/build-poses.mjs 覆盖它",
        "poses.json is not valid JSON (hand-edited?) — rerun node scripts/build-poses.mjs to regenerate it",
      ],
      poses_bad_shape: [
        "poses.json 结构不对：顶层应为数组或 { items: [...] }。重跑 build-poses.mjs 生成正确结构",
        "poses.json has the wrong shape — the top level must be an array or { items: [...] }; rerun build-poses.mjs",
      ],
      sha_ambiguous: [
        "这个 sha 前缀对应多个附件，判断不出是哪一个。多输几位十六进制再查",
        "That sha prefix matches several attachments — type more hex characters to narrow it down",
      ],
      bad_param: [
        "请求参数不对（缺参数或格式不合法）。刷新面板重试；仍然报错说明调用方传错了参数",
        "Bad request parameters (missing or malformed) — reload the panel and retry; if it persists the caller is sending the wrong shape",
      ],
      body_not_json: [
        "请求体不是合法 JSON 对象，这次没生效。刷新面板重试（手改过 data 里的文件？）",
        "The request body is not a valid JSON object, so nothing was applied — reload the panel and retry (did you hand-edit a file under data/?)",
      ],
      import_name_exhausted: [
        "同名文件在导入目录里的 100 个序号名全被占用了，写不进去。清掉 ComfyUI input 目录里的旧图再导入",
        "All 100 numbered variants of that filename already exist in the import directory — clear some old images from ComfyUI's input dir and import again",
      ],
      origin_null: [
        "请求没带来源（Origin: null），被当跨源拦下了。从 DSH 页面里打开画板，别用本地文件或沙箱页直接请求",
        "The request carried no origin (Origin: null) and was blocked — open the board from the DSH page, not from a local file or a sandboxed page",
      ],
      origin_blocked: [
        "来源与 Host 不一致，跨源请求被拒。从 DSH 页面本身打开画板，别用别的域名或端口访问",
        "Origin does not match Host, so the cross-origin request was rejected — open the board from the DSH page itself, not another host or port",
      ],
      origin_bad: [
        "Origin 头不是合法 URL，请求被拒。检查是不是有代理或脚本改写了请求头",
        "The Origin header is not a valid URL, so the request was rejected — check whether a proxy or script is rewriting request headers",
      ],
      method_not_allowed: [
        "这个接口只接受 GET 或 POST 里的一种，收到的是别的方法。刷新面板重试",
        "This endpoint accepts only GET or POST and received something else — reload the panel and retry",
      ],

      /* ── 宿主路由：index.js 返回的码 ── */

      bad_body: [
        "请求体不合法（不是 JSON 对象，或读取时连接断了）。刷新面板重试一次",
        "The request body is invalid (not a JSON object, or the read was cut off) — reload the panel and retry",
      ],
      body_aborted: [
        "请求体读到一半连接断了，这次保存没生效。重试一次",
        "The connection dropped while reading the request body, so nothing was saved — retry",
      ],
      bad_request: [
        "请求体必须是一个 JSON 对象。刷新面板重试",
        "The request body must be a JSON object — reload the panel and retry",
      ],
      bad_draft: [
        "草稿必须是 JSON 对象，收到的不是。刷新面板重试",
        "The draft must be a JSON object and was not — reload the panel and retry",
      ],
      bad_terms: [
        "terms 必须是数组。词库文件结构坏了，跑 node scripts/build-library.mjs 重建",
        "terms must be an array — the library file is malformed; run node scripts/build-library.mjs to rebuild",
      ],
      bad_term_item: [
        "词库里有一条缺 en 字段或不是对象（terms[N]）。跑 node scripts/build-library.mjs 重建索引",
        "One library entry is missing its en field or is not an object (terms[N]) — run node scripts/build-library.mjs to rebuild",
      ],
      bad_groups: [
        "groups 必须是数组。词库文件被手改坏了？跑 node scripts/build-library.mjs 重建",
        "groups must be an array — the library file may be hand-edited; run node scripts/build-library.mjs to rebuild",
      ],
      orphan_group: [
        "词库里有一条指向了不存在的分组（terms[N]）。跑 node scripts/build-library.mjs 重建索引",
        "A library entry points at a group that does not exist (terms[N]) — run node scripts/build-library.mjs to rebuild",
      ],
      bad_origin: [
        "来源头不合法，请求被拒。从 DSH 页面里打开画板，别用别的标签页或脚本直接请求",
        "The origin header is invalid and the request was rejected — open the board from the DSH page, not another tab or a script",
      ],
      bad_prompt_id: [
        "promptId 里有非法字符，只允许字母、数字、下划线与连字符",
        "promptId contains illegal characters — only letters, digits, underscore and hyphen are allowed",
      ],
      bad_type: [
        "type 只能是 output 或 temp，收到的是别的值。刷新出图页重试",
        "type must be output or temp and was something else — reload the result tab and retry",
      ],
      bad_filename: [
        "文件名不合法（不允许 .. 或绝对路径）。只传图片自己的文件名",
        "Illegal filename (no .. and no absolute paths) — pass just the image's own filename",
      ],
      missing_filename: [
        "请求缺 filename，这张图取不到。刷新出图页再试一次",
        "The request is missing filename, so this image cannot be fetched — reload the result tab and retry",
      ],
      comfy_history_http: [
        "查任务状态时 ComfyUI 返回了错误状态码。去 ComfyUI 界面看队列是否正常、它是否还在跑",
        "ComfyUI returned an error status when queried for job state — check its queue view and whether it is still running",
      ],
      probe_failed: [
        "环境探测失败（读 ComfyUI 目录时出错）。确认 ComfyUI 根路径可读，再点「重新探测」",
        "Environment probe failed while reading ComfyUI directories — make sure the ComfyUI root is readable, then probe again",
      ],
      workflow_empty: [
        "工作流里没有任何节点：{path}。这个 JSON 是空壳，换一个工作流或把它修好",
        "The workflow has no nodes at all: {path} — it is an empty shell; pick another workflow or fix it",
      ],
      workflow_invalid_shape: [
        "工作流 JSON 的顶层必须是对象：{path}，现在是数组或标量，提交不了",
        "The workflow JSON must have an object at the top level: {path} — it is an array or scalar and cannot be submitted",
      ],
      workflow_parse_failed: [
        "工作流文件读不出来或不是合法 JSON：{path}。修好 JSON 或换一个工作流",
        "The workflow file could not be read as valid JSON: {path} — fix the JSON or pick another workflow",
      ],
      write_failed: [
        "词库写入失败（磁盘满、目录只读或文件被占用）。看 dsh 日志里的具体原因，处理后再重试",
        "Writing the library failed (disk full, read-only directory, or a lock) — check the dsh log for the exact cause, then retry",
      ],
      image_fetch_failed: [
        "从 ComfyUI 取图失败（不是 404，图可能还在）。去 ComfyUI 的输出目录直接看一眼，或重新出图",
        "Fetching the image from ComfyUI failed (not a 404, so it may still exist) — check ComfyUI's output directory directly, or generate again",
      ],
      client_aborted: [
        "连接在响应写完之前就断了（页面被关或跳走了）。重新打开画板再看结果",
        "The connection dropped before the response finished (page closed or navigated away) — reopen the board and check the result",
      ],
      internal: [
        "宿主内部出错，且这次没给出具体错误码。看 dsh 日志里 prompt-board 那几行，通常能直接看到原因",
        "The host hit an internal error without a specific code — the prompt-board lines in the dsh log usually name the cause",
      ],
      cross_origin: [
        "跨站请求被拦下了：从 DSH 页面里打开画板，别从别的标签页或本地文件直接请求",
        "Cross-origin request blocked — open the board from the DSH page, not from another tab or a local file",
      ],
      internal_error: [
        "宿主内部出错。看 dsh 日志里 prompt-board 那几行，通常能直接看到原因",
        "The host hit an internal error — the prompt-board lines in the dsh log usually name the cause",
      ],
      client_timeout: [
        "请求 15 秒没有回应，宿主可能正忙或 ComfyUI 卡住了；稍等再试一次",
        "No response within 15s — the host may be busy or ComfyUI stuck; wait and retry",
      ],
    };

    const ZH = {
      "meta.title": "提示词画板",
      "board.title": "提示词画板",
      "board.open": "打开提示词画板",
      "board.close": "关闭",
      "board.tab.library": "词库",
      "board.tab.workflow": "工作流",
      "board.tab.result": "出图",
      "board.tab.live": "实时",
      "board.live.loading": "读取 ComfyUI 状态…",
      "board.live.idle": "ComfyUI 空闲，没有在跑的任务",
      "board.live.offline": "连不上 ComfyUI",
      "board.live.unknown": "未知工作流",
      "board.live.unknown.external": "未知工作流（外部提交）",
      "board.live.paramschanged": "参数已改",
      "board.live.external": "外部",
      "board.live.nodes": "节点",
      "board.live.panel": "面板提交",
      "board.live.agent": "对话提交",
      "board.live.queue": "队列",
      "board.live.positive": "正向",
      "board.live.negative": "负向",
      "board.live.params": "参数",
      "board.live.refs": "参考图",
      "board.live.waiting": "排队中",
      "board.live.recent": "最近完成",
      "board.positive": "正向提示词",
      "board.negative": "负向提示词",
      "board.clear": "清空",
      "board.run": "运行工作流",
      "board.err.nowf": "没有选中工作流",
      "board.err.refmissing": "还有图位没选：",
      "board.err.noprompt": "正向提示词是空的，填了再跑",
      "board.stop": "停止",
      "board.err.stopped": "已停止",
      "board.err.emptynum": "这些数字项是空的，填了再跑：",
      "board.err.stopmiss": "没停成：任务可能已经跑完，或 ComfyUI 没响应",
      "board.err.timeoutstuck": "超时，且取消失败——任务可能还在跑，去 ComfyUI 看一眼",
      "board.err.noid": "任务还没提交完，等一下再停",
      "board.escHint": "按 Esc 关闭",
      "board.width": "宽",
      "board.height": "高",
      "board.lora": "LoRA 强度",
      "board.running": "运行中",
      "board.idle": "空闲",
      "board.comfy.offline": "127.0.0.1:8188 连不上 ComfyUI",
      "board.comfy.online": "ComfyUI 已就绪",
      "board.search": "筛选提示词",
      "board.sensitive": "敏感",
      "board.neutral": "常规",
      "board.empty.library": "还没有词条。把 library.json 放进插件的 data 目录。",
      "board.empty.workflow": "还没有工作流。把工作流 JSON 放进 WF_DIRS 指向的目录。",
      "board.empty.result": "还没有出图。",
      "board.result.recent": "本次没有从画板出图，下面是 ComfyUI 最近完成的",
      "board.result.recentfail": "最近完成的图取不到",
      "board.result.imgfail": "这张图已不在 ComfyUI 输出目录",
      "board.params": "参数",
      "board.seed": "种子",
      "board.steps": "步数",
      "board.cfg": "CFG",
      "board.size": "尺寸",
      "board.nodes": "节点",
      "board.legend.model": "模型加载",
      "board.legend.text": "文本编码",
      "board.legend.sample": "采样器",
      "board.legend.out": "输出保存",
      "board.legend.other": "其他处理",
      "board.error": "失败",
      "board.all": "全部",
      "board.target.positive": "点词进正向",
      "board.target.negative": "点词进负向",
      "board.workflow.pick": "选择工作流",
      "board.workflow.invalid": "该工作流是 UI 格式，只能进 ComfyUI 界面",
      "board.workflow.missing": "文件已不在磁盘上",
      "board.run.failed": "提交失败",
      "board.alpha": "透明度",
      "board.resize": "拖动改宽度",
      "board.draft": "已接收草稿",
      "board.synced": "工作流列表已同步",
      "board.librarySynced": "词库已更新",
      "board.neg.disabled": "该工作流没有负向输入键",
      "board.step": "步",
      "board.pose.all": "全部姿势",
      "board.loading": "加载中…",
      "board.prev": "上一页",
      "board.next": "下一页",
      "board.ref": "参考图",
      "board.ref.needed": "该工作流需要参考图",
      "board.ref.notneeded": "该工作流不需要参考图",
      "board.ref.pose": "姿势库",
      "board.ref.attach": "对话里的图",
      "board.ref.comfy": "ComfyUI 已有",
      "board.ref.none": "这里还没有图",
      "board.ref.importing": "正在导入…",
      "board.ref.set": "参考图已设",
      "board.ref.slots": "个图位",
      "board.ref.ready": "都选好了",
      "board.ref.pending": "还缺图",
      "board.ref.empty": "未选",
      "board.ref.editing": "正在给「",
      "board.ref.slot": "参考图",
      "board.ref.missing": "工作流默认图不在 input 目录，请重新选",
      "board.hidden": "已隐藏不可用工作流",
      "board.wf.label": "功能：",
      "board.wf.reason": "不可用原因：",
      "board.wf.fix": "可修：",
      "board.wf.refok": "参考图已就位，可以运行",
      "board.sens": "敏感适用",
      "board.sens.high": "高",
      "board.sens.mid": "中",
      "board.sens.low": "低",
      "board.sens.blocked": "不适用",
      "board.sens.caveat": "前提：",
      "board.sens.nsfwhint": "敏感词要配 NSFW 底座才能出正常结果：本机走 Qwen-Image-2.1 越狱版或 MOSS 系列工作流；换成普通安全底座会被过滤，或者直接出废图。",
      "board.sens.unlock": "解禁手段：",
      "board.sens.style": "风格 LoRA：",
      "board.sens.weight": "权重",
      "board.sens.unlockhint": "这条链靠 {name} 解禁。权重越高越糊——0.6 是画质与解禁的平衡点，1.0 以上细节明显下降。详见 docs/UNLOCK.md。",
      "board.env.failed": "环境探测失败：",
      "board.env.retry": "重试",
      "board.env.refresh": "重新探测",
      "board.env.expand": "展开全部探测结果",
      "board.env.collapse": "收起",
      "board.env.root": "ComfyUI 根",
      "board.env.models": "模型文件",
      "board.env.workflows": "工作流（总数 / 可跑）",
      "board.err.timeout": "超时：ComfyUI 超过 20 分钟没有返回",
      "board.err.exec": "执行失败",
      "board.err.lost": "任务已丢失（ComfyUI 可能重启过）",

      // —— 边界守卫与空态（这一批是新加的，上面的 key 值不动）——
      "board.guard.comfy": "ComfyUI 没在跑，先启动它再运行（提示词和工作流照样能改）",
      "board.guard.comfyurl": "地址",
      "board.empty.libfilter": "当前筛选没有命中任何词条。",
      "board.empty.libpolarity": "这个方向还没有词条：词库里的词全在另一侧（正向/负向）。",
      "board.empty.clearfilter": "清除筛选",
      "board.empty.wfbuild": "先跑一次构建脚本生成索引（放 JSON 进 WF_DIRS 不会自动进索引）：",
      "board.empty.result.never": "这个面板还没跑过任何任务。填好提示词点「运行工作流」，或者去实时页看 ComfyUI 在忙什么。",
      "board.empty.result.gone": "上次出的图已经不在 ComfyUI 输出目录了（被清盘或换过目录），重新跑一次。",
      "board.img.retry": "重试",
      "board.img.broken": "图加载失败",
      "board.pref.unavailable": "浏览器存储不可用，面板宽度与透明度这次不会记住",
      "board.draft.wfmissing": "草稿指定的工作流不存在：{name}，已保留当前工作流",
      "board.update.available": "有新版本 {version} · 去插件管理器更新",
      "board.update.hint": "打开 DSH 插件管理器（Plugins）→ 找到提示词画板 → 更新到 {version}",
      "board.update.copied": "已复制更新提示：更新到 {version}",
    };
    const EN = {
      "meta.title": "Prompt board",
      "board.title": "Prompt board",
      "board.open": "Open prompt board",
      "board.close": "Close",
      "board.tab.library": "Terms",
      "board.tab.workflow": "Workflow",
      "board.tab.result": "Result",
      "board.tab.live": "Live",
      "board.live.loading": "Reading ComfyUI state…",
      "board.live.idle": "ComfyUI idle — nothing running",
      "board.live.offline": "Cannot reach ComfyUI",
      "board.live.unknown": "Unknown workflow",
      "board.live.unknown.external": "Unknown workflow (external)",
      "board.live.paramschanged": "params changed",
      "board.live.external": "external",
      "board.live.nodes": "nodes",
      "board.live.panel": "from panel",
      "board.live.agent": "from chat",
      "board.live.queue": "Queue",
      "board.live.positive": "Positive",
      "board.live.negative": "Negative",
      "board.live.params": "Params",
      "board.live.refs": "Refs",
      "board.live.waiting": "Waiting",
      "board.live.recent": "Recent",
      "board.positive": "Positive prompt",
      "board.negative": "Negative prompt",
      "board.clear": "Clear",
      "board.run": "Run workflow",
      "board.err.nowf": "No workflow selected",
      "board.err.refmissing": "Slots still empty:",
      "board.err.noprompt": "Positive prompt is empty — write one before running",
      "board.stop": "Stop",
      "board.err.stopped": "Stopped",
      "board.err.emptynum": "These numeric fields are empty — fill them before running:",
      "board.err.stopmiss": "Cancel did not take effect — the job may have already finished, or ComfyUI is unresponsive",
      "board.err.timeoutstuck": "Timed out and the cancel failed — the job may still be running; check ComfyUI",
      "board.err.noid": "The job is still being submitted — wait a moment before stopping",
      "board.escHint": "Press Esc to close",
      "board.width": "Width",
      "board.height": "Height",
      "board.lora": "LoRA strength",
      "board.running": "Running",
      "board.idle": "Idle",
      "board.comfy.offline": "ComfyUI is not reachable on 127.0.0.1:8188",
      "board.comfy.online": "ComfyUI ready",
      "board.search": "Filter terms",
      "board.sensitive": "Sensitive",
      "board.neutral": "Neutral",
      "board.empty.library": "No terms yet. Put a library.json under the plugin's data directory.",
      "board.empty.workflow": "No workflows yet. Drop workflow JSON into the directories listed in WF_DIRS.",
      "board.empty.result": "No image yet.",
      "board.result.recent": "Nothing from this panel yet — showing what ComfyUI finished recently",
      "board.result.recentfail": "Could not load recent images",
      "board.result.imgfail": "This image is gone from ComfyUI's output dir",
      "board.params": "Parameters",
      "board.seed": "Seed",
      "board.steps": "Steps",
      "board.cfg": "CFG",
      "board.size": "Size",
      "board.nodes": "Nodes",
      "board.legend.model": "model load",
      "board.legend.text": "text encode",
      "board.legend.sample": "sampler",
      "board.legend.out": "output",
      "board.legend.other": "other",
      "board.error": "Failed",
      "board.all": "All",
      "board.target.positive": "Terms go to positive",
      "board.target.negative": "Terms go to negative",
      "board.workflow.pick": "Choose workflow",
      "board.workflow.invalid": "UI-format workflow — open it inside ComfyUI",
      "board.workflow.missing": "File no longer on disk",
      "board.run.failed": "Submission failed",
      "board.alpha": "Opacity",
      "board.resize": "Drag to resize",
      "board.draft": "Draft received",
      "board.synced": "Workflow list synced",
      "board.librarySynced": "Term library updated",
      "board.neg.disabled": "This workflow has no negative input key",
      "board.step": "step",
      "board.pose.all": "All poses",
      "board.loading": "Loading…",
      "board.prev": "Prev",
      "board.next": "Next",
      "board.ref": "Reference image",
      "board.ref.needed": "This workflow needs a reference image",
      "board.ref.notneeded": "No reference image needed",
      "board.ref.pose": "Pose library",
      "board.ref.attach": "From chat",
      "board.ref.comfy": "In ComfyUI",
      "board.ref.none": "Nothing here yet",
      "board.ref.importing": "Importing…",
      "board.ref.set": "Reference set",
      "board.ref.slots": "slot(s)",
      "board.ref.ready": "all set",
      "board.ref.pending": "missing",
      "board.ref.empty": "empty",
      "board.ref.editing": "Choosing for",
      "board.ref.slot": "Slot",
      "board.ref.missing": "The workflow default image is missing from input/, pick one again",
      "board.hidden": "Unusable workflows hidden",
      "board.wf.label": "Function: ",
      "board.wf.reason": "Unavailable: ",
      "board.wf.fix": "Fix: ",
      "board.wf.refok": "Reference image ready — you can run it",
      "board.sens": "NSFW fit",
      "board.sens.high": "high",
      "board.sens.mid": "mid",
      "board.sens.low": "low",
      "board.sens.blocked": "N/A",
      "board.sens.caveat": "Caveat: ",
      "board.sens.nsfwhint": "Sensitive terms need an NSFW base model to work: use the Qwen-Image-2.1 uncensored build or a MOSS-family workflow on this machine. A standard safety-tuned checkpoint will filter them or produce unusable images.",
      "board.sens.unlock": "Unlocked by: ",
      "board.sens.style": "Style LoRA: ",
      "board.sens.weight": "weight",
      "board.sens.unlockhint": "This chain is unlocked by {name}. Higher weight means a blurrier image — 0.6 is the sweet spot between quality and unlock strength, and detail drops noticeably above 1.0. See docs/UNLOCK.md.",
      "board.env.failed": "Environment probe failed: ",
      "board.env.retry": "Retry",
      "board.env.refresh": "Probe again",
      "board.env.expand": "Show the full probe result",
      "board.env.collapse": "Collapse",
      "board.env.root": "ComfyUI root",
      "board.env.models": "Model files",
      "board.env.workflows": "Workflows (total / runnable)",
      "board.err.timeout": "Timed out: ComfyUI did not return within 20 minutes",
      "board.err.exec": "Execution failed",
      "board.err.lost": "Job lost (ComfyUI may have restarted)",

      "board.guard.comfy": "ComfyUI is not running — start it before running (you can still edit prompts and switch workflows)",
      "board.guard.comfyurl": "at",
      "board.empty.libfilter": "No term matches the current filters.",
      "board.empty.libpolarity": "Nothing on this side yet — every term in the library sits on the other side (positive/negative).",
      "board.empty.clearfilter": "Clear filters",
      "board.empty.wfbuild": "Run the build script once to generate the index (dropping JSON into WF_DIRS alone does not index it):",
      "board.empty.result.never": "Nothing has run from this panel yet. Write a prompt and hit Run, or check the Live tab to see what ComfyUI is doing.",
      "board.empty.result.gone": "The last image is no longer in ComfyUI's output directory (cleared or moved) — run again.",
      "board.img.retry": "Retry",
      "board.img.broken": "Image failed to load",
      "board.pref.unavailable": "Browser storage is unavailable — panel width and opacity will not be remembered this session",
      "board.draft.wfmissing": "Draft named a workflow that does not exist: {name} — kept the current workflow",
      "board.update.available": "New version {version} available · update in Plugins",
      "board.update.hint": "Open DSH Plugins → find Prompt board → update to {version}",
      "board.update.copied": "Update hint copied: update to {version}",
    };

    // 错误码文案灌进两份字典：ERR_TEXT 是唯一源，手抄一遍必然漂移。
    for (const [code, pair] of Object.entries(ERR_TEXT)) {
      ZH[`board.errcode.${code}`] = pair[0];
      EN[`board.errcode.${code}`] = pair[1];
    }

    /* ------------------------------------------------------------ 偏好持久化 */

    /**
     * 负向输入框是否该禁用。
     *
     * 三个独立原因，必须分开判：
     *   1. 工作流压根没有负向输入键 → 永久无效
     *   2. 端口接反（KSampler.negative 指到了正向节点）→ 永久无效
     *   3. cfg === 1 → ComfyUI 的负向分支数学上被丢弃，但这是**动态**的：
     *      用户把 cfg 调到 7 就恢复生效，不能因为 workflows.json 里
     *      那条静态警告文本（"cfg=1.0 → 负向分支…被丢弃"）就永久锁死。
     *      之前正则 /负向|negative/ 会命中那条静态文本，导致 5 个明明有
     *      negKey 的工作流负向框永远打不开。
     */
    function negDisabledFor(wf, cfg) {
      if (!wf) return false;
      if (!wf.negKey) return true;
      const warn = Array.isArray(wf.warnings) ? wf.warnings : [];
      if (warn.some((w) => /端口接错|接反|接错/.test(String(w)))) return true;
      return Number(cfg) === 1;
    }

    /**
     * 数字输入的安全取值。
     *
     * 直接 Number(e.target.value) 有两个坑：
     *   清空输入框 → Number("") === 0，seed/steps 会突然变成 0
     *   输入 1e999 → Infinity，JSON.stringify 后成 null，提交时后端拿到 null
     * 非法值一律不写回，保留原值。
     *
     * 第三个坑更隐蔽：受控输入框里把 "3." 归一化成 3，小数点会当场消失，
     * 接着按 5 就变成 35（想输 3.5 得到 35）。所以输入期的中间态
     * （尾点、负号、纯 "-"）原样保留成字符串，交给提交时的 Number() 处理。
     */
    function safeNum(raw, fallback) {
      const s = String(raw).trim();
      // 输入期允许空串：清空输入框就让它真的空着。
      // 之前空串直接返回 fallback，导致「全选 Delete 再打 5」得到 205
      // （Delete 后值被写回 20，再打 5 变 205），用户只能靠全选覆盖。
      // 提交时 toNum("") 会兜底，所以空串留在 state 里是安全的。
      if (s === "") return "";
      // 千分位/空格/下划线是手输和粘贴的常见写法，静默丢弃会让用户以为输进去了
      const cleaned = s.replace(/[,，\s_]/g, "");
      // 输入中间态：允许尾点与单独负号，原样返回，不归一化
      if (/^-?\d+\.$/.test(cleaned) || cleaned === "-" || cleaned === "-.") return cleaned;
      const n = Number(cleaned);
      if (!Number.isFinite(n)) return fallback;
      return n;
    }

    /**
     * 提交前把中间态字符串转成数字。
     *
     * Number("") === 0 且 Number.isFinite(0) === true，
     * 所以空串必须显式拦掉——否则用户清空 width 后运行会静默提交 0，
     * 后端钳到 16，出一张 16x16 的噪点图，全程零提示。
     */
    function toNum(v, fallback) {
      if (v === "" || v === null || v === undefined) return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    }

    const PREF = { width: "pb.width", alpha: "pb.alpha" };

    /**
     * 浏览器存储不可用时只提示一次。
     *
     * 原实现 catch 后静默：隐私模式 / 存储被禁 / 配额满时，用户拖了宽度、
     * 调了透明度，关面板再开全变回默认值，看起来像"设置没保存"这个 bug。
     *
     * 时序坑：readPref 在模块顶层就跑（S 的初值里要读宽度/透明度），
     * 那一刻 S 还在 TDZ 里、t 也还没 bind 到 locale，直接 set 只会抛
     * ReferenceError 或者把 key 原样写进 notice。所以用 storeReady 明确区分：
     * 没就绪只立 flag，由 Board 挂载后的 effect 消费；已就绪才立刻显示。
     */
    let prefWarned = false;
    let prefWarnPending = false;
    let storeReady = false;

    function notePrefUnavailable() {
      if (prefWarned) return;
      prefWarned = true;
      if (!storeReady) {
        prefWarnPending = true;
        return;
      }
      set({ notice: t("board.pref.unavailable") });
    }

    function readPref(key, fallback, min, max) {
      try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return fallback;
        const n = Number(raw);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, n));
      } catch {
        notePrefUnavailable();
        return fallback;
      }
    }

    function writePref(key, value) {
      try {
        window.localStorage.setItem(key, String(value));
      } catch {
        // 写失败（配额满 / 隐私模式）和读失败是同一件事，只提示一次。
        notePrefUnavailable();
      }
    }

    /* ------------------------------------------------------------ 状态 */

    const S = {
      open: false,
      tab: "library",
      booting: false,
      bootError: "",

      library: null,
      workflows: [],
      workflowMeta: {}, personal:{}, personalReady:false, quick:"",preview:"",
      refSlots: {},
      poses: null,
      comfy: null,
      // ComfyUI 地址，从 boot 的 config 取。
      // comfyAlive() 返回的 comfy 只有 {ok, version, ramFree} / {ok:false, error}，
      // 不带 url；但「连不上」这句话必须说清是连不上谁，否则用户不知道去起哪个端口。
      comfyUrl: "",
      workflowId: "",

      positive: "",
      negative: "",
      target: "positive",
      refImage: "",
      refImages: {},

      seed: 42,
      steps: 25,
      cfg: 1.0,
      width: 832,
      height: 1216,
      lora: 1.0,

      search: "",
      group: "",
      risk: "",
      sens: "",

      running: false,
      stopping: false,
      promptId: "",
      state: "",
      images: [],
      error: "",
      elapsed: 0,

      progress: null,
      versions: { library: 0, workflows: 0 },
      draftId: 0,
      notice: "",

      // 环境探测结果（/prompt-board/env）。null = 还没探过。
      // 和 boot 分开：boot 是首屏关键路径，模型目录扫描要 readdir 上千个文件，
      // 塞进去会把打开面板的等待时间从 20ms 拉到几百 ms。
      env: null,
      envLoading: false,
      envError: "",
      envOpen: false,   // 提示条是否展开（默认收起，只显示最高一级那条）
      envAt: 0,
      updateInfo: null,

      panelWidth: readPref(PREF.width, 560, 380, 1200),
      alpha: readPref(PREF.alpha, 100, 35, 100),
    };

    const listeners = new Set();
    function emit() {
      for (const fn of Array.from(listeners)) {
        try { fn(); } catch { /* 单个订阅者异常不拖垮其余 */ }
      }
    }
    function set(patch) {
      Object.assign(S, patch);
      emit();
    }
    // S 与 set 都建好之后才算「store 可用」：prefWarnPending 的消费方依赖这个信号。
    storeReady = true;
    function useStore() {
      const [, bump] = useState(0);
      useEffect(() => {
        const fn = () => bump((x) => x + 1);
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      }, []);
      return S;
    }

    /* ------------------------------------------------------------ 后端调用 */

    /**
     * 客户端自己的超时错误码。后端不会返回它——是 api() 自己造的，
     * 但要和真错误码走同一条文案通道，否则用户只看到一句「The operation was aborted」。
     */
    const CLIENT_TIMEOUT_CODE = "client_timeout";
    const API_TIMEOUT_MS = 15000;

    /**
     * 后端 body → 一句能读的错。
     *
     * 三级兜底，顺序不能反：
     *   1. code 命中 ERR_TEXT → 用我们自己的文案（具体、可操作）
     *   2. 否则用 data.error（后端的人读兜底）
     *   3. 再否则 `HTTP <status> <statusText>`
     *
     * 不能只认 error：后端改造期间有响应只有 {ok:false,error:"..."} 没有 code，
     * 也不能只认 code：将来新加的码前端还没上表时得有人话。
     */
    function errTextOf(code, data, status, statusText) {
      const d = data || {};
      if (code && ERR_TEXT[code]) {
        // 占位符从响应体里取：comfyUrl / path / wanted / name 各接口给的名字不同，
        // 都试一遍，取到第一个非空值。取不到就留空，宁可少一句也不显示 {url}。
        const vars = {
          url: d.comfyUrl || d.url || "",
          path: d.path || "",
          name: d.name || d.wanted || d.workflowId || "",
        };
        const key = `board.errcode.${code}`;
        const rendered = t(key, vars);
        // t() 在 key 缺失时原样返回 key；locale 还没 bind 时也一样。两种都不该当文案用。
        if (rendered && rendered !== key) return rendered;
        // locale 层异常时直接读 ERR_TEXT，保证文案一定出得来
        const pair = ERR_TEXT[code];
        if (pair) {
          const raw = String(pair[0] || "");
          return raw.replace(/\{(\w+)\}/g, (m, n) => (vars[n] ? String(vars[n]) : m));
        }
      }
      const fallback = d.error || d.detail || d.message;
      if (fallback) return String(fallback);
      return status ? `HTTP ${status}${statusText ? ` ${statusText}` : ""}` : "";
    }

    /**
     * 统一的 fetch 封装。
     *
     * 超时用 AbortController + setTimeout 手搓，不用 AbortSignal.timeout：
     * 宿主 webview 的版本不保证有这个静态方法，缺失时会直接 TypeError
     * （比没超时更糟——请求根本没发出去，用户看到的是「点了没反应」）。
     *
     * /run 与 /live 明确不给超时：
     *   /run   要等 ComfyUI 收下整个 prompt（大工作流 + 参考图可达十几秒），
     *          15 秒掐断会让用户以为没提交成功，其实任务已经进了队列。
     *   /live  自己就要读 ComfyUI 的 queue+history，慢的时候 6 秒以上，
     *          再叠一个 15 秒上限等于给轮询加了个假故障源。
     */
    async function api(path, init) {
      const opts = Object.assign({ cache: "no-store", credentials: "same-origin" }, init || {});
      if (opts.body && typeof opts.body !== "string") {
        opts.body = JSON.stringify(opts.body);
        opts.headers = Object.assign({ "content-type": "application/json" }, opts.headers || {});
      }

      const noTimeout = /\/prompt-board\/(run|live)(\?|$)/.test(String(path));
      let timer = null;
      let ctrl = null;
      if (!noTimeout && typeof AbortController === "function") {
        ctrl = new AbortController();
        opts.signal = ctrl.signal;
        timer = setTimeout(() => { try { ctrl.abort(); } catch { /* 已结束 */ } }, API_TIMEOUT_MS);
      }

      let r;
      try {
        r = await fetch(path, opts);
      } catch (e) {
        // 中止有两种来源：我们的定时器，或宿主/浏览器主动掐断。
        // 前者是我们造的 client_timeout；后者（页面关闭、导航）本来就不该报错，
        // 但调用方都在 catch 里，所以仍按超时文案给一句，至少不是 undefined。
        const aborted = e && (e.name === "AbortError" || e.name === "TimeoutError");
        // 非中止的 fetch 失败是纯网络层（宿主没起来 / 连接被拒），没有响应体可读，
        // 只能拿原生 message——它至少写着「Failed to fetch」，比空串强。
        const msg = aborted
          ? errTextOf(CLIENT_TIMEOUT_CODE, null, 0, "")
          : String((e && e.message) || e || "");
        throw new Error(msg);
      } finally {
        if (timer) clearTimeout(timer);
      }

      const text = await r.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
      if (!r.ok) {
        // 兼容两种后端形态：新的是 {ok:false, code, error}，旧的只有 {error}。
        const code = data && typeof data.code === "string" ? data.code : "";
        throw new Error(errTextOf(code, data, r.status, r.statusText));
      }
      // HTTP 200 也可能是逻辑失败（后端有些分支这样返回），同样按 code 映射。
      if (data && data.ok === false) {
        const code = typeof data.code === "string" ? data.code : "";
        throw new Error(errTextOf(code, data, r.status, ""));
      }
      return data;
    }

    function normalizeWorkflows(raw) {
      const list = Array.isArray(raw) ? raw : (raw && raw.workflows) || [];
      return Array.isArray(list) ? list : [];
    }

    function applyDefaults(pick) {
      const def = (pick && pick.defaults) || {};
      const patch = {};
      if (def.seed !== undefined) patch.seed = def.seed;
      if (def.steps !== undefined) patch.steps = def.steps;
      if (def.cfg !== undefined) patch.cfg = def.cfg;
      if (def.width !== undefined) patch.width = def.width;
      if (def.height !== undefined) patch.height = def.height;
      if (def.lora !== undefined) patch.lora = def.lora;

      // 诊断结果里的 patch.defaults 优先——它是现场读 JSON 得到的真实值，
      // 会覆盖 workflows.json 里可能过期的声明（例如 09-moss-t2i 实际是 50 步）。
      const meta = pick && S.workflowMeta ? S.workflowMeta[wfKey(pick)] : null;
      const pdef = meta && meta.patch && meta.patch.defaults;
      if (pdef && typeof pdef === "object") {
        if (pdef.steps !== undefined) patch.steps = pdef.steps;
        if (pdef.cfg !== undefined) patch.cfg = pdef.cfg;
        if (pdef.seed !== undefined) patch.seed = pdef.seed;
        if (pdef.width !== undefined) patch.width = pdef.width;
        if (pdef.height !== undefined) patch.height = pdef.height;
      }
      return patch;
    }

    async function boot() {
      if (S.booting) return;
      set({ booting: true, bootError: "" });
      try {
        const d = await api("/prompt-board/boot");
        const list = normalizeWorkflows(d.workflows);
        const pick = list.find((w) => !w.disabled && w.format === "api") || list[0] || null;
        const patch = {
          library: d.library || { groups: [], terms: [] },
          workflows: list,
          workflowMeta: d.workflowMeta || {}, bootWarnings:d.warnings||[],
          // 参考图槽位表：Host 读工作流文件得到的真实默认值，带 current 文件名。
          // 不接进来 refNodes() 就只能走 graph 回退，槽位角色全变「参考图」。
          refSlots: d.refSlots || {},
          poses: d.poses || { categories: [], total: 0 },
          comfy: d.comfy || null,
          comfyUrl: (d.config && d.config.comfyUrl) || S.comfyUrl,
          booting: false,
          versions: (d.versions || S.versions),
        };
        if (pick && !S.workflowId) {
          // 统一走 wfKey：id 有重名（moss-base×2、moss×5），只有 name 唯一。
          // 之前这里写 id || name，而读取用 name || id，5 个工作流永远选不中。
          patch.workflowId = wfKey(pick);
          Object.assign(patch, applyDefaults(pick));
        }
        set(patch);
        api("/prompt-board/personal").then(d=>set({personal:d.personal,personalReady:true})).catch(e=>set({error:e.message}));
      } catch (e) {
        set({ booting: false, bootError: String(e.message || e) });
      }
    }

    /**
     * 环境探测：ComfyUI 在不在、装在哪、有哪些工作流与底座。
     *
     * 不放进 boot 的原因见 S.env 的注释。这里单独跑，失败也只影响提示条。
     * 首屏用 models=0 跳过模型目录扫描（那一步在冷盘上要几百毫秒），
     * 等面板真的打开了再补一次完整的（fresh 由用户点「重新探测」触发）。
     */
    async function probeEnv(opts) {
      const o = opts || {};
      if (S.envLoading) return;
      set({ envLoading: true, envError: "" });
      try {
        const q = [];
        if (o.fresh) q.push("fresh=1");
        if (o.skipModels) q.push("models=0");
        const d = await api(`/prompt-board/env${q.length ? "?" + q.join("&") : ""}`);
        const hints = Array.isArray(d && d.hints) ? d.hints : [];
        // 探测结果里的 comfy 比 boot 的 comfyAlive() 更详细（带 version/devices），
        // 但两者可能不同步；以探测为准，因为它刚刚才真的打过 /system_stats。
        const patch = {
          env: { at: d.at || Date.now(), root: d.root || null, models: d.models || null, workflows: d.workflows || null, hints },
          envLoading: false,
          envAt: d.at || Date.now(),
        };
        if (d && d.comfy && typeof d.comfy === "object") {
          patch.comfy = d.comfy;
          if (d.comfy.url) patch.comfyUrl = d.comfy.url;
        }
        set(patch);
      } catch (e) {
        set({ envLoading: false, envError: String(e.message || e) });
      }
    }

    let updatePending = null;
    async function checkUpdate() {
      if (updatePending) return updatePending;
      updatePending = (async () => {
        try {
          const d = await api("/prompt-board/update");
          if (d && d.updateAvailable && d.latest) {
            set({ updateInfo: { latest: String(d.latest), installed: String(d.installed || "") } });
          } else {
            set({ updateInfo: null });
          }
        } catch { /* 更新查询失败完全静默，不打扰使用 */ }
      })().finally(() => { updatePending = null; });
      return updatePending;
    }

    /** 环境提示里最高的一级：有 error 就先说 error，没有再说 warn。 */
    function worstHint(hints) {
      const list = Array.isArray(hints) ? hints : [];
      return list.find((x) => x && x.level === "error")
        || list.find((x) => x && x.level === "warn")
        || list[0]
        || null;
    }

    /** 很轻的一行更新角标；点击复制“去插件管理器更新”的提示。 */
    function updateBar(s) {
      const u = s.updateInfo;
      if (!u || !u.latest) return null;
      const hint = t("board.update.hint", { version: u.latest });
      const copied = () => set({ notice: t("board.update.copied", { version: u.latest }) });
      return h("button", {
        type: "button",
        className: "pb-updatebar",
        title: hint,
        onClick: () => {
          try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
              navigator.clipboard.writeText(hint).then(copied, () => set({ notice: hint }));
            } else {
              set({ notice: hint });
            }
          } catch {
            set({ notice: hint });
          }
        },
      },
      h("span", { className: "pb-update-dot" }),
      h("span", null, t("board.update.available", { version: u.latest })));
    }

    /**
     * 环境提示条。
     *
     * 三种状态：
     *   1. 还没探过 → 不渲染（避免面板一打开就闪一条「探测中」）
     *   2. 探测失败 → 一条 error，带重试按钮
     *   3. 探测成功 → 收起时一行（最高级那条 + 共几条），展开时逐条列出
     *
     * 颜色按 level 走：error 红边、warn 黄边、info 灰边。
     * 不用红底整块，因为 info 级（「工作流 43 条，可跑 36 条」）是正常状态，
     * 整块变红会让用户以为出事了。
     */
    function envBar(s) {
      if (s.envError) {
        return h(
          "div",
          { className: "pb-envbar", "data-lv": "error" },
          h("span", { className: "pb-envbar-text", title: s.envError }, `${t("board.env.failed")}${s.envError}`),
          h("button", {
            type: "button",
            className: "pb-chip",
            onClick: () => probeEnv({ fresh: true }),
          }, t("board.env.retry")),
        );
      }
      if (!s.env) return null;

      const hints = Array.isArray(s.env.hints) ? s.env.hints : [];
      const top = worstHint(hints);
      if (!top) return null;

      const rest = hints.length - 1;
      const more = rest > 0 ? ` (+${rest})` : "";
      return h(
        "div",
        { className: "pb-envbar", "data-lv": top.level, "data-open": s.envOpen ? "1" : "0" },
        h(
          "button",
          {
            type: "button",
            className: "pb-envbar-head",
            // 只有一条时点它没意义，但保留点击是为了统一：用户可以靠它触发重探。
            onClick: () => set({ envOpen: !S.envOpen }),
            title: s.envOpen ? t("board.env.collapse") : t("board.env.expand"),
          },
          h("span", { className: "pb-envbar-dot" }),
          h("span", { className: "pb-envbar-text" }, `${top.message}${more}`),
        ),
        s.envOpen
          ? h(
              "div",
              { className: "pb-envbar-body" },
              ...hints.map((x, i) =>
                h("div", { key: i, className: "pb-envbar-row", "data-lv": x.level },
                  h("span", null, x.message)),
              ),
              // 探测摘要：这几个数字是「为什么提示条这么说」的证据。
              // 只写结论不写证据时，用户没法判断是自己环境的问题还是插件判错了。
              h("div", { className: "pb-envbar-meta" },
                [
                  s.env.root && s.env.root.path ? `${t("board.env.root")} ${s.env.root.path}` : "",
                  s.env.models && s.env.models.ok
                    ? `${t("board.env.models")} ${s.env.models.total}${s.env.models.families && s.env.models.families.length ? " · " + s.env.models.families.map((f) => `${f.label}×${f.count}`).join(" / ") : ""}`
                    : "",
                  s.env.workflows
                    ? `${t("board.env.workflows")} ${s.env.workflows.total} / ${s.env.workflows.runnable}`
                    : "",
                ].filter(Boolean).join("　")),
              h("div", { className: "pb-envbar-actions" },
                h("button", {
                  type: "button",
                  className: "pb-chip",
                  onClick: () => probeEnv({ fresh: true }),
                }, t("board.env.refresh")),
              ),
            )
          : null,
      );
    }

    /** 工作流唯一键。用 name 而不是 id —— id 有重名（moss-base×2、moss×5），name 全唯一。 */
    function wfKey(w) {
      return String((w && (w.name || w.id)) || "");
    }

    /**
     * LoRA 规格串拆成「文件名 + 权重」。
     *
     * workflow-meta.json 里写成 `nsfw_qwen_21.safetensors@1`：@ 前面是文件名、后面是权重。
     * 没有 @ 就整串当文件名、权重留空——不给缺失的权重编一个默认值，
     * 编了用户就会拿一个数据里根本没有的数字去调参。
     */
    function splitLoraSpec(spec) {
      const raw = String(spec || "").trim();
      if (!raw) return null;
      const at = raw.lastIndexOf("@");
      if (at <= 0) return { file: raw, weight: "" };
      return { file: raw.slice(0, at), weight: raw.slice(at + 1) };
    }

    /** 去掉 LoRA 文件的扩展名，只留主干。下拉里放全名会把工作流名挤没。 */
    function loraStem(file) {
      return String(file || "").replace(/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i, "");
    }

    /**
     * 给一条工作流告警挂一个明确的「正常/异常」判定。
     * 判据来自 2026-12-13 现场核对 ComfyUI /object_info 的结果；只影响提示文案，
     * 不改接线、不改出图行为。异常=真缺文件/缺节点（提交会失败）；正常=设计说明、
     * 历史快照自动校正、或使用时按需提供的占位资源。
     */
    function classifyWfWarning(w) {
      const s = String(w || "");
      // 真缺模型文件：ComfyUI 下拉里确实没有（现场核对 False），提交会 400
      if (/moss_image_base_int8_convrot|qwen3\.5_9b_int8_convrot/.test(s)) {
        return { level: "error", verdict: "异常", why: "模型文件确实缺失，原样提交会 400；改用下拉里存在的 sft / w4a8 版" };
      }
      // 真缺自定义节点（如 SAM2）
      if (/节点类型未注册/.test(s)) {
        return { level: "error", verdict: "异常", why: "缺自定义节点，需装对应插件工作流才跑得了" };
      }
      // cfg=1 负向被丢弃：设计如此，不是故障
      if (/负向分支数学上被丢弃|cfg\s*=?\s*1(\.0)?\s*[→、]/.test(s)) {
        return { level: "ok", verdict: "正常", why: "cfg=1 时负向本就被数学丢弃，是设计说明，不是故障" };
      }
      // LoRA 路径已按文件存在性校正：已对账，文件确实在
      if (/路径已按文件存在性校正/.test(s)) {
        return { level: "ok", verdict: "正常", why: "已按文件存在性校正，文件确实在，无需处理" };
      }
      // LoRA 仅文件名命中 / bare name 下拉查不到：带子目录前缀就存在，写法提醒
      if (/仅文件名命中|下拉里实际是|下拉列表无此文件/.test(s) && /LoRA/.test(s)) {
        return { level: "ok", verdict: "正常", why: "带 MOSS\\ 等子目录前缀就存在，属写法提醒，文件没缺" };
      }
      // 参考图占位未上传
      if (/参考图/.test(s) && /下拉列表无此文件/.test(s)) {
        return { level: "ok", verdict: "正常", why: "占位图，用时传一张到 ComfyUI input 即可" };
      }
      // 负向接单输出编码节点：这类工作流正负同节点，本就没有独立负向槽
      if (/负向接了单输出编码节点|没有负向槽/.test(s)) {
        return { level: "ok", verdict: "正常", why: "这类工作流正负同节点，本就没有独立负向槽，是设计说明" };
      }
      // UI 工作流的 widgets_values_named 与位置数组不一致
      if (/widgets_values_named/.test(s)) {
        return { level: "ok", verdict: "正常", why: "UI 工作流按位置数组加载，这条是信息提示，不影响运行" };
      }
      // 无下拉可校验的自定义节点
      if (/无下拉列表可校验/.test(s)) {
        return { level: "ok", verdict: "正常", why: "该类节点没有下拉可校验，非故障" };
      }
      // 缺正向接线单独提示，其他未知告警保留待核实状态
      if (/没找到被 KSampler positive/.test(s))return {level:"error",verdict:"异常",why:"正向提示词可能无法写入，请检查节点接线"};
      return { level: "unknown", verdict: "待核实", why: "未识别此告警，请核对工作流" };
    }

    /** 把工作流自带的告警逐条渲染成「【正常/异常】告警 — 理由」的形式。 */
    function renderWfWarnings(warnings) {
      if (!Array.isArray(warnings) || !warnings.length) return null;
      return h(
        "div",
        { className: "pb-warn", style: { marginBottom: 8 } },
        warnings.map((w, i) => {
          const v = classifyWfWarning(w);
          return h(
            "div",
            { key: i, style: { marginBottom: 6, lineHeight: 1.5 } },
            h("span", {
              className: v.level === "error" ? "pb-err" : v.level === "ok" ? "pb-ok" : "pb-warn",
              style: { fontWeight: 600, marginRight: 6 },
            }, `【${v.verdict}】`),
            h("span", null, String(w)),
            h("div", { style: { fontSize: 10, opacity: 0.75, paddingLeft: 4 } }, `↳ ${v.why}`)
          );
        })
      );
    }

    /** 下拉解锁标记的字符上限：option 文本在 select 里不换行，太长等于把工作流名藏了。 */
    const SENS_TAG_MAX = 40;

    /**
     * 敏感适用性区块里的 LoRA 明细行：每项一行，`解禁手段：<code>file</code> @ <b>权重</b>`。
     *
     * 文件名与权重分开渲染：文件名要能逐字对照 ComfyUI 的 lora 枚举（所以等宽、不带权重），
     * 权重是唯一需要动手调的数字（所以加粗、单独一段）。合成一个字符串就两个用途都丢。
     * 返回数组交给调用方展开，这样没有 LoRA 时不会多出一个空 div。
     */
    function sensLoraRows(sens) {
      const rows = [];
      const push = (labelKey, list) => {
        if (!Array.isArray(list)) return;
        for (const spec of list) {
          const one = splitLoraSpec(spec);
          if (!one) continue;
          rows.push(
            h(
              "span",
              { className: "pb-sens-lora", key: `${labelKey}:${one.file}@${one.weight}` },
              t(labelKey),
              h("code", null, one.file),
              one.weight ? ` @ ` : null,
              // title 用「权重」这个词：行内只写 @1 看不出那个数字是什么，
              // 悬停补一句，也顺手让 board.sens.weight 这个 key 有实际消费方。
              one.weight ? h("b", { title: t("board.sens.weight") }, one.weight) : null,
            ),
          );
        }
      };
      if (sens) {
        push("board.sens.unlock", sens.unlock);
        push("board.sens.style", sens.style);
      }
      return rows;
    }

    /**
     * 工作流下拉里的解锁标记：`［高·nsfw_qwen_21@1］`。
     *
     * 优先级只有一条：有 unlock 就报 unlock（那才是「靠什么能画敏感内容」），
     * 没有 unlock 才退到 style（风格 LoRA 不解禁，只改画风，报成解禁是骗人）。
     * 两者都没有、或这条链压根跑不起来（blocked），就不加标记。
     * 只取第一项：下拉是给人扫一眼的，列全了反而看不出重点，完整清单在下面的敏感区块里。
     */
    function sensLoraTag(sens, lvLabel) {
      if (!sens || sens.level === "blocked") return "";
      const list = (Array.isArray(sens.unlock) && sens.unlock.length ? sens.unlock : null)
        || (Array.isArray(sens.style) && sens.style.length ? sens.style : null);
      if (!list || !list.length) return "";
      const one = splitLoraSpec(list[0]);
      if (!one) return "";
      const short = one.weight ? `${loraStem(one.file)}@${one.weight}` : loraStem(one.file);
      const label = lvLabel ? `${lvLabel}·` : "";
      let inner = `${label}${short}`;
      // 截断只吃括号里的内容，闭合的 ］ 必须留着：
      // 连括号一起截会变成「［高·xxx…」这种没有收口的半截标记，看着像渲染坏了。
      if (inner.length + 2 > SENS_TAG_MAX) inner = `${inner.slice(0, SENS_TAG_MAX - 3)}…`;
      return `［${inner}］`;
    }

    function currentWorkflow() {
      const id = S.workflowId;
      return S.workflows.find((w) => wfKey(w) === id) || null;
    }

    /**
     * ComfyUI 是否「确定不可用」。
     *
     * 判据是 comfy === null（还没探测到）或 comfy.ok === false 两者之一：
     *   - null  = boot/state 还没回来。这时不能当成在线——点运行必然失败，
     *             而且要等 15 秒超时才报错，用户以为面板卡了。
     *   - ok:false = 探测失败，后端 /run 会直接 503 comfy_offline。
     * 反过来说，只要 ok:true 就放行，不做「刚才是 false 现在怀疑它好了」这种猜测：
     * 轮询每 2 秒就会刷新，真的起来了下一拍就解锁。
     *
     * 注意这个守卫**只拦运行**，不拦编辑提示词、不拦切工作流、不拦选参考图——
     * 那些都是本地操作，ComfyUI 没开也应该能先把活干完，等它起来再点运行。
     */
    function comfyDown() {
      if (!S.comfy) return true;
      return S.comfy.ok !== true;
    }

    function comfyDownText() {
      // 地址优先用 boot 里的 config.comfyUrl（后端配置的真实值），
      // 退回 comfy 对象里可能带的 url，最后干脆不写地址——
      // 宁可少一句，也不显示一个假的 127.0.0.1:8188（配过自定义端口就会误导人）。
      // 地址用「· 地址 …」接在后面而不是塞进括号：主文案里已经有一对括号，
      // 再套一层会变成「（…）（…）」，读起来像两个独立条件。
      const url = S.comfyUrl || (S.comfy && S.comfy.url) || "";
      let text = t("board.guard.comfy");
      if (url) text += ` · ${t("board.guard.comfyurl")} ${url}`;
      // 探测失败的具体原因（fetch failed / HTTP 500）比"连不上"更有诊断价值，附在后面。
      if (S.comfy && S.comfy.error) text += ` · ${S.comfy.error}`;
      return text;
    }

    /* ------------------------------------------------------------ 词条入框 */

    const inserted = {};

    function displayText(term) {
      const en = String(term.en || "").trim();
      const zh = String(term.zh || "").trim();
      if (en && zh) return `${en}(${zh})`;
      return en || zh;
    }

    const termId=t=>JSON.stringify([t.group,t.en]);
    let saving=Promise.resolve();
    function remember(patch){
      if(!S.personalReady){set({error:"个人数据尚未加载，暂不保存"});return}
      const personal={...S.personal,...patch};
      set({personal});
      saving=saving.then(()=>api("/prompt-board/personal",{method:"POST",body:personal}))
        .catch(e=>set({error:"个人数据未保存："+e.message}));
    }
    function optionsNow(){
      return Object.fromEntries(["workflowId","positive","negative","seed","steps","cfg","width","height","lora","refImage","refImages"].map(k=>[k,S[k]]));
    }
    function Inspector({s}){
      const [left,a]=useState(1),[right,b]=useState(0),[name,label]=useState("");
      const {runs=[],presets=[]}=s.personal;
      const checks=s.checks||{},g=checks.guard;
      const button=(text,onClick)=>h("button",{type:"button",className:"pb-chip",onClick},text);
      const compare=(v,setV)=>h("select",{value:v,onChange:e=>setV(+e.target.value)},runs.map((run,i)=>h("option",{key:i,value:i},run.at+" "+run.options.workflowId)));
      const x=runs[left]?.options||{},y=runs[right]?.options||{};
      const diff=Object.keys(y).filter(k=>JSON.stringify(x[k])!==JSON.stringify(y[k]));
      return h("details",{style:{padding:"5px 0",overflowWrap:"anywhere"}},
        h("summary",{style:{cursor:"pointer"}},"诊断 · 参数预览 · 预设与对比"),
        h("div",null,s.workflows.length+" 个工作流 · "+(checks.pending?"后台检查中":g?.available?(g.ok?"检查通过":"发现异常"):(g?.reason||"尚未检查"))),
        checks.meta?.reason&&h("div",null,checks.meta.reason),
        ...(s.bootWarnings||[]).map((w,i)=>h("div",{key:i},w.message)),
        ...(g?.problems||[]).filter(p=>p.issues.length).map((p,i)=>h("div",{key:i},p.name+" · "+p.issues.map(j=>j.msg).join(" / "))),
        button("预览实际节点参数",()=>runWorkflow(true)),
        s.preview&&h("pre",{style:{maxHeight:200,overflow:"auto",whiteSpace:"pre-wrap"}},s.preview),
        h("div",null,h("input",{value:name,placeholder:"预设名称",maxLength:60,onChange:e=>label(e.target.value)}),
          button("保存预设",()=>{if(name.trim()&&!presets.some(p=>p.name===name.trim())){remember({presets:[{name:name.trim(),options:optionsNow()},...presets]});label("")}else set({error:"请输入未使用的预设名称"})})),
        ...presets.map((p,i)=>h("div",{key:p.name},button(p.name,()=>{if(!s.workflows.some(w=>wfKey(w)===p.options.workflowId))return set({error:"预设对应的工作流不存在"});set({...p.options,preview:""})}),button("移除",()=>remember({presets:presets.filter((_,j)=>i!==j)})))),
        runs.length>=2?h("div",null,compare(left,a)," → ",compare(right,b),...diff.map(k=>h("div",{key:k},k+" · "+JSON.stringify(x[k])+" → "+JSON.stringify(y[k]))),!diff.length?"参数一致":null):"提交两次后可对比最近 20 次参数",
        runs.length?button("清空对比记录",()=>remember({runs:[]})):null)
    }
    function appendTerm(term, group) {
      remember({recent:[termId(term),...(S.personal.recent||[]).filter(k=>k!==termId(term))].slice(0,40)});
      const box = S.target === "negative" ? "negative" : "positive";
      const text = displayText(term);
      const join = (group && group.join) || ", ";
      const single = group && group.multi === false;
      const key = `${box}:${term.group || "_"}`;
      let cur = String(S[box] || "");

      if (single && inserted[key]) {
        const prev = inserted[key];
        cur = cur.split(prev).join("").replace(/,\s*,/g, ",").replace(/^[\s,，]+|[\s,，]+$/g, "");
      }
      cur = cur ? `${cur}${join}${text}` : text;
      if (single) inserted[key] = text;

      set(box === "negative" ? { negative: cur } : { positive: cur });
    }

    function clearSide(side) {
      for (const key of Object.keys(inserted)) {
        if (key.startsWith(`${side}:`)) delete inserted[key];
      }
      set(side === "negative" ? { negative: "" } : { positive: "" });
    }

    /* ------------------------------------------------------------ 运行 */

    async function runWorkflow(preview=false) {
      preview=preview===true;
      const wf = currentWorkflow();
      // ComfyUI 没起来时直接说清原因，别让请求走到后端再吃一个 503
      // （那要多等一轮网络，而且用户点完到报错之间没有任何反馈）。
      if (!preview && comfyDown()) {
        set({ error: comfyDownText(), state: "error", tab: "workflow" });
        return;
      }
      if (!wf) {
        set({ error: t("board.err.nowf"), state: "error" });
        return;
      }
      if (S.running) return;
      if (!wf.id && !wf.name) {
        set({ error: "工作流没有 id", state: "error" });
        return;
      }
      // 正向为空不许跑。
      // 后端现在允许写空串（用于显式清空工作流里烤死的默认提示词），
      // 所以「没填提示词就点运行」会真的提交一个空提示词任务，出图完全不受控。
      // 面板打开时 S.positive 初值就是空串，这条守卫是必须的。
      if (!String(S.positive || "").trim()) {
        set({ error: t("board.err.noprompt"), state: "error", tab: "workflow" });
        return;
      }
      // 数字字段留空同样不许跑。
      // 空串会被 toNum 兜底成默认值，用户看到"跑成功了"却拿到完全不符合预期的图。
      // 与其静默修正，不如直接告诉他哪一项空着。
      // lora 只在工作流真挂了 LoRA 节点时才检查——没挂的工作流根本不显示这个框，
      // 拿它做守卫会永久拦住 11 个工作流。
      const numFields = [
        ["seed", t("board.seed")], ["steps", t("board.steps")], ["cfg", t("board.cfg")],
        ["width", t("board.width")], ["height", t("board.height")],
      ];
      if (wf.loraNode) numFields.push(["lora", t("board.lora")]);
      const emptyNums = numFields.filter(([k]) => String(S[k] ?? "").trim() === "").map(([, label]) => label);
      if (emptyNums.length) {
        set({ error: `${t("board.err.emptynum")} ${emptyNums.join("、")}`, state: "error", tab: "workflow" });
        return;
      }
      // 多槽位工作流必须每个图位都填好才能跑，否则后端会拒绝（或填错节点出废图）
      const slots = refNodes(wf);
      if (slots.length > 1) {
        const missing = slots.filter((n) => !(S.refImages || {})[n.id]);
        if (missing.length) {
          set({
            error: `${t("board.err.refmissing")} ${missing.map((n) => n.role).join("、")}`,
            state: "error",
            tab: "workflow",
          });
          return;
        }
      }
      if(!preview)set({ running: true, error: "", notice: "", images: [], state: "running", elapsed: 0, promptId: "", progress: null });
      try {
        const body = {
          workflowId: wfKey(wf),
          prompt: S.positive,
          negative: S.negative,
          // 用 toNum 而不是 Number：输入框里可能存着 "3." 这类中间态字符串，
          // Number("3.") 是 3 没问题，但 Number("") 是 0、Number("abc") 是 NaN，
          // 后者 JSON 化后成 null 会让后端拿到脏值。
          seed: toNum(S.seed, 0),
          steps: toNum(S.steps, 20),
          cfg: toNum(S.cfg, 1),
          width: toNum(S.width, 512),
          height: toNum(S.height, 512),
          lora: toNum(S.lora, 1),
        };
        if (S.refImage) body.refImage = S.refImage;
        // 双图工作流：按节点 id 精确填，后端优先用这个
        if (S.refImages && Object.keys(S.refImages).length) {
          body.refImages = S.refImages;
          delete body.refImage;
        }
        if(preview){
          const d=await api("/prompt-board/run",{method:"POST",body:{...body,preview:true}});
          set({preview:JSON.stringify({skipped:d.skipped,nodes:d.workflow},null,2),error:""});return;
        }
        const options=optionsNow();
        const d = await api("/prompt-board/run", { method: "POST", body });
        remember({runs:[{at:new Date().toLocaleString(),id:d.promptId,options},...(S.personal.runs||[])].slice(0,20)});
        // 后端把越界钳制写进 skipped，必须显示出来。
        // 不显示的话用户手打 width=0 会拿到一张 16x512 的废图却以为参数生效了
        // （0 不是空串，前端空值守卫拦不住）。
        set({
          promptId: d.promptId,
          tab: "result",
          notice: Array.isArray(d.skipped) && d.skipped.length ? d.skipped.join("；") : "",
        });
        pollJob(d.promptId, Date.now());
      } catch (e) {
        set({ running: false, state: "error", error: String(e.message || e) });
      }
    }

    /**
     * 任务其实已经跑完时，把图回收过来。
     *
     * 「取消失败」有两种完全不同的含义：
     *   a) 任务在两次轮询之间自然跑完了 → 图已经生成好，必须交出去
     *   b) 真的没停成（ComfyUI 不响应 / id 已失效）
     * 不区分的话，用户会看到「没停成」而图就在 /job 里躺着——
     * 图和提示互相矛盾，多半会以为白跑了再点一次，叠出第二个任务。
     *
     * 返回 true 表示已回收并写好状态，调用方直接 return 即可。
     */
    async function recoverDoneJob(id) {
      if (!id) return false;
      try {
        const j = await api(`/prompt-board/job?id=${encodeURIComponent(id)}`);
        // 三重判据：state 必须 done、images 必须是数组、且非空。
        // 少任何一条都可能把空图集交出去，那比报错更糟。
        if (j && j.state === "done" && Array.isArray(j.images) && j.images.length) {
          set({
            running: false,
            stopping: false,
            state: "done",
            images: j.images,
            error: "",
            promptId: "",
            tab: "result",
          });
          return true;
        }
      } catch { /* 查不到就交给调用方按失败处理 */ }
      return false;
    }

    /** 手动停止当前任务：取消 ComfyUI 侧的任务，并清本地状态。 */
    async function stopRun() {
      const id = S.promptId;
      // 防连点：第一次点完 promptId 就清了，第二次进来直接退出。
      if (S.stopping) return;
      // 提交到拿到 promptId 之间有个空档（runWorkflow 里先 set running:true 再等响应），
      // 这期间按钮已经显示成"停止"但点下去没有 id 可用。
      // 静默返回会让用户以为按钮坏了，所以给一句提示。
      // 走 notice 而不是 error：error 是阻断位，ResultTab 见到它就早退、不渲染图，
      // 而这只是"还没提交完"，任务随后会正常跑完出图，不该被一句提示挡住。
      if (!id) {
        set({ notice: t("board.err.noid") });
        return;
      }
      set({ stopping: true });
      // 必须看 cancelled 真值再报结果。
      // 之前无条件报"已停止"，但队列 delete 对已跑起来的任务是 no-op、
      // HTTP 却恒 200，于是任务还在烧 GPU 时面板就显示停了，
      // 用户以为停了还可能再点一次运行，叠出第二个长任务。
      let cancelled = false;
      try {
        const d = await api("/prompt-board/cancel", { method: "POST", body: { promptId: id } });
        cancelled = d && d.cancelled === true;
      } catch { /* 网络失败也走下面的未停成分支 */ }

      // cancelled:false 可能是"任务已经跑完了"，先回收图再报失败。
      if (!cancelled && (await recoverDoneJob(id))) return;

      set({
        running: false,
        stopping: false,
        state: "error",
        error: cancelled ? t("board.err.stopped") : t("board.err.stopmiss"),
        promptId: "",
      });
    }

    /**
     * 当前 /job 轮询的 timer id，模块级持有。
     *
     * 原来只把 timer 闭在 pollJob 里、靠 state 变化时 clearInterval：
     * 面板一关，setInterval 还在每 2 秒打一次 /prompt-board/job，
     * 一直打到任务自己结束或 20 分钟看门狗触发——面板已经看不见了，
     * 宿主日志里却还在刷请求。所以必须有一个外部句柄，能在关面板/卸载时掐掉。
     */
    let currentJobTimer = null;

    function stopJobPoll() {
      if (currentJobTimer !== null) {
        try { clearInterval(currentJobTimer); } catch { /* 已清 */ }
        currentJobTimer = null;
      }
    }

    function pollJob(promptId, started) {
      // 看门狗：ComfyUI 卡在某个节点不推进时 /job 会一直返回 running，
      // 没有上限的话 elapsed 一直涨、运行按钮永久灰。
      // 20 分钟足够最重的三阶放大（本机 7.7 s/步，150 步左右）。
      const DEADLINE_MS = 20 * 60 * 1000;
      // 上一轮还没停就先掐掉：重复点运行会叠出两个 interval，
      // 两个都对着同一个 promptId 打，请求量翻倍且 clearInterval 只清得掉后一个。
      stopJobPoll();
      const timer = setInterval(async () => {
        // 只在"当前登记的仍是自己"时才动全局句柄。
        // 直接调 stopJobPoll() 的话，上一轮遗留的回调会把新一轮的 timer 掐掉：
        // 点了第二次运行之后，第一次的 interval 还没死透，它的第一拍就会
        // 看到 S.promptId 变了、顺手清掉 currentJobTimer —— 新一轮从此不再轮询，
        // 进度条永久卡在 0。
        const self = () => { if (currentJobTimer === timer) stopJobPoll(); };
        if (S.promptId !== promptId) { self(); return; }
        if (Date.now() - started > DEADLINE_MS) {
          self();
          // 先问一句：任务其实已经跑完了吗？
          //
          // 这一步不能省。判超时用的是"从提交到现在过了多久"，而不是
          // "任务还在不在跑"——两者会背离，最常见的场景是：
          //   合盖睡眠 30 分钟再回来，定时器恢复后只跑一次回调，
          //   Date.now() - started 必然远超 20 分钟，直接落进超时分支，
          //   而任务在睡眠前就跑完了、图一直在 ComfyUI 里躺着。
          // 不回收的话 promptId 被清掉、面板又不持久化它，
          // 刷新页面也救不回来，用户只能自己去 output 目录翻。
          if (await recoverDoneJob(promptId)) return;
          // 超时必须真的取消 ComfyUI 侧的任务。
          // 只把本地状态标成 error 的话，GPU 会继续跑到结束（可能几小时），
          // 用户以为失败了还可能再点一次，叠出第二个长任务。
          let cancelled = false;
          try {
            const d = await api("/prompt-board/cancel", { method: "POST", body: { promptId } });
            cancelled = d && d.cancelled === true;
          } catch { /* 尽力而为 */ }
          // promptId 必须一起清掉：留着的话下一次 cancel 会对着一个已死的 id 再打一次。
          set({
            running: false,
            state: "error",
            // 取消成功才报超时；取消失败要说清"任务可能还在跑"，别给假安慰。
            error: cancelled ? t("board.err.timeout") : t("board.err.timeoutstuck"),
            promptId: "",
          });
          return;
        }
        try {
          const d = await api(`/prompt-board/job?id=${encodeURIComponent(promptId)}`);
          const elapsed = Math.round((Date.now() - started) / 1000);
          if (d.state === "done") {
            self();
            // error 必须一起清。
            // ResultTab 是 if (s.error) 早退，残留的 error 会把图整个挡住——
            // 出图成功却显示「失败: …」，用户以为白跑了还会再点一次。
            // 残留来源不只 noid：lost / exec / timeout 都可能留在 state 里。
            set({ running: false, state: "done", images: d.images || [], elapsed, error: "" });
          } else if (d.state === "error") {
            self();
            set({ running: false, state: "error", elapsed, error: d.error || t("board.err.exec") });
          } else if (d.state === "lost") {
            // 任务从队列与历史里同时消失（ComfyUI 重启 / 被清空），不能当排队继续等
            self();
            set({ running: false, state: "error", elapsed, error: t("board.err.lost") });
          } else {
            set({ elapsed });
          }
        } catch (e) {
          self();
          set({ running: false, state: "error", error: String(e.message || e) });
        }
      }, 2000);
      // 句柄交给模块级变量：关面板 / 组件卸载时由 stopJobPoll() 从外部掐掉。
      currentJobTimer = timer;
    }

    /* ------------------------------------------------------------ 状态轮询（进度 / 草稿 / 版本） */

    function useStatePoller() {
      const alive = useRef(true);
      useEffect(() => {
        alive.current = true;
        let timer = null;

        const tick = async () => {
          if (!alive.current) return;
          if (!S.open) { timer = setTimeout(tick, 2500); return; }
          try {
            const q = S.promptId ? `?promptId=${encodeURIComponent(S.promptId)}` : "";
            const d = await api(`/prompt-board/state${q}`);
            if (!alive.current) return;
            const patch = {};
            if (d.progress) patch.progress = d.progress;
            if (d.comfy) patch.comfy = d.comfy;
            if (d.comfy && d.comfy.url) patch.comfyUrl = d.comfy.url;

            const v = d.versions || {};
            const libChanged = v.library !== undefined && v.library !== S.versions.library && S.versions.library !== 0;
            const wfChanged = v.workflows !== undefined && v.workflows !== S.versions.workflows && S.versions.workflows !== 0;
            if (v.library !== undefined || v.workflows !== undefined) patch.versions = Object.assign({}, S.versions, v);

            if (libChanged || wfChanged) {
              patch.notice = wfChanged ? t("board.synced") : t("board.librarySynced");
              const fresh = await api("/prompt-board/boot");
              patch.library = fresh.library || S.library;
              patch.workflows = normalizeWorkflows(fresh.workflows);
              patch.refSlots = fresh.refSlots || S.refSlots;
              if (!patch.workflows.some((w) => wfKey(w) === S.workflowId)) {
                const pick = patch.workflows.find((w) => !w.disabled && w.format === "api") || patch.workflows[0] || null;
                // 自动改选工作流时也要清参考图：旧槽位 id 套到新工作流上会填错节点。
                patch.workflowId = pick ? wfKey(pick) : "";
                patch.refImage = "";
                patch.refImages = {};
              }
            }

            // 草稿：只应用比已处理更新的那一条
            if (d.draft && d.draft.id && d.draft.id !== S.draftId) {
              const dr = d.draft;
              patch.draftId = dr.id;
              if (typeof dr.positive === "string") patch.positive = dr.positive;
              if (typeof dr.negative === "string") patch.negative = dr.negative;
              // 草稿换了工作流就把两侧参考图都清干净再按草稿重设。
              // 不清的话：切到双图工作流后旧的 refImages 还在，
              // runWorkflow 见 refImages 非空就 delete body.refImage，
              // 后端按已不存在的节点 id 填 → set() 全部 skipped →
              // 用户选的图被静默丢弃，出图完全不参考。
              // 草稿里的工作流在本机不存在时不能静默跳过。
              // 静默的后果是「草稿说跑 A、面板实际跑 B」：提示词被填进来了、
              // 工作流却还是上一个，用户点运行拿到一张完全不对的图，
              // 而且没有任何线索说明为什么。所以保留当前工作流 + 明确告知，
              // 提示词照样填（那是草稿的主要内容，丢了更可惜）。
              if (dr.workflowId && S.workflows.some((w) => wfKey(w) === dr.workflowId)) {
                patch.workflowId = dr.workflowId;
                patch.refImage = "";
                patch.refImages = {};
                const pick = S.workflows.find((w) => wfKey(w) === dr.workflowId);
                Object.assign(patch, applyDefaults(pick));
              } else if (dr.workflowId) {
                patch.notice = t("board.draft.wfmissing", { name: dr.workflowId });
              }
              if (typeof dr.refImage === "string" && dr.refImage) patch.refImage = dr.refImage;
              if (dr.seed !== undefined) patch.seed = dr.seed;
              if (dr.steps !== undefined) patch.steps = dr.steps;
              if (dr.size && String(dr.size).includes("x")) {
                const [w0, h0] = String(dr.size).toLowerCase().split("x");
                if (Number(w0)) patch.width = Number(w0);
                if (Number(h0)) patch.height = Number(h0);
              }
              // 上面那条警告优先于通用的「已接收草稿」——否则会被覆盖掉。
              if (!patch.notice) patch.notice = t("board.draft");
              patch.tab = "workflow";
            }

            if (Object.keys(patch).length) set(patch);
          } catch { /* 静默：面板轮询失败不该刷屏 */ }
          timer = setTimeout(tick, S.running ? 900 : 2200);
        };

        tick();
        return () => {
          alive.current = false;
          if (timer) clearTimeout(timer);
        };
      }, []);
    }

    /* ------------------------------------------------------------ 样式 */

    const CSS = `
.pb-head-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font:inherit;line-height:1}
.pb-head-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,inherit)}
.pb-head-btn[data-on="1"]{background:var(--dsw-alias-button-ghost-active-fill,rgba(127,127,127,.18));color:var(--dsw-alias-brand-primary,inherit)}
.pb-head-btn svg{display:block;flex:none}

/* 新对话空态入口（conversation.hero.frame hook 层）：右下角悬浮胶囊按钮。
   z-index 取 2147483550：高于本机的 dsh-completed-ding(2147483200) 与 dsh-purge dock(2147483000)，
   低于画板浮层 .pb-overlay(2147483600)，打开画板后被遮罩盖住。 */
.pb-hero-entry{position:fixed;right:24px;bottom:24px;z-index:2147483550;display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,inherit);box-shadow:0 2px 8px rgba(0,0,0,.12);cursor:pointer;font:inherit;font-size:13px;line-height:1;white-space:nowrap}
.pb-hero-entry:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.pb-hero-entry[data-on="1"]{background:var(--dsw-alias-button-ghost-active-fill,rgba(127,127,127,.18));color:var(--dsw-alias-brand-primary,inherit)}
.pb-hero-entry svg{display:block;flex:none}

/* 层级说明：本机 dsh-completed-ding 用 2147483200，dsh-purge 的 dshp-dock 用 2147483000。
   画板是抽屉式浮层，必须压在它们之上，否则连关闭按钮都会被盖住——实测发生过。
   取 2147483600，离 CSS 上限 2147483647 只留 47，给宿主自己的极端层留一口气。 */
.pb-overlay{position:fixed;inset:0;z-index:2147483600;display:flex;justify-content:flex-end;pointer-events:none;font-size:13px;color:var(--dsw-alias-label-primary,var(--pb-fb-fg,#eaeaea))}
/* 点击遮罩关面板用的透明热区。
   不加任何底色——之前铺了半透明底，结果整个页面蒙上一层粉色，很丑。
   z-index 必须低于 .pb-panel，否则会盖住面板吃掉点击（关闭按钮曾经因此点不动）。 */
.pb-mask{position:absolute;inset:0;pointer-events:auto;background:transparent;z-index:0}
.pb-panel{position:relative;display:flex;flex-direction:column;height:100%;pointer-events:auto;z-index:1;
  /* 面板本体带一点品牌色，和右侧页面区分开；页面本身不受影响。
     透明度只作用于背景色，文字始终不透明。 */
  background:color-mix(in srgb,
    color-mix(in srgb, var(--dsw-alias-brand-primary,var(--pb-fb-fg,#eaeaea)) 7%, var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,#1b1b20)))
    calc(var(--pb-alpha, 100) * 1%), transparent);
  border-left:1px solid color-mix(in srgb, var(--dsw-alias-brand-primary,#5b8fd6) 32%, var(--dsw-alias-border-l2,rgba(127,127,127,.3)));
  box-shadow:-10px 0 40px rgba(0,0,0,.22);backdrop-filter:blur(6px)}
.pb-grip{position:absolute;left:-3px;top:0;bottom:0;width:8px;cursor:col-resize;z-index:2}
.pb-grip:hover{background:linear-gradient(90deg,transparent,var(--dsw-alias-brand-primary,rgba(127,127,127,.5)))}

.pb-head{display:flex;align-items:center;gap:8px;padding:10px 12px 10px 14px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}
.pb-title{font-weight:600;font-size:14px;flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-dot{width:7px;height:7px;border-radius:50%;flex:none}
.pb-dot.on{background:var(--dsw-alias-state-success-primary,#3f9c5a)}
.pb-dot.off{background:var(--dsw-alias-state-error-primary,#c04a3a)}


/* 关闭提示：不再放可点的 ×，改成一句「Esc」说明。
   这台机器上 × 点了没反应（宿主浮层在冒泡阶段截断 React 合成事件），
   留一个死键比没有按钮更糟——用户会反复点、以为画板卡住了。
   Esc 走 window 捕获阶段，不受宿主干扰，是稳定的退出方式。 */
.pb-esc{flex:0 0 auto;font-size:11px;line-height:1;padding:4px 7px;border-radius:5px;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));
  color:var(--dsw-alias-label-tertiary,inherit);
  background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));
  letter-spacing:.02em;white-space:nowrap;user-select:none}

.pb-alpha{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);flex:0 0 auto;margin-left:auto}
.pb-alpha input{width:84px;accent-color:var(--dsw-alias-brand-primary,#5b8fd6)}
.pb-alpha b{font-weight:600;color:var(--dsw-alias-label-secondary,inherit);min-width:30px;text-align:right}

.pb-tabs{display:flex;gap:2px;padding:8px 12px 0;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}
.pb-tab{border:0;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);cursor:pointer;font:inherit;padding:6px 12px;border-radius:6px 6px 0 0;border-bottom:2px solid transparent}
.pb-tab[data-on="1"]{color:var(--dsw-alias-label-primary,inherit);border-bottom-color:var(--dsw-alias-brand-primary,currentColor)}
.pb-updatebar{display:flex;align-items:center;gap:6px;width:100%;padding:5px 12px;border:0;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));background:color-mix(in srgb,var(--dsw-alias-brand-primary,#5b8fd6) 10%,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:11.5px;line-height:1.5;text-align:left;cursor:pointer;flex:none}
.pb-updatebar:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#5b8fd6) 16%,transparent)}
.pb-update-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary,#5b8fd6);flex:none}

.pb-body{flex:1;min-height:0;overflow:auto;padding:12px 14px}
.pb-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
.pb-input,.pb-select{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-2,transparent);color:inherit;border-radius:6px;padding:5px 8px;font:inherit;font-size:12px;min-width:0}
.pb-input:focus,.pb-select:focus,.pb-area:focus{outline:2px solid var(--dsw-alias-border-selected,currentColor);outline-offset:-1px}
.pb-chip{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-secondary,inherit);border-radius:999px;padding:3px 10px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.pb-chip[data-on="1"]{border-color:var(--dsw-alias-brand-primary,currentColor);color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover-accent,rgba(127,127,127,.16))}
.pb-chip:disabled{opacity:.55;cursor:default}

.pb-term{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary,inherit);border-radius:6px;padding:4px 8px;font:inherit;font-size:12px;cursor:pointer;text-align:left;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-term:hover{border-color:var(--dsw-alias-brand-primary,currentColor);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.pb-term[data-risk="sensitive"]{border-style:dashed;border-color:var(--dsw-alias-state-warn-primary,#b98a2f)}
.pb-term em{font-style:normal;color:var(--dsw-alias-label-tertiary,inherit);margin-left:4px}
.pb-term em.pb-miss{font-size:10px;opacity:.7;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));border-radius:3px;padding:0 3px}
.pb-grid{display:flex;flex-wrap:wrap;gap:6px}
.pb-sec{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,inherit)}
.pb-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);line-height:1.6}
.pb-err{color:var(--dsw-alias-state-error-primary,#c04a3a);font-size:12px;line-height:1.6;word-break:break-word}

.pb-graphwrap{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:8px;background:var(--dsw-alias-bg-layer-2,transparent);padding:6px;overflow:hidden}
.pb-graph{display:block;width:100%;height:auto}
.pb-graph .pb-n{fill:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.16));stroke:var(--dsw-alias-border-l3,rgba(127,127,127,.5));stroke-width:1}
/* 四类节点 + 其他，五个不同色相。原来 model 和 out 都用 brand-primary，
   只看透明度差（22% vs 38%）；但 design-platform.css 里 brand-primary
   浅色主题是 neutral-bluish-1000（近黑）、深色主题是 neutral-bluish-50（近白），
   根本不是蓝色——两个色块实际是同一个中性灰，只是深浅略差，肉眼分不出。
   现在：model=chart-messages(蓝) / text=state-warn(橙) / sample=state-success(绿)
        out=state-done-primary(紫) / 其他=chart-system(灰)。
   五个令牌在两套主题里都有真实色值。截图实测（headless Edge 渲染 + 像素取样）
   四种底色 #fff / #f0f0f0 / #2c2c2e / #1b1b1c 下，节点填充两两最小 ΔE(CIE76)=11.7，
   图例实心色块最小 ΔE=55.5(浅)/25.1(深)。ΔE>10 即一望可辨。 */
.pb-graph .pb-n[data-k="model"]{fill:color-mix(in srgb,var(--dsw-alias-chart-messages,#4d93f8) 28%,transparent)}
.pb-graph .pb-n[data-k="text"]{fill:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b98a2f) 18%,transparent)}
.pb-graph .pb-n[data-k="sample"]{fill:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3f9c5a) 22%,transparent)}
.pb-graph .pb-n[data-k="out"]{fill:color-mix(in srgb,var(--dsw-alias-state-done-primary,#7c3aed) 32%,transparent)}
/* 无分类节点（VAEDecode 这类）。不能只靠 .pb-n 的 bg-layer-3：浅色主题里
   那一层是纯白，白底白块等于没画。用 chart-system 的浅版，跟图例第五格同源。 */
.pb-graph .pb-n[data-k=""]{fill:color-mix(in srgb,var(--dsw-alias-chart-system,#adb2b8) 30%,transparent)}
.pb-graph .pb-n.done{stroke:var(--dsw-alias-state-success-primary,#3f9c5a);stroke-width:1.4}
.pb-graph .pb-n.active{stroke:var(--dsw-alias-brand-primary,#6fa8ff);stroke-width:2.2;filter:drop-shadow(0 0 4px var(--dsw-alias-brand-primary,#6fa8ff))}
.pb-graph .pb-halo{fill:none;stroke:var(--dsw-alias-brand-primary,#6fa8ff);stroke-width:2;opacity:0}
.pb-graph .pb-halo.active{animation:pb-pulse 1.1s ease-in-out infinite}
@keyframes pb-pulse{0%{opacity:.85;stroke-width:1.4}70%{opacity:0;stroke-width:6}100%{opacity:0;stroke-width:6}}
.pb-graph .pb-t{font-size:7.5px;fill:var(--dsw-alias-label-secondary,currentColor);pointer-events:none}
.pb-graph .pb-t.active{fill:var(--dsw-alias-label-primary,currentColor);font-weight:600}
.pb-graph .pb-e{stroke:var(--dsw-alias-border-l3,rgba(127,127,127,.45));fill:none;stroke-width:1}
.pb-graph .pb-e.done{stroke:var(--dsw-alias-state-success-primary,#3f9c5a);stroke-width:1.4}

/* 图例：一行小字，说明缩略图里节点块的颜色含义。
   色块用**实心**：节点块为了压住 7.5px 标签文字必须是淡底，
   但 8px 的小色块要是也做半透明，五个之间就只剩「都挺浅」这一个印象。
   实心只用在 8×8 的色块上，不会变成横幅——色块面积比一个汉字还小。
   色相与节点填充同一组变量，主题切换时一起变；不写死 hex。 */
.pb-legend{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;margin-top:5px;font-size:10px;
  line-height:1.5;color:var(--dsw-alias-label-tertiary,inherit);opacity:.9}
.pb-legend span{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.pb-legend i{flex:0 0 auto;width:8px;height:8px;border-radius:2px;
  border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.5));
  background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.16))}
.pb-legend i[data-k="model"]{background:var(--dsw-alias-chart-messages,#4d93f8)}
.pb-legend i[data-k="text"]{background:var(--dsw-alias-state-warn-primary,#b98a2f)}
.pb-legend i[data-k="sample"]{background:var(--dsw-alias-state-success-primary,#3f9c5a)}
.pb-legend i[data-k="out"]{background:var(--dsw-alias-state-done-primary,#7c3aed)}
.pb-legend i[data-k=""]{background:var(--dsw-alias-chart-system,#adb2b8)}

.pb-prog{height:3px;border-radius:2px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.2));overflow:hidden;margin-top:6px}
.pb-prog i{display:block;height:100%;background:var(--dsw-alias-brand-primary,#5b8fd6);transition:width .35s ease}

.pb-foot{border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));padding:10px 14px 12px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,transparent) 70%,transparent)}
.pb-tagrow{display:flex;align-items:center;gap:6px;margin-bottom:4px}
.pb-tag{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);min-width:52px}
.pb-area{width:100%;box-sizing:border-box;resize:vertical;min-height:48px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,Canvas));color:inherit;border-radius:6px;padding:6px 8px;font:inherit;font-size:12px;line-height:1.55}
.pb-area.neg:disabled{opacity:.45;cursor:not-allowed}
.pb-area.neg{min-height:34px}
.pb-actions{display:flex;gap:8px;align-items:center;margin-top:10px}

.pb-stop{background:var(--dsw-alias-state-error-primary,#c04a3a);border-color:transparent;color:#fff}
.pb-stop:hover{filter:brightness(1.1)}
.pb-run{flex:1;height:36px;border:1px solid #2b5a8c;border-radius:7px;padding:0 14px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;
  background:#3a6ea5;color:#ffffff;transition:background .15s ease}
.pb-run:hover:not(:disabled){background:#335f8f}
.pb-run:disabled{opacity:.62;cursor:default}

.pb-status{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap}
.pb-notice{flex:0 1 auto;min-width:0;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-state-warn-primary,#b98a2f)}
/* 环境探测提示条：一条窄横条，收起时只占一行，不挤压下面三个页签 */
.pb-envbar{display:flex;align-items:center;gap:8px;padding:5px 12px;font-size:11.5px;line-height:1.55;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));color:var(--dsw-alias-label-secondary,inherit);flex:none}
.pb-envbar[data-open="1"]{display:block}
.pb-envbar-head{display:flex;align-items:center;gap:7px;flex:1 1 auto;min-width:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:left}
.pb-envbar-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary,rgba(127,127,127,.6))}
.pb-envbar[data-lv="error"] .pb-envbar-dot{background:var(--dsw-alias-state-error-primary,#c04a3a)}
.pb-envbar[data-lv="warn"] .pb-envbar-dot{background:var(--dsw-alias-state-warn-primary,#b98a2f)}
.pb-envbar[data-lv="info"] .pb-envbar-dot{background:var(--dsw-alias-state-success-primary,#3f9c5a)}
.pb-envbar-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-envbar[data-open="1"] .pb-envbar-text{white-space:normal;overflow:visible}
.pb-envbar-body{margin-top:6px;display:flex;flex-direction:column;gap:4px}
.pb-envbar-row{word-break:break-word}
.pb-envbar-row[data-lv="error"]{color:var(--dsw-alias-state-error-primary,#c04a3a)}
.pb-envbar-row[data-lv="warn"]{color:var(--dsw-alias-state-warn-primary,#b98a2f)}
.pb-envbar-meta{margin-top:6px;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);word-break:break-word}
.pb-envbar-actions{margin-top:6px;display:flex;gap:6px}
.pb-imgs{display:flex;flex-direction:column;gap:10px}
.pb-imgs img{width:100%;border-radius:8px;display:block;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}
.pb-num{width:88px}

/* 图片加载失败的占位块。
   出图页与实时页的图都可能 404（ComfyUI 清过 output 目录、工作流把
   filename_prefix 写进了子目录）。只留一个破图标的话，用户分不清
   「图没了」和「画板坏了」，也不知道能重试——所以要一个明确的块 + 按钮。 */
.pb-imgfail{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;
  min-height:88px;padding:14px 12px;border-radius:8px;
  border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.45));
  background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));
  color:var(--dsw-alias-label-tertiary,inherit);font-size:11.5px;text-align:center;line-height:1.6;word-break:break-all}
.pb-imgfail b{font-weight:600;color:var(--dsw-alias-label-secondary,inherit);font-size:12px}
.pb-imgretry{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));border-radius:6px;
  background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);
  font:inherit;font-size:11.5px;padding:4px 12px;cursor:pointer}
.pb-imgretry:hover{border-color:var(--dsw-alias-brand-primary,currentColor);
  background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}

/* 空态块：词库筛选无命中 / 工作流索引为空 都走这一块，
   和 .pb-hint 的区别是要能被一眼看见（它是"当前页什么都没"的唯一说明）。 */
.pb-empty{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:14px 12px;
  border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.4));border-radius:8px;
  background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05));
  color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:1.65;word-break:break-word}
.pb-empty code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;
  padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.18))}

/* 参考图 / 姿势库 */
.pb-refbox{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:8px;padding:10px;margin-bottom:12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05))}
.pb-ok{font-size:11px;color:var(--dsw-alias-state-success-primary,#3f9c5a)}

.pb-posegrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(72px,1fr));gap:6px;max-height:280px;overflow:auto;padding:2px}
.pb-posetile{padding:0;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:6px;background:var(--dsw-alias-bg-layer-1,transparent);cursor:pointer;overflow:hidden;aspect-ratio:1/1;display:block}
.pb-posetile:hover{border-color:var(--dsw-alias-brand-primary,currentColor);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary,#5b8fd6) 35%,transparent)}
.pb-posetile img{width:100%;height:100%;object-fit:cover;display:block}

/* 分组栏 / 筛选栏之间的分隔线 */
.pb-divider{height:1px;margin:2px 0 8px;background:var(--dsw-alias-border-l1,rgba(127,127,127,.28));opacity:.75}

/* 实时页 */
.pb-live{border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#5b8fd6) 40%,var(--dsw-alias-border-l2,rgba(127,127,127,.3)));border-radius:8px;padding:10px;margin-bottom:12px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#5b8fd6) 6%,transparent)}
.pb-live-kv{display:flex;gap:8px;font-size:11.5px;line-height:1.7;margin-bottom:2px}
.pb-live-kv i{flex:0 0 42px;font-style:normal;color:var(--dsw-alias-label-tertiary,inherit)}
.pb-live-kv span{flex:1 1 auto;min-width:0;word-break:break-word;color:var(--dsw-alias-label-primary,inherit)}
.pb-live-row{display:flex;align-items:center;gap:8px;padding:4px 0;font-size:11.5px}
.pb-live-thumb{width:36px;height:36px;object-fit:cover;border-radius:5px;flex:none;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3))}
.pb-live-thumb-empty{display:inline-flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12));color:var(--dsw-alias-label-tertiary,inherit)}
.pb-live-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit)}

/* 参考图槽位：一个工作流有几个 LoadImage 就几行 */
.pb-warn{font-size:11px;color:var(--dsw-alias-state-warn-primary,#b98a2f)}

/* 敏感内容适用性：等级靠左侧色条区分，不靠文字颜色（浅色主题下红字会糊） */
.pb-sens{display:block;font-size:11.5px;line-height:1.6;padding:5px 8px;margin-bottom:8px;border-radius:6px;border-left:3px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:var(--dsw-alias-label-secondary,inherit);word-break:break-word}
.pb-sens b{font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
.pb-sens-caveat{color:var(--dsw-alias-state-warn-primary,#b98a2f)}
/* 解禁 / 风格 LoRA 行：文件名走等宽（要和 ComfyUI 里的文件名逐字对照），权重走 <b>。
   沿用 .pb-empty code 的观感，但不复用它的选择器——两处语义不同，将来改一处不该牵连另一处。 */
.pb-sens code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;
  padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.18))}
.pb-sens-lora{display:block;margin-top:2px}
.pb-sens[data-lv="high"]{border-left-color:var(--dsw-alias-state-success-primary,#3f9c5a)}
.pb-sens[data-lv="mid"]{border-left-color:var(--dsw-alias-state-warn-primary,#b98a2f)}
.pb-sens[data-lv="low"]{border-left-color:var(--dsw-alias-border-l2,rgba(127,127,127,.5))}
.pb-sens[data-lv="blocked"]{border-left-color:var(--dsw-alias-state-error-primary,#c04a3a);opacity:.85}

.pb-slots{display:flex;flex-direction:column;gap:6px;margin-bottom:8px}
.pb-slot{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:7px;background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font:inherit;font-size:12px;cursor:pointer;text-align:left}
.pb-slot:hover{border-color:var(--dsw-alias-brand-primary,currentColor)}
.pb-slot[data-on="1"]{border-color:var(--dsw-alias-brand-primary,#5b8fd6);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#5b8fd6) 12%,transparent)}
.pb-slot[data-filled="1"] .pb-slot-file{color:var(--dsw-alias-label-primary,inherit)}
.pb-slot-role{flex:0 0 56px;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}
.pb-slot-thumb{width:34px;height:34px;object-fit:cover;border-radius:5px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));flex:none}
.pb-slot-empty{width:34px;height:34px;border-radius:5px;border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.4));display:flex;align-items:center;justify-content:center;font-size:10px;color:var(--dsw-alias-label-tertiary,inherit);flex:none}
.pb-slot-file{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit);font-size:11px}
.pb-slot-x{flex:none;width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center;border-radius:4px;color:var(--dsw-alias-label-tertiary,inherit);font-size:14px;line-height:1}
.pb-slot-x:hover{background:var(--dsw-alias-state-error-primary,#c04a3a);color:#fff}
`;

    /* ------------------------------------------------------------ 图标 */

    const ICON = h(
      "svg",
      { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true },
      h("rect", { x: 3, y: 4, width: 18, height: 16, rx: 3, stroke: "currentColor", strokeWidth: 1.6 }),
      h("rect", { x: 6.5, y: 8, width: 5, height: 3, rx: 1, fill: "currentColor", opacity: 0.85 }),
      h("rect", { x: 13, y: 8, width: 4.5, height: 3, rx: 1, fill: "currentColor", opacity: 0.5 }),
      h("rect", { x: 6.5, y: 13, width: 4, height: 3, rx: 1, fill: "currentColor", opacity: 0.5 }),
      h("rect", { x: 12, y: 13, width: 5.5, height: 3, rx: 1, fill: "currentColor", opacity: 0.85 }),
    );

    /* ------------------------------------------------------------ 组件 */

    // 会话头入口与新对话空态入口共用同一套开关逻辑，保证行为一致。
    function toggleBoardEntry() {
      const next = !S.open;
      set({ open: next });
      if (next && !S.library) boot();
      // 打开面板时探一次环境（跳过模型目录扫描，首屏要快）。
      // 每次打开都探：用户很可能是「刚启动了 ComfyUI 再打开面板」，
      // 缓存住上一次的「连不上」会让他以为还是坏的。
      if (next) {
        probeEnv({ skipModels: true });
        checkUpdate();
      }
    }

    function HeaderButton() {
      const s = useStore();
      return h(
        "button",
        {
          type: "button",
          className: "pb-head-btn",
          title: t("board.open"),
          "aria-label": t("board.open"),
          "aria-pressed": s.open ? "true" : "false",
          "data-on": s.open ? "1" : "0",
          onClick: toggleBoardEntry,
        },
        ICON,
      );
    }

    function HeroButton() {
      const s = useStore();
      return h(
        "button",
        {
          type: "button",
          className: "pb-hero-entry",
          title: t("board.open"),
          "aria-label": t("board.open"),
          "aria-pressed": s.open ? "true" : "false",
          "data-on": s.open ? "1" : "0",
          onClick: toggleBoardEntry,
        },
        ICON,
        h("span", null, t("board.title")),
      );
    }

    // conversation.hero.frame 是 hoc 包裹槽：ownerProps.hero=true 表示空白独立首页
    //（无会话，或空白草稿会话）；非 hero 只透传 children，children 最多渲染一次。
    function HeroFrameEntry({ hero, children }) {
      return h(React.Fragment, null, children, hero ? h(HeroButton) : null);
    }

    function TermChip({ term, group }) {
      const en = String(term.en || "").trim();
      const zh = String(term.zh || "").trim();
      return h(
        "button",
        {
          type: "button",
          className: "pb-term",
          "data-risk": term.sensitive ? "sensitive" : "neutral",
          title: [term.note, term.zh_missing ? "无中文译名" : ""].filter(Boolean).join(" · ") || displayText(term),
          onContextMenu:e=>{e.preventDefault();const id=termId(term),f=S.personal.favorites||[];remember({favorites:f.includes(id)?f.filter(k=>k!==id):[id,...f]})},
          onClick: () => appendTerm(term, group),
        },
        (S.personal.favorites||[]).includes(termId(term))?"★ "+(en||zh):en||zh,
        en && zh ? h("em", null, `(${zh})`) : null,
        en && !zh ? h("em", { className: "pb-miss" }, "EN") : null,
      );
    }

    function LibraryTab({ s }) {
      const lib = s.library || { groups: [], terms: [] };
      const groups = Array.isArray(lib.groups) ? lib.groups.slice() : [];
      const terms = Array.isArray(lib.terms) ? lib.terms : [];

      // 只保留真正有词条的分组。姿势库的 26 个分类在词库里只是骨架（0 条词），
      // 它们的图在姿势库画廊里展示，不该在这里占一排点了没反应的按钮。
      const countByGroup = new Map();
      for (const term of terms) {
        const key = term.group || "_";
        countByGroup.set(key, (countByGroup.get(key) || 0) + 1);
      }

      // 当前页签的正负向。正向页只列正向词、负向页只列负向词——
      // 混在一起会把「畸形手」放进正向框、把「微笑」放进负向框，直接毁掉出图。
      // 分组的 polarity 由 build-library.mjs 写死，缺字段时按 id/名字兜底判断。
      const polarityOfGroup = (g) => {
        if (!g) return "positive";
        if (g.polarity === "negative") return "negative";
        if (g.polarity === "positive") return "positive";
        const gid = String(g.id || "");
        if (/^negative_|^local_neg_/.test(gid) || /负向|负面/.test(String(g.name || ""))) return "negative";
        return "positive";
      };
      const curPolarity = s.target === "negative" ? "negative" : "positive";
      const inPolarity = (term) => polarityOfGroup(groupOfRaw(term.group)) === curPolarity;
      function groupOfRaw(id) {
        return groups.find((g) => g.id === id) || null;
      }

      const scopedTerms = terms.filter(inPolarity);
      const liveGroups = groups
        .filter((g) => (countByGroup.get(g.id) || 0) > 0)
        .filter((g) => polarityOfGroup(g) === curPolarity)
        .sort((a, b) => (a.order || 0) - (b.order || 0));

      const needle = s.search.trim().toLowerCase();
      const groupOf = (id) => groups.find((g) => g.id === id) || null;
      // 计数必须按当前正负向算：「常规 659」在正向页里应是正向常规词数，
      // 用全库总数会让人以为切页签丢了词。
      const sensitiveCount = scopedTerms.filter((x) => x.sensitive).length;
      const neutralCount = scopedTerms.length - sensitiveCount;

      const shown = scopedTerms.filter((term) => {
        if(s.quick&&!(s.personal[s.quick]||[]).includes(termId(term)))return false;
        if (s.group && term.group !== s.group) return false;
        if (s.risk === "sensitive" && !term.sensitive) return false;
        if (s.risk === "neutral" && term.sensitive) return false;
        if (!needle) return true;
        return `${term.en || ""} ${term.zh || ""} ${(term.tags || []).join(" ")}`.toLowerCase().includes(needle);
      });

      const byGroup = new Map();
      for (const term of shown) {
        const key = term.group || "_";
        if (!byGroup.has(key)) byGroup.set(key, []);
        byGroup.get(key).push(term);
      }
      const order = liveGroups.map((g) => g.id).filter((id) => byGroup.has(id));
      for (const key of byGroup.keys()) if (!order.includes(key)) order.push(key);
      const nameOf = (id) => {
        const g = groups.find((x) => x.id === id);
        return g ? g.name || g.nameEn || id : id === "_" ? "—" : id;
      };

      // 空态要分三种，混成一句「没有词条」会让用户去改 library.json 白忙：
      //   1. 词库真的一条都没有      → 文件没生成，去跑 build-library.mjs
      //   2. 当前正负向一条都没有    → 词全在另一侧，切页签即可
      //   3. 筛选没命中             → 给一个「清除筛选」按钮，别让人手动清三处
      if (!terms.length) {
        return h(
          "div",
          { className: "pb-empty" },
          h("span", null, t("board.empty.library")),
          // 命令用 code 包起来：这里要用户原样复制去终端跑，
          // 混在正文里选不干净，`.pb-empty code` 也顺手给了等宽字体。
          h("code", null, "node scripts/build-library.mjs"),
        );
      }
      if (!scopedTerms.length) {
        return h(
          "div",
          { className: "pb-empty" },
          h("span", null, t("board.empty.libpolarity")),
          h(
            "button",
            {
              type: "button",
              className: "pb-chip",
              onClick: () => set({ target: s.target === "negative" ? "positive" : "negative", group: "" }),
            },
            s.target === "negative" ? t("board.target.positive") : t("board.target.negative"),
          ),
        );
      }

      return h(
        "div",
        null,
        h(
          "div",
          { className: "pb-row" },
          h("input", {
            className: "pb-input",
            style: { flex: "1 1 140px" },
            placeholder: t("board.search"),
            value: s.search,
            onChange: (e) => set({ search: e.target.value }),
          }),
          h("button", {
            type: "button",
            className: "pb-chip",
            "data-on": s.target === "positive" ? "1" : "0",
            // 切正负向必须清掉分组筛选：正向页选的「发型」在负向页根本不存在，
            // 不清的话负向页会一条词都不显示，看起来像词库空了。
            onClick: () => set({ target: "positive", group: "" }),
          }, t("board.target.positive")),
          h("button", {
            type: "button",
            className: "pb-chip",
            "data-on": s.target === "negative" ? "1" : "0",
            onClick: () => set({ target: "negative", group: "" }),
          }, t("board.target.negative")),
        ),
        h("div",{className:"pb-row"},...["favorites","recent"].map((key,i)=>h("button",{key,type:"button",className:"pb-chip","data-on":s.quick===key?"1":"0",onClick:()=>set({quick:s.quick===key?"":key,group:""})},i?"最近使用":"收藏")),h("small",null,"右键词条切换收藏")),
        // 分组栏与筛选栏之间加一道分隔线，两块位置一眼能分开
        h("div", { className: "pb-divider" }),
        h(
          "div",
          { className: "pb-row" },
          h("button", { type: "button", className: "pb-chip", "data-on": s.risk ? "0" : "1", onClick: () => set({ risk: "" }) }, `${t("board.all")} ${scopedTerms.length}`),
          h("button", {
            type: "button",
            className: "pb-chip",
            "data-on": s.risk === "neutral" ? "1" : "0",
            onClick: () => set({ risk: S.risk === "neutral" ? "" : "neutral" }),
          }, `${t("board.neutral")} ${neutralCount}`),
          h("button", {
            type: "button",
            className: "pb-chip",
            "data-on": s.risk === "sensitive" ? "1" : "0",
            onClick: () => set({ risk: S.risk === "sensitive" ? "" : "sensitive" }),
          }, `${t("board.sensitive")} ${sensitiveCount}`),
          h("span", { className: "pb-hint", style: { marginLeft: "auto" } }, `${shown.length} / ${scopedTerms.length}`),
        ),
        // 敏感词的使用前提必须写在「点开敏感筛选的那一刻」，不能只藏在 README 里。
        // 新手最容易踩的坑：解锁了敏感词、随手选了个安全底座工作流，出图被过滤成
        // 一张干净的普通人像，还以为插件坏了。所以一旦筛到敏感就挂这条提示，
        // 文案点名「要配 NSFW 底座」，不给模糊说法。
        s.risk === "sensitive" && sensitiveCount > 0
          ? h("div", { className: "pb-sens", "data-lv": "mid", style: { marginTop: 8 } },
              h("span", null, t("board.sens.nsfwhint")))
          : null,
        // 第二层：当前「全部/常规/敏感」范围下再去挑具体分组。
        // 分组自己带 sensitive 标记，且词条的 sensitive 与所属分组完全一致
        // （实测 40 个分组里 19 个全敏感、21 个全常规，没有一个混合），
        // 所以这里按分组的标记过滤就够了，不用逐条判。
        h(
          "div",
          { className: "pb-row", style: { marginTop: 6 } },
          h("button", { type: "button", className: "pb-chip", "data-on": s.group ? "0" : "1", onClick: () => set({ group: "" }) }, t("board.all")),
          ...liveGroups
            .filter((g) => {
              if (!s.risk) return true;
              return Boolean(g.sensitive) === (s.risk === "sensitive");
            })
            .map((g) =>
              h("button", {
                key: g.id,
                type: "button",
                className: "pb-chip",
                "data-on": s.group === g.id ? "1" : "0",
                onClick: () => set({ group: S.group === g.id ? "" : g.id }),
              }, `${g.name || g.nameEn || g.id} ${countByGroup.get(g.id) || 0}`),
            ),
        ),
        // 筛选后无命中：必须和「词库为空」分开。
        // 词库明明有几百条，用户只看到一句「没有词条」会去翻 library.json，
        // 真正的原因只是 search/分组/敏感度三个筛选叠在一起。
        // 「清除筛选」一次把三处都清掉（分组和正负向保留——那两项是导航，不是筛选）。
        !shown.length
          ? h(
              "div",
              { className: "pb-empty" },
              h("span", null, t("board.empty.libfilter")),
              h(
                "button",
                {
                  type: "button",
                  className: "pb-chip",
                  onClick: () => set({ search: "", risk: "", group: "" }),
                },
                t("board.empty.clearfilter"),
              ),
            )
          : null,
        ...order.map((gid) =>
          h(
            "div",
            { key: gid, style: { marginBottom: 12 } },
            h("div", { className: "pb-sec" }, nameOf(gid)),
            h("div", { className: "pb-grid" }, ...byGroup.get(gid).map((term, i) =>
              // key 必须带索引兜底：词库去重后仍有 id 相同但内容不同的条目，
              // 只用 id 会碰撞，React 复用错节点导致点击/高亮错位。
              h(TermChip, { key: `${gid}-${term.id || ""}-${term.en || ""}-${i}`, term, group: groupOf(term.group) }),
            )),
          ),
        ),
      );
    }

    /* ---------------------------------------------------------- 工作流缩略图 */

    /** 节点类型 → 颜色分类；样式在 .pb-graph .pb-n[data-k]。
     *  新增/改名分类时必须同步 NodeLegend() 与 .pb-legend i[data-k]，
     *  否则缩略图会出现没人认识的颜色块。 */
    const ROLE_KIND = (type) => {
      const ty = String(type || "");
      if (/SaveImage|PreviewImage/i.test(ty)) return "out";
      if (/KSampler|Sampler|Guider|Scheduler/i.test(ty)) return "sample";
      if (/CLIPTextEncode|TextEncode|CLIPSetLastLayer|Prompt/i.test(ty)) return "text";
      if (/Loader|Checkpoint|UNET|Unet|VAE|Lora|GGUF/i.test(ty)) return "model";
      return "";
    };

    /** 按到源节点的最长路径分层，避免细长一条。 */
    function layout(nodes, edges) {
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const incoming = new Map(nodes.map((n) => [n.id, []]));
      for (const e of edges) {
        if (!byId.has(e.from_node) || !byId.has(e.to_node)) continue;
        incoming.get(e.to_node).push(e.from_node);
      }
      const depth = new Map();
      const visit = (id, guard) => {
        if (depth.has(id)) return depth.get(id);
        if (guard.has(id)) return 0;
        guard.add(id);
        const parents = incoming.get(id) || [];
        const d = parents.length ? Math.max(...parents.map((p) => visit(p, guard))) + 1 : 0;
        guard.delete(id);
        depth.set(id, d);
        return d;
      };
      nodes.forEach((n) => visit(n.id, new Set()));

      const cols = new Map();
      for (const n of nodes) {
        const d = depth.get(n.id) || 0;
        if (!cols.has(d)) cols.set(d, []);
        cols.get(d).push(n);
      }
      const NW = 104;
      const NH = 28;
      const GX = 26;
      const GY = 14;
      const pos = new Map();
      const maxRows = Math.max(...Array.from(cols.values()).map((c) => c.length));
      const totalH = maxRows * (NH + GY) - GY;
      for (const [d, list] of cols) {
        list.sort((a, b) => String(a.type).localeCompare(String(b.type)));
        list.forEach((n, i) => {
          const blockH = list.length * (NH + GY) - GY;
          const y = (totalH - blockH) / 2 + i * (NH + GY);
          pos.set(n.id, { x: d * (NW + GX), y });
        });
      }
      return { pos, NW, NH, width: (Math.max(...cols.keys()) + 1) * (NW + GX) - GX, height: totalH };
    }

    /**
     * 缩略图配色图例：一行小字，色块 + 中文短标签。
     *
     * 顺序与 ROLE_KIND 的判定顺序一致，最后一项是「其他处理」= data-k 为空的中性灰。
     * 只用 CSS 类上色（见 .pb-legend i[data-k]），这里不碰颜色值，主题切换自动跟。
     */
    const LEGEND_KEYS = ["model", "text", "sample", "out", ""];
    function NodeLegend() {
      return h(
        "div",
        { className: "pb-legend" },
        ...LEGEND_KEYS.map((k) =>
          h(
            "span",
            { key: k || "other" },
            h("i", { "data-k": k }),
            t(k === "" ? "board.legend.other" : `board.legend.${k}`),
          ),
        ),
      );
    }

    function Graph({ graph, progress }) {
      const nodes = (graph && Array.isArray(graph.nodes) ? graph.nodes : []).map((n, i) => ({
        id: String(n.id ?? i),
        type: String(n.type || n.class_type || "node"),
      }));
      const edgesRaw = (graph && (graph.edges || graph.links)) || [];
      if (!nodes.length) return null;

      const edges = edgesRaw
        .map((e) => ({ from_node: String(e.from_node ?? e.from ?? ""), to_node: String(e.to_node ?? e.to ?? "") }))
        .filter((e) => e.from_node && e.to_node);

      const { pos, NW, NH, width, height } = layout(nodes, edges);
      const activeId = progress && progress.nodeId ? String(progress.nodeId) : "";
      const doneSet = new Set(((progress && progress.doneNodes) || []).map(String));
      const pad = 10;

      return h(
        "div",
        { className: "pb-graphwrap" },
        h(
          "svg",
          {
            className: "pb-graph",
            viewBox: `${-pad} ${-pad} ${width + pad * 2} ${height + pad * 2}`,
            style: { maxHeight: 320 },
            role: "img",
          },
          ...edges.map((e, i) => {
            const a = pos.get(e.from_node);
            const b = pos.get(e.to_node);
            if (!a || !b) return null;
            const x1 = a.x + NW;
            const y1 = a.y + NH / 2;
            const x2 = b.x;
            const y2 = b.y + NH / 2;
            const mx = (x1 + x2) / 2;
            return h("path", {
              key: `e${i}`,
              className: "pb-e" + (doneSet.has(e.from_node) ? " done" : ""),
              d: `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`,
            });
          }),
          ...nodes.map((n) => {
            const p = pos.get(n.id) || { x: 0, y: 0 };
            const kind = ROLE_KIND(n.type);
            const isActive = n.id === activeId;
            const short = n.type.length > 14 ? `${n.type.slice(0, 13)}…` : n.type;
            return h(
              "g",
              { key: n.id },
              isActive ? h("rect", { className: "pb-halo active", x: p.x, y: p.y, width: NW, height: NH, rx: 5 }) : null,
              h("rect", {
                className: "pb-n" + (doneSet.has(n.id) ? " done" : "") + (isActive ? " active" : ""),
                "data-k": kind,
                x: p.x,
                y: p.y,
                width: NW,
                height: NH,
                rx: 5,
              }),
              h("text", { className: "pb-t" + (isActive ? " active" : ""), x: p.x + 6, y: p.y + NH / 2 + 3 }, short),
            );
          }),
        ),
        h(NodeLegend, null),
      );
    }

    /* ---------------------------------------------------------- 参考图 / 姿势库 */

    /**
     * 找出工作流里的参考图输入节点。
     *
     * 优先用 boot 里的 refSlots（Host 读工作流文件得到的真实默认值），
     * 那份数据带 current 字段，能判断每个槽位是脸/身体/遮罩。
     * 没有时退回扫 graph.nodes——只能拿到 id 和 type，角色一律显示「参考图」。
     */
    function refNodes(wf) {
      if (!wf) return [];
      const key = wfKey(wf);
      const fromHost = S.refSlots && S.refSlots[key];
      if (Array.isArray(fromHost) && fromHost.length) {
        const mapped = fromHost.map((n) => ({
          id: String(n.id),
          type: String(n.type || ""),
          current: String(n.current || ""),
          missing: Boolean(n.missing),
          role: roleOf(String(n.type || ""), String(n.current || "")),
        }));
        // 后端把不存在的默认文件名清空了（那些文件本机从没有），
        // roleOf 就只剩类型判据，全部退化成「参考图」。
        // 多槽位工作流里必须能区分，否则用户不知道该往哪个槽放身体、哪个放脸。
        const dup = mapped.filter((n) => n.role === "参考图");
        if (mapped.length > 1 && dup.length === mapped.length) {
          mapped.forEach((n, i) => { n.role = `${t("board.ref.slot")} ${i + 1}`; });
        }
        return mapped;
      }
      const nodes = (wf.graph && Array.isArray(wf.graph.nodes)) ? wf.graph.nodes : [];
      const out = [];
      for (const n of nodes) {
        const ty = String(n.type || n.class_type || "");
        if (!/^(LoadImage|LoadImageMask|LoadImageOutput|VHS_LoadImagePath|Image Load)$/i.test(ty)) continue;
        out.push({ id: String(n.id), type: ty, current: "", role: roleOf(ty, "") });
      }
      // 同上：回退分支拿不到文件名，多槽位时按序号命名
      if (out.length > 1 && out.every((n) => n.role === "参考图")) {
        out.forEach((n, i) => { n.role = `${t("board.ref.slot")} ${i + 1}`; });
      }
      return out;
    }

    /** 按类型与默认文件名判断这个槽位要什么图。 */
    function roleOf(type, current) {
      if (/mask/i.test(type) || /mask/i.test(current)) return "遮罩图";
      if (/face/i.test(current)) return "人脸图";
      if (/body/i.test(current)) return "身体图";
      if (/cloth/i.test(current)) return "服装图";
      if (/bg|back/i.test(current)) return "背景图";
      if (/hand/i.test(current)) return "手部图";
      if (/pose/i.test(current)) return "姿势图";
      if (/src|source/i.test(current)) return "原图";
      return "参考图";
    }

    /** 这条不可用原因是不是「只缺参考图」。缺图类原因在图位填满后就不再成立。 */
    function isRefReason(reason) {
      return /参考图|input[\\/]|image\s*=/.test(String(reason || ""));
    }

    function PosePicker({ s, onPick }) {
      const [cat, setCat] = useState("");
      const [items, setItems] = useState([]);
      const [total, setTotal] = useState(0);
      const [loading, setLoading] = useState(false);
      const [err, setErr] = useState("");
      const [page, setPage] = useState(0);
      const PAGE = 24;

      const load = useCallback(async (category, offset) => {
        setLoading(true);
        setErr("");
        try {
          const q = new URLSearchParams({ offset: String(offset), limit: String(PAGE) });
          if (category) q.set("category", category);
          const d = await api(`/prompt-board/poses?${q}`);
          setItems(d.items || []);
          setTotal(d.total || 0);
          if (d.error) setErr(String(d.error));
        } catch (e) {
          setErr(String(e.message || e));
          setItems([]);
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => { load(cat, 0); setPage(0); }, [cat, load]);

      return h(
        "div",
        null,
        h(
          "div",
          { className: "pb-row" },
          h("select", {
            className: "pb-select",
            style: { flex: "1 1 120px" },
            value: cat,
            onChange: (e) => setCat(e.target.value),
          },
            h("option", { value: "" }, t("board.pose.all")),
            ...((s.poses && s.poses.categories) || []).map((c) =>
              h("option", { key: c.id, value: c.id }, `${c.name || c.id} (${c.count || 0})`),
            ),
          ),
          h("span", { className: "pb-hint" }, `${total}`),
        ),
        err ? h("div", { className: "pb-err" }, err) : null,
        loading ? h("div", { className: "pb-hint" }, t("board.loading")) : null,
        h(
          "div",
          { className: "pb-posegrid" },
          ...items.map((it) =>
            h(
              "button",
              {
                key: it.id + it.file,
                type: "button",
                className: "pb-posetile",
                title: it.file,
                onClick: () => onPick(it),
              },
              h("img", {
                loading: "lazy",
                alt: it.file,
                src: `/prompt-board/pose-img?size=thumb&file=${encodeURIComponent(it.thumb || it.file)}`,
              }),
            ),
          ),
        ),
        total > PAGE
          ? h(
              "div",
              { className: "pb-row", style: { marginTop: 8 } },
              h("button", {
                type: "button", className: "pb-chip", disabled: page === 0,
                onClick: () => { const p = Math.max(0, page - 1); setPage(p); load(cat, p * PAGE); },
              }, t("board.prev")),
              h("span", { className: "pb-hint" }, `${page + 1} / ${Math.max(1, Math.ceil(total / PAGE))}`),
              h("button", {
                type: "button", className: "pb-chip", disabled: (page + 1) * PAGE >= total,
                onClick: () => { const p = page + 1; setPage(p); load(cat, p * PAGE); },
              }, t("board.next")),
            )
          : null,
      );
    }

    function AttachmentPicker({ s, onPick }) {
      const [items, setItems] = useState([]);
      const [err, setErr] = useState("");
      const [loading, setLoading] = useState(false);

      useEffect(() => {
        let alive = true;
        (async () => {
          setLoading(true);
          try {
            const d = await api("/prompt-board/attachments?limit=40");
            if (alive) setItems(d.items || []);
          } catch (e) {
            if (alive) setErr(String(e.message || e));
          } finally {
            if (alive) setLoading(false);
          }
        })();
        return () => { alive = false; };
      }, []);

      if (loading) return h("div", { className: "pb-hint" }, t("board.loading"));
      if (err) return h("div", { className: "pb-err" }, err);
      if (!items.length) return h("div", { className: "pb-hint" }, t("board.ref.none"));

      return h(
        "div",
        { className: "pb-posegrid" },
        ...items.map((it) =>
          h(
            "button",
            {
              key: it.sha,
              type: "button",
              className: "pb-posetile",
              title: `${it.sha.slice(0, 12)}… · ${new Date(it.mtime).toLocaleString()}`,
              onClick: () => onPick(it),
            },
            h("img", {
              loading: "lazy",
              alt: it.sha.slice(0, 8),
              src: `/prompt-board/attachment-img?sha=${encodeURIComponent(it.sha)}`,
            }),
          ),
        ),
      );
    }

    function RefPanel({ s }) {
      const wf = currentWorkflow();
      const nodes = refNodes(wf);
      const [pane, setPane] = useState("pose");
      const [busy, setBusy] = useState("");
      // 当前在给哪个槽位选图。单图工作流恒为第一个槽位的 id。
      const [slot, setSlot] = useState("");
      const activeSlot = nodes.some((n) => n.id === slot) ? slot : (nodes[0] ? nodes[0].id : "");

      const importRef = async (payload, label) => {
        setBusy(label);
        try {
          const d = await api("/prompt-board/ref-import", { method: "POST", body: payload });
          if (nodes.length <= 1) {
            set({ refImage: d.name, notice: `${t("board.ref.set")}: ${d.name}` });
          } else {
            // 双图工作流：按节点 id 分别记，提交时走 refImages
            const next = Object.assign({}, S.refImages, { [activeSlot]: d.name });
            set({ refImages: next, notice: `${t("board.ref.set")}: ${d.name}` });
          }
        } catch (e) {
          set({ error: String(e.message || e) });
        } finally {
          setBusy("");
        }
      };

      const pickFromComfy = (name) => {
        if (nodes.length <= 1) { set({ refImage: name }); return; }
        set({ refImages: Object.assign({}, S.refImages, { [activeSlot]: name }) });
      };

      const currentOf = (nodeId) =>
        nodes.length <= 1 ? s.refImage : ((s.refImages || {})[nodeId] || "");

      const allFilled = nodes.length > 0 && nodes.every((n) => Boolean(currentOf(n.id)));

      return h(
        "div",
        { className: "pb-refbox" },
        h(
          "div",
          { className: "pb-row", style: { marginBottom: 8 } },
          h("span", { className: "pb-sec", style: { margin: 0 } }, t("board.ref")),
          nodes.length
            ? h("span", { className: allFilled ? "pb-ok" : "pb-warn" },
                `${nodes.length} ${t("board.ref.slots")} · ${allFilled ? t("board.ref.ready") : t("board.ref.pending")}`)
            : h("span", { className: "pb-hint" }, t("board.ref.notneeded")),
        ),

        // 槽位列表：几个 LoadImage 就几行，分别显示用途与已选图
        nodes.length
          ? h(
              "div",
              { className: "pb-slots" },
              ...nodes.map((n) =>
                h(
                  "button",
                  {
                    key: n.id,
                    type: "button",
                    className: "pb-slot",
                    "data-on": n.id === activeSlot ? "1" : "0",
                    "data-filled": currentOf(n.id) ? "1" : "0",
                    onClick: () => setSlot(n.id),
                  },
                  h("span", { className: "pb-slot-role" }, n.role),
                  currentOf(n.id)
                    ? h("img", {
                        className: "pb-slot-thumb",
                        alt: currentOf(n.id),
                        src: `/prompt-board/ref-img?name=${encodeURIComponent(currentOf(n.id))}`,
                      })
                    : h("span", { className: "pb-slot-empty" }, t("board.ref.empty")),
                  // 工作流里烤死的默认图在本机 input 目录里不存在，
                  // 不提示的话用户以为已经配好，一点运行就是 Invalid image file
                  n.missing && !currentOf(n.id)
                    ? h("span", { className: "pb-warn", style: { fontSize: 11 } }, t("board.ref.missing"))
                    : null,
                  h("span", { className: "pb-slot-file" }, currentOf(n.id) || `节点 ${n.id}`),
                  currentOf(n.id)
                    ? h("span", {
                        className: "pb-slot-x",
                        title: t("board.clear"),
                        onClick: (e) => {
                          e.stopPropagation();
                          if (nodes.length <= 1) { set({ refImage: "" }); return; }
                          const next = Object.assign({}, S.refImages);
                          delete next[n.id];
                          set({ refImages: next });
                        },
                      }, "×")
                    : null,
                ),
              ),
            )
          : null,

        nodes.length > 1
          ? h("div", { className: "pb-hint", style: { marginBottom: 6 } },
              `${t("board.ref.editing")} ${nodes.find((n) => n.id === activeSlot)?.role || ""}`)
          : null,

        h(
          "div",
          { className: "pb-row" },
          h("button", { type: "button", className: "pb-chip", "data-on": pane === "pose" ? "1" : "0", onClick: () => setPane("pose") }, t("board.ref.pose")),
          h("button", { type: "button", className: "pb-chip", "data-on": pane === "attach" ? "1" : "0", onClick: () => setPane("attach") }, t("board.ref.attach")),
          h("button", { type: "button", className: "pb-chip", "data-on": pane === "comfy" ? "1" : "0", onClick: () => setPane("comfy") }, t("board.ref.comfy")),
          busy ? h("span", { className: "pb-hint" }, busy) : null,
        ),

        pane === "pose"
          ? h(PosePicker, {
              s,
              onPick: (it) => importRef({ source: "pose", file: it.file }, t("board.ref.importing")),
            })
          : pane === "attach"
            ? h(AttachmentPicker, {
                s,
                onPick: (it) => importRef({ source: "attachment", name: it.sha }, t("board.ref.importing")),
              })
            : h(RefList, { s, onPick: pickFromComfy }),
      );
    }

    function RefList({ s, onPick }) {
      const [items, setItems] = useState([]);
      const [err, setErr] = useState("");
      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const d = await api("/prompt-board/refs");
            if (alive) setItems(d.items || []);
          } catch (e) {
            if (alive) setErr(String(e.message || e));
          }
        })();
        return () => { alive = false; };
      }, []);
      if (err) return h("div", { className: "pb-err" }, err);
      if (!items.length) return h("div", { className: "pb-hint" }, t("board.ref.none"));
      return h(
        "div",
        { className: "pb-posegrid" },
        ...items.map((it) =>
          h(
            "button",
            { key: it.name, type: "button", className: "pb-posetile", title: it.name, onClick: () => onPick(it.name) },
            h("img", {
              loading: "lazy", alt: it.name,
              src: `/prompt-board/ref-img?name=${encodeURIComponent(it.name)}`,
            }),
          ),
        ),
      );
    }

    function WorkflowTab({ s }) {
      const wf = currentWorkflow();
      // 工作流索引为空是「环境没准备好」，不是「你筛选太严」。
      // 之前只给一句「把 JSON 放进 WF_DIRS」——但本机的真实做法是跑构建脚本，
      // 直接放 JSON 反而不会进索引（索引由 build-workflows.mjs 生成）。
      if (!s.workflows.length) {
        return h(
          "div",
          { className: "pb-empty" },
          h("span", null, t("board.empty.workflow")),
          h("span", null, t("board.empty.wfbuild")),
          h("code", null, "node scripts/build-workflows.mjs"),
        );
      }
      const pct = s.progress && typeof s.progress.percent === "number" ? s.progress.percent : 0;
      const negDisabled = negDisabledFor(wf, s.cfg);
      const meta = (s.workflowMeta && s.workflowMeta[wf && wfKey(wf)]) || null;
      const needsRef = refNodes(wf).length > 0;
      // 参考图是否都填好了：单图看 refImage，多图看每个槽位是否都有值。
      const refList = refNodes(wf);
      const refSatisfied = refList.length > 0 && refList.every((n) =>
        refList.length <= 1 ? Boolean(s.refImage) : Boolean((s.refImages || {})[n.id]),
      );

      // 隐藏判据只有一条：真的修不好。
      //   - UI 格式：只能进 ComfyUI 界面开，本面板提交不了
      //   - status=broken：缺节点类型 / 模型文件缺失 / LoRA 维度不匹配
      // 「缺参考图」不隐藏——面板里就能选图，选完即可跑。
      const usable = s.workflows.filter((w) => {
        if (w.format !== "api") return false;
        const m = s.workflowMeta && s.workflowMeta[wfKey(w)];
        if (m && m.status === "broken") return false;
        return true;
      });
      const hidden = s.workflows.length - usable.length;

      // 敏感内容适用性：来自 meta 的机检结果，不在这里二次推断。
      // 面板职责只是「把它显眼地摆出来」，让选工作流这一步就能判断这条链能不能画。
      const sens = (meta && meta.sensitivity) || null;
      const sensFilter = s.sens || "";
      const usableFiltered = sensFilter
        ? usable.filter((w) => {
            const m = (s.workflowMeta && s.workflowMeta[wfKey(w)]) || null;
            const lv = m && m.sensitivity ? m.sensitivity.level : "blocked";
            return lv === sensFilter;
          })
        : usable;
      // 兜底：当前选中的工作流必须留在选项里。
      // 否则会出现「下拉显示 A、实际运行 B」——筛选器只该缩小候选，不该让选中项凭空消失。
      const curInList = usableFiltered.some((w) => wfKey(w) === s.workflowId);
      const curWf = usable.find((w) => wfKey(w) === s.workflowId);
      const options = curInList || !curWf ? usableFiltered : [curWf, ...usableFiltered];
      const sensCount = { high: 0, mid: 0, low: 0 };
      for (const w of usable) {
        const m = (s.workflowMeta && s.workflowMeta[wfKey(w)]) || null;
        const lv = m && m.sensitivity ? m.sensitivity.level : "";
        if (lv in sensCount) sensCount[lv] += 1;
      }
      const SENS_LABEL = {
        high: t("board.sens.high"),
        mid: t("board.sens.mid"),
        low: t("board.sens.low"),
        blocked: t("board.sens.blocked"),
      };

      // 切敏感度筛选时，若当前工作流不在新集合里，必须连 workflowId 一起切走。
      // 只改筛选不改选中，会出现「下拉显示 A、按运行跑的是 B」——参数与图位全对不上。
      const pickSens = (lv) => {
        const nextFilter = S.sens === lv ? "" : lv;
        const pool = nextFilter
          ? usable.filter((w) => {
              const m = (s.workflowMeta && s.workflowMeta[wfKey(w)]) || null;
              const wlv = m && m.sensitivity ? m.sensitivity.level : "blocked";
              return wlv === nextFilter;
            })
          : usable;
        if (!pool.length) return set({ sens: nextFilter });
        // 当前选中项若不在新集合里，就一起切到新集合第一条，
        // 保证「筛选结果」与「当前工作流」永远一致。
        const stillThere = pool.some((w) => wfKey(w) === s.workflowId);
        if (stillThere) set({ sens: nextFilter });
        else set(Object.assign({}, applyDefaults(pool[0]), { sens: nextFilter, workflowId: wfKey(pool[0]), refImage: "", refImages: {} }));
      };

      return h(
        "div",
        null,
        h(
          "div",
          { className: "pb-row" },
          h("span", { className: "pb-hint" }, t("board.workflow.pick")),
          h(
            "select",
            {
              className: "pb-select",
              style: { flex: "1 1 160px" },
              value: options.some((w) => wfKey(w) === s.workflowId) ? s.workflowId : (options[0] ? wfKey(options[0]) : ""),
              onChange: (e) => {
                const id = e.target.value;
                const pick = options.find((w) => wfKey(w) === id);
                // 切换工作流必须清掉参考图：不同工作流的节点 id 完全不同，
                // 旧 refImages 里的 "10"/"12" 套到新工作流上会填错节点或静默失效。
                // 清空放在最后，避免被 applyDefaults 的结果盖掉。
                set(Object.assign({}, applyDefaults(pick), { workflowId: id, refImage: "", refImages: {} }));
              },
            },
            ...options.map((w) => {
              const m = (s.workflowMeta && s.workflowMeta[wfKey(w)]) || null;
              const tag = m && m.label ? `（${m.label}）` : "";
              const lv = m && m.sensitivity ? m.sensitivity.level : "";
              const sensTag = lv && lv !== "blocked" ? `［${SENS_LABEL[lv]}］` : "";
              // 解锁标记排在等级后面：「高」说明能不能画，后面那截说明靠什么画。
              // 只看等级时 22 条 high 长得一模一样，选哪条全靠猜。
              const loraTag = sensLoraTag(m && m.sensitivity, lv && lv !== "blocked" ? SENS_LABEL[lv] : "");
              return h("option", { key: wfKey(w), value: wfKey(w) }, `${w.name}${tag}${sensTag}${loraTag}`);
            }),
          ),
        ),
        // 敏感度筛选：一眼能看出本机有多少条链真能画敏感内容。
        // 只用「可跑」的条目计数，把 UI 格式与坏掉的那些排除在外，数字才有意义。
        h(
          "div",
          { className: "pb-row", style: { marginTop: 6 } },
          h("span", { className: "pb-hint" }, t("board.sens")),
          h("button", {
            type: "button", className: "pb-chip", "data-on": sensFilter ? "0" : "1",
            onClick: () => pickSens(""),
          }, t("board.all")),
          ...["high", "mid", "low"].filter((lv) => sensCount[lv] > 0).map((lv) =>
            h("button", {
              key: lv, type: "button", className: "pb-chip", "data-on": sensFilter === lv ? "1" : "0",
              // 再次点击取消筛选，与其他芯片行为一致
              onClick: () => pickSens(lv),
            }, `${SENS_LABEL[lv]} ${sensCount[lv]}`),
          ),
        ),
        hidden > 0
          ? h("div", { className: "pb-hint", style: { marginBottom: 8 } },
              `${t("board.hidden")} ${hidden}`)
          : null,

        meta && meta.label
          ? h("div", { className: "pb-hint", style: { marginBottom: 8 } }, `${t("board.wf.label")}${meta.label}`)
          : null,
        // 敏感适用性一行：等级 + 依据 + 前提，再往下挂解禁 / 风格 LoRA 的实测清单。
        // 依据与前提都来自机检，不给空话；LoRA 那几行是「这条链到底挂了什么、权重多少」，
        // 用户照着能去 ComfyUI 里核对，也能知道调权重要调哪个节点。
        sens
          ? h(
              "div",
              { className: "pb-sens", "data-lv": sens.level },
              h("b", null, `${t("board.sens")}${SENS_LABEL[sens.level] || sens.level}`),
              sens.why ? h("span", null, ` · ${sens.why}`) : null,
              sens.caveat ? h("span", { className: "pb-sens-caveat" }, ` · ${t("board.sens.caveat")}${sens.caveat}`) : null,
              ...sensLoraRows(sens),
            )
          : null,
        // high 级才给这条使用提示：它是 nsfw_qwen_21 专属的权重经验，
        // 挂在 low / mid 上会误导（那些链根本没挂解禁 LoRA）。
        sens && sens.level === "high" && Array.isArray(sens.unlock) && sens.unlock.length
          ? h("div", { className: "pb-sens", "data-lv": "high", style: { marginTop: -4 } },
              t("board.sens.unlockhint", {
                // 取不到文件名时给一个中性占位，别让「靠  解禁」这种空档出现。
                name: loraStem((splitLoraSpec(sens.unlock[0]) || {}).file) || "NSFW LoRA",
              }))
          : null,
        // 「不可用原因」只在该原因仍然成立时才显示。
        // 缺参考图类的原因，一旦图位都填好就不再是问题——继续挂红字会让人以为跑不了。
        meta && meta.reason && !(refSatisfied && isRefReason(meta.reason))
          ? h("div", { className: "pb-err", style: { marginBottom: 8 } }, `${t("board.wf.reason")}${meta.reason}`)
          : null,
        // 绿字只在「确实能跑」时出现。status=broken 的工作流即使图位填满也跑不了
        // （缺节点/缺模型/LoRA 维度不对），显示「可以运行」是骗人。
        refSatisfied && meta && meta.status !== "broken" && isRefReason(meta.reason)
          ? h("div", { className: "pb-ok", style: { marginBottom: 8 } }, t("board.wf.refok"))
          : null,
        meta && meta.fix && !refSatisfied
          ? h("div", { className: "pb-hint", style: { marginBottom: 8 } }, `${t("board.wf.fix")}${meta.fix}`)
          : null,
        // 工作流自带的告警：负向接反、cfg=1.0 时负向无效等。
        // 不显示的话用户填了负向以为生效，出图不受控。
        renderWfWarnings(wf && wf.warnings),

        needsRef || s.refImage ? h(RefPanel, { s }) : null,

        wf ? (
          wf.format !== "api"
            ? h("div", { className: "pb-hint" }, t("board.workflow.invalid"))
            : h(
                "div",
                null,
                h(Graph, { graph: wf.graph, progress: s.progress }),
                s.running
                  ? h("div", { className: "pb-prog" }, h("i", { style: { width: `${Math.max(3, pct)}%` } }))
                  : null,
                h(
                  "div",
                  { className: "pb-hint", style: { marginTop: 8 } },
                  `${t("board.nodes")} ${(wf.graph && wf.graph.nodes ? wf.graph.nodes.length : 0)}`,
                  wf.baseModel ? ` · ${wf.baseModel}` : "",
                  s.progress && s.progress.state === "running"
                    ? ` · ${s.progress.doneNodes ? s.progress.doneNodes.length : 0}/${(wf.graph && wf.graph.nodes ? wf.graph.nodes.length : 0)}`
                    : "",
                ),
                s.progress && s.progress.step
                  ? h("div", { className: "pb-hint" }, `${t("board.step")} ${s.progress.step}/${s.progress.total || "?"}`)
                  : null,
                negDisabled ? h("div", { className: "pb-hint" }, t("board.neg.disabled")) : null,
              )
        ) : null,
      );
    }

    /**
     * 实时页：显示 ComfyUI 当前在跑什么，不管是谁提交的。
     *
     * 数据源是 /prompt-board/live，它读 ComfyUI 的 /queue 与 /history，
     * 再用节点指纹把任务对回本地工作流名。所以 agent 直接在对话里出图时，
     * 打开面板也能看到工作流名、提示词、进度、参考图。
     */
    function LiveTab() {
      const [live, setLive] = useState(null);
      const [err, setErr] = useState("");

      useEffect(() => {
        let alive = true;
        // in-flight 保护：/live 自身要读 ComfyUI 的 queue+history，最慢可到 6 秒，
        // 而轮询间隔只有 1.5 秒。不加这个标志，慢响应时请求会叠起来，
        // 越叠越慢，最后把宿主拖住。
        let busy = false;
        const tick = async () => {
          if (busy) return;
          busy = true;
          try {
            const d = await api("/prompt-board/live");
            if (!alive) return;
            setLive(d);
            setErr("");
          } catch (e) {
            if (alive) setErr(String(e.message || e));
          } finally {
            busy = false;
          }
        };
        tick();
        const id = setInterval(tick, 1500);
        return () => { alive = false; clearInterval(id); };
      }, []);

      if (err) return h("div", { className: "pb-err" }, err);
      // 离线时不能停在「读取 ComfyUI 状态…」：/live 在 ComfyUI 没起来时
      // 每次都要等满 ComfyUI 的连接超时才回，第一拍回来之前会一直是 loading，
      // 看起来像转圈卡死。S.comfy 是 /state 给的探测结果，比 /live 先到，
      // 拿它先判一次，离线就直接给空态。
      if (!live) {
        return comfyDown()
          ? h("div", { className: "pb-empty" }, h("span", null, t("board.live.offline")), h("span", { className: "pb-hint" }, comfyDownText()))
          : h("div", { className: "pb-hint" }, t("board.live.loading"));
      }

      const cur = live.running;
      const srcTag = (src) => (src === "panel" ? t("board.live.panel") : t("board.live.agent"));

      // 名字 + 后缀：「参数已改」说明结构认出来了、只是参数不同；
      // 连结构都对不上时后端只给 family，就显示成「Krea2 turbo（外部提交）」。
      const liveNameOf = (row) => {
        if (!row) return t("board.live.unknown");
        if (row.workflow) {
          return row.workflowNote === "params"
            ? `${row.workflow}（${t("board.live.paramschanged")}）`
            : row.workflow;
        }
        if (row.workflowFamily) return `${row.workflowFamily}（${t("board.live.external")}）`;
        return t("board.live.unknown.external");
      };

      // 外部提交的参数尾巴：promptId 前 8 位 · 节点数 · steps/cfg/尺寸 · 模型名
      const extMeta = (row) => {
        const e = row && row.external;
        if (!e) return "";
        return [
          e.promptId8 || "",
          e.nodes ? `${e.nodes}${t("board.live.nodes")}` : "",
          e.steps !== null && e.steps !== undefined ? `${e.steps}步` : "",
          e.cfg !== null && e.cfg !== undefined ? `cfg ${e.cfg}` : "",
          e.width && e.height ? `${e.width}×${e.height}` : "",
          e.model || "",
        ].filter(Boolean).join(" · ");
      };

      return h(
        "div",
        null,
        cur
          ? h(
              "div",
              { className: "pb-live" },
              h("div", { className: "pb-row", style: { marginBottom: 6 } },
                h("span", { className: "pb-dot on" }),
                h("b", { style: { fontSize: 13 } }, liveNameOf(cur)),
                h("span", { className: "pb-chip", "data-on": "1", style: { marginLeft: "auto" } }, srcTag(cur.source)),
              ),
              h("div", { className: "pb-hint", style: { marginBottom: 6 } },
                `${t("board.live.queue")} ${cur.queuePosition + 1} / ${cur.queueTotal}`),
              cur.positive
                ? h("div", { className: "pb-live-kv" }, h("i", null, t("board.live.positive")), h("span", null, cur.positive))
                : null,
              cur.negative
                ? h("div", { className: "pb-live-kv" }, h("i", null, t("board.live.negative")), h("span", null, cur.negative))
                : null,
              h("div", { className: "pb-live-kv" },
                h("i", null, t("board.live.params")),
                h("span", null, [
                  cur.seed !== null ? `seed ${cur.seed}` : "",
                  cur.steps !== null ? `${cur.steps}步` : "",
                  cur.cfg !== null ? `cfg ${cur.cfg}` : "",
                  cur.width ? `${cur.width}×${cur.height}` : "",
                ].filter(Boolean).join(" · ") || "—")),
              Object.keys(cur.refImages || {}).length
                ? h("div", { className: "pb-live-kv" },
                    h("i", null, t("board.live.refs")),
                    h("span", null, Object.entries(cur.refImages).map(([id, f]) => `节点${id}=${f}`).join("  ")))
                : null,
              cur.external && extMeta(cur)
                ? h("div", { className: "pb-live-kv" },
                    h("i", null, t("board.live.external")),
                    h("span", null, extMeta(cur)))
                : null,
              cur.promptId
                ? h("div", { className: "pb-hint", style: { marginTop: 6, fontSize: 10, opacity: 0.6 } },
                    cur.external && cur.external.lora ? `${cur.promptId} · LoRA ${cur.external.lora}` : cur.promptId)
                : null,
            )
          : h("div", { className: "pb-hint", style: { marginBottom: 10 } },
              live.comfy ? t("board.live.idle") : t("board.live.offline")),

        live.waiting && live.waiting.length
          ? h(
              "div",
              { style: { marginBottom: 10 } },
              h("div", { className: "pb-sec" }, `${t("board.live.waiting")} ${live.waiting.length}`),
              ...live.waiting.map((w) =>
                h("div", { key: w.promptId, className: "pb-live-kv" },
                  h("i", null, `#${w.index}`),
                  h("span", null, [`${liveNameOf(w)} · ${srcTag(w.source)}`, extMeta(w)].filter(Boolean).join(" · "))),
              ),
            )
          : null,

        live.recent && live.recent.length
          ? h(
              "div",
              null,
              h("div", { className: "pb-sec" }, t("board.live.recent")),
              ...live.recent.map((r) =>
                h(
                  "div",
                  { key: r.promptId, className: "pb-live-row" },
                  r.images && r.images[0]
                    ? h("img", {
                        className: "pb-live-thumb",
                        alt: r.images[0].filename,
                        // subfolder 必须带上：工作流把 filename_prefix 写成
                        // "sub/xxx" 时图落在子目录里，不带就 404。
                        // ResultTab 一直是对的，这里漏了，同一张图两个页签一个能看一个不能。
                        src: `/prompt-board/img?filename=${encodeURIComponent(r.images[0].filename)}&subfolder=${encodeURIComponent(r.images[0].subfolder || "")}&type=${encodeURIComponent(r.images[0].type || "output")}`,
                      })
                    : h("span", { className: "pb-live-thumb pb-live-thumb-empty" }, r.error ? "×" : "…"),
                  h("span", { className: "pb-live-name", title: r.positive || "" },
                    [`${liveNameOf(r)} · ${srcTag(r.source)}`, extMeta(r)].filter(Boolean).join(" · ")),
                  // 名字认不出来时（指纹碰撞会返回空串）把提示词带出来，
                  // 否则一行全是「未知工作流」，看不出这是哪个任务。
                  r.positive
                    ? h("span", { className: "pb-live-name", style: { flex: "0 1 46%", opacity: .7 }, title: r.positive },
                        r.positive)
                    : null,
                ),
              ),
            )
          : null,
      );
    }

    /**
     * 出图页的兜底数据源。
     *
     * s.images 只在「本次会话里经画板提交」时才被填；agent 直接 POST 8188 出的图
     * 永远进不来，出图页就一直空白。本地无图时改读 /prompt-board/live 的 recent
     * （Host 侧已经带 images、工作流名、promptId 与 source），把最近完成的图铺出来。
     *
     * 轮询 5 秒（实时页是 1.5 秒）：这一页不是进度页，而 /live 自身要读 ComfyUI 的
     * queue+history，最慢可到 6 秒，同样的 in-flight 保护照抄一份防止请求叠罗汉。
     */
    function RecentImages() {
      const [recent, setRecent] = useState(null);
      const [err, setErr] = useState("");

      useEffect(() => {
        let alive = true;
        let busy = false;
        const tick = async () => {
          if (busy) return;
          busy = true;
          try {
            const d = await api("/prompt-board/live");
            if (!alive) return;
            setRecent(Array.isArray(d && d.recent) ? d.recent : []);
            setErr("");
          } catch (e) {
            if (alive) setErr(String((e && e.message) || e));
          } finally {
            busy = false;
          }
        };
        tick();
        const id = setInterval(tick, 5000);
        return () => { alive = false; clearInterval(id); };
      }, []);

      if (err) return h("div", { className: "pb-err" }, `${t("board.result.recentfail")}：${err}`);
      // 首轮还没回来。之前这里借用 t("board.running")（"运行中"），
      // 但此时什么都没在跑，只是请求在路上——文案和状态直接矛盾。
      if (!recent) return h("div", { className: "pb-hint" }, t("board.loading"));

      const rows = recent.filter((r) => Array.isArray(r.images) && r.images.length);
      // 两种「没有图」必须分开说，否则用户不知道该做什么：
      //   recent 里有任务但没有一张图 → 跑过，图被清盘/换过目录，重跑
      //   recent 是空数组           → 这个面板（以及 ComfyUI 历史）从没有任务
      // 注意 recent 一定是数组：上面的 tick 里 setRecent 已经用
      // Array.isArray 归一化过，所以这里不必再判类型。
      if (!rows.length) {
        const text = recent.length > 0 ? t("board.empty.result.gone") : t("board.empty.result.never");
        return h("div", { className: "pb-empty" }, h("span", null, text));
      }

      const nameOfRow = (r) => String(r.workflow || r.workflowFamily || "") || t("board.live.unknown");
      const srcTagOf = (src) => (src === "panel" ? t("board.live.panel") : t("board.live.agent"));

      return h(
        "div",
        null,
        h("div", { className: "pb-hint", style: { fontSize: 10, opacity: 0.65, marginBottom: 8 } },
          t("board.result.recent")),
        ...rows.map((r, ri) =>
          h(
            "div",
            { key: String(r.promptId || `recent${ri}`), style: { marginBottom: 14 } },
            h("div", { className: "pb-hint", style: { fontSize: 10, opacity: 0.7, marginBottom: 4 } },
              [nameOfRow(r), String(r.promptId || "").slice(0, 8), srcTagOf(r.source)].filter(Boolean).join(" · ")),
            h(
              "div",
              { className: "pb-imgs" },
              ...r.images.map((img, i) => h(RecentImage, { key: i, img, index: i })),
            ),
          ),
        ),
      );
    }

    /**
     * 带重试的图。
     *
     * recent 里的文件名是 ComfyUI history 记下的，图本身可能已被清盘或被删，
     * /prompt-board/img 就会 404；工作流把 filename_prefix 写成子目录时也会 404。
     * 直接丢个 <img> 只留一个破图标，用户分不清「图没了」和「画板坏了」，
     * 也不知道刷新一下可能就好了。所以失败时给一个占位块 + 重试按钮。
     *
     * 重试必须破缓存：同一个 URL 第二次请求会命中宿主的 no-store 之外那一层
     * （部分 webview 仍按 URL 缓存 404），加 ?r=<时间戳> 才能真的重发。
     */
    function RetryImage({ img, index, className, alt }) {
      const [failed, setFailed] = useState(false);
      const [nonce, setNonce] = useState(0);
      const label = alt || (img && img.filename) || `image ${(index || 0) + 1}`;
      const base = `/prompt-board/img?filename=${encodeURIComponent(img && img.filename ? img.filename : "")}` +
        `&subfolder=${encodeURIComponent((img && img.subfolder) || "")}` +
        `&type=${encodeURIComponent((img && img.type) || "output")}`;

      if (failed) {
        return h(
          "div",
          { className: "pb-imgfail" },
          h("b", null, t("board.img.broken")),
          h("span", null, `${t("board.result.imgfail")}：${label}`),
          h(
            "button",
            {
              type: "button",
              className: "pb-imgretry",
              onClick: () => { setFailed(false); setNonce((n) => n + 1); },
            },
            t("board.img.retry"),
          ),
        );
      }
      return h("img", {
        className,
        alt: label,
        // nonce 0 时 URL 保持原样（不打多余参数，方便对着 ComfyUI 日志排查）；
        // 重试时才追加时间戳破缓存。
        src: nonce ? `${base}&r=${Date.now()}-${nonce}` : base,
        onError: () => setFailed(true),
      });
    }

    /** 兼容旧调用点：RecentImage 现在只是 RetryImage 的薄包装。 */
    function RecentImage({ img, index }) {
      return h(RetryImage, { img, index });
    }

    function ResultTab({ s }) {
      if (s.error) return h("div", { className: "pb-err" }, `${t("board.error")}: ${s.error}`);
      if (!s.images.length) {
        if (s.running) {
          return h("div", { className: "pb-hint" },
            `${t("board.running")} ${s.elapsed}s${s.progress && s.progress.percent ? ` · ${s.progress.percent}%` : ""}`);
        }
        // 没在跑、本地也没图 → 用 ComfyUI 的最近完成兜底，别留一个纯空白页。
        return h(RecentImages, null);
      }
      return h(
        "div",
        { className: "pb-imgs" },
        ...s.images.map((img, i) => h(RetryImage, { key: i, img, index: i })),
      );
    }

    /* ---------------------------------------------------------- 面板 */

    /**
     * 关面板的唯一出口。
     *
     * 三处关闭路径（遮罩点击、Esc、HeaderButton 切换）都必须走这里，
     * 而不是各自 set({open:false})：光靠 Board 的 effect 兜底虽然也能清，
     * 但那是"下一次渲染之后"，而关面板前最后一拍还可能有回调进来；
     * 而且在 effect 里清 timer 会漏掉「面板从来没渲染过、但 pollJob 已经起来」的情况
     * （比如开了任务立刻按 Esc，React 还没 commit）。
     * 顺手把运行状态复位：面板关着时不该有"运行中"的本地态。
     */
    function closeBoard() {
      stopJobPoll();
      set({ open: false });
    }

    function Board() {
      const s = useStore();
      useStatePoller();
      useEffect(()=>{
        if(!s.open||s.booting||!s.library)return;
        let stop=false,timer;
        async function poll(){
          try{
            const checks=await api("/prompt-board/checks");
            if(stop)return;
            set({checks,workflowMeta:checks.workflowMeta});
            if(checks.pending)timer=setTimeout(poll,2000);
          }catch(e){if(!stop)set({error:e.message})}
        }
        poll();return ()=>{stop=true;clearTimeout(timer)}
      },[s.open,s.booting,s.library]);

      const dragging = useRef(null);

      /**
       * 关面板 / 卸载时掐掉 /job 轮询。
       *
       * Board 是 shell.overlay 的常驻组件（不是随 open 挂载），
       * 所以「卸载」通常等于宿主整个浮层被拆掉；两条路径都必须清：
       *   - s.open 变 false：面板关掉了，但定时器还活着，每 2 秒还在打 /job
       *   - 组件卸载：宿主刷新/切换页面
       */
      useEffect(() => {
        if (s.open) {
          // 反过来也要接上：关面板时把 timer 掐了，任务其实还在 ComfyUI 里跑。
          // 再打开面板如果不管，就变成一个永远不动的时间戳——按钮显示
          // 「运行中 12s」而 elapsed 再也不涨。所以重开时若还有活任务就续上。
          if (S.running && S.promptId && currentJobTimer === null) {
            // started 只能用"现在"近似：真实提交时刻没持久化，
            // 20 分钟看门狗从这个点重新计，最多放宽一轮，不会提前误杀。
            pollJob(S.promptId, Date.now());
          }
          return undefined;
        }
        stopJobPoll();
        return undefined;
      }, [s.open]);

      useEffect(() => () => stopJobPoll(), []);

      // readPref 在模块初始化时跑，那时还 set 不了；flag 留到这里消费。
      useEffect(() => {
        if (prefWarnPending) {
          prefWarnPending = false;
          set({ notice: t("board.pref.unavailable") });
        }
      }, []);

      useEffect(() => {
        if (!s.open) return undefined;
        const onMove = (e) => {
          if (!dragging.current) return;
          const w = Math.min(window.innerWidth - 60, Math.max(380, window.innerWidth - e.clientX));
          set({ panelWidth: Math.round(w) });
        };
        const onUp = () => {
          if (!dragging.current) return;
          dragging.current = null;
          writePref(PREF.width, S.panelWidth);
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
        };
      }, [s.open]);

      // Esc 关闭：必须挂在 window 上。浮层 div 拿不到焦点，绑在它身上的 onKeyDown 永远不触发。
      // 这是现在唯一稳定的退出方式，header 里显示「按 Esc 关闭」提示用户。
      useEffect(() => {
        if (!s.open) return undefined;
        const onKey = (e) => {
          if (e.key === "Escape" || e.key === "Esc") {
            closeBoard();
          }
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
      }, [s.open]);

      if (!s.open) return null;

      const wf = currentWorkflow();
      // 负向是否真的会生效：没有 negKey 直接不生效；cfg=1.0 时 ComfyUI 的
      // 负向分支数学上被丢弃（guidance 只作用在正向）；端口接反同理。
      // 这些后端都在 workflows.json 的 warnings 里标了，直接读。
      const wfWarn = (wf && wf.warnings) || [];
      const negDisabled = negDisabledFor(wf, s.cfg);

      return h(
        "div",
        { className: "pb-overlay", role: "presentation" },
        h("div", {
          className: "pb-mask",
          onClick: () => closeBoard(),
          title: t("board.close"),
        }),
        h(
          "section",
          {
            className: "pb-panel",
            role: "dialog",
            "aria-modal": "false",
            "aria-label": t("board.title"),
            tabIndex: -1,
            style: { width: `${s.panelWidth}px`, "--pb-alpha": s.alpha },
          },
          h("div", {
            className: "pb-grip",
            role: "separator",
            "aria-orientation": "vertical",
            title: t("board.resize"),
            onMouseDown: (e) => { e.preventDefault(); dragging.current = true; },
          }),
          h(
            "header",
            { className: "pb-head" },
            // 关闭改成文字提示，不再放可点的 ×。
            // × 在这台机器上点了没反应——React 的 onClick 走根容器冒泡合成事件，
            // 任何一个浮层插件在冒泡阶段 stopPropagation 都会把它截断；
            // 捕获阶段委托也试过，仍受宿主干扰。既然 Esc 稳定可用，
            // 就把退出方式明确成「Esc」这一句话，不再留一个点了没反应的按钮。
            h("span", { className: "pb-esc", title: t("board.escHint") }, t("board.escHint")),
            h("span", { className: "pb-title" }, t("board.title")),
            h("span", {
              className: `pb-dot ${s.comfy && s.comfy.ok ? "on" : "off"}`,
              title: s.comfy && s.comfy.ok ? t("board.comfy.online") : t("board.comfy.offline"),
            }),
            s.notice ? h("span", { className: "pb-notice", title: s.notice }, s.notice) : null,
          ),
          h(
            "nav",
            { className: "pb-tabs" },
            ...["library", "workflow", "live", "result"].map((key) =>
              h("button", {
                key,
                type: "button",
                className: "pb-tab",
                "data-on": s.tab === key ? "1" : "0",
                onClick: () => set({ tab: key }),
              }, t(`board.tab.${key}`) + (key === "result" && s.state === "done" ? ` (${s.images.length})` : "")),
            ),
          ),
          updateBar(s),
          // 环境探测提示条。
          //
          // 放在 tabs 下面而不是 head 里：head 那一条已经挤了 Esc 提示、标题、
          // 状态点、notice，再加一句「未检测到 ComfyUI，地址是…」会把标题挤没。
          // 这里单独一行，收起时只显示最高一级那条（一行截断），点开看全部。
          //
          // 为什么必须有：新用户装完插件打开面板，看到的可能是一个空词库、
          // 空工作流列表、灰掉的运行按钮。没有这条提示，他唯一的线索就是「坏了」。
          // 有了它，至少能看到「未检测到 ComfyUI（127.0.0.1:8188）」。
          envBar(s),
          h(
            "div",
            { className: "pb-body" },
            s.bootError ? h("div", { className: "pb-err" }, s.bootError) : null,
            s.library ? h(Inspector,{s}) : null,
            s.tab === "library" ? h(LibraryTab, { s }) : null,
            s.tab === "workflow" ? h(WorkflowTab, { s }) : null,
            s.tab === "live" ? h(LiveTab) : null,
            s.tab === "result" ? h(ResultTab, { s }) : null,
          ),
          h(
            "div",
            { className: "pb-foot" },
            h(
              "div",
              { className: "pb-tagrow" },
              h("span", { className: "pb-tag" }, t("board.positive")),
              h("span", { className: "pb-hint", style: { flex: 1 } }, `${s.positive.length}`),
              h("button", { type: "button", className: "pb-chip", onClick: () => clearSide("positive") }, t("board.clear")),
            ),
            h("textarea", {
              className: "pb-area",
              value: s.positive,
              spellCheck: false,
              onChange: (e) => set({ positive: e.target.value }),
            }),
            h(
              "div",
              { className: "pb-tagrow", style: { marginTop: 6 } },
              h("span", { className: "pb-tag" }, t("board.negative")),
              h("span", { className: "pb-hint", style: { flex: 1 } }, negDisabled ? t("board.neg.disabled") : `${s.negative.length}`),
              h("button", { type: "button", className: "pb-chip", onClick: () => clearSide("negative") }, t("board.clear")),
            ),
            h("textarea", {
              className: "pb-area neg",
              value: s.negative,
              spellCheck: false,
              // 负向不生效时直接禁用，避免用户以为填了就起作用。
              // 判据来自后端诊断：没有 negKey、cfg=1.0 时负向被数学丢弃、端口接反。
              disabled: Boolean(negDisabled),
              onChange: (e) => set({ negative: e.target.value }),
            }),
            h(
              "div",
              { className: "pb-row", style: { marginTop: 8, marginBottom: 0 } },
              h("label", { className: "pb-hint" }, t("board.seed")),
              h("input", { className: "pb-input pb-num", type: "text", inputMode: "numeric", value: s.seed, onChange: (e) => set({ seed: safeNum(e.target.value, S.seed) }) }),
              h("label", { className: "pb-hint" }, t("board.steps")),
              h("input", { className: "pb-input pb-num", type: "text", inputMode: "numeric", value: s.steps, onChange: (e) => set({ steps: safeNum(e.target.value, S.steps) }) }),
              h("label", { className: "pb-hint" }, t("board.cfg")),
              h("input", { className: "pb-input pb-num", type: "text", inputMode: "decimal", value: s.cfg, onChange: (e) => set({ cfg: safeNum(e.target.value, S.cfg) }) }),
            ),
            h(
              "div",
              { className: "pb-row", style: { marginTop: 6, marginBottom: 0 } },
              h("label", { className: "pb-hint" }, t("board.size")),
              h("input", { className: "pb-input pb-num", type: "text", inputMode: "numeric", value: s.width, onChange: (e) => set({ width: safeNum(e.target.value, S.width) }) }),
              h("span", { className: "pb-hint" }, "×"),
              h("input", { className: "pb-input pb-num", type: "text", inputMode: "numeric", value: s.height, onChange: (e) => set({ height: safeNum(e.target.value, S.height) }) }),
              // LoRA 强度只在工作流真的挂了 LoRA 节点时才显示。
              // 无条件显示的话，11 个没有 loraNode 的工作流上这个框改了完全没效果
              // （后端 if (entry.loraNode) 直接跳过），用户会以为调了强度。
              wf && wf.loraNode
                ? h("label", { className: "pb-hint" }, "LoRA")
                : null,
              wf && wf.loraNode
                ? h("input", { className: "pb-input pb-num", type: "text", inputMode: "decimal", value: s.lora, onChange: (e) => set({ lora: safeNum(e.target.value, S.lora) }) })
                : null,
            ),
            h(
              "div",
              { className: "pb-row", style: { marginTop: 6, marginBottom: 0 } },
              h(
                "label",
                { className: "pb-alpha", title: t("board.alpha") },
                t("board.alpha"),
                h("input", {
                  type: "range",
                  // 下限 35：再低面板底色几乎透明，背后的三栏内容会透上来跟文字打架，
                  // 读起来比「看不清面板」更糟。文字本身始终不透明，所以 35% 仍然可读。
                  min: 35,
                  max: 100,
                  value: s.alpha,
                  onChange: (e) => set({ alpha: safeNum(e.target.value, S.alpha) }),
                  onMouseUp: () => writePref(PREF.alpha, S.alpha),
                  onTouchEnd: () => writePref(PREF.alpha, S.alpha),
                }),
                h("b", null, `${s.alpha}%`),
              ),
            ),
            h(
              "div",
              { className: "pb-actions" },
              // 离线时按钮置灰而不是藏起来：藏掉的话用户找不到「运行」，
              // 会以为画板少了功能；置灰 + 下面一行原因才知道是 ComfyUI 没开。
              // 注意只禁运行，提示词框、工作流下拉、参考图全都照常可用。
              h("button", {
                type: "button",
                className: "pb-run",
                disabled: s.running || comfyDown(),
                title: comfyDown() ? comfyDownText() : t("board.run"),
                onClick: runWorkflow,
              },
                s.running ? `${t("board.running")} ${s.elapsed}s` : t("board.run")),
              // 运行中给一个真能停的按钮。
              // 没有它的话，填错步数只能等看门狗超时（20 分钟），
              // 而超时之前 GPU 一直在烧。
              s.running
                ? h("button", {
                    type: "button",
                    className: "pb-run pb-stop",
                    disabled: Boolean(s.stopping),
                    onClick: stopRun,
                  }, t("board.stop"))
                : null,
              h("span", { className: "pb-status" },
                s.comfy && s.comfy.ok ? t("board.comfy.online") : t("board.comfy.offline")),
            ),
            // 离线原因单独一行放在按钮下面。
            // 塞进 title 不够——置灰的按钮 hover 在很多 webview 里不弹 tooltip，
            // 用户只看到一个点不动的灰块，不知道去哪修。
            comfyDown()
              ? h("div", { className: "pb-warn", style: { marginTop: 6 } }, comfyDownText())
              : null,
          ),
        ),
      );
    }

    /* ------------------------------------------------------------ 主题兜底 */
    // 宿主主题令牌（--dsw-alias-*）缺失时不能掉进写死的深色：浅色主题下会冒出
    // 一块深色面板。这里读宿主实际背景/文字亮度，把 --pb-fb-bg / --pb-fb-fg
    // 写到 documentElement 上，CSS 里的兜底色一律引这两个变量；主题切换时重算。
    const PB_THEME_FALLBACK = {
      dark: { bg: "#1b1b20", fg: "#eaeaea" },
      light: { bg: "#ffffff", fg: "#1b1b1c" },
    };

    /** "rgb(r, g, b)" / "rgba(...)" → 0..255 亮度；透明或无颜色返回 null。 */
    function luminanceFromCss(str) {
      const m = String(str || "").match(/rgba?\(([^)]+)\)/i);
      if (!m) return null;
      const p = m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);
      if (p.length < 3 || p.slice(0, 3).some((x) => !Number.isFinite(x))) return null;
      const a = p.length >= 4 ? p[3] : 1;
      if (!(a > 0.25)) return null;
      return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
    }

    /** 用哨兵色探令牌是否真的解析成了颜色；令牌缺失时落到哨兵色 → 返回 ""。 */
    function probeThemeToken(token, prop) {
      const SENTINEL = "rgb(1, 2, 3)";
      try {
        const el = document.createElement("div");
        el.style.cssText = `position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;visibility:hidden;pointer-events:none;${prop}:var(${token},${SENTINEL})`;
        document.body.appendChild(el);
        const v = String(getComputedStyle(el).getPropertyValue(prop) || "");
        el.remove();
        return v.replace(/\s+/g, "").toLowerCase() === "rgb(1,2,3)" ? "" : v;
      } catch {
        return "";
      }
    }

    /** 据宿主真实观感判亮/暗：主题令牌 → 页面背景 → 文字色 → 兜底暗色。 */
    function detectHostScheme() {
      const MID = 140; // 0..255 亮度分界，之上算浅色
      try {
        let lum = luminanceFromCss(probeThemeToken("--dsw-alias-bg-layer-1", "background-color"));
        if (lum !== null) return lum >= MID ? "light" : "dark";
        lum = luminanceFromCss(probeThemeToken("--dsw-alias-label-primary", "color"));
        if (lum !== null) return lum >= MID ? "dark" : "light";
        for (const el of [document.body, document.documentElement, document.querySelector("#root")]) {
          if (!el) continue;
          lum = luminanceFromCss(getComputedStyle(el).backgroundColor);
          if (lum !== null) return lum >= MID ? "light" : "dark";
        }
        if (document.body) {
          lum = luminanceFromCss(getComputedStyle(document.body).color);
          if (lum !== null) return lum >= MID ? "dark" : "light";
        }
      } catch { /* 读不到就按暗色兜底 */ }
      return "dark";
    }

    function applyThemeFallback() {
      try {
        const fb = PB_THEME_FALLBACK[detectHostScheme()] || PB_THEME_FALLBACK.dark;
        const rootStyle = document.documentElement.style;
        rootStyle.setProperty("--pb-fb-bg", fb.bg);
        rootStyle.setProperty("--pb-fb-fg", fb.fg);
      } catch { /* 读不到样式就留给 CSS 自己的深色默认值 */ }
    }

    /* ------------------------------------------------------------ 入口 */

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), "prompt-board:dictionaries");
      t = ctx.locale.bind(NS);

      const styleTag = document.createElement("style");
      styleTag.setAttribute("data-dsh-prompt-board", "1");
      styleTag.textContent = CSS;
      document.head.append(styleTag);
      ctx.effect(() => () => styleTag.remove(), "prompt-board:styles");

      // 主题兜底：初始化 --pb-fb-*，并跟随宿主主题变化（属性/样式表/系统深浅）重算。
      ctx.effect(() => {
        const root = document.documentElement;
        let lastSig = "";
        let timer = 0;
        const refresh = () => {
          let sig;
          try {
            const rs = getComputedStyle(root);
            const bs = document.body ? getComputedStyle(document.body) : null;
            sig = [
              rs.getPropertyValue("--dsw-alias-bg-layer-1"),
              rs.getPropertyValue("--dsw-alias-label-primary"),
              // DSH 的令牌定义在 body（body[data-ds-dark-theme] 切深浅），这里一并收进签名。
              bs ? bs.getPropertyValue("--dsw-alias-bg-layer-1") : "",
              bs ? bs.getPropertyValue("--dsw-alias-label-primary") : "",
              root.className || "", root.getAttribute("data-theme") || "",
              document.body ? (document.body.className || "") : "",
              bs ? bs.backgroundColor : "", bs ? bs.color : "",
            ].join("|");
          } catch { sig = ""; }
          if (sig === lastSig && lastSig !== "") return;
          lastSig = sig;
          applyThemeFallback();
        };
        refresh();
        const schedule = () => {
          if (timer) return;
          timer = setTimeout(() => { timer = 0; refresh(); }, 60);
        };
        let mo = null;
        if (typeof MutationObserver !== "undefined") {
          mo = new MutationObserver(schedule);
          // 不设 attributeFilter：DSH 的深浅主题挂在 body 的 data-ds-dark-theme 上，
          // 皮肤也可能用任意自定义属性；html/body 属性变化本就稀少，全收即可。
          const attrs = { attributes: true };
          mo.observe(root, attrs);
          if (document.body) mo.observe(document.body, attrs);
          if (document.head) mo.observe(document.head, { childList: true });
        }
        let mq = null;
        if (typeof matchMedia === "function") {
          mq = matchMedia("(prefers-color-scheme: dark)");
          if (mq.addEventListener) mq.addEventListener("change", schedule);
        }
        // 皮肤可能只改 CSS 规则不改节点属性，MutationObserver 看不见 → 低频重查兜底。
        const poll = setInterval(refresh, 2000);
        return () => {
          if (timer) clearTimeout(timer);
          if (mo) mo.disconnect();
          if (mq && mq.removeEventListener) mq.removeEventListener("change", schedule);
          clearInterval(poll);
          root.style.removeProperty("--pb-fb-bg");
          root.style.removeProperty("--pb-fb-fg");
        };
      }, "prompt-board:theme-fallback");

      ctx.slots.inject("conversation.session.header.utilities", () =>
        ctx.slots.register(
          {
            name: "conversation.session.header.utilities",
            id: "prompt-board.toggle",
            order: 10,
            label: () => t("board.title"),
          },
          () => h(HeaderButton),
        ),
      );
      ctx.slots.inject("conversation.hero.frame", () =>
        ctx.slots.register(
          {
            name: "conversation.hero.frame",
            id: "prompt-board.hero-entry",
            order: 10,
          },
          HeroFrameEntry,
        ),
      );
      ctx.slots.inject("shell.overlay", () =>
        ctx.slots.register({ name: "shell.overlay", id: "prompt-board.panel", order: 60 }, () => h(Board)),
      );
    }

    return { inject: ["slots", "locale"], apply };
  },
});
