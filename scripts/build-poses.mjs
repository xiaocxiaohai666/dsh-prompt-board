#!/usr/bin/env node
/**
 * build-poses.mjs — dsh-prompt-board 姿势库索引构建器
 *
 * 输入：<姿势库根>（默认按环境变量 / 常见位置推导）
 *   data/pose-zh.json   顶层数组，每条 = 一张图（1439 条），字段：
 *                       id / 体系 / 姿势编号 / 分类 / 姿势名称 / 角度 / 缩略图 / 原图 / 检索
 *   img/<id>.png        主图（1439 个，平铺）
 *   thumbs/<id>.jpg     缩略图（同名不同扩展名，不是 .png）
 *
 * 输出：data/poses.json
 *
 * 设计要点
 *  - 图片分 4 个系列（文件名前缀）：full_sexy / full_single / pair60 / upper80v2，
 *    每个系列各自从 P001 编号，所以「P001」在四个系列里各有一份，纯编号不能当键。
 *  - id = 系列_编号（full_sexy_P001），同一姿势的多视角共享该 id，用 variant 区分；
 *    原始编号另存 pose 字段（P001）。共 288 个唯一姿势键。
 *  - variant 从文件名后缀解析：_front / _diag / _side / _high / _low
 *  - 分类取「体系 × 分类」二维组合（29 个"分类"名跨体系重名，必须带体系才不混）。
 *  - file / thumb 逐个 fs 校验存在性，缺失的跳过并计数，不写进索引。
 *  - 体积目标 ≤ 400 KB：items 每行一条（紧凑），超限自动去掉 tags 重写。
 *
 * 可重跑：纯读 + 覆盖写，无中间状态。
 *
 * 用法：node scripts/build-poses.mjs
 *       node scripts/build-poses.mjs --help
 *
 * 路径不在源码里写死：环境变量 > 命令行 > 默认值，见 scripts/_args.mjs。
 */

import {stateDir} from "../lib/storage.js";
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, printHelp, printEffective } from './_args.mjs';
import { localString } from "../lib/local-paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.join(HERE, '..');

const SPEC = [
  {
    key: 'poseRoot',
    flag: 'pose-root',
    env: 'PROMPT_BOARD_POSE_ROOT',
    kind: 'path',
    default: localString('poseRootFallback'),
    label: '姿势库根',
    desc: '需含 data/pose-zh.json、img/、thumbs/',
  },
  {
    key: 'out',
    flag: 'out',
    env: 'PROMPT_BOARD_POSES_OUT',
    kind: 'path',
    default: path.join(stateDir, 'poses.json'),
    label: '输出文件',
    desc: '写到这里',
  },
];

const ARGS = parseArgs(SPEC, process.argv.slice(2), {
  script: 'build-poses.mjs',
  description: '把姿势库索引成 data/poses.json（逐条校验图片存在性，超 400KB 自动去 tags）。',
});
if (ARGS.help) {
  printHelp(ARGS);
  process.exit(0);
}
printEffective(ARGS);

// ─── 路径 ────────────────────────────────────────────────────────────────
const ROOT = ARGS.values.poseRoot;
const IMG_DIR = path.join(ROOT, 'img');
const THUMB_DIR = path.join(ROOT, 'thumbs');
const MANIFEST = path.join(ROOT, 'data', 'pose-zh.json');
const OUT_FILE = ARGS.values.out;

const SIZE_LIMIT = 400 * 1024;

// ─── 体系顺序（取自 data/meta-zh.json 的「体系分类」） ────────────────────
const GROUP_ORDER = ['全身单人・性感系', '全身单人・标准系', '上半身单人', '双人缠绵'];

// ─── 分类英文名：key = "体系|分类" ───────────────────────────────────────
// pose.json（日文版）的「分類」是日文（立ち / 座り …），不能直接当英文用，
// 这里按语义人工映射，一个分类一条。
const NAME_EN = {
  '全身单人・性感系|站姿': 'standing',
  '全身单人・性感系|坐姿': 'sitting',
  '全身单人・性感系|趴卧': 'lying',
  '全身单人・性感系|跪立・四肢着地': 'kneeling',
  '全身单人・性感系|特殊': 'special',
  '全身单人・标准系|站姿': 'standing',
  '全身单人・标准系|坐姿': 'sitting',
  '全身单人・标准系|趴卧': 'lying',
  '全身单人・标准系|跪立': 'kneeling',
  '全身单人・标准系|蹲姿': 'squatting',
  '全身单人・标准系|前倾': 'leaning',
  '全身单人・标准系|侧坐・女孩坐': 'side-sitting',
  '全身单人・标准系|后仰・挺背': 'arched-back',
  '全身单人・标准系|扭身': 'twisted',
  '上半身单人|性感・大胆系': 'bold',
  '上半身单人|可爱系': 'cute',
  '上半身单人|挤胸・强调事业线系': 'cleavage',
  '双人缠绵|正常位（传教士）': 'missionary',
  '双人缠绵|后入位': 'doggy',
  '双人缠绵|骑乘位': 'cowgirl',
  '双人缠绵|背向坐位': 'reverse-sitting',
  '双人缠绵|面对面坐位': 'face-to-face-sitting',
  '双人缠绵|坐位': 'sitting',
  '双人缠绵|坐位贴身': 'sitting-close',
  '双人缠绵|立位': 'standing',
  '双人缠绵|立位贴身': 'standing-close',
  '双人缠绵|贴脸系': 'face-close',
  '双人缠绵|侧卧位': 'side-lying',
  '双人缠绵|趴卧': 'lying',
  '双人缠绵|贴身': 'close',
};

// ─── variant ↔ 角度 对照（构建时校验，运行时作为 variants 映射写进输出） ──
const VARIANT_ANGLE = {
  front: '正面',
  diag: '斜侧',
  side: '侧面',
  high: '俯视',
  low: '仰视',
};
const VARIANT_ORDER = ['front', 'diag', 'side', 'high', 'low'];

// ─── 工具 ────────────────────────────────────────────────────────────────
const skip = new Map(); // reason -> [filenames]
function addSkip(reason, name) {
  if (!skip.has(reason)) skip.set(reason, []);
  skip.get(reason).push(name);
}

/** 读 PNG IHDR 取宽高（不依赖任何图像库） */
function pngSize(abs) {
  const buf = Buffer.alloc(24);
  let fd;
  try {
    fd = fs.openSync(abs, 'r');
    fs.readSync(fd, buf, 0, 24, 0);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (buf.readUInt32BE(0) !== 0x89504e47) return null; // PNG magic
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/** 从 id / 文件名解析 variant */
function parseVariant(idOrName) {
  const base = path.basename(String(idOrName), path.extname(String(idOrName)));
  const m = /_(front|diag|side|high|low)$/.exec(base);
  return m ? m[1] : null;
}

/** 拆出「系列 + 编号 + 视角」：full_sexy_P001_front → {series,pose,variant} */
function parseKey(idOrName) {
  const base = path.basename(String(idOrName), path.extname(String(idOrName)));
  const m = /^(.*)_(P\d+)_(front|diag|side|high|low)$/.exec(base);
  if (!m) return { series: null, pose: null, variant: parseVariant(base) };
  return { series: m[1], pose: m[2], variant: m[3] };
}

// ─── 1. 读清单 ───────────────────────────────────────────────────────────
if (!fs.existsSync(MANIFEST)) {
  console.error(`[FATAL] 清单不存在: ${MANIFEST}`);
  process.exit(1);
}
const raw = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
if (!Array.isArray(raw)) {
  console.error(`[FATAL] pose-zh.json 顶层不是数组，实际为 ${typeof raw}`);
  process.exit(1);
}

// ─── 2. 磁盘全集 ─────────────────────────────────────────────────────────
const diskImgs = fs.readdirSync(IMG_DIR).filter((f) => f.toLowerCase().endsWith('.png'));
const diskThumbs = new Set(fs.readdirSync(THUMB_DIR));
const diskImgSet = new Set(diskImgs);

// ─── 3. 分类聚合（体系 × 分类） ───────────────────────────────────────────
const catKeyOf = (r) => `${r['体系']}|${r['分类']}`;
const catCount = new Map();
for (const r of raw) {
  const k = catKeyOf(r);
  catCount.set(k, (catCount.get(k) || 0) + 1);
}

const catList = [...catCount.keys()].sort((a, b) => {
  const [ga, ca] = a.split('|');
  const [gb, cb] = b.split('|');
  const ia = GROUP_ORDER.indexOf(ga);
  const ib = GROUP_ORDER.indexOf(gb);
  if (ia !== ib) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  return catCount.get(b) - catCount.get(a) || ca.localeCompare(cb, 'zh');
});

const catIdOf = new Map(); // "体系|分类" -> "cat_N"
const categories = catList.map((k, i) => {
  const id = `cat_${i + 1}`;
  catIdOf.set(k, id);
  const [group, name] = k.split('|');
  const nameEn = NAME_EN[k];
  if (!nameEn) addSkip('category-without-en', k);
  return {
    id,
    name,
    nameEn: nameEn || 'unknown',
    group,
    count: catCount.get(k),
  };
});

// ─── 4. 逐条构建 item ────────────────────────────────────────────────────
const seen = new Set();
const items = [];
const withTags = [];

for (const r of raw) {
  const id = String(r['id'] || '').trim();
  const relImg = String(r['原图'] || '').replace(/\\/g, '/');
  const relThumb = String(r['缩略图'] || '').replace(/\\/g, '/');
  const file = relImg ? path.basename(relImg) : '';
  const thumb = relThumb ? path.basename(relThumb) : '';

  if (!id || !file || !thumb) {
    addSkip('manifest-incomplete', id || '(no-id)');
    continue;
  }
  if (seen.has(file)) {
    addSkip('duplicate-entry', file);
    continue;
  }
  if (!diskImgSet.has(file)) {
    addSkip('missing-img', file);
    continue;
  }
  if (!diskThumbs.has(thumb)) {
    addSkip('missing-thumb', file);
    continue;
  }

  const variant = parseVariant(id) || parseVariant(file) || 'unknown';
  if (variant === 'unknown') addSkip('unknown-variant', file);
  // 清单声明的角度与后缀不一致时记一笔（不阻断，仍以文件名后缀为准）
  if (VARIANT_ANGLE[variant] && r['角度'] && VARIANT_ANGLE[variant] !== r['角度']) {
    addSkip('angle-mismatch', `${file}(${r['角度']}≠${VARIANT_ANGLE[variant]})`);
  }

  const size = pngSize(path.join(IMG_DIR, file));
  if (!size) addSkip('bad-png-header', file);

  // 系列_编号 才是唯一姿势键；纯 P001 在 4 个系列里各有一份，会撞车
  const key = parseKey(id).series
    ? parseKey(id)
    : parseKey(file);
  const poseId = key.series ? `${key.series}_${key.pose}` : id;
  if (!key.series) addSkip('unparsed-series', file);

  seen.add(file);
  const catKey = catKeyOf(r);
  const item = {
    id: poseId,
    pose: key.pose || String(r['姿势编号'] || '').trim(),
    file,
    thumb,
    category: catIdOf.get(catKey) || null,
    variant,
    w: size ? size.w : 0,
    h: size ? size.h : 0,
  };
  items.push(item);

  const poseName = String(r['姿势名称'] || '').trim();
  if (poseName) withTags.push({ item, tags: [poseName] });
}

// 磁盘有、清单没有的图 → 无法分类，跳过并计数
for (const f of diskImgs) {
  if (!seen.has(f)) addSkip('not-in-manifest', f);
}

// 同 P 编号内按 variant 固定顺序排列，便于前端分组展示
const orderKey = (v) => {
  const i = VARIANT_ORDER.indexOf(v);
  return i < 0 ? 99 : i;
};
items.sort((a, b) => {
  if (a.id !== b.id) return a.id.localeCompare(b.id);
  return orderKey(a.variant) - orderKey(b.variant) || a.file.localeCompare(b.file);
});for (const t of withTags) t.item.tags = t.tags;

// 姿势键 / 系列 统计
const uniquePoses = new Set(items.map((it) => it.id));
const seriesMap = {};
for (const it of items) {
  const s = it.id.replace(/_P\d+$/, '');
  seriesMap[s] = (seriesMap[s] || 0) + 1;
}

// ─── 5. 序列化（items 每行一条，保证可读又紧凑） ──────────────────────────
function serialize(includeTags) {
  const now = new Date().toISOString();
  const skipSummary = {};
  for (const [reason, list] of skip) skipSummary[reason] = list.length;

  const L = [];
  L.push('{');
  L.push(`  "generatedAt": ${JSON.stringify(now)},`);
  L.push(`  "source": ${JSON.stringify(ROOT)},`);
  L.push(`  "imageCount": ${diskImgs.length},`);
  L.push(`  "itemCount": ${items.length},`);
  L.push(`  "poseCount": ${uniquePoses.size},`);
  L.push(`  "skipped": ${JSON.stringify(skipSummary)},`);
  L.push(`  "variants": ${JSON.stringify(VARIANT_ANGLE)},`);
  L.push(`  "series": ${JSON.stringify(seriesMap)},`);
  L.push('  "categories": [');
  categories.forEach((c, i) => {
    L.push(`    ${JSON.stringify(c)}${i === categories.length - 1 ? '' : ','}`);
  });
  L.push('  ],');
  L.push('  "items": [');
  items.forEach((it, i) => {
    let obj = it;
    if (!includeTags && it.tags) {
      const { tags, ...rest } = it;
      obj = rest;
    }
    L.push(`    ${JSON.stringify(obj)}${i === items.length - 1 ? '' : ','}`);
  });
  L.push('  ]');
  L.push('}');
  L.push('');
  return L.join('\n');
}

let text = serialize(true);
let tagsKept = true;
if (Buffer.byteLength(text, 'utf8') > SIZE_LIMIT) {
  text = serialize(false);
  tagsKept = false;
}

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, text, 'utf8');
const bytes = fs.statSync(OUT_FILE).size;

// ─── 6. 报告 ─────────────────────────────────────────────────────────────
const skippedTotal = [...skip.values()].reduce((a, b) => a + b.length, 0);
const variantCount = new Map();
for (const it of items) variantCount.set(it.variant, (variantCount.get(it.variant) || 0) + 1);

console.log('=== build-poses ===');
console.log(`源清单      : ${MANIFEST} (${raw.length} 条)`);
console.log(`磁盘图片    : ${diskImgs.length} png / ${diskThumbs.size} thumb`);
console.log(`收录        : ${items.length}`);
console.log(`跳过        : ${skippedTotal}`);
if (skip.size) {
  for (const [reason, list] of skip) {
    console.log(`  - ${reason}: ${list.length}  例: ${list.slice(0, 3).join(', ')}`);
  }
} else {
  console.log('  - (无)');
}
console.log(`分类        : ${categories.length}`);
console.log(`姿势键      : ${uniquePoses.size} 个（系列_编号）`);
console.log(`系列        : ${Object.entries(seriesMap).map(([k, v]) => `${k}=${v}`).join(' ')}`);
console.log(`variant     : ${[...variantCount.entries()].map(([k, v]) => `${k}=${v}`).join(' ')}`);
console.log(`tags        : ${tagsKept ? '保留（姿势名称）' : '已去除（超体积上限）'}`);
console.log(`输出        : ${OUT_FILE}`);
console.log(`字节        : ${bytes} (${(bytes / 1024).toFixed(1)} KB) ${bytes <= SIZE_LIMIT ? 'OK ≤400KB' : '⚠ 超限'}`);
console.log(`对账        : 磁盘 ${diskImgs.length} = 收录 ${items.length} + 跳过 ${skippedTotal} → ${diskImgs.length === items.length + skippedTotal ? '一致' : '不一致（清单含重复或缺失项）'}`);
