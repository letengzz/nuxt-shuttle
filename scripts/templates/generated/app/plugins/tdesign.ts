// TDesign Vue Next 没有官方 Nuxt 模块，组件必须自己全局注册一次，
// 这样页面里才能直接写 <t-button> / <t-table> 而不必逐个 import。
// 图标不用单独注册：组件用到的图标随包内的 tdesign-icons-vue-next 一起进来。
import TDesign from 'tdesign-vue-next';

export default defineNuxtPlugin((nuxtApp) => {
  nuxtApp.vueApp.use(TDesign);
});
