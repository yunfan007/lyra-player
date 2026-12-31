import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron'
import { mkdirSync, promises as fsp } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { settingsSchema, transcodeSchema } from '@shared/settings-schema'
import type {
  AppSettings,
  LyricsWindowData,
  PlayerSnapshot,
  ScanProgress,
  SourceTrackResult,
  TrackQuery,
  TranscodeOptions,
  WindowState
} from '@shared/types'
import { CH, type MenuGroup, type UiCommand } from '@shared/channels'
import { getFfmpegStatus } from './services/ffmpeg'
import { ingestSingleFile } from './services/scanner'
import { takeOpenFiles } from './services/open-files'
import { audioInfoNative } from './services/native-sniff'
import { getSettings, setSettings } from './services/settings'
import { clearAllDecoded } from './services/format-resolvers'
import {
  addScanFolder,
  addTracksToPlaylist,
  clearLibrary,
  countTracks,
  createPlaylist,
  deleteTracksByIds,
  getPlaylistTracks,
  getTrack,
  listAlbums,
  listArtists,
  listFolders,
  listPlaylists,
  listScanFolders,
  listTracks,
  listUnsupported,
  markPlayed,
  removePlaylist,
  removeScanFolder,
  removeTrackFromPlaylist,
  renamePlaylist,
  reorderPlaylist,
  setFavorite,
  countFavorites
} from './services/library'
import { findLyricsForTrack, readLyricsFile } from './services/metadata'
import { readSubtitle } from './services/subtitles'
import { TranscodeQueue } from './services/transcode'
import type { ExtensionHost } from './services/extensions'
import { SourceDownloadManager } from './services/source-downloads'
import { getMainWindow, isNativeFrame, sendToMain } from './window'
import {
  broadcastLyricsData,
  hideLyricsWindow,
  isLyricsWindowOpen,
  popupLyricsMenu,
  setLyricsFontSize,
  setLyricsLocked,
  startLyricsDrag,
  stopLyricsDrag,
  syncLyricsConfig,
  syncLyricsWindowState,
  toggleLyricsWindow
} from './lyrics-window'
import { updateTrayState } from './tray'
import { setMenuState, popupMenu, buildApplicationMenu } from './menu'
import { Menu } from 'electron'
import { testMode } from './services/testmode'
import type { TestModeAction } from '@shared/testmode'

/**
 * 主进程 IPC 总入口。
 *
 * 所有 `handle` 都要把参数当成不可信输入：设置与转码走 zod 校验，数量/路径类
 * 在服务层再做边界检查。渲染层拿不到 Node，只能通过这里列出的通道做事。
 *
 * 约定：
 * - `handle` 用于一问一答，抛错会被 Electron 包成 rejected promise；
 * - `on` 用于单向通知（窗口控制、歌词窗拖动、播放状态回传），不返回值；
 * - 事件来源统一用 `senderWindow` 定位，避免多窗口时弹到错误父窗口上。
 */

interface Ctx {
  extensions: ExtensionHost
  isScanning: () => boolean
  startScan: (folderId?: number) => void
  cancelScan: () => void
}


function senderWindow(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender)
}

/**
 * 弹窗的父窗口必须是「还活着」的窗口：渲染进程崩溃、窗口被销毁之后再拿旧引用去
 * showOpenDialog，Electron 会直接抛 "Object has been destroyed"，调用方只能干等。
 */
function dialogParent(win: BrowserWindow | null): BrowserWindow | null {
  return win && !win.isDestroyed() ? win : null
}

function showOpenDialogSafe(
  win: BrowserWindow | null,
  options: Electron.OpenDialogOptions
): Promise<Electron.OpenDialogReturnValue> {
  const parent = dialogParent(win)
  return parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)
}

function showMessageBoxSafe(
  win: BrowserWindow | null,
  options: Electron.MessageBoxOptions
): Promise<Electron.MessageBoxReturnValue> {
  const parent = dialogParent(win)
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)
}

/**
 * 注册全部通道。只应在 app ready 后调用一次；重复注册会抛
 * "Attempted to register a second handler"。
 */
export function registerIpc(ctx: Ctx): void {
  // 队列在主进程里跑，进度通过事件推给界面；关窗后任务仍继续。
  const queue = new TranscodeQueue((job) => {
    sendToMain(CH.transcodeProgress, job)
  })

  // ---------- 设置 ----------
  ipcMain.handle(CH.settingsGet, () => getSettings())
  ipcMain.handle(CH.settingsSet, (_e, patch: unknown) => {
    const parsed = settingsSchema.parse(patch ?? {})
    const next = setSettings(parsed as Partial<AppSettings>)
    // 强调色、字体、锁定都可能从设置页改：歌词窗是独立页面，得主动推一份新配置
    syncLyricsWindowState()
    syncLyricsConfig()
    return next
  })

  // ---------- 曲库 ----------
  ipcMain.handle(CH.libraryFolders, () => listScanFolders())
  ipcMain.handle(CH.libraryAddFolders, async (event) => {
    const win = senderWindow(event)
    const result = await showOpenDialogSafe(win, {
      title: '选择音乐文件夹',
      properties: ['openDirectory', 'multiSelections']
    })
    if (result.canceled) return listScanFolders()
    for (const path of result.filePaths) addScanFolder(path)
    ctx.startScan()
    return listScanFolders()
  })
  ipcMain.handle(CH.libraryRemoveFolder, (_e, path: string) => {
    removeScanFolder(path)
    return listScanFolders()
  })
  ipcMain.handle(CH.libraryScan, (_e, folderId?: number) => {
    if (ctx.isScanning()) return { started: false }
    ctx.startScan(folderId)
    return { started: true }
  })
  ipcMain.handle(CH.libraryCancelScan, () => {
    ctx.cancelScan()
    return true
  })
  ipcMain.handle(CH.libraryQuery, (_e, query: TrackQuery) => listTracks(query ?? {}))
  ipcMain.handle(CH.libraryCount, (_e, kind?: 'audio' | 'video') => countTracks(kind))
  ipcMain.handle(CH.libraryAlbums, () => listAlbums())
  ipcMain.handle(CH.libraryArtists, () => listArtists())
  ipcMain.handle(CH.libraryTrack, (_e, id: number) => getTrack(id))
  ipcMain.handle(CH.libraryMarkPlayed, (_e, id: number) => {
    markPlayed(id)
    // 扩展的 library.on('played') 事件：先让界面拿到调用结果，再异步式地通知扩展
    try {
      ctx.extensions.emitLibraryEvent('played', { id })
    } catch (err) {
      console.error('[extensions] played 事件处理失败', err)
    }
    return true
  })
  ipcMain.handle(CH.librarySetFavorite, (_e, id: number, favorite: boolean) =>
    setFavorite(id, Boolean(favorite))
  )
  ipcMain.handle(CH.libraryFavoritesCount, () => countFavorites())
  ipcMain.handle(CH.libraryRemoveTracks, (_e, ids: number[]) => {
    deleteTracksByIds(ids)
    return true
  })
  ipcMain.handle(CH.libraryUnsupported, () => listUnsupported())
  ipcMain.handle(CH.libraryTree, () => listFolders())
  // 双击文件/命令行打开的单个文件：走与扫描相同的解析链后入库，由渲染层立即播放
  ipcMain.handle(CH.libraryIngestFile, async (_e, filePath: string) => {
    if (typeof filePath !== 'string' || !filePath) return { ok: false, error: '文件路径无效' }
    try {
      const track = await ingestSingleFile(filePath)
      return { ok: true, track }
    } catch (err) {
      return { ok: false, error: (err as Error).message || '无法解析该文件' }
    }
  })
  ipcMain.handle(CH.libraryClear, () => {
    // 扫描线程还在跑时清库，后面几批结果会把刚清掉的索引又写回来
    if (ctx.isScanning()) throw new Error('正在扫描曲库，请先停止扫描再清空')
    clearLibrary()
    // 曲库索引清空后，扩展解码缓存也一起清掉；下次扫描会按当前扩展重新解码
    clearAllDecoded()
    return true
  })

  // ---------- 歌单 ----------
  ipcMain.handle(CH.playlistsList, () => listPlaylists())
  ipcMain.handle(CH.playlistsCreate, (_e, name: string) => createPlaylist(name))
  ipcMain.handle(CH.playlistsRename, (_e, id: number, name: string) => {
    renamePlaylist(id, name)
    return true
  })
  ipcMain.handle(CH.playlistsRemove, (_e, id: number) => {
    removePlaylist(id)
    return true
  })
  ipcMain.handle(CH.playlistsItems, (_e, id: number) => getPlaylistTracks(id))
  ipcMain.handle(CH.playlistsAddTracks, (_e, id: number, trackIds: number[]) =>
    addTracksToPlaylist(id, trackIds)
  )
  ipcMain.handle(CH.playlistsRemoveItem, (_e, id: number, trackId: number) => {
    removeTrackFromPlaylist(id, trackId)
    return true
  })
  ipcMain.handle(CH.playlistsReorder, (_e, id: number, ordered: number[]) => {
    reorderPlaylist(id, ordered)
    return true
  })
  ipcMain.handle(CH.playlistsImport, async (event) => {
    const win = senderWindow(event)
    const result = await showOpenDialogSafe(win, {
      title: '导入 m3u 歌单',
      filters: [{ name: 'M3U 歌单', extensions: ['m3u', 'm3u8'] }],
      properties: ['openFile']
    })
    if (result.canceled || !result.filePaths[0]) return { ok: false, message: '已取消' }
    const file = result.filePaths[0]
    const stat = await fsp.stat(file)
    if (stat.size > 10 * 1024 * 1024) return { ok: false, message: '歌单文件超过 10 MB，已取消导入' }
    const raw = await fsp.readFile(file, 'utf8')
    const lines = raw
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
    const name = basename(file).replace(/\.m3u8?$/i, '')
    const playlist = createPlaylist(name)
    const ids: number[] = []
    // listTracks 单页上限 20000：曲库再大也要翻页，否则 2 万首之后的行永远匹配不上
    const byPath = new Map<string, number>()
    const PAGE = 20000
    for (let offset = 0; ; offset += PAGE) {
      const page = listTracks({ limit: PAGE, offset })
      for (const track of page.items) byPath.set(track.path.toLowerCase(), track.id)
      if (!page.items.length || offset + page.items.length >= page.total) break
    }
    for (const line of lines) {
      // 导出的 m3u 常用相对路径：相对的是歌单文件所在目录，不是程序工作目录
      const normalized = line.replace(/\\/g, '/')
      const absolute = isAbsolute(normalized) ? normalized : resolve(dirname(file), normalized)
      const id = byPath.get(absolute.toLowerCase())
      if (id) ids.push(id)
    }
    if (!ids.length) {
      // 不留下一个空歌单：用户看到「导入成功」却什么都没有，比直接说没匹配更糟
      removePlaylist(playlist.id)
      return { ok: false, message: `没有匹配到已入库曲目（歌单里共 ${lines.length} 行）` }
    }
    const uniqueIds = [...new Set(ids)]
    addTracksToPlaylist(playlist.id, uniqueIds)
    return {
      ok: true,
      message: `导入 ${uniqueIds.length} 首（共 ${lines.length} 行）`,
      id: playlist.id
    }
  })

  // ---------- 转码 ----------
  // 入队前先过 schema：码率、声道、模板都来自表单，不能直接进 ffmpeg 参数。
  ipcMain.handle(CH.transcodeStatus, () => getFfmpegStatus(true))
  ipcMain.handle(CH.transcodeEnqueue, (_e, trackIds: number[], options: TranscodeOptions) => {
    const parsed = transcodeSchema.parse(options)
    return queue.enqueue(trackIds, parsed as TranscodeOptions)
  })
  ipcMain.handle(CH.transcodeList, () => queue.list())
  ipcMain.handle(CH.transcodeCancel, (_e, id: string) => {
    queue.cancel(id)
    return true
  })
  ipcMain.handle(CH.transcodeCancelAll, () => {
    queue.cancelAll()
    return true
  })
  ipcMain.handle(CH.transcodeClear, () => {
    queue.clearFinished()
    return queue.list()
  })

  /** 音源下载目录：设置里留空就落在系统音乐目录下的「Lyra 下载」，用户可随时改到任意文件夹 */
  const defaultSourceDir = (): string => join(app.getPath('music'), 'Lyra 下载')
  const effectiveSourceDir = (): string => getSettings().sourceDownloadDir.trim() || defaultSourceDir()
  const sourceDownloads = new SourceDownloadManager(
    (job) => sendToMain(CH.sourcesProgress, job),
    (providerKey, item, signal) => ctx.extensions.resolveSource(providerKey, item, signal),
    effectiveSourceDir,
    ingestSingleFile
  )

  // ---------- 扩展 ----------
  ipcMain.handle(CH.extensionsList, () => ctx.extensions.list())
  ipcMain.handle(CH.extensionsThemes, () => ctx.extensions.themes())
  ipcMain.handle(CH.extensionsRunTrackCommand, (_e, extId: string, commandId: string, track: Record<string, unknown>) => {
    ctx.extensions.runTrackCommand(String(extId), String(commandId), track ?? {})
    return true
  })

  // ---------- 扩展音源 ----------
  ipcMain.handle(
    CH.sourcesSearch,
    async (_e, providerKey: string, keyword: string, offset?: number, limit?: number) => {
      const key = String(providerKey ?? '')
      try {
        const items = await ctx.extensions.searchSource(key, String(keyword ?? ''), Number(offset) || 0, Number(limit) || 20)
        return { ok: true, providerKey: key, items, message: items.length ? `找到 ${items.length} 条候选` : '没有匹配的候选' }
      } catch (err) {
        return {
          ok: false,
          providerKey: key,
          items: [],
          message: (err as Error).message || '搜索失败'
        }
      }
    }
  )
  ipcMain.handle(CH.sourcesDownload, (_e, providerKey: string, item: SourceTrackResult) => {
    const key = String(providerKey ?? '')
    const provider = ctx.extensions.sources().find((entry) => entry.key === key)
    if (!provider) throw new Error('音源提供者不存在或对应扩展已停用')
    return sourceDownloads.start(key, item, provider.name)
  })
  ipcMain.handle(CH.sourcesCancel, (_e, id: string) => sourceDownloads.cancel(String(id)))
  ipcMain.handle(CH.sourcesClear, () => sourceDownloads.clearFinished())
  ipcMain.handle(CH.sourcesJobs, () => sourceDownloads.list())
  ipcMain.handle(CH.sourcesInfo, () => ({
    downloadDir: effectiveSourceDir(),
    defaultDownloadDir: defaultSourceDir()
  }))
  ipcMain.handle(CH.sourcesOpenDir, async () => {
    const dir = effectiveSourceDir()
    try {
      mkdirSync(dir, { recursive: true })
      const error = await shell.openPath(dir)
      return !error
    } catch {
      return false
    }
  })
  ipcMain.handle(CH.extensionsImport, async (event) => {
    const win = senderWindow(event)
    const result = await showOpenDialogSafe(win, {
      title: '选择插件目录（含 manifest.json）',
      properties: ['openDirectory']
    })
    if (result.canceled || !result.filePaths[0]) return { ok: false, message: '已取消' }
    const res = await ctx.extensions.import(result.filePaths[0])
    return res
  })
  ipcMain.handle(CH.extensionsToggle, async (_e, id: string, enabled: boolean) => {
    await ctx.extensions.setEnabled(id, enabled)
    return ctx.extensions.list()
  })
  ipcMain.handle(CH.extensionsReload, async (_e, id: string) => {
    await ctx.extensions.reload(id)
    return ctx.extensions.list()
  })
  ipcMain.handle(CH.extensionsRemove, async (_e, id: string) => {
    await ctx.extensions.remove(id)
    return ctx.extensions.list()
  })
  ipcMain.handle(CH.extensionsOpenDir, () => {
    ctx.extensions.openDir()
    return true
  })

  // ---------- 歌词 ----------
  // 顺序：同目录/记录里的本地歌词优先，没有再问扩展；扩展失败时服务层内部会兜底。
  ipcMain.handle(CH.lyricsRead, async (_e, trackId: number) => {
    const track = getTrack(trackId)
    if (!track) return null
    const local = await findLyricsForTrack(track.path, track.lyricsPath)
    if (local) return local
    return ctx.extensions.requestLyrics({
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: track.durationMs
    })
  })
  ipcMain.handle(CH.subtitleRead, async (_e, trackId: number) => {
    const track = getTrack(trackId)
    if (!track) return { kind: 'none', text: '' }
    return readSubtitle(track.path)
  })

  // ---------- 桌面歌词窗 ----------
  ipcMain.handle(CH.lyricsWindowStatus, () => ({
    open: isLyricsWindowOpen(),
    locked: getSettings().desktopLyrics.locked,
    fontSize: getSettings().desktopLyrics.fontSize
  }))
  ipcMain.handle(CH.lyricsWindowToggle, () => {
    toggleLyricsWindow()
    return isLyricsWindowOpen()
  })
  ipcMain.handle(CH.lyricsWindowLock, (_e, locked: boolean) => {
    setLyricsLocked(Boolean(locked))
    return true
  })
  ipcMain.handle(CH.lyricsWindowFont, (_e, size: number) => {
    setLyricsFontSize(Number(size) || 36)
    return true
  })
  ipcMain.on(CH.lyricsWindowClose, () => hideLyricsWindow())
  ipcMain.on(CH.lyricsWindowReady, () => syncLyricsConfig())
  ipcMain.on(CH.lyricsWindowDragStart, () => startLyricsDrag())
  ipcMain.on(CH.lyricsWindowDragEnd, () => stopLyricsDrag())
  ipcMain.on(CH.lyricsWindowMenu, () => popupLyricsMenu())
  ipcMain.on(CH.lyricsWindowCommand, (_e, action: string) => {
    if (typeof action !== 'string') return
    // 歌词窗不能直接碰播放引擎，所有指令都转给主界面；seek 额外带毫秒值，
    // 走单独的 payload 让 preload 能区分「跳到指定位置」和普通播放命令。
    if (action.startsWith('seek:')) {
      const position = Number(action.slice(5))
      if (!Number.isFinite(position) || position < 0) return
      getMainWindow()?.webContents.send(CH.playerCommand, { action: 'seek', value: position })
      return
    }
    getMainWindow()?.webContents.send(CH.playerCommand, { action })
  })
  ipcMain.on(CH.lyricsWindowData, (_e, payload: LyricsWindowData) => {
    // 只有主界面有播放引擎，歌词窗只是显示器：数据必须是主界面推来的
    if (!payload || typeof payload !== 'object') return
    broadcastLyricsData(payload)
  })

  // ---------- 其他 ----------
  ipcMain.handle(CH.dialogOpenFolder, async (event) => {
    const win = senderWindow(event)
    const result = await showOpenDialogSafe(win, {
      title: '选择文件夹',
      properties: ['openDirectory']
    })
    return result.canceled ? '' : result.filePaths[0] ?? ''
  })
  ipcMain.handle(CH.dialogOpenOutput, async (event) => {
    const win = senderWindow(event)
    const result = await showOpenDialogSafe(win, {
      title: '选择转码输出目录',
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled ? '' : result.filePaths[0] ?? ''
  })
  ipcMain.handle(
    CH.dialogConfirm,
    async (event, opts: { title: string; message: string; detail?: string; confirmLabel?: string }) => {
      const win = senderWindow(event)
      const result = await showMessageBoxSafe(win, {
        type: 'warning',
        buttons: [opts.confirmLabel ?? '确定', '取消'],
        defaultId: 1,
        cancelId: 1,
        title: opts.title,
        message: opts.message,
        detail: opts.detail,
        noLink: true
      })
      return result.response === 0
    }
  )
  ipcMain.handle(CH.shellReveal, (_e, path: string) => {
    shell.showItemInFolder(path)
    return true
  })

  // Windows 10/11 的 UserChoice 受哈希保护，程序不能替用户改默认值；
  // 只能打开系统「默认应用」页让用户确认一次（Win11 会把 Lyra 定位到当前页）。
  ipcMain.handle(CH.appOpenDefaultApps, async () => {
    try {
      await shell.openExternal('ms-settings:defaultapps?registeredAppUser=Lyra')
      return true
    } catch {
      return false
    }
  })
  ipcMain.on(CH.menuShow, (event, group: MenuGroup, x: number, y: number) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) popupMenu(group, win, x, y)
  })
  ipcMain.on(CH.playerState, (_e, snapshot: PlayerSnapshot) => {
    testMode.setPlayerSnapshot(snapshot)
    ctx.extensions.updatePlayerState(snapshot)
    setMenuState({ playing: snapshot.playing, hasTrack: Boolean(snapshot.trackId) })
    updateTrayState(snapshot)
    // 任务栏/Alt+Tab 里也能看出正在放哪首；自绘标题栏不受影响
    const win = getMainWindow()
    const title = snapshot.title ? `${snapshot.title} — Lyra` : 'Lyra'
    if (win && !win.isDestroyed() && win.getTitle() !== title) win.setTitle(title)
  })
  ipcMain.handle(CH.appInfo, () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    ffmpeg: getFfmpegStatus(),
    extensionsDir: ctx.extensions.getDir(),
    userData: app.getPath('userData'),
    /** 建窗时的边框形态：true 表示系统自带标题栏，界面就别再画一条自绘的 */
    nativeFrame: isNativeFrame(),
    // 只读快照；取不到时 available=false，设置页会隐藏这一行而不是报错。
    audio: audioInfoNative() ?? {
      available: false,
      name: '',
      id: '',
      channels: 0,
      sampleRate: 0,
      bitsPerSample: 0,
      error: '原生音频信息模块未加载'
    }
  }))

  // 渲染层就绪后主动来取：启动参数里的文件、第二实例传进来的文件都在这里
  ipcMain.handle(CH.appTakeOpenFiles, () => takeOpenFiles())

  // ---------- TestMode ----------
  // 状态本身不设防：界面要知道「为什么没开起来」。真正干活的三条必须过 active。
  ipcMain.handle(CH.testModeStatus, () => testMode.getStatus())
  ipcMain.handle(CH.testModeSnapshot, () => {
    if (!testMode.isActive()) throw new Error('TestMode 未启用')
    return testMode.buildSnapshot()
  })
  ipcMain.handle(CH.testModeLogs, () => {
    if (!testMode.isActive()) return []
    return testMode.readLogs()
  })
  ipcMain.handle(CH.testModeAuthority, () => {
    if (!testMode.isActive()) return ''
    return testMode.readAuthority()
  })
  ipcMain.handle(CH.testModeAction, async (_e, action: TestModeAction, payload?: unknown) => {
    if (!testMode.isActive()) return { ok: false, message: 'TestMode 未启用' }
    return testMode.perform(action, payload)
  })
  ipcMain.on(CH.testModeLog, (_e, level: string, text: string) => {
    if (!testMode.isActive()) return
    const clean = String(text ?? '').slice(0, 4000)
    if (!clean) return
    const safe = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'
    testMode.recordFromRenderer(safe, clean)
  })

  // ---------- 窗口 ----------
  ipcMain.on(CH.winMinimize, (event) => BrowserWindow.fromWebContents(event.sender)?.minimize())
  ipcMain.on(CH.winMaximize, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.on(CH.winClose, (event) => BrowserWindow.fromWebContents(event.sender)?.close())
  ipcMain.handle(CH.winIsMaximized, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isMaximized() ?? false
  })
  ipcMain.handle(CH.winIsFullscreen, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isFullScreen() ?? false
  })
  ipcMain.handle(CH.winSetFullscreen, (event, fullscreen: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return false
    win.setFullScreen(Boolean(fullscreen))
    return win.isFullScreen()
  })
}

/** 重建应用菜单；主题/语言等状态变化后调用，避免旧菜单停留在过时文案。 */
export function refreshMenu(): void {
  Menu.setApplicationMenu(buildApplicationMenu())
}

/** 主进程主动下发的界面命令（菜单、托盘、媒体键都走这里）。 */
export function sendUiCommand(command: UiCommand): void {
  sendToMain(CH.uiCommand, command)
}

/** 扫描进度推送到主窗口；节流由 scanner 负责，这里只做转发。 */
export function sendScanProgress(progress: ScanProgress): void {
  sendToMain(CH.libraryScanProgress, progress)
}

export async function readLyrics(path: string): Promise<string> {
  return readLyricsFile(path)
}

export function getWindowStateForBroadcast(): WindowState | null {
  const win = getMainWindow()
  if (!win) return null
  return { ...win.getBounds(), maximized: win.isMaximized() }
}
