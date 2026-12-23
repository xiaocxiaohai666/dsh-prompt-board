/**
 * dsh-prompt-board · 环境探测（env-probe）
 *
 * 职责：插件启动与每次打开面板时，回答四个「新用户第一句话就会问」的问题：
 *   1. ComfyUI 在不在？在哪个地址？什么版本？
 *   2. ComfyUI 装在哪？input 目录、models 目录是不是这个路径？
 *   3. 已经装了哪些工作流？有几条能跑？
 *   4. 装了哪些模型底座？每个底座有没有对应的工作流？
 *
 * 为什么要做这件事：插件从本机搬到一个陌生环境时，所有失败最终都表现为
 * 「面板是空的」或「点了运行没反应」。用户没有任何线索知道是自己没开 ComfyUI、
 * 路径配错了、还是模型没装。探测结果直接转成可读提示，把猜测变成事实。
 *
 * 三条设计约束：
 * - **全部只读**：只 stat / readdir / fetch GET，不写任何文件，不改任何配置。
 * - **全部可失败**：任何一项探测不到都只返回 null + 一句原因，不抛异常。
 *   探测失败不该让面板打不开——面板能开，用户才看得到提示。
 * - **有缓存**：模型目录可能上千个文件，不能每 2 秒轮询都重扫。
 *   缓存按「目录 mtime」失效，目录没变就直接用上次结果。
 */

import { readdir, stat, access } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { nsfwHitOf, unknownNsfw } from "./nsfw-detect.js";

/** 探测超时：ComfyUI 卡住时不能让 boot 跟着卡。 */
const PROBE_TIMEOUT_MS = 4000;
/** 单个模型目录最多数多少个文件，防止有人把整个数据集塞进 loras。 */
const MAX_MODEL_FILES = 4000;
/** 缓存有效期：目录 mtime 没变就一直用。 */
const CACHE_TTL_MS = 60 * 1000;

/**
 * 模型目录 → 该目录里的文件属于哪个角色。
 *
 * 这份表是「ComfyUI 官方目录约定」，不是本机特有。缺目录不算错：
 * 新版 ComfyUI 把 UNet 放 diffusion_models、老版放 unet，两个都查。
 */
const MODEL_DIRS = [
  { dir: "checkpoints", role: "checkpoint", label: "主模型（checkpoint）" },
  { dir: "diffusion_models", role: "unet", label: "扩散模型（diffusion_models）" },
  { dir: "unet", role: "unet", label: "扩散模型（unet）" },
  { dir: "loras", role: "lora", label: "LoRA" },
  { dir: "vae", role: "vae", label: "VAE" },
  { dir: "clip", role: "clip", label: "CLIP" },
  { dir: "text_encoders", role: "clip", label: "文本编码器（text_encoders）" },
  { dir: "controlnet", role: "controlnet", label: "ControlNet" },
  { dir: "upscale_models", role: "upscale", label: "放大模型" },
  { dir: "embeddings", role: "embedding", label: "Embedding" },
];

/** 只认这些扩展名是模型权重。 */
const WEIGHT_EXT = /\.(safetensors|gguf|ckpt|pt|pth|bin)$/i;

/**
 * 底座家族识别。
 *
 * 顺序有意义：先判最具体的（Qwen-Image-2.1 必须排在 Qwen-Image 前面，
 * 否则 2.1 会被认成一代）。这条表和 scan-workflows.js 的 inferBaseModel
 * 是同一套判据，但那边只认 unet/checkpoint 文件名，这边要认全部角色，
 * 所以单独一份——重复的代价小于把两个用途塞进一个函数后互相牵制。
 */
const FAMILY_RULES = [
  { id: "qwen-image-2.1", label: "Qwen-Image-2.1", re: /qwen[_\-\s]?image[_\-\s]?2[._]?1/i },
  { id: "qwen-image", label: "Qwen-Image", re: /qwen[_\-\s]?image/i },
  { id: "dirty-moss", label: "MOSS-Image（dirtyMoss 微调）", re: /dirty[_\-\s]?moss/i },
  { id: "moss", label: "MOSS-Image", re: /moss/i },
  { id: "krea2", label: "Krea2 turbo", re: /krea[_\-\s]?2|krea2/i },
  { id: "krea", label: "Krea", re: /krea/i },
  { id: "flux", label: "FLUX", re: /flux/i },
  { id: "illustrious", label: "Illustrious / SDXL", re: /illustrious/i },
  { id: "pony", label: "Pony / SDXL", re: /pony/i },
  { id: "sdxl", label: "SDXL", re: /sdxl|xl[_\-\s]?1[._]?0/i },
  { id: "sd15", label: "SD 1.5", re: /sd[_\-\s]?1[._]?5|v1-5/i },
];

/** 从文件名认底座家族，认不出返回 null。 */
export function familyOfFile(name) {
  const s = String(name || "");
  if (!s) return null;
  for (const r of FAMILY_RULES) if (r.re.test(s)) return { id: r.id, label: r.label };
  return null;
}

const cache = new Map();

/** 带 mtime 失效的目录列举。返回 { files, error }。 */
async function listDir(dir) {
  let st;
  try {
    st = await stat(dir);
  } catch (e) {
    return { files: [], error: e.code === "ENOENT" ? "missing" : String(e.code || e.message) };
  }
  if (!st.isDirectory()) return { files: [], error: "not_a_directory" };

  const hit = cache.get(dir);
  if (hit && hit.mtimeMs === st.mtimeMs && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const out = [];
  let truncated = false;
  // 模型目录允许一层子分类（loras/Krea2/xxx.safetensors 是真实存在的布局）。
  const walk = async (cur, depth) => {
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_MODEL_FILES) { truncated = true; return; }
      if (e.isDirectory()) {
        if (depth > 0) await walk(join(cur, e.name), depth - 1);
        continue;
      }
      if (e.isFile() && WEIGHT_EXT.test(e.name)) out.push(join(cur, e.name));
    }
  };
  await walk(dir, 1);

  const value = { files: out, error: null, truncated };
  cache.set(dir, { mtimeMs: st.mtimeMs, at: Date.now(), value });
  return value;
}

/** 读 ComfyUI 的 /system_stats，拿到版本与设备信息。 */
async function probeComfy(baseUrl) {
  const url = String(baseUrl || "").replace(/\/+$/, "");
  if (!url) return { ok: false, error: "comfyUrl 未配置" };
  try {
    const r = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}`, url };
    const d = await r.json();
    const sys = d?.system || {};
    const devices = Array.isArray(d?.devices) ? d.devices : [];
    return {
      ok: true,
      url,
      version: String(sys.comfyui_version || ""),
      pythonVersion: String(sys.python_version || ""),
      os: String(sys.os || ""),
      ramTotal: Number(sys.ram_total || 0),
      ramFree: Number(sys.ram_free || 0),
      devices: devices.slice(0, 4).map((x) => ({
        name: String(x?.name || ""),
        type: String(x?.type || ""),
        vramTotal: Number(x?.vram_total || 0),
        vramFree: Number(x?.vram_free || 0),
      })),
    };
  } catch (e) {
    const aborted = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { ok: false, url, error: aborted ? `${PROBE_TIMEOUT_MS / 1000} 秒内没响应` : String(e?.message || e) };
  }
}

/** 判断路径是不是 ComfyUI 的安装根（含 main.py 或 comfy 目录）。 */
async function looksLikeComfyRoot(p) {
  if (!p) return false;
  const checks = ["main.py", "comfy", "models", "custom_nodes"];
  let hits = 0;
  for (const c of checks) {
    try { await access(join(p, c), FS.F_OK); hits += 1; } catch { /* 没有就算 */ }
  }
  return hits >= 2;
}

/**
 * 反推 ComfyUI 根目录。
 *
 * 三条线索按可信度排：
 *   1. comfyInputDir 的上级（…/ComfyUI/input → …/ComfyUI），这是最硬的证据
 *   2. 工作流目录里带 /ComfyUI/ 的那一段
 *   3. 常见安装路径候选（交给调用方传进来，这里不写死盘符）
 */
async function guessComfyRoot({ comfyInputDir, workflowDirs, candidates }) {
  const tried = [];
  const tryOne = async (p, source) => {
    if (!p) return null;
    const abs = resolve(p);
    if (tried.includes(abs)) return null;
    tried.push(abs);
    if (await looksLikeComfyRoot(abs)) return { root: abs, source };
    return null;
  };

  if (comfyInputDir) {
    const hit = await tryOne(dirname(resolve(comfyInputDir)), "comfyInputDir 的上级");
    if (hit) return hit;
  }

  for (const d of workflowDirs || []) {
    // 从工作流目录往上找，最多退 4 层，找带 main.py 的那一层
    let cur = resolve(d);
    for (let i = 0; i < 4; i += 1) {
      const hit = await tryOne(cur, `工作流目录上溯 ${i} 层`);
      if (hit) return hit;
      const up = dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  }

  for (const c of candidates || []) {
    const hit = await tryOne(c, "常见安装路径");
    if (hit) return hit;
  }

  return { root: "", source: "", tried };
}

/** 扫模型目录，返回按角色分组的结果 + 识别出的底座家族。 */
async function probeModels(comfyRoot) {
  if (!comfyRoot) {
    return { ok: false, error: "没找到 ComfyUI 根目录", roles: {}, families: [], total: 0, nsfw: unknownNsfw("comfy_root_unknown") };
  }
  const modelsDir = join(comfyRoot, "models");
  try {
    const st = await stat(modelsDir);
    if (!st.isDirectory()) {
      return { ok: false, error: "models 不是目录", roles: {}, families: [], total: 0, nsfw: unknownNsfw("models_not_directory") };
    }
  } catch {
    return { ok: false, error: `models 目录不存在：${modelsDir}`, roles: {}, families: [], total: 0, nsfw: unknownNsfw("models_missing") };
  }

  const roles = {};
  const familyCount = new Map();
  // NSFW 模型证据：只收 LoRA / checkpoint / unet 三类权重，判据与
  // build-workflow-meta.mjs 的敏感适用性分级共用 lib/nsfw-detect.js。
  const nsfwHits = [];
  let total = 0;
  let anyError = "";

  for (const spec of MODEL_DIRS) {
    const dir = join(modelsDir, spec.dir);
    const listed = await listDir(dir);
    if (listed.error === "missing") continue; // 目录不存在是常态，不是错误
    if (listed.error) { anyError = anyError || `${spec.dir}: ${listed.error}`; continue; }
    const names = listed.files.map((f) => f.slice(dir.length + 1));
    roles[spec.role] = (roles[spec.role] || []).concat(names.map((n) => ({ name: n, dir: spec.dir })));
    total += names.length;
    for (const n of names) {
      const fam = familyOfFile(basename(n));
      if (fam) familyCount.set(fam.id, { label: fam.label, count: (familyCount.get(fam.id) || { count: 0 }).count + 1 });
      const why = nsfwHitOf(n, spec.role);
      if (why) nsfwHits.push({ name: n, role: spec.role, why });
    }
  }

  const families = [...familyCount.entries()]
    .map(([id, v]) => ({ id, label: v.label, count: v.count }))
    .sort((a, b) => b.count - a.count);

  // 每个角色只带前 30 个名字：面板要显示「装了什么」，不需要完整清单。
  const trimmed = {};
  for (const [role, list] of Object.entries(roles)) {
    trimmed[role] = { total: list.length, sample: list.slice(0, 30).map((x) => x.name) };
  }

  // 判出有 → available:true；扫完了都没有 → available:false；
  // 有目录读失败且没命中 → 无法断言「没有」，给 unknown，宁可不拦也不误禁。
  const nsfw = nsfwHits.length
    ? { available: true, unknown: false, evidence: nsfwHits.slice(0, 20), reason: "" }
    : anyError
      ? unknownNsfw(anyError)
      : { available: false, unknown: false, evidence: [], reason: "" };

  return { ok: true, modelsDir, roles: trimmed, families, total, error: anyError || null, nsfw };
}

/** 工作流索引健康度：总数、可跑数、失效数、按底座分布。 */
function summarizeWorkflows(workflowIndex) {
  const list = Array.isArray(workflowIndex?.workflows) ? workflowIndex.workflows
    : Array.isArray(workflowIndex) ? workflowIndex : [];
  if (!list.length) return { total: 0, runnable: 0, uiOnly: 0, disabled: 0, missing: 0, byFamily: {} };
  let runnable = 0, uiOnly = 0, disabled = 0, missing = 0;
  const byFamily = {};
  for (const w of list) {
    if (!w) continue;
    if (w.disabled) disabled += 1;
    if (w.exists === false) missing += 1;
    if (w.format !== "api") uiOnly += 1;
    else if (!w.disabled) runnable += 1;
    const fam = String(w.baseModel || "") || "未识别";
    byFamily[fam] = (byFamily[fam] || 0) + 1;
  }
  return { total: list.length, runnable, uiOnly, disabled, missing, byFamily };
}

/**
 * 主入口：一次探测全部，返回结构化结果 + 给用户看的提示列表。
 *
 * @param {object} opts
 * @param {string} opts.comfyUrl
 * @param {string} opts.comfyInputDir
 * @param {string[]} opts.workflowDirs
 * @param {string[]} opts.rootCandidates  ComfyUI 安装根候选（由调用方给，不在这里写死盘符）
 * @param {object} opts.workflowIndex    workflows.json 的内容
 * @param {boolean} opts.skipModels      只探 ComfyUI 时跳过大目录扫描（首屏用）
 */
export async function probeEnvironment(opts = {}) {
  const started = Date.now();
  const comfy = await probeComfy(opts.comfyUrl);
  const root = await guessComfyRoot({
    comfyInputDir: opts.comfyInputDir,
    workflowDirs: opts.workflowDirs,
    candidates: opts.rootCandidates,
  });
  const models = opts.skipModels
    ? { ok: false, error: "已跳过模型扫描", roles: {}, families: [], total: 0, nsfw: unknownNsfw("models_not_scanned") }
    : await probeModels(root.root);
  const workflows = summarizeWorkflows(opts.workflowIndex);
  const nsfw = opts.skipModels
    ? unknownNsfw("models_not_scanned")
    : (models.nsfw || unknownNsfw(models.error || "models_unavailable"));

  // ── 把事实翻成提示 ──────────────────────────────────────────────────
  // 每条提示都带 level（error 挡操作 / warn 提醒 / info 陈述）与 field（对应哪个配置项），
  // 前端按 level 决定颜色、按 field 决定要不要给「去改配置」的指引。
  const hints = [];

  if (!comfy.ok) {
    hints.push({
      level: "error",
      field: "comfyUrl",
      code: "comfy_offline",
      message: `连不上 ComfyUI（${comfy.url || "未配置地址"}）：${comfy.error}。启动 ComfyUI 后刷新，或改配置里的 comfyUrl。`,
    });
  } else {
    hints.push({
      level: "info",
      field: "comfyUrl",
      code: "comfy_online",
      message: `ComfyUI ${comfy.version || "(未知版本)"} 在线${comfy.devices.length ? `，设备 ${comfy.devices.map((d) => d.name).join(" / ")}` : ""}`,
    });
  }

  if (!root.root) {
    hints.push({
      level: "warn",
      field: "comfyInputDir",
      code: "comfy_root_unknown",
      message: "没找到 ComfyUI 安装目录（按 input 目录与工作流目录上溯都没命中）。参考图与模型探测会失效，请手动配置 comfyInputDir。",
    });
  } else if (root.source !== "comfyInputDir 的上级") {
    hints.push({
      level: "warn",
      field: "comfyInputDir",
      code: "comfy_root_guessed",
      message: `ComfyUI 根目录是按「${root.source}」猜出来的：${root.root}。如果不对，请显式配置 comfyInputDir。`,
    });
  }

  if (!opts.skipModels && root.root && models.ok && models.total === 0) {
    hints.push({
      level: "error",
      field: "models",
      code: "no_models",
      message: `models 目录里没有找到任何权重文件（${models.modelsDir}）。没有模型的工作流一提交就会被 ComfyUI 判 value_not_in_list。`,
    });
  }

  if (workflows.total === 0) {
    hints.push({
      level: "error",
      field: "workflowDirs",
      code: "no_workflows",
      message: "工作流索引是空的。把工作流 JSON 放进配置里的目录，然后跑 scripts/build-workflows.mjs 生成索引。",
    });
  } else if (workflows.runnable === 0) {
    hints.push({
      level: "error",
      field: "workflowDirs",
      code: "no_runnable_workflow",
      message: `索引里有 ${workflows.total} 条，但没有一条能跑（UI 格式 ${workflows.uiOnly} 条 / 已失效 ${workflows.disabled} 条 / 文件缺失 ${workflows.missing} 条）。`,
    });
  } else {
    const fams = Object.entries(workflows.byFamily).sort((a, b) => b[1] - a[1]);
    hints.push({
      level: "info",
      field: "workflowDirs",
      code: "workflows_ready",
      message: `工作流 ${workflows.total} 条，可跑 ${workflows.runnable} 条${fams.length ? `，覆盖底座：${fams.map(([k, v]) => `${k}×${v}`).join("、")}` : ""}`,
    });
  }

  // 底座与工作流的交叉判断：装了模型却没有对应工作流，或者反过来。
  if (!opts.skipModels && models.ok && models.families.length && workflows.total) {
    const wfFamilies = new Set(Object.keys(workflows.byFamily).map((s) => s.toLowerCase()));
    const orphanModels = models.families.filter((f) => {
      const key = f.label.toLowerCase();
      return ![...wfFamilies].some((w) => w.includes(key.split(" ")[0]) || key.includes(w.split(" ")[0]));
    });
    if (orphanModels.length) {
      hints.push({
        level: "info",
        field: "models",
        code: "models_without_workflow",
        message: `这些底座装了但没有对应工作流：${orphanModels.map((f) => `${f.label}（${f.count} 个文件）`).join("、")}`,
      });
    }
  }

  // 体检数据（workflow-meta.json）缺失。
  //
  // 这不是错误，是「还没跑过深度分析」。但没有它，面板会少三样东西：
  //   1. 工作流的中文功能标注（label）
  //   2. 敏感度评估（high/mid/low/blocked，决定敏感度筛选能不能用）
  //   3. 不可用原因与修法（broken/fixable 判定）
  // 作者本机有这份数据，所以看起来「功能更全」——那只是因为跑过脚本，
  // 不是版本差异。必须明确告诉新用户跑哪条命令，否则「同一个体验」就是空话。
  if (opts.hasWorkflowMeta === false && workflows.total > 0) {
    hints.push({
      level: "info",
      field: "workflow-meta",
      code: "workflow_meta_missing",
      message: "还没有工作流体检数据。跑 node scripts/build-workflow-meta.mjs 可以拿到中文功能标注、敏感度评估与不可用原因；不跑也能出图，只是少了这三样。",
    });
  }

  return {
    ok: true,
    at: Date.now(),
    ms: Date.now() - started,
    comfy,
    root: { path: root.root, source: root.source, tried: root.tried || [] },
    models,
    nsfw,
    workflows,
    hints,
  };
}

/**
 * 单独判定「本机有没有 NSFW 模型」，供 /boot 这类不想跑整套探测的入口使用。
 *
 * 复用 probeModels 的目录列举缓存（按 mtime 失效、60 秒 TTL）：首次冷盘会
 * 扫一遍模型目录，之后 boot 与 /env 都命中缓存。模型根找不到、models 目录
 * 读不了时返回 available:null（未知），**不等于**「没有」——前端只在
 * available===false 时才禁敏感词，避免把未知环境误判成无模型。
 */
export async function probeNsfwCapability(opts = {}) {
  let root = String(opts.comfyRoot || "").trim();
  if (!root) {
    try {
      const guessed = await guessComfyRoot({
        comfyInputDir: opts.comfyInputDir,
        workflowDirs: opts.workflowDirs,
        candidates: opts.rootCandidates,
      });
      root = guessed.root || "";
    } catch {
      root = "";
    }
  }
  if (!root) return unknownNsfw("comfy_root_unknown");
  const models = await probeModels(root);
  if (!models.ok) return unknownNsfw(models.error || "models_unavailable");
  return models.nsfw || unknownNsfw("models_unavailable");
}

/** 清缓存：改了配置或换了 ComfyUI 根之后调一次。 */
export function clearProbeCache() {
  cache.clear();
}
