import type { AppSettings, WindowState } from '@shared/types'
import { DEFAULT_SETTINGS, DEFAULT_WINDOW_STATE } from '@shared/constants'
import { getDb } from './db'

/**
 * 设置以 JSON 存在 settings 表里，读写两端都要能容忍旧结构：
 * - 读取时用默认值做深合并，缺字段自动补齐；
 * - 写入时整对象覆盖，因此调用方应先 get 再改（setSettings 已处理浅合并）。
 */

/**
 * 默认值兜底：存进去的对象只覆盖它有的键。
 * 老版本存下来的 desktopLyrics 少了新字段时，界面读到的仍然是完整结构，
 * 而不是一串 undefined（那会让字号、锁定状态直接失效）。
 */
function mergeDefaults<T>(fallback: T, stored: unknown): T {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return fallback
  if (!fallback || typeof fallback !== 'object' || Array.isArray(fallback)) return stored as T
  const out: Record<string, unknown> = { ...(fallback as Record<string, unknown>) }
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    const base = out[key]
    out[key] =
      base && typeof base === 'object' && !Array.isArray(base) ? mergeDefaults(base, value) : value
  }
  return out as T
}

/** 读取并解析；JSON 损坏、键不存在都退回默认值，设置层永不抛错。 */
function readRaw<T>(key: string, fallback: T): T {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    if (!row) return fallback
    return mergeDefaults(fallback, JSON.parse(row.value))
  } catch {
    return fallback
  }
}

/** UPSERT：同一 key 只保留最新值，避免设置表无限膨胀。 */
function writeRaw(key: string, value: unknown): void {
  getDb()
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .run(key, JSON.stringify(value))
}

export function getSettings(): AppSettings {
  return readRaw<AppSettings>('app', DEFAULT_SETTINGS)
}

/** 顶层浅合并：patch 里没提到的键保持原值，适合只改一两个设置项的场景。 */
export function setSettings(patch: Partial<AppSettings>): AppSettings {
  const next = { ...getSettings(), ...patch }
  writeRaw('app', next)
  return next
}

export function getWindowState(): WindowState {
  return readRaw<WindowState>('window', DEFAULT_WINDOW_STATE)
}

export function setWindowState(state: WindowState): void {
  writeRaw('window', state)
}

export function getLastFolder(): string {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get('last-folder') as
      | { value: string }
      | undefined
    const parsed: unknown = row ? JSON.parse(row.value) : ''
    return typeof parsed === 'string' ? parsed : ''
  } catch {
    return ''
  }
}

export function setLastFolder(path: string): void {
  writeRaw('last-folder', path)
}
