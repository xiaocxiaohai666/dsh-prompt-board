#!/usr/bin/env node
/**
 * 画布新功能边界自检（离线 / 确定性 / 不依赖本机具体路径）。
 *
 * 覆盖本轮四个新功能的「关键契约」：
 *   1. JSON 工作流拖放导入（dataTransfer.files + .json 后缀白名单 + 大小上限）
 *   2. 出图库 → 资产工作栏（筛选 / 用作参考图）
 *   3. 节点简介 + LoRA 简介数据（data/canvas-descriptions.json）
 *   4. 空白画布一键载入可运行启动工作流并点击运行
 *
 * 只做 JSON 数据检查 + 源码文本正则检查，不执行浏览器代码、不联网、不连 ComfyUI。
 * 用法：node scripts/check-canvas-features.mjs
 * 退出码：0 = 无 FAIL；1 = 至少一项 FAIL（WARN 不影响退出码）。
 *
 * 功能可能尚未落地：文件缺失 / 代码缺失一律记 FAIL 并给出清晰提示，
 * 实现完成后重跑本脚本即可验证。WARN 项（如 package.json files）不阻塞退出码。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..");
const DATA_DIR = join(PLUGIN_DIR, "data");
const DESC_PATH = join(DATA_DIR, "canvas-descriptions.json");
const CATALOG_PATH = join(DATA_DIR, "canvas-catalog.json");
const CLIENT_PATH = join(PLUGIN_DIR, "client.js");
const PKG_PATH = join(PLUGIN_DIR, "package.json");

let total = 0;
let failed = 0;
let warned = 0;

/** 记一条硬检查：用 node:assert 判定，失败转 FAIL 并计数。 */
function check(name, cond, extra = "") {
  total += 1;
  try {
    assert.ok(cond, extra);
    console.log("PASS", name);
  } catch (e) {
    failed += 1;
    console.log("FAIL", name, extra || e.message);
  }
}

/** 记一条软检查：失败只 WARN，不进 failed、不影响退出码。 */
function warnCheck(name, cond, extra = "") {
  total += 1;
  try {
    assert.ok(cond, extra);
    console.log("PASS", name);
  } catch (e) {
    warned += 1;
    console.log("WARN", name, extra || e.message);
  }
}

function readText(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}
function readJson(path) {
  const t = readText(path);
  if (t == null) return null;
  try { return JSON.parse(t); } catch { return null; }
}

const hasChinese = (s) => typeof s === "string" && /[\u4e00-\u9fff]/.test(s);
const countChars = (s) => [...String(s)].length;
const baseName = (s) => String(s).split(/[\\/]/).pop();
/** 键名大小写不敏感地取条目，容忍 nodes 用 kSampler / ksampler 之类的写法。 */
function pickEntry(obj, key) {
  if (!obj || typeof obj !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  const lower = key.toLowerCase();
  const found = Object.keys(obj).find((k) => k.toLowerCase() === lower);
  return found ? obj[found] : undefined;
}

const MISSING_DESC = "前置缺失：data/canvas-descriptions.json 不存在或不可解析（feat-descriptions agent 尚未落地）；实现完成后重跑本脚本";
const MISSING_CLIENT = "前置缺失：client.js 读不到，静态契约无法校验";

// 只读一次快照，避免并发实现时前后读到不同版本。
const descText = readText(DESC_PATH);
const desc = descText == null ? null : (() => { try { return JSON.parse(descText); } catch { return null; } })();
const catalog = readJson(CATALOG_PATH);
const clientText = readText(CLIENT_PATH);
const pkg = readJson(PKG_PATH);

/** 依赖 desc 的检查：desc 缺失时统一打成 FAIL + 清晰提示。 */
function descCheck(name, cond, extra = "") {
  if (desc == null) check(name, false, MISSING_DESC);
  else check(name, cond, extra);
}
/** 依赖 client.js 的检查：读不到时统一打成 FAIL + 清晰提示。 */
function staticCheck(name, re, extra = "") {
  if (clientText == null) check(name, false, MISSING_CLIENT);
  else check(name, re.test(clientText), extra || `期望正则 ${re}`);
}

/* ==================== A. 数据文件契约 ==================== */
console.log("[A] 数据文件契约 data/canvas-descriptions.json");

check("A1 canvas-descriptions.json 存在且可读", descText !== null,
  "缺少 data/canvas-descriptions.json —— feat-descriptions agent 尚未写入");
check("A2 canvas-descriptions.json 可 JSON.parse", desc !== null,
  descText === null ? MISSING_DESC : "文件存在但不是合法 JSON");
descCheck("A3 顶层含 version / nodes / loras 字段",
  !!desc && "version" in desc && "nodes" in desc && "loras" in desc,
  `实际字段=${desc ? Object.keys(desc).join(",") : "n/a"}`);

const REQUIRED_NODES = ["KSampler", "CLIPTextEncode", "CheckpointLoaderSimple", "LoadImage"];
for (const node of REQUIRED_NODES) {
  descCheck(`A4 nodes.${node} 中文简介非空`, hasChinese(pickEntry(desc?.nodes, node)),
    `实际值=${JSON.stringify(pickEntry(desc?.nodes, node) ?? null)}`);
}

// 从 catalog.loraGroups 拼出文件名清单；比 basename，容忍 descriptions.loras 带 folder 前缀。
const catalogLoras = [];
if (catalog && Array.isArray(catalog.loraGroups)) {
  for (const g of catalog.loraGroups) {
    if (g && Array.isArray(g.loras)) for (const n of g.loras) catalogLoras.push(String(n));
  }
}
check("A5 canvas-catalog.json 可读且 loraGroups 非空", catalogLoras.length > 0,
  `loraGroups 拼出 ${catalogLoras.length} 个 LoRA 文件名`);

const loraKeys = new Set(Object.keys(desc?.loras || {}).map(baseName));
let covered = 0;
for (const n of catalogLoras) if (loraKeys.has(baseName(n))) covered += 1;
const coverage = catalogLoras.length ? covered / catalogLoras.length : 0;
descCheck("A6 descriptions.loras 覆盖 catalog ≥ 80%", coverage >= 0.8,
  `covered=${covered}/${catalogLoras.length} (${(coverage * 100).toFixed(1)}%)`);

const offenders = [];
if (desc) {
  for (const [bucket, obj] of [["nodes", desc.nodes], ["loras", desc.loras]]) {
    if (!obj || typeof obj !== "object") continue;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== "string") offenders.push(`${bucket}.${k}:非字符串`);
      else if (countChars(v) > 40) offenders.push(`${bucket}.${k}:${countChars(v)}字`);
    }
  }
}
descCheck("A7 每条简介为字符串且 ≤ 40 字", offenders.length === 0,
  offenders.slice(0, 6).join("; ") || "");

warnCheck("A8 package.json files 含 data/canvas-descriptions.json",
  Array.isArray(pkg?.files) && pkg.files.includes("data/canvas-descriptions.json"),
  "lead 尚未把 data/canvas-descriptions.json 加入 files，发布包会漏带；由 lead 补");

// 全量中文简介：1039 个节点（ComfyUI 0.43.0 /object_info）每个都要有中文简介。
const nodeEntries = desc && desc.nodes && typeof desc.nodes === "object" ? Object.entries(desc.nodes) : [];
const nonChineseNodes = nodeEntries.filter(([, v]) => !hasChinese(v)).map(([k]) => k);
descCheck("A9 nodes 全量覆盖且每条都是中文（≥1000 个节点）",
  nodeEntries.length >= 1000 && nonChineseNodes.length === 0,
  `count=${nodeEntries.length} nonChinese=${nonChineseNodes.slice(0, 5).join(",") || "无"}`);

const catEntries = desc && desc.categories && typeof desc.categories === "object" ? Object.entries(desc.categories) : [];
const nonChineseCats = catEntries.filter(([, v]) => !hasChinese(v)).map(([k]) => k);
descCheck("A10 categories 分类中文标签齐全且全中文（≥200 个分类）",
  catEntries.length >= 200 && nonChineseCats.length === 0,
  `count=${catEntries.length} nonChinese=${nonChineseCats.slice(0, 5).join(",") || "无"}`);

/* ==================== B. 源码静态契约 ==================== */
console.log("[B] client.js 静态契约（只读文本，不执行浏览器代码）");

const RE_DRAG_FILES = /dataTransfer\??\.files/i;
const RE_JSON_SUFFIX = /\.json\b/i;
const RE_USE_AS_REF = /onUseAsRef|useAsRef|assets\.useRef|用作参考|参考图/i;
const RE_ASSETS_FILTER = /assets?Filter|filterAssets|assets\.filter|assets[\s\S]{0,120}(filter|筛选)|(filter|筛选)[\s\S]{0,120}assets?/i;
// 注意：不能用裸「一键」——client.js 里「唯一键」会误命中。
const RE_STARTER = /一键(载入|运行|启动|开始|跑)|空白画布|onQuickStart|quickStart|startWorkflow|starterWorkflow|loadStarter|startRun|runStarter|blankCanvas|loadTemplate|载入(启动|示例)工作流/i;
const RE_OBJECT_INFO = /object_info/i;
const RE_DESC = /description/i;

staticCheck("B1a 拖放读取 dataTransfer.files", RE_DRAG_FILES);
staticCheck("B1b .json 后缀白名单", RE_JSON_SUFFIX);
staticCheck("B2a 资产工作栏「用作参考图」入口", RE_USE_AS_REF);
staticCheck("B2b 资产工作栏筛选逻辑", RE_ASSETS_FILTER);
staticCheck("B3 一键载入启动工作流并运行", RE_STARTER);
staticCheck("B4a 节点库读 object_info", RE_OBJECT_INFO);
staticCheck("B4b 节点简介从 description 字段渲染", RE_DESC);
staticCheck("B4c 节点简介中文兜底（词典→中文分类→通用中文）", /canvasNodeDescText/);
staticCheck("B4d 节点分类显示走中文标签", /nodeCategories/);
// —— 画布参考图来源（对齐旧画板：姿势库 / 对话里的图 / ComfyUI 已有） ——
staticCheck("B6a 姿势库列表路由 /prompt-board/poses", /\/prompt-board\/poses\?/);
staticCheck("B6b 姿势缩略图路由 /prompt-board/pose-img", /\/prompt-board\/pose-img\?size=thumb/);
staticCheck("B6c 对话图片列表路由 /prompt-board/attachments", /\/prompt-board\/attachments\?limit=40/);
staticCheck("B6d 对话图片缩略图路由 /prompt-board/attachment-img", /\/prompt-board\/attachment-img\?sha=/);
staticCheck("B6e 三来源页签文案（姿势库 / 对话里的图 / ComfyUI 已有）",
  /"ref\.src\.pose"[\s\S]{0,160}"ref\.src\.attach"[\s\S]{0,160}"ref\.src\.comfy"/);
staticCheck("B6f 槽位角色判据照抄旧画板（mask 优先，中文角色名齐全）",
  /function canvasRefRole[\s\S]{0,900}遮罩图[\s\S]{0,600}姿势图[\s\S]{0,120}原图[\s\S]{0,60}参考图/);
staticCheck("B6g 姿势/附件点选走 ref-import（source pose / attachment）",
  /chooseImport\(\{\s*source:\s*"pose"[\s\S]{0,2500}chooseImport\(\{\s*source:\s*"attachment"/);
staticCheck("B6g2 画布导入复用 /prompt-board/ref-import（120s 超时）",
  /canvasImportRef[\s\S]{0,160}\/prompt-board\/ref-import[\s\S]{0,160}timeoutMs:\s*120000/);
check("B6h 快捷画布与全功能画布共用来源选择器",
  clientText != null && (clientText.match(/h\(CanvasRefSourcePicker/g) || []).length >= 2,
  "期望两处都渲染 CanvasRefSourcePicker");
// —— 节点库按分类分组（不再截断前 80 个） ——
check("B7a 节点库去掉「前 80 个」截断",
  clientText != null && !/matched\.slice\(0,\s*80\)/.test(clientText) && !/"nodes\.shown"/.test(clientText),
  "CanvasNodesPanel 仍残留 80 个截断或 nodes.shown 提示");
staticCheck("B7b 节点库按分类分组渲染（pbx-node-group + 分组内容容器）", /pbx-node-group-wrap[\s\S]{0,1200}pbx-node-group-items/);
staticCheck("B7c 节点库分类可折叠（expanded 状态 + 全部展开/收起）",
  /const \[expanded, setExpanded\] = useState\(\{\}\)[\s\S]{0,9000}expandAll[\s\S]{0,1500}collapseAll/);
staticCheck("B7d 搜索时自动展开命中分类", /isSearch\s*\|\|\s*expanded\[g\.key\]\s*===\s*true/);
// —— 连线手感：端口命中区放大 + 点击连线 + 连线中高亮输入端口 ——
staticCheck("B8a 端口命中区放大（.pbx-port::before 热区）", /\.pbx-port::before\{[^}]*inset:-6px[^}]*\}/);
staticCheck("B8b 点击输入圆点完成连线（clickInputPort 调 completeLinkRef）",
  /clickInputPort[\s\S]{0,700}completeLinkRef\.current\(p,/);
staticCheck("B8b2 CanvasNodeCard 接线 onInClick: clickInputPort", /onInClick:\s*clickInputPort/);
staticCheck("B8c 连线中给画布标记 data-linking", /"data-linking":\s*pending\s*\?\s*"1"\s*:\s*"0"/);
staticCheck("B8c2 连线中高亮输入圆点（CSS data-linking）", /\.pbx-canvas\[data-linking="1"\]\s+\.pbx-port-in-row\s+\.pbx-port/);
staticCheck("B8d 输入/输出圆点有中文操作提示（fc.dropIn / fc.dragOut / fc.inClickHint）",
  /"fc\.dropIn"[\s\S]{0,300}"fc\.inClickHint"/);
// —— 拖动/删线手感：整卡可拖（控件与端口除外）、连线热区放大且按下即删 ——
staticCheck("B9a 整个节点卡片可拖动（除控件/端口外），标题栏不再单独绑定",
  /className:\s*"pbx-node"[\s\S]{0,700}onPointerDown:\s*\(e\)\s*=>\s*\{[\s\S]{0,500}closest\("button,input,select,textarea,a,option,\[contenteditable='true'\],\[data-pbx-port\],\[data-pbx-in\]"\)[\s\S]{0,200}onHeadDown\(node, e\)/);
staticCheck("B9b 节点标题栏只保留样式（不再单独 onPointerDown 启动拖动）", /className:\s*"pbx-node-head"\s*\}/);
staticCheck("B9c 连线热区用非缩放描边加宽（18px 屏幕像素）",
  /\.pbx-link-hit\{[^}]*stroke-width:18[^}]*vector-effect:non-scaling-stroke/);
staticCheck("B9d 点击连线在 pointerdown 即删除（避免被画布拖动吃掉点击）",
  /className:\s*"pbx-link-hit"[\s\S]{0,300}onPointerDown:\s*\(e\)\s*=>\s*\{[\s\S]{0,400}removeLink\(lid\)/);
// —— 提示信息：悬浮不挤占布局 + 自动消失 + 同类合并 ——
staticCheck("B10a 提示条改为绝对定位浮层（不再挤占画布高度）",
  /\.pbx-notices\{position:absolute;/);
staticCheck("B10b 提示条最多 3 条并带计时器自动消失",
  /noticesRef = useRef\(\[\]\)[\s\S]{0,600}noticeTimersRef[\s\S]{0,9000}while\s*\(next\.length\s*>\s*3\)/);
staticCheck("B10c 同一句提示合并计数（find(kind+text) → count+1）",
  /find\(\(n\)\s*=>\s*n\.kind === k && n\.text === msg\)[\s\S]{0,800}count:\s*\(dup\.count \|\| 1\) \+ 1/);
staticCheck("B10d 提示渲染显示重复次数（pbx-notice-count）", /pbx-notice-count/);
staticCheck("B10e 提示条锚在画布主区底部居中（不受顶栏/右侧栏影响）",
  /\.pbx-notices\{position:absolute;left:50%;bottom:14px;transform:translateX\(-50%\)/);
staticCheck("B10e2 .pbx-main 作为定位容器", /\.pbx-main\{position:relative;/);
check("B10f 不再有手动关闭叉按钮；点提示本体可关，主要自动消失",
  clientText != null && /\.pbx-notice-x\{[^}]*width:24px;height:24px[^}]*font-size:18px/.test(clientText) && /onClick:\s*\(\)\s*=>\s*dismissNotice\(n\.id\)/.test(clientText),
  "提示条关闭叉应为 24px/18px，且提示本体仍可点击关闭、自动消失保留");
// —— 乱连报错：类型不匹配细节 / 循环连接拦截 / 连线中按类型高亮 ——
staticCheck("B11a 类型不匹配报错带源/目标节点端口与类型（含提示文案）",
  /tc\("fc\.typeMismatch"\)[\s\S]{0,400}\$\{srcNode\.type\}\.\$\{outName\}[\s\S]{0,300}\$\{dstNode\.type\}\.\$\{target\.name\}[\s\S]{0,200}fc\.typeMismatchHint/);
staticCheck("B11b 循环连接拦截（canvasWouldCreateCycle 定义 + 调用 + fc.cycle）",
  /function canvasWouldCreateCycle\(graph, fromId, toId\)/);
staticCheck("B11b2 加连线前检查是否成环并报 fc.cycle",
  /if \(canvasWouldCreateCycle\(g, p\.fromId, target\.nodeId\)\)\s*\{[\s\S]{0,200}fc\.cycle/);
staticCheck("B11c 连线中按目标类型标记兼容/不兼容输入（data-link ok/bad）",
  /const compat = !linkType \? "" : \(canvasTypesCompatible\(linkType, canvasResolveInputType\(node, s\.name, schema\)\) \? "ok" : "bad"\)[\s\S]{0,1200}"data-link": compat/);
staticCheck("B11d 兼容输入高亮、不兼容输入变淡的 CSS", /\.pbx-canvas\[data-linking="1"\] \.pbx-port-in-row \.pbx-port\[data-link="ok"\][\s\S]{0,500}\[data-link="bad"\]/);
staticCheck("B11e 待命提示带当前连线类型", /`\[\$\{pending\.type \|\| "\*"\}\] ` \+ tc\("fc\.pending"\)/);
// —— 2026-12-20 错误处理审计补齐项 ——
(function () {
  const src = clientText || "";
  const start = src.indexOf("const CANVAS_ERR_TEXT");
  const end = src.indexOf("};", start);
  const blk = start >= 0 && end > start ? src.slice(start, end) : "";
  const keys = [...blk.matchAll(/^\s{6}([a-z0-9_]+):\s*\[/gm)].map((m) => m[1]);
  const seen = new Set(); const dup = [];
  for (const k of keys) { if (seen.has(k)) dup.push(k); seen.add(k); }
  check("B12a CANVAS_ERR_TEXT 无重复 key（workflow_ui_format 只留一条）", keys.length > 20 && dup.length === 0, dup.join(", "));
})();
staticCheck("B12b 快捷画布工作流列表加载失败显示错误+重试（不再伪装成空库）", /wfErr && !wfListLoading[\s\S]{0,400}wf\.pick\.loadErr[\s\S]{0,400}onReloadWorkflows/);
staticCheck("B12c 错误码占位值空缺时回退后端 error 原文", /const missing = needed\.some\(\(n\) => !vars\[n\]\)[\s\S]{0,500}d\.error \|\| d\.detail/);
staticCheck("B12d 网络失败中文化（CANVAS_ERR_TEXT.network）", /network:\s*\[\s*"连不上宿主/);
staticCheck("B12d2 capi 网络失败用 msg.network", /new Error\(aborted \? tc\("msg\.timeout"\) : tc\("msg\.network"\)\)/);
staticCheck("B12e 队列 errorCode 映射中文（canvasJobErrorText）", /function canvasJobErrorText[\s\S]{0,900}CANVAS_ERR_TEXT\[code\]/);
staticCheck("B12f env 的 warn 与 workflow_meta_missing 提示不再被丢弃", /hint\.level === "warn"[\s\S]{0,200}workflow_meta_missing/);
staticCheck("B12g 载入外部工作流自增 graphEpoch", /setGraph\(next\);[\s\S]{0,300}setGraphEpoch\(\(x\) => x \+ 1\)/);
staticCheck("B12g3 graphEpoch 与 onGestureEnd 传给 CanvasFull", /graphEpoch, onGestureEnd: breakHistoryMerge, addNodeRef/);
staticCheck("B12g2 CanvasFull 收到 graphEpoch 时清掉待命", /useEffect\(\(\) => \{\s*if \(pendingRef\.current\) \{[\s\S]{0,250}pendingRef\.current = null;[\s\S]{0,700}\}, \[graphEpoch, win\]\)/);
staticCheck("B12h 输入行文字也接到 clickInputPort，且输入行不触发节点拖动", /"data-pbx-in": key,[\s\S]{0,400}onClick: \(e\) => \{ e\.stopPropagation\(\); if \(typeof onInClick === "function"\) onInClick\(node, s\.name\); \}/);
staticCheck("B12i sticky 待命保留 pointermove 跟随鼠标", /if \(stickyKept\)[\s\S]{0,200}addEventListener\("pointermove", win\.move\)/);
staticCheck("B12j 点击画布外取消待命连线", /onDocDown = \(e\) => \{[\s\S]{0,400}pbx-canvas, \.pbx-notice[\s\S]{0,600}document\.addEventListener\("pointerdown", onDocDown, true\)/);
staticCheck("B12k 拖线落空/落在输出圆点有中文提示（fc.dropOut）", /arr\[0\] === "out"[\s\S]{0,120}fc\.dropOut/);
staticCheck("B12l 出图库用作参考图先导入 input（canvasImportOutputRef + upload）",
  /async function canvasImportOutputRef[\s\S]{0,900}canvasImportRef\(\{ source: "upload", dataUrl \}\)/);
staticCheck("B12m 拖 JSON 在 dragover 兼容 types=Files 保护模式", /types\.indexOf\("Files"\) >= 0\) isFileDrag = true/);
// —— P0 补齐：最近提示持久入口 / 类型大小写对齐 / 静默收口 / 未知节点提示 ——
staticCheck("B13a1 最近提示常量 + 从 localStorage 恢复（跨标签页/关标签仍保留）", /localStorage\.getItem\(CANVAS_NOTICE_HISTORY_KEY\)/);
staticCheck("B13a2 每次 pushNotice 写入历史", /rememberNotice\(k, msg\)/);
staticCheck("B13a3 顶栏「最近提示」按钮与弹层（pbx-hist-wrap）", /className: "pbx-hist-wrap"/);
staticCheck("B13b1 最近提示支持复制全部/清空", /copyNoticeHistory[\s\S]{0,1600}clearNoticeHistory/);
staticCheck("B13b2 最近提示点画布外关闭", /closest\("\.pbx-hist-wrap"\)/);
staticCheck("B13b3 最近提示可导出记录文件（TXT）", /exportNoticeHistory[\s\S]{0,500}canvasDownloadText\(canvasNoticeHistoryText\(noticeHistory\)/);
staticCheck("B13c 类型比较转小写，与 ComfyUI 前端对齐", /String\(a \|\| "\*"\)\.toLowerCase\(\)\.split\(","\)[\s\S]{0,200}String\(b \|\| "\*"\)\.toLowerCase\(\)\.split\(","\)/);
staticCheck("B13d1 canvasResolveInputType 定义", /function canvasResolveInputType\(dstNode, name, schema\)/);
staticCheck("B13d2 连线判定用 canvasResolveInputType", /const inType = canvasResolveInputType\(dstNode, target\.name, dstSchema\)/);
staticCheck("B13d3 连线中高亮用 canvasResolveInputType", /canvasTypesCompatible\(linkType, canvasResolveInputType\(node, s\.name, schema\)\)/);
staticCheck("B13e1 导出 UI 下载失败报错", /if \(!canvasDownloadJson\(out,[\s\S]{0,200}fc\.downloadFail/);
staticCheck("B13e2 导出 API 无结果与下载失败分别报错", /fc\.noApiResult[\s\S]{0,500}fc\.downloadFail/);
staticCheck("B13e3 打开 ComfyUI 被拦截给 warn", /tc\("comfy\.openFail"\)/);
staticCheck("B13f1 源节点被删记下 pendingGoneRef", /pendingGoneRef\.current = true/);
staticCheck("B13f2 源节点被删后点输入口报 fc.srcDeleted", /pendingGoneRef\.current \? tc\("fc\.srcDeleted"\) : tc\("fc\.inClickHint"\)/);
staticCheck("B13g 未知节点类型连线成功后给 warn（fc.linkUnknownType）",
  /if \(!\(schemasRef\.current && schemasRef\.current\[srcNode\.type\]\) \|\| !dstSchema\)[\s\S]{0,200}fc\.linkUnknownType/);
// —— P1：未连线控件行可当连线落点（拖/点 → 自动转输入口） ——
staticCheck("B14a 控件行落点解析（data-pbx-widget → widget 目标）", /const wEl = el\.closest\("\[data-pbx-widget\]"\)[\s\S]{0,400}arrW\[0\] === "widget"/);
staticCheck("B14b 控件行带 data-pbx-widget/data-link 且点击可完成连线",
  /"data-pbx-widget": JSON\.stringify\(\["widget", node\.id, w\.name\]\)[\s\S]{0,900}onClick: \(e\) => \{[\s\S]{0,500}onInClick\(node, w\.name\)/);
staticCheck("B14c 连线待命中点控件行不触发节点拖动", /if \(linkType && t && typeof t\.closest === "function" && t\.closest\("\[data-pbx-widget\]"\)\) return;/);
staticCheck("B14d 连线中控件行兼容高亮/不兼容变淡 CSS", /\.pbx-canvas\[data-linking="1"\] \.pbx-wrow\[data-link="ok"\]/);
// —— 清空画布 + 非 JSON 拖入明确报错 ——
staticCheck("B15a 全功能工具栏有「清空画布」按钮", /onClick: clearCanvas \}, tc\("fc\.clear"\)/);
(function () {
  const src = clientText || "";
  const b = src.indexOf("const clearCanvas = useCallback");
  const e = b >= 0 ? src.indexOf("}, []);", b) : -1;
  const blk = b >= 0 && e > b ? src.slice(b, e) : "";
  const req = [
    ["确认取消提前返回", /if \(!ok\) return;/],
    ["待命源节点标记复位", /pendingGoneRef\.current = false;/],
    ["重复拖入签名复位", /lastDropSigRef\.current = ""/],
    ["清 pending", /pendingRef\.current = null;[\s\S]{0,160}setPending\(null\)/],
    ["detach 窗口监听", /detachWinRef\.current\(\)/],
    ["节点/连线序号归零", /last_node_id: 0,[\s\S]{0,100}last_link_id: 0/],
    ["视图复位", /setFitSeq\(\(x\) => x \+ 1\)/],
    ["成功提示", /fc\.cleared/],
    ["启动工作流在途时不抢", /busyRef\.current === "starter"[\s\S]{0,140}fc\.clearBusy/],
  ];
  const miss = req.filter(([, re]) => !re.test(blk)).map(([n]) => n);
  check("B15b 清空画布回调行为点齐全（确认/待命/计数/视图/提示/在途保护）", blk.length > 200 && miss.length === 0, miss.join(", "));
})();
check("B15c1 有 .json 时调用 handleJsonDrop 并 return",
  /if \(json\) \{[\s\S]{0,160}handleJsonDrop\(json\);[\s\S]{0,220}return;/.test(clientText || ""),
  "onDrop 缺少 JSON 分支");
check("B15c2 无 .json 时给 notJson 提示且带文件名",
  /tc\("drag\.json\.notJson"\) \+ \(ignored\.length \? "：" \+ namesHint\(ignored\) : ""\)/.test(clientText || ""),
  "非 JSON 文件未被提示或未带文件名");
check("B15c3 文件分支先 preventDefault 再分流",
  /const ignored = \[\][\s\S]{0,700}e\.preventDefault\(\);[\s\S]{0,320}if \(json\)/.test(clientText || ""),
  "e.preventDefault 不在分流前");
check("B15c4 混合/多文件其余给 ignored 提示",
  /tc\("drag\.json\.ignored"\) \+ namesHint\(ignored\)/.test(clientText || ""),
  "其余被忽略文件未提示");
// —— 批量新功能：撤销/重做 / 节点模式 / 改名改色 / 多标签隔离 / 提示跨会话 ——
staticCheck("B16a1 撤销/重做历史栈声明", /const histRef = useRef\(\{ past: \[\], future: \[\] \}\)/);
staticCheck("B16a2 历史记录带结构签名+时间，20 步上限", /h\.past\.push\(\{ graph: prev, sig: pSig, at: now \}\)[\s\S]{0,300}h\.past\.length > 20\) h\.past\.shift\(\)/);
staticCheck("B16a3 结构变化强制另起历史（模式/标题/颜色/增删连线不被 500ms 合并吞掉）", /const gSig = sig\(g\);[\s\S]{0,400}gSig !== pSig \|\| now - last\.at > 500/);
staticCheck("B16a4a1 CanvasFull 节点拖动结束调 onGestureEnd", /if \(d\.kind === "node" && typeof onGestureEnd === "function"\) onGestureEnd\(\);/);
staticCheck("B16a4a2 CanvasPage 把 breakHistoryMerge 传给 CanvasFull", /graphEpoch, onGestureEnd: breakHistoryMerge, addNodeRef/);
staticCheck("B16a4b breakHistoryMerge 关掉合并窗口（last.at = 0）", /const breakHistoryMerge = useCallback[\s\S]{0,300}if \(last\) last\.at = 0;/);
staticCheck("B16a5 撤销/载入时清理拖拽态与 RAF", /const d = dragRef\.current;[\s\S]{0,200}win\.caf\(d\.raf\)[\s\S]{0,200}setDragKind\(""\)[\s\S]{0,80}\}, \[graphEpoch, win\]\)/);
staticCheck("B16b 撤销/重做按钮在顶栏（disabled 随历史栈）",
  /onClick: undoGraph \}, "↶"\)[\s\S]{0,300}onClick: redoGraph \}, "↷"\)/);
staticCheck("B16c1 撤销/重做快捷键绑定 window keydown", /window\.addEventListener\("keydown", onKey\)/);
staticCheck("B16c2 快捷键在输入框内不拦截", /closest\("input,select,textarea,\[contenteditable='true'\]"\)\)/);
staticCheck("B16c3 Ctrl+Y / Shift+Z 作为重做", /if \(k === "y" \|\| e\.shiftKey\) redoGraph\(\);[\s\S]{0,80}else undoGraph\(\);/);
staticCheck("B16c4 弹层开着时不抢 Ctrl+Z（.pbx-picker/.pbx-hist/.pbx-lightbox）", /querySelector\("\.pbx-picker, \.pbx-hist, \.pbx-lightbox"\)/);
staticCheck("B16d 节点执行模式循环 0→2→4→0（Host 按 mode 2/4 处理）",
  /const toggleNodeMode = useCallback[\s\S]{0,700}const nextMode = n\.mode === 0 \|\| n\.mode === undefined \? 2 : \(n\.mode === 2 \? 4 : 0\)/);
staticCheck("B16e 节点卡片有模式切换按钮 + data-mode 样式", /"data-mode": node\.mode === 2 \|\| node\.mode === 4 \? String\(node\.mode\) : "0"/);
staticCheck("B16f1 改名回调只写 node.title", /const renameNode = useCallback[\s\S]{0,900}title \? \{ title \} :/);
staticCheck("B16f2 改色回调只写 node._pbxColor", /const cycleNodeColor = useCallback[\s\S]{0,900}_pbxColor: next/);
staticCheck("B16f3 颜色随画布状态持久化（normalizeGraph 回读 _pbxColor 且白名单校验）", /\/\^#\[0-9a-fA-F\]\{6\}\$\/\.test\(n\._pbxColor\)\) node\._pbxColor = n\._pbxColor/);
staticCheck("B16f4 改名是卡片内联输入（不依赖 window.prompt；Enter 确认 / Esc 取消 / 失焦提交）",
  /pbx-node-title-input[\s\S]{0,1200}e\.key === "Enter"[\s\S]{0,400}e\.key === "Escape"[\s\S]{0,400}onBlur: \(\) => finishRename\(\)/);
check("B16f5 改名不再调用 window.prompt（双击标题进入内联编辑）",
  clientText != null && !/window\.prompt\(/.test(clientText) && /const beginRename = \(e\) => \{/.test(clientText) && /onDoubleClick: beginRename/.test(clientText),
  "仍残留 window.prompt( 调用或缺少双击入口");
staticCheck("B16f6 标题栏有 ✎ 改名按钮（不依赖双击的点击路径）", /className: "pbx-node-tool pbx-node-rename"[\s\S]{0,400}beginRename\(e\)/);
staticCheck("B16g 多标签隔离：sessionStorage tab id + localStorage 按 tab 存画布",
  /sessionStorage\.getItem\("pb\.canvas\.tab\.v1"\)[\s\S]{0,700}const CANVAS_PREF_KEY = "pb\.canvas\.v1\." \+ CANVAS_TAB_ID/);
staticCheck("B16g2 旧全局 key 迁移后删除，避免清空后新标签复活旧图", /setItem\(CANVAS_PREF_KEY, JSON\.stringify\(old\)\)[\s\S]{0,200}removeItem\("pb\.canvas\.v1"\)/);
staticCheck("B16h 最近提示跨会话（localStorage 恢复+写入+清空）", /localStorage\.getItem\(CANVAS_NOTICE_HISTORY_KEY\)[\s\S]{0,3000}localStorage\.setItem\(CANVAS_NOTICE_HISTORY_KEY/);

// —— 视频 / 音频 / 3D 输出预览（手写 GLB 解析 + WebGL，无外部库） ——
staticCheck("B18a 任务媒体归一化 canvasJobMedia（优先 job.media，兼容旧 job.images）",
  /function canvasJobMedia\(job\)[\s\S]{0,1400}job\.media[\s\S]{0,600}job\.images/);
staticCheck("B18b 视频元素 <video controls preload=\"metadata\" playsinline>",
  /h\("video",\s*\{[\s\S]{0,300}controls:\s*true[\s\S]{0,200}preload:\s*"metadata"[\s\S]{0,200}playsInline:\s*true/);
staticCheck("B18c 音频元素 <audio controls preload=\"metadata\">",
  /h\("audio",\s*\{[\s\S]{0,260}controls:\s*true[\s\S]{0,200}preload:\s*"metadata"/);
staticCheck("B18d1 3D 模型解析函数 canvasParseGlb（GLB magic/JSON+BIN 块）",
  /function canvasParseGlb\(arrayBuffer\)[\s\S]{0,800}0x46546c67/);
check("B18d2 GLB 支持 node.matrix / TRS 节点变换",
  /node\.matrix/.test(clientText || "") && /function canvasM4FromTRS\(/.test(clientText || "")
    && /function canvasParseGlb[\s\S]{0,20000}node\.matrix/.test(clientText || ""),
  "缺少 node.matrix 或 TRS 变换");
check("B18d3 无法线时算法线（面法线）+ 双面渲染（关闭 CULL_FACE、abs 光照）",
  /gl\.disable\(gl\.CULL_FACE\)/.test(clientText || "")
    && /abs\(dot\(n/.test(clientText || "")
    && /面法线/.test(clientText || ""),
  "缺少面法线兜底或双面渲染");
check("B18d4 3D 用原生 WebGL 渲染（getContext(\"webgl\") + 顶点/片元着色器）",
  /getContext\("webgl"/.test(clientText || "")
    && /gl\.createShader\(type\)/.test(clientText || "")
    && /gl\.VERTEX_SHADER/.test(clientText || "")
    && /gl\.FRAGMENT_SHADER/.test(clientText || ""),
  "WebGL 渲染链路不完整");
check("B18d5 3D 预览手势：pointer 拖动旋转 + wheel 缩放",
  /yaw \+= dx \* 0\.008/.test(clientText || "")
    && /canvas\.addEventListener\("pointermove", onMove\)/.test(clientText || "")
    && /canvas\.addEventListener\("wheel", onWheel, \{ passive: false \}\)/.test(clientText || ""),
  "缺少 orbit 拖动或滚轮缩放");
check("B18e 3D 预览弹层可关闭（关闭按钮 + Esc + 遮罩点击）",
  /function CanvasModelPreview[\s\S]{0,12000}pbx-model-close[\s\S]{0,600}onClose/.test(clientText || "")
    && /ev\.key === "Escape"/.test(clientText || ""),
  "3D 预览缺少关闭入口");
check("B18f 3D 解析失败/不支持扩展名优雅降级（media.unsupported / media.parseFail / 下载链接）",
  /function CanvasModelPreview[\s\S]{0,16000}tc\("media\.unsupported"\)/.test(clientText || "")
    && /function CanvasModelPreview[\s\S]{0,16000}tc\("media\.parseFail"\)/.test(clientText || "")
    && /download: filename \|\| "model\.glb"/.test(clientText || ""),
  "3D 降级路径不完整");
check("B18g 媒体 URL 统一走 /prompt-board/img（canvasImageUrl）且带类型标签/data-media-kind",
  /function CanvasMediaList[\s\S]{0,2200}canvasImageUrl\(m\)/.test(clientText || "")
    && /"data-media-kind": kind/.test(clientText || ""),
  "媒体 URL 或类型标签缺失");
check("B18h 无外部 CDN/第三方 3D 库引用",
  clientText != null
    && !/https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(clientText)
    && !/cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|three\.module|three\.min\.js|aframe/i.test(clientText),
  "client.js 出现了外部 CDN/第三方库地址");
check("B18i 出图条数量统计改用 output.media，output.imgs 文案不再说「图」",
  clientText != null
    && /media\.length \+ " " \+ tc\("output\.media"\)/.test(clientText)
    && !/\["output\.imgs",\s*"[^"]*图/.test(clientText),
  "数量文案仍说「图」或未改用 output.media");
(function () {
  const src = clientText || "";
  const keys = [
    "output.media", "media.image", "media.video", "media.audio", "media.model3d",
    "media.preview", "media.close", "media.download", "media.loading", "media.parseFail",
    "media.unsupported", "media.noGL",
  ];
  for (const key of keys) {
    const re = new RegExp(`\\["${key.replace(/\./g, "\\.")}",\\s*"([^"]*)"(?:,\\s*"([^"]*)")?\\]`);
    const m = src.match(re);
    const zh = m ? m[1] : "";
    const en = m && m[2] ? m[2] : "";
    check(`B18i i18n ${key} 中英双语齐全`, !!m && hasChinese(zh) && /[A-Za-z]/.test(en), `zh=${zh} en=${en}`);
  }
})();
// —— B19 子图可视化展开（识别 / 按钮 / 展开算法 / 逐层嵌套 / 环防护 / i18n） ——
const b19Req = (pairs) => {
  const miss = pairs.filter(([, re]) => !re.test(clientText || "")).map(([n]) => n);
  return miss;
};
staticCheck("B19a 从 graph.definitions.subgraphs 识别子图（schema 为 null 也能认）", /function canvasSubgraphDefs\(graph\)[\s\S]{0,500}definitions\.subgraphs/);
{
  const miss = b19Req([
    ["卡片接 subgraphDef", /subgraphDef: sgDef/],
    ["卡片接 onExpandSubgraph", /onExpandSubgraph: expandSubgraph/],
    ["节点带 data-subgraph", /"data-subgraph": sgDef \? "1" : "0"/],
    ["卡片显示子图名/类型", /pbx-subgraph-badge[\s\S]{0,300}sgName/],
    ["展开按钮带 data-pbx-expand", /"data-pbx-expand": node\.id/],
  ]);
  check("B19b 节点卡片按子图显示名称/类型 + 展开按钮（data-pbx-expand + onExpandSubgraph）", clientText != null && miss.length === 0, miss.join(", "));
}
{
  const miss = b19Req([
    ["展开函数", /function canvasExpandSubgraphNode\(graph, instanceId, schemas\)/],
    ["id 加实例前缀", /id: idStr \+ "\/" \+ rawId/],
    ["linkId 复用 canvasNextLinkId", /canvasNextLinkId\(graph\)/],
    ["更新 last_node_id/last_link_id", /last_node_id:[\s\S]{0,400}last_link_id:/],
    ["重建两端引用", /function sgRebuildRefs\(nodes, links\)/],
  ]);
  check("B19c 展开算法：id 加实例前缀、内部 link 重写、linkId 复用 canvasNextLinkId、节点/连线序号更新", clientText != null && miss.length === 0, miss.join(", "));
}
{
  const miss = b19Req([
    ["resolveInternal", /const resolveInternal = \(fromRaw, slot, seen\) =>/],
    ["Primitive", /type === "PrimitiveNode"/],
    ["Reroute", /type === "Reroute"/],
    ["mode 4 旁路", /if \(mode === 4\) \{/],
    ["返回画布节点引用", /return \{ kind: "ref", nodeId: node\.id/],
    ["resolveSource 处理 -10", /if \(r\.kind === "slot"\) return parentSourceForSlot\(r\.slot\)/],
    ["parentSourceForSlot", /const parentSourceForSlot = \(slot\) =>/],
    ["输出映射走 resolveSource", /outMaps\[idx\] = resolveSource\(l\.from, l\.slot, new Set\(\)\)/],
    ["widget 字面量写入", /sgSetLiteral\(target, tIn\.name, src\.value\)/],
  ]);
  check("B19d 子图输出按 resolveOrigin 等价逻辑追溯 Reroute/Primitive/mode 2/mode 4/嵌套实例，-10 接到父层来源、widget 字面量写入内部控件", clientText != null && miss.length === 0, miss.join(", "));
}
{
  const miss = b19Req([
    ["chain 标记", /_pbxSubgraph\.chain/],
    ["newChain.includes(ntype)", /newChain\.includes\(ntype\)/],
    ["cycle 错误码", /code: "cycle"/],
    ["展开全部函数", /function canvasExpandAllSubgraphs\(graph, schemas\)/],
  ]);
  check("B19e 嵌套子图逐层展开 + 环防护（_pbxSubgraph.chain + newChain + cycle 错误码）", clientText != null && miss.length === 0, miss.join(", "));
}
staticCheck("B19f 展开空/无效定义给中文文案错误码（不破坏画布）",
  /!Array\.isArray\(sg\.nodes\) \|\| !sg\.nodes\.length\) return \{ ok: false, code: "empty" \}/);
{
  const miss = b19Req([
    ["单节点展开一步 onGraphChange", /const expandSubgraph = useCallback[\s\S]{0,900}onGraphChangeRef\.current\(\(\) => res\.graph\)/],
    ["工具栏展开全部按钮", /"data-pbx-action": "expand-all-subgraphs"/],
  ]);
  check("B19g 单节点展开走一步 onGraphChange（Ctrl+Z 可回退）；工具栏有展开全部子图按钮", clientText != null && miss.length === 0, miss.join(", "));
}
staticCheck("B19h 展开标记 _pbxSubgraph 在 canvasNormalizeGraph 回读白名单里保留",
  /canvasIsObj\(n\._pbxSubgraph\)[\s\S]{0,400}node\._pbxSubgraph = \{/);
check("B19i 子图相关 i18n 中英 key 齐全", ["fc.subgraph", "fc.expandSubgraph", "fc.expandAll", "fc.subgraphCycle", "fc.subgraphEmpty", "fc.subgraphMissing", "fc.subgraphExpanded"]
  .every((k) => new RegExp(`\\["${k.replace(/\./g, "\\.")}", "[^"]*[\\u4e00-\\u9fff][^"]*", "[^"]+"\\]`).test(clientText || "")),
  "缺少中英双语 key");
check("B19j 子图展开不引入 window.prompt", clientText != null && !/window\.prompt\(/.test(clientText), "残留 window.prompt(");

// —— 框选 / 多选节点（CanvasFull） ——
staticCheck("B17a 框选状态与虚线选框渲染（boxSel + .pbx-box-select）",
  /const \[boxSel, setBoxSel\] = useState\(null\)/);
staticCheck("B17a2 选框按画布坐标随视图层缩放平移（1px 屏幕描边）",
  /className: "pbx-box-select"[\s\S]{0,400}borderWidth: \(1 \/ \(view\.s \|\| 1\)\) \+ "px"/);
staticCheck("B17a3 选框虚线样式且不拦鼠标事件", /\.pbx-box-select\{[^}]*pointer-events:none[^}]*border:1px dashed/);
staticCheck("B17b 框选判定=节点矩形与框相交即选中（不要求完全包含）",
  /const boxSelectIds = useCallback\(\(rect\) => \{[\s\S]{0,1200}if \(x1 <= rect\.x2 && x2 >= rect\.x1 && y1 <= rect\.y2 && y2 >= rect\.y1\) ids\.add\(String\(id\)\)/);
staticCheck("B17b2 空白左键拖动进入 box 框选",
  /dragRef\.current = \{ kind: "box"[\s\S]{0,300}setDragKind\("box"\)/);
staticCheck("B17b3 框选松手按交集选中", /if \(d\.kind === "box"\) \{[\s\S]{0,900}setSelection\(boxSelectIds\(rect\)\)/);
staticCheck("B17c Ctrl/Cmd/Shift+点击切换选中态且不启动拖动",
  /if \(e\.ctrlKey \|\| e\.metaKey \|\| e\.shiftKey\) \{\s*const next = new Set\(selectedRef\.current \|\| \[\]\);[\s\S]{0,220}setSelection\(next\);\s*return;\s*\}/);
staticCheck("B17c2 普通拖动未选中节点=只选它；已选节点=整组移动",
  /if \(curSel && curSel\.has\(id\)\) \{[\s\S]{0,700}dragSet = new Set\(\[id\]\);\s*setSelection\(dragSet\);/);
staticCheck("B17c3 拖动前把选中节点初始位置存进 items",
  /items\.push\(\{ id: String\(nid\), x: n\.pos\[0\], y: n\.pos\[1\] \}\);/);
staticCheck("B17c4 多选内节点普通单击（无位移）收窄为单选", /if \(dragSet\.size > 1\) collapseTo = id;/);
staticCheck("B17c5 松手时按位移阈值决定收窄还是整组保持", /!canceled && !d\.moved && d\.collapseTo\) setSelection\(new Set\(\[d\.collapseTo\]\)\)/);
staticCheck("B17d 批量拖动 applyMultiPos 一次性 map 更新多个节点",
  /applyMultiPosRef\.current = \(items\) => \{[\s\S]{0,600}prev\.nodes\.map\(\(n\) => \{/);
staticCheck("B17d2 RAF 内把 items 一起平移（多节点同步）",
  /if \(!d\.raf\) \{[\s\S]{0,450}applyMultiPosRef\.current\(d\.items\.map\(\(it\) => \[it\.id, it\.x \+ p\[0\], it\.y \+ p\[1\]\]\)\)/);
staticCheck("B17d3 批量拖动落定只触发一次 onGestureEnd（撤销合并边界）",
  /if \(d\.kind === "node" && typeof onGestureEnd === "function"\) onGestureEnd\(\);/);
staticCheck("B17e 批量删除 removeNodes 一次 onGraphChange 清 node/link/inputs/outputs",
  /const removeNodes = useCallback\(\(ids\) => \{[\s\S]{0,2400}inputs: nextN\.inputs\.map[\s\S]{0,700}outputs: nextN\.outputs\.map[\s\S]{0,900}links: \(prev\.links \|\| \[\]\)\.filter/);
staticCheck("B17e2 批量删除清 pending（源被删）与 picker 目标",
  /if \(pendingRef\.current && set\.has\(String\(pendingRef\.current\.fromId\)\)\)[\s\S]{0,400}if \(pickerTargetRef\.current && set\.has\(String\(pickerTargetRef\.current\.nodeId\)\)\)[\s\S]{0,200}setPicker\(null\)/);
staticCheck("B17e3 删除所选调用 removeNodes 并给出已删数量提示",
  /const deleteSelected = useCallback[\s\S]{0,900}removeNodes\(targets\);[\s\S]{0,160}fc\.selDeleted/);
staticCheck("B17f Delete/Backspace 删除所选，输入框/contenteditable 内不拦截",
  /if \(e\.key !== "Delete" && e\.key !== "Backspace"\) return;[\s\S]{0,700}closest\("input,select,textarea,\[contenteditable='true'\]"\)\) return;[\s\S]{0,300}deleteSelected\(\)/);
staticCheck("B17f2 Delete 键在弹层（picker/hist/lightbox）打开时不拦截",
  /if \(e\.key !== "Delete" && e\.key !== "Backspace"\) return;[\s\S]{0,500}querySelector\("\.pbx-picker, \.pbx-hist, \.pbx-lightbox"\)\) return;/);
staticCheck("B17g 中键拖动或 空格+左键拖动 = 平移",
  /const wantPan = e\.button === 1 \|\| \(e\.button === 0 && spaceRef\.current\);/);
staticCheck("B17g2 wantPan 进入 pan 拖拽分支", /if \(wantPan\) \{[\s\S]{0,220}kind: "pan"/);
staticCheck("B17g3 空格按键监听（keydown/keyup/blur）且文本框内不抢空格",
  /const isSpace = \(e\) =>[\s\S]{0,300}inEditable[\s\S]{0,1600}window\.addEventListener\("keydown", onDown\)[\s\S]{0,200}window\.addEventListener\("keyup", onUp\)/);
staticCheck("B17h 选择集工具条（已选 N 个 / 删除所选 / 取消选择）",
  /"data-pbx-selection": "1"[\s\S]{0,700}onClick: deleteSelected \}, tc\("fc\.delSelected"\)\)[\s\S]{0,400}onClick: clearSelection/);
staticCheck("B17h2 空白单击（未拖动）清空选择", /if \(d\.moved && d\.last\) \{[\s\S]{0,900}\} else \{[\s\S]{0,200}setSelection\(new Set\(\)\);/);
staticCheck("B17h3 取消选择回调清空选择集", /const clearSelection = useCallback\(\(\) => \{ setSelection\(new Set\(\)\); \}, \[setSelection\]\);/);
staticCheck("B17i 选择集剔除失效 id（graph 变化后按存活节点过滤）",
  /const alive = new Set\(\(graph && Array\.isArray\(graph\.nodes\) \? graph\.nodes : \[\]\)\.map\(\(n\) => String\(n\.id\)\)\);[\s\S]{0,700}if \(changed\) setSelection\(next\);/);
staticCheck("B17i2 graphEpoch（撤销/重做/载入）清空选择与框选残留",
  /setSelection\(new Set\(\)\);\s*setBoxSel\(null\);\s*\}, \[graphEpoch, setSelection\]\);/);
staticCheck("B17i3 清空画布显式清空选择", /pendingGoneRef\.current = false;\s*setSelection\(new Set\(\)\);\s*lastDropSigRef\.current = ""/);
staticCheck("B17i4 导入新图显式清空选择", /setPending\(null\);\s*setSelection\(new Set\(\)\);\s*onGraphChangeRef\.current\(next\)/);
check("B17i5 选择集不持久化（不写 localStorage）",
  clientText != null && !/localStorage\.setItem\([^)]*selected/i.test(clientText) && !/canvasWritePersist\([^)]*selected/i.test(clientText),
  "选择集不应写进 localStorage/画布持久化");
staticCheck("B17j 多选 i18n 中英 key 齐全（selCount/delSelected/clearSelection/selDeleted）",
  /\["fc\.selCount", "[^"]*\{n\}[^"]*", "[^"]*\{n\}[^"]*"\][\s\S]{0,220}\["fc\.delSelected", "[^"]+", "[^"]+"\][\s\S]{0,220}\["fc\.clearSelection", "[^"]+", "[^"]+"\][\s\S]{0,220}\["fc\.selDeleted", "[^"]*\{n\}[^"]*", "[^"]*\{n\}[^"]*"\]/);
staticCheck("B17k fc.hint 中英都更新（空格+中键平移 / 框选 / 选择 / Delete）",
  /\["fc\.hint", "[^"]*空格[^"]*中键[^"]*框选[^"]*Delete[^"]*", "[^"]*Space[^"]*middle[^"]*box-select[^"]*Delete[^"]*"\]/);
check("B17k2 旧提示「空白拖动平移」已移除",
  clientText != null && !clientText.includes("空白拖动平移"), "fc.hint 或文档仍残留旧的空白拖动平移文案");
staticCheck("B17l 选中节点高亮（data-selected + CSS）", /"data-selected": selected \? "1" : "0"/);
staticCheck("B17l2 选中样式与颜色/模式样式兼容（outline 不覆盖 box-shadow）", /\.pbx-node\[data-selected="1"\]\{[^}]*outline:2px solid/);
staticCheck("B17l3 CanvasFull 把 selected 传给节点卡片", /selected: selectedIds\.has\(String\(n\.id\)\)/);
staticCheck("B17m 待命连线中不启动框选", /if \(pendingRef\.current\) \{[\s\S]{0,200}return;\s*\}[\s\S]{0,400}const wantPan/);
staticCheck("B17n 节点卡片控件/端口不触发选择", /closest\("button,input,select,textarea,a,option,\[contenteditable='true'\],\[data-pbx-port\],\[data-pbx-in\]"\)\) return;[\s\S]{0,800}const id = String\(node\.id\);/);
console.log("SKIP B5 旧画板零改动基线比对（基线在 _bak，由 lead 统一验）");

/* ==================== C. 边界检查 ==================== */
console.log("[C] 边界检查");

let allDescText = "";
if (desc) {
  for (const obj of [desc.nodes, desc.loras]) {
    if (!obj || typeof obj !== "object") continue;
    for (const v of Object.values(obj)) if (typeof v === "string") allDescText += v + "\n";
  }
}
const RE_HTML_TAG = /<\s*\/?\s*script\b|<[a-z][^>]*>/i;
descCheck("C1 简介数据无 HTML 标签字符（<script> 等）", !RE_HTML_TAG.test(allDescText),
  RE_HTML_TAG.test(allDescText) ? "数据含可疑 HTML 标签，前端须转义" : "");

const RE_SIZE_LIMIT = /maxSize|maxFileSize|sizeLimit|MAX_[\w]*(SIZE|BYTES|JSON)|size\s*>\s*\d|>\s*\d+\s*\*\s*1024|fileSizeLimit/i;
staticCheck("C2a JSON 拖放有大小上限判断", RE_SIZE_LIMIT);
staticCheck("C2b JSON 拖放有后缀白名单判断", RE_JSON_SUFFIX);

/* ==================== D. 负向词可叠加 ==================== */
console.log("[D] 负向词分组不设单选");
const libraryData = readJson(join(DATA_DIR, "library.json"));
const vocabLocal = readJson(join(DATA_DIR, "vocab-local.json"));
const indexText = readText(join(PLUGIN_DIR, "index.js"));
const buildLibraryText = readText(join(PLUGIN_DIR, "scripts", "build-library.mjs"));
const isNegGroup = (g) => !!g && (
  g.polarity === "negative" ||
  /^negative_|^local_neg_/.test(String(g.id || "")) ||
  /负向|负面/.test(String(g.name || ""))
);
const negGroups = (d) => (d && Array.isArray(d.groups) ? d.groups : (d && Array.isArray(d._groups) ? d._groups : [])).filter(isNegGroup);
check("D1 library.json 的负向分组全部可叠加（multi 不为 false）",
  negGroups(libraryData).length > 0 && negGroups(libraryData).every((g) => g.multi !== false),
  "负向组被标成 multi:false 时，点第二个词会替换第一个：" + negGroups(libraryData).filter((g) => g.multi === false).map((g) => g.id).join(","));
check("D2 vocab-local.json 的负向分组全部可叠加",
  negGroups(vocabLocal).length > 0 && negGroups(vocabLocal).every((g) => g.multi !== false),
  "vocab-local.json 里仍有负向组 multi:false：" + negGroups(vocabLocal).filter((g) => g.multi === false).map((g) => g.id).join(","));
check("D3 client.js 两处 appendTerm 都按 isNegativeGroup 豁免单选",
  clientText != null && (clientText.match(/multi === false\b[^\n]*isNegativeGroup\(group\)/g) || []).length === 2,
  "旧画板与画布的 appendTerm 各需一处豁免");
check("D4 client.js 有 isNegativeGroup 且同时认 polarity/id/名字",
  clientText != null && /function isNegativeGroup\(g\)[\s\S]{0,400}g\.polarity === "negative"[\s\S]{0,200}\^negative_\|\^local_neg_/.test(clientText));
check("D5 index.js 读词库时 normalizeLibrary 强制负向组 multi=true",
  indexText != null && /function normalizeLibrary\(lib\)[\s\S]{0,400}isNegativeGroup\(g\)\) g\.multi = true;/.test(indexText));
check("D6 index.js 的 boot 与 /library 都经过 normalizeLibrary",
  indexText != null
    && /readJsonFile\(LIB_FILE\(\), \{ groups: \[\], terms: \[\] \}\)\.then\(normalizeLibrary\)/.test(indexText)
    && /library = normalizeLibrary\(await readJsonFile\(LIB_FILE\(\)/.test(indexText)
    && /normalizeLibrary\(body\);/.test(indexText),
  "boot / GET / POST 都要规范化");
check("D7 build-library.mjs 构建时对负向组强制 multi=true",
  buildLibraryText != null && /for \(const g of groups\) \{\s*if \(g && g\.polarity === "negative"\) g\.multi = true;/.test(buildLibraryText));

/* ==================== E. 负向框一键添加全部负向词（无 NSFW / 含 NSFW） ==================== */
console.log("[E] 负向框一键添加全部负向词");
const PURE_BEGIN = "/* PBX-NEGALL-PURE-BEGIN */";
const PURE_END = "/* PBX-NEGALL-PURE-END */";
let negall = null;
if (clientText != null) {
  const b = clientText.indexOf(PURE_BEGIN);
  const e = clientText.indexOf(PURE_END);
  if (b >= 0 && e > b) {
    try {
      negall = new Function(
        clientText.slice(b + PURE_BEGIN.length, e) + "\nreturn { displayText, isNegativeGroup, collectNegativeTerms, appendNegativeAll };",
      )();
    } catch {
      negall = null;
    }
  }
}
const groupById = new Map((libraryData && Array.isArray(libraryData.groups) ? libraryData.groups : []).map((g) => [g.id, g]));
// 同一个英文词可能同时出现在敏感组和非敏感组；记录它能取到的 all sensitive 标记集合。
const termSensitive = new Map();
for (const t of (libraryData && Array.isArray(libraryData.terms) ? libraryData.terms : [])) {
  if (!t || typeof t.en !== "string") continue;
  const g = groupById.get(t.group);
  const key = t.en.trim().toLowerCase();
  if (!termSensitive.has(key)) termSensitive.set(key, []);
  termSensitive.get(key).push(!!(t.sensitive || (g && g.sensitive)));
}
const noSfw = negall ? negall.collectNegativeTerms(libraryData, false) : [];
const withSfw = negall ? negall.collectNegativeTerms(libraryData, true) : [];

check("E1 一键添加纯函数段可从 client.js 抽取执行", !!negall);
check("E2 无 NSFW 档全部是非敏感词，且不包含敏感解剖崩坏词",
  noSfw.length > 0
    && noSfw.every((t) => (termSensitive.get(t.key) || []).some((v) => v === false))
    && !noSfw.some((t) => t.en.includes("deformed genitalia")),
  "无 NSFW 档混入了敏感词：" + noSfw.filter((t) => !(termSensitive.get(t.key) || []).some((v) => v === false)).map((t) => t.en).slice(0, 5).join(","));
check("E3 含 NSFW 档包含敏感词且数量多于无 NSFW 档",
  withSfw.length > noSfw.length && withSfw.some((t) => t.en.includes("deformed genitalia")) && withSfw.some((t) => (termSensitive.get(t.key) || []).some((v) => v === true)),
  `withSfw=${withSfw.length} noSfw=${noSfw.length}`);
check("E4 两档内部均按英文词去重（跨组重词只留一条）",
  new Set(noSfw.map((t) => t.key)).size === noSfw.length && new Set(withSfw.map((t) => t.key)).size === withSfw.length);
const posOnly = new Set();
const allNegKeys = new Set((libraryData && Array.isArray(libraryData.terms) ? libraryData.terms : [])
  .filter((t) => t && isNegGroup(groupById.get(t.group)))
  .map((t) => String(t.en || "").trim().toLowerCase()));
for (const t of (libraryData && Array.isArray(libraryData.terms) ? libraryData.terms : [])) {
  if (!t || typeof t.en !== "string") continue;
  const g = groupById.get(t.group);
  if (g && !isNegGroup(g)) {
    const key = t.en.trim().toLowerCase();
    if (key && !allNegKeys.has(key)) posOnly.add(key);
  }
}
check("E5 非负向分组的专属词条不会进入一键添加结果",
  posOnly.size > 0 && noSfw.every((t) => !posOnly.has(t.key)) && withSfw.every((t) => !posOnly.has(t.key)),
  "混入了正向专属词：" + [...noSfw, ...withSfw].filter((t) => posOnly.has(t.key)).map((t) => t.en).slice(0, 5).join(","));

let appendCase = null;
if (negall) {
  const keep = "custom keep";
  const r1 = negall.appendNegativeAll(keep, libraryData, false);
  const r2 = negall.appendNegativeAll(r1.text, libraryData, false);
  const r3 = negall.appendNegativeAll(r1.text, libraryData, true);
  const r4 = negall.appendNegativeAll(r3.text, libraryData, true);
  appendCase = { r1, r2, r3, r4 };
}
check("E6 追加保留原负向内容并加入全部无 NSFW 词条",
  !!appendCase && appendCase.r1.text.startsWith("custom keep") && appendCase.r1.text.includes("claw hand") && appendCase.r1.added === noSfw.length,
  appendCase ? `added=${appendCase.r1.added} expected=${noSfw.length}` : "纯函数未加载");
check("E7 重复点击一键添加不再追加（幂等去重）",
  !!appendCase && appendCase.r2.added === 0 && appendCase.r2.text === appendCase.r1.text,
  appendCase ? `second added=${appendCase.r2.added}` : "纯函数未加载");
check("E8 无 NSFW 已填后再点含 NSFW 只补未在框里的敏感词，且再次点击幂等",
  !!appendCase && appendCase.r3.added > 0 && appendCase.r3.text.includes("deformed genitalia")
    && appendCase.r3.added <= withSfw.length - noSfw.length && appendCase.r4.added === 0,
  appendCase ? `third added=${appendCase.r3.added}, fourth added=${appendCase.r4.added}` : "纯函数未加载");

staticCheck("E9 旧画板负向框含两枚一键添加按钮（无 NSFW / 含 NSFW）",
  /addAllNegatives\(false\)[\s\S]{0,700}addAllNegatives\(true\)/);
staticCheck("E10 画布快捷负向框含两枚一键添加按钮（无 NSFW / 含 NSFW）",
  /addAllNegativeTerms\(false\)[\s\S]{0,700}addAllNegativeTerms\(true\)/);
staticCheck("E11 画布快捷从页面拿到 library 词库",
  /onPickBuiltin, onReloadWorkflows, onNotice, library(?:, nsfw)? \} = props;/);
check("E12 旧画板中英文案齐全（board.negall.nosfw / nsfw / added / none 各出现两次）",
  clientText != null && ["nosfw", "nsfw", "nosfwTitle", "nsfwTitle", "added", "none"].every((k) =>
    (clientText.match(new RegExp(`"board\\.negall\\.${k}":`, "g")) || []).length === 2));
check("E13 画布中英文案齐全（lib.negall.* 有中文与英文两列）",
  clientText != null && ["nosfw", "nsfw", "nosfwTitle", "nsfwTitle", "added", "none"].every((k) =>
    new RegExp(`\\["lib\\.negall\\.${k}", "[^"]+", "[^"]+"\\]`).test(clientText)));

/* ==================== F. 无 NSFW 模型时敏感词选项禁用 ==================== */
console.log("[F] NSFW 模型检测门控");
const envProbeText = readText(join(PLUGIN_DIR, "lib", "env-probe.js"));
const canvasRoutesText = readText(join(PLUGIN_DIR, "lib", "canvas-routes.js"));
let nsfwMod = null;
try {
  nsfwMod = await import("../lib/nsfw-detect.js");
} catch {
  nsfwMod = null;
}
check("F1 NSFW 判据命中解禁 LoRA / 解禁底座，且不把普通模型算进去",
  !!nsfwMod
    && nsfwMod.nsfwHitOf("Qwen-Image\\nsfw_qwen_21.safetensors", "lora") !== ""
    && nsfwMod.nsfwHitOf("Krea2\\krea2_nsfw_v02.safetensors", "lora") !== ""
    && nsfwMod.nsfwHitOf("dirtyMoss_v2_int8.safetensors", "unet") !== ""
    && nsfwMod.nsfwHitOf("Qwen-Image\\RealStockings_QWEN.safetensors", "lora") === ""
    && nsfwMod.nsfwHitOf("qwen-image-2.1-UC-Q4_K_M.gguf", "unet") === ""
    && nsfwMod.unknownNsfw("x").available === null);
check("F2 env-probe 扫模型时产出 nsfw 判定并导出 probeNsfwCapability",
  /export async function probeNsfwCapability/.test(envProbeText)
    && /\{ available: false, unknown: false, evidence: \[\], reason: "" \}/.test(envProbeText)
    && /nsfwHits\.length/.test(envProbeText)
    && /unknownNsfw/.test(envProbeText));
check("F3 index.js 的 /boot 与画布 /canvas/boot 都下发 nsfw 判定",
  /probeNsfwCapability\(\{/.test(indexText)
    && /probeNsfwCapability,/.test(indexText)
    && /nsfw,/.test(indexText)
    && /nsfw,/.test(canvasRoutesText)
    && /probeNsfwCapability\(/.test(canvasRoutesText));
check("F4 client.js 旧画板与画布（快捷 + 词库）都按 nsfw.available===false 门控",
  /function nsfwBlockedOf\(nsfw\)/.test(clientText)
    && /const nsfwOff = nsfwBlockedOf\(s\.nsfw\)/.test(clientText)
    && (clientText.match(/"board\.sensitive\.off":/g) || []).length === 2
    && /blocked: nsfwOff &&/.test(clientText)
    && /disabled: !negAllReady \|\| nsfwOff/.test(clientText)
    && /disabled: nsfwOff && \(!!t\.sensitive/.test(clientText)
  && /\["lib\.sensoff", "[^"]+", "[^"]+"\]/.test(clientText)
  && /onAppend: appendTerm, onReload: loadLibrary, nsfw/.test(clientText)
);

/* ==================== G. 画布黑白底色（避免主题下节点颜色不清晰） ==================== */
console.log("[G] 画布黑白底色");
staticCheck("G1 画布有两种黑白底色的令牌覆写块（white / black）",
  /\.pbx-canvas\[data-mono="white"\]\{[\s\S]{0,160}--dsw-alias-bg-layer-1:#ffffff[\s\S]{0,1200}\.pbx-canvas\[data-mono="black"\]\{[\s\S]{0,160}--dsw-alias-bg-layer-1:#000000/);
staticCheck("G2 黑白底色同时覆写网格色与强调色，节点/连线不糊",
  /\[data-mono="white"\][\s\S]{0,1200}--pbx-accent:#111111;--pbx-grid-major:rgba\(0,0,0,\.14\);--pbx-grid-dot:rgba\(0,0,0,\.32\)[\s\S]{0,1200}\[data-mono="black"\][\s\S]{0,1200}--pbx-accent:#f2f2f2;--pbx-grid-major:rgba\(255,255,255,\.20\);--pbx-grid-dot:rgba\(255,255,255,\.40\)/);
staticCheck("G2b 黑底下 primary 按钮用深色字，避免白底白字看不见（空画布「载入启动工作流」）",
  /\.pbx-canvas\[data-mono="black"\] \.pbx-btn\[data-variant="primary"\]\{color:#111111\}/);
staticCheck("G3 画布根节点绑定 data-mono 属性",
  /"data-mono": mono === "white" \|\| mono === "black" \? mono : "auto"/);
staticCheck("G4 工具栏有三态循环按钮（跟随主题 → 白 → 黑 → 跟随）",
  /"data-pbx-mono": mono \|\| "auto"[\s\S]{0,500}const next = mono === "auto" \? "white" : \(mono === "white" \? "black" : "auto"\)/);
staticCheck("G5 底色状态持久化（读回 + 写回 + 传给 CanvasFull）",
  /mono: p\.mono === "white" \|\| p\.mono === "black" \? p\.mono : "auto"/);
staticCheck("G5b 切换时写入 localStorage 并更新 CanvasPage 状态",
  /const \[mono, setMono\] = useState\(initial\.mono \|\| "auto"\)/);
staticCheck("G5d onMonoChange 里合并写回持久化",
  /onMonoChange: \(next\) => \{[\s\S]{0,300}canvasWritePersist\(\{ mono: v \}\)/);
staticCheck("G5c CanvasFull 接收 mono / onMonoChange 属性",
  /starterFamily, mono, onMonoChange \} = props;/);
check("G6 画布中英文案齐全（fc.mono / mono.auto / mono.white / mono.black / monoHint）",
  clientText != null && ["fc.mono", "fc.mono.auto", "fc.mono.white", "fc.mono.black", "fc.monoHint"].every((k) =>
    new RegExp(`\\["${k.replace(/\./g, "\\.")}", "[^"]+", "[^"]+"\\]`).test(clientText)));

/* ==================== H. 窄容器自适应：右栏收成浮层抽屉 ==================== */
console.log("[H] 窄容器右栏自适应");
check("H1 不再按窗口宽度做 1024 媒体查询，改按画布容器 data-narrow",
  clientText != null && !/@media \(max-width:\s*1024px\)/.test(clientText)
    && /\.pbx-root\[data-narrow="1"\] \.pbx-side\{position:absolute;top:0;right:0;bottom:0;width:min\(300px,80%\)/.test(clientText));
staticCheck("H1b 窄容器 + 抽屉展开时工具栏右侧留白，不遮挡导出/适应视图/底色等按钮",
  /\.pbx-root\[data-narrow="1"\]\[data-side="open"\] \.pbx-fc-bar\{padding-right:calc\(min\(300px,80%\) \+ 10px\)\}/);
staticCheck("H2 关闭侧栏时隐藏 .pbx-side，主区占满可用宽度",
  /\.pbx-root\[data-side="closed"\] \.pbx-side\{display:none\}/);
check("H3 用 ResizeObserver 监听画布根元素宽度，阈值 900px",
  clientText != null
    &&
  /const nextNarrow = w < 900;/.test(clientText)
    && /new ResizeObserver\(measure\)/.test(clientText)
    && /ro\.observe\(el\)/.test(clientText));
check("H4 窄/宽切换时自动收起或展开侧栏（首次测量也设一次）",
  clientText != null
    && /if \(prevNarrowRef\.current === null\) \{\s*prevNarrowRef\.current = nextNarrow;\s*setSideOpen\(!nextNarrow\);/.test(clientText)
    && /else if \(prevNarrowRef\.current !== nextNarrow\) \{\s*prevNarrowRef\.current = nextNarrow;\s*setSideOpen\(!nextNarrow\);/.test(clientText));
check("H5 根节点挂 ref/rootRef 与 data-narrow / data-side",
  clientText != null && /className: "pbx-root",\s*ref: rootRef,\s*"data-narrow": narrow \? "1" : "0",\s*"data-side": sideOpen \? "open" : "closed"/.test(clientText));
check("H6 顶栏有面板开关按钮，并能切换 sideOpen",
  clientText != null && /"data-pbx-side-toggle": "1"[\s\S]{0,400}onClick: \(\) => setSideOpen\(\(v\) => !v\)/.test(clientText));
check("H7 窄容器抽屉展开时有遮罩层，点击关闭",
  clientText != null && /narrow && sideOpen \? h\("div", \{\s*className: "pbx-side-backdrop",[\s\S]{0,200}onClick: \(\) => setSideOpen\(false\)/.test(clientText));
check("H8 侧栏 tab 行有收起按钮（onClose 传 setSideOpen(false)）",
  clientText != null
    &&
  /h\("button", \{\s*type: "button",\s*className: "pbx-side-close",[\s\S]{0,200}onClick: onClose,/.test(clientText)
    && /h\(CanvasSide, \{ mode, tab, setTab, onClose: \(\) => setSideOpen\(false\) \}, sideContent\)/.test(clientText));
check("H9 窄容器自适应中英文案齐全（side.toggle / side.toggleTitle / side.close）",
  clientText != null && ["side.toggle", "side.toggleTitle", "side.close"].every((k) =>
    new RegExp(`\\["${k.replace(/\./g, "\\.")}", "[^"]+", "[^"]+"\\]`).test(clientText)));

/* ==================== 汇总 ==================== */
console.log(`\nRESULT ${total - failed} passed, ${failed} failed, ${warned} warned`);
process.exit(failed ? 1 : 0);
