/**
 * scripts/_args.mjs —— 四个 build-*.mjs 共用的参数解析器。
 *
 * 解决的问题：脚本里写死 `D:\ComfyUI`、`D:\AI-Pose-Gallery-zh` 这类本机盘符路径，
 * 换台机器就得改源码。这里统一成三层：
 *
 *   1. 环境变量（PROMPT_BOARD_*）
 *   2. 命令行参数（--flag=value / --flag value）
 *   3. 内置默认值（保留本机现状，作为开箱即用的默认）
 *
 * 优先级就是上面这个顺序 —— 环境变量压过命令行。这是任务约定的顺序，
 * 不要按「CLI 通常压 env」的惯例改回去。要临时压过环境变量时先 unset。
 *
 * 用法：
 *   import { parseArgs, printHelp, printEffective } from "./_args.mjs";
 *
 *   const SPEC = [
 *     { key: "poseRoot", flag: "pose-root", env: "PROMPT_BOARD_POSE_ROOT",
 *       kind: "path", default: "D:\\AI-Pose-Gallery-zh", label: "姿势库根目录" },
 *   ];
 *   const ARGS = parseArgs(SPEC, process.argv.slice(2), {
 *     script: "build-poses.mjs",
 *     description: "把姿势库索引成 data/poses.json",
 *   });
 *   if (ARGS.help) { printHelp(ARGS); process.exit(0); }
 *   printEffective(ARGS);
 *
 * 只用 node 内置模块，无任何 npm 依赖。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

const TRUE_SET = new Set(["1", "true", "yes", "on", "y", "是"]);
const FALSE_SET = new Set(["0", "false", "no", "off", "n", "否"]);

/** 把用户给的 spec 条目补全成内部结构，字段缺省值都在这里定。 */
function normalize(item) {
  return {
    key: String(item.key),
    flag: String(item.flag || item.key),
    aliases: Array.isArray(item.aliases) ? item.aliases.map(String) : [],
    env: item.env ? String(item.env) : "",
    // path / string / dirs / number / bool
    kind: item.kind || "string",
    default: item.default,
    label: item.label || item.flag || item.key,
    desc: item.desc || "",
    // false = 不在「生效配置」那一行里显示（例如 --oi 这种一次性输入）
    show: item.show !== false,
  };
}

/** 按 kind 把字符串转成目标类型。解析不出来就退回默认值，不抛错。 */
function coerce(item, raw) {
  const text = raw === undefined || raw === null ? "" : String(raw);
  switch (item.kind) {
    case "dirs": {
      // 目录列表：分号或换行分隔（兼容 Windows 路径里没有分号这一点）
      const list = text
        .split(/[;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      return list.length ? list : item.default;
    }
    case "number": {
      const n = Number(text);
      return Number.isFinite(n) ? n : item.default;
    }
    case "bool": {
      const t = text.trim().toLowerCase();
      if (TRUE_SET.has(t)) return true;
      if (FALSE_SET.has(t)) return false;
      return Boolean(item.default);
    }
    case "path":
    case "string":
    default:
      return text.trim() || item.default;
  }
}

/**
 * 解析参数。
 *
 * @param {Array<object>} spec 参数定义
 * @param {string[]} [argv]    process.argv.slice(2)
 * @param {{script?:string, description?:string}} [meta]
 * @returns {{values:object, sources:object, spec:object[], unknown:string[],
 *           help:boolean, envUsed:string[], meta:object}}
 */
export function parseArgs(spec, argv = process.argv.slice(2), meta = {}) {
  const items = (spec || []).map(normalize);
  const cli = new Map();
  const unknown = [];
  const help = argv.some((a) => a === "--help" || a === "-h");

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") continue;
    if (!String(raw).startsWith("--")) {
      unknown.push(String(raw));
      continue;
    }
    const eq = raw.indexOf("=");
    const name = (eq >= 0 ? raw.slice(2, eq) : raw.slice(2)).trim();
    let value = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const item = items.find((it) => it.flag === name || it.aliases.includes(name));
    if (!item) {
      unknown.push(String(raw));
      continue;
    }
    if (value === undefined) {
      const next = argv[i + 1];
      if (item.kind === "bool" && (next === undefined || String(next).startsWith("--"))) {
        // 布尔开关：--dry 后面没跟值就是 true
        value = "true";
      } else if (next !== undefined && !String(next).startsWith("--")) {
        value = String(next);
        i += 1;
      } else {
        value = item.kind === "bool" ? "true" : "";
      }
    }
    cli.set(item.key, value);
  }

  const values = {};
  const sources = {};
  const envUsed = [];
  for (const item of items) {
    const envRaw = item.env ? process.env[item.env] : undefined;
    if (envRaw !== undefined && String(envRaw).trim() !== "") {
      values[item.key] = coerce(item, envRaw);
      sources[item.key] = `env ${item.env}`;
      envUsed.push(item.env);
    } else if (cli.has(item.key)) {
      values[item.key] = coerce(item, cli.get(item.key));
      sources[item.key] = `--${item.flag}`;
    } else {
      values[item.key] = item.default;
      sources[item.key] = "默认值";
    }
  }

  return { values, sources, spec: items, unknown, help, envUsed, meta };
}

/** 把值格式化成一行里能看的样子。 */
function fmt(v) {
  if (Array.isArray(v)) return v.length ? v.join(";") : "(空)";
  if (v === "" || v === undefined || v === null) return "(未设置)";
  return String(v);
}

/**
 * 打印「生效配置」一行。
 *
 * 只一行，脚本一启动就打，跑之前就能看出路径是不是指错了地方。
 * 括号里是这一项从哪来的：env XXX / --flag / 默认值。
 */
export function printEffective(res) {
  const parts = res.spec
    .filter((it) => it.show)
    .map((it) => `${it.label}=${fmt(res.values[it.key])}[${res.sources[it.key]}]`);
  console.log(`生效配置  ${parts.join("  ")}`);
}

/**
 * 打印帮助。含所有可用参数与当前生效值。
 */
export function printHelp(res) {
  const { spec: items, values, sources, meta } = res;
  const script = meta.script || "script.mjs";
  console.log(`用法: node scripts/${script} [选项]`);
  if (meta.description) {
    console.log("");
    console.log(meta.description);
  }
  console.log("");
  console.log("选项（优先级：环境变量 > 命令行 > 默认值）:");
  const flags = items.map((it) => {
    const names = [`--${it.flag}`, ...it.aliases.map((a) => `--${a}`)].join(" / ");
    return {
      left: it.kind === "bool" ? names : `${names}=<值>`,
      kind: it.kind,
      label: it.label,
      env: it.env,
      fallback: fmt(it.default),
      desc: it.desc,
    };
  });
  const pad = Math.max(...flags.map((f) => width(f.left)), 24);
  for (const f of flags) {
    const tag = f.kind === "dirs" ? "（分号分隔多值）" : f.kind === "bool" ? "（开关）" : "";
    console.log(`  ${padEndWidth(f.left, pad)}  ${f.label}${tag}`);
    const bits = [];
    if (f.env) bits.push(`env ${f.env}`);
    bits.push(`默认 ${f.fallback}`);
    if (f.desc) bits.push(f.desc);
    console.log(`  ${" ".repeat(pad)}  ${bits.join(" · ")}`);
  }
  console.log("");
  console.log("当前生效值:");
  for (const it of items) {
    console.log(`  ${it.label}: ${fmt(values[it.key])}   ← ${sources[it.key]}`);
  }
  console.log("");
  console.log("示例:");
  console.log(`  node scripts/${script} --help`);
  for (const it of items.slice(0, 2)) {
    if (it.kind === "path") console.log(`  node scripts/${script} --${it.flag}="E:\\另一台机器\\路径"`);
    if (it.kind === "dirs") console.log(`  node scripts/${script} --${it.flag}="D:\\a;E:\\b"`);
  }
}

// ── 等宽对齐（中文占两格） ────────────────────────────────────────────────

/** 终端可见宽度：CJK 全角算 2，其余算 1。 */
function width(s) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    w +=
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6)
        ? 2
        : 1;
  }
  return w;
}

function padEndWidth(s, target) {
  const gap = target - width(s);
  return gap > 0 ? String(s) + " ".repeat(gap) : String(s);
}

// ── 路径推导帮手 ──────────────────────────────────────────────────────────

/**
 * ComfyUI 安装根 → 真正含 custom_nodes/models/input 的那一层。
 *
 * 三种给法都要认：
 *   D:\ComfyUI                                    （portable 外层）
 *   D:\ComfyUI\ComfyUI_windows_portable           （中间层）
 *   D:\ComfyUI\ComfyUI_windows_portable\ComfyUI   （内层）
 */
export function comfyInner(root) {
  const r = String(root || "").trim();
  if (!r) return "";
  const cands = [join(r, "ComfyUI_windows_portable", "ComfyUI"), join(r, "ComfyUI"), r];
  for (const c of cands) {
    if (existsSync(join(c, "custom_nodes")) || existsSync(join(c, "main.py"))) return c;
  }
  return cands[0];
}

export { width as textWidth };
