import { z } from 'zod'
import type { ExtensionPermission } from '@shared/types'

export const EXTENSION_PERMISSIONS = [
  'library:read',
  'player:control',
  'player:events',
  'ui:command',
  'theme',
  'lyrics:provide',
  'format:provide'
] as const satisfies readonly ExtensionPermission[]

/** 当前脚本语言版本：2 = Lys 脚本（apiVersion 1 的受限 JS 已不再加载） */
export const EXTENSION_API_VERSION = 2

export const EXTENSION_ENTRY_PATTERN = /\.lys$/i

/**
 * 扩展 manifest 校验：apiVersion 固定为 2，入口必须是 .lys 脚本，
 * id 需为小写字母数字开头、仅含 . _ -，避免路径穿越与重名。
 */
export const manifestSchema = z.object({
  id: z
    .string()
    .min(3)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'id 只能包含字母、数字、点、下划线、连字符'),
  name: z.string().min(1).max(64),
  version: z.string().min(1).max(32),
  description: z.string().max(300).optional(),
  author: z.string().max(64).optional(),
  apiVersion: z.literal(EXTENSION_API_VERSION),
  main: z
    .string()
    .min(1)
    .max(120)
    .regex(EXTENSION_ENTRY_PATTERN, '入口必须是 .lys 脚本（旧的 .js 扩展不再支持）'),
  permissions: z.array(z.enum(EXTENSION_PERMISSIONS)),
  contributes: z
    .object({
      commands: z.array(z.object({ id: z.string(), title: z.string() })).optional()
    })
    .optional()
})

export type ParsedManifest = z.infer<typeof manifestSchema>

/** main 字段不允许跳出扩展目录（../ 或绝对路径） */
export function isSafeEntry(entry: string): boolean {
  if (!entry) return false
  if (entry.startsWith('/') || entry.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(entry)) return false
  return !entry.split(/[\\/]/).includes('..')
}
