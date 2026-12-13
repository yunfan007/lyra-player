import { existsSync, promises as fsp, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import * as mm from 'music-metadata'
import type { TrackInput } from './library'
import { saveCoverBuffer } from './covers'
import { extractPoster, probeVideoMeta } from './ffmpeg'

const TRACK_PREFIX = /^(\d{1,3})[\s._-]+(.+)$/

export interface FilenameGuess {
  title: string
  artist: string
  trackNo: number | null
}

/** 标签缺失时从文件名里捞信息：`01 - 艺术家 - 标题`、`艺术家 - 标题`、`01 标题` */
export function parseFromFilename(filePath: string): FilenameGuess {
  const raw = basename(filePath)
  const ext = extname(filePath)
  let base = ext ? raw.slice(0, raw.length - ext.length) : raw
  base = base.replace(/[_]+/g, ' ').trim()

  let trackNo: number | null = null
  const withTrack = base.match(TRACK_PREFIX)
  if (withTrack && !withTrack[2].startsWith('-')) {
    trackNo = Number.parseInt(withTrack[1], 10)
    base = withTrack[2].trim()
  }

  const parts = base.split(/\s+-\s+/)
  if (parts.length >= 2) {
    return {
      title: parts.slice(1).join(' - ').trim(),
      artist: parts[0].trim(),
      trackNo
    }
  }
  return { title: base.trim(), artist: '', trackNo }
}

/** 多艺术家标签是数组：全留着用「 / 」连起来，别只显示第一个 */
function artistNames(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (!Array.isArray(value)) return ''
  const names = value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  return [...new Set(names)].join(' / ')
}

function guessAlbumFromPath(filePath: string): string {
  const dir = dirname(filePath)
  const name = basename(dir)
  return name && !/^[A-Za-z]:$/.test(name) ? name : ''
}

/**
 * 视频没有内嵌封面：用 ffmpeg 抽第 3 秒的一帧当列表/播放条封面。
 * 失败（没装 ffmpeg、片子太短、解码报错）就留空，界面用灰底图标兜底。
 */
async function extractVideoPoster(filePath: string): Promise<string | null> {
  const target = join(
    tmpdir(),
    `lyra-poster-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`
  )
  try {
    return await extractPoster(filePath, target)
  } catch {
    return null
  } finally {
    try {
      unlinkSync(target)
    } catch {
      // 没生成过就算了
    }
  }
}

/**
 * 组装一条待入库曲目。
 *
 * 兜底顺序：内嵌标签 → 文件名猜测 → 目录名。
 * 音频标签解析有 30 秒上限，视频则依赖 ffprobe（失败时仍以文件名为准）。
 * 本函数不写 tracks 表，只返回 TrackInput；入库由 scanner 批量完成。
 */
export async function buildTrackInput(filePath: string, kind: 'audio' | 'video'): Promise<TrackInput> {
  const stat = await fsp.stat(filePath)
  const guess = parseFromFilename(filePath)
  const base: TrackInput = {
    path: filePath,
    kind,
    title: guess.title,
    artist: guess.artist,
    album: '',
    albumArtist: '',
    trackNo: guess.trackNo,
    discNo: null,
    year: null,
    genre: '',
    durationMs: 0,
    bitrate: null,
    sampleRate: null,
    channels: null,
    codec: extname(filePath).replace('.', '').toUpperCase(),
    width: null,
    height: null,
    size: stat.size,
    mtime: Math.round(stat.mtimeMs),
    coverHash: null,
    posterHash: null,
    lyricsPath: findSidecarLyrics(filePath)
  }

  if (kind === 'video') {
    const probe = await probeVideoMeta(filePath)
    if (probe) {
      base.durationMs = probe.durationMs
      base.width = probe.width
      base.height = probe.height
      base.codec = probe.codec || base.codec
      base.bitrate = probe.bitrate
    }
    base.posterHash = await extractVideoPoster(filePath)
    return base
  }

  try {
    // 坏文件/掉线的网络盘可能让解析一直不返回：超时就按「标签读不出来」处理，
    // 用文件名兜底入库，别让整个扫描卡在这一首上
    let timer: NodeJS.Timeout | undefined
    const meta = await Promise.race([
      mm.parseFile(filePath, { duration: true, skipCovers: false }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('读取标签超时')), 30_000)
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    const common = meta.common
    const format = meta.format

    base.title = (common.title ?? '').trim() || guess.title
    base.artist = artistNames(common.artist) || artistNames(common.albumartist) || guess.artist
    base.album = (common.album ?? '').trim() || guessAlbumFromPath(filePath)
    base.albumArtist = artistNames(common.albumartist) || base.artist
    base.trackNo = common.track?.no ?? guess.trackNo
    base.discNo = common.disk?.no ?? null
    base.year = common.year ?? null
    base.genre = (common.genre ?? []).join(' / ')
    base.durationMs = Math.round((format.duration ?? 0) * 1000)
    base.bitrate = format.bitrate ? Math.round(format.bitrate) : null
    base.sampleRate = format.sampleRate ?? null
    base.channels = format.numberOfChannels ?? null
    base.codec = format.codec || format.container || base.codec

    const picture = common.picture?.[0]
    // 个别文件会内嵌几十 MB 的封面：超过 20 MB 就不落盘，避免一次扫描把磁盘写满
    if (picture && picture.data.byteLength <= 20 * 1024 * 1024) {
      base.coverHash = saveCoverBuffer(picture.data, picture.format)
    }
  } catch {
    // 标签读不出来不影响入库：文件名兜底 + 未知格式标记，交给上层统计
  }

  return base
}

export function findSidecarLyrics(filePath: string): string | null {
  const ext = extname(filePath)
  const stem = filePath.slice(0, filePath.length - ext.length)
  const candidate = `${stem}.lrc`
  return existsSync(candidate) ? candidate : null
}

export async function readLyricsFile(filePath: string): Promise<string> {
  const stat = await fsp.stat(filePath)
  // 歌词是纯文本：2 MB 已经远超正常 LRC，再大就可能是选错文件或恶意构造
  if (stat.size > 2 * 1024 * 1024) throw new Error('歌词文件超过 2 MB，已跳过')
  const buf = await fsp.readFile(filePath)
  return buf.toString('utf8').replace(/^\uFEFF/, '')
}

export async function findLyricsForTrack(filePath: string, storedPath: string | null): Promise<string | null> {
  if (storedPath && existsSync(storedPath)) return readLyricsFile(storedPath)
  const side = findSidecarLyrics(filePath)
  if (side) return readLyricsFile(side)
  return null
}

export function siblingPath(filePath: string, newExt: string): string {
  const ext = extname(filePath)
  return join(dirname(filePath), `${basename(filePath, ext)}.${newExt}`)
}
