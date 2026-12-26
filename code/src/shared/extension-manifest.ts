import { z } from 'zod'
import type { ExtensionPermission } from '@shared/types'

export const EXTENSION_PERMISSIONS = [
  'library:read',
  'player:control',
  'player:events',
  'ui:command',
  'ui:track',
  'theme',
  'lyrics:provide',
  'format:provide',
  'source:provide',
  'audio:eq',
  'network'
] as const satisfies readonly ExtensionPermission[]

/** 当前脚本语言版本：2 = Lys 脚本（apiVersion 1 的受限 JS 已不再加载） */
export const EXTENSION_API_VERSION = 2

export const EXTENSION_ENTRY_PATTERN = /\.lys$/i

/**
 * 允许清单里的域名格式：普通主机名，或 `*.example.com` 形式的通配子域。
 * 不接受协议、端口、路径、单独的 `*`，避免扩展写一个过宽的规则把整张网打开。
 */
export const NETWORK_HOST_PATTERN =
  /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

/**
 * 扩展 manifest 校验：apiVersion 固定为 2，入口必须是 .lys 脚本，
 * id 需为字母数字开头、仅含 . _ -，避免路径穿越与重名。
 *
 * networkHosts 只在声明了 network 权限时才有意义；如果声明了 network 却
 * 没有列出任何主机，说明作者忘了写白名单，直接在导入阶段拒绝，避免运行期才发现。
 */
export const manifestSchema = z
  .object({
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
    permissions: z.array(z.enum(EXTENSION_PERMISSIONS)).max(32),
    networkHosts: z
      .array(z.string().trim().min(1).max(253).regex(NETWORK_HOST_PATTERN, '域名格式不合法（只写主机名或 *.主机名）'))
      .max(32)
      .optional(),
    contributes: z
      .object({
        commands: z.array(z.object({ id: z.string(), title: z.string() })).optional()
      })
      .optional()
  })
  .superRefine((manifest, ctx) => {
    if (manifest.permissions.includes('network') && !(manifest.networkHosts && manifest.networkHosts.length)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['networkHosts'],
        message: '声明了 network 权限就必须同时用 networkHosts 列出允许访问的域名'
      })
    }
  })

export type ParsedManifest = z.infer<typeof manifestSchema>

/** main 字段不允许跳出扩展目录（../ 或绝对路径） */
export function isSafeEntry(entry: string): boolean {
  if (!entry) return false
  if (entry.startsWith('/') || entry.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(entry)) return false
  return !entry.split(/[\\/]/).includes('..')
}

/** 规范化域名清单：小写、去重、去空白；顺序保留，便于展示与比较。 */
export function normalizeNetworkHosts(hosts: string[] | undefined): string[] {
  const out: string[] = []
  for (const raw of hosts ?? []) {
    const host = String(raw ?? '').trim().toLowerCase()
    if (!host || !NETWORK_HOST_PATTERN.test(host) || out.includes(host)) continue
    out.push(host)
  }
  return out
}

/**
 * 判断主机名是否命中清单。
 * - `example.com` 只匹配它自己；
 * - `*.example.com` 匹配任意一级或多级子域（`a.example.com`、`x.y.example.com`），
 *   但不匹配裸域 `example.com`，避免作者以为写了通配就顺带放行主站。
 */
export function hostMatches(hostname: string, patterns: string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (!host) return false
  return patterns.some((pattern) => {
    const rule = pattern.trim().toLowerCase()
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1) // 保留前导点：.example.com
      return host.endsWith(suffix) && host.length > suffix.length
    }
    return host === rule
  })
}