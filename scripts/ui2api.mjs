#!/usr/bin/env node
/**
 * ui2api.mjs —— 把 ComfyUI 的 UI 格式工作流转成能 POST /prompt 的 API 格式
 *
 * 为什么需要它：画板只提交 API 格式。UI 格式的工作流在面板里永远是「不能提交」，
 * 不管模型装得多齐。手工在 ComfyUI 里「导出(API)」对带子图的工作流经常导不出来
 * （子图会被拍平但端口映射容易错），所以这里自己做。
 *
 * 转换逻辑**只剩一套**：直接复用 lib/canvas-uiapi.js 的 uiToApi（画布运行/导出 API
 * 也走同一个函数），本脚本只负责 CLI 参数解析、/object_info 获取、写文件与 --verify。
 *
 * 子图机制（实测 MOSS-文生图.json 得出，不是猜的）：
 *   - 顶层节点的 type 是子图 UUID，这个节点是「子图实例」
 *   - 实例的 widgets_values 按子图 inputs 的顺序对齐（名字取自 sg.inputs[].name）
 *   - 子图内部连线里 origin_id === -10 表示「来自子图外部输入」，
 *     origin_slot 是 sg.inputs 的下标；target_id === -20 表示「送到子图输出」
 *   - 所以展开 = 子图内部节点改 id 加前缀 + 把 -10 的源替换成实例上对应的真实源
 *   - 嵌套子图、Reroute/Primitive/mode 2/4 追溯、定义成环防护都在 lib 里统一处理
 *
 * 用法：
 *   node scripts/ui2api.mjs --src <ui.json> --out <api.json>
 *   node scripts/ui2api.mjs --src <ui.json>                 # 只打印，不写文件
 *   node scripts/ui2api.mjs --src <ui.json> --out <api.json> --verify
 *   node scripts/ui2api.mjs --scan                          # 扫 workflowDirs 里所有 UI 格式
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { uiToApi } from "../lib/canvas-uiapi.js";

const args = process.argv.slice(2);
const argOf = (name, dflt = "") => {
  const i = args.indexOf(name);
  return i >= 0 ? String(args[i + 1] ?? "") : dflt;
};
const has = (n) => args.includes(n);

const SRC = argOf("--src");
const OUT = argOf("--out");
const VERIFY = has("--verify");
const SCAN = has("--scan");
const COMFY_URL = argOf("--comfy-url", "http://127.0.0.1:8188");

// ── 校验：把转换结果真的发一次 /prompt，看 ComfyUI 认不认 ──
async function verifyWithComfy(api) {
  try {
    const res = await fetch(`${COMFY_URL}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: api, client_id: `ui2api-${Date.now()}` }),
      signal: AbortSignal.timeout(60000),
    });
    const body = await res.json().catch(() => ({}));
    const ne = body.node_errors || {};
    const err = body.error || null;
    // 立刻撤单，不留测试任务
    if (body.prompt_id) {
      try {
        await fetch(`${COMFY_URL}/queue`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ delete: [body.prompt_id] }),
          signal: AbortSignal.timeout(20000),
        });
      } catch { /* 忽略 */ }
    }
    const ok = !Object.keys(ne).length && !err;
    return { ok, nodeErrors: ne, error: err, promptId: body.prompt_id || "" };
  } catch (e) {
    return { ok: false, nodeErrors: {}, error: { message: `请求失败：${e.message}` } };
  }
}

// ── 主流程 ──
async function main() {
  if (has("--help") || (!SRC && !SCAN)) {
    console.log(`ui2api.mjs —— UI 格式工作流转 API 格式（复用 lib/canvas-uiapi.js 的唯一转换实现）

用法:
  node scripts/ui2api.mjs --src <ui.json> --out <api.json>
  node scripts/ui2api.mjs --src <ui.json>              # 只打印统计，不写文件
  node scripts/ui2api.mjs --src <ui.json> --out <api.json> --verify
  node scripts/ui2api.mjs --scan                       # 列出可转换的 UI 格式工作流

生效配置:
  --src       ${SRC || "(未指定)"}
  --out       ${OUT || "(未指定，不写文件)"}
  --verify    ${VERIFY ? "是" : "否"}
  --comfy-url ${COMFY_URL}
`);
    return;
  }

  let oi = null;
  try {
    const r = await fetch(`${COMFY_URL}/object_info`, { signal: AbortSignal.timeout(20000) });
    if (r.ok) oi = await r.json();
  } catch { /* 没开 ComfyUI 也能转，只是 widget 顺序靠猜 */ }
  if (!oi) {
    console.error("拿不到 /object_info：widget 顺序无法还原，转换结果不可信。请先启动 ComfyUI。");
    process.exit(2);
  }

  if (SCAN) {
    console.log("扫 workflowDirs 下的 UI 格式工作流（靠 nodes 数组 + 无 class_type 判定）：");
    const dirs = [
      "D:\\ComfyUI\\ComfyUI_windows_portable\\ComfyUI\\user\\default\\workflows",
      "D:\\ComfyUI\\ComfyUI_windows_portable\\ComfyUI",
      "D:\\ComfyUI",
      "D:\\vibe-coding\\生图\\工作流库",
      "D:\\ComfyUI\\_moss_setup\\api_workflows",
    ];
    for (const d of dirs) {
      if (!existsSync(d)) continue;
      let names = [];
      try { names = readdirSync(d); } catch { continue; }
      for (const n of names) {
        if (!/\.json$/i.test(n) || n.includes(".bak")) continue;
        const p = join(d, n);
        try {
          const j = JSON.parse(readFileSync(p, "utf8"));
          if (Array.isArray(j.nodes) && !j["1"]) {
            console.log(`  UI  ${p}`);
          }
        } catch { /* 忽略 */ }
      }
    }
    return;
  }

  const raw = JSON.parse(readFileSync(SRC, "utf8"));
  if (!Array.isArray(raw.nodes)) {
    console.error(`${SRC} 不是 UI 格式（没有 nodes 数组）`);
    process.exit(2);
  }

  const { api, warnings } = uiToApi(raw, oi);
  const n = Object.keys(api).length;
  console.log(`转换结果：${n} 个节点`);
  if (warnings.length) {
    console.log(`警告 ${warnings.length} 条：`);
    for (const w of warnings) console.log(`  · ${w}`);
  }

  // 丢掉纯装饰节点后仍为空的输出检查
  const sinks = Object.entries(api).filter(([, v]) => /^(SaveImage|PreviewImage|PreviewAny|SaveAnimatedWEBP)$/.test(v.class_type));
  if (!sinks.length) console.log("⚠️  没有任何输出节点，/prompt 会报 prompt_no_outputs");

  if (OUT) {
    writeFileSync(OUT, JSON.stringify(api, null, 2), "utf8");
    console.log(`已写出：${OUT}`);
  }

  if (VERIFY) {
    const v = await verifyWithComfy(api);
    if (v.ok) {
      console.log(`✅ ComfyUI 接受（prompt_id=${v.promptId || "已撤单"}）`);
    } else {
      console.log("❌ ComfyUI 拒绝：");
      if (v.error) console.log(`   error: ${JSON.stringify(v.error).slice(0, 400)}`);
      for (const [nid, e] of Object.entries(v.nodeErrors)) {
        console.log(`   node ${nid}: ${JSON.stringify(e).slice(0, 300)}`);
      }
      process.exit(1);
    }
  }
}

main().catch((e) => {
  console.error(`失败：${e && e.message}`);
  process.exit(1);
});
