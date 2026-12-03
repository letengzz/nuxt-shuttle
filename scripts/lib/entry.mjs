/**
 * 「当前这个模块是被直接运行的，还是被别的脚本 import 进来的」。
 *
 * 五个入口脚本（init / verify / matrix / selftest / run-gates）都要回答这个问题：
 * 被 import 时只导出函数、不执行主流程；被 `node scripts/x.mjs` 调用时才跑 CLI。
 *
 * 为什么不能用 `resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))`：
 * `resolve()` 只做字符串层面的归一化，**不解析符号链接**，而 `fileURLToPath(import.meta.url)`
 * 拿到的是 Node 内部的真实路径（模块加载时已 realpath）。两边一比就永远不相等 ——
 * 而且不是报错，是**静默不执行任何东西、退出码 0**（实测 2026-12-04 第 22 轮）：
 *
 *   node /tmp/proj/scripts/init.mjs --check        → 什么都不做，退出码 0
 *   node /private/tmp/proj/scripts/init.mjs --check → 正常输出「找不到 template.config.json」
 *
 * `/tmp` 在 macOS 上就是 `/private/tmp` 的符号链接，`/var` 同理；CI 工作区、Docker 挂载、
 * 「把项目放在一个符号链接目录下」也都会踩到。对 `--check` 只是少了一次检查，对
 * `init --selection` 却是「什么都没初始化，却报告成功」—— 自动化最怕的那一类假通过。
 *
 * 所以两侧都取 realpath 再比。路径不存在时（典型是 import 场景下 argv[1] 指向不存在的
 * 东西）一律按「不是直接运行」处理：宁可只导出函数，也不要误跑主流程。
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} metaUrl 调用方的 `import.meta.url`
 * @returns {boolean} 是直接运行则为 true
 */
export function isDirectRun(metaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
