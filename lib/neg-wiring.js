/**
 * dsh-prompt-board —— 负向接线 / LoRA 路径 文案校正（2026-12-11）
 *
 * 背景一（负向）：上游 _WORKFLOWS.json 的 warnings 里有一句
 *   「负向端口接错: KSampler.negative → ['4', 0]（应接节点 4 的 slot 1）」
 * 它是按「负向槽不是 1」判的，没有先看目标节点有几个输出。
 *
 * 现场核对 ComfyUI（comfy_extras/nodes_qwen.py + /object_info）：
 *   TextEncodeQwenImage21        → positive(slot0) / negative(slot1) / latent(slot2)  ← 唯一双 conditioning
 *   TextEncodeQwenImageEdit      → 只有 1 个 CONDITIONING 输出，没有 slot 1
 *   TextEncodeQwenImageEditPlus  → 只有 1 个 CONDITIONING 输出，没有 slot 1
 * 对后两者把 ['4',0] 改成 ['4',1]，提交会直接报「找不到输出槽」。
 *
 * 背景二（LoRA 路径，2026-12-11 F6）：data/workflows.json 是历史快照，里面留着一批
 *   「LoRA xxx: 写法需改成反斜杠 / 下拉列表无此文件」的告警。工作流本体早已改成反斜杠
 *   并且实跑 200 + success，但这些文案没人刷新过，画板会一直显示过期提示。
 *   scan 是热路径，不能每次打 HTTP 查 /object_info，所以改用 existsSync 校验
 *   models/loras/<子目录>/<文件名>，并在新文案里注明「按文件存在性校正，未查枚举」。
 *
 * 本模块只改 warnings 文案与 negWired/negHasOutput 字段，**不动任何接线、不动工作流文件**。
 *   · TextEncodeQwenImage21 且槽位≠1        → 保留「负向端口接错」，给出正确槽位
 *   · Qwen Edit 系单输出节点被当负向用      → 改写成「只有 1 个输出、没有负向槽，负向不生效」
 *     （界面本来就不显示负向输入，文案不再提「负向框」）
 *   · 独立负向编码器（CLIPTextEncode / ConditioningZeroOut / 其它模型）→ 原样不动
 *   · 本体里全部 lora_name 都能在 loras 根下找到文件 → 丢掉过期的 LoRA 路径告警，
 *     换成一条带「按文件存在性校正」留痕的说明
 *   · 有任一 lora_name 找不到文件 → 整体保留原告警（宁可不改，也不瞎猜）
 *
 * 用法：build-workflows.mjs（离线生成基线）与 lib/scan-workflows.js（运行期实时扫描）
 * 共用同一份判据，避免两处文案再分叉。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** 已核实的输出槽数。未收录 = 不判定，文案保持上游原样（宁可不改，也不瞎猜）。 */
export const COND_OUTPUT_SLOTS = {
  TextEncodeQwenImage21: 3, // positive, negative, latent
  TextEncodeQwenImageEdit: 1,
  TextEncodeQwenImageEditPlus: 1,
};

/** Qwen「一个节点同时出正负」的家族：只有这一族才谈得上负向槽接错 */
export const QWEN_SELFNEG = /^TextEncodeQwenImage(21|Edit|EditPlus)$/;

export const NEG_SLOT_WARNING = /负向端口接错|没有负向槽/;

/** 从工作流本体读出每个采样器的 positive / negative 连线 */
export function readSamplerWiring(path) {
  if (!path || !existsSync(path)) return null;
  let wf;
  try {
    wf = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (!wf || typeof wf !== "object") return null;
  const rows = [];
  for (const id of Object.keys(wf)) {
    const node = wf[id];
    if (!node || typeof node.class_type !== "string") continue;
    if (!/^KSampler/.test(node.class_type)) continue;
    const inputs = node.inputs || {};
    const refOf = (v) => (Array.isArray(v) && v.length >= 2 ? [String(v[0]), Number(v[1])] : null);
    const pos = refOf(inputs.positive) || refOf(inputs.positive_conditioning);
    const neg = refOf(inputs.negative) || refOf(inputs.negative_conditioning);
    if (!neg) continue;
    const src = wf[neg[0]];
    const type = src && typeof src.class_type === "string" ? src.class_type : null;
    const slots = type && Object.prototype.hasOwnProperty.call(COND_OUTPUT_SLOTS, type)
      ? COND_OUTPUT_SLOTS[type]
      : null;
    rows.push({ sampler: id, pos, neg, type, slots });
  }
  return rows;
}

/**
 * 就地校正一条 API 工作流条目的负向告警。
 * @param {{format?:string,path?:string,warnings?:string[],negWired?:any,negHasOutput?:boolean}} entry
 * @returns {string[]} 校正后的 warnings
 */
export function correctNegativeWarnings(entry) {
  const own = Array.isArray(entry && entry.warnings) ? entry.warnings : [];
  if (!entry || entry.format !== "api") return own;
  const rows = readSamplerWiring(entry.path);
  if (rows === null) return own; // 读不到本体就不动
  const kept = own.filter((x) => !NEG_SLOT_WARNING.test(String(x)));
  const notes = [];
  const seen = new Set();
  const push = (text) => {
    if (!seen.has(text)) { seen.add(text); notes.push(text); }
  };
  let primary = null; // 第一个与「文本节点负向」有关的采样器，用来刷新 negWired
  for (const row of rows) {
    if (!row.type || !QWEN_SELFNEG.test(row.type)) continue; // 独立负向编码器：不是这类问题
    if (!primary) primary = row;
    if (row.slots === 3) {
      if (row.neg[1] === 1) continue; // 接对了
      push("负向端口接错: KSampler " + row.sampler + ".negative → ['" + row.neg[0] + "', " + row.neg[1] + "]（节点 " + row.neg[0] + " 是 " + row.type + "，negative 在 slot 1）");
      continue;
    }
    push("负向接了单输出编码节点（" + row.type + "，KSampler " + row.sampler + "）：该节点只有 1 个 CONDITIONING 输出、没有负向槽，负向不生效");
  }
  if (primary) {
    entry.negWired = [primary.neg[0], primary.neg[1]];
    entry.negHasOutput = primary.slots === 3 && primary.neg[1] === 1;
  }
  return [...kept, ...notes];
}
// ── LoRA 路径文案校正（2026-12-11 F6） ────────────────────────────────────

/**
 * models/loras 的物理根目录：ComfyUI 的 COMBO 枚举就是从这个目录扫出来的。
 *
 * 只用来「核对某个 lora_name 的文件到底在不在」，找不到时调用方只是少一条告警，
 * 不影响出图。所以这里可以按环境变量覆盖，公开分发时别人不必改源码：
 *   PROMPT_BOARD_LORA_ROOT=<自己的 ComfyUI>/models/loras
 */
export const LORA_ROOT = (() => {
  const fromEnv = String(process.env.PROMPT_BOARD_LORA_ROOT || "").trim();
  if (fromEnv) return fromEnv;
  // 按 ComfyUI 根候选推：先看显式根，再看常见便携包布局。
  const roots = [
    String(process.env.PROMPT_BOARD_COMFY_ROOT || "").trim(),
    "D:\\ComfyUI\\ComfyUI_windows_portable\\ComfyUI",
    "D:\\ComfyUI",
    "C:\\ComfyUI_windows_portable\\ComfyUI",
    "C:\\ComfyUI",
    "/opt/ComfyUI",
  ].filter(Boolean);
  for (const r of roots) {
    const p = join(r, "models", "loras");
    if (existsSync(p)) return p;
  }
  // 一个都不存在时返回第一个候选：调用方 existsSync 会判 false，行为与「没有 LoRA」一致。
  return join(roots[0], "models", "loras");
})();

/** 与 LoRA 文件路径有关的过期文案（历史快照里的三类写法全收进来） */
export const LORA_PATH_WARNING = /^LoRA\s.*(写法需改成反斜杠|不在列表|下拉列表无此文件)/;

/** lora_name → 文件系统路径：历史写法里正斜杠、混合斜杠都出现过，一律先归一成反斜杠 */
export function loraPathOf(value) {
  const raw = String(value || "").trim().replace(/\//g, "\\");
  if (!raw) return null;
  if (/^[a-zA-Z]:\\/.test(raw) || raw.startsWith("\\\\")) return raw;
  return join(LORA_ROOT, raw);
}

/** 读工作流本体里的全部 lora_name。API 图逐节点扫；UI 图连子图内部节点一起扫。 */
export function readLoraNames(path) {
  if (!path || !existsSync(path)) return null;
  let obj;
  try {
    obj = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const out = [];
  const visit = (node, label) => {
    if (!node || typeof node !== "object") return;
    const ins = node.inputs;
    if (ins && typeof ins === "object" && typeof ins.lora_name === "string" && ins.lora_name.trim()) {
      out.push({ nodeId: String(label), value: ins.lora_name });
    }
  };
  if (Array.isArray(obj.nodes)) {
    const subs = Array.isArray(obj.definitions && obj.definitions.subgraphs) ? obj.definitions.subgraphs : [];
    for (const node of obj.nodes) {
      if (!node || typeof node !== "object") continue;
      const id = String(node.id);
      const sg = subs.find((s) => s && String(s.id) === String(node.type));
      if (sg && Array.isArray(sg.nodes)) {
        for (const sub of sg.nodes) visit(sub, id + "/" + String(sub && sub.id));
        continue;
      }
      visit(node, id);
    }
  } else {
    for (const [id, node] of Object.entries(obj)) visit(node, id);
  }
  return out;
}

/**
 * 就地校正一条工作流条目的 LoRA 路径告警。
 *
 * 为什么用 existsSync 而不是查 /object_info：scan 是运行期热路径，每次重扫都对 8188
 * 打一次 HTTP 不可接受；而 ComfyUI 的 COMBO 枚举本身就是扫 models/loras 目录得到的，
 * 文件在、枚举里就在。凡是由此产生的文案都带「(按文件存在性校正，未查枚举)」留痕。
 *
 * 只处理 format === "api" 且原文案里确实有 LoRA 路径类句子的条目；其余条目原样返回。
 *
 * @param {{format?:string,path?:string,warnings?:string[]}} entry
 * @returns {string[]} 校正后的 warnings
 */
export function correctLoraWarnings(entry) {
  const own = Array.isArray(entry && entry.warnings) ? entry.warnings : [];
  if (!entry || entry.format !== "api") return own;
  if (!own.some((w) => LORA_PATH_WARNING.test(String(w)))) return own;
  const names = readLoraNames(entry.path);
  if (!names || !names.length) return own; // 读不到本体 / 本体已无 LoRA：不动
  const kept = own.filter((w) => !LORA_PATH_WARNING.test(String(w)));
  const notes = [];
  const seen = new Set();
  const push = (text) => {
    if (!seen.has(text)) { seen.add(text); notes.push(text); }
  };
  let okCount = 0;
  for (const name of names) {
    const target = loraPathOf(name.value);
    const ok = target ? existsSync(target) : false;
    if (ok) {
      okCount += 1;
      continue;
    }
    // 仍对不上：按本体实测值重写文案，旧文案（可能是过期的那一份）不再保留
    push("LoRA " + name.value + ": models\\loras 下找不到该文件（节点 " + name.nodeId + "，按文件存在性校正，未查枚举）");
  }
  // 删除留痕：告诉看画板的人这条结论是按文件存在性做的，不是查 ComfyUI 枚举。
  // 文案里带上本体实测的 lora_name，是因为条目上的 models.lora 是历史快照字段（本模块不改它），
  // 两者可能不一致，写清实测值人才对得上。
  if (okCount > 0) {
    if (names.length === 1) {
      push("LoRA " + names[0].value + ": 路径已按文件存在性校正，models\\loras 下存在该文件（未查 ComfyUI 枚举）");
    } else {
      push("LoRA 路径已按文件存在性校正（" + okCount + "/" + names.length + " 个）：models\\loras 下存在对应文件（未查 ComfyUI 枚举）");
    }
  }
  return [...kept, ...notes];
}
