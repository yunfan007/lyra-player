import { BrowserWindow, app, screen, shell } from 'electron'
import { join } from 'node:path'
import { getSettings, getWindowState, setWindowState } from './services/settings'
import { DEFAULT_WINDOW_STATE } from '@shared/constants'

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

let mainWindow: BrowserWindow | null = null
let saveTimer: NodeJS.Timeout | null = null
/** 只有「真的要退出」时才允许窗口真的关掉；用户点 × 只是收进托盘 */
let quitting = false
/** 建窗口那一刻的边框形态：设置里改了要下次启动才生效，界面据此决定画不画自绘标题栏 */
let frameIsNative = false

/** 窗口/任务栏图标：打包后在 resources 下，开发时取仓库里的 build/icon.png */
function appIcon(): string {
  return app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(__dirname, '../../build/icon.png')
}

/** 托盘要的是小尺寸位图：nativeImage 不认 ICO，所以用脚本额外出的 16/32 PNG */
export function trayIconPath(size: 16 | 32): string {
  return app.isPackaged
    ? join(process.resourcesPath, `tray-${size}.png`)
    : join(__dirname, `../../build/tray-${size}.png`)
}

export function markQuitting(): void {
  quitting = true
}

/**
 * 还原上次的窗口位置：存过位置就找那块屏幕来夹，副屏（甚至负坐标）也不会被拽回主屏；
 * 那块屏幕已经不在了就退回主屏居中。
 */
function clampedBounds(): { width: number; height: number; x?: number; y?: number } {
  const state = getWindowState()
  const primary = screen.getPrimaryDisplay().workArea
  const saved =
    typeof state.x === 'number' && typeof state.y === 'number'
      ? { x: state.x, y: state.y, width: state.width || DEFAULT_WINDOW_STATE.width, height: state.height || DEFAULT_WINDOW_STATE.height }
      : null
  const area = saved
    ? screen.getDisplayMatching(saved).workArea
    : screen.getDisplayMatching({
        x: Math.round(primary.x + (primary.width - DEFAULT_WINDOW_STATE.width) / 2),
        y: Math.round(primary.y + (primary.height - DEFAULT_WINDOW_STATE.height) / 2),
        width: DEFAULT_WINDOW_STATE.width,
        height: DEFAULT_WINDOW_STATE.height
      }).workArea

  const width = Math.min(Math.max(state.width || DEFAULT_WINDOW_STATE.width, 1024), area.width)
  const height = Math.min(Math.max(state.height || DEFAULT_WINDOW_STATE.height, 640), area.height)
  const x = saved ? Math.min(Math.max(saved.x, area.x), area.x + area.width - width) : undefined
  const y = saved ? Math.min(Math.max(saved.y, area.y), area.y + area.height - height) : undefined
  return { width, height, x, y }
}

/** 窗口尺寸变化时落库：退出路径上要立刻写，定时器可能等不到 */
function persistBoundsNow(win: BrowserWindow): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (win.isDestroyed()) return
  if (win.isMaximized()) {
    setWindowState({ ...getWindowState(), maximized: true })
    return
  }
  setWindowState({ ...win.getBounds(), maximized: false })
}

/** 拖动/缩放时合并写入：400ms 内的连续事件只落库一次，避免频繁写 SQLite。 */
function persistBounds(win: BrowserWindow): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    if (win.isDestroyed()) return
    const maximized = win.isMaximized()
    if (maximized) {
      const state = getWindowState()
      setWindowState({ ...state, maximized: true })
      return
    }
    const bounds = win.getBounds()
    setWindowState({ ...bounds, maximized: false })
  }, 400)
}

/** 托盘、第二个实例、任务栏点击都走这里：从任何隐藏/最小化状态回到前台 */
export function showMainWindow(): void {
  const win = mainWindow
  if (!win || win.isDestroyed()) {
    createMainWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
}

export function toggleMainWindow(): void {
  const win = mainWindow
  if (!win || win.isDestroyed()) {
    createMainWindow()
    return
  }
  if (win.isVisible() && !win.isMinimized()) win.hide()
  else showMainWindow()
}

export function isMainWindowVisible(): boolean {
  const win = mainWindow
  return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized())
}

/**
 * 创建主窗口。
 *
 * 安全基线：sandbox + contextIsolation + 禁用 nodeIntegration + devTools:false，
 * 渲染进程只能通过 preload 暴露的白名单 API 与主进程通信。
 * `show:false` 等到 ready-to-show 再显示，避免白屏闪一下。
 */
export function createMainWindow(): BrowserWindow {
  const settings = getSettings()
  const bounds = clampedBounds()
  const state = getWindowState()
  const workArea = screen.getDisplayMatching({
    x: bounds.x ?? 0,
    y: bounds.y ?? 0,
    width: bounds.width,
    height: bounds.height
  }).workArea
  // 小屏 + 高缩放的机器上，1024 的最小宽度会把窗口顶出屏幕：最小尺寸跟着工作区收
  const minWidth = Math.min(1024, workArea.width)
  const minHeight = Math.min(640, workArea.height)
  frameIsNative = settings.nativeFrame

  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth,
    minHeight,
    show: false,
    frame: settings.nativeFrame,
    icon: appIcon(),
    backgroundColor: '#12141a',
    title: 'Lyra',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      // 调试统一走 TestMode，不给开发者工具留口子
      devTools: false,
      // 窗口收进托盘后仍要继续出声、继续把播放状态写给系统媒体面板，
      // 所以不能让隐藏的渲染进程被降频。
      backgroundThrottling: false
    }
  })

  mainWindow = win

  if (state.maximized) win.maximize()

  win.once('ready-to-show', () => {
    win.show()
  })

  win.on('resize', () => persistBounds(win))
  win.on('move', () => persistBounds(win))
  win.on('close', (event) => {
    if (quitting || !getSettings().closeToTray) {
      // 真正退出时没有下一帧，必须当场写，不能等 400ms 的合并定时器
      persistBoundsNow(win)
      return
    }
    // 收进托盘：窗口只是藏起来，音频、队列、系统媒体面板都保持原样
    persistBoundsNow(win)
    event.preventDefault()
    win.hide()
  })

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // 页面加载失败时窗口默认永远不显示：给一张看得懂的说明页，至少能告诉用户发生了什么
  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return
    console.error('[lyra] 界面加载失败', code, description, url)
    const html = `<!doctype html><meta charset="utf-8"><title>Lyra</title>
      <body style="margin:0;background:#12141a;color:#e8e6e1;font:14px/1.7 'Segoe UI',system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh">
      <div style="max-width:520px;padding:32px">
        <h1 style="font-size:18px;margin:0 0 12px">界面没能加载出来</h1>
        <p style="color:#a5a29b;margin:0 0 16px">错误 ${code}：${escapeHtml(description)}</p>
        <p style="color:#a5a29b;margin:0 0 16px">安装文件可能不完整，或者被安全软件拦截。请重新安装 Lyra；如果仍然不行，把这段错误信息发到反馈里。</p>
        <p style="color:#6f6c66;font-size:12px;word-break:break-all">${escapeHtml(url)}</p>
      </div></body>`
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => undefined)
    if (!win.isDestroyed()) win.show()
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) void win.loadURL(devUrl)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))

  return win
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

/** 当前窗口是不是原生边框（建窗时决定）——界面据此决定画不画自绘标题栏 */
export function isNativeFrame(): boolean {
  return frameIsNative
}

/**
 * 往主窗口发消息。窗口没了/正在销毁时静默跳过：
 * 对已销毁的 BrowserWindow 取 webContents 会抛错，扫描、转码回调这类
 * 「后台还在跑」的路径不该因此整条断掉。
 */
export function sendToMain(channel: string, payload: unknown): void {
  const win = mainWindow
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  win.webContents.send(channel, payload)
}
