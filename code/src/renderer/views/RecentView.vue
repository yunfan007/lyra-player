<script setup lang="ts">

/**
 * Lyra · RecentView
 *
 * 最近播放视图：按最后播放时间倒序展示，限制最大条目数。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import type { Track, TrackSort } from '@shared/types'
import TrackTable from '../components/TrackTable.vue'
import EmptyState from '../components/EmptyState.vue'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useTranscodeStore } from '../stores/transcode'
import { confirmRemoveFromLibrary, openTrackMenu } from '../utils/menus'
import { onBus } from '../utils/bus'

const player = usePlayerStore()
const settings = useSettingsStore()
const transcode = useTranscodeStore()
const router = useRouter()

const table = ref<{ scrollToTrack: (id: number) => void; selectAll: () => void } | null>(null)
const tracks = ref<Track[]>([])
const loading = ref(false)
const error = ref('')
const selected = ref<number[]>([])
const sortBy = ref<TrackSort>('lastPlayedAt')
const sortDir = ref<'asc' | 'desc'>('desc')
let requestSeq = 0
let offLocate: (() => void) | null = null
let offSelectAll: (() => void) | null = null

const totalLabel = computed(() => `最近 ${tracks.value.length} 首`)

async function reload(): Promise<void> {
  const seq = ++requestSeq
  loading.value = true
  error.value = ''
  try {
    const page = await window.lyra.library.query({
      playedOnly: true,
      // 这一页有自己的排序：默认按最近播放，不跟曲库页共用设置
      sortBy: sortBy.value,
      sortDir: sortDir.value,
      limit: 300
    })
    if (seq !== requestSeq) return
    tracks.value = page.items
  } catch (err) {
    if (seq !== requestSeq) return
    tracks.value = []
    error.value = (err as Error).message || '读取播放记录失败'
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

function onSort(key: TrackSort): void {
  if (sortBy.value === key) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else {
    sortBy.value = key
    sortDir.value = key === 'title' || key === 'artist' || key === 'album' ? 'asc' : 'desc'
  }
  void reload()
}

function onPlay(index: number): void {
  const track = tracks.value[index]
  if (track) void player.playTrackSmart(track, tracks.value)
}

function playAll(): void {
  if (tracks.value.length) void player.playList(tracks.value, 0)
}

function enqueueSelected(): void {
  player.appendToQueue(tracks.value.filter((t) => selected.value.includes(t.id)))
}

function transcodeSelected(): void {
  transcode.pending = [...selected.value]
  void router.push({ name: 'tools' })
}

function onContext(track: Track, x: number, y: number): void {
  openTrackMenu(track, x, y, {
    onFavorite: () => void reload(),
    onRemove: () => void confirmRemoveFromLibrary(track, () => void reload())
  })
}

onMounted(async () => {
  await reload()
  offLocate = onBus('locate-current', () => {
    if (player.current) table.value?.scrollToTrack(player.current.id)
  })
  offSelectAll = onBus('select-all', () => table.value?.selectAll())
})

onBeforeUnmount(() => {
  offLocate?.()
  offSelectAll?.()
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">最近播放</div>
      <div class="toolbar-meta">{{ totalLabel }}</div>
      <div class="toolbar-spacer"></div>

      <template v-if="selected.length">
        <span class="toolbar-meta">已选 {{ selected.length }} 项</span>
        <button class="btn-lyra btn-lyra--sm" @click="enqueueSelected">加入队列</button>
        <button class="btn-lyra btn-lyra--sm" @click="transcodeSelected">转码所选</button>
      </template>

      <button class="btn-lyra btn-lyra--sm" :disabled="!tracks.length" @click="playAll">
        <i class="bi bi-play-fill"></i> 播放全部
      </button>
    </div>

    <div class="content">
      <EmptyState
        v-if="error"
        glyph="bi bi-exclamation-triangle"
        title="读取播放记录失败"
        :description="error"
        action-label="重试"
        @action="reload()"
      />
      <EmptyState
        v-else-if="!tracks.length && !loading"
        glyph="bi bi-clock-history"
        title="还没有播放记录"
        description="播放过的曲目会按最近一次的时间排在这里，这里最多显示最近 300 首。"
        action-label="去音乐库"
        @action="router.push({ name: 'library' })"
      />
      <TrackTable
        v-else
        ref="table"
        :tracks="tracks"
        :current-id="player.current?.id"
        :playing="player.playing"
        :loading="loading"
        :sort-by="sortBy"
        :sort-dir="sortDir"
        :columns="settings.data.columnWidths"
        @play="onPlay"
        @context="onContext"
        @select="selected = $event"
        @sort="onSort"
      />
    </div>
  </div>
</template>
