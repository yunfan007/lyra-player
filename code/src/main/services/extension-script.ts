import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  Interpreter,
  compile,
  isScriptFunction,
  toLys,
  type HostBindings,
  type LysCallable,
  type LysValue,
  toText
} from '@shared/lys'
import type { ExtensionPermission, PlayerSnapshot } from '@shared/types'

/*
 * 扩展脚本封装层：把「一份 .lys 源码」变成可调用对象。
 *
 * 这里是宿主与解释器之间的适配器：
 * - 解释器只认识 HostBindings，不认识 Electron/SQLite；
 * - 真正的副作用（改收藏、发通知、注册命令）通过 ScriptHooks 回调到 ExtensionHost；
 * - 每个危险操作前都 `requirePermission`，权限由宿主注入的 hasPermission 决定。
 */

/** 宿主能力回调。ExtensionHost 实现它，ExtensionScript 只依赖这个接口。 */
export interface ScriptHooks {
  hasPermission: (permission: ExtensionPermission) => boolean
  log: (text: string) => void
  playerState: () => PlayerSnapshot
  control: (action: string, arg?: number) => void
  search: (query: Record<string, unknown>) => unknown
  favorite: (trackId: number, value: boolean) => unknown
  registerCommand: (id: string, title: string, run: LysCallable) => void
  toast: (text: string) => void
  registerTheme: (id: string, name: string, tokens: Record<string, string>) => void
  setLyricsProvider: (fn: LysCallable) => void
  addTimer: (ms: number, callback: LysCallable, repeat: boolean) => number
  cancelTimer: (id: number) => void
}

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
  private lyrics: LysCallable | null = null

  constructor(private readonly hooks: ScriptHooks) {}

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
    interpreter.run(program)
    this.interpreter = interpreter
  }

  runCommand(id: string): void {
    const fn = this.commands.get(id)
    if (!fn) throw new Error(`命令 ${id} 没有对应的处理函数`)
    this.invoke(fn, [])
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
    return this.interpreter.invoke(fn, args)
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
        toast: (text) => {
          requirePermission(hooks, 'ui:command')
          hooks.toast(asText(text))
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
