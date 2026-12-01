// Arco Design Vue 没有官方 Nuxt 模块，组件必须自己全局注册一次，
// 这样页面里才能直接写 <a-button> / <a-table> 而不必逐个 import。
// 图标走单独的入口（ArcoVueIcon），否则 <icon-*> 渲染不出来。
import ArcoVue from '@arco-design/web-vue';
import ArcoVueIcon from '@arco-design/web-vue/es/icon';

export default defineNuxtPlugin((nuxtApp) => {
  nuxtApp.vueApp.use(ArcoVue);
  nuxtApp.vueApp.use(ArcoVueIcon);
});
