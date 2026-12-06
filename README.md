# nuxt-shuttle

自举式 Nuxt 4 通用模板：**默认零依赖、纯 CSS 起步**，首次 `pnpm dev` 打开一个类似
Spring Initializr 的选择页，选完技术栈点「初始化项目」，模板会**删掉选择页的前后端、
改写配置、按选择装依赖**，交给你一份干净的普通 Nuxt 工程。

```
克隆 → pnpm install → pnpm dev → 网页上点选 → 初始化项目 → 得到自己的工程
```

## 为什么是「自举」而不是「生成器」

| | 外部 CLI 生成器 | 云端脚手架站 | 本模板（模板内自举） |
| --- | --- | --- | --- |
| 需要额外安装 | 是 | 否 | 否 |
| 选择界面 | 命令行问答 | 浏览器 | 浏览器（模板自带） |
| 产物里有生成器痕迹 | 无 | 无 | 无（引导器已自删） |
| 可离线 | 是 | 否 | 是 |
| 复杂度在哪 | 生成器 | 站点 | **一次性的、可预演可回滚的初始化过程** |

核心取舍：**把复杂度从「产物」挪到「初始化过程」**。产物回到一个任何人都能接手的
普通 Nuxt 工程，而复杂性集中在一次性的引擎里。

## 快速开始

```shell
# ① 装依赖（引导期只需要 nuxt）
pnpm install

# ② 起开发服务
pnpm dev
#    打开 http://localhost:3000 → 自动跳转到 /setup 选择页

# ③ 在页面上选技术栈 → 点「初始化项目」
#    跑完后按页面提示：pnpm dev 重启即可
```

只想看看会发生什么、不真的动文件：

```shell
node scripts/init.mjs --selection ./my-selection.json --dry-run
```

选择页底部的「导出选择文件」下载的正是这份 `selection.json`，「导入选择文件」可以把它读回来（按当前候选清单校验并归一化）；进度页的「复制日志 / 下载日志」导出的是页面展示层日志，可直接贴进 issue。全文日志按执行摘要里的「日志文件」路径找。其他顺手的细节：多选「新增」弹窗支持按名称 / 说明搜索候选；上翻日志后出现「↓ 回到底部」浮钮，点一下恢复自动跟随；日志上方有「只看错误」开关（只过滤视图，复制与下载仍是全部）；进度条按已完成阶段数推进，「第 n / 5 步」与已运行时长并在同一行；完成 / 失败后显示总耗时；预览弹窗里的安装命令可一键复制。

两个容易被忽略的稳定性细节：候选清单首次加载失败时会以 400ms / 1200ms 的节奏自动重试两次（dev 服务刚重启的间隙不该让人面对一块死界面），仍失败才显示错误与「重新加载候选清单」；两个 POST 接口共用一个 64 KB 的请求体上限，超限直接 413 —— 与「导入选择文件」的尺寸限制是同一个数。

## 引导期目录

```text
nuxt-shuttle/
├─ app/
│  ├─ app.vue                        # 应用根（NuxtRouteAnnouncer + NuxtPage，路由切换有读屏播报）
│  ├─ pages/
│  │  ├─ index.vue                   # 引导期：重定向到 /setup
│  │  └─ setup/
│  │     ├─ index.vue                # 选择页（只负责「选」）
│  │     └─ progress.vue             # 初始化进度：独立整页（SSE / 轮询锁文件）
│  ├─ components/wizard/             # 引导期专用控件（初始化时整体删除）
│  ├─ assets/styles/
│  │  ├─ tokens.css                  # 令牌层（四选一：按预处理器只留一个变体）
│  │  ├─ base.css                    # 基础层（保留）
│  │  └─ wizard.css                  # 选择页布局（初始化时删除）
│  └─ utils/wizard/                  # 类型与状态机（初始化时删除）
├─ server/
│  ├─ api/wizard/                    # schema / plan / init / status（初始化时删除）
│  ├─ utils/wizard/                  # options.json + 校验 + 安全闸（初始化时删除）
│  └─ plugins/                       # dev-only 令牌注入
├─ shared/                           # 前后端共享（保留）
├─ scripts/                          # 引擎（保留，可重跑可审计）
│  ├─ init.mjs                       # 初始化引擎（五阶段）
│  ├─ verify.mjs                     # 初始化后 12 项断言
│  ├─ selftest.mjs                   # 引擎自测（含变异测试）
│  ├─ matrix.mjs                     # 全矩阵 dry-run
│  ├─ gates.json / run-gates.mjs     # 门禁清单与运行器
│  ├─ lib/                           # 子进程封装 / 沙箱 / 「是不是直接运行」判据
│  └─ templates/                     # 初始化后要落盘的基线文件模板
├─ docs/gates.md                     # 门禁命令速查（--check 反查它，防命令与文档脱节）
├─ .github/workflows/checks.yml      # 模板本体 CI（初始化时删除：产物里没有 options.json）
├─ nuxt.config.ts                    # 含 8 个 marker 区间
├─ package.json                      # 含 1 个 marker 区间（scripts）
└─ pnpm-workspace.yaml               # 含 1 个 marker 区间（ALLOW_BUILDS）
```

四个「区」决定引擎的删除边界：

| 区 | 路径 | 初始化后 |
| --- | --- | --- |
| 前端引导区 | `app/pages/setup/`、`app/components/wizard/`、`app/utils/wizard/` | 整个删除 |
| 服务端引导区 | `server/api/wizard/`、`server/utils/wizard/` | 整个删除 |
| 样式基线 | `base.css`（固定）+ `tokens.*`（四选一） | 保留 `base.css` 与选中的那个变体，其余三个删除 |
| 引擎区 | `scripts/` | 保留（可重跑、可审计） |

还有第四类：**覆盖区** —— 初始化时必须被「换掉」的文件（不是删掉，也不是按选项生成），
模板原样躺在 `scripts/templates/baseline/`：

| 覆盖项 | 为什么必须换 |
| --- | --- |
| `app/pages/index.vue` | 引导期它是「把人送到 /setup」的重定向页，产物里 `/setup` 已经不存在 |
| `server/api/health.get.ts` | Dockerfile 的 `HEALTHCHECK` 打的就是它，引导期不需要 |
| `README.md` | 仓库根这份是**模板本体**的说明书：教人 `pnpm dev` 打开选择页、点「初始化项目」，还逐段解释 marker 与选项。产物里这些全没了，留着它等于留一份「照着做必然失败」的文档（selftest B30 钉着） |

覆盖是幂等的（模板内容固定），而且**不参与漂移检测**：`init --check` 只比对依赖、marker
区间、引导器残留、被删文件复活与锁 —— 换掉之后随你怎么改都不会报漂移。

## 初始化做了什么（五阶段）

| 阶段 | 名称 | 输出 | 失败是否可继续 |
| --- | --- | --- | --- |
| 1 | `plan` | 变更计划（内存对象，不落盘） | ❌ 校验失败即退出，**不写任何文件** |
| 2 | `snapshot` | `.init-backup/<timestamp>/` 完整副本 + `manifest.json` | ❌ 快照不完整即退出 |
| 3 | `install` | `package.json` 依赖已更新、`node_modules` 已装、lockfile 已收敛 | ⚠️ 失败保留锁与快照 |
| 4 | `apply` | 引导器已删除、配置 marker 已改写、`template.config.json` + 锁文件已写 | ⚠️ 累积失败，最后统一报告 |
| 5 | `verify` | 12 项断言结果 + 人类可读报告 | ⚠️ 不自动回滚，由你决定 |

### marker 区间

配置文件从一开始就带 marker，让引擎知道「哪里可以写」：

| 文件 | 区间键 | 内容 |
| --- | --- | --- |
| `nuxt.config.ts` | `TEMPLATE:IMPORTS` | 顶层 `import`（如 Tailwind 的 vite 插件） |
| `nuxt.config.ts` | `TEMPLATE:MODULES` | `modules: [...]` |
| `nuxt.config.ts` | `TEMPLATE:MODULE_OPTIONS` | 各候选自己的配置段（`build.transpile`、`i18n`、`site` 等） |
| `nuxt.config.ts` | `TEMPLATE:VITE` | `vite: { plugins: [...] }` |
| `nuxt.config.ts` | `TEMPLATE:CSS` | `css: [...]` |
| `nuxt.config.ts` | `TEMPLATE:RUNTIME` | `runtimeConfig: {...}` |
| `nuxt.config.ts` | `TEMPLATE:RENDER` | `ssr` / `nitro.preset` / `routeRules` |
| `nuxt.config.ts` | `TEMPLATE:TYPESCRIPT` | `typescript: {...}` |
| `package.json` | `TEMPLATE:SCRIPTS` | 生成的 npm scripts |
| `pnpm-workspace.yaml` | `TEMPLATE:ALLOW_BUILDS` | pnpm 11 的 `allowBuilds` 白名单（必须在 install 之前写好） |

规则：marker 必须成对出现（缺一个引擎直接报错退出）；引擎**只替换两个 marker 之间的
全部内容**；区间之外的「手写区」逐字节不动。

## 样式入口顺序（唯一的硬约束）

```
① 原子化引擎的 base  ② tokens  ③ base  ④ UI 组件库样式  ⑤ 业务入口 main.css
```

CSS 的层叠只看加载顺序与选择器权重：原子化框架的 reset 必须在你的样式**之前**，
UI 组件库的样式必须在你的业务样式**之前**。这个顺序在所有主流组合里都成立，所以写死。

③ 这一层（`base-css` 槽）里除了固定的 `base.css`，还可能多一个 `dark.css`
（选了「Color Mode 明暗主题」时生成）。它只声明 `.dark` 下的 CSS 变量、不含选择器布局，
所以和 `base.css` 的先后无所谓 —— 它靠 `:root.dark` 把特异性提到 0,2,0，
不会被 `:root` 上的浅色声明反超。

三条纯 CSS 纪律：不用 `!important`（唯一例外写在 `base.css` 的 reduced-motion 块里，
它同时压住 transition、关键帧动画与 `scroll-behavior: smooth`）、
不在组件里写行内 `style` 表达布局、`wizard.css` **不进**全局 `css` 数组。

主色上的文字用 `var(--on-brand)`，不要写 `#fff`：白字在品牌绿 `#00c16a` 上只有
2.38:1，低于 WCAG AA 的 4.5:1，而 `--on-brand` 是 6.99:1。这条由 selftest B18
按 WCAG 的相对亮度公式复核，换品牌色时会一起算。

## 暗色模式的两条路径

模板默认就跟随系统：`tokens.*` 里的
`@media (prefers-color-scheme: dark) { :root:not(.light) { … } }` 覆盖语义色。
`:not(.light)` 这个守卫是给下面第二条路径用的 —— 没选 Color Mode 的项目永远不会有
`.light` 类，所以对它们是空操作。

选了「Color Mode 明暗主题」（modules 组）之后，`@nuxtjs/color-mode` 会把 `.dark` /
`.light` 挂到 `<html>` 上，用户可以显式选择与系统相反的偏好。手动切深色那条路读的是
`app/assets/styles/dark.css` 里的 `:root.dark` 块。

**两处的暗色令牌必须逐条相同**，否则会出现「系统深色的用户正常、手动切深色的用户掉色」
这种只在个别人机器上复现的问题。selftest B17 在逐条比对，改配色时两处一起改。

第三方组件库通常有自己的暗色开关，而且都不认 `.dark` 类：Arco 认 `body[arco-theme='dark']`，
TDesign 认 `html[theme-mode='dark']`，Vant 认 `<van-config-provider theme="dark">` 挂在自己那层元素上的
`.van-theme-dark`。与 Color Mode 同选而不同步时，症状是「一半界面变深、按钮与表格仍是亮的」，
且不报任何错 —— 向导对这三种组合各给一条 `warn` 规则，出路是把 `useColorMode().value` 同步到
组件库自己的开关上（Vant 就是 `:theme="colorMode.value === 'dark' ? 'dark' : 'light'"`）。

**Element Plus 是例外**：它的暗色变量就在 `theme-chalk/dark/css-vars.css`（2.9 KB），
选择器写的是 `html.dark`，而 Color Mode 挂的正是 `<html class="dark">` —— 所以只需要把这份
CSS 引进来，不需要任何同步代码。候选已把两份样式都声明进 ui 槽（`dist/index.css` 在前、
暗色变量在后）。为什么不能只声明前者：`dist/index.css` 里 `html.dark` 出现 **0 次**，
漏了它就是「背景变深、组件全亮」，而构建与运行都不会报错。B32 钉着这条（含变异对照）。

## 安全：引导器是「能删文件能装依赖」的本地服务

五道闸依次收紧，缺任何一条，一个本地 HTTP 接口就是提权入口：

| # | 闸门 | 判据 |
| --- | --- | --- |
| 1 | 仅开发模式 | `import.meta.dev` 为真，生产构建里这些接口被 tree-shake |
| 2 | 仅本机访问 | 请求来源为 `127.0.0.1` / `::1`（Nitro dev 下常拿不到地址，此时由闸 3/4 把关，见下） |
| 3 | 进程级令牌 | 服务启动时生成一次、注入 HTML，请求需带同名 header（刷新页面不换值） |
| 4 | 单次初始化锁 | 存在 `template.init.lock` 时拒绝再次执行 |
| 5 | 无任意路径 | 所有路径来自 `options.json` 常量 + 引擎内置白名单 |

四条接口（`schema` / `plan` / `init` / `status`）的响应都声明 `cache-control: no-store`
（`init` 的 SSE 是 `no-cache, no-store, no-transform`）：计划与进度都是「这一刻才对」的东西，
留在任何一层缓存里，下一次初始化就会读到上一次的答案。

不要用「判断 referer」代替令牌 —— referer 可伪造，且在 `Referrer-Policy: no-referrer`
下为空。真正的判据是**服务端生成、只出现在渲染结果里的随机值**。

令牌的寿命是**一个进程**，不是「一次请求」：换新值会让多标签页、以及「初始化失败后原地
重试」当场失效（旧页面拿着上一轮的令牌，一路 403），而本模板的失败路径恰恰要求用户能原地
重试。「只跑一次」这条约束由闸 4 的锁承担 —— 令牌负责的是另一件事：跨站页面读不到它。

闸 2 有一个实测出来的边界：Nitro 的 dev 运行时用 unenv 的 MockSocket 承接请求，
`socket.remoteAddress`、`socket._sockname`、`event.context.clientAddress` 全是空。
也就是说向导真正运行的环境里，来源地址通常拿不到 —— 所以判据只能是「**拿得到**且
不在回环内才拒绝」，改成「拿不到就拒绝」会让 `/api/wizard/*` 在本机也一律 403、向导
直接不可用。这一条在 `guard.ts` 的注释与自测 A25 里都钉着，改之前先读那两处。

## 常用命令

```shell
pnpm dev                       # 开发（引导期访问 / 会跳到 /setup）
pnpm build                     # 生产构建
pnpm generate                  # 静态生成（SSG）

node scripts/init.mjs --selection ./sel.json --dry-run   # 预演，不写任何文件
node scripts/init.mjs --selection ./sel.json             # 真正执行
node scripts/init.mjs --check                            # 漂移检测（可挂 CI）
node scripts/init.mjs --rollback                         # 回到最近一次快照
node scripts/verify.mjs                                  # 12 项产物复核
node scripts/verify.mjs --skip-handwritten                # 你自己改过 nuxt.config.ts 手写区时用（第 9 项跳过，仍核对锚点）
node scripts/verify.mjs --typecheck-timeout 600           # 冷缓存机器上放宽第 12 项（默认 300 秒，范围 30～3600）
node scripts/selftest.mjs                                # 引擎自测（含变异测试）
node scripts/selftest.mjs --clean-sandbox                # 顺手回收旧的沙箱目录（默认永不删除，见下）
node scripts/matrix.mjs --dry-run-all                    # 320 种有效组合全矩阵（名义 384，阻断 64）
node scripts/run-gates.mjs --list                        # 打印门禁清单
```

第 11 项（依赖已安装）在 `--skip-install` 的产物上会**跳过**而不是报红：依赖是你在初始化
之后自己装的，此刻还没装属预期。判据是小票里的 `installed` 字段 —— 等到你真的装齐了再跑一次，
它会转成通过（「装过了却没有」才报红）。`--skip-install` 这个开关本身不用再带，引擎的阶段 5 会自己传。

自测沙箱固定在系统临时目录的 `nuxt-init-selftest/`，**默认永不删除**（受限环境里递归删除会挂住），
代价是它会一直长。要回收就跑一次 `--clean-sandbox`：它只删根下一层的 `run-*`，保留本次运行的目录。

七条门禁分两类，**跑法不同**：

| 门禁 | 前提 | 在哪跑 |
| --- | --- | --- |
| `matrix` / `engine-selftest` | 无 | 模板本体就能跑；**产物仓库里自动跳过**（退出码 0） |
| `verify` / `drift` | 有 `template.config.json` | 初始化后的产物仓库 |
| `lint` / `test` / `typecheck` | 初始化时选了对应工程开关 | 初始化后的产物仓库 |

`matrix` 与 `engine-selftest` 要读 `server/utils/wizard/options.json` 与向导源码，而那些文件
初始化时已按白名单删除。所以两条脚本在**产物仓库**里会直接打印
「跳过：……没有候选可枚举」并退 0（判据是「有 `template.config.json` **且**没有 `options.json`」，
见 `scripts/matrix.mjs` 的 `templateOnlySkipReason`）。不这样的话，产物里 `pnpm gates`
会在 `readFileSync` 的 ENOENT 堆栈上证伪成 FAIL —— 而产物首页「下一步」第 4 条写的正是它。
反过来，模板本体缺 `options.json` 却没有小票时**照旧报错**：那是文件被误删，不能用「跳过」盖掉。

在**模板本体**上直接跑会得到 5 条 `BLOCKED` —— 那是「没跑成」，不是「跑错了」：
本仓库没初始化过，自然没有快照，也没有那三个 npm 脚本。所以：

```shell
# 模板本体自检（只跑不依赖产物的两条）
node scripts/run-gates.mjs --skip verify,drift,lint,test,typecheck

# 产物仓库全量门禁
node scripts/run-gates.mjs
```

`--check` 是这套模板真正的长期价值：模板的价值不在初始化那一刻，而在**半年后**。
把它挂进 CI，任何对生成区的悄悄修改都会被拦住。

模板本体自带一条最小流水线（`.github/workflows/checks.yml`），三个 job 都**不需要安装依赖**
（`matrix` 与 `engine-selftest` 的 `requires` 都是空数组，另两个 job 用 `--skip-install`）：

```yaml
# 模板本体（本仓库）—— job: template
- run: node scripts/run-gates.mjs --skip verify,drift,lint,test,typecheck

# 产物冒烟 —— job: product（把仓库拷到临时目录真初始化一次，零写入工作区）
- run: node $WORK/scripts/init.mjs --root $WORK --selection $SEL --skip-install --fast
- run: node $WORK/scripts/init.mjs --root $WORK --check
- run: node $WORK/scripts/verify.mjs --root $WORK --fast

# npm 路径 —— job: product-npm（先删 pnpm-lock.yaml、放一份 package-lock.json，再跑同样三步，
# 外加一步「收尾日志里不许出现 pnpm 命令」的 grep 断言）
- run: node $WORK/scripts/init.mjs --root $WORK --selection $SEL --skip-install --fast | tee $LOG
- run: node $WORK/scripts/init.mjs --root $WORK --check
- run: node $WORK/scripts/verify.mjs --root $WORK --fast
```

产物的那两个 job 是「模板本体全绿 ≠ 用户拿到的产物是好的」这一条防线的落点：删除清单、
marker 改写、覆盖区、白名单这些只在真跑一次初始化时才走一遍。它们都用 `--skip-install`，
所以 verify 的第 11 / 12 项如实记成 SKIP 而不是 PASS。

`product-npm` 是 2026-12-05 补的第三个 job：包管理器由 lockfile 推断，而 npm 那条链本地几乎
没人跑，于是写死 `pnpm` 的提示文案（收尾提示、verify 第 11/12 项）一路绿到用户真的用 npm
初始化为止。它比 `product` 多一步 grep，判据是 `(^|[^p])npm` —— `pnpm` 里就藏着 `npm`
（p + npm），裸子串会自己骗自己。A31 钉着「三个 job 与它们的命令」，
README 这段与它必须同时改。

初始化之后的**产物仓库**再挂这两条（依赖已安装、快照已存在）：

```yaml
- run: node scripts/init.mjs --check
- run: node scripts/verify.mjs --fast
```

## 组合数与规则

三维（UI 8 × 预处理器 4 × 原子化 3）+ 渲染模式 4，名义 384 种；剔除被 `block` 规则
禁掉的 64 种（Nuxt UI + UnoCSS 16 种、Vuetify 实验性 48 种），**有效组合 320 种**，
由 `scripts/matrix.mjs` 全矩阵扫描（数字由脚本实时统计，不写死）。

这 320 只统计**单选组**（UI / 预处理器 / 原子化 / 渲染）。多选组（Nuxt 模块、工程开关、
代码检查工具）不参与矩阵枚举 —— 它们的组合由 B 组的分组断言覆盖，所以往多选组加候选
不会改变这个数字，但必须同步 B 组里对应的计数断言。

规则分三层，**只有 `block` 会禁用提交**：`block` 会导致构建失败或运行冲突，
`warn` 能跑但有冗余或体积代价，`info` 是纯知识性说明。每条规则的文案都写清
「为什么冲突」与「怎么改」——只写「不能同时选」等于让用户猜。

## 环境要求

- Node.js **>= 22.12**（Nuxt 4.6 要求）
- pnpm **11 或 12** 或 npm（只认这两种；包管理器由仓库里的 lockfile 自动推断，**不是**向导里的一个选项 ——
  两把 lockfile 同时存在时引擎会直接报错，一把都没有时默认 pnpm）

> **pnpm 12 上同样能跑**（2026-12-06 实测 12.8.1：`pnpm install --frozen-lockfile`、
  `allowBuilds` 的 `false` 条目被如实列进 `pnpm ignored-builds`、产物的 `build` 与 `dev` 都正常）。
> 12 新增的「supply-chain policies」是它自己的事 —— 模板不改安装链路，也不依赖它。

> **只认 `pnpm-lock.yaml` 与 `package-lock.json`**。仓库里只有 `yarn.lock` / `bun.lockb` 时
> 会被当成「还没装过依赖」，按 pnpm 处理 —— 那不是「支持 yarn」，而是在一个 yarn 仓库里
> 跑 `pnpm add`。要用 yarn / bun 请先自己把依赖装好、并把 `template.config.json` 里的
> 依赖清单当作事实来源；引擎目前没有对应的安装分支（候选池里记着）。
>
> 另外，**引擎的收尾提示与 `verify` 的每条「补跑命令」都按推断出来的包管理器写**
> （npm 仓库里给的是 `npm run verify` / `npm install -D ...`，不会印 `pnpm`）。
> 这类文案是给人复制粘贴的，写死一个管理器等于让另一半用户跑一条跑不通的命令。

> pnpm 11 起不再读取 `package.json` 的 `pnpm` 字段，`allowBuilds` 等配置写在
> `pnpm-workspace.yaml`；`strictDepBuilds` 默认为真，需要跑安装脚本的包要显式允许。
> npm 那边没有等价机制（npm 无条件执行依赖的安装脚本），产物里的 `pnpm-workspace.yaml`
> 就只是一份没人读的配置 —— 它留着是为了让 marker 区间与「重跑引擎」保持幂等。

## 已知边界

- **依赖安装是唯一无法逐字节复现的一步**：`pnpm add` 会写入当时的最新补丁版本。
  「同选择 + 同模板版本」在不同时间跑会有不同 lockfile。需要跨时间复现时，
  用 `--template-config` + 仓库里的 lockfile 一起重放。
- **回滚只回到最近一次快照**，且不卸载依赖（引擎会打印需要手动 `pnpm remove` 的命令）。
- 渲染模式（SSR/SPA/SSG/混合）在代码上只差一个开关，初始化后想改**不需要重跑引擎**：
  直接改 `nuxt.config.ts` 里 `TEMPLATE:RENDER` 区间内的那几行（`ssr`、`nitro.preset`、
  `routeRules`）。注意这段在 marker 区间里、按定义归引擎，所以改完之后
  `node scripts/init.mjs --check` 会把它算成一项漂移 —— 那是预期内的，不是初始化失败；
  `verify` 的第 9 项只比对 marker 之外的手写区，不受影响。
- **`lint:style` 的 glob 跟着预处理器走**：Sass / Less 自带 Stylelint（分别是
  `**/*.{css,scss,sass}` 与 `**/*.{css,less}`，覆盖它们真正写出的文件），Stylus 不支持因而不生成；
  只勾第三列 Stylelint 时只查 `**/*.css`。同一份 glob 也喂给 `lint:style:fix`（`stylelint --fix`），
  修与查不会各扫一批文件。这一项是「预处理器 × 工具开关」的交叉，
  矩阵枚举不到，由 selftest 的 B7 逐组合断言。
- **选了 Sass 装的是 dart-sass（包名 `sass`），不是 `sass-embedded`**：后者更快，但内置的是原生二进制，
  有硬性平台地板（实测要求 macOS 14 / glibc 2.28 以上）。地板之下的机器能**装成功**，却在第一次编译
  CSS 时才炸：`node -e "require('sass-embedded').compileString('a{color:red}')"` 打印
  `VM initialization failed: Current Mac OS X version 13.0 is lower than minimum supported version 14.0`，
  而 Vite 只把它包成 `[sass] Dispatcher closed before compilation completed` —— `pnpm build` 退 1，
  看着既不像语法错也不像缺依赖（2026-12-05 在 macOS 13 上实测）。换成纯 JS 的 dart-sass 之后，
  同一台机器 `pnpm install` + `pnpm build` 全绿（同一份产物含 UnoCSS / element-plus / security /
  pwa / seo，14.2 秒构建完），代价只是 CSS 编译慢一点。想念那个速度就 `pnpm add -D sass-embedded`
  （Vite 会优先用它），但先确认 CI 与同事的机器都在地板之上。**反向操作要连 node_modules 与
  lockfile 一起删掉重装** —— 只在 `package.json` 里换名字的话，`pnpm remove sass-embedded` 之后
  pnpm 仍会按 optional peer 把它解析回来，Vite 照旧优先用它（实测换完名字构建仍报同一条
  Dispatcher 错误）。B42 钉着这条：任一候选把带平台地板的编译器写进 deps/devDeps 就报红。
- **`lint:style` 必须带 `--config`，缩进走 `@stylistic/indentation`**：两个都是踩过的坑（2026-12 实测）。
  ① 不显式指定配置时，stylelint 会给每个 glob 命中项**向上找**配置 —— 产物保留的
  `scripts/templates/` 里有未渲染的配置模板，一旦被当成配置加载就是
  `SyntaxError: Unexpected token '{'`，整条命令退 1，与样式写得对不对无关（`ignoreFiles` 挡不住：
  解析发生在过滤之前）。② 核心的 `indentation` 规则自 stylelint 16 起已移除，改用
  `@stylistic/stylelint-plugin`；插件按语法分命名空间，所以 Sass 用 `@stylistic/scss/indentation`、
  Less 用 `@stylistic/less/indentation`、纯 CSS 用 `@stylistic/indentation`。
  选了 Tailwind 时，`tailwind.css` 里的 `@theme` 与裸包名 `@import 'tailwindcss'` 由
  该文件的 `overrides` 放行（只关 `at-rule-no-unknown` 与 `import-notation` 两条，其余规则与
  `tokens.*` 照常）。**这份放行清单按产物里真实的样式入口生成，不按选项开关**：Nuxt UI 自带一份
  `tailwind.css`（同样有 `@theme` 与裸包名 `@import`），它的 `ui-nuxt.css` 更是纯 `@theme` ——
  只按 `atomic` 判断的话，「Nuxt UI + 不选原子化」的产物会漏掉这两条，`lint:style` 三处报错退 1，
  `lint:style:fix` 还会把 `@import 'tailwindcss'` 改写成 `url('tailwindcss')`（Tailwind 解析不到包名）。
  现在两份入口都会被列进 `overrides.files`。B23 逐组合断言（含 Nuxt UI 那一半），并含变异对照。
- **`lint` 只检查应用代码**：`scripts/`（保留的引擎，其中 `templates/` 下是带花括号占位符的模板文件）
  与 `shared/` 被 `ignores` 排除 —— 它们不是你的代码，扫进去只会得到一屏解析错误。这条成立的前提是
  `@nuxt/eslint` 在 `nuxt.config.ts` 的 `modules` 里（勾 ESLint 时引擎会自动加），
  `eslint.config.mjs` 第一行读的 `.nuxt/eslint.config.mjs` 就由它在 `nuxt prepare` 时生成。
- **格式规则卡改的是「规则」，不是「源码」**：第三列的缩进 / 引号 / 分号 / 行宽只写进
  `eslint.config.mjs`、`.prettierrc.json`、`stylelint.config.mjs`，而**基线源码与生成区模板固定写成
  默认形态**（2 空格 · 单引号 · 分号、行宽 100）—— 引擎零依赖，带不了格式化器，不可能按选择重排。
  于是把这几张卡改成非默认值之后，**刚生成的产物一跑检查就满屏报错**，且报的全是基线文件、
  与用户写的代码无关（2026-12-05 实测三份产物）：
  - 只勾 ESLint（没勾 Prettier，格式规则由 ESLint 接管）：`eslintIndent=4` + `eslintQuotes=double`
    + `eslintSemi=false` → `pnpm lint` **111 个 error**（`indent` / `quotes` / `semi` 三条规则各打一片），
    而 `lint` 是 `pnpm gates` 的一条，等于产物出生就门禁红；`pnpm run lint:fix` 之后归零。
  - 勾了 Prettier：`prettierQuotes=double` + `prettierPrintWidth=80` → `pnpm run format:check`
    报 **8 个文件**（`app/stores/app.ts`、`server/api/health.get.ts`、`test/app.spec.ts`、
    `uno.config.ts`、`vitest.config.ts`、`compose.yaml`、`pnpm-workspace.yaml`、`.prettierrc.json`），
    `pnpm run format` 之后归零。
  - `stylelintIndent` 改成 4 / Tab：`tokens.*` 与 `base.css` 是 2 空格写法 → `pnpm run lint:style` 逐行报缩进，
    `pnpm run lint:style:fix` 之后归零。
  所以引擎在初始化收尾会**主动提示**该跑哪条 `--fix` / `format`（`styleCardHints`，只在整体成功时打印）；
  这不是"修好了"，而是把「规则变了、源码没变」这件事在用户还看着进度页时说清楚。
- **`format` 只格式化应用代码，靠 `.prettierignore` 划边界**：产物里保留着引擎（`scripts/`、`shared/`），
  其中 `scripts/templates/generated/.prettierrc.json` 是**未渲染**的模板（`"semi": {{prettierSemi}},`），
  Prettier 扫到它是 JSON 解析错误，整条 `pnpm format` 直接退 2，连「哪些文件没格式化」都打印不出来。
  `nuxt.config.ts` 也被排除：它的 marker 区间由引擎按固定形态渲染，`printWidth` 调小后 Prettier 会把
  `css: [...]` 拆成多行，之后 `pnpm run check`（`init --check`）就报三处「区间内容与快照不一致」——
  纯格式化引起的假漂移。两份引擎渲染的 lint 配置（`eslint.config.mjs` / `stylelint.config.mjs`）同理：
  它们的布局是 `printWidth` 的函数（`extends` 折几行、规则里的对象数组是否展开），80 / 100 / 120
  三种取值下是三种规范形态，不可能同时等于 Prettier 的输出 —— 不排除的话，新产物第一次
  `pnpm format` 就会改动它们（实测两份都会被重排）。样式目录（归 Stylelint）、基线首页（中文长句会被折行并在标点后补空格）
  与产品 README 同理，都在清单里，想放开就删掉对应那行。B25 钉着这份清单，含变异对照。
- **设备检测在 SSG 下只能按默认 UA 预渲染**：`@nuxtjs/device` 跑 `pnpm generate` 时只能拿
  `device.defaultUserAgent`（默认一台桌面 Chrome），所以移动端首屏会先渲染桌面布局、脚本就位后再闪成移动端。
  向导对「SSG + 设备检测」只给 warn（`device-x-ssg`）而不是阻断 —— 用 `<ClientOnly>` 包住依赖
  设备的分支就能消除闪烁；要按 UA 输出不同 HTML 则必须用 SSR / 混合模式。
- **安全响应头只在有服务端时才是真的**：选了「安全响应头（nuxt-security）」后，SSR 与 SPA
  每条响应都带 CSP（脚本用每请求生成的 nonce）、HSTS、`X-Frame-Options`、COOP/CORP 等一整套头。
  `pnpm generate` 之后这些头一条都不会出现 —— 静态产物里只剩一条 `<meta http-equiv="Content-Security-Policy">`，
  且它用的是脚本 sha256 哈希而不是 nonce（构建期定死的 nonce 等于没有），`frame-ancestors` /
  `report-uri` / `sandbox` 这类只能走响应头的指令也表达不了。这一条由 warn 规则 `security-x-ssg` 提示，
  出路是在托管方（Netlify / Vercel 的 headers、nginx 的 `add_header`、CDN 规则）把默认值抄过去。
  另外两个默认值值得知道：请求体上限 2 MB、限流 150 次 / 5 分钟（都可用 `security.requestSizeLimiter` /
  `security.rateLimiter` 调）。
- **PWA 的离线能力取决于渲染模式，SSR 反而最弱**：`@vite-pwa/nuxt` 的预缓存清单是构建期扫产物
  生成的，而 SSR 与 SPA 产物里根本没有预渲染的 HTML —— 实测 `sw.js` 的 precache 分别是 12 条与 16 条
  （js / css / json / manifest），HTML **0 条**，于是断网后刷新或从桌面图标打开仍会去网络、
  拿到浏览器自己的错误页。预渲染出 HTML 的两种模式才真能离线：SSG 的清单里有 `/`、`200`、`404`、`/en`，
  混合模式有预渲染的 `/`。这一条由 warn 规则 `pwa-x-server-render` 提示，出路是改用 SSG 或混合模式。
  另一个坑更隐蔽：模块默认给 `navigateFallback` 设成 `/`，`sw.js` 结尾于是写
  `registerRoute(new NavigationRoute(createHandlerBoundToURL('/')))`，而 `createHandlerBoundToURL`
  在「`/` 不在预缓存清单里」时**直接抛** `non-precached-url` —— 也就是默认配置下 SSR / SPA 产物的
  Service Worker **根本装不上**（浏览器控制台报 `ServiceWorker script evaluation failed`），
  不是「装上但离线打不开」。所以候选里写了 `generateSW: { navigateFallback: null }`（实测四种模式的
  `sw.js` 都能正常求值），别删，也别把键名换回 `workbox`：`vite-plugin-pwa` 8 已把 `workbox`
  标成弃用（构建日志原文 `You are using workbox option, which is now deprecated`），下一个大版本移除 ——
  而它今天**仍然生效**，所以换回去本地只会多一条警告，真正的问题是升级那天 `navigateFallback`
  悄悄回到 `/`，上面那个 `non-precached-url` 就地复活。代价是「未知路由不再回落到缓存的首页」—— SSG 与混合产物里每条路由
  都是真实的预渲染文件，按 URL 精确命中预缓存，通常无感；真要「任何路径都回首页」，就按上面的错误
  自己补一个预渲染的兜底页再把 `navigateFallback` 指过去。
  另外三点：① `manifest.icons` 故意留空 —— 模板不生成 PNG，缺图标时浏览器只是不显示安装按钮，
  离线照常可用，要可安装就自己往 `public/` 放两个 PNG 再登记；② `registerType` 用的是 `autoUpdate`
  （新 SW 装好即接管、不弹「有新版本」），长表单场景应改成 `prompt`；③ dev 下模块默认不注册
  （`devOptions.enabled` 为 `false`，实测 `pnpm dev` 的 HTML 里没有 `sw.js` 引用、也不生成 `dev-dist/`），
  所以想调 SW 得自己把它打开。候选里那个 `pwa:` 顶层键也是它独有的，manifest 的 `name` / `lang` /
  `theme_color` 由 B37 钉着（`theme_color` 必须等于 tokens 的 `--brand-500` 字面值）。
- **表单校验候选是「零样式 + 零配置」，代价是产物里没有示例代码**：`@vee-validate/nuxt` 只做三件事 ——
  `addImports`（`useForm` / `useField` / `useFieldError` 等 21 个组合式函数）、`addComponent`
  （`Form` / `Field` / `FieldArray` / `ErrorMessage`）、`addMjsAlias`。它不生成文件、不引 CSS，
  也不读 `config` 段，所以候选里没有 `config` —— 多写一段会去抢 `MODULE_OPTIONS` 的顶层键（B13 的
  同选撞键，B39 也盯着「不该有 config」）。两点值得知道：① `vee-validate` 必须进**运行时** `deps`：
  自动导入是按包名从产物根解析的，pnpm 的隔离布局下解析不到 `@vee-validate/nuxt` 的传递依赖
  （症状是构建期 `Cannot find module 'vee-validate'`）；② 模块把 `vee-validate` 写成**精确版本**依赖
  （4.15.1），而候选这侧是 `^4.15`，两者能 dedupe 时只有一份 —— 万一哪天解析出两份，
  症状是 `useFormContext()` 拿不到上下文（provide/inject 的 Symbol 来自不同副本，且不报错），
  把两边版本对齐即可。③ 官方示例的 `<Form @submit="handleSubmit(提交函数)">` 在**严格模式**下过不了
  类型检查：`Form` 的 `onSubmit` 声明成 `SubmissionHandler`（`(values, ctx) => TReturn`），而
  `handleSubmit()` 返回的是 `(e?: Event) => Promise<TReturn>` —— 参数类型对不上（4.15.1 的类型定义
  自相矛盾）→ 实测 `TS2322`，`pnpm typecheck` 与 `verify` 第 12 项跟着红，**运行时却完全正常**
  （表单照常校验、照常提交，所以特别容易被误诊成自己写错）。两种实测可用的写法：
  `<Form @submit="() => onSubmit()">`（包一层、丢掉事件参数，Form 仍会把 values 交给 `handleSubmit`），
  或者不用 `Form`、直接用原生 `<form novalidate @submit.prevent="onSubmit">` 承接（两种都实测
  `pnpm typecheck` 退出码 0）；同选严格模式时由 warn 规则 `vee-validate-x-ts-strict` 提示。
  验证方式：`<Field name="email">` 在预渲染 HTML 里落成
  `<input type="email" name="email">`，说明校验链路在服务端就能跑，不需要浏览器 API。
- **Toast 候选「装好了但没有挂载点」，用之前要自己加一行**：`vue-sonner` 的官方模块（`vue-sonner/nuxt`）
  做三件事 —— 注册 `<Toaster>` / `<LazyToaster>` 组件、注入 `$toast`、把 `vue-sonner/style.css` 推进
  `nuxt.options.css`。但它不会自己把 `<Toaster />` 塞进页面：模板的 `app/app.vue` 由所有产物共用，
  无条件放一个 `<Toaster />` 会让**没选这个候选**的产物每个 SSR 请求都打一条
  `Failed to resolve component: Toaster`（渲染不受影响，但日志里天天有），所以这一步留给用户，
  放在 `app/app.vue` 或某个 layout 里一次即可，之后 `import { toast } from 'vue-sonner'` 调
  `toast.success('已保存')`（`$toast` 是同一函数的注入形态）。
  三点实测结论：① **模块名是子路径** `vue-sonner/nuxt`，包名本体是库（`toast` / `Toaster`）——
  写成 `modules: ['vue-sonner']` 会「装了、构建也过」，但 `<Toaster>` 与 `$toast` 一个都不存在；
  ② **样式只声明一处**：模块默认 `css: true` 会把同一条入口再推进 css 数组，而 Nuxt 对相同字符串
  去重 —— 候选不写 `config` 段时与写 `vueSonner: { css: false }` 的构建产物逐字节相同
  （同一个 entry CSS 哈希、62 条 `[data-sonner-toast]` 规则），所以多一个顶层键纯属风险（B13 撞键），
  候选因此零 `config`；③ 组件是 **client-only 注册**，SSR 的 HTML 里看不到它的标记
  （`<section aria-label="Notifications alt+T">` 只会出现在浏览器里），想静态验证就用
  `@vue/server-renderer` 单独渲染一次 `Toaster`。B44 钉着「模块走子路径 + 样式只声明一次 + 零 config」。
- **状态持久化候选是「插件型」：装上之后要你在 store 上写一个 `persist`**：`pinia-plugin-persistedstate/nuxt`
  做的事只有三件 —— 注册一个插件（里面 `$pinia.use(piniaPlugin)`）、把 `storages` 导出成自动导入的
  `piniaPluginPersistedstate`、把 runtime 目录加进 `build.transpile`。所以产物里「持久化」只在你写
  `defineStore('app', () => {…}, { persist: true })` 之后生效，没写 `persist` 的 store 完全不受影响。
  三件容易踩的事：① 模块 setup 的第一句是 `hasNuxtModule('pinia')`，没有就**只打一行 warn 然后 return**
  （构建照常成功、store 就是不持久化）—— 所以候选必须把 `@pinia/nuxt` 一起声明**并排在插件之前**；
  能成立是因为 `@pinia/nuxt@1.0.3` 的 `meta.name` 恰好是 `pinia`（不是 `@pinia/nuxt`），B46 钉着顺序。
  ② **默认存储是 cookie，不是 localStorage**（`dist/nuxt/runtime/plugin.js` 里
  `storage: p.storage ?? … : storages.cookies()`）：好处是服务端也读得到 —— 2026-12-05 在 /tmp 的 SSR
  产物上实测，带 `app={"loading":false,"sidebarCollapsed":true}` cookie 的请求渲染出 `true`、
  不带的渲染 `false`。③ **服务端侧的写入要显式调 `store.$persist()`**：客户端交互时由 pinia 的
  `$subscribe` 自动落盘，但在 SSR 渲染期间改状态时，那个订阅回调没在响应前跑（实测响应里没有
  `Set-Cookie`），手动调一次 `$persist()` 就写回 `app=…` 了 —— 这是 SSR 的时序特性，不是插件没装上。
  想换 localStorage 就写 `{ persist: { storage: 'localStorage' } }`，代价是服务端读不到、首屏要等
  hydration；反过来 cookie 只有 4 KB 上限，别把大对象往里塞。
- **图表候选是「必须带 config」的那一类：名单空着就画不出来**：`nuxt-echarts` 把
  `echarts.charts` / `echarts.components` 拼成 `.nuxt/echarts.mjs` 里的 `use([...])`，名单为空时
  生成的是 `use([])` —— 图表类型与坐标轴一个都没注册。2026-12-06 实测（echarts 6.1.0，node 里直接
  调 `echarts/core` 的 SSR 渲染）：只 `use([SVGRenderer])` 时 `renderToSVGString()` 拿到的是
  **233 字节、零路径几何**的空 SVG，控制台只有一行 `[ECharts] Component xAxis is used but not imported.`
  （后面跟着「import 什么、`echarts.use` 怎么补」），而 `pnpm build`、`init`、`verify` 全绿 ——
  这就是候选把 `charts` / `components` 写进 `config` 段的原因（B49 钉着名单非空、名字以
  `Chart` / `Component` 结尾，与模块按 `slice(0, -5) + 'SeriesOption'` 推类型的规则一致）。
  另有三条实测：① **服务端直出要显式给尺寸**，`<VChartServer :option="…" :init-options="{ width: 600, height: 320 }" />`
  才得到 `viewBox="0 0 600 320"` 与真实路径；不传就是 `viewBox="0 0 undefined undefined"` 的 0×0
  空图，同样不报错；② `<VChart>` 的 SSR 产物只是一个空壳
  `<x-vue-echarts class="echarts"><div class="echarts-host"></div></x-vue-echarts>`，图在 hydration
  之后才画（要首屏就有图只能用 `<VChartServer>`）；③ **样式由模块自己插**，它在 setup 里
  `nuxt.options.css.unshift(<runtime/style.css>)`，实测产物 entry CSS 的第 1 个字节就是
  `.vue-echarts-container,x-vue-echarts{…height:100%}` —— 所以候选的 css 槽是空的（模块的
  style.css 也不在 `exports` 里，根本没有可 import 的路径），而 `height: 100%` 意味着容器必须有
  确定高度，父元素没高度时图表高 0，看起来也是「什么都没画」。
- **生产构建删日志这件事，默认配置其实做不到**：`nuxt-security` 的 `removeLoggers: true` 走的是
  `vite.esbuild.drop`，而 Vite 8 的默认压缩器是 oxc —— 两个选项同时存在时 oxc 生效、esbuild 被忽略
  （构建日志里那句 `Both esbuild and oxc options were set` 就是它）。实测：默认配置下
  `console.log` 原样留在 `.output/public/_nuxt/*.js` 里。所以候选的 `config` 段传的是**对象**形态
  `removeLoggers: { consoleType: ['log'] }` —— 它会换成 `unplugin-remove` 走**转译期**删除
  （该插件 `apply: 'build'`，dev 不受影响）；实测 `console.log` 与 `debugger` 消失、`console.error` 保留。
  这一行是候选里唯一一个 `security:` 顶层键，别删也别改回 `true`（B24 钉着）。
- **Nuxt UI 的自托管字体默认是关的**：`@nuxt/ui` 会顺带注册 `@nuxt/fonts`，它在启动时就去抓
  `fonts.google.com` 的字体元数据。抓不到时（内网、断网、国内网络的常态）**不是降级而是整站 500**：
  dev 的 SSR worker 在未处理的 fetch 失败里退出，之后每个请求都是 `500 IPC connection closed`，
  重启也一样 —— 实测两次正反对照（开着必 500、关掉立刻 200 且日志里一条 `fonts.google.com` 都没有）。
  所以引擎在 `MODULE_OPTIONS` 里写了 `ui: { fonts: false }`，别删。想要自托管字体就删掉那一行，
  前提是开发机与构建机都能访问 `fonts.google.com`；只是想让字体好看而不需要自托管的话，
  直接改 `app/assets/styles/tailwind.css` 里 `@theme` 的 `--font-sans` 就够了。B28 钉着这条。
  顺带一个副作用值得知道：那台机器上同一份产物的 `pnpm generate` 在开着字体集成时要 **2m46s**
  （预渲染几乎全耗在字体元数据的 10 秒超时上），关掉后 **13.3s** —— 离线环境里它是构建慢的主因。
- **TDesign 的 `pnpm dev` 依赖 `build.transpile`**：`tdesign-vue-next` 的 ESM 入口
  `es/index.mjs` 顶部自己 `import './style/index.css'`；dev 下这个包被外部化、由 Node 直接加载，
  遇到 `.css` 就报 `ERR_UNKNOWN_FILE_EXTENSION`（首页 500 白屏），而生产构建由 Vite 处理、
  所以只在 `pnpm dev` 时才炸。引擎写进去的 `build: { transpile: ['tdesign-vue-next'] }` 就是为它准备的，别删。
  样式入口同理要取 `dist/tdesign.css`（519 KB，含组件样式），不是 `es/style/index.css`
  （19 KB，只有 `--td-*` 变量与滚动条基类）——换成后者是「组件全裸但不报任何错」。
  构建日志里那句 `[vite:css][postcss] Invalid CSS calculation type` 来自它自身 CSS 的
  `calc(336px - var(--td-comp-margin-l) * 2 - 0)`，不影响产物。
- **Vant 的样式只能走全量入口**：`@vant/nuxt` 默认 `importStyle: true`，靠 unplugin 在产物里匹配
  `_resolveComponent("van-button")` 的文本、再补一条 `vant/es/button/style/index.mjs` 的副作用导入。
  实测（Nuxt 4.7 + `@vant/nuxt` 1.0.7）生产构建里一次都没命中：`<van-button>` 照常渲染出
  `class="van-button van-button--primary"`，而 `.output/public` 下连一条 `.van-button` 规则都没有 ——
  按钮全裸，构建与契约校验都不报错。所以候选把 `importStyle` 关掉，改由 css 槽引 `vant/lib/index.css`
  （196 KB 全量入口，含全部组件样式），dev 与 build 走同一条路。B33 钉着「关 + 引」这对组合。
  另外 Vant 是移动端组件库（H5 页面、小程序同构场景），桌面中后台仍应选 Element Plus / Ant Design Vue /
  Arco / TDesign —— 这一项在向导里就是为「另一类页面」准备的。
- **UnoCSS 的 `uno.css` 只从 css 槽引入一次**：`@unocss/nuxt` 默认 `autoImport: true`，会额外挂一个
  只做 `import 'uno.css'` 的插件；而候选的 css 槽本来就把 `virtual:uno.css` 排在第 0 位（原子化 base
  必须最先加载）。两处引入同一份虚拟样式，构建日志每次都有
  `"uno.css" is being imported multiple times in different files` —— 不致错，但会让「日志干净」这条
  基线失效。候选在 `MODULE_OPTIONS` 里写了 `unocss: { autoImport: false }`，顺序与去重只留 css 槽
  这一个来源（`SLOT_ORDER`）。B34 钉着。
- **`dark:` 工具类不会跟着 Color Mode 的开关走**：Tailwind 4 的 `dark:` 变体默认编译成
  `@media (prefers-color-scheme: dark)`（实测产物 CSS 里 `.dark\:bg-slate-900` 就包在这条媒体查询里），
  而 Color Mode 切换的是 `<html>` 上的 `.dark` / `.light` 类 —— 于是「点一下切到深色」只改了 tokens 的
  语义色，组件里所有 `dark:` 一动不动；而且在系统本身是深色的机器上看不出问题，只有一部分用户能复现。
  出路是在 `app/assets/styles/tailwind.css` 的 `@theme` 之后加一行
  `@custom-variant dark (&:where(.dark, .dark *));`（实测同一选择器会变成
  `.dark\:bg-slate-900:where(.dark,.dark *)`，暗色改由类驱动，跟随系统那条路由 tokens 的媒体查询继续兜着）。
  同选时由 warn 规则 `tailwind-x-color-mode` 提示。
- **混合渲染的基线把 `/admin/**` 关掉了 SSR**：`TEMPLATE:RENDER` 里给的两条 routeRules 是
  「首页预渲染 + 后台 SPA」，而后台页面在 SEO 模块眼里仍是「可索引页」，于是 `pnpm dev` / `pnpm build`
  每次都会打印 `SSR is disabled for indexable pages matching /admin/**`。后台确实不公开，就把那条写成
  `'/admin/**': { ssr: false, robots: false }`（SEO 模块自带 `@nuxtjs/robots`，实测警告随之消失）；
  将来要公开就改回 `ssr: true`。同选时由 warn 规则 `seo-x-hybrid` 提示。
- **`seo` + SPA（`ssr: false`）只拿到一半 SEO 能力**：服务端只发一个空壳 HTML，于是三块能力静默空转，
  启动日志里各留一行 —— `[@nuxtjs/og-image] WARN Nuxt OG Image is enabled but SSR is disabled`、
  `[nuxt-schema-org] WARN You are using Schema.org with SSR disabled … adds extra page weight`、
  `[nuxt-seo-utils] WARN Rendering configuration issues: SSR is disabled for indexable pages matching /**`
  （2026-12-05 在同一份 /tmp 真产物里实测，三条同时出现）。仍然工作的是 `robots.txt` 与 `sitemap`
  （Nitro 路由，`pnpm generate` 也会落成静态文件），但 `.output/public` 里不会有 `llms.txt` /
  `index.md` 这类给 AI 爬虫的文本 —— 它们需要预渲染出来的页面内容。要 SEO 就把渲染模式改回 `ssr`
  （或 `ssg` / 混合模式，让可索引页有预渲染 HTML）；确认只是内部后台就接受缺席，并把用不到的
  ogImage / schema.org 配置删掉以减小页面重量。同选时由 warn 规则 `spa-x-seo` 提示（它的文案本轮按实测纠正过：原先写「sitemap、结构化数据仍然有效」，
  后半句与事实相反 —— 结构化数据只在 hydration 之后进 DOM，模块自己都在警告）。
- **`i18n` + `seo` 会提示「lang 把所有 locale 钉成一种语言」**：手写区的
  `app.head.htmlAttrs.lang: 'zh-CN'` 被 nuxt-seo-utils 的 `validateAppHead` 判为可疑。实测这条偏保守 ——
  i18n 会按各 locale 自己的 `language` 覆写它（`/` → `zh-CN`、`/en` → `en-US`），删掉那一行行为不变、
  提示消失（`nuxt.config.ts` 手写区已就地注明）。这条**没有**做成规则：规则的 `when` 只能表达
  「同一个组里任选其一（OR）」，写不出「同时勾了 i18n 与 seo」，硬写会在只选 i18n 时误报；
  要让它成为规则得先给 `when` 加「同组全含」语义（见 `.workbuddy/prompts/feature-backlog.md`）。
- **模板不随带 `public/robots.txt`**：`@nuxtjs/seo` 会把 `@nuxtjs/robots` 一起装进来，后者在启动阶段
  **读走** `public/robots.txt`（合并进自己的配置），再把它**改名**成 `public/_robots.txt` —— 理由是
  静态资源与 Nitro 路由不能同时提供 `/robots.txt`。后果是选了 seo 的产物第一次 `pnpm dev` / `pnpm build`
  就把一个**被 git 跟踪的文件改名**：用户一行都没动，`git status` 里却出现 `D public/robots.txt` 与
  `?? public/_robots.txt`（2026-12-05 实测，构建日志里那句 `Your robots.txt file was moved …` 就是它）。
  而那份静态文件的内容是 `User-Agent: *` 加空 `Disallow:`，与「根本没有这个文件」完全等价；选了 seo
  之后 robots 由模块生成 —— SSR 是 Nitro 路由、SSG 会预渲染成 `.output/public/robots.txt`
  （实测两份都带 `Sitemap:` 行）。所以要写自己的抓取规则，别放 `public/robots.txt`（会被改名），
  写进 `nuxt.config.ts` 手写区的 `robots:` 段，或者用模块认识的 `public/_robots.txt`。
  模板与候选都不许带这个文件，B40 钉着。
- **依赖不写版本，等于把产物交给上游的 major**：2026-12 实测三态（同一个仓库，只改 `typescript`）——
  ① 装了 `typescript@7.x`（`pnpm add -D typescript` 现在的落点）：`vue-tsc` 3.3 通过
  `typescript/lib/*` 深层路径加载失败（`ERR_PACKAGE_PATH_NOT_EXPORTED`，`pnpm typecheck` 必红、
  `verify` 第 12 项跟着红），`eslint` 则在**启动阶段**就抛 `typescript-eslint does not support TS 7.0`
  退 2，一条规则都没跑；② 项目里**根本没有** `typescript`（没勾严格模式）：`@nuxt/eslint-config`
  用 `isPackageExists('typescript')` 决定要不要装 TS 解析器，没有就整块不生效 ——
  于是 `.ts` 文件退回 espree，`app/stores/app.ts` 里第一个类型标注就报
  `Parsing error: Unexpected token :`；③ `typescript@^5.9` + `eslint@10` 实测两者都干净通过
  （eslint 10 本身不是原因，别被「逐文件 Parsing error」误导）。
  临时修法统一是 `pnpm add -D typescript@^5.9.0 eslint@^9`；让候选能声明版本说明符属引擎改动（待确认）。
  这两类失败现在会**在报错行里直接给出解法**（`scripts/verify.mjs` 的 `typecheckDriftHint`：
  认得 `ERR_PACKAGE_PATH_NOT_EXPORTED` + `vue-tsc` 与 `typescript-eslint does not support TS` 两个签名，
  认得出来就只印解法、不再贴一屏堆栈），F20 钉着 —— 因为 `ts-strict` 是默认勾选项，
  每个默认产物都会走到第 12 项，而人是在报错现场找答案的。② 那种情形（勾 ESLint 但没勾严格模式）
  另有一条**收尾提示**：`init` 成功时会说清 `pnpm lint` 会红在 `app/stores/app.ts` 的哪个位置、
  以及为什么不能直接 `pnpm add typescript`，B41 钉着。
- **首页自己声明标题，别让 `app.head.title` 兜底**：选了 SEO 模块后它的 `titleTemplate` 是
  「`%s | 站点名`」，页面不自报标题时 `%s` 退回 `app.head.title` —— 而那里写的正是站点名，
  于是 `<title>` 与 `og:title` 都变成「我的应用 | 我的应用」（2026-12 在真产物里实测，dev 与
  build 一致）。基线的 `app/pages/index.vue` 因此有一行 `useHead({ title: '首页' })`；
  新加页面同理，每个页面给自己的标题，站点名前缀由 SEO 模块补。B35 钉着这条（含变异对照）。
- **`allowBuilds` 要覆盖整个依赖闭包**：pnpm 11+ 的 `strictDepBuilds` 会把「闭包里有一个未经审查的
  安装脚本」直接变成安装中断。向导已为三个已知的候选声明了许可（`@nuxt/image` → `sharp`、
  `ant-design-vue` → `@simonwep/pickr` → `core-js`、`@nuxt/ui` → `reka-ui` → `vue-demi`）。
  升级依赖后用空目录 `pnpm add <候选依赖>` 看那句 `Ignored build scripts:`，或 `pnpm ignored-builds` 复核。
- **五个入口脚本「是不是被直接运行」靠 `realpath` 判断**（`scripts/lib/entry.mjs`）：此前每个脚本
  各写一份 `resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))`，而 `resolve()` 只做
  字符串归一化、**不解析符号链接**，`import.meta.url` 却是 Node 内部已 realpath 的路径 —— 两边永不相等。
  症状不是报错而是**静默什么都不做、退出码 0**：实测 `node /tmp/proj/scripts/init.mjs --selection …`
  什么都没写就报成功（macOS 的 `/tmp` 就是 `/private/tmp` 的符号链接，CI 工作区、Docker 挂载同理）。
  现在五个脚本共用一份判据，A5 会在符号链接路径下真跑一次 `--check` 钉住它。
- **「Vitest 覆盖率」自带测试栈，而且报告目录要三处一起忽略**：多选组表达不了「A 依赖 B」
  （规则的 `when` 只能同组 OR / 跨组 AND，写不出「选了 coverage 却没选 test」），所以覆盖率候选
  把测试栈的 `deps` / `devDeps` / `files` 整套再声明一遍，由 `plan` 去重合并 —— 结果是不管只勾它
  还是两项都勾，产物都同时有 `test` / `test:watch` / `test:coverage` 三条命令，且依赖只装一份。
  报告（`coverage/`，含 HTML、`clover.xml`、`coverage-final.json`）会同时撞上三种工具，实测三处各管一段：
  `.gitignore` 管版本库（ESLint 9.39 会读它，所以 `eslint.config.mjs` 不用再写一份 `coverage/**`）；
  `stylelint.config.mjs` 的 `ignoreFiles` 管 `lint:style` —— html 报告自带一份 `base.css`，
  不排除实测 **213 个报错、退出码 2**；`.prettierignore` 管 `format:check`。
  B29 钉着这条（含三处变异）：往产物里加一个新的生成目录时，先问这三份清单是否都覆盖到。
- **覆盖率报表只统计代码**：v8 只统计「被转换过」的文件，而样式与语言包会被组件 import 进来，
  于是 `base.css` / `tokens.less` / `en.json` 这类文件各以 0% 单独占一行，把报表读成「一堆没测到的
  样式」。`vitest.config.ts` 的 `coverage.exclude` 现在排掉 `app/assets/**`、`i18n/**`、`public/**`
  与 `**/*.d.ts`（只在 `--coverage` 时生效，没装 `@vitest/coverage-v8` 也不影响 `pnpm test`，实测正反两态）。
  要把 `server/` 纳入统计就加 `coverage.include`。B32 钉着这份清单（含变异）。
- **清空目录会一路往上走到「因此变空」的父目录**：删掉 `app/components/wizard/` 之后
  `app/components/` 也空了 —— 候选集原来只有「PRUNE_DIRS ∪ 被删文件所在目录」，父目录不在其中，
  于是产物里留着 `app/components`、`app/utils`、`server/utils` 三个空壳（它们只被引导器占用过）。
  现在删完一层会再看一层父目录，判据不变：**读起来为空才删**。两条边界锁死风险 ——
  向上走只到嵌套路径（`app` / `server` 这类顶层骨架除非显式列进 `PRUNE_DIRS`，否则不动），
  且保留目录（`KEEP_DIRS`）一律不碰。B31 有正向、变异（父目录里有用户文件）与真引擎三重断言。
- **产物 README 是覆盖区的第三项**：仓库根 README 描述的是「自举模板怎么用」，产物里那套流程
  已经不存在。覆盖之后 `pnpm check` 不会因为「你改了 README」报漂移（漂移检测不看覆盖区），
  想换成自己的说明直接整篇重写即可。
- **产物里再敲一次 `pnpm init` 会明确跳过**：`package.json` 的 `init` 脚本在初始化后仍然保留，
  但引导器的输入（`server/utils/wizard/options.json`）已随白名单删除。判据是「有
  `template.config.json` 快照、没有候选清单」→ 打印一句「本仓库已经初始化过」并退出 0，
  不写、不删、不装。原先这里会一路走到读候选清单、抛 `ENOENT` 退 1 —— 一个刚初始化好的仓库
  报错，而错误文本在讲用户没听说过的文件。要核对产物用 `--check`，要重放用 `--template-config`。
  A30 钉着（含「没有快照时必须回到报错」的变异）。
- **Stylus 产物里 `pnpm lint:style` 是绿的，但你的样式一条都没被检查**：Stylelint 只认
  CSS / SCSS / Less，没有 Stylus 解析器 —— 把 `tokens.styl` 直接喂给它，实测
  `CssSyntaxError: Missed semicolon` 退 2，所以 `lint:style` 的 glob 只能写 `**/*.css`，
  而那份 glob 在 stylus 产物里只命中 `base.css` 一个文件。Prettier 同样不支持 `.styl`，
  格式层面也没有兜底。这不是可以靠加宽 glob 修的问题（加了就是每次必红），所以它是一条
  `warn` 规则（`stylelint-x-stylus`）：要真检查就换 Sass / Less，要继续用 Stylus 就把绿灯
  当成「只检查了原生 CSS」。B36 同时钉住「能覆盖的三个预处理器 glob 必须覆盖真实产物」
  与「stylus 的 glob 不许含 styl」——两个方向相反的判据，改错任一边都红。
- **Ant Design Vue 4 的组件样式是 CSS-in-JS，首屏一定先闪一下**：候选声明的
  `dist/reset.css` 只是重置层，组件 CSS 由 cssinjs 在运行时注入。2026-12 实测 SSG 产物：
  预渲染 HTML 里 `<style>` 标签 0 个、`.ant-btn-primary{` 也不在 `_nuxt/*.css` 里，
  只有 `class="ant-btn ant-btn-primary"` 这类类名 —— 样式要等 hydration 才补上。
  `@ant-design-vue/nuxt` 有 `extractStyle` 选项（默认 `false`），但**只开配置不够**：
  它还会注册一个 `<AExtractStyle>` 组件，必须用它包住 app.vue 的内容才真的提取。
  所以这是 `warn` 规则（`antd-x-cssinjs`）而不是模板默认值：改动落在用户手写区，
  「要不要为一次闪烁去包里层组件」应该由用户决定。B36 钉着候选只能声明重置层。

## License

MIT
