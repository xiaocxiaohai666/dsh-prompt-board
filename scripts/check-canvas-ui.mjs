#!/usr/bin/env node
/**
 * check-canvas-ui.mjs —— 画布真实浏览器 UI e2e（两标签隔离 / 刷新持久 / 关标签重开 / 最近提示）
 *
 * 手动 / CI 可选的真机脚本，不进 verify.mjs 默认集：需要一个正在运行的 DSH Web GUI
 * 和本机可用的 Chromium。环境不满足（没凭据 / 没浏览器 / 页面打不开）时打印 SKIP 并退出 0。
 *
 * 验证内容（全部在真实页面里点按钮，不依赖 ComfyUI 出图，也不发运行任务）：
 *
 *   tabs       同一浏览器上下文开两个真实标签页 A、B（各自独立 sessionStorage）：
 *              A 切「全功能画布」并导入节点图 → B 的全功能画布仍为空（0 个 [data-pbx-node]）；
 *              B 自己导入节点图不影响 A；A/B 各自刷新后节点仍在，且 A 的节点不出现在 B。
 *   fresh-tab  先造一个旧版全局 key pb.canvas.v1（带一个 LegacyMarker 节点）→ A 首次打开画布时
 *              一次性迁移到自己的 pb.canvas.v1.<tabId> 并删除旧 key → 清空（确认框自动接受）
 *              再导入自己的节点 → 关闭 A，新开标签 C：C 是新的 tab id / 新 key，全功能画布为空，
 *              旧全局 key 不会把旧图复活。
 *   notices    空画布点「清空画布」→ 出现「画布是空的…」提示并写入全局 localStorage
 *              pb.canvas.notices.v1 → 关掉标签再开 C，点顶栏「最近提示」仍能看到这条历史。
 *
 * 用法：
 *   node scripts/check-canvas-ui.mjs [--only=<组名[,组名]>] [--help]
 *   node scripts/check-canvas-ui.mjs --only=tabs
 *   node scripts/check-canvas-ui.mjs --only=tabs,notices
 *
 * 环境变量（默认值都是本机路径）：
 *   DSH_SESSION_COOKIE               必填：DSH Web 会话凭据（写进 dsh-desktop-session cookie）。
 *                                    脚本只从环境变量读取，绝不打印、绝不写进任何文件；缺失 → SKIP。
 *   PROMPT_BOARD_UI_URL              DSH Web 地址，缺省 http://127.0.0.1:54818
 *   PROMPT_BOARD_PLAYWRIGHT_PATH     playwright-core 包路径，缺省 D:/Tools/rea/node_modules/playwright-core
 *   PROMPT_BOARD_CHROMIUM_EXE        Chromium 可执行文件，缺省 D:/Tools/ms-playwright/chromium-1248/chrome-win64/chrome.exe
 *   PROMPT_BOARD_UI_ARTIFACTS        失败截图目录；缺省 %TEMP%/pb-ui-e2e-<时间戳>/
 *   PROMPT_BOARD_UI_HEADED=1         有头模式跑（默认 headless）
 *
 * 降级：没凭据 / playwright-core 或 Chromium 不存在 / 浏览器起不来 / 页面 HTTP >= 400 或打不开
 *       → 打印 SKIP（退出 0）。
 * 退出码：0 = 无 FAIL（含 SKIP）；1 = 有 FAIL 或参数错误（未知 --only 组名 / 未知参数）。
 * 输出：每条 `PASS  <组>/<检查> · <说明> (<Ns>)` 或 `FAIL  <组>/<检查> · <原因> (<Ns>)`；
 *       失败时把当前页面截图存到截图目录并打印路径；末尾 `RESULT N passed, M failed`。
 *
 * 每个组用全新的 browser context（脚本自己的浏览器数据，用完即关），互不污染、也不碰用户的浏览器。
 * 只用 Node 内置模块 + 动态加载的 playwright-core（CommonJS require，经 createRequire）。
 */

import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// ── 可配置项（环境变量覆盖；默认值都是本机路径） ──
const PLAYWRIGHT_PATH = String(process.env.PROMPT_BOARD_PLAYWRIGHT_PATH || "D:/Tools/rea/node_modules/playwright-core").trim();
const CHROMIUM_EXE = String(process.env.PROMPT_BOARD_CHROMIUM_EXE || "D:/Tools/ms-playwright/chromium-1248/chrome-win64/chrome.exe").trim();
const UI_URL = String(process.env.PROMPT_BOARD_UI_URL || "http://127.0.0.1:54818").replace(/\/+$/, "");
const SESSION_COOKIE = String(process.env.DSH_SESSION_COOKIE || "");
const ARTIFACTS_ENV = String(process.env.PROMPT_BOARD_UI_ARTIFACTS || "").trim();
const HEADED = /^(1|true|yes|on)$/i.test(String(process.env.PROMPT_BOARD_UI_HEADED || ""));

const COOKIE_NAME = "dsh-desktop-session";
const NAV_TIMEOUT = 30000;
const UI_TIMEOUT = 20000;
// 导入节点图时前端可能先等 /object-info（前端自身上限 90s），等待上限放宽
const IMPORT_TIMEOUT = 120000;

// 中文界面文案（选择器统一从这里取，页面改文案时只改这一处）
const L = {
  canvas: "画布",
  quick: "快捷画布",
  full: "全功能画布",
  clear: "清空画布",
  importJson: "导入 JSON",
  recent: "最近提示",
  emptyNotice: "画布是空的",
};

const NODE_SELECTOR = "[data-pbx-node]";
const TAB_ID_KEY = "pb.canvas.tab.v1";
const PERSIST_PREFIX = "pb.canvas.v1.";
const LEGACY_KEY = "pb.canvas.v1";
const NOTICE_HISTORY_KEY = "pb.canvas.notices.v1";

// ── 测试用节点图（直接走「导入 JSON」真实链路，离线、确定、不依赖 ComfyUI 出图） ──
const A_GRAPH = {
  nodes: [
    {
      id: 101, type: "CLIPTextEncode", pos: [60, 60], order: 0, mode: 0, flags: {},
      inputs: [{ name: "clip", type: "CLIP", link: null }],
      outputs: [{ name: "CONDITIONING", type: "CONDITIONING", links: [] }],
      widgets_values_named: { text: "e2e tab A", clip: null },
    },
    {
      id: 102, type: "VAEDecode", pos: [420, 60], order: 1, mode: 0, flags: {},
      inputs: [{ name: "samples", type: "LATENT", link: null }, { name: "vae", type: "VAE", link: null }],
      outputs: [{ name: "IMAGE", type: "IMAGE", links: [] }],
      widgets_values_named: {},
    },
  ],
  links: [],
  last_node_id: 102,
  last_link_id: 0,
  version: 0.4,
};
const B_GRAPH = {
  nodes: [
    {
      id: 201, type: "LoadImage", pos: [80, 80], order: 0, mode: 0, flags: {},
      inputs: [],
      outputs: [{ name: "IMAGE", type: "IMAGE", links: [] }],
      widgets_values_named: { image: "e2e-b.png" },
    },
  ],
  links: [],
  last_node_id: 201,
  last_link_id: 0,
  version: 0.4,
};
/** 模拟「多标签隔离之前的旧全局 key pb.canvas.v1」里的旧画布状态。 */
const LEGACY_STATE = {
  mode: "full",
  quickState: { templateId: "", family: "", base: { family: "", model: "" }, prompt: { positive: "", negative: "" }, loras: [], workflowId: "", refs: {}, wfLoras: [], wfModel: "" },
  graph: {
    nodes: [
      {
        id: 7, type: "LegacyMarker", pos: [120, 120], order: 0, mode: 0, flags: {},
        inputs: [], outputs: [], widgets_values_named: {},
      },
    ],
    links: [],
    last_node_id: 7,
    last_link_id: 0,
    version: 0.4,
  },
  viewport: { x: 40, y: 40, s: 1 },
};

// ── 结果与截图 ──
let passed = 0;
let failed = 0;
let artifactDir = "";
const shots = [];
let currentPage = null;

const msgOf = (e) => String((e && e.message) || e);
const oneLine = (s) => String(s === undefined || s === null ? "" : s).replace(/\s*\r?\n\s*/g, " ").trim();

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function ensureArtifactDir() {
  if (!artifactDir) {
    artifactDir = ARTIFACTS_ENV ? resolve(ARTIFACTS_ENV) : join(tmpdir(), `pb-ui-e2e-${stamp()}`);
  }
  if (!existsSync(artifactDir)) mkdirSync(artifactDir, { recursive: true });
  return artifactDir;
}

async function saveFailureShot(page, name) {
  if (!page || (typeof page.isClosed === "function" && page.isClosed())) return;
  try {
    const dir = ensureArtifactDir();
    const safe = String(name).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "fail";
    const file = join(dir, `${safe}.png`);
    await page.screenshot({ path: file, fullPage: true, timeout: 15000 });
    shots.push(file);
    console.log(`      截图：${file}`);
  } catch (e) {
    console.log(`      截图失败：${msgOf(e)}`);
  }
}

/** 一条 PASS/FAIL 检查；body 抛错即 FAIL，失败时对当前页面截图。 */
async function step(name, page, body) {
  const t0 = Date.now();
  currentPage = page || currentPage;
  const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
  try {
    const detail = await body();
    passed += 1;
    console.log(`PASS  ${name}${detail ? " · " + detail : ""} (${secs()}s)`);
    return true;
  } catch (e) {
    failed += 1;
    console.log(`FAIL  ${name} · ${msgOf(e)} (${secs()}s)`);
    await saveFailureShot(page || currentPage, name);
    return false;
  }
}

// ── 页面操作小工具 ──

function attachDialogs(page) {
  const sink = [];
  page.on("dialog", async (d) => {
    try {
      sink.push({ type: d.type(), message: d.message() });
      await d.accept();
    } catch { /* 对话框可能已关闭 */ }
  });
  return sink;
}

async function newContext(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 960 } });
  const origin = new URL(UI_URL).origin + "/";
  await ctx.addCookies([{ name: COOKIE_NAME, value: SESSION_COOKIE, url: origin }]);
  return ctx;
}

/** 打开首页；reload=true 时是刷新当前页。等到页面壳有反应（.pbx-root 或「画布」入口）为止。 */
async function gotoHome(page, opts = {}) {
  if (opts.reload) {
    await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
  } else {
    const resp = await page.goto(`${UI_URL}/`, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
    assert(resp, `页面没有响应：${UI_URL}/`);
    assert(resp.status() < 400, `页面打不开：HTTP ${resp.status()}（${UI_URL}/）`);
  }
  await page.waitForFunction((label) => {
    if (document.querySelector(".pbx-root")) return true;
    return Array.from(document.querySelectorAll("button")).some((b) => (b.textContent || "").trim() === label);
  }, L.canvas, { timeout: NAV_TIMEOUT }).catch(() => {
    throw new Error(`页面里没有左侧栏「${L.canvas}」入口（插件未加载或界面语言不是中文）`);
  });
}

/** 点左侧栏「画布」进入画布页（刷新后若主区已自动回到画布则跳过点击）。 */
async function enterCanvas(page) {
  if ((await page.locator(".pbx-root").count()) === 0) {
    const nav = page.getByRole("button", { name: L.canvas, exact: true }).first();
    await nav.waitFor({ state: "visible", timeout: UI_TIMEOUT }).catch(() => {
      throw new Error(`找不到左侧栏「${L.canvas}」入口`);
    });
    await nav.click();
  }
  await page.waitForSelector(".pbx-root", { timeout: UI_TIMEOUT });
}

/** 切到全功能画布（已是全功能则不动）。 */
async function ensureFull(page) {
  const active = page.locator(".pbx-modes .pbx-seg[data-on='1']");
  const text = (await active.count()) ? await active.first().innerText() : "";
  if (!text.includes(L.full)) {
    await page.locator(".pbx-modes .pbx-seg", { hasText: L.full }).first().click();
  }
  await page.waitForSelector(".pbx-fc", { timeout: UI_TIMEOUT });
  await page.waitForFunction((label) => {
    const el = document.querySelector(".pbx-modes .pbx-seg[data-on='1']");
    return !!el && (el.textContent || "").includes(label);
  }, L.full, { timeout: UI_TIMEOUT });
}

async function tabIdOf(page) {
  return await page.evaluate((key) => sessionStorage.getItem(key) || "", TAB_ID_KEY);
}

async function nodeIds(page) {
  return await page.locator(NODE_SELECTOR).evaluateAll((els) => els.map((e) => String(e.getAttribute("data-pbx-node") || "")).sort());
}

async function waitNodeIds(page, expectedIds, timeout = UI_TIMEOUT) {
  const want = [...expectedIds].map(String).sort().join(",");
  await page.waitForFunction(({ sel, w }) => {
    const ids = Array.from(document.querySelectorAll(sel)).map((e) => String(e.getAttribute("data-pbx-node") || "")).sort().join(",");
    return ids === w;
  }, { sel: NODE_SELECTOR, w: want }, { timeout }).catch(() => {
    throw new Error(`画布节点数与预期不符（应在超时内为 [${want || "空"}]）`);
  });
  return await nodeIds(page);
}

/** 等前端 400ms 防抖把当前标签的图画进 localStorage（pb.canvas.v1.<tabId>）。 */
async function waitPersistedNodeIds(page, expectedIds, timeout = UI_TIMEOUT) {
  const want = [...expectedIds].map(String).sort().join(",");
  await page.waitForFunction(({ tabKey, prefix, w }) => {
    try {
      const id = sessionStorage.getItem(tabKey) || "";
      const raw = id && localStorage.getItem(prefix + id);
      if (!raw) return false;
      const p = JSON.parse(raw);
      const nodes = p && p.graph && Array.isArray(p.graph.nodes) ? p.graph.nodes : [];
      return nodes.map((n) => String(n.id)).sort().join(",") === w;
    } catch { return false; }
  }, { tabKey: TAB_ID_KEY, prefix: PERSIST_PREFIX, w: want }, { timeout }).catch(() => {
    throw new Error(`当前标签的持久化节点未在超时内变为 [${want || "空"}]`);
  });
}

/** 读当前标签自己的持久化状态 + 旧全局 key 是否存在。 */
async function readPersisted(page) {
  return await page.evaluate(({ tabKey, prefix, legacyKey }) => {
    const id = sessionStorage.getItem(tabKey) || "";
    const key = id ? prefix + id : "";
    let parsed = null;
    try {
      const raw = key ? localStorage.getItem(key) : null;
      parsed = raw ? JSON.parse(raw) : null;
    } catch { parsed = null; }
    const nodes = parsed && parsed.graph && Array.isArray(parsed.graph.nodes) ? parsed.graph.nodes : null;
    return {
      id,
      key,
      mode: parsed ? parsed.mode : null,
      nodeIds: nodes ? nodes.map((n) => String(n.id)).sort() : null,
      nodeTypes: nodes ? nodes.map((n) => String(n.type || "")) : null,
      legacyExists: localStorage.getItem(legacyKey) !== null,
    };
  }, { tabKey: TAB_ID_KEY, prefix: PERSIST_PREFIX, legacyKey: LEGACY_KEY });
}

async function readNoticeHistory(page) {
  return await page.evaluate((key) => {
    try {
      const arr = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }, NOTICE_HISTORY_KEY);
}

/** 走「导入 JSON」按钮 → filechooser → setFiles，等节点容器变成图里的节点集合。 */
async function importGraph(page, graph, fileName) {
  const wanted = graph.nodes.map((n) => String(n.id));
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: UI_TIMEOUT }),
    page.locator(".pbx-fc-bar .pbx-btn", { hasText: L.importJson }).first().click(),
  ]);
  await chooser.setFiles({ name: fileName, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(graph), "utf8") });
  return await waitNodeIds(page, wanted, IMPORT_TIMEOUT);
}

async function clickClearCanvas(page) {
  await page.locator(".pbx-fc-bar .pbx-btn", { hasText: L.clear }).first().click();
}

// ── 组 1：同一上下文 A/B 两标签隔离 + 刷新持久 ──

async function groupTabs(browser) {
  const ctx = await newContext(browser);
  try {
    // —— A ——
    const A = await ctx.newPage();
    attachDialogs(A);
    await gotoHome(A);
    await enterCanvas(A);
    const okA = await step("tabs/A-full-add-nodes", A, async () => {
      await ensureFull(A);
      const before = await nodeIds(A);
      assert(before.length === 0, `A 初始全功能画布应为空，实际 ${before.length} 个节点`);
      await importGraph(A, A_GRAPH, "e2e-tab-a.json");
      await waitPersistedNodeIds(A, ["101", "102"]);
      const ids = await nodeIds(A);
      assert(same(ids, ["101", "102"]), `A 的节点应为 101,102，实际 ${ids.join(",")}`);
      const p = await readPersisted(A);
      assert(p.mode === "full", `A 持久化模式应为 full，实际 ${p.mode}`);
      assert(same(p.nodeIds, ["101", "102"]), `A 持久化节点应为 101,102，实际 ${(p.nodeIds || []).join(",")}`);
      return `A 切「${L.full}」并导入 2 个节点（101,102），已写入 ${p.key}`;
    });
    if (!okA) return;

    const idA = await tabIdOf(A);
    const keyA = PERSIST_PREFIX + idA;

    // —— B：同上下文的另一个真实标签页 ——
    const B = await ctx.newPage();
    attachDialogs(B);
    const okB = await step("tabs/B-sees-empty-own-canvas", B, async () => {
      await gotoHome(B);
      await enterCanvas(B);
      await ensureFull(B);
      const idB = await tabIdOf(B);
      assert(idB, "B 应有 sessionStorage 标签 id");
      assert(idB !== idA, `B 的标签 id 应与 A 不同（A=${idA}, B=${idB}）`);
      const ids = await nodeIds(B);
      assert(ids.length === 0, `B 的全功能画布应为空（不受 A 影响），实际 ${ids.length} 个节点：${ids.join(",")}`);
      await waitPersistedNodeIds(B, []);
      const p = await readPersisted(B);
      assert(p.key && p.key !== keyA, `B 的画布 key 应与 A 不同（A=${keyA}, B=${p.key}）`);
      assert(same(p.nodeIds, []), `B 持久化节点应为空，实际 ${(p.nodeIds || []).join(",")}`);
      assert(p.legacyExists === false, "此时不应出现旧全局 key pb.canvas.v1");
      const pA = await readPersisted(A);
      assert(same(pA.nodeIds, ["101", "102"]), `打开 B 后 A 自己的持久化状态不应改变，实际 ${(pA.nodeIds || []).join(",")}`);
      return `B 有独立 id/key，0 节点；A 保持 101,102`;
    });
    if (!okB) return;

    const idB = await tabIdOf(B);
    const keyB = PERSIST_PREFIX + idB;

    const okB2 = await step("tabs/B-own-node-isolated", B, async () => {
      await importGraph(B, B_GRAPH, "e2e-tab-b.json");
      await waitPersistedNodeIds(B, ["201"]);
      const idsB = await nodeIds(B);
      assert(same(idsB, ["201"]), `B 的节点应为 201，实际 ${idsB.join(",")}`);
      const idsA = await nodeIds(A);
      assert(same(idsA, ["101", "102"]), `B 加节点后 A 的节点应仍为 101,102，实际 ${idsA.join(",")}`);
      const pA = await readPersisted(A);
      const pB = await readPersisted(B);
      assert(same(pA.nodeIds, ["101", "102"]), `A 的持久化不应被 B 污染，实际 ${(pA.nodeIds || []).join(",")}`);
      assert(same(pB.nodeIds, ["201"]), `B 的持久化应为 201，实际 ${(pB.nodeIds || []).join(",")}`);
      const titlesB = await B.locator(".pbx-node-title").allInnerTexts();
      assert(!titlesB.some((t) => /CLIPTextEncode|VAEDecode/.test(t)), `B 不应出现 A 的节点：${titlesB.join(",")}`);
      return `B 导入 LoadImage(201)；A 保持 101,102；两侧 localStorage 各写各的 key`;
    });
    if (!okB2) return;

    // —— 各自刷新 ——
    const okA2 = await step("tabs/reload-A-persists", A, async () => {
      await gotoHome(A, { reload: true });
      await enterCanvas(A);
      await ensureFull(A);
      await waitNodeIds(A, ["101", "102"]);
      const idA2 = await tabIdOf(A);
      assert(idA2 === idA, `刷新后 A 的标签 id 应保持不变（${idA} → ${idA2}）`);
      const p = await readPersisted(A);
      assert(same(p.nodeIds, ["101", "102"]), `刷新后 A 持久化节点应为 101,102，实际 ${(p.nodeIds || []).join(",")}`);
      const titles = await A.locator(".pbx-node-title").allInnerTexts();
      assert(!titles.some((t) => /LoadImage/.test(t)), `刷新后 A 不应出现 B 的 LoadImage：${titles.join(",")}`);
      return `A 刷新后仍是全功能画布、节点 101,102，无 B 的节点`;
    });
    if (!okA2) return;

    const okB3 = await step("tabs/reload-B-persists", B, async () => {
      await gotoHome(B, { reload: true });
      await enterCanvas(B);
      await ensureFull(B);
      await waitNodeIds(B, ["201"]);
      const idB2 = await tabIdOf(B);
      assert(idB2 === idB, `刷新后 B 的标签 id 应保持不变（${idB} → ${idB2}）`);
      const p = await readPersisted(B);
      assert(same(p.nodeIds, ["201"]), `刷新后 B 持久化节点应为 201，实际 ${(p.nodeIds || []).join(",")}`);
      const titles = await B.locator(".pbx-node-title").allInnerTexts();
      assert(!titles.some((t) => /CLIPTextEncode|VAEDecode/.test(t)), `刷新后 B 不应出现 A 的节点：${titles.join(",")}`);
      return `B 刷新后节点 201；A 的 101/102 未出现在 B`;
    });
    if (!okB3) return;

    await step("tabs/storage-keys-distinct", A, async () => {
      const pA = await readPersisted(A);
      const pB = await readPersisted(B);
      assert(pA.key === keyA && pB.key === keyB && keyA !== keyB, `两标签应各自写入自己的 key：A=${pA.key} B=${pB.key}`);
      assert(same(pA.nodeIds, ["101", "102"]) && same(pB.nodeIds, ["201"]), "两标签持久化节点集合应互不交叉");
      return `A=${keyA} / B=${keyB}`;
    });
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ── 组 2：旧全局 key 迁移一次即删；关 A 开 C 全功能画布为全新 ──

async function groupFreshTab(browser) {
  const ctx = await newContext(browser);
  try {
    const A = await ctx.newPage();
    const dialogsA = attachDialogs(A);
    await gotoHome(A);
    // 插件在页面加载时就写好 sessionStorage 标签 id；此时还没点开画布，CanvasPage 尚未 mount
    const idA = await tabIdOf(A);
    assert(idA, "打开画布前 sessionStorage 里就应有 pb.canvas.tab.v1");
    // 造一个旧版全局 key（模拟多标签隔离前的旧状态）
    await A.evaluate(({ key, state }) => localStorage.setItem(key, JSON.stringify(state)), { key: LEGACY_KEY, state: LEGACY_STATE });
    await enterCanvas(A);

    const ok1 = await step("fresh-tab/legacy-key-migrates-once", A, async () => {
      await waitNodeIds(A, ["7"]);
      await waitPersistedNodeIds(A, ["7"]);
      const p = await readPersisted(A);
      assert(p.mode === "full", `迁移后模式应为 full，实际 ${p.mode}`);
      assert(same(p.nodeIds, ["7"]), `迁移后应只有旧图标记节点 7，实际 ${(p.nodeIds || []).join(",")}`);
      assert(p.legacyExists === false, "旧全局 key pb.canvas.v1 迁移后应被删除");
      return "旧全局 key 已迁入 A 自己的 key，旧 key 已删除（页面可见节点 7 LegacyMarker）";
    });
    if (!ok1) return;

    const ok2 = await step("fresh-tab/A-clear-then-add-own", A, async () => {
      await clickClearCanvas(A);
      await waitNodeIds(A, []);
      await waitPersistedNodeIds(A, []);
      assert(
        dialogsA.some((d) => d.type === "confirm" && d.message.includes(L.clear)),
        "清空非空画布应弹出确认框（window.confirm 应由脚本自动接受）",
      );
      await importGraph(A, A_GRAPH, "e2e-fresh-a.json");
      await waitPersistedNodeIds(A, ["101", "102"]);
      const ids = await nodeIds(A);
      assert(same(ids, ["101", "102"]), `A 清空后应只有自己导入的 101,102，实际 ${ids.join(",")}`);
      return "A 接受清空确认框后清空，再导入自己的 101,102";
    });
    if (!ok2) return;

    const pA = await readPersisted(A);
    await A.close();

    const C = await ctx.newPage();
    attachDialogs(C);
    await step("fresh-tab/C-new-tab-is-fresh", C, async () => {
      await gotoHome(C);
      const idC = await tabIdOf(C);
      assert(idC, "C 应有 sessionStorage 标签 id");
      assert(idC !== idA, `C 应是新的标签 id（A=${idA}, C=${idC}）`);
      await enterCanvas(C);
      await ensureFull(C);
      await waitNodeIds(C, []);
      await waitPersistedNodeIds(C, []);
      const ids = await nodeIds(C);
      assert(ids.length === 0, `C 的全功能画布应为空（不继承 A 的节点），实际 ${ids.length} 个节点：${ids.join(",")}`);
      const p = await readPersisted(C);
      assert(p.key && p.key !== pA.key, `C 的画布 key 应与 A 不同（A=${pA.key}, C=${p.key}）`);
      assert(p.legacyExists === false, "旧全局 key pb.canvas.v1 不应复活");
      assert(same(p.nodeIds, []), `C 的持久化节点应为空，实际 ${(p.nodeIds || []).join(",")}`);
      const titles = await C.locator(".pbx-node-title").allInnerTexts();
      assert(titles.length === 0, `C 不应渲染任何节点：${titles.join(",")}`);
      assert(!(await C.locator(".pbx-fc").innerText()).includes("LegacyMarker"), "C 不应出现旧图标记 LegacyMarker");
      return `C 是新 id / 新 key，全功能画布 0 节点；旧全局 key 不存在`;
    });
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ── 组 3：「最近提示」跨关标签持久化 ──

async function groupNotices(browser) {
  const ctx = await newContext(browser);
  try {
    const A = await ctx.newPage();
    attachDialogs(A);
    await gotoHome(A);
    await enterCanvas(A);
    await ensureFull(A);
    const idA = await tabIdOf(A);

    const ok1 = await step("notices/empty-canvas-notice-recorded", A, async () => {
      const before = await nodeIds(A);
      assert(before.length === 0, `A 应是空画布（实际 ${before.length} 个节点）`);
      await clickClearCanvas(A);
      const notice = A.locator(".pbx-notice", { hasText: L.emptyNotice }).first();
      await notice.waitFor({ state: "visible", timeout: UI_TIMEOUT });
      const text = (await notice.innerText()).trim();
      assert(text.includes(L.emptyNotice), `提示条应包含「${L.emptyNotice}」：${text}`);
      const kind = await notice.getAttribute("data-kind");
      assert(kind === "warn", `空画布提示级别应为 warn，实际 ${kind}`);
      await A.waitForFunction(({ key, needle }) => {
        try {
          const arr = JSON.parse(localStorage.getItem(key) || "[]");
          return Array.isArray(arr) && arr.some((x) => x && typeof x.text === "string" && x.text.includes(needle));
        } catch { return false; }
      }, { key: NOTICE_HISTORY_KEY, needle: L.emptyNotice }, { timeout: UI_TIMEOUT });
      const hist = await readNoticeHistory(A);
      const hit = hist.find((x) => x && typeof x.text === "string" && x.text.includes(L.emptyNotice));
      assert(hit && hit.kind === "warn", `localStorage ${NOTICE_HISTORY_KEY} 里应记录这条 warn 提示`);
      return `空画布点「${L.clear}」出现提示并写入 ${NOTICE_HISTORY_KEY}`;
    });
    if (!ok1) return;
    await A.close();

    const C = await ctx.newPage();
    attachDialogs(C);
    await step("notices/history-survives-close-and-reopen", C, async () => {
      await gotoHome(C);
      const idC = await tabIdOf(C);
      assert(idC, "C 应有 sessionStorage 标签 id");
      assert(idC !== idA, `C 应是新的标签 id（A=${idA}, C=${idC}）`);
      await enterCanvas(C);
      const btn = C.locator(".pbx-hist-btn").first();
      await btn.waitFor({ state: "visible", timeout: UI_TIMEOUT });
      await btn.click();
      const dlg = C.locator('.pbx-hist[role="dialog"]').first();
      await dlg.waitFor({ state: "visible", timeout: UI_TIMEOUT });
      const item = dlg.locator(".pbx-hist-text", { hasText: L.emptyNotice }).first();
      await item.waitFor({ state: "visible", timeout: UI_TIMEOUT });
      const text = (await item.innerText()).trim();
      assert(text.includes(L.emptyNotice), `「${L.recent}」里应能看到空画布提示：${text}`);
      const hist = await readNoticeHistory(C);
      assert(hist.some((x) => x && typeof x.text === "string" && x.text.includes(L.emptyNotice)), "新标签的 localStorage 历史里应有该提示");
      return `关掉 A 后新标签 C 点「${L.recent}」仍能看到：${text.slice(0, 60)}`;
    });
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ── 组表 / 参数 / 帮助 ──

const GROUPS = [
  { name: "tabs", desc: "同上下文 A/B 两标签隔离 + 刷新后各自持久", run: groupTabs },
  { name: "fresh-tab", desc: "旧全局 key 迁移一次即删；关 A 开 C 全功能画布为全新", run: groupFreshTab },
  { name: "notices", desc: "空画布提示写入全局历史；关标签再开点「最近提示」能看到", run: groupNotices },
];
const GROUP_NAMES = GROUPS.map((g) => g.name);

const USAGE = `用法：node scripts/check-canvas-ui.mjs [--only=<组名[,组名]>] [--help]
  --only=<组名>   只跑指定组（逗号分隔，可重复）；缺省按顺序全跑。可选组名：
                  ${GROUPS.map((g) => `${g.name}（${g.desc}）`).join("\n                  ")}
  --help          显示本说明

环境变量：
  DSH_SESSION_COOKIE              必填：DSH Web 会话凭据（只从环境变量读取，脚本不打印不落盘；缺失 → SKIP）
  PROMPT_BOARD_UI_URL             DSH Web 地址，缺省 http://127.0.0.1:54818
  PROMPT_BOARD_PLAYWRIGHT_PATH    playwright-core 路径，缺省 D:/Tools/rea/node_modules/playwright-core
  PROMPT_BOARD_CHROMIUM_EXE       Chromium 可执行文件，缺省 D:/Tools/ms-playwright/chromium-1248/chrome-win64/chrome.exe
  PROMPT_BOARD_UI_ARTIFACTS       失败截图目录，缺省 %TEMP%/pb-ui-e2e-<时间戳>/
  PROMPT_BOARD_UI_HEADED=1        有头模式跑（默认 headless）

说明：每个组使用全新 browser context（用完即关），不会改用户的浏览器数据；也不依赖 ComfyUI 出图。
降级：没凭据 / 没 playwright-core / 没 Chromium / 浏览器起不来 / 页面打不开（HTTP >= 400）→ SKIP，退出 0。
退出码：0 = 无 FAIL（含 SKIP）；1 = 有 FAIL 或参数错误（未知组名 / 未知参数）。`;

function parseArgv(argv) {
  const out = { help: false, only: [], errors: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (a === "--help" || a === "-h") { out.help = true; continue; }
    if (a === "--only" || a.startsWith("--only=")) {
      let val;
      if (a === "--only") {
        val = argv[i + 1];
        if (val === undefined || String(val).startsWith("-")) { out.errors.push("--only 缺少组名"); continue; }
        i += 1;
      } else {
        val = a.slice("--only=".length);
      }
      for (const part of String(val).split(",").map((s) => s.trim()).filter(Boolean)) out.only.push(part);
      continue;
    }
    out.errors.push(`未知参数：${a}`);
  }
  return out;
}

// ── 环境预检（SKIP 判定） ──

async function preflight() {
  if (!SESSION_COOKIE) {
    return { skip: "DSH_SESSION_COOKIE 未设置（UI e2e 需要会话凭据；脚本只从环境变量读取）" };
  }
  if (!existsSync(PLAYWRIGHT_PATH)) {
    return { skip: `找不到 playwright-core：${PLAYWRIGHT_PATH}（可用 PROMPT_BOARD_PLAYWRIGHT_PATH 覆盖）` };
  }
  let pw;
  try {
    const require = createRequire(import.meta.url);
    pw = require(resolve(PLAYWRIGHT_PATH));
  } catch (e) {
    return { skip: `加载 playwright-core 失败：${PLAYWRIGHT_PATH}（${oneLine(msgOf(e))}）` };
  }
  if (!pw || !pw.chromium) {
    return { skip: `playwright-core 不完整（缺少 chromium 导出）：${PLAYWRIGHT_PATH}` };
  }
  if (!existsSync(CHROMIUM_EXE)) {
    return { skip: `找不到 Chromium：${CHROMIUM_EXE}（可用 PROMPT_BOARD_CHROMIUM_EXE 覆盖）` };
  }
  let browser;
  try {
    browser = await pw.chromium.launch({ executablePath: CHROMIUM_EXE, headless: !HEADED });
  } catch (e) {
    return { skip: `Chromium 启动失败：${oneLine(msgOf(e))}` };
  }
  // 页面探活：只判「打不开」→ SKIP；左侧栏入口缺失留给各组判 FAIL（那是页面内 UI 问题）
  let ctx = null;
  try {
    ctx = await newContext(browser);
    const page = await ctx.newPage();
    let resp;
    try {
      resp = await page.goto(`${UI_URL}/`, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
    } catch (e) {
      await browser.close().catch(() => {});
      return { skip: `页面打不开：${UI_URL}（${oneLine(msgOf(e))}）` };
    }
    if (!resp || resp.status() >= 400) {
      await browser.close().catch(() => {});
      return { skip: `页面打不开：HTTP ${resp ? resp.status() : "无响应"}（${UI_URL}；凭据可能无效或路径不对）` };
    }
  } catch (e) {
    await browser.close().catch(() => {});
    return { skip: `页面预检失败：${oneLine(msgOf(e))}` };
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
  return { browser };
}

// ── 主流程 ──

async function main() {
  const argv = parseArgv(process.argv.slice(2));
  if (argv.help) {
    console.log(USAGE);
    return 0;
  }
  if (argv.errors.length) {
    console.error(argv.errors.join("\n"));
    console.error(USAGE);
    return 1;
  }
  const unknown = argv.only.filter((x) => !GROUP_NAMES.includes(x));
  if (unknown.length) {
    console.error(`未知的 --only 组名：${unknown.join(", ")}（可选：${GROUP_NAMES.join(" / ")}）`);
    return 1;
  }
  const selected = argv.only.length ? GROUP_NAMES.filter((n) => argv.only.includes(n)) : GROUP_NAMES.slice();

  const pre = await preflight();
  if (pre.skip) {
    console.log(`SKIP  ${pre.skip}（本脚本是可选的真机 UI e2e，不判 FAIL）`);
    console.log("RESULT 0 passed, 0 failed");
    return 0;
  }
  const browser = pre.browser;

  try {
    for (const name of selected) {
      const g = GROUPS.find((x) => x.name === name);
      console.log(`── ${g.name}：${g.desc}`);
      try {
        // 每一步操作都有 Playwright 超时（NAV_TIMEOUT / UI_TIMEOUT / IMPORT_TIMEOUT），不另设盲等
        await g.run(browser);
      } catch (e) {
        failed += 1;
        console.log(`FAIL  ${g.name} · ${msgOf(e)}`);
        await saveFailureShot(currentPage, g.name);
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  console.log(`RESULT ${passed} passed, ${failed} failed`);
  if (shots.length) console.log(`失败截图：${shots.length} 张，目录 ${artifactDir}`);
  return failed > 0 ? 1 : 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((e) => {
    console.error(`FAIL  ui-e2e · ${msgOf(e)}`);
    if (shots.length) console.error(`失败截图目录：${artifactDir}`);
    process.exitCode = 1;
  });
