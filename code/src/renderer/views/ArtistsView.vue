<script setup lang="ts">

/**
 * Lyra · ArtistsView
 *
 * 艺术家视图：按艺术家聚合曲目，展示头像/首字母、专辑与歌曲入口。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, onMounted, ref } from 'vue'
import type { Track, TrackSort } from '@shared/types'
import { coverUrl } from '@shared/media'
import TrackTable from '../components/TrackTable.vue'
import EmptyState from '../components/EmptyState.vue'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { confirmRemoveFromLibrary, openTrackMenu } from '../utils/menus'
import { sortTracks } from '../utils/sort'

const library = useLibraryStore()
const player = usePlayerStore()
const settings = useSettingsStore()

const activeArtist = ref('')
const tracks = ref<Track[]>([])
const loading = ref(false)
const loadingArtists = ref(false)
const error = ref('')
const sortBy = ref<TrackSort>('album')
const sortDir = ref<'asc' | 'desc'>('asc')
let requestSeq = 0

const artists = computed(() => library.artists)
const sortedTracks = computed(() => sortTracks(tracks.value, sortBy.value, sortDir.value))

async function refreshArtists(): Promise<void> {
  loadingArtists.value = true
  error.value = ''
  try {
    await library.loadArtists()
  } catch (err) {
    error.value = (err as Error).message || '读取艺术家列表失败'
  } finally {
    loadingArtists.value = false
  }
}

/**
 * 艺术家详情：进入时按名字查全部曲目（最多 5000 首）。
 * `requestSeq` 防止连续点不同艺术家时旧列表回填到当前页面。
 */
async function openArtist(name: string): Promise<void> {
  const seq = ++requestSeq
  activeArtist.value = name
  tracks.value = []
  loading.value = true
  error.value = ''
  try {
    const page = await window.lyra.library.query({ artist: name, sortBy: 'album', sortDir: 'asc', limit: 5000 })
    if (seq !== requestSeq) return
    tracks.value = page.items
  } catch (err) {
    if (seq === requestSeq) {
      tracks.value = []
      error.value = (err as Error).message || '读取艺术家曲目失败'
    }
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

function back(): void {
  requestSeq += 1
  activeArtist.value = ''
  tracks.value = []
  error.value = ''
}

async function playOne(index: number): Promise<void> {
  const track = sortedTracks.value[index]
  if (track) await player.playTrackSmart(track, sortedTracks.value)
}

async function playAll(): Promise<void> {
  if (!sortedTracks.value.length) return
  await player.playList(sortedTracks.value, 0)
}

function onSort(key: TrackSort): void {
  if (sortBy.value === key) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else {
    sortBy.value = key
    sortDir.value = key === 'title' || key === 'artist' || key === 'album' ? 'asc' : 'desc'
  }
}

function onContext(track: Track, x: number, y: number): void {
  openTrackMenu(track, x, y, {
    // 移除后留在当前艺术家页刷新；该艺术家已无曲目时才退回列表
    onRemove: () => {
      const name = activeArtist.value
      void confirmRemoveFromLibrary(track, async () => {
        await refreshArtists()
        if (!name || !artists.value.some((a) => a.name === name)) back()
        else await openArtist(name)
      })
    }
  })
}

onMounted(() => {
  if (!library.artists.length) void refreshArtists()
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <button v-if="activeArtist" class="icon-btn" title="返回艺术家列表" @click="back">
        <i class="bi bi-arrow-left"></i>
      </button>
      <div class="toolbar-title">{{ activeArtist || '艺术家' }}</div>
      <div class="toolbar-meta">{{ activeArtist ? `${tracks.length} 首` : `${artists.length} 位` }}</div>
      <div class="toolbar-spacer"></div>
      <button v-if="activeArtist" class="btn-lyra btn-lyra--sm" :disabled="!tracks.length" @click="playAll">
        <i class="bi bi-play-fill"></i> 全部播放
      </button>
    </div>

    <div class="content">
      <template v-if="!activeArtist">
        <div v-if="loadingArtists" class="p-4">
          <div class="track-skeleton" aria-hidden="true">
            <div v-for="i in 8" :key="i" class="skeleton-row">
              <span class="skeleton-bar" style="width: 24px; height: 24px; border-radius: 6px"></span>
              <span class="skeleton-bar" :style="{ width: `${22 + ((i * 13) % 36)}%` }"></span>
            </div>
          </div>
        </div>
        <EmptyState
          v-else-if="error"
          glyph="bi bi-exclamation-triangle"
          title="读取艺术家失败"
          :description="error"
          action-label="重试"
          @action="refreshArtists()"
        />
        <EmptyState
          v-else-if="!artists.length"
          glyph="bi bi-person"
          title="还没有艺术家信息"
          description="艺术家按标签里的「艺术家 / 专辑艺术家」聚合。"
          action-label="去添加音乐"
          @action="library.addFolders()"
        />
        <div v-else class="content-pad">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width: 44px"></th>
                <th>艺术家</th>
                <th style="width: 96px" class="num">专辑</th>
                <th style="width: 96px" class="num">曲目</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="artist in artists"
                :key="artist.name"
                tabindex="0"
                @click="openArtist(artist.name)"
                @keydown.enter.prevent="openArtist(artist.name)"
                @keydown.space.prevent="openArtist(artist.name)"
              >
                <td>
                  <div class="cover" :class="{ 'is-empty': !artist.coverHash }" style="width: 24px; height: 24px">
                    <img v-if="artist.coverHash" :src="coverUrl(artist.coverHash)" alt="" />
                    <i v-else class="bi bi-person" style="font-size: 11px"></i>
                  </div>
                </td>
                <td>{{ artist.name }}</td>
                <td class="num">{{ artist.albumCount }}</td>
                <td class="num">{{ artist.trackCount }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <template v-else>
        <TrackTable
          v-if="loading || sortedTracks.length"
          :tracks="sortedTracks"
          :loading="loading"
          :current-id="player.current?.id"
          :playing="player.playing"
          :sort-by="sortBy"
          :sort-dir="sortDir"
          :columns="settings.data.columnWidths"
          @play="playOne"
          @sort="onSort"
          @context="onContext"
        />
        <EmptyState
          v-else-if="error"
          glyph="bi bi-exclamation-triangle"
          title="读取艺术家曲目失败"
          :description="error"
          action-label="重试"
          @action="openArtist(activeArtist)"
        />
        <EmptyState v-else glyph="bi bi-person" title="这位艺术家名下没有曲目" />
      </template>
    </div>
  </div>
</template>
