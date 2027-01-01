/**
 * 把磁盘上的工作流归一成提示词画板吃的 data/workflows.json。
 *
 * 输出：本插件 data/workflows.json
 *
 * 2026-12-11 改：旧实现只读 promptlib/_WORKFLOWS.json（wf-scout 产出，38 条，
 * 不含新建的 24-aurora-dual），导致每次重建都把 24 号冲掉。改为走
 * lib/scan-workflows.js 的 scanWorkflows()：以现有 workflows.json 作基线，
 * 实时扫描 ComfyUI 根 / 用户工作流目录 / MOSS API 目录 / 自建工作流库，
 * 磁盘有、基线没有的条目现场解析（多阶段采样器、负向键、尺寸都按判据取），
 * 基线有、磁盘没有的标 missing 而不删。字段结构与前端一致，client.js 不用动。
 *
 * 用法：node scripts/build-workflows.mjs
 *       node scripts/build-workflows.mjs --help
 *       node scripts/build-workflows.mjs --dirs="<盘符 A>;<盘符 B>"
 *
 * 扫描目录不在源码里写死：环境变量 > 命令行 > lib/scan-workflows.js 的 DEFAULT_DIRS。
 */
import {stateDir} from "../lib/storage.js";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { scanWorkflows, DEFAULT_DIRS } from "../lib/scan-workflows.js";
import { parseArgs, printHelp, printEffective } from "./_args.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const DATA = stateDir;
const OUT = join(DATA, "workflows.json");

const SPEC = [
  {
    key: "dirs",
    flag: "dirs",
    env: "PROMPT_BOARD_WORKFLOW_DIRS",
    kind: "dirs",
    default: DEFAULT_DIRS,
    label: "工作流目录",
    desc: "分号分隔；来自 lib/scan-workflows.js 的 DEFAULT_DIRS",
  },
  {
    key: "maxFiles",
    flag: "max-files",
    env: "PROMPT_BOARD_MAX_WORKFLOW_FILES",
    kind: "number",
    default: 200,
    label: "收文件上限",
    desc: "超出部分丢弃并在 notes 里报出",
  },
  {
    key: "out",
    flag: "out",
    env: "PROMPT_BOARD_WORKFLOWS_OUT",
    kind: "path",
    default: OUT,
    label: "输出文件",
    desc: "写到这里",
  },
];

const ARGS = parseArgs(SPEC, process.argv.slice(2), {
  script: "build-workflows.mjs",
  description: "扫描磁盘上的工作流，合并现有基线，写出 data/workflows.json。",
});
if (ARGS.help) {
  printHelp(ARGS);
  process.exit(0);
}
printEffective(ARGS);

const DIRS = ARGS.values.dirs;
const OUT_FILE = ARGS.values.out;

async function main() {
  // 扫描目录全不存在时提前说一声：scanWorkflows 会把它们记进 missingDirs，
  // 但那条信息埋在 notes 里，先打出来更直观。
  const gone = DIRS.filter((d) => !existsSync(d));
  if (gone.length) {
    console.log(`[WARN] ${gone.length}/${DIRS.length} 个扫描目录不存在：${gone.join(" | ")}`);
  }

  // 以现有 workflows.json 为基线；读不到就当空基线（首次构建）
  let base = null;
  if (existsSync(OUT_FILE)) {
    try {
      base = JSON.parse(await readFile(OUT_FILE, "utf8"));
    } catch {
      base = null;
    }
  }

  const out = await scanWorkflows({ dirs: DIRS, base, maxFiles: ARGS.values.maxFiles });

  await mkdir(dirname(OUT_FILE), { recursive: true });
  await writeFile(OUT_FILE, JSON.stringify(out), "utf8");
  console.log(JSON.stringify(out.stats, null, 2));
  console.log(
    "可跑:",
    out.workflows.filter((w) => w.format === "api" && !w.disabled && !w.missing).map((w) => w.id).join(", "),
  );
  if (out.notes && out.notes.length) console.log("备注:", out.notes.join(" | "));
  console.log("写出:", OUT_FILE);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
