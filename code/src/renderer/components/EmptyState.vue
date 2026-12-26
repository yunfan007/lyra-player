<script setup lang="ts">

/**
 * Lyra · EmptyState
 *
 * 空状态组件：统一“没有内容”时的图标、标题、说明与可选操作按钮。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
defineProps<{
  glyph?: string
  title: string
  description?: string
  actionLabel?: string
  secondaryLabel?: string
}>()

const emit = defineEmits<{ action: []; secondary: [] }>()
</script>

<template>
  <div class="empty-state">
    <div class="glyph"><i :class="glyph ?? 'bi bi-music-note-beamed'"></i></div>
    <h3>{{ title }}</h3>
    <p v-if="description">{{ description }}</p>
    <div class="d-flex gap-3">
      <button v-if="actionLabel" class="btn-lyra btn-lyra--primary" @click="emit('action')">
        {{ actionLabel }}
      </button>
      <button v-if="secondaryLabel" class="btn-lyra" @click="emit('secondary')">
        {{ secondaryLabel }}
      </button>
    </div>
  </div>
</template>
