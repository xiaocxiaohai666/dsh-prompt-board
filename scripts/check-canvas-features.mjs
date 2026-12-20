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

/* ==================== 汇总 ==================== */
console.log(`\nRESULT ${total - failed} passed, ${failed} failed, ${warned} warned`);
process.exit(failed ? 1 : 0);
