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
  menuShow: 'menu:show',
  playerCommand: 'player:command',
  playerState: 'player:state',
  uiCommand: 'ui:command',
  windowState: 'window:state',
  winMinimize: 'win:minimize',
  winMaximize: 'win:maximize',
  winClose: 'win:close',
  winIsMaximized: 'win:is-maximized',
  winStateChanged: 'win:state-changed',
  appInfo: 'app:info'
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
