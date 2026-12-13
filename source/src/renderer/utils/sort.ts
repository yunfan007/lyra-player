/**
 * Lyra · sort
 *
 * 曲目排序工具：按标题/艺术家/专辑/时长/添加时间等字段稳定排序。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import type { Track, TrackSort } from '@shared/types'

// numeric 让「第 2 首」排在「第 10 首」前；sensitivity:base 忽略大小写/重音差异。
const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })

/** 空值当空串，避免 null 参与 Intl 比较时抛错。 */
function text(value: string): string {
  return value || ''
}

function compare(a: Track, b: Track, key: TrackSort): number {
  switch (key) {
    case 'title':
      return collator.compare(text(a.title), text(b.title))
    case 'artist':
      return collator.compare(text(a.artist), text(b.artist)) || collator.compare(text(a.title), text(b.title))
    case 'album':
      return collator.compare(text(a.album), text(b.album)) || collator.compare(text(a.title), text(b.title))
    case 'year':
      return (a.year ?? 0) - (b.year ?? 0)
    case 'durationMs':
      return a.durationMs - b.durationMs
    case 'playCount':
      return a.playCount - b.playCount
    case 'lastPlayedAt':
      return (a.lastPlayedAt ?? 0) - (b.lastPlayedAt ?? 0)
    case 'addedAt':
    default:
      return a.addedAt - b.addedAt
  }
}

/** 视图内的本地排序：专辑/歌单等已经整批取回，点表头就不必再回主进程查一次 */
export function sortTracks(tracks: Track[], key: TrackSort, dir: 'asc' | 'desc'): Track[] {
  const factor = dir === 'desc' ? -1 : 1
  return [...tracks].sort((a, b) => compare(a, b, key) * factor)
}
