/**
 * Lyra · channels
 *
 * IPC 通道常量：主进程与渲染进程共用的通道名，避免字符串散落。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

export const CH = {
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',

  libraryFolders: 'library:folders',
  libraryAddFolders: 'library:add-folders',
  libraryRemoveFolder: 'library:remove-folder',
  libraryScan: 'library:scan',
  libraryCancelScan: 'library:cancel-scan',
  libraryScanProgress: 'library:scan-progress',
  libraryQuery: 'library:query',
  libraryCount: 'library:count',
  libraryAlbums: 'library:albums',
  libraryArtists: 'library:artists',
  libraryTrack: 'library:track',
  libraryMarkPlayed: 'library:mark-played',
  librarySetFavorite: 'library:set-favorite',
  libraryFavoritesCount: 'library:favorites-count',
  libraryRemoveTracks: 'library:remove-tracks',
  libraryUnsupported: 'library:unsupported',
  libraryClear: 'library:clear',
  libraryTree: 'library:tree',
  /** 文件关联/命令行单文件入库（返回 Track 或错误说明） */
  libraryIngestFile: 'library:ingest-file',

  playlistsList: 'playlists:list',
  playlistsCreate: 'playlists:create',
  playlistsRename: 'playlists:rename',
  playlistsRemove: 'playlists:remove',
  playlistsItems: 'playlists:items',
  playlistsAddTracks: 'playlists:add-tracks',
  playlistsRemoveItem: 'playlists:remove-item',
  playlistsReorder: 'playlists:reorder',
  playlistsImport: 'playlists:import',

  transcodeStatus: 'transcode:status',
  transcodeEnqueue: 'transcode:enqueue',
  transcodeList: 'transcode:list',
  transcodeCancel: 'transcode:cancel',
  transcodeCancelAll: 'transcode:cancel-all',
  transcodeClear: 'transcode:clear',
  transcodeProgress: 'transcode:progress',

  extensionsList: 'extensions:list',
  extensionsThemes: 'extensions:themes',
  extensionsImport: 'extensions:import',
  extensionsToggle: 'extensions:toggle',
  extensionsReload: 'extensions:reload',
  extensionsRemove: 'extensions:remove',
  extensionsOpenDir: 'extensions:open-dir',
  extensionsChanged: 'extensions:changed',
  /** 脚本扩展弹出的轻提示（走主界面已有的 toast，不再需要插件页面） */
  extensionsToast: 'extensions:toast',
  extensionsCommand: 'extensions:command',
  /** 运行扩展注册的曲目右键命令，track 只传只读快照 */
  extensionsRunTrackCommand: 'extensions:run-track-command',

  /** 扩展音源：搜索、下载入库与任务队列 */
  sourcesSearch: 'sources:search',
  sourcesDownload: 'sources:download',
  sourcesCancel: 'sources:cancel',
  sourcesClear: 'sources:clear',
  sourcesJobs: 'sources:jobs',
  sourcesInfo: 'sources:info',
  sourcesOpenDir: 'sources:open-dir',
  sourcesProgress: 'sources:progress',

  lyricsRead: 'lyrics:read',
  subtitleRead: 'subtitle:read',

  /** 桌面歌词窗（独立常驻窗口） */
  lyricsWindowStatus: 'lyrics-window:status',
  lyricsWindowToggle: 'lyrics-window:toggle',
  lyricsWindowClose: 'lyrics-window:close',
  lyricsWindowState: 'lyrics-window:state',
  lyricsWindowData: 'lyrics-window:data',
  lyricsWindowConfig: 'lyrics-window:config',
  lyricsWindowReady: 'lyrics-window:ready',
  lyricsWindowDragStart: 'lyrics-window:drag-start',
  lyricsWindowDragEnd: 'lyrics-window:drag-end',
  lyricsWindowMenu: 'lyrics-window:menu',
  lyricsWindowLock: 'lyrics-window:lock',
  lyricsWindowFont: 'lyrics-window:font',
  lyricsWindowCommand: 'lyrics-window:command',

  /** TestMode：只有带启动参数且 Authority 校验通过才有内容 */
  testModeStatus: 'testmode:status',
  testModeSnapshot: 'testmode:snapshot',
  testModeAction: 'testmode:action',
  testModeLogs: 'testmode:logs',
  testModeLog: 'testmode:log',
  testModeAuthority: 'testmode:authority',

  dialogOpenFolder: 'dialog:open-folder',
  dialogOpenOutput: 'dialog:open-output',
  dialogConfirm: 'dialog:confirm',
  shellReveal: 'shell:reveal',
  /** 打开 Windows 默认应用设置并定位到 Lyra（文件关联需要用户确认一次） */
  appOpenDefaultApps: 'app:open-default-apps',
  menuShow: 'menu:show',
  playerCommand: 'player:command',
  playerState: 'player:state',
  uiCommand: 'ui:command',
  windowState: 'window:state',
  winMinimize: 'win:minimize',
  winMaximize: 'win:maximize',
  winClose: 'win:close',
  winIsMaximized: 'win:is-maximized',
  winSetFullscreen: 'win:set-fullscreen',
  winIsFullscreen: 'win:is-fullscreen',
  winStateChanged: 'win:state-changed',
  appInfo: 'app:info',
  /** 取走主进程攒下的待打开文件列表（启动参数或第二实例传入） */
  appTakeOpenFiles: 'app:take-open-files',
  /** 主进程 → 渲染进程：有新的待打开文件可取 */
  appOpenFilesAvailable: 'app:open-files-available'
} as const

export type UiCommand =
  | 'play-pause'
  | 'next'
  | 'prev'
  | 'volume-up'
  | 'volume-down'
  | 'search'
  | 'add-folder'
  | 'transcode-view'
  | 'settings'
  | 'locate-current'
  | 'toggle-right-panel'
  | 'testmode'

export type MenuGroup = 'file' | 'playback' | 'view' | 'tools' | 'help'
