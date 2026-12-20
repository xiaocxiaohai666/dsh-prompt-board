/**
 * scripts/verify.mjs —— 一条命令跑完全部发布前检查。
 *
 *   node scripts/verify.mjs
 *   node scripts/verify.mjs --json          # 机器可读
 *   node scripts/verify.mjs --no-net        # 跳过 ComfyUI 联网项
 *   node scripts/verify.mjs --help
 *
 * 三步：
 *   1. 跑 compat-check.mjs 的全部检查（直接 import runChecks，不复制代码）
 *   2. 跑四个 build-*.mjs 的 --help，只验证它们能被 node 解析并打印帮助，
 *      不实际生成数据（生成数据会覆盖 data/*.json，不该在自检里做）
 *   3. 汇总一张表：检查项 / 结果 / 说明，最后一行打印总结论与退出码
 *
 * 宿主根取值顺序：--dsh-root > PROMPT_BOARD_DSH_ROOT > 默认值（作者本机路径）。
 * 宿主目录不存在的机器上，依赖宿主的五项由 compat-check 报 SKIP，不计失败。
 *
 * 没有 FAIL → exit 0（PASS / WARN / SKIP 都算过）；任一 FAIL → exit 1。
 * 只用 node 内置模块。
 */
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { runChecks, printRows, resolveDshRoot } from "./compat-check.mjs";
import { runStorageChecks } from "./check-storage.mjs";
import { parseArgs, printHelp, printEffective, textWidth } from "./_args.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

/** 第二步要验的四个构建脚本。 */
const BUILD_SCRIPTS = [
  "build-library.mjs",
  "build-workflows.mjs",
  "build-poses.mjs",
  "build-workflow-meta.mjs",
  "ui2api.mjs",
];

/** 画布离线自检：Host 核心 + 前端子图展开纯函数 + 画布功能静态契约。 */
const CANVAS_SCRIPTS = [
  "check-canvas-core.mjs",
  "check-canvas-subgraph.mjs",
  "check-canvas-features.mjs",
];

const SPEC = [
  {
    key: "dshRoot",
    flag: "dsh-root",
    env: "PROMPT_BOARD_DSH_ROOT",
    kind: "path",
    default: "D:\\dsh_desk\\resources\\app\\dsh",
    label: "宿主 dsh 根",
    desc: "透传给 compat-check；目录不存在时依赖宿主的项报 SKIP",
  },
  {
    key: "noNet",
    flag: "no-net",
    env: "PROMPT_BOARD_NO_NET",
    kind: "bool",
    default: false,
    label: "跳过联网检查",
    desc: "CI / 无 ComfyUI 环境下用",
  },
  {
    key: "json",
    flag: "json",
    env: "PROMPT_BOARD_JSON",
    kind: "bool",
    default: false,
    label: "JSON 输出",
    desc: "机器可读结果，供 CI 消费",
  },
];

/**
 * 跑一个 build 脚本的 --help。
 * 判定：exit 0 且 stdout 里有「用法」与「生效配置」两类信息即为通过。
 * 只跑 --help，不生成任何数据。
 */
function checkHelp(scriptName) {
  const abs = join(HERE, scriptName);
  const row = { group: "构建脚本", name: `${scriptName} --help`, status: "PASS", detail: "" };
  if (!existsSync(abs)) {
    return { ...row, status: "FAIL", detail: "脚本不存在" };
  }
  const r = spawnSync(process.execPath, [abs, "--help"], {
    // 用脚本自己的目录当 cwd，import "./_args.mjs" 才能解析到
    cwd: HERE,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (r.error) {
    return { ...row, status: "FAIL", detail: `spawn 失败：${r.error.message}` };
  }
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  if (r.status !== 0) {
    const msg = String(r.stderr || r.stdout || "").trim().split(/\r?\n/).slice(0, 2).join(" / ");
    return { ...row, status: "FAIL", detail: `exit ${r.status}：${msg.slice(0, 200)}` };
  }
  const hasUsage = /用法[:：]\s*node scripts\//.test(out);
  const hasEffective = /生效配置/.test(out) || /当前生效值/.test(out);
  const envCount = (out.match(/env PROMPT_BOARD_[A-Z_]+/g) || []).length;
  if (!hasUsage) {
    return { ...row, status: "FAIL", detail: "帮助里找不到「用法」行" };
  }
  if (!hasEffective) {
    return { ...row, status: "FAIL", detail: "帮助里找不到生效配置 / 当前生效值" };
  }
  return { ...row, status: "PASS", detail: `node 可解析 · --help 退出 0 · 帮助完整 · ${envCount} 个环境变量可配` };
}

/** 跑四个 build 脚本的 --help。 */
function checkBuildHelps() {
  return BUILD_SCRIPTS.map(checkHelp);
}

/**
 * 跑工作流防线（guard-workflows.mjs）。
 *
 * 为什么要接进 verify：防线脚本单独放着不会有人主动跑，等于白建。
 * verify 是发布前必跑的入口，接进来才能真正拦住「改完工作流但没验」。
 *
 * 判定：
 *   - exit 0 → PASS
 *   - exit 1 → FAIL（有真问题：缺模型 / LoRA 维度不匹配 / 节点未注册 / 槽位错 / 重复 id）
 *   - ComfyUI 没开时 G3/G4 会跳过，脚本自己会说明，这里不额外判负
 */
function checkGuard() {
  const abs = join(HERE, "guard-workflows.mjs");
  const row = { group: "工作流防线", name: "guard-workflows.mjs", status: "PASS", detail: "" };
  if (!existsSync(abs)) {
    return { ...row, status: "FAIL", detail: "脚本不存在" };
  }
  const r = spawnSync(process.execPath, [abs, "--json"], {
    cwd: HERE,
    encoding: "utf8",
    timeout: 180_000,
  });
  if (r.error) {
    return { ...row, status: "FAIL", detail: `spawn 失败：${r.error.message}` };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(String(r.stdout || "").trim());
  } catch { /* 解析失败按 exit code 判 */ }

  if (r.status === 0) {
    const detail = parsed
      ? `${parsed.total} 条工作流 · 硬错误 0 · 软告警 ${parsed.softWarns}`
      : "全部通过";
    return { ...row, status: "PASS", detail };
  }
  const detail = parsed
    ? `硬错误 ${parsed.hardErrors} 条 · 软告警 ${parsed.softWarns} 条`
    : `exit ${r.status}：${String(r.stderr || r.stdout || "").trim().split(/\r?\n/)[0].slice(0, 160)}`;
  return { ...row, status: "FAIL", detail };
}

/** 跑画布离线自检脚本：exit 0 → PASS；任一失败 → FAIL。 */
function checkCanvasScripts() {
  return CANVAS_SCRIPTS.map((scriptName) => {
    const abs = join(HERE, scriptName);
    const row = { group: "画布自检", name: scriptName, status: "PASS", detail: "" };
    if (!existsSync(abs)) return { ...row, status: "FAIL", detail: "脚本不存在" };
    const r = spawnSync(process.execPath, [abs], {
      cwd: HERE,
      encoding: "utf8",
      timeout: 180_000,
    });
    if (r.error) return { ...row, status: "FAIL", detail: `spawn 失败：${r.error.message}` };
    const out = `${r.stdout || ""}`;
    const summary = out.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || "";
    if (r.status === 0) return { ...row, status: "PASS", detail: summary.slice(0, 200) || "全部通过" };
    const err = `${r.stderr || ""}${r.stdout || ""}`.trim().split(/\r?\n/);
    return {
      ...row,
      status: "FAIL",
      detail: (err.find((l) => /FAIL|结果：|RESULT/.test(l)) || err.slice(-1)[0] || `exit ${r.status}`).slice(0, 200),
    };
  });
}

/** 等宽表格（中文按两格算）。说明列超过 maxDetail 就截断，否则长行会被终端折行，表就散了。 */
function renderTable(headers, rows, maxDetail = 62) {
  const cellOf = (r, i) => {
    const s = String(r[i] ?? "");
    if (i !== 2 || textWidth(s) <= maxDetail) return s;
    // 按显示宽度截断，留一位给省略号
    let out = "";
    for (const ch of s) {
      if (textWidth(out + ch) > maxDetail - 1) break;
      out += ch;
    }
    return `${out}…`;
  };
  const cells = rows.map((r) => headers.map((_, i) => cellOf(r, i)));
  const widths = headers.map((h, i) =>
    Math.max(textWidth(h), ...cells.map((r) => textWidth(String(r[i] ?? ""))))
  );
  const line = (arr) =>
    arr
      .map((c, i) => {
        const s = String(c ?? "");
        return s + " ".repeat(Math.max(0, widths[i] - textWidth(s)));
      })
      .join("  ")
      .replace(/\s+$/, "");
  const out = [];
  out.push(line(headers));
  out.push(widths.map((w) => "─".repeat(w)).join("  "));
  for (const r of cells) out.push(line(r));
  return out;
}

async function main() {
  const ARGS = parseArgs(SPEC, process.argv.slice(2), {
    script: "verify.mjs",
    description: "一条命令跑完全部发布前检查：compat-check 全量 + 四个 build 脚本的 --help + 汇总表。",
  });
  if (ARGS.help) {
    printHelp(ARGS);
    process.exit(0);
  }

  // 宿主根按 --dsh-root > PROMPT_BOARD_DSH_ROOT > 默认值 定；回填进 ARGS，
  // 让「生效配置」那行打的是真正在用的值，而不是 parseArgs 的 default。
  const dshRoot = resolveDshRoot(ARGS.values.dshRoot);
  if (dshRoot !== ARGS.values.dshRoot) {
    ARGS.values.dshRoot = dshRoot;
    ARGS.sources.dshRoot = process.env.PROMPT_BOARD_DSH_ROOT &&
      String(process.env.PROMPT_BOARD_DSH_ROOT).trim() === dshRoot
      ? "env PROMPT_BOARD_DSH_ROOT"
      : "--dsh-root";
  }

  const compat = await runChecks({
    dshRoot,
    noNet: ARGS.values.noNet,
  });
  const helps = checkBuildHelps();
  const guard = checkGuard();
  const storage = await runStorageChecks();
  const canvas = checkCanvasScripts();

  const rows = [...compat.rows, ...helps, ...storage, guard, ...canvas];
  const failed = rows.filter((r) => r.status === "FAIL");
  const warned = rows.filter((r) => r.status === "WARN");
  const skipped = rows.filter((r) => r.status === "SKIP");
  const passed = rows.filter((r) => r.status === "PASS");
  // 只有 FAIL 决定退出码：SKIP 与 WARN 都是「过了，只是有条件 / 有建议」。
  const exitCode = failed.length ? 1 : 0;
  const hostMissing = Boolean(compat.hostMissing);

  if (ARGS.values.json) {
    console.log(
      JSON.stringify(
        {
          ok: exitCode === 0,
          exitCode,
          total: rows.length,
          dshRoot: compat.dshRoot || dshRoot,
          hostMissing,
          counts: {
            PASS: passed.length,
            FAIL: failed.length,
            WARN: warned.length,
            SKIP: skipped.length,
          },
          rows,
        },
        null,
        2,
      ),
    );
    process.exit(exitCode);
  }

  printEffective(ARGS);
  console.log("");
  console.log("=== 第一部分：compat-check 全量 ===");
  printRows(compat.rows);
  console.log("");
  console.log("=== 第二部分：四个 build 脚本 --help ===");
  printRows(helps);

  console.log("");
  console.log("=== 汇总 ===");
  const table = renderTable(
    ["检查项", "结果", "说明"],
    rows.map((r) => [r.name, r.status, r.detail]),
  );
  for (const l of table) console.log(l);

  console.log("");
  console.log(
    `统计 ${rows.length} 项：PASS ${passed.length} / FAIL ${failed.length} / WARN ${warned.length} / SKIP ${skipped.length}`,
  );
  if (hostMissing) {
    // ComfyUI 那条 SKIP 是 --no-net 造成的，跟宿主无关，别算进「依赖宿主的项」。
    const hostSkips = skipped.filter((r) => r.group === "兼容层" && r.name !== "ComfyUI").length;
    console.log(
      `宿主目录不存在（${compat.dshRoot || dshRoot}）：依赖宿主的 ${hostSkips} 项按 SKIP 处理，不计失败。`,
    );
    console.log("  要真正校验兼容性：--dsh-root=<dsh 安装根> 或设 PROMPT_BOARD_DSH_ROOT。");
  }
  if (failed.length) {
    console.log("");
    console.log("失败项：");
    for (const r of failed) console.log(`  ✗ [${r.group}] ${r.name} — ${r.detail}`);
    if (warned.length) {
      console.log("");
      console.log("需要清掉但不阻塞发布的：");
      for (const r of warned) console.log(`  ! [${r.group}] ${r.name} — ${r.detail}`);
    }
    console.log("");
    console.log(`总结论：${failed.length} 项失败，不可发布。退出码 ${exitCode}`);
  } else {
    if (warned.length) {
      console.log("");
      console.log("需要清掉但不阻塞发布的：");
      for (const r of warned) console.log(`  ! [${r.group}] ${r.name} — ${r.detail}`);
    }
    console.log("");
    const tail = [
      `${warned.length} 项 WARN 可清理`,
      skipped.length ? `${skipped.length} 项 SKIP` : "",
    ].filter(Boolean).join("，");
    console.log(`总结论：没有失败项（${tail}）。退出码 ${exitCode}`);
  }

  process.exit(exitCode);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export { main as runVerify, checkBuildHelps };
