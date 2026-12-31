import type {
  AlbumRow,
  AppSettings,
  ArtistRow,
  AudioHardwareInfo,
  ExtensionInfo,
  ExtensionTheme,
  FfmpegStatus,
  LyricsWindowData,
  PlayerSnapshot,
  Playlist,
  ScanFolder,
  ScanProgress,
  SourceDownloadJob,
  SourceSearchResult,
  SourceTrackResult,
  SourcesInfo,
  Track,
  TrackPage,
  TrackQuery,
  TranscodeJob,
  TranscodeOptions,
  UnsupportedFile
} from '@shared/types'
import type { MenuGroup, UiCommand } from '@shared/channels'
import type {
  LogEntry,
  LogLevel,
  TestModeAction,
  TestModeActionResult,
  TestModeSnapshot,
  TestModeStatus
} from '@shared/testmode'
import type { LyricsWindowStatus } from './lyrics-api'

export interface ExtensionToastPayload {
  text: string
  level: 'normal' | 'ok' | 'warn' | 'error'
}

export interface FolderNode {
  path: string
  name: string
  count: number
}

/** 关于页/诊断面板读的运行时信息；`nativeFrame` 决定是否自绘标题栏。 */
export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
  ffmpeg: FfmpegStatus
  extensionsDir: string
  userData: string
  /** 当前窗口用了系统原生边框：界面就别画自绘标题栏 */
  nativeFrame: boolean
  /** Windows 默认输出设备；原生模块不可用时 available=false */
  audio: AudioHardwareInfo
}

/**
 * 暴露给渲染进程的 `window.lyra` 契约。
 *
 * 这是主进程能力的白名单：渲染层只能调用这里声明的方法，没有 Node、
 * 没有 ipcRenderer、没有文件系统。新增方法要同时改 preload/index.ts 的桥接、
 * 主进程 handler 与渲染层类型，三处缺一不可。
 *
 * 返回 Promise 的方法都是一次 IPC 请求；`onXxx` 返回取消订阅函数，
 * 组件卸载时必须调用，否则监听会一直挂在 preload 上。
 */
export interface LyraApi {
  settings: {
    get(): Promise<AppSettings>
    set(patch: Partial<AppSettings>): Promise<AppSettings>
  }
  /**
   * 曲库：目录管理、扫描、查询、收藏与清理。
   * `onProgress` 是扫描进度的唯一订阅入口，回调可能很密集，渲染层应做节流。
   */
  library: {
    folders(): Promise<ScanFolder[]>
    addFolders(): Promise<ScanFolder[]>
    removeFolder(path: string): Promise<ScanFolder[]>
    scan(folderId?: number): Promise<{ started: boolean }>
    cancelScan(): Promise<boolean>
    onProgress(cb: (p: ScanProgress) => void): () => void
    query(q: TrackQuery): Promise<TrackPage>
    count(kind?: 'audio' | 'video'): Promise<number>
    albums(): Promise<AlbumRow[]>
    artists(): Promise<ArtistRow[]>
    track(id: number): Promise<Track | null>
    markPlayed(id: number): Promise<boolean>
    setFavorite(id: number, favorite: boolean): Promise<boolean>
    favoritesCount(): Promise<number>
    removeTracks(ids: number[]): Promise<boolean>
    unsupported(): Promise<UnsupportedFile[]>
    tree(): Promise<FolderNode[]>
    clear(): Promise<boolean>
  }
  playlists: {
    list(): Promise<Playlist[]>
    create(name: string): Promise<Playlist>
    rename(id: number, name: string): Promise<boolean>
    remove(id: number): Promise<boolean>
    items(id: number): Promise<Track[]>
    addTracks(id: number, trackIds: number[]): Promise<number>
    removeItem(id: number, trackId: number): Promise<boolean>
    reorder(id: number, orderedTrackIds: number[]): Promise<boolean>
    import(): Promise<{ ok: boolean; message: string; id?: number }>
  }
  /** 转码：`enqueue` 返回被接受/被拒两批，UI 要把拒因展示出来。 */
  transcode: {
    status(): Promise<FfmpegStatus>
    enqueue(trackIds: number[], options: TranscodeOptions): Promise<{ accepted: TranscodeJob[]; refused: TranscodeJob[] }>
    list(): Promise<TranscodeJob[]>
    cancel(id: string): Promise<boolean>
    cancelAll(): Promise<boolean>
    clear(): Promise<TranscodeJob[]>
    onProgress(cb: (job: TranscodeJob) => void): () => void
  }
  extensions: {
    list(): Promise<ExtensionInfo[]>
    themes(): Promise<ExtensionTheme[]>
    import(): Promise<{ ok: boolean; message: string; id?: string }>
    toggle(id: string, enabled: boolean): Promise<ExtensionInfo[]>
    reload(id: string): Promise<ExtensionInfo[]>
    remove(id: string): Promise<ExtensionInfo[]>
    openDir(): Promise<boolean>
    /** 运行扩展注册的曲目右键命令；只传曲目只读快照 */
    runTrackCommand(extId: string, commandId: string, track: Record<string, unknown>): Promise<boolean>
    onChange(cb: (list: ExtensionInfo[]) => void): () => void
  }
  /** 扩展音源：搜索、解析下载并入库、任务进度与目录设置 */
  sources: {
    info(): Promise<SourcesInfo>
    search(providerKey: string, keyword: string, offset?: number, limit?: number): Promise<SourceSearchResult>
    download(providerKey: string, item: SourceTrackResult): Promise<SourceDownloadJob>
    jobs(): Promise<SourceDownloadJob[]>
    cancel(id: string): Promise<boolean>
    clearFinished(): Promise<SourceDownloadJob[]>
    openDir(): Promise<boolean>
    onProgress(cb: (job: SourceDownloadJob) => void): () => void
  }
  lyrics: {
    read(trackId: number): Promise<string | null>
  }
  /** 桌面歌词窗：主窗口只负责开关和推数据，具体画由歌词窗自己完成 */
  lyricsWindow: {
    status(): Promise<LyricsWindowStatus>
    toggle(): Promise<boolean>
    setLocked(locked: boolean): Promise<boolean>
    setFontSize(size: number): Promise<boolean>
    close(): void
    push(data: LyricsWindowData): void
    onState(cb: (state: LyricsWindowStatus) => void): () => void
  }
  subtitle: {
    read(trackId: number): Promise<{ kind: 'vtt' | 'none'; text: string }>
  }
  dialog: {
    chooseFolder(): Promise<string>
    chooseOutput(): Promise<string>
    confirm(opts: {
      title: string
      message: string
      detail?: string
      confirmLabel?: string
    }): Promise<boolean>
  }
  shell: {
    reveal(path: string): Promise<boolean>
  }
  menu: {
    popup(group: MenuGroup, x: number, y: number): void
  }
  player: {
    reportState(snapshot: PlayerSnapshot): void
    onCommand(cb: (action: string, value?: unknown) => void): () => void
  }
  ui: {
    onCommand(cb: (command: UiCommand) => void): () => void
    /** 脚本扩展发起的轻提示 */
    onToast(cb: (payload: ExtensionToastPayload) => void): () => void
  }
  win: {
    minimize(): void
    toggleMaximize(): void
    close(): void
    isMaximized(): Promise<boolean>
    isFullscreen(): Promise<boolean>
    setFullscreen(fullscreen: boolean): Promise<boolean>
  }
  app: {
    info(): Promise<AppInfo>
    /** 取走主进程攒下的待打开文件（文件关联/命令行传入），并清空队列 */
    takeOpenFiles(): Promise<string[]>
    /** 打开系统默认应用设置页，让用户确认把 Lyra 设为默认音频播放器 */
    openDefaultApps(): Promise<boolean>
    /** 单文件入库：已索引直接返回，否则按扫描链路解析后入库 */
    ingestFile(filePath: string): Promise<{ ok: boolean; track?: Track; error?: string }>
    /** 主进程通知有新文件可取（第二实例带文件启动） */
    onOpenFilesAvailable(cb: () => void): () => void
  }
  /** TestMode：替掉 Electron 自带开发者工具的那一套内部视图 */
  testmode: {
    status(): Promise<TestModeStatus>
    snapshot(): Promise<TestModeSnapshot>
    logs(): Promise<LogEntry[]>
    authority(): Promise<string>
    action(action: TestModeAction, payload?: unknown): Promise<TestModeActionResult>
    onLog(cb: (entry: LogEntry) => void): () => void
    report(level: LogLevel, text: string): void
  }
}
