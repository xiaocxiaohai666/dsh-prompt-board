#!/usr/bin/env node
/**
 * guard-workflows.mjs —— 工作流永久防线
 *
 * 目的：把「改完工作流 → 告警消失 → 用户以为好了 → 实际跑不起来」这条链路堵死。
 *
 * 与 build-workflow-meta.mjs 的分工：
 *   - build-workflow-meta 负责「描述现状」（生成给人看的 status/reason/label）
 *   - 本脚本负责「判定对错」（exit code 非 0 = 有真问题，可用于 CI / 提交前拦截）
 *
 * 为什么需要它：历史上反复出现同一类问题，根因都是**只查文件在不在，不查能不能真跑**。
 * 典型：LoRA 文件明明在盘上，但维度是 3072 而底模要 4096，挂上去静默失效——
 * 文件存在性检查全部通过，跑起来才发现没效果。
 *
 * 检查项（每一项都对应一次真实踩坑）：
 *   G1 模型文件存在性      —— models.<role> 的值在 models/<dir>/ 下是否存在（含正/反斜杠两种写法）
 *   G2 LoRA 维度匹配       —— 读 safetensors 头，lora_A.shape[1] 必须等于底模隐层维度
 *   G3 节点类型已注册      —— class_type 必须在 ComfyUI /object_info 里
 *   G4 连线槽位合法        —— graph 里 ["id", slot] 指向的节点存在且 slot 不超输出数
 *   G5 参考图就位          —— LoadImage 的 image 在 ComfyUI input/ 下存在（或标注为占位）
 *   G6 画板可提交格式      —— UI 格式工作流画板提交不了，必须显式标记
 *   G7 无重复 id           —— 重复 id 会让前端按 id 匹配错位
 *
 * 用法：
 *   node scripts/guard-workflows.mjs              # 全量检查，有问题 exit 1
 *   node scripts/guard-workflows.mjs --json       # 机器可读输出
 *   node scripts/guard-workflows.mjs --only qwen  # 只看 id 含 qwen 的
 *   node scripts/guard-workflows.mjs --strict     # 把 fixable 也算失败（提交前用）
 */

import { readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const WF_FILE = join(ROOT, "data", "workflows.json");

const args = process.argv.slice(2);
const AS_JSON = args.includes("--json");
const STRICT = args.includes("--strict");
const onlyIdx = args.indexOf("--only");
const ONLY = onlyIdx >= 0 ? String(args[onlyIdx + 1] || "").toLowerCase() : "";
const comfyIdx = args.indexOf("--comfy-root");
const COMFY_ROOT = comfyIdx >= 0
  ? String(args[comfyIdx + 1] || "")
  : "D:\\ComfyUI\\ComfyUI_windows_portable\\ComfyUI";
const comfyUrlIdx = args.indexOf("--comfy-url");
const COMFY_URL = comfyUrlIdx >= 0 ? String(args[comfyUrlIdx + 1] || "") : "http://127.0.0.1:8188";

const MODELS = join(COMFY_ROOT, "models");
const INPUT = join(COMFY_ROOT, "input");

/** 模型角色 → models 下的子目录（与 build-workflow-meta 保持一致） */
const ROLE_DIRS = {
  unet: ["diffusion_models", "unet"],
  checkpoint: ["checkpoints"],
  clip: ["text_encoders", "clip"],
  vae: ["vae"],
  lora: ["loras"],
  controlnet: ["controlnet"],
  sam: ["sam"],
  groundingdino: ["grounding-dino"],
  moge: ["geometry_estimation"],
};

/**
 * 已知底模隐层维度。用于 G2。
 * 这些数字不会漂移——它们是模型架构参数，不是安装状态。
 * 判断依据：transformer 的 hidden_size / attention 投影输入维度。
 */
const BASE_DIMS = {
  "qwen-image-2.1": 4096,
  "qwen-image-1.0": 3072,
  krea2: 2560,
  "z-image": 3840, // qwen21_hisilk_fishnet 实测 [256, 3840, 10240]
  sd15: 768,
  sdxl: 2048,
  // MOSS-Image：底模 moss_image_sft 的 ffn_down/o = 3072、qkv = 9216(=3072×3)，
  // axiom_moss_anime 的 q/k/v/o lora_A 也是 3072，匹配。
  // 注意它的 ffn_up_gate 是 16384/8192，别把那个当隐层维度。
  moss: 3072,
};

/** 从文件名/路径猜底模家族（用于查 BASE_DIMS） */
function guessFamily(text) {
  const s = String(text || "").toLowerCase();
  if (/qwen-?image-?2\.1|qwen2\.1|qwen21|qwen-image-2/.test(s)) return "qwen-image-2.1";
  if (/qwen-?image-?1\.0|qwen-image(?!-?2)|qwen_image_lora|qwen_mcnl/.test(s)) return "qwen-image-1.0";
  if (/moss/.test(s)) return "moss";
  if (/krea|aurora/.test(s)) return "krea2";
  if (/z-?image|zimage/.test(s)) return "z-image";
  if (/sd15|sd_1\.5|sd1\.5/.test(s)) return "sd15";
  if (/sdxl|illustrious|pony/.test(s)) return "sdxl";
  return "";
}

/** 读 safetensors 头部，返回 LoRA 的输入维度集合 */
function loraDims(path) {
  try {
    const fd = readFileSync(path, { flag: "r" });
    // 前 8 字节 = header 长度（小端 u64）
    const lenBuf = Buffer.alloc(8);
    fd.copy ? null : null;
    const fdNum = require("node:fs").openSync(path, "r");
    try {
      const buf = Buffer.alloc(8);
      require("node:fs").readSync(fdNum, buf, 0, 8, 0);
      const n = Number(buf.readBigUInt64LE(0));
      if (!n || n > 100 * 1024 * 1024) return null;
      const hb = Buffer.alloc(n);
      require("node:fs").readSync(fdNum, hb, 0, n, 8);
      const hdr = JSON.parse(hb.toString("utf8"));
      const dims = new Set();
      for (const [k, v] of Object.entries(hdr)) {
        if (k === "__metadata__") continue;
        if (/lora_A|lora_down/i.test(k) && Array.isArray(v.shape) && v.shape.length >= 2) {
          dims.add(Number(v.shape[1]));
        }
      }
      return dims.size ? [...dims].sort((a, b) => a - b) : null;
    } finally {
      require("node:fs").closeSync(fdNum);
    }
  } catch {
    return null;
  }
}

/** 在 models/<子目录> 下找文件，容忍正/反斜杠与子目录前缀 */
function findModelFile(role, value) {
  const dirs = ROLE_DIRS[role] || [role];
  const raw = String(value || "").trim();
  if (!raw) return { found: false, candidates: [] };
  const norm = raw.replace(/\//g, "\\");
  const base = basename(norm);
  const sub = dirname(norm) === "." ? "" : dirname(norm);

  const candidates = [];
  for (const d of dirs) {
    const root = join(MODELS, d);
    if (!existsSync(root)) continue;
    // 精确路径优先
    candidates.push(join(root, norm));
    // 带子目录
    if (sub) candidates.push(join(root, sub, base));
    // 仅文件名（最常见）
    candidates.push(join(root, base));
    // 一层子目录里搜（如 loras/Qwen-Image/xxx）
    try {
      for (const ent of readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory()) candidates.push(join(root, ent.name, base));
      }
    } catch { /* 忽略 */ }
  }
  const hit = candidates.find((c) => {
    try { return existsSync(c) && statSync(c).isFile(); } catch { return false; }
  });
  return { found: Boolean(hit), path: hit || "", candidates };
}

/** 从 graph 收集所有 (nodeId, class_type, inputs) */
function collectNodes(entry) {
  const out = [];
  const g = entry.graph;
  if (!g || !Array.isArray(g.nodes)) return out;
  for (const n of g.nodes) {
    if (!n || !n.type) continue;
    out.push({ id: String(n.id), type: String(n.type), inputs: n.inputs || {}, raw: n });
  }
  return out;
}

// ── 主流程 ──────────────────────────────────────────────────────────────

const wfDoc = JSON.parse(readFileSync(WF_FILE, "utf8"));
const list = Array.isArray(wfDoc) ? wfDoc : wfDoc.workflows || [];

let oi = null;
try {
  const res = await fetch(`${COMFY_URL}/object_info`, { signal: AbortSignal.timeout(15000) });
  if (res.ok) oi = await res.json();
} catch { /* ComfyUI 没开，G3 跳过 */ }

const findings = [];
const excluded = [];

/**
 * 出厂模板排除：ComfyUI 自带的 default_workflow.json 是空模板（Z-Image 示例），
 * 不是任何人写的工作流。本机没装它要的三个模型，所以它永远不可用。
 *
 * 这不是豁免、不是隐瞒——它压根不该进「工作流库」索引。
 * 排除时**必须打印出来**（见输出段的「已排除」），让人知道有这么个东西被跳过了，
 * 而不是悄悄消失。要真正用它，把模型补上再从 EXCLUDED 里删掉。
 */
const EXCLUDED_FILES = new Set(["default_workflow.json"]);

for (const entry of list) {
  if (!entry || !entry.id) continue;
  if (ONLY && !String(entry.id).toLowerCase().includes(ONLY)) continue;

  const issues = [];
  const id = String(entry.id);
  const name = String(entry.name || id);

  // 出厂模板单独归类：跳过检查，但记录下来在输出里明示
  if (EXCLUDED_FILES.has(basename(String(entry.path || "")))) {
    excluded.push({ id, name, path: entry.path, why: "ComfyUI 出厂空模板，非自建工作流" });
    continue;
  }

  // 文件不存在（scan 已标）—— 直接算问题，但区别于「文件在但配置错」
  if (entry.exists === false) {
    issues.push({ code: "G0", level: "error", msg: `工作流文件不存在：${entry.path}` });
  }

  // ── G1 模型文件存在性 ──
  const models = entry.models || {};
  for (const [role, value] of Object.entries(models)) {
    if (!value || typeof value !== "string") continue;
    if (value === "—" || value === "-") continue;
    const r = findModelFile(role, value);
    if (!r.found) {
      issues.push({
        code: "G1",
        level: "error",
        msg: `${role} 缺失：${value}`,
        hint: r.candidates.length ? `找过：${r.candidates.slice(0, 3).join(" | ")}` : `models/${(ROLE_DIRS[role] || [role]).join(" 或 ")}/ 下无此文件`,
      });
    }
  }

  // ── G2 LoRA 维度匹配 ──
  if (models.lora && typeof models.lora === "string") {
    const r = findModelFile("lora", models.lora);
    if (r.found && r.path) {
      const dims = loraDims(r.path);
      const family = guessFamily(entry.baseModel) || guessFamily(models.unet) || guessFamily(name);
      const want = BASE_DIMS[family];
      if (dims && want) {
        if (!dims.includes(want)) {
          issues.push({
            code: "G2",
            level: "error",
            msg: `LoRA 维度不匹配：${basename(r.path)} 是 ${dims.join("/")} 维，底模 ${family} 需要 ${want} 维`,
            hint: "挂上去会静默失效（不报错、无效果）。换同家族对应维度的 LoRA。",
          });
        }
      } else if (dims && !want) {
        issues.push({
          code: "G2",
          level: "warn",
          msg: `LoRA 维度 ${dims.join("/")}，但底模家族未知（baseModel=${entry.baseModel || "空"}），无法判定是否匹配`,
        });
      }
    }
  }

  // ── G3 节点类型已注册 ──
  // 纯 UI 装饰节点不算：Note / MarkdownNote / Reroute 这类只存在于 UI 图里，
  // API 提交时会被前端过滤掉，报「未注册」是假阳性。
  const UI_ONLY_NODES = new Set(["MarkdownNote", "Note", "Reroute", "PrimitiveNode", "PreviewImage"]);
  if (oi) {
    const nodes = collectNodes(entry);
    const missing = new Set();
    for (const n of nodes) {
      if (UI_ONLY_NODES.has(n.type)) continue;
      if (!Object.prototype.hasOwnProperty.call(oi, n.type)) missing.add(n.type);
    }
    if (missing.size) {
      issues.push({
        code: "G3",
        level: "error",
        msg: `节点未注册：${[...missing].join(", ")}`,
        hint: "custom_nodes 里没装对应插件，提交必失败。",
      });
    }
  }

  // ── G4 连线槽位合法 ──
  const nodes = collectNodes(entry);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  if (nodes.length && oi) {
    for (const n of nodes) {
      for (const [k, v] of Object.entries(n.inputs)) {
        if (!Array.isArray(v) || v.length !== 2) continue;
        const [srcId, slot] = v;
        const src = byId.get(String(srcId));
        if (!src) {
          // 源节点可能不在 graph 里（被裁剪），只在 oi 有该类型时才算硬错
          issues.push({ code: "G4", level: "warn", msg: `节点 ${n.id}.${k} 指向不存在的节点 ${srcId}` });
          continue;
        }
        const outN = Array.isArray(oi[src.type]?.output) ? oi[src.type].output.length : null;
        if (outN !== null && Number(slot) >= outN) {
          issues.push({
            code: "G4",
            level: "error",
            msg: `节点 ${n.id}.${k} 接 ${src.type} 的 slot ${slot}，但该节点只有 ${outN} 个输出（0..${outN - 1}）`,
            hint: `GroundingDinoSAMSegment 是 IMAGE=0 / MASK=1，别接反。`,
          });
        }
      }
    }
  }

  // ── G5 参考图就位 ──
  if (Array.isArray(entry.missingImages) && entry.missingImages.length) {
    for (const m of entry.missingImages) {
      issues.push({ code: "G5", level: "warn", msg: `参考图未就位：${m}`, hint: "上传到 ComfyUI input/ 即可，不算故障。" });
    }
  }

  // ── G6 UI 格式画板不可提交 ──
  if (String(entry.format) === "ui" && !entry.disabled) {
    issues.push({
      code: "G6",
      level: "warn",
      msg: "UI 格式，画板只提交 API 格式",
      hint: "在 ComfyUI 里「导出(API)」另存即可。不是缺件。",
    });
  }

  if (issues.length) {
    findings.push({ id, name, path: entry.path, format: entry.format, issues });
  }
}

// ── G7 重复 id（全局，不受 --only 影响）──
const idCount = new Map();
for (const entry of list) {
  if (!entry || !entry.id) continue;
  idCount.set(entry.id, (idCount.get(entry.id) || 0) + 1);
}
const dupIds = [...idCount.entries()].filter(([, c]) => c > 1).map(([k, c]) => `${k}×${c}`);

const hardErrors = findings.flatMap((f) => f.issues.filter((i) => i.level === "error").map((i) => ({ ...i, id: f.id })));
const softWarns = findings.flatMap((f) => f.issues.filter((i) => i.level !== "error").map((i) => ({ ...i, id: f.id })));

// 重复 id 是硬错误，不是警告：前端 metaMap 按 id 建字典，重名会互相覆盖，
// 表现是「点 A 却跑 B」，比缺模型更难排查（缺模型至少会报错）。
if (dupIds.length) {
  hardErrors.push({
    code: "G7",
    level: "error",
    id: "(全局)",
    msg: `重复 id：${dupIds.join(", ")}`,
    hint: "同一 id 的条目在前端字典里会互相覆盖，点 A 可能跑成 B。必须给每条唯一 id。",
  });
}

const failed = hardErrors.length > 0 || (STRICT && softWarns.length > 0);

if (AS_JSON) {
  console.log(JSON.stringify({
    ok: !failed,
    total: list.length,
    checked: findings.length,
    hardErrors: hardErrors.length,
    softWarns: softWarns.length,
    dupIds,
    findings,
  }, null, 2));
} else {
  console.log(`工作流防线检查 —— 共 ${list.length} 条${ONLY ? `（只查含 "${ONLY}"）` : ""}\n`);
  if (!findings.length) {
    console.log("✅ 全部通过：没有发现真问题。");
  } else {
    for (const f of findings) {
      const worst = f.issues.some((i) => i.level === "error") ? "❌" : "⚠️ ";
      console.log(`${worst} [${f.id}] ${f.name}`);
      for (const i of f.issues) {
        const mark = i.level === "error" ? "  ✗" : "  ·";
        console.log(`${mark} ${i.code} ${i.msg}`);
        if (i.hint) console.log(`      ↳ ${i.hint}`);
      }
      console.log("");
    }
  }
  if (dupIds.length) {
    console.log(`⚠️  重复 id（前端按 id 匹配会错位）：${dupIds.join(", ")}`);
  }
  if (excluded.length) {
    console.log(`\n已排除（不是隐瞒，是它不属于工作流库）：`);
    for (const e of excluded) console.log(`  ⊘ [${e.id}] ${e.name} —— ${e.why}`);
  }
  console.log(`\n汇总：硬错误 ${hardErrors.length} 条，软告警 ${softWarns.length} 条${oi ? "" : "（ComfyUI 未启动，G3/G4 已跳过）"}`);
  if (failed) console.log("❌ 检查未通过");
  else console.log("✅ 检查通过");
}

process.exit(failed ? 1 : 0);
