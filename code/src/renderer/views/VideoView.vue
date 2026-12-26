<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Track } from '@shared/types'
import { coverUrl, formatDuration } from '@shared/media'
import EmptyState from '../components/EmptyState.vue'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { openTrackMenu } from '../utils/menus'

/**
 * 视频页：列表 + 内嵌播放。
 * 视频元素由播放引擎统一接管（attachVideo），本页只负责列表、字幕与剧场模式；
 * 离开页面时必须解绑并释放字幕 Blob URL，否则切页后音频还在跑但画面已经没了。
 */

const library = useLibraryStore()
const player = usePlayerStore()

const videos = ref<Track[]>([])
const loading = ref(false)
const error = ref('')
const videoEl = ref<HTMLVideoElement | null>(null)
const theater = ref(false)
const subtitleUrl = ref('')
const subtitleName = ref('')
let loadSeq = 0
let subtitleSeq = 0

const currentIsVideo = computed(() => player.current?.kind === 'video')

async function loadVideos(): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  error.value = ''
  try {
    const page = await window.lyra.library.query({ kind: 'video', sortBy: 'title', sortDir: 'asc', limit: 20000 })
    if (seq !== loadSeq) return
    videos.value = page.items
  } catch (err) {
    if (seq !== loadSeq) return
    videos.value = []
    error.value = (err as Error).message || '读取视频列表失败'
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

function playVideo(index: number): void {
  const video = videos.value[index]
  if (video) void player.playTrackSmart(video, videos.value)
}

/** 行内按钮：当前这条是「暂停/继续」，别的才是换片 */
function playVideoButton(index: number): void {
  const video = videos.value[index]
  if (!video) return
  if (player.current?.id === video.id) void player.toggle()
  else playVideo(index)
}

function onContext(track: Track, event: MouseEvent): void {
  openTrackMenu(track, event.clientX, event.clientY)
}

function toggleTheater(): void {
  theater.value = !theater.value
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && theater.value) theater.value = false
}

watch(
  () => player.current?.id,
  async (id) => {
    const seq = ++subtitleSeq
    if (subtitleUrl.value) URL.revokeObjectURL(subtitleUrl.value)
    subtitleUrl.value = ''
    subtitleName.value = ''
    if (!id) return
    const track = player.current
    if (!track || track.kind !== 'video') return
    try {
      const res = await window.lyra.subtitle.read(id)
      // 切得快时，上一首的字幕可能后回来：只认当前这首
      if (seq !== subtitleSeq) return
      if (res.kind !== 'none' && res.text) {
        const blob = new Blob([res.text], { type: 'text/vtt' })
        subtitleUrl.value = URL.createObjectURL(blob)
        subtitleName.value = '同名字幕'
      }
    } catch {
      // 字幕读失败不影响视频本身
    }
  }
)

// <track> 是条件渲染的：插进 DOM 后要显式打开，否则有些容器只把它挂上却不显示
watch(subtitleUrl, async (url) => {
  if (!url) return
  await nextTick()
  const tracks = videoEl.value?.textTracks
  if (tracks?.[0]) tracks[0].mode = 'showing'
})

onMounted(async () => {
  player.attachVideo(videoEl.value)
  await loadVideos()
  window.addEventListener('keydown', onKey)
})

onBeforeUnmount(() => {
  subtitleSeq += 1
  window.removeEventListener('keydown', onKey)
  player.attachVideo(null)
  if (subtitleUrl.value) URL.revokeObjectURL(subtitleUrl.value)
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">视频</div>
      <div class="toolbar-meta">{{ videos.length }} 个 · 直放 mp4 / m4v / webm / ogv</div>
      <div class="toolbar-spacer"></div>
      <button class="btn-lyra btn-lyra--sm" :disabled="!currentIsVideo" @click="toggleTheater">
        <i class="bi bi-arrows-fullscreen"></i> 剧场模式
      </button>
      <button class="btn-lyra btn-lyra--sm" @click="loadVideos">
        <i class="bi bi-arrow-clockwise"></i> 刷新
      </button>
    </div>

    <div class="content d-flex flex-column" style="min-height: 0">
      <div :class="theater ? 'theater' : 'video-stage'" style="flex: none; height: 46%; min-height: 240px">
        <video ref="videoEl" playsinline :controls="false">
          <track v-if="subtitleUrl" kind="subtitles" srclang="zh" label="字幕" :src="subtitleUrl" default />
        </video>
        <div v-if="!currentIsVideo" class="position-absolute" style="color: #8b93a1; font-size: 13px">
          双击下面的任意视频开始播放
        </div>
        <div class="video-overlay" v-if="currentIsVideo">
          <button class="icon-btn" style="color: #fff" @click="player.toggle()">
            <i class="bi" :class="player.playing ? 'bi-pause-fill' : 'bi-play-fill'"></i>
          </button>
          <span style="font-size: 11px; font-variant-numeric: tabular-nums">
            {{ formatDuration(player.positionMs) }} / {{ formatDuration(player.durationMs) }}
          </span>
          <input
            class="slider"
            type="range"
            min="0"
            :max="Math.max(player.durationMs, 1)"
            step="200"
            :value="player.positionMs"
            @change="player.seek(Number(($event.target as HTMLInputElement).value))"
          />
          <span v-if="subtitleName" style="font-size: 11px">字幕：{{ subtitleName }}</span>
          <button class="icon-btn" style="color: #fff" @click="toggleTheater">
            <i class="bi" :class="theater ? 'bi-fullscreen-exit' : 'bi-fullscreen'"></i>
          </button>
        </div>
      </div>

      <div class="video-list" style="flex: 1; min-height: 0; overflow: auto; border-top: 1px solid var(--border)">
        <EmptyState
          v-if="error"
          glyph="bi bi-exclamation-triangle"
          title="读取视频失败"
          :description="error"
          action-label="重试"
          @action="loadVideos()"
        />
        <div v-else-if="loading && !videos.length" class="p-4">
          <div class="track-skeleton" aria-hidden="true">
            <div v-for="i in 7" :key="i" class="skeleton-row">
              <span class="skeleton-bar" style="width: 64px; height: 36px; border-radius: 4px"></span>
              <span class="skeleton-bar" :style="{ width: `${24 + ((i * 12) % 34)}%` }"></span>
            </div>
          </div>
        </div>
        <EmptyState
          v-else-if="!videos.length"
          glyph="bi bi-camera-video"
          title="库里还没有视频"
          description="扫描目录里加入 mp4 / m4v / webm / ogv 即可。mkv、avi、ts 目前不支持直放，可用转码转成 MP4。"
          action-label="添加文件夹"
          @action="library.addFolders()"
        />
        <table v-else class="data-table video-table">
          <thead>
            <tr>
              <th style="width: 44px">#</th>
              <th style="width: 76px"></th>
              <th style="width: 220px">标题</th>
              <th>路径</th>
              <th class="col-res num" style="width: 92px">分辨率</th>
              <th style="width: 64px" class="num">时长</th>
              <th class="col-container" style="width: 72px">容器</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(video, index) in videos"
              :key="video.id"
              class="video-row"
              tabindex="0"
              :class="{ 'is-selected': player.current?.id === video.id }"
              @dblclick="playVideo(index)"
              @keydown.enter.prevent="playVideo(index)"
              @contextmenu.prevent="onContext(video, $event)"
            >
              <td class="num video-index-cell">
                <span class="video-index">{{ index + 1 }}</span>
                <button
                  type="button"
                  class="row-play"
                  :aria-label="player.current?.id === video.id && player.playing ? '暂停' : '播放'"
                  :title="player.current?.id === video.id && player.playing ? '暂停' : '播放'"
                  @click.stop="playVideoButton(index)"
                >
                  <i class="bi" :class="player.current?.id === video.id && player.playing ? 'bi-pause-fill' : 'bi-play-fill'"></i>
                </button>
              </td>
              <td>
                <div class="video-thumb">
                  <img v-if="video.posterHash" :src="coverUrl(video.posterHash)" alt="" loading="lazy" />
                  <i v-else class="bi bi-film"></i>
                </div>
              </td>
              <td>{{ video.title }}</td>
              <td style="color: var(--text-secondary)" :title="video.path">{{ video.path }}</td>
              <td class="col-res num">{{ video.width && video.height ? `${video.width}×${video.height}` : '—' }}</td>
              <td class="num">{{ formatDuration(video.durationMs) }}</td>
              <td class="col-container">
                <span
                  class="badge-flat"
                  :class="{
                    'badge-flat--warn': ['MKV', 'AVI', 'TS', 'FLV'].includes(video.codec.toUpperCase())
                  }"
                >
                  {{ video.codec || '—' }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.video-thumb {
  width: 64px;
  height: 36px;
  border-radius: 3px;
  overflow: hidden;
  background: var(--surface-2);
  border: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-disabled);
  font-size: 14px;
}
.video-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.video-row {
  cursor: default;
}
.video-index-cell {
  justify-content: flex-start;
}
.video-row .row-play {
  display: none;
}
.video-row:hover .video-index,
.video-row:focus-visible .video-index {
  display: none;
}
.video-row:hover .row-play,
.video-row:focus-visible .row-play,
.video-row .row-play:focus-visible {
  display: inline-flex;
}
.video-row:focus-visible {
  outline: 1px solid var(--primary);
  outline-offset: -1px;
}
</style>

