<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Track, TrackSort } from '@shared/types'
import TrackTable from '../components/TrackTable.vue'
import EmptyState from '../components/EmptyState.vue'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { confirmRemoveFromLibrary, openTrackMenu } from '../utils/menus'
import { sortTracks } from '../utils/sort'

/**
 * 搜索页：输入防抖 220ms 后查库，结果再在本地排序。
 * 搜索历史只存关键词（最多 8 条）在 localStorage，不上传、不记录点击。
 */

const player = usePlayerStore()
const settings = useSettingsStore()

const keyword = ref('')
const results = ref<Track[]>([])
const loading = ref(false)
const error = ref('')
const searched = ref(false)
const sortBy = ref<TrackSort>('title')
const sortDir = ref<'asc' | 'desc'>('asc')
let timer: number | undefined
let requestSeq = 0

const sortedResults = computed(() => sortTracks(results.value, sortBy.value, sortDir.value))

const HISTORY_KEY = 'lyra.searchHistory'
const HISTORY_MAX = 8
const history = ref<string[]>(readHistory())

function readHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const list: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(list)) return []
    return list.filter((item): item is string => typeof item === 'string').slice(0, HISTORY_MAX)
  } catch {
    return []
  }
}

/** 只记关键词，不记时间也不记点了什么——搜索历史也该是本地的 */
function remember(word: string): void {
  const q = word.trim()
  if (!q) return
  history.value = [q, ...history.value.filter((item) => item !== q)].slice(0, HISTORY_MAX)
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history.value))
  } catch {
    /* 写不进去（受限存储）就当没记过，不影响搜索 */
  }
}

function pick(word: string): void {
  keyword.value = word
  remember(word)
  void run()
}

function clearHistory(): void {
  history.value = []
  try {
    localStorage.removeItem(HISTORY_KEY)
  } catch {
    /* 同上 */
  }
}

async function run(): Promise<void> {
  const q = keyword.value.trim()
  const seq = ++requestSeq
  if (!q) {
    results.value = []
    searched.value = false
    loading.value = false
    error.value = ''
    return
  }
  loading.value = true
  searched.value = true
  error.value = ''
  try {
    const page = await window.lyra.library.query({
      search: q,
      sortBy: 'title',
      sortDir: 'asc',
      limit: 5000
    })
    // 快速输入时旧请求可能后回来：只认最后一次
    if (seq === requestSeq) results.value = page.items
  } catch (err) {
    if (seq === requestSeq) {
      results.value = []
      error.value = (err as Error).message || '搜索失败'
    }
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
}

watch(keyword, () => {
  window.clearTimeout(timer)
  timer = window.setTimeout(() => void run(), 220)
})

onBeforeUnmount(() => {
  window.clearTimeout(timer)
  requestSeq += 1
})

function onPlay(index: number): void {
  const track = sortedResults.value[index]
  if (!track) return
  remember(keyword.value)
  void player.playTrackSmart(track, sortedResults.value)
}

function onContext(track: Track, x: number, y: number): void {
  openTrackMenu(track, x, y, { onRemove: () => void confirmRemoveFromLibrary(track, () => void run()) })
}

onMounted(() => {
  const input = document.getElementById('search-input') as HTMLInputElement | null
  input?.focus()
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">搜索</div>
      <div class="search-box search-box--wide">
        <i class="bi bi-search"></i>
        <input
          id="search-input"
          v-model="keyword"
          type="text"
          placeholder="标题 / 艺术家 / 专辑"
          @keydown.enter="remember(keyword)"
        />
      </div>
      <div class="toolbar-meta">{{ searched ? `${results.length} 条结果` : '输入关键词即时检索' }}</div>
      <div class="toolbar-spacer"></div>
      <button v-if="keyword" class="btn-lyra btn-lyra--sm" @click="keyword = ''">清空</button>
    </div>

    <div class="content">
      <div v-if="!searched" class="p-4">
        <div v-if="history.length" class="mb-4">
          <div class="d-flex align-items-center justify-content-between mb-2">
            <span class="nav-section-title" style="padding: 0">最近搜索</span>
            <button class="btn-lyra btn-lyra--sm btn-lyra--ghost" @click="clearHistory">
              <i class="bi bi-trash3"></i> 清空
            </button>
          </div>
          <div class="d-flex flex-wrap gap-2">
            <button v-for="word in history" :key="word" class="btn-lyra btn-lyra--sm" @click="pick(word)">
              <i class="bi bi-clock-history"></i> {{ word }}
            </button>
          </div>
        </div>
        <EmptyState
          glyph="bi bi-search"
          title="搜点什么"
          description="匹配标题、艺术家、专辑名。Ctrl+F 随时回到这里，回车把关键词记进最近搜索。"
        />
      </div>
      <EmptyState
        v-else-if="error"
        glyph="bi bi-exclamation-triangle"
        title="搜索失败"
        :description="error"
        action-label="重试"
        @action="run()"
      />
      <EmptyState
        v-else-if="!results.length && !loading"
        glyph="bi bi-file-earmark-x"
        title="没有匹配结果"
        :description="`没有找到包含「${keyword}」的曲目，试试更短的关键词。`"
      />
      <TrackTable
        v-else
        :tracks="sortedResults"
        :loading="loading"
        :current-id="player.current?.id"
        :playing="player.playing"
        :sort-by="sortBy"
        :sort-dir="sortDir"
        :columns="settings.data.columnWidths"
        @play="onPlay"
        @sort="onSort"
        @context="onContext"
      />
    </div>
  </div>
</template>
