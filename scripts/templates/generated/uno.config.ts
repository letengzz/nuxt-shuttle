import { defineConfig, presetWind4 } from 'unocss';

/**
 * UnoCSS 配置。
 *
 * 三条值得知道的默认行为：
 *   ① presetWind4 提供与 Tailwind 4 一致的原子类语法（w-4、text-sm、bg-brand-500）；
 *   ② 工具类是**按需生成**的 —— 只扫描源码里真实出现过的类名，产物体积与用法成正比；
 *   ③ 它的 reset 排在样式入口的第一位（见 nuxt.config.ts 的 TEMPLATE:CSS 区间），
 *      否则自定义样式会被 reset 覆盖。
 *
 * 想要 Attributify（把类名写成 HTML 属性）或纯 CSS 图标，在下面加对应预设即可，
 * 它们是可选的，不该默认塞进每个项目。
 */
export default defineConfig({
  presets: [presetWind4()],

  // 常用组合写在这里，比在模板里重复十几个类名好维护。
  //
  // 键名不要加引号：Prettier 的默认 `quoteProps: "as-needed"` 会把 `'btn':` 改回 `btn:`，
  // 于是「刚初始化的产物第一次 `pnpm format:check` 就红」。实测（Prettier 3）只动了这两行，
  // 也就是说这纯粹是书写形式问题，不是风格偏好 —— 模板自己先写成格式化后的样子。
  shortcuts: {
    btn: 'inline-flex items-center gap-2 px-4 py-2 rounded border border-gray-200',
    card: 'p-4 rounded-lg border border-gray-200 bg-white',
  },

  theme: {
    colors: {
      // 指向 tokens.css 里的 CSS 变量，而不是再抄一份色值。
      //
      // 为什么不是十六进制：品牌色在两个地方出现（这里的工具类、tokens 的 --brand-*），
      // 抄两份就等于有两个事实来源，改配色时漏掉一处的话，`bg-brand-500` 和
      // `var(--brand-500)` 会在同一页上出现两种绿。Nuxt UI 那条路径（ui-nuxt.css）
      // 也是这么接的：`--color-brand-500: var(--brand-500)`。
      //
      // 代价要提前知道：UnoCSS 拿不到具体色值，`bg-brand-500/50` 这类**透明度修饰**
      // 算不出结果（生成的声明会被浏览器丢掉）。需要半透明就用
      // `bg-[color-mix(in_srgb,var(--brand-500)_50%,transparent)]`，或者直接写在 <style> 里。
      brand: {
        50: 'var(--brand-50)',
        500: 'var(--brand-500)',
        600: 'var(--brand-600)',
        700: 'var(--brand-700)',
      },
    },
  },
});
