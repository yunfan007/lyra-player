<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import TitleBar from './components/TitleBar.vue'
import Sidebar from './components/Sidebar.vue'
import PlayerBar from './components/PlayerBar.vue'
import StatusBar from './components/StatusBar.vue'
import RightPanel from './components/RightPanel.vue'
import ContextMenu from './components/ContextMenu.vue'
import PromptDialog from './components/PromptDialog.vue'
import ToastLayer from './components/ToastLayer.vue'
import EducationView from './views/EducationView.vue'
import { useSettingsStore } from './stores/settings'
import { useLibraryStore } from './stores/library'
import { usePlayerStore } from './stores/player'
import { usePlaylistStore } from './stores/playlist'
import { useTranscodeStore } from './stores/transcode'
import { useExtensionStore } from './stores/extensions'
import { useDesktopLyricsStore } from './stores/desktop-lyrics'
import { useTestModeStore } from './stores/testmode'
import { useEducationStore } from './stores/education'
import { useUiStore } from './stores/ui'
import { emitBus } from './utils/bus'
import type { Track } from '@shared/types'

/**
 * 界面根组件：只负责壳层、全局快捷键、主进程命令分发与启动编排。
 * 具体业务都在各自 store 里，这里不直接发 IPC。
 */

const router = useRouter()
const settings = useSettingsStore()
const library = useLibraryStore()
const player = usePlayerStore()
const playlists = usePlaylistStore()
const transcode = useTranscodeStore()
const extensions = useExtensionStore()
const desktopLyrics = useDesktopLyricsStore()
const testmode = useTestModeStore()
const education = useEducationStore()
const ui = useUiStore()

/** 设置读取完成前先不渲染任何界面：避免启动时普通界面闪一下再切到课堂界面 */
const settingsReady = ref(false)
const educationVisible = computed(() => settingsReady.value && education.visible)
const rightTab = computed({
  get: () => ui.rightTab,
  set: (value: string) => ui.setRightTab(value as typeof ui.rightTab)
})
const resizing = ref(false)
/** 原生边框时系统已经画了标题栏，再画一条自绘的就是两条 */
const nativeFrame = ref(false)
const offs: (() => void)[] = []

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable
}

/** 焦点在按钮/链接上时，空格该「按下这个按钮」，不该顺手把歌切了 */
function closestControl(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.closest !== 'function') return false
  return Boolean(el.closest('button, a, [role="button"], [role="menuitem"]'))
}

async function addFolder(): Promise<void> {
  await library.addFolders()
}

function handleUiCommand(command: string): void {
  switch (command) {
    case 'play-pause':
      void player.toggle()
      break
    case 'next':
      void player.next()
      break
    case 'prev':
      void player.prev()
      break
    case 'volume-up':
      player.setVolume(Math.min(1, settings.data.volume + 0.05))
      break
    case 'volume-down':
      player.setVolume(Math.max(0, settings.data.volume - 0.05))
      break
    case 'search':
      void router.push({ name: 'search' })
      break
    case 'add-folder':
      void addFolder()
      break
    case 'transcode-view':
      void router.push({ name: 'tools' })
      break
    case 'settings':
      void router.push({ name: 'settings' })
      break
    case 'locate-current':
      emitBus('locate-current')
      break
    case 'toggle-right-panel':
      ui.toggleRightPanel()
      break
    case 'testmode':
      if (testmode.active) void router.push({ name: 'testmode' })
      break
    default:
      break
  }
}

/**
 * 全局快捷键。输入框/可编辑区域里一律不抢键；按钮聚焦时空格交给按钮，
 * 否则「按空格触发按钮」和「按空格播放/暂停」会同时发生。
 */
function onKeydown(event: KeyboardEvent): void {
  const typing = isTyping(event.target)
  const mod = event.ctrlKey || event.metaKey

  if (event.key === 'Escape') {
    ui.closeMenu()
    return
  }
  if (event.key === ' ' && !typing && !closestControl(event.target)) {
    event.preventDefault()
    void player.toggle()
    return
  }
  // 课堂界面是教室大屏：只保留播放控制，屏蔽搜索、转码、设置等普通界面快捷键
  if (educationVisible.value) {
    if (mod && event.key === 'ArrowRight' && !typing) {
      event.preventDefault()
      void player.next()
      return
    }
    if (mod && event.key === 'ArrowLeft' && !typing) {
      event.preventDefault()
      void player.prev()
      return
    }
    if (mod && event.key === 'ArrowUp' && !typing) {
      event.preventDefault()
      player.setVolume(Math.min(1, settings.data.volume + 0.05))
      return
    }
    if (mod && event.key === 'ArrowDown' && !typing) {
      event.preventDefault()
      player.setVolume(Math.max(0, settings.data.volume - 0.05))
      return
    }
    if (!typing && event.key === 'ArrowRight') {
      player.seek(player.positionMs + 5000)
      return
    }
    if (!typing && event.key === 'ArrowLeft') {
      player.seek(Math.max(0, player.positionMs - 5000))
    }
    return
  }
  if (mod && event.key.toLowerCase() === 'o') {
    event.preventDefault()
    void addFolder()
    return
  }
  if (mod && event.key.toLowerCase() === 'f') {
    event.preventDefault()
    void router.push({ name: 'search' })
    return
  }
  if (mod && event.key.toLowerCase() === 'a' && !typing) {
    // 全选当前列表里的曲目：和各家的习惯保持一致
    event.preventDefault()
    emitBus('select-all')
    return
  }
  if (mod && event.key.toLowerCase() === 't') {
    event.preventDefault()
    void router.push({ name: 'tools' })
    return
  }
  if (mod && event.key === ',') {
    event.preventDefault()
    void router.push({ name: 'settings' })
    return
  }
  if (mod && event.key.toLowerCase() === 'l') {
    event.preventDefault()
    emitBus('locate-current')
    return
  }
  if (mod && event.key === 'ArrowRight' && !typing) {
    event.preventDefault()
    void player.next()
    return
  }
  if (mod && event.key === 'ArrowLeft' && !typing) {
    event.preventDefault()
    void player.prev()
    return
  }
  if (mod && event.key === 'ArrowUp' && !typing) {
    event.preventDefault()
    player.setVolume(Math.min(1, settings.data.volume + 0.05))
    return
  }
  if (mod && event.key === 'ArrowDown' && !typing) {
    event.preventDefault()
    player.setVolume(Math.max(0, settings.data.volume - 0.05))
    return
  }
  if (!typing && event.key === 'ArrowRight') {
    player.seek(player.positionMs + 5000)
    return
  }
  if (!typing && event.key === 'ArrowLeft') {
    player.seek(Math.max(0, player.positionMs - 5000))
  }
}

/**
 * 侧栏拖拽：mousemove 只改 CSS 变量（不触发 Vue 重渲染），
 * mouseup 时把最终宽度写回设置，拖动过程不落库。
 */
function startResize(event: MouseEvent): void {
  event.preventDefault()
  resizing.value = true
  const startX = event.clientX
  const startWidth = settings.data.sidebarWidth
  const move = (e: MouseEvent): void => {
    const next = Math.min(320, Math.max(200, startWidth + (e.clientX - startX)))
    document.documentElement.style.setProperty('--sidebar-w', `${next}px`)
  }
  const up = (e: MouseEvent): void => {
    resizing.value = false
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    const next = Math.min(320, Math.max(200, startWidth + (e.clientX - startX)))
    void settings.update({ sidebarWidth: next })
    document.body.style.cursor = ''
  }
  document.body.style.cursor = 'col-resize'
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}

/**
 * 启动顺序：先订阅事件与快捷键，再逐项 load。
 * 每步独立 try/catch，一项失败只弹提示，不阻断其余功能。
 */
onMounted(async () => {
  // 先把事件订阅和快捷键挂上：后面任何一个服务起不来，界面也不至于变成只读的截图
  offs.push(window.lyra.library.onProgress((progress) => library.applyProgress(progress)))
  offs.push(window.lyra.ui.onCommand(handleUiCommand))
  offs.push(
    window.lyra.ui.onToast((payload) =>
      ui.toast(payload.text, payload.level === 'ok' ? 'normal' : payload.level)
    )
  )
  offs.push(
    window.lyra.app.onOpenFilesAvailable(() => {
      if (appReady) void drainOpenFiles()
    })
  )
  window.addEventListener('keydown', onKeydown)

  async function step(label: string, run: () => Promise<void> | void): Promise<void> {
    try {
      await run()
    } catch (err) {
      ui.flash(`${label}失败：${(err as Error).message || '未知错误'}`, 'error')
    }
  }

  await step('读取设置', () => settings.load())
  education.initializeAtStartup()
  settingsReady.value = true
  ui.rightTab = settings.data.rightTab
  await step('读取程序信息', async () => {
    const info = await window.lyra.app.info()
    nativeFrame.value = info.nativeFrame
  })
  player.init()
  await step('读取曲库', async () => {
    await library.bootstrap()
    await library.load({ sortBy: settings.data.sortBy, sortDir: settings.data.sortDir })
  })
  await step('读取歌单', () => playlists.load())
  await step('读取专辑', () => library.loadAlbums())
  await step('读取艺术家', () => library.loadArtists())
  await step('检测转码组件', () => transcode.load())
  transcode.subscribe()
  await step('读取扩展', () => extensions.load())
  extensions.subscribe()
  // TestMode 的入口、日志流都在这里决定：没通过 Authority 校验就当作不存在
  await step('连接 TestMode', () => testmode.load())
  // 桌面歌词窗已经开着（上次退出时就是开的）：把播放位置接上
  await step('连接桌面歌词', () => desktopLyrics.start())
  // 课堂大屏不需要悬浮歌词：启动进入课堂界面时把上次残留的歌词窗收起
  if (educationVisible.value && desktopLyrics.open) {
    await step('关闭桌面歌词', () => desktopLyrics.close())
  }

  if (library.folders.length === 0) {
    ui.flash('先添加一个音乐文件夹，Lyra 会自动建库', 'normal')
  }

  // 窗口不够宽时右栏默认收起，避免表格被压到读不清；用户仍可手动展开。
  if (window.innerWidth < 1400) ui.rightPanel = false
  else ui.rightPanel = settings.data.rightPanel

  // 启动参数里带了文件（文件关联双击）：前面各步就绪后统一入库并自动播放
  appReady = true
  await drainOpenFiles()
})

/** 界面各 store 是否已完成启动，未完成前收到文件通知先留在主进程队列里 */
let appReady = false
let drainingOpenFiles = false

/**
 * 取走主进程攒下的待打开文件：
 * - 已在曲库里的直接拿记录；未入库的按扫描链路解析后写入曲库；
 * - 成功打开的文件整批作为播放队列，从第一首自动开始播放；
 * - 打不开的文件把原因用轻提示说出来，不静默失败。
 */
async function drainOpenFiles(): Promise<void> {
  if (drainingOpenFiles) return
  drainingOpenFiles = true
  try {
    for (;;) {
      const paths = await window.lyra.app.takeOpenFiles()
      if (!paths.length) break
      const tracks: Track[] = []
      let lastError = ''
      for (const file of paths) {
        try {
          const result = await window.lyra.app.ingestFile(file)
          if (result.ok && result.track) tracks.push(result.track)
          else lastError = result.error || `无法打开 ${file}`
        } catch (err) {
          lastError = (err as Error).message || `无法打开 ${file}`
        }
      }
      if (tracks.length) await player.playList(tracks, 0)
      if (lastError) ui.flash(`无法打开：${lastError}`, 'error')
    }
  } finally {
    drainingOpenFiles = false
  }
}

onBeforeUnmount(() => {
  offs.forEach((off) => off())
  window.removeEventListener('keydown', onKeydown)
})

/**
 * 窗口标题跟着正在播放的曲目走：任务栏悬停、Alt+Tab、系统媒体面板都读这个标题，
 * 一个只写「Lyra」的标题在这些地方看起来就像没做完。
 */
watch(
  () => [player.current?.title, player.current?.artist] as const,
  () => {
    const track = player.current
    document.title = track
      ? `${track.title || '未命名'}${track.artist ? ` · ${track.artist}` : ''} — Lyra`
      : 'Lyra'
  },
  { immediate: true }
)
</script>

<template>
  <div v-if="!settingsReady" class="app-shell app-shell--boot"></div>
  <div
    v-else-if="educationVisible"
    class="app-shell app-shell--education"
    :class="{ 'app-shell--native': nativeFrame }"
  >
    <EducationView :native-frame="nativeFrame" />
    <PromptDialog />
    <ToastLayer />
  </div>
  <div v-else class="app-shell" :class="{ 'app-shell--native': nativeFrame }">
    <TitleBar v-if="!nativeFrame" />
    <div class="app-body">
      <Sidebar />
      <div class="sidebar-resizer" :class="{ 'is-active': resizing }" @mousedown="startResize"></div>
      <main class="main-area">
        <router-view v-slot="{ Component }">
          <transition name="view-fade" mode="out-in">
            <component :is="Component" />
          </transition>
        </router-view>
      </main>
      <RightPanel v-if="ui.rightPanel" v-model:tab="rightTab" />
    </div>
    <PlayerBar />
    <StatusBar />
    <ContextMenu />
    <PromptDialog />
    <ToastLayer />
  </div>
</template>
