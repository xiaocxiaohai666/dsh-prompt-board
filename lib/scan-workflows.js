/**
 * dsh-prompt-board —— 工作流目录实时扫描
 *
 * 目标：不依赖任何 scout 产物，直接读磁盘上的工作流 JSON 生成画板条目。
 *   - 已有基线（data/workflows.json 解析后的对象）里的条目原样沿用，只补 path/exists；
 *   - 基线有、磁盘没有的条目标 disabled+missing，不删除；
 *   - 磁盘有、基线没有的条目现场解析。
 *
 * 只读：本文件从不写、不删、不移动任何工作流文件。
 *
 * 导出的条目字段与 scripts/build-workflows.mjs 产出的结构保持一致（id/name/path/format/
 * disabled/baseModel/models/warnings/promptNode.../defaults/sampler/graph），
 * 前端 client.js 与 Host 侧 patchWorkflow() 都按这套字段取值。
 *
 * 现场解析的取舍（多阶段、i2i 这类图里必须定规则，否则会指到死节点）：
 *   - 采样器：取「下游能走到 SaveImage」的 KSampler；有多个时取拓扑最深的一个，
 *     保证 seed/steps/cfg 改的是最终出图那一段；
 *   - 尺寸：从该采样器的 latent_image 往上游回溯最多 3 跳找空 latent 节点；
 *     整条链是 VAEEncode 起的（i2i / inpaint）就没有尺寸节点，宁可留空；
 *   - 输出前缀：取该采样器下游的 SaveImage，避免误指到「存 mask」的那个 SaveImage。
 */

import { readdir, readFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { correctLoraWarnings, correctNegativeWarnings } from "./neg-wiring.js";

/**
 * 默认扫描目录。
 *
 * 公开分发的插件不能假设别人把 ComfyUI 装在 <ComfyUI 根>，所以这里按
 * 「环境变量 → 常见安装位置」推导，而不是写死四条绝对路径。
 * 推导出来的目录不存在时，扫描会直接跳过它（见 scanWorkflows 里的 existsSync），
 * 所以候选多一些没有副作用。
 *
 * 优先级：
 *   PROMPT_BOARD_WORKFLOW_DIRS  分号或换行分隔的显式列表，给了就完全替代下面全部
 *   PROMPT_BOARD_COMFY_ROOT     只指定 ComfyUI 根，用户工作流目录由它推出来
 *   PROMPT_BOARD_EXTRA_WORKFLOW_DIRS  在推导结果之后追加（自建工作流库）
 *
 * 关于 AUTHOR_EXTRA：那是作者本机把工作流按底座分类放在一个自建库里
 * （Qwen / SAM / Krea2 / MOSS / 通用 五个子目录）。**每个目录都先判存在再加**，
 * 所以别人机器上不会多出这四条不存在的路径；作者机器上则自动包含。
 */
function envList(name) {
  const v = String(process.env[name] || "").trim();
  if (!v) return [];
  return v.split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
}

const IS_WIN = process.platform === "win32";

const COMFY_ROOTS = [
  ...envList("PROMPT_BOARD_COMFY_ROOT"),
  // Windows 常见位置
  ...(IS_WIN ? [
    "<ComfyUI 根>",
    "<ComfyUI 根>",
    "<ComfyUI 根>",
    "<ComfyUI 根>",
    join(process.env.USERPROFILE || "", "ComfyUI"),
  ] : []),
  // POSIX 常见位置。Windows 上不能放进来：path.join("/opt/ComfyUI","user") 会得到
  // "\opt\ComfyUI\user"，一个永远不会存在的怪路径，还会污染日志。
  ...(IS_WIN ? [] : [
    "/opt/ComfyUI",
    join(process.env.HOME || "", "ComfyUI"),
  ]),
].filter(Boolean);

/** 作者本机的额外工作流库（存在才收，不存在不加）。 */
const AUTHOR_EXTRA = [
  "<本机工作流库>\\生图\\工作流库",
  "<ComfyUI 根>\\_moss_setup\\api_workflows",
];

export const DEFAULT_DIRS = (() => {
  const explicit = envList("PROMPT_BOARD_WORKFLOW_DIRS");
  if (explicit.length) return explicit;
  const out = [];
  for (const root of COMFY_ROOTS) {
    if (!root) continue;
    // 根候选也要门控：不门控的话，别人机器上会推导出 5~6 个不存在的路径，
    // 首次启动就在面板顶部刷一屏「工作流目录不存在」。只收真实存在的，
    // 一个都没有时退回第一个候选（让 warnings 至少有一条能说清该配哪里）。
    const wfSub = join(root, "user", "default", "workflows");
    const hasRoot = existsSync(root);
    const hasSub = existsSync(wfSub);
    if (hasRoot) out.push(root);
    if (hasSub) out.push(wfSub);
    if (!hasRoot && !hasSub) continue;
  }
  if (!out.length) {
    // 全都不存在：留第一个候选作为「应该配这里」的提示锚点。
    const first = COMFY_ROOTS[0];
    if (first) out.push(first);
  }
  for (const p of AUTHOR_EXTRA) {
    if (existsSync(p)) out.push(p);
  }
  out.push(...envList("PROMPT_BOARD_EXTRA_WORKFLOW_DIRS"));
  return [...new Set(out)];
})();

/** 单次扫描收文件上限，超出的丢弃并在 notes 里报出来 */
export const DEFAULT_MAX_FILES = 200;

/**
 * 扫描分析规则版本。
 *
 * 基线沿用只按文件 mtime 判断：分析规则（PROMPT_KEYS / resolveTextNode / 告警判据）
 * 升级后，工作流源文件没动过，旧条目就会永远沿用旧 warnings、旧 promptNode。
 * 解析出的条目带 analysisVersion；scan 时 prev.analysisVersion 不等同样视为必须重解析
 * （仍走 inheritId 继承原 id，避免前端按 id 匹配失效）。
 * 以后每改分析/解析判据就 +1。
 */
export const ANALYSIS_VERSION = 3;

/** 允许往下走一层的目录：用户工作流目录 + 自建工作流库（二级分类后 json 落在子目录） */
const ONE_LEVEL_RE = /[\\/](?:user[\\/]default[\\/]workflows|工作流库)[\\/]?$/i;

/**
 * 文本节点里可能承载正向词的输入键，按优先级。
 * `value` 对应 PrimitiveString / PrimitiveStringMultiline 这类纯文本值节点：
 * API 导出图常把正向词放在 `value` 上，再由 PreviewAny / ComfySwitchNode /
 * TextGenerate 透传或分支到 CLIPTextEncode.text（MOSS API 工作流即此结构）。
 */
const PROMPT_KEYS = ["prompt", "text", "positive_prompt", "positive", "text_positive", "t5xxl_text", "value"];

/** 文本节点里可能承载负向词的输入键；`text` 只在没被正向占用时才算 */
const NEG_KEYS = ["negative_prompt", "negative", "negative_text", "text_negative", "neg_prompt"];

/** 上游回溯时不该跟的输入：跟进去只会串到模型/图像加载器 */
const SKIP_INPUT_RE = /clip|model|vae|latent|image|mask|pixels|audio/i;

/**
 * 生成类语义节点判据（没有采样器时才用）：
 * 区分「真缺 KSampler 的生成工作流」与「本来就不需要采样器的纯放大/后处理链」。
 * 纯放大链（LoadImage → UpscaleModelLoader → ImageUpscaleWithModel → ImageScale → SaveImage）
 * 没有文本、conditioning、latent、采样相关节点，不该被报「没找到 KSampler」。
 */
const GENERATIVE_NODE_RE = /Sampler|Guider|Scheduler|Noise|Latent|Encode|Conditioning|TextGenerate|CLIPText|Prompt/i;

/** 输入名本身带正负向/条件语义的（节点类型没认出来时兜底） */
const GENERATIVE_REF_RE = /^(?:positive|negative|positive_conditioning|negative_conditioning|conditioning|positive_prompt|negative_prompt)$/i;

function hasGenerativeSemantics(model, isTextNode) {
  return model.ids.some((id) => {
    if (isTextNode(id)) return true;
    const node = model.info.get(id);
    if (!node) return false;
    if (GENERATIVE_NODE_RE.test(node.type)) return true;
    if (node.refs.some((row) => GENERATIVE_REF_RE.test(row.name))) return true;
    // UI 路径的 isTextNode 只认 Encode 系；这里把带文本值控件的节点也算上
    return PROMPT_KEYS.some((key) => typeof node.widgets[key] === "string");
  });
}

/** 模型加载节点 → models 里的角色 */
const MODEL_RULES = [
  { re: /^Unet?LoaderGGUF$/i, role: "unet", key: "unet_name" },
  { re: /^UNETLoader$/i, role: "unet", key: "unet_name" },
  { re: /^CheckpointLoader(Simple)?$/i, role: "checkpoint", key: "ckpt_name" },
  { re: /^CLIPLoader(GGUF)?$/i, role: "clip", key: "clip_name" },
  { re: /^DualCLIPLoader/i, role: "clip", key: "clip_name1" },
  { re: /^VAELoader$/i, role: "vae", key: "vae_name" },
  { re: /^LoraLoader/i, role: "lora", key: "lora_name" },
];

/** UI 格式里没有 widgets_values_named 时，按类名还原 widgets_values 的位置顺序 */
const UI_WIDGET_KEYS = {
  KSampler: ["seed", "control_after_generate", "steps", "cfg", "sampler_name", "scheduler", "denoise"],
  KSamplerAdvanced: [
    "add_noise", "noise_seed", "control_after_generate", "steps", "cfg",
    "sampler_name", "scheduler", "start_at_step", "end_at_step", "return_with_leftover_noise",
  ],
  SamplerCustom: ["add_noise", "noise_seed", "control_after_generate"],
  SamplerCustomAdvanced: ["noise_seed", "control_after_generate"],
  CLIPTextEncode: ["text"],
  CheckpointLoaderSimple: ["ckpt_name"],
  UNETLoader: ["unet_name", "weight_dtype"],
  UnetLoaderGGUF: ["unet_name"],
  CLIPLoader: ["clip_name", "type"],
  VAELoader: ["vae_name"],
  EmptyLatentImage: ["width", "height", "batch_size"],
  EmptySD3LatentImage: ["width", "height", "batch_size"],
  EmptyFlux2LatentImage: ["width", "height", "batch_size"],
  LoraLoader: ["lora_name", "strength_model", "strength_clip"],
  LoraLoaderModelOnly: ["lora_name", "strength_model"],
  SaveImage: ["filename_prefix"],
};

// ── 小工具 ────────────────────────────────────────────────────────────────

function pathKey(p) {
  return String(p || "").replace(/\//g, "\\").toLowerCase();
}

function isJsonName(name) {
  const lower = String(name).toLowerCase();
  if (!lower.endsWith(".json")) return false;
  // 跳过 .bak / .bak-xxx / 文件名里带 bak 的备份
  return !lower.includes("bak");
}

function idOrder(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  if (Number.isFinite(na)) return -1;
  if (Number.isFinite(nb)) return 1;
  return String(a).localeCompare(String(b));
}

/** 文件名 → 稳定 id；纯中文名 slug 会变空，用名字哈希兜底 */
function slug(text) {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  if (s) return s;
  let h = 5381;
  for (const ch of String(text || "wf")) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0;
  return `wf-${h.toString(36)}`;
}

function uniqueId(id, used) {
  if (!used.has(id)) return id;
  for (let i = 2; i < 1000; i += 1) {
    const next = `${id}-${i}`;
    if (!used.has(next)) return next;
  }
  return `${id}-${Date.now().toString(36)}`;
}

/** ComfyUI 的引用就是 ["<nodeId>", <slot>] */
function asRef(value) {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [id, slot] = value;
  if (typeof id !== "string" && typeof id !== "number") return null;
  if (typeof slot !== "number") return null;
  return { id: String(id), slot };
}

function isApiGraph(obj) {
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object" && typeof value.class_type === "string") return true;
  }
  return false;
}

function inferBaseModel(modelName) {
  const name = String(modelName || "");
  if (!name) return "";
  if (/qwen[_\-\s]?image[_\-\s]?2[._]?1/i.test(name)) return "Qwen-Image-2.1";
  if (/dirty[_\-\s]?moss/i.test(name)) return "MOSS-Image (dirtyMoss 微调)";
  if (/moss/i.test(name)) return "MOSS-Image";
  if (/krea[_\-\s]?2|krea2/i.test(name)) return "Krea2 turbo";
  if (/krea/i.test(name)) return "Krea";
  if (/illustrious/i.test(name)) return "Illustrious / SDXL";
  if (/pony/i.test(name)) return "Pony / SDXL";
  if (/flux/i.test(name)) return "FLUX";
  if (/sd[_\-\s]?1[._]?5|v1-5/i.test(name)) return "SD 1.5";
  if (/qwen[_\-\s]?image/i.test(name)) return "Qwen-Image";
  if (/sdxl|xl[_\-\s]?1[._]?0/i.test(name)) return "SDXL";
  return "";
}

const num = (value, fallback) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const str = (value) => (typeof value === "string" ? value : "");

// ── 通用图模型 ────────────────────────────────────────────────────────────
// info: id -> { type, widgets（可读的值表）, refs: [{name, ref}] }

function makeModel(ids, info, extra) {
  return { ids: ids.slice().sort(idOrder), info, ...extra };
}

function refOfSamplerInput(model, samplerId, name) {
  if (!samplerId) return null;
  const node = model.info.get(samplerId);
  if (!node) return null;
  const hit = node.refs.find((r) => r.name === name);
  return hit ? hit.ref : null;
}

function samplerInputValue(model, samplerId, key) {
  const node = samplerId ? model.info.get(samplerId) : null;
  if (!node) return undefined;
  return node.widgets[key];
}

/** 拓扑深度：从源点出发的最长路径长度；有环时封顶 ids.length */
function depthMap(model) {
  const depth = new Map(model.ids.map((id) => [id, 0]));
  for (let pass = 0; pass < model.ids.length; pass += 1) {
    let changed = false;
    for (const id of model.ids) {
      for (const row of model.info.get(id).refs) {
        const from = row.ref.id;
        if (!depth.has(from) || from === id) continue;
        const candidate = depth.get(from) + 1;
        if (candidate > depth.get(id) && candidate < model.ids.length) {
          depth.set(id, candidate);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return depth;
}

/** 上游祖先集合（含起点） */
function ancestors(model, starts) {
  const seen = new Set();
  const stack = [...starts];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const node = model.info.get(id);
    if (!node) continue;
    for (const row of node.refs) if (model.info.has(row.ref.id)) stack.push(row.ref.id);
  }
  return seen;
}

/** 带层数限制的上游回溯，返回 [{id, dist}] */
function walkUp(model, startId, maxDist) {
  const out = [];
  const seen = new Set([startId]);
  let frontier = [startId];
  for (let dist = 1; dist <= maxDist && frontier.length; dist += 1) {
    const next = [];
    for (const id of frontier) {
      const node = model.info.get(id);
      if (!node) continue;
      for (const row of node.refs) {
        if (!model.info.has(row.ref.id) || seen.has(row.ref.id)) continue;
        seen.add(row.ref.id);
        out.push({ id: row.ref.id, dist });
        next.push(row.ref.id);
      }
    }
    frontier = next;
  }
  return out;
}

/** 下游可达集合（含起点） */
function descendants(model, startId) {
  const seen = new Set([startId]);
  const stack = [startId];
  while (stack.length) {
    const id = stack.pop();
    for (const other of model.ids) {
      const node = model.info.get(other);
      if (!node || seen.has(other)) continue;
      if (node.refs.some((row) => row.ref.id === id)) {
        seen.add(other);
        stack.push(other);
      }
    }
  }
  return seen;
}

/**
 * 从 positive 引用往上找承载文本的节点。
 * 同一层有多个候选时，按「到达它的输入名」判方向：经由 negative 过来的先排除；
 * 仍然剩下多个就算歧义，宁可不指也不要指错。
 */
function resolveTextNode(model, startId, isTextNode, maxDist = 6) {
  if (!startId || !model.info.has(startId)) return { id: null, reason: "no-start" };
  const seen = new Set([startId]);
  let frontier = [{ id: startId, via: "positive" }];
  for (let dist = 0; dist <= maxDist && frontier.length; dist += 1) {
    const hits = [];
    for (const row of frontier) if (isTextNode(row.id)) hits.push(row);
    if (hits.length) {
      const positiveish = hits.filter((row) => !/neg/i.test(row.via));
      const pool = positiveish.length ? positiveish : hits;
      if (pool.length === 1) return { id: pool[0].id, reason: "ok" };
      return { id: null, reason: "ambiguous", candidates: pool.map((row) => row.id) };
    }
    const next = [];
    for (const row of frontier) {
      for (const ref of model.info.get(row.id).refs) {
        if (SKIP_INPUT_RE.test(ref.name)) continue;
        if (!model.info.has(ref.ref.id) || seen.has(ref.ref.id)) continue;
        seen.add(ref.ref.id);
        next.push({ id: ref.ref.id, via: ref.name });
      }
    }
    frontier = next;
  }
  return { id: null, reason: "not-found" };
}

/** 采样器：优先「下游能到 SaveImage」的；同条件下取拓扑最深的一个 */
function pickSampler(model, saveIds, depth) {
  const samplers = model.ids.filter((id) => {
    const type = model.info.get(id).type;
    // SamplerCustom / SamplerCustomAdvanced 也是真采样器，只排掉纯选择器
    return /^KSampler/.test(type) || (/Sampler/.test(type) && !/Select/.test(type));
  });
  if (!samplers.length) return { id: null, all: [] };
  const reaching = saveIds.length
    ? samplers.filter((id) => [...descendants(model, id)].some((d) => saveIds.includes(d)))
    : [];
  const pool = reaching.length ? reaching : samplers;
  const best = pool
    .slice()
    .sort((a, b) => (depth.get(b) ?? 0) - (depth.get(a) ?? 0) || idOrder(a, b))[0];
  return { id: best, all: pool };
}

/** 尺寸节点：从采样器 latent 上游 ≤3 跳找空 latent；VAEEncode 起头的（i2i）返回 null */
function pickSizeNode(model, samplerIds, latentRefIds) {
  const isLatentNode = (id) => {
    const node = model.info.get(id);
    if (!node) return false;
    if (!/Empty/i.test(node.type) || !/Latent/i.test(node.type)) return false;
    return typeof node.widgets.width === "number" && typeof node.widgets.height === "number";
  };
  const walks = [];
  for (const samplerId of samplerIds) {
    for (const latentId of latentRefIds.get(samplerId) || []) {
      // 起点本身可能就是空 latent（t2i 直接吃 Empty*LatentImage）
      if (isLatentNode(latentId)) walks.push({ id: latentId, dist: 0 });
      walks.push(...walkUp(model, latentId, 3));
    }
  }
  const hit = walks.filter((row) => isLatentNode(row.id)).sort((a, b) => a.dist - b.dist)[0];
  return hit ? hit.id : null;
}

/** 输出前缀：优先采样器下游的 SaveImage，其次整张图里深度最大的 SaveImage */
function pickSaveNode(model, samplerId, depth) {
  const saves = model.ids.filter((id) => /^SaveImage/i.test(model.info.get(id).type));
  if (!saves.length) return null;
  if (samplerId) {
    const down = descendants(model, samplerId);
    const inline = saves.filter((id) => down.has(id));
    if (inline.length) return inline.sort((a, b) => (depth.get(b) ?? 0) - (depth.get(a) ?? 0) || idOrder(a, b))[0];
  }
  return saves.slice().sort((a, b) => (depth.get(b) ?? 0) - (depth.get(a) ?? 0) || idOrder(a, b))[0];
}

/** 一段通用分析：采样器 / 文本 / 尺寸 / 输出 / 模型 */
function analyze(model, isTextNode, keysOf, promptKeyOf) {
  const warnings = [];
  const depth = depthMap(model);
  const saveIds = model.ids.filter((id) => /^SaveImage/i.test(model.info.get(id).type));
  const sampler = pickSampler(model, saveIds, depth);
  const samplerId = sampler.id;
  // 没有采样器时先看整张图有没有生成语义：纯放大/后处理链不报采样器相关误报，
  // 真正缺 KSampler 的生成类工作流（有文本 / conditioning / latent 等）仍照旧报警。
  const generative = Boolean(samplerId) || hasGenerativeSemantics(model, isTextNode);
  if (!samplerId && generative) warnings.push("没找到 KSampler，采样参数不可改");

  const posRef = refOfSamplerInput(model, samplerId, "positive") || refOfSamplerInput(model, samplerId, "positive_conditioning");
  const negRef = refOfSamplerInput(model, samplerId, "negative") || refOfSamplerInput(model, samplerId, "negative_conditioning");

  const text = posRef ? resolveTextNode(model, posRef.id, isTextNode) : { id: null, reason: "no-positive" };
  if (text.reason === "ambiguous") {
    warnings.push(`正向文本节点有多个候选（${text.candidates.slice(0, 4).join(", ")}），未指定，提示词框需手工选`);
  } else if (!text.id && generative) {
    warnings.push("没找到被 KSampler positive 引用的文本节点，提示词框可能填不进去");
  }

  // 负向键分两种写法（2026-12-11 修 18-illustrious 误报「没有负向输入键」）：
  //   A. 正负同节点 → 只能取该节点上本来就存在的专用负向键；`text` 仅当没被正向占用时才算
  //   B. 正负分离（KSampler.negative 接另一独立文本节点）→ 去那个节点取 text / prompt，
  //      它上面承载文本的就是普通正向键序，负向不占用它
  let negNodeId = null;
  let negKey = null;
  if (text.id) {
    const keys = keysOf(text.id);
    for (const key of NEG_KEYS) if (keys.includes(key)) { negKey = key; break; }
    if (!negKey && promptKeyOf(text.id) !== "text" && keys.includes("text")) negKey = "text";
    negNodeId = text.id;
  }
  if (!negKey && negRef && text.id && String(negRef.id) !== String(text.id) && isTextNode(negRef.id)) {
    const negKeys = keysOf(negRef.id);
    for (const key of NEG_KEYS) if (negKeys.includes(key)) { negKey = key; break; }
    if (!negKey) for (const key of PROMPT_KEYS) if (negKeys.includes(key)) { negKey = key; break; }
    if (negKey) negNodeId = negRef.id;
  }

  const latentRefIds = new Map();
  for (const id of sampler.all.length ? sampler.all : samplerId ? [samplerId] : []) {
    const lat = refOfSamplerInput(model, id, "latent_image") || refOfSamplerInput(model, id, "latent");
    if (lat) latentRefIds.set(id, [lat.id]);
  }
  const sizeId = pickSizeNode(model, [samplerId, ...latentRefIds.keys()].filter(Boolean), latentRefIds);
  const saveId = pickSaveNode(model, samplerId, depth);

  return { warnings, depth, samplerId, posRef, negRef, text, negKey, negNodeId, sizeId, saveId };
}

// ── API 格式 ──────────────────────────────────────────────────────────────

function apiModel(graph) {
  const ids = Object.keys(graph).filter((id) => graph[id] && typeof graph[id].class_type === "string");
  const info = new Map();
  const edges = [];
  const edgeSeen = new Set();
  for (const id of ids) {
    const node = graph[id];
    const inputs = node.inputs && typeof node.inputs === "object" ? node.inputs : {};
    const refs = [];
    for (const [name, value] of Object.entries(inputs)) {
      const ref = asRef(value);
      if (!ref) continue;
      if (!graph[ref.id]) continue;
      refs.push({ name, ref });
      const key = `${ref.id}->${id}`;
      if (edgeSeen.has(key)) continue;
      edgeSeen.add(key);
      edges.push({ from_node: ref.id, to_node: id });
    }
    info.set(id, { type: String(node.class_type), widgets: inputs, refs });
  }
  return makeModel(ids, info, { edges });
}

/** 拓扑分层布局：同层一列，列内按 id 排序；列距 300、行距 170，与历史基线一致 */
function apiCoords(model, depth) {
  const columns = new Map();
  for (const id of model.ids) {
    const d = depth.get(id) ?? 0;
    if (!columns.has(d)) columns.set(d, []);
    columns.get(d).push(id);
  }
  const coords = new Map();
  for (const [d, column] of columns) {
    column.sort(idOrder);
    column.forEach((id, index) => coords.set(id, { x: 40 + d * 300, y: 40 + index * 170 }));
  }
  return coords;
}

function buildApiEntry(file, graph) {
  const name = basename(file, extname(file));
  const model = apiModel(graph);
  const keysOf = (id) => Object.entries(model.info.get(id).widgets)
    .filter(([, value]) => typeof value === "string")
    .map(([key]) => key);
  const promptKeyOf = (id) => {
    const widgets = model.info.get(id).widgets;
    return PROMPT_KEYS.find((key) => typeof widgets[key] === "string") || null;
  };
  const isTextNode = (id) => promptKeyOf(id) !== null;

  const analysis = analyze(model, isTextNode, keysOf, promptKeyOf);
  const { warnings, depth, samplerId, posRef, negRef, text, negKey, negNodeId, sizeId, saveId } = analysis;
  const promptKey = text.id ? promptKeyOf(text.id) : null;

  // 模型
  const models = {};
  let loraNodeId = null;
  let loraStrengthKey = "strength_model";
  for (const rule of MODEL_RULES) {
    if (models[rule.role]) continue;
    const hitId = model.ids.find((id) => rule.re.test(model.info.get(id).type) && typeof model.info.get(id).widgets[rule.key] === "string");
    if (!hitId) continue;
    models[rule.role] = model.info.get(hitId).widgets[rule.key];
    if (rule.role === "lora") {
      loraNodeId = hitId;
      const widgets = model.info.get(hitId).widgets;
      loraStrengthKey = "strength_model" in widgets ? "strength_model" : "strength_clip" in widgets ? "strength_clip" : "strength_model";
    }
  }

  const sizeWidgets = sizeId ? model.info.get(sizeId).widgets : {};
  const saveWidgets = saveId ? model.info.get(saveId).widgets : {};
  const seedKey = "seed" in (samplerId ? model.info.get(samplerId).widgets : {}) ? "seed"
    : "noise_seed" in (samplerId ? model.info.get(samplerId).widgets : {}) ? "noise_seed" : "seed";
  // seed 外提兼容：若采样器 seed 连线指向 PrimitiveInt（统一节点 9001），
  // 默认 seed 与用户改 seed 都落到该节点的 value，避免画板显示回落 42 或绕过外提节点。
  let seedNode = samplerId;
  let effectiveSeedKey = seedKey;
  const seedRef = samplerId
    ? (model.info.get(samplerId).refs.find((r) => r.name === seedKey) || null)
    : null;
  if (seedRef && model.info.get(seedRef.ref.id)?.type === "PrimitiveInt") {
    seedNode = seedRef.ref.id;
    effectiveSeedKey = "value";
  }
  const seed = num(samplerInputValue(model, seedNode, effectiveSeedKey), 42);
  const steps = num(samplerInputValue(model, samplerId, "steps"), 25);
  const cfg = num(samplerInputValue(model, samplerId, "cfg"), 1);
  if (negKey && cfg === 1) warnings.push("cfg=1.0 → 负向分支数学上被丢弃，负向框填了也不生效");

  const coords = apiCoords(model, depth);
  const entry = {
    id: slug(name), // 去重由调用方改写
    name,
    path: file,
    format: "api",
    disabled: false,
    exists: true,
    baseModel: inferBaseModel(models.unet || models.checkpoint || "") || inferBaseModel(name),
    models,
    warnings,
    promptNode: text.id,
    promptKey,
    negNode: negKey ? (negNodeId || text.id) : null,
    negKey,
    negHasOutput: Boolean(negRef && text.id && negRef.id === text.id && (!posRef || negRef.slot !== posRef.slot)),
    negWired: negRef ? [negRef.id, negRef.slot] : null,
    seedNode,
    seedKey: effectiveSeedKey,
    stepsNode: samplerId,
    stepsKey: "steps",
    cfgNode: samplerId,
    cfgKey: "cfg",
    sizeNode: sizeId,
    widthKey: "width",
    heightKey: "height",
    loraNode: loraNodeId,
    loraKey: loraNodeId ? "lora_name" : null,
    loraStrengthKey: loraNodeId ? loraStrengthKey : null,
    prefixNode: saveId,
    prefixKey: saveId && "filename_prefix" in saveWidgets ? "filename_prefix" : null,
    defaults: {
      seed,
      steps,
      cfg,
      width: num(sizeWidgets.width, 1024),
      height: num(sizeWidgets.height, 1024),
      lora: loraNodeId ? num(model.info.get(loraNodeId).widgets[loraStrengthKey], 1) : 1,
    },
    sampler: {
      name: str(samplerInputValue(model, samplerId, "sampler_name")),
      scheduler: str(samplerInputValue(model, samplerId, "scheduler")),
    },
    graph: {
      nodes: model.ids.map((id) => ({
        id,
        type: model.info.get(id).type,
        x: coords.get(id).x,
        y: coords.get(id).y,
      })),
      edges: model.edges,
    },
  };
  // 负向告警按本体校正（旧文案把「单输出节点当负向用」误判成「端口接错」）
  entry.warnings = correctNegativeWarnings(entry);
  // LoRA 路径告警按本体 + models/loras 文件存在性校正（历史快照里的「写法需改成反斜杠」会在这里失效）
  entry.warnings = correctLoraWarnings(entry);
  return entry;
}

// ── UI 格式 ───────────────────────────────────────────────────────────────

/** UI 格式的 link 有两种写法：数组 [id, from, fromSlot, to, toSlot, type] 或对象 */
function linkParts(raw) {
  if (Array.isArray(raw) && raw.length >= 5) {
    return { id: String(raw[0]), from: String(raw[1]), fromSlot: Number(raw[2]), to: String(raw[3]), toSlot: Number(raw[4]) };
  }
  if (raw && typeof raw === "object" && raw.origin_id != null && raw.target_id != null) {
    return {
      id: String(raw.id),
      from: String(raw.origin_id),
      fromSlot: Number(raw.origin_slot),
      to: String(raw.target_id),
      toSlot: Number(raw.target_slot),
    };
  }
  return null;
}

/**
 * UI 节点取值：ComfyUI 按 widgets_values 的位置顺序还原控件值，
 * widgets_values_named 只是便利视图，两者冲突时以位置数组为准（历史基线也是这么定的）。
 */
function widgetsOf(node) {
  const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
  const named = node.widgets_values_named && typeof node.widgets_values_named === "object" && !Array.isArray(node.widgets_values_named)
    ? node.widgets_values_named
    : null;
  const keys = UI_WIDGET_KEYS[node.type];
  if (keys) {
    const out = {};
    keys.forEach((key, index) => {
      if (index < values.length && values[index] !== undefined) out[key] = values[index];
    });
    // 位置数组没覆盖到的键，用命名的补
    if (named) for (const [key, value] of Object.entries(named)) if (!(key in out)) out[key] = value;
    return out;
  }
  if (named) return { ...named };
  const widgetNames = (node.inputs || []).filter((i) => i && i.widget).map((i) => i.name);
  const out = {};
  widgetNames.forEach((key, index) => {
    if (index < values.length && values[index] !== undefined) out[key] = values[index];
  });
  return out;
}

/** 带 label 的节点（MOSS 那种一个节点管正负向）靠 label 分辨，纯猜键名会指错 */
function pickUiTextKeys(node, widgets) {
  const inputs = Array.isArray(node.inputs) ? node.inputs : [];
  const labelOf = (input) => String(input.label || input.name || "");
  const has = (input) => input && typeof input.name === "string" && input.name in widgets;

  const negInput = inputs.find((i) => has(i) && /neg/i.test(labelOf(i)));
  const posInput = inputs.find((i) => has(i) && !/neg/i.test(labelOf(i)) && /positiv|prompt|text|value/i.test(labelOf(i)));

  let promptKey = posInput ? posInput.name : null;
  let negKey = negInput ? negInput.name : null;
  if (!promptKey) {
    for (const key of ["prompt", "positive_prompt", "text", "positive", "value"]) {
      if (key in widgets) { promptKey = key; break; }
    }
  }
  if (!negKey) {
    for (const key of ["negative_prompt", "negative", "negative_text"]) {
      if (key in widgets && key !== promptKey) { negKey = key; break; }
    }
    if (!negKey && promptKey && promptKey !== "text" && "text" in widgets) negKey = "text";
  }
  return { promptKey, negKey };
}

function buildUiEntry(file, obj) {
  const name = basename(file, extname(file));
  const warnings = [];

  const subgraphs = new Map();
  for (const sg of (obj.definitions && obj.definitions.subgraphs) || []) {
    if (sg && sg.id != null) subgraphs.set(String(sg.id), sg);
  }

  const top = Array.isArray(obj.nodes) ? obj.nodes : [];
  const flat = new Map(); // key -> { key, type, x, y, scope, raw, widgets }
  const scopeLinks = new Map();

  const posOf = (node) => {
    if (Array.isArray(node.pos)) return { x: Number(node.pos[0]) || 0, y: Number(node.pos[1]) || 0 };
    if (node.pos && typeof node.pos === "object") return { x: Number(node.pos["0"]) || 0, y: Number(node.pos["1"]) || 0 };
    return { x: 0, y: 0 };
  };

  // 子图实例节点 → 内部输入/输出端点，用于把跨层连线接上
  const ports = new Map();
  for (const node of top) {
    const id = String(node.id);
    const sg = subgraphs.get(String(node.type));
    if (!sg) continue;
    const outId = sg.outputNode != null ? String(sg.outputNode.id != null ? sg.outputNode.id : sg.outputNode) : null;
    const inId = sg.inputNode != null ? String(sg.inputNode.id != null ? sg.inputNode.id : sg.inputNode) : null;
    let outFrom = null;
    let inTo = null;
    for (const raw of sg.links || []) {
      const p = linkParts(raw);
      if (!p) continue;
      if (outId && p.to === outId && !outFrom) outFrom = `${id}/${p.from}`;
      if (inId && p.from === inId && !inTo) inTo = `${id}/${p.to}`;
    }
    ports.set(id, { outFrom, inTo });
  }

  // 顶层连线表：节点 inputs[].link 存的是顶层 link id，必须有自己的作用域表
  const topLinks = new Map();
  for (const raw of obj.links || []) {
    const p = linkParts(raw);
    if (p) topLinks.set(p.id, p);
  }
  scopeLinks.set("", topLinks);

  for (const node of top) {
    const id = String(node.id);
    const sg = subgraphs.get(String(node.type));
    if (!sg) {
      const p = posOf(node);
      flat.set(id, { key: id, type: String(node.type || ""), x: p.x, y: p.y, scope: "", raw: node, widgets: widgetsOf(node) });
      continue;
    }
    // 子图实例：内部节点展平，id 形如 "18/4"（与历史基线一致），坐标叠加实例位置
    const base = posOf(node);
    const map = new Map();
    for (const raw of sg.links || []) {
      const p = linkParts(raw);
      if (p) map.set(p.id, p);
    }
    scopeLinks.set(`${id}/`, map);
    for (const sub of Array.isArray(sg.nodes) ? sg.nodes : []) {
      const sp = posOf(sub);
      flat.set(`${id}/${sub.id}`, {
        key: `${id}/${sub.id}`,
        type: String(sub.type || ""),
        x: base.x + sp.x,
        y: base.y + sp.y,
        scope: `${id}/`,
        raw: sub,
        widgets: widgetsOf(sub),
      });
    }
  }

  // 连线：顶层（含跨子图边界的接入）+ 子图内部
  const edges = [];
  const edgeSeen = new Set();
  const pushEdge = (from, to) => {
    if (!from || !to) return;
    const key = `${from}->${to}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    edges.push({ from_node: from, to_node: to });
  };
  for (const raw of obj.links || []) {
    const p = linkParts(raw);
    if (!p) continue;
    const from = ports.has(p.from) ? ports.get(p.from).outFrom : p.from;
    const to = ports.has(p.to) ? ports.get(p.to).inTo : p.to;
    pushEdge(from, to);
  }
  for (const [prefix, map] of scopeLinks) {
    for (const p of map.values()) pushEdge(`${prefix}${p.from}`, `${prefix}${p.to}`);
  }

  // 统一成通用图模型
  const info = new Map();
  for (const [key, row] of flat) {
    const refs = [];
    const inputs = Array.isArray(row.raw.inputs) ? row.raw.inputs : [];
    for (const input of inputs) {
      if (!input || input.link == null) continue;
      const map = scopeLinks.get(row.scope) || new Map();
      const hit = map.get(String(input.link));
      if (!hit) continue;
      refs.push({ name: String(input.name || input.label || ""), ref: { id: `${row.scope}${hit.from}`, slot: hit.fromSlot } });
    }
    info.set(key, { type: row.type, widgets: row.widgets, refs, x: row.x, y: row.y, raw: row.raw });
  }
  const model = makeModel([...flat.keys()], info, { edges });

  const isTextNode = (id) => {
    const node = model.info.get(id);
    if (!/Encode/i.test(node.type)) return false;
    return typeof node.widgets.text === "string"
      || typeof node.widgets.prompt === "string"
      || typeof node.widgets.value === "string"
      || typeof node.widgets.positive_prompt === "string";
  };
  const keysOf = (id) => Object.entries(model.info.get(id).widgets)
    .filter(([, v]) => typeof v === "string")
    .map(([k]) => k);
  const promptKeyOf = (id) => pickUiTextKeys(model.info.get(id).raw, model.info.get(id).widgets).promptKey;

  const analysis = analyze(model, isTextNode, keysOf, promptKeyOf);
  warnings.push(...analysis.warnings);
  const { depth, samplerId, negRef, text, negKey, negNodeId, sizeId, saveId } = analysis;

  const picked = text.id ? pickUiTextKeys(model.info.get(text.id).raw, model.info.get(text.id).widgets) : { promptKey: null, negKey: null };
  const promptKey = picked.promptKey;
  const finalNegKey = negKey || picked.negKey;

  const models = {};
  for (const [role, key] of [["unet", "unet_name"], ["clip", "clip_name"], ["vae", "vae_name"], ["lora", "lora_name"], ["checkpoint", "ckpt_name"]]) {
    if (models[role]) continue;
    const hitId = model.ids.find((id) => typeof model.info.get(id).widgets[key] === "string");
    if (hitId) models[role] = model.info.get(hitId).widgets[key];
  }
  const loraRowId = model.ids.find((id) => /^LoraLoader/i.test(model.info.get(id).type)) || null;
  const samplerWidgets = samplerId ? model.info.get(samplerId).widgets : {};
  const sizeWidgets = sizeId ? model.info.get(sizeId).widgets : {};
  const saveWidgets = saveId ? model.info.get(saveId).widgets : {};
  const seedKey = "seed" in samplerWidgets ? "seed" : "noise_seed" in samplerWidgets ? "noise_seed" : "seed";

  // 坐标归一：平移到正数区间，前端直接画
  let minX = Infinity;
  let minY = Infinity;
  for (const id of model.ids) {
    const node = model.info.get(id);
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; }

  return {
    id: slug(name),
    name,
    path: file,
    format: "ui",
    disabled: true,
    exists: true,
    baseModel: inferBaseModel(models.unet || models.checkpoint || "") || inferBaseModel(name),
    models,
    warnings,
    promptNode: text.id,
    promptKey,
    negNode: finalNegKey ? (negNodeId || text.id) : null,
    negKey: finalNegKey,
    negHasOutput: false,
    negWired: negRef ? [negRef.id, negRef.slot] : null,
    seedNode: samplerId,
    seedKey,
    stepsNode: samplerId,
    stepsKey: "steps",
    cfgNode: samplerId,
    cfgKey: "cfg",
    sizeNode: sizeId,
    widthKey: "width",
    heightKey: "height",
    loraNode: loraRowId,
    loraKey: loraRowId ? "lora_name" : null,
    loraStrengthKey: loraRowId ? ("strength_model" in model.info.get(loraRowId).widgets ? "strength_model" : "strength_clip") : null,
    prefixNode: saveId,
    prefixKey: saveId && "filename_prefix" in saveWidgets ? "filename_prefix" : null,
    defaults: {
      seed: num(samplerWidgets[seedKey], 42),
      steps: num(samplerWidgets.steps, 25),
      cfg: num(samplerWidgets.cfg, 1),
      width: num(sizeWidgets.width, 1024),
      height: num(sizeWidgets.height, 1024),
      lora: loraRowId ? num(model.info.get(loraRowId).widgets.strength_model ?? model.info.get(loraRowId).widgets.strength_clip, 1) : 1,
    },
    sampler: {
      name: str(samplerWidgets.sampler_name),
      scheduler: str(samplerWidgets.scheduler),
    },
    graph: {
      nodes: model.ids.map((id) => {
        const node = model.info.get(id);
        return { id, type: node.type, x: Math.round(node.x - minX + 40), y: Math.round(node.y - minY + 40) };
      }),
      edges,
    },
  };
}

// ── 单文件解析 ────────────────────────────────────────────────────────────

/**
 * 解析一个工作流文件。
 * @returns {{entry?: object, skip?: string}}
 */
async function parseWorkflowFile(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    return { skip: `读取失败：${e.message}` };
  }
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return { skip: "JSON 解析失败" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { skip: "不是 JSON 对象" };
  if (Array.isArray(obj.nodes)) return { entry: buildUiEntry(file, obj) };
  if (isApiGraph(obj)) return { entry: buildApiEntry(file, obj) };
  return { skip: "既没有 nodes 数组也没有 class_type，不是工作流" };
}

// ── 目录枚举 ──────────────────────────────────────────────────────────────

async function collectFiles(dirs, notes) {
  const files = [];
  const seen = new Set();
  const missingDirs = [];

  for (const dir of dirs) {
    const oneLevel = ONE_LEVEL_RE.test(String(dir));
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      missingDirs.push(dir);
      notes.push(`目录不可读，已跳过：${dir}（${e.code || e.message}）`);
      continue;
    }
    const local = [];
    for (const ent of entries) {
      if (ent.isFile()) {
        if (isJsonName(ent.name)) local.push(join(dir, ent.name));
        continue;
      }
      if (!oneLevel || !ent.isDirectory()) continue;
      // 只有用户工作流目录允许一层子目录
      try {
        const subs = await readdir(join(dir, ent.name), { withFileTypes: true });
        for (const sub of subs) {
          if (sub.isFile() && isJsonName(sub.name)) local.push(join(dir, ent.name, sub.name));
        }
      } catch {
        /* 子目录读不了就算了 */
      }
    }
    local.sort((a, b) => a.localeCompare(b));
    for (const file of local) {
      const key = pathKey(file);
      if (seen.has(key)) continue;
      seen.add(key);
      files.push(file);
    }
  }
  return { files, missingDirs };
}

// ── 主入口 ────────────────────────────────────────────────────────────────

/**
 * 扫描工作流目录并合并基线。
 *
 * @param {object} [options]
 * @param {string[]} [options.dirs]        要扫的目录；缺省用 DEFAULT_DIRS
 * @param {object|object[]} [options.base] 现有 data/workflows.json 解析后的对象（或其 workflows 数组）
 * @param {number} [options.maxFiles]      收文件上限，缺省 200
 * @returns {Promise<{generated_at:string, stats:object, workflows:object[], notes:string[]}>}
 */
export async function scanWorkflows({ dirs, base, maxFiles } = {}) {
  const dirList = Array.isArray(dirs) && dirs.length ? dirs : DEFAULT_DIRS;
  const cap = Number.isFinite(maxFiles) && maxFiles > 0 ? Math.floor(maxFiles) : DEFAULT_MAX_FILES;
  const notes = [];

  const { files: scanned, missingDirs } = await collectFiles(dirList, notes);

  let files = scanned;
  const dropped = [];
  if (files.length > cap) {
    dropped.push(...files.slice(cap));
    files = files.slice(0, cap);
    notes.push(`文件数超过上限 ${cap}：本次只处理前 ${cap} 个，丢弃 ${dropped.length} 个（可用 maxFiles 调大）`);
  }

  const baseList = Array.isArray(base) ? base : base && Array.isArray(base.workflows) ? base.workflows : [];
  const baseByPath = new Map();
  for (const entry of baseList) {
    if (entry && entry.path) baseByPath.set(pathKey(entry.path), entry);
  }

  const usedIds = new Set(baseList.map((entry) => String((entry && entry.id) || "")).filter(Boolean));
  const droppedKeys = new Set(dropped.map(pathKey));

  const found = [];
  const foundByPath = new Map();

  for (const file of files) {
    const prev = baseByPath.get(pathKey(file));
    // 文件被改过就必须重解析：基线里的 graph/models 是旧快照，沿用会让告警永远停在旧状态。
    // 判据用 mtime（基线记录 fileMtime）。
    // 老基线没有 fileMtime 字段 → 视为需要重解析一次（一次性迁移），否则这些条目
    // 会永远走「沿用」分支，改了源文件也不刷新。
    //
    // 重解析必须继承原 id：uniqueId 会把 usedIds 里已有的 id 加 -2 后缀，
    // 而 usedIds 正是从基线建的 —— 不继承就会把 qwen21-mcnl 变成 qwen21-mcnl-2，
    // 前端按 id 匹配、VERDICTS 按 id 索引全部失效（2026-12-13 踩过）。
    let inheritId = "";
    if (prev) {
      let diskMtime = 0;
      try {
        diskMtime = Math.round(statSync(file).mtimeMs);
      } catch {
        diskMtime = 0;
      }
      const noStamp = !prev.fileMtime;
      const staleVersion = prev.analysisVersion !== ANALYSIS_VERSION;
      const changed = diskMtime && prev.fileMtime && Math.abs(diskMtime - prev.fileMtime) > 1000;
      if (noStamp || changed || staleVersion) {
        // 丢弃旧条目走重解析分支，但把 id 记下来供继承
        inheritId = String(prev.id || "");
        baseByPath.delete(pathKey(file));
      }
    }
    const prevFresh = baseByPath.get(pathKey(file));
    if (prevFresh) {
      // 基线里有且文件未变：原样沿用（保留 scout 算好的 negKey/params/graph），只更新 path/exists
      const kept = { ...prevFresh, path: file, exists: true };
      kept.analysisVersion = ANALYSIS_VERSION;
      const wasMissing = prevFresh.missing === true;
      delete kept.missing;
      if (wasMissing) kept.disabled = prevFresh.format !== "api"; // 文件回来了就恢复可用性
      // 基线里的旧告警也要按本体校正：基线是历史快照，文案可能早于判据修正
      kept.warnings = correctNegativeWarnings(kept);
      // LoRA 路径类文案同样按本体校正：基线里的「写法需改成反斜杠」早已过期
      kept.warnings = correctLoraWarnings(kept);
      found.push(kept);
      foundByPath.set(pathKey(file), kept);
      continue;
    }
    let parsed;
    try {
      parsed = await parseWorkflowFile(file);
    } catch (e) {
      notes.push(`解析异常，已跳过：${file}（${e.message}）`);
      continue;
    }
    if (!parsed.entry) {
      notes.push(`跳过非工作流文件：${basename(file)}（${parsed.skip}）`);
      continue;
    }
    const entry = parsed.entry;
    entry.analysisVersion = ANALYSIS_VERSION;
    // 继承原 id（重解析场景）：先从 usedIds 摘掉再走 uniqueId，
    // 否则 uniqueId 认为「已被占用」又加一层 -2 后缀。
    if (inheritId) {
      usedIds.delete(inheritId);
      entry.id = inheritId;
    }
    entry.id = uniqueId(entry.id || slug(entry.name), usedIds);
    // 记录文件 mtime，下次扫描据此判断是否需要重新解析
    try {
      entry.fileMtime = Math.round(statSync(file).mtimeMs);
    } catch {
      entry.fileMtime = 0;
    }
    usedIds.add(entry.id);
    found.push(entry);
    foundByPath.set(pathKey(file), entry);
  }

  // 顺序：先按基线顺序，再按路径追加新文件
  const ordered = [];
  const pushed = new Set();
  for (const entry of baseList) {
    if (!entry || !entry.path) continue;
    const hit = foundByPath.get(pathKey(entry.path));
    if (!hit || pushed.has(pathKey(hit.path))) continue;
    ordered.push(hit);
    pushed.add(pathKey(hit.path));
  }
  const fresh = found
    .filter((entry) => !pushed.has(pathKey(entry.path)))
    .sort((a, b) => String(a.path).localeCompare(String(b.path)));
  ordered.push(...fresh);

  // 基线有、磁盘没有：标记而不是删除
  const missing = [];
  for (const entry of baseList) {
    if (!entry || !entry.path) continue;
    const key = pathKey(entry.path);
    if (foundByPath.has(key)) continue;
    if (droppedKeys.has(key)) continue; // 被上限截掉的不能算 missing
    missing.push({ ...entry, disabled: true, missing: true, exists: false });
  }
  ordered.push(...missing);
  if (missing.length) {
    notes.push(`${missing.length} 个基线工作流的文件已不在磁盘上，已标记 missing（未删除）`);
  }

  // ── 全局 id 去重（必须放在所有条目都进 ordered 之后）────────────────────
  // 为什么需要：slug() 会把纯中文名过滤成空串，`MOSS-文生图` / `MOSS-图像编辑`
  // 这类名字全部塌缩成同一个 id。基线沿用的条目从不经过 uniqueId，于是四条
  // 工作流共享 id=moss。前端 metaMap 按 id 建字典 → 互相覆盖 → 点 A 跑成 B。
  // 这是 2026-12-13 查出的真问题，不是显示瑕疵。
  //
  // 策略：按出现顺序，第一个保留原 id，后续加 -2 / -3 后缀；重名时用**文件名**
  // 派生一个可读 id 优先（比 moss-2 更能看出是哪条）。
  const seenIds = new Map();
  for (const entry of ordered) {
    const cur = String(entry.id || "");
    const n = (seenIds.get(cur) || 0) + 1;
    seenIds.set(cur, n);
    if (n === 1) continue;
    // 第二次及以后：先用文件名 slug，冲突再退回 -N 后缀
    const fromName = slug(basename(String(entry.path || "")).replace(/\.json$/i, ""));
    let next = fromName && fromName !== cur ? fromName : `${cur}-${n}`;
    let bump = n;
    while (ordered.some((e) => e !== entry && String(e.id) === next)) {
      bump += 1;
      next = `${cur}-${bump}`;
    }
    notes.push(`id 冲突已修正：${cur} → ${next}（${basename(String(entry.path || ""))}）`);
    entry.id = next;
  }

  const stats = {
    total: ordered.length,
    runnable: ordered.filter((w) => w.format === "api" && !w.disabled && !w.missing).length,
    ui_only: ordered.filter((w) => w.format === "ui").length,
    blocked: ordered.filter((w) => w.format !== "ui" && w.disabled && !w.missing).length,
    with_negative_key: ordered.filter((w) => w.negKey).length,
    missing: ordered.filter((w) => w.missing).length,
    added: fresh.length,
    files_scanned: files.length,
    files_capped: dropped.length,
    dirs_missing: missingDirs.length,
  };

  return {
    schema_version: "1.0",
    generated_at: new Date().toISOString(),
    stats,
    workflows: ordered,
    notes,
  };
}
