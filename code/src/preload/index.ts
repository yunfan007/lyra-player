/**
 * Lyra · index
 *
 * 主窗口 preload：通过 contextBridge 暴露最小化的 LyraApi，把 IPC 通道收敛成类型安全的方法。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import { contextBridge, ipcRenderer } from 'electron'
import { CH } from '@shared/channels'
import type { AppSettings, LyricsWindowData, PlayerSnapshot, TrackQuery, TranscodeOptions } from '@shared/types'
import type { LyraApi } from './api'

/**
 * 桥接实现：`invoke` 用于有返回值的一问一答，`send` 用于不需要回执的通知
 * （窗口控制、状态上报、歌词窗拖动）。
 *
 * 每个 `onXxx` 都返回 `off` 函数，组件卸载时必须调用；这里是渲染层唯一
 * 能接触 ipcRenderer 的地方，其他文件不再直接 import electron。
 */
const api: LyraApi = {
  settings: {
    get: () => ipcRenderer.invoke(CH.settingsGet),
    set: (patch: Partial<AppSettings>) => ipcRenderer.invoke(CH.settingsSet, patch)
  },
  library: {
    folders: () => ipcRenderer.invoke(CH.libraryFolders),
    addFolders: () => ipcRenderer.invoke(CH.libraryAddFolders),
    removeFolder: (path: string) => ipcRenderer.invoke(CH.libraryRemoveFolder, path),
    scan: (folderId?: number) => ipcRenderer.invoke(CH.libraryScan, folderId),
    cancelScan: () => ipcRenderer.invoke(CH.libraryCancelScan),
    onProgress: (cb) => {
      const handler = (_e: unknown, payload: unknown): void => cb(payload as Parameters<typeof cb>[0])
      ipcRenderer.on(CH.libraryScanProgress, handler)
      return () => ipcRenderer.off(CH.libraryScanProgress, handler)
    },
    query: (q: TrackQuery) => ipcRenderer.invoke(CH.libraryQuery, q),
    count: (kind) => ipcRenderer.invoke(CH.libraryCount, kind),
    albums: () => ipcRenderer.invoke(CH.libraryAlbums),
    artists: () => ipcRenderer.invoke(CH.libraryArtists),
    track: (id: number) => ipcRenderer.invoke(CH.libraryTrack, id),
    markPlayed: (id: number) => ipcRenderer.invoke(CH.libraryMarkPlayed, id),
    setFavorite: (id: number, favorite: boolean) =>
      ipcRenderer.invoke(CH.librarySetFavorite, id, favorite),
    favoritesCount: () => ipcRenderer.invoke(CH.libraryFavoritesCount),
    removeTracks: (ids: number[]) => ipcRenderer.invoke(CH.libraryRemoveTracks, ids),
    unsupported: () => ipcRenderer.invoke(CH.libraryUnsupported),
    tree: () => ipcRenderer.invoke(CH.libraryTree),
    clear: () => ipcRenderer.invoke(CH.libraryClear)
  },
  playlists: {
    list: () => ipcRenderer.invoke(CH.playlistsList),
    create: (name: string) => ipcRenderer.invoke(CH.playlistsCreate, name),
    rename: (id: number, name: string) => ipcRenderer.invoke(CH.playlistsRename, id, name),
    remove: (id: number) => ipcRenderer.invoke(CH.playlistsRemove, id),
    items: (id: number) => ipcRenderer.invoke(CH.playlistsItems, id),
    addTracks: (id: number, trackIds: number[]) =>
      ipcRenderer.invoke(CH.playlistsAddTracks, id, trackIds),
    removeItem: (id: number, trackId: number) =>
      ipcRenderer.invoke(CH.playlistsRemoveItem, id, trackId),
    reorder: (id: number, ordered: number[]) => ipcRenderer.invoke(CH.playlistsReorder, id, ordered),
    import: () => ipcRenderer.invoke(CH.playlistsImport)
  },
  transcode: {
    status: () => ipcRenderer.invoke(CH.transcodeStatus),
    enqueue: (trackIds: number[], options: TranscodeOptions) =>
      ipcRenderer.invoke(CH.transcodeEnqueue, trackIds, options),
    list: () => ipcRenderer.invoke(CH.transcodeList),
    cancel: (id: string) => ipcRenderer.invoke(CH.transcodeCancel, id),
    cancelAll: () => ipcRenderer.invoke(CH.transcodeCancelAll),
    clear: () => ipcRenderer.invoke(CH.transcodeClear),
    onProgress: (cb) => {
      const handler = (_e: unknown, payload: unknown): void => cb(payload as Parameters<typeof cb>[0])
      ipcRenderer.on(CH.transcodeProgress, handler)
      return () => ipcRenderer.off(CH.transcodeProgress, handler)
    }
  },
  extensions: {
    list: () => ipcRenderer.invoke(CH.extensionsList),
    themes: () => ipcRenderer.invoke(CH.extensionsThemes),
    import: () => ipcRenderer.invoke(CH.extensionsImport),
    toggle: (id: string, enabled: boolean) => ipcRenderer.invoke(CH.extensionsToggle, id, enabled),
    reload: (id: string) => ipcRenderer.invoke(CH.extensionsReload, id),
    remove: (id: string) => ipcRenderer.invoke(CH.extensionsRemove, id),
    openDir: () => ipcRenderer.invoke(CH.extensionsOpenDir),
    runTrackCommand: (extId: string, commandId: string, track: Record<string, unknown>) =>
      ipcRenderer.invoke(CH.extensionsRunTrackCommand, extId, commandId, track),
    onChange: (cb) => {
      const handler = (_e: unknown, payload: unknown): void => cb(payload as Parameters<typeof cb>[0])
      ipcRenderer.on(CH.extensionsChanged, handler)
      return () => ipcRenderer.off(CH.extensionsChanged, handler)
    }
  },
  sources: {
    info: () => ipcRenderer.invoke(CH.sourcesInfo),
    search: (providerKey: string, keyword: string, offset?: number, limit?: number) =>
      ipcRenderer.invoke(CH.sourcesSearch, providerKey, keyword, offset, limit),
    download: (providerKey: string, item) => ipcRenderer.invoke(CH.sourcesDownload, providerKey, item),
    jobs: () => ipcRenderer.invoke(CH.sourcesJobs),
    cancel: (id: string) => ipcRenderer.invoke(CH.sourcesCancel, id),
    clearFinished: () => ipcRenderer.invoke(CH.sourcesClear),
    openDir: () => ipcRenderer.invoke(CH.sourcesOpenDir),
    onProgress: (cb) => {
      const handler = (_e: unknown, payload: unknown): void => cb(payload as Parameters<typeof cb>[0])
      ipcRenderer.on(CH.sourcesProgress, handler)
      return () => ipcRenderer.off(CH.sourcesProgress, handler)
    }
  },
  lyrics: {
    read: (trackId: number) => ipcRenderer.invoke(CH.lyricsRead, trackId)
  },
  lyricsWindow: {
    status: () => ipcRenderer.invoke(CH.lyricsWindowStatus),
    toggle: () => ipcRenderer.invoke(CH.lyricsWindowToggle),
    setLocked: (locked: boolean) => ipcRenderer.invoke(CH.lyricsWindowLock, locked),
    setFontSize: (size: number) => ipcRenderer.invoke(CH.lyricsWindowFont, size),
    close: () => ipcRenderer.send(CH.lyricsWindowClose),
    push: (data: LyricsWindowData) => ipcRenderer.send(CH.lyricsWindowData, data),
    onState: (cb) => {
      const handler = (_e: unknown, payload: unknown): void => cb(payload as Parameters<typeof cb>[0])
      ipcRenderer.on(CH.lyricsWindowState, handler)
      return () => ipcRenderer.off(CH.lyricsWindowState, handler)
    }
  },
  subtitle: {
    read: (trackId: number) => ipcRenderer.invoke(CH.subtitleRead, trackId)
  },
  dialog: {
    chooseFolder: () => ipcRenderer.invoke(CH.dialogOpenFolder),
    chooseOutput: () => ipcRenderer.invoke(CH.dialogOpenOutput),
    confirm: (opts) => ipcRenderer.invoke(CH.dialogConfirm, opts)
  },
  shell: {
    reveal: (path: string) => ipcRenderer.invoke(CH.shellReveal, path)
  },
  menu: {
    popup: (group, x, y) => ipcRenderer.send(CH.menuShow, group, x, y)
  },
  player: {
    // 播放快照是单向高频通知：主进程据此更新托盘、菜单、任务栏标题与媒体面板。
    reportState: (snapshot: PlayerSnapshot) => ipcRenderer.send(CH.playerState, snapshot),
    onCommand: (cb) => {
      const handler = (_e: unknown, payload: { action: string; value?: unknown }): void =>
        cb(payload.action, payload.value)
      ipcRenderer.on(CH.playerCommand, handler)
      return () => ipcRenderer.off(CH.playerCommand, handler)
    }
  },
  ui: {
    onCommand: (cb) => {
      const handler = (_e: unknown, command: unknown): void => cb(command as Parameters<typeof cb>[0])
      ipcRenderer.on(CH.uiCommand, handler)
      return () => ipcRenderer.off(CH.uiCommand, handler)
    },
    onToast: (cb) => {
      const handler = (_e: unknown, payload: unknown): void => {
        if (payload && typeof payload === 'object' && 'text' in (payload as Record<string, unknown>)) {
          const raw = payload as { text?: unknown; level?: unknown }
          const level = raw.level === 'error' || raw.level === 'warn' || raw.level === 'ok' ? raw.level : 'normal'
          cb({ text: String(raw.text ?? ''), level })
        } else {
          cb({ text: String(payload ?? ''), level: 'normal' })
        }
      }
      ipcRenderer.on(CH.extensionsToast, handler)
      return () => ipcRenderer.off(CH.extensionsToast, handler)
    }
  },
  win: {
    minimize: () => ipcRenderer.send(CH.winMinimize),
    toggleMaximize: () => ipcRenderer.send(CH.winMaximize),
    close: () => ipcRenderer.send(CH.winClose),
    isMaximized: () => ipcRenderer.invoke(CH.winIsMaximized),
    isFullscreen: () => ipcRenderer.invoke(CH.winIsFullscreen),
    setFullscreen: (fullscreen: boolean) => ipcRenderer.invoke(CH.winSetFullscreen, fullscreen)
  },
  app: {
    info: () => ipcRenderer.invoke(CH.appInfo),
    takeOpenFiles: () => ipcRenderer.invoke(CH.appTakeOpenFiles),
    openDefaultApps: () => ipcRenderer.invoke(CH.appOpenDefaultApps),
    ingestFile: (filePath: string) => ipcRenderer.invoke(CH.libraryIngestFile, filePath),
    onOpenFilesAvailable: (cb) => {
      const handler = (): void => cb()
      ipcRenderer.on(CH.appOpenFilesAvailable, handler)
      return () => ipcRenderer.off(CH.appOpenFilesAvailable, handler)
    }
  },
  testmode: {
    status: () => ipcRenderer.invoke(CH.testModeStatus),
    snapshot: () => ipcRenderer.invoke(CH.testModeSnapshot),
    logs: () => ipcRenderer.invoke(CH.testModeLogs),
    authority: () => ipcRenderer.invoke(CH.testModeAuthority),
    action: (action, payload) => ipcRenderer.invoke(CH.testModeAction, action, payload),
    onLog: (cb) => {
      const handler = (_e: unknown, entry: unknown): void => cb(entry as Parameters<typeof cb>[0])
      ipcRenderer.on(CH.testModeLog, handler)
      return () => ipcRenderer.off(CH.testModeLog, handler)
    },
    report: (level, text) => ipcRenderer.send(CH.testModeLog, level, text)
  }
}

contextBridge.exposeInMainWorld('lyra', api)
