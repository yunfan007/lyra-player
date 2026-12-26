import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  Interpreter,
  compile,
  isScriptFunction,
  toLys,
  toHost,
  type HostBindings,
  type LysCallable,
  type LysValue,
  toText
} from '@shared/lys'
import type { ExtensionPermission, PlayerSnapshot } from '@shared/types'
import type { FormatRegistration } from './format-resolvers'
import * as byteOps from './byte-ops'

/*
 * 扩展脚本封装层：把「一份 .lys 源码」变成可调用对象。
 *
 * 这里是宿主与解释器之间的适配器：
 * - 解释器只认识 HostBindings，不认识 Electron/SQLite；
 * - 真正的副作用（改收藏、发通知、注册命令、登记文件类型解析器）通过 ScriptHooks 回调到 ExtensionHost；
 * - 每个危险操作前都 `requirePermission`，权限由宿主注入的 hasPermission 决定。
 */

/** 宿主能力回调。ExtensionHost 实现它，ExtensionScript 只依赖这个接口。 */
export interface SourceSpecFromScript {
  id: string
  name: string
  description: string
  search: LysCallable
  resolve: LysCallable
}

export interface EqPresetFromScript {
  id: string
  name: string
  bands: number[]
  preamp: number
}

export interface ScriptHooks {
  hasPermission: (permission: ExtensionPermission) => boolean
  log: (text: string) => void
  playerState: () => PlayerSnapshot
  /** value 由动作决定：seek 用毫秒数，volume 用 0..1，mute 用布尔值，mode 用模式字符串，曲目用 id */
  control: (action: string, value?: unknown) => void
  search: (query: Record<string, unknown>) => unknown
  favorite: (trackId: number, value: boolean) => unknown
  registerCommand: (id: string, title: string, run: LysCallable) => void
  toast: (text: string, level?: 'normal' | 'ok' | 'warn' | 'error') => void
  registerTheme: (id: string, name: string, tokens: Record<string, string>) => void
  setLyricsProvider: (fn: LysCallable) => void
  addTimer: (ms: number, callback: LysCallable, repeat: boolean) => number
  cancelTimer: (id: number) => void
  /** 登记一个文件类型解析器；ExtensionHost 负责把它放进全局注册表并绑定调用入口 */
  registerFormat: (format: Omit<FormatRegistration, 'extId' | 'invoke'> & { resolve: LysCallable }) => void
  /** 登记音源提供者；ExtensionHost 负责把两个入口接到全局 SourceRegistry */
  registerSource: (source: SourceSpecFromScript) => void
  /** 登记均衡器预设；ExtensionHost 负责放进预设列表并通知界面刷新 */
  registerEqPreset: (preset: EqPresetFromScript) => void
  /** 登记曲目右键命令；run 保存在 ExtensionScript 的私有表里，宿主只拿到展示信息 */
  registerTrackCommand: (id: string, title: string) => void
  storageGet: (key: string) => unknown
  storageSet: (key: string, value: unknown) => void
  storageRemove: (key: string) => boolean
  storageKeys: () => string[]
}

/** 允许订阅的播放事件 */
export const PLAYER_EVENTS = ['track', 'play', 'pause', 'state'] as const
/** 允许订阅的曲库事件 */
export const LIBRARY_EVENTS = ['scanDone', 'played'] as const
/** 单个扩展最多持有的监听器数量（每个事件） */
const MAX_LISTENERS_PER_EVENT = 32
/** 单次脚本调用里字节工具允许处理的累计字节数（512 MB） */
const MAX_BYTE_BUDGET = 512 * 1024 * 1024

// 定时器下限 200ms：再短会变成忙等，主进程会被脚本拖慢；上限 24h，避免溢出。
const MIN_TIMER = 200
const MAX_TIMER = 24 * 60 * 60 * 1000

/** 权限检查的唯一入口；失败直接抛普通 Error，由解释器包成脚本可见的错误。 */
function requirePermission(hooks: ScriptHooks, permission: ExtensionPermission): void {
  if (!hooks.hasPermission(permission)) {
    throw new Error(`缺少权限 ${permission}（要在 manifest 里声明，并让使用者授权）`)
  }
}

/** 任意脚本值转文本；null/undefined 变空串，容器用解释器的展示格式。 */
function asText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  return toText(value as LysValue)
}

/** 只接受普通对象；数组、函数、null 一律当空对象，避免把奇怪形状传进搜索层。 */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** 只接受「脚本函数」：原生函数不允许被脚本转手注册成命令/歌词回调。 */
function asCallable(value: unknown): LysCallable | null {
  return value && typeof value === 'object' && isScriptFunction(value as LysValue) ? (value as LysCallable) : null
}

/**
 * 一个扩展 = 一份 Lys 脚本 + 一套宿主绑定。
 * 脚本没有 Node、没有 DOM、没有网络，也没有 eval —— 它能做的事，只有下面 bindings 里列出来的那些。
 */
export class ExtensionScript {
  private interpreter: Interpreter | null = null
  private readonly commands = new Map<string, LysCallable>()
  /** 曲目右键命令单独一张表：和工具栏命令共享 id 命名空间之外的东西，避免互相覆盖 */
  private readonly trackCommands = new Map<string, LysCallable>()
  private lyrics: LysCallable | null = null
  private readonly playerListeners = new Map<string, LysCallable[]>()
  private readonly libraryListeners = new Map<string, LysCallable[]>()
  /** 本次调用已消耗的字节工具预算；每次 invoke 重新计数 */
  private byteUsed = 0
  /** 扩展已注册的解析器 id，用于拒绝同一扩展内重复登记 */
  private readonly formatIds = new Set<string>()
  /** 已注册的音源 id 与 EQ 预设 id，限制数量并拒绝重复 */
  private readonly sourceIds = new Set<string>()
  private readonly eqPresetIds = new Set<string>()

  constructor(private readonly hooks: ScriptHooks) {}

  /** 字节工具计费：单次调用超过 512 MB 直接中止，防止脚本用原生函数刷爆 CPU */
  private chargeBytes(bytes: number): void {
    if (bytes <= 0) return
    this.byteUsed += bytes
    if (this.byteUsed > MAX_BYTE_BUDGET) {
      throw new Error('单次调用处理的字节数超过上限（512 MB）')
    }
  }

  /**
   * 加载入口脚本。
   * 先 stat 限体积（512KB）再读，避免入口指向一个巨大文件把主进程 IO 卡住；
   * `compile` 会做词法+语法检查，任何错误都在这里抛出，由宿主标记 error 状态。
   */
  load(dir: string, entry: string): void {
    const file = join(dir, entry)
    // 一个扩展入口不该是几十 MB 的文本：读之前先挡掉，避免主进程被 IO 卡住
    const size = statSync(file).size
    if (size > 512 * 1024) throw new Error(`脚本过大（${Math.round(size / 1024)} KB，上限 512 KB）`)
    const source = readFileSync(file, 'utf8')
    const program = compile(source)
    const interpreter = new Interpreter(this.buildBindings())
    this.byteUsed = 0
    interpreter.run(program)
    this.interpreter = interpreter
  }

  runCommand(id: string): void {
    const fn = this.commands.get(id)
    if (!fn) throw new Error(`命令 ${id} 没有对应的处理函数`)
    this.invoke(fn, [])
  }

  /** 执行曲目右键命令；track 由宿主构造为只读快照，脚本拿到的是普通 Lys 映射 */
  runTrackCommand(id: string, track: Record<string, unknown>): void {
    const fn = this.trackCommands.get(id)
    if (!fn) throw new Error(`曲目命令 ${id} 没有对应的处理函数`)
    this.invoke(fn, [toLys(track)])
  }

  /**
   * 调用音源提供者的 search / resolve。返回值经 toHost 转成宿主普通对象，
   * 里面的 parse 仍是 Lys 函数对象，由宿主在拿到网络响应后通过 invokeCallable 回调。
   */
  invokeSource(fn: LysCallable, arg: unknown): unknown {
    return toHost(this.invoke(fn, [toLys(arg)]))
  }

  /** 调用音源描述符里的 parse 回调 */
  invokeSourceCallable(fn: LysCallable, arg: unknown): unknown {
    return toHost(this.invoke(fn, [toLys(arg)]))
  }

  requestLyrics(meta: { title: string; artist: string; album: string; durationMs: number }): string | null {
    if (!this.lyrics) return null
    // meta 必须转成 Lys 值：直接塞 JS 对象会把 Object.prototype 暴露给脚本
    const result = this.invoke(this.lyrics, [toLys(meta)])
    if (typeof result === 'string' && result.trim()) return result
    return null
  }

  /** 统一调用入口：确保脚本已加载，再交给解释器重置 fuel/depth 后执行。 */
  invoke(fn: LysCallable, args: LysValue[]): LysValue {
    if (!this.interpreter) throw new Error('脚本还没有加载完成')
    // 每次脚本调用都是独立的一次预算：定时器/事件回调不会累计消耗上一次的额度
    this.byteUsed = 0
    return this.interpreter.invoke(fn, args)
  }

  /** 调用文件类型解析器的 resolve 函数；会话对象由 format-resolvers 构造并传入 */
  invokeResolver(fn: LysCallable, session: LysValue): LysValue {
    return this.invoke(fn, [session])
  }

  /** 派发播放事件给 `player.on` 注册的监听器 */
  emitPlayerEvent(event: string, payload: unknown): void {
    const list = this.playerListeners.get(event)
    if (!list?.length) return
    const arg = toLys(payload)
    // 复制一份再遍历：监听器里调用 player.off 清空列表时不影响本轮派发
    for (const fn of [...list]) this.invoke(fn, [arg])
  }

  /** 派发曲库事件给 `library.on` 注册的监听器 */
  emitLibraryEvent(event: string, payload: unknown): void {
    const list = this.libraryListeners.get(event)
    if (!list?.length) return
    const arg = toLys(payload)
    for (const fn of [...list]) this.invoke(fn, [arg])
  }

  /** 通用监听器登记：校验事件名、函数类型与数量上限 */
  private addListener(
    table: Map<string, LysCallable[]>,
    allowed: readonly string[],
    event: unknown,
    fn: unknown,
    label: string
  ): boolean {
    const name = asText(event).trim()
    if (!allowed.includes(name)) throw new Error(`${label} 不支持事件「${name}」，可用：${allowed.join(' / ')}`)
    const callable = asCallable(fn)
    if (!callable) throw new Error(`${label} 的第二个参数必须是函数`)
    const list = table.get(name) ?? []
    if (list.length >= MAX_LISTENERS_PER_EVENT) {
      throw new Error(`${label} 的「${name}」监听器过多（每个事件最多 ${MAX_LISTENERS_PER_EVENT} 个）`)
    }
    list.push(callable)
    table.set(name, list)
    return true
  }

  /** 移除某个事件的全部监听器；event 为空时清空该命名空间下所有监听器 */
  private removeListeners(table: Map<string, LysCallable[]>, event: unknown): boolean {
    if (event === null || event === undefined || event === '') {
      table.clear()
      return true
    }
    table.delete(asText(event).trim())
    return true
  }

  /**
   * 组装暴露给脚本的 `lyra.*` API。
   * 每个命名空间都先查权限再做事；参数在这里做类型收窄，解释器不负责业务校验。
   * 新增 API 时必须同时更新权限清单（shared/extension-manifest）和文档。
   */
  private buildBindings(): HostBindings {
    const hooks = this.hooks
    const bindings: HostBindings = {
      log: (text) => {
        // 脚本日志走主进程 stdout，不弹窗、不写文件：调试期够用，也不留隐私成本
        hooks.log(asText(text))
        return null
      },
      now: () => Date.now(),
      // 主动抛错：Lys 没有 throw 语句，需要中止当前调用时调用 lyra.fail("原因")
      fail: (message) => {
        throw new Error(asText(message).trim() || '脚本主动中止')
      },
      // --- 播放控制：全部要求 player:control -------------------------------
      player: {
        state: () => hooks.playerState(),
        play: () => {
          requirePermission(hooks, 'player:control')
          hooks.control('play')
          return true
        },
        pause: () => {
          requirePermission(hooks, 'player:control')
          hooks.control('pause')
          return true
        },
        toggle: () => {
          requirePermission(hooks, 'player:control')
          hooks.control('toggle')
          return true
        },
        next: () => {
          requirePermission(hooks, 'player:control')
          hooks.control('next')
          return true
        },
        prev: () => {
          requirePermission(hooks, 'player:control')
          hooks.control('prev')
          return true
        },
        seek: (ms) => {
          requirePermission(hooks, 'player:control')
          if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) throw new Error('seek 需要毫秒数')
          hooks.control('seek', ms)
          return true
        },
        /** 音量 0..1；传数字后立刻生效，静音状态同时解除，符合普通播放器的直觉 */
        volume: (value) => {
          requirePermission(hooks, 'player:control')
          if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('volume 需要 0..1 的数字')
          hooks.control('volume', Math.min(1, Math.max(0, value)))
          return true
        },
        /** 静音开关；传 true 静音，传 false 恢复 */
        mute: (value) => {
          requirePermission(hooks, 'player:control')
          hooks.control('mute', value === true)
          return true
        },
        /** 队列模式：sequential / repeat-all / repeat-one / shuffle */
        mode: (value) => {
          requirePermission(hooks, 'player:control')
          const mode = asText(value).trim()
          if (!['sequential', 'repeat-all', 'repeat-one', 'shuffle'].includes(mode)) {
            throw new Error('mode 只支持 sequential / repeat-all / repeat-one / shuffle')
          }
          hooks.control('mode', mode)
          return true
        },
        /** 把曲库中的某首曲目插到当前队列末尾（next=true 时插到下一首） */
        enqueue: (trackId, next) => {
          requirePermission(hooks, 'player:control')
          if (typeof trackId !== 'number' || !Number.isInteger(trackId) || trackId <= 0) {
            throw new Error('enqueue 需要曲库里的曲目 id')
          }
          hooks.control(next === true ? 'enqueue-next' : 'enqueue', trackId)
          return true
        },
        /** 从曲库按 id 找到曲目并立即播放 */
        playTrack: (trackId) => {
          requirePermission(hooks, 'player:control')
          if (typeof trackId !== 'number' || !Number.isInteger(trackId) || trackId <= 0) {
            throw new Error('playTrack 需要曲库里的曲目 id')
          }
          hooks.control('play-track', trackId)
          return true
        },
        // 播放事件：track（切歌）/ play / pause / state（任意状态更新，约 500ms 一次）
        on: (event, fn) => {
          requirePermission(hooks, 'player:events')
          return this.addListener(this.playerListeners, PLAYER_EVENTS, event, fn, 'player.on')
        },
        off: (event) => {
          requirePermission(hooks, 'player:events')
          return this.removeListeners(this.playerListeners, event)
        }
      },
      // --- 曲库：只读搜索 + 改收藏，要求 library:read ------------------------
      library: {
        search: (query) => {
          requirePermission(hooks, 'library:read')
          return hooks.search(asRecord(query))
        },
        favorite: (trackId, value) => {
          requirePermission(hooks, 'library:read')
          if (typeof trackId !== 'number') throw new Error('favorite 需要曲目 id')
          return hooks.favorite(trackId, value === true)
        },
        // 曲库事件：scanDone（扫描收尾）/ played（曲目被标记为播放过一次）
        on: (event, fn) => {
          requirePermission(hooks, 'library:read')
          return this.addListener(this.libraryListeners, LIBRARY_EVENTS, event, fn, 'library.on')
        },
        off: (event) => {
          requirePermission(hooks, 'library:read')
          return this.removeListeners(this.libraryListeners, event)
        }
      },
      // --- UI：注册菜单命令 / 轻提示，要求 ui:command -----------------------
      ui: {
        command: (id, title, run) => {
          requirePermission(hooks, 'ui:command')
          const fn = asCallable(run)
          if (!fn) throw new Error('ui.command 的第三个参数必须是函数')
          const key = asText(id).trim()
          const label = asText(title).trim()
          if (!key || !label) throw new Error('ui.command 需要 id 和标题')
          this.commands.set(key, fn)
          hooks.registerCommand(key, label, fn)
          return true
        },
        toast: (text, level) => {
          requirePermission(hooks, 'ui:command')
          const safe = level === 'error' || level === 'warn' || level === 'ok' ? level : 'normal'
          hooks.toast(asText(text), safe)
          return true
        },
        /**
         * 注册一条曲目右键菜单命令；回调收到 { id, title, artist, album, durationMs, codec } 快照，
         * 不包含文件路径与任何磁盘信息，避免扩展借菜单读取用户目录结构。
         */
        trackCommand: (id, title, run) => {
          requirePermission(hooks, 'ui:track')
          const fn = asCallable(run)
          if (!fn) throw new Error('ui.trackCommand 的第三个参数必须是函数')
          const key = asText(id).trim()
          const label = asText(title).trim().slice(0, 64)
          if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(key)) {
            throw new Error('ui.trackCommand 的 id 只能包含字母、数字、点、下划线和连字符（1..32 字符）')
          }
          if (!label) throw new Error('ui.trackCommand 需要标题')
          if (!this.trackCommands.has(key) && this.trackCommands.size >= 40) {
            throw new Error('每个扩展最多注册 40 条曲目菜单命令')
          }
          this.trackCommands.set(key, fn)
          hooks.registerTrackCommand(key, label)
          return true
        }
      },
      // --- 主题：只允许改 CSS 变量且值必须是颜色 -----------------------------
      theme: {
        define: (id, name, tokens) => {
          requirePermission(hooks, 'theme')
          const themeId = asText(id).trim()
          if (!themeId) throw new Error('theme.define 需要主题 id')
          const raw = asRecord(tokens)
          const clean: Record<string, string> = {}
          // 只接受颜色字面量：挡掉 url()/var()/expression() 等可能加载资源或执行代码的值。
          const color = /^(#[0-9a-f]{3,8}|rgba?\([^()]{1,80}\)|hsla?\([^()]{1,80}\)|transparent)$/i
          for (const [key, value] of Object.entries(raw)) {
            // 主题只能改颜色：挡掉 url()/image-set() 一类会触发资源加载的值，也挡掉乱写的属性名
            if (!/^--[a-z0-9-]{1,48}$/i.test(key)) continue
            if (typeof value !== 'string') continue
            const text = value.trim()
            if (color.test(text)) clean[key] = text
          }
          hooks.registerTheme(themeId, asText(name) || themeId, clean)
          return true
        }
      },
      // --- 歌词：只注册一个 provider，由宿主在缺歌词时回调 ----------------
      lyrics: {
        onRequest: (fn) => {
          requirePermission(hooks, 'lyrics:provide')
          const callable = asCallable(fn)
          if (!callable) throw new Error('lyrics.onRequest 需要一个函数')
          this.lyrics = callable
          hooks.setLyricsProvider(callable)
          return true
        }
      },
      // --- 文件类型解析器：扩展先解码，再把结果交给官方解析器链路 --------------
      formats: {
        register: (spec) => {
          requirePermission(hooks, 'format:provide')
          const raw = asRecord(spec)
          const id = asText(raw.id).trim()
          if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(id)) {
            throw new Error('formats.register 的 id 只能包含字母、数字、点、下划线和连字符（1..32 字符）')
          }
          if (this.formatIds.has(id)) throw new Error(`本扩展已经注册过解析器 id「${id}」`)
          const name = asText(raw.name).trim().slice(0, 64) || id

          const rawExts = Array.isArray(raw.extensions) ? raw.extensions : []
          const extensions: string[] = []
          for (const item of rawExts) {
            const ext = asText(item).trim().toLowerCase().replace(/^\./, '')
            if (!/^[a-z0-9]{1,16}$/.test(ext)) throw new Error(`formats.register 的后缀「${ext}」不合法（只允许字母数字）`)
            if (!extensions.includes(ext)) extensions.push(ext)
          }
          if (!extensions.length) throw new Error('formats.register 至少要声明一个文件后缀 extensions')
          if (extensions.length > 16) throw new Error('formats.register 最多声明 16 个后缀')

          let magic = ''
          if (raw.magic !== undefined && raw.magic !== null && raw.magic !== '') {
            if (typeof raw.magic !== 'string') throw new Error('formats.register 的 magic 必须是 ASCII 字符串')
            for (let i = 0; i < raw.magic.length; i += 1) {
              if (raw.magic.charCodeAt(i) > 255) throw new Error('formats.register 的 magic 必须是单字节 ASCII')
            }
            if (raw.magic.length > 32) throw new Error('formats.register 的 magic 最长 32 字节')
            magic = raw.magic
          }

          // 优先级必须有限；不传默认 0，数字越大越先被匹配
          const priority =
            typeof raw.priority === 'number' && Number.isFinite(raw.priority) ? Math.trunc(raw.priority) : 0
          const resolve = asCallable(raw.resolve)
          if (!resolve) throw new Error('formats.register 需要 resolve 函数')

          this.formatIds.add(id)
          hooks.registerFormat({ id, name, extensions, magic, priority, resolve })
          return true
        }
      },
      // --- 音源提供者：搜索/解析交给宿主代发，扩展只写解析与转换 ---------------
      sources: {
        register: (spec) => {
          requirePermission(hooks, 'source:provide')
          const raw = asRecord(spec)
          const id = asText(raw.id).trim()
          if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(id)) {
            throw new Error('sources.register 的 id 只能包含字母、数字、点、下划线和连字符（1..32 字符）')
          }
          if (this.sourceIds.has(id)) throw new Error(`本扩展已经注册过音源 id「${id}」`)
          if (this.sourceIds.size >= 8) throw new Error('每个扩展最多注册 8 个音源提供者')
          const name = asText(raw.name).trim().slice(0, 64) || id
          const description = asText(raw.description).trim().slice(0, 300)
          const search = asCallable(raw.search)
          if (!search) throw new Error('sources.register 需要 search 函数')
          const resolve = asCallable(raw.resolve)
          if (!resolve) throw new Error('sources.register 需要 resolve 函数')
          this.sourceIds.add(id)
          hooks.registerSource({ id, name, description, search, resolve })
          return true
        }
      },
      // --- 均衡器预设：10 段固定频段，每段 -12..12 dB ---------------------------
      eq: {
        register: (spec) => {
          requirePermission(hooks, 'audio:eq')
          const raw = asRecord(spec)
          const id = asText(raw.id).trim()
          if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(id)) {
            throw new Error('eq.register 的 id 只能包含字母、数字、点、下划线和连字符（1..32 字符）')
          }
          if (this.eqPresetIds.has(id)) throw new Error(`本扩展已经注册过均衡器预设「${id}」`)
          if (this.eqPresetIds.size >= 16) throw new Error('每个扩展最多注册 16 个均衡器预设')
          const name = asText(raw.name).trim().slice(0, 48) || id
          const rawBands = Array.isArray(raw.bands) ? raw.bands : []
          if (rawBands.length !== 10) throw new Error('eq.register 的 bands 必须是长度 10 的列表（对应 10 段频段）')
          const bands: number[] = []
          for (const item of rawBands) {
            if (typeof item !== 'number' || !Number.isFinite(item) || item < -12 || item > 12) {
              throw new Error('eq.register 的每个频段增益必须是 -12..12 之间的数字')
            }
            bands.push(Math.round(item * 10) / 10)
          }
          let preamp = 0
          if (raw.preamp !== undefined && raw.preamp !== null) {
            if (typeof raw.preamp !== 'number' || !Number.isFinite(raw.preamp)) {
              throw new Error('eq.register 的 preamp 必须是数字')
            }
            preamp = Math.min(12, Math.max(-12, Math.round(raw.preamp * 10) / 10))
          }
          this.eqPresetIds.add(id)
          hooks.registerEqPreset({ id, name, bands, preamp })
          return true
        }
      },
      // --- 扩展私有持久化：每扩展独立文件，无需额外权限 ------------------------
      // 注意：写入方法叫 put 而不是 set，因为 `set` 是 Lys 的关键字，无法用点号访问 obj.set(...)
      storage: {
        get: (key, fallback) => {
          const value = hooks.storageGet(storageKey(key))
          return value === undefined ? (fallback === undefined ? null : fallback) : value
        },
        put: (key, value) => {
          hooks.storageSet(storageKey(key), value)
          return true
        },
        remove: (key) => hooks.storageRemove(storageKey(key)),
        keys: () => hooks.storageKeys()
      },
      // --- 字节工具：纯函数，无权限门槛，单次调用累计 512 MB 上限 ----------------
      bytes: {
        byte: (data, index) => {
          this.chargeBytes(1)
          return byteOps.byteAt(data, index)
        },
        char: (code) => byteOps.byteChar(code),
        fromList: (list) => {
          const out = byteOps.bytesFromList(list)
          this.chargeBytes(out.length)
          return out
        },
        toList: (data) => {
          const out = byteOps.bytesToList(data)
          this.chargeBytes(out.length)
          return out
        },
        slice: (data, start, end) => {
          const out = byteOps.bytesSlice(data, start, end)
          this.chargeBytes(out.length)
          return out
        },
        utf8Decode: (data) => {
          const out = byteOps.utf8Decode(data)
          this.chargeBytes(typeof data === 'string' ? data.length : 0)
          return out
        },
        utf8Encode: (text) => {
          const out = byteOps.utf8Encode(text)
          this.chargeBytes(out.length)
          return out
        },
        base64Decode: (text) => {
          const out = byteOps.base64Decode(text)
          this.chargeBytes(out.length)
          return out
        },
        base64Encode: (data) => {
          const out = byteOps.base64Encode(data)
          this.chargeBytes(typeof data === 'string' ? data.length : 0)
          return out
        },
        hexEncode: (data) => {
          const out = byteOps.hexEncode(data)
          this.chargeBytes(typeof data === 'string' ? data.length : 0)
          return out
        },
        hexDecode: (text) => {
          const out = byteOps.hexDecode(text)
          this.chargeBytes(out.length)
          return out
        },
        xor: (data, key) => {
          const out = byteOps.xorRepeat(data, key)
          this.chargeBytes(out.length)
          return out
        },
        rc4: (data, key) => {
          const out = byteOps.rc4(data, key)
          this.chargeBytes(out.length)
          return out
        },
        aesEcbDecrypt: (data, key, unpad) => {
          const out = byteOps.aesEcbDecrypt(data, key, unpad)
          this.chargeBytes(out.length)
          return out
        }
      },
      // --- JSON：把 JSON 文本转成纯 Lys 值，方便解析容器内嵌的元数据 ------------
      json: {
        parse: (text) => {
          if (typeof text !== 'string') throw new Error('json.parse 需要字符串')
          if (text.length > 256 * 1024) throw new Error('json.parse 输入超过 256 KB 上限')
          // 简易嵌套深度检查：防止超深 JSON 让 toLys 递归爆栈拖垮主进程
          let depth = 0
          let maxDepth = 0
          let inString = false
          let escaped = false
          for (let i = 0; i < text.length; i += 1) {
            const ch = text[i]
            if (inString) {
              if (escaped) escaped = false
              else if (ch === '\\') escaped = true
              else if (ch === '"') inString = false
              continue
            }
            if (ch === '"') inString = true
            else if (ch === '{' || ch === '[') {
              depth += 1
              if (depth > maxDepth) maxDepth = depth
              if (depth > 32) throw new Error('json.parse 嵌套层数超过 32 层')
            } else if (ch === '}' || ch === ']') depth -= 1
          }
          try {
            return JSON.parse(text) as unknown
          } catch (err) {
            throw new Error(`json.parse 解析失败：${(err as Error).message}`)
          }
        },
        stringify: (value) => {
          let out: string
          try {
            out = JSON.stringify(value)
          } catch (err) {
            throw new Error(`json.stringify 失败：${(err as Error).message}`)
          }
          if (typeof out !== 'string') out = 'null'
          if (out.length > 256 * 1024) throw new Error('json.stringify 输出超过 256 KB 上限')
          return out
        }
      },
      // --- 定时器：宿主管理句柄，扩展卸载时统一清理 --------------------------
      timer: {
        after: (ms, fn) => {
          const callable = asCallable(fn)
          if (!callable) throw new Error('timer.after 的第二个参数必须是函数')
          return hooks.addTimer(clampTimer(ms), callable, false)
        },
        every: (ms, fn) => {
          const callable = asCallable(fn)
          if (!callable) throw new Error('timer.every 的第二个参数必须是函数')
          return hooks.addTimer(clampTimer(ms), callable, true)
        },
        cancel: (id) => {
          if (typeof id === 'number') hooks.cancelTimer(id)
          return true
        }
      }
    }
    return bindings
  }
}

/** 定时器间隔夹取：非数字按最小值，超界夹到上下限。 */
function clampTimer(ms: unknown): number {
  const value = typeof ms === 'number' && Number.isFinite(ms) ? ms : MIN_TIMER
  return Math.min(MAX_TIMER, Math.max(MIN_TIMER, Math.round(value)))
}

/** 私有存储键校验：拒绝空键、超长键与 __proto__ 一类会污染对象的键 */
function storageKey(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(raw)) {
    throw new Error('storage 的键只能由 1-64 位字母、数字、点、下划线、连字符组成')
  }
  return raw
}
