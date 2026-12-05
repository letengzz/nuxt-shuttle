# 门禁命令速查

`scripts/gates.json` 是门禁清单的唯一来源，这里的命令与它逐字对应；`node scripts/run-gates.mjs --check` 会反查本文件，确认「命令改了文档没改」不会悄悄发生。

## 模板本体（未初始化也能跑）

```shell
node scripts/matrix.mjs --dry-run-all
node scripts/selftest.mjs
```

## 初始化后的产物仓库

```shell
node scripts/verify.mjs
node scripts/init.mjs --check
pnpm lint
pnpm run typecheck
pnpm test
```

其中 `typecheck` 需要 `nuxt prepare` 先生成 `.nuxt` 类型；`lint` / `test` / `typecheck` 依赖初始化时选中的对应工程开关。完整跑法与「模板本体上会 BLOCKED 哪几条」见根目录 README。

> 上面三条按 **pnpm** 写（本仓库的事实标准），因为这里的命令要与 `scripts/gates.json` 逐字对应、由 `--check` 反查。
> npm 产物把前缀换掉即可：`pnpm lint` → `npm run lint`、`pnpm run typecheck` → `npm run typecheck`、`pnpm test` → `npm test`。
> 注意 `gates.json` 里的 `cmd` 目前仍是 pnpm 字面量 —— 在 npm 产物里跑 `pnpm gates` 需要机器上有 pnpm，
> 这是已知缺口（候选池里记着：「门禁命令跟着 lockfile 走」属四态契约改动，要先提案）。
