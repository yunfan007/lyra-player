/**
 * Lyra · media
 *
 * 媒体工具：扩展名到 MIME/媒体类型的映射、lyra-media URL 生成与封面 URL。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

/**
 * 路径转 base64url，避免中文、空格、`#`、`?` 破坏 URL。
 * 渲染层没有 Node Buffer，回退到 TextEncoder + btoa；两条路径输出一致。
 */
function toBase64Url(input: string): string {
  const buf = (globalThis as { Buffer?: { from(s: string, enc: string): { toString(enc: string): string } } })
    .Buffer
  if (buf) return buf.from(input, 'utf8').toString('base64url')
  const bytes = new TextEncoder().encode(input)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 本地媒体文件的访问地址，主进程用 lyra-media:// 协议解析并做路径校验 */
export function mediaUrl(filePath: string): string {
  return `lyra-media://f/${toBase64Url(filePath)}`
}

export function coverUrl(hash: string | null | undefined): string {
  return hash ? `lyra-media://c/${hash}` : ''
}

/** 时长格式化：不足 1 小时用 m:ss，超过用 h:mm:ss；非法值显示占位符。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--:--'
  const total = Math.round(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  return h > 0 ? `${h}:${mm}:${String(s).padStart(2, '0')}` : `${mm}:${String(s).padStart(2, '0')}`
}

export function formatBitrate(bps: number | null): string {
  if (!bps) return '—'
  return `${Math.round(bps / 1000)} kbps`
}

/** 按量级选单位：B/KB/MB/GB，只用于展示，不参与计算。 */
export function formatSize(bytes: number): string {
  if (!bytes) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export function basename(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] ?? filePath
}

export function extname(filePath: string): string {
  const name = basename(filePath)
  const idx = name.lastIndexOf('.')
  return idx <= 0 ? '' : name.slice(idx + 1).toLowerCase()
}
