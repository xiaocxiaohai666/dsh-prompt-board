/**
 * dsh-prompt-board · 节点级进度跟踪器（Host 侧）
 *
 * 用途：把 ComfyUI 的执行进度汇聚成「当前跑到哪个节点」的快照，供前端在工作流缩略图上高亮。
 *
 * ── 现场核实（2026-12-09，ComfyUI 0.43.0 / Node v22.22.2）────────────────────────
 * 1) 事件名（读 <ComfyUI 根>\...\ComfyUI\execution.py 与 main.py，并现场连 ws 观察）：
 *      execution_start       add_message，broadcast=False
 *      execution_cached      {"nodes":[..]}，broadcast=False
 *      executing             {"node":"6", "prompt_id":..}；node === null 表示该任务执行结束（main.py:399）
 *      executed              {"node":"7","output":{..}}
 *      progress              {"value":3,"max":25,"node":"6"}（main.py:475 的 progress hook）
 *      execution_error       {"node_id","node_type","exception_message",...}
 *      execution_interrupted broadcast=True
 *      execution_success     {"prompt_id"}（历史里也记着，但没有逐节点信息）
 *      status                {"status":{exec_info:{queue_remaining}}}，与新任务无关
 *
 * 2) 关键坑：除 execution_interrupted（broadcast=True）和 status 外，执行类事件都是
 *      server.send_sync(event, data, server.client_id)
 *    即「定向发给提交任务时 POST /prompt 里带的那个 client_id」。别的 clientId 连 ws 收不到
 *    任何执行事件（现场实测：任务运行中只收到 status / assets.seed.*，零 executing/progress）。
 *    所以 createProgressTracker({ clientId }) 的 clientId 必须与提交时用的 client_id 一致；
 *    本模块把 clientId 暴露在返回对象上，提交端复用它即可。
 *
 * 3) 本机 Node 有全局 WebSocket（typeof WebSocket === "function"），因此主路径是 ws；
 *    /queue + /history 轮询只作兜底与终态确认（clientId 对不上时至少还能拿到
 *    queued / running / done / error，节点级信息则会缺失）。
 *
 * 4) /history 只保留 status.messages 里的 execution_start / execution_cached / execution_success
 *    / execution_error，没有逐节点记录，所以「跑了哪个节点」只能靠 ws，不能靠事后翻历史。
 *
 * 设计约束：ESM、无第三方依赖、所有网络/JSON 异常一律吞掉并降级，绝不冒泡到 Host。
 */

import { randomUUID } from "node:crypto";

const HAS_WS = typeof WebSocket === "function";

/** ws 断线退避：1s / 2s / 4s / 4s / 4s，最多 5 次 */
const RECONNECT_DELAYS = [1000, 2000, 4000, 4000, 4000];
/** 同一 promptId 的更新广播节流（ms） */
const THROTTLE_MS = 120;
/** /queue 轮询间隔（ms） */
const POLL_MS = 1500;
/** 内存里最多保留多少个 prompt 的进度，超出时淘汰最旧的已结案条目 */
const MAX_TRACKED = 200;
/** ws 连上后稳定这么久才把重连计数清零（防止「连上就被踢」的服务器把退避吃穿） */
const STABLE_WS_MS = 5000;
/** 退避表用尽后的固定重试间隔（ms）。不设上限次数——ComfyUI 重启后要能自己恢复。 */
const RECONNECT_LONG_MS = 30000;

function nowMs() {
  return Date.now();
}

/** 节点表：兼容 API 格式 { "6": { class_type } }、{ prompt: {...} } 包装、以及 UI 格式 { nodes: [...] } */
function buildNodeTable(input) {
  let wf = input;
  if (typeof wf === "string") {
    try {
      wf = JSON.parse(wf);
    } catch {
      return null;
    }
  }
  if (!wf || typeof wf !== "object") return null;
  if (!Array.isArray(wf.nodes) && wf.prompt && typeof wf.prompt === "object") wf = wf.prompt;

  const types = Object.create(null);
  const ids = [];

  if (Array.isArray(wf.nodes)) {
    for (const node of wf.nodes) {
      if (!node || node.id === undefined || node.id === null) continue;
      const id = String(node.id);
      if (id in types) continue;
      types[id] = typeof node.type === "string" ? node.type : null;
      ids.push(id);
    }
    return ids.length ? { types, ids } : null;
  }

  for (const [key, node] of Object.entries(wf)) {
    if (!node || typeof node !== "object" || Array.isArray(node)) continue;
    const classType =
      typeof node.class_type === "string" ? node.class_type : typeof node.type === "string" ? node.type : null;
    const hasInputs = node.inputs && typeof node.inputs === "object";
    if (!classType && !hasInputs) continue; // 跳过非节点键（如 extra / client_id 之类）
    types[String(key)] = classType;
    ids.push(String(key));
  }
  return ids.length ? { types, ids } : null;
}

function makeEntry(startedAt) {
  return {
    state: "queued",
    nodeId: null,
    nodeTypes: null,
    totalNodes: 0,
    executed: new Set(), // 真正跑过的节点
    cached: new Set(), // execution_cached 命中的节点
    step: 0,
    total: 0,
    startedAt: startedAt || nowMs(),
    updatedAt: nowMs(),
    settled: false,
    error: null,
  };
}

/**
 * 创建一个进度跟踪器。
 * @param {{ baseUrl?: string, onUpdate?: (snapshot: object) => void, clientId?: string }} [options]
 *        clientId 可选：传入后请用同一个 id 作为 POST /prompt 的 client_id，否则收不到执行事件。
 * @returns {{ get: Function, setWorkflow: Function, dispose: Function, clientId: string }}
 */
export function createProgressTracker(options) {
  const opts = options && typeof options === "object" ? options : {};
  let baseUrl = String(opts.baseUrl || "http://127.0.0.1:8188").replace(/\/+$/, "");
  const onUpdate = typeof opts.onUpdate === "function" ? opts.onUpdate : () => {};
  const clientId = String(opts.clientId || "").trim() || randomUUID().replace(/-/g, "");

  /** promptId -> entry */
  const entries = new Map();
  /** promptId -> 节流定时器 */
  const throttleTimers = new Map();

  let ws = null;
  let wsAttempts = 0;
  let wsStableTimer = null;
  let reconnectTimer = null;
  let pollTimer = null;
  let pollBusy = false;
  let disposed = false;

  // ── HTTP（全静默） ─────────────────────────────────────────────────────────
  async function jsonGet(path, timeoutMs = 5000) {
    try {
      const res = await fetch(baseUrl + path, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  // ── 快照 ───────────────────────────────────────────────────────────────────
  function doneList(entry) {
    const out = [...entry.executed];
    for (const id of entry.cached) if (!entry.executed.has(id)) out.push(id);
    return out;
  }

  function get(promptId) {
    const id = String(promptId || "");
    if (!id) return null;
    const entry = entries.get(id);
    if (!entry) return null;

    const doneNodes = doneList(entry);
    const total = Number.isFinite(entry.totalNodes) && entry.totalNodes > 0 ? entry.totalNodes : 0;
    const raw = total > 0 ? Math.min(100, Math.round((doneNodes.length / total) * 100)) : 0;
    // 未知总数时不返回 NaN；只有成功收尾（done / cached）才补到 100，error 保留真实进度
    const reachedEnd = entry.state === "done" || entry.state === "cached";
    const percent = reachedEnd && total > 0 ? 100 : Number.isFinite(raw) ? raw : 0;

    return {
      state: entry.state,
      nodeId: entry.nodeId ? String(entry.nodeId) : null,
      nodeType: entry.nodeId && entry.nodeTypes ? entry.nodeTypes[String(entry.nodeId)] ?? null : null,
      step: Number.isFinite(entry.step) ? entry.step : 0,
      total: Number.isFinite(entry.total) ? entry.total : 0,
      percent,
      doneNodes,
      startedAt: entry.startedAt || 0,
      updatedAt: entry.updatedAt || 0,
    };
  }

  // ── 广播（120ms 节流） ─────────────────────────────────────────────────────
  function scheduleEmit(promptId) {
    if (disposed) return;
    const entry = entries.get(promptId);
    if (!entry) return;
    entry.updatedAt = nowMs();
    if (throttleTimers.has(promptId)) return;
    const timer = setTimeout(() => {
      throttleTimers.delete(promptId);
      if (disposed) return;
      const snapshot = get(promptId);
      if (!snapshot) return;
      try {
        onUpdate(snapshot);
      } catch {
        /* 消费方异常不能冒泡到 Host */
      }
    }, THROTTLE_MS);
    if (typeof timer.unref === "function") timer.unref();
    throttleTimers.set(promptId, timer);
  }

  // ── 条目管理 ───────────────────────────────────────────────────────────────
  function trimEntries() {
    if (entries.size <= MAX_TRACKED) return;
    const settled = [...entries.entries()]
      .filter(([, entry]) => entry.settled)
      .sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
    while (entries.size > MAX_TRACKED && settled.length) {
      const [id] = settled.shift();
      entries.delete(id);
      const timer = throttleTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        throttleTimers.delete(id);
      }
    }
  }

  function ensureEntry(promptId) {
    const id = String(promptId || "");
    if (!id) return null;
    let entry = entries.get(id);
    if (!entry) {
      entry = makeEntry(nowMs());
      entries.set(id, entry);
      trimEntries();
    }
    return entry;
  }

  function settle(entry) {
    entry.settled = true;
    stopPollingIfIdle();
  }

  function finish(entry, promptId, state) {
    if (entry.settled && entry.state === state) return;
    entry.state = state;
    // done / cached 没有「当前节点」；error 保留出错节点，前端可以据此标红
    if (state !== "error") entry.nodeId = null;
    settle(entry);
    scheduleEmit(promptId);
  }

  // ── ws 事件 ────────────────────────────────────────────────────────────────
  function handleEvent(msg) {
    if (!msg || typeof msg !== "object") return;
    const type = String(msg.type || "");
    const data = msg.data && typeof msg.data === "object" ? msg.data : {};
    const promptId = String(data.prompt_id || data.promptId || "");
    if (!promptId) return;

    switch (type) {
      case "execution_start": {
        const entry = ensureEntry(promptId);
        if (!entry || entry.settled) return;
        entry.state = "running";
        entry.error = null;
        ensurePolling();
        scheduleEmit(promptId);
        return;
      }

      case "executing": {
        const entry = ensureEntry(promptId);
        if (!entry || entry.settled) return;
        // node === null：该任务执行结束（main.py 在任务收尾后补发这一条）
        if (data.node === null || data.node === undefined || data.node === "") {
          finish(entry, promptId, entry.state === "error" ? "error" : "done");
          return;
        }
        entry.state = "running";
        const nextNode = String(data.node);
        if (entry.nodeId !== nextNode) {
          // 换节点了：把上一个节点的采样步数清掉，避免前端显示上一个节点的 3/25
          entry.nodeId = nextNode;
          entry.step = 0;
          entry.total = 0;
        }
        ensurePolling();
        scheduleEmit(promptId);
        return;
      }

      case "progress": {
        const entry = ensureEntry(promptId);
        if (!entry || entry.settled) return;
        if (data.node !== undefined && data.node !== null && data.node !== "") {
          entry.nodeId = String(data.node);
          entry.state = entry.state === "queued" ? "running" : entry.state;
        }
        if (Number.isFinite(Number(data.value))) entry.step = Number(data.value);
        if (Number.isFinite(Number(data.max))) entry.total = Number(data.max);
        scheduleEmit(promptId);
        return;
      }

      case "executed": {
        const entry = ensureEntry(promptId);
        if (!entry || entry.settled) return;
        if (data.node !== undefined && data.node !== null && data.node !== "") {
          const nodeId = String(data.node);
          entry.executed.add(nodeId);
          if (entry.nodeId === nodeId) entry.nodeId = null;
        }
        ensurePolling();
        scheduleEmit(promptId);
        return;
      }

      case "execution_cached": {
        const entry = ensureEntry(promptId);
        if (!entry || entry.settled) return;
        const nodes = Array.isArray(data.nodes) ? data.nodes : [];
        for (const node of nodes) {
          if (node === undefined || node === null || node === "") continue;
          entry.cached.add(String(node));
        }
        // 整条工作流全部命中缓存 → 直接判 cached（这种任务不会有 executing / progress）
        if (entry.totalNodes > 0 && entry.cached.size >= entry.totalNodes && entry.executed.size === 0) {
          finish(entry, promptId, "cached");
          return;
        }
        scheduleEmit(promptId);
        return;
      }

      case "execution_success": {
        const entry = ensureEntry(promptId);
        if (!entry || entry.settled) return;
        const allCached =
          entry.totalNodes > 0 && entry.cached.size >= entry.totalNodes && entry.executed.size === 0;
        finish(entry, promptId, allCached ? "cached" : "done");
        return;
      }

      case "execution_error": {
        const entry = ensureEntry(promptId);
        if (!entry || entry.settled) return;
        entry.error = String(data.exception_message || data.exception_type || "execution error");
        if (data.node_id !== undefined && data.node_id !== null) entry.nodeId = String(data.node_id);
        finish(entry, promptId, "error");
        return;
      }

      case "execution_interrupted": {
        const entry = ensureEntry(promptId);
        if (!entry || entry.settled) return;
        entry.error = "interrupted";
        finish(entry, promptId, "error");
        return;
      }

      default:
        return; // status / assets.seed.* / progress_state 等一律忽略
    }
  }

  // ── ws 连接与重连 ──────────────────────────────────────────────────────────
  function wsUrl() {
    let host = String(baseUrl || "").replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    let secure = false;
    try {
      const u = new URL(baseUrl);
      host = u.host;
      secure = u.protocol === "https:";
    } catch {
      /* 用 baseUrl 去掉协议后的主机部分兜底 */
    }
    return `${secure ? "wss" : "ws"}://${host}/ws?clientId=${encodeURIComponent(clientId)}`;
  }

  function safeClose(sock) {
    try {
      sock.close();
    } catch {
      /* 已在 CONNECTING / 已关闭 */
    }
  }

  function scheduleReconnect() {
    if (disposed || !HAS_WS) return;
    if (reconnectTimer) return;
    // 退避表用尽后不放弃，改成固定 30s 间隔继续试。
    // 之前的写法是 wsAttempts >= 5 就终局 return，ComfyUI 中途重启一次
    // 就再也不重连，进度条从此不动，只能重开面板才恢复。
    let delay;
    if (wsAttempts < RECONNECT_DELAYS.length) {
      delay = RECONNECT_DELAYS[wsAttempts];
    } else {
      delay = RECONNECT_LONG_MS;
    }
    wsAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
  }

  function connect() {
    if (disposed || !HAS_WS || ws) return;
    let sock;
    try {
      sock = new WebSocket(wsUrl());
    } catch {
      scheduleReconnect();
      return;
    }
    ws = sock;

    sock.addEventListener("open", () => {
      if (disposed) {
        safeClose(sock);
        return;
      }
      // 连上不算成功：稳定 STABLE_WS_MS 后才把退避计数清零，
      // 否则「连上就被踢」的服务器会让退避永远是 1s、次数永远用不完。
      wsStableTimer = setTimeout(() => {
        wsStableTimer = null;
        if (!disposed && ws === sock) wsAttempts = 0;
      }, STABLE_WS_MS);
      if (typeof wsStableTimer.unref === "function") wsStableTimer.unref();
    });

    sock.addEventListener("message", (event) => {
      if (disposed) return;
      const raw = event && event.data;
      if (typeof raw !== "string") return; // 二进制预览帧直接丢
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      try {
        handleEvent(msg);
      } catch {
        /* 单条事件解析异常不影响连接 */
      }
    });

    sock.addEventListener("error", () => {
      /* 统一由 close 走重连，这里只吞掉避免 unhandled */
    });

    sock.addEventListener("close", () => {
      if (wsStableTimer) {
        clearTimeout(wsStableTimer);
        wsStableTimer = null;
      }
      if (ws === sock) ws = null;
      if (disposed) return;
      scheduleReconnect();
    });
  }

  // ── 轮询兜底（clientId 不匹配时唯一的数据来源；也用来确认终态） ─────────────
  function stopPollingIfIdle() {
    if (!pollTimer) return;
    for (const entry of entries.values()) if (!entry.settled) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function ensurePolling() {
    if (disposed || pollTimer) return;
    pollTimer = setInterval(() => {
      void pollOnce();
    }, POLL_MS);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
    void pollOnce();
  }

  async function pollOnce() {
    if (disposed || pollBusy) return;
    const pendingIds = [...entries.entries()].filter(([, entry]) => !entry.settled).map(([id]) => id);
    if (!pendingIds.length) {
      stopPollingIfIdle();
      return;
    }

    pollBusy = true;
    try {
      const queue = await jsonGet("/queue", 4000);
      const running = new Map(); // id -> 队列行
      const waiting = new Map();
      for (const row of queue?.queue_running || []) {
        if (Array.isArray(row) && row[1]) running.set(String(row[1]), row);
      }
      for (const row of queue?.queue_pending || []) {
        if (Array.isArray(row) && row[1]) waiting.set(String(row[1]), row);
      }

      for (const id of pendingIds) {
        if (disposed) return;
        const entry = entries.get(id);
        if (!entry || entry.settled) continue;

        const row = running.get(id) || waiting.get(id) || null;
        if (row) {
          // 没调过 setWorkflow 时，用队列里的 prompt 补节点表（节点级仍只能靠 ws）
          if (!entry.nodeTypes && entry.totalNodes === 0) {
            const table = buildNodeTable(row[2]);
            if (table) {
              entry.nodeTypes = table.types;
              entry.totalNodes = table.ids.length;
            }
          }
          const nextState = running.has(id) ? "running" : "queued";
          if (entry.state !== nextState) {
            entry.state = nextState;
            scheduleEmit(id);
          }
          continue;
        }

        const history = await jsonGet(`/history/${encodeURIComponent(id)}`, 6000);
        const record = history && history[id];
        if (!record) continue; // 可能刚出队、或已被 history 淘汰，保持原状继续等

        const statusStr = record?.status?.status_str;
        const failed = statusStr === "error";
        const allCached =
          entry.totalNodes > 0 && entry.cached.size >= entry.totalNodes && entry.executed.size === 0;
        finish(entry, id, failed ? "error" : allCached ? "cached" : "done");
      }
    } catch {
      /* 网络异常一律降级 */
    } finally {
      pollBusy = false;
      stopPollingIfIdle();
    }
  }

  // ── 对外接口 ───────────────────────────────────────────────────────────────
  function setWorkflow(promptId, workflowJson) {
    const entry = ensureEntry(promptId);
    if (!entry) return;
    const table = buildNodeTable(workflowJson);
    if (table) {
      entry.nodeTypes = table.types;
      entry.totalNodes = table.ids.length;
    }
    ensurePolling();
    scheduleEmit(String(promptId));
  }

  /** ComfyUI 端口自动发现后切换基地址：HTTP 轮询与 ws 一并跟到新端口。 */
  function setBaseUrl(next) {
    const v = String(next || "").trim().replace(/\/+$/, "");
    if (!v || v === baseUrl) return;
    try { new URL(v); } catch { return; }
    baseUrl = v;
    wsAttempts = 0;
    if (disposed || !HAS_WS) return;
    if (ws) {
      const old = ws;
      ws = null;
      safeClose(old); // close 事件里的 scheduleReconnect 会用新 baseUrl 重连
    } else if (!reconnectTimer) {
      connect();
    }
  }

  function dispose() {
    disposed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (wsStableTimer) {
      clearTimeout(wsStableTimer);
      wsStableTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const timer of throttleTimers.values()) clearTimeout(timer);
    throttleTimers.clear();
    const sock = ws;
    ws = null;
    if (sock) safeClose(sock);
    entries.clear();
  }

  connect();
  if (HAS_WS) ensurePolling(); // 有 ws 也轮询：clientId 对不上时靠它兜底

  return { get, setWorkflow, setBaseUrl, dispose, clientId };
}
