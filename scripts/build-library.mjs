/**
 * 把本机现成词库归一成提示词画板吃的 data/library.json。
 *
 * 来源（全部只读）：
 *   A1  ComfyUI_RandomPerson/data/{female,male,shared}/*.json   717 条人物属性词
 *   A10 <姿势库根>/data/pose-zh.json                           只取分类名，不取图记录
 *
 * 原则：
 *   1. 不发明词。源里没有的字段留 null。
 *   2. zh 缺失标 zh_missing，绝不机翻。
 *   3. sensitive 落在条目级，不靠文件级——同一个 anatomy 文件里有敏感也有不敏感。
 *
 * 用法：node scripts/build-library.mjs
 *       node scripts/build-library.mjs --help
 *
 * 路径不在源码里写死：环境变量 > 命令行 > 默认值，见 scripts/_args.mjs。
 */
import {userDir,saveLibrary} from "../lib/storage.js";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, printHelp, printEffective, comfyInner } from "./_args.mjs";
import { localList, localString } from "../lib/local-paths.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const DATA = join(ROOT, "data");

const SPEC = [
  {
    key: "comfyRoot",
    flag: "comfy-root",
    env: "PROMPT_BOARD_COMFY_ROOT",
    kind: "path",
    default: localList("comfyRoots")[0] || "",
    label: "ComfyUI 根",
    desc: "portable 外层 / ComfyUI_windows_portable / 内层 ComfyUI 都可以",
  },
  {
    key: "poseRoot",
    flag: "pose-root",
    env: "PROMPT_BOARD_POSE_ROOT",
    kind: "path",
    default: localString("poseRootFallback"),
    label: "姿势库根",
    desc: "只取 data/pose-zh.json 的分类名",
  },
  {
    key: "randomPersonDir",
    flag: "random-person-dir",
    env: "PROMPT_BOARD_RANDOM_PERSON_DIR",
    kind: "path",
    default: "",
    label: "RandomPerson 数据目录",
    desc: "留空则用 <ComfyUI>/custom_nodes/ComfyUI_RandomPerson/data",
  },
  {
    key: "out",
    flag: "out",
    env: "PROMPT_BOARD_LIBRARY_OUT",
    kind: "path",
    default: join(userDir, "library.json"),
    label: "输出文件",
    desc: "写到这里",
  },
];

const ARGS = parseArgs(SPEC, process.argv.slice(2), {
  script: "build-library.mjs",
  description: "把本机现成词库归一成用户词库（只读源，不发明词）。",
});
if (ARGS.help) {
  printHelp(ARGS);
  process.exit(0);
}

const COMFY_INNER = comfyInner(ARGS.values.comfyRoot);
const RP_DATA =
  ARGS.values.randomPersonDir || join(COMFY_INNER, "custom_nodes", "ComfyUI_RandomPerson", "data");
const POSE_JSON = join(ARGS.values.poseRoot, "data", "pose-zh.json");
const POSE_ROOT = ARGS.values.poseRoot;
const OUT_FILE = ARGS.values.out;

printEffective(ARGS);

/** 属性名 → 中文组名。只描述分类，不含任何内容词。 */
const GROUP_TITLE = {
  hair_style: "发型",
  hair_color: "发色",
  hair_length: "发长",
  facial_hair: "胡须",
  body_type: "体型",
  shoulders: "肩线",
  chest: "胸部",
  bust_size: "胸围大小",
  bust_shape: "胸围形状",
  clothing: "服装",
  footwear: "鞋",
  makeup: "妆容",
  face_shape: "脸型",
  nose_shape: "鼻型",
  mouth_shape: "唇型",
  eyes: "眼睛",
  eye_shape: "眼型",
  eyebrows: "眉形",
  expression: "表情",
  age: "年龄",
  nationality: "国籍",
  complexion: "肤色",
  skin_texture: "肤质",
  accessories: "配饰",
  face_feature: "面部特征",
};

/** 身体参数类：属敏感但不露骨，单独标 level 1，画板默认折叠。 */
const SENSITIVE_GROUPS = new Set(["bust_size", "bust_shape", "chest"]);

/** 组在入框时的顺序，对应六段骨架。 */
const GROUP_ORDER = {
  age: 1,
  face_shape: 2,
  face_feature: 2,
  nose_shape: 2,
  mouth_shape: 2,
  eyes: 2,
  eye_shape: 2,
  eyebrows: 2,
  expression: 2,
  complexion: 2,
  skin_texture: 2,
  nationality: 2,
  hair_style: 3,
  hair_color: 3,
  hair_length: 3,
  facial_hair: 3,
  body_type: 4,
  shoulders: 4,
  bust_size: 4,
  bust_shape: 4,
  chest: 4,
  clothing: 5,
  footwear: 5,
  accessories: 5,
  makeup: 5,
};

function slug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "x";
}

/** 占位符：任何值等于它的都视为「没有中文」，必须让位给真实译名。 */
const PLACEHOLDER = /^（需人工确认）$|^\(需人工确认\)$|^需人工确认$/;

async function loadZhMap() {
  const merged = {};
  for (const name of ["zh-map.json", "zh-map-extra.json", "nsfw-map.json"]) {
    const p = join(DATA, name);
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(await readFile(p, "utf8"));
      if (!raw || typeof raw !== "object") continue;
      for (const [k, v] of Object.entries(raw)) {
        if (k.startsWith("_")) continue;          // 说明性键与 _groups
        if (typeof v !== "string" || !v.trim()) continue;
        const incoming = v.trim();
        const current = merged[k];
        // 占位符永远让位给真实译名；其余情况先到的优先（主表压过补表）。
        if (current === undefined) { merged[k] = incoming; continue; }
        if (PLACEHOLDER.test(current) && !PLACEHOLDER.test(incoming)) merged[k] = incoming;
      }
    } catch { /* 单个表坏掉不影响其余 */ }
  }
  return merged;
}

/** 从一条 RandomPerson 记录里取出「进提示词的那串英文」。 */
function englishOf(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  return String(item.description || item.descriptor || item.detail || item.label || "").trim();
}

function idOf(item, subgroup, group, index) {
  const label =
    typeof item === "string" ? item : String(item.label || item.group || item.age || `e${index}`);
  return `${subgroup}.${group}.${slug(label)}`;
}

async function buildRandomPerson(zhMap) {
  const groups = new Map();
  const entries = [];
  let skipped = 0;

  for (const subgroup of ["female", "male", "shared"]) {
    const dir = join(RP_DATA, subgroup);
    if (!existsSync(dir)) continue;
    for (const file of await readdir(dir)) {
      if (!file.endsWith(".json")) continue;
      const group = basename(file, ".json");
      let arr;
      try {
        arr = JSON.parse(await readFile(join(dir, file), "utf8"));
      } catch {
        skipped += 1;
        continue;
      }
      if (!Array.isArray(arr)) {
        skipped += 1;
        continue;
      }
      if (!groups.has(group)) {
        groups.set(group, {
          id: group,
          name: GROUP_TITLE[group] || group,
          nameEn: group.replace(/_/g, " "),
          order: GROUP_ORDER[group] || 9,
          join: ", ",
          multi: ["clothing", "accessories", "face_feature", "expression"].includes(group),
          sensitive: SENSITIVE_GROUPS.has(group),
          polarity: polarityOf(group, GROUP_TITLE[group] || group),
        });
      }
      arr.forEach((item, index) => {
        const en = englishOf(item);
        if (!en) {
          skipped += 1;
          return;
        }
        const zh = zhMap[en] || null;
        const entry = {
          id: idOf(item, subgroup, group, index),
          group,
          subgroup,
          en,
          zh,
          sensitive: SENSITIVE_GROUPS.has(group),
          source: `${subgroup}/${file}#${index}`,
        };
        if (SENSITIVE_GROUPS.has(group)) entry.sensitive_level = 1;
        if (!zh) entry.zh_missing = true;
        entries.push(entry);
      });
    }
  }

  // 去重：源数据里同一条英文会因 group 字段重复而多次入表。
  // 实测 age 组 73 条里只有 25 条唯一内容（skin still unlined 出现 4 次），
  // 界面显示 73 个 chip 但一半是重复的，React key 还会碰撞导致点击错位。
  // 判据用 group + 归一化 en（去空白、小写、压空格）。
  // 同一 en 配不同中文时保留中文更长的那条（通常信息更全），
  // 例如 "anus merged with vagina" 有「肛门与阴道连成一个」与「…合并（速查版）」两版。
  const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const seen = new Map();
  const deduped = [];
  for (const e of entries) {
    const key = `${e.group}||${norm(e.en)}`;
    const prev = seen.get(key);
    if (prev === undefined) {
      seen.set(key, deduped.length);
      deduped.push(e);
      continue;
    }
    // 已存在：若新条目中文更长则替换掉旧的那条，位置不变
    const cur = deduped[prev];
    if (String(e.zh || "").length > String(cur.zh || "").length) deduped[prev] = e;
  }
  // id 去重：同 id 不同内容时给后者加后缀，避免 React key 碰撞与界面点击错位
  const idCount = new Map();
  for (const e of deduped) {
    const base = String(e.id || "");
    if (!base) continue;
    const n = idCount.get(base) || 0;
    idCount.set(base, n + 1);
    if (n > 0) e.id = `${base}#${n + 1}`;
  }
  const removed = entries.length - deduped.length;
  return { groups, entries: deduped, skipped, removed };
}

/** 只取姿势库的 26 个分类名做组骨架；1439 条图记录不进词库。 */
async function buildPoseGroups() {
  if (!existsSync(POSE_JSON)) return { groups: [], note: "pose-zh.json 不存在" };
  let rows;
  try {
    rows = JSON.parse(await readFile(POSE_JSON, "utf8"));
  } catch {
    return { groups: [], note: "pose-zh.json 解析失败" };
  }
  if (!Array.isArray(rows)) return { groups: [], note: "pose-zh.json 不是数组" };

  const key = ["分类", "category", "cat", "category_name"].find((k) => rows.some((r) => r && r[k] !== undefined));
  if (!key) return { groups: [], note: "找不到分类字段" };

  const names = [...new Set(rows.map((r) => String(r[key] || "").trim()).filter(Boolean))];
  return {
    groups: names.map((name, i) => ({
      id: `pose_cat_${i + 1}`,
      name,
      nameEn: "",
      order: 6,
      join: ", ",
      multi: false,
      sensitive: true,
      note: `姿势库分类骨架：图留在 ${POSE_ROOT}，词需按成人向另写`,
    })),
    note: `从 ${key} 取到 ${names.length} 个分类`,
  };
}

/** 负面词：先把本机已验证的一组固定下来，后续可从崩点文档补。 */
/**
 * 判断分组是正向还是负向。
 *
 * 正向词和负向词在语义上不能混：把「畸形手」塞进正向框、把「微笑」塞进负向框
 * 都会直接毁掉出图。前端按这个字段分页显示——正向页只列正向组、负向页只列负向组。
 *
 * 判据三条任一命中即负向（宁可漏判成正向，也不要误判把正向词藏起来）：
 *   1. id 以 negative_ 开头
 *   2. id 以 local_neg_ 开头
 *   3. 名字里有「负向」或「负面」
 */
function polarityOf(id, name) {
  const gid = String(id || "");
  const nm = String(name || "");
  if (/^negative_/.test(gid) || /^local_neg_/.test(gid)) return "negative";
  if (/负向|负面/.test(nm)) return "negative";
  return "positive";
}

function buildNegative(zhMap) {
  const groups = new Map([
    ["negative_anatomy", { id: "negative_anatomy", name: "负面·结构", order: 8, join: ", ", multi: true, sensitive: false, polarity: "negative" }],
    ["negative_quality", { id: "negative_quality", name: "负面·画质", order: 8, join: ", ", multi: true, sensitive: false, polarity: "negative" }],
  ]);
  const items = [
    ["negative_anatomy", "extra limbs", "多余肢体"],
    ["negative_anatomy", "three legs", "三条腿"],
    ["negative_anatomy", "fused bodies", "身体融合"],
    ["negative_anatomy", "extra fingers", "多余手指"],
    ["negative_anatomy", "malformed hands", "畸形手"],
    ["negative_anatomy", "extra nipples", "多余乳头"],
    ["negative_quality", "plastic skin", "塑料皮肤"],
    ["negative_quality", "over-smoothed", "磨皮过度"],
    ["negative_quality", "cartoon", "卡通"],
    ["negative_quality", "illustration", "插画"],
    ["negative_quality", "watermark", "水印"],
    ["negative_quality", "text", "文字"],
    ["negative_quality", "logo", "标志"],
  ];
  const entries = items.map(([group, en, zh], i) => ({
    id: `${group}.${slug(en)}`,
    group,
    subgroup: "shared",
    en,
    zh: zhMap[en] || zh,
    sensitive: false,
    source: `builtin#${i}`,
  }));
  return { groups, entries };
}

/**
 * 读 nsfw-map.json 里的 _groups，把私处/乳首/阴毛等成人向组转成词库分组。
 * 这些组在 RandomPerson 源里完全没有，只能手工维护。
 */
async function loadNsfwGroups() {
  const p = join(DATA, "nsfw-map.json");
  if (!existsSync(p)) return { groups: [], entries: [], note: "nsfw-map.json 不存在" };
  let raw;
  try {
    raw = JSON.parse(await readFile(p, "utf8"));
  } catch {
    return { groups: [], entries: [], note: "nsfw-map.json 解析失败" };
  }
  const defs = Array.isArray(raw._groups) ? raw._groups : [];
  if (!defs.length) return { groups: [], entries: [], note: "无 _groups" };

  const groups = [];
  const entries = [];
  for (const def of defs) {
    if (!def || !def.id || !Array.isArray(def.terms)) continue;
    groups.push({
      id: def.id,
      name: def.name || def.id,
      nameEn: def.nameEn || "",
      order: def.order ?? 4,
      join: def.join || ", ",
      multi: def.multi !== false,
      sensitive: def.sensitive !== false,
      polarity: def.polarity || polarityOf(def.id, def.name),
    });
    for (const t of def.terms) {
      const en = String((t && t.en) || "").trim();
      if (!en) continue;
      const zh = String((t && t.zh) || "").trim();
      entries.push({
        id: `${def.id}-${entries.length + 1}`,
        group: def.id,
        subgroup: t.subgroup || "",
        en,
        zh,
        sensitive: true,
        sensitive_level: t.level || 2,
        source: "nsfw-map",
        zh_missing: !zh,
      });
    }
  }
  return { groups, entries, note: `${groups.length} 组 / ${entries.length} 词` };
}

/**
 * 读 vocab-local.json：从本机真实素材库提取的词表，与 nsfw-map.json 并存。
 *
 * 两者的区别是**来源**：
 *   nsfw-map.json  = 模型生成的通用短语（云端推理产出，存本地）
 *   vocab-local.json = 从本地文档与姿势库标签提取（每条带 src 可溯源）
 * 分组 id 前缀区分（local_*），界面上能看出哪条来自素材库。
 */
async function loadLocalVocab() {
  const p = join(DATA, "vocab-local.json");
  if (!existsSync(p)) return { groups: [], entries: [], note: "vocab-local.json 不存在" };
  let raw;
  try {
    raw = JSON.parse(await readFile(p, "utf8"));
  } catch {
    return { groups: [], entries: [], note: "vocab-local.json 解析失败" };
  }
  const defs = Array.isArray(raw._groups) ? raw._groups : [];
  if (!defs.length) return { groups: [], entries: [], note: "无 _groups" };

  const groups = [];
  const entries = [];
  for (const def of defs) {
    if (!def || !def.id || !Array.isArray(def.terms)) continue;
    // 分组与词条必须用同一个 sensitive 判据。
    // 之前分组写 `def.sensitive !== false`（缺字段默认敏感）、
    // 词条写死 `sensitive: true`，而 vocab-local.json 里「负向·手部（本地）」
    // 「负向·其他崩点（本地）」两组没有 sensitive 字段，于是两组被判成常规、
    // 组里 139 条词却全标敏感，前端按分组过滤时对不上。
    const gSensitive = def.sensitive !== false;
    groups.push({
      id: def.id,
      name: def.name || def.id,
      nameEn: def.nameEn || "",
      order: def.order ?? 5,
      join: def.join || ", ",
      multi: def.multi !== false,
      sensitive: gSensitive,
      polarity: def.polarity || polarityOf(def.id, def.name),
    });
    for (const t of def.terms) {
      const en = String((t && t.en) || "").trim();
      if (!en) continue;
      entries.push({
        id: `${def.id}-${entries.length + 1}`,
        group: def.id,
        subgroup: t.subgroup || "",
        en,
        zh: String((t && t.zh) || "").trim(),
        // 跟随分组：分组常规就常规，分组敏感就敏感。
        // 单条要覆盖的话在 vocab-local.json 里给 term 加 sensitive 字段。
        sensitive: typeof t.sensitive === "boolean" ? t.sensitive : gSensitive,
        sensitive_level: t.level || 2,
        source: "vocab-local",
        // 溯源信息：素材库路径 + 章节，界面上可以显示出处
        src: String((t && t.src) || ""),
        kind: String((t && t.kind) || ""),
        zh_missing: !String((t && t.zh) || "").trim(),
      });
    }
  }
  return { groups, entries, note: `${groups.length} 组 / ${entries.length} 词` };
}

/**
 * 正向·画质组：不是「避免什么」，而是「要什么」。
 *
 * 为什么要单独一组：
 *   画板里原来只有「负面·画质」，那是排除项。但 2026-12-11 的实测证明
 *   清晰度的主要影响因素是**正向词里有没有实体纹理词**（毛孔/发丝/织纹），
 *   不是负面词写得多全。负面词只能挡住塑料感，挡不出细节。
 *   本机 Qwen 实测：同 seed 同 prompt，去掉 LoRA 后 lap_var 从 120 涨到 152，
 *   但真正把细节拉满的是正向侧的 `可见毛孔 / 发丝分明 / 织物质感` 这类实体名词。
 *
 * 分四档，对应四种「画质」诉求，可以叠加（multi）：
 *   resolution —— 分辨率与介质（4K/8K/原图/未压缩）
 *   sharpness  —— 锐度与微细节（可见毛孔、发丝、织物经纬）
 *   camera     —— 镜头与光学（85mm、f1.8、浅景深、胶片颗粒）
 *   medium     —— 介质与后期（原片、未经调色、无滤镜）
 *
 * 全部 sensitive:false、order:8（与负面组同层，但 polarity 是 positive）。
 */
function buildQuality() {
  const groups = new Map([
    ["quality_resolution", { id: "quality_resolution", name: "画质·分辨率", order: 8, join: ", ", multi: true, sensitive: false, polarity: "positive" }],
    ["quality_sharpness", { id: "quality_sharpness", name: "画质·微细节", order: 8, join: ", ", multi: true, sensitive: false, polarity: "positive" }],
    ["quality_camera", { id: "quality_camera", name: "画质·镜头光学", order: 8, join: ", ", multi: true, sensitive: false, polarity: "positive" }],
    ["quality_medium", { id: "quality_medium", name: "画质·介质与后期", order: 8, join: ", ", multi: true, sensitive: false, polarity: "positive" }],
  ]);
  const items = [
    // 分辨率：Qwen 是 1024 latin 空间，写 8K 不会真的 8K，但会把细节密度往上推
    ["quality_resolution", "ultra high resolution", "超高分辨率"],
    ["quality_resolution", "8K UHD", "8K 超高清"],
    ["quality_resolution", "highly detailed", "细节极其丰富"],
    ["quality_resolution", "intricate detail", "繁复精细的细节"],
    ["quality_resolution", "sharp focus across the frame", "全画面锐利对焦"],
    // 微细节：这四项是本机实测最能拉 lap_var 的正向词
    ["quality_sharpness", "visible skin pores", "可见的皮肤毛孔"],
    ["quality_sharpness", "individual strands of hair", "根根分明的发丝"],
    ["quality_sharpness", "visible fabric weave", "可见的织物经纬"],
    ["quality_sharpness", "fine skin texture with subtle imperfections", "带细微瑕疵的细腻皮肤"],
    ["quality_sharpness", "crisp micro-contrast", "清晰的微对比"],
    ["quality_sharpness", "tack-sharp detail", "极致锐利的细节"],
    ["quality_sharpness", "fabric creases and folds", "布料的褶皱与折痕"],
    // 镜头：光学参数本身就是画质词，Qwen 对焦距/光圈的服从度很高
    ["quality_camera", "shot on 85mm f/1.8", "85mm f/1.8 拍摄"],
    ["quality_camera", "shot on 50mm f/2.0", "50mm f/2.0 拍摄"],
    ["quality_camera", "shot on 35mm f/2.8", "35mm f/2.8 拍摄"],
    ["quality_camera", "shallow depth of field", "浅景深"],
    ["quality_camera", "natural lens falloff", "自然的镜头边缘衰减"],
    ["quality_camera", "subtle chromatic aberration", "轻微的色散"],
    ["quality_camera", "fine film grain", "细腻的胶片颗粒"],
    ["quality_camera", "no visible digital noise", "无可见数字噪点"],
    // 介质与后期：这条最常被漏，写了能明显减少「AI 感」
    ["quality_medium", "raw photo", "原片"],
    ["quality_medium", "unretouched", "未经修图"],
    ["quality_medium", "no color grading", "未经调色"],
    ["quality_medium", "documentary photography", "纪实摄影"],
    ["quality_medium", "award-winning photography", "获奖级摄影"],
    ["quality_medium", "editorial quality", "杂志级质感"],
  ];
  const entries = items.map(([group, en, zh], i) => ({
    id: `${group}.${slug(en)}`,
    group,
    subgroup: "shared",
    en,
    zh,
    sensitive: false,
    source: `quality#${i}`,
  }));
  return { groups, entries };
}

async function main() {
  // 源不在盘上时立刻说清，不要等跑到最后看到「717 条」变 0 才发现指错了地方。
  if (!existsSync(RP_DATA)) {
    console.log(`[WARN] RandomPerson 数据目录不存在: ${RP_DATA}（人物词会全部缺失）`);
  }
  if (!existsSync(POSE_JSON)) {
    console.log(`[WARN] 姿势清单不存在: ${POSE_JSON}（姿势骨架会跳过）`);
  }
  const zhMap = await loadZhMap();
  const rp = await buildRandomPerson(zhMap);
  const pose = await buildPoseGroups();
  const neg = buildNegative(zhMap);
  const qual = buildQuality();
  const nsfw = await loadNsfwGroups();
  const local = await loadLocalVocab();

  const groups = [
    ...Array.from(rp.groups.values()),
    ...pose.groups,
    ...Array.from(neg.groups.values()),
    ...Array.from(qual.groups.values()),
    ...nsfw.groups,
    ...local.groups,
  ].sort((a, b) => (a.order || 9) - (b.order || 9) || String(a.name).localeCompare(String(b.name), "zh"));

  // 负向词是崩点清单（畸形手、多余手指、低分辨率……），彼此不互斥，必须能全部点进去。
  // 任何来源标了 multi:false 都在这里掰回 true：单选会让负向页签点第二个词时
  // 把第一个删掉（2026-12-22 用户实测：负向·手部 / 负向·解剖崩坏每次只留一个）。
  for (const g of groups) {
    if (g && g.polarity === "negative") g.multi = true;
  }

  const entries = [...rp.entries, ...neg.entries, ...qual.entries, ...nsfw.entries, ...local.entries];

  // 全局去重：buildRandomPerson 内部已去过一次，但 nsfw / local 是后拼的，
  // 必须在这里统一再过一遍，否则同组同英文会同时出现两次。
  // 同一 en 配不同中文时保留中文更长的那条（信息更全）。
  const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const seenKey = new Map();
  const uniq = [];
  for (const e of entries) {
    const key = `${e.group}||${norm(e.en)}`;
    const prev = seenKey.get(key);
    if (prev === undefined) {
      seenKey.set(key, uniq.length);
      uniq.push(e);
      continue;
    }
    if (String(e.zh || "").length > String(uniq[prev].zh || "").length) uniq[prev] = e;
  }
  // id 去重：同 id 不同内容时给后者加后缀，避免 React key 碰撞
  const idSeen = new Map();
  for (const e of uniq) {
    const base = String(e.id || "");
    if (!base) continue;
    const n = idSeen.get(base) || 0;
    idSeen.set(base, n + 1);
    if (n > 0) e.id = `${base}#${n + 1}`;
  }
  const totalRemoved = entries.length - uniq.length;
  const withZh = uniq.filter((e) => !e.zh_missing).length;

  const out = {
    schema_version: "1.0",
    generated_at: new Date().toISOString(),
    library: {
      id: "prompt-board",
      title_zh: "提示词画板词库",
      purpose: "mixed",
      sensitive: false,
      source: "本地人物词库 + 本地姿势库分类 + 手工维护的成人向补充组 + builtin 负面词",
    },
    stats: {
      groups: groups.length,
      entries: uniq.length,
      with_zh: withZh,
      zh_missing: uniq.length - withZh,
      skipped: rp.skipped,
      removed_duplicates: totalRemoved,
      pose_note: pose.note,
      nsfw_note: nsfw.note,
      local_note: local.note,
    },
    groups,
    terms: uniq,
  };

  if (OUT_FILE === join(userDir, "library.json")) {
    await saveLibrary(out);
  } else {
    await mkdir(dirname(OUT_FILE), { recursive: true });
    await writeFile(OUT_FILE, JSON.stringify(out, null, 1), "utf8");
  }
  console.log(JSON.stringify(out.stats, null, 2));
  console.log("写出:", OUT_FILE);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
