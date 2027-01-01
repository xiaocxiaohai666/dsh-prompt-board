/**
 * 数据落点：随包只读原件 vs 用户可写数据。
 *
 * 公开发布的核心纪律（对应 PRC-000002 判据 #1「路径外部化 + 存在性门控」）：
 *   - bundled/data 只放随包发布的只读原件（library.json、*.example.json 等），
 *     绝不写用户数据进去——否则别人升级/重装时，自定义词库和个人数据直接丢失。
 *   - 用户数据落到「独立于安装目录」的用户态位置。作者本机保留原有 L5 路径，
 *     别人的 checkout 落到 ~/.dsh/prompt-board/{user,state}。
 *   - env 显式指定优先级最高，便于 DI / 测试 / 多实例互不影响。
 *   - 每个候选都做「建得了 + 写得了」门控；实在没地方写才退回 bundled，
 *     并由 index.js 的 boot 据此发告警，不静默。
 */
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, accessSync, constants, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { writeFile, rename, copyFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { localString } from './local-paths.js';

const base = dirname(dirname(fileURLToPath(import.meta.url)));
/** 随包只读原件目录。永远不写用户数据到这里。 */
export const bundled = join(base, 'data');

/** 作者本机：保留既有 L5 落点，别让老数据凭空消失。 */
const AUTHOR_PATH = localString('authorRepoPath').replaceAll('\\', '/').toLowerCase();
const local = AUTHOR_PATH !== '' && base.replaceAll('\\', '/').toLowerCase() === AUTHOR_PATH;

function envDir(name) {
  const v = process.env[name];
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

function writable(dir) {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 候选优先级：显式 env > 统一 env 下的子目录 > 作者本机 L5 > 通用用户态 > bundled 兜底。
 * bundled 只作最后兜底——能跑，但升级会丢，调用方会据 usingBundled 告警。
 */
function pickDir(specificEnv, generalEnv, authorPath, homeSub) {
  const candidates = [
    envDir(specificEnv),
    generalEnv ? join(generalEnv, homeSub) : '',
    local ? authorPath : '',
    join(homedir(), '.dsh', 'prompt-board', homeSub),
  ].filter(Boolean);
  for (const d of candidates) if (writable(d)) return d;
  try { mkdirSync(bundled, { recursive: true }); } catch { /* 只读包目录时就算了 */ }
  return bundled;
}

const general = envDir('PROMPT_BOARD_DATA_DIR');
export const stateDir = pickDir(
  'PROMPT_BOARD_STATE_DIR', general,
  localString('stateDir'), 'state',
);
export const userDir = pickDir(
  'PROMPT_BOARD_USER_DIR', general,
  localString('userDir'), 'user',
);

/** 落点是否退回随包目录（=升级会丢数据），boot 据此告警。 */
export const usingBundled = stateDir === bundled || userDir === bundled;

/**
 * 首次使用时把随包词库 seed 到用户态目录。
 * 别人 checkout 下来 userDir 是空的，不 seed 的话画板词库直接空白——
 * 看起来像插件坏了，其实只是缺初始化。幂等：已有文件绝不覆盖。
 */
function seedLibrary() {
  const src = join(bundled, 'library.json');
  const dst = join(userDir, 'library.json');
  if (existsSync(src) && !existsSync(dst)) {
    try { copyFileSync(src, dst); } catch { /* 写不进去交给 boot 告警说清楚 */ }
  }
}
seedLibrary();

let writing = false;
export async function saveLibrary(body) {
  if (writing) throw new Error('已有保存操作，请刷新后重试');
  writing = true;
  try {
    await mkdir(userDir, { recursive: true });
    const file = join(userDir, 'library.json'), id = Date.now() + '-' + randomUUID();
    const tmp = join(userDir, '.library.' + id + '.tmp');
    try { await copyFile(file, join(userDir, 'library.bak-' + id + '.json'), 1); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    await writeFile(tmp, JSON.stringify(body, null, 2), { flag: 'wx' });
    await rename(tmp, file);
  } finally { writing = false; }
}
