/**
 * dsh-prompt-board —— 提示词画板（Client 侧）
 *
 * 界面入口：
 *   - conversation.session.header.utilities → 会话标题栏右上角、… 菜单左边的图标按钮
 *   - conversation.hero.frame（hero=true）→ 新对话空态页右下角的画板入口（无会话/空白草稿会话）
 *   - shell.overlay → 点击后展开的画板浮层（帧级，不新开窗口、不新开网址）
 *   - sidebar.panellist（id prompt-board-canvas，v0.4.0）→ 左侧栏「画布」行
 *   - main（key prompt-board-canvas，v0.4.0）→ 左侧栏点开后的主区画布页面
 *     （快捷画布 / 全功能节点画布双模式；代码是本文件末尾的「画布追加区」，
 *      不改动上面任何旧画板函数、样式或注册）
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
     * NSFW 模型门控：后端 env-probe 扫模型目录后给出 nsfw 判定。
     * available === false 才代表「明确没有」；null（未探测/根目录找不到）不算没有，
     * 不能因探测失败就把敏感词禁掉。判定来源见 lib/nsfw-detect.js。
     */
    function nsfwBlockedOf(nsfw) {
      return !!(nsfw && nsfw.available === false);
    }
    function nsfwKnownOf(nsfw) {
      return !!(nsfw && (nsfw.available === true || nsfw.available === false));
    }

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
      "board.negall.hint": "一键添加：",
      "board.negall.nosfw": "全部负向词·无 NSFW",
      "board.negall.nsfw": "全部负向词·含 NSFW",
      "board.negall.nosfwTitle": "把词库里全部非敏感负向词追加进负向框（含 NSFW 的解剖/敏感词不加入）；保留已有内容，自动去重",
      "board.negall.nsfwTitle": "把词库里全部负向词（含 NSFW 的敏感解剖崩坏词）追加进负向框；保留已有内容，自动去重",
      "board.negall.added": "已加入 {n} 条负向词（候选 {total} 条）",
      "board.negall.none": "这些负向词都已在框里（候选 {total} 条）",
      "board.sensitive.off": "本机未检测到支持 NSFW 的模型（解禁 LoRA 或解禁底座），敏感词相关选项已禁用",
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
      "board.negall.hint": "Add all:",
      "board.negall.nosfw": "All negatives · no NSFW",
      "board.negall.nsfw": "All negatives · with NSFW",
      "board.negall.nosfwTitle": "Append every non-sensitive negative term from the library to the negative box (NSFW anatomy/sensitive terms excluded); existing text is kept and duplicates are skipped",
      "board.negall.nsfwTitle": "Append every negative term from the library (including sensitive NSFW anatomy terms) to the negative box; existing text is kept and duplicates are skipped",
      "board.negall.added": "Added {n} negative terms ({total} candidates)",
      "board.negall.none": "Those negative terms are already in the box ({total} candidates)",
      "board.sensitive.off": "No NSFW-capable model detected on this machine (unlock LoRA or uncensored base) — sensitive-term options are disabled",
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
      // 本机有没有 NSFW 模型（/boot 与 /env 都会带；available:false 才禁用敏感词选项）
      nsfw: null,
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
        const nsfwNow = nsfwKnownOf(d.nsfw) ? d.nsfw : S.nsfw;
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
          nsfw: nsfwNow,
          booting: false,
          versions: (d.versions || S.versions),
        };
        // 探测结果说没有 NSFW 模型时，之前残留的「敏感」筛选不能再留着
        if (nsfwBlockedOf(nsfwNow) && S.risk === "sensitive") patch.risk = "";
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
        // models=0 的探测会回 available:null（未知），不能覆盖 /boot 已经判出的结论
        const nsfwNow = nsfwKnownOf(d && d.nsfw) ? d.nsfw : S.nsfw;
        // 探测结果里的 comfy 比 boot 的 comfyAlive() 更详细（带 version/devices），
        // 但两者可能不同步；以探测为准，因为它刚刚才真的打过 /system_stats。
        const patch = {
          env: { at: d.at || Date.now(), root: d.root || null, models: d.models || null, workflows: d.workflows || null, hints },
          envLoading: false,
          envAt: d.at || Date.now(),
          nsfw: nsfwNow,
        };
        if (nsfwBlockedOf(nsfwNow) && S.risk === "sensitive") patch.risk = "";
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
      // 旧/新文案都含「负向接了单输出编码节点」「没有负向槽」两个锚点，正则无需分叉：
      //   旧：…没有负向槽，负向框填了无效（历史快照）
      //   新：…只有 1 个 CONDITIONING 输出、没有负向槽，负向不生效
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

    /**
     * 工作流告警逐条渲染成「【正常/异常/待核实】原文 + ↳ 理由」的行。
     * 旧画板 renderWfWarnings 与画布快捷面板共用这一份，避免两处口径漂移。
     */
    function renderWfWarningRows(warnings) {
      return warnings.map((w, i) => {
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
      });
    }

    /** 把工作流自带的告警逐条渲染成「【正常/异常】告警 — 理由」的形式。 */
    function renderWfWarnings(warnings) {
      if (!Array.isArray(warnings) || !warnings.length) return null;
      return h(
        "div",
        { className: "pb-warn", style: { marginBottom: 8 } },
        renderWfWarningRows(warnings)
      );
    }

    /** 列表用的紧凑版：每条告警标【等级】+原文，理由放 title；判断口径同 renderWfWarnings。 */
    function renderWfWarningInline(warnings) {
      if (!Array.isArray(warnings) || !warnings.length) return null;
      return h("span", { className: "pbx-hint" }, ...warnings.map((x, i) => {
        const v = classifyWfWarning(x);
        return h("span", {
          key: i,
          className: v.level === "error" ? "pbx-err" : v.level === "ok" ? "pbx-hint" : "pbx-warn",
          title: v.why || "",
        }, (i ? " · " : "") + `【${v.verdict}】${String(x)}`);
      }));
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

    /* PBX-NEGALL-PURE-BEGIN */
    function displayText(term) {
      const en = String(term.en || "").trim();
      const zh = String(term.zh || "").trim();
      if (en && zh) return `${en}(${zh})`;
      return en || zh;
    }

    /**
     * 负向分组一律可叠加。
     * 负向词是崩点清单（「畸形手」「多余手指」「低分辨率」……），彼此不互斥，
     * 点一个替换一个等于把用户刚填的崩点词删掉。旧词库把两个本地负向组标了
     * multi:false，导致负向页签一次只能进一个词；这里按 polarity/id/名字兜底，
     * 不依赖词库字段是否已被修正。
     */
    function isNegativeGroup(g) {
      if (!g) return false;
      if (g.polarity === "negative") return true;
      const gid = String(g.id || "");
      if (/^negative_|^local_neg_/.test(gid)) return true;
      return /负向|负面/.test(String(g.name || ""));
    }

    /**
     * 收集负向词条（供「一键添加全部负向词」使用）。
     *
     * 两档：
     *   includeSensitive=false → 只取非敏感词条/分组（无 NSFW 版）
     *   includeSensitive=true  → 取全部负向词（含 NSFW / 敏感解剖崩坏词）
     * 跨组重复的英文词只保留第一条（不同组里都有 "plastic skin" 之类），
     * 顺序沿用词库的分组顺序与组内词条顺序，拼接读起来稳定。
     */
    function collectNegativeTerms(library, includeSensitive) {
      const lib = library && typeof library === "object" ? library : {};
      const groups = Array.isArray(lib.groups) ? lib.groups : [];
      const terms = Array.isArray(lib.terms) ? lib.terms : [];
      const negGroups = groups.filter(isNegativeGroup);
      const byGroup = new Map();
      for (const t of terms) {
        if (!t || typeof t !== "object" || typeof t.en !== "string" || !t.en.trim()) continue;
        const gid = t.group || "";
        if (!byGroup.has(gid)) byGroup.set(gid, []);
        byGroup.get(gid).push(t);
      }
      const out = [];
      const seen = new Set();
      for (const g of negGroups) {
        const groupSensitive = g.sensitive === true;
        for (const t of byGroup.get(g.id) || []) {
          if (!includeSensitive && (t.sensitive === true || groupSensitive)) continue;
          const en = String(t.en || "").trim();
          const key = en.toLowerCase();
          if (!key || seen.has(key)) continue;
          seen.add(key);
          out.push({ en, key, text: displayText(t) });
        }
      }
      return out;
    }

    /**
     * 把全部负向词追加进已有的负向提示词文本：保留原有内容、跳过已在框里的词、
     * 不覆盖用户手工写的负向词。返回 { text, added, total }。
     */
    function appendNegativeAll(existing, library, includeSensitive) {
      const picked = collectNegativeTerms(library, includeSensitive);
      const cur = String(existing || "");
      const curLower = cur.toLowerCase();
      const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // 按英文词的词边界判断是否已在框里。不能按逗号切分：词条本身就带逗号
      // （例如 "toy merging with labia, glass-like dildo, ..."），切了永远判重失败。
      // 词边界同时避免 "ass" 命中 "glasses" 这类子串误判。
      const has = (en) => new RegExp(`(^|[^a-z0-9])${escRe(en.toLowerCase())}([^a-z0-9]|$)`, "i").test(curLower);
      const add = picked.filter((t) => !has(t.en));
      const base = cur.trim() ? cur.replace(/[\s,，]+$/, "") : "";
      const joined = add.map((t) => t.text).join(", ");
      return {
        text: base ? (joined ? `${base}, ${joined}` : base) : joined,
        added: add.length,
        total: picked.length,
      };
    }
    /* PBX-NEGALL-PURE-END */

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
      // 双保险：按钮已 disabled，这里再挡一次（键盘/脚本触发也不该把敏感词塞进提示词）
      if (term && (term.sensitive === true || (group && group.sensitive === true)) && nsfwBlockedOf(S.nsfw)) {
        set({ notice: t("board.sensitive.off") });
        return;
      }
      remember({recent:[termId(term),...(S.personal.recent||[]).filter(k=>k!==termId(term))].slice(0,40)});
      const box = S.target === "negative" ? "negative" : "positive";
      const text = displayText(term);
      const join = (group && group.join) || ", ";
      const single = group && group.multi === false && !isNegativeGroup(group);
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

    /** 旧画板负向框：一键追加全部负向词（false=无 NSFW，true=含 NSFW）。 */
    function addAllNegatives(includeSensitive) {
      if (includeSensitive && nsfwBlockedOf(S.nsfw)) {
        set({ notice: t("board.sensitive.off") });
        return;
      }
      const res = appendNegativeAll(S.negative, S.library, includeSensitive);
      if (!res.added) {
        set({ notice: t("board.negall.none", { total: res.total }) });
        return;
      }
      set({
        negative: res.text,
        notice: t("board.negall.added", { n: res.added, total: res.total }),
      });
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
.pb-term:disabled{opacity:.45;cursor:not-allowed}
.pb-term:disabled:hover{border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:transparent}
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

    function TermChip({ term, group, blocked }) {
      const en = String(term.en || "").trim();
      const zh = String(term.zh || "").trim();
      return h(
        "button",
        {
          type: "button",
          className: "pb-term",
          "data-risk": term.sensitive ? "sensitive" : "neutral",
          disabled: !!blocked,
          title: blocked
            ? t("board.sensitive.off")
            : ([term.note, term.zh_missing ? "无中文译名" : ""].filter(Boolean).join(" · ") || displayText(term)),
          onContextMenu:e=>{e.preventDefault();const id=termId(term),f=S.personal.favorites||[];remember({favorites:f.includes(id)?f.filter(k=>k!==id):[id,...f]})},
          onClick: () => { if (!blocked) appendTerm(term, group); },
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
      const nsfwOff = nsfwBlockedOf(s.nsfw);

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
      // 无 NSFW 模型时敏感筛选禁用；若筛选已停在敏感范围（后台探测晚于点击），
      // 立刻退回「全部」，避免继续停在敏感列表里。
      const effRisk = nsfwOff && s.risk === "sensitive" ? "" : s.risk;
      const effGroup = nsfwOff && (groupOfRaw(s.group) || {}).sensitive ? "" : s.group;

      const shown = scopedTerms.filter((term) => {
        if(s.quick&&!(s.personal[s.quick]||[]).includes(termId(term)))return false;
        if (effGroup && term.group !== effGroup) return false;
        if (effRisk === "sensitive" && !term.sensitive) return false;
        if (effRisk === "neutral" && term.sensitive) return false;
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
          h("button", { type: "button", className: "pb-chip", "data-on": effRisk ? "0" : "1", onClick: () => set({ risk: "" }) }, `${t("board.all")} ${scopedTerms.length}`),
          h("button", {
            type: "button",
            className: "pb-chip",
            "data-on": effRisk === "neutral" ? "1" : "0",
            onClick: () => set({ risk: effRisk === "neutral" ? "" : "neutral" }),
          }, `${t("board.neutral")} ${neutralCount}`),
          h("button", {
            type: "button",
            className: "pb-chip",
            "data-on": effRisk === "sensitive" ? "1" : "0",
            disabled: nsfwOff,
            title: nsfwOff ? t("board.sensitive.off") : "",
            onClick: () => { if (nsfwOff) return; set({ risk: effRisk === "sensitive" ? "" : "sensitive" }); },
          }, `${t("board.sensitive")} ${sensitiveCount}`),
          h("span", { className: "pb-hint", style: { marginLeft: "auto" } }, `${shown.length} / ${scopedTerms.length}`),
        ),
        nsfwOff ? h("div", { className: "pb-hint", style: { marginBottom: 6 } }, t("board.sensitive.off")) : null,
        // 敏感词的使用前提必须写在「点开敏感筛选的那一刻」，不能只藏在 README 里。
        // 新手最容易踩的坑：解锁了敏感词、随手选了个安全底座工作流，出图被过滤成
        // 一张干净的普通人像，还以为插件坏了。所以一旦筛到敏感就挂这条提示，
        // 文案点名「要配 NSFW 底座」，不给模糊说法。
        effRisk === "sensitive" && sensitiveCount > 0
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
          h("button", { type: "button", className: "pb-chip", "data-on": effGroup ? "0" : "1", onClick: () => set({ group: "" }) }, t("board.all")),
          ...liveGroups
            .filter((g) => {
              if (!effRisk) return true;
              return Boolean(g.sensitive) === (effRisk === "sensitive");
            })
            .map((g) =>
              h("button", {
                key: g.id,
                type: "button",
                className: "pb-chip",
                "data-on": effGroup === g.id ? "1" : "0",
                disabled: nsfwOff && Boolean(g.sensitive),
                title: nsfwOff && g.sensitive ? t("board.sensitive.off") : "",
                onClick: () => {
                  if (nsfwOff && g.sensitive) return;
                  set({ group: effGroup === g.id ? "" : g.id });
                },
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
              h(TermChip, {
                key: `${gid}-${term.id || ""}-${term.en || ""}-${i}`,
                term,
                group: groupOf(term.group),
                blocked: nsfwOff && (term.sensitive === true || Boolean((groupOf(term.group) || {}).sensitive)),
              }),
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
      const nsfwOff = nsfwBlockedOf(s.nsfw);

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
            // 负向框自带「一键添加全部负向词」：分无 NSFW / 含 NSFW 两档。
            // 只追加、不覆盖现有内容；已在框里的词自动跳过。
            h(
              "div",
              { className: "pb-row", style: { marginBottom: 4 } },
              h("span", { className: "pb-hint" }, t("board.negall.hint")),
              h("button", {
                type: "button",
                className: "pb-chip",
                disabled: Boolean(negDisabled) || !s.library,
                title: t("board.negall.nosfwTitle"),
                onClick: () => addAllNegatives(false),
              }, t("board.negall.nosfw")),
              h("button", {
                type: "button",
                className: "pb-chip",
                disabled: Boolean(negDisabled) || !s.library || nsfwOff,
                title: nsfwOff ? t("board.sensitive.off") : t("board.negall.nsfwTitle"),
                onClick: () => { if (!nsfwOff) addAllNegatives(true); },
              }, t("board.negall.nsfw")),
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

    /* ============================================================
     * 画布（Canvas）· 追加区
     *
     * 全部是追加的新代码：不改动旧画板任何函数 / 样式 / 状态 / 注册。
     *   - 快捷画布（五类固定卡片）+ 全功能节点画布（自由增删节点/连线/改参）
     *   - 共用底模/LoRA 清单、词库、队列、运行/取消、结果预览
     *   - 样式全部 pbx- 前缀；文案走 CANVAS_NS（canvas.*）；错误码走 CANVAS_ERR_TEXT
     * ============================================================ */

    const CANVAS_NS = "prompt-canvas";
    /** 从左侧节点库拖节点到画布的 dataTransfer 类型（同时写 text/plain 兜底）。 */
    const CANVAS_DRAG_MIME = "application/x-pbx-node";
    let tc = (key) => key;

    /**
     * 画布用的后端错误码 → 中文/英文文案。
     * Host 的画布路由失败响应是 { ok:false, code, error }（4xx/5xx 或 200+ok:false），
     * 客户端只认 code；未知码退回 data.error，再退回 HTTP <status>。
     */
    const CANVAS_ERR_TEXT = {
      network: [
        "连不上宿主（DSH 可能正在重启或被关掉），稍后重试",
        "Cannot reach the host (DSH may be restarting or closed) — try again later",
      ],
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
        "ComfyUI 拒绝了这次提交：通常是模型或 LoRA 文件缺失、节点类型没装",
        "ComfyUI rejected this submission — usually a missing model/LoRA file or node type",
      ],
      comfy_no_prompt_id: [
        "ComfyUI 收下了请求却没返回 prompt_id，这次任务跟不了进度；去 ComfyUI 界面确认它有没有真的在跑",
        "ComfyUI accepted the request but returned no prompt_id, so progress cannot be tracked; check its queue view",
      ],
      missing_canvas_state: [
        "缺少画布状态（state），没法生成工作流",
        "Missing canvas state — the workflow cannot be built",
      ],
      unknown_template: [
        "找不到模板：{name}。刷新模型清单后重选",
        "Unknown template: {name}. Refresh the model list and pick again",
      ],
      starter_unavailable: [
        "还没有可用的启动工作流模板：模型清单或模板目录是空的",
        "No starter workflow is available — the model catalog or template list is empty",
      ],
      unknown_base_model: [
        "找不到底模模型：{name}。在「底模」面板重选，或点刷新",
        "Unknown base model: {name}. Pick another in the Base panel, or refresh",
      ],
      missing_graph: [
        "缺少节点图（graph）",
        "Missing graph",
      ],
      empty_graph: [
        "节点图是空的：先加节点或载入工作流",
        "The graph is empty — add a node or load a workflow first",
      ],
      convert_failed: [
        "节点图转成 ComfyUI API 失败：检查未知节点、缺失连线或节点库版本",
        "Could not convert the graph into a ComfyUI API prompt — check for unknown nodes or missing links",
      ],
      queue_full: [
        "用户队列已满，等正在跑的任务结束后再提交",
        "The user queue is full — wait for running jobs to finish, then submit again",
      ],
      missing_job_id: [
        "缺少任务 id（jobId）",
        "Missing job id",
      ],
      unknown_job: [
        "找不到这个任务：它可能已经结束或被清理了",
        "Unknown job — it may have finished or been cleaned up",
      ],
      cancel_unsupported: [
        "这个任务取消不了：它可能已经开始在 ComfyUI 里运行；去 ComfyUI 界面手动停",
        "This job cannot be canceled — it may already be running in ComfyUI; stop it in the ComfyUI UI",
      ],
      bad_source: [
        "任务来源参数不对（source 只能是 user 或 agent）",
        "Bad job source (source must be user or agent)",
      ],
      workflow_not_found: [
        "找不到工作流：{name}",
        "Workflow not found: {name}",
      ],
      workflow_file_missing: [
        "工作流文件不在了：{path}",
        "Workflow file is missing: {path}",
      ],
      missing_workflow_id: [
        "缺少工作流 id",
        "Missing workflow id",
      ],
      workflow_disabled: [
        "这个工作流已被标注失效：{name}。到工作流目录确认文件还在，或重新扫描后再试",
        "This workflow is marked disabled: {name}. Check the file in the workflow folder or rescan and try again",
      ],
      workflow_ui_format: [
        "这个工作流是 UI 格式（含界面节点），画布只能跑 API 格式；请先在 ComfyUI 里导出 API JSON，或换一条 API 格式的工作流",
        "This workflow uses UI format (contains UI-only nodes), but the canvas can only run API-format workflows — export an API JSON in ComfyUI or pick an API workflow",
      ],
      internal_error: [
        "宿主内部出错，看 dsh 日志里 prompt-board 那几行",
        "The host hit an internal error — check the prompt-board lines in the dsh log",
      ],
      body_too_large: [
        "请求体太大（节点图或状态过大）",
        "Request body too large (graph or state is too big)",
      ],
      invalid_json: [
        "请求体不是合法 JSON",
        "Request body is not valid JSON",
      ],
      // 后端 replyBodyError / sameOriginAllowed 的 code（PRC-000002 判据2：按 code 全覆盖）
      bad_json: [
        "请求体不是合法 JSON",
        "Request body is not valid JSON",
      ],
      body_aborted: [
        "请求体传输中断，重新提交一次",
        "Request body transfer was interrupted — please retry",
      ],
      bad_body: [
        "请求体格式不对",
        "Malformed request body",
      ],
      cross_origin: [
        "跨站请求被拒绝，请从画板页面内操作",
        "Cross-origin request blocked — use the board page",
      ],
      bad_origin: [
        "请求来源无法识别，请从画板页面内操作",
        "Unrecognized request origin — use the board page",
      ],
      not_found: [
        "接口不存在：宿主版本可能太旧，还没挂载画布路由",
        "Endpoint not found — the host may be too old and lack the canvas routes",
      ],
      method_not_allowed: [
        "请求方法不对",
        "Method not allowed",
      ],
      bad_request: [
        "请求参数不对",
        "Bad request",
      ],
      // 模板层预留 code（当前不可达，防御性覆盖，避免模板以后抛出时冒英文原文）
      invalid_state: [
        "画布状态不合法",
        "Invalid canvas state",
      ],
      unknown_family: [
        "未知的底座家族",
        "Unknown base-model family",
      ],
      unknown_lora: [
        "未知的 LoRA",
        "Unknown LoRA",
      ],
      workflow_path_forbidden: [
        "工作流路径不在允许目录内",
        "Workflow path is outside the allowed directories",
      ],
      invalid_loras: [
        "LoRA 列表不合法",
        "Invalid LoRA list",
      ],
      lora_not_found: [
        "找不到 LoRA 文件：{name}",
        "LoRA file not found: {name}",
      ],
      unknown_model: [
        "未知模型：{name}",
        "Unknown model: {name}",
      ],
      no_workflows: [
        "工作流索引是空的",
        "The workflow index is empty",
      ],
      bad_mode: [
        "mode 只能是 quick 或 full",
        "mode must be quick or full",
      ],
      bad_state: [
        "画布状态格式异常，没法生成工作流",
        "Canvas state is malformed and cannot build a workflow",
      ],
      models_failed: [
        "读取模型清单失败。确认 ComfyUI 在跑，或稍后点刷新重试",
        "Failed to load the model list — check ComfyUI is running, or refresh again later",
      ],
      object_info_failed: [
        "读取节点库（/object_info）失败。确认 ComfyUI 在跑，或稍后重试",
        "Failed to load the node library (/object_info) — check ComfyUI is running and retry",
      ],
      template_failed: [
        "画布模板生成工作流失败。看 dsh 日志里 prompt-board 那几行",
        "The canvas template failed to build the workflow — check the prompt-board lines in the dsh log",
      ],
      enqueue_failed: [
        "任务入队失败。看 dsh 日志里 prompt-board 那几行",
        "Failed to enqueue the job — check the prompt-board lines in the dsh log",
      ],
      cancel_failed: [
        "取消失败。任务可能还在跑，去 ComfyUI 界面看一眼",
        "Cancel failed — the job may still be running; check the ComfyUI UI",
      ],
      not_running: [
        "任务已经不在运行中了（可能刚完成或被取消）",
        "The job is no longer running (it may have just finished or been canceled)",
      ],
      workflow_parse_failed: [
        "工作流文件解析失败：文件不是合法 JSON",
        "Workflow file parse failed — not valid JSON",
      ],
      workflow_invalid_shape: [
        "工作流 JSON 顶层必须是对象",
        "Workflow JSON must be an object at the top level",
      ],
      workflow_empty: [
        "工作流没有任何节点",
        "The workflow has no nodes",
      ],
      client_timeout: [
        "请求超时，宿主可能正忙；稍等再试一次",
        "Request timed out — the host may be busy; retry in a moment",
      ],
    };

    /** 平面 key 字典（与旧 ZH/EN 同风格）；[key, zh, en] 三元组生成两份字典，避免手抄漂移。 */
    const CANVAS_TEXT = [
      ["nav", "画布", "Canvas"],
      ["title", "画布", "Canvas"],
      ["mode.quick", "快捷画布", "Quick canvas"],
      ["mode.full", "全功能画布", "Full canvas"],
      ["side.toggle", "面板", "Panel"],
      ["side.toggleTitle", "显示 / 隐藏右侧面板（节点 / 工作流 / 词库 / 资产）", "Show / hide the right panel (nodes / workflows / library / assets)"],
      ["side.close", "收起面板", "Hide panel"],
      ["run", "运行", "Run"],
      ["running", "提交中…", "Submitting…"],
      ["stop", "停止", "Stop"],
      ["cancel", "取消", "Cancel"],
      ["cancel.ok", "已取消", "Canceled"],
      ["cancel.fail", "取消失败：", "Cancel failed: "],
      ["refresh", "刷新", "Refresh"],
      ["retry", "重试", "Retry"],
      ["loading", "加载中…", "Loading…"],
      ["open.comfy", "在 ComfyUI 打开", "Open in ComfyUI"],
      ["comfy.ok", "ComfyUI 已连接", "ComfyUI connected"],
      ["comfy.offline", "ComfyUI 未连接", "ComfyUI offline"],
      ["comfy.offline.models", "ComfyUI 未连接（显示上次缓存清单）", "ComfyUI offline (showing cached list)"],
      ["comfy.checking", "正在检查 ComfyUI…", "Checking ComfyUI…"],
      ["comfy.auto", "端口自动发现", "port auto-detected"],
      ["boot.fail", "画布启动信息读取失败：", "Failed to read canvas boot info: "],
      ["models.loading", "正在读取模型清单…", "Loading model list…"],
      ["models.err", "模型清单读取失败：", "Failed to load model list: "],
      ["source.live", "实时", "live"],
      ["source.cache", "缓存", "cache"],
      ["source.seed", "种子清单", "seed"],
      ["fetched", "更新于", "updated"],
      ["tab.base", "底模", "Base"],
      ["tab.lora", "LoRA", "LoRA"],
      ["tab.library", "词库", "Terms"],
      ["tab.nodes", "节点库", "Nodes"],
      ["tab.workflows", "已存工作流", "Workflows"],
      ["tab.assets", "资产", "Assets"],
      ["assets.title", "资产工作栏", "Asset workbar"],
      ["assets.hint", "最近完成的出图（含画布、旧画板与外部任务），点开看大图", "Recently finished images (canvas, board and external jobs); click to view full size"],
      ["assets.loading", "读取出图记录…", "Loading image history…"],
      ["assets.empty", "还没有出图记录。跑一次画布或画板任务后，图会出现在这里", "No images yet. Run a canvas or board job and images will appear here"],
      ["assets.reload", "刷新", "Reload"],
      ["assets.err", "出图记录读取失败：", "Failed to load image history: "],
      ["assets.source.panel", "画板", "Board"],
      ["assets.source.external", "外部", "External"],
      ["assets.source.user", "我的", "Mine"],
      ["assets.source.agent", "Agent", "Agent"],
      ["assets.count", "张图", "images"],
      ["assets.filter.all", "全部", "All"],
      ["assets.filterEmpty", "这个来源下没有图", "No images from this source"],
      ["assets.useRef", "用作参考图", "Use as ref"],
      ["assets.download", "下载", "Download"],
      ["assets.needFull", "请先在全功能画布放一个 LoadImage 节点", "Place a LoadImage node in the Full canvas first"],
      ["assets.refSet", "已填入参考图：", "Reference image set: "],
      ["assets.refImporting", "正在把出图导入为参考图…", "Importing the output image as a reference…"],
      ["assets.refFail", "用作参考图失败：", "Failed to use as reference: "],
      ["assets.open", "在 ComfyUI 打开", "Open in ComfyUI"],
      ["base.family", "底模家族", "Model family"],
      ["base.none", "没有可用的底模家族（模型清单是空的）", "No model families available (empty model list)"],
      ["base.hint", "点家族切换模板与默认参数；点模型切换文件", "Click a family to switch templates and defaults; click a model to switch files"],
      ["base.template", "模板", "Template"],
      ["base.model", "模型文件", "Model file"],
      ["base.loader", "加载器", "Loader"],
      ["base.pickFamily", "切换到这个底模家族", "Switch to this family"],
      ["base.unavailable", "未找到", "missing"],
      ["base.current", "当前", "current"],
      ["base.missing", "文件缺失", "missing"],
      ["base.unknown", "未知", "unknown"],
      ["tpl.noneg", "无负向", "no negative"],
      ["tpl.negativeHint", "当前模板未接入负向词", "This template has no negative prompt input"],
      ["prompt.pos", "正向提示词", "Positive prompt"],
      ["prompt.neg", "负向提示词", "Negative prompt"],
      ["prompt.clear", "清空", "Clear"],
      ["prompt.target", "词库追加到", "Append terms to"],
      ["prompt.focusPos", "正向", "positive"],
      ["prompt.focusNeg", "负向", "negative"],
      ["prompt.posPh", "写下画面内容…", "Describe the image…"],
      ["prompt.negPh", "不想出现的内容…（可留空）", "What to avoid… (optional)"],
      ["prompt.current", "当前", "current"],
      ["lora.title", "LoRA", "LoRA"],
      ["lora.add", "+ 添加 LoRA", "+ Add LoRA"],
      ["lora.none", "尚未添加 LoRA；在右侧「LoRA」面板点选添加", "No LoRA yet — pick some in the LoRA panel on the right"],
      ["lora.weight", "权重", "Weight"],
      ["lora.remove", "移除", "Remove"],
      ["lora.onlyFamily", "仅当前家族", "Current family"],
      ["lora.all", "全部", "All"],
      ["lora.search", "搜索 LoRA", "Search LoRA"],
      ["lora.empty", "没有匹配的 LoRA", "No matching LoRA"],
      ["lora.compat.ok", "兼容", "compatible"],
      ["lora.compat.unknown", "待确认", "unverified"],
      ["lora.selected", "已选", "selected"],
      ["lora.listCount", "列表", "listed"],
      ["lora.unknownFam", "未归类", "unclassified"],
      ["sampler.title", "采样", "Sampler"],
      ["sampler.width", "宽", "Width"],
      ["sampler.height", "高", "Height"],
      ["sampler.steps", "步数", "Steps"],
      ["sampler.cfg", "CFG", "CFG"],
      ["sampler.seed", "种子", "Seed"],
      ["sampler.denoise", "降噪", "Denoise"],
      ["sampler.sampler", "采样器", "Sampler"],
      ["sampler.scheduler", "调度器", "Scheduler"],
      ["sampler.rand", "设为每次随机（-1）", "Randomize each run (-1)"],
      ["sampler.presets", "尺寸预设", "Size presets"],
      ["output.title", "输出", "Output"],
      ["output.prefix", "文件名前缀", "Filename prefix"],
      ["output.none", "还没有输出。填好提示词点「运行」。", "No output yet. Write a prompt and press Run."],
      ["output.running", "运行中", "running"],
      ["output.done", "完成", "done"],
      ["output.error", "失败", "error"],
      ["output.canceled", "已取消", "canceled"],
      ["output.lost", "任务丢失", "lost"],
      ["output.queued", "排队中", "queued"],
      ["output.noimgs", "这个任务没有返回任何输出", "This job returned no output"],
      ["output.latest", "最近任务", "Latest job"],
      ["output.thisRun", "本次运行", "this run"],
      ["output.imgs", "个输出", "output(s)"],
      ["output.media", "个输出", "output(s)"],
      ["output.big", "大图", "full size"],
      ["media.image", "图片", "Image"],
      ["media.gone", "图已不在", "Image unavailable"],
      ["media.video", "视频", "Video"],
      ["media.audio", "音频", "Audio"],
      ["media.model3d", "3D 模型", "3D model"],
      ["media.preview", "预览", "Preview"],
      ["media.previewTitle", "3D 预览", "3D preview"],
      ["media.close", "关闭", "Close"],
      ["media.download", "下载", "Download"],
      ["media.loading", "正在加载模型…", "Loading model…"],
      ["media.parseFail", "模型解析失败，无法预览", "Could not parse this model — preview unavailable"],
      ["media.unsupported", "暂不支持预览（仅支持 .glb 格式）", "Preview not available yet (only .glb is supported)"],
      ["media.unsupportedShort", "暂不支持预览", "No preview"],
      ["media.noGL", "当前环境不支持 WebGL，无法预览 3D 模型", "WebGL is unavailable — cannot preview 3D models"],
      ["media.modelHint", "按住拖动旋转 · 滚轮缩放", "Drag to rotate · wheel to zoom"],
      ["ref.upload", "上传", "Upload"],
      ["ref.uploadHint", "选一张本地图片上传到 ComfyUI 输入目录，并填进这个 LoadImage 节点", "Upload a local image into the ComfyUI input directory and set it on this LoadImage node"],
      ["ref.uploading", "上传中…", "Uploading…"],
      ["ref.uploaded", "已上传并填入：", "Uploaded and set: "],
      ["ref.uploadFail", "上传失败：", "Upload failed: "],
      ["ref.notImage", "只支持 png / jpg / webp 图片", "Only png / jpg / webp images are supported"],
      ["ref.tooLarge", "图片太大（上限 32 MB）", "Image is too large (32 MB limit)"],
      ["ref.pickTitle", "选择要上传的图片", "Choose an image to upload"],
      ["ref.listFail", "读取输入目录失败：", "Failed to read the input directory: "],
      ["ref.pick", "选图", "Pick"],
      ["ref.pickHint", "从姿势库、对话里的图或 ComfyUI 输入目录里选一张图", "Pick an image from the pose library, chat images, or the ComfyUI input directory"],
      ["ref.pickerTitle", "选参考图", "Pick a reference image"],
      ["ref.pickerEmpty", "输入目录里没有图片", "No images in the input directory"],
      ["ref.pickerLoading", "读取输入目录…", "Reading input directory…"],
      ["ref.pickerTotal", "共 ", "total "],
      ["ref.pickerUse", "用这张", "Use this"],
      ["ref.pickerRefresh", "重新读取", "Reload"],
      ["ref.src.pose", "姿势库", "Pose library"],
      ["ref.src.attach", "对话里的图", "From chat"],
      ["ref.src.comfy", "ComfyUI 已有", "In ComfyUI"],
      ["ref.pose.all", "全部", "All"],
      ["ref.poseFail", "姿势库读取失败：", "Failed to load the pose library: "],
      ["ref.poseEmpty", "姿势库里没有图", "No poses in the library"],
      ["ref.attachFail", "对话图片读取失败：", "Failed to load chat images: "],
      ["ref.attachEmpty", "对话里还没有图片", "No images in chat yet"],
      ["ref.prev", "上一页", "Prev"],
      ["ref.next", "下一页", "Next"],
      ["ref.importing", "正在导入…", "Importing…"],
      ["ref.importFail", "导入参考图失败：", "Failed to import the reference image: "],
      ["ref.set", "参考图已设：", "Reference set: "],
      ["lib.title", "词库", "Terms"],
      ["lib.search", "搜索词条", "Search terms"],
      ["lib.empty", "词库是空的（或还没加载）", "The term library is empty (or not loaded yet)"],
      ["lib.err", "词库读取失败：", "Failed to load term library: "],
      ["lib.count", "条", "terms"],
      ["lib.nomatch", "没有匹配的词条", "No matching terms"],
      ["lib.more", "还有未显示的词条：", "More terms not shown: "],
      ["lib.loading", "正在读取词库…", "Loading term library…"],
      ["lib.hint", "点词条追加到当前聚焦的正/负向框（快捷画布）；点输入框可切换焦点", "Click a term to append it to the focused positive/negative box (Quick canvas); focus a box to switch"],
      ["lib.negall.nosfw", "全部负向词·无 NSFW", "All negatives · no NSFW"],
      ["lib.negall.nsfw", "全部负向词·含 NSFW", "All negatives · with NSFW"],
      ["lib.negall.nosfwTitle", "把词库里全部非敏感负向词追加进负向框（含 NSFW 的解剖/敏感词不加入）；保留已有内容，自动去重", "Append every non-sensitive negative term to the negative box (NSFW anatomy/sensitive terms excluded); existing text is kept and duplicates are skipped"],
      ["lib.negall.nsfwTitle", "把词库里全部负向词（含 NSFW 的敏感解剖崩坏词）追加进负向框；保留已有内容，自动去重", "Append every negative term (including sensitive NSFW anatomy terms) to the negative box; existing text is kept and duplicates are skipped"],
      ["lib.negall.added", "已加入 {n} 条负向词（候选 {total} 条）", "Added {n} negative terms ({total} candidates)"],
      ["lib.negall.none", "这些负向词都已在框里（候选 {total} 条）", "Those negative terms are already in the box ({total} candidates)"],
      ["lib.sensoff", "本机未检测到支持 NSFW 的模型（解禁 LoRA 或解禁底座），敏感词相关选项已禁用", "No NSFW-capable model detected on this machine (unlock LoRA or uncensored base) — sensitive-term options are disabled"],
      ["nodes.search", "搜索节点名 / 分类 / 说明", "Search node name, category, or description"],
      ["nodes.total", "共", "total"],
      ["nodes.match", "匹配", "matched"],
      ["nodes.nomatch", "没有匹配的节点类型", "No matching node types"],
      ["nodes.groups", "个分类", "categories"],
      ["nodes.other", "其他", "Other"],
      ["nodes.expandAll", "展开全部", "Expand all"],
      ["nodes.collapseAll", "收起全部", "Collapse all"],
      ["nodes.groupHint", "点分类展开/收起节点；搜索时自动展开命中的分类，不再截断", "Click a category to expand/collapse its nodes; search auto-expands matching categories with no truncation"],
      ["nodes.loading", "正在读取 ComfyUI 节点库（/object_info）…", "Loading the ComfyUI node library (/object_info)…"],
      ["nodes.err", "节点库读取失败：", "Failed to load node library: "],
      ["nodes.unknown", "未知节点类型（当前节点库没有这个 class_type）", "Unknown node type (not in the current node library)"],
      ["nodes.add", "点击加到画布中心，或直接拖到画布上", "Click to add at the canvas center, or drag it onto the canvas"],
      ["nodes.drag", "拖到画布上放置（也可点击添加）", "Drag onto the canvas to place it (click also works)"],
      ["drag.json.hint", "松开导入工作流（仅支持 .json 文件）", "Release to import a workflow (only .json files are supported)"],
      ["drag.json.toobig", "文件太大（超过 10MB），没法导入：", "File too large (over 10MB) to import: "],
      ["drag.json.dup", "重复的文件，已忽略：", "Duplicate file, ignored: "],
      ["drag.json.notJson", "只能拖入 .json 工作流文件，拖入的不是 JSON", "Only .json workflow files can be dropped — that file is not JSON"],
      ["drag.json.ignored", "其余文件已忽略（一次只导入一个 .json）：", "Other files ignored (only one .json is imported at a time): "],
      ["starter.load", "载入启动工作流", "Load starter workflow"],
      ["starter.loading", "生成中…", "Building…"],
      ["starter.hint", "画布是空的。点下面的按钮载入一条可直接运行的启动工作流（按当前底模家族生成），再点顶栏「运行」出图；也可以把工作流 JSON 直接拖进来。", "The canvas is empty. Use the button below to load a ready-to-run starter workflow for your current base family, then press Run; you can also drag a workflow JSON onto the canvas."],
      ["starter.loaded", "已载入启动工作流：点顶栏「运行」即可出图", "Starter workflow loaded — press Run to generate"],
      ["starter.fail", "载入启动工作流失败：", "Failed to load starter workflow: "],
      ["starter.replace", "画布上已有节点，载入启动工作流会替换当前节点图，确定继续吗？", "The canvas already has nodes — loading the starter workflow will replace them. Continue?"],
      ["starter.needFull", "启动工作流只在全功能画布里可用（切到全功能画布后重试）", "The starter workflow is only available in the full canvas (switch to Full canvas and retry)"],
      ["starter.btnHint", "载入按当前底模家族生成的启动工作流（文生图），之后点「运行」即可出图", "Load a starter text-to-image workflow for the current base family, then press Run"],
      ["wf.title", "已存工作流", "Saved workflows"],
      ["wf.load", "载入", "Load"],
      ["wf.loading", "载入中…", "Loading…"],
      ["wf.reload", "重扫目录", "Rescan folder"],
      ["wf.reloadHint", "让插件重新扫描工作流目录（新丢进去的 JSON 会立刻出现），再刷新列表", "Ask the plugin to rescan the workflow folders (newly dropped JSON shows up at once), then reload the list"],
      ["wf.empty", "没有已存工作流", "No saved workflows"],
      ["wf.err", "工作流列表读取失败：", "Failed to load workflow list: "],
      ["wf.disabled", "已标注失效", "disabled"],
      ["wf.missing", "文件不在磁盘", "file missing"],
      ["wf.api", "API", "API"],
      ["wf.ui", "UI", "UI"],
      ["wf.count", "条", "workflows"],
      ["fc.import", "导入 JSON", "Import JSON"],
      ["fc.export", "导出工作流", "Export workflow"],
      ["fc.exportApi", "导出 API JSON", "Export API JSON"],
      ["fc.fit", "适应视图", "Fit view"],
      ["fc.clear", "清空画布", "Clear canvas"],
      ["fc.clearConfirm", "确定清空画布上的全部节点与连线？未导出的修改会丢失（已提交/运行中的任务不会被取消）。", "Clear all nodes and links on the canvas? Unsaved changes will be lost (submitted/running jobs are not cancelled)."],
      ["fc.clearBusy", "启动工作流正在载入，等它完成后再清空画布", "The starter workflow is loading — clear the canvas after it finishes"],
      ["fc.undo", "撤销（Ctrl+Z）", "Undo (Ctrl+Z)"],
      ["fc.redo", "重做（Ctrl+Y / Ctrl+Shift+Z）", "Redo (Ctrl+Y / Ctrl+Shift+Z)"],
      ["fc.undone", "已撤销", "Undone"],
      ["fc.redone", "已重做", "Redone"],
      ["fc.mode0", "正常执行", "Normal"],
      ["fc.mode2", "静音（跳过这个节点）", "Mute (skip this node)"],
      ["fc.mode4", "旁路（直通）", "Bypass (passthrough)"],
      ["fc.modeToggle", "切换执行模式：正常 → 静音 → 旁路", "Toggle execution mode: normal → mute → bypass"],
      ["fc.rename", "改名：双击标题或点 ✎（Enter 确认 / Esc 取消，留空恢复默认）；◐ 按钮改颜色", "Rename: double-click the title or click ✎ (Enter to confirm / Esc to cancel, blank resets); ◐ cycles colour"],
      ["fc.renamePrompt", "节点显示名（留空恢复默认）", "Node display name (leave blank to reset)"],
      ["fc.renamed", "节点已改名", "Node renamed"],
      ["fc.renamedDefault", "已恢复默认显示名", "Reset to the default node name"],
      ["fc.colorCycle", "切换节点颜色", "Cycle node colour"],
      ["fc.colored", "节点颜色已切换", "Node colour changed"],
      ["fc.cleared", "画布已清空", "Canvas cleared"],
      ["fc.reset", "100%", "100%"],
      ["fc.mono", "底色", "Background"],
      ["fc.mono.auto", "跟随主题", "Theme"],
      ["fc.mono.white", "白", "White"],
      ["fc.mono.black", "黑", "Black"],
      ["fc.monoHint", "切换画布底色：跟随主题 → 纯白 → 纯黑。黑白底色下节点/输入框/连线/文字强制高对比，不受当前主题影响", "Cycle canvas background: Theme → White → Black. White/black override node, input, link and text colours for high contrast regardless of the current theme"],
      ["fc.hint", "滚轮缩放 · 空格+拖动或中键拖动平移 · 空白拖动框选（与框相交即选中），单击空白取消选择 · Ctrl/Shift+点击切换选择 · 整组拖动选中节点、Delete 删除所选 · 从右圆点拖到左圆点连线 · 点击连线删除", "Wheel to zoom · Space+drag or middle-drag to pan · drag blank to box-select (nodes intersecting the box) · click blank to clear selection · Ctrl/Shift+click to toggle selection · drag selected nodes as a group, Delete to remove them · drag right dot to left dot to link · click a link to delete it"],
      ["fc.importfail", "导入失败：", "Import failed: "],
      ["fc.converting", "正在转换…", "Converting…"],
      ["fc.exportfail", "导出失败：", "Export failed: "],
      ["fc.empty", "画布是空的：在右侧「节点库」点一个节点，或载入工作流 / 导入 JSON", "Canvas is empty — add a node from the Nodes panel, load a workflow, or import JSON"],
      ["fc.nodes", "个节点", "nodes"],
      ["fc.del", "删除节点", "Delete node"],
      ["fc.selCount", "已选 {n} 个", "{n} selected"],
      ["fc.delSelected", "删除所选", "Delete selected"],
      ["fc.clearSelection", "取消选择", "Clear selection"],
      ["fc.selDeleted", "已删除 {n} 个节点", "Deleted {n} nodes"],
      ["fc.delLink", "点击删除这条连线", "Click to delete this link"],
      ["fc.unknownWidgets", "节点库未加载或没有该类型，控件只读展示", "Node library unavailable or unknown type — values shown read-only"],
      ["fc.pending", "松开在输入圆点上完成连线，或点击目标输入圆点；Esc 取消", "Release over an input dot to connect, or click the target input dot; Esc cancels"],
      ["fc.dropOut", "松手落在输出圆点上：连线要从输出圆点拖到输入圆点", "Released on an output dot — drag from an output dot to an input dot"],
      ["fc.widgetTarget", "连线中：点击或松手到这里，可把该控件自动转为输入口", "While linking: click or release here to turn this widget into an input"],
      ["fc.typeMismatch", "端口类型不匹配：", "Port types do not match: "],
      ["fc.selfLink", "不能连接到同一个节点", "Cannot link a node to itself"],
      ["fc.noslot", "源节点没有这个输出端口", "Source node has no such output port"],
      ["fc.cycle", "会形成循环连接，已取消", "That would create a cycle — cancelled"],
      ["fc.typeMismatchHint", "请改接到类型匹配的输入圆点（连线中高亮的是兼容输入）", "Connect to an input dot of a matching type (compatible inputs are highlighted while linking)"],
      ["fc.missingNode", "源节点或目标节点已不存在，连线取消", "Source or target node no longer exists — link cancelled"],
      ["fc.srcDeleted", "刚才待命连线的源节点已删除，请重新点输出圆点", "The source node for the pending link was deleted — pick an output dot again"],
      ["fc.linkUnknownType", "连线成功，但源/目标节点类型未知，端口类型无法预检", "Linked, but a node type is unknown so the port types could not be pre-checked"],
      ["fc.downloadFail", "浏览器阻止了下载，请检查下载权限后重试", "The browser blocked the download — check download permissions and retry"],
      ["fc.noApiResult", "转换没有返回 API 结果（节点图可能不完整或节点库缺失）", "Conversion returned no API result (the graph may be incomplete or the node library is missing)"],
      ["comfy.openFail", "浏览器拦截了新标签打开 ComfyUI，请允许弹窗或手动打开地址", "The browser blocked opening ComfyUI in a new tab — allow pop-ups or open the URL manually"],
      ["fc.imported", "已导入节点图", "Graph imported"],
      ["fc.exportedUi", "已导出工作流 JSON", "Workflow JSON exported"],
      ["fc.exportedApi", "已导出 API JSON", "API JSON exported"],
      ["fc.subgraph", "子图", "Subgraph"],
      ["fc.subgraphDesc", "子图实例：展开后可在画布上编辑内部节点", "Subgraph instance — expand to edit its inner nodes on the canvas"],
      ["fc.subgraphNested", "嵌套子图（可逐层展开）", "Nested subgraph (expand layer by layer)"],
      ["fc.subgraphValues", "子图参数（展开时写入内部节点）", "Subgraph parameters (written into inner nodes when expanded)"],
      ["fc.expandSubgraph", "展开子图", "Expand subgraph"],
      ["fc.expandSubgraphHint", "把子图实例替换为内部可编辑节点（保留连线；Ctrl+Z 可撤销）", "Replace this subgraph instance with editable inner nodes (links preserved; Ctrl+Z undoes)"],
      ["fc.expandAll", "展开全部子图", "Expand all subgraphs"],
      ["fc.expandAllHint", "逐层展开画布上的全部子图实例，直到没有可展开的子图", "Expand every subgraph instance layer by layer until none remain"],
      ["fc.subgraphExpanded", "已展开子图", "Subgraph expanded"],
      ["fc.subgraphNone", "画布上没有可展开的子图", "No subgraph instances to expand"],
      ["fc.subgraphMissing", "子图定义缺失，无法展开", "Subgraph definition is missing — cannot expand"],
      ["fc.subgraphEmpty", "子图定义是空的或无效，无法展开", "Subgraph definition is empty or invalid — cannot expand"],
      ["fc.subgraphCycle", "子图定义存在循环引用，已跳过（防止无限展开）", "Subgraph definition references itself — skipped to avoid infinite expansion"],
      ["fc.subgraphWarn", "展开时有连线无法解析，已断开", "Some links could not be resolved during expansion and were disconnected"],
      ["fc.badjson", "不是合法 JSON 文件", "not valid JSON"],
      ["fc.unrecognized", "认不出这是 UI 还是 API 格式的工作流", "unrecognized workflow format (neither UI nor API)"],
      ["fc.dragOut", "按住拖到输入圆点连线；也可以先点一下这里，再点目标输入圆点", "Drag to an input dot to connect — or click here first, then click the target input dot"],
      ["fc.dropIn", "松手或点击这里完成连线", "Release or click here to finish the link"],
      ["fc.inClickHint", "先点一下输出圆点（或按住拖到这里）再点输入圆点", "Click an output dot first (or drag from it here), then click the input dot"],
      ["fc.linkHint", "连线中：拖到输入圆点松手，或点击目标输入圆点；Esc 取消", "Linking: drag to an input dot and release, or click the target input dot; Esc to cancel"],
      ["fc.linkedNote", "已连线", "linked"],
      ["queue.title", "队列", "Queue"],
      ["queue.running", "运行中", "running"],
      ["queue.idle", "GPU 空闲，没有在跑的任务", "GPU idle — nothing running"],
      ["queue.pending", "等待中", "waiting"],
      ["queue.recent", "最近", "recent"],
      ["queue.counts", "排队 {q} · agent {a} · 用户 {u}", "queued {q} · agent {a} · user {u}"],
      ["queue.waitExternal", "外部任务占用中", "external job running"],
      ["queue.lastError", "队列错误：", "Queue error: "],
      ["queue.err", "队列刷新失败：", "Queue poll failed: "],
      ["queue.agent", "agent", "agent"],
      ["queue.user", "用户", "user"],
      ["queue.agentPriority", "agent（优先）", "agent (priority)"],
      ["warn.dismiss", "关闭提示", "Dismiss"],
      ["run.queued", "已提交到队列：", "Queued: "],
      ["run.failed", "提交失败：", "Submit failed: "],
      ["run.noprompt", "正向提示词是空的，填了再跑", "Positive prompt is empty — write one before running"],
      ["run.emptyGraph", "画布是空的：先加节点或载入工作流", "The graph is empty — add nodes or load a workflow first"],
      ["run.label.full", "全功能画布", "Full canvas"],
      ["msg.wfloaded", "已载入工作流：", "Workflow loaded: "],
      ["msg.wfmissing", "工作流响应里没有 workflow 字段", "Response has no workflow field"],
      ["msg.plzFull", "请先切到全功能画布", "Switch to the Full canvas first"],
      ["msg.timeout", "请求超时，稍后再试", "Request timed out; retry later"],
      ["msg.network", "连不上宿主（DSH 可能正在重启或被关掉），稍后重试", "Cannot reach the host (DSH may be restarting or closed) — try again later"],
      ["msg.readFailed", "读取文件失败", "Failed to read the file"],
      ["msg.emptyOi", "节点库响应为空（没有 objectInfo）", "Node library response was empty (no objectInfo)"],
      ["msg.oiUnavailable", "节点库不可用，控件信息可能不完整：", "Node library unavailable — widget info may be incomplete: "],
      // —— 快捷画布 · 工作流模式 ——
      ["wf.pick.label", "快捷画布来源", "Quick canvas source"],
      ["wf.pick.builtin", "内置模板", "Built-in templates"],
      ["wf.pick.library", "工作流库 · ", "Workflow library · "],
      ["wf.pick.libraryPlain", "工作流库", "Workflow library"],
      ["wf.pick.placeholder", "选择要运行的工作流或模板…", "Choose a workflow or template…"],
      ["wf.pick.empty", "工作流库里没有可运行的 API 格式工作流（UI 格式和已失效的不会列出）", "No runnable API workflows in the library (UI-format and disabled ones are hidden)"],
      ["wf.pick.loadErr", "工作流列表读取失败：", "Failed to load the workflow list: "],
      ["wf.pick.loading", "正在读取工作流参数…", "Reading workflow parameters…"],
      ["wf.pick.fail", "读取工作流参数失败：", "Failed to read workflow parameters: "],
      ["wf.pick.ready", "已切换到工作流：", "Workflow selected: "],
      ["wf.pick.restoreFail", "保存的工作流已不可用，已回到内置模板：", "The saved workflow is no longer available — back to built-in templates: "],
      ["wf.pick.warn", "工作流参数刷新失败（保留当前工作流）：", "Could not refresh workflow parameters (keeping the current workflow): "],
      ["wf.mode.wf", "工作流", "Workflow"],
      ["wf.kind", "类型", "Kind"],
      ["wf.family", "家族", "Family"],
      ["wf.baseModel", "底模", "Base model"],
      ["wf.card.base", "工作流", "Workflow"],
      ["wf.card.back", "改回内置模板", "Back to built-in template"],
      ["wf.noDesc", "还没读到工作流参数：重新选一次工作流，或到「已存工作流」里重扫目录", "Workflow parameters are not loaded yet — pick the workflow again or rescan the workflow folder"],
      ["wf.notes", "说明", "Notes"],
      ["wf.needsRef", "需参考图", "needs refs"],
      ["wf.prompt.none", "该工作流没有提示词节点", "This workflow has no prompt node"],
      ["wf.prompt.noneg", "该工作流没有负向提示词节点", "This workflow has no negative prompt node"],
      ["wf.prompt.negcfg1", "cfg=1：负向提示词不生效（ComfyUI 会丢弃负向分支）；把 CFG 调到大于 1 后才生效", "cfg=1: the negative prompt has no effect (ComfyUI discards the negative branch); raise CFG above 1 to enable it"],
      ["wf.lora.none", "该工作流没有 LoRA 节点", "This workflow has no LoRA node"],
      ["wf.sampler.none", "该工作流没有可调采样节点", "This workflow has no adjustable sampler settings"],
      ["wf.output.noprefix", "该工作流没有输出前缀节点，文件名由工作流决定", "This workflow has no output prefix node; filenames come from the workflow"],
      ["wf.ref.title", "参考图", "Reference images"],
      ["wf.ref.slot", "参考图", "Ref"],
      ["wf.ref.mask", "遮罩图", "Mask"],
      ["wf.ref.ph", "ComfyUI 输入目录里的文件名，或点「选图」「上传」", "Filename in the ComfyUI input folder, or use Pick / Upload"],
      ["wf.run.noref", "这个工作流需要参考图：请先给所有参考图槽位选好文件", "This workflow needs reference images — fill every reference slot first"],
      ["recent.title", "最近提示", "Recent notices"],
      ["recent.empty", "还没有提示记录", "No notices yet"],
      ["recent.copy", "复制全部", "Copy all"],
      ["recent.export", "导出记录", "Export log"],
      ["recent.exported", "最近提示已导出为文件", "Recent notices exported to a file"],
      ["recent.clear", "清空", "Clear"],
      ["recent.copied", "最近提示已复制到剪贴板", "Recent notices copied to clipboard"],
      ["recent.copyFail", "复制失败，请手动选中文本复制", "Copy failed — select the text manually"],
      ["recent.close", "关闭", "Close"],
    ];

    const CANVAS_ZH = {};
    const CANVAS_EN = {};
    for (const row of CANVAS_TEXT) {
      CANVAS_ZH[row[0]] = row[1];
      CANVAS_EN[row[0]] = row[2];
    }
    for (const [code, pair] of Object.entries(CANVAS_ERR_TEXT)) {
      CANVAS_ZH[`errcode.${code}`] = pair[0];
      CANVAS_EN[`errcode.${code}`] = pair[1];
    }

    /* ------------------------------------------------------------ 画布：小工具 */

    function canvasIsObj(v) {
      return !!v && typeof v === "object" && !Array.isArray(v);
    }

    function canvasClamp(n, lo, hi) {
      const x = Number(n);
      if (!Number.isFinite(x)) return lo;
      return Math.min(hi, Math.max(lo, x));
    }

    function canvasStr(v, fallback) {
      if (typeof v === "string") return v;
      if (v === undefined || v === null) return fallback === undefined ? "" : fallback;
      return String(v);
    }

    function canvasTs(v) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
      const t = Date.parse(String(v || ""));
      return Number.isFinite(t) ? t : 0;
    }

    function canvasTimeText(ts) {
      const d = new Date(canvasTs(ts));
      if (!Number.isFinite(d.getTime())) return "";
      const p = (n) => String(n).padStart(2, "0");
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    /** 画布自己的错误码 → 文案（不依赖旧 ERR_TEXT 的内容，但风格保持一致）。 */
    function canvasErrText(code, data, status, statusText) {
      const d = canvasIsObj(data) ? data : {};
      if (code && CANVAS_ERR_TEXT[code]) {
        const raw = String(CANVAS_ERR_TEXT[code][0] || "");
        const vars = {
          url: d.comfyUrl || d.url || "",
          path: d.path || "",
          name: d.name || d.wanted || d.model || d.template || d.workflowId || d.id || d.jobId || "",
        };
        const needed = [...raw.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
        const missing = needed.some((n) => !vars[n]);
        if (!missing) {
          const key = `errcode.${code}`;
          let rendered = key;
          try { rendered = tc(key, vars); } catch { rendered = key; }
          if (rendered && rendered !== key) return rendered;
          return raw.replace(/\{(\w+)\}/g, (m, n) => (vars[n] ? String(vars[n]) : m));
        }
        // 模板需要的占位值后端没给（例如 unknown_base_model 没带 name）：
        // 优先用后端 error 原文，避免渲染出「找不到底模模型：。」这类空占位文案。
        const fb = d.error || d.detail || d.message;
        if (fb) return String(fb);
        return raw;
      }
      const fb = d.error || d.detail || d.message;
      if (fb) return String(fb);
      return status ? `HTTP ${status}${statusText ? ` ${statusText}` : ""}` : "";
    }

    /** 队列任务失败文案：优先按 errorCode 转中文，再把原始错误附在后面。 */
    function canvasJobErrorText(job) {
      const code = job && job.errorCode ? String(job.errorCode) : "";
      const raw = job && job.error ? String(job.error) : "";
      if (code && CANVAS_ERR_TEXT[code]) {
        const rawT = String(CANVAS_ERR_TEXT[code][0] || "");
        const vars = { url: "", path: "", name: (job && (job.label || job.jobId)) || "" };
        const needed = [...rawT.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
        if (!needed.some((n) => !vars[n])) {
          const key = `errcode.${code}`;
          let t = key;
          try { t = tc(key, vars); } catch { t = key; }
          if (t && t !== key) return raw ? `${t}（${raw.slice(0, 160)}）` : t;
        }
      }
      return raw;
    }

    /**
     * 画布专用 fetch 封装。
     * 不能用旧 api()：旧 api() 会给非 /run|/live 路由套 15 秒超时，
     * 而 /canvas/run 要等调度器收下任务、/canvas/object-info 可能读上千节点，
     * 15 秒掐断会造成「其实已提交但界面报错」。所以这里超时由调用方给（0 = 不设）。
     */
    async function capi(path, init, opts) {
      const o = opts || {};
      const reqInit = Object.assign({ cache: "no-store", credentials: "same-origin" }, init || {});
      if (reqInit.body && typeof reqInit.body !== "string") {
        reqInit.body = JSON.stringify(reqInit.body);
        reqInit.headers = Object.assign({ "content-type": "application/json" }, reqInit.headers || {});
      }
      let timer = 0;
      let ctrl = null;
      const ms = o.timeoutMs === undefined ? 30000 : o.timeoutMs;
      if (ms > 0 && typeof AbortController === "function") {
        ctrl = new AbortController();
        reqInit.signal = ctrl.signal;
        timer = setTimeout(() => { try { ctrl.abort(); } catch { /* 已结束 */ } }, ms);
      }
      let r;
      try {
        r = await fetch(path, reqInit);
      } catch (e) {
        const aborted = e && (e.name === "AbortError" || e.name === "TimeoutError");
        const err = new Error(aborted ? tc("msg.timeout") : tc("msg.network"));
        err.code = aborted ? "client_timeout" : "network";
        err.detail = String((e && e.message) || e || "");
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const text = await r.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
      if (!r.ok) {
        const code = data && typeof data.code === "string" ? data.code : "";
        const err = new Error(canvasErrText(code, data, r.status, r.statusText));
        err.code = code; err.status = r.status;
        throw err;
      }
      if (data && data.ok === false) {
        const code = typeof data.code === "string" ? data.code : "";
        const err = new Error(canvasErrText(code, data, r.status, ""));
        err.code = code; err.status = r.status;
        throw err;
      }
      return data;
    }

    /** 读文件为 data URL（上传参考图用；和 canvasReadFileText 分开，因为要 base64 不是文本）。 */
    function canvasReadFileDataUrl(file) {
      return new Promise((resolve, reject) => {
        try {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ""));
          fr.onerror = () => reject(new Error(tc("msg.readFailed")));
          fr.readAsDataURL(file);
        } catch (e) {
          reject(new Error(String((e && e.message) || e)));
        }
      });
    }

    /** 上传一张图到 ComfyUI 输入目录（复用旧画板的 /prompt-board/ref-import，source=upload）。 */
    /**
     * 列 ComfyUI 输入目录里已有的图片（复用旧画板的 /prompt-board/refs）。
     *
     * 为什么不只用 /object_info 的 combo 选项：combo 里的文件名来自节点定义，
     * 只在 ComfyUI 启动时扫一次；用户刚往 input/ 里丢的图、或者刚上传完的图，
     * 都可能还不在 combo 里。refs 是直接读目录，永远最新。
     * 返回 { items:[{name,size,mtime}], total, dir }；失败抛错由调用方提示。
     */
    async function canvasListRefs() {
      // 后端 /prompt-board/refs 的 MAX_PAGE=200，传更大也会被 clamp，直接用 200 免得误导。
      const d = await capi("/prompt-board/refs?limit=200", null, { timeoutMs: 20000 });
      if (!d || d.ok === false) {
        const err = new Error(String((d && d.error) || tc("ref.listFail")));
        err.code = (d && d.code) || "list_failed";
        throw err;
      }
      const items = Array.isArray(d.items) ? d.items : [];
      return {
        items: items.filter((x) => x && typeof x.name === "string"),
        total: typeof d.total === "number" ? d.total : items.length,
        dir: typeof d.dir === "string" ? d.dir : "",
      };
    }

    /** 输入目录里单张图的预览地址（复用旧画板的 /prompt-board/ref-img）。 */
    function canvasRefImageUrl(name) {
      return `/prompt-board/ref-img?name=${encodeURIComponent(String(name || ""))}`;
    }

    /** 文件大小的人读形式（选图面板的 title 用）。 */
    function canvasFormatBytes(n) {
      const v = Number(n) || 0;
      if (v < 1024) return v + " B";
      if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
      return (v / (1024 * 1024)).toFixed(1) + " MB";
    }

    async function canvasUploadRefImage(file) {
      const name = String((file && file.name) || "").toLowerCase();
      if (!/\.(png|jpe?g|webp)$/.test(name)) {
        const err = new Error(tc("ref.notImage"));
        err.code = "file_not_image";
        throw err;
      }
      if (file && typeof file.size === "number" && file.size > 32 * 1024 * 1024) {
        const err = new Error(tc("ref.tooLarge"));
        err.code = "file_too_large";
        throw err;
      }
      const dataUrl = await canvasReadFileDataUrl(file);
      const d = await capi("/prompt-board/ref-import", { method: "POST", body: { source: "upload", dataUrl } }, { timeoutMs: 120000 });
      if (!d || !d.ok || !d.name) {
        const err = new Error(tc("ref.uploadFail") + String((d && d.error) || "?"));
        err.code = (d && d.code) || "upload_failed";
        throw err;
      }
      return String(d.name);
    }

    /* ------------------------------------------------------------ 画布：参考图来源（共用选择器） */

    /**
     * 旧画板 roleOf 的照抄：按节点类型与当前文件名判断这个槽位要什么图。
     * 判据顺序与中文角色名逐字照旧画板，别改顺序（mask 必须最先判）。
     */
    function canvasRefRole(type, current) {
      const ty = String(type || "");
      const cur = String(current || "");
      if (/mask/i.test(ty) || /mask/i.test(cur)) return "遮罩图";
      if (/face/i.test(cur)) return "人脸图";
      if (/body/i.test(cur)) return "身体图";
      if (/cloth/i.test(cur)) return "服装图";
      if (/bg|back/i.test(cur)) return "背景图";
      if (/hand/i.test(cur)) return "手部图";
      if (/pose/i.test(cur)) return "姿势图";
      if (/src|source/i.test(cur)) return "原图";
      return "参考图";
    }

    /** 姿势缩略图（复用旧画板 /prompt-board/pose-img）。 */
    function canvasPoseThumbUrl(it) {
      return `/prompt-board/pose-img?size=thumb&file=${encodeURIComponent(String((it && (it.thumb || it.file)) || ""))}`;
    }

    /** 对话附件缩略图（复用旧画板 /prompt-board/attachment-img）。 */
    function canvasAttachmentThumbUrl(it) {
      return `/prompt-board/attachment-img?sha=${encodeURIComponent(String((it && (it.sha || it.name)) || ""))}`;
    }

    /** 把姿势 / 对话附件导入 ComfyUI 输入目录（复用旧画板 /prompt-board/ref-import），返回导入后的文件名。 */
    async function canvasImportRef(payload) {
      const d = await capi("/prompt-board/ref-import", { method: "POST", body: payload }, { timeoutMs: 120000 });
      if (!d || d.ok === false || !d.name) {
        const err = new Error(tc("ref.importFail") + String((d && d.error) || "?"));
        err.code = (d && d.code) || "import_failed";
        throw err;
      }
      return String(d.name);
    }

    /**
     * 把出图库里的 output/temp 图导入成 ComfyUI input 参考图（返回 input 目录里的新文件名）。
     * LoadImage.image 只认 input 目录里的文件；只把 output 文件名写进控件，提交时必被 ComfyUI 拒。
     */
    async function canvasImportOutputRef(img) {
      const url = canvasImageUrl(img);
      if (!url) throw new Error(tc("msg.readFailed"));
      const r = await fetch(url, { credentials: "same-origin" });
      if (!r.ok) throw new Error("读取出图失败（HTTP " + r.status + "）");
      const blob = await r.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        try {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ""));
          fr.onerror = () => reject(new Error(tc("msg.readFailed")));
          fr.readAsDataURL(blob);
        } catch (e) { reject(e); }
      });
      return canvasImportRef({ source: "upload", dataUrl });
    }

    const CANVAS_REF_PAGE = 24;

    /**
     * 参考图来源选择器（快捷画布参考图槽位与全功能画布 LoadImage 选图共用）。
     * 三个来源页签：姿势库 / 对话里的图 / ComfyUI 已有。
     * 姿势与对话图先 POST /prompt-board/ref-import 进 ComfyUI input，再把返回的 name 写进槽位；
     * ComfyUI 已有页点选后直接写 name（不 import）。上传仍由各父组件自己的按钮负责。
     */
    function CanvasRefSourcePicker(props) {
      const { initialPane, title, onPick, onNotice, onClose } = props;
      const [pane, setPane] = useState(initialPane === "pose" || initialPane === "attach" ? initialPane : "comfy");
      const [busy, setBusy] = useState("");
      const aliveRef = useRef(true);
      useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; };
      }, []);

      /* —— 姿势库（分页 24 + 分类） —— */
      const [poseCat, setPoseCat] = useState("");
      const [posePage, setPosePage] = useState(0);
      const [poseItems, setPoseItems] = useState([]);
      const [poseTotal, setPoseTotal] = useState(0);
      const [poseCats, setPoseCats] = useState([]);
      const [poseLoading, setPoseLoading] = useState(false);
      const [poseErr, setPoseErr] = useState("");
      const poseSeqRef = useRef(0);

      const loadPoses = useCallback(async (category, pageNo) => {
        const seq = ++poseSeqRef.current;
        setPoseLoading(true);
        setPoseErr("");
        try {
          const q = new URLSearchParams({ offset: String(pageNo * CANVAS_REF_PAGE), limit: String(CANVAS_REF_PAGE) });
          if (category) q.set("category", category);
          const d = await capi(`/prompt-board/poses?${q}`, null, { timeoutMs: 30000 });
          if (!aliveRef.current || seq !== poseSeqRef.current) return;
          setPoseItems(Array.isArray(d && d.items) ? d.items : []);
          setPoseTotal(Number(d && d.total) || 0);
          if (d && Array.isArray(d.categories) && d.categories.length) setPoseCats(d.categories);
          if (d && d.error) setPoseErr(String(d.error));
        } catch (e) {
          if (!aliveRef.current || seq !== poseSeqRef.current) return;
          setPoseErr(String((e && e.message) || e));
          setPoseItems([]);
          setPoseTotal(0);
        } finally {
          if (aliveRef.current && seq === poseSeqRef.current) setPoseLoading(false);
        }
      }, []);

      /* —— 对话里的图（/prompt-board/attachments，最多 40） —— */
      const [attItems, setAttItems] = useState([]);
      const [attLoading, setAttLoading] = useState(false);
      const [attErr, setAttErr] = useState("");
      const [attLoaded, setAttLoaded] = useState(false);

      const loadAttachments = useCallback(async () => {
        setAttLoading(true);
        setAttErr("");
        try {
          const d = await capi("/prompt-board/attachments?limit=40", null, { timeoutMs: 30000 });
          if (!aliveRef.current) return;
          setAttItems(Array.isArray(d && d.items) ? d.items : []);
        } catch (e) {
          if (!aliveRef.current) return;
          setAttErr(String((e && e.message) || e));
          setAttItems([]);
        } finally {
          if (aliveRef.current) { setAttLoading(false); setAttLoaded(true); }
        }
      }, []);

      /* —— ComfyUI 已有（/prompt-board/refs?limit=200） —— */
      const [refItems, setRefItems] = useState([]);
      const [refTotal, setRefTotal] = useState(0);
      const [refDir, setRefDir] = useState("");
      const [refLoading, setRefLoading] = useState(false);
      const [refErr, setRefErr] = useState("");
      const [refLoaded, setRefLoaded] = useState(false);

      const loadRefs = useCallback(async () => {
        setRefLoading(true);
        setRefErr("");
        try {
          const d = await canvasListRefs();
          if (!aliveRef.current) return;
          setRefItems(d.items);
          setRefTotal(d.total);
          setRefDir(d.dir);
        } catch (e) {
          if (!aliveRef.current) return;
          setRefErr(String((e && e.message) || e));
          setRefItems([]);
        } finally {
          if (aliveRef.current) { setRefLoading(false); setRefLoaded(true); }
        }
      }, []);

      // 切到姿势库（含换分类 / 翻页）就重读；附件与 ComfyUI 列表首次进入时懒加载。
      useEffect(() => {
        if (pane === "pose") loadPoses(poseCat, posePage);
      }, [pane, poseCat, posePage, loadPoses]);
      useEffect(() => {
        if (pane === "attach" && !attLoaded) loadAttachments();
        if (pane === "comfy" && !refLoaded) loadRefs();
      }, [pane, attLoaded, refLoaded, loadAttachments, loadRefs]);

      const chooseImport = async (payload, label) => {
        if (busy) return;
        setBusy(tc("ref.importing") + (label ? " " + label : ""));
        try {
          const name = await canvasImportRef(payload);
          if (!aliveRef.current) return;
          if (typeof onNotice === "function") onNotice("info", tc("ref.set") + name);
          if (typeof onPick === "function") onPick(name);
        } catch (err) {
          if (typeof onNotice === "function") onNotice("error", tc("ref.importFail") + String((err && err.message) || err));
        } finally {
          if (aliveRef.current) setBusy("");
        }
      };
      const chooseComfy = (name) => {
        if (busy || !name) return;
        if (typeof onNotice === "function") onNotice("info", tc("ref.set") + name);
        if (typeof onPick === "function") onPick(name);
      };

      const curLoading = pane === "pose" ? poseLoading : (pane === "attach" ? attLoading : refLoading);
      const curTotal = pane === "pose" ? poseTotal : (pane === "attach" ? attItems.length : refTotal);
      const curLoadingText = pane === "comfy" ? tc("ref.pickerLoading") : tc("loading");
      const refresh = () => {
        if (curLoading || busy) return;
        if (pane === "pose") loadPoses(poseCat, posePage);
        else if (pane === "attach") loadAttachments();
        else loadRefs();
      };

      const posePageCount = Math.max(1, Math.ceil(poseTotal / CANVAS_REF_PAGE));
      const posePane = h("div", { className: "pbx-picker-pane" },
        h("div", { className: "pbx-picker-bar" },
          h("select", {
            className: "pbx-select pbx-picker-cat",
            value: poseCat,
            disabled: !!busy,
            onChange: (e) => { setPoseCat(e.target.value); setPosePage(0); },
          },
            h("option", { value: "" }, tc("ref.pose.all")),
            ...poseCats.map((c) => h("option", { key: String(c.id || c.name || ""), value: String(c.id || c.name || "") },
              `${c.name || c.id || ""} (${c.count || 0})`)),
          ),
          poseErr ? null : h("span", { className: "pbx-hint" }, tc("ref.pickerTotal") + poseTotal),
        ),
        poseErr ? h("div", { className: "pbx-err" }, tc("ref.poseFail") + poseErr) : null,
        poseLoading && !poseItems.length ? h("div", { className: "pbx-hint" }, curLoadingText) : null,
        !poseLoading && !poseErr && !poseItems.length ? h("div", { className: "pbx-hint" }, tc("ref.poseEmpty")) : null,
        poseItems.length ? h("div", { className: "pbx-picker-grid" }, ...poseItems.map((it) => {
          const file = String((it && (it.file || it.thumb)) || "");
          return h("button", {
            key: ((it && it.id) || "") + ":" + file,
            type: "button",
            className: "pbx-picker-item",
            disabled: !!busy,
            title: file,
            onClick: () => chooseImport({ source: "pose", file: it.file }, file),
          },
            h("img", { className: "pbx-picker-img", src: canvasPoseThumbUrl(it), alt: file, loading: "lazy" }),
            h("span", { className: "pbx-picker-name" }, file),
          );
        })) : null,
        poseTotal > CANVAS_REF_PAGE ? h("div", { className: "pbx-picker-pager" },
          h("button", {
            type: "button", className: "pbx-chip", disabled: poseLoading || !!busy || posePage === 0,
            onClick: () => setPosePage(Math.max(0, posePage - 1)),
          }, tc("ref.prev")),
          h("span", { className: "pbx-hint" }, `${posePage + 1} / ${posePageCount}`),
          h("button", {
            type: "button", className: "pbx-chip", disabled: poseLoading || !!busy || (posePage + 1) * CANVAS_REF_PAGE >= poseTotal,
            onClick: () => setPosePage(posePage + 1),
          }, tc("ref.next")),
        ) : null,
      );

      const attachPane = h("div", { className: "pbx-picker-pane" },
        attErr ? h("div", { className: "pbx-err" }, tc("ref.attachFail") + attErr) : null,
        attLoading && !attItems.length ? h("div", { className: "pbx-hint" }, curLoadingText) : null,
        !attLoading && !attErr && !attItems.length ? h("div", { className: "pbx-hint" }, tc("ref.attachEmpty")) : null,
        attItems.length ? h("div", { className: "pbx-picker-grid" }, ...attItems.map((it) => {
          const sha = String((it && it.sha) || "");
          const tip = sha.slice(0, 12) + "…" + (it && it.mtime ? " · " + new Date(it.mtime).toLocaleString() : "");
          return h("button", {
            key: sha,
            type: "button",
            className: "pbx-picker-item",
            disabled: !!busy,
            title: tip,
            onClick: () => chooseImport({ source: "attachment", name: sha }, sha.slice(0, 12)),
          },
            h("img", { className: "pbx-picker-img", src: canvasAttachmentThumbUrl(it), alt: sha.slice(0, 8), loading: "lazy" }),
            h("span", { className: "pbx-picker-name" }, sha.slice(0, 12)),
          );
        })) : null,
      );

      const comfyPane = h("div", { className: "pbx-picker-pane" },
        refErr ? h("div", { className: "pbx-err" }, tc("ref.listFail") + refErr) : null,
        refLoading && !refItems.length ? h("div", { className: "pbx-hint" }, tc("ref.pickerLoading")) : null,
        !refLoading && !refErr && !refItems.length ? h("div", { className: "pbx-hint" }, tc("ref.pickerEmpty")) : null,
        refItems.length ? h("div", { className: "pbx-picker-grid" }, ...refItems.map((it) => {
          const name = String((it && it.name) || "");
          return h("button", {
            key: name,
            type: "button",
            className: "pbx-picker-item",
            disabled: !!busy,
            title: name + (it && it.size ? " · " + canvasFormatBytes(it.size) : ""),
            onClick: () => chooseComfy(name),
          },
            h("img", { className: "pbx-picker-img", src: canvasRefImageUrl(name), alt: name, loading: "lazy" }),
            h("span", { className: "pbx-picker-name" }, name),
          );
        })) : null,
      );

      return h("div", { className: "pbx-picker-mask", onClick: () => { if (typeof onClose === "function") onClose(); } },
        h("div", { className: "pbx-picker", onClick: (e) => e.stopPropagation() },
          h("div", { className: "pbx-picker-bar" },
            h("span", { className: "pbx-picker-title" }, title || tc("ref.pickerTitle")),
            pane === "comfy" && refDir ? h("span", { className: "pbx-hint pbx-picker-dir", title: refDir }, refDir) : null,
            h("div", { className: "pbx-spacer" }),
            h("span", { className: "pbx-hint" }, tc("ref.pickerTotal") + curTotal),
            h("button", { type: "button", className: "pbx-btn", disabled: curLoading || !!busy, onClick: refresh }, curLoading ? curLoadingText : tc("ref.pickerRefresh")),
            h("button", { type: "button", className: "pbx-btn pbx-close-x", title: tc("warn.dismiss"), "aria-label": tc("warn.dismiss"), onClick: () => { if (typeof onClose === "function") onClose(); } }, "×"),
          ),
          h("div", { className: "pbx-picker-tabs" },
            h("button", { type: "button", className: "pbx-chip", "data-on": pane === "pose" ? "1" : "0", disabled: !!busy, onClick: () => setPane("pose") }, tc("ref.src.pose")),
            h("button", { type: "button", className: "pbx-chip", "data-on": pane === "attach" ? "1" : "0", disabled: !!busy, onClick: () => setPane("attach") }, tc("ref.src.attach")),
            h("button", { type: "button", className: "pbx-chip", "data-on": pane === "comfy" ? "1" : "0", disabled: !!busy, onClick: () => setPane("comfy") }, tc("ref.src.comfy")),
            busy ? h("span", { className: "pbx-hint" }, busy) : null,
          ),
          pane === "pose" ? posePane : (pane === "attach" ? attachPane : comfyPane),
        ),
      );
    }

    function canvasReadFileText(file) {
      return new Promise((resolve, reject) => {
        try {
          if (file && typeof file.text === "function") {
            file.text().then((t) => resolve(String(t || "")), () => reject(new Error(tc("msg.readFailed"))));
            return;
          }
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ""));
          fr.onerror = () => reject(new Error(tc("msg.readFailed")));
          fr.readAsText(file);
        } catch (e) {
          reject(e);
        }
      });
    }

    /** 触发浏览器下载一段文本/JSON；返回 true=点击成功、false=被浏览器拦下。 */
    function canvasDownloadText(text, filename, mime) {
      const blob = new Blob([String(text === undefined || text === null ? "" : text)], { type: mime || "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.style.display = "none";
      document.body.appendChild(a);
      let clicked = false;
      try { a.click(); clicked = true; } catch { clicked = false; }
      setTimeout(() => {
        try { a.remove(); } catch { /* ignore */ }
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
      }, 1500);
      return clicked;
    }

    function canvasDownloadJson(obj, filename) {
      return canvasDownloadText(JSON.stringify(obj, null, 2), filename, "application/json");
    }

    /** 最近提示记录 → 可复制/导出的纯文本。 */
    function canvasNoticeHistoryText(list) {
      return (Array.isArray(list) ? list : []).map((x) => {
        let tm = "";
        try { tm = new Date(x.at).toLocaleTimeString("zh-CN", { hour12: false }); } catch { tm = ""; }
        return `[${tm}] ${x.kind || "info"}: ${x.text}`;
      }).join("\n");
    }

    /* ------------------------------------------------------------ 画布：持久化 */

    /** 每个浏览器标签一个独立 id（sessionStorage 天然按标签隔离），刷新保留、关标签才失效。 */
    function canvasTabId() {
      try {
        let id = sessionStorage.getItem("pb.canvas.tab.v1");
        if (!id) {
          id = "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
          sessionStorage.setItem("pb.canvas.tab.v1", id);
        }
        return id;
      } catch { return "default"; }
    }
    const CANVAS_TAB_ID = canvasTabId();
    const CANVAS_PREF_KEY = "pb.canvas.v1." + CANVAS_TAB_ID;
    // 提示历史用全局 localStorage（不随标签隔离）：关掉标签页再开也能回看、报 bug
    const CANVAS_NOTICE_HISTORY_KEY = "pb.canvas.notices.v1";
    const CANVAS_NOTICE_HISTORY_MAX = 20;
    let canvasNoticeSeq = 0;

    function canvasDefaultQuick() {
      return {
        templateId: "",
        family: "",
        base: { family: "", model: "" },
        prompt: { positive: "", negative: "" },
        loras: [],
        workflowId: "",
        refs: {},
        wfLoras: [],
        wfModel: "",
        sampler: {
          width: 832, height: 1216, steps: 25, cfg: 3,
          sampler: "er_sde", scheduler: "beta", seed: -1, denoise: 1,
        },
        output: { prefix: "pbx_" },
      };
    }

    function canvasNormalizeQuick(raw) {
      const d = canvasDefaultQuick();
      const r = canvasIsObj(raw) ? raw : {};
      const s = canvasIsObj(r.sampler) ? r.sampler : {};
      const b = canvasIsObj(r.base) ? r.base : {};
      const pr = canvasIsObj(r.prompt) ? r.prompt : {};
      const out = canvasIsObj(r.output) ? r.output : {};
      // 输入期的中间态（空串）原样保留：清空输入框时不要立刻弹回默认值
      const numKeep = (v, fb) => (v === "" ? "" : (v === null || v === undefined ? fb : (Number.isFinite(Number(v)) ? Number(v) : fb)));
      const seedRaw = s.seed === undefined || s.seed === null ? -1 : s.seed;
      // 工作流模式字段（旧 localStorage 没有这些键 → 全部给空默认，兼容旧数据）
      const refsRaw = canvasIsObj(r.refs) ? r.refs : {};
      const refs = {};
      for (const [k, v] of Object.entries(refsRaw)) {
        if (!k) continue;
        refs[String(k)] = typeof v === "string" ? v : (v === undefined || v === null ? "" : String(v));
      }
      const wfLoras = Array.isArray(r.wfLoras)
        ? r.wfLoras.filter((x) => canvasIsObj(x) && x.nodeId !== undefined && x.nodeId !== null && String(x.nodeId) !== "")
            .map((x) => ({
              nodeId: String(x.nodeId),
              name: typeof x.name === "string" ? x.name : "",
              weight: numKeep(x.weight, 1),
            }))
        : [];
      return {
        templateId: typeof r.templateId === "string" ? r.templateId : "",
        family: typeof r.family === "string" ? r.family : "",
        base: {
          family: typeof b.family === "string" ? b.family : (typeof r.family === "string" ? r.family : ""),
          model: typeof b.model === "string" ? b.model : "",
        },
        prompt: {
          positive: typeof pr.positive === "string" ? pr.positive : "",
          negative: typeof pr.negative === "string" ? pr.negative : "",
        },
        loras: Array.isArray(r.loras)
          ? r.loras.filter((x) => canvasIsObj(x) && typeof x.name === "string" && x.name)
              .map((x) => ({ name: x.name, weight: numKeep(x.weight, 1) }))
          : [],
        workflowId: typeof r.workflowId === "string" ? r.workflowId : "",
        refs,
        wfLoras,
        wfModel: typeof r.wfModel === "string" ? r.wfModel : "",
        sampler: {
          width: numKeep(s.width, d.sampler.width),
          height: numKeep(s.height, d.sampler.height),
          steps: numKeep(s.steps, d.sampler.steps),
          cfg: numKeep(s.cfg, d.sampler.cfg),
          sampler: typeof s.sampler === "string" ? s.sampler : d.sampler.sampler,
          scheduler: typeof s.scheduler === "string" ? s.scheduler : d.sampler.scheduler,
          seed: numKeep(seedRaw, -1),
          denoise: numKeep(s.denoise, d.sampler.denoise),
        },
        output: { prefix: typeof out.prefix === "string" ? out.prefix : d.output.prefix },
      };
    }

    function canvasNormalizeViewport(raw) {
      const v = canvasIsObj(raw) ? raw : {};
      const x = Number(v.x), y = Number(v.y), s = Number(v.s);
      return {
        x: Number.isFinite(x) ? x : 40,
        y: Number.isFinite(y) ? y : 40,
        s: Number.isFinite(s) ? canvasClamp(s, 0.3, 2) : 1,
      };
    }

    function canvasReadPersist() {
      let raw = null;
      try { raw = JSON.parse(window.localStorage.getItem(CANVAS_PREF_KEY) || "null"); } catch { raw = null; }
      // 一次性迁移：多标签隔离前只有全局 key，第一次打开新标签时把旧画布状态搬过来，避免布局丢失
      if (!raw && CANVAS_PREF_KEY !== "pb.canvas.v1") {
        try {
          const old = JSON.parse(window.localStorage.getItem("pb.canvas.v1") || "null");
          if (canvasIsObj(old) && (old.graph || old.quickState || old.quick)) {
            raw = old;
            window.localStorage.setItem(CANVAS_PREF_KEY, JSON.stringify(old));
            // 迁移完就删旧 key：否则清空画布后新开标签还会把迁移前的旧图复活
            window.localStorage.removeItem("pb.canvas.v1");
          }
        } catch { /* 忽略 */ }
      }
      const p = canvasIsObj(raw) ? raw : {};
      return {
        mode: p.mode === "full" ? "full" : "quick",
        quick: canvasNormalizeQuick(p.quickState || p.quick),
        graph: canvasNormalizeGraph(p.graph),
        viewport: canvasNormalizeViewport(p.viewport),
        mono: p.mono === "white" || p.mono === "black" ? p.mono : "auto",
      };
    }

    /** 局部读-改-写：父组件存 mode/quick/graph，全功能画布单独存 viewport，互不覆盖。 */
    function canvasWritePersist(patch) {
      try {
        let cur = null;
        try { cur = JSON.parse(window.localStorage.getItem(CANVAS_PREF_KEY) || "null"); } catch { cur = null; }
        const base = canvasIsObj(cur) ? cur : {};
        const next = Object.assign({}, base, patch || {});
        window.localStorage.setItem(CANVAS_PREF_KEY, JSON.stringify(next));
      } catch { /* 存储不可用时静默：不影响画布使用 */ }
    }

    /* ------------------------------------------------------------ 画布：模型 / 模板辅助 */

    function canvasFamilyOf(models, famId) {
      const fams = models && Array.isArray(models.families) ? models.families : [];
      return fams.find((f) => f && f.id === famId) || null;
    }

    function canvasTemplateOf(fam, tplId) {
      if (!fam) return null;
      const tpls = Array.isArray(fam.templates) ? fam.templates.filter((t) => t && t.id) : [];
      return tpls.find((t) => t.id === tplId)
        || tpls.find((t) => t.id === `${fam.id}/t2i`)
        || tpls[0] || null;
    }

    function canvasCurrentTemplate(models, quick) {
      const fam = canvasFamilyOf(models, quick && quick.family)
        || ((models && Array.isArray(models.families) && models.families[0]) || null);
      return canvasTemplateOf(fam, quick && quick.templateId);
    }

    function canvasOptionList(arr) {
      const out = [];
      for (const x of (Array.isArray(arr) ? arr : [])) {
        if (typeof x === "string") out.push(x);
        else if (x && typeof x === "object") {
          const v = x.name || x.value || x.id || x.label;
          if (typeof v === "string") out.push(v);
        }
      }
      return out;
    }

    /** 把模板默认值套到 quick 上（切换家族/模板时用；保留提示词、种子、前缀）。 */
    function canvasApplyTemplate(rawQuick, fam, tpl, opts) {
      const q = canvasNormalizeQuick(rawQuick);
      const o = opts || {};
      if (!fam) return q;
      const def = (tpl && tpl.defaults) || {};
      const prev = q.sampler || {};
      const pick = (k, fb) => {
        const dv = Number(def[k]);
        if (def[k] !== undefined && def[k] !== null && def[k] !== "" && Number.isFinite(dv)) return dv;
        const pv = Number(prev[k]);
        return Number.isFinite(pv) && prev[k] !== "" && prev[k] !== null && prev[k] !== undefined ? pv : fb;
      };
      const sampler = {
        width: pick("width", 832),
        height: pick("height", 1216),
        steps: pick("steps", 25),
        cfg: pick("cfg", 3),
        sampler: typeof def.sampler === "string" && def.sampler ? def.sampler : (prev.sampler || "euler"),
        scheduler: typeof def.scheduler === "string" && def.scheduler ? def.scheduler : (prev.scheduler || "simple"),
        seed: prev.seed === undefined ? -1 : prev.seed,
        denoise: pick("denoise", 1),
      };
      const modelsArr = Array.isArray(fam.models)
        ? fam.models.filter((m) => m && typeof m.name === "string" && m.name)
        : [];
      const sameFam = o.sameFamily === true || q.family === fam.id;
      let model = "";
      if (modelsArr.length) {
        const found = modelsArr.find((m) => m.name === (q.base && q.base.model));
        if (sameFam && found) model = found.name;
        else {
          const avail = modelsArr.find((m) => m.available !== false) || modelsArr[0];
          model = avail.name;
        }
      }
      return Object.assign({}, q, {
        templateId: (tpl && tpl.id) ? tpl.id : (q.templateId || `${fam.id}/t2i`),
        family: fam.id,
        base: { family: fam.id, model },
        sampler,
      });
    }

    /* —— 快捷画布 · 工作流模式辅助（lib/canvas-routes.js quick-template 契约） —— */

    /** 清掉工作流模式字段（切回内置模板时用）。 */
    function canvasClearWorkflow(rawQuick) {
      const q = canvasNormalizeQuick(rawQuick);
      return Object.assign({}, q, { workflowId: "", refs: {}, wfLoras: [], wfModel: "" });
    }

    /**
     * GET /canvas/quick-template 响应 → 前端 descriptor。
     * supports 里缺失的键按「支持」处理（宁可多显示一个字段，也不误藏）；
     * refs / loras 统一成 {nodeId, ...} 的表单，nodeId 一律转字符串。
     */
    function canvasNormalizeQuickTemplate(raw, fallbackId) {
      const d = canvasIsObj(raw) ? raw : {};
      const supIn = canvasIsObj(d.supports) ? d.supports : {};
      const supKeys = ["prompt", "negative", "seed", "steps", "cfg", "size", "prefix", "lora", "model", "sampler", "scheduler", "denoise"];
      const supports = {};
      for (const k of supKeys) supports[k] = supIn[k] !== false;
      const vals = canvasIsObj(d.values) ? d.values : {};
      const vp = canvasIsObj(vals.prompt) ? vals.prompt : {};
      const vs = canvasIsObj(vals.sampler) ? vals.sampler : {};
      const vm = canvasIsObj(vals.model) ? vals.model : {};
      const refList = Array.isArray(vals.refs) ? vals.refs : [];
      const refs = refList.filter(canvasIsObj).map((r) => ({
        nodeId: r.nodeId === undefined || r.nodeId === null ? "" : String(r.nodeId),
        type: typeof r.type === "string" ? r.type : "",
        current: typeof r.current === "string" ? r.current : "",
        mask: r.mask === true,
      })).filter((r) => r.nodeId);
      const loraList = Array.isArray(vals.loras) ? vals.loras : [];
      const loras = loraList.filter((l) => canvasIsObj(l) && l.nodeId !== undefined && l.nodeId !== null && String(l.nodeId) !== "")
        .map((l) => ({
          nodeId: String(l.nodeId),
          name: typeof l.name === "string" ? l.name : "",
          weight: l.weight === "" ? "" : (Number.isFinite(Number(l.weight)) ? Number(l.weight) : 1),
        }));
      const sampler = {};
      for (const k of ["width", "height", "steps", "cfg", "seed", "denoise"]) {
        if (vs[k] !== undefined && vs[k] !== null && vs[k] !== "") {
          const n = Number(vs[k]);
          if (Number.isFinite(n)) sampler[k] = n;
        }
      }
      if (typeof vs.sampler === "string") sampler.sampler = vs.sampler;
      if (typeof vs.scheduler === "string") sampler.scheduler = vs.scheduler;
      const id = String(d.id || fallbackId || "");
      const name = typeof d.name === "string" ? d.name : "";
      return {
        id,
        name,
        label: (typeof d.label === "string" && d.label) ? d.label : (name || id),
        kind: typeof d.kind === "string" ? d.kind : "",
        baseModel: typeof d.baseModel === "string" ? d.baseModel : "",
        family: typeof d.family === "string" ? d.family : "",
        notes: Array.isArray(d.notes) ? d.notes.map(String).filter(Boolean) : [],
        warnings: Array.isArray(d.warnings) ? d.warnings.map(String).filter(Boolean) : [],
        // "" 负向可用 / "cfg1" cfg=1 暂不可用（调高 CFG 可恢复）/ "unavailable" 无负向输入槽
        negativeReason: typeof d.negativeReason === "string" ? d.negativeReason : "",
        supports,
        refs,
        loras,
        values: {
          prompt: {
            positive: typeof vp.positive === "string" ? vp.positive : "",
            negative: typeof vp.negative === "string" ? vp.negative : "",
          },
          sampler,
          model: {
            current: typeof vm.current === "string" ? vm.current : "",
            nodeId: vm.nodeId === undefined || vm.nodeId === null ? "" : String(vm.nodeId),
            key: typeof vm.key === "string" ? vm.key : "",
            options: canvasOptionList(vm.options),
          },
          prefix: typeof vals.prefix === "string" ? vals.prefix : "",
        },
      };
    }

    /** 把 descriptor 的 values 写进 quick（选工作流 / 恢复页面时用）。 */
    function canvasApplyWorkflowDescriptor(rawQuick, desc) {
      const q = canvasNormalizeQuick(rawQuick);
      if (!canvasIsObj(desc)) return q;
      const v = canvasIsObj(desc.values) ? desc.values : {};
      const prompt = Object.assign({}, q.prompt);
      const vp = canvasIsObj(v.prompt) ? v.prompt : {};
      if (typeof vp.positive === "string") prompt.positive = vp.positive;
      if (typeof vp.negative === "string") prompt.negative = vp.negative;
      const sampler = Object.assign({}, q.sampler);
      const vs = canvasIsObj(v.sampler) ? v.sampler : {};
      for (const k of ["width", "height", "steps", "cfg", "seed", "denoise"]) {
        if (vs[k] !== undefined && vs[k] !== null && vs[k] !== "") {
          const n = Number(vs[k]);
          if (Number.isFinite(n)) sampler[k] = n;
        }
      }
      if (typeof vs.sampler === "string") sampler.sampler = vs.sampler;
      if (typeof vs.scheduler === "string") sampler.scheduler = vs.scheduler;
      // 参考图槽位全量重建（空槽位也保留，方便渲染）
      const refs = {};
      for (const r of (Array.isArray(desc.refs) ? desc.refs : [])) {
        if (canvasIsObj(r) && r.nodeId !== undefined && r.nodeId !== null && String(r.nodeId) !== "") {
          refs[String(r.nodeId)] = typeof r.current === "string" ? r.current : "";
        }
      }
      const wfLoras = (Array.isArray(desc.loras) ? desc.loras : [])
        .filter((l) => canvasIsObj(l) && l.nodeId !== undefined && l.nodeId !== null && String(l.nodeId) !== "")
        .map((l) => ({
          nodeId: String(l.nodeId),
          name: typeof l.name === "string" ? l.name : "",
          weight: l.weight === "" ? "" : (Number.isFinite(Number(l.weight)) ? Number(l.weight) : 1),
        }));
      const output = Object.assign({}, q.output);
      // prefix 只有 Host 给了非空值才覆盖，避免把用户自定义的前缀抹成空串
      if (typeof v.prefix === "string" && v.prefix) output.prefix = v.prefix;
      const vm = canvasIsObj(v.model) ? v.model : {};
      const wfModel = typeof vm.current === "string" ? vm.current : (q.wfModel || "");
      return Object.assign({}, q, {
        workflowId: desc.id || q.workflowId,
        prompt,
        sampler,
        refs,
        wfLoras,
        wfModel,
        output,
      });
    }

    /**
     * 页面恢复时用：只刷新 descriptor 里新增/缺失的槽位，不覆盖用户上次保存的 prompt / 采样参数 /
     * 已选参考图 / LoRA 权重（那些是用户编辑过的值）。
     */
    function canvasRefreshWorkflowQuick(rawQuick, desc) {
      const q = canvasNormalizeQuick(rawQuick);
      if (!canvasIsObj(desc)) return q;
      const next = Object.assign({}, q);
      const refs = Object.assign({}, q.refs);
      let refsChanged = false;
      for (const r of (Array.isArray(desc.refs) ? desc.refs : [])) {
        if (!canvasIsObj(r) || r.nodeId === undefined || r.nodeId === null || String(r.nodeId) === "") continue;
        const nid = String(r.nodeId);
        if (!Object.prototype.hasOwnProperty.call(refs, nid)) {
          refs[nid] = typeof r.current === "string" ? r.current : "";
          refsChanged = true;
        }
      }
      if (refsChanged) next.refs = refs;
      if ((!Array.isArray(q.wfLoras) || !q.wfLoras.length) && Array.isArray(desc.loras) && desc.loras.length) {
        next.wfLoras = desc.loras
          .filter((l) => canvasIsObj(l) && l.nodeId !== undefined && l.nodeId !== null && String(l.nodeId) !== "")
          .map((l) => ({
            nodeId: String(l.nodeId),
            name: typeof l.name === "string" ? l.name : "",
            weight: l.weight === "" ? "" : (Number.isFinite(Number(l.weight)) ? Number(l.weight) : 1),
          }));
      }
      if (!q.wfModel && desc.values && canvasIsObj(desc.values.model) && typeof desc.values.model.current === "string" && desc.values.model.current) {
        next.wfModel = desc.values.model.current;
      }
      return canvasNormalizeQuick(next);
    }

    /** 工作流不可用 / 用户选「改回内置模板」时的回退：清工作流字段并套当前（或默认）家族的模板。 */
    function canvasResetToBuiltin(rawQuick, models) {
      const q = canvasClearWorkflow(rawQuick);
      const fams = models && Array.isArray(models.families) ? models.families : [];
      if (!fams.length) return q;
      const fam = fams.find((f) => f && f.id === q.family)
        || fams.find((f) => f && f.id === "qwen-image-2.1")
        || fams.find((f) => f && f.available !== false)
        || fams[0];
      if (!fam) return q;
      const tpl = canvasTemplateOf(fam, q.family === fam.id ? q.templateId : "");
      return canvasApplyTemplate(q, fam, tpl, { sameFamily: q.family === fam.id });
    }

    /** 模型清单到达 / 刷新后的对账：只修无效字段，不重置用户正在编辑的采样参数。 */
    function canvasSyncQuick(rawQuick, models) {
      let q = canvasNormalizeQuick(rawQuick);
      // 工作流模式：family/template/base 不参与运行，绝不能用内置模板把它冲掉（只保留 normalize 的必要修复）
      if (q.workflowId) return q;
      const fams = models && Array.isArray(models.families) ? models.families : [];
      if (!fams.length) return q;
      let fam = fams.find((f) => f && f.id === q.family) || null;
      if (!fam) {
        fam = fams.find((f) => f && f.id === "qwen-image-2.1")
          || fams.find((f) => f && f.available !== false)
          || fams[0];
        const tpl = canvasTemplateOf(fam, "");
        return canvasApplyTemplate(q, fam, tpl, { sameFamily: false });
      }
      const patch = {};
      const tpl = canvasTemplateOf(fam, q.templateId);
      if (tpl && q.templateId !== tpl.id) patch.templateId = tpl.id;
      if (!q.base || !q.base.family || q.base.family !== fam.id) {
        patch.base = { family: fam.id, model: (q.base && q.base.model) || "" };
      }
      const modelsArr = Array.isArray(fam.models)
        ? fam.models.filter((m) => m && typeof m.name === "string" && m.name)
        : [];
      if (modelsArr.length) {
        const cur = (patch.base && patch.base.model) || (q.base && q.base.model) || "";
        if (!cur || !modelsArr.some((m) => m.name === cur)) {
          const avail = modelsArr.find((m) => m.available !== false) || modelsArr[0];
          patch.base = { family: fam.id, model: avail.name };
        }
      }
      if (!Object.keys(patch).length) return q;
      return Object.assign({}, q, patch);
    }

    function canvasFilterLorasForFamily(loras, famId, models) {
      const all = models && Array.isArray(models.loras) ? models.loras : [];
      return (Array.isArray(loras) ? loras : []).filter((l) => {
        const meta = all.find((x) => x && x.name === l.name);
        if (!meta) return true; // 清单里找不到就保留（缓存/手改）
        return !meta.family || meta.family === famId;
      });
    }

    /** quick state → 发 /canvas/run 的 state（数字兜底 + clamp；null 类字段不发）。 */
    function canvasBuildQuickState(rawQuick, models) {
      const q = canvasNormalizeQuick(rawQuick);
      const fam = canvasFamilyOf(models, q.family);
      const tpl = canvasTemplateOf(fam, q.templateId);
      const s = q.sampler || {};
      const seedRaw = s.seed;
      const seedNum = seedRaw === "" || seedRaw === null || seedRaw === undefined
        ? -1
        : (Number.isFinite(Number(seedRaw)) ? Math.trunc(Number(seedRaw)) : -1);
      const out = {
        templateId: (tpl && tpl.id) || q.templateId || (q.family ? `${q.family}/t2i` : ""),
        family: q.family || (fam && fam.id) || "",
        base: { family: q.family || (fam && fam.id) || "", model: (q.base && q.base.model) || "" },
        prompt: {
          positive: String((q.prompt && q.prompt.positive) || ""),
          negative: String((q.prompt && q.prompt.negative) || ""),
        },
        loras: (q.loras || [])
          .map((l) => ({ name: String(l.name || ""), weight: canvasClamp(toNum(l.weight, 1), 0, 2) }))
          .filter((l) => l.name),
        sampler: {
          width: Math.round(canvasClamp(toNum(s.width, 832), 64, 4096)),
          height: Math.round(canvasClamp(toNum(s.height, 1216), 64, 4096)),
          steps: Math.round(canvasClamp(toNum(s.steps, 25), 1, 400)),
          cfg: canvasClamp(toNum(s.cfg, 3), 0, 50),
          sampler: String(s.sampler || ""),
          scheduler: String(s.scheduler || ""),
          seed: seedNum,
          denoise: canvasClamp(toNum(s.denoise, 1), 0, 1),
        },
        output: { prefix: String((q.output && q.output.prefix) || "pbx_") || "pbx_" },
      };
      // 工作流模式：带上 workflowId / refs / wfLoras / wfModel；内置模式保持旧字段不变。
      if (q.workflowId) {
        const refs = {};
        if (canvasIsObj(q.refs)) {
          for (const [nodeId, name] of Object.entries(q.refs)) {
            if (!nodeId) continue;
            refs[String(nodeId)] = String(name === undefined || name === null ? "" : name);
          }
        }
        out.workflowId = q.workflowId;
        out.refs = refs;
        out.wfLoras = (q.wfLoras || [])
          .filter((l) => canvasIsObj(l) && l.nodeId !== undefined && l.nodeId !== null && String(l.nodeId) !== "")
          .map((l) => ({ nodeId: String(l.nodeId), weight: canvasClamp(toNum(l.weight, 1), 0, 2) }));
        out.wfModel = String(q.wfModel || "");
      }
      return out;
    }

    function canvasQuickLabel(q, models, quickTemplate) {
      const desc = canvasIsObj(quickTemplate) ? quickTemplate : null;
      if (q && q.workflowId) {
        const nm = (desc && (desc.label || desc.name)) || q.workflowId;
        return `${tc("mode.quick")} · ${nm}`;
      }
      const fam = canvasFamilyOf(models, q && q.family);
      const model = (q && q.base && q.base.model) || "";
      return `${(fam && fam.label) || (q && q.family) || tc("mode.quick")} · ${model || "—"}`;
    }

    function canvasImageUrl(img) {
      if (!canvasIsObj(img) || !img.filename) return "";
      return `/prompt-board/img?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder || "")}&type=${encodeURIComponent(img.type || "output")}`;
    }

    /* —— 媒体输出（图片 / 视频 / 音频 / 3D）：统一走 /prompt-board/img，与出图同一代理 —— */

    const CANVAS_MEDIA_KINDS = { image: true, video: true, audio: true, model3d: true };
    const CANVAS_VIDEO_EXT = { mp4: true, webm: true, mkv: true, mov: true, m4v: true, avi: true, ogv: true };
    const CANVAS_AUDIO_EXT = { flac: true, mp3: true, opus: true, wav: true, ogg: true, m4a: true, aac: true };
    const CANVAS_MODEL_EXT = { glb: true, gltf: true, obj: true, fbx: true, stl: true, ply: true, usd: true, usdz: true };

    /** 单条媒体缺 kind（旧快照 / 手写 mock）时按扩展名兜底。 */
    function canvasMediaKindOfItem(item) {
      const k = item && typeof item.kind === "string" ? item.kind.toLowerCase() : "";
      if (CANVAS_MEDIA_KINDS[k]) return k;
      const fn = String((item && item.filename) || "");
      const m = fn.toLowerCase().match(/\.([a-z0-9]+)(?:[?#].*)?$/);
      const ext = m ? m[1] : "";
      if (CANVAS_VIDEO_EXT[ext]) return "video";
      if (CANVAS_AUDIO_EXT[ext]) return "audio";
      if (CANVAS_MODEL_EXT[ext]) return "model3d";
      return "image";
    }

    /**
     * 任务产出的统一媒体数组：优先 job.media（Host 新快照），
     * 没有 media 的旧快照从 job.images 兜底推导；按 filename+subfolder+type 去重。
     */
    function canvasJobMedia(job) {
      if (!canvasIsObj(job)) return [];
      const out = [];
      const seen = {};
      const add = (item) => {
        if (!canvasIsObj(item)) return;
        if (typeof item.filename !== "string" || !item.filename) return;
        const kind = canvasMediaKindOfItem(item);
        const subfolder = typeof item.subfolder === "string" ? item.subfolder : "";
        const type = typeof item.type === "string" && item.type ? item.type : "output";
        const key = type + "|" + subfolder + "|" + item.filename;
        if (seen[key]) return;
        seen[key] = true;
        out.push({ kind, filename: item.filename, subfolder, type });
      };
      if (Array.isArray(job.media)) {
        for (const m of job.media) {
          if (out.length >= 64) break;
          add(m);
        }
      }
      if (Array.isArray(job.images)) {
        for (const m of job.images) {
          if (out.length >= 64) break;
          add(m);
        }
      }
      return out;
    }

    /** 3D 预览只支持 .glb（手写 GLB 解析 + WebGL 渲染），其余扩展名优雅降级。 */
    function canvasCanPreviewModel(filename) {
      return /\.glb$/i.test(String(filename || "").trim());
    }

    function canvasProgressPercent(p) {
      if (p === null || p === undefined) return null;
      let v = null;
      if (typeof p === "number") v = p <= 1 ? p * 100 : p;
      else if (canvasIsObj(p)) {
        if (typeof p.percent === "number") v = p.percent;
        else if (typeof p.pct === "number") v = p.pct;
        else if (typeof p.value === "number" && typeof p.max === "number" && p.max > 0) v = (p.value / p.max) * 100;
        else if (typeof p.progress === "number") v = p.progress <= 1 ? p.progress * 100 : p.progress;
      }
      if (v === null || !Number.isFinite(v)) return null;
      return Math.round(canvasClamp(v, 0, 100));
    }

    /** 输出卡片要展示的「最近一个 job」：优先用户的运行中任务，否则最近完成的。 */
    function canvasLatestJob(queue) {
      const q = canvasIsObj(queue) ? queue : {};
      const running = canvasIsObj(q.running) ? q.running : null;
      if (running && running.source === "user") return { job: running, running: true };
      const recent = Array.isArray(q.recent) ? q.recent.filter(canvasIsObj).slice() : [];
      recent.sort((a, b) => canvasTs(b.finishedAt || b.startedAt || b.createdAt) - canvasTs(a.finishedAt || a.startedAt || a.createdAt));
      if (recent.length) return { job: recent[0], running: false };
      if (running) return { job: running, running: true };
      return null;
    }

    /* ------------------------------------------------------------ 画布：节点图（UI 格式）工具 */

    const CANVAS_SEED_WIDGETS = new Set(["seed", "noise_seed"]);
    const CANVAS_WIDGET_SCALARS = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COLOR"]);

    function canvasPortKey(kind, id, extra) {
      return JSON.stringify([kind, String(id), extra]);
    }
    function canvasOutKey(id, slot) {
      return canvasPortKey("out", id, toNum(slot, 0));
    }
    function canvasInKey(id, name) {
      return canvasPortKey("in", id, String(name));
    }

    function canvasLinkId(v) {
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string" && v.trim() !== "") {
        const n = Number(v);
        return Number.isFinite(n) ? n : v;
      }
      return null;
    }

    function canvasIdOut(id) {
      const s = String(id);
      const n = Number(s);
      return Number.isInteger(n) && String(n) === s ? n : id;
    }

    function canvasTypesCompatible(a, b) {
      // 与 ComfyUI 前端一致：两侧转小写后再比（类型混写如 Image / IMAGE 不该误拦）
      const sa = String(a || "*").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
      const sb = String(b || "*").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
      if (!sa.length || !sb.length || sa.indexOf("*") >= 0 || sb.indexOf("*") >= 0) return true;
      return sa.some((x) => sb.indexOf(x) >= 0);
    }

    /** 输入端口类型判定（连线判定与连线中高亮共用，避免两处口径漂移）。 */
    function canvasResolveInputType(dstNode, name, schema) {
      const ins = Array.isArray(dstNode && dstNode.inputs) ? dstNode.inputs : [];
      const ex = ins.find((i) => i && i.name === name);
      if (ex && ex.type) return String(ex.type);
      if (schema) {
        const ss = Array.isArray(schema.inputs) ? schema.inputs.find((x) => x && x.name === name) : null;
        if (ss && ss.type) return String(ss.type);
        const ww = Array.isArray(schema.widgets) ? schema.widgets.find((x) => x && x.name === name) : null;
        if (ww) return ww.kind === "combo" ? "COMBO" : String(ww.type || "*");
      }
      return "*";
    }

    /** 新连线 fromId → toId 会不会形成环：看 toId 沿现有连线能否走回 fromId。 */
    function canvasWouldCreateCycle(graph, fromId, toId) {
      const links = Array.isArray(graph && graph.links) ? graph.links : [];
      const target = String(fromId);
      const seen = new Set();
      const stack = [String(toId)];
      while (stack.length) {
        const cur = stack.pop();
        if (cur === target) return true;
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const l of links) {
          if (l && String(l[1]) === cur) stack.push(String(l[3]));
        }
      }
      return false;
    }

    function canvasLinkPath(x1, y1, x2, y2) {
      const dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
      return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    }

    /**
     * /object_info → 前端 schema 字典。
     * 输入顺序 = input.required 键序 + input.optional 键序（JS 对象保序）。
     * 返回 { [type]: { type, category, description, widgets:[...], inputs:[...], outputs:[...] } }
     */
    function canvasBuildSchemas(objectInfo) {
      const out = {};
      if (!canvasIsObj(objectInfo)) return out;
      for (const type of Object.keys(objectInfo)) {
        const def = objectInfo[type];
        if (!canvasIsObj(def)) continue;
        const input = canvasIsObj(def.input) ? def.input : {};
        const req = canvasIsObj(input.required) ? input.required : {};
        const opt = canvasIsObj(input.optional) ? input.optional : {};
        const widgets = [];
        const inputs = [];
        const seen = new Set();

        const add = (key, spec, required) => {
          if (!key || seen.has(key)) return;
          seen.add(key);
          if (!Array.isArray(spec)) {
            inputs.push({ name: key, type: typeof spec === "string" ? spec : "*", required: !!required });
            return;
          }
          const t = spec[0];
          const o = canvasIsObj(spec[1]) ? spec[1] : {};
          // UI 展示型只读控件（如 ResolutionSelector.preview / RESOLUTION_PREVIEW）：
          // 由其它控件算出、不提交给 API，也不进 widgets_values（与 canvas-uiapi/widgetOrder 同判据）
          if (o.ratio_widget !== undefined || t === "RESOLUTION_PREVIEW") return;
          const k = canvasSchemaKindOf(t, o);
          if (!k) {
            const tname = Array.isArray(t) ? "COMBO" : (typeof t === "string" ? t : "*");
            inputs.push({ name: key, type: tname, required: !!required });
            return;
          }
          if (k.kind === "combo") {
            const options = Array.isArray(k.options) ? k.options.slice() : [];
            widgets.push({ name: key, kind: "combo", options, default: canvasWidgetDefault("combo", o, options) });
            return;
          }
          const min = Number(o.min), max = Number(o.max), step = Number(o.step);
          widgets.push({
            name: key,
            kind: k.kind,
            type: typeof t === "string" ? t : (Array.isArray(t) ? "COMBO" : "*"),
            default: canvasWidgetDefault(k.kind, o, null),
            min: o.min !== undefined && o.min !== null && Number.isFinite(min) ? min : undefined,
            max: o.max !== undefined && o.max !== null && Number.isFinite(max) ? max : undefined,
            step: o.step !== undefined && o.step !== null && Number.isFinite(step) ? step : undefined,
          });
        };

        for (const key of Object.keys(req)) add(key, req[key], true);
        for (const key of Object.keys(opt)) add(key, opt[key], false);

        const outsRaw = Array.isArray(def.output) ? def.output : [];
        const outNames = Array.isArray(def.output_name) ? def.output_name : [];
        const outputs = outsRaw.map((t, i) => ({
          name: (typeof outNames[i] === "string" && outNames[i]) ? outNames[i] : (typeof t === "string" ? t : `out${i}`),
          type: typeof t === "string" ? t : "*",
        }));

        out[type] = {
          type,
          category: typeof def.category === "string" ? def.category : "",
          description: typeof def.description === "string" ? def.description : "",
          widgets,
          inputs,
          outputs,
        };
      }
      return out;
    }

    /** 单个输入 spec 是 widget 还是 socket；是 widget 时给出控件类型。 */
    function canvasSchemaKindOf(t, opts) {
      const o = opts || {};
      if (Array.isArray(t)) return { kind: "combo", options: t };
      const ts = typeof t === "string" ? t : "";
      if (ts.indexOf("AUTOGROW") >= 0) return null; // 一组连线口，不是 widget
      if (o.forceInput === true) return null;
      const byOpt = o.socketless === true || !!o.widgetType;
      if (Array.isArray(o.options) && (ts === "COMBO" || ts.indexOf("COMBO_") === 0 || ts.indexOf("COMFY_") === 0 || byOpt)) {
        return { kind: "combo", options: o.options };
      }
      if (ts === "COMBO") return { kind: "combo", options: [] };
      if (ts.indexOf("COMBO_") === 0 || ts.indexOf("COMFY_") === 0 || byOpt) return { kind: "text" };
      if (ts === "INT" || ts === "FLOAT") return { kind: "number" };
      if (ts === "STRING") return { kind: o.multiline ? "multiline" : "text" };
      if (ts === "BOOLEAN") return { kind: "bool" };
      if (ts === "COLOR") return { kind: "color" };
      return null;
    }

    function canvasWidgetDefault(kind, opts, options) {
      const o = opts || {};
      const dv = o.default;
      if (kind === "combo") {
        const arr = Array.isArray(options) ? options : [];
        if (dv !== undefined && dv !== null) {
          const hit = arr.find((x) => String(x) === String(dv));
          if (hit !== undefined) return hit;
        }
        return arr.length ? arr[0] : "";
      }
      if (kind === "number") {
        const n = Number(dv);
        return dv !== undefined && dv !== null && dv !== "" && Number.isFinite(n) ? n : 0;
      }
      if (kind === "bool") return dv === true || dv === "true" || dv === 1 || dv === "1";
      if (kind === "text" || kind === "multiline" || kind === "color") {
        return dv === undefined || dv === null ? "" : String(dv);
      }
      return "";
    }

    function canvasWidgetDefaults(schema) {
      const o = {};
      if (!schema || !Array.isArray(schema.widgets)) return o;
      for (const w of schema.widgets) o[w.name] = w.default;
      return o;
    }

    function canvasWidgetsValuesOf(node, schema) {
      const named = canvasIsObj(node.widgets_values_named) ? node.widgets_values_named : {};
      const out = [];
      for (const w of (schema && schema.widgets) || []) {
        let v = named[w.name];
        if (v === undefined) v = w.default;
        out.push(v);
        // seed / noise_seed 后面那个前端专属控件（control_after_generate）占一位、不进 API
        if (CANVAS_SEED_WIDGETS.has(w.name)) out.push("fixed");
      }
      return out;
    }

    /**
     * 归一化节点图（读入 UI 工作流 / localStorage 都走这里）：
     *  - links 支持数组格式与对象格式，统一成 [linkId, originId, originSlot, targetId, targetSlot, type]
     *  - 节点 id / 连线端点 id 统一为字符串；连线 id 保持数字（非数字保留原串）
     *  - 以 links 为准重建两端引用（inputs[].link / outputs[].links）
     */
    function canvasNormalizeGraph(raw) {
      const g = canvasIsObj(raw) ? raw : {};
      const nodesRaw = Array.isArray(g.nodes) ? g.nodes : [];
      const linksRaw = Array.isArray(g.links) ? g.links : [];
      const nodes = [];
      const ids = new Set();
      for (const n of nodesRaw) {
        if (!canvasIsObj(n)) continue;
        const id = n.id === undefined || n.id === null ? "" : String(n.id);
        if (!id || ids.has(id)) continue;
        ids.add(id);
        const pos = Array.isArray(n.pos) && n.pos.length >= 2 ? [toNum(n.pos[0], 0), toNum(n.pos[1], 0)] : [0, 0];
        const inputs = (Array.isArray(n.inputs) ? n.inputs : []).filter(canvasIsObj).map((i) => ({
          name: canvasStr(i.name, ""),
          type: canvasStr(i.type, "*") || "*",
          link: i.link === null || i.link === undefined ? null : canvasLinkId(i.link),
        })).filter((i) => i.name);
        const outputs = (Array.isArray(n.outputs) ? n.outputs : []).filter(canvasIsObj).map((o) => ({
          name: canvasStr(o.name, ""),
          type: canvasStr(o.type, "*") || "*",
          links: Array.isArray(o.links) ? o.links.map(canvasLinkId).filter((x) => x !== null) : [],
        }));
        const node = {
          id,
          type: canvasStr(n.type, "") || "Unknown",
          pos,
          inputs,
          outputs,
          widgets_values_named: canvasIsObj(n.widgets_values_named) ? Object.assign({}, n.widgets_values_named) : null,
          flags: canvasIsObj(n.flags) ? Object.assign({}, n.flags) : {},
          mode: Number.isFinite(Number(n.mode)) ? Number(n.mode) : 0,
          order: Number.isFinite(Number(n.order)) ? Number(n.order) : 0,
        };
        if (canvasStr(n.title, "")) node.title = canvasStr(n.title, "");
        // 画布自带的颜色标记（只影响显示；白名单校验，坏值不回读）
        if (typeof n._pbxColor === "string" && /^#[0-9a-fA-F]{6}$/.test(n._pbxColor)) node._pbxColor = n._pbxColor;
        // 子图展开标记（展开/落盘回读后仍能识别节点来自哪个子图、链上祖先是谁，用于防环）
        if (canvasIsObj(n._pbxSubgraph)) {
          const sb = n._pbxSubgraph;
          node._pbxSubgraph = {
            id: canvasStr(sb.id, ""),
            name: canvasStr(sb.name, ""),
            instance: canvasStr(sb.instance, ""),
            chain: Array.isArray(sb.chain)
              ? sb.chain.map((x) => canvasStr(x, "")).filter(Boolean).slice(0, 32)
              : [],
          };
        }
        if (Array.isArray(n.size) && n.size.length >= 2) node.size = [toNum(n.size[0], 260), toNum(n.size[1], 140)];
        if (Array.isArray(n.widgets_values)) node.widgets_values = n.widgets_values.slice();
        nodes.push(node);
      }

      const links = [];
      const seenLid = new Set();
      for (const l of linksRaw) {
        let lid = null, from = "", fromSlot = 0, to = "", toSlot = 0, type = "*";
        if (Array.isArray(l)) {
          lid = canvasLinkId(l[0]);
          from = l[1] === undefined || l[1] === null ? "" : String(l[1]);
          fromSlot = toNum(l[2], 0);
          to = l[3] === undefined || l[3] === null ? "" : String(l[3]);
          toSlot = toNum(l[4], 0);
          type = canvasStr(l[5], "*") || "*";
        } else if (canvasIsObj(l)) {
          lid = canvasLinkId(l.id);
          from = l.origin_id === undefined || l.origin_id === null ? "" : String(l.origin_id);
          fromSlot = toNum(l.origin_slot, 0);
          to = l.target_id === undefined || l.target_id === null ? "" : String(l.target_id);
          toSlot = toNum(l.target_slot, 0);
          type = canvasStr(l.type, "*") || "*";
        }
        if (lid === null || !from || !to || seenLid.has(lid)) continue;
        seenLid.add(lid);
        links.push([lid, from, fromSlot, to, toSlot, type]);
      }

      const byId = new Map(nodes.map((n) => [n.id, n]));
      for (const n of nodes) {
        for (const inp of n.inputs) inp.link = null;
        for (const o of n.outputs) o.links = [];
      }
      const goodLinks = [];
      for (const l of links) {
        const src = byId.get(l[1]);
        const dst = byId.get(l[3]);
        if (!src || !dst) continue;
        if (!src.outputs[l[2]]) continue;
        if (l[4] < 0 || l[4] >= dst.inputs.length) continue;
        goodLinks.push(l);
        dst.inputs[l[4]].link = l[0];
        src.outputs[l[2]].links.push(l[0]);
      }

      let lastNode = Math.max(0, toNum(g.last_node_id, 0));
      let lastLink = Math.max(0, toNum(g.last_link_id, 0));
      for (const n of nodes) {
        const num = Number(n.id);
        if (Number.isFinite(num) && num > lastNode) lastNode = num;
      }
      for (const l of goodLinks) {
        const num = Number(l[0]);
        if (Number.isFinite(num) && num > lastLink) lastLink = num;
      }
      const out = {
        nodes,
        links: goodLinks,
        last_node_id: Math.floor(lastNode),
        last_link_id: Math.floor(lastLink),
        version: Number.isFinite(Number(g.version)) ? Number(g.version) : 0.4,
      };
      if (canvasIsObj(g.definitions)) out.definitions = g.definitions;
      if (canvasIsObj(g.extra)) out.extra = g.extra;
      return out;
    }

    function canvasIsUiGraph(raw) {
      return canvasIsObj(raw) && Array.isArray(raw.nodes);
    }

    function canvasApiSource(raw) {
      if (!canvasIsObj(raw)) return null;
      if (canvasIsObj(raw.prompt) && !raw.class_type) return raw.prompt;
      return raw;
    }

    function canvasIsApiPrompt(raw) {
      const src = canvasApiSource(raw);
      if (!canvasIsObj(src)) return false;
      const keys = Object.keys(src);
      if (!keys.length) return false;
      return keys.some((k) => canvasIsObj(src[k]) && typeof src[k].class_type === "string" && canvasIsObj(src[k].inputs));
    }

    /** 导入 UI 工作流：把位置数组 widgets_values 按 schema 的 widget 顺序映射成 widgets_values_named。 */
    function canvasImportUi(raw, schemas) {
      const g = canvasNormalizeGraph(raw);
      const sch = canvasIsObj(schemas) ? schemas : {};
      for (const n of g.nodes) {
        const sc = sch[n.type];
        if (!sc) continue;
        if (!n.outputs.length && sc.outputs.length) {
          n.outputs = sc.outputs.map((o) => ({ name: o.name, type: o.type, links: [] }));
        }
        const hasNamed = canvasIsObj(n.widgets_values_named) && Object.keys(n.widgets_values_named).length > 0;
        if (hasNamed) {
          delete n.widgets_values;
          continue;
        }
        const named = {};
        if (Array.isArray(n.widgets_values)) {
          let pos = 0;
          for (const w of sc.widgets) {
            if (pos >= n.widgets_values.length) break;
            named[w.name] = n.widgets_values[pos];
            pos += 1;
            if (CANVAS_SEED_WIDGETS.has(w.name)) pos += 1; // 跳过 seed 后面的 control_after_generate
          }
        } else if (n.widgets_values !== undefined && n.widgets_values !== null && sc.widgets.length === 1) {
          named[sc.widgets[0].name] = n.widgets_values;
        }
        n.widgets_values_named = named;
        delete n.widgets_values;
      }
      return g;
    }

    /** API prompt → 节点图：字面量进 named，[id, slot] 变连线，按依赖层级自动布局。 */
    function canvasApiToGraph(raw, schemas) {
      const sch = canvasIsObj(schemas) ? schemas : {};
      const src = canvasApiSource(raw);
      if (!canvasIsObj(src)) throw new Error(tc("fc.unrecognized"));
      const entries = Object.entries(src).filter(([, v]) => canvasIsObj(v) && typeof v.class_type === "string" && canvasIsObj(v.inputs));
      if (!entries.length) throw new Error(tc("fc.unrecognized"));
      const nodes = [];
      const byId = new Map();
      for (const [key, v] of entries) {
        const id = String(key);
        const type = v.class_type;
        const sc = sch[type] || null;
        const node = {
          id,
          type,
          pos: [0, 0],
          inputs: [],
          outputs: sc ? sc.outputs.map((o) => ({ name: o.name, type: o.type, links: [] })) : [],
          widgets_values_named: {},
          flags: {},
          mode: 0,
          order: nodes.length,
        };
        if (canvasIsObj(v._meta) && typeof v._meta.title === "string" && v._meta.title) node.title = v._meta.title;
        nodes.push(node);
        byId.set(id, node);
      }
      const inputTypeOf = (node, name) => {
        const sc = sch[node.type];
        if (sc) {
          const s = sc.inputs.find((x) => x.name === name);
          if (s) return s.type || "*";
          const w = sc.widgets.find((x) => x.name === name);
          if (w) return w.kind === "combo" ? "COMBO" : (w.type || "*");
        }
        return "*";
      };
      const pendingLinks = [];
      for (const [key, v] of entries) {
        const node = byId.get(String(key));
        if (!node) continue;
        for (const [inName, val] of Object.entries(v.inputs || {})) {
          const isLink = Array.isArray(val) && val.length === 2
            && (typeof val[0] === "string" || typeof val[0] === "number")
            && typeof val[1] === "number" && Number.isInteger(val[1])
            && Object.prototype.hasOwnProperty.call(src, String(val[0]));
          if (isLink) pendingLinks.push({ from: String(val[0]), slot: val[1], toNode: node, toName: inName });
          else node.widgets_values_named[inName] = val;
        }
      }
      const links = [];
      let linkSeq = 0;
      for (const pl of pendingLinks) {
        const srcNode = byId.get(pl.from);
        if (!srcNode) continue;
        while (srcNode.outputs.length <= pl.slot) {
          srcNode.outputs.push({ name: `out${srcNode.outputs.length}`, type: "*", links: [] });
        }
        let idx = pl.toNode.inputs.findIndex((i) => i.name === pl.toName);
        if (idx < 0) {
          pl.toNode.inputs.push({ name: pl.toName, type: inputTypeOf(pl.toNode, pl.toName), link: null });
          idx = pl.toNode.inputs.length - 1;
        }
        linkSeq += 1;
        const stype = (srcNode.outputs[pl.slot] && srcNode.outputs[pl.slot].type) || inputTypeOf(pl.toNode, pl.toName) || "*";
        const link = [linkSeq, srcNode.id, pl.slot, pl.toNode.id, idx, stype];
        links.push(link);
        srcNode.outputs[pl.slot].links.push(linkSeq);
        pl.toNode.inputs[idx].link = linkSeq;
      }
      // 最长路径分层（迭代 N 轮封顶，环也能收敛）
      const depth = new Map(nodes.map((n) => [n.id, 0]));
      for (let iter = 0; iter < nodes.length; iter++) {
        let changed = false;
        for (const l of links) {
          const a = depth.get(l[1]);
          const b = depth.get(l[3]);
          if (a === undefined || b === undefined) continue;
          if (b < a + 1 && a + 1 < nodes.length) { depth.set(l[3], a + 1); changed = true; }
        }
        if (!changed) break;
      }
      const rows = new Map();
      for (const n of nodes) {
        const d = depth.get(n.id) || 0;
        const row = rows.get(d) || 0;
        rows.set(d, row + 1);
        n.pos = [40 + d * 320, 40 + row * 240];
      }
      let lastNode = 0;
      for (const n of nodes) {
        const num = Number(n.id);
        if (Number.isFinite(num) && num > lastNode) lastNode = num;
      }
      return { nodes, links, last_node_id: Math.floor(lastNode), last_link_id: linkSeq, version: 0.4 };
    }

    /** 内部图 → ComfyUI UI 格式（导出工作流 / 转换 API / 提交运行都用它）。 */
    function canvasBuildUiExport(graph, schemas) {
      const g = canvasNormalizeGraph(graph);
      const sch = canvasIsObj(schemas) ? schemas : {};
      const nodes = g.nodes.map((n, index) => {
        const sc = sch[n.type] || null;
        const named = canvasIsObj(n.widgets_values_named) ? Object.assign({}, n.widgets_values_named) : {};
        const inputs = (n.inputs || []).map((i) => {
          const inp = {
            name: i.name,
            type: i.type || "*",
            link: i.link === null || i.link === undefined ? null : canvasIdOut(i.link),
          };
          if (sc && sc.widgets.some((w) => w.name === i.name)) inp.widget = { name: i.name };
          return inp;
        });
        const outputs = (n.outputs || []).map((o, idx) => ({
          name: o.name || `out${idx}`,
          type: o.type || "*",
          links: (o.links || []).map(canvasIdOut),
          slot_index: idx,
        }));
        const values = sc ? canvasWidgetsValuesOf(n, sc) : (Array.isArray(n.widgets_values) ? n.widgets_values.slice() : []);
        const out = {
          id: canvasIdOut(n.id),
          type: n.type,
          pos: [Math.round(n.pos[0]), Math.round(n.pos[1])],
          size: Array.isArray(n.size) ? n.size.slice() : [260, 140],
          flags: n.flags || {},
          order: n.order || index,
          mode: n.mode || 0,
          inputs,
          outputs,
          properties: { "Node name for S&R": n.type },
          widgets_values: values,
          widgets_values_named: named,
        };
        if (n.title) out.title = n.title;
        return out;
      });
      const links = g.links.map((l) => [canvasIdOut(l[0]), canvasIdOut(l[1]), l[2], canvasIdOut(l[3]), l[4], l[5] || "*"]);
      return {
        last_node_id: g.last_node_id || 0,
        last_link_id: g.last_link_id || 0,
        nodes,
        links,
        groups: [],
        config: {},
        extra: g.extra || {},
        ...(g.definitions ? { definitions: g.definitions } : {}),
        version: g.version || 0.4,
      };
    }

    function canvasNextNodeId(graph) {
      const nodes = graph && Array.isArray(graph.nodes) ? graph.nodes : [];
      let max = 0;
      for (const n of nodes) {
        const num = Number(n.id);
        if (Number.isFinite(num) && num > max) max = num;
      }
      let next = Math.floor(max) + 1;
      while (nodes.some((n) => String(n.id) === String(next))) next += 1;
      return String(next);
    }

    function canvasNextLinkId(graph) {
      const links = graph && Array.isArray(graph.links) ? graph.links : [];
      let max = Math.max(0, toNum(graph && graph.last_link_id, 0));
      for (const l of links) {
        const num = Number(l && l[0]);
        if (Number.isFinite(num) && num > max) max = num;
      }
      return Math.floor(max) + 1;
    }

    /* PBX-SUBGRAPH-PURE-BEGIN
     * 子图可视化展开的纯函数核心：不读 DOM、不依赖 React / tc，只吃 graph + schemas，
     * 返回新 graph 或结构化错误码/告警。与 Host lib/canvas-uiapi.js 的 resolveOrigin 保持
     * 同一口径（Reroute / Primitive 字面量 / mode 2 静音 / mode 4 旁路 / 嵌套实例输出 / 环防护）。
     * scripts/check-canvas-subgraph.mjs 会从 client.js 抽取本段在 Node 里直接跑单测。
     */
    const CANVAS_SG_UI_ONLY = new Set([
      "MarkdownNote", "Note", "Reroute", "PrimitiveNode",
      "ImageCompare", "Painter", "PreviewBridge", "MaskPreview",
    ]);
    const CANVAS_SG_UI_STATE_INPUTS = new Set(["compare_view", "editor_state", "last_incoming", "bounding_boxes"]);
    const CANVAS_SG_SEED_WIDGETS = new Set(["seed", "noise_seed"]);
    const CANVAS_SG_COLORS = ["#5b8fd6", "#3ecf8e", "#e0a838", "#9a6bd6", "#38b6c0", "#d05a48"];

    function sgIsObj(v) {
      return !!v && typeof v === "object" && !Array.isArray(v);
    }
    function sgNum(v, d) {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    }
    function sgStr(v, d) {
      return v === undefined || v === null ? d : String(v);
    }

    /** definitions.subgraphs → Map<id, 子图定义>。 */
    function canvasSubgraphDefs(graph) {
      const out = new Map();
      const defs = graph && sgIsObj(graph.definitions) && Array.isArray(graph.definitions.subgraphs)
        ? graph.definitions.subgraphs : [];
      for (const sg of defs) {
        if (!sg || sg.id === undefined || sg.id === null) continue;
        out.set(String(sg.id), sg);
      }
      return out;
    }
    function canvasSubgraphDefOf(graph, type) {
      return canvasSubgraphDefs(graph).get(String(type)) || null;
    }
    function canvasSubgraphNameOf(def, type) {
      return String((def && (def.name || def.id)) || type || "");
    }
    function canvasSubgraphColorOf(type) {
      const s = String(type || "");
      let h = 0;
      for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
      return CANVAS_SG_COLORS[h % CANVAS_SG_COLORS.length];
    }
    function canvasSubgraphNodes(graph) {
      const defs = canvasSubgraphDefs(graph);
      const nodes = graph && Array.isArray(graph.nodes) ? graph.nodes : [];
      return nodes.filter((n) => n && defs.has(String(n.type)));
    }

    function sgCopyNode(n) {
      const out = Object.assign({}, n || {});
      out.id = sgStr(n && n.id, "");
      out.type = sgStr(n && n.type, "Unknown") || "Unknown";
      out.pos = Array.isArray(n && n.pos) ? [sgNum(n.pos[0], 0), sgNum(n.pos[1], 0)] : [0, 0];
      out.inputs = Array.isArray(n && n.inputs)
        ? n.inputs.filter(sgIsObj).map((i) => Object.assign({}, i, {
            name: sgStr(i.name, ""), type: sgStr(i.type, "*") || "*",
            link: i.link === undefined || i.link === null ? null : i.link,
          }))
        : [];
      out.outputs = Array.isArray(n && n.outputs)
        ? n.outputs.filter(sgIsObj).map((o) => Object.assign({}, o, {
            name: sgStr(o.name, ""), type: sgStr(o.type, "*") || "*",
            links: Array.isArray(o.links) ? o.links.slice() : [],
          }))
        : [];
      out.widgets_values_named = sgIsObj(n && n.widgets_values_named) ? Object.assign({}, n.widgets_values_named) : null;
      out.flags = sgIsObj(n && n.flags) ? Object.assign({}, n.flags) : {};
      out.mode = sgNum(n && n.mode, 0);
      out.order = sgNum(n && n.order, 0);
      if (n && Array.isArray(n.widgets_values)) out.widgets_values = n.widgets_values.slice();
      if (n && Array.isArray(n.size)) out.size = [sgNum(n.size[0], 260), sgNum(n.size[1], 140)];
      return out;
    }

    /** 解析对象/数组两种形式的 links（画布内部 links 与子图定义的 links 都兼容）。 */
    function sgReadLinks(links) {
      const out = [];
      for (const l of links || []) {
        let id, from, slot, to, toSlot, type;
        if (Array.isArray(l)) {
          id = l[0]; from = l[1]; slot = l[2]; to = l[3]; toSlot = l[4]; type = l[5];
        } else if (sgIsObj(l)) {
          id = l.id; from = l.origin_id; slot = l.origin_slot; to = l.target_id; toSlot = l.target_slot; type = l.type;
        } else {
          continue;
        }
        if (id === undefined || id === null || from === undefined || from === null) continue;
        out.push({
          id,
          from: String(from),
          slot: sgNum(slot, 0),
          to: to === undefined || to === null ? "" : String(to),
          toSlot: sgNum(toSlot, 0),
          type: type || "*",
        });
      }
      return out;
    }

    function sgRawInputsOf(raw, def, schema) {
      if (raw && Array.isArray(raw.inputs) && raw.inputs.length) {
        return raw.inputs.map((i, idx) => ({
          name: sgStr(i && i.name, "") || ("input_" + idx),
          type: sgStr(i && i.type, "*") || "*",
        }));
      }
      if (def && Array.isArray(def.inputs)) {
        return def.inputs.map((i, idx) => ({
          name: sgStr(i && i.name, "") || ("input_" + idx),
          type: sgStr(i && i.type, "*") || "*",
        }));
      }
      if (schema && Array.isArray(schema.inputs)) {
        return schema.inputs.filter(sgIsObj).map((i, idx) => ({
          name: sgStr(i.name, "") || ("input_" + idx),
          type: sgStr(i.type, "*") || "*",
        }));
      }
      return [];
    }
    function sgRawOutputsOf(raw, def, schema) {
      if (raw && Array.isArray(raw.outputs) && raw.outputs.length) {
        return raw.outputs.map((o, idx) => ({
          name: sgStr(o && o.name, "") || ("out" + idx),
          type: sgStr(o && o.type, "*") || "*",
        }));
      }
      if (def && Array.isArray(def.outputs)) {
        return def.outputs.map((o, idx) => ({
          name: sgStr(o && o.name, "") || ("out" + idx),
          type: sgStr(o && o.type, "*") || "*",
        }));
      }
      if (schema && Array.isArray(schema.outputs)) {
        return schema.outputs.filter(sgIsObj).map((o, idx) => ({
          name: sgStr(o.name, "") || ("out" + idx),
          type: sgStr(o.type, "*") || "*",
        }));
      }
      return [];
    }

    /** 子图内部节点的 widgets_values → 画布的 widgets_values_named（与 canvasImportUi 同一位置对齐判据）。 */
    function sgNodeWidgetsOf(raw, schema) {
      const rawNamed = sgIsObj(raw && raw.widgets_values_named) ? Object.assign({}, raw.widgets_values_named) : null;
      const wv = raw ? raw.widgets_values : undefined;
      if (schema) {
        const named = rawNamed && Object.keys(rawNamed).length ? Object.assign({}, rawNamed) : {};
        if (!rawNamed || !Object.keys(rawNamed).length) {
          const widgets = Array.isArray(schema.widgets) ? schema.widgets : [];
          if (Array.isArray(wv)) {
            let pos = 0;
            for (const w of widgets) {
              if (pos >= wv.length) break;
              named[w.name] = wv[pos];
              pos += 1;
              if (CANVAS_SG_SEED_WIDGETS.has(w.name)) pos += 1;
            }
          } else if (wv !== undefined && wv !== null && widgets.length === 1) {
            named[widgets[0].name] = wv;
          }
        }
        return { named, rawWidgets: undefined };
      }
      return {
        named: rawNamed,
        rawWidgets: Array.isArray(wv) ? wv.slice() : (wv === undefined ? undefined : wv),
      };
    }

    function sgSetLiteral(node, name, value) {
      if (!sgIsObj(node.widgets_values_named)) node.widgets_values_named = {};
      node.widgets_values_named[name] = value;
    }

    function sgInputTypeOf(node, slot, schema) {
      const inp = Array.isArray(node.inputs) ? node.inputs[slot] : null;
      if (inp && inp.type) return inp.type;
      if (schema) {
        if (Array.isArray(schema.inputs) && schema.inputs[slot] && schema.inputs[slot].type) return schema.inputs[slot].type;
        if (Array.isArray(schema.widgets) && schema.widgets[slot]) {
          const w = schema.widgets[slot];
          return w.kind === "combo" ? "COMBO" : (w.type || "*");
        }
      }
      return "*";
    }

    function sgRebuildRefs(nodes, links) {
      const byId = new Map((nodes || []).map((n) => [String(n.id), n]));
      for (const n of nodes || []) {
        for (const inp of n.inputs || []) inp.link = null;
        for (const out of n.outputs || []) out.links = [];
      }
      const good = [];
      for (const l of links || []) {
        const lid = l[0], from = String(l[1]), fromSlot = sgNum(l[2], 0), to = String(l[3]), toSlot = sgNum(l[4], 0);
        const type = l[5] || "*";
        const src = byId.get(from);
        const dst = byId.get(to);
        if (!src || !dst) continue;
        while (!src.outputs[fromSlot]) {
          src.outputs.push({ name: "out" + src.outputs.length, type, links: [] });
        }
        if (!Array.isArray(src.outputs[fromSlot].links)) src.outputs[fromSlot].links = [];
        while (!dst.inputs[toSlot]) {
          dst.inputs.push({ name: "input_" + dst.inputs.length, type, link: null });
        }
        if (!src.outputs[fromSlot].type) src.outputs[fromSlot].type = type;
        if (!dst.inputs[toSlot].type) dst.inputs[toSlot].type = type;
        src.outputs[fromSlot].links.push(lid);
        dst.inputs[toSlot].link = lid;
        good.push([lid, from, fromSlot, to, toSlot, type]);
      }
      return good;
    }

    /**
     * 展开一个子图实例（单层）：
     *  - 内部真实节点换成画布节点 id `${实例id}/${内部id}`，保留 mode / 标题前缀 / 子图颜色 / _pbxSubgraph 标记；
     *  - -10 子图输入接到父层实例该输入口所连来源（多个消费者各接一条 link），实例该口是 widget 字面量时写入内部控件；
     *  - 内部 links 的 linkId 重新分配；
     *  - 父层从实例输出口出发的 link 改接到内部输出源（追溯 Reroute / Primitive 字节量 / mode 2 / mode 4 / 嵌套实例输出）；
     *  - 移除实例节点及其旧 links，definitions 原样保留；
     *  - 定义循环引用（A→B→A / 自引用）按 _pbxSubgraph.chain 识别，跳过成环子实例并给 warning，绝不无限递归。
     * @returns {{ok:boolean, code?:string, graph?:object, expanded?:number, warnings?:object[], chain?:string[]}}
     */
    function canvasExpandSubgraphNode(graph, instanceId, schemas) {
      const sch = sgIsObj(schemas) ? schemas : {};
      if (!graph || !Array.isArray(graph.nodes)) return { ok: false, code: "missing" };
      const idStr = String(instanceId);
      const instNode = graph.nodes.find((n) => n && String(n.id) === idStr);
      if (!instNode) return { ok: false, code: "missing" };
      const defs = canvasSubgraphDefs(graph);
      const sg = defs.get(String(instNode.type));
      if (!sg) return { ok: false, code: "notSubgraph" };
      if (!Array.isArray(sg.nodes) || !sg.nodes.length) return { ok: false, code: "empty" };

      const type = String(instNode.type);
      const instChain = instNode._pbxSubgraph && Array.isArray(instNode._pbxSubgraph.chain)
        ? instNode._pbxSubgraph.chain.map((x) => String(x))
        : [];
      if (instChain.includes(type)) return { ok: false, code: "cycle" };
      const newChain = instChain.concat([type]);

      const rawNodes = sg.nodes.filter(sgIsObj);
      const rawById = new Map();
      for (const n of rawNodes) {
        const rid = sgStr(n.id, "");
        if (rid) rawById.set(rid, n);
      }
      const rawLinks = sgReadLinks(sg.links);
      const rawLinkById = new Map(rawLinks.map((l) => [String(l.id), l]));

      const parentLinks = sgReadLinks(graph.links);
      const parentLinkById = new Map(parentLinks.map((l) => [String(l.id), l]));
      const parentNodeById = new Map((graph.nodes || []).filter(Boolean).map((n) => [String(n.id), n]));

      const sgInputs = Array.isArray(sg.inputs) ? sg.inputs : [];
      const inputNames = sgInputs.map((x, i) => (x && x.name ? String(x.name) : ("input_" + i)));
      const instInputs = Array.isArray(instNode.inputs) ? instNode.inputs : [];
      const instInputByName = new Map();
      for (const inp of instInputs) if (inp && inp.name) instInputByName.set(String(inp.name), inp);
      const instValues = {};
      if (Array.isArray(instNode.widgets_values)) {
        instNode.widgets_values.forEach((v, i) => { if (i < inputNames.length) instValues[i] = v; });
      } else if (instNode.widgets_values !== undefined && instNode.widgets_values !== null && inputNames.length === 1) {
        instValues[0] = instNode.widgets_values;
      }
      if (sgIsObj(instNode.widgets_values_named)) {
        for (const [k, v] of Object.entries(instNode.widgets_values_named)) {
          const idx = inputNames.indexOf(k);
          if (idx >= 0) instValues[idx] = v;
        }
      }
      const parentSourceForSlot = (slot) => {
        const idx = sgNum(slot, 0);
        let inp = instInputByName.get(inputNames[idx]);
        if (!inp && idx < instInputs.length) inp = instInputs[idx];
        if (inp && inp.link !== null && inp.link !== undefined) {
          const pl = parentLinkById.get(String(inp.link));
          if (pl) return { kind: "ref", nodeId: pl.from, slot: pl.slot, type: pl.type || "*" };
          return { kind: "break", reason: "父层输入连线不存在" };
        }
        if (Object.prototype.hasOwnProperty.call(instValues, idx) && instValues[idx] !== undefined) {
          return { kind: "literal", value: instValues[idx] };
        }
        return { kind: "missing" };
      };

      const sgDisplay = canvasSubgraphNameOf(sg, type);
      const instColor = typeof instNode._pbxColor === "string" && /^#[0-9a-fA-F]{6}$/.test(instNode._pbxColor)
        ? instNode._pbxColor : canvasSubgraphColorOf(type);
      const instMode = sgNum(instNode.mode, 0);
      const warnings = [];
      const skippedInternal = new Map();
      const internalByRawId = new Map();
      const newNodes = [];

      for (const raw of rawNodes) {
        const rawId = sgStr(raw.id, "");
        if (!rawId) continue;
        const ntype = sgStr(raw.type, "");
        if (!ntype) { skippedInternal.set(rawId, "missingType"); continue; }
        if (CANVAS_SG_UI_ONLY.has(ntype)) { skippedInternal.set(rawId, "uiOnly"); continue; }
        const schema = sch[ntype] && sgIsObj(sch[ntype]) ? sch[ntype] : null;
        if (schema && Array.isArray(schema.inputs)
          && schema.inputs.some((i) => i && i.required && CANVAS_SG_UI_STATE_INPUTS.has(String(i.name)))) {
          skippedInternal.set(rawId, "uiState");
          continue;
        }
        const nestedDef = defs.get(ntype) || null;
        if (nestedDef && newChain.includes(ntype)) {
          skippedInternal.set(rawId, "cycle");
          warnings.push({ code: "cycle", nodeId: idStr + "/" + rawId, subgraph: ntype });
          continue;
        }
        const nInputs = sgRawInputsOf(raw, nestedDef, schema).map((i) => ({ name: i.name, type: i.type, link: null }));
        const nOutputs = sgRawOutputsOf(raw, nestedDef, schema).map((o) => ({ name: o.name, type: o.type, links: [] }));
        const wg = sgNodeWidgetsOf(raw, schema);
        const rawMode = sgNum(raw.mode, 0);
        const mode = instMode === 2 || instMode === 4
          ? instMode
          : ((rawMode === 2 || rawMode === 4) ? rawMode : 0);
        const baseTitle = raw.title ? String(raw.title) : ntype;
        const node = {
          id: idStr + "/" + rawId,
          type: ntype,
          pos: [0, 0],
          inputs: nInputs,
          outputs: nOutputs,
          widgets_values_named: wg.named,
          flags: sgIsObj(raw.flags) ? Object.assign({}, raw.flags) : {},
          mode,
          order: 0,
          title: sgDisplay + " · " + baseTitle,
          _pbxColor: instColor,
          _pbxSubgraph: { id: type, name: sgDisplay, instance: idStr, chain: newChain.slice() },
        };
        if (wg.rawWidgets !== undefined) node.widgets_values = wg.rawWidgets;
        if (Array.isArray(raw.size)) node.size = [sgNum(raw.size[0], 260), sgNum(raw.size[1], 140)];
        newNodes.push(node);
        internalByRawId.set(rawId, node);
      }
      if (!newNodes.length) {
        return {
          ok: false,
          code: warnings.some((w) => w.code === "cycle") ? "cycle" : "empty",
          warnings,
          chain: newChain,
        };
      }

      /* —— 保留原 graph 的其它节点（实例节点移除），并准备最终节点表 —— */
      const finalNodes = [];
      const finalNodeById = new Map();
      for (const n of graph.nodes || []) {
        if (!n || String(n.id) === idStr) continue;
        const copy = sgCopyNode(n);
        finalNodes.push(copy);
        finalNodeById.set(String(copy.id), copy);
      }
      for (const n of newNodes) {
        finalNodes.push(n);
        finalNodeById.set(String(n.id), n);
      }

      /* —— Host resolveOrigin 的前端等价实现：追溯 Reroute / Primitive / mode 2/4 / 嵌套实例 —— */
      const resolveInternal = (fromRaw, slot, seen) => {
        const from = String(fromRaw);
        if (from === "-10") return { kind: "slot", slot: sgNum(slot, 0) };
        if (from === "-20") return { kind: "break", reason: "-20" };
        const key = from + ":" + slot;
        if (seen.has(key)) return { kind: "break", reason: "cycle" };
        seen.add(key);
        const origin = rawById.get(from);
        if (!origin) return { kind: "break", reason: "missing" };
        const otype = sgStr(origin.type, "");
        if (!otype) return { kind: "break", reason: "missingType" };
        if (otype === "PrimitiveNode") {
          if (sgNum(origin.mode, 0) === 2) return { kind: "break", reason: "muted" };
          const wv = origin.widgets_values;
          const v = Array.isArray(wv) ? wv[0] : wv;
          if (v === undefined) return { kind: "break", reason: "noLiteral" };
          return { kind: "literal", value: v };
        }
        if (otype === "Reroute") {
          if (sgNum(origin.mode, 0) === 2) return { kind: "break", reason: "muted" };
          const in0 = (Array.isArray(origin.inputs) ? origin.inputs : []).find((x) => x && x.link != null);
          if (!in0) return { kind: "break", reason: "noInput" };
          const l = rawLinkById.get(String(in0.link));
          if (!l) return { kind: "break", reason: "missingLink" };
          return resolveInternal(l.from, l.slot, seen);
        }
        if (CANVAS_SG_UI_ONLY.has(otype)) return { kind: "break", reason: "uiOnly" };
        if (skippedInternal.has(from)) return { kind: "break", reason: skippedInternal.get(from) };
        const mode = sgNum(origin.mode, 0);
        if (mode === 2) return { kind: "break", reason: "muted" };
        if (mode === 4) {
          const outType = Array.isArray(origin.outputs) && origin.outputs[slot]
            ? origin.outputs[slot].type : undefined;
          const linked = (Array.isArray(origin.inputs) ? origin.inputs : []).filter((x) => x && x.link != null);
          const pick = (outType != null ? linked.find((x) => x.type === outType) : undefined) || linked[0];
          if (!pick) return { kind: "break", reason: "bypassNoInput" };
          const l = rawLinkById.get(String(pick.link));
          if (!l) return { kind: "break", reason: "missingLink" };
          return resolveInternal(l.from, l.slot, seen);
        }
        const node = internalByRawId.get(from);
        if (!node) return { kind: "break", reason: "missing" };
        const outType = Array.isArray(origin.outputs) && origin.outputs[slot]
          ? origin.outputs[slot].type : (node.outputs[slot] && node.outputs[slot].type) || "*";
        return { kind: "ref", nodeId: node.id, slot: sgNum(slot, 0), type: outType || "*" };
      };
      const resolveSource = (fromRaw, slot, seen) => {
        const r = resolveInternal(fromRaw, slot, seen);
        if (r.kind === "slot") return parentSourceForSlot(r.slot);
        return r;
      };

      /* —— 新 links 表（旧链路保留不碰实例的；实例旧 links 全部移除） —— */
      // 与画布其它新增连线共用 canvasNextLinkId 口径：避开 last_link_id 与现有 link 号
      let nextLinkSeq = canvasNextLinkId(graph);
      const newLinks = [];
      const usedTargets = new Set();
      const addLink = (fromId, fromSlot, toId, toSlot, type) => {
        const src = finalNodeById.get(String(fromId));
        const dst = finalNodeById.get(String(toId));
        if (!src || !dst) return false;
        const fs = sgNum(fromSlot, 0);
        const ts = sgNum(toSlot, 0);
        const tkey = String(toId) + ":" + ts;
        if (usedTargets.has(tkey)) return false;
        const schemaDst = sch[String(dst.type)] || null;
        const ltype = type || (src.outputs[fs] && src.outputs[fs].type) || sgInputTypeOf(dst, ts, schemaDst) || "*";
        usedTargets.add(tkey);
        newLinks.push([nextLinkSeq, String(fromId), fs, String(toId), ts, ltype]);
        nextLinkSeq += 1;
        return true;
      };

      const nodeAvailable = (nid) => finalNodeById.has(String(nid));
      const ensureInputSlot = (node, slot, rawNode, schema) => {
        const ts = sgNum(slot, 0);
        let guard = 0;
        while (node.inputs.length <= ts && guard < 4096) {
          const idx = node.inputs.length;
          let nm = "";
          if (rawNode && Array.isArray(rawNode.inputs) && rawNode.inputs[idx] && rawNode.inputs[idx].name) {
            nm = String(rawNode.inputs[idx].name);
          } else if (schema && Array.isArray(schema.inputs) && schema.inputs[idx] && schema.inputs[idx].name) {
            nm = String(schema.inputs[idx].name);
          }
          node.inputs.push({ name: nm || ("input_" + idx), type: "*", link: null });
          guard += 1;
        }
        return node.inputs[ts] || null;
      };

      /* —— 内部 links：origin 可能是 -10 / 同层普通节点 / 兄弟子图实例 / Reroute / Primitive / mode4 —— */
      for (const l of rawLinks) {
        const tgtRawId = l.to;
        if (!tgtRawId || tgtRawId === "-20") continue;
        const target = internalByRawId.get(tgtRawId);
        if (!target) continue;
        const rawTgt = rawById.get(tgtRawId);
        const schemaT = sch[String(target.type)] || null;
        const tIn = ensureInputSlot(target, l.toSlot, rawTgt, schemaT);
        if (!tIn || !tIn.name) continue;
        const src = resolveSource(l.from, l.slot, new Set());
        if (src.kind === "ref") {
          if (!nodeAvailable(src.nodeId)) { warnings.push({ code: "break", nodeId: target.id, input: tIn.name }); continue; }
          addLink(src.nodeId, src.slot, target.id, l.toSlot, l.type || src.type);
        } else if (src.kind === "literal") {
          sgSetLiteral(target, tIn.name, src.value);
        } else if (src.kind === "missing") {
          // 外层没给值：保留内部节点自己的控件默认值（与 Host 缺 portMap 时行为一致）
        } else {
          warnings.push({ code: "break", nodeId: target.id, input: tIn.name, reason: src.reason || "unavailable" });
        }
      }

      /* —— 子图输出映射：内部 -20 的源用同一个 resolveSource 追溯（不能直接拼 ${id}/${from}） —— */
      let outCount = Array.isArray(sg.outputs) ? sg.outputs.length : 0;
      for (const l of rawLinks) if (l.to === "-20") outCount = Math.max(outCount, l.toSlot + 1);
      const outMaps = [];
      for (let idx = 0; idx < outCount; idx++) {
        const l = rawLinks.find((x) => x.to === "-20" && x.toSlot === idx);
        if (!l) { outMaps[idx] = { kind: "break", reason: "noInternalLink" }; continue; }
        outMaps[idx] = resolveSource(l.from, l.slot, new Set());
      }

      /* —— 父层从实例输出口出发的 links：改接到内部真实来源 —— */
      for (const l of parentLinks) {
        if (l.from !== idStr) continue;
        const src = outMaps[l.slot] || { kind: "break", reason: "noOutput" };
        const target = finalNodeById.get(String(l.to));
        if (!target) continue;
        if (src.kind === "ref") {
          if (!nodeAvailable(src.nodeId)) { warnings.push({ code: "break", nodeId: l.to, slot: l.toSlot }); continue; }
          addLink(src.nodeId, src.slot, l.to, l.toSlot, l.type || src.type);
        } else if (src.kind === "literal") {
          const tgtIn = Array.isArray(target.inputs) ? target.inputs[l.toSlot] : null;
          const nm = tgtIn && tgtIn.name ? String(tgtIn.name) : "";
          if (nm) sgSetLiteral(target, nm, src.value);
          else warnings.push({ code: "break", nodeId: l.to, slot: l.toSlot });
        } else {
          warnings.push({ code: "break", nodeId: l.to, slot: l.toSlot, reason: src.reason || "unavailable" });
        }
      }

      /* —— 合并保留的旧 links + 新 links，重建两端引用 —— */
      const keptLinks = [];
      for (const l of parentLinks) {
        if (l.from === idStr || l.to === idStr) continue;
        keptLinks.push([l.id, l.from, l.slot, l.to, l.toSlot, l.type || "*"]);
      }
      const allLinks = keptLinks.concat(newLinks);
      const goodLinks = sgRebuildRefs(finalNodes, allLinks);

      /* —— 布局：在实例原位置附近按网格排开，避开已有节点矩形 —— */
      const rects = [];
      for (const n of finalNodes) {
        if (newNodes.includes(n)) continue;
        const p = Array.isArray(n.pos) ? n.pos : [0, 0];
        const sz = Array.isArray(n.size) ? n.size : [260, 140];
        rects.push({ x: sgNum(p[0], 0), y: sgNum(p[1], 0), w: sgNum(sz[0], 260), h: sgNum(sz[1], 140) });
      }
      const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      const cellW = 300, cellH = 190, gap = 24;
      const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(newNodes.length))));
      const startP = Array.isArray(instNode.pos) ? instNode.pos : [0, 0];
      const startX = sgNum(startP[0], 0);
      const startY = sgNum(startP[1], 0);
      newNodes.forEach((node, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        let x = startX + col * (cellW + gap);
        let y = startY + row * (cellH + gap);
        let guard = 0;
        while (rects.some((r) => overlap({ x, y, w: cellW, h: cellH }, r)) && guard < 500) {
          y += cellH + gap;
          guard += 1;
          if (guard % 16 === 0) x += cellW + gap;
        }
        node.pos = [Math.round(x), Math.round(y)];
        rects.push({ x, y, w: cellW, h: cellH });
      });

      let lastNode = sgNum(graph.last_node_id, 0);
      for (const n of graph.nodes || []) {
        const num = Number(n && n.id);
        if (Number.isFinite(num) && num > lastNode) lastNode = num;
      }
      for (const n of finalNodes) {
        const num = Number(n.id);
        if (Number.isFinite(num) && num > lastNode) lastNode = num;
      }
      let lastLink = Math.max(sgNum(graph.last_link_id, 0), 0);
      for (const l of goodLinks) {
        const num = Number(l[0]);
        if (Number.isFinite(num) && num > lastLink) lastLink = num;
      }
      const outGraph = Object.assign({}, graph, {
        nodes: finalNodes,
        links: goodLinks,
        last_node_id: Math.floor(lastNode),
        last_link_id: Math.floor(lastLink),
      });
      return {
        ok: true,
        graph: outGraph,
        expanded: newNodes.length,
        warnings,
        chain: newChain,
        type,
      };
    }

    /** 工具栏「展开全部子图」：逐层展开直到没有可展开实例（环定义用 chain 早停）。 */
    function canvasExpandAllSubgraphs(graph, schemas) {
      let g = graph;
      let total = 0;
      let passes = 0;
      const warnings = [];
      const errors = [];
      for (let pass = 0; pass < 256; pass++) {
        const defs = canvasSubgraphDefs(g);
        const node = (Array.isArray(g && g.nodes) ? g.nodes : []).find((n) => {
          if (!n || !defs.has(String(n.type))) return false;
          const chain = n._pbxSubgraph && Array.isArray(n._pbxSubgraph.chain) ? n._pbxSubgraph.chain : [];
          return !chain.includes(String(n.type));
        });
        if (!node) break;
        const res = canvasExpandSubgraphNode(g, node.id, schemas);
        if (!res.ok) {
          errors.push(res.code || "failed");
          if (res.warnings && res.warnings.length) warnings.push(...res.warnings);
          break;
        }
        g = res.graph;
        total += res.expanded || 0;
        passes += 1;
        if (res.warnings && res.warnings.length) warnings.push(...res.warnings);
      }
      return { ok: errors.length === 0, graph: g, expanded: total, passes, warnings, errors };
    }
    /* PBX-SUBGRAPH-PURE-END */

    /** 连线落点：取指针下最近的输入端口（输出端口不算）。 */
    function canvasDropTargetAt(clientX, clientY) {
      try {
        if (typeof document.elementFromPoint !== "function") return null;
        const el = document.elementFromPoint(clientX, clientY);
        if (!el || !el.closest) return null;
        const hit = el.closest("[data-pbx-port]") || el.closest("[data-pbx-in]");
        if (hit) {
          const rawKey = hit.getAttribute("data-pbx-port") || hit.getAttribute("data-pbx-in");
          if (!rawKey) return null;
          const arr = JSON.parse(rawKey);
          if (!Array.isArray(arr) || arr[0] !== "in") return null;
          return { nodeId: String(arr[1]), name: String(arr[2]) };
        }
        // 未连线的控件行也能当落点：连线后该控件自动转成输入口（对齐 ComfyUI）
        const wEl = el.closest("[data-pbx-widget]");
        if (wEl) {
          const rawW = wEl.getAttribute("data-pbx-widget");
          const arrW = JSON.parse(rawW || "null");
          if (Array.isArray(arrW) && arrW[0] === "widget") return { nodeId: String(arrW[1]), name: String(arrW[2]) };
        }
        return null;
      } catch {
        return null;
      }
    }

    /* ------------------------------------------------------------ 画布：样式（全部 pbx- 前缀，不碰旧 .pb-*） */

    const CANVAS_CSS = `
.pbx-root{--pbx-accent:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4a7ee0) 88%,#000);
  /* 网格颜色跟着主题走：亮色主题下是浅灰线，暗色主题下是低透明度的浅线，
     不是纯白（纯白在暗色底上会刺眼，也就是之前那种「白色网格」的来源） */
  --pbx-grid-major:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 13%,transparent);
  --pbx-grid-dot:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 26%,transparent);
  position:relative;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;
  padding:calc(28px + var(--dsh-frame-top-clearance,0px)) 16px 12px;gap:8px;
  font-size:13px;line-height:1.45;
  color:var(--dsw-alias-label-primary,var(--pb-fb-fg,#eaeaea));
  background:var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,#1b1b20))}
.pbx-root *{box-sizing:border-box}
.pbx-root button{font:inherit;color:inherit}
.pbx-root input,.pbx-root select,.pbx-root textarea{font:inherit;color:inherit}
.pbx-spacer{flex:1 1 auto;min-width:0}
.pbx-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.pbx-gap4{gap:4px}
.pbx-lab{font-size:11px;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999));flex:0 0 auto}
.pbx-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999));line-height:1.5;word-break:break-word}
.pbx-warn{font-size:11.5px;color:var(--dsw-alias-state-warn-primary,#b98a2f);word-break:break-word}
.pbx-err{font-size:11.5px;color:var(--dsw-alias-state-error-primary,#d05a48);word-break:break-word}
.pbx-empty{font-size:12px;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999));padding:10px 4px;line-height:1.6;word-break:break-word}
.pbx-vsep{width:1px;height:18px;background:var(--dsw-alias-border-l2,rgba(127,127,127,.3));flex:none;margin:0 2px}

.pbx-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:none;min-width:0}
.pbx-title{font-weight:650;font-size:15px;flex:none}
.pbx-modes{display:inline-flex;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));border-radius:8px;overflow:hidden;flex:none}
.pbx-seg{padding:4px 10px;border:0;background:transparent;cursor:pointer;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary,inherit)}
.pbx-seg:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.pbx-seg[data-on="1"]{background:var(--dsw-alias-button-ghost-active-fill,rgba(127,127,127,.2));color:var(--dsw-alias-label-primary,inherit);font-weight:600}
.pbx-btn{display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));border-radius:7px;
  background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:var(--dsw-alias-label-primary,inherit);cursor:pointer;font-size:12px;line-height:1.5;white-space:nowrap}
.pbx-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.pbx-btn:disabled{opacity:.5;cursor:default}
.pbx-close-x{min-width:30px;height:30px;padding:0;justify-content:center;font-size:19px;line-height:1}
.pbx-btn[data-variant="primary"]{background:var(--pbx-accent,#4a7ee0);
  border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:600}
.pbx-btn[data-variant="primary"]:hover{filter:brightness(1.12)}
.pbx-btn[data-variant="primary"]:disabled{opacity:.45}
.pbx-btn[data-variant="danger"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c04a3a) 55%,transparent);color:var(--dsw-alias-state-error-primary,#d05a48)}
.pbx-btn[data-on="1"]{background:var(--dsw-alias-button-ghost-active-fill,rgba(127,127,127,.2));border-color:var(--pbx-accent,#5b8fd6)}
.pbx-mini-btn{padding:1px 7px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));border-radius:5px;background:transparent;cursor:pointer;font-size:11px;line-height:1.5;flex:none}
.pbx-mini-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.pbx-mini-btn:disabled{opacity:.5;cursor:default}
.pbx-chip{padding:2px 8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));border-radius:999px;background:transparent;cursor:pointer;font-size:11px;line-height:1.5;flex:none}
.pbx-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.pbx-chip[data-on="1"]{border-color:var(--pbx-accent,#5b8fd6);background:color-mix(in srgb,var(--pbx-accent,#5b8fd6) 16%,transparent)}
.pbx-status{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--dsw-alias-label-secondary,inherit);flex:none}
.pbx-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-error-primary,#c04a3a)}
.pbx-dot[data-on="1"]{background:var(--dsw-alias-state-success-primary,#3f9c5a)}
.pbx-tag{display:inline-flex;align-items:center;padding:0 5px;border-radius:4px;font-size:10px;line-height:1.6;white-space:nowrap;flex:none;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary,inherit);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.pbx-tag[data-kind="ok"]{color:var(--dsw-alias-state-success-primary,#3f9c5a);border-color:currentColor}
.pbx-tag[data-kind="warn"]{color:var(--dsw-alias-state-warn-primary,#b98a2f);border-color:currentColor}
.pbx-tag[data-kind="err"]{color:var(--dsw-alias-state-error-primary,#d05a48);border-color:currentColor}
.pbx-tag[data-kind="off"]{opacity:.7}
.pbx-tag[data-kind="on"]{color:var(--pbx-accent,#5b8fd6);border-color:currentColor}
.pbx-tag[data-kind="agent"]{color:var(--dsw-alias-state-warn-primary,#b98a2f);border-color:currentColor}
.pbx-tag[data-kind="user"]{color:var(--pbx-accent,#5b8fd6);border-color:currentColor}
.pbx-tag[data-kind="plain"]{opacity:.85}

/* 提示条：浮在主区（画布/卡片区）底部居中，不挡顶栏、不挡右侧栏、不占布局 */
.pbx-notices{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);z-index:40;
  display:flex;flex-direction:column;align-items:center;gap:6px;width:min(520px,calc(100% - 28px));max-height:min(40vh,260px);overflow:auto;pointer-events:none}
.pbx-notice{pointer-events:auto;cursor:pointer;display:flex;align-items:flex-start;gap:8px;padding:6px 10px;border-radius:8px;font-size:11.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;max-width:100%;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-left:3px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));
  background:var(--dsw-alias-bg-layer-2,var(--pb-fb-bg,#222228));color:var(--dsw-alias-label-primary,inherit);
  box-shadow:0 6px 20px rgba(0,0,0,.28)}
.pbx-notice:hover{filter:brightness(1.06)}
.pbx-notice[data-kind="warn"]{border-left-color:var(--dsw-alias-state-warn-primary,#b98a2f)}
.pbx-notice[data-kind="error"]{border-left-color:var(--dsw-alias-state-error-primary,#c04a3a);color:var(--dsw-alias-label-primary,inherit)}
.pbx-notice[data-kind="info"]{border-left-color:var(--pbx-accent,#5b8fd6)}
.pbx-notice-text{flex:1 1 auto;min-width:0}
.pbx-notice-count{flex:none;font-size:10px;opacity:.7;align-self:center;font-variant-numeric:tabular-nums}
.pbx-notice-x{flex:none;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;cursor:pointer;
  font-size:18px;line-height:1;opacity:.75;margin:-2px -3px -2px 0}
.pbx-notice-x:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.2))}
.pbx-hist-wrap{position:relative;display:inline-flex;align-items:center}
.pbx-hist-btn[data-on="1"]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.pbx-hist-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:8px;font-size:10px;font-weight:700;
  background:var(--dsw-alias-state-error-primary,#c04a3a);color:var(--dsw-alias-label-primary-foreground,#fff);font-variant-numeric:tabular-nums}
.pbx-hist{position:absolute;top:calc(100% + 6px);left:0;z-index:60;width:min(440px,80vw);max-height:min(60vh,380px);display:flex;flex-direction:column;gap:6px;padding:8px 9px;border-radius:10px;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,#1b1b20));box-shadow:0 10px 30px rgba(0,0,0,.35)}
.pbx-hist-head{display:flex;align-items:center;gap:6px;flex:none}
.pbx-hist-list{display:flex;flex-direction:column;gap:6px;overflow:auto;min-height:0}
.pbx-hist-item{display:flex;flex-direction:column;gap:2px;padding:5px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));
  border-left:3px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4))}
.pbx-hist-item[data-kind="error"]{border-left-color:var(--dsw-alias-state-error-primary,#c04a3a)}
.pbx-hist-item[data-kind="warn"]{border-left-color:var(--dsw-alias-state-warn-primary,#b98a2f)}
.pbx-hist-meta{display:flex;align-items:center;gap:6px}
.pbx-hist-text{font-size:11.5px;line-height:1.45;white-space:pre-wrap;word-break:break-word}

.pbx-body{position:relative;flex:1 1 0;min-height:0;display:flex;gap:8px;overflow:hidden}
.pbx-main{position:relative;flex:1 1 0;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:10px;background:var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,#1b1b20))}
.pbx-side{flex:0 0 328px;width:328px;min-height:0;display:flex;flex-direction:column;overflow:hidden;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06))}
.pbx-tabs{display:flex;flex-wrap:wrap;gap:2px;padding:5px 6px 0;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));flex:none}
.pbx-tab{border:0;border-radius:6px 6px 0 0;background:transparent;padding:5px 9px;cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,inherit);border-bottom:2px solid transparent}
.pbx-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.pbx-tab[data-on="1"]{color:var(--dsw-alias-label-primary,inherit);border-bottom-color:var(--pbx-accent,#5b8fd6);font-weight:600}
.pbx-side-body{flex:1 1 0;min-height:0;overflow:auto;padding:8px}
.pbx-side-inner{display:flex;flex-direction:column;gap:6px}

.pbx-input,.pbx-select,.pbx-textarea{width:100%;min-width:0;padding:4px 7px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));border-radius:6px;
  background:var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,#1b1b20));color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:1.45;outline:none}
.pbx-input:focus,.pbx-select:focus,.pbx-textarea:focus{border-color:var(--pbx-accent,#5b8fd6)}
.pbx-input:disabled,.pbx-select:disabled,.pbx-textarea:disabled{opacity:.6}
.pbx-input::placeholder,.pbx-textarea::placeholder{color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#888))}
.pbx-select{padding:4px 4px}
.pbx-textarea{resize:vertical;min-height:66px;font-family:inherit}
.pbx-num{width:100%}
.pbx-weight{width:68px;flex:none}
.pbx-check{width:14px;height:14px;accent-color:var(--pbx-accent,#5b8fd6);margin:0}
.pbx-hidden-file{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px}
.pbx-upload-btn{flex:none;margin-left:4px;white-space:nowrap}

/* —— 快捷画布 —— */
.pbx-quick{flex:1 1 0;min-height:0;overflow:auto;padding:10px;display:grid;gap:10px;align-content:start;
  grid-template-columns:repeat(auto-fit,minmax(268px,1fr))}
.pbx-card{display:flex;flex-direction:column;gap:7px;min-width:0;padding:9px 10px 10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));
  border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07))}
.pbx-card-head{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);flex:none}
.pbx-step{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;flex:none;font-size:10.5px;
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8fd6) 18%,transparent);color:var(--dsw-alias-state-business-primary,#5b8fd6)}
.pbx-card-head .pbx-spacer{flex:1 1 auto}
.pbx-field{display:flex;flex-direction:column;gap:2px;min-width:0}
.pbx-field > .pbx-lab{display:block}
.pbx-field-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px 8px}
.pbx-field-wide{grid-column:1 / -1}
.pbx-presets{display:flex;flex-wrap:wrap;gap:4px}
.pbx-prompt-row{display:flex;align-items:center;gap:6px;min-width:0}
.pbx-prompt-row .pbx-lab{flex:1 1 auto}
.pbx-ta-pos{min-height:86px}
.pbx-ta-neg{min-height:60px}
.pbx-neg-hint{padding:3px 6px;border-radius:5px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.12));border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.35))}
.pbx-lora-list{display:flex;flex-direction:column;gap:5px}
.pbx-lora-item{display:flex;flex-direction:column;align-items:stretch;gap:3px;min-width:0;padding:4px 6px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:6px;background:var(--dsw-alias-bg-layer-1,transparent)}
.pbx-lora-item-top{display:flex;align-items:center;gap:5px;min-width:0}
.pbx-lora-item-desc{font-size:10.5px;line-height:1.35;color:var(--dsw-alias-label-secondary,var(--pb-fb-fg,#aaa));
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.pbx-lora-item-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px}
.pbx-lora-item .pbx-weight{width:58px}
.pbx-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999));word-break:break-word;line-height:1.5}
.pbx-imgs{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:6px}
.pbx-img{width:100%;height:auto;display:block;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.12))}
.pbx-img-link{display:block;min-width:0}
.pbx-out-status{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px}
.pbx-out-bar{height:4px;border-radius:2px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.25));overflow:hidden;width:100%}
/* 全功能画布底部出图条 */
.pbx-outstrip{flex:none;display:flex;flex-direction:column;gap:5px;padding:6px 8px;max-height:190px;overflow:auto;
  border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06))}
.pbx-outstrip-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.pbx-outstrip-title{font-size:11.5px;font-weight:650;flex:none}
.pbx-outstrip-imgs{display:flex;gap:6px;flex-wrap:wrap}
.pbx-img-sm{width:76px;height:76px;object-fit:cover;cursor:zoom-in}
.pbx-lightbox{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.72);cursor:zoom-out}
.pbx-lightbox-img{max-width:92vw;max-height:88vh;object-fit:contain;border-radius:8px;cursor:default;
  box-shadow:0 12px 48px rgba(0,0,0,.5)}
.pbx-lightbox-x{position:absolute;top:14px;right:18px;width:34px;height:34px;border:0;border-radius:50%;cursor:pointer;
  background:rgba(255,255,255,.16);color:#fff;font-size:20px;line-height:1}
.pbx-out-fill{display:block;height:100%;background:var(--pbx-accent,#5b8fd6)}
/* —— 快捷画布 · 工作流模式（选择器跨整行 / 信息标签 / 参考图槽位） —— */
.pbx-wf-pick{grid-column:1 / -1}
.pbx-wf-info{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.pbx-ref-slot{display:flex;flex-direction:column;gap:5px;min-width:0;padding:5px 6px;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:6px;
  background:var(--dsw-alias-bg-layer-1,transparent)}
.pbx-ref-img{display:block;width:auto;height:auto;max-width:100%;max-height:140px;object-fit:contain;border-radius:6px;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));
  background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.12))}

/* —— 选图面板（ComfyUI 输入目录） —— */
.pbx-picker-mask{position:fixed;inset:0;z-index:9998;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.55)}
.pbx-picker{width:min(880px,92vw);max-height:82vh;display:flex;flex-direction:column;gap:8px;padding:12px 14px;
  border-radius:12px;background:var(--dsw-alias-bg-layer-1,#1b1b1f);
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));box-shadow:0 16px 48px rgba(0,0,0,.45)}
.pbx-picker-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pbx-picker-title{font-weight:600;font-size:13px}
.pbx-picker-dir{max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl}
.pbx-picker-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:8px;
  overflow-y:auto;padding:2px}
.pbx-picker-item{display:flex;flex-direction:column;gap:3px;padding:4px;border-radius:8px;cursor:pointer;
  background:transparent;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));text-align:left}
.pbx-picker-item:hover{border-color:var(--pbx-accent,#5b8fd6);
  box-shadow:0 0 0 1px color-mix(in srgb,var(--pbx-accent,#5b8fd6) 35%,transparent)}
.pbx-picker-img{width:100%;height:96px;object-fit:cover;border-radius:5px;display:block;
  background:color-mix(in srgb,var(--dsw-alias-label-primary,#e5e7eb) 8%,transparent)}
.pbx-picker-name{font-size:11px;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--dsw-alias-label-secondary,#9ca3af)}
.pbx-picker-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none}
.pbx-picker-cat{flex:1 1 160px;min-width:0;max-width:260px;width:auto}
.pbx-picker-pane{display:flex;flex-direction:column;gap:8px;min-height:0;flex:1 1 auto;overflow:hidden}
.pbx-picker-pane > .pbx-picker-grid{flex:1 1 auto;min-height:0}
.pbx-picker-pager{display:flex;align-items:center;gap:8px;flex:none}

/* —— 出图库（侧栏网格） —— */
.pbx-assets{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:7px;overflow-y:auto;padding:2px}
.pbx-asset{display:flex;flex-direction:column;gap:3px;padding:4px;border-radius:8px;min-width:0;
  background:var(--dsw-alias-bg-layer-1,transparent);
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}
.pbx-asset-img{width:100%;height:84px;object-fit:cover;border-radius:5px;display:block;cursor:zoom-in;
  background:color-mix(in srgb,var(--dsw-alias-label-primary,#e5e7eb) 8%,transparent)}
.pbx-asset-meta{display:flex;flex-wrap:wrap;align-items:center;gap:3px;min-width:0}
.pbx-asset-meta .pbx-hint{font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.pbx-asset-prompt{font-size:10px;line-height:1.3;color:var(--dsw-alias-label-secondary,#9ca3af);
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.pbx-asset-filters{display:flex;flex-wrap:wrap;gap:4px;margin:5px 0}
.pbx-asset-filter{font-size:11px;padding:3px 7px;border-radius:6px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:transparent;color:inherit}
.pbx-asset-filter[data-on="1"]{border-color:var(--pbx-accent,#5b8fd6);
  background:color-mix(in srgb,var(--pbx-accent,#5b8fd6) 14%,transparent)}
.pbx-asset-actions{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
.pbx-asset-act{flex:1 1 auto;min-width:0;text-align:center;font-size:10px;padding:3px 4px;text-decoration:none}

/* —— 侧栏列表：底模 / LoRA / 词库 / 节点库 / 工作流 —— */
.pbx-fam{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:8px;padding:6px 7px;display:flex;flex-direction:column;gap:5px;background:var(--dsw-alias-bg-layer-1,transparent)}
.pbx-fam[data-on="1"]{border-color:var(--pbx-accent,#5b8fd6);box-shadow:0 0 0 1px color-mix(in srgb,var(--pbx-accent,#5b8fd6) 30%,transparent)}
.pbx-fam-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;border:0;background:transparent;padding:0;cursor:pointer;text-align:left;font-weight:600;font-size:12.5px}
.pbx-fam-head:hover .pbx-fam-name{color:var(--pbx-accent,#5b8fd6)}
.pbx-fam-name{flex:0 1 auto;min-width:0}
.pbx-fam-models{display:flex;flex-direction:column;gap:2px}
.pbx-model{display:flex;align-items:center;gap:5px;min-width:0;padding:3px 6px;border:1px solid transparent;border-radius:5px;background:transparent;cursor:pointer;text-align:left;font-size:11.5px}
.pbx-model:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.pbx-model[data-on="1"]{border-color:var(--pbx-accent,#5b8fd6);background:color-mix(in srgb,var(--pbx-accent,#5b8fd6) 12%,transparent)}
.pbx-model-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.pbx-lora-row{display:flex;align-items:flex-start;gap:5px;padding:5px 6px;border:1px solid transparent;border-radius:7px}
.pbx-lora-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}
.pbx-lora-row[data-on="1"]{border-color:var(--pbx-accent,#5b8fd6);background:color-mix(in srgb,var(--pbx-accent,#5b8fd6) 9%,transparent)}
.pbx-lora-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px;border:0;background:transparent;padding:0;cursor:pointer;text-align:left}
.pbx-lora-label{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pbx-lora-name{font-size:10.5px;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999));overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.pbx-lora-desc{font-size:10.5px;line-height:1.4;color:var(--dsw-alias-label-secondary,var(--pb-fb-fg,#aaa));
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}

.pbx-lib-group{border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}
.pbx-lib-head{display:flex;align-items:center;gap:5px;width:100%;padding:5px 3px;border:0;background:transparent;cursor:pointer;text-align:left;font-size:12px;font-weight:600}
.pbx-lib-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.pbx-lib-caret{width:10px;flex:none;font-size:10px;opacity:.7}
.pbx-lib-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pbx-lib-count{flex:none;font-size:10px;font-weight:400;opacity:.65}
.pbx-lib-terms{display:flex;flex-direction:column;padding:0 0 5px 12px}
.pbx-term{display:flex;align-items:baseline;gap:5px;width:100%;padding:3px 5px;border:0;border-radius:5px;background:transparent;cursor:pointer;text-align:left;font-size:11.5px;line-height:1.45;word-break:break-word}
.pbx-term:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}
.pbx-term:disabled{opacity:.45;cursor:not-allowed}
.pbx-term:disabled:hover{background:transparent}
.pbx-term em{font-style:normal;opacity:.6;font-size:10.5px}
.pbx-term-sens{flex:none;width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-state-warn-primary,#b98a2f);align-self:center}
.pbx-node-item{display:flex;flex-direction:column;gap:1px;width:100%;padding:4px 6px;border:0;border-radius:6px;background:transparent;cursor:pointer;text-align:left}
.pbx-node-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.15))}
.pbx-node-item-name{font-size:11.5px;word-break:break-all}
.pbx-node-item-cat{font-size:10px;opacity:.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pbx-node-group-hint{font-size:10px;line-height:1.35}
.pbx-node-group-wrap{display:flex;flex-direction:column;gap:1px}
.pbx-node-group{display:flex;align-items:center;gap:5px;width:100%;padding:5px 6px;border:0;border-radius:6px;cursor:pointer;text-align:left;
  background:color-mix(in srgb,var(--dsw-alias-label-primary,#e5e7eb) 5%,transparent);color:var(--dsw-alias-label-primary,inherit);font-size:11.5px}
.pbx-node-group:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.15))}
.pbx-node-group[data-open="1"]{background:color-mix(in srgb,var(--pbx-accent,#5b8fd6) 12%,transparent)}
.pbx-node-group:disabled{cursor:default;opacity:.9}
.pbx-node-group-arrow{flex:none;width:10px;font-size:10px;opacity:.7;line-height:1}
.pbx-node-group-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.pbx-node-group-count{flex:none;font-size:10px;opacity:.6;font-variant-numeric:tabular-nums}
.pbx-node-group-items{display:flex;flex-direction:column;gap:1px;padding:2px 0 4px 10px;margin-left:5px;
  border-left:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}
.pbx-node-item-desc{font-size:10px;line-height:1.35;color:var(--dsw-alias-label-secondary,var(--pb-fb-fg,#aaa));
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.pbx-wf-row{display:flex;align-items:flex-start;gap:6px;padding:6px 4px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}
.pbx-wf-row[data-disabled="1"]{opacity:.72}
.pbx-wf-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px}
.pbx-wf-name{font-size:12px;font-weight:600;word-break:break-word}

/* —— 全功能画布 —— */
.pbx-fc{flex:1 1 0;min-height:0;display:flex;flex-direction:column;position:relative}
.pbx-fc-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22))}
.pbx-selbar{display:inline-flex;align-items:center;gap:5px;flex:none}
.pbx-canvas{flex:1 1 0;min-height:0;position:relative;overflow:hidden;touch-action:none;user-select:none;cursor:grab;
  background-color:var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,#1b1b20));
  /* 网格：一层大格（每 5 小格一条更明显的线）+ 一层小圆点；尺寸与偏移由 JS 按视图缩放/平移写入 */
  background-image:
    linear-gradient(to right,var(--pbx-grid-major,rgba(127,127,127,.14)) 1px,transparent 1px),
    linear-gradient(to bottom,var(--pbx-grid-major,rgba(127,127,127,.14)) 1px,transparent 1px),
    radial-gradient(circle,var(--pbx-grid-dot,rgba(127,127,127,.34)) 1px,transparent 1px);
  background-repeat:repeat,repeat,repeat}
.pbx-canvas[data-drag="pan"]{cursor:grabbing}
.pbx-canvas[data-drag="node"]{cursor:grabbing}
.pbx-canvas[data-drag="box"]{cursor:crosshair}
.pbx-canvas[data-space="1"]{cursor:grab}
.pbx-canvas[data-drop="1"]{box-shadow:inset 0 0 0 2px var(--pbx-accent,#4a7ee0)}
.pbx-canvas[data-drop="1"]::after{content:"";position:absolute;inset:0;pointer-events:none;
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4a7ee0) 7%,transparent)}
.pbx-canvas[data-drop-file="1"]{box-shadow:inset 0 0 0 3px var(--pbx-accent,#4a7ee0)}
/* 画布底色三档：跟随主题（默认）/ 纯白 / 纯黑。
   黑白两档在画布容器上覆写主题令牌，节点卡片、输入框、连线、文字全部改吃这套
   高对比配色——有些自定义主题把 layer-1 与 layer-2 做成近似色，节点会糊在底色里。
   注意：用户给单个节点选的 _pbxColor 不受影响，仍通过 --node-color 叠在黑白底上。 */
.pbx-canvas[data-mono="white"]{
  --dsw-alias-bg-layer-1:#ffffff;--dsw-alias-bg-layer-2:#ffffff;--dsw-alias-bg-layer-3:#f2f2f2;
  --dsw-alias-label-primary:#111111;--dsw-alias-label-secondary:#3a3a3a;--dsw-alias-label-tertiary:#5a5a5a;
  --dsw-alias-label-primary-foreground:#ffffff;
  --dsw-alias-border-l2:rgba(0,0,0,.30);--dsw-alias-border-l3:rgba(0,0,0,.48);
  --dsw-alias-brand-primary:#111111;--dsw-alias-state-business-primary:#111111;
  --dsw-alias-interactive-bg-hover:rgba(0,0,0,.08);--dsw-alias-interactive-bg-hover-accent:rgba(0,0,0,.08);
  --dsw-alias-state-warn-primary:#8a5a00;--dsw-alias-state-error-primary:#b3261e;--dsw-alias-state-success-primary:#1f7a3d;
  --pbx-accent:#111111;--pbx-grid-major:rgba(0,0,0,.14);--pbx-grid-dot:rgba(0,0,0,.32);
  --pb-fb-bg:#ffffff;--pb-fb-fg:#111111}
.pbx-canvas[data-mono="black"]{
  --dsw-alias-bg-layer-1:#000000;--dsw-alias-bg-layer-2:#141416;--dsw-alias-bg-layer-3:#1d1d20;
  --dsw-alias-label-primary:#f2f2f2;--dsw-alias-label-secondary:#c9c9cc;--dsw-alias-label-tertiary:#9a9aa0;
  --dsw-alias-label-primary-foreground:#ffffff;
  --dsw-alias-border-l2:rgba(255,255,255,.28);--dsw-alias-border-l3:rgba(255,255,255,.48);
  --dsw-alias-brand-primary:#f2f2f2;--dsw-alias-state-business-primary:#f2f2f2;
  --dsw-alias-interactive-bg-hover:rgba(255,255,255,.10);--dsw-alias-interactive-bg-hover-accent:rgba(255,255,255,.12);
  --dsw-alias-state-warn-primary:#e0b04a;--dsw-alias-state-error-primary:#ff6b6b;--dsw-alias-state-success-primary:#4cc27a;
  --pbx-accent:#f2f2f2;--pbx-grid-major:rgba(255,255,255,.20);--pbx-grid-dot:rgba(255,255,255,.40);
  --pb-fb-bg:#000000;--pb-fb-fg:#f2f2f2}
.pbx-canvas[data-mono="black"] .pbx-btn[data-variant="primary"]{color:#111111}
.pbx-canvas[data-mono="white"] .pbx-node{box-shadow:0 4px 14px rgba(0,0,0,.16),0 0 0 1px rgba(0,0,0,.05)}
.pbx-canvas[data-mono="black"] .pbx-node{box-shadow:0 4px 14px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.04)}
.pbx-canvas[data-mono="white"] .pbx-drop-json-hint{background:rgba(0,0,0,.85);color:#fff}
.pbx-canvas[data-mono="black"] .pbx-drop-json-hint{background:#1a1a1c;color:#fff}
.pbx-drop-json-hint{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:8;pointer-events:none;
  padding:14px 26px;border-radius:12px;font-size:16px;font-weight:700;letter-spacing:.5px;white-space:nowrap;
  color:#fff;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4a7ee0) 88%,#000);
  border:2px dashed rgba(255,255,255,.8);box-shadow:0 8px 30px rgba(0,0,0,.35)}
.pbx-layer{position:absolute;left:0;top:0;width:0;height:0;transform-origin:0 0;pointer-events:none}
.pbx-links{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}
.pbx-link{fill:none;stroke:var(--pbx-accent,#6aa0e0);stroke-width:2;stroke-linecap:round;pointer-events:none;opacity:.9}
.pbx-link-hit{fill:none;stroke:transparent;stroke-width:18;pointer-events:stroke;cursor:pointer;vector-effect:non-scaling-stroke}
.pbx-link-hit:hover{stroke:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c04a3a) 30%,transparent)}
.pbx-link-pending{fill:none;stroke:var(--pbx-accent,#6aa0e0);stroke-width:2;stroke-dasharray:6 4;pointer-events:none;opacity:.85}
.pbx-canvas-empty{position:absolute;left:50%;top:42%;transform:translate(-50%,-50%);max-width:420px;text-align:center;pointer-events:none;
  font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999))}
.pbx-canvas-empty-sub{margin:6px 0 10px;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999))}
.pbx-canvas-empty-btn{pointer-events:auto;padding:6px 12px;font-size:12px}
.pbx-pending-hint{position:absolute;left:10px;bottom:8px;pointer-events:none;padding:2px 8px;border-radius:6px;font-size:11px;
  background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.35));color:var(--dsw-alias-label-secondary,inherit);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3))}

.pbx-node{position:absolute;width:260px;display:flex;flex-direction:column;pointer-events:auto;cursor:grab;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));border-radius:10px;
  background:var(--dsw-alias-bg-layer-2,var(--pb-fb-bg,#222228));color:var(--dsw-alias-label-primary,var(--pb-fb-fg,#eaeaea));
  box-shadow:0 4px 14px rgba(0,0,0,.22);font-size:12px}
.pbx-node[data-warn="1"]{border-color:var(--dsw-alias-state-warn-primary,#b98a2f)}
.pbx-node[data-mode="2"]{opacity:.55;border-style:dashed}
.pbx-node[data-mode="2"] .pbx-node-body{filter:grayscale(.7)}
.pbx-node[data-mode="4"]{opacity:.72;border-style:dotted}
.pbx-node[data-node-color]{box-shadow:0 4px 14px rgba(0,0,0,.22),inset 0 3px 0 var(--node-color)}
@supports (color:color-mix(in srgb,red 50%,transparent)){
  .pbx-node[data-node-color]{background:color-mix(in srgb,var(--node-color) 9%,var(--dsw-alias-bg-layer-2,var(--pb-fb-bg,#222228)))}
}
.pbx-node[data-selected="1"]{border-color:var(--pbx-accent,#5b8fd6);
  outline:2px solid color-mix(in srgb,var(--pbx-accent,#5b8fd6) 75%,transparent);outline-offset:1px}
@supports not (color:color-mix(in srgb,red 50%,transparent)){
  .pbx-node[data-selected="1"]{outline:2px solid var(--pbx-accent,#5b8fd6)}
}
.pbx-box-select{position:absolute;z-index:6;pointer-events:none;box-sizing:border-box;
  border:1px dashed var(--pbx-accent,#4a7ee0);
  background:color-mix(in srgb,var(--pbx-accent,#4a7ee0) 10%,transparent)}
.pbx-node input,.pbx-node select,.pbx-node textarea{cursor:auto}
.pbx-node button{cursor:pointer}
.pbx-node .pbx-port{cursor:crosshair}
.pbx-node-head{display:flex;align-items:center;gap:5px;padding:6px 7px 6px 9px;flex:none;cursor:grab;
  border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));border-radius:9px 9px 0 0;
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8fd6) 10%,transparent)}
.pbx-node-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:650;font-size:12px}
.pbx-node-warn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;font-size:10px;font-weight:700;
  background:var(--dsw-alias-state-warn-primary,#b98a2f);color:#1b1b1b}
.pbx-node-x{flex:none;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;
  background:transparent;cursor:pointer;font-size:17px;line-height:1;color:var(--dsw-alias-label-secondary,inherit)}
.pbx-node-x:hover{background:var(--dsw-alias-state-error-primary,#c04a3a);color:var(--dsw-alias-label-primary-foreground,#fff)}
.pbx-node-tools{flex:none;display:inline-flex;align-items:center;gap:2px}
.pbx-node-tool{flex:none;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:5px;
  background:transparent;cursor:pointer;font-size:12px;line-height:1;color:var(--dsw-alias-label-secondary,inherit)}
.pbx-node-tool:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.pbx-node-tool[data-on="1"]{background:var(--dsw-alias-state-warn-primary,#b98a2f);color:#1b1b1b;font-weight:700}
.pbx-node-title-input{width:100%;font-size:12px;padding:2px 4px;border:1px solid var(--pbx-accent,#5b8fd6);border-radius:4px;background:var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,#1b1b20));color:inherit}
.pbx-node-body{padding:5px 10px 9px;display:flex;flex-direction:column;gap:5px;min-width:0}
.pbx-node-type{font-size:10px;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999));overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:-2px}
.pbx-node-desc{font-size:10.5px;line-height:1.4;color:var(--dsw-alias-label-secondary,var(--pb-fb-fg,#aaa));
  padding:3px 6px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#e5e7eb) 6%,transparent);
  display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.pbx-ios{display:flex;flex-direction:column;gap:1px;min-width:0}
.pbx-outs{align-items:flex-end}
.pbx-port-row{position:relative;display:flex;align-items:center;gap:5px;min-height:24px;min-width:0;font-size:11px}
.pbx-port-in-row{padding-right:4px}
.pbx-port-out-row{justify-content:flex-end;padding-left:4px}
.pbx-port{display:inline-block;width:12px;height:12px;border-radius:50%;flex:none;box-sizing:border-box;
  cursor:crosshair;
  border:2px solid var(--dsw-alias-brand-primary,#6aa0e0);background:var(--dsw-alias-bg-layer-1,var(--pb-fb-bg,#1b1b20))}
.pbx-port::before{content:"";position:absolute;inset:-6px;border-radius:50%}
.pbx-port[data-filled="1"]{background:var(--pbx-accent,#6aa0e0)}
.pbx-port-in-row .pbx-port{position:absolute;left:-16px;top:50%;transform:translateY(-50%)}
.pbx-port-out-row .pbx-port{position:absolute;right:-16px;top:50%;transform:translateY(-50%)}
.pbx-port-in-row .pbx-port:hover,.pbx-port-out-row .pbx-port:hover{border-color:var(--pbx-accent,#6aa0e0);box-shadow:0 0 0 4px color-mix(in srgb,var(--pbx-accent,#6aa0e0) 32%,transparent)}
.pbx-port-out[data-on="1"]{background:var(--pbx-accent,#6aa0e0);box-shadow:0 0 0 3px color-mix(in srgb,var(--pbx-accent,#6aa0e0) 32%,transparent)}
/* 连线中：类型兼容的输入圆点发亮，不兼容的变淡（仍可点，会给出具体类型不匹配提示） */
.pbx-canvas[data-linking="1"] .pbx-port-in-row .pbx-port[data-link="ok"]{border-color:var(--pbx-accent,#6aa0e0);
  box-shadow:0 0 0 4px color-mix(in srgb,var(--pbx-accent,#6aa0e0) 38%,transparent)}
.pbx-canvas[data-linking="1"] .pbx-port-in-row .pbx-port[data-link="bad"]{opacity:.22;border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.4));box-shadow:none}
.pbx-canvas[data-linking="1"] .pbx-port-out-row .pbx-port{opacity:.55}
/* 连线中：兼容的控件行也可作为落点（松手/点击 → 自动转输入口），不兼容的变淡 */
.pbx-canvas[data-linking="1"] .pbx-wrow[data-link="ok"]{border-radius:6px;background:color-mix(in srgb,var(--pbx-accent,#6aa0e0) 10%,transparent);
  box-shadow:inset 0 0 0 1px var(--pbx-accent,#6aa0e0)}
.pbx-canvas[data-linking="1"] .pbx-wrow[data-link="bad"]{opacity:.45}
.pbx-port-name{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit)}
.pbx-port-type{flex:none;font-size:9.5px;opacity:.6;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.pbx-wrow{display:flex;align-items:center;gap:5px;min-width:0}
.pbx-wrow[data-multi="1"]{flex-direction:column;align-items:stretch;gap:2px}
.pbx-wlabel{flex:0 0 84px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999))}
.pbx-wrow[data-multi="1"] .pbx-wlabel{flex:none}
.pbx-wctl{flex:1 1 auto;min-width:0}
.pbx-node-ta{min-height:58px;font-size:11.5px}
.pbx-node-unknown{font-size:10.5px;color:var(--dsw-alias-state-warn-primary,#b98a2f);line-height:1.45}
.pbx-subgraph-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin:2px 0 4px;min-width:0}
.pbx-subgraph-badge{font-size:10px;padding:1px 5px;border-radius:4px;flex:none;font-weight:600;
  background:color-mix(in srgb,var(--node-color,var(--pbx-accent)) 18%,transparent);color:var(--node-color,var(--pbx-accent))}
.pbx-subgraph-name{font-size:10.5px;color:var(--dsw-alias-label-secondary,inherit);flex:1 1 auto;min-width:0;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pbx-subgraph-values{color:var(--dsw-alias-label-tertiary,var(--pb-fb-fg,#999))}
.pbx-node[data-subgraph="1"] .pbx-subgraph-badge{border:1px solid color-mix(in srgb,var(--node-color,var(--pbx-accent)) 45%,transparent)}
.pbx-unkv{display:flex;gap:5px;font-size:10.5px;min-width:0}
.pbx-unkv .pbx-wlabel{flex:0 0 84px}
.pbx-unkv-v{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit)}

/* —— 队列条 —— */
.pbx-queue{flex:none;display:flex;flex-direction:column;gap:3px;max-height:118px;overflow:auto;padding:5px 9px;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:9px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));font-size:11.5px}
.pbx-q-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.pbx-q-title{font-size:11.5px;font-weight:650;flex:none}
.pbx-q-item{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%}
.pbx-q-name{max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pbx-q-progress{display:inline-flex;align-items:center;gap:4px;flex:none}
.pbx-q-bar{display:inline-block;width:72px;height:4px;border-radius:2px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.28));overflow:hidden}
.pbx-q-fill{display:block;height:100%;background:var(--pbx-accent,#5b8fd6)}

/* —— 媒体输出：图片 / 视频 / 音频 / 3D 模型 —— */
.pbx-media-grid{align-items:flex-start}
.pbx-media-item{position:relative;display:flex;flex-direction:column;gap:3px;min-width:0;max-width:100%}
.pbx-media-gone{display:flex;align-items:center;justify-content:center;min-height:72px;padding:6px;
  border-radius:6px;font-size:11px;color:var(--dsw-alias-label-tertiary,#999);text-align:center;
  border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.3));
  background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.12))}
.pbx-outstrip-imgs .pbx-media-gone{min-height:56px;font-size:9.5px}
.pbx-media-tag{display:inline-block;flex:none;font-size:9.5px;line-height:1.25;padding:1px 4px;border-radius:4px;
  white-space:nowrap;background:color-mix(in srgb,var(--pbx-accent,#5b8fd6) 18%,transparent);color:var(--pbx-accent,#5b8fd6)}
.pbx-media-meta{display:flex;align-items:center;gap:4px;min-width:0;max-width:100%}
.pbx-media-name{font-size:10.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pbx-media-dl{flex:none;font-size:10px;color:var(--pbx-accent,#5b8fd6);text-decoration:none;white-space:nowrap}
.pbx-media-video-el{display:block;width:100%;height:auto;max-height:120px;aspect-ratio:16/9;border-radius:6px;background:#000;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3))}
.pbx-outstrip-imgs .pbx-media-video,.pbx-outstrip-imgs .pbx-media-audio{width:150px}
.pbx-outstrip-imgs .pbx-media-video-el{max-height:84px}
.pbx-outstrip-imgs .pbx-media-image{width:76px}
.pbx-outstrip-imgs .pbx-media-3d{width:122px}
.pbx-media-audio-el{display:block;width:100%;height:32px}
.pbx-media-3d-btn{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;width:100%;height:78px;
  padding:4px;border-radius:6px;cursor:pointer;color:inherit;text-align:center;min-width:0;
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));
  background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.12))}
.pbx-media-3d-btn:hover{border-color:var(--pbx-accent,#5b8fd6)}
.pbx-media-3d-ico{font-size:18px;line-height:1}
.pbx-media-3d-note{font-size:9.5px;color:var(--dsw-alias-label-tertiary,#999)}
.pbx-media-item .pbx-media-name{max-width:100%}
.pbx-model-preview{cursor:default}
.pbx-model-preview .pbx-model-card{width:min(760px,92vw);max-height:90vh;display:flex;flex-direction:column;gap:7px;padding:10px 12px;
  border-radius:10px;background:var(--dsw-alias-bg-layer-1,#1b1b1f);
  border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));box-shadow:0 12px 48px rgba(0,0,0,.5);cursor:default}
.pbx-model-head{display:flex;align-items:center;gap:6px;min-width:0}
.pbx-model-title{font-size:12.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pbx-model-close{flex:none;width:28px;height:28px;border:0;border-radius:50%;cursor:pointer;font-size:17px;line-height:1;
  background:rgba(127,127,127,.2);color:inherit}
.pbx-model-canvas{display:block;width:100%;height:min(56vh,420px);border-radius:8px;cursor:grab;touch-action:none;
  background:color-mix(in srgb,var(--dsw-alias-label-primary,#e5e7eb) 7%,transparent)}
.pbx-model-canvas:active{cursor:grabbing}
.pbx-model-msg{padding:8px;border-radius:6px;font-size:12px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.12))}
.pbx-model-hint{text-align:center}

/* 窄容器（按画布自身宽度由 ResizeObserver 写 data-narrow，不看窗口宽度）：
   右侧面板收成浮层抽屉，主区始终占满宽度；不再固定 328px 把画布挤没。 */
.pbx-root[data-narrow="1"] .pbx-top{row-gap:6px}
.pbx-root[data-narrow="1"] .pbx-canvas{min-height:220px}
.pbx-root[data-narrow="1"] .pbx-side{position:absolute;top:0;right:0;bottom:0;width:min(300px,80%);max-height:none;z-index:32;
  box-shadow:-10px 0 28px rgba(0,0,0,.32);border-radius:10px;
  background:var(--dsw-alias-bg-layer-2,var(--pb-fb-bg,#222228))}
/* 窄容器且抽屉展开时：全功能画布工具栏右侧留出抽屉宽度，避免遮住「导出 API / 适应视图 / 100% / 底色」等按钮 */
.pbx-root[data-narrow="1"][data-side="open"] .pbx-fc-bar{padding-right:calc(min(300px,80%) + 10px)}
.pbx-root[data-side="closed"] .pbx-side{display:none}
.pbx-side-backdrop{position:absolute;inset:0;z-index:31;background:rgba(0,0,0,.28)}
.pbx-side-close{margin-left:auto;font-size:15px;line-height:1;padding:3px 8px;border-radius:6px;border:0;background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary,inherit)}
.pbx-side-close:hover{background:var(--dsw-alias-state-error-primary,#c04a3a);color:var(--dsw-alias-label-primary-foreground,#fff)}
`;

    /* ------------------------------------------------------------ 画布：组件 */

    function CanvasNavIcon(props) {
      const size = Number(props && props.size) || 16;
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true, focusable: "false" },
        h("rect", { x: 2.5, y: 4, width: 7.5, height: 6.5, rx: 1.6, stroke: "currentColor", strokeWidth: 1.6 }),
        h("rect", { x: 14, y: 4, width: 7.5, height: 6.5, rx: 1.6, stroke: "currentColor", strokeWidth: 1.6 }),
        h("rect", { x: 8, y: 14, width: 8, height: 6.5, rx: 1.6, stroke: "currentColor", strokeWidth: 1.6 }),
        h("path", { d: "M10 7.2h4M6.2 10.5v2.3c0 1 .8 1.8 1.8 1.8h2.3M17.8 10.5v2.3c0 1-.8 1.8-1.8 1.8H13.7", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" }),
      );
    }

    /** 节点卡片里的一个控件（combo / number / bool / text / multiline / color）。 */
    function canvasWidgetInput(w, val, setVal, disabled) {
      const kind = w.kind;
      if (val !== null && typeof val === "object") {
        let txt = "";
        try { txt = JSON.stringify(val); } catch { txt = String(val); }
        return h("input", { className: "pbx-input", type: "text", value: txt, readOnly: true, title: w.name });
      }
      if (kind === "combo") {
        const options = Array.isArray(w.options) ? w.options.slice() : [];
        const cur = val === undefined || val === null ? "" : String(val);
        if (val !== undefined && val !== null && !options.some((o) => String(o) === cur)) options.push(val);
        return h("select", {
          className: "pbx-select",
          value: cur,
          disabled: !!disabled,
          onChange: (e) => {
            const sv = e.target.value;
            const found = options.find((o) => String(o) === sv);
            setVal(found === undefined ? sv : found);
          },
        }, options.map((o, i) => h("option", { key: String(o) + ":" + i, value: String(o) }, String(o))));
      }
      if (kind === "bool") {
        return h("input", { className: "pbx-check", type: "checkbox", checked: !!val, disabled: !!disabled, onChange: (e) => setVal(!!e.target.checked) });
      }
      if (kind === "number") {
        const nv = val === "" || val === undefined || val === null ? "" : val;
        const p = {
          className: "pbx-input pbx-num",
          type: "number",
          value: nv,
          disabled: !!disabled,
          onChange: (e) => {
            const raw = e.target.value;
            if (raw === "") { setVal(""); return; }
            const n = Number(raw);
            if (Number.isFinite(n)) setVal(n);
          },
        };
        if (typeof w.min === "number") p.min = w.min;
        if (typeof w.max === "number") p.max = w.max;
        if (typeof w.step === "number") p.step = w.step;
        return h("input", p);
      }
      if (kind === "multiline") {
        return h("textarea", {
          className: "pbx-textarea pbx-node-ta",
          rows: 3,
          value: val === undefined || val === null ? "" : String(val),
          disabled: !!disabled,
          onChange: (e) => setVal(e.target.value),
        });
      }
      return h("input", {
        className: "pbx-input",
        type: "text",
        value: val === undefined || val === null ? "" : String(val),
        disabled: !!disabled,
        onChange: (e) => setVal(e.target.value),
      });
    }

    /**
     * 节点卡片：头部 + 输入端口 + 控件 + 输出端口。
     * 用 React.memo：拖一个节点/改一个控件时其余卡片 props 不变，不重渲染。
     */
    /**
     * 节点中文简介（三层兜底，保证界面上永远显示中文）：
     *   1. 随包词典 data/canvas-descriptions.json 的 nodes[type]；
     *   2. object_info 的 description 本身含中文时直接用；
     *   3. `<中文分类>类节点`（分类译名来自同一份数据的 categories），连分类都没有就写通用中文。
     * 英文原说明不直接铺在卡片上，只作为悬停提示（descEn）。
     */
    function canvasNodeDescText(type, schema, dict, cats) {
      const t = String(type || "");
      const hit = dict && typeof dict[t] === "string" ? dict[t].trim() : "";
      if (hit) return hit;
      const en = schema && typeof schema.description === "string" ? schema.description.trim() : "";
      if (en && /[\u4e00-\u9fff]/.test(en)) return en;
      const cat = schema && typeof schema.category === "string" ? schema.category : "";
      const catZh = cat && cats && typeof cats[cat] === "string" ? String(cats[cat]).trim() : "";
      if (catZh) return catZh + "类节点（简介未收录）";
      return "ComfyUI 节点（简介未收录）";
    }

    const canvasMemo = React.memo || ((c) => c);
    const CanvasNodeCard = canvasMemo(function CanvasNodeCard(props) {
      const { node, schema, pendingSrc, linkType, onHeadDown, onRemove, onOutDown, onInClick, onWidget, onUploadImage, onPickImage,
        onSetMode, onRename, onCycleColor, subgraphDef, onExpandSubgraph, selected } = props;
      // 改名用卡片内联输入框（不依赖 window.prompt：DSH 桌面 WebView 禁用了 prompt）
      const [titleEditing, setTitleEditing] = React.useState(false);
      const [titleDraft, setTitleDraft] = React.useState("");
      const titleCancelRef = React.useRef(false);
      const beginRename = (e) => {
        e.stopPropagation();
        if (typeof onRename !== "function") return;
        setTitleDraft(node.title || "");
        titleCancelRef.current = false;
        setTitleEditing(true);
      };
      const finishRename = () => {
        if (titleCancelRef.current) { titleCancelRef.current = false; setTitleEditing(false); return; }
        const v = String(titleDraft || "").trim();
        setTitleEditing(false);
        if (typeof onRename === "function" && v !== String(node.title || "").trim()) onRename(node.id, v);
      };
      const named = canvasIsObj(node.widgets_values_named) ? node.widgets_values_named : {};
      const inputs = Array.isArray(node.inputs) ? node.inputs : [];
      const linkedInputs = new Map();
      for (const inp of inputs) {
        if (inp && inp.name && inp.link !== null && inp.link !== undefined) linkedInputs.set(inp.name, inp);
      }
      const sockets = [];
      const seen = new Set();
      if (schema) {
        for (const s of schema.inputs) {
          if (!seen.has(s.name)) { seen.add(s.name); sockets.push({ name: s.name, type: s.type }); }
        }
        for (const w of schema.widgets) {
          if (linkedInputs.has(w.name) && !seen.has(w.name)) {
            seen.add(w.name);
            const inp = linkedInputs.get(w.name);
            sockets.push({ name: w.name, type: (inp && inp.type) || w.type || "*" });
          }
        }
      } else {
        for (const inp of inputs) {
          if (inp && inp.name && !seen.has(inp.name)) { seen.add(inp.name); sockets.push({ name: inp.name, type: inp.type || "*" }); }
        }
      }
      const outputs = Array.isArray(node.outputs) ? node.outputs : [];
      const widgets = schema ? schema.widgets : [];
      const sgDef = subgraphDef && canvasIsObj(subgraphDef) ? subgraphDef : null;
      const sgName = sgDef ? String(sgDef.name || sgDef.id || node.type) : "";
      const unknown = !schema && !sgDef;
      const title = node.title || (schema ? schema.type : (sgDef ? sgName : node.type));

      const children = [];
      if ((node.title && schema && node.title !== schema.type)
        || (sgDef && (node.title || sgName !== node.type))) {
        children.push(h("div", { key: "t", className: "pbx-node-type" }, node.type));
      }
      // 节点简介：优先中文简介（data/canvas-descriptions.json），其次 object_info 的 description。
      // 放在节点标题下方，一眼能看出这个节点是干什么的。
      const nodeDesc = typeof props.desc === "string" ? props.desc.trim() : "";
      const descEn = typeof props.descEn === "string" ? props.descEn.trim() : "";
      if (nodeDesc) {
        children.push(h("div", {
          key: "desc",
          className: "pbx-node-desc",
          title: descEn && descEn !== nodeDesc ? nodeDesc + "\n" + descEn : nodeDesc,
        }, nodeDesc));
      }
      if (sgDef) {
        const nested = node._pbxSubgraph && Array.isArray(node._pbxSubgraph.chain) && node._pbxSubgraph.chain.length > 0;
        children.push(h("div", { key: "sg", className: "pbx-subgraph-row" },
          h("span", { className: "pbx-subgraph-badge" }, tc("fc.subgraph")),
          h("span", { className: "pbx-subgraph-name", title: node.type }, sgName + (nested ? " · " + tc("fc.subgraphNested") : "")),
          h("button", {
            type: "button",
            className: "pbx-mini-btn pbx-subgraph-expand",
            "data-pbx-expand": node.id,
            title: tc("fc.expandSubgraphHint"),
            onPointerDown: (e) => e.stopPropagation(),
            onClick: (e) => { e.stopPropagation(); if (typeof onExpandSubgraph === "function") onExpandSubgraph(node.id); },
          }, tc("fc.expandSubgraph")),
        ));
        let sgEntries = [];
        if (canvasIsObj(named) && Object.keys(named).length) sgEntries = Object.entries(named);
        else {
          const sgInputs = Array.isArray(sgDef.inputs) ? sgDef.inputs : [];
          const wv = node.widgets_values;
          if (Array.isArray(wv)) {
            sgEntries = sgInputs.map((inp, i) => [inp && inp.name ? String(inp.name) : ("input_" + i), wv[i]])
              .filter(([, v]) => v !== undefined);
          } else if (wv !== undefined && wv !== null && sgInputs.length === 1) {
            sgEntries = [[sgInputs[0] && sgInputs[0].name ? String(sgInputs[0].name) : "input_0", wv]];
          }
        }
        if (sgEntries.length) {
          children.push(h("div", { key: "sgv", className: "pbx-node-unknown pbx-subgraph-values" }, tc("fc.subgraphValues")));
          for (const [k, v] of sgEntries) {
            let txt = "";
            try { txt = typeof v === "string" ? v : JSON.stringify(v); } catch { txt = String(v); }
            children.push(h("div", { key: "sgu:" + k, className: "pbx-unkv", title: k },
              h("span", { className: "pbx-wlabel" }, k),
              h("span", { className: "pbx-unkv-v" }, txt === undefined ? "" : String(txt)),
            ));
          }
        }
      }
      if (sockets.length) {
        children.push(h("div", { key: "ins", className: "pbx-ios" }, sockets.map((s) => {
          const key = canvasInKey(node.id, s.name);
          const compat = !linkType ? "" : (canvasTypesCompatible(linkType, canvasResolveInputType(node, s.name, schema)) ? "ok" : "bad");
          return h("div", {
            key: "i:" + s.name,
            className: "pbx-port-row pbx-port-in-row",
            "data-pbx-in": key,
            title: (s.type || "*") + " · " + tc("fc.dropIn"),
            onClick: (e) => { e.stopPropagation(); if (typeof onInClick === "function") onInClick(node, s.name); },
          },
            h("span", {
              className: "pbx-port pbx-port-in",
              "data-pbx-port": key,
              "data-filled": linkedInputs.has(s.name) ? "1" : "0",
              "data-link": compat,
              title: tc("fc.dropIn"),
              onClick: (e) => { e.stopPropagation(); if (typeof onInClick === "function") onInClick(node, s.name); },
            }),
            h("span", { className: "pbx-port-name" }, s.name),
            h("span", { className: "pbx-port-type" }, String(s.type || "*")),
          );
        })));
      }
      for (const w of widgets) {
        const val = named[w.name] !== undefined ? named[w.name] : w.default;
        const isLinked = linkedInputs.has(w.name);
        // LoadImage 之类的图片选择控件：多给一个「上传」按钮，上传完直接把文件名写回控件。
        const isImagePick = node.type === "LoadImage" && w.name === "image";
        children.push(h("div", {
          key: "w:" + w.name,
          className: "pbx-wrow",
          "data-multi": w.kind === "multiline" ? "1" : "0",
          "data-pbx-widget": JSON.stringify(["widget", node.id, w.name]),
          "data-link": !linkType ? "" : (canvasTypesCompatible(linkType, canvasResolveInputType(node, w.name, schema)) ? "ok" : "bad"),
          title: linkType ? tc("fc.widgetTarget") : undefined,
          onClick: (e) => {
            if (!linkType) return;
            const t = e.target;
            if (t && typeof t.closest === "function" && t.closest("input,select,textarea,button")) return;
            e.stopPropagation();
            if (typeof onInClick === "function") onInClick(node, w.name);
          },
        },
          h("span", { className: "pbx-wlabel", title: w.name + (isLinked ? " · " + tc("fc.linkedNote") : "") }, w.name),
          h("div", { className: "pbx-wctl" },
            canvasWidgetInput(w, val, (nv) => onWidget(node.id, w.name, nv), isLinked),
            isImagePick ? h("button", {
              type: "button",
              className: "pbx-mini-btn pbx-upload-btn",
              title: tc("ref.uploadHint"),
              onClick: (e) => { e.stopPropagation(); onUploadImage(node.id, w.name); },
            }, tc("ref.upload")) : null,
            isImagePick ? h("button", {
              type: "button",
              className: "pbx-mini-btn pbx-upload-btn",
              title: tc("ref.pickHint"),
              onClick: (e) => { e.stopPropagation(); onPickImage(node.id, w.name); },
            }, tc("ref.pick")) : null,
          ),
        ));
      }
      if (unknown) {
        const entries = Object.entries(named);
        if (entries.length) {
          children.push(h("div", { key: "unk", className: "pbx-node-unknown" }, tc("fc.unknownWidgets")));
          for (const [k, v] of entries) {
            let txt = "";
            try { txt = typeof v === "string" ? v : JSON.stringify(v); } catch { txt = String(v); }
            children.push(h("div", { key: "u:" + k, className: "pbx-unkv", title: k },
              h("span", { className: "pbx-wlabel" }, k),
              h("span", { className: "pbx-unkv-v" }, txt === undefined ? "" : String(txt)),
            ));
          }
        }
      }
      if (outputs.length) {
        children.push(h("div", { key: "outs", className: "pbx-ios pbx-outs" }, outputs.map((o, slot) => {
          const oKey = canvasOutKey(node.id, slot);
          return h("div", { key: "o:" + slot, className: "pbx-port-row pbx-port-out-row" },
            h("span", { className: "pbx-port-type" }, String((o && o.type) || "*")),
            h("span", { className: "pbx-port-name" }, (o && o.name) || ("out" + slot)),
            h("span", {
              className: "pbx-port pbx-port-out",
              "data-pbx-port": oKey,
              "data-filled": Array.isArray(o && o.links) && o.links.length ? "1" : "0",
              "data-on": pendingSrc ? "1" : "0",
              title: tc("fc.dragOut"),
              onPointerDown: (e) => onOutDown(node, slot, (o && o.type) || "*", e),
            }),
          );
        })));
      }

      return h("div", {
        className: "pbx-node",
        "data-pbx-node": node.id,
        "data-subgraph": sgDef ? "1" : "0",
        "data-warn": unknown ? "1" : "0",
        "data-mode": node.mode === 2 || node.mode === 4 ? String(node.mode) : "0",
        "data-selected": selected ? "1" : "0",
        "data-node-color": node._pbxColor || undefined,
        style: { left: Math.round(node.pos[0]) + "px", top: Math.round(node.pos[1]) + "px", ...(node._pbxColor ? { "--node-color": node._pbxColor } : {}) },
        onPointerDown: (e) => {
          // 整个节点卡片都可拖动（标题栏、正文、标签、简介、端口行文字等），
          // 只有输入控件 / 按钮 / 链接 / 端口圆点本身保留自己的交互（不触发节点拖动）。
          // 中键拖动交给画布做平移（不拦在卡片里）。
          if (e.pointerType === "mouse" && e.button === 1) return;
          e.stopPropagation();
          const t = e.target;
          // 连线待命中点控件行（标签/行空白）：不启动节点拖动，让 onClick 完成「控件转输入口」
          if (linkType && t && typeof t.closest === "function" && t.closest("[data-pbx-widget]")) return;
          if (t && typeof t.closest === "function"
            && t.closest("button,input,select,textarea,a,option,[contenteditable='true'],[data-pbx-port],[data-pbx-in]")) return;
          onHeadDown(node, e);
        },
      },
        h("div", { className: "pbx-node-head" },
          titleEditing
            ? h("input", {
                className: "pbx-node-title-input",
                value: titleDraft,
                autoFocus: true,
                placeholder: title,
                "aria-label": tc("fc.renamePrompt"),
                onPointerDown: (e) => e.stopPropagation(),
                onClick: (e) => e.stopPropagation(),
                onChange: (e) => setTitleDraft(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); if (e.currentTarget && e.currentTarget.blur) e.currentTarget.blur(); }
                  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); titleCancelRef.current = true; if (e.currentTarget && e.currentTarget.blur) e.currentTarget.blur(); }
                },
                onBlur: () => finishRename(),
              })
            : h("span", {
                className: "pbx-node-title",
                title: tc("fc.rename") + " · " + node.type,
                onDoubleClick: beginRename,
              }, title),
          unknown ? h("span", { className: "pbx-node-warn", title: tc("nodes.unknown") }, "!") : null,
          h("span", { className: "pbx-node-tools" },
            h("button", {
              type: "button",
              className: "pbx-node-tool",
              "data-on": node.mode === 2 || node.mode === 4 ? "1" : "0",
              title: tc("fc.modeToggle") + " · " + tc(node.mode === 2 ? "fc.mode2" : (node.mode === 4 ? "fc.mode4" : "fc.mode0")),
              onPointerDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); if (typeof onSetMode === "function") onSetMode(node.id); },
            }, node.mode === 2 ? "◌" : (node.mode === 4 ? "⇢" : "●")),
            h("button", {
              type: "button",
              className: "pbx-node-tool",
              title: tc("fc.colorCycle"),
              onPointerDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); if (typeof onCycleColor === "function") onCycleColor(node.id); },
            }, "◐"),
            h("button", {
              type: "button",
              className: "pbx-node-tool pbx-node-rename",
              title: tc("fc.rename"),
              onPointerDown: (e) => e.stopPropagation(),
              onClick: (e) => { e.stopPropagation(); beginRename(e); },
            }, "✎"),
          ),
          h("button", { type: "button", className: "pbx-node-x", title: tc("fc.del"), onClick: (e) => { e.stopPropagation(); onRemove(node.id); } }, "×"),
        ),
        h("div", { className: "pbx-node-body" }, children),
      );
    });

    /* —— 快捷画布 —— */

    function CanvasQuick(props) {
      const { quick, models, modelsErr, modelsLoading, negSupported, lastFocused, setLastFocused, onChange, onOpenLoRAs, queue,
        quickTemplate, quickTemplateLoading, wfList, wfListLoading, wfErr, onPickWorkflow, onPickBuiltin, onReloadWorkflows, onNotice, library, nsfw } = props;
      const fam = canvasFamilyOf(models, quick.family);
      const tpl = canvasCurrentTemplate(models, quick);
      const fams = models && Array.isArray(models.families) ? models.families : [];
      const famModels = fam && Array.isArray(fam.models) ? fam.models : [];
      const samplerOpts = canvasOptionList(models && models.samplers);
      const schedulerOpts = canvasOptionList(models && models.schedulers);
      const s = quick.sampler || {};
      const loras = Array.isArray(quick.loras) ? quick.loras : [];
      const loraList = models && Array.isArray(models.loras) ? models.loras : [];
      const metaOfLora = (name) => loraList.find((l) => l && l.name === name) || null;

      /* —— 工作流模式（workflowId 非空；内置模式全部走原逻辑） —— */
      const wfMode = !!quick.workflowId;
      const wfDesc = wfMode && canvasIsObj(quickTemplate) && quickTemplate.id === quick.workflowId ? quickTemplate : null;
      const wfSup = wfDesc && canvasIsObj(wfDesc.supports) ? wfDesc.supports : null;
      const wfSupport = (k) => (wfSup ? wfSup[k] !== false : true);
      const wfRefs = wfDesc && Array.isArray(wfDesc.refs) ? wfDesc.refs : [];
      const wfLoras = Array.isArray(quick.wfLoras) ? quick.wfLoras : [];
      const wfModelOpts = wfDesc && wfDesc.values && wfDesc.values.model && Array.isArray(wfDesc.values.model.options)
        ? wfDesc.values.model.options : [];
      const wfItems = (Array.isArray(wfList) ? wfList : []).filter((w) => canvasIsObj(w)
        && w.format === "api" && w.exists !== false && !w.disabled && w.id !== undefined && w.id !== null && String(w.id) !== "");
      const wfListed = wfMode ? (wfItems.find((w) => String(w.id) === quick.workflowId) || null) : null;
      const wfLabel = (wfDesc && (wfDesc.label || wfDesc.name)) || (wfListed && (wfListed.label || wfListed.name)) || quick.workflowId || "";
      const wfKind = (wfDesc && wfDesc.kind) || (wfListed && wfListed.kind) || "";
      const wfBaseModel = (wfDesc && wfDesc.baseModel) || (wfListed && wfListed.baseModel) || "";
      const wfFamily = (wfDesc && wfDesc.family) || "";
      // 参考图槽位的选图/上传状态（内置模式不会用到，但 hook 必须无条件调用）
      const [refPicker, setRefPicker] = useState(null);
      const [refBusy, setRefBusy] = useState("");
      const refFileRef = useRef(null);
      const refUploadTargetRef = useRef("");
      const quickNowRef = useRef(quick);
      quickNowRef.current = quick;

      const setPrompt = (k, v) => onChange(Object.assign({}, quick, { prompt: Object.assign({}, quick.prompt, { [k]: v }) }));
      const setSampler = (k, v) => onChange(Object.assign({}, quick, { sampler: Object.assign({}, quick.sampler, { [k]: v }) }));
      const setNum = (k, raw) => {
        if (raw === "") { setSampler(k, ""); return; }
        const n = Number(raw);
        if (Number.isFinite(n)) setSampler(k, n);
      };
      const card = (step, title, extra, ...children) => h("section", { className: "pbx-card" },
        h("div", { className: "pbx-card-head" },
          h("span", { className: "pbx-step" }, step),
          h("b", null, title),
          h("div", { className: "pbx-spacer" }),
          extra || null,
        ),
        ...children,
      );
      const optionWith = (opts, cur) => {
        const arr = opts.slice();
        const c = cur === undefined || cur === null ? "" : String(cur);
        if (c && !arr.some((o) => String(o) === c)) arr.push(cur);
        return arr;
      };
      const numField = (k, label, extraProps) => h("label", { className: "pbx-field" },
        h("span", { className: "pbx-lab" }, label),
        h("input", Object.assign({
          className: "pbx-input pbx-num",
          type: "number",
          value: s[k] === undefined || s[k] === null ? "" : s[k],
          onChange: (e) => setNum(k, e.target.value),
        }, extraProps || {})),
      );

      /* —— 工作流模式：写入器 + 参考图选图/上传 —— */
      const setRef = (nodeId, value) => {
        const cur = quickNowRef.current || quick;
        onChange(Object.assign({}, cur, { refs: Object.assign({}, cur.refs, { [nodeId]: value }) }));
      };
      const setWfModel = (v) => onChange(Object.assign({}, quick, { wfModel: v }));
      const setWfLoraWeight = (idx, weight) => onChange(Object.assign({}, quick, {
        wfLoras: (quick.wfLoras || []).map((l, i) => (i === idx ? Object.assign({}, l, { weight }) : l)),
      }));
      const openRefPicker = (nodeId, initialPane) => {
        setRefPicker({ nodeId, initialPane: initialPane === "pose" || initialPane === "attach" ? initialPane : "comfy" });
      };
      const pickRef = (name) => {
        const target = refPicker && refPicker.nodeId;
        setRefPicker(null);
        if (!target || !name) return;
        setRef(target, name);
      };
      const startRefUpload = (nodeId) => {
        refUploadTargetRef.current = nodeId;
        const el = refFileRef.current;
        if (el) {
          try { el.value = ""; } catch { /* 忽略 */ }
          el.click();
          return;
        }
        if (typeof onNotice === "function") onNotice("error", tc("ref.uploadFail") + "file input 未就绪");
      };
      const onRefFileChange = async (e) => {
        const input = e.target;
        const file = input && input.files && input.files[0];
        const nodeId = refUploadTargetRef.current;
        try {
          if (input) input.value = "";
          if (!file || !nodeId) return;
          setRefBusy(nodeId);
          if (typeof onNotice === "function") onNotice("info", tc("ref.uploading") + " " + file.name);
          const name = await canvasUploadRefImage(file);
          setRef(nodeId, name);
          if (typeof onNotice === "function") onNotice("info", tc("ref.uploaded") + name);
        } catch (err) {
          if (typeof onNotice === "function") onNotice("error", String((err && err.message) || err));
        } finally {
          refUploadTargetRef.current = "";
          setRefBusy("");
        }
      };

      /* —— 工作流/模板选择器（卡片区顶部整行；内置模板与工作流库分组） —— */
      const builtinOpts = [];
      for (const f of fams) {
        if (!f || !f.id) continue;
        const tpls = Array.isArray(f.templates) ? f.templates.filter((t) => t && t.id) : [];
        const list = tpls.length ? tpls : [{ id: f.id + "/t2i", label: "t2i" }];
        for (const t of list) {
          builtinOpts.push({ value: "b|" + f.id + "|" + t.id, label: (f.label || f.id) + " · " + (t.label || t.id) });
        }
      }
      const wfKinds = [];
      const wfKindMap = {};
      for (const w of wfItems) {
        const k = String(w.kind || "");
        if (!wfKindMap[k]) { wfKindMap[k] = []; wfKinds.push(k); }
        wfKindMap[k].push(w);
      }
      const wfKindGroups = wfKinds.map((k) => h("optgroup", { key: "wfgroup:" + (k || "_"), label: k ? tc("wf.pick.library") + k : tc("wf.pick.libraryPlain") },
        ...wfKindMap[k].map((w) => {
          const wid = String(w.id);
          const nm = String(w.label || w.name || wid);
          const tags = [];
          if (w.kind) tags.push(String(w.kind));
          if (w.needsRef) tags.push(tc("wf.needsRef"));
          return h("option", { key: "wf:" + wid, value: "w|" + wid }, nm + (tags.length ? " · " + tags.join(" · ") : ""));
        })));
      const selValue = wfMode ? ("w|" + quick.workflowId) : ("b|" + (quick.family || "") + "|" + (quick.templateId || ""));
      const hasSel = wfMode
        ? wfItems.some((w) => String(w.id) === quick.workflowId)
        : builtinOpts.some((o) => o.value === selValue);
      const onPickSource = (e) => {
        const v = String(e.target.value || "");
        if (!v) return;
        if (v.indexOf("w|") === 0) {
          const wid = v.slice(2);
          if (wid && typeof onPickWorkflow === "function") onPickWorkflow(wid);
          return;
        }
        if (v.indexOf("b|") === 0 && typeof onPickBuiltin === "function") {
          const parts = v.slice(2).split("|");
          onPickBuiltin(parts[0] || "", parts[1] || "");
        }
      };
      const backBuiltin = () => {
        let target = null;
        for (const f of fams) {
          if (!f || !f.id) continue;
          const tpls = Array.isArray(f.templates) ? f.templates.filter((t) => t && t.id) : [];
          const tid = tpls.length ? tpls[0].id : (f.id + "/t2i");
          if (quick.family && f.id === quick.family) { target = { famId: f.id, tplId: tid }; break; }
          if (!target) target = { famId: f.id, tplId: tid };
        }
        if (typeof onPickBuiltin === "function") onPickBuiltin(target ? target.famId : "", target ? target.tplId : "");
      };
      const wfPickCard = h("section", { className: "pbx-card pbx-wf-pick" },
        h("div", { className: "pbx-card-head" },
          h("span", { className: "pbx-step" }, "◆"),
          h("b", null, tc("wf.pick.label")),
          h("div", { className: "pbx-spacer" }),
          wfMode ? h("span", { className: "pbx-tag", "data-kind": "on" }, tc("wf.mode.wf")) : null,
          quickTemplateLoading ? h("span", { className: "pbx-hint" }, tc("wf.pick.loading")) : null,
        ),
        h("div", { className: "pbx-row" },
          h("select", { className: "pbx-select", style: { flex: "1 1 220px", minWidth: 0 }, value: hasSel ? selValue : (wfMode ? selValue : ""), onChange: onPickSource },
            !hasSel && !wfMode ? h("option", { value: "", disabled: true }, tc("wf.pick.placeholder")) : null,
            !hasSel && wfMode ? h("option", { key: "cur", value: selValue, disabled: true }, wfLabel || quick.workflowId) : null,
            builtinOpts.length ? h("optgroup", { label: tc("wf.pick.builtin") },
              ...builtinOpts.map((o) => h("option", { key: o.value, value: o.value }, o.label))) : null,
            ...wfKindGroups,
          ),
          wfMode ? h("button", { type: "button", className: "pbx-mini-btn", title: tc("wf.card.back"), onClick: backBuiltin }, tc("wf.card.back")) : null,
        ),
        wfErr && !wfListLoading ? h("div", { className: "pbx-row" },
          h("span", { className: "pbx-err" }, tc("wf.pick.loadErr") + wfErr),
          h("button", { type: "button", className: "pbx-mini-btn", onClick: () => { if (typeof onReloadWorkflows === "function") onReloadWorkflows(); } }, tc("retry")),
        ) : (models && !wfListLoading && !wfItems.length ? h("div", { className: "pbx-hint" }, tc("wf.pick.empty")) : null),
        wfMode ? h("div", { className: "pbx-wf-info" },
          h("span", { className: "pbx-tag", "data-kind": "on", title: quick.workflowId }, wfLabel || quick.workflowId),
          wfKind ? h("span", { className: "pbx-tag", "data-kind": "plain" }, wfKind) : null,
          wfBaseModel ? h("span", { className: "pbx-tag", "data-kind": "plain", title: tc("wf.baseModel") }, wfBaseModel) : null,
          wfFamily ? h("span", { className: "pbx-hint" }, tc("wf.family") + " " + wfFamily) : null,
        ) : null,
      );
      let stepCount = 0;
      const nextStep = () => {
        stepCount += 1;
        return ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧"][stepCount - 1] || String(stepCount);
      };

      /* ① 提示词（workflow 模式按 supports.prompt / supports.negative 自适应；内置模式原样） */
      const wfPosOk = !wfMode || wfSupport("prompt");
      // cfg=1 时 ComfyUI 数学上丢弃负向分支（analyzeWorkflow 给 supports.negative=false +
      // negativeReason="cfg1"）。但 cfg 在画布上可调，旧画板 negDisabledFor 也按当前 cfg
      // 动态判：用户把 CFG 调到 >1 后负向重新可用，所以这里按当前 quick.sampler.cfg 动态放开。
      const wfNegReason = wfDesc && typeof wfDesc.negativeReason === "string" ? wfDesc.negativeReason : "";
      const wfCfgRaw = s.cfg;
      const wfCfgNum = (wfCfgRaw === "" || wfCfgRaw === null || wfCfgRaw === undefined) ? NaN : Number(wfCfgRaw);
      const wfNegCfgBlocked = wfMode && wfNegReason === "cfg1" && !(Number.isFinite(wfCfgNum) && Math.abs(wfCfgNum - 1) > 1e-6);
      const wfNegOk = !wfMode || ((wfSupport("negative") || wfNegReason === "cfg1") && !wfNegCfgBlocked);
      const negAllReady = !!(library && Array.isArray(library.terms) && library.terms.length);
      const nsfwOff = nsfwBlockedOf(nsfw);
      // 负向框内「一键添加全部负向词」：只追加、不覆盖，已在框里的词跳过。
      // false = 无 NSFW（排除敏感词条/敏感组），true = 含 NSFW（全部负向词）。
      const addAllNegativeTerms = (includeSensitive) => {
        if (includeSensitive && nsfwOff) {
          if (typeof onNotice === "function") onNotice("warn", tc("lib.sensoff"));
          return;
        }
        const res = appendNegativeAll(quick.prompt && quick.prompt.negative, library, includeSensitive);
        if (!res.added) {
          if (typeof onNotice === "function") onNotice("info", tc("lib.negall.none", { total: res.total }));
          return;
        }
        setPrompt("negative", res.text);
        setLastFocused("negative");
        if (typeof onNotice === "function") onNotice("info", tc("lib.negall.added", { n: res.added, total: res.total }));
      };
      const promptCard = card(nextStep(), tc("prompt.pos"), null,
        wfMode && !wfPosOk ? h("div", { className: "pbx-hint pbx-neg-hint" }, tc("wf.prompt.none")) : null,
        wfPosOk ? h("div", { className: "pbx-row" },
          h("span", { className: "pbx-hint" }, tc("prompt.target") + "：" + ((lastFocused === "negative" && wfNegOk) ? tc("prompt.focusNeg") : tc("prompt.focusPos"))),
          h("div", { className: "pbx-spacer" }),
          h("button", { type: "button", className: "pbx-mini-btn", onClick: () => setPrompt("positive", "") }, tc("prompt.clear") + " " + tc("prompt.focusPos")),
        ) : null,
        wfPosOk ? h("textarea", {
          className: "pbx-textarea pbx-ta-pos",
          placeholder: tc("prompt.posPh"),
          value: (quick.prompt && quick.prompt.positive) || "",
          onFocus: () => setLastFocused("positive"),
          onChange: (e) => setPrompt("positive", e.target.value),
        }) : null,
        wfNegOk ? h("div", { className: "pbx-row" },
          h("span", { className: "pbx-lab" }, tc("prompt.neg")),
          h("div", { className: "pbx-spacer" }),
          h("button", { type: "button", className: "pbx-mini-btn", disabled: !negAllReady, title: tc("lib.negall.nosfwTitle"), onClick: () => addAllNegativeTerms(false) }, tc("lib.negall.nosfw")),
          h("button", { type: "button", className: "pbx-mini-btn", disabled: !negAllReady || nsfwOff, title: nsfwOff ? tc("lib.sensoff") : tc("lib.negall.nsfwTitle"), onClick: () => { if (!nsfwOff) addAllNegativeTerms(true); } }, tc("lib.negall.nsfw")),
          h("button", { type: "button", className: "pbx-mini-btn", onClick: () => setPrompt("negative", "") }, tc("prompt.clear")),
        ) : null,
        wfNegOk ? h("textarea", {
          className: "pbx-textarea pbx-ta-neg",
          placeholder: tc("prompt.negPh"),
          value: (quick.prompt && quick.prompt.negative) || "",
          onFocus: () => setLastFocused("negative"),
          onChange: (e) => setPrompt("negative", e.target.value),
        }) : null,
        wfMode && !wfNegOk ? h("div", { className: "pbx-hint pbx-neg-hint" }, wfNegCfgBlocked ? tc("wf.prompt.negcfg1") : tc("wf.prompt.noneg")) : null,
        !wfMode && !negSupported ? h("div", { className: "pbx-hint pbx-neg-hint" }, tc("tpl.negativeHint")) : null,
      );

      /* 参考图（仅 workflow 模式且 descriptor 有 refs 槽位时显示） */
      // 槽位角色照旧画板 roleOf 规则（mask 优先，其次看当前文件名）；
      // 多槽位且全是「参考图」时按序号叫 参考图 1/2…
      const wfRefRoles = wfRefs.map((r) => {
        const nid = String(r.nodeId);
        const cur = (quick.refs && typeof quick.refs[nid] === "string") ? quick.refs[nid] : "";
        return canvasRefRole(r.mask ? "mask" : (r.type || ""), cur);
      });
      const wfRefAllDefault = wfRefs.length > 1 && wfRefRoles.every((x) => x === "参考图");
      const refsCard = wfMode && wfRefs.length ? card(nextStep(), tc("wf.ref.title"), null,
        ...wfRefs.map((r, idx) => {
          const nid = String(r.nodeId);
          const cur = (quick.refs && typeof quick.refs[nid] === "string") ? quick.refs[nid] : "";
          const busy = refBusy === nid;
          const role = wfRefAllDefault ? "参考图 " + (idx + 1) : wfRefRoles[idx];
          // 默认页签：槽位角色是「姿势图」→ 姿势库；其他 → ComfyUI 已有
          const initPane = wfRefRoles[idx] === "姿势图" ? "pose" : "comfy";
          return h("div", { key: nid, className: "pbx-ref-slot" },
            h("div", { className: "pbx-row" },
              h("span", { className: "pbx-tag", "data-kind": r.mask ? "warn" : "plain" }, role + " #" + nid),
            ),
            h("div", { className: "pbx-row" },
              h("input", {
                className: "pbx-input",
                style: { flex: "1 1 110px", minWidth: 0 },
                type: "text",
                value: cur,
                placeholder: tc("wf.ref.ph"),
                title: cur || "",
                onChange: (e) => setRef(nid, e.target.value),
              }),
              h("button", { type: "button", className: "pbx-mini-btn", disabled: busy, title: tc("ref.pickHint"), onClick: () => openRefPicker(nid, initPane) }, tc("ref.pick")),
              h("button", { type: "button", className: "pbx-mini-btn", disabled: busy, onClick: () => startRefUpload(nid) }, busy ? tc("ref.uploading") : tc("ref.upload")),
            ),
            cur ? h("img", { className: "pbx-ref-img", src: canvasRefImageUrl(cur), alt: cur, title: cur, loading: "lazy" }) : null,
          );
        }),
      ) : null;

      /* ② 底模（workflow 模式显示工作流信息 + 可选底模下拉；内置模式保持原样） */
      const wfMetaText = [
        wfLabel ? tc("wf.card.base") + "：" + wfLabel : "",
        wfKind ? tc("wf.kind") + " " + wfKind : "",
        wfBaseModel ? tc("wf.baseModel") + " " + wfBaseModel : "",
        wfFamily ? tc("wf.family") + " " + wfFamily : "",
      ].filter(Boolean).join(" · ");
      const baseCard = wfMode
        ? card(nextStep(), tc("wf.card.base"), null,
            quickTemplateLoading && !wfDesc ? h("div", { className: "pbx-hint" }, tc("wf.pick.loading")) : null,
            !quickTemplateLoading && !wfDesc ? h("div", { className: "pbx-row" },
              h("span", { className: "pbx-hint" }, tc("wf.noDesc")),
              h("button", { type: "button", className: "pbx-mini-btn", onClick: () => { if (typeof onPickWorkflow === "function") onPickWorkflow(quick.workflowId); } }, tc("retry")),
            ) : null,
            wfMetaText ? h("div", { className: "pbx-meta" }, wfMetaText) : null,
            wfDesc && wfSupport("model") && wfModelOpts.length ? h("label", { className: "pbx-field" },
              h("span", { className: "pbx-lab" }, tc("base.model")),
              h("select", { className: "pbx-select", value: String(quick.wfModel || ""), onChange: (e) => setWfModel(e.target.value) },
                ...optionWith(wfModelOpts, quick.wfModel).map((o) => h("option", { key: String(o), value: String(o) }, String(o))),
              ),
            ) : null,
            wfDesc && wfDesc.notes && wfDesc.notes.length ? h("div", { className: "pbx-meta" }, tc("wf.notes") + " · " + wfDesc.notes.join(" · ")) : null,
            // 告警与旧画板同口径分级：逐条【正常/异常/待核实】+ ↳ 理由，避免设计说明
            // （cfg=1、单输出编码器等）也用告警橙色吓人。
            wfDesc && wfDesc.warnings && wfDesc.warnings.length ? renderWfWarnings(wfDesc.warnings) : null,
          )
        : card(nextStep(), tc("tab.base"), null,
            !models && (modelsLoading || !modelsErr) ? h("div", { className: "pbx-hint" }, tc("models.loading")) : null,
            !models && modelsErr ? h("div", { className: "pbx-side-inner" },
              h("div", { className: "pbx-err" }, tc("models.err") + modelsErr),
              h("button", { type: "button", className: "pbx-btn", onClick: props.onRefreshModels }, tc("retry")),
            ) : null,
            models && !fams.length ? h("div", { className: "pbx-empty" }, tc("base.none")) : null,
            fams.length ? h("label", { className: "pbx-field" },
              h("span", { className: "pbx-lab" }, tc("base.family")),
              h("select", { className: "pbx-select", value: quick.family || "", onChange: (e) => props.onSwitchFamily(e.target.value) },
                ...fams.map((f) => h("option", { key: f.id, value: f.id }, (f.label || f.id) + (f.available === false ? " · " + tc("base.unavailable") : ""))),
              ),
            ) : null,
            fam && Array.isArray(fam.templates) && fam.templates.length ? h("label", { className: "pbx-field" },
              h("span", { className: "pbx-lab" }, tc("base.template")),
              h("select", { className: "pbx-select", value: quick.templateId || "", onChange: (e) => props.onSwitchTemplate(e.target.value) },
                ...fam.templates.filter((t) => t && t.id).map((t) => h("option", { key: t.id, value: t.id }, (t.label || t.id) + (t.negativeSupport === false ? " · " + tc("tpl.noneg") : ""))),
              ),
            ) : null,
            famModels.length ? h("label", { className: "pbx-field" },
              h("span", { className: "pbx-lab" }, tc("base.model")),
              h("select", { className: "pbx-select", value: (quick.base && quick.base.model) || "", onChange: (e) => props.onPickModel(quick.family, e.target.value) },
                ...famModels.map((m) => h("option", { key: m.name, value: m.name }, m.name + (m.available === false ? " · " + tc("base.missing") : ""))),
              ),
            ) : null,
            fam ? h("div", { className: "pbx-meta" }, [
              fam.loader ? tc("base.loader") + " " + fam.loader : "",
              fam.clip ? "CLIP " + fam.clip + (fam.clipType ? " (" + fam.clipType + ")" : "") : "",
              fam.vae ? "VAE " + fam.vae : "",
            ].filter(Boolean).join(" · ")) : null,
            fam && fam.available === false ? h("div", { className: "pbx-warn" }, tc("base.unavailable")) : null,
            tpl && tpl.negativeSupport === false ? h("div", { className: "pbx-hint" }, tc("tpl.negativeHint")) : null,
          );

      /* ③ LoRA（workflow 模式列 wfLoras 节点，只读名字 + 权重；内置模式原样） */
      const loraCard = wfMode
        ? card(nextStep(), tc("lora.title"), null,
            wfLoras.length ? h("div", { className: "pbx-lora-list" }, ...wfLoras.map((l, idx) => {
              const key = String(l.nodeId || "") + ":" + idx;
              return h("div", { key, className: "pbx-lora-item" },
                h("div", { className: "pbx-lora-item-top" },
                  h("span", { className: "pbx-lora-item-name", title: (l.name || "") + " #" + l.nodeId }, l.name || ("#" + l.nodeId)),
                  h("input", {
                    className: "pbx-input pbx-weight",
                    type: "number",
                    min: 0,
                    max: 2,
                    step: 0.05,
                    value: l.weight === undefined || l.weight === null ? "" : l.weight,
                    title: tc("lora.weight"),
                    onChange: (e) => {
                      const raw = e.target.value;
                      setWfLoraWeight(idx, raw === "" ? "" : (Number.isFinite(Number(raw)) ? Number(raw) : l.weight));
                    },
                  }),
                ),
              );
            })) : h("div", { className: "pbx-hint" }, wfDesc ? tc("wf.lora.none") : (quickTemplateLoading ? tc("wf.pick.loading") : tc("wf.noDesc"))),
          )
        : card(nextStep(), tc("lora.title"),
            h("button", { type: "button", className: "pbx-mini-btn", onClick: onOpenLoRAs }, tc("lora.add")),
            !loras.length ? h("div", { className: "pbx-hint" }, tc("lora.none")) : null,
            loras.length ? h("div", { className: "pbx-lora-list" }, ...loras.map((l) => {
              const meta = metaOfLora(l.name);
              const descText = (meta && (meta.desc || meta.note)) || "";
              return h("div", { key: l.name, className: "pbx-lora-item" },
                h("div", { className: "pbx-lora-item-top" },
                  h("span", { className: "pbx-lora-item-name", title: l.name + (descText ? " · " + descText : "") }, (meta && (meta.label || meta.file)) || l.name),
                  h("input", {
                    className: "pbx-input pbx-weight",
                    type: "number",
                    min: 0,
                    max: 2,
                    step: 0.05,
                    value: l.weight === undefined || l.weight === null ? "" : l.weight,
                    title: tc("lora.weight"),
                    onChange: (e) => {
                      const raw = e.target.value;
                      props.onSetLoraWeight(l.name, raw === "" ? "" : (Number.isFinite(Number(raw)) ? Number(raw) : l.weight));
                    },
                  }),
                  h("button", { type: "button", className: "pbx-mini-btn", title: tc("lora.remove"), onClick: () => props.onRemoveLora(l.name) }, "×"),
                ),
                descText ? h("div", { className: "pbx-lora-item-desc", title: descText }, descText) : null,
              );
            })) : null,
          );

      /* ④ 采样（workflow 模式按 supports 显隐；内置模式原样全显示） */
      const sizePresets = [[832, 1216], [1216, 832], [1024, 1024], [512, 512]];
      const wfSizeOk = !wfMode || wfSupport("size");
      const wfStepsOk = !wfMode || wfSupport("steps");
      const wfCfgOk = !wfMode || wfSupport("cfg");
      const wfSeedOk = !wfMode || wfSupport("seed");
      const wfDenoiseOk = !wfMode || wfSupport("denoise");
      const wfSamplerOk = !wfMode || wfSupport("sampler");
      const wfSchedulerOk = !wfMode || wfSupport("scheduler");
      const samplerFields = [];
      if (wfSizeOk) samplerFields.push(numField("width", tc("sampler.width"), { min: 64, max: 4096, step: 8 }));
      if (wfSizeOk) samplerFields.push(numField("height", tc("sampler.height"), { min: 64, max: 4096, step: 8 }));
      if (wfStepsOk) samplerFields.push(numField("steps", tc("sampler.steps"), { min: 1, max: 400, step: 1 }));
      if (wfCfgOk) samplerFields.push(numField("cfg", tc("sampler.cfg"), { min: 0, max: 50, step: 0.1 }));
      if (wfSeedOk) samplerFields.push(h("label", { className: "pbx-field" },
        h("span", { className: "pbx-lab" }, tc("sampler.seed")),
        h("div", { className: "pbx-row" },
          h("input", {
            className: "pbx-input pbx-num",
            style: { flex: "1 1 60px", minWidth: 0 },
            type: "number",
            step: 1,
            value: s.seed === undefined || s.seed === null ? -1 : s.seed,
            onChange: (e) => setNum("seed", e.target.value),
          }),
          h("button", { type: "button", className: "pbx-mini-btn", title: tc("sampler.rand"), onClick: () => setSampler("seed", -1) }, "🎲"),
        ),
      ));
      if (wfDenoiseOk) samplerFields.push(numField("denoise", tc("sampler.denoise"), { min: 0, max: 1, step: 0.05 }));
      const samplerNone = wfMode && !samplerFields.length && !wfSamplerOk && !wfSchedulerOk;
      const samplerCard = card(nextStep(), tc("sampler.title"), null,
        samplerNone ? h("div", { className: "pbx-hint" }, tc("wf.sampler.none")) : null,
        wfSizeOk ? h("div", { className: "pbx-presets" }, ...sizePresets.map((pair) => {
          const w = pair[0], hh = pair[1];
          const on = toNum(s.width, 0) === w && toNum(s.height, 0) === hh;
          return h("button", {
            key: w + "x" + hh,
            type: "button",
            className: "pbx-chip",
            "data-on": on ? "1" : "0",
            onClick: () => onChange(Object.assign({}, quick, { sampler: Object.assign({}, quick.sampler, { width: w, height: hh }) })),
          }, w + "×" + hh);
        })) : null,
        samplerFields.length ? h("div", { className: "pbx-field-grid" }, ...samplerFields) : null,
        wfSamplerOk ? h("label", { className: "pbx-field" },
          h("span", { className: "pbx-lab" }, tc("sampler.sampler")),
          samplerOpts.length
            ? h("select", { className: "pbx-select", value: String(s.sampler || ""), onChange: (e) => setSampler("sampler", e.target.value) },
                ...optionWith(samplerOpts, s.sampler).map((o) => h("option", { key: o, value: o }, o)))
            : h("input", { className: "pbx-input", type: "text", value: s.sampler || "", onChange: (e) => setSampler("sampler", e.target.value) }),
        ) : null,
        wfSchedulerOk ? h("label", { className: "pbx-field" },
          h("span", { className: "pbx-lab" }, tc("sampler.scheduler")),
          schedulerOpts.length
            ? h("select", { className: "pbx-select", value: String(s.scheduler || ""), onChange: (e) => setSampler("scheduler", e.target.value) },
                ...optionWith(schedulerOpts, s.scheduler).map((o) => h("option", { key: o, value: o }, o)))
            : h("input", { className: "pbx-input", type: "text", value: s.scheduler || "", onChange: (e) => setSampler("scheduler", e.target.value) }),
        ) : null,
      );

      /* ⑤ 输出 */
      const latest = canvasLatestJob(queue);
      const latestJob = latest ? latest.job : null;
      const latestMedia = latestJob ? canvasJobMedia(latestJob) : [];
      const latestPct = latestJob ? canvasProgressPercent(latestJob.progress) : null;
      const latestStatusRaw = latest ? (latest.running ? "running" : String(latestJob.status || "done")) : "";
      const statusKey = ["done", "error", "canceled", "lost", "running", "queued"].indexOf(latestStatusRaw) >= 0 ? latestStatusRaw : "done";
      const tone = statusKey === "done" ? "ok" : (statusKey === "error" ? "err" : "plain");
      const wfPrefixOk = !wfMode || wfSupport("prefix");
      const outputCard = card(nextStep(), tc("output.title"), null,
        wfPrefixOk ? h("label", { className: "pbx-field" },
          h("span", { className: "pbx-lab" }, tc("output.prefix")),
          h("input", {
            className: "pbx-input",
            type: "text",
            value: (quick.output && quick.output.prefix) || "",
            onChange: (e) => onChange(Object.assign({}, quick, { output: Object.assign({}, quick.output, { prefix: e.target.value }) })),
          }),
        ) : h("div", { className: "pbx-hint" }, tc("wf.output.noprefix")),
        latest ? h("div", { className: "pbx-out-status" },
          h("span", { className: "pbx-tag", "data-kind": latestJob.source === "agent" ? "agent" : "user" }, latestJob.source === "agent" ? tc("queue.agent") : tc("queue.user")),
          h("span", { className: "pbx-tag", "data-kind": tone }, tc("output." + statusKey)),
          h("span", { className: "pbx-hint", title: latestJob.label || latestJob.jobId || "" }, latestJob.label || latestJob.jobId || ""),
          latestPct !== null ? h("span", { className: "pbx-hint" }, latestPct + "%") : null,
        ) : null,
        latestPct !== null && latestStatusRaw === "running" ? h("div", { className: "pbx-out-bar" },
          h("span", { className: "pbx-out-fill", style: { width: latestPct + "%" } })) : null,
        latest && latestJob.error ? h("div", { className: "pbx-err", title: String(latestJob.error) }, canvasJobErrorText(latestJob)) : null,
        latestMedia.length ? h(CanvasMediaList, { media: latestMedia, variant: "card" }) : (latest && latestStatusRaw === "done" ? h("div", { className: "pbx-hint" }, tc("output.noimgs")) : null),
        !latest ? h("div", { className: "pbx-hint" }, tc("output.none")) : null,
      );

      return h("div", { className: "pbx-quick" },
        wfPickCard, promptCard, refsCard, baseCard, loraCard, samplerCard, outputCard,
        refPicker ? h(CanvasRefSourcePicker, {
          initialPane: refPicker.initialPane,
          title: tc("ref.pickerTitle"),
          onClose: () => setRefPicker(null),
          onPick: pickRef,
          onNotice,
        }) : null,
        h("input", {
          ref: refFileRef,
          type: "file",
          accept: "image/png,image/jpeg,image/webp",
          className: "pbx-hidden-file",
          tabIndex: -1,
          onChange: onRefFileChange,
        }),
      );
    }

    /* —— 侧栏：底模 —— */

    function CanvasBasePanel(props) {
      const { models, modelsErr, modelsLoading, modelsRefreshing, quick, onPickModel, onSwitchFamily, onSwitchTemplate, onRefresh } = props;
      if (modelsLoading && !models) return h("div", { className: "pbx-empty" }, tc("models.loading"));
      if (modelsErr && !models) {
        return h("div", { className: "pbx-side-inner" },
          h("div", { className: "pbx-err" }, tc("models.err") + modelsErr),
          h("button", { type: "button", className: "pbx-btn", onClick: onRefresh }, tc("retry")),
        );
      }
      const fams = models && Array.isArray(models.families) ? models.families : [];
      const src = models && models.source;
      const srcKey = src === "live" ? "source.live" : (src === "cache" ? "source.cache" : "source.seed");
      return h("div", { className: "pbx-side-inner" },
        h("div", { className: "pbx-row" },
          h("span", { className: "pbx-tag", "data-kind": models && models.offline ? "off" : "ok" }, tc(srcKey)),
          models && models.offline ? h("span", { className: "pbx-hint" }, tc("comfy.offline.models")) : null,
          models && models.fetchedAt ? h("span", { className: "pbx-hint" }, tc("fetched") + " " + canvasTimeText(models.fetchedAt)) : null,
          h("div", { className: "pbx-spacer" }),
          h("button", { type: "button", className: "pbx-btn", disabled: !!modelsRefreshing, onClick: onRefresh }, modelsRefreshing ? tc("loading") : tc("refresh")),
        ),
        modelsErr ? h("div", { className: "pbx-warn" }, tc("models.err") + modelsErr) : null,
        h("div", { className: "pbx-hint" }, tc("base.hint")),
        !fams.length ? h("div", { className: "pbx-empty" }, tc("base.none")) : null,
        ...fams.map((fam) => {
          const isCur = quick.family === fam.id;
          const modelsArr = Array.isArray(fam.models) ? fam.models : [];
          const tpls = Array.isArray(fam.templates) ? fam.templates.filter((t) => t && t.id) : [];
          return h("div", { key: fam.id, className: "pbx-fam", "data-on": isCur ? "1" : "0" },
            h("button", { type: "button", className: "pbx-fam-head", title: tc("base.pickFamily"), onClick: () => onSwitchFamily(fam.id) },
              h("span", { className: "pbx-fam-name" }, fam.label || fam.id),
              fam.available === false ? h("span", { className: "pbx-tag", "data-kind": "off" }, tc("base.unavailable")) : null,
              isCur ? h("span", { className: "pbx-tag", "data-kind": "on" }, tc("base.current")) : null,
            ),
            isCur && tpls.length ? h("label", { className: "pbx-row" },
              h("span", { className: "pbx-lab" }, tc("base.template")),
              h("select", {
                className: "pbx-select",
                style: { flex: "1 1 120px", width: "auto" },
                value: quick.templateId || "",
                onChange: (e) => onSwitchTemplate(e.target.value),
              }, ...tpls.map((t) => h("option", { key: t.id, value: t.id }, (t.label || t.id) + (t.negativeSupport === false ? " · " + tc("tpl.noneg") : "")))),
            ) : null,
            h("div", { className: "pbx-meta" }, [
              fam.loader ? tc("base.loader") + " " + fam.loader : "",
              fam.clip ? "CLIP " + fam.clip + (fam.clipType ? " (" + fam.clipType + ")" : "") : "",
              fam.vae ? "VAE " + fam.vae : "",
            ].filter(Boolean).join(" · ")),
            h("div", { className: "pbx-fam-models" }, ...modelsArr.map((m) => {
              if (!m || typeof m.name !== "string") return null;
              const on = isCur && quick.base && quick.base.model === m.name;
              return h("button", {
                key: m.name,
                type: "button",
                className: "pbx-model",
                "data-on": on ? "1" : "0",
                title: m.name,
                onClick: () => onPickModel(fam.id, m.name),
              },
                h("span", { className: "pbx-model-name" }, m.name),
                m.available === false
                  ? h("span", { className: "pbx-tag", "data-kind": "off" }, tc("base.missing"))
                  : (m.available === null || m.available === undefined ? h("span", { className: "pbx-tag", "data-kind": "unknown" }, tc("base.unknown")) : null),
              );
            })),
          );
        }),
      );
    }

    /* —— 侧栏：LoRA —— */

    function CanvasLoraPanel(props) {
      const { models, quick, showAll, setShowAll, onToggle, onSetWeight } = props;
      const [q, setQ] = useState("");
      const loras = models && Array.isArray(models.loras) ? models.loras.filter((l) => canvasIsObj(l) && typeof l.name === "string") : [];
      const fam = quick.family || "";
      const needle = q.trim().toLowerCase();
      const selected = new Map((quick.loras || []).map((l) => [l.name, l]));
      const list = loras.filter((l) => {
        if (!showAll && fam && l.family && l.family !== fam) return false;
        if (!needle) return true;
        return `${l.name} ${l.label || ""} ${l.folder || ""} ${l.note || ""} ${l.desc || ""}`.toLowerCase().indexOf(needle) >= 0;
      });
      return h("div", { className: "pbx-side-inner" },
        h("div", { className: "pbx-row" },
          h("input", { className: "pbx-input", style: { flex: "1 1 120px", width: "auto" }, placeholder: tc("lora.search"), value: q, onChange: (e) => setQ(e.target.value) }),
          h("button", { type: "button", className: "pbx-chip", "data-on": showAll ? "1" : "0", onClick: () => setShowAll(!showAll) }, showAll ? tc("lora.all") : tc("lora.onlyFamily")),
        ),
        h("div", { className: "pbx-hint" }, tc("lora.selected") + " " + selected.size + " · " + tc("lora.listCount") + " " + list.length),
        !list.length ? h("div", { className: "pbx-empty" }, tc("lora.empty")) : null,
        ...list.map((l) => {
          const on = selected.has(l.name);
          const w = on ? selected.get(l.name).weight : 1;
          return h("div", { key: l.name, className: "pbx-lora-row", "data-on": on ? "1" : "0" },
            h("button", { type: "button", className: "pbx-lora-main", title: l.name, onClick: () => onToggle(l.name) },
              h("span", { className: "pbx-lora-label" }, l.label || l.file || l.name),
              h("span", { className: "pbx-lora-name" }, l.name),
              h("span", { className: "pbx-row pbx-gap4" },
                l.family ? h("span", { className: "pbx-tag", "data-kind": "plain" }, l.family) : h("span", { className: "pbx-tag", "data-kind": "plain" }, tc("lora.unknownFam")),
                l.compat === "ok"
                  ? h("span", { className: "pbx-tag", "data-kind": "ok" }, tc("lora.compat.ok"))
                  : h("span", { className: "pbx-tag", "data-kind": "unknown" }, tc("lora.compat.unknown")),
                on ? h("span", { className: "pbx-tag", "data-kind": "on" }, tc("lora.selected")) : null,
              ),
              (l.desc || l.note) ? h("span", { className: "pbx-lora-desc", title: l.desc || l.note }, l.desc || l.note) : null,
              (l.note && l.desc && l.note !== l.desc) ? h("span", { className: "pbx-hint" }, l.note) : null,
            ),
            on ? h("input", {
              className: "pbx-input pbx-weight",
              type: "number",
              min: 0,
              max: 2,
              step: 0.05,
              value: w === undefined || w === null ? "" : w,
              title: tc("lora.weight"),
              onChange: (e) => {
                const raw = e.target.value;
                onSetWeight(l.name, raw === "" ? "" : (Number.isFinite(Number(raw)) ? Number(raw) : w));
              },
            }) : null,
          );
        }),
      );
    }

    /* —— 侧栏：词库（简版，/prompt-board/library） —— */

    function CanvasLibraryPanel(props) {
      const { library, libLoading, libErr, lastFocused, setLastFocused, onAppend, onReload, nsfw } = props;
      const [q, setQ] = useState("");
      const [openMap, setOpenMap] = useState({});
      const nsfwOff = nsfwBlockedOf(nsfw);
      const lib = canvasIsObj(library) ? library : null;
      const groupsWithTerms = React.useMemo(() => {
        const gs = lib && Array.isArray(lib.groups) ? lib.groups.filter(canvasIsObj).slice() : [];
        const ts = lib && Array.isArray(lib.terms) ? lib.terms : [];
        const by = new Map();
        for (const t of ts) {
          if (!canvasIsObj(t)) continue;
          const key = t.group || "_";
          if (!by.has(key)) by.set(key, []);
          by.get(key).push(t);
        }
        gs.sort((a, b) => toNum(a.order, 0) - toNum(b.order, 0));
        const out = [];
        for (const g of gs) {
          const id = g.id === undefined || g.id === null ? "" : String(g.id);
          if (!id || !by.has(id)) continue;
          out.push({ id, name: g.name || g.nameEn || id, group: g, terms: by.get(id) });
          by.delete(id);
        }
        for (const [id, list] of by) out.push({ id, name: id === "_" ? "—" : id, group: null, terms: list });
        return out;
      }, [lib]);
      const needle = q.trim().toLowerCase();
      const filtered = React.useMemo(() => {
        if (!needle) return groupsWithTerms;
        return groupsWithTerms.map((g) => ({
          id: g.id, name: g.name, group: g.group,
          terms: g.terms.filter((t) => `${t.en || ""} ${t.zh || ""} ${Array.isArray(t.tags) ? t.tags.join(" ") : ""}`.toLowerCase().indexOf(needle) >= 0),
        })).filter((g) => g.terms.length);
      }, [groupsWithTerms, needle]);
      if (!lib) {
        if (libLoading) return h("div", { className: "pbx-empty" }, tc("lib.loading"));
        return h("div", { className: "pbx-side-inner" },
          h("div", { className: "pbx-err" }, tc("lib.err") + (libErr || "")),
          h("button", { type: "button", className: "pbx-btn", onClick: onReload }, tc("retry")),
        );
      }
      if (!groupsWithTerms.length) return h("div", { className: "pbx-empty" }, tc("lib.empty"));
      let budget = 400;
      const totalCount = filtered.reduce((a, g) => a + g.terms.length, 0);
      return h("div", { className: "pbx-side-inner" },
        h("input", { className: "pbx-input", placeholder: tc("lib.search"), value: q, onChange: (e) => setQ(e.target.value) }),
        h("div", { className: "pbx-row" },
          h("span", { className: "pbx-lab" }, tc("prompt.target")),
          h("button", { type: "button", className: "pbx-chip", "data-on": lastFocused === "positive" ? "1" : "0", onClick: () => setLastFocused("positive") }, tc("prompt.focusPos")),
          h("button", { type: "button", className: "pbx-chip", "data-on": lastFocused === "negative" ? "1" : "0", onClick: () => setLastFocused("negative") }, tc("prompt.focusNeg")),
          h("span", { className: "pbx-hint" }, totalCount + " " + tc("lib.count")),
        ),
        h("div", { className: "pbx-hint" }, tc("lib.hint")),
        nsfwOff ? h("div", { className: "pbx-warn" }, tc("lib.sensoff")) : null,
        ...filtered.map((g) => {
          const open = needle ? openMap[g.id] !== false : openMap[g.id] === true;
          const shownTerms = open ? g.terms.slice(0, Math.max(0, budget)) : [];
          budget -= shownTerms.length;
          return h("div", { key: g.id, className: "pbx-lib-group" },
            h("button", {
              type: "button",
              className: "pbx-lib-head",
              "data-open": open ? "1" : "0",
              onClick: () => setOpenMap((m) => Object.assign({}, m, { [g.id]: !open })),
            },
              h("span", { className: "pbx-lib-caret" }, open ? "▾" : "▸"),
              h("span", { className: "pbx-lib-name" }, g.name),
              h("span", { className: "pbx-lib-count" }, String(g.terms.length)),
            ),
            open ? h("div", { className: "pbx-lib-terms" },
              ...shownTerms.map((t, i) => {
                const en = String(t.en || "").trim();
                const zh = String(t.zh || "").trim();
                const tid = t.id !== undefined && t.id !== null ? String(t.id) : String(i);
                return h("button", {
                  key: g.id + ":" + tid + ":" + i,
                  type: "button",
                  className: "pbx-term",
                  "data-sens": t.sensitive ? "1" : "0",
                  disabled: nsfwOff && (!!t.sensitive || !!(g.group && g.group.sensitive)),
                  title: nsfwOff && (!!t.sensitive || !!(g.group && g.group.sensitive))
                    ? tc("lib.sensoff")
                    : ([t.note, t.zh_missing ? "无中文译名" : ""].filter(Boolean).join(" · ") || ""),
                  onClick: () => { if (!(nsfwOff && (!!t.sensitive || !!(g.group && g.group.sensitive)))) onAppend(t, g.group); },
                },
                  h("span", null, en || zh),
                  en && zh ? h("em", null, `(${zh})`) : null,
                  t.sensitive ? h("span", { className: "pbx-term-sens", title: "sensitive" }) : null,
                );
              }),
              g.terms.length > shownTerms.length ? h("div", { className: "pbx-hint" }, tc("lib.more") + " " + (g.terms.length - shownTerms.length)) : null,
            ) : null,
          );
        }),
        !filtered.length ? h("div", { className: "pbx-empty" }, tc("lib.nomatch")) : null,
      );
    }

    /* —— 侧栏：节点库（/object_info 搜索） —— */

    function CanvasNodesPanel(props) {
      const { schemas, oiLoading, oiErr, onRetry, onAdd, nodeDescriptions, nodeCategories } = props;
      const [q, setQ] = useState("");
      // 分组折叠状态：category raw key（无分类用 "__other__"）→ true 表示展开。
      // 搜索时强制展开所有命中分类，不写入这里；清空搜索后回到用户原来的折叠状态。
      const [expanded, setExpanded] = useState({});
      const all = React.useMemo(() => {
        const keys = schemas ? Object.keys(schemas) : [];
        return keys.map((k) => ({ type: k, schema: schemas[k] })).sort((a, b) => {
          const ca = (a.schema && a.schema.category) || "";
          const cb = (b.schema && b.schema.category) || "";
          return ca === cb ? a.type.localeCompare(b.type) : ca.localeCompare(cb);
        });
      }, [schemas]);
      const descOf = (x) => canvasNodeDescText(x.type, x.schema, nodeDescriptions, nodeCategories);
      const catRawOf = (x) => (x.schema && typeof x.schema.category === "string" ? x.schema.category : "");
      const catKeyOf = (x) => catRawOf(x) || "__other__";
      const catLabelOf = (x) => {
        const raw = catRawOf(x);
        if (!raw) return tc("nodes.other");
        return (nodeCategories && typeof nodeCategories[raw] === "string" && nodeCategories[raw]) || raw;
      };
      const needle = q.trim().toLowerCase();
      const matched = React.useMemo(() => {
        if (!needle) return all;
        return all.filter((x) => `${x.type} ${x.schema.category || ""} ${x.schema.description || ""} ${descOf(x)} ${catLabelOf(x)}`.toLowerCase().indexOf(needle) >= 0);
      }, [all, needle, nodeDescriptions, nodeCategories]);
      /** 当前展示的分组（搜索时只含命中分类与命中节点）；按中文分类名排序，无分类放最后。 */
      const groups = React.useMemo(() => {
        const map = new Map();
        for (const x of (needle ? matched : all)) {
          const key = catKeyOf(x);
          let g = map.get(key);
          if (!g) {
            g = { key, raw: catRawOf(x), label: catLabelOf(x), items: [] };
            map.set(key, g);
          }
          g.items.push(x);
        }
        return [...map.values()].sort((a, b) => {
          if (a.raw === "" && b.raw !== "") return 1;
          if (b.raw === "" && a.raw !== "") return -1;
          const byLabel = a.label.localeCompare(b.label, "zh");
          return byLabel !== 0 ? byLabel : a.raw.localeCompare(b.raw);
        });
      }, [all, matched, needle, nodeDescriptions, nodeCategories]);
      const totalCats = React.useMemo(() => {
        const s = new Set();
        for (const x of all) s.add(catKeyOf(x));
        return s.size;
      }, [all]);
      if (!all.length) {
        if (oiLoading) return h("div", { className: "pbx-empty" }, tc("nodes.loading"));
        if (oiErr) {
          return h("div", { className: "pbx-side-inner" },
            h("div", { className: "pbx-err" }, tc("nodes.err") + oiErr),
            h("button", { type: "button", className: "pbx-btn", onClick: onRetry }, tc("retry")),
          );
        }
        return h("div", { className: "pbx-side-inner" },
          h("div", { className: "pbx-hint" }, tc("nodes.loading")),
          h("button", { type: "button", className: "pbx-btn", onClick: onRetry }, tc("retry")),
        );
      }
      const isSearch = !!needle;
      const isOpen = (g) => isSearch || expanded[g.key] === true;
      const toggleCat = (key) => setExpanded((prev) => Object.assign({}, prev, { [key]: !prev[key] }));
      const anyClosed = groups.some((g) => expanded[g.key] !== true);
      const anyOpen = groups.some((g) => expanded[g.key] === true);
      const expandAll = () => {
        const next = {};
        for (const g of groups) next[g.key] = true;
        setExpanded(next);
      };
      const collapseAll = () => setExpanded({});
      const renderNodeItem = (x) => h("button", {
        key: x.type,
        type: "button",
        className: "pbx-node-item",
        draggable: true,
        title: descOf(x) + ((x.schema && x.schema.description) ? "\n" + x.schema.description : "") + " · " + tc("nodes.drag"),
        onDragStart: (e) => {
          // 拖到画布上直接落点新建（HTML5 DnD；不支持时点击仍可加）
          try {
            e.dataTransfer.setData(CANVAS_DRAG_MIME, x.type);
            e.dataTransfer.setData("text/plain", x.type);
            e.dataTransfer.effectAllowed = "copy";
          } catch { /* 老浏览器：退回点击添加 */ }
        },
        onClick: () => onAdd(x.type),
      },
        h("span", { className: "pbx-node-item-name" }, x.type),
        descOf(x) ? h("span", { className: "pbx-node-item-desc", title: descOf(x) }, descOf(x)) : null,
      );
      return h("div", { className: "pbx-side-inner" },
        h("input", { className: "pbx-input", placeholder: tc("nodes.search"), value: q, onChange: (e) => setQ(e.target.value) }),
        h("div", { className: "pbx-hint" },
          tc("nodes.total") + " " + all.length
          + " · " + totalCats + " " + tc("nodes.groups")
          + (needle ? " · " + tc("nodes.match") + " " + matched.length : "")
          + " · " + tc("nodes.add")),
        h("div", { className: "pbx-row" },
          h("span", { className: "pbx-hint pbx-node-group-hint" }, tc("nodes.groupHint")),
          h("div", { className: "pbx-spacer" }),
          h("button", { type: "button", className: "pbx-mini-btn", disabled: isSearch || !anyClosed, title: tc("nodes.expandAll"), onClick: expandAll }, tc("nodes.expandAll")),
          h("button", { type: "button", className: "pbx-mini-btn", disabled: isSearch || !anyOpen, title: tc("nodes.collapseAll"), onClick: collapseAll }, tc("nodes.collapseAll")),
        ),
        ...groups.map((g) => {
          const open = isOpen(g);
          return h("div", { key: g.key, className: "pbx-node-group-wrap", "data-open": open ? "1" : "0" },
            h("button", {
              type: "button",
              className: "pbx-node-group",
              "data-open": open ? "1" : "0",
              title: g.raw || tc("nodes.other"),
              disabled: isSearch,
              onClick: () => toggleCat(g.key),
            },
              h("span", { className: "pbx-node-group-arrow" }, open ? "▾" : "▸"),
              h("span", { className: "pbx-node-group-label" }, g.label),
              h("span", { className: "pbx-node-group-count" }, String(g.items.length)),
            ),
            open ? h("div", { className: "pbx-node-group-items" }, ...g.items.map(renderNodeItem)) : null,
          );
        }),
        !matched.length ? h("div", { className: "pbx-empty" }, tc("nodes.nomatch")) : null,
      );
    }

    /* —— 侧栏：已存工作流 —— */

    /**
     * 出图库侧栏面板：复用旧 /prompt-board/live 的 recent，网格展示所有出图。
     * 每张图走 /prompt-board/img 代理，点开灯箱看大图；带来源/提示词/时间。
     */
    function CanvasAssetsPanel(props) {
      const { assets, assetsLoading, assetsErr, onReload, onUseAsRef } = props;
      const [big, setBig] = useState("");
      const [filter, setFilter] = useState("all");
      const sourceKey = (s) => (s === "panel" ? "assets.source.panel"
        : (s === "external" ? "assets.source.external"
        : (s === "agent" ? "assets.source.agent" : "assets.source.user")));
      const filtered = filter === "all" ? assets : assets.filter((a) => {
        const s = a && a.source;
        if (filter === "mine") return s === "user" || s === "panel" || s === "";
        if (filter === "agent") return s === "agent";
        if (filter === "external") return s === "external";
        return true;
      });
      const filters = [
        ["all", "assets.filter.all"],
        ["mine", "assets.source.user"],
        ["agent", "assets.source.agent"],
        ["external", "assets.source.external"],
      ];
      return h("div", { className: "pbx-side-inner" },
        h("div", { className: "pbx-row" },
          h("span", { className: "pbx-hint" }, filtered.length + " / " + assets.length + " " + tc("assets.count")),
          h("div", { className: "pbx-spacer" }),
          h("button", { type: "button", className: "pbx-btn", disabled: !!assetsLoading, title: tc("assets.hint"), onClick: onReload }, assetsLoading ? tc("assets.loading") : tc("assets.reload")),
        ),
        h("div", { className: "pbx-asset-filters" }, ...filters.map((row) => h("button", {
          key: row[0],
          type: "button",
          className: "pbx-asset-filter",
          "data-on": filter === row[0] ? "1" : "0",
          onClick: () => setFilter(row[0]),
        }, tc(row[1])))),
        assetsErr ? h("div", { className: "pbx-err" }, tc("assets.err") + assetsErr) : null,
        !assetsLoading && !assets.length && !assetsErr ? h("div", { className: "pbx-empty" }, tc("assets.empty")) : null,
        !assetsLoading && assets.length && !filtered.length && !assetsErr ? h("div", { className: "pbx-empty" }, tc("assets.filterEmpty")) : null,
        filtered.length ? h("div", { className: "pbx-assets" }, ...filtered.map((a) => {
          const url = canvasImageUrl(a.img);
          const filename = (a.img && a.img.filename) || "";
          const when = a.startedAt ? new Date(a.startedAt).toLocaleString() : "";
          return h("div", { key: a.key, className: "pbx-asset" },
            h("img", {
              className: "pbx-asset-img",
              src: url,
              alt: filename,
              title: a.positive || filename || "",
              loading: "lazy",
              onClick: () => setBig(url),
            }),
            h("div", { className: "pbx-asset-meta" },
              h("span", { className: "pbx-tag", "data-kind": a.source === "external" ? "plain" : "agent" }, tc(sourceKey(a.source))),
              when ? h("span", { className: "pbx-hint" }, when) : null,
              a.workflow ? h("span", { className: "pbx-hint", title: a.workflow }, a.workflow) : null,
            ),
            a.positive ? h("div", { className: "pbx-asset-prompt", title: a.positive }, a.positive) : null,
            h("div", { className: "pbx-asset-actions" },
              h("button", {
                type: "button",
                className: "pbx-btn pbx-asset-act",
                title: tc("assets.useRef"),
                onClick: () => { if (typeof onUseAsRef === "function") onUseAsRef(a); },
              }, tc("assets.useRef")),
              h("a", {
                className: "pbx-btn pbx-asset-act",
                href: url,
                download: filename,
                title: filename,
                rel: "noopener",
              }, tc("assets.download")),
            ),
          );
        })) : null,
        big ? h("div", { className: "pbx-lightbox", onClick: () => setBig("") },
          h("img", { className: "pbx-lightbox-img", src: big, alt: tc("output.big"), onClick: (e) => e.stopPropagation() }),
          h("button", { type: "button", className: "pbx-lightbox-x", onClick: () => setBig("") }, "×"),
        ) : null,
      );
    }

    function CanvasWorkflowsPanel(props) {
      const { wfList, wfErr, wfListLoading, wfLoadingId, onLoad, onReload } = props;
      return h("div", { className: "pbx-side-inner" },
        h("div", { className: "pbx-row" },
          h("span", { className: "pbx-hint" }, wfList.length + " " + tc("wf.count")),
          h("div", { className: "pbx-spacer" }),
          h("button", { type: "button", className: "pbx-btn", disabled: !!wfListLoading, title: tc("wf.reloadHint"), onClick: onReload }, wfListLoading ? tc("loading") : tc("wf.reload")),
        ),
        wfErr ? h("div", { className: "pbx-err" }, tc("wf.err") + wfErr) : null,
        ...wfList.map((w) => {
          if (!canvasIsObj(w)) return null;
          const key = w.id !== undefined && w.id !== null ? String(w.id) : (w.name || "");
          return h("div", { key, className: "pbx-wf-row", "data-disabled": w.disabled ? "1" : "0" },
            h("div", { className: "pbx-wf-main" },
              h("span", { className: "pbx-wf-name", title: w.name || key }, w.name || key),
              h("span", { className: "pbx-row pbx-gap4" },
                h("span", { className: "pbx-tag", "data-kind": "plain" }, w.format === "api" ? tc("wf.api") : tc("wf.ui")),
                w.baseModel ? h("span", { className: "pbx-tag", "data-kind": "plain" }, String(w.baseModel)) : null,
                w.disabled ? h("span", { className: "pbx-tag", "data-kind": "warn" }, tc("wf.disabled")) : null,
                w.exists === false ? h("span", { className: "pbx-tag", "data-kind": "off" }, tc("wf.missing")) : null,
              ),
              renderWfWarningInline(w.warnings),
            ),
            h("button", {
              type: "button",
              className: "pbx-btn",
              disabled: !!wfLoadingId || w.exists === false,
              onClick: () => onLoad(w),
            }, wfLoadingId === key ? tc("wf.loading") : tc("wf.load")),
          );
        }),
        !wfList.length && !wfErr ? h("div", { className: "pbx-empty" }, tc("wf.empty")) : null,
      );
    }

    /* —— 侧栏壳 —— */

    function CanvasSide(props) {
      const { mode, tab, setTab, onClose, children } = props;
      const tabs = mode === "full"
        ? [["nodes", "tab.nodes"], ["workflows", "tab.workflows"], ["base", "tab.base"], ["lora", "tab.lora"], ["library", "tab.library"], ["assets", "tab.assets"]]
        : [["base", "tab.base"], ["lora", "tab.lora"], ["library", "tab.library"], ["assets", "tab.assets"]];
      return h("aside", { className: "pbx-side" },
        h("div", { className: "pbx-tabs" }, tabs.map((row) => h("button", {
          key: row[0],
          type: "button",
          className: "pbx-tab",
          "data-on": tab === row[0] ? "1" : "0",
          onClick: () => setTab(row[0]),
        }, tc(row[1]))),
          h("button", {
            type: "button",
            className: "pbx-side-close",
            title: tc("side.close"),
            "aria-label": tc("side.close"),
            onClick: onClose,
          }, "×"),
        ),
        h("div", { className: "pbx-side-body" }, children),
      );
    }

    /* —— 队列条 —— */

    function CanvasQueueBar(props) {
      const { queue, queueErr, canceling, onCancel } = props;
      const q = canvasIsObj(queue) ? queue : {};
      const running = canvasIsObj(q.running) ? q.running : null;
      const pending = Array.isArray(q.pending) ? q.pending.filter(canvasIsObj) : [];
      const recent = Array.isArray(q.recent) ? q.recent.filter(canvasIsObj) : [];
      const counts = canvasIsObj(q.counts) ? q.counts : {};
      const srcLabel = (s) => (s === "agent" ? tc("queue.agent") : (s === "user" ? tc("queue.user") : String(s || "")));
      const pct = running ? canvasProgressPercent(running.progress) : null;
      const statusOf = (st) => {
        const s = String(st || "done");
        return ["done", "error", "canceled", "lost", "running", "queued"].indexOf(s) >= 0 ? s : "done";
      };
      const toneOf = (s) => (s === "done" ? "ok" : (s === "error" ? "err" : "plain"));
      return h("div", { className: "pbx-queue" },
        h("div", { className: "pbx-q-row" },
          h("b", { className: "pbx-q-title" }, tc("queue.title")),
          running
            ? h("span", { className: "pbx-q-item" },
                h("span", { className: "pbx-tag", "data-kind": running.source === "agent" ? "agent" : "user" }, srcLabel(running.source)),
                h("span", { className: "pbx-q-name", title: running.label || running.jobId || "" }, running.label || running.jobId || ""),
                h("span", { className: "pbx-hint" }, tc("output." + statusOf(running.status || "running"))),
                pct !== null ? h("span", { className: "pbx-q-progress" },
                  h("span", { className: "pbx-q-bar" }, h("span", { className: "pbx-q-fill", style: { width: pct + "%" } })),
                  pct + "%") : null,
                h("button", {
                  type: "button",
                  className: "pbx-mini-btn",
                  disabled: canceling === running.jobId,
                  onClick: () => onCancel(running.jobId),
                }, canceling === running.jobId ? "…" : tc("cancel")),
              )
            : h("span", { className: "pbx-hint" }, tc("queue.idle")),
          counts.queued !== undefined
            ? h("span", { className: "pbx-hint" }, tc("queue.counts", { q: counts.queued, a: counts.agentQueued || 0, u: counts.userQueued || 0 }))
            : null,
          q.waitingExternal ? h("span", { className: "pbx-tag", "data-kind": "warn" }, tc("queue.waitExternal")) : null,
          h("div", { className: "pbx-spacer" }),
          q.updatedAt ? h("span", { className: "pbx-hint" }, canvasTimeText(q.updatedAt)) : null,
        ),
        pending.length ? h("div", { className: "pbx-q-row" },
          h("span", { className: "pbx-hint" }, tc("queue.pending")),
          ...pending.map((p, i) => h("span", { key: p.jobId || ("p" + i), className: "pbx-q-item", title: Array.isArray(p.warnings) && p.warnings.length ? p.warnings.join(" · ") : "" },
            h("span", { className: "pbx-hint" }, "#" + (p.position !== undefined && p.position !== null ? p.position : i + 1)),
            h("span", { className: "pbx-tag", "data-kind": p.source === "agent" ? "agent" : "user" }, p.source === "agent" ? tc("queue.agentPriority") : srcLabel(p.source)),
            h("span", { className: "pbx-q-name" }, p.label || p.jobId || ""),
            h("button", {
              type: "button",
              className: "pbx-mini-btn",
              disabled: canceling === p.jobId,
              onClick: () => onCancel(p.jobId),
            }, canceling === p.jobId ? "…" : tc("cancel")),
          )),
        ) : null,
        recent.length ? h("div", { className: "pbx-q-row" },
          h("span", { className: "pbx-hint" }, tc("queue.recent")),
          ...recent.slice(0, 6).map((r, i) => {
            const st = statusOf(r.status);
            return h("span", { key: r.jobId || ("r" + i), className: "pbx-q-item", title: r.error ? String(r.error) : "" },
              h("span", { className: "pbx-tag", "data-kind": toneOf(st) }, tc("output." + st)),
              h("span", { className: "pbx-q-name" }, r.label || r.jobId || ""),
              r.error ? h("span", { className: "pbx-err", title: String(r.error) }, canvasJobErrorText(r).slice(0, 120)) : null,
            );
          }),
        ) : null,
        q.lastError ? h("div", { className: "pbx-err" }, tc("queue.lastError") + String(q.lastError)) : null,
        queueErr ? h("div", { className: "pbx-warn" }, tc("queue.err") + queueErr) : null,
      );
    }

    /* —— 全功能节点画布 —— */

    function CanvasFull(props) {
      const { graph, onGraphChange, schemas, ensureObjectInfo, onNotice, initialViewport, fitToken, graphEpoch, onGestureEnd, addNodeRef, queue, nodeDescriptions, nodeCategories, starterFamily, mono, onMonoChange } = props;

      const wrapRef = useRef(null);
      const fileRef = useRef(null);
      const imgFileRef = useRef(null);
      const imgTargetRef = useRef(null);
      // 选图面板：pickerTargetRef 记「哪个节点的哪个控件」，picker 只记当前目标与默认来源页签；
      // 列表加载/分页/导入都由共用的 CanvasRefSourcePicker 自己管。
      const [picker, setPicker] = useState(null); // { target:{nodeId,widgetName}, initialPane }
      // 选图目标用 ref 存：副作用（patchWidget/toast）不放在 setState updater 里，
      // 避免 StrictMode/并发渲染下 updater 被多次调用造成重复填入。
      const pickerTargetRef = useRef(null);
      const [view, setView] = useState(() => canvasNormalizeViewport(initialViewport));
      const viewRef = useRef(view);
      viewRef.current = view;
      const graphRef = useRef(graph);
      graphRef.current = graph;
      const schemasRef = useRef(schemas);
      schemasRef.current = schemas;
      const onGraphChangeRef = useRef(onGraphChange);
      onGraphChangeRef.current = onGraphChange;
      const onNoticeRef = useRef(onNotice);
      onNoticeRef.current = onNotice;
      const ensureOiRef = useRef(ensureObjectInfo);
      ensureOiRef.current = ensureObjectInfo;
      const nodeDescRef = useRef(nodeDescriptions || {});
      nodeDescRef.current = nodeDescriptions || {};
      const nodeCatRef = useRef(nodeCategories || {});
      nodeCatRef.current = nodeCategories || {};
      const starterFamilyRef = useRef(starterFamily || "");
      starterFamilyRef.current = starterFamily || "";

      const dragRef = useRef(null);
      const pendingRef = useRef(null);
      const pendingGoneRef = useRef(false);
      const portPosRef = useRef(new Map());
      const [pending, setPending] = useState(null);
      const [dragKind, setDragKind] = useState("");
      const [, setPortTick] = useState(0);
      const [busy, setBusy] = useState("");
      const busyRef = useRef(false);
      const [fitSeq, setFitSeq] = useState(0);
      const [dropHint, setDropHint] = useState(false);
      const [dropFile, setDropFile] = useState(false);
      const lastDropSigRef = useRef("");
      // 多选 / 框选：只存节点 id 字符串，不持久化；graphEpoch 变化或节点被删后剔除幽灵 id。
      const [selectedIds, setSelectedIds] = useState(() => new Set());
      const selectedRef = useRef(selectedIds);
      const [boxSel, setBoxSel] = useState(null);
      const [spaceDown, setSpaceDown] = useState(false);
      const spaceRef = useRef(false);
      const hoverCanvasRef = useRef(false);
      const setSelection = useCallback((ids) => {
        const next = ids instanceof Set ? ids : new Set(ids || []);
        const cur = selectedRef.current;
        if (cur && cur.size === next.size) {
          let same = true;
          cur.forEach((id) => { if (!next.has(id)) same = false; });
          if (same) return;
        }
        selectedRef.current = next;
        setSelectedIds(next);
      }, []);
      const actRef = useRef({});
      const completeLinkRef = useRef(null);
      const winRef = useRef(null);
      const attachWinRef = useRef(() => {});
      const detachWinRef = useRef(() => {});
      const applyMultiPosRef = useRef(() => {});

      // 窗口级 pointer 监听只建一次，靠 ref 读最新状态（避免闭包过期 / 反复增删同一个函数引用）
      if (!winRef.current) {
        const rafFn = (fn) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : setTimeout(fn, 16));
        const cafFn = (id) => {
          try {
            if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
            else clearTimeout(id);
          } catch { /* ignore */ }
        };
        winRef.current = {
          raf: rafFn,
          caf: cafFn,
          move: (e) => {
            const d = dragRef.current;
            if (d) {
              if (d.kind === "pan") {
                d.last = [d.vx + (e.clientX - d.sx), d.vy + (e.clientY - d.sy)];
                if (!d.raf) {
                  d.raf = rafFn(() => {
                    d.raf = 0;
                    const p = d.last;
                    if (!p) return;
                    const cur = viewRef.current;
                    const nv = { x: p[0], y: p[1], s: cur.s };
                    viewRef.current = nv;
                    setView(nv);
                  });
                }
              } else if (d.kind === "node") {
                d.last = [(e.clientX - d.sx) / d.scale, (e.clientY - d.sy) / d.scale];
                if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 3) d.moved = true;
                if (!d.raf) {
                  d.raf = rafFn(() => {
                    d.raf = 0;
                    const p = d.last;
                    if (!p) return;
                    applyMultiPosRef.current(d.items.map((it) => [it.id, it.x + p[0], it.y + p[1]]));
                  });
                }
              } else if (d.kind === "box") {
                d.last = [(e.clientX - d.sx) / d.scale, (e.clientY - d.sy) / d.scale];
                if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 3) d.moved = true;
                if (d.moved && !d.raf) {
                  d.raf = rafFn(() => {
                    d.raf = 0;
                    const p = d.last;
                    if (!p) return;
                    setBoxSel({ x1: d.cx, y1: d.cy, x2: d.cx + p[0], y2: d.cy + p[1] });
                  });
                }
              }
            }
            const p = pendingRef.current;
            if (p) {
              if (!p.moved && e && typeof p.sx === "number" && typeof p.sy === "number") {
                if (Math.hypot(e.clientX - p.sx, e.clientY - p.sy) > 6) p.moved = true;
              }
              const wrap = wrapRef.current;
              if (wrap) {
                const wr = wrap.getBoundingClientRect();
                const v = viewRef.current;
                const mx = (e.clientX - wr.left - v.x) / v.s;
                const my = (e.clientY - wr.top - v.y) / v.s;
                p.mx = mx;
                p.my = my;
                setPending({ fromId: p.fromId, fromSlot: p.fromSlot, type: p.type, mx, my });
              }
            }
          },
          up: (e) => { actRef.current.finishPointer(e, false); },
          cancel: (e) => { actRef.current.finishPointer(e, true); },
        };
      }
      const win = winRef.current;

      const detachWin = useCallback(() => {
        window.removeEventListener("pointermove", win.move);
        window.removeEventListener("pointerup", win.up);
        window.removeEventListener("pointercancel", win.cancel);
      }, [win]);
      const attachWin = useCallback(() => {
        window.removeEventListener("pointermove", win.move);
        window.removeEventListener("pointerup", win.up);
        window.removeEventListener("pointercancel", win.cancel);
        window.addEventListener("pointermove", win.move);
        window.addEventListener("pointerup", win.up);
        window.addEventListener("pointercancel", win.cancel);
      }, [win]);
      attachWinRef.current = attachWin;
      detachWinRef.current = detachWin;

      applyMultiPosRef.current = (items) => {
        if (!Array.isArray(items) || !items.length) return;
        const want = new Map();
        for (const it of items) want.set(String(it[0]), [Math.round(it[1]), Math.round(it[2])]);
        onGraphChangeRef.current((prev) => Object.assign({}, prev, {
          nodes: prev.nodes.map((n) => {
            const p = want.get(String(n.id));
            return p ? Object.assign({}, n, { pos: p }) : n;
          }),
        }));
      };

      /* —— 节点/连线操作（稳定引用，供 memo 卡片使用） —— */

      const patchWidget = useCallback((nodeId, name, value) => {
        onGraphChangeRef.current((prev) => Object.assign({}, prev, {
          nodes: prev.nodes.map((n) => (n.id === nodeId
            ? Object.assign({}, n, {
                widgets_values_named: Object.assign({}, canvasIsObj(n.widgets_values_named) ? n.widgets_values_named : {}, { [name]: value }),
              })
            : n)),
        }));
      }, []);

      /** 执行模式循环：0 正常 → 2 静音 → 4 旁路 → 0（Host 转换层按 mode 2/4 处理）。 */
      const toggleNodeMode = useCallback((nodeId) => {
        const g = graphRef.current;
        const n = g && Array.isArray(g.nodes) ? g.nodes.find((x) => x && x.id === nodeId) : null;
        if (!n) return;
        const nextMode = n.mode === 0 || n.mode === undefined ? 2 : (n.mode === 2 ? 4 : 0);
        onGraphChangeRef.current((prev) => Object.assign({}, prev, {
          nodes: prev.nodes.map((x) => (x.id === nodeId ? Object.assign({}, x, { mode: nextMode }) : x)),
        }));
        onNoticeRef.current("info", tc(nextMode === 0 ? "fc.mode0" : (nextMode === 2 ? "fc.mode2" : "fc.mode4")));
      }, []);

      /** 改节点显示名（只影响画布显示，用 node.title；ComfyUI UI 格式原生字段）。 */
      const renameNode = useCallback((nodeId, value) => {
        const title = String(value === undefined || value === null ? "" : value).trim();
        onGraphChangeRef.current((prev) => Object.assign({}, prev, {
          nodes: prev.nodes.map((x) => (x.id === nodeId
            ? Object.assign({}, x, title ? { title } : (({ title: _t, ...rest }) => rest)(x))
            : x)),
        }));
        onNoticeRef.current("info", tc(title ? "fc.renamed" : "fc.renamedDefault"));
      }, []);

      const NODE_COLORS = ["#5b8fd6", "#3ecf8e", "#e0a838", "#d05a48", "#9a6bd6", "#38b6c0"];
      const cycleNodeColor = useCallback((nodeId) => {
        const g = graphRef.current;
        const n = g && Array.isArray(g.nodes) ? g.nodes.find((x) => x && x.id === nodeId) : null;
        if (!n) return;
        const cur = NODE_COLORS.indexOf(n._pbxColor);
        const next = cur < 0 ? NODE_COLORS[0] : NODE_COLORS[(cur + 1) % NODE_COLORS.length];
        onGraphChangeRef.current((prev) => Object.assign({}, prev, {
          nodes: prev.nodes.map((x) => (x.id === nodeId ? Object.assign({}, x, { _pbxColor: next }) : x)),
        }));
        onNoticeRef.current("info", tc("fc.colored"));
      }, []);

      /** 批量删除节点：一次 onGraphChange（一步撤销），清掉相关连线与端口引用，并清理 pending / picker。 */
      const removeNodes = useCallback((ids) => {
        const set = new Set((Array.isArray(ids) ? ids : [ids]).map((id) => String(id)));
        if (!set.size) return;
        if (pendingRef.current && set.has(String(pendingRef.current.fromId))) {
          pendingRef.current = null;
          setPending(null);
          pendingGoneRef.current = true;
          detachWinRef.current();
        }
        // 选图面板正开着且目标节点被删：关掉面板并清目标，避免后续填入幽灵节点。
        if (pickerTargetRef.current && set.has(String(pickerTargetRef.current.nodeId))) {
          pickerTargetRef.current = null;
          setPicker(null);
        }
        setSelection(new Set());
        onGraphChangeRef.current((prev) => {
          const existing = new Set((prev.nodes || []).map((n) => String(n.id)));
          let any = false;
          set.forEach((id) => { if (existing.has(id)) any = true; });
          if (!any) return prev;
          const gone = new Set((prev.links || [])
            .filter((l) => set.has(String(l[1])) || set.has(String(l[3])))
            .map((l) => String(l[0])));
          const nodes = (prev.nodes || []).filter((n) => !set.has(String(n.id))).map((n) => {
            if (!gone.size) return n;
            let nextN = n;
            let changed = false;
            if (Array.isArray(n.inputs) && n.inputs.some((i) => i && gone.has(String(i.link)))) {
              nextN = Object.assign({}, nextN, { inputs: nextN.inputs.map((i) => (i && gone.has(String(i.link))) ? Object.assign({}, i, { link: null }) : i) });
              changed = true;
            }
            if (Array.isArray(n.outputs) && n.outputs.some((o) => o && Array.isArray(o.links) && o.links.some((x) => gone.has(String(x))))) {
              nextN = Object.assign({}, nextN, { outputs: nextN.outputs.map((o) => (o && Array.isArray(o.links) && o.links.some((x) => gone.has(String(x)))) ? Object.assign({}, o, { links: o.links.filter((x) => !gone.has(String(x))) }) : o) });
              changed = true;
            }
            return changed ? nextN : n;
          });
          return Object.assign({}, prev, {
            nodes,
            links: (prev.links || []).filter((l) => !set.has(String(l[1])) && !set.has(String(l[3]))),
          });
        });
      }, [setSelection]);

      const removeNode = useCallback((nodeId) => { removeNodes([nodeId]); }, [removeNodes]);

      const deleteSelected = useCallback(() => {
        const cur = selectedRef.current;
        const g = graphRef.current;
        const alive = new Set((g && Array.isArray(g.nodes) ? g.nodes : []).map((n) => String(n.id)));
        const targets = [];
        if (cur) cur.forEach((id) => { if (alive.has(String(id))) targets.push(String(id)); });
        if (!targets.length) {
          setSelection(new Set());
          return;
        }
        removeNodes(targets);
        onNoticeRef.current("info", tc("fc.selDeleted", { n: targets.length }));
      }, [removeNodes, setSelection]);

      const clearSelection = useCallback(() => { setSelection(new Set()); }, [setSelection]);

      const removeLink = useCallback((linkId) => {
        onGraphChangeRef.current((prev) => {
          const link = prev.links.find((l) => l[0] === linkId);
          if (!link) return prev;
          const nodes = prev.nodes.map((n) => {
            let nextN = n;
            let changed = false;
            if (Array.isArray(n.inputs) && n.inputs.some((i) => i && i.link === linkId)) {
              nextN = Object.assign({}, nextN, { inputs: nextN.inputs.map((i) => (i && i.link === linkId) ? Object.assign({}, i, { link: null }) : i) });
              changed = true;
            }
            if (Array.isArray(n.outputs) && n.outputs.some((o) => o && Array.isArray(o.links) && o.links.indexOf(linkId) >= 0)) {
              nextN = Object.assign({}, nextN, { outputs: nextN.outputs.map((o) => (o && Array.isArray(o.links) && o.links.indexOf(linkId) >= 0) ? Object.assign({}, o, { links: o.links.filter((x) => x !== linkId) }) : o) });
              changed = true;
            }
            return changed ? nextN : n;
          });
          return Object.assign({}, prev, { nodes, links: prev.links.filter((l) => l[0] !== linkId) });
        });
      }, []);

      const startNodeDrag = useCallback((node, e) => {
        if (!e || (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1)) return;
        if (e.target && e.target.closest && e.target.closest("button,input,select,textarea,a,option,[contenteditable='true'],[data-pbx-port],[data-pbx-in]")) return;
        e.stopPropagation();
        e.preventDefault();
        // 正在连线待命时拖节点：视为放弃当前连线，避免连线一直挂在画布上
        if (pendingRef.current) {
          pendingRef.current = null;
          setPending(null);
          detachWinRef.current();
        }
        // 空格+左键 或 中键按在节点上：同样平移画布，不触发选择/拖动
        if ((e.pointerType === "mouse" && e.button === 1) || spaceRef.current) {
          const pv = viewRef.current;
          dragRef.current = { kind: "pan", sx: e.clientX, sy: e.clientY, vx: pv.x, vy: pv.y, raf: 0, last: null };
          setDragKind("pan");
          attachWinRef.current();
          return;
        }
        const id = String(node.id);
        // Ctrl/Cmd/Shift + 点击节点：只切换选中态，不启动拖动（避免既拖动又误切换）
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          const next = new Set(selectedRef.current || []);
          if (next.has(id)) next.delete(id); else next.add(id);
          setSelection(next);
          return;
        }
        const curSel = selectedRef.current;
        let dragSet;
        let collapseTo = "";
        if (curSel && curSel.has(id)) {
          // 已在多选里的节点被普通拖动：整组一起移动（保持相对位置）
          dragSet = new Set(curSel);
          // 没有拖动、只是普通单击：松手时收窄为只选中它
          if (dragSet.size > 1) collapseTo = id;
        } else {
          // 未选中的节点被普通拖动：清掉其它选择，只选中并拖它
          dragSet = new Set([id]);
          setSelection(dragSet);
        }
        const g = graphRef.current;
        const byId = new Map((g && Array.isArray(g.nodes) ? g.nodes : []).map((n) => [String(n.id), n]));
        const items = [];
        dragSet.forEach((nid) => {
          const n = byId.get(String(nid));
          if (n && Array.isArray(n.pos)) items.push({ id: String(nid), x: n.pos[0], y: n.pos[1] });
        });
        if (!items.length) { setSelection(new Set()); return; }
        const v = viewRef.current;
        dragRef.current = {
          kind: "node",
          items,
          sx: e.clientX,
          sy: e.clientY,
          scale: v.s || 1,
          raf: 0,
          last: null,
          moved: false,
          collapseTo,
        };
        setDragKind("node");
        attachWinRef.current();
      }, [setSelection]);

      const startLink = useCallback((node, slot, type, e) => {
        if (!e || (e.pointerType === "mouse" && e.button !== 0)) return;
        e.stopPropagation();
        e.preventDefault();
        const wrap = wrapRef.current;
        let mx = 0, my = 0;
        if (wrap) {
          const wr = wrap.getBoundingClientRect();
          const v = viewRef.current;
          mx = (e.clientX - wr.left - v.x) / v.s;
          my = (e.clientY - wr.top - v.y) / v.s;
        }
        const p = { fromId: String(node.id), fromSlot: slot, type: type || "*", mx, my };
        p.sx = e.clientX;
        p.sy = e.clientY;
        p.moved = false;
        pendingGoneRef.current = false;
        pendingRef.current = p;
        setPending({ fromId: p.fromId, fromSlot: p.fromSlot, type: p.type, mx, my });
        attachWinRef.current();
      }, []);

      const completeLink = useCallback((p, target) => {
        if (!p || !target) return;
        const g = graphRef.current;
        if (target.nodeId === p.fromId) {
          onNoticeRef.current("error", tc("fc.selfLink"));
          return;
        }
        const srcNode = g.nodes.find((n) => n.id === p.fromId);
        const dstNode = g.nodes.find((n) => n.id === target.nodeId);
        if (!srcNode || !dstNode) {
          onNoticeRef.current("error", tc("fc.missingNode"));
          return;
        }
        const srcOut = Array.isArray(srcNode.outputs) ? srcNode.outputs[p.fromSlot] : null;
        if (!srcOut) {
          onNoticeRef.current("error", tc("fc.noslot"));
          return;
        }
        const outType = srcOut.type || p.type || "*";
        const dstSchema = schemasRef.current ? schemasRef.current[dstNode.type] : null;
        const inType = canvasResolveInputType(dstNode, target.name, dstSchema);
        if (!canvasTypesCompatible(outType, inType)) {
          const outName = (srcOut && srcOut.name) || ("out" + p.fromSlot);
          onNoticeRef.current(
            "error",
            tc("fc.typeMismatch")
              + `${srcNode.type}.${outName}（${String(outType)}）→ ${dstNode.type}.${target.name}（${String(inType)}）；`
              + tc("fc.typeMismatchHint"),
          );
          return;
        }
        if (canvasWouldCreateCycle(g, p.fromId, target.nodeId)) {
          onNoticeRef.current("error", tc("fc.cycle"));
          return;
        }
        if (!(schemasRef.current && schemasRef.current[srcNode.type]) || !dstSchema) {
          onNoticeRef.current("warn", tc("fc.linkUnknownType"));
        }
        onGraphChangeRef.current((prev) => {
          const sN = prev.nodes.find((n) => n.id === p.fromId);
          const tN = prev.nodes.find((n) => n.id === target.nodeId);
          if (!sN || !tN) return prev;
          const sOuts = Array.isArray(sN.outputs) ? sN.outputs : [];
          if (!sOuts[p.fromSlot]) return prev;
          const lid = canvasNextLinkId(prev);
          const tIns0 = Array.isArray(tN.inputs) ? tN.inputs : [];
          let idx = tIns0.findIndex((i) => i && i.name === target.name);
          let idxType = "*";
          const tsc = schemasRef.current ? schemasRef.current[tN.type] : null;
          if (tsc) {
            const ss = tsc.inputs.find((x) => x.name === target.name);
            if (ss) idxType = ss.type;
            else {
              const ww = tsc.widgets.find((x) => x.name === target.name);
              if (ww) idxType = ww.kind === "combo" ? "COMBO" : (ww.type || "*");
            }
          }
          if (idx >= 0 && tIns0[idx] && tIns0[idx].type) idxType = tIns0[idx].type;
          const oldLid = idx >= 0 && tIns0[idx] ? (tIns0[idx].link === undefined ? null : tIns0[idx].link) : null;
          if (idx < 0) idx = tIns0.length;
          const nodes = prev.nodes.map((n) => {
            if (n.id === sN.id) {
              const outs = (Array.isArray(n.outputs) ? n.outputs : []).map((o, si) => {
                const base = o || { name: "out" + si, type: "*", links: [] };
                let lks = Array.isArray(base.links) ? base.links.filter((x) => x !== oldLid) : [];
                if (si === p.fromSlot) lks = lks.concat([lid]);
                return Object.assign({}, base, { links: lks });
              });
              return Object.assign({}, n, { outputs: outs });
            }
            if (n.id === tN.id) {
              const ins = (Array.isArray(n.inputs) ? n.inputs : []).slice();
              if (idx < ins.length) ins[idx] = Object.assign({}, ins[idx], { link: lid });
              else ins.push({ name: target.name, type: idxType, link: lid });
              let outs = n.outputs;
              if (oldLid !== null && Array.isArray(outs)) {
                outs = outs.map((o) => (o && Array.isArray(o.links) && o.links.indexOf(oldLid) >= 0) ? Object.assign({}, o, { links: o.links.filter((x) => x !== oldLid) }) : o);
              }
              return Object.assign({}, n, { inputs: ins, outputs: outs });
            }
            let nextN = n;
            let changed = false;
            if (oldLid !== null && Array.isArray(n.outputs) && n.outputs.some((o) => o && Array.isArray(o.links) && o.links.indexOf(oldLid) >= 0)) {
              nextN = Object.assign({}, nextN, { outputs: nextN.outputs.map((o) => (o && Array.isArray(o.links) && o.links.indexOf(oldLid) >= 0) ? Object.assign({}, o, { links: o.links.filter((x) => x !== oldLid) }) : o) });
              changed = true;
            }
            if (oldLid !== null && Array.isArray(n.inputs) && n.inputs.some((i) => i && i.link === oldLid)) {
              nextN = Object.assign({}, nextN, { inputs: nextN.inputs.map((i) => (i && i.link === oldLid) ? Object.assign({}, i, { link: null }) : i) });
              changed = true;
            }
            return changed ? nextN : n;
          });
          const newLink = [lid, sN.id, p.fromSlot, tN.id, idx, outType];
          const links = prev.links.filter((l) => l[0] !== oldLid).concat([newLink]);
          return Object.assign({}, prev, {
            nodes,
            links,
            last_link_id: Math.max(toNum(prev.last_link_id, 0), typeof lid === "number" ? lid : 0),
          });
        });
      }, []);
      completeLinkRef.current = completeLink;

      /**
       * 点击输入圆点完成连线（「点一下输出 → 点一下输入」的免拖方式）。
       * 没有待命连线时给一句操作提示，避免用户以为点了没反应。
       */
      const clickInputPort = useCallback((node, name) => {
        const p = pendingRef.current;
        if (!p) {
          onNoticeRef.current("warn", pendingGoneRef.current ? tc("fc.srcDeleted") : tc("fc.inClickHint"));
          pendingGoneRef.current = false;
          return;
        }
        pendingRef.current = null;
        setPending(null);
        detachWinRef.current();
        if (completeLinkRef.current) completeLinkRef.current(p, { nodeId: String(node.id), name: String(name) });
      }, []);

      const addNode = useCallback((type, at) => {
        if (!type) return;
        const g = graphRef.current;
        const sc = schemasRef.current ? schemasRef.current[type] : null;
        const wrap = wrapRef.current;
        let cx = 240, cy = 160;
        if (wrap) {
          const r = wrap.getBoundingClientRect();
          const v = viewRef.current;
          if (at && Number.isFinite(at.clientX) && Number.isFinite(at.clientY)) {
            // 从左侧节点库拖进来的：落点就是鼠标位置（换成画布坐标，节点中心对齐指针）
            cx = (at.clientX - r.left - v.x) / v.s;
            cy = (at.clientY - r.top - v.y) / v.s;
          } else {
            cx = (r.width * 0.45 - v.x) / v.s;
            cy = (r.height * 0.28 - v.y) / v.s;
          }
        }
        const id = canvasNextNodeId(g);
        const off = at ? 0 : (g.nodes.length % 6) * 22;
        const node = {
          id,
          type,
          pos: [Math.round(cx - 130 + off), Math.round(cy - 50 + off)],
          inputs: sc ? sc.inputs.map((i) => ({ name: i.name, type: i.type, link: null })) : [],
          outputs: sc ? sc.outputs.map((o) => ({ name: o.name, type: o.type, links: [] })) : [],
          widgets_values_named: sc ? canvasWidgetDefaults(sc) : {},
          flags: {},
          mode: 0,
          order: g.nodes.length,
        };
        if (!sc) node.widgets_values = [];
        onGraphChangeRef.current((prev) => {
          if (prev.nodes.some((n) => n.id === id)) return prev;
          const num = Number(id);
          return Object.assign({}, prev, {
            nodes: prev.nodes.concat([node]),
            last_node_id: Math.max(toNum(prev.last_node_id, 0), Number.isFinite(num) ? num : 0),
          });
        });
      }, []);

      /* —— 导入 / 导出 —— */

      // JSON 文件识别：扩展名 .json（大小写不敏感），或 MIME 是 application/json。
      const canvasIsJsonFile = (file) => {
        if (!file || typeof file !== "object") return false;
        if (/\.json$/i.test(String(file.name || ""))) return true;
        return String(file.type || "").toLowerCase() === "application/json";
      };

      const runImport = useCallback(async (text) => {
        let data;
        try { data = JSON.parse(text); } catch { onNoticeRef.current("error", tc("fc.importfail") + tc("fc.badjson")); return false; }
        let sch = schemasRef.current || {};
        if (!Object.keys(sch).length && ensureOiRef.current) {
          const oi = await ensureOiRef.current();
          if (oi) sch = canvasBuildSchemas(oi);
        }
        let next = null;
        try {
          if (canvasIsUiGraph(data)) next = canvasImportUi(data, sch);
          else if (canvasIsApiPrompt(data)) next = canvasApiToGraph(data, sch);
        } catch (err) {
          onNoticeRef.current("error", tc("fc.importfail") + String((err && err.message) || err));
          return false;
        }
        if (!next) { onNoticeRef.current("error", tc("fc.importfail") + tc("fc.unrecognized")); return false; }
        pendingRef.current = null;
        setPending(null);
        setSelection(new Set());
        onGraphChangeRef.current(next);
        setFitSeq((x) => x + 1);
        onNoticeRef.current("info", tc("fc.imported") + " · " + next.nodes.length + " " + tc("fc.nodes"));
        return true;
      }, []);

      const onFileChange = useCallback(async (e) => {
        const input = e.target;
        const file = input && input.files && input.files[0];
        try {
          if (input) input.value = "";
          if (!file) return;
          const text = await canvasReadFileText(file);
          await runImport(text);
        } catch (err) {
          onNoticeRef.current("error", tc("fc.importfail") + String((err && err.message) || err));
        }
      }, [runImport]);

      /**
       * 一键载入启动工作流：向 Host 取一条按当前底模家族生成的文生图 API prompt，
       * 用与「导入 JSON」相同的链路（runImport）转成可见节点图，之后点顶栏「运行」即可出图。
       * 画布已有节点时先确认，避免误覆盖用户正在改的图。
       */
      const loadStarter = useCallback(async () => {
        if (busyRef.current) return;
        const cur = graphRef.current;
        if (cur && Array.isArray(cur.nodes) && cur.nodes.length) {
          let ok = true;
          try {
            if (typeof window !== "undefined" && typeof window.confirm === "function") {
              ok = window.confirm(tc("starter.replace"));
            }
          } catch { ok = true; }
          if (!ok) return;
        }
        busyRef.current = true;
        setBusy("starter");
        try {
          const fam = String(starterFamilyRef.current || "").trim();
          const url = "/prompt-board/canvas/starter" + (fam ? "?family=" + encodeURIComponent(fam) : "");
          const d = await capi(url, null, { timeoutMs: 60000 });
          const api = d && canvasIsObj(d.api) ? d.api : null;
          if (!api) throw new Error((d && d.error) || tc("starter.fail"));
          const importedOk = await runImport(JSON.stringify(api));
          if (importedOk === false) return;
          onNoticeRef.current("info", tc("starter.loaded") + (d && d.label ? " · " + d.label : ""));
          if (Array.isArray(d && d.warnings) && d.warnings.length) {
            onNoticeRef.current("warn", d.warnings.map(String).join(" · "));
          }
        } catch (err) {
          onNoticeRef.current("error", tc("starter.fail") + String((err && err.message) || err));
        } finally {
          busyRef.current = false;
          setBusy("");
        }
      }, [runImport]);

      /** 桌面拖进来的 .json 文件：限大 + 去重后复用 onFileChange 的 runImport 转换链。 */
      const handleJsonDrop = useCallback(async (file) => {
        if (file.size > 10 * 1024 * 1024) {
          onNoticeRef.current("error", tc("drag.json.toobig") + file.name);
          return;
        }
        const sig = [file.name, file.size, file.lastModified].join("|");
        if (lastDropSigRef.current === sig) {
          onNoticeRef.current("warn", tc("drag.json.dup") + file.name);
          return;
        }
        try {
          const text = await canvasReadFileText(file);
          lastDropSigRef.current = sig;
          await runImport(text);
        } catch (err) {
          onNoticeRef.current("error", tc("fc.importfail") + String((err && err.message) || err));
        }
      }, [runImport]);

      /* —— 参考图上传（LoadImage 节点）—— */

      const startUploadImage = useCallback((nodeId, widgetName) => {
        imgTargetRef.current = { nodeId, widgetName: widgetName || "image" };
        const el = imgFileRef.current;
        if (el) {
          try { el.value = ""; } catch { /* 忽略 */ }
          el.click();
          return;
        }
        onNoticeRef.current("error", tc("ref.uploadFail") + "file input 未就绪");
      }, []);

      const onImgFileChange = useCallback(async (e) => {
        const input = e.target;
        const file = input && input.files && input.files[0];
        const target = imgTargetRef.current;
        try {
          if (input) input.value = "";
          if (!file || !target) return;
          onNoticeRef.current("info", tc("ref.uploading") + " " + file.name);
          const name = await canvasUploadRefImage(file);
          patchWidget(target.nodeId, target.widgetName, name);
          onNoticeRef.current("info", tc("ref.uploaded") + name);
        } catch (err) {
          onNoticeRef.current("error", String((err && err.message) || err));
        } finally {
          imgTargetRef.current = null;
        }
      }, [patchWidget]);

      /**
       * 打开「选图」面板：姿势库 / 对话里的图 / ComfyUI 已有三来源。
       *
       * 和上传按钮互补——上传管「本地新图」，选图管已有图（ComfyUI input/、姿势库、对话附件）。
       * 默认页签看控件当前文件名：含 pose → 姿势库，否则 ComfyUI 已有。
       */
      const openPicker = useCallback((nodeId, widgetName) => {
        const target = { nodeId, widgetName: widgetName || "image" };
        pickerTargetRef.current = target;
        let cur = "";
        try {
          const g = graphRef.current;
          const node = g && Array.isArray(g.nodes) ? g.nodes.find((n) => n && n.id === nodeId) : null;
          const named = node && canvasIsObj(node.widgets_values_named) ? node.widgets_values_named : {};
          const v = named[target.widgetName];
          cur = typeof v === "string" ? v : "";
        } catch { cur = ""; }
        const initialPane = /pose/i.test(cur) ? "pose" : "comfy";
        setPicker({ target, initialPane });
      }, []);

      const pickRefImage = useCallback((name) => {
        const target = pickerTargetRef.current;
        pickerTargetRef.current = null;
        setPicker(null);
        if (!target || target.nodeId === undefined || !name) return;
        patchWidget(target.nodeId, target.widgetName, name);
      }, [patchWidget]);

      const exportUi = useCallback(() => {
        try {
          const g = graphRef.current;
          if (!g || !g.nodes.length) { onNoticeRef.current("warn", tc("fc.empty")); return; }
          const out = canvasBuildUiExport(g, schemasRef.current || {});
          if (!canvasDownloadJson(out, `pb-canvas-${Date.now()}.json`)) {
            onNoticeRef.current("error", tc("fc.downloadFail"));
            return;
          }
          onNoticeRef.current("info", tc("fc.exportedUi"));
        } catch (err) {
          onNoticeRef.current("error", tc("fc.exportfail") + String((err && err.message) || err));
        }
      }, []);

      const exportApi = useCallback(async () => {
        if (busyRef.current) return;
        const g = graphRef.current;
        if (!g || !g.nodes.length) { onNoticeRef.current("warn", tc("fc.empty")); return; }
        busyRef.current = true;
        setBusy("api");
        try {
          const out = canvasBuildUiExport(g, schemasRef.current || {});
          const d = await capi("/prompt-board/canvas/convert", { method: "POST", body: { graph: out } }, { timeoutMs: 0 });
          const api = d && canvasIsObj(d.api) ? d.api : null;
          if (!api) throw new Error(tc("fc.noApiResult"));
          if (!canvasDownloadJson(api, `pb-canvas-api-${Date.now()}.json`)) {
            onNoticeRef.current("error", tc("fc.downloadFail"));
            return;
          }
          if (Array.isArray(d.warnings) && d.warnings.length) onNoticeRef.current("warn", d.warnings.join("\n"));
          onNoticeRef.current("info", tc("fc.exportedApi"));
        } catch (err) {
          onNoticeRef.current("error", tc("fc.exportfail") + String((err && err.message) || err));
        } finally {
          busyRef.current = false;
          setBusy("");
        }
      }, []);

      /** 展开单个子图实例：一步 onGraphChange 完成（Ctrl+Z 直接回到未展开状态）。 */
      const expandSubgraph = useCallback((nodeId) => {
        const g = graphRef.current;
        const res = canvasExpandSubgraphNode(g, nodeId, schemasRef.current || {});
        if (!res || !res.ok) {
          const code = res && res.code;
          const msg = code === "cycle"
            ? tc("fc.subgraphCycle")
            : (code === "empty" ? tc("fc.subgraphEmpty") : tc("fc.subgraphMissing"));
          onNoticeRef.current("warn", msg);
          return;
        }
        onGraphChangeRef.current(() => res.graph);
        onNoticeRef.current("info", tc("fc.subgraphExpanded") + " · " + res.expanded + " " + tc("fc.nodes"));
        if (Array.isArray(res.warnings) && res.warnings.length) {
          onNoticeRef.current("warn", tc("fc.subgraphWarn") + " · " + res.warnings.length);
        }
      }, []);

      /** 工具栏「展开全部子图」：逐层展开，环定义用 chain 早停，不会死循环。 */
      const expandAllSubgraphs = useCallback(() => {
        const g = graphRef.current;
        if (!g || !canvasSubgraphNodes(g).length) {
          onNoticeRef.current("warn", tc("fc.subgraphNone"));
          return;
        }
        const res = canvasExpandAllSubgraphs(g, schemasRef.current || {});
        if (!res || !res.expanded) {
          const cycle = res && ((res.errors || []).includes("cycle")
            || (res.warnings || []).some((w) => w && w.code === "cycle"));
          onNoticeRef.current("warn", tc(cycle ? "fc.subgraphCycle" : "fc.subgraphEmpty"));
          return;
        }
        onGraphChangeRef.current(() => res.graph);
        onNoticeRef.current("info", tc("fc.subgraphExpanded") + " · " + res.expanded + " " + tc("fc.nodes"));
        if (Array.isArray(res.warnings) && res.warnings.length) {
          onNoticeRef.current("warn", tc("fc.subgraphWarn") + " · " + res.warnings.length);
        }
      }, []);

      /** 一键清空画布上的全部节点与连线（先确认；清掉待命连线并重置视图）。 */
      const clearCanvas = useCallback(() => {
        const g = graphRef.current;
        if (!g || !Array.isArray(g.nodes) || !g.nodes.length) {
          onNoticeRef.current("warn", tc("fc.empty"));
          return;
        }
        if (busyRef.current === "starter") {
          onNoticeRef.current("warn", tc("fc.clearBusy"));
          return;
        }
        let ok = true;
        try {
          if (typeof window !== "undefined" && typeof window.confirm === "function") {
            ok = window.confirm(tc("fc.clearConfirm"));
          }
        } catch { ok = true; }
        if (!ok) return;
        pendingRef.current = null;
        setPending(null);
        pendingGoneRef.current = false;
        setSelection(new Set());
        lastDropSigRef.current = "";
        detachWinRef.current();
        // 直接给规范空图，不继承旧图的 definitions / extra（否则导出会带上一张图的子图残留）
        onGraphChangeRef.current((prev) => ({
          nodes: [],
          links: [],
          last_node_id: 0,
          last_link_id: 0,
          version: (prev && prev.version) || 0.4,
        }));
        setFitSeq((x) => x + 1);
        onNoticeRef.current("info", tc("fc.cleared"));
      }, []);

      /* —— 视图 —— */

      const fitView = useCallback(() => {
        const el = wrapRef.current;
        const g = graphRef.current;
        const nv = { x: 40, y: 40, s: 1 };
        if (!el || !g || !g.nodes.length) {
          viewRef.current = nv;
          setView(nv);
          return;
        }
        const r = el.getBoundingClientRect();
        const v = viewRef.current;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const els = el.querySelectorAll("[data-pbx-node]");
        if (els.length) {
          for (let i = 0; i < els.length; i++) {
            const b = els[i].getBoundingClientRect();
            const x1 = (b.left - r.left - v.x) / v.s;
            const y1 = (b.top - r.top - v.y) / v.s;
            const x2 = (b.right - r.left - v.x) / v.s;
            const y2 = (b.bottom - r.top - v.y) / v.s;
            if (x1 < minX) minX = x1;
            if (y1 < minY) minY = y1;
            if (x2 > maxX) maxX = x2;
            if (y2 > maxY) maxY = y2;
          }
        }
        if (!Number.isFinite(minX)) {
          for (const n of g.nodes) {
            const p = n.pos || [0, 0];
            minX = Math.min(minX, p[0]);
            minY = Math.min(minY, p[1]);
            maxX = Math.max(maxX, p[0] + 260);
            maxY = Math.max(maxY, p[1] + 160);
          }
        }
        const bw = Math.max(40, maxX - minX);
        const bh = Math.max(40, maxY - minY);
        const pad = 30;
        const ns = canvasClamp(Math.min((r.width - pad * 2) / bw, (r.height - pad * 2) / bh), 0.3, 1.5);
        const fitted = {
          x: Math.round((r.width - bw * ns) / 2 - minX * ns),
          y: Math.round((r.height - bh * ns) / 2 - minY * ns),
          s: ns,
        };
        viewRef.current = fitted;
        setView(fitted);
      }, []);

      const resetView = useCallback(() => {
        const nv = { x: 40, y: 40, s: 1 };
        viewRef.current = nv;
        setView(nv);
      }, []);

      const onCanvasPointerDown = useCallback((e) => {
        if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;
        if (pendingRef.current) {
          pendingRef.current = null;
          setPending(null);
          detachWinRef.current();
          return;
        }
        if (dragRef.current) return;
        e.preventDefault();
        const v = viewRef.current;
        const wantPan = e.button === 1 || (e.button === 0 && spaceRef.current);
        if (wantPan) {
          dragRef.current = { kind: "pan", sx: e.clientX, sy: e.clientY, vx: v.x, vy: v.y, raf: 0, last: null };
          setDragKind("pan");
        } else {
          // 空白左键拖动：拉出矩形框选（坐标换算到画布坐标系，与视图缩放/平移一致）
          const wrap = wrapRef.current;
          const wr = wrap ? wrap.getBoundingClientRect() : { left: 0, top: 0 };
          const cx = (e.clientX - wr.left - v.x) / (v.s || 1);
          const cy = (e.clientY - wr.top - v.y) / (v.s || 1);
          dragRef.current = { kind: "box", sx: e.clientX, sy: e.clientY, cx, cy, scale: v.s || 1, moved: false, raf: 0, last: null };
          setDragKind("box");
        }
        attachWinRef.current();
      }, []);

      /** 框选判定：节点屏幕矩形换算回画布坐标，与框有交集即选中（不要求完全包含）。 */
      const boxSelectIds = useCallback((rect) => {
        const ids = new Set();
        const wrap = wrapRef.current;
        if (!wrap || !rect) return ids;
        const wr = wrap.getBoundingClientRect();
        const v = viewRef.current;
        const els = wrap.querySelectorAll("[data-pbx-node]");
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          const id = el.getAttribute("data-pbx-node");
          if (!id) continue;
          const b = el.getBoundingClientRect();
          const x1 = (b.left - wr.left - v.x) / v.s;
          const y1 = (b.top - wr.top - v.y) / v.s;
          const x2 = (b.right - wr.left - v.x) / v.s;
          const y2 = (b.bottom - wr.top - v.y) / v.s;
          if (x1 <= rect.x2 && x2 >= rect.x1 && y1 <= rect.y2 && y2 >= rect.y1) ids.add(String(id));
        }
        return ids;
      }, []);

      actRef.current.finishPointer = (e, canceled) => {
        const p = pendingRef.current;
        let stickyKept = false;
        if (p) {
          const target = !canceled && e ? canvasDropTargetAt(e.clientX, e.clientY) : null;
          if (target && completeLinkRef.current) {
            pendingRef.current = null;
            setPending(null);
            completeLinkRef.current(p, target);
          } else if (!canceled && e && !p.moved) {
            // 只是在输出圆点上单击：保留连线待命，等待用户点击目标输入圆点
            setPending({ fromId: p.fromId, fromSlot: p.fromSlot, type: p.type, mx: p.mx, my: p.my, sticky: true });
            stickyKept = true;
          } else {
            if (!canceled && e && p.moved) {
              try {
                const el = typeof document.elementFromPoint === "function" ? document.elementFromPoint(e.clientX, e.clientY) : null;
                const hit = el && el.closest ? el.closest("[data-pbx-port]") : null;
                const arr = hit ? JSON.parse(hit.getAttribute("data-pbx-port") || "null") : null;
                if (Array.isArray(arr) && arr[0] === "out") onNoticeRef.current("warn", tc("fc.dropOut"));
              } catch { /* 忽略 */ }
            }
            pendingRef.current = null;
            setPending(null);
          }
        }
        const d = dragRef.current;
        if (d) {
          if (d.raf) {
            win.caf(d.raf);
            d.raf = 0;
            if (!canceled && d.last) {
              if (d.kind === "node") applyMultiPosRef.current(d.items.map((it) => [it.id, it.x + d.last[0], it.y + d.last[1]]));
              else if (d.kind === "pan") {
                const cur = viewRef.current;
                const nv = { x: d.last[0], y: d.last[1], s: cur.s };
                viewRef.current = nv;
                setView(nv);
              }
            }
          }
          if (d.kind === "box") {
            if (!canceled) {
              if (d.moved && d.last) {
                const rect = {
                  x1: Math.min(d.cx, d.cx + d.last[0]),
                  y1: Math.min(d.cy, d.cy + d.last[1]),
                  x2: Math.max(d.cx, d.cx + d.last[0]),
                  y2: Math.max(d.cy, d.cy + d.last[1]),
                };
                setSelection(boxSelectIds(rect));
              } else {
                // 空白处单击（没有拖动）：清空选择
                setSelection(new Set());
              }
            }
            setBoxSel(null);
          }
          dragRef.current = null;
          setDragKind("");
          // 普通点击多选里的某个节点（没有位移）：收窄为单选它
          if (d.kind === "node" && !canceled && !d.moved && d.collapseTo) setSelection(new Set([d.collapseTo]));
          // 一次节点拖动落定 = 一个手势边界：把上一条历史的合并窗口关掉，
          // 下一次拖动/输入另起一条，避免「两次拖动被并成一步撤销」。
          if (d.kind === "node" && typeof onGestureEnd === "function") onGestureEnd();
        }
        detachWinRef.current();
        // sticky（点击待命）时保留 pointermove，让虚线和目标高亮继续跟随鼠标；
        // 此时不挂 pointerup，点击输入圆点仍走 onClick → clickInputPort。
        if (stickyKept) {
          try { window.addEventListener("pointermove", win.move); } catch { /* 忽略 */ }
        }
      };

      /* —— 端口坐标测量（屏幕 → 画布坐标），供 SVG 连线端点使用 —— */

      const measurePorts = () => {
        const wrap = wrapRef.current;
        if (!wrap) return;
        const wr = wrap.getBoundingClientRect();
        const v = viewRef.current;
        const next = new Map();
        let changed = false;
        const els = wrap.querySelectorAll("[data-pbx-port]");
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          const key = el.getAttribute("data-pbx-port");
          if (!key) continue;
          const r = el.getBoundingClientRect();
          const sx = r.left + r.width / 2 - wr.left;
          const sy = r.top + r.height / 2 - wr.top;
          const cx = (sx - v.x) / v.s;
          const cy = (sy - v.y) / v.s;
          next.set(key, { x: cx, y: cy });
          const old = portPosRef.current.get(key);
          if (!old || Math.abs(old.x - cx) > 0.75 || Math.abs(old.y - cy) > 0.75) changed = true;
        }
        if (next.size !== portPosRef.current.size) changed = true;
        portPosRef.current = next;
        if (changed) setPortTick((t) => t + 1);
      };
      React.useLayoutEffect(() => {
        measurePorts();
      });

      /* —— effects —— */

      useEffect(() => {
        const el = wrapRef.current;
        if (!el || typeof el.addEventListener !== "function") return undefined;
        const onWheel = (e) => {
          if (e.cancelable) e.preventDefault();
          const v = viewRef.current;
          const r = el.getBoundingClientRect();
          const sx = e.clientX - r.left;
          const sy = e.clientY - r.top;
          const factor = Math.exp(-canvasClamp(e.deltaY, -500, 500) * 0.0015);
          const ns = canvasClamp(v.s * factor, 0.3, 2);
          if (Math.abs(ns - v.s) < 0.0001) return;
          const cx = (sx - v.x) / v.s;
          const cy = (sy - v.y) / v.s;
          const nv = { x: sx - cx * ns, y: sy - cy * ns, s: ns };
          viewRef.current = nv;
          setView(nv);
        };
        el.addEventListener("wheel", onWheel, { passive: false });
        return () => el.removeEventListener("wheel", onWheel);
      }, []);

      useEffect(() => {
        if (fitToken || fitSeq) fitView();
      }, [fitToken, fitSeq, fitView]);

      useEffect(() => {
        const tmr = setTimeout(() => { canvasWritePersist({ viewport: view }); }, 400);
        return () => clearTimeout(tmr);
      }, [view]);

      const pendingOn = !!pending;
      // 外部载入新图（已存工作流）时清掉旧的连线待命，避免按旧 fromId 连到新图的同名节点
      useEffect(() => {
        if (pendingRef.current) {
          pendingRef.current = null;
          setPending(null);
          detachWinRef.current();
        }
        // 撤销/重做/载入期间若正拖着节点，也要把拖拽态与 RAF 清掉（否则旧 id 的延迟写入会污染新图）
        const d = dragRef.current;
        if (d) {
          if (d.raf) { win.caf(d.raf); d.raf = 0; }
          dragRef.current = null;
          setDragKind("");
        }
      }, [graphEpoch, win]);
      // graphEpoch 变化（撤销/重做/载入外部图）：清空选择集与框选残留，避免选中幽灵节点
      useEffect(() => {
        setSelection(new Set());
        setBoxSel(null);
      }, [graphEpoch, setSelection]);

      // 节点被删除/清空/导入替换后，剔除选择集中已不存在的 id（不持久化到 localStorage）
      useEffect(() => {
        const alive = new Set((graph && Array.isArray(graph.nodes) ? graph.nodes : []).map((n) => String(n.id)));
        const cur = selectedRef.current;
        if (!cur || !cur.size) return;
        const next = new Set();
        let changed = false;
        cur.forEach((id) => {
          const key = String(id);
          if (alive.has(key)) next.add(key); else changed = true;
        });
        if (changed) setSelection(next);
      }, [graph, setSelection]);

      // Delete / Backspace 删除所选节点（输入框、可编辑区、弹层打开时不拦截）
      useEffect(() => {
        const onKey = (e) => {
          if (!e) return;
          if (e.key !== "Delete" && e.key !== "Backspace") return;
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          try { if (typeof document !== "undefined" && document.querySelector(".pbx-picker, .pbx-hist, .pbx-lightbox")) return; } catch { /* 忽略 */ }
          const t = e.target;
          if (t && typeof t.closest === "function" && t.closest("input,select,textarea,[contenteditable='true']")) return;
          if (!selectedRef.current || !selectedRef.current.size) return;
          e.preventDefault();
          deleteSelected();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [deleteSelected]);

      // 空格键状态：按住空格 + 左键拖动 = 平移（中键拖动始终可平移；输入控件/按钮内不抢空格）
      useEffect(() => {
        const isSpace = (e) => e && (e.code === "Space" || e.key === " " || e.key === "Spacebar");
        const inEditable = (t) => t && typeof t.closest === "function" && t.closest("input,select,textarea,[contenteditable='true']");
        const inControl = (t) => t && typeof t.closest === "function" && t.closest("button,a,option");
        const onDown = (e) => {
          if (!isSpace(e) || inEditable(e.target)) return;
          // 焦点停在按钮上时，鼠标在画布内才把空格让给平移；鼠标在按钮上则保留按钮的空格激活
          if (inControl(e.target) && !hoverCanvasRef.current) return;
          try { if (typeof document !== "undefined" && document.querySelector(".pbx-picker, .pbx-hist, .pbx-lightbox")) return; } catch { /* 忽略 */ }
          spaceRef.current = true;
          setSpaceDown(true);
          if (e.cancelable) e.preventDefault();
        };
        const onUp = (e) => {
          if (!isSpace(e)) return;
          spaceRef.current = false;
          setSpaceDown(false);
        };
        const onBlur = () => { spaceRef.current = false; setSpaceDown(false); };
        window.addEventListener("keydown", onDown);
        window.addEventListener("keyup", onUp);
        window.addEventListener("blur", onBlur);
        return () => {
          window.removeEventListener("keydown", onDown);
          window.removeEventListener("keyup", onUp);
          window.removeEventListener("blur", onBlur);
        };
      }, []);

      useEffect(() => {
        if (!pendingOn) return undefined;
        const onKey = (e) => {
          if (e.key !== "Escape") return;
          pendingRef.current = null;
          setPending(null);
          const d = dragRef.current;
          if (d && d.raf) {
            win.caf(d.raf);
            d.raf = 0;
          }
          dragRef.current = null;
          setDragKind("");
          detachWinRef.current();
        };
        window.addEventListener("keydown", onKey, true);
        // 点击画布外（侧栏/顶栏/其他面板）也取消待命连线，避免连线状态残留
        const onDocDown = (e) => {
          const t = e && e.target;
          if (t && t.closest && t.closest(".pbx-canvas, .pbx-notice")) return;
          pendingRef.current = null;
          setPending(null);
          detachWinRef.current();
        };
        document.addEventListener("pointerdown", onDocDown, true);
        return () => {
          window.removeEventListener("keydown", onKey, true);
          document.removeEventListener("pointerdown", onDocDown, true);
        };
      }, [pendingOn, win]);

      useEffect(() => () => {
        detachWinRef.current();
        const d = dragRef.current;
        if (d && d.raf) win.caf(d.raf);
        dragRef.current = null;
        pendingRef.current = null;
      }, [win]);

      useEffect(() => {
        if (!addNodeRef) return undefined;
        addNodeRef.current = addNode;
        return () => { if (addNodeRef.current === addNode) addNodeRef.current = null; };
      }, [addNodeRef, addNode]);

      /* —— 连线路径 —— */

      const nodeMap = new Map((graph.nodes || []).map((n) => [n.id, n]));
      const subgraphDefs = canvasSubgraphDefs(graph);
      const hasSubgraphInstance = (graph.nodes || []).some((n) => n && subgraphDefs.has(String(n.type)));
      const linkPaths = [];
      for (const l of (graph.links || [])) {
        if (!Array.isArray(l)) continue;
        const lid = l[0];
        const fromId = String(l[1]);
        const fromSlot = toNum(l[2], 0);
        const toId = String(l[3]);
        const toSlot = toNum(l[4], 0);
        const dst = nodeMap.get(toId);
        if (!dst) continue;
        const a = portPosRef.current.get(canvasOutKey(fromId, fromSlot));
        const inp = dst.inputs && dst.inputs[toSlot];
        const b = inp ? portPosRef.current.get(canvasInKey(toId, inp.name)) : null;
        if (!a || !b) continue;
        const d = canvasLinkPath(a.x, a.y, b.x, b.y);
        linkPaths.push(h("g", { key: "l:" + lid },
          h("path", { className: "pbx-link", d }),
          h("path", {
            className: "pbx-link-hit",
            d,
            onPointerDown: (e) => {
              e.stopPropagation();
              if (e.pointerType === "mouse" && e.button !== 0) return;
              e.preventDefault();
              removeLink(lid);
            },
          }, h("title", null, tc("fc.delLink"))),
        ));
      }
      let pendingPath = null;
      if (pending) {
        const a = portPosRef.current.get(canvasOutKey(pending.fromId, pending.fromSlot));
        if (a) pendingPath = h("path", { className: "pbx-link-pending", d: canvasLinkPath(a.x, a.y, pending.mx, pending.my) });
      }
      const boxRect = boxSel ? {
        x: Math.min(boxSel.x1, boxSel.x2),
        y: Math.min(boxSel.y1, boxSel.y2),
        w: Math.abs(boxSel.x2 - boxSel.x1),
        h: Math.abs(boxSel.y2 - boxSel.y1),
      } : null;

      return h("div", { className: "pbx-fc" },
        h("input", {
          ref: fileRef,
          type: "file",
          accept: ".json,application/json",
          className: "pbx-hidden-file",
          tabIndex: -1,
          onChange: onFileChange,
        }),
        // 参考图上传用的隐藏 file input（LoadImage 节点上的「上传」按钮触发）
        h("input", {
          ref: imgFileRef,
          type: "file",
          accept: "image/png,image/jpeg,image/webp",
          className: "pbx-hidden-file",
          tabIndex: -1,
          onChange: onImgFileChange,
        }),
        // 选图面板：姿势库 / 对话里的图 / ComfyUI 已有三来源（与快捷画布参考图共用）。
        picker ? h(CanvasRefSourcePicker, {
          initialPane: picker.initialPane,
          title: tc("ref.pickerTitle"),
          onClose: () => { pickerTargetRef.current = null; setPicker(null); },
          onPick: pickRefImage,
          onNotice: (kind, msg) => onNoticeRef.current(kind, msg),
        }) : null,
        h("div", { className: "pbx-fc-bar" },
          h("button", { type: "button", className: "pbx-btn", disabled: busy === "starter", title: tc("starter.btnHint"), onClick: loadStarter }, busy === "starter" ? tc("starter.loading") : "✦ " + tc("starter.load")),
          h("button", {
            type: "button",
            className: "pbx-btn",
            "data-pbx-action": "expand-all-subgraphs",
            disabled: !hasSubgraphInstance,
            title: tc("fc.expandAllHint"),
            onClick: expandAllSubgraphs,
          }, tc("fc.expandAll")),
          h("button", { type: "button", className: "pbx-btn", title: tc("fc.clearConfirm"), onClick: clearCanvas }, tc("fc.clear")),
          h("button", { type: "button", className: "pbx-btn", onClick: () => { const el = fileRef.current; if (el) el.click(); } }, tc("fc.import")),
          h("button", { type: "button", className: "pbx-btn", onClick: exportUi }, tc("fc.export")),
          h("button", { type: "button", className: "pbx-btn", disabled: busy === "api", onClick: exportApi }, busy === "api" ? tc("fc.converting") : tc("fc.exportApi")),
          h("span", { className: "pbx-vsep" }),
          h("button", { type: "button", className: "pbx-btn", onClick: fitView }, tc("fc.fit")),
          h("button", { type: "button", className: "pbx-btn", onClick: resetView, title: tc("fc.reset") }, "100%"),
          h("button", {
            type: "button",
            className: "pbx-btn",
            "data-pbx-mono": mono || "auto",
            "data-on": mono === "white" || mono === "black" ? "1" : "0",
            title: tc("fc.monoHint"),
            onClick: () => {
              const next = mono === "auto" ? "white" : (mono === "white" ? "black" : "auto");
              if (typeof onMonoChange === "function") onMonoChange(next);
            },
          }, tc("fc.mono") + "：" + tc("fc.mono." + (mono === "white" || mono === "black" ? mono : "auto"))),
          selectedIds.size ? h("span", { className: "pbx-selbar", "data-pbx-selection": "1" },
            h("span", { className: "pbx-hint" }, tc("fc.selCount", { n: selectedIds.size })),
            h("button", { type: "button", className: "pbx-btn", "data-variant": "danger", title: tc("fc.delSelected"), onClick: deleteSelected }, tc("fc.delSelected")),
            h("button", { type: "button", className: "pbx-btn", title: tc("fc.clearSelection"), onClick: clearSelection }, tc("fc.clearSelection")),
          ) : null,
          h("div", { className: "pbx-spacer" }),
          h("span", { className: "pbx-hint" }, (graph.nodes ? graph.nodes.length : 0) + " " + tc("fc.nodes") + " · " + tc("fc.hint")),
        ),
        h("div", {
          ref: wrapRef,
          className: "pbx-canvas",
          "data-mono": mono === "white" || mono === "black" ? mono : "auto",
          "data-drag": dragKind || "none",
          "data-drop": dropHint ? "1" : "0",
          "data-drop-file": dropFile ? "1" : "0",
          "data-linking": pending ? "1" : "0",
          "data-space": spaceDown ? "1" : "0",
          // 网格跟着视图走：缩放时点距一起变，平移时整体跟着挪（和 ComfyUI 的手感一致）
          style: {
            // 大格每 5 个小格一条（110px），点阵每 22px 一个
            backgroundSize: `${110 * view.s}px ${110 * view.s}px, ${110 * view.s}px ${110 * view.s}px, ${22 * view.s}px ${22 * view.s}px`,
            backgroundPosition: `${view.x}px ${view.y}px, ${view.x}px ${view.y}px, ${view.x}px ${view.y}px`,
          },
          onPointerDown: onCanvasPointerDown,
          onPointerEnter: () => { hoverCanvasRef.current = true; },
          onPointerLeave: () => { hoverCanvasRef.current = false; },
          onDragOver: (e) => {
            // 接两类拖拽：节点库拖出来的节点，以及桌面拖进来的 .json 工作流文件。
            // 文件类（含非 JSON）统一接住：JSON 导入，非 JSON 在 drop 时给中文报错；
            // 其它拖拽（链接、普通文字）不 preventDefault，交给浏览器默认行为。
            let types = [];
            try {
              types = e.dataTransfer && e.dataTransfer.types ? Array.from(e.dataTransfer.types) : [];
            } catch { return; }
            const isNodeDrag = types.indexOf(CANVAS_DRAG_MIME) >= 0;
            let isFileDrag = false;
            try {
              const files = e.dataTransfer && e.dataTransfer.files;
              if (files && files.length) {
                for (let i = 0; i < files.length; i++) {
                  if (canvasIsJsonFile(files[i])) { isFileDrag = true; break; }
                }
              }
            } catch { isFileDrag = false; }
            // dragover 阶段浏览器常把 files 置空（保护模式），只能从 types 看到 "Files"；
            // 不兜这一下，桌面拖 JSON 进来会直接被浏览器当文件打开，onDrop 根本不触发。
            if (!isFileDrag && types.indexOf("Files") >= 0) isFileDrag = true;
            if (!isNodeDrag && !isFileDrag) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
            setDropHint(isNodeDrag);
            setDropFile(isFileDrag);
          },
          onDragLeave: (e) => {
            // 只在真正离开画布时收提示（子元素间移动不触发 leave 的 currentTarget 判断）
            if (e && e.currentTarget && e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return;
            setDropHint(false);
            setDropFile(false);
          },
          onDrop: (e) => {
            setDropHint(false);
            setDropFile(false);
            // 文件拖拽优先：只认 .json；非 JSON 文件也要明确报错（dragover 已 preventDefault，
            // 这里若静默 return 会表现为「拖进去没反应」）
            try {
              const files = e.dataTransfer && e.dataTransfer.files;
              if (files && files.length) {
                let json = null;
                const ignored = [];
                for (let i = 0; i < files.length; i++) {
                  if (canvasIsJsonFile(files[i])) { if (!json) json = files[i]; }
                  else ignored.push(String(files[i].name || ""));
                  if (json && canvasIsJsonFile(files[i]) && json !== files[i]) ignored.push(String(files[i].name || ""));
                }
                e.preventDefault();
                const namesHint = (arr) => arr.slice(0, 3).join("、") + (arr.length > 3 ? " 等 " + arr.length + " 个" : "");
                if (json) {
                  handleJsonDrop(json);
                  if (ignored.length) onNoticeRef.current("warn", tc("drag.json.ignored") + namesHint(ignored));
                  return;
                }
                onNoticeRef.current("warn", tc("drag.json.notJson") + (ignored.length ? "：" + namesHint(ignored) : ""));
                return;
              }
            } catch { /* 读 files 失败就当普通拖放继续走节点逻辑 */ }
            let type = "";
            let custom = false;
            try {
              type = e.dataTransfer.getData(CANVAS_DRAG_MIME) || "";
              custom = !!type;
              if (!type) type = e.dataTransfer.getData("text/plain") || "";
            } catch { type = ""; }
            type = String(type || "").trim();
            if (!type) return;
            const known = !!(schemasRef.current && schemasRef.current[type]);
            // 自定义 MIME 一定是节点库来的；text/plain 兜底只在确实是个节点类型时才认，
            // 免得把随手拖进来的文字当成未知节点弹提示。
            if (!custom && !known) return;
            e.preventDefault();
            if (!known) {
              onNoticeRef.current("warn", tc("nodes.unknown") + type);
              return;
            }
            addNode(type, { clientX: e.clientX, clientY: e.clientY });
          },
        },
          h("div", { className: "pbx-layer", style: { transform: `translate(${Math.round(view.x)}px, ${Math.round(view.y)}px) scale(${view.s})` } },
            h("svg", { className: "pbx-links", width: 1, height: 1 }, ...linkPaths, pendingPath),
            ...(graph.nodes || []).map((n) => {
              const sgDef = subgraphDefs.get(String(n.type)) || null;
              const sc = schemas ? (schemas[n.type] || null) : null;
              return h(CanvasNodeCard, {
                key: n.id,
                node: n,
                schema: sc,
                subgraphDef: sgDef,
                desc: sgDef ? tc("fc.subgraphDesc") : canvasNodeDescText(n.type, sc, nodeDescRef.current, nodeCatRef.current),
                descEn: (sc && sc.description) || "",
                pendingSrc: !!(pending && pending.fromId === n.id),
                linkType: pending ? (pending.type || "*") : "",
                selected: selectedIds.has(String(n.id)),
                onHeadDown: startNodeDrag,
                onRemove: removeNode,
                onOutDown: startLink,
                onInClick: clickInputPort,
                onWidget: patchWidget,
                onUploadImage: startUploadImage,
                onPickImage: openPicker,
                onSetMode: toggleNodeMode,
                onRename: renameNode,
                onCycleColor: cycleNodeColor,
                onExpandSubgraph: expandSubgraph,
              });
            }),
            boxRect ? h("div", {
              className: "pbx-box-select",
              "data-pbx-box": "1",
              style: {
                left: Math.round(boxRect.x) + "px",
                top: Math.round(boxRect.y) + "px",
                width: Math.max(1, Math.round(boxRect.w)) + "px",
                height: Math.max(1, Math.round(boxRect.h)) + "px",
                borderWidth: (1 / (view.s || 1)) + "px",
              },
            }) : null,
          ),
          graph.nodes && graph.nodes.length ? null : h("div", { className: "pbx-canvas-empty" },
            h("div", { className: "pbx-canvas-empty-hint" }, tc("fc.empty")),
            h("div", { className: "pbx-canvas-empty-sub" }, tc("starter.hint")),
            h("button", {
              type: "button",
              className: "pbx-btn pbx-canvas-empty-btn",
              "data-variant": "primary",
              disabled: busy === "starter",
              title: tc("starter.btnHint"),
              onPointerDown: (e) => { e.stopPropagation(); },
              onClick: loadStarter,
            }, busy === "starter" ? tc("starter.loading") : "✦ " + tc("starter.load")),
          ),
          pending ? h("div", { className: "pbx-pending-hint" }, `[${pending.type || "*"}] ` + tc("fc.pending")) : null,
          dropFile ? h("div", { className: "pbx-drop-json-hint" }, tc("drag.json.hint")) : null,
        ),
        // 全功能画布底部：出图结果条（进度 + 缩略图 + 打开大图）。
        // 和快捷画布⑤共用同一份队列快照，只是位置在画布下方而不是卡片里。
        h(CanvasOutputStrip, { queue, label: tc("run.label.full") }),
      );
    }

    /* —— 媒体输出：视频 / 音频 / 3D 模型预览（手写 GLB 解析 + WebGL，无任何外部库） —— */

    function canvasM4Identity() {
      return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    }
    /** 列主序 4x4 矩阵相乘：返回 a * b。 */
    function canvasM4Mul(a, b) {
      const o = new Float32Array(16);
      for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
        let s = 0;
        for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
        o[c * 4 + r] = s;
      }
      return o;
    }
    function canvasM4FromTRS(t, q, s) {
      const x = Number(q[0]) || 0, y = Number(q[1]) || 0, z = Number(q[2]) || 0, w = q[3] === undefined ? 1 : (Number(q[3]) || 0);
      const x2 = x + x, y2 = y + y, z2 = z + z;
      const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2;
      const wx = w * x2, wy = w * y2, wz = w * z2;
      const sx = s[0] === undefined ? 1 : Number(s[0]), sy = s[1] === undefined ? 1 : Number(s[1]), sz = s[2] === undefined ? 1 : Number(s[2]);
      return new Float32Array([
        (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
        (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
        (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
        Number(t[0]) || 0, Number(t[1]) || 0, Number(t[2]) || 0, 1,
      ]);
    }
    /** 3x3 法线矩阵 = 上左 3x3 的逆转置（列主序）。奇异矩阵退回单位阵。 */
    function canvasM3NormalOf(m) {
      const a00 = m[0], a10 = m[1], a20 = m[2];
      const a01 = m[4], a11 = m[5], a21 = m[6];
      const a02 = m[8], a12 = m[9], a22 = m[10];
      const c00 = a11 * a22 - a12 * a21;
      const c01 = -(a10 * a22 - a12 * a20);
      const c02 = a10 * a21 - a11 * a20;
      const c10 = -(a01 * a22 - a02 * a21);
      const c11 = a00 * a22 - a02 * a20;
      const c12 = -(a00 * a21 - a01 * a20);
      const c20 = a01 * a12 - a02 * a11;
      const c21 = -(a00 * a12 - a02 * a10);
      const c22 = a00 * a11 - a01 * a10;
      const det = a00 * c00 + a01 * c01 + a02 * c02;
      if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
      const d = 1 / det;
      return new Float32Array([
        c00 * d, c10 * d, c20 * d,
        c01 * d, c11 * d, c21 * d,
        c02 * d, c12 * d, c22 * d,
      ]);
    }
    function canvasM4Point(m, x, y, z) {
      return [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
      ];
    }
    function canvasM3Apply(n, x, y, z) {
      return [
        n[0] * x + n[3] * y + n[6] * z,
        n[1] * x + n[4] * y + n[7] * z,
        n[2] * x + n[5] * y + n[8] * z,
      ];
    }

    /** 读 glTF accessor（只支持 GLB 内嵌 buffer 0；支持 byteStride / 整型 / normalized）。 */
    function canvasGlbReadAccessor(json, dv, binStart, index) {
      if (!json || !Array.isArray(json.accessors) || typeof index !== "number") return null;
      const acc = json.accessors[index];
      if (!acc || typeof acc !== "object") return null;
      const typeN = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }[acc.type] || 0;
      const count = Math.floor(Number(acc.count) || 0);
      if (!typeN || !(count > 0)) return null;
      const comps = {
        5120: [1, "getInt8", true],
        5121: [1, "getUint8", true],
        5122: [2, "getInt16", true],
        5123: [2, "getUint16", true],
        5125: [4, "getUint32", true],
        5126: [4, "getFloat32", false],
      }[acc.componentType];
      if (!comps) return null;
      const compSize = comps[0], getter = comps[1], isInt = comps[2];
      if (!Array.isArray(json.bufferViews)) return null;
      const bv = json.bufferViews[acc.bufferView];
      if (!bv || typeof bv !== "object") return null;
      const bufferIndex = Number(bv.buffer) || 0;
      if (bufferIndex !== 0) return null;
      const buffers = Array.isArray(json.buffers) ? json.buffers : [];
      if (buffers[0] && typeof buffers[0].uri === "string" && buffers[0].uri) return null;
      const stride = Math.max(typeN * compSize, Number(bv.byteStride) || 0);
      const start = binStart + (Number(bv.byteOffset) || 0) + (Number(acc.byteOffset) || 0);
      const end = start + (count - 1) * stride + typeN * compSize;
      if (!Number.isFinite(start) || start < 0 || end > dv.byteLength) return null;
      const values = new Float32Array(count * typeN);
      for (let i = 0; i < count; i++) {
        const base = start + i * stride;
        for (let k = 0; k < typeN; k++) {
          let v = dv[getter](base + k * compSize, true);
          if (acc.normalized && isInt) {
            if (acc.componentType === 5120) v = Math.max(v / 127, -1);
            else if (acc.componentType === 5121) v = v / 255;
            else if (acc.componentType === 5122) v = Math.max(v / 32767, -1);
            else if (acc.componentType === 5123) v = v / 65535;
          }
          values[i * typeN + k] = v;
        }
      }
      return { count, n: typeN, values, componentType: acc.componentType };
    }

    /**
     * 最小 GLB(glTF 2.0 二进制) 解析：JSON + BIN 块、scene/node 层级（matrix 或 TRS）、
     * mesh primitive 的 POSITION/NORMAL/indices。没有法线时按三角形算面法线；
     * 所有几何烘焙进同一世界坐标系并居中。解析失败抛 Error，由调用方降级展示。
     */
    function canvasParseGlb(arrayBuffer) {
      if (!arrayBuffer || typeof arrayBuffer.byteLength !== "number" || arrayBuffer.byteLength < 20) {
        throw new Error("GLB 文件为空或过短");
      }
      if (typeof ArrayBuffer !== "undefined" && !(arrayBuffer instanceof ArrayBuffer)) {
        throw new Error("GLB 数据不是 ArrayBuffer");
      }
      const dv = new DataView(arrayBuffer);
      if (dv.getUint32(0, true) !== 0x46546c67) throw new Error("不是 GLB 文件（magic 不匹配）");
      const version = dv.getUint32(4, true);
      if (version !== 2) throw new Error("只支持 glTF 2.0 的 GLB（版本 " + version + "）");
      const declared = dv.getUint32(8, true);
      const total = Math.min(arrayBuffer.byteLength, declared > 0 ? declared : arrayBuffer.byteLength);
      let off = 12;
      let json = null;
      let binStart = 0;
      while (off + 8 <= total) {
        const clen = dv.getUint32(off, true);
        const ctype = dv.getUint32(off + 4, true);
        const start = off + 8;
        const end = start + clen;
        if (end > total || end > arrayBuffer.byteLength) throw new Error("GLB 数据块越界");
        if (ctype === 0x4e4f534a && json === null) {
          const bytes = new Uint8Array(arrayBuffer, start, clen);
          let text = "";
          if (typeof TextDecoder === "function") text = new TextDecoder("utf-8").decode(bytes);
          else {
            for (let i = 0; i < bytes.length; i += 8192) {
              text += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
            }
          }
          if (!text) throw new Error("GLB 缺少 JSON 块");
          json = JSON.parse(text);
        } else if (ctype === 0x004e4942 && !binStart) {
          binStart = start;
        }
        off = end + ((4 - (end % 4)) % 4);
      }
      if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("GLB 缺少 JSON 块");

      const nodes = Array.isArray(json.nodes) ? json.nodes : [];
      const meshes = Array.isArray(json.meshes) ? json.meshes : [];
      const scenes = Array.isArray(json.scenes) ? json.scenes : [];
      const allPos = [];
      const allNrm = [];
      const allIdx = [];
      const MAX_VERTS = 240000;
      const MAX_TRIS = 250000;

      const nodeMatrixOf = (node) => {
        if (Array.isArray(node.matrix) && node.matrix.length === 16 && node.matrix.every((v) => typeof v === "number" && Number.isFinite(v))) {
          return Float32Array.from(node.matrix);
        }
        const t = Array.isArray(node.translation) && node.translation.length === 3 ? node.translation : [0, 0, 0];
        const q = Array.isArray(node.rotation) && node.rotation.length === 4 ? node.rotation : [0, 0, 0, 1];
        const s = Array.isArray(node.scale) && node.scale.length === 3 ? node.scale : [1, 1, 1];
        return canvasM4FromTRS(t, q, s);
      };

      const pushVertex = (x, y, z, nx, ny, nz) => {
        if (allPos.length / 3 >= MAX_VERTS) throw new Error("模型太大，超出预览上限");
        const idx = allPos.length / 3;
        allPos.push(x, y, z);
        allNrm.push(nx, ny, nz);
        return idx;
      };
      const pushTri = (i0, i1, i2) => {
        if (allIdx.length / 3 >= MAX_TRIS) throw new Error("模型太大，超出预览上限");
        allIdx.push(i0, i1, i2);
      };

      const addPrimitive = (prim, world) => {
        if (!prim || typeof prim !== "object" || Array.isArray(prim)) return;
        if ((prim.mode === undefined ? 4 : Number(prim.mode)) !== 4) return;
        const attrs = prim.attributes && typeof prim.attributes === "object" ? prim.attributes : {};
        if (attrs.POSITION === undefined) return;
        const posAcc = canvasGlbReadAccessor(json, dv, binStart, attrs.POSITION);
        if (!posAcc || posAcc.n !== 3 || posAcc.count > MAX_VERTS) throw new Error("模型顶点数据无效或过大");
        const nrmAcc = attrs.NORMAL !== undefined ? canvasGlbReadAccessor(json, dv, binStart, attrs.NORMAL) : null;
        let idxAcc = prim.indices !== undefined ? canvasGlbReadAccessor(json, dv, binStart, prim.indices) : null;
        if (idxAcc && idxAcc.n !== 1) idxAcc = null;
        if (idxAcc && idxAcc.componentType !== 5121 && idxAcc.componentType !== 5123 && idxAcc.componentType !== 5125) idxAcc = null;
        const nmat = canvasM3NormalOf(world);
        const tPos = new Float32Array(posAcc.count * 3);
        for (let i = 0; i < posAcc.count; i++) {
          const p = canvasM4Point(world, posAcc.values[i * 3], posAcc.values[i * 3 + 1], posAcc.values[i * 3 + 2]);
          tPos[i * 3] = p[0]; tPos[i * 3 + 1] = p[1]; tPos[i * 3 + 2] = p[2];
        }
        const hasNormals = nrmAcc && nrmAcc.n === 3 && nrmAcc.count === posAcc.count;
        if (hasNormals) {
          const base = allPos.length / 3;
          for (let i = 0; i < posAcc.count; i++) {
            const n = canvasM3Apply(nmat, nrmAcc.values[i * 3], nrmAcc.values[i * 3 + 1], nrmAcc.values[i * 3 + 2]);
            const len = Math.hypot(n[0], n[1], n[2]);
            const inv = len > 1e-9 ? 1 / len : 0;
            pushVertex(tPos[i * 3], tPos[i * 3 + 1], tPos[i * 3 + 2], inv ? n[0] * inv : 0, inv ? n[1] * inv : 0, inv ? n[2] * inv : 1);
          }
          if (idxAcc) {
            const tri = Math.floor(idxAcc.count / 3);
            for (let t = 0; t < tri; t++) {
              const i0 = idxAcc.values[t * 3], i1 = idxAcc.values[t * 3 + 1], i2 = idxAcc.values[t * 3 + 2];
              if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= posAcc.count || i1 >= posAcc.count || i2 >= posAcc.count) continue;
              pushTri(base + i0, base + i1, base + i2);
            }
          } else {
            const tri = Math.floor(posAcc.count / 3);
            for (let t = 0; t < tri; t++) pushTri(base + t * 3, base + t * 3 + 1, base + t * 3 + 2);
          }
          return;
        }
        // 无法线：展开为独立三角形，每面一个面法线（配合双面渲染）
        const tri = idxAcc ? Math.floor(idxAcc.count / 3) : Math.floor(posAcc.count / 3);
        for (let t = 0; t < tri; t++) {
          const i0 = idxAcc ? idxAcc.values[t * 3] : t * 3;
          const i1 = idxAcc ? idxAcc.values[t * 3 + 1] : t * 3 + 1;
          const i2 = idxAcc ? idxAcc.values[t * 3 + 2] : t * 3 + 2;
          if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= posAcc.count || i1 >= posAcc.count || i2 >= posAcc.count) continue;
          const ax = tPos[i0 * 3], ay = tPos[i0 * 3 + 1], az = tPos[i0 * 3 + 2];
          const bx = tPos[i1 * 3], by = tPos[i1 * 3 + 1], bz = tPos[i1 * 3 + 2];
          const cx = tPos[i2 * 3], cy = tPos[i2 * 3 + 1], cz = tPos[i2 * 3 + 2];
          const ux = bx - ax, uy = by - ay, uz = bz - az;
          const vx = cx - ax, vy = cy - ay, vz = cz - az;
          let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
          const len = Math.hypot(nx, ny, nz);
          if (len > 1e-9) { nx /= len; ny /= len; nz /= len; } else { nx = 0; ny = 0; nz = 1; }
          const v0 = pushVertex(ax, ay, az, nx, ny, nz);
          const v1 = pushVertex(bx, by, bz, nx, ny, nz);
          const v2 = pushVertex(cx, cy, cz, nx, ny, nz);
          pushTri(v0, v1, v2);
        }
      };

      const visited = new Set();
      const walk = (nodeIndex, parentMat, depth) => {
        if (depth > 64 || typeof nodeIndex !== "number" || !Number.isInteger(nodeIndex)) return;
        if (nodeIndex < 0 || nodeIndex >= nodes.length || visited.has(nodeIndex)) return;
        visited.add(nodeIndex);
        const node = nodes[nodeIndex];
        if (!node || typeof node !== "object") return;
        const world = canvasM4Mul(parentMat, nodeMatrixOf(node));
        if (typeof node.mesh === "number" && node.mesh >= 0 && node.mesh < meshes.length) {
          const mesh = meshes[node.mesh];
          if (mesh && Array.isArray(mesh.primitives)) for (const prim of mesh.primitives) addPrimitive(prim, world);
        }
        if (Array.isArray(node.children)) for (const child of node.children) walk(child, world, depth + 1);
      };

      const scene = scenes.length ? (scenes[Number.isInteger(json.scene) ? json.scene : 0] || scenes[0]) : null;
      const roots = scene && Array.isArray(scene.nodes) ? scene.nodes : [];
      if (roots.length) {
        const identity = canvasM4Identity();
        for (const root of roots) walk(root, identity, 0);
      } else if (nodes.length) {
        const childSet = new Set();
        for (const n of nodes) if (n && Array.isArray(n.children)) for (const c of n.children) childSet.add(c);
        const identity = canvasM4Identity();
        for (let i = 0; i < nodes.length; i++) if (!childSet.has(i)) walk(i, identity, 0);
      } else {
        const identity = canvasM4Identity();
        for (const mesh of meshes) {
          if (mesh && Array.isArray(mesh.primitives)) for (const prim of mesh.primitives) addPrimitive(prim, identity);
        }
      }

      if (!allPos.length || !allIdx.length) throw new Error("模型里没有可渲染的三角形几何");
      // 居中 + 算包围球半径（供相机自适应）
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < allPos.length; i += 3) {
        const x = allPos[i], y = allPos[i + 1], z = allPos[i + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      if (!Number.isFinite(minX) || !Number.isFinite(maxX)) throw new Error("模型顶点坐标无效");
      const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
      let maxR2 = 0;
      const positions = new Float32Array(allPos.length);
      for (let i = 0; i < allPos.length; i += 3) {
        const x = allPos[i] - cx, y = allPos[i + 1] - cy, z = allPos[i + 2] - cz;
        positions[i] = x; positions[i + 1] = y; positions[i + 2] = z;
        const r2 = x * x + y * y + z * z;
        if (r2 > maxR2) maxR2 = r2;
      }
      return {
        positions,
        normals: new Float32Array(allNrm),
        indices: new Uint32Array(allIdx),
        vertexCount: positions.length / 3,
        radius: Math.sqrt(maxR2) > 1e-9 ? Math.sqrt(maxR2) : 1,
      };
    }

    function canvasM4Translate(x, y, z) {
      const m = canvasM4Identity();
      m[12] = x; m[13] = y; m[14] = z;
      return m;
    }
    function canvasM4RotX(a) {
      const c = Math.cos(a), s = Math.sin(a);
      return new Float32Array([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]);
    }
    function canvasM4RotY(a) {
      const c = Math.cos(a), s = Math.sin(a);
      return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]);
    }
    function canvasM4Perspective(fovy, aspect, near, far) {
      const f = 1 / Math.tan(fovy / 2);
      const nf = 1 / (near - far);
      return new Float32Array([
        f / aspect, 0, 0, 0,
        0, f, 0, 0,
        0, 0, (far + near) * nf, -1,
        0, 0, 2 * far * near * nf, 0,
      ]);
    }

    /**
     * 在 <canvas> 上建一个最小 WebGL 视图：双面 Lambert 着色 + orbit 拖动 + 滚轮缩放。
     * 返回 { draw, dispose }；没有 WebGL 时抛 code="no_gl" 的错误。
     */
    function canvasCreateGlView(canvas, geometry) {
      let gl = null;
      try {
        gl = canvas.getContext("webgl", { antialias: true, alpha: true })
          || canvas.getContext("experimental-webgl");
      } catch { gl = null; }
      if (!gl) {
        const e = new Error("WebGL unavailable");
        e.code = "no_gl";
        throw e;
      }
      const compile = (type, src) => {
        const sh = gl.createShader(type);
        if (!sh) throw new Error("无法创建着色器");
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          const info = gl.getShaderInfoLog(sh) || "shader compile failed";
          gl.deleteShader(sh);
          throw new Error(String(info).slice(0, 200));
        }
        return sh;
      };
      const vsSrc = "attribute vec3 aPos;attribute vec3 aNrm;uniform mat4 uMVP;uniform mat3 uNrm;varying vec3 vN;" +
        "void main(){vN=uNrm*aNrm;gl_Position=uMVP*vec4(aPos,1.0);}";
      const fsSrc = "precision mediump float;varying vec3 vN;uniform vec3 uColor;" +
        "void main(){vec3 n=normalize(vN);float d=abs(dot(n,normalize(vec3(0.35,0.65,0.75))));" +
        "float l=0.28+0.72*d;gl_FragColor=vec4(uColor*l,1.0);}";
      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      const program = gl.createProgram();
      if (!program) throw new Error("无法创建 WebGL 程序");
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const info = gl.getProgramInfoLog(program) || "program link failed";
        gl.deleteProgram(program);
        throw new Error(String(info).slice(0, 200));
      }
      const posBuf = gl.createBuffer();
      const nrmBuf = gl.createBuffer();
      const idxBuf = gl.createBuffer();
      let indexData = geometry.indices;
      let indexType = gl.UNSIGNED_INT;
      if (geometry.vertexCount <= 65535) {
        indexData = new Uint16Array(geometry.indices);
        indexType = gl.UNSIGNED_SHORT;
      } else if (!gl.getExtension("OES_element_index_uint")) {
        if (program) gl.deleteProgram(program);
        throw new Error("模型顶点数超出当前 WebGL 的索引上限");
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, geometry.positions, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, nrmBuf);
      gl.bufferData(gl.ARRAY_BUFFER, geometry.normals, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indexData, gl.STATIC_DRAW);
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.clearColor(0, 0, 0, 0);
      const aPos = gl.getAttribLocation(program, "aPos");
      const aNrm = gl.getAttribLocation(program, "aNrm");
      const uMVP = gl.getUniformLocation(program, "uMVP");
      const uNrm = gl.getUniformLocation(program, "uNrm");
      const uColor = gl.getUniformLocation(program, "uColor");
      let yaw = 0.6, pitch = 0.22, zoom = 1;
      let disposed = false;
      let frame = 0;
      let dragging = false;
      let lastX = 0, lastY = 0;

      const draw = () => {
        if (disposed) return;
        const w = Math.max(1, canvas.clientWidth || 320);
        const h = Math.max(1, canvas.clientHeight || 240);
        const dpr = Math.min(2, (typeof devicePixelRatio === "number" && devicePixelRatio) || 1);
        const pw = Math.max(1, Math.round(w * dpr));
        const ph = Math.max(1, Math.round(h * dpr));
        if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
        gl.viewport(0, 0, pw, ph);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        const aspect = pw / ph;
        const fov = 45 * Math.PI / 180;
        const dist = Math.max(0.01, geometry.radius / Math.tan(fov / 2) * 1.3 * zoom);
        const near = Math.max(0.01, dist - geometry.radius * 2.5);
        const far = dist + geometry.radius * 6 + 10;
        const rot = canvasM4Mul(canvasM4RotX(pitch), canvasM4RotY(yaw));
        const mvp = canvasM4Mul(
          canvasM4Mul(canvasM4Perspective(fov, aspect, near, far), canvasM4Translate(0, 0, -dist)),
          rot,
        );
        const nmat = new Float32Array([
          rot[0], rot[1], rot[2],
          rot[4], rot[5], rot[6],
          rot[8], rot[9], rot[10],
        ]);
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, nrmBuf);
        gl.enableVertexAttribArray(aNrm);
        gl.vertexAttribPointer(aNrm, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
        gl.uniformMatrix4fv(uMVP, false, mvp);
        gl.uniformMatrix3fv(uNrm, false, nmat);
        gl.uniform3f(uColor, 0.52, 0.72, 0.94);
        gl.drawElements(gl.TRIANGLES, indexData.length, indexType, 0);
      };
      const scheduleDraw = () => {
        if (disposed || frame) return;
        if (typeof requestAnimationFrame === "function") {
          frame = requestAnimationFrame(() => { frame = 0; draw(); });
        } else {
          frame = setTimeout(() => { frame = 0; draw(); }, 16);
        }
      };
      const onDown = (e) => {
        dragging = true;
        lastX = e.clientX; lastY = e.clientY;
        try { if (typeof canvas.setPointerCapture === "function") canvas.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        if (typeof e.preventDefault === "function") e.preventDefault();
      };
      const onMove = (e) => {
        if (!dragging) return;
        const dx = Number(e.clientX) - lastX;
        const dy = Number(e.clientY) - lastY;
        lastX = Number(e.clientX); lastY = Number(e.clientY);
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
        yaw += dx * 0.008;
        pitch = Math.max(-1.45, Math.min(1.45, pitch + dy * 0.008));
        scheduleDraw();
      };
      const onUp = (e) => {
        dragging = false;
        try { if (typeof canvas.releasePointerCapture === "function" && e && e.pointerId !== undefined) canvas.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      };
      const onWheel = (e) => {
        if (typeof e.preventDefault === "function") e.preventDefault();
        const dir = Number(e.deltaY) > 0 ? 1 : -1;
        zoom = Math.max(0.25, Math.min(6, zoom * (1 + dir * 0.12)));
        scheduleDraw();
      };
      canvas.style.touchAction = "none";
      canvas.addEventListener("pointerdown", onDown);
      canvas.addEventListener("pointermove", onMove);
      canvas.addEventListener("pointerup", onUp);
      canvas.addEventListener("pointercancel", onUp);
      canvas.addEventListener("wheel", onWheel, { passive: false });
      let ro = null;
      const onResize = () => scheduleDraw();
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(onResize);
        ro.observe(canvas);
      } else if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("resize", onResize);
      }
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        if (frame) {
          if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
          else clearTimeout(frame);
          frame = 0;
        }
        try {
          canvas.removeEventListener("pointerdown", onDown);
          canvas.removeEventListener("pointermove", onMove);
          canvas.removeEventListener("pointerup", onUp);
          canvas.removeEventListener("pointercancel", onUp);
          canvas.removeEventListener("wheel", onWheel);
        } catch { /* 忽略 */ }
        if (ro) { try { ro.disconnect(); } catch { /* 忽略 */ } }
        if (typeof window !== "undefined" && window.removeEventListener) window.removeEventListener("resize", onResize);
        try { gl.deleteBuffer(posBuf); gl.deleteBuffer(nrmBuf); gl.deleteBuffer(idxBuf); gl.deleteProgram(program); } catch { /* 忽略 */ }
      };
      return { draw, dispose };
    }

    /** 3D 模型预览弹层：lib 解析成功就 WebGL 渲染；失败/不支持扩展名降级为说明 + 文件名 + 下载链接。 */
    function CanvasModelPreview(props) {
      const media = props && props.media ? props.media : null;
      const onClose = props && typeof props.onClose === "function" ? props.onClose : null;
      const url = canvasImageUrl(media);
      const filename = String((media && media.filename) || "");
      const supported = canvasCanPreviewModel(filename);
      const [state, setState] = useState(supported ? "loading" : "unsupported");
      const [err, setErr] = useState("");
      const canvasRef = useRef(null);
      const viewRef = useRef(null);

      useEffect(() => {
        let alive = true;
        if (!supported) {
          setState("unsupported");
          return undefined;
        }
        setState("loading");
        setErr("");
        const ctrl = typeof AbortController === "function" ? new AbortController() : null;
        (async () => {
          try {
            const r = await fetch(url, {
              credentials: "same-origin",
              ...(ctrl ? { signal: ctrl.signal } : {}),
            });
            if (!r.ok) throw new Error("HTTP " + r.status);
            const buf = await r.arrayBuffer();
            if (!alive) return;
            const geometry = canvasParseGlb(buf);
            if (!alive) return;
            const canvas = canvasRef.current;
            if (!canvas) throw new Error("预览画布不可用");
            const view = canvasCreateGlView(canvas, geometry);
            if (!alive) {
              try { view.dispose(); } catch { /* 忽略 */ }
              return;
            }
            viewRef.current = view;
            view.draw();
            setState("ready");
          } catch (e) {
            if (!alive) return;
            if (e && e.name === "AbortError") return;
            setErr(e && e.code === "no_gl"
              ? tc("media.noGL")
              : String((e && e.message) || e || ""));
            setState("error");
          }
        })();
        return () => {
          alive = false;
          if (ctrl) { try { ctrl.abort(); } catch { /* 忽略 */ } }
          const v = viewRef.current;
          viewRef.current = null;
          if (v) { try { v.dispose(); } catch { /* 忽略 */ } }
        };
      }, [url, supported]);

      useEffect(() => {
        if (state !== "ready" || !viewRef.current) return;
        try { viewRef.current.draw(); } catch { /* 首次绘制失败交由交互重试 */ }
      }, [state]);

      useEffect(() => {
        const onKey = (ev) => {
          if (ev && ev.key === "Escape" && onClose) {
            try { ev.stopPropagation(); } catch { /* 忽略 */ }
            onClose();
          }
        };
        if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("keydown", onKey);
        return () => {
          if (typeof window !== "undefined" && window.removeEventListener) window.removeEventListener("keydown", onKey);
        };
      }, [onClose]);

      const name = filename || tc("media.model3d");
      const errorText = state === "error"
        ? tc("media.parseFail") + (err ? "：" + String(err).slice(0, 180) : "")
        : "";
      return h("div", {
        className: "pbx-lightbox pbx-model-preview",
        "data-model-state": state,
        onClick: (e) => { if (e.target === e.currentTarget && onClose) onClose(); },
      },
        h("div", { className: "pbx-model-card", onClick: (e) => e.stopPropagation() },
          h("div", { className: "pbx-model-head" },
            h("b", { className: "pbx-model-title", title: name }, name),
            h("span", { className: "pbx-hint" }, tc("media.previewTitle")),
            h("div", { className: "pbx-spacer" }),
            h("a", {
              className: "pbx-btn",
              href: url,
              download: filename || "model.glb",
              title: tc("media.download"),
              rel: "noopener",
            }, tc("media.download")),
            h("button", {
              type: "button",
              className: "pbx-model-close",
              title: tc("media.close"),
              "aria-label": tc("media.close"),
              onClick: () => { if (onClose) onClose(); },
            }, "×"),
          ),
          state === "loading" ? h("div", { className: "pbx-model-msg" }, tc("media.loading")) : null,
          state === "unsupported" ? h("div", { className: "pbx-model-msg" }, tc("media.unsupported")) : null,
          state === "error" ? h("div", { className: "pbx-model-msg pbx-err", title: err }, errorText) : null,
          h("canvas", {
            ref: canvasRef,
            className: "pbx-model-canvas",
            "data-model-state": state,
            style: state === "ready" ? undefined : { display: "none" },
          }),
          state === "ready" ? h("div", { className: "pbx-hint pbx-model-hint" }, tc("media.modelHint")) : null,
        ),
      );
    }

    /** 单张媒体图：文件已被清盘 / ComfyUI 离线时显示「图已不在」，不把文件名当 alt 糊出来。 */
    function CanvasMediaImage(props) {
      const [failed, setFailed] = useState(false);
      useEffect(() => { setFailed(false); }, [props.url]);
      if (failed) {
        return h("div", {
          className: "pbx-media-gone",
          title: props.filename || "",
          "data-media-filename": props.filename || "",
        }, tc("media.gone"));
      }
      const imgProps = {
        className: props.variant === "card" ? "pbx-img" : "pbx-img pbx-img-sm",
        src: props.url,
        alt: props.alt,
        title: props.filename,
        onError: () => setFailed(true),
      };
      if (props.variant === "card") {
        return h("a", { className: "pbx-img-link", href: props.url, target: "_blank", rel: "noopener", title: props.filename },
          h("img", imgProps));
      }
      imgProps.onClick = () => { if (props.onOpen) props.onOpen(props.url); };
      return h("img", imgProps);
    }

    /** 混合媒体列表：图片（点击看大图）/ 视频 / 音频 / 3D 模型（点开可关闭的预览弹层）。 */
    function CanvasMediaList(props) {
      const media = props && Array.isArray(props.media)
        ? props.media.filter((m) => canvasIsObj(m) && typeof m.filename === "string" && m.filename)
        : [];
      const variant = props && props.variant === "card" ? "card" : "strip";
      const [big, setBig] = useState("");
      const [model, setModel] = useState(null);
      if (!media.length) return null;
      const wrapCls = variant === "card" ? "pbx-imgs pbx-media-grid" : "pbx-outstrip-imgs pbx-media-grid";
      return h(React.Fragment, null,
        h("div", { className: wrapCls }, ...media.map((m, i) => {
          const kind = canvasMediaKindOfItem(m);
          const url = canvasImageUrl(m);
          const fn = String(m.filename || "");
          const alt = tc("media." + kind) + " · " + fn;
          const key = fn + ":" + i + ":" + kind;
          const tag = h("span", { className: "pbx-media-tag", "data-media-kind": kind }, tc("media." + kind));
          const base = {
            key,
            className: "pbx-media-item pbx-media-" + kind,
            "data-media-kind": kind,
            "data-media-filename": fn,
          };
          if (kind === "image") {
            return h("div", base,
              h(CanvasMediaImage, { url, alt, filename: fn, variant, onOpen: setBig }),
              tag);
          }
          if (kind === "video") {
            return h("div", base,
              h("video", {
                className: "pbx-media-video-el",
                src: url,
                controls: true,
                preload: "metadata",
                playsInline: true,
                title: fn,
                "aria-label": alt,
                "data-media-kind": kind,
                "data-media-filename": fn,
              }),
              h("div", { className: "pbx-media-meta" },
                tag,
                h("span", { className: "pbx-media-name", title: fn }, fn),
                h("a", { className: "pbx-media-dl", href: url, download: fn, title: tc("media.download"), rel: "noopener" }, tc("media.download")),
              ));
          }
          if (kind === "audio") {
            return h("div", base,
              h("audio", {
                className: "pbx-media-audio-el",
                src: url,
                controls: true,
                preload: "metadata",
                title: fn,
                "aria-label": alt,
                "data-media-kind": kind,
                "data-media-filename": fn,
              }),
              h("div", { className: "pbx-media-meta" },
                tag,
                h("span", { className: "pbx-media-name", title: fn }, fn),
                h("a", { className: "pbx-media-dl", href: url, download: fn, title: tc("media.download"), rel: "noopener" }, tc("media.download")),
              ));
          }
          const can = canvasCanPreviewModel(fn);
          return h("div", base,
            h("button", {
              type: "button",
              className: "pbx-media-3d-btn",
              title: can ? tc("media.preview") : tc("media.unsupported"),
              "data-media-kind": "model3d",
              "data-media-filename": fn,
              onClick: () => setModel(m),
            },
              h("span", { className: "pbx-media-3d-ico", "aria-hidden": "true" }, "◈"),
              h("span", { className: "pbx-media-name", title: fn }, fn),
              h("span", { className: "pbx-media-3d-note" }, can ? tc("media.preview") : tc("media.unsupportedShort")),
            ),
            h("div", { className: "pbx-media-meta" },
              tag,
              h("a", { className: "pbx-media-dl", href: url, download: fn, title: tc("media.download"), rel: "noopener" }, tc("media.download")),
            ));
        })),
        big ? h("div", { className: "pbx-lightbox", onClick: () => setBig("") },
          h("img", { className: "pbx-lightbox-img", src: big, alt: tc("output.big"), onClick: (e) => e.stopPropagation() }),
          h("button", { type: "button", className: "pbx-lightbox-x", onClick: () => setBig("") }, "×"),
        ) : null,
        model ? h(CanvasModelPreview, { media: model, onClose: () => setModel(null) }) : null,
      );
    }

    /* —— 全功能画布：底部出图条 —— */

    function CanvasOutputStrip(props) {
      const { queue, label } = props;
      const latest = canvasLatestJob(queue);
      const job = latest ? latest.job : null;
      const pct = job ? canvasProgressPercent(job.progress) : null;
      const statusRaw = latest ? (latest.running ? "running" : String(job.status || "done")) : "";
      const statusKey = ["done", "error", "canceled", "lost", "running", "queued"].indexOf(statusRaw) >= 0 ? statusRaw : "done";
      const media = job ? canvasJobMedia(job) : [];
      if (!job) return null;
      return h("div", { className: "pbx-outstrip" },
        h("div", { className: "pbx-outstrip-head" },
          h("b", { className: "pbx-outstrip-title" }, label),
          h("span", { className: "pbx-tag", "data-kind": job.source === "agent" ? "agent" : "user" }, job.source === "agent" ? tc("queue.agent") : tc("queue.user")),
          h("span", { className: "pbx-tag", "data-kind": statusKey === "done" ? "ok" : (statusKey === "error" ? "err" : "plain") }, tc("output." + statusKey)),
          pct !== null ? h("span", { className: "pbx-hint" }, pct + "%") : null,
          h("div", { className: "pbx-spacer" }),
          media.length ? h("span", { className: "pbx-hint", "data-media-count": String(media.length) }, media.length + " " + tc("output.media")) : null,
        ),
        pct !== null && statusRaw === "running" ? h("div", { className: "pbx-out-bar" },
          h("span", { className: "pbx-out-fill", style: { width: pct + "%" } })) : null,
        job.error ? h("div", { className: "pbx-err", title: String(job.error) }, canvasJobErrorText(job)) : null,
        media.length ? h(CanvasMediaList, { media, variant: "strip" }) : null,
      );
    }

    /* ------------------------------------------------------------ 画布：页面（main slot） */

    function CanvasPage() {
      const [initial] = useState(() => canvasReadPersist());
      const [mode, setMode] = useState(initial.mode);
      const [quick, setQuick] = useState(initial.quick);
      const [graph, setGraph] = useState(initial.graph);
      // 全功能画布底色：auto（跟随主题）/ white（纯白）/ black（纯黑）；持久化在画布标签本地
      const [mono, setMono] = useState(initial.mono || "auto");
      // 窄容器自适应：按画布自身宽度（不是窗口宽度）判断，< 900px 时右侧栏收成浮层抽屉
      const rootRef = useRef(null);
      const [narrow, setNarrow] = useState(false);
      const [sideOpen, setSideOpen] = useState(true);
      const prevNarrowRef = useRef(null);
      useEffect(() => {
        const el = rootRef.current;
        if (!el) return undefined;
        const measure = () => {
          let w = 0;
          try { w = el.getBoundingClientRect ? el.getBoundingClientRect().width : el.clientWidth; } catch { w = 0; }
          if (!w) return;
          const nextNarrow = w < 900;
          setNarrow(nextNarrow);
          if (prevNarrowRef.current === null) {
            prevNarrowRef.current = nextNarrow;
            setSideOpen(!nextNarrow);
          } else if (prevNarrowRef.current !== nextNarrow) {
            prevNarrowRef.current = nextNarrow;
            setSideOpen(!nextNarrow);
          }
        };
        measure();
        let ro = null;
        if (typeof ResizeObserver !== "undefined") {
          ro = new ResizeObserver(measure);
          ro.observe(el);
        }
        window.addEventListener("resize", measure);
        return () => {
          if (ro) ro.disconnect();
          window.removeEventListener("resize", measure);
        };
      }, []);
      // histTick 的值不被读取，仅用于 setState 触发重渲染，让顶栏撤销/重做按钮的 disabled 随历史栈刷新（别当死代码删）
      const [histTick, setHistTick] = useState(0);
      const histRef = useRef({ past: [], future: [] });
      const [tab, setTab] = useState(initial.mode === "full" ? "nodes" : "base");
      const [lastFocused, setLastFocused] = useState("positive");
      const [boot, setBoot] = useState(null);
      const [nsfw, setNsfw] = useState(null);
      const [models, setModels] = useState(null);
      const [modelsLoading, setModelsLoading] = useState(true);
      const [modelsErr, setModelsErr] = useState("");
      const [modelsRefreshing, setModelsRefreshing] = useState(false);
      const [objectInfo, setObjectInfo] = useState(null);
      const [oiLoading, setOiLoading] = useState(false);
      const [oiErr, setOiErr] = useState("");
      const [wfList, setWfList] = useState([]);
      const [wfErr, setWfErr] = useState("");
      const [wfListLoading, setWfListLoading] = useState(false);
      const [wfLoadingId, setWfLoadingId] = useState("");
      const [library, setLibrary] = useState(null);
      const [libLoading, setLibLoading] = useState(true);
      const [libErr, setLibErr] = useState("");
      const [queue, setQueue] = useState(null);
      const [queueErr, setQueueErr] = useState("");
      // 节点中文简介（canvas/boot 返回；全功能画布节点卡片 + 节点库显示）。
      const [nodeDescriptions, setNodeDescriptions] = useState({});
      const [nodeCategories, setNodeCategories] = useState({});
      // 出图库：复用旧画板 /prompt-board/live 的 recent（含画布/旧画板/外部任务出的图）。
      const [assets, setAssets] = useState([]);
      const [assetsLoading, setAssetsLoading] = useState(false);
      const [assetsErr, setAssetsErr] = useState("");
      const [notices, setNotices] = useState([]);
      const [histOpen, setHistOpen] = useState(false);
      const [noticeHistory, setNoticeHistory] = useState(() => {
        try {
          const raw = localStorage.getItem(CANVAS_NOTICE_HISTORY_KEY);
          const arr = raw ? JSON.parse(raw) : [];
          if (!Array.isArray(arr)) return [];
          return arr.filter((x) => x && typeof x.text === "string").slice(-CANVAS_NOTICE_HISTORY_MAX);
        } catch { return []; }
      });
      const [running, setRunning] = useState(false);
      const [canceling, setCanceling] = useState("");
      const [showAllLoras, setShowAllLoras] = useState(false);
      const [fitToken, setFitToken] = useState(0);
      // 载入外部工作流时自增，通知全功能画布清掉旧的连线待命状态
      const [graphEpoch, setGraphEpoch] = useState(0);
      // 快捷画布 · 工作流模式：quick-template 描述的当前工作流（卡片渲染与 runNow 校验用）。
      const [quickTemplate, setQuickTemplate] = useState(null);
      const [quickTplLoading, setQuickTplLoading] = useState(false);

      const mountedRef = useRef(true);
      // 画布提示「悬浮 toast」状态：最多同时 3 条、同文合并计数、按类型自动消失；
      // 不再插在布局流里挤占画布高度。
      const noticesRef = useRef([]);
      const noticeTimersRef = useRef(new Map());
      const rememberNotice = useCallback((kind, text) => {
        setNoticeHistory((prev) => {
          const next = prev.concat([{ kind, text, at: Date.now() }]).slice(-CANVAS_NOTICE_HISTORY_MAX);
          try { localStorage.setItem(CANVAS_NOTICE_HISTORY_KEY, JSON.stringify(next)); } catch { /* 忽略 */ }
          return next;
        });
      }, []);
      const quickRef = useRef(quick);
      quickRef.current = quick;
      const modelsRef = useRef(models);
      modelsRef.current = models;
      const graphRef = useRef(graph);
      graphRef.current = graph;
      const objectInfoRef = useRef(null);
      const oiPromiseRef = useRef(null);
      const runBusyRef = useRef(false);
      const cancelBusyRef = useRef("");
      const wfBusyRef = useRef("");
      const quickTemplateRef = useRef(null);
      const wfDescReqRef = useRef("");
      const quickTplBusyRef = useRef("");
      const addNodeRef = useRef(null);
      const insertedRef = useRef({});
      const schemas = React.useMemo(() => canvasBuildSchemas(objectInfo), [objectInfo]);
      const schemasRef = useRef(schemas);
      schemasRef.current = schemas;
      const comfyUrl = (boot && boot.comfyUrl) || "http://127.0.0.1:8188";
      // 状态条 title：地址 + 版本 + 是否由端口自动发现切过来。
      // 复用旧插件的 comfyAlive（它才会扫端口），画布不自己实现发现逻辑。
      const comfyTitle = comfyUrl
        + (boot && boot.comfyVersion ? " · ComfyUI " + boot.comfyVersion : "")
        + (boot && boot.comfyAuto ? " · " + tc("comfy.auto") : "");
      const comfyUrlRef = useRef(comfyUrl);
      comfyUrlRef.current = comfyUrl;

      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
          for (const tm of noticeTimersRef.current.values()) { try { clearTimeout(tm); } catch { /* 忽略 */ } }
          noticeTimersRef.current.clear();
        };
      }, []);

      const dismissNotice = useCallback((id) => {
        const tm = noticeTimersRef.current.get(id);
        if (tm) { try { clearTimeout(tm); } catch { /* 忽略 */ } noticeTimersRef.current.delete(id); }
        const next = noticesRef.current.filter((n) => n.id !== id);
        noticesRef.current = next;
        setNotices(next);
      }, []);
      const pushNotice = useCallback((kind, text) => {
        const msg = String(text === undefined || text === null ? "" : text).trim();
        if (!msg) return;
        const k = kind || "info";
        rememberNotice(k, msg);
        const ttl = k === "error" ? 15000 : (k === "warn" ? 6000 : 3000);
        const cur = noticesRef.current;
        // 同一句提示（同类型同文案）不重复叠加，只合并计数并重置消失计时
        const dup = cur.find((n) => n.kind === k && n.text === msg);
        if (dup) {
          const oldTm = noticeTimersRef.current.get(dup.id);
          if (oldTm) { try { clearTimeout(oldTm); } catch { /* 忽略 */ } }
          const tm = setTimeout(() => dismissNotice(dup.id), ttl);
          noticeTimersRef.current.set(dup.id, tm);
          const next = cur.filter((n) => n.id !== dup.id).concat([Object.assign({}, dup, { count: (dup.count || 1) + 1 })]);
          noticesRef.current = next;
          setNotices(next);
          return;
        }
        const id = ++canvasNoticeSeq;
        const item = { id, kind: k, text: msg, count: 1 };
        let next = cur.concat([item]);
        // 超过 3 条时优先淘汰最旧的 info/warn；全是 error 时才淘汰最旧的 error
        while (next.length > 3) {
          let idx = next.findIndex((n) => n.kind !== "error");
          if (idx < 0) idx = 0;
          const dropped = next.splice(idx, 1)[0];
          const t = noticeTimersRef.current.get(dropped.id);
          if (t) { try { clearTimeout(t); } catch { /* 忽略 */ } noticeTimersRef.current.delete(dropped.id); }
        }
        noticesRef.current = next;
        setNotices(next);
        const tm = setTimeout(() => dismissNotice(id), ttl);
        noticeTimersRef.current.set(id, tm);
      }, [dismissNotice, rememberNotice]);
      const updateQuick = useCallback((next) => {
        const q = canvasNormalizeQuick(next);
        quickRef.current = q;
        setQuick(q);
      }, []);
      const updateGraph = useCallback((next) => {
        const prev = graphRef.current;
        const g = typeof next === "function" ? next(prev) : next;
        if (!g || g === prev) return;
        // 撤销栈：按「去掉坐标/控件值的结构签名 + 500ms 窗口」合并连续拖动/输入，
        // 一次拖动或一次连续打字只记一条，避免把 20 步栈塞满。
        try {
          const sig = (x) => {
            if (!x || !Array.isArray(x.nodes)) return "";
            return JSON.stringify({
              n: x.nodes.map((n) => [n.id, n.type, n.mode, n.title, n._pbxColor]),
              l: x.links,
            });
          };
          const now = Date.now();
          const h = histRef.current;
          const last = h.past[h.past.length - 1];
          const pSig = sig(prev);
          const gSig = sig(g);
          // 结构变化（增删节点/连线、改模式、改名、改色）一律另起一条历史；
          // 只有位置/控件值这类连续手势才按 500ms 窗口合并。
          if (!last || last.sig !== pSig || gSig !== pSig || now - last.at > 500) {
            h.past.push({ graph: prev, sig: pSig, at: now });
            if (h.past.length > 20) h.past.shift();
          } else last.at = now;
          h.future = [];
          setHistTick((x) => x + 1);
        } catch { /* 历史失败不影响改图 */ }
        graphRef.current = g;
        setGraph(g);
      }, []);

      const applyHistory = useCallback((g) => {
        if (!g) return;
        graphRef.current = g;
        setGraph(g);
        setGraphEpoch((x) => x + 1);
      }, []);
      const undoGraph = useCallback(() => {
        const h = histRef.current;
        const item = h.past.pop();
        if (!item) return;
        h.future.push({ graph: graphRef.current, sig: item.sig, at: Date.now() });
        applyHistory(item.graph);
        setHistTick((x) => x + 1);
        pushNotice("info", tc("fc.undone"));
      }, [applyHistory, pushNotice]);
      const redoGraph = useCallback(() => {
        const h = histRef.current;
        const item = h.future.pop();
        if (!item) return;
        h.past.push({ graph: graphRef.current, sig: item.sig, at: Date.now() });
        applyHistory(item.graph);
        setHistTick((x) => x + 1);
        pushNotice("info", tc("fc.redone"));
      }, [applyHistory, pushNotice]);

      /** 一次节点拖动结束：关掉上一条历史的 500ms 合并窗口，让下一次操作另起一条。 */
      const breakHistoryMerge = useCallback(() => {
        const h = histRef.current;
        const last = h && Array.isArray(h.past) && h.past.length ? h.past[h.past.length - 1] : null;
        if (last) last.at = 0;
      }, []);

      // 撤销/重做快捷键：Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z（输入框与弹层内不拦截）
      useEffect(() => {
        const onKey = (e) => {
          if (!(e && (e.ctrlKey || e.metaKey))) return;
          const k = String(e.key || "").toLowerCase();
          if (k !== "z" && k !== "y") return;
          // 弹层（选图/最近提示/看大图）开着时不抢 Ctrl+Z，避免在浮层里操作却把画布撤了
          try { if (typeof document !== "undefined" && document.querySelector(".pbx-picker, .pbx-hist, .pbx-lightbox")) return; } catch { /* 忽略 */ }
          const t = e.target;
          if (t && typeof t.closest === "function" && t.closest("input,select,textarea,[contenteditable='true']")) return;
          e.preventDefault();
          if (k === "y" || e.shiftKey) redoGraph();
          else undoGraph();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [undoGraph, redoGraph]);

      /* —— 数据加载 —— */

      const applyModelsData = useCallback((d) => {
        const next = {
          families: d && Array.isArray(d.families) ? d.families : [],
          loras: d && Array.isArray(d.loras) ? d.loras : [],
          samplers: d && Array.isArray(d.samplers) ? d.samplers : [],
          schedulers: d && Array.isArray(d.schedulers) ? d.schedulers : [],
          source: d && d.source,
          fetchedAt: d && d.fetchedAt,
          offline: !!(d && d.offline),
          catalogVersion: d && d.catalogVersion,
        };
        modelsRef.current = next;
        setModels(next);
        setModelsErr("");
        setModelsLoading(false);
        setQuick((prev) => {
          const q = canvasSyncQuick(prev, next);
          quickRef.current = q;
          return q;
        });
      }, []);

      const loadModels = useCallback(async (opts) => {
        const o = opts || {};
        if (o.refresh) setModelsRefreshing(true);
        else setModelsLoading(true);
        try {
          const d = await capi("/prompt-board/canvas/models" + (o.refresh ? "?refresh=1" : ""), null, { timeoutMs: 60000 });
          if (!mountedRef.current) return;
          applyModelsData(d);
        } catch (e) {
          if (!mountedRef.current) return;
          setModelsErr(String((e && e.message) || e));
          setModelsLoading(false);
        } finally {
          if (mountedRef.current) setModelsRefreshing(false);
        }
      }, [applyModelsData]);

      const loadWorkflows = useCallback(async () => {
        setWfListLoading(true);
        try {
          const d = await capi("/prompt-board/canvas/workflows", null, { timeoutMs: 30000 });
          if (!mountedRef.current) return;
          setWfList(d && Array.isArray(d.workflows) ? d.workflows : []);
          setWfErr("");
        } catch (e) {
          if (!mountedRef.current) return;
          setWfErr(String((e && e.message) || e));
        } finally {
          if (mountedRef.current) setWfListLoading(false);
        }
      }, []);

      const loadLibrary = useCallback(async () => {
        setLibLoading(true);
        try {
          const d = await capi("/prompt-board/library", null, { timeoutMs: 30000 });
          if (!mountedRef.current) return;
          const lib = d && canvasIsObj(d.library) ? d.library
            : (d && (Array.isArray(d.terms) || Array.isArray(d.groups)) ? d : null);
          setLibrary(lib || { groups: [], terms: [] });
          setLibErr("");
        } catch (e) {
          if (!mountedRef.current) return;
          setLibErr(String((e && e.message) || e));
        } finally {
          if (mountedRef.current) setLibLoading(false);
        }
      }, []);

      /**
       * 出图库：复用旧画板 /prompt-board/live 的 recent，把每个任务的 images 摊平成图列表。
       * 数据源是 ComfyUI history（含画布、旧画板、外部任务），不重复实现出图记录。
       * 每张图带 promptId 去重，附来源/提示词/时间，走 /prompt-board/img 代理显示。
       */
      const loadAssets = useCallback(async () => {
        setAssetsLoading(true);
        try {
          const d = await capi("/prompt-board/live", null, { timeoutMs: 30000 });
          if (!mountedRef.current) return;
          const recent = d && Array.isArray(d.recent) ? d.recent : [];
          const out = [];
          const seen = new Set();
          for (const item of recent) {
            if (!canvasIsObj(item) || !Array.isArray(item.images)) continue;
            const pid = String(item.promptId || "");
            const imgs = item.images.filter((im) => canvasIsObj(im) && im.filename);
            for (const im of imgs) {
              const key = pid + ":" + im.filename + ":" + String(im.subfolder || "");
              if (seen.has(key)) continue;
              seen.add(key);
              out.push({
                key,
                img: im,
                promptId: pid,
                source: String(item.source || ""),
                workflow: String(item.workflow || ""),
                positive: String(item.positive || ""),
                startedAt: Number(item.startedAt) || 0,
              });
            }
          }
          setAssets(out);
          setAssetsErr("");
        } catch (e) {
          if (!mountedRef.current) return;
          setAssetsErr(String((e && e.message) || e));
        } finally {
          if (mountedRef.current) setAssetsLoading(false);
        }
      }, []);

      const ensureObjectInfo = useCallback(() => {
        if (objectInfoRef.current) return Promise.resolve(objectInfoRef.current);
        if (oiPromiseRef.current) return oiPromiseRef.current;
        setOiLoading(true);
        setOiErr("");
        const p = capi("/prompt-board/canvas/object-info", null, { timeoutMs: 90000 }).then((d) => {
          const oi = d && canvasIsObj(d.objectInfo) ? d.objectInfo : null;
          if (!oi) throw new Error(tc("msg.emptyOi"));
          objectInfoRef.current = oi;
          if (mountedRef.current) {
            setObjectInfo(oi);
            setOiLoading(false);
            setOiErr("");
          }
          return oi;
        }).catch((e) => {
          oiPromiseRef.current = null;
          if (mountedRef.current) {
            setOiLoading(false);
            setOiErr(String((e && e.message) || e));
          }
          return null;
        });
        oiPromiseRef.current = p;
        return p;
      }, []);

      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const d = await capi("/prompt-board/canvas/boot", null, { timeoutMs: 30000 });
            if (!alive) return;
            // comfy.url 是宿主探活后的真实地址（可能由端口自动发现切过），
            // 比 comfyUrl（构造时的配置值）更准；两个都缺才退回默认。
            const liveUrl = (d && d.comfy && typeof d.comfy.url === "string" && d.comfy.url)
              || (d && typeof d.comfyUrl === "string" && d.comfyUrl)
              || "http://127.0.0.1:8188";
            // 宿主的 env-probe 结果：版本号用于状态条 title，warnings 转成顶部提示。
            // 它是可选的——探测失败时 d.env 为 null，画布照常工作。
            const env = d && canvasIsObj(d.env) ? d.env : null;
            setBoot({
              comfyUrl: liveUrl,
              comfyOk: !d || d.comfyOk !== false,
              comfyVersion: (d && d.comfy && typeof d.comfy.version === "string") ? d.comfy.version : "",
              comfyAuto: !!(d && d.comfy && d.comfy.auto),
              env,
            });
            if (d && canvasIsObj(d.nsfw)) setNsfw(d.nsfw);
            if (env && Array.isArray(env.hints)) {
              for (const hint of env.hints.slice(0, 6)) {
                if (!hint) continue;
                if (hint.level === "error") pushNotice("error", String(hint.message || ""));
                else if (hint.level === "warn") pushNotice("warn", String(hint.message || ""));
                else if (hint.code === "workflow_meta_missing") pushNotice("info", String(hint.message || ""));
              }
            }
            if (d && canvasIsObj(d.queue)) setQueue(d.queue);
            if (d && canvasIsObj(d.nodeDescriptions)) setNodeDescriptions(d.nodeDescriptions);
            if (d && canvasIsObj(d.nodeCategories)) setNodeCategories(d.nodeCategories);
          } catch (e) {
            if (!alive) return;
            setBoot({ comfyUrl: "http://127.0.0.1:8188", comfyOk: false });
            pushNotice("warn", tc("boot.fail") + String((e && e.message) || e));
          }
          if (!alive) return;
          loadModels();
          loadWorkflows();
          loadLibrary();
          loadAssets();
        })();
        return () => { alive = false; };
      }, [loadModels, loadWorkflows, loadLibrary, loadAssets, pushNotice]);

      // 队列轮询（挂载期间每 1 秒；页面隐藏时跳过；卸载清理定时器与监听）
      useEffect(() => {
        let alive = true;
        let timer = 0;
        const tick = async () => {
          if (typeof document !== "undefined" && document.hidden) return;
          try {
            const d = await capi("/prompt-board/canvas/queue", null, { timeoutMs: 8000 });
            if (!alive || !d) return;
            const snap = canvasIsObj(d.queue) ? d.queue : d;
            if (snap && (snap.running !== undefined || Array.isArray(snap.pending) || Array.isArray(snap.recent))) {
              setQueue(snap);
              setQueueErr("");
            }
          } catch (e) {
            if (alive) setQueueErr(String((e && e.message) || e));
          }
        };
        tick();
        timer = setInterval(tick, 1000);
        const onVis = () => { if (!document.hidden) tick(); };
        if (typeof document !== "undefined" && document.addEventListener) document.addEventListener("visibilitychange", onVis);
        return () => {
          alive = false;
          clearInterval(timer);
          if (typeof document !== "undefined" && document.removeEventListener) document.removeEventListener("visibilitychange", onVis);
        };
      }, []);

      // 切到全功能画布时按需拉 /object_info（失败后不自动重试，可点重试）
      useEffect(() => {
        if (mode === "full" && !objectInfoRef.current && !oiPromiseRef.current && !oiLoading && !oiErr) ensureObjectInfo();
      }, [mode, ensureObjectInfo, oiLoading, oiErr]);

      // 持久化（防抖 400ms；拖动节点时由防抖吸收，不会每帧写 localStorage）
      useEffect(() => {
        const tmr = setTimeout(() => {
          canvasWritePersist({ mode, quickState: quick, graph });
        }, 400);
        return () => clearTimeout(tmr);
      }, [mode, quick, graph]);

      /* —— 快捷画布动作 —— */

      const resetQuickTemplate = useCallback(() => {
        wfDescReqRef.current = "";
        quickTemplateRef.current = null;
        setQuickTemplate(null);
      }, []);

      /**
       * 拉取工作流 quick-template 描述并应用到 quick（选库工作流 / 页面恢复共用）。
       * opts.pick=true：用户主动选择，任何失败都回退内置模板并提示；
       * opts.pick=false：页面恢复，只有「工作流不可用」（404 / 失效 / UI 格式）才清 workflowId 回退内置。
       */
      const loadQuickTemplate = useCallback(async (wid, opts) => {
        const o = opts || {};
        const id = String(wid || "");
        if (!id) return null;
        if (quickTplBusyRef.current === id) return null;
        quickTplBusyRef.current = id;
        wfDescReqRef.current = id;
        setQuickTplLoading(true);
        try {
          const d = await capi("/prompt-board/canvas/quick-template?id=" + encodeURIComponent(id), null, { timeoutMs: 30000 });
          const desc = canvasNormalizeQuickTemplate(d, id);
          if (!mountedRef.current) return desc;
          const cur = quickRef.current;
          if (!cur || cur.workflowId !== id) return desc; // 请求期间已被切走，不覆盖
          quickTemplateRef.current = desc;
          setQuickTemplate(desc);
          setQuick((prev) => {
            if (prev.workflowId !== id) return prev;
            // 用户主动选择：把 values 全量写进 quick；页面恢复：只刷新 descriptor、补缺失槽位
            const q = o.pick ? canvasApplyWorkflowDescriptor(prev, desc) : canvasRefreshWorkflowQuick(prev, desc);
            quickRef.current = q;
            return q;
          });
          // 设计说明（cfg=1、单输出编码器等，level=ok）不再弹告警条；它们仍逐条显示在
          // 快捷面板的告警区。只有真异常 / 未识别告警才弹 warn。
          const wfAlerts = (Array.isArray(desc.warnings) ? desc.warnings : [])
            .filter((x) => classifyWfWarning(x).level !== "ok");
          if (wfAlerts.length) pushNotice("warn", wfAlerts.join("\n"));
          if (o.pick) pushNotice("info", tc("wf.pick.ready") + desc.label);
          return desc;
        } catch (e) {
          if (!mountedRef.current) return null;
          const msg = String((e && e.message) || e);
          const code = String((e && e.code) || "");
          const gone = code === "workflow_not_found" || code === "workflow_file_missing"
            || code === "workflow_disabled" || code === "workflow_ui_format" || (e && e.status === 404);
          const cur = quickRef.current;
          if (!cur || cur.workflowId !== id) return null; // 已切走：静默
          if (o.pick || gone) {
            resetQuickTemplate();
            setQuick((prev) => {
              if (prev.workflowId !== id) return prev;
              const q = canvasResetToBuiltin(prev, modelsRef.current);
              quickRef.current = q;
              return q;
            });
            pushNotice("error", tc(o.pick ? "wf.pick.fail" : "wf.pick.restoreFail") + msg);
          } else {
            wfDescReqRef.current = "";
            pushNotice("error", tc("wf.pick.warn") + msg);
          }
          return null;
        } finally {
          if (quickTplBusyRef.current === id) quickTplBusyRef.current = "";
          // 并发切工作流时旧请求先结束：只要还有新请求在飞就保持 loading 状态
          if (mountedRef.current) setQuickTplLoading(!!quickTplBusyRef.current);
        }
      }, [pushNotice, resetQuickTemplate]);

      const pickWorkflow = useCallback((workflowId) => {
        const wid = String(workflowId || "");
        if (!wid) return;
        const cur = quickRef.current;
        if (cur && cur.workflowId === wid && quickTemplateRef.current && quickTemplateRef.current.id === wid) return;
        resetQuickTemplate();
        setQuick((prev) => {
          const q = Object.assign({}, prev, { workflowId: wid });
          quickRef.current = q;
          return q;
        });
        loadQuickTemplate(wid, { pick: true });
      }, [loadQuickTemplate, resetQuickTemplate]);

      /** 选择内置模板（家族 + 模板）：退出工作流模式并套用模板默认值。 */
      const pickBuiltin = useCallback((famId, tplId) => {
        const m = modelsRef.current;
        const fams = m && Array.isArray(m.families) ? m.families : [];
        const fam = canvasFamilyOf(m, famId)
          || fams.find((f) => f && f.id === (quickRef.current && quickRef.current.family))
          || fams[0] || null;
        resetQuickTemplate();
        setQuick((prev) => {
          if (!fam) {
            const q = canvasClearWorkflow(prev);
            quickRef.current = q;
            return q;
          }
          const tpl = canvasTemplateOf(fam, tplId || "");
          const q0 = canvasApplyTemplate(canvasClearWorkflow(prev), fam, tpl, { sameFamily: false });
          const q1 = Object.assign({}, q0, { loras: canvasFilterLorasForFamily(q0.loras, fam.id, m) });
          quickRef.current = q1;
          return q1;
        });
      }, [resetQuickTemplate]);

      // 页面恢复：localStorage 里已有 workflowId → 模型清单到了以后拉一次 quick-template 刷新 descriptor；
      // 404 / 失效则由 loadQuickTemplate 清掉 workflowId 并提示。
      const wfQuickId = (quick && quick.workflowId) || "";
      useEffect(() => {
        if (!wfQuickId || !models) return;
        if (wfDescReqRef.current === wfQuickId) return;
        if (quickTemplateRef.current && quickTemplateRef.current.id === wfQuickId) return;
        loadQuickTemplate(wfQuickId, { pick: false });
      }, [wfQuickId, models, loadQuickTemplate]);

      const switchMode = useCallback((next) => {
        const md = next === "full" ? "full" : "quick";
        setMode(md);
        setTab(md === "full" ? "nodes" : "base");
      }, []);

      const switchFamily = useCallback((famId) => {
        const m = modelsRef.current;
        const fam = canvasFamilyOf(m, famId);
        if (!fam) return;
        const tpl = canvasTemplateOf(fam, "");
        resetQuickTemplate();
        setQuick((prev) => {
          const q0 = canvasApplyTemplate(canvasClearWorkflow(prev), fam, tpl, { sameFamily: false });
          const q1 = Object.assign({}, q0, { loras: canvasFilterLorasForFamily(q0.loras, famId, m) });
          quickRef.current = q1;
          return q1;
        });
      }, [resetQuickTemplate]);

      const switchTemplate = useCallback((tplId) => {
        const m = modelsRef.current;
        resetQuickTemplate();
        setQuick((prev) => {
          const fam = canvasFamilyOf(m, prev.family);
          if (!fam) return prev;
          const tpl = canvasTemplateOf(fam, tplId);
          const q1 = canvasApplyTemplate(canvasClearWorkflow(prev), fam, tpl, { sameFamily: true });
          quickRef.current = q1;
          return q1;
        });
      }, [resetQuickTemplate]);

      const pickModel = useCallback((famId, modelName) => {
        const m = modelsRef.current;
        const fam = canvasFamilyOf(m, famId);
        if (!fam) return;
        resetQuickTemplate();
        setQuick((prev) => {
          const same = prev.family === fam.id;
          const tpl = canvasTemplateOf(fam, same ? prev.templateId : "");
          let q1 = canvasApplyTemplate(canvasClearWorkflow(prev), fam, tpl, { sameFamily: same });
          q1 = Object.assign({}, q1, { base: { family: fam.id, model: modelName } });
          if (!same) q1 = Object.assign({}, q1, { loras: canvasFilterLorasForFamily(q1.loras, fam.id, m) });
          quickRef.current = q1;
          return q1;
        });
      }, [resetQuickTemplate]);

      const toggleLora = useCallback((name) => {
        if (!name) return;
        setQuick((prev) => {
          const list = Array.isArray(prev.loras) ? prev.loras : [];
          const has = list.some((l) => l.name === name);
          const next = has ? list.filter((l) => l.name !== name) : list.concat([{ name, weight: 1 }]);
          const q1 = Object.assign({}, prev, { loras: next });
          quickRef.current = q1;
          return q1;
        });
      }, []);

      const setLoraWeight = useCallback((name, weight) => {
        setQuick((prev) => {
          const list = (prev.loras || []).map((l) => (l.name === name ? Object.assign({}, l, { weight }) : l));
          const q1 = Object.assign({}, prev, { loras: list });
          quickRef.current = q1;
          return q1;
        });
      }, []);

      const appendTerm = useCallback((term, group) => {
        if (!canvasIsObj(term)) return;
        if ((term.sensitive === true || (group && group.sensitive === true)) && nsfwBlockedOf(nsfw)) {
          pushNotice("warn", tc("lib.sensoff"));
          return;
        }
        const box = lastFocused === "negative" ? "negative" : "positive";
        const text = displayText(term);
        if (!text) return;
        const join = (group && typeof group.join === "string" && group.join) ? group.join : ", ";
        const single = !!(group && group.multi === false) && !isNegativeGroup(group);
        const key = box + ":" + (term.group || (group && group.id) || "_");
        const q = quickRef.current;
        let cur = String((q.prompt && q.prompt[box]) || "");
        if (single && insertedRef.current[key]) {
          const prevText = insertedRef.current[key];
          cur = cur.split(prevText).join("").replace(/,\s*,/g, ",").replace(/^[\s,，]+|[\s,，]+$/g, "");
        }
        cur = cur ? `${cur}${join}${text}` : text;
        if (single) insertedRef.current[key] = text;
        const next = Object.assign({}, q, { prompt: Object.assign({}, q.prompt, { [box]: cur }) });
        quickRef.current = next;
        setQuick(next);
      }, [lastFocused, nsfw, pushNotice]);

      /* —— 运行 / 取消 / 载入工作流 —— */

      const runNow = useCallback(async () => {
        if (runBusyRef.current) return;
        const md = mode;
        const q = quickRef.current;
        const g = graphRef.current;
        const wfIdNow = String((q && q.workflowId) || "");
        const wfDescNow = wfIdNow && quickTemplateRef.current && quickTemplateRef.current.id === wfIdNow ? quickTemplateRef.current : null;
        if (md === "quick") {
          // workflow 模式：只有 supports.prompt 为真才要求正向提示词非空（如 upscale 没有提示词节点也能跑）
          const sup = wfDescNow && canvasIsObj(wfDescNow.supports) ? wfDescNow.supports : null;
          const needPrompt = !sup || sup.prompt !== false;
          const pos = String((q.prompt && q.prompt.positive) || "").trim();
          if (needPrompt && !pos) { pushNotice("error", tc("run.noprompt")); return; }
          // 参考图槽位：descriptor 里列出的槽位都必须有文件
          if (wfIdNow && wfDescNow && Array.isArray(wfDescNow.refs)) {
            const missing = wfDescNow.refs.filter((r) => canvasIsObj(r) && r.nodeId !== undefined && r.nodeId !== null
              && !String((q.refs && q.refs[String(r.nodeId)]) || "").trim());
            if (missing.length) {
              pushNotice("error", tc("wf.run.noref") + "：" + missing.map((r) => "#" + r.nodeId).join("、"));
              return;
            }
          }
        } else if (!g || !Array.isArray(g.nodes) || !g.nodes.length) {
          pushNotice("error", tc("run.emptyGraph"));
          return;
        }
        runBusyRef.current = true;
        setRunning(true);
        try {
          let body;
          if (md === "quick") {
            body = {
              source: "user",
              mode: "quick",
              state: canvasBuildQuickState(q, modelsRef.current),
              label: canvasQuickLabel(q, modelsRef.current, wfDescNow),
            };
          } else {
            const outGraph = canvasBuildUiExport(g, schemasRef.current || {});
            body = {
              source: "user",
              mode: "full",
              graph: outGraph,
              label: tc("run.label.full") + " · " + g.nodes.length + " " + tc("fc.nodes"),
            };
          }
          // 不设超时：/canvas/run 可能要等调度器与 ComfyUI 收下 prompt
          const d = await capi("/prompt-board/canvas/run", { method: "POST", body }, { timeoutMs: 0 });
          if (!mountedRef.current) return;
          if (d && canvasIsObj(d.queue)) setQueue(d.queue);
          if (Array.isArray(d && d.warnings) && d.warnings.length) pushNotice("warn", d.warnings.join("\n"));
          const job = d && d.job;
          pushNotice("info", tc("run.queued") + ([
            job && job.label ? job.label : "",
            job && job.jobId ? "(" + job.jobId + ")" : "",
            job && job.position !== undefined && job.position !== null ? "#" + job.position : "",
          ].filter(Boolean).join(" ")));
        } catch (e) {
          if (mountedRef.current) pushNotice("error", tc("run.failed") + String((e && e.message) || e));
        } finally {
          runBusyRef.current = false;
          if (mountedRef.current) setRunning(false);
        }
      }, [mode, pushNotice]);

      const cancelJob = useCallback(async (jobId) => {
        if (!jobId || cancelBusyRef.current) return;
        cancelBusyRef.current = String(jobId);
        setCanceling(String(jobId));
        try {
          const d = await capi("/prompt-board/canvas/cancel", { method: "POST", body: { jobId } }, { timeoutMs: 30000 });
          if (!mountedRef.current) return;
          if (d && canvasIsObj(d.queue)) setQueue(d.queue);
          pushNotice("info", tc("cancel.ok"));
        } catch (e) {
          if (mountedRef.current) pushNotice("error", tc("cancel.fail") + String((e && e.message) || e));
        } finally {
          cancelBusyRef.current = "";
          if (mountedRef.current) setCanceling("");
        }
      }, [pushNotice]);

      const loadWorkflow = useCallback(async (wf) => {
        if (!wf || wf.id === undefined || wf.id === null || wf.id === "" || wfBusyRef.current) return;
        const wid = String(wf.id);
        wfBusyRef.current = wid;
        setWfLoadingId(wid);
        try {
          let oi = objectInfoRef.current;
          if (!oi) oi = await ensureObjectInfo();
          const oiMissing = !oi;
          const schemasNow = oi ? canvasBuildSchemas(oi) : (schemasRef.current || {});
          const d = await capi(`/prompt-board/canvas/workflow?id=${encodeURIComponent(wid)}`, null, { timeoutMs: 90000 });
          const w = d && canvasIsObj(d.workflow) ? d.workflow : null;
          if (!w) throw new Error(tc("msg.wfmissing"));
          const data = w.data;
          let next = null;
          if (canvasIsUiGraph(data)) next = canvasImportUi(data, schemasNow);
          else if (canvasIsApiPrompt(data)) next = canvasApiToGraph(data, schemasNow);
          if (!next) throw new Error(tc("fc.unrecognized"));
          // 载入工作流是一次整体替换，也记入撤销栈（绕过 updateGraph 的 loadWorkflow 需手动记）
          try {
            histRef.current.past.push({ graph: graphRef.current, sig: "", at: Date.now() });
            if (histRef.current.past.length > 20) histRef.current.past.shift();
            histRef.current.future = [];
            setHistTick((x) => x + 1);
          } catch { /* 忽略 */ }
          setGraph(next);
          graphRef.current = next;
          setGraphEpoch((x) => x + 1);
          setMode("full");
          setTab("workflows");
          setFitToken((x) => x + 1);
          pushNotice(oiMissing ? "warn" : "info",
            (oiMissing ? tc("msg.oiUnavailable") : "") + tc("msg.wfloaded") + (w.name || wf.name || wid));
        } catch (e) {
          pushNotice("error", String((e && e.message) || e));
        } finally {
          wfBusyRef.current = "";
          if (mountedRef.current) setWfLoadingId("");
        }
      }, [ensureObjectInfo, pushNotice]);

      const openComfy = useCallback(() => {
        const url = comfyUrlRef.current || "http://127.0.0.1:8188";
        try {
          const w = window.open(url, "_blank", "noopener");
          if (!w) pushNotice("warn", tc("comfy.openFail"));
        } catch {
          pushNotice("warn", tc("comfy.openFail"));
        }
      }, [pushNotice]);

      const clearNoticeHistory = useCallback(() => {
        setNoticeHistory([]);
        try { localStorage.removeItem(CANVAS_NOTICE_HISTORY_KEY); } catch { /* 忽略 */ }
      }, []);
      const copyNoticeHistory = useCallback(() => {
        const text = canvasNoticeHistoryText(noticeHistory);
        try {
          if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(
              () => pushNotice("info", tc("recent.copied")),
              () => pushNotice("warn", tc("recent.copyFail")),
            );
            return;
          }
        } catch { /* 走下面的失败提示 */ }
        pushNotice("warn", tc("recent.copyFail"));
      }, [noticeHistory, pushNotice]);
      const exportNoticeHistory = useCallback(() => {
        if (!noticeHistory.length) return;
        if (!canvasDownloadText(canvasNoticeHistoryText(noticeHistory), `pb-canvas-notices-${Date.now()}.txt`, "text/plain;charset=utf-8")) {
          pushNotice("error", tc("fc.downloadFail"));
          return;
        }
        pushNotice("info", tc("recent.exported"));
      }, [noticeHistory, pushNotice]);
      useEffect(() => {
        if (!histOpen) return undefined;
        const onDown = (e) => {
          const t = e && e.target;
          if (t && t.closest && t.closest(".pbx-hist-wrap")) return;
          setHistOpen(false);
        };
        document.addEventListener("pointerdown", onDown, true);
        return () => document.removeEventListener("pointerdown", onDown, true);
      }, [histOpen]);

      /* —— 渲染 —— */

      const runningJob = queue && canvasIsObj(queue.running) ? queue.running : null;
      const histBad = noticeHistory.filter((x) => x && (x.kind === "error" || x.kind === "warn")).length;
      const comfyOk = boot ? boot.comfyOk !== false : null;
      const curTpl = canvasCurrentTemplate(models, quick);
      const negSupported = !curTpl || curTpl.negativeSupport !== false;

      let sideContent = null;
      if (tab === "base") {
        sideContent = h(CanvasBasePanel, {
          models, modelsErr, modelsLoading, modelsRefreshing, quick,
          onPickModel: pickModel,
          onSwitchFamily: switchFamily,
          onSwitchTemplate: switchTemplate,
          onRefresh: () => loadModels({ refresh: true }),
        });
      } else if (tab === "lora") {
        sideContent = h(CanvasLoraPanel, {
          models, quick, showAll: showAllLoras, setShowAll: setShowAllLoras,
          onToggle: toggleLora, onSetWeight: setLoraWeight,
        });
      } else if (tab === "library") {
        sideContent = h(CanvasLibraryPanel, {
          library, libLoading, libErr, lastFocused, setLastFocused,
          onAppend: appendTerm, onReload: loadLibrary, nsfw,
        });
      } else if (tab === "nodes") {
        sideContent = h(CanvasNodesPanel, {
          schemas, oiLoading, oiErr, nodeDescriptions, nodeCategories,
          onRetry: () => ensureObjectInfo(),
          onAdd: (type) => {
            const fn = addNodeRef.current;
            if (typeof fn === "function") fn(type);
            else pushNotice("warn", tc("msg.plzFull"));
          },
        });
      } else if (tab === "workflows") {
        sideContent = h(CanvasWorkflowsPanel, {
          wfList, wfErr, wfListLoading, wfLoadingId,
          onLoad: loadWorkflow, onReload: loadWorkflows,
        });
      } else if (tab === "assets") {
        sideContent = h(CanvasAssetsPanel, {
          assets, assetsLoading, assetsErr, onReload: loadAssets,
          onUseAsRef: async (a) => {
            const img = a && a.img;
            const filename = img && img.filename;
            if (mode !== "full" || !filename) { pushNotice("warn", tc("assets.needFull")); return; }
            const g = graphRef.current || graph;
            const nodes = g && Array.isArray(g.nodes) ? g.nodes : [];
            const target = nodes.find((n) => n && n.type === "LoadImage");
            if (!target) { pushNotice("warn", tc("assets.needFull")); return; }
            pushNotice("info", tc("assets.refImporting") + filename);
            try {
              // output/temp 图必须先导入 ComfyUI input 目录，LoadImage 才认；直接写 output 文件名提交必被拒
              const name = await canvasImportOutputRef(img);
              updateGraph((prev) => Object.assign({}, prev, {
                nodes: (prev.nodes || []).map((n) => (n.id === target.id
                  ? Object.assign({}, n, {
                      widgets_values_named: Object.assign({}, canvasIsObj(n.widgets_values_named) ? n.widgets_values_named : {}, { image: name }),
                    })
                  : n)),
              }));
              pushNotice("info", tc("assets.refSet") + name);
            } catch (e) {
              pushNotice("error", tc("assets.refFail") + String((e && e.message) || e));
            }
          },
        });
      }

      return h("div", {
        className: "pbx-root",
        ref: rootRef,
        "data-narrow": narrow ? "1" : "0",
        "data-side": sideOpen ? "open" : "closed",
      },
        h("div", { className: "pbx-top" },
          h("div", { className: "pbx-title" }, tc("title")),
          h("div", { className: "pbx-modes" },
            h("button", { type: "button", className: "pbx-seg", "data-on": mode === "quick" ? "1" : "0", onClick: () => switchMode("quick") }, tc("mode.quick")),
            h("button", { type: "button", className: "pbx-seg", "data-on": mode === "full" ? "1" : "0", onClick: () => switchMode("full") }, tc("mode.full")),
          ),
          h("button", {
            type: "button",
            className: "pbx-btn",
            "data-pbx-side-toggle": "1",
            "data-on": sideOpen ? "1" : "0",
            title: tc("side.toggleTitle"),
            "aria-expanded": sideOpen ? "true" : "false",
            onClick: () => setSideOpen((v) => !v),
          }, tc("side.toggle")),
          h("div", { className: "pbx-vsep" }),
          h("button", { type: "button", className: "pbx-btn", title: tc("fc.undo"), disabled: !histRef.current.past.length, onClick: undoGraph }, "↶"),
          h("button", { type: "button", className: "pbx-btn", title: tc("fc.redo"), disabled: !histRef.current.future.length, onClick: redoGraph }, "↷"),
          h("div", { className: "pbx-hist-wrap" },
            h("button", {
              type: "button",
              className: "pbx-btn pbx-hist-btn",
              title: tc("recent.title"),
              "data-on": histOpen ? "1" : "0",
              onClick: () => setHistOpen((v) => !v),
            },
              tc("recent.title"),
              histBad ? h("span", { className: "pbx-hist-badge", title: tc("recent.title") }, String(histBad)) : null,
            ),
            histOpen ? h("div", { className: "pbx-hist", role: "dialog", "aria-label": tc("recent.title") },
              h("div", { className: "pbx-hist-head" },
                h("b", null, tc("recent.title")),
                h("div", { className: "pbx-spacer" }),
                h("button", { type: "button", className: "pbx-mini-btn", disabled: !noticeHistory.length, onClick: exportNoticeHistory, title: tc("recent.export") }, tc("recent.export")),
                h("button", { type: "button", className: "pbx-mini-btn", disabled: !noticeHistory.length, onClick: copyNoticeHistory, title: tc("recent.copy") }, tc("recent.copy")),
                h("button", { type: "button", className: "pbx-mini-btn", disabled: !noticeHistory.length, onClick: clearNoticeHistory, title: tc("recent.clear") }, tc("recent.clear")),
                h("button", { type: "button", className: "pbx-mini-btn", title: tc("recent.close"), onClick: () => setHistOpen(false) }, "×"),
              ),
              noticeHistory.length ? h("div", { className: "pbx-hist-list" }, ...noticeHistory.slice().reverse().map((it, i) => {
                let tm = "";
                try { tm = new Date(it.at).toLocaleTimeString("zh-CN", { hour12: false }); } catch { tm = ""; }
                const k = it.kind || "info";
                return h("div", { key: it.at + ":" + i, className: "pbx-hist-item", "data-kind": k },
                  h("div", { className: "pbx-hist-meta" },
                    h("span", { className: "pbx-tag", "data-kind": k === "error" ? "err" : (k === "warn" ? "warn" : "plain") }, k),
                    h("span", { className: "pbx-hint" }, tm),
                  ),
                  h("div", { className: "pbx-hist-text" }, it.text),
                );
              })) : h("div", { className: "pbx-hint" }, tc("recent.empty")),
            ) : null,
          ),
          h("div", { className: "pbx-spacer" }),
          h("span", { className: "pbx-status", title: comfyTitle },
            h("span", { className: "pbx-dot", "data-on": comfyOk === true ? "1" : "0" }),
            comfyOk === null ? tc("comfy.checking") : (comfyOk ? tc("comfy.ok") : tc("comfy.offline")),
          ),
          h("button", { type: "button", className: "pbx-btn", title: comfyTitle, onClick: openComfy }, tc("open.comfy")),
          h("button", {
            type: "button",
            className: "pbx-btn",
            "data-variant": "primary",
            disabled: running,
            title: mode === "full" ? tc("run.label.full") : tc("mode.quick"),
            onClick: runNow,
          }, running ? tc("running") : "▶ " + tc("run")),
          h("button", {
            type: "button",
            className: "pbx-btn",
            "data-variant": "danger",
            disabled: !runningJob || (!!runningJob.jobId && canceling === runningJob.jobId),
            title: tc("stop"),
            onClick: () => { if (runningJob && runningJob.jobId) cancelJob(runningJob.jobId); },
          }, "■ " + tc("stop")),
        ),
        h("div", { className: "pbx-body" },
          h("div", { className: "pbx-main" },
            mode === "quick"
              ? h(CanvasQuick, {
                  quick, models, modelsErr, modelsLoading, negSupported, lastFocused, setLastFocused, onChange: updateQuick, queue, library, nsfw,
                  quickTemplate, quickTemplateLoading: quickTplLoading, wfList, wfListLoading, wfErr, onReloadWorkflows: loadWorkflows,
                  onPickWorkflow: pickWorkflow, onPickBuiltin: pickBuiltin, onNotice: pushNotice,
                  onOpenLoRAs: () => setTab("lora"),
                  onRefreshModels: () => loadModels({ refresh: true }),
                  onSwitchFamily: switchFamily,
                  onSwitchTemplate: switchTemplate,
                  onPickModel: pickModel,
                  onSetLoraWeight: setLoraWeight,
                  onRemoveLora: toggleLora,
                })
              : h(CanvasFull, {
                  graph, onGraphChange: updateGraph, schemas, ensureObjectInfo, onNotice: pushNotice,
                  initialViewport: initial.viewport, fitToken, graphEpoch, onGestureEnd: breakHistoryMerge, addNodeRef, queue,
                  nodeDescriptions, nodeCategories, starterFamily: (quick && quick.family) || "",
                  mono,
                  onMonoChange: (next) => {
                    const v = next === "white" || next === "black" ? next : "auto";
                    setMono(v);
                    canvasWritePersist({ mono: v });
                  },
                }),
            // 提示条浮在主区底部居中：不压顶栏/右侧栏/不挤布局；自动消失，点一下也能立即关掉
            notices.length ? h("div", { className: "pbx-notices" }, ...notices.map((n) => h("div", {
              key: n.id,
              className: "pbx-notice",
              "data-kind": n.kind,
              role: "status",
              title: tc("warn.dismiss"),
              onClick: () => dismissNotice(n.id),
            },
              h("span", { className: "pbx-notice-text" }, n.text),
              n.count > 1 ? h("span", { className: "pbx-notice-count" }, "×" + n.count) : null,
              h("button", {
                type: "button",
                className: "pbx-notice-x",
                title: tc("warn.dismiss"),
                "aria-label": tc("warn.dismiss"),
                onClick: (e) => { e.stopPropagation(); dismissNotice(n.id); },
              }, "×"),
            ))) : null,
          ),
          narrow && sideOpen ? h("div", {
            className: "pbx-side-backdrop",
            "aria-hidden": "true",
            onClick: () => setSideOpen(false),
          }) : null,
          h(CanvasSide, { mode, tab, setTab, onClose: () => setSideOpen(false) }, sideContent),
        ),
        h(CanvasQueueBar, { queue, queueErr, canceling, onCancel: cancelJob }),
      );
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

      // —— 画布（Canvas）追加注册：新 locale、新样式、左侧栏入口 + main 页面 ——
      ctx.effect(() => ctx.locale.register(CANVAS_NS, { zh: CANVAS_ZH, en: CANVAS_EN }), "prompt-board:canvas-locale");
      tc = ctx.locale.bind(CANVAS_NS);

      const canvasStyleTag = document.createElement("style");
      canvasStyleTag.setAttribute("data-dsh-prompt-board-canvas", "1");
      canvasStyleTag.textContent = CANVAS_CSS;
      document.head.append(canvasStyleTag);
      ctx.effect(() => () => canvasStyleTag.remove(), "prompt-board:canvas-styles");

      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          {
            name: "sidebar.panellist",
            id: "prompt-board-canvas",
            order: 2,
            label: () => tc("nav"),
            locale: CANVAS_NS,
          },
          (owner = {}) => h(CanvasNavIcon, { size: owner && owner.size != null ? owner.size : 16 }),
        ),
      );
      ctx.slots.inject("main", () =>
        ctx.slots.register(
          { name: "main", key: "prompt-board-canvas", locale: CANVAS_NS },
          CanvasPage,
        ),
      );
    }

    return { inject: ["slots", "locale"], apply };
  },
});
