/** 文件名安全化与命名模板展开：主进程与测试共用，不依赖 Electron */

/**
 * 去掉 Windows 非法字符、压平连续点（避免 `..` 目录穿越）、
 * 收尾空白与句点（Windows 会静默丢弃结尾的点与空格），限制长度。
 */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function sanitizeSegment(value: string): string {
  // 按码点截断：直接 slice 会把 emoji 的代理对劈成半个字符，Windows 会拒绝这种路径
  let cleaned = Array.from(
    value
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '')
  )
    .slice(0, 80)
    .join('')
    .replace(/[.\s]+$/g, '')
  // CON、NUL、COM1 这类是 Windows 的设备名，哪怕带扩展名也写不进去
  const stem = cleaned.split('.')[0] ?? ''
  if (RESERVED_NAMES.test(stem)) cleaned = `_${cleaned}`
  return cleaned
}

/** 清洗后必须至少含一个字母或数字，否则用兜底词替代，避免生成 `_`、`-` 这类目录名 */
function safeSegment(value: string, fallback: string): string {
  const cleaned = sanitizeSegment(value)
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : fallback
}

export interface TemplateData {
  artist: string
  album: string
  track: number | null
  title: string
}

export const TEMPLATE_TOKENS = ['artist', 'album', 'track', 'title'] as const

/**
 * 展开 `{artist}/{album}/{track} {title}` 这类命名模板。
 * 未知字段保留占位符不动，便于表单提示而不是生成空路径段。
 */
export function expandTemplate(template: string, data: TemplateData): string {
  const map: Record<string, string> = {
    artist: safeSegment(data.artist, '未知艺术家'),
    album: safeSegment(data.album, '未知专辑'),
    title: safeSegment(data.title, '未命名'),
    track: data.track ? String(data.track).padStart(2, '0') : '01'
  }
  return template.replace(/\{(artist|album|track|title)\}/g, (whole, key: string) => map[key] ?? whole)
}

/** 模板里是否还残留未知占位符（用于表单校验提示） */
export function hasUnknownToken(template: string): boolean {
  const unknown = template.match(/\{[^}]*\}/g) ?? []
  return unknown.some((token) => !TEMPLATE_TOKENS.some((name) => token === `{${name}}`))
}

/**
 * 把展开后的模板压成一段「只能更深的相对路径」：
 * 模板本身是用户手写的，`../..`、`C:\` 都不能让输出跑出所选目录。
 * 返回统一用 `/` 分隔，交给 path.join 时两种分隔符都认。
 */
export function safeRelativePath(value: string): string {
  const parts: string[] = []
  for (const raw of value.split(/[\\/]+/)) {
    if (!raw || raw === '.' || raw === '..') continue
    // `C:` 这类盘符段在拼接时没有意义，直接丢掉
    if (/^[a-zA-Z]:$/.test(raw)) continue
    const cleaned = sanitizeSegment(raw)
    if (cleaned) parts.push(cleaned)
  }
  return parts.join('/')
}
