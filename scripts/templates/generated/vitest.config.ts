import { defineVitestConfig } from '@nuxt/test-utils/config';

/**
 * Vitest 配置。
 *
 * 默认环境是 happy-dom，用来跑**快**的那一类：纯函数、组合式函数、Pinia store。
 * 这类测试几百毫秒跑完，适合在保存时高频执行。
 *
 * 需要真实 Nuxt 环境（组件挂载、服务端接口、路由）的测试，在**那个文件顶部**加一行：
 *
 *   // @vitest-environment nuxt
 *
 * 它比 happy-dom 慢得多（要起 Nuxt 运行时），所以不要把它设成全局默认 ——
 * 那样每跑一次测试都要等几秒，久而久之就没人跑了。
 */
export default defineVitestConfig({
  test: {
    environment: 'happy-dom',
    include: ['test/**/*.spec.ts'],
    // dot 报告器：通过时只打点，失败时才展开 —— 高频跑测试时输出噪音最小
    reporters: 'dot',
    // 覆盖率的排除清单（只在 --coverage 时生效，没装 @vitest/coverage-v8 也不影响 pnpm test）。
    //
    // 为什么需要它：v8 只统计「被转换过」的文件，而样式与语言包会被组件 import 进来，
    // 于是它们在报表里以 0% 单独占一行 —— 实测 base.css / tokens.less / en.json 各占一行 0%；
    // 排除之后报表只剩 .ts 与 .vue。覆盖率回答的是「代码有没有被测到」，样式与文案不在其中。
    //
    // 想把服务端也算进来，就再加一行 include：service 侧写 'server' 前缀的那条；
    // 反过来只关心 store 时，include 写 app/stores 前缀即可。
    //
    // 注意：这一段是普通注释，别在注释里写含「星号加斜杠」的 glob ——
    // 那三个字符会提前结束块注释，文件直接语法错误（本轮踩过）。
    coverage: {
      exclude: ['app/assets/**', 'i18n/**', 'public/**', '**/*.d.ts'],
    },
  },
});
