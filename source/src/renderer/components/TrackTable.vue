<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Track, TrackSort } from '@shared/types'
import { TRACK_COLUMNS } from '@shared/constants'
import { formatBitrate, formatDuration } from '@shared/media'
import { useSettingsStore } from '../stores/settings'
import { usePlayerStore } from '../stores/player'

const props = withDefaults(
  defineProps<{
    tracks: Track[]
    currentId?: number | null
    playing?: boolean
    loading?: boolean
    sortBy?: TrackSort
    sortDir?: 'asc' | 'desc'
    columns?: Record<string, number>
    reorderable?: boolean
    sortable?: boolean
  }>(),
  {
    currentId: null,
    playing: false,
    loading: false,
    sortBy: 'addedAt',
    sortDir: 'desc',
    columns: () => ({}),
    reorderable: false,
    sortable: true
  }
)

const emit = defineEmits<{
  play: [number]
  context: [Track, number, number]
  select: [number[]]
  sort: [TrackSort]
  reorder: [number[]]
}>()

const ROW_H = 32
// 上下各多渲染 8 行，快速滚动时不会看到空白再补行。
const OVERSCAN = 8

const viewport = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewHeight = ref(480)
const viewWidth = ref(960)
const selected = ref<Set<number>>(new Set())
const lastClicked = ref<number | null>(null)
const widths = ref<Record<string, number>>({})
const dragTrackId = ref<number | null>(null)

/**
 * 列按可用宽度取舍，而不是把八列硬塞进窄窗口：
 * 窄的时候先牺牲码率/格式，再牺牲年份/专辑，主标题始终保留。
 */
const visibleColumns = computed(() => {
  const width = viewWidth.value
  const hidden = new Set<string>()
  if (width < 1024) hidden.add('bitrate')
  if (width < 940) hidden.add('codec')
  if (width < 860) hidden.add('year')
  if (width < 740) hidden.add('album')
  if (width < 560) hidden.add('artist')
  return TRACK_COLUMNS.filter((column) => !hidden.has(column.key))
})

function shows(key: string): boolean {
  return visibleColumns.value.some((column) => column.key === key)
}

watch(
  () => props.columns,
  (value) => {
    widths.value = { ...value }
  },
  { immediate: true, deep: true }
)

function columnWidth(key: string): number {
  const fallback = TRACK_COLUMNS.find((c) => c.key === key)?.width ?? 120
  const value = widths.value[key] ?? fallback
  // 旧配置/手改数据库可能塞进 0 或超大值：夹到可用范围，别让某一列把整行挤爆
  return Number.isFinite(value) ? Math.min(Math.max(value, 48), 1200) : fallback
}

// 虚拟列表：canvas 高度 = 总行数 × 行高，只渲染视口附近的行。
// padTop/padBottom 用空 div 撑出滚动高度，避免真的创建上万个 DOM 节点。
const startIndex = computed(() => Math.max(0, Math.floor(scrollTop.value / ROW_H) - OVERSCAN))
const endIndex = computed(() =>
  Math.min(props.tracks.length, Math.ceil((scrollTop.value + viewHeight.value) / ROW_H) + OVERSCAN)
)
const visibleRows = computed(() => props.tracks.slice(startIndex.value, endIndex.value))
const padTop = computed(() => startIndex.value * ROW_H)
const padBottom = computed(() => Math.max(0, (props.tracks.length - endIndex.value) * ROW_H))

function onScroll(): void {
  const el = viewport.value
  if (!el) return
  scrollTop.value = el.scrollTop
}

function measure(): void {
  const el = viewport.value
  if (!el) return
  viewHeight.value = el.clientHeight || 480
  viewWidth.value = el.clientWidth || 960
}

let observer: ResizeObserver | null = null

onMounted(() => {
  measure()
  observer = new ResizeObserver(measure)
  if (viewport.value) observer.observe(viewport.value)
  window.addEventListener('resize', measure)
})

onBeforeUnmount(() => {
  observer?.disconnect()
  window.removeEventListener('resize', measure)
})

watch(
  () => props.tracks,
  (next, prev) => {
    // 收藏/播放计数刷新会重新拉同一张表：只是行对象变了，不该把用户的选中和滚动位置清掉。
    // 判断依据是「id 序列完全一致」，而不是对象引用——后端每次都返回新对象。
    const sameRows =
      prev.length === next.length && next.every((track, index) => track.id === prev[index]?.id)
    if (sameRows) {
      const alive = new Set(next.map((track) => track.id))
      if (lastClicked.value !== null && !alive.has(lastClicked.value)) lastClicked.value = null
      if (selected.value.size) {
        const kept = new Set([...selected.value].filter((id) => alive.has(id)))
        if (kept.size !== selected.value.size) {
          selected.value = kept
          emit('select', [...kept])
        }
      }
      return
    }
    selected.value = new Set()
    lastClicked.value = null
    emit('select', [])
    const el = viewport.value
    if (el) el.scrollTop = 0
    scrollTop.value = 0
  }
)

/**
 * 行选择：Shift 连选、Ctrl/Cmd 点选、普通点击单选。
 * `lastClicked` 是 Shift 的锚点；锚点被删/被过滤掉时退化成单选，避免数组越界。
 */
function selectRow(track: Track, index: number, event: MouseEvent): void {
  // 点一下就把键盘焦点交给列表，接着按上下键就能换行
  viewport.value?.focus({ preventScroll: true })
  if (event.shiftKey && lastClicked.value !== null) {
    // 上次点的那首可能已经被删/被筛掉：找不到就退化成单选，别让 props.tracks[-1] 崩掉
    const from = props.tracks.findIndex((t) => t.id === lastClicked.value)
    if (from < 0) {
      selected.value = new Set([track.id])
      lastClicked.value = track.id
      emit('select', [track.id])
      return
    }
    const [a, b] = from < index ? [from, index] : [index, from]
    const next = new Set(selected.value)
    for (let i = a; i <= b; i += 1) next.add(props.tracks[i].id)
    selected.value = next
  } else if (event.ctrlKey || event.metaKey) {
    const next = new Set(selected.value)
    if (next.has(track.id)) next.delete(track.id)
    else next.add(track.id)
    selected.value = next
    lastClicked.value = track.id
  } else {
    selected.value = new Set([track.id])
    lastClicked.value = track.id
  }
  emit('select', [...selected.value])
}

function onRowContext(track: Track, index: number, event: MouseEvent): void {
  if (!selected.value.has(track.id)) {
    selected.value = new Set([track.id])
    lastClicked.value = track.id
    emit('select', [track.id])
  }
  emit('context', track, event.clientX, event.clientY)
}

/** 双击语义交给父级：当前视图内双击 = 以该行替换队列并播放，具体规则由播放 store 决定。 */
function onRowDouble(track: Track, index: number): void {
  emit('play', index)
}

/** 行内播放键：当前曲目就是暂停/继续，其余按双击同一套语义走（交给父级 emit play），
 * 这样行内按钮、双击、回车三条路不会各有一套队列行为。
 */
function onRowPlay(track: Track, index: number): void {
  if (track.id === props.currentId) {
    void usePlayerStore().toggle()
    return
  }
  emit('play', index)
}

function ensureVisible(index: number): void {
  const el = viewport.value
  if (!el) return
  const top = index * ROW_H
  const bottom = top + ROW_H
  if (top < el.scrollTop) el.scrollTop = top
  else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight
  scrollTop.value = el.scrollTop
}

function selectIndex(index: number): void {
  const clamped = Math.min(Math.max(index, 0), props.tracks.length - 1)
  const track = props.tracks[clamped]
  if (!track) return
  selected.value = new Set([track.id])
  lastClicked.value = track.id
  emit('select', [track.id])
  ensureVisible(clamped)
}

/**
 * 列表的键盘操作：上下移动、Home/End 到两头、回车播放。
 * 这是本地播放器最像「桌面软件」的一部分——不点鼠标也能翻完整个曲库。
 */
function onKeydown(event: KeyboardEvent): void {
  if (!props.tracks.length) return
  // 焦点落在行内按钮/输入框上时，键归它们自己处理，别再抢一遍
  const target = event.target as HTMLElement | null
  if (target && ['INPUT', 'BUTTON', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return
  const current = lastClicked.value === null ? -1 : props.tracks.findIndex((t) => t.id === lastClicked.value)

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const base = current < 0 ? (delta > 0 ? -1 : props.tracks.length) : current
    selectIndex(base + delta)
    return
  }
  if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault()
    selectIndex(event.key === 'Home' ? 0 : props.tracks.length - 1)
    return
  }
  if (event.key === 'Enter' && current >= 0) {
    event.preventDefault()
    emit('play', current)
  }
}

function onDragStart(track: Track, event: DragEvent): void {
  // 任何列表都能拖出去：拖到侧栏歌单是「加入歌单」，拖回表内（可排序的列表）才是排序
  const ids = selected.value.has(track.id) ? [...selected.value] : [track.id]
  event.dataTransfer?.setData('text/lyra-tracks', ids.join(','))
  event.dataTransfer?.setData('text/lyra-track', String(track.id))
  event.dataTransfer?.setData('text/plain', track.title || String(track.id))
  if (!props.reorderable) {
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy'
    return
  }
  dragTrackId.value = track.id
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}

function onDrop(index: number, event: DragEvent): void {
  if (!props.reorderable || dragTrackId.value === null) return
  const fromIndex = props.tracks.findIndex((t) => t.id === dragTrackId.value)
  if (fromIndex < 0 || fromIndex === index) return
  const next = [...props.tracks]
  const [moved] = next.splice(fromIndex, 1)
  // 落在目标行的下半部分就排到它后面：否则永远没法把一首歌拖到列表最后
  const row = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect()
  const after = Boolean(row && event.clientY > row.top + row.height / 2)
  let insertAt = after ? index + 1 : index
  if (fromIndex < insertAt) insertAt -= 1
  next.splice(insertAt, 0, moved)
  emit('reorder', next.map((t) => t.id))
  dragTrackId.value = null
}

/** 列宽拖拽：mousemove 期间只改本地宽度，mouseup 才整体写回设置，减少持久化次数。 */
function beginResize(key: string, event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  const startX = event.clientX
  const startWidth = columnWidth(key)
  const move = (e: MouseEvent): void => {
    const next = Math.max(48, startWidth + (e.clientX - startX))
    widths.value = { ...widths.value, [key]: next }
  }
  const up = (): void => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    document.body.style.cursor = ''
    // 列宽要落库，否则下次启动就回到默认值（此前这里误发的是 select 事件）
    const settings = useSettingsStore()
    void settings.update({ columnWidths: { ...settings.data.columnWidths, ...widths.value } })
  }
  document.body.style.cursor = 'col-resize'
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}

function sortByKey(key: string): void {
  if (!props.sortable) return
  const column = TRACK_COLUMNS.find((c) => c.key === key)
  if (!column?.sortable) return
  emit('sort', key as TrackSort)
}

function scrollToTrack(id: number): void {
  const index = props.tracks.findIndex((t) => t.id === id)
  if (index < 0 || !viewport.value) return
  const top = index * ROW_H
  const bottom = top + ROW_H
  const el = viewport.value
  if (top < el.scrollTop || bottom > el.scrollTop + el.clientHeight) {
    el.scrollTop = Math.max(0, top - el.clientHeight / 2)
    scrollTop.value = el.scrollTop
  }
  selected.value = new Set([id])
}

function getSelected(): number[] {
  return [...selected.value]
}

function selectAll(): void {
  selected.value = new Set(props.tracks.map((track) => track.id))
  emit('select', [...selected.value])
}

defineExpose({
  scrollToTrack,
  getSelected,
  selectAll,
  setColumnWidths: (next: Record<string, number>) => (widths.value = { ...next })
})

// 当前播放曲目变化时把它滚到视口中间附近；但不要抢用户的选择。
watch(
  () => props.currentId,
  async (id) => {
    if (!id) return
    await nextTick()
    const index = props.tracks.findIndex((t) => t.id === id)
    if (index < 0 || !viewport.value) return
    const top = index * ROW_H
    const el = viewport.value
    if (top < el.scrollTop || top + ROW_H > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, top - el.clientHeight / 2)
      scrollTop.value = el.scrollTop
    }
  }
)

function displayIndex(offset: number): number {
  return startIndex.value + offset + 1
}

/**
 * 文本列按配置宽度作基准、可压缩可伸展；数值/标签列固定宽度不参与压缩，
 * 这样窗口变窄时只有标题/艺术家/专辑吃缩，尾部数字列不会被切掉。
 */
function cellStyle(key: string): Record<string, string> {
  const base = { width: `${columnWidth(key)}px`, minWidth: '0' }
  if (key === 'title') return { ...base, flex: '2 1 auto' }
  if (key === 'artist' || key === 'album') return { ...base, flex: '1 1 auto' }
  return { ...base, flex: '0 0 auto' }
}
</script>

<template>
  <div class="track-table">
    <div class="track-thead">
      <div
        v-for="column in visibleColumns"
        :key="column.key"
        class="track-th"
        :class="{ 'is-sortable': column.sortable && sortable }"
        :style="cellStyle(column.key)"
        @click="sortByKey(column.key)"
      >
        <span class="text-truncate">{{ column.title }}</span>
        <span v-if="column.sortable && sortable && sortBy === column.key" class="sort-mark">
          <i class="bi" :class="sortDir === 'asc' ? 'bi-caret-up-fill' : 'bi-caret-down-fill'"></i>
        </span>
        <span class="col-resizer" @mousedown="beginResize(column.key, $event)" @click.stop></span>
      </div>
    </div>

    <div
      ref="viewport"
      class="track-viewport"
      tabindex="0"
      @scroll="onScroll"
      @keydown="onKeydown"
    >
      <div class="track-canvas" :style="{ height: `${props.tracks.length * ROW_H}px` }">
        <div :style="{ transform: `translateY(${padTop}px)` }">
          <div
            v-for="(track, offset) in visibleRows"
            :key="track.id"
            class="track-row"
            :class="{
              'is-selected': selected.has(track.id),
              'is-current': track.id === props.currentId
            }"
            draggable="true"
            @click="selectRow(track, startIndex + offset, $event)"
            @dblclick="onRowDouble(track, startIndex + offset)"
            @contextmenu.prevent="onRowContext(track, startIndex + offset, $event)"
            @dragstart="onDragStart(track, $event)"
            @dragover.prevent
            @drop.prevent="onDrop(startIndex + offset, $event)"
          >
            <div class="track-cell track-cell--num track-cell--index" :style="cellStyle('index')">
              <span v-if="track.id === props.currentId" class="now-playing-bars" :class="{ 'is-paused': !playing }">
                <span></span><span></span><span></span>
              </span>
              <span v-else class="row-index">{{ displayIndex(offset) }}</span>
              <button
                type="button"
                class="row-play"
                :aria-label="track.id === props.currentId && playing ? '暂停' : '播放'"
                :title="track.id === props.currentId && playing ? '暂停' : '播放'"
                @click.stop="onRowPlay(track, startIndex + offset)"
              >
                <i class="bi" :class="track.id === props.currentId && playing ? 'bi-pause-fill' : 'bi-play-fill'"></i>
              </button>
            </div>
            <div class="track-cell" :style="cellStyle('title')" :title="track.title">
              <i v-if="track.favorite" class="bi bi-heart-fill fav-mark" title="已收藏"></i>
              <span class="ellipsis">{{ track.title || '未命名' }}</span>
            </div>
            <div v-if="shows('artist')" class="track-cell track-cell--muted" :style="cellStyle('artist')" :title="track.artist">
              <span class="ellipsis">{{ track.artist || '—' }}</span>
            </div>
            <div v-if="shows('album')" class="track-cell track-cell--muted" :style="cellStyle('album')" :title="track.album">
              <span class="ellipsis">{{ track.album || '—' }}</span>
            </div>
            <div v-if="shows('year')" class="track-cell track-cell--num" :style="cellStyle('year')">
              {{ track.year ?? '—' }}
            </div>
            <div class="track-cell track-cell--num" :style="cellStyle('durationMs')">
              {{ formatDuration(track.durationMs) }}
            </div>
            <div v-if="shows('codec')" class="track-cell track-cell--muted" :style="cellStyle('codec')">
              {{ track.codec || '—' }}
            </div>
            <div v-if="shows('bitrate')" class="track-cell track-cell--num" :style="cellStyle('bitrate')">
              {{ formatBitrate(track.bitrate) }}
            </div>
          </div>
        </div>
        <div :style="{ height: `${padBottom}px` }"></div>
      </div>

      <div v-if="props.loading" class="track-skeleton" aria-hidden="true">
        <div v-for="i in 9" :key="i" class="skeleton-row">
          <span class="skeleton-bar" style="width: 18px"></span>
          <span class="skeleton-bar" :style="{ width: `${26 + ((i * 9) % 22)}%` }"></span>
          <span class="skeleton-bar" style="width: 12%"></span>
          <span class="skeleton-bar" style="width: 10%"></span>
          <span class="skeleton-bar" style="width: 46px; margin-left: auto"></span>
        </div>
      </div>
      <div v-else-if="!props.tracks.length" class="p-4"><slot name="empty"></slot></div>
    </div>
  </div>
</template>
