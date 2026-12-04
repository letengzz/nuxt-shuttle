# 项目说明

这个仓库由 **nuxt-shuttle** 自举模板初始化而来。初始化完成的那一刻，选择页与它背后的接口
已经整体删除 —— 留在这里的是一份普通的 Nuxt 4 工程：`pnpm dev` 起来的就是你自己的站点，
没有生成器、没有脚手架残留。

## 先看这两个文件

| 文件 | 是什么 |
| --- | --- |
| `template.config.json` | 初始化快照：当时选了哪些选项、装了哪些包、引擎写进配置区间的原文。`pnpm check` 拿它比对当前仓库。 |
| `nuxt.config.ts` | 站点配置。里面 `// >>> TEMPLATE:XXX` 与 `// <<< TEMPLATE:XXX` 是**成对的分区标记**，中间的内容引擎写过一次，现在归你。 |

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 开发服务（默认 http://localhost:3000） |
| `pnpm build` | 生产构建，产物在 `.output/` |
| `pnpm generate` | 静态生成（选了 SSG 或混合渲染时用） |
| `pnpm preview` | 预览生产构建 |
| `pnpm check` | 比对当前仓库与初始化快照，看配置区间有没有被改过 |
| `pnpm verify` | 复核产物：引导器残留、依赖与快照、marker 区间成对 |
| `pnpm gates` | 质量门禁，清单见 `docs/gates.md` |
| `pnpm test` | 单元测试（Vitest） |
| `pnpm test:coverage` | 带覆盖率的单元测试 |
| `pnpm typecheck` | 类型检查 |
| `pnpm lint` / `pnpm format` / `pnpm lint:style` | ESLint / Prettier / Stylelint |

脚本清单以 `package.json` 为准：初始化时没勾的工具，对应的脚本**不存在**（不是坏了）。

## 门禁（`pnpm gates`）

`scripts/gates.json` 是唯一清单，`pnpm gates` 逐条执行并按四种状态汇总：

- **PASS** —— 跑通了；
- **FAIL** —— 跑失败了，这条要修；
- **BLOCKED** —— 前置条件不满足（没装依赖、没有对应脚本，比如没选类型严格模式时的
  `typecheck`）。它不是失败，但会让退出码非 0：语义是「这条门禁在你这份产物里没有可跑的东西」；
- **SKIP** —— 显式跳过。

## 目录

```
app/            页面、组件、样式（assets/styles 下是 tokens 与 base）
server/         Nitro 接口（/api/health 给 Dockerfile 的 HEALTHCHECK 用）
shared/         引擎与产物共用的纯函数（只为 verify 保留，业务代码不用碰）
scripts/        初始化引擎的留存副本（见下文「引擎留存的副本」）
docs/gates.md   门禁命令速查
test/           单元测试
```

## 样式顺序（唯一的硬约束）

```
① 原子化引擎的 reset  →  ② tokens  →  ③ base  →  ④ UI 组件库  →  ⑤ 业务入口
```

顺序决定层叠：原子化的 reset 必须在你的样式之前，UI 库的样式必须能被 tokens 覆盖。
换位置之前先想清楚「谁该覆盖谁」。

## 改样式与换肤

- `app/assets/styles/tokens.css`（选了预处理器则是 `.scss` / `.styl` 等）：语义令牌
  （颜色、间距、字号、圆角）。改这里，全站跟着变；组件里别写死色值。
- **暗色**：没选 Color Mode 时，令牌里的 `@media (prefers-color-scheme: dark)` 段跟着系统走；
  选了 Color Mode 时 `<html>` 上会挂 `.dark` / `.light`，用户可以显式切换，两套令牌必须保持同步。
- 品牌色底上的文字用 `--on-brand`，不要用 `#fff`（对比度不够）。

## 已知问题

### `pnpm lint` / `pnpm run format:check` 一上来就报一堆缩进、引号、分号

如果你在初始化时把「ESLint · 缩进 / 引号 / 分号」「Prettier · 缩进 / 引号 / 分号 / 行宽」
「Stylelint · 缩进」这几张规则卡改成了非默认值，**这不是代码写错了**：

规则卡只写进配置文件；而基线源码（本页 `app/pages/index.vue`、`server/api/health.get.ts`、
`app/stores/app.ts`、`test/app.spec.ts`、`tokens.*`、`base.css`、几个配置模板）是按默认形态生成的
—— 2 空格 · 单引号 · 分号 · 行宽 100，因为初始化引擎是零依赖的，带不了格式化器。
两边不一致，第一次检查就会把基线文件逐行报出来。

按你选的工具跑一次就行，之后的检查才是干净基线：

```shell
pnpm run lint:fix        # ESLint 管格式时（没勾 Prettier）
pnpm run format          # Prettier 管格式时（format:check 会报红）
pnpm run lint:style:fix  # Stylelint 的缩进改过时
```

初始化收尾时进度页（或 CLI 输出）也会提示该跑哪一条 —— 那是同一条提示，不是错误。

### `pnpm typecheck` / `pnpm lint` 一上来就失败

`typescript` 与 `eslint` 的大版本当前正在漂移，而本工程声明的依赖不带版本上限：
装到 `typescript@7` 时 `vue-tsc@3.3` 会以 `ERR_PACKAGE_PATH_NOT_EXPORTED` 退出；
装到 `eslint@10` 时 `typescript-eslint` 的解析器不生效（一屏 Parsing error）。
两者都是上游尚未跟上的问题，与你的代码无关。钉住可用版本即可：

```shell
pnpm add -D typescript@^5.9.0 eslint@^9
```

### 覆盖率只统计代码文件

`pnpm test:coverage` 的 `coverage.exclude` 已排除 `app/assets/**`、`i18n/**`、`public/**`
与 `.d.ts`：v8 只统计被转换过的文件，不排除的话样式与语言包会以 0% 混进报表，把整体数字拉低。
想把 `server/` 也纳入统计，改 `vitest.config.ts` 里的 `coverage.include`。

## 引擎留存的副本

`scripts/` 与 `shared/` 是初始化引擎的副本。它们**不会再改写你的文件**：候选清单
（`server/utils/wizard/options.json`）已随初始化删除，没有可枚举的选项，也没有选择页了。
保留它们只为了三件事 —— `pnpm check`、`pnpm verify`、`pnpm gates`。

想彻底去掉：删掉 `scripts/`、`shared/`、`docs/gates.md`，再把 `package.json` 里
`check` / `verify` / `gates` 等脚本一并摘掉。代价是之后没有漂移检测 —— 配置区间被改动
也没人告诉你，这份交换由你决定。

`.init-backup/<时间戳>/` 是初始化前的完整快照（`--rollback` 的唯一来源）。确认产物没问题后
可以删；想保留撤销能力就别动它。仓库里**不该**出现 `template.init.lock`，它在初始化收尾时已被清除。

## Docker

选了 Docker 时根目录会有 `Dockerfile` 与 `compose.yaml`：三段构建（deps / build / runtime），
最终镜像里只有 `.output`，没有源码与构建工具。

```shell
docker compose up --build
```

SSG 产物只有静态文件，容器里没有 Node 服务 —— 那种情况请改用静态托管，别把 Dockerfile 的
`CMD node .output/server/index.mjs` 当默认答案。
