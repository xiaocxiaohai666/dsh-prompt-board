/**
 * 离线自检：lib/canvas-queue.js（画布共享出图队列）
 *
 * 不联网、不用 ComfyUI：注入 fetchImpl + autoTick:false + 固定时钟，
 * stateFile 指向 os.tmpdir() 下的临时目录（跑完删除）。
 * 跑法：node scripts/check-canvas-queue.mjs
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, stat } from "node:fs/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvasQueue } from "../lib/canvas-queue.js";

const SILENT = { warn() {}, info() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 测试用假 ComfyUI（内存实现） ──────────────────────────────────────────────
function makeRes(status, obj) {
  const text = obj === undefined ? "" : JSON.stringify(obj);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : null),
  };
}

function makeFakeComfy() {
  const state = {
    queueRunning: [], // [[n, promptId, payload, {create_time}]]
    queuePending: [],
    history: {}, // promptId -> entry
    promptCalls: [], // 每次 POST /prompt 的 body
    cancelCalls: [], // 每次 POST /api/jobs/{id}/cancel 的 promptId
    submitted: [],
    seq: 0,
    offline: false,
    history404: false,
    rejectNextPrompt: false,
    noPromptIdNext: false,
    cancelMode: "ok", // ok | notfound | error500 | false
    autoQueue: true,
    promptGate: null, // 可选 Promise：POST /prompt 挂起等它 resolve（测提交在途取消）
  };

  const fetchImpl = async (url, init = {}) => {
    if (state.offline) throw new TypeError("fetch failed");
    const u = new URL(String(url));
    const path = u.pathname;
    const method = String(init.method || "GET").toUpperCase();

    if (method === "POST" && path === "/prompt") {
      const body = JSON.parse(String(init.body || "{}"));
      assert.equal(typeof body.client_id, "string", "POST /prompt 必须带 client_id");
      assert.ok(body.client_id.length > 0, "client_id 不能为空");
      assert.equal(typeof body.prompt, "object", "POST /prompt 的 prompt 必须是对象");
      state.promptCalls.push(body);
      if (state.promptGate) await state.promptGate;
      if (state.rejectNextPrompt) {
        state.rejectNextPrompt = false;
        return makeRes(400, {
          error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation" },
          node_errors: { "4": { errors: [{ message: "Value not in list: model.safetensors" }] } },
        });
      }
      if (state.noPromptIdNext) {
        state.noPromptIdNext = false;
        return makeRes(200, { number: state.seq + 1, node_errors: {} });
      }
      state.seq += 1;
      const pid = `pid-${state.seq}`;
      state.submitted.push(pid);
      if (state.autoQueue) state.queueRunning.push([state.seq, pid, body.prompt, { create_time: 1 }]);
      return makeRes(200, { prompt_id: pid, number: state.seq, node_errors: {} });
    }

    if (method === "GET" && path === "/queue") {
      return makeRes(200, { queue_running: state.queueRunning, queue_pending: state.queuePending });
    }

    if (method === "GET" && path.startsWith("/history/")) {
      const pid = decodeURIComponent(path.slice("/history/".length));
      if (state.history404) return makeRes(404, { error: "not found" });
      const entry = state.history[pid];
      return makeRes(200, entry ? { [pid]: entry } : {});
    }

    if (method === "POST" && path.startsWith("/api/jobs/") && path.endsWith("/cancel")) {
      const pid = decodeURIComponent(path.slice("/api/jobs/".length, path.length - "/cancel".length));
      state.cancelCalls.push(pid);
      if (state.cancelMode === "notfound") return makeRes(404, { error: "Not Found" });
      if (state.cancelMode === "error500") return makeRes(500, { error: "boom" });
      if (state.cancelMode === "false") return makeRes(200, { cancelled: false });
      const wasRunning = state.queueRunning.some((row) => Array.isArray(row) && row[1] === pid);
      if (wasRunning) state.queueRunning = state.queueRunning.filter((row) => !(Array.isArray(row) && row[1] === pid));
      return makeRes(200, { cancelled: wasRunning });
    }

    return makeRes(404, { error: `unknown route: ${method} ${path}` });
  };

  return { state, fetchImpl };
}

/** 模拟任务结束：从 /queue 移除，并写一条 /history 记录（带图或 execution_error）。 */
function completeJob(fake, pid, opts = {}) {
  const st = fake.state;
  st.queueRunning = st.queueRunning.filter((r) => !(Array.isArray(r) && r[1] === pid));
  st.queuePending = st.queuePending.filter((r) => !(Array.isArray(r) && r[1] === pid));
  const entry = {
    status: opts.error
      ? {
          status_str: "error",
          messages: [
            ["execution_start", { prompt_id: pid }],
            ["execution_error", { exception_message: opts.error, node_id: "5", node_type: "KSampler" }],
          ],
        }
      : {
          status_str: "success",
          messages: [
            ["execution_start", { prompt_id: pid }],
            ["execution_success", { prompt_id: pid }],
          ],
        },
    outputs: {},
  };
  if (opts.outputs) entry.outputs = opts.outputs;
  else if (opts.images) entry.outputs = { "9": { images: opts.images } };
  st.history[pid] = entry;
}

function makeClock(start = 1760000000000) {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
      return t;
    },
  };
}

function makePrompt(tag = "T") {
  return { "1": { class_type: tag, inputs: {} } };
}

async function newQueue(opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pbx-cq-"));
  const stateFile = opts.stateFile || join(dir, "state", "canvas-queue.json");
  const clock = opts.clock || makeClock();
  const fake = opts.fake || makeFakeComfy();
  const q = createCanvasQueue({
    stateFile,
    getComfyUrl: () => fake.state.comfyUrl || "http://comfy.test:8188/",
    maxAgentBurst: opts.maxAgentBurst === undefined ? 3 : opts.maxAgentBurst,
    maxQueued: opts.maxQueued === undefined ? 20 : opts.maxQueued,
    fetchImpl: fake.fetchImpl,
    trackerFactory: opts.trackerFactory === undefined ? () => null : opts.trackerFactory,
    logger: SILENT,
    now: clock.now,
    autoTick: opts.autoTick === undefined ? false : opts.autoTick,
    pollMs: opts.pollMs === undefined ? 25 : opts.pollMs,
  });
  const cleanup = async () => {
    try { await q.dispose(); } catch { /* 已释放 */ }
    try { await rm(dir, { recursive: true, force: true }); } catch { /* 已删 */ }
  };
  return { q, fake, clock, dir, stateFile, cleanup };
}

async function withCtx(opts, fn) {
  const ctx = await newQueue(opts);
  try {
    return await fn(ctx);
  } finally {
    await ctx.cleanup();
  }
}

// ── 测试运行器 ────────────────────────────────────────────────────────────────
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}`);
    const detail = e && e.stack ? String(e.stack).split("\n").slice(0, 8).join("\n") : String(e);
    console.log(detail.split("\n").map((l) => `     ${l}`).join("\n"));
  }
}

// ── 场景 1：单飞 ──────────────────────────────────────────────────────────────
await test("1) 单飞：一次只提交一张，完成后的下一 tick 才提交第二张", async () => {
  await withCtx({}, async ({ q, fake, clock }) => {
    await q.init();
    const j1 = await q.enqueue({ source: "user", label: "u1", apiPrompt: makePrompt() });
    const j2 = await q.enqueue({ source: "user", label: "u2", apiPrompt: makePrompt() });
    assert.equal(j1.status, "queued");
    assert.equal(j1.position, 1);
    assert.equal(j2.position, 2);

    let snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.counts.queued, 2);
    assert.equal(snap.counts.userQueued, 2);
    assert.equal(snap.counts.agentQueued, 0);
    assert.deepEqual(snap.pending.map((p) => p.jobId), [j1.jobId, j2.jobId]);
    assert.deepEqual(snap.pending.map((p) => p.position), [1, 2]);

    clock.advance(1000);
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 1);
    assert.match(fake.state.promptCalls[0].client_id, /^[a-f0-9]{32}$/, "无 tracker 时 client_id 为去横线 UUID");

    snap = q.snapshot();
    assert.ok(snap.running);
    assert.equal(snap.running.jobId, j1.jobId);
    assert.equal(snap.running.promptId, "pid-1");
    assert.equal(snap.running.status, "running");
    assert.equal(snap.running.source, "user");
    assert.equal(snap.running.label, "u1");
    assert.equal(snap.pending.length, 1);
    assert.equal(snap.pending[0].jobId, j2.jobId);
    assert.equal(snap.pending[0].position, 1);
    assert.equal(snap.counts.queued, 1);
    assert.equal("apiPrompt" in snap.running, false, "running 快照不得包含 apiPrompt");

    // 运行中再 tick：不重复提交、不抢占
    clock.advance(1000);
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 1);
    assert.equal(q.snapshot().running.jobId, j1.jobId);

    // 完成 → 本次 tick 只结算，不提交第二张
    completeJob(fake, "pid-1", { images: [{ filename: "a.png", subfolder: "", type: "output" }] });
    await q.tick();
    snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].jobId, j1.jobId);
    assert.equal(snap.recent[0].status, "done");
    assert.deepEqual(snap.recent[0].images, [{ filename: "a.png", subfolder: "", type: "output" }]);
    assert.ok(snap.recent[0].finishedAt > 0);
    assert.equal(snap.pending.length, 1);
    assert.equal(fake.state.promptCalls.length, 1, "结算 tick 不应提交下一张");

    // 再下一次 tick 才提交第二张
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 2);
    snap = q.snapshot();
    assert.equal(snap.running.jobId, j2.jobId);
    assert.equal(snap.running.promptId, "pid-2");

    completeJob(fake, "pid-2", { images: [{ filename: "b.png", subfolder: "sub", type: "output" }] });
    await q.tick();
    snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.counts.queued, 0);
    assert.deepEqual(snap.recent.map((r) => r.jobId), [j2.jobId, j1.jobId]);
    for (const r of snap.recent) assert.equal("apiPrompt" in r, false, "recent 快照不得包含 apiPrompt");
  });
});

// ── 场景 2：agent 优先 + 公平上限 ─────────────────────────────────────────────
await test("2a) agent 优先 + 公平上限：连续 3 个 agent 后放 1 个用户，随后重新计数", async () => {
  await withCtx({ maxAgentBurst: 3 }, async ({ q, fake, clock }) => {
    await q.init();
    const mk = (label, source) => q.enqueue({ source, label, apiPrompt: makePrompt() });

    const run0 = await mk("run0", "user");
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 1);
    assert.equal(q.snapshot().running.jobId, run0.jobId);

    // run0 跑着的时候入队：先 2 个 user，再 4 个 agent
    for (let i = 1; i <= 2; i++) await mk(`U${i}`, "user");
    for (let i = 1; i <= 4; i++) await mk(`A${i}`, "agent");

    let snap = q.snapshot();
    assert.deepEqual(snap.pending.map((p) => p.label), ["A1", "A2", "A3", "U1", "A4", "U2"]);
    assert.deepEqual(snap.pending.map((p) => p.position), [1, 2, 3, 4, 5, 6]);
    assert.equal(snap.counts.queued, 6);
    assert.equal(snap.counts.agentQueued, 4);
    assert.equal(snap.counts.userQueued, 2);
    assert.equal(snap.fairness.maxAgentBurst, 3);
    assert.equal(snap.fairness.consecutiveAgent, 0);

    completeJob(fake, "pid-1");
    await q.tick(); // 结算 run0
    assert.equal(q.snapshot().running, null);

    const dispatched = ["run0"];
    async function dispatchNext() {
      await q.tick(); // 派发
      const s = q.snapshot();
      assert.ok(s.running, "应有任务被派发");
      dispatched.push(s.running.label);
      completeJob(fake, s.running.promptId);
      clock.advance(1000);
      await q.tick(); // 结算
      return s;
    }

    const s1 = await dispatchNext();
    assert.equal(s1.running.label, "A1");
    assert.equal(s1.running.source, "agent");
    assert.equal(s1.fairness.consecutiveAgent, 1);

    const s2 = await dispatchNext();
    assert.equal(s2.running.label, "A2");
    assert.equal(s2.fairness.consecutiveAgent, 2);

    const s3 = await dispatchNext();
    assert.equal(s3.running.label, "A3");
    assert.equal(s3.fairness.consecutiveAgent, 3);

    // 已连续 3 个 agent，仍有用户与 agent 在等 → 必须放 1 个用户
    const s4 = await dispatchNext();
    assert.equal(s4.running.label, "U1");
    assert.equal(s4.running.source, "user");
    assert.equal(s4.fairness.consecutiveAgent, 0);

    const s5 = await dispatchNext();
    assert.equal(s5.running.label, "A4");
    assert.equal(s5.fairness.consecutiveAgent, 1);

    const s6 = await dispatchNext();
    assert.equal(s6.running.label, "U2");
    assert.equal(s6.running.source, "user");

    assert.deepEqual(dispatched, ["run0", "A1", "A2", "A3", "U1", "A4", "U2"]);
    assert.equal(fake.state.promptCalls.length, 7);
    assert.equal(q.snapshot().counts.queued, 0);
  });
});

await test("2b) 没有用户等待时 agent 不受限；用户后来入队则按连续计数先放用户", async () => {
  await withCtx({ maxAgentBurst: 3 }, async ({ q, fake, clock }) => {
    await q.init();
    for (let i = 1; i <= 5; i++) await q.enqueue({ source: "agent", label: `A${i}`, apiPrompt: makePrompt() });

    const order = [];
    for (let i = 0; i < 5; i++) {
      await q.tick(); // 派发
      const s = q.snapshot();
      assert.ok(s.running, `第 ${i + 1} 个 agent 应被派发`);
      order.push(s.running.label);
      assert.equal(s.fairness.consecutiveAgent, i + 1);
      completeJob(fake, s.running.promptId);
      clock.advance(1000);
      await q.tick(); // 结算
      assert.equal(q.snapshot().running, null);
    }
    assert.deepEqual(order, ["A1", "A2", "A3", "A4", "A5"]);
    assert.equal(q.snapshot().fairness.consecutiveAgent, 5);
    assert.equal(fake.state.promptCalls.length, 5);

    // consecutiveAgent=5；新来用户 + agent，用户等待 → 下一次必须放用户
    await q.enqueue({ source: "user", label: "U-late", apiPrompt: makePrompt() });
    await q.enqueue({ source: "agent", label: "A-late", apiPrompt: makePrompt() });
    let snap = q.snapshot();
    assert.equal(snap.fairness.consecutiveAgent, 5);
    assert.deepEqual(snap.pending.map((p) => p.label), ["U-late", "A-late"]);

    await q.tick();
    snap = q.snapshot();
    assert.equal(snap.running.label, "U-late");
    assert.equal(snap.running.source, "user");
    assert.equal(snap.fairness.consecutiveAgent, 0);
  });
});

// ── 场景 3：外部任务避让 ──────────────────────────────────────────────────────
await test("3) 外部任务避让：外部未清空时不提交，清空后才提交", async () => {
  await withCtx({}, async ({ q, fake, clock }) => {
    await q.init();
    fake.state.queueRunning.push([10, "ext-running", { prompt: {} }, { create_time: 1 }]);
    await q.enqueue({ source: "user", label: "U1", apiPrompt: makePrompt() });
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 0, "外部 running 时不得提交");
    let snap = q.snapshot();
    assert.equal(snap.waitingExternal, true);
    assert.equal(snap.running, null);
    assert.equal(snap.pending.length, 1);

    // 外部只在 queue_pending 也算
    fake.state.queueRunning = [];
    fake.state.queuePending = [[11, "ext-pending", { prompt: {} }, { create_time: 2 }]];
    clock.advance(1000);
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 0, "外部 pending 时不得提交");
    assert.equal(q.snapshot().waitingExternal, true);

    // 外部清空 → 提交
    fake.state.queuePending = [];
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 1);
    snap = q.snapshot();
    assert.ok(snap.running);
    assert.equal(snap.running.label, "U1");
    assert.equal(snap.waitingExternal, false);

    // 我们的任务运行中，又有外部任务插进 pending：有等待任务时 waitingExternal=true
    await q.enqueue({ source: "user", label: "U2", apiPrompt: makePrompt() });
    fake.state.queuePending.push([12, "ext-2", { prompt: {} }, { create_time: 3 }]);
    await q.tick();
    snap = q.snapshot();
    assert.equal(snap.waitingExternal, true);
    assert.equal(fake.state.promptCalls.length, 1, "运行中不抢占、不再提交");

    // 完成我们的任务，外部还在 → 下一 tick 不提交
    completeJob(fake, "pid-1");
    await q.tick(); // 结算（外部行仍在 queue_pending）
    assert.equal(q.snapshot().running, null);
    await q.tick(); // 被外部挡住
    assert.equal(fake.state.promptCalls.length, 1);
    assert.equal(q.snapshot().waitingExternal, true);

    // 外部清空 → 提交第二个
    fake.state.queuePending = [];
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 2);
    assert.equal(q.snapshot().running.label, "U2");
  });
});

// ── 场景 4：队列上限 ──────────────────────────────────────────────────────────
await test("4) 队列上限：maxQueued=2 时第 3 个 enqueue 抛 queue_full", async () => {
  await withCtx({ maxQueued: 2 }, async ({ q }) => {
    await q.init();
    const mk = (label) => q.enqueue({ source: "user", label, apiPrompt: makePrompt() });
    const a = await mk("a");
    await mk("b");
    await assert.rejects(() => mk("c"), (e) => e && e.code === "queue_full");
    assert.equal(q.snapshot().pending.length, 2);
    // 取消一个后可再入队
    const r = await q.cancel(a.jobId);
    assert.equal(r.canceled, true);
    const d = await mk("d");
    assert.equal(d.status, "queued");
    assert.equal(q.snapshot().pending.length, 2);
    assert.equal(q.snapshot().recent[0].jobId, a.jobId);
  });
});

// ── 场景 5：取消 ──────────────────────────────────────────────────────────────
await test("5) cancel：排队中移除；运行中 200/404/cancelled:false/500 四路", async () => {
  await withCtx({}, async ({ q, fake }) => {
    await q.init();
    const mk = (label, source = "user") => q.enqueue({ source, label, apiPrompt: makePrompt() });
    const a = await mk("a");
    const b = await mk("b");

    // 排队中 → 移除并标 canceled
    let r = await q.cancel(a.jobId);
    assert.equal(r.canceled, true);
    assert.equal(r.job.status, "canceled");
    let snap = q.snapshot();
    assert.equal(snap.pending.length, 1);
    assert.equal(snap.pending[0].jobId, b.jobId);
    assert.equal(snap.recent[0].jobId, a.jobId);
    assert.equal(snap.recent[0].status, "canceled");
    assert.equal(fake.state.cancelCalls.length, 0, "排队中取消不碰 ComfyUI");

    // 未知 / 已终态
    r = await q.cancel("nope");
    assert.deepEqual([r.canceled, r.code], [false, "unknown_job"]);
    r = await q.cancel(a.jobId);
    assert.deepEqual([r.canceled, r.code], [false, "unknown_job"]);
    r = await q.cancel("");
    assert.deepEqual([r.canceled, r.code], [false, "unknown_job"]);

    // 运行中取消：200 cancelled:true
    await q.tick();
    assert.equal(q.snapshot().running.jobId, b.jobId);
    assert.equal(q.snapshot().running.promptId, "pid-1");
    r = await q.cancel(b.jobId);
    assert.equal(r.canceled, true);
    assert.equal(r.job.status, "canceled");
    assert.deepEqual(fake.state.cancelCalls, ["pid-1"]);
    snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].jobId, b.jobId);
    assert.equal(snap.recent[0].status, "canceled");
    assert.equal(fake.state.queueRunning.length, 0);

    // 运行中取消：404 → cancel_unsupported，不假装成功，任务保持 running
    const c = await mk("c");
    await q.tick();
    assert.equal(q.snapshot().running.jobId, c.jobId);
    fake.state.cancelMode = "notfound";
    r = await q.cancel(c.jobId);
    assert.equal(r.canceled, false);
    assert.equal(r.code, "cancel_unsupported");
    assert.equal(q.snapshot().running.jobId, c.jobId);
    assert.equal(q.snapshot().recent[0].jobId, b.jobId, "未成功取消不得进 recent");

    // 200 但 cancelled:false → not_running，不假装取消成功
    fake.state.cancelMode = "false";
    r = await q.cancel(c.jobId);
    assert.equal(r.canceled, false);
    assert.equal(r.code, "not_running");
    assert.equal(q.snapshot().running.jobId, c.jobId);

    // 500 → cancel_failed
    fake.state.cancelMode = "error500";
    r = await q.cancel(c.jobId);
    assert.equal(r.canceled, false);
    assert.equal(r.code, "cancel_failed");
    assert.equal(q.snapshot().running.jobId, c.jobId);

    // 恢复正常后仍可取消
    fake.state.cancelMode = "ok";
    r = await q.cancel(c.jobId);
    assert.equal(r.canceled, true);
    assert.equal(q.snapshot().running, null);
    assert.equal(q.snapshot().recent[0].jobId, c.jobId);
    assert.equal(q.snapshot().recent[0].status, "canceled");
  });
});

// ── 场景 6：持久化 / 恢复 / 对账 ──────────────────────────────────────────────
await test("6a) 持久化写入 + 恢复 queued/计数/recent（含目录自动创建）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbx-cq-"));
  const stateFile = join(dir, "state", "canvas-queue.json"); // state/ 目录一开始不存在
  const clock = makeClock();
  const fake = makeFakeComfy();
  let cur = null;
  try {
    // 第一轮：落盘 + 目录创建
    cur = await newQueue({ stateFile, clock, fake });
    await cur.q.init();
    const st = await stat(join(dir, "state"));
    assert.equal(st.isDirectory(), true, "init 应创建 stateFile 所在目录");

    const u1 = await cur.q.enqueue({ source: "user", label: "persist-u", apiPrompt: { "1": { class_type: "Persist", inputs: { text: "hi" } } } });
    const raw = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.jobs.length, 1);
    assert.equal(raw.jobs[0].jobId, u1.jobId);
    assert.deepEqual(raw.jobs[0].apiPrompt, { "1": { class_type: "Persist", inputs: { text: "hi" } } });
    assert.equal(raw.consecutiveAgent, 0);
    await cur.cleanup();
    cur = null;

    // 第二轮：手写状态（queued x2 + recent done + consecutiveAgent=2）
    const restored = {
      version: 1,
      jobs: [
        {
          jobId: "job_q1", source: "agent", label: "restored-agent", status: "queued", createdAt: 100,
          meta: { mode: "quick", templateId: "t1", family: "f1" }, warnings: ["w1"],
          apiPrompt: { "1": { class_type: "Restored", inputs: {} } },
        },
        {
          jobId: "job_q2", source: "user", label: "restored-user", status: "queued", createdAt: 101,
          apiPrompt: { "2": { class_type: "Restored2", inputs: {} } },
        },
      ],
      recent: [
        {
          jobId: "job_done", source: "user", label: "old-done", status: "done", promptId: "pid-old",
          images: [{ filename: "old.png", subfolder: "", type: "output" }], createdAt: 1, startedAt: 2, finishedAt: 3,
        },
      ],
      consecutiveAgent: 2,
    };
    await writeFile(stateFile, JSON.stringify(restored), "utf8");
    fake.state.seq = 50;

    cur = await newQueue({ stateFile, clock, fake });
    await cur.q.init();
    let snap = cur.q.snapshot();
    assert.equal(snap.pending.length, 2);
    assert.equal(snap.pending[0].jobId, "job_q1");
    assert.equal(snap.pending[0].label, "restored-agent");
    assert.equal(snap.pending[0].source, "agent");
    assert.equal(snap.pending[1].jobId, "job_q2");
    assert.deepEqual(snap.pending.map((p) => p.position), [1, 2]);
    assert.equal(snap.fairness.consecutiveAgent, 2);
    assert.equal(snap.recent.length, 1);
    assert.equal(snap.recent[0].jobId, "job_done");
    assert.equal(snap.recent[0].status, "done");
    assert.equal(snap.recent[0].images[0].filename, "old.png");

    // 恢复的 apiPrompt 完整，tick 能原样提交；consecutiveAgent=2 < 3 → 先派 agent
    await cur.q.tick();
    assert.equal(fake.state.promptCalls.length, 1);
    assert.deepEqual(fake.state.promptCalls[0].prompt, { "1": { class_type: "Restored", inputs: {} } });
    snap = cur.q.snapshot();
    assert.equal(snap.running.jobId, "job_q1");
    assert.equal(snap.fairness.consecutiveAgent, 3);

    // 3 个 agent 已满且有用户等待 → 下一次必须派用户
    completeJob(fake, snap.running.promptId);
    await cur.q.tick(); // 结算
    await cur.q.tick(); // 派发
    snap = cur.q.snapshot();
    assert.equal(snap.running.jobId, "job_q2");
    assert.equal(snap.fairness.consecutiveAgent, 0);
  } finally {
    if (cur) await cur.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

await test("6b) 状态文件损坏时忽略重建，不抛异常", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbx-cq-"));
  const stateFile = join(dir, "canvas-queue.json");
  await writeFile(stateFile, "{ this is not json", "utf8");
  const cur = await newQueue({ stateFile, clock: makeClock(), fake: makeFakeComfy() });
  try {
    await cur.q.init();
    const snap = cur.q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.pending.length, 0);
    assert.equal(snap.recent.length, 0);
    // 初始化后状态文件被重写为合法 JSON
    const raw = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(raw.version, 1);
    assert.deepEqual(raw.jobs, []);
  } finally {
    await cur.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

await test("6c) 启动对账：history 已完成→done 带图；找不到→两拍才 lost；仍在队列→保持 running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbx-cq-"));
  const clock = makeClock();
  const fake = makeFakeComfy();
  const writeState = (name, job) => writeFile(
    join(dir, name),
    JSON.stringify({ version: 1, jobs: [job], recent: [], consecutiveAgent: 0 }),
    "utf8",
  );
  const runningJob = (id, pid) => ({
    jobId: id, source: "user", label: id, status: "running", promptId: pid,
    startedAt: 10, createdAt: 9, apiPrompt: { "1": { class_type: "X", inputs: {} } },
  });
  let cur = null;
  try {
    // (1) history 已完成 → done（带 images）
    await writeState("s1.json", runningJob("job_r1", "pid-run1"));
    fake.state.history["pid-run1"] = {
      status: { status_str: "success", messages: [] },
      outputs: { "9": { images: [{ filename: "r.png", subfolder: "", type: "output" }] } },
    };
    cur = await newQueue({ stateFile: join(dir, "s1.json"), clock, fake });
    await cur.q.init();
    let snap = cur.q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].jobId, "job_r1");
    assert.equal(snap.recent[0].status, "done");
    assert.equal(snap.recent[0].promptId, "pid-run1");
    assert.deepEqual(snap.recent[0].images, [{ filename: "r.png", subfolder: "", type: "output" }]);
    await cur.cleanup();
    cur = null;

    // (2) queue 与 history 都找不到 → 首拍保持 running（_misses=1），第二拍才 lost
    await writeState("s2.json", runningJob("job_r2", "pid-gone"));
    cur = await newQueue({ stateFile: join(dir, "s2.json"), clock, fake });
    await cur.q.init();
    snap = cur.q.snapshot();
    assert.ok(snap.running, "启动对账首拍找不到不应立即判 lost");
    assert.equal(snap.running.jobId, "job_r2");
    assert.equal(snap.recent.length, 0);
    await cur.q.tick(); // 第二拍 → lost
    snap = cur.q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].jobId, "job_r2");
    assert.equal(snap.recent[0].status, "lost");
    assert.equal(snap.recent[0].errorCode, "job_lost");
    await cur.cleanup();
    cur = null;

    // (3) 仍在 /queue → 保持 running
    await writeState("s3.json", runningJob("job_r3", "pid-keep"));
    fake.state.queueRunning.push([1, "pid-keep", { prompt: {} }, { create_time: 1 }]);
    cur = await newQueue({ stateFile: join(dir, "s3.json"), clock, fake });
    await cur.q.init();
    snap = cur.q.snapshot();
    assert.ok(snap.running);
    assert.equal(snap.running.jobId, "job_r3");
    assert.equal(snap.running.promptId, "pid-keep");
    assert.equal(snap.pending.length, 0);
  } finally {
    if (cur) await cur.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

// ── 场景 7：ComfyUI 离线 ──────────────────────────────────────────────────────
await test("7) ComfyUI 离线：queued 保留不丢、tick 不抛、lastError 有值、恢复后能继续", async () => {
  await withCtx({}, async ({ q, fake, clock, stateFile }) => {
    await q.init();
    fake.state.offline = true;
    const u = await q.enqueue({ source: "user", label: "offline-u", apiPrompt: makePrompt() });
    await q.tick(); // 不应抛
    let snap = q.snapshot();
    assert.equal(fake.state.promptCalls.length, 0);
    assert.equal(snap.pending.length, 1);
    assert.equal(snap.pending[0].jobId, u.jobId);
    assert.equal(snap.pending[0].position, 1);
    assert.equal(snap.counts.queued, 1);
    assert.equal(snap.running, null);
    assert.equal(typeof snap.lastError, "string");
    assert.ok(snap.lastError.length > 0);

    // 离线期间再 tick：仍不抛、任务仍在
    clock.advance(1000);
    await q.tick();
    snap = q.snapshot();
    assert.equal(snap.pending.length, 1);
    assert.equal(snap.pending[0].jobId, u.jobId);

    // 离线期间 queued 已落盘
    const raw = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(raw.jobs.length, 1);
    assert.equal(raw.jobs[0].jobId, u.jobId);

    // 恢复上线 → 下次 tick 提交成功
    fake.state.offline = false;
    await q.tick();
    snap = q.snapshot();
    assert.equal(fake.state.promptCalls.length, 1);
    assert.ok(snap.running);
    assert.equal(snap.running.jobId, u.jobId);

    // 运行中断网：不抛、不误判终态
    fake.state.offline = true;
    await q.tick();
    snap = q.snapshot();
    assert.ok(snap.running);
    assert.equal(snap.running.jobId, u.jobId);
    assert.equal(typeof snap.lastError, "string");
  });
});

// ── 场景 8：进度跟踪器 ────────────────────────────────────────────────────────
await test("8) tracker：clientId 复用、setWorkflow、进度快照、dispose", async () => {
  const setWorkflowCalls = [];
  let disposed = false;
  let tracking = false;
  const tracker = {
    clientId: "fixed-client-id",
    setWorkflow(pid, wf) { setWorkflowCalls.push([pid, wf]); },
    get(pid) { return tracking ? { state: "running", percent: 42, nodeId: "5", step: 3, total: 10 } : null; },
    dispose() { disposed = true; },
  };
  await withCtx({ trackerFactory: () => tracker }, async ({ q, fake }) => {
    await q.init();
    await q.enqueue({ source: "user", label: "t", apiPrompt: makePrompt() });
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 1);
    assert.equal(fake.state.promptCalls[0].client_id, "fixed-client-id", "提交应用 tracker.clientId");
    assert.equal(setWorkflowCalls.length, 1);
    assert.equal(setWorkflowCalls[0][0], "pid-1");
    assert.deepEqual(setWorkflowCalls[0][1], makePrompt());

    tracking = true;
    let snap = q.snapshot();
    assert.equal(snap.running.progress.percent, 42);
    assert.equal(snap.running.progress.state, "running");

    completeJob(fake, "pid-1");
    await q.tick();
    snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].status, "done");
  });
  assert.equal(disposed, true, "dispose 应释放 tracker");
});

// ── 场景 9：提交被拒 / 缺 prompt_id ───────────────────────────────────────────
await test("9) ComfyUI 400 拒绝→comfy_rejected 且不循环重试；200 缺 prompt_id→comfy_no_prompt_id", async () => {
  await withCtx({}, async ({ q, fake }) => {
    await q.init();

    fake.state.rejectNextPrompt = true;
    const a = await q.enqueue({ source: "user", label: "bad", apiPrompt: makePrompt() });
    await q.tick();
    let snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.pending.length, 0);
    assert.equal(snap.recent[0].jobId, a.jobId);
    assert.equal(snap.recent[0].status, "error");
    assert.equal(snap.recent[0].errorCode, "comfy_rejected");
    assert.ok(snap.recent[0].error.includes("Value not in list"), "error 应附响应体摘要");
    assert.ok(snap.recent[0].error.length <= 400, "error 不应过长");
    assert.equal(typeof snap.lastError, "string");
    assert.equal(fake.state.promptCalls.length, 1);

    // 不再重试明显无效的 prompt
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 1);
    assert.equal(q.snapshot().pending.length, 0);

    // 200 但缺 prompt_id
    fake.state.noPromptIdNext = true;
    const b = await q.enqueue({ source: "user", label: "noid", apiPrompt: makePrompt() });
    await q.tick();
    snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.pending.length, 0);
    assert.equal(snap.recent[0].jobId, b.jobId);
    assert.equal(snap.recent[0].status, "error");
    assert.equal(snap.recent[0].errorCode, "comfy_no_prompt_id");
    await q.tick();
    assert.equal(fake.state.promptCalls.length, 2, "缺 prompt_id 也不循环重试");
  });
});

// ── 场景 10：连续 2 次找不到才标 lost ─────────────────────────────────────────
await test("10) 任务从 ComfyUI 消失：连续 2 个 tick 都找不到才标 lost，期间出现历史则正常 done", async () => {
  await withCtx({}, async ({ q, fake, clock }) => {
    await q.init();

    // history 404 两拍 → lost
    const u = await q.enqueue({ source: "user", label: "vanish", apiPrompt: makePrompt() });
    await q.tick();
    assert.equal(q.snapshot().running.promptId, "pid-1");
    fake.state.queueRunning = [];
    fake.state.history404 = true;
    await q.tick(); // miss 1
    let snap = q.snapshot();
    assert.ok(snap.running);
    assert.equal(snap.running.jobId, u.jobId);
    assert.equal(snap.recent.length, 0);
    clock.advance(1000);
    await q.tick(); // miss 2 → lost
    snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].jobId, u.jobId);
    assert.equal(snap.recent[0].status, "lost");
    assert.equal(snap.recent[0].errorCode, "job_lost");

    // history 200 {}（条目还没写入）同样计数；第二拍前条目出现 → done，不误判
    fake.state.history404 = false;
    const v = await q.enqueue({ source: "user", label: "vanish2", apiPrompt: makePrompt() });
    await q.tick();
    const pid = q.snapshot().running.promptId;
    fake.state.queueRunning = [];
    await q.tick(); // miss 1
    assert.ok(q.snapshot().running);
    completeJob(fake, pid, { images: [{ filename: "late.png", subfolder: "", type: "output" }] });
    await q.tick(); // history 出现 → done
    snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].jobId, v.jobId);
    assert.equal(snap.recent[0].status, "done");
    assert.equal(snap.recent[0].images[0].filename, "late.png");
  });
});

// ── 场景 11：历史里的执行错误 ─────────────────────────────────────────────────
await test("11) 历史 status=error / execution_error → error + comfy_error", async () => {
  await withCtx({}, async ({ q, fake }) => {
    await q.init();
    const a = await q.enqueue({ source: "user", label: "oom", apiPrompt: makePrompt() });
    await q.tick();
    completeJob(fake, "pid-1", { error: "CUDA out of memory" });
    await q.tick();
    const snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].jobId, a.jobId);
    assert.equal(snap.recent[0].status, "error");
    assert.equal(snap.recent[0].errorCode, "comfy_error");
    assert.ok(snap.recent[0].error.includes("CUDA out of memory"));
  });
});

// ── 场景 12：enqueue 参数校验 + recent 上限 ───────────────────────────────────
await test("12) enqueue 校验（bad_source / bad_api_prompt）与 recent 最多 20 条", async () => {
  await withCtx({ maxQueued: 50 }, async ({ q }) => {
    await q.init();
    await assert.rejects(() => q.enqueue({ source: "robot", apiPrompt: makePrompt() }), (e) => e && e.code === "bad_source");
    await assert.rejects(() => q.enqueue({ source: "user", apiPrompt: "not-an-object" }), (e) => e && e.code === "bad_api_prompt");
    await assert.rejects(() => q.enqueue({ source: "user", apiPrompt: [] }), (e) => e && e.code === "bad_api_prompt");
    await assert.rejects(() => q.enqueue({ source: "user" }), (e) => e && e.code === "bad_api_prompt");
    assert.equal(q.snapshot().pending.length, 0);

    const ids = [];
    for (let i = 0; i < 23; i++) {
      const j = await q.enqueue({ source: "user", label: `r${i}`, apiPrompt: makePrompt() });
      ids.push(j.jobId);
      const r = await q.cancel(j.jobId);
      assert.equal(r.canceled, true);
    }
    const snap = q.snapshot();
    assert.equal(snap.recent.length, 20);
    assert.equal(snap.recent[0].jobId, ids[22], "新的在前");
    assert.equal(snap.recent[19].jobId, ids[3], "超出 20 的最旧终态被淘汰");
  });
});

// ── 场景 13：autoTick ────────────────────────────────────────────────────────
await test("13) autoTick：enqueue 后自动派发，完成后自动结算并派发下一张", async () => {
  const ctx = await newQueue({ autoTick: true, pollMs: 20 });
  try {
    await ctx.q.init();
    const a = await ctx.q.enqueue({ source: "user", label: "auto-1", apiPrompt: makePrompt() });
    const b = await ctx.q.enqueue({ source: "user", label: "auto-2", apiPrompt: makePrompt() });
    const until = async (cond, ms = 2000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (cond()) return true;
        await sleep(10);
      }
      return false;
    };
    assert.equal(await until(() => { const s = ctx.q.snapshot(); return !!(s.running && s.running.jobId === a.jobId); }), true, "enqueue 后应自动派发第一个");
    assert.equal(ctx.fake.state.promptCalls.length, 1);

    completeJob(ctx.fake, "pid-1", { images: [{ filename: "x.png", subfolder: "", type: "output" }] });
    assert.equal(await until(() => { const s = ctx.q.snapshot(); return !!(s.running && s.running.jobId === b.jobId); }), true, "完成后应自动派发第二个");

    completeJob(ctx.fake, "pid-2", { images: [{ filename: "y.png", subfolder: "", type: "output" }] });
    assert.equal(await until(() => { const s = ctx.q.snapshot(); return s.running === null && s.recent.length === 2; }), true, "第二个完成后应结算");
    assert.deepEqual(ctx.q.snapshot().recent.map((r) => r.status), ["done", "done"]);
    assert.equal(ctx.fake.state.promptCalls.length, 2);
  } finally {
    await ctx.cleanup();
  }
});

// ── 汇总 ──────────────────────────────────────────────────────────────────────
// ── 场景 14：init 未完成就 enqueue（路由在构造时就发起 init，前端可能几毫秒内提交）──
await test("14) enqueue 早于 init：等 init 完成再入队，磁盘旧任务不被覆盖也不重复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pbx-q14-"));
  const stateFile = join(dir, "canvas-queue.json");
  // 预置一份磁盘状态：一个 queued 任务
  writeFileSync(stateFile, JSON.stringify({
    version: 1,
    consecutiveAgent: 0,
    updatedAt: Date.now(),
    jobs: [{
      jobId: "old-1",
      source: "user",
      label: "disk-old",
      apiPrompt: { "1": { class_type: "EmptyLatentImage", inputs: { width: 64, height: 64, batch_size: 1 } } },
      status: "queued",
      createdAt: Date.now() - 1000,
    }],
  }));
  const q = createCanvasQueue({
    stateFile,
    getComfyUrl: () => "http://127.0.0.1:1",
    autoTick: false,
    logger: null,
  });
  try {
    const initP = q.init();
    // 不 await init，立刻入队（复现「路由构造即 init、请求同时到达」）
    const j = await q.enqueue({ source: "user", label: "early", apiPrompt: makePrompt() });
    await initP;
    const snap = q.snapshot();
    const labels = snap.pending.map((p) => p.label).sort();
    assert.deepEqual(labels, ["disk-old", "early"], "磁盘旧任务与早到任务都在，且不重复");
    assert.equal(snap.pending.filter((p) => p.jobId === j.jobId).length, 1, "早到任务只出现一次");
  } finally {
    await q.dispose();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 已清 */ }
  }
});

// ── 场景 15：幽灵任务（POST /prompt 在途被取消）──────────────────────────────
await test("15) 幽灵任务：POST /prompt 在途 cancel → 补发 cancel + promptId 记入 recent（回归）", async () => {
  await withCtx({}, async ({ q, fake }) => {
    await q.init();
    let releaseGate;
    fake.state.promptGate = new Promise((r) => { releaseGate = r; });
    const u = await q.enqueue({ source: "user", label: "ghost", apiPrompt: makePrompt() });
    const tickP = q.tick();
    await sleep(20); // 让 POST /prompt 进入挂起
    const r = await q.cancel(u.jobId);
    assert.equal(r.canceled, true, "排队中取消应成功");
    assert.equal(fake.state.promptCalls.length, 1, "POST 已发出");
    releaseGate();
    await tickP;
    const snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.deepEqual(fake.state.cancelCalls, ["pid-1"], "必须用返回的 prompt_id 补发 cancel");
    assert.equal(snap.recent[0].jobId, u.jobId);
    assert.equal(snap.recent[0].status, "canceled");
    assert.equal(snap.recent[0].promptId, "pid-1", "promptId 必须记入 recent 供对账");
    assert.equal(snap.recent[0].errorCode, "canceled_after_submit");
    assert.equal(fake.state.queueRunning.length, 0, "ComfyUI 侧幽灵任务应被取消");
  });
});

// ── 场景 16：外部避让快照字段 ────────────────────────────────────────────────
await test("16) 外部避让快照：waitingExternalMs / waitingPromptIds / stale 标记", async () => {
  await withCtx({}, async ({ q, fake, clock }) => {
    await q.init();
    fake.state.queueRunning.push([1, "external-A", { prompt: {} }, { create_time: 1 }]);
    fake.state.queuePending.push([2, "external-B", { prompt: {} }, { create_time: 2 }]);
    const u = await q.enqueue({ source: "user", label: "wait", apiPrompt: makePrompt() });
    await q.tick();
    let snap = q.snapshot();
    assert.equal(snap.waitingExternal, true);
    assert.equal(snap.waitingExternalMs, 0, "刚被挡住时等待 0ms");
    assert.equal(snap.waitingExternalStale, false);
    assert.deepEqual(snap.waitingPromptIds, ["external-A", "external-B"]);
    clock.advance(10 * 60 * 1000);
    snap = q.snapshot();
    assert.equal(snap.waitingExternalMs, 600000);
    assert.equal(snap.waitingExternalStale, true, "超过 10 分钟打 stale");
    assert.equal(fake.state.promptCalls.length, 0, "外部任务未清空不得提交");
    fake.state.queueRunning = [];
    fake.state.queuePending = [];
    await q.tick();
    snap = q.snapshot();
    assert.equal(snap.waitingExternal, false);
    assert.equal("waitingExternalMs" in snap, false, "不再阻塞时不暴露等待字段");
    assert.equal(snap.running.jobId, u.jobId, "外部清空后正常派发");
  });
});

// ── 场景 17：savedAt 范围校验 ────────────────────────────────────────────────
await test("17) savedAt 范围校验：负值/未来/非数字回退当前时间，合法值保留", async () => {
  const mk = (savedAt) => {
    const dir = mkdtempSync(join(tmpdir(), "pbx-q17-"));
    const stateFile = join(dir, "canvas-queue.json");
    writeFileSync(stateFile, JSON.stringify({ version: 1, jobs: [], recent: [], savedAt }));
    return {
      stateFile,
      done: async () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 已清 */ } },
    };
  };
  for (const bad of [-1, 999999999999999, "abc", null]) {
    const c = mk(bad);
    const clock = makeClock();
    const q = createCanvasQueue({ stateFile: c.stateFile, getComfyUrl: () => "http://x", autoTick: false, now: clock.now, logger: SILENT });
    try {
      await q.init();
      assert.equal(q.snapshot().updatedAt, clock.now(), `savedAt=${String(bad)} 应回退当前时间`);
    } finally {
      await q.dispose();
      await c.done();
    }
  }
  const c = mk(1760000000000);
  const clock = makeClock();
  const q = createCanvasQueue({ stateFile: c.stateFile, getComfyUrl: () => "http://x", autoTick: false, now: clock.now, logger: SILENT });
  try {
    await q.init();
    assert.equal(q.snapshot().updatedAt, 1760000000000, "合法毫秒时间戳原样保留");
  } finally {
    await q.dispose();
    await c.done();
  }
});

// ── 场景 18：version 校验 ────────────────────────────────────────────────────
await test("18) 状态文件 version 不匹配：按空状态启动并覆写为 version 1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pbx-q18-"));
  const stateFile = join(dir, "canvas-queue.json");
  writeFileSync(stateFile, JSON.stringify({
    version: 2,
    jobs: [{ jobId: "old", source: "user", status: "queued", apiPrompt: makePrompt() }],
    recent: [],
    consecutiveAgent: 5,
  }));
  const q = createCanvasQueue({ stateFile, getComfyUrl: () => "http://x", autoTick: false, logger: SILENT });
  try {
    await q.init();
    const snap = q.snapshot();
    assert.equal(snap.pending.length, 0, "version 不匹配不得恢复旧任务");
    assert.equal(snap.fairness.consecutiveAgent, 0);
    const raw = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(raw.version, 1, "初始化应覆写为当前版本");
  } finally {
    await q.dispose();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 已清 */ }
  }
});

// ── 场景 19：恢复 progress 校验 ──────────────────────────────────────────────
await test("19) 恢复 progress：percent clamp 0-100、非数丢弃、doneNodes 过滤", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pbx-q19-"));
  const stateFile = join(dir, "canvas-queue.json");
  writeFileSync(stateFile, JSON.stringify({
    version: 1,
    jobs: [{
      jobId: "job_pg", source: "user", status: "running", promptId: "pg-1",
      apiPrompt: makePrompt(), createdAt: 1, startedAt: 2,
      progress: { state: "running", percent: 150, step: "bad", total: 25, doneNodes: ["1", 2, "3"], nodeId: "6", updatedAt: 3 },
    }],
    recent: [],
    consecutiveAgent: 0,
  }));
  const fake = makeFakeComfy();
  const q = createCanvasQueue({
    stateFile, getComfyUrl: () => "http://x", autoTick: false,
    fetchImpl: fake.fetchImpl, trackerFactory: () => null, now: makeClock().now, logger: SILENT,
  });
  try {
    await q.init();
    const snap = q.snapshot();
    assert.ok(snap.running);
    assert.equal(snap.running.progress.percent, 100, "150 应 clamp 到 100");
    assert.equal("step" in snap.running.progress, false, "非数 step 应丢弃");
    assert.deepEqual(snap.running.progress.doneNodes, ["1", "3"], "非字符串 doneNodes 过滤");
    assert.equal(snap.running.progress.nodeId, "6");
  } finally {
    await q.dispose();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 已清 */ }
  }
});

// ── 场景 20：WS 断线 step/total 补进度 ───────────────────────────────────────
await test("20) WS 断线兜底：percent=0 但 step/total 有效时用采样步数补进度", async () => {
  const trackerFactory = () => ({
    clientId: "cid-step",
    get: () => ({ state: "running", nodeId: "6", percent: 0, step: 3, total: 25, doneNodes: [] }),
    setWorkflow: () => {},
  });
  await withCtx({ trackerFactory }, async ({ q }) => {
    await q.init();
    await q.enqueue({ source: "user", label: "step", apiPrompt: makePrompt() });
    await q.tick();
    const snap = q.snapshot();
    assert.ok(snap.running);
    assert.equal(snap.running.progress.percent, 12, "3/25 → 12%");
    assert.equal(snap.running.progress.step, 3);
    assert.equal(snap.running.progress.nodeId, "6");
  });
});

// ── 场景 21：启动对账首拍找不到、history 延迟出现 ─────────────────────────────
await test("21) 启动对账首拍找不到、第二拍前 history 出现 → done 而非 lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pbx-q21-"));
  const stateFile = join(dir, "canvas-queue.json");
  writeFileSync(stateFile, JSON.stringify({
    version: 1,
    jobs: [{ jobId: "job_late", source: "user", status: "running", promptId: "late-1", apiPrompt: makePrompt(), createdAt: 1, startedAt: 2 }],
    recent: [],
    consecutiveAgent: 0,
  }));
  const fake = makeFakeComfy();
  const q = createCanvasQueue({
    stateFile, getComfyUrl: () => "http://x", autoTick: false,
    fetchImpl: fake.fetchImpl, trackerFactory: () => null, now: makeClock().now, logger: SILENT,
  });
  try {
    await q.init();
    assert.ok(q.snapshot().running, "首拍找不到应保持 running");
    fake.state.history["late-1"] = {
      status: { status_str: "success", messages: [] },
      outputs: { "9": { images: [{ filename: "late.png", subfolder: "", type: "output" }] } },
    };
    await q.tick();
    const snap = q.snapshot();
    assert.equal(snap.running, null);
    assert.equal(snap.recent[0].status, "done");
    assert.equal(snap.recent[0].images[0].filename, "late.png");
  } finally {
    await q.dispose();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 已清 */ }
  }
});

// ── 场景 22：非图片输出（gifs / videos / audio）→ 任务 done，images 空、media 收齐 ──────────
await test("22) 非图片输出（只有 gifs/videos/audio）：done，images 为空，media 收视频+音频", async () => {
  await withCtx({}, async ({ q, fake, clock }) => {
    await q.init();
    const j = await q.enqueue({ source: "user", label: "video-only", apiPrompt: makePrompt() });
    clock.advance(1000);
    await q.tick();
    assert.equal(q.snapshot().running.promptId, "pid-1");

    completeJob(fake, "pid-1", {
      outputs: {
        "12": { gifs: [{ filename: "clip.mp4", subfolder: "video", type: "output", format: "video/h264-mp4" }] },
        "13": { videos: [{ filename: "clip2.webm", subfolder: "", type: "output" }] },
        "14": { audio: [{ filename: "voice.flac", subfolder: "audio", type: "output" }] },
      },
    });
    await q.tick();

    const snap = q.snapshot();
    assert.equal(snap.running, null);
    const rec = snap.recent.find((r) => r.jobId === j.jobId);
    assert.ok(rec, "任务应进入 recent");
    assert.equal(rec.status, "done", "非图片输出不影响任务结算，仍为 done");
    assert.deepEqual(rec.images, [], "视频/音频不进 job.images");
    assert.deepEqual(rec.media, [
      { kind: "video", filename: "clip.mp4", subfolder: "video", type: "output" },
      { kind: "video", filename: "clip2.webm", subfolder: "", type: "output" },
      { kind: "audio", filename: "voice.flac", subfolder: "audio", type: "output" },
    ]);
  });
});

// ── 场景 23：混合输出 → images 只含图片，media 收全部且快照/序列化都带 ──────────────────
await test("23) outputs 同时含 images 与 gifs/videos/audio/3d：images 只含图片，media 收齐并落盘", async () => {
  await withCtx({}, async ({ q, fake, clock, stateFile }) => {
    await q.init();
    const j = await q.enqueue({ source: "user", label: "mixed", apiPrompt: makePrompt() });
    clock.advance(1000);
    await q.tick();
    assert.equal(q.snapshot().running.promptId, "pid-1");

    completeJob(fake, "pid-1", {
      outputs: {
        "9": { images: [{ filename: "frame.png", subfolder: "sub", type: "output" }] },
        "12": { gifs: [{ filename: "anim.mp4", subfolder: "", type: "output" }] },
        "13": { videos: [{ filename: "anim2.webm", subfolder: "", type: "output" }] },
        "14": { audio: [{ filename: "voice.flac", subfolder: "", type: "output" }] },
        "15": {
          "3d": [{ filename: "scene.glb", subfolder: "models", type: "output" }],
          camera_info: { position: [1, 2, 3] },
          model_3d_info: { faces: 10 },
        },
      },
    });
    await q.tick();

    const snap = q.snapshot();
    assert.equal(snap.running, null);
    const rec = snap.recent.find((r) => r.jobId === j.jobId);
    assert.ok(rec, "任务应进入 recent");
    assert.equal(rec.status, "done");
    assert.deepEqual(rec.images, [{ filename: "frame.png", subfolder: "sub", type: "output" }]);
    assert.deepEqual(rec.media, [
      { kind: "image", filename: "frame.png", subfolder: "sub", type: "output" },
      { kind: "video", filename: "anim.mp4", subfolder: "", type: "output" },
      { kind: "video", filename: "anim2.webm", subfolder: "", type: "output" },
      { kind: "audio", filename: "voice.flac", subfolder: "", type: "output" },
      { kind: "model3d", filename: "scene.glb", subfolder: "models", type: "output" },
    ]);
    assert.deepEqual(snap.recent[0].media, rec.media, "快照 recent 带 media");

    // 落盘（serializeJob）同样带 media
    const raw = JSON.parse(await readFile(stateFile, "utf8"));
    const persisted = raw.recent.find((r) => r.jobId === j.jobId);
    assert.ok(persisted, "状态文件 recent 应有该任务");
    assert.deepEqual(persisted.media, rec.media, "状态文件持久化带 media");
  });
});

// ── 场景 24：分类边界（animated / 扩展名 / gifs / audio / 3d / 未知键 / 异常项 / 去重）──
await test("24) 媒体分类边界：animated、扩展名、gifs/audio/3d、未知键、异常项不炸、去重保留更具体 kind", async () => {
  await withCtx({}, async ({ q, fake, clock }) => {
    await q.init();
    const j = await q.enqueue({ source: "user", label: "classify", apiPrompt: makePrompt() });
    clock.advance(1000);
    await q.tick();
    completeJob(fake, "pid-1", {
      outputs: {
        "1": {
          images: [
            { filename: "anim.webp", subfolder: "", type: "output" },
            { filename: "frame.png", subfolder: "", type: "output" },
          ],
          animated: [true, true],
        },
        "2": {
          images: [
            { filename: "anim.mp4", subfolder: "", type: "output" },
            { filename: "still.png", subfolder: "", type: "output" },
            { filename: "still.gif", subfolder: "", type: "output" },
            { filename: "dup.dat", subfolder: "s", type: "output" },
          ],
          animated: [false, false, false, false],
        },
        "3": {
          gifs: [
            { filename: "vhs.mp4", subfolder: "", type: "output", format: "video/h264-mp4" },
            { filename: "anim.gif", subfolder: "", type: "output", format: "image/gif" },
            { filename: "noext", subfolder: "", type: "output", format: "video/h264-mp4" },
          ],
        },
        "4": { audio: [{ filename: "sound.opus", subfolder: "", type: "output" }, { filename: "noext_audio", subfolder: "", type: "output" }] },
        "5": { "3d": [{ filename: "robot.glb", subfolder: "", type: "output" }, { filename: "mesh.ply", subfolder: "", type: "output" }, { filename: "thing.stl", subfolder: "", type: "output" }] },
        "6": { models: [{ filename: "legacy.obj", subfolder: "", type: "output" }] },
        "7": {
          customMedia: [
            { filename: "extra.glb", subfolder: "x", type: "output" },
            { filename: "extra.fbx", subfolder: "", type: "temp" },
            { filename: "extra.bin", subfolder: "" },
            { filename: "no-subfolder.glb" },
          ],
        },
        "8": { videos: [{ filename: "dup.dat", subfolder: "s", type: "output" }] },
        "9": { unknownKey2: [{ filename: "x.unknown", subfolder: "" }] },
        "10": { images: [null, 42, "x", {}, { filename: {} }, { filename: "" }, { filename: "  " }, [1, 2]] },
      },
    });
    await q.tick();
    const rec = q.snapshot().recent.find((r) => r.jobId === j.jobId);
    assert.ok(rec, "任务应进入 recent");
    assert.equal(rec.status, "done");
    const kinds = rec.media.map((m) => m.kind);
    assert.deepEqual(rec.media, [
      { kind: "video", filename: "anim.webp", subfolder: "", type: "output" },
      { kind: "video", filename: "frame.png", subfolder: "", type: "output" },
      { kind: "video", filename: "anim.mp4", subfolder: "", type: "output" },
      { kind: "image", filename: "still.png", subfolder: "", type: "output" },
      { kind: "image", filename: "still.gif", subfolder: "", type: "output" },
      { kind: "video", filename: "dup.dat", subfolder: "s", type: "output" },
      { kind: "video", filename: "vhs.mp4", subfolder: "", type: "output" },
      { kind: "image", filename: "anim.gif", subfolder: "", type: "output" },
      { kind: "video", filename: "noext", subfolder: "", type: "output" },
      { kind: "audio", filename: "sound.opus", subfolder: "", type: "output" },
      { kind: "audio", filename: "noext_audio", subfolder: "", type: "output" },
      { kind: "model3d", filename: "robot.glb", subfolder: "", type: "output" },
      { kind: "model3d", filename: "mesh.ply", subfolder: "", type: "output" },
      { kind: "model3d", filename: "thing.stl", subfolder: "", type: "output" },
      { kind: "model3d", filename: "legacy.obj", subfolder: "", type: "output" },
      { kind: "model3d", filename: "extra.glb", subfolder: "x", type: "output" },
      { kind: "model3d", filename: "extra.fbx", subfolder: "", type: "temp" },
    ]);
    assert.deepEqual(rec.images, [
      { filename: "still.png", subfolder: "", type: "output" },
      { filename: "still.gif", subfolder: "", type: "output" },
      { filename: "anim.gif", subfolder: "", type: "output" },
    ], "job.images 只保留图片类");
    assert.equal(kinds.filter((k) => k === "video").length, 6);
    assert.equal(kinds.filter((k) => k === "audio").length, 2);
    assert.equal(kinds.filter((k) => k === "model3d").length, 6);
  });
});

// ── 场景 25：media 上限与字段校验 ────────────────────────────────────────────────────
await test("25) media 上限与字段校验：最多 64 条、filename 截断 512、对象式 subfolder 丢弃", async () => {
  await withCtx({}, async ({ q, fake }) => {
    await q.init();
    const j = await q.enqueue({ source: "user", label: "limits", apiPrompt: makePrompt() });
    await q.tick();
    const longName = "x".repeat(700) + ".png";
    const many = [];
    for (let i = 0; i < 80; i++) many.push({ filename: `f${i}.png`, subfolder: "", type: "output" });
    completeJob(fake, "pid-1", {
      outputs: {
        "1": {
          images: many,
          audio: [{ filename: "a.flac", subfolder: { bad: true }, type: 123 }],
          "3d": [{ filename: longName, subfolder: "s".repeat(600), type: "output" }],
        },
      },
    });
    await q.tick();
    const rec = q.snapshot().recent.find((r) => r.jobId === j.jobId);
    assert.equal(rec.media.length, 64, "media 最多保留 64 条");
    assert.ok(rec.images.length <= 64, "images 不超过 media 上限");
    // 构造一个只有超长/异常字段的单独任务
    const j2 = await q.enqueue({ source: "user", label: "limits2", apiPrompt: makePrompt() });
    await q.tick();
    const pid = q.snapshot().running.promptId;
    completeJob(fake, pid, {
      outputs: {
        "1": { "3d": [{ filename: longName, subfolder: "s".repeat(600), type: "output" }] },
        "2": { audio: [{ filename: "a.flac", subfolder: { bad: true }, type: 123 }] },
      },
    });
    await q.tick();
    const rec2 = q.snapshot().recent.find((r) => r.jobId === j2.jobId);
    const model = rec2.media.find((m) => m.kind === "model3d");
    assert.equal(model.filename.length, 512, "filename 截断到 512");
    assert.equal(model.subfolder.length, 512, "subfolder 截断到 512");
    const audio = rec2.media.find((m) => m.kind === "audio");
    assert.equal(audio.subfolder, "", "非字符串 subfolder 丢弃");
    assert.equal(audio.type, "output", "非字符串 type 回退 output");
  });
});

// ── 场景 26：快照/序列化/恢复带 media；旧 state（无 media）从 images 推导 ──────────────
await test("26) 重启恢复带 media；旧 state 没有 media 时从 images 自动推导为 image 类", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pbx-cq-"));
  const stateFile = join(dir, "state", "canvas-queue.json");
  const clock = makeClock();
  const fake = makeFakeComfy();
  let cur = null;
  try {
    cur = await newQueue({ stateFile, clock, fake });
    await cur.q.init();
    const j = await cur.q.enqueue({ source: "user", label: "reload-media", apiPrompt: makePrompt() });
    await cur.q.tick();
    completeJob(fake, "pid-1", {
      outputs: {
        "9": { images: [{ filename: "p.png", subfolder: "", type: "output" }] },
        "12": { gifs: [{ filename: "v.mp4", subfolder: "clips", type: "output" }] },
        "13": { audio: [{ filename: "a.flac", subfolder: "", type: "output" }] },
        "14": { "3d": [{ filename: "m.glb", subfolder: "", type: "output" }] },
      },
    });
    await cur.q.tick();
    const before = cur.q.snapshot().recent.find((r) => r.jobId === j.jobId).media;
    assert.deepEqual(before.map((m) => m.kind), ["image", "video", "audio", "model3d"]);
    await cur.cleanup();
    cur = null;

    // 重启：从同一 stateFile 恢复，recent 仍带同样的 media，images 仍只含图片
    cur = await newQueue({ stateFile, clock, fake: makeFakeComfy() });
    await cur.q.init();
    const snap = cur.q.snapshot();
    const rec = snap.recent.find((r) => r.jobId === j.jobId);
    assert.ok(rec, "重启后 recent 应恢复");
    assert.deepEqual(rec.media, before, "恢复后 media 保持一致");
    assert.deepEqual(rec.images, [{ filename: "p.png", subfolder: "", type: "output" }]);
    await cur.cleanup();
    cur = null;

    // 旧 state：只有 images，没有 media 字段
    const oldFile = join(dir, "old-state.json");
    await writeFile(oldFile, JSON.stringify({
      version: 1,
      jobs: [],
      recent: [{
        jobId: "job_old", source: "user", label: "old", status: "done", promptId: "pid-old",
        images: [{ filename: "old.png", subfolder: "sub", type: "output" }],
        createdAt: 1, startedAt: 2, finishedAt: 3,
      }],
      consecutiveAgent: 0,
    }), "utf8");
    cur = await newQueue({ stateFile: oldFile, clock, fake: makeFakeComfy() });
    await cur.q.init();
    const recOld = cur.q.snapshot().recent.find((r) => r.jobId === "job_old");
    assert.deepEqual(recOld.images, [{ filename: "old.png", subfolder: "sub", type: "output" }]);
    assert.deepEqual(recOld.media, [{ kind: "image", filename: "old.png", subfolder: "sub", type: "output" }],
      "旧 state 无 media → 从 images 推导为 image 类");
  } finally {
    if (cur) await cur.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

// ── 汇总 ──────────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
const passed = results.length - failed.length;
console.log(`\n${passed} passed, ${failed.length} failed, ${results.length} total`);
if (failed.length) {
  console.log("FAILED: " + failed.map((r) => r.name).join("; "));
  process.exit(1);
}
console.log("ALL PASS");
process.exit(0);
