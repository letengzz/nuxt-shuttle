<script setup lang="ts">
/**
 * 第三列容器：代码检查与格式化工具及其规则配置。
 *
 * 与 NuxtConfigPanel 的分工不同：这一列只有一张工具开关卡（lintTools），
 * 但每个工具背后挂着一组「规则配置」。规则不摊在列里 —— 三列布局下列宽有限，
 * 而且缩进/引号这类规则是「点进某个工具才关心」的低频配置，摊开反而稀释工具卡。
 * 于是收进二级弹窗：
 *   · 工具卡（含「新增」弹窗）里，带规则的工具行右侧有 ⚙ 入口（OptionGroup 的
 *     configurable prop 负责画出来，点击发 configure 事件到这里）；
 *   · 本组件弹出一个模态，按 tool 字段把 options.json 里 column=lintRules 的
 *     规则组渲染成单选行，值直接写回 selection —— 服务端 assertShape 照常校验，
 *     URL 分享 / localStorage / 模板渲染全部走既有管线，不需要新通道。
 */
import type { OptionGroup as OptionGroupSpec, Selection } from '~/utils/wizard/option-model';
import OptionGroup from '~/components/wizard/OptionGroup.vue';

const props = defineProps<{
  /** column 为 lint 与 lintRules 的全部分组 */
  groups: OptionGroupSpec[];
  modelValue: Selection;
  blockedFor: (key: string) => ReadonlySet<string>;
}>();

const emit = defineEmits<{ 'update:modelValue': [Selection] }>();

const toolGroup = computed(() => props.groups.find((group) => group.key === 'lintTools'));

/** 规则组按归属工具分组；出现顺序即 options.json 的声明顺序（弹窗里照此渲染）。 */
const ruleGroupsByTool = computed(() => {
  const map = new Map<string, OptionGroupSpec[]>();
  for (const group of props.groups) {
    if (!group.tool) continue;
    if (!map.has(group.tool)) map.set(group.tool, []);
    map.get(group.tool)?.push(group);
  }
  return map;
});

/** 带规则配置的工具 value 列表，传给 OptionGroup 画 ⚙ 入口 */
const configurable = computed(() => [...ruleGroupsByTool.value.keys()]);

/* ------------------------------------------------------------------ *
 * 规则配置弹窗
 * ------------------------------------------------------------------ */

const dialog = ref<HTMLDialogElement | null>(null);
const dialogTool = ref<string | null>(null);

const dialogToolLabel = computed(() =>
  toolGroup.value?.options.find((opt) => opt.value === dialogTool.value)?.label ?? dialogTool.value ?? '');
const activeRuleGroups = computed(() =>
  dialogTool.value ? ruleGroupsByTool.value.get(dialogTool.value) ?? [] : []);

function openConfig(tool: string): void {
  dialogTool.value = tool;
  dialog.value?.showModal();
}

function closeConfig(): void {
  dialog.value?.close();
  dialogTool.value = null;
}

/** 点遮罩关闭。panel 铺满 dialog 盒子（.modal 无 padding），点到的只能是遮罩。 */
function onBackdropClick(event: MouseEvent): void {
  if (event.target === dialog.value) closeConfig();
}

function setRule(key: string, value: string): void {
  emit('update:modelValue', { ...props.modelValue, [key]: value });
}
</script>

<template>
  <section v-if="toolGroup" class="wizard__stack">
    <OptionGroup
      :group="toolGroup"
      :model-value="modelValue"
      :blocked="blockedFor(toolGroup.key)"
      :configurable="configurable"
      @configure="openConfig"
      @update:model-value="emit('update:modelValue', $event)"
    />

    <!-- 规则配置弹窗：从工具卡的 ⚙ 或「新增」弹窗里的 ⚙ 进入。
         原生 <dialog> 允许叠栈 —— 在「新增」弹窗之上再 showModal()，
         Esc 只关最上层，两层互不干扰。 -->
    <dialog
      ref="dialog"
      class="modal modal--config"
      :aria-labelledby="`config-title-${dialogTool}`"
      @click="onBackdropClick"
    >
      <div class="modal__panel">
        <header class="modal__head">
          <h2 :id="`config-title-${dialogTool}`" class="modal__title">
            {{ dialogToolLabel }} · 规则配置
          </h2>
          <button type="button" class="modal__close" aria-label="关闭" @click="closeConfig()">
            ×
          </button>
        </header>

        <div class="modal__body">
          <fieldset v-for="ruleGroup in activeRuleGroups" :key="ruleGroup.key" class="group group--card">
            <legend>{{ ruleGroup.label }}</legend>
            <div class="radio-row">
              <label
                v-for="opt in ruleGroup.options"
                :key="opt.value"
                class="radio"
                :title="opt.desc"
              >
                <input
                  type="radio"
                  :name="ruleGroup.key"
                  :value="opt.value"
                  :checked="modelValue[ruleGroup.key] === opt.value"
                  @change="setRule(ruleGroup.key, opt.value)"
                >
                <span class="radio__label">{{ opt.label }}</span>
              </label>
            </div>
            <p v-if="ruleGroup.desc" class="config-note">{{ ruleGroup.desc }}</p>
          </fieldset>
        </div>

        <footer class="modal__foot">
          <span class="modal__note">改动即时生效，随选择一起参与预览与初始化。</span>
          <button type="button" data-primary @click="closeConfig()">
            完成
          </button>
        </footer>
      </div>
    </dialog>
  </section>
</template>
