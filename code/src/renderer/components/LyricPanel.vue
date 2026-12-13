<script setup lang="ts">

/**
 * Lyra · LyricPanel
 *
 * 右侧歌词面板：解析当前曲目的 LRC，按播放进度滚动并高亮当前行。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, nextTick, ref, watch } from 'vue'
import type { LyricLine } from '@shared/lrc'
import { findActiveLine, parseLrc } from '@shared/lrc'
import { usePlayerStore } from '../stores/player'

const player = usePlayerStore()
const raw = ref('')
const lines = ref<LyricLine[]>([])
const loading = ref(false)
const error = ref('')
const container = ref<HTMLElement | null>(null)
let loadSeq = 0

const activeIndex = computed(() => findActiveLine(lines.value, player.positionMs))

watch(
  () => player.current?.id,
  async (id) => {
    const seq = ++loadSeq
    raw.value = ''
    lines.value = []
    error.value = ''
    if (!id) {
      loading.value = false
      return
    }
    loading.value = true
    try {
      const text = await window.lyra.lyrics.read(id)
      // 切歌比读歌词快时，旧歌的歌词不能盖到新歌上
      if (seq !== loadSeq) return
      if (!text) {
        error.value = '没有找到歌词。把同名 .lrc 放在音频旁边，或安装提供歌词的扩展。'
        return
      }
      raw.value = text
      lines.value = parseLrc(text)
    } catch (err) {
      if (seq === loadSeq) error.value = (err as Error).message
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  },
  { immediate: true }
)

watch(activeIndex, async (index) => {
  if (index < 0 || !container.value) return
  await nextTick()
  const el = container.value.querySelector<HTMLElement>(`[data-line="${index}"]`)
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
})

function jump(line: LyricLine): void {
  player.seek(line.timeMs)
  if (!player.playing) void player.resume()
}

const plain = computed(() => (raw.value ? !lines.value.length : false))
</script>

<template>
  <div ref="container" class="lyrics">
    <div v-if="loading" style="color: var(--text-secondary); font-size: 12px">正在读取歌词…</div>
    <div v-else-if="error" class="lyric-empty">{{ error }}</div>
    <pre v-else-if="plain" style="white-space: pre-wrap; font-family: inherit; font-size: 13px; color: var(--text-secondary)">{{ raw }}</pre>
    <div v-else-if="lines.length">
      <div
        v-for="(line, index) in lines"
        :key="`${line.timeMs}-${index}`"
        class="lyric-line"
        :class="{ 'is-active': index === activeIndex }"
        :data-line="index"
        @click="jump(line)"
      >
        {{ line.text || '♪' }}
      </div>
    </div>
    <div v-else class="lyric-empty">还没有播放中的曲目</div>
  </div>
</template>
