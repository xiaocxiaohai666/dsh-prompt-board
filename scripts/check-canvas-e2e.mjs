#!/usr/bin/env node
/**
 * check-canvas-e2e.mjs —— 「全功能画布逐类工作流」真机 e2e（真的出图）
 *
 * 手动 / CI 可选的真机脚本，不进 verify.mjs 默认集：需要本机 ComfyUI 8188 在跑、工作流库与参考图在位，
 * 会真的占 GPU 出图。环境不满足时打印 SKIP 并退出 0（不把第三方环境当 FAIL）。
 *
 * 验证链路（与画布「载入工作流 → 提交运行」的真实路径一致）：
 *   1. 读工作流库里的 API 格式 prompt（raw.prompt ?? raw，只取有 class_type + inputs 的节点）
 *   2. apiToGraph → buildUiExport → uiToApi（复用 check-canvas-workflows.mjs 的导出 + lib/canvas-uiapi.js，
 *      object_info 取在线 GET /object_info）得到「前端导图 → Host 转回 API」的转换后 prompt；
 *      roundtrip 与原 prompt 有差异时只打印 WARN / 第一处差异，仍以转换后的 prompt 提交
 *   3. 以转换后的 prompt POST /prompt 提交（--no-convert 时跳过转换、直接提交原 prompt）
 *   4. 轮询 GET /history/{prompt_id} 直到出现 outputs / status_str=error / 超时
 *   5. 成功时列出 outputs 里 images 的原始路径（留在 ComfyUI 输出目录，不搬移），
 *      并统计 otherOutputs（gifs / videos / audio 等非 images 输出）数量；
 *      只有显式设置 PROMPT_BOARD_E2E_SAVE_DIR 时才额外拷贝到该目录
 *   提交前检查 LoadImage / LoadImageMask 的 image 引用在 ComfyUI input 目录是否存在；
 *   缺参考图直接 FAIL 该条（不提交、不浪费 GPU 时间）。
 *
 * 耗时实测（本机 8G 显存，必须串行；2026-12-20 真机手工跑通记录）：
 *   upscale（通用/34-upscale-remacri.json）     ~16s
 *   i2i-krea（Krea2/11-krea-i2i.json）           ~62s
 *   3stage-krea（Krea2/13-krea2-3stage.json）    ~90s
 *   inpaint-qwen（Qwen/06-qwen-inpaint.json）    ~171s
 *   edit-qwen（Qwen/03-qwen-edit.json）          ~305s
 *   pose-qwen（Qwen/22-pose-photo.json）         ~350s（超过 340s 轮询上限会被误判 timeout，默认 --timeout 600）
 *   全套 6 条合计约 17 分钟，中途别开其他出图任务。
 *
 * 用法：
 *   node scripts/check-canvas-e2e.mjs [--only=<tag1,tag2>] [--timeout=<秒>] [--no-convert] [--help]
 *   node scripts/check-canvas-e2e.mjs --only=upscale        # 快速冒烟，约 20 秒
 *   node scripts/check-canvas-e2e.mjs --only=inpaint-qwen,upscale --timeout=300
 *
 * 类别：本脚本 6 条 job 覆盖 i2i / upscale / edit / pose / inpaint / multistage 六类，
 *       每条运行前打印一行类别说明（类别词表：t2i / i2i / edit / pose / inpaint / upscale / multistage）。
 *
 * 环境变量覆盖（默认值都是本机路径）：
 *   PROMPT_BOARD_E2E_COMFY_URL     ComfyUI 地址，缺省 http://127.0.0.1:8188
 *   PROMPT_BOARD_E2E_WORKFLOW_LIB  工作流库根，缺省 D:/vibe-coding/生图/工作流库
 *   PROMPT_BOARD_E2E_OUTPUT_DIR    ComfyUI 输出目录（history 里 filename 的所在根），
 *                                  缺省 D:/ComfyUI/ComfyUI_windows_portable/ComfyUI/output
 *   PROMPT_BOARD_E2E_INPUT_DIR     ComfyUI 输入目录（LoadImage 参考图所在），
 *                                  缺省 D:/ComfyUI/ComfyUI_windows_portable/ComfyUI/input
 *   PROMPT_BOARD_E2E_SAVE_DIR      可选：额外拷贝落点；缺省为空 = 不拷贝，图留在 output 目录
 *
 * 降级：GET /system_stats 超时/失败、工作流库目录不存在、object_info 不可用 → 打印 SKIP 并退出 0。
 * 退出码：0 = 无 FAIL（含 SKIP）；1 = 有 FAIL 或参数错误（未知 tag / 非法 --timeout）。
 * 输出：每条 `PASS <tag> (<Ns>)` / `FAIL <tag> <原因> (<Ns>)`；末尾 `RESULT N passed, M failed`。
 *
 * 依赖：纯 Node ESM（Node ≥ 18，用内置 fetch），无第三方依赖；路径按本文件位置推插件根。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { apiToGraph, buildSchemas, buildUiExport, canonicalize, diffCanonical } from "./check-canvas-workflows.mjs";
import { uiToApi } from "../lib/canvas-uiapi.js";

// ── 本机默认路径（可用环境变量覆盖；环境不满足时 SKIP，不 FAIL） ──
const COMFY_URL = String(process.env.PROMPT_BOARD_E2E_COMFY_URL || "http://127.0.0.1:8188").replace(/\/+$/, "");
const WORKFLOW_LIB = process.env.PROMPT_BOARD_E2E_WORKFLOW_LIB || "D:/vibe-coding/生图/工作流库";
const OUTPUT_DIR = process.env.PROMPT_BOARD_E2E_OUTPUT_DIR || "D:/ComfyUI/ComfyUI_windows_portable/ComfyUI/output";
const INPUT_DIR = process.env.PROMPT_BOARD_E2E_INPUT_DIR || "D:/ComfyUI/ComfyUI_windows_portable/ComfyUI/input";
const SAVE_DIR = String(process.env.PROMPT_BOARD_E2E_SAVE_DIR || "").trim();

const STATE_TIMEOUT_MS = 5000; // GET /system_stats 预检超时
const OBJECT_INFO_TIMEOUT_MS = 15000; // GET /object_info 超时
const SUBMIT_TIMEOUT_MS = 30000; // POST /prompt 超时
const HISTORY_FETCH_TIMEOUT_MS = 15000; // 单次 GET /history 超时
const POLL_INTERVAL_MS = 2000; // 轮询 /history 间隔
const JOB_GAP_MS = 1500; // 两条 job 之间的间隔（让 ComfyUI 收尾）
const DEFAULT_TIMEOUT_SEC = 600;
const RESULT_TAG = "\u0000link"; // canonicalize 里链接引用的标记

/**
 * 逐类工作流 job 表。
 * tag 是文件名后缀（e2e-<tag>-<n>.png）与 --only 的取值；kind 是类别说明；estSec 是实测耗时（仅提示用）。
 */
const JOBS = [
  {
    tag: "i2i-krea", kind: "i2i", rel: "Krea2/11-krea-i2i.json", estSec: 62,
    desc: "图生图：参考图 + Krea2 重绘（LoadImage photo_ref.png）",
  },
  {
    tag: "upscale", kind: "upscale", rel: "通用/34-upscale-remacri.json", estSec: 16,
    desc: "放大：Remacri 放大模型（LoadImage photo_ref.png）",
  },
  {
    tag: "edit-qwen", kind: "edit", rel: "Qwen/03-qwen-edit.json", estSec: 305,
    desc: "指令编辑：Qwen 图像编辑（LoadImage photo_ref.png）",
  },
  {
    tag: "pose-qwen", kind: "pose", rel: "Qwen/22-pose-photo.json", estSec: 350,
    desc: "姿势参考：Qwen 锁参考图姿势（LoadImage pose_ref.png）",
  },
  {
    tag: "inpaint-qwen", kind: "inpaint", rel: "Qwen/06-qwen-inpaint.json", estSec: 171,
    desc: "局部重绘：Qwen inpaint（LoadImage photo_ref.png + LoadImageMask pose_ref.png）",
  },
  {
    tag: "3stage-krea", kind: "multistage", rel: "Krea2/13-krea2-3stage.json", estSec: 90,
    desc: "多阶段采样：Krea2 3-stage 串联（无 LoadImage）",
  },
];

const USAGE = `用法：node scripts/check-canvas-e2e.mjs [--only=<tag1,tag2>] [--timeout=<秒>] [--no-convert] [--help]
  --only=<tag1,tag2>  只跑指定 tag（逗号分隔，可多次）；缺省按顺序全跑。可选 tag：
                      ${JOBS.map((j) => `${j.tag}（${j.kind}，${j.rel}，约 ${j.estSec}s）`).join("\n                      ")}
  --timeout=<秒>      单条轮询 /history 的超时秒数（默认 ${DEFAULT_TIMEOUT_SEC}；pose-qwen 实测约 350s，不要低于 340）
  --no-convert        跳过 apiToGraph → buildUiExport → uiToApi 转换，直接提交原始 API prompt
  --help              显示本说明
环境变量：PROMPT_BOARD_E2E_COMFY_URL / PROMPT_BOARD_E2E_WORKFLOW_LIB / PROMPT_BOARD_E2E_OUTPUT_DIR /
          PROMPT_BOARD_E2E_INPUT_DIR / PROMPT_BOARD_E2E_SAVE_DIR
降级：ComfyUI /system_stats 不可用、工作流库目录不存在、object_info 不可用 → SKIP 并退出 0
退出码：0 = 无 FAIL（含 SKIP）；1 = 有 FAIL 或参数错误（未知 tag / 非法 --timeout）`;

// ════════════════════════════════════════════════════════════════════
// 小工具
// ════════════════════════════════════════════════════════════════════

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const msgOf = (e) => String((e && e.message) || e);
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

function parseArgs(argv) {
  const out = { only: [], timeoutSec: DEFAULT_TIMEOUT_SEC, noConvert: false, help: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { out.help = true; continue; }
    if (a === "--no-convert") { out.noConvert = true; continue; }
    let val;
    let kind = "";
    if (a === "--only" || a.startsWith("--only=")) {
      kind = "only";
      if (a === "--only") {
        val = argv[i + 1];
        if (val === undefined || val.startsWith("-")) { out.errors.push("--only 缺少 tag 列表"); continue; }
        i += 1;
      } else {
        val = a.slice("--only=".length);
      }
    } else if (a === "--timeout" || a.startsWith("--timeout=")) {
      kind = "timeout";
      if (a === "--timeout") {
        val = argv[i + 1];
        if (val === undefined || val.startsWith("-")) { out.errors.push("--timeout 缺少秒数"); continue; }
        i += 1;
      } else {
        val = a.slice("--timeout=".length);
      }
    } else if (a.startsWith("-")) {
      out.errors.push(`未知参数：${a}`);
      continue;
    } else {
      out.errors.push(`意外参数：${a}`);
      continue;
    }
    if (kind === "only") {
      const tags = String(val || "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!tags.length) out.errors.push("--only 缺少 tag 列表");
      else out.only.push(...tags);
    } else {
      const n = Number(val);
      if (!Number.isFinite(n) || n <= 0) out.errors.push(`--timeout 需要正数秒，收到：${JSON.stringify(val)}`);
      else out.timeoutSec = Math.round(n);
    }
  }
  return out;
}

/** 读 API prompt：raw.prompt ?? raw，只取有 class_type + inputs 的节点（去掉 _meta 等多余字段）。 */
function apiOf(raw) {
  const src = isObj(raw) && isObj(raw.prompt) ? raw.prompt : raw;
  const out = {};
  if (!isObj(src)) return out;
  for (const [key, v] of Object.entries(src)) {
    if (isObj(v) && typeof v.class_type === "string" && isObj(v.inputs)) {
      out[key] = { class_type: v.class_type, inputs: v.inputs };
    }
  }
  return out;
}

/** 收集 prompt 里 LoadImage / LoadImageMask 引用的 image 文件名（去重）。 */
function refImagesOf(prompt) {
  const out = new Set();
  if (!isObj(prompt)) return out;
  for (const node of Object.values(prompt)) {
    if (!isObj(node) || typeof node.class_type !== "string" || !/LoadImage/i.test(node.class_type)) continue;
    const img = isObj(node.inputs) ? node.inputs.image : undefined;
    if (typeof img === "string" && img.trim()) out.add(img.trim());
  }
  return out;
}

/** 与 check-canvas-workflows.mjs 同口径的差异值格式化（链接引用显示成 @#序号:slot）。 */
function fmtVal(v) {
  if (v === undefined) return "（缺失）";
  if (Array.isArray(v) && v.length === 3 && v[0] === RESULT_TAG) return `@#${v[1]}:${v[2]}`;
  let s;
  try {
    s = JSON.stringify(v);
  } catch {
    s = String(v);
  }
  if (s === undefined) s = String(v);
  return s.length > 120 ? `${s.slice(0, 117)}…` : s;
}

/** 提交被拒绝时的摘要：error + node_errors 逐节点展开。 */
function rejectDetail(j, text, status) {
  const parts = [];
  if (isObj(j) && j.error) {
    const er = j.error;
    const line = typeof er === "string"
      ? er
      : [er.type, er.message, er.details].filter((x) => typeof x === "string" && x).join(" / ");
    if (line) parts.push(line);
  }
  if (isObj(j) && isObj(j.node_errors)) {
    for (const [nid, info] of Object.entries(j.node_errors)) {
      if (!isObj(info)) continue;
      const errs = Array.isArray(info.errors) ? info.errors : [];
      for (const er of errs) {
        if (!isObj(er)) continue;
        const m = [er.message, er.details].filter((x) => typeof x === "string" && x).join("：");
        if (m) parts.push(`node ${nid}${info.class_type ? `(${info.class_type})` : ""} ${m}`);
      }
    }
  }
  if (!parts.length) parts.push(`HTTP ${status} ${String(text || "").slice(0, 300)}`);
  const s = parts.join("；");
  return s.length > 800 ? `${s.slice(0, 797)}…` : s;
}

/** 执行失败（status_str=error）时从 status.messages 里取人类可读的报错。 */
function errorMessagesOf(entry) {
  const out = [];
  const list = entry && entry.status && Array.isArray(entry.status.messages) ? entry.status.messages : [];
  for (const m of list) {
    if (!Array.isArray(m)) continue;
    const kind = m[0];
    const d = isObj(m[1]) ? m[1] : {};
    if (kind === "execution_error") {
      const s = [d.node_type, d.node_id !== undefined && d.node_id !== null ? `#${d.node_id}` : "", d.exception_type, d.exception_message]
        .filter((x) => x !== undefined && x !== null && x !== "")
        .join(" ");
      if (s) out.push(s);
    } else if (kind === "execution_interrupted") {
      out.push("execution_interrupted");
    }
  }
  if (!out.length) {
    try {
      const s = JSON.stringify(list);
      if (s && s !== "[]") out.push(s);
    } catch {
      /* 忽略 */
    }
  }
  const joined = out.join("；");
  return joined.length > 600 ? `${joined.slice(0, 597)}…` : joined;
}

/** 拆 outputs：images（{filename, subfolder, type}）与非 images 输出（gifs / videos / audio 等）。 */
function collectOutputs(entry) {
  const images = [];
  const others = [];
  const outs = entry && isObj(entry.outputs) ? entry.outputs : {};
  for (const [nodeId, out] of Object.entries(outs)) {
    if (!isObj(out)) continue;
    for (const [key, arr] of Object.entries(out)) {
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (!isObj(item)) continue;
        if (key === "images") images.push({ ...item, node: nodeId });
        else if (typeof item.filename === "string") others.push({ key, ...item, node: nodeId });
      }
    }
  }
  return { images, others };
}

// ════════════════════════════════════════════════════════════════════
// 环境预检
// ════════════════════════════════════════════════════════════════════

async function preflight() {
  if (!existsSync(WORKFLOW_LIB)) {
    return { ok: false, reason: `工作流库目录不存在：${WORKFLOW_LIB}（可用 PROMPT_BOARD_E2E_WORKFLOW_LIB 覆盖）` };
  }
  try {
    const res = await fetch(`${COMFY_URL}/system_stats`, { signal: AbortSignal.timeout(STATE_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, reason: `ComfyUI 不可用：GET ${COMFY_URL}/system_stats 返回 HTTP ${res.status}` };
    await res.json().catch(() => null);
  } catch (e) {
    return { ok: false, reason: `ComfyUI 不可用：GET ${COMFY_URL}/system_stats 失败（${msgOf(e)}）` };
  }
  return { ok: true };
}

async function loadObjectInfo() {
  try {
    const res = await fetch(`${COMFY_URL}/object_info`, { signal: AbortSignal.timeout(OBJECT_INFO_TIMEOUT_MS) });
    if (!res.ok) return { error: `在线 object_info 不可用：GET ${COMFY_URL}/object_info 返回 HTTP ${res.status}` };
    const data = await res.json();
    if (!isObj(data) || !Object.keys(data).length) return { error: `在线 object_info 不可用：GET ${COMFY_URL}/object_info 返回空` };
    return { oi: data };
  } catch (e) {
    return { error: `在线 object_info 不可用：GET ${COMFY_URL}/object_info 失败（${msgOf(e)}）` };
  }
}

// ════════════════════════════════════════════════════════════════════
// 单条 job
// ════════════════════════════════════════════════════════════════════

async function runJob(job, ctx) {
  const t0 = Date.now();
  const secs = () => Math.round((Date.now() - t0) / 1000);
  const fail = (reason, detail) => ({ tag: job.tag, ok: false, reason, detail, secs: secs(), otherOutputs: 0 });

  // ── 类别说明（每类工作流前打印一行） ──
  console.log(`─ [${job.tag}] 类别=${job.kind}｜${job.desc}｜文件 ${job.rel}｜预计约 ${job.estSec}s`);

  const file = join(WORKFLOW_LIB, job.rel);
  if (!existsSync(file)) {
    const reason = `工作流文件不存在：${file}`;
    console.log(`  ${reason}`);
    return fail(reason, "missing_file");
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    const reason = `JSON 解析失败：${msgOf(e)}`;
    console.log(`  ${reason}`);
    return fail(reason, "parse_error");
  }
  const rawPrompt = apiOf(raw);
  const rawCount = Object.keys(rawPrompt).length;
  if (!rawCount) {
    const reason = "无法识别的 API 工作流（没有 class_type + inputs 节点）";
    console.log(`  ${reason}`);
    return fail(reason, "not_api_prompt");
  }

  // ── 1. 转换：apiToGraph → buildUiExport → uiToApi（与画布真实路径一致，用在线 object_info） ──
  let submitPrompt = rawPrompt;
  if (!ctx.noConvert) {
    try {
      const graph = apiToGraph(rawPrompt, ctx.schemas);
      const ui = buildUiExport(graph, ctx.schemas);
      const out = uiToApi(ui, ctx.objectInfo);
      if (!isObj(out) || !isObj(out.api) || !Object.keys(out.api).length) throw new Error("uiToApi 没有返回 api");
      submitPrompt = out.api;
      const warnings = Array.isArray(out.warnings) ? out.warnings.map((x) => String(x)) : [];
      for (const w of warnings) console.log(`  warn 转换 warning：${w}`);
      try {
        const diff = diffCanonical(canonicalize(rawPrompt), canonicalize(submitPrompt));
        if (diff) {
          console.log(`  warn roundtrip 差异（仍以转换后 prompt 提交）：${diff.path}：原=${fmtVal(diff.expected)} → 转回=${fmtVal(diff.actual)}`);
        } else {
          console.log("  roundtrip 一致（忽略节点 id / 连线编号）");
        }
      } catch (e) {
        console.log(`  warn roundtrip 比较异常（不影响提交）：${msgOf(e)}`);
      }
      console.log(`  转换：${rawCount} 节点 → ${Object.keys(submitPrompt).length} 节点（apiToGraph → buildUiExport → uiToApi）`);
    } catch (e) {
      const reason = `转换失败：${msgOf(e)}`;
      console.log(`  ${reason}`);
      return fail(reason, "convert_error");
    }
  } else {
    console.log("  --no-convert：跳过转换，直接提交原始 API prompt");
  }

  // ── 2. 参考图在位检查（LoadImage / LoadImageMask 的 image 字段；缺了直接 FAIL 该条，不提交） ──
  const refs = new Set([...refImagesOf(rawPrompt), ...refImagesOf(submitPrompt)]);
  const missingRefs = [...refs].filter((img) => !existsSync(join(INPUT_DIR, img.replace(/^[\\/]+/, ""))));
  if (missingRefs.length) {
    for (const img of missingRefs) console.log(`  缺少参考图：${img}（${join(INPUT_DIR, img)} 不存在）`);
    const reason = `缺少参考图：${missingRefs.join(", ")}（请先放进 ComfyUI input 目录 ${INPUT_DIR}）`;
    return fail(reason, "missing_input");
  }
  if (refs.size) console.log(`  参考图检查：${[...refs].join(", ")} 均在位（${INPUT_DIR}）`);

  // ── 3. POST /prompt ──
  console.log(`  提交 ${Object.keys(submitPrompt).length} 节点 → POST ${COMFY_URL}/prompt`);
  let pid = "";
  try {
    const res = await fetch(`${COMFY_URL}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: submitPrompt, client_id: "prompt-board-check-canvas-e2e" }),
      signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
    });
    const text = await res.text();
    let j = null;
    try {
      j = JSON.parse(text);
    } catch {
      /* 非 JSON 响应，下面按 rejectDetail 兜底 */
    }
    if (!res.ok || !isObj(j) || typeof j.prompt_id !== "string" || !j.prompt_id) {
      const detail = rejectDetail(j, text, res.status);
      const reason = `提交被拒绝：${detail}`;
      console.log(`  ${reason}`);
      return fail(reason, "rejected");
    }
    pid = j.prompt_id;
  } catch (e) {
    const reason = `提交请求异常：${msgOf(e)}`;
    console.log(`  ${reason}`);
    return fail(reason, "submit_error");
  }
  console.log(`  已入队 prompt_id=${pid}，轮询 ${COMFY_URL}/history/${pid}（每 ${POLL_INTERVAL_MS / 1000}s，超时 ${ctx.timeoutSec}s）`);

  // ── 4. 轮询 /history/{pid} 直到 outputs / status_str=error / 超时 ──
  const deadline = Date.now() + ctx.timeoutSec * 1000;
  let entry = null;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(POLL_INTERVAL_MS, left));
    let h = null;
    try {
      const hr = await fetch(`${COMFY_URL}/history/${encodeURIComponent(pid)}`, { signal: AbortSignal.timeout(HISTORY_FETCH_TIMEOUT_MS) });
      if (!hr.ok) continue;
      h = await hr.json();
    } catch {
      continue;
    }
    const e = isObj(h) && h[pid] ? h[pid] : null;
    if (!e) continue;
    const st = e.status && e.status.status_str;
    const completed = !!(e.status && e.status.completed);
    const hasOut = isObj(e.outputs) && Object.keys(e.outputs).length > 0;
    if (st === "error") { entry = e; break; }
    if (completed || st === "success" || (hasOut && st !== "running")) { entry = e; break; }
  }
  if (!entry) {
    const reason = `超时 ${ctx.timeoutSec}s 仍未完成（prompt_id=${pid}）`;
    console.log(`  ${reason}；可加大 --timeout 或检查 ComfyUI 队列 / 日志`);
    return fail(reason, "timeout");
  }

  const st = entry.status && entry.status.status_str;
  if (st === "error") {
    const em = errorMessagesOf(entry);
    const reason = `执行失败：${em || "status_str=error"}`;
    console.log(`  ${reason}`);
    return fail(reason, "exec_error");
  }
  const { images, others } = collectOutputs(entry);
  const otherKeys = [...new Set(others.map((o) => o.key))];
  console.log(`  完成：images=${images.length} otherOutputs=${others.length}${others.length ? `（${otherKeys.join("、")}）` : ""}`);
  if (!images.length) {
    const reason = `执行完成但没有 images 输出（otherOutputs=${others.length}）`;
    console.log(`  ${reason}`);
    return fail(reason, "no_images");
  }

  // ── 5. 产物：默认留在 ComfyUI 输出目录（唯一出图点，不搬移）；设了 SAVE_DIR 才额外拷贝 ──
  const paths = [];
  for (let i = 0; i < images.length; i++) {
    const im = images[i];
    const filename = typeof im.filename === "string" ? im.filename : "";
    const subParts = (typeof im.subfolder === "string" ? im.subfolder : "").split(/[\\/]+/).filter(Boolean);
    const src = join(OUTPUT_DIR, ...subParts, filename);
    paths.push(src);
    if (!existsSync(src)) {
      console.log(`  产物 #${i + 1} 不在预期路径：${src}（history 里 filename 由 ComfyUI 给出）`);
    }
  }
  let copied = 0;
  if (SAVE_DIR) {
    try {
      mkdirSync(SAVE_DIR, { recursive: true });
    } catch (e) {
      const reason = `无法创建产物目录 ${SAVE_DIR}：${msgOf(e)}`;
      console.log(`  ${reason}`);
      return fail(reason, "save_dir_error");
    }
    const badCopies = [];
    for (let i = 0; i < paths.length; i++) {
      const src = paths[i];
      const dst = join(SAVE_DIR, `e2e-${job.tag}-${i + 1}.png`);
      try {
        copyFileSync(src, dst);
        copied += 1;
        console.log(`  拷贝 #${i + 1}：${src} → ${dst}（${statSync(dst).size} B）`);
      } catch (e) {
        badCopies.push(`${images[i]?.filename || "?"}：${msgOf(e)}`);
        console.log(`  拷贝 #${i + 1} 失败：${src} → ${dst}：${msgOf(e)}`);
      }
    }
    if (copied === 0 || badCopies.length) {
      const reason = copied === 0
        ? `图片拷贝失败（images=${images.length}，均未能从 ${OUTPUT_DIR} 拷出）`
        : `图片部分拷贝失败（成功 ${copied}/${images.length}）：${badCopies.join("；")}`;
      console.log(`  ${reason}`);
      return fail(reason, "copy_failed");
    }
  }
  console.log(`  产物：${paths.length} 张图片留在 ComfyUI 输出目录：${paths.join("；")}${SAVE_DIR ? `；已额外拷贝 ${copied} 张到 ${SAVE_DIR}` : ""}；otherOutputs=${others.length}`);
  return { tag: job.tag, ok: true, secs: secs(), images: paths.length, otherOutputs: others.length, otherKeys };
}

// ════════════════════════════════════════════════════════════════════
// 运行器
// ════════════════════════════════════════════════════════════════════

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (opts.errors.length) {
    for (const e of opts.errors) console.error(`参数错误：${e}`);
    console.error(USAGE);
    return 1;
  }

  // 先校验 tag：未知 tag 是参数错误（退出 1），不混进环境 SKIP
  const knownTags = JOBS.map((j) => j.tag);
  let jobs = JOBS;
  if (opts.only.length) {
    const unknown = [...new Set(opts.only.filter((t) => !knownTags.includes(t)))];
    if (unknown.length) {
      console.error(`参数错误：未知 tag：${unknown.join(", ")}；可选：${knownTags.join(", ")}`);
      return 1;
    }
    const want = new Set(opts.only);
    jobs = JOBS.filter((j) => want.has(j.tag));
  }

  // 环境预检：ComfyUI /system_stats + 工作流库目录，不满足就 SKIP（退出 0）
  const pre = await preflight();
  if (!pre.ok) {
    console.log(`SKIP  ${pre.reason}（本脚本是手动 / CI 可选的真机 e2e，不判 FAIL）`);
    console.log("RESULT 0 passed, 0 failed");
    return 0;
  }

  console.log(`ComfyUI：${COMFY_URL}（在线）`);
  console.log(`工作流库：${WORKFLOW_LIB}`);
  console.log(`ComfyUI 输出目录：${OUTPUT_DIR}`);
  console.log(`参考图目录：${INPUT_DIR}`);
  console.log(`产物落点：ComfyUI 输出目录（${OUTPUT_DIR}，不搬移${SAVE_DIR ? `；额外拷贝到 ${SAVE_DIR}` : ""}）`);
  console.log(`将串行跑 ${jobs.length} 条：${jobs.map((j) => `${j.tag}（${j.kind}，约 ${j.estSec}s）`).join("、")}`);
  console.log(`单条轮询超时：${opts.timeoutSec}s`);
  console.log("提示：8G 显存必须串行，别同时开其他出图任务；全套 6 条合计约 17 分钟。");
  if (opts.noConvert) {
    console.log("提交口径：--no-convert，直接提交原始 API prompt（不转换）");
  } else {
    console.log("提交口径：转换后的 API prompt（apiToGraph → buildUiExport → uiToApi，在线 object_info）");
  }

  let objectInfo = null;
  let schemas = null;
  if (!opts.noConvert) {
    const load = await loadObjectInfo();
    if (load.error) {
      console.log(`SKIP  ${load.error}（本脚本是手动 / CI 可选的真机 e2e，不判 FAIL）`);
      console.log("RESULT 0 passed, 0 failed");
      return 0;
    }
    objectInfo = load.oi;
    schemas = buildSchemas(objectInfo);
    console.log(`对象信息：在线 GET ${COMFY_URL}/object_info（${Object.keys(objectInfo).length} 个节点类型）`);
  }
  console.log("");

  const results = [];
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    let r;
    try {
      r = await runJob(job, { timeoutSec: opts.timeoutSec, noConvert: opts.noConvert, objectInfo, schemas });
    } catch (e) {
      r = { tag: job.tag, ok: false, reason: `未捕获异常：${msgOf(e)}`, detail: "uncaught", secs: 0, otherOutputs: 0 };
      console.log(`  未捕获异常：${msgOf(e)}`);
    }
    results.push(r);
    if (i < jobs.length - 1) await sleep(JOB_GAP_MS);
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const totalOthers = results.reduce((n, r) => n + (r.otherOutputs || 0), 0);
  const otherKeySet = new Set(results.flatMap((r) => r.otherKeys || []));

  console.log("");
  console.log("──── 汇总 ────");
  for (const r of results) {
    if (r.ok) console.log(`PASS ${r.tag} (${r.secs}s)`);
    else console.log(`FAIL ${r.tag} ${r.reason} (${r.secs}s)`);
  }
  console.log(`otherOutputs 合计：${totalOthers}${totalOthers ? `（${[...otherKeySet].join("、")}）` : "（无 gifs / videos / audio 等非 images 输出）"}`);
  console.log(`RESULT ${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    if (import.meta.url === pathToFileURL(entry).href) return true;
  } catch {
    /* 落到 realpath 比较 */
  }
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = await main();
}
