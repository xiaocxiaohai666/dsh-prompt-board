#!/usr/bin/env node
/**
 * check-workflow-warnings.mjs —— 工作流告警永久回归自检（离线，不联网、不需要 ComfyUI）
 *
 * 覆盖根因（2026-12-20）：
 *   A. 纯放大 / 无采样器工作流（等价 34-upscale-remacri）→ 不再出现
 *      「没找到 KSampler，采样参数不可改」「没找到被 KSampler positive 引用的文本节点…」两条误报；
 *      但真正缺采样器的生成类工作流仍必须报「没找到 KSampler」，真正缺正向文本的仍必须报 positive 警告。
 *      API 与 UI 两条解析路径都验（buildApiEntry / buildUiEntry）。
 *   B. MOSS API 链（等价 moss-api-4 / moss-base-api）：
 *      KSampler(18/7).positive → CLIPTextEncode(18/4) → PreviewAny(18/13) → ComfySwitchNode(18/16)
 *      → TextGenerate(18/11).prompt / PrimitiveStringMultiline(18/17).value，最终文本节点必须是 18/17。
 *      断言：不再报 positive 误报；promptNode=18/17、promptKey=value；negNode=18/5、negKey=text。
 *   C. cfg=1 与单输出编码器（TextEncodeQwenImageEdit）的真实告警必须保留（按当前文案断言语义，
 *      不锁死具体措辞，措辞允许在「负向框」等 UI 用语上微调）。
 *   D. 用 scanWorkflows 对真实已存工作流（state 基线 + 从磁盘空基线重扫）跑一遍：
 *      34 与 MOSS API 这 3 条不再含上述误报；全量里没有剩余「没找到 KSampler / 没找到被 KSampler positive」类误报。
 *   E. client.js 画布快捷告警分级/渲染口径（与旧提示词画板一致）：
 *      classifyWfWarning 存在且行为正确（cfg=1 → 正常；真缺节点 → 异常），画布快捷告警不再裸 join。
 *   F. 2026-12-20 追加三处永久修复的回归：
 *      F1 uiToApi / scripts/ui2api.mjs 的 widget 取值：普通节点位置数组 widgets_values 优先
 *         （KSampler 冲突 named 不覆盖），COMFY_DYNAMICCOMBO_V3 动态组合节点（TextGenerate）仍以 named 为准；
 *         两份实现的 widgetInputsOf 判据同步 + 行为一致。
 *      F2 state / meta 数据：analysisVersion=3；moss-api-3 defaults=50步/cfg=3/euler/simple 且源 API 已重转；
 *         meta.label 50步、notes 含重转说明、12-sam-auto-inpaint-fast 不再含「不可用」且 runnable、label 无重复。
 *      F3 classifyKind（moss/moss-api-2/14=edit，15/16/17=inpaint，11=i2i，34=upscale）与
 *         18-illustrious-checkpoint baseModel=Illustrious / SDXL。
 *      F4 index.js rebuildMetaIfStale 把 state/workflows.json 与一层子目录（工作流库/*、user/default/workflows/*）
 *         的 json mtime 纳入判据（静态检查 + meta 新鲜度轻量核对）。
 *      F5 UI 展示型只读控件（ResolutionSelector.preview / RESOLUTION_PREVIEW，带 ratio_widget）：
 *         widgetOrder 不含 preview、mirror buildSchemas 的 widgets 不含 preview、uiToApi 与
 *         API→UI→API 回转不带 preview；且 lib/canvas-uiapi.js、scripts/ui2api.mjs 的 widgetOrder、
 *         client.js canvasBuildSchemas、scripts/check-canvas-workflows.mjs buildSchemas 四处都有该判据。

 * 环境降级（对齐 PRC-000002「自检脚本对第三方不能 FAIL」）：
 *   - 合成 fixture 只依赖插件自身 lib/scan-workflows.js，任何环境都真跑；
 *   - 真实 state（PROMPT_BOARD_STATE_DIR 或 D:/DeepSeekHar/_dshstate/prompt-board/workflows.json）
 *     不存在 / 无法解析 / 其中目标工作流文件不在磁盘 → 对应小节打印 SKIP，不算 FAIL；
 *   - client.js 缺失 → 该小节 SKIP。
 *
 * 只读：不写 state、不写任何工作流文件；临时目录在 os.tmpdir()，跑完即删。
 *
 * 用法：node scripts/check-workflow-warnings.mjs
 * 退出码：0 = 无 FAIL（含 SKIP）；1 = 至少一项 FAIL。
 * 输出：逐条 `PASS/FAIL/SKIP <名称>`，末尾 `RESULT N passed, M failed`。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { scanWorkflows } from "../lib/scan-workflows.js";
import { analyzeWorkflow, extractApiPrompt, classifyKind } from "../lib/canvas-quick-wf.js";
import { uiToApi, widgetOrder } from "../lib/canvas-uiapi.js";
import { apiToGraph, buildUiExport, buildSchemas } from "./check-canvas-workflows.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const REAL_STATE = String(
  process.env.PROMPT_BOARD_STATE_DIR || "D:/DeepSeekHar/_dshstate/prompt-board",
).trim();
const REAL_STATE_INDEX = join(REAL_STATE, "workflows.json");

// 误报文案判据（根因覆盖：这两句只应在真正缺采样器 / 真正缺正向文本时出现）
const RE_NO_SAMPLER = /没找到\s*KSampler/;
const RE_NO_POSITIVE = /没找到被\s*KSampler\s*positive/;

let passed = 0;
let failed = 0;
let skipped = 0;

function check(name, cond, extra = "") {
  if (cond) {
    passed += 1;
    console.log("PASS", name);
  } else {
    failed += 1;
    console.log("FAIL", name, extra ? `— ${extra}` : "");
  }
}

function skip(name, reason) {
  skipped += 1;
  console.log(`SKIP ${name}：${reason}`);
}

/** warnings 可能是字符串，也可能是 {message|text, level} 之类的对象，统一取文本。 */
function warningTexts(entry) {
  const raw = entry && Array.isArray(entry.warnings) ? entry.warnings : [];
  return raw
    .map((w) => {
      if (typeof w === "string") return w;
      if (w && typeof w === "object") return String(w.message ?? w.text ?? JSON.stringify(w));
      return String(w ?? "");
    })
    .map((s) => s.trim())
    .filter(Boolean);
}

const hasWarn = (entry, re) => warningTexts(entry).some((w) => re.test(w));

function findByNameOrPath(list, baseName) {
  const target = String(baseName).toLowerCase();
  return (Array.isArray(list) ? list : []).find((e) => {
    if (!e || typeof e !== "object") return false;
    const b = basename(String(e.path || "")).toLowerCase();
    const n = String(e.name || "").toLowerCase();
    return b === target || n === target || String(e.id || "").toLowerCase() === target;
  }) || null;
}

function writeJson(dir, name, obj) {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
  return file;
}

// ════════════════════════════════════════════════════════════════════
// 合成 fixture（结构与真实文件等价；不依赖本机任何绝对路径）
// ════════════════════════════════════════════════════════════════════

/** 等价 34-upscale-remacri.json：纯放大，无采样器、无 conditioning/文本语义 */
const API_UPSCALE = {
  "1": { class_type: "LoadImage", inputs: { image: "photo_ref.png" } },
  "2": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x_foolhardy_Remacri.pth" } },
  "3": { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["2", 0], image: ["1", 0] } },
  "4": { class_type: "ImageScale", inputs: { image: ["3", 0], upscale_method: "lanczos", width: 3840, height: 2160, crop: "disabled" } },
  "5": { class_type: "SaveImage", inputs: { images: ["4", 0], filename_prefix: "DSH/34-upscale-4k" } },
};

/** 同一份放大链接的 UI 格式（覆盖 buildUiEntry 路径） */
const UI_UPSCALE = {
  nodes: [
    { id: 1, type: "LoadImage", pos: [0, 0], inputs: [], widgets_values: ["photo_ref.png"] },
    { id: 2, type: "UpscaleModelLoader", pos: [0, 120], inputs: [], widgets_values: ["4x_foolhardy_Remacri.pth"] },
    {
      id: 3, type: "ImageUpscaleWithModel", pos: [300, 60],
      inputs: [{ name: "upscale_model", link: 2 }, { name: "image", link: 1 }], widgets_values: [],
    },
    {
      id: 4, type: "ImageScale", pos: [600, 60],
      inputs: [{ name: "image", link: 3 }], widgets_values: ["lanczos", 3840, 2160, "disabled"],
    },
    {
      id: 5, type: "SaveImage", pos: [900, 60],
      inputs: [{ name: "images", link: 4 }], widgets_values: ["DSH/34-upscale-4k"],
    },
  ],
  links: [
    [1, 1, 0, 3, 1, "IMAGE"],
    [2, 2, 0, 3, 0, "UPSCALE_MODEL"],
    [3, 3, 0, 4, 0, "IMAGE"],
    [4, 4, 0, 5, 0, "IMAGE"],
  ],
};

/** 真正缺采样器的生成类工作流（有负向文本与版本链路）→ 必须仍报「没找到 KSampler」 */
const API_MISSING_SAMPLER = {
  "1": { class_type: "CLIPTextEncode", inputs: { text: "masterpiece, best quality", clip: ["4", 0] } },
  "2": { class_type: "CLIPTextEncode", inputs: { text: "bad hands, lowres", clip: ["4", 0] } },
  "3": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "4": { class_type: "CLIPLoader", inputs: { clip_name: "demo.safetensors", type: "stable_diffusion" } },
  "5": { class_type: "VAELoader", inputs: { vae_name: "demo-vae.safetensors" } },
  "6": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["5", 0] } },
  "7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "gen_missing_sampler" } },
};

/** 有采样器但正向链没有任何文本字面量 → 必须仍报「没找到被 KSampler positive 引用的文本节点」 */
const API_MISSING_POSITIVE = {
  "1": { class_type: "CLIPTextEncode", inputs: { clip: ["3", 0] } }, // 只有连线，没有 text 字面量
  "2": { class_type: "CLIPTextEncode", inputs: { text: "bad anatomy, watermark", clip: ["3", 0] } },
  "3": { class_type: "CLIPLoader", inputs: { clip_name: "demo.safetensors", type: "stable_diffusion" } },
  "4": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "5": {
    class_type: "KSampler",
    inputs: {
      seed: 1, steps: 20, cfg: 5, sampler_name: "euler", scheduler: "simple",
      model: ["7", 0], positive: ["1", 0], negative: ["2", 0], latent_image: ["4", 0],
    },
  },
  "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["8", 0] } },
  "7": { class_type: "UNETLoader", inputs: { unet_name: "demo.safetensors" } },
  "8": { class_type: "VAELoader", inputs: { vae_name: "demo-vae.safetensors" } },
  "9": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "gen_missing_positive" } },
};

/**
 * 等价 MOSS-文生图-API.json / MOSS-Base版-文生图-API.json 的正向链：
 *   18/7 KSampler.positive → 18/4 CLIPTextEncode.text → 18/13 PreviewAny.source
 *   → 18/16 ComfySwitchNode（on_true=18/11 TextGenerate.prompt，on_false=18/17 PrimitiveStringMultiline.value）
 *   两条分支最终都落到 18/17；负向是独立节点 18/5 CLIPTextEncode.text。
 */
const API_MOSS_CHAIN = {
  "18/1": { class_type: "UNETLoader", inputs: { unet_name: "moss_image_sft_int8_convrot.safetensors", weight_dtype: "default" } },
  "18/2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen3.5_9b_w4a8_gptq.safetensors", type: "moss_image", device: "default" } },
  "18/3": { class_type: "VAELoader", inputs: { vae_name: "flux2-vae_small.safetensors" } },
  "18/4": { class_type: "CLIPTextEncode", inputs: { text: ["18/13", 0], clip: ["18/2", 0] } },
  "18/5": { class_type: "CLIPTextEncode", inputs: { text: "nsfw, worst quality, bad anatomy, watermark, jpeg artifact", clip: ["18/2", 0] } },
  "18/6": { class_type: "EmptyFlux2LatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
  "18/7": {
    class_type: "KSampler",
    inputs: {
      seed: 42, control_after_generate: "randomize", steps: 25, cfg: 2.5,
      sampler_name: "er_sde", scheduler: "simple", denoise: 1,
      model: ["18/1", 0], positive: ["18/4", 0], negative: ["18/5", 0], latent_image: ["18/6", 0],
    },
  },
  "18/8": { class_type: "VAEDecode", inputs: { samples: ["18/7", 0], vae: ["18/3", 0] } },
  "18/9": { class_type: "SaveImage", inputs: { images: ["18/8", 0], filename_prefix: "moss_image_t2i" } },
  "18/11": { class_type: "TextGenerate", inputs: { prompt: ["18/17", 0], clip: ["18/2", 0], system_prompt: ["18/14", 0], max_length: 4096 } },
  "18/13": { class_type: "PreviewAny", inputs: { source: ["18/16", 0] } },
  "18/14": { class_type: "PrimitiveStringMultiline", inputs: { value: "You are a prompt engineer for an image generation model." } },
  "18/16": { class_type: "ComfySwitchNode", inputs: { switch: true, on_false: ["18/17", 0], on_true: ["18/11", 0] } },
  "18/17": { class_type: "PrimitiveStringMultiline", inputs: { value: "Cinematic night street photograph: a model walking toward camera under a marquee." } },
};

/** 等价 01-qwen-t2i.json：cfg=1 且负向有独立槽/键 → cfg=1 真实告警必须保留 */
const API_CFG1 = {
  "1": { class_type: "UNETLoader", inputs: { unet_name: "qwen-image-2.1.safetensors" } },
  "2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen2.5-vl.safetensors", type: "qwen_image" } },
  "3": { class_type: "VAELoader", inputs: { vae_name: "qwen-image-vae.safetensors" } },
  "4": {
    class_type: "TextEncodeQwenImage21",
    inputs: { clip: ["2", 0], prompt: "一只戴墨镜的橘猫坐在霓虹街头，写实风格", negative_prompt: "" },
  },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
  "6": {
    class_type: "KSampler",
    inputs: {
      seed: 42, steps: 25, cfg: 1, sampler_name: "er_sde", scheduler: "beta", denoise: 1,
      model: ["1", 0], positive: ["4", 0], negative: ["4", 1], latent_image: ["5", 0],
    },
  },
  "7": { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["3", 0] } },
  "8": { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "qwen_t2i" } },
};

/** 等价 03-qwen-edit.json：负向接到单输出编码节点 TextEncodeQwenImageEdit → 真实告警必须保留 */
const API_SINGLE_OUTPUT = {
  "1": { class_type: "UNETLoader", inputs: { unet_name: "qwen-image-2.1.safetensors" } },
  "2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen2.5-vl.safetensors", type: "qwen_image" } },
  "3": { class_type: "VAELoader", inputs: { vae_name: "qwen-image-vae.safetensors" } },
  "4": {
    class_type: "TextEncodeQwenImageEdit",
    inputs: { clip: ["2", 0], prompt: "把她的上衣换成黑色高领毛衣，其余保持不变", vae: ["3", 0], image: ["11", 0] },
  },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
  "6": {
    class_type: "KSampler",
    inputs: {
      seed: 42, steps: 25, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 1,
      model: ["1", 0], positive: ["4", 0], negative: ["4", 0], latent_image: ["5", 0],
    },
  },
  "7": { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["3", 0] } },
  "8": { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "qwen_edit" } },
  "11": { class_type: "LoadImage", inputs: { image: "photo_ref.png" } },
};

// ════════════════════════════════════════════════════════════════════
// A~C：合成 fixture
// ════════════════════════════════════════════════════════════════════

async function runSyntheticChecks(tmpDir) {
  writeJson(tmpDir, "34-upscale-remacri.json", API_UPSCALE);
  writeJson(tmpDir, "34-upscale-remacri-ui.json", UI_UPSCALE);
  writeJson(tmpDir, "gen-missing-sampler.json", API_MISSING_SAMPLER);
  writeJson(tmpDir, "gen-missing-positive.json", API_MISSING_POSITIVE);
  writeJson(tmpDir, "moss-api-chain.json", API_MOSS_CHAIN);
  writeJson(tmpDir, "qwen-cfg1.json", API_CFG1);
  writeJson(tmpDir, "qwen-single-output.json", API_SINGLE_OUTPUT);

  const res = await scanWorkflows({ dirs: [tmpDir], base: { workflows: [] } });
  const list = res.workflows;
  check("合成 fixture 全部被扫描解析（7 条）", list.length === 7, `实际 ${list.length}: ${list.map((e) => e.name).join(", ")}`);

  const byFile = (name) => findByNameOrPath(list, name);

  // ── A1. 纯放大（API）：两条误报都必须消失 ─────────────────────────────
  const up = byFile("34-upscale-remacri.json");
  check("A1 纯放大 API 工作流已解析", !!up);
  if (up) {
    check(
      "A1 纯放大 API：不含「没找到 KSampler」误报",
      !hasWarn(up, RE_NO_SAMPLER),
      `warnings=${JSON.stringify(warningTexts(up))}`,
    );
    check(
      "A1 纯放大 API：不含「没找到被 KSampler positive」误报",
      !hasWarn(up, RE_NO_POSITIVE),
      `warnings=${JSON.stringify(warningTexts(up))}`,
    );
  }

  // ── A2. 纯放大（UI）：buildUiEntry 路径同样不得误报 ───────────────────
  const upUi = byFile("34-upscale-remacri-ui.json");
  check("A2 纯放大 UI 工作流已解析", !!upUi && upUi.format === "ui", upUi ? `format=${upUi.format}` : "");
  if (upUi) {
    check(
      "A2 纯放大 UI：不含「没找到 KSampler」误报",
      !hasWarn(upUi, RE_NO_SAMPLER),
      `warnings=${JSON.stringify(warningTexts(upUi))}`,
    );
    check(
      "A2 纯放大 UI：不含「没找到被 KSampler positive」误报",
      !hasWarn(upUi, RE_NO_POSITIVE),
      `warnings=${JSON.stringify(warningTexts(upUi))}`,
    );
  }

  // ── A3. 真正缺采样器的生成类工作流：必须仍报 ──────────────────────────
  const noSampler = byFile("gen-missing-sampler.json");
  check("A3 缺采样器生成工作流已解析", !!noSampler);
  if (noSampler) {
    check(
      "A3 真缺采样器的生成类工作流仍报「没找到 KSampler」",
      hasWarn(noSampler, RE_NO_SAMPLER),
      `warnings=${JSON.stringify(warningTexts(noSampler))}`,
    );
  }

  // ── A4. 有采样器但正向链无文本：positive 告警仍是真告警 ────────────────
  const noPositive = byFile("gen-missing-positive.json");
  check("A4 缺正向文本工作流已解析", !!noPositive);
  if (noPositive) {
    check(
      "A4 真正缺正向文本的工作流仍报「没找到被 KSampler positive」",
      hasWarn(noPositive, RE_NO_POSITIVE),
      `warnings=${JSON.stringify(warningTexts(noPositive))}`,
    );
  }

  // ── B. MOSS API 链：正向文本解析到 18/17.value，负向到 18/5.text ────────
  const moss = byFile("moss-api-chain.json");
  check("B MOSS API 链工作流已解析", !!moss);
  if (moss) {
    check(
      "B MOSS API：不再报「没找到被 KSampler positive」误报",
      !hasWarn(moss, RE_NO_POSITIVE),
      `warnings=${JSON.stringify(warningTexts(moss))}`,
    );
    check(
      "B MOSS API：不含「没找到 KSampler」误报",
      !hasWarn(moss, RE_NO_SAMPLER),
      `warnings=${JSON.stringify(warningTexts(moss))}`,
    );
    check(
      "B MOSS API：promptNode=18/17 且 promptKey=value",
      String(moss.promptNode) === "18/17" && moss.promptKey === "value",
      `promptNode=${JSON.stringify(moss.promptNode)} promptKey=${JSON.stringify(moss.promptKey)}`,
    );
    check(
      "B MOSS API：negNode=18/5 且 negKey=text",
      String(moss.negNode) === "18/5" && moss.negKey === "text",
      `negNode=${JSON.stringify(moss.negNode)} negKey=${JSON.stringify(moss.negKey)}`,
    );
    check(
      "B MOSS API：warnings 清空",
      warningTexts(moss).length === 0,
      `warnings=${JSON.stringify(warningTexts(moss))}`,
    );
    // 快捷画布分析（canvas-quick-wf.analyzeWorkflow）实际能读到正负文本值
    const qa = analyzeWorkflow({ entry: moss, api: API_MOSS_CHAIN, meta: {}, catalog: { families: [] } });
    check(
      "B 快捷分析：MOSS API 正负文本可取（18/17.value / 18/5.text）",
      qa.supports.prompt === true
        && qa.supports.negative === true
        && /^Cinematic night street photograph/.test(String(qa.values.prompt.positive))
        && /^nsfw, worst quality/.test(String(qa.values.prompt.negative)),
      JSON.stringify({ supports: qa.supports, prompt: qa.values.prompt, negativeReason: qa.negativeReason }),
    );
  }

  // ── C1. cfg=1 真实告警保留 ────────────────────────────────────────────
  const cfg1 = byFile("qwen-cfg1.json");
  check("C1 cfg=1 工作流已解析", !!cfg1);
  if (cfg1) {
    const ws = warningTexts(cfg1);
    check(
      "C1 cfg=1 告警保留（含 cfg=1 与负向不生效语义）",
      ws.some((w) => /cfg\s*=?\s*1(\.0)?/.test(w) && /负向/.test(w) && /(丢弃|不生效|无效)/.test(w)),
      `warnings=${JSON.stringify(ws)}`,
    );
    const qa = analyzeWorkflow({ entry: cfg1, api: API_CFG1, meta: {}, catalog: { families: [] } });
    check(
      "C1b 快捷分析：cfg=1 时 supports.negative=false 且 negativeReason=cfg1",
      qa.supports.negative === false && qa.negativeReason === "cfg1",
      JSON.stringify({ negative: qa.supports.negative, negativeReason: qa.negativeReason }),
    );
  }

  // ── C2. 单输出编码器真实告警保留 ──────────────────────────────────────
  const single = byFile("qwen-single-output.json");
  check("C2 单输出编码器工作流已解析", !!single);
  if (single) {
    const ws = warningTexts(single);
    check(
      "C2 单输出编码器告警保留（TextEncodeQwenImageEdit + 无负向槽语义）",
      ws.some((w) => /单输出编码节点/.test(w) && /TextEncodeQwenImageEdit/.test(w) && /(没有负向槽|负向.*(无效|不生效))/.test(w)),
      `warnings=${JSON.stringify(ws)}`,
    );
    // 不应把「单输出编码器」误改写为 cfg=1 告警或 positive 误报
    check(
      "C2 单输出编码器工作流不含 positive / KSampler 误报",
      !hasWarn(single, RE_NO_POSITIVE) && !hasWarn(single, RE_NO_SAMPLER),
      `warnings=${JSON.stringify(ws)}`,
    );
    const qa = analyzeWorkflow({ entry: single, api: API_SINGLE_OUTPUT, meta: {}, catalog: { families: [] } });
    check(
      "C2b 快捷分析：单输出编码器 supports.negative=false 且 negativeReason=unavailable",
      qa.supports.negative === false && qa.negativeReason === "unavailable",
      JSON.stringify({ negative: qa.supports.negative, negativeReason: qa.negativeReason }),
    );
  }
}

// ════════════════════════════════════════════════════════════════════
// D：真实已存工作流（state 基线 + 空基线重扫）
// ════════════════════════════════════════════════════════════════════

const TARGETS = [
  { label: "34-upscale-remacri", file: "34-upscale-remacri.json", kind: "upscale" },
  { label: "MOSS-文生图-API（moss-api-4）", file: "MOSS-文生图-API.json", kind: "moss" },
  { label: "MOSS-Base版-文生图-API（moss-base-api）", file: "MOSS-Base版-文生图-API.json", kind: "moss" },
];

/**
 * 真实已存工作流在快捷画布 analyzeWorkflow 下的期望（cfg=1 负向可用性 / 单输出告警新文案）。
 * 用 state 里的 id 找源文件路径，用空基线重扫的条目喂 analyzeWorkflow（不依赖陈旧 state 字段）。
 */
const QUICK_TARGETS = [
  { id: "qwen21", file: "我的工作流-Qwen21越狱版.json", negative: false, reason: "cfg1" },
  { id: "01-qwen-t2i", file: "01-qwen-t2i.json", negative: false, reason: "cfg1" },
  { id: "qwen21-negcfg3", file: "我的工作流-Qwen21越狱版-negcfg3.json", negative: true, reason: "" },
  { id: "02-qwen-t2i-negcfg3", file: "02-qwen-t2i-negcfg3.json", negative: true, reason: "" },
  { id: "11-krea-i2i", file: "11-krea-i2i.json", negative: false, reason: "unavailable" },
  { id: "03-qwen-edit", file: "03-qwen-edit.json", negative: false, reason: "unavailable", singleOut: true },
  { id: "05-qwen-faceswap", file: "05-qwen-faceswap.json", negative: false, reason: "unavailable", singleOut: true },
  { id: "34-upscale-remacri", file: "34-upscale-remacri.json", negative: false, reason: "unavailable", upscale: true },
  { id: "moss-api-4", file: "MOSS-文生图-API.json", moss: true },
  { id: "moss-base-api", file: "MOSS-Base版-文生图-API.json", moss: true },
];

function assertTargetWarnings(prefix, entry, target) {
  if (!entry) return;
  check(
    `${prefix} ${target.label}：不含 KSampler / positive 误报`,
    !hasWarn(entry, RE_NO_SAMPLER) && !hasWarn(entry, RE_NO_POSITIVE),
    `warnings=${JSON.stringify(warningTexts(entry))}`,
  );
  if (target.kind === "moss") {
    check(
      `${prefix} ${target.label}：promptNode=18/17、promptKey=value、negNode=18/5、negKey=text`,
      String(entry.promptNode) === "18/17" && entry.promptKey === "value"
        && String(entry.negNode) === "18/5" && entry.negKey === "text",
      `promptNode=${JSON.stringify(entry.promptNode)} promptKey=${JSON.stringify(entry.promptKey)} negNode=${JSON.stringify(entry.negNode)} negKey=${JSON.stringify(entry.negKey)}`,
    );
  }
}

async function runRealChecks() {
  if (!existsSync(REAL_STATE_INDEX)) {
    skip("D 真实已存工作流", `state 索引不存在：${REAL_STATE_INDEX}`);
    return;
  }
  let stateDoc = null;
  try {
    stateDoc = JSON.parse(readFileSync(REAL_STATE_INDEX, "utf8"));
  } catch (e) {
    skip("D 真实已存工作流", `state 索引无法解析：${e.message}`);
    return;
  }
  const stateList = Array.isArray(stateDoc)
    ? stateDoc
    : (stateDoc && Array.isArray(stateDoc.workflows) ? stateDoc.workflows : []);
  if (!stateList.length) {
    skip("D 真实已存工作流", `state 索引为空：${REAL_STATE_INDEX}`);
    return;
  }

  // ── D1. state 基线本身（用户界面实际读的就是它，陈旧告警会直接显示给用户）──
  for (const target of TARGETS) {
    const entry = findByNameOrPath(stateList, target.file);
    if (!entry) {
      skip(`D1 state 基线 ${target.label}`, "state 索引里没有该条目（第三方环境可跳过）");
      continue;
    }
    assertTargetWarnings("D1 state 基线", entry, target);
  }

  // ── D2. 从磁盘空基线重扫（验证当前代码对真实源文件的实际判定）──────────
  const existing = stateList
    .map((e) => e && e.path)
    .filter((p) => p && typeof p === "string" && existsSync(p));
  if (!existing.length) {
    skip("D2 真实工作流目录重扫", "state 里登记的工作流源文件都不在磁盘上");
    return;
  }
  const dirs = [...new Set(existing.map((p) => dirname(p)))];
  let res = null;
  try {
    res = await scanWorkflows({ dirs, base: { workflows: [] } });
  } catch (e) {
    check("D2 真实工作流目录重扫不抛异常", false, String(e?.stack || e).slice(0, 300));
    return;
  }
  const fresh = res.workflows;
  check("D2 真实工作流目录重扫返回非空", fresh.length > 0, `count=${fresh.length} dirs=${dirs.length}`);

  for (const target of TARGETS) {
    const entry = findByNameOrPath(fresh, target.file);
    if (!entry) {
      skip(`D2 重扫 ${target.label}`, "源文件不在扫描结果里（文件缺失，第三方环境可跳过）");
      continue;
    }
    assertTargetWarnings("D2 重扫", entry, target);
  }

  // 全量：不应有任何一条再出现「没找到 KSampler / 没找到被 KSampler positive」类误报
  const remaining = fresh.filter((e) => hasWarn(e, RE_NO_SAMPLER) || hasWarn(e, RE_NO_POSITIVE));
  check(
    "D2 全量重扫：无剩余「没找到 KSampler / 没找到被 KSampler positive」告警",
    remaining.length === 0,
    remaining.length
      ? `${remaining.length} 条：` + remaining.map((e) => `${e.name}${JSON.stringify(warningTexts(e))}`).join(" | ")
      : "",
  );

  // ── D3. 快捷画布分析（真实工作流）：cfg=1 负向可用性 / 单输出告警新文案 / MOSS 正负文本 ──
  for (const target of QUICK_TARGETS) {
    const stateEntry = stateList.find((e) => e && e.id === target.id);
    if (!stateEntry || !stateEntry.path) {
      skip(`D3 ${target.id}`, "state 索引里没有该条目（第三方环境可跳过）");
      continue;
    }
    const srcPath = stateEntry.path;
    const freshEntry = fresh.find((e) => e && String(e.path || "").toLowerCase() === String(srcPath).toLowerCase())
      || findByNameOrPath(fresh, target.file)
      || null;
    if (!freshEntry) {
      skip(`D3 ${target.id}`, `源文件不在重扫结果里：${srcPath}`);
      continue;
    }
    let api = null;
    try {
      api = extractApiPrompt(JSON.parse(readFileSync(srcPath, "utf8")));
    } catch {
      api = null;
    }
    if (!api) {
      skip(`D3 ${target.id}`, `源文件不可读或不是 API 工作流：${srcPath}`);
      continue;
    }
    const qa = analyzeWorkflow({ entry: freshEntry, api, meta: {}, catalog: { families: [] } });
    if (target.moss) {
      check(
        `D3 ${target.id} 快捷分析：正负文本可取（prompt=18/17.value / neg=18/5.text）`,
        qa.supports.prompt === true
          && qa.supports.negative === true
          && qa.negativeReason === ""
          && String(qa.values.prompt.positive).length > 0
          && /^nsfw, worst quality/.test(String(qa.values.prompt.negative)),
        JSON.stringify({ supports: qa.supports, negativeReason: qa.negativeReason, prompt: qa.values.prompt }).slice(0, 300),
      );
      continue;
    }
    check(
      `D3 ${target.id} 快捷分析：supports.negative=${target.negative} 且 negativeReason=${JSON.stringify(target.reason)}`,
      qa.supports.negative === target.negative && qa.negativeReason === target.reason,
      JSON.stringify({ negative: qa.supports.negative, negativeReason: qa.negativeReason }),
    );
    if (target.singleOut) {
      const ws = warningTexts(freshEntry);
      check(
        `D3 ${target.id} 单输出告警：新文案保留且不再提「负向框」`,
        ws.some((w) => /单输出编码节点/.test(w) && /没有负向槽/.test(w)) && ws.every((w) => !/负向框/.test(w)),
        `warnings=${JSON.stringify(ws)}`,
      );
    }
    if (target.upscale) {
      check(
        "D3 34-upscale-remacri 快捷分析：prompt/negative 均不可写（纯放大）",
        qa.supports.prompt === false && qa.supports.negative === false,
        JSON.stringify({ prompt: qa.supports.prompt, negative: qa.supports.negative }),
      );
    }
  }
}

// ════════════════════════════════════════════════════════════════════
// E：client.js 告警分级 / 画布快捷渲染口径
// ════════════════════════════════════════════════════════════════════

/**
 * 从 client.js 文本里抠出一个具名 function 的源码（花括号配对；跳过字符串/正则/注释内的括号）。
 * 用于把浏览器 IIFE 里纯函数拿出来在 node 里做行为断言。
 */
function extractFunctionSource(src, name) {
  const startRe = new RegExp(`function\\s+${name}\\s*\\(`);
  const m = startRe.exec(src);
  if (!m) return "";
  let i = src.indexOf("{", m.index);
  if (i < 0) return "";
  const start = m.index;
  let depth = 0;
  let state = "code"; // code | sq | dq | tpl | line | block | regex
  let regexClass = false;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === "line") {
      if (ch === "\n") state = "code";
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") { state = "code"; i += 1; }
      continue;
    }
    if (state === "sq") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === "'") state = "code";
      continue;
    }
    if (state === "dq") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === '"') state = "code";
      continue;
    }
    if (state === "tpl") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === "`") state = "code";
      continue;
    }
    if (state === "regex") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === "[") { regexClass = true; continue; }
      if (ch === "]") { regexClass = false; continue; }
      if (ch === "/" && !regexClass) state = "code";
      continue;
    }
    // code
    if (ch === "/" && next === "/") { state = "line"; i += 1; continue; }
    if (ch === "/" && next === "*") { state = "block"; i += 1; continue; }
    if (ch === "'") { state = "sq"; continue; }
    if (ch === '"') { state = "dq"; continue; }
    if (ch === "`") { state = "tpl"; continue; }
    if (ch === "{") { depth += 1; continue; }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return "";
}

/** 最小 hyperscript 替身：把 client.js 的 h() 调用变成可遍历的普通对象。 */
function makeH() {
  return (type, props, ...children) => ({
    type,
    props: props && typeof props === "object" ? props : {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  });
}

/** 拼出渲染树里的全部可见文本（含 title，便于断言「理由进 title」）。 */
function textOfNode(node) {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOfNode).join("");
  if (typeof node === "object") {
    const body = node.children !== undefined ? textOfNode(node.children) : "";
    const title = node.props && node.props.title ? ` ${node.props.title}` : "";
    return body + title;
  }
  return "";
}

/**
 * 从 client.js 抽出画布告警分级渲染三件套并在 node 里求值：
 *   renderWfWarningRows / renderWfWarnings / renderWfWarningInline
 * 它们只依赖 h() 与 classifyWfWarning()，用注入替身即可真实执行（不是文本正则模拟）。
 */
function buildClientRenderers(src, classify) {
  const rowsSrc = extractFunctionSource(src, "renderWfWarningRows");
  const renderSrc = extractFunctionSource(src, "renderWfWarnings");
  const inlineSrc = extractFunctionSource(src, "renderWfWarningInline");
  if (!rowsSrc || !renderSrc || !inlineSrc) return null;
  try {
    // eslint-disable-next-line no-new-func
    const factory = new Function(
      "h",
      "classifyWfWarning",
      `
      ${rowsSrc}
      ${renderSrc}
      ${inlineSrc}
      return { renderWfWarnings, renderWfWarningInline };
      `,
    );
    return factory(makeH(), classify);
  } catch {
    return null;
  }
}

function runClientChecks() {
  const clientPath = join(ROOT, "client.js");
  if (!existsSync(clientPath)) {
    skip("E client.js 告警分级 / 画布快捷渲染", "client.js 不存在");
    return;
  }
  const src = readFileSync(clientPath, "utf8");

  // ── E1. classifyWfWarning 存在且行为符合旧画板口径 ─────────────────────
  const fnSrc = extractFunctionSource(src, "classifyWfWarning");
  check("E1 client.js 存在 classifyWfWarning 分级函数", !!fnSrc);
  if (fnSrc) {
    let classify = null;
    try {
      // eslint-disable-next-line no-new-func
      classify = new Function(`return (${fnSrc});`)();
    } catch (e) {
      check("E1 classifyWfWarning 可在 node 中求值", false, `求值失败：${e.message}`);
    }
    if (typeof classify === "function") {
      const call = (text) => {
        try { return classify(text) || {}; } catch (e) { return { error: String(e?.message || e) }; }
      };
      const cfg = call("cfg=1.0 → 负向分支数学上被丢弃，负向不生效");
      check(
        "E1 分级：cfg=1 判为正常（level=ok / verdict=正常）",
        cfg.level === "ok" && /正常/.test(String(cfg.verdict || "")) && typeof cfg.why === "string" && cfg.why.length > 0,
        JSON.stringify(cfg),
      );
      const single = call("负向接了单输出编码节点（TextEncodeQwenImageEdit，KSampler 6），没有负向槽，负向不生效");
      check(
        "E1 分级：单输出编码器判为正常/设计说明",
        single.level === "ok" && /正常/.test(String(single.verdict || "")),
        JSON.stringify(single),
      );
      const missingNode = call("节点类型未注册：DemoMissingNode（缺自定义节点）");
      check(
        "E1 分级：真缺节点判为异常（level=error / verdict=异常）",
        missingNode.level === "error" && /异常/.test(String(missingNode.verdict || "")) && typeof missingNode.why === "string" && missingNode.why.length > 0,
        JSON.stringify(missingNode),
      );
      const missingModel = call("模型文件缺失：moss_image_base_int8_convrot.safetensors");
      check(
        "E1 分级：真缺模型判为异常",
        missingModel.level === "error" && /异常/.test(String(missingModel.verdict || "")),
        JSON.stringify(missingModel),
      );
      const unknown = call("某条没见过的提示");
      check(
        "E1 分级：未知告警保留待核实（非 正常）",
        unknown.level !== "ok" && /待核实/.test(String(unknown.verdict || "")),
        JSON.stringify(unknown),
      );

      // ── E2. 渲染行为：用 mock h 在 node 里跑画布渲染函数，验证【正常/异常】+ ↳ 理由 ──
      const render = buildClientRenderers(src, classify);
      check("E2 画布告警渲染函数可在 node 中求值（renderWfWarnings / renderWfWarningInline）", !!render);
      if (render) {
        const cfgText = "cfg=1.0 → 负向分支数学上被丢弃，负向不生效";
        const nodeText = "节点类型未注册：DemoMissingNode（缺自定义节点）";
        const fullNormal = textOfNode(render.renderWfWarnings([cfgText]));
        check(
          "E2 渲染（详情）：cfg=1 输出【正常】+ ↳ 理由",
          /【正常】/.test(fullNormal) && /↳/.test(fullNormal) && /设计说明/.test(fullNormal),
          fullNormal.slice(0, 160),
        );
        const fullError = textOfNode(render.renderWfWarnings([nodeText]));
        check(
          "E2 渲染（详情）：真缺节点输出【异常】+ ↳ 理由",
          /【异常】/.test(fullError) && /↳/.test(fullError) && /缺自定义节点/.test(fullError),
          fullError.slice(0, 160),
        );
        const inlineNormal = textOfNode(render.renderWfWarningInline([cfgText]));
        check(
          "E2 渲染（列表紧凑）：cfg=1 带【正常】且理由进 title",
          /【正常】/.test(inlineNormal) && /设计说明/.test(inlineNormal),
          inlineNormal.slice(0, 160),
        );
        const inlineError = textOfNode(render.renderWfWarningInline([nodeText]));
        check(
          "E2 渲染（列表紧凑）：真缺节点带【异常】且理由进 title",
          /【异常】/.test(inlineError) && /缺自定义节点/.test(inlineError),
          inlineError.slice(0, 160),
        );
      }
    }
  }

  // ── E3. 画布快捷告警渲染走分级口径（【正常/异常】+ ↳ 理由），不再裸 join ──
  const renderCallSites = (src.match(/renderWfWarnings\s*\(/g) || []).length;
  const legacyQuick = /wfDesc\.warnings\.join\s*\(\s*["'] · ["']\s*\)/.test(src);
  const legacyList = /w\.warnings\.map\(String\)\.join\s*\(\s*["'] · ["']\s*\)/.test(src);
  check(
    "E3 画布 quick-template 告警不再裸 join（改走分级渲染）",
    !legacyQuick,
    "仍存在 wfDesc.warnings.join(\" · \")",
  );
  check(
    "E3 画布工作流列表告警不再裸 join（改走分级渲染）",
    !legacyList,
    "仍存在 w.warnings.map(String).join(\" · \")",
  );
  check(
    "E3 画布 quick-template 走 renderWfWarnings(wfDesc.warnings)",
    /renderWfWarnings\s*\(\s*wfDesc\.warnings\s*\)/.test(src),
    "未找到 renderWfWarnings(wfDesc.warnings)",
  );
  check(
    "E3 画布工作流列表走 renderWfWarningInline(w.warnings)",
    /renderWfWarningInline\s*\(\s*w\.warnings\s*\)/.test(src),
    "未找到 renderWfWarningInline(w.warnings)",
  );
  check(
    "E3 旧画板仍走 renderWfWarnings(wf && wf.warnings)",
    /renderWfWarnings\s*\(\s*wf\s*&&\s*wf\.warnings\s*\)/.test(src),
    "未找到旧画板 renderWfWarnings 调用",
  );
  // 定义处 1 次 + 调用处 ≥ 2（旧画板 + 画布快捷）才算真正复用，而不是各写各的
  const renderDefs = (src.match(/function\s+renderWfWarnings\s*\(/g) || []).length;
  check(
    "E3 renderWfWarnings 调用点 ≥ 2（旧画板 + 画布快捷，定义不计）",
    renderCallSites - renderDefs >= 2,
    `匹配 ${renderCallSites} 处 / 定义 ${renderDefs} 处`,
  );
  // 挑选工作流时只对 level !== "ok" 的告警弹 warn notice（设计说明不弹告警条）
  check(
    "E3 选工作流只弹非 ok 告警（classifyWfWarning(x).level !== \"ok\" + pushNotice(\"warn\", …)）",
    /classifyWfWarning\(x\)\.level\s*!==\s*["']ok["']/.test(src) && /pushNotice\(\s*["']warn["']\s*,\s*wfAlerts/.test(src),
    "未找到 pick 流按 level!==ok 过滤后 pushNotice('warn', wfAlerts)",
  );
  // 画布快捷 cfg=1 负向动态提示：negativeReason==="cfg1" 且 cfg>1 时重新放开
  check(
    "E3 画布快捷负向框按 negativeReason=cfg1 + 当前 cfg 动态放开",
    /wfNegReason\s*===\s*["']cfg1["']/.test(src)
      && /Math\.abs\(wfCfgNum\s*-\s*1\)\s*>\s*1e-6/.test(src)
      && /wf\.prompt\.negcfg1/.test(src),
    "未找到 negativeReason=cfg1 的动态负向逻辑或 wf.prompt.negcfg1 文案",
  );
  // 画布分级口径应输出「【正常/异常】」与「↳」理由
  const hasVerdictBracket = /【\$\{|【正常|【异常/.test(src);
  const hasWhyArrow = /↳/.test(src);
  check("E3 分级渲染保留【正常/异常】判定标记", hasVerdictBracket);
  check("E3 分级渲染保留 ↳ 理由行", hasWhyArrow);
}

// ════════════════════════════════════════════════════════════════════
// F：uiToApi/widget 取值 + state/meta 数据 + classifyKind/baseModel + rebuildMetaIfStale
// ════════════════════════════════════════════════════════════════════

/**
 * 最小 object_info 合成表（只保留 widget 顺序 / 动态组合判定需要的字段，形状与真实 /object_info 一致）。
 * KSampler 的 required 顺序按 ComfyUI 真实定义：model, seed, steps, cfg, sampler_name, scheduler,
 * positive, negative, latent_image, denoise；seed 后带 control_after_generate 占位。
 */
const F_OI = {
  KSampler: {
    input: {
      required: {
        model: ["MODEL", {}],
        seed: ["INT", { default: 0, control_after_generate: true }],
        steps: ["INT", { default: 20 }],
        cfg: ["FLOAT", { default: 8 }],
        sampler_name: [["euler", "er_sde", "dpmpp_2m"], {}],
        scheduler: [["normal", "simple", "beta"], {}],
        positive: ["CONDITIONING", {}],
        negative: ["CONDITIONING", {}],
        latent_image: ["LATENT", {}],
        denoise: ["FLOAT", { default: 1 }],
      },
      optional: {},
    },
  },
  TextGenerate: {
    input: {
      required: {
        clip: ["CLIP", {}],
        prompt: ["STRING", { multiline: true }],
        max_length: ["INT", { default: 512 }],
        sampling_mode: ["COMFY_DYNAMICCOMBO_V3", {
          display_name: "Sampling Mode",
          options: [
            {
              key: "on",
              inputs: {
                required: {
                  temperature: ["FLOAT", { default: 0.7 }],
                  top_k: ["INT", { default: 64 }],
                },
              },
            },
            { key: "off", inputs: { required: {} } },
          ],
        }],
      },
      optional: { image: ["IMAGE", {}] },
    },
  },
  SaveImage: {
    input: { required: { images: ["IMAGE", {}], filename_prefix: ["STRING", { default: "ComfyUI" }] } },
  },
};

/**
 * 复现「MOSS-文生图-扁平版 UI 件 named 与位置数组冲突」：
 *   - KSampler（普通节点）：widgets_values 位置数组 [seed,"fixed",50,3,"euler","simple",1]
 *     与冲突 named {seed:999,steps:25,cfg:2.5,sampler_name:"er_sde"} 并存 → 位置数组优先；
 *   - TextGenerate（动态组合节点）：位置数组与 named 冲突 → named 优先。
 */
const F_UI_WIDGETS = {
  nodes: [
    {
      id: 3,
      type: "KSampler",
      pos: [0, 0],
      inputs: [],
      widgets_values: [12345, "fixed", 50, 3, "euler", "simple", 1],
      widgets_values_named: { seed: 999, steps: 25, cfg: 2.5, sampler_name: "er_sde" },
    },
    {
      id: 4,
      type: "TextGenerate",
      pos: [0, 200],
      inputs: [],
      widgets_values: ["WRONG prompt from position", 111, "off", 0.1, 9],
      widgets_values_named: {
        prompt: "named prompt",
        max_length: 512,
        sampling_mode: "on",
        temperature: 0.7,
        top_k: 64,
      },
    },
    { id: 5, type: "SaveImage", pos: [300, 100], inputs: [], widgets_values: ["Krea2/out"] },
  ],
  links: [],
};

/** 读真实 state 与 workflow-meta；缺任一/无法解析返回 null（第三方环境走 SKIP，不算 FAIL）。 */
function readStateAndMeta() {
  if (!existsSync(REAL_STATE_INDEX)) return null;
  let stateDoc;
  try { stateDoc = JSON.parse(readFileSync(REAL_STATE_INDEX, "utf8")); } catch { return null; }
  const stateList = Array.isArray(stateDoc)
    ? stateDoc
    : (stateDoc && Array.isArray(stateDoc.workflows) ? stateDoc.workflows : []);
  if (!stateList.length) return null;
  const metaPath = join(REAL_STATE, "workflow-meta.json");
  let metaDoc = null;
  if (existsSync(metaPath)) {
    try { metaDoc = JSON.parse(readFileSync(metaPath, "utf8")); } catch { metaDoc = null; }
  }
  const metaItems = metaDoc
    ? (Array.isArray(metaDoc) ? metaDoc : (Array.isArray(metaDoc.items) ? metaDoc.items : []))
    : [];
  return { stateList, metaDoc, metaItems };
}

/**
 * scripts/ui2api.mjs 是带 CLI 顶层副作用的脚本（不能直接 import），
 * 这里把它的常量 + 辅助函数 + widgetInputsOf 切出来在 node 里求值，直接跑它的那一份实现。
 */
function buildUi2ApiWidgetFn() {
  const p = join(ROOT, "scripts", "ui2api.mjs");
  if (!existsSync(p)) return null;
  const src = readFileSync(p, "utf8");
  const start = src.indexOf("const WIDGET_SCALARS = new Set(");
  const fn = extractFunctionSource(src, "widgetInputsOf");
  if (start < 0 || !fn) return null;
  const at = src.indexOf(fn, start);
  if (at < 0) return null;
  try {
    // eslint-disable-next-line no-new-func
    const factory = new Function(`${src.slice(start, at + fn.length)}; return widgetInputsOf;`);
    return { fn: factory(), src: fn };
  } catch {
    return null;
  }
}

function runF4IndexChecks(ctx) {
  const indexPath = join(ROOT, "index.js");
  if (!existsSync(indexPath)) {
    skip("F4 index.js rebuildMetaIfStale", "index.js 不存在");
    return;
  }
  const src = readFileSync(indexPath, "utf8");
  const body = extractFunctionSource(src, "rebuildMetaIfStale");
  check("F4 index.js 存在 rebuildMetaIfStale", !!body);
  if (body) {
    check(
      "F4 rebuildMetaIfStale 把 state/workflows.json mtime 纳入判据（noteNewest(WF_FILE())）",
      /await\s+noteNewest\(\s*WF_FILE\(\)\s*\)/.test(body),
      "未找到 await noteNewest(WF_FILE())",
    );
    const reM = /const\s+ONE_LEVEL_WF_DIR\s*=\s*\/(.+?)\/[a-z]*\s*;/.exec(body);
    let ok = false;
    let detail = "未找到 ONE_LEVEL_WF_DIR 正则";
    if (reM) {
      try {
        const re = new RegExp(reM[1], "i");
        const a = re.test("D:\\vibe-coding\\生图\\工作流库");
        const b = re.test("D:\\ComfyUI\\ComfyUI_windows_portable\\ComfyUI\\user\\default\\workflows");
        const c = re.test("D:\\ComfyUI");
        ok = a && b && !c;
        detail = `工作流库=${a} user/default/workflows=${b} 普通目录=${c}`;
      } catch (e) {
        detail = `正则不可求值：${e.message}`;
      }
    }
    check(
      "F4 rebuildMetaIfStale 一层子目录判据覆盖 工作流库 与 user/default/workflows（不误吞普通目录）",
      ok,
      detail,
    );
    check(
      "F4 rebuildMetaIfStale 递归一层收子目录 .json（withFileTypes、跳过 .bak、noteNewest(join(full, ent.name))）",
      /readdir\(\s*full\s*,\s*\{\s*withFileTypes\s*:\s*true\s*\}\s*\)/.test(body)
        && body.includes("/\\.json$/i")
        && body.includes("/\\.bak/i")
        && /noteNewest\(\s*join\(\s*full\s*,\s*ent\.name\s*\)\s*\)/.test(body),
      "源码未匹配到一层 readdir + .json/.bak 过滤 + noteNewest(join(full, ent.name))",
    );
  }
  // 运行时轻量核对：meta 不得早于 state/workflows.json 与全部登记源工作流（否则快照已陈旧 / 下次 boot 会重建）
  if (!ctx) {
    skip("F4 meta 新鲜度", "state 索引不存在，无法比对 mtime");
    return;
  }
  const metaPath = join(REAL_STATE, "workflow-meta.json");
  const mt = (p) => { try { return Math.round(statSync(p).mtimeMs); } catch { return 0; } };
  const metaM = mt(metaPath);
  if (!metaM) {
    skip("F4 meta 新鲜度", `workflow-meta.json 不存在：${metaPath}`);
    return;
  }
  const rows = [{ p: REAL_STATE_INDEX, t: mt(REAL_STATE_INDEX) }];
  for (const e of ctx.stateList) if (e && e.path && existsSync(e.path)) rows.push({ p: e.path, t: mt(e.path) });
  rows.sort((a, b) => b.t - a.t);
  const newest = rows[0] || { p: "", t: 0 };
  check(
    "F4 meta 新鲜度：workflow-meta.json mtime ≥ state/workflows.json 与全部登记源工作流 mtime",
    metaM >= newest.t,
    `meta=${metaM ? new Date(metaM).toISOString() : "无"} < newest=${newest.t ? new Date(newest.t).toISOString() : "无"}（${newest.p}）`,
  );
}

function runF2StateChecks(ctx) {
  const { stateList, metaDoc, metaItems } = ctx;
  const staleVer = stateList.filter((e) => !e || e.analysisVersion !== 3);
  check(
    "F2 state 全量条目 analysisVersion=3",
    staleVer.length === 0,
    staleVer.length
      ? `${staleVer.length} 条不是 3：${staleVer.slice(0, 5).map((e) => `${e && e.id}:${e && e.analysisVersion}`).join(", ")}`
      : "",
  );

  const moss3 = stateList.find((e) => e && e.id === "moss-api-3");
  if (!moss3) {
    skip("F2 moss-api-3 数据", "state 索引里没有 moss-api-3（第三方环境可跳过）");
  } else {
    const d = moss3.defaults || {};
    const sm = moss3.sampler || {};
    check(
      "F2 moss-api-3 state：defaults.steps=50 / cfg=3 / sampler=euler / scheduler=simple",
      d.steps === 50 && d.cfg === 3 && sm.name === "euler" && sm.scheduler === "simple",
      JSON.stringify({ defaults: d, sampler: sm }),
    );
    if (moss3.path && existsSync(moss3.path)) {
      let obj = null;
      try { obj = JSON.parse(readFileSync(moss3.path, "utf8")); } catch { obj = null; }
      const rows = obj
        ? Object.entries(obj).filter(([, n]) => n && /^KSampler/.test(String(n.class_type)))
        : [];
      const ok = rows.some(([, n]) => n.inputs
        && n.inputs.steps === 50 && n.inputs.cfg === 3
        && n.inputs.sampler_name === "euler" && n.inputs.scheduler === "simple");
      check(
        "F2 moss-api-3 源 API 文件 KSampler 已按位置数组重转（steps=50/cfg=3/euler/simple）",
        ok,
        rows.map(([id, n]) => `${id}:${JSON.stringify({
          steps: n.inputs && n.inputs.steps,
          cfg: n.inputs && n.inputs.cfg,
          sampler: n.inputs && n.inputs.sampler_name,
          scheduler: n.inputs && n.inputs.scheduler,
        })}`).join(" | "),
      );
    } else {
      skip("F2 moss-api-3 源 API 文件", `文件不存在：${moss3.path || "(空)"}`);
    }
  }

  if (!metaItems.length) {
    skip("F2 workflow-meta 数据", `workflow-meta.json 不存在或无 items：${join(REAL_STATE, "workflow-meta.json")}`);
    return;
  }
  const metaOf = (id) => metaItems.find((m) => m && m.id === id) || null;

  const m3 = metaOf("moss-api-3");
  if (!m3) {
    skip("F2 moss-api-3 meta", "workflow-meta 无 moss-api-3 条目");
  } else {
    const label = String(m3.label || "");
    const notes = Array.isArray(m3.notes) ? m3.notes.join(" ") : String(m3.notes || "");
    check(
      "F2 moss-api-3 meta.label 含「50步」且不含「25步」",
      /50\s*步/.test(label) && !/25\s*步/.test(label),
      `label=${JSON.stringify(label)}`,
    );
    check(
      "F2 moss-api-3 meta.notes 含重转 / 位置数组说明",
      /(重转|位置数组)/.test(notes),
      `notes=${JSON.stringify(notes).slice(0, 200)}`,
    );
    check("F2 moss-api-3 meta.status=runnable", m3.status === "runnable", `status=${JSON.stringify(m3.status)}`);
  }

  const m12 = metaOf("12-sam-auto-inpaint-fast");
  if (!m12) {
    skip("F2 12-sam-auto-inpaint-fast meta", "workflow-meta 无该条目");
  } else {
    check(
      "F2 12-sam-auto-inpaint-fast meta.label 不再含「不可用」且 status=runnable",
      !/不可用/.test(String(m12.label || "")) && m12.status === "runnable",
      JSON.stringify({ label: m12.label, status: m12.status }),
    );
  }

  const labels = metaItems.map((m) => (m && m.label ? String(m.label) : "")).filter(Boolean);
  const dups = [...new Set(labels.filter((l, i) => labels.indexOf(l) !== i))];
  check("F2 workflow-meta 无重复 label", dups.length === 0, `重复：${JSON.stringify(dups)}`);

  if (metaDoc && Array.isArray(metaDoc.staleLabels)) {
    check(
      "F2 workflow-meta staleLabels 为空（无过期结论性标签）",
      metaDoc.staleLabels.length === 0,
      JSON.stringify(metaDoc.staleLabels).slice(0, 200),
    );
  }
}

const F_KIND_EXPECT = [
  ["moss", "edit"],
  ["moss-api-2", "edit"],
  ["14-sam-clothswap", "edit"],
  ["15-sam-bgswap", "inpaint"],
  ["16-sam-handfix", "inpaint"],
  ["17-auto-undress-low", "inpaint"],
  ["17-auto-undress-up", "inpaint"],
  ["11-krea-i2i", "i2i"],
  ["34-upscale-remacri", "upscale"],
];

function runF3KindBaseModelChecks(ctx) {
  const { stateList, metaItems } = ctx;
  for (const [id, expected] of F_KIND_EXPECT) {
    const entry = stateList.find((e) => e && e.id === id);
    if (!entry) {
      skip(`F3 classifyKind ${id}`, "state 索引里没有该条目（第三方环境可跳过）");
      continue;
    }
    const meta = metaItems.find((m) => m && m.id === id) || {};
    const got = classifyKind(entry, meta);
    check(`F3 classifyKind：${id} → ${expected}`, got === expected, `got=${JSON.stringify(got)}`);
  }
  const e18 = stateList.find((e) => e && e.id === "18-illustrious-checkpoint");
  if (!e18) {
    skip("F3 18-illustrious-checkpoint baseModel", "state 索引里没有该条目（第三方环境可跳过）");
  } else {
    const bm = String(e18.baseModel || "");
    check(
      "F3 18-illustrious-checkpoint baseModel 非空且为 Illustrious / SDXL",
      bm.trim() !== "" && /Illustrious/i.test(bm) && /SDXL/i.test(bm),
      `baseModel=${JSON.stringify(bm)}`,
    );
  }
}

// ── F5：UI 展示型只读控件（ResolutionSelector.preview / RESOLUTION_PREVIEW）不进 widgetOrder / schema / API ──

const F_OI_RESOLUTION = {
  ResolutionSelector: {
    input: {
      required: {
        aspect_ratio: [["1:1 (Square)", "2:3 (Portrait Photo)"], { default: "1:1 (Square)" }],
        megapixels: ["FLOAT", { default: 1, min: 0.1, max: 16 }],
        multiple: ["INT", { default: 8, min: 8, max: 128 }],
      },
      optional: {
        preview: ["RESOLUTION_PREVIEW", {
          socketless: true,
          ratio_widget: "aspect_ratio",
          megapixels_widget: "megapixels",
          multiple_widget: "multiple",
        }],
      },
    },
  },
  SaveImage: { input: { required: { images: ["IMAGE", {}], filename_prefix: ["STRING", { default: "ComfyUI" }] } } },
};

function runF5ResolutionPreviewChecks() {
  // F5a 合成 object_info：判据 / schema / 回转
  const order = widgetOrder(F_OI_RESOLUTION, "ResolutionSelector");
  check(
    "F5 widgetOrder(ResolutionSelector) 不含 UI 展示型只读控件 preview",
    Array.isArray(order) && !order.includes("preview")
      && order.join(",") === "aspect_ratio,megapixels,multiple",
    JSON.stringify(order),
  );
  const schemas = buildSchemas(F_OI_RESOLUTION);
  const widgetNames = schemas.ResolutionSelector && Array.isArray(schemas.ResolutionSelector.widgets)
    ? schemas.ResolutionSelector.widgets.map((w) => w.name)
    : [];
  check(
    "F5 check-canvas-workflows mirror buildSchemas：ResolutionSelector.widgets 不含 preview",
    widgetNames.join(",") === "aspect_ratio,megapixels,multiple",
    JSON.stringify(widgetNames),
  );
  const UI_RES = {
    nodes: [{
      id: 19,
      type: "ResolutionSelector",
      pos: [0, 0],
      inputs: [],
      widgets_values: ["1:1 (Square)", 1, 16],
      widgets_values_named: { aspect_ratio: "1:1 (Square)", megapixels: 1, multiple: 16 },
    }],
    links: [],
  };
  const direct = uiToApi(UI_RES, F_OI_RESOLUTION);
  const dInputs = (direct.api && direct.api["19"] && direct.api["19"].inputs) || {};
  check(
    "F5 uiToApi(ResolutionSelector)：回转不带 preview，位置数组映射正确（aspect_ratio/megapixels=1/multiple=16）",
    !("preview" in dInputs) && dInputs.aspect_ratio === "1:1 (Square)"
      && dInputs.megapixels === 1 && dInputs.multiple === 16,
    JSON.stringify(dInputs),
  );
  const API_RES = {
    "19": { class_type: "ResolutionSelector", inputs: { aspect_ratio: "1:1 (Square)", megapixels: 1, multiple: 16 } },
  };
  try {
    const g = apiToGraph(API_RES, schemas);
    const ui = buildUiExport(g, schemas);
    const rsUi = (ui.nodes || []).find((n) => n && n.type === "ResolutionSelector");
    const back = uiToApi(ui, F_OI_RESOLUTION);
    const bInputs = (back.api && back.api["19"] && back.api["19"].inputs) || {};
    check(
      "F5 API→UI→API 回转（ResolutionSelector）：UI widgets_values 不含 preview 空位且回 API 不带 preview",
      !!rsUi && Array.isArray(rsUi.widgets_values) && rsUi.widgets_values.length === 3
        && !("preview" in bInputs) && bInputs.multiple === 16 && bInputs.megapixels === 1,
      JSON.stringify({ widgets_values: rsUi && rsUi.widgets_values, back: bInputs }),
    );
  } catch (e) {
    check("F5 API→UI→API 回转（ResolutionSelector）不抛异常", false, String(e?.message || e));
  }

  // F5b 真实 object_info 缓存 + 真实 MOSS API 文件（存在才跑，第三方 SKIP）
  const cachePath = join(REAL_STATE, "canvas-object-info.json");
  let realOi = null;
  if (existsSync(cachePath)) {
    try {
      const doc = JSON.parse(readFileSync(cachePath, "utf8"));
      realOi = doc && doc.objectInfo ? doc.objectInfo : doc;
    } catch { realOi = null; }
  }
  if (!realOi) {
    skip("F5 真实 object_info（ResolutionSelector）", `object_info 缓存不存在或不可解析：${cachePath}`);
  } else if (!realOi.ResolutionSelector) {
    skip("F5 真实 object_info（ResolutionSelector）", "缓存里没有 ResolutionSelector（ComfyUI 版本不同）");
  } else {
    const realOrder = widgetOrder(realOi, "ResolutionSelector");
    check(
      "F5 真实 object_info：widgetOrder(ResolutionSelector) 不含 preview",
      Array.isArray(realOrder) && !realOrder.includes("preview")
        && realOrder.includes("aspect_ratio") && realOrder.includes("multiple"),
      JSON.stringify(realOrder),
    );
    const realSchemas = buildSchemas(realOi);
    const realNames = realSchemas.ResolutionSelector && Array.isArray(realSchemas.ResolutionSelector.widgets)
      ? realSchemas.ResolutionSelector.widgets.map((w) => w.name)
      : [];
    check(
      "F5 真实 object_info：mirror schema 的 ResolutionSelector.widgets 不含 preview",
      !realNames.includes("preview") && realNames.includes("aspect_ratio") && realNames.includes("multiple"),
      JSON.stringify(realNames),
    );
  }
  const mossFiles = [
    "D:/ComfyUI/ComfyUI_windows_portable/ComfyUI/user/default/workflows/MOSS-文生图-API.json",
    "D:/ComfyUI/ComfyUI_windows_portable/ComfyUI/user/default/workflows/MOSS-Base版-文生图-API.json",
  ].filter((p) => existsSync(p));
  if (!realOi || !realOi.ResolutionSelector || !mossFiles.length) {
    skip("F5 真实 MOSS API 回转", "真实 MOSS API 文件或可用 object_info（含 ResolutionSelector）不存在（第三方可跳过）");
  } else {
    const realSchemas = buildSchemas(realOi);
    for (const file of mossFiles) {
      const label = basename(file);
      try {
        const raw = JSON.parse(readFileSync(file, "utf8"));
        const g = apiToGraph(raw, realSchemas);
        const ui = buildUiExport(g, realSchemas);
        const back = uiToApi(ui, realOi);
        const rows = Object.entries(back.api || {}).filter(([, n]) => n && n.class_type === "ResolutionSelector");
        check(
          `F5 真实回转 ${label}：ResolutionSelector 输入不带 preview`,
          rows.length > 0 && rows.every(([, n]) => n.inputs && !("preview" in n.inputs)),
          JSON.stringify(rows),
        );
      } catch (e) {
        check(`F5 真实回转 ${label} 不抛异常`, false, String(e?.message || e).slice(0, 200));
      }
    }
  }

  // F5c 静态：四处统一带 UI 展示型只读控件判据
  const staticChecks = [
    ["lib/canvas-uiapi.js widgetOrder", "lib/canvas-uiapi.js", "widgetOrder"],
    ["scripts/ui2api.mjs widgetOrder", "scripts/ui2api.mjs", "widgetOrder"],
    ["client.js canvasBuildSchemas", "client.js", "canvasBuildSchemas"],
    ["scripts/check-canvas-workflows.mjs buildSchemas", "scripts/check-canvas-workflows.mjs", "buildSchemas"],
  ];
  for (const [label, rel, fnName] of staticChecks) {
    const p = join(ROOT, rel);
    if (!existsSync(p)) {
      skip(`F5 静态判据 ${label}`, `${rel} 不存在`);
      continue;
    }
    const body = extractFunctionSource(readFileSync(p, "utf8"), fnName);
    const hasRule = !!body && /ratio_widget/.test(body) && /RESOLUTION_PREVIEW/.test(body);
    check(
      `F5 静态：${label} 带 UI 展示型只读控件判据（ratio_widget / RESOLUTION_PREVIEW）`,
      hasRule,
      body ? "函数体未命中 ratio_widget 或 RESOLUTION_PREVIEW" : `未找到函数 ${fnName}`,
    );
  }
}

function runFChecks() {
  // ── F1. uiToApi 普通节点位置数组优先 / 动态组合节点 named 为准 ─────────────
  const out = uiToApi(F_UI_WIDGETS, F_OI);
  const ks = out && out.api && out.api["3"] ? (out.api["3"].inputs || {}) : {};
  check(
    "F1 uiToApi 普通节点（KSampler）：位置数组优先 → seed=12345/steps=50/cfg=3/euler/simple/denoise=1",
    ks.seed === 12345 && ks.steps === 50 && ks.cfg === 3
      && ks.sampler_name === "euler" && ks.scheduler === "simple" && ks.denoise === 1,
    JSON.stringify(ks),
  );
  check(
    "F1 uiToApi 普通节点：冲突 named（25/2.5/er_sde/999）未覆盖位置值，且不产出 control_after_generate",
    ks.steps !== 25 && ks.cfg !== 2.5 && ks.sampler_name !== "er_sde" && ks.seed !== 999
      && !("control_after_generate" in ks),
    JSON.stringify(ks),
  );
  const tg = out && out.api && out.api["4"] ? (out.api["4"].inputs || {}) : {};
  check(
    "F1 uiToApi 动态组合节点（TextGenerate / COMFY_DYNAMICCOMBO_V3）：named 为准 → prompt/max_length/sampling_mode/temperature/top_k",
    tg.prompt === "named prompt" && tg.max_length === 512 && tg.sampling_mode === "on"
      && tg.temperature === 0.7 && tg.top_k === 64,
    JSON.stringify(tg),
  );
  check(
    "F1 uiToApi 动态组合节点：冲突位置值未泄漏",
    tg.prompt !== "WRONG prompt from position" && tg.max_length !== 111 && tg.sampling_mode !== "off",
    JSON.stringify(tg),
  );
  const img = out && out.api && out.api["5"] ? (out.api["5"].inputs || {}) : {};
  check("F1 uiToApi SaveImage：filename_prefix 取位置数组值", img.filename_prefix === "Krea2/out", JSON.stringify(img));

  // 与 scripts/ui2api.mjs（CLI 自带一份纯函数）同步 + 行为一致
  const uiapiPath = join(ROOT, "lib", "canvas-uiapi.js");
  const fnA = existsSync(uiapiPath) ? extractFunctionSource(readFileSync(uiapiPath, "utf8"), "widgetInputsOf") : "";
  const w2 = buildUi2ApiWidgetFn();
  const norm = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").replace(/\s+/g, " ").trim();
  check(
    "F1 lib/canvas-uiapi.js 与 scripts/ui2api.mjs 的 widgetInputsOf 同步（判据逐字一致）",
    !!fnA && !!w2 && norm(fnA) === norm(w2.src),
    `uiapi=${fnA.length} ui2api=${w2 ? w2.src.length : 0}`,
  );
  check("F1 scripts/ui2api.mjs 的 widgetInputsOf 可离线求值", !!w2);
  if (w2) {
    const ks2 = w2.fn(F_UI_WIDGETS.nodes[0], "KSampler", F_OI);
    check(
      "F1 ui2api.mjs：普通节点位置数组优先（steps=50/cfg=3/euler/simple/seed=12345）",
      ks2.seed === 12345 && ks2.steps === 50 && ks2.cfg === 3
        && ks2.sampler_name === "euler" && ks2.scheduler === "simple" && ks2.denoise === 1,
      JSON.stringify(ks2),
    );
    const tg2 = w2.fn(F_UI_WIDGETS.nodes[1], "TextGenerate", F_OI);
    check(
      "F1 ui2api.mjs：动态组合节点以 named 为准",
      tg2.prompt === "named prompt" && tg2.max_length === 512 && tg2.sampling_mode === "on"
        && tg2.temperature === 0.7 && tg2.top_k === 64,
      JSON.stringify(tg2),
    );
  }

  // ── F5. UI 展示型只读控件（ResolutionSelector.preview）不进 widgetOrder/schema/API ──
  runF5ResolutionPreviewChecks();

  // ── F2/F3/F4：真实 state / meta（第三方缺文件时 SKIP）────────────────────
  const ctx = readStateAndMeta();
  runF4IndexChecks(ctx);
  if (!ctx) {
    skip("F2 状态与数据", `state 索引不存在或为空：${REAL_STATE_INDEX}`);
    skip("F3 classifyKind / baseModel", `state 索引不存在或为空：${REAL_STATE_INDEX}`);
    return;
  }
  runF2StateChecks(ctx);
  runF3KindBaseModelChecks(ctx);
}

// ════════════════════════════════════════════════════════════════════
// main
// ════════════════════════════════════════════════════════════════════

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), "pbx-wf-warnings-"));
  try {
    await runSyntheticChecks(tmpDir);
    await runRealChecks();
    runClientChecks();
    runFChecks();
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  console.log(`\nRESULT ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error("FAIL check-workflow-warnings 异常：", e);
  process.exit(1);
});
