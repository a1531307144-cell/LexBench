<script setup lang="ts">
// 自定义下拉（替代原生 <select>）：视觉配方照抄顶栏检索模式菜单（mode-pop）。
// 原生 select 的弹出列表由系统渲染（直角、系统字体），与全局设计语言不一致且无法换肤。
// 菜单 Teleport 到 body 顶层：平行视图窗格按 z-index 分层，留在窗格内会被其他窗格压住。
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

export interface SelectMenuOption {
  value: string
  label: string
  disabled?: boolean
}

const props = withDefaults(
  defineProps<{
    /** 当前值；「移动到…」这类只出不回的动作菜单可不传（恒显示 placeholder） */
    modelValue?: string
    options: SelectMenuOption[]
    disabled?: boolean
    placeholder?: string
    title?: string
    /** 尺寸变体：field=对话框表单行（34px）；chip=文档卡内嵌菜单（26px）；bar=阅读器工具条（24px） */
    size?: 'field' | 'chip' | 'bar'
  }>(),
  { modelValue: '', disabled: false, size: 'field' }
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const open = ref(false)
const triggerEl = ref<HTMLElement | null>(null)
const popEl = ref<HTMLElement | null>(null)
const popStyle = ref<Record<string, string>>({})

const current = computed(() => props.options.find((o) => o.value === props.modelValue))

/** 键盘导航的当前高亮项（-1 = 无）；Enter/空格选取，方向键/Home/End 移动 */
const highlightIndex = ref(-1)

function lastEnabledIndex(): number {
  for (let i = props.options.length - 1; i >= 0; i -= 1) {
    if (!props.options[i]?.disabled) return i
  }
  return 0
}

/** 菜单贴触发器下缘；下方空间不足且上方充裕时向上展开 */
function syncPos(): void {
  const el = triggerEl.value
  if (!el) return
  const r = el.getBoundingClientRect()
  const below = window.innerHeight - r.bottom
  const openUp = below < 200 && r.top > 200
  const style: Record<string, string> = {
    left: `${Math.round(r.left)}px`,
    minWidth: `${Math.max(Math.round(r.width), 120)}px`
  }
  if (openUp) style.bottom = `${Math.round(window.innerHeight - r.top + 6)}px`
  else style.top = `${Math.round(r.bottom + 6)}px`
  popStyle.value = style
}

function toggle(): void {
  if (props.disabled) return
  if (open.value) {
    closeMenu()
    return
  }
  open.value = true
  syncPos()
  // 键盘可用性：默认高亮当前选中项，焦点交给弹层（Tab 仍可正常离开）
  const idx = props.options.findIndex((o) => o.value === props.modelValue)
  highlightIndex.value = idx >= 0 ? idx : firstEnabledIndex()
  void nextTick(() => popEl.value?.focus())
}

function closeMenu(refocus = true): void {
  open.value = false
  highlightIndex.value = -1
  if (refocus) triggerEl.value?.focus()
}

function firstEnabledIndex(): number {
  const i = props.options.findIndex((o) => !o.disabled)
  return i >= 0 ? i : 0
}

function pick(o: SelectMenuOption): void {
  if (o.disabled) return
  closeMenu()
  if (o.value !== props.modelValue) emit('update:modelValue', o.value)
}

function onDocMousedown(ev: MouseEvent): void {
  if (!open.value) return
  const t = ev.target as Node | null
  if (!t) return
  if (triggerEl.value?.contains(t) || popEl.value?.contains(t)) return
  closeMenu(false)
}

function onKey(ev: KeyboardEvent): void {
  if (!open.value) return
  if (ev.key === 'Escape') {
    ev.stopPropagation()
    closeMenu()
    return
  }
  const n = props.options.length
  if (!n) return
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault()
    const dir = ev.key === 'ArrowDown' ? 1 : -1
    let i = highlightIndex.value < 0 ? firstEnabledIndex() : highlightIndex.value
    for (let step = 0; step < n; step += 1) {
      i = (i + dir + n) % n
      if (!props.options[i]?.disabled) break
    }
    highlightIndex.value = i
    void nextTick(() =>
      popEl.value?.querySelector('.selmenu-opt.hl')?.scrollIntoView({ block: 'nearest' })
    )
    return
  }
  if (ev.key === 'Home' || ev.key === 'End') {
    ev.preventDefault()
    highlightIndex.value =
      ev.key === 'Home' ? firstEnabledIndex() : Math.max(0, lastEnabledIndex())
    void nextTick(() =>
      popEl.value?.querySelector('.selmenu-opt.hl')?.scrollIntoView({ block: 'nearest' })
    )
    return
  }
  if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault()
    const o = props.options[highlightIndex.value]
    if (o && !o.disabled) pick(o)
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocMousedown, true)
  window.addEventListener('keydown', onKey)
  window.addEventListener('resize', syncPos)
  window.addEventListener('scroll', syncPos, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMousedown, true)
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('resize', syncPos)
  window.removeEventListener('scroll', syncPos, true)
})

watch(
  () => props.disabled,
  (d) => {
    if (d) closeMenu(false)
  }
)
</script>

<template>
  <!-- 触发器：多根模板之一（另一根是 Teleport 菜单）。
       不用 button 嵌 Teleport——HTML 解析规范不允许 button 套 button（内部选项按钮会让
       解析器提前闭合外层按钮）；视觉样式由本组件的 size 变体提供，不走父组件 scoped 类
       （多根组件的根元素挂不上父 scope id，父级样式匹配不到）。 -->
  <button
    ref="triggerEl"
    type="button"
    class="selmenu-trigger"
    :class="[`selmenu--${size}`, { 'is-disabled': disabled }]"
    :disabled="disabled"
    :title="title"
    @click.stop="toggle"
  >
    <span class="selmenu-label" :class="{ 'is-placeholder': !current }">
      {{ current?.label ?? placeholder ?? '请选择' }}
    </span>
    <svg
      class="selmenu-caret"
      :class="{ open }"
      width="10"
      height="10"
      viewBox="0 0 10 10"
      aria-hidden="true"
    >
      <path
        d="M2 3.5l3 3 3-3"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  </button>

  <Teleport to="body">
    <!-- duration 显式给值：窗口被遮挡时 transitionend 可能被浏览器节流不派发，
         依赖事件收尾会让菜单永远停在离场态；显式时长用 JS 定时器保证移除 -->
    <Transition name="selmenu-pop">
      <div v-if="open" ref="popEl" class="selmenu-pop" :style="popStyle" role="listbox" tabindex="-1">
        <button
          v-for="(o, i) in options"
          :key="o.value"
          type="button"
          class="selmenu-opt"
          :class="{ on: o.value === modelValue, hl: highlightIndex === i }"
          role="option"
          :aria-selected="String(o.value === modelValue)"
          :disabled="o.disabled"
          @click.stop="pick(o)"
        >
          <span class="selmenu-opt-label">{{ o.label }}</span>
          <svg v-if="o.value === modelValue" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path
              d="M2.5 6.5l2.5 2.5 4.5-5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* 触发器视觉由本组件自持（size 变体），取值与被替换的原生 select（.type-select /
   .move-select / .rv-pdf-select）逐项一致；多根组件根元素挂不上父 scope id，
   父组件 scoped 类匹配不到，所以样式必须留在组件里。 */
.selmenu-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  border: 1px solid var(--lb-border-strong);
  border-radius: var(--lb-radius-xs);
  background: var(--lb-panel);
  color: var(--lb-text);
  text-align: left;
  cursor: pointer;
  outline: none;
}

.selmenu-trigger:focus-visible,
.selmenu-trigger:focus {
  border-color: var(--lb-accent-2);
}

.selmenu--field {
  flex: 1;
  height: 34px;
  padding: 0 8px;
  font-size: 13px;
}

.selmenu--chip {
  flex-shrink: 0;
  max-width: 118px;
  height: 26px;
  padding: 0 4px;
  border-color: var(--lb-accent-2);
  font-size: 12px;
}

.selmenu--bar {
  height: 24px;
  padding: 0 4px;
  border-color: var(--lb-border);
  font-size: 12px;
}

.selmenu-trigger.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.selmenu-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.selmenu-label.is-placeholder {
  color: var(--lb-muted);
}

.selmenu-caret {
  flex-shrink: 0;
  color: var(--lb-muted);
  transition: transform 0.18s ease;
}

.selmenu-caret.open {
  transform: rotate(180deg);
}

.selmenu-pop {
  position: fixed;
  max-height: 300px;
  overflow-y: auto;
  padding: 5px;
  background: var(--lb-panel);
  border: 1px solid var(--lb-border);
  border-radius: var(--lb-radius-l);
  corner-shape: var(--lb-corner-shape);
  box-shadow: var(--lb-shadow-2);
  z-index: 700; /* 必须压过所有对话框遮罩（导入 500 / 关窗确认 450 / 指引 600）——
                   下拉是从对话框内部打开的，压不过就会像「点了没反应」（用户实测踩过） */
}

.selmenu-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: var(--lb-radius-s);
  background: transparent;
  color: var(--lb-text);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.selmenu-opt:hover:not(:disabled),
.selmenu-opt.hl:not(:disabled) {
  background: var(--lb-hover);
}

.selmenu-pop:focus {
  outline: none;
}

.selmenu-opt:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.selmenu-opt.on {
  color: var(--lb-accent);
  font-weight: 600;
}

.selmenu-opt-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 弹出/收起动画：从触发器缩放浮现（与 menu-pop 同款时长） */
@media (prefers-reduced-motion: no-preference) {
  .selmenu-pop-enter-active {
    transition:
      transform 0.18s cubic-bezier(0.25, 0.1, 0.25, 1),
      opacity 0.18s ease;
  }

  .selmenu-pop-leave-active {
    transition: transform 0.12s ease, opacity 0.12s ease;
  }
}

.selmenu-pop-enter-from,
.selmenu-pop-leave-to {
  transform: scale(0.95) translateY(-4px);
  transform-origin: top left;
  opacity: 0;
}
</style>
