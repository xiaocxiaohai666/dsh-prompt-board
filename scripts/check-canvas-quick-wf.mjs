#!/usr/bin/env node
/**
 * 快捷画布「全部已存工作流」离线自检：不依赖联网、不需要 ComfyUI 在跑。
 *
 * 前置：真实工作流库（D:/vibe-coding/生图/工作流库）与已生成的 workflows.json
 * （stateDir/workflows.json，默认 D:/DeepSeekHar/_dshstate/prompt-board/workflows.json）
 * 必须存在且包含 11-krea-i2i / 34-upscale-remacri；缺任一项整体 SKIP 并退出 0，
 * 避免在没有作者本机工作流库的第三方环境里误报 FAIL。
 *
 * 覆盖：
 *   1. GET /canvas/quick-template：11-krea-i2i / 34-upscale-remacri 的字段契约；
 *   2. quick-template 缺 id / 不存在 / UI 格式 / 文件缺失 / disabled 可查看；
 *   3. GET /canvas/workflows 列表新增 label / kind / needsRef 且旧字段保留；
 *   4. 直接调用 index.js 的真实 patchWorkflow 验证字段写入；
 *   5. POST /canvas/run quick + workflowId（真实 patchWorkflow 经 helper 注入）；
 *   6. 旧 quick 模板模式（state 不带 workflowId）仍 200。
 *
 *   node scripts/check-canvas-quick-wf.mjs
 */
import { Readable } from "node:stream";
import { existsSync, mkdtempSync, writeFileSync, rmSync, readFileSync, copyFileSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvasService } from "../lib/canvas-routes.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..");
const DEAD_COMFY = "http://127.0.0.1:1";
const LIB_DIR = "D:/vibe-coding/生图/工作流库";
const REAL_STATE = process.env.PROMPT_BOARD_STATE_DIR || "D:/DeepSeekHar/_dshstate/prompt-board";
const WF_INDEX = join(REAL_STATE, "workflows.json");
const WF_META = join(REAL_STATE, "workflow-meta.json");

let failed = 0;
let total = 0;
function check(name, cond, extra = "") {
  total += 1;
  if (cond) console.log("PASS", name);
  else { failed += 1; console.log("FAIL", name, extra); }
}

function skip(reason) {
  console.log(`SKIP check-canvas-quick-wf: ${reason}`);
  process.exit(0);
}

function sendJson(res, code, obj) { res.status = code; res.body = obj; res.headersSent = true; }
function fail(res, status, code, message, extra) {
  return sendJson(res, status, { ok: false, code, error: message, ...(extra || {}) });
}
async function readJsonBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) { const e = new Error("body too large"); e.code = "body_too_large"; e.status = 413; throw e; }
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch (e) { const err = new Error(`bad json: ${e.message}`); err.code = "bad_json"; err.status = 400; throw err; }
}
function replyBodyError(res, e) { return fail(res, e.status || 400, e.code || "bad_body", String(e.message || e)); }
function sameOriginAllowed(req, res) {
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  const host = String(req.headers.host || "").trim();
  try {
    if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
      fail(res, 403, "cross_origin", "cross-origin blocked"); return false;
    }
  } catch { fail(res, 403, "bad_origin", "bad origin"); return false; }
  return true;
}
function comfyUrl(p, params) {
  const u = new URL(DEAD_COMFY + p);
  if (params) for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  return u.toString();
}

let lastPatch = null;
let svc = null;
let tmpState = "";

async function main() {
  // ── 前置门控：真实工作流库 / workflows.json 缺失就整体 SKIP ────────────────
  if (!existsSync(LIB_DIR)) skip(`真实工作流库不存在：${LIB_DIR}`);
  if (!existsSync(WF_INDEX)) skip(`workflows.json 不存在：${WF_INDEX}`);
  let rawIndex = null;
  try { rawIndex = JSON.parse(readFileSync(WF_INDEX, "utf8")); } catch { skip(`workflows.json 无法解析：${WF_INDEX}`); }
  const realList = Array.isArray(rawIndex)
    ? rawIndex
    : (rawIndex && Array.isArray(rawIndex.workflows) ? rawIndex.workflows : []);
  const entry11 = realList.find((w) => w && typeof w === "object" && w.id === "11-krea-i2i");
  const entry34 = realList.find((w) => w && typeof w === "object" && w.id === "34-upscale-remacri");
  if (!entry11 || !entry34) skip("workflows.json 里缺 11-krea-i2i 或 34-upscale-remacri 条目");
  if (!entry11.path || !existsSync(entry11.path)) skip(`11-krea-i2i 工作流文件不存在：${entry11.path}`);
  if (!entry34.path || !existsSync(entry34.path)) skip(`34-upscale-remacri 工作流文件不存在：${entry34.path}`);

  let realMeta = null;
  try { realMeta = JSON.parse(readFileSync(WF_META, "utf8")); } catch { realMeta = null; }
  const metaItems = realMeta && Array.isArray(realMeta.items) ? realMeta.items : (Array.isArray(realMeta) ? realMeta : []);
  const meta11 = metaItems.find((m) => m && m.id === "11-krea-i2i") || null;
  const meta34 = metaItems.find((m) => m && m.id === "34-upscale-remacri") || null;

  // ── 临时 stateDir：复制索引/meta，追加 disabled/UI/缺文件三个临时条目 ──────
  tmpState = mkdtempSync(join(tmpdir(), "pbx-quick-wf-"));
  const miniApi = {
    "1": { class_type: "EmptyLatentImage", inputs: { width: 64, height: 64, batch_size: 1 } },
    "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "pbx_qw" } },
  };
  const disabledFile = join(tmpState, "disabled-api.json");
  const uiFile = join(tmpState, "ui-format.json");
  writeFileSync(disabledFile, JSON.stringify(miniApi));
  writeFileSync(uiFile, JSON.stringify({ nodes: [] }));
  const testList = [
    ...realList,
    {
      id: "test/disabled-api", name: "test/disabled-api", format: "api", disabled: true,
      exists: true, path: disabledFile, baseModel: "", warnings: [], defaults: {},
    },
    {
      id: "test/ui-format", name: "test/ui-format", format: "ui", disabled: false,
      exists: true, path: uiFile, baseModel: "", warnings: [], defaults: {},
    },
    {
      id: "test/missing-file", name: "test/missing-file", format: "api", disabled: false,
      exists: true, path: join(tmpState, "does-not-exist.json"), baseModel: "", warnings: [], defaults: {},
    },
  ];
  writeFileSync(join(tmpState, "workflows.json"), JSON.stringify({ schema_version: "1.0", workflows: testList }));
  if (realMeta) copyFileSync(WF_META, join(tmpState, "workflow-meta.json"));

  // 让 index.js 顶层 storage 的副作用（seedLibrary / 目录选择）落在临时目录里，
  // 不碰真实的用户态 / 状态目录。
  process.env.PROMPT_BOARD_STATE_DIR = tmpState;
  process.env.PROMPT_BOARD_USER_DIR = join(tmpState, "user");
  const { patchWorkflow } = await import("../index.js");

  const helper = {
    sendJson, fail, replyBodyError, readJsonBody, sameOriginAllowed, comfyUrl,
    comfyAlive: async () => ({ ok: false, error: "offline (test)" }),
    getComfyBaseUrl: () => DEAD_COMFY,
    getCanvasContext: () => ({
      comfyInputDir: join(tmpState, "comfy-input"),
      workflowDirs: [LIB_DIR, tmpState],
      rootCandidates: [tmpState],
    }),
    readJsonFile: async (p, fallback) => {
      try { return JSON.parse(await readFileAsync(p, "utf8")); } catch { return fallback; }
    },
    rescanWorkflows: async () => ({ ok: true }),
    probeEnvironment: async () => ({ ok: true, comfy: { ok: false, url: DEAD_COMFY, error: "offline (test)" }, hints: [] }),
    // 真实 patchWorkflow，外面包一层记录器，用来验证 route 确实把 state 组装对了。
    patchWorkflow: (wf, entry, payload) => {
      const res = patchWorkflow(wf, entry, payload);
      lastPatch = { entryId: entry && entry.id, payload, skipped: res && res.skipped, wf: res && res.wf };
      return res;
    },
  };

  svc = createCanvasService({
    rawConfig: {},
    stateDir: tmpState,
    pluginDir: PLUGIN_DIR,
    helper,
    logger: null,
  });
  const routes = svc.routes();

  function pickRoute(path) {
    const pathname = String(path).split("?")[0];
    let best = null;
    for (const r of routes) {
      const match = r.kind === "exact"
        ? pathname === r.path
        : (pathname === r.path || pathname.startsWith(r.path + "/"));
      if (!match) continue;
      if (!best || (best.kind !== "exact" && r.kind === "exact")) best = r;
    }
    if (!best) throw new Error(`no route for ${path}`);
    return best;
  }

  async function call(method, path, body, headers = {}) {
    const route = pickRoute(path);
    const payload = body === undefined ? "" : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.url = path;
    req.headers = {
      host: "127.0.0.1:65197",
      ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
      ...headers,
    };
    const res = {
      headersSent: false, status: 0, body: null,
      writeHead(code) { this.status = code; this.headersSent = true; },
      end(s) { try { this.body = s ? JSON.parse(s) : null; } catch { this.body = s; } this.headersSent = true; },
    };
    await route.handler(req, res);
    return { status: res.status, body: res.body };
  }

  // ── 1. quick-template：11-krea-i2i ────────────────────────────────────────
  const qt11 = await call("GET", "/prompt-board/canvas/quick-template?id=11-krea-i2i");
  const b11 = qt11.body || {};
  check("quick-template 11-krea-i2i -> 200 ok", qt11.status === 200 && b11.ok === true, `status=${qt11.status} body=${JSON.stringify(b11).slice(0, 200)}`);
  check("11 kind=i2i + family=krea2", b11.kind === "i2i" && b11.family === "krea2", `kind=${b11.kind} family=${b11.family}`);
  check("11 label 取 workflow-meta", typeof b11.label === "string" && b11.label.length > 0 && (!meta11 || b11.label === meta11.label), `label=${b11.label}`);
  check("11 notes 是数组 + baseModel", Array.isArray(b11.notes) && typeof b11.baseModel === "string", `notes=${JSON.stringify(b11.notes)}`);
  check("11 prompt positive 非空 / negative 空串",
    b11.values?.prompt && typeof b11.values.prompt.positive === "string" && b11.values.prompt.positive.length > 0 && b11.values.prompt.negative === "",
    `prompt=${JSON.stringify(b11.values?.prompt)}`);
  const refs11 = Array.isArray(b11.values?.refs) ? b11.values.refs : [];
  check("11 refs 含 nodeId 10（LoadImage, mask=false）",
    refs11.some((r) => r && r.nodeId === "10" && r.mask === false && /LoadImage/i.test(r.type) && typeof r.current === "string" && r.current.length > 0),
    JSON.stringify(refs11));
  const loras11 = Array.isArray(b11.values?.loras) ? b11.values.loras : [];
  check("11 loras 含 nodeId 20（krea2_darkbrush @0.8）",
    loras11.some((l) => l && l.nodeId === "20" && /krea2_darkbrush/.test(l.name) && Math.abs(Number(l.weight) - 0.8) < 1e-6),
    JSON.stringify(loras11));
  check("11 supports 符合预期（prompt/seed/steps/cfg/lora/model/sampler true，negative/size false）",
    b11.supports
      && b11.supports.prompt === true && b11.supports.negative === false
      && b11.supports.seed === true && b11.supports.steps === true && b11.supports.cfg === true
      && b11.supports.size === false && b11.supports.prefix === true && b11.supports.lora === true
      && b11.supports.model === true && b11.supports.sampler === true && b11.supports.scheduler === true && b11.supports.denoise === true,
    JSON.stringify(b11.supports));
  check("11 values.sampler 当前值",
    b11.values?.sampler
      && Number(b11.values.sampler.seed) === 42 && Number(b11.values.sampler.steps) === 8 && Number(b11.values.sampler.cfg) === 1
      && Number(b11.values.sampler.width) === 1024 && Number(b11.values.sampler.height) === 1024
      && b11.values.sampler.sampler === "euler" && b11.values.sampler.scheduler === "simple"
      && Math.abs(Number(b11.values.sampler.denoise) - 0.6) < 1e-6,
    JSON.stringify(b11.values?.sampler));
  check("11 values.model nodeId/key/current/options",
    b11.values?.model && b11.values.model.nodeId === "1" && b11.values.model.key === "unet_name"
      && /krea2_turbo_fp8_scaled/.test(b11.values.model.current)
      && Array.isArray(b11.values.model.options) && b11.values.model.options.includes("krea2_turbo_fp8_scaled.safetensors"),
    JSON.stringify(b11.values?.model));
  check("11 values.prefix + warnings 数组",
    b11.values?.prefix === "krea_i2i" && Array.isArray(b11.warnings),
    `prefix=${b11.values?.prefix} warnings=${JSON.stringify(b11.warnings)}`);

  // ── 1b. quick-template：34-upscale-remacri ────────────────────────────────
  const qt34 = await call("GET", "/prompt-board/canvas/quick-template?id=34-upscale-remacri");
  const b34 = qt34.body || {};
  check("quick-template 34-upscale-remacri -> 200 ok", qt34.status === 200 && b34.ok === true, `status=${qt34.status} body=${JSON.stringify(b34).slice(0, 200)}`);
  check("34 kind=upscale + family 空", b34.kind === "upscale" && b34.family === "", `kind=${b34.kind} family=${b34.family}`);
  check("34 supports.prompt=false 且 model=false（UpscaleModelLoader 不当主模型）",
    b34.supports && b34.supports.prompt === false && b34.supports.model === false
      && b34.supports.seed === false && b34.supports.steps === false && b34.supports.cfg === false
      && b34.supports.size === false && b34.supports.lora === false && b34.supports.prefix === true
      && b34.supports.sampler === false && b34.supports.scheduler === false && b34.supports.denoise === false,
    JSON.stringify(b34.supports));
  const refs34 = Array.isArray(b34.values?.refs) ? b34.values.refs : [];
  check("34 refs 恰好 1 个（nodeId 1）", refs34.length === 1 && refs34[0].nodeId === "1" && /LoadImage/i.test(refs34[0].type), JSON.stringify(refs34));
  check("34 values.model 空（current/nodeId/key 全空）",
    b34.values?.model && b34.values.model.current === "" && b34.values.model.nodeId === "" && b34.values.model.key === ""
      && Array.isArray(b34.values.model.options),
    JSON.stringify(b34.values?.model));
  check("34 loras 为空数组 + prefix 读取", Array.isArray(b34.values?.loras) && b34.values.loras.length === 0 && typeof b34.values?.prefix === "string" && b34.values.prefix.length > 0,
    `loras=${JSON.stringify(b34.values?.loras)} prefix=${b34.values?.prefix}`);

  // ── 2. quick-template 错误码 / disabled 可查看 ─────────────────────────────
  const qtNoId = await call("GET", "/prompt-board/canvas/quick-template");
  check("quick-template 缺 id -> 400 missing_workflow_id", qtNoId.status === 400 && qtNoId.body?.code === "missing_workflow_id", `status=${qtNoId.status} code=${qtNoId.body?.code}`);
  const qtNotFound = await call("GET", "/prompt-board/canvas/quick-template?id=nope%2Fnone");
  check("quick-template 不存在 -> 404 workflow_not_found", qtNotFound.status === 404 && qtNotFound.body?.code === "workflow_not_found", `status=${qtNotFound.status} code=${qtNotFound.body?.code}`);
  const qtUi = await call("GET", "/prompt-board/canvas/quick-template?id=test%2Fui-format");
  check("quick-template UI 格式 -> 400 workflow_ui_format", qtUi.status === 400 && qtUi.body?.code === "workflow_ui_format", `status=${qtUi.status} code=${qtUi.body?.code}`);
  const qtMissingFile = await call("GET", "/prompt-board/canvas/quick-template?id=test%2Fmissing-file");
  check("quick-template 文件缺失 -> 404 workflow_file_missing", qtMissingFile.status === 404 && qtMissingFile.body?.code === "workflow_file_missing", `status=${qtMissingFile.status} code=${qtMissingFile.body?.code}`);
  const qtDisabled = await call("GET", "/prompt-board/canvas/quick-template?id=test%2Fdisabled-api");
  check("quick-template disabled 允许查看 -> 200", qtDisabled.status === 200 && qtDisabled.body?.ok === true, `status=${qtDisabled.status} code=${qtDisabled.body?.code}`);

  // ── 3. workflows 列表增强 ─────────────────────────────────────────────────
  const wfs = await call("GET", "/prompt-board/canvas/workflows");
  const wfList = Array.isArray(wfs.body?.workflows) ? wfs.body.workflows : [];
  const w11 = wfList.find((w) => w && w.id === "11-krea-i2i");
  const w34 = wfList.find((w) => w && w.id === "34-upscale-remacri");
  check("workflows 列表 200 + 含两条工作流", wfs.status === 200 && !!w11 && !!w34, `status=${wfs.status} count=${wfList.length}`);
  check("workflows 11 新字段 label/kind/needsRef + 旧字段保留",
    !!w11 && Array.isArray(w11.warnings) && w11.format === "api" && typeof w11.exists === "boolean" && typeof w11.disabled === "boolean"
      && typeof w11.label === "string" && w11.label.length > 0 && (!meta11 || w11.label === meta11.label)
      && w11.kind === "i2i" && w11.needsRef === true,
    JSON.stringify(w11));
  check("workflows 34 新字段 label/kind/needsRef",
    !!w34 && typeof w34.label === "string" && w34.label.length > 0 && (!meta34 || w34.label === meta34.label)
      && w34.kind === "upscale" && w34.needsRef === true,
    JSON.stringify(w34));

  // ── 4. 真实 patchWorkflow 直接验证（11-krea-i2i） ──────────────────────────
  const fresh11 = () => JSON.parse(readFileSync(entry11.path, "utf8"));
  const direct = patchWorkflow(fresh11(), entry11, {
    prompt: "测试提示词-直写",
    negative: "",
    seed: 123, steps: 12, cfg: 2.5,
    prefix: "pbx_direct",
    refImages: { "10": "pose_ref.png" },
    overrides: {
      "1": { unet_name: "krea2_turbo_fp8_scaled.safetensors" },
      "20": { strength_model: 0.55 },
      "40": { sampler_name: "er_sde", scheduler: "beta", denoise: 0.45 },
    },
  });
  const dw = direct.wf;
  check("patchWorkflow: refImages 写进 node10.inputs.image", dw["10"].inputs.image === "pose_ref.png", JSON.stringify(dw["10"]));
  check("patchWorkflow: prompt 写进 node4.inputs.text", dw["4"].inputs.text === "测试提示词-直写", JSON.stringify(dw["4"].inputs.text));
  check("patchWorkflow: seed/steps/cfg 写进 node40",
    dw["40"].inputs.seed === 123 && dw["40"].inputs.steps === 12 && dw["40"].inputs.cfg === 2.5,
    JSON.stringify({ seed: dw["40"].inputs.seed, steps: dw["40"].inputs.steps, cfg: dw["40"].inputs.cfg }));
  check("patchWorkflow: lora 权重写进 node20 且 lora_name 不变",
    dw["20"].inputs.strength_model === 0.55 && dw["20"].inputs.lora_name === "Krea2\\krea2_darkbrush.safetensors",
    JSON.stringify(dw["20"].inputs));
  check("patchWorkflow: model 覆盖写进 loader 节点（node1）", dw["1"].inputs.unet_name === "krea2_turbo_fp8_scaled.safetensors", JSON.stringify(dw["1"].inputs));
  check("patchWorkflow: sampler_name/scheduler/denoise 写进 node40",
    dw["40"].inputs.sampler_name === "er_sde" && dw["40"].inputs.scheduler === "beta" && dw["40"].inputs.denoise === 0.45,
    JSON.stringify(dw["40"].inputs));
  check("patchWorkflow: prefix 写进 node8 + skipped 是数组",
    dw["8"].inputs.filename_prefix === "pbx_direct" && Array.isArray(direct.skipped),
    `prefix=${dw["8"].inputs.filename_prefix} skipped=${JSON.stringify(direct.skipped)}`);
  const cleared = patchWorkflow(fresh11(), entry11, { prompt: "" });
  check("patchWorkflow: prompt 空串可清空（不是跳过）", cleared.wf["4"].inputs.text === "", `text=${JSON.stringify(cleared.wf["4"].inputs.text)}`);

  // ── 5. run quick + workflowId ─────────────────────────────────────────────
  const state11 = {
    workflowId: "11-krea-i2i",
    prompt: { positive: "新提示词-走路由", negative: "" },
    sampler: { seed: 777, steps: 10, cfg: 1.5, width: 1024, height: 1024, sampler: "er_sde", scheduler: "beta", denoise: 0.4 },
    output: { prefix: "pbx_qw11" },
    refs: { "10": "pose_ref.png" },
    wfLoras: [{ nodeId: "20", weight: 0.35 }],
    wfModel: "krea2_turbo_fp8_scaled.safetensors",
  };
  lastPatch = null;
  const run11 = await call("POST", "/prompt-board/canvas/run", { source: "user", mode: "quick", state: state11 });
  check("run quick+workflowId -> 200 且 job.status=queued",
    run11.status === 200 && run11.body?.ok === true && run11.body?.job?.status === "queued",
    `status=${run11.status} body=${JSON.stringify(run11.body).slice(0, 260)}`);
  check("run quick+workflowId: label 带「快捷画布」",
    typeof run11.body?.job?.label === "string" && run11.body.job.label.includes("快捷画布"),
    `label=${run11.body?.job?.label}`);
  check("run quick+workflowId: warnings 是数组", Array.isArray(run11.body?.warnings), `warnings=${JSON.stringify(run11.body?.warnings)}`);
  const pw = lastPatch && lastPatch.wf;
  check("run quick+workflowId: 真实 patchWorkflow 生效（refs/prompt/seed/lora/model/sampler/prefix）",
    !!pw
      && pw["10"].inputs.image === "pose_ref.png"
      && pw["4"].inputs.text === "新提示词-走路由"
      && pw["40"].inputs.seed === 777 && pw["40"].inputs.steps === 10 && Number(pw["40"].inputs.cfg) === 1.5
      && pw["40"].inputs.sampler_name === "er_sde" && pw["40"].inputs.scheduler === "beta" && Number(pw["40"].inputs.denoise) === 0.4
      && pw["20"].inputs.strength_model === 0.35
      && pw["1"].inputs.unet_name === "krea2_turbo_fp8_scaled.safetensors"
      && pw["8"].inputs.filename_prefix === "pbx_qw11",
    JSON.stringify(lastPatch ? { patch: lastPatch.payload, skipped: lastPatch.skipped } : null).slice(0, 400));
  let queuedMeta = null;
  try {
    const qdoc = JSON.parse(readFileSync(join(tmpState, "canvas-queue.json"), "utf8"));
    const jobId11 = run11.body?.job?.jobId;
    const qjob = (Array.isArray(qdoc?.jobs) ? qdoc.jobs : []).find((j) => j && j.jobId === jobId11);
    queuedMeta = qjob?.meta || null;
  } catch { queuedMeta = null; }
  check("run quick+workflowId: 入队 meta={mode:'quick', workflowId}",
    !!queuedMeta && queuedMeta.mode === "quick" && queuedMeta.workflowId === "11-krea-i2i",
    JSON.stringify(queuedMeta));

  const runNotFound = await call("POST", "/prompt-board/canvas/run", { mode: "quick", state: { workflowId: "nope/none" } });
  check("run quick+workflowId 不存在 -> 404 workflow_not_found",
    runNotFound.status === 404 && runNotFound.body?.code === "workflow_not_found",
    `status=${runNotFound.status} code=${runNotFound.body?.code}`);
  const runDisabled = await call("POST", "/prompt-board/canvas/run", { mode: "quick", state: { workflowId: "test/disabled-api" } });
  check("run quick+workflowId disabled -> 400 workflow_disabled",
    runDisabled.status === 400 && runDisabled.body?.code === "workflow_disabled",
    `status=${runDisabled.status} code=${runDisabled.body?.code}`);
  const runUi = await call("POST", "/prompt-board/canvas/run", { mode: "quick", state: { workflowId: "test/ui-format" } });
  check("run quick+workflowId UI 格式 -> 400 workflow_ui_format",
    runUi.status === 400 && runUi.body?.code === "workflow_ui_format",
    `status=${runUi.status} code=${runUi.body?.code}`);
  const runMissingFile = await call("POST", "/prompt-board/canvas/run", { mode: "quick", state: { workflowId: "test/missing-file" } });
  check("run quick+workflowId 文件缺失 -> 404 workflow_file_missing",
    runMissingFile.status === 404 && runMissingFile.body?.code === "workflow_file_missing",
    `status=${runMissingFile.status} code=${runMissingFile.body?.code}`);

  // ── 6. 旧 quick 模板模式（无 workflowId）仍 200 ────────────────────────────
  const legacyState = {
    templateId: "qwen-image-2.1/t2i",
    family: "qwen-image-2.1",
    base: { family: "qwen-image-2.1", model: "qwen-image-2.1-UC-Q4_K_M.gguf" },
    prompt: { positive: "test cat", negative: "bad hands" },
    loras: [{ name: "Qwen-Image/nsfw_qwen_21.safetensors", weight: 1 }],
    sampler: { width: 832, height: 1216, steps: 25, cfg: 3, sampler: "er_sde", scheduler: "beta", seed: 42, denoise: 1 },
  };
  const runLegacy = await call("POST", "/prompt-board/canvas/run", { source: "user", mode: "quick", state: legacyState });
  check("旧 quick 模板模式（state 不带 workflowId）仍 200 queued",
    runLegacy.status === 200 && runLegacy.body?.ok === true && runLegacy.body?.job?.status === "queued" && Array.isArray(runLegacy.body?.warnings),
    `status=${runLegacy.status} body=${JSON.stringify(runLegacy.body).slice(0, 200)}`);
}

main()
  .catch((e) => {
    console.error("FAIL", e);
    failed += 1;
  })
  .finally(async () => {
    try { if (svc) await svc.dispose(); } catch { /* 忽略 */ }
    try { if (tmpState) rmSync(tmpState, { recursive: true, force: true }); } catch { /* 忽略 */ }
    // SKIP 走 process.exit(0) 不会到这里；正常/异常都输出 PASS/FAIL 计数与退出码。
    if (total > 0) console.log(`\nRESULT ${total - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
