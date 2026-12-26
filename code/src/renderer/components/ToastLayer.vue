<script setup lang="ts">

/**
 * Lyra · ToastLayer
 *
 * 轻提示层：订阅全局 toast 事件，渲染短消息并在超时后自动移除。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { useUiStore } from '../stores/ui'

const ui = useUiStore()

function icon(tone: 'normal' | 'warn' | 'error'): string {
  if (tone === 'error') return 'bi-exclamation-octagon-fill'
  if (tone === 'warn') return 'bi-exclamation-triangle-fill'
  return 'bi-check-circle-fill'
}
</script>

<template>
  <Teleport to="body">
    <div class="toast-layer" aria-live="polite">
      <TransitionGroup name="toast">
        <div
          v-for="item in ui.toasts"
          :key="item.id"
          class="toast-item"
          :class="`is-${item.tone}`"
          role="status"
          @click="ui.dismissToast(item.id)"
        >
          <i class="bi" :class="icon(item.tone)"></i>
          <span class="toast-text">{{ item.message }}</span>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>
