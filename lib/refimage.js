/**
 * dsh-prompt-board · 参考图后端（refimage）
 *
 * 职责：把「姿势库 / ComfyUI 输入目录 / 对话附件 / 前端直传」四个来源的图片，
 * 以 HTTP 接口 + 落盘导入的形式交给画板前端用。
 *
 * 对外两个导出：
 *   createRefImageService({ comfyInputDir, poseRoot, attachmentsDir, comfyBase })
 *     → { routes(), dispose() }
 *   detectRefInputs(workflowJson)
 *     → { needsRef, nodes: [{ nodeId, type, inputKey, current }] }
 *
 * 设计约束：
 * - routes() 返回的每条路由自带同源校验与 try/catch，调用方可以原样 register。
 * - 所有文件名参数走「白名单正则 + path.resolve 前缀 + realpath 复核」三重校验，任一不过即 4xx。
 * - 读文件一律流式，不整块进内存（导入源除外，导入本来就要整体校验文件头）。
 * - 所有失败响应统一形如 { ok:false, code:"dir_missing", error:"中文说明" }，
 *   code 是稳定英文蛇形名，前端按 code 选文案、按 error 兜底展示。
 */

import { createReadStream, constants as FS_CONST } from "node:fs";
import { promises as fsp } from "node:fs";
import {stateDir} from "./storage.js";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 单张导入图的硬上限：32 MB */
const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
/** dataURL 走 JSON body，base64 膨胀约 4/3，留足余量后给 48 MB 上限 */
const MAX_BODY_BYTES = 48 * 1024 * 1024;
/** 列表接口的分页上限，防止一次吐 1439 条 */
const MAX_PAGE = 200;
const DEFAULT_PAGE = 60;
/** 附件列表默认条数 */
const DEFAULT_ATTACH_LIMIT = 40;
/** 导入重名时最多试到 -100 */
const MAX_NAME_SUFFIX = 100;

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
/** 嗅探结果 → 落盘扩展名 */
const EXT_BY_KIND = { png: "png", jpg: "jpg", webp: "webp" };

/** 完整 sha256 */
const SHA_FULL_RE = /^[0-9a-f]{64}$/i;
/** sha256 前缀（4~63 位十六进制），用于「只知道前几位」的场景 */
const SHA_PREFIX_RE = /^[0-9a-f]{4,63}$/i;
/**
 * 放宽到 Unicode：中文 / emoji 文件名在 ComfyUI 输入目录里很常见，
 * 按 ASCII 白名单直接拒掉，会让「列表里能看见、点开却 400」。
 * 这里只拦真正危险的字符（路径分隔符、Windows 非法字符、控制字符、`..`），
 * 其余交给 resolveInside + realpath 兜底。
 */
const ILLEGAL_NAME_CHARS_RE = /[/\\:*?"<>|\u0000-\u001f\u007f]/;
/** Windows 设备保留名（含带扩展名形式）；这些名字在 Windows 上 fopen 必失败 */
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** 嗅探字节数：webp 要看到第 8~12 字节的 "WEBP"，所以不能少于 12 */
const SNIFF_BYTES = 12;

const CACHE_HEADER = "public, max-age=3600";

// ─────────────────────────────────────────────────────────────
// HTTP 小工具
// ─────────────────────────────────────────────────────────────

function sendJson(res, code, obj) {
  if (res.headersSent) return;
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(obj));
}

/** 统一失败出口：code 稳定给前端做分支，error 给人和日志看。 */
function fail(res, status, code, message, extra) {
  sendJson(res, status, { ok: false, code, error: message, ...(extra || {}) });
}

/**
 * 同源校验：无 Origin 头（同源导航 / curl）放行；有 Origin 则必须与 Host 一致。
 * 与 index.js 里的实现保持同一语义，本文件独立持有，不依赖宿主注入。
 */
function sameOriginAllowed(req, res) {
  const origin = String(req.headers.origin || "").trim();
  const host = String(req.headers.host || "").trim();
  if (!origin) return true;
  if (origin === "null") {
    fail(res, 403, "origin_null", "跨源请求被拒绝（Origin: null）");
    return false;
  }
  try {
    if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
      fail(res, 403, "origin_blocked", `跨源请求被拒绝：Origin ${origin} 与 Host ${host} 不一致`);
      return false;
    }
  } catch {
    fail(res, 403, "origin_bad", `Origin 头不是合法 URL：${origin}`);
    return false;
  }
  return true;
}

function httpError(message, status, code = "internal") {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const declared = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declared) && declared > limit) {
    throw httpError(`请求体超过 ${Math.round(limit / 1024 / 1024)} MB`, 413, "body_too_large");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw httpError(`请求体超过 ${Math.round(limit / 1024 / 1024)} MB`, 413, "body_too_large");
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch {
    throw httpError("请求体不是合法 JSON 对象", 400, "body_not_json");
  }
}

function queryOf(req) {
  try {
    return new URL(req.url || "/", "http://placeholder").searchParams;
  } catch {
    return new URLSearchParams();
  }
}

function intParam(params, key, fallback, min, max) {
  const raw = params.get(key);
  if (raw === null || raw === "") return fallback;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// ─────────────────────────────────────────────────────────────
// 路径安全
// ─────────────────────────────────────────────────────────────

/**
 * 只接受纯文件名（允许中文 / emoji，见注释）。拒绝：空、超长、路径分隔符、
 * 冒号、Windows 非法字符、控制字符、含 `..`、以点或空格开头结尾、
 * 以及哨兵名 `.` / `..`。
 */
function safeFileName(name) {
  if (typeof name !== "string") return null;
  const n = name.trim();
  if (!n || n.length > 200) return null;
  if (n === "." || n === "..") return null;
  if (n.includes("..")) return null;
  if (ILLEGAL_NAME_CHARS_RE.test(n)) return null;
  if (n.startsWith(".") || n.endsWith(".")) return null;
  return n;
}

/** resolve 之后的绝对路径必须落在 root 之内（含 root 本身）。 */
function resolveInside(root, name) {
  const base = path.resolve(root);
  const abs = path.resolve(base, name);
  if (abs === base) return null;
  if (!abs.startsWith(base + path.sep)) return null;
  return abs;
}

/** 两道闸合并：白名单通过 + 前缀通过，才给出可读的绝对路径。 */
function safePath(root, name) {
  const plain = safeFileName(name);
  if (!plain) return null;
  return resolveInside(root, plain);
}

/**
 * realpath 复核。前缀校验挡不住「白名单目录里放个符号链接指向外部」——
 * 那种情况下 abs 前缀是对的，真实文件却在外面的盘上。
 * 目标不存在时返回 file_missing，让调用方按 404 处理而不是 500。
 */
async function verifyRealInside(root, abs, label) {
  const who = label || "目标文件";
  if (!root) {
    return { code: "dir_unset", status: 500, error: `「${who}」所属目录未配置（插件设置里是空值）` };
  }
  let realAbs;
  try {
    realAbs = await fsp.realpath(abs);
  } catch (e) {
    // 取不到真实路径多半是文件已经不在了 —— 那是 404，不是 500
    return mapFsError(e, who, abs, 404);
  }
  let realRoot;
  try {
    realRoot = await fsp.realpath(root);
  } catch {
    // 根目录自身取不到真实路径（刚被删 / 无权限），退回逻辑路径比较
    realRoot = path.resolve(root);
  }
  const win = process.platform === "win32";
  const c = win ? realAbs.toLowerCase() : realAbs;
  const r = win ? realRoot.toLowerCase() : realRoot;
  if (c !== r && !c.startsWith(r + path.sep)) {
    return {
      code: "path_escape",
      status: 403,
      error: `${who}的真实路径不在允许目录内（疑似符号链接越界）：${realAbs}`,
    };
  }
  return { real: realAbs };
}

async function statFile(abs) {
  try {
    const st = await fsp.stat(abs);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/**
 * fs 错误 → 统一 code。missingStatus 让「文件不存在」能被 caller 指定成 404；
 * isDir 让目录故障用 dir_* 命名、文件故障用 file_*，前端不必再猜对象类型。
 */
function mapFsError(e, label, target, missingStatus = 500, opts) {
  const c = e?.code;
  const isDir = Boolean(opts?.isDir);
  const who = label || "目标";
  if (c === "ENOENT" || c === "ENOTDIR") {
    if (c === "ENOTDIR") {
      return { code: "dir_not_dir", status: 500, error: `${who}的上级路径不是目录：${target}` };
    }
    return isDir
      ? { code: "dir_missing", status: 500, error: `${who}不存在：${target}` }
      : { code: "file_missing", status: missingStatus, error: `${who}不存在：${target}` };
  }
  if (c === "EACCES" || c === "EPERM") {
    return {
      code: isDir ? "dir_forbidden" : "file_forbidden",
      status: 500,
      error: `${who}无访问权限（${c}）：${target}`,
    };
  }
  if (c === "EISDIR") {
    return { code: "dir_not_dir", status: 500, error: `${who}是目录不是文件：${target}` };
  }
  return {
    code: isDir ? "dir_unreadable" : "file_unreadable",
    status: 500,
    error: `${who}读取失败（${c || e?.message || e}）：${target}`,
  };
}

/**
 * 目录可用性体检：空值 / 不存在 / 不是目录 / 无权限 各给一个 code。
 * 只 stat 不看内容，但 Windows 上 ACL 拒绝时常表现为 stat 通过、readdir 抛 EPERM，
 * 所以再试一次 opendir 才能确诊「无权限」。
 */
async function probeDir(dir, label) {
  const who = label || "目录";
  if (!dir) return { code: "dir_unset", status: 500, error: `「${who}」未配置（插件设置里是空值）` };
  let st;
  try {
    st = await fsp.stat(dir);
  } catch (e) {
    return mapFsError(e, who, dir, 500, { isDir: true });
  }
  if (!st.isDirectory()) {
    return { code: "dir_not_dir", status: 500, error: `${who}不是目录：${dir}` };
  }
  let handle = null;
  try {
    handle = await fsp.opendir(dir);
  } catch (e) {
    return mapFsError(e, who, dir, 500, { isDir: true });
  } finally {
    if (handle) { try { await handle.close(); } catch { /* 已关闭 */ } }
  }
  return { abs: dir };
}

/**
 * 流式回图。返回的 Promise 在流结束（或出错）后才 resolve，
 * 这样外层 handler 不会在响应写完之前就返回。
 *
 * opts: { abs, root, label, cacheControl }
 */
async function streamImage(res, opts) {
  const abs = String(opts?.abs || "");
  const name = path.basename(abs);

  const checked = await verifyRealInside(opts?.root, abs, opts?.label || "图片");
  if (checked.code) return fail(res, checked.status, checked.code, checked.error);

  // 一次 open 拿到 size 与前 12 字节：0 字节 / 超大 / 文件头不对都在这里拦掉，
  // 后面才不会出现「header 已经发了、内容其实不是图」的半截响应。
  const info = await readImageHead(checked.real, opts?.label || "图片");
  if (info.code) {
    return fail(res, info.status, info.code, info.error, info.mime ? { mime: info.mime } : undefined);
  }

  if (res.headersSent) return;
  // MIME 一律由文件头推，不信扩展名：扩展名可以随便改，浏览器拿到错 MIME 会静默破图
  const mime = MIME_BY_EXT[EXT_BY_KEY(info.kind)] || "application/octet-stream";
  res.writeHead(200, {
    "content-type": mime,
    "content-length": info.size,
    "cache-control": opts?.cacheControl || CACHE_HEADER,
    "content-disposition": contentDispositionHeader(name),
    "x-content-type-options": "nosniff",
  });

  const rs = createReadStream(checked.real);
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    rs.on("error", (e) => {
      // 头已经发出去了：只能销毁 socket，否则前端会挂在一个永远结束不了的 body 上转圈
      console.error(
        `[prompt-board/refimage] 流式读取中断 ${name}：${e?.code || e?.message || e}`,
      );
      try { res.destroy(e); } catch { /* 已断开 */ }
      done();
    });
    res.on("error", () => {
      try { rs.destroy(); } catch { /* 已关闭 */ }
      done();
    });
    rs.on("close", done);
    res.on("close", done);
    rs.pipe(res);
  });
}

/** RFC 5987 的 filename* 写法；中文/emoji 一律走 encodeURIComponent，不裸拼 header。 */
function contentDispositionHeader(name, disposition = "inline") {
  const raw = String(name || "image");
  // filename= 只能放 ASCII，非 ASCII 降级成 _，真正的名字交给 filename*
  const ascii = raw.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "image";
  // encodeURIComponent 会漏掉 RFC 5987 attr-char 之外的 !'()*，逐个补转义
  const encoded = encodeURIComponent(raw).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// ─────────────────────────────────────────────────────────────
// 文件头嗅探
// ─────────────────────────────────────────────────────────────

/**
 * 按文件头判类型。只认 png / jpg / webp 三种，其余返回 null。
 * PNG: 89 50 4E 47 0D 0A 1A 0A
 * JPEG: FF D8 FF
 * WEBP: "RIFF" .... "WEBP"
 */
function sniffImage(buf) {
  if (!buf || buf.length < 3) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) return "webp";
  return null;
}

/** 只读前 12 字节判类型，不整文件进内存。 */
async function sniffFileKind(abs) {
  let fh = null;
  try {
    fh = await fsp.open(abs, "r");
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0);
    return sniffImage(buf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    if (fh) { try { await fh.close(); } catch { /* 已关闭 */ } }
  }
}

/**
 * 代理出图前的体检：size + 文件头，一次 open 全拿到。
 * 返回 { size, kind } 或统一错误对象。
 */
async function readImageHead(abs, label) {
  const who = label || "图片";
  let fh = null;
  try {
    fh = await fsp.open(abs, "r");
    const st = await fh.stat();
    if (!st.isFile()) {
      return { code: "file_not_image", status: 404, error: `${who}不是普通文件：${path.basename(abs)}` };
    }
    if (st.size === 0) {
      return { code: "file_empty", status: 415, error: `${who}是空文件（0 字节），无法作为参考图：${path.basename(abs)}` };
    }
    if (st.size > MAX_IMPORT_BYTES) {
      return {
        code: "file_too_large",
        status: 413,
        error: `${who}有 ${st.size} 字节，超过代理读取上限 ${MAX_IMPORT_BYTES} 字节：${path.basename(abs)}`,
      };
    }
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0);
    const kind = sniffImage(buf.subarray(0, bytesRead));
    if (!kind) {
      // 认不出就不猜 MIME；拿 application/octet-stream 喂 <img> 只会得到一张破图
      return {
        code: "file_not_image",
        status: 415,
        error: `${who}的文件头不是 png/jpg/webp，拒绝按扩展名猜类型：${path.basename(abs)}`,
        mime: "application/octet-stream",
      };
    }
    return { size: st.size, kind, mtime: Math.round(st.mtimeMs) };
  } catch (e) {
    return mapFsError(e, who, abs, 404);
  } finally {
    if (fh) { try { await fh.close(); } catch { /* 已关闭 */ } }
  }
}

// ─────────────────────────────────────────────────────────────
// 姿势库数据（data/poses.json，只读）
// ─────────────────────────────────────────────────────────────

/**
 * poses.json 由另一个 agent 生成，结构可能微调，这里做宽松归一：
 * - 顶层可能是 { items:[...], categories:[...] } 也可能是裸数组
 * - category 是分类 id（cat_4），中文名在 categories[].name
 */
function normalizePoseData(json) {
  const itemsRaw = Array.isArray(json) ? json : Array.isArray(json?.items) ? json.items : [];
  const catsRaw = Array.isArray(json?.categories) ? json.categories : Array.isArray(json?.cats) ? json.cats : [];

  const catById = new Map();
  const categories = [];
  for (const c of catsRaw) {
    if (!c || typeof c !== "object") continue;
    const id = String(c.id ?? c.key ?? "");
    if (!id) continue;
    const entry = {
      id,
      name: String(c.name ?? c.nameZh ?? ""),
      nameEn: String(c.nameEn ?? c.en ?? ""),
      group: String(c.group ?? c.groupZh ?? ""),
      count: Number(c.count) || 0,
    };
    catById.set(id, entry);
    categories.push(entry);
  }

  const items = [];
  for (const it of itemsRaw) {
    if (!it || typeof it !== "object") continue;
    const file = typeof it.file === "string" ? it.file : "";
    if (!file) continue;
    const catId = String(it.category ?? it.cat ?? "");
    const cat = catById.get(catId);
    const thumb = typeof it.thumb === "string" && it.thumb ? it.thumb : file;
    items.push({
      id: String(it.id ?? file.replace(/\.[^.]+$/, "")),
      file,
      thumb,
      category: catId,
      categoryZh: String(it.categoryZh ?? it.categoryName ?? cat?.name ?? ""),
      variant: String(it.variant ?? ""),
    });
  }

  return { items, categories };
}

/** 分类筛选：接受 cat id、中文名、英文名三种写法，命中任意一个即算匹配。 */
function categoryFilterSet(categories, query) {
  const q = String(query || "").trim();
  if (!q) return null;
  const ids = new Set();
  for (const c of categories) {
    if (c.id === q || c.name === q || c.nameEn === q) ids.add(c.id);
  }
  // 未知值也按字面过滤，避免前端传了个新 id 时静默返回全量
  if (!ids.size) ids.add(q);
  return ids;
}

/**
 * JSON 解析错误定位。V8 的 "Unexpected token } in JSON at position 123"
 * 只给字符偏移，文件里看不出第几行，这里换算成行/列。
 */
function jsonParseHint(raw, message) {
  const text = String(raw || "");
  const m = /position\s+(\d+)/i.exec(String(message || ""));
  if (!m) {
    return `全文 ${text.length} 字符，解析器未给出位置（多半是文件被截断在末尾）`;
  }
  const pos = Math.min(Number(m[1]) || 0, text.length);
  const head = text.slice(0, pos);
  const line = head.split("\n").length;
  const column = pos - head.lastIndexOf("\n");
  return `第 ${line} 行第 ${column} 列（字符位置 ${pos}，全文 ${text.length} 字符）`;
}

// ─────────────────────────────────────────────────────────────
// 目录扫描
// ─────────────────────────────────────────────────────────────

/**
 * 列目录里的图片，按 mtime 降序后再截断。
 * 必须先收全再排序，否则 limit 会按 readdir 的任意顺序切掉最新的那几张。
 * 目录不可用时返回带 code 的错误对象，不能退回空 items —— 否则调用方看不出是没图还是目录坏了。
 */
async function listImageDir(dir, label, limit = Infinity) {
  const ready = await probeDir(dir, label);
  if (ready.code) return ready;

  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return mapFsError(e, label, dir, 500, { isDir: true });
  }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (!IMAGE_EXT.has(path.extname(ent.name).toLowerCase())) continue;
    const abs = path.join(dir, ent.name);
    const st = await statFile(abs);
    if (!st) continue;
    out.push({ name: ent.name, size: st.size, mtime: Math.round(st.mtimeMs) });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return {
    items: Number.isFinite(limit) ? out.slice(0, limit) : out,
    scanned: out.length,
    total: out.length,
  };
}

/**
 * 附件仓库根：兼容传入 attachments 根 / v1 / v1/objects 三种写法。
 * 三种都探不到目录时把错误带出去 —— 报「哪个候选路径不存在」比报一个拼出来的
 * candidates[0] 更接近用户配置的东西。
 */
async function resolveObjectsRoot(attachmentsDir) {
  const base = path.resolve(String(attachmentsDir || "."));
  const candidates = [
    path.join(base, "v1", "objects"),
    path.join(base, "objects"),
    base,
  ];
  for (const c of candidates) {
    const st = await fsp.stat(c).catch(() => null);
    if (st && st.isDirectory()) return { root: c };
  }
  let lastErr = null;
  for (const c of candidates) {
    try {
      await fsp.stat(c);
    } catch (e) {
      lastErr = e;
      break;
    }
  }
  if (lastErr) {
    return mapFsError(lastErr, "附件仓库目录", base, 500, { isDir: true });
  }
  return {
    code: "dir_not_dir",
    status: 500,
    error: `附件仓库根不是目录（试过 v1/objects、objects、根）：${base}`,
  };
}

// ─────────────────────────────────────────────────────────────
// 工作流参考图检测
// ─────────────────────────────────────────────────────────────

/** 类型名压平后含 loadimage，或正好是 imageload，就算参考图装载节点。 */
function isRefLoaderType(type) {
  if (typeof type !== "string") return false;
  const squashed = type.trim().replace(/[\s_-]/g, "").toLowerCase();
  if (!squashed) return false;
  return squashed.includes("loadimage") || squashed === "imageload";
}

/** 从 inputs 里挑图片键：优先 image，其次 image_path / imagePath / filename 之类。 */
function pickImageKey(inputs) {
  const keys = Object.keys(inputs || {});
  if (keys.includes("image")) return "image";
  const lower = new Map(keys.map((k) => [k.toLowerCase(), k]));
  for (const want of ["image_path", "imagepath", "filename", "path", "file"]) {
    if (lower.has(want)) return lower.get(want);
  }
  const fuzzy = keys.find((k) => /^image/i.test(k));
  return fuzzy || "image";
}

/** 当前值可能是字面量，也可能是连线 [nodeId, slot]；连线不算默认值。 */
function literalValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

/** 剥掉 {prompt:{...}} / {workflow:{...}} 包装，拿到节点图本体。 */
function unwrapGraph(input) {
  if (!input || typeof input !== "object") return null;
  if (Array.isArray(input.nodes)) return input; // ComfyUI UI 格式
  const wrapped = input.prompt ?? input.workflow ?? input.api ?? input.graph;
  if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
    // 只有包着的东西看起来像图才继续剥，避免把普通字段当图
    const inner = unwrapGraph(wrapped);
    if (inner) return inner;
  }
  return input;
}

/**
 * 扫工作流里所有参考图装载节点。
 * 认 API 格式 { "1": { class_type, inputs } } 与 UI 格式 { nodes: [...] }，
 * 也认 { prompt: {...} } / { workflow: {...} } 包装。
 */
export function detectRefInputs(workflowJson) {
  const graph = unwrapGraph(workflowJson);
  if (!graph || typeof graph !== "object") return { needsRef: false, nodes: [] };

  const nodes = [];

  if (Array.isArray(graph.nodes)) {
    // UI 格式：widgets_values 是数组，LoadImage 的图片名通常在 [0]
    for (const n of graph.nodes) {
      if (!n || typeof n !== "object") continue;
      if (!isRefLoaderType(n.type)) continue;
      let current = null;
      const wv = Array.isArray(n.widgets_values) ? n.widgets_values : null;
      if (wv && typeof wv[0] === "string") current = wv[0];
      if (current === null && n.inputs && typeof n.inputs === "object") {
        current = literalValue(n.inputs.image);
      }
      nodes.push({
        nodeId: String(n.id ?? ""),
        type: String(n.type),
        inputKey: "image",
        current,
      });
    }
    return { needsRef: nodes.length > 0, nodes };
  }

  // API 格式
  for (const [id, node] of Object.entries(graph)) {
    if (!node || typeof node !== "object" || Array.isArray(node)) continue;
    if (!isRefLoaderType(node.class_type)) continue;
    const inputs = node.inputs && typeof node.inputs === "object" ? node.inputs : {};
    const key = pickImageKey(inputs);
    nodes.push({
      nodeId: String(id),
      type: String(node.class_type),
      inputKey: key,
      current: literalValue(inputs[key]),
    });
  }

  return { needsRef: nodes.length > 0, nodes };
}

// ─────────────────────────────────────────────────────────────
// 导入文件名
// ─────────────────────────────────────────────────────────────

/**
 * 保留原名可读性，但压成 ASCII：ComfyUI 的 LoadImage 列表与部分前端在非 ASCII
 * 文件名上会出乱码，导入名统一走安全字符集。
 */
function asciiStem(raw) {
  const stem = String(raw || "").replace(/\.[^.]+$/, "");
  return stem
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

function shortHash(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex").slice(0, 8);
}

/** 原名够用就用原名，否则退回内容指纹（保证同一份源取到同一个 base，重名才有意义）。 */
function importBaseName(origin, seed) {
  const stem = asciiStem(origin);
  if (stem.length >= 3) return stem;
  return `ref_${shortHash(seed)}`;
}

/**
 * Windows 上 CON / PRN / NUL / COM1..9 / LPT1..9（带扩展名也算）无法创建文件，
 * 落盘必失败且报错指向不明，这里统一加下划线前缀。
 */
function windowsSafeName(name) {
  if (WIN_RESERVED_RE.test(name)) return { name: `_${name}`, fixed: true };
  return { name, fixed: false };
}

// ─────────────────────────────────────────────────────────────
// 服务
// ─────────────────────────────────────────────────────────────

export function createRefImageService(options = {}) {
  // 空字符串会让 path.resolve 退回进程 cwd，这里显式拦掉，避免误读工作区。
  const rawInput = String(options.comfyInputDir || "").trim();
  const rawPose = String(options.poseRoot || "").trim();
  const rawAttach = String(options.attachmentsDir || "").trim();
  const comfyInputDir = rawInput ? path.resolve(rawInput) : "";
  const poseRoot = rawPose ? path.resolve(rawPose) : "";
  const attachmentsDir = rawAttach ? path.resolve(rawAttach) : "";
  // comfyBase 目前不参与出图（本模块只做文件与 HTTP 层面的搬运），
  // 保留在签名里以便上层统一传参，并在 /refs 的返回里带出，方便前端排查。
  const comfyBase = String(options.comfyBase || "");

  const poseImgDir = poseRoot ? path.join(poseRoot, "img") : "";
  const poseThumbDir = poseRoot ? path.join(poseRoot, "thumbs") : "";
  const posesJsonPath = path.join(stateDir, "poses.json");

  let disposed = false;

  // poses.json 缓存：按 mtimeMs + size 判失效，命中时连 code 一起回放
  let poseCache = { key: "", data: null, error: null, code: null };
  // 附件嗅探缓存：abs → { mtime, kind }
  const sniffCache = new Map();

  /**
   * 「文件还没生成」和「文件生成了但坏了」是两种故障：
   * 前者是本插件首次启动的正常状态（返回 200 + 空列表），后者必须 500 并指出坏在哪个字符。
   */
  async function loadPoses() {
    let st;
    try {
      st = await fsp.stat(posesJsonPath);
    } catch (e) {
      const c = e?.code;
      if (c === "ENOENT" || c === "ENOTDIR") {
        return { data: null, error: `poses.json 尚未生成：${posesJsonPath}`, code: "poses_missing", status: 200 };
      }
      return {
        data: null,
        error: `poses.json 无法访问（${c || e?.message || e}）：${posesJsonPath}`,
        code: "poses_unreadable",
        status: 500,
      };
    }
    const key = `${Math.round(st.mtimeMs)}:${st.size}`;
    if (poseCache.key === key) return poseCache;

    let raw;
    try {
      raw = await fsp.readFile(posesJsonPath, "utf8");
    } catch (e) {
      poseCache = {
        key,
        data: null,
        error: `poses.json 读取失败（${e?.code || e?.message || e}）：${posesJsonPath}`,
        code: "poses_unreadable",
        status: 500,
      };
      return poseCache;
    }

    let json;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      poseCache = {
        key,
        data: null,
        error: `poses.json 解析失败：${jsonParseHint(raw, e?.message)}；${e?.message || e}`,
        code: "poses_bad_json",
        status: 500,
      };
      return poseCache;
    }

    try {
      const data = normalizePoseData(json);
      poseCache = { key, data, error: null, code: null, status: 200 };
      return poseCache;
    } catch (e) {
      poseCache = {
        key,
        data: null,
        error: `poses.json 结构无法归一（顶层应为数组或 { items:[...] }）：${e?.message || e}`,
        code: "poses_bad_shape",
        status: 500,
      };
      return poseCache;
    }
  }

  /**
   * 姿势图定位：full 在 img/，thumb 在 thumbs/ 且扩展名多为 .jpg。
   * 返回三种形态：{ abs, root, ext, size } 命中；{ code, status, error } 命中了但越界；
   * null 就是没有这张图。
   */
  async function resolvePoseFile(file, size) {
    if (!poseRoot) return null;
    const plain = safeFileName(file);
    if (!plain) return null;
    const stem = plain.replace(/\.[^.]+$/, "");
    const isThumb = size !== "full";

    const dir = isThumb ? poseThumbDir : poseImgDir;
    const candidates = isThumb
      ? [`${stem}.jpg`, `${stem}.jpeg`, `${stem}.png`, `${stem}.webp`, plain]
      : [plain, `${stem}.png`, `${stem}.jpg`, `${stem}.jpeg`, `${stem}.webp`];

    for (const name of candidates) {
      const abs = safePath(dir, name);
      if (!abs) continue;
      const st = await statFile(abs);
      if (!st) continue;
      // 导入接口直接拿这个 abs 去 copyFile，不经过 streamImage，所以越界复核要在这里做一次
      const inside = await verifyRealInside(dir, abs, "姿势图");
      if (inside.code) return inside;
      return { abs, ext: path.extname(abs).toLowerCase(), size: st.size, root: dir };
    }
    return null;
  }

  /**
   * 解析 sha256（完整或前缀）到仓库里的实际文件。
   * 路径 = objectsRoot/<前2位>/<完整 sha256>。
   */
  async function resolveAttachment(name) {
    if (!attachmentsDir) return { code: "dir_unset", status: 500, error: "附件目录未配置" };
    const rootRes = await resolveObjectsRoot(attachmentsDir);
    if (rootRes.code) return rootRes;
    const objectsRoot = rootRes.root;
    const rootReady = await probeDir(objectsRoot, "附件仓库目录");
    if (rootReady.code) return rootReady;

    const n = String(name || "").trim().toLowerCase();
    if (!n) return { code: "bad_param", status: 400, error: "缺 name" };
    if (!SHA_FULL_RE.test(n) && !SHA_PREFIX_RE.test(n)) {
      return { code: "bad_param", status: 400, error: "name 必须是 sha256（64 位十六进制）或其前缀" };
    }

    const shard = n.slice(0, 2);
    const dir = resolveInside(objectsRoot, shard);
    if (!dir) return { code: "path_escape", status: 400, error: `非法附件分片路径：${shard}` };

    if (n.length === 64) {
      const abs = safePath(dir, n);
      if (!abs) return { code: "path_escape", status: 400, error: "非法附件路径" };
      const st = await statFile(abs);
      if (!st) return { code: "file_missing", status: 404, error: `附件不存在：${n}` };
      // 拿 objectsRoot 而不是 dir 做基准：分片目录本身也可能是个指向外部的 junction
      const inside = await verifyRealInside(objectsRoot, abs, "附件图片");
      if (inside.code) return inside;
      return { abs, size: st.size, sha: n, root: objectsRoot };
    }

    let entries;
    try {
      entries = await fsp.readdir(dir);
    } catch (e) {
      const c = e?.code;
      // 分片目录还不存在 = 这个前缀底下没东西，不是仓库坏了
      if (c === "ENOENT" || c === "ENOTDIR") {
        return { code: "file_missing", status: 404, error: `附件不存在：${n}（分片 ${shard} 无此目录）` };
      }
      return mapFsError(e, "附件分片目录", dir, 500, { isDir: true });
    }
    const hits = entries.filter((e) => e.toLowerCase().startsWith(n));
    if (!hits.length) return { code: "file_missing", status: 404, error: `附件不存在：${n}` };
    if (hits.length > 1) {
      return {
        code: "sha_ambiguous",
        status: 400,
        error: `sha 前缀 ${n} 匹配到 ${hits.length} 个文件，请给更长前缀`,
      };
    }
    const abs = safePath(dir, hits[0]);
    if (!abs) return { code: "path_escape", status: 400, error: "非法附件路径" };
    const st = await statFile(abs);
    if (!st) return { code: "file_missing", status: 404, error: `附件不存在：${hits[0]}` };
    const inside = await verifyRealInside(objectsRoot, abs, "附件图片");
    if (inside.code) return inside;
    return { abs, size: st.size, sha: hits[0].toLowerCase(), root: objectsRoot };
  }

  /** 列附件仓库里的图片，按 mtime 降序，只保留能嗅探成 png/jpg/webp 的。 */
  async function listAttachments(limit) {
    if (!attachmentsDir) return { code: "dir_unset", status: 500, error: "附件目录未配置" };
    const rootRes = await resolveObjectsRoot(attachmentsDir);
    if (rootRes.code) return rootRes;
    const objectsRoot = rootRes.root;
    const rootReady = await probeDir(objectsRoot, "附件仓库目录");
    if (rootReady.code) return rootReady;

    let shards;
    try {
      shards = await fsp.readdir(objectsRoot, { withFileTypes: true });
    } catch (e) {
      return mapFsError(e, "附件仓库目录", objectsRoot, 500, { isDir: true });
    }

    const candidates = [];
    const warnings = [];
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      if (!/^[0-9a-f]{2}$/i.test(shard.name)) continue;
      const dir = path.join(objectsRoot, shard.name);
      let files;
      try {
        files = await fsp.readdir(dir, { withFileTypes: true });
      } catch (e) {
        // 单个分片读不了不该整个列表 500，但也不能无声吞掉
        warnings.push(`${shard.name}/ 无法读取（${e?.code || e?.message || e}）`);
        continue;
      }
      for (const f of files) {
        if (!f.isFile()) continue;
        if (!SHA_FULL_RE.test(f.name)) continue;
        const abs = path.join(dir, f.name);
        const st = await statFile(abs);
        if (!st) continue;
        candidates.push({ abs, sha: f.name.toLowerCase(), size: st.size, mtime: Math.round(st.mtimeMs) });
      }
    }

    candidates.sort((a, b) => b.mtime - a.mtime);

    const items = [];
    for (const c of candidates) {
      if (items.length >= limit) break;
      const cached = sniffCache.get(c.abs);
      let kind = cached && cached.mtime === c.mtime ? cached.kind : null;
      if (!cached || cached.mtime !== c.mtime) {
        kind = await sniffFileKind(c.abs);
        sniffCache.set(c.abs, { mtime: c.mtime, kind });
      }
      if (!kind) continue; // 非图片（.txt / .pdf 之类）直接跳过
      items.push({ sha: c.sha, ext: kind, size: c.size, mtime: c.mtime });
    }

    return {
      items,
      scanned: candidates.length,
      total: items.length,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  /**
   * 落盘命名：<base>.<ext>，重名改 <base>-1.<ext> … 最多试到 -100。
   * 用 O_EXCL 语义写入，绝不覆盖别人刚导进来的图。
   * original 记的是「本该叫什么」，不记改写后的名字，前端才能判断这是不是原样。
   */
  async function writeWithSuffix(base, ext, writer) {
    const first = `${base}.${ext}`;
    for (let i = 0; i <= MAX_NAME_SUFFIX; i += 1) {
      const candidate = i === 0 ? first : `${base}-${i}.${ext}`;
      const raw = windowsSafeName(candidate).name;
      const dest = path.join(comfyInputDir, raw);
      try {
        await writer(dest);
        return {
          name: raw,
          dest,
          renamed: i > 0,
          original: first,
          candidate,
          reserved: raw !== candidate,
        };
      } catch (e) {
        if (e?.code === "EEXIST") continue;
        throw e;
      }
    }
    throw httpError(
      `${base} 在导入目录里的 ${MAX_NAME_SUFFIX} 个序号名全被占用，无法落盘`,
      500,
      "import_name_exhausted",
    );
  }

  /** 目标文件名被改写时把原因写进响应，别让前端拿 name 猜发生了什么。 */
  function placedFields(placed) {
    const out = {
      name: placed.name,
      path: placed.dest,
      renamed: placed.renamed,
      original: placed.original,
    };
    if (placed.reserved) {
      out.note = `${placed.candidate} 属于 Windows 保留设备名，无法创建，已加前缀 _ 另存为 ${placed.name}`;
      out.reservedName = true;
    }
    return out;
  }

  /** 拷源文件进输入目录。 */
  async function placeImport(srcPath, ext, origin) {
    const base = importBaseName(origin, `${srcPath}:${ext}`);
    return writeWithSuffix(base, ext, (dest) =>
      fsp.copyFile(srcPath, dest, FS_CONST.COPYFILE_EXCL));
  }

  /** 写内存 buffer 进输入目录。 */
  async function placeBuffer(buf, ext, origin) {
    const seed = crypto.createHash("sha256").update(buf).digest("hex");
    const base = importBaseName(origin, seed);
    return writeWithSuffix(base, ext, (dest) => fsp.writeFile(dest, buf, { flag: "wx" }));
  }

  function decodeDataUrl(value) {
    if (typeof value !== "string" || !value) return null;
    const m = /^data:([^,]*?),([\s\S]*)$/i.exec(value);
    if (!m) return null;
    const meta = m[1] || "";
    if (!/;base64/i.test(meta)) return null;
    const body = m[2];
    if (!body) return null;
    let buf;
    try {
      buf = Buffer.from(body, "base64");
    } catch {
      return null;
    }
    if (!buf.length) return null;
    return buf;
  }

  // ── 路由 ────────────────────────────────────────────────────

  function guarded(spec) {
    return {
      kind: spec.kind,
      path: spec.path,
      handler: async (req, res) => {
        // 不再因为 disposed 就返回 503。
        // 原因：宿主重载插件时，旧实例注册的路由会留在 webServer 路由表里，
        // 而新实例 register 同一路径会抛 duplicate 被 catch 掉——于是真正在服务
        // 请求的是这个已 dispose 的旧实例。本服务全是无状态文件读取，
        // dispose 只是清了两个缓存，继续服务完全安全，返回 503 反而是故障。
        if (!sameOriginAllowed(req, res)) return;
        try {
          await spec.handler(req, res);
        } catch (e) {
          const status = Number(e?.status) || 500;
          // Node 的 fs Error 自带 ENOENT / EACCES 这类大写 code，不能直接当业务 code 吐给前端；
          // 只认我们自己设的蛇形 code，其余统一 internal。
          const raw = typeof e?.code === "string" ? e.code : "";
          const code = /^[a-z][a-z0-9_]*$/.test(raw) ? raw : "internal";
          if (res.headersSent) {
            try { res.destroy(); } catch { /* 已断开 */ }
            return;
          }
          fail(res, status, code, String(e?.message || e));
        }
      },
    };
  }

  const routes = () => [
    // 1. 姿势库列表（分页 + 分类筛选）
    guarded({
      kind: "exact",
      path: "/prompt-board/poses",
      handler: async (req, res) => {
        const params = queryOf(req);
        const offset = intParam(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
        const limit = intParam(params, "limit", DEFAULT_PAGE, 1, MAX_PAGE);
        const category = params.get("category") || "";

        // 姿势库的图全在 poseRoot 下面，根不可用时列表拿到也没法显示，
        // 直接说清哪个目录坏了，比返回一页 404 的图更有用。
        const rootReady = await probeDir(poseRoot, "姿势库根目录（poseRoot）");
        if (rootReady.code) return fail(res, rootReady.status, rootReady.code, rootReady.error);

        const loaded = await loadPoses();
        if (!loaded.data) {
          if (loaded.code === "poses_missing") {
            // 首次启动、还没生成索引：这是正常状态，不是错误
            return sendJson(res, 200, {
              ok: true,
              code: loaded.code,
              total: 0,
              offset,
              limit,
              items: [],
              categories: [],
              note: "poses.json 尚未生成",
              error: loaded.error,
            });
          }
          return fail(res, loaded.status || 500, loaded.code || "poses_unreadable", loaded.error);
        }

        const filter = categoryFilterSet(loaded.data.categories, category);
        const pool = filter
          ? loaded.data.items.filter((it) => filter.has(it.category))
          : loaded.data.items;

        const page = pool.slice(offset, offset + limit);
        // total 是「筛选后的总数」，翻过头时 items 为空但 total 仍然正确；
        // note 让前端能区分「本来就没图」「筛选没命中」和「offset 传大了」。
        let note;
        let overflow = false;
        if (!page.length) {
          if (offset >= pool.length && pool.length > 0) {
            overflow = true;
            note = "offset 超出总数";
          } else if (filter) {
            note = `分类「${category}」下没有姿势`;
          } else {
            note = "姿势库里没有数据";
          }
        }
        sendJson(res, 200, {
          ok: true,
          total: pool.length,
          offset,
          limit,
          items: page,
          categories: loaded.data.categories,
          filtered: filter ? category : null,
          ...(note ? { note, overflow } : {}),
        });
      },
    }),

    // 2. 姿势图代理（thumb 走 thumbs/，full 走 img/）
    guarded({
      kind: "exact",
      path: "/prompt-board/pose-img",
      handler: async (req, res) => {
        const params = queryOf(req);
        const file = params.get("file") || "";
        const size = params.get("size") === "full" ? "full" : "thumb";
        if (!file) return fail(res, 400, "bad_param", "缺 file 参数");
        if (!safeFileName(file)) {
          return fail(res, 400, "bad_param", "file 必须是纯文件名，不允许路径分隔符或 ..");
        }
        const rootReady = await probeDir(poseRoot, "姿势库根目录（poseRoot）");
        if (rootReady.code) return fail(res, rootReady.status, rootReady.code, rootReady.error);

        const hit = await resolvePoseFile(file, size);
        // 命中了但越界（symlink）会带回 code，这个要原样报出去，不能当成 404 吞掉
        if (hit && hit.code) return fail(res, hit.status || 403, hit.code, hit.error);
        if (!hit) {
          // 先确认是「图没了」还是「那个子目录坏了」，别把目录故障说成文件不存在
          const wanted = size === "full" ? poseImgDir : poseThumbDir;
          const dirReady = await probeDir(
            wanted,
            size === "full" ? "姿势原图目录（poseRoot/img）" : "姿势缩略图目录（poseRoot/thumbs）",
          );
          if (dirReady.code) return fail(res, dirReady.status, dirReady.code, dirReady.error);
          return fail(res, 404, "file_missing", `姿势图不存在：${file}`);
        }
        await streamImage(res, { abs: hit.abs, root: hit.root, label: "姿势图" });
      },
    }),

    // 3a. ComfyUI 输入目录列表
    guarded({
      kind: "exact",
      path: "/prompt-board/refs",
      handler: async (req, res) => {
        const params = queryOf(req);
        const limit = intParam(params, "limit", MAX_PAGE, 1, MAX_PAGE);
        const listed = await listImageDir(comfyInputDir, "ComfyUI 输入目录（comfyInputDir）", limit);
        if (listed.code) return fail(res, listed.status, listed.code, listed.error);
        sendJson(res, 200, {
          ok: true,
          dir: comfyInputDir,
          comfyBase,
          // total 是目录里的真实张数，items 才是 limit 截断后的那页
          total: listed.total,
          scanned: listed.scanned ?? listed.items.length,
          limit,
          items: listed.items,
          ...(listed.items.length ? {} : { note: "输入目录里没有 png/jpg/webp 图片" }),
        });
      },
    }),

    // 3b. ComfyUI 输入目录单图代理
    guarded({
      kind: "exact",
      path: "/prompt-board/ref-img",
      handler: async (req, res) => {
        const params = queryOf(req);
        const name = params.get("name") || "";
        if (!name) return fail(res, 400, "bad_param", "缺 name 参数");
        if (!safeFileName(name)) {
          return fail(res, 400, "bad_param", "name 必须是纯文件名，不允许路径分隔符或 ..");
        }
        const rootReady = await probeDir(comfyInputDir, "ComfyUI 输入目录（comfyInputDir）");
        if (rootReady.code) return fail(res, rootReady.status, rootReady.code, rootReady.error);
        const abs = safePath(comfyInputDir, name);
        if (!abs) return fail(res, 400, "path_escape", `name 解析后不在输入目录内：${name}`);
        await streamImage(res, { abs, root: comfyInputDir, label: "输入目录图片" });
      },
    }),

    // 4. 导入参考图到 ComfyUI 输入目录
    guarded({
      kind: "exact",
      path: "/prompt-board/ref-import",
      handler: async (req, res) => {
        if (req.method !== "POST") {
          return fail(res, 405, "method_not_allowed", `ref-import 只接受 POST，收到 ${req.method || "?"}`);
        }
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const source = String(body.source || "").trim();
        if (!source) return fail(res, 400, "bad_param", "缺 source（pose / attachment / upload）");

        const rootReady = await probeDir(comfyInputDir, "ComfyUI 输入目录（comfyInputDir）");
        if (rootReady.code) return fail(res, rootReady.status, rootReady.code, rootReady.error);

        if (source === "pose") {
          const file = String(body.file || body.name || "");
          if (!file) return fail(res, 400, "bad_param", "缺 file");
          if (!safeFileName(file)) {
            return fail(res, 400, "bad_param", "file 必须是纯文件名，不允许路径分隔符或 ..");
          }
          // 姿势库原图优先，退而取缩略图（前端可能直接把 thumb 名传回来）
          const hit = await resolvePoseFile(file, "full");
          if (hit && hit.code) return fail(res, hit.status || 403, hit.code, hit.error);
          if (!hit) return fail(res, 404, "file_missing", `姿势图不存在：${file}`);
          const kind = await sniffFileKind(hit.abs);
          if (!kind) return fail(res, 415, "file_not_image", `该文件头不是 png/jpg/webp：${file}`);
          const ext = EXT_BY_KIND[kind];
          const placed = await placeImport(hit.abs, ext, path.basename(hit.abs));
          return sendJson(res, 200, {
            ok: true,
            source,
            ...placedFields(placed),
            ext,
            bytes: hit.size,
            origin: path.basename(hit.abs),
          });
        }

        if (source === "attachment") {
          const resolved = await resolveAttachment(body.name || body.sha || "");
          if (resolved.code) {
            return fail(res, resolved.status || 400, resolved.code, resolved.error);
          }
          if (resolved.size > MAX_IMPORT_BYTES) {
            return fail(
              res, 413, "file_too_large",
              `文件 ${resolved.size} 字节，超过 ${MAX_IMPORT_BYTES} 字节上限`,
            );
          }
          const kind = await sniffFileKind(resolved.abs);
          if (!kind) {
            return fail(res, 415, "file_not_image", "无法从文件头识别为 png/jpg/webp，拒绝猜测扩展名");
          }
          const ext = EXT_BY_KIND[kind];
          const placed = await placeImport(
            resolved.abs, ext, resolved.sha ? `ref_${resolved.sha.slice(0, 12)}` : "",
          );
          return sendJson(res, 200, {
            ok: true,
            source,
            ...placedFields(placed),
            ext,
            bytes: resolved.size,
            sha: resolved.sha,
          });
        }

        if (source === "upload") {
          const buf = decodeDataUrl(body.dataUrl);
          if (!buf) {
            return fail(
              res, 400, "bad_param",
              "dataUrl 必须是 data:<mime>;base64,<payload> 形式",
            );
          }
          if (buf.length > MAX_IMPORT_BYTES) {
            return fail(
              res, 413, "file_too_large",
              `图片 ${buf.length} 字节，超过 ${MAX_IMPORT_BYTES} 字节上限`,
            );
          }
          const kind = sniffImage(buf.subarray(0, SNIFF_BYTES));
          if (!kind) return fail(res, 415, "file_not_image", "上传内容文件头不是 png/jpg/webp");
          const ext = EXT_BY_KIND[kind];
          const placed = await placeBuffer(buf, ext, "");
          return sendJson(res, 200, {
            ok: true,
            source,
            ...placedFields(placed),
            ext,
            bytes: buf.length,
          });
        }

        return fail(
          res, 400, "bad_param",
          `未知 source：${source}（只支持 pose / attachment / upload）`,
        );
      },
    }),

    // 5. 附件仓库列表（对话里发过的图）
    guarded({
      kind: "exact",
      path: "/prompt-board/attachments",
      handler: async (req, res) => {
        const params = queryOf(req);
        const limit = intParam(params, "limit", DEFAULT_ATTACH_LIMIT, 1, MAX_PAGE);
        const listed = await listAttachments(limit);
        if (listed.code) return fail(res, listed.status, listed.code, listed.error);
        sendJson(res, 200, {
          ok: true,
          total: listed.items.length,
          scanned: listed.scanned,
          items: listed.items,
          ...(listed.items.length ? {} : { note: "附件仓库里没有 png/jpg/webp 图片" }),
          ...(listed.warnings ? { warnings: listed.warnings } : {}),
        });
      },
    }),

    // 6. 附件单图代理（前端画廊直接显示）
    guarded({
      kind: "exact",
      path: "/prompt-board/attachment-img",
      handler: async (req, res) => {
        const params = queryOf(req);
        const sha = params.get("sha") || params.get("name") || "";
        if (!sha) return fail(res, 400, "bad_param", "缺 sha 参数");
        const resolved = await resolveAttachment(sha);
        if (resolved.code) {
          return fail(res, resolved.status || 400, resolved.code, resolved.error);
        }
        // 内容类型由流内部的嗅探决定，这里不再预判扩展名
        await streamImage(res, { abs: resolved.abs, root: resolved.root, label: "附件图片" });
      },
    }),
  ];

  function dispose() {
    disposed = true;
    poseCache = { key: "", data: null, error: null, code: null };
    sniffCache.clear();
  }

  return { routes, dispose };
}

/** 嗅探结果（png/jpg/webp）→ 带点的扩展名，供 MIME 表查。 */
function EXT_BY_KEY(kind) {
  return `.${EXT_BY_KIND[kind] || "png"}`;
}
