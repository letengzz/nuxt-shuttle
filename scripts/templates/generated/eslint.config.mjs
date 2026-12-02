import withNuxt from './.nuxt/eslint.config.mjs';
{{eslintPrettierImport}}

/**
 * ESLint flat config。
 *
 * 分工：**ESLint 管「对不对」（未使用变量、错误的响应式用法、Vue 的坑），
 * Prettier 管「好不好看」（缩进、引号、换行）**。
 * 两条线不重叠：
 *   · 开启 Prettier 时，`eslint-config-prettier` 放在最前，把所有格式化类规则
 *     关掉，否则两边会互相「修正」，形成保存一次改一次的循环 ——
 *     此时引擎不会生成下面的 indent / quotes / semi 规则。
 *   · 未开启 Prettier 时，格式类规则由本文件里的三条核心规则接管，
 *     取值来自引导页「ESLint · 缩进 / 引号 / 分号」三张规则卡。
 *
 * 注意 `withNuxt` 读的是 `.nuxt/eslint.config.mjs`，那是 `@nuxt/eslint` 模块在
 * `nuxt prepare` 时生成的。所以这份配置成立的前提有两条：`@nuxt/eslint` 在 nuxt.config.ts
 * 的 modules 里（向导里勾 ESLint 时会自动加），以及依赖已经装过一遍（postinstall 会 prepare）。
 */
export default withNuxt(
  {
    // 引擎与共享层不是应用代码：`scripts/` 是保留下来的初始化引擎（其中 templates/ 下
    // 还有带花括号占位符的模板文件，它们本来就不是合法的 JS/TS），`shared/` 是引擎与
    // 接口共用的纯函数。不排除的话，默认产物一跑 `pnpm lint` 就是一屏「Parsing error」，
    // 而真正的应用代码问题会被噪音淹没。
    ignores: ['scripts/**', 'shared/**'],
  },
{{eslintPrettierArg}}
  {
    rules: {
      // 页面与布局组件的文件名天然是单词（index、about），这条规则对它们是噪音
      'vue/multi-word-component-names': 'off',
{{eslintStyleRules}}
    },
  },
);
