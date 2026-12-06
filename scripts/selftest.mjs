#!/usr/bin/env node
/**
 * 引擎自测 —— 零依赖、进程内驱动、含变异组。
 *
 * 为什么不能用 Vitest：引擎要在「还没装依赖」的仓库里跑（那是它的存在意义）。
 * 如果自测依赖 Vitest，就变成「装了依赖才能验引擎、而引擎坏了就装不上依赖」。
 * 所以自测也是一份只用 `node:` 内置模块的脚本。
 *
 * 为什么必须含**变异测试**：
 * 「跑一遍通过」只能证明门禁没崩，证明不了它能拦住东西。
 * 所以每个关键断言都配一个变异实验：把被测对象**故意改坏一格**，断言必须变红。
 * 比如「删掉 deleteFiles 里的一项 → 第 3 项断言必须报红」——
 * 如果删掉之后还是绿的，那个断言就是装饰。
 *
 * 分组（对应 `Quality` 第 5.1 节）：
 *   A 用法与元数据   B 计划正确性   C 幂等        D 手写区保护
 *   E marker 与缩进  F 门禁行为     G 全矩阵      H 变异性（变异实验）
 *   R 冲突规则命中（`--rules` 可单独跑）
 *
 * 沙箱约定见 `scripts/lib/sandbox.mjs`：固定沙箱根、每用例一个子目录、全程不删目录、
 * 进程内驱动引擎（受限环境里 `spawnSync` 会返回 EBUSY）。
 *
 * CLI：
 *   node scripts/selftest.mjs            跑全部分组
 *   node scripts/selftest.mjs --group D  只跑某一组（可重复）
 *   node scripts/selftest.mjs --rules    只跑冲突规则组（等价于 --group R）
 *   node scripts/selftest.mjs --list     列出分组与断言名，不执行
 *
 * 退出码：0 全绿 / 1 有失败 / 2 参数错误
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SLOT_ORDER,
  assertShape,
  buildPlan,
  describeSelection,
  installCommands,
  installSteps,
  normalizeSelection,
  validateSelection,
} from '../shared/wizard/plan.mjs';
import {
  FILE_SECTION_KEYS,
  assertRenderableTemplate,
  blankSections,
  buildTemplateVars,
  countMarker,
  detectEol,
  markerBegin,
  markerEnd,
  readSection,
  renderTemplate,
  rewriteSection,
} from '../shared/wizard/sections.mjs';
import { KEEP_FILES, WIZARD_FILES, isKeptPath } from '../shared/wizard/whitelist.mjs';
import { BASELINE_TARGETS } from '../shared/wizard/baseline.mjs';
import { runCli as engineCli, internals as engineInternals, parseArgs as engineParseArgs, safeJoin } from './init.mjs';
import { enumerate, parseArgs as matrixParseArgs, scan as scanMatrix, templateOnlySkipReason } from './matrix.mjs';
import { lineReader, runCommand } from './lib/proc.mjs';
import { isDirectRun } from './lib/entry.mjs';
import { capturingEmitter, cleanSandbox, ensureDir, exists, makeRepo, readText, runDir, sandboxRoot, writeJson } from './lib/sandbox.mjs';
import { checkRequires, exitCodeFor, formatState, internals as gatesInternals, parseCommand } from './run-gates.mjs';
import { parseArgs as verifyParseArgs, internals as verifyInternals, runVerify } from './verify.mjs';

const TEMPLATE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 测试里用到的文件写入（比在每条断言里 `await import('node:fs')` 清楚得多） */
function writeText(dir, rel, text) {
  const abs = join(dir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, 'utf8');
  return abs;
}

/* ------------------------------------------------------------------ *
 * 极简断言框架
 *
 * 不引第三方断言库（见文件头）。每条断言返回 true / 直接抛错，
 * 抛错信息里带上「期望什么、实际什么」—— 自测失败时最贵的是定位时间。
 * ------------------------------------------------------------------ */

const CASES = [];

function group(key, title) {
  const suite = {
    key,
    title,
    check(name, fn) {
      CASES.push({ group: key, title, name, fn });
      return suite;
    },
  };
  return suite;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function eq(actual, expected, label) {
  const a = typeof actual === 'string' ? actual : JSON.stringify(actual);
  const b = typeof expected === 'string' ? expected : JSON.stringify(expected);
  if (a !== b) throw new Error(`${label}：期望 ${b}，实际 ${a}`);
}

function includes(haystack, needle, label) {
  assert(String(haystack).includes(needle), `${label}：${JSON.stringify(String(haystack).slice(0, 200))} 里找不到 ${JSON.stringify(needle)}`);
}

function hasAll(list, expected, label) {
  const missing = expected.filter((item) => !list.includes(item));
  assert(missing.length === 0, `${label}：缺少 ${JSON.stringify(missing)}（实际 ${JSON.stringify(list)}）`);
}

/**
 * 取出某条规则的声明列表（已 trim）。判「有这条声明」时必须用它，不能 includes(css, 'height:')：
 * 「height:」是「max-height:」的子串，后者会把前者的判据蒙过去 ——
 * 这正是把固定高度改回上限时，门禁却照绿的原因（与 <dialog> 那次同类的坑）。
 * 找不到规则时返回 null，由调用方 assert，避免在断言里抛 TypeError（崩溃比失败更难查）。
 */
function declarations(css, selector) {
  const pattern = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const body = pattern.exec(css)?.[1];
  return body === undefined ? null : body.split(';').map((d) => d.trim()).filter(Boolean);
}

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const RUN_DIR = ensureDir(runDir());
/**
 * 产物仓库里没有 `options.json`（它是引导期文件，初始化时按白名单删了），
 * 而这个模块在**导入期**就要读它 —— 不拦的话 `pnpm selftest` 得到的是
 * `readFileSync` 的 ENOENT 堆栈，退出码 1（实测），而首页「下一步」第 4 条
 * 写的正是 `pnpm run gates`（gates 里就有这条）。
 * 判据见 matrix.mjs 的 templateOnlySkipReason；真正的跳过逻辑在 runSelftest 里，
 * 这里只是让模块级的 BY_KEY / DEFAULTS 不至于炸（空清单下 normalizeSelection 返回 {}）。
 */
const TEMPLATE_ONLY_REASON = templateOnlySkipReason(TEMPLATE_ROOT);
const OPTIONS = TEMPLATE_ONLY_REASON
  ? { version: 0, groups: [], rules: [] }
  : JSON.parse(readFileSync(join(TEMPLATE_ROOT, engineInternals.OPTIONS_FILE), 'utf8'));

/** 每个用例要一份干净的仓库（用例会故意改坏文件，不能共用） */
function freshRepo(label) {
  return makeRepo(join(RUN_DIR, label), TEMPLATE_ROOT);
}

/**
 * 一份「用 npm 管依赖」的仓库副本。
 *
 * 包管理器不是选项、由 lockfile 推断（plan.mjs 的 pickLockfile），所以「把仓库拨到
 * npm 路径」只有这一个办法：删掉 pnpm-lock.yaml、放一份 package-lock.json。
 * 锁文件内容不参与初始化（`--skip-install` 下引擎根本不解析它），合法 JSON 即可 ——
 * 这里要验的是**文案与命令**跟着管理器走，不是 npm 的解析行为。
 */
function freshNpmRepo(label) {
  const dir = freshRepo(label);
  unlinkSync(join(dir, 'pnpm-lock.yaml'));
  writeText(dir, 'package-lock.json', `${JSON.stringify({ name: 'npm-product', lockfileVersion: 3, requires: true, packages: {} }, null, 2)}\n`);
  return dir;
}

/** 只有主用例复用一个仓库：它只读不写 */
const SHARED_REPO = freshRepo('shared');

const BY_KEY = new Map(OPTIONS.groups.map((g) => [g.key, g]));
const DEFAULTS = normalizeSelection(OPTIONS, {});

/** 取「某个选择」的完整上下文（不碰文件系统） */
function ctxOf(raw, extra = {}) {
  return engineInternals.planFromRaw(SHARED_REPO, raw, extra);
}

/** 完整初始化一次（进程内驱动，跳过安装与耗时段） */
async function initRepo(dir, raw, extraArgs = []) {
  writeJson(dir, '.wizard-selection.json', raw);
  const out = capturingEmitter();
  const code = await engineCli(['--root', dir, '--skip-install', '--fast', ...extraArgs], { out });
  return { code, out };
}

function verifyRepo(dir, options = {}) {
  const out = capturingEmitter();
  // 沙箱里的仓库全是 `--skip-install` 跑出来的，第 11 项（依赖已安装）本就该 SKIP。
  // 默认带上它，断言里的「失败项」才只反映被测的那一项 —— 否则第 11 项常年报红，
  // 一条「退出码是 1」的断言会被它蒙对，被测项红不红反而看不出来。
  return { out, promise: runVerify(dir, { fast: true, skipInstall: true, ...options, out }) };
}

/**
 * 把仓库拨到「安装阶段已经成功跑过」的状态。
 *
 * 为什么需要它：自测全程用 `--skip-install`，依赖从未落盘，快照里 `installed` 是 false。
 * 在这种仓库上根本测不出「依赖本该在却被删了」—— 「跳过安装导致的缺失」与「被删掉的缺失」
 * 在磁盘上长得一模一样，而 `--check` 恰恰要靠这两个的差别决定报不报红。
 * 所以先把快照声明的依赖按占位版本写进 package.json（--check 只比名字集合，不比版本），
 * 再把 `installed` 拨成 true，之后做的破坏才是真漂移。
 */
function simulateInstalled(dir) {
  const config = JSON.parse(readText(dir, 'template.config.json'));
  const pkg = JSON.parse(readText(dir, 'package.json'));
  pkg.dependencies ??= {};
  pkg.devDependencies ??= {};
  for (const name of config.plan?.deps ?? []) pkg.dependencies[name] ??= '^0.0.0';
  for (const name of config.plan?.devDeps ?? []) pkg.devDependencies[name] ??= '^0.0.0';
  writeText(dir, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  config.installed = true;
  writeText(dir, 'template.config.json', `${JSON.stringify(config, null, 2)}\n`);
}

/* ================================================================== *
 * A 用法与元数据
 * ================================================================== */

{
  const g = group('A', '用法与元数据');

  g.check('A1 --help 覆盖所有 flag', async () => {
    const out = capturingEmitter();
    const code = await engineCli(['--help'], { out });
    eq(code, 0, '--help 退出码');
    const text = out.text();
    hasAll(text, [
      '--selection', '--template-config', '--dry-run', '--check', '--rollback',
      '--save-plan', '--json-lines', '--skip-install', '--force-experimental', '--fast', '--root',
      '--log-file',
    ], '--help 输出');
  });

  g.check('A2 未知参数 → 退出码 2 且报出参数名', async () => {
    const code = await engineCli(['--nope']);
    eq(code, 2, '未知参数退出码');
    let parsed = null;
    try {
      parsed = engineParseArgs(['--nope']);
    } catch (err) {
      includes(err.message, '--nope', '错误文案');
    }
    assert(parsed === null, 'parseArgs 不该接受未知参数');
  });

  g.check('A3 互斥参数被拒绝', async () => {
    const pairs = [
      [['--selection', 'a.json', '--template-config', 'b.json'], 'selection 与 template-config'],
      [['--rollback', '--selection', 'a.json'], 'rollback 与 selection'],
      [['--check', '--dry-run'], 'check 与 dry-run'],
      [['--check', '--rollback'], 'check 与 rollback'],
    ];
    for (const [argv, label] of pairs) {
      let threw = false;
      try {
        engineParseArgs(argv);
      } catch {
        threw = true;
      }
      assert(threw, `${label} 应当被拒绝`);
      eq(await engineCli(argv), 2, `${label} 的 CLI 退出码`);
    }
  });

  g.check('A4 值参数缺值 → 退出码 2', async () => {
    eq(await engineCli(['--selection']), 2, '缺值退出码');
    eq(await engineCli(['--root']), 2, '--root 缺值退出码');
  });

  g.check('A5 五个入口脚本共用 isDirectRun 判据，符号链接路径下也必须真的执行', async () => {
    // 静态：五个脚本都要用 lib/entry.mjs 的共用实现。此前这五行是各写一份，
    // 而那一份用 `resolve(argv[1])` 比路径 —— resolve 不解析符号链接，比的是字符串。
    for (const rel of [
      'scripts/init.mjs', 'scripts/verify.mjs', 'scripts/matrix.mjs',
      'scripts/selftest.mjs', 'scripts/run-gates.mjs',
    ]) {
      const text = readFileSync(join(TEMPLATE_ROOT, rel), 'utf8');
      includes(text, "from './lib/entry.mjs'", `${rel} 要 import 共用判据`);
      includes(text, 'isDirectRun(import.meta.url)', `${rel} 的守卫`);
      includes(text, 'process.exitCode', `${rel} 应当用 exitCode 而不是 process.exit()`);
      assert(!/resolve\(process\.argv\[1\]\)\s*===/.test(text), `${rel} 不许再手写「resolve 比路径」的判据`);
    }

    // 动态（这才是重点）：把仓库放在一个**符号链接目录**后面再调用。
    // 旧判据在这种情况下两边永远不相等 → 脚本静默什么都不做、退出码 0（实测 2026-12-04）。
    // 对 `--check` 是少一次检查，对 `init --selection` 是「什么都没初始化却报告成功」。
    // macOS 的 /tmp 就是 /private/tmp 的符号链接，CI 工作区与 Docker 挂载同理 —— 不是边角情形。
    const repo = freshRepo('a5-symlink');
    const link = join(RUN_DIR, 'a5-link');
    try {
      unlinkSync(link);
    } catch {
      // 上一次跑留下的链接（沙箱不自动删）
    }
    symlinkSync(repo, link);
    const run = spawnSync(process.execPath, [join(link, 'scripts/init.mjs'), '--check'], { encoding: 'utf8' });
    const text = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    // 未初始化的仓库：--check 必须报「找不到 template.config.json」并退 1。
    assert(run.status !== 0, `符号链接路径下 --check 必须真的执行（退出码 ${run.status}，输出 ${JSON.stringify(text.slice(0, 120))}）`);
    includes(text, 'template.config.json', '符号链接路径下也要给出「没初始化」的原因，而不是空输出');
    unlinkSync(link);
  });

  g.check('A6 引擎脚本只用 node: 内置模块（零依赖）', async () => {
    const files = [
      'scripts/init.mjs', 'scripts/verify.mjs', 'scripts/matrix.mjs',
      'scripts/lib/proc.mjs', 'scripts/lib/sandbox.mjs', 'scripts/lib/entry.mjs',
      'shared/wizard/plan.mjs', 'shared/wizard/sections.mjs',
      'shared/wizard/whitelist.mjs', 'shared/wizard/baseline.mjs',
    ];
    const bad = [];
    for (const rel of files) {
      for (const line of readFileSync(join(TEMPLATE_ROOT, rel), 'utf8').split('\n')) {
        const match = /^\s*import\s[^'"]*['"]([^'"]+)['"]/i.exec(line);
        if (!match) continue;
        const spec = match[1];
        // 允许：node: 内置、相对路径（自己的兄弟模块）
        if (!spec.startsWith('node:') && !spec.startsWith('.')) bad.push(`${rel} → ${spec}`);
      }
    }
    eq(bad, [], '非法 import（引擎必须零依赖）');
  });

  g.check('A7 verify / matrix 的参数解析', async () => {
    eq(verifyParseArgs(['--fast', '--json-lines']).fast, true, 'verify --fast');
    eq(verifyParseArgs(['--root', 'x']).root, 'x', 'verify --root');
    let threw = false;
    try {
      verifyParseArgs(['--nope']);
    } catch {
      threw = true;
    }
    assert(threw, 'verify 未知参数应抛错');

    // --typecheck-timeout：秒进毫秒出，默认 null（= 走 300 秒常量），越界要拒绝而不是夹紧
    eq(verifyParseArgs([]).typecheckTimeoutMs, null, '不给参数时该走默认值');
    eq(verifyParseArgs(['--typecheck-timeout', '600']).typecheckTimeoutMs, 600_000, '秒 → 毫秒');
    for (const bad of ['10', '4000', 'abc', '60.5']) {
      let failed = false;
      try {
        verifyParseArgs(['--typecheck-timeout', bad]);
      } catch {
        failed = true;
      }
      assert(failed, `越界/非法值 ${bad} 应抛错（夹紧到边界会让人以为设置生效了）`);
    }
    let missingValue = false;
    try {
      verifyParseArgs(['--typecheck-timeout', '--fast']);
    } catch {
      missingValue = true;
    }
    assert(missingValue, '--typecheck-timeout 缺值应抛错，不该把 --fast 当成秒数');

    eq(matrixParseArgs(['--dry-run-all', '--json']).json, true, 'matrix --json');
    eq(matrixParseArgs(['--filter', 'ui=nuxt-ui']).filter.ui, 'nuxt-ui', 'matrix --filter');
    threw = false;
    try {
      matrixParseArgs(['--filter', 'nope']);
    } catch {
      threw = true;
    }
    assert(threw, 'matrix 非法 --filter 应抛错');
  });

  g.check('A8 白名单与保留区不重叠', async () => {
    const overlap = WIZARD_FILES.filter((rel) => KEEP_FILES.includes(rel) || isKeptPath(rel));
    eq(overlap, [], '同时出现在删除白名单与保留区');
    const wildcards = [...WIZARD_FILES, ...KEEP_FILES].filter((rel) => /[*?]/.test(rel));
    eq(wildcards, [], '白名单里不该出现通配符');
  });

  g.check('A9 选择页必须真的触发数据加载', async () => {
    // 这条来自一次真实故障：state 是模块级单例，load() 被导出了却没人调用，
    // 页面永远停在「正在读取候选清单…」。服务端、接口、令牌全都正常，
    // 因为问题只在客户端 —— 靠读接口的探针永远发现不了。
    const page = readFileSync(join(TEMPLATE_ROOT, 'app/pages/setup/index.vue'), 'utf8');
    includes(page, 'onMounted(', '选择页的挂载钩子');
    assert(/onMounted\([\s\S]{0,200}?wizard\.(load|attach)\(/.test(page),
      'onMounted 里必须调用 wizard.load() 或 wizard.attach()，否则页面停在骨架态');

    // 进度页同理：它的入口是 attach()
    const progress = readFileSync(join(TEMPLATE_ROOT, 'app/pages/setup/progress.vue'), 'utf8');
    assert(/onMounted\([\s\S]{0,200}?wizard\.attach\(/.test(progress), '进度页的挂载钩子应调用 attach()');

    // 变异：把调用删掉，上面那条必须变红 —— 否则它只是装饰。
    // 正则要同时容下 `void` 与 `await`：选择页的挂载钩子改成 async 之后用的是 await，
    // 只认 void 的话变异会**静默失效**（这一步自己就是这么被抓出来的）。
    const mutated = page.replace(/(?:void |await )?wizard\.(load|attach)\(\);/g, '/* 删掉 */');
    assert(mutated !== page, '变异没生效：源码里找不到可删的调用');
    assert(!/onMounted\([\s\S]{0,200}?wizard\.(load|attach)\(/.test(mutated), '变异后不该再有调用');
  });

  g.check('A10 后端只声明引擎真正支持的 renderAs', async () => {
    // 前端的渲染分支与后端的联合类型必须对齐，否则某个分组会静默退化成默认形态。
    const types = readFileSync(join(TEMPLATE_ROOT, 'shared/wizard/types.ts'), 'utf8');
    const line = /export type RenderAs =([^;]+);/.exec(types);
    assert(line !== null, '找不到 RenderAs 联合类型');
    const declared = [...line[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();

    // 组件里被真正实现的分支
    const component = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/OptionGroup.vue'), 'utf8');
    const used = new Set();
    for (const m of component.matchAll(/group\.renderAs === '([^']+)'/g)) used.add(m[1]);

    // 兜底分支（renderAs 落在联合类型之外）必须是**可见的报错**，不能是空 div：
    // 静默不渲染的后果是「某个分组整块消失」而控制台干干净净，最难定位。
    assert(
      /<div v-else class="hint hint--block">/.test(component),
      'v-else 兜底必须是可见报错，不能静默不渲染',
    );

    const options = JSON.parse(readFileSync(join(TEMPLATE_ROOT, 'server/utils/wizard/options.json'), 'utf8'));
    const inUse = [...new Set(options.groups.map((grp) => grp.renderAs))].sort();

    eq(declared, ['checks', 'radios'], '类型里声明的形态');
    hasAll([...used], inUse, '组件已实现的形态（options.json 里用到的每个都得有分支）');
    eq([...used].sort(), declared, '实现与声明必须一一对应，不留无人使用的形态');

    // 形态与语义的对应关系：单选组一律横向单选按钮，多选组一律「新增 + 可滑动列表」面板。
    // 这条是 2026-10-02 定下的界面约定（此前单选用过纵向卡片与下拉，多选用过纵向复选行），
    // 钉在这里是为了防止「某个分组又冒出一个不属于任何形态的控件」。
    for (const grp of options.groups) {
      eq(grp.renderAs, grp.multiple ? 'checks' : 'radios', `${grp.key} 的控件形态`);
    }

    // 多选面板是「右上角新增 + 下方固定高度列表 + 选择弹窗」三件套。
    // 三个部件**缺任何一个都会静默退化**：少了弹窗，「新增」就是个点不动的空按钮；
    // 高度不写死，列表一长就回到「把整页撑长」的老样子 —— 那正是这次要摆脱的。
    const css = readFileSync(join(TEMPLATE_ROOT, 'app/assets/styles/wizard.css'), 'utf8');
    includes(component, 'class="panel__add"', '多选面板右上角的「新增」按钮');
    // 这里不能用 includes(component, '<dialog')：注释里也出现了「<dialog>」，
    // 拿它当判据的话，模板里的弹窗被删掉也照样能过（第一版就是这么写的，变异测试当场抓出来）。
    // 改成要求「同一个标签里既有 <dialog 又有这个类名」—— `[^>]*` 跨不过 `>`，
    // 注释里那个已经闭合的 <dialog> 自然落选。
    assert(
      /<dialog\s[^>]*class="modal modal--picker"/.test(component),
      '多选面板的「新增」弹窗必须是原生 <dialog class="modal modal--picker">',
    );
    // 列表高度必须是**写死**的，不是只给上限（2026-10-02 第三版约定）：
    // 只给上限时，列表会随选择项数在「两个空位」到 200px 之间伸缩，把下面的面板推上推下，
    // 两个多选面板也永远对不齐 —— 而它们就并排站在同一栏里。
    const listDecls = declarations(css, '.panel__list');
    assert(listDecls !== null, '找不到 .panel__list 规则（选择器被改过？）');
    assert(
      listDecls.some((d) => /^height:\s*var\(--panel-list-h\)$/.test(d)),
      '列表高度必须写死（.panel__list 需要 `height: var(--panel-list-h)`）—— '
      + '改回 max-height 就是「随内容伸缩」，两块面板立刻不等高',
    );
    assert(
      /\.panel\s*\{[^}]*--panel-list-h\s*:/.test(css),
      '--panel-list-h 必须定义在 .panel 上：两块多选面板共用同一个高度才谈得上对齐',
    );

    // 底部吸附区（2026-10-02 第三版约定）：冲突提示 + 操作条不随内容滚。
    // 静态能查的是**结构**：页面必须分成「滚动区」与「吸附区」两层，操作条在吸附区里。
    // 而「滚起来它真的不动」是运行时行为，静态断言证明不了 —— 交给 CDP 那套实测。
    // 为什么值得钉：把 footer 挪回滚动区里，页面照样渲染、没有报错，
    // 只是又跟着一起滚了 —— 这类回归肉眼不看滚动是发现不了的。
    const page = readFileSync(join(TEMPLATE_ROOT, 'app/pages/setup/index.vue'), 'utf8');
    assert(page.includes('class="wizard__body"'), '页内容（页首 + 两栏 + 进度面板）必须包在 .wizard__body 里');
    const dockAt = page.indexOf('class="wizard__dock"');
    assert(dockAt > 0, '页面必须有 .wizard__dock（底部吸附区）');
    assert(
      page.indexOf('class="wizard__footer"') > dockAt,
      '操作条必须放在 .wizard__dock 里（出现在它之前，就等于还留在滚动区，会跟着一起滚）',
    );
    assert(
      /\.wizard\s*\{[^}]*height:\s*100dvh/.test(css),
      '外壳必须固定一屏高（.wizard 需要 height: 100dvh），否则吸附区被内容推到屏幕外',
    );
    const bodyDecls = declarations(css, '.wizard__body');
    assert(bodyDecls !== null, '找不到 .wizard__body 规则（滚动区不见了？）');
    assert(
      bodyDecls.some((d) => /^min-height:\s*0$/.test(d)) && bodyDecls.some((d) => /^overflow:/.test(d)),
      '滚动区必须是能自己滚的 flex 子项：.wizard__body 同时需要 overflow 与 min-height: 0 —— '
      + '少了 min-height: 0 它会被内容撑破、整页又滚起来，吸附是**静默**失效的',
    );
    assert(
      /\.wizard__dock\s*\{[^}]*flex:\s*none/.test(css),
      '.wizard__dock 不能被压缩（需要 flex: none），否则内容一长它先被挤扁',
    );

    // 卡片化 + 撤掉分组说明（2026-10-02 第二版约定）：每个分组是一张卡片，
    // 说明只留页首那一句。为什么值得钉 —— 「给某个分组加回一段说明」是**不会报错**的改动：
    // 没有这条门禁，下一个人把 desc 加回来时测试全绿，而界面已经不是约定的样子了。
    //
    // 判据写成 class="group__desc" 而不是裸的 group__desc：wizard.css 与组件注释里都写着
    // 这个词（都在讲「已经撤掉了」），用裸子串当判据的话，规则被加回来也照样绿 ——
    // 和 <dialog> 那一次的坑是同一个（注释命中判据）。
    for (const rel of [
      'app/components/wizard/OptionGroup.vue',
      'app/components/wizard/NuxtConfigPanel.vue',
      'app/pages/setup/index.vue',
    ]) {
      assert(
        !/class="group__desc"/.test(readFileSync(join(TEMPLATE_ROOT, rel), 'utf8')),
        `${rel} 不应再渲染分组说明（页面上只保留页首那一句）`,
      );
    }
    assert(
      !/\n\.group__desc\s*\{/.test(css),
      'wizard.css 里不该再有 .group__desc 规则（说明已撤掉，留着就是给幽灵元素备样式）',
    );

    // 两种形态必须落到**同一套**卡片语言上：单选组的 fieldset 与多选组的面板
    // 各自画一遍卡片，任一处漏掉左竖条，两栏看起来就是两种风格。
    assert(
      /isPanel \? 'group--panel' : 'group--card'/.test(component),
      '分组容器要按形态挂 .group--card / .group--panel',
    );
    assert(
      /\.group--card\s*\{[^}]*border-left:\s*3px solid var\(--brand-500\)/.test(css)
        && /\.panel\s*\{[^}]*border-left:\s*3px solid var\(--brand-500\)/.test(css),
      '卡片与面板都要有那条 3px 品牌色左竖条（少一处两栏就不是一套语言）',
    );
    // 单选卡片的标题是骑在上边框上的 <legend>，靠这条规则给底色与内边距。
    // 规则没了不会报错，只会让标题压在边框线上 —— 所以钉住。
    assert(
      /\.group--card > legend\s*\{/.test(css),
      '单选卡片的标题需要 .group--card > legend 才不至于压在卡片边框上',
    );
  });

  g.check('A11 引擎阶段顺序：先装依赖、再改写配置', async () => {
    // 为什么这条值得单独立一个门禁：顺序错了**不崩、不报错**，只在运行中的 dev 服务里
    // 炸出 `NUXT_B8017 The module X could not be loaded` —— apply 先把模块写进 nuxt.config.ts，
    // 而 dev 服务一看到配置变了就重启去加载它们，那一刻模块还没装。
    // 2026-10-02 就是这么翻车的：安装失败（registry 不通）→ 9 个模块一个没装 →
    // 配置里却已经声明了它们 → 页面上一片 NUXT_B8017，用户以为「点一下生成就把项目搞坏了」。
    //
    // 静态能查的四件事：① 引擎与前端的阶段顺序/文案一致；② 安装调用排在 apply 之前；
    // ③ apply 守在「安装没失败」后面；④ 安装前那唯一一次写盘不许碰 nuxt.config.ts。
    const init = readFileSync(join(TEMPLATE_ROOT, 'scripts/init.mjs'), 'utf8');

    const keysMatch = /const STAGE_KEYS = \[([^\]]+)\]/.exec(init);
    const namesMatch = /const STAGE_NAMES = \[([^\]]+)\]/.exec(init);
    assert(keysMatch !== null && namesMatch !== null, '找不到 STAGE_KEYS / STAGE_NAMES（被改名了？）');
    const keys = [...keysMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    const names = [...namesMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

    eq(keys, ['plan', 'snapshot', 'install', 'apply', 'verify'], '引擎阶段顺序（install 必须在 apply 之前）');
    eq(names.length, keys.length, '阶段名与阶段键数量必须相等');

    // 前端阶段条自己写了一份 STAGES；两份漂移的症状是「进度条指错阶段」，比对长度不够，顺序也要对。
    const front = readFileSync(join(TEMPLATE_ROOT, 'app/utils/wizard/option-model.ts'), 'utf8');
    const pairs = [...front.matchAll(/\{ key: '([^']+)', label: '([^']+)' \}/g)];
    assert(pairs.length === keys.length, `前端 STAGES 应解析出 ${keys.length} 项，实际 ${pairs.length} 项（写法变了？）`);
    eq(pairs.map((m) => m[1]), keys, '前端阶段条的 key 顺序必须与引擎一致');
    eq(pairs.map((m) => m[2]), names, '前端阶段条的文案必须与引擎一致');

    // 判据锚在**带实参的调用点**上：注释里也写着 installStage / applyStage 这两个词，
    // 用裸子串会被注释骗过去（<dialog> 与 group__desc 那两次都是这么栽的）。
    // 只锚到实参前缀：参数往后加（比如把快照目录传进去做回滚）不该让这条门禁误报，
    // 但 `await installStage(root, plan, out, failures` 仍然只会出现在真正的调用点上。
    const installAt = init.indexOf('await installStage(root, plan, out, failures');
    const applyAt = init.indexOf('applyStage(root, ctx, report, failures, out);');
    assert(installAt > 0, '找不到 installStage 的调用点');
    assert(applyAt > 0, '找不到 applyStage 的调用点');
    assert(
      installAt < applyAt,
      '安装必须排在 apply 之前：apply 才把模块写进 nuxt.config.ts，'
      + '模块还不在 node_modules 里时 dev 服务重启就会报 NUXT_B8017',
    );

    assert(
      /if \(!failures\.length\) \{\s*stage\(3, 'apply'\)/.test(init),
      'apply 必须包在 `if (!failures.length)` 里：安装失败就该一次 apply 都不跑，仓库保持点击前的样子',
    );

    // 安装前唯一一次写盘只许碰 pnpm-workspace.yaml。提前写 nuxt.config 的 modules
    // 等于把这个 bug 原样放回来，而且连「安装失败」这个触发条件都不再需要。
    const allow = /function writeAllowBuilds\(root, ctx, report, failures\) \{\s*return rewriteMarker\(root, (\w+)/.exec(init);
    assert(allow !== null, '找不到 writeAllowBuilds（安装前落 allowBuilds 的那一步）');
    eq(allow[1], 'WORKSPACE_FILE', '安装前只许写 pnpm-workspace.yaml（NUXT_CONFIG 得等安装成功之后）');

    // 失败时要把 allowBuilds 从快照还原，否则「装依赖失败 = 仓库逐字节不变」不成立
    assert(
      /if \(failures\.length\) \{[\s\S]{0,400}?restoreFile\(root, backupDir, WORKSPACE_FILE\)/.test(init),
      '安装失败必须把 pnpm-workspace.yaml 还原回去，否则仓库不再等于「点初始化之前」',
    );

    // 第 12 项（`nuxt prepare` / `typecheck`）在依赖没装齐时必须跳过 —— 它会加载
    // nuxt.config 里声明的模块，装不上就报 `NUXT_B8017 The module X could not be loaded`，
    // 而那条错误指的是「依赖没装」，长得却像「配置写错了」。
    // `--skip-install` 这条路径此前是漏的：第 11 项跳过了，没人置 depsMissing，第 12 项于是照跑。
    const verify = readFileSync(join(TEMPLATE_ROOT, 'scripts/verify.mjs'), 'utf8');
    assert(
      // detail 的写法不锁死：它是普通字符串还是模板串（补跑命令按 lockfile 拼，B45）都行，
      // 要钉的是「skip 分支先置 depsMissing」这个因果。
      /if \(ctx\.skipInstall\) \{[\s\S]{0,900}?ctx\.depsMissing = true;[\s\S]{0,400}?detail: [`']--skip-install/
        .test(verify),
      '第 11 项因 --skip-install 跳过时也必须置 depsMissing，否则第 12 项会跑 nuxt prepare 并报 NUXT_B8017',
    );
  });

  g.check('A12 安装失败要给可自助的下一步：把 ERR_PNPM_IGNORED_BUILDS 翻成该写的那几行', async () => {
    // 为什么这条值得卡：那条错误的原文只有「包名列表」加一句「跑 pnpm approve-builds」，
    // 而 approve-builds 是**交互式**命令，在引擎里没有用武之地；真正的修法是往
    // pnpm-workspace.yaml 的 allowBuilds 里补条目，原文一个字都没提。
    // 2026-10-02 就是这么卡住的：用户拿到一串包名，只能来问人。
    //
    // 判据直接钉在**实测捕获的真实输出**上，不是自己编一句像样的错误。
    const hint = engineInternals.ignoredBuildHint;
    const real = '[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @parcel/watcher@2.6.0, esbuild@0.28.2, unrs-resolver@1.12.2\n'
      + 'Run "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.';

    const lines = hint(real);
    assert(Array.isArray(lines) && lines.length > 0, '识别不出 ERR_PNPM_IGNORED_BUILDS');

    // 这几行是给用户**直接粘进 YAML** 的，所以三件事要一起对：包名去掉版本号、
    // 作用域名带引号、取值写成布尔。
    eq(
      lines.filter((line) => /^\s{2,}[^\s]+: (true|false)$/.test(line)).map((line) => line.trim()),
      ["'@parcel/watcher': true", 'esbuild: true', 'unrs-resolver: true'],
      '提示里的 YAML 条目',
    );
    includes(lines.join('\n'), 'pnpm-workspace.yaml', '提示要指出该改哪个文件');

    // 不是这个错就别出声 —— 每条失败都塞一段猜测，等于把真正有用的那行淹掉。
    eq(hint('ERR_PNPM_META_FETCH_FAIL GET https://registry.npmjs.org/x: fetch failed'), null, '其他错误不该出提示');
    eq(hint('ERR_PNPM_IGNORED_BUILDS'), null, '只有错误码、没有包名列表时不该出提示');
    eq(hint(''), null, '空输出不该出提示');

    // 还有调用点：函数写得再好，安装失败的分支不调它也是死代码。
    assert(
      /if \(result\.code !== 0\) \{[\s\S]{0,700}?ignoredBuildHint\(result\.tail\.join\('\\n'\)\)/.test(
        readFileSync(join(TEMPLATE_ROOT, 'scripts/init.mjs'), 'utf8'),
      ),
      '安装失败的分支必须调用 ignoredBuildHint 并把提示发给用户',
    );
  });

  g.check('A13 初始化进度是独立整页，不再内嵌在选择页下方', async () => {
    // 为什么值得卡：把进度面板挪回选择页下方，页面照样渲染、一条报错都没有 ——
    // 只是「跑起来之后该看什么」又变回两处（选择页内嵌 + /setup/progress），
    // 而两处共用 useWizard 的同一份模块级状态，刷新后看到的东西不一样。
    // 这类回归静态看不出来，只能把结构钉死。
    const setup = readFileSync(join(TEMPLATE_ROOT, 'app/pages/setup/index.vue'), 'utf8');
    const progress = readFileSync(join(TEMPLATE_ROOT, 'app/pages/setup/progress.vue'), 'utf8');
    const panel = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/ProgressStream.vue'), 'utf8');
    const actions = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/ProgressActions.vue'), 'utf8');
    const composable = readFileSync(join(TEMPLATE_ROOT, 'app/utils/wizard/useWizard.ts'), 'utf8');

    // ① 选择页里不许再出现进度面板。判据锚定 `<ProgressStream` 这个开标签：
    //    裸词 ProgressStream 会命中注释（注释里正在解释这件事），和 <dialog> 那次是同一个坑。
    assert(!/<ProgressStream/.test(setup), '选择页不该再渲染进度面板');
    // import 单独锚定成整行。这里不能用裸词 ProgressStream —— 它会被注释命中
    // （本页的注释正在解释「进度不在这里」），而 `^import …ProgressStream.vue';$`
    // 只认真正的 import 行，注释怎么改都骗不过它。
    assert(!/^import .*ProgressStream\.vue';$/m.test(setup), '选择页不该再 import 进度面板');
    assert(/<ProgressStream/.test(progress), '进度面板现在只由进度页渲染');

    // ② 点下「确认并开始初始化」要整页过去，而且必须**先起流再跳**：
    //    顺序反过来的话，进度页挂载时状态还是 planned，会被它自己的兜底判成
    //    「没有初始化在跑」弹回选择页 —— 用户看到的是点完按钮原地不动。
    const started = setup.indexOf('void wizard.start();');
    assert(started > 0, '确认按钮必须调用 start()');
    assert(
      setup.indexOf("navigateTo('/setup/progress')", started) > started,
      '起流之后必须整页跳到进度页',
    );
    assert(
      !/await wizard\.start\(\)/.test(setup),
      '不能 await start()：那要等完整个初始化（几分钟）才跳转，进度页永远看不到实时进度',
    );

    // ③ 刷新 /setup 也要能分流过去，否则「跑到一半刷新」会停在一个看似无人操作的选择页。
    assert(
      /onMounted\([\s\S]{0,400}?shouldShowProgress\.value[\s\S]{0,160}?navigateTo\('\/setup\/progress'\)/.test(setup),
      '选择页的挂载钩子必须在发现已有初始化时整页跳到进度页',
    );

    // ④ 分流判据必须要求**进程存活**。只看「锁存在」的话，失败后残留的锁会让选择页
    //    每次打开都把人甩去进度页，而进度页的「返回并重试」又把人送回来 ——
    //    两页来回弹，谁也到不了能操作的地方。判据的不对称是刻意的：
    //    选择页送过去的情形，进度页一定接得住。
    assert(
      /state\.remote\?\.locked\s*&&\s*state\.remote\?\.processAlive/.test(setup),
      '选择页的分流判据必须要求进程仍存活（残锁要留在进度页看失败原因）',
    );
    assert(
      /if \(!hasRun\.value\) await navigateTo\('\/setup'\)/.test(progress),
      '进度页在「确实没有初始化在跑」时必须回选择页',
    );
    // 判据本身跨两行，所以用 [\s\S] 抓到第一个 `);` 为止
    const hasRunDecl = /const hasRun = computed\(\(\) =>[\s\S]{0,300}?\);/.exec(progress)?.[0] ?? '';
    assert(hasRunDecl.includes('locked'), '进度页的判据必须认得锁文件');
    assert(
      !hasRunDecl.includes('processAlive'),
      '进度页的判据不能要求进程存活 —— 残锁（进程已退出）正是最需要看失败原因的时候',
    );
    // 但必须认得「本页正开着进度流」：点下确认是**先起流、再整页过来**，
    // 引擎要过一会儿才写出锁文件。少这一条，进度页会在这段窗口里把自己判成
    // 「没有初始化在跑」弹回选择页 —— 用户看到的是点完按钮闪一下又回来。
    // 这个窗口靠读代码看不出来（流与锁都「应该有」），是 CDP 实跑抓出来的。
    assert(
      hasRunDecl.includes("state.mode === 'stream'"),
      '进度页的判据必须认得流态（引擎写出锁文件之前的那段窗口）',
    );

    // ⑤ 竞态：进度页挂载时会读一次 /api/wizard/status，而那一刻引擎往往刚被拉起、锁还没写出来。
    //    轮询结论不许覆盖「本页正连着进度流」时的 running —— 否则刚点完按钮，
    //    页面显示成「什么都没在跑」。
    assert(
      /if \(payload\.initialized\)[\s\S]{0,900}?state\.mode !== 'stream'[\s\S]{0,700}?state\.status = 'selecting'/
        .test(composable),
      '本页正连着进度流时，refreshStatus 不许把 running 打回 selecting',
    );

    // ⑥ 操作条必须待在吸附区，不能跟着日志滚。日志区是 320px 定高、失败时动辄几百行，
    //    混在面板里的「中断进度流」按钮会被顶出屏幕 —— 而那正是它最该被按到的时候。
    assert(!/class="wizard__footer"/.test(panel), '进度面板里不该再有操作条');
    assert(/class="wizard__footer"/.test(actions), '操作条应在 ProgressActions 里');
    assert(/class="wizard__dock"/.test(progress), '进度页必须有底部吸附区（外壳 + 滚动区 + 吸附区三层）');

    // ⑦ 操作条要拿到状态与退出码、三个事件都要接上 —— 少一个按钮就是「点了没反应」，
    //    而按钮存在与否由 status 决定，接不上时页面不会报任何错。
    const actionsTag = /<ProgressActions[\s\S]{0,500}?\/>/.exec(progress)?.[0] ?? '';
    assert(actionsTag !== '', '进度页必须渲染操作条');
    hasAll(actionsTag, [':status=', ':exit-code=', '@detach=', '@retry=', '@refresh='], '操作条的入参与事件');

    // ⑧ 新组件必须登记进删除白名单：漏了它，初始化之后这个文件会留在产物里。
    assert(
      WIZARD_FILES.includes('app/components/wizard/ProgressActions.vue'),
      '白名单要收录新组件，否则初始化后残留',
    );

    // ⑨ 令牌注入必须覆盖进度页。它是一整页，会被刷新、被收藏、在另一个标签页里打开，
    //    而令牌只随 HTML 下发 —— 不在白名单里，整页加载就只剩一串 403，
    //    「刷新也能看到进度」这条承诺当场失效。
    //    这个缺口「从选择页点过去」永远碰不到（客户端跳转时令牌已经在 window 上），
    //    是 CDP 那条「直接敲 URL」的用例抓出来的，必须钉住。
    const tokenPlugin = readFileSync(join(TEMPLATE_ROOT, 'server/plugins/wizard-token.ts'), 'utf8');
    const tokenPaths = /WIZARD_PATHS = new Set\(\[([^\]]*)\]\)/.exec(tokenPlugin)?.[1] ?? '';
    assert(tokenPaths !== '', '找不到令牌注入的路径白名单（变量被改名了？）');
    includes(tokenPaths, "'/setup/progress'", '令牌注入的路径白名单要含进度页');
  });

  g.check('A14 --log-file：事件逐行落盘且可解析；--dry-run 一个文件都不写', async () => {
    const dir = freshRepo('a14-log-file');
    const logFile = join(RUN_DIR, 'a14-events.jsonl');

    // --dry-run 的承诺是「不写任何文件」，日志文件不许是例外 ——
    // 这条承诺丢了，用户就不敢拿 dry-run 试东西。
    const dry = await initRepo(dir, {}, ['--dry-run', '--log-file', logFile]);
    eq(dry.code, 0, 'dry-run 退出码');
    assert(!existsSync(logFile), '--dry-run 不许写日志文件');

    const { code } = await initRepo(dir, {}, ['--log-file', logFile]);
    eq(code, 0, '初始化退出码');
    assert(existsSync(logFile), '真正执行时应写出日志文件');
    // 成功后锁已删干净 —— 日志文件记录的是一次完整的执行
    assert(!existsSync(join(dir, engineInternals.LOCK_FILE)), '成功后锁应当已删');

    const events = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert(events.length > 0, '日志文件应有事件');
    eq(events[0].type, 'stage', '第一行应是 stage 事件');
    eq(events[events.length - 1].type, 'exit', '最后一行应是 exit 事件');
    hasAll(events.map((e) => e.type), ['stage', 'plan', 'log', 'exit'], '关键事件都在日志里');
  });

  g.check('A15 --log-file：失败保留的锁里记着日志路径，startedAt 不随阶段重写', async () => {
    const dir = freshRepo('a15-log-lock');
    const logFile = join(RUN_DIR, 'a15-events.jsonl');
    // 拿掉 nuxt.config.ts → 改写阶段失败 → 引擎按约定**保留锁**并写入失败原因。
    // 这正是「刷新后能不能找回现场」要依赖的那把锁。
    unlinkSync(join(dir, 'nuxt.config.ts'));
    const { code } = await initRepo(dir, {}, ['--log-file', logFile]);
    eq(code, 1, '改写失败的退出码');
    assert(existsSync(join(dir, engineInternals.LOCK_FILE)), '失败时锁必须保留');

    const lock = JSON.parse(readText(dir, engineInternals.LOCK_FILE));
    eq(lock.logFile, resolve(logFile), '锁里应记录日志文件的绝对路径');
    assert(typeof lock.startedAt === 'string' && lock.startedAt.length > 0, '锁里应有开始时间');
    assert(typeof lock.error === 'string' && lock.error.length > 0, '锁里应有失败原因');

    const events = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert(events.some((e) => e.type === 'error'), '日志里应有 error 事件');
    eq(events[events.length - 1].type, 'exit', '失败路径最后一行也是 exit');
  });

  g.check('A16 --log-file 只在执行时有效：--check / --rollback 拒绝', async () => {
    for (const flag of ['--check', '--rollback']) {
      let threw = false;
      try {
        engineParseArgs([flag, '--log-file', 'x.jsonl']);
      } catch {
        threw = true;
      }
      assert(threw, `${flag} 与 --log-file 应当被拒绝：只读操作不许写任何文件`);
      eq(await engineCli([flag, '--log-file', 'x.jsonl']), 2, `${flag} 的 CLI 退出码`);
    }
  });

  g.check('A17 轮询的后台节流与离开守卫：隐藏暂停轮询、引擎在跑时拦截关闭', async () => {
    // 为什么值得卡：这两条都是「跑起来才看得见」的行为回归 ——
    // 轮询在后台标签页里每 2 秒打一次 /status，谁也不会注意到它该暂停；
    // 离开守卫降级轮询后被提前拆掉，关标签页不弹窗，同样一声不吭。
    // 只能把结构钉在静态断言上。
    const composable = readFileSync(join(TEMPLATE_ROOT, 'app/utils/wizard/useWizard.ts'), 'utf8');

    // ① 轮询要感知标签页可见性：隐藏暂停、回前台立刻补查一次并恢复。
    assert(
      /visibilitychange/.test(composable) && /visibilityState\s*===\s*'visible'/.test(composable),
      '轮询必须监听 visibilitychange：隐藏暂停、可见恢复',
    );
    assert(
      /function onVisibilityChange[\s\S]{0,900}?resumePolling\(\);[\s\S]{0,200}?refreshStatus\(true\)/.test(composable),
      '回到前台必须立即补查一次状态（不能干等下一个 2 秒）',
    );
    assert(
      /function stopPolling[\s\S]{0,400}?removeEventListener\('visibilitychange'/.test(composable),
      'stopPolling 必须拆掉 visibilitychange 监听（终态后不再有隐藏/恢复一说的对象）',
    );

    // ② 引擎在跑就要有离开守卫：start() 装一份，降级/重进进入轮询时由 refreshStatus 补装，
    //    终态才拆。判据锚定 installUnloadGuard / removeUnloadGuard 的**调用点**，
    //    裸词会被注释与函数定义命中。
    assert(
      /state\.mode !== 'stream'[\s\S]{0,200}?installUnloadGuard\(\);[\s\S]{0,60}?startPolling\(\);/.test(composable),
      '刷新重进进入轮询模式时必须补装离开守卫（引擎还在后台跑）',
    );
    assert(
      /if \(state\.mode === 'poll'\) \{[\s\S]{0,300}?\} else \{[\s\S]{0,120}?removeUnloadGuard\(\);/.test(composable),
      'start 收尾时只有真正收场才拆守卫：降级成轮询后引擎还在跑',
    );
    assert(
      /function retry\(\): void \{[\s\S]{0,120}?removeUnloadGuard\(\);/.test(composable),
      'retry 必须拆掉离开守卫（重开新一轮时 start 会重装）',
    );

    // ③ 进度页标题要跟着状态走：初始化动辄几分钟，切走后标签页是唯一的信息源。
    const progress = readFileSync(join(TEMPLATE_ROOT, 'app/pages/setup/progress.vue'), 'utf8');
    assert(/useHead\(\{ title: pageTitle \}\)/.test(progress), '进度页必须用 useHead 绑定动态标题');

    // ④ 四个接口的响应都不许被缓存：轮询拿到旧状态比没有进度更糟，计划拿到旧版本则更危险
    //    （用户以为要删 7 个文件，实际会删 9 个）。SSE 的头在 stream.ts 里单独声明。
    for (const [file, name] of [
      ['server/api/wizard/status.get.ts', 'status'],
      ['server/api/wizard/schema.get.ts', 'schema'],
      ['server/api/wizard/plan.post.ts', 'plan'],
    ]) {
      const handler = readFileSync(join(TEMPLATE_ROOT, file), 'utf8');
      assert(/'cache-control',\s*'no-store'/.test(handler), `${name} 接口必须声明 no-store`);
    }
    const stream = readFileSync(join(TEMPLATE_ROOT, 'server/utils/wizard/stream.ts'), 'utf8');
    assert(
      /'cache-control':\s*'no-cache, no-store, no-transform'/.test(stream),
      'init 的 SSE 响应也要带 no-store（与另外三个接口同一个契约）',
    );
  });

  g.check('A18 第四轮：导入闭环、轮询单飞、状态签名与有界日志尾部', async () => {
    const composable = readFileSync(join(TEMPLATE_ROOT, 'app/utils/wizard/useWizard.ts'), 'utf8');
    const setup = readFileSync(join(TEMPLATE_ROOT, 'app/pages/setup/index.vue'), 'utf8');
    const panel = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/ProgressStream.vue'), 'utf8');
    const status = readFileSync(join(TEMPLATE_ROOT, 'server/api/wizard/status.get.ts'), 'utf8');

    // ① 导入闭环：形状校验与归一化必须来自 shared（与 /plan、引擎同源），不能自己猜。
    assert(
      /import \{[^}]*assertShape[^}]*\} from '#shared\/wizard\/plan\.mjs'/.test(composable),
      'useWizard 必须复用 shared 的 assertShape 做导入校验',
    );
    assert(
      /function importSelection\([\s\S]{0,1500}?assertShape\(state\.schema, raw\)[\s\S]{0,700}?normalizeSelection\(state\.schema, raw\)/.test(composable),
      '导入必须「先按当前 schema 校验、再归一化」',
    );
    assert(
      /function importSelection\([\s\S]{0,1800}?state\.plan = null;/.test(composable),
      '导入后必须丢掉旧计划（否则「预览即承诺」说谎）',
    );
    includes(setup, '导入选择文件', '选择页要有导入按钮');
    assert(/<input\s[^>]*type="file"[^>]*hidden/.test(setup), '文件选择器要隐藏，按钮是唯一入口');
    includes(setup, 'pickSelectionFile()', '导入按钮必须接到文件选择器');

    // ② 清单加载失败时错误只渲染一遍，重试成功后不留旧横幅。
    assert(/v-if="state\.error && !loading"/.test(setup), '骨架态已显示错误，页面级横幅必须排除 loading');
    assert(
      /function load\(attempt = 0\): Promise<void> \{[\s\S]{0,900}?state\.error = '';/.test(composable),
      'load 重试要清掉上一轮的失败原因',
    );

    // ③ URL / localStorage 的脏值不能流进选择。
    assert(
      /function acceptableValue[\s\S]{0,700}?allowed\.has\(/.test(composable),
      'URL / localStorage 的值必须按当前候选集校验',
    );
    assert(
      /function composeSelection[\s\S]{0,800}?acceptableValue\(group, fromQuery\)[\s\S]{0,300}?acceptableValue\(group, fromStore\)/.test(composable),
      'query 与 stored 两级都要过滤',
    );

    // ④ 轮询单飞 + 超时 + 状态未变不重渲。
    assert(/if \(fromPoll && statusInFlight > 0\) return;/.test(composable), '轮询必须单飞');
    assert(/statusInFlight \+= 1;[\s\S]{0,400}?statusInFlight -= 1;/.test(composable), '在途计数必须配对');
    assert(/AbortSignal\.timeout\(STATUS_TIMEOUT_MS\)/.test(composable), '短查询必须有超时');
    assert(
      /function queryStatus[\s\S]{0,2500}?signature !== lastRemoteSig/.test(composable),
      '状态未变时不许替换 state.remote',
    );
    includes(composable, 'TimeoutError', '超时要有可操作的文案');

    // ⑤ 下载日志与复制日志共用同一份展示层文本；拼接必须按需（函数），不许退回
    //    computed —— 高频日志阶段每追加一行都会让 computed 失效并全量 join 800 行。
    assert(/function buildLogText\(\): string \{/.test(panel) && /downloadLogs\(\)/.test(panel), '进度面板要提供下载日志');
    includes(panel, '下载日志', '下载日志按钮');
    assert(/copyLogs[\s\S]{0,300}?buildLogText\(\)/.test(panel), '复制与下载必须同源');
    assert(!/logText = computed/.test(panel), '日志全文拼接不许做成 computed（高频追加时是 O(n²) 字符串分配）');

    // ⑥ 有界尾部读取：结构钉住 + 与全量读的输出逐一比对。
    //
    // 为什么动态执行源码而不是复制一份实现来测：复制出来的那份再绿也证明不了
    // 接口里跑的函数是对的。这里把 status.get.ts 里 readLogTail 的**函数体**
    // 接上真实的 fs 依赖执行，测的就是真正上线的那段代码；函数体保持无类型标注
    // 的纯 JS 就是为了让它能被这样直接执行（也避免为了可测性往产物多留一个文件）。
    const tail = /function readLogTail\(lock: WizardLock \| null\): string\[\] \{([\s\S]*?)\n\}\n\nexport default/.exec(status);
    assert(tail, 'status.get.ts 里找不到 readLogTail 的函数体（结构变了请同步本断言）');
    assert(/fstatSync\(fd\)\.size/.test(status) && /readSync\(fd, buffer/.test(status), '必须从文件尾部有界读取');
    assert(!/readFileSync\(file, 'utf8'\)\.split\('\\n'\)/.test(status), '不许退回全量读整个日志文件');
    // eslint-disable-next-line no-new-func
    const compileTail = (body) => new Function(
      'lock', 'deps',
      `const { resolve, openSync, fstatSync, readSync, closeSync, LOG_TAIL_LINES, TAIL_CHUNK_BYTES, TAIL_MAX_BYTES } = deps;\n${body}\n`,
    );
    const readTail = compileTail(tail[1]);
    const deps = {
      resolve, openSync, fstatSync, readSync, closeSync,
      LOG_TAIL_LINES: 400,
      TAIL_CHUNK_BYTES: 64 * 1024,
      TAIL_MAX_BYTES: 8 * 1024 * 1024,
    };
    const dir = join(RUN_DIR, 'a18-log-tail');
    mkdirSync(dir, { recursive: true });
    const naive = (text) => text.split('\n').filter((line) => line.trim()).slice(-400);
    const cases = [
      ['empty', ''],
      ['few', '{"i":1}\n{"i":2}\n\n{"i":3}\n'],
      ['many', `${Array.from({ length: 1200 }, (_, i) => JSON.stringify({ type: 'log', line: `第 ${i} 行 中文 ${'y'.repeat(48)}` })).join('\n')}\n`],
      ['long-lines', `${Array.from({ length: 500 }, (_, i) => JSON.stringify({ type: 'log', line: `${'x'.repeat(300)}${i}` })).join('\n')}\n`],
      ['crlf', `${Array.from({ length: 430 }, (_, i) => `{"i":${i}}`).join('\r\n')}\r\n`],
      ['blanks', `${Array.from({ length: 500 }, (_, i) => (i % 3 ? `{"i":${i}}` : '   ')).join('\n')}\n`],
    ];
    for (const [name, text] of cases) {
      const file = join(dir, `${name}.jsonl`);
      writeFileSync(file, text, 'utf8');
      eq(readTail({ logFile: file }, deps), naive(text), `日志尾部 ${name} 应与全量读一致`);
    }
    eq(readTail({ logFile: join(dir, 'missing.jsonl') }, deps), [], '日志文件不存在时返回空数组');
    eq(readTail(null, deps), [], '没有锁时返回空数组');

    // 变异：把返回的尾部行数改错，上面的等价性断言必须真的报红 ——
    // 否则这一组只是读了几份文本，证明不了自己在比。
    const mutated = tail[1].replace('return lines.slice(-LOG_TAIL_LINES);', 'return lines.slice(-10);');
    assert(mutated !== tail[1], '变异没生效：函数体里找不到尾部切片');
    const brokenTail = compileTail(mutated);
    const manyText = cases.find(([name]) => name === 'many')[1];
    assert(
      JSON.stringify(brokenTail({ logFile: join(dir, 'many.jsonl') }, deps)) !== JSON.stringify(naive(manyText)),
      '把尾部行数改错后，等价性断言必须能抓到',
    );
  });

  g.check('A19 第五轮：弹窗搜索、跟随恢复按钮、终态耗时与安装命令复制', async () => {
    // 为什么钉静态结构：这一组都是「要打开对应弹窗 / 上翻日志才看得见」的行为，
    // 动态路径覆盖不到，只能把关键结构锚在源码上防回归。
    const picker = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/OptionGroup.vue'), 'utf8');
    const panel = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/ProgressStream.vue'), 'utf8');
    const preview = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/DependencyPreview.vue'), 'utf8');
    const css = readFileSync(join(TEMPLATE_ROOT, 'app/assets/styles/wizard.css'), 'utf8');

    // ① 「新增」弹窗搜索：只过滤展示，不动草稿；打开时要重置过滤词。
    assert(/type="search"/.test(picker), '弹窗里必须有搜索框（type="search"）');
    assert(
      /visibleOptions = computed\(\(\) => \{[\s\S]{0,700}?toLowerCase\(\)\.includes/.test(picker),
      '候选过滤必须按名称 / 说明匹配（大小写不敏感）',
    );
    assert(
      /v-for="opt in visibleOptions"/.test(picker) && /v-for="opt in group\.options"/.test(picker),
      '弹窗候选列表走过滤后的 visibleOptions，草稿计数仍按全量候选',
    );
    assert(
      /function openPicker\(\): void \{[\s\S]{0,400}?keyword\.value = '';/.test(picker),
      '每次打开弹窗必须重置搜索词（否则候选看起来「变少了」）',
    );
    assert(/没有匹配/.test(picker), '过滤无结果必须明说，不许静默空白');

    // ② 智能跟随的「回到底部」：跟随暂停时才出现，点击回底并恢复跟随。
    //    判据是**看得见的行数**（visibleLogs）：只看错误时，新来的 info 行不该把视口拉一次。
    assert(/visibleLogs\.length && !followBottom/.test(panel), '回到底部按钮必须只在「有可见日志且未跟随」时出现');
    assert(
      /function resumeFollow\(\): void \{[\s\S]{0,200}?followBottom\.value = true;[\s\S]{0,200}?scrollHeight/.test(panel),
      '回到底部必须同时恢复跟随并真的滚到底',
    );
    assert(/\.log-follow \{[\s\S]{0,300}?position: absolute;/.test(css), '回到底部按钮必须是日志框内的悬浮定位');

    // ③ 终态总耗时 + 计时器自停。
    assert(
      /previous === 'running'[\s\S]{0,200}?endedAt\.value = Date\.now\(\)/.test(panel),
      '终态时刻必须由 watch 捕获（running → 终态的瞬间），不许拿冻结的 now 猜',
    );
    assert(/status !== 'running' && tickTimer/.test(panel), '终态后必须彻底拆掉秒级计时器');
    assert(/totalElapsedText/.test(panel) && /总耗时/.test(panel), '终态要显示总耗时');

    // ④ 预览弹窗的安装命令一键复制。
    assert(
      /copyInstallCommands[\s\S]{0,400}?installCommandList\.value\.join\('\\n'\)/.test(preview),
      '复制安装命令必须整段（按展示顺序）进剪贴板',
    );
    assert(/preview__h3-row/.test(preview) && /\.preview__h3-row \{/.test(css), '标题行内按钮的排布要有样式落点');
  });

  g.check('A20 第六轮：日志尾部增量合并、请求体上限、清单自动重试与进度条', async () => {
    const composable = readFileSync(join(TEMPLATE_ROOT, 'app/utils/wizard/useWizard.ts'), 'utf8');
    const panel = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/ProgressStream.vue'), 'utf8');
    const css = readFileSync(join(TEMPLATE_ROOT, 'app/assets/styles/wizard.css'), 'utf8');
    const bodyGuard = readFileSync(join(TEMPLATE_ROOT, 'server/utils/wizard/body.ts'), 'utf8');
    const modulePath = join(TEMPLATE_ROOT, 'app/utils/wizard/log-tail.mjs');
    const source = readFileSync(modulePath, 'utf8');

    // ① 纯函数：直接 import 页面真正用的那一份，用「首轮 / 追加 / 未变 / 窗口滑动 / 断点」验证。
    //    不复制一份实现在测试里 —— 复制出来的那份再绿，也证明不了页面上跑的是对的。
    const { mergeLogTail } = await import(modulePath);
    const line = (i) => JSON.stringify({ type: 'log', line: `第 ${i} 行` });
    const lines = Array.from({ length: 20 }, (_, i) => line(i));
    eq(mergeLogTail([], lines.slice(0, 3)), { reuse: 0, added: lines.slice(0, 3) }, '首轮应全部视为新增');
    eq(mergeLogTail(lines.slice(0, 5), lines.slice(0, 8)), { reuse: 5, added: lines.slice(5, 8) }, '追加只应产出新增行');
    eq(mergeLogTail(lines.slice(0, 8), lines.slice(0, 8)), { reuse: 8, added: [] }, '尾部未变时不应新增');
    eq(mergeLogTail(lines.slice(0, 10), lines.slice(5, 15)), { reuse: 5, added: lines.slice(10, 15) }, '窗口滑动要按接缝复用');
    eq(mergeLogTail(lines.slice(0, 4), []), { reuse: 0, added: [] }, '空尾部不应拖进旧行');
    const foreign = ['{"type":"log","line":"换了一个日志文件"}'];
    eq(mergeLogTail(lines.slice(0, 4), foreign), { reuse: 0, added: foreign }, '接不上就整段重建');

    // 变异：删掉「逐行核对」，首行撞上就会被当成接缝。常规样本（真正的接缝）仍会绿，
    // 所以另设一组「首行撞上、后面不同」的样本 —— 改坏之后它必须给出不同结果。
    const trapPrev = ['A', 'B', 'C'];
    const trapNext = ['B', 'X'];
    eq(mergeLogTail(trapPrev, trapNext), { reuse: 0, added: trapNext }, '首行撞上但后续不同，必须整段重建');
    const mutation = 'if (existing[start + i] !== incoming[i]) return { reuse: 0, added: incoming.slice() };';
    assert(source.includes(mutation), '变异没生效：log-tail.mjs 里找不到逐行核对那一行');
    const broken = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(source.replace(mutation, ''))}`);
    eq(broken.mergeLogTail(trapPrev, trapNext).added.length, 0, '去掉逐行核对后必须把新增行误判成已见过（否则本断言是装饰）');

    // ② 界面接上增量合并：查询路径逐行追加，新一轮初始化清掉上一轮的尾部。
    assert(
      /import \{ mergeLogTail \} from '~\/utils\/wizard\/log-tail\.mjs'/.test(composable),
      'useWizard 必须 import 增量合并模块',
    );
    assert(
      /function appendRemoteLogs[\s\S]{0,1200}?mergeLogTail\(lastRemoteLogRaw, rawLines\)[\s\S]{0,1200}?pushLog\(line\.level, line\.line\)/.test(composable),
      '轮询日志必须逐行追加（pushLog），不许整段替换',
    );
    assert(!/state\.logs = logsFromRemote\(logLines\)/.test(composable), '查询路径不许整段重建日志（会换掉全部 key）');
    assert(
      /function start\(\): Promise<void> \{[\s\S]{0,1800}?lastRemoteLogRaw = \[\];/.test(composable),
      'start 要清掉上一轮的日志尾部（否则新一轮首轮会被判成「没变化」）',
    );

    // ③ 候选清单的自动重试：瞬时失败先自愈，仍失败才落到失败态。
    assert(/const LOAD_RETRY_DELAYS = \[/.test(composable), '自动重试要有明确的节奏常量');
    assert(
      /const delay = LOAD_RETRY_DELAYS\[attempt\];[\s\S]{0,800}?loadTimer = setTimeout\(/.test(composable),
      '首次加载失败要排队自动重试',
    );
    assert(
      /function retry\(\): void \{[\s\S]{0,500}?cancelLoadRetry\(\);/.test(composable),
      'retry 要顶掉排队中的自动重试（两条路不许同时打接口）',
    );
    // 清单请求不许覆盖已经跑起来的进度：进度页刷新时清单与锁状态是并行拉的。
    assert(
      /const quiet = state\.status === 'running' \|\| state\.status === 'done';/.test(composable)
        && /if \(quiet\) return;/.test(composable),
      '清单加载失败时不许把 running / done 打回骨架态或失败态',
    );

    // ④ 请求体上限：两条 POST 共用同一个读取函数，且不许自己 readBody。
    assert(/MAX_SELECTION_BODY_BYTES = 64 \* 1024/.test(bodyGuard), '请求体上限应为 64 KB（与导入文件一致）');
    assert(/content-length/.test(bodyGuard) && /statusCode: 413/.test(bodyGuard), '要先按 content-length 拦 413');

    // 把 body.ts 里**真实的兜底判定表达式**抠出来动态执行，而不是复制一份实现来测。
    // 多字节样本：UTF-16 码元数低于 64 KB、UTF-8 字节数高于 64 KB —— 用 .length 会漏判，
    // 用 Buffer.byteLength 才会拦住。这正是「字节口径」修复要守住的那条边界。
    const sizeCheck = /const serialized = JSON\.stringify\(body\.selection\);\s*\n\s*if \((Buffer\.byteLength\(serialized, 'utf8'\) > MAX_SELECTION_BODY_BYTES)\) \{/.exec(bodyGuard);
    assert(sizeCheck, 'body.ts 的分块兜底必须按 Buffer.byteLength 的字节数比较（结构变了请同步本断言）');
    assert(!/JSON\.stringify\(body\.selection\)\.length/.test(bodyGuard), '不许退回按 UTF-16 码元计数的 .length');
    // eslint-disable-next-line no-new-func
    const compileSizeCheck = (expr) => new Function(
      'body', 'MAX_SELECTION_BODY_BYTES',
      `const serialized = JSON.stringify(body.selection); return ${expr};`,
    );
    const isTooBig = compileSizeCheck(sizeCheck[1]);
    const max = 64 * 1024;
    const asciiBody = { selection: { note: 'x'.repeat(100) } };
    eq(isTooBig(asciiBody, max), false, 'ASCII 小体量不该判超限');
    const multiByteBody = { selection: { note: '中'.repeat(30000) } };
    const multiByteSerialized = JSON.stringify(multiByteBody.selection);
    assert(multiByteSerialized.length < max, '样本前提：码元数应低于上限');
    assert(Buffer.byteLength(multiByteSerialized, 'utf8') > max, '样本前提：字节数应高于上限');
    eq(isTooBig(multiByteBody, max), true, '多字节内容必须按字节数判超限');
    // 变异：把字节口径换回码元口径，上面那条必须变红 —— 否则这条断言是装饰。
    const mutated = compileSizeCheck(sizeCheck[1].replace("Buffer.byteLength(serialized, 'utf8')", 'serialized.length'));
    eq(mutated(multiByteBody, max), false, '变异：退回码元口径后多字节超限应漏判（证明断言真的在比字节）');

    for (const [file, name] of [
      ['server/api/wizard/plan.post.ts', '/plan'],
      ['server/api/wizard/init.post.ts', '/init'],
    ]) {
      const handler = readFileSync(join(TEMPLATE_ROOT, file), 'utf8');
      assert(/readSelectionBody\(event\)/.test(handler), `${name} 必须走共用读取函数`);
      assert(!/readBody</.test(handler), `${name} 不许自己读 body（会绕过体积上限）`);
    }

    // ⑤ 进度条与「只看错误」：两者都要有语义与样式落点。
    assert(/<progress[\s\S]{0,300}?:value="progressPercent"/.test(panel), '进度页要有阶段进度条');
    assert(/aria-label="progressLabel"/.test(panel), '进度条要有无障碍文本（光有百分比不够）');
    assert(/\.steps__meter \{/.test(css) && /::-webkit-progress-value/.test(css), '进度条要有样式（含 webkit 伪元素）');
    assert(/aria-pressed="errorOnly"/.test(panel), '「只看错误」要声明为开关（aria-pressed）');
    assert(/v-for="entry in visibleLogs"/.test(panel), '日志列表要渲染过滤后的可见行');
    assert(
      /function toggleErrorOnly[\s\S]{0,400}?followBottom\.value = true;/.test(panel),
      '切换过滤后要恢复跟随并回到底部',
    );

    // ⑥ 失败原因要主动宣告 + 新增文件必须进删除白名单（否则会留在产物里）。
    assert(/class="hint hint--block" role="alert"/.test(panel), '进度页错误横幅要有 role="alert"');
    for (const rel of ['app/utils/wizard/log-tail.mjs', 'server/utils/wizard/body.ts']) {
      assert(WIZARD_FILES.includes(rel), `${rel} 必须进删除白名单`);
    }
  });

  g.check('A21 路径白名单：符号链接不能把写入带出仓库', async () => {
    // safeJoin 的前缀检查是**字符串**比较，管不住「仓库内的目录本身是符号链接」。
    // 这个用例把那条链路真的搭出来：repo/app/linked → repo 外的目录。
    const base = ensureDir(join(RUN_DIR, 'a21-symlink'));
    const repo = ensureDir(join(base, 'repo'));
    const outside = ensureDir(join(base, 'outside'));
    ensureDir(join(repo, 'app'));

    // 前提：正常路径（含尚不存在的嵌套文件）照旧通过 —— 新增检查不能把正常写入也拦下。
    eq(safeJoin(repo, 'app/pages/new.vue'), join(repo, 'app/pages/new.vue'), '普通相对路径应原样解析');
    eq(safeJoin(repo, 'app/deep/nested/dir/file.ts'), join(repo, 'app/deep/nested/dir/file.ts'), '不存在的嵌套路径也应通过');

    const link = join(repo, 'app', 'linked');
    try {
      symlinkSync(outside, link, 'dir');
    } catch (err) {
      if (err.code === 'EPERM' || err.code === 'EEXIST') {
        // Windows 上建目录链接需要开发者模式/管理员权限；跳过而不是误报失败。
        return;
      }
      throw err;
    }

    // 变异对照：只用字符串前缀的老实现会放行 —— 证明下面那条断言不是在装饰。
    const legacy = (root, rel) => resolve(root, rel);
    eq(legacy(repo, 'app/linked/steal.ts').startsWith(repo), true, '变异：老实现（纯前缀）会放行越界路径');

    let escaped = null;
    try {
      escaped = safeJoin(repo, 'app/linked/steal.ts');
    } catch (err) {
      escaped = err.message;
    }
    assert(
      typeof escaped === 'string' && /符号链接/.test(escaped),
      `仓库内的目录链接到仓库外时必须拒绝，实际：${escaped}`,
    );

    // 指向**仓库内**的链接不该被误杀：检查的是「有没有出去」，不是「有没有链接」。
    ensureDir(join(repo, 'app', 'real'));
    try {
      symlinkSync(join(repo, 'app', 'real'), join(repo, 'app', 'alias'), 'dir');
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'EEXIST') throw err;
      return;
    }
    eq(safeJoin(repo, 'app/alias/ok.ts'), join(repo, 'app/alias/ok.ts'), '指向仓库内的链接应照常放行');

    // 文件级链接同理：目标在仓库外时，写入会跟着链接跑。
    const outsideFile = join(outside, 'secret.json');
    writeFileSync(outsideFile, '{}', 'utf8');
    try {
      symlinkSync(outsideFile, join(repo, 'leak.json'), 'file');
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'EEXIST') throw err;
      return;
    }
    let fileEscaped = null;
    try {
      fileEscaped = safeJoin(repo, 'leak.json');
    } catch (err) {
      fileEscaped = err.message;
    }
    assert(/符号链接/.test(String(fileEscaped)), `指向仓库外的文件链接必须拒绝，实际：${fileEscaped}`);
  });

  g.check('A22 调度器收尾：临时目录有清理、spawn 失败也不悬挂', async () => {
    const streamSrc = readFileSync(join(TEMPLATE_ROOT, 'server/utils/wizard/stream.ts'), 'utf8');

    // ① 工作目录改用常量前缀：清扫逻辑与创建逻辑必须认同一个前缀，否则永远清不到。
    assert(/const TEMP_PREFIX = 'nuxt-shuttle-init-'/.test(streamSrc), '临时目录前缀要是单一常量');
    assert(/mkdtemp\(join\(tmpdir\(\), TEMP_PREFIX\)\)/.test(streamSrc), '创建工作目录必须复用 TEMP_PREFIX');
    assert(/if \(!name\.startsWith\(TEMP_PREFIX\)\) continue;/.test(streamSrc), '清扫只认自己的前缀，别碰别人放在临时目录里的东西');

    // ② 过期清扫要有时长与数量上限：没有上限的清理会阻塞首个请求。
    assert(/const TEMP_TTL_MS = 24 \* 60 \* 60 \* 1000/.test(streamSrc), '过期目录要有明确保留时长');
    assert(/const TEMP_SWEEP_LIMIT = \d+/.test(streamSrc) && /removed >= TEMP_SWEEP_LIMIT/.test(streamSrc), '单次清扫要有数量上限');
    assert(/if \(sweptTempDirs\) return;/.test(streamSrc), '清扫每个进程只做一次（初始化不是高频操作）');

    // ③ 只在成功时删自己的目录：失败时锁文件指着 events.jsonl，删了就把失败原因丢了。
    assert(/if \(code === 0\) void cleanupTempDir\(dir\);/.test(streamSrc), '只在成功收尾时清理临时目录');
    assert(/lock\?\.logFile|events\.jsonl/.test(streamSrc), '调度器要知道日志文件落在临时目录里（失败时要留）');

    // ④ 收尾只发生一次：spawn 失败时 Node 只保证 'error'，不保证后面还有 'close'。
    assert(/const finish = \(code: number, signal: string \| null\): void => \{[\s\S]{0,200}?if \(finished\) return;/.test(streamSrc), 'finish 必须幂等');
    assert(/child\.on\('error'[\s\S]{0,400}?finish\(-1, null\);/.test(streamSrc), "spawn 失败（'error'）也要收尾，否则 SSE 会一直挂着");
    assert(/child\.on\('close', \(code, signal\) => finish\(code \?\? -1, signal \?\? null\)\)/.test(streamSrc), '正常结束走同一个收尾函数');
    assert(!/await new Promise<void>\(\(resolveStream\) => \{/.test(streamSrc), '不许退回「只在 close 里 resolve」的写法');
  });

  g.check('A23 失败态的进度区：说清停在哪一步，不继续报百分比', async () => {
    const panel = readFileSync(join(TEMPLATE_ROOT, 'app/components/wizard/ProgressStream.vue'), 'utf8');
    const css = readFileSync(join(TEMPLATE_ROOT, 'app/assets/styles/wizard.css'), 'utf8');

    // 读屏文本在失败态必须改口：进度条停在 40% 时念「第 3 / 5 步」会被当成「还在跑」。
    assert(
      /const progressLabel = computed\(\(\) => \{[\s\S]{0,400}?props\.status === 'failed'[\s\S]{0,300}?初始化失败/.test(panel),
      '进度条无障碍文本在失败态必须明说「初始化失败」',
    );
    assert(/初始化失败：停在第 \$\{stageNumber\.value\}/.test(panel), '读屏文案要带「停在第 n 步」');
    assert(/if \(props\.status === 'failed'\) \{[\s\S]{0,200}?步失败\$\{name\}/.test(panel), '可视文案要带「第 n / m 步失败：阶段名」');
    assert(/v-if="stageNumber">\{\{ stepSummary \}\}/.test(panel), '模板改用 stepSummary（三态文案集中在一处）');
    assert(!/status === 'done' \? `全部 \$\{stages\.length\} 步已完成`/.test(panel), '模板里不许再留三态三元表达式');

    // 视觉落点：失败的那一步与进度条填充都要有告警色，否则用户得逐个读标签找断点。
    assert(/'is-failed': index === props\.stageIndex && props\.status === 'failed'/.test(panel), '失败阶段要有自己的类名');
    assert(/\.steps li\.is-failed \{[\s\S]{0,200}?var\(--danger\)/.test(css), '失败阶段要有告警色样式');
    assert(/:class="\{ 'is-failed': status === 'failed' \}"/.test(panel), '进度条要按状态切换样式');
    assert(/\.steps__meter\.is-failed::-webkit-progress-value \{[\s\S]{0,120}?var\(--danger\)/.test(css), '失败态进度条填充要变色');
    // 只查声明本身（`xxx: yyy !important;`），注释里提到这个词不算违反纪律。
    assert(!/:[^;{}]*!important\s*;/.test(css), '样式升级靠选择器顺序，不用 !important 声明');
  });

  g.check('A24 子进程输出：多字节字符跨 chunk 不能被切坏', async () => {
    // 管道是按**字节**切块的（默认 64 KB），一个汉字的 3 个字节完全可能横跨两块。
    // 逐块 `String(chunk)` 会在切点各吐一个 U+FFFD，日志变成 `安装���：依赖` ——
    // 而初始化引擎的输出全是中文，装到一半的日志必然踩到。正确做法是 StringDecoder。
    const collect = () => {
      const lines = [];
      const reader = lineReader((line) => lines.push(line));
      return { lines, reader };
    };

    // ① 切点落在一个三字节汉字中间
    {
      const { lines, reader } = collect();
      const bytes = Buffer.from('安装中：依赖已就绪\n下一步\n', 'utf8');
      const cut = bytes.indexOf(Buffer.from('中', 'utf8')) + 1;
      assert(cut > 0, '样本里得有「中」这个字');
      reader.push(bytes.subarray(0, cut));
      reader.push(bytes.subarray(cut));
      reader.flush();
      eq(lines, ['安装中：依赖已就绪', '下一步'], '跨 chunk 的中文必须完整还原');
      // 变异对照：把实现退回 `String(chunk)`，上一行会得到「安装\uFFFD\uFFFD\uFFFD：依赖已就绪」。
      assert(!lines.join('').includes('\uFFFD'), '不许出现替换符（说明按 chunk 各自 toString 了）');
    }

    // ② CRLF 被切在 \r 与 \n 之间：行尾只去掉 \r，行内容不受影响
    {
      const { lines, reader } = collect();
      reader.push('第一行\r');
      reader.push('\n第二行');
      reader.push(Buffer.from('\r\n', 'utf8'));
      reader.flush();
      eq(lines, ['第一行', '第二行'], 'CRLF 与跨 chunk 的行尾都要正确');
    }

    // ③ 末尾没有换行：残余留到 flush，且 flush 幂等（收尾可能被调用两次）
    {
      const { lines, reader } = collect();
      reader.push(Buffer.from('没有换行的尾巴', 'utf8'));
      eq(lines, [], '没有换行时先不输出');
      reader.flush();
      reader.flush();
      eq(lines, ['没有换行的尾巴'], 'flush 吐出残余且只吐一次');
    }
  });

  g.check('A25 闸 2：保留「拿不到地址就放行」，并把原因写进代码（防止再次被误加固）', async () => {
    // 这条断言保护的是**一个已验证的坑**，不是某个写法偏好：
    // Nitro dev 用 unenv 的 MockSocket 承接请求，remoteAddress / _sockname / clientAddress
    // 全是空的。改成「拿不到就拒绝」之后，/api/wizard/* 在本机也一律 403（实测），
    // 向导整个不可用。所以判据必须保持 `remote &&`，并且注释里要留下这条证据 ——
    // 否则下一个人看到「未知即通过」又会来"修"一次。
    const guard = readFileSync(join(TEMPLATE_ROOT, 'server/utils/wizard/guard.ts'), 'utf8');
    assert(
      /if \(remote && !LOOPBACK\.has\(remote\)\)/.test(guard),
      '判据必须是「拿得到地址且不在回环内才拒绝」',
    );
    assert(
      !/if \(!remote \|\| !LOOPBACK\.has\(remote\)\)/.test(guard),
      '不许改成「拿不到地址也拒绝」—— Nitro dev 下地址恒为空，向导会全挂',
    );
    assert(/xForwardedFor: false/.test(guard), '必须显式关掉 x-forwarded-for，否则客户端能自称 127.0.0.1');
    // 注释是这条判据的一部分：它解释了为什么不能"顺手加固"
    assert(/MockSocket/.test(guard), '注释里要留下 MockSocket 这条实测证据');
    assert(/403/.test(guard), '注释里要写清加固后的实际后果（全部 403）');

    // 变异对照：把判据改成严格版，第一条断言必须失配
    const mutant = guard.replace(
      'if (remote && !LOOPBACK.has(remote))',
      'if (!remote || !LOOPBACK.has(remote))',
    );
    assert(
      !/if \(remote && !LOOPBACK\.has\(remote\)\)/.test(mutant),
      '变异：改成严格版后断言应失配（证明它真的在看这一行）',
    );
  });

  g.check('A26 reduced-motion 不止压 transition：关键帧动画与平滑滚动也要停', async () => {
    // 只写 `transition: none` 时，加载圈、骨架屏这类关键帧动画照转，
    // 点击锚点后的 smooth 滚动照滑 —— 对前庭敏感的用户来说，「减少动态效果」等于没生效。
    const css = readFileSync(join(TEMPLATE_ROOT, 'app/assets/styles/base.css'), 'utf8');
    const block = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/);
    assert(block, 'base.css 必须有 prefers-reduced-motion 块');
    const body = block[1];
    assert(/transition: none !important;/.test(body), '压 transition');
    assert(/animation-duration: 0\.01ms !important;/.test(body), '压 animation-duration（给 0.01ms 而不是 0，见注释）');
    assert(/animation-iteration-count: 1 !important;/.test(body), '循环动画只跑一次');
    assert(/scroll-behavior: auto !important;/.test(body), '压 scroll-behavior 的平滑滚动');

    // 纪律：!important 只允许出现在这一个块里（README 承诺的「唯一例外」）
    const outside = css.replace(block[0], '');
    const stray = [...outside.matchAll(/[a-zA-Z-]+\s*:[^;{}]*!important\s*;/g)].map((m) => m[0]);
    eq(stray, [], 'reduced-motion 块之外不许出现 !important 声明');
  });

  g.check('A27 SSE 转发引擎日志：多字节字符不能在半路裂成替换符', async () => {
    // A24 修的是自测/门禁侧的子进程读取，而 /api/wizard/init 把引擎输出转成 SSE 时
    // 还有第二份同样的实现：管道按 64 KB **字节**切块，一个汉字横跨两块，
    // 逐块 `String(chunk)` 就会各吐一个 U+FFFD —— 进度面板上「安装中：依赖」
    // 变成「安装\uFFFD\uFFFD\uFFFD：依赖」。引擎日志全是中文，装到一半必然出现。
    //
    // 这个 handler 依赖 H3Event，无法被自测直接 import，所以钉的是「必须先把流声明成
    // utf8 再挂监听」：Readable 内部会用 StringDecoder 攒住不完整的字节，切点不会裂。
    const source = readFileSync(join(TEMPLATE_ROOT, 'server/utils/wizard/stream.ts'), 'utf8');
    eq((source.match(/\.setEncoding\('utf8'\)/g) ?? []).length, 2, 'stdout 与 stderr 两个流都要声明 utf8');

    // 顺序也必须对：监听挂上之后 data 事件已经按旧规则切过块，再 setEncoding 补不回来
    assert(
      /child\.stdout\?\.setEncoding\('utf8'\);[\s\S]{0,200}child\.stderr\?\.setEncoding\('utf8'\);[\s\S]{0,200}child\.stdout\?\.on\('data'/.test(source),
      '要先 setEncoding 再挂 data 监听',
    );
    // 拿到的是字符串，不该再逐块强制转换（转一次就等于丢掉解码器的累积状态）。
    // 判据只看代码、不看注释：注释里为了解释这条纪律会引用 String(chunk) 这个写法。
    const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert(!/String\(chunk\)/.test(stripComments(source)), 'reader 不该再 String(chunk)：那正是把汉字切成替换符的写法');

    // 变异对照：把两行声明删掉，计数断言必须失配 —— 证明它真的在数这两行
    const mutant = source.replace(/child\.(stdout|stderr)\?\.setEncoding\('utf8'\);\n\s*/g, '');
    eq((mutant.match(/\.setEncoding\('utf8'\)/g) ?? []).length, 0, '变异：删掉声明后计数应归零');

    // 同一类 bug 不许在服务端再抄第三份：server/ 下任何字节流都该走解码器或 setEncoding
    const offenders = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else if (/\.(ts|mjs)$/.test(entry.name) && /String\(chunk\)/.test(stripComments(readFileSync(abs, 'utf8')))) {
          offenders.push(abs.slice(TEMPLATE_ROOT.length + 1));
        }
      }
    };
    walk(join(TEMPLATE_ROOT, 'server'));
    eq(offenders, [], 'server/ 下不许有「字节流直接 String(chunk)」的写法');
  });

  g.check('A28 warn / info 提示在命令行也看得到（界面上能做的事，命令行必须能做）', async () => {
    // 向导里这些提示由 ConflictHint 渲染，CLI 之前一句都不打印 —— 同一个选择，
    // 网页上有人提醒「Arco 的暗色开关是 body[arco-theme]，和 color-mode 不联动」，
    // 命令行里静悄悄，用户装完才发现暗色只生效一半。
    const dir = freshRepo('a28');
    writeJson(dir, '.wizard-selection.json', { ui: 'arco', atomic: 'unocss', modules: ['color-mode'] });
    const out = capturingEmitter();
    eq(await engineCli(['--root', dir, '--dry-run'], { out }), 0, 'dry-run 退出码');
    includes(out.text('note'), 'arco-x-color-mode', '提示里要带规则 id（用户才能按 id 搜到说明）');
    includes(out.text('note'), 'arco-theme', '提示正文要给得出具体原因，而不是只说「有冲突」');

    // 反例：没有问题提示的选择不该凭空多打印几行（否则「看到提示」不再是信号）
    const clean = freshRepo('a28b');
    // lintTools 也得清空：默认开着 prettier，它会命中 prettier-takes-over-formatting 这条 info
    writeJson(clean, '.wizard-selection.json', {
      ui: 'element-plus', atomic: 'none', preprocessor: 'none', modules: [], lintTools: [],
    });
    const quiet = capturingEmitter();
    eq(await engineCli(['--root', clean, '--dry-run'], { out: quiet }), 0, 'dry-run 退出码');
    assert(!/（warn/.test(quiet.text('note')), '没有 warn 时不许打印 warn 行');
    assert(!/（info/.test(quiet.text('note')), '没有 info 时不许打印 info 行');
  });

  g.check('A29 超时收尾：连同后代一起终止，不是只杀直接子进程', async () => {
    // 引擎跑的是 `pnpm install` / `nuxt typecheck` 这种「命令 → node → node」的多层结构。
    // 旧实现超时只 `child.kill()`，下面那层 node 会活下来：继续占着 `.nuxt/` 与端口，
    // 下一次运行就报「Another Nuxt dev server is already running」—— 与真正原因毫无关系。
    // 这条断言让子进程再 spawn 一个孙进程，超时后确认孙进程也没了。
    const script = `
      const { spawn } = require('node:child_process');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      console.log('grandchild=' + grand.pid);
      setInterval(() => {}, 1000);
    `;
    const result = await runCommand(process.execPath, ['-e', script], { timeoutMs: 1200 });
    eq(result.timedOut, true, '应当以超时结束');

    const line = result.tail.find((row) => row.includes('grandchild=')) ?? '';
    const pid = Number(line.split('=')[1]);
    assert(Number.isInteger(pid) && pid > 0, `子进程应当报出孙进程 pid（tail=${result.tail.join(' | ')}）`);

    // SIGTERM 落地需要一点点时间；300ms 足够（本机实测 < 10ms）。
    await new Promise((resolveDelay) => { setTimeout(resolveDelay, 300); });
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) {
      // 断言失败时先替测试环境收尸，再报错 —— 否则这条红会连带污染后续用例。
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* 已经退出了 */
      }
    }
    assert(!alive, `孙进程 ${pid} 仍在运行：超时只杀了直接子进程`);
  });

  g.check('A30 产物里再跑 init：明确说「已初始化」并跳过，而不是 ENOENT 报错', async () => {
    // 产物仓库保留了 scripts/init.mjs 与 package.json 的 `init` 脚本，用户手一滑就会再跑一次。
    // 此时 options.json 与 .wizard-selection.json 都已被删，只剩 template.config.json 快照；
    // 旧行为是「找不到 .wizard-selection.json」+ 退出码 1 —— 一个刚初始化好的仓库报错，
    // 而错误文本指向的是一个用户从未听说过的文件。
    const dir = freshRepo('a30');
    const first = await initRepo(dir, { ui: 'element-plus', lintTools: [], engineering: [] });
    eq(first.code, 0, `首次初始化退出码（${first.out.text('error')}）`);
    assert(!exists(dir, 'server/utils/wizard/options.json'), '产物里不该再有候选清单');
    assert(exists(dir, 'template.config.json'), '产物里必须留着快照');

    const again = capturingEmitter();
    eq(await engineCli(['--root', dir, '--fast'], { out: again }), 0, '第二次 init 应视为「已初始化」并退出 0');
    includes(again.text('note'), '已经初始化过', '要明说「已初始化」，而不是静默退出');
    includes(again.text('note'), '--check', '要给出核对产物的正确命令');
    // 跳过必须是「真的没动」：比内容而不是时间戳。
    const snapshotBefore = readText(dir, 'template.config.json');
    const pkgBefore = readText(dir, 'package.json');
    await engineCli(['--root', dir, '--fast'], { out: capturingEmitter() });
    eq(readText(dir, 'template.config.json'), snapshotBefore, '跳过时不许重写快照');
    eq(readText(dir, 'package.json'), pkgBefore, '跳过时不许改 package.json');

    // 变异：没有快照（例如用户手删了 template.config.json）→ 不能再当「已初始化」，
    // 必须回到报错，否则用户会以为仓库一切正常。
    const bare = freshRepo('a30-bare');
    const broken = capturingEmitter();
    const bareCode = await engineCli(['--root', bare, '--fast'], { out: broken });
    eq(bareCode, 1, '既没有快照也没有选择文件时必须报错');
    includes(broken.text('error'), '.wizard-selection.json', '错误要指出缺的是哪个输入');
  });

  g.check('A31 模板 CI 有三道：门禁 + 两次真初始化（pnpm 路径与 npm 路径）', async () => {
    // 为什么需要第二条：matrix / selftest 都在**内存里**算计划，删除清单、marker 改写、
    // 覆盖区、白名单只有真跑一次初始化才走一遍。历史上多次「本部门禁全绿、产物却跑不起来」
    // 都是靠人工 /tmp 端到端发现的 —— 那条路径应该是自动的。
    // 为什么有第三条：包管理器由 lockfile 推断，npm 那条链本地几乎没人跑；第 34 轮之前
    // CI 只覆盖 pnpm，于是写死 `pnpm` 的提示文案一路绿到用户手上。
    const ci = readFileSync(new URL('../.github/workflows/checks.yml', import.meta.url), 'utf8');
    includes(ci, 'jobs:', 'CI 要有 jobs');
    includes(ci, 'template:', '保留模板本体门禁这个 job');

    // job 名单要逐个数出来，不能用 `includes('product:')` —— 那种写法数不清「有几个 job」，
    // 少一个 job 照样过；而 README 那句「三个 job」也就成了没人兑现的承诺。
    // 只从 `jobs:` 之后开始数：`on:` 段的 `push:` 也是两格缩进，不加这个边界会数出四个。
    const jobsBlock = ci.slice(ci.indexOf('\njobs:'));
    const jobNames = [...jobsBlock.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((match) => match[1]);
    eq(jobNames, ['template', 'product', 'product-npm'], 'CI 的 job 名单');

    // 工作流**自己的**头部注释也要跟着数：第 34 轮加了 product-npm，README 改成了「三个 job」，
    // 而 checks.yml 开头那句仍是「两个 job，都…」—— 两个文件互相矛盾，读者只能猜哪句是真的。
    // 只断言 README 那一侧时这种漂移抓不到（A31 原先就是这样）。
    includes(ci, '三个 job', 'checks.yml 的头部注释要按实际 job 数写（三个）');
    assert(!/两个 job/.test(ci), 'checks.yml 不许再说「两个 job」（第 34 轮起有三个）');

    // README 与工作流必须同时改：README 里说的是「几个 job」、每个 job 干什么。
    const readmeCi = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    includes(readmeCi, '三个 job', 'README 要交代清楚有三个 job');
    includes(readmeCi, 'product-npm', 'README 要提到 npm 路径那次产物冒烟');
    assert(!/两个 job 都/.test(readmeCi), 'README 不许再说「两个 job 都…」（第 34 轮起有三个）');

    // 命令必须都落在 product job 里面 —— 只断言「整份文件里有」太松：
    // 把它们写到 template job 里同样能过，但那等于在没初始化的仓库上跑 verify（必然 BLOCKED）。
    const productJob = ci.slice(ci.indexOf('product:'));
    for (const [needle, why] of [
      ['scripts/init.mjs', '产物 job 必须真跑初始化（内存里算计划走不到删除 / 改写 / 白名单）'],
      ['--check', '要跑漂移检测（磁盘 ↔ 小票）'],
      ['scripts/verify.mjs', '要跑产物复核（只信磁盘，不信引擎自述）'],
      ['--skip-install', '不装依赖：CI 只该验证引擎，不该变成一次安装测试'],
    ]) {
      includes(productJob, needle, why);
    }

    // 两个 job 都必须能在「没有 node_modules」的 runner 上跑完 —— 这是模板刻意保持的性质
    // （引擎零依赖，A6 钉着）。所以 run 步骤里不该出现 pnpm install / lint / test
    // （注释里提到这些词没关系，判据只看 `run:` 行）。
    const runLines = ci.split('\n').filter((line) => /^\s*(-\s*)?run:/.test(line)).join('\n');
    for (const forbidden of ['pnpm install', 'pnpm lint', 'pnpm test']) {
      assert(!runLines.includes(forbidden), `CI 的 run 步骤里不该出现 \`${forbidden}\`（需要已安装的依赖，模板本体没有）`);
    }

    // 变异对照：从 product job 里抹掉 verify 那一行 → 上面的逐项断言必须失配
    const mutilated = productJob.replace(/verify\.mjs[^\n]*/g, '');
    assert(!mutilated.includes('scripts/verify.mjs'), '变异：抹掉 verify 后「产物复核」这条判据应失配');
  });
}

/* ================================================================== *
 * B 计划正确性
 * ================================================================== */

{
  const g = group('B', '计划正确性');

  g.check('B1 每个 UI 选项的依赖与模块与声明一致', async () => {
    for (const item of BY_KEY.get('ui').options) {
      // 实验性选项会被阻断规则拦住（`vuetify-experimental`），
      // 这里要验的是「声明与计划一致」，不是「能不能选」，所以显式放行。
      const ctx = ctxOf({ ui: item.value }, { forceExperimental: true });
      hasAll(ctx.plan.deps, item.deps ?? [], `ui=${item.value} 的 deps`);
      hasAll(ctx.plan.devDeps, (item.devDeps ?? []).filter((d) => !(item.deps ?? []).includes(d)), `ui=${item.value} 的 devDeps`);
      hasAll(ctx.plan.modules, item.modules ?? [], `ui=${item.value} 的 modules`);
    }
  });

  g.check('B1b 测试栈自足：选 test 而不选 Pinia 时，示例测试引用的 store 与依赖也必须生成', async () => {
    // test/app.spec.ts 显式 `import { useAppStore } from '../app/stores/app'` 且 `from 'pinia'`。
    // 这两样过去都由 modules/pinia 提供 —— 只勾测试栈时 pnpm test 直接 import 失败。
    // 修复方式：测试栈自带 pinia 依赖与 store 骨架文件（与 Pinia 模块同选时 plan 会去重）。
    const spec = readFileSync(join(TEMPLATE_ROOT, 'server/utils/wizard/options.json'), 'utf8');
    const testOption = JSON.parse(spec).groups
      .flatMap((grp) => grp.options)
      .find((opt) => opt.value === 'test');
    assert(testOption, 'options.json 里找不到 test 选项');
    hasAll(testOption.files, ['test/app.spec.ts', 'app/stores/app.ts'], '测试栈必须同时生成 spec 与示例 store');
    includes(testOption.deps, 'pinia', '测试栈必须自带 pinia 依赖（spec 直接从 pinia import）');

    // 动态执行真实 plan：engineering 只选 test、modules 不选 pinia，产物仍要含 store 与 pinia。
    const ctx = ctxOf({ engineering: ['test'], modules: [] });
    hasAll(ctx.plan.generatedFiles, ['test/app.spec.ts', 'app/stores/app.ts'], 'test-only 计划应生成 store 文件');
    includes(ctx.plan.deps, 'pinia', 'test-only 计划应安装 pinia');
    // 去重对照：同时选 test 与 pinia，两条来源的 pinia / store 都只应出现一次。
    const both = ctxOf({ engineering: ['test'], modules: ['pinia'] });
    eq(both.plan.deps.filter((d) => d === 'pinia').length, 1, 'pinia 不应装两次');
    eq(both.plan.generatedFiles.filter((f) => f === 'app/stores/app.ts').length, 1, 'store 不应生成两次');

    // 变异：把测试栈的 store 文件去掉，test-only 计划里就不该再有它 —— 证明断言真的在比这一项。
    // 用变异后的 options 重算真实 plan（不是复制一份聚合逻辑）：pinia 未选，store 只可能来自测试栈。
    const mutatedOptions = {
      ...OPTIONS,
      groups: OPTIONS.groups.map((grp) => ({
        ...grp,
        options: grp.options.map((opt) => (opt.value === 'test'
          ? { ...opt, files: opt.files.filter((f) => f !== 'app/stores/app.ts') }
          : opt)),
      })),
    };
    const mutatedCtx = buildPlan(mutatedOptions, {
      selection: { engineering: ['test'], modules: [] },
      lockfile: ctx.plan.lockfile,
    });
    assert(!mutatedCtx.generatedFiles.includes('app/stores/app.ts'), '变异：测试栈移除 store 后，test-only 计划不该再生成它');
  });

  g.check('B1c Arco：没有官方 Nuxt 模块，必须自带插件文件 + build.transpile', async () => {
    // Arco 是「无官方 Nuxt 模块」那一类组件库：组件不会自动注册，SSR 侧还会因为
    // main 指向 CJS 而拿到 `{ default }`。所以三件事缺一不可 —— 插件文件、转译配置、样式入口。
    // 这三样都在数据层声明，这条断言盯的就是「声明齐了没有」和「模板真的存在」。
    const arco = BY_KEY.get('ui').options.find((o) => o.value === 'arco');
    assert(arco, 'ui 组里找不到 arco 候选');
    hasAll(arco.deps, ['@arco-design/web-vue'], 'arco 的依赖');
    eq(arco.modules, [], 'arco 不该声明 Nuxt 模块（没有官方模块）');
    includes(arco.files, 'app/plugins/arco.ts', 'arco 必须生成插件文件');

    const ctx = ctxOf({ ui: 'arco' });
    includes(ctx.plan.generatedFiles, 'app/plugins/arco.ts', 'arco 计划里要有插件文件');
    includes(ctx.plan.deps, '@arco-design/web-vue', 'arco 计划里要有依赖');
    // 样式入口落在 ui 槽：必须在 base.css 之后，否则每个组件都要跟基线样式打架。
    const arcoCss = ctx.plan.cssEntries.indexOf('@arco-design/web-vue/dist/arco.css');
    const baseCss = ctx.plan.cssEntries.indexOf('~/assets/styles/base.css');
    assert(arcoCss === baseCss + 1, `arco.css 应紧跟 base.css，实际顺序 ${JSON.stringify(ctx.plan.cssEntries)}`);
    // 转译配置进 MODULE_OPTIONS 区间（不是手写区），重跑引擎可恢复。
    includes(ctx.sections['nuxt.config.ts'].MODULE_OPTIONS, "transpile: ['@arco-design/web-vue']", 'arco 的 build.transpile');

    // 模板必须真的存在：plan 只记路径，文件不在的话 preflight 才会报错 —— 那时已经动过手了。
    const tpl = join(TEMPLATE_ROOT, 'scripts/templates/generated/app/plugins/arco.ts');
    assert(existsSync(tpl), '插件模板 scripts/templates/generated/app/plugins/arco.ts 不存在');
    const src = readFileSync(tpl, 'utf8');
    includes(src, 'ArcoVue', '插件模板要注册组件');
    includes(src, 'ArcoVueIcon', '插件模板要注册图标（否则 <icon-*> 渲染不出来）');
    assert(/defineNuxtPlugin/.test(src), '插件模板要导出 defineNuxtPlugin');

    // 变异对照：去掉文件的声明，计划里就不该再生成它 —— 证明断言比的是候选声明本身。
    const mutated = buildPlan({
      ...OPTIONS,
      groups: OPTIONS.groups.map((grp) => ({
        ...grp,
        options: grp.options.map((opt) => (opt.value === 'arco'
          ? { ...opt, files: [] }
          : opt)),
      })),
    }, { selection: { ui: 'arco' }, lockfile: ctx.plan.lockfile });
    assert(!mutated.generatedFiles.includes('app/plugins/arco.ts'), '变异：去掉声明后不该再生成插件文件');
  });

  g.check('B2 每个预处理器的生成文件与样式入口', async () => {
    for (const item of BY_KEY.get('preprocessor').options) {
      const ctx = ctxOf({ preprocessor: item.value });
      hasAll(ctx.plan.generatedFiles, item.files ?? [], `preprocessor=${item.value} 的生成文件`);
      for (const entry of item.css ?? []) {
        assert(ctx.plan.cssEntries.includes(entry.path), `preprocessor=${item.value} 缺少样式入口 ${entry.path}`);
      }
    }

    // 四个 tokens 变体只能留一个：别的三个必须进删除清单。
    // 曾经的缺口：tokens.css 不在任何候选的 files 里（只出现在 none 的 css 槽），
    // 于是选了 Sass 的产物里还躺着一份 tokens.css —— 它不在 css 数组里，
    // 用户改它不会有任何效果，而两个变体并存正是令牌层注释里警告的「两个事实来源」。
    const VARIANTS = { css: 'none', scss: 'sass', less: 'less', styl: 'stylus' };
    for (const [variant, value] of Object.entries(VARIANTS)) {
      const { plan } = ctxOf({ preprocessor: value });
      const keep = `app/assets/styles/tokens.${variant}`;
      includes(plan.generatedFiles, keep, `选了 ${value} 就要生成 ${keep}`);
      assert(!plan.deleteFiles.includes(keep), `选了 ${value} 时 ${keep} 不该被删`);
      for (const other of Object.keys(VARIANTS).filter((v) => v !== variant)) {
        includes(plan.deleteFiles, `app/assets/styles/tokens.${other}`, `选了 ${value} 时 tokens.${other} 必须被清掉`);
      }
    }

    // 变异对照：把 none 的 files 声明摘掉，tokens.css 就会重新变成「谁都不管」的残留
    const mutated = {
      ...OPTIONS,
      groups: OPTIONS.groups.map((grp) => (grp.key === 'preprocessor'
        ? {
          ...grp,
          options: grp.options.map((opt) => (opt.value === 'none' ? { ...opt, files: [] } : opt)),
        }
        : grp)),
    };
    const mutatedCtx = {
      plan: buildPlan(mutated, { selection: normalizeSelection(mutated, { preprocessor: 'sass' }) }),
    };
    assert(
      !mutatedCtx.plan.deleteFiles.includes('app/assets/styles/tokens.css'),
      '变异：不声明 tokens.css 之后，这个缺口必须重新出现（证明断言在比对声明）',
    );
  });

  g.check('B3 原子化框架：UnoCSS 与 Tailwind 都进 CSS 首位', async () => {
    for (const value of ['unocss', 'tailwind']) {
      const ctx = ctxOf({ atomic: value });
      eq(ctx.plan.cssEntries[0], value === 'unocss' ? 'virtual:uno.css' : '~/assets/styles/tailwind.css', `${value} 的首位样式`);
    }
    // Tailwind 还要往 vite 区间注入插件 import
    const ctx = ctxOf({ atomic: 'tailwind' });
    includes(ctx.sections['nuxt.config.ts'].IMPORTS, "import tailwindcss from '@tailwindcss/vite'", 'Tailwind 的 vite import');
    includes(ctx.sections['nuxt.config.ts'].VITE, 'tailwindcss()', 'Tailwind 的 vite 插件');
  });

  g.check('B4 四种渲染模式各自产出可跑的配置', async () => {
    const expected = {
      ssr: 'ssr: true,',
      spa: 'ssr: false,',
      ssg: "nitro: { preset: 'static' }",
      hybrid: 'routeRules: {',
    };
    for (const [value, needle] of Object.entries(expected)) {
      const ctx = ctxOf({ render: value });
      includes(ctx.sections['nuxt.config.ts'].RENDER, needle, `render=${value} 的 RENDER 区间`);
    }
  });

  g.check('B5 样式入口顺序：原子化 base → tokens → base.css → UI', async () => {
    const ctx = ctxOf({ ui: 'element-plus', atomic: 'unocss', preprocessor: 'sass' });
    eq(ctx.plan.cssEntries, [
      'virtual:uno.css',
      '~/assets/styles/tokens.scss',
      '~/assets/styles/base.css',
      'element-plus/dist/index.css',
      // 暗色变量（`html.dark` 选择器）必须排在基础样式之后，否则会被基础变量盖回去。
      // 为什么它必须存在、为什么不能只声明 dist/index.css，见 B32。
      'element-plus/theme-chalk/dark/css-vars.css',
    ], '槽位顺序');
  });

  g.check('B6 多选组去重且按声明顺序稳定', async () => {
    const order = BY_KEY.get('modules').options.map((o) => o.value);
    const a = ctxOf({ modules: ['seo', 'pinia', 'icon'] });
    const b = ctxOf({ modules: ['icon', 'seo', 'pinia'] });
    eq(a.plan.modules, b.plan.modules, '输入顺序不同但模块数组相同');
    // 模块数组是**跨组合并**的：`modules` 组之外，engineering 与 lintTools 组
    // 里声明了 modules 的选项也会带进来。所以这里的期望值必须把三组都算进来。
    const groupsWithModules = ['engineering', 'lintTools'];
    const fromOtherGroups = groupsWithModules.flatMap((key) =>
      BY_KEY.get(key).options
        .filter((o) => (DEFAULTS[key] ?? []).includes(o.value))
        .flatMap((o) => o.modules ?? []),
    );
    eq(a.plan.modules, ['@pinia/nuxt', '@nuxt/icon', '@nuxtjs/seo', ...fromOtherGroups], '模块数组');
    // 依赖去重排序：pinia 与 @pinia/nuxt 都由 pinia 选项提供，不能重复
    eq(a.plan.deps.filter((d) => d === 'pinia').length, 1, 'pinia 只出现一次');
    assert(order.length === 14, 'modules 组应有 14 个候选');
  });

  g.check('B7 工程开关与代码检查工具决定生成的脚本', async () => {
    const withAll = ctxOf({
      engineering: ['test', 'ts-strict'],
      lintTools: ['eslint', 'prettier', 'stylelint'],
      preprocessor: 'sass',
    });
    const scripts = withAll.sections['package.json'].SCRIPTS;
    for (const needle of [
      '"lint"',
      '"lint:fix"',
      '"format"',
      '"format:check"',
      '"lint:style"',
      '"lint:style:fix"',
      '"test"',
      '"test:watch"',
      '"typecheck"',
    ]) {
      includes(scripts, needle, '代码检查工具与工程开关全开的脚本');
    }
    const minimal = ctxOf({ engineering: [], lintTools: [], preprocessor: 'stylus' });
    eq(minimal.sections['package.json'].SCRIPTS, '', '什么都不选时不该有脚本');
    // Stylus 故意不给 lint:style —— Stylelint 对它支持有限，生成了就是一堆误报
    includes(ctxOf({ engineering: [], lintTools: [], preprocessor: 'stylus' }).sections['package.json'].SCRIPTS, '', 'Stylus 无样式检查');
    // 未选预处理器但单独开启 Stylelint：只查 .css，也要给脚本。
    // `--config` 不是可选项：不指定配置时 stylelint 会给每个命中文件向上找配置，
    // 走进保留的 scripts/templates/ 就撞上未渲染的模板（B23 钉着这条）。
    includes(
      ctxOf({ lintTools: ['stylelint'], preprocessor: 'none' }).sections['package.json'].SCRIPTS,
      '"lint:style": "stylelint \\"**/*.css\\" --config stylelint.config.mjs"',
      '纯 CSS 的 lint:style',
    );
    // glob 必须覆盖**真实生成的那个文件**的扩展名，而不是「扩展名等于预处理器名」。
    // 早先 sass 取 `**/*.{css,sass}`，而产物是 tokens.scss —— 装了
    // stylelint-config-standard-scss 却一条 scss 都不扫。这里用 plan 里实际声明的
    // 样式文件反查扩展名，改错 glob 会直接红（不写死字符串，省得以后加语言再漏）。
    for (const pre of ['sass', 'less']) {
      const styleCtx = ctxOf({ engineering: [], lintTools: [], preprocessor: pre });
      const styleFile = styleCtx.plan.generatedFiles.find((f) => /^app\/assets\/styles\/tokens\./.test(f));
      assert(Boolean(styleFile), `${pre}：plan 里应当有 tokens.* 样式文件`);
      const scripts = styleCtx.sections['package.json'].SCRIPTS;
      const glob = scripts.match(/stylelint \\"(.+?)\\"/)?.[1] ?? '';
      assert(Boolean(glob), `${pre}：应当生成 lint:style 的 glob`);
      // 花括号形式 `**/*.{css,scss,sass}`：逐个扩展名比对，别用 includes('.scss') ——
      // 花括号里写的是 `scss` 而不是 `.scss`，那个判据会假红。
      const exts = (glob.match(/\{([^}]+)\}/)?.[1] ?? glob.split('.').pop())
        .split(',')
        .map((item) => item.trim().replace(/^\./, ''));
      const need = styleFile.split('.').pop();
      assert(exts.includes(need), `${pre}：glob ${glob} 覆盖不到实际产物 ${styleFile}`);
      // 修复版必须与检查版用同一个 glob：两份 glob 分头写，迟早一条改了一条没改，
      // 于是 `lint:style:fix` 修的是一批文件、`lint:style` 查的是另一批。
      // 修复脚本在 glob 之后可能还有 `--config ...`，`--fix` 不一定紧跟 glob。
      const fixGlob = scripts.match(/"lint:style:fix": "stylelint \\"(.+?)\\"[^"]*--fix"/)?.[1] ?? '';
      eq(fixGlob, glob, `${pre}：lint:style:fix 的 glob 要与 lint:style 一致`);
    }
    // Stylus 不随预处理器自带 Stylelint（不支持是官方现状），此时连检查都不该有，
    // 自然也不该凭空冒出一条修复命令。显式勾第三列 Stylelint 是另一回事（只查 .css）。
    assert(
      !ctxOf({ engineering: [], lintTools: [], preprocessor: 'stylus' }).sections['package.json'].SCRIPTS.includes('lint:style:fix'),
      'Stylus 不生成 lint:style:fix',
    );
    // Prettier 关闭时由 ESLint 的格式规则接管：规则卡的取值必须进 buildTemplateVars，
    // 且真实模板渲染后不含 prettier —— import 行与 withNuxt 实参都由占位符收敛。
    // 这里走 ctxOf 取真实计划（而不是只塞一个 `{ lockfile }` 的假计划）：
    // buildTemplateVars 现在还要按产物的样式入口决定 stylelint 覆盖块，假计划会缺 cssEntries。
    const noPrettierVars = ctxOf({ lintTools: ['eslint'], eslintIndent: '4', eslintQuotes: 'double', eslintSemi: 'false' }).templateVars;
    includes(noPrettierVars.eslintStyleRules, "'indent': ['error', 4", 'ESLint 缩进规则取自规则卡');
    includes(noPrettierVars.eslintStyleRules, "'quotes': ['error', 'double'", 'ESLint 引号规则');
    includes(noPrettierVars.eslintStyleRules, "'semi': ['error', 'never'", 'ESLint 分号规则');
    eq(noPrettierVars.eslintPrettierImport, '', '未开启 Prettier 时不应 import eslint-config-prettier');
    const eslintTemplate = readFileSync(
      new URL('./templates/generated/eslint.config.mjs', import.meta.url),
      'utf8',
    );
    const renderedEslint = renderTemplate(eslintTemplate, noPrettierVars);
    eq(renderedEslint.missing, [], 'eslint 模板占位符全部有声明');
    // 注释里可以提到 Prettier（解释分工），但 import 与 withNuxt 实参必须真的消失
    assert(!renderedEslint.text.includes("from 'eslint-config-prettier'"), '未开启 Prettier 时不应 import eslint-config-prettier');
    assert(!/^  prettier,$/m.test(renderedEslint.text), '未开启 Prettier 时 withNuxt 不应接收 prettier 实参');
    assert(!renderedEslint.text.includes('{{'), 'eslint.config.mjs 渲染后不应残留占位符');
    // 反向：开启 Prettier 时格式规则块为空、import 与实参出现
    const withPrettierVars = ctxOf({ lintTools: ['eslint', 'prettier'] }).templateVars;
    eq(withPrettierVars.eslintStyleRules, '', '开启 Prettier 时 ESLint 不再管格式');
    includes(withPrettierVars.eslintPrettierImport, "import prettier from 'eslint-config-prettier'", '开启 Prettier 时的 import');
    includes(withPrettierVars.eslintPrettierArg, 'prettier,', '开启 Prettier 时的 withNuxt 实参');
    // Prettier 规则卡 → .prettierrc.json 的 JSON 字面量
    const prettierVars = ctxOf({
      lintTools: ['prettier'],
      prettierIndent: 'tab',
      prettierQuotes: 'double',
      prettierSemi: 'false',
      prettierPrintWidth: '120',
    }).templateVars;
    eq(prettierVars.prettierUseTabs, 'true', 'Tab 缩进 → useTabs');
    eq(prettierVars.prettierTabWidth, '2', 'Tab 缩进时 tabWidth 只作展示宽度');
    eq(prettierVars.prettierSingleQuote, 'false', '双引号');
    eq(prettierVars.prettierSemi, 'false', '不加分号');
    eq(prettierVars.prettierPrintWidth, '120', '行宽');
    const prettierTemplate = readFileSync(
      new URL('./templates/generated/.prettierrc.json', import.meta.url),
      'utf8',
    );
    const renderedPrettier = renderTemplate(prettierTemplate, prettierVars);
    eq(renderedPrettier.missing, [], 'prettier 模板占位符全部有声明');
    JSON.parse(renderedPrettier.text); // 替换结果必须是合法 JSON
  });

  g.check('B8 删除清单 = 引导器白名单 ∪ 过期生成文件，逐条枚举', async () => {
    const ctx = ctxOf({ ui: 'nuxt-ui', preprocessor: 'sass', atomic: 'tailwind' });
    hasAll(ctx.plan.deleteFiles, WIZARD_FILES, '删除清单应包含全部引导器文件');

    // 「过期生成文件」= 所有候选生成文件的并集 − 本次真正生成的。
    // 注意 stylelint.config.mjs 归 sass 与 less **共用**，
    // 所以选了 sass 时它应当被保留 —— 这类跨方案共用的文件最容易被写反。
    const allGenerated = new Set(
      OPTIONS.groups.flatMap((grp) => grp.options).flatMap((opt) => opt.files ?? []),
    );
    const shouldSurvive = new Set(ctx.plan.generatedFiles);
    const expectedStale = [...allGenerated].filter((rel) => !shouldSurvive.has(rel)).sort();
    eq(
      ctx.plan.deleteFiles.filter((rel) => allGenerated.has(rel)).sort(),
      expectedStale,
      '过期生成文件应恰好等于「所有候选生成文件 − 本次生成的」',
    );
    assert(ctx.plan.deleteFiles.includes('app/assets/styles/tokens.less'), 'less 的产物该被清掉');
    assert(ctx.plan.deleteFiles.includes('app/assets/styles/tokens.styl'), 'stylus 的产物该被清掉');
    assert(!ctx.plan.deleteFiles.includes('stylelint.config.mjs'), 'sass 与 less 共用 stylelint 配置，选了 sass 就该保留它');

    const wildcards = ctx.plan.deleteFiles.filter((rel) => /[*?]/.test(rel));
    eq(wildcards, [], '删除清单里不该有通配符');
    eq(ctx.plan.deleteFiles, [...new Set(ctx.plan.deleteFiles)].sort(), '删除清单应去重升序');
  });

  g.check('B9 allowBuilds：闭包里有安装脚本的包必须列全、取值明确', async () => {
    const plain = ctxOf({});
    const text = plain.sections['pnpm-workspace.yaml'].ALLOW_BUILDS;

    // 这三个是对一棵**装全 5224 个包**的树逐份读 package.json 扫出来的结果 ——
    // 整个闭包里带 preinstall/install/postinstall 的只有它们。少列任何一个，
    // pnpm 11（strictDepBuilds 默认真）都会以 ERR_PNPM_IGNORED_BUILDS 退出，
    // 整个安装走不到头，而那条错误原文完全不提「你该往哪写一行」。
    hasAll(text, [
      "'@parcel/watcher': false",
      'esbuild: false',
      'unrs-resolver: false',
    ], '恒定的允许清单');

    // 作用域包名以 @ 开头，YAML 里裸写会被解析器拒绝。判据锚在「行首缩进 + @ + 冒号」
    // 这个形态上 —— 不是随便找个 @ 子串（注释里就写着 @parcel/watcher）。
    eq(
      text.split('\n').filter((line) => /^\s+@[^\s:]+:/.test(line)),
      [],
      '作用域包名必须加引号（裸写会被 YAML 解析器拒绝）',
    );

    assert(!plain.plan.allowBuilds.includes('sharp'), '未选 image 时不该出现 sharp');
    const image = ctxOf({ modules: ['image'] });
    const imageText = image.sections['pnpm-workspace.yaml'].ALLOW_BUILDS;
    includes(imageText, 'sharp: true', '选了 image 应追加 sharp');

    // 两份来源（模板固定清单 + 选项追加）合并后必须去重升序 —— 顺序不稳，
    // 每次初始化的 diff 都在抖。判据用**带 sharp 的那份**：只查上面那份的话，
    // 固定清单本来就是有序的，把 sort() 删掉也照样绿（变异测试证实过）。
    const entries = imageText.split('\n').slice(1).map((line) => line.trim());
    eq(entries, [...new Set(entries)].sort(), 'allowBuilds 条目应去重升序');

    // 模板仓库自己的 pnpm-workspace.yaml 必须与这份基线**逐字**一致。
    // 不一致的两种典型后果：①「模板自己能装、初始化后装不上」；
    // ② 把 pnpm 在本仓库安装失败时自动追加的 `set this to true or false` 占位行提交上去 ——
    //    占位值不是布尔，下次安装照样报错，属于「提交了一个看起来像配置的报错」。
    eq(
      readSection(
        readFileSync(join(TEMPLATE_ROOT, 'pnpm-workspace.yaml'), 'utf8'),
        markerBegin('pnpm-workspace.yaml', 'ALLOW_BUILDS'),
        markerEnd('pnpm-workspace.yaml', 'ALLOW_BUILDS'),
      ),
      text,
      '模板自带的 allowBuilds 区间应与渲染基线逐字一致'
      + '（pnpm 在本仓库安装时若发现闭包里有没列出的包，会往这里追加 `set this to true or false` 占位行）',
    );
  });

  g.check('B10 安装命令：pnpm 用 add，npm 用 install --save，devDeps 分两次', async () => {
    const pnpm = installSteps({ lockfile: 'pnpm', deps: ['a'], devDeps: ['b'] });
    eq(pnpm.map((s) => s.args.join(' ')), ['add a', 'add -D b', 'install'], 'pnpm 命令');
    const npm = installSteps({ lockfile: 'npm', deps: ['a'], devDeps: ['b'] });
    eq(npm.map((s) => s.args.join(' ')), ['install --save a', 'install --save-dev b', 'install'], 'npm 命令');
    eq(installSteps({ lockfile: 'pnpm', deps: [], devDeps: [] }), [], '没有额外依赖时不该有命令');
    eq(installCommands({ lockfile: 'npm', deps: ['a'], devDeps: [] }), ['npm install --save a', 'npm install'], '可粘贴命令');
  });

  g.check('B10b 跨包管理器：认出 node_modules 归属、把 Link.matches 崩溃翻译成人话', async () => {
    // 变异对照：同一处标记换成另一种，识别结果必须跟着变，
    // 否则「检测到 pnpm」这条断言只是恒真式。
    const pnpmDir = ensureDir(join(RUN_DIR, 'b10b-pnpm-tree'));
    mkdirSync(join(pnpmDir, 'node_modules', '.pnpm'), { recursive: true });
    eq(engineInternals.nodeModulesOwner(pnpmDir), 'pnpm', '.pnpm 目录 → pnpm');

    const npmDir = ensureDir(join(RUN_DIR, 'b10b-npm-tree'));
    mkdirSync(join(npmDir, 'node_modules'), { recursive: true });
    writeText(npmDir, 'node_modules/.package-lock.json', '{}');
    eq(engineInternals.nodeModulesOwner(npmDir), 'npm', 'hidden lockfile → npm');

    const unknownDir = ensureDir(join(RUN_DIR, 'b10b-unknown-tree'));
    mkdirSync(join(unknownDir, 'node_modules'), { recursive: true });
    eq(engineInternals.nodeModulesOwner(unknownDir), null, '认不出来 → null');
    const absentDir = ensureDir(join(RUN_DIR, 'b10b-no-tree'));
    eq(engineInternals.nodeModulesOwner(absentDir), null, '没有 node_modules → null');

    eq(engineInternals.needsModulesSwitch('pnpm', 'npm'), true, 'pnpm 树上装 npm 必须挪开旧树');
    eq(engineInternals.needsModulesSwitch('npm', 'pnpm'), true, '反向切换同样要挪开');
    eq(engineInternals.needsModulesSwitch('npm', 'npm'), false, '同一管理器不动');
    eq(engineInternals.needsModulesSwitch(null, 'npm'), false, '认不出来时不擅自挪');

    const hint = engineInternals.foreignTreeHint("npm error Cannot read properties of null (reading 'matches')");
    assert(Array.isArray(hint) && hint.length >= 3, 'npm 的 Link.matches 崩溃必须被翻译成可操作提示');
    assert(hint.some((line) => line.includes('node_modules')), '提示里必须点名 node_modules');
    eq(engineInternals.foreignTreeHint('ERR_PNPM_IGNORED_BUILDS'), null, '别把别的错误也当成它');
    eq(engineInternals.foreignTreeHint(''), null, '空输出不误报');
  });

  g.check('B11 校验顺序：先断言形状，再归一化，再跑规则', async () => {
    // 形状非法必须抛错，而不是被默认值「洗白」
    const bad = [
      { ui: 'not-exist' },
      { ui: ['element-plus'] },
      { modules: 'pinia' },
      { modules: [123] },
      { unknownGroup: 'x' },
      null,
    ];
    for (const raw of bad) {
      let threw = false;
      try {
        assertShape(OPTIONS, raw);
      } catch {
        threw = true;
      }
      assert(threw, `非法输入应当被拒绝：${JSON.stringify(raw)}`);
    }
    // 归一化只补默认值，不碰非法值
    eq(normalizeSelection(OPTIONS, {}), DEFAULTS, '默认选择');
  });

  g.check('B12 describeSelection 可读且覆盖所有分组', async () => {
    const text = describeSelection(OPTIONS, DEFAULTS);
    for (const key of BY_KEY.keys()) includes(text, `${key}=`, `签名里的 ${key}`);
  });

  g.check('B13 候选的 config 段落顶层键互不重复（都拼进同一个 MODULE_OPTIONS 区间）', async () => {
    // 所有候选的 config 是**拼在一起**塞进 TEMPLATE:MODULE_OPTIONS 的：
    // 两个能同时选中的候选都写 `build: {...}` 时，拼出来就是对象字面量里的重复键，
    // TS 报错之前 JSON 也看不出来 —— 只有真的构建才会炸，而且只在「同时选了两个」时炸。
    // 矩阵只枚举 4 个单选组、多选取默认值，所以这条必须单独盯。
    //
    // 唯一的例外是**同一个单选组**里的互斥候选：arco 与 tdesign 都是 ui 组的 radios，
    // 一辈子不可能同时出现在一次选择里，各自写 `build:` 是安全的（tdesign 的 transpile
    // 是 dev 必需，见 B26）。判断依据是「能否同时被选中」，不是「键是否同名」——
    // 同一个**多选**组里两个候选写同一个键仍然会撞（它们可以一起勾）。
    const conflictsOf = (options) => {
      const byKey = new Map();
      for (const grp of options.groups) {
        for (const opt of grp.options) {
          if (!opt.config) continue;
          const match = /^\s*([A-Za-z_$][\w$]*)\s*:/.exec(opt.config);
          assert(match, `${opt.value} 的 config 不是「键: 值」的形式`);
          assert(/,\s*$/.test(opt.config), `${opt.value} 的 config 必须以逗号结尾（会被直接拼进对象字面量）`);
          const key = match[1];
          if (!byKey.has(key)) byKey.set(key, []);
          byKey.get(key).push({ key, group: grp.key, multiple: Boolean(grp.multiple), value: opt.value });
        }
      }
      const problems = [];
      for (const [key, entries] of byKey) {
        if (entries.length < 2) continue;
        const sameSingleGroup = entries.every((e) => e.group === entries[0].group && !e.multiple);
        if (!sameSingleGroup) {
          problems.push(`${key}（${entries.map((e) => `${e.group}/${e.value}`).join(' 与 ')}）`);
        }
      }
      return problems;
    };

    eq(conflictsOf(OPTIONS), [], '重复的顶层配置键');

    // 负向对照：ui 组现在确实有两份 `build:`（arco 与 tdesign），必须被判为「不冲突」——
    // 否则上一条等于「只要同名就放行」的假绿。
    const buildOwners = OPTIONS.groups
      .flatMap((grp) => grp.options.filter((opt) => /^\s*build\s*:/.test(opt.config ?? '')).map((opt) => `${grp.key}/${opt.value}`));
    assert(buildOwners.length >= 2, `ui 组应有多份 build: 配置（实际 ${buildOwners.join(',')}）`);
    assert(
      buildOwners.every((owner) => owner.startsWith('ui/')),
      `build: 只允许出现在 ui 这一个单选组里（实际 ${buildOwners.join(',')}）`,
    );

    // 变异对照一：把 arco 的 config 换成 `site:`（与 modules/seo 撞）—— 跨组必须报出来。
    const mutated = {
      ...OPTIONS,
      groups: OPTIONS.groups.map((grp) => ({
        ...grp,
        options: grp.options.map((opt) => (opt.value === 'arco'
          ? { ...opt, config: 'site: { url: \'https://example.com\' },' }
          : opt)),
      })),
    };
    assert(conflictsOf(mutated).length > 0, '变异：跨组重复键必须被这条断言抓到');

    // 变异对照二：把 ui 里的 build: 复制到一个**多选**组的候选上 —— 两者可以一起勾选，
    // 同样是真冲突。证明「同组豁免」不会把多选组的重复键一起放过。
    const crossMultiple = {
      ...OPTIONS,
      groups: OPTIONS.groups.map((grp) => (grp.key === 'modules'
        ? { ...grp, options: grp.options.map((opt, index) => (index === 0
          ? { ...opt, config: 'build: { transpile: [] },' }
          : opt)) }
        : grp)),
    };
    assert(conflictsOf(crossMultiple).length > 0, '变异：多选组与单选组撞同一个键必须被抓住');
  });

  g.check('B14 stylelint 配置 extends 的包必须是直接 devDependency', async () => {
    // `stylelint.config.mjs` 的 extends 里**恒有** `stylelint-config-standard`，
    // 预处理器为 Sass / Less 时再追加对应的生态配置。这些名字直接写在产物配置文件里，
    // 所以也必须出现在产物 package.json 的 devDependencies 里 ——
    // 依赖「某个 config 会把它带进来」在 pnpm 的隔离 node_modules 下不成立
    // （包在 .pnpm/<pkg>/node_modules 里，从产物根目录 require 不到）。
    // 曾经的缺口：只勾第三列 Stylelint、预处理器选「不使用」时，devDeps 只有 stylelint 本体，
    // `pnpm lint:style` 直接报 Could not find "stylelint-config-standard"。
    const template = readFileSync(
      new URL('./templates/generated/stylelint.config.mjs', import.meta.url),
      'utf8',
    );
    const extendsPkgs = (text) => [
      ...new Set([...text.matchAll(/'(stylelint-config-[a-z0-9-]+)'/g)].map((m) => m[1])),
    ];
    const uncovered = (devDeps, pkgs) => pkgs.filter((pkg) => !devDeps.includes(pkg));

    const cases = [];
    for (const preprocessor of ['none', 'sass', 'less', 'stylus']) {
      for (const lintTools of [[], ['stylelint']]) cases.push({ preprocessor, lintTools });
    }

    for (const raw of cases) {
      const label = `preprocessor=${raw.preprocessor} / lintTools=[${raw.lintTools.join(',')}]`;
      const ctx = ctxOf(raw);
      if (!ctx.plan.generatedFiles.includes('stylelint.config.mjs')) {
        // 没生成配置就不该装 stylelint（Stylus + 不勾 Stylelint 走这条）
        eq(ctx.plan.devDeps.filter((d) => d.startsWith('stylelint')), [], `${label}：不生成配置就别装 stylelint`);
        continue;
      }
      const { text, missing } = renderTemplate(template, ctx.templateVars);
      eq(missing, [], `${label}：模板占位符全部有声明`);
      assert(ctx.plan.devDeps.includes('stylelint'), `${label}：必须装 stylelint 本体`);
      eq(uncovered(ctx.plan.devDeps, extendsPkgs(text)), [], `${label}：extends 里的包都必须是直接 devDep`);
    }

    // 变异对照：把 stylelint 候选里的 stylelint-config-standard 摘掉，
    // 纯 CSS 那条必须报出来 —— 证明这条断言真的在比对 devDeps，而不是恒真。
    const mutated = {
      ...OPTIONS,
      groups: OPTIONS.groups.map((grp) => ({
        ...grp,
        options: grp.options.map((opt) => (opt.value === 'stylelint'
          ? { ...opt, devDeps: (opt.devDeps ?? []).filter((d) => d !== 'stylelint-config-standard') }
          : opt)),
      })),
    };
    const mutatedCtx = { plan: buildPlan(mutated, { selection: normalizeSelection(mutated, { preprocessor: 'none', lintTools: ['stylelint'] }) }) };
    const mutatedCovered = uncovered(mutatedCtx.plan.devDeps, ['stylelint-config-standard']);
    eq(mutatedCovered, ['stylelint-config-standard'], '变异：摘掉 devDep 后这条断言必须变红');
  });

  g.check('B15 产物里不留模板品牌：appName / 站点名 / 语言包 / 镜像名都是中性的', async () => {
    // 模板的名字出现在产物里是最难被发现的缺陷：不影响构建、不报错，
    // 只是用户的首页 h1、<title>、sitemap 和镜像标签上写着「Nuxt Shuttle」。
    // 这里覆盖四条产出路径（引擎渲染的区间、生成的文件、手写区、compose）。
    const ctx = ctxOf({ ui: 'none', modules: ['seo', 'i18n'], engineering: ['docker'] });
    const sections = ctx.sections['nuxt.config.ts'];
    assert(!/Nuxt Shuttle/.test(sections.RUNTIME ?? ''), 'RUNTIME 区间的 appName 不该是模板品牌');
    includes(sections.RUNTIME, '我的应用', 'RUNTIME 应给一个中性的默认站点名（用户拿到就改）');
    assert(!/Nuxt Shuttle/.test(sections.MODULE_OPTIONS ?? ''), 'seo 候选的 site.name 不该是模板品牌');

    // 生成的语言包：title 会直接出现在页面标题与分享卡片里
    for (const locale of ['zh', 'en']) {
      const pack = JSON.parse(readFileSync(join(TEMPLATE_ROOT, `scripts/templates/generated/i18n/locales/${locale}.json`), 'utf8'));
      assert(!/Nuxt Shuttle/.test(pack.app.title), `${locale}.json 的 app.title 不该是模板品牌`);
      assert(!/Shuttle/.test(pack.app.description), `${locale}.json 的描述不该提模板名`);
    }

    // compose 镜像标签：写死模板名会让用户的私有仓库里全是 nuxt-shuttle:local
    const compose = readFileSync(join(TEMPLATE_ROOT, 'scripts/templates/generated/compose.yaml'), 'utf8');
    assert(!/image:\s*nuxt-shuttle/.test(compose), 'compose 的镜像名不能带模板名');
    includes(compose, '目录名', '注释里应说明不写 image 时的默认命名规则（按目录名）');

    // 手写区的默认标题同理（初始化后逐字节留在用户仓库里）
    const config = readFileSync(join(TEMPLATE_ROOT, 'nuxt.config.ts'), 'utf8');
    assert(!/title: 'Nuxt Shuttle'/.test(config), 'nuxt.config.ts 手写区的默认标题不该是模板品牌');
    // 但向导页必须自己顶上去 —— 否则引导期的标签页变成「我的应用 · 初始化」那种混乱
    const setup = readFileSync(join(TEMPLATE_ROOT, 'app/pages/setup/index.vue'), 'utf8');
    assert(/useHead\(\{ title: 'Nuxt Shuttle/.test(setup), '选择页要用 useHead 声明自己的标题');
  });

  g.check('B16 候选声明的文件都有模板、样式槽位合法', async () => {
    // 这两类错误在别处都不会暴露：只在该候选**真的被勾选**时才炸。
    // 「声明了 files 却忘了建模板」会让 init 在 preflight 阶段失败；
    // 「槽位名写错」不会报错，只会落到 rank 99、样式顺序变得莫名其妙。
    // 而矩阵只枚举 4 个单选组，多选组的新候选它扫不到 —— 所以要有这一条。
    const audit = (options) => {
      const problems = [];
      for (const group of options.groups) {
        for (const item of group.options) {
          for (const file of item.files ?? []) {
            const rel = file.replace(/^\.\//, '');
            if (rel.startsWith('/') || rel.includes('..')) {
              problems.push(`${group.key}/${item.value}：${file} 不是仓库内相对路径`);
            } else if (!existsSync(join(TEMPLATE_ROOT, 'scripts/templates/generated', rel))) {
              problems.push(`${group.key}/${item.value}：缺模板 ${file}`);
            }
          }
          for (const entry of item.css ?? []) {
            if (!(entry.slot in SLOT_ORDER)) {
              problems.push(`${group.key}/${item.value}：${entry.path} 的槽位 ${entry.slot} 不在 SLOT_ORDER 里`);
            }
          }
        }
      }
      return problems;
    };

    eq(audit(OPTIONS), [], '候选声明与模板/槽位不匹配');

    // 变异对照：插一个没有模板的文件，审计必须点名它（否则这条就是装饰）
    const mutated = {
      ...OPTIONS,
      groups: OPTIONS.groups.map((grp) => (grp.key === 'ui'
        ? {
          ...grp,
          options: grp.options.map((opt, index) => (index === 0
            ? { ...opt, files: [...(opt.files ?? []), 'app/plugins/not-exist.ts'] }
            : opt)),
        }
        : grp)),
    };
    includes(audit(mutated).join('\n'), '缺模板 app/plugins/not-exist.ts', '变异：缺模板必须被点名');
  });

  g.check('B17 color-mode：暗色类名约定与 tokens 的暗色块必须一致', async () => {
    // 暗色有两条路径：跟随系统（tokens.* 的媒体查询）与显式选择（color-mode 挂的 .dark 类）。
    // 两条路径的令牌一旦不同，症状是「系统深色的用户看着正常，手动切深色的用户掉色」，
    // 只在特定人的机器上复现，所以必须逐条比对。
    const ctx = ctxOf({ modules: ['color-mode'] });
    includes(ctx.plan.modules, '@nuxtjs/color-mode', 'modules 数组');
    includes(ctx.plan.deps, '@nuxtjs/color-mode', '依赖清单');
    includes(ctx.plan.generatedFiles, 'app/assets/styles/dark.css', '生成 dark.css');

    const at = (p) => ctx.plan.cssEntries.indexOf(p);
    assert(at('~/assets/styles/dark.css') > at('~/assets/styles/tokens.css'), 'dark.css 必须排在 tokens 之后');

    // 四个变体都要给系统暗色块加 :not(.light) 守卫，并让原生控件跟着变深
    for (const variant of ['css', 'scss', 'less', 'styl']) {
      const text = readFileSync(join(TEMPLATE_ROOT, `scripts/templates/generated/app/assets/styles/tokens.${variant}`), 'utf8');
      includes(text, ':root:not(.light)', `tokens.${variant} 的暗色块要排除 .light`);
      includes(text, 'color-scheme: dark', `tokens.${variant} 要让原生控件跟着变深`);
    }

    const decls = (block) => Object.fromEntries(
      [...block.matchAll(/--([a-z0-9-]+)\s*:\s*([^;{}]+);/g)].map((m) => [m[1], m[2].trim()]),
    );
    const tokensCss = readFileSync(join(TEMPLATE_ROOT, 'scripts/templates/generated/app/assets/styles/tokens.css'), 'utf8');
    const media = tokensCss.match(/@media \(prefers-color-scheme: dark\) \{([\s\S]*?)\n\}/);
    assert(media, 'tokens.css 里应能找到系统暗色块');
    const darkCss = readFileSync(join(TEMPLATE_ROOT, 'scripts/templates/generated/app/assets/styles/dark.css'), 'utf8');
    const block = darkCss.match(/:root\.dark \{([\s\S]*?)\n\}/);
    assert(block, 'dark.css 里应能找到 :root.dark 块（选择器写成 .dark 会输给 tokens 的 :root）');

    const fromTokens = decls(media[1]);
    const fromDark = decls(block[1]);
    assert(Object.keys(fromTokens).length >= 8, 'tokens 的系统暗色块至少要覆盖 8 个语义色');
    eq(fromDark, fromTokens, 'dark.css 与 tokens 的暗色令牌必须逐条相同');

    // 变异对照：少一条声明必须被比对出来（证明比的是键值，不只是「两边都能解析」）
    const dropped = decls(block[1].replace(/\s*--bg:[^;]*;/, ''));
    assert(JSON.stringify(dropped) !== JSON.stringify(fromTokens), '变异：少一条声明必须被比对出来');
  });

  g.check('B18 主按钮的对比度达到 WCAG AA', async () => {
    // 白字配亮品牌绿是「看起来还行、实测 2.38:1」的典型：不报错、不崩，
    // 只是小字在亮绿上非常难读。按 WCAG 的相对亮度公式复核，而不是靠眼睛。
    const STYLE_DIR = join(TEMPLATE_ROOT, 'app/assets/styles');
    const tokens = readFileSync(join(STYLE_DIR, 'tokens.css'), 'utf8');
    const value = (name) => (tokens.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`)) ?? [])[1];
    const lum = (hex) => {
      const linear = (v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      const [r, g, b] = [1, 3, 5].map((i) => linear(parseInt(hex.slice(i, i + 2), 16) / 255));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };

    const onBrand = value('on-brand');
    const brand = value('brand-600');
    assert(onBrand && brand, 'tokens.css 必须有 --on-brand 与 --brand-600');
    assert(ratio(onBrand, brand) >= 4.5, `主按钮对比度不足：${onBrand} on ${brand} = ${ratio(onBrand, brand).toFixed(2)}`);

    const base = readFileSync(join(STYLE_DIR, 'base.css'), 'utf8');
    const primary = base.match(/button\[data-primary\] \{([\s\S]*?)\n\}/);
    assert(primary, 'base.css 里应有 button[data-primary] 规则');
    // 注释里可以解释「白字为什么不行」，所以比的是去掉注释后的声明
    const primaryDecl = primary[1].replace(/\/\*[\s\S]*?\*\//g, '');
    includes(primaryDecl, 'var(--on-brand)', '主按钮前景要用 --on-brand');
    assert(!/#fff\b|#ffffff/i.test(primaryDecl), '主按钮里不许再写白色字面值');

    // 变异对照：换回白色后必须掉到 AA 以下 —— 证明这条断言真的在算，而不是恒真
    assert(ratio('#ffffff', brand) < 4.5, '变异：白字必须被判为不达标');

    // 三个预处理器变体也要有这个令牌，否则换预处理器就掉回默认文字色
    for (const variant of ['scss', 'less', 'styl']) {
      const text = readFileSync(join(TEMPLATE_ROOT, `scripts/templates/generated/app/assets/styles/tokens.${variant}`), 'utf8');
      includes(text, '--on-brand', `tokens.${variant} 缺少 --on-brand`);
    }
  });

  g.check('B19 UnoCSS 的品牌色引用 tokens，不再抄一份色值', async () => {
    // 品牌色原来在 uno.config.ts 里又抄了一遍十六进制：tokens.css 改配色时漏掉这里，
    // 同一页上 `bg-brand-500` 与 `var(--brand-500)` 就会是两种绿，而且不报错。
    // Nuxt UI 那条路径（ui-nuxt.css）早就这么接了：--color-brand-500: var(--brand-500)。
    const uno = readFileSync(join(TEMPLATE_ROOT, 'scripts/templates/generated/uno.config.ts'), 'utf8');
    const block = uno.match(/brand:\s*\{([\s\S]*?)\n\s*\},/);
    assert(block, 'uno.config.ts 里应有 brand 色阶');
    const pairs = [...block[1].matchAll(/(\w+):\s*'([^']+)'/g)].map((m) => [m[1], m[2]]);
    assert(pairs.length >= 4, `brand 色阶的条目太少：${pairs.length}`);

    const tokens = readFileSync(join(TEMPLATE_ROOT, 'app/assets/styles/tokens.css'), 'utf8');
    const bad = [];
    for (const [key, value] of pairs) {
      if (value !== `var(--brand-${key})`) bad.push(`${key} 指向 ${value}`);
      if (!new RegExp(`--brand-${key}:\\s*#`).test(tokens)) bad.push(`tokens.css 里没有 --brand-${key}`);
    }
    eq(bad, [], '品牌色必须是 var(--brand-*) 且变量真的定义在 tokens.css');
    assert(!/#[0-9a-fA-F]{3,8}/.test(block[1]), '这里不许再出现十六进制色值（就成了第二个事实来源）');

    // 变异对照：把其中一条换回字面值，上面的比对必须失配
    const mutant = block[1].replace("'var(--brand-500)'", "'#00dc82'");
    const mutantPairs = [...mutant.matchAll(/(\w+):\s*'([^']+)'/g)].map((m) => [m[1], m[2]]);
    const mutantBad = mutantPairs.filter(([key, value]) => value !== `var(--brand-${key})`);
    eq(mutantBad.length, 1, '变异：换回十六进制后应恰好有一条不达标');
  });

  g.check('B20 设备检测候选：模块名对齐，且 SSG 下只提示不阻断', async () => {
    // 多选组的新候选矩阵扫不到（MATRIX_GROUPS 只枚举 4 个单选组），必须在这里按选择构造。
    const device = BY_KEY.get('modules').options.find((o) => o.value === 'device');
    assert(device, 'modules 组应有 device 候选');
    // 包名与模块名必须一致：@nuxtjs/device 的模块入口就是包本身，
    // 写成 '@nuxt/device' 这类想当然的名字要到 pnpm dev 才报 NUXT_B8017。
    eq(device.deps, ['@nuxtjs/device'], 'device 的 deps');
    eq(device.modules, ['@nuxtjs/device'], 'device 的 modules');
    eq(device.files, [], 'device 不需要生成文件');
    eq(device.css, [], 'device 不引入样式（没有 css 槽可落）');

    // lintTools 置空：本用例只看 device 自己（默认勾选 ESLint 会额外带入 @nuxt/eslint）。
    const plan = ctxOf({ modules: ['device'], lintTools: [] }).plan;
    eq(plan.modules, ['@nuxtjs/device'], '选中后模块进入 modules 数组');
    assert(plan.deps.includes('@nuxtjs/device'), '选中后包进入依赖清单');

    const hitIds = (options, raw) =>
      validateSelection(options, normalizeSelection(options, raw), { allowExperimental: false })
        .map((item) => item.rule);
    eq(hitIds(OPTIONS, { modules: ['device'], render: 'ssr' }).filter((id) => id.startsWith('device')), [], 'SSR 下不该有 device 相关提示');
    assert(hitIds(OPTIONS, { modules: ['device'], render: 'ssg' }).includes('device-x-ssg'), 'SSG 下必须提示首屏 UA 问题');

    // 级别必须是 warn：写 block 会让 SSG 下整个「设备检测」选项被置灰，
    // 而它其实可用（<ClientOnly> 就是出路），阻断等于把一条有解法的路封死。
    const rule = OPTIONS.rules.find((r) => r.id === 'device-x-ssg');
    eq(rule.level, 'warn', 'device-x-ssg 的级别');
    includes(rule.message, 'ClientOnly', '提示里要给出可操作的出路');

    // 变异对照：把规则的 render 改成 spa，SSG 就不再命中 —— 证明这条断言真的在看选择。
    const mutated = {
      ...OPTIONS,
      rules: OPTIONS.rules.map((r) => (r.id === 'device-x-ssg' ? { ...r, when: { ...r.when, render: 'spa' } } : r)),
    };
    eq(hitIds(mutated, { modules: ['device'], render: 'ssg' }).filter((id) => id === 'device-x-ssg'), [], '变异：规则不再匹配 ssg 时应失配');
  });

  g.check('B21 依赖闭包里的构建脚本已获许可（否则 install 阶段会被 pnpm 拦住）', async () => {
    // pnpm 11+ 的 strictDepBuilds：闭包里只要有一个带 pre/postinstall 的包没出现在
    // allowBuilds 里，`pnpm add` 就以 ERR_PNPM_IGNORED_BUILDS 退出，初始化停在 install。
    // 受影响的这两个都是**一级选项**（不是实验性），必须开箱可用。
    //
    // 两条链是实测出来的（空目录里 `pnpm add` 读报错原文），不是猜的：
    //   ant-design-vue → @simonwep/pickr → core-js（脚本只打印赞助信息，pnpm 不区分用途）
    //   @nuxt/ui       → reka-ui → vaul-vue → @vueuse/core@10 → vue-demi（脚本负责 Vue 版本切换）
    // 复核方式：`pnpm add <候选依赖>` 看那句 `Ignored build scripts:`，或装完后 `pnpm ignored-builds`。
    for (const [value, pkg] of [
      ['ant-design-vue', 'core-js'],
      ['nuxt-ui', 'vue-demi'],
    ]) {
      const item = BY_KEY.get('ui').options.find((o) => o.value === value);
      assert(item, `ui 组应有 ${value} 候选`);
      includes(item.allowBuilds ?? [], pkg, `${value} 的 allowBuilds 要含 ${pkg}`);
      // 候选上写了还不够：allowBuilds 要真的汇总进计划，才会被写进 pnpm-workspace.yaml。
      includes(ctxOf({ ui: value }).plan.allowBuilds, pkg, `${value} 的 ${pkg} 要进 plan.allowBuilds`);
    }

    // 变异对照：把 ui 组所有候选的 allowBuilds 清空，计划里就不该再有它们 ——
    // 同时钉住「allowBuilds 只能来自候选声明」，别处偷偷塞进来的不算数。
    const stripped = {
      ...OPTIONS,
      groups: OPTIONS.groups.map((g) => (g.key === 'ui'
        ? { ...g, options: g.options.map((o) => ({ ...o, allowBuilds: [] })) }
        : g)),
    };
    eq(
      buildPlan(stripped, { selection: normalizeSelection(stripped, { ui: 'nuxt-ui' }) }).allowBuilds,
      [],
      '变异：清空候选声明后 plan.allowBuilds 应为空',
    );
  });

  g.check('B22 勾了 ESLint 就真的能跑：模块注册 + 不扫引擎目录', async () => {
    // 两处缺口都会让产物 `pnpm lint` 直接失败，而且都不报「配置错」，报的是别的东西：
    //   ① eslint.config.mjs 第一行读 `.nuxt/eslint.config.mjs` —— 那文件是 @nuxt/eslint
    //      模块在 prepare 时生成的。只装包、不把模块写进 nuxt.config 的 modules，
    //      它就永远不会出现，`eslint .` 报 ERR_MODULE_NOT_FOUND；
    //   ② `eslint .` 会把保留下来的 scripts/ 与 shared/ 一起扫，其中
    //      scripts/templates/generated/stylelint.config.mjs 带 {{占位符}}、shared/wizard/types.ts
    //      在默认解析器下也不合法 —— 一屏 Parsing error 会把真正的应用代码问题埋掉。
    const eslintTool = BY_KEY.get('lintTools').options.find((o) => o.value === 'eslint');
    assert(eslintTool, 'lintTools 组应有 eslint 候选');
    includes(eslintTool.modules ?? [], '@nuxt/eslint', 'eslint 工具要把 @nuxt/eslint 注册为模块');
    includes(ctxOf({ lintTools: ['eslint'] }).plan.modules, '@nuxt/eslint', '模块要汇总进 plan.modules');
    // 变异：不勾 ESLint 时不该有这个模块 —— 证明它来自选择而不是模板里的固定值。
    assert(
      !ctxOf({ lintTools: ['prettier'] }).plan.modules.includes('@nuxt/eslint'),
      '变异：没勾 ESLint 却出现了 @nuxt/eslint',
    );

    const template = readFileSync(join(TEMPLATE_ROOT, 'scripts/templates/generated/eslint.config.mjs'), 'utf8');
    // 逐条比对而不是整串匹配：清单变长时（或想追加一项时）不用重写断言，
    // 也不会顺手把判据放宽成 includes('scripts')。
    for (const entry of ['scripts/**', 'shared/**']) {
      assert(template.includes(`'${entry}'`), `eslint 模板的 ignores 要含 ${entry}`);
    }

    // 走一遍真引擎：产物里的 nuxt.config.ts 必须真的带着这个模块。
    const dir = freshRepo('b22');
    const { code, out } = await initRepo(dir, { ui: 'element-plus', lintTools: ['eslint'], engineering: [] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    includes(readText(dir, 'nuxt.config.ts'), "'@nuxt/eslint'", '产物 nuxt.config.ts 的 modules 里要有 @nuxt/eslint');
    includes(readText(dir, 'eslint.config.mjs'), 'ignores:', '产物 eslint.config.mjs 要带 ignores');
  });

  g.check('B23 stylelint 的缩进规则用 @stylistic，且模板目录不会把 lint 带崩', async () => {
    // 这一条覆盖的是「functionality 看起来有、跑起来必红」的四连击（2026-12-03 实测）：
    //   ① 核心 `indentation` 规则自 stylelint 16 起已移除 —— 产物每个样式文件报一条
    //      `Unknown rule indentation`，`lint:style` 无条件退 1；
    //   ② 插件按语法分命名空间：Sass / Less 的生态配置给整个配置指定 customSyntax，
    //      这时必须用 `@stylistic/scss/indentation` / `@stylistic/less/indentation`，
    //      写不带命名空间的那个名字会得到「does not read a stylesheet parsed with this syntax」；
    //   ③ glob 会命中保留的 `scripts/templates/**`，那里有**未渲染**的 stylelint 配置模板，
    //      stylelint 给每个命中项向上找配置时会加载它，抛 `SyntaxError: Unexpected token '{'`；
    //   ④ 修 ③ 时若在全局重开 `at-rule-no-unknown`，Sass 里的 `@each` 会被判成未知 at-rule。
    // 四条都只在真产物里显形，矩阵与 A 组锚点都扫不到。
    const template = readFileSync(
      join(TEMPLATE_ROOT, 'scripts/templates/generated/stylelint.config.mjs'),
      'utf8',
    );

    /**
     * 返回问题清单：空数组才算这条配置能跑。
     *
     * 判据刻意**不看选项开关**，而是看「产物里真实的样式入口」+「那个文件的模板内容」：
     * 开关与产物之间隔着 plan，按开关分叉就是 2026-12-03 实测的那个 bug ——
     * `ui=nuxt-ui` 自带一份 `tailwind.css`（有 `@theme` 与裸包名 `@import`），
     * `ui-nuxt.css` 更是纯 `@theme`，而放行块当时只按 `atomic=tailwind` 生成，
     * 于是「Nuxt UI + 不选原子化」的产物 `lint:style` 三处报错退 1。
     * 现在改成扫模板：凡是入口模板里写了 `@theme`，就必须出现在 overrides.files 里。
     * 以后再加自带 `@theme` 的入口（新组件库、新样式方案），这条会自动要账。
     */
    const audit = (text, devDeps, { preprocessor = 'none', plan } = {}) => {
      const problems = [];
      if (!/plugins: \['@stylistic\/stylelint-plugin'\]/.test(text)) problems.push('缺 plugins 声明');
      if (!devDeps.includes('@stylistic/stylelint-plugin')) problems.push('devDeps 缺 @stylistic/stylelint-plugin');

      const ns = preprocessor === 'sass' ? 'scss' : preprocessor === 'less' ? 'less' : '';
      const rule = ns ? `'@stylistic/${ns}/indentation'` : "'@stylistic/indentation'";
      if (!text.includes(`${rule}: 2,`)) problems.push(`缺缩进规则 ${rule}（默认 2 空格）`);
      if (/^\s*indentation:/m.test(text)) problems.push('出现了 stylelint 16 已移除的核心 indentation 规则');

      if (!text.includes("'scripts/**'")) problems.push('ignoreFiles 没排除 scripts/（模板目录会被一起扫）');

      const themed = (plan?.cssEntries ?? []).filter((entry) => {
        // `~/assets/...` 是写进 nuxt.config.ts 的别名；模板在生成区里对应 `app/assets/...`。
        // `virtual:uno.css` 这类非文件入口自然落空，existsSync 会挡住。
        const file = join(TEMPLATE_ROOT, 'scripts/templates/generated/app', entry.replace(/^~\//, ''));
        return existsSync(file) && /\n\s*@theme\b/.test(readFileSync(file, 'utf8'));
      });
      const hasOverrides = /^\s*overrides: \[/m.test(text);
      if (themed.length && !hasOverrides) {
        problems.push(`产物有带 @theme 的入口（${themed.join(', ')}）却没有 overrides 块`);
      }
      if (!themed.length && hasOverrides) {
        problems.push('没有带 @theme 的入口却写了 overrides（会白白放宽别人的规则）');
      }
      if (themed.length) {
        // 为什么必须是**文件级 overrides**：全局重开会把生态配置的放行清单一起丢掉。
        const key = preprocessor === 'sass' ? 'scss/at-rule-no-unknown' : 'at-rule-no-unknown';
        if (!text.includes(`'${key}': null`)) problems.push(`@theme 覆盖块应关掉 ${key}`);
        if (!text.includes("'import-notation': null")) problems.push('@theme 覆盖块应关掉 import-notation');
        for (const entry of themed) {
          const name = entry.split('/').pop();
          if (!text.includes(`'**/assets/styles/${name}'`)) problems.push(`${name} 没被写进 overrides.files`);
        }
      }
      return problems;
    };

    for (const preprocessor of ['none', 'sass', 'less']) {
      for (const atomic of ['none', 'tailwind']) {
        // ui 也要枚举：Nuxt UI 自带 tailwind 入口，是「按 atomic 分叉」漏掉的那一半。
        for (const ui of ['none', 'nuxt-ui']) {
          const label = `ui=${ui} / preprocessor=${preprocessor} / atomic=${atomic}`;
          const ctx = ctxOf({ ui, preprocessor, atomic, lintTools: ['stylelint'] });
          const { text, missing } = renderTemplate(template, ctx.templateVars);
          eq(missing, [], `${label}：模板占位符全部有声明`);
          eq(audit(text, ctx.plan.devDeps, { preprocessor, plan: ctx.plan }), [], `${label}：配置应可跑`);

          // 脚本必须显式 --config：否则 stylelint 会给每个命中文件向上找配置，
          // 走进 scripts/templates/ 就撞上未渲染的模板（ignoreFiles 挡不住，解析发生在过滤之前）。
          const scripts = ctx.sections['package.json'].SCRIPTS;
          for (const name of ['lint:style', 'lint:style:fix']) {
            const line = scripts.split('\n').find((row) => row.includes(`"${name}":`));
            assert(Boolean(line), `${label}：应有 ${name} 脚本`);
            includes(line, '--config stylelint.config.mjs', `${label}：${name} 必须显式 --config`);
          }
        }
      }
    }

    // 变异对照一：把三个候选的 @stylistic 插件摘掉 → 审计必须报出来（证明在比 devDeps）。
    const stripped = {
      ...OPTIONS,
      groups: OPTIONS.groups.map((grp) => ({
        ...grp,
        // 三个候选都会生成 stylelint.config.mjs（sass / less 自带、第三列开关单独勾），
        // 所以变异要把三处一起摘掉，只摘一处会被另一处补齐而看不出效果。
        options: grp.options.map((opt) => (['sass', 'less', 'stylelint'].includes(opt.value)
          ? { ...opt, devDeps: (opt.devDeps ?? []).filter((d) => d !== '@stylistic/stylelint-plugin') }
          : opt)),
      })),
    };
    const strippedCtx = {
      plan: buildPlan(stripped, { selection: normalizeSelection(stripped, { preprocessor: 'less', lintTools: ['stylelint'] }) }),
    };
    const strippedRendered = renderTemplate(template, buildTemplateVars(
      normalizeSelection(stripped, { preprocessor: 'less', lintTools: ['stylelint'] }),
      strippedCtx.plan,
    ));
    assert(
      audit(strippedRendered.text, strippedCtx.plan.devDeps, { preprocessor: 'less', plan: strippedCtx.plan }).length > 0,
      '变异：摘掉插件后审计必须报红',
    );

    // 变异对照二：把规则名换回已被移除的核心名 → 审计必须报出来。
    const reverted = template.replace('{{stylelintIndentRule}}', 'indentation: 2,');
    const revertedCtx = ctxOf({ preprocessor: 'none', lintTools: ['stylelint'] });
    assert(
      audit(renderTemplate(reverted, revertedCtx.templateVars).text, revertedCtx.plan.devDeps, { plan: revertedCtx.plan })
        .some((p) => p.includes('已移除')),
      '变异：把规则名换回 indentation 后必须报红',
    );

    // 变异对照三：把放行块清空 —— 复现「按 atomic 分叉」的旧行为。
    // Nuxt UI 那条选择（atomic=none）在旧实现下正好渲染出空串，这里必须报红。
    const nuxtUiCtx = ctxOf({ ui: 'nuxt-ui', preprocessor: 'none', atomic: 'none', lintTools: ['stylelint'] });
    const noOverride = renderTemplate(template, { ...nuxtUiCtx.templateVars, stylelintOverrides: '' });
    assert(
      audit(noOverride.text, nuxtUiCtx.plan.devDeps, { plan: nuxtUiCtx.plan })
        .some((p) => p.includes('却没有 overrides 块')),
      '变异：Nuxt UI 产物丢掉 overrides 后审计必须报红（证明判据不是只看 atomic）',
    );

    // 变异对照四：把 ui-nuxt.css 从 files 清单里摘掉 → 必须报红（漏一个文件就等于没覆盖）。
    const droppedFile = renderTemplate(template, {
      ...nuxtUiCtx.templateVars,
      stylelintOverrides: nuxtUiCtx.templateVars.stylelintOverrides
        .replace(", '**/assets/styles/ui-nuxt.css'", ''),
    });
    assert(
      audit(droppedFile.text, nuxtUiCtx.plan.devDeps, { plan: nuxtUiCtx.plan })
        .some((p) => p.includes('ui-nuxt.css 没被写进')),
      '变异：overrides.files 漏掉 ui-nuxt.css 后审计必须报红',
    );

    // 变异对照五：没有 @theme 入口却写了 overrides → 也要报红（否则会退化成「有块就放行」）。
    const plainCtx = ctxOf({ preprocessor: 'none', atomic: 'none', lintTools: ['stylelint'] });
    const strayOverride = renderTemplate(template, {
      ...plainCtx.templateVars,
      stylelintOverrides: nuxtUiCtx.templateVars.stylelintOverrides,
    });
    assert(
      audit(strayOverride.text, plainCtx.plan.devDeps, { plan: plainCtx.plan })
        .some((p) => p.includes('白白放宽')),
      '变异：无 @theme 入口却写 overrides 必须报红',
    );

    // 真引擎跑一遍：产物 package.json 与配置文件都得带上上面这些。
    const dir = freshRepo('b23');
    const { code, out } = await initRepo(dir, { ui: 'none', preprocessor: 'less', atomic: 'tailwind', lintTools: ['stylelint'] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    includes(readText(dir, 'package.json'), '--config stylelint.config.mjs', '产物 lint:style 要带 --config');
    includes(readText(dir, 'stylelint.config.mjs'), "'@stylistic/less/indentation': 2", '产物配置要用 less 命名空间的缩进规则');

    // Nuxt UI 自带 tailwind 入口：真产物必须把两份文件都覆盖上（不是只看 atomic）。
    const uiDir = freshRepo('b23-nuxt-ui');
    const uiRun = await initRepo(uiDir, { ui: 'nuxt-ui', preprocessor: 'none', atomic: 'none', lintTools: ['stylelint'] });
    eq(uiRun.code, 0, `Nuxt UI 组初始化退出码（${uiRun.out.text('error')}）`);
    const uiConfig = readText(uiDir, 'stylelint.config.mjs');
    includes(uiConfig, "'**/assets/styles/tailwind.css'", 'Nuxt UI 产物的 overrides 要覆盖 tailwind.css');
    includes(uiConfig, "'**/assets/styles/ui-nuxt.css'", 'Nuxt UI 产物的 overrides 要覆盖 ui-nuxt.css');
  });

  g.check('B24 安全响应头候选：removeLoggers 用对象形态（Vite 8 下 true 是空转），SSG 只提示不阻断', async () => {
    // 多选组的新候选矩阵扫不到（MATRIX_GROUPS 只枚举 4 个单选组），只能按选择构造（同 B20）。
    const security = BY_KEY.get('modules').options.find((o) => o.value === 'security');
    assert(security, 'modules 组应有 security 候选');
    // 包名即模块名：nuxt-security 的模块入口就是包本身。
    eq(security.deps, ['nuxt-security'], 'security 的 deps');
    eq(security.modules, ['nuxt-security'], 'security 的 modules');
    eq(security.files, [], 'security 不需要生成文件');
    eq(security.css, [], 'security 不引入样式（没有 css 槽可落）');
    // 这一行 config 是有来历的，不是「顺手多配了一点」：
    //   removeLoggers 的默认值 true 走 `vite.esbuild.drop`，而 Vite 8 的默认压缩器是 oxc ——
    //   两者同时存在时 oxc 生效、esbuild 被忽略（构建日志那句 "Both esbuild and oxc options
    //   were set" 就是它）。实测：默认配置下 console.log 原样留在 .output/public 的 chunk 里，
    //   也就是说 README 原先承诺的「生产构建丢弃 console/debugger」是空转的。
    //   传对象则换成 unplugin-remove 走**转译期**删除（插件 apply: 'build'，dev 不受影响）：
    //   实测 console.log 与 debugger 消失、console.error 保留。
    // 代价是 MODULE_OPTIONS 里多一个顶层键 `security` —— 键名唯一性由 B13 把关，别再往上加。
    assert(security.config, 'security 必须带 config 段（removeLoggers 要换成对象形态）');
    includes(security.config, 'security: {', 'config 段的顶层键是 security');
    includes(security.config, 'removeLoggers: { consoleType:', 'removeLoggers 必须是对象形态');
    assert(!/removeLoggers:\s*true/.test(security.config), 'removeLoggers: true 在 Vite 8 下空转，不许写回去');
    // 变异对照②：把对象形态写回 true 必须被上面那条拦住（防有人「简化」成默认值）。

    const plan = ctxOf({ modules: ['security'], lintTools: [] }).plan;
    eq(plan.modules, ['nuxt-security'], '选中后模块进入 modules 数组');
    assert(plan.deps.includes('nuxt-security'), '选中后包进入依赖清单');

    const hitIds = (options, raw) =>
      validateSelection(options, normalizeSelection(options, raw), { allowExperimental: false })
        .map((item) => item.rule);
    eq(
      hitIds(OPTIONS, { modules: ['security'], render: 'ssr' }).filter((id) => id.startsWith('security')),
      [],
      'SSR 下不该有 security 相关提示（它正是为服务端设计的）',
    );
    assert(
      hitIds(OPTIONS, { modules: ['security'], render: 'ssg' }).includes('security-x-ssg'),
      'SSG 下必须提示响应头不会生效',
    );

    // 级别必须是 warn 而不是 block：SSR / SPA 下它完全可用，SSG 产物里也还有一条 meta CSP
    // 兜着（脚本哈希版）。写成 block 会把整个安全模块从 SSG 的可选集里摘掉，
    // 等于劝人在最需要安全头的场景里别要安全头。
    const rule = OPTIONS.rules.find((r) => r.id === 'security-x-ssg');
    eq(rule.level, 'warn', 'security-x-ssg 的级别');
    includes(rule.message, '出路：', '提示里要给出可操作的出路');
    includes(rule.message, 'add_header', '出路要落到「在托管方 / nginx 配响应头」这种能照做的动作上');
    includes(rule.message, 'HSTS', '提示要点名具体哪些头会消失，不能只说「有些头」');

    // 变异对照：把 when.render 改成 spa，SSG 就不再命中 —— 证明这条断言真的在看选择。
    const mutated = {
      ...OPTIONS,
      rules: OPTIONS.rules.map((r) => (r.id === 'security-x-ssg' ? { ...r, when: { ...r.when, render: 'spa' } } : r)),
    };
    eq(
      hitIds(mutated, { modules: ['security'], render: 'ssg' }).filter((id) => id === 'security-x-ssg'),
      [],
      '变异：规则不再匹配 ssg 时应失配',
    );

    // 走一遍真引擎：只写 deps 不写 modules 是 B22 踩过的同一类坑（装了但没注册），
    // 而「模块没注册」在产物里的症状是「安全头一条都没有」，不报错，最难查。
    const dir = freshRepo('b24');
    const { code, out } = await initRepo(dir, { ui: 'none', modules: ['security'], lintTools: [], engineering: [] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    includes(readText(dir, 'nuxt.config.ts'), "'nuxt-security'", '产物 nuxt.config.ts 的 modules 里要有 nuxt-security');
    // `--skip-install` 不会往 package.json 写 deps（既有语义），所以这里不比对依赖清单，
    // 只认 nuxt.config.ts 里那段真实落盘的内容：modules 区间只有这一个模块，
    // 而 MODULE_OPTIONS 区间里必须有那一行 removeLoggers（否则产物回到「console 留在生产包里」）。
    const productConfig = readText(dir, 'nuxt.config.ts');
    eq(
      productConfig.match(/modules: \[([^\]]*)\]/)?.[1].trim(),
      "'nuxt-security'",
      'modules 区间只该有这一个模块（不夹带别的配置）',
    );
    const moduleOptions = productConfig.match(
      /\/\/ >>> TEMPLATE:MODULE_OPTIONS\n([\s\S]*?)\n\s*\/\/ <<< TEMPLATE:MODULE_OPTIONS/,
    )?.[1] ?? '';
    includes(moduleOptions, 'removeLoggers: { consoleType:', '产物 MODULE_OPTIONS 里必须落盘 removeLoggers 的对象形态');
    // 变异对照②：把落盘内容里的对象形态改回 true，上面的判定必须报红 ——
    // 防有人把候选「简化」回默认值后又悄悄回到空转状态。
    const mutatedOptions = moduleOptions.replace("removeLoggers: { consoleType: ['log'] }", 'removeLoggers: true');
    let mutationRed = false;
    try {
      includes(mutatedOptions, 'removeLoggers: { consoleType:', '变异：退回默认值');
    } catch {
      mutationRed = true;
    }
    assert(mutationRed, '变异：落盘内容退回 removeLoggers: true 时断言必须报红');
  });

  g.check('B25 Prettier 的忽略清单：引擎目录、生成物、marker 文件都不能被格式化', async () => {
    // 三处都是真产物里实测撞出来的，而且都不报「配置错」：
    //   ① 产物保留 scripts/ 与 shared/，其中 scripts/templates/generated/.prettierrc.json 是
    //      **未渲染**的模板（`"semi": {{prettierSemi}},`）。Prettier 扫到它是 JSON 解析错误，
    //      整条 `pnpm format` 以退 2 结束 —— 连「哪些文件没格式化」都打印不出来；
    //   ② `nuxt.config.ts` 的 marker 区间由引擎按固定形态渲染。printWidth=80 时 Prettier 会把
    //      `css: [...]` 拆成多行，之后 `pnpm run check`（`init --check`）报 TEMPLATE:CSS 等
    //      三处「区间内容与快照不一致」—— 纯格式化引起的假漂移，没有任何人改坏文件；
    //   ③ `.nuxt` / `.output` / `template.config.json` 是机器产物，更不该被格式化；
    //   ④ 两份引擎渲染的 lint 配置（eslint / stylelint）的布局是 printWidth 的函数：
    //      `extends` 数组折几行、规则里的对象数组是否展开，80 / 100 / 120 三种取值下是三种
    //      规范形态，不可能同时等于 Prettier 的输出 —— 不排除就「新产物第一次 pnpm format 就变脏」。
    const prettier = BY_KEY.get('lintTools').options.find((o) => o.value === 'prettier');
    assert(prettier, 'lintTools 组应有 prettier 候选');
    includes(prettier.files ?? [], '.prettierignore', 'prettier 候选要带上 .prettierignore');

    const template = readFileSync(join(TEMPLATE_ROOT, 'scripts/templates/generated/.prettierignore'), 'utf8');
    /** 返回问题清单：空数组才算这份忽略清单站得住。 */
    const audit = (text) => {
      const rows = text.split('\n').map((row) => row.trim());
      const problems = [];
      for (const entry of [
        '.nuxt',
        '.output',
        'scripts/**',
        'shared/**',
        'nuxt.config.ts',
        'template.config.json',
        'eslint.config.mjs',
        'stylelint.config.mjs',
      ]) {
        if (!rows.includes(entry)) problems.push(`缺忽略项 ${entry}`);
      }
      return problems;
    };
    eq(audit(template), [], '.prettierignore 应覆盖引擎目录 / 生成物 / marker 文件 / 引擎渲染的 lint 配置');

    // 变异对照：摘掉 scripts/** → 审计必须报红（证明它真的在逐条比，而不是恒返回空）
    assert(
      audit(template.replace(/^scripts\/\*\*$/m, '')).length > 0,
      '变异：摘掉 scripts/** 后审计必须报红',
    );
    // 第二处变异：摘掉引擎渲染的 lint 配置那两行 → 同样必须报红。
    assert(
      audit(template.replace(/^eslint\.config\.mjs$/m, '')).length > 0,
      '变异：摘掉 eslint.config.mjs 后审计必须报红',
    );

    // 真引擎：产物根目录要真的多出这份文件（它是原样复制的模板）。
    const dir = freshRepo('b25');
    const { code, out } = await initRepo(dir, { ui: 'none', lintTools: ['prettier'], engineering: [] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    eq(audit(readText(dir, '.prettierignore')), [], '产物里的 .prettierignore 要带着这些忽略项');

    // 反向：没勾 Prettier 就不该凭空多这个文件（它只属于 prettier 候选）。
    const plain = freshRepo('b25b');
    const plainRun = await initRepo(plain, { ui: 'none', lintTools: [], engineering: [] });
    eq(plainRun.code, 0, `初始化退出码（${plainRun.out.text('error')}）`);
    assert(!existsSync(join(plain, '.prettierignore')), '没勾 Prettier 却生成了 .prettierignore');
  });

  g.check('B26 TDesign 候选：样式必须取 dist 全量入口，暗色不会跟着 Color Mode 走', async () => {
    // 无官方 Nuxt 模块的组件库（arco 同款姿势：插件全局注册 + 一个样式入口），
    // 但 tdesign 有两个实测出来的坑：
    //   ① 包里确实有 `es/style/index.css`，名字看着正是「组件样式入口」，实际只有 --td-* 变量
    //      与滚动条基类（19 KB），一个 `.t-button` 都没有；真正带组件样式的是 `dist/tdesign.css`
    //      （519 KB）。抄文档的 es 入口 = 组件全裸，而且不报任何错。
    //   ② 它的暗色由 `:root[theme-mode='dark']` 驱动（dist/tdesign.css 第 185 行起），
    //      而 Color Mode 只挂 `.dark` 类 → 同选时一半界面变深、组件仍是亮的。
    const tdesign = BY_KEY.get('ui').options.find((o) => o.value === 'tdesign');
    assert(tdesign, 'ui 组应有 tdesign 候选');
    eq(tdesign.deps, ['tdesign-vue-next'], 'tdesign 的 deps');
    eq(tdesign.modules, [], 'tdesign 没有官方 Nuxt 模块，不该写进 modules');
    eq(tdesign.files, ['app/plugins/tdesign.ts'], 'tdesign 需要插件文件做全局注册');
    eq(tdesign.css.map((c) => c.path), ['tdesign-vue-next/dist/tdesign.css'], '样式入口必须落在 dist 全量文件上');
    eq(tdesign.css.map((c) => c.slot), ['ui'], '样式落 ui 槽（业务样式之前、原子化 base 之后）');
    // config 必须有，而且必须是 transpile —— 这条是 dev 实测出来的，别删：
    // 生产构建（nuxt build + node .output/server/index.mjs）不需要它，<t-button> 照样渲染成
    // <button class="t-button ...">；但 `pnpm dev` 下这个包被外部化，它的 ESM 入口
    // es/index.mjs 顶部的 `import './style/index.css'` 由 Node 直接加载 →
    // ERR_UNKNOWN_FILE_EXTENSION（500），首页白屏。transpile 让 Vite 接管，dev 与 build 都正常。
    // `build:` 这个顶层键 arco 也在用，两者同属 ui 单选组、不可能同时选中，
    // B13 按「能否同时被选中」判定，允许这种重复。
    includes(tdesign.config ?? '', 'build:', 'tdesign 需要 build: 段（transpile）');
    includes(tdesign.config ?? '', "transpile: ['tdesign-vue-next']", 'transpile 列表里要有 tdesign-vue-next');

    const plugin = readFileSync(join(TEMPLATE_ROOT, 'scripts/templates/generated/app/plugins/tdesign.ts'), 'utf8');
    includes(plugin, "from 'tdesign-vue-next'", '插件模板要从 tdesign-vue-next 引入');
    includes(plugin, 'vueApp.use(TDesign)', '插件模板要把组件库挂到 vueApp 上');
    assert(!plugin.includes('ArcoVue'), '插件模板不能是 arco 的副本');

    const hitIds = (options, raw) =>
      validateSelection(options, normalizeSelection(options, raw), { allowExperimental: false })
        .map((item) => item.rule);
    eq(
      hitIds(OPTIONS, { ui: 'tdesign' }).filter((id) => id.startsWith('tdesign')),
      [],
      '只选组件库时不该有暗色提示',
    );
    assert(
      hitIds(OPTIONS, { ui: 'tdesign', modules: ['color-mode'] }).includes('tdesign-x-color-mode'),
      '与 Color Mode 同选时必须提示「暗色不会联动」',
    );
    const rule = OPTIONS.rules.find((r) => r.id === 'tdesign-x-color-mode');
    eq(rule.level, 'warn', 'tdesign-x-color-mode 的级别（能跑，只是不同步，不能 block）');
    includes(rule.message, 'theme-mode', '提示要点名真正的驱动属性，别只说「不联动」');
    includes(rule.message, '出路：', '提示里要给出可操作的出路');

    // 变异对照：把 when.ui 换成 arco，tdesign 就不该再命中 —— 证明这条在看选择本身。
    const mutated = {
      ...OPTIONS,
      rules: OPTIONS.rules.map((r) => (r.id === 'tdesign-x-color-mode' ? { ...r, when: { ...r.when, ui: 'arco' } } : r)),
    };
    eq(
      hitIds(mutated, { ui: 'tdesign', modules: ['color-mode'] }).filter((id) => id === 'tdesign-x-color-mode'),
      [],
      '变异：规则的 ui 不再匹配 tdesign 时应失配',
    );

    // 走一遍真引擎：插件文件要真的落盘、css 要真的进 nuxt.config 的 TEMPLATE:CSS 区间。
    const dir = freshRepo('b26');
    const { code, out } = await initRepo(dir, { ui: 'tdesign', modules: ['color-mode'], lintTools: [], engineering: [] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    assert(existsSync(join(dir, 'app/plugins/tdesign.ts')), '产物里没有 app/plugins/tdesign.ts');
    eq(readText(dir, 'app/plugins/tdesign.ts'), plugin, '产物里的插件文件应与模板逐字节一致');
    includes(readText(dir, 'nuxt.config.ts'), 'tdesign-vue-next/dist/tdesign.css', 'nuxt.config.ts 的 css 里要有 tdesign 样式');
    includes(
      readText(dir, 'nuxt.config.ts'),
      "transpile: ['tdesign-vue-next']",
      'nuxt.config.ts 的 MODULE_OPTIONS 里要有 transpile（否则 pnpm dev 500）',
    );
  });

  g.check('B27 规则的 when 必须指向真实存在的组与取值（写错枚举 = 这条规则永远不出现）', async () => {
    // when 是「组键 → 取值」的映射：组键之间是 AND，同一个组里的数组取值之间是 OR。
    // 组键或取值写错**不会报任何错**，症状只是「这条规则从不出现」——
    // 更麻烦的是 R1 用 sampleFor 从 when 反推样本，两边一起写错就互相掩盖。
    // 真踩过的同类：'color-mode' 写成 'colormode'、'atomic' 写成 'atomics'。
    const audit = (options) => {
      const problems = [];
      for (const rule of options.rules) {
        for (const [key, expect] of Object.entries(rule.when ?? {})) {
          const group = options.groups.find((item) => item.key === key);
          if (!group) {
            problems.push(`${rule.id}: 未知组 ${key}`);
            continue;
          }
          const values = group.options.map((item) => item.value);
          for (const value of Array.isArray(expect) ? expect : [expect]) {
            if (!values.includes(value)) problems.push(`${rule.id}: ${key} 没有取值 ${value}`);
          }
        }
      }
      return problems;
    };
    eq(audit(OPTIONS), [], '规则条件里的组 / 取值');

    // 两处变异：未知组、未知取值 —— 审计都必须报红（证明它不是恒返回空数组）。
    const withRule = (when) => ({
      ...OPTIONS,
      rules: [...OPTIONS.rules, { id: 'b27-bogus', level: 'info', when, message: 'x' }],
    });
    assert(audit(withRule({ atomics: 'tailwind' })).length === 1, '变异：未知组必须报红');
    assert(audit(withRule({ modules: ['colormode'] })).length === 1, '变异：未知取值必须报红');

    // 这两条新规则的真实不变量是「两侧同时选中」，不是「沾一个就算」—— 各配一条负向对照。
    const hitIds = (raw) =>
      validateSelection(OPTIONS, normalizeSelection(OPTIONS, raw), { allowExperimental: false }).map((item) => item.rule);
    const base = { modules: [], engineering: [], lintTools: [] };
    assert(
      hitIds({ ...base, atomic: 'tailwind', modules: ['color-mode'] }).includes('tailwind-x-color-mode'),
      'tailwind + color-mode 要提示「dark: 变体不跟 .dark 类走」',
    );
    assert(
      !hitIds({ ...base, atomic: 'tailwind' }).includes('tailwind-x-color-mode'),
      '只选 tailwind（没勾 color-mode）不该提示',
    );
    assert(
      hitIds({ ...base, render: 'hybrid', modules: ['seo'] }).includes('seo-x-hybrid'),
      'hybrid + seo 要提示「/admin 关掉 SSR 会被当成可索引页」',
    );
    assert(
      !hitIds({ ...base, render: 'ssr', modules: ['seo'] }).includes('seo-x-hybrid'),
      'SSR + seo 不该提示',
    );

    // 文案必须点名可操作的那一处（都是「能跑但不对」，所以只能是 warn，不能 block）。
    const tailwindRule = OPTIONS.rules.find((rule) => rule.id === 'tailwind-x-color-mode');
    eq(tailwindRule.level, 'warn', 'tailwind-x-color-mode 的级别');
    includes(tailwindRule.message, '@custom-variant', '提示里要给出真实可用的那一行修法');
    const seoRule = OPTIONS.rules.find((rule) => rule.id === 'seo-x-hybrid');
    eq(seoRule.level, 'warn', 'seo-x-hybrid 的级别');
    includes(seoRule.message, 'robots: false', '提示里要给出「标记为不索引」的修法');
  });

  g.check('B28 Nuxt UI 默认关掉自托管字体（抓不到 Google 时 dev 是整站 500，不是降级）', async () => {
    // 2026-12-03 实测（同一台机器，两次正反对照）：
    //   @nuxt/ui 会自动注册 @nuxt/fonts → 启动即抓 fonts.google.com 的字体元数据 →
    //   抓不到时 dev 的 SSR worker 在未处理的 fetch 失败里退出 → 之后每个请求都是
    //   `500 IPC connection closed`（不是「字体没自托管」那种温和降级）。
    //   把 `ui: { fonts: false }` 加回去，同一份产物立刻 200，且日志里一条 fonts.google.com 都没有。
    // 为什么写进候选而不是只写进 README：这是「选了就起不来」的默认值问题，用户不该先撞墙再读文档。
    const nuxtUi = BY_KEY.get('ui').options.find((opt) => opt.value === 'nuxt-ui');
    assert(nuxtUi, 'ui 组应有 nuxt-ui 候选');
    const audit = (config) => (/fonts:\s*false/.test(config ?? '') ? [] : ['缺少 ui.fonts: false']);
    eq(audit(nuxtUi.config), [], 'nuxt-ui 候选的 config 应带 ui.fonts: false');
    // 这个键不能和别人抢：同组其他 ui 候选、以及任何多选组候选都不能也用 `ui:`
    const uiKeyOwners = OPTIONS.groups
      .flatMap((grp) => grp.options.map((opt) => ({ group: grp.key, value: opt.value, config: opt.config ?? '' })))
      .filter((item) => /^ui:/m.test(item.config));
    eq(uiKeyOwners.map((item) => `${item.group}/${item.value}`), ['ui/nuxt-ui'], '`ui:` 顶层键只应由 nuxt-ui 独占');
    includes(nuxtUi.deps.join(','), 'tailwindcss', 'nuxt-ui 必须显式装 tailwindcss（@nuxt/ui 不代装）');

    // 真引擎落盘：这段必须出现在产物的 MODULE_OPTIONS 里，而不是只躺在 options.json。
    const dir = freshRepo('b28');
    const { code, out } = await initRepo(dir, { ui: 'nuxt-ui', lintTools: [] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const config = readText(dir, 'nuxt.config.ts');
    includes(config, 'fonts: false', '产物 nuxt.config.ts 应带 ui.fonts: false');
    // 注意比的是**marker 行**而不是裸键名：文件顶部的注释把八个区间名都列了一遍。
    assert(
      config.indexOf('fonts: false') < config.indexOf('// >>> TEMPLATE:VITE'),
      'ui 段应落在 MODULE_OPTIONS 区间内',
    );

    // 变异一：改成 true（用户照文档打开）→ 审计必须报红。
    assert(audit((nuxtUi.config ?? '').replace('fonts: false', 'fonts: true')).length === 1, '变异：fonts: true 必须报红');
    // 变异二：整段删掉（退回模板默认）→ 审计必须报红。
    assert(audit('').length === 1, '变异：没有 config 必须报红');
  });

  g.check('B29 覆盖率候选自带测试栈，且三处忽略清单都排除报告目录', async () => {
    // 覆盖率单独存在是「半个产品」：没有 vitest 配置与用例，`--coverage` 既没跑的东西
    // 也没收集的对象。多选组又没法表达「A 依赖 B」（rules 的 when 只能 AND/OR，
    // 写不出「选了 coverage 且没选 test」），所以让候选自己把测试栈声明全 ——
    // 两者同选时由 plan 的依赖/文件去重合并，只勾覆盖率时也就是「测试栈 + 插件」。
    const engineering = BY_KEY.get('engineering');
    const coverage = engineering.options.find((opt) => opt.value === 'coverage');
    const test = engineering.options.find((opt) => opt.value === 'test');
    assert(coverage && test, 'engineering 组应有 test 与 coverage 候选');
    eq(engineering.options.filter((opt) => opt.value === 'coverage').length, 1, 'coverage 取值组内唯一');

    /** 审计：候选必须包含基线测试栈的全部 deps/devDeps/files，外加覆盖率插件 */
    const auditSelfContained = (cand, base) => {
      const gaps = [];
      for (const dep of base.deps ?? []) if (!(cand.deps ?? []).includes(dep)) gaps.push(`deps 缺 ${dep}`);
      for (const dep of base.devDeps ?? []) if (!(cand.devDeps ?? []).includes(dep)) gaps.push(`devDeps 缺 ${dep}`);
      for (const file of base.files ?? []) if (!(cand.files ?? []).includes(file)) gaps.push(`files 缺 ${file}`);
      if (!(cand.devDeps ?? []).includes('@vitest/coverage-v8')) gaps.push('devDeps 缺 @vitest/coverage-v8');
      return gaps;
    };
    eq(auditSelfContained(coverage, test), [], '覆盖率候选应自带完整测试栈');
    // 变异：抽掉一个测试栈包 → 审计必须报红（证明它真的在比集合，而不是恒返回空）
    eq(
      auditSelfContained({ ...coverage, devDeps: coverage.devDeps.filter((d) => d !== 'happy-dom') }, test),
      ['devDeps 缺 happy-dom'],
      '变异：少一个测试栈依赖必须报红',
    );
    // 变异：抽掉用例文件 → 报红
    eq(
      auditSelfContained({ ...coverage, files: coverage.files.filter((f) => f !== 'test/app.spec.ts') }, test),
      ['files 缺 test/app.spec.ts'],
      '变异：少了示例用例必须报红',
    );

    // ② 脚本表：四种勾选组合各自自洽，不能出现「有覆盖率命令却没有测试栈」这种半截状态
    const scriptsOf = (values) => ctxOf({ engineering: values, lintTools: [] }).sections['package.json'].SCRIPTS;
    const both = scriptsOf(['test', 'coverage']);
    for (const needle of ['"test": "vitest run"', '"test:watch"', '"test:coverage": "vitest run --coverage"']) {
      includes(both, needle, `test + coverage 的脚本表应包含 ${needle}`);
    }
    const onlyCoverage = scriptsOf(['coverage']);
    includes(onlyCoverage, '"test": "vitest run"', '只勾覆盖率也要有 test 命令（自带测试栈）');
    includes(onlyCoverage, '"test:coverage"', '只勾覆盖率要有 test:coverage');
    const onlyTest = scriptsOf(['test']);
    includes(onlyTest, '"test": "vitest run"', '只勾测试栈要有 test');
    assert(!onlyTest.includes('test:coverage'), '不勾覆盖率不许有 test:coverage');
    assert(!scriptsOf([]).includes('"test'), '什么都不勾时不该有测试脚本');

    // ③ plan 层去重：同选时不装两遍、不重复声明文件
    const merged = ctxOf({ engineering: ['test', 'coverage'] }).plan;
    eq(merged.devDeps.filter((d) => d === 'vitest').length, 1, 'vitest 只出现一次');
    eq(merged.generatedFiles.filter((f) => f === 'vitest.config.ts').length, 1, 'vitest.config.ts 只声明一次');
    includes(merged.devDeps.join(','), '@vitest/coverage-v8', '同选时覆盖率插件也要在计划里');
    includes(
      ctxOf({ engineering: ['coverage'] }).plan.generatedFiles.join(','),
      'test/app.spec.ts',
      '只勾覆盖率时示例用例也要进计划',
    );

    // ④ 报告目录 `coverage/` 必须被忽略，实测（vitest 5.1.2 + stylelint 16 + prettier 3）三处各有明确分工：
    //    · stylelint：html 报告里自带一份 base.css，`stylelint "**/*.css"` 会扫它 ——
    //      去掉 ignoreFiles 那行实测 213 个报错、退出码 2（不是理论风险）。
    //    · prettier：报告里是压缩过的 HTML/JS，`--check` 会逐份判「不合格式」（B25 早有一份清单）。
    //    · git / ESLint：`git status` 不该因为跑过覆盖率就变脏；而 ESLint 9.39 实测**会读 .gitignore**
    //      （把 .gitignore 的 coverage 行去掉之后 `eslint .` 才扫到那 4 个生成文件，且只报 warning、
    //      退出码仍是 0）—— 所以 eslint.config.mjs 里不需要再写一条 coverage/**，写了反而多一份
    //      要跟着 .gitignore 漂移的副本。这条断言守的就是「.gitignore 那一行别被删」。
    const ignoreAudit = ({ gitignore, stylelint, prettier }) => {
      const gaps = [];
      if (!/^coverage\/?$/m.test(gitignore)) gaps.push('.gitignore 没有 coverage');
      if (!/['"]\*\*\/coverage\/\*\*['"]/.test(stylelint)) gaps.push('stylelint.config.mjs 的 ignoreFiles 没有 **/coverage/**');
      if (!/^coverage$/m.test(prettier)) gaps.push('.prettierignore 没有 coverage');
      return gaps;
    };
    const sources = {
      gitignore: readText(TEMPLATE_ROOT, '.gitignore'),
      stylelint: readText(TEMPLATE_ROOT, 'scripts/templates/generated/stylelint.config.mjs'),
      prettier: readText(TEMPLATE_ROOT, 'scripts/templates/generated/.prettierignore'),
    };
    eq(ignoreAudit(sources), [], '三处忽略清单都要排除 coverage');
    // 变异：逐个抽掉一行，审计都必须报红 —— 三份清单分散在三个文件里，最容易漏的就是后加的那份
    for (const [key, pattern] of [
      ['gitignore', /^coverage$/m],
      ['stylelint', /^\s*'\*\*\/coverage\/\*\*',\n/m],
      ['prettier', /^coverage$/m],
    ]) {
      const mutated = { ...sources, [key]: sources[key].replace(pattern, '') };
      assert(ignoreAudit(mutated).length === 1, `变异：抽掉 ${key} 的 coverage 行必须报红`);
    }

    // ⑤ 真引擎落盘：脚本、忽略清单都要真的出现在产物里（不能只躺在模板里）
    const dir = freshRepo('b29');
    const { code, out } = await initRepo(dir, { engineering: ['coverage'], lintTools: ['eslint', 'stylelint'] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const pkg = JSON.parse(readText(dir, 'package.json'));
    eq(pkg.scripts['test:coverage'], 'vitest run --coverage', '产物 package.json 应有 test:coverage');
    eq(pkg.scripts.test, 'vitest run', '产物 package.json 应有 test');
    // 依赖不走 package.json（`--skip-install` 由 pnpm 在安装阶段落盘），计划写在快照里。
    const snapshot = JSON.parse(readText(dir, 'template.config.json'));
    includes(snapshot.plan.devDeps.join(','), '@vitest/coverage-v8', '快照的 devDeps 应含覆盖率插件');
    includes(readText(dir, '.gitignore'), 'coverage', '产物 .gitignore 仍排除 coverage');
    includes(readText(dir, 'stylelint.config.mjs'), '**/coverage/**', '产物 stylelint 配置仍排除 coverage');
  });

  g.check('B30 覆盖区把仓库根 README 换成「产物向」的说明', async () => {
    // 实测背景（2026-12-04 第 23 轮）：根目录 README 是**模板本体**的说明书 —— 第一节教人
    // `pnpm dev` 打开 /setup、点「初始化项目」，后面逐段解释 marker 区间与选项语义。
    // 产物里这两样都不存在了（选择页与接口按白名单删掉），README 却原样留着：
    // 照它做第一步就失败（`/setup` 404），而首页「下一步」第 4 条写的已经是 `pnpm run gates`。
    // 这是产物体积之外唯一「面向读者」的模板残留，所以单独给它一个基线覆盖项。
    const rel = 'README.md';
    const audit = (text) => {
      const problems = [];
      if (/\/setup/.test(text)) problems.push('还在教人打开 /setup（产物里那个页面已经删了）');
      if (text.includes('初始化项目')) problems.push('还在教人点「初始化项目」按钮');
      if (!text.includes('template.config.json')) problems.push('没说清 template.config.json 是什么');
      if (!text.includes('pnpm check')) problems.push('没告诉用户怎么查漂移（pnpm check）');
      if (!text.includes('pnpm gates')) problems.push('没告诉用户门禁怎么跑（pnpm gates）');
      return problems;
    };

    assert(BASELINE_TARGETS.includes(rel), 'README.md 必须在 BASELINE_TARGETS 里，否则产物留着模板说明书');
    // 顺序也是契约：verify 第 8 项拿 BASELINE_TARGETS[0] 当「基线首页」，别往前插新条目
    eq(BASELINE_TARGETS[0], 'app/pages/index.vue', 'BASELINE_TARGETS[0] 必须仍是基线首页（verify 依赖它）');

    const tpl = readText(TEMPLATE_ROOT, `scripts/templates/baseline/${rel}`);
    eq(audit(tpl), [], '产物 README 模板里不该再出现引导期的操作指引');
    // 变异对照：把模板说明书的一句话塞回去、抽掉漂移检测的说明，两条都必须报红
    assert(audit(`${tpl}\n首次 pnpm dev 会打开 /setup 选择页。`).length === 1, '变异：出现 /setup 必须报红');
    assert(audit(tpl.replaceAll('pnpm check', 'pnpm verify')).length === 1, '变异：抽掉 pnpm check 必须报红');

    // 真引擎落盘：产物的 README 必须**已经被替换**（模板躺在 scripts/ 里不算数）
    const dir = freshRepo('b30');
    const { code, out } = await initRepo(dir, {});
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    eq(audit(readText(dir, rel)), [], '产物 README 必须是产物向的，不能还是模板说明书');
    includes(readText(dir, rel), '由 **nuxt-shuttle** 自举模板初始化而来', '产物 README 要说明来历');
  });

  g.check('B31 清空目录向上走：只删「因此变空」的父目录，顶层骨架不动', async () => {
    // 实测（第 23 轮）：删掉 `app/components/wizard/` 之后 `app/components/` 也空了，
    // 但候选集只有「PRUNE_DIRS ∪ 每个被删文件所在目录」，父目录不在其中 ——
    // 于是产物里留着 `app/components`、`app/utils`、`server/utils` 三个空壳目录。
    // git 不跟踪空目录，所以它们只污染工作树；但「引导器唯一占用过的目录留在产物里」
    // 本身就是残留，和第 16 轮把 `.github` 收掉是同一类问题。
    const dir = freshRepo('b31');
    // 沙箱里是**未初始化**的模板，所以真的把三个引导器目录里的文件删掉，
    // 拿这份清单当 `removedFilePaths` —— 只有这样才能复现「父目录因此变空」。
    const killed = [];
    for (const dirRel of ['app/components/wizard', 'app/utils/wizard', 'server/utils/wizard']) {
      for (const name of readdirSync(join(dir, dirRel))) {
        unlinkSync(join(dir, dirRel, name));
        killed.push(`${dirRel}/${name}`);
      }
    }
    assert(killed.length > 0, '沙箱里应当有引导器文件可删');
    // 顺带一个纯合成的三层路径：用来验证「向上走只到嵌套层，顶层目录不动」
    writeText(dir, 'probeRoot/nested/deeper/x.txt', 'probe\n');
    unlinkSync(join(dir, 'probeRoot/nested/deeper/x.txt'));
    killed.push('probeRoot/nested/deeper/x.txt');

    const report = { prunedDirs: [] };
    engineInternals.pruneEmptyDirs(dir, killed, report);
    for (const rel of ['app/components', 'app/utils', 'server/utils', 'probeRoot/nested', 'probeRoot/nested/deeper']) {
      assert(!exists(dir, rel), `${rel} 应该被一起收掉（它只被引导器占用过）`);
    }
    // 顶层的产物骨架一律不动：删 `app/` 或 `server/` 不是清理逻辑能决定的事
    for (const rel of ['app', 'server', 'probeRoot', 'app/pages']) {
      assert(exists(dir, rel), `${rel} 是产物骨架，空不空都不该被清理掉`);
    }

    // 变异：父目录里放一个用户文件 → 它就不再「读起来是空的」，必须原样保留
    const dir2 = freshRepo('b31b');
    writeText(dir2, 'app/components/wizard/probe.vue', 'probe\n');
    writeText(dir2, 'app/components/mine.vue', 'user file\n');
    unlinkSync(join(dir2, 'app/components/wizard/probe.vue'));
    engineInternals.pruneEmptyDirs(dir2, ['app/components/wizard/probe.vue'], { prunedDirs: [] });
    assert(exists(dir2, 'app/components/mine.vue'), '父目录里有用户文件时，绝不能连带删掉它');

    // 真引擎：默认产物里三个空壳目录都不该再出现
    const dir3 = freshRepo('b31c');
    const { code } = await initRepo(dir3, {});
    eq(code, 0, '初始化退出码');
    for (const rel of ['app/components', 'app/utils', 'server/utils']) {
      assert(!exists(dir3, rel), `产物里不该留下空壳目录 ${rel}`);
    }
    assert(exists(dir3, 'app/pages/index.vue'), '基线首页必须还在');
  });

  g.check('B32 暗色组件库入口与覆盖率报表口径', async () => {
    // ① element-plus 的暗色不是「自动的」：组件样式在 dist/index.css，暗色变量单独一份
    //    `theme-chalk/dark/css-vars.css`（2.9 KB，选择器是 `html.dark`）。实测 dist/index.css
    //    里 `html.dark` 出现 **0 次** —— 只声明前者时，选了 Color Mode 之后 `<html>` 上确实挂了
    //    `.dark`，但只有页面背景跟着变、组件一点不变，而界面上什么都不会报错。
    const el = BY_KEY.get('ui').options.find((opt) => opt.value === 'element-plus');
    const auditCss = (cand) => {
      const paths = (cand.css ?? []).map((entry) => entry.path);
      const gaps = [];
      if (!paths.includes('element-plus/dist/index.css')) gaps.push('缺基础样式 dist/index.css');
      if (!paths.includes('element-plus/theme-chalk/dark/css-vars.css')) gaps.push('缺暗色变量 css-vars.css');
      return gaps;
    };
    eq(auditCss(el), [], 'element-plus 候选应同时声明基础样式与暗色变量');
    // 变异：抽掉暗色那份 → 审计必须报红（否则这条断言只是在复述声明）
    eq(auditCss({ ...el, css: el.css.filter((entry) => !entry.path.includes('/dark/')) }), ['缺暗色变量 css-vars.css'], '变异：少了暗色入口必须报红');

    // 顺序：同一 ui 槽里暗色必须排在基础样式**之后**（按声明序），否则会被基础变量盖回去
    const entries = ctxOf({ ui: 'element-plus', modules: ['color-mode'] }).plan.cssEntries;
    const atBase = entries.indexOf('element-plus/dist/index.css');
    const atDark = entries.indexOf('element-plus/theme-chalk/dark/css-vars.css');
    assert(atBase >= 0 && atDark > atBase, `暗色入口应排在基础样式之后，实际 ${JSON.stringify(entries)}`);

    // ② 覆盖率报表只该统计代码：v8 只转换被 import 的模块，样式与语言包于是以 0% 单独占行。
    //    实测排除前三行 0%（base.css / tokens.less / en.json），排除后报表只剩 .ts 与 .vue。
    const vt = readText(TEMPLATE_ROOT, 'scripts/templates/generated/vitest.config.ts');
    const auditCoverage = (text) => {
      const gaps = [];
      if (!/coverage:\s*{/.test(text)) gaps.push('没有 coverage 配置块');
      for (const glob of ["'app/assets/**'", "'i18n/**'", "'public/**'", "'**/*.d.ts'"]) {
        if (!text.includes(glob)) gaps.push(`exclude 缺 ${glob}`);
      }
      return gaps;
    };
    eq(auditCoverage(vt), [], 'vitest 配置应排除样式与语言包');
    // 变异：抽掉 i18n 那一条 → 必须报红
    eq(auditCoverage(vt.replace("'i18n/**', ", '')), ["exclude 缺 'i18n/**'"], '变异：少一条排除必须报红');

    // 真引擎落盘：产物里的 vitest.config.ts 也要带上（模板躺着不算数）
    const dir = freshRepo('b32');
    const { code } = await initRepo(dir, { engineering: ['test'] });
    eq(code, 0, '初始化退出码');
    eq(auditCoverage(readText(dir, 'vitest.config.ts')), [], '产物 vitest.config.ts 应带排除清单');
  });

  g.check('B33 Vant 候选：样式只能走全量入口，暗色不与 Color Mode 联动', async () => {
    // 官方模块（@vant/nuxt）声称「按需导入组件与样式」，但实测（Nuxt 4.7 + 模块 1.0.7）
    // 生产构建里那次 style 注入一次都没命中：`<van-button>` 照常渲染出 class，
    // 而 .output/public 下连一条 `.van-button` 规则都没有 —— 按钮全裸，构建与运行都不报错。
    // 所以候选自己关掉 importStyle，改由 css 槽引 196 KB 的全量入口；这条断言盯的就是「关 + 引」这对组合。
    const vant = BY_KEY.get('ui').options.find((o) => o.value === 'vant');
    assert(vant, 'ui 组应有 vant 候选');
    eq(vant.deps, ['vant'], 'vant 的运行期依赖');
    eq(vant.devDeps, ['@vant/nuxt'], '官方模块要单独装（不会随 vant 自动带进来）');
    eq(vant.modules, ['@vant/nuxt'], '模块要注册进 nuxt.config 的 modules');
    eq(vant.files, [], 'Vant 走官方模块，不需要插件文件');
    eq(vant.css.map((c) => c.path), ['vant/lib/index.css'], '样式入口必须取 lib 下的全量文件');
    eq(vant.css.map((c) => c.slot), ['ui'], '样式落 ui 槽（base.css 之后、业务样式之前）');

    const audit = (cand) => {
      const gaps = [];
      const paths = (cand.css ?? []).map((c) => c.path);
      if (!paths.includes('vant/lib/index.css')) gaps.push('缺全量样式入口');
      if (!String(cand.config ?? '').includes('importStyle: false')) gaps.push('没关掉按需样式注入');
      return gaps;
    };
    eq(audit(vant), [], '候选应同时「关按需注入」与「引全量样式」');
    // 变异：只留一句说明、把两条实证之一抽掉 → 审计必须报红
    eq(audit({ ...vant, css: [] }), ['缺全量样式入口'], '变异：去掉 css 声明必须报红');
    eq(audit({ ...vant, config: '' }), ['没关掉按需样式注入'], '变异：恢复按需注入必须报红');

    const entries = ctxOf({ ui: 'vant', preprocessor: 'sass' }).plan.cssEntries;
    eq(entries[entries.length - 1], 'vant/lib/index.css', '组件库样式应排在最后');
    assert(
      entries.indexOf('~/assets/styles/base.css') < entries.indexOf('vant/lib/index.css'),
      `base.css 必须排在组件库样式之前，实际 ${JSON.stringify(entries)}`,
    );

    // 暗色：Vant 只认 ConfigProvider 挂在自己那层元素上的 `.van-theme-dark`，
    // Color Mode 挂的是 <html> 上的 `.dark` —— 两者不联动，且不会报任何错。
    const hitIds = (options, raw) =>
      validateSelection(options, normalizeSelection(options, raw), { allowExperimental: false })
        .map((item) => item.rule);
    eq(hitIds(OPTIONS, { ui: 'vant' }).filter((id) => id.startsWith('vant-')), [], '只选组件库时不该有暗色提示');
    assert(
      hitIds(OPTIONS, { ui: 'vant', modules: ['color-mode'] }).includes('vant-x-color-mode'),
      '与 Color Mode 同选时必须提示「暗色不会联动」',
    );
    const rule = OPTIONS.rules.find((r) => r.id === 'vant-x-color-mode');
    eq(rule.level, 'warn', 'vant-x-color-mode 的级别（能跑，只是不同步，不能 block）');
    includes(rule.message, 'van-config-provider', '提示要给出真正的暗色开关，而不是只说「不联动」');
    includes(rule.message, 'van-theme-dark', '提示要点名 Vant 自己的类名');
    includes(rule.message, '出路：', '提示里要给出可操作的出路');
    // 变异：把 when.ui 换成 tdesign，vant 就不该再命中 —— 证明这条在看选择本身
    const mutated = {
      ...OPTIONS,
      rules: OPTIONS.rules.map((r) => (r.id === 'vant-x-color-mode' ? { ...r, when: { ...r.when, ui: 'tdesign' } } : r)),
    };
    eq(
      hitIds(mutated, { ui: 'vant', modules: ['color-mode'] }).filter((id) => id === 'vant-x-color-mode'),
      [],
      '变异：规则的 ui 不再匹配 vant 时应失配',
    );

    // 真引擎：模块要进 modules 数组、config 段要进 MODULE_OPTIONS、css 要进 TEMPLATE:CSS 区间。
    const dir = freshRepo('b33');
    const { code, out } = await initRepo(dir, { ui: 'vant', modules: ['color-mode'], lintTools: [], engineering: [] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const config = readText(dir, 'nuxt.config.ts');
    includes(config, "'@vant/nuxt'", 'modules 数组里要有 @vant/nuxt');
    includes(config, 'importStyle: false', 'MODULE_OPTIONS 里要关掉按需样式注入');
    includes(config, 'vant/lib/index.css', 'css 区间里要有全量样式入口');
  });

  g.check('B34 UnoCSS：uno.css 只从 css 槽引入一次，模板与产物都要「格式化干净」', async () => {
    // @unocss/nuxt 默认 autoImport: true，会额外挂一个只做 `import 'uno.css'` 的插件；
    // 而候选的 css 槽本来就把 `virtual:uno.css` 排在第 0 位（原子化 base 必须最先加载）。
    // 两处引入同一份虚拟样式，产物构建每次都打印：
    //   [unocss] "uno.css" is being imported multiple times in different files,
    //   using the first occurrence: ".../__uno.css"
    // 警告本身不致错，但它让「构建日志干净」这条基线失效（真的警告会被淹掉）。
    const unocss = BY_KEY.get('atomic').options.find((o) => o.value === 'unocss');
    assert(unocss, 'atomic 组应有 unocss 候选');
    const audit = (cand) => {
      const gaps = [];
      const paths = (cand.css ?? []).map((c) => c.path);
      if (!paths.includes('virtual:uno.css')) gaps.push('缺虚拟样式入口');
      if (!String(cand.config ?? '').includes('autoImport: false')) gaps.push('没关掉模块的自动注入');
      return gaps;
    };
    eq(audit(unocss), [], '候选应自己声明 uno.css，并关掉模块的自动注入');
    eq(audit({ ...unocss, config: '' }), ['没关掉模块的自动注入'], '变异：恢复自动注入必须报红');
    eq(audit({ ...unocss, css: [] }), ['缺虚拟样式入口'], '变异：去掉 css 声明必须报红');

    // 顺序：原子化 base 必须是第一个样式入口（tokens 之前）
    const entries = ctxOf({ atomic: 'unocss', preprocessor: 'sass' }).plan.cssEntries;
    eq(entries[0], 'virtual:uno.css', `原子化 base 应排第一，实际 ${JSON.stringify(entries)}`);

    // 模板自己要先「格式化干净」：Prettier 3 的默认 `quoteProps: "as-needed"` 会把
    // shortcuts 里的 `'btn':` 改回 `btn:` —— 于是刚初始化的产物第一次 `pnpm format:check`
    // 就红（实测只动这两行，纯书写形式问题）。断言盯的是「模板已写成格式化后的样子」。
    const quotedKeys = (text) => [...text.matchAll(/^\s*'([A-Za-z_$][\w$]*)':/gm)].map((m) => m[1]);
    const unoTemplate = readText(TEMPLATE_ROOT, 'scripts/templates/generated/uno.config.ts');
    eq(quotedKeys(unoTemplate), [], 'uno.config.ts 模板的对象键不要加引号（Prettier 会去掉）');
    eq(quotedKeys(unoTemplate.replace("    btn: 'inline-flex", "    'btn': 'inline-flex")), ['btn'], '变异：加回引号后判据必须报红');

    const dir = freshRepo('b34');
    const { code, out } = await initRepo(dir, { atomic: 'unocss', lintTools: [], engineering: [] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const config = readText(dir, 'nuxt.config.ts');
    includes(config, 'autoImport: false', 'MODULE_OPTIONS 里要关掉 uno.css 的自动注入');
    includes(config, 'virtual:uno.css', 'css 区间里要留着虚拟样式入口');
    eq(quotedKeys(readText(dir, 'uno.config.ts')), [], '产物里的 uno.config.ts 也要是格式化后的写法');
  });

  g.check('B35 首页自己声明标题：选了 SEO 也不会拼出「站点名 | 站点名」', async () => {
    // `@nuxtjs/seo` 把 app.head.titleTemplate 设成「%s | 站点名」。页面不自报标题时
    // %s 退回 app.head.title —— 而那里与 site.name 写的是同一个默认站点名
    // （都取自「我的应用」这个统一默认值），于是 <title> 与 og:title 都变成
    // 「我的应用 | 我的应用」（2026-12-04 在真产物里实测，开发与生产一致）。
    //
    // 修法不是改站点名（那是品牌），而是让首页声明一个「页」级的标题。
    // 这条断言盯的就是这个差：模板里首页的自报标题 ≠ seo 候选里的站点名。
    const page = readText(TEMPLATE_ROOT, 'scripts/templates/baseline/app/pages/index.vue');
    const own = /useHead\(\{\s*title:\s*'([^']+)'/.exec(page);
    assert(own, '首页基线必须用 useHead 声明自己的标题（否则 SEO 的 titleTemplate 会把站点名拼两遍）');

    const seo = BY_KEY.get('modules').options.find((o) => o.value === 'seo');
    assert(seo, 'modules 组应有 seo 候选');
    const siteName = /name:\s*'([^']+)'/.exec(String(seo.config ?? ''));
    assert(siteName, 'seo 候选的 config 里应写 site.name');
    assert(
      own[1] !== siteName[1],
      `首页标题不能等于站点名：都是「${siteName[1]}」时标题会拼成「${siteName[1]} | ${siteName[1]}」`,
    );

    // 变异对照：把首页标题改回站点名，判据必须能检出（证明它真的在比，而不是恒真）。
    const mutation = page.replace(`title: '${own[1]}'`, `title: '${siteName[1]}'`);
    eq(
      /useHead\(\{\s*title:\s*'([^']+)'/.exec(mutation)?.[1] === siteName[1],
      true,
      '变异：首页标题改回站点名后必须能检出重复',
    );

    // 真引擎：覆盖区是 raw copy，产物首页应原样带着这一行。
    const dir = freshRepo('b35');
    const { code, out } = await initRepo(dir, { modules: ['seo'], engineering: [], lintTools: [] });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    includes(
      readText(dir, 'app/pages/index.vue'),
      `useHead({ title: '${own[1]}' })`,
      '产物首页要带着自己的标题',
    );
  });

  g.check('B36 覆盖不到的东西必须由 warn 规则说出来：Stylus 的 Stylelint、antd 的 CSS-in-JS', async () => {
    // 这一条盯的是「静默的假覆盖」（2026-12-04 第 26 轮实测）：
    //
    // ① Stylus：Stylelint 没有 Stylus 解析器（把 tokens.styl 直接喂给它 → CssSyntaxError:
    //    Missed semicolon），所以 stylus 产物的 `lint:style` 只能是 `**/*.css`，
    //    而真正的样式源文件一条都没进检查范围 —— 命令是绿的，覆盖是零。
    // ② ant-design-vue 4 的组件样式是 CSS-in-JS：SSG 预渲染出的 HTML 里 `<style>`
    //    标签 0 个、`.ant-btn-primary{` 也不在 `_nuxt/*.css` 里，首屏必然无样式直到
    //    hydration。候选声明的 dist/reset.css 只是重置层。
    //
    // 两件事都不该只靠 README 的脚注兜着：用户在选项卡片上就得看到，所以各配一条 warn。
    // 判据写成「审计函数 + 变异输入」，这样每条规则被删、被降级、glob 被加宽都能红。
    const styleFileOf = (pre) =>
      ctxOf({ engineering: [], lintTools: ['stylelint'], preprocessor: pre }).plan.generatedFiles.find(
        (f) => /^app\/assets\/styles\/tokens\./.test(f),
      );
    const globOf = (pre) => {
      const scripts = ctxOf({ engineering: [], lintTools: ['stylelint'], preprocessor: pre }).sections['package.json'].SCRIPTS;
      return scripts.match(/stylelint \\"(.+?)\\"/)?.[1] ?? '';
    };
    const extsOf = (glob) =>
      (glob.match(/\{([^}]+)\}/)?.[1] ?? glob.split('.').pop())
        .split(',')
        .map((item) => item.trim().replace(/^\./, ''));

    /** @returns {string[]} 问题清单；空数组 = 覆盖边界被如实说明了 */
    const audit = ({ rules, globFor, antdCss }) => {
      const problems = [];
      // 能覆盖的三个预处理器：glob 必须含真实产物的扩展名（B23 钉了 sass/less，这里补纯 CSS）
      for (const pre of ['none', 'sass', 'less']) {
        const file = styleFileOf(pre);
        if (!file) {
          problems.push(`${pre}：plan 里没有 tokens.* 样式文件`);
          continue;
        }
        const ext = file.split('.').pop();
        if (!extsOf(globFor(pre)).includes(ext)) problems.push(`${pre}：glob ${globFor(pre)} 覆盖不到 ${file}`);
      }
      // 覆盖不到的那个：glob 必须**不含** styl —— 含了就是「每次 lint:style 都退 1」，比不查更糟
      if (extsOf(globFor('stylus')).includes('styl')) problems.push('stylus：glob 不该包含 styl（Stylelint 解析不了）');

      const stylRule = rules.find((rule) => rule.id === 'stylelint-x-stylus');
      if (!stylRule) problems.push('缺 stylelint-x-stylus 规则：命令是绿的，覆盖是零');
      else {
        if (stylRule.level !== 'warn') problems.push('stylelint-x-stylus 的级别必须是 warn（跑得动，只是覆盖不到）');
        if (JSON.stringify(stylRule.when) !== JSON.stringify({ preprocessor: 'stylus', lintTools: ['stylelint'] })) {
          problems.push('stylelint-x-stylus 的 when 没有精确对准「Stylus + Stylelint」');
        }
        if (!String(stylRule.message).includes('CssSyntaxError')) problems.push('文案没说明为什么不能加宽 glob');
        if (!String(stylRule.message).includes('lint:style')) problems.push('文案没指名那条会骗人的命令');
      }

      // antd：候选只能声明重置层，且必须有规则说清首屏
      if (JSON.stringify(antdCss) !== JSON.stringify(['ant-design-vue/dist/reset.css'])) {
        problems.push('antd 的样式入口不该有重置层以外的文件（组件样式是运行时注入的）');
      }
      const antdRule = rules.find((rule) => rule.id === 'antd-x-cssinjs');
      if (!antdRule) problems.push('缺 antd-x-cssinjs 规则：首屏无样式没人告诉用户');
      else {
        if (antdRule.level !== 'warn') problems.push('antd-x-cssinjs 的级别必须是 warn（能跑，只是闪一下）');
        if (antdRule.when.ui !== 'ant-design-vue') problems.push('antd-x-cssinjs 没对准 antd');
        const modes = [...(antdRule.when.render ?? [])].sort().join(',');
        if (modes !== 'hybrid,ssg,ssr') problems.push(`antd-x-cssinjs 的 render 应为 ssr/ssg/hybrid（实际 ${modes}）`);
        if (!String(antdRule.message).includes('extractStyle')) problems.push('文案没给出 extractStyle 这条出路');
      }
      return problems;
    };

    const antd = BY_KEY.get('ui').options.find((item) => item.value === 'ant-design-vue');
    assert(antd, 'ui 组应有 ant-design-vue 候选');
    const real = { rules: OPTIONS.rules, globFor: globOf, antdCss: (antd.css ?? []).map((item) => item.path) };
    eq(audit(real), [], '覆盖边界必须被如实说明');

    // 变异对照（四条，必须各自报红 —— 否则上面的 eq 只是装饰）：
    const dropRule = (id) => audit({ ...real, rules: OPTIONS.rules.filter((rule) => rule.id !== id) });
    eq(dropRule('stylelint-x-stylus').length, 1, '变异：删掉 stylus 规则后应报一条');
    eq(
      audit({ ...real, rules: OPTIONS.rules.map((r) => (r.id === 'antd-x-cssinjs' ? { ...r, level: 'info' } : r)) }).length,
      1,
      '变异：把 antd 规则降级成 info 后应报一条',
    );
    eq(
      audit({ ...real, globFor: (pre) => (pre === 'stylus' ? '**/*.{css,styl}' : globOf(pre)) }).length,
      1,
      '变异：stylus 的 glob 真的去扫 .styl 后应报一条',
    );
    eq(
      audit({ ...real, antdCss: [...real.antdCss, 'ant-design-vue/dist/antd.css'] }).length,
      1,
      '变异：给 antd 补一条不存在的全量样式后应报一条',
    );
  });

  g.check('B37 PWA 候选：manifest 与令牌同色，SW 装得上，离线能力按渲染模式如实提示', async () => {
    // 这一条盯三类事：
    //   ① 候选里那几行 manifest 不是「顺手抄的」：name / lang 决定产物里 manifest.webmanifest
    //      的内容（模块默认取 package.json 的 name，产物里那个值也是 nuxt-shuttle），
    //      theme_color 则必须在 manifest 里写**字面量** —— manifest 吃不到 CSS 变量，
    //      抄错就是「开屏色与站点主色对不上」，肉眼可见且没有任何门禁会报。
    //   ② `navigateFallback: null` 不是可选项而是**必需项**。2026-12-05 实测（同一组选择只换
    //      渲染模式，逐份求值产物里的 sw.js）：模块默认把 navigateFallback 设成 `/`，于是
    //      sw.js 结尾写 `registerRoute(new NavigationRoute(createHandlerBoundToURL('/')))`；
    //      而 createHandlerBoundToURL 在「'/' 不在预缓存清单里」时**直接抛** non-precached-url ——
    //      SSR（precache 12 条）与 SPA（16 条）都不含 HTML，于是 SW **装不上**
    //      （浏览器报「ServiceWorker script evaluation failed」）；传 null 后两份 sw.js 都正常求值。
    //   ③ 离线能力与渲染模式强相关，且方向与直觉相反：SSR 反而最弱。precache 实测 ——
    //      SSR 12 条 / SPA 16 条（HTML 0 条）、混合 14 条（只有预渲染的 `/`）、
    //      SSG 含 `/`、`200`、`404`、`/en`。所以规则只该提示「运行时渲染」的那两种模式。
    const pwa = BY_KEY.get('modules').options.find((o) => o.value === 'pwa');
    assert(pwa, 'modules 组应有 pwa 候选');
    eq(pwa.deps, ['@vite-pwa/nuxt'], 'pwa 的 deps');
    eq(pwa.modules, ['@vite-pwa/nuxt'], 'pwa 的 modules（包名即模块名，没有单独的 nuxt 包装层）');
    eq(pwa.files, [], 'pwa 不生成文件（图标故意不由模板生成）');
    eq(pwa.css, [], 'pwa 不引样式（没有 css 槽可落）');
    includes(pwa.config, 'pwa: {', 'config 的顶层键是 pwa');
    includes(pwa.config, 'registerType: ', '要显式写 registerType（默认 prompt 会在新版本时弹出更新提示）');
    // 选项名必须是 generateSW：vite-plugin-pwa 8 已把 workbox 标成弃用（构建日志原文
    // 「You are using workbox option, which is now deprecated. Please replace workbox with
    // generateSW option」，下一个大版本移除）。写错名字**今天仍然生效**（旧键还能用，只是打警告），
    // 所以这条断言不能只验「navigateFallback 为 null」—— 否则升级到下一个大版本时
    // navigateFallback 会悄悄回到 '/'，把 2026-12-05 修掉的「SSR/SPA 的 SW 装不上」重新带回来。
    includes(pwa.config, 'generateSW: { navigateFallback: null }', '必须用 generateSW（不是已弃用的 workbox）关掉 navigateFallback：默认的 `/` 会让 SSR/SPA 的 sw.js 抛 non-precached-url、SW 装不上');
    assert(!/^\s*workbox: \{/m.test(pwa.config), '不许再用已弃用的 workbox 选项（vite-plugin-pwa 8 起弃用，下个大版本移除）');
    includes(pwa.config, "name: '我的应用'", 'manifest 的 name 不能是模板名');
    includes(pwa.config, "lang: 'zh-CN'", 'manifest 的 lang');

    // 候选的 desc 是用户在向导里唯一会读到的那句话：不能再写「可离线打开」这种无条件承诺
    // （SSR / SPA 只是装得上，离线打开仍会失败），note 里也得交代 navigateFallback 这个前提。
    assert(!/可离线打开/.test(pwa.desc), 'desc 不能无条件承诺「可离线打开」——只有 SSG / 混合模式成立');
    includes(pwa.desc, '渲染模式', 'desc 要把「能否离线」指回渲染模式');
    includes(pwa.note, 'navigateFallback', 'note 要交代候选已经关掉 navigateFallback');

    const tokens = readFileSync(
      new URL('./templates/generated/app/assets/styles/tokens.css', import.meta.url),
      'utf8',
    );
    const brand = tokens.match(/--brand-500:\s*(#[0-9a-fA-F]{6})/)?.[1];
    assert(brand, 'tokens.css 应声明 --brand-500');
    includes(pwa.config.toLowerCase(), `theme_color: '${brand.toLowerCase()}'`, 'manifest 的 theme_color 必须是 --brand-500 的字面值');

    const plan = ctxOf({ modules: ['pwa'], lintTools: [] }).plan;
    eq(plan.modules, ['@vite-pwa/nuxt'], '选中后模块进入 modules 数组');
    assert(plan.deps.includes('@vite-pwa/nuxt'), '选中后包进入依赖清单');

    const hitIds = (options, raw) => validateSelection(options, normalizeSelection(options, raw), { allowExperimental: false })
      .map((item) => item.rule);
    const rule = OPTIONS.rules.find((r) => r.id === 'pwa-x-server-render');
    assert(rule, '应有 pwa-x-server-render 规则');
    // 级别必须是 warn：运行时渲染的模式下「可安装 + 静态资源秒开」仍然成立，只是离线导航不行；
    // 写成 block 会把 PWA 从最常用的两种模式里直接摘掉，等于劝人别要这个功能。
    eq(rule.level, 'warn', 'pwa-x-server-render 的级别');
    eq([...(rule.when.render ?? [])].sort().join(','), 'spa,ssr', '规则只看「运行时渲染」的两种模式（SSG 与混合会把 HTML 放进预缓存，实测可离线）');
    includes(rule.message, '出路：', '提示里要给出可操作的出路');
    includes(rule.message, 'navigateFallback', '提示要解释「已关掉 navigateFallback」这一前提');
    includes(rule.message, 'precache', '提示要点名「清单里没有 HTML」这个真因');
    includes(rule.message, 'non-precached-url', '提示要点名默认 navigateFallback 会让 sw.js 抛的具体错误');

    assert(hitIds(OPTIONS, { modules: ['pwa'], render: 'ssr' }).includes('pwa-x-server-render'), 'SSR 下必须提示离线打开会失败');
    assert(hitIds(OPTIONS, { modules: ['pwa'], render: 'spa' }).includes('pwa-x-server-render'), 'SPA 下同样没有 HTML 进清单，必须提示');
    for (const render of ['ssg', 'hybrid']) {
      eq(
        hitIds(OPTIONS, { modules: ['pwa'], render }).filter((id) => id === 'pwa-x-server-render'),
        [],
        `${render} 下不该提示（实测 sw.js 里有 '/'，预缓存也含它）`,
      );
    }

    // 变异对照（方向相反的两条）：
    //   ① 把 when.render 改成只认 ssg → SSR/SPA 都必须失配，证明上面那两条真的在看选择；
    //   ② 把候选里的 navigateFallback: null 抠掉 → 静态断言必须报红，证明它真的被盯着。
    const mutated = {
      ...OPTIONS,
      rules: OPTIONS.rules.map((r) => (r.id === 'pwa-x-server-render' ? { ...r, when: { ...r.when, render: 'ssg' } } : r)),
    };
    eq(
      hitIds(mutated, { modules: ['pwa'], render: 'ssr' }).filter((id) => id === 'pwa-x-server-render'),
      [],
      '变异：规则不再匹配 ssr 时应失配',
    );
    const withoutNull = pwa.config.replace(/[^\n]*generateSW: \{ navigateFallback: null \},?/, '');
    assert(!withoutNull.includes('generateSW: { navigateFallback: null }'), '变异：把那行抠掉后，「必须有 navigateFallback: null」这条断言应失配');
    // 第二处变异：改回已弃用的旧键（值仍是 null）→ 「不许用 workbox」那条必须报红。
    const backToWorkbox = pwa.config.replace('generateSW: { navigateFallback: null }', 'workbox: { navigateFallback: null }');
    assert(/^\s*workbox: \{/m.test(backToWorkbox), '变异：换回旧键时「不许用 workbox」这条判据应能命中（否则它只是装饰）');

    // 走一遍真引擎：模块包写在 deps 里但没进 modules 区间，产物就是「装了没启用」，
    // 症状是构建完没有 sw.js，且不报任何错。
    const dir = freshRepo('b37');
    const { code, out } = await initRepo(dir, { ui: 'none', modules: ['pwa'], lintTools: [], engineering: [], render: 'ssg' });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const productConfig = readText(dir, 'nuxt.config.ts');
    includes(productConfig, "'@vite-pwa/nuxt'", '产物 nuxt.config.ts 的 modules 里要有 @vite-pwa/nuxt');
    const moduleOptions = productConfig.match(
      /\/\/ >>> TEMPLATE:MODULE_OPTIONS\n([\s\S]*?)\n\s*\/\/ <<< TEMPLATE:MODULE_OPTIONS/,
    )?.[1] ?? '';
    includes(moduleOptions, 'pwa: {', '产物 MODULE_OPTIONS 里要落盘 pwa 段');
    includes(moduleOptions, 'navigateFallback: null', '产物里必须带着这一行（否则默认的 `/` 会让 SSR/SPA 的 SW 装不上）');
    includes(moduleOptions, "theme_color: '#", 'manifest 的 theme_color 要落盘');
  });

  g.check('B38 格式规则卡改了值，收尾必须说「规则变了、源码没变」', async () => {
    // 为什么要有这一条：引导页第三列的缩进 / 引号 / 分号 / 行宽只写进配置文件，而**基线源码
    // 固定是默认形态**（引擎零依赖，带不了格式化器）。于是把规则卡改成非默认值之后，
    // 刚生成的产物一跑检查就满屏报错 —— 而报的全是基线文件，与用户写的代码无关。
    // 2026-12-05 实测（/tmp 真装依赖）：eslintIndent=4 + eslintQuotes=double + eslintSemi=false
    // → `pnpm lint` 111 个 error（lint 是 gates 的一条，等于出生即门禁红），`lint:fix` 后归零；
    // prettierQuotes=double + printWidth=80 → `format:check` 报 8 个文件，`format` 后归零。
    // 引擎能做的是**在收尾时说清该跑哪条**，这条断言盯的就是那句话不许消失/说错工具。
    const hints = engineInternals.styleCardHints;

    // 默认值：一个字都不该说（否则每次初始化都多一条噪音，用户很快就学会无视所有提示）
    eq(hints({ lintTools: ['eslint'] }), [], '默认规则卡不该有提示（默认值就是基线源码的写法）');
    eq(hints({ lintTools: [] }), [], '没勾任何工具时不该有提示');
    eq(hints({ lintTools: ['eslint', 'prettier'], prettierIndent: '2' }), [], '只给默认值时同样不该有提示');

    // ① ESLint 管格式的路径（Prettier 关掉时那三条规则才生成）
    const eslintHint = hints({ lintTools: ['eslint'], eslintIndent: '4', eslintQuotes: 'double', eslintSemi: 'false' });
    eq(eslintHint.length, 1, '三项都改了也只该有一条提示（分三条会淹没在同一段输出里）');
    includes(eslintHint[0], '缩进 4 空格', '提示要把用户选的值念出来，别只说「你的选择」');
    includes(eslintHint[0], '双引号', '同上：引号');
    includes(eslintHint[0], '不写分号', '同上：分号');
    includes(eslintHint[0], 'pnpm run lint:fix', '要给出能直接跑的命令');
    includes(eslintHint[0], '基线源码', '要说明「变的是规则、不是源码」，否则用户会以为初始化坏了');

    // ② Prettier 管格式的路径：此时 ESLint 的格式规则根本不会生成（eslint-config-prettier 关掉它们），
    //    所以提示必须指向 format，不能指向 lint:fix —— 说错工具等于让人白跑一趟。
    const prettierHint = hints({ lintTools: ['eslint', 'prettier'], eslintIndent: '4', prettierPrintWidth: '80' });
    eq(prettierHint.length, 1, '只该有一条（ESLint 那侧被 prettier 关掉了，不该同时提示 lint:fix）');
    includes(prettierHint[0], 'pnpm run format', '开 Prettier 时要指向 format');
    assert(!prettierHint[0].includes('lint:fix'), '开 Prettier 时不能提示 lint:fix（那三条规则此时不存在）');
    includes(prettierHint[0], '行宽 80', '行宽也算格式规则，改小/改大会重新折行');

    // ③ Stylelint：独立开关与「Sass / Less 自带」两条来路都要认（与 renderPackageScripts 同判据）
    const stylelintHint = hints({ lintTools: ['stylelint'], stylelintIndent: 'tab' });
    eq(stylelintHint.length, 1, 'Stylelint 缩进改过要给一条提示');
    includes(stylelintHint[0], 'pnpm run lint:style:fix', 'Stylelint 的出路是 lint:style:fix');
    eq(
      hints({ lintTools: [], preprocessor: 'sass', stylelintIndent: '4' }).length,
      1,
      'Sass 不勾 Stylelint 开关也会生成 lint:style，这条来路同样要提示',
    );

    // 走一遍真引擎：提示必须真的出现在收尾输出里（纯函数返回了、但没接到 runInit 上是最容易犯的错）
    const dir = freshRepo('b38');
    const { code, out } = await initRepo(dir, {
      ui: 'none', modules: [], engineering: [], render: 'ssr',
      lintTools: ['eslint'], eslintIndent: '4', eslintQuotes: 'double', eslintSemi: 'false',
    });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    includes(out.text('note'), 'pnpm run lint:fix', '收尾输出里要有那条提示');

    // 变异对照：把规则卡改回默认值 → 同一段代码必须不再提示（证明它真的在读选择，而不是永远打印）
    const plain = freshRepo('b38-plain');
    const mutation = await initRepo(plain, {
      ui: 'none', modules: [], engineering: [], render: 'ssr', lintTools: ['eslint'],
    });
    eq(mutation.code, 0, '默认选择的初始化退出码');
    assert(!mutation.out.text('note').includes('lint:fix'), '变异：规则卡回到默认值后不该再提示');
  });

  g.check('B39 表单校验候选：模块自动导入要真的挂上，且不引样式、不抢 config 键', async () => {
    // 为什么要有这一条：`modules` 组不参与矩阵枚举（矩阵只枚举四个单选组），所以「只装包、
    // 没注册成模块」这类错法跑 matrix 看不出来 —— 症状是构建日志干净、`useForm` 却是 undefined
    // （自动导入没挂上），直到用户写第一行表单才炸。2026-12-05 实测（隔离目录 prepare + 产物
    // `nuxi generate`）：`@vee-validate/nuxt@4.15.1` 的 setup 只做 addImports / addComponent /
    // addMjsAlias，prepare 后 `.nuxt/imports.d.ts` 有 useForm 等 21 个组合式函数、
    // `components.d.ts` 有 Form / Field / FieldArray / ErrorMessage；`<Field name="email">`
    // 在预渲染 HTML 里落成 `<input type="email" name="email">`，说明 SSR 阶段不依赖浏览器 API。
    const forms = BY_KEY.get('modules').options.find((o) => o.value === 'vee-validate');
    assert(forms, 'modules 组应有 vee-validate 候选');

    // 判据写成纯函数：真候选用它，下面两条变异也用它（改坏候选 → 同一组判据必须报红）。
    const audit = (cand, plan) => {
      const problems = [];
      if (!(cand.deps ?? []).includes('vee-validate')) {
        problems.push('deps 缺 vee-validate：addImports 按包名从产物根解析，pnpm 的隔离布局下拿不到传递依赖');
      }
      if (!(cand.devDeps ?? []).includes('@vee-validate/nuxt')) problems.push('devDeps 缺 @vee-validate/nuxt（它只在构建期用）');
      if (!(cand.modules ?? []).includes('@vee-validate/nuxt')) problems.push('modules 缺 @vee-validate/nuxt：包装了也不会启用');
      if ((cand.files ?? []).length) problems.push('不该生成文件（模块自带 autoImports，不需要插件文件）');
      if ((cand.css ?? []).length) problems.push('不该引样式（这套组件没有内置 CSS）');
      if (cand.config) problems.push('不该有 config 段：MODULE_OPTIONS 的顶层键全局共享，同选时会撞（B13）');
      if (!plan.modules.includes('@vee-validate/nuxt')) problems.push('plan.modules 里没有模块');
      if (plan.deps.includes('@vee-validate/nuxt')) problems.push('构建期模块不该进运行时 deps');
      if (!plan.deps.includes('vee-validate')) problems.push('plan.deps 里没有 vee-validate');
      return problems;
    };

    const solo = ctxOf({ modules: ['vee-validate'], lintTools: [] }).plan;
    eq(audit(forms, solo), [], '候选字段与计划自洽');

    // 多选组矩阵枚举不到，所以按选择构造一遍：与另一个多选候选同勾时，模块数组按**声明序**排
    const withPwa = ctxOf({ modules: ['vee-validate', 'pwa'], lintTools: [] }).plan;
    eq(withPwa.modules, ['@vite-pwa/nuxt', '@vee-validate/nuxt'], '两个候选同选时模块按声明序（pwa 在前）');
    eq(withPwa.deps.filter((d) => d === 'vee-validate').length, 1, 'vee-validate 只出现一次');

    // 变异对照一：漏写 modules（最常见的错法：以为装了包就等于启用）
    const dropped = audit(
      { ...forms, modules: [] },
      { ...solo, modules: solo.modules.filter((m) => m !== '@vee-validate/nuxt') },
    );
    assert(dropped.some((p) => p.includes('modules 缺')), `变异：漏写 modules 必须被抓到（实际 ${JSON.stringify(dropped)}）`);
    // 变异对照二：顺手加一个 config 段（看起来更贴心，实际会抢 MODULE_OPTIONS 的顶层键）
    const extra = audit({ ...forms, config: 'veeValidate: {}' }, solo);
    assert(extra.some((p) => p.includes('config')), `变异：多写 config 段必须被抓到（实际 ${JSON.stringify(extra)}）`);

    // 走一遍真引擎：「装了没启用」在产物里只有一处证据 —— TEMPLATE:MODULES 区间。
    const dir = freshRepo('b39');
    const { code, out } = await initRepo(dir, {
      ui: 'none', modules: ['vee-validate'], engineering: [], lintTools: [], render: 'ssr',
    });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const productConfig = readText(dir, 'nuxt.config.ts');
    includes(productConfig, "'@vee-validate/nuxt'", '产物的 modules 区间里要出现模块名');
    // `--skip-install` 不写 package.json 的依赖（既有语义：真正的依赖由 install 阶段的 pnpm add 落盘），
    // 所以这里读快照里记下的计划 —— verify 第 11 项也是靠它判断「装了没装」。
    const snapshot = JSON.parse(readText(dir, 'template.config.json'));
    assert(snapshot.plan.deps.includes('vee-validate'), '计划里的运行时依赖要有 vee-validate');
    assert(snapshot.plan.devDeps.includes('@vee-validate/nuxt'), '计划里模块要落在 devDeps');
    assert(!snapshot.plan.deps.includes('@vee-validate/nuxt'), '模块不该同时进运行时 deps');
    const moduleOptions = productConfig.match(/>>> TEMPLATE:MODULE_OPTIONS\n([\s\S]*?)<<< TEMPLATE:MODULE_OPTIONS/)?.[1] ?? '';
    assert(!moduleOptions.includes('veeValidate'), 'MODULE_OPTIONS 区间里不该有 veeValidate 段（候选没有 config）');

    // 官方示例的写法在严格模式下过不了类型检查（2026-12-05 实测 TS2322，运行时正常）：
    // `ts-strict` 是默认勾选项，所以这对组合必须有提示，而且只在这对组合里出现 ——
    // 没勾严格模式就没有 typecheck 要过，提示只会变成噪音。
    const strictHit = validateSelection(OPTIONS, normalizeSelection(OPTIONS, { modules: ['vee-validate'], engineering: ['ts-strict'] })).find(
      (hit) => hit.rule === 'vee-validate-x-ts-strict',
    );
    assert(strictHit, '表单校验 + 严格模式应命中写法提示');
    eq(strictHit.level, 'warn', '这是写法提示，不是阻断（运行时确实能跑）');
    includes(strictHit.message, 'TS2322', '提示要带出真实错误码，用户才能和自己看到的对上号');
    includes(strictHit.message, '() => onSubmit()', '要给一种能直接抄的写法');
    includes(strictHit.message, '@submit.prevent', '要给出第二种写法（原生表单承接）');
    const withoutStrict = validateSelection(OPTIONS, normalizeSelection(OPTIONS, { modules: ['vee-validate'], engineering: ['test'] }));
    assert(
      !withoutStrict.some((hit) => hit.rule === 'vee-validate-x-ts-strict'),
      '不勾严格模式时不该提示（没有类型检查要过）',
    );
  });

  g.check('B40 模板不得随带由 SEO 模块接管的静态文件（public/robots.txt、sitemap.xml）', async () => {
    // 为什么要有这一条：`@nuxtjs/seo` 会把 `@nuxtjs/robots` 一起装进来，后者在 setup 阶段
    // **读走**项目里的 `public/robots.txt`（合并进配置），然后把它**改名**成 `public/_robots.txt`，
    // 理由是「静态资源」与「Nitro 路由」不能同时提供 /robots.txt（模块源码里那次 rename + warn）。
    // 后果：选了 seo 的产物第一次 `pnpm dev` / `pnpm build` 就把一个**被 git 跟踪的文件改名** ——
    // 用户一行都没改，`git status` 里却冒出 `D public/robots.txt` 与 `?? public/_robots.txt`
    // （2026-12-05 在 /tmp 真产物里实测，构建日志同时打印 `Your robots.txt file was moved …`）。
    // 而那份静态文件的内容是「User-Agent: * / Disallow:」，与「没有这个文件」完全等价；
    // 选了 seo 之后 robots 由模块生成：SSR 是 Nitro 路由（实测带 `Sitemap:` 行），
    // SSG 会预渲染成 `.output/public/robots.txt`（实测同样带 `Sitemap:`），静态那份纯属多余。
    // 所以模板不再随带它；这条断言防的是「觉得少个文件不好看又加回来」。
    const MODULE_OWNED = /^public\/(robots\.txt|sitemap\.xml)$/;
    const audit = (files) => files.map((f) => String(f).replaceAll('\\', '/')).filter((f) => MODULE_OWNED.test(f));

    // 正向：模板本体 public/ 下只有 favicon（robots / sitemap 交给模块生成）
    const publicFiles = readdirSync(join(TEMPLATE_ROOT, 'public')).map((name) => `public/${name}`);
    eq(audit(publicFiles), [], '模板的 public/ 下不该有 robots.txt / sitemap.xml（SEO 模块会接管并改名）');
    assert(publicFiles.includes('public/favicon.ico'), 'favicon 仍应在 —— 否则说明这条断言根本没读到目录');

    // 候选同样不许声明这类文件：候选的 files 会原样落盘，等于把冲突搬进产物
    const declared = [];
    for (const group of OPTIONS.groups) {
      for (const item of group.options) {
        for (const file of item.files ?? []) {
          if (audit([file]).length) declared.push(`${item.value}: ${file}`);
        }
      }
    }
    eq(declared, [], '没有候选声明 public/robots.txt 或 public/sitemap.xml');

    // 变异一：假候选的 files 里塞进 robots.txt —— 同一组判据必须报出来
    eq(audit(['public/robots.txt']), ['public/robots.txt'], '变异：候选声明 robots.txt 必须被抓到');
    // 变异二：模板目录里出现 robots.txt（正是本轮之前的状态）
    eq(audit([...publicFiles, 'public/robots.txt']), ['public/robots.txt'], '变异：模板带 robots.txt 必须被抓到');
    // 反向对照：favicon 这类真正的静态资源不该被这条判据误伤
    eq(audit(['public/favicon.ico', 'public/images/logo.png']), [], '无关静态资源不该被拦');
  });

  g.check('B41 勾了 ESLint 却没勾严格模式：收尾必须说清 lint 会红在哪、怎么修', async () => {
    // 实测背景（2026-12-05 /tmp 真装依赖：element-plus + less + ssg + eslint/prettier，未勾 ts-strict）：
    // 产物里没有 `typescript` 包 → `@nuxt/eslint-config` 的 `isPackageExists('typescript')` 为假 →
    // TS 解析器整块不挂 → `app/stores/app.ts` 报 `Parsing error: Unexpected token :`，`pnpm lint` 退 1；
    // 而 `lint` 正是 `pnpm gates` 的一条。同一个产物里 `pnpm add -D typescript@^5.9.0` 之后复跑 lint = 0
    // （`pnpm add` 会触发 postinstall 的 `nuxt prepare`，`.nuxt/eslint.config.mjs` 随之重新生成）。
    const hints = engineInternals.lintToolchainHints;

    const likely = hints({ lintTools: ['eslint', 'prettier'], engineering: ['test'] });
    eq(likely.length, 1, '勾了 eslint 但没勾 ts-strict 时要有且只有一条提示');
    includes(likely[0], 'typescript@^5.9.0', '要给能直接跑的命令');
    includes(likely[0], 'Parsing error', '要点名真实报错，用户才能和自己看到的对上号');
    includes(likely[0], 'pnpm run gates', '要说明它连带让门禁红（lint 是 gates 的一条）');
    includes(likely[0], '别装默认版本', '必须提醒「别直接 pnpm add typescript」—— 默认落 7.x，一样红');

    // 不该提示的组合：勾了严格模式（自带 typescript）/ 根本没勾 ESLint
    eq(hints({ lintTools: ['eslint'], engineering: ['ts-strict'] }), [], '勾了严格模式就没有这个问题');
    eq(hints({ lintTools: ['prettier'], engineering: ['test'] }), [], '不勾 ESLint 就没有 TS 解析器这回事');
    eq(hints({ lintTools: [], engineering: [] }), [], '什么都没勾时不打扰');

    // 走一遍真引擎：提示必须真的出现在收尾输出里（纯函数返回了但没接上是最容易犯的错）
    const dir = freshRepo('b41');
    const { code, out } = await initRepo(dir, {
      ui: 'none', modules: [], engineering: ['test'], lintTools: ['eslint'], render: 'ssr',
    });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    includes(out.text('note'), 'typescript@^5.9.0', '收尾输出里要有那条提示');

    // 变异对照：同一份代码，勾上严格模式后必须不再提示
    const strictDir = freshRepo('b41-strict');
    const strict = await initRepo(strictDir, {
      ui: 'none', modules: [], engineering: ['ts-strict'], lintTools: ['eslint'], render: 'ssr',
    });
    eq(strict.code, 0, '勾了严格模式的初始化退出码');
    assert(!strict.out.text('note').includes('typescript@^5.9.0'), '变异：勾上严格模式后不该再提示');
  });

  g.check('B42 预处理器必须带一个没有平台地板的编译器（Sass 走 dart-sass，不用 sass-embedded）', async () => {
    // 实测背景（2026-12-05，本机 macOS 13）：`sass` 候选原先把 `sass-embedded` 写成 devDep。
    // 它能**安装成功**，但内置的原生二进制要求 macOS 14 / glibc 2.28 以上：
    //   node -e "require('sass-embedded').compileString('a{color:red}')"
    //   → VM initialization failed: Current Mac OS X version 13.0 is lower than minimum supported version 14.0
    // 而 Vite 只在真正编译 CSS 时才触达它，于是用户看到的是
    //   [plugin vite:css] app/assets/styles/tokens.scss
    //   Error: [sass] Dispatcher closed before compilation completed
    // `pnpm build` 退 1 —— 既不是 Sass 语法错，也不是依赖没装，用户无从下手。
    // 换成纯 JS 的 dart-sass（包名就是 `sass`）之后，同一台机器上 `pnpm install` + `pnpm build` 全绿
    // （实测 14.2s 完成，含 UnoCSS / element-plus / security / pwa / seo），代价只是 CSS 编译慢一点。
    // 所以「预处理器候选声明哪个编译器」不是随便写的字段，它是产物能不能在这台机器上构建的决定因素。
    const FLOORED = new Set(['sass-embedded']); // 已知带原生二进制 / 平台地板的编译器
    const audit = (groups) => {
      const offenders = [];
      for (const group of groups) {
        for (const item of group.options) {
          for (const dep of [...(item.deps ?? []), ...(item.devDeps ?? [])]) {
            const name = String(dep).replace(/@[^@/]*$/, '');
            if (FLOORED.has(name)) offenders.push(`${item.value}: ${dep}`);
          }
        }
      }
      return offenders;
    };

    eq(audit(OPTIONS.groups), [], '没有候选把带平台地板的编译器列为依赖');

    // 正向：sass 候选必须真的声明 dart-sass —— 否则「选了 Sass 却没有编译器」会被引擎静默放过
    const sass = BY_KEY.get('preprocessor').options.find((item) => item.value === 'sass');
    assert(sass.devDeps.includes('sass'), 'sass 候选的 devDeps 要含 sass（dart-sass）');
    includes(sass.note, 'dart-sass', 'note 要让用户知道装的是哪个实现（换回 sass-embedded 的人得知道代价）');

    // 计划层：候选字段写对了却没收进 plan 是最容易犯的错
    const plan = ctxOf({ preprocessor: 'sass' }).plan;
    assert(plan.devDeps.includes('sass'), '计划的 devDeps 要含 sass');
    assert(!plan.devDeps.includes('sass-embedded'), '计划里不该出现 sass-embedded');

    // 变异对照：把 sass 换回 sass-embedded，audit 必须报出来（判据真的在看这个字段）
    const mutated = OPTIONS.groups.map((group) => {
      if (group.key !== 'preprocessor') return group;
      return {
        ...group,
        options: group.options.map((item) => {
          if (item.value !== 'sass') return item;
          return { ...item, devDeps: item.devDeps.map((dep) => (dep === 'sass' ? 'sass-embedded' : dep)) };
        }),
      };
    });
    eq(audit(mutated), ['sass: sass-embedded'], '变异：换回 sass-embedded 必须被抓到');
  });

  g.check('B43 「SEO 套件 + SPA」的提示必须说清哪一块真的还在工作', async () => {
    // 实测背景（2026-12-05 /tmp 真产物：element-plus + sass + unocss + spa + seo/security/pwa/device…）：
    // `pnpm dev` 启动日志里同时出现三条警告，全部来自「SSR 被关掉」：
    //   [@nuxtjs/og-image]  WARN  Nuxt OG Image is enabled but SSR is disabled.
    //   [nuxt-schema-org]   WARN  You are using Schema.org with SSR disabled. This is not recommended, …
    //   [nuxt-seo-utils]    WARN  Rendering configuration issues: SSR is disabled for indexable pages matching /**
    // 而 robots.txt / sitemap_index.xml / __sitemap__/ 仍然照常工作（Nitro 路由，`pnpm generate` 也落盘），
    // `pnpm generate` 的 .output/public 里却没有 llms.txt / index.md（它们需要预渲染出来的正文）。
    // 这条规则原本写着「sitemap、结构化数据仍然有效」—— 后半句与实测相反（结构化数据只在 hydration
    // 之后进 DOM，模块自己都在警告），正是这一轮要修掉的：规则的文案会直接变成用户的预期。
    const hits = (raw) => validateSelection(OPTIONS, normalizeSelection(OPTIONS, raw), { allowExperimental: false });
    const hitOf = (raw) => hits(raw).filter((item) => item.rule === 'spa-x-seo');

    eq(hitOf({ modules: ['seo'], render: 'spa' }).length, 1, 'seo + spa 要命中且只命中一次');
    eq(hitOf({ modules: ['seo'], render: 'ssr' }), [], 'seo + ssr 不该命中');
    eq(hitOf({ modules: ['seo'], render: 'ssg' }), [], 'seo + ssg 不该命中（预渲染有真实 HTML）');
    eq(hitOf({ modules: ['seo'], render: 'hybrid' }), [], 'seo + hybrid 走的是 seo-x-hybrid，不该重复命中');
    eq(hitOf({ render: 'spa' }), [], '没勾 seo 时不该命中');
    // 同一对组合不许有第二条规则在说同一件事（本轮差点重复添加一条 when 完全相同的 seo-x-spa）
    const sameWhen = OPTIONS.rules.filter(
      (item) => JSON.stringify(item.when) === JSON.stringify({ render: 'spa', modules: ['seo'] }),
    );
    eq(sameWhen.map((item) => item.id), ['spa-x-seo'], 'spa × seo 只能有一条规则');

    const rule = OPTIONS.rules.find((item) => item.id === 'spa-x-seo');
    eq(rule.level, 'warn', 'spa-x-seo 的级别');
    // 文案必须点名用户真的会在日志里看到的那几句，否则他没法把提示和自己看到的东西对上号
    includes(rule.message, 'Schema.org with SSR disabled', '要引用 schema-org 的真实警告');
    includes(rule.message, 'Nuxt OG Image is enabled but SSR is disabled', '要引用 og-image 的真实警告');
    includes(rule.message, 'indexable pages matching', '要引用 seo-utils 的真实警告');
    includes(rule.message, 'robots.txt', '要说清哪一块仍然可用，避免用户误以为整套 SEO 失效');
    includes(rule.message, 'llms.txt', '要点明静态导出缺的是哪类文件');
    assert(!rule.message.includes('结构化数据）仍然有效'), '不许再声称结构化数据仍然有效（实测空转）');

    // 变异对照：把 when 的 render 改成 ssg —— 上面的正向断言必须立刻红
    const mutated = {
      ...OPTIONS,
      rules: OPTIONS.rules.map((item) => (item.id === 'spa-x-seo' ? { ...item, when: { ...item.when, render: 'ssg' } } : item)),
    };
    const mutatedHits = validateSelection(mutated, normalizeSelection(mutated, { modules: ['seo'], render: 'spa' }), {
      allowExperimental: false,
    }).filter((item) => item.rule === 'spa-x-seo');
    eq(mutatedHits, [], '变异：when 改错后不该再命中 spa');
  });

  g.check('B44 Toast 候选：模块走子路径、样式只声明一次，且不许悄悄多推一份', async () => {
    // 为什么要有这一条：`modules` 组不参与矩阵枚举，所以「装了但没注册 / 注册错入口」这类错法
    // 跑 matrix 看不出来。vue-sonner 的坑在于**包名与模块名不是同一个字符串**：
    //   exports['.']      → 库本体（toast / Toaster / useToast）
    //   exports['./nuxt'] → 官方 Nuxt 模块（defineNuxtModule）
    // 写成 modules: ['vue-sonner'] 会去安装库本体，defineNuxtModule 根本没跑 →
    // `<Toaster>` 不注册、`$toast` 不注入，构建却一切正常。
    //
    // 第二个坑是样式来源重复：模块默认 `css: true`，在 setup 阶段把
    // 'vue-sonner/style.css' 推进 nuxt.options.css，而 css 槽已经声明了同一份入口。
    // 2026-12-05 在 /tmp 真产物里实测（element/vue-sonner 2.0.9 + nuxt 4.7）：
    // 候选写 `vueSonner: { css: false }` 与完全不写 config 段，构建产物**逐字节相同**
    // （同一个 entry-*.css 哈希、62 条 `[data-sonner-toast]` 规则）—— Nuxt 对 css 数组里
    // 相同的字符串做了去重，所以「关掉模块注入」这件事没有收益，反而多一个会跟别的候选
    // 抢 MODULE_OPTIONS 顶层键的 config 段（B13）。结论：零 config 段 + 一处 css 槽。
    const modules = BY_KEY.get('modules').options;
    const sonner = modules.find((o) => o.value === 'sonner');
    assert(sonner, 'modules 组应有 sonner 候选');

    const audit = (cand, plan) => {
      const problems = [];
      if (!(cand.deps ?? []).includes('vue-sonner')) problems.push('deps 缺 vue-sonner：产物要能 import { toast }');
      if (!(cand.modules ?? []).includes('vue-sonner/nuxt')) {
        problems.push('modules 缺 vue-sonner/nuxt：只装包不注册模块，<Toaster> 与 $toast 都不会出现');
      }
      if ((cand.modules ?? []).includes('vue-sonner')) problems.push('modules 不能写包名本体：那是库，不是 Nuxt 模块');
      if ((cand.devDeps ?? []).length) problems.push('devDeps 该为空：模块与运行时是同一个包');
      if ((cand.files ?? []).length) problems.push('不该生成文件（模块自带 addComponent / addPlugin）');
      if (cand.config) problems.push('不该有 config 段：css 去重已由 Nuxt 完成，多一个顶层键只增加撞键（B13）');
      const css = cand.css ?? [];
      if (css.length !== 1) problems.push(`css 只该声明一处入口（实际 ${css.length} 处）`);
      else {
        if (css[0].path !== 'vue-sonner/style.css') problems.push('css 入口要指向 vue-sonner/style.css（库的 exports 里就是它）');
        if (css[0].slot !== 'ui') problems.push('css 槽要是 ui：它是组件库样式，不能排到业务 main.css 之后');
      }
      if (!plan.modules.includes('vue-sonner/nuxt')) problems.push('plan.modules 里没有模块');
      if (!plan.deps.includes('vue-sonner')) problems.push('plan.deps 里没有 vue-sonner');
      if ((plan.cssEntries ?? []).filter((e) => String(e).includes('vue-sonner')).length !== 1) {
        problems.push('计划的 css 入口里 vue-sonner 只该出现一次');
      }
      return problems;
    };

    const solo = ctxOf({ modules: ['sonner'], lintTools: [] }).plan;
    eq(audit(sonner, solo), [], '候选字段与计划自洽');

    // 多选组矩阵枚举不到，按选择构造：与另一个多选候选同勾时按**声明序**排，且不重复
    const withForms = ctxOf({ modules: ['vee-validate', 'sonner'], lintTools: [] }).plan;
    eq(withForms.modules, ['@vee-validate/nuxt', 'vue-sonner/nuxt'], '两个候选同选时模块按声明序');
    eq(withForms.deps.filter((d) => d === 'vue-sonner').length, 1, 'vue-sonner 只出现一次');
    eq(withForms.cssEntries.filter((e) => String(e).includes('vue-sonner')).length, 1, 'css 入口不重复');

    // 变异对照一：把 modules 写成包名本体（最像「装了就行」的错法）
    const wrongEntry = audit({ ...sonner, modules: ['vue-sonner'] }, solo);
    assert(wrongEntry.some((p) => p.includes('modules 缺')), `变异：写包名本体必须被抓到（实际 ${JSON.stringify(wrongEntry)}）`);
    // 变异对照二：顺手把模块自带的 css 注入也留一份声明（重复入口）
    const doubleCss = audit({ ...sonner, css: [...sonner.css, { path: 'vue-sonner/style.css', slot: 'ui' }] }, solo);
    assert(doubleCss.some((p) => p.includes('一处入口')), `变异：重复声明样式入口必须被抓到（实际 ${JSON.stringify(doubleCss)}）`);
    // 变异对照三：顺手加一个 config 段（看起来更贴心，实际会抢顶层键）
    const extraConfig = audit({ ...sonner, config: 'vueSonner: { css: false }' }, solo);
    assert(extraConfig.some((p) => p.includes('config')), `变异：多写 config 段必须被抓到（实际 ${JSON.stringify(extraConfig)}）`);

    // 走一遍真引擎：模块串必须原样落进 TEMPLATE:MODULES，且不许在 MODULE_OPTIONS 里多出一段
    const dir = freshRepo('b44');
    const { code, out } = await initRepo(dir, {
      ui: 'none', modules: ['sonner'], engineering: [], lintTools: [], render: 'ssr',
    });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const productConfig = readText(dir, 'nuxt.config.ts');
    includes(productConfig, "'vue-sonner/nuxt'", '产物的 modules 区间里要有子路径模块名');
    includes(productConfig, 'vue-sonner/style.css', '产物的 css 区间里要有样式入口');
    const moduleOptions = productConfig.match(/>>> TEMPLATE:MODULE_OPTIONS\n([\s\S]*?)<<< TEMPLATE:MODULE_OPTIONS/)?.[1] ?? '';
    assert(!moduleOptions.includes('vueSonner'), 'MODULE_OPTIONS 区间里不该有 vueSonner 段（候选零 config）');
    const snapshot = JSON.parse(readText(dir, 'template.config.json'));
    eq(snapshot.plan.deps, ['vue-sonner'], '计划里的运行时依赖只有 vue-sonner');
    eq(snapshot.plan.devDeps, [], '计划里不该有 devDeps（模块与运行时同包）');
  });

  g.check('B45 收尾提示与校验文案里的命令必须跟着包管理器走（npm 产物不能说 pnpm）', async () => {
    // 为什么要有这一条：这些提示是给用户**复制粘贴**的。2026-12-05 实测（/tmp 的 npm 产物：
    // 删掉 pnpm-lock.yaml、放一份 package-lock.json 后 `init --skip-install`）：
    //   · 收尾提示印的是「产物里跑一次 `pnpm add -D typescript@^5.9.0`」；
    //   · verify 第 11 项 SKIP 印的是「装完再跑一次 `pnpm verify`」。
    // 那个仓库里没有 pnpm-lock.yaml：照抄的两种结局，要么 command not found，
    // 要么机器上恰好有全局 pnpm，在没有 workspace 的目录里凭空建出一份装错位置的依赖。
    // 现有断言都在 pnpm 上下文里跑，所以这类「写死管理器」只有换一台机器 / 换一种 lockfile 才暴露。
    const hints = engineInternals.lintToolchainHints;
    const style = engineInternals.styleCardHints;
    const sel = { lintTools: ['eslint'], engineering: [] };

    // ① 纯函数：两个分支各出一份，互不串味；不传 lockfile 时行为与以前一致（pnpm）
    const npmHint = hints(sel, 'npm');
    includes(npmHint[0], 'npm run lint', 'npm 分支要能跑 npm run lint');
    includes(npmHint[0], 'npm install -D typescript@^5.9.0', 'npm 分支的补装命令');
    assert(!npmHint[0].includes('pnpm'), `npm 分支里不该出现 pnpm：${npmHint[0]}`);
    const pnpmHint = hints(sel, 'pnpm');
    includes(pnpmHint[0], 'pnpm run lint', 'pnpm 分支照旧');
    includes(pnpmHint[0], 'pnpm add -D typescript@^5.9.0', 'pnpm 分支的补装命令');
    eq(hints(sel), pnpmHint, '不传第二个参数时按 pnpm 出（老调用点不该被改动影响）');

    const styleNpm = style({ lintTools: ['eslint'], preprocessor: 'none', eslintIndent: '4' }, 'npm');
    eq(styleNpm.length, 1, '格式规则卡在 npm 下也要有一条提示');
    includes(styleNpm[0], 'npm run lint:fix', '格式规则卡的出路也要跟着管理器');
    assert(!styleNpm[0].includes('pnpm'), `npm 分支的格式提示里不该出现 pnpm：${styleNpm[0]}`);

    // ② 真引擎：npm 仓库跑一次初始化，收尾输出里那条提示必须是 npm 版本
    const dir = freshNpmRepo('b45');
    const { code, out } = await initRepo(dir, {
      ui: 'none', modules: [], engineering: ['test'], lintTools: ['eslint'], render: 'ssr',
    });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const notes = out.text('note');
    includes(notes, 'npm install -D typescript@^5.9.0', '收尾提示要给 npm 的补装命令');
    assert(!/pnpm (add|run|install)/.test(notes), `npm 产物的收尾不该出现 pnpm 命令：${notes}`);
    // 旁证：产物确实是 npm 路径（下面第 11 项据此出命令）
    eq(JSON.parse(readText(dir, 'template.config.json')).plan.lockfile, 'npm', '这份产物应该按 npm 记账');

    // ③ 校验文案：第 11 项因 --skip-install 跳过时，「补跑」命令同理
    const { out: vout, promise } = verifyRepo(dir);
    eq(await promise, 0, `verify 退出码（${vout.text('error')}）`);
    const vtext = vout.text();
    includes(vtext, 'SKIP 11', '第 11 项应跳过（--skip-install）');
    includes(vtext, 'npm run verify', '补跑命令要按产物自己的包管理器写');
    assert(!vtext.includes('pnpm verify'), `npm 产物里不该出现 pnpm verify：${vtext}`);

    // ④ 第 12 项的漂移解法同理（纯函数，避免为了测一句文案真去装一遍依赖）
    const drift = verifyInternals.typecheckDriftHint;
    includes(drift('Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: typescript/lib/tsc.js', 'npm'), 'npm install -D typescript@^5.9.0', 'npm 下的漂移解法');
    includes(drift('Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: typescript/lib/tsc.js'), 'pnpm add -D typescript@^5.9.0', '默认（pnpm）下的漂移解法');

    // ⑤ 变异对照：把管理器固定成 pnpm，上面三处必须被抓住。
    //    注意用 \b 而不是 includes('npm ...')：`pnpm` 里就藏着 `npm`（p+npm），
    //    裸子串会把自己写的 pnpm 当成 npm 命中 —— 这类「断言自己被自己满足」最容易假绿。
    const hardened = hints(sel, 'pnpm').join('\n');
    assert(!/\bnpm (run|add|install)/.test(hardened), '变异：固定成 pnpm 时不该出现 npm 命令（说明断言真的在比字符串）');
    const mutated = style({ lintTools: ['eslint'], preprocessor: 'none', eslintIndent: '4' }, 'pnpm')[0];
    assert(!/\bnpm run/.test(mutated), '变异：同上，格式提示也真的按参数走');
  });

  g.check('B46 状态持久化候选：插件要挂在 Pinia 之后的模块位上，同选不重复', async () => {
    // 为什么要有这一条：modules 组不参与矩阵枚举，而「持久化」是个**插件型**候选 ——
    // 它自己不注册任何东西，全靠 pinia-plugin-persistedstate/nuxt 在 setup 里先问一句
    //   if (!hasNuxtModule('pinia', nuxt)) { logger.warn('…will not work.'); return }
    // 也就是说 @pinia/nuxt 没先装好，插件段静默不生效，构建日志里只有一行 warn（测试与门禁都不会红）。
    // 2026-12-05 拆包实测（dist/nuxt/module.mjs + @nuxt/kit 的 hasNuxtModule）：
    //   · hasNuxtModule 比的是 `meta.name === moduleName` 或 modules 数组里的字符串本身，
    //     而 @pinia/nuxt 1.0.3 的 meta.name 恰好是 'pinia'（不是 '@pinia/nuxt'）→ 这个判据成立；
    //   · 插件默认存储是 **cookie**，不是 localStorage：runtime/plugin.js 里
    //     storage: p.storage ?? (options.storage ? … : storages.cookies())，
    //     所以 SSR 首屏能读到持久化后的状态（换成 localStorage 就只有客户端能读）。
    // 两点都不是构建能暴露的，只能钉在候选字段与计划顺序上。
    const persist = BY_KEY.get('modules').options.find((o) => o.value === 'persist');
    assert(persist, 'modules 组应有 persist 候选');

    const audit = (cand, plan) => {
      const problems = [];
      const mods = cand.modules ?? [];
      if (!mods.includes('@pinia/nuxt')) {
        problems.push("modules 缺 @pinia/nuxt：插件的 setup 先查 hasNuxtModule('pinia')，没有就只打一行 warn");
      }
      if (!mods.includes('pinia-plugin-persistedstate/nuxt')) {
        problems.push('modules 缺 pinia-plugin-persistedstate/nuxt：包本体不是 Nuxt 模块');
      }
      if (mods.includes('pinia-plugin-persistedstate')) problems.push('modules 不能写包名本体：真正注册的是子路径 /nuxt');
      if (mods.indexOf('@pinia/nuxt') > mods.indexOf('pinia-plugin-persistedstate/nuxt')) {
        problems.push('@pinia/nuxt 必须排在插件之前：模块按数组顺序安装，反了就等于没装 pinia');
      }
      if (!(cand.deps ?? []).includes('pinia')) problems.push('deps 缺 pinia：@pinia/nuxt 与插件运行时都要它');
      if (!(cand.deps ?? []).includes('pinia-plugin-persistedstate')) problems.push('deps 缺 pinia-plugin-persistedstate：插件运行时要 import 它');
      if ((cand.devDeps ?? []).length) problems.push('devDeps 该为空：三个包都是运行时/模块本体，不需要单独装构建期包');
      if (cand.config) problems.push('不该有 config 段：模块 defaults 为空，多写只会去抢 MODULE_OPTIONS 的顶层键（B13）');
      if (!(cand.files ?? []).includes('app/stores/app.ts')) {
        problems.push('files 缺 app/stores/app.ts：没勾 Pinia 的产物也该有 store 骨架，否则「持久化」无处可写');
      }
      if ((cand.css ?? []).length) problems.push('不该引样式（插件没有 CSS）');
      if (!plan.modules.includes('pinia-plugin-persistedstate/nuxt')) problems.push('plan.modules 里没有插件模块');
      if (!plan.modules.includes('@pinia/nuxt')) problems.push('plan.modules 里没有 @pinia/nuxt');
      if (plan.modules.indexOf('@pinia/nuxt') > plan.modules.indexOf('pinia-plugin-persistedstate/nuxt')) {
        problems.push('plan 里插件排到了 pinia 之前');
      }
      if (plan.deps.filter((d) => d === 'pinia').length !== 1) problems.push('plan.deps 里 pinia 该恰好出现一次');
      if (plan.deps.filter((d) => d === 'pinia-plugin-persistedstate').length !== 1) {
        problems.push('plan.deps 里 pinia-plugin-persistedstate 该恰好出现一次');
      }
      return problems;
    };

    const solo = ctxOf({ modules: ['persist'], lintTools: [] }).plan;
    eq(audit(persist, solo), [], '候选字段与计划自洽');
    eq(solo.modules, ['@pinia/nuxt', 'pinia-plugin-persistedstate/nuxt'], '单独勾持久化时模块数组');
    eq(solo.deps, ['@pinia/nuxt', 'pinia', 'pinia-plugin-persistedstate'], '单独勾持久化时依赖清单');

    // 与「Pinia 状态管理」同选：依赖 / 模块 / 文件三处都要去重，且顺序与单独勾时一致
    const withPinia = ctxOf({ modules: ['pinia', 'persist'], lintTools: [] }).plan;
    eq(withPinia.deps, solo.deps, '与 Pinia 同选时依赖清单不变（plan 去重）');
    eq(withPinia.modules, solo.modules, '与 Pinia 同选时模块顺序不变');
    const reversed = ctxOf({ modules: ['persist', 'pinia'], lintTools: [] }).plan;
    eq(reversed.modules, solo.modules, '输入顺序反了也不影响模块顺序（按声明序）');

    // 变异对照一：漏写 @pinia/nuxt（最像「插件自己会带 pinia」的错法）
    const noPinia = audit({ ...persist, modules: ['pinia-plugin-persistedstate/nuxt'] }, solo);
    assert(noPinia.some((p) => p.includes('缺 @pinia/nuxt')), `变异：漏写 Pinia 必须被抓到（实际 ${JSON.stringify(noPinia)}）`);
    // 变异对照二：顺序写反
    const swapped = audit({ ...persist, modules: ['pinia-plugin-persistedstate/nuxt', '@pinia/nuxt'] }, solo);
    assert(swapped.some((p) => p.includes('排在插件之前')), `变异：顺序写反必须被抓到（实际 ${JSON.stringify(swapped)}）`);
    // 变异对照三：写包名本体
    const wrongEntry = audit({ ...persist, modules: ['@pinia/nuxt', 'pinia-plugin-persistedstate'] }, solo);
    assert(wrongEntry.some((p) => p.includes('包名本体')), `变异：写包名本体必须被抓到（实际 ${JSON.stringify(wrongEntry)}）`);
    // 变异对照四：顺手写一个 config 段
    const extra = audit({ ...persist, config: 'piniaPluginPersistedstate: { storage: "localStorage" }' }, solo);
    assert(extra.some((p) => p.includes('config')), `变异：多写 config 段必须被抓到（实际 ${JSON.stringify(extra)}）`);

    // 走一遍真引擎：模块数组的顺序在产物里只能看 TEMPLATE:MODULES 区间的文本顺序
    const dir = freshRepo('b46');
    const { code, out } = await initRepo(dir, {
      ui: 'none', modules: ['persist'], engineering: [], lintTools: [], render: 'ssr',
    });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const productConfig = readText(dir, 'nuxt.config.ts');
    const modulesSection = productConfig.match(/>>> TEMPLATE:MODULES\n([\s\S]*?)<<< TEMPLATE:MODULES/)?.[1] ?? '';
    includes(modulesSection, "'@pinia/nuxt'", '产物的 modules 区间里要有 @pinia/nuxt');
    includes(modulesSection, "'pinia-plugin-persistedstate/nuxt'", '产物的 modules 区间里要有插件子路径');
    assert(
      modulesSection.indexOf("'@pinia/nuxt'") < modulesSection.indexOf("'pinia-plugin-persistedstate/nuxt'"),
      '产物里 pinia 必须排在插件之前',
    );
    const moduleOptions = productConfig.match(/>>> TEMPLATE:MODULE_OPTIONS\n([\s\S]*?)<<< TEMPLATE:MODULE_OPTIONS/)?.[1] ?? '';
    assert(!moduleOptions.includes('piniaPluginPersistedstate'), 'MODULE_OPTIONS 区间里不该有 piniaPluginPersistedstate 段');
    const snapshot = JSON.parse(readText(dir, 'template.config.json'));
    eq(snapshot.plan.deps, ['@pinia/nuxt', 'pinia', 'pinia-plugin-persistedstate'], '快照里记下的运行时依赖');
    assert(existsSync(join(dir, 'app/stores/app.ts')), '产物里要有 store 骨架（没勾 Pinia 也要有）');
  });

  g.check('B47 两份生成的 lint 配置：空占位不许留下悬空逗号与空白行', async () => {
    // 撞见方式（2026-12-06）：把产物逐文件扫一遍「只有空白的行 / 行尾空白 / 逗号后空行」，
    // 只有 eslint.config.mjs 与 stylelint.config.mjs 命中，而它们恰好是唯一两份
    // 「占位符单独占一行、且该占位符可能为空」的模板：
    //   · eslint：勾了 Prettier（**默认项**）→ {{eslintStyleRules}} 为空 →
    //       rules: { 'vue/multi-word-component-names': 'off',\n\n    }
    //   · stylelint：预处理器是 stylus 或 none（没有生态共享配置）→ {{stylelintExtends}} 为空 →
    //       extends: ['stylelint-config-standard',\n    \n  ]  ← 那行只有四个空格
    // 两份配置都在 .prettierignore 里（布局随 printWidth 变），所以 `format:check` 不会替用户
    // 收拾它：脏东西会一直留在产物里，直到用户自己格式化。修法是把占位符贴到上一行的逗号后面，
    // 空值就等于「什么都不加」。这条断言按四个预处理器 × Prettier 两态逐个渲染并审计。
    const audit = (text) => {
      const problems = [];
      const lines = text.split('\n');
      lines.forEach((line, index) => {
        if (line !== '' && /^[ \t]+$/.test(line)) problems.push(`第 ${index + 1} 行只有空白`);
        if (/[ \t]+$/.test(line)) problems.push(`第 ${index + 1} 行行尾有空白`);
      });
      // 悬空逗号 + 空行：`,` `空白行` `]` 或 `}` 连在一起 —— 上面两条各自漏掉的那一半
      if (/,\n[ \t]*\n[ \t]*[\]}]/.test(text)) problems.push('逗号后接空行再接收尾括号');
      return problems;
    };
    const readTemplate = (name) => readFileSync(new URL(`./templates/generated/${name}`, import.meta.url), 'utf8');

    for (const preprocessor of ['none', 'sass', 'less', 'stylus']) {
      for (const withPrettier of [true, false]) {
        const lintTools = withPrettier ? ['eslint', 'prettier', 'stylelint'] : ['eslint', 'stylelint'];
        const vars = ctxOf({ preprocessor, lintTools }).templateVars;
        for (const name of ['eslint.config.mjs', 'stylelint.config.mjs']) {
          const rendered = renderTemplate(readTemplate(name), vars);
          eq(rendered.missing, [], `${preprocessor}${withPrettier ? '+prettier' : ''}：${name} 占位符全部有声明`);
          eq(audit(rendered.text), [], `${preprocessor}${withPrettier ? '+prettier' : ''}：${name} 不许有空白行 / 行尾空白 / 悬空逗号`);
        }
        // extends 的条数要与「有没有生态配置」一致：sass / less 两条，stylus / none 一条。
        // 只审「有没有空行」不够 —— 把生态配置整条丢掉同样能通过审计，但那等于 lint:style 少了半套规则。
        const stylelintText = renderTemplate(readTemplate('stylelint.config.mjs'), vars).text;
        const extendsBody = stylelintText.match(/extends: \[\n([\s\S]*?)\n {2}\],/)?.[1] ?? '';
        const entries = extendsBody.split('\n').filter((line) => line.trim());
        eq(entries.length, preprocessor === 'sass' || preprocessor === 'less' ? 2 : 1, `${preprocessor}：extends 的条数`);
        includes(extendsBody, "'stylelint-config-standard'", `${preprocessor}：核心配置恒在`);
        if (preprocessor === 'sass') includes(extendsBody, "'stylelint-config-standard-scss'", 'sass：生态配置');
        if (preprocessor === 'less') includes(extendsBody, "'stylelint-config-standard-less'", 'less：生态配置');
      }
    }

    // 真引擎落盘：渲染对了不等于写进文件的是对的（模板与变量两边都要走一遍真实流程）。
    // 两档都是「占位符为空」的那一档 —— 有内容的那档本来就看得见。
    for (const [label, raw, file, needle] of [
      ['stylus + prettier', { preprocessor: 'stylus', lintTools: ['eslint', 'prettier', 'stylelint'] }, 'stylelint.config.mjs', "'stylelint-config-standard',\n  ],"],
      ['sass + no prettier', { preprocessor: 'sass', lintTools: ['eslint', 'stylelint'] }, 'eslint.config.mjs', "'vue/multi-word-component-names': 'off',\n      'indent':"],
    ]) {
      const dir = freshRepo(`b47-${label.split(' ')[0]}-${needle.length}`);
      const { code } = await initRepo(dir, raw);
      eq(code, 0, `${label}：初始化退出码`);
      const text = readText(dir, file);
      eq(audit(text), [], `${label}：产物里的 ${file} 不许有空白行 / 行尾空白 / 悬空逗号`);
      includes(text, needle, `${label}：产物里的 ${file} 占位符位置正确`);
    }

    // 变异对照：把占位符改回「单独占一行」的老写法，审计必须报红 ——
    // 否则这条断言只是「空数组等于空数组」，改坏了也照样绿。
    const oldStylelint = readTemplate('stylelint.config.mjs').replace(
      "'stylelint-config-standard',{{stylelintExtends}}",
      "'stylelint-config-standard',\n    {{stylelintExtends}}",
    );
    const mutated = renderTemplate(oldStylelint, ctxOf({ preprocessor: 'stylus', lintTools: ['stylelint'] }).templateVars).text;
    assert(mutated !== oldStylelint, '变异：占位符应被真的替换掉');
    assert(audit(mutated).length > 0, '变异：占位符单独占一行时审计必须报红');
  });

  g.check('B48 产物 Dockerfile 的安装命令必须与 lockfile 绑定', async () => {
    // 为什么要有这一条：Dockerfile 是产物里唯一「照抄就会在镜像的 deps 层装错树」的文件，
    // 而它的关键三行都来自占位符（{{copyLockfile}} / {{installCmd}} / {{runCmd}}）——
    // 这三个变量此前一个断言都没有：B 组覆盖了 nuxt.config、package.json、样式入口、lint 配置，
    // 唯独没覆盖 Dockerfile。漏掉的后果按管理器分叉：
    //   · npm 产物若还写着 `COPY pnpm-lock.yaml`，`docker build` 在 deps 层就报 not found
    //     （本地 `pnpm dev` 一切正常，所以只有真上镜像那天才暴露）；
    //   · pnpm 产物若写成 `npm ci`，报的是「找不到 package-lock.json」，同样只在镜像里出现。
    // 2026-12-06 实测：npm 产物（vant + stylus + spa + docker）渲染出的是
    // `COPY package.json package-lock.json pnpm-workspace.yaml .npmrc ./` + `RUN npm ci` +
    // `RUN npm run build`，占位符一个不剩。
    const template = readFileSync(new URL('./templates/generated/Dockerfile', import.meta.url), 'utf8');
    const audit = (text, lockfile) => {
      const problems = [];
      const isNpm = lockfile === 'npm';
      const wantLock = isNpm ? 'package-lock.json' : 'pnpm-lock.yaml';
      const otherLock = isNpm ? 'pnpm-lock.yaml' : 'package-lock.json';
      if (text.includes('{{')) problems.push('还有没渲染的占位符');
      const copy = text.match(/^COPY package\.json .*$/m)?.[0] ?? '';
      if (!copy) problems.push('找不到拷贝清单文件的 COPY 行');
      if (!copy.includes(wantLock)) problems.push(`COPY 行没拷 ${wantLock}`);
      if (copy.includes(otherLock)) {
        problems.push(`COPY 行还在拷 ${otherLock}：${lockfile} 仓库里没有这个文件，镜像的 deps 层会直接失败`);
      }
      const runLines = text.split('\n').filter((line) => line.startsWith('RUN '));
      // 用 problems 而不是 assert：audit 在变异分支里也会被调用，抛异常会让「变异必须报红」
      // 这条断言变成「变异把测试搞崩了」，那是两回事。
      if (runLines.length !== 2) problems.push(`RUN 行应恰好两条（安装 + 构建），实际 ${runLines.length} 条`);
      const install = runLines[0] ?? '';
      const build = runLines[1] ?? '';
      const wantInstall = isNpm ? 'RUN npm ci' : 'RUN corepack enable && pnpm install --frozen-lockfile';
      if (install !== wantInstall) problems.push(`安装命令应为 \`${wantInstall}\`，实际是 \`${install}\``);
      const wantBuild = isNpm ? 'RUN npm run build' : 'RUN pnpm build';
      if (build !== wantBuild) problems.push(`构建命令应为 \`${wantBuild}\`，实际是 \`${build}\``);
      if (isNpm) {
        for (const line of runLines) {
          if (/\bpnpm\b/.test(line)) problems.push(`npm 产物的 RUN 行里出现了 pnpm：${line}`);
        }
      }
      if (!text.includes('CMD ["node", ".output/server/index.mjs"]')) problems.push('运行命令被改掉了（镜像要靠它起 Nitro）');
      return problems;
    };

    // ① 纯函数：同一份模板按两个 lockfile 各渲染一次，互不串味
    const ctx = ctxOf({ ui: 'none', engineering: ['docker'], render: 'ssr' });
    const npmVars = buildTemplateVars(ctx.selection, { ...ctx.plan, lockfile: 'npm' });
    for (const [lockfile, vars] of [['pnpm', ctx.templateVars], ['npm', npmVars]]) {
      const rendered = renderTemplate(template, vars);
      eq(rendered.missing, [], `${lockfile}：Dockerfile 的占位符全部有声明`);
      eq(audit(rendered.text, lockfile), [], `${lockfile}：Dockerfile 的安装 / 构建命令与 lockfile 绑定`);
    }
    // 两种管理器渲染出的文件必须真的不同 —— 若只差注释，说明变量根本没接进命令
    assert(
      renderTemplate(template, ctx.templateVars).text !== renderTemplate(template, npmVars).text,
      'npm 与 pnpm 的 Dockerfile 不该逐字节相同（安装命令必须换）',
    );

    // ② 真引擎落盘：变量对了不等于写进产物的是对的（这是模板与计划两边都要走的一条链）
    for (const [lockfile, makeRepo] of [['pnpm', freshRepo], ['npm', freshNpmRepo]]) {
      const dir = makeRepo(`b48-${lockfile}`);
      const { code, out } = await initRepo(dir, { ui: 'none', engineering: ['docker'], render: 'ssr' });
      eq(code, 0, `${lockfile}：初始化退出码（${out.text('error')}）`);
      eq(audit(readText(dir, 'Dockerfile'), lockfile), [], `${lockfile}：产物里的 Dockerfile`);
      eq(
        JSON.parse(readText(dir, 'template.config.json')).plan.lockfile,
        lockfile,
        `${lockfile}：这份产物应按自己的 lockfile 记账`,
      );
    }

    // ③ 变异对照：把 npm 那档改回 pnpm 的写法，审计必须报红（否则它只是在读一份静态文件）
    const npmText = renderTemplate(template, npmVars).text;
    const badCopy = npmText.replace(/^COPY .*$/m, 'COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./');
    assert(badCopy !== npmText, '变异：COPY 行应被改掉');
    assert(audit(badCopy, 'npm').length > 0, '变异：npm 产物拷 pnpm-lock.yaml 时审计必须报红');
    const badInstall = npmText.replace('RUN npm ci', 'RUN corepack enable && pnpm install --frozen-lockfile');
    assert(badInstall !== npmText, '变异：安装命令应被改掉');
    assert(audit(badInstall, 'npm').length > 0, '变异：npm 产物用 pnpm 装时审计必须报红');
    const badBuild = npmText.replace('RUN npm run build', 'RUN pnpm build');
    assert(audit(badBuild, 'npm').length > 0, '变异：npm 产物用 pnpm build 时审计必须报红');
  });

  g.check('B49 图表候选：注册表不能空、样式只由模块注入、服务端直出要尺寸', async () => {
    // 为什么要有这一条：echarts 候选是三件套里唯一**必须带 config 段**的（i18n / pwa / security 之外
    // 又一个），而它带 config 的理由与别人不同 —— 不是为了调参，而是「不写就画不出来」：
    // nuxt-echarts 把 config 里的 charts / components 拼成 `.nuxt/echarts.mjs` 的 use([...])，
    // 名单为空时生成的是 use([])。2026-12-06 实测（echarts 6.1.0，node 直接调 echarts/core 的
    // SSR 渲染，见候选 note）：只 use([SVGRenderer]) 时拿到 **233 字节、零路径几何**的空 SVG，
    // 控制台只有一行 `[ECharts] Component xAxis is used but not imported.`（附带补法），
    // 构建与 verify 全绿 —— 也就是说这条「config 段不许为空」的约束，除了这里没有第二处能钉住。
    //
    // 第二个坑是样式来源：模块在 setup 里 `nuxt.options.css.unshift(<自己的 runtime/style.css>)`。
    // 实测产物 entry CSS 的第 1 个字节就是 `.vue-echarts-container,x-vue-echarts{…height:100%}`，
    // 排在 tokens / base 之前。若候选再往 css 槽声明一份，等于同一份样式进两次 css 数组
    // （Nuxt 会去重字符串，但那是运气不是设计），而且模块的 style.css 并不在 exports 里 ——
    // 根本没有可 import 的路径。所以候选的 css 必须为空，这条钉着。
    //
    // 第三个坑（文档级，但值得留证）：<VChartServer> 不传 init-options 的 width / height 时，
    // SSR 出来的是 `viewBox="0 0 undefined undefined"` 的 0×0 空图，路径 d 全是空串，
    // 一样不报错。产物实测：给了 { width: 600, height: 320 } 之后才有 viewBox="0 0 600 320"
    // 与 `d="M90 240.5L540 240.5…"` 的真实几何。这条不进断言（它取决于用户怎么写页面），
    // 只记在候选 note 与 README 里。
    const cand = BY_KEY.get('modules').options.find((o) => o.value === 'echarts');
    assert(cand, 'modules 组应有 echarts 候选');

    const chartsOf = (config) => [...(config.match(/charts:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    const componentsOf = (config) => [...(config.match(/components:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);

    const audit = (c, plan) => {
      const problems = [];
      for (const name of ['echarts', 'vue-echarts', 'nuxt-echarts']) {
        if (!(c.deps ?? []).includes(name)) problems.push(`deps 缺 ${name}`);
      }
      if (!(c.modules ?? []).includes('nuxt-echarts')) problems.push('modules 缺 nuxt-echarts：只装包不注册模块，<VChart> 与 .nuxt/echarts.mjs 都不会出现');
      if ((c.devDeps ?? []).length) problems.push('devDeps 该为空：三个包都是运行时依赖');
      if ((c.files ?? []).length) problems.push('不该生成文件（模块自带 addComponent / addTemplate）');
      if ((c.css ?? []).length) problems.push('css 槽该为空：模块在 setup 里自己 unshift 那份 style.css，重复声明只是赌 Nuxt 的去重');
      const config = c.config ?? '';
      if (!config) problems.push('config 段不能省：没有 charts / components 名单，生成的注册表就是 use([])');
      if (!/^\s*echarts:\s*\{/.test(config)) problems.push("config 段的顶层键必须是 echarts（模块的 configKey，也决定 MODULE_OPTIONS 里的键名）");
      if (!/renderer:\s*'svg'/.test(config)) problems.push("renderer 该显式写 'svg'：服务端直出用的就是 SVG，两种渲染器别混");
      const charts = chartsOf(config);
      const comps = componentsOf(config);
      if (!charts.length) problems.push('charts 名单为空：图表类型一个都没注册，图是空白的');
      if (!comps.length) problems.push('components 名单为空：坐标轴 / 提示框都没注册，只有一张白底');
      for (const name of charts) {
        // 模块的类型模板按 slice(0, -5) + 'SeriesOption' 推导类型名，所以名字必须以 Chart 结尾
        if (!/Chart$/.test(name)) problems.push(`charts 里的 ${name} 不像 echarts/charts 的导出名（应以 Chart 结尾）`);
      }
      for (const name of comps) {
        if (!/Component$/.test(name)) problems.push(`components 里的 ${name} 不像 echarts/components 的导出名（应以 Component 结尾）`);
      }
      if (!plan.deps.includes('nuxt-echarts')) problems.push('plan.deps 里没有 nuxt-echarts');
      if (!plan.modules.includes('nuxt-echarts')) problems.push('plan.modules 里没有 nuxt-echarts');
      if ((plan.cssEntries ?? []).some((e) => String(e).includes('echarts'))) {
        problems.push('计划的 css 入口里不该有 echarts：模块自己插，槽位别重复声明');
      }
      return problems;
    };

    const solo = ctxOf({ modules: ['echarts'], lintTools: [] }).plan;
    eq(audit(cand, solo), [], '候选字段与计划自洽');
    // 注意这里不断言完整清单：ctxOf 会带上其它组的默认值（engineering 的 test 会带 pinia），
    // 完整清单交给下面的真引擎用例（selection 里 engineering / lintTools 都是空的）。
    for (const name of ['echarts', 'vue-echarts', 'nuxt-echarts']) {
      assert(solo.deps.includes(name), `计划依赖里要有 ${name}`);
    }
    eq(new Set(solo.deps).size, solo.deps.length, '依赖清单无重复');

    // 多选组矩阵枚举不到，按选择构造：与其它模块同选时按声明序，且不重复
    const withPinia = ctxOf({ modules: ['pinia', 'echarts'], lintTools: [] }).plan;
    eq(withPinia.modules, ['@pinia/nuxt', 'nuxt-echarts'], '两个候选同选时模块按声明序');
    eq(withPinia.deps.filter((d) => d === 'echarts').length, 1, 'echarts 只出现一次');

    // 变异对照一：删掉 charts 名单（最像「反正有默认值」的错法）
    const noCharts = audit({ ...cand, config: (cand.config ?? '').replace(/charts:\s*\[[^\]]*\],?/, '') }, solo);
    assert(noCharts.some((p) => p.includes('charts 名单为空')), `变异：空注册表必须被抓到（实际 ${JSON.stringify(noCharts)}）`);
    // 变异对照二：把模块自己插的样式再声明一次
    const doubleCss = audit({ ...cand, css: [{ path: 'nuxt-echarts/dist/runtime/style.css', slot: 'ui' }] }, solo);
    assert(doubleCss.some((p) => p.includes('css 槽该为空')), `变异：重复声明样式必须被抓到（实际 ${JSON.stringify(doubleCss)}）`);
    // 变异对照三：整个 config 段删掉（等价于 use([])，但连 renderer 也没了）
    const noConfig = audit({ ...cand, config: undefined }, solo);
    assert(noConfig.some((p) => p.includes('config 段不能省')), `变异：删掉 config 段必须被抓到（实际 ${JSON.stringify(noConfig)}）`);
    // 变异对照四：注册表里写一个不是 echarts 导出名的字符串（拼错 / 写成人话）
    const typoChart = audit({ ...cand, config: (cand.config ?? '').replace("'BarChart'", "'柱状图'") }, solo);
    assert(typoChart.some((p) => p.includes('Chart 结尾')), `变异：拼错图表名必须被抓到（实际 ${JSON.stringify(typoChart)}）`);

    // 走一遍真引擎：模块名与 config 段必须原样落进产物，且 css 区间不许出现 echarts
    const dir = freshRepo('b49');
    const { code, out } = await initRepo(dir, {
      ui: 'none', modules: ['echarts'], engineering: [], lintTools: [], render: 'ssr',
    });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    const productConfig = readText(dir, 'nuxt.config.ts');
    includes(productConfig, "'nuxt-echarts'", '产物的 modules 区间里要有模块名');
    includes(productConfig, 'charts: [', '产物的 MODULE_OPTIONS 区间里要有注册表');
    const moduleOptions = productConfig.match(/>>> TEMPLATE:MODULE_OPTIONS\n([\s\S]*?)<<< TEMPLATE:MODULE_OPTIONS/)?.[1] ?? '';
    assert(moduleOptions.includes('echarts: {'), 'MODULE_OPTIONS 区间里要有 echarts 段');
    const cssSection = productConfig.match(/>>> TEMPLATE:CSS\n([\s\S]*?)<<< TEMPLATE:CSS/)?.[1] ?? '';
    assert(!cssSection.includes('echarts'), `css 区间里不该出现 echarts（模块自己插）：${cssSection}`);
    const snapshot = JSON.parse(readText(dir, 'template.config.json'));
    eq(snapshot.plan.deps, ['echarts', 'nuxt-echarts', 'vue-echarts'], '计划里的依赖清单');
  });
}

/* ================================================================== *
 * C 幂等
 * ================================================================== */

{
  const g = group('C', '幂等');

  g.check('C1 同一选择的两次 dry-run 输出逐字节相同', async () => {
    const a = ctxOf({ ui: 'element-plus', atomic: 'tailwind', preprocessor: 'sass' });
    const b = ctxOf({ ui: 'element-plus', atomic: 'tailwind', preprocessor: 'sass' });
    eq(JSON.stringify(a.sections), JSON.stringify(b.sections), '两次渲染的区间内容');
    eq(a.plan.deleteFiles, b.plan.deleteFiles, '两次算出的删除清单');
  });

  g.check('C2 真跑一次后 --check 返回 0', async () => {
    const dir = freshRepo('c2');
    const { code, out } = await initRepo(dir, { ui: 'element-plus', preprocessor: 'sass', atomic: 'unocss', render: 'hybrid' });
    eq(code, 0, `初始化退出码（${out.text('error')}）`);
    eq(await engineCli(['--root', dir, '--check'], { out: capturingEmitter() }), 0, '--check 退出码');
  });

  g.check('C3 连跑两次 --check 仍为 0（缩进累加类问题只有连跑才暴露）', async () => {
    const dir = freshRepo('c3');
    await initRepo(dir, { ui: 'nuxt-ui', atomic: 'tailwind', preprocessor: 'less' });
    for (const round of [1, 2, 3]) {
      const out = capturingEmitter();
      eq(await engineCli(['--root', dir, '--check'], { out }), 0, `第 ${round} 次 --check（${out.text('drift')}）`);
    }
  });

  g.check('C4 产物里的区间缩进与 marker 行对齐（package.json 是 4 格）', async () => {
    const dir = freshRepo('c4');
    await initRepo(dir, { lintTools: ['eslint', 'prettier'], engineering: ['test'] });
    const text = readText(dir, 'package.json');
    const b = markerBegin('package.json', 'SCRIPTS');
    const e = markerEnd('package.json', 'SCRIPTS');
    const body = readSection(text, b, e);
    assert(body !== null, 'SCRIPTS 区间读不出来');
    const lines = text.split('\n');
    const beginLine = lines.find((line) => line.includes(b));
    const bodyLine = lines.find((line) => line.includes('"lint"'));
    eq(/^\s*/.exec(bodyLine)[0], /^\s*/.exec(beginLine)[0], '正文与 marker 的缩进');
    eq(readSection(text, b, e), body, 'readSection 应幂等');
    // JSON 必须仍然合法（文本替换 JSON 的安全网）
    JSON.parse(text);
  });

  g.check('C5 从快照重放（--template-config）后仍然一致', async () => {
    const dir = freshRepo('c5');
    await initRepo(dir, { ui: 'element-plus', preprocessor: 'sass', atomic: 'none', render: 'spa' });
    // 快照在 .init-backup 里，取最近一份；重放不读 options.json，只依赖快照自足
    const code = await engineCli(['--root', dir, '--template-config', 'template.config.json', '--skip-install', '--fast'], {
      out: capturingEmitter(),
    });
    eq(code, 0, '重放退出码');
    eq(await engineCli(['--root', dir, '--check'], { out: capturingEmitter() }), 0, '重放后的 --check');
  });

  g.check('C6 回滚后仓库与初始化前逐字节相同', async () => {
    const dir = freshRepo('c6');
    const before = readText(dir, 'nuxt.config.ts');
    const beforePkg = readText(dir, 'package.json');
    await initRepo(dir, { ui: 'nuxt-ui', atomic: 'tailwind', preprocessor: 'sass', engineering: ['docker', 'test'] });
    eq(await engineCli(['--root', dir, '--rollback'], { out: capturingEmitter() }), 0, '回滚退出码');
    eq(readText(dir, 'nuxt.config.ts'), before, '回滚后的 nuxt.config.ts');
    eq(readText(dir, 'package.json'), beforePkg, '回滚后的 package.json');
    assert(!exists(dir, 'template.config.json'), '回滚应删掉小票');
    assert(!exists(dir, engineInternals.LOCK_FILE), '回滚应清掉锁');
    assert(exists(dir, WIZARD_FILES[0]), '回滚应恢复引导器文件');
    assert(!exists(dir, 'app/stores'), '回滚应清掉空目录 app/stores');
    assert(!exists(dir, 'deploy'), '回滚应清掉空目录 deploy');
  });
  g.check('C7 回滚不删「快照之后被 git 跟踪」的文件（过期 manifest 防误删）', async () => {
    // manifest 的 existed:false 只说明「初始化前没有」，不说明「现在还是残留」。
    // 快照过期时（初始化后你写了代码、又提交过），照删就是丢工作。
    const dir = freshRepo('c7');
    const res = await initRepo(dir, { ui: 'arco', render: 'ssr' });
    eq(res.code, 0, '初始化退出码');
    // arco 的插件文件是 init 生成的，manifest 里必然记着 existed:false
    assert(exists(dir, 'app/plugins/arco.ts'), 'init 应生成 app/plugins/arco.ts');

    const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    const probe = git('--version');
    if (probe.error) return; // 环境里没有 git：这条只剩「跳过不报错」，不假装验证过
    git('init', '-q');
    // 只 add 不 commit：git 的「跟踪」判据就是索引里有没有条目，提交与否不影响结论。
    const added = git('add', 'app/plugins/arco.ts');
    eq(added.status, 0, 'git add 应成功');

    const out = capturingEmitter();
    eq(await engineCli(['--root', dir, '--rollback'], { out }), 0, '回滚退出码（保留不是失败）');
    assert(exists(dir, 'app/plugins/arco.ts'), '被 git 跟踪的文件不该被回滚删掉');
    includes(out.text(), '已被 git 跟踪', '回滚要说明为什么留下它');
    includes(out.text(), 'git rm app/plugins/arco.ts', '回滚要给出真的想删时的命令');
    // 对照：没被跟踪的生成文件照旧删掉 —— 否则这条保护会把整轮回滚变成空转
    assert(!exists(dir, 'template.config.json'), '未被跟踪的小票仍应删除');

    // 变异对照：目录里没有 .git 时，同一个文件必须被删（证明保护来自 git 判据，不是别的分支）
    const plain = freshRepo('c7b');
    await initRepo(plain, { ui: 'arco', render: 'ssr' });
    assert(exists(plain, 'app/plugins/arco.ts'), '对照仓库应先生成插件文件');
    eq(await engineCli(['--root', plain, '--rollback'], { out: capturingEmitter() }), 0, '对照回滚退出码');
    assert(!exists(plain, 'app/plugins/arco.ts'), '没有 git 时按原语义删除');
  });

  g.check('C8 产物里不留 .github 空壳，但用户在里面的文件不动', async () => {
    // 模板 CI（.github/workflows/checks.yml）是引导期文件，删完只剩 `.github` 这个空目录。
    // pruneEmptyDirs 的候选只来自「被删文件的 dirname」＋ PRUNE_DIRS，dirname 那一路
    // 只能删到 `workflows` 一层，于是产物里长期挂着一个空的 `.github`（实测 2026-12-03）。
    const dir = freshRepo('c8');
    const res = await initRepo(dir, { ui: 'none', lintTools: [], engineering: [] });
    eq(res.code, 0, `初始化退出码（${res.out.text('error')}）`);
    assert(!exists(dir, '.github/workflows/checks.yml'), '模板 CI 应当被删掉');
    assert(!exists(dir, '.github'), '删空的 .github 应当被一并收掉');

    // 反向对照：`.github` 是用户自建 CI 的常见位置，绝不能因为「它在清理清单里」
    // 就把里面还有东西的目录删掉。prune 只删「读起来是空的」目录，这条钉住这个性质。
    const kept = freshRepo('c8b');
    writeText(kept, '.github/ISSUE_TEMPLATE.md', '---\nname: bug\n---\n');
    const keptRes = await initRepo(kept, { ui: 'none', lintTools: [], engineering: [] });
    eq(keptRes.code, 0, '对照仓库初始化退出码');
    assert(exists(kept, '.github/ISSUE_TEMPLATE.md'), '用户自己放进 .github 的文件必须原样保留');
    assert(exists(kept, '.github'), '非空的 .github 目录不该被收掉');
  });
}

/* ================================================================== *
 * D 手写区保护
 * ================================================================== */

{
  const g = group('D', '手写区保护');

  const HANDWRITTEN_ANCHORS = ['defineNuxtConfig(', 'compatibilityDate', 'app: {', 'head: {'];

  g.check('D1 完整初始化后手写区锚点仍在', async () => {
    const dir = freshRepo('d1');
    await initRepo(dir, { ui: 'nuxt-ui', atomic: 'tailwind', preprocessor: 'sass', render: 'hybrid', modules: ['i18n', 'seo'] });
    const text = readText(dir, 'nuxt.config.ts');
    const blanked = blankSections(text, 'nuxt.config.ts');
    for (const anchor of HANDWRITTEN_ANCHORS) includes(blanked, anchor, '手写区锚点');
  });

  g.check('D2 手写区与初始化前逐字节相同', async () => {
    const dir = freshRepo('d2');
    const before = blankSections(readText(dir, 'nuxt.config.ts'), 'nuxt.config.ts');
    await initRepo(dir, { ui: 'vuetify', preprocessor: 'stylus', render: 'ssg', extra: true });
    const after = blankSections(readText(dir, 'nuxt.config.ts'), 'nuxt.config.ts');
    eq(after, before, '抹掉区间后的手写区');
  });

  g.check('D3 变异：往手写区插一行 → 第 9 项断言报红', async () => {
    const dir = freshRepo('d3');
    await initRepo(dir, { ui: 'none' });
    // 只改手写区（区间之外）。这是「真的动了手写区」，断言必须报出来 ——
    // 与它相对的另一面是 D5：改动落在 marker 区间里时，第 9 项**不该**被牵连
    const text = readText(dir, 'nuxt.config.ts');
    const patched = text.replace('  devtools: { enabled: true },', '  devtools: { enabled: true },\n  // 手工插入的一行');
    assert(patched !== text, '变异没生效（找不到插入点）');
    writeText(dir, 'nuxt.config.ts', patched);

    const { out, promise } = verifyRepo(dir);
    eq(await promise, 1, 'verify 退出码');
    includes(out.text(), 'FAIL  9', '第 9 项应报红');
  });

  g.check('D4 变异：手写区哈希与记录不一致 → 快照缺失时仍能报出来', async () => {
    const dir = freshRepo('d4');
    await initRepo(dir, { ui: 'none' });
    // 把快照里的 nuxt.config.ts 挪开，让第 9 项退回「哈希兜底」那条路径。
    // 这里只 unlink 单个文件 —— 受限环境下删目录会挂住，删文件是安全的
    for (const stamp of readdirSync(join(dir, engineInternals.BACKUP_DIR))) {
      const snapshotFile = join(dir, engineInternals.BACKUP_DIR, stamp, 'nuxt.config.ts');
      if (existsSync(snapshotFile)) unlinkSync(snapshotFile);
    }
    const text = readText(dir, 'nuxt.config.ts');
    writeText(dir, 'nuxt.config.ts', text.replace('devtools: { enabled: true }', 'devtools: { enabled: false }'));

    const { out, promise } = verifyRepo(dir);
    eq(await promise, 1, 'verify 退出码');
    includes(out.text(), 'FAIL  9', '第 9 项应报红');
    includes(out.text(), '哈希', '应走哈希兜底那条路径');
    // 失败项必须**只有**第 9 项：否则「退出码是 1」可能来自别处，
    // 第 9 项到底红没红就没被验到（这条断言原先就是这么蒙过去的）
    const failedIds = [...out.text().matchAll(/FAIL\s+(\d+)/g)].map((match) => match[1]);
    eq(failedIds, ['9'], '失败项应只有第 9 项');
  });

  g.check('D5 改 marker 区间内容不触发第 9 项，而触发第 6 项', async () => {
    const dir = freshRepo('d5');
    await initRepo(dir, { ui: 'none' });
    const text = readText(dir, 'nuxt.config.ts');
    const patched = text.replace('  ssr: true,', '  ssr: false,');
    assert(patched !== text, '变异没生效');
    writeText(dir, 'nuxt.config.ts', patched);

    const { out, promise } = verifyRepo(dir);
    eq(await promise, 1, 'verify 退出码');
    includes(out.text(), 'FAIL  6', '第 6 项应报红');
    includes(out.text(), 'PASS  9', '第 9 项不该被牵连（手写区确实没动）');
  });

  g.check('D6 手写区被自己改过：默认报红并给出 --skip-handwritten 出路，加开关后按跳过处理', async () => {
    // 手写区按定义归用户，可 D3 又要求「改了就红」—— 这两件事只能靠一个**显式**开关调和：
    // 默认保持严格（初始化刚跑完那一刻它能抓到引擎改写），自定义过的人自己声明跳过。
    const dir = freshRepo('d6');
    await initRepo(dir, { ui: 'none' });
    const text = readText(dir, 'nuxt.config.ts');
    const patched = text.replace('  devtools: { enabled: true },', '  devtools: { enabled: true },\n  // 我的改动');
    assert(patched !== text, '变异没生效');
    writeText(dir, 'nuxt.config.ts', patched);

    const strict = verifyRepo(dir);
    eq(await strict.promise, 1, '默认仍应报红');
    includes(strict.out.text(), 'FAIL  9', '第 9 项报红');
    includes(strict.out.text(), '--skip-handwritten', '失败文案里必须给出可执行的出路');

    // 加开关：这一项变成「跳过」，退出码回到 0，且锚点仍然核对
    const lenient = verifyRepo(dir, { skipHandwritten: true });
    eq(await lenient.promise, 0, `加开关后不该有失败项（${lenient.out.text('error')}）`);
    includes(lenient.out.text(), 'SKIP  9', '第 9 项应为跳过而不是通过');
    includes(lenient.out.text(), '--skip-handwritten', '跳过原因要写清');

    // 对照：锚点被删时，开关不能把这条也一起跳过 —— 否则它就成了万能后门
    writeText(dir, 'nuxt.config.ts', readText(dir, 'nuxt.config.ts').replace(/\n\s*compatibilityDate: '[^']*',/, ''));
    const broken = verifyRepo(dir, { skipHandwritten: true });
    eq(await broken.promise, 1, '锚点缺失仍应报红');
    includes(broken.out.text(), 'FAIL  9', '锚点判定不该被开关绕过');

    // 参数解析：开关真的被认出来（不是被当成未知参数）
    eq(verifyParseArgs(['--skip-handwritten']).skipHandwritten, true, '--skip-handwritten 应解析为 true');
    eq(verifyParseArgs([]).skipHandwritten, false, '缺省为 false');
  });
}

/* ================================================================== *
 * E marker 与缩进
 * ================================================================== */

{
  const g = group('E', 'marker 与缩进');

  const SAMPLE = [
    'export default {',
    '  // >>> TEMPLATE:X',
    '  // <<< TEMPLATE:X',
    '  tail: true,',
    '}',
    '',
  ].join('\n');

  g.check('E1 缺 marker 报错且指出缺哪一个', async () => {
    for (const [text, expected] of [[SAMPLE.replace('// <<< TEMPLATE:X', ''), 'end=缺失'], [SAMPLE.replace('// >>> TEMPLATE:X', ''), 'begin=缺失']]) {
      let message = '';
      try {
        rewriteSection(text, '// >>> TEMPLATE:X', '// <<< TEMPLATE:X', 'body');
      } catch (err) {
        message = err.message;
      }
      includes(message, expected, '缺 marker 的报错');
    }
  });

  g.check('E2 同名 marker 出现两次 → 拒绝而不是猜', async () => {
    const text = SAMPLE.replace('  tail: true,', '  // >>> TEMPLATE:X');
    let message = '';
    try {
      rewriteSection(text, '// >>> TEMPLATE:X', '// <<< TEMPLATE:X', 'body');
    } catch (err) {
      message = err.message;
    }
    includes(message, '出现多次', '重复 marker 的报错');
  });

  g.check('E3 marker 顺序颠倒 → 拒绝', async () => {
    const text = ['// <<< TEMPLATE:X', '// >>> TEMPLATE:X', ''].join('\n');
    let message = '';
    try {
      rewriteSection(text, '// >>> TEMPLATE:X', '// <<< TEMPLATE:X', 'body');
    } catch (err) {
      message = err.message;
    }
    includes(message, '顺序颠倒', '顺序颠倒的报错');
  });

  g.check('E4 连续改写两次结果逐字节相同（幂等）', async () => {
    const once = rewriteSection(SAMPLE, '// >>> TEMPLATE:X', '// <<< TEMPLATE:X', 'a: 1,\nb: 2,');
    const twice = rewriteSection(once, '// >>> TEMPLATE:X', '// <<< TEMPLATE:X', 'a: 1,\nb: 2,');
    eq(twice, once, '第二次改写');
    eq(readSection(twice, '// >>> TEMPLATE:X', '// <<< TEMPLATE:X'), 'a: 1,\nb: 2,', '读回的正文');
  });

  g.check('E5 正文缩进取自 marker 行（三种文件各验一次）', async () => {
    const cases = [
      { file: 'nuxt.config.ts', sample: 'defineNuxtConfig({\n  // >>> TEMPLATE:X\n  // <<< TEMPLATE:X\n})\n', indent: '  ' },
      { file: 'package.json', sample: '{\n  "scripts": {\n    "// >>> TEMPLATE:X": "",\n    "// <<< TEMPLATE:X": ""\n  }\n}\n', indent: '    ' },
      { file: 'pnpm-workspace.yaml', sample: '# >>> TEMPLATE:X\n# <<< TEMPLATE:X\n', indent: '' },
    ];
    for (const { file, sample, indent } of cases) {
      const b = markerBegin(file, 'X');
      const e = markerEnd(file, 'X');
      const out = rewriteSection(sample, b, e, 'aaa\nbbb');
      includes(out, `${indent}aaa`, `${file} 的正文缩进`);
      eq(readSection(out, b, e), 'aaa\nbbb', `${file} 的读写互逆`);
    }
  });

  g.check('E6 变异：正文缩进写死成 2 格 → 读回的内容与写入的不一致', async () => {
    // 这是真实踩过的坑：package.json 的 marker 在 4 格处，正文却按 2 格写。
    // JSON 不在乎空白、构建照跑，只有逐字节比对能发现 —— 所以这条变异必须有红灯。
    const sample = '{\n  "scripts": {\n    "// >>> TEMPLATE:X": "",\n    "// <<< TEMPLATE:X": ""\n  }\n}\n';
    const b = markerBegin('package.json', 'X');
    const e = markerEnd('package.json', 'X');
    const good = rewriteSection(sample, b, e, '"lint": "eslint .",');
    eq(readSection(good, b, e), '"lint": "eslint .",', '正确实现的读写互逆');

    // 坏实现：缩进写死 2 格
    const bIndex = sample.indexOf(b);
    const eIndex = sample.indexOf(e);
    const broken = `${sample.slice(0, bIndex)}${b}\n  ${'"lint": "eslint .",'}\n${sample.slice(eIndex)}`;
    assert(
      readSection(broken, b, e) !== '"lint": "eslint .",',
      '缩进写死 2 格时读回的正文应当与写入的不一致（这条断言没红说明它拦不住回归）',
    );
  });

  g.check('E7 空正文 → marker 相邻，不留空行', async () => {
    const out = rewriteSection(SAMPLE, '// >>> TEMPLATE:X', '// <<< TEMPLATE:X', '');
    includes(out, '  // >>> TEMPLATE:X\n  // <<< TEMPLATE:X', '空区间的形态');
    eq(readSection(out, '// >>> TEMPLATE:X', '// <<< TEMPLATE:X'), '', '空区间的读回值');
  });

  g.check('E8 countMarker 与 blankSections', async () => {
    eq(countMarker(SAMPLE, '// >>> TEMPLATE:X'), 1, 'countMarker 计数');
    eq(countMarker(SAMPLE, '// >>> TEMPLATE:Y'), 0, '不存在的 marker');

    // blankSections 与上面几个函数的接口不同：它是按 FILE_SECTION_KEYS 枚举区间的，
    // **只认真实的区间键**。所以这里不能复用 SAMPLE 的假键 X ——
    // 那样写会得到「什么都没抹」的结果，而它与「抹对了」长得一样（区间本来就是空的），
    // 是一条假绿断言：原先它断言「marker 被抹掉」而失败，正好把这个缺陷盖住了。
    const begin = markerBegin('nuxt.config.ts', 'MODULES');
    const end = markerEnd('nuxt.config.ts', 'MODULES');
    const REAL = [
      'export default defineNuxtConfig({',
      `  ${begin}`,
      `  ${end}`,
      '  devtools: { enabled: true },',
      '})',
      '',
    ].join('\n');

    // 语义（见 sections.mjs 的注释）：抹掉区间占用的**整行，连 marker 一起删**。
    // 用途只有一个 —— 判断「手写区是否与初始化前一模一样」：
    // 两侧做同一套抹除后剩下的文本逐字节相同 ⟺ 区间之外没人动过。
    // 所以它**不能**保留 marker 行（marker 行属于「本来就该变」的部分）。
    const filled = rewriteSection(REAL, begin, end, "modules: ['@nuxt/icon'],");
    assert(filled.includes('@nuxt/icon'), '变异没生效：内容没写进区间');

    const blanked = blankSections(filled, 'nuxt.config.ts');
    eq(blanked, blankSections(REAL, 'nuxt.config.ts'), '两侧抹除后应逐字节相同（这正是第 9 项的判据）');
    assert(!blanked.includes('@nuxt/icon'), '区间内容应被抹掉');
    assert(!blanked.includes(begin) && !blanked.includes(end), 'marker 行随区间一起抹掉');
    includes(blanked, 'devtools: { enabled: true },', '区间之外的手写行不该被动');
    includes(blanked, 'export default defineNuxtConfig({', '文件首行不该被动');

    // 区间被手工删干净（两个 marker 都不在）时，抹除应当是恒等变换 ——
    // 否则「有人删了整个区间」会和「干净的仓库」看起来一样。
    eq(blankSections(blanked, 'nuxt.config.ts'), blanked, '已抹过的文本再抹一次应不变');
  });

  g.check('E9 占位符：未声明即报错，不静默留空', async () => {
    const { text, missing } = renderTemplate('a={{x}} b={{ y }} c={{z}}', { x: '1', y: '2' });
    eq(missing, ['z'], '未声明的占位符');
    includes(text, 'a=1', '已声明的占位符应被替换');
    includes(text, 'c={{z}}', '未声明的不该被替换成空串');
    eq(renderTemplate('plain', {}).missing, [], '没有占位符时不该报缺');
  });

  g.check('E10 生成区不允许 .vue（与 Vue 插值语法撞车）', async () => {
    let message = '';
    try {
      assertRenderableTemplate('app/components/Foo.vue');
    } catch (err) {
      message = err.message;
    }
    includes(message, '不允许使用 .vue', '拒绝 .vue 的报错');
    assertRenderableTemplate('app/stores/app.ts');
    // baseline 里的 .vue 走原样复制，不受这条限制
    assert(blankSections('', 'nuxt.config.ts') === '', 'blankSections 空文本');
  });

  g.check('E11 三个文件的区间键与 marker 语法一一对应', async () => {
    const files = Object.keys(FILE_SECTION_KEYS);
    eq(files.sort(), ['nuxt.config.ts', 'package.json', 'pnpm-workspace.yaml'], '被改写的文件清单');
    for (const file of files) {
      for (const key of FILE_SECTION_KEYS[file]) {
        const begin = markerBegin(file, key);
        const end = markerEnd(file, key);
        assert(begin !== end, `${file} ${key} 的首尾 marker 不该相同`);
        includes(end, key, `${file} ${key} 的结束 marker 应含键名`);
      }
    }
    eq(countMarker(markerBegin('package.json', 'X'), 'X'), 1, 'JSON marker 里的键名');
  });

  g.check('E12 行尾透明：CRLF 检出上不产生混合行尾，读回的正文与 LF 基线可比', async () => {
    // 这条是补一个真实故障：仓库在 Windows 上检出（`core.autocrlf=true`）时
    // pnpm-workspace.yaml 是 CRLF，而 B9 拿它与 LF 渲染基线逐字比 ——
    // 于是 B9 在任何 Windows 检出上都是红的，两边打印出来还一模一样，差别全在不可见的 \r。
    //
    // 所以样本两种行尾都**自己造**，不依赖本机是怎么检出的：一旦依赖工作区文件，
    // 这条门禁就会在 LF 机器上天然变绿，等于没测。
    const b = markerBegin('pnpm-workspace.yaml', 'ALLOW_BUILDS');
    const e = markerEnd('pnpm-workspace.yaml', 'ALLOW_BUILDS');
    const lines = ['# 说明', b, e, 'tail: true', ''];
    const lfSample = lines.join('\n');
    const crlfSample = lines.join('\r\n');
    const body = 'allowBuilds:\n  esbuild: false';

    eq(detectEol(lfSample), '\n', 'detectEol 认 LF');
    eq(detectEol(crlfSample), '\r\n', 'detectEol 认 CRLF');

    // ① CRLF 文件改写后必须整份仍是 CRLF。判据：`\r\n` 的个数 == `\n` 的个数
    //    （每个 `\n` 都紧跟在 `\r` 后面）。有孤立 LF 时后者会多出来。
    const outCrlf = rewriteSection(crlfSample, b, e, body);
    eq(outCrlf.split('\n').length - 1, outCrlf.split('\r\n').length - 1,
      'CRLF 输入改写后不应出现孤立 LF（混合行尾会让 git diff 显示整段被改过）');
    includes(outCrlf, `allowBuilds:\r\n  esbuild: false`, '区间正文按文件自身的行尾写出');

    // ② 反向：LF 文件不许被写成 CRLF
    const outLf = rewriteSection(lfSample, b, e, body);
    eq(outLf.includes('\r'), false, 'LF 输入不应被写成 CRLF');

    // ③ 两种行尾读回来都必须是 LF —— 调用方要拿它与 renderSections 的基线逐字比
    eq(readSection(outCrlf, b, e), body, 'CRLF 文件里读回的正文（应归一化成 LF）');
    eq(readSection(outLf, b, e), body, 'LF 文件里读回的正文');

    // ④ 幂等：CRLF 文件连改两次逐字节相同
    eq(rewriteSection(outCrlf, b, e, body), outCrlf, 'CRLF 上连改两次应逐字节相同');

    // ⑤ B9 报红的那条判据本身：模板仓库的文件不论以哪种行尾检出，读回都等于渲染基线
    const plain = ctxOf({});
    eq(
      readSection(readFileSync(join(TEMPLATE_ROOT, 'pnpm-workspace.yaml'), 'utf8'), b, e),
      plain.sections['pnpm-workspace.yaml'].ALLOW_BUILDS,
      '模板文件的区间读回来必须与渲染基线一致（与检出时的行尾无关）',
    );
  });
}

/* ================================================================== *
 * F 门禁行为
 * ================================================================== */

{
  const g = group('F', '门禁行为');

  g.check('F1 干净仓库 --check 返回 0', async () => {
    const dir = freshRepo('f1');
    await initRepo(dir, { ui: 'element-plus' });
    eq(await engineCli(['--root', dir, '--check'], { out: capturingEmitter() }), 0, '--check');
  });

  g.check('F2 已安装的仓库里删掉一个依赖 → --check 报红并点名', async () => {
    const dir = freshRepo('f2');
    await initRepo(dir, { ui: 'element-plus' });
    simulateInstalled(dir);
    // 先确认「模拟安装」这一步本身让 --check 通过，否则下面那条报红说明不了任何问题
    eq(await engineCli(['--root', dir, '--check'], { out: capturingEmitter() }), 0, '模拟安装后应是干净的');

    const pkg = JSON.parse(readText(dir, 'package.json'));
    delete pkg.dependencies['element-plus'];
    writeText(dir, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);

    const out = capturingEmitter();
    eq(await engineCli(['--root', dir, '--check'], { out }), 1, '--check 退出码');
    includes(out.text('drift'), 'element-plus', '漂移项应点名缺失的包');
  });

  g.check('F3 改一个 marker 区间 → --check 报红', async () => {
    const dir = freshRepo('f3');
    await initRepo(dir, { render: 'ssr' });
    writeText(dir, 'nuxt.config.ts', readText(dir, 'nuxt.config.ts').replace('  ssr: true,', '  ssr: false,'));
    const out = capturingEmitter();
    eq(await engineCli(['--root', dir, '--check'], { out }), 1, '--check 退出码');
    includes(out.text('drift'), 'TEMPLATE:RENDER', '漂移项应点名区间');
  });

  g.check('F4 已删除的文件又出现 → --check 报红', async () => {
    const dir = freshRepo('f4');
    await initRepo(dir, { ui: 'none' });
    writeText(dir, WIZARD_FILES[0], '<template><div /></template>\n');
    const out = capturingEmitter();
    eq(await engineCli(['--root', dir, '--check'], { out }), 1, '--check 退出码');
    const text = out.text('drift');
    assert(/引导器残留|又出现/.test(text), `漂移项应报出复活的文件：${text}`);
  });

  g.check('F5 锁文件存在 → --check 报红', async () => {
    const dir = freshRepo('f5');
    await initRepo(dir, { ui: 'none' });
    writeText(dir, engineInternals.LOCK_FILE, '{}\n');
    const out = capturingEmitter();
    eq(await engineCli(['--root', dir, '--check'], { out }), 1, '--check 退出码');
    includes(out.text('drift'), engineInternals.LOCK_FILE, '漂移项应点名锁文件');
  });

  g.check('F6 未初始化的仓库 --check 返回 1 且给出可行提示', async () => {
    const dir = freshRepo('f6');
    const out = capturingEmitter();
    eq(await engineCli(['--root', dir, '--check'], { out }), 1, '--check 退出码');
    includes(out.text(), '还没有初始化', '提示文案');
  });

  g.check('F7 verify：干净产物（跳过安装）→ 0 失败', async () => {
    const dir = freshRepo('f7');
    await initRepo(dir, { ui: 'element-plus', preprocessor: 'sass' });
    const { out, promise } = verifyRepo(dir, { skipInstall: true });
    eq(await promise, 0, `verify 退出码（${out.text('error')}）`);
    assert(!out.has('FAIL'), '不该有 FAIL');
    includes(out.text(), '引导器残留 0', '汇总行');
  });

  g.check('F7b verify：--skip-install 的产物，从命令行再跑一次也不把第 11 项判红', async () => {
    const dir = freshRepo('f7b');
    await initRepo(dir, { ui: 'element-plus', preprocessor: 'sass' });
    // 不带 skipInstall —— 用户按 README 敲 `node scripts/verify.mjs` 走的就是这条路径，
    // 而引擎阶段 5 传下来的 skipInstall 此时并不存在。
    const out = capturingEmitter();
    eq(await runVerify(dir, { fast: true, out }), 0, `verify 退出码（${out.text('error')}）`);
    includes(out.text(), 'SKIP 11', '第 11 项应跳过而不是失败');
    includes(out.text(), 'installed=false', '跳过原因要点名小票里的字段');

    // 变异对照：把小票拨成「装过了」，而 node_modules 里什么都没有 → 必须回到 FAIL。
    // 没有这一半，上面那条断言就等于「第 11 项永不报红」的橡皮图章。
    const config = JSON.parse(readText(dir, 'template.config.json'));
    config.installed = true;
    writeText(dir, 'template.config.json', `${JSON.stringify(config, null, 2)}\n`);
    const mutated = capturingEmitter();
    eq(await runVerify(dir, { fast: true, out: mutated }), 1, 'installed=true 时依赖缺失必须报红');
    includes(mutated.text(), 'FAIL 11', '第 11 项失败');
    assert(!mutated.text().includes('SKIP 11'), '装过的仓库不该再跳过第 11 项');

    // 第三态：小票说「跳过了安装」，但用户真的补装了 → 必须回到 PASS。
    // 「跳过」只该描述「本来就该没有」，不该变成「从此这一项永不校验」。
    config.installed = false;
    writeText(dir, 'template.config.json', `${JSON.stringify(config, null, 2)}\n`);
    const pkg = JSON.parse(readText(dir, 'package.json'));
    pkg.dependencies ??= {};
    pkg.devDependencies ??= {};
    for (const name of config.plan.deps ?? []) pkg.dependencies[name] ??= '^0.0.0';
    for (const name of config.plan.devDeps ?? []) pkg.devDependencies[name] ??= '^0.0.0';
    writeText(dir, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    for (const name of [...(config.plan.deps ?? []), ...(config.plan.devDeps ?? []), 'nuxt']) {
      writeText(join(dir, 'node_modules', name), 'package.json', `{"name":"${name}"}`);
    }
    const filled = capturingEmitter();
    eq(await runVerify(dir, { fast: true, out: filled }), 0, '补装之后应当通过');
    includes(filled.text(), 'PASS 11', '第 11 项通过');
    includes(filled.text(), '现已补齐', '通过时也要说清小票里记的是「跳过了安装」');
  });

  g.check('F8 verify：缺 template.config.json → 仅第 1 项失败，其余跳过', async () => {
    const dir = freshRepo('f8');
    const out = capturingEmitter();
    eq(await runVerify(dir, { fast: true, out }), 1, 'verify 退出码');
    includes(out.text(), 'FAIL  1', '第 1 项应报红');
    assert(!/FAIL\s+(?!1)\d/.test(out.text()), `其余项应当跳过而不是失败：${out.text()}`);
    includes(out.text(), '依赖第 1 项，已跳过', '跳过原因');
  });

  g.check('F9 verify：非法 JSON 的 template.config.json → 报红而不抛异常', async () => {
    const dir = freshRepo('f9');
    writeText(dir, engineInternals.CONFIG_FILE, '{ 这不是 JSON');
    const out = capturingEmitter();
    eq(await runVerify(dir, { fast: true, out }), 1, 'verify 退出码');
    includes(out.text(), 'JSON.parse 失败', '第 1 项的原因');
  });

  g.check('F10 校验器对残缺 config 不崩（缺 plan.picked）', async () => {
    const dir = freshRepo('f10');
    writeText(dir, engineInternals.CONFIG_FILE, `${JSON.stringify({
      schemaVersion: '1.0.0',
      selection: { ui: 'none' },
      plan: { deps: [], devDeps: [] },
    }, null, 2)}\n`);
    const out = capturingEmitter();
    eq(await runVerify(dir, { fast: true, out }), 1, 'verify 退出码');
    includes(out.text(), 'plan.picked 缺失', '第 2 项的原因');
    assert(!out.has('断言自身出错'), '不该有断言抛异常');
  });

  g.check('F11 门禁清单可读且七条齐全', async () => {
    const config = JSON.parse(readFileSync(join(TEMPLATE_ROOT, gatesInternals.GATES_FILE), 'utf8'));
    eq(config.gates.length, 7, '门禁条数');
    const ids = config.gates.map((gate) => gate.id);
    hasAll(ids, ['lint', 'typecheck', 'test', 'verify', 'drift', 'engine-selftest', 'matrix'], '门禁 id');
    // 每条门禁的字段都得齐 —— 缺 why 的话，后来的人只会看到一串命令
    const incomplete = config.gates.filter((gate) => !gate.cmd || !gate.why || !gate.owner || !gate.timeoutSec).map((gate) => gate.id);
    eq(incomplete, [], '字段不全的门禁');
    eq(new Set(ids).size, ids.length, '门禁 id 不该重复');
  });

  g.check('F12 前置条件判定：缺依赖记 BLOCKED 的依据', async () => {
    const dir = freshRepo('f12');
    includes(checkRequires(dir, ['node_modules']), '没装依赖', '缺 node_modules');
    includes(checkRequires(dir, ['template.config.json']), '还没初始化', '缺小票');
    includes(checkRequires(dir, ['script:lint']), '没有 lint 脚本', '模板仓库里没有 lint 脚本');
    eq(checkRequires(dir, []), null, '无前置条件应通过');
    includes(checkRequires(dir, ['莫名其妙']), '未知的前置条件', '未知条件要报出来而不是静默放过');
  });

  g.check('F13 命令解析拒绝 shell 元字符', async () => {
    eq(parseCommand('node scripts/verify.mjs'), ['node', 'scripts/verify.mjs'], '普通命令');
    for (const bad of ['pnpm lint && echo ok', 'pnpm test | tee log', 'echo $(whoami)', 'a; b']) {
      let threw = false;
      try {
        parseCommand(bad);
      } catch {
        threw = true;
      }
      assert(threw, `应当拒绝：${bad}`);
    }
  });

  g.check('F14 文档一致性判定：命中 PASS、缺失 FAIL、目录不存在 BLOCKED', async () => {
    // 三种判定都用沙箱里的样本验，不依赖外部仓库 —— F15 那条要读真实文档目录，
    // 换台机器就可能 BLOCKED，那时就没人替「命令改了文档没改」把关了。
    const dir = freshRepo('f14');
    const docs = join(dir, 'docs-samples');
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, 'a.md'), '# 样例\n\n跑 `node scripts/foo.mjs` 即可。\n', 'utf8');
    writeFileSync(join(docs, 'b.md'), '# 另一篇\n\n没有命令。\n', 'utf8');

    const results = gatesInternals.checkDocs(dir, {
      docsDir: 'docs-samples',
      gates: [
        { id: 'hit', cmd: 'node scripts/foo.mjs', doc: true },
        { id: 'miss', cmd: 'node scripts/nope.mjs', doc: true },
        { id: 'ignored', cmd: 'node scripts/foo.mjs', doc: false },
      ],
    });
    eq(results.length, 2, '只检查 doc 为真的门禁');
    const hit = results.find((result) => result.id === 'hit');
    eq(hit.state, 'PASS', '命中应 PASS');
    includes(hit.detail, 'a.md', '应指出命中的文件');
    eq(results.find((result) => result.id === 'miss').state, 'FAIL', '缺失应 FAIL');

    // 目录不存在 → BLOCKED，且说明要给出可操作的出口（只说「不行」等于没说）
    const blocked = gatesInternals.checkDocs(dir, { docsDir: 'no-such-dir', gates: [{ id: 'x', cmd: 'x', doc: true }] });
    eq(blocked.length, 1, '阻塞时只给一条结论');
    eq(blocked[0].state, 'BLOCKED', '状态');
    includes(blocked[0].detail, '文档目录不存在', '说明');
    includes(blocked[0].detail, 'NUXT_SHUTTLE_DOCS_DIR', '要给出环境变量出口');
  });

  g.check('F15 run-gates 文档一致性：七条命令都在文档里', async () => {
    const config = JSON.parse(readFileSync(join(TEMPLATE_ROOT, gatesInternals.GATES_FILE), 'utf8'));
    const results = gatesInternals.checkDocs(TEMPLATE_ROOT, config);
    // 文档目录不可达时必须**显式失败**，不能静默记 BLOCKED 就算过：
    // 这条断言的全部意义就是「真的跟文档对照过」，静默跳过会让人误以为检查过了。
    const blocked = results.find((result) => result.state === 'BLOCKED');
    if (blocked) {
      assert(false, `${blocked.detail}。设 NUXT_SHUTTLE_DOCS_DIR 指过去，或确认 docsDir 相对路径`);
    }
    const bad = results.filter((result) => result.state !== 'PASS').map((result) => `${result.id}: ${result.detail}`);
    eq(bad, [], '文档里找不到命令的门禁');
    assert(results.length >= 6, `带 doc 判据的门禁太少：${results.length}`);
  });

  g.check('F16 跳过安装的仓库：依赖未落盘只提示、不报漂移', async () => {
    const dir = freshRepo('f16');
    await initRepo(dir, { ui: 'element-plus' });
    // 前提：这条仓库确实是「跳过安装」跑出来的，否则测的就不是这个场景
    eq(JSON.parse(readText(dir, 'template.config.json')).installed, false, '快照应记录 installed=false');

    const out = capturingEmitter();
    eq(await engineCli(['--root', dir, '--check'], { out }), 0, '--check 退出码应为 0');
    eq(out.text('drift'), '', '不该有任何漂移项');
    includes(out.text('note'), '尚未落盘', '应以提示说明依赖没装');
    includes(out.text('note'), 'pnpm add', '提示里要给出可粘贴的补跑命令');
  });

  g.check('F17 README 的关键事实与实现一致（防文档漂移）', async () => {
    // 这份文档已经漂移过三次（阶段表把 apply/install 写反、marker 只列 5 个、
    // Nuxt 版本落后）。它们不影响任何测试，只是让新人在第一页就建立错误的心智模型，
    // 所以这里把最容易漂的几条钉住 —— 只钉「代码里有唯一答案」的事实，不钉叙述性文字。
    const readme = readFileSync(join(TEMPLATE_ROOT, 'README.md'), 'utf8');

    // ① 令牌是进程级，一次性由锁承担（见 guard.ts 的注释）
    assert(!/一次性令牌/.test(readme), 'README 不许把令牌写成「一次性令牌」');
    assert(!/一次性随机值/.test(readme), 'README 不许把令牌写成「一次性随机值」');
    includes(readme, '进程级', 'README 要说明令牌的作用域是一个进程');

    // ② 阶段顺序：install 必须在 apply 之前（sections 要等依赖装完才落盘）
    const installAt = readme.indexOf('| 3 | `install`');
    const applyAt = readme.indexOf('| 4 | `apply`');
    assert(installAt > 0 && applyAt > 0, 'README 的五阶段表应包含 install 与 apply 两行');
    assert(installAt < applyAt, '阶段表顺序必须是 install 在 apply 之前');

    // ③ marker 数量：nuxt.config.ts 8 行 + package.json 1 + pnpm-workspace 1
    eq((readme.match(/\| `nuxt\.config\.ts` \| `TEMPLATE:/g) ?? []).length, 8, 'marker 表要列满 nuxt.config.ts 的 8 个区间');
    eq((readme.match(/\| `package\.json` \| `TEMPLATE:/g) ?? []).length, 1, 'marker 表要有 package.json 的 1 个区间');
    eq((readme.match(/\| `pnpm-workspace\.yaml` \| `TEMPLATE:/g) ?? []).length, 1, 'marker 表要有 pnpm-workspace 的 1 个区间');

    // ④ 组合数：与 matrix 的实跑结果一致（写在两处，改了候选要一起改）
    const matrix = JSON.parse(readFileSync(join(TEMPLATE_ROOT, 'server/utils/wizard/options.json'), 'utf8'));
    const dims = ['ui', 'preprocessor', 'atomic', 'render'].map(
      (key) => matrix.groups.find((g) => g.key === key).options.length,
    );
    const nominal = dims.reduce((a, b) => a * b, 1);
    includes(readme, `名义 ${nominal}`, 'README 的名义组合数要与选项数量一致');
    includes(readme, `名义 ${nominal} 种`, '正文章节里的名义组合数也要一致');

    // ⑤ 包管理器由 lockfile 推断，**不是**向导选项（plan.mjs 的 pickLockfile 是唯一判据）。
    //    写成「选择项之一」会让用户去界面上找那个并不存在的选项。
    assert(!/包管理器是选择项/.test(readme), 'README 不许把包管理器写成向导选项');
    includes(readme, 'lockfile 自动推断', 'README 要说明包管理器按 lockfile 推断');

    // ⑥ 渲染模式那几行在 TEMPLATE:RENDER 区间里（按定义归引擎），不在手写区。
    //    写成「改手写区即可」会让人改完发现 --check 报漂移，误以为是模板坏了。
    assert(!/手写区即可/.test(readme), '渲染模式不在手写区，README 不许这么写');
    includes(readme, '`TEMPLATE:RENDER` 区间内', '已知边界要指明渲染模式所在的 marker 区间');
    includes(readme, '算成一项漂移', '要说清改完 marker 区间后 --check 会报漂移（预期内）');
  });

  g.check('F18 --clean-sandbox 只删 run-* 并保留本次目录', async () => {
    // 沙箱默认永不删除（受限环境里 rmSync 会挂住），清理必须是显式、收敛、可拒绝的动作。
    // 这条断言盯的就是「收敛」：只删根下一层的 run-*，其余一概不碰。
    const root = join(RUN_DIR, 'sandbox-clean', 'nuxt-init-selftest');
    writeText(join(root, 'run-old'), 'x.txt', 'x'.repeat(1024));
    ensureDir(join(root, 'run-keep'));
    ensureDir(join(root, 'not-a-run'));

    // 防护 ①：根目录名不是 nuxt-init-selftest 就整体拒绝（挡住手滑的 root 参数）
    let refused = '';
    try {
      cleanSandbox({ root: join(RUN_DIR, 'sandbox-clean') });
    } catch (err) {
      refused = err.message;
    }
    includes(refused, 'nuxt-init-selftest', '根目录名不对时必须拒绝');
    assert(exists(root, 'run-old'), '被拒绝时一个目录都不许删');

    const result = cleanSandbox({ root, keep: ['run-keep'] });
    eq(result.removed, ['run-old'], '只删 run-*，且跳过 keep 里的目录');
    assert(result.bytes >= 1024, `要报出释放的字节数（实际 ${result.bytes}）`);
    assert(!exists(root, 'run-old'), 'run-old 应被删掉');
    assert(exists(root, 'run-keep'), '本次运行的目录必须保留（失败时要进去看）');
    assert(exists(root, 'not-a-run'), '非 run-* 目录不在清理范围');
  });

  g.check('F19 产物仓库里矩阵与自测友好跳过；模板本体文件被误删时仍必须报错', async () => {
    // 实测背景（2026-12-04 第 22 轮）：产物仓库保留 `scripts/`（`check` / `verify` / `gates`
    // 要用），`package.json` 手写区里也留着 `matrix` / `selftest` 两个脚本 —— 而它们要读的
    // `options.json` 是引导期文件，初始化时已按白名单删除。于是产物里：
    //   `pnpm matrix`   → ENOENT 堆栈、退 1
    //   `pnpm selftest` → ENOENT 堆栈、退 1（死在**导入期**的顶层 readFileSync）
    //   `pnpm gates`    → PASS 4 / FAIL 2 / BLOCKED 1
    // 而首页「下一步」第 4 条写的正是 `pnpm run gates`：每个产物仓库的第一次门禁都是红的，
    // 且红的原因是堆栈而不是「代码坏了」—— 这正是「选了就崩」那一族。
    //
    // 修法不是删脚本（`package.json` 手写区逐字节不动），而是让它们认得出「这里是产物仓库」：
    // 判据必须两个条件同时成立，见 matrix.mjs 的 templateOnlySkipReason。
    const product = freshRepo('f19');
    const optionsRel = join('server', 'utils', 'wizard', 'options.json');

    // ① 构造「已初始化的产物」形态：有小票、没有候选清单
    writeJson(product, 'template.config.json', { schemaVersion: '1.0.0', plan: { picked: {} } });
    unlinkSync(join(product, optionsRel));
    const reason = templateOnlySkipReason(product);
    assert(reason, '有 template.config.json 且没有 options.json 时必须判为「产物仓库」');
    includes(reason, '没有候选可枚举', '跳过原因要说清「没有候选可枚举」，不能只写「跳过」');

    // ② 矩阵：真跑一次进程（不是调函数），退出码 0 + 说明里带「跳过」
    const matrixRun = spawnSync(process.execPath, [join(product, 'scripts/matrix.mjs'), '--root', product], {
      encoding: 'utf8',
    });
    eq(matrixRun.status, 0, `产物里 matrix 的退出码（stderr：${(matrixRun.stderr ?? '').slice(0, 200)}）`);
    includes(matrixRun.stdout, '跳过：', 'stdout 要明说跳过，不能静默退 0');
    assert(!/ENOENT/.test(matrixRun.stderr ?? ''), '不许再甩 ENOENT 堆栈');

    // ③ 自测：跑产物里那份**自己的**副本（TEMPLATE_ROOT 取自脚本位置，这才是真实路径）
    const selftestRun = spawnSync(process.execPath, [join(product, 'scripts/selftest.mjs')], { encoding: 'utf8' });
    eq(selftestRun.status, 0, `产物里 selftest 的退出码（stderr：${(selftestRun.stderr ?? '').slice(0, 300)}）`);
    includes(selftestRun.stdout, '跳过：', 'selftest 也要明说跳过');
    assert(!/ENOENT/.test(selftestRun.stderr ?? ''), 'selftest 不许在导入期就抛 ENOENT（原先正是死在这里）');

    // ④ 反向对照（这条比 ②③ 更重要）：模板本体丢了 options.json 却**没有**小票 ——
    //    那是文件被误删而不是产物，必须照旧报错；用「跳过」盖掉等于让真正的损坏静默通过。
    unlinkSync(join(product, 'template.config.json'));
    eq(templateOnlySkipReason(product), null, '没有小票时不许判为产物仓库');
    const brokenRun = spawnSync(process.execPath, [join(product, 'scripts/matrix.mjs'), '--root', product], {
      encoding: 'utf8',
    });
    assert(brokenRun.status !== 0, '模板本体缺 options.json 时必须失败退出，不能被「跳过」掩盖');
    assert(!/跳过：/.test(brokenRun.stdout ?? ''), '这种情况不许打印跳过');
  });

  g.check('F20 第 12 项认得已知的版本漂移，并把解法直接说出来', async () => {
    // 实测背景（2026-12-05，/tmp 真产物 tdesign+less+unocss+ssr+vee-validate 与另一份 hybrid 产物）：
    // 第 12 项失败时吐的是 `ERR_PACKAGE_PATH_NOT_EXPORTED` 的 node 堆栈 —— 用户读不出
    // 「typescript 装到 7.x 了」。`ts-strict` 又是默认勾选，于是**每个默认产物**都撞这一段。
    // 解法（钉回 5.9）写在 README 里，但人是在报错现场找答案的，所以失败说明里也念一遍。
    const { typecheckDriftHint, formatTypecheckFailure } = verifyInternals;

    // ① 两类真实输出（原文截自实跑日志）
    const vueTsc = [
      '    at Object.run (/tmp/x/node_modules/.pnpm/vue-tsc@3.3.14_typescript@7.0.2/node_modules/vue-tsc/index.js:64:20)',
      "  code: 'ERR_PACKAGE_PATH_NOT_EXPORTED'",
    ];
    includes(typecheckDriftHint(vueTsc.join(' | ')), 'typescript@^5.9.0', 'vue-tsc 那条要给出钉版本的命令');
    includes(
      typecheckDriftHint('Error: typescript-eslint does not support TS 7.0.'),
      'typescript@^5.9.0',
      'typescript-eslint 那条同样是版本问题，解法相同',
    );

    // ② 无关失败不许硬塞解法：错把真正的类型错误当漂移，用户会先去改错地方
    eq(typecheckDriftHint('TS2345: Argument of type string is not assignable'), null, '真类型错误不该被认成漂移');
    eq(typecheckDriftHint(''), null, '空输出不误报');
    eq(
      typecheckDriftHint("code: 'ERR_PACKAGE_PATH_NOT_EXPORTED'"),
      null,
      '只有错误码、没有 vue-tsc / typescript 字样时不下结论（别的包的 exports 问题也长这样）',
    );

    // ③ 认得出来就只印解法：堆栈对用户没有信息量，还会把解法挤到行尾
    const driftDetail = formatTypecheckFailure({ label: 'pnpm run typecheck', reason: '退出码 1', tailLines: vueTsc });
    includes(driftDetail, '已知版本漂移', '失败说明要读得出「这是已知漂移」');
    includes(driftDetail, 'pnpm add -D typescript@^5.9.0', '要给出能直接跑的命令');
    assert(!driftDetail.includes('ERR_PACKAGE_PATH_NOT_EXPORTED'), '认出来之后不该再把堆栈贴一遍');

    // ④ 认不出来的失败：最后几行输出必须保留 —— 那才是排查真问题的入口
    const plain = formatTypecheckFailure({
      label: 'pnpm run typecheck',
      reason: '退出码 2',
      tailLines: 'a\nb\nc\nd\ne\nf\ng'.split('\n'),
    });
    includes(plain, '退出码 2', '失败原因要在');
    includes(plain, 'c | d | e | f | g', '只保留最后 6 行（否则长输出会淹没结论）');
    assert(!plain.includes('已知版本漂移'), '认不出来时不许贴漂移结论');
  });
}

/* ================================================================== *
 * R 冲突规则命中（`--rules`）
 * ================================================================== */

{
  const g = group('R', '冲突规则命中');

  /** 为一条规则构造「必然命中」的选择：把 when 里的条件逐条满足 */
  function sampleFor(rule) {
    const raw = {};
    for (const [key, expect] of Object.entries(rule.when)) {
      raw[key] = Array.isArray(expect) ? [expect[0]] : expect;
    }
    return raw;
  }

  g.check('R1 全部规则可被构造出来，且 level 与声明一致', async () => {
    eq(OPTIONS.rules.length, 26, '规则总数');
    const missed = [];
    for (const rule of OPTIONS.rules) {
      const selection = normalizeSelection(OPTIONS, sampleFor(rule));
      // 实验性规则默认是关闭的，所以验它时必须让开关保持关闭
      const hits = validateSelection(OPTIONS, selection, { allowExperimental: false });
      const hit = hits.find((item) => item.rule === rule.id);
      if (!hit) missed.push(rule.id);
      else if (hit.level !== rule.level) missed.push(`${rule.id}（期望 ${rule.level}，实际 ${hit.level}）`);
    }
    eq(missed, [], '没被命中或 level 不符的规则');
  });

  g.check('R2 阻断级规则 2 条，其中实验性 1 条', async () => {
    const blocks = OPTIONS.rules.filter((rule) => rule.level === 'block');
    eq(blocks.length, 2, '阻断级规则数');
    eq(blocks.filter((rule) => rule.experimental).length, 1, '其中实验性的条数');
    // 实验性规则在开关打开后必须失效
    const vuetify = blocks.find((rule) => rule.experimental);
    const selection = normalizeSelection(OPTIONS, sampleFor(vuetify));
    eq(validateSelection(OPTIONS, selection, { allowExperimental: true }).filter((h) => h.rule === vuetify.id), [], '开关打开后仍命中');
  });

  g.check('R3 warn / block 的文案必须给「出路」', async () => {
    const bad = OPTIONS.rules
      .filter((rule) => rule.level === 'warn' || rule.level === 'block')
      .filter((rule) => !rule.message.includes('出路：'))
      .map((rule) => rule.id);
    eq(bad, [], '缺「出路」的规则');
  });

  g.check('R4 实验性选项必须写明理由', async () => {
    const bad = OPTIONS.rules
      .filter((rule) => rule.experimental)
      .filter((rule) => !rule.experimentalReason && !rule.message)
      .map((rule) => rule.id);
    eq(bad, [], '实验性规则缺理由');
  });

  g.check('R5 阻断的判定顺序：先形状、再规则，非法值不落到规则里', async () => {
    let message = '';
    try {
      buildPlan(OPTIONS, { selection: normalizeSelection(OPTIONS, { ui: 'not-exist' }) });
    } catch (err) {
      message = err.message;
    }
    // buildPlan 本身不校验形状，所以这里不该抛；顺序断言在 assertShape 与 preparePlan
    let threw = false;
    try {
      assertShape(OPTIONS, { ui: 'not-exist' });
    } catch {
      threw = true;
    }
    assert(threw, '非法枚举值必须在形状断言这一层被拒');
    eq(message, '', 'buildPlan 不该替调用方做形状校验');
  });
}

/* ================================================================== *
 * G 全矩阵
 * ================================================================== */

{
  const g = group('G', '全矩阵');

  g.check('G1 enumerate 展开的组合数 = 各单选项组取值数之积', async () => {
    const combos = enumerate(OPTIONS.groups);
    const expected = ['ui', 'preprocessor', 'atomic', 'render']
      .map((key) => BY_KEY.get(key).options.length)
      .reduce((a, b) => a * b, 1);
    eq(combos.length, expected, '组合数');
    eq(combos.length, 384, '名义组合数（与文档一致）');
    eq(new Set(combos.map((c) => describeSelection(OPTIONS, normalizeSelection(OPTIONS, c)))).size, 384, '组合应当互不相同');

    // 门禁清单里写的组合数也是「文档事实」：ui 组加一个候选后，gates.json 的 why 还写着
    // 「240 个组合」——它不是错别字，而是一条本该帮后来者判断「矩阵扫得全不全」的说明
    // 变成了误导。这里把它跟上面算出来的数字钉在一起，加候选时忘改就会红。
    const gates = JSON.parse(readFileSync(join(TEMPLATE_ROOT, gatesInternals.GATES_FILE), 'utf8'));
    const matrixWhy = gates.gates.find((gate) => gate.id === 'matrix')?.why ?? '';
    const mentioned = matrixWhy.match(/(\d+)\s*个组合/);
    assert(Boolean(mentioned), 'gates.json 的 matrix.why 应当写明组合数（`N 个组合`）');
    eq(Number(mentioned[1]), combos.length, 'gates.json 里写的组合数');
  });

  g.check('G2 全矩阵扫描：320 有效 / 64 阻断 / 0 失败', async () => {
    const result = scanMatrix(SHARED_REPO, {});
    eq(result.nominal, 384, '名义组合数');
    eq(result.valid, 320, '有效组合数');
    eq(result.blocked, 64, '阻断组合数');
    eq(result.experimental, 48, '其中实验性阻断数');
    eq(result.failures.length, 0, `失败组合：${JSON.stringify(result.failures.slice(0, 3))}`);
    eq(result.passed, result.valid, '通过数应等于有效数');
  });

  g.check('G3 解除实验性后有效集扩大（Vuetify 48 种回到可选）', async () => {
    const result = scanMatrix(SHARED_REPO, { allowExperimental: true });
    eq(result.valid, 368, '允许实验性时的有效组合数');
    eq(result.blocked, 16, '允许实验性时的阻断组合数');
    eq(result.failures.length, 0, '失败组合');
  });

  g.check('G4 每个有效组合的样式入口都含固定基线 base.css', async () => {
    const bad = [];
    for (const combo of enumerate(OPTIONS.groups)) {
      let ctx;
      try {
        ctx = engineInternals.planFromRaw(SHARED_REPO, combo, {});
      } catch {
        continue;
      }
      if (!ctx.plan.cssEntries.includes('~/assets/styles/base.css')) bad.push(describeSelection(OPTIONS, combo));
    }
    eq(bad, [], '缺少 base.css 的组合');
  });
}

/* ================================================================== *
 * H 变异性（变异实验）
 *
 * 每条都做同一件事：把被测对象**故意改坏一格**，断言必须变红。
 * 只写「改坏了会报红」的注释不算，这里真的跑一遍。
 * ================================================================== */

{
  const g = group('H', '变异性');

  g.check('H1 从删除清单里去掉一项 → 第 3 项断言报红', async () => {
    const dir = freshRepo('h1');
    await initRepo(dir, { ui: 'none' });
    // 变异：把第 3 项本来要抓的东西「恢复」出来（模拟引擎漏删）
    const target = join(dir, WIZARD_FILES[WIZARD_FILES.length - 1]);
    writeText(dir, WIZARD_FILES[WIZARD_FILES.length - 1], '// 本应被删除的引导器文件\n');
    assert(existsSync(target), '变异没生效：文件没写进去');

    const { out, promise } = verifyRepo(dir);
    eq(await promise, 1, 'verify 退出码');
    includes(out.text(), 'FAIL  3', '第 3 项应报红');
    assert(!out.has('PASS  3'), '第 3 项不该同时是 PASS');
  });

  g.check('H2 清空一个引导器目录失败 → 第 4 项断言报红', async () => {
    const dir = freshRepo('h2');
    await initRepo(dir, { ui: 'none' });
    writeText(dir, 'app/components/wizard/Leftover.vue', '<template><div /></template>\n');

    const { out, promise } = verifyRepo(dir);
    eq(await promise, 1, 'verify 退出码');
    includes(out.text(), 'FAIL  4', '第 4 项应报红');
    includes(out.text(), 'Leftover.vue', '应列出残留文件');
  });

  g.check('H3 样式入口被手工加一项 → 第 7 项断言报红', async () => {
    const dir = freshRepo('h3');
    await initRepo(dir, { ui: 'none', preprocessor: 'none' });
    const path = join(dir, 'nuxt.config.ts');
    const patched = readFileSync(path, 'utf8')
      .replace("~/assets/styles/base.css']", "~/assets/styles/base.css', '~/assets/styles/extra.css']");
    assert(patched.includes('extra.css'), '变异没生效：样式入口没被改到');
    writeFileSync(path, patched, 'utf8');

    const { out, promise } = verifyRepo(dir);
    eq(await promise, 1, 'verify 退出码');
    includes(out.text(), 'FAIL  7', '第 7 项应报红');
    includes(out.text(), 'extra.css', '应点名多出来的入口');
  });

  g.check('H4 首页没换掉 → 第 8 项断言报红', async () => {
    const dir = freshRepo('h4');
    await initRepo(dir, { ui: 'none' });
    writeText(
      dir,
      'app/pages/index.vue',
      "<script setup>\nawait navigateTo('/setup', { redirectCode: 302 })\n</script>\n<template><div /></template>\n",
    );

    const { out, promise } = verifyRepo(dir);
    eq(await promise, 1, 'verify 退出码');
    includes(out.text(), 'FAIL  8', '第 8 项应报红');
  });

  g.check('H5 锁文件残留 → 第 10 项断言报红', async () => {
    const dir = freshRepo('h5');
    await initRepo(dir, { ui: 'none' });
    writeText(dir, engineInternals.LOCK_FILE, '{}');

    const { out, promise } = verifyRepo(dir);
    eq(await promise, 1, 'verify 退出码');
    includes(out.text(), 'FAIL 10', '第 10 项应报红');
  });

  g.check('H6 期望值改错 → 断言必须变红（证明断言真的在比）', async () => {
    // 取一条真实断言，把期望值改掉，验证它确实会失败。
    // 如果改错了期望值还是绿的，说明那条断言根本没在比 —— 这就是「装饰性门禁」。
    const ctx = ctxOf({ render: 'ssr' });
    const expected = 'ssr: true,';
    includes(ctx.sections['nuxt.config.ts'].RENDER, expected, '真实期望');
    let red = false;
    try {
      includes(ctx.sections['nuxt.config.ts'].RENDER, 'nitro: { preset: \'static\' }', '故意改错的期望');
    } catch {
      red = true;
    }
    assert(red, '把期望值改错后断言必须报红');
  });

  g.check('H7 门禁的四个状态互不混淆：BLOCKED 不能算 PASS', async () => {
    // 「四态」是运行器的判定语义（run-gates.mjs 的 exitCodeFor），不是本文件另写一份。
    // 关键点：只有 PASS 是 0；BLOCKED（没跑成）与 FAIL（跑错了）都要让 CI 变红，
    // 否则「环境没准备好」会被静默当成「检查通过」。
    const states = ['PASS', 'FAIL', 'BLOCKED', 'TIMEOUT'];
    eq(states.map((state) => exitCodeFor(state)), [0, 1, 1, 1], '退出码映射');
    assert(exitCodeFor('BLOCKED') !== exitCodeFor('PASS'), 'BLOCKED 不能与 PASS 同码');
    assert(exitCodeFor('BLOCKED') === exitCodeFor('FAIL'), 'BLOCKED 与 FAIL 同为红，但语义不同（下面验文案）');

    // 语义差别体现在文案上：四个状态各自可辨，且不会互相冒充
    const labels = states.map((state) => formatState(state));
    eq(labels, ['PASS', 'FAIL', 'BLOCKED', 'TIMEOUT'], '状态文案');
    eq(new Set(labels).size, 4, '四个文案互不相同');

    // 变异：把 BLOCKED 当成 0 —— 这正是「装饰性门禁」的典型写法，必须被这条断言拦住
    const wrong = (state) => (state === 'PASS' || state === 'BLOCKED' ? 0 : 1);
    assert(wrong('BLOCKED') !== exitCodeFor('BLOCKED'), '若两者相同，本条断言就拦不住「跳过当通过」');
  });
}

/* ------------------------------------------------------------------ *
 * 运行器
 * ------------------------------------------------------------------ */

function printHelp() {
  process.stdout.write(`${[
    'Nuxt Shuttle 引擎自测',
    '',
    '用法：node scripts/selftest.mjs [选项]',
    '',
    '  --group <KEY>   只跑某一组（可重复，如 --group A --group H）',
    '  --only <ID>     只跑编号匹配的断言（可重复；精确到编号，如 --only F2 不会命中 F16）',
    '  --rules         只跑冲突规则组（等价于 --group R）',
    '  --list          列出分组与断言名，不执行',
    '  --clean-sandbox 先清掉沙箱里旧的 run-* 目录（保留本次运行的），再跑测',
    '  -h, --help      显示本帮助',
    '',
    `沙箱目录：${RUN_DIR}`,
    '退出码：0 全绿 / 1 有失败 / 2 参数错误（在已初始化的产物仓库里跳过并返回 0 —— 那里没有向导代码可测）',
  ].join('\n')}\n`);
}

export function parseArgs(argv) {
  const out = { groups: [], only: [], list: false, cleanSandbox: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') out.help = true;
    else if (token === '--list') out.list = true;
    else if (token === '--clean-sandbox') out.cleanSandbox = true;
    else if (token === '--rules') out.groups.push('R');
    else if (token === '--only') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--only 需要一个断言编号');
      out.only.push(value);
      index += 1;
    } else if (token === '--group') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--group 需要一个组名');
      out.groups.push(value.toUpperCase());
      index += 1;
    } else throw new Error(`未知参数：${token}`);
  }
  return out;
}

export async function runSelftest(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`参数错误：${err.message}\n`);
    return 2;
  }
  if (args.help) {
    printHelp();
    return 0;
  }

  // 产物仓库里没有向导源码（初始化时按白名单删了），一条断言都跑不起来。
  // 判据与 matrix 共用同一份（templateOnlySkipReason），两处不可能漂移：
  // 只满足「没有 options.json」而不满足「有 template.config.json」时**不跳过** ——
  // 那是模板本体的文件被误删，必须照旧报错。
  if (TEMPLATE_ONLY_REASON) {
    process.stdout.write(`跳过：${TEMPLATE_ONLY_REASON}\n`);
    return 0;
  }
  if (args.cleanSandbox) {
    // 显式开关：默认路径一个目录都不删（理由见 sandbox.mjs 文件头 ②）。
    // 保留本次运行的目录 —— 下面万一条断言失败，人还得进去看被改坏的那个仓库。
    try {
      const { removed, bytes } = cleanSandbox({ root: sandboxRoot(), keep: [RUN_DIR] });
      process.stdout.write(
        removed.length
          ? `已清理 ${removed.length} 个旧沙箱目录，释放约 ${(bytes / 1024 / 1024).toFixed(1)} MB（保留本次 ${RUN_DIR}）\n`
          : `沙箱里没有可清理的旧目录（${sandboxRoot()}）\n`,
      );
    } catch (err) {
      process.stderr.write(`清理沙箱失败：${err.message}\n`);
      return 2;
    }
  }
  const selected = CASES.filter((item) => {
    if (args.groups.length && !args.groups.includes(item.group)) return false;
    // 编号用词边界锚定：`--only F1` 不该把 F10~F16 一并捞进来
    if (args.only.length && !args.only.some((id) => new RegExp(`^${id}\\b`).test(item.name))) return false;
    return true;
  });
  if (!selected.length) {
    process.stderr.write(`没有匹配的断言：${[...args.groups, ...args.only].join(', ')}\n`);
    return 2;
  }

  if (args.list) {
    let current = null;
    for (const item of selected) {
      if (item.group !== current) {
        current = item.group;
        process.stdout.write(`\n[${item.group}] ${item.title}\n`);
      }
      process.stdout.write(`  ${item.name}\n`);
    }
    const scope = args.groups.length || args.only.length ? '（已筛选）' : '';
    process.stdout.write(`\n共 ${selected.length} 条断言${scope}\n`);
    return 0;
  }

  process.stdout.write(`沙箱：${RUN_DIR}\n`);
  const failures = [];
  let passed = 0;
  let current = null;

  for (const item of selected) {
    if (item.group !== current) {
      current = item.group;
      process.stdout.write(`\n[${item.group}] ${item.title}\n`);
    }
    try {
      // 每条断言独立 try：一条失败不能吞掉后面的（同 verify 的纪律）
      // eslint-disable-next-line no-await-in-loop
      await item.fn();
      passed += 1;
      process.stdout.write(`  PASS  ${item.name}\n`);
    } catch (err) {
      failures.push({ name: item.name, group: item.group, message: err.message });
      process.stdout.write(`  FAIL  ${item.name}\n        ${err.message}\n`);
    }
  }

  process.stdout.write(`\n自测：${passed}/${selected.length} 通过`);
  if (failures.length) process.stdout.write(`，失败 ${failures.length} 项`);
  process.stdout.write('\n');

  for (const failure of failures) {
    process.stdout.write(`  ✗ [${failure.group}] ${failure.name}：${failure.message}\n`);
  }

  if (failures.length) {
    process.stdout.write(`\n沙箱保留在 ${RUN_DIR}，可以进去看被改坏的那几个仓库。\n`);
    return 1;
  }
  return 0;
}



if (isDirectRun(import.meta.url)) {
  runSelftest(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`自测崩溃：${err.stack ?? err.message}\n`);
      process.exitCode = 1;
    });
}

export const internals = { CASES, TEMPLATE_ROOT, RUN_DIR, freshRepo, initRepo };
