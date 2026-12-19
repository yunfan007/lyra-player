/**
 * 主进程/渲染层共享的数据契约。
 *
 * 这里只放「跨进程会出现」的结构；纯渲染层的 UI 类型留在各自组件里。
 * 改动字段时注意：数据库映射（library.ts）、IPC 参数校验（settings-schema.ts）
 * 和缓存里的旧 JSON 都可能依赖它。
 */

export type MediaKind = 'audio' | 'video'

import type { LyricLine } from './lrc'

/** Windows 默认输出设备的只读快照；不参与播放，只用于设置页和排障。 */
export interface AudioHardwareInfo {
  available: boolean
  name: string
  id: string
  channels: number
  sampleRate: number
  bitsPerSample: number
  error: string
}

/** 曲目：数据库一行 + 展示所需的派生字段（封面哈希、播放统计）。 */
export interface Track {
  id: number
  path: string
  kind: MediaKind
  title: string
  artist: string
  album: string
  albumArtist: string
  trackNo: number | null
  discNo: number | null
  year: number | null
  genre: string
  durationMs: number
  bitrate: number | null
  sampleRate: number | null
  channels: number | null
  codec: string
  width: number | null
  height: number | null
  size: number
  mtime: number
  addedAt: number
  coverHash: string | null
  posterHash: string | null
  lyricsPath: string | null
  /** 扩展类型解析器产出的解码缓存路径；普通曲目为 null */
  decodedPath: string | null
  /** 产出解码缓存的扩展标识（`<extId>/<formatId>`）；普通曲目为空串 */
  decoderId: string
  /** 解码扩展的显示名，给信息面板和排查用 */
  decoderName: string
  playCount: number
  lastPlayedAt: number | null
  rating: number
  /** 收藏标记：收藏页与星标都读它 */
  favorite: boolean
}

export type TrackSort =
  | 'title'
  | 'artist'
  | 'album'
  | 'addedAt'
  | 'durationMs'
  | 'year'
  | 'playCount'
  | 'lastPlayedAt'

/** 查询条件：所有字段可选，服务层会按白名单拼 SQL。 */
export interface TrackQuery {
  search?: string
  album?: string
  /** 与 album 一起用：同名不同艺人的专辑要能分开 */
  albumArtist?: string
  artist?: string
  kind?: MediaKind
  folder?: string
  playlistId?: number
  /** 只看收藏 */
  favoriteOnly?: boolean
  /** 只看播放过的（最近播放页） */
  playedOnly?: boolean
  sortBy?: TrackSort
  sortDir?: 'asc' | 'desc'
  limit?: number
  offset?: number
}

export interface TrackPage {
  total: number
  items: Track[]
}

export interface AlbumRow {
  name: string
  albumArtist: string
  year: number | null
  coverHash: string | null
  trackCount: number
  durationMs: number
}

export interface ArtistRow {
  name: string
  trackCount: number
  albumCount: number
  coverHash: string | null
}

export interface Playlist {
  id: number
  name: string
  trackCount: number
  createdAt: number
  position: number
}

export interface ScanFolder {
  id: number
  path: string
  addedAt: number
  lastScanAt: number | null
}

/** 扫描进度：`folderId null` 表示整轮汇总；phase 决定界面是转圈还是收尾。 */
export interface ScanProgress {
  folderId: number | null
  phase: 'discovering' | 'parsing' | 'done' | 'cancelled' | 'error'
  total: number
  processed: number
  added: number
  updated: number
  removed: number
  unsupported: number
  currentPath: string
  message: string
}

export interface UnsupportedFile {
  path: string
  reason: 'encrypted' | 'container' | 'unknown-container' | 'unreadable' | 'decode-failed'
  detail: string
}

export type TranscodeFormat = 'mp3' | 'flac' | 'wav' | 'm4a' | 'opus' | 'ogg' | 'mp4'
export type Bitrate = 128 | 192 | 256 | 320
export type SampleRate = 44100 | 48000 | 96000

/** 转码参数：schema 校验后才会进入 ffmpeg 参数拼接。 */
export interface TranscodeOptions {
  format: TranscodeFormat
  bitrate: Bitrate
  sampleRate: SampleRate
  channels: 'keep' | 'mono' | 'stereo'
  outputDir: string
  template: string
  conflict: 'skip' | 'rename' | 'overwrite'
}

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'refused'

export interface TranscodeJob {
  id: string
  trackId: number
  title: string
  source: string
  target: string
  status: JobStatus
  progress: number
  message: string
  sizeBytes: number
  startedAt: number | null
  finishedAt: number | null
}

export interface FfmpegStatus {
  ffmpeg: { available: boolean; path: string; version: string }
  ffprobe: { available: boolean; path: string }
}

export type ExtensionPermission =
  | 'library:read'
  | 'player:control'
  | 'player:events'
  | 'ui:command'
  | 'theme'
  | 'lyrics:provide'
  | 'format:provide'

/** 扩展在运行时注册的文件类型解析器摘要；设置页用它展示「这个扩展认哪些后缀」 */
export interface ExtensionFormatInfo {
  id: string
  name: string
  extensions: string[]
  magic: string
  priority: number
}

export interface ExtensionManifest {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  /** 2 = Lys 脚本（旧版受限 JS 的 1 已停止支持） */
  apiVersion: 2
  /** 入口脚本，必须是 .lys */
  main: string
  permissions: ExtensionPermission[]
  contributes?: {
    commands?: { id: string; title: string }[]
  }
}

export interface ExtensionInfo {
  id: string
  name: string
  version: string
  description: string
  author: string
  enabled: boolean
  permissions: ExtensionPermission[]
  granted: ExtensionPermission[]
  apiVersion: number
  installedAt: number
  status: 'stopped' | 'running' | 'error'
  errors: number
  lastError: string
  /** 该扩展当前注册的类型解析器（未启用或已停用时为空） */
  formats: ExtensionFormatInfo[]
}

export interface ExtensionTheme {
  extId: string
  id: string
  name: string
  /** CSS 变量名 → 值，只允许覆盖已知的视觉 token */
  tokens: Record<string, string>
}

/**
 * 桌面歌词窗的状态：位置尺寸、是否锁定（鼠标穿透）、字号。
 * 它属于「窗口状态」而不是「听歌偏好」，但设置页也要能改，所以放在 AppSettings 里一起落库。
 */
export interface DesktopLyricsState {
  /** 上次退出时歌词窗是开着的：下次启动照旧，不用每次手动叫出来 */
  open: boolean
  x?: number
  y?: number
  width: number
  height: number
  locked: boolean
  fontSize: number
}

/** 主窗口推给歌词窗的一帧数据：歌词行 + 播放位置，靠 sentAt 在本地插值 */
export interface LyricsWindowData {
  trackId: number | null
  title: string
  artist: string
  lines: LyricLine[]
  /** 没有时间轴时退回的纯文本歌词 */
  plain: string
  playing: boolean
  positionMs: number
  durationMs: number
  sentAt: number
}

export interface LyricsWindowConfig {
  locked: boolean
  fontSize: number
  accent: string
  theme: 'dark' | 'light'
}

export interface PlayerSnapshot {
  trackId: number | null
  title: string
  artist: string
  album: string
  playing: boolean
  positionMs: number
  durationMs: number
}

export interface AppSettings {
  theme: 'dark' | 'light' | 'system'
  accent: 'amber' | 'aurora' | 'plum'
  nativeFrame: boolean
  volume: number
  muted: boolean
  eqEnabled: boolean
  eqGain: number
  eqPreset: string
  eqBands: number[]
  sidebarWidth: number
  rightPanel: boolean
  /** 右侧面板上次停在哪一页：下次启动直接回到歌词/队列/声音 */
  rightTab: 'lyrics' | 'info' | 'queue' | 'sound'
  columnWidths: Record<string, number>
  sortBy: TrackSort
  sortDir: 'asc' | 'desc'
  queueMode: 'sequential' | 'shuffle' | 'repeat-one' | 'repeat-all'
  /** 关闭窗口时收进托盘而不是退出；托盘菜单里才有真正的「退出」 */
  closeToTray: boolean
  /** 桌面歌词窗：位置、锁定、字号 */
  desktopLyrics: DesktopLyricsState
  transcode: TranscodeOptions
  spectrogram: boolean
}

export interface WindowState {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
}
