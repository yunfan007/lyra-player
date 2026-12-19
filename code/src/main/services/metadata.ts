import { existsSync, promises as fsp, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import * as mm from 'music-metadata'
import type { TrackInput } from './library'
import { saveCoverBuffer } from './covers'
import { extractPoster, extractEmbeddedCover, probeAudioMeta, probeVideoMeta } from './ffmpeg'
import type { AudioProbe } from './ffmpeg'
import type { ResolverMeta } from './format-resolvers'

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
 * 音频标签主解析器：music-metadata 在进程内读文件头，省掉每首歌启动一个
 * ffprobe 子进程的开销；实测小文件下它比 ffprobe 快两个数量级。
 * 返回是否拿到可用的流信息（至少有时长）；拿不到才让 ffprobe 兜底。
 */
async function enrichWithMusicMetadata(
  filePath: string,
  base: TrackInput,
  guess: FilenameGuess
): Promise<boolean> {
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

  // 标签可以为空，但只要读出了时长，就说明文件头和流信息可用；
  // 未打标签的 WAV 很常见，不能因为“没标签”就再起一个 ffprobe。
  return base.durationMs > 0
}

/** 把 ffprobe 的音频结果套到待入库记录上；没有标签时保留文件名兜底。 */
async function applyAudioProbe(probe: AudioProbe, filePath: string, base: TrackInput, guess: FilenameGuess): Promise<void> {
  base.title = probe.title || guess.title
  base.artist = probe.artist || probe.albumArtist || guess.artist
  base.album = probe.album || guessAlbumFromPath(filePath)
  base.albumArtist = probe.albumArtist || base.artist
  base.trackNo = probe.trackNo ?? guess.trackNo
  base.discNo = probe.discNo
  base.year = probe.year
  base.genre = probe.genre
  base.durationMs = probe.durationMs
  base.bitrate = probe.bitrate
  base.sampleRate = probe.sampleRate
  base.channels = probe.channels
  base.codec = probe.codec || base.codec

  if (probe.hasCover) {
    base.coverHash = await extractEmbeddedCover(filePath)
  }
}

/**
 * 由扩展类型解析器解码出来的曲目附加信息。
 * `originalPath` 决定标题兜底与同名歌词的位置；`metaHint` 只在官方解析器读不到对应字段时补位。
 */
export interface TrackSourceOptions {
  originalPath?: string
  size?: number
  mtime?: number
  decodedPath?: string | null
  decoderId?: string
  decoderName?: string
  metaHint?: ResolverMeta
}

/**
 * 解析器给的元数据兜底：官方解析器读出来了就以官方为准；
 * 读不出来（等于文件名/目录名兜底）时才用扩展给的值。
 */
function applyMetaHints(
  base: TrackInput,
  hints: ResolverMeta | undefined,
  guess: FilenameGuess,
  originalPath: string
): void {
  if (!hints) return
  if (hints.title && base.title === guess.title) base.title = hints.title
  if (hints.artist && base.artist === guess.artist) base.artist = hints.artist
  const guessAlbum = guessAlbumFromPath(originalPath)
  if (hints.album && (base.album === guessAlbum || !base.album)) base.album = hints.album
  if (hints.albumArtist && (base.albumArtist === base.artist || !base.albumArtist)) base.albumArtist = hints.albumArtist
  if (hints.trackNo && base.trackNo === null) base.trackNo = hints.trackNo
  if (hints.discNo && base.discNo === null) base.discNo = hints.discNo
  if (hints.year && base.year === null) base.year = hints.year
  if (hints.genre && !base.genre) base.genre = hints.genre
}

/**
 * 组装一条待入库曲目。
 *
 * 音频主路径用进程内的 music-metadata，避免每首歌 spawn 一个 ffprobe；
 * 只有它抛错或连时长都读不出来时，才用 ffprobe 兜底。
 * 视频用 ffprobe 读分辨率/编码，并用 ffmpeg 抽第 3 秒一帧当封面。
 * 本函数不写 tracks 表，只返回 TrackInput；入库由 scanner 批量完成。
 *
 * 当文件由扩展解析器解码时，`filePath` 指向解码缓存，`options.originalPath`
 * 指向用户原始文件：文件名兜底与同名歌词都按原始文件来算，曲库也以原始路径为唯一键。
 */
export async function buildTrackInput(
  filePath: string,
  kind: 'audio' | 'video',
  options: TrackSourceOptions = {}
): Promise<TrackInput> {
  const originalPath = options.originalPath ?? filePath
  const stat = options.size !== undefined && options.mtime !== undefined ? null : await fsp.stat(originalPath)
  const guess = parseFromFilename(originalPath)
  const base: TrackInput = {
    path: originalPath,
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
    size: options.size ?? stat?.size ?? 0,
    mtime: options.mtime ?? Math.round(stat?.mtimeMs ?? 0),
    coverHash: null,
    posterHash: null,
    lyricsPath: findSidecarLyrics(originalPath),
    decodedPath: options.decodedPath ?? null,
    decoderId: options.decoderId ?? '',
    decoderName: options.decoderName ?? ''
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
    applyMetaHints(base, options.metaHint, guess, originalPath)
    return base
  }

  // 音频主路径仍是进程内解析：music-metadata 只读头，10 个小文件约 14ms；
  // ffprobe 每首都要 spawn 子进程，同样 10 个文件约 1.4s，不能当主路径。
  // 只有主解析器抛错或连时长都读不出来时，才让 ffprobe 兜底。
  let hasStreamInfo = false
  try {
    hasStreamInfo = await enrichWithMusicMetadata(filePath, base, guess)
  } catch {
    // 主解析器失败，交给 ffprobe 再试一次
  }

  if (!hasStreamInfo) {
    try {
      const probe = await probeAudioMeta(filePath)
      if (probe) await applyAudioProbe(probe, filePath, base, guess)
    } catch {
      // 两条路径都读不出来：保留文件名兜底，不让单首坏文件中断扫描
    }
  }

  applyMetaHints(base, options.metaHint, guess, originalPath)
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
