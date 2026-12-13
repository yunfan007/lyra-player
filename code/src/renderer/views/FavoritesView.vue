<script setup lang="ts">

/**
 * Lyra · FavoritesView
 *
 * 收藏视图：收藏曲目的表格、播放/入队/取消收藏与批量操作。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import type { Track, TrackSort } from '@shared/types'
import TrackTable from '../components/TrackTable.vue'
import EmptyState from '../components/EmptyState.vue'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useTranscodeStore } from '../stores/transcode'
import { confirmRemoveFromLibrary, openTrackMenu } from '../utils/menus'
import { onBus } from '../utils/bus'

const library = useLibraryStore()
const player = usePlayerStore()
const settings = useSettingsStore()
const transcode = useTranscodeStore()
const router = useRouter()

const table = ref<{ scrollToTrack: (id: number) => void; selectAll: () => void } | null>(null)
const tracks = ref<Track[]>([])
const loading = ref(false)
const error = ref('')
const selected = ref<number[]>([])
let requestSeq = 0
let offLocate: (() => void) | null = null
let offSelectAll: (() => void) | null = null

const totalLabel = computed(() => `共 ${tracks.value.length} 首`)

/** 永远按当前全局排序重新查库；收藏页不保留自己的排序副本，避免与其它页不一致。 */
async function reload(): Promise<void> {
  const seq = ++requestSeq
  loading.value = true
  error.value = ''
  try {
    const page = await window.lyra.library.query({
      favoriteOnly: true,
      sortBy: settings.data.sortBy,
      sortDir: settings.data.sortDir,
      limit: 20000
    })
    if (seq !== requestSeq) return
    tracks.value = page.items
  } catch (err) {
    if (seq !== requestSeq) return
    tracks.value = []
    error.value = (err as Error).message || '读取收藏失败'
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

function onSort(key: TrackSort): void {
  const dir: 'asc' | 'desc' =
    settings.data.sortBy === key
      ? settings.data.sortDir === 'asc'
        ? 'desc'
        : 'asc'
      : key === 'title' || key === 'artist' || key === 'album'
        ? 'asc'
        : 'desc'
  void settings.update({ sortBy: key, sortDir: dir })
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
  const picked = tracks.value.filter((t) => selected.value.includes(t.id))
  player.appendToQueue(picked)
}

function transcodeSelected(): void {
  transcode.pending = [...selected.value]
  void router.push({ name: 'tools' })
}

function onContext(track: Track, x: number, y: number): void {
  openTrackMenu(track, x, y, {
    onFavorite: () => void reload(),
    onRemove: () =>
      void confirmRemoveFromLibrary(track, () => {
        void reload()
        void library.refreshCounts()
      })
  })
}

onMounted(async () => {
  await reload()
  offLocate = onBus('locate-current', () => {
    if (player.current) table.value?.scrollToTrack(player.current.id)
  })
  offSelectAll = onBus('select-all', () => table.value?.selectAll())
  await library.refreshCounts()
})

onBeforeUnmount(() => {
  offLocate?.()
  offSelectAll?.()
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">收藏</div>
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
        title="读取收藏失败"
        :description="error"
        action-label="重试"
        @action="reload()"
      />
      <EmptyState
        v-else-if="!tracks.length && !loading"
        glyph="bi bi-heart"
        title="还没有收藏"
        description="在曲库里右键任意一首歌，选「收藏」，它就会出现在这里。收藏只记在本地数据库，不会改动文件。"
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
        :sort-by="settings.data.sortBy"
        :sort-dir="settings.data.sortDir"
        :columns="settings.data.columnWidths"
        @play="onPlay"
        @context="onContext"
        @select="selected = $event"
        @sort="onSort"
      />
    </div>
  </div>
</template>
