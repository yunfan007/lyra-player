<script setup lang="ts">

/**
 * Lyra · LibraryView
 *
 * 曲库主视图：全部曲目的虚拟表格、搜索、排序、多选与拖拽入队。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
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

/**
 * 音乐库主视图：搜索、排序、多选后的批量播放/入队/转码。
 * 搜索防抖 260ms，与曲库 store 的查询序号配合，快速输入时只保留最后一次结果。
 */

const library = useLibraryStore()
const player = usePlayerStore()
const settings = useSettingsStore()
const transcode = useTranscodeStore()
const router = useRouter()

const table = ref<{ scrollToTrack: (id: number) => void; selectAll: () => void } | null>(null)
const selected = ref<number[]>([])
const search = ref(library.filter.search)
let searchTimer: number | undefined
let offLocate: (() => void) | null = null
let offSelectAll: (() => void) | null = null

const heading = computed(() => (search.value ? `搜索：${search.value}` : '音乐库'))
const emptyBecauseScan = computed(() => library.scan.active)

async function reload(): Promise<void> {
  await library.load({ sortBy: settings.data.sortBy, sortDir: settings.data.sortDir })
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

function onContext(track: Track, x: number, y: number): void {
  openTrackMenu(track, x, y, {
    onRemove: () => void confirmRemoveFromLibrary(track, () => void reload())
  })
}

function onPlay(index: number): void {
  const track = library.tracks[index]
  if (track) void player.playTrackSmart(track, library.tracks)
}

function playSelected(): void {
  if (!selected.value.length) return
  const tracks = library.tracks.filter((t) => selected.value.includes(t.id))
  void player.playList(tracks, 0)
}

/**
 * 播放当前列表全部。
 * 没有搜索时就是整个曲库（最多 20000 首，与列表加载上限一致）；
 * 有搜索时只播放当前筛选结果，避免用户以为「播放全部」把搜索条件忽略了。
 */
function playAll(): void {
  if (!library.tracks.length) return
  void player.playList(library.tracks, 0)
}

function enqueueSelected(): void {
  const tracks = library.tracks.filter((t) => selected.value.includes(t.id))
  player.appendToQueue(tracks)
}

function transcodeSelected(): void {
  transcode.pending = [...selected.value]
  void router.push({ name: 'tools' })
}

watch(search, (value) => {
  window.clearTimeout(searchTimer)
  searchTimer = window.setTimeout(() => {
    searchTimer = undefined
    library.setFilter({ search: value, playlistId: 0 })
    void reload()
  }, 260)
})

onMounted(async () => {
  // 进音乐库就是看整个库，别带着别处遗留的歌单筛选
  if (library.filter.playlistId) library.setFilter({ playlistId: 0 })
  await reload()
  offLocate = onBus('locate-current', () => {
    if (player.current) table.value?.scrollToTrack(player.current.id)
  })
  offSelectAll = onBus('select-all', () => table.value?.selectAll())
})

onBeforeUnmount(() => {
  // 还没到防抖时间就切走了：把关键词先写进筛选，回来时搜索框和结果才对得上
  if (searchTimer !== undefined) {
    window.clearTimeout(searchTimer)
    library.setFilter({ search: search.value, playlistId: 0 })
  }
  offLocate?.()
  offSelectAll?.()
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">{{ heading }}</div>
      <div class="toolbar-meta toolbar-meta--flexible">共 {{ library.total }} 首</div>
      <div class="toolbar-spacer"></div>

      <template v-if="selected.length">
        <span class="toolbar-meta">已选 {{ selected.length }} 项</span>
        <button class="btn-lyra btn-lyra--sm" @click="playSelected">播放所选</button>
        <button class="btn-lyra btn-lyra--sm" @click="enqueueSelected">加入队列</button>
        <button class="btn-lyra btn-lyra--sm" @click="transcodeSelected">转码所选</button>
      </template>
      <button
        v-else-if="library.tracks.length"
        class="btn-lyra btn-lyra--sm"
        :title="library.filter.search ? '播放当前搜索结果全部' : '播放整个音乐库'"
        @click="playAll"
      >
        <i class="bi bi-play-fill"></i> 播放全部
      </button>

      <div class="search-box">
        <i class="bi bi-search"></i>
        <input v-model="search" type="text" placeholder="搜索标题、艺术家、专辑" aria-label="搜索" />
      </div>
      <button class="icon-btn" title="重新扫描" @click="library.rescan()">
        <i class="bi bi-arrow-clockwise"></i>
      </button>
      <button class="btn-lyra btn-lyra--sm" @click="library.addFolders()">
        <i class="bi bi-folder-plus"></i> 添加文件夹
      </button>
    </div>

    <div class="content">
      <EmptyState
        v-if="!library.hasFolders"
        glyph="bi bi-folder2-open"
        title="还没有音乐文件夹"
        description="选一个存放音频的文件夹，Lyra 会读取标签建库。文件只读，不会移动或改名。"
        action-label="添加音乐文件夹"
        @action="library.addFolders()"
      />
      <EmptyState
        v-else-if="library.error"
        glyph="bi bi-exclamation-triangle"
        title="读取曲库失败"
        :description="library.error"
        action-label="重试"
        @action="reload()"
      />
      <EmptyState
        v-else-if="emptyBecauseScan && !library.tracks.length"
        glyph="bi bi-arrow-repeat"
        title="正在扫描曲库"
        :description="library.scan.message || '首次入库需要一点时间，可以先去设置里看看。'"
      />
      <EmptyState
        v-else-if="!library.tracks.length && !library.loading"
        glyph="bi bi-music-note"
        :title="library.filter.search ? '没有匹配的曲目' : '这个库里还没有曲目'"
        :description="
          library.filter.search
            ? '换个关键词，或清空搜索框。'
            : '可能文件夹里没有受支持的音频，也可能是加密格式——Lyra 不解密加密文件。'
        "
        :action-label="library.filter.search ? '清空搜索' : '添加另一个文件夹'"
        @action="
          () => {
            if (library.filter.search) {
              search = ''
            } else {
              library.addFolders()
            }
          }
        "
      />
      <TrackTable
        v-else
        ref="table"
        :tracks="library.tracks"
        :current-id="player.current?.id"
        :playing="player.playing"
        :loading="library.loading"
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
