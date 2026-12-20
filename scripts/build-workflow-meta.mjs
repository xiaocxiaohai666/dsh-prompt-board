/**
 * build-workflow-meta.mjs — 给提示词画板生成「工作流体检 + 中文功能标注」。
 *
 *   node scripts/build-workflow-meta.mjs            # 读 ComfyUI /object_info，产出 data/workflow-meta.json
 *   node scripts/build-workflow-meta.mjs --oi FILE   # 离线：用事先存好的 object_info.json
 *   node scripts/build-workflow-meta.mjs --help
 *
 * 路径不在源码里写死：环境变量 > 命令行 > 默认值，见 scripts/_args.mjs。
 *
 * 只读：读 data/workflows.json、读各工作流源文件、读 models/ 与 input/、GET ComfyUI /object_info。
 * 只写：data/workflow-meta.json。不改 workflows.json（那份由 build-workflows.mjs 负责）。
 *
 * 判定分三档：
 *   runnable —— 现在就能 POST /prompt 跑通
 *   fixable  —— 有具体可修的问题（缺参考图 / LoRA 路径分隔符写错 / 负向槽接错 / UI 格式需导出 API）
 *   broken   —— 结构性：节点类型在 0.43.0 不存在、模型文件缺失、LoRA 维度不匹配
 *
 * 关键事实（都是现场核过的，别凭记忆改）：
 *   - ComfyUI 的 COMBO 校验是严格等值（execution.py: `val not in combo_options`），
 *     而 lora_name 枚举用的是**反斜杠**（`Qwen-Image\xxx.safetensors`）。写成正斜杠必然 400。
 *   - UI 工作流里的 `widgets_values_named` 前端根本不认（core 前端 0 命中，只有
 *     ComfyUI_RandomPerson 的自定义 js 用到）。真实生效值只有 `widgets_values` 位置数组。
 *   - `definitions.subgraphs` 里的 uuid 是**子图定义**，不是缺失节点，必须展开后再体检。
 *   - index.js 对 format!=="api" 直接 400，对 disabled 直接 400。
 */
import {stateDir} from "../lib/storage.js";
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, printHelp, printEffective, comfyInner } from "./_args.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const WF_FILE = join(stateDir, "workflows.json");
const OUT_FILE = join(stateDir, "workflow-meta.json");

const SPEC = [
  {
    key: "comfyRoot",
    flag: "comfy-root",
    env: "PROMPT_BOARD_COMFY_ROOT",
    kind: "path",
    default: "D:\\ComfyUI",
    label: "ComfyUI 根",
    desc: "portable 外层 / ComfyUI_windows_portable / 内层 ComfyUI 都可以",
  },
  {
    key: "comfyInput",
    flag: "comfy-input",
    env: "PROMPT_BOARD_COMFY_INPUT",
    kind: "path",
    default: "",
    label: "ComfyUI input 目录",
    desc: "留空则用 <ComfyUI>/input",
  },
  {
    key: "comfyUrl",
    flag: "comfy-url",
    env: "PROMPT_BOARD_COMFY_URL",
    kind: "path",
    default: "http://127.0.0.1:8188",
    label: "ComfyUI API",
    desc: "读 /object_info 与 /system_stats",
  },
  {
    key: "oi",
    flag: "oi",
    env: "PROMPT_BOARD_OBJECT_INFO",
    kind: "path",
    default: "",
    label: "离线 object_info",
    desc: "给了就完全不联网，直接读这份 JSON",
  },
  {
    key: "wfFile",
    flag: "wf-file",
    env: "PROMPT_BOARD_WORKFLOWS_OUT",
    kind: "path",
    default: WF_FILE,
    label: "工作流清单",
    desc: "这份清单作为输入",
  },
  {
    key: "out",
    flag: "out",
    env: "PROMPT_BOARD_WORKFLOW_META_OUT",
    kind: "path",
    default: OUT_FILE,
    label: "输出文件",
    desc: "写到这里",
  },
];

const ARGS = parseArgs(SPEC, process.argv.slice(2), {
  script: "build-workflow-meta.mjs",
  description: "给每条工作流做体检 + 中文功能标注，写出 data/workflow-meta.json。",
});
if (ARGS.help) {
  printHelp(ARGS);
  process.exit(0);
}
printEffective(ARGS);

const COMFY_INNER = comfyInner(ARGS.values.comfyRoot);
const COMFY = ARGS.values.comfyUrl;
const MODELS = join(COMFY_INNER, "models");
const INPUT = ARGS.values.comfyInput || join(COMFY_INNER, "input");
const WF_FILE_IN = ARGS.values.wfFile;
const OUT_PATH = ARGS.values.out;

/** 模型类输入键 → models/ 下的候选子目录 */
const MODEL_DIRS = {
  ckpt_name: ["checkpoints"],
  lora_name: ["loras"],
  unet_name: ["diffusion_models", "unet"],
  vae_name: ["vae"],
  clip_name: ["text_encoders", "clip"],
  clip_vision_name: ["clip_vision"],
  control_net_name: ["controlnet"],
  upscale_model_name: ["upscale_models"],
  style_model_name: ["style_models"],
  gligen_name: ["gligen"],
};
const MODEL_KEYS = new Set(Object.keys(MODEL_DIRS));

/** SAM / GroundingDINO 的 model_name 落在各自目录 */
const MODEL_NAME_DIRS = {
  "SAMModelLoader (segment anything)": ["sam"],
  "GroundingDinoModelLoader (segment anything)": ["grounding-dino"],
  LoadMoGeModel: ["geometry_estimation"],
  SAM3DBody_Loader: ["geometry_estimation"],
};

const WIDGET_SCALARS = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COLOR"]);
/** 前端自定义 widget 类型（不是连线口）：画布状态、对比视图、画笔遮罩 */
const WIDGET_TYPES = new Set(["BOUNDING_BOXES", "IMAGECOMPARE", "PAINTER", "IMAGEUPLOAD", "AUDIOUPLOAD"]);
const SEED_WIDGETS = new Set(["seed", "noise_seed"]);

// ─────────────────────────── object_info ───────────────────────────

async function loadObjectInfo(offline) {
  if (offline) {
    if (!existsSync(offline)) throw new Error(`离线 object_info 不存在: ${offline}`);
    return { oi: JSON.parse(readFileSync(offline, "utf8")), source: `file:${offline}` };
  }
  let r;
  try {
    r = await fetch(`${COMFY}/object_info`, { signal: AbortSignal.timeout(180_000) });
  } catch (e) {
    // 连不上时把「怎么办」直接写在报错里，别让人对着 fetch failed 猜。
    throw new Error(
      `连不上 ComfyUI ${COMFY}（${e.message}）。` +
        `要么先启动 ComfyUI，要么用 --oi=<object_info.json> 离线跑（--comfy-url=... 可改地址）。`,
    );
  }
  if (!r.ok) throw new Error(`GET /object_info 返回 ${r.status}`);
  return { oi: await r.json(), source: "live:/object_info" };
}

async function comfyVersion() {
  try {
    const r = await fetch(`${COMFY}/system_stats`, { signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    return d?.system?.comfyui_version || "unknown";
  } catch {
    return "unknown";
  }
}

const hasType = (oi, t) => Object.prototype.hasOwnProperty.call(oi, t);
const requiredKeys = (oi, t) => Object.keys(oi[t]?.input?.required || {});
const optionalKeys = (oi, t) => Object.keys(oi[t]?.input?.optional || {});
const specOf = (oi, t, k) => oi[t]?.input?.required?.[k] ?? oi[t]?.input?.optional?.[k] ?? null;
const enumOf = (oi, t, k) => {
  const s = specOf(oi, t, k);
  if (!s) return null;
  if (Array.isArray(s[0])) return s[0];
  // v3 写法：["COMBO", { options: [...] }]
  if (String(s[0]) === "COMBO" && s[1] && Array.isArray(s[1].options)) return s[1].options;
  return null;
};
const outputsOf = (oi, t) => {
  const n = oi[t];
  if (!n) return null;
  if (Array.isArray(n.output_name)) return n.output_name;
  return Array.isArray(n.output) ? n.output : [];
};

/**
 * 一个节点类型在 UI 里占的 widget 位（顺序 = required 再 optional，跳过纯连线口）。
 * 除标准标量/COMBO 外，`socketless` 与自定义 `widgetType` 也算 widget ——
 * 例如 ImageCompare.compare_view (IMAGECOMPARE)、CreateBoundingBoxes.editor_state、
 * Painter.mask (PAINTER)。漏掉它们会把 widgets_values 整体错位。
 */
function widgetOrder(oi, type) {
  const out = [];
  for (const key of [...requiredKeys(oi, type), ...optionalKeys(oi, type)]) {
    const spec = specOf(oi, type, key);
    if (!spec) continue;
    const [t, opt] = spec;
    if (opt && opt.forceInput === true) continue;
    // COMFY_AUTOGROW_V3 是「一组 IMAGE 连线口」，不是 widget；COMFY_DYNAMICCOMBO_V3 是 widget
    if (String(t).includes("AUTOGROW")) continue;
    const isWidget =
      Array.isArray(t) || WIDGET_SCALARS.has(t) || WIDGET_TYPES.has(t) ||
      String(t) === "COMBO" || String(t).startsWith("COMFY_") ||
      Boolean(opt && (opt.socketless || opt.widgetType));
    if (!isWidget) continue;
    out.push(key);
    if (SEED_WIDGETS.has(key)) out.push("__control_after_generate__");
  }
  return out;
}

/** socketless 的必填输入由 UI 自己兜，不参与「必填缺失」判定 */
function isSocketless(oi, type, key) {
  const spec = specOf(oi, type, key);
  return Boolean(spec && spec[1] && spec[1].socketless);
}

// ─────────────────────────── 读取工作流本体 ───────────────────────────

function loadWorkflowBody(w) {
  if (!existsSync(w.path)) return { err: "file-missing" };
  let raw;
  try {
    raw = JSON.parse(readFileSync(w.path, "utf8"));
  } catch (e) {
    return { err: `json-parse:${e.message}` };
  }
  if (raw && raw.prompt && typeof raw.prompt === "object") return { prompt: raw.prompt, shape: "wrapped" };
  if (raw && Array.isArray(raw.nodes)) return { ui: raw, shape: "ui" };
  return { prompt: raw, shape: "bare" };
}

// ─────────────────────────── UI → 伪 API ───────────────────────────

/**
 * UI 工作流摊平成 { nodeId: { class_type, inputs } }。
 * widget 值按 widgetOrder 位置对齐 widgets_values（真实生效值）；
 * 同时用 widgets_values_named 做交叉核对，两边不一致就记进 conflicts。
 */
function uiToApi(ui, oi) {
  const defs = new Map();
  for (const sg of ui?.definitions?.subgraphs || []) defs.set(String(sg.id), sg);

  const api = {};
  const conflicts = [];
  const subgraphIds = new Set(defs.keys());

  /** 处理一批节点；links 必须是这一层的 links（子图有自己的连线表） */
  const walk = (list, links, prefix, linkScope) => {
    const linkById = new Map();
    for (const l of links || []) {
      if (Array.isArray(l)) linkById.set(l[0], { from: String(l[1]), slot: l[2] });
      else if (l && typeof l === "object") linkById.set(l.id, { from: String(l.origin_id), slot: l.origin_slot });
    }

    for (const n of list || []) {
      const type = String(n.type || "");
      if (["MarkdownNote", "Note", "Reroute", "PrimitiveNode"].includes(type)) continue;
      if (n.mode === 2 || n.mode === 4) continue; // muted / bypassed

      const id = prefix + String(n.id);
      const inputs = {};
      const wv = n.widgets_values;

      if (subgraphIds.has(type) && !prefix) {
        // 子图实例：实例上的 widget 值按子图 inputs 名对齐
        const sg = defs.get(type);
        const names = (sg.inputs || []).filter((x) => x && x.name).map((x) => x.name);
        if (Array.isArray(wv)) names.forEach((nm, i) => { if (i < wv.length) inputs[nm] = wv[i]; });
        // 实例的连线口（往子图里喂图/提示词）
        for (const inp of n.inputs || []) {
          if (inp.link == null) continue;
          const l = linkById.get(inp.link);
          if (l) inputs[inp.name] = [prefix + l.from, l.slot];
        }
        api[id] = { class_type: `__subgraph__${type}`, inputs, _subgraph: true };
        continue;
      }

      const order = hasType(oi, type) ? widgetOrder(oi, type) : null;
      if (order && Array.isArray(wv)) {
        order.forEach((key, i) => {
          if (key === "__control_after_generate__") return;
          if (i < wv.length) inputs[key] = wv[i];
        });
      } else if (wv !== undefined && !Array.isArray(wv) && n.inputs) {
        const only = (n.inputs || []).filter((x) => x.widget);
        if (only.length === 1) inputs[only[0].name] = wv;
      }

      // 连线口覆盖 widget 值
      for (const inp of n.inputs || []) {
        if (inp.link == null) continue;
        const l = linkById.get(inp.link);
        if (l) inputs[inp.name] = [prefix + l.from, l.slot];
      }

      // 交叉核对：named 与位置数组不一致 → 记录（named 前端不认，仅供人看）
      const named = n.widgets_values_named;
      if (named && typeof named === "object" && order) {
        for (const key of Object.keys(named)) {
          if (!(key in inputs)) continue;
          const a = named[key];
          const b = inputs[key];
          if (typeof a === "object" || typeof b === "object") continue;
          if (String(a) !== String(b)) conflicts.push(`${id}:${key} named=${a} 位置数组=${b}`);
        }
      }

      api[id] = { class_type: type, inputs, _scope: linkScope };
    }
  };

  walk(ui.nodes, ui.links, "", "root");
  for (const [id, sg] of defs) walk(sg.nodes, sg.links, `${id}/`, "subgraph");

  return { api, conflicts, subgraphIds, defs };
}

// ─────────────────────────── 模型 / 图片落盘核对 ───────────────────────────

function listDir(d) {
  try {
    return readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? listDir(join(d, e.name)).map((x) => join(e.name, x)) : [e.name]
    );
  } catch {
    return [];
  }
}

function diskModelNames(key, type) {
  const dirs = MODEL_NAME_DIRS[type] || MODEL_DIRS[key] || [];
  const out = [];
  for (const d of dirs) out.push(...listDir(join(MODELS, d)));
  return out;
}

const normPath = (s) => String(s).replace(/\//g, "\\").toLowerCase();

/**
 * 文件在不在盘上。三种写法都要认：
 *   - 带子目录：`Krea2\darkbrush.safetensors`（枚举里的标准写法）
 *   - 不带子目录：`moss_image_edit_lora_rank_64_bf16.safetensors`（UI 里常见，实际在 MOSS\ 下）
 *   - 分隔符写成正斜杠：`Qwen-Image/nsfw_qwen_21.safetensors`
 */
function fileOnDisk(key, type, value) {
  if (typeof value !== "string" || !value) return false;
  const want = normPath(value);
  const base = want.split("\\").pop();
  return diskModelNames(key, type).some((f) => {
    const n = normPath(f);
    return n === want || n.split("\\").pop() === base;
  });
}

function imageOnDisk(name) {
  if (typeof name !== "string" || !name) return false;
  return existsSync(join(INPUT, name));
}

// ─────────────────────────── 单条体检 ───────────────────────────

function inspect(w, oi) {
  const rec = {
    id: w.id,
    name: w.name,
    format: w.format,
    disabled: Boolean(w.disabled),
    shape: "",
    nodeCount: 0,
    missingNodes: [],
    missingFiles: [],
    missingImages: [],
    missingRequired: [],
    badLinks: [],
    conflicts: [],
    notes: [],
    negWire: null,
    needsRef: false,
    status: "runnable",
    reason: "",
    fix: "",
    patch: null,
    // 敏感内容适用性判定要用的三样现场数据，都是机检得出，不靠标签猜。
    loras: [],        // [{ name, strength }]
    base: "",         // unet_name / ckpt_name
    cfg: null,
    steps: null,
    sampler: "",
  };

  const body = loadWorkflowBody(w);
  if (body.err) {
    rec.status = "broken";
    rec.reason = `源文件读不到：${w.path}（${body.err}）`;
    rec.missingFiles.push(w.path);
    return rec;
  }
  rec.shape = body.shape;

  let prompt = body.prompt;
  let subgraphIds = new Set();
  if (body.ui) {
    const conv = uiToApi(body.ui, oi);
    prompt = conv.api;
    subgraphIds = conv.subgraphIds;
    rec.conflicts = conv.conflicts;
  }
  rec.nodeCount = Object.keys(prompt).length;

  const missingNodes = new Set();
  for (const [nid, node] of Object.entries(prompt)) {
    const type = node.class_type;
    if (node._subgraph) continue;
    if (!hasType(oi, type)) {
      // 子图定义不算缺失
      if (!subgraphIds.has(type)) missingNodes.add(type);
      continue;
    }
    const inp = node.inputs || {};

    // ── 敏感内容适用性要用的信号，全部取节点上的真实值 ──
    if (typeof inp.unet_name === "string" && inp.unet_name) rec.base = inp.unet_name;
    if (typeof inp.ckpt_name === "string" && inp.ckpt_name) rec.base = `ckpt:${inp.ckpt_name}`;
    if (/^LoraLoader/.test(type) && typeof inp.lora_name === "string") {
      rec.loras.push({ name: inp.lora_name, strength: typeof inp.strength_model === "number" ? inp.strength_model : 1 });
    }
    if (/^(KSampler|KSamplerAdvanced)$/.test(type)) {
      if (typeof inp.cfg === "number") rec.cfg = inp.cfg;
      if (typeof inp.steps === "number") rec.steps = inp.steps;
      if (typeof inp.sampler_name === "string") rec.sampler = inp.sampler_name;
    }

    // 必填输入齐全性（autogrow / socketless / v3 动态键 视为可省）
    for (const k of requiredKeys(oi, type)) {
      if (k in inp) continue;
      const spec = specOf(oi, type, k);
      if (spec && String(spec[0]).startsWith("COMFY_AUTOGROW")) continue;
      if (isSocketless(oi, type, k)) continue;
      // v3 动态组合键（如 sampling_mode.seed）由父键的 widget 自己带，不单独要求
      if (k.includes(".")) continue;
      rec.missingRequired.push(`${nid}.${k}`);
    }

    // 连线目标与输出槽
    for (const [k, v] of Object.entries(inp)) {
      if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "string" || typeof v[1] !== "number") continue;
      const src = prompt[v[0]];
      // 子图里的负 id 是「子图输入端口」，不是节点
      if (!src) {
        if (v[0].split("/").pop().startsWith("-")) continue;
        rec.badLinks.push(`${nid}.${k} → 节点 ${v[0]} 不存在`);
        continue;
      }
      if (src._subgraph) continue;
      if (hasType(oi, src.class_type)) {
        const outs = outputsOf(oi, src.class_type);
        if (outs && v[1] >= outs.length) {
          rec.badLinks.push(`${nid}.${k} → [${v[0]},${v[1]}] 越界（${src.class_type} 只有 ${outs.length} 个输出）`);
        }
      }
    }

    // 模型文件
    const modelKeys = new Set([...MODEL_KEYS]);
    if (MODEL_NAME_DIRS[type]) for (const d of MODEL_NAME_DIRS[type]) modelKeys.add("model_name");
    for (const k of modelKeys) {
      if (!(k in inp)) continue;
      const v = inp[k];
      if (typeof v !== "string") continue;
      if (k === "model_name" && !MODEL_NAME_DIRS[type]) continue;
      const en = enumOf(oi, type, k);
      const inEnum = en ? en.includes(v) : false;
      if (inEnum) continue;
      // 落盘核对：文件在，只是字符串写法不同（分隔符 / 子目录）→ 可修；文件不在 → 缺失
      const onDisk = fileOnDisk(k, type, v);
      rec.missingFiles.push(`${nid}.${k} = ${v}${onDisk ? "（文件在盘上，写法不匹配）" : "（盘上也没有）"}`);
    }

    // 参考图
    if (type === "LoadImage" && typeof inp.image === "string") {
      rec.needsRef = true;
      const en = enumOf(oi, "LoadImage", "image");
      const ok = en ? en.includes(inp.image) : imageOnDisk(inp.image);
      if (!ok) rec.missingImages.push(`${nid}.image = ${inp.image}`);
    }
    if (type === "LoadImageMask" && typeof inp.image === "string") {
      rec.needsRef = true;
      const en = enumOf(oi, "LoadImageMask", "image");
      const ok = en ? en.includes(inp.image) : imageOnDisk(inp.image);
      if (!ok) rec.missingImages.push(`${nid}.image = ${inp.image}（遮罩）`);
    }

    // 负向接线：接到的槽是不是 negative
    if ((type === "KSampler" || type === "KSamplerAdvanced") && Array.isArray(inp.negative)) {
      const srcId = inp[String("negative")][0];
      const slot = inp.negative[1];
      const src = prompt[srcId];
      if (src && !src._subgraph && hasType(oi, src.class_type)) {
        const outs = outputsOf(oi, src.class_type);
        const outType = (oi[src.class_type].output || [])[slot];
        if (outs && outs.length > 1) {
          rec.negWire = { from: srcId, slot, type: src.class_type, outName: outs[slot], outType };
          if (outType !== "CONDITIONING" || (outs[slot] && !/neg/i.test(outs[slot]))) {
            rec.notes.push(`负向接到 [${srcId},${slot}] = ${src.class_type}.${outs[slot] || outType}，不是 negative 槽`);
          }
        } else {
          // 单输出编码器：正负向各自接不同节点是正常的；只有同一节点、不同槽位才可疑
          const pos = Array.isArray(inp.positive) ? inp.positive : null;
          const sameNode = pos && String(pos[0]) === String(srcId);
          const sameSlot = sameNode && Number(pos[1]) === Number(slot);
          if (sameSlot) {
            rec.notes.push(`负向与正向都接 [${srcId},${slot}]（${src.class_type} 只有 1 个输出，自否定写法，正常）`);
          } else if (sameNode) {
            rec.notes.push(`负向接 [${srcId},${slot}]、正向接 [${pos.join(",")}]，同一节点不同槽但该节点只有 1 个输出`);
          } else if (pos) {
            if (src.class_type === "ConditioningZeroOut") {
              rec.notes.push(`负向走 [${srcId},0] 的 ConditioningZeroOut（强制清零），没有负向输入框可给`);
            } else {
              rec.notes.push(`负向走独立编码器 [${srcId},${slot}]（${src.class_type}），cfg>1 时真实生效`);
            }
          }
        }
      }
    }
  }
  rec.missingNodes = [...missingNodes];

  // widget 冲突（UI 格式专有）
  if (rec.conflicts.length) {
    rec.notes.push(`widgets_values_named 与位置数组不一致 ${rec.conflicts.length} 处（前端只认位置数组）`);
  }

  return rec;
}

// ─────────────────────────── 敏感内容适用性 ───────────────────────────
//
// 判据只用节点上的真实值：挂了哪个 LoRA、底座是谁、cfg 多少、负向接没接对。
// 不读提示词、不看文件名里的中文备注——那些会过期，也会骗人（见下方
// 「待修」三条的历史：文件早修好了，标签还挂着，就是因为判据是手写的）。
//
// 四档，含义是「这条链能不能把敏感内容画出来」，不是「该不该画」：
//   high    —— 有解禁 LoRA 或解禁底座，露骨描写能落地
//   mid     —— 只能画到裸露/身体/姿势，私处结构要另挂解剖 LoRA 才稳
//   low     —— 普通底模，敏感题材会被底模先验往回拉，露骨内容画不出
//   blocked —— 跑不起来（缺节点/缺模型/UI 格式），谈适配没有意义

/** 解禁向 LoRA：名字出现即认定能压低底模的审查倾向。名单来自实测，不用模糊正则硬凑。 */
const NSFW_LORAS = [
  "nsfw_qwen_21",
  "QWEN-2.1-Unchained-V1",
  "chatrlabs_qwen21_omni_uncensored",
  "f23gg_NSFW_Qwen_Lora",
  "krea2_nsfw_v02",
];

/** 结构向 LoRA：把私处/乳头画对，不解禁但也直接影响「能不能用」。 */
const ANATOMY_LORAS = [
  "p3x_qwen21_genitalia_anatomy_fix",
  "p3x_qwen21_tumblr_nudeshot_v3",
];

/** 只改风格、不改审查倾向的 LoRA（动漫/丝袜/换装/表情）。列出来是为了不把它们误判成解禁。 */
const STYLE_ONLY_LORAS = [
  "axiom_moss_anime",
  "krea2_darkbrush",
  "Krea2PersonalMix",
  "neo_cheongsam",
  "neo_tangzhuang",
  "xianxia_gufeng_meixue",
  "RealStockings_QWEN",
  "TheLook-Krea2Turbo",
  "k2_nice_body",
  "ausboss_qwen21_outfit_swap",
  "akhaliq_qwen21_multi_angles",
];

const baseOf = (s) => String(s || "").split("\\").pop().split("/").pop();
const hitList = (name, list) => list.some((x) => baseOf(name).toLowerCase().includes(x.toLowerCase()));

/**
 * @param {object} rec inspect() 的产出
 * @param {string} status 定档结果（blocked 时直接返回 blocked）
 */
function judgeSensitivity(rec, status) {
  const unlock = [];
  const anatomy = [];
  const style = [];
  for (const l of rec.loras) {
    if (hitList(l.name, NSFW_LORAS)) unlock.push(`${baseOf(l.name)}@${l.strength}`);
    else if (hitList(l.name, ANATOMY_LORAS)) anatomy.push(`${baseOf(l.name)}@${l.strength}`);
    else if (hitList(l.name, STYLE_ONLY_LORAS)) style.push(`${baseOf(l.name)}@${l.strength}`);
  }

  // 底座本身就带解禁倾向的：dirtyMoss（脏感写真底座）
  const baseUnlock = /dirtyMoss/i.test(rec.base);

  if (status === "broken") {
    return { level: "blocked", why: "工作流跑不起来，先修好再谈题材", unlock, anatomy, style, caveat: "" };
  }
  if (rec.format !== "api") {
    return { level: "blocked", why: "UI 格式，画板提交不了", unlock, anatomy, style, caveat: "" };
  }

  const score = (unlock.length ? 2 : 0) + (baseUnlock ? 2 : 0) + (anatomy.length ? 1 : 0);

  let level = "low";
  let why = "";
  if (score >= 2) {
    level = "high";
    const bits = [];
    if (unlock.length) bits.push(`解禁 LoRA ${unlock.join("、")}`);
    if (baseUnlock) bits.push(`解禁底座 ${baseOf(rec.base)}`);
    if (anatomy.length) bits.push(`结构 LoRA ${anatomy.join("、")}`);
    why = bits.join("；");
  } else if (score === 1) {
    level = "mid";
    why = `只有结构向 LoRA ${anatomy.join("、")}，没有解禁 LoRA，露骨描写会被底模往回拉`;
  } else {
    level = "low";
    why = style.length
      ? `挂的是风格向 LoRA（${style.join("、")}），不解禁`
      : "纯底模，无解禁倾向";
  }

  // 使用前提：负向要真生效得 cfg≥3 且接 negative 槽；这两条不成立时，
  // 用户填的负面词一条都不起作用，敏感题材更容易跑偏。
  const caveat = [];
  if (rec.cfg !== null && rec.cfg < 2) {
    caveat.push(`cfg=${rec.cfg}，负向分支被丢弃，负面词不生效`);
  }
  if (rec.negWire && rec.negWire.outName && !/neg/i.test(String(rec.negWire.outName))) {
    caveat.push(`负向接在 ${rec.negWire.type}.${rec.negWire.outName}，不是 negative 槽`);
  }

  return { level, why, unlock, anatomy, style, caveat: caveat.join("；") };
}

// ─────────────────────────── 人工判据表 ───────────────────────────
// 只写「证据之外的判断」：为什么是这个档、怎么修。证据由 inspect() 机检得出。

const LABELS = {
  // ComfyUI 默认空工作流（Z-Image 模板），缺模型且 disabled，只为消掉自检缺 label 提示
  "default-workflow": "通用·ComfyUI默认空工作流·不可用",
  "01-qwen-t2i": "真人·默认文生图最稳",
  "02-qwen-t2i-negcfg3": "真人·默认文生图负向版cfg3.0",
  "03-qwen-edit": "通用·指令改图（需参考图）",
  "04-qwen-edit-keep": "通用·低重绘保原图（需参考图）",
  "05-qwen-faceswap": "通用·双图换脸保面部（需参考图）",
  "06-qwen-inpaint": "通用·遮罩局部重绘（需参考图）",
  "07-qwen-refine-2stage": "通用·两段细化二次提细节",
  "08-krea-t2i": "真人·Krea2极速文生图8步",
  "09-moss-t2i": "真人·MOSS中文文字渲染50步",
  "09b-dirty-moss": "真人·脏感微调独立负向",
  "09c-dirty-moss-fast": "真人·脏感微调12步快出",
  "10-qwen-pose-ref": "真人·参考图锁姿势开箱可跑",
  "11-krea-i2i": "真人·Krea2图生图可调重绘（需参考图）",
  "12-sam-auto-inpaint-fast": "通用·SAM抠衣重绘12步快出（需参考图）",
  "12-sam-auto-inpaint": "通用·SAM自动抠衣重绘（需参考图）",
  "13-krea2-3stage": "真人·Krea2三段放大1248宽",
  "14-sam-clothswap": "通用·SAM抠衣换装强重绘（需参考图）",
  "14b-sam-clothswap-safe": "通用·换装保守版弱遮罩（需参考图）",
  "14c-sam-clothswap-nogrow": "通用·换装零扩边不羽化（需参考图）",
  "14d-sam-clothswap-softedge": "通用·换装柔边模糊过渡（需参考图）",
  "15-sam-bgswap": "通用·抠人换背景反遮罩（需参考图）",
  "16-sam-handfix": "通用·专修手部低重绘（需参考图）",
  "17-auto-undress-low": "通用·下半身重绘双遮罩（需参考图）",
  "17-auto-undress-up": "通用·上半身重绘双遮罩（需参考图）",
  "18-illustrious-checkpoint": "动漫·半写实厚涂·SDXL甜妹写真",
  "19-krea2-personalmix": "真人·Krea2换个人风格LoRA",
  "qwen21-mcnl": "真人·MCNL越狱版改Unchained解禁",
  "qwen21-negcfg3": "真人·Qwen越狱负向生效版cfg3.0",
  qwen21: "真人·Qwen越狱默认版",
  "moss-api": "真人·MOSS文生图25步标准版",
  "qwen21-api": "真人·Qwen旧版20步无LoRA",
  "MOSS-Base版-布局定位": "通用·MOSS布局定位基座仅UI",
  "moss-api-2": "通用·MOSS改图API版（ui2api转出）",
  "moss-api-3": "通用·MOSS扁平版50步API版（ui2api转出）",
  "moss-api-4": "通用·MOSS官方原版25步API版（ui2api转出）",
  "moss-base-api": "通用·MOSS基座文生图API版（ui2api转出）",
  "MOSS-Base版-文生图": "通用·MOSS基座文生图（UI原件，已转API）",
  "MOSS-图像编辑": "通用·MOSS改图（UI原件，已转API）",
  "MOSS-文生图-布局定位": "通用·MOSS画框布局仅UI不可用",
  "MOSS-文生图-扁平版": "通用·MOSS扁平版50步（UI原件，已转API）",
  "MOSS-文生图": "通用·MOSS官方原版25步（UI原件，已转API）",
  "MOSS-色彩深度控制": "通用·MOSS调色深控MoGe缺·不可用",
  "20-moss-anime": "动漫·MOSS赛璐璐主力LoRA版",
  "21-qwen-anime-hires": "动漫·Qwen动漫精修只提清晰度不改结构",
  "22-pose-photo": "真人·线稿锁姿势负向真生效",
  "23-pose-anime-moss": "动漫·线稿锁姿势赛璐璐16步",
  "24-aurora-dual": "真人·极光旧梦光影双采",
  "25-krea2-photo": "真人·Krea2+darkbrush写实默认",
  "26-krea2-cel": "动漫·Krea2裸底座赛璐璐",
  "27-moss-art": "插画·MOSS厚涂绘本",
  "28-krea2-bluehour": "场景·Krea2蓝调建筑夜景",
  "29-krea2-jade": "静物·Krea2青瓷静物",
  "30-moss-cloudferry": "绘本·MOSS云海飞船跨页",
  "31-aurora-original-dual": "动漫·极光造物成片默认（双采）",
  "32-aurora-single": "动漫·极光造物快速草稿（单采8步）",
  "33-aurora-i2i": "通用·极光旧梦图生图精修（需参考图）",
  "34-upscale-remacri": "通用·4K超分默认Remacri+lanczos（需参考图）",
};

/** 每条的人工结论：status 覆写 / reason / fix / 额外 notes。key 用 name（id 有重名）。 */
const VERDICTS = {
  "01-qwen-t2i": {
    notes: ["cfg=1.0，负向分支数学上被丢弃；要负向生效用 02"],
  },
  "02-qwen-t2i-negcfg3": {
    notes: ["cfg=3.0，负向 [4,1] 接的是 negative 槽，真正生效"],
  },
  "03-qwen-edit": {
    fix: "参考图走节点 10 的 image，现指 input\\photo_ref.png（已存在）；换自己的图就传进 input\\ 并改该节点的 image",
  },
  "04-qwen-edit-keep": {
    fix: "参考图走节点 10 的 image，现指 input\\photo_ref.png（已存在）；denoise 0.7 比 03 更保守，改动更小",
  },
  "05-qwen-faceswap": {
    fix: "两个 LoadImage 节点 10/12 现分别指 input\\photo_ref.png 与 input\\pose_ref.png（都已存在）；换图时改这两个节点的 image",
  },
  "06-qwen-inpaint": {
    fix: "节点 10 LoadImage 现指 input\\photo_ref.png、节点 14 LoadImageMask 现指 input\\pose_ref.png（都已存在）；换图时改这两个节点的 image（遮罩走 LoadImageMask，红色通道）",
  },
  "07-qwen-refine-2stage": {
    notes: ["两段 KSampler：节点 6 是 25 步初采，节点 32 是 12 步 denoise 0.35 细化；画板显示的是细化段"],
  },
  "08-krea-t2i": {
    notes: ["ConditioningZeroOut 空负向，没有负向输入框可给"],
  },
  "09-moss-t2i": {
    notes: [
      "JSON 实际就是 50 步 / cfg 3.0 / euler / simple，与扁平版官方参数一致，无需修",
      "旧文档说「API 格式文件是 25 步旧配置」——那句描述的是 moss-api（MOSS文生图(API格式).json），不是这一条",
    ],
  },
  "09b-dirty-moss": { notes: ["独立 CLIPTextEncode 负向，cfg 2.5 下真实生效"] },
  "09c-dirty-moss-fast": { notes: ["12 步快出，正负向都接独立编码器"] },
  "10-qwen-pose-ref": {
    notes: ["input\\pose_ref.png 已存在，可直接跑", "参考图走 TextEncodeQwenImage21 的 images.image_1"],
  },
  "11-krea-i2i": { fix: "参考图走节点 10 的 image，现指 input\\photo_ref.png（已存在）；denoise 0.6 可调" },
  "12-sam-auto-inpaint-fast": {
    // 2026-12-13 已修：原 SAM2 节点（DownloadAndLoadSAM2Model / Sam2Segmentation）
    // 本机没装，已换成 comfyui_segment_anything 的 SAMModelLoader + GroundingDino
    // 文字定位链路（节点 20/21/22，23.mask 接 22 slot 0），模型与节点本机都在。
    // 删掉写死的 reason，交给实时体检定档；节点 10 LoadImage 现指 input\photo_ref.png。
    // 2026-12-20：label 仍沿用旧的「节点缺失·不可用」，已与 runnable 状态矛盾，改回功能名。
    notes: ["已改用 SAM1+GroundingDino 文字定位（原 SAM2 节点本机未装）；节点 10 现指 input\\photo_ref.png（已存在），可直接跑"],
    fix: "节点 10 的 image 现指 input\\photo_ref.png（已存在）；换自己的图上传到 input\\ 并改该节点（SAM/GroundingDINO 模型与节点都已就位）",
  },
  "12-sam-auto-inpaint": { fix: "节点 10 的 image 现指 input\\photo_ref.png（已存在）；SAM/GroundingDINO 模型都已就位" },
  "13-krea2-3stage": { notes: ["8 步首采 → 12 步分段二采(start_at_step 6) → lanczos 放大到 1248×1824"] },
  "14-sam-clothswap": { fix: "节点 10 LoadImage 现指 input\\ref_a_green.png（已存在）；GrowMask expand=10 / Feather 12 是最强重绘那版" },
  "14b-sam-clothswap-safe": { fix: "节点 10 LoadImage 现指 input\\photo_ref.png（已存在）；expand=6、Feather 8、denoise 0.82" },
  "14c-sam-clothswap-nogrow": { fix: "节点 10 LoadImage 现指 input\\photo_ref.png（已存在）；expand=0、不羽化，遮罩边界最硬" },
  "14d-sam-clothswap-softedge": { fix: "节点 10 LoadImage 现指 input\\photo_ref.png（已存在）；遮罩经 ImageBlur(6,3) 再 ImageToMask 做柔边" },
  "15-sam-bgswap": { fix: "节点 10 LoadImage 现指 input\\landscape_snow__00001_.png（已存在）；人物遮罩经 InvertMask 取背景，expand=-4 内缩" },
  "16-sam-handfix": { fix: "节点 10 LoadImage 现指 input\\pose_ref.png（已存在）；denoise 0.55 只动遮罩内" },
  "17-auto-undress-low": { fix: "节点 10 LoadImage 现指 input\\photo_ref.png（已存在）；双遮罩（衣物 + 手部扣除）合成后重绘" },
  "17-auto-undress-up": { fix: "节点 10 LoadImage 现指 input\\photo_ref.png（已存在）；双遮罩（上衣 + 手部扣除）合成后重绘" },
  "18-illustrious-checkpoint": {
    notes: ["SDXL 整包 beretMixReal_v120VAE，CLIPSetLastLayer -2，euler_ancestral 30 步 cfg7"],
  },
  "19-krea2-personalmix": { notes: ["08 的底挂 Krea2PersonalMix @0.8，省掉 12.5GB 整包"] },
  "qwen21-mcnl": {
    // 2026-12-13 已修：原 qwen_MCNL_v1.0 实测 1680 张量 / (32,3072) = Qwen-Image 1.0 结构，
    // 挂 2.1（4096 维）必静默失效。节点 9 已换 Qwen-Image\QWEN-2.1-Unchained-V1（384 张量 / 4096 维），
    // strength 0.8；提交实测 node_errors={} 出图 success。
    notes: [
      "节点 9 已换 QWEN-2.1-Unchained-V1（4096 维真 2.1 件，原 MCNL 是 3072 维初代件）",
      "同目录备选解禁件：chatrlabs_qwen21_omni_uncensored（rank 128，更重）、f23gg_NSFW_Qwen_Lora",
    ],
  },
  "qwen21-negcfg3": {
    // 2026-12-11 现场复核：节点 9 的 lora_name 已是反斜杠写法，负向 [4,1] 接的就是
    // negative 槽，cfg=3.0。0.43.0 提交 probing 返回 node_errors={}，可直接跑。
    // 原 patch 是对旧文件的修补，现已无差异，删掉避免「改了也没变」的假动作。
    notes: ["节点 9 已是反斜杠 lora 名；负向 [4,1] 接 negative 槽，cfg=3.0 下真实生效"],
  },
  qwen21: {
    notes: [
      "节点 9 已是反斜杠 lora 名，可直接跑",
      "cfg=1.0，负向分支被丢弃；要负向生效用 qwen21-negcfg3",
    ],
  },
  "moss-api": { notes: ["带 SkipLayerGuidanceDiTSimple 单层 22（0→0.5），MOSS 官方跳层引导生效"] },
  "moss-api-3": {
    // 2026-12-20：ui2api 旧实现优先 widgets_values_named，把 UI 位置数组的
    // 50 步 / CFG 3.0 / euler / simple 转成了 named 里的 25 步 / 2.5 / er_sde。
    // 已修 ui2api（位置数组优先）并重转本 API 文件；此注留痕，防止再对不上。
    notes: ["50 步 / CFG 3.0 / euler / simple；2026-12-20 按 UI 位置数组重转（旧 API 误写成 25 步 / 2.5 / er_sde）"],
  },
  "qwen21-api": {
    // 2026-12-11 现场复核：节点 6 的 negative 已是 ["4",1]。这条比 01 号更旧——
    // 20 步 euler/simple、不挂 LoRA（model 直接接 ["1",0]），画质弱是设计如此，不是坏。
    notes: [
      "节点 6 的 negative 已是 [\"4\",1]，接的是 negative 槽",
      "比 01 号旧：20 步 / euler+simple / 不挂 LoRA，画质与细节都弱一档，调试用",
    ],
  },
  "MOSS-Base版-布局定位": {
    // 2026-12-13 已修：子图内 UNETLoader 的 moss_image_base_int8_convrot 已换成
    // 本机存在的 moss_image_sft_int8_convrot（官方说两者同 graph、edit LoRA 通用）。
    // 只剩 format=ui 这一条画板固有限制，不再是缺模型。
    fix: "在 ComfyUI 里打开后「导出(API)」另存为 api 格式；模型已就位（子图已改用 moss_image_sft_int8_convrot）",
    notes: ["2026-12-13：原缺失的 base 权重已换成本机 sft 版，模型不再缺"],
  },
  "MOSS-Base版-文生图": {
    fix: "已用 scripts/ui2api.mjs 转出 API 版：MOSS-Base版-文生图-API.json（实测 ComfyUI 接受）。这条 UI 原件留作存档",
    notes: ["2026-12-13：原缺失的 base 权重已换成本机 sft 版；同日 ui2api.mjs 转出 API 版并验证通过"],
  },
  "MOSS-图像编辑": {
    fix:
      "已用 scripts/ui2api.mjs 转出 API 版：MOSS-图像编辑-API.json（实测 ComfyUI 接受）。这条 UI 原件留作存档；换自己的图改 API 版里 LoadImage 的 image",
    notes: ["LoRA 用的是 MOSS\\moss_image_edit_lora_rank_64_bf16.safetensors，已在枚举里"],
  },
  "MOSS-文生图-布局定位": {
    fix: "只能留在 UI 里用：核心是 CreateBoundingBoxes 手动画框节点，它的必填输入是浏览器内存里的编辑器状态，无法序列化进 API",
    notes: ["bbox 布局链路：CreateBoundingBoxes → MOSSImageLayoutPrompt → 子图 positive；PE 默认关，否则会重写掉布局"],
  },
  "MOSS-文生图-扁平版": {
    fix: "已用 scripts/ui2api.mjs 转出 API 版：MOSS-文生图-扁平版-API.json（实测 ComfyUI 接受）。这条 UI 原件留作存档",
    notes: [
      "widgets_values_named 写的是 25/2.5/er_sde，位置数组是 50/3.0/euler/simple —— 前端不认 named，真实生效是 50/3.0/euler，与节点 82 的说明文字和 MOSS-Image-使用说明.md 一致",
      "已用位置数组核对：KSampler 节点 79 = 50 步 / cfg 3.0 / euler / simple / denoise 1 / 种子 fixed",
    ],
  },
  "MOSS-文生图": {
    fix: "已用 scripts/ui2api.mjs 转出 API 版：MOSS-文生图-API.json（实测 ComfyUI 接受）。这条 UI 原件留作存档",
    notes: ["官方原版 25 步 / 2.5 / er_sde，子图内 SLG 开关默认 false（跳层 22 未生效）"],
  },
  "MOSS-色彩深度控制": {
    reason:
      "① format=ui 不能提交 API；② 子图 Geometry Estimation (MoGe 3) 里 LoadMoGeModel 的 model_name 枚举是空数组（live /object_info options: []），models\\geometry_estimation\\ 下只有占位文件、没有 moge 权重，而该子图经节点 79 接进 MOSSImageControl.depth_map（不是挂着的装饰节点），缺权重跑不了；③ 节点 81 Painter 的 painter-81-1793022443249.png 不在 input\\，但该节点没有任何连线、不阻塞执行；节点 55 LoadImage 用的 photo_ref.png 已在 input\\",
    fix: "要跑得先补 MoGe 3 权重（moge_3_vitg_fp16.safetensors）到 models\\geometry_estimation\\，再在 ComfyUI 里「导出(API)」存成 api 格式",
  },
};

// ─────────────────────────── patch（只做纯数据修正） ───────────────────────────

/** 把 ResolutionSelector 的 (aspect_ratio, megapixels, multiple) 折成宽高 */
function resolveResolution(aspect, mp, multiple) {
  const m = /^(\d+):(\d+)/.exec(String(aspect || ""));
  if (!m) return null;
  const [rw, rh] = [Number(m[1]), Number(m[2])];
  const total = (Number(mp) || 1) * 1024 * 1024;
  const step = Math.max(8, Number(multiple) || 16);
  const rawW = Math.sqrt((total * rw) / rh);
  const rawH = (rawW * rh) / rw;
  const snap = (v) => Math.max(step, Math.round(v / step) * step);
  return { width: snap(rawW), height: snap(rawH) };
}

/** 从 UI 图里找宽高的真实来源（连线 → ResolutionSelector / EmptyXxxLatentImage） */
function resolveSizeFromUi(ui, oi, w) {
  const want = w.sizeNode ? String(w.sizeNode) : null;
  const nodeById = new Map((ui.nodes || []).map((n) => [String(n.id), n]));
  const links = new Map();
  for (const l of ui.links || []) if (Array.isArray(l)) links.set(l[0], { from: String(l[1]), slot: l[2] });

  // 1) sizeNode 自己的 widgets 里直接有宽高
  if (want && nodeById.has(want)) {
    const n = nodeById.get(want);
    const order = hasType(oi, n.type) ? widgetOrder(oi, n.type) : [];
    const vals = {};
    if (Array.isArray(n.widgets_values)) order.forEach((k, i) => { if (i < n.widgets_values.length) vals[k] = n.widgets_values[i]; });
    if (typeof vals.width === "number" && typeof vals.height === "number") {
      return { width: vals.width, height: vals.height, via: `${want}:${n.type}` };
    }
  }

  // 2) defaults 里的宽高是 [nodeId, slot] 连线 → 找源节点
  const d = w.defaults || {};
  const refs = [d.width, d.height].filter((x) => Array.isArray(x) && typeof x[0] === "string");
  if (refs.length) {
    const srcId = refs[0][0];
    const src = nodeById.get(srcId);
    if (src && src.type === "ResolutionSelector") {
      const order = widgetOrder(oi, "ResolutionSelector");
      const vals = {};
      if (Array.isArray(src.widgets_values)) order.forEach((k, i) => { if (i < src.widgets_values.length) vals[k] = src.widgets_values[i]; });
      const r = resolveResolution(vals.aspect_ratio, vals.megapixels, vals.multiple);
      if (r) return { ...r, via: `${srcId}:ResolutionSelector ${vals.aspect_ratio} / ${vals.megapixels}MP / ×${vals.multiple}` };
    }
  }
  return null;
}

function computePatch(w, prompt, ui, oi) {
  const patch = {};
  const d = w.defaults || {};
  const s = w.sampler || {};

  // ① KSampler 的 steps/cfg/sampler 与展示值不一致
  const node = prompt ? prompt[String(w.stepsNode || "")] : null;
  if (node && node.inputs) {
    const actual = {};
    if (typeof node.inputs.steps === "number") actual.steps = node.inputs.steps;
    if (typeof node.inputs.cfg === "number") actual.cfg = node.inputs.cfg;
    if (typeof node.inputs.sampler_name === "string") actual.sampler = node.inputs.sampler_name;
    if (typeof node.inputs.scheduler === "string") actual.scheduler = node.inputs.scheduler;
    const differs =
      (actual.steps !== undefined && actual.steps !== d.steps) ||
      (actual.cfg !== undefined && actual.cfg !== d.cfg) ||
      (actual.sampler !== undefined && actual.sampler !== s.name) ||
      (actual.scheduler !== undefined && actual.scheduler !== s.scheduler);
    if (differs) {
      patch.defaults = {};
      if (actual.steps !== undefined) patch.defaults.steps = actual.steps;
      if (actual.cfg !== undefined) patch.defaults.cfg = actual.cfg;
      if (actual.sampler !== undefined || actual.scheduler !== undefined) {
        patch.sampler = { name: actual.sampler ?? s.name, scheduler: actual.scheduler ?? s.scheduler };
      }
    }
  }

  // ② 宽高是连线数组（UI 格式常见）→ 折成真实像素
  const widthIsRef = Array.isArray(d.width);
  const heightIsRef = Array.isArray(d.height);
  if (widthIsRef || heightIsRef) {
    const size = ui ? resolveSizeFromUi(ui, oi, w) : null;
    if (size) {
      patch.defaults = { ...(patch.defaults || {}), width: size.width, height: size.height };
      patch.sizeNote = `宽高原为连线引用，已按 ${size.via} 折成 ${size.width}×${size.height}`;
    }
  }

  // ③ 显式补丁（lora 名 / 负向接线），由 VERDICTS 提供
  const v = VERDICTS[w.name] || VERDICTS[w.id] || {};
  if (v.patch) Object.assign(patch, v.patch);

  return Object.keys(patch).length ? patch : null;
}

// ─────────────────────────── 主流程 ───────────────────────────

function countHan(s) {
  return (String(s).match(/[\u4e00-\u9fff]/g) || []).length;
}

async function main() {
  const { oi, source } = await loadObjectInfo(ARGS.values.oi);
  const version = await comfyVersion();
  if (!existsSync(WF_FILE_IN)) {
    throw new Error(`工作流清单不存在: ${WF_FILE_IN}（先跑 scripts/build-workflows.mjs）`);
  }
  const data = JSON.parse(readFileSync(WF_FILE_IN, "utf8"));
  const list = Array.isArray(data) ? data : data.workflows || [];

  const items = [];
  const idCount = new Map();
  for (const w of list) idCount.set(w.id, (idCount.get(w.id) || 0) + 1);
  const staleLabels = [];

  for (const w of list) {
    const rec = inspect(w, oi);
    const v = VERDICTS[w.name] || VERDICTS[w.id] || {};

    // ── 定档 ──
    let status = "runnable";
    let reason = "";
    let fix = "";

    const structBroken = rec.missingNodes.length > 0 || rec.missingFiles.some((f) => f.includes("盘上也没有"));
    if (v.reason) { status = "broken"; reason = v.reason; }
    else if (structBroken) { status = "broken"; reason = ""; }
    else if (rec.missingFiles.length) status = "fixable";
    else if (rec.missingImages.length) status = "fixable";
    else if (rec.format !== "api") status = "fixable";
    else if (rec.badLinks.length || rec.missingRequired.length) status = "fixable";
    else if (rec.negWire && rec.negWire.outType && rec.negWire.outType !== "CONDITIONING") status = "fixable";
    else if (v.status) status = v.status;

    if (!reason) {
      const bits = [];
      if (rec.missingNodes.length) bits.push(`节点类型未注册：${rec.missingNodes.join("、")}`);
      const gone = rec.missingFiles.filter((f) => f.includes("盘上也没有"));
      const mism = rec.missingFiles.filter((f) => f.includes("写法不匹配"));
      if (gone.length) bits.push(`模型文件缺失：${gone.join("；")}`);
      if (mism.length) bits.push(`模型名写法不匹配枚举：${mism.join("；")}`);
      if (rec.missingImages.length) bits.push(`参考图不在 input\\：${rec.missingImages.join("；")}`);
      if (rec.badLinks.length) bits.push(`连线异常：${rec.badLinks.join("；")}`);
      if (rec.missingRequired.length) bits.push(`必填输入缺失：${rec.missingRequired.join("、")}`);
      if (rec.format !== "api") bits.push(`format=${rec.format}，画板只提交 api 格式`);
      reason = bits.join("；");
    }
    if (!fix && status !== "runnable") {
      if (v.fix) fix = v.fix;
      else if (rec.missingImages.length) fix = `把 ${rec.missingImages.map((x) => x.split(" = ")[1]).join("、")} 上传到 ${INPUT}\\`;
      else if (rec.missingFiles.length) fix = `修正 ${rec.missingFiles.join("；")} 指向的模型名`;
      else if (rec.format !== "api") fix = "在 ComfyUI 里「导出(API)」存成 api 格式，再把 format 改成 api";
    }

    // ── label ──
    const label = LABELS[w.id] || LABELS[w.name] || "";
    if (countHan(label) > 18) rec.notes.push(`label 超 18 汉字：${countHan(label)}`);

    // 「·待修」必须由机检撑腰，否则就是过期标签。
    // 2026-12-11 的三条事故：文件早修好了，标签还挂着 ·待修，
    // 因为判断是手写的、没有任何东西会去撤销它。这里加一道硬闸：
    // 标了待修但 status===runnable、且 patch 为空、且 fix 为空 → 自检失败。
    const claimsPending = /待修/.test(label);
    const hasRealProblem = status !== "runnable" || Boolean(v.fix) || Boolean(v.patch);
    // 其它「结论性后缀」同样要有机检依据，否则手写的标签会在文件修好后继续骗人。
    // 2026-12-20 实测：12-sam-auto-inpaint-fast 早在 12-13 修好（status=runnable、
    // missingNodes=[]），label 却还挂着 ·不可用——旧闸门只查「待修」，漏了它。
    const claimsUnavailable = /不可用/.test(label);
    const claimsUiOnly = /仅UI/.test(label);
    const claimsNeedsRef = /需参考图/.test(label);

    // ── patch ──
    let promptForPatch = null;
    let uiForPatch = null;
    try {
      const b = loadWorkflowBody(w);
      if (b.prompt) promptForPatch = b.prompt;
      if (b.ui) uiForPatch = b.ui;
    } catch { /* ignore */ }
    const patch = computePatch(w, promptForPatch, uiForPatch, oi);

    const extraNotes = [...(v.notes || [])];
    if (idCount.get(w.id) > 1) {
      extraNotes.push(`id 与另外 ${idCount.get(w.id) - 1} 条重名（同名不同文件），接线时按 name 区分`);
    }
    if (w.disabled) extraNotes.push("workflows.json 里已标 disabled，index.js 会直接 400");

    const sensitivity = judgeSensitivity(rec, status);

    items.push({
      id: w.id,
      key: `${w.id}::${w.name}`,
      name: w.name,
      label,
      status,
      sensitivity,
      needsRef: rec.needsRef,
      format: rec.format,
      disabled: rec.disabled,
      reason,
      fix,
      patch,
      missingNodes: rec.missingNodes,
      missingFiles: rec.missingFiles,
      missingImages: rec.missingImages,
      notes: [...new Set([...rec.notes, ...extraNotes])],
      path: w.path,
    });

    // 过期标签闸门：待修却没有可修之事 → 记进自检
    if (claimsPending && !hasRealProblem && !patch) {
      staleLabels.push(`${w.name}：label 写了「待修」，但 status=runnable 且 fix/patch 全空`);
    }
    // 「不可用」却在体检里 runnable → 标签过期（broken/fixable 才算真不可用）
    if (claimsUnavailable && status === "runnable") {
      staleLabels.push(`${w.name}：label 写了「不可用」，但体检 status=runnable`);
    }
    // 「仅UI」却已经是 api 格式 → 标签过期
    if (claimsUiOnly && rec.format === "api") {
      staleLabels.push(`${w.name}：label 写了「仅UI」，但 format=api`);
    }
    // 「需参考图」却没有 LoadImage/LoadImageMask → 标签过期
    if (claimsNeedsRef && !rec.needsRef) {
      staleLabels.push(`${w.name}：label 写了「需参考图」，但体检没有参考图节点（needsRef=false）`);
    }
  }

  const stats = { runnable: 0, fixable: 0, broken: 0 };
  for (const it of items) stats[it.status] = (stats[it.status] || 0) + 1;

  const sensStats = { high: 0, mid: 0, low: 0, blocked: 0 };
  for (const it of items) if (it.sensitivity) sensStats[it.sensitivity.level] = (sensStats[it.sensitivity.level] || 0) + 1;

  const collisions = {};
  for (const [id, n] of idCount) if (n > 1) collisions[id] = n;

  const out = {
    generatedAt: new Date().toISOString(),
    comfyVersion: version,
    objectInfoCount: Object.keys(oi).length,
    objectInfoSource: source,
    stats,
    sensStats,
    total: items.length,
    idCollisions: collisions,
    sensRule: "high=有解禁 LoRA 或解禁底座；mid=只有结构向 LoRA；low=纯底模或只有风格向 LoRA；blocked=跑不起来。判据只看节点上的真实值（lora_name / unet_name / ckpt_name / cfg / 负向槽），不读提示词与文件名备注。caveat 记「负向是否真生效」这类使用前提。",
    labelRule: "英文名旁边的小括号内容，≤18 汉字；首段为风格/主题前缀（真人· / 动漫· / 通用·，主题类可用 插画· / 场景· / 静物· / 绘本·），个别可加限定（如 动漫·半写实厚涂），后接功能描述；不可跑标 ·不可用 / ·仅UI / ·待修，需参考图标（需参考图）——这些结论性后缀必须有机检依据，见 staleLabels 闸门",
    staleLabels,
    items,
  };

  writeFileSync(OUT_PATH, JSON.stringify(out, null, 2), "utf8");

  // 自检
  const problems = [];
  if (items.length !== list.length) problems.push(`条目数 ${items.length} ≠ 源 ${list.length}`);
  for (const it of items) if (!it.label) problems.push(`${it.id} 缺 label`);
  if (stats.runnable + stats.fixable + stats.broken !== list.length) problems.push("stats 不等于总数");
  if (stats.runnable + stats.fixable + stats.broken !== items.length) problems.push("stats 不等于条目数");
  for (const s of staleLabels) problems.push(`过期标签：${s}`);
  const noSens = items.filter((it) => !it.sensitivity);
  if (noSens.length) problems.push(`缺 sensitivity 字段：${noSens.map((x) => x.name).join("、")}`);

  console.log(`object_info: ${Object.keys(oi).length} 个节点类型（${source}）`);
  console.log(`ComfyUI: ${version}`);
  console.log(`条目: ${items.length}  runnable=${stats.runnable} fixable=${stats.fixable} broken=${stats.broken}`);
  console.log(`敏感适用: high=${sensStats.high} mid=${sensStats.mid} low=${sensStats.low} blocked=${sensStats.blocked}`);
  console.log(`重名 id: ${Object.keys(collisions).length ? JSON.stringify(collisions) : "无"}`);
  console.log(`写出: ${OUT_PATH}`);
  if (problems.length) {
    console.log("");
    for (const p of problems) console.log("SELFCHECK FAIL " + p);
    process.exit(1);
  }
  console.log("自检通过");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
