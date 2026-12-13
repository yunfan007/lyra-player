<script setup lang="ts">

/**
 * Lyra · PlayerBar
 *
 * 底部播放条：封面、曲名、进度、播放模式、音量、收藏与歌词入口的聚合界面。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useUiStore } from '../stores/ui'
import { useLibraryStore } from '../stores/library'
import { useDesktopLyricsStore } from '../stores/desktop-lyrics'
import { coverUrl, formatDuration } from '@shared/media'
import Spectrum from './Spectrum.vue'

const player = usePlayerStore()
const settings = useSettingsStore()
const ui = useUiStore()
const library = useLibraryStore()
const desktopLyrics = useDesktopLyricsStore()
const router = useRouter()

type Mode = 'sequential' | 'shuffle' | 'repeat-one' | 'repeat-all'

const dragging = ref(false)
const dragValue = ref(0)
const modeMenuOpen = ref(false)
const modeWrap = ref<HTMLElement | null>(null)

const modeOptions: Array<{ value: Mode; label: string; hint: string; icon: string }> = [
  { value: 'sequential', label: '顺序播放', hint: '播到列表末尾就停', icon: 'bi-arrow-right' },
  { value: 'repeat-all', label: '列表循环', hint: '播完从第一首继续', icon: 'bi-repeat' },
  { value: 'repeat-one', label: '单曲循环', hint: '当前这首反复播放', icon: 'bi-repeat-1' },
  { value: 'shuffle', label: '随机播放', hint: '打乱队列顺序', icon: 'bi-shuffle' }
]

function chooseMode(mode: Mode): void {
  player.setMode(mode)
  modeMenuOpen.value = false
}

function onModeOutside(event: PointerEvent): void {
  if (!modeMenuOpen.value) return
  const target = event.target as Node
  if (modeWrap.value?.contains(target)) return
  modeMenuOpen.value = false
}

function onModeKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') modeMenuOpen.value = false
}

onMounted(() => {
  document.addEventListener('pointerdown', onModeOutside, true)
  document.addEventListener('keydown', onModeKey)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onModeOutside, true)
  document.removeEventListener('keydown', onModeKey)
})

const cover = computed(() => coverUrl(player.current?.coverHash ?? player.current?.posterHash))
const duration = computed(() => Math.max(player.durationMs, 1))
const sliderValue = computed(() => (dragging.value ? dragValue.value : player.positionMs))

function fillStyle(percent: number): Record<string, string> {
  const pct = Math.min(100, Math.max(0, percent))
  // token 名是 --primary：之前写的 --accent 根本不存在，整条轨道是透明的
  return { background: `linear-gradient(to right, var(--primary) 0 ${pct}%, var(--border) ${pct}% 100%)` }
}

const seekStyle = computed(() => fillStyle((sliderValue.value / duration.value) * 100))
const volumeStyle = computed(() => fillStyle(settings.data.muted ? 0 : settings.data.volume * 100))

const modeIcon = computed(() => {
  if (player.mode === 'shuffle') return 'bi-shuffle'
  if (player.mode === 'repeat-one') return 'bi-repeat-1'
  if (player.mode === 'repeat-all') return 'bi-repeat'
  return 'bi-arrow-right'
})

const modeTitle = computed(() => {
  const map: Record<string, string> = {
    shuffle: '随机播放',
    'repeat-one': '单曲循环',
    'repeat-all': '列表循环',
    sequential: '顺序播放'
  }
  return map[player.mode] ?? '顺序播放'
})

/**
 * 拖动进度时先只改本地 `dragValue`，不每像素 seek：
 * 真正跳转放到 change/鼠标释放，避免频繁 flush 解码器造成卡顿。
 */
function onSeekInput(event: Event): void {
  dragging.value = true
  dragValue.value = Number((event.target as HTMLInputElement).value)
}

function onSeekCommit(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  player.seek(value)
  dragging.value = false
}

function onVolume(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value) / 100
  player.setVolume(value)
}

function openEq(): void {
  ui.rightPanel = true
  ui.setRightTab('sound')
  ui.flash('在右侧面板调节 EQ 与频谱', 'normal')
}

function openQueue(): void {
  if (ui.rightPanel && ui.rightTab === 'queue') {
    ui.toggleRightPanel()
    return
  }
  ui.rightPanel = true
  ui.setRightTab('queue')
}

const analyser = computed(() => player.getEngine()?.getAnalyser() ?? null)

function openAlbum(): void {
  const album = player.current?.album
  if (!album) return
  // 带上专辑艺人：同名精选集才不会全被并到一张里
  void router.push({ name: 'albums', query: { album, artist: player.current?.albumArtist ?? '' } })
}
</script>

<template>
  <div class="player-bar">
    <div
      class="pb-now"
      :class="{ 'is-clickable': player.current?.album }"
      :title="player.current?.album ? `打开专辑《${player.current.album}》` : ''"
      @click="openAlbum"
    >
      <div class="cover" :class="{ 'is-empty': !cover }">
        <img v-if="cover" :src="cover" alt="" />
        <i v-else class="bi bi-music-note" style="font-size: 18px"></i>
      </div>
      <div class="pb-text">
        <div class="pb-title" :title="player.current?.title">{{ player.current?.title ?? '未在播放' }}</div>
        <div class="pb-sub" :class="{ 'is-error': player.error }" :title="player.error || player.current?.artist">
          {{ player.error || player.current?.artist || '从曲库双击任意一首开始' }}
        </div>
      </div>
    </div>

    <div class="pb-center">
      <div class="pb-controls">
        <div ref="modeWrap" class="pb-mode-wrap">
          <button
            class="icon-btn"
            :class="{ 'is-active': modeMenuOpen }"
            :title="`${modeTitle} · 点击选择播放模式`"
            aria-haspopup="menu"
            :aria-expanded="modeMenuOpen"
            @click="modeMenuOpen = !modeMenuOpen"
          >
            <i class="bi" :class="modeIcon"></i>
          </button>
          <div v-if="modeMenuOpen" class="pb-mode-menu" role="menu" aria-label="播放模式">
            <button
              v-for="option in modeOptions"
              :key="option.value"
              class="pb-mode-item"
              :class="{ 'is-active': player.mode === option.value }"
              type="button"
              role="menuitemradio"
              :aria-checked="player.mode === option.value"
              @click="chooseMode(option.value)"
            >
              <i class="bi" :class="option.icon"></i>
              <span class="pb-mode-copy">
                <span>{{ option.label }}</span>
                <small>{{ option.hint }}</small>
              </span>
              <i v-if="player.mode === option.value" class="bi bi-check2 pb-mode-check"></i>
            </button>
          </div>
        </div>
        <button class="icon-btn" title="上一首 (Ctrl+←)" :disabled="!player.hasTrack" @click="player.prev()">
          <i class="bi bi-skip-start-fill"></i>
        </button>
        <button
          class="pb-play"
          :title="player.playing ? '暂停 (空格)' : '播放 (空格)'"
          :disabled="!player.hasTrack"
          @click="player.toggle()"
        >
          <i class="bi" :class="player.playing ? 'bi-pause-fill' : 'bi-play-fill'"></i>
        </button>
        <button class="icon-btn" title="下一首 (Ctrl+→)" :disabled="!player.hasTrack" @click="player.next()">
          <i class="bi bi-skip-end-fill"></i>
        </button>
        <button class="icon-btn" title="正在播放队列" :disabled="!player.queue.length" @click="openQueue">
          <i class="bi bi-list-ol"></i>
        </button>
      </div>

      <div class="pb-progress">
        <span class="pb-time">{{ formatDuration(sliderValue) }}</span>
        <input
          class="slider"
          type="range"
          min="0"
          :max="duration"
          step="100"
          :value="sliderValue"
          :style="seekStyle"
          :disabled="!player.hasTrack"
          aria-label="播放进度"
          @input="onSeekInput"
          @change="onSeekCommit"
        />
        <span class="pb-time">{{ formatDuration(player.durationMs) }}</span>
      </div>
    </div>

    <div class="pb-right">
      <button
        v-if="player.current"
        class="icon-btn"
        :class="{ 'is-active': player.current.favorite }"
        :title="player.current.favorite ? '取消收藏' : '收藏这首'"
        @click="library.toggleFavorite(player.current)"
      >
        <i class="bi" :class="player.current.favorite ? 'bi-heart-fill' : 'bi-heart'"></i>
      </button>
      <div v-if="settings.data.spectrogram" class="spectrum-mini">
        <Spectrum :analyser="analyser" :bars="18" :active="player.playing" />
      </div>
      <button
        class="icon-btn"
        :class="{ 'is-active': desktopLyrics.open }"
        :title="desktopLyrics.open ? '关闭桌面歌词 (Ctrl+Alt+D)' : '桌面歌词 (Ctrl+Alt+D)'"
        @click="desktopLyrics.toggle()"
      >
        <i class="bi bi-badge-cc"></i>
      </button>
      <button
        v-if="desktopLyrics.open"
        class="icon-btn"
        :class="{ 'is-active': desktopLyrics.locked }"
        :title="desktopLyrics.locked ? '解锁桌面歌词（也可在歌词窗按 Esc / Ctrl+Alt+L）' : '锁定桌面歌词：鼠标穿透'"
        @click="desktopLyrics.setLocked(!desktopLyrics.locked)"
      >
        <i class="bi" :class="desktopLyrics.locked ? 'bi-lock-fill' : 'bi-unlock'"></i>
      </button>
      <button class="icon-btn" title="EQ 与频谱" @click="openEq">
        <i class="bi bi-sliders2"></i>
      </button>
      <button class="icon-btn" :title="settings.data.muted ? '取消静音' : '静音'" @click="player.toggleMute()">
        <i class="bi" :class="settings.data.muted ? 'bi-volume-mute' : 'bi-volume-up'"></i>
      </button>
      <input
        class="slider volume-slider"
        type="range"
        min="0"
        max="100"
        :value="Math.round((settings.data.muted ? 0 : settings.data.volume) * 100)"
        :style="volumeStyle"
        aria-label="音量"
        @input="onVolume"
      />
    </div>
  </div>
</template>
