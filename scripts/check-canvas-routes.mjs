#!/usr/bin/env node
/**
 * 画布路由离线集成自检：不联网、不需要 ComfyUI 运行。
 *
 * 用假的 helper（与 index.js 传入 createCanvasService 的形状一致）直接调用
 * /prompt-board/canvas/* 的 handler，验证：boot / models(seed) / object-info(离线) /
 * workflows / workflow 读取 / convert / run(quick + full) / queue 顺序 / cancel /
 * 错误码 / 405。队列真实模块照常跑，只是 ComfyUI 地址指向一个必然连不上的端口。
 *
 *   node scripts/check-canvas-routes.mjs
 */
import { Readable } from "node:stream";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvasService } from "../lib/canvas-routes.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..");
const DEAD_COMFY = "http://127.0.0.1:1";

const tmpState = mkdtempSync(join(tmpdir(), "pbx-routes-"));
let failed = 0;
let total = 0;
let lastProbeOpts = null;
function check(name, cond, extra = "") {
  total += 1;
  if (cond) console.log("PASS", name);
  else { failed += 1; console.log("FAIL", name, extra); }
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
let rescanCalls = 0;
let envCalls = 0;
const helper = {
  sendJson, fail, replyBodyError, readJsonBody, sameOriginAllowed, comfyUrl,
  comfyAlive: async () => ({ ok: false, error: "offline (test)" }),
  getComfyBaseUrl: () => DEAD_COMFY,
  // 画布 boot / workflow 路径校验要用的宿主上下文（对齐 index.js 的 getCanvasContext）。
  getCanvasContext: () => ({
    comfyInputDir: join(tmpState, "comfy-input"),
    workflowDirs: [tmpState],
    rootCandidates: [tmpState],
  }),
  readJsonFile: async (p, fallback) => {
    try { return JSON.parse(await readFileAsync(p, "utf8")); } catch { return fallback; }
  },
  // 复用旧插件的两个能力（宿主真实实现见 index.js）：这里只验证画布确实调到了它们。
  rescanWorkflows: async () => { rescanCalls += 1; return { ok: true }; },
  // 假 probe：记录画布传进来的参数，并按真实 env-probe 的关键分支生成 hints，
  // 这样「boot 不再误报空索引」才能被断言，而不是只验 env 对象存在。
  probeEnvironment: async (opts) => {
    envCalls += 1;
    lastProbeOpts = opts;
    const wfList = Array.isArray(opts?.workflowIndex?.workflows) ? opts.workflowIndex.workflows : [];
    const hints = [];
    if (!wfList.length) hints.push({ level: "error", code: "no_workflows", message: "工作流索引是空的" });
    if (opts?.hasWorkflowMeta === false && wfList.length) {
      hints.push({ level: "info", code: "workflow_meta_missing", message: "跑 node scripts/build-workflow-meta.mjs" });
    }
    return { ok: true, comfy: { ok: false, url: DEAD_COMFY, error: "offline (test)" }, hints };
  },
};

// 一份最小 API 工作流 + 临时 workflows.json（不依赖本机任何路径）
const miniApi = {
  "1": { class_type: "EmptyLatentImage", inputs: { width: 64, height: 64, batch_size: 1 } },
  "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "pbx_test" } },
};
const wfPath = join(tmpState, "mini-api.json");
writeFileSync(wfPath, JSON.stringify(miniApi));
writeFileSync(join(tmpState, "workflows.json"), JSON.stringify({
  workflows: [
    {
      id: "test/wf1", name: "测试工作流", format: "api", path: wfPath,
      baseModel: "test", disabled: false, exists: true, warnings: [], fileMtime: 1,
    },
    // 白名单外的绝对路径：模拟被污染的索引条目，必须被 403 拒掉。
    {
      id: "test/outside", name: "越界文件", format: "api", path: join(PLUGIN_DIR, "package.json"),
      baseModel: "test", disabled: false, exists: true, warnings: [], fileMtime: 1,
    },
  ],
}));

const svc = createCanvasService({
  rawConfig: {},
  stateDir: tmpState,
  pluginDir: PLUGIN_DIR,
  helper,
  logger: null,
});
const routes = svc.routes();

function pickRoute(path) {
  // 宿主的 exact 路由按 pathname 匹配（前端本来就会带 ?refresh=1 等查询串），
  // 这里同样先剥掉 query 再比，避免测试把「带 query 的 exact 路由」误判成不存在。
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

async function main() {
  const boot = await call("GET", "/prompt-board/canvas/boot");
  check("boot 200 + ok", boot.status === 200 && boot.body && boot.body.ok === true, `status=${boot.status}`);
  check("boot templates = 4", Array.isArray(boot.body?.templates) && boot.body.templates.length === 4);
  check("boot queue snapshot", boot.body?.queue && Array.isArray(boot.body.queue.pending));
  check("boot 复用 env-probe（有 env）", !!boot.body?.env && envCalls === 1, `envCalls=${envCalls}`);
  check("boot env 收到 workflowIndex（2 条工作流不再当空）",
    Array.isArray(lastProbeOpts?.workflowIndex?.workflows) && lastProbeOpts.workflowIndex.workflows.length === 2,
    `opts=${JSON.stringify(lastProbeOpts && Object.keys(lastProbeOpts))}`);
  check("boot env 不再误报 no_workflows",
    !boot.body?.env?.hints?.some((h) => h && h.code === "no_workflows"),
    `hints=${JSON.stringify(boot.body?.env?.hints)}`);
  check("boot env 缺 workflow-meta 时给补跑命令",
    lastProbeOpts?.hasWorkflowMeta === false && boot.body?.env?.hints?.some((h) => h && h.code === "workflow_meta_missing"),
    `hasWorkflowMeta=${lastProbeOpts?.hasWorkflowMeta} hints=${JSON.stringify(boot.body?.env?.hints)}`);
  check("boot env 拿到 CFG 目录参数（comfyInputDir/workflowDirs/rootCandidates）",
    typeof lastProbeOpts?.comfyInputDir === "string" && Array.isArray(lastProbeOpts?.workflowDirs) && Array.isArray(lastProbeOpts?.rootCandidates),
    `opts=${JSON.stringify(lastProbeOpts && Object.keys(lastProbeOpts))}`);
  // 30 秒缓存：再打一次 boot 不该重复探测
  await call("GET", "/prompt-board/canvas/boot");
  check("boot env 30s 缓存（第二次不再探测）", envCalls === 1, `envCalls=${envCalls}`);
  check("boot 带节点中文简介（nodeDescriptions）",
    boot.body?.nodeDescriptions && typeof boot.body.nodeDescriptions.KSampler === "string" && boot.body.nodeDescriptions.KSampler.length > 0,
    JSON.stringify(boot.body?.nodeDescriptions && Object.keys(boot.body.nodeDescriptions).slice(0, 5)));
  check("boot 带节点分类中文名（nodeCategories）",
    boot.body?.nodeCategories && typeof boot.body.nodeCategories["model/loaders"] === "string" && /[\u4e00-\u9fff]/.test(boot.body.nodeCategories["model/loaders"]),
    JSON.stringify(boot.body?.nodeCategories && Object.entries(boot.body.nodeCategories).slice(0, 3)));

  const models = await call("GET", "/prompt-board/canvas/models");
  check(
    "models seed/offline: 4 families + 53 loras",
    models.status === 200 && models.body?.ok === true && models.body.families.length === 4 && models.body.loras.length === 53,
    `source=${models.body?.source} families=${models.body?.families?.length} loras=${models.body?.loras?.length}`,
  );
  check("models loras 带中文简介（desc）",
    models.body?.loras?.some((l) => l && l.file === "krea2_darkbrush.safetensors" && typeof l.desc === "string" && l.desc.length > 0));

  // 空白画布一键启动工作流：按家族生成可直接运行的 API prompt
  const starter = await call("GET", "/prompt-board/canvas/starter");
  const starterTypes = Object.values(starter.body?.api || {}).map((n) => n && n.class_type);
  check("starter 200 + 生成 API prompt",
    starter.status === 200 && starter.body?.ok === true && starterTypes.length >= 8 && starterTypes.includes("KSampler") && starterTypes.includes("SaveImage"),
    `status=${starter.status} types=${starterTypes.join(",")}`);
  check("starter 默认 krea2/t2i", starter.body?.family === "krea2" && starter.body?.templateId === "krea2/t2i", `family=${starter.body?.family}`);
  const starterQwen = await call("GET", `/prompt-board/canvas/starter?family=qwen-image-2.1&prompt=${encodeURIComponent("测试提示词")}`);
  check("starter 指定家族 + 提示词透传",
    starterQwen.status === 200 && starterQwen.body?.family === "qwen-image-2.1" && JSON.stringify(starterQwen.body?.api || {}).includes("测试提示词"),
    `status=${starterQwen.status} family=${starterQwen.body?.family}`);
  const starterBad = await call("GET", "/prompt-board/canvas/starter?family=nope");
  check("starter 未知家族 -> 404 unknown_family", starterBad.status === 404 && starterBad.body?.code === "unknown_family", `status=${starterBad.status} code=${starterBad.body?.code}`);
  const starterPost = await call("POST", "/prompt-board/canvas/starter");
  check("starter 方法守卫 -> 405", starterPost.status === 405 && starterPost.body?.code === "method_not_allowed", `status=${starterPost.status}`);

  const oi = await call("GET", "/prompt-board/canvas/object-info");
  check("object-info offline -> 503 comfy_offline", oi.status === 503 && oi.body?.code === "comfy_offline", `status=${oi.status} code=${oi.body?.code}`);

  const wfs = await call("GET", "/prompt-board/canvas/workflows");
  check("workflows list", wfs.status === 200 && wfs.body?.workflows?.length === 2 && wfs.body.workflows[0].id === "test/wf1");
  check("workflows 复用旧插件的重扫（rescanWorkflows 被调用）", rescanCalls === 1, `rescanCalls=${rescanCalls}`);

  const wf = await call("GET", "/prompt-board/canvas/workflow?id=test%2Fwf1");
  check("workflow raw data", wf.status === 200 && wf.body?.workflow?.data && wf.body.workflow.format === "api");
  const wfMiss = await call("GET", "/prompt-board/canvas/workflow?id=nope");
  check("workflow missing -> 404", wfMiss.status === 404 && wfMiss.body?.code === "workflow_not_found", `status=${wfMiss.status}`);
  const wfOutside = await call("GET", "/prompt-board/canvas/workflow?id=test%2Foutside");
  check("workflow 路径穿越（白名单外）-> 403 workflow_path_forbidden",
    wfOutside.status === 403 && wfOutside.body?.code === "workflow_path_forbidden",
    `status=${wfOutside.status} code=${wfOutside.body?.code}`);

  const conv = await call("POST", "/prompt-board/canvas/convert", {
    graph: {
      nodes: [{ id: 1, type: "EmptyLatentImage", pos: [0, 0], widgets_values_named: { width: 64, height: 64, batch_size: 1 }, inputs: [], outputs: [] }],
      links: [],
    },
  });
  check("convert named-widgets graph", conv.status === 200 && conv.body?.api?.["1"]?.class_type === "EmptyLatentImage", JSON.stringify(conv.body).slice(0, 160));

  const quickState = {
    templateId: "qwen-image-2.1/t2i",
    family: "qwen-image-2.1",
    base: { family: "qwen-image-2.1", model: "qwen-image-2.1-UC-Q4_K_M.gguf" },
    prompt: { positive: "test cat", negative: "bad hands" },
    loras: [{ name: "Qwen-Image/nsfw_qwen_21.safetensors", weight: 1 }],
    sampler: { width: 832, height: 1216, steps: 25, cfg: 3, sampler: "er_sde", scheduler: "beta", seed: 42, denoise: 1 },
  };
  const runQ = await call("POST", "/prompt-board/canvas/run", { source: "user", mode: "quick", state: quickState });
  check("run quick -> queued job", runQ.status === 200 && runQ.body?.ok === true && runQ.body.job?.status === "queued", `status=${runQ.status} body=${JSON.stringify(runQ.body).slice(0, 200)}`);
  check("run quick returns api warnings array", Array.isArray(runQ.body?.warnings));

  const fullGraph = {
    nodes: [{ id: 1, type: "EmptyLatentImage", pos: [0, 0], widgets_values_named: { width: 64, height: 64, batch_size: 1 }, inputs: [], outputs: [] }],
    links: [],
  };
  const runA = await call("POST", "/prompt-board/canvas/run", { source: "agent", mode: "full", graph: fullGraph });
  check("run full (agent) -> queued job", runA.status === 200 && runA.body?.ok === true && runA.body.job?.source === "agent", `status=${runA.status}`);

  const q = await call("GET", "/prompt-board/canvas/queue");
  check("queue: 2 pending, agent first", q.status === 200 && q.body?.pending?.length === 2 && q.body.pending[0].source === "agent" && q.body.pending[1].source === "user",
    `pending=${JSON.stringify(q.body?.pending)}`);

  const jobId = runQ.body.job.jobId;
  const cancel = await call("POST", "/prompt-board/canvas/cancel", { jobId });
  check("cancel queued", cancel.status === 200 && cancel.body?.canceled === true);
  const cancelAgain = await call("POST", "/prompt-board/canvas/cancel", { jobId });
  check("cancel unknown -> 404 unknown_job", cancelAgain.status === 404 && cancelAgain.body?.code === "unknown_job", `status=${cancelAgain.status}`);

  const badRun = await call("POST", "/prompt-board/canvas/run", { mode: "quick" });
  check("run missing state -> 400 missing_canvas_state", badRun.status === 400 && badRun.body?.code === "missing_canvas_state", `status=${badRun.status}`);
  const badMethod = await call("POST", "/prompt-board/canvas/queue", {});
  check("method guard -> 405", badMethod.status === 405 && badMethod.body?.code === "method_not_allowed");
  const cross = await call("GET", "/prompt-board/canvas/queue", undefined, { origin: "http://evil.example" });
  check("cross-origin -> 403", cross.status === 403 && cross.body?.code === "cross_origin");

  await svc.dispose();
  try { rmSync(tmpState, { recursive: true, force: true }); } catch { /* 已清理 */ }
  console.log(`\nRESULT ${total - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  try { await svc.dispose(); } catch { /* 忽略 */ }
  try { rmSync(tmpState, { recursive: true, force: true }); } catch { /* 忽略 */ }
  console.error("FAIL", e);
  process.exit(1);
});
