/**
 * canvas-uiapi.js —— ComfyUI UI 格式工作流 → API 格式（纯函数，无副作用）
 *
 * 改编自本仓库 scripts/ui2api.mjs 的 uiToApi / widgetOrder（原脚本带 CLI 顶层副作用，
 * 不能直接 import，所以这里把转换逻辑单独抽成库）。scripts/ui2api.mjs 现在直接 import 本文件，
 * 不再维护第二套转换逻辑。语义：
 *   - 子图（definitions.subgraphs）展开：实例 id 作前缀，-10 外部输入按 portMap 解析，
 *     -20 子图输出经 subgraphOut 改指到内部真实节点（支持多层嵌套）；
 *     嵌套实例的输入来源补齐当前层前缀；子图输出源与普通节点输入一样经 resolveOrigin
 *     追溯 Reroute / Primitive 字面量 / mode 2 / mode 4 / 嵌套实例输出；
 *     definitions 引用成环（A→B→A 或自引用）时记 warning 并跳过该实例；
 *   - UI_ONLY 节点（Note / MarkdownNote / PreviewBridge / MaskPreview / ImageCompare / Painter …）跳过；
 *     其中 Reroute 只当一根导线：下游引用沿它唯一有连线的输入口向上追溯真实来源（支持多级链与环保护）；
 *   - mode 2（muted 静音）节点跳过并记 warning；下游指向它的输入口直接断开（不进 api）并记 warning；
 *   - mode 4（bypassed 旁路）节点跳过并记 warning；下游引用按被引用的输出口类型，在它的输入口里
 *     找同类型且已连线的输入透传并继续向上追溯（找不到同类输入则取第一个已连线的输入）；
 *     没有输入可透传时断开并记 warning；子图实例自身 mode 2/4 同样按此语义处理；
 *   - 必填输入是浏览器内存编辑器状态（UI_STATE_INPUTS）的节点整体丢弃并记 warning；
 *     下游指向被丢弃节点、其它 UI-only 节点、不存在/无类型节点时同样断开并记 warning，不再留悬空引用；
 *     断开时按 object_info 区分：可选输入提示「可选输入已断开」（ComfyUI 用默认值），
 *     必填或查不到信息提示「必填输入断开，请检查」；
 *   - widget 取值：ComfyUI 前端只认位置数组 widgets_values，所以普通节点按
 *     object_info 的 widgetOrder 对齐 widgets_values（跳过 seed 后面的
 *     `__control_after_generate__` 占位），只有位置数组缺的键才用
 *     widgets_values_named 补；但 COMFY_DYNAMICCOMBO_V3 这类「一个 widget 展开成
 *     多个子键」的节点位置对齐不可靠，仍以 widgets_values_named 为准；
 *     （2026-12-20：旧实现一律 named 优先，MOSS-文生图-扁平版 UI 件的 named 与
 *     位置数组冲突，转出的 API 把 50 步/3.0/euler 写成了 25 步/2.5/er_sde）；
 *   - PrimitiveNode 的字面量直接写进下游输入，不产出节点（经 Reroute / 旁路透传后仍按字面量落位）；
 *   - 子图输出来源是 PrimitiveNode 字面量时同样直接内联进下游输入（不额外造常量节点）；
 *     输出来源被静音/旁路无输入/循环引用等不可用时，断开下游输入并告警。
 *   - links 支持对象形式与数组形式；节点 id / origin_id 数字或字符串都统一转 String。
 *
 * 与 scripts/ui2api.mjs 的唯一区别：没有 `process.argv` / `fetch` / `process.exit`
 * 等顶层副作用；`ui` 或 `oi` 缺失时降级为空图 / 空 object_info，不抛错。
 *
 * 导出：uiToApi(ui, oi) → { api, warnings, subgraphOut }
 *       subgraphOut 的值：`[真实节点id, slot]` 表示连线引用；`{__literal:值}` 表示
 *       子图输出来自 PrimitiveNode 字面量；`{__break:原因}` 表示输出来源不可用。
 *       widgetOrder(oi, type) → string[]
 *       UI_ONLY（Set）
 */

/** 纯 UI 装饰节点：不参与执行，直接丢。 */
export const UI_ONLY = new Set([
  "MarkdownNote", "Note", "Reroute", "PrimitiveNode",
  "ImageCompare", "Painter", "PreviewBridge", "MaskPreview",
  // 注意：PreviewAny 不在此列。它输出 STRING 且会被 CLIPTextEncode 消费，
  // 丢掉会让下游指向不存在的节点（实测报 '18/13'）。它能正常序列化，保留。
]);

/** 这些类型的输入是浏览器内存里的编辑器状态，不可序列化；带这类输入的节点整体丢弃。 */
export const UI_STATE_INPUTS = new Set(["compare_view", "editor_state", "last_incoming", "bounding_boxes"]);

/** widget 标量类型（这些输入在 UI 里是 widget，值是位置数组的一项）。 */
const WIDGET_SCALARS = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COLOR"]);
const WIDGET_TYPES = new Set(["BOUNDING_BOXES", "IMAGECOMPARE", "PAINTER", "IMAGEUPLOAD", "AUDIOUPLOAD"]);
const SEED_WIDGETS = new Set(["seed", "noise_seed"]);

const asInfo = (oi) => (oi && typeof oi === "object" ? oi : {});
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
export function widgetOrder(oi, type) {
  const info = asInfo(oi);
  const out = [];
  for (const key of [...keysOf(info, type, "required"), ...keysOf(info, type, "optional")]) {
    const spec = specOf(info, type, key);
    if (!spec) continue;
    const [t, opt] = spec;
    // UI 展示型只读控件（如 ResolutionSelector.preview / RESOLUTION_PREVIEW，
    // 带 ratio_widget 描述它由哪些真实控件算出来）：只画在界面上，不进 API prompt，
    // 也不占 widgets_values 位置。2026-12-20 实测：把它当普通 widget 会让
    // API→UI→API 回转凭空多出 preview=""。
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
 *
 * 判据与 lib/scan-workflows.js 的 widgetsOf / scripts/build-workflow-meta.mjs 一致：
 * ComfyUI 前端按 widgets_values 的位置顺序还原控件，widgets_values_named 只是便利视图，
 * 两者冲突时以位置数组为准。只有 COMFY_DYNAMICCOMBO_V3 这类「一个 widget 展开成
 * 多个子键」的节点按位置对齐会错位（如 TextGenerate 的 0.95 被写给 mtp），继续用 named。
 *
 * @param {object} n     UI 节点
 * @param {string} type  节点 class_type
 * @param {object} oi    object_info（缺失时退回 named / 单值兜底）
 * @returns {object} 输入键值表（不含连线口；连线由调用方随后覆盖）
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
  // 动态组合节点 / 没有可用的位置顺序 / 没有位置数组：named 为准
  if (hasNamed && (dynamicCombo || !order || !Array.isArray(wv))) {
    for (const [k, v] of Object.entries(named)) out[k] = v;
    return out;
  }
  if (order && Array.isArray(wv)) {
    order.forEach((key, i) => {
      if (key === "__control_after_generate__") return;
      if (i < wv.length) out[key] = wv[i];
    });
    // 位置数组没覆盖到的键，用 named 补齐（不覆盖位置数组的值）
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
 * @param {object} ui  ComfyUI UI 格式工作流（nodes/links/definitions）
 * @param {object} [oi] /object_info 结果；缺失时凭 widgets_values_named 仍可转普通节点
 * @returns {{api: object, warnings: string[], subgraphOut: Map<string, [string, number]|{__literal:any}|{__break:string}>}}
 */
export function uiToApi(ui, oi) {
  const info = asInfo(oi);
  const warnings = [];
  const defs = new Map();
  for (const sg of ui?.definitions?.subgraphs || []) if (sg && sg.id != null) defs.set(String(sg.id), sg);
  const subgraphIds = new Set(defs.keys());

  const api = {};
  // 子图输出映射：`<实例id>::<输出下标>` →
  //   [内部真实节点id, slot] | {__literal:值} | {__break:原因}
  const subgraphOut = new Map();
  // 已展开（含因循环引用被跳过）的子图实例 id：用于发现「指向实例却不存在的输出映射」
  const instanceIds = new Set();
  // 当前递归展开路径上的子图定义 id（防 A→B→A / 自引用无限递归）
  const expandStack = [];

  /** 解析一层的 links（对象/数组两种形式都兼容）→ { byId, all } */
  const parseLinks = (links) => {
    const m = new Map();
    const all = [];
    for (const l of links || []) {
      let id, from, slot, to, toSlot, type;
      if (Array.isArray(l)) {
        id = l[0]; from = l[1]; slot = l[2]; to = l[3]; toSlot = l[4]; type = l[5];
      } else if (l && typeof l === "object") {
        id = l.id; from = l.origin_id; slot = l.origin_slot; to = l.target_id; toSlot = l.target_slot; type = l.type;
      } else {
        continue;
      }
      if (id === undefined || id === null) continue;
      if (from === undefined || from === null) continue;
      const item = {
        id,
        from: String(from),
        slot: Number.isFinite(Number(slot)) ? Number(slot) : 0,
        to: to === undefined || to === null ? "" : String(to),
        toSlot: Number.isFinite(Number(toSlot)) ? Number(toSlot) : 0,
        type: type || "*",
      };
      m.set(String(id), item);
      all.push(item);
    }
    return { byId: m, all };
  };

  /** 断开一个输入口时，按 object_info 区分可选/必填给出中文告警。 */
  const pushDisconnectWarning = (nodeId, nodeType, inputName, reason) => {
    const optKeys = hasType(info, nodeType) ? keysOf(info, nodeType, "optional") : [];
    if (optKeys.includes(inputName)) {
      warnings.push(`节点 ${nodeId}.${inputName} 的来源不可用（${reason}），可选输入已断开（ComfyUI 将使用默认值）`);
    } else {
      warnings.push(`节点 ${nodeId}.${inputName} 的来源不可用（${reason}），必填输入断开，请检查工作流`);
    }
  };

  /** 建一层（顶层或某个子图实例内部）的连线/node 索引与来源追溯器。 */
  const makeLayer = (list, links, prefix, portMap) => {
    const parsed = parseLinks(links);
    const linkById = parsed.byId;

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

    // 本层节点索引与「是否被整体丢弃」判据：解析连线来源时要用它判断来源会不会进入 api。
    const layerNodes = list || [];
    const nodeById = new Map();
    for (const n of layerNodes) nodeById.set(String(n.id), n);
    const isUiStateDropped = (t) =>
      hasType(info, t) && keysOf(info, t, "required").some((k) => UI_STATE_INPUTS.has(k));

    /**
     * 沿连线来源向上追溯，返回真正会进入 api 的来源，或字面量，或断开原因。
     * - Reroute：只是一根导线，沿它唯一有 link 的输入口继续向上；
     * - mode 2（静音）：来源不可用，break（调用方断开该输入并告警）；
     * - mode 4（旁路）：按被引用输出口的类型，在它的连线输入里找同类型输入透传，
     *   找不到同类就取第一个有 link 的输入，继续向上追溯；
     * - PrimitiveNode：返回字面量；
     * - 其它被丢弃节点（UI_ONLY / UI_STATE_INPUTS / 无类型 / 不存在）：break。
     * @param {string|number} fromRaw 本层 links 里的 origin_id
     * @param {number} slot 被引用的输出口下标
     * @param {Set<string>} seen 已访问的「来源节点:输出口」，用于环保护
     * @returns {{kind:"ref", value:[string, number]} | {kind:"literal", value:any}
     *          | {kind:"link10", slot:number} | {kind:"link20"}
     *          | {kind:"break", reason:string}}
     */
    const resolveOrigin = (fromRaw, slot, seen) => {
      const from = String(fromRaw);
      if (from === "-10") return { kind: "link10", slot };
      if (from === "-20") return { kind: "link20" };
      const visitKey = `${from}:${slot}`;
      if (seen.has(visitKey)) return { kind: "break", reason: `连线成环（来源节点 ${from} 循环引用）` };
      seen.add(visitKey);
      const origin = nodeById.get(from);
      if (!origin) return { kind: "break", reason: `来源节点 ${from} 不存在` };
      const otype = String(origin.type || "");
      if (!otype) return { kind: "break", reason: `来源节点 ${from} 缺少类型` };
      if (otype === "PrimitiveNode") {
        if (origin.mode === 2) return { kind: "break", reason: `来源节点 ${from}（PrimitiveNode）已静音（mode=2）` };
        if (primitives.has(from)) return { kind: "literal", value: primitives.get(from) };
        return { kind: "break", reason: `PrimitiveNode ${from} 没有字面量` };
      }
      if (otype === "Reroute") {
        if (origin.mode === 2) return { kind: "break", reason: `来源节点 ${from}（Reroute）已静音（mode=2）` };
        const in0 = (origin.inputs || []).find((x) => x && x.link != null);
        if (!in0) return { kind: "break", reason: `Reroute ${from} 没有输入` };
        const l = linkById.get(String(in0.link));
        if (!l) return { kind: "break", reason: `Reroute ${from} 的输入连线不存在` };
        return resolveOrigin(l.from, l.slot, seen);
      }
      if (UI_ONLY.has(otype)) {
        return { kind: "break", reason: `来源节点 ${from}（${otype}）是纯 UI 节点，未进入 api` };
      }
      if (isUiStateDropped(otype)) {
        return { kind: "break", reason: `来源节点 ${from}（${otype}）必填输入是编辑器状态，已被丢弃` };
      }
      if (origin.mode === 2) {
        return {
          kind: "break",
          reason: `${subgraphIds.has(otype) ? "子图实例" : "来源节点"} ${from}（${otype}）已静音（mode=2）`,
        };
      }
      if (origin.mode === 4) {
        // 旁路：按被引用的输出口类型，在它已连线的输入里找同类输入透传
        const outType = origin.outputs?.[slot]?.type;
        const linked = (origin.inputs || []).filter((x) => x && x.link != null);
        const pick = (outType != null ? linked.find((x) => x.type === outType) : undefined) || linked[0];
        if (!pick) {
          return {
            kind: "break",
            reason: `被旁路${subgraphIds.has(otype) ? "子图实例" : "节点"} ${from}（${otype}）没有可透传的输入`,
          };
        }
        const l = linkById.get(String(pick.link));
        if (!l) {
          return {
            kind: "break",
            reason: `被旁路${subgraphIds.has(otype) ? "子图实例" : "节点"} ${from}（${otype}）的透传输入连线不存在`,
          };
        }
        return resolveOrigin(l.from, l.slot, seen);
      }
      // 普通节点 / 子图实例：照常引用。子图实例仍用实例 id + slot，
      // 末尾统一由 subgraphOut 改写（嵌套实例也覆盖）。
      return { kind: "ref", value: [`${prefix}${from}`, slot] };
    };

    return {
      list: layerNodes,
      prefix,
      portMap,
      linkById,
      rawLinks: parsed.all,
      nodeById,
      primitives,
      isUiStateDropped,
      resolveOrigin,
    };
  };

  /**
   * 展开一层节点。
   * @param ctx      makeLayer() 建的层上下文
   * @param outerOut 兼容旧签名的输出收集器（可空）
   */
  const expandLayer = (ctx, outerOut) => {
    const { list, prefix, portMap, linkById, isUiStateDropped, resolveOrigin } = ctx;
    for (const n of list || []) {
      const type = String(n.type || "");
      if (!type) continue;
      if (UI_ONLY.has(type)) continue;
      // 带不可序列化编辑器状态的节点：整体丢弃（如 BOUNDING_BOXES 编辑器）
      if (isUiStateDropped(type)) {
        warnings.push(`跳过 ${prefix}${n.id}（${type}）：必填输入是浏览器内存里的编辑器状态，无法序列化`);
        continue;
      }
      if (n.mode === 2 || n.mode === 4) { // muted / bypassed
        if (subgraphIds.has(type)) {
          warnings.push(
            `跳过子图实例 ${prefix}${n.id}（${type}，mode=${n.mode}）：` +
              (n.mode === 2 ? "已静音，下游引用将断开" : "已旁路，输出按同类型输入透传"),
          );
        } else {
          warnings.push(`跳过 ${prefix}${n.id}（${type}，mode=${n.mode} 已静音/旁路）`);
        }
        continue;
      }

      // 子图实例：展开成内部节点
      if (subgraphIds.has(type)) {
        const sg = defs.get(type);
        const id = prefix + String(n.id);
        instanceIds.add(id);

        // 定义递归防环：父路径里已经有同一个子图定义 → 记 warning 并安全跳过
        if (expandStack.includes(type)) {
          const chain = [...expandStack, type].join(" → ");
          const reason = `子图定义循环引用（${chain}）`;
          warnings.push(`跳过子图实例 ${id}（${type}）：${reason}`);
          const outN = Math.max(
            Array.isArray(sg.outputs) ? sg.outputs.length : 0,
            ...(sg.links || []).map((l) => {
              if (Array.isArray(l)) return String(l[3]) === "-20" ? Number(l[4]) + 1 : 0;
              if (l && typeof l === "object") return String(l.target_id) === "-20" ? Number(l.target_slot) + 1 : 0;
              return 0;
            }),
            0,
          );
          for (let outIdx = 0; outIdx < outN; outIdx++) {
            subgraphOut.set(`${id}::${outIdx}`, { __break: `${reason}，实例 ${id} 已跳过` });
          }
          continue;
        }

        // 实例上的 widget 值按 sg.inputs 顺序对齐；named 也兼容（键是输入名）
        const sgInputs = Array.isArray(sg.inputs) ? sg.inputs : [];
        const names = sgInputs.map((x, i) => (x && x.name ? String(x.name) : `input_${i}`));
        const nameToIdx = new Map();
        names.forEach((nm, i) => { if (!nameToIdx.has(nm)) nameToIdx.set(nm, i); });
        const instInputs = {};
        const wv = n.widgets_values;
        if (Array.isArray(wv)) names.forEach((nm, i) => { if (i < wv.length) instInputs[i] = wv[i]; });
        else if (wv !== undefined && wv !== null && names.length === 1) instInputs[0] = wv;
        const namedInst = n.widgets_values_named;
        if (namedInst && typeof namedInst === "object" && !Array.isArray(namedInst)) {
          for (const [k, v] of Object.entries(namedInst)) {
            const idx = nameToIdx.get(k);
            if (idx !== undefined) instInputs[idx] = v;
          }
        }

        // 实例的连线口：从外层接到子图里的，优先级高于 widget 值
        // 节点 18 的 inputs 里，name 与 sg.inputs[].name 一一对应
        const instInputList = Array.isArray(n.inputs) ? n.inputs : [];
        instInputList.forEach((inp, inpPos) => {
          if (!inp || inp.link == null) return;
          let idx = nameToIdx.get(inp.name);
          // 名字对不上时按实例输入口顺序兜底（ComfyUI 的实例 inputs 顺序通常与 sg.inputs 一致）
          if (idx === undefined && inpPos < names.length) idx = inpPos;
          if (idx === undefined) return;
          const l = linkById.get(String(inp.link));
          if (!l) {
            instInputs[idx] = { __linkMissing: inp.link };
            return;
          }
          // l.from 可能是 -10（外层也是子图输入），交给上层 portMap 解析
          instInputs[idx] = { __link: l };
        });

        // 建这一层的 portMap：子图输入下标 → 真实来源
        const innerPort = {};
        for (const [idx, v] of Object.entries(instInputs)) {
          const idxNum = Number(idx);
          if (v && typeof v === "object" && v.__link) {
            const l = v.__link;
            // 外层内普通节点/兄弟子图实例的引用必须带当前层 prefix；
            // 同时追溯 Reroute / Primitive / mode 2/4（含旁路透传）。
            const src = resolveOrigin(l.from, l.slot, new Set());
            if (src.kind === "ref") {
              innerPort[idxNum] = src.value;
            } else if (src.kind === "literal") {
              innerPort[idxNum] = { __literal: src.value, name: names[idxNum] };
            } else if (src.kind === "link10") {
              // 外层也是子图输入：沿上层 portMap 透传（支持多层、字面量与断开原因）
              const outer = portMap ? portMap[src.slot] : undefined;
              if (outer !== undefined) innerPort[idxNum] = outer;
              else {
                innerPort[idxNum] = { __break: `外层 -10/${src.slot} 无来源` };
                warnings.push(`子图 ${id} 的输入 ${names[idxNum]} 悬空（外层 -10/${src.slot} 无来源）`);
              }
            } else if (src.kind === "link20") {
              innerPort[idxNum] = { __break: "来源是子图输出 -20，方向不对" };
            } else {
              innerPort[idxNum] = { __break: src.reason };
            }
          } else if (v && typeof v === "object" && v.__linkMissing !== undefined) {
            innerPort[idxNum] = { __break: `引用的连线 ${v.__linkMissing} 不存在` };
          } else if (v !== undefined) {
            // 是字面量，不能当连线源。内部节点拿不到它时用节点上的默认值兜底。
            innerPort[idxNum] = { __literal: v, name: names[idxNum] };
          }
        }

        const innerCtx = makeLayer(sg.nodes || [], sg.links || [], `${id}/`, innerPort);
        expandStack.push(type);
        try {
          expandLayer(innerCtx, outerOut);
        } finally {
          expandStack.pop();
        }

        // 子图输出 → 外部引用映射：外层用 [实例id, 输出下标] 引用，
        // 展开后要改指到内部真实节点。源必须像普通节点输入一样经 resolveOrigin：
        // Reroute / Primitive 字面量 / mode 2 / mode 4 / 嵌套实例输出都要追溯。
        const outSrc = new Map();
        for (const l of innerCtx.rawLinks) {
          if (l.to !== "-20") continue;
          if (!outSrc.has(l.toSlot)) outSrc.set(l.toSlot, l);
        }
        let outCount = Array.isArray(sg.outputs) ? sg.outputs.length : 0;
        for (const idx of outSrc.keys()) if (idx >= outCount) outCount = idx + 1;
        for (let outIdx = 0; outIdx < outCount; outIdx++) {
          const l = outSrc.get(outIdx);
          let entry;
          if (!l) {
            entry = { __break: `子图 ${type} 的输出 ${outIdx} 没有内部连线` };
          } else {
            const src = innerCtx.resolveOrigin(l.from, l.slot, new Set());
            if (src.kind === "ref") {
              entry = src.value;
            } else if (src.kind === "literal") {
              entry = { __literal: src.value };
            } else if (src.kind === "link10") {
              const outer = innerPort[src.slot];
              if (outer !== undefined) entry = outer;
              else entry = { __break: `外层 -10/${src.slot} 无来源` };
            } else if (src.kind === "link20") {
              entry = { __break: "子图输出直接引用了 -20，方向不对" };
            } else {
              entry = { __break: src.reason };
            }
          }
          subgraphOut.set(`${id}::${outIdx}`, entry);
          if (outerOut) outerOut[`${id}::${outIdx}`] = entry;
        }
        continue;
      }

      // 普通节点
      const id = prefix + String(n.id);
      const inputs = widgetInputsOf(n, type, info);

      // 连线口覆盖 widget 值
      for (const inp of n.inputs || []) {
        if (inp.link == null) continue;
        const l = linkById.get(String(inp.link));
        if (!l) continue;
        const src = resolveOrigin(l.from, l.slot, new Set());
        if (src.kind === "literal") {
          // 源是 PrimitiveNode（或经 Reroute / 旁路透传到的字面量）
          inputs[inp.name] = src.value;
        } else if (src.kind === "ref") {
          inputs[inp.name] = src.value;
        } else if (src.kind === "link10") {
          // 子图输入：用 portMap 解析（Reroute 透传后也会落到这里）
          const src10 = portMap?.[src.slot];
          if (src10 && src10.__literal !== undefined) {
            // 字面量直接写值
            inputs[inp.name] = src10.__literal;
          } else if (src10 && src10.__break !== undefined) {
            delete inputs[inp.name];
            pushDisconnectWarning(id, type, inp.name, src10.__break);
          } else if (src10) {
            inputs[inp.name] = src10;
          } else {
            // 外层没给值：这个输入口就是没接。
            // 可选输入直接不写（ComfyUI 用默认值），必填才报警。
            const spec = specOf(info, type, inp.name);
            const isOptional = !keysOf(info, type, "required").includes(inp.name);
            if (!isOptional && spec) {
              warnings.push(`节点 ${id}.${inp.name} 是必填但外层没给值`);
            }
            delete inputs[inp.name];
          }
        } else if (src.kind === "link20") {
          warnings.push(`节点 ${id}.${inp.name} 的源是子图输出 -20，方向不对，跳过`);
        } else {
          // 来源被跳过 / 静音 / 旁路后没有可透传输入 / 不存在 / 成环：断开该输入口并记 warning。
          // 必须 delete：widget 的旧值可能已经在上面写进 inputs，断开就不能留在 api 里。
          delete inputs[inp.name];
          pushDisconnectWarning(id, type, inp.name, src.reason);
        }
      }

      api[id] = { class_type: type, inputs };
    }
  };

  const root = makeLayer(ui?.nodes || [], ui?.links || [], "", null);
  expandLayer(root, null);

  /**
   * 把「指向子图实例输出」的引用递归解析到最终叶子：
   * 嵌套实例（a/b::0）→ 外层 a 的输出 → 直到真实 api 节点；字面量/断开原样返回。
   */
  const resolveInstanceOut = (refIdRaw, slot, seen) => {
    const refId = String(refIdRaw);
    const key = `${refId}::${slot}`;
    if (subgraphOut.has(key)) {
      if (seen.has(key)) return { __break: `子图输出映射成环（${key}）` };
      seen.add(key);
      const v = subgraphOut.get(key);
      if (Array.isArray(v)) {
        const [nid, s] = v;
        if (subgraphOut.has(`${String(nid)}::${s}`)) return resolveInstanceOut(nid, s, seen);
        if (instanceIds.has(String(nid))) {
          return { __break: `子图实例 ${nid} 的输出 ${s} 无法解析（实例被跳过或输出未接线）` };
        }
        return v;
      }
      return v;
    }
    if (instanceIds.has(refId)) {
      return { __break: `子图实例 ${refId} 的输出 ${slot} 无法解析（实例被跳过或输出未接线）` };
    }
    return null;
  };

  // 外层（以及所有嵌套层）对子图输出的引用要递归改指内部真实节点；
  // 字面量直接写入下游输入，断开则删掉输入并告警，绝不留下悬空引用。
  for (const [nodeId, node] of Object.entries(api)) {
    for (const [k, v] of Object.entries(node.inputs || {})) {
      if (!Array.isArray(v) || v.length !== 2) continue;
      const refId = String(v[0]);
      const key = `${refId}::${v[1]}`;
      if (!subgraphOut.has(key) && !instanceIds.has(refId)) continue;
      const resolved = resolveInstanceOut(refId, v[1], new Set());
      if (resolved == null) continue;
      if (Array.isArray(resolved)) {
        node.inputs[k] = [resolved[0], resolved[1]];
      } else if (resolved.__literal !== undefined) {
        node.inputs[k] = resolved.__literal;
      } else {
        delete node.inputs[k];
        pushDisconnectWarning(nodeId, node.class_type, k, resolved.__break || "子图输出不可用");
      }
    }
  }

  return { api, warnings, subgraphOut };
}
