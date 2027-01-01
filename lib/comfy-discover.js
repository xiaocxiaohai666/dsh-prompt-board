/**
 * dsh-prompt-board · 本机 ComfyUI 端口自动发现（Host 侧）
 *
 * 用途：ComfyUI 不一定跑在默认的 8188（现场见过 127.0.0.1:8189）。
 * 这里只做三件事：
 *   1. probeComfySystemStats(baseUrl, timeoutMs)：判断某个基地址是不是 ComfyUI；
 *   2. listLocalListeningPorts()：列本机正在监听的 TCP 端口（只保留本机可达地址）；
 *   3. discoverComfy({preferredPorts, timeoutMs})：候选端口并发探测，命中第一个 ComfyUI。
 *
 * 约束：
 *   - 纯 Node ESM，无第三方依赖；
 *   - 只请求 127.0.0.1（或 [::1]），绝不碰任何非本机地址；
 *   - 所有命令/网络异常一律吞掉并降级，不向上冒泡。
 */

import { execFile } from "node:child_process";

/** 兜底端口：常见 ComfyUI 端口，排在监听端口之前先探。 */
const FALLBACK_PORTS = [8188, 8189, 8190, 8187, 8191];
/** 并发探测批大小。 */
const BATCH_SIZE = 16;
/** 单端口探测默认超时（ms）。 */
const PROBE_TIMEOUT_MS = 600;
/** 端口枚举命令超时（ms）。 */
const CMD_TIMEOUT_MS = 3000;

/** 执行一条系统命令，失败/超时返回空串。 */
function runCmd(cmd, args, timeoutMs = CMD_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => resolve(err ? "" : String(stdout || "")),
      );
    } catch {
      resolve("");
    }
  });
}

/**
 * 把监听地址归一化成「本机可达的探测主机」。
 * 127.* / 0.0.0.0 / [::] / * 映射到 127.0.0.1；::1 保留为 ::1；其余地址丢弃。
 */
function normalizeListenHost(rawHost) {
  let h = String(rawHost || "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h) return null;
  if (h === "::1") return "::1";
  if (h === "0.0.0.0" || h === "::" || h === "*" || h === "localhost") return "127.0.0.1";
  if (/^127\./.test(h)) return "127.0.0.1";
  const mapped = h.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped && mapped[1].startsWith("127.")) return "127.0.0.1";
  return null;
}

/** 解析 "host:port" / "[v6]:port" 形式的地址端口。 */
function splitAddrPort(token) {
  const s = String(token || "").trim();
  if (!s) return null;
  let m = s.match(/^\[([^\]]*)\]:(\d+)$/);
  if (m) {
    const port = Number(m[2]);
    if (port > 0 && port <= 65535) return { host: m[1], port };
    return null;
  }
  const i = s.lastIndexOf(":");
  if (i < 0) return null;
  const port = Number(s.slice(i + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: s.slice(0, i), port };
}

/**
 * 从命令行输出里逐行取「本地监听地址:端口」。
 * 每行第一个能解析成 host:port 且端口为纯数字的 token 视为本地地址；
 * 若它归一化后不是本机可达地址，整行丢弃（绝不去探非本机地址）。
 */
function parseListeningOutput(text, lineTest) {
  const seen = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !lineTest(trimmed)) continue;
    const tokens = trimmed.split(/\s+/);
    for (const tok of tokens) {
      const ap = splitAddrPort(tok);
      if (!ap) continue;
      const host = normalizeListenHost(ap.host);
      if (!host) break;
      if (ap.port < 1024) break; // 系统端口直接忽略
      const key = `${host}:${ap.port}`;
      if (!seen.has(key)) seen.set(key, { host, port: ap.port });
      break;
    }
  }
  return [...seen.values()].sort((a, b) => (a.port - b.port) || a.host.localeCompare(b.host));
}

/** Windows: netstat -ano -p TCP，只看 LISTENING 行。 */
function parseNetstat(text) {
  return parseListeningOutput(text, (line) => /\bLISTENING\b/i.test(line));
}

/** Linux: ss -ltnh，只看 LISTEN 开头的行。 */
function parseSs(text) {
  return parseListeningOutput(text, (line) => /^LISTEN\b/i.test(line));
}

/** macOS: lsof -nP -iTCP -sTCP:LISTEN，只看带 (LISTEN) 的行。 */
function parseLsof(text) {
  return parseListeningOutput(text, (line) => /\(LISTEN\)/.test(line));
}

/**
 * 枚举本机正在监听的 TCP 端口。
 * 返回 [{ host: "127.0.0.1" | "::1", port: number }]（按端口升序、已去重）；
 * 任何失败返回 []。
 */
export async function listLocalListeningPorts() {
  const plat = process.platform;
  try {
    if (plat === "win32") {
      const out = await runCmd("netstat", ["-ano", "-p", "TCP"]);
      return out ? parseNetstat(out) : [];
    }
    if (plat === "linux") {
      const out = await runCmd("ss", ["-ltnh"]);
      return out ? parseSs(out) : [];
    }
    if (plat === "darwin") {
      const out = await runCmd("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]);
      return out ? parseLsof(out) : [];
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * 探测一个基地址是不是 ComfyUI。
 *
 * 判据：HTTP 200，且 JSON 顶层有 `system` 对象（带 comfyui_version 最好；
 * 老版本或精简响应只要有 system 对象也算命中）。
 *
 * 返回 { ok: true, version, ramFree } 或 { ok: false, error }。
 */
export async function probeComfySystemStats(baseUrl, timeoutMs = PROBE_TIMEOUT_MS) {
  const url = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!url) return { ok: false, error: "baseUrl 为空" };
  const t = Number(timeoutMs) > 0 ? Number(timeoutMs) : PROBE_TIMEOUT_MS;
  let r;
  try {
    r = await fetch(`${url}/system_stats`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(t),
    });
  } catch (e) {
    const aborted = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { ok: false, error: aborted ? `超时 ${t}ms` : String(e?.message || e) };
  }
  if (r.status !== 200) {
    try { await r.body?.cancel(); } catch { /* 忽略 */ }
    return { ok: false, error: `HTTP ${r.status}` };
  }
  let d;
  try {
    d = await r.json();
  } catch {
    return { ok: false, error: "响应不是 JSON" };
  }
  const sys = d && typeof d === "object" && !Array.isArray(d) ? d.system : null;
  if (!sys || typeof sys !== "object" || Array.isArray(sys)) {
    return { ok: false, error: "不是 ComfyUI（缺 system 对象）" };
  }
  const version = typeof sys.comfyui_version === "string" ? sys.comfyui_version.trim() : "";
  const ramFree = Number(sys.ram_free || 0) || 0;
  return { ok: true, version, ramFree };
}

/**
 * 自动发现本机 ComfyUI。
 *
 * 候选顺序：preferredPorts → 兜底端口 → 本机监听端口（均去重）。
 * 每批 BATCH_SIZE 个并发探测，单端口超时 timeoutMs（默认 600ms）；
 * 命中第一个 ComfyUI 即返回 { ok:true, url, version, ramFree }，全失败返回 { ok:false }。
 * 队列里每个地址都只探 127.0.0.1（或 [::1]）。
 */
export async function discoverComfy({ preferredPorts, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const candidates = [];
  const seen = new Set();

  const add = (rawHost, rawPort) => {
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    const host = normalizeListenHost(rawHost == null ? "127.0.0.1" : rawHost);
    if (!host) return;
    const bracket = host === "::1" ? "[::1]" : host;
    const key = `${host}:${port}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ host, port, base: `http://${bracket}:${port}` });
  };

  for (const x of Array.isArray(preferredPorts) ? preferredPorts : []) {
    if (x && typeof x === "object") add(x.host != null ? x.host : "127.0.0.1", x.port);
    else add("127.0.0.1", x);
  }
  for (const p of FALLBACK_PORTS) add("127.0.0.1", p);

  let listening = [];
  try {
    listening = await listLocalListeningPorts();
  } catch {
    listening = [];
  }
  for (const l of Array.isArray(listening) ? listening : []) {
    if (l && typeof l === "object") add(l.host, l.port);
    else add("127.0.0.1", l);
  }

  const t = Number(timeoutMs) > 0 ? Number(timeoutMs) : PROBE_TIMEOUT_MS;
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (c) => {
        const r = await probeComfySystemStats(c.base, t);
        return r.ok ? { ok: true, url: c.base, version: r.version, ramFree: r.ramFree } : null;
      }),
    );
    const hit = results.find(Boolean);
    if (hit) return hit;
  }
  return { ok: false };
}
