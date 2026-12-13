import { BrowserWindow, Menu, screen, type MenuItemConstructorOptions } from 'electron'
import { join } from 'node:path'
import { CH } from '@shared/channels'
import { ACCENT_COLORS } from '@shared/constants'
import type { DesktopLyricsState, LyricsWindowConfig, LyricsWindowData } from '@shared/types'
import { getSettings, setSettings } from './services/settings'
import { sendToMain, showMainWindow } from './window'

/*
 * 桌面歌词窗（独立 BrowserWindow）。
 *
 * 生命周期独立于主窗口：主窗口隐藏到托盘后它仍可显示；关闭它只 hide，
 * 不销毁，保证再次打开时位置/状态还在。
 * 窗口透明、无边框、置顶，锁定后鼠标穿透；位置和尺寸节流写回设置，
 * 下次启动还能回到同一块屏幕的同一位置。
 */

let win: BrowserWindow | null = null
let dragTimer: NodeJS.Timeout | null = null
let saveTimer: NodeJS.Timeout | null = null

/** 当前桌面歌词状态（位置/尺寸/锁定/字号），来自持久化设置。 */
function config(): DesktopLyricsState {
  return getSettings().desktopLyrics
}

/** 歌词窗只需要这四项配置；强调色跟主设置走，主题跟随全局明暗。 */
function lyricsConfig(): LyricsWindowConfig {
  const settings = getSettings()
  return {
    locked: settings.desktopLyrics.locked,
    fontSize: settings.desktopLyrics.fontSize,
    accent: ACCENT_COLORS[settings.accent] ?? ACCENT_COLORS.amber,
    theme: settings.theme === 'light' ? 'light' : 'dark'
  }
}

/** 存盘时下一次启动就还在原来那条位置，而不是回到默认的屏幕下方 */
function patchLyrics(patch: Partial<DesktopLyricsState>): void {
  const next = { ...config(), ...patch }
  setSettings({ desktopLyrics: next })
}

/** 拖动/缩放时 350ms 防抖再写设置：避免每一帧都落盘。 */
function persistBounds(target: BrowserWindow): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    if (!target.isDestroyed()) patchLyrics({ ...target.getBounds() })
  }, 350)
}

/**
 * 首次显示时的位置。
 * 有历史位置就找它所在的显示器（可能是副屏），再夹进工作区；
 * 没有就放在主屏底部居中、距任务栏 72px——桌面歌词最常用的位置。
 */
function initialBounds(): { x: number; y: number; width: number; height: number } {
  const state = config()
  // 存过位置就找那块屏幕来夹，别把放在副屏上的歌词硬拉回主屏
  const area =
    typeof state.x === 'number' && typeof state.y === 'number'
      ? screen.getDisplayMatching({ x: state.x, y: state.y, width: state.width, height: state.height }).workArea
      : screen.getPrimaryDisplay().workArea
  const width = Math.min(Math.max(state.width, 360), area.width)
  const height = Math.min(Math.max(state.height, 96), area.height)
  // 没存过位置就贴屏幕下方居中：这是桌面歌词最常见的位置，不和窗口抢地方
  const x =
    typeof state.x === 'number'
      ? Math.min(Math.max(state.x, area.x), area.x + area.width - width)
      : Math.round(area.x + (area.width - width) / 2)
  const y =
    typeof state.y === 'number'
      ? Math.min(Math.max(state.y, area.y), area.y + area.height - height)
      : Math.round(area.y + area.height - height - 72)
  return { x, y, width, height }
}

/** 通知主界面「歌词窗开了/锁了/字号变了」，播放条上的按钮和设置页据此同步 */
function notifyState(): void {
  sendToMain(CH.lyricsWindowState, {
    open: isLyricsWindowOpen(),
    locked: config().locked,
    fontSize: config().fontSize
  })
}

/** 把当前配置推给歌词页，并同步鼠标穿透/拖动状态。调用点覆盖所有配置变更。 */
function applyConfig(): void {
  if (!win || win.isDestroyed()) return
  win.webContents.send(CH.lyricsWindowConfig, lyricsConfig())
  const locked = config().locked
  // 锁定时鼠标直接穿透到桌面，看不见的窗口不再挡住下面的东西
  win.setIgnoreMouseEvents(locked, { forward: true })
  // 锁定的瞬间要停掉拖动：否则光标一动，穿透状态的歌词还在跟着跑
  if (locked) stopLyricsDrag()
}

/** 歌词窗页面加载完会来要一次配置（字号、强调色、锁定状态） */
export function syncLyricsConfig(): void {
  applyConfig()
}

/** 设置变了：主界面上的按钮和设置页也要跟着知道最新状态 */
export function syncLyricsWindowState(): void {
  notifyState()
}

export function isLyricsWindowOpen(): boolean {
  return Boolean(win && !win.isDestroyed() && win.isVisible())
}

/**
 * 创建（或复用）歌词窗。
 * 透明 + 无边框 + 置顶，`show: false` 等 ready-to-show 再显示，避免白屏闪一下。
 * sandbox/contextIsolation 全开，preload 只暴露歌词页需要的少量通道。
 */
export function createLyricsWindow(): BrowserWindow {
  if (win && !win.isDestroyed()) return win

  const bounds = initialBounds()
  const created = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    // 让它出现在普通窗口之上，但别压过 UAC、锁屏这类系统级界面
    alwaysOnTop: true,
    webPreferences: {
      preload: join(__dirname, '../preload/lyrics.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      // 和主窗口一样：开发者工具不开，调试走 TestMode
      devTools: false,
      // 桌面歌词要跟着播放位置滚，窗口在后台被降频就会卡住一句不动
      backgroundThrottling: false
    }
  })

  win = created
  created.setAlwaysOnTop(true, 'screen-saver')
  created.setSkipTaskbar(true)
  created.setMenuBarVisibility(false)
  if (process.platform === 'darwin') created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  created.once('ready-to-show', () => {
    if (!created.isDestroyed()) {
      // 不抢焦点：主界面里正在打字的时候打开歌词，不能把光标抢走
      created.showInactive()
      applyConfig()
      notifyState()
    }
  })

  created.on('moved', () => persistBounds(created))
  created.on('resized', () => persistBounds(created))
  created.on('closed', () => {
    stopLyricsDrag()
    win = null
    notifyState()
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) void created.loadURL(`${devUrl}/lyrics.html`)
  else void created.loadFile(join(__dirname, '../renderer/lyrics.html'))

  return created
}

/** 打开歌词窗：记录 open=true，创建/显示，并同步配置；`showInactive` 不抢焦点。 */
export function showLyricsWindow(): void {
  patchLyrics({ open: true })
  const target = createLyricsWindow()
  if (!target.isVisible()) target.showInactive()
  applyConfig()
  notifyState()
}

/** 只隐藏不销毁：再次打开保留位置，也避免重复创建 webContents。 */
export function hideLyricsWindow(): void {
  stopLyricsDrag()
  patchLyrics({ open: false })
  if (win && !win.isDestroyed()) win.hide()
  notifyState()
}

export function toggleLyricsWindow(): void {
  if (isLyricsWindowOpen()) hideLyricsWindow()
  else showLyricsWindow()
}

/** 真正销毁（退出前调用）：先摘掉 closed 监听，避免再触发一次状态广播。 */
export function destroyLyricsWindow(): void {
  stopLyricsDrag()
  // 退出时数据库会在 will-quit 里最后关闭；如果这个 350ms 的存盘定时器还挂着，
  // 它可能在 closeDatabase 之后才触发 patchLyrics，又走回「数据库尚未初始化」。
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (win && !win.isDestroyed()) {
    win.removeAllListeners('closed')
    win.destroy()
  }
  win = null
}

/** 主界面每隔一小段时间推一帧过来，原样转给歌词窗 */
export function broadcastLyricsData(payload: LyricsWindowData): void {
  if (!win || win.isDestroyed() || !win.isVisible()) return
  win.webContents.send(CH.lyricsWindowData, payload)
}

/** 锁定开关：存设置 + 立即应用鼠标穿透，并广播给主界面按钮。 */
export function setLyricsLocked(locked: boolean): void {
  patchLyrics({ locked })
  applyConfig()
  notifyState()
}

export function toggleLyricsLock(): void {
  setLyricsLocked(!config().locked)
}

/** 字号夹在 18–72px：太小看不清，太大把歌词挤出屏幕。 */
export function setLyricsFontSize(size: number): void {
  const next = Math.min(72, Math.max(18, Math.round(size)))
  patchLyrics({ fontSize: next })
  applyConfig()
  notifyState()
}

/**
 * 拖动：不用 -webkit-app-region: drag。
 * 那套拖动会吃掉鼠标事件，双击暂停、右键菜单、hover 提示全都拿不到，
 * 于是改成由主进程跟光标走 —— 渲染进程只负责说「按下了 / 松开了」。
 */
export function startLyricsDrag(): void {
  // 锁定状态鼠标穿透，拖动没有意义；这里直接拒绝，避免定时器空转。
  if (!win || win.isDestroyed() || config().locked) return
  stopLyricsDrag()
  const startCursor = screen.getCursorScreenPoint()
  const startBounds = win.getBounds()
  dragTimer = setInterval(() => {
    if (!win || win.isDestroyed()) {
      stopLyricsDrag()
      return
    }
    const point = screen.getCursorScreenPoint()
    win.setPosition(startBounds.x + (point.x - startCursor.x), startBounds.y + (point.y - startCursor.y))
  }, 16)
}

export function stopLyricsDrag(): void {
  if (dragTimer) {
    clearInterval(dragTimer)
    dragTimer = null
  }
}

/** 歌词窗自己的右键菜单：锁定、字号、关闭都收在这里，不占主界面位置 */
export function popupLyricsMenu(): void {
  if (!win || win.isDestroyed()) return
  const locked = config().locked
  const fontSize = config().fontSize
  const template: MenuItemConstructorOptions[] = [
    { label: '播放 / 暂停', click: () => sendToMain(CH.playerCommand, { action: 'toggle' }) },
    { label: '上一首', click: () => sendToMain(CH.playerCommand, { action: 'prev' }) },
    { label: '下一首', click: () => sendToMain(CH.playerCommand, { action: 'next' }) },
    { type: 'separator' },
    {
      label: '锁定歌词（鼠标穿透）',
      type: 'checkbox',
      checked: locked,
      accelerator: 'CmdOrCtrl+Alt+L',
      click: () => setLyricsLocked(!locked)
    },
    {
      label: '字号',
      submenu: [
        { label: `增大（当前 ${fontSize}px）`, accelerator: 'CmdOrCtrl+]', click: () => setLyricsFontSize(fontSize + 2) },
        { label: '减小', accelerator: 'CmdOrCtrl+[', click: () => setLyricsFontSize(fontSize - 2) },
        { label: '恢复默认 36px', click: () => setLyricsFontSize(36) }
      ]
    },
    { type: 'separator' },
    { label: '显示播放器', click: () => showMainWindow() },
    { label: '关闭桌面歌词', click: () => hideLyricsWindow() }
  ]
  Menu.buildFromTemplate(template).popup({ window: win })
}

export function getLyricsWindow(): BrowserWindow | null {
  return win
}
