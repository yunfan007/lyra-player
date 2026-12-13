/**
 * Lyra · covers
 *
 * 封面缓存服务：从音频标签或同目录图片提取封面，生成缩略图并以 lyra-media://c/ 提供。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

let coverDir = ''

/**
 * 指定封面缓存目录（通常是 userData/covers）。
 * 必须在任何 save/resolve 之前调用；重复调用是幂等的。
 */
export function initCovers(dir: string): void {
  coverDir = dir
  mkdirSync(coverDir, { recursive: true })
}

export function getCoverDir(): string {
  return coverDir
}

function extForMime(mime: string): string {
  if (mime.includes('png')) return 'png'
  if (mime.includes('webp')) return 'webp'
  if (mime.includes('gif')) return 'gif'
  return 'jpg'
}

/** 封面按内容哈希落盘，重复封面只存一份 */
export function saveCoverBuffer(data: Uint8Array, mime = 'image/jpeg'): string {
  const hash = createHash('sha1').update(data).digest('hex')
  const target = join(coverDir, `${hash}.${extForMime(mime)}`)
  if (!existsSync(target)) writeFileSync(target, data)
  return hash
}

/** 封面文件名只可能是 sha1 十六进制；别的一律当不存在，避免 URL 里塞路径穿越 */
const HASH_RE = /^[a-f0-9]{40}$/

/**
 * 按哈希查文件，扩展名可能因原始 MIME 不同而不同，所以逐个试。
 * 返回绝对路径；找不到返回 null，由渲染层显示占位图。
 */
export function resolveCoverFile(hash: string): string | null {
  if (!HASH_RE.test(hash)) return null
  for (const ext of ['jpg', 'png', 'webp', 'gif']) {
    const candidate = join(coverDir, `${hash}.${ext}`)
    if (existsSync(candidate)) return candidate
  }
  return null
}
