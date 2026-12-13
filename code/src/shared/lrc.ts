/**
 * Lyra · lrc
 *
 * LRC 歌词解析：时间标签、偏移、多时间行、空行与非法行的容错。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

/**
 * 解析结果按时间升序，供歌词面板线性推进或二分定位。
 * 同一行若有多个时间标签（副歌复用），会展开成多条独立记录。
 */

export interface LyricLine {
  timeMs: number
  text: string
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const OFFSET_TAG = /\[offset:\s*([+-]?\d+)\s*\]/i

/** 解析 LRC：支持一行多时间标签、[offset] 偏移、空行与纯文本行 */
export function parseLrc(raw: string): LyricLine[] {
  if (!raw) return []
  // [offset:±ms] 是整首歌词的全局位移，正数表示歌词提前显示，因此从时间戳里减掉。
  const offsetMatch = raw.match(OFFSET_TAG)
  const offset = offsetMatch ? Number.parseInt(offsetMatch[1], 10) : 0

  const lines: LyricLine[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    TIME_TAG.lastIndex = 0
    const stamps: number[] = []
    let match: RegExpExecArray | null
    let lastIndex = 0
    while ((match = TIME_TAG.exec(line)) !== null) {
      const minutes = Number.parseInt(match[1], 10)
      const seconds = Number.parseInt(match[2], 10)
      // 小数位可能是 .5 / .50 / .500，统一右侧补零到毫秒三位。
      const fracRaw = match[3] ?? '0'
      const frac = Number.parseInt(fracRaw.padEnd(3, '0').slice(0, 3), 10)
      stamps.push(minutes * 60_000 + seconds * 1000 + frac)
      lastIndex = TIME_TAG.lastIndex
    }
    if (!stamps.length) continue

    const text = line.slice(lastIndex).trim()
    for (const timeMs of stamps) {
      lines.push({ timeMs: Math.max(0, timeMs - offset), text })
    }
  }

  lines.sort((a, b) => a.timeMs - b.timeMs)
  return lines
}

/** 二分查找最后一个 `timeMs <= positionMs` 的行；歌词每帧都会调用，不能线性扫。 */
export function findActiveLine(lines: LyricLine[], positionMs: number): number {
  if (!lines.length) return -1
  let low = 0
  let high = lines.length - 1
  let result = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (lines[mid].timeMs <= positionMs) {
      result = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return result
}

export function hasTimedLyrics(raw: string): boolean {
  return parseLrc(raw).length > 0
}
