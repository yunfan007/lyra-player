<script setup lang="ts">

/**
 * Lyra · FolderView
 *
 * 文件夹视图：按扫描目录树浏览曲目，支持目录展开与当前目录播放。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, onMounted, ref } from 'vue'
import type { Track, TrackSort } from '@shared/types'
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

const activeFolder = ref('')
const tracks = ref<Track[]>([])
const loading = ref(false)
const opened = ref(false)
const error = ref('')
const sortBy = ref<TrackSort>('title')
const sortDir = ref<'asc' | 'desc'>('asc')
const requestSeq = ref(0)

const sortedTracks = computed(() => sortTracks(tracks.value, sortBy.value, sortDir.value))

async function openFolder(path: string): Promise<void> {
  const seq = ++requestSeq.value
  activeFolder.value = path
  opened.value = true
  loading.value = true
  error.value = ''
  try {
    const page = await window.lyra.library.query({ folder: path, sortBy: 'title', sortDir: 'asc', limit: 20000 })
    // 连点多个目录时，只认最后一次
    if (seq !== requestSeq.value) return
    tracks.value = page.items
  } catch (err) {
    if (seq !== requestSeq.value) return
    tracks.value = []
    error.value = (err as Error).message || '读取目录失败'
  } finally {
    if (seq === requestSeq.value) loading.value = false
  }
}

function onSort(key: TrackSort): void {
  if (sortBy.value === key) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else {
    sortBy.value = key
    sortDir.value = key === 'title' || key === 'artist' || key === 'album' ? 'asc' : 'desc'
  }
}

function play(index: number): void {
  const track = sortedTracks.value[index]
  if (track) void player.playTrackSmart(track, sortedTracks.value)
}

function onContext(track: Track, x: number, y: number): void {
  openTrackMenu(track, x, y, {
    // 移除后重新拉一遍该目录的曲目，避免行还留在表里
    onRemove: () => {
      const folder = activeFolder.value
      void confirmRemoveFromLibrary(track, async () => {
        if (folder) await openFolder(folder)
      })
    }
  })
}

async function removeScanFolder(path: string): Promise<void> {
  const ok = await window.lyra.dialog.confirm({
    title: '移除扫描目录',
    message: '把这个目录从扫描列表里移除？',
    detail: '不会删除磁盘文件；已入库的曲目会留在曲库里，需要的话可在音乐库中选中移除。',
    confirmLabel: '移除'
  })
  if (ok) {
    await library.removeFolder(path)
    if (activeFolder.value === path) {
      requestSeq.value += 1
      activeFolder.value = ''
      tracks.value = []
      opened.value = false
      loading.value = false
    }
  }
}

onMounted(async () => {
  await library.loadTree()
  if (library.folders.length === 0) await library.bootstrap()
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">文件夹</div>
      <div class="toolbar-meta">{{ library.folders.length }} 个扫描目录</div>
      <div class="toolbar-spacer"></div>
      <button class="btn-lyra btn-lyra--sm" @click="library.addFolders()">
        <i class="bi bi-folder-plus"></i> 添加目录
      </button>
      <button class="btn-lyra btn-lyra--sm" @click="library.rescan()">
        <i class="bi bi-arrow-clockwise"></i> 重新扫描
      </button>
    </div>

    <div class="d-flex flex-grow-1" style="min-height: 0">
      <div class="folder-aside">
        <div class="nav-section-title">扫描目录</div>
        <div v-if="!library.folders.length" class="px-2" style="font-size: 12px; color: var(--text-disabled)">
          还没有目录
        </div>
        <div
          v-for="folder in library.folders"
          :key="folder.path"
          class="nav-item"
          :class="{ 'is-active': activeFolder === folder.path }"
          @click="openFolder(folder.path)"
          @contextmenu.prevent="removeScanFolder(folder.path)"
        >
          <i class="bi bi-folder"></i>
          <span class="flex-grow-1 text-truncate" :title="folder.path">{{ folder.path }}</span>
        </div>

        <div class="nav-section-title">已入库子目录</div>
        <div
          v-for="node in library.tree"
          :key="node.path"
          class="nav-item"
          :class="{ 'is-active': activeFolder === node.path }"
          @click="openFolder(node.path)"
        >
          <i class="bi bi-folder2"></i>
          <span class="flex-grow-1 text-truncate" :title="node.path">{{ node.name }}</span>
          <span class="count">{{ node.count }}</span>
        </div>
      </div>

      <div class="flex-grow-1 d-flex flex-column" style="min-width: 0">
        <TrackTable
          v-if="opened"
          :tracks="sortedTracks"
          :loading="loading"
          :current-id="player.current?.id"
          :playing="player.playing"
          :sort-by="sortBy"
          :sort-dir="sortDir"
          :columns="settings.data.columnWidths"
          @sort="onSort"
          @play="play"
          @context="onContext"
        >
          <template #empty>
            <div class="empty-inline">
              <i class="bi" :class="error ? 'bi-exclamation-circle' : 'bi-folder2-open'"></i>
              <p>{{ error || '这个目录里没有已入库的曲目。' }}</p>
              <p v-if="!error" class="empty-inline-hint">可能是还没扫描，或文件格式不在支持列表里。</p>
            </div>
          </template>
        </TrackTable>
        <EmptyState
          v-else
          glyph="bi bi-folder2-open"
          title="选择一个目录"
          description="左侧列出扫描目录和已入库的子目录；点一下就能看到里面的曲目。"
        />
      </div>
    </div>
  </div>
</template>
