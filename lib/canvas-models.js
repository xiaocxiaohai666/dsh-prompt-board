/**
 * canvas-models.js —— 画布模型清单服务（Host 侧）
 *
 * 把三份数据合成前端要的「底模 / LoRA / sampler / scheduler」清单：
 *   1. 随包 catalog：data/canvas-catalog.json（家族定义、LoRA 分组与兼容归属、离线兜底列表）
 *      —— 若 stateDir/canvas-catalog.json 存在则整份替换（用户个人修订）。
 *   2. ComfyUI 的 /object_info（权威可用列表）：内存缓存 30s、in-flight 去重、
 *      成功写盘 stateDir/canvas-object-info.json（ComfyUI 未启动时退回旧缓存）。
 *   3. 模板清单（lib/canvas-templates.js 的 TEMPLATES）。
 *
 * 永不 throw：网络失败、文件损坏、JSON 解析失败一律降级并在 logger.warn 留痕；
 * getObjectInfo 用 ok/offline/error 字段表达状态，getModels 用 source/offline 表达。
 *
 * 纯 Node ESM，无第三方依赖。
 */

import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { writeFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { getTemplates } from "./canvas-templates.js";

/** 本文件所在 lib/ 的上一级 = 插件根目录（默认 catalog 位置）。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_DIR = dirname(MODULE_DIR);

/** /object_info 响应内存缓存时长。 */
const OBJECT_INFO_TTL_MS = 30_000;
/** 请求 /object_info 的超时时间。 */
const OBJECT_INFO_TIMEOUT_MS = 15_000;
/** 磁盘缓存的文件名（位于 stateDir 下）。 */
const OBJECT_INFO_CACHE_FILE = "canvas-object-info.json";

/** 空 catalog 兜底形状（种子也损坏时用）。 */
function emptyCatalog() {
  return {
    version: 0,
    families: [],
    loraGroups: [],
    loraOverrides: {},
    samplersFallback: [],
    schedulersFallback: [],
  };
}

/** 把任意对象归一成可安全消费的 catalog 形状；不丢原字段。 */
function normalizeCatalog(raw) {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const asStrArr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : []);
  const version = Number(c.version);
  return {
    ...c,
    version: Number.isFinite(version) ? version : 0,
    families: Array.isArray(c.families)
      ? c.families.filter((f) => f && typeof f === "object" && typeof f.id === "string")
      : [],
    loraGroups: Array.isArray(c.loraGroups)
      ? c.loraGroups.filter((g) => g && typeof g === "object")
      : [],
    loraOverrides:
      c.loraOverrides && typeof c.loraOverrides === "object" && !Array.isArray(c.loraOverrides)
        ? c.loraOverrides
        : {},
    samplersFallback: asStrArr(c.samplersFallback),
    schedulersFallback: asStrArr(c.schedulersFallback),
  };
}

/** 拆出 ComfyUI 相对路径里的目录与文件名（兼容 / 和 \）。 */
function splitName(raw) {
  const s = String(raw ?? "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (i < 0) return { dir: "", file: s };
  return { dir: s.slice(0, i), file: s.slice(i + 1) };
}

/** 文件名去掉扩展名，作 LoRA 显示名。 */
function stripExt(file) {
  return String(file || "").replace(/\.(safetensors|ckpt|pt|pth|bin|gguf)$/i, "");
}

/** 名字比较：完全相等，或 basename 大小写不敏感相等（object_info 可能带子目录）。 */
function sameName(a, b) {
  if (a === b) return true;
  return splitName(a).file.toLowerCase() === splitName(b).file.toLowerCase();
}
function listHasName(list, name) {
  return Array.isArray(list) && list.some((x) => sameName(x, name));
}

/**
 * 从 object_info 的某个节点输入里取 combo 选项。
 * 兼容两种格式：
 *   [ ["a","b"], { ...config } ]        （旧 combo）
 *   [ "COMBO", { options:["a","b"] } ] （新 combo）
 * 不是 combo（如 INT/FLOAT/连线类型）或节点不存在 → null。
 */
function optionList(oi, nodeType, key) {
  if (!oi || typeof oi !== "object") return null;
  const node = oi[nodeType];
  const spec = node?.input?.required?.[key] || node?.input?.optional?.[key];
  if (!Array.isArray(spec) || !spec.length) return null;
  const head = spec[0];
  if (Array.isArray(head)) return head.filter((x) => typeof x === "string");
  if (head === "COMBO" && spec[1] && Array.isArray(spec[1].options)) {
    return spec[1].options.filter((x) => typeof x === "string");
  }
  if (typeof head === "string" && spec[1] && Array.isArray(spec[1].options)) {
    // 少数节点把类型名写别的字符串但仍带 options
    return spec[1].options.filter((x) => typeof x === "string");
  }
  return null;
}

/**
 * 建「文件名 → catalog 归属」索引：
 *   先按 loraGroups 建，再让 loraOverrides 覆盖（人工校正优先）。
 */
function buildLoraIndex(catalog) {
  const byFile = new Map();
  for (const g of catalog.loraGroups || []) {
    const folder = typeof g.folder === "string" ? g.folder : "";
    const family = typeof g.family === "string" && g.family ? g.family : null;
    for (const f of Array.isArray(g.loras) ? g.loras : []) {
      if (typeof f !== "string" || !f) continue;
      const key = f.toLowerCase();
      if (!byFile.has(key)) byFile.set(key, { family, folder, label: "", note: "" });
    }
  }
  for (const [file, ov] of Object.entries(catalog.loraOverrides || {})) {
    if (!ov || typeof ov !== "object") continue;
    const key = String(file).toLowerCase();
    const base = byFile.get(key) || { family: null, folder: "", label: "", note: "" };
    byFile.set(key, {
      family: typeof ov.family === "string" ? ov.family : base.family,
      folder: typeof ov.folder === "string" ? ov.folder : base.folder,
      label: typeof ov.label === "string" ? ov.label : base.label,
      note: typeof ov.note === "string" ? ov.note : base.note,
    });
  }
  return byFile;
}

/** 离线（没有 object_info）时按 catalog 生成 LoRA 清单；name 不是 ComfyUI 可用相对路径。 */
function seedLoras(catalog, byFile) {
  const out = [];
  for (const g of catalog.loraGroups || []) {
    const groupFolder = typeof g.folder === "string" ? g.folder : "";
    const groupFamily = typeof g.family === "string" && g.family ? g.family : null;
    for (const file of Array.isArray(g.loras) ? g.loras : []) {
      if (typeof file !== "string" || !file) continue;
      const hit = byFile.get(file.toLowerCase());
      const family = hit?.family ?? groupFamily;
      const folder = hit?.folder || groupFolder;
      const item = {
        name: `${folder}/${file}`,
        file,
        folder,
        family,
        label: hit?.label || stripExt(file),
        compat: family ? "ok" : "unknown",
      };
      if (hit?.note) item.note = hit.note;
      out.push(item);
    }
  }
  return out;
}

/** 有 object_info 时以 lora_name 原始列表为准，逐项按 basename 匹配 catalog。 */
function liveLoras(list, byFile) {
  const out = [];
  const seen = new Set();
  for (const rawName of list) {
    if (typeof rawName !== "string" || !rawName) continue;
    if (seen.has(rawName)) continue;
    seen.add(rawName);
    const { dir, file } = splitName(rawName);
    const folder = dir.replace(/\\/g, "/");
    if (!file) continue;
    const hit = byFile.get(file.toLowerCase());
    if (hit && hit.family) {
      const item = {
        name: rawName,
        file,
        folder: hit.folder || folder,
        family: hit.family,
        label: hit.label || stripExt(file),
        compat: "ok",
      };
      if (hit.note) item.note = hit.note;
      out.push(item);
    } else {
      out.push({
        name: rawName,
        file,
        folder,
        family: null,
        label: stripExt(file),
        compat: "unknown",
      });
    }
  }
  return out;
}

/** 拼 families：catalog 家族字段 + 可用性（有 object_info 判 true/false，否则 null）+ 模板。 */
function buildFamilies(catalog, oi) {
  const gguf = optionList(oi, "UnetLoaderGGUF", "unet_name");
  const unet = optionList(oi, "UNETLoader", "unet_name");
  const ckpt = optionList(oi, "CheckpointLoaderSimple", "ckpt_name");
  const byLoader = {
    UnetLoaderGGUF: gguf,
    UNETLoader: unet,
    CheckpointLoaderSimple: ckpt,
  };
  const liveLists = [gguf, unet, ckpt].filter(Array.isArray);
  const anyLive = liveLists.length > 0;
  const allLive = liveLists.flat();
  const templates = getTemplates();

  return (catalog.families || []).map((f) => {
    let availList = null;
    if (Array.isArray(byLoader[f.loader])) availList = byLoader[f.loader];
    else if (anyLive) availList = allLive;
    else availList = null;

    const models = (Array.isArray(f.models) ? f.models : [])
      .filter((m) => typeof m === "string" && m)
      .map((name) => ({
        name,
        available: availList ? listHasName(availList, name) : null,
      }));
    const available = availList ? models.some((m) => m.available === true) : null;
    return {
      id: f.id,
      label: typeof f.label === "string" && f.label ? f.label : f.id,
      loader: typeof f.loader === "string" ? f.loader : null,
      models,
      clip: typeof f.clip === "string" ? f.clip : null,
      clipType: typeof f.clipType === "string" ? f.clipType : null,
      vae: typeof f.vae === "string" ? f.vae : null,
      negative: f.negative === true,
      available,
      templates: templates
        .filter((t) => t.family === f.id)
        .map((t) => ({
          id: t.id,
          label: t.label,
          negativeSupport: t.negativeSupport,
          defaults: t.defaults,
        })),
    };
  });
}

/**
 * 创建画布模型清单服务。
 *
 * @param {object} [opts]
 * @param {string} [opts.pluginDir]  插件根目录（默认按 import.meta.url 推出来，不依赖 cwd）
 * @param {string} [opts.stateDir]   运行态目录（磁盘缓存 / 用户 catalog 覆盖；缺省则不用磁盘缓存）
 * @param {() => string} [opts.getComfyUrl] ComfyUI 基地址（实时读，热改配置后跟着变）
 * @param {() => Promise<string>} [opts.ensureComfyUrl] 探活/触发宿主的端口自动发现后再返回基地址
 * @param {Function} [opts.fetchImpl] 注入 fetch（测试用，默认 globalThis.fetch）
 * @param {{warn?: Function}} [opts.logger]
 * @returns {{ getCatalog: () => object, getObjectInfo: (o?:{refresh?:boolean}) => Promise<object>, getModels: (o?:{refresh?:boolean}) => Promise<object>, dispose: () => void }}
 */
export function createCanvasModels({ pluginDir, stateDir, getComfyUrl, ensureComfyUrl, fetchImpl, logger } = {}) {
  const baseDir = typeof pluginDir === "string" && pluginDir ? pluginDir : DEFAULT_PLUGIN_DIR;
  const stateRoot = typeof stateDir === "string" && stateDir ? stateDir : "";
  const warn = (msg) => {
    try {
      if (typeof logger?.warn === "function") logger.warn(msg);
    } catch { /* logger 自己坏了也不影响主流程 */ }
  };

  // ── catalog（同步读盘；懒加载 + 缓存，dispose 可清） ──
  let catalogCache = null;

  const readCatalogFile = (file, tag) => {
    try {
      if (!file || !existsSync(file)) return null;
      const raw = readFileSync(file, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        warn(`canvas catalog（${tag}）不是对象：${file}`);
        return null;
      }
      return parsed;
    } catch (e) {
      warn(`canvas catalog（${tag}）读取失败：${file}：${e?.message || e}`);
      return null;
    }
  };

  const loadCatalog = () => {
    // 1) stateDir 覆盖（整份替换）
    if (stateRoot) {
      const overrideFile = join(stateRoot, "canvas-catalog.json");
      const override = readCatalogFile(overrideFile, "stateDir 覆盖");
      if (override) return normalizeCatalog(override);
    }
    // 2) 随包种子
    const seedFile = join(baseDir, "data", "canvas-catalog.json");
    const seed = readCatalogFile(seedFile, "随包种子");
    if (seed) return normalizeCatalog(seed);
    warn(`canvas catalog 缺失或不可解析，退化为空目录：${seedFile}`);
    return emptyCatalog();
  };

  // ── 节点 / LoRA 中文简介（随包 data/canvas-descriptions.json，stateDir 可覆盖） ──
  let descCache = null;

  const loadDescriptions = () => {
    if (descCache) return descCache;
    const files = [];
    if (stateRoot) files.push(join(stateRoot, "canvas-descriptions.json"));
    files.push(join(baseDir, "data", "canvas-descriptions.json"));
    for (const file of files) {
      try {
        if (!existsSync(file)) continue;
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const plain = (v) => !!v && typeof v === "object" && !Array.isArray(v);
        descCache = {
          nodes: plain(parsed.nodes) ? parsed.nodes : {},
          loras: plain(parsed.loras) ? parsed.loras : {},
          categories: plain(parsed.categories) ? parsed.categories : {},
        };
        return descCache;
      } catch (e) {
        warn(`canvas descriptions 读取失败：${file}：${e?.message || e}`);
      }
    }
    descCache = { nodes: {}, loras: {}, categories: {} };
    return descCache;
  };

  /** 按文件名（大小写不敏感）查 LoRA 简介；没有返回 ""。 */
  const loraDescOf = (file) => {
    if (typeof file !== "string" || !file) return "";
    const map = loadDescriptions().loras;
    if (typeof map[file] === "string") return map[file];
    const lower = file.toLowerCase();
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === lower && typeof v === "string") return v;
    }
    return "";
  };

  /** 同步返回 catalog（版本字段是 version）。调用方不应修改返回值。 */
  const getCatalog = () => {
    if (!catalogCache) catalogCache = loadCatalog();
    return catalogCache;
  };

  // ── object_info：内存 TTL + in-flight 去重 + 磁盘快照 ──
  let memCache = null; // { objectInfo, fetchedAt: ISO, fetchedAtMs: number }
  let inflight = null; // Promise<result>

  const comfyBaseUrl = () => {
    let u = "";
    try {
      u = typeof getComfyUrl === "function" ? getComfyUrl() : getComfyUrl;
    } catch { u = ""; }
    const s = typeof u === "string" && u.trim() ? u.trim() : "http://127.0.0.1:8188";
    return s.replace(/\/+$/, "");
  };

  /**
   * 真正发请求前先让宿主探活一次：宿主的 comfyAlive() 会把「配置地址不通」的
   * 情况交给端口自动发现，找到就改运行时地址。这样画布和旧画板看的是同一个 ComfyUI。
   * ensureComfyUrl 缺失（单测/旧调用方）时退回直接读地址，行为不变。
   */
  const resolveBase = async () => {
    if (typeof ensureComfyUrl !== "function") return comfyBaseUrl();
    try {
      const v = await ensureComfyUrl();
      if (typeof v === "string" && v.trim()) return v.trim().replace(/\/+$/, "");
    } catch { /* 探活失败：用当前地址照常发请求，由请求本身报错 */ }
    return comfyBaseUrl();
  };

  const cacheFile = () => (stateRoot ? join(stateRoot, OBJECT_INFO_CACHE_FILE) : "");

  const readDiskCache = () => {
    try {
      const file = cacheFile();
      if (!file || !existsSync(file)) return null;
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || !parsed.objectInfo || typeof parsed.objectInfo !== "object") return null;
      return {
        objectInfo: parsed.objectInfo,
        fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : null,
      };
    } catch {
      return null;
    }
  };

  const writeDiskCache = async (objectInfo, fetchedAt) => {
    const file = cacheFile();
    if (!file) return;
    let tmp = "";
    try {
      mkdirSync(stateRoot, { recursive: true });
      tmp = join(stateRoot, `.canvas-object-info.${randomUUID()}.tmp`);
      await writeFile(tmp, JSON.stringify({ fetchedAt, objectInfo }), "utf8");
      await rename(tmp, file);
      tmp = "";
    } catch (e) {
      if (tmp) {
        try { await unlink(tmp); } catch { /* 忽略清理失败 */ }
      }
      warn(`写入 object_info 缓存失败：${e?.message || e}`);
    }
  };

  /** 真去拉一次 /object_info；返回 { objectInfo } 或 { error }，绝不 throw。 */
  const fetchOnce = async () => {
    const url = `${await resolveBase()}/object_info`;
    let f = null;
    if (typeof fetchImpl === "function") f = fetchImpl;
    else if (typeof globalThis.fetch === "function") f = globalThis.fetch;
    if (!f) return { error: "当前运行时没有可用的 fetch" };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(); } catch { /* 忽略 */ }
    }, OBJECT_INFO_TIMEOUT_MS);
    try {
      const res = await f(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res || typeof res !== "object") return { error: "object_info 响应为空" };
      if (typeof res.ok === "boolean" && !res.ok) return { error: `HTTP ${res.status ?? "?"}` };
      let body;
      if (typeof res.json === "function") body = await res.json();
      else if (res.objectInfo && typeof res.objectInfo === "object") body = res.objectInfo;
      else body = res;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { error: "object_info 响应不是对象" };
      }
      return { objectInfo: body };
    } catch (e) {
      const aborted =
        controller.signal.aborted ||
        e?.name === "AbortError" ||
        /abort/i.test(String(e?.message || ""));
      return { error: aborted ? `请求超时（${OBJECT_INFO_TIMEOUT_MS}ms）` : `请求失败：${e?.message || e}` };
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * 获取 /object_info。永不 throw。
   * @param {{refresh?: boolean}} [opts]
   * @returns {Promise<{ok: boolean, objectInfo?: object, source: "live"|"cache"|"none", fetchedAt: string|null, offline: boolean, error?: string}>}
   */
  const getObjectInfo = async ({ refresh = false } = {}) => {
    const now = Date.now();
    if (!refresh && memCache && now - memCache.fetchedAtMs < OBJECT_INFO_TTL_MS) {
      return {
        ok: true,
        objectInfo: memCache.objectInfo,
        source: "cache",
        fetchedAt: memCache.fetchedAt,
        offline: false,
      };
    }
    if (inflight) return inflight;

    const run = (async () => {
      const r = await fetchOnce();
      if (r.objectInfo) {
        const fetchedAt = new Date().toISOString();
        memCache = { objectInfo: r.objectInfo, fetchedAt, fetchedAtMs: Date.now() };
        await writeDiskCache(r.objectInfo, fetchedAt);
        return { ok: true, objectInfo: r.objectInfo, source: "live", fetchedAt, offline: false };
      }
      const error = r.error || "获取 object_info 失败";
      // 失败降级：内存旧值 → 磁盘缓存 → 无
      if (memCache) {
        // 旧值仍带着上次成功的时间戳；标记为过期，让下一次调用重新探活
        // （否则一次失败后的 30s 内 TTL 命中会误报 offline:false）。
        memCache.fetchedAtMs = 0;
        return {
          ok: false,
          objectInfo: memCache.objectInfo,
          source: "cache",
          fetchedAt: memCache.fetchedAt,
          offline: true,
          error,
        };
      }
      const disk = readDiskCache();
      if (disk) {
        const ms = Date.parse(disk.fetchedAt || "") || 0;
        memCache = { objectInfo: disk.objectInfo, fetchedAt: disk.fetchedAt, fetchedAtMs: ms };
        return {
          ok: false,
          objectInfo: disk.objectInfo,
          source: "cache",
          fetchedAt: disk.fetchedAt,
          offline: true,
          error,
        };
      }
      return { ok: false, source: "none", fetchedAt: null, offline: true, error };
    })();

    const wrapped = run.finally(() => {
      if (inflight === wrapped) inflight = null;
    });
    inflight = wrapped;
    return wrapped;
  };

  /**
   * 合并 catalog + object_info，返回前端用的模型清单。永不 throw（离线返回 seed 结构）。
   * @param {{refresh?: boolean}} [opts]
   * @returns {Promise<{ok: true, source: "live"|"cache"|"seed", fetchedAt: string|null, offline: boolean, catalogVersion: number, families: object[], loras: object[], samplers: string[], schedulers: string[]}>}
   */
  const getModels = async ({ refresh = false } = {}) => {
    const catalog = getCatalog();
    const oiRes = await getObjectInfo({ refresh });
    const oi =
      oiRes && oiRes.objectInfo && typeof oiRes.objectInfo === "object" ? oiRes.objectInfo : null;

    let source = "seed";
    if (oi) source = oiRes.source === "live" ? "live" : "cache";
    const offline = oi ? Boolean(oiRes.offline) : true;
    const fetchedAt = oi ? oiRes.fetchedAt ?? null : null;

    const families = buildFamilies(catalog, oi);

    const byFile = buildLoraIndex(catalog);
    let oiLoras = null;
    if (oi) {
      oiLoras = optionList(oi, "LoraLoaderModelOnly", "lora_name");
      if (!oiLoras) oiLoras = optionList(oi, "LoraLoader", "lora_name");
    }
    // 有 object_info 的 lora_name 列表就以它为权威；节点缺失（或离线）时退回 catalog 清单
    const loras = oiLoras ? liveLoras(oiLoras, byFile) : seedLoras(catalog, byFile);
    // 把随包中文简介挂到每个 LoRA 项上（前端在 LoRA 列表/快捷卡片里显示）。
    for (const item of loras) {
      if (!item || typeof item !== "object" || item.desc) continue;
      const desc = loraDescOf(item.file);
      if (desc) item.desc = desc;
    }

    const samplersLive = oi ? optionList(oi, "KSampler", "sampler_name") : null;
    const schedulersLive = oi ? optionList(oi, "KSampler", "scheduler") : null;
    const samplers = samplersLive
      ? samplersLive.slice()
      : (catalog.samplersFallback || []).slice();
    const schedulers = schedulersLive
      ? schedulersLive.slice()
      : (catalog.schedulersFallback || []).slice();

    return {
      ok: true,
      source,
      fetchedAt,
      offline,
      catalogVersion: catalog.version,
      families,
      loras,
      samplers,
      schedulers,
      nodeDescriptions: loadDescriptions().nodes,
      nodeCategories: loadDescriptions().categories,
    };
  };

  /** 节点 / LoRA 中文简介（boot 等同步读取用）。 */
  const getDescriptions = () => loadDescriptions();

  /** 释放缓存引用（下次 getCatalog 会重新读盘）。 */
  const dispose = () => {
    catalogCache = null;
    memCache = null;
    inflight = null;
    descCache = null;
  };

  return { getCatalog, getObjectInfo, getModels, getDescriptions, dispose };
}
