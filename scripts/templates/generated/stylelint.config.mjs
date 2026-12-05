/**
 * Stylelint 配置。
 *
 * 这一个文件被四个预处理器选项共用 —— 引擎按所选预处理器把 extends 里的
 * 生态配置换成对应的那一项（stylelint-config-standard-scss / -standard-less）。
 * Sass 与 Less 有官方生态配置，Stylus 与纯 CSS 没有：那时 extends 只剩核心那份
 * `stylelint-config-standard`。没有这一层就得维护四个只差一行的文件，
 * 而「只差一行」正是最容易漂移的那种重复。
 *
 * 格式化类规则（缩进）不在 stylelint 核心里：`indentation` 从 16 起被移除，
 * 现在归 `@stylistic/stylelint-plugin` 的 `@stylistic/indentation` 管。
 * 因此这份配置必须有这个插件，候选的 devDependencies 里也必须装着它 ——
 * 少一个就是「Unknown rule」：每条样式文件都报一条错，`lint:style` 直接退 1。
 *
 * 注意本配置只覆盖独立的样式文件（.css/.scss/.less）。要连 .vue 里的
 * <style> 一起检查，需要额外装 postcss-html 并在这里加 customSyntax ——
 * 那是另一件事，模板不替你决定。
 */
export default {
  plugins: ['@stylistic/stylelint-plugin'],
  extends: [
    'stylelint-config-standard',{{stylelintExtends}}
  ],
  rules: {
    // 缩进：取值来自引导页「Stylelint · 缩进」规则卡
    {{stylelintIndentRule}}
    // 令牌层（tokens.{{styleLang}}）故意用空行把变量分组，这条规则会与它冲突
    'custom-property-empty-line-before': null,
    // Vue 的 :deep() / :slotted() 会被默认规则误判为未知伪类
    'selector-pseudo-class-no-unknown': [true, {
      ignorePseudoClasses: ['deep', 'slotted', 'global'],
    }],
    // -webkit-text-size-adjust 是 iOS Safari 唯一认的写法，去掉前缀等于关掉这个修正。
    // ignoreProperties 要比的是**磁盘上的名字**（带前缀），写 text-size-adjust 不生效 ——
    // 实测：写不带前缀的那个，这一行照样报 property-no-vendor-prefix。
    'property-no-vendor-prefix': [true, { ignoreProperties: ['-webkit-text-size-adjust'] }],
    // 空文件里的注释块不该报错
    'no-empty-source': null,
  },
{{stylelintOverrides}}
  // scripts/ 与 shared/ 不是应用代码：`scripts/templates/` 下还留着生成区模板
  // （其中就有这份配置自己的模板，双花括号占位符尚未渲染）。不过这一条**只能**让
  // 那些文件不出现在结果里 —— 它挡不住崩溃：stylelint 会先给每个 glob 命中项解析配置
  // （走进 templates 目录 → 加载未渲染的占位符文件 → `SyntaxError: Unexpected token '{'`），
  // 再按 ignoreFiles 过滤。所以 package.json 里的脚本还带了 `--config stylelint.config.mjs`：
  // 显式指定配置就没有「向上找配置」这一步，两处合起来才稳。
  ignoreFiles: [
    '**/node_modules/**',
    '**/.nuxt/**',
    '**/.output/**',
    '**/dist/**',
    // `pnpm test:coverage` 生成的 HTML 报告自带一份 `base.css`，`lint:style` 的
    // `**/*.css` 会把它一起扫进去：跑过覆盖率之后 `lint:style` 就以一堆第三方
    // 生成的样式报错退 2（实测 213 个报错）。报告目录不属于应用代码，排除。
    '**/coverage/**',
    'scripts/**',
    'shared/**',
  ],
};
