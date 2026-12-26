import { BrowserWindow, app, dialog, globalShortcut, nativeTheme, protocol, session } from 'electron'
import { createReadStream, existsSync, mkdirSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { ScanProgress } from '@shared/types'
import { CH } from '@shared/channels'
import { openDatabase, closeDatabase } from './services/db'
import { initCovers, resolveCoverFile } from './services/covers'
import { getTrackByPath, listScanFolders } from './services/library'
import { scanFolder } from './services/scanner'
import { configureDecodedCache } from './services/format-resolvers'
import { enqueueOpenFiles, parseOpenFiles } from './services/open-files'
import { ensureTrackSource } from './services/media-source'
import { getSettings } from './services/settings'
import { ExtensionHost } from './services/extensions'
import { createMainWindow, getMainWindow, markQuitting, sendToMain, showMainWindow } from './window'
import { createTray, destroyTray } from './tray'
import {
  destroyLyricsWindow,
  showLyricsWindow,
  toggleLyricsLock,
  toggleLyricsWindow
} from './lyrics-window'
import { registerIpc, sendScanProgress } from './ipc'
import { setExtensionMenu } from './menu'
import { testMode } from './services/testmode'

/**
 * Windows 的硬件媒体键（耳机线控、键盘上一首/下一首）由 Chromium 的媒体会话接住，
 * 但这套处理在 Electron 里默认没开。打开后，窗口收进托盘、渲染进程被隐藏，
 * 系统媒体面板仍然是同一个会话，耳机按键依旧路由到这里。
 */
app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService')
// 双击关联文件启动时没有用户手势，允许直接自动播放
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

/**
 * 调试只走 TestMode，不走 Electron 自带那一套：
 * 先把远程调试端口这类「从外面挂上来」的入口摘掉，窗口那边再关掉 devtools。
 */
app.commandLine.removeSwitch('remote-debugging-port')
app.commandLine.removeSwitch('remote-debugging-pipe')

/** TestMode 要在建窗口之前就知道开没开，菜单和窗口行为都看它 */
testMode.init()

/**
 * 便携版：electron-builder 的 portable 目标会注入 exe 所在目录。
 * 把 userData 挪到 exe 旁边的 LyraData，曲库、设置、封面都跟着走，换台机器解压即用。
 * 目录不可写（只读介质、无权限）就退回默认位置，不让程序直接起不来。
 */
function applyPortableDataDir(): void {
  const portableDir = process.env['PORTABLE_EXECUTABLE_DIR']
  if (!portableDir) return
  const dataDir = join(portableDir, 'LyraData')
  try {
    mkdirSync(dataDir, { recursive: true })
    app.setPath('userData', dataDir)
  } catch (err) {
    console.warn('[portable] 数据目录不可写，改用默认用户目录', err)
  }
}

applyPortableDataDir()

/**
 * 文件关联：双击音频文件时系统把路径放在命令行里。
 * 先收集起来，渲染层启动完成后自行取走并自动播放；第二实例由下面的事件补进来。
 */
enqueueOpenFiles(parseOpenFiles(process.argv))

/** 任何 webContents 都不许开开发者工具：F12 / Ctrl+Shift+I 一并吃掉 */
app.on('web-contents-created', (_event, contents) => {
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = input.key.toLowerCase()
    const devtoolsCombo =
      key === 'f12' || (input.control && input.shift && ['i', 'j', 'c', 'm'].includes(key))
    if (devtoolsCombo) {
      event.preventDefault()
      return
    }
    if (key === 'f5' && input.control) event.preventDefault()
  })
  contents.on('devtools-opened', () => contents.closeDevTools())
  contents.on('did-finish-load', () => {
    lastRendererLoadAt = Date.now()
  })
})

const MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  alac: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif'
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'lyra-media',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: false }
  }
])

const extensions = new ExtensionHost()
let scanning = false
let cancelRequested = false
/** 最近一次页面加载完成的时刻：用来区分「偶发崩一次」和「一加载就崩」的死循环 */
let lastRendererLoadAt = 0

function allowedRoots(): string[] {
  const roots = listScanFolders().map((f) => resolve(f.path))
  return roots
}

/**
 * 通过 lyra-media:// 提供本地文件。
 *
 * 必须支持 Range：拖动进度条、视频 seek 都靠 206 分段；Chromium 对媒体元素
 * 会先发 `bytes=0-`，再按需续传。HEAD 只回头不回体，省一次磁盘读。
 */
async function serveFile(filePath: string, request: Request): Promise<Response> {
  const info = await stat(filePath)
  const size = info.size
  const type = MIME[extname(filePath).replace('.', '').toLowerCase()] ?? 'application/octet-stream'
  const range = request.headers.get('range')

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    if (match) {
      let start: number
      let end: number
      if (!match[1] && match[2]) {
        // 后缀范围 bytes=-500：浏览器取尾部时会这么写，不能按 0-500 处理
        const suffix = Number.parseInt(match[2], 10)
        start = Math.max(0, size - suffix)
        end = size - 1
      } else {
        start = match[1] ? Number.parseInt(match[1], 10) : 0
        end = match[2] ? Number.parseInt(match[2], 10) : size - 1
      }
      // 播放器经常发一个远大于文件大小的 end（bytes=0-999999999），按规范夹到文件末尾而不是 416
      end = Math.min(end, size - 1)
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${size}`, 'Access-Control-Allow-Origin': '*' }
        })
      }
      const headers = {
        'Content-Type': type,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*'
      }
      if (request.method === 'HEAD') return new Response(null, { status: 206, headers })
      const stream = createReadStream(filePath, { start, end })
      return new Response(Readable.toWeb(stream) as ReadableStream, { status: 206, headers })
    }
  }

  const headers = {
    'Content-Type': type,
    'Content-Length': String(size),
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*'
  }
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
  const stream = createReadStream(filePath)
  return new Response(Readable.toWeb(stream) as ReadableStream, { status: 200, headers })
}

/**
 * 自定义协议把「文件路径」变成渲染层可用的 URL，同时承担路径校验：
 * 只允许扫描根目录下的文件，或确实在曲库里登记过的路径。
 * 封面单独走 `c/` 命名空间，只能按 sha1 哈希取，不接受任意路径。
 */
function registerMediaProtocol(): void {
  protocol.handle('lyra-media', async (request) => {
    try {
      const url = new URL(request.url)
      const host = url.hostname
      const key = decodeURIComponent(url.pathname.replace(/^\//, ''))

      if (host === 'c') {
        const file = resolveCoverFile(key)
        return file ? serveFile(file, request) : new Response(null, { status: 404 })
      }

      const filePath = resolve(Buffer.from(key, 'base64url').toString('utf8'))
      const roots = allowedRoots()
      const track = getTrackByPath(filePath)
      // 目录被移除后曲目仍留在库里（README 明确说不会顺手删），播放不能因此 403；
      // 精确命中 tracks.path 也放行，查询走 UNIQUE 索引，代价很小。
      const inside = roots.some((root) => filePath === root || filePath.startsWith(root + sep))
      if (!inside && !track) return new Response(null, { status: 403 })
      if (!existsSync(filePath)) return new Response(null, { status: 404 })
      // 扩展解析器解码过的曲目：实际喂给媒体元素的是解码缓存；缓存丢了就按需重解析
      let servePath = filePath
      if (track && (track.decodedPath || track.decoderId)) {
        const source = ensureTrackSource(track)
        if (!source || !existsSync(source)) return new Response(null, { status: 404 })
        servePath = source
      }
      return await serveFile(servePath, request)
    } catch {
      return new Response(null, { status: 500 })
    }
  })
}

function broadcastProgress(progress: ScanProgress): void {
  sendScanProgress(progress)
}

/**
 * 扫描编排：串行处理每个根目录，汇总统计，最后只发一条 done/cancelled。
 * `scanning` 是全局互斥锁，防止用户连点两次扫描把 SQLite 写乱。
 */
async function startScan(folderId?: number): Promise<void> {
  if (scanning) return
  scanning = true
  cancelRequested = false
  const folders = listScanFolders()
  const targets = folderId ? folders.filter((f) => f.id === folderId) : folders

  const totals = { added: 0, updated: 0, removed: 0, unsupported: 0 }
  let failure = ''
  let lastFolder = ''

  try {
    for (const folder of targets) {
      lastFolder = folder.path
      try {
        const summary = await scanFolder(folder, () => cancelRequested, broadcastProgress)
        totals.added += summary.added
        totals.updated += summary.updated
        totals.removed += summary.removed
        totals.unsupported += summary.unsupported
        if (summary.cancelled) break
      } catch (err) {
        // 一个目录读崩（权限、盘符掉线）不该把剩下的目录一起放弃
        failure = (err as Error).message
        console.error('[scan]', folder.path, err)
      }
    }
  } finally {
    // 异常也不能把「正在扫描」这个锁留在原地，否则以后每次点扫描都被吞掉
    scanning = false
  }

  const cancelled = cancelRequested
  const parts = [`新增 ${totals.added}`, `更新 ${totals.updated}`, `移除 ${totals.removed}`]
  const message = cancelled
    ? '扫描已取消'
    : failure
      ? `扫描结束（${parts.join('，')}），但 ${lastFolder || '某个目录'} 失败：${failure}`
      : `完成：${parts.join('，')}`

  // 只发这一条收尾进度：以前这里连发两条 done，界面会刷新两遍、弹两个提示
  broadcastProgress({
    folderId: null,
    phase: cancelled ? 'cancelled' : 'done',
    total: 0,
    processed: 0,
    added: totals.added,
    updated: totals.updated,
    removed: totals.removed,
    unsupported: totals.unsupported,
    currentPath: '',
    message
  })

  // 扩展的 library.on('scanDone') 事件：放在收尾广播之后，保证界面已拿到最新曲库
  try {
    extensions.emitLibraryEvent('scanDone', {
      added: totals.added,
      updated: totals.updated,
      removed: totals.removed,
      unsupported: totals.unsupported,
      cancelled
    })
  } catch (err) {
    console.error('[extensions] scanDone 事件处理失败', err)
  }
}

function applyThemeSource(): void {
  const settings = getSettings()
  nativeTheme.themeSource = settings.theme === 'system' ? 'system' : settings.theme
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  // 已有实例在跑：新进程直接退出，由旧实例的 second-instance 负责把窗口叫出来
  app.quit()
} else {
  app.on('second-instance', (_event, argv, workingDirectory) => {
    // 第二次启动等于「把已经开着的那个拿到前面来」，收进托盘时也一样。
    // 若带了文件参数（双击关联文件而旧实例已在运行），一起入队并提醒界面去取。
    if (enqueueOpenFiles(parseOpenFiles(argv, workingDirectory))) {
      sendToMain(CH.appOpenFilesAvailable, null)
    }
    showMainWindow()
  })

  app.whenReady().then(async () => {
    // 与 electron-builder 的 appId 保持一致，否则任务栏图标/分组会退化成默认图标
    app.setAppUserModelId('studio.lyra.player')
    const userData = app.getPath('userData')
    try {
      openDatabase(join(userData, 'lyra.db'))
    } catch (err) {
      // 曲库文件损坏/被占用时，宁可明确告诉用户文件在哪，也不要让窗口一直不出现
      dialog.showErrorBox(
        'Lyra 无法打开曲库',
        `数据库文件：${join(userData, 'lyra.db')}\n\n${(err as Error).message}\n\n可以先把 lyra.db、lyra.db-wal、lyra.db-shm 一起改名备份后重试；曲库索引会重建，音乐文件不会被动到。`
      )
      app.quit()
      return
    }
    initCovers(join(userData, 'covers'))
    // 扩展解码缓存：<userData>/decoded/<extId>/<key>.<ext>
    configureDecodedCache(join(userData, 'decoded'))

    registerMediaProtocol()
    if (!process.env['ELECTRON_RENDERER_URL']) {
      // 开发模式由 Vite 提供页面，不套这条 CSP；打包后只允许加载自身资源，
      // lyra-media 是唯一的外部媒体来源，脚本一律同源。
      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [
              "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; img-src 'self' lyra-media: data:; media-src 'self' lyra-media: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self'; connect-src 'self'"
            ]
          }
        })
      })
    }

    applyThemeSource()

    // 扩展现在是 Lys 脚本，跑在主进程的解释器里，不再需要独立 session 和自定义协议
    extensions.init(userData, () => {
      sendToMain(CH.extensionsChanged, extensions.list())
      setExtensionMenu(extensions.commands(), (extId, id) => extensions.runCommand(extId, id))
    })

    registerIpc({
      extensions,
      isScanning: () => scanning,
      startScan: (folderId) => {
        void startScan(folderId)
      },
      cancelScan: () => {
        cancelRequested = true
      }
    })

    testMode.configure({
      extensions,
      isScanning: () => scanning,
      startScan: (folderId) => {
        void startScan(folderId)
      },
      cancelScan: () => {
        cancelRequested = true
      }
    })

    createMainWindow()
    createTray()
    setExtensionMenu(extensions.commands(), (extId, id) => extensions.runCommand(extId, id))

    // 带了 /TestMode 却没通过 Authority 校验：不弹窗、不静默，用一条轻提示说清楚
    const mode = testMode.getStatus()
    if (!mode.active && mode.reason) {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        win.webContents.once('did-finish-load', () => {
          sendToMain(CH.extensionsToast, `TestMode 未启用：${mode.reason}`)
        })
      }
    }

    // 上次退出时歌词窗开着，就照原样叫回来（位置、字号、锁定都还在）
    if (getSettings().desktopLyrics.open) showLyricsWindow()

    /**
     * 全局快捷键只给桌面歌词用：主界面藏进托盘、甚至在全屏游戏里，
     * 也能一键叫出歌词或把它锁成鼠标穿透，不必先把主界面翻出来。
     * 注册失败（被别的软件占了）就安静跳过，不能让启动流程崩在这里。
     */
    const bindGlobal = (accelerator: string, handler: () => void): boolean => {
      try {
        return globalShortcut.register(accelerator, handler)
      } catch {
        /* 键位被占用时忽略 */
        return false
      }
    }
    bindGlobal('Control+Alt+D', () => toggleLyricsWindow())
    const lockHotkeyReady = bindGlobal('Control+Alt+L', () => toggleLyricsLock())
    if (!lockHotkeyReady) {
      // Ctrl+Alt+L 被其他软件抢占时，至少再留一个组合键能解锁歌词窗；
      // 否则歌词窗鼠标穿透后用户只能退出程序。
      bindGlobal('Control+Alt+Shift+L', () => toggleLyricsLock())
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // 渲染进程崩溃会连带销毁窗口。这里把原因留在日志里，并在还能救的时候重载一次，
  // 免得用户看到的是「窗口自己没了」。连续崩溃则不重试，避免死循环；
  // 稳定跑过一阵再崩的，属于偶发，计数归零，下次仍然给一次自愈机会。
  let rendererRecoveries = 0
  app.on('render-process-gone', (_event, contents, details) => {
    console.error('[render-process-gone]', details.reason, details.exitCode)
    if (details.reason === 'clean-exit' || contents.isDestroyed()) return
    if (lastRendererLoadAt && Date.now() - lastRendererLoadAt > 60_000) rendererRecoveries = 0
    if (rendererRecoveries >= 2) return
    rendererRecoveries += 1
    setTimeout(() => {
      if (!contents.isDestroyed()) contents.reload()
    }, 800)
  })

  app.on('child-process-gone', (_event, details) => {
    console.error('[child-process-gone]', details.type, details.reason, details.exitCode)
  })

  app.on('before-quit', () => {
    // 标记之后窗口才允许真的关闭，否则点「退出」也会被 close 处理器拦回托盘。
    // 这里只做生命周期标记，数据库必须等窗口的 close/closed 回调跑完再关：
    // close 里还要把窗口位置写回 settings，提前 closeDatabase 会让退出路径抛
    // 「数据库尚未初始化」，用户看到的就是主进程 JavaScript error 弹窗。
    markQuitting()
    testMode.restore()
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    destroyTray()
    destroyLyricsWindow()
    // 所有窗口都已关闭、窗口状态也已落库，最后才释放 SQLite。
    closeDatabase()
  })
}
