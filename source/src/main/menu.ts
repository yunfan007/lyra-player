import { app, BrowserWindow, Menu, type MenuItemConstructorOptions } from 'electron'
import { CH, type MenuGroup } from '@shared/channels'
import { sendToMain } from './window'
import { getSettings } from './services/settings'
import { isLyricsWindowOpen, setLyricsFontSize, setLyricsLocked, toggleLyricsWindow } from './lyrics-window'
import { testMode } from './services/testmode'

interface MenuState {
  playing: boolean
  hasTrack: boolean
}

let state: MenuState = {
  playing: false,
  hasTrack: false
}

let extensionCommands: { extId: string; id: string; title: string }[] = []
let runCommand: (extId: string, id: string) => void = () => undefined

/**
 * 同步扩展贡献的命令到「工具」菜单。
 * 扩展启停/重载后由宿主回调，整棵菜单重建，命令列表始终与运行态一致。
 */
export function setExtensionMenu(
  commands: { extId: string; id: string; title: string }[],
  runner: (extId: string, id: string) => void
): void {
  extensionCommands = commands
  runCommand = runner
  Menu.setApplicationMenu(buildApplicationMenu())
}

export function setMenuState(next: Partial<MenuState>): void {
  const merged = { ...state, ...next }
  // 播放状态每秒都会报几次：状态没变就别重建整个应用菜单，省得反复刷菜单栏
  if (merged.playing === state.playing && merged.hasTrack === state.hasTrack) {
    return
  }
  state = merged
  Menu.setApplicationMenu(buildApplicationMenu())
}

function send(channel: string, payload: unknown): void {
  sendToMain(channel, payload)
}

function ui(command: string): void {
  send(CH.uiCommand, command)
}

/**
 * 菜单里不再挂 accelerator：
 * Electron 的菜单加速键由主进程先吃掉，输入框里敲空格、按 Ctrl+← 编辑文本时
 * 也会被当成「播放/上一首」。这些键统一由渲染进程处理（那里能判断焦点是不是输入框），
 * 菜单项只保留文案与可点击，快捷键提示写在设置页里。
 */
export function buildApplicationMenu(): Menu {
  const fileMenu: MenuItemConstructorOptions = {
    label: '文件',
    submenu: [
      { label: '添加音乐文件夹…（Ctrl+O）', click: () => ui('add-folder') },
      { label: '打开转码…（Ctrl+T）', click: () => ui('transcode-view') },
      { type: 'separator' },
      { label: '设置…（Ctrl+,）', click: () => ui('settings') },
      { type: 'separator' },
      { role: 'quit', label: '退出' }
    ]
  }

  const playbackMenu: MenuItemConstructorOptions = {
    label: '播放',
    submenu: [
      {
        label: state.playing ? '暂停（空格）' : '播放（空格）',
        enabled: state.hasTrack,
        click: () => ui('play-pause')
      },
      { label: '上一首（Ctrl+←）', enabled: state.hasTrack, click: () => ui('prev') },
      { label: '下一首（Ctrl+→）', enabled: state.hasTrack, click: () => ui('next') },
      { type: 'separator' },
      { label: '音量 +（Ctrl+↑）', click: () => ui('volume-up') },
      { label: '音量 -（Ctrl+↓）', click: () => ui('volume-down') },
      { type: 'separator' },
      { label: '定位当前播放（Ctrl+L）', enabled: state.hasTrack, click: () => ui('locate-current') }
    ]
  }

  const viewMenu: MenuItemConstructorOptions = {
    label: '视图',
    submenu: [
      { label: '搜索（Ctrl+F）', click: () => ui('search') },
      { label: '显示 / 隐藏右侧面板', click: () => ui('toggle-right-panel') },
      { type: 'separator' },
      {
        label: isLyricsWindowOpen() ? '关闭桌面歌词' : '桌面歌词',
        click: () => toggleLyricsWindow()
      },
      {
        label: '锁定桌面歌词（鼠标穿透）',
        enabled: isLyricsWindowOpen(),
        type: 'checkbox',
        checked: getSettings().desktopLyrics.locked,
        click: () => setLyricsLocked(!getSettings().desktopLyrics.locked)
      },
      {
        label: '歌词字号',
        enabled: isLyricsWindowOpen(),
        submenu: [
          { label: '增大', click: () => setLyricsFontSize(getSettings().desktopLyrics.fontSize + 2) },
          { label: '减小', click: () => setLyricsFontSize(getSettings().desktopLyrics.fontSize - 2) },
          { label: '恢复默认', click: () => setLyricsFontSize(36) }
        ]
      },
      { type: 'separator' },
      { role: 'togglefullscreen', label: '全屏' }
    ]
  }

  const toolsMenu: MenuItemConstructorOptions = {
    label: '工具',
    submenu: [
      { label: '格式转码', click: () => ui('transcode-view') },
      ...(testMode.isActive()
        ? [
            { type: 'separator' as const },
            { label: `测试模式（${testMode.getStatus().user}）`, click: () => ui('testmode') }
          ]
        : []),
      { type: 'separator' },
      ...(extensionCommands.length
        ? extensionCommands.map((cmd) => ({
            label: cmd.title,
            click: () => runCommand(cmd.extId, cmd.id)
          }))
        : [{ label: '（无扩展命令）', enabled: false }])
    ]
  }

  const helpMenu: MenuItemConstructorOptions = {
    label: '帮助',
    submenu: [
      { label: `关于 Lyra ${app.getVersion()}`, click: () => ui('settings') },
      { label: '快捷键一览', click: () => ui('settings') }
    ]
  }

  return Menu.buildFromTemplate([fileMenu, playbackMenu, viewMenu, toolsMenu, helpMenu])
}

/**
 * 在指定位置弹出某一组子菜单（右键菜单用）。
 * 坐标来自渲染层的 CSS 像素，popup 需要整数，先取整再传。
 */
export function popupMenu(group: MenuGroup, win: BrowserWindow, x: number, y: number): void {
  const full = buildApplicationMenu()
  const index = ['file', 'playback', 'view', 'tools', 'help'].indexOf(group)
  const item = full.items[index]
  const submenu = item?.submenu
  if (!submenu) return
  submenu.popup({ window: win, x: Math.round(x), y: Math.round(y) })
}
