/**
 * 更新检查（Host 侧）
 *
 * 只对 npm registry 安装的副本查 npm latest，结果在内存里缓存几小时。
 * 本地 link:/file:/git 安装一律返回 applicable:false（开发版不提示更新）。
 * 查询失败吞掉异常，返回 updateAvailable:false——调用方不需要也不应该弹出错误。
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_FAIL_TTL_MS = 30 * 60 * 1000;
const DEFAULT_REGISTRY = "https://registry.npmjs.org";

function parseVersion(raw) {
  const s = String(raw || "").trim().replace(/^v/i, "");
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!m) return null;
  return {
    nums: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split(".") : [],
  };
}

export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function readOwnPackage(here) {
  try {
    const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
    return {
      name: String(pkg.name || "dsh-prompt-board"),
      version: String(pkg.version || "0.0.0"),
    };
  } catch {
    return { name: "dsh-prompt-board", version: "0.0.0" };
  }
}

/**
 * 从当前模块目录向上找 profile 的 package.json，读它对自身的依赖声明。
 * pnpm 的 registry 安装目录通常在 profiles/<id>/node_modules/.pnpm/... 下，
 * 往上几层会遇到 profile 自己的 package.json。
 */
function readAncestorDependency(startDir, packageName) {
  let dir = startDir;
  for (let depth = 0; depth < 16; depth++) {
    const file = join(dir, "package.json");
    if (existsSync(file)) {
      try {
        const pkg = JSON.parse(readFileSync(file, "utf8"));
        if (pkg && pkg.name !== packageName) {
          const deps = Object.assign({}, pkg.dependencies || {}, pkg.devDependencies || {});
          if (Object.prototype.hasOwnProperty.call(deps, packageName)) {
            return String(deps[packageName] || "");
          }
        }
      } catch { /* 坏 JSON 继续往上找 */ }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "";
}

/**
 * 判断当前副本是不是从 npm registry 装的。
 * 判据优先看 profile package.json 的依赖 spec；找不到时退回到真实路径是否在 node_modules 下。
 */
export function detectInstallSource(here, packageName) {
  let real = here;
  try { real = realpathSync(here); } catch { /* 保留原路径 */ }
  const spec = readAncestorDependency(real, packageName);
  if (spec) {
    const s = spec.trim();
    if (/^(link:|file:|git\+|git:|github:|gitlab:|bitbucket:|https?:|ssh:|workspace:)/i.test(s)) {
      return { registry: false, spec: s, real };
    }
    return { registry: true, spec: s, real };
  }
  return { registry: /[\\/]node_modules[\\/]/i.test(real), spec: "", real };
}

async function fetchLatestVersion(registry, packageName, fetchImpl) {
  if (typeof fetchImpl !== "function") return "";
  const base = String(registry || DEFAULT_REGISTRY).replace(/\/+$/, "");
  const url = `${base}/${encodeURIComponent(packageName)}/latest`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* 已结束 */ } }, 4000);
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json", "user-agent": "dsh-prompt-board-update-check" },
      signal: ctrl.signal,
    });
    if (!res.ok) return "";
    const data = await res.json();
    const latest = String((data && data.version) || "").trim();
    return parseVersion(latest) ? latest : "";
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 创建更新检查器。check() 永远 resolve，不抛异常。
 * 成功结果缓存 ttlMs；失败结果缓存 failTtlMs，避免每次打开面板都打网络。
 */
export function createUpdateChecker(options = {}) {
  const here = options.here || process.cwd();
  const registry = options.registry || DEFAULT_REGISTRY;
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
  const failTtlMs = Number(options.failTtlMs) > 0 ? Number(options.failTtlMs) : DEFAULT_FAIL_TTL_MS;
  const fetchImpl = options.fetchImpl !== undefined ? options.fetchImpl : globalThis.fetch;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const own = readOwnPackage(here);

  let cache = null;
  let pending = null;

  async function check() {
    const source = detectInstallSource(here, own.name);
    if (!source.registry) {
      return { ok: true, applicable: false, installed: own.version, latest: "", updateAvailable: false };
    }
    if (cache && now() - cache.at < cache.ttl) return cache.result;
    if (pending) return pending;

    pending = (async () => {
      const latest = await fetchLatestVersion(registry, own.name, fetchImpl);
      const result = latest
        ? {
            ok: true,
            applicable: true,
            installed: own.version,
            latest,
            updateAvailable: compareVersions(latest, own.version) > 0,
          }
        : {
            ok: true,
            applicable: true,
            installed: own.version,
            latest: "",
            updateAvailable: false,
          };
      cache = { at: now(), ttl: latest ? ttlMs : failTtlMs, result };
      return result;
    })();

    try {
      return await pending;
    } finally {
      pending = null;
    }
  }

  return { check, name: own.name, version: own.version };
}
