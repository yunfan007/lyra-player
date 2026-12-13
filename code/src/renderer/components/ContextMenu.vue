<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useUiStore } from '../stores/ui'

const ui = useUiStore()
const root = ref<HTMLElement | null>(null)
const position = ref({ x: 0, y: 0 })

const isOpen = computed(() => Boolean(ui.menu))

/**
 * 先按鼠标位置摆上去，量到真实尺寸后再往里收：
 * 菜单高度取决于条目多少，用估算值贴边时总会有一两项被窗口切掉。
 */
async function place(reanchor = false) {
  const menu = ui.menu
  if (!menu) return
  if (reanchor) position.value = { x: menu.x, y: menu.y }
  await nextTick()
  const el = root.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const pad = 8
  const x = Math.max(pad, Math.min(position.value.x, window.innerWidth - rect.width - pad))
  const y = Math.max(pad, Math.min(position.value.y, window.innerHeight - rect.height - pad))
  if (x !== position.value.x || y !== position.value.y) position.value = { x, y }
}

watch(
  () => ui.menu,
  (value) => {
    if (value) void place(true)
  }
)

function run(action?: () => void) {
  ui.closeMenu()
  action?.()
}

function onGlobalClick(event: MouseEvent) {
  if (!isOpen.value) return
  const target = event.target as Node
  if (root.value && root.value.contains(target)) return
  ui.closeMenu()
}

function onKey(event: KeyboardEvent) {
  if (event.key === 'Escape') ui.closeMenu()
}

function onResize(): void {
  void place()
}

onMounted(() => {
  window.addEventListener('mousedown', onGlobalClick, true)
  window.addEventListener('keydown', onKey)
  window.addEventListener('resize', onResize)
})

onBeforeUnmount(() => {
  window.removeEventListener('mousedown', onGlobalClick, true)
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('resize', onResize)
})
</script>

<template>
  <div
    v-if="ui.menu"
    ref="root"
    class="context-menu"
    :style="{ left: `${position.x}px`, top: `${position.y}px` }"
    role="menu"
  >
    <template v-for="(item, index) in ui.menu.items" :key="index">
      <div v-if="item.separator" class="context-sep"></div>
      <div v-else-if="item.header" class="context-sub">{{ item.label }}</div>
      <button
        v-else
        class="context-item"
        :class="{ 'context-item--danger': item.danger }"
        :disabled="item.disabled"
        role="menuitem"
        @click="run(item.action)"
      >
        <span class="flex-grow-1 text-truncate">{{ item.label }}</span>
        <span v-if="item.shortcut" class="text-secondary" style="font-size: 11px">{{ item.shortcut }}</span>
      </button>
    </template>
  </div>
</template>
