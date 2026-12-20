#!/usr/bin/env node
/**
 * ui2api.mjs —— 把 ComfyUI 的 UI 格式工作流转成能 POST /prompt 的 API 格式
 *
 * 为什么需要它：画板只提交 API 格式。UI 格式的工作流在面板里永远是「不能提交」，
 * 不管模型装得多齐。手工在 ComfyUI 里「导出(API)」对带子图的工作流经常导不出来
 * （子图会被拍平但端口映射容易错），所以这里自己做。
 *
 * 子图机制（实测 MOSS-文生图.json 得出，不是猜的）：
 *   - 顶层节点的 type 是子图 UUID，这个节点是「子图实例」
 *   - 实例的 widgets_values 按子图 inputs 的顺序对齐（名字取自 sg.inputs[].name）
 *   - 子图内部连线里 origin_id === -10 表示「来自子图外部输入」，
 *     origin_slot 是 sg.inputs 的下标；target_id === -20 表示「送到子图输出」
 *   - 所以展开 = 子图内部节点改 id 加前缀 + 把 -10 的源替换成实例上对应的真实源
 *
 * 用法：
 *   node scripts/ui2api.mjs --src <ui.json> --out <api.json>
 *   node scripts/ui2api.mjs --src <ui.json>                 # 只打印，不写文件
 *   node scripts/ui2api.mjs --src <ui.json> --out <api.json> --verify
 *   node scripts/ui2api.mjs --scan                          # 扫 workflowDirs 里所有 UI 格式
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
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

/**
 * 纯 UI 装饰节点：不参与执行，直接丢。
 *
 * ImageCompare 是 A/B 对照预览、Painter 是手绘遮罩画板——它们有必填的
 * UI 状态输入（compare_view / editor_state / last_incoming），这些状态
 * 只存在于浏览器内存里，**根本没法序列化进 API**。留在转换结果里必然
 * 报 required_input_missing，而它们又不产出任何下游要用的东西。
 */
const UI_ONLY = new Set([
  "MarkdownNote", "Note", "Reroute", "PrimitiveNode",
  "ImageCompare", "Painter", "PreviewBridge", "MaskPreview",
  // 注意：PreviewAny 不在此列。它输出 STRING 且会被 CLIPTextEncode 消费，
  // 丢掉会让下游指向不存在的节点（实测报 '18/13'）。它能正常序列化，保留。
]);

/** 这些类型的输入是浏览器内存里的编辑器状态，不可序列化；带这类输入的节点整体丢弃 */
const UI_STATE_INPUTS = new Set(["compare_view", "editor_state", "last_incoming", "bounding_boxes"]);

/** widget 标量类型（这些输入在 UI 里是 widget，值是位置数组的一项） */
const WIDGET_SCALARS = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COLOR"]);
const WIDGET_TYPES = new Set(["BOUNDING_BOXES", "IMAGECOMPARE", "PAINTER", "IMAGEUPLOAD", "AUDIOUPLOAD"]);
const SEED_WIDGETS = new Set(["seed", "noise_seed"]);

const hasType = (oi, t) => Object.prototype.hasOwnProperty.call(oi, t);
const specOf = (oi, type, key) => {
  const n = oi?.[type];
  if (!n) return null;
  return n.input?.required?.[key] || n.input?.optional?.[key] || null;
};
const keysOf = (oi, type, which) => Object.keys(oi?.[type]?.input?.[which] || {});

/**
 * 按 object_info 算出某个节点类型的 widget 顺序。
 * widgets_values 是不带键名的位置数组，必须靠这个才能还原成 {key: value}。
 * `__control_after_generate__` 是 seed 后面的那个前端专属控件，占一个位置但不进 API。
 */
function widgetOrder(oi, type) {
  const out = [];
  for (const key of [...keysOf(oi, type, "required"), ...keysOf(oi, type, "optional")]) {
    const spec = specOf(oi, type, key);
    if (!spec) continue;
    const [t, opt] = spec;
    // UI 展示型只读控件（如 ResolutionSelector.preview / RESOLUTION_PREVIEW）不进 API、不占位
    if (opt && (opt.ratio_widget !== undefined || String(t) === "RESOLUTION_PREVIEW")) continue;
    if (opt && opt.forceInput === true) continue;
    // AUTOGROW 是一组连线口，不是 widget
    if (String(t).includes("AUTOGROW")) continue;
    const isWidget =
      Array.isArray(t) || WIDGET_SCALARS.has(t) || WIDGET_TYPES.has(t) ||
      String(t) === "COMBO" || String(t).startsWith("COMFY_") ||
      Boolean(opt && (opt.socketless || opt.widgetType));
    if (!isWidget) continue;
    out.push(key);
    if (SEED_WIDGETS.has(key)) out.push("__control_after_generate__");
  }
  return out;
}

/**
 * 取一个节点的 widget 输入值（位置数组优先，动态组合节点回退 named）。
 * 与 lib/canvas-uiapi.js 的 widgetInputsOf 保持同一判据：
 * ComfyUI 前端只认 widgets_values 位置数组；named 只在动态组合节点或位置缺键时兜底。
 */
function widgetInputsOf(n, type, oi) {
  const out = {};
  const wv = n.widgets_values;
  const named = n.widgets_values_named;
  const hasNamed = named && typeof named === "object" && !Array.isArray(named);
  const hasTypeInfo = hasType(oi, type);
  const order = hasTypeInfo ? widgetOrder(oi, type) : null;
  const dynamicCombo = hasTypeInfo && [...keysOf(oi, type, "required"), ...keysOf(oi, type, "optional")]
    .some((key) => {
      const spec = specOf(oi, type, key);
      return Boolean(spec && String(spec[0] || "").includes("DYNAMICCOMBO"));
    });
  if (hasNamed && (dynamicCombo || !order || !Array.isArray(wv))) {
    for (const [k, v] of Object.entries(named)) out[k] = v;
    return out;
  }
  if (order && Array.isArray(wv)) {
    order.forEach((key, i) => {
      if (key === "__control_after_generate__") return;
      if (i < wv.length) out[key] = wv[i];
    });
    if (hasNamed) for (const [k, v] of Object.entries(named)) if (!(k in out)) out[k] = v;
    return out;
  }
  if (hasNamed) {
    for (const [k, v] of Object.entries(named)) out[k] = v;
    return out;
  }
  if (wv !== undefined && wv !== null && !Array.isArray(wv)) {
    const only = (n.inputs || []).filter((x) => x.widget);
    if (only.length === 1) out[only[0].name] = wv;
  }
  return out;
}

/**
 * 核心转换。
 * @returns {{api: object, warnings: string[]}}
 */
function uiToApi(ui, oi) {
  const warnings = [];
  const defs = new Map();
  for (const sg of ui?.definitions?.subgraphs || []) defs.set(String(sg.id), sg);
  const subgraphIds = new Set(defs.keys());

  const api = {};

  /** 把一层的 links 建成 linkId → {from, slot} */
  const linkMapOf = (links) => {
    const m = new Map();
    for (const l of links || []) {
      if (Array.isArray(l)) m.set(l[0], { from: String(l[1]), slot: l[2] });
      else if (l && typeof l === "object") m.set(l.id, { from: String(l.origin_id), slot: l.origin_slot });
    }
    return m;
  };

  /**
   * 展开一层节点。
   * @param list     该层 nodes
   * @param links    该层 links
   * @param prefix   新 id 前缀（子图内部用 "<实例id>/"）
   * @param portMap  子图外部输入映射：{外部输入下标: [真实节点id, slot]}
   * @param outerOut 子图输出收集器：{输出下标: [内部节点id, slot]}
   */
  const expand = (list, links, prefix, portMap, outerOut) => {
    const linkById = linkMapOf(links);

    /**
     * 收集本层的 PrimitiveNode：它只提供字面量，不产出节点。
     * 丢了它会让下游指向不存在的节点（实测报 '18/13'、'25'）。
     * 所以先建 id → 值 的映射，解析连线时直接替换成字面量。
     */
    const primitives = new Map();
    for (const n of list || []) {
      if (String(n.type || "") !== "PrimitiveNode") continue;
      const wv = n.widgets_values;
      const v = Array.isArray(wv) ? wv[0] : wv;
      if (v !== undefined) primitives.set(String(n.id), v);
    }

    for (const n of list || []) {
      const type = String(n.type || "");
      if (!type) continue;
      if (UI_ONLY.has(type)) continue;
      // 带不可序列化编辑器状态的节点：整体丢弃（如 BOUNDING_BOXES 编辑器）
      {
        const reqKeys = hasType(oi, type) ? keysOf(oi, type, "required") : [];
        if (reqKeys.some((k) => UI_STATE_INPUTS.has(k))) {
          warnings.push(`跳过 ${prefix}${n.id}（${type}）：必填输入是浏览器内存里的编辑器状态，无法序列化`);
          continue;
        }
      }
      if (n.mode === 2 || n.mode === 4) { // muted / bypassed
        warnings.push(`跳过 ${prefix}${n.id}（${type}，mode=${n.mode} 已静音/旁路）`);
        continue;
      }

      // 子图实例：展开成内部节点
      if (subgraphIds.has(type)) {
        const sg = defs.get(type);
        const id = prefix + String(n.id);

        // 实例上的 widget 值按 sg.inputs 顺序对齐
        const instInputs = {};
        const names = (sg.inputs || []).map((x) => x?.name).filter(Boolean);
        const wv = n.widgets_values;
        if (Array.isArray(wv)) names.forEach((nm, i) => { if (i < wv.length) instInputs[i] = wv[i]; });

        // 实例的连线口：从外层接到子图里的，优先级高于 widget 值
        // 节点 18 的 inputs 里，name 与 sg.inputs[].name 一一对应
        const nameToIdx = new Map();
        names.forEach((nm, i) => nameToIdx.set(nm, i));
        for (const inp of n.inputs || []) {
          if (inp.link == null) continue;
          const idx = nameToIdx.get(inp.name);
          if (idx === undefined) continue;
          const l = linkById.get(inp.link);
          if (!l) continue;
          // l.from 可能是 -10（外层也是子图输入），交给上层 portMap 解析
          instInputs[idx] = { __link: l };
        }

        // 建这一层的 portMap：子图输入下标 → 真实来源
        const innerPort = {};
        for (const [idx, v] of Object.entries(instInputs)) {
          if (v && typeof v === "object" && v.__link) {
            const l = v.__link;
            if (l.from === "-10") {
              // 外层也是子图输入，递归解析
              const outer = portMap?.[l.slot];
              if (outer) innerPort[idx] = outer;
              else warnings.push(`子图 ${id} 的输入 ${names[idx]} 悬空（外层 -10/${l.slot} 无来源）`);
            } else {
              innerPort[idx] = [`${l.from}`, l.slot];
            }
          } else if (v !== undefined) {
            // 是字面量，不能当连线源。内部节点拿不到它时用节点上的默认值兜底。
            innerPort[idx] = { __literal: v, name: names[idx] };
          }
        }

        const innerOut = {};
        expand(sg.nodes, sg.links, `${id}/`, innerPort, innerOut);

        // 子图输出 → 外部引用映射：外层用 [实例id, 输出下标] 引用，
        // 展开后要改指到内部真实节点
        for (const [outIdx, ref] of Object.entries(innerOut)) {
          if (outerOut) outerOut[`${id}::${outIdx}`] = ref;
        }
        // 记下「实例id → 各输出对应的内部节点」，供外层连线重写
        for (const o of sg.outputs || []) {
          const idx = (sg.outputs || []).indexOf(o);
          const linkId = (o.linkIds || [])[0];
          if (linkId == null) continue;
          // 找 target_id === -20 且 id === linkId 的 link
          const l = (sg.links || []).find((x) => (x.id ?? x[0]) === linkId);
          if (!l) continue;
          const from = String(l.origin_id ?? l[1]);
          const slot = l.origin_slot ?? l[2];
          subgraphOut.set(`${id}::${idx}`, [`${id}/${from}`, slot]);
        }
        continue;
      }

      // 普通节点
      const id = prefix + String(n.id);
      const inputs = widgetInputsOf(n, type, oi);

      // 连线口覆盖 widget 值
      for (const inp of n.inputs || []) {
        if (inp.link == null) continue;
        const l = linkById.get(inp.link);
        if (!l) continue;
        if (l.from === "-10") {
          // 子图输入：用 portMap 解析
          const src = portMap?.[l.slot];
          if (src && src.__literal !== undefined) {
            // 字面量直接写值
            inputs[inp.name] = src.__literal;
          } else if (src) {
            inputs[inp.name] = src;
          } else {
            // 外层没给值：这个输入口就是没接。
            // 可选输入直接不写（ComfyUI 用默认值），必填才报警。
            const spec = specOf(oi, type, inp.name);
            const isOptional = !keysOf(oi, type, "required").includes(inp.name);
            if (!isOptional && spec) {
              warnings.push(`节点 ${id}.${inp.name} 是必填但外层没给值`);
            }
            delete inputs[inp.name];
          }
        } else if (l.from === "-20") {
          warnings.push(`节点 ${id}.${inp.name} 的源是子图输出 -20，方向不对，跳过`);
        } else if (primitives.has(String(l.from))) {
          // 源是 PrimitiveNode：它只提供字面量，直接把值写进输入
          inputs[inp.name] = primitives.get(String(l.from));
        } else {
          inputs[inp.name] = [`${prefix}${l.from}`, l.slot];
        }
      }

      api[id] = { class_type: type, inputs };
    }
  };

  // 子图输出映射：`<实例id>::<输出下标>` → [内部真实节点id, slot]
  const subgraphOut = new Map();
  expand(ui.nodes, ui.links, "", null, null);

  // 外层对子图输出的引用要改指内部节点
  for (const [nid, node] of Object.entries(api)) {
    for (const [k, v] of Object.entries(node.inputs || {})) {
      if (!Array.isArray(v) || v.length !== 2) continue;
      const key = `${v[0]}::${v[1]}`;
      if (subgraphOut.has(key)) {
        const [realId, realSlot] = subgraphOut.get(key);
        node.inputs[k] = [realId, realSlot];
      }
    }
  }

  return { api, warnings, subgraphOut };
}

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
    console.log(`ui2api.mjs —— UI 格式工作流转 API 格式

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
