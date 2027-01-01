/**
 * dsh-prompt-board · 画布路由（Host 侧）
 *
 * 注册 /prompt-board/canvas/* 路由，供画布前端（以及 agent 通道）调用。
 * 旧画板路由（/prompt-board/run、/live、/job、/cancel 等）零改动——
 * 本服务只追加画布路由，并复用旧 index.js 传入的 helper 函数
 * （sendJson / fail / replyBodyError / readJsonBody / sameOriginAllowed /
 *   comfyUrl / comfyAlive / readJsonFile / getComfyBaseUrl）。
 *
 * 错误响应统一带稳定 code（前端按 code 选文案），任何失败都不让请求悬挂。
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { createCanvasModels } from "./canvas-models.js";
import { buildQuickPrompt, TEMPLATES, getTemplates } from "./canvas-templates.js";
import { analyzeWorkflow, classifyKind, extractApiPrompt, planWorkflowRun } from "./canvas-quick-wf.js";
import { uiToApi } from "./canvas-uiapi.js";
import { createCanvasQueue } from "./canvas-queue.js";

const MAX_RUN_BODY = 8 * 1024 * 1024;

/** buildQuickPrompt 抛出的模板错误 code → HTTP 状态码（其余带 code 的模板错误按 400）。 */
const TEMPLATE_ERROR_STATUS = {
  missing_canvas_state: 400,
  bad_state: 400,
  invalid_state: 400,
  unknown_template: 400,
  unknown_family: 400,
  unknown_base_model: 400,
  unknown_model: 400,
  unknown_lora: 400,
  lora_not_found: 400,
  invalid_loras: 400,
  queue_full: 429,
};

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function str(v) {
  return v === undefined || v === null ? "" : String(v);
}

export function createCanvasService({ rawConfig, stateDir, pluginDir, helper, logger } = {}) {
  const h = helper || {};
  const config = isObj(rawConfig) ? rawConfig : {};

  /** 宿主注入的画布上下文（env-probe 参数 + 工作流目录白名单）；缺注入时降级为空。 */
  function canvasContext() {
    if (typeof h.getCanvasContext !== "function") return {};
    try {
      const ctx = h.getCanvasContext();
      return isObj(ctx) ? ctx : {};
    } catch {
      return {};
    }
  }

  /**
   * 工作流条目 path 的安全解析：realpath 解析符号链接后，必须落在配置的工作流
   * 目录白名单内，挡住 .. 与 symlink/junction 逃逸。目录没配时保守拒绝（fail closed），
   * 避免把索引文件变成任意本地文件读取的入口。
   * 返回 { ok:true, path } 或 { ok:false, code:"workflow_file_missing"|"workflow_path_forbidden" }。
   */
  async function resolveWorkflowPath(filePath) {
    let targetReal;
    try {
      targetReal = await realpath(resolve(filePath));
    } catch {
      return { ok: false, code: "workflow_file_missing" };
    }
    const dirs = canvasContext().workflowDirs;
    if (!Array.isArray(dirs) || !dirs.length) return { ok: false, code: "workflow_path_forbidden" };
    for (const d of dirs) {
      if (typeof d !== "string" || !d.trim()) continue;
      let rootReal;
      try { rootReal = await realpath(resolve(d.trim())); } catch { continue; }
      const rel = relative(rootReal, targetReal);
      if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        return { ok: true, path: targetReal };
      }
    }
    return { ok: false, code: "workflow_path_forbidden" };
  }

  function logWarn(msg) {
    try {
      if (logger && typeof logger.warn === "function") logger.warn(`[canvas-routes] ${msg}`);
      else if (typeof logger === "function") logger(`[canvas-routes] ${msg}`);
      else if (logger && typeof logger.info === "function") logger.info(`[canvas-routes] ${msg}`);
    } catch {
      /* 日志失败不影响路由 */
    }
  }

  // ── 配置 ──────────────────────────────────────────────────────────────────
  function resolveBurst() {
    const raw = config.maxAgentBurst;
    if (raw !== undefined && raw !== null && raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    const envRaw = process.env.PROMPT_BOARD_MAX_AGENT_BURST;
    if (envRaw !== undefined && envRaw !== null && String(envRaw).trim() !== "") {
      const n = Number(envRaw);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return 3;
  }
  const maxAgentBurst = resolveBurst();

  // ── ComfyUI 基地址（无尾斜杠） ─────────────────────────────────────────────
  function comfyBase() {
    if (typeof h.getComfyBaseUrl === "function") {
      try {
        const v = String(h.getComfyBaseUrl() || "").trim();
        if (v) return v.replace(/\/+$/, "");
      } catch {
        /* 退回 comfyUrl 反推 */
      }
    }
    try {
      const v = String(h.comfyUrl("/") || "").trim();
      if (v) return v.replace(/\/+$/, "");
    } catch {
      /* 用默认值兜底 */
    }
    return "http://127.0.0.1:8188";
  }

  /**
   * 探活并（必要时）触发宿主的端口自动发现，再返回基地址。
   *
   * 为什么画布要主动调一次：旧插件的 comfyAlive() 在「配置地址不通」时会自动扫本机
   * 监听端口找到真正的 ComfyUI，并把运行时 CFG.comfyUrl 改过去（不写回配置）。
   * 画布如果只读 CFG.comfyUrl，用户把 ComfyUI 换到 8189 后画布会一直显示离线，
   * 而旧画板却正常——同一个插件里两套行为不一致是最难解释的 bug。
   * 这里只借宿主的发现能力，画布自己不实现端口扫描。
   */
  let lastEnsureAt = 0;
  /** env-probe 结果的 30 秒缓存（避免每次刷新页面都打一次 /system_stats）。 */
  let envCache = null;
  async function ensureComfyBase(force = false) {
    const now = Date.now();
    // 宿主 comfyAlive 自带 3 秒缓存，这里再加一层薄缓存，避免一次 /run 里打两遍。
    if (!force && now - lastEnsureAt < 2000) return comfyBase();
    lastEnsureAt = now;
    if (typeof h.comfyAlive === "function") {
      try {
        await h.comfyAlive();
      } catch {
        /* 探活失败不影响后续：调用方会按真实请求结果报 comfy_offline */
      }
    }
    return comfyBase();
  }

  // ── 模型服务 / 队列（构造时初始化；init 异步发起，不阻塞路由注册） ──────────
  let models = null;
  let modelsInitError = "";
  // 节点库 / 模型清单 / 队列都走 ensureComfyBase：宿主发现到新端口后这里自动跟上。
  try {
    models = createCanvasModels({
      pluginDir,
      stateDir,
      getComfyUrl: () => comfyBase(),
      ensureComfyUrl: ensureComfyBase,
    });
  } catch (e) {
    modelsInitError = String((e && e.message) || e);
    logWarn(`canvas-models 初始化失败：${modelsInitError}`);
  }

  const queue = createCanvasQueue({
    stateFile: stateDir ? join(stateDir, "canvas-queue.json") : "",
    getComfyUrl: () => comfyBase(),
    maxAgentBurst,
    logger,
  });

  // 队列初始化失败不能挡住路由注册；init 内部已 try/catch，这里再兜一层。
  try {
    Promise.resolve(queue.init()).catch((e) => logWarn(`画布队列初始化失败：${String((e && e.message) || e)}`));
  } catch (e) {
    logWarn(`画布队列初始化失败：${String((e && e.message) || e)}`);
  }

  // ── 工作流索引 ────────────────────────────────────────────────────────────
  function normalizeWorkflowList(doc) {
    if (Array.isArray(doc)) return doc;
    if (isObj(doc) && Array.isArray(doc.workflows)) return doc.workflows;
    return null;
  }

  async function loadWorkflowList() {
    let list = null;
    if (stateDir) {
      try {
        const doc = await h.readJsonFile(join(stateDir, "workflows.json"), null);
        list = normalizeWorkflowList(doc);
      } catch {
        list = null;
      }
    }
    if (!list) {
      try {
        const doc = await h.readJsonFile(join(pluginDir || ".", "data", "workflows.json"), null);
        list = normalizeWorkflowList(doc);
      } catch {
        list = null;
      }
    }
    return Array.isArray(list) ? list : [];
  }

  // ── workflow-meta（中文 label / notes / needsRef；旧画板体检数据） ──────────
  function normalizeMetaList(doc) {
    if (Array.isArray(doc)) return doc;
    if (isObj(doc) && Array.isArray(doc.items)) return doc.items;
    return null;
  }

  async function loadWorkflowMetaList() {
    let list = null;
    if (stateDir) {
      try {
        list = normalizeMetaList(await h.readJsonFile(join(stateDir, "workflow-meta.json"), null));
      } catch {
        list = null;
      }
    }
    if (!list) {
      try {
        list = normalizeMetaList(await h.readJsonFile(join(pluginDir || ".", "data", "workflow-meta.json"), null));
      } catch {
        list = null;
      }
    }
    return Array.isArray(list) ? list : [];
  }

  function metaForEntry(entry, metaList) {
    if (!isObj(entry) || !Array.isArray(metaList) || !metaList.length) return null;
    const id = str(entry.id).trim();
    const name = str(entry.name).trim();
    if (id) {
      const hit = metaList.find((m) => isObj(m) && str(m.id).trim() === id);
      if (hit) return hit;
    }
    if (name) {
      const hit = metaList.find((m) => isObj(m) && str(m.name).trim() === name);
      if (hit) return hit;
    }
    if (id && name) {
      const key = `${id}::${name}`;
      const hit = metaList.find((m) => isObj(m) && str(m.key).trim() === key);
      if (hit) return hit;
    }
    return null;
  }

  function workflowSummary(w, meta) {
    let warnings = [];
    if (Array.isArray(w && w.warnings)) {
      warnings = w.warnings.slice(0, 5).map((x) => {
        if (x && typeof x === "object") return String(x.message || JSON.stringify(x));
        return String(x);
      });
    }
    const id = str(w && w.id);
    const name = str(w && w.name) || id;
    const m = isObj(meta) ? meta : null;
    const label = (m && str(m.label).trim()) || name;
    return {
      id,
      name,
      format: w && typeof w.format === "string" ? w.format : "",
      baseModel: str(w && w.baseModel),
      disabled: !!(w && w.disabled === true),
      exists: !(w && w.exists === false),
      warnings,
      label,
      kind: classifyKind(w || {}, m),
      needsRef: !!(m && m.needsRef === true),
    };
  }

  // ── catalogVersion（boot 用） ─────────────────────────────────────────────
  function catalogVersionOf(cat) {
    if (!isObj(cat)) return "";
    const candidates = [
      cat.version,
      cat.catalogVersion,
      cat.catalog_version,
      cat.rev,
      cat.revision,
      isObj(cat.meta) ? cat.meta.version : undefined,
      isObj(cat.meta) ? cat.meta.catalogVersion : undefined,
    ];
    for (const v of candidates) {
      if (v !== undefined && v !== null && String(v).trim() !== "") return String(v);
    }
    return "";
  }

  async function catalogVersionFromDisk() {
    const paths = [];
    if (stateDir) paths.push(join(stateDir, "canvas-catalog.json"));
    if (pluginDir) paths.push(join(pluginDir, "data", "canvas-catalog.json"));
    for (const p of paths) {
      try {
        const doc = await h.readJsonFile(p, null);
        const v = catalogVersionOf(doc);
        if (v) return v;
      } catch {
        /* 换下一个候选 */
      }
    }
    return "";
  }

  // ── 请求工具 ──────────────────────────────────────────────────────────────
  function queryOf(req) {
    try {
      return new URL((req && req.url) || "/", "http://localhost").searchParams;
    } catch {
      return new URLSearchParams();
    }
  }

  async function readBody(req, res, limit) {
    try {
      const body = limit === undefined ? await h.readJsonBody(req) : await h.readJsonBody(req, limit);
      return { ok: true, body };
    } catch (e) {
      try { h.replyBodyError(res, e); } catch { /* 已回包 */ }
      return { ok: false };
    }
  }

  // ── 路由 handler ──────────────────────────────────────────────────────────
  async function handleBoot(req, res) {
    let comfy = null;
    let comfyOk = false;
    try {
      comfy = await h.comfyAlive();
      comfyOk = !!(comfy && comfy.ok);
    } catch (e) {
      comfy = { ok: false, url: comfyBase(), error: String((e && e.message) || e) };
      comfyOk = false;
    }
    let catalogVersion = "";
    try {
      if (models && typeof models.getCatalog === "function") {
        catalogVersion = catalogVersionOf(models.getCatalog());
      }
    } catch {
      catalogVersion = "";
    }
    if (!catalogVersion) catalogVersion = await catalogVersionFromDisk();
    let templates = [];
    try {
      templates = typeof getTemplates === "function" ? getTemplates() : (Array.isArray(TEMPLATES) ? TEMPLATES : []);
    } catch (e) {
      logWarn(`读取模板清单失败：${String((e && e.message) || e)}`);
      templates = [];
    }
    // 节点中文简介（data/canvas-descriptions.json；前端在全功能节点卡片上显示）。
    let nodeDescriptions = {};
    let nodeCategories = {};
    try {
      if (models && typeof models.getDescriptions === "function") {
        const desc = models.getDescriptions();
        nodeDescriptions = desc.nodes || {};
        nodeCategories = desc.categories || {};
      }
    } catch {
      nodeDescriptions = {};
      nodeCategories = {};
    }
    // 复用旧插件的 env-probe：ComfyUI 版本 / 显存 / 各模型目录是否存在。
    // 拿不到就留空，前端据此显示「环境信息不可用」，不影响画布本身。
    // skipModels:true —— 模型清单画布自己有 /canvas/models（带 LoRA 家族归属），
    // 这里只要 ComfyUI 本身与目录是否就位，没必要重复扫一遍几千个文件。
    // 30 秒缓存：probeEnvironment 会打一次 /system_stats（600ms 超时），
    // 页面反复刷新时不该每次都等它。
    let env = null;
    const nowMs = Date.now();
    if (envCache && nowMs - envCache.at < 30000) {
      env = envCache.value;
    } else if (typeof h.probeEnvironment === "function") {
      // 复用宿主 /env 路由的同一套参数（index.js:2040-2053）。以前这里只传
      // comfyUrl + skipModels，env-probe 把空 workflowIndex 当成「真没有工作流」，
      // 每次开画布都误报 no_workflows；hasWorkflowMeta 恒为 undefined 又让
      // 「跑 build-workflow-meta.mjs 补体检数据」的提示永远不出现。
      const ctx = canvasContext();
      const wfList = await loadWorkflowList();
      let hasWorkflowMeta = false;
      if (stateDir) {
        try {
          const doc = await h.readJsonFile(join(stateDir, "workflow-meta.json"), { items: [] });
          hasWorkflowMeta = !!(doc && Array.isArray(doc.items) && doc.items.length > 0);
        } catch {
          hasWorkflowMeta = false;
        }
      }
      try {
        env = await h.probeEnvironment({
          comfyUrl: comfyBase(),
          comfyInputDir: ctx.comfyInputDir,
          workflowDirs: ctx.workflowDirs,
          rootCandidates: ctx.rootCandidates,
          workflowIndex: { workflows: wfList },
          skipModels: true,
          hasWorkflowMeta,
        });
        envCache = { at: Date.now(), value: env };
      } catch (e) {
        logWarn(`环境探测失败（不影响画布）：${String((e && e.message) || e)}`);
        env = null;
      }
    }
    // NSFW 模型检测：与旧画板 /boot、/env 同一判据（env-probe）。
    // 快捷画布的负向框「含 NSFW」按钮与词库里的敏感词靠它门控。
    let nsfw = null;
    try {
      if (typeof h.probeNsfwCapability === "function") {
        const nctx = canvasContext();
        nsfw = await h.probeNsfwCapability({
          comfyInputDir: nctx.comfyInputDir,
          workflowDirs: nctx.workflowDirs,
          rootCandidates: nctx.rootCandidates,
        });
      }
    } catch (e) {
      logWarn(`NSFW 模型检测失败（不会禁用敏感词）：${String((e && e.message) || e)}`);
      nsfw = { available: null, unknown: true, evidence: [], reason: String((e && e.message) || e) };
    }
    h.sendJson(res, 200, {
      ok: true,
      comfyUrl: comfyBase(),
      comfyOk,
      comfy: comfy || { ok: false },
      catalogVersion,
      templates: Array.isArray(templates) ? templates : [],
      nodeDescriptions,
      nodeCategories,
      env: env || null,
      nsfw,
      queue: queue.snapshot(),
    });
  }

  async function handleModels(req, res, query) {
    if (!models || typeof models.getModels !== "function") {
      return h.fail(res, 500, "models_failed", modelsInitError || "模型服务不可用");
    }
    let result;
    try {
      result = await models.getModels({ refresh: query.get("refresh") === "1" });
    } catch (e) {
      return h.fail(res, 500, "models_failed", `读取模型清单失败：${String((e && e.message) || e)}`);
    }
    if (!isObj(result)) return h.fail(res, 500, "models_failed", "模型清单返回格式异常");
    return h.sendJson(res, 200, { ok: true, ...result });
  }

  async function handleObjectInfo(req, res, query) {
    if (!models || typeof models.getObjectInfo !== "function") {
      return h.fail(res, 500, "object_info_failed", modelsInitError || "模型服务不可用");
    }
    let result;
    try {
      result = await models.getObjectInfo({ refresh: query.get("refresh") === "1" });
    } catch (e) {
      return h.fail(res, 500, "object_info_failed", `读取节点库失败：${String((e && e.message) || e)}`);
    }
    const objectInfo = isObj(result) && isObj(result.objectInfo) ? result.objectInfo : null;
    const okFlag = isObj(result)
      ? (result.ok === undefined ? !!objectInfo : !!result.ok)
      : false;
    if (!okFlag) {
      if (objectInfo && Object.keys(objectInfo).length) {
        // 离线但有旧缓存：200 + offline:true
        return h.sendJson(res, 200, { ...result, ok: true, offline: true, objectInfo });
      }
      const errMsg = (isObj(result) && result.error) || "ComfyUI 未连接，拿不到节点库";
      return h.fail(res, 503, "comfy_offline", String(errMsg));
    }
    return h.sendJson(res, 200, { ...result, ok: true, objectInfo: objectInfo || {} });
  }

  async function handleWorkflows(req, res) {
    // 复用旧插件的实时扫描器：用户刚往工作流目录里丢了新文件时，
    // 催 SYNCER 重扫一遍比等文件监听事件更快（且不重复实现扫描逻辑）。
    // 失败不报错——磁盘上那份 workflows.json 仍是可用的旧快照。
    if (typeof h.rescanWorkflows === "function") {
      try {
        await h.rescanWorkflows();
      } catch {
        /* 扫描失败：照常返回现有索引 */
      }
    }
    const list = await loadWorkflowList();
    const metaList = await loadWorkflowMetaList();
    return h.sendJson(res, 200, {
      ok: true,
      workflows: list.filter((w) => isObj(w)).map((w) => workflowSummary(w, metaForEntry(w, metaList))),
    });
  }

  /**
   * 空白画布的一键启动工作流：按底模家族生成一份可直接运行的 API prompt。
   *
   * 复用 buildQuickPrompt（与快捷画布同一套模板接线，AI 不参与排版）。
   * 前端拿到 api 后走 canvasApiToGraph 转成可见节点图，再点顶栏「运行」即可。
   * 查询参数：family（底模家族 id）、prompt（可选正向提示词）。
   */
  async function handleStarter(req, res, query) {
    const catalog = models && typeof models.getCatalog === "function" ? models.getCatalog() : {};
    const families = Array.isArray(catalog.families) ? catalog.families.filter((f) => isObj(f) && typeof f.id === "string") : [];
    if (!families.length) {
      return h.fail(res, 500, "starter_unavailable", "没有可用的底模家族（catalog 缺失或为空）");
    }
    const wantFamily = String(query.get("family") || "").trim();
    // 默认优先 krea2（出图最快），否则取第一个家族。
    const chosen = wantFamily
      ? families.find((f) => f.id === wantFamily)
      : (families.find((f) => f.id === "krea2") || families[0]);
    if (!chosen) {
      return h.fail(res, 404, "unknown_family", `未知的底模家族：${wantFamily}`, { family: wantFamily });
    }
    const family = chosen.id;
    const model = Array.isArray(chosen.models) && chosen.models.length ? String(chosen.models[0]) : "";
    const promptIn = String(query.get("prompt") || "").trim();
    const tpl = (Array.isArray(TEMPLATES) ? TEMPLATES : []).find((t) => t && t.family === family && t.id === `${family}/t2i`);
    const state = {
      family,
      templateId: `${family}/t2i`,
      prompt: {
        positive: promptIn || "1girl, close-up portrait, natural light, soft smile, detailed skin, photorealistic",
        negative: "",
      },
      base: { family, model },
      loras: [],
      output: { prefix: "pbx_starter" },
    };
    let out;
    try {
      out = buildQuickPrompt(state, catalog);
    } catch (e) {
      const code = e && typeof e.code === "string" && e.code ? e.code : "template_failed";
      const status = TEMPLATE_ERROR_STATUS[code] || 400;
      return h.fail(res, status, code, String((e && e.message) || e));
    }
    if (!isObj(out.api) || !Object.keys(out.api).length) {
      return h.fail(res, 500, "starter_unavailable", "启动工作流模板没有生成可提交的节点");
    }
    return h.sendJson(res, 200, {
      ok: true,
      family,
      templateId: out.templateId,
      label: tpl && tpl.label ? tpl.label : `${family} · 文生图`,
      api: out.api,
      warnings: Array.isArray(out.warnings) ? out.warnings.map((x) => String(x)) : [],
    });
  }

  async function handleWorkflow(req, res, query) {
    const id = String(query.get("id") || "").trim();
    if (!id) return h.fail(res, 400, "missing_workflow_id", "缺 workflow id");
    const list = await loadWorkflowList();
    const entry = list.find((w) => isObj(w) && str(w.id).trim() === id);
    if (!entry) return h.fail(res, 404, "workflow_not_found", `找不到工作流：${id}`, { id });
    const filePath = typeof entry.path === "string" ? entry.path.trim() : "";
    if (!filePath) return h.fail(res, 404, "workflow_file_missing", `工作流条目没有 path：${id}`, { id });
    // 安全边界：索引里的 path 不能直接读。realpath 后必须落在配置的
    // workflowDirs 白名单内，挡 .. 与符号链接逃逸（见 check-canvas-routes.mjs）。
    const resolved = await resolveWorkflowPath(filePath);
    if (!resolved.ok) {
      if (resolved.code === "workflow_file_missing") {
        return h.fail(res, 404, "workflow_file_missing", "工作流文件读取失败：文件不存在或不可读", { id, path: filePath });
      }
      return h.fail(res, 403, "workflow_path_forbidden", `工作流路径不在允许的目录内：${id}`, { id, path: filePath });
    }
    let data;
    let fileMtime = 0;
    try {
      const st = await stat(resolved.path);
      fileMtime = Math.round(Number(st && st.mtimeMs) || 0);
      data = JSON.parse(await readFile(resolved.path, "utf8"));
    } catch (e) {
      return h.fail(res, 404, "workflow_file_missing", `工作流文件读取失败：${String((e && e.message) || e)}`, { id, path: filePath });
    }
    return h.sendJson(res, 200, {
      ok: true,
      workflow: {
        id: str(entry.id) || id,
        name: str(entry.name) || str(entry.id) || id,
        format: typeof entry.format === "string" ? entry.format : "",
        data,
        fileMtime,
      },
    });
  }

  /**
   * 快捷画布：一份已存工作流的可编辑能力与当前值。
   * 查询参数：id（工作流 id）。disabled 的工作流也允许查看（只读展示，不拦截）。
   */
  async function handleQuickTemplate(req, res, query) {
    const id = String(query.get("id") || "").trim();
    if (!id) return h.fail(res, 400, "missing_workflow_id", "缺 workflow id");
    const list = await loadWorkflowList();
    const entry = list.find((w) => isObj(w) && str(w.id).trim() === id);
    if (!entry) return h.fail(res, 404, "workflow_not_found", `找不到工作流：${id}`, { id });
    if (entry.format !== "api") {
      return h.fail(res, 400, "workflow_ui_format", "该工作流是 UI 格式，只能进 ComfyUI 界面打开", { id });
    }
    const filePath = typeof entry.path === "string" ? entry.path.trim() : "";
    if (!filePath) {
      return h.fail(res, 404, "workflow_file_missing", `工作流条目没有 path：${id}`, { id });
    }
    // 安全边界与 /canvas/workflow、handleRun 一致：realpath 后必须在白名单内。
    const resolved = await resolveWorkflowPath(filePath);
    if (!resolved.ok) {
      if (resolved.code === "workflow_file_missing") {
        return h.fail(res, 404, "workflow_file_missing", "工作流文件读取失败：文件不存在或不可读", { id, path: filePath });
      }
      return h.fail(res, 403, "workflow_path_forbidden", `工作流路径不在允许的目录内：${id}`, { id, path: filePath });
    }
    let text;
    try {
      text = await readFile(resolved.path, "utf8");
    } catch (e) {
      return h.fail(res, 404, "workflow_file_missing", `工作流文件读取失败：${String((e && e.message) || e)}`, { id, path: filePath });
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      return h.fail(res, 500, "workflow_parse_failed", `工作流 JSON 解析失败：${String((e && e.message) || e)}`, { id, path: filePath });
    }
    const api = extractApiPrompt(raw);
    if (!api || !Object.keys(api).length) {
      return h.fail(res, 400, "empty_graph", "工作流没有可提交的节点", { id });
    }
    const metaList = await loadWorkflowMetaList();
    const metaEntry = metaForEntry(entry, metaList);
    const catalog = models && typeof models.getCatalog === "function" ? models.getCatalog() : null;
    const analysis = analyzeWorkflow({ entry, api, meta: metaEntry, catalog });
    return h.sendJson(res, 200, { ok: true, ...analysis });
  }

  async function handleConvert(req, res) {
    const r = await readBody(req, res);
    if (!r.ok) return;
    const body = r.body;
    if (!isObj(body)) return h.fail(res, 400, "bad_request", "请求体必须是一个 JSON 对象");
    const graph = body.graph;
    if (!isObj(graph)) return h.fail(res, 400, "missing_graph", "缺 graph（必须是对象）");

    let oi = {};
    if (models && typeof models.getObjectInfo === "function") {
      try {
        const oiRes = await models.getObjectInfo();
        oi = isObj(oiRes) && isObj(oiRes.objectInfo) ? oiRes.objectInfo : {};
      } catch {
        oi = {};
      }
    }
    let out;
    try {
      out = uiToApi(graph, oi);
    } catch (e) {
      return h.fail(res, 400, "convert_failed", `画布转换为 API 失败：${String((e && e.message) || e)}`);
    }
    const api = isObj(out) ? out.api : undefined;
    if (!isObj(api)) return h.fail(res, 400, "convert_failed", "转换没有返回 API 工作流");
    const warnings = isObj(out) && Array.isArray(out.warnings) ? out.warnings.map((x) => String(x)) : [];
    return h.sendJson(res, 200, { ok: true, api, warnings });
  }

  async function handleRun(req, res) {
    const r = await readBody(req, res, MAX_RUN_BODY);
    if (!r.ok) return;
    const body = r.body;
    if (!isObj(body)) return h.fail(res, 400, "bad_request", "请求体必须是一个 JSON 对象");

    const source = body.source === undefined || body.source === null || body.source === "" ? "user" : body.source;
    if (source !== "user" && source !== "agent") {
      return h.fail(res, 400, "bad_source", "source 只能是 user 或 agent");
    }

    const hasState = isObj(body.state);
    const hasGraph = isObj(body.graph);
    let mode = body.mode;
    if (mode === undefined || mode === null || mode === "") {
      if (hasState) mode = "quick";
      else if (hasGraph) mode = "full";
      else return h.fail(res, 400, "missing_canvas_state", "缺画布状态（state）或工作流图（graph）");
    } else if (mode !== "quick" && mode !== "full") {
      return h.fail(res, 400, "bad_mode", "mode 只能是 quick 或 full");
    }

    let api;
    let warnings = [];
    let label = "";
    let meta;

    if (mode === "quick") {
      if (!hasState) return h.fail(res, 400, "missing_canvas_state", "快捷模式缺画布状态（state）");
      let state;
      try {
        state = JSON.parse(JSON.stringify(body.state));
      } catch {
        return h.fail(res, 400, "bad_state", "画布状态无法序列化");
      }
      if (!isObj(state)) return h.fail(res, 400, "bad_state", "画布状态格式异常");
      // 输出前缀缺失时补一个唯一前缀，避免多个任务覆盖同一批图
      if (!isObj(state.output)) state.output = {};
      if (typeof state.output.prefix !== "string" || !state.output.prefix.trim()) {
        state.output.prefix = `pbx_${Date.now().toString(36)}${randomUUID().replace(/-/g, "").slice(0, 2)}`;
      }
      const wantedWorkflowId = typeof state.workflowId === "string" ? state.workflowId.trim() : "";
      if (wantedWorkflowId) {
        // ── 快捷画布 · 已存工作流模式 ─────────────────────────────────────
        // 复用旧画板的 patchWorkflow（宿主 helper 注入），旧 /prompt-board/run 行为不变。
        const list = await loadWorkflowList();
        const entry = list.find((w) => isObj(w) && str(w.id).trim() === wantedWorkflowId);
        if (!entry) {
          return h.fail(res, 404, "workflow_not_found", `找不到工作流：${wantedWorkflowId}`, { id: wantedWorkflowId });
        }
        if (entry.format !== "api") {
          return h.fail(res, 400, "workflow_ui_format", "该工作流是 UI 格式，只能进 ComfyUI 界面打开，不能直接提交", { id: wantedWorkflowId });
        }
        if (entry.disabled) {
          return h.fail(res, 400, "workflow_disabled", `工作流已标注失效：${str(entry.name) || wantedWorkflowId}`, { id: wantedWorkflowId });
        }
        const filePath = typeof entry.path === "string" ? entry.path.trim() : "";
        if (!filePath) {
          return h.fail(res, 404, "workflow_file_missing", `工作流条目没有 path：${wantedWorkflowId}`, { id: wantedWorkflowId });
        }
        const resolved = await resolveWorkflowPath(filePath);
        if (!resolved.ok) {
          if (resolved.code === "workflow_file_missing") {
            return h.fail(res, 404, "workflow_file_missing", "工作流文件读取失败：文件不存在或不可读", { id: wantedWorkflowId, path: filePath });
          }
          return h.fail(res, 403, "workflow_path_forbidden", `工作流路径不在允许的目录内：${wantedWorkflowId}`, { id: wantedWorkflowId, path: filePath });
        }
        let text;
        try {
          text = await readFile(resolved.path, "utf8");
        } catch (e) {
          return h.fail(res, 404, "workflow_file_missing", `工作流文件读取失败：${String((e && e.message) || e)}`, { id: wantedWorkflowId, path: filePath });
        }
        let raw;
        try {
          raw = JSON.parse(text);
        } catch (e) {
          return h.fail(res, 500, "workflow_parse_failed", `工作流 JSON 解析失败：${String((e && e.message) || e)}`, { id: wantedWorkflowId, path: filePath });
        }
        const apiGraph = extractApiPrompt(raw);
        if (!apiGraph || !Object.keys(apiGraph).length) {
          return h.fail(res, 400, "empty_graph", "工作流没有可提交的节点", { id: wantedWorkflowId });
        }
        if (typeof h.patchWorkflow !== "function") {
          return h.fail(res, 500, "internal_error", "宿主未提供 patchWorkflow，无法修补已存工作流");
        }
        const catalog = models && typeof models.getCatalog === "function" ? models.getCatalog() : null;
        const metaList = await loadWorkflowMetaList();
        const metaEntry = metaForEntry(entry, metaList);
        const plan = planWorkflowRun({ entry, api: apiGraph, state, meta: metaEntry, catalog });
        let patched;
        try {
          patched = h.patchWorkflow(apiGraph, entry, plan.payload);
        } catch (e) {
          return h.fail(res, 500, "internal_error", `工作流修补失败：${String((e && e.message) || e)}`, { id: wantedWorkflowId });
        }
        api = isObj(patched) && isObj(patched.wf) ? patched.wf : apiGraph;
        const skipped = isObj(patched) && Array.isArray(patched.skipped) ? patched.skipped.map((x) => String(x)) : [];
        warnings = [...skipped, ...plan.warnings];
        const metaLabel = str(metaEntry && metaEntry.label).trim() || str(entry.name) || wantedWorkflowId;
        label = `快捷画布 · ${metaLabel}`;
        meta = { mode: "quick", workflowId: str(entry.id) || wantedWorkflowId };
        if (!isObj(api) || !Object.keys(api).length) {
          return h.fail(res, 400, "empty_graph", "工作流没有可提交的节点", { id: wantedWorkflowId });
        }
      } else {
        let out;
        try {
          const catalog = models && typeof models.getCatalog === "function" ? models.getCatalog() : null;
          out = buildQuickPrompt(state, catalog);
        } catch (e) {
          const code = e && typeof e.code === "string" && e.code ? e.code : "";
          if (!code) return h.fail(res, 500, "template_failed", `模板出错：${String((e && e.message) || e)}`);
          return h.fail(res, TEMPLATE_ERROR_STATUS[code] || 400, code, String((e && e.message) || code));
        }
        api = isObj(out) ? out.api : undefined;
        warnings = isObj(out) && Array.isArray(out.warnings) ? out.warnings.map((x) => String(x)) : [];
        const templateId = str(isObj(out) ? out.templateId : "") || str(state.templateId) || str(state.template);
        const family = str(isObj(out) ? out.family : "") || str(state.family) || str(isObj(state.base) ? state.base.family : "");
        const modelName = str(isObj(state.base) ? state.base.model : "") || str(state.model);
        label = `${family || templateId || "快捷画布"} · ${modelName || templateId || "画布"}`;
        meta = { mode: "quick", templateId, family };
        if (!isObj(api) || !Object.keys(api).length) {
          return h.fail(res, 400, "empty_graph", "模板没有生成可提交的节点");
        }
      }
    } else {
      if (!hasGraph) return h.fail(res, 400, "missing_graph", "全功能模式缺工作流图（graph）");
      let oiRes = null;
      if (models && typeof models.getObjectInfo === "function") {
        try { oiRes = await models.getObjectInfo(); } catch { oiRes = null; }
      }
      const oi = isObj(oiRes) && isObj(oiRes.objectInfo) ? oiRes.objectInfo : {};
      let out;
      try {
        out = uiToApi(body.graph, oi);
      } catch (e) {
        return h.fail(res, 400, "convert_failed", `画布转换为 API 失败：${String((e && e.message) || e)}`);
      }
      api = isObj(out) ? out.api : undefined;
      warnings = isObj(out) && Array.isArray(out.warnings) ? out.warnings.map((x) => String(x)) : [];
      if (!(isObj(oiRes) && oiRes.ok === true)) {
        warnings.push("节点库来自缓存/不可用，转换可能不完整");
      }
      label = "全功能画布";
      meta = { mode: "full" };
      if (!isObj(api) || !Object.keys(api).length) {
        return h.fail(res, 400, "empty_graph", "画布没有可提交的节点");
      }
    }

    const wantedLabel = typeof body.label === "string" ? body.label.trim().slice(0, 200) : "";
    if (wantedLabel) label = wantedLabel;

    // 入队前先让宿主探活一次：ComfyUI 换了端口时，旧插件的自动发现会把运行时
    // 地址切过去；队列的 ticker 随后用同一个地址提交，不会出现「画布说离线、
    // 旧画板能用」的两套行为。
    await ensureComfyBase(true);

    let job;
    try {
      job = await queue.enqueue({ source, label, apiPrompt: api, meta, warnings });
    } catch (e) {
      const code = e && typeof e.code === "string" && e.code ? e.code : "";
      if (code === "queue_full") {
        return h.fail(res, 429, "queue_full", String((e && e.message) || "队列已满，请等待或先取消一些任务"));
      }
      if (code === "bad_source") return h.fail(res, 400, "bad_source", String((e && e.message) || e));
      if (code === "bad_api_prompt") return h.fail(res, 400, "empty_graph", String((e && e.message) || e));
      return h.fail(res, 500, "enqueue_failed", `入队失败：${String((e && e.message) || e)}`);
    }

    return h.sendJson(res, 200, {
      ok: true,
      job: {
        jobId: job.jobId,
        status: job.status,
        position: job.position,
        source: job.source,
        label: job.label,
      },
      warnings,
      queue: queue.snapshot(),
    });
  }

  async function handleQueue(req, res) {
    return h.sendJson(res, 200, { ok: true, ...queue.snapshot() });
  }

  async function handleCancel(req, res) {
    const r = await readBody(req, res);
    if (!r.ok) return;
    const body = r.body;
    const jobId = isObj(body) && typeof body.jobId === "string" ? body.jobId.trim() : "";
    if (!jobId) return h.fail(res, 400, "missing_job_id", "缺 jobId");

    let result;
    try {
      result = await queue.cancel(jobId);
    } catch (e) {
      return h.fail(res, 500, "cancel_failed", `取消失败：${String((e && e.message) || e)}`, { jobId });
    }
    if (result && result.canceled) {
      return h.sendJson(res, 200, {
        ok: true,
        canceled: true,
        job: result.job || null,
        queue: queue.snapshot(),
      });
    }
    const code = result && result.code ? result.code : "cancel_failed";
    if (code === "unknown_job") {
      return h.fail(res, 404, "unknown_job", `找不到任务：${jobId}`, { jobId });
    }
    if (code === "cancel_unsupported") {
      return h.fail(res, 502, "cancel_unsupported", "ComfyUI 版本过旧，没有 /api/jobs/{id}/cancel 端点，请到 ComfyUI 界面手动停止", { jobId });
    }
    if (code === "not_running") {
      return h.fail(res, 409, "not_running", "任务已不在运行中（可能刚完成或被取消）", {
        jobId,
        job: (result && result.job) || null,
        queue: queue.snapshot(),
      });
    }
    return h.fail(res, 500, "cancel_failed", (result && result.message) || "取消请求失败", { jobId });
  }

  // ── 路由包装：同源校验 → 方法检查 → try/catch 兜底 ────────────────────────
  function makeRoute(kind, path, method, fn) {
    return {
      kind,
      path,
      handler: async (req, res) => {
        // sameOriginAllowed 必须早跑；返回 false 时它已写好响应，直接结束
        let allowed = false;
        try {
          allowed = h.sameOriginAllowed(req, res) !== false;
        } catch (e) {
          try { h.fail(res, 500, "internal_error", String((e && e.message) || e)); } catch { /* 已断开 */ }
          return;
        }
        if (!allowed) return;
        try {
          const m = String((req && req.method) || "GET").toUpperCase();
          if (m !== method) return h.fail(res, 405, "method_not_allowed", `${method} only`);
          await fn(req, res, queryOf(req));
        } catch (e) {
          const code = e && typeof e === "object" ? e.code : undefined;
          if (code === "body_too_large" || code === "bad_json" || code === "body_aborted" || code === "bad_body") {
            try { return h.replyBodyError(res, e); } catch { /* 已断开 */ }
          }
          try {
            h.fail(res, 500, "internal_error", String((e && e.message) || e));
          } catch {
            /* 连接已断开：尝试收尾，避免悬挂 */
            try { if (res && !res.headersSent && typeof res.end === "function") res.end(); } catch { /* 已断开 */ }
          }
        }
      },
    };
  }

  function routes() {
    return [
      makeRoute("exact", "/prompt-board/canvas/boot", "GET", handleBoot),
      makeRoute("exact", "/prompt-board/canvas/models", "GET", handleModels),
      makeRoute("exact", "/prompt-board/canvas/object-info", "GET", handleObjectInfo),
      makeRoute("exact", "/prompt-board/canvas/workflows", "GET", handleWorkflows),
      makeRoute("prefix", "/prompt-board/canvas/workflow", "GET", handleWorkflow),
      makeRoute("exact", "/prompt-board/canvas/quick-template", "GET", handleQuickTemplate),
      makeRoute("exact", "/prompt-board/canvas/starter", "GET", handleStarter),
      makeRoute("exact", "/prompt-board/canvas/convert", "POST", handleConvert),
      makeRoute("exact", "/prompt-board/canvas/run", "POST", handleRun),
      makeRoute("exact", "/prompt-board/canvas/queue", "GET", handleQueue),
      makeRoute("exact", "/prompt-board/canvas/cancel", "POST", handleCancel),
    ];
  }

  let disposePromise = null;
  function dispose() {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      try { await queue.dispose(); } catch { /* 已释放 */ }
      try {
        if (models && typeof models.dispose === "function") await models.dispose();
      } catch { /* 已释放 */ }
    })().catch(() => {});
    return disposePromise;
  }

  return { routes, dispose };
}
