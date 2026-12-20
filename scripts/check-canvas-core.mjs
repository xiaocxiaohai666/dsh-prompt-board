#!/usr/bin/env node
/**
 * check-canvas-core.mjs —— 画布 Host 核心库（canvas-uiapi / canvas-templates / canvas-models + catalog）离线自检
 *
 * 纯离线：不联网、不依赖 ComfyUI 运行（所有网络走注入的 fetchImpl）；
 * 临时目录用 os.tmpdir()，跑完即删。
 *
 * 用法：node scripts/check-canvas-core.mjs
 * 退出码：全部通过 0；任一断言失败 1。
 *
 * 可选部分：若本机存在工作流库原图（D:/vibe-coding/生图/工作流库/...）与 LoRA 磁盘目录，
 * 额外做静态一致性断言；不存在则打印 SKIP，不算失败。
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { uiToApi, widgetOrder, UI_ONLY, UI_STATE_INPUTS } from "../lib/canvas-uiapi.js";
import { FAMILY_IDS, TEMPLATES, buildQuickPrompt, getTemplates } from "../lib/canvas-templates.js";
import { createCanvasModels } from "../lib/canvas-models.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const CATALOG_PATH = join(ROOT, "data", "canvas-catalog.json");
const DESCRIPTIONS = JSON.parse(readFileSync(join(ROOT, "data", "canvas-descriptions.json"), "utf8"));
const WORKFLOW_LIB = "D:/vibe-coding/生图/工作流库";
const LORA_MODELS_DIR = "D:/ComfyUI/ComfyUI_windows_portable/ComfyUI/models/loras";

const TMP_ROOT = mkdtempSync(join(tmpdir(), "pbx-canvas-core-"));

let passCount = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passCount += 1;
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures.push({ name, error: e });
    const text = String(e?.stack || e);
    console.error(`FAIL  ${name}`);
    console.error(text.split("\n").slice(0, 8).map((l) => `      ${l}`).join("\n"));
  }
}

function skip(name, reason) {
  console.log(`SKIP  ${name}（${reason}）`);
}

let CATALOG_MEMO = null;
function catalogJson() {
  if (!CATALOG_MEMO) CATALOG_MEMO = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
  return CATALOG_MEMO;
}

/** 执行 fn 并返回抛出的 err.code（不抛返回 null）。 */
function codeOf(fn) {
  try {
    fn();
  } catch (e) {
    return e && e.code ? e.code : `NO_CODE:${e && e.message}`;
  }
  return null;
}

/**
 * 悬空引用不变量：api 里任何形如 [refId, slot] 的连线输入，refId 必须在 api 的 key 里存在
 * （"-10"/"-20" 这类子图外部引用除外）。用来兜底断言 uiToApi 不再产出指向已跳过节点
 * （Reroute / mode 2 / mode 4 / UI-only / 不存在节点等）的悬空引用。
 */
function assertNoDanglingRefs(api) {
  const isExternal = (v) => (typeof v === "number" && v < 0) || (typeof v === "string" && /^-\d+$/.test(v));
  for (const [nodeId, node] of Object.entries(api || {})) {
    for (const [inputName, value] of Object.entries((node && node.inputs) || {})) {
      if (!Array.isArray(value) || value.length !== 2) continue;
      const [refId, slot] = value;
      if (typeof refId !== "string" && typeof refId !== "number") continue;
      if (typeof slot !== "number" || !Number.isInteger(slot)) continue;
      if (isExternal(refId)) continue;
      assert.ok(
        Object.prototype.hasOwnProperty.call(api, String(refId)),
        `悬空引用：节点 ${nodeId}.${inputName} 指向不存在的节点 ${JSON.stringify(refId)}（slot ${slot}）`,
      );
    }
  }
}

const isRandomSeed = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 2 ** 32;

// ════════════════════════════════════════════════════════════════════
// 1. 模板
// ════════════════════════════════════════════════════════════════════

async function testTemplates() {
  await check("templates: 4 个模板的 id / family / negativeSupport / defaults", () => {
    assert.deepEqual(FAMILY_IDS, ["qwen-image-2.1", "moss-image", "krea2", "sd15"]);
    assert.equal(TEMPLATES.length, 4);
    const byId = new Map(TEMPLATES.map((t) => [t.id, t]));
    const expected = {
      "qwen-image-2.1/t2i": ["qwen-image-2.1", true, { width: 832, height: 1216, steps: 25, cfg: 3, sampler: "er_sde", scheduler: "beta", denoise: 1 }],
      "moss-image/t2i": ["moss-image", false, { width: 1024, height: 1024, steps: 50, cfg: 3, sampler: "euler", scheduler: "simple", denoise: 1 }],
      "krea2/t2i": ["krea2", false, { width: 832, height: 1216, steps: 8, cfg: 1, sampler: "euler", scheduler: "simple", denoise: 1 }],
      "sd15/t2i": ["sd15", true, { width: 832, height: 1216, steps: 30, cfg: 7, sampler: "euler_ancestral", scheduler: "normal", denoise: 1 }],
    };
    assert.equal(byId.size, 4);
    for (const [id, [family, neg, defaults]] of Object.entries(expected)) {
      const t = byId.get(id);
      assert.ok(t, `缺少模板 ${id}`);
      assert.equal(t.family, family);
      assert.equal(t.negativeSupport, neg);
      assert.deepEqual(t.defaults, defaults);
      assert.equal(typeof t.label, "string");
      assert.ok(t.label.length > 0, `${id} 缺 label`);
    }
    // getTemplates 返回结构化克隆，改坏返回值不影响模块级 TEMPLATES
    const copy = getTemplates();
    assert.equal(copy.length, 4);
    copy[0].defaults.width = 1;
    copy.push({ bogus: true });
    assert.equal(getTemplates().length, 4);
    assert.equal(getTemplates()[0].defaults.width, 832);
  });

  await check("templates/qwen: 无 LoRA 节点链与关键 inputs", () => {
    const { api, warnings, templateId, family } = buildQuickPrompt(
      {
        templateId: "qwen-image-2.1/t2i",
        family: "qwen-image-2.1",
        base: { family: "qwen-image-2.1", model: "qwen-image-2.1-UC-Q4_K_M.gguf" },
        prompt: { positive: "正", negative: "负" },
        loras: [],
        sampler: { width: 832, height: 1216, steps: 25, cfg: 3, sampler: "er_sde", scheduler: "beta", seed: 42, denoise: 1 },
        output: { prefix: "pbx_test" },
      },
      catalogJson(),
    );
    assert.deepEqual(warnings, []);
    assert.equal(templateId, "qwen-image-2.1/t2i");
    assert.equal(family, "qwen-image-2.1");
    assert.deepEqual(Object.keys(api).sort(), ["1", "2", "3", "4", "5", "6", "7", "8"]);
    assert.deepEqual(api["1"], { class_type: "UnetLoaderGGUF", inputs: { unet_name: "qwen-image-2.1-UC-Q4_K_M.gguf" } });
    assert.deepEqual(api["2"], { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_8b_int8_convrot.safetensors", type: "qwen_image", device: "default" } });
    assert.deepEqual(api["3"], { class_type: "VAELoader", inputs: { vae_name: "qwen_image_2.1_vae_bf16.safetensors" } });
    assert.deepEqual(api["4"], { class_type: "TextEncodeQwenImage21", inputs: { clip: ["2", 0], prompt: "正", negative_prompt: "负", resolution: 1024, images: {} } });
    assert.deepEqual(api["5"], { class_type: "EmptySD3LatentImage", inputs: { width: 832, height: 1216, batch_size: 1 } });
    assert.deepEqual(api["6"], {
      class_type: "KSampler",
      inputs: { model: ["1", 0], positive: ["4", 0], negative: ["4", 1], latent_image: ["5", 0], seed: 42, steps: 25, cfg: 3, sampler_name: "er_sde", scheduler: "beta", denoise: 1 },
    });
    assert.deepEqual(api["7"], { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["3", 0] } });
    assert.deepEqual(api["8"], { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "pbx_test" } });
  });

  await check("templates/qwen: LoRA 链 20/21/22 串联、权重 clamp 与默认 1.0、空 name 告警", () => {
    const { api, warnings } = buildQuickPrompt(
      {
        templateId: "qwen-image-2.1/t2i",
        prompt: { positive: "p", negative: "" },
        loras: [
          { name: "Qwen-Image/a.safetensors", weight: 0.7 },
          { name: "Qwen-Image/b.safetensors" },
          { name: "Qwen-Image/c.safetensors", weight: 5 },
          { name: "", weight: 1 },
        ],
        sampler: { seed: 1 },
      },
      catalogJson(),
    );
    assert.deepEqual(api["20"], { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: "Qwen-Image/a.safetensors", strength_model: 0.7 } });
    assert.deepEqual(api["21"], { class_type: "LoraLoaderModelOnly", inputs: { model: ["20", 0], lora_name: "Qwen-Image/b.safetensors", strength_model: 1.0 } });
    assert.deepEqual(api["22"], { class_type: "LoraLoaderModelOnly", inputs: { model: ["21", 0], lora_name: "Qwen-Image/c.safetensors", strength_model: 2 } });
    assert.deepEqual(api["6"].inputs.model, ["22", 0]);
    const keys = Object.keys(api).sort();
    assert.deepEqual(keys, ["1", "2", "20", "21", "22", "3", "4", "5", "6", "7", "8"]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /缺少 name/);
  });

  await check("templates/qwen: 尺寸/steps/cfg/denoise clamp、seed 随机、prefix 默认、sampler 兜底与透传", () => {
    // 上界 + 非法类型 + 随机 seed + 默认 prefix + base.model 缺省取 catalog 第一个
    const s = buildQuickPrompt(
      {
        family: "qwen-image-2.1",
        prompt: {},
        sampler: { width: 100, height: 9999, steps: 0, cfg: 99, sampler: 123, scheduler: null, seed: -1, denoise: 2 },
        output: {},
      },
      catalogJson(),
    );
    assert.equal(s.templateId, "qwen-image-2.1/t2i"); // templateId 缺省由 family 推
    assert.equal(s.api["5"].inputs.width, 96); // 100 向下取 8 的倍数
    assert.equal(s.api["5"].inputs.height, 4096);
    assert.equal(s.api["1"].inputs.unet_name, "qwen-image-2.1-UC-Q4_K_M.gguf"); // base.model 缺省 = catalog models[0]
    const ks = s.api["6"].inputs;
    assert.equal(ks.steps, 1);
    assert.equal(ks.cfg, 30);
    assert.equal(ks.denoise, 1);
    assert.equal(ks.sampler_name, "er_sde"); // 非字符串 → defaults
    assert.equal(ks.scheduler, "beta");
    assert.ok(isRandomSeed(ks.seed), `seed 应为安全随机，实际 ${ks.seed}`);
    assert.equal(s.api["8"].inputs.filename_prefix, "pbx");
    assert.deepEqual(s.warnings, []);

    // 下界 + seed=0 保留 + 字符串 sampler/scheduler 原样透传（不做白名单）
    const s2 = buildQuickPrompt(
      {
        family: "qwen-image-2.1",
        base: { model: "qwen-image-2.1-UC-Q4_K_M.gguf" },
        sampler: { width: 63, height: 65, steps: 999, cfg: -5, sampler: "my_sampler", scheduler: "weird_sched", seed: 0, denoise: -1 },
        output: { prefix: "p" },
      },
      catalogJson(),
    );
    assert.equal(s2.templateId, "qwen-image-2.1/t2i");
    assert.equal(s2.api["5"].inputs.width, 64);
    assert.equal(s2.api["5"].inputs.height, 64);
    assert.equal(s2.api["6"].inputs.steps, 400);
    assert.equal(s2.api["6"].inputs.cfg, 0);
    assert.equal(s2.api["6"].inputs.seed, 0);
    assert.equal(s2.api["6"].inputs.denoise, 0);
    assert.equal(s2.api["6"].inputs.sampler_name, "my_sampler");
    assert.equal(s2.api["6"].inputs.scheduler, "weird_sched");
    assert.equal(s2.api["8"].inputs.filename_prefix, "p");

    // 非整数 / 字符串 seed 都走随机
    for (const bad of [3.5, -1, "123", Number.NaN, null, undefined]) {
      const r = buildQuickPrompt({ family: "qwen-image-2.1", sampler: { seed: bad } }, catalogJson());
      assert.ok(isRandomSeed(r.api["6"].inputs.seed), `seed=${String(bad)} 应随机`);
    }
  });

  await check("templates: 稳定错误码 missing_canvas_state / unknown_template / unknown_base_model", () => {
    const cat = catalogJson();
    assert.equal(codeOf(() => buildQuickPrompt(null, cat)), "missing_canvas_state");
    assert.equal(codeOf(() => buildQuickPrompt(undefined, cat)), "missing_canvas_state");
    assert.equal(codeOf(() => buildQuickPrompt("x", cat)), "missing_canvas_state");
    assert.equal(codeOf(() => buildQuickPrompt([], cat)), "missing_canvas_state");
    assert.equal(codeOf(() => buildQuickPrompt({}, cat)), "missing_canvas_state");
    assert.equal(codeOf(() => buildQuickPrompt({ templateId: "nope/t2i" }, cat)), "unknown_template");
    assert.equal(codeOf(() => buildQuickPrompt({ family: "nope" }, cat)), "unknown_template");
    assert.equal(codeOf(() => buildQuickPrompt({ templateId: "qwen-image-2.1/t2i", family: "moss-image" }, cat)), "unknown_template");
    assert.equal(codeOf(() => buildQuickPrompt({ templateId: "qwen-image-2.1/t2i", family: "qwen-image-2.1", base: { family: "krea2", model: "qwen-image-2.1-UC-Q4_K_M.gguf" } }, cat)), "unknown_template");
    assert.equal(codeOf(() => buildQuickPrompt({ templateId: "qwen-image-2.1/t2i", family: "qwen-image-2.1", base: { model: "not-a-real-model.safetensors" } }, cat)), "unknown_base_model");
    assert.equal(codeOf(() => buildQuickPrompt({ templateId: "moss-image/t2i", base: { model: "nope.safetensors" } }, cat)), "unknown_base_model");
    // 错误对象必须是带 code 的 Error
    let caught = null;
    try { buildQuickPrompt({ templateId: "nope/t2i" }, cat); } catch (e) { caught = e; }
    assert.ok(caught instanceof Error);
    assert.equal(caught.code, "unknown_template");
    // catalog 未提供时不校验 base.model 是否存在
    const noCat = buildQuickPrompt({ templateId: "qwen-image-2.1/t2i", base: { model: "whatever.gguf" } }, undefined);
    assert.equal(noCat.api["1"].inputs.unet_name, "whatever.gguf");
  });

  await check("templates/moss: UNETLoader + ConditioningZeroOut 节点链、选 catalog 第二底模、LoRA 链、负向告警", () => {
    const st = {
      templateId: "moss-image/t2i",
      prompt: { positive: "一个亚洲女性站在窗边，写实照片", negative: "低质量" },
      loras: [{ name: "MOSS/axiom_moss_anime.safetensors", weight: 0.8 }],
      sampler: { width: 1024, height: 1024, steps: 50, cfg: 3, sampler: "euler", scheduler: "simple", seed: 42, denoise: 1 },
      output: { prefix: "moss_t2i" },
    };
    const r = buildQuickPrompt(st, catalogJson());
    assert.equal(r.family, "moss-image");
    assert.equal(r.templateId, "moss-image/t2i");
    assert.deepEqual(Object.keys(r.api).sort(), ["1", "2", "20", "3", "4", "40", "5", "6", "7", "8"]);
    assert.deepEqual(r.api["1"], { class_type: "UNETLoader", inputs: { unet_name: "moss_image_sft_int8_convrot.safetensors", weight_dtype: "default" } });
    assert.deepEqual(r.api["2"], { class_type: "CLIPLoader", inputs: { clip_name: "qwen3.5_9b_w4a8_gptq.safetensors", type: "moss_image", device: "default" } });
    assert.deepEqual(r.api["3"], { class_type: "VAELoader", inputs: { vae_name: "flux2-vae_small.safetensors" } });
    assert.deepEqual(r.api["4"], { class_type: "CLIPTextEncode", inputs: { text: "一个亚洲女性站在窗边，写实照片", clip: ["2", 0] } });
    assert.deepEqual(r.api["5"], { class_type: "ConditioningZeroOut", inputs: { conditioning: ["4", 0] } });
    assert.deepEqual(r.api["6"], { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } });
    assert.deepEqual(r.api["20"], { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: "MOSS/axiom_moss_anime.safetensors", strength_model: 0.8 } });
    assert.deepEqual(r.api["40"], {
      class_type: "KSampler",
      inputs: { model: ["20", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0], seed: 42, steps: 50, cfg: 3, sampler_name: "euler", scheduler: "simple", denoise: 1 },
    });
    assert.deepEqual(r.api["7"], { class_type: "VAEDecode", inputs: { samples: ["40", 0], vae: ["3", 0] } });
    assert.deepEqual(r.api["8"], { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "moss_t2i" } });
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /未接入负向词/);

    // 选 catalog 第二个底模；无 LoRA 时 KSampler.model 直接接 ["1",0]
    const r2 = buildQuickPrompt({ ...st, base: { family: "moss-image", model: "dirtyMoss_v2_int8.safetensors" }, loras: [] }, catalogJson());
    assert.equal(r2.api["1"].inputs.unet_name, "dirtyMoss_v2_int8.safetensors");
    assert.deepEqual(r2.api["40"].inputs.model, ["1", 0]);
    assert.equal(r2.api["20"], undefined);
    assert.equal(r2.warnings.length, 1); // 仍提示 negative 被忽略
  });

  await check("templates/krea2: 默认参数、UNETLoader/clipType=krea2、负向走 ConditioningZeroOut、LoRA 链", () => {
    const r = buildQuickPrompt({ family: "krea2", loras: [] }, catalogJson());
    assert.equal(r.family, "krea2");
    assert.equal(r.templateId, "krea2/t2i");
    assert.deepEqual(r.warnings, []);
    assert.equal(r.api["1"].inputs.unet_name, "krea2_turbo_fp8_scaled.safetensors");
    assert.equal(r.api["1"].inputs.weight_dtype, "default");
    assert.equal(r.api["2"].inputs.clip_name, "qwen3vl_4b_fp8_scaled.safetensors");
    assert.equal(r.api["2"].inputs.type, "krea2");
    assert.equal(r.api["3"].inputs.vae_name, "qwen_image_vae.safetensors");
    assert.equal(r.api["5"].class_type, "ConditioningZeroOut");
    assert.equal(r.api["6"].inputs.width, 832);
    assert.equal(r.api["6"].inputs.height, 1216);
    assert.deepEqual(r.api["40"].inputs, {
      model: ["1", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["6", 0], seed: r.api["40"].inputs.seed, steps: 8, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 1,
    });
    assert.ok(isRandomSeed(r.api["40"].inputs.seed));

    const r2 = buildQuickPrompt(
      {
        templateId: "krea2/t2i",
        prompt: { positive: "一个亚洲女性站在雨后的街道上，随手拍", negative: "不要" },
        loras: [{ name: "Krea2/krea2_darkbrush.safetensors", weight: 0.8 }],
        sampler: { seed: 42 },
      },
      catalogJson(),
    );
    assert.equal(r2.api["20"].class_type, "LoraLoaderModelOnly");
    assert.equal(r2.api["20"].inputs.strength_model, 0.8);
    assert.deepEqual(r2.api["40"].inputs.model, ["20", 0]);
    assert.equal(r2.warnings.length, 1);
    assert.match(r2.warnings[0], /未接入负向词/);
  });

  await check("templates/sd15: CheckpointLoaderSimple 链、不挂 LoRA 并告警、负向支持", () => {
    const r = buildQuickPrompt(
      {
        templateId: "sd15/t2i",
        prompt: { positive: "1girl, solo", negative: "low quality" },
        loras: [{ name: "SD15/add_detail.safetensors", weight: 0.8 }],
        sampler: { width: 832, height: 1216, steps: 30, cfg: 7, sampler: "euler_ancestral", scheduler: "normal", seed: 9911, denoise: 1 },
        output: { prefix: "pbx_sd15" },
      },
      catalogJson(),
    );
    assert.equal(r.family, "sd15");
    assert.deepEqual(Object.keys(r.api).sort(), ["1", "2", "3", "4", "5", "6", "7", "8"]);
    assert.deepEqual(r.api["1"], { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "beretMixReal_v120VAE.safetensors" } });
    assert.deepEqual(r.api["2"], { class_type: "CLIPSetLastLayer", inputs: { clip: ["1", 1], stop_at_clip_layer: -2 } });
    assert.deepEqual(r.api["3"], { class_type: "CLIPTextEncode", inputs: { text: "1girl, solo", clip: ["2", 0] } });
    assert.deepEqual(r.api["4"], { class_type: "CLIPTextEncode", inputs: { text: "low quality", clip: ["2", 0] } });
    assert.deepEqual(r.api["5"], { class_type: "EmptyLatentImage", inputs: { width: 832, height: 1216, batch_size: 1 } });
    assert.deepEqual(r.api["6"], {
      class_type: "KSampler",
      inputs: { model: ["1", 0], positive: ["3", 0], negative: ["4", 0], latent_image: ["5", 0], seed: 9911, steps: 30, cfg: 7, sampler_name: "euler_ancestral", scheduler: "normal", denoise: 1 },
    });
    assert.deepEqual(r.api["7"], { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["1", 2] } });
    assert.deepEqual(r.api["8"], { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "pbx_sd15" } });
    assert.equal(Object.values(r.api).some((n) => n.class_type === "LoraLoaderModelOnly"), false);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /SD1\.5.*LoRA/);

    const r2 = buildQuickPrompt({ family: "sd15", prompt: { positive: "x", negative: "" }, loras: [] }, catalogJson());
    assert.deepEqual(r2.warnings, []); // SD1.5 支持负向，不应有 negative 告警
    assert.equal(r2.api["6"].inputs.steps, 30);
    assert.equal(r2.api["6"].inputs.cfg, 7);
  });
}

// ════════════════════════════════════════════════════════════════════
// 2. uiToApi
// ════════════════════════════════════════════════════════════════════

async function testUiToApi() {
  await check("uiapi: 空图/缺 oi 不抛错", () => {
    assert.deepEqual(uiToApi({}, {}).api, {});
    assert.deepEqual(uiToApi({}, {}).warnings, []);
    const n = uiToApi(null, null);
    assert.deepEqual(n.api, {});
    assert.deepEqual(n.warnings, []);
    assert.ok(UI_ONLY.has("Reroute") && UI_ONLY.has("PrimitiveNode") && UI_ONLY.has("Note"));
    assert.ok(UI_STATE_INPUTS.has("compare_view") && UI_STATE_INPUTS.has("bounding_boxes"));
    assertNoDanglingRefs(uiToApi({}, {}).api);
  });

  await check("uiapi: widgets_values_named 图（oi 为空）→ api", () => {
    const ui = {
      nodes: [
        { id: 1, type: "CLIPLoader", widgets_values_named: { clip_name: "clip.safetensors", type: "qwen_image", device: "default" } },
        { id: 2, type: "TextEncodeQwenImage21", inputs: [{ name: "clip", link: 1 }], widgets_values_named: { prompt: "hi", negative_prompt: "bad", resolution: 1024, images: {} } },
        { id: 3, type: "SaveImage", inputs: [{ name: "images", link: 2 }], widgets_values_named: { filename_prefix: "x" } },
      ],
      links: [
        { id: 1, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 2, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
      ],
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(warnings, []);
    assert.deepEqual(Object.keys(api).sort(), ["1", "2", "3"]);
    assert.deepEqual(api["1"], { class_type: "CLIPLoader", inputs: { clip_name: "clip.safetensors", type: "qwen_image", device: "default" } });
    assert.deepEqual(api["2"], { class_type: "TextEncodeQwenImage21", inputs: { prompt: "hi", negative_prompt: "bad", resolution: 1024, images: {}, clip: ["1", 0] } });
    assert.deepEqual(api["3"], { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: "x" } });
    assertNoDanglingRefs(api);
  });

  await check("uiapi: 位置 widgets_values + oi 顺序对齐 + control_after_generate 跳过", () => {
    const oi = {
      KSampler: {
        input: {
          required: {
            model: ["MODEL"],
            seed: ["INT", { default: 0, control_after_generate: true }],
            steps: ["INT", { default: 20 }],
            cfg: ["FLOAT", { default: 7.0 }],
            sampler_name: [["euler", "er_sde", "dpmpp_2m"]],
            scheduler: [["simple", "normal", "beta"]],
            positive: ["CONDITIONING"],
            negative: ["CONDITIONING"],
            latent_image: ["LATENT"],
            denoise: ["FLOAT", { default: 1.0 }],
          },
        },
      },
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["a.safetensors"]] } } },
      SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", { default: "ComfyUI" }] } } },
    };
    assert.deepEqual(widgetOrder(oi, "KSampler"), ["seed", "__control_after_generate__", "steps", "cfg", "sampler_name", "scheduler", "denoise"]);
    assert.deepEqual(widgetOrder(oi, "CheckpointLoaderSimple"), ["ckpt_name"]); // oi 里有数组类型也算 widget
    assert.deepEqual(widgetOrder(oi, "NoSuchNode"), []);

    const ui = {
      nodes: [
        { id: 1, type: "CheckpointLoaderSimple", widgets_values: ["a.safetensors"] },
        {
          id: 2,
          type: "KSampler",
          widgets_values: [123, "randomize", 20, 7, "euler", "simple", 1],
          inputs: [
            { name: "model", link: 1 },
            { name: "seed", link: null },
            { name: "positive", link: null },
            { name: "negative", link: null },
            { name: "latent_image", link: null },
          ],
        },
        { id: 3, type: "SaveImage", inputs: [{ name: "images", link: 2 }], widgets_values: ["out"] },
      ],
      links: [
        { id: 1, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 2, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
      ],
    };
    // 注意：SaveImage 的 widgetOrder 只含 filename_prefix（images 是 IMAGE，不是 widget）
    const { api, warnings } = uiToApi(ui, oi);
    assert.deepEqual(warnings, []);
    assert.deepEqual(api["1"], { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "a.safetensors" } });
    assert.deepEqual(api["2"], {
      class_type: "KSampler",
      inputs: { seed: 123, steps: 20, cfg: 7, sampler_name: "euler", scheduler: "simple", denoise: 1, model: ["1", 0] },
    });
    assert.equal("__control_after_generate__" in api["2"].inputs, false);
    assert.equal(api["3"].inputs.filename_prefix, "out"); // 位置数组第一项对应唯一 widget filename_prefix
    assert.deepEqual(api["3"].inputs.images, ["2", 0]);
    assertNoDanglingRefs(api);

    // oi 缺失时：纯位置 widgets_values 无法还原（只有 widgets_values_named 可用）
    const noOi = uiToApi(ui, {});
    assert.deepEqual(noOi.api["2"].inputs, { model: ["1", 0] });
    assert.equal("__control_after_generate__" in noOi.api["2"].inputs, false);
    assertNoDanglingRefs(noOi.api);
  });

  await check("uiapi: PrimitiveNode 字面量写入下游；Note/Reroute 跳过", () => {
    const ui = {
      nodes: [
        { id: 1, type: "PrimitiveNode", widgets_values: [777] },
        { id: 2, type: "Note", widgets_values: ["hello"] },
        { id: 3, type: "Reroute" },
        { id: 4, type: "EmptyLatentImage", inputs: [{ name: "width", link: 1 }], widgets_values_named: { height: 1216, batch_size: 1 } },
        { id: 5, type: "SaveImage", inputs: [{ name: "images", link: 2 }] },
      ],
      links: [
        { id: 1, origin_id: 1, origin_slot: 0, target_id: 4, target_slot: 0 },
        { id: 2, origin_id: 4, origin_slot: 0, target_id: 5, target_slot: 0 },
      ],
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(warnings, []);
    assert.deepEqual(Object.keys(api).sort(), ["4", "5"]);
    assert.deepEqual(api["4"], { class_type: "EmptyLatentImage", inputs: { width: 777, height: 1216, batch_size: 1 } });
    assert.deepEqual(api["5"], { class_type: "SaveImage", inputs: { images: ["4", 0] } });
    assertNoDanglingRefs(api);
  });

  await check("uiapi: mode 2/4 跳过并告警；UI_STATE_INPUTS 节点整体丢弃并告警", () => {
    const oi = {
      BBoxEditor: { input: { required: { image: ["IMAGE"], bounding_boxes: ["BOUNDING_BOXES"] } } },
    };
    const ui = {
      nodes: [
        { id: 1, type: "KSampler", mode: 2 },
        { id: 2, type: "KSampler", mode: 4 },
        { id: 3, type: "BBoxEditor" },
        { id: 4, type: "EmptyLatentImage", widgets_values_named: { width: 64 } },
      ],
    };
    const { api, warnings } = uiToApi(ui, oi);
    assert.deepEqual(Object.keys(api), ["4"]);
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /mode=2/);
    assert.match(warnings[1], /mode=4/);
    assert.match(warnings[2], /编辑器状态/);
    assertNoDanglingRefs(api);
  });

  await check("uiapi: 子图展开（外部连线/实例 widget 字面量/输出改写）", () => {
    const ui = {
      nodes: [
        { id: 2, type: "CLIPLoader", widgets_values_named: { clip_name: "qwen3vl_8b_int8_convrot.safetensors", type: "qwen_image", device: "default" } },
        {
          id: 10,
          type: "sg-test",
          inputs: [
            { name: "prompt_text", link: 11 },
            { name: "seed_in", link: null },
          ],
          widgets_values: [null, 777],
        },
        { id: 20, type: "SaveImage", inputs: [{ name: "images", link: 21 }], widgets_values_named: { filename_prefix: "sg" } },
      ],
      links: [
        { id: 11, origin_id: 2, origin_slot: 0, target_id: 10, target_slot: 0 },
        { id: 21, origin_id: 10, origin_slot: 0, target_id: 20, target_slot: 0 },
      ],
      definitions: {
        subgraphs: [
          {
            id: "sg-test",
            inputs: [{ name: "prompt_text" }, { name: "seed_in" }],
            outputs: [{ name: "OUT", linkIds: [3] }],
            nodes: [
              {
                id: 1,
                type: "InnerNode",
                inputs: [
                  { name: "clip", link: 1 },
                  { name: "text", link: 2 },
                ],
                widgets_values_named: { foo: 1 },
              },
            ],
            links: [
              { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0 },
              { id: 2, origin_id: -10, origin_slot: 1, target_id: 1, target_slot: 1 },
              { id: 3, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 },
            ],
          },
        ],
      },
    };
    const { api, warnings, subgraphOut } = uiToApi(ui, {});
    assert.deepEqual(warnings, []);
    assert.deepEqual(Object.keys(api).sort(), ["10/1", "2", "20"]);
    assert.deepEqual(api["2"], {
      class_type: "CLIPLoader",
      inputs: { clip_name: "qwen3vl_8b_int8_convrot.safetensors", type: "qwen_image", device: "default" },
    });
    // 子图内部：clip 来自外部连线（节点 2），text 来自实例 widgets_values 的字面量 777
    assert.deepEqual(api["10/1"], { class_type: "InnerNode", inputs: { foo: 1, clip: ["2", 0], text: 777 } });
    // 外层对子图输出的引用 ["10", 0] 被改写到内部真实节点 ["10/1", 0]
    assert.deepEqual(api["20"], { class_type: "SaveImage", inputs: { images: ["10/1", 0], filename_prefix: "sg" } });
    if (subgraphOut instanceof Map) {
      assert.deepEqual(subgraphOut.get("10::0"), ["10/1", 0]);
    }
    assertNoDanglingRefs(api);
  });
}

// ════════════════════════════════════════════════════════════════════
// 2b. uiToApi 长尾 / 边界控件
// ════════════════════════════════════════════════════════════════════

async function testUiToApiLongTail() {
  await check("uiapi 长尾控件：AUTOGROW / forceInput 不作 widget；combo+BOOLEAN/COLOR/INT/FLOAT/STRING(multiline) 顺序对齐", () => {
    // object_info 合成 fixture：
    // - forceInput: true 的输入（即使是 FLOAT 这类可当 widget 的类型）只当连线口，不占 widgets_values 位置
    // - AUTOGROW 是一组自动增长的连线口，不占 widgets_values 位置
    // - 旧式 combo 是「数组类型」；STRING 带 multiline 仍是普通 STRING widget
    const oi = {
      LongTailNode: {
        input: {
          required: {
            clip: ["CLIP", { forceInput: true }],
            cfg_scale: ["FLOAT", { forceInput: true }],
            images: ["AUTOGROW,IMAGE"],
            sampler: [["euler", "er_sde", "dpmpp_2m"]],
            steps: ["INT", { default: 20 }],
            cfg: ["FLOAT", { default: 7.0 }],
            enabled: ["BOOLEAN", { default: false }],
            tint: ["COLOR", { default: "#ffffff" }],
            prompt: ["STRING", { multiline: true }],
          },
          optional: {
            extra: ["STRING", { default: "" }],
          },
        },
      },
      LoadImage: { input: { required: { image: [["a.png", "b.png"]] } } },
      CLIPLoader: {
        input: {
          required: {
            clip_name: [["clip.safetensors"]],
            type: ["COMBO", { options: ["qwen_image", "stable_diffusion"] }],
          },
        },
      },
    };

    // forceInput 的 clip / cfg_scale 与 AUTOGROW 的 images 都不应出现在 widgetOrder 里
    assert.deepEqual(widgetOrder(oi, "LongTailNode"), [
      "sampler", "steps", "cfg", "enabled", "tint", "prompt", "extra",
    ]);

    const ui = {
      nodes: [
        { id: 1, type: "LoadImage", widgets_values_named: { image: "a.png" } },
        { id: 2, type: "CLIPLoader", widgets_values_named: { clip_name: "clip.safetensors", type: "qwen_image" } },
        {
          id: 3,
          type: "LongTailNode",
          // 位置数组里只有 widget 的值，且顺序与 widgetOrder 一致（forceInput / AUTOGROW 不占位）
          widgets_values: ["er_sde", 30, 5.5, false, "#ff0000", "line one\nline two", "opt"],
          inputs: [
            { name: "clip", link: 1 },
            { name: "cfg_scale", link: 3 },
            { name: "images", link: 2 },
          ],
        },
      ],
      links: [
        { id: 1, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
        { id: 2, origin_id: 1, origin_slot: 0, target_id: 3, target_slot: 2 },
        { id: 3, origin_id: 2, origin_slot: 1, target_id: 3, target_slot: 1 },
      ],
    };
    const { api, warnings } = uiToApi(ui, oi);
    assert.deepEqual(warnings, []);
    assert.deepEqual(api["3"], {
      class_type: "LongTailNode",
      inputs: {
        sampler: "er_sde",
        steps: 30,
        cfg: 5.5,
        enabled: false,
        tint: "#ff0000",
        prompt: "line one\nline two",
        extra: "opt",
        clip: ["2", 0],
        cfg_scale: ["2", 1],
        images: ["1", 0],
      },
    });
    // BOOLEAN 的 false 是合法取值：不能因为 falsy 被丢掉或替换成默认值
    assert.equal(api["3"].inputs.enabled, false);
    assert.equal("clip" in api["3"].inputs && Array.isArray(api["3"].inputs.clip), true);
    assert.equal(Array.isArray(api["3"].inputs.images), true);
    assertNoDanglingRefs(api);
  });

  await check("uiapi 自定义控件类型：COMBO / COMFY_ / widgetType / socketless 视为 widget 且不串位", () => {
    const oi = {
      CustomWidgets: {
        input: {
          required: {
            knob: ["INT", { widgetType: "MY_KNOB" }], // 自定义 widgetType → widget
            sampler: ["COMBO", { options: ["a", "b"] }], // 新式 combo
            dyn: ["COMFY_DYNAMICCOMBO_V3", { options: ["x"] }], // COMFY_ 前缀的动态组合控件 → widget
            inline: ["MY_OPAQUE_TYPE", { socketless: true }], // socketless → widget
            gadget: ["MY_TYPE", { widgetType: "COMBO_style" }], // 非标类型 + widgetType → widget
            model: ["MODEL"], // 普通连线口，不占 widgets_values 位置
            unknown_socket: ["SOME_EXTENSION_SOCKET"], // 未知类型且无 widgetType → 连线口
          },
        },
      },
    };
    assert.deepEqual(widgetOrder(oi, "CustomWidgets"), ["knob", "sampler", "dyn", "inline", "gadget"]);

    const ui = {
      nodes: [
        { id: 2, type: "Upstream", widgets_values_named: { foo: 1 } },
        {
          id: 1,
          type: "CustomWidgets",
          widgets_values: [7, "b", { mode: "x", n: 2 }, "lit", "gadget-v"],
          inputs: [
            { name: "model", link: 1 },
            { name: "unknown_socket", link: 2 },
          ],
        },
      ],
      links: [
        { id: 1, origin_id: 2, origin_slot: 0, target_id: 1, target_slot: 0 },
        { id: 2, origin_id: 2, origin_slot: 0, target_id: 1, target_slot: 1 },
      ],
    };
    const { api, warnings } = uiToApi(ui, oi);
    assert.deepEqual(warnings, []);
    assert.deepEqual(api["1"], {
      class_type: "CustomWidgets",
      inputs: {
        knob: 7,
        sampler: "b",
        dyn: { mode: "x", n: 2 },
        inline: "lit",
        gadget: "gadget-v",
        model: ["2", 0],
        unknown_socket: ["2", 0],
      },
    });
    assertNoDanglingRefs(api);
  });

  await check("uiapi 未知命名控件：不在 object_info 里的键原样保留为字面量输入（不崩溃）；未知类型位置值丢弃", () => {
    const oi = {
      SomeNode: { input: { required: { known: ["STRING", { default: "d" }] } } },
    };
    const ui = {
      nodes: [
        // named 里有 oi 完全没有的键 weird
        { id: 1, type: "SomeNode", widgets_values_named: { known: "k", weird: "x" } },
        // 节点类型在 oi 里完全不存在
        { id: 2, type: "TotallyUnknownType", widgets_values_named: { a: 1, b: "two" } },
        // 类型不存在且只有位置数组：键名无法还原
        { id: 3, type: "UnknownPositional", widgets_values: ["p", "q"] },
      ],
      links: [],
    };
    const { api, warnings } = uiToApi(ui, oi);
    assert.deepEqual(warnings, []);
    // 当前实现：widgets_values_named 是权威键值映射，直接 Object.entries 写入 inputs，
    // 不按 object_info 过滤/校验。未知键 weird 因此原样成为字面量输入（不丢弃、不崩溃）；
    // 服务端是否拒绝这个多余输入由 ComfyUI 校验阶段决定，这里只钉住转换器行为。
    assert.deepEqual(api["1"], { class_type: "SomeNode", inputs: { known: "k", weird: "x" } });
    assert.deepEqual(api["2"], { class_type: "TotallyUnknownType", inputs: { a: 1, b: "two" } });
    // 当前边界：类型不在 object_info 且只有位置 widgets_values 时，widgetOrder 为空，
    // 控件值全部丢弃（不崩溃），只保留连线口输入。
    assert.deepEqual(api["3"], { class_type: "UnknownPositional", inputs: {} });
    assertNoDanglingRefs(api);
  });

  await check("uiapi mode 2/4、Reroute 与 UI-only 节点不计入；其余保留；PrimitiveNode 字面量写入下游", () => {
    const ui = {
      nodes: [
        { id: 1, type: "LoadImage", mode: 2, widgets_values_named: { image: "muted.png" } },
        { id: 2, type: "KSampler", mode: 4, widgets_values_named: { seed: 1 } },
        { id: 3, type: "Reroute" },
        { id: 4, type: "PrimitiveNode", widgets_values: [512] },
        {
          id: 5,
          type: "EmptyLatentImage",
          inputs: [{ name: "width", link: 3 }],
          widgets_values_named: { height: 768, batch_size: 1 },
        },
        { id: 6, type: "PreviewBridge" },
        { id: 7, type: "MarkdownNote", widgets_values: ["note"] },
        { id: 8, type: "SaveImage", inputs: [{ name: "images", link: 4 }] },
      ],
      links: [
        { id: 3, origin_id: 4, origin_slot: 0, target_id: 5, target_slot: 0 },
        { id: 4, origin_id: 5, origin_slot: 0, target_id: 8, target_slot: 0 },
      ],
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(Object.keys(api).sort(), ["5", "8"]);
    for (const skipped of ["1", "2", "3", "4", "6", "7"]) assert.equal(api[skipped], undefined, `节点 ${skipped} 不应出现在 api 里`);
    // 只有 mode 2 / mode 4 各记一条 warning；Reroute / PreviewBridge / MarkdownNote 等 UI-only 静默跳过
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /跳过 1（LoadImage，mode=2/);
    assert.match(warnings[1], /跳过 2（KSampler，mode=4/);
    // PrimitiveNode 4 的 512 直接写进下游 width，不产出节点
    assert.deepEqual(api["5"], { class_type: "EmptyLatentImage", inputs: { height: 768, batch_size: 1, width: 512 } });
    assert.deepEqual(api["8"], { class_type: "SaveImage", inputs: { images: ["5", 0] } });
    assertNoDanglingRefs(api);
  });
}

// ════════════════════════════════════════════════════════════════════
// 2b-2. uiToApi 嵌套子图（3 层嵌套 / 输出追溯 / 旁路静音 / 循环定义 / links 双形态）
// ════════════════════════════════════════════════════════════════════

async function testUiToApiSubgraphNested() {
  await check("uiapi 嵌套子图：3 层嵌套 + 同层普通节点前缀 + 外层 widget 字面量透传 + Reroute/嵌套输出递归", () => {
    const ui = {
      nodes: [
        { id: 1, type: "CLIPLoader", outputs: [{ name: "CLIP", type: "CLIP" }], widgets_values_named: { clip_name: "x" } },
        {
          id: 10,
          type: "sg-outer",
          inputs: [{ name: "clip_in", type: "CLIP", link: 11 }, { name: "seed_in", type: "INT", link: null }],
          widgets_values: [null, 5],
          outputs: [{ name: "OUT", type: "*", links: [21] }],
        },
        { id: 20, type: "SaveImage", inputs: [{ name: "images", link: 21 }], widgets_values_named: { filename_prefix: "sg" } },
      ],
      links: [
        { id: 11, origin_id: 1, origin_slot: 0, target_id: 10, target_slot: 0 },
        { id: 21, origin_id: 10, origin_slot: 0, target_id: 20, target_slot: 0 },
      ],
      definitions: {
        subgraphs: [
          {
            id: "sg-inner",
            inputs: [{ name: "clip" }, { name: "seed" }],
            outputs: [{ name: "OUT" }],
            nodes: [
              {
                id: 1,
                type: "InnerNode",
                inputs: [{ name: "clip", link: 1 }, { name: "seed", link: 2 }],
                widgets_values_named: { foo: 1 },
                outputs: [{ name: "OUT", type: "*" }],
              },
            ],
            links: [
              { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0 },
              { id: 2, origin_id: -10, origin_slot: 1, target_id: 1, target_slot: 1 },
              { id: 3, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 },
            ],
          },
          {
            id: "sg-mid",
            inputs: [{ name: "clip" }, { name: "seed" }],
            outputs: [{ name: "OUT" }],
            nodes: [
              {
                id: 2,
                type: "sg-inner",
                inputs: [{ name: "clip", link: 1 }, { name: "seed", link: 2 }],
                // 实例自己的 widget 值应被外层经 -10 传下来的来源覆盖
                widgets_values: [999, 999],
                outputs: [{ name: "OUT", type: "*", links: [3] }],
              },
              { id: 5, type: "Reroute", inputs: [{ name: "", type: "*", link: 3 }], outputs: [{ name: "", type: "*", links: [4] }] },
            ],
            links: [
              { id: 1, origin_id: -10, origin_slot: 0, target_id: 2, target_slot: 0 },
              { id: 2, origin_id: -10, origin_slot: 1, target_id: 2, target_slot: 1 },
              { id: 3, origin_id: 2, origin_slot: 0, target_id: 5, target_slot: 0 },
              { id: 4, origin_id: 5, origin_slot: 0, target_id: -20, target_slot: 0 },
            ],
          },
          {
            id: "sg-outer",
            inputs: [{ name: "clip_in" }, { name: "seed_in" }],
            outputs: [{ name: "OUT" }],
            nodes: [
              {
                id: 7,
                type: "PassNode",
                inputs: [{ name: "clip", link: 1 }],
                outputs: [{ name: "OUT", type: "*", links: [2] }],
              },
              {
                id: 8,
                type: "sg-mid",
                inputs: [{ name: "clip", link: 2 }, { name: "seed", link: 3 }],
                widgets_values: [888, 888],
                outputs: [{ name: "OUT", type: "*", links: [4] }],
              },
            ],
            links: [
              { id: 1, origin_id: -10, origin_slot: 0, target_id: 7, target_slot: 0 },
              { id: 2, origin_id: 7, origin_slot: 0, target_id: 8, target_slot: 0 },
              { id: 3, origin_id: -10, origin_slot: 1, target_id: 8, target_slot: 1 },
              { id: 4, origin_id: 8, origin_slot: 0, target_id: -20, target_slot: 0 },
            ],
          },
        ],
      },
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(warnings, []);
    assert.deepEqual(Object.keys(api).sort(), ["1", "10/7", "10/8/2/1", "20"]);
    assert.deepEqual(api["1"], { class_type: "CLIPLoader", inputs: { clip_name: "x" } });
    // 同层普通节点 7 的来源是外层 -10/0（节点 1），内部节点 8/2/1 引用节点 7 时必须带当前层前缀
    assert.deepEqual(api["10/7"], { class_type: "PassNode", inputs: { clip: ["1", 0] } });
    assert.deepEqual(api["10/8/2/1"], {
      class_type: "InnerNode",
      inputs: { foo: 1, clip: ["10/7", 0], seed: 5 },
    });
    // 输出经 mid 的 Reroute、inner 实例输出、外层实例输出三层递归解析到真正叶子
    assert.deepEqual(api["20"], { class_type: "SaveImage", inputs: { images: ["10/8/2/1", 0], filename_prefix: "sg" } });
    assertNoDanglingRefs(api);
  });

  await check("uiapi 嵌套实例输出作为同层普通节点/兄弟实例输入（前缀 + 输出映射递归）", () => {
    const ui = {
      nodes: [
        { id: 10, type: "sg-producer", outputs: [{ name: "y", type: "*", links: [21, 31] }] },
        { id: 20, type: "sg-consumer", inputs: [{ name: "img", link: 21 }], outputs: [{ name: "y", type: "*", links: [32] }] },
        {
          id: 30,
          type: "Sink",
          inputs: [{ name: "a", link: 31 }, { name: "b", link: 32 }],
        },
      ],
      links: [
        { id: 21, origin_id: 10, origin_slot: 0, target_id: 20, target_slot: 0 },
        { id: 31, origin_id: 10, origin_slot: 0, target_id: 30, target_slot: 0 },
        { id: 32, origin_id: 20, origin_slot: 0, target_id: 30, target_slot: 1 },
      ],
      definitions: {
        subgraphs: [
          {
            id: "sg-producer",
            inputs: [],
            outputs: [{ name: "y" }],
            nodes: [{ id: 1, type: "Producer", outputs: [{ name: "OUT", type: "*" }] }],
            links: [{ id: 1, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 }],
          },
          {
            id: "sg-consumer",
            inputs: [{ name: "img" }],
            outputs: [{ name: "y" }],
            nodes: [{ id: 1, type: "Inner", inputs: [{ name: "img", link: 1 }], outputs: [{ name: "OUT", type: "*" }] }],
            links: [
              { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0 },
              { id: 2, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 },
            ],
          },
        ],
      },
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(warnings, []);
    assert.deepEqual(Object.keys(api).sort(), ["10/1", "20/1", "30"]);
    // 兄弟实例 10 的输出喂给实例 20 的输入：必须引用 "10/1" 而不是裸 "1"
    assert.deepEqual(api["20/1"], { class_type: "Inner", inputs: { img: ["10/1", 0] } });
    assert.deepEqual(api["30"], {
      class_type: "Sink",
      inputs: { a: ["10/1", 0], b: ["20/1", 0] },
    });
    assertNoDanglingRefs(api);
  });

  await check("uiapi 子图输出映射：Primitive 字面量内联 / Reroute 透传 / mode 4 旁路 / mode 2 静音断开", () => {
    const ui = {
      nodes: [
        { id: 10, type: "sg-out", outputs: [{ name: "w0", type: "*" }, { name: "w1", type: "*" }, { name: "w2", type: "IMAGE" }, { name: "w3", type: "IMAGE" }] },
        {
          id: 20,
          type: "Consumer",
          inputs: [
            { name: "a", link: 21 },
            { name: "b", link: 22 },
            { name: "c", link: 23 },
            { name: "d", link: 24 },
          ],
          widgets_values_named: { keep: "x" },
        },
      ],
      links: [
        { id: 21, origin_id: 10, origin_slot: 0, target_id: 20, target_slot: 0 },
        { id: 22, origin_id: 10, origin_slot: 1, target_id: 20, target_slot: 1 },
        { id: 23, origin_id: 10, origin_slot: 2, target_id: 20, target_slot: 2 },
        { id: 24, origin_id: 10, origin_slot: 3, target_id: 20, target_slot: 3 },
      ],
      definitions: {
        subgraphs: [
          {
            id: "sg-out",
            inputs: [],
            outputs: [{ name: "w0" }, { name: "w1" }, { name: "w2" }, { name: "w3" }],
            nodes: [
              { id: 1, type: "PrimitiveNode", widgets_values: [640] },
              { id: 2, type: "PrimitiveNode", widgets_values: [7] },
              { id: 3, type: "Reroute", inputs: [{ name: "", type: "*", link: 2 }], outputs: [{ name: "", type: "*" }] },
              { id: 5, type: "LoadImage", outputs: [{ name: "IMAGE", type: "IMAGE" }], widgets_values_named: { image: "a.png" } },
              {
                id: 4,
                type: "BypassNode",
                mode: 4,
                inputs: [{ name: "image", type: "IMAGE", link: 3 }],
                outputs: [{ name: "IMAGE", type: "IMAGE" }],
              },
              { id: 6, type: "MutedNode", mode: 2, outputs: [{ name: "IMAGE", type: "IMAGE" }] },
            ],
            links: [
              { id: 1, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 },
              { id: 2, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
              { id: 3, origin_id: 5, origin_slot: 0, target_id: 4, target_slot: 0 },
              { id: 4, origin_id: 3, origin_slot: 0, target_id: -20, target_slot: 1 },
              { id: 5, origin_id: 4, origin_slot: 0, target_id: -20, target_slot: 2 },
              { id: 6, origin_id: 6, origin_slot: 0, target_id: -20, target_slot: 3 },
            ],
          },
        ],
      },
    };
    const oi = { Consumer: { input: { required: { a: ["INT"], b: ["INT"], c: ["IMAGE"] }, optional: { d: ["IMAGE"] } } } };
    const { api, warnings } = uiToApi(ui, oi);
    assert.deepEqual(Object.keys(api).sort(), ["10/5", "20"]);
    assert.deepEqual(api["10/5"], { class_type: "LoadImage", inputs: { image: "a.png" } });
    assert.deepEqual(api["20"], {
      class_type: "Consumer",
      inputs: { keep: "x", a: 640, b: 7, c: ["10/5", 0] },
    });
    assert.equal("d" in api["20"].inputs, false);
    assert.ok(warnings.some((w) => /跳过 10\/4（BypassNode，mode=4/.test(w)));
    assert.ok(warnings.some((w) => /跳过 10\/6（MutedNode，mode=2/.test(w)));
    assert.ok(warnings.some((w) => /20\.d.*已静音（mode=2）/.test(w)));
    assertNoDanglingRefs(api);
  });

  await check("uiapi 子图实例自身 mode 4 旁路透传 / mode 2 静音断开（下游告警说明子图实例）", () => {
    const ui = {
      nodes: [
        { id: 1, type: "LoadImage", outputs: [{ name: "IMAGE", type: "IMAGE" }], widgets_values_named: { image: "in.png" } },
        {
          id: 2,
          type: "sg-x",
          mode: 4,
          inputs: [{ name: "images", type: "IMAGE", link: 1 }],
          outputs: [{ name: "OUT", type: "IMAGE", links: [2] }],
        },
        { id: 4, type: "sg-x", mode: 2, inputs: [{ name: "images", type: "IMAGE", link: 3 }], outputs: [{ name: "OUT", type: "IMAGE", links: [4] }] },
        { id: 3, type: "SaveImage", inputs: [{ name: "images", link: 2 }] },
        { id: 5, type: "SaveImage", inputs: [{ name: "images", link: 4 }] },
      ],
      links: [
        { id: 1, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 2, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
        { id: 3, origin_id: 1, origin_slot: 0, target_id: 4, target_slot: 0 },
        { id: 4, origin_id: 4, origin_slot: 0, target_id: 5, target_slot: 0 },
      ],
      definitions: {
        subgraphs: [
          {
            id: "sg-x",
            inputs: [{ name: "images" }],
            outputs: [{ name: "OUT" }],
            nodes: [{ id: 1, type: "Inner", inputs: [{ name: "images", link: 1 }], outputs: [{ name: "OUT", type: "IMAGE" }] }],
            links: [
              { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0 },
              { id: 2, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 },
            ],
          },
        ],
      },
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(Object.keys(api).sort(), ["1", "3", "5"]);
    // 实例 2 被旁路：输出按同类型输入透传到节点 1
    assert.deepEqual(api["3"], { class_type: "SaveImage", inputs: { images: ["1", 0] } });
    // 实例 4 被静音：下游 5.images 断开并告警，且原因是子图实例被静音
    assert.equal("images" in api["5"].inputs, false);
    assert.ok(warnings.some((w) => /跳过子图实例 2（sg-x，mode=4）：已旁路/.test(w)));
    assert.ok(warnings.some((w) => /跳过子图实例 4（sg-x，mode=2）：已静音/.test(w)));
    assert.ok(warnings.some((w) => /节点 5\.images 的来源不可用.*子图实例 4.*已静音（mode=2）/.test(w)));
    assertNoDanglingRefs(api);
  });

  await check("uiapi 子图定义递归防环：自引用与 A→B→A 都告警并安全跳过，不无限递归", () => {
    const selfUi = {
      nodes: [
        { id: 10, type: "sg-self", outputs: [{ name: "OUT", type: "*" }] },
        { id: 20, type: "SaveImage", inputs: [{ name: "images", link: 21 }] },
      ],
      links: [{ id: 21, origin_id: 10, origin_slot: 0, target_id: 20, target_slot: 0 }],
      definitions: {
        subgraphs: [
          {
            id: "sg-self",
            inputs: [],
            outputs: [{ name: "OUT" }],
            nodes: [
              { id: 1, type: "sg-self", outputs: [{ name: "OUT", type: "*" }] },
              { id: 2, type: "LeafSelf", outputs: [{ name: "OUT", type: "*" }] },
            ],
            links: [{ id: 1, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 }],
          },
        ],
      },
    };
    const selfRes = uiToApi(selfUi, {});
    assert.ok(selfRes.warnings.some((w) => /子图定义循环引用/.test(w) && /跳过子图实例/.test(w)));
    assert.equal("images" in selfRes.api["20"].inputs, false);
    assert.ok(selfRes.warnings.some((w) => /20\.images.*循环引用/.test(w)));
    assertNoDanglingRefs(selfRes.api);
    assert.deepEqual(Object.keys(selfRes.api).sort(), ["10/2", "20"]);

    const mutualUi = {
      nodes: [
        { id: 10, type: "sg-a", outputs: [{ name: "OUT", type: "*" }] },
        { id: 20, type: "SaveImage", inputs: [{ name: "images", link: 21 }] },
      ],
      links: [{ id: 21, origin_id: 10, origin_slot: 0, target_id: 20, target_slot: 0 }],
      definitions: {
        subgraphs: [
          {
            id: "sg-a",
            inputs: [],
            outputs: [{ name: "OUT" }],
            nodes: [
              { id: 1, type: "sg-b", outputs: [{ name: "OUT", type: "*" }] },
              { id: 2, type: "LeafA", outputs: [{ name: "OUT", type: "*" }] },
            ],
            links: [{ id: 1, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 }],
          },
          {
            id: "sg-b",
            inputs: [],
            outputs: [{ name: "OUT" }],
            nodes: [{ id: 1, type: "sg-a", outputs: [{ name: "OUT", type: "*" }] }],
            links: [{ id: 1, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 }],
          },
        ],
      },
    };
    const mutualRes = uiToApi(mutualUi, {});
    assert.ok(mutualRes.warnings.some((w) => /循环引用/.test(w) && /sg-a → sg-b → sg-a/.test(w)));
    assert.equal("images" in mutualRes.api["20"].inputs, false);
    assertNoDanglingRefs(mutualRes.api);
    assert.deepEqual(Object.keys(mutualRes.api).sort(), ["10/2", "20"]);
  });

  await check("uiapi links 数组/对象双形态 + 字符串节点 id + 子图输出直接来自 -10/嵌套字面量输出", () => {
    const ui = {
      nodes: [
        { id: "p", type: "Source", outputs: [{ name: "OUT", type: "*", links: ["l1", "lp", "lx"] }] },
        { id: "inst", type: "sg-arr", inputs: [{ name: "x", link: "l1" }], outputs: [{ name: "OUT", type: "*", links: ["l2"] }] },
        { id: "inst2", type: "sg-pass", inputs: [{ name: "x", link: "lp" }], outputs: [{ name: "OUT", type: "*", links: ["lp3"] }] },
        { id: "inst3", type: "sg-lit", outputs: [{ name: "OUT", type: "*", links: ["lx3"] }] },
        {
          id: "sink",
          type: "Sink",
          inputs: [
            { name: "images", link: "l2" },
            { name: "images2", link: "lp3" },
            { name: "width", link: "lx3" },
          ],
          widgets_values_named: { keep: 1 },
        },
      ],
      links: [
        ["l1", "p", 0, "inst", 0, "*"],
        ["lp", "p", 0, "inst2", 0, "*"],
        ["lx", "p", 0, "inst3", 0, "*"], // 未使用，仅占位
        ["l2", "inst", 0, "sink", 0, "*"],
        ["lp3", "inst2", 0, "sink", 1, "*"],
        ["lx3", "inst3", 0, "sink", 2, "*"],
      ],
      definitions: {
        subgraphs: [
          {
            id: "sg-arr",
            inputs: [{ name: "x" }],
            outputs: [{ name: "y" }],
            nodes: [{ id: "n1", type: "Echo", inputs: [{ name: "x", link: 10 }], outputs: [{ name: "OUT", type: "*" }] }],
            links: [
              [10, -10, 0, "n1", 0, "*"],
              [11, "n1", 0, -20, 0, "*"],
            ],
          },
          {
            id: "sg-pass",
            inputs: [{ name: "x" }],
            outputs: [{ name: "y" }],
            nodes: [],
            links: [["lp2", -10, 0, "-20", 0, "*"]],
          },
          {
            id: "sg-lit",
            inputs: [],
            outputs: [{ name: "y" }],
            nodes: [
              { id: "lit", type: "PrimitiveNode", widgets_values: [42] },
              { id: "m", type: "sg-lit2", outputs: [{ name: "OUT", type: "*" }] },
            ],
            links: [
              ["la", "lit", 0, -20, 0, "*"],
              ["lb", "m", 0, -20, 1, "*"],
            ],
          },
          {
            id: "sg-lit2",
            inputs: [],
            outputs: [{ name: "y" }],
            nodes: [{ id: "lit", type: "PrimitiveNode", widgets_values: [43] }],
            links: [["lc", "lit", 0, -20, 0, "*"]],
          },
        ],
      },
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(warnings, []);
    assert.deepEqual(api["inst/n1"], { class_type: "Echo", inputs: { x: ["p", 0] } });
    assert.deepEqual(api["sink"], {
      class_type: "Sink",
      inputs: { keep: 1, images: ["inst/n1", 0], images2: ["p", 0], width: 42 },
    });
    assertNoDanglingRefs(api);
    // 嵌套字面量输出：sg-lit 的第二个输出来自 sg-lit2 内部 PrimitiveNode 43
    const litUi = {
      nodes: [
        { id: 10, type: "sg-lit", outputs: [{ name: "a", type: "*" }, { name: "b", type: "*" }] },
        { id: 20, type: "Sink", inputs: [{ name: "a", link: 21 }, { name: "b", link: 22 }] },
      ],
      links: [
        { id: 21, origin_id: 10, origin_slot: 0, target_id: 20, target_slot: 0 },
        { id: 22, origin_id: 10, origin_slot: 1, target_id: 20, target_slot: 1 },
      ],
      definitions: ui.definitions,
    };
    const litRes = uiToApi(litUi, {});
    assert.deepEqual(litRes.api["20"].inputs, { a: 42, b: 43 });
    assertNoDanglingRefs(litRes.api);
  });
}

// ════════════════════════════════════════════════════════════════════
// 2c. uiToApi 悬空引用修复（Reroute 透传 / mode 4 旁路透传 / mode 2 静音断开 / 其它丢弃来源断开）
// ════════════════════════════════════════════════════════════════════

async function testUiToApiDanglingSources() {
  // ── 用例 A：PrimitiveNode → Reroute → EmptyLatentImage.width ──
  await check("uiapi 悬空修复 A：PrimitiveNode → Reroute → EmptyLatentImage.width 解析为字面量，无悬空引用", () => {
    const ui = {
      nodes: [
        { id: 1, type: "PrimitiveNode", widgets_values: [640] },
        { id: 3, type: "Reroute", inputs: [{ name: "", type: "*", link: 1 }] },
        {
          id: 5,
          type: "EmptyLatentImage",
          inputs: [{ name: "width", type: "INT", link: 2 }],
          widgets_values_named: { height: 768, batch_size: 1 },
        },
      ],
      links: [
        { id: 1, origin_id: 1, origin_slot: 0, target_id: 3, target_slot: 0 },
        { id: 2, origin_id: 3, origin_slot: 0, target_id: 5, target_slot: 0 },
      ],
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(warnings, []); // Reroute 静默跳过，透传后不应多出告警
    assert.deepEqual(Object.keys(api), ["5"]);
    assert.equal(api["5"].inputs.width, 640);
    assert.equal(Array.isArray(api["5"].inputs.width), false);
    assert.deepEqual(api["5"].inputs, { height: 768, batch_size: 1, width: 640 });
    // 不能残留 ["3", 0] 这种指向 Reroute 的悬空引用
    assert.equal(JSON.stringify(api).includes('"3"'), false);
    assertNoDanglingRefs(api);
  });

  // ── 用例 B：多级 Reroute 链 ──
  await check("uiapi 悬空修复 B：LoadImage → Reroute → Reroute → VAEEncode.pixels 跨多级解析到真实来源", () => {
    const ui = {
      nodes: [
        { id: 1, type: "LoadImage", widgets_values_named: { image: "a.png" } },
        { id: 2, type: "Reroute", inputs: [{ name: "", type: "IMAGE", link: 11 }] },
        { id: 3, type: "Reroute", inputs: [{ name: "", type: "IMAGE", link: 12 }] },
        { id: 4, type: "VAEEncode", inputs: [{ name: "pixels", type: "IMAGE", link: 13 }, { name: "vae", type: "VAE", link: null }] },
      ],
      links: [
        { id: 11, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 12, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
        { id: 13, origin_id: 3, origin_slot: 0, target_id: 4, target_slot: 0 },
      ],
    };
    const { api, warnings } = uiToApi(ui, {});
    assert.deepEqual(warnings, []);
    assert.deepEqual(Object.keys(api).sort(), ["1", "4"]);
    assert.deepEqual(api["4"].inputs.pixels, ["1", 0]);
    assert.equal("2" in api, false);
    assert.equal("3" in api, false);
    assertNoDanglingRefs(api);
  });

  // ── 用例 C：mode 4 旁路透传 ──
  await check("uiapi 悬空修复 C：mode 4 旁路按输出口类型透传同类输入（链式 / Primitive 字面量 / 同类缺失回退 / 无可透传断开）", () => {
    // C1：PassX 的输入顺序是 y(INT) 在前、x(STRING) 在后；下游引用 STRING 输出 → 必须挑中 x，而不是第一个
    const ui1 = {
      nodes: [
        { id: 1, type: "TextSource", widgets_values_named: { text: "hello" } },
        { id: 5, type: "IntSource", widgets_values_named: { n: 7 } },
        {
          id: 2,
          type: "PassX",
          mode: 4,
          inputs: [
            { name: "y", type: "INT", link: 12 },
            { name: "x", type: "STRING", link: 11 },
          ],
          outputs: [{ name: "out", type: "STRING" }],
        },
        {
          id: 3,
          type: "PassY",
          mode: 4,
          inputs: [{ name: "x", type: "STRING", link: 13 }],
          outputs: [{ name: "out", type: "STRING" }],
        },
        { id: 4, type: "TextSink", inputs: [{ name: "text", type: "STRING", link: 14 }] },
      ],
      links: [
        { id: 11, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 1 },
        { id: 12, origin_id: 5, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 13, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
        { id: 14, origin_id: 3, origin_slot: 0, target_id: 4, target_slot: 0 },
      ],
    };
    const r1 = uiToApi(ui1, {});
    assert.deepEqual(Object.keys(r1.api).sort(), ["1", "4", "5"]);
    assert.deepEqual(r1.api["4"].inputs.text, ["1", 0]); // 两级旁路链式透传到上游 TextSource
    assert.equal(r1.warnings.length, 2); // 仅 PassX / PassY 各自一条 mode=4 跳过告警
    for (const w of r1.warnings) assert.match(w, /mode=4/);
    assertNoDanglingRefs(r1.api);

    // C2：上游是 PrimitiveNode → 旁路透传后必须是字面量
    const ui2 = {
      nodes: [
        { id: 1, type: "PrimitiveNode", widgets_values: [123] },
        { id: 2, type: "PassX", mode: 4, inputs: [{ name: "x", type: "STRING", link: 11 }], outputs: [{ name: "out", type: "STRING" }] },
        { id: 3, type: "TextSink", inputs: [{ name: "text", type: "STRING", link: 12 }] },
      ],
      links: [
        { id: 11, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 12, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
      ],
    };
    const r2 = uiToApi(ui2, {});
    assert.deepEqual(Object.keys(r2.api), ["3"]);
    assert.deepEqual(r2.api["3"].inputs, { text: 123 });
    assert.equal(r2.warnings.length, 1);
    assert.match(r2.warnings[0], /跳过 2（PassX，mode=4/);
    assertNoDanglingRefs(r2.api);

    // C3：找不到同类型输入时退而取第一个有 link 的输入
    const ui3 = {
      nodes: [
        { id: 1, type: "SourceA", widgets_values_named: { a: "up" } },
        { id: 2, type: "PassX", mode: 4, inputs: [{ name: "x", type: "INT", link: 11 }], outputs: [{ name: "out", type: "STRING" }] },
        { id: 3, type: "TextSink", inputs: [{ name: "text", type: "STRING", link: 12 }] },
      ],
      links: [
        { id: 11, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 12, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
      ],
    };
    const r3 = uiToApi(ui3, {});
    assert.deepEqual(r3.api["3"].inputs.text, ["1", 0]);
    assert.equal(r3.warnings.length, 1);
    assert.match(r3.warnings[0], /mode=4/);
    assertNoDanglingRefs(r3.api);

    // C4：旁路节点没有任何已连线输入 → 断开下游输入并告警
    const ui4 = {
      nodes: [
        { id: 1, type: "PassX", mode: 4, inputs: [{ name: "x", type: "STRING", link: null }], outputs: [{ name: "out", type: "STRING" }] },
        { id: 2, type: "TextSink", inputs: [{ name: "text", type: "STRING", link: 11 }] },
      ],
      links: [{ id: 11, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 }],
    };
    const r4 = uiToApi(ui4, {});
    assert.deepEqual(Object.keys(r4.api), ["2"]);
    assert.equal("text" in r4.api["2"].inputs, false);
    assert.equal(r4.warnings.length, 2);
    assert.match(r4.warnings[0], /跳过 1（PassX，mode=4/);
    assert.match(r4.warnings[1], /没有可透传的输入/);
    assert.match(r4.warnings[1], /必填输入断开，请检查/);
    assertNoDanglingRefs(r4.api);
  });

  // ── 用例 D：mode 2 静音断开 + 可选/必填告警措辞 ──
  await check("uiapi 悬空修复 D：mode 2 静音节点下游输入断开并告警（必填 vs 可选措辞）", () => {
    const oi1 = {
      SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", { default: "ComfyUI" }] } } },
    };
    // D1：上游 → KSampler(mode 2) → SaveImage.images（必填）
    const ui1 = {
      nodes: [
        { id: 1, type: "LoadImage", widgets_values_named: { image: "a.png" } },
        { id: 2, type: "KSampler", mode: 2, inputs: [{ name: "latent_image", type: "LATENT", link: 11 }] },
        { id: 3, type: "SaveImage", inputs: [{ name: "images", type: "IMAGE", link: 12 }], widgets_values_named: { filename_prefix: "out" } },
      ],
      links: [
        { id: 11, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 12, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
      ],
    };
    const r1 = uiToApi(ui1, oi1);
    assert.deepEqual(Object.keys(r1.api).sort(), ["1", "3"]);
    assert.equal("images" in r1.api["3"].inputs, false); // 断开，不进 api
    assert.equal(r1.api["3"].inputs.filename_prefix, "out"); // 其它输入保留
    assert.equal(r1.warnings.length, 2);
    assert.match(r1.warnings[0], /跳过 2（KSampler，mode=2/);
    assert.match(r1.warnings[1], /已静音/);
    assert.match(r1.warnings[1], /必填输入断开，请检查/);
    assert.equal(JSON.stringify(r1.api).includes('"2"'), false); // 不能残留 ["2", 0]
    assertNoDanglingRefs(r1.api);

    // D2：可选的连线输入被静音来源断开 → warning 写明「可选输入已断开」
    const oi2 = {
      OptionalConsumer: {
        input: {
          required: { prompt: ["STRING", { default: "" }] },
          optional: { image: ["IMAGE"] },
        },
      },
    };
    const ui2 = {
      nodes: [
        { id: 1, type: "KSampler", mode: 2 },
        { id: 2, type: "OptionalConsumer", inputs: [{ name: "image", type: "IMAGE", link: 12 }], widgets_values_named: { prompt: "p" } },
      ],
      links: [{ id: 12, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 }],
    };
    const r2 = uiToApi(ui2, oi2);
    assert.deepEqual(Object.keys(r2.api), ["2"]);
    assert.equal("image" in r2.api["2"].inputs, false); // 可选输入断开后不写，ComfyUI 用默认值
    assert.equal(r2.api["2"].inputs.prompt, "p");
    assert.equal(r2.warnings.length, 2);
    assert.match(r2.warnings[0], /跳过 1（KSampler，mode=2/);
    assert.match(r2.warnings[1], /已静音/);
    assert.match(r2.warnings[1], /可选输入已断开/);
    assert.match(r2.warnings[1], /ComfyUI 将使用默认值/);
    assertNoDanglingRefs(r2.api);
  });

  // ── 用例 F：其它被丢弃来源（UI-only / UI_STATE_INPUTS / 不存在节点）与环保护 ──
  await check("uiapi 悬空修复 F：UI-only、编辑器状态丢弃节点、不存在节点作为来源均断开并告警；Reroute / mode 4 环断开", () => {
    const oi = {
      BBoxEditor: { input: { required: { image: ["IMAGE"], bounding_boxes: ["BOUNDING_BOXES"] } } },
      SaveImage: { input: { required: { images: ["IMAGE"] } } },
      SinkWithOpt: { input: { required: { x: ["STRING"] }, optional: { image: ["IMAGE"] } } },
    };
    // F1：PreviewBridge（UI-only）→ SinkWithOpt.image（optional）
    const f1 = uiToApi({
      nodes: [
        { id: 1, type: "PreviewBridge" },
        { id: 2, type: "SinkWithOpt", inputs: [{ name: "image", type: "IMAGE", link: 11 }], widgets_values_named: { x: "keep" } },
      ],
      links: [{ id: 11, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 }],
    }, oi);
    assert.deepEqual(Object.keys(f1.api), ["2"]);
    assert.equal("image" in f1.api["2"].inputs, false);
    assert.equal(f1.api["2"].inputs.x, "keep");
    assert.equal(f1.warnings.length, 1);
    assert.match(f1.warnings[0], /纯 UI 节点/);
    assert.match(f1.warnings[0], /可选输入已断开/);
    assertNoDanglingRefs(f1.api);

    // F2：BBoxEditor（UI_STATE_INPUTS 必填 → 整体丢弃）→ SaveImage.images（required）
    const f2 = uiToApi({
      nodes: [
        { id: 1, type: "BBoxEditor" },
        { id: 2, type: "SaveImage", inputs: [{ name: "images", type: "IMAGE", link: 11 }], widgets_values_named: { filename_prefix: "out" } },
      ],
      links: [{ id: 11, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 }],
    }, oi);
    assert.deepEqual(Object.keys(f2.api), ["2"]);
    assert.equal("images" in f2.api["2"].inputs, false);
    assert.equal(f2.api["2"].inputs.filename_prefix, "out");
    assert.equal(f2.warnings.length, 2);
    assert.match(f2.warnings[0], /编辑器状态/); // 节点 1 整体丢弃的跳过告警
    assert.match(f2.warnings[1], /编辑器状态，已被丢弃/);
    assert.match(f2.warnings[1], /必填输入断开，请检查/);
    assertNoDanglingRefs(f2.api);

    // F3：link 指向本层不存在的节点 → 断开
    const f3 = uiToApi({
      nodes: [{ id: 2, type: "SaveImage", inputs: [{ name: "images", type: "IMAGE", link: 11 }], widgets_values_named: {} }],
      links: [{ id: 11, origin_id: 99, origin_slot: 0, target_id: 2, target_slot: 0 }],
    }, oi);
    assert.deepEqual(Object.keys(f3.api), ["2"]);
    assert.equal("images" in f3.api["2"].inputs, false);
    assert.equal(f3.warnings.length, 1);
    assert.match(f3.warnings[0], /来源节点 99 不存在/);
    assert.match(f3.warnings[0], /必填输入断开，请检查/);
    assertNoDanglingRefs(f3.api);

    // F4：Reroute 环（R1 ← R2 ← R1）→ 断开并告警「连线成环」
    const f4 = uiToApi({
      nodes: [
        { id: 1, type: "Reroute", inputs: [{ name: "", type: "*", link: 11 }] },
        { id: 2, type: "Reroute", inputs: [{ name: "", type: "*", link: 12 }] },
        { id: 3, type: "SaveImage", inputs: [{ name: "images", type: "IMAGE", link: 13 }], widgets_values_named: {} },
      ],
      links: [
        { id: 11, origin_id: 2, origin_slot: 0, target_id: 1, target_slot: 0 },
        { id: 12, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 13, origin_id: 1, origin_slot: 0, target_id: 3, target_slot: 0 },
      ],
    }, oi);
    assert.deepEqual(Object.keys(f4.api), ["3"]);
    assert.equal("images" in f4.api["3"].inputs, false);
    assert.equal(f4.warnings.length, 1);
    assert.match(f4.warnings[0], /连线成环/);
    assert.match(f4.warnings[0], /必填输入断开，请检查/);
    assertNoDanglingRefs(f4.api);

    // F5：mode 4 旁路环（P1 ← P2 ← P1）→ 断开并告警「连线成环」
    const f5 = uiToApi({
      nodes: [
        { id: 1, type: "PassX", mode: 4, inputs: [{ name: "x", type: "STRING", link: 11 }], outputs: [{ name: "out", type: "STRING" }] },
        { id: 2, type: "PassY", mode: 4, inputs: [{ name: "x", type: "STRING", link: 12 }], outputs: [{ name: "out", type: "STRING" }] },
        { id: 3, type: "SinkWithOpt", inputs: [{ name: "x", type: "STRING", link: 13 }], widgets_values_named: {} },
      ],
      links: [
        { id: 11, origin_id: 2, origin_slot: 0, target_id: 1, target_slot: 0 },
        { id: 12, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 13, origin_id: 1, origin_slot: 0, target_id: 3, target_slot: 0 },
      ],
    }, oi);
    assert.deepEqual(Object.keys(f5.api), ["3"]);
    assert.equal("x" in f5.api["3"].inputs, false);
    assert.equal(f5.warnings.length, 3); // 2 条 mode=4 跳过 + 1 条断开
    assert.match(f5.warnings[0], /跳过 1（PassX，mode=4/);
    assert.match(f5.warnings[1], /跳过 2（PassY，mode=4/);
    assert.match(f5.warnings[2], /连线成环/);
    assert.match(f5.warnings[2], /必填输入断开，请检查/);
    assertNoDanglingRefs(f5.api);
  });

  // ── 用例 E：扫描不变量 ──
  await check("uiapi 悬空修复 E：扫描不变量——所有用例返回的 api 引用都能在 api key 里找到（含校验器自测）", () => {
    // 校验器自测：故意造一条悬空引用必须被抓到，防止不变量检查本身空转
    assert.throws(
      () => assertNoDanglingRefs({ "1": { class_type: "X", inputs: { a: ["99", 0] } } }),
      /悬空引用/,
    );
    // 正常引用与 -10/-20 外部引用不应误报
    assert.doesNotThrow(() => assertNoDanglingRefs({
      "1": { class_type: "A", inputs: { b: ["2", 0], ext: ["-10", 0], ext2: ["-20", 1] } },
      "2": { class_type: "B", inputs: {} },
    }));
    // 复合图：Primitive → Reroute → mode 4 旁路 → 下游；UI-only / mode 2 / 无可透传旁路 → 下游
    const oi = {
      SaveImage: { input: { required: { images: ["IMAGE"] } } },
      SinkWithOpt: { input: { required: { x: ["STRING"] }, optional: { image: ["IMAGE"] } } },
    };
    const ui = {
      nodes: [
        { id: 1, type: "PrimitiveNode", widgets_values: ["lit"] },
        { id: 2, type: "Reroute", inputs: [{ name: "", type: "*", link: 21 }] },
        { id: 3, type: "PassX", mode: 4, inputs: [{ name: "x", type: "STRING", link: 22 }], outputs: [{ name: "out", type: "STRING" }] },
        { id: 4, type: "SinkWithOpt", inputs: [{ name: "x", type: "STRING", link: 23 }], widgets_values_named: {} },
        { id: 5, type: "Note" },
        { id: 6, type: "SinkWithOpt", inputs: [{ name: "image", type: "IMAGE", link: 24 }], widgets_values_named: { x: "keep" } },
        { id: 7, type: "LoadImage", mode: 2 },
        { id: 8, type: "SinkWithOpt", inputs: [{ name: "image", type: "IMAGE", link: 25 }], widgets_values_named: { x: "keep" } },
        { id: 9, type: "SaveImage", inputs: [{ name: "images", type: "IMAGE", link: 26 }], widgets_values_named: {} },
        { id: 10, type: "PassX", mode: 4, inputs: [{ name: "x", type: "STRING", link: null }], outputs: [{ name: "out", type: "STRING" }] },
      ],
      links: [
        { id: 21, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 },
        { id: 22, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
        { id: 23, origin_id: 3, origin_slot: 0, target_id: 4, target_slot: 0 },
        { id: 24, origin_id: 5, origin_slot: 0, target_id: 6, target_slot: 0 },
        { id: 25, origin_id: 7, origin_slot: 0, target_id: 8, target_slot: 0 },
        { id: 26, origin_id: 10, origin_slot: 0, target_id: 9, target_slot: 0 },
      ],
    };
    const { api, warnings } = uiToApi(ui, oi);
    assert.deepEqual(api["4"].inputs, { x: "lit" }); // 跨 Reroute + 旁路的字面量落位
    assert.equal("image" in api["6"].inputs, false); // UI-only 来源断开（可选）
    assert.equal(api["6"].inputs.x, "keep");
    assert.equal("image" in api["8"].inputs, false); // mode 2 来源断开（可选）
    assert.equal(api["8"].inputs.x, "keep");
    assert.equal("images" in api["9"].inputs, false); // 旁路无可透传输入 → 断开（必填）
    assert.equal("3" in api, false);
    assert.equal("10" in api, false);
    assert.equal(warnings.length, 6);
    assert.ok(warnings.some((w) => /跳过 3（PassX，mode=4/.test(w)));
    assert.ok(warnings.some((w) => /跳过 7（LoadImage，mode=2/.test(w)));
    assert.ok(warnings.some((w) => /跳过 10（PassX，mode=4/.test(w)));
    assert.ok(warnings.some((w) => /纯 UI 节点/.test(w) && /可选输入已断开/.test(w)));
    assert.ok(warnings.some((w) => /已静音/.test(w) && /可选输入已断开/.test(w)));
    assert.ok(warnings.some((w) => /没有可透传的输入/.test(w) && /必填输入断开，请检查/.test(w)));
    assertNoDanglingRefs(api);
  });
}

// ════════════════════════════════════════════════════════════════════
// 3. catalog + canvas-models
// ════════════════════════════════════════════════════════════════════

const FIXTURE = {
  UnetLoaderGGUF: {
    input: { required: { unet_name: [["qwen-image-2.1-UC-Q4_K_M.gguf", "other.gguf"]] } },
  },
  UNETLoader: {
    input: { required: { unet_name: ["COMBO", { options: ["moss_image_sft_int8_convrot.safetensors", "dirtyMoss_v2_int8.safetensors"] }] } },
  },
  CheckpointLoaderSimple: {
    input: { required: { ckpt_name: [["beretMixReal_v120VAE.safetensors"]] } },
  },
  LoraLoaderModelOnly: {
    input: {
      required: {
        lora_name: [[
          "Krea2\\krea2_darkbrush.safetensors",
          "SD15/qwen_MCNL_v1.0.safetensors",
          "Custom/some_new_lora.safetensors",
        ]],
      },
    },
  },
  KSampler: {
    input: {
      required: {
        sampler_name: [["euler", "er_sde", "dpmpp_2m"]],
        scheduler: [["simple", "beta"]],
      },
    },
  },
};

const FIXTURE2 = {
  LoraLoader: {
    input: { required: { lora_name: [["MOSS\\axiom_moss_anime.safetensors"]] } },
  },
};

const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body });

async function testCatalogAndModels() {
  await check("catalog: JSON 可解析、4 家族字段、4 组 LoRA 53 枚（16/6/19/12）、qwen_MCNL 覆盖", () => {
    const c = catalogJson();
    assert.equal(c.version, 1);
    assert.equal(c.families.length, 4);
    assert.deepEqual(c.families.map((f) => f.id), ["qwen-image-2.1", "moss-image", "krea2", "sd15"]);
    const fam = (id) => c.families.find((f) => f.id === id);
    assert.ok(fam("qwen-image-2.1") && fam("moss-image") && fam("krea2") && fam("sd15"));

    const q = fam("qwen-image-2.1");
    assert.equal(q.label, "Qwen-Image-2.1");
    assert.equal(q.loader, "UnetLoaderGGUF");
    assert.deepEqual(q.models, ["qwen-image-2.1-UC-Q4_K_M.gguf"]);
    assert.equal(q.clip, "qwen3vl_8b_int8_convrot.safetensors");
    assert.equal(q.clipType, "qwen_image");
    assert.equal(q.vae, "qwen_image_2.1_vae_bf16.safetensors");
    assert.equal(q.negative, true);

    const m = fam("moss-image");
    assert.equal(m.label, "MOSS-Image");
    assert.equal(m.loader, "UNETLoader");
    assert.deepEqual(m.models, ["moss_image_sft_int8_convrot.safetensors", "dirtyMoss_v2_int8.safetensors"]);
    assert.equal(m.clip, "qwen3.5_9b_w4a8_gptq.safetensors");
    assert.equal(m.clipType, "moss_image");
    assert.equal(m.vae, "flux2-vae_small.safetensors");
    assert.equal(m.negative, false);

    const k = fam("krea2");
    assert.equal(k.label, "Krea2 turbo");
    assert.equal(k.loader, "UNETLoader");
    assert.deepEqual(k.models, ["krea2_turbo_fp8_scaled.safetensors"]);
    assert.equal(k.clip, "qwen3vl_4b_fp8_scaled.safetensors");
    assert.equal(k.clipType, "krea2");
    assert.equal(k.vae, "qwen_image_vae.safetensors");
    assert.equal(k.negative, false);

    const s = fam("sd15");
    assert.equal(s.label, "SD1.5");
    assert.equal(s.loader, "CheckpointLoaderSimple");
    assert.deepEqual(s.models, ["beretMixReal_v120VAE.safetensors"]);
    assert.equal(s.negative, true);

    const countFolder = (folder) =>
      c.loraGroups.filter((g) => g.folder === folder).reduce((n, g) => n + g.loras.length, 0);
    assert.equal(countFolder("Krea2"), 16);
    assert.equal(countFolder("MOSS"), 6);
    assert.equal(countFolder("Qwen-Image"), 19);
    assert.equal(countFolder("SD15"), 12);
    assert.equal(c.loraGroups.reduce((n, g) => n + g.loras.length, 0), 53);
    for (const g of c.loraGroups) {
      assert.equal(typeof g.family, "string");
      assert.equal(typeof g.folder, "string");
      for (const file of g.loras) assert.match(file, /\.safetensors$/);
    }
    assert.deepEqual(c.loraOverrides["qwen_MCNL_v1.0.safetensors"], {
      family: "qwen-image-2.1",
      folder: "SD15",
      note: "文件名像 Qwen LoRA，磁盘放在 SD15 文件夹",
    });
    assert.ok(Array.isArray(c.samplersFallback) && c.samplersFallback.includes("er_sde"));
    assert.ok(Array.isArray(c.schedulersFallback) && c.schedulersFallback.includes("beta"));
  });

  if (existsSync(LORA_MODELS_DIR)) {
    await check("catalog: 53 枚 LoRA 文件名与现场磁盘逐一对应（大小写/中文名）", () => {
      const c = catalogJson();
      const seen = new Set();
      for (const g of c.loraGroups) {
        const dir = join(LORA_MODELS_DIR, g.folder);
        assert.ok(existsSync(dir), `磁盘缺少目录 ${dir}`);
        for (const file of g.loras) {
          assert.ok(existsSync(join(dir, file)), `磁盘缺少 LoRA：${g.folder}/${file}`);
          assert.ok(!seen.has(`${g.folder}/${file}`), `重复条目：${g.folder}/${file}`);
          seen.add(`${g.folder}/${file}`);
        }
      }
      assert.equal(seen.size, 53);
    });
  } else {
    skip("catalog: LoRA 文件名与磁盘逐一对应", `本机无 ${LORA_MODELS_DIR}`);
  }

  await check("models: fetchImpl 拒绝 → 不抛，返回 seed 结构（离线 53 枚 LoRA、families 可用性 null）", async () => {
    const dir = join(TMP_ROOT, "offline");
    mkdirSync(dir, { recursive: true });
    const warns = [];
    const models = createCanvasModels({
      pluginDir: ROOT,
      stateDir: dir,
      getComfyUrl: () => "http://127.0.0.1:8188",
      fetchImpl: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8188"); },
      logger: { warn: (m) => warns.push(String(m)) },
    });
    const oi = await models.getObjectInfo();
    assert.equal(oi.ok, false);
    assert.equal(oi.source, "none");
    assert.equal(oi.offline, true);
    assert.equal(oi.objectInfo, undefined);
    assert.match(String(oi.error), /ECONNREFUSED/);

    const m = await models.getModels();
    assert.equal(m.ok, true);
    assert.equal(m.source, "seed");
    assert.equal(m.offline, true);
    assert.equal(m.fetchedAt, null);
    assert.equal(m.catalogVersion, 1);
    assert.equal(m.families.length, 4);
    for (const f of m.families) {
      assert.equal(f.available, null);
      assert.equal(f.templates.length, 1);
      assert.equal(f.templates[0].id, `${f.id}/t2i`);
      assert.equal(typeof f.templates[0].label, "string");
      assert.equal(typeof f.templates[0].negativeSupport, "boolean");
      assert.equal(typeof f.templates[0].defaults, "object");
      assert.ok(f.models.length >= 1);
      for (const mm of f.models) assert.equal(mm.available, null);
    }
    // 排序/结构与 catalog 一致，name 统一 `${folder}/${file}`
    assert.equal(m.loras.length, 53);
    const countFolder = (folder) => m.loras.filter((l) => l.folder === folder).length;
    assert.equal(countFolder("Krea2"), 16);
    assert.equal(countFolder("MOSS"), 6);
    assert.equal(countFolder("Qwen-Image"), 19);
    assert.equal(countFolder("SD15"), 12);
    for (const l of m.loras) {
      assert.equal(l.name, `${l.folder}/${l.file}`);
      assert.equal(l.compat, "ok");
      assert.ok(l.family);
      assert.equal(typeof l.label, "string");
    }
    const mcnl = m.loras.find((l) => l.file === "qwen_MCNL_v1.0.safetensors");
    assert.ok(mcnl);
    assert.equal(mcnl.name, "SD15/qwen_MCNL_v1.0.safetensors");
    assert.equal(mcnl.folder, "SD15");
    assert.equal(mcnl.family, "qwen-image-2.1");
    assert.equal(mcnl.compat, "ok");
    assert.match(String(mcnl.note), /SD15/);
    // 按 family 计数：qwen 19 + qwen_MCNL = 20，sd15 11
    assert.equal(m.loras.filter((l) => l.family === "qwen-image-2.1").length, 20);
    assert.equal(m.loras.filter((l) => l.family === "sd15").length, 11);
    assert.deepEqual(m.samplers, catalogJson().samplersFallback);
    assert.deepEqual(m.schedulers, catalogJson().schedulersFallback);
    assert.equal(warns.length, 0);
    models.dispose();
  });

  await check("models: 合成 object_info fixture → live 结构、可用性、lora 匹配（含 override/未匹配/LoraLoader 回退）", async () => {
    const dir = join(TMP_ROOT, "live-b");
    mkdirSync(dir, { recursive: true });
    let calls = 0;
    const B = createCanvasModels({
      pluginDir: ROOT,
      stateDir: dir,
      getComfyUrl: () => "http://127.0.0.1:8188",
      fetchImpl: async () => { calls += 1; return jsonResponse(FIXTURE); },
      logger: { warn() {} },
    });
    const m = await B.getModels();
    assert.equal(calls, 1);
    assert.equal(m.ok, true);
    assert.equal(m.source, "live");
    assert.equal(m.offline, false);
    assert.equal(typeof m.fetchedAt, "string");
    assert.ok(!Number.isNaN(Date.parse(m.fetchedAt)));
    assert.equal(m.catalogVersion, 1);
    const fam = (id) => m.families.find((f) => f.id === id);
    assert.equal(fam("qwen-image-2.1").available, true);
    assert.deepEqual(fam("qwen-image-2.1").models, [{ name: "qwen-image-2.1-UC-Q4_K_M.gguf", available: true }]);
    assert.equal(fam("qwen-image-2.1").loader, "UnetLoaderGGUF");
    assert.equal(fam("qwen-image-2.1").clip, "qwen3vl_8b_int8_convrot.safetensors");
    assert.equal(fam("qwen-image-2.1").clipType, "qwen_image");
    assert.equal(fam("qwen-image-2.1").vae, "qwen_image_2.1_vae_bf16.safetensors");
    assert.equal(fam("qwen-image-2.1").negative, true);
    assert.deepEqual(fam("moss-image").models, [
      { name: "moss_image_sft_int8_convrot.safetensors", available: true },
      { name: "dirtyMoss_v2_int8.safetensors", available: true },
    ]);
    assert.equal(fam("moss-image").available, true);
    assert.equal(fam("krea2").available, false);
    assert.equal(fam("krea2").models[0].available, false);
    assert.equal(fam("sd15").available, true);
    for (const f of m.families) {
      assert.equal(f.templates.length, 1);
      assert.equal(f.templates[0].id, `${f.id}/t2i`);
    }

    // lora：权威 name 为 object_info 原始字符串
    assert.equal(m.loras.length, 3);
    // 随包中文简介会挂到每个 LoRA 上（data/canvas-descriptions.json）；没有收录的不加 desc 字段。
    const DESC = JSON.parse(readFileSync(join(ROOT, "data", "canvas-descriptions.json"), "utf8"));
    assert.deepEqual(m.loras[0], {
      name: "Krea2\\krea2_darkbrush.safetensors",
      file: "krea2_darkbrush.safetensors",
      folder: "Krea2",
      family: "krea2",
      label: "krea2_darkbrush",
      compat: "ok",
      desc: DESC.loras["krea2_darkbrush.safetensors"],
    });
    assert.deepEqual(m.loras[1], {
      name: "SD15/qwen_MCNL_v1.0.safetensors",
      file: "qwen_MCNL_v1.0.safetensors",
      folder: "SD15",
      family: "qwen-image-2.1",
      label: "qwen_MCNL_v1.0",
      compat: "ok",
      note: "文件名像 Qwen LoRA，磁盘放在 SD15 文件夹",
      desc: DESC.loras["qwen_MCNL_v1.0.safetensors"],
    });
    assert.deepEqual(m.loras[2], {
      name: "Custom/some_new_lora.safetensors",
      file: "some_new_lora.safetensors",
      folder: "Custom",
      family: null,
      label: "some_new_lora",
      compat: "unknown",
    });
    assert.equal("note" in m.loras[2], false);
    assert.equal("desc" in m.loras[2], false);
    // 节点中文简介随 getModels 一起返回（前端节点卡片用）
    assert.equal(m.nodeDescriptions.KSampler, DESC.nodes.KSampler);
    assert.deepEqual(m.samplers, ["euler", "er_sde", "dpmpp_2m"]);
    assert.deepEqual(m.schedulers, ["simple", "beta"]);

    // 成功写盘 stateDir/canvas-object-info.json（{fetchedAt, objectInfo}）
    const cacheFile = join(dir, "canvas-object-info.json");
    assert.equal(existsSync(cacheFile), true);
    const snap = JSON.parse(readFileSync(cacheFile, "utf8"));
    assert.equal(snap.fetchedAt, m.fetchedAt);
    assert.deepEqual(snap.objectInfo, FIXTURE);

    // TTL 内第二次 getModels：source=cache，不再请求
    const m2 = await B.getModels();
    assert.equal(calls, 1);
    assert.equal(m2.source, "cache");
    assert.equal(m2.offline, false);
    // refresh 强制重取
    const m3 = await B.getModels({ refresh: true });
    assert.equal(calls, 2);
    assert.equal(m3.source, "live");
    B.dispose();

    // 只有 LoraLoader（没有 LoraLoaderModelOnly）、没有 KSampler → lora 回退 + sampler 兜底
    const dirC = join(TMP_ROOT, "live-c");
    mkdirSync(dirC, { recursive: true });
    const C = createCanvasModels({
      pluginDir: ROOT,
      stateDir: dirC,
      getComfyUrl: () => "http://127.0.0.1:8188",
      fetchImpl: async () => jsonResponse(FIXTURE2),
      logger: { warn() {} },
    });
    const mc = await C.getModels();
    assert.equal(mc.source, "live");
    assert.equal(mc.loras.length, 1);
    assert.deepEqual(mc.loras[0], {
      name: "MOSS\\axiom_moss_anime.safetensors",
      file: "axiom_moss_anime.safetensors",
      folder: "MOSS",
      family: "moss-image",
      label: "axiom_moss_anime",
      compat: "ok",
      desc: DESCRIPTIONS.loras["axiom_moss_anime.safetensors"],
    });
    assert.deepEqual(mc.samplers, catalogJson().samplersFallback);
    assert.deepEqual(mc.schedulers, catalogJson().schedulersFallback);
    for (const f of mc.families) {
      assert.equal(f.available, null);
      for (const mm of f.models) assert.equal(mm.available, null);
    }
    C.dispose();
  });

  await check("models: object_info 内存 TTL 30s、in-flight 去重、refresh 强取、失败降级顺序（内存→磁盘→无）", async () => {
    const dir = join(TMP_ROOT, "ttl");
    mkdirSync(dir, { recursive: true });
    let fetchCalls = 0;
    let failNext = false;
    let release;
    const gate = new Promise((res) => { release = res; });
    const A = createCanvasModels({
      pluginDir: ROOT,
      stateDir: dir,
      getComfyUrl: () => "http://127.0.0.1:8188/",
      fetchImpl: async (url, init) => {
        fetchCalls += 1;
        if (fetchCalls === 1) await gate; // 第一次挂起，测 in-flight 去重
        if (failNext) throw new Error("connect ECONNREFUSED 127.0.0.1:8188");
        captured.push({ url, hasSignal: Boolean(init && init.signal) });
        return jsonResponse(FIXTURE);
      },
      logger: { warn() {} },
    });
    const captured = [];

    // in-flight 去重：并发两次只发一次请求
    const p1 = A.getObjectInfo();
    const p2 = A.getObjectInfo();
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(fetchCalls, 1);
    assert.equal(r1.ok, true);
    assert.equal(r1.source, "live");
    assert.equal(r1.offline, false);
    assert.deepEqual(r1.objectInfo, FIXTURE);
    assert.equal(r2.ok, true);
    assert.equal(r2.source, "live");
    assert.deepEqual(r2.objectInfo, FIXTURE);
    assert.equal(captured[0].url, "http://127.0.0.1:8188/object_info");
    assert.equal(captured[0].hasSignal, true); // 传了 AbortController.signal

    // TTL 内命中内存缓存：source=cache、ok=true、offline=false、不再请求
    const rCache = await A.getObjectInfo();
    assert.equal(fetchCalls, 1);
    assert.equal(rCache.ok, true);
    assert.equal(rCache.source, "cache");
    assert.equal(rCache.offline, false);
    assert.equal(rCache.fetchedAt, r1.fetchedAt);

    // refresh 强制重取
    const rRefresh = await A.getObjectInfo({ refresh: true });
    assert.equal(fetchCalls, 2);
    assert.equal(rRefresh.ok, true);
    assert.equal(rRefresh.source, "live");

    // 刷新失败：退回内存旧值（ok:false / source:cache / offline:true / error）
    failNext = true;
    const rFail = await A.getObjectInfo({ refresh: true });
    assert.equal(fetchCalls, 3);
    assert.equal(rFail.ok, false);
    assert.equal(rFail.source, "cache");
    assert.equal(rFail.offline, true);
    assert.deepEqual(rFail.objectInfo, FIXTURE);
    assert.equal(rFail.fetchedAt, rRefresh.fetchedAt);
    assert.match(String(rFail.error), /ECONNREFUSED/);

    // 失败后旧值已标过期：下一次非 refresh 调用会重新探活（仍失败则仍离线）
    const rAfter = await A.getObjectInfo();
    assert.equal(fetchCalls, 4);
    assert.equal(rAfter.ok, false);
    assert.equal(rAfter.source, "cache");
    assert.equal(rAfter.offline, true);

    // ComfyUI 恢复：getModels 重新拿到 live
    failNext = false;
    const m = await A.getModels();
    assert.equal(fetchCalls, 5);
    assert.equal(m.ok, true);
    assert.equal(m.source, "live");
    assert.equal(m.offline, false);
    A.dispose();

    // 磁盘缓存兜底：内存为空、fetch 失败、stateDir 有快照 → source=cache + offline:true
    const dirD = join(TMP_ROOT, "disk-cache");
    mkdirSync(dirD, { recursive: true });
    const diskTime = "2026-12-20T00:00:00.000Z";
    writeFileSync(
      join(dirD, "canvas-object-info.json"),
      JSON.stringify({ fetchedAt: diskTime, objectInfo: FIXTURE }),
      "utf8",
    );
    const D = createCanvasModels({
      pluginDir: ROOT,
      stateDir: dirD,
      getComfyUrl: () => "http://127.0.0.1:8188",
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
      logger: { warn() {} },
    });
    const dOi = await D.getObjectInfo();
    assert.equal(dOi.ok, false);
    assert.equal(dOi.source, "cache");
    assert.equal(dOi.offline, true);
    assert.equal(dOi.fetchedAt, diskTime);
    assert.deepEqual(dOi.objectInfo, FIXTURE);
    assert.match(String(dOi.error), /ECONNREFUSED/);
    const dm = await D.getModels();
    assert.equal(dm.ok, true);
    assert.equal(dm.source, "cache");
    assert.equal(dm.offline, true);
    assert.equal(dm.fetchedAt, diskTime);
    const dmFam = (id) => dm.families.find((f) => f.id === id);
    assert.equal(dmFam("qwen-image-2.1").available, true); // 用磁盘快照判可用性
    assert.equal(dmFam("krea2").available, false);
    assert.equal(dm.loras.length, 3);
    D.dispose();
  });

  await check("models: stateDir/canvas-catalog.json 整份覆盖；损坏时回退种子并 logger.warn", async () => {
    const overrideDir = join(TMP_ROOT, "override");
    mkdirSync(overrideDir, { recursive: true });
    const overrideCatalog = {
      version: 42,
      families: [
        {
          id: "qwen-image-2.1", label: "Override Qwen", loader: "UnetLoaderGGUF", models: ["custom.gguf"],
          clip: "c.safetensors", clipType: "qwen_image", vae: "v.safetensors", negative: true,
        },
      ],
      loraGroups: [{ family: "qwen-image-2.1", folder: "Qwen-Image", loras: ["custom_lora.safetensors"] }],
      loraOverrides: {},
      samplersFallback: ["s1"],
      schedulersFallback: ["sc1"],
    };
    writeFileSync(join(overrideDir, "canvas-catalog.json"), JSON.stringify(overrideCatalog), "utf8");
    const OM = createCanvasModels({
      pluginDir: ROOT,
      stateDir: overrideDir,
      getComfyUrl: () => "http://127.0.0.1:8188",
      fetchImpl: async () => { throw new Error("offline"); },
      logger: { warn() {} },
    });
    const cat = OM.getCatalog();
    assert.equal(cat.version, 42);
    assert.equal(cat.families.length, 1);
    const mm = await OM.getModels();
    assert.equal(mm.catalogVersion, 42);
    assert.equal(mm.families.length, 1);
    assert.equal(mm.families[0].label, "Override Qwen");
    assert.deepEqual(mm.families[0].models, [{ name: "custom.gguf", available: null }]);
    assert.deepEqual(mm.families[0].templates.map((t) => t.id), ["qwen-image-2.1/t2i"]);
    assert.equal(mm.loras.length, 1);
    assert.deepEqual(mm.loras[0], {
      name: "Qwen-Image/custom_lora.safetensors",
      file: "custom_lora.safetensors",
      folder: "Qwen-Image",
      family: "qwen-image-2.1",
      label: "custom_lora",
      compat: "ok",
    });
    assert.deepEqual(mm.samplers, ["s1"]);
    assert.deepEqual(mm.schedulers, ["sc1"]);
    OM.dispose();

    // 覆盖文件损坏 → 回退随包种子（version 1 / 4 家族）+ warn
    const badDir = join(TMP_ROOT, "badoverride");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "canvas-catalog.json"), "{ not json", "utf8");
    const warns = [];
    const BM = createCanvasModels({
      pluginDir: ROOT,
      stateDir: badDir,
      getComfyUrl: () => "http://127.0.0.1:8188",
      fetchImpl: async () => { throw new Error("offline"); },
      logger: { warn: (m) => warns.push(String(m)) },
    });
    assert.equal(BM.getCatalog().version, 1);
    assert.equal(BM.getCatalog().families.length, 4);
    assert.ok(warns.length >= 1 && warns.some((w) => /canvas catalog/.test(w)));
    BM.dispose();
  });
}

// ════════════════════════════════════════════════════════════════════
// 4. 可选：与本机工作流库原图逐字段对比（不存在则 SKIP）
// ════════════════════════════════════════════════════════════════════

function loraNodesOf(ref) {
  return Object.entries(ref)
    .filter(([, n]) => n && n.class_type === "LoraLoaderModelOnly")
    .map(([id, n]) => ({ id: Number(id), name: n.inputs?.lora_name, weight: n.inputs?.strength_model }))
    .sort((a, b) => a.id - b.id)
    .map(({ name, weight }) => ({ name, weight }));
}

const REF_CASES = [
  {
    name: "参考工作流全等：Qwen/02-qwen-t2i-negcfg3.json",
    rel: "Qwen/02-qwen-t2i-negcfg3.json",
    toState: (ref) => {
      const ks = ref["6"].inputs;
      const lat = ref["5"].inputs;
      return {
        templateId: "qwen-image-2.1/t2i",
        family: "qwen-image-2.1",
        base: { family: "qwen-image-2.1", model: ref["1"].inputs.unet_name },
        prompt: { positive: ref["4"].inputs.prompt, negative: ref["4"].inputs.negative_prompt },
        loras: loraNodesOf(ref),
        sampler: { width: lat.width, height: lat.height, steps: ks.steps, cfg: ks.cfg, sampler: ks.sampler_name, scheduler: ks.scheduler, seed: ks.seed, denoise: ks.denoise },
        output: { prefix: ref["8"].inputs.filename_prefix },
      };
    },
  },
  {
    name: "参考工作流全等：MOSS/09-moss-t2i.json",
    rel: "MOSS/09-moss-t2i.json",
    toState: (ref) => {
      const ks = ref["40"].inputs;
      const lat = ref["6"].inputs;
      return {
        templateId: "moss-image/t2i",
        family: "moss-image",
        base: { family: "moss-image", model: ref["1"].inputs.unet_name },
        prompt: { positive: ref["4"].inputs.text, negative: "" },
        loras: loraNodesOf(ref),
        sampler: { width: lat.width, height: lat.height, steps: ks.steps, cfg: ks.cfg, sampler: ks.sampler_name, scheduler: ks.scheduler, seed: ks.seed, denoise: ks.denoise },
        output: { prefix: ref["8"].inputs.filename_prefix },
      };
    },
  },
  {
    name: "参考工作流全等：Krea2/08-krea-t2i.json",
    rel: "Krea2/08-krea-t2i.json",
    toState: (ref) => {
      const ks = ref["40"].inputs;
      const lat = ref["6"].inputs;
      return {
        templateId: "krea2/t2i",
        family: "krea2",
        base: { family: "krea2", model: ref["1"].inputs.unet_name },
        prompt: { positive: ref["4"].inputs.text, negative: "" },
        loras: loraNodesOf(ref),
        sampler: { width: lat.width, height: lat.height, steps: ks.steps, cfg: ks.cfg, sampler: ks.sampler_name, scheduler: ks.scheduler, seed: ks.seed, denoise: ks.denoise },
        output: { prefix: ref["8"].inputs.filename_prefix },
      };
    },
  },
  {
    name: "参考工作流全等：通用/18-illustrious-checkpoint.json",
    rel: "通用/18-illustrious-checkpoint.json",
    toState: (ref) => {
      const ks = ref["6"].inputs;
      const lat = ref["5"].inputs;
      return {
        templateId: "sd15/t2i",
        family: "sd15",
        base: { family: "sd15", model: ref["1"].inputs.ckpt_name },
        prompt: { positive: ref["3"].inputs.text, negative: ref["4"].inputs.text },
        loras: [],
        sampler: { width: lat.width, height: lat.height, steps: ks.steps, cfg: ks.cfg, sampler: ks.sampler_name, scheduler: ks.scheduler, seed: ks.seed, denoise: ks.denoise },
        output: { prefix: ref["8"].inputs.filename_prefix },
      };
    },
  },
];

async function testRefWorkflows() {
  for (const c of REF_CASES) {
    const p = join(WORKFLOW_LIB, c.rel);
    if (!existsSync(p)) {
      skip(c.name, `本机无 ${p}`);
      continue;
    }
    await check(c.name, () => {
      const ref = JSON.parse(readFileSync(p, "utf8"));
      const state = c.toState(ref);
      const { api, warnings } = buildQuickPrompt(state, catalogJson());
      assert.deepEqual(warnings, []);
      assert.deepEqual(api, ref);
    });
  }
}

// ════════════════════════════════════════════════════════════════════
// main
// ════════════════════════════════════════════════════════════════════

try {
  await testTemplates();
  await testUiToApi();
  await testUiToApiLongTail();
  await testUiToApiSubgraphNested();
  await testUiToApiDanglingSources();
  await testCatalogAndModels();
  await testRefWorkflows();
} finally {
  try { rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* 清场失败不影响结果 */ }
}

console.log("");
if (failures.length) {
  console.error(`结果：PASS ${passCount} / FAIL ${failures.length}`);
  for (const f of failures) console.error(`  - ${f.name}`);
  process.exit(1);
} else {
  console.log(`结果：PASS ${passCount} / FAIL 0`);
  process.exit(0);
}
