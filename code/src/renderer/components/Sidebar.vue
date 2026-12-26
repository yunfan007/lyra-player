<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { usePlaylistStore } from '../stores/playlist'
import { useTestModeStore } from '../stores/testmode'
import { useUiStore } from '../stores/ui'
import { useExtensionStore } from '../stores/extensions'

const route = useRoute()
const router = useRouter()
const library = useLibraryStore()
const playlists = usePlaylistStore()
const testmode = useTestModeStore()
const ui = useUiStore()
const extensions = useExtensionStore()
/** 拖歌经过哪个歌单：给一条虚线框，落点有反馈 */
const dragOverId = ref(0)

const nav = computed(() => {
  const items = [
    { name: 'library', label: '音乐库', icon: 'bi-collection', count: library.audioCount },
    { name: 'favorites', label: '收藏', icon: 'bi-heart', count: library.favoriteCount },
    { name: 'recent', label: '最近播放', icon: 'bi-clock-history', count: 0 },
    { name: 'albums', label: '专辑', icon: 'bi-disc', count: library.albums.length || 0 },
    { name: 'artists', label: '艺术家', icon: 'bi-person', count: library.artists.length || 0 },
    { name: 'playlists', label: '歌单', icon: 'bi-list-ul', count: playlists.playlists.length },
    { name: 'folder', label: '文件夹', icon: 'bi-folder2-open', count: 0 },
    { name: 'video', label: '视频', icon: 'bi-camera-video', count: library.videoCount },
    { name: 'search', label: '搜索', icon: 'bi-search', count: 0 }
  ]
  // 只有装了声明 source:provide 的扩展才出现「音源」：平时不占侧栏，也不做空入口
  if (extensions.sources.length) {
    items.push({ name: 'sources', label: '音源', icon: 'bi-broadcast', count: extensions.sources.length })
  }
  return items
})

function go(name: string): void {
  void router.push({ name })
}

function openPlaylist(id: number, name: string): void {
  // 歌单页自己按 id 取条目，不要把 playlistId 塞进曲库筛选：否则之后进音乐库会只剩这个歌单
  void router.push({ name: 'playlists', query: { id: String(id), name } })
}

function contextPlaylist(event: MouseEvent, id: number, name: string): void {
  event.preventDefault()
  ui.openMenu(event.clientX, event.clientY, [
    { label: '播放此歌单', action: () => playPlaylist(id) },
    { label: '重命名…', action: () => renamePlaylist(id, name) },
    { separator: true, label: '' },
    { label: '删除歌单', danger: true, action: () => removePlaylist(id) }
  ])
}

async function playPlaylist(id: number): Promise<void> {
  const items = await playlists.loadItems(id)
  if (items.length) void usePlayerStore().playList(items, 0)
}

async function renamePlaylist(id: number, name: string): Promise<void> {
  const next = await ui.ask('重命名歌单', name)
  if (next && next !== name) await playlists.rename(id, next)
}

async function removePlaylist(id: number): Promise<void> {
  const ok = await window.lyra.dialog.confirm({
    title: '删除歌单',
    message: '确认删除这个歌单？',
    detail: '只删除歌单与其中的条目，不会动你的音频文件。',
    confirmLabel: '删除'
  })
  if (ok) await playlists.remove(id)
}

async function createPlaylist(): Promise<void> {
  const name = await ui.ask('新建歌单', '未命名歌单', '歌单只记录引用，不会复制或移动文件。')
  if (name) await playlists.create(name)
}

/** 拖歌经过歌单：离开时别被内部子元素的 dragleave 误清掉高亮 */
function onDragLeave(event: DragEvent, id: number): void {
  const next = event.relatedTarget as Node | null
  if (next && (event.currentTarget as HTMLElement).contains(next)) return
  if (dragOverId.value === id) dragOverId.value = 0
}

/** 从曲库列表把歌拖到侧栏歌单上 */
async function dropOnPlaylist(event: DragEvent, id: number, name: string): Promise<void> {
  dragOverId.value = 0
  // 多选后拖动：优先用整组 id；老的单个 text/lyra-track 仍然兼容
  const rawList = event.dataTransfer?.getData('text/lyra-tracks')
  const rawOne = event.dataTransfer?.getData('text/lyra-track')
  const ids = (rawList ? rawList.split(',') : rawOne ? [rawOne] : [])
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0)
  if (!ids.length) return
  try {
    const added = await playlists.addTracks(id, [...new Set(ids)])
    ui.toast(
      ids.length > 1
        ? added
          ? `已加入 ${added} 首到歌单「${name}」`
          : `「${name}」里已经有这些歌了`
        : added
          ? `已加入歌单「${name}」`
          : `「${name}」里已经有这首了`
    )
  } catch {
    ui.toast('加入歌单失败，歌单可能已被删除', 'error')
  }
}
</script>

<template>
  <aside class="sidebar">
    <div class="sidebar-scroll">
      <div class="nav-section-title">浏览</div>
      <button
        v-for="item in nav"
        :key="item.name"
        class="nav-item"
        :class="{ 'is-active': route.name === item.name }"
        @click="go(item.name)"
      >
        <i class="bi" :class="item.icon"></i>
        <span class="flex-grow-1 text-truncate">{{ item.label }}</span>
        <span v-if="item.count" class="count">{{ item.count }}</span>
      </button>

      <div class="nav-section-title d-flex align-items-center justify-content-between">
        <span>歌单</span>
        <button class="icon-btn" style="width: 22px; height: 22px" title="新建歌单" @click="createPlaylist">
          <i class="bi bi-plus-lg" style="font-size: 11px"></i>
        </button>
      </div>

      <div v-if="!playlists.playlists.length" class="px-3 pb-2" style="font-size: 11px; color: var(--text-disabled)">
        还没有歌单，点 + 新建
      </div>

      <button
        v-for="playlist in playlists.playlists"
        :key="playlist.id"
        class="nav-item"
        :class="{ 'is-drop-target': dragOverId === playlist.id }"
        @click="openPlaylist(playlist.id, playlist.name)"
        @contextmenu="contextPlaylist($event, playlist.id, playlist.name)"
        @dragenter.prevent="dragOverId = playlist.id"
        @dragleave="onDragLeave($event, playlist.id)"
        @dragover.prevent
        @drop.prevent="dropOnPlaylist($event, playlist.id, playlist.name)"
      >
        <i class="bi bi-music-note-list"></i>
        <span class="flex-grow-1 text-truncate">{{ playlist.name }}</span>
        <span class="count">{{ playlist.trackCount }}</span>
      </button>
    </div>

    <div class="sidebar-footer">
      <button
        v-if="testmode.active"
        class="nav-item nav-item--test"
        :class="{ 'is-active': route.name === 'testmode' }"
        title="TestMode：带启动参数且 Authority 校验通过时才有这一项"
        @click="go('testmode')"
      >
        <i class="bi bi-activity"></i>
        <span class="flex-grow-1">测试模式</span>
        <span class="count">{{ testmode.status?.id }}</span>
      </button>
      <button class="nav-item" :class="{ 'is-active': route.name === 'tools' }" @click="go('tools')">
        <i class="bi bi-arrow-left-right"></i>
        <span class="flex-grow-1">格式转码</span>
      </button>
      <button class="nav-item" :class="{ 'is-active': route.name === 'settings' }" @click="go('settings')">
        <i class="bi bi-sliders"></i>
        <span class="flex-grow-1">设置</span>
      </button>
    </div>
  </aside>
</template>

<style scoped lang="scss">
/* 测试模式不是普通功能入口：给它一条琥珀色的边，提醒「这个版本在做检查」 */
.nav-item--test {
  color: var(--warning);
}
.nav-item--test.is-active {
  background: rgba(224, 163, 74, 0.12);
  color: var(--warning);
}
</style>

