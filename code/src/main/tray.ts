import { Menu, Tray, app, nativeImage, type MenuItemConstructorOptions } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CH } from '@shared/channels'
import type { PlayerSnapshot } from '@shared/types'
import { getSettings } from './services/settings'
import {
  isMainWindowVisible,
  markQuitting,
  sendToMain,
  showMainWindow,
  toggleMainWindow,
  trayIconPath
} from './window'
import {
  isLyricsWindowOpen,
  setLyricsFontSize,
  setLyricsLocked,
  toggleLyricsWindow
} from './lyrics-window'

let tray: Tray | null = null
let snapshot: PlayerSnapshot | null = null
let lastTooltip = ''

function sendCommand(action: 'toggle' | 'next' | 'prev'): void {
  sendToMain(CH.playerCommand, { action })
}

function tooltip(): string {
  if (!snapshot?.title) return 'Lyra'
  const line = snapshot.artist ? `${snapshot.title} — ${snapshot.artist}` : snapshot.title
  const prefix = snapshot.playing ? '▶' : '❚❚'
  return `${prefix} ${line}`.slice(0, 120)
}

/**
 * 托盘菜单每次都重新构建，而不是改已有 MenuItem：
 * 菜单项可用状态依赖当前曲目/歌词窗，重建最不容易漏更新。
 */
function buildMenu(): Menu {
  const hasTrack = Boolean(snapshot?.trackId)
  const playing = Boolean(snapshot?.playing)
  const items: MenuItemConstructorOptions[] = []
  const lyricsState = getSettings().desktopLyrics
  const lyricsOpen = isLyricsWindowOpen()
  const lyricsLocked = lyricsState.locked
  const lyricsFontSize = lyricsState.fontSize

  if (snapshot?.title) {
    const line = snapshot.artist ? `${snapshot.title} · ${snapshot.artist}` : snapshot.title
    items.push({ label: line.length > 46 ? `${line.slice(0, 46)}…` : line, enabled: false })
    items.push({ type: 'separator' })
  }

  items.push(
    {
      label: isMainWindowVisible() ? '隐藏主界面' : '显示主界面',
      click: () => toggleMainWindow()
    },
    { type: 'separator' },
    { label: playing ? '暂停' : '播放', enabled: hasTrack, click: () => sendCommand('toggle') },
    { label: '上一首', enabled: hasTrack, click: () => sendCommand('prev') },
    { label: '下一首', enabled: hasTrack, click: () => sendCommand('next') },
    { type: 'separator' },
    {
      label: '桌面歌词',
      type: 'checkbox',
      checked: lyricsOpen,
      click: () => toggleLyricsWindow()
    },
    {
      label: '锁定歌词（鼠标穿透）',
      type: 'checkbox',
      enabled: lyricsOpen,
      checked: lyricsLocked,
      click: () => setLyricsLocked(!lyricsLocked)
    },
    {
      label: '歌词字号',
      enabled: lyricsOpen,
      submenu: [
        { label: '增大', click: () => setLyricsFontSize(lyricsFontSize + 2) },
        { label: '减小', click: () => setLyricsFontSize(lyricsFontSize - 2) },
        { label: '恢复默认', click: () => setLyricsFontSize(36) }
      ]
    },
    { type: 'separator' },
    {
      label: '退出 Lyra',
      click: () => {
        markQuitting()
        app.quit()
      }
    }
  )

  return Menu.buildFromTemplate(items)
}

function refreshTooltip(): void {
  const text = tooltip()
  if (text === lastTooltip) return
  lastTooltip = text
  tray?.setToolTip(text)
}

export function createTray(): void {
  if (tray) return
  // 两个缩放档各挂一份，150%/200% 缩放下托盘图标才不糊
  let icon = nativeImage.createEmpty()
  for (const [scaleFactor, size] of [
    [1, 16],
    [2, 32]
  ] as const) {
    try {
      icon.addRepresentation({ scaleFactor, buffer: readFileSync(trayIconPath(size)) })
    } catch {
      /* 某档缺失时留空，另一档仍可用 */
    }
  }
  // 托盘图两档都读不到时，用应用图标缩一个顶上：宁可糊一点，也不能丢一个看不见的托盘
  if (icon.isEmpty()) {
    const fallback = app.isPackaged
      ? join(process.resourcesPath, 'icon.png')
      : join(__dirname, '../../build/icon.png')
    try {
      icon = nativeImage.createFromPath(fallback).resize({ width: 16, height: 16 })
    } catch {
      /* 真没有就按空图起，至少菜单还在 */
    }
  }
  tray = new Tray(icon)
  tray.setToolTip('Lyra')
  lastTooltip = 'Lyra'
  // 左键：从托盘回来（Windows 上托盘图标的惯例是单击显示）
  tray.on('click', () => showMainWindow())
  // 右键：每次现拼菜单，这样「显示/隐藏」「播放/暂停」永远跟当前状态一致
  tray.on('right-click', () => tray?.popUpContextMenu(buildMenu()))
}

/** 播放状态变化时由主进程同步过来：托盘提示与菜单跟着更新 */
export function updateTrayState(next: PlayerSnapshot): void {
  snapshot = next
  refreshTooltip()
}

export function destroyTray(): void {
  tray?.destroy()
  tray = null
}
