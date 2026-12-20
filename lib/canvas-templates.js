/**
 * canvas-templates.js —— 画布家族模板：state → ComfyUI API prompt
 *
 * 定位：画布固定五类节点（提示词 / 底模 / LoRA×N / 采样 / 输出），由这里按
 * 底模家族生成可直接 POST /prompt 的 API 格式 JSON。不做通用图编辑器转换——
 * 每家族一条节点链，节点 id 尽量沿用本机工作流库原工作流（Qwen 02 / MOSS 09 /
 * Krea2 08 / 通用 18），这样旧画板的四档指纹（index.js matchWorkflow）仍能认领。
 *
 * 与工作流库原图的对应（本机 D:\vibe-coding\生图\工作流库，2026-12-20 核对）：
 *   qwen-image-2.1 → Qwen/02-qwen-t2i-negcfg3.json
 *   moss-image     → MOSS/09-moss-t2i.json
 *   krea2          → Krea2/08-krea-t2i.json
 *   sd15           → 通用/18-illustrious-checkpoint.json
 *
 * 全部纯函数、无 IO、无第三方依赖。
 */

import { randomInt } from "node:crypto";

/** 支持的底模家族（顺序即前端展示顺序）。 */
export const FAMILY_IDS = ["qwen-image-2.1", "moss-image", "krea2", "sd15"];

/**
 * 4 个文生图模板。
 * defaults 取自本机工作流库对应原图的参数（尺寸/步数/cfg/sampler/scheduler/denoise）。
 * negativeSupport=false 的家族把负向固定接 ConditioningZeroOut（与导出工作流一致）。
 */
export const TEMPLATES = [
  {
    id: "qwen-image-2.1/t2i",
    family: "qwen-image-2.1",
    label: "Qwen-Image-2.1 · 文生图",
    negativeSupport: true,
    defaults: { width: 832, height: 1216, steps: 25, cfg: 3, sampler: "er_sde", scheduler: "beta", denoise: 1 },
  },
  {
    id: "moss-image/t2i",
    family: "moss-image",
    label: "MOSS-Image · 文生图",
    negativeSupport: false,
    defaults: { width: 1024, height: 1024, steps: 50, cfg: 3, sampler: "euler", scheduler: "simple", denoise: 1 },
  },
  {
    id: "krea2/t2i",
    family: "krea2",
    label: "Krea2 turbo · 文生图",
    negativeSupport: false,
    defaults: { width: 832, height: 1216, steps: 8, cfg: 1, sampler: "euler", scheduler: "simple", denoise: 1 },
  },
  {
    id: "sd15/t2i",
    family: "sd15",
    label: "SD1.5 · 文生图",
    negativeSupport: true,
    defaults: { width: 832, height: 1216, steps: 30, cfg: 7, sampler: "euler_ancestral", scheduler: "normal", denoise: 1 },
  },
];

/**
 * catalog 缺失（或未提供该家族模型清单）时，按家族兜底的主模型文件名。
 * 这些值与随包 data/canvas-catalog.json 的 models[0] 一致；有 catalog 时以 catalog 为准。
 */
const FALLBACK_MODELS = {
  "qwen-image-2.1": "qwen-image-2.1-UC-Q4_K_M.gguf",
  "moss-image": "moss_image_sft_int8_convrot.safetensors",
  krea2: "krea2_turbo_fp8_scaled.safetensors",
  sd15: "beretMixReal_v120VAE.safetensors",
};

/** 各家族固定配套件（与工作流库原图逐字一致；需要换配套件时另开模板，不在 state 里改）。 */
const CLIP_SPEC = {
  "qwen-image-2.1": { clip_name: "qwen3vl_8b_int8_convrot.safetensors", type: "qwen_image", device: "default" },
  "moss-image": { clip_name: "qwen3.5_9b_w4a8_gptq.safetensors", type: "moss_image", device: "default" },
  krea2: { clip_name: "qwen3vl_4b_fp8_scaled.safetensors", type: "krea2", device: "default" },
};
const VAE_NAME = {
  "qwen-image-2.1": "qwen_image_2.1_vae_bf16.safetensors",
  "moss-image": "flux2-vae_small.safetensors",
  krea2: "qwen_image_vae.safetensors",
};

/** 构造带稳定错误码的 Error。调用方（路由层）按 err.code 映射错误响应。 */
function templateError(code, message) {
  const err = new Error(message);
  err.name = "CanvasTemplateError";
  err.code = code;
  return err;
}

/** 去掉首尾空格的字符串，非字符串/空串返回 ""。 */
function cleanStr(v) {
  return typeof v === "string" ? v.trim() : "";
}

/** 数值兜底：缺失/非有限数 → fallback，否则 Number(v)。 */
function numOr(v, fallback) {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** 尺寸：64..4096 且向下取到 8 的倍数。 */
function clampDim(v, fallback) {
  const n = clamp(numOr(v, fallback), 64, 4096);
  return Math.floor(n / 8) * 8;
}

/** 取 catalog 里某家族的条目（catalog 缺失/格式不对返回 null，不抛）。 */
function catalogFamily(catalog, family) {
  const list = Array.isArray(catalog?.families) ? catalog.families : [];
  return list.find((f) => f && f.id === family) || null;
}

/**
 * 生成 LoRA 链：节点 20, 21, 22… 依次 LoraLoaderModelOnly。
 * 链首 model 是 startRef（["1", 0]），每节 strength_model = weight，返回链尾引用。
 */
function buildLoraChain(loras, startRef) {
  const nodes = [];
  let prev = startRef;
  let nextId = 20;
  for (const l of loras) {
    const id = String(nextId);
    nextId += 1;
    nodes.push([
      id,
      {
        class_type: "LoraLoaderModelOnly",
        inputs: { model: prev, lora_name: l.name, strength_model: l.weight },
      },
    ]);
    prev = [id, 0];
  }
  return { nodes, tailRef: prev };
}

/**
 * 把画布 state 变成某个家族模板的 ComfyUI API prompt。
 *
 * state 契约：
 *   { templateId, family, base:{family, model}, prompt:{positive, negative},
 *     loras:[{name, weight}], sampler:{width,height,steps,cfg,sampler,scheduler,seed,denoise},
 *     output:{prefix} }
 *
 * 校验失败抛 Error，err.code 为稳定码：
 *   missing_canvas_state —— state 缺失/不是对象，或既没 templateId 也没 family
 *   unknown_template     —— 模板 id 不存在，或 family / base.family 与模板不一致
 *   unknown_base_model   —— base.model 不在 catalog 该家族的 models 里
 *
 * @param {object} state
 * @param {object} [catalog] data/canvas-catalog.json 的内容；缺失时只跳过模型清单校验
 * @returns {{api: object, warnings: string[], templateId: string, family: string}}
 */
export function buildQuickPrompt(state, catalog) {
  // ── 1. state 基本形状与模板解析 ──
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw templateError("missing_canvas_state", "缺少画布 state（需要对象）");
  }
  const stateFamily = cleanStr(state.family);
  const baseFamilyInput = cleanStr(state.base?.family);
  const templateIdInput = cleanStr(state.templateId);
  if (!templateIdInput && !stateFamily && !baseFamilyInput) {
    throw templateError("missing_canvas_state", "state 缺少 templateId / family，无法确定模板");
  }

  const familyHint = stateFamily || baseFamilyInput;
  const templateId = templateIdInput || `${familyHint}/t2i`;
  const template = TEMPLATES.find((t) => t.id === templateId);
  if (!template) {
    throw templateError("unknown_template", `未知模板：${templateId}`);
  }
  const family = template.family;
  if (stateFamily && stateFamily !== family) {
    throw templateError("unknown_template", `family（${stateFamily}）与模板 ${templateId} 不一致`);
  }
  if (baseFamilyInput && baseFamilyInput !== family) {
    throw templateError("unknown_template", `base.family（${baseFamilyInput}）与模板 ${templateId} 不一致`);
  }

  // ── 2. 底模；缺省取 catalog 该家族第一个模型，不在清单里就报 unknown_base_model ──
  const famEntry = catalogFamily(catalog, family);
  const catalogModels = Array.isArray(famEntry?.models)
    ? famEntry.models.filter((m) => typeof m === "string" && m)
    : [];
  let model = cleanStr(state.base?.model);
  if (model) {
    if (catalogModels.length && !catalogModels.includes(model)) {
      throw templateError("unknown_base_model", `底模 ${model} 不在 ${family} 的模型清单里`);
    }
  } else {
    model = catalogModels[0] || FALLBACK_MODELS[family] || "";
    if (!model) throw templateError("unknown_base_model", `无法为 ${family} 确定底模文件`);
  }

  // ── 3. 提示词 ──
  const promptIn = state.prompt && typeof state.prompt === "object" ? state.prompt : {};
  const positive = typeof promptIn.positive === "string" ? promptIn.positive : "";
  const negative = typeof promptIn.negative === "string" ? promptIn.negative : "";

  // ── 4. 采样参数：逐项 clamp，非法值回模板默认 ──
  const d = template.defaults;
  const samplerIn = state.sampler && typeof state.sampler === "object" ? state.sampler : {};
  const width = clampDim(samplerIn.width, d.width);
  const height = clampDim(samplerIn.height, d.height);
  const steps = Math.round(clamp(numOr(samplerIn.steps, d.steps), 1, 400));
  const cfg = clamp(numOr(samplerIn.cfg, d.cfg), 0, 30);
  const denoise = clamp(numOr(samplerIn.denoise, d.denoise), 0, 1);
  // sampler / scheduler：只要求是非空字符串，合法性交给 ComfyUI /object_info
  const sampler = cleanStr(samplerIn.sampler) || d.sampler;
  const scheduler = cleanStr(samplerIn.scheduler) || d.scheduler;
  // seed：有限非负整数原样用；-1 / 缺失 / 非法一律安全随机（0..2^32-1）
  const rawSeed = samplerIn.seed;
  const seed =
    typeof rawSeed === "number" && Number.isFinite(rawSeed) && Number.isInteger(rawSeed) && rawSeed >= 0
      ? rawSeed
      : randomInt(0, 2 ** 32);

  const prefix = cleanStr(state.output?.prefix) || "pbx";

  // ── 5. LoRA：空 name 丢弃并告警；weight 缺省 1.0、clamp 0..2 ──
  const warnings = [];
  const loras = [];
  const rawLoras = Array.isArray(state.loras) ? state.loras : [];
  for (const item of rawLoras) {
    const name = item && typeof item === "object" ? cleanStr(item.name) : "";
    if (!name) {
      warnings.push("LoRA 条目缺少 name，已忽略");
      continue;
    }
    const rawWeight = item.weight;
    let weight;
    if (rawWeight === undefined || rawWeight === null || rawWeight === "" || !Number.isFinite(Number(rawWeight))) {
      weight = 1.0;
    } else {
      weight = clamp(Number(rawWeight), 0, 2);
    }
    loras.push({ name, weight });
  }

  if (family === "sd15") {
    // 本机该底模没有 LoRA 工作流（CheckpointLoaderSimple 不挂 LoraLoaderModelOnly）。
    if (loras.length) {
      warnings.push(`SD1.5 模板不挂 LoRA，已忽略 ${loras.length} 个 LoRA`);
      loras.length = 0;
    }
  }
  if (!template.negativeSupport && negative.trim() !== "") {
    warnings.push("当前模板未接入负向词，negative 已忽略");
  }

  // ── 6. 按家族拼节点链（id 沿用原工作流） ──
  const api = {};
  const ref = (id, slot = 0) => [String(id), slot];

  if (family === "qwen-image-2.1") {
    api["1"] = { class_type: "UnetLoaderGGUF", inputs: { unet_name: model } };
    api["2"] = { class_type: "CLIPLoader", inputs: { ...CLIP_SPEC[family] } };
    api["3"] = { class_type: "VAELoader", inputs: { vae_name: VAE_NAME[family] } };
    api["4"] = {
      class_type: "TextEncodeQwenImage21",
      inputs: { clip: ref(2), prompt: positive, negative_prompt: negative, resolution: 1024, images: {} },
    };
    api["5"] = { class_type: "EmptySD3LatentImage", inputs: { width, height, batch_size: 1 } };
    const chain = buildLoraChain(loras, ref(1));
    for (const [id, node] of chain.nodes) api[id] = node;
    api["6"] = {
      class_type: "KSampler",
      inputs: {
        model: chain.tailRef,
        positive: ref(4, 0),
        negative: ref(4, 1),
        latent_image: ref(5, 0),
        seed,
        steps,
        cfg,
        sampler_name: sampler,
        scheduler,
        denoise,
      },
    };
    api["7"] = { class_type: "VAEDecode", inputs: { samples: ref(6, 0), vae: ref(3, 0) } };
    api["8"] = { class_type: "SaveImage", inputs: { images: ref(7, 0), filename_prefix: prefix } };
  } else if (family === "moss-image" || family === "krea2") {
    api["1"] = { class_type: "UNETLoader", inputs: { unet_name: model, weight_dtype: "default" } };
    api["2"] = { class_type: "CLIPLoader", inputs: { ...CLIP_SPEC[family] } };
    api["3"] = { class_type: "VAELoader", inputs: { vae_name: VAE_NAME[family] } };
    api["4"] = { class_type: "CLIPTextEncode", inputs: { text: positive, clip: ref(2, 0) } };
    api["5"] = { class_type: "ConditioningZeroOut", inputs: { conditioning: ref(4, 0) } };
    api["6"] = { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } };
    const chain = buildLoraChain(loras, ref(1));
    for (const [id, node] of chain.nodes) api[id] = node;
    api["40"] = {
      class_type: "KSampler",
      inputs: {
        model: chain.tailRef,
        positive: ref(4, 0),
        negative: ref(5, 0),
        latent_image: ref(6, 0),
        seed,
        steps,
        cfg,
        sampler_name: sampler,
        scheduler,
        denoise,
      },
    };
    api["7"] = { class_type: "VAEDecode", inputs: { samples: ref(40, 0), vae: ref(3, 0) } };
    api["8"] = { class_type: "SaveImage", inputs: { images: ref(7, 0), filename_prefix: prefix } };
  } else {
    // sd15：CheckpointLoaderSimple → CLIPSetLastLayer → 正/负 CLIPTextEncode → KSampler
    api["1"] = { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: model } };
    api["2"] = { class_type: "CLIPSetLastLayer", inputs: { clip: ref(1, 1), stop_at_clip_layer: -2 } };
    api["3"] = { class_type: "CLIPTextEncode", inputs: { text: positive, clip: ref(2, 0) } };
    api["4"] = { class_type: "CLIPTextEncode", inputs: { text: negative, clip: ref(2, 0) } };
    api["5"] = { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } };
    api["6"] = {
      class_type: "KSampler",
      inputs: {
        model: ref(1, 0),
        positive: ref(3, 0),
        negative: ref(4, 0),
        latent_image: ref(5, 0),
        seed,
        steps,
        cfg,
        sampler_name: sampler,
        scheduler,
        denoise,
      },
    };
    api["7"] = { class_type: "VAEDecode", inputs: { samples: ref(6, 0), vae: ref(1, 2) } };
    api["8"] = { class_type: "SaveImage", inputs: { images: ref(7, 0), filename_prefix: prefix } };
  }

  return { api, warnings, templateId: template.id, family };
}

/** 返回模板清单的深拷贝，避免调用方改坏模块级 TEMPLATES。 */
export function getTemplates() {
  return structuredClone(TEMPLATES);
}
