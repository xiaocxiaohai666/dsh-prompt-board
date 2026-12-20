/**
 * dsh-prompt-board · 画布共享出图队列（Host 侧）
 *
 * 职责：
 *   画布运行独立于会话——把画布提交的任务留在插件侧排队，再按调度规则
 *   逐个提交给本机 ComfyUI（8G 显存：任何时刻只让 ComfyUI 跑一张我们的任务）。
 *
 * 调度规则（旭已确认）：
 *   1. 单飞：任何时刻最多一个本队列任务在 ComfyUI 运行；正在跑的任务绝不抢占。
 *   2. agent 优先：槽位空出后，agent 通道的任务先于用户通道；同通道 FIFO。
 *   3. 公平上限：只要有用户任务在等待，连续派发 maxAgentBurst（默认 3）个 agent
 *      任务后，下一次派发必须取 1 个用户任务（即使 agent 队列仍非空），
 *      随后重新计数；没有用户等待时 agent 不限。
 *   4. 外部避让：ComfyUI /queue 里任何不属于本队列当前 running 任务的 promptId
 *      （agent 直连 8188、旧画板 /run、ComfyUI 网页端）都视为外部任务，
 *      本调度器等待（不向 ComfyUI 提交排队中的任务），直到 /queue 里只剩自己的任务或清空。
 *   5. 提交失败区分：
 *        - 网络失败/未连接：任务保留在 queued，记 lastError，ticker 下次重试；
 *        - ComfyUI 拒绝（HTTP 非 2xx）：标 error + comfy_rejected（不无限重试）；
 *        - 200 但缺 prompt_id：标 error + comfy_no_prompt_id。
 *   6. 持久化：状态写 stateFile（tmp + rename），重启后与 /queue、/history 对账。
 *
 * 设计约束：ESM、无第三方依赖；所有网络/磁盘异常一律降级为 warn + lastError，
 * 不让异常冒泡到 Host，也不让 tick 悬挂请求。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

const TERMINAL = new Set(["done", "error", "canceled", "lost"]);
const MAX_RECENT = 20;
const MAX_WARNINGS = 20;
const MAX_LABEL = 200;
const MAX_ERROR_TEXT = 300;

const T_SUBMIT_MS = 15000;
const T_QUEUE_MS = 5000;
const T_HISTORY_MS = 6000;
const T_CANCEL_MS = 8000;
/** 外部任务避让超过 10 分钟视为长时间阻塞，快照里打 stale 标记供前端提示。 */
const WAIT_EXTERNAL_WARN_MS = 10 * 60 * 1000;

function qerr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function randHex(n) {
  return randomUUID().replace(/-/g, "").slice(0, n);
}

/** 固定时钟（测试注入 now）与默认 Date.now 的统一入口。 */
function makeNow(now) {
  if (typeof now === "function") {
    return () => {
      try {
        const v = Number(now());
        return Number.isFinite(v) ? v : Date.now();
      } catch {
        return Date.now();
      }
    };
  }
  if (typeof now === "number" && Number.isFinite(now)) return () => now;
  return () => Date.now();
}

function normalizeWarnings(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (item === undefined || item === null) continue;
    const s = String(typeof item === "object" ? (item.message || JSON.stringify(item)) : item).trim();
    if (s) out.push(s.slice(0, 300));
    if (out.length >= MAX_WARNINGS) break;
  }
  return out;
}

/** 只保留 meta 里的短标量摘要（不把大对象/整段 apiPrompt 塞进快照）。 */
function summarizeMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(meta)) {
    if (n >= 12) break;
    if (v === undefined || v === null) continue;
    if (typeof v === "string") {
      const s = v.trim();
      if (!s) continue;
      out[k] = s.slice(0, 120);
      n += 1;
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
      n += 1;
    }
  }
  return n ? out : undefined;
}

function normalizeImages(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const img of list) {
    if (!img || typeof img !== "object") continue;
    if (img.filename === undefined || img.filename === null || img.filename === "") continue;
    out.push({
      filename: String(img.filename),
      subfolder: img.subfolder === undefined || img.subfolder === null ? "" : String(img.subfolder),
      type: img.type === undefined || img.type === null ? "output" : String(img.type),
    });
  }
  return out;
}

/** 恢复磁盘里的 progress：只留安全标量，percent 限 0-100 且非 NaN。 */
function normalizeProgress(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return undefined;
  const out = {};
  if (typeof p.state === "string") out.state = p.state.slice(0, 40);
  if (typeof p.nodeId === "string") out.nodeId = p.nodeId.slice(0, 80);
  if (typeof p.nodeType === "string") out.nodeType = p.nodeType.slice(0, 80);
  const step = Number(p.step);
  if (Number.isFinite(step)) out.step = step;
  const total = Number(p.total);
  if (Number.isFinite(total)) out.total = total;
  const pct = Number(p.percent);
  if (Number.isFinite(pct)) out.percent = Math.max(0, Math.min(100, pct));
  if (Array.isArray(p.doneNodes)) {
    out.doneNodes = p.doneNodes.filter((x) => typeof x === "string").slice(0, 200);
  }
  const started = Number(p.startedAt);
  if (Number.isFinite(started)) out.startedAt = started;
  const updated = Number(p.updatedAt);
  if (Number.isFinite(updated)) out.updatedAt = updated;
  return Object.keys(out).length ? out : undefined;
}

/** 从 /queue 响应里取出所有 promptId（兼容数组行 [n, promptId, ...] 与对象行 { prompt_id }）。 */
function queueIdsOf(data) {
  if (!data || typeof data !== "object") return [];
  const out = [];
  for (const key of ["queue_running", "queue_pending"]) {
    const rows = Array.isArray(data[key]) ? data[key] : [];
    for (const row of rows) {
      let id = "";
      if (Array.isArray(row)) id = row[1];
      else if (row && typeof row === "object") id = row.prompt_id || row.promptId || row.id;
      if (id !== undefined && id !== null && String(id)) out.push(String(id));
    }
  }
  return out;
}

/** 从 /history/{id} 响应里取出该 promptId 的历史条目（也兼容直接返回条目对象的假实现）。 */
function historyEntryOf(data, promptId) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (promptId && data[promptId] && typeof data[promptId] === "object") return data[promptId];
  if (data.outputs || data.status) return data;
  return null;
}

function historyImagesOf(entry) {
  const out = [];
  const outputs = entry && entry.outputs && typeof entry.outputs === "object" ? entry.outputs : {};
  for (const output of Object.values(outputs)) {
    const imgs = output && Array.isArray(output.images) ? output.images : [];
    for (const img of imgs) {
      if (!img || typeof img !== "object") continue;
      if (img.filename === undefined || img.filename === null || img.filename === "") continue;
      out.push({
        filename: String(img.filename),
        subfolder: img.subfolder === undefined || img.subfolder === null ? "" : String(img.subfolder),
        type: img.type === undefined || img.type === null ? "output" : String(img.type),
      });
    }
  }
  return out;
}

/** 历史条目是否表示失败；失败时返回人读信息，成功返回空串。 */
function historyErrorOf(entry) {
  const status = entry && entry.status && typeof entry.status === "object" ? entry.status : null;
  const msgs = status && Array.isArray(status.messages) ? status.messages : [];
  let execError = null;
  let interrupted = false;
  for (const m of msgs) {
    if (!Array.isArray(m)) continue;
    if (m[0] === "execution_error") execError = m[1] && typeof m[1] === "object" ? m[1] : {};
    else if (m[0] === "execution_interrupted") interrupted = true;
  }
  if (status && status.status_str === "error") {
    if (execError) {
      const detail = String(execError.exception_message || execError.exception_type || "").trim();
      return (detail ? `ComfyUI 执行失败：${detail}` : "ComfyUI 执行失败（execution_error）").slice(0, 500);
    }
    if (interrupted) return "任务被中断（execution_interrupted）";
    return "ComfyUI 执行失败（status=error）";
  }
  if (execError) {
    const detail = String(execError.exception_message || execError.exception_type || "").trim();
    return (detail ? `ComfyUI 执行失败：${detail}` : "ComfyUI 执行失败（execution_error）").slice(0, 500);
  }
  return "";
}

export function createCanvasQueue({
  stateFile,
  getComfyUrl,
  maxAgentBurst = 3,
  maxQueued = 20,
  fetchImpl,
  trackerFactory,
  logger,
  now,
  autoTick = true,
  pollMs = 1000,
} = {}) {
  const nowMs = makeNow(now);
  const burstRaw = Number(maxAgentBurst);
  const burst = Number.isFinite(burstRaw) && burstRaw >= 0 ? Math.floor(burstRaw) : 3;
  const capRaw = Number(maxQueued);
  const cap = Number.isFinite(capRaw) && capRaw >= 0 ? Math.floor(capRaw) : 20;
  const pollInterval = Number.isFinite(Number(pollMs)) && Number(pollMs) > 0 ? Number(pollMs) : 1000;

  const targetFile = typeof stateFile === "string" && stateFile.trim() ? stateFile : "";

  /** queued jobs，按入队顺序（同通道 FIFO 靠 filter 保持相对顺序）。 */
  const pending = [];
  /** 当前唯一在跑的 job（或 null）。 */
  let running = null;
  /** 最近终态 job，新的在前，最多 MAX_RECENT 条。 */
  const recent = [];
  /** 连续派发的 agent 任务数（公平上限计数）。 */
  let consecutiveAgent = 0;
  /** 最近一次检查 /queue 时是否被外部任务挡住（快照里只在有等待任务时暴露）。 */
  let waitingExternal = false;
  /** 被外部任务挡住的开始时刻（ms）；0 表示当前未被挡住。 */
  let waitingSince = 0;
  /** 最近一次挡住本队列的外部 promptId（快照暴露，便于人工排查）。 */
  let lastExternalIds = [];
  /** 最近一次失败的人读原因（快照 lastError）。 */
  let lastError;
  let updatedAt = nowMs();

  let ticking = false;
  let disposed = false;
  let initPromise = null;
  let ticker = null;
  let tracker; // undefined=未尝试，null=不可用
  let trackerPromise = null;
  let writeChain = Promise.resolve();

  // ── 小工具 ────────────────────────────────────────────────────────────────
  function logWarn(msg) {
    try {
      if (logger && typeof logger.warn === "function") logger.warn(`[canvas-queue] ${msg}`);
      else if (typeof logger === "function") logger(`[canvas-queue] ${msg}`);
      else if (logger && typeof logger.info === "function") logger.info(`[canvas-queue] ${msg}`);
    } catch {
      /* 日志失败不能影响队列 */
    }
  }

  function comfyBase() {
    let v = "";
    try {
      v = typeof getComfyUrl === "function" ? String(getComfyUrl() || "") : "";
    } catch {
      v = "";
    }
    v = v.trim().replace(/\/+$/, "");
    if (!v) return "http://127.0.0.1:8188";
    return v;
  }

  function newJobId() {
    return `job_${nowMs().toString(36)}_${randHex(8)}`;
  }

  // ── HTTP（全部带超时、不抛网络异常） ────────────────────────────────────────
  function fetchWithTimeout(url, init, timeoutMs) {
    const f = typeof fetchImpl === "function"
      ? fetchImpl
      : (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
    if (!f) return Promise.reject(new Error("当前环境没有 fetch"));
    const ctrl = new AbortController();
    let timer = setTimeout(() => {
      try { ctrl.abort(); } catch { /* 已中断 */ }
    }, Math.max(1, timeoutMs));
    if (typeof timer.unref === "function") timer.unref();
    let p;
    try {
      p = f(url, Object.assign({}, init || {}, { signal: ctrl.signal }));
    } catch (e) {
      p = Promise.reject(e);
    }
    return Promise.resolve(p).then(
      (res) => { clearTimeout(timer); return res; },
      (e) => { clearTimeout(timer); throw e; },
    );
  }

  async function readResponseText(res) {
    try {
      if (res && typeof res.text === "function") {
        const t = await res.text();
        return typeof t === "string" ? t : String(t === undefined || t === null ? "" : t);
      }
    } catch {
      /* 退回 json() */
    }
    try {
      if (res && typeof res.json === "function") {
        const d = await res.json();
        return JSON.stringify(d === undefined ? null : d);
      }
    } catch {
      /* 响应体不可读 */
    }
    return "";
  }

  /** 一次 HTTP 往返：永不 throw；网络失败返回 { network:true, error }。 */
  async function requestJson(url, init, timeoutMs) {
    let res;
    try {
      res = await fetchWithTimeout(url, init, timeoutMs);
    } catch (e) {
      const aborted = e && (e.name === "AbortError" || e.name === "TimeoutError");
      return {
        ok: false,
        network: true,
        timedOut: !!aborted,
        status: 0,
        error: aborted
          ? `请求超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`
          : `连不上 ComfyUI：${String((e && e.message) || e)}`,
      };
    }
    const text = await readResponseText(res);
    let data = null;
    if (text && text.trim()) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    const status = Number(res && res.status) || 0;
    const ok = res && typeof res.ok === "boolean" ? res.ok : status >= 200 && status < 300;
    return { ok, network: false, status, text, data };
  }

  function getQueue() {
    return requestJson(`${comfyBase()}/queue`, { method: "GET" }, T_QUEUE_MS);
  }

  function getHistory(promptId) {
    return requestJson(`${comfyBase()}/history/${encodeURIComponent(promptId)}`, { method: "GET" }, T_HISTORY_MS);
  }

  // ── 进度跟踪器（可选增强；失败静默降级） ────────────────────────────────────
  async function ensureTracker() {
    if (tracker !== undefined) {
      if (tracker && typeof tracker.setBaseUrl === "function") {
        try { tracker.setBaseUrl(comfyBase()); } catch { /* 地址没变或已释放 */ }
      }
      return tracker;
    }
    if (!trackerPromise) {
      trackerPromise = (async () => {
        try {
          let t = null;
          if (trackerFactory && typeof trackerFactory === "object") t = trackerFactory;
          else if (typeof trackerFactory === "function") t = await trackerFactory({ baseUrl: comfyBase() });
          else {
            const mod = await import("./progress.js");
            if (mod && typeof mod.createProgressTracker === "function") {
              t = mod.createProgressTracker({ baseUrl: comfyBase() });
            }
          }
          if (disposed) {
            // 初始化在途时服务已释放：不要把 tracker 建出来又泄漏掉
            try { if (t && typeof t.dispose === "function") await t.dispose(); } catch { /* 已释放 */ }
            tracker = null;
            return null;
          }
          tracker = t && typeof t === "object" ? t : null;
        } catch (e) {
          logWarn(`进度跟踪器不可用（降级运行）：${String((e && e.message) || e)}`);
          tracker = null;
        }
        return tracker;
      })();
    }
    return trackerPromise;
  }

  /** 统一维护"被外部任务挡住"的状态与起点，供快照暴露等待时长。 */
  function setWaitingExternal(on) {
    if (on) {
      if (!waitingSince) waitingSince = nowMs();
    } else {
      waitingSince = 0;
      lastExternalIds = [];
    }
    waitingExternal = !!on;
  }

  function liveProgress(job) {
    if (!job || !job.promptId) return null;
    const t = tracker;
    if (!t || typeof t.get !== "function") return null;
    try {
      const p = t.get(job.promptId);
      if (!p || typeof p !== "object") return null;
      // progress.js 的 percent 只由 executed 节点数算；WS 断线或节点表未建时它恒为 0，
      // 但只要 WS 收到过 progress 事件，step/total 仍有效。这里在不改 progress.js
      // （旧画板共用）的前提下用采样步数补一个可显示的 percent。
      if ((!Number.isFinite(p.percent) || p.percent <= 0)
          && Number.isFinite(p.step) && p.step > 0
          && Number.isFinite(p.total) && p.total > 0) {
        return { ...p, percent: Math.max(1, Math.min(100, Math.round((p.step / p.total) * 100))) };
      }
      return p;
    } catch {
      return null;
    }
  }

  // ── 公平规则 ──────────────────────────────────────────────────────────────
  /** 模拟「从当前起，接下来实际派发顺序」（用于 pending 的 position 与下一次选择）。 */
  function dispatchOrder() {
    const agentQ = pending.filter((j) => j.source === "agent");
    const userQ = pending.filter((j) => j.source !== "agent");
    let ca = consecutiveAgent;
    let ai = 0;
    let ui = 0;
    const out = [];
    while (ai < agentQ.length || ui < userQ.length) {
      let takeAgent;
      if (ui < userQ.length && ca >= burst) takeAgent = false;
      else takeAgent = ai < agentQ.length;
      if (takeAgent) {
        out.push(agentQ[ai]);
        ai += 1;
        ca += 1;
      } else {
        out.push(userQ[ui]);
        ui += 1;
        ca = 0;
      }
    }
    return out;
  }

  function pickNext() {
    const agentQ = pending.filter((j) => j.source === "agent");
    const userQ = pending.filter((j) => j.source !== "agent");
    if (!agentQ.length && !userQ.length) return null;
    if (userQ.length && consecutiveAgent >= burst) return userQ[0];
    if (agentQ.length) return agentQ[0];
    return userQ[0];
  }

  // ── 快照 / 视图 ────────────────────────────────────────────────────────────
  function publicJob(job) {
    if (!job) return null;
    const o = {
      jobId: job.jobId,
      source: job.source,
      label: job.label || "",
      status: job.status,
    };
    if (job.status === "queued") {
      const pos = dispatchOrder().indexOf(job) + 1;
      if (pos > 0) o.position = pos;
    }
    if (job.promptId) o.promptId = job.promptId;
    o.createdAt = job.createdAt || 0;
    if (job.startedAt) o.startedAt = job.startedAt;
    if (job.finishedAt) o.finishedAt = job.finishedAt;
    if (job.error) o.error = job.error;
    if (job.errorCode) o.errorCode = job.errorCode;
    if (Array.isArray(job.images) && job.images.length) o.images = job.images;
    if (Array.isArray(job.warnings) && job.warnings.length) o.warnings = job.warnings.slice(0, 5);
    return o;
  }

  function snapshot() {
    const order = dispatchOrder();
    let runSnap = null;
    if (running) {
      const progress = liveProgress(running) || (running.progress && typeof running.progress === "object" ? running.progress : null);
      runSnap = {
        jobId: running.jobId,
        source: running.source,
        label: running.label || "",
        status: running.status,
        promptId: running.promptId || "",
        createdAt: running.createdAt || 0,
        startedAt: running.startedAt || 0,
        progress: progress || null,
        images: Array.isArray(running.images) ? running.images : [],
      };
      if (Array.isArray(running.warnings) && running.warnings.length) runSnap.warnings = running.warnings.slice(0, 5);
    }
    const pendingSnap = order.map((j, i) => {
      const o = {
        jobId: j.jobId,
        source: j.source,
        label: j.label || "",
        position: i + 1,
        createdAt: j.createdAt || 0,
      };
      if (Array.isArray(j.warnings) && j.warnings.length) o.warnings = j.warnings.slice(0, 5);
      return o;
    });
    const recentSnap = recent.slice(0, MAX_RECENT).map((j) => {
      const o = {
        jobId: j.jobId,
        source: j.source,
        label: j.label || "",
        status: j.status,
        promptId: j.promptId || "",
        images: Array.isArray(j.images) ? j.images : [],
        createdAt: j.createdAt || 0,
        startedAt: j.startedAt || 0,
        finishedAt: j.finishedAt || 0,
      };
      if (j.error) o.error = j.error;
      if (j.errorCode) o.errorCode = j.errorCode;
      if (Array.isArray(j.warnings) && j.warnings.length) o.warnings = j.warnings.slice(0, 5);
      const meta = summarizeMeta(j.meta);
      if (meta) o.meta = meta;
      return o;
    });
    const agentQueued = pending.reduce((n, j) => n + (j.source === "agent" ? 1 : 0), 0);
    const externallyBlocked = !!(waitingExternal && pending.length > 0);
    const waitMs = externallyBlocked ? Math.max(0, nowMs() - waitingSince) : 0;
    const snap = {
      updatedAt,
      comfyUrl: comfyBase(),
      running: runSnap,
      pending: pendingSnap,
      recent: recentSnap,
      counts: { queued: pending.length, agentQueued, userQueued: pending.length - agentQueued },
      waitingExternal: externallyBlocked,
      ...(externallyBlocked
        ? {
            waitingExternalMs: waitMs,
            waitingExternalStale: waitMs >= WAIT_EXTERNAL_WARN_MS,
            waitingPromptIds: lastExternalIds.slice(0, 20),
          }
        : {}),
      fairness: { maxAgentBurst: burst, consecutiveAgent },
    };
    if (lastError) snap.lastError = lastError;
    return snap;
  }

  // ── 持久化 ────────────────────────────────────────────────────────────────
  function serializeJob(job, withPrompt) {
    const o = {
      jobId: job.jobId,
      source: job.source,
      label: job.label || "",
      status: job.status,
      createdAt: job.createdAt || 0,
    };
    if (job.promptId) o.promptId = job.promptId;
    if (job.startedAt) o.startedAt = job.startedAt;
    if (job.finishedAt) o.finishedAt = job.finishedAt;
    if (job.error) o.error = job.error;
    if (job.errorCode) o.errorCode = job.errorCode;
    if (Array.isArray(job.images) && job.images.length) o.images = job.images;
    if (Array.isArray(job.warnings) && job.warnings.length) o.warnings = job.warnings;
    const meta = summarizeMeta(job.meta);
    if (meta) o.meta = meta;
    if (withPrompt && job.apiPrompt && typeof job.apiPrompt === "object") o.apiPrompt = job.apiPrompt;
    return o;
  }

  function statePayload() {
    const jobs = [];
    if (running) jobs.push(serializeJob(running, true));
    for (const j of pending) jobs.push(serializeJob(j, true));
    return {
      version: 1,
      jobs,
      recent: recent.slice(0, MAX_RECENT).map((j) => serializeJob(j, false)),
      consecutiveAgent,
      savedAt: nowMs(),
    };
  }

  /** 落盘（串行链 + tmp/rename）；任何失败只 warn 不抛。 */
  function persist() {
    if (!targetFile) return writeChain;
    let payload;
    try {
      payload = JSON.stringify(statePayload());
    } catch (e) {
      logWarn(`序列化队列状态失败：${String((e && e.message) || e)}`);
      return writeChain;
    }
    writeChain = writeChain
      .then(async () => {
        try {
          await mkdir(dirname(targetFile), { recursive: true });
          const tmp = `${targetFile}.tmp-${process.pid}-${randHex(6)}`;
          await writeFile(tmp, payload, "utf8");
          await rename(tmp, targetFile);
        } catch (e) {
          logWarn(`写队列状态失败：${String((e && e.message) || e)}`);
        }
      })
      .catch(() => { /* 链上异常已吞，保持后续可写 */ });
    return writeChain;
  }

  // ── 终态结算 ──────────────────────────────────────────────────────────────
  function pushRecent(job) {
    // 终态不再需要整份 apiPrompt（很大），内存里也释放掉
    try { delete job.apiPrompt; } catch { job.apiPrompt = undefined; }
    delete job._misses;
    delete job.lastError;
    recent.unshift(job);
    if (recent.length > MAX_RECENT) recent.length = MAX_RECENT;
  }

  function settle(job, status, extra) {
    if (!job) return;
    job.status = status;
    if (extra && typeof extra === "object") Object.assign(job, extra);
    job.finishedAt = nowMs();
    if (!Array.isArray(job.images)) job.images = [];
    if (job.progress) job.progress = undefined;
    if (running === job) running = null;
    const i = pending.indexOf(job);
    if (i >= 0) pending.splice(i, 1);
    pushRecent(job);
    if (!pending.length) setWaitingExternal(false);
    updatedAt = nowMs();
  }

  function applyHistory(job, entry) {
    const images = normalizeImages(historyImagesOf(entry));
    const err = historyErrorOf(entry);
    const extra = { images };
    if (err) {
      extra.errorCode = "comfy_error";
      extra.error = err;
    }
    settle(job, err ? "error" : "done", extra);
  }

  /**
   * 提交在途被取消时 ComfyUI 可能已经收下 prompt：用返回的 prompt_id 补发取消，
   * 并把 promptId 记回 job（此时 job 已在 recent）供对账/人工排查。
   */
  async function cancelGhostPrompt(base, promptId, job) {
    try {
      const url = `${base}/api/jobs/${encodeURIComponent(promptId)}/cancel`;
      const r = await requestJson(url, { method: "POST" }, T_CANCEL_MS);
      if (job) {
        job.promptId = promptId;
        const ok = !!(r && !r.network && r.data && r.data.cancelled === true);
        job.errorCode = "canceled_after_submit";
        job.error = String(r && r.network
          ? `提交后被取消，补发取消失败（${r.error || "网络错误"}），ComfyUI prompt_id=${promptId}`
          : `提交后被取消，已补发取消（prompt_id=${promptId}，cancelled=${ok}）`).slice(0, MAX_ERROR_TEXT);
        updatedAt = nowMs();
        await persist();
      }
    } catch (e) {
      logWarn(`补发取消幽灵任务失败（prompt_id=${promptId}）：${String((e && e.message) || e)}`);
    }
  }

  // ── 提交与轮询 ────────────────────────────────────────────────────────────
  async function submitJob(job) {
    const base = comfyBase();
    const trackerInst = await ensureTracker();
    // 等待期间任务可能已被取消/移出 pending：绝不再提交或改写终态
    if (disposed || !pending.includes(job)) return false;
    let clientId = "";
    if (trackerInst && typeof trackerInst.clientId === "string" && trackerInst.clientId) clientId = trackerInst.clientId;
    if (!clientId) clientId = randomUUID().replace(/-/g, "");

    const r = await requestJson(
      `${base}/prompt`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: job.apiPrompt, client_id: clientId }),
      },
      T_SUBMIT_MS,
    );

    // 提交在途时任务被取消：ComfyUI 那边可能已收下，不能再改回 running。
    // 必须拿返回的 prompt_id 补发取消，否则留下无人认领的幽灵任务，
    // 下一轮 dispatchOnce 还会把它当外部任务把队列卡住。
    if (!pending.includes(job)) {
      const ghostPid = r && r.data && typeof r.data.prompt_id === "string" && r.data.prompt_id
        ? r.data.prompt_id : "";
      if (ghostPid) await cancelGhostPrompt(base, ghostPid, job);
      return false;
    }

    if (r.network) {
      // 网络失败/离线：保持 queued，等 ticker 下次重试（不丢任务）
      const msg = r.error || "连不上 ComfyUI";
      job.lastError = msg;
      lastError = msg;
      logWarn(`提交任务失败（保留在队列等待重试）：${msg}`);
      return false;
    }

    if (!r.ok) {
      // ComfyUI 明确拒绝（400 校验失败等）：标 error，不无限重试明显无效的 prompt
      const summary = String(r.text || "").replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_TEXT);
      const err = `ComfyUI 拒绝了任务（HTTP ${r.status || "?"}）${summary ? `：${summary}` : ""}`;
      settle(job, "error", { errorCode: "comfy_rejected", error: err, images: [] });
      lastError = err;
      await persist();
      return false;
    }

    const data = r.data;
    if (!data || typeof data !== "object" || typeof data.prompt_id !== "string" || !data.prompt_id) {
      const summary = String(r.text || "").replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_TEXT);
      const err = `ComfyUI 接受了请求但没有返回 prompt_id${summary ? `：${summary}` : ""}`;
      settle(job, "error", { errorCode: "comfy_no_prompt_id", error: err, images: [] });
      lastError = err;
      await persist();
      return false;
    }

    // 成功：从 pending 移入 running；成功后同一 tick 不再提交第二张
    const i = pending.indexOf(job);
    if (i >= 0) pending.splice(i, 1);
    job.status = "running";
    job.promptId = data.prompt_id;
    job.startedAt = nowMs();
    delete job.finishedAt;
    delete job.error;
    delete job.errorCode;
    delete job.lastError;
    delete job._misses;
    job.images = [];
    job.progress = undefined;
    running = job;
    if (job.source === "agent") consecutiveAgent += 1;
    else consecutiveAgent = 0;
    if (trackerInst && typeof trackerInst.setWorkflow === "function") {
      try { await trackerInst.setWorkflow(job.promptId, job.apiPrompt); } catch { /* 进度是增强项 */ }
    }
    lastError = undefined;
    updatedAt = nowMs();
    await persist();
    return true;
  }

  async function pollRunning() {
    const job = running;
    if (!job) return;

    const q = await getQueue();
    if (running !== job || disposed) return;
    if (q.network || !q.ok) {
      lastError = q.error || `获取 ComfyUI 队列失败（HTTP ${q.status || "?"}）`;
      logWarn(`轮询 /queue 失败：${lastError}`);
      return;
    }
    const ids = queueIdsOf(q.data);
    const ext = ids.filter((id) => id !== job.promptId);
    lastExternalIds = ext.slice(0, 20);
    setWaitingExternal(pending.length > 0 && ext.length > 0);

    if (job.promptId && ids.includes(job.promptId)) {
      // 还在 ComfyUI 队列里（运行或等待）：保持 running，刷新进度
      job._misses = 0;
      const p = liveProgress(job);
      if (p) job.progress = p;
      return;
    }

    const pid = job.promptId || "";
    if (!pid) {
      settle(job, "lost", { errorCode: "job_lost", error: "任务缺少 promptId，无法对账，标记为丢失", images: [] });
      await persist();
      return;
    }

    // 不在 queue 里 → 查 /history 确认终态
    const h = await getHistory(pid);
    if (running !== job || disposed) return;
    if (h.network) {
      lastError = h.error || "获取 ComfyUI 历史失败";
      logWarn(`轮询 /history 失败：${lastError}`);
      return;
    }
    if (!h.ok && h.status !== 404) {
      lastError = `获取 ComfyUI 历史失败（HTTP ${h.status || "?"}）`;
      return;
    }
    const entry = h.ok ? historyEntryOf(h.data, pid) : null;
    if (entry) {
      job._misses = 0;
      applyHistory(job, entry);
      lastError = undefined;
      await persist();
      return;
    }

    // history 404 或条目缺失：可能刚出队、历史还没写入；连续 2 个 tick 都找不到才判 lost
    job._misses = (Number(job._misses) || 0) + 1;
    if (job._misses >= 2) {
      settle(job, "lost", {
        errorCode: "job_lost",
        error: "任务已不在 ComfyUI 队列与历史中（可能被外部清空/移除了），标记为丢失",
        images: [],
      });
      lastError = "有任务在 ComfyUI 队列与历史中都找不到了，已标记为丢失";
      await persist();
    }
  }

  async function dispatchOnce() {
    if (!pending.length) {
      setWaitingExternal(false);
      return;
    }
    const q = await getQueue();
    if (q.network || !q.ok) {
      // ComfyUI 离线：保留 queued，跳过本轮
      lastError = q.error || `获取 ComfyUI 队列失败（HTTP ${q.status || "?"}）`;
      logWarn(`调度前检查 /queue 失败：${lastError}`);
      return;
    }
    const ids = queueIdsOf(q.data);
    // 本分支 running 必为 null：队列里任何 promptId 都是外部任务（旧画板 /run、agent 直连、网页端）
    const ext = running ? ids.filter((id) => id !== running.promptId) : ids;
    lastExternalIds = ext.slice(0, 20);
    if (ext.length) {
      setWaitingExternal(true);
      return;
    }
    setWaitingExternal(false);
    const job = pickNext();
    if (!job) return;
    await submitJob(job);
  }

  // ── 定时器 ────────────────────────────────────────────────────────────────
  function kick() {
    if (!autoTick || disposed) return;
    queueMicrotask(() => {
      if (!disposed) void tick();
    });
  }

  function startTicker() {
    if (!autoTick || disposed || ticker) return;
    ticker = setInterval(() => {
      if (disposed) return;
      if (!running && !pending.length) return;
      void tick();
    }, pollInterval);
    if (typeof ticker.unref === "function") ticker.unref();
  }

  // ── 对外接口 ──────────────────────────────────────────────────────────────
  async function tick() {
    if (disposed || ticking) return;
    ticking = true;
    try {
      if (running) {
        // 有 running：本轮只做对账/轮询，完成后下一 tick 再派发（单飞、状态可预期）
        await pollRunning();
        return;
      }
      if (!pending.length) {
        setWaitingExternal(false);
        return;
      }
      await dispatchOnce();
    } catch (e) {
      lastError = String((e && e.message) || e);
      logWarn(`调度循环异常（已吞，下次 tick 重试）：${lastError}`);
    } finally {
      ticking = false;
    }
  }

  async function enqueue(args) {
    if (disposed) throw qerr("disposed", "队列服务已释放");
    // 首次 enqueue 可能早于 init() 的 loadState 完成（服务构造时就发起 init，
    // 前端/agent 可能几毫秒内就提交）。不等它的话，loadState 会把磁盘里的旧任务
    // 追加进 pending，与刚入队的任务混在一起、甚至重复计数。等一次就好。
    if (initPromise) {
      try { await initPromise; } catch { /* init 内部已吞，降级继续 */ }
    }
    const a = args && typeof args === "object" ? args : {};
    const source = a.source === undefined || a.source === null || a.source === "" ? "user" : a.source;
    if (source !== "user" && source !== "agent") {
      throw qerr("bad_source", "source 只能是 user 或 agent");
    }
    const apiPrompt = a.apiPrompt;
    if (!apiPrompt || typeof apiPrompt !== "object" || Array.isArray(apiPrompt)) {
      throw qerr("bad_api_prompt", "apiPrompt 必须是一个对象");
    }
    if (pending.length >= cap) {
      throw qerr("queue_full", `队列已满（上限 ${cap} 个等待任务），请等待或先取消一些任务`);
    }

    const used = new Set();
    for (const j of pending) used.add(j.jobId);
    if (running) used.add(running.jobId);
    for (const j of recent) used.add(j.jobId);
    let jobId = newJobId();
    while (used.has(jobId)) jobId = newJobId();

    const job = {
      jobId,
      source,
      label: String(a.label === undefined || a.label === null ? "" : a.label).trim().slice(0, MAX_LABEL),
      apiPrompt,
      meta: a.meta && typeof a.meta === "object" && !Array.isArray(a.meta) ? a.meta : {},
      status: "queued",
      createdAt: nowMs(),
      images: [],
      warnings: normalizeWarnings(a.warnings),
    };
    pending.push(job);
    updatedAt = nowMs();
    await persist();
    if (autoTick) kick();
    return publicJob(job);
  }

  async function cancelRunning(job) {
    const pid = job.promptId || "";
    if (!pid) {
      settle(job, "canceled", { images: Array.isArray(job.images) ? job.images : [] });
      await persist();
      if (autoTick) kick();
      return { canceled: true, job: publicJob(job) };
    }
    const url = `${comfyBase()}/api/jobs/${encodeURIComponent(pid)}/cancel`;
    const r = await requestJson(url, { method: "POST" }, T_CANCEL_MS);
    if (r.network) {
      return { canceled: false, code: "cancel_failed", message: r.error || "取消请求失败" };
    }
    if (r.status === 404) {
      // 老版本 ComfyUI 没有这个端点：不假装成功
      return { canceled: false, code: "cancel_unsupported", job: publicJob(job) };
    }
    if (!r.ok) {
      return { canceled: false, code: "cancel_failed", message: `ComfyUI 返回 HTTP ${r.status || "?"}` };
    }
    const data = r.data;
    const cancelled = !!(data && typeof data === "object" && data.cancelled === true);
    if (running !== job) {
      // 取消请求在途时 tick 已把任务结算
      return { canceled: false, code: "not_running", job: publicJob(job) };
    }
    if (cancelled) {
      settle(job, "canceled", { images: Array.isArray(job.images) ? job.images : [] });
      await persist();
      if (autoTick) kick();
      return { canceled: true, job: publicJob(job) };
    }
    // 200 但 cancelled !== true：任务已经不在运行（多半刚好跑完）。对账一次历史，不假装取消成功。
    const h = await getHistory(pid);
    if (h.ok && running === job) {
      const entry = historyEntryOf(h.data, pid);
      if (entry) {
        applyHistory(job, entry);
        lastError = undefined;
        await persist();
        if (autoTick) kick();
      }
    }
    return { canceled: false, code: "not_running", job: publicJob(job) };
  }

  async function cancel(jobId) {
    const id = String(jobId === undefined || jobId === null ? "" : jobId).trim();
    if (!id) return { canceled: false, code: "unknown_job" };

    const idx = pending.findIndex((j) => j.jobId === id);
    if (idx >= 0) {
      const job = pending[idx];
      pending.splice(idx, 1);
      settle(job, "canceled", { images: [] });
      await persist();
      if (autoTick) kick();
      return { canceled: true, job: publicJob(job) };
    }
    if (running && running.jobId === id) {
      return cancelRunning(running);
    }
    return { canceled: false, code: "unknown_job" };
  }

  // ── 初始化 / 恢复 / 对账 ──────────────────────────────────────────────────
  function numOr(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  async function loadState() {
    if (!targetFile) return;
    let text = "";
    try {
      text = await readFile(targetFile, "utf8");
    } catch (e) {
      if (e && e.code !== "ENOENT") logWarn(`读取队列状态失败（按空状态启动）：${String(e.message || e)}`);
      return;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      logWarn(`队列状态文件损坏，已忽略并重建：${String(e && e.message ? e.message : e)}`);
      return;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      logWarn("队列状态文件格式异常，已忽略并重建");
      return;
    }
    if (data.version !== 1) {
      logWarn(`队列状态文件版本不兼容（期望 1，实际 ${String(data.version)}），已忽略并重建`);
      return;
    }

    const rawJobs = Array.isArray(data.jobs) ? data.jobs : [];
    for (const raw of rawJobs) {
      if (!raw || typeof raw !== "object") continue;
      const apiPrompt = raw.apiPrompt;
      if (!apiPrompt || typeof apiPrompt !== "object" || Array.isArray(apiPrompt)) continue;
      const job = {
        jobId: String(raw.jobId || newJobId()),
        source: raw.source === "agent" ? "agent" : "user",
        label: String(raw.label || "").trim().slice(0, MAX_LABEL),
        apiPrompt,
        meta: raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta) ? raw.meta : {},
        status: raw.status === "running" ? "running" : "queued",
        createdAt: numOr(raw.createdAt, nowMs()),
        images: normalizeImages(raw.images),
        warnings: normalizeWarnings(raw.warnings),
      };
      if (raw.promptId) job.promptId = String(raw.promptId);
      if (raw.startedAt) job.startedAt = numOr(raw.startedAt, 0);
      const restoredProgress = normalizeProgress(raw.progress);
      if (restoredProgress) job.progress = restoredProgress;
      if (job.status === "running") {
        if (running) {
          // 只允许一个 running：多余的降级为 queued，交给 tick 对账/重试
          job.status = "queued";
          delete job.promptId;
          delete job.startedAt;
          delete job.progress;
          pending.push(job);
        } else {
          running = job;
        }
      } else {
        pending.push(job);
      }
    }

    const rawRecent = Array.isArray(data.recent) ? data.recent : [];
    for (const raw of rawRecent) {
      if (!raw || typeof raw !== "object") continue;
      if (!TERMINAL.has(raw.status)) continue;
      if (recent.length >= MAX_RECENT) break;
      const item = {
        jobId: String(raw.jobId || newJobId()),
        source: raw.source === "agent" ? "agent" : "user",
        label: String(raw.label || "").trim().slice(0, MAX_LABEL),
        status: raw.status,
        promptId: raw.promptId ? String(raw.promptId) : "",
        images: normalizeImages(raw.images),
        warnings: normalizeWarnings(raw.warnings),
        createdAt: numOr(raw.createdAt, 0),
        startedAt: numOr(raw.startedAt, 0),
        finishedAt: numOr(raw.finishedAt, 0),
      };
      if (raw.error) item.error = String(raw.error);
      if (raw.errorCode) item.errorCode = String(raw.errorCode);
      if (raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta)) item.meta = raw.meta;
      recent.push(item);
    }

    if (Number.isFinite(Number(data.consecutiveAgent))) {
      consecutiveAgent = Math.max(0, Math.floor(Number(data.consecutiveAgent)));
    }
    const savedAt = numOr(data.savedAt, NaN);
    updatedAt = Number.isFinite(savedAt) && savedAt > 0 && savedAt <= nowMs() + 60000
      ? savedAt
      : nowMs();
  }

  /**
   * 启动对账：仅针对恢复出来的 running 任务。
   *   在 /queue 里 → 保持 running；
   *   不在 /queue 但 /history 有 → 直接结算（done/error，带 images）；
   *   /queue 与 /history 都找不到 → 标 lost；
   *   ComfyUI 离线 → 保持原状，等 ticker 再对账。
   */
  async function reconcile() {
    if (!running) return;
    const job = running;
    const pid = job.promptId || "";

    const q = await getQueue();
    if (q.network || !q.ok) {
      lastError = q.error || `启动对账时获取 /queue 失败（HTTP ${q.status || "?"}）`;
      logWarn(lastError);
      return;
    }
    const ids = queueIdsOf(q.data);
    const ext = ids.filter((id) => id !== pid);
    lastExternalIds = ext.slice(0, 20);
    setWaitingExternal(pending.length > 0 && ext.length > 0);

    if (pid && ids.includes(pid)) {
      job._misses = 0;
      return;
    }

    if (pid) {
      const h = await getHistory(pid);
      if (h.network) {
        lastError = h.error || "启动对账时获取 /history 失败";
        logWarn(lastError);
        return;
      }
      const entry = h.ok ? historyEntryOf(h.data, pid) : null;
      if (entry) {
        applyHistory(job, entry);
        lastError = undefined;
        return;
      }
      if (h.ok || h.status === 404) {
        // 与运行时 pollRunning 同口径：连续 2 次才算丢失。重启瞬间可能
        // /queue 已出队而 /history 尚未落库，首拍直接判 lost 会误杀。
        job._misses = (Number(job._misses) || 0) + 1;
        if (job._misses >= 2) {
          settle(job, "lost", {
            errorCode: "job_lost",
            error: "重启后任务既不在 ComfyUI 队列里，也没有历史记录，标记为丢失",
            images: [],
          });
          lastError = "有任务在重启对账时丢失";
        }
        return;
      }
      lastError = `启动对账时获取 /history 失败（HTTP ${h.status || "?"}）`;
      return;
    }

    settle(job, "lost", {
      errorCode: "job_lost",
      error: "恢复的任务缺少 promptId，无法对账，标记为丢失",
      images: [],
    });
  }

  async function init() {
    if (disposed) return;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (targetFile) {
        try {
          await mkdir(dirname(targetFile), { recursive: true });
        } catch (e) {
          logWarn(`创建队列状态目录失败：${String((e && e.message) || e)}`);
        }
      }
      await loadState();
      await reconcile();
      updatedAt = nowMs();
      await persist();
      startTicker();
      // 早点建好 tracker：提交时复用它身上的 clientId，ws 进度才收得到
      void ensureTracker();
      if (autoTick && (running || pending.length)) kick();
    })().catch((e) => {
      logWarn(`初始化队列失败（降级继续）：${String((e && e.message) || e)}`);
    });
    return initPromise;
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
    const t = tracker;
    tracker = null;
    if (t && typeof t.dispose === "function") {
      try { await t.dispose(); } catch { /* 已释放 */ }
    }
    try { await writeChain; } catch { /* 已吞 */ }
  }

  return { init, enqueue, cancel, snapshot, tick, dispose };
}
