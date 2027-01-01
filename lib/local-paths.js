/**
 * 本机私有的路径覆盖（不进 git）。
 *
 * 公开仓库不内置任何开发机的盘符路径；需要本机默认值的开发者在仓库根放一个
 * 被 .gitignore 忽略的 local-paths.json，例如：
 * {
 *   "comfyRoots": ["C:\\ComfyUI\\ComfyUI_windows_portable\\ComfyUI", "C:\\ComfyUI"],
 *   "workflowExtra": ["D:\\my-workflow-library"],
 *   "poseRootFallback": "D:\\pose-library",
 *   "nodeBins": ["C:\\Program Files\\nodejs\\node.exe"],
 *   "authorRepoPath": "d:/path/to/dsh-prompt-board",
 *   "stateDir": "D:/my-dsh-state/prompt-board",
 *   "userDir": "D:/my-dsh-data/prompt-board"
 * }
 * 文件不存在或不是合法 JSON 时返回空值，公共代码按通用默认值工作。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const localPathsFile = join(dirname(dirname(fileURLToPath(import.meta.url))), "local-paths.json");

let parsed = {};
try {
  if (existsSync(localPathsFile)) {
    const value = JSON.parse(readFileSync(localPathsFile, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
  }
} catch {
  parsed = {};
}

export function localList(key) {
  const value = parsed[key];
  return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item.trim() !== "") : [];
}

export function localString(key) {
  return typeof parsed[key] === "string" ? parsed[key].trim() : "";
}
