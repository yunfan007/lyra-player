/**
 * TestMode 的「凭证」与共享类型。
 *
 * TestMode 不是调试器，也不是后门：它要求程序目录里放一份 Authority 文件，
 * 文件里的四个字段互相咬合（Auth 是 Key 前后两半的异或），缺一行、错一位都不开。
 * 这段校验纯粹、无副作用，所以能被单测稳稳覆盖。
 */

/** 认这几种写法：`Lyra.exe /TestMode`、`-TestMode`、`--TestMode`，大小写不敏感 */
export const TESTMODE_FLAGS = ['/testmode', '-testmode', '--testmode'] as const

export function hasTestModeFlag(argv: readonly string[]): boolean {
  return argv.some((arg) => TESTMODE_FLAGS.includes(arg.toLowerCase() as (typeof TESTMODE_FLAGS)[number]))
}

export interface AuthorityInfo {
  /** ≤16 字符，任意字符串 */
  user: string
  /** 5 位纯数字 */
  id: string
  /** 16 位二进制 */
  key: string
  /** 8 位二进制 = key 前 8 位 ⊕ 后 8 位 */
  auth: string
}

export type AuthorityCheck = { ok: true; info: AuthorityInfo } | { ok: false; reason: string }

/** Key 前后两半逐位异或，得到 8 位二进制；这就是 Auth 该写的东西 */
export function expectedAuth(key: string): string {
  let out = ''
  for (let i = 0; i < 8; i += 1) {
    out += key[i] === key[i + 8] ? '0' : '1'
  }
  return out
}

const FIELDS = ['user', 'id', 'key', 'auth'] as const

/**
 * 解析 Authority 文本。
 * 宽松的地方只有三处：行尾 CRLF、行首尾空白、`#` 开头的注释行。
 * 其余一律严格 —— 这份文件存在的意义就是"不是随手就能凑出来"。
 */
export function parseAuthority(raw: string, limits = { maxUser: 16 }): AuthorityCheck {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'Authority 文件是空的' }

  const values: Partial<Record<(typeof FIELDS)[number], string>> = {}
  const lines = raw.split(/\r?\n/)

  for (const line of lines) {
    const text = line.trim()
    if (!text || text.startsWith('#')) continue

    const eq = text.indexOf('=')
    if (eq <= 0) return { ok: false, reason: `无法识别的行：「${text.slice(0, 40)}」` }

    const name = text.slice(0, eq).trim().toLowerCase()
    const value = text.slice(eq + 1).trim()

    if (!(FIELDS as readonly string[]).includes(name)) {
      return { ok: false, reason: `未知字段「${name}」，只认 User / ID / Key / Auth` }
    }
    if (values[name as (typeof FIELDS)[number]] !== undefined) {
      return { ok: false, reason: `字段「${name}」写了不止一次` }
    }
    values[name as (typeof FIELDS)[number]] = value
  }

  for (const field of FIELDS) {
    if (values[field] === undefined) return { ok: false, reason: `缺少 ${field.toUpperCase()}= 这一行` }
  }

  const user = values.user as string
  const id = values.id as string
  const key = values.key as string
  const auth = values.auth as string

  if (user.length === 0) return { ok: false, reason: 'User 是空的' }
  if (user.length > limits.maxUser) return { ok: false, reason: `User 超过 ${limits.maxUser} 个字符` }
  if (!/^\d{5}$/.test(id)) return { ok: false, reason: 'ID 必须是 5 位纯数字' }
  if (!/^[01]{16}$/.test(key)) return { ok: false, reason: 'Key 必须是 16 位二进制（只含 0 和 1）' }
  if (!/^[01]{8}$/.test(auth)) return { ok: false, reason: 'Auth 必须是 8 位二进制（只含 0 和 1）' }

  const expected = expectedAuth(key)
  if (auth !== expected) {
    return { ok: false, reason: 'Auth 与 Key 对不上（应为 Key 前 8 位与后 8 位的异或）' }
  }

  return { ok: true, info: { user, id, key, auth } }
}

export interface TestModeStatus {
  /** 是否真的开起来了：带了启动参数且 Authority 校验通过 */
  active: boolean
  /** 带了启动参数但没通过校验时的原因；没带参数时为空 */
  reason: string
  user: string
  id: string
  /** Authority 文件的位置，方便对着改 */
  path: string
  /** Key 只露末四位，够核对、不够冒用 */
  keyTail: string
  startedAt: number
  /** 启动参数原文，排查「到底有没有传进去」 */
  argv: string[]
}

export type LogLevel = 'log' | 'warn' | 'error'
export type LogSource = 'main' | 'renderer'

export interface LogEntry {
  id: number
  at: number
  level: LogLevel
  source: LogSource
  text: string
}

export interface TestModeSnapshot {
  app: {
    version: string
    electron: string
    chrome: string
    node: string
    platform: string
    arch: string
    uptimeSec: number
    packaged: boolean
    exeDir: string
    userData: string
    cwd: string
  }
  memory: { rssMb: number; heapUsedMb: number; heapTotalMb: number }
  player: {
    trackId: number | null
    title: string
    artist: string
    album: string
    playing: boolean
    positionMs: number
    durationMs: number
    volume: number
    queueMode: string
  }
  library: {
    audio: number
    video: number
    favorites: number
    folders: number
    scanning: boolean
    unsupported: number
    playlists: number
  }
  windows: {
    mainVisible: boolean
    mainMaximized: boolean
    lyricsOpen: boolean
    lyricsLocked: boolean
    lyricsFontSize: number
  }
  extensions: { id: string; name: string; enabled: boolean; status: string; errors: number; lastError: string }[]
  ffmpeg: { available: boolean; path: string; version: string }
  native: { sniff: boolean }
  testmode: TestModeStatus
}

export type TestModeAction =
  | 'scan'
  | 'cancel-scan'
  | 'clear-library'
  | 'reset-settings'
  | 'reload-window'
  | 'open-userdata'
  | 'open-app-dir'
  | 'export-report'
  | 'collect-garbage'
  | 'reveal-current'
  | 'lyrics-toggle'
  | 'lyrics-lock'
  | 'window-show'
  | 'window-hide'
  | 'extensions-reload'
  | 'extensions-disable-all'
  | 'clear-logs'
  | 'marker'
  | 'ui-command'

export interface TestModeActionResult {
  ok: boolean
  message: string
}
