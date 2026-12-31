import type { AppSettings, DesktopLyricsState, WindowState } from './types'

/** 桌面歌词窗默认落在屏幕底部居中，两行字刚好够，不挡住任务栏 */
export const DEFAULT_DESKTOP_LYRICS: DesktopLyricsState = {
  open: false,
  width: 860,
  height: 168,
  locked: false,
  fontSize: 36
}

/** 三个强调色的实际色值：歌词窗是独立页面，读不到主界面的 CSS 变量，只能由主进程传过去 */
export const ACCENT_COLORS: Record<AppSettings['accent'], string> = {
  amber: '#e0a458',
  aurora: '#56c9a0',
  plum: '#a78bfa'
}

/**
 * 首次启动的完整默认值，也是设置读取时的兜底结构。
 * 新增字段必须同时加到这里，否则老用户升级后读到的是 undefined。
 */
export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  accent: 'amber',
  nativeFrame: false,
  volume: 0.8,
  muted: false,
  eqEnabled: true,
  eqGain: 0,
  eqPreset: 'flat',
  eqBands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  sidebarWidth: 232,
  rightPanel: true,
  rightTab: 'lyrics',
  columnWidths: {},
  sortBy: 'addedAt',
  sortDir: 'desc',
  queueMode: 'sequential',
  closeToTray: true,
  desktopLyrics: DEFAULT_DESKTOP_LYRICS,
  transcode: {
    format: 'mp3',
    bitrate: 320,
    sampleRate: 44100,
    channels: 'keep',
    outputDir: '',
    template: '{artist}/{album}/{track} {title}',
    conflict: 'skip'
  },
  sourceDownloadDir: '',
  spectrogram: true,
  educationMode: {
    enabled: false
  }
}

export const DEFAULT_WINDOW_STATE: WindowState = {
  width: 1280,
  height: 800,
  maximized: false
}

/** 频率阶梯，与 10 段图示一致 */
export const EQ_FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]

export const EQ_PRESETS: Record<string, number[]> = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  pop: [-1, 2, 4, 5, 3, 0, -1, -1, 1, 1],
  rock: [5, 4, 2, -1, -2, 0, 2, 4, 5, 5],
  jazz: [4, 3, 1, 2, -1, -1, 0, 1, 2, 3],
  classical: [3, 2, 1, 0, -1, -1, 0, 2, 3, 4],
  vocal: [-2, -1, 1, 3, 5, 5, 3, 1, 0, -1],
  bass: [7, 6, 4, 1, 0, 0, 0, 0, 0, 0]
}

/** 界面上显示的中文名；设置里存的是稳定的英文 key */
export const EQ_PRESET_LABELS: Record<string, string> = {
  flat: '平直',
  pop: '流行',
  rock: '摇滚',
  jazz: '爵士',
  classical: '古典',
  vocal: '人声',
  bass: '低音',
  custom: '自定义'
}

export function eqPresetLabel(key: string): string {
  return EQ_PRESET_LABELS[key] ?? key
}

export const AUDIO_EXTENSIONS = [
  'mp3',
  'flac',
  'm4a',
  'aac',
  'ogg',
  'oga',
  'opus',
  'wav',
  'aiff',
  'aif',
  'alac'
]

export const VIDEO_EXTENSIONS = ['mp4', 'm4v', 'webm', 'ogv']

/** Chromium 能直接播放的容器；其余标注未支持 */
export const PLAYABLE_VIDEO_EXTENSIONS = ['mp4', 'm4v', 'webm', 'ogv']

/** 常见但不支持直放的视频容器：扫描时单独记为「容器不支持」，不进曲库、不参与播放 */
export const UNPLAYABLE_VIDEO_EXTENSIONS = ['mkv', 'avi', 'ts', 'flv', 'wmv', 'mov', 'mpg', 'mpeg', 'rmvb']

/** 明确不解密、不转码的加密/受保护容器扩展名 */
export const ENCRYPTED_EXTENSIONS = [
  'ncm',
  'qmc0',
  'qmc2',
  'qmc3',
  'qmcflac',
  'qmcogg',
  'qmcra',
  'mflac',
  'mflac0',
  'mgg',
  'mgg1',
  'mggl',
  'kgm',
  'kgma',
  'kwm',
  'xm',
  'tm0',
  'tm2',
  'tm3',
  'tm6',
  'uc',
  'efc',
  'cache',
  'kw'
]

export const MEDIA_EXTENSIONS = [...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS]

/**
 * 曲目表列定义：宽度是初始值，用户拖拽后会存进 settings.columnWidths。
 * `sortable: false` 的列（序号、格式、码率）点击不参与排序，避免出现无意义的重排。
 */
export const TRACK_COLUMNS = [
  { key: 'index', title: '#', width: 44, align: 'right' as const, sortable: false },
  { key: 'title', title: '标题', width: 240, align: 'left' as const, sortable: true },
  { key: 'artist', title: '艺术家', width: 152, align: 'left' as const, sortable: true },
  { key: 'album', title: '专辑', width: 152, align: 'left' as const, sortable: true },
  { key: 'year', title: '年份', width: 56, align: 'right' as const, sortable: true },
  { key: 'durationMs', title: '时长', width: 60, align: 'right' as const, sortable: true },
  { key: 'codec', title: '格式', width: 104, align: 'left' as const, sortable: false },
  { key: 'bitrate', title: '码率', width: 84, align: 'right' as const, sortable: false }
]
