/**
 * canvas-quick-wf.js —— 快捷画布的工作流分析 / 运行载荷组装（Host 侧，纯函数）
 *
 * 快捷画布从「4 个固定文生图模板」升级为「全部已存工作流」：
 *   1. analyzeWorkflow：读一份 API 格式工作流，回答前端「这个工作流能改什么、
 *      当前值是什么」——supports / values / kind / family / notes / warnings。
 *   2. planWorkflowRun：把快捷画布的 state 翻译成旧 patchWorkflow 认识的 payload
 *      （prompt / negative / seed / steps / cfg / width / height / prefix /
 *       refImages / overrides），并附上 Host 侧校验提示。
 *
 * 这里只做纯计算，不读盘、不联网、不直接调 patchWorkflow——文件路径白名单
 * 与 patchWorkflow 的复用都在 lib/canvas-routes.js 里完成，保证旧 /prompt-board/run
 * 的行为零改动。
 */

/** 参考图节点类型（与 index.js 的 REF_TYPES 保持同一份判据）。 */
export const REF_TYPES = /^(LoadImage|LoadImageMask|LoadImageOutput|VHS_LoadImagePath|Image Load)$/i;

/** 主模型加载节点：只认这三类；UpscaleModelLoader 等不算主模型。 */
const MODEL_LOADERS = [
  { re: /^UnetLoaderGGUF$/i, key: "unet_name" },
  { re: /^UNETLoader$/i, key: "unet_name" },
  { re: /^CheckpointLoaderSimple$/i, key: "ckpt_name" },
];

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function str(v) {
  return v === undefined || v === null ? "" : String(v);
}

/** 取路径最后一段（兼容 / 与 \），用于模型文件家族匹配。 */
function baseName(raw) {
  const s = str(raw);
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i < 0 ? s : s.slice(i + 1);
}

/** 数值兜底：缺失 / 空串 / 非有限数 → fallback。 */
function numOr(v, fallback) {
  if (v === undefined || v === null || v === "" || typeof v === "boolean" || Array.isArray(v)) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 输入值转文本：连线（数组）视为没有文本值。 */
function textOf(v) {
  if (Array.isArray(v)) return "";
  return v === undefined || v === null ? "" : String(v);
}

/** 这个输入是否是可写的字面值（不是连线）。 */
function writableKey(node, key) {
  if (!isObj(node) || !isObj(node.inputs) || !key) return false;
  if (!(key in node.inputs)) return false;
  return !Array.isArray(node.inputs[key]);
}

function inputOf(api, nodeId, key) {
  if (!nodeId || !key || !isObj(api)) return undefined;
  const nd = api[String(nodeId)];
  if (!isObj(nd) || !isObj(nd.inputs)) return undefined;
  return nd.inputs[key];
}

function numAt(api, nodeId, key) {
  const v = inputOf(api, nodeId, key);
  if (v === undefined || v === null || v === "" || typeof v === "boolean" || Array.isArray(v)) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** meta.notes 归一成字符串数组。 */
function normalizeNotes(v) {
  if (Array.isArray(v)) return v.map((x) => str(x)).filter((s) => s.trim() !== "");
  if (typeof v === "string" && v.trim()) return [v];
  return [];
}

/**
 * 工作流类别启发式（只看 id / name，外加 meta.needsRef 兜底，保证列表与详情一致）：
 *   upscale → inpaint → edit(face/cloth/edit) → pose → i2i → multistage → 需参考图=i2i → t2i
 *
 * 2026-12-20 修正：
 *   - edit 在前、inpaint 在后：换装类（14-sam-clothswap）虽然有遮罩，但语义是换装/改图，
 *     不应被遮罩节点抢成 inpaint；
 *   - edit 正则补「编辑」（MOSS-图像编辑 / MOSS-图像编辑-API 原先落到 i2i）；
 *   - 图里真有 LoadImageMask / SetLatentNoiseMask 的才按 inpaint 认（15/16/17 原先落到 i2i）。
 */
export function classifyKind(entry, meta) {
  const e = isObj(entry) ? entry : {};
  const raw = `${str(e.id)} ${str(e.name)}`.toLowerCase();
  if (/(upscale|超分)/.test(raw)) return "upscale";
  if (/(face|cloth|edit|换脸|换装|改图|编辑)/.test(raw)) return "edit";
  if (/(inpaint|重绘)/.test(raw)) return "inpaint";
  const nodeTypes = Array.isArray(e.graph && e.graph.nodes)
    ? e.graph.nodes.map((n) => str(n && n.type))
    : [];
  if (nodeTypes.some((t) => /^(?:LoadImageMask|SetLatentNoiseMask)$/i.test(t))) return "inpaint";
  if (/(pose|姿势)/.test(raw)) return "pose";
  if (/(i2i|img2img|图生图)/.test(raw)) return "i2i";
  if (/(stage|refine|hires|multistage|多阶段|dual)/.test(raw)) return "multistage";
  if (isObj(meta) && meta.needsRef === true) return "i2i";
  return "t2i";
}

/** 找主模型加载节点（UnetLoaderGGUF / UNETLoader / CheckpointLoaderSimple）。 */
export function findMainModelNode(api) {
  if (!isObj(api)) return { nodeId: "", key: "", current: "" };
  for (const spec of MODEL_LOADERS) {
    for (const [nodeId, nd] of Object.entries(api)) {
      if (!isObj(nd) || !isObj(nd.inputs)) continue;
      if (!spec.re.test(str(nd.class_type))) continue;
      if (!(spec.key in nd.inputs)) continue;
      return { nodeId: String(nodeId), key: spec.key, current: textOf(nd.inputs[spec.key]) };
    }
  }
  return { nodeId: "", key: "", current: "" };
}

/**
 * 找主采样节点：优先 entry.seedNode / stepsNode / cfgNode 指向的节点，
 * 找不到再退回图里第一个 KSampler / KSamplerAdvanced / SamplerCustom。
 */
export function findMainSamplerNode(api, entry) {
  if (!isObj(api)) return { nodeId: "", node: null };
  const e = isObj(entry) ? entry : {};
  const candidates = [e.seedNode, e.stepsNode, e.cfgNode].map((x) => str(x).trim()).filter(Boolean);
  for (const id of candidates) {
    const nd = api[id];
    if (isObj(nd) && isObj(nd.inputs)) return { nodeId: id, node: nd };
  }
  for (const [id, nd] of Object.entries(api)) {
    if (!isObj(nd) || !isObj(nd.inputs)) continue;
    if (/KSampler|SamplerCustom/i.test(str(nd.class_type))) return { nodeId: String(id), node: nd };
  }
  return { nodeId: "", node: null };
}

/** 用工作流主模型文件名反推 catalog 家族 id；匹配不到返回 ""。 */
export function matchFamily(catalog, modelName) {
  const target = baseName(modelName).toLowerCase();
  if (!target || !isObj(catalog)) return "";
  for (const f of Array.isArray(catalog.families) ? catalog.families : []) {
    if (!isObj(f)) continue;
    for (const m of Array.isArray(f.models) ? f.models : []) {
      const name = typeof m === "string" ? m : (isObj(m) ? str(m.name) : "");
      if (!name) continue;
      if (baseName(name).toLowerCase() === target) return str(f.id);
    }
  }
  return "";
}

/** 家族模型清单（兼容 models 是字符串数组或 {name} 对象数组）。 */
function familyModels(catalog, family) {
  if (!family || !isObj(catalog)) return [];
  const f = (Array.isArray(catalog.families) ? catalog.families : [])
    .find((x) => isObj(x) && str(x.id) === family);
  if (!f) return [];
  return (Array.isArray(f.models) ? f.models : [])
    .map((m) => (typeof m === "string" ? m : (isObj(m) ? str(m.name) : "")))
    .filter(Boolean);
}

/** 扫描参考图节点：[{nodeId,type,current,mask}]。 */
function collectRefs(api) {
  const out = [];
  if (!isObj(api)) return out;
  for (const [nodeId, nd] of Object.entries(api)) {
    if (!isObj(nd)) continue;
    const type = str(nd.class_type);
    if (!REF_TYPES.test(type)) continue;
    const inputs = isObj(nd.inputs) ? nd.inputs : {};
    const image = inputs.image;
    out.push({
      nodeId: String(nodeId),
      type,
      current: Array.isArray(image) ? "" : str(image),
      mask: /^LoadImageMask$/i.test(type),
    });
  }
  return out;
}

/** 扫描 LoRA 节点：[{nodeId,name,weight}]。 */
function collectLoras(api) {
  const out = [];
  if (!isObj(api)) return out;
  for (const [nodeId, nd] of Object.entries(api)) {
    if (!isObj(nd)) continue;
    if (!/LoraLoader/i.test(str(nd.class_type))) continue;
    const inputs = isObj(nd.inputs) ? nd.inputs : {};
    const rawW = inputs.strength_model !== undefined ? inputs.strength_model : (inputs.strength !== undefined ? inputs.strength : 1);
    out.push({
      nodeId: String(nodeId),
      name: textOf(inputs.lora_name),
      weight: numOr(rawW, 1),
    });
  }
  return out;
}

/**
 * 取工作流文件里的 API graph：兼容 { prompt: {...} } 包装，只保留同时有
 * class_type + inputs 的节点条目（顶层元数据键不会被当成节点提交）。
 * 原始 JSON 不是对象时返回 null。
 */
export function extractApiPrompt(raw) {
  if (!isObj(raw)) return null;
  const g = isObj(raw.prompt) ? raw.prompt : raw;
  if (!isObj(g)) return null;
  const out = {};
  for (const [id, nd] of Object.entries(g)) {
    if (!isObj(nd)) continue;
    if (typeof nd.class_type !== "string" || !isObj(nd.inputs)) continue;
    out[String(id)] = nd;
  }
  return out;
}

function entryWarnings(entry) {
  if (!isObj(entry) || !Array.isArray(entry.warnings)) return [];
  return entry.warnings
    .map((x) => {
      if (isObj(x)) return str(x.message || JSON.stringify(x));
      return str(x);
    })
    .filter((s) => s.trim() !== "");
}

/**
 * 分析一份 API 工作流，产出 quick-template 契约里的全部字段（不含 ok）。
 */
export function analyzeWorkflow({ entry, api, meta, catalog } = {}) {
  const e = isObj(entry) ? entry : {};
  const graph = isObj(api) ? api : {};
  const m = isObj(meta) ? meta : {};
  const id = str(e.id);
  const name = str(e.name) || id;
  const label = str(m.label).trim() || name;

  const refs = collectRefs(graph);
  const loras = collectLoras(graph);
  const modelNode = findMainModelNode(graph);
  const family = matchFamily(catalog, modelNode.current);
  let options = family ? familyModels(catalog, family) : [];
  if (!options.length && modelNode.current) options = [modelNode.current];

  const samplerNode = findMainSamplerNode(graph, e);
  const samplerInputs = samplerNode.node && isObj(samplerNode.node.inputs) ? samplerNode.node.inputs : {};
  const defaults = isObj(e.defaults) ? e.defaults : {};
  const entrySampler = isObj(e.sampler) ? e.sampler : {};

  const promptNode = str(e.promptNode).trim();
  const promptKey = str(e.promptKey).trim() || "prompt";
  const negNode = str(e.negNode).trim();
  const negKey = str(e.negKey).trim();
  const sizeNode = str(e.sizeNode).trim();
  const widthKey = str(e.widthKey).trim() || "width";
  const heightKey = str(e.heightKey).trim() || "height";
  const prefixNode = str(e.prefixNode).trim();
  const prefixKey = str(e.prefixKey).trim() || "filename_prefix";
  const seedNode = str(e.seedNode).trim();
  const seedKey = str(e.seedKey).trim() || "seed";
  const stepsNode = str(e.stepsNode).trim();
  const stepsKey = str(e.stepsKey).trim() || "steps";
  const cfgNode = str(e.cfgNode).trim();
  const cfgKey = str(e.cfgKey).trim() || "cfg";

  // seed/steps/cfg：节点当前值优先，缺失退回 entry.defaults
  const seed = numAt(graph, seedNode, seedKey) ?? numOr(defaults.seed, 0);
  const steps = numAt(graph, stepsNode, stepsKey) ?? numOr(defaults.steps, 0);
  const cfg = numAt(graph, cfgNode, cfgKey) ?? numOr(defaults.cfg, 0);
  // ComfyUI 在 cfg=1 时把 uncond 置空，负向分支数学上被丢弃。
  // supports.negative 表示「当前 cfg 下负向词真的会影响出图」：此时置 false 让 UI 不再
  // 摆一个填了也没用的负向输入；但 cfg 是画布可调项（旧画板 negDisabledFor 也按动态 cfg 判），
  // 所以额外给出 negativeReason，前端在用户把 CFG 调到 >1 后按动态 cfg 重新放开。
  // 只认图里实际读到的 cfg；读不到时不猜（避免拿 defaults.cfg 把负向误杀）。
  const cfgNow = numAt(graph, cfgNode, cfgKey);
  const negativeWritable = writableKey(graph[negNode], negKey);
  const negativeCfgBlocked = negativeWritable && cfgNow !== undefined && Math.abs(cfgNow - 1) < 1e-6;
  // width/height：sizeNode 当前值优先，没有 sizeNode 或读不到时用 defaults
  const width = (sizeNode ? numAt(graph, sizeNode, widthKey) : undefined) ?? numOr(defaults.width, 0);
  const height = (sizeNode ? numAt(graph, sizeNode, heightKey) : undefined) ?? numOr(defaults.height, 0);
  const samplerName = textOf(samplerInputs.sampler_name) || str(entrySampler.name);
  const scheduler = textOf(samplerInputs.scheduler) || str(entrySampler.scheduler);
  const denoise = numOr(samplerInputs.denoise, 1);

  const supports = {
    prompt: writableKey(graph[promptNode], promptKey),
    negative: negativeWritable && !negativeCfgBlocked,
    seed: writableKey(graph[seedNode], seedKey),
    steps: writableKey(graph[stepsNode], stepsKey),
    cfg: writableKey(graph[cfgNode], cfgKey),
    size: writableKey(graph[sizeNode], widthKey) && writableKey(graph[sizeNode], heightKey),
    prefix: writableKey(graph[prefixNode], prefixKey),
    lora: loras.length > 0,
    model: !!(modelNode.nodeId && modelNode.key && writableKey(graph[modelNode.nodeId], modelNode.key)),
    sampler: writableKey(samplerNode.node, "sampler_name"),
    scheduler: writableKey(samplerNode.node, "scheduler"),
    denoise: writableKey(samplerNode.node, "denoise"),
  };

  return {
    id,
    name,
    label,
    kind: classifyKind(e, m),
    baseModel: str(e.baseModel),
    family,
    notes: normalizeNotes(m.notes),
    // "" = 负向可用；"cfg1" = 有负向输入键但当前 cfg=1（数学上被丢弃，调高 CFG 后可恢复）；
    // "unavailable" = 没有可写的负向输入键（含单输出编码器共用节点）。
    negativeReason: negativeCfgBlocked ? "cfg1" : (negativeWritable ? "" : "unavailable"),
    supports,
    values: {
      prompt: {
        positive: textOf(inputOf(graph, promptNode, promptKey)),
        negative: textOf(inputOf(graph, negNode, negKey)),
      },
      sampler: { seed, steps, cfg, width, height, sampler: samplerName, scheduler, denoise },
      refs,
      loras,
      model: {
        current: modelNode.current,
        nodeId: modelNode.nodeId,
        key: modelNode.key,
        options,
      },
      prefix: textOf(inputOf(graph, prefixNode, prefixKey)),
    },
    warnings: entryWarnings(e),
  };
}

/** 数值输入是否可用（null / 空串 / 非有限数都不算）。 */
function validNum(v) {
  return v !== undefined && v !== null && v !== "" && typeof v !== "boolean" && !Array.isArray(v) && Number.isFinite(Number(v));
}

/**
 * 把快捷画布 state 组装成 patchWorkflow 的 payload + Host 侧校验提示。
 *
 * 契约：
 *   prompt/negative   ← state.prompt.positive / .negative（字符串；空串照样传，用于清空）
 *   seed/steps/cfg    ← state.sampler
 *   width/height      ← state.sampler（无 sizeNode 时 patchWorkflow 自动忽略）
 *   prefix            ← state.output.prefix
 *   refImages         ← state.refs（对象 nodeId→文件名；兼容 [{nodeId,file}]）
 *   overrides:
 *     state.wfLoras [{nodeId, weight}] → overrides[nodeId][strength_model|strength]（只改权重）
 *     state.wfModel 字符串 → overrides[model.nodeId][model.key]
 *     state.sampler.sampler/scheduler/denoise → 主采样节点的 sampler_name/scheduler/denoise
 */
export function planWorkflowRun({ entry, api, state, meta, catalog } = {}) {
  const e = isObj(entry) ? entry : {};
  const graph = isObj(api) ? api : {};
  const st = isObj(state) ? state : {};
  const analysis = analyzeWorkflow({ entry: e, api: graph, meta, catalog });
  const warnings = [];
  const overrides = {};

  const setOverride = (nodeId, key, value) => {
    if (!nodeId || !key || value === undefined || value === null) return;
    const id = String(nodeId);
    if (!isObj(overrides[id])) overrides[id] = {};
    overrides[id][key] = value;
  };

  // ── LoRA 权重 ─────────────────────────────────────────────────────────────
  if (st.wfLoras !== undefined && st.wfLoras !== null) {
    if (!Array.isArray(st.wfLoras)) {
      warnings.push("wfLoras 必须是数组，已忽略");
    } else {
      for (const item of st.wfLoras) {
        if (!isObj(item)) {
          warnings.push("wfLoras 项格式异常，已跳过");
          continue;
        }
        const nodeId = str(item.nodeId).trim();
        if (!nodeId) {
          warnings.push("wfLoras:缺 nodeId，已跳过");
          continue;
        }
        const node = graph[nodeId];
        if (!isObj(node) || !isObj(node.inputs)) {
          warnings.push(`wfLoras:节点 ${nodeId} 不存在，已跳过`);
          continue;
        }
        if (!/LoraLoader/i.test(str(node.class_type))) {
          warnings.push(`wfLoras:节点 ${nodeId} 不是 LoRA 节点，已跳过`);
          continue;
        }
        const inputs = node.inputs;
        const strengthKey = "strength_model" in inputs ? "strength_model" : ("strength" in inputs ? "strength" : "");
        if (!strengthKey) {
          warnings.push(`wfLoras:节点 ${nodeId} 没有 strength_model/strength 输入，已跳过`);
          continue;
        }
        if (!validNum(item.weight)) {
          warnings.push(`wfLoras:节点 ${nodeId} 的 weight 不是数字，已跳过`);
          continue;
        }
        // 只改强度，不改 lora_name（换 LoRA 文件不在本轮范围）
        setOverride(nodeId, strengthKey, Number(item.weight));
      }
    }
  }

  // ── 主模型覆盖 ────────────────────────────────────────────────────────────
  if (typeof st.wfModel === "string" && st.wfModel.trim()) {
    const mn = analysis.values.model;
    if (analysis.supports.model && mn.nodeId && mn.key) {
      setOverride(mn.nodeId, mn.key, st.wfModel.trim());
    } else {
      warnings.push("wfModel:该工作流没有可写的主模型节点，已忽略");
    }
  }

  // ── 采样器 / 调度器 / 重绘幅度 ────────────────────────────────────────────
  const s = isObj(st.sampler) ? st.sampler : {};
  const samplerNode = findMainSamplerNode(graph, e);
  const wantsSampler = (typeof s.sampler === "string" && s.sampler.trim() !== "")
    || (typeof s.scheduler === "string" && s.scheduler.trim() !== "")
    || (s.denoise !== undefined && s.denoise !== null && s.denoise !== "");
  if (samplerNode.nodeId) {
    if (typeof s.sampler === "string" && s.sampler.trim()) setOverride(samplerNode.nodeId, "sampler_name", s.sampler.trim());
    if (typeof s.scheduler === "string" && s.scheduler.trim()) setOverride(samplerNode.nodeId, "scheduler", s.scheduler.trim());
    if (s.denoise !== undefined && s.denoise !== null && s.denoise !== "") {
      if (validNum(s.denoise)) setOverride(samplerNode.nodeId, "denoise", Number(s.denoise));
      else warnings.push("sampler.denoise 不是数字，已忽略");
    }
  } else if (wantsSampler) {
    warnings.push("该工作流没有采样节点，sampler/scheduler/denoise 覆盖已跳过");
  }

  // ── 参考图 ────────────────────────────────────────────────────────────────
  let refImages;
  if (isObj(st.refs)) {
    const clean = {};
    for (const [nodeIdRaw, fileNameRaw] of Object.entries(st.refs)) {
      const nodeId = String(nodeIdRaw).trim();
      const fileName = typeof fileNameRaw === "string" ? fileNameRaw.trim() : "";
      if (!nodeId || !fileName) continue;
      const node = graph[nodeId];
      if (!isObj(node) || !REF_TYPES.test(str(node.class_type))) {
        warnings.push(`refs:节点 ${nodeId} 不是参考图节点，已跳过`);
        continue;
      }
      clean[nodeId] = fileName;
    }
    if (Object.keys(clean).length) refImages = clean;
  } else if (Array.isArray(st.refs)) {
    // 兼容前端误传数组形式 [{nodeId, file}]
    const clean = {};
    for (const item of st.refs) {
      if (!isObj(item)) continue;
      const nodeId = str(item.nodeId).trim();
      const fileName = typeof item.file === "string" ? item.file.trim() : "";
      if (!nodeId || !fileName) continue;
      const node = graph[nodeId];
      if (!isObj(node) || !REF_TYPES.test(str(node.class_type))) {
        warnings.push(`refs:节点 ${nodeId} 不是参考图节点，已跳过`);
        continue;
      }
      clean[nodeId] = fileName;
    }
    if (Object.keys(clean).length) refImages = clean;
  } else if (st.refs !== undefined && st.refs !== null) {
    warnings.push("refs 格式应为 { nodeId: 文件名 }，已忽略");
  }

  // ── 基础 payload ──────────────────────────────────────────────────────────
  const p = isObj(st.prompt) ? st.prompt : {};
  const out = isObj(st.output) ? st.output : {};
  const payload = {};
  if (typeof p.positive === "string") payload.prompt = p.positive;
  if (typeof p.negative === "string") payload.negative = p.negative;
  if (validNum(s.seed)) payload.seed = s.seed;
  if (validNum(s.steps)) payload.steps = s.steps;
  if (validNum(s.cfg)) payload.cfg = s.cfg;
  if (validNum(s.width)) payload.width = s.width;
  if (validNum(s.height)) payload.height = s.height;
  if (typeof out.prefix === "string" && out.prefix) payload.prefix = out.prefix;
  if (refImages) payload.refImages = refImages;
  if (Object.keys(overrides).length) payload.overrides = overrides;

  return { payload, warnings, analysis };
}
