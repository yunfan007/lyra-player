<script setup lang="ts">

/**
 * Lyra · PromptDialog
 *
 * 通用输入弹窗：重命名歌单、命名转码输出等单行文本输入，负责焦点与确认/取消。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { nextTick, ref, watch } from 'vue'
import { useUiStore } from '../stores/ui'

const ui = useUiStore()
const input = ref<HTMLInputElement | null>(null)
const draft = ref('')

watch(
  () => ui.prompt,
  async (value) => {
    if (!value) return
    draft.value = value.value
    await nextTick()
    input.value?.focus()
    input.value?.select()
  }
)

function submit(): void {
  const value = draft.value.trim()
  if (!value) return
  ui.submitPrompt(value)
}

function onEnter(event: KeyboardEvent): void {
  // 中文输入法按回车是在选词，不是提交；等组词结束再按一次才生效
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  submit()
}

function cancel(): void {
  ui.submitPrompt(null)
}
</script>

<template>
  <div v-if="ui.prompt" class="prompt-backdrop" @mousedown.self="cancel" @keydown.esc="cancel">
    <div class="prompt-box" role="dialog" aria-modal="true">
      <div class="prompt-title">{{ ui.prompt.title }}</div>
      <input
        ref="input"
        v-model="draft"
        class="prompt-input"
        type="text"
        maxlength="80"
        spellcheck="false"
        @keydown.enter="onEnter"
        @keydown.esc.prevent="cancel"
      />
      <div v-if="ui.prompt.hint" class="prompt-hint">{{ ui.prompt.hint }}</div>
      <div class="prompt-actions">
        <button class="btn-lyra btn-lyra--ghost btn-lyra--sm" @click="cancel">取消</button>
        <button class="btn-lyra btn-lyra--primary btn-lyra--sm" :disabled="!draft.trim()" @click="submit">确定</button>
      </div>
    </div>
  </div>
</template>
