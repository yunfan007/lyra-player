import { BrowserWindow, app, shell } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CH, type UiCommand } from '@shared/channels'
import {
  hasTestModeFlag,
  parseAuthority,
  type AuthorityInfo,
  type LogEntry,
  type LogLevel,
  type LogSource,
  type TestModeAction,
  type TestModeActionResult,
  type TestModeSnapshot,
  type TestModeStatus
} from '@shared/testmode'
import type { PlayerSnapshot } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/constants'
import { getFfmpegStatus } from './ffmpeg'
import { hasNativeSniff } from './native-sniff'
import { getSettings, setSettings } from './settings'
import {
  clearLibrary,
  countFavorites,
  countTracks,
  getTrack,
  listPlaylists,
  listScanFolders,
  listUnsupported
} from './library'
import type { ExtensionHost } from './extensions'
import { getMainWindow } from '../window'
import { isLyricsWindowOpen, setLyricsLocked, toggleLyricsWindow } from '../lyrics-window'

interface Deps {
  extensions: ExtensionHost
  isScanning: () => boolean
  startScan: (folderId?: number) => void
  cancelScan: () => void
}

const MAX_LOGS = 3000

/**
 * TestMode：一切「想看看里面发生了什么」的事情都收在这里。
 *
 * 它替掉了 Electron 自带的开发者工具 —— 那些东西默认谁都打得开，
 * 而 TestMode 要先过 Authority 校验：程序目录里有这份文件，才谈得上调试。
 */
class TestModeRuntime {
  private status: TestModeStatus = {
    active: false,
    reason: '',
    user: '',
    id: '',
    path: '',
    keyTail: '',
    startedAt: 0,
    argv: []
  }

  private deps: Deps | null = null
  private logs: LogEntry[] = []
  private seq = 0
  private player: PlayerSnapshot | null = null
  private info: AuthorityInfo | null = null
  private patched = false
  private originalConsole: { log: typeof console.log; warn: typeof console.warn; error: typeof console.error } | null =
    null

  isActive(): boolean {
    return this.status.active
  }

  getStatus(): TestModeStatus {
    return { ...this.status, argv: [...this.status.argv] }
  }

  getInfo(): AuthorityInfo | null {
    return this.info ? { ...this.info } : null
  }

  configure(deps: Deps): void {
    this.deps = deps
  }

  setPlayerSnapshot(snapshot: PlayerSnapshot): void {
    this.player = snapshot
  }

  /** 程序目录：打包后是 exe 旁边，开发时是仓库根；便携版要认启动器给的真实目录 */
  private appDir(): string {
    const portable = process.env['PORTABLE_EXECUTABLE_DIR']
    if (portable) return portable
    return app.isPackaged ? dirname(app.getPath('exe')) : process.cwd()
  }

  init(): void {
    const argv = process.argv.slice(1)
    const wanted = hasTestModeFlag(argv)
    const path = join(this.appDir(), 'Authority')
    const base: TestModeStatus = {
      active: false,
      reason: '',
      user: '',
      id: '',
      path,
      keyTail: '',
      startedAt: 0,
      argv
    }

    if (!wanted) {
      // 没带参数就什么都不装：不接管 console、不留环，普通用户零负担
      this.status = base
      return
    }

    this.captureConsole()
    this.record('log', 'main', '检测到 TestMode 启动参数，开始校验 Authority')

    if (!existsSync(path)) {
      this.status = { ...base, reason: `程序目录里没有 Authority 文件（${path}）` }
      this.record('warn', 'main', `TestMode 未启用：${this.status.reason}`)
      return
    }

    try {
      const raw = readFileSync(path, 'utf8')
      const check = parseAuthority(raw)
      if (!check.ok) {
        this.status = { ...base, reason: check.reason }
        this.record('warn', 'main', `TestMode 未启用：${check.reason}`)
        return
      }
      this.info = check.info
      this.status = {
        ...base,
        active: true,
        user: check.info.user,
        id: check.info.id,
        keyTail: check.info.key.slice(-4),
        startedAt: Date.now(),
        reason: ''
      }
      this.record('log', 'main', `TestMode 已启用：${check.info.user}（ID ${check.info.id}）`)
    } catch (err) {
      this.status = { ...base, reason: `Authority 读取失败：${(err as Error).message}` }
      this.record('error', 'main', this.status.reason)
    }
  }

  // ---------- 日志环 ----------

  private captureConsole(): void {
    if (this.patched) return
    this.patched = true
    const origin = { log: console.log, warn: console.warn, error: console.error }
    this.originalConsole = origin
    const wrap =
      (level: LogLevel, fn: typeof console.log) =>
      (...args: unknown[]): void => {
        fn.apply(console, args)
        this.record(level, 'main', args.map((a) => this.stringify(a)).join(' '))
      }
    console.log = wrap('log', origin.log)
    console.warn = wrap('warn', origin.warn)
    console.error = wrap('error', origin.error)
  }

  private stringify(value: unknown): string {
    if (typeof value === 'string') return value
    if (value instanceof Error) return `${value.name}: ${value.message}`
    try {
      const seen = new WeakSet<object>()
      return (
        JSON.stringify(value, (_key, item: unknown) => {
          if (typeof item === 'object' && item !== null) {
            if (seen.has(item)) return '[循环引用]'
            seen.add(item)
          }
          if (typeof item === 'bigint') return `${item.toString()}n`
          return item
        }) ?? String(value)
      )
    } catch {
      return String(value)
    }
  }

  record(level: LogLevel, source: LogSource, text: string): LogEntry | null {
    const clean = text.replace(/\s+$/g, '')
    if (!clean) return null
    const entry: LogEntry = { id: (this.seq += 1), at: Date.now(), level, source, text: clean.slice(0, 4000) }
    this.logs.push(entry)
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS)
    if (this.status.active) {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) win.webContents.send(CH.testModeLog, entry)
    }
    return entry
  }

  /** 渲染进程的 console / 未捕获错误都灌进同一条日志流，一处能看全 */
  recordFromRenderer(level: LogLevel, text: string): void {
    this.record(level, 'renderer', text)
  }

  readLogs(): LogEntry[] {
    return [...this.logs]
  }

  clearLogs(): void {
    this.logs = []
  }

  // ---------- 快照 ----------

  buildSnapshot(): TestModeSnapshot {
    const settings = getSettings()
    const memory = process.memoryUsage()
    const main = getMainWindow()
    const ffmpeg = getFfmpegStatus()
    const player = this.player

    return {
      app: {
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        platform: process.platform,
        arch: process.arch,
        uptimeSec: Math.round(process.uptime()),
        packaged: app.isPackaged,
        exeDir: this.appDir(),
        userData: app.getPath('userData'),
        cwd: process.cwd()
      },
      memory: {
        rssMb: Math.round((memory.rss / 1024 / 1024) * 10) / 10,
        heapUsedMb: Math.round((memory.heapUsed / 1024 / 1024) * 10) / 10,
        heapTotalMb: Math.round((memory.heapTotal / 1024 / 1024) * 10) / 10
      },
      player: {
        trackId: player?.trackId ?? null,
        title: player?.title ?? '',
        artist: player?.artist ?? '',
        album: player?.album ?? '',
        playing: player?.playing ?? false,
        positionMs: player?.positionMs ?? 0,
        durationMs: player?.durationMs ?? 0,
        volume: settings.volume,
        queueMode: settings.queueMode
      },
      library: {
        audio: countTracks('audio'),
        video: countTracks('video'),
        favorites: countFavorites(),
        folders: listScanFolders().length,
        scanning: this.deps?.isScanning() ?? false,
        unsupported: listUnsupported().length,
        playlists: listPlaylists().length
      },
      windows: {
        mainVisible: Boolean(main && !main.isDestroyed() && main.isVisible()),
        mainMaximized: main?.isMaximized() ?? false,
        lyricsOpen: isLyricsWindowOpen(),
        lyricsLocked: settings.desktopLyrics.locked,
        lyricsFontSize: settings.desktopLyrics.fontSize
      },
      extensions: (this.deps?.extensions.list() ?? []).map((ext) => ({
        id: ext.id,
        name: ext.name,
        enabled: ext.enabled,
        status: ext.status,
        errors: ext.errors,
        lastError: ext.lastError
      })),
      ffmpeg: { available: ffmpeg.ffmpeg.available, path: ffmpeg.ffmpeg.path, version: ffmpeg.ffmpeg.version },
      native: { sniff: hasNativeSniff() },
      testmode: this.getStatus()
    }
  }

  // ---------- 动作 ----------

  async perform(action: TestModeAction, payload?: unknown): Promise<TestModeActionResult> {
    if (!this.status.active) return { ok: false, message: 'TestMode 未启用' }
    const deps = this.deps

    switch (action) {
      case 'scan': {
        if (!deps) return { ok: false, message: '扫描服务还没就绪' }
        if (deps.isScanning()) return { ok: false, message: '正在扫描，先别叠加' }
        if (!listScanFolders().length) return { ok: false, message: '还没有音乐文件夹' }
        deps.startScan()
        return { ok: true, message: '已开始全量扫描' }
      }
      case 'cancel-scan':
        deps?.cancelScan()
        return { ok: true, message: '已请求取消扫描' }
      case 'clear-library':
        clearLibrary()
        return { ok: true, message: '曲库索引已清空（音频文件没动）' }
      case 'reset-settings':
        setSettings(DEFAULT_SETTINGS)
        return { ok: true, message: '设置已恢复默认（下次界面刷新生效）' }
      case 'reload-window': {
        const win = getMainWindow()
        if (!win) return { ok: false, message: '主窗口不在' }
        win.webContents.reload()
        return { ok: true, message: '主窗口已重载' }
      }
      case 'open-userdata': {
        const err = await shell.openPath(app.getPath('userData'))
        return err ? { ok: false, message: err } : { ok: true, message: '已打开用户数据目录' }
      }
      case 'open-app-dir': {
        const err = await shell.openPath(this.appDir())
        return err ? { ok: false, message: err } : { ok: true, message: '已打开程序目录' }
      }
      case 'export-report': {
        const target = join(app.getPath('userData'), `testmode-report-${Date.now()}.json`)
        const body = { snapshot: this.buildSnapshot(), logs: this.logs }
        writeFileSync(target, JSON.stringify(body, null, 2), 'utf8')
        shell.showItemInFolder(target)
        return { ok: true, message: `报告已导出：${target}` }
      }
      case 'collect-garbage': {
        const gc = (globalThis as { gc?: () => void }).gc
        if (!gc) return { ok: false, message: '这次启动没开 --expose-gc，手动 GC 用不了' }
        gc()
        return { ok: true, message: '已执行一次垃圾回收' }
      }
      case 'reveal-current': {
        const trackId = this.player?.trackId
        if (!trackId) return { ok: false, message: '当前没有在播放的曲目' }
        const track = getTrack(trackId)
        if (!track) return { ok: false, message: '曲库里找不到这首歌' }
        shell.showItemInFolder(track.path)
        return { ok: true, message: '已在资源管理器里定位文件' }
      }
      case 'lyrics-toggle':
        toggleLyricsWindow()
        return { ok: true, message: isLyricsWindowOpen() ? '桌面歌词已打开' : '桌面歌词已关闭' }
      case 'lyrics-lock': {
        const locked = getSettings().desktopLyrics.locked
        setLyricsLocked(!locked)
        return { ok: true, message: locked ? '桌面歌词已解锁' : '桌面歌词已锁定（鼠标穿透）' }
      }
      case 'window-show': {
        const win = getMainWindow()
        if (!win) return { ok: false, message: '主窗口不在' }
        win.show()
        win.focus()
        return { ok: true, message: '主窗口已唤出' }
      }
      case 'window-hide': {
        const win = getMainWindow()
        if (!win) return { ok: false, message: '主窗口不在' }
        win.hide()
        return { ok: true, message: '主窗口已收进托盘' }
      }
      case 'extensions-reload': {
        if (!deps) return { ok: false, message: '扩展服务还没就绪' }
        const list = deps.extensions.list()
        for (const ext of list) {
          if (ext.enabled) await deps.extensions.reload(ext.id)
        }
        return { ok: true, message: `已重载 ${list.filter((e) => e.enabled).length} 个已启用的扩展` }
      }
      case 'extensions-disable-all': {
        if (!deps) return { ok: false, message: '扩展服务还没就绪' }
        const list = deps.extensions.list()
        for (const ext of list) {
          if (ext.enabled) await deps.extensions.setEnabled(ext.id, false)
        }
        return { ok: true, message: `已停用 ${list.length} 个扩展` }
      }
      case 'clear-logs':
        this.clearLogs()
        return { ok: true, message: '日志已清空' }
      case 'marker': {
        const label = typeof payload === 'string' && payload.trim() ? payload.trim() : '手动标记'
        this.record('log', 'main', `—— ${label} ——`)
        return { ok: true, message: '已插入标记' }
      }
      case 'ui-command': {
        const command = String(payload ?? '')
        const win = getMainWindow()
        if (!win) return { ok: false, message: '主窗口不在' }
        win.webContents.send(CH.uiCommand, command as UiCommand)
        return { ok: true, message: `已模拟界面命令：${command}` }
      }
      default:
        return { ok: false, message: `不认识的动作：${String(action)}` }
    }
  }

  /** 退出前把 console 还原，避免影响 before-quit 里的日志 */
  restore(): void {
    if (this.originalConsole) {
      console.log = this.originalConsole.log
      console.warn = this.originalConsole.warn
      console.error = this.originalConsole.error
    }
  }

  /** 给启动早期用的：窗口还没建好时也要能往日志里丢一条 */
  note(text: string): void {
    this.record('log', 'main', text)
  }

  windowCount(): number {
    return BrowserWindow.getAllWindows().length
  }

  /** 读 Authority 原文（只在 TestMode 页面里给人对着看错在哪） */
  async readAuthority(): Promise<string> {
    if (!this.status.path) return ''
    try {
      return await readFile(this.status.path, 'utf8')
    } catch {
      return ''
    }
  }
}

export const testMode = new TestModeRuntime()
