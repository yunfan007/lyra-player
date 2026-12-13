<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { Track } from '@shared/types'
import TrackTable from '../components/TrackTable.vue'
import EmptyState from '../components/EmptyState.vue'
import { usePlaylistStore } from '../stores/playlist'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useUiStore } from '../stores/ui'
import { openTrackMenu } from '../utils/menus'

/**
 * 歌单页：列表 / 详情两种形态共用一个路由。
 * 详情 id 存在 query 里，刷新或前进后退都能回到同一张歌单；
 * `requestSeq` 保证快速切换歌单时旧响应不会污染当前详情。
 */

const route = useRoute()
const router = useRouter()
const playlists = usePlaylistStore()
const player = usePlayerStore()
const settings = useSettingsStore()
const ui = useUiStore()

const activeId = ref(0)
const tracks = ref<Track[]>([])
const loading = ref(false)
const error = ref('')
let requestSeq = 0

const active = computed(() => playlists.playlists.find((p) => p.id === activeId.value))
/** URL 里留着一个已经删掉的歌单 id：不要把「不存在」说成「空歌单」 */
const missing = computed(
  () => activeId.value > 0 && !loading.value && playlists.playlists.length > 0 && !active.value
)

async function loadActive(id: number): Promise<void> {
  if (!id || !Number.isFinite(id)) return
  const seq = ++requestSeq
  loading.value = true
  error.value = ''
  tracks.value = []
  try {
    activeId.value = id
    const items = await playlists.loadItems(id)
    if (seq !== requestSeq) return
    tracks.value = items
  } catch (err) {
    if (seq === requestSeq) {
      tracks.value = []
      error.value = (err as Error).message || '读取歌单失败'
    }
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

/** 打开歌单：立刻加载，同时把 id 写进 URL，刷新/后退还能回到这张 */
function openPlaylist(id: number): void {
  if (id === activeId.value) return
  void router.replace({ name: 'playlists', query: { id: String(id) } })
  void loadActive(id)
}

function back(): void {
  requestSeq += 1
  activeId.value = 0
  tracks.value = []
  error.value = ''
  void router.replace({ name: 'playlists' })
}

async function createPlaylist(): Promise<void> {
  const name = await ui.ask('新建歌单', '未命名歌单', '歌单只记录引用，不会复制或移动文件。')
  if (name) await playlists.create(name)
}

async function renamePlaylist(): Promise<void> {
  if (!active.value) return
  const current = active.value.name
  const name = await ui.ask('重命名歌单', current)
  if (name && name !== current) await playlists.rename(activeId.value, name)
}

async function removePlaylist(): Promise<void> {
  if (!active.value) return
  const ok = await window.lyra.dialog.confirm({
    title: '删除歌单',
    message: `确认删除歌单「${active.value.name}」？`,
    detail: '只删除歌单与条目，不删除磁盘文件。',
    confirmLabel: '删除'
  })
  if (!ok) return
  await playlists.remove(activeId.value)
  back()
}

async function importM3u(): Promise<void> {
  const res = await playlists.import()
  ui.flash(res.message, res.ok ? 'normal' : 'warn')
  // 导入成功就直接打开新歌单：少一次「它到底建在哪」的寻找
  if (res.ok && res.id) openPlaylist(res.id)
}

function playOne(index: number): void {
  const track = tracks.value[index]
  if (track) void player.playTrackSmart(track, tracks.value)
}

/** 顶部「播放」：把整个歌单换成队列 */
function playAll(): void {
  if (tracks.value.length) void player.playList(tracks.value, 0)
}

function onContext(track: Track, x: number, y: number): void {
  openTrackMenu(track, x, y, {
    removeLabel: '从歌单移除',
    onRemove: async () => {
      await playlists.removeItem(activeId.value, track.id)
      await loadActive(activeId.value)
    }
  })
}

async function onReorder(ordered: number[]): Promise<void> {
  await playlists.reorder(activeId.value, ordered)
  await loadActive(activeId.value)
}

watch(
  () => route.query.id,
  (value) => {
    const id = typeof value === 'string' ? Number(value) : 0
    if (Number.isFinite(id) && id > 0) {
      if (id !== activeId.value) void loadActive(id)
    } else if (activeId.value) {
      requestSeq += 1
      activeId.value = 0
      tracks.value = []
    }
  },
  { immediate: true }
)

onMounted(() => {
  if (!playlists.playlists.length) void playlists.load()
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <button v-if="activeId" class="icon-btn" title="返回歌单列表" @click="back">
        <i class="bi bi-arrow-left"></i>
      </button>
      <div class="toolbar-title">{{ active?.name ?? '歌单' }}</div>
      <div class="toolbar-meta">{{ activeId ? `${tracks.length} 首` : `${playlists.playlists.length} 个` }}</div>
      <div class="toolbar-spacer"></div>

      <template v-if="activeId">
        <button class="btn-lyra btn-lyra--sm" :disabled="!tracks.length" @click="playAll">
          <i class="bi bi-play-fill"></i> 播放
        </button>
        <button class="btn-lyra btn-lyra--sm" @click="renamePlaylist">重命名</button>
        <button class="btn-lyra btn-lyra--sm btn-lyra--danger" @click="removePlaylist">删除</button>
      </template>
      <template v-else>
        <button class="btn-lyra btn-lyra--sm" @click="importM3u">
          <i class="bi bi-file-earmark-text"></i> 导入 m3u
        </button>
        <button class="btn-lyra btn-lyra--sm btn-lyra--primary" @click="createPlaylist">
          <i class="bi bi-plus-lg"></i> 新建歌单
        </button>
      </template>
    </div>

    <div class="content">
      <template v-if="!activeId">
        <EmptyState
          v-if="!playlists.playlists.length"
          glyph="bi bi-music-note-list"
          title="还没有歌单"
          description="歌单是纯索引，不复制文件。也可以导入现有 m3u 播放列表。"
          action-label="新建歌单"
          secondary-label="导入 m3u"
          @action="createPlaylist"
          @secondary="importM3u"
        />
        <div v-else class="content-pad">
          <table class="data-table">
            <thead>
              <tr>
                <th>名称</th>
                <th style="width: 96px" class="num">曲目</th>
                <th style="width: 160px">创建时间</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="playlist in playlists.playlists"
                :key="playlist.id"
                tabindex="0"
                @click="openPlaylist(playlist.id)"
                @keydown.enter.prevent="openPlaylist(playlist.id)"
                @keydown.space.prevent="openPlaylist(playlist.id)"
              >
                <td>{{ playlist.name }}</td>
                <td class="num">{{ playlist.trackCount }}</td>
                <td style="color: var(--text-secondary)">
                  {{ new Date(playlist.createdAt).toLocaleDateString('zh-CN') }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <template v-else>
        <TrackTable
          v-if="loading || tracks.length"
          :tracks="tracks"
          :loading="loading"
          reorderable
          :sortable="false"
          :current-id="player.current?.id"
          :playing="player.playing"
          :sort-by="settings.data.sortBy"
          :sort-dir="settings.data.sortDir"
          :columns="settings.data.columnWidths"
          @play="playOne"
          @context="onContext"
          @reorder="onReorder"
        />
        <EmptyState
          v-else-if="missing"
          glyph="bi bi-question-circle"
          title="歌单不存在"
          description="它可能已经被删除，或者链接里的编号不对。"
          action-label="返回歌单列表"
          @action="back"
        />
        <EmptyState
          v-else-if="error"
          glyph="bi bi-exclamation-triangle"
          title="读取歌单失败"
          :description="error"
          action-label="重试"
          @action="loadActive(activeId)"
        />
        <EmptyState
          v-else
          glyph="bi bi-music-note-list"
          title="这个歌单还是空的"
          description="在音乐库里选中若干曲目，右键「加入歌单」，或直接把曲目拖到侧栏的歌单上。"
          action-label="去音乐库"
          @action="router.push({ name: 'library' })"
        />
      </template>
    </div>
  </div>
</template>
