/**
 * 数据落点隔离自检（判据 #6「fresh install 模拟」的落点专版）。
 *
 * 核心问题：作者本机 base 命中写死路径时把数据写到 L5 外部目录，
 * 但别人 checkout 到别的路径时，旧实现把 userDir/stateDir 双双击退到插件随包
 * data/ —— 用户词库与个人数据写进安装目录，升级/重装即丢。
 *
 * 本脚本把 storage.js 复制到一个模拟的「别人 checkout」目录，用干净 env 起
 * 独立 node 子进程 import，断言：
 *   1. 别人的落点不在插件包目录内（关键回归）
 *   2. 首次使用时随包词库被 seed 到用户态目录，新人开盒不空白
 *   3. env 显式覆盖优先于 homedir 目录
 *   4. 作者本机 L5 分支仍在源码里（防误删作者数据）
 *
 * 可被 import 的 runStorageChecks() 返回与 compat-check 同形状的 rows，
 * 由 verify.mjs 合并入总表；也可单独 `node scripts/check-storage.mjs` 跑。
 */
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const STORAGE_SRC = join(ROOT, 'lib', 'storage.js');

const norm = (p) => String(p).replace(/\\/g, '/').toLowerCase();

/** 在独立进程里 import 临时目录的 storage.js，拿到它算出的落点。 */
function probe(storagePath, extraEnv) {
  const code = `
    import { pathToFileURL } from 'node:url';
    import { readFileSync } from 'node:fs';
    const m = await import(pathToFileURL(process.argv[1]).href);
    let seeded = false;
    try { seeded = readFileSync(m.userDir + '/library.json','utf8').includes('SEED-MARKER'); } catch {}
    process.stdout.write(JSON.stringify({
      stateDir: m.stateDir, userDir: m.userDir, bundled: m.bundled,
      usingBundled: m.usingBundled, seeded,
    }));
  `;
  const env = {
    PATH: process.env.PATH || '', Path: process.env.Path || '',
    SYSTEMROOT: process.env.SYSTEMROOT || '', TEMP: process.env.TEMP || '',
    ...extraEnv,
  };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, storagePath], {
    env, encoding: 'utf8', timeout: 20000,
  });
  if (r.status !== 0) throw new Error((r.stderr || '').trim() || r.error?.message || 'probe 失败');
  return JSON.parse(r.stdout.trim());
}

export async function runStorageChecks() {
  const rows = [];
  const row = (name, status, detail) => rows.push({ name, status, group: '数据落点', detail });
  const tmp = mkdtempSync(join(tmpdir(), 'pb-storage-'));
  try {
    const checkout = join(tmp, 'checkout');
    mkdirSync(join(checkout, 'lib'), { recursive: true });
    mkdirSync(join(checkout, 'data'), { recursive: true });
    copyFileSync(STORAGE_SRC, join(checkout, 'lib', 'storage.js'));
    // 随包词库带一个标记，用来验证 seed 真的把 bundled 原件拷过去了。
    writeFileSync(join(checkout, 'data', 'library.json'),
      JSON.stringify({ groups: [], terms: [], _marker: 'SEED-MARKER' }));
    const storagePath = join(checkout, 'lib', 'storage.js');
    const co = norm(checkout);

    // 场景 A：别人（非作者路径）+ 无 env 覆盖 —— 关键回归。
    const homeA = join(tmp, 'homeA');
    mkdirSync(homeA, { recursive: true });
    const a = probe(storagePath, { USERPROFILE: homeA, HOME: homeA });
    const insidePkg = [a.stateDir, a.userDir].some((d) => norm(d).startsWith(co));
    row('别人落点不在插件包内', insidePkg ? 'FAIL' : 'PASS',
      `userDir=${a.userDir} stateDir=${a.stateDir}`);
    row('首次 seed 随包词库', a.seeded ? 'PASS' : 'FAIL',
      a.seeded ? 'userDir/library.json 已从 bundled 拷贝' : 'userDir 无 library.json，新人开盒词库空白');

    // 场景 B：env 显式覆盖优先于 homedir。
    const customU = join(tmp, 'customU'), customS = join(tmp, 'customS');
    const b = probe(storagePath, {
      USERPROFILE: homeA, HOME: homeA,
      PROMPT_BOARD_USER_DIR: customU, PROMPT_BOARD_STATE_DIR: customS,
    });
    const envOk = norm(b.userDir) === norm(customU) && norm(b.stateDir) === norm(customS);
    row('env 显式覆盖优先', envOk ? 'PASS' : 'FAIL',
      `userDir=${b.userDir} stateDir=${b.stateDir}`);

    // 场景 C：作者本机 L5 分支仍在（静态断言，base 运行时无法伪造）。
    const src = readFileSync(STORAGE_SRC, 'utf8');
    const authorOk = src.includes('_dshstate/prompt-board') && src.includes('_dshdata/prompt-board');
    row('作者本机 L5 落点保留', authorOk ? 'PASS' : 'FAIL',
      authorOk ? 'storage.js 保留作者本机 L5 分支' : '作者路径丢失，升级会丢本机数据');

    // 场景 D：本机 homedir 真的可写（不是只靠 env 才不落包目录）。
    const d = probe(storagePath, { USERPROFILE: homedir(), HOME: homedir() });
    const dInside = [d.stateDir, d.userDir].some((p) => norm(p).startsWith(co));
    row('真实用户目录落点安全', dInside ? 'FAIL' : 'PASS',
      `userDir=${d.userDir}`);
  } catch (e) {
    row('落点隔离测试', 'FAIL', `异常：${e.message}`);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 清场失败不影响结论 */ }
  }
  return rows;
}

// 单独运行时输出并给退出码。
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').toLowerCase().endsWith('check-storage.mjs')) {
  const rows = await runStorageChecks();
  for (const r of rows) console.log(`${r.status.padEnd(5)} ${r.name}  ${r.detail}`);
  process.exit(rows.some((r) => r.status === 'FAIL') ? 1 : 0);
}
