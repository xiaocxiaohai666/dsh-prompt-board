/**
 * nsfw-detect.js —— 「这台机器有没有能画敏感内容的模型」的唯一判据。
 *
 * 同一份名单同时服务两处：
 *   1. scripts/build-workflow-meta.mjs 的敏感适用性分级（工作流挂了哪个解禁 LoRA）；
 *   2. lib/env-probe.js 的敏感性门控（本机模型目录里有没有解禁模型）。
 * 两处必须用同一套名字，否则会出现「工作流体检说 high、面板却禁用敏感词」的自相矛盾。
 *
 * 判据只认节点/文件名上的真实值，不靠用户勾选，也不看词表有没有敏感词：
 *   - 解禁向 LoRA：名字命中 NSFW_LORAS，或文件名里带 nsfw / uncensored 独立词；
 *   - 解禁底座：dirtyMoss（自带解禁微调），或底座文件名带 nsfw / uncensored。
 * 结构向 LoRA（anatomy）不算「NSFW 模型」——只算 mid，解禁程度不够。
 */

/** 解禁向 LoRA：名字出现即认定能压低底模的审查倾向。名单来自实测，不用模糊正则硬凑。 */
export const NSFW_LORAS = [
  "nsfw_qwen_21",
  "QWEN-2.1-Unchained-V1",
  "chatrlabs_qwen21_omni_uncensored",
  "f23gg_NSFW_Qwen_Lora",
  "krea2_nsfw_v02",
];

/** 文件名里的独立词 nsfw / uncensored（避开 notnsfw 这类连写误判）。 */
const NSFW_WORD_RE = /(^|[^a-z0-9])(nsfw|uncensored)([^a-z0-9]|$)/i;

/** 自带解禁微调的底座（dirtyMoss 系列）。 */
const DIRTY_MOSS_RE = /dirty[_\-\s]?moss/i;

/** 取路径最后一段（兼容 / 与 \）。 */
export function baseNameOf(name) {
  return String(name || "").split(/[\\/]/).pop() || "";
}

/**
 * 判断一个模型文件是否具备 NSFW 解禁能力。
 * @param {string} name 文件名或相对路径
 * @param {string} role 模型角色：lora / checkpoint / unet（其他角色不参与判定）
 * @returns {string} 命中原因；空串表示不算 NSFW 模型
 */
export function nsfwHitOf(name, role) {
  const base = baseNameOf(name);
  if (!base) return "";
  const lower = base.toLowerCase();
  const inList = NSFW_LORAS.some((x) => lower.includes(String(x).toLowerCase()));
  const flagged = NSFW_WORD_RE.test(base);
  if (role === "lora") {
    if (inList || flagged) return "解禁 LoRA";
    return "";
  }
  if (role === "checkpoint" || role === "unet") {
    if (DIRTY_MOSS_RE.test(base) || flagged) return "解禁底座";
    return "";
  }
  return "";
}

/** 空判定（未知态）的统一形状。available=null 表示没判出来，不是「没有」。 */
export function unknownNsfw(reason) {
  return { available: null, unknown: true, evidence: [], reason: String(reason || "") };
}
