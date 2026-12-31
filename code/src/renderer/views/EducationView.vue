<script setup lang="ts">
/**
 * Lyra · EducationView
 *
 * 教育模式的大屏音频界面：由设置项「启动时进入教育模式」（educationMode.enabled）控制，
 * 只是换一套不像音乐播放器的大屏外观，不提供额外教学功能。
 * 保留基础播放与控制：当前音频、进度、上一首/下一首、播放暂停、音量/静音、播放列表与音频库。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import type { Track } from '@shared/types'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useLibraryStore } from '../stores/library'
import { useEducationStore } from '../stores/education'
import { useUiStore } from '../stores/ui'

const props = defineProps<{ nativeFrame: boolean }>()

const router = useRouter()
const player = usePlayerStore()
const settings = useSettingsStore()
const library = useLibraryStore()
const education = useEducationStore()
const ui = useUiStore()

const now = ref(new Date())
const fullscreen = ref(false)
const leaving = ref(false)
const listTab = ref<'queue' | 'library'>(player.queue.length ? 'queue' : 'library')
const search = ref('')
const libraryTracks = ref<Track[]>([])
const libraryTotal = ref(0)
const libraryLoading = ref(false)
const libraryError = ref('')
const dragging = ref(false)
const dragValue = ref(0)
let librarySeq = 0

let clockTimer: number | undefined
let searchTimer: number | undefined

const duration = computed(() => Math.max(player.durationMs, 1))
const sliderValue = computed(() => (dragging.value ? dragValue.value : player.positionMs))
const seekPercent = computed(() => Math.min(100, Math.max(0, (sliderValue.value / duration.value) * 100)))
const volumePercent = computed(() => Math.round((settings.data.muted ? 0 : settings.data.volume) * 100))
const canPlay = computed(() => Boolean(player.current) || player.queue.length > 0)
const clockText = computed(() =>
  now.value.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
)
const dateText = computed(() =>
  now.value.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })
)
const statusText = computed(() => {
  if (player.error) return player.error
  if (player.playing) return '正在播放'
  if (player.current) return '已暂停'
  return '等待选择音频'
})
const playLabel = computed(() => {
  if (player.playing) return '暂停播放'
  return player.current ? '继续播放' : '开始播放'
})

function clock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const total = Math.round(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`
}

function seekStyle(percent: number): Record<string, string> {
  const pct = Math.min(100, Math.max(0, percent))
  return { background: `linear-gradient(to right, var(--primary) 0 ${pct}%, var(--border) ${pct}% 100%)` }
}

const seekStyleValue = computed(() => seekStyle(seekPercent.value))
const volumeStyleValue = computed(() => seekStyle(volumePercent.value))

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
  player.setVolume(Number((event.target as HTMLInputElement).value) / 100)
}

function nudgeVolume(delta: number): void {
  player.setVolume(Math.min(1, Math.max(0, settings.data.volume + delta)))
}

function playQueue(index: number): void {
  const snapshot = [...player.queue]
  void player.playList(snapshot, index)
}

function playFromLibrary(index: number): void {
  void player.playList(libraryTracks.value, index)
}

function enqueue(track: Track): void {
  player.appendToQueue([track])
  ui.toast(`已加入播放列表：${track.title || '未命名'}`)
}

async function clearQueue(): Promise<void> {
  if (!player.queue.length) return
  const ok = await window.lyra.dialog.confirm({
    title: '清空播放列表',
    message: '清空当前播放列表？',
    detail: '只清空列表，不会删除曲库文件；正在播放会停止。',
    confirmLabel: '清空'
  })
  if (ok) player.clearQueue()
}

async function loadLibraryTracks(): Promise<void> {
  const seq = ++librarySeq
  libraryLoading.value = true
  libraryError.value = ''
  try {
    const page = await window.lyra.library.query({
      search: search.value.trim() || undefined,
      kind: 'audio',
      sortBy: 'title',
      sortDir: 'asc',
      limit: 500
    })
    if (seq !== librarySeq) return
    libraryTracks.value = page.items
    libraryTotal.value = page.total
  } catch (err) {
    if (seq !== librarySeq) return
    libraryError.value = (err as Error).message || '读取音频库失败'
    libraryTracks.value = []
    libraryTotal.value = 0
  } finally {
    if (seq === librarySeq) libraryLoading.value = false
  }
}

function minimizeWindow(): void {
  window.lyra.win.minimize()
}

function toggleMaximizeWindow(): void {
  window.lyra.win.toggleMaximize()
}

function closeWindow(): void {
  window.lyra.win.close()
}

async function toggleFullscreen(): Promise<void> {
  try {
    fullscreen.value = await window.lyra.win.setFullscreen(!fullscreen.value)
  } catch {
    ui.toast('切换全屏失败', 'error')
  }
}

async function leaveNormal(): Promise<void> {
  if (leaving.value) return
  leaving.value = true
  try {
    await education.confirmLeaveToNormal()
  } finally {
    leaving.value = false
  }
}

async function openSettings(): Promise<void> {
  education.leaveToNormal()
  try {
    await router.push({ name: 'settings', query: { tab: 'education' } })
  } catch {
    /* 路由切换失败时仍已切回普通界面，用户可手动进入设置 */
  }
}

watch(search, () => {
  if (listTab.value !== 'library') return
  window.clearTimeout(searchTimer)
  searchTimer = window.setTimeout(() => {
    searchTimer = undefined
    void loadLibraryTracks()
  }, 260)
})

watch(listTab, (tab) => {
  if (tab === 'library') void loadLibraryTracks()
})

watch(
  () => library.scan.active,
  (active) => {
    if (!active && listTab.value === 'library') void loadLibraryTracks()
  }
)

onMounted(async () => {
  clockTimer = window.setInterval(() => {
    now.value = new Date()
  }, 1000)
  try {
    fullscreen.value = await window.lyra.win.isFullscreen()
  } catch {
    fullscreen.value = false
  }
  await loadLibraryTracks()
})

onBeforeUnmount(() => {
  if (clockTimer !== undefined) window.clearInterval(clockTimer)
  if (searchTimer !== undefined) window.clearTimeout(searchTimer)
})
</script>

<template>
  <div class="edu-shell" :class="{ 'edu-shell--native': props.nativeFrame }">
    <header class="edu-titlebar">
      <div class="edu-brand">
        <span class="edu-brand-mark"><i class="bi bi-book"></i></span>
        <span class="edu-brand-copy">
          <span class="edu-brand-title">音频播放</span>
          <span class="edu-brand-sub">Lyra 教室终端</span>
        </span>
      </div>
      <div class="edu-titlebar-spacer"></div>
      <div class="edu-clock" aria-label="当前时间">
        <span class="edu-clock-time">{{ clockText }}</span>
        <span class="edu-clock-date">{{ dateText }}</span>
      </div>
      <div class="edu-title-actions">
        <button
          class="edu-top-btn"
          :title="fullscreen ? '退出全屏' : '全屏显示'"
          @click="toggleFullscreen"
        >
          <i class="bi" :class="fullscreen ? 'bi-fullscreen-exit' : 'bi-fullscreen'"></i>
          <span>{{ fullscreen ? '退出全屏' : '全屏显示' }}</span>
        </button>
        <button class="edu-top-btn" title="回到 设置 → 教育模式" @click="openSettings">
          <i class="bi bi-gear"></i>
          <span>设置</span>
        </button>
        <button class="edu-top-btn" :disabled="leaving" title="本次临时回到普通界面" @click="leaveNormal">
          <i class="bi bi-window"></i>
          <span>普通界面</span>
        </button>
      </div>
      <div v-if="!props.nativeFrame" class="win-controls edu-win-controls">
        <button class="win-btn" title="最小化" @click="minimizeWindow">
          <i class="bi bi-dash-lg"></i>
        </button>
        <button class="win-btn" title="最大化 / 还原" @click="toggleMaximizeWindow">
          <i class="bi bi-square"></i>
        </button>
        <button class="win-btn win-btn--close" title="关闭" @click="closeWindow">
          <i class="bi bi-x-lg"></i>
        </button>
      </div>
    </header>

    <div class="edu-body">
      <main class="edu-main">
        <section class="edu-stage" aria-label="当前音频">
          <div class="edu-stage-head">
            <span class="edu-stage-chip"><i class="bi bi-speaker"></i> 当前音频</span>
            <span v-if="player.queue.length" class="edu-stage-count">
              第 {{ player.index >= 0 ? player.index + 1 : 1 }} / 共 {{ player.queue.length }} 首
            </span>
            <span v-else class="edu-stage-count">播放列表为空</span>
          </div>

          <div class="edu-now">
            <div class="edu-status-line">
              <span
                class="edu-status-dot"
                :class="{ 'is-playing': player.playing, 'is-error': Boolean(player.error) }"
              ></span>
              <span :class="{ 'edu-status-error': Boolean(player.error) }">{{ statusText }}</span>
            </div>
            <h1 class="edu-title" :title="player.current?.title">
              {{ player.current?.title || (player.queue.length ? '准备播放' : '未选择音频') }}
            </h1>
            <div v-if="player.current" class="edu-meta">
              <span class="edu-meta-item">{{ player.current.artist || '未知艺术家' }}</span>
              <span v-if="player.current.album" class="edu-meta-item edu-meta-item--muted">{{ player.current.album }}</span>
            </div>
            <div v-else class="edu-meta edu-meta--hint">
              从右侧「音频库」选择音频，点一下即可开始播放。
            </div>
          </div>

          <div class="edu-progress">
            <div class="edu-time-row">
              <span class="edu-progress-label"><i class="bi bi-hourglass-split"></i> 播放进度</span>
              <span class="edu-time">{{ clock(sliderValue) }} / {{ clock(player.durationMs) }}</span>
            </div>
            <input
              class="edu-slider"
              type="range"
              min="0"
              :max="duration"
              step="100"
              :value="sliderValue"
              :style="seekStyleValue"
              :disabled="!player.hasTrack"
              aria-label="播放进度"
              @input="onSeekInput"
              @change="onSeekCommit"
            />
          </div>

          <div class="edu-transport" role="group" aria-label="播放控制">
            <button
              class="edu-control"
              :disabled="!player.queue.length"
              title="上一首"
              @click="player.prev()"
            >
              <i class="bi bi-skip-start-fill"></i>
              <span>上一首</span>
            </button>
            <button
              class="edu-primary-btn"
              :disabled="!canPlay"
              :title="player.playing ? '暂停播放（空格）' : '开始播放（空格）'"
              @click="player.toggle()"
            >
              <i class="bi" :class="player.playing ? 'bi-pause-fill' : 'bi-play-fill'"></i>
              <span>{{ playLabel }}</span>
            </button>
            <button
              class="edu-control"
              :disabled="!player.queue.length"
              title="下一首"
              @click="player.next()"
            >
              <i class="bi bi-skip-end-fill"></i>
              <span>下一首</span>
            </button>
          </div>

          <div class="edu-volume-bar">
            <button
              class="edu-action-btn edu-action-btn--square"
              :title="settings.data.muted ? '取消静音' : '静音'"
              @click="player.toggleMute()"
            >
              <i class="bi" :class="settings.data.muted ? 'bi-volume-mute' : 'bi-volume-up'"></i>
            </button>
            <button class="edu-action-btn edu-action-btn--square" title="减小音量" @click="nudgeVolume(-0.05)">
              <i class="bi bi-volume-down"></i>
            </button>
            <input
              class="edu-slider edu-slider--volume"
              type="range"
              min="0"
              max="100"
              step="1"
              :value="volumePercent"
              :style="volumeStyleValue"
              aria-label="音量"
              @input="onVolume"
            />
            <button class="edu-action-btn edu-action-btn--square" title="增大音量" @click="nudgeVolume(0.05)">
              <i class="bi bi-volume-up"></i>
            </button>
            <span class="edu-volume-value">{{ volumePercent }}%</span>
          </div>
        </section>
      </main>

      <aside class="edu-aside" aria-label="音频列表">
        <div class="edu-aside-head">
          <div class="edu-aside-heading">
            <div class="edu-aside-title">音频列表</div>
            <div class="edu-aside-meta">
              {{ listTab === 'queue' ? `列表 ${player.queue.length} 首` : `${libraryTotal} 首音频` }}
            </div>
          </div>
          <div class="edu-tabs" role="tablist">
            <button
              class="edu-tab"
              :class="{ 'is-active': listTab === 'queue' }"
              role="tab"
              :aria-selected="listTab === 'queue'"
              @click="listTab = 'queue'"
            >
              <i class="bi bi-list-ol"></i> 播放列表
            </button>
            <button
              class="edu-tab"
              :class="{ 'is-active': listTab === 'library' }"
              role="tab"
              :aria-selected="listTab === 'library'"
              @click="listTab = 'library'"
            >
              <i class="bi bi-collection"></i> 音频库
            </button>
          </div>
        </div>

        <template v-if="listTab === 'queue'">
          <div v-if="!player.queue.length" class="edu-empty">
            <i class="bi bi-list-ol"></i>
            <p class="edu-empty-title">播放列表是空的</p>
            <p class="edu-empty-desc">从「音频库」选择音频，点一下直接播放，点「+」加入播放列表。</p>
            <button class="edu-empty-btn" type="button" @click="listTab = 'library'">
              <i class="bi bi-collection"></i> 选择音频
            </button>
          </div>
          <template v-else>
            <div class="edu-list">
              <div
                v-for="(track, index) in player.queue"
                :key="`${track.id}-${index}`"
                class="edu-track"
                :class="{ 'is-current': player.current?.id === track.id && player.index === index }"
                role="button"
                tabindex="0"
                :title="`播放：${track.title || '未命名'}`"
                @click="playQueue(index)"
                @keydown.enter.prevent="playQueue(index)"
                @keydown.space.prevent="playQueue(index)"
              >
                <span class="edu-track-index">
                  <i
                    v-if="player.playing && player.current?.id === track.id && player.index === index"
                    class="bi bi-volume-up-fill"
                  ></i>
                  <template v-else>{{ String(index + 1).padStart(2, '0') }}</template>
                </span>
                <span class="edu-track-copy">
                  <span class="edu-track-title">{{ track.title || '未命名' }}</span>
                  <span class="edu-track-sub">{{ track.artist || '未知艺术家' }} · {{ clock(track.durationMs) }}</span>
                </span>
                <button
                  class="edu-row-btn"
                  type="button"
                  title="从播放列表移除"
                  @click.stop="player.removeFromQueue(track.id, index)"
                >
                  <i class="bi bi-x-lg"></i>
                </button>
              </div>
            </div>
            <div class="edu-aside-foot">
              <span>点击音频直接播放</span>
              <button class="edu-foot-btn" type="button" @click="clearQueue">
                <i class="bi bi-trash3"></i> 清空列表
              </button>
            </div>
          </template>
        </template>

        <template v-else>
          <div class="edu-search-row">
            <div class="edu-search">
              <i class="bi bi-search"></i>
              <input
                v-model="search"
                type="text"
                placeholder="搜索标题、艺术家、专辑"
                aria-label="搜索音频库"
              />
            </div>
            <button class="edu-foot-btn" type="button" title="重新读取音频库" @click="loadLibraryTracks">
              <i class="bi bi-arrow-clockwise"></i>
            </button>
          </div>

          <div v-if="libraryError" class="edu-empty">
            <i class="bi bi-exclamation-triangle"></i>
            <p class="edu-empty-title">读取音频库失败</p>
            <p class="edu-empty-desc">{{ libraryError }}</p>
            <button class="edu-empty-btn" type="button" @click="loadLibraryTracks">重试</button>
          </div>
          <div v-else-if="libraryLoading && !libraryTracks.length" class="edu-empty">
            <i class="bi bi-arrow-repeat"></i>
            <p class="edu-empty-title">正在读取音频库…</p>
          </div>
          <div v-else-if="!library.hasFolders && !libraryLoading" class="edu-empty">
            <i class="bi bi-folder2-open"></i>
            <p class="edu-empty-title">还没有音频文件夹</p>
            <p class="edu-empty-desc">选择一个存放音频的文件夹，Lyra 会扫描入库；文件只读，不会改动。</p>
            <button class="edu-empty-btn" type="button" @click="library.addFolders()">
              <i class="bi bi-folder-plus"></i> 添加音频文件夹
            </button>
          </div>
          <div v-else-if="library.scan.active && !libraryTracks.length" class="edu-empty">
            <i class="bi bi-arrow-repeat"></i>
            <p class="edu-empty-title">正在扫描曲库</p>
            <p class="edu-empty-desc">{{ library.scan.message || '扫描完成后这里会自动刷新。' }}</p>
          </div>
          <div v-else-if="!libraryTracks.length" class="edu-empty">
            <i class="bi bi-music-note"></i>
            <p class="edu-empty-title">{{ search.trim() ? '没有匹配的音频' : '曲库还没有音频' }}</p>
            <p class="edu-empty-desc">
              {{ search.trim() ? '换个关键词，或清空搜索框。' : '添加音频文件夹并重新扫描。' }}
            </p>
            <button
              v-if="search.trim()"
              class="edu-empty-btn"
              type="button"
              @click="search = ''"
            >
              清空搜索
            </button>
            <button v-else class="edu-empty-btn" type="button" @click="library.rescan()">
              <i class="bi bi-arrow-clockwise"></i> 重新扫描
            </button>
          </div>
          <template v-else>
            <div class="edu-list">
              <div
                v-for="(track, index) in libraryTracks"
                :key="track.id"
                class="edu-track"
                :class="{ 'is-current': player.current?.id === track.id }"
                role="button"
                tabindex="0"
                :title="`播放：${track.title || '未命名'}`"
                @click="playFromLibrary(index)"
                @keydown.enter.prevent="playFromLibrary(index)"
                @keydown.space.prevent="playFromLibrary(index)"
              >
                <span class="edu-track-index">
                  <i
                    v-if="player.playing && player.current?.id === track.id"
                    class="bi bi-volume-up-fill"
                  ></i>
                  <template v-else>{{ String(index + 1).padStart(2, '0') }}</template>
                </span>
                <span class="edu-track-copy">
                  <span class="edu-track-title">{{ track.title || '未命名' }}</span>
                  <span class="edu-track-sub">{{ track.artist || '未知艺术家' }} · {{ clock(track.durationMs) }}</span>
                </span>
                <button
                  class="edu-row-btn edu-row-btn--add"
                  type="button"
                  title="加入播放列表"
                  @click.stop="enqueue(track)"
                >
                  <i class="bi bi-plus-lg"></i>
                </button>
              </div>
            </div>
            <div class="edu-aside-foot">
              <span>共 {{ libraryTotal }} 首{{ libraryTotal > libraryTracks.length ? ` · 显示前 ${libraryTracks.length} 首` : '' }}</span>
            </div>
          </template>
        </template>
      </aside>
    </div>
  </div>
</template>

<style scoped lang="scss">
/* 大屏终端独立配色：课本纸白 + 教学绿，与普通音乐播放器界面对比明显 */
.edu-shell {
  --bg: #f3f1e9;
  --bg-inset: #e9e5d8;
  --surface: #fffdf6;
  --surface-2: #f8f5ea;
  --surface-3: #eee9db;
  --border: #d9d3c3;
  --border-strong: #b8b19e;
  --text: #1b2a32;
  --text-secondary: #4f5f68;
  --text-disabled: #7d8b93;
  --primary: #1d6b57;
  --primary-hover: #175747;
  --primary-active: #114637;
  --primary-soft: #e2f0ea;
  --on-primary: #ffffff;
  --success: #177245;
  --warning: #8a5200;
  --danger: #b42318;
  --scroll-thumb: #c8c2b2;
  --scroll-thumb-hover: #aaa390;
  --radius-sm: 4px;
  --radius-md: 6px;
  --radius-lg: 8px;

  height: 100vh;
  width: 100%;
  max-width: 100vw;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
}

.edu-titlebar {
  height: 56px;
  width: 100%;
  min-width: 0;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding-left: 20px;
  overflow: hidden;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  -webkit-app-region: drag;
}

.edu-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 0 1 auto;
  min-width: 0;
}

.edu-brand-mark {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  background: var(--primary);
  color: #fff;
  font-size: 18px;
}

.edu-brand-copy {
  display: flex;
  flex-direction: column;
  line-height: 1.2;
  min-width: 0;
}

.edu-brand-title {
  font-size: 17px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: var(--text);
}

.edu-brand-sub {
  font-size: 11px;
  color: var(--text-secondary);
  letter-spacing: 0.04em;
}

.edu-titlebar-spacer {
  flex: 1;
  height: 100%;
}

.edu-clock {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding-right: 8px;
  font-variant-numeric: tabular-nums;
  flex: 0 0 auto;
}

.edu-clock-time {
  font-size: 24px;
  font-weight: 700;
  line-height: 1;
  color: var(--text);
}

.edu-clock-date {
  font-size: 13px;
  color: var(--text-secondary);
}

.edu-title-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  -webkit-app-region: no-drag;
}

.edu-title-actions button,
.edu-win-controls,
.edu-win-controls button {
  -webkit-app-region: no-drag;
}

.edu-top-btn {
  height: 40px;
  padding: 0 14px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font-size: 14px;
  cursor: pointer;
  white-space: nowrap;
}

.edu-top-btn:hover:not(:disabled) {
  background: var(--surface-2);
  border-color: var(--border-strong);
}

.edu-top-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.edu-win-controls {
  margin-left: -4px;
}

.edu-body {
  flex: 1;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(300px, 28vw, 360px);
}

.edu-main {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 20px 24px 24px;
  display: flex;
  flex-direction: column;
  background-color: var(--bg);
  background-image:
    linear-gradient(rgba(29, 107, 87, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(29, 107, 87, 0.045) 1px, transparent 1px);
  background-size: 32px 32px;
}

.edu-stage {
  flex: 1 0 auto;
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 20px;
  padding: 20px 28px 24px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-top: 4px solid var(--primary);
  border-radius: 8px;
}

.edu-stage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.edu-stage-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 4px;
  background: var(--primary-soft);
  color: var(--primary);
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.03em;
}

.edu-stage-count {
  font-size: 13px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.edu-now {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.edu-status-line {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  align-self: flex-start;
  font-size: 13px;
  color: var(--text-secondary);
}

.edu-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-disabled);
}

.edu-status-dot.is-playing {
  background: var(--success);
}

.edu-status-dot.is-error,
.edu-status-error {
  color: var(--danger);
  background: var(--danger);
}

.edu-status-line .edu-status-error {
  background: transparent;
}

.edu-title {
  margin: 0;
  font-size: clamp(28px, 3.4vw, 52px);
  line-height: 1.2;
  font-weight: 700;
  letter-spacing: 0.01em;
  color: var(--text);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.edu-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
  min-height: 24px;
  font-size: 17px;
  color: var(--text);
  line-height: 1.5;
}

.edu-meta-item {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 420px;
}

.edu-meta-item--muted {
  color: var(--text-secondary);
}

.edu-meta--hint {
  font-size: 15px;
  color: var(--text-secondary);
}

.edu-progress {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.edu-time-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.edu-progress-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--text-secondary);
}

.edu-time {
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
}

.edu-slider {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 10px;
  border-radius: 5px;
  border: none;
  background: var(--border);
  cursor: pointer;
}

.edu-slider:disabled {
  opacity: 0.45;
  cursor: default;
}

.edu-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--primary);
  border: 3px solid var(--surface);
  box-shadow: 0 0 0 1px var(--border-strong);
  cursor: pointer;
}

.edu-slider:hover::-webkit-slider-thumb {
  background: var(--primary-hover);
}

.edu-slider--volume {
  height: 8px;
  flex: 1;
  min-width: 80px;
}

.edu-slider--volume::-webkit-slider-thumb {
  width: 20px;
  height: 20px;
  background: var(--text);
}

.edu-transport {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 16px;
}

.edu-control {
  min-width: 104px;
  height: 72px;
  padding: 8px 14px;
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text);
  cursor: pointer;
}

.edu-control i {
  font-size: 22px;
}

.edu-control span {
  font-size: 13px;
  color: var(--text-secondary);
}

.edu-control:hover:not(:disabled) {
  background: var(--surface-3);
  border-color: var(--border-strong);
}

.edu-control:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/* 矩形大号主按钮：像大屏播放终端的实体控制键，而不是音乐播放器的圆形按钮 */
.edu-primary-btn {
  min-width: 220px;
  height: 72px;
  padding: 0 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  flex: 0 0 auto;
  border: none;
  border-radius: 8px;
  background: var(--primary);
  color: var(--on-primary);
  font-size: 20px;
  font-weight: 700;
  cursor: pointer;
}

.edu-primary-btn i {
  font-size: 30px;
}

.edu-primary-btn:hover:not(:disabled) {
  background: var(--primary-hover);
}

.edu-primary-btn:active:not(:disabled) {
  background: var(--primary-active);
}

.edu-primary-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.edu-volume-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}

.edu-action-btn {
  min-height: 44px;
  padding: 0 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-2);
  color: var(--text);
  font-size: 13px;
  cursor: pointer;
}

.edu-action-btn:hover:not(:disabled) {
  background: var(--surface-3);
  border-color: var(--border-strong);
}

.edu-action-btn--square {
  width: 44px;
  min-width: 44px;
  padding: 0;
}

.edu-volume-value {
  width: 48px;
  flex: 0 0 auto;
  text-align: right;
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}

.edu-aside {
  min-width: 0;
  max-width: 100%;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border-left: 1px solid var(--border);
}

.edu-aside-head {
  flex: 0 0 auto;
  padding: 16px 16px 12px;
  border-bottom: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.edu-aside-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.edu-aside-title {
  font-size: 18px;
  font-weight: 700;
  color: var(--text);
}

.edu-aside-meta {
  font-size: 12px;
  color: var(--text-secondary);
}

.edu-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 4px;
  background: var(--bg-inset);
  border-radius: 6px;
}

.edu-tab {
  height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 14px;
  cursor: pointer;
}

.edu-tab:hover {
  color: var(--text);
}

.edu-tab.is-active {
  background: var(--surface);
  color: var(--primary);
  font-weight: 700;
}

.edu-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.edu-track {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 60px;
  padding: 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  cursor: pointer;
}

.edu-track:hover {
  background: var(--surface-2);
}

.edu-track:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}

.edu-track.is-current {
  background: var(--primary-soft);
  border-color: var(--border);
}

.edu-track-index {
  width: 30px;
  height: 30px;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border-radius: 4px;
  background: var(--surface-2);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.edu-track.is-current .edu-track-index {
  background: var(--primary);
  color: #fff;
}

.edu-track-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.edu-track-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.edu-track.is-current .edu-track-title {
  color: var(--primary);
  font-weight: 700;
}

.edu-track-sub {
  font-size: 12px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.edu-row-btn {
  width: 44px;
  height: 44px;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.edu-row-btn:hover {
  background: var(--surface-3);
  color: var(--text);
}

.edu-row-btn--add {
  color: var(--primary);
  font-size: 16px;
}

.edu-search-row {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 12px 8px;
}

.edu-search {
  position: relative;
  flex: 1;
  min-width: 0;
}

.edu-search i {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--text-disabled);
  font-size: 13px;
}

.edu-search input {
  width: 100%;
  height: 44px;
  padding: 0 12px 0 32px;
  font-size: 14px;
  border-radius: 6px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--text);
}

.edu-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: var(--text-secondary);
}

.edu-empty > i {
  font-size: 36px;
  color: var(--text-disabled);
  margin-bottom: 4px;
}

.edu-empty-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--text);
}

.edu-empty-desc {
  margin: 0;
  max-width: 260px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.edu-empty-btn {
  margin-top: 8px;
  height: 44px;
  padding: 0 16px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--primary);
  border-radius: 6px;
  background: var(--primary);
  color: var(--on-primary);
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
}

.edu-empty-btn:hover {
  background: var(--primary-hover);
}

.edu-aside-foot {
  flex: 0 0 auto;
  min-height: 48px;
  padding: 8px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-secondary);
}

.edu-foot-btn {
  height: 36px;
  padding: 0 10px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-2);
  color: var(--text);
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}

.edu-foot-btn:hover {
  background: var(--surface-3);
  border-color: var(--border-strong);
}

@media (max-width: 1180px) {
  .edu-body {
    grid-template-columns: minmax(0, 1fr) 300px;
  }

  .edu-clock-date {
    display: none;
  }

  .edu-title-actions span {
    display: none;
  }

  .edu-top-btn {
    width: 40px;
    padding: 0;
    justify-content: center;
  }

  .edu-main {
    padding: 16px;
  }

  .edu-stage {
    padding: 16px;
  }

  .edu-primary-btn {
    min-width: 160px;
    padding: 0 18px;
    font-size: 18px;
  }

  .edu-control {
    min-width: 84px;
    height: 64px;
  }
}
</style>
