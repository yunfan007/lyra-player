<script setup lang="ts">

/**
 * Lyra · TitleBar
 *
 * 自绘标题栏：窗口拖拽、最小化/最大化/关闭、原生菜单入口与全局搜索框。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { MenuGroup } from '@shared/channels'

const menus: { group: MenuGroup; label: string; key: string }[] = [
  { group: 'file', label: '文件', key: 'f' },
  { group: 'playback', label: '播放', key: 'p' },
  { group: 'view', label: '视图', key: 'v' },
  { group: 'tools', label: '工具', key: 't' },
  { group: 'help', label: '帮助', key: 'h' }
]

const openGroup = ref<MenuGroup | null>(null)
const nav = ref<HTMLElement | null>(null)

function openAt(group: MenuGroup, target: HTMLElement): void {
  const rect = target.getBoundingClientRect()
  window.lyra.menu.popup(group, rect.left, rect.bottom + 2)
  openGroup.value = group
  window.setTimeout(() => {
    if (openGroup.value === group) openGroup.value = null
  }, 600)
}

function openMenu(group: MenuGroup, event: MouseEvent): void {
  openAt(group, event.currentTarget as HTMLElement)
}

/** Alt+F/P/V/T/H 打开对应菜单：按钮上的提示不是摆设 */
function onKeydown(event: KeyboardEvent): void {
  if (!event.altKey || event.ctrlKey || event.metaKey) return
  const hit = menus.find((menu) => menu.key === event.key.toLowerCase())
  if (!hit) return
  const button = nav.value?.querySelector<HTMLElement>(`[data-menu="${hit.group}"]`)
  if (!button) return
  event.preventDefault()
  openAt(hit.group, button)
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))

function toggleMaximize(): void {
  window.lyra.win.toggleMaximize()
}

function minimize(): void {
  window.lyra.win.minimize()
}

function closeWindow(): void {
  window.lyra.win.close()
}
</script>

<template>
  <header class="titlebar">
    <div class="brand">
      <span class="brand-mark"><i class="bi bi-soundwave"></i></span>
      <span class="brand-name">LYRA</span>
    </div>

    <nav ref="nav" class="titlebar-menu" aria-label="主菜单">
      <button
        v-for="menu in menus"
        :key="menu.group"
        class="menu-btn"
        :class="{ 'is-open': openGroup === menu.group }"
        :data-menu="menu.group"
        :title="`${menu.label}（Alt+${menu.key.toUpperCase()}）`"
        @click="openMenu(menu.group, $event)"
      >
        {{ menu.label }}
      </button>
    </nav>

    <div class="titlebar-drag" @dblclick="toggleMaximize"></div>

    <div class="win-controls">
      <button class="win-btn" title="最小化" @click="minimize">
        <i class="bi bi-dash-lg"></i>
      </button>
      <button class="win-btn" title="最大化 / 还原" @click="toggleMaximize">
        <i class="bi bi-square"></i>
      </button>
      <button class="win-btn win-btn--close" title="关闭" @click="closeWindow">
        <i class="bi bi-x-lg"></i>
      </button>
    </div>
  </header>
</template>
