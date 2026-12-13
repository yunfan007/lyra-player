<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { Track, TrackSort } from '@shared/types'
import { coverUrl, formatDuration } from '@shared/media'
import TrackTable from '../components/TrackTable.vue'
import EmptyState from '../components/EmptyState.vue'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { confirmRemoveFromLibrary, openTrackMenu } from '../utils/menus'
import { sortTracks } from '../utils/sort'

/**
 * 专辑页：网格 → 专辑详情。
 * 专辑用「名称 + 专辑艺人」联合定位，避免不同艺人的同名专辑被并成一张；
 * 详情状态同步到 URL query，刷新/后退可恢复。
 */

const library = useLibraryStore()
const player = usePlayerStore()
const settings = useSettingsStore()
const route = useRoute()
const router = useRouter()

const activeAlbum = ref('')
const activeArtist = ref('')
const albumTracks = ref<Track[]>([])
const loading = ref(false)
const loadingAlbums = ref(false)
const error = ref('')
const sortBy = ref<TrackSort>('title')
const sortDir = ref<'asc' | 'desc'>('asc')
let requestSeq = 0

const albums = computed(() => library.albums)
// 同名专辑（各种「精选集」）按艺人分开，否则会合并成一张几十首的怪专辑
const current = computed(() =>
  albums.value.find((a) => a.name === activeAlbum.value && (a.albumArtist ?? '') === activeArtist.value)
)
const sortedTracks = computed(() => sortTracks(albumTracks.value, sortBy.value, sortDir.value))

async function refreshAlbums(): Promise<void> {
  loadingAlbums.value = true
  error.value = ''
  try {
    await library.loadAlbums()
  } catch (err) {
    error.value = (err as Error).message || '读取专辑列表失败'
  } finally {
    loadingAlbums.value = false
  }
}

async function openAlbum(name: string, artist = '', syncRoute = true): Promise<void> {
  const seq = ++requestSeq
  activeAlbum.value = name
  activeArtist.value = artist
  albumTracks.value = []
  loading.value = true
  error.value = ''
  if (syncRoute) {
    void router.replace({
      query: { ...route.query, album: name, artist: artist || undefined }
    })
  }
  try {
    const page = await window.lyra.library.query({
      album: name,
      albumArtist: artist,
      sortBy: 'title',
      sortDir: 'asc',
      limit: 5000
    })
    if (seq !== requestSeq) return
    albumTracks.value = page.items
  } catch (err) {
    if (seq === requestSeq) {
      albumTracks.value = []
      error.value = (err as Error).message || '读取专辑失败'
    }
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

/** 「播放整张」：换成这张专辑的队列，而不是往当前队列里再塞一首 */
async function playAll(): Promise<void> {
  if (!sortedTracks.value.length) return
  await player.playList(sortedTracks.value, 0)
}

/** 行内/双击：沿用全局的「加入队列并播放」语义 */
async function playOne(index = 0): Promise<void> {
  const track = sortedTracks.value[index]
  if (track) await player.playTrackSmart(track, sortedTracks.value)
}

function onSort(key: TrackSort): void {
  if (sortBy.value === key) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else {
    sortBy.value = key
    sortDir.value = key === 'title' || key === 'artist' || key === 'album' ? 'asc' : 'desc'
  }
}

function back(syncRoute = true): void {
  requestSeq += 1
  activeAlbum.value = ''
  activeArtist.value = ''
  albumTracks.value = []
  error.value = ''
  if (syncRoute) {
    void router.replace({ query: { ...route.query, album: undefined, artist: undefined } })
  }
}

function onContext(track: Track, x: number, y: number): void {
  openTrackMenu(track, x, y, {
    // 从曲库移除后留在当前专辑里刷新，而不是被踢回专辑网格
    onRemove: () => {
      const name = activeAlbum.value
      const artist = activeArtist.value
      void confirmRemoveFromLibrary(track, async () => {
        await refreshAlbums()
        const still = albums.value.some((a) => a.name === name && (a.albumArtist ?? '') === artist)
        if (!name || !still) back()
        else await openAlbum(name, artist)
      })
    }
  })
}

onMounted(() => {
  if (!library.albums.length) void refreshAlbums()
  // 从播放条点曲名进来时把专辑名/艺人带在 query 上
  const wanted = route.query.album
  const wantedArtist = route.query.artist
  if (typeof wanted === 'string' && wanted) {
    void openAlbum(wanted, typeof wantedArtist === 'string' ? wantedArtist : '', false)
  }
})

// 已经停在专辑页时，从播放条点了另一张专辑：跟着 query 走，而不是停在旧专辑
watch(
  () => [route.query.album, route.query.artist] as const,
  ([album, artist]) => {
    const name = typeof album === 'string' ? album : ''
    const who = typeof artist === 'string' ? artist : ''
    if (!name) {
      if (activeAlbum.value) back(false)
      return
    }
    if (name === activeAlbum.value && who === activeArtist.value) return
    void openAlbum(name, who, false)
  }
)
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <button v-if="activeAlbum" class="icon-btn" title="返回专辑列表" @click="back()">
        <i class="bi bi-arrow-left"></i>
      </button>
      <div v-if="activeAlbum" class="album-thumb" :class="{ 'is-empty': !current?.coverHash }">
        <img v-if="current?.coverHash" :src="coverUrl(current.coverHash)" alt="" />
        <i v-else class="bi bi-disc"></i>
      </div>
      <div class="toolbar-title">{{ activeAlbum || '专辑' }}</div>
      <div class="toolbar-meta">
        <template v-if="current">
          {{ current.albumArtist || '未知艺术家' }} · {{ current.trackCount }} 首 ·
          {{ formatDuration(current.durationMs) }}
        </template>
        <template v-else>{{ albums.length }} 张</template>
      </div>
      <div class="toolbar-spacer"></div>
      <button v-if="activeAlbum" class="btn-lyra btn-lyra--sm" :disabled="!albumTracks.length" @click="playAll">
        <i class="bi bi-play-fill"></i> 播放整张
      </button>
    </div>

    <div class="content">
      <template v-if="!activeAlbum">
        <div v-if="loadingAlbums" class="p-4">
          <div class="track-skeleton" aria-hidden="true">
            <div v-for="i in 6" :key="i" class="skeleton-row">
              <span class="skeleton-bar" style="width: 44px; height: 44px; border-radius: 8px"></span>
              <span class="skeleton-bar" :style="{ width: `${26 + ((i * 11) % 30)}%` }"></span>
            </div>
          </div>
        </div>
        <EmptyState
          v-else-if="error"
          glyph="bi bi-exclamation-triangle"
          title="读取专辑失败"
          :description="error"
          action-label="重试"
          @action="refreshAlbums()"
        />
        <EmptyState
          v-else-if="!albums.length"
          glyph="bi bi-disc"
          title="还没有专辑信息"
          description="专辑按音频标签里的「专辑」字段聚合。标签为空时会用所在文件夹名兜底。"
          action-label="去添加音乐"
          @action="library.addFolders()"
        />
        <div v-else class="album-grid">
          <button
            v-for="album in albums"
            :key="`${album.name}\u0000${album.albumArtist}`"
            class="album-card"
            @click="openAlbum(album.name, album.albumArtist)"
          >
            <div class="cover" :class="{ 'is-empty': !album.coverHash }">
              <img v-if="album.coverHash" :src="coverUrl(album.coverHash)" alt="" />
              <i v-else class="bi bi-disc" style="font-size: 26px"></i>
            </div>
            <div class="album-card-title" :title="album.name">{{ album.name }}</div>
            <div class="album-card-sub">{{ album.albumArtist || '未知艺术家' }}</div>
          </button>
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
          title="读取专辑失败"
          :description="error"
          action-label="重试"
          @action="openAlbum(activeAlbum, activeArtist)"
        />
        <EmptyState v-else glyph="bi bi-disc" title="这张专辑里没有曲目" />
      </template>
    </div>
  </div>
</template>
