/**
 * dsh-prompt-board —— 提示词画板（Host 侧）
 *
 * 职责：
 *   1. 向 DSH Web 服务注册 /prompt-board/* 路由，前端画板通过 fetch 调用。
 *   2. 读取本地词库与工作流索引（data/），原样交给前端。
 *   3. 代用户把工作流提交给本机 ComfyUI（127.0.0.1:8188），并把出图代理回前端。
 *
 * 关键点：ComfyUI 只对本机开放，前端不直连；一切经 Host 中转。
 */

import { readFile, writeFile, mkdir, stat, rename, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createRefImageService } from "./lib/refimage.js";
import { probeEnvironment, probeNsfwCapability } from "./lib/env-probe.js";
import { createUpdateChecker } from "./lib/update-check.js";

const HERE = dirname(fileURLToPath(import.meta.url));
import {stateDir as DATA_DIR,userDir,saveLibrary,usingBundled} from "./lib/storage.js";

const LIB_FILE = () => join(userDir, "library.json");
const WF_FILE = () => join(DATA_DIR, "workflows.json");
const POSES_FILE = () => join(DATA_DIR, "poses.json");
const WFMETA_FILE = () => join(DATA_DIR, "workflow-meta.json");

/**
 * 可配置项与默认值。
 *
 * 公开分发的插件不能把开发机的盘符写死：别人装到 C:\ComfyUI 或
 * /opt/ComfyUI 上就整个插件不可用，而且报错只会说「连不上 8188」。
 * 所以全部走 cordis.patch.yml 的 config，未配置时退回这里的默认值，
 * 再退到环境变量——环境变量是给「不想改配置文件」的人留的后门。
 *
 * 判据：只有「本机探测到才用」的默认值允许写死盘符，其余一律留空，
 * 让 /prompt-board/boot 把缺失项如实报成 warnings，而不是静默当成空目录。
 */
function envFirst(name, fallback) {
  const v = process.env[name];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

/** 只对 npm registry 安装的副本查更新；本地 link/git 安装返回 applicable:false。 */
const UPDATE_CHECKER = createUpdateChecker({
  here: HERE,
  registry: envFirst("PROMPT_BOARD_NPM_REGISTRY", "https://registry.npmjs.org"),
});

/** ComfyUI 的 API 基地址。 */
function defaultComfyUrl() {
  return envFirst("PROMPT_BOARD_COMFY_URL", "http://127.0.0.1:8188");
}

/**
 * ComfyUI 安装根目录的候选位置。
 *
 * 顺序有意义：先看显式配置，再看环境变量，最后才看常见安装路径。
 * 都存在时只取第一个，不做合并——两个 ComfyUI 同时挂着时合并会让工作流列表出现重复条目。
 *
 * 这里的硬编码只作为「最后兜底」，不是必需：别人装在 /opt/ComfyUI 上时，
 * 只要配了 comfyInputDir，env-probe 会从它反推出真正的根目录。
 */
const IS_WIN = process.platform === "win32";

const COMFY_ROOT_CANDIDATES = [
  envFirst("PROMPT_BOARD_COMFY_ROOT", ""),
  ...(IS_WIN ? [
    "D:\\ComfyUI\\ComfyUI_windows_portable\\ComfyUI",
    "D:\\ComfyUI",
    "C:\\ComfyUI_windows_portable\\ComfyUI",
    "C:\\ComfyUI",
    join(process.env.USERPROFILE || "", "ComfyUI"),
  ] : [
    "/opt/ComfyUI",
    join(process.env.HOME || "", "ComfyUI"),
  ]),
].filter(Boolean);

/**
 * 工作流源目录：同步模块监听这些位置，新增或删除后重扫。
 *
 * 默认值只给「作者本机的常见布局」，公开分发时别人应该靠配置或环境变量。
 * 所以这里按 ComfyUI 根候选推导，而不是写死四条绝对路径——
 * 别人把 ComfyUI 装在 C:\ComfyUI 时，推导出来的目录自动就是对的。
 */
function defaultWorkflowDirs() {
  const fromEnv = envFirst("PROMPT_BOARD_WORKFLOW_DIRS", "");
  if (fromEnv) return fromEnv.split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
  const dirs = [];
  for (const root of COMFY_ROOT_CANDIDATES) {
    if (!root) continue;
    // 与 lib/scan-workflows.js 同一判据：只收真实存在的目录。
    // 不门控的话，别人机器上首次打开面板会看到 5 条「工作流目录不存在」，
    // 全是内置候选，跟他自己的配置毫无关系，纯噪音。
    const wfSub = join(root, "user", "default", "workflows");
    const hasRoot = existsSync(root);
    const hasSub = existsSync(wfSub);
    if (hasRoot) dirs.push(root);
    if (hasSub) dirs.push(wfSub);
  }
  // 一个都不存在：留第一个候选当锚点，warnings 里那条才有具体路径可说。
  if (!dirs.length && COMFY_ROOT_CANDIDATES[0]) dirs.push(COMFY_ROOT_CANDIDATES[0]);
  // 作者本机的自建工作流库。**必须与 lib/scan-workflows.js 的 AUTHOR_EXTRA 一致**：
  // 少了这两条，sync 扫不到工作流库，会把库里的条目全判成 missing（exists=false），
  // 面板上 30 条工作流集体变灰 —— 2026-12-13 踩过，根因就是这里漏了。
  const authorExtra = [
    "D:\\vibe-coding\\生图\\工作流库",
    "D:\\ComfyUI\\_moss_setup\\api_workflows",
  ];
  for (const p of authorExtra) {
    try {
      if (existsSync(p)) dirs.push(p);
    } catch { /* 权限/盘符问题，跳过 */ }
  }
  const extra = envFirst("PROMPT_BOARD_EXTRA_WORKFLOW_DIRS", "");
  if (extra) dirs.push(...extra.split(/[;\n]/).map((s) => s.trim()).filter(Boolean));
  // 去重但保持顺序
  return [...new Set(dirs)];
}

/** 参考图 / 姿势库相关目录。未配置时留空，由 boot 报 warnings。 */
function defaultComfyInput() {
  // 没配就按第一个存在的根候选推 input 目录，而不是写死某台机器的路径。
  const fromEnv = envFirst("PROMPT_BOARD_COMFY_INPUT", "");
  if (fromEnv) return fromEnv;
  for (const root of COMFY_ROOT_CANDIDATES) {
    if (!root) continue;
    const candidate = join(root, "input");
    if (existsSync(candidate)) return candidate;
  }
  return "";
}
function defaultPoseRoot() {
  // 姿势库是可选功能，不配就是空——公开分发时不该假设别人有这个目录。
  // 作者本机的约定位置作为兜底：存在就用，不存在就留空（面板会提示「未配置」）。
  const fromEnv = envFirst("PROMPT_BOARD_POSE_ROOT", "");
  if (fromEnv) return fromEnv;
  const legacy = "D:\\AI-Pose-Gallery-zh";
  return existsSync(legacy) ? legacy : "";
}
function defaultAttachmentsDir() {
  // 附件目录默认跟着 dsh 的数据根走，不写死任何盘符。
  const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || "", ".dsh");
  return envFirst("PROMPT_BOARD_ATTACHMENTS", home ? join(home, "attachments") : "");
}

/**
 * 运行时配置。apply() 里按传入的 config 覆盖一次；
 * 各 route handler 一律读 CFG，不读模块级常量，保证热改配置后行为跟着变。
 */
let CFG = {
  comfyUrl: defaultComfyUrl(),
  workflowDirs: defaultWorkflowDirs(),
  comfyInputDir: defaultComfyInput(),
  poseRoot: defaultPoseRoot(),
  attachmentsDir: defaultAttachmentsDir(),
  maxBodyBytes: 2 * 1024 * 1024,
  jobTtlMs: 6 * 60 * 60 * 1000,
  draftTtlMs: 10 * 60 * 1000,
  maxJobs: 500,
  warnings: [],
};

/**
 * 把 config 合并进 CFG，并把「配置了但路径不存在」这类问题收进 warnings。
 *
 * 不在这里抛错：插件装错路径时应该能打开面板看到「哪个目录没配对」，
 * 而不是整个插件加载失败、连面板都进不去——那样用户只能去翻日志。
 */
function resolveConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const pickStr = (v, fallback) => (typeof v === "string" && v.trim() ? v.trim() : fallback);
  const pickNum = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);
  const pickArr = (v, fallback) => {
    const arr = Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()) : null;
    return arr && arr.length ? arr : fallback;
  };

  const warnings = [];
  const next = {
    comfyUrl: pickStr(c.comfyUrl, defaultComfyUrl()).replace(/\/+$/, ""),
    workflowDirs: pickArr(c.workflowDirs, defaultWorkflowDirs()),
    comfyInputDir: pickStr(c.comfyInputDir, defaultComfyInput()),
    poseRoot: pickStr(c.poseRoot, defaultPoseRoot()),
    attachmentsDir: pickStr(c.attachmentsDir, defaultAttachmentsDir()),
    maxBodyBytes: pickNum(c.maxBodyBytes, 2 * 1024 * 1024),
    jobTtlMs: pickNum(c.jobTtlMs, 6 * 60 * 60 * 1000),
    draftTtlMs: pickNum(c.draftTtlMs, 10 * 60 * 1000),
    maxJobs: pickNum(c.maxJobs, 500),
    warnings,
  };

  // comfyUrl 必须是能解析的 http(s) 地址。写错的话所有请求都会在
  // fetch 里抛「Failed to parse URL」，那个报错对用户毫无信息量。
  try {
    const u = new URL(next.comfyUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      warnings.push({ field: "comfyUrl", level: "error", message: `comfyUrl 必须是 http/https：${next.comfyUrl}` });
    }
  } catch {
    warnings.push({ field: "comfyUrl", level: "error", message: `comfyUrl 不是合法 URL：${next.comfyUrl}` });
  }

  for (const d of next.workflowDirs) {
    if (!existsSync(d)) warnings.push({ field: "workflowDirs", level: "warn", message: `工作流目录不存在：${d}` });
  }
  if (next.comfyInputDir && !existsSync(next.comfyInputDir)) {
    warnings.push({ field: "comfyInputDir", level: "warn", message: `ComfyUI 输入目录不存在：${next.comfyInputDir}` });
  }
  if (next.poseRoot && !existsSync(next.poseRoot)) {
    warnings.push({ field: "poseRoot", level: "warn", message: `姿势库目录不存在：${next.poseRoot}` });
  }
  if (next.attachmentsDir && !existsSync(next.attachmentsDir)) {
    warnings.push({ field: "attachmentsDir", level: "warn", message: `附件目录不存在：${next.attachmentsDir}` });
  }

  return next;
}

/** 便捷读取，避免每处都写 CFG.comfyUrl。 */
const COMFY = () => CFG.comfyUrl;
const COMFY_INPUT = () => CFG.comfyInputDir;
const POSE_ROOT = () => CFG.poseRoot;
const ATTACHMENTS_DIR = () => CFG.attachmentsDir;
const WF_DIRS = () => CFG.workflowDirs;

/** 内存里的任务表：promptId -> { workflow, startedAt, state } */
const JOBS = new Map();

/** 面板要的共享状态：草稿由 agent 侧推入，前端轮询取走。 */
const STATE = { draftSeq: 0, draft: null };

/** 参考图节点类型。与前端 refNodes 保持同一份判据。 */
const REF_TYPES = /^(LoadImage|LoadImageMask|LoadImageOutput|VHS_LoadImagePath|Image Load)$/i;

/**
 * 给工作流图上的 LoadImage 节点补上默认文件名（current）。
 *
 * workflows.json 里的 graph.nodes 只有 id/type/坐标，没有默认值，
 * 而前端要靠默认文件名（src.png / face.png / mask.png）判断每个槽位是干什么的。
 * 这里按需读一次工作流文件补上，带 mtime 缓存，不重复读盘。
 */
const refInfoCache = new Map();

async function refNodesOf(wfEntry) {
  if (!wfEntry || wfEntry.format !== "api" || !wfEntry.path) return [];
  const key = `${wfEntry.path}`;
  let stamp = 0;
  try { stamp = (await stat(wfEntry.path)).mtimeMs; } catch { return []; }
  const hit = refInfoCache.get(key);
  if (hit && hit.stamp === stamp) return hit.nodes;

  let nodes = [];
  try {
    const raw = JSON.parse(await readFile(wfEntry.path, "utf8"));
    const g = raw && raw.prompt ? raw.prompt : raw;
    if (g && typeof g === "object") {
      for (const [id, nd] of Object.entries(g)) {
        if (!nd || typeof nd !== "object") continue;
        if (!REF_TYPES.test(String(nd.class_type || ""))) continue;
        const v = nd.inputs && nd.inputs.image;
        nodes.push({
          id: String(id),
          type: String(nd.class_type),
          current: Array.isArray(v) ? "" : String(v || ""),
        });
      }
    }
  } catch { nodes = []; }

  refInfoCache.set(key, { stamp, nodes });
  return nodes;
}

/**
 * 外部任务视图：不管任务是谁提交的（面板 / agent / ComfyUI 界面），
 * 都从 ComfyUI 的队列与历史里读出来，供面板实时显示。
 *
 * 面板自己提交的任务有 JOBS 记录（工作流名、开始时间），
 * 外部提交的没有——所以这里按 ComfyUI 的 /queue 和 /history 反推，
 * 工作流名靠「提交载荷里的节点集合」与本地工作流做指纹匹配。
 */
const fingerprintCache = new Map();

/**
 * 把一份 API 格式的工作流算成可比较的指纹。
 *
 * 只取「节点 id + 类型」会塌缩：31 个 api 工作流只落出 20 个唯一指纹，
 * 7 组互相碰撞（12/14/14b/14c/16 五合一、01 与 02、03 与 04、08 与 19…），
 * 于是实时页把任务标成数组序靠前的那个名字——显示错的比显示"未知"更糟。
 *
 * 所以把能区分同类工作流的关键参数也编进去：采样器的 steps/cfg、
 * 空 latent 的宽高、参考图节点的默认文件名。这些恰好是同族工作流
 * （同一套节点、只差参数）之间唯一的不同。
 */
export function fingerprintOf(prompt) {
  if (!prompt || typeof prompt !== "object") return "";
  const parts = [];
  for (const [id, nd] of Object.entries(prompt)) {
    if (!nd || typeof nd !== "object") continue;
    const ty = String(nd.class_type || "");
    const inp = nd.inputs || {};
    let extra = "";
    if (/KSampler|SamplerCustom/i.test(ty)) {
      extra = `|s${inp.steps ?? ""}|c${inp.cfg ?? ""}`;
    } else if (/EmptyLatent|EmptySD3Latent|EmptyImage/i.test(ty)) {
      extra = `|${inp.width ?? ""}x${inp.height ?? ""}`;
    } else if (REF_TYPES.test(ty)) {
      const img = Array.isArray(inp.image) ? "link" : String(inp.image ?? "");
      extra = `|${img}`;
    }
    parts.push(`${id}:${ty}${extra}`);
  }
  parts.sort();
  return parts.join("||");
}

/**
 * 本地工作流指纹表，带 mtime 缓存。
 *
 * 每条目同时带三份判据：
 *   fp      —— 含参数的全指纹（steps/cfg/尺寸/参考图），精确匹配用
 *   struct  —— 只取节点类型集合的「结构指纹」，不含任何参数，改过参数也能认出
 *   models  —— workflows.json 里声明的权重文件名，结构打平时用来判家族/挑唯一
 */
export async function localFingerprints(list) {
  const out = [];
  for (const w of list) {
    if (!w || w.format !== "api" || !w.path) continue;
    let stamp = 0;
    try { stamp = (await stat(w.path)).mtimeMs; } catch { continue; }
    const hit = fingerprintCache.get(w.path);
    const models = w.models && typeof w.models === "object" ? w.models : {};
    const base = { name: w.name, models, baseModel: String(w.baseModel || "") };
    if (hit && hit.stamp === stamp) { out.push({ ...base, fp: hit.fp, struct: hit.struct }); continue; }
    try {
      const raw = JSON.parse(await readFile(w.path, "utf8"));
      const g = raw && raw.prompt ? raw.prompt : raw;
      const fp = fingerprintOf(g);
      const struct = structKeyOf(fp);
      fingerprintCache.set(w.path, { stamp, fp, struct });
      if (fp) out.push({ ...base, fp, struct });
    } catch { /* 单条读失败不影响其余 */ }
  }
  return out;
}

/**
 * 结构指纹：把含参指纹压成「节点类型集合」，一个参数都不留。
 *
 * 指纹段形如 "6:KSampler|s25|c1"：先剥 "id:" 前缀、再砍 "|参数" 后缀，只留纯类型名。
 * 30 多份 api 工作流压完只剩 19 个结构组，6 组互相重合——所以结构指纹只能算
 * 「第一档证据」，重合时必须继续往下判，不能直接认。
 */
export function structKeyOf(fp) {
  const set = new Set();
  for (const part of String(fp || "").split("||")) {
    const ty = part.replace(/^[^:]*:/, "").split("|")[0].trim();
    if (ty) set.add(ty);
  }
  return [...set].sort().join("|");
}

/** 去掉目录与扩展名，只留权重文件名主体（面板显示用）。 */
function shortWeightName(v) {
  const s = String(v || "").trim();
  if (!s) return "";
  return s.split(/[\\/]/).pop().replace(/\.(safetensors|gguf|ckpt|pt|pth|bin)$/i, "");
}

/**
 * 从一份提交载荷里读权重文件名。
 *
 * 这是「结构打平」时唯一还能分开 krea2 系 / qwen 系 / illustrious 的判据：
 * 节点类型可以一模一样，装在里面的模型不会撒谎。
 */
export function modelSigOf(graph) {
  const out = { unet: "", ckpt: "", lora: "", clip: "", vae: "" };
  if (!graph || typeof graph !== "object") return out;
  for (const nd of Object.values(graph)) {
    if (!nd || typeof nd !== "object") continue;
    const ty = String(nd.class_type || "");
    const inp = nd.inputs || {};
    if (!out.unet && /UNETLoader/i.test(ty) && typeof inp.unet_name === "string") out.unet = inp.unet_name;
    if (!out.ckpt && /CheckpointLoader/i.test(ty) && typeof inp.ckpt_name === "string") out.ckpt = inp.ckpt_name;
    if (!out.lora && /LoraLoader/i.test(ty) && typeof inp.lora_name === "string") out.lora = inp.lora_name;
    if (!out.clip && /CLIPLoader/i.test(ty) && typeof inp.clip_name === "string") out.clip = inp.clip_name;
    if (!out.vae && /VAELoader/i.test(ty) && typeof inp.vae_name === "string") out.vae = inp.vae_name;
  }
  return out;
}

/** 提交载荷与候选工作流声明的权重重合个数（两侧都非空才比）。 */
function modelHits(sig, models) {
  const m = models && typeof models === "object" ? models : {};
  const pairs = [
    [sig.unet, m.unet],
    [sig.ckpt, m.checkpoint],
    [sig.lora, m.lora],
    [sig.clip, m.clip],
    [sig.vae, m.vae],
  ];
  let hits = 0;
  for (const [a, b] of pairs) {
    if (!a || !b) continue;
    if (shortWeightName(a).toLowerCase() === shortWeightName(b).toLowerCase()) hits += 1;
  }
  return hits;
}

/** 按主权重文件名认出「这是哪个系列的」，认不出返回空串。 */
function familyOf(sig, table) {
  const core = shortWeightName(sig.unet || sig.ckpt).toLowerCase();
  if (!core) return "";
  const hit = table.find((t) => {
    const m = t.models || {};
    return [m.unet, m.checkpoint].some((v) => v && shortWeightName(v).toLowerCase() === core);
  });
  if (!hit) return "";
  return String(hit.baseModel || shortWeightName(sig.unet || sig.ckpt));
}

/**
 * 用指纹找最像的本地工作流名。四档，从硬到软，谁先唯一谁定案：
 *
 *   1. 全指纹（含参数）唯一命中        → 名字，无标注（原样，最可信）
 *   2. 结构指纹（节点类型集合）唯一命中 → 名字 +「参数已改」
 *   3. 结构指纹多解时按权重文件名挑    → 挑出唯一就同名 +「参数已改」（这才是
 *      08-krea-t2i / 19-krea2-personalmix 这种「同节点、只差 LoRA」的正解）
 *   4. 结构全对不上：先试 0.95 以上的类型集合近似（要求唯一最高，0.8 会把
 *      删了一个节点的工作流认成自己），再退到「按主模型认系列」
 *
 * 只有连主模型都认不出时才返回空——这时前端打「未知工作流（外部提交）」。
 * 旧实现精确命中多解就返回空串，等于把「同节点同参数、只差 LoRA」的一整类
 * 外部任务全判成未知。
 */
export function matchWorkflow(fp, table, graph) {
  const out = { name: "", note: "", family: "" };
  if (!fp || !Array.isArray(table) || !table.length) return out;

  const sig = modelSigOf(graph);
  const exact = table.filter((t) => t.fp === fp);
  if (exact.length === 1) { out.name = exact[0].name; return out; }

  const pick = (list) => {
    if (list.length !== 1) return null;
    const t = list[0];
    out.name = t.name;
    if (t.fp !== fp) out.note = "params";
    return t;
  };

  // 第二档：结构指纹
  const struct = structKeyOf(fp);
  const sameStruct = table.filter((t) => t.struct === struct);
  if (pick(sameStruct)) return out;

  // 第三档：结构多解 → 权重文件名挑唯一
  if (sameStruct.length > 1) {
    const scored = sameStruct
      .map((t) => ({ t, hits: modelHits(sig, t.models) }))
      .filter((x) => x.hits > 0);
    if (scored.length) {
      const max = Math.max(...scored.map((x) => x.hits));
      const top = scored.filter((x) => x.hits === max).map((x) => x.t);
      if (pick(top)) return out;
    }
  }

  // 第四档之一：类型集合 0.95 以上近似，唯一最高才算
  const setOf = (s) => new Set(String(s || "").split("||")
    .map((x) => x.replace(/^[^:]*:/, "").split("|")[0])
    .filter(Boolean));
  const target = setOf(fp);
  let best = { list: [], score: 0 };
  for (const t of table) {
    const cur = setOf(t.fp);
    if (!cur.size) continue;
    let inter = 0;
    for (const x of target) if (cur.has(x)) inter += 1;
    const score = inter / Math.max(target.size, cur.size);
    if (score > best.score) best = { list: [t], score };
    else if (score === best.score && score > 0) best.list.push(t);
  }
  if (best.score >= 0.95 && best.list.length === 1) {
    out.name = best.list[0].name;
    out.note = "params";
    return out;
  }

  // 第四档之二：结构全对不上，但主模型认识 → 至少显示系列
  const fam = familyOf(sig, table);
  if (fam) { out.family = fam; out.note = "structure"; }
  return out;
}

/**
 * 外部提交任务的附加信息。
 *
 * source=external 的条目面板拿不到工作流名也不该只显示「未知」——把
 * promptId 前 8 位、节点数、steps/cfg/尺寸、主权重文件名一起带出去，
 * 至少能看出这是哪个 agent、哪套模型、什么参数跑的。
 */
export function externalMetaOf(graph, info, promptId) {
  const sig = modelSigOf(graph);
  const pick = (v) => shortWeightName(v);
  return {
    promptId8: String(promptId || "").slice(0, 8),
    nodes: graph && typeof graph === "object" ? Object.keys(graph).length : 0,
    steps: info && info.steps !== null && info.steps !== undefined ? info.steps : null,
    cfg: info && info.cfg !== null && info.cfg !== undefined ? info.cfg : null,
    width: info && info.width !== null && info.width !== undefined ? info.width : null,
    height: info && info.height !== null && info.height !== undefined ? info.height : null,
    model: pick(sig.unet || sig.ckpt),
    lora: pick(sig.lora),
  };
}

/**
 * 从一份 prompt 载荷里摘出提示词文本与采样参数。
 *
 * 正负向不能靠「第一个遇到的编码节点」猜——Object.values 的顺序是键插入序，
 * 纯数字键还会被 JS 强制升序，同一个函数换个工作流就抓反了。
 * 正确做法是先读 KSampler 的 positive / negative 连线拿到两个节点 id，按 id 取值。
 * 只有连线解析不出来时才回退到「第一个编码节点当正向」。
 */
function promptsOf(prompt) {
  const out = { positive: "", negative: "", seed: null, steps: null, cfg: null, width: null, height: null };
  if (!prompt || typeof prompt !== "object") return out;

  const POS_KEYS = ["prompt", "text", "clip_l", "t5xxl", "text_g", "text_l"];
  const NEG_KEYS = ["negative_prompt", "negative", "text_neg"];

  /**
   * 取某个节点（可选槽位）的文本。
   *
   * slot 很关键：TextEncodeQwenImage21 这类节点是**单节点双输出槽**
   * （output:["CONDITIONING","CONDITIONING","LATENT"]，
   *   output_name:["positive","negative","latent"]），
   * KSampler 用 positive:["4",0] / negative:["4",1] 同时接它的两个槽。
   * 只按 nodeId 取值会让正负向读到同一段文本——负向看起来永远是正向的复制。
   * slot===1 说明要的是负向槽，优先读 negative_prompt。
   */
  const textOf = (nodeId, slot) => {
    const nd = prompt[String(nodeId)];
    if (!nd || typeof nd !== "object" || !nd.inputs) return "";
    const inp = nd.inputs;
    // 槽位语义是明确的，不能互相回落：
    //   slot 1 = 负向槽 → 只读负向字段，那里没有负向文本就是空
    //   slot 0 = 正向槽 → 只读正向字段
    // 之前 slot===1 查不到就回落到 POS_KEYS，导致 negative_prompt 为 "" 的
    // 工作流（01-qwen-t2i / 10-qwen-pose-ref / 我的工作流-Qwen21越狱版）
    // 负向被填成正向的副本，看起来像"负向没生效"。
    const keys = Number(slot) === 1 ? NEG_KEYS : POS_KEYS;
    for (const k of keys) {
      const v = inp[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };

  // 一、按 KSampler 连线精确取正负向（记住整条 link，含槽位号）
  let posLink = null;
  let negLink = null;
  for (const nd of Object.values(prompt)) {
    if (!nd || typeof nd !== "object" || !nd.inputs) continue;
    if (!/KSampler|SamplerCustom/i.test(String(nd.class_type || ""))) continue;
    if (Array.isArray(nd.inputs.positive) && nd.inputs.positive.length) posLink = nd.inputs.positive;
    if (Array.isArray(nd.inputs.negative) && nd.inputs.negative.length) negLink = nd.inputs.negative;
    if (out.seed === null) {
      const s = nd.inputs.seed !== undefined ? nd.inputs.seed : nd.inputs.noise_seed;
      if (s !== undefined && s !== null) out.seed = s;
    }
    if (out.steps === null && nd.inputs.steps !== undefined) out.steps = nd.inputs.steps;
    if (out.cfg === null && nd.inputs.cfg !== undefined) out.cfg = nd.inputs.cfg;
  }
  if (posLink) out.positive = textOf(posLink[0], posLink[1]);
  if (negLink) out.negative = textOf(negLink[0], negLink[1]);

  // 二、尺寸
  for (const nd of Object.values(prompt)) {
    if (!nd || typeof nd !== "object" || !nd.inputs) continue;
    if (/EmptyLatent|EmptySD3Latent|EmptyImage/i.test(String(nd.class_type || ""))) {
      if (out.width === null && nd.inputs.width !== undefined) out.width = nd.inputs.width;
      if (out.height === null && nd.inputs.height !== undefined) out.height = nd.inputs.height;
    }
  }

  // 三、回退：只在连线解析不出来时才兜底。
  // 已经通过连线取到槽位的，空就是空——负向槽本来就可能是空，
  // 再兜底会把它填成别处的文本，反而制造错误。
  if ((!out.positive && !posLink) || (!out.negative && !negLink)) {
    const negSet = new Set();
    for (const nd of Object.values(prompt)) {
      if (!nd || typeof nd !== "object" || !nd.inputs) continue;
      for (const k of NEG_KEYS) {
        const v = nd.inputs[k];
        if (typeof v === "string" && v.trim()) negSet.add(v.trim());
      }
    }
    if (!out.negative && !negLink && negSet.size) out.negative = [...negSet][0];
    if (!out.positive && !posLink) {
      for (const nd of Object.values(prompt)) {
        if (!nd || typeof nd !== "object" || !nd.inputs) continue;
        if (!/TextEncode|CLIPTextEncode|T5/i.test(String(nd.class_type || ""))) continue;
        for (const k of POS_KEYS) {
          const v = nd.inputs[k];
          if (typeof v === "string" && v.trim() && !negSet.has(v.trim())) { out.positive = v.trim(); break; }
        }
        if (out.positive) break;
      }
    }
  }
  return out;
}

/** 从一份 prompt 载荷里摘出参考图文件名，按节点 id 记。 */
function refImagesOf(prompt) {
  const out = {};
  if (!prompt || typeof prompt !== "object") return out;
  for (const [id, nd] of Object.entries(prompt)) {
    if (!nd || typeof nd !== "object") continue;
    if (!REF_TYPES.test(String(nd.class_type || ""))) continue;
    const v = nd.inputs && nd.inputs.image;
    if (typeof v === "string" && v.trim()) out[String(id)] = v.trim();
  }
  return out;
}

/** 可选的节点级进度跟踪器；lib/progress.js 存在时才有值。 */
let TRACKER = null;
/** 可选的工作流目录同步器；lib/sync.js 存在时才有值。 */
let SYNCER = null;
/** comfy 探测缓存，避免每 2 秒轮询都打一次 8188。 */
let comfyCache = { at: 0, value: null };
/** 自动发现失败的负缓存时间戳：15 秒内不重复跑 netstat。 */
let comfyDiscoverMissAt = 0;
const COMFY_DISCOVER_NEG_MS = 15000;
/** lib/comfy-discover.js 的懒加载 promise；模块缺失时为 null，探测退回原路径。 */
let comfyDiscoverMod = null;
/** comfyAlive 并发去重：/boot /state /ping 同时来时只跑一次探测/发现。 */
let comfyAliveInFlight = null;

/**
 * 统一的错误响应体。
 *
 * 每个失败都带一个稳定的 code（前端按 code 选文案，不解析中文 error 串——
 * 中文改一个字前端就匹配不上，这是上次踩过的坑）。error 只做人读兜底。
 */
function fail(res, status, code, message, extra) {
  return sendJson(res, status, Object.assign({ ok: false, code, error: message }, extra || {}));
}

async function mtimeOf(path) {
  try {
    const s = await stat(path);
    return Math.round(s.mtimeMs);
  } catch {
    return 0;
  }
}

function sendJson(res, code, obj) {
  if (res.headersSent) return;
  try {
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(obj));
  } catch {
    // 连接已被对端关掉（面板关闭 / 刷新）时 writeHead 会抛 ERR_STREAM_WRITE_AFTER_END。
    // 这不是插件故障，吞掉即可，否则每关一次面板都在宿主日志里留一条 500。
    try { res.end(); } catch { /* 已断开 */ }
  }
}

function sameOriginAllowed(req, res) {
  const origin = String(req.headers.origin || "").trim();
  const host = String(req.headers.host || "").trim();
  if (!origin) return true;
  if (origin === "null") { fail(res, 403, "cross_origin", "cross-origin blocked"); return false; }
  try {
    if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
      fail(res, 403, "cross_origin", "cross-origin blocked");
      return false;
    }
  } catch {
    fail(res, 403, "bad_origin", "bad origin");
    return false;
  }
  return true;
}

/** 请求体超限时用这个错误类型，调用方才能给出 413 而不是 400。 */
class BodyError extends Error {
  constructor(message, code = "bad_body", status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function readJsonBody(req, limit = CFG.maxBodyBytes) {
  const declared = Number(req.headers["content-length"] || 0);
  // 先看 Content-Length：超限时立刻回 413，不必把 200MB 收进内存再判断。
  if (declared > limit) {
    throw new BodyError(`请求体 ${declared} 字节，超过上限 ${limit} 字节`, "body_too_large", 413);
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new BodyError(`请求体超过上限 ${limit} 字节`, "body_too_large", 413);
      chunks.push(chunk);
    }
  } catch (e) {
    if (e instanceof BodyError) throw e;
    // 客户端中途断开：req 会抛 aborted。这不该被当成插件错误。
    throw new BodyError(`请求体读取中断：${e?.message || e}`, "body_aborted", 400);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new BodyError(`JSON 解析失败：${e.message}`, "bad_json", 400);
  }
}

/** 把 readJsonBody 抛出的错误转成响应，调用方统一写成 `catch (e) { return replyBodyError(res, e); }`。 */
function replyBodyError(res, e) {
  const status = e instanceof BodyError ? e.status : 400;
  const code = e instanceof BodyError ? e.code : "bad_body";
  return fail(res, status, code, String(e?.message || e));
}

async function readJsonFile(path, fallback) {
  try {
    const text = await readFile(path, "utf8");
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** 负向分组一律可叠加；判据与 client.js / build-library.mjs 保持一致。 */
function isNegativeGroup(g) {
  if (!g) return false;
  if (g.polarity === "negative") return true;
  const gid = String(g.id || "");
  if (/^negative_|^local_neg_/.test(gid)) return true;
  return /负向|负面/.test(String(g.name || ""));
}

/**
 * 旧词库把「负向·手部」「负向·解剖崩坏」标成了 multi:false，前端按分组单选，
 * 点第二个崩点词会把第一个删掉。读盘时统一修正，老用户升级后无需重跑词库生成。
 */
function normalizeLibrary(lib) {
  if (!lib || typeof lib !== "object" || !Array.isArray(lib.groups)) return lib;
  for (const g of lib.groups) {
    if (g && typeof g === "object" && isNegativeGroup(g)) g.multi = true;
  }
  return lib;
}

/**
 * 现场重建 workflow-meta.json —— C 方案：改完工作流，告警自动消失。
 *
 * 为什么不 import：build-workflow-meta.mjs 是带顶层副作用的执行体（模块加载时就
 * parseArgs、读盘、写文件），import 进来会当场跑一遍且拿不到结果。只能起子进程。
 *
 * 为什么不在 boot 里无条件跑：全量体检要读 44 份工作流 + 拉 /object_info 比对模型，
 * 8G 机器上几秒起步，每次开面板都卡一下不可接受。所以只在「过期」时跑。
 *
 * 过期判据：任一被监听目录里有 .json 比 workflow-meta.json 新 → 快照已落后。
 * 判据保守（宁可多重算一次），因为重算失败的代价只是慢，漏算的代价是告警骗人。
 */
/**
 * 找可用的 node 可执行文件。
 *
 * 关键坑：**不能在 Electron 宿主里用 `process.execPath`**。
 * dsh 桌面版跑在 Electron 里，`process.execPath` 指向的是 DSH 主程序（dsh.exe），
 * 拿它去 `execFile(script.mjs)` 等于再拉起一个 DSH 实例，构建脚本根本不会执行——
 * 而且不报错，重建静默失败，表现为「告警永远不更新」。
 *
 * 所以顺序是：显式环境变量 → 已知的本机 node → PATH 里的 node → 最后才退回 execPath
 * （非 Electron 环境，如 `node index.js` 直接跑，execPath 就是 node，可用）。
 */
function resolveNodeBin() {
  const cands = [
    process.env.DSH_NODE_BIN,
    process.env.PROMPT_BOARD_NODE_BIN,
    "D:\\DeepSeekHar\\node\\node.exe",
    "D:\\DeepSeekHar\\node-real\\node.exe",
  ].filter(Boolean);
  for (const p of cands) {
    try {
      if (existsSync(p)) return p;
    } catch { /* 忽略 */ }
  }
  // PATH 里的 node：Electron 宿主里 process.versions.electron 有值，
  // 此时 execPath 不可用，必须另找；纯 node 环境则 execPath 就是对的。
  const isElectron = Boolean(process.versions && process.versions.electron);
  if (!isElectron) return process.execPath;
  const pathVar = process.env.PATH || process.env.Path || "";
  for (const dir of pathVar.split(IS_WIN ? ";" : ":")) {
    if (!dir) continue;
    const exe = join(dir, IS_WIN ? "node.exe" : "node");
    try {
      if (existsSync(exe)) return exe;
    } catch { /* 忽略 */ }
  }
  return ""; // 空串 = 找不到，调用方会报错而不是拿 execPath 瞎试
}

let META_REBUILDING = null; // 同一时刻只跑一个重建
let lastMeta=null, checking=null, checkedAt=0;
function refreshChecks(){
  if(checking || Date.now()-checkedAt<60000) return;
  checking=rebuildMetaIfStale().then(result=>{lastMeta=result;return getGuard(result.rebuilt)})
    .catch(e=>{GUARD_LAST={available:false,reason:String(e)}})
    .finally(()=>{checkedAt=Date.now();checking=null});
}
let GUARD_LAST = null;      // 上一次防线检查结果（缓存，避免每次 boot 都扫）

/**
 * 跑一次工作流防线（scripts/guard-workflows.mjs），把结果并进 boot 响应。
 *
 * 为什么要放进运行时：防线脚本只接进 verify.mjs 时，它只在「有人主动跑 verify」时生效。
 * 画板才是日常入口——改完工作流点开画板，就该直接看到「这条到底能不能真跑」，
 * 而不是等某个记得跑脚本的人来发现。
 *
 * 设计取舍：
 *   - 只在快照刚重建过、或缓存超过 60s 时才真跑，不做成每次 boot 都起子进程；
 *   - **失败绝不阻断 boot**：guard 崩了、node 找不到、ComfyUI 没开，都只是让
 *     guard 字段变成 unavailable，画板照常出数据。防线是增益，不是闸门。
 *   - exit 1 不算「运行失败」，那是「查出了真问题」，要把 findings 带回去。
 */
async function runGuardOnce() {
  const nodeBin = resolveNodeBin();
  const script = join(HERE, "scripts", "guard-workflows.mjs");
  if (!existsSync(script)) return { available: false, reason: "防线脚本不存在" };
  if (!nodeBin) return { available: false, reason: "找不到可用的 node" };

  return new Promise((resolve) => {
    execFile(
      nodeBin,
      [script, "--json"],
      { cwd: HERE, timeout: 180000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        // exit 1 = 有真问题，属于正常输出；只有拿不到可解析 JSON 才算运行失败
        let parsed = null;
        try {
          parsed = JSON.parse(String(stdout || "").trim());
        } catch { /* 落到下面 */ }
        if (!parsed) {
          resolve({
            available: false,
            reason: `防线未产出结果：${String((err && err.message) || err || "无输出")}`,
          });
          return;
        }
        resolve({
          available: true,
          ok: Boolean(parsed.ok),
          total: parsed.total,
          hardErrors: parsed.hardErrors,
          softWarns: parsed.softWarns,
          dupIds: parsed.dupIds || [],
          // 只把「有问题的条目」带回前端，全量太肥；每条只留 id/name/issues
          problems: (parsed.findings || []).map((f) => ({
            id: f.id,
            name: f.name,
            issues: (f.issues || []).map((i) => ({
              code: i.code,
              level: i.level,
              msg: i.msg,
              hint: i.hint || "",
            })),
          })),
          at: Date.now(),
        });
      },
    );
  });
}

/**
 * 带缓存的防线调用。
 * force=true 用于「快照刚重建过」的场景——那时工作流刚变，缓存必须失效。
 */
async function getGuard(force) {
  const TTL = 60000;
  if (!force && GUARD_LAST && Date.now() - (GUARD_LAST.at || 0) < TTL) return GUARD_LAST;
  try {
    GUARD_LAST = await runGuardOnce();
  } catch (e) {
    GUARD_LAST = { available: false, reason: `防线异常：${String((e && e.message) || e)}` };
  }
  return GUARD_LAST;
}

async function rebuildMetaIfStale() {
  const metaPath = WFMETA_FILE();
  const metaMtime = await mtimeOf(metaPath);
  if (!metaMtime) return { rebuilt: false, reason: "meta 不存在，等构建脚本生成" };

  // 快照过期判据：state/workflows.json 或任一源工作流文件比 meta 新。
  // 2026-12-20 修正：旧实现只看 WF_DIRS 顶层 .json——漏了 workflows.json 本身，
  // 也漏了自建工作流库的子目录（工作流库/Qwen/*.json 等，允许向下走一层）。
  // 结果：改了子目录里的工作流、sync 重写了 workflows.json，meta 仍判「最新」不重建，
  // label/notes/status 永远停在旧快照（12-sam-auto-inpaint-fast 的 ·不可用 就是这么留住的）。
  let newest = 0;
  let newestFile = "";
  const noteNewest = async (p) => {
    const mt = await mtimeOf(p);
    if (mt > newest) { newest = mt; newestFile = p; }
  };
  await noteNewest(WF_FILE());
  const ONE_LEVEL_WF_DIR = /(?:user[\\/]default[\\/]workflows|工作流库)[\\/]?$/i;
  for (const dir of WF_DIRS()) {
    let names = [];
    try { names = await readdir(dir); } catch { continue; /* 目录不存在，跳过 */ }
    for (const name of names) {
      const full = join(dir, name);
      if (/\.json$/i.test(name)) { await noteNewest(full); continue; }
      if (!ONE_LEVEL_WF_DIR.test(String(dir))) continue;
      let children = [];
      try { children = await readdir(full, { withFileTypes: true }); } catch { continue; }
      for (const ent of children) {
        if (!ent || !ent.isFile()) continue;
        if (!/\.json$/i.test(ent.name) || /\.bak/i.test(ent.name)) continue;
        await noteNewest(join(full, ent.name));
      }
    }
  }
  if (newest <= metaMtime) return { rebuilt: false, reason: "快照是最新的" };

  // 已在跑就等它，不并发
  if (META_REBUILDING) return META_REBUILDING;

  META_REBUILDING = (async () => {
    const nodeBin = resolveNodeBin();
    const script = join(HERE, "scripts", "build-workflow-meta.mjs");
    if (!existsSync(script)) return { rebuilt: false, reason: "构建脚本不存在" };
    if (!nodeBin) {
      // 找不到 node 必须明确报出来，不能拿 execPath 硬试——
      // 在 Electron 里那等于再拉起一个 DSH 实例，静默失败且看不出来。
      return {
        rebuilt: false,
        reason: "找不到可用的 node（设 PROMPT_BOARD_NODE_BIN 或把 node 放进 PATH）",
      };
    }
    const started = Date.now();
    try {
      await new Promise((resolve, reject) => {
        execFile(nodeBin, [script], { cwd: HERE, timeout: 120000, windowsHide: true },
          (err) => (err ? reject(err) : resolve()));
      });
      return {
        rebuilt: true,
        trigger: newestFile,
        ms: Date.now() - started,
        reason: `检测到 ${newestFile} 更新，已重建`,
      };
    } catch (e) {
      return { rebuilt: false, reason: `重建失败：${String((e && e.message) || e)}` };
    } finally {
      META_REBUILDING = null;
    }
  })();
  return META_REBUILDING;
}

function comfyUrl(path, params) {
  const u = new URL(path, COMFY());
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, String(v));
  return u.toString();
}

/** 懒加载自动发现模块；缺失或形状不对时返回 null（主流程退回原 8188 探测）。 */
function loadComfyDiscover() {
  if (!comfyDiscoverMod) {
    comfyDiscoverMod = import("./lib/comfy-discover.js")
      .then((m) => (m
        && typeof m.probeComfySystemStats === "function"
        && typeof m.discoverComfy === "function"
        ? m : null))
      .catch(() => null);
  }
  return comfyDiscoverMod;
}

/**
 * 探测 ComfyUI 是否在线（3 秒缓存）。
 *
 * 先探当前 CFG.comfyUrl；不通时自动发现本机 ComfyUI 端口，找到就把运行时
 * CFG.comfyUrl 切到新地址（不写回配置文件/环境变量），并返回 auto:true。
 * 发现失败做 15 秒负缓存，避免每 3 秒轮询都跑 netstat。
 * 所有分支返回对象都带 url 字段，前端据此显示当前实际地址。
 */
async function comfyAlive() {
  const now = Date.now();
  if (comfyCache.value && now - comfyCache.at < 3000) return comfyCache.value;
  if (comfyAliveInFlight) return comfyAliveInFlight;
  const task = (async () => {
    let value;
    const mod = await loadComfyDiscover();

    // 1) 探当前配置的地址（模块缺失时用内联旧逻辑，保持原行为）
    let direct;
    if (!mod) {
      try {
        const r = await fetch(comfyUrl("/system_stats"), { signal: AbortSignal.timeout(3000) });
        if (!r.ok) {
          direct = { ok: false, url: CFG.comfyUrl, error: `HTTP ${r.status}` };
        } else {
          const d = await r.json();
          const sys = d && typeof d === "object" && !Array.isArray(d) ? d.system : null;
          if (!sys || typeof sys !== "object" || Array.isArray(sys)) {
            direct = { ok: false, url: CFG.comfyUrl, error: "响应不是 ComfyUI" };
          } else {
            direct = {
              ok: true,
              url: CFG.comfyUrl,
              version: sys.comfyui_version || "",
              ramFree: sys.ram_free || 0,
            };
          }
        }
      } catch (e) {
        direct = { ok: false, url: CFG.comfyUrl, error: String(e?.message || e) };
      }
    } else {
      const r = await mod.probeComfySystemStats(CFG.comfyUrl, 3000);
      direct = r.ok
        ? { ok: true, url: CFG.comfyUrl, version: r.version || "", ramFree: r.ramFree || 0 }
        : { ok: false, url: CFG.comfyUrl, error: r.error || "comfy unreachable" };
    }

    // 2) 当前地址不通 → 自动发现本机端口（带 15 秒负缓存）
    if (direct.ok || !mod) {
      value = direct;
    } else if (comfyDiscoverMissAt && Date.now() - comfyDiscoverMissAt < COMFY_DISCOVER_NEG_MS) {
      value = direct;
    } else {
      let found = { ok: false };
      try {
        found = await mod.discoverComfy({ timeoutMs: 600 });
      } catch {
        found = { ok: false };
      }
      if (found && found.ok && found.url) {
        CFG.comfyUrl = found.url;
        comfyDiscoverMissAt = 0;
        if (TRACKER && typeof TRACKER.setBaseUrl === "function") {
          try { TRACKER.setBaseUrl(CFG.comfyUrl); } catch { /* 进度跟踪器刷新失败不影响探测 */ }
        }
        value = {
          ok: true,
          url: CFG.comfyUrl,
          auto: true,
          version: found.version || "",
          ramFree: found.ramFree || 0,
        };
      } else {
        comfyDiscoverMissAt = Date.now();
        value = { ok: false, url: CFG.comfyUrl, error: direct.error || "ComfyUI 未启动" };
      }
    }

    comfyCache = { at: Date.now(), value };
    return value;
  })();
  comfyAliveInFlight = task;
  try {
    return await task;
  } finally {
    if (comfyAliveInFlight === task) comfyAliveInFlight = null;
  }
}

/**
 * 把 ComfyUI 的拒绝理由翻成一句人话。
 *
 * ComfyUI 的 /prompt 拒绝体长这样：
 *   { error: { type: "prompt_outputs_failed_validation", message: "..." },
 *     node_errors: { "6": { errors: [{ type: "value_not_in_list", ... }] } } }
 * 直接甩给用户等于没说。这里按错误类型给出「该去做什么」。
 */
function explainComfyRejection(raw) {
  const s = String(raw || "");
  if (!s) return "";
  if (/value_not_in_list/i.test(s)) {
    if (/lora/i.test(s)) return "LoRA 文件不在 ComfyUI 的 loras 目录里，先把它放进 models\\loras";
    if (/ckpt_name|checkpoint/i.test(s)) return "主模型不在 ComfyUI 的 checkpoints 目录里";
    if (/unet_name/i.test(s)) return "UNet 权重不在 ComfyUI 的 unet 目录里";
    if (/vae_name/i.test(s)) return "VAE 不在 ComfyUI 的 vae 目录里";
    if (/clip_name/i.test(s)) return "CLIP 不在 ComfyUI 的 clip 目录里";
    return "某个下拉选项的值不在可选列表里——通常是模型文件没装";
  }
  if (/invalid image file|image.*not.*found/i.test(s)) return "参考图不在 ComfyUI 的 input 目录里，先在「参考图」里选一张";
  if (/required input is missing/i.test(s)) return "工作流里有节点缺必填输入，检查节点连线是否完整";
  if (/returned no outputs|prompt_no_outputs/i.test(s)) return "工作流没有输出节点，出不了图";
  if (/out of memory|cuda.*oom/i.test(s)) return "显存不足，把尺寸或批次数调小";
  if (/prompt_too_long|too many tokens/i.test(s)) return "提示词太长，删掉一些词条";
  return "";
}

/**
 * 回收过期任务记录。
 *
 * JOBS 是纯内存 Map，跑完的任务不会被删——长时间开着面板跑几十次之后
 * 它会一直涨。超过 jobTtlMs 的条目没有任何用途（前端只轮询当前那一个），
 * 顺手清掉，同时给一个 maxJobs 上限兜底防止一次性批量提交把内存撑爆。
 */
function pruneJobs() {
  const now = Date.now();
  for (const [id, rec] of JOBS) {
    if (!rec || !rec.startedAt || now - rec.startedAt > CFG.jobTtlMs) JOBS.delete(id);
  }
  if (JOBS.size <= CFG.maxJobs) return;
  // 超上限时按开始时间从旧到新删到上限以内
  const rows = [...JOBS.entries()].sort((a, b) => (a[1]?.startedAt || 0) - (b[1]?.startedAt || 0));
  for (const [id] of rows.slice(0, JOBS.size - CFG.maxJobs)) JOBS.delete(id);
}

/** 修正 ComfyUI 的 lora_name 斜杠坑：必须反斜杠 */
function fixLoraSlashes(wf) {  for (const node of Object.values(wf)) {
    const ins = node?.inputs;
    if (!ins) continue;
    if (typeof ins.lora_name === "string" && ins.lora_name.includes("/")) {
      ins.lora_name = ins.lora_name.replace(/\//g, "\\");
    }
  }
}

/**
 * 按工作流索引里的字段映射把用户输入写进工作流。
 * 索引条目字段缺省时对应步骤自动跳过，不报错。
 */
export function patchWorkflow(wf, entry, payload) {
  const skipped = [];
  /**
   * 写一个输入键。
   *
   * 注意：空串是**合法值**，必须能写进去——用户清空正向框就是要清空提示词，
   * 若在这里把 "" 当"没有值"丢掉，工作流里烤死的旧提示词会顶上来，出图完全不受控。
   * 只有 undefined / null 才算"用户没提供"。
   */
  const set = (nodeId, key, value) => {
    if (!nodeId || !key || value === undefined || value === null) return;
    const node = wf[String(nodeId)];
    if (!node || !node.inputs) return;
    // 只写节点本来就有的输入键。硬塞新键会被 ComfyUI 判 400。
    if (!(key in node.inputs)) {
      skipped.push(`${nodeId}.${key}`);
      return;
    }
    node.inputs[key] = value;
  };

  // 正向：空串也写，用于显式清空工作流里的默认提示词
  if (typeof payload.prompt === "string") {
    set(entry.promptNode, entry.promptKey || "prompt", payload.prompt);
  }

  // 负向：同样区分「没传」与「传了空串」
  if (typeof payload.negative === "string") {
    if (entry.negNode && entry.negKey) {
      set(entry.negNode, entry.negKey, payload.negative);
    } else if (payload.negative !== "") {
      skipped.push("negative:该工作流没有负向输入键");
    }
  }

  // 采样参数一律钳制。
  // 前端 input 的 min/max 只是 spinner 约束，手打 -1 照样过得去；
  // 后端必须自己挡住，否则 steps=0 / cfg=-1 会让 ComfyUI 直接 400 或出黑图。
  // 钳制必须写进 skipped——静默修正会让用户以为参数生效了，拿到不符预期的图。
  const num = (v, lo, hi, int, label) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return undefined;
    const c = Math.min(hi, Math.max(lo, int ? Math.round(n) : n));
    if (c !== n && label) skipped.push(`${label}:${n} → ${c}（超出 ${lo}~${hi}）`);
    return c;
  };
  set(entry.seedNode, entry.seedKey || "seed", num(payload.seed, 0, 2 ** 53, true, "seed"));
  // steps 上界不跟官方 10000 走。
  // 实测本机 7.7 s/步，10000 步 = 21.4 小时，而前端看门狗只有 20 分钟；
  // 超时后会取消任务，但白等 20 分钟毫无意义。400 步 ≈ 51 分钟，
  // 是"可能真的想跑"与"跑不完没人管"的分界。
  set(entry.stepsNode, entry.stepsKey || "steps", num(payload.steps, 1, 400, true, "steps"));
  set(entry.cfgNode, entry.cfgKey || "cfg", num(payload.cfg, 0, 100, false, "cfg"));
  set(entry.prefixNode, entry.prefixKey || "filename_prefix", payload.prefix);

  // 宽高：单边放宽到官方 16384，但必须卡面积。
  // 16384×16384 的 latent 是 2048×2048 = 4.19M tokens，本机 8G 显存必 OOM。
  // 4096×4096（16.8M 像素）已经远超日常用量，作为硬上限。
  const w = num(payload.width, 16, 16384, true, "width");
  const h = num(payload.height, 16, 16384, true, "height");
  if (w && h && entry.sizeNode) {
    let fw = Math.round(w / 8) * 8;
    let fh = Math.round(h / 8) * 8;
    const MAX_PIXELS = 4096 * 4096;
    if (fw * fh > MAX_PIXELS) {
      // 按比例缩到上限内，保持宽高比
      const scale = Math.sqrt(MAX_PIXELS / (fw * fh));
      fw = Math.max(16, Math.round((fw * scale) / 8) * 8);
      fh = Math.max(16, Math.round((fh * scale) / 8) * 8);
      skipped.push(`size:${w}x${h} 超出 ${MAX_PIXELS} 像素上限，已缩到 ${fw}x${fh}`);
    }
    set(entry.sizeNode, entry.widthKey || "width", fw);
    set(entry.sizeNode, entry.heightKey || "height", fh);
  }

  if (entry.loraNode) {
    // lora 是**强度**（数字），绝不能写进 lora_name——那是文件名枚举，
    // 写数字会被 ComfyUI 判 400 `value_not_in_list`。
    // workflows.json 里 loraKey 全部是 "lora_name"（用于显示/切换文件名），
    // 强度字段是 loraStrengthKey，但扫描时没写进数据文件，所以这里兜底到 strength_model。
    // 实测 27 个带 loraNode 的工作流，节点 inputs 里都有 strength_model。
    const strengthKey = entry.loraStrengthKey || "strength_model";
    set(entry.loraNode, strengthKey, num(payload.lora, -100, 100, false, "lora"));
  }

  // 额外的节点覆盖：{ "6": { "cfg": 3 } }
  if (payload.overrides && typeof payload.overrides === "object") {
    for (const [nodeId, fields] of Object.entries(payload.overrides)) {
      for (const [key, value] of Object.entries(fields || {})) set(nodeId, key, value);
    }
  }

  // 参考图：把选中的图写进工作流里所有 LoadImage 类节点的 image 输入。
  //
  // 两种模式：
  //   payload.refImage        单图 —— 填进所有 LoadImage 节点（大多数工作流只要一张）
  //   payload.refImages       多图 —— { "10": "body.png", "12": "face.png" } 按节点 id 精确填
  // 多图模式优先。05-qwen-faceswap 要 body+face 两张、06-qwen-inpaint 要 src+mask 两张，
  // 单图模式会把两个节点填成同一张，换脸就变成拿自己换自己。
  const refTypes = /^(LoadImage|LoadImageMask|LoadImageOutput|VHS_LoadImagePath|Image Load)$/i;
  const applyRef = (nodeId, node, value) => {
    const cur = node.inputs.image;
    if (Array.isArray(cur)) {
      skipped.push(`${nodeId}.image:是连线，未覆盖`);
      return;
    }
    node.inputs.image = value;
  };

  if (payload.refImages && typeof payload.refImages === "object") {
    let hit = 0;
    for (const [nodeId, fileName] of Object.entries(payload.refImages)) {
      if (!fileName || typeof fileName !== "string") continue;
      const node = wf[String(nodeId)];
      if (!node || !node.inputs) continue;
      if (!refTypes.test(String(node.class_type || ""))) continue;
      applyRef(nodeId, node, fileName);
      hit += 1;
    }
    if (hit === 0) skipped.push("refImages:没有匹配到可写入的参考图节点");
  } else if (payload.refImage) {
    // 单图模式只允许用在单槽位工作流上。
    // 多槽位工作流（05-faceswap 要 body+face、06-inpaint 要 src+mask）若把同一张图
    // 填进所有槽位，换脸就变成拿自己换自己、遮罩就等于没遮罩——出图看着正常，其实是废的。
    const slotNodes = Object.entries(wf)
      .filter(([, n]) => n && n.inputs && refTypes.test(String(n.class_type || "")))
      .map(([id]) => id);
    if (slotNodes.length > 1) {
      skipped.push(`refImage:该工作流有 ${slotNodes.length} 个图位，请用 refImages 按节点分别指定`);
    } else if (slotNodes.length === 1) {
      applyRef(slotNodes[0], wf[slotNodes[0]], payload.refImage);
    } else {
      skipped.push("refImage:该工作流没有可写入的参考图节点");
    }
  }

  return { wf, skipped };
}

/** /prompt-board/img 代理媒体时的 content-type 兜底（ComfyUI /view 没给或给错的扩展名）。 */
const VIEW_MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  apng: "image/apng",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  mp4: "video/mp4",
  webm: "video/webm",
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  flac: "audio/flac",
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  obj: "model/obj",
  stl: "model/stl",
  ply: "application/octet-stream",
  fbx: "application/octet-stream",
  usdz: "model/vnd.usdz+zip",
};

function routeSpecs(cfg) {
  return [
    {
      kind: "exact",
      path: "/prompt-board/boot",
      handler: async (req, res) => {
        if (req.method !== "GET") return fail(res, 405, "method_not_allowed", "GET only");
        refreshChecks();
        const metaRebuild = lastMeta;
        const [library, workflows, comfy, libV, wfV, poses, wfMeta, nsfw] = await Promise.all([
          readJsonFile(LIB_FILE(), { groups: [], terms: [] }).then(normalizeLibrary),
          readJsonFile(WF_FILE(), { workflows: [] }),
          comfyAlive(),
          mtimeOf(LIB_FILE()),
          mtimeOf(WF_FILE()),
          readJsonFile(POSES_FILE(), { categories: [], items: [] }),
          readJsonFile(WFMETA_FILE(), { items: [] }),
          // NSFW 模型检测：前端据此决定敏感词选项能不能用。
          // 只读模型目录、带 mtime 缓存；探测失败/找不到根返回 available:null（未知），
          // 不等于「没有」——前端只在明确 false 时禁用。
          probeNsfwCapability({
            comfyInputDir: CFG.comfyInputDir,
            workflowDirs: CFG.workflowDirs,
            rootCandidates: COMFY_ROOT_CANDIDATES,
          }).catch((e) => ({
            available: null,
            unknown: true,
            evidence: [],
            reason: String((e && e.message) || e),
          })),
        ]);

        // 数据文件坏了必须报出来。readJsonFile 失败时返回的是空骨架，
        // 面板会显示「0 个词条、0 个工作流」——和「还没生成过」长得一模一样，
        // 用户只会以为插件没装好，实际是 JSON 少了一个括号。
        // 本地生成、不随包发布的数据：缺就告诉用户跑哪条命令，而不是让他对着空列表猜。
        const GEN_CMD = {
          "library.json": "node scripts/build-library.mjs",
          "workflows.json": "node scripts/build-workflows.mjs",
          "poses.json": "node scripts/build-poses.mjs",
          "workflow-meta.json": "node scripts/build-workflow-meta.mjs",
        };
        const dataWarnings = [];
        for (const [label, file, val] of [
          ["library.json", LIB_FILE(), library],
          ["workflows.json", WF_FILE(), workflows],
          ["poses.json", POSES_FILE(), poses],
          ["workflow-meta.json", WFMETA_FILE(), wfMeta],
        ]) {
          if (!existsSync(file)) {
            dataWarnings.push({ field: label, level: "warn", message: `数据文件不存在：${file}（可跑 ${GEN_CMD[label]} 生成；不跑也能出图，只是少了这块数据）` });
            continue;
          }
          // 读出来是空骨架且文件非空 → 解析失败被兜底了
          const size = await stat(file).then((s) => s.size).catch(() => 0);
          if (size > 2 && !val) {
            dataWarnings.push({ field: label, level: "error", message: `数据文件解析失败：${file}` });
          }
        }
        // 落点退回随包目录 = 用户数据写进插件安装目录，升级/重装会被覆盖。
        // 静默降级是公开发布的大忌，必须在这里明说。
        if (usingBundled) {
          dataWarnings.push({
            field: "storage", level: "warn",
            message: "用户数据落点退回插件安装目录，升级/重装会覆盖自定义词库与个人数据。设 PROMPT_BOARD_DATA_DIR（或 PROMPT_BOARD_USER_DIR / PROMPT_BOARD_STATE_DIR）指向用户目录后重启即可。",
          });
        }
        if (!Array.isArray(workflows.workflows) && !Array.isArray(workflows)) {
          dataWarnings.push({ field: "workflows.json", level: "error", message: "workflows 字段既不是数组也不是 { workflows: [] }" });
        }

        // workflow-meta 是数组，前端按 key 查更顺手，这里转成字典。
        // 键用 name 不用 id：id 有重名（moss-base×2、moss×5），按 id 建字典会互相覆盖。
        const metaMap = {};
        for (const it of (Array.isArray(wfMeta.items) ? wfMeta.items : [])) {
          if (!it) continue;
          const key = String(it.name || it.id || "");
          if (key) metaMap[key] = it;
        }

        // 参考图槽位表：按 name 建（id 有重名）。
        const refSlotMap = {};
        const wfList = Array.isArray(workflows.workflows) ? workflows.workflows : [];
        await Promise.all(wfList.map(async (w) => {
          const key = String(w.name || w.id || "");
          if (!key) return;
          const nodes = await refNodesOf(w);
          if (!nodes.length) return;
          // 核对默认文件名是否真的在 ComfyUI 的 input 目录里。
          // 工作流文件里烤死的 image 值多半是作者当时的文件名（body.png / src.png），
          // 本机从没放过这些文件。不核对的话前端显示"已就位"，一提交就是
          // 「Invalid image file: body.png」——用户完全看不懂。
          refSlotMap[key] = nodes.map((n) => {
            const cur = String(n.current || "");
            if (!cur) return Object.assign({}, n, { missing: true });
            const ok = existsSync(join(COMFY_INPUT(), cur));
            return Object.assign({}, n, ok ? { missing: false } : { current: "", missing: true });
          });
        }));

        const guard = GUARD_LAST;
        sendJson(res, 200, {
          ok: true,
          library,
          workflows,
          comfy,          // 姿势库只带分类，1439 条图走 /prompt-board/poses 分页取，不塞进 boot。
          poses: {
            categories: Array.isArray(poses.categories) ? poses.categories : [],
            total: Number(poses.itemCount || (Array.isArray(poses.items) ? poses.items.length : 0)) || 0,
          },
          workflowMeta: metaMap,
          // 本机有没有能解禁的模型（解禁 LoRA / dirtyMoss 底座）。
          nsfw,
          // 参考图槽位：每条工作流的 LoadImage 节点及其默认文件名。
          // 前端靠它判断「这个工作流要几张图、每个槽位是脸还是遮罩」。
          refSlots: refSlotMap,
          versions: { library: libV, workflows: wfV },
          features: { progress: Boolean(TRACKER), sync: Boolean(SYNCER) },
          // 快照重建结果：前端不一定要显示，但排障时能一眼看出
          // 「为什么这次 boot 慢」或「为什么告警没更新」。
          metaRebuild,
          // 工作流防线结果：12 项硬检查（模型缺失 / LoRA 维度 / 节点未注册 /
          // 槽位越界 / 参考图 / UI格式 / 重复id / 孤立节点 / 占位提示词 /
          // cfg负向失效 / 恒等遮罩链）。ok=false 表示有真问题。
          guard,
          // 配置健康度：路径没配对、URL 写错、数据文件损坏都在这里。
          // 面板顶部用它决定要不要显示一条黄色提示条，而不是让用户对着空列表猜。
          warnings: [...CFG.warnings, ...dataWarnings],
          config: {
            comfyUrl: CFG.comfyUrl,
            comfyInputDir: CFG.comfyInputDir,
            poseRoot: CFG.poseRoot,
            attachmentsDir: CFG.attachmentsDir,
            workflowDirCount: CFG.workflowDirs.length,
          },
        });
      },
    },
    {
      kind: "exact",
      path: "/prompt-board/checks",
      handler: async(req,res)=>{
        if(req.method!=="GET")return fail(res,405,"method_not_allowed","GET only");
        const meta=await readJsonFile(WFMETA_FILE(),{items:[]});
        sendJson(res,200,{ok:true,pending:!!checking,guard:GUARD_LAST,meta:lastMeta,checkedAt,
          storage:{stateDir:DATA_DIR,userDir,usingBundled},
          workflowMeta:Object.fromEntries((meta.items||[]).map(i=>[i.name||i.id,i]))});
      },
    },
    {
      kind: "exact",
      path: "/prompt-board/update",
      handler: async (req, res) => {
        if (req.method !== "GET") return fail(res, 405, "method_not_allowed", "GET only");
        try {
          sendJson(res, 200, await UPDATE_CHECKER.check());
        } catch {
          // 更新检查失败完全静默：面板只拿 updateAvailable:false，不显示错误。
          sendJson(res, 200, { ok: true, applicable: false, installed: UPDATE_CHECKER.version, latest: "", updateAvailable: false });
        }
      },
    },
    {
      kind:"exact",
      path: "/prompt-board/state",
      handler: async (req, res) => {
        if (req.method !== "GET") return fail(res, 405, "method_not_allowed", "GET only");
        const pid = new URL(req.url, "http://x").searchParams.get("promptId") || "";
        let progress = null;
        if (TRACKER) {
          try { progress = pid ? TRACKER.get(pid) : null; } catch { progress = null; }
        }
        const [libV, wfV, comfy] = await Promise.all([mtimeOf(LIB_FILE()), mtimeOf(WF_FILE()), comfyAlive()]);
        // 草稿过期就丢掉。
        // 不丢的话，agent 早上推的一条草稿会在下午打开面板时突然把输入框改掉——
        // 用户会以为自己手滑，实际是几小时前的一次推送。
        if (STATE.draft && Date.now() - Number(STATE.draft.createdAt || 0) > CFG.draftTtlMs) {
          STATE.draft = null;
        }
        sendJson(res, 200, {
          ok: true,
          versions: { library: libV, workflows: wfV },
          progress,
          draft: STATE.draft,
          comfy,
          features: { progress: Boolean(TRACKER), sync: Boolean(SYNCER) },
        });
      },
    },
    {
      // agent 侧把准备好的提示词推到这里，前端下一轮轮询就会取走并填进输入框。
      kind: "exact",
      path: "/prompt-board/draft",
      handler: async (req, res) => {
        if (req.method !== "POST") return fail(res, 405, "method_not_allowed", "POST only");
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          return replyBodyError(res, e);
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return fail(res, 400, "bad_draft", "草稿必须是一个 JSON 对象");
        }
        STATE.draftSeq += 1;
        STATE.draft = {
          id: STATE.draftSeq,
          workflowId: typeof body.workflowId === "string" ? body.workflowId : "",
          positive: typeof body.positive === "string" ? body.positive : "",
          negative: typeof body.negative === "string" ? body.negative : "",
          seed: body.seed,
          steps: body.steps,
          size: body.size,
          refImage: typeof body.refImage === "string" ? body.refImage : "",
          note: typeof body.note === "string" ? body.note : "",
          createdAt: Date.now(),
        };
        sendJson(res, 200, { ok: true, id: STATE.draftSeq });
      },
    },
    {
      kind: "exact",
      path: "/prompt-board/personal",
      handler:async(req,res)=>{
        const f=join(userDir,"personal.json");
        if(req.method==="GET")return sendJson(res,200,{ok:true,personal:existsSync(f)?JSON.parse(await readFile(f,"utf8")):{}});
        if(req.method!=="POST")return fail(res,405,"method_not_allowed","POST only");
        let data;
        try{data=await readJsonBody(req)}catch(e){return replyBodyError(res,e)}
        if(!data||typeof data!=="object"||Array.isArray(data)||Object.entries(data).some(([k,v])=>!["runs","presets","recent","favorites"].includes(k)||!Array.isArray(v)))return fail(res,400,"bad_request","个人数据格式错误");
        const tmp=f+"."+randomUUID()+".tmp";
        await writeFile(tmp,JSON.stringify(data),{flag:"wx"});
        await rename(tmp,f);
        return sendJson(res,200,{ok:true});
      },
    },
    {
      kind:"exact",
      path: "/prompt-board/library",
      handler: async (req, res) => {
        if (req.method === "GET") {
          const library = normalizeLibrary(await readJsonFile(LIB_FILE(), { groups: [], terms: [] }));
          return sendJson(res, 200, { ok: true, library });
        }
        if (req.method !== "POST") return fail(res, 405, "method_not_allowed", "GET/POST only");
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          return replyBodyError(res, e);
        }
        if (!body || !Array.isArray(body.terms)) return fail(res, 400, "bad_terms", "terms 必须是数组");
        // 元素结构校验：只查是数组就写盘，一条缺 en 的坏数据能让整个词库页空白。
        const bad = body.terms.findIndex((t) => !t || typeof t !== "object" || typeof t.en !== "string" || !t.en.trim());
        if (bad >= 0) return fail(res, 400, "bad_term_item", `terms[${bad}] 缺 en 字段或不是对象`, { index: bad });
        if (!Array.isArray(body.groups)) return fail(res, 400, "bad_groups", "groups 必须是数组");
        // 分组引用校验：词条指向不存在的 group 时，前端筛选会整组消失，
        // 看起来像「这条词丢了」。写入前挡掉，并指出是哪一条。
        const groupIds = new Set(body.groups.map((g) => String((g && g.id) || "")).filter(Boolean));
        const orphan = body.terms.findIndex((t) => t.group && !groupIds.has(String(t.group)));
        if (orphan >= 0) {
          return fail(res, 400, "orphan_group", `terms[${orphan}] 指向不存在的分组：${body.terms[orphan].group}`, { index: orphan });
        }
        normalizeLibrary(body);
        try {
          await saveLibrary(body);
        } catch (e) {
          return fail(res, 500, "write_failed", `词库写入失败：${e.message}`);
        }
        return sendJson(res, 200, { ok: true, saved: body.terms.length });
      },
    },
    {
      kind: "exact",
      path: "/prompt-board/workflows",
      handler: async (req, res) => {
        if (req.method !== "GET") return fail(res, 405, "method_not_allowed", "GET only");
        sendJson(res, 200, { ok: true, workflows: await readJsonFile(WF_FILE(), { workflows: [] }) });
      },
    },
    {
      kind: "exact",
      path: "/prompt-board/run",
      handler: async (req, res) => {
        if (req.method !== "POST") return fail(res, 405, "method_not_allowed", "POST only");
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          return replyBodyError(res, e);
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return fail(res, 400, "bad_request", "请求体必须是一个 JSON 对象");
        }

        // 必须先确认 workflowId 是一个非空字符串再比对。
        // 否则 body.workflowId === undefined 会与条目上不存在的字段（同样 undefined）相等，
        // 静默命中数组第一条——2026-12-09 实测踩到过，直接提交了一个空提示词任务。
        const wanted = typeof body.workflowId === "string" ? body.workflowId.trim() : "";
        if (!wanted) return fail(res, 400, "missing_workflow", "缺 workflowId");

        const index = await readJsonFile(WF_FILE(), { workflows: [] });
        const list = Array.isArray(index) ? index : (Array.isArray(index.workflows) ? index.workflows : []);
        if (!list.length) {
          return fail(res, 409, "no_workflows", `工作流索引是空的（${WF_FILE()}），先跑 scripts/build-workflows.mjs`);
        }
        // 查找顺序：先按 name 精确匹配，再退回 id。
        // 原因：moss-base 有 2 条、moss 有 5 条 id 重名（38 条里只有 33 个唯一 id），
        // 先按 id 查会让这 7 条里点任何一条都跑到第一条去。name 是 38/38 唯一的。
        const entry =
          list.find((w) => String(w.name || "") === wanted) ||
          list.find((w) => String(w.id || "") === wanted);
        if (!entry) return fail(res, 404, "workflow_not_found", `找不到工作流：${wanted}`, { wanted });
        if (entry.disabled) return fail(res, 400, "workflow_disabled", `工作流已标注失效：${entry.name}`);
        if (entry.format !== "api") {
          return fail(res, 400, "workflow_ui_format", "该工作流是 UI 格式，只能进 ComfyUI 界面打开，不能直接提交");
        }
        if (!entry.path || typeof entry.path !== "string") {
          return fail(res, 500, "workflow_no_path", `工作流条目没有 path 字段：${entry.name}`);
        }

        if (!existsSync(entry.path)) {
          return fail(res, 404, "workflow_file_missing", `工作流文件不存在：${entry.path}`, { path: entry.path });
        }

        let wf;
        try {
          wf = JSON.parse(await readFile(entry.path, "utf8"));
        } catch (e) {
          return fail(res, 500, "workflow_parse_failed", `工作流读取失败：${e.message}`, { path: entry.path });
        }
        // 空对象/非对象工作流提交给 ComfyUI 会被判 400，但错误信息是
        // 「prompt 必须是 dict」这种，用户看不出是自己那个文件坏了。
        if (!wf || typeof wf !== "object" || Array.isArray(wf)) {
          return fail(res, 500, "workflow_invalid_shape", `工作流 JSON 顶层必须是对象：${entry.path}`, { path: entry.path });
        }
        // 兼容 { prompt: {...} } 的包装形式（ComfyUI 导出的 API 格式两种都有）。
        if (wf.prompt && typeof wf.prompt === "object" && !Array.isArray(wf.prompt)) {
          wf = wf.prompt;
        }
        if (!Object.keys(wf).length) {
          return fail(res, 500, "workflow_empty", `工作流没有任何节点：${entry.path}`, { path: entry.path });
        }

        const payload = {
          prompt: body.prompt || "",
          negative: body.negative || "",
          seed: body.seed,
          steps: body.steps,
          cfg: body.cfg,
          width: body.width,
          height: body.height,
          lora: body.lora,
          prefix: body.prefix || `pb_${Date.now().toString(36)}`,
          overrides: body.overrides,
          // 参考图：前端选完图后把文件名带上来，写进 LoadImage 节点。
          // refImages 是双图工作流用的按节点精确填法，优先于 refImage。
          refImage: typeof body.refImage === "string" ? body.refImage.trim() : "",
          refImages: (body.refImages && typeof body.refImages === "object") ? body.refImages : null,
        };
        const patched = patchWorkflow(wf, entry, payload);
        fixLoraSlashes(wf);
        if(body.preview===true)return sendJson(res,200,{ok:true,workflow:wf,skipped:patched.skipped});

        const alive = await comfyAlive();
        if (!alive.ok) {
          return fail(res, 503, "comfy_offline", `ComfyUI 未就绪：${alive.error}`, { comfyUrl: CFG.comfyUrl });
        }

        // ComfyUI 的执行事件是「定向投递」给提交时那个 client_id 的，不是广播。
        // 必须用跟踪器身上那条 ws 连接的 id，否则 executing/progress 全丢，
        // 前端永远只看到 running。（2026-12-09 由 progress-engineer 读源码 + 实测确认）
        const clientId = (TRACKER && TRACKER.clientId) ? TRACKER.clientId : randomUUID().replace(/-/g, "");

        let promptId;
        try {
          const r = await fetch(comfyUrl("/prompt"), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ prompt: wf, client_id: clientId }),
            signal: AbortSignal.timeout(60000),
          });
          const data = await r.json();
          if (!r.ok || data?.error) {
            const nodeErrors = data?.node_errors ? JSON.stringify(data.node_errors).slice(0, 1200) : "";
            // ComfyUI 的拒绝理由要翻成人话：node_errors 里最常见的是
            // 「Value not in list」——模型文件没装；「Invalid image file」——参考图没导入。
            // 原文直接甩给用户，他只会看到一坨 JSON。
            const hint = explainComfyRejection(nodeErrors || JSON.stringify(data));
            return fail(res, 400, "comfy_rejected", `提交被拒（HTTP ${r.status}）${hint ? "：" + hint : ""}`, {
              detail: nodeErrors || JSON.stringify(data).slice(0, 1200),
              hint,
            });
          }
          if (!data || typeof data.prompt_id !== "string" || !data.prompt_id) {
            return fail(res, 502, "comfy_no_prompt_id", "ComfyUI 接受了请求但没有返回 prompt_id，无法跟踪进度", {
              detail: JSON.stringify(data || {}).slice(0, 600),
            });
          }
          promptId = data.prompt_id;
        } catch (e) {
          const aborted = e?.name === "TimeoutError" || e?.name === "AbortError";
          return fail(
            res,
            502,
            aborted ? "comfy_timeout" : "comfy_unreachable",
            aborted ? "提交超时：ComfyUI 60 秒内没有响应" : `提交失败：${e.message}`,
            { comfyUrl: CFG.comfyUrl },
          );
        }

        JOBS.set(promptId, { workflow: entry.name, startedAt: Date.now(), prefix: payload.prefix });
        pruneJobs();
        if (TRACKER) {
          try { TRACKER.setWorkflow(promptId, wf); } catch { /* 进度只是增强项，失败不挡提交 */ }
        }
        sendJson(res, 200, { ok: true, promptId, workflow: entry.name, skipped: patched.skipped });
      },
    },
    {
      kind: "exact",
      path: "/prompt-board/live",
      handler: async (req, res) => {
        if (req.method !== "GET") return fail(res, 405, "method_not_allowed", "GET only");

        // 队列 + 历史一次取齐，避免两次往返
        let queue = null;
        let history = null;
        try {
          const [qr, hr] = await Promise.all([
            fetch(comfyUrl("/queue"), { signal: AbortSignal.timeout(6000) }),
            fetch(comfyUrl("/history?max_items=12"), { signal: AbortSignal.timeout(6000) }),
          ]);
          // 两个端点的失败要分开判：ComfyUI 活着但 /history 被插件搞坏时，
          // 一起 try 会让整个实时页显示「连不上」，掩盖真正的问题。
          if (!qr.ok && !hr.ok) {
            return sendJson(res, 200, {
              ok: true, comfy: false,
              error: `ComfyUI 返回 HTTP ${qr.status} / ${hr.status}`,
              running: null, waiting: [], recent: [], queueTotal: 0, at: Date.now(),
            });
          }
          queue = qr.ok ? await qr.json().catch(() => null) : null;
          history = hr.ok ? await hr.json().catch(() => null) : null;
        } catch (e) {
          const aborted = e?.name === "TimeoutError" || e?.name === "AbortError";
          return sendJson(res, 200, {
            ok: true, comfy: false,
            error: aborted ? `ComfyUI 6 秒内没响应（${CFG.comfyUrl}）` : `连不上 ComfyUI：${e.message}`,
            running: null, waiting: [], recent: [], queueTotal: 0, at: Date.now(),
          });
        }

        const wfDoc = await readJsonFile(WF_FILE(), { workflows: [] });
        const wfList = Array.isArray(wfDoc?.workflows) ? wfDoc.workflows : [];
        const table = await localFingerprints(wfList);

        const running = Array.isArray(queue?.queue_running) ? queue.queue_running : [];
        const pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending : [];

        // 运行中：取队首那条，展开成面板能直接显示的结构
        let current = null;
        if (running.length) {
          const row = running[0];
          const promptId = Array.isArray(row) ? row[1] : "";
          const payload = Array.isArray(row) ? row[2] : null;
          const graph = payload && payload.prompt ? payload.prompt : payload;
          const info = promptsOf(graph);
          const own = JOBS.get(promptId) || null;
          const mt = own ? null : matchWorkflow(fingerprintOf(graph), table, graph);
          current = {
            promptId,
            source: own ? "panel" : "external",
            workflow: own ? own.workflow : mt.name,
            workflowNote: own ? "" : mt.note,
            workflowFamily: own ? "" : mt.family,
            external: own ? null : externalMetaOf(graph, info, promptId),
            // 面板提交的记了真实时间；外部任务的 create_time 直接在 row[3] 上，
            // 不在 row[3].extra_data 下面（现场取的队列行确认过）。
            startedAt: own ? own.startedAt : Number(row?.[3]?.create_time || 0),
            // 正在跑的就是队首，前面没有别的在等，所以恒为 0。
            // 前端显示 "queuePosition + 1 / queueTotal" 得到 1 / N，语义正确。
            queuePosition: 0,
            queueTotal: running.length + pending.length,
            ...info,
            refImages: refImagesOf(graph),
          };
        }

        // 排队中：列出后面几条，让面板知道"还有几个在等"
        const waiting = pending.slice(0, 8).map((row, i) => {
          const promptId = Array.isArray(row) ? row[1] : "";
          const payload = Array.isArray(row) ? row[2] : null;
          const graph = payload && payload.prompt ? payload.prompt : payload;
          const own = JOBS.get(promptId) || null;
          const mt = own ? null : matchWorkflow(fingerprintOf(graph), table, graph);
          return {
            promptId,
            index: i + 1,
            source: own ? "panel" : "external",
            workflow: own ? own.workflow : mt.name,
            workflowNote: own ? "" : mt.note,
            workflowFamily: own ? "" : mt.family,
            external: own ? null : externalMetaOf(graph, promptsOf(graph), promptId),
            startedAt: Number(own?.startedAt || row?.[3]?.create_time || 0),
          };
        });

        // 最近完成：倒序取前几条，带出图文件名
        const recent = [];
        if (history && typeof history === "object") {
          const entries = Object.entries(history);
          entries.sort((a, b) => {
            const ta = a[1]?.status?.messages?.find((m) => m[0] === "execution_start")?.[1]?.timestamp || 0;
            const tb = b[1]?.status?.messages?.find((m) => m[0] === "execution_start")?.[1]?.timestamp || 0;
            return tb - ta;
          });
          for (const [pid, entry] of entries.slice(0, 6)) {
            const imgs = [];
            for (const out of Object.values(entry?.outputs || {})) {
              for (const img of out?.images || []) imgs.push(img);
            }
            const own = JOBS.get(pid) || null;
            const graph = entry?.prompt?.[2]?.prompt || entry?.prompt?.[2] || null;
            const pr = promptsOf(graph);
            const mt = own ? null : matchWorkflow(fingerprintOf(graph), table, graph);
            recent.push({
              promptId: pid,
              source: own ? "panel" : "external",
              workflow: own ? own.workflow : mt.name,
              workflowNote: own ? "" : mt.note,
              workflowFamily: own ? "" : mt.family,
              external: own ? null : externalMetaOf(graph, pr, pid),
              // 名字认不出来时带出提示词，至少能看出这是什么任务；structured
              // 字段（promptId 前 8 位 / 节点数 / 参数 / 模型名）由 external 补齐。
              positive: pr.positive || "",
              negative: pr.negative || "",
              images: imgs,
              done: imgs.length > 0,
              error: entry?.status?.status_str === "error",
              // 完成时间：优先用 execution_success 的时间戳，没有就用开始时间
              startedAt: Number(
                own?.startedAt ||
                entry?.status?.messages?.find((m) => m[0] === "execution_start")?.[1]?.timestamp ||
                0,
              ),
            });
          }
        }

        return sendJson(res, 200, {
          ok: true,
          comfy: true,
          running: current,
          waiting,
          recent,
          queueTotal: running.length + pending.length,
          at: Date.now(),
        });
      },
    },
    {
      kind: "exact",
      path: "/prompt-board/job",
      handler: async (req, res) => {
        if (req.method !== "GET") return fail(res, 405, "method_not_allowed", "GET only");
        const id = new URL(req.url, "http://x").searchParams.get("id") || "";
        if (!id) return fail(res, 400, "missing_id", "缺 id");
        // promptId 直接拼进 URL 路径，必须限制字符集：
        // 带 / 或 .. 的值会被 ComfyUI 当成另一条路由，返回的是别人的历史。
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
          return fail(res, 400, "bad_id", "id 只能包含字母、数字、下划线与连字符");
        }

        let hist;
        try {
          const r = await fetch(comfyUrl(`/history/${encodeURIComponent(id)}`), { signal: AbortSignal.timeout(10000) });
          if (!r.ok) return fail(res, 502, "comfy_history_http", `查状态失败：ComfyUI 返回 HTTP ${r.status}`);
          hist = await r.json();
        } catch (e) {
          const aborted = e?.name === "TimeoutError" || e?.name === "AbortError";
          return fail(res, 502, aborted ? "comfy_timeout" : "comfy_unreachable",
            aborted ? "查状态超时：ComfyUI 10 秒内没响应" : `查状态失败：${e.message}`);
        }

        const entry = hist?.[id];
        if (!entry) {
          // 还没跑完，确认是否在队列里
          let queued = false;
          try {
            const q = await (await fetch(comfyUrl("/queue"), { signal: AbortSignal.timeout(8000) })).json();
            const all = [...(q?.queue_running || []), ...(q?.queue_pending || [])];
            queued = all.some((row) => Array.isArray(row) && row[1] === id);
          } catch { /* 忽略：下面按 lost 处理 */ }
          // 既不在历史也不在队列：任务已经丢失（ComfyUI 重启 / 历史被清），
          // 不能再报 pending——那会让前端永远轮询、运行按钮永久灰。
          return sendJson(res, 200, {
            ok: true,
            state: queued ? "running" : "lost",
            images: [],
            // 给前端一句话解释，免得用户以为是自己点错了。
            note: queued ? "" : "任务不在 ComfyUI 的队列与历史里，可能已随 ComfyUI 重启丢失",
          });
        }

        const images = [];
        for (const out of Object.values(entry.outputs || {})) {
          for (const img of out?.images || []) images.push(img);
        }
        const meta = JOBS.get(id) || {};
        const state = entry.status?.status_str === "error" ? "error" : images.length ? "done" : "running";
        // 执行失败时把 ComfyUI 的 execution_error 原文带出来。
        // 只回 state=error 的话前端只能说「执行失败」，用户不知道是 OOM、
        // 缺模型还是节点报错，只能自己去翻 ComfyUI 控制台。
        let errText = "";
        if (state === "error") {
          const msgs = Array.isArray(entry.status?.messages) ? entry.status.messages : [];
          const hit = msgs.find((m) => Array.isArray(m) && m[0] === "execution_error");
          if (hit && hit[1]) {
            const d = hit[1];
            errText = String(d.exception_message || d.exception_type || "").trim();
            if (d.node_type) errText = `${d.node_type}：${errText}`;
            const hint = explainComfyRejection(errText);
            if (hint) errText = `${errText}（${hint}）`;
          }
        }
        return sendJson(res, 200, {
          ok: true,
          state,
          images,
          startedAt: meta.startedAt || 0,
          statusMessages: entry.status?.messages || [],
          error: errText || undefined,
        });
      },
    },
    {
      kind: "prefix",
      path: "/prompt-board/cancel",
      handler: async (req, res) => {
        if (req.method !== "POST") return fail(res, 405, "method_not_allowed", "POST only");
        let body;
        try {
          body = await readJsonBody(req);
        } catch {
          // 取消请求体坏了不影响取消本身，按空 body 继续（下面会报缺 id）。
          body = {};
        }
        const id = String((body && body.promptId) || "");
        // 空 id 一律不碰 ComfyUI。
        // /interrupt 不带 prompt_id 时是**整机中断**，会连带杀掉用户在 ComfyUI
        // 网页端手点的任务，或同一面板另一个标签页的跑批。
        if (!id) return fail(res, 400, "missing_prompt_id", "缺 promptId");
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
          return fail(res, 400, "bad_prompt_id", "promptId 只能包含字母、数字、下划线与连字符");
        }

        // 用 ComfyUI 自带的原子取消端点，一次往返取代「查队列 + interrupt + delete」。
        //
        // 之前三步走有三个坑：
        //   1. /interrupt 的"检查是否在跑"与"置位"不是原子的（server.py 先
        //      get_current_queue() 释放锁，再 interrupt_processing() 另取锁），
        //      两步之间若目标任务结束、另一个接手，中断会落到别人身上。
        //   2. queue delete 对已经跑起来的任务是 no-op，但 HTTP 恒 200，
        //      所以 deleted:true 不代表"删掉了"，只代表"请求成功了"。
        //   3. 三步之间还有一段窗口，任务可能已经从 pending 升为 running。
        //
        // POST /api/jobs/{id}/cancel 内部是 interrupt_if_running()，检查与置位
        // 同一把 mutex，且返回真值布尔——cancelled:false 就是"没在跑，没动它"。
        let cancelled = false;
        let reachable = false;
        let cancelError = "";
        try {
          const r = await fetch(comfyUrl(`/api/jobs/${encodeURIComponent(id)}/cancel`), {
            method: "POST",
            signal: AbortSignal.timeout(8000),
          });
          reachable = true;
          if (r.ok) {
            const d = await r.json().catch(() => ({}));
            cancelled = d.cancelled === true;
          } else if (r.status === 404) {
            // 老版本 ComfyUI 没有 /api/jobs/{id}/cancel。
            // 这时候不能假装取消成功，必须告诉调用方端点不存在，
            // 前端才知道该退回「去 ComfyUI 界面手动停」。
            cancelError = "ComfyUI 没有 /api/jobs/{id}/cancel 端点（版本过旧），需要手动停止";
          } else {
            cancelError = `ComfyUI 返回 HTTP ${r.status}`;
          }
        } catch (e) {
          cancelError = e?.name === "TimeoutError" ? "取消请求超时" : `连不上 ComfyUI：${e.message}`;
        }

        JOBS.delete(id);
        // found 与 cancelled 同义：cancelled:true 说明它确实在跑且已被停掉。
        return sendJson(res, 200, {
          ok: true,
          cancelled,
          found: cancelled,
          reachable,
          // cancelError 非空表示「取消这件事本身没做成」，和「任务已经跑完」是两回事。
          ...(cancelError ? { error: cancelError, code: "cancel_failed" } : {}),
        });
      },
    },
    {
      kind: "prefix",
      path: "/prompt-board/img",
      handler: async (req, res) => {
        const u = new URL(req.url, "http://x");
        const filename = u.searchParams.get("filename") || "";
        if (!filename) return fail(res, 400, "missing_filename", "缺 filename");
        // 只允许 output / temp：input 目录是用户自己放参考图的地方，
        // 通过本接口能读到工作目录外的任意输入图，没必要开放。
        const imgType = u.searchParams.get("type") || "output";
        if (imgType !== "output" && imgType !== "temp") {
          return fail(res, 400, "bad_type", "type 只能是 output 或 temp");
        }
        // 文件名可能带子目录（ComfyUI 的 SaveImage 支持子目录前缀），
        // 所以不能直接套 refimage 那种「纯文件名」校验，要单独挡穿越。
        if (filename.includes("..") || /^[\\/]/.test(filename) || filename.includes("\0")) {
          return fail(res, 400, "bad_filename", "filename 不允许 .. 或绝对路径");
        }
        // 同一个 /view 代理同时服务图片 / 视频 / 音频 / 3D 模型：
        //   - 透传 Range：<video>/<audio> 拖进度条时浏览器会发 Range，ComfyUI /view 支持就回 206；
        //   - content-type 优先用 ComfyUI 给的，缺失/泛型时按扩展名兜底；
        //   - 206 时原样带回 content-range / accept-ranges。
        const reqHeaders = {};
        const rangeHeader = req && req.headers && typeof req.headers.range === "string" ? req.headers.range : "";
        if (rangeHeader) reqHeaders.Range = rangeHeader;
        try {
          const r = await fetch(
            comfyUrl("/view", {
              filename,
              subfolder: u.searchParams.get("subfolder") || "",
              type: imgType,
            }),
            { headers: reqHeaders, signal: AbortSignal.timeout(60000) },
          );
          if (!r.ok) {
            // 404 很常见：ComfyUI 的输出目录被清过，或任务来自另一台机器。
            // 这不是插件故障，前端按「图已不在」处理即可。
            return fail(res, r.status, r.status === 404 ? "image_gone" : "image_fetch_failed", `取图失败 HTTP ${r.status}`);
          }
          const buf = Buffer.from(await r.arrayBuffer());
          if (res.headersSent) return;
          const dot = filename.lastIndexOf(".");
          const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
          const upstreamType = String(r.headers.get("content-type") || "").trim();
          const contentType = upstreamType && upstreamType !== "application/octet-stream"
            ? upstreamType
            : (VIEW_MIME_BY_EXT[ext] || "application/octet-stream");
          const headers = {
            "content-type": contentType,
            "content-length": buf.length,
            "cache-control": "no-store",
          };
          const status = r.status === 206 ? 206 : 200;
          if (status === 206) {
            const contentRange = r.headers.get("content-range");
            if (contentRange) headers["content-range"] = contentRange;
          }
          const acceptRanges = r.headers.get("accept-ranges");
          if (acceptRanges) headers["accept-ranges"] = acceptRanges;
          try {
            res.writeHead(status, headers);
            res.end(buf);
          } catch { /* 面板已关闭，连接断了 */ }
        } catch (e) {
          const aborted = e?.name === "TimeoutError" || e?.name === "AbortError";
          fail(res, 502, aborted ? "comfy_timeout" : "comfy_unreachable",
            aborted ? "取图超时：ComfyUI 60 秒内没响应" : `取图失败：${e.message}`);
        }
      },
    },
    {
      kind: "exact",
      path: "/prompt-board/ping",
      handler: async (req, res) => {
        const comfy = await comfyAlive();
        sendJson(res, 200, {
          ok: true,
          comfy,
          jobs: JOBS.size,
          // 版本与配置摘要：出问题时报这一条就能定位是「装错路径」还是「ComfyUI 没开」。
          config: {
            comfyUrl: CFG.comfyUrl,
            workflowDirs: CFG.workflowDirs.length,
            comfyInputDir: Boolean(CFG.comfyInputDir && existsSync(CFG.comfyInputDir)),
            poseRoot: Boolean(CFG.poseRoot && existsSync(CFG.poseRoot)),
            attachmentsDir: Boolean(CFG.attachmentsDir && existsSync(CFG.attachmentsDir)),
          },
          warnings: CFG.warnings.length,
        });
      },
    },
    {
      // 环境探测：ComfyUI 在不在、装在哪、有哪些工作流与底座。
      //
      // 单独一条路由而不是塞进 boot，有两个原因：
      //   1. boot 是首屏关键路径，模型目录扫描要 readdir 上千个文件，会拖慢首屏；
      //   2. 用户想「重新探测一次」（刚启动了 ComfyUI、刚放进去模型）时，
      //      不该把整个词库再传一遍。
      // 默认带缓存（按目录 mtime 失效），?fresh=1 强制重扫。
      kind: "exact",
      path: "/prompt-board/env",
      handler: async (req, res) => {
        if (req.method !== "GET") return fail(res, 405, "method_not_allowed", "GET only");
        const u = new URL(req.url, "http://x");
        const fresh = u.searchParams.get("fresh") === "1";
        const skipModels = u.searchParams.get("models") === "0";

        if (fresh) {
          // 重新探测：清 comfy 在线缓存与自动发现负缓存，让 comfyAlive 能重跑端口发现。
          comfyCache = { at: 0, value: null };
          comfyDiscoverMissAt = 0;
          // 动态 import 一次拿到 clearProbeCache，避免顶部再引一个符号。
          try {
            const m = await import("./lib/env-probe.js");
            if (typeof m.clearProbeCache === "function") m.clearProbeCache();
          } catch { /* 清缓存失败不影响本次重扫 */ }
        }

        // 先探一次：不通时自动发现本机端口并更新 CFG.comfyUrl，再交给 probeEnvironment。
        await comfyAlive();
        const wfDoc = await readJsonFile(WF_FILE(), { workflows: [] });
        let env;
        try {
          env = await probeEnvironment({
            comfyUrl: CFG.comfyUrl,
            comfyInputDir: CFG.comfyInputDir,
            workflowDirs: CFG.workflowDirs,
            rootCandidates: COMFY_ROOT_CANDIDATES,
            workflowIndex: wfDoc,
            skipModels,
            // 体检数据在不在：不在时提示条要告诉新用户跑哪条命令。
            // 直接看文件存在性与条目数——空 items 等同于没有。
            hasWorkflowMeta: await (async () => {
              const doc = await readJsonFile(WFMETA_FILE(), { items: [] });
              return Array.isArray(doc.items) && doc.items.length > 0;
            })(),
          });
        } catch (e) {
          // 探测自己崩了也要给面板一个可用的形状，不能让它拿不到数据就空白。
          return sendJson(res, 200, {
            ok: true,
            at: Date.now(),
            ms: 0,
            comfy: { ok: false, url: CFG.comfyUrl, error: `探测异常：${e.message}` },
            root: { path: "", source: "", tried: [] },
            models: { ok: false, error: e.message, roles: {}, families: [], total: 0 },
            workflows: { total: 0, runnable: 0, uiOnly: 0, disabled: 0, missing: 0, byFamily: {} },
            hints: [{
              level: "error", field: "env", code: "probe_failed",
              message: `环境探测失败：${e.message}`,
            }],
          });
        }

        // 配置层的 warnings 也并进 hints，面板只需要读一个数组。
        const hints = [...CFG.warnings.map((w) => ({
          level: w.level, field: w.field, code: "config", message: w.message,
        })), ...env.hints];

        sendJson(res, 200, Object.assign({}, env, { hints }));
      },
    },
  ];
}

/**
 * 单一导出形式：具名 apply + inject（规范要求不得与 default 导出混用）。
 * 所有注册资源都由 ctx.effect 持有并返回清理函数。
 */
export function apply(ctx, config) {
  // 配置必须在注册路由之前解析完：routeSpecs 里的 handler 全部读 CFG，
  // 解析晚了第一轮请求会拿到默认值（可能是错的盘符），而且不会自愈。
  CFG = resolveConfig(config);
  // 路径没配对时在宿主日志里留一条，不刷屏：只在启动时打一次。
  if (CFG.warnings.length) {
    const errs = CFG.warnings.filter((w) => w.level === "error");
    const msg = CFG.warnings.map((w) => `[${w.level}] ${w.field}: ${w.message}`).join("; ");
    if (errs.length && typeof ctx.logger?.warn === "function") ctx.logger.warn(`prompt-board 配置有问题：${msg}`);
    else if (typeof ctx.logger?.info === "function") ctx.logger.info(`prompt-board 配置提示：${msg}`);
  }

  ctx.effect(() => {
    const disposers = [];
    for (const spec of routeSpecs(CFG)) {
      const guarded = {
        kind: spec.kind,
        path: spec.path,
        handler: async (req, res) => {
          if (!sameOriginAllowed(req, res)) return;
          try {
            await spec.handler(req, res);
          } catch (e) {
            // 兜底：任何未预料的异常都不能让请求悬挂（前端会等到超时才报错，
            // 看起来像「点运行没反应」）。带上 code 让前端至少能分类显示。
            const aborted = e?.name === "AbortError" || e?.code === "ERR_STREAM_DESTROYED";
            fail(res, aborted ? 499 : 500, aborted ? "client_aborted" : "internal_error",
              String(e?.message || e));
          }
        },
      };
      const dispose = ctx.webServer.register(guarded, `prompt-board:${spec.path}`);
      if (typeof dispose === "function") disposers.push(dispose);
    }
    return () => {
      for (const dispose of disposers) {
        try { dispose(); } catch { /* 已卸载 */ }
      }
      JOBS.clear();
    };
  });

  // 可选增强：节点级进度（lib/progress.js）与工作流目录同步（lib/sync.js）。
  // 模块缺失或抛异常时静默降级——dsh 升级后即使这两个文件出问题，
  // 画板仍能列词库、选工作流、提交任务，只是少了进度流光与自动同步。
  ctx.effect(() => {
    let disposed = false;

    import("./lib/progress.js")
      .then((m) => {
        if (disposed || !m || typeof m.createProgressTracker !== "function") return;
        TRACKER = m.createProgressTracker({ baseUrl: COMFY() });
      })
      .catch(() => { TRACKER = null; });

    import("./lib/sync.js")
      .then((m) => {
        if (disposed || !m || typeof m.createWorkflowSync !== "function") return;
        SYNCER = m.createWorkflowSync({
          dirs: WF_DIRS(),
          basePath: WF_FILE(),
          onRebuild: () => { /* 版本号走文件 mtime，前端自己会发现变化 */ },
        });
        // 首次扫描必须主动触发一次，否则要等到目录里第一次文件事件才会重建。
        if (SYNCER && typeof SYNCER.refresh === "function") {
          Promise.resolve(SYNCER.refresh()).catch(() => { /* 扫描失败不覆盖旧基线 */ });
        }
      })
      .catch(() => { SYNCER = null; });

    return () => {
      disposed = true;
      try { if (TRACKER) TRACKER.dispose(); } catch { /* 已释放 */ }
      try { if (SYNCER) SYNCER.dispose(); } catch { /* 已释放 */ }
      TRACKER = null;
      SYNCER = null;
    };
  }, "prompt-board:enhancements");

  // 参考图 / 姿势库服务：lib/refimage.js 提供七条路由，自带 sameOriginAllowed 与 try/catch。
  //
  // 用 ctx.effect 包一层，但**不在这里 dispose 服务**。
  // 踩过的坑：本机 cordis 的 effectInertia 会在 effect 体同步返回 disposer 之后
  // 立刻执行一次该 disposer（用于建立作用域基线）。如果 disposer 里调 svc.dispose()，
  // 服务当场被释放，七条路由全部变成 503「服务已释放」。
  // 正确做法：disposer 只负责注销路由（register 返回的那个函数），服务实例留给 GC。
  ctx.effect(() => {
    const svc = createRefImageService({
      comfyInputDir: COMFY_INPUT(),
      poseRoot: POSE_ROOT(),
      attachmentsDir: ATTACHMENTS_DIR(),
      comfyBase: COMFY(),
    });
    const offs = [];
    for (const route of svc.routes()) {
      try {
        offs.push(ctx.webServer.register(route, `prompt-board:${route.path}`));
      } catch { /* 重复路由：保留先注册的那条 */ }
    }
    return () => {
      for (const off of offs) {
        try { off(); } catch { /* 已卸载 */ }
      }
    };
  }, "prompt-board:refimage");

  // 画布升级（v0.4.0）：双模式画布 + 独立出图队列（agent 优先 + 公平上限）。
  // 只追加 /prompt-board/canvas/* 新路由；旧画板的 22 条路由与前端入口一律不动。
  //
  // 用动态 import 而不是顶层静态 import：画布模块是新加的，万一它自身有语法/加载
  // 问题，静态 import 会让整个 index.js 加载失败——旧画板连带全挂。动态 import 失败
  // 只丢画布，旧画板照常。这也是旧代码对 progress/sync 的同一套「可选增强」写法。
  ctx.effect(() => {
    let disposed = false;
    let offs = [];
    let svc = null;

    import("./lib/canvas-routes.js")
      .then((m) => {
        if (disposed || !m || typeof m.createCanvasService !== "function") return;
        svc = m.createCanvasService({
          rawConfig: config,
          stateDir: DATA_DIR,
          pluginDir: HERE,
          helper: {
            sendJson,
            fail,
            replyBodyError,
            readJsonBody,
            sameOriginAllowed,
            comfyUrl,
            comfyAlive,
            readJsonFile,
            patchWorkflow,
            getComfyBaseUrl: () => CFG.comfyUrl,
            // 画布 /boot 复用宿主 env-probe 的参数（对齐 /env 路由 2040-2053）。
            // 用 getter 跟随 CFG 热改：以前画布只传 comfyUrl + skipModels，
            // env-probe 把空 workflowIndex 当成「真没有工作流」误报，
            // hasWorkflowMeta 恒为 undefined 导致「缺体检数据可补跑」的提示永不出现。
            // workflowDirs 同时作为 /canvas/workflow 路径穿越校验的白名单。
            getCanvasContext: () => ({
              comfyInputDir: CFG.comfyInputDir,
              workflowDirs: Array.isArray(CFG.workflowDirs) ? CFG.workflowDirs.slice() : [],
              rootCandidates: COMFY_ROOT_CANDIDATES,
            }),
            // 复用旧插件的实时工作流扫描（lib/sync.js 的 SYNCER）：
            // 画布不自己扫目录，只在用户点「刷新」时催它重扫一遍。
            rescanWorkflows: async () => {
              const s = SYNCER;
              if (!s || typeof s.refresh !== "function") return { ok: false, reason: "sync_unavailable" };
              try {
                await s.refresh();
                return { ok: true };
              } catch (e) {
                return { ok: false, reason: String((e && e.message) || e) };
              }
            },
            // 复用旧插件的 env-probe（ComfyUI 版本 / 显存 / 模型目录探测）。
            probeEnvironment,
            // 画布 /boot 也要判 NSFW 模型（快捷画布负向框的「含 NSFW」按钮受它门控）。
            probeNsfwCapability,
          },
          logger: ctx.logger || null,
        });
        for (const route of svc.routes()) {
          try {
            offs.push(ctx.webServer.register(route, `prompt-board:canvas:${route.path}`));
          } catch { /* 重复路由：保留先注册的那条 */ }
        }
      })
      .catch((e) => {
        if (typeof ctx.logger?.warn === "function") {
          ctx.logger.warn(`prompt-board 画布模块加载失败（旧画板不受影响）：${String(e?.message || e)}`);
        }
      });

    return () => {
      disposed = true;
      const registered = offs;
      offs = [];
      for (const off of registered) {
        try { off(); } catch { /* 已卸载 */ }
      }
      try { if (svc) svc.dispose(); } catch { /* 已释放 */ }
      svc = null;
    };
  }, "prompt-board:canvas");
}

export const inject = ["webServer"];

/**
 * 配置说明（供 README 与 Plugin Manager 的 config 注释使用）。
 *
 * 刻意不导出 schemastery 的 Config：这个包要能被任何人 clone 下来直接装，
 * 不该为了校验多一个运行时依赖。字段校验全部在 resolveConfig 里做，
 * 非法值转成 warnings 交给面板显示——比激活失败更好排查。
 *
 *   comfyUrl        string   ComfyUI API 基地址，默认 http://127.0.0.1:8188
 *   workflowDirs    string[] 要扫描工作流 JSON 的目录，默认按 ComfyUI 根候选推导
 *   comfyInputDir   string   ComfyUI 的 input 目录，默认取第一个存在的 <root>/input
 *   poseRoot        string   姿势库根目录，默认空（本机存在约定目录时才用它）
 *   attachmentsDir  string   对话附件目录，默认 $DSH_HOME/attachments
 *   maxBodyBytes    number   单个请求体上限，默认 2 MiB
 *   jobTtlMs        number   任务记录保留时长，默认 6 小时
 *   draftTtlMs      number   草稿有效期，默认 10 分钟
 *   maxJobs         number   内存里最多保留的任务记录数，默认 500
 */
export const CONFIG_FIELDS = [
  "comfyUrl", "workflowDirs", "comfyInputDir", "poseRoot", "attachmentsDir",
  "maxBodyBytes", "jobTtlMs", "draftTtlMs", "maxJobs",
];
