import { existsSync } from 'node:fs'
import type { Track } from '@shared/types'
import { formatRegistry, resolveFileWithFormat } from './format-resolvers'
import { updateTrackDecoded } from './library'

/*
 * 「曲目 → 真正可播放/可转码的文件」的统一出口。
 *
 * 普通曲目直接返回原始路径；由扩展解析器解码的曲目优先用解码缓存。
 * 缓存被清掉（扩展升级、清缓存、手动删除）时按需重新调用解析器；
 * 没有可用解析器时返回 null，调用方据此给出明确错误，而不是把加密文件硬塞给解码器。
 */
export function ensureTrackSource(track: Track): string | null {
  // 普通曲目：没有解码扩展的痕迹
  if (!track.decodedPath && !track.decoderId) return track.path

  if (track.decodedPath && existsSync(track.decodedPath)) return track.decodedPath
  if (!existsSync(track.path)) return null

  const format = formatRegistry.match(track.path)
  if (!format) return null
  try {
    const resolved = resolveFileWithFormat(track.path, format)
    // 缓存 key 里含路径与 mtime，重解析后可能换了一个文件名，回写曲目行
    updateTrackDecoded(track.path, resolved.decodedPath, resolved.resolverId, resolved.resolverName)
    track.decodedPath = resolved.decodedPath
    return resolved.decodedPath
  } catch {
    return null
  }
}

/** 转码入队前的预判：没有解码器时给出明确原因，而不是让 ffmpeg 报未知格式 */
export function describeMissingDecoder(track: Track): string {
  if (track.decoderName) {
    return `曲目由扩展「${track.decoderName}」解码，但对应扩展未启用或解码失败；请启用扩展后重试`
  }
  return '加密或受保护文件需要扩展提供类型解析器；当前没有可用的解码扩展'
}