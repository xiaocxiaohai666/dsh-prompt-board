#!/usr/bin/env node
/**
 * check-canvas-workflows.mjs —— 「画布载入工作流 → 转 API」全量回归测试
 *
 * 验证链路（与画布 UI 的真实路径一致）：
 *   1. apiToGraph(apiPrompt, schemas)      —— mirror of client.js canvasApiToGraph（L5012 起）
 *   2. buildUiExport(graph, schemas)       —— mirror of client.js canvasBuildUiExport（L5110 起）
 *   3. uiToApi(uiGraph, objectInfo)        —— 直接 import lib/canvas-uiapi.js（Host 真实实现）
 *   4. canonicalize 两次结果做规范化比较：忽略节点 id 与连线编号，按依赖拓扑序编码
 *      class_type + inputs（链接 → ["\u0000link", 源节点规范序号, slot]；字面量原样，对象 key 排序），
 *      数值容差 1e-9；有差异输出第一处差异的字段路径。
 *
 * 为什么镜像：client.js 是浏览器 IIFE，不能直接 import。镜像段与 client.js 同名函数一一对应，
 * 下面每个镜像函数都标了 client.js 行号（2026-12-20 时）；改 client.js 那几段时要同步改这里。
 *
 * 依赖对象：
 *   - object_info：先 GET http://127.0.0.1:8188/object_info（5 秒超时）；
 *     拿不到则读本机缓存 D:/DeepSeekHar/_dshstate/prompt-board/canvas-object-info.json 的 objectInfo；
 *     都没有 → SKIP + 退出码 0（第三方机器不能 FAIL）。
 *   - 工作流：缺省递归扫 D:/vibe-coding/生图/工作流库 下的 *.json；
 *     目录不存在 → SKIP + 退出码 0。UI 格式（顶层 nodes 数组）跳过并计数；非 API 格式跳过并计数。
 *     --dir <目录> 可替换扫描目录（可重复）；--index 额外合并状态索引里登记的全部已存工作流
 *     （含 ComfyUI 用户目录里的，路径来自 workflows.json 的 workflows[].path）。
 *
 * 用法：node scripts/check-canvas-workflows.mjs [--dir <目录>]... [--index]
 * 退出码：0 = 无 FAIL（含 SKIP）；1 = 有 FAIL（roundtrip 不一致 / 转换异常 / JSON 解析失败）。
 * 输出：逐条 `PASS wf <路径>` / `FAIL wf <路径>  <差异>`，末尾汇总 + `RESULT N passed, M failed`。
 *
 * 可复用导出（被 import 时不会自动执行 main）：
 *   apiToGraph(raw, schemas)      API prompt → 画布内部图（含 prompt 包装）
 *   buildUiExport(graph, schemas) 画布内部图 → ComfyUI UI 导出格式
 *   canonicalize(apiPrompt)       API prompt → 规范化结构 { nodes, cyclic }（与节点 id 无关）
 *   diffCanonical(a, b)           两个 canonicalize 结果的第一个差异（null = 一致）
 *   buildSchemas(objectInfo)      object_info → 画布 schema（apiToGraph/buildUiExport 的前置输入）
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { uiToApi } from "../lib/canvas-uiapi.js";

// ── 本机路径（存在性门控；不存在时 SKIP 不 FAIL，见 PRC-000002「自检脚本对第三方不能 FAIL」） ──
const WORKFLOW_LIB = "D:/vibe-coding/生图/工作流库";
const OBJECT_INFO_URL = "http://127.0.0.1:8188/object_info";
const OBJECT_INFO_TIMEOUT_MS = 5000;
const OBJECT_INFO_CACHE = "D:/DeepSeekHar/_dshstate/prompt-board/canvas-object-info.json";
const WORKFLOW_INDEX = "D:/DeepSeekHar/_dshstate/prompt-board/workflows.json";

const USAGE = `用法：node scripts/check-canvas-workflows.mjs [--dir <工作流目录>]... [--index] [--help]
  --dir <目录>  指定工作流目录（可重复；缺省 = ${WORKFLOW_LIB}）
  --index       额外合并 ${WORKFLOW_INDEX} 里登记的全部已存工作流
  --help        显示本说明
退出码：0 = 无 FAIL（含 SKIP 降级）；1 = 有 FAIL`;

// ════════════════════════════════════════════════════════════════════
// 镜像段：client.js 的纯逻辑（浏览器 IIFE 不能 import，故逐函数镜像）
// ════════════════════════════════════════════════════════════════════

/** mirror of client.js toNum（L678） */
function toNum(v, fallback) {
  if (v === "" || v === null || v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** mirror of client.js canvasIsObj（L4185） */
function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** mirror of client.js canvasStr（L4195） */
function str(v, fallback) {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return fallback === undefined ? "" : fallback;
  return String(v);
}

/** mirror of client.js CANVAS_SEED_WIDGETS（L4678） */
const CANVAS_SEED_WIDGETS = new Set(["seed", "noise_seed"]);

/** mirror of client.js canvasLinkId（L4691） */
function linkId(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : v;
  }
  return null;
}

/** mirror of client.js canvasIdOut（L4700） */
function idOut(id) {
  const s = String(id);
  const n = Number(s);
  return Number.isInteger(n) && String(n) === s ? n : id;
}

/** mirror of client.js canvasBuildSchemas（L4723） */
export function buildSchemas(objectInfo) {
  const out = {};
  if (!isObj(objectInfo)) return out;
  for (const type of Object.keys(objectInfo)) {
    const def = objectInfo[type];
    if (!isObj(def)) continue;
    const input = isObj(def.input) ? def.input : {};
    const req = isObj(input.required) ? input.required : {};
    const opt = isObj(input.optional) ? input.optional : {};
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
      const o = isObj(spec[1]) ? spec[1] : {};
      // UI 展示型只读控件（如 ResolutionSelector.preview / RESOLUTION_PREVIEW）不进 schema
      if (o.ratio_widget !== undefined || t === "RESOLUTION_PREVIEW") return;
      const k = schemaKindOf(t, o);
      if (!k) {
        const tname = Array.isArray(t) ? "COMBO" : (typeof t === "string" ? t : "*");
        inputs.push({ name: key, type: tname, required: !!required });
        return;
      }
      if (k.kind === "combo") {
        const options = Array.isArray(k.options) ? k.options.slice() : [];
        widgets.push({ name: key, kind: "combo", options, default: widgetDefault("combo", o, options) });
        return;
      }
      const min = Number(o.min), max = Number(o.max), step = Number(o.step);
      widgets.push({
        name: key,
        kind: k.kind,
        type: typeof t === "string" ? t : (Array.isArray(t) ? "COMBO" : "*"),
        default: widgetDefault(k.kind, o, null),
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

/** mirror of client.js canvasSchemaKindOf（L4791） */
function schemaKindOf(t, opts) {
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

/** mirror of client.js canvasWidgetDefault（L4810） */
function widgetDefault(kind, opts, options) {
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

/** mirror of client.js canvasWidgetsValuesOf（L4839） */
function widgetsValuesOf(node, schema) {
  const named = isObj(node.widgets_values_named) ? node.widgets_values_named : {};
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
 * mirror of client.js canvasNormalizeGraph（L4858）
 * 归一化节点图：links 数组/对象两种格式统一成 [id, from, fromSlot, to, toSlot, type]；
 * 节点 id / 连线端点 id 统一为字符串，连线 id 保持数字；以 links 为准重建两端引用。
 */
function normalizeGraph(raw) {
  const g = isObj(raw) ? raw : {};
  const nodesRaw = Array.isArray(g.nodes) ? g.nodes : [];
  const linksRaw = Array.isArray(g.links) ? g.links : [];
  const nodes = [];
  const ids = new Set();
  for (const n of nodesRaw) {
    if (!isObj(n)) continue;
    const id = n.id === undefined || n.id === null ? "" : String(n.id);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    const pos = Array.isArray(n.pos) && n.pos.length >= 2 ? [toNum(n.pos[0], 0), toNum(n.pos[1], 0)] : [0, 0];
    const inputs = (Array.isArray(n.inputs) ? n.inputs : []).filter(isObj).map((i) => ({
      name: str(i.name, ""),
      type: str(i.type, "*") || "*",
      link: i.link === null || i.link === undefined ? null : linkId(i.link),
    })).filter((i) => i.name);
    const outputs = (Array.isArray(n.outputs) ? n.outputs : []).filter(isObj).map((o) => ({
      name: str(o.name, ""),
      type: str(o.type, "*") || "*",
      links: Array.isArray(o.links) ? o.links.map(linkId).filter((x) => x !== null) : [],
    }));
    const node = {
      id,
      type: str(n.type, "") || "Unknown",
      pos,
      inputs,
      outputs,
      widgets_values_named: isObj(n.widgets_values_named) ? Object.assign({}, n.widgets_values_named) : null,
      flags: isObj(n.flags) ? Object.assign({}, n.flags) : {},
      mode: Number.isFinite(Number(n.mode)) ? Number(n.mode) : 0,
      order: Number.isFinite(Number(n.order)) ? Number(n.order) : 0,
    };
    if (str(n.title, "")) node.title = str(n.title, "");
    if (Array.isArray(n.size) && n.size.length >= 2) node.size = [toNum(n.size[0], 260), toNum(n.size[1], 140)];
    if (Array.isArray(n.widgets_values)) node.widgets_values = n.widgets_values.slice();
    nodes.push(node);
  }

  const links = [];
  const seenLid = new Set();
  for (const l of linksRaw) {
    let lid = null, from = "", fromSlot = 0, to = "", toSlot = 0, type = "*";
    if (Array.isArray(l)) {
      lid = linkId(l[0]);
      from = l[1] === undefined || l[1] === null ? "" : String(l[1]);
      fromSlot = toNum(l[2], 0);
      to = l[3] === undefined || l[3] === null ? "" : String(l[3]);
      toSlot = toNum(l[4], 0);
      type = str(l[5], "*") || "*";
    } else if (isObj(l)) {
      lid = linkId(l.id);
      from = l.origin_id === undefined || l.origin_id === null ? "" : String(l.origin_id);
      fromSlot = toNum(l.origin_slot, 0);
      to = l.target_id === undefined || l.target_id === null ? "" : String(l.target_id);
      toSlot = toNum(l.target_slot, 0);
      type = str(l.type, "*") || "*";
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
  if (isObj(g.definitions)) out.definitions = g.definitions;
  if (isObj(g.extra)) out.extra = g.extra;
  return out;
}

/** mirror of client.js canvasIsUiGraph（L4960） */
function isUiGraph(raw) {
  return isObj(raw) && Array.isArray(raw.nodes);
}

/** mirror of client.js canvasApiSource（L4964） */
function apiSource(raw) {
  if (!isObj(raw)) return null;
  if (isObj(raw.prompt) && !raw.class_type) return raw.prompt;
  return raw;
}

/** mirror of client.js canvasIsApiPrompt（L4970） */
function isApiPrompt(raw) {
  const src = apiSource(raw);
  if (!isObj(src)) return false;
  const keys = Object.keys(src);
  if (!keys.length) return false;
  return keys.some((k) => isObj(src[k]) && typeof src[k].class_type === "string" && isObj(src[k].inputs));
}

/**
 * mirror of client.js canvasApiToGraph（L5012）
 * API prompt → 节点图：字面量进 named，[id, slot] 变连线，按依赖层级自动布局。
 */
export function apiToGraph(raw, schemas) {
  const sch = isObj(schemas) ? schemas : {};
  const src = apiSource(raw);
  if (!isObj(src)) throw new Error("无法识别的 API 工作流（顶层没有节点对象）");
  const entries = Object.entries(src).filter(([, v]) => isObj(v) && typeof v.class_type === "string" && isObj(v.inputs));
  if (!entries.length) throw new Error("无法识别的 API 工作流（没有 class_type 节点）");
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
    if (isObj(v._meta) && typeof v._meta.title === "string" && v._meta.title) node.title = v._meta.title;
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

/**
 * mirror of client.js canvasBuildUiExport（L5110）
 * 内部图 → ComfyUI UI 格式（导出工作流 / 转换 API / 提交运行都用它）。
 */
export function buildUiExport(graph, schemas) {
  const g = normalizeGraph(graph);
  const sch = isObj(schemas) ? schemas : {};
  const nodes = g.nodes.map((n, index) => {
    const sc = sch[n.type] || null;
    const named = isObj(n.widgets_values_named) ? Object.assign({}, n.widgets_values_named) : {};
    const inputs = (n.inputs || []).map((i) => {
      const inp = {
        name: i.name,
        type: i.type || "*",
        link: i.link === null || i.link === undefined ? null : idOut(i.link),
      };
      if (sc && sc.widgets.some((w) => w.name === i.name)) inp.widget = { name: i.name };
      return inp;
    });
    const outputs = (n.outputs || []).map((o, idx) => ({
      name: o.name || `out${idx}`,
      type: o.type || "*",
      links: (o.links || []).map(idOut),
      slot_index: idx,
    }));
    const values = sc ? widgetsValuesOf(n, sc) : (Array.isArray(n.widgets_values) ? n.widgets_values.slice() : []);
    const out = {
      id: idOut(n.id),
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
  const links = g.links.map((l) => [idOut(l[0]), idOut(l[1]), l[2], idOut(l[3]), l[4], l[5] || "*"]);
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

// ════════════════════════════════════════════════════════════════════
// 规范化比较（节点 id / 连线编号无关）
// ════════════════════════════════════════════════════════════════════

const REF_TAG = "\u0000link"; // 链接在规范结构里的标记：[REF_TAG, 源节点规范序号, slot]
const NUM_EPS = 1e-9;

/**
 * API prompt → 规范化结构。两个结构一致 ⇔ 忽略节点 id 与连线编号后等价。
 *
 * 做法：
 *   1. 节点的「结构签名」= class_type + inputs（字面量规范化、对象 key 排序；
 *      链接写成 ["<ref>", 源节点结构签名, slot]），与节点 id 无关；DAG 均可算。
 *   2. 按依赖拓扑序排列节点（Kahn；就绪节点按结构签名排序，签名相同的重复节点互换不影响结果）。
 *   3. 每个节点编码成 { class_type, inputs }，链接 → [REF_TAG, 源节点在拓扑序中的序号, slot]；
 *      结构签名相同的重复节点共享第一个出现者的序号（保证交换 id 后仍等价）。
 *
 * 链接判据与 client.js canvasApiToGraph / ComfyUI API 格式一致：
 * 长度为 2 的数组、[0] 是 string|number、[1] 是整数、且 [0] 是存在的节点 id。
 *
 * @returns {{ nodes: Array<{class_type: string, inputs: object}>, cyclic: boolean }}
 */
export function canonicalize(raw) {
  const src = apiSource(raw);
  const nodes = new Map();
  if (isObj(src)) {
    for (const [key, v] of Object.entries(src)) {
      if (isObj(v) && typeof v.class_type === "string" && isObj(v.inputs)) {
        nodes.set(String(key), { class_type: v.class_type, inputs: v.inputs });
      }
    }
  }
  const isLinkValue = (v) => Array.isArray(v) && v.length === 2
    && (typeof v[0] === "string" || typeof v[0] === "number")
    && typeof v[1] === "number" && Number.isInteger(v[1])
    && nodes.has(String(v[0]));

  const normValue = (v) => {
    if (Array.isArray(v)) return v.map(normValue);
    if (isObj(v)) {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = normValue(v[k]);
      return out;
    }
    return v;
  };

  // 结构签名（递归；环用占位符打破，正常 DAG 不会触发）
  const sigMemo = new Map();
  const sigOf = (id, stack) => {
    if (sigMemo.has(id)) return sigMemo.get(id);
    const n = nodes.get(id);
    if (!n) return { c: "", i: [["<missing>", true]] };
    if (stack.has(id)) return { c: n.class_type, i: [["<cycle>", true]] };
    stack.add(id);
    const items = [];
    for (const key of Object.keys(n.inputs).sort()) {
      const v = n.inputs[key];
      if (isLinkValue(v)) items.push([key, ["<ref>", sigOf(String(v[0]), stack), v[1]]]);
      else items.push([key, normValue(v)]);
    }
    stack.delete(id);
    const s = { c: n.class_type, i: items };
    sigMemo.set(id, s);
    return s;
  };

  const ids = [...nodes.keys()];
  const sigKey = new Map();
  for (const id of ids) sigKey.set(id, JSON.stringify(sigOf(id, new Set())));

  // 依赖边：每个链接输入算一条边（同源同目标多条边各算一条）
  const indeg = new Map(ids.map((id) => [id, 0]));
  const outEdges = new Map(ids.map((id) => [id, []]));
  for (const id of ids) {
    const n = nodes.get(id);
    for (const v of Object.values(n.inputs)) {
      if (!isLinkValue(v)) continue;
      const from = String(v[0]);
      outEdges.get(from).push(id);
      indeg.set(id, indeg.get(id) + 1);
    }
  }

  // Kahn 拓扑排序：就绪节点里取签名最小者（签名相同则按 id，纯确定性用）
  const ready = ids.filter((id) => indeg.get(id) === 0);
  const order = [];
  while (ready.length) {
    let best = 0;
    for (let i = 1; i < ready.length; i++) {
      const ki = sigKey.get(ready[i]), kb = sigKey.get(ready[best]);
      if (ki < kb || (ki === kb && ready[i] < ready[best])) best = i;
    }
    const id = ready.splice(best, 1)[0];
    order.push(id);
    for (const to of outEdges.get(id)) {
      const d = indeg.get(to) - 1;
      indeg.set(to, d);
      if (d === 0) ready.push(to);
    }
  }
  const cyclic = order.length < ids.length;
  if (cyclic) {
    // 环（或环上游）剩下的节点：按签名序补在末尾，避免丢节点
    const rest = ids.filter((id) => !order.includes(id))
      .sort((a, b) => (sigKey.get(a) < sigKey.get(b) ? -1 : sigKey.get(a) > sigKey.get(b) ? 1 : (a < b ? -1 : a > b ? 1 : 0)));
    for (const id of rest) order.push(id);
  }

  // 结构签名相同的重复节点折叠到第一个出现者的序号
  const canonIndex = new Map();
  order.forEach((id, pos) => {
    const k = sigKey.get(id);
    if (!canonIndex.has(k)) canonIndex.set(k, pos);
  });

  const outNodes = order.map((id) => {
    const n = nodes.get(id);
    const inputs = {};
    for (const key of Object.keys(n.inputs).sort()) {
      const v = n.inputs[key];
      if (isLinkValue(v)) {
        inputs[key] = [REF_TAG, canonIndex.get(sigKey.get(String(v[0]))), v[1]];
      } else {
        inputs[key] = normValue(v);
      }
    }
    return { class_type: n.class_type, inputs };
  });
  return { nodes: outNodes, cyclic };
}

const KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
function keyPath(k) {
  return KEY_RE.test(k) ? k : `[${JSON.stringify(k)}]`;
}

function numClose(a, b) {
  if (a === b) return true;
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  return Math.abs(a - b) <= NUM_EPS * Math.max(1, Math.abs(a), Math.abs(b));
}

function diffValue(a, b, path) {
  if (typeof a === "number" && typeof b === "number") {
    return numClose(a, b) ? null : { path, expected: a, actual: b };
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return { path, expected: a, actual: b };
    if (a.length !== b.length) return { path: `${path}.length`, expected: a.length, actual: b.length };
    for (let i = 0; i < a.length; i++) {
      const d = diffValue(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (isObj(a) || isObj(b)) {
    if (!isObj(a) || !isObj(b)) return { path, expected: a, actual: b };
    for (const k of Object.keys(a)) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return { path: `${path}.${keyPath(k)}`, expected: a[k], actual: undefined };
    }
    for (const k of Object.keys(b)) {
      if (!Object.prototype.hasOwnProperty.call(a, k)) return { path: `${path}.${keyPath(k)}`, expected: undefined, actual: b[k] };
    }
    for (const k of Object.keys(a)) {
      const d = diffValue(a[k], b[k], `${path}.${keyPath(k)}`);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : { path, expected: a, actual: b };
}

/**
 * 两个 canonicalize() 结果的第一处差异；一致返回 null。
 * @returns {{path: string, expected: any, actual: any} | null}
 */
export function diffCanonical(a, b) {
  if (!isObj(a) || !isObj(b)) return { path: "", expected: a, actual: b };
  if (a.nodes.length !== b.nodes.length) {
    return { path: "nodes.length", expected: a.nodes.length, actual: b.nodes.length };
  }
  for (let i = 0; i < a.nodes.length; i++) {
    const na = a.nodes[i], nb = b.nodes[i];
    const tag = `nodes[${i}](${na.class_type})`;
    if (na.class_type !== nb.class_type) {
      return { path: `${tag}.class_type`, expected: na.class_type, actual: nb.class_type };
    }
    const ka = Object.keys(na.inputs);
    const kb = Object.keys(nb.inputs);
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(nb.inputs, k)) {
        return { path: `${tag}.inputs.${keyPath(k)}`, expected: na.inputs[k], actual: undefined };
      }
    }
    for (const k of kb) {
      if (!Object.prototype.hasOwnProperty.call(na.inputs, k)) {
        return { path: `${tag}.inputs.${keyPath(k)}`, expected: undefined, actual: nb.inputs[k] };
      }
    }
    for (const k of ka) {
      const d = diffValue(na.inputs[k], nb.inputs[k], `${tag}.inputs.${keyPath(k)}`);
      if (d) return d;
    }
  }
  return null;
}

function fmtVal(v) {
  if (v === undefined) return "（缺失）";
  if (Array.isArray(v) && v.length === 3 && v[0] === REF_TAG) return `@#${v[1]}:${v[2]}`;
  let s;
  try {
    s = JSON.stringify(v);
  } catch {
    s = String(v);
  }
  if (s === undefined) s = String(v);
  return s.length > 120 ? `${s.slice(0, 117)}…` : s;
}

// ════════════════════════════════════════════════════════════════════
// 运行器
// ════════════════════════════════════════════════════════════════════

function parseArgs(argv) {
  const out = { dirs: [], index: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir" || a === "-d") {
      const v = argv[i + 1];
      if (v && !v.startsWith("-")) { out.dirs.push(v); i += 1; }
    } else if (a === "--index") {
      out.index = true;
    } else if (a === "--help" || a === "-h") {
      out.help = true;
    }
  }
  return out;
}

function walkJson(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walkJson(p, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith(".json")) out.push(p);
  }
}

async function loadObjectInfo() {
  try {
    const res = await fetch(OBJECT_INFO_URL, { signal: AbortSignal.timeout(OBJECT_INFO_TIMEOUT_MS) });
    if (res && res.ok) {
      const data = await res.json();
      if (isObj(data) && Object.keys(data).length > 0) return { oi: data, from: `在线 GET ${OBJECT_INFO_URL}` };
    }
  } catch {
    /* 8188 不通就回落缓存 */
  }
  if (existsSync(OBJECT_INFO_CACHE)) {
    try {
      const j = JSON.parse(readFileSync(OBJECT_INFO_CACHE, "utf8"));
      if (isObj(j) && isObj(j.objectInfo) && Object.keys(j.objectInfo).length > 0) {
        return { oi: j.objectInfo, from: `缓存 ${OBJECT_INFO_CACHE}` };
      }
    } catch {
      /* 坏缓存按没有处理 */
    }
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const load = await loadObjectInfo();
  if (!load) {
    console.log(`SKIP  object_info 不可用：GET ${OBJECT_INFO_URL} 失败（${OBJECT_INFO_TIMEOUT_MS}ms 超时），且无缓存 ${OBJECT_INFO_CACHE}`);
    console.log("RESULT 0 passed, 0 failed");
    return 0;
  }
  const objectInfo = load.oi;
  const schemas = buildSchemas(objectInfo);

  const wantDirs = opts.dirs.length ? opts.dirs : [WORKFLOW_LIB];
  const dirs = wantDirs.filter((d) => existsSync(d));
  for (const d of wantDirs) if (!dirs.includes(d)) console.log(`SKIP  工作流目录不存在：${d}`);
  if (!dirs.length) {
    console.log("SKIP  没有可扫描的工作流目录（可用 --dir <目录> 指向工作流库）");
    console.log("RESULT 0 passed, 0 failed");
    return 0;
  }

  // 收集文件（按目录递归扫 *.json；--index 时再并入状态索引登记的全部路径）
  const files = [];
  const seenFiles = new Set();
  const addFile = (p) => {
    let key;
    try { key = resolve(p).toLowerCase(); } catch { key = String(p).toLowerCase(); }
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    files.push(p);
  };
  for (const d of dirs) {
    const found = [];
    walkJson(d, found);
    found.sort((a, b) => a.localeCompare(b));
    for (const f of found) addFile(f);
  }
  const dirFileCount = files.length;
  let indexNote = "";
  if (opts.index) {
    if (!existsSync(WORKFLOW_INDEX)) {
      indexNote = `；索引不存在：${WORKFLOW_INDEX}`;
    } else {
      try {
        const idx = JSON.parse(readFileSync(WORKFLOW_INDEX, "utf8"));
        const entries = Array.isArray(idx && idx.workflows) ? idx.workflows : [];
        let added = 0, missing = 0, noPath = 0;
        for (const w of entries) {
          const p = isObj(w) && typeof w.path === "string" ? w.path : "";
          if (!p) { noPath += 1; continue; }
          if (w.exists === false || !existsSync(p)) { missing += 1; continue; }
          const before = files.length;
          addFile(p);
          if (files.length > before) added += 1;
        }
        indexNote = `；索引 ${WORKFLOW_INDEX}：${entries.length} 条，补充 ${added} 个文件（索引标记不存在/磁盘缺失 ${missing}，无路径 ${noPath}）`;
      } catch (e) {
        indexNote = `；索引 ${WORKFLOW_INDEX} 读取失败：${String((e && e.message) || e)}`;
      }
    }
  }

  const displayOf = (p) => {
    for (const d of dirs) {
      const rel = relative(d, p);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/");
    }
    return String(p).replace(/\\/g, "/");
  };

  console.log(`对象信息：${load.from}（${Object.keys(objectInfo).length} 个节点类型）`);
  console.log(`工作流：${dirs.join("；")} → 扫描到 ${dirFileCount} 个 .json${indexNote}`);
  console.log("");

  const stats = { files: files.length, api: 0, ui: 0, other: 0, parseErrors: 0 };
  let converted = 0;
  let equal = 0;
  let passed = 0;
  let failed = 0;
  let warnEntries = 0;
  const failures = [];
  const warningCounts = new Map();

  for (const file of files) {
    const name = displayOf(file);
    let raw;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      stats.parseErrors += 1;
      failed += 1;
      const msg = `JSON 解析失败：${String((e && e.message) || e)}`;
      failures.push({ name, reason: msg });
      console.log(`FAIL wf ${name}  ${msg}`);
      continue;
    }
    if (isUiGraph(raw)) {
      stats.ui += 1;
      console.log(`SKIP wf ${name}（UI 格式工作流，跳过）`);
      continue;
    }
    if (!isApiPrompt(raw)) {
      stats.other += 1;
      console.log(`SKIP wf ${name}（非 API 格式，跳过）`);
      continue;
    }
    stats.api += 1;
    const originalApi = apiSource(raw);

    let api;
    let warnings;
    try {
      const graph = apiToGraph(raw, schemas);
      const ui = buildUiExport(graph, schemas);
      const out = uiToApi(ui, objectInfo);
      if (!isObj(out) || !isObj(out.api)) throw new Error("uiToApi 没有返回 api");
      api = out.api;
      warnings = Array.isArray(out.warnings) ? out.warnings.map((x) => String(x)) : [];
      converted += 1;
    } catch (e) {
      failed += 1;
      const msg = `转换异常：${String((e && e.message) || e)}`;
      failures.push({ name, reason: msg });
      console.log(`FAIL wf ${name}  ${msg}`);
      continue;
    }

    if (warnings.length) {
      warnEntries += 1;
      for (const w of warnings) warningCounts.set(w, (warningCounts.get(w) || 0) + 1);
    }

    try {
      const origCanon = canonicalize(originalApi);
      const backCanon = canonicalize(api);
      const diff = diffCanonical(origCanon, backCanon);
      if (!diff) {
        equal += 1;
        passed += 1;
        console.log(`PASS wf ${name}${warnings.length ? `  （warnings ${warnings.length}）` : ""}`);
      } else {
        failed += 1;
        const msg = `${diff.path}：原=${fmtVal(diff.expected)} → 回转=${fmtVal(diff.actual)}`;
        failures.push({ name, reason: msg });
        console.log(`FAIL wf ${name}  ${msg}`);
      }
    } catch (e) {
      failed += 1;
      const msg = `规范化比较异常：${String((e && e.message) || e)}`;
      failures.push({ name, reason: msg });
      console.log(`FAIL wf ${name}  ${msg}`);
    }
  }

  console.log("");
  console.log("──── 汇总 ────");
  console.log(`工作流文件 ${stats.files} 个：API 格式 ${stats.api}，UI 格式跳过 ${stats.ui}，非 API 跳过 ${stats.other}，JSON 解析失败 ${stats.parseErrors}`);
  console.log(`成功转换（apiToGraph → buildUiExport → uiToApi）：${converted}/${stats.api}`);
  console.log(`roundtrip 完全一致：${equal}/${stats.api}`);
  console.log(`有 warnings 的工作流：${warnEntries} 条（不同文本 ${warningCounts.size} 个）`);
  let shown = 0;
  for (const [text, n] of warningCounts) {
    if (shown >= 5) break;
    console.log(`  - [x${n}] ${text}`);
    shown += 1;
  }
  if (warningCounts.size > shown) console.log(`  … 其余 ${warningCounts.size - shown} 种未列出`);
  if (failures.length) {
    console.log(`FAIL 清单（${failures.length}）：`);
    for (const f of failures) console.log(`  - ${f.name}: ${f.reason}`);
  } else {
    console.log("FAIL 清单：无");
  }
  console.log(`RESULT ${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    if (import.meta.url === pathToFileURL(entry).href) return true;
  } catch {
    /* 落到 realpath 比较 */
  }
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = await main();
}
