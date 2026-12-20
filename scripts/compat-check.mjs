/**
 * 发布前自检 + 升级兼容自检：一条命令确认「这个插件现在能不能发布 / dsh 升级后还能不能加载」。
 *
 *   node scripts/compat-check.mjs
 *   node scripts/compat-check.mjs --no-net      # 跳过 ComfyUI 联网项
 *   node scripts/compat-check.mjs --json        # 机器可读
 *   node scripts/compat-check.mjs --help
 *
 * 也可以被 import（scripts/verify.mjs 就是这么用的）：
 *   import { runChecks } from "./compat-check.mjs";
 *   const { rows, failed, warned, passed, skipped, ok } = await runChecks();
 *
 * 检查分四组：
 *
 * A. 兼容层（原有九项，一项不删）——dsh 升级后依赖的 API 面还在不在
 *   1. 宿主 dsh 版本，以及 dsh.engines.dsh 是否还覆盖它
 *   2. 两个 slot id 是否仍存在于官方 slot 目录
 *   3. 用到的 --dsw-alias-* 主题令牌是否仍存在
 *   4. Host 侧的 webServer.register 与 locale.register/bind 是否仍在
 *   5. 本插件 webServer 用法
 *   6. ComfyUI 是否在线、/prompt 与 /history 是否还认这套调用
 *   7~8. data/library.json 与 data/workflows.json 存在且可解析
 *
 * B. 语法层——index.js / client.js / lib/*.js 逐个 node --check
 * C. 包元数据层——package.json 字段完整性 + files 数组每一项真实存在
 * D. 物料层——data/*.json 可解析、locale 双语 meta、icon.svg 合法、
 *            *.bak-* 残留、源码里残留的 D:\ 硬编码盘符
 *
 * 结果四档：
 *   PASS  通过          FAIL  必须修，发布前阻塞
 *   WARN  建议清理      SKIP  条件不满足（--no-net / 文件还没创建 / 宿主目录不存在）
 *
 * 宿主目录不存在时，五个依赖宿主的检查项（dsh 版本、slot 席位、主题令牌、
 * webServer.register、locale.register/bind）一律报 SKIP 而不是 FAIL：
 * 第三方机器上没装 dsh 是常态，不是「这个插件坏了」。
 * 只有「宿主目录在、但内容对不上」（版本超范围、slot 消失、令牌消失）才 FAIL。
 * 宿主根按 --dsh-root → PROMPT_BOARD_DSH_ROOT → 默认值 的顺序取值。
 *
 * 没有 FAIL → exit 0（PASS / WARN / SKIP 都算过）；有 FAIL → exit 1。
 *
 * 除 ComfyUI 探测外全部只读，不改任何文件。
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync, execFileSync } from "node:child_process";
import { parseArgs, printHelp, printEffective, textWidth } from "./_args.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

/** 宿主 dsh 安装位置。跟 build-* 一样走 CLI > env > 默认值。 */
const DEFAULT_DSH_ROOT = "D:\\dsh_desk\\resources\\app\\dsh";

const SPEC = [
  {
    key: "dshRoot",
    flag: "dsh-root",
    env: "PROMPT_BOARD_DSH_ROOT",
    kind: "path",
    default: DEFAULT_DSH_ROOT,
    label: "宿主 dsh 根",
    desc: "含 package.json 与 node_modules/@deepseek-ai 的那一层",
  },
  {
    key: "noNet",
    flag: "no-net",
    env: "PROMPT_BOARD_NO_NET",
    kind: "bool",
    default: false,
    label: "跳过联网检查",
    desc: "CI / 无 ComfyUI 环境下用",
  },
  {
    key: "json",
    flag: "json",
    env: "PROMPT_BOARD_JSON",
    kind: "bool",
    default: false,
    label: "JSON 输出",
    desc: "机器可读，供 verify.mjs 与 CI 汇总",
  },
];

/** 本插件实际用到的 API 面，改代码时同步改这里。 */
const SLOTS = [
  "conversation.session.header.utilities",
  "conversation.hero.frame",
  "shell.overlay",
  "sidebar.panellist",
  "main",
];
const TOKENS = [
  "bg-layer-1", "bg-layer-2", "bg-layer-3",
  "border-l2", "border-l3",
  "label-primary", "label-secondary", "label-tertiary",
  "interactive-bg-hover", "interactive-bg-hover-accent",
  "state-success-primary", "state-error-primary", "state-warn-primary",
  "brand-primary", "button-ghost-active-fill", "border-selected",
];

/** package.json 必须有的顶层字段。 */
const REQUIRED_FIELDS = [
  "name", "version", "description", "license", "repository",
  "author", "keywords", "exports", "files",
];
/** `files` 里必须出现的发布物料。 */
const REQUIRED_FILES_ENTRIES = ["locale", "README.md", "LICENSE"];

/** 源码里允许出现 D:\ 的文件（其余文件里的 D:\ 都算残留硬编码）。 */
const SOURCE_TARGETS = ["index.js", "client.js"];

const ICON_MAX_BYTES = 256 * 1024;

/** 宿主目录不存在时附在所有 SKIP 行后面的一句话。 */
const HOST_HINT =
  "未找到宿主目录，设 PROMPT_BOARD_DSH_ROOT 或 --dsh-root 指向 dsh 安装根";

// ─────────────────────── 宿主根取值（CLI > env > 默认值） ───────────────────────

/**
 * 从原始 argv 里取一个 --flag 的值。取不到返回 null。
 * 不直接用 _args.mjs 的结果：那边的优先级是 env > CLI（build-* 的历史约定），
 * 宿主根这里要求 CLI 压过 env，否则临时指错一次 env 就一直改不回来了。
 */
function cliFlagValue(flag) {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (a === `--${flag}`) {
      const next = argv[i + 1];
      if (next !== undefined && !String(next).startsWith("--")) return String(next).trim();
      return "";
    }
    if (a.startsWith(`--${flag}=`)) return a.slice(flag.length + 3).trim();
  }
  return null;
}

/**
 * 宿主根：--dsh-root > PROMPT_BOARD_DSH_ROOT > preferred（parseArgs 给的值）> 默认值。
 *
 * @param {string} [preferred]
 * @returns {string}
 */
export function resolveDshRoot(preferred) {
  const fromCli = cliFlagValue("dsh-root");
  if (fromCli) return fromCli;
  const fromEnv = String(process.env.PROMPT_BOARD_DSH_ROOT || "").trim();
  if (fromEnv) return fromEnv;
  const p = String(preferred || "").trim();
  if (p) return p;
  return DEFAULT_DSH_ROOT;
}

/** 宿主目录是否根本不存在。不存在 = 这台机器没装 dsh（或指错了），一律走 SKIP。 */
function hostMissing(dshRoot) {
  const dir = String(dshRoot || "").trim();
  if (!dir) return true;
  try {
    return !existsSync(dir);
  } catch {
    return true;
  }
}

/** 依赖宿主的那几项统一走这里：目录不在就 SKIP，并把该怎么设写清楚。 */
function skipNoHost(ctx, group, name, dshRoot) {
  skip(ctx, group, name, `${HOST_HINT}（当前：${dshRoot || "(空)"}）`);
}

// ─────────────────────────── 结果收集 ───────────────────────────

/**
 * @typedef {{name:string, status:"PASS"|"FAIL"|"WARN"|"SKIP", group:string, detail:string}} Row
 */

/** 每组一个结果条目的容器。runChecks() 每次调用都新建，避免重复调用污染。 */
function makeCtx(opts) {
  return { rows: [], opts };
}

function push(ctx, group, name, status, detail) {
  ctx.rows.push({ name, status, group, detail: detail == null ? "" : String(detail) });
}

const pass = (ctx, g, n, d) => push(ctx, g, n, "PASS", d);
const fail = (ctx, g, n, d) => push(ctx, g, n, "FAIL", d);
const warn = (ctx, g, n, d) => push(ctx, g, n, "WARN", d);
const skip = (ctx, g, n, d) => push(ctx, g, n, "SKIP", d);

/** 通过/失败二选一的便捷写法。 */
function judge(ctx, g, n, ok, okDetail, badDetail) {
  if (ok) pass(ctx, g, n, okDetail);
  else fail(ctx, g, n, badDetail);
}

async function readText(path) {
  try { return await readFile(path, "utf8"); } catch { return null; }
}

function readTextSync(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function listDirSafe(dir) {
  try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

async function findFile(startDir, fileName, depth = 4) {
  if (depth < 0 || !existsSync(startDir)) return null;
  let entries;
  try { entries = await readdir(startDir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (e.isFile() && e.name === fileName) return join(startDir, e.name);
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const hit = await findFile(join(startDir, e.name), fileName, depth - 1);
    if (hit) return hit;
  }
  return null;
}

/** 递归找 *.bak-*（这些是要报 WARN 的残留，所以不能过滤）。 */
function findBaks(dir, acc = [], depth = 6) {
  if (depth < 0) return acc;
  for (const e of listDirSafe(dir)) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) { findBaks(p, acc, depth - 1); continue; }
    if (/\.bak-/.test(e.name)) acc.push(p);
  }
  return acc;
}

// ─────────────────────── A. 兼容层（原有检查） ───────────────────────

async function checkVersion(ctx, dshRoot) {
  const G = "兼容层";
  if (hostMissing(dshRoot)) {
    skipNoHost(ctx, G, "dsh 版本", dshRoot);
    return { host: "?", ok: false, skipped: true };
  }
  const hostPkg = join(dshRoot, "package.json");
  if (!existsSync(hostPkg)) {
    // 目录在、但不像 dsh 根（没 package.json）→ 这是「对不上」，报 FAIL。
    fail(ctx, G, "dsh 版本", `宿主目录里找不到 package.json：${hostPkg}`);
    return { host: "?", ok: false };
  }
  let host = "?";
  try {
    host = JSON.parse(readTextSync(hostPkg)).version || "?";
  } catch (e) {
    fail(ctx, G, "dsh 版本", `宿主 package.json 解析失败：${e.message}`);
    return { host, ok: false };
  }
  const own = JSON.parse(readTextSync(join(ROOT, "package.json")) || "{}");
  const range = own?.dsh?.engines?.dsh || "";
  // 只做粗判：major.minor 落在范围内即视为覆盖，避免为自检引入 semver 依赖。
  const [hmaj, hmin] = String(host).split("-")[0].split(".").map(Number);
  const [lmaj, lmin] = String(range).match(/(\d+)\.(\d+)/)?.slice(1).map(Number) || [0, 0];
  const ok = hmaj === lmaj && hmin >= lmin;
  judge(ctx, G, "dsh 版本", ok, `宿主 ${host} / 声明 ${range}`, `宿主 ${host} 超出声明 ${range || "（未声明）"}`);
  return { host, ok };
}

async function checkSlots(ctx, dshRoot) {
  const G = "兼容层";
  if (hostMissing(dshRoot)) {
    skipNoHost(ctx, G, "slot 席位", dshRoot);
    return;
  }
  const COMPS = join(dshRoot, "node_modules", "@deepseek-ai");
  const catalog = await findFile(join(COMPS, "dsh-cordis-client-runner"), "slot-catalog.ts", 5);
  if (!catalog) {
    fail(ctx, G, "slot 席位", "找不到 slot-catalog.ts（dsh 结构可能已变）");
    return;
  }
  const text = (await readText(catalog)) || "";
  const missing = SLOTS.filter((s) => !text.includes(`key: '${s}'`) && !text.includes(`key: "${s}"`));
  judge(ctx, G, "slot 席位", missing.length === 0, `${SLOTS.length} 个都在`, `已消失：${missing.join(", ")}`);
}

async function checkTokens(ctx, dshRoot) {
  const G = "兼容层";
  if (hostMissing(dshRoot)) {
    skipNoHost(ctx, G, "主题令牌", dshRoot);
    return;
  }
  const COMPS = join(dshRoot, "node_modules", "@deepseek-ai");
  const dir = join(COMPS, "dsh-client-ui-theme");
  if (!existsSync(dir)) {
    fail(ctx, G, "主题令牌", "找不到 dsh-client-ui-theme（令牌来源可能已迁移）");
    return;
  }
  const found = new Set();
  const walk = async (d, depth) => {
    if (depth < 0) return;
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) { await walk(p, depth - 1); continue; }
      if (!/\.(css|ts|js)$/.test(e.name)) continue;
      const text = await readText(p);
      if (!text) continue;
      for (const m of text.matchAll(/--dsw-alias-([a-z0-9-]+)/g)) found.add(m[1]);
    }
  };
  await walk(dir, 3);
  const missing = TOKENS.filter((x) => !found.has(x));
  judge(ctx, G, "主题令牌", missing.length === 0,
    `${TOKENS.length} 个都在`,
    `已消失：${missing.join(", ")}（会用回退色，不影响渲染）`);
}

async function checkHostApis(ctx, dshRoot) {
  const G = "兼容层";
  if (hostMissing(dshRoot)) {
    skipNoHost(ctx, G, "webServer.register", dshRoot);
    skipNoHost(ctx, G, "locale.register/bind", dshRoot);
  } else {
    const COMPS = join(dshRoot, "node_modules", "@deepseek-ai");

    const web = await findFile(join(COMPS, "dsh-host-webserver"), "index.ts", 4);
    const webReg = web ? /register\s*\(/.test((await readText(web)) || "") : false;
    judge(ctx, G, "webServer.register", webReg,
      "接口在",
      web ? "找不到 register(" : "找不到 dsh-host-webserver");

    // locale 的入口文件名在不同版本里换过（index.ts / lib/index.js / client.js 打包件），
    // 所以不认文件名，只在包内扫内容：同时出现 register( 与 bind( 就算这个 API 面还在。
    const locDir = join(COMPS, "dsh-client-locale");
    let locHit = "";
    const scan = async (d, depth) => {
      if (locHit || depth < 0) return;
      let entries;
      try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (locHit) return;
        const p = join(d, e.name);
        if (e.isDirectory()) { await scan(p, depth - 1); continue; }
        if (!/\.(ts|js)$/.test(e.name)) continue;
        const text = await readText(p);
        if (text && text.includes("register(") && text.includes("bind(")) locHit = p;
      }
    };
    await scan(locDir, 3);
    judge(ctx, G, "locale.register/bind", Boolean(locHit),
      `接口在（${locHit.replace(COMPS + "\\", "")}）`,
      "包内找不到同时含 register 与 bind 的文件");
  }

  // 这一项只读本仓库的 index.js，不碰宿主，所以与宿主目录无关，永远照跑。
  const own = await readText(join(ROOT, "index.js"));
  judge(ctx, G, "本插件 webServer 用法", Boolean(own && own.includes("webServer.register")),
    "index.js 里通过 ctx.webServer.register 挂路由",
    "index.js 里找不到 webServer.register");
}

async function checkComfy(ctx, opts) {
  const G = "兼容层";
  if (opts.noNet) {
    skip(ctx, G, "ComfyUI", "已用 --no-net 跳过");
    return;
  }
  try {
    const r = await fetch("http://127.0.0.1:8188/system_stats", { signal: AbortSignal.timeout(3000) });
    const d = await r.json();
    const ver = d?.system?.comfyui_version || "?";
    const hist = await fetch("http://127.0.0.1:8188/history", { signal: AbortSignal.timeout(3000) });
    judge(ctx, G, "ComfyUI", r.ok && hist.ok, `${ver} · /system_stats 与 /history 均可达`,
      "在线但 /system_stats 或 /history 不可达");
  } catch (e) {
    // 离线只影响「跑图」，不影响「发布」——所以是 WARN 不是 FAIL。
    warn(ctx, G, "ComfyUI", `不可达：${e.message}（离线时画板只是不能跑图，不阻塞发布）`);
  }
}

/** 原有 data 两项：library.json 与 workflows.json 存在且可解析。 */
async function checkDataCore(ctx) {
  const G = "兼容层";
  for (const f of ["library.json", "workflows.json"]) {
    const p = join(ROOT, "data", f);
    if (!existsSync(p)) { fail(ctx, G, `data/${f}`, "缺失，跑 scripts/build-*.mjs 重建"); continue; }
    const s = await stat(p);
    try {
      const parsed = JSON.parse(await readFile(p, "utf8"));
      const n = f === "library.json" ? (parsed.terms || []).length : (parsed.workflows || []).length;
      pass(ctx, G, `data/${f}`, `${n} 条 · ${(s.size / 1024).toFixed(0)} KB`);
    } catch {
      fail(ctx, G, `data/${f}`, "JSON 解析失败");
    }
  }
}

// ─────────────────────── B. 语法层（新增） ───────────────────────

/** 收齐要检查语法的 JS：index.js、client.js、lib/*.js（不含 .bak-*）。 */
function sourceJsFiles() {
  const out = [];
  for (const rel of SOURCE_TARGETS) {
    const p = join(ROOT, rel);
    if (existsSync(p)) out.push(p);
  }
  for (const e of listDirSafe(join(ROOT, "lib"))) {
    if (!e.isFile()) continue;
    if (!e.name.endsWith(".js")) continue;
    if (/\.bak-/.test(e.name)) continue;
    out.push(join(ROOT, "lib", e.name));
  }
  return out;
}

function checkSyntax(ctx) {
  const G = "语法";
  const files = sourceJsFiles();
  if (!files.length) {
    fail(ctx, G, "源码文件", "index.js / client.js / lib/*.js 一个都没找到");
    return;
  }
  // 一律用 process.execPath：跟跑本脚本的是同一个 node，不写死任何安装路径。
  const nodePath = process.execPath;
  for (const abs of files) {
    const rel = relative(ROOT, abs).replace(/\\/g, "/");
    const r = spawnSync(nodePath, ["--check", abs], { encoding: "utf8", timeout: 60_000 });
    if (r.error) {
      fail(ctx, G, `--check ${rel}`, `spawn 失败：${r.error.message}`);
      continue;
    }
    if (r.status === 0) {
      pass(ctx, G, `--check ${rel}`, "语法 OK");
      continue;
    }
    const msg = String(r.stderr || r.stdout || "").trim().split(/\r?\n/).slice(0, 3).join(" / ");
    fail(ctx, G, `--check ${rel}`, `exit ${r.status}：${msg.slice(0, 300)}`);
  }
}

// ─────────────────────── C. 包元数据层（新增） ───────────────────────

/** 按点路径取值，例如 dsh.bundle.patch。 */
function getPath(obj, dotted) {
  let cur = obj;
  for (const k of String(dotted).split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[k];
  }
  return cur;
}

function isNonEmpty(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

async function checkPackageJson(ctx) {
  const G = "包元数据";
  const pkgPath = join(ROOT, "package.json");
  if (!existsSync(pkgPath)) {
    fail(ctx, G, "package.json", "缺失");
    return;
  }
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  } catch (e) {
    fail(ctx, G, "package.json", `解析失败：${e.message}`);
    return;
  }
  pass(ctx, G, "package.json", "可解析");

  // 顶层字段 + dsh 相关三条，逐项报缺。
  const fields = [...REQUIRED_FIELDS, "dsh.bundle.patch", "dsh.engines.dsh"];
  const missing = [];
  for (const f of fields) {
    if (!isNonEmpty(getPath(pkg, f))) missing.push(f);
  }
  if (missing.length) {
    for (const f of missing) fail(ctx, G, `字段 ${f}`, "缺失或为空");
  } else {
    pass(ctx, G, "字段完整性", `${fields.length} 项都在（${fields.join(", ")}）`);
  }

  // files 数组：必须存在且是数组，然后逐项查真实存在 + 必含物料。
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  if (!Array.isArray(pkg.files)) {
    fail(ctx, G, "files 数组", "不是数组");
    return;
  }
  pass(ctx, G, "files 数组", `${files.length} 项`);

  for (const want of REQUIRED_FILES_ENTRIES) {
    const hit = files.some((f) => {
      const n = String(f).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
      return n === want || n.startsWith(`${want}/`);
    });
    if (hit) pass(ctx, G, `files 含 ${want}`, "在");
    else warn(ctx, G, `files 含 ${want}`, "没列进 files，发布包里会缺（建议补上）");
  }

  // files 里每一项是否真实存在。
  const absent = [];
  for (const f of files) {
    const rel = String(f).replace(/\\/g, "/").replace(/^\.\//, "");
    if (!existsSync(join(ROOT, rel))) absent.push(rel);
  }
  if (absent.length) fail(ctx, G, "files 各项存在性", `不存在：${absent.join(", ")}`);
  else pass(ctx, G, "files 各项存在性", `${files.length} 项全部存在`);

  // README / LICENSE 是发布物料，跟 locale 一样由人并行创建，可能还没到位。
  // 缺失报 WARN 而不是 FAIL：自检不该因为「文档还没写」就判定代码不可发布。
  for (const doc of ["README.md", "LICENSE"]) {
    const p = join(ROOT, doc);
    if (!existsSync(p)) { warn(ctx, G, doc, "还没创建（发布物料并行中，到位后重跑）"); continue; }
    const t = readTextSync(p) || "";
    if (!t.trim()) warn(ctx, G, doc, "存在但内容为空");
    else pass(ctx, G, doc, `${Buffer.byteLength(t, "utf8")} B`);
  }
}

// ─────────────────────── D. 物料层（新增） ───────────────────────

/** data 下所有 *.json 可解析（跳过 *.bak-*）。 */
async function checkDataJson(ctx) {
  const G = "物料";
  const dir = join(ROOT, "data");
  if (!existsSync(dir)) {
    fail(ctx, G, "data/ 目录", "缺失");
    return;
  }
  const files = listDirSafe(dir)
    .filter((e) => e.isFile() && e.name.endsWith(".json") && !/\.bak-/.test(e.name))
    .map((e) => e.name);
  if (!files.length) {
    warn(ctx, G, "data/*.json", "data 下没有 JSON");
    return;
  }
  const bad = [];
  for (const name of files) {
    try {
      JSON.parse(await readFile(join(dir, name), "utf8"));
    } catch (e) {
      bad.push(`${name}（${e.message.slice(0, 60)}）`);
    }
  }
  judge(ctx, G, `data/*.json 可解析`, bad.length === 0,
    `${files.length} 个全部可解析`,
    `${bad.length} 个失败：${bad.join("; ")}`);
}

/** locale/en.json 与 locale/zh.json：可解析且都有 meta.title / meta.description。 */
async function checkLocale(ctx) {
  const G = "物料";
  const dir = join(ROOT, "locale");
  if (!existsSync(dir)) {
    warn(ctx, G, "locale/", "目录还没创建（物料并行中，到位后重跑）");
    return;
  }
  for (const name of ["en.json", "zh.json"]) {
    const p = join(dir, name);
    if (!existsSync(p)) {
      warn(ctx, G, `locale/${name}`, "文件还没创建（物料并行中，到位后重跑）");
      continue;
    }
    let data;
    try {
      data = JSON.parse(await readFile(p, "utf8"));
      pass(ctx, G, `locale/${name} 可解析`, "OK");
    } catch (e) {
      fail(ctx, G, `locale/${name} 可解析`, e.message.slice(0, 200));
      continue;
    }
    const title = data?.meta?.title;
    const desc = data?.meta?.description;
    const miss = [];
    if (typeof title !== "string" || !title.trim()) miss.push("meta.title");
    if (typeof desc !== "string" || !desc.trim()) miss.push("meta.description");
    judge(ctx, G, `locale/${name} meta`, miss.length === 0,
      `title="${String(title || "").slice(0, 40)}"`,
      `缺 ${miss.join(" / ")}`);
  }
}

/** icon.svg：可读、含 <svg、含 viewBox、≤256KiB。 */
async function checkIcon(ctx) {
  const G = "物料";
  const p = join(ROOT, "icon.svg");
  if (!existsSync(p)) {
    fail(ctx, G, "icon.svg", "缺失");
    return;
  }
  let text;
  try {
    text = await readFile(p, "utf8");
  } catch (e) {
    fail(ctx, G, "icon.svg 可读", e.message.slice(0, 200));
    return;
  }
  pass(ctx, G, "icon.svg 可读", "OK");

  const bytes = Buffer.byteLength(text, "utf8");
  const checks = [
    ["icon.svg 含 <svg", /<svg[\s>]/i.test(text), "找不到 <svg 标签"],
    ["icon.svg 含 viewBox", /viewBox\s*=/i.test(text), "找不到 viewBox 属性"],
    ["icon.svg 体积", bytes <= ICON_MAX_BYTES, `${bytes} B 超过 ${ICON_MAX_BYTES} B（256KiB）`],
  ];
  for (const [name, ok, bad] of checks) {
    judge(ctx, G, name, ok, name === "icon.svg 体积" ? `${bytes} B ≤ 256KiB` : "在", bad);
  }
}

/** *.bak-* 残留：报 WARN 并给数量与分布。 */
function checkBackups(ctx) {
  const G = "物料";
  const hits = findBaks(ROOT);
  if (!hits.length) {
    pass(ctx, G, "*.bak-* 残留", "无");
    return;
  }
  const byDir = new Map();
  for (const h of hits) {
    const d = relative(ROOT, dirname(h)).replace(/\\/g, "/") || ".";
    byDir.set(d, (byDir.get(d) || 0) + 1);
  }
  const dist = [...byDir.entries()].map(([d, n]) => `${d}=${n}`).join(" ");
  warn(ctx, G, "*.bak-* 残留", `${hits.length} 个（${dist}）— 本地备份，发布前应清掉，但不算错`);
}

/**
 * 私有标识扫描：作者本机的目录名、设备串号、代理端口、素材文件名片段。
 *
 * 这一项是 FAIL 不是 WARN：这些字符串一旦推上去就收不回来了。
 * 2026-12-12 实测漏过一次（skills/person-asset-library 里留了采集目录名与
 * 设备串号），是 clone 验收才发现的，所以把它做成机检。
 *
 * 白名单说明：
 *   - `ComfyUI_RandomPerson` 是公开的 ComfyUI 自定义节点包名，不是隐私
 *   - `AI-Pose-Gallery-zh` 是通用风格的目录名，且作为 legacy 兜底默认值出现在
 *     index.js / build-*.mjs 里（存在才用），不算私有标识
 *   - 127.0.0.1 本身允许，只有非标准端口（如 7897）才算指纹
 *
 * 只扫**被 git 跟踪**的文件：本地生成的数据（poses.json 等）本来就不发布，
 * 扫它只会报假阳性。git 不可用时退回全盘 walk + ignore 列表。
 */
const PRIVATE_PATTERNS = [
  { re: /\bdsh-go-phone\b/, label: "采集目录名" },
  { re: /\bDSH-Go\b/, label: "采集目录名" },
  { re: /\bnainai\b/, label: "素材文件名片段" },
  { re: /\blalamei\b/, label: "素材文件名片段" },
  { re: /\bhehui\b/, label: "素材文件名片段" },
  { re: /\bwatt2\b/, label: "本机用户名" },
  { re: /\ba9072590\b/, label: "设备串号" },
  { re: /127\.0\.0\.1:7897/, label: "代理端口指纹" },
];

/** 取被 git 跟踪的文件列表；git 不可用时返回 null。 */
function trackedFiles() {
  try {
    const out = execFileSync("git", ["-C", ROOT, "ls-files"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** 扫私有标识，报 FAIL。 */
function checkPrivateIds(ctx) {
  const G = "物料";
  const tracked = trackedFiles();
  const targets = [];

  if (tracked) {
    for (const rel of tracked) {
      if (!/\.(md|js|mjs|cjs|json|yml|yaml|txt)$/.test(rel)) continue;
      targets.push(rel);
    }
  } else {
    // 没有 git：walk 全树，跳过已知的本地生成物
    const skip = /^(node_modules|\.git)$/;
    const walk = (dir) => {
      for (const e of listDirSafe(dir)) {
        const abs = join(dir, e.name);
        if (e.isDirectory()) { if (!skip.test(e.name)) walk(abs); continue; }
        if (!/\.(md|js|mjs|cjs|json|yml|yaml|txt)$/.test(e.name)) continue;
        if (/\.bak-/.test(e.name)) continue;
        targets.push(relative(ROOT, abs).replace(/\\/g, "/"));
      }
    };
    walk(ROOT);
  }

  const hits = [];
  for (const rel of targets) {
    const text = readTextSync(join(ROOT, rel));
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const { re, label } of PRIVATE_PATTERNS) {
        if (re.test(lines[i])) hits.push(`${rel}:${i + 1}（${label}）`);
      }
    }
  }
  if (!hits.length) {
    pass(ctx, G, "私有标识残留", `无（扫了 ${targets.length} 个文件）`);
    return;
  }
  fail(ctx, G, "私有标识残留", `${hits.length} 处，推上去收不回来，必须清掉：${hits.slice(0, 8).join(", ")}`);
}

/** 源码里残留的 D:\ 硬编码盘符：报 WARN 并给文件名+行号。 */
function checkHardcodedPaths(ctx) {
  const G = "物料";
  const targets = [...SOURCE_TARGETS.map((r) => join(ROOT, r))];
  for (const e of listDirSafe(join(ROOT, "lib"))) {
    if (!e.isFile() || !e.name.endsWith(".js") || /\.bak-/.test(e.name)) continue;
    targets.push(join(ROOT, "lib", e.name));
  }
  const hits = [];
  for (const abs of targets) {
    if (!existsSync(abs)) continue;
    const text = readTextSync(abs);
    if (!text) continue;
    const rel = relative(ROOT, abs).replace(/\\/g, "/");
    text.split(/\r?\n/).forEach((line, i) => {
      // 只认盘符字面量：D:\ / C:/ 这种；注释里提到路径也算命中，发布者自己判断
      if (/["'`][A-Za-z]:[\\/]/.test(line)) hits.push(`${rel}:${i + 1}`);
    });
  }
  if (!hits.length) {
    pass(ctx, G, "源码 D:\\ 硬编码", "无");
    return;
  }
  warn(ctx, G, "源码 D:\\ 硬编码", `${hits.length} 处（本机默认值允许，但发布者要知道）：${hits.join(", ")}`);
}

// ─────────────────────────── 主流程 ───────────────────────────

/**
 * 跑全部检查，返回结构化结果。可被 import，也被下面的 CLI 入口调用。
 *
 * @param {{dshRoot?:string, noNet?:boolean}} [options]
 * @returns {Promise<{rows:Row[], counts:object, failed:number, warned:number, skipped:number, ok:boolean}>}
 */
export async function runChecks(options = {}) {
  // 宿主根：--dsh-root > PROMPT_BOARD_DSH_ROOT > options.dshRoot > 默认值。
  // 注意不是「有 options 就信 options」——verify.mjs 会把 parseArgs 的默认值传进来，
  // 那条默认值代表不了用户这次到底指了哪儿，所以先看 argv 与 env。
  const dshRoot = resolveDshRoot(options.dshRoot);
  const opts = { noNet: Boolean(options.noNet) };
  const ctx = makeCtx(opts);
  const noHost = hostMissing(dshRoot);
  ctx.dshRoot = dshRoot;
  ctx.hostMissing = noHost;

  // A. 兼容层（原有九项）——前四项依赖宿主，宿主不在时各自内部转 SKIP。
  await checkVersion(ctx, dshRoot);
  await checkSlots(ctx, dshRoot);
  await checkTokens(ctx, dshRoot);
  await checkHostApis(ctx, dshRoot);
  await checkDataCore(ctx);
  await checkComfy(ctx, opts);

  // B. 语法
  checkSyntax(ctx);

  // C. 包元数据
  await checkPackageJson(ctx);

  // D. 物料
  await checkDataJson(ctx);
  await checkLocale(ctx);
  await checkIcon(ctx);
  checkBackups(ctx);
  checkPrivateIds(ctx);
  checkHardcodedPaths(ctx);

  const counts = { PASS: 0, FAIL: 0, WARN: 0, SKIP: 0 };
  for (const r of ctx.rows) counts[r.status] = (counts[r.status] || 0) + 1;

  return {
    rows: ctx.rows,
    counts,
    dshRoot,
    hostMissing: noHost,
    failed: counts.FAIL,
    warned: counts.WARN,
    skipped: counts.SKIP,
    passed: counts.PASS,
    // 有 FAIL 才失败；PASS / WARN / SKIP 都算过。
    ok: counts.FAIL === 0,
  };
}

/** 逐项打印：沿用 `PASS/FAIL/WARN/SKIP  name  detail` + 分组标题。 */
export function printRows(rows) {
  // 中文表头占两格，用 textWidth 算宽度，否则列会歪。
  const pad = Math.max(0, ...rows.map((r) => textWidth(r.name)));
  let lastGroup = "";
  for (const r of rows) {
    if (r.group !== lastGroup) {
      if (lastGroup) console.log("");
      console.log(`── ${r.group} ──`);
      lastGroup = r.group;
    }
    const gap = Math.max(0, pad - textWidth(r.name));
    console.log(`${r.status.padEnd(5)} ${r.name}${" ".repeat(gap)}  ${r.detail}`);
  }
}

async function mainCli() {
  const ARGS = parseArgs(SPEC, process.argv.slice(2), {
    script: "compat-check.mjs",
    description: "发布前自检：兼容层 + 语法 + 包元数据 + 物料，逐项 PASS/FAIL/WARN/SKIP。",
  });
  if (ARGS.help) {
    printHelp(ARGS);
    process.exit(0);
  }
  // 「生效配置」要打真正在用的宿主根：parseArgs 的优先级是 env > CLI，
  // 而宿主根要求 CLI 压过 env，所以这里按 resolveDshRoot 的结果回填。
  const dshRoot = resolveDshRoot(ARGS.values.dshRoot);
  if (dshRoot !== ARGS.values.dshRoot) {
    ARGS.values.dshRoot = dshRoot;
    ARGS.sources.dshRoot =
      cliFlagValue("dsh-root")
        ? "--dsh-root"
        : "env PROMPT_BOARD_DSH_ROOT";
  }
  if (!ARGS.values.json) printEffective(ARGS);

  const res = await runChecks({ dshRoot, noNet: ARGS.values.noNet });

  if (ARGS.values.json) {
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  printRows(res.rows);
  console.log("");
  if (res.hostMissing) {
    console.log(`宿主目录不存在（${res.dshRoot || "(空)"}）：依赖宿主的检查已计为 SKIP，不计入失败。`);
    console.log(`  要真正校验兼容性：node scripts/compat-check.mjs --dsh-root=<dsh 安装根> 或设 PROMPT_BOARD_DSH_ROOT`);
  }
  if (res.failed) {
    const list = res.rows.filter((r) => r.status === "FAIL").map((r) => r.name);
    console.log(`${res.failed} 项失败：${list.join(", ")}`);
    console.log(`合计 ${res.rows.length} 项：PASS ${res.passed} / FAIL ${res.failed} / WARN ${res.warned} / SKIP ${res.skipped}`);
    process.exit(1);
  }
  console.log(`合计 ${res.rows.length} 项：PASS ${res.passed} / WARN ${res.warned} / SKIP ${res.skipped} — 可以发布`);
  process.exit(0);
}

// 既能 import 也能直接跑：只有被当成脚本执行时才进 mainCli()。
const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  mainCli().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
