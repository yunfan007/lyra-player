<script setup lang="ts">

/**
 * Lyra · StatusBar
 *
 * 底部状态栏：曲库统计、扫描进度、当前操作提示与版本信息。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, ref } from 'vue'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { useTestModeStore } from '../stores/testmode'
import { useUiStore } from '../stores/ui'

const library = useLibraryStore()
const player = usePlayerStore()
const testmode = useTestModeStore()
const ui = useUiStore()

const appVersion = ref('')
const ffmpegReady = ref<boolean | null>(null)

void window.lyra.app.info().then(
  (info) => {
    appVersion.value = info.version
    ffmpegReady.value = info.ffmpeg.ffmpeg.available
  },
  () => {
    // 信息拿不到时就不要故作镇定地显示“转码可用”
    ffmpegReady.value = null
  }
)

const scanText = computed(() => {
  if (!library.scan.active) return ''
  const { phase, processed, total } = library.scan
  if (phase === 'discovering') return '正在遍历目录…'
  if (total > 0) return `正在解析 ${processed} / ${total}`
  return '正在扫描…'
})

const scanPercent = computed(() => {
  if (!library.scan.total) return 0
  return Math.round((library.scan.processed / library.scan.total) * 100)
})

const formatText = computed(() => {
  const track = player.current
  if (!track) return ''
  const parts: string[] = []
  if (track.codec) parts.push(track.codec)
  if (track.sampleRate) parts.push(`${(track.sampleRate / 1000).toFixed(1)} kHz`)
  if (track.bitrate) parts.push(`${Math.round(track.bitrate / 1000)} kbps`)
  if (track.kind === 'video' && track.width && track.height) parts.push(`${track.width}×${track.height}`)
  return parts.join(' · ')
})
</script>

<template>
  <footer class="status-bar">
    <span>{{ library.audioCount }} 首音频</span>
    <span class="sep"></span>
    <span>{{ library.videoCount }} 个视频</span>
    <span v-if="library.scan.active" class="sep"></span>
    <template v-if="library.scan.active">
      <span>{{ scanText }}</span>
      <div class="progress" style="width: 120px">
        <span :style="{ width: `${scanPercent}%` }"></span>
      </div>
      <button class="btn-lyra btn-lyra--sm" @click="library.cancelScan()">取消</button>
    </template>
    <span class="grow"></span>
    <span v-if="ui.status" :class="ui.statusTone === 'normal' ? '' : 'status-warn'">{{ ui.status }}</span>
    <span v-else-if="library.scan.message && !library.scan.active">{{ library.scan.message }}</span>
    <span v-if="formatText">{{ formatText }}</span>
    <span v-if="testmode.active" class="status-testmode" :title="`TestMode · ${testmode.status?.user} · Authority ${testmode.status?.path}`">
      TESTMODE {{ testmode.status?.id }}
    </span>
    <span v-if="ffmpegReady === false" class="status-warn" title="未找到可用的 ffmpeg，转码与视频封面不可用">
      <i class="bi bi-exclamation-triangle"></i> 转码不可用
    </span>
    <span class="sep"></span>
    <span>Lyra {{ appVersion }}</span>
  </footer>
</template>

<style scoped lang="scss">
.status-testmode {
  padding: 0 6px;
  border-radius: 3px;
  border: 1px solid rgba(224, 163, 74, 0.45);
  color: var(--warning);
  font-size: 10px;
  letter-spacing: 0.06em;
}
</style>

