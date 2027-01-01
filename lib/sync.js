/**
 * dsh-prompt-board —— 工作流目录自动同步
 *
 * 用法（Host 侧接线）：
 *   const sync = createWorkflowSync({
 *     dirs,                       // 要监听的目录，缺省用 scan-workflows 的 DEFAULT_DIRS
 *     basePath: join(DATA_DIR, "workflows.json"),
 *     onRebuild: (result) => { ... },  // 成功给 { ...scan, version, reason }，失败给 { error, reason, at }
 *   });
 *   await sync.refresh();          // 手动跑一次（启动时的那次）
 *   sync.snapshot();               // 取最近一次成功结果，null 表示还没扫过
 *   sync.version();                // 成功次数计数，前端可拿它判断要不要重取
 *   sync.dispose();                // 卸载时关 watcher 与定时器
 *
 * 行为约定：
 *   - 每个目录各一个 `fs.watch`（recursive: false），事件按 800ms 防抖合并；
 *   - 扫描成功才写 basePath（先写临时文件再 rename，避免半截 JSON），成功才 version++；
 *   - 扫描/写盘失败不覆盖 basePath，错误经 onRebuild({ error }) 报出；
 *   - 同一时刻只跑一个扫描（in-flight 标志），扫描期间来的事件合并成一次补跑。
 */

import { watch, existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEFAULT_DIRS, scanWorkflows } from "./scan-workflows.js";

const DEFAULT_DEBOUNCE_MS = 800;

export function createWorkflowSync(options = {}) {
  const dirs = Array.isArray(options.dirs) && options.dirs.length ? options.dirs.filter(Boolean) : DEFAULT_DIRS.slice();
  const basePath = options.basePath ? String(options.basePath) : null;
  const onRebuild = typeof options.onRebuild === "function" ? options.onRebuild : () => {};
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : DEFAULT_DEBOUNCE_MS;
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : undefined;

  const watchers = [];
  const watchErrors = [];
  let version = 0;
  let snapshot = null; // 最近一次成功结果
  let timer = null;
  let inflight = false;
  let current = null; // 在跑的扫描 Promise，并发调用共享它
  let pending = false;
  let disposed = false;

  function emit(payload) {
    try {
      onRebuild(payload);
    } catch {
      /* 回调自己炸了不能把同步链带下水 */
    }
  }

  async function readBase() {
    if (!basePath) return null;
    try {
      const text = await readFile(basePath, "utf8");
      if (!text.trim()) return null;
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      // 基线不存在是常态；存在但读不动/解析不了就当没有基线（会全量现场解析），
      // 但不阻断扫描——失败信息随本次结果一起从 notes 出去。
      if (e && e.code === "ENOENT") return null;
      watchErrors.push(`基线读取失败，按无基线处理：${e.code || e.message}`);
      return null;
    }
  }

  async function writeBase(result) {
    if (!basePath) return;
    await mkdir(dirname(basePath), { recursive: true });
    const tmp = `${basePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await writeFile(tmp, JSON.stringify(result), "utf8");
      await rename(tmp, basePath);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  }

  /** 只关心 json 事件：ComfyUI 目录里还有大量图片/缓存，全接会变成扫描风暴 */
  function isRelevant(dir, filename) {
    if (!filename) return true;
    const name = String(filename);
    // 自己写的基线万一落在被监听目录里，忽略它，防止自激
    if (basePath && join(dir, name).toLowerCase() === basePath.toLowerCase()) return false;
    return /json/i.test(name);
  }

  function schedule(reason) {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run(reason);
    }, debounceMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function run(reason) {
    if (disposed) return Promise.resolve(snapshot);
    if (inflight) {
      // 连点场景：不让第二个调用并发跑扫描，直接等同一个结果
      pending = true;
      return current || Promise.resolve(snapshot);
    }
    inflight = true;
    current = (async () => {
      try {
        const base = await readBase();
        const result = await scanWorkflows({ dirs, base, maxFiles });
        // 扫描成功才落盘；失败路径根本走不到这里
        await writeBase(result);
        version += 1;
        snapshot = result;
        emit({ ...result, version, reason });
        return result;
      } catch (e) {
        // 不覆盖 basePath：写盘失败在 writeBase 里抛出，这里只上报
        emit({ error: String((e && e.message) || e), reason, at: new Date().toISOString() });
        return null;
      } finally {
        inflight = false;
        if (pending && !disposed) {
          pending = false;
          schedule("coalesced");
        }
      }
    })();
    return current;
  }

  // ── 建立监听 ────────────────────────────────────────────────────────────
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      watchErrors.push(`目录不存在，未监听：${dir}`);
      continue;
    }
    try {
      const watcher = watch(dir, { recursive: false, persistent: false }, (_event, filename) => {
        if (disposed || !isRelevant(dir, filename)) return;
        schedule("watch");
      });
      watcher.on("error", (e) => {
        watchErrors.push(`监听出错：${dir}（${(e && e.message) || e}）`);
      });
      watchers.push(watcher);
    } catch (e) {
      watchErrors.push(`无法监听：${dir}（${(e && e.message) || e}）`);
    }
  }

  return {
    version: () => version,
    snapshot: () => snapshot,
    refresh: () => run("manual"),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const watcher of watchers.splice(0)) {
        try {
          watcher.close();
        } catch {
          /* 已关闭 */
        }
      }
      pending = false;
    },
    /** 监听/基线读取过程中的非致命问题（目录不存在、监听失败等） */
    errors: () => watchErrors.slice(),
  };
}
