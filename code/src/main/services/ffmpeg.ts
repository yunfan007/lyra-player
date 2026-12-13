import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'
import type { FfmpegStatus } from '@shared/types'
import { saveCoverBuffer } from './covers'

/*
 * ffmpeg/ffprobe 定位与调用封装。
 *
 * 二进制随应用打包在 node_modules/@ffmpeg-installer 下，但 Electron 打包后
 * 路径可能出现在 app.asar、app.asar.unpacked 或 resources 目录，所以这里按
 * 候选根逐个探测。所有子进程都 `windowsHide`，避免黑色控制台一闪而过。
 */

interface ToolPaths {
  ffmpeg: string
  ffprobe: string
}

/** 包内平台目录名；找不到映射时退回 `${platform}-${arch}`，便于将来加新平台。 */
const PLATFORM_DIR: Record<string, string> = {
  'win32-x64': 'win32-x64',
  'win32-arm64': 'win32-arm64',
  'win32-ia32': 'win32-ia32',
  'darwin-x64': 'darwin-x64',
  'darwin-arm64': 'darwin-arm64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64'
}

function platformDir(): string {
  return PLATFORM_DIR[`${process.platform}-${process.arch}`] ?? `${process.platform}-${process.arch}`
}

/**
 * 可能的资源根目录，按优先级：
 * 1. asar 解包目录（二进制必须解包才能执行）；
 * 2. app 目录本身（开发态）；
 * 3. resources 下的解包目录；
 * 4. 当前工作目录（便携版/手动放置时兜底）。
 */
function candidateRoots(): string[] {
  const roots: string[] = []
  try {
    const appPath = app.getAppPath()
    roots.push(appPath.replace('app.asar', 'app.asar.unpacked'))
    roots.push(appPath)
  } catch {
    // app 未就绪时忽略
  }
  if (process.resourcesPath) {
    roots.push(join(process.resourcesPath, 'app.asar.unpacked'))
    roots.push(process.resourcesPath)
  }
  roots.push(process.cwd())
  return roots
}

/** 在候选根里找 `<root>/node_modules/<pkg>/<platform>/<file>`；找不到返回空串。 */
function findBinary(pkg: string, fileName: string): string {
  const dir = platformDir()
  for (const root of candidateRoots()) {
    const candidate = join(root, 'node_modules', pkg, dir, fileName)
    if (existsSync(candidate)) return candidate
  }
  return ''
}

// 探测结果缓存：ffmpeg 路径在进程生命周期内不会变，`-version` 不必反复跑。
let cached: FfmpegStatus | null = null

export function getToolPaths(): ToolPaths {
  const exe = process.platform === 'win32' ? '.exe' : ''
  return {
    ffmpeg: findBinary('@ffmpeg-installer', `ffmpeg${exe}`),
    ffprobe: findBinary('@ffprobe-installer', `ffprobe${exe}`)
  }
}

/** 真正跑一次 `ffmpeg -version` 验证可执行；失败也缓存，避免每次进设置页都卡 8 秒。 */
export function getFfmpegStatus(force = false): FfmpegStatus {
  if (cached && !force) return cached
  const paths = getToolPaths()
  let version = ''
  let available = false

  if (paths.ffmpeg) {
    const res = spawnSync(paths.ffmpeg, ['-version'], { encoding: 'utf8', timeout: 8000 })
    if (res.status === 0) {
      available = true
      version = (res.stdout || '').split('\n')[0]?.trim() ?? ''
    }
  }

  cached = {
    ffmpeg: { available, path: paths.ffmpeg, version },
    ffprobe: { available: Boolean(paths.ffprobe), path: paths.ffprobe }
  }
  return cached
}

/**
 * 音频元数据兜底通道。ffprobe 只读容器/流头，不解码 PCM；
 * 但它每首歌都要起一个子进程，所以主解析仍交给 metadata.ts 的进程内解析，
 * 这里只在主解析抛错或读不到标签时使用。
 */
export interface AudioProbe {
  durationMs: number
  bitrate: number | null
  sampleRate: number | null
  channels: number | null
  codec: string
  title: string
  artist: string
  album: string
  albumArtist: string
  trackNo: number | null
  discNo: number | null
  year: number | null
  genre: string
  hasCover: boolean
}

interface ProbeStream {
  codec_type?: string
  codec_name?: string
  bit_rate?: string
  sample_rate?: string
  channels?: number
  duration?: string
  disposition?: { attached_pic?: number }
  tags?: Record<string, unknown>
}

interface ProbeFormat {
  format_name?: string
  duration?: string
  bit_rate?: string
  tags?: Record<string, unknown>
}

interface ProbeJson {
  streams?: ProbeStream[]
  format?: ProbeFormat
}

/**
 * 跑一次 ffprobe 并返回 JSON。和视频探测一样，坏文件可能让进程挂住，
 * 所以必须带超时并主动 kill；任何异常都返回 null，让上层走兜底。
 */
function runFfprobeJson(filePath: string, args: string[], timeoutMs: number): Promise<ProbeJson | null> {
  const { ffprobe } = getToolPaths()
  if (!ffprobe) return Promise.resolve(null)

  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = (value: ProbeJson | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }

    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(ffprobe, ['-v', 'error', ...args, '-of', 'json', filePath], { windowsHide: true })
    } catch {
      done(null)
      return
    }

    timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        // 已退出
      }
      done(null)
    }, timeoutMs)

    let out = ''
    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    proc.on('error', () => done(null))
    proc.on('close', () => {
      try {
        done(JSON.parse(out) as ProbeJson)
      } catch {
        done(null)
      }
    })
  })
}

/** ffprobe 的 tag key 大小写不统一（ID3 常见全大写，MP4 常见小写），统一成小写查。 */
function lowerTags(tags: Record<string, unknown> | undefined): Map<string, string> {
  const map = new Map<string, string>()
  for (const [key, value] of Object.entries(tags ?? {})) {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) map.set(key.toLowerCase(), trimmed)
    } else if (Array.isArray(value)) {
      const joined = value.filter((item): item is string => typeof item === 'string').join(' / ').trim()
      if (joined) map.set(key.toLowerCase(), joined)
    }
  }
  return map
}

function tagValue(tags: Map<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    const value = tags.get(key)
    if (value) return value
  }
  return ''
}

/** `1/12`、`01`、`1` 都只取前面的曲号/碟号；解析不出来就当没有。 */
function parseIndex(value: string): number | null {
  const match = value.match(/^\s*(\d+)/)
  if (!match) return null
  const number = Number.parseInt(match[1], 10)
  return Number.isFinite(number) && number > 0 ? number : null
}

/** 日期可能是 `2024`、`2024-05-01`、`2024/05/01`，只取四位年份。 */
function parseYear(value: string): number | null {
  const match = value.match(/(?:19|20)\d{2}/)
  if (!match) return null
  const year = Number.parseInt(match[0], 10)
  return Number.isFinite(year) ? year : null
}

/**
 * 音频解析主路径：ffprobe 一次拿齐格式、流参数和标签。
 * 不读封面二进制；只根据 attached_pic 标记告诉调用方「要不要再抽封面」。
 */
export async function probeAudioMeta(filePath: string): Promise<AudioProbe | null> {
  const data = await runFfprobeJson(filePath, ['-show_format', '-show_streams'], 15_000)
  if (!data) return null

  const streams = data.streams ?? []
  const audio = streams.find((stream) => stream.codec_type === 'audio')
  const formatTags = lowerTags(data.format?.tags)
  const streamTags = lowerTags(audio?.tags)
  // 容器级标签优先，流级标签补缺；同名时保留容器级，避免 MP4 的 stream tag 覆盖专辑信息。
  const tags = new Map(formatTags)
  for (const [key, value] of streamTags) {
    if (!tags.has(key)) tags.set(key, value)
  }

  const durationSec = Number.parseFloat(data.format?.duration ?? audio?.duration ?? '0')
  // 优先用音频流码率：MP3/FLAC 的 format.bit_rate 会把内嵌封面也算进去，显示会偏大。
  const bitrateRaw = audio?.bit_rate ?? data.format?.bit_rate
  const sampleRateRaw = audio?.sample_rate
  const title = tagValue(tags, 'title')
  const artist = tagValue(tags, 'artist', 'album_artist', 'albumartist', 'album artist')
  const albumArtist = tagValue(tags, 'album_artist', 'albumartist', 'album artist') || artist

  return {
    durationMs: Number.isFinite(durationSec) ? Math.round(durationSec * 1000) : 0,
    bitrate: bitrateRaw ? Number.parseInt(bitrateRaw, 10) || null : null,
    sampleRate: sampleRateRaw ? Number.parseInt(sampleRateRaw, 10) || null : null,
    channels: audio?.channels ?? null,
    codec: (audio?.codec_name ?? data.format?.format_name ?? '').toUpperCase(),
    title,
    artist,
    album: tagValue(tags, 'album'),
    albumArtist,
    trackNo: parseIndex(tagValue(tags, 'track', 'tracknumber')),
    discNo: parseIndex(tagValue(tags, 'disc', 'discnumber')),
    year: parseYear(tagValue(tags, 'date', 'year', 'originaldate')),
    genre: tagValue(tags, 'genre'),
    hasCover: streams.some(
      (stream) => stream.codec_type === 'video' && Number(stream.disposition?.attached_pic ?? 0) === 1
    )
  }
}

/**
 * 把音频内嵌封面抽成 JPEG 并直接存进封面缓存。
 *
 * 只会在 ffprobe 报告 attached_pic 时调用；没有封面、解码失败或超过 20 MB 都返回 null。
 * ffmpeg 的 stderr 必须丢弃，否则大封面写满管道会把子进程卡住。
 */
export async function extractEmbeddedCover(filePath: string): Promise<string | null> {
  const { ffmpeg } = getToolPaths()
  if (!ffmpeg) return null

  const target = join(
    tmpdir(),
    `lyra-cover-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`
  )
  let timer: ReturnType<typeof setTimeout> | null = null

  const ok = await new Promise<boolean>((resolve) => {
    let settled = false
    const done = (value: boolean): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }

    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(
        ffmpeg,
        [
          '-hide_banner',
          '-nostdin',
          '-y',
          '-i',
          filePath,
          '-map',
          '0:v:0',
          '-frames:v',
          '1',
          '-c:v',
          'mjpeg',
          '-q:v',
          '3',
          target
        ],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }
      )
    } catch {
      done(false)
      return
    }

    timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        // 已退出
      }
      done(false)
    }, 20_000)

    proc.on('error', () => done(false))
    proc.on('close', (code) => done(code === 0 && existsSync(target)))
  })

  if (!ok) return null
  try {
    const data = readFileSync(target)
    if (data.byteLength > 0 && data.byteLength <= 20 * 1024 * 1024) {
      return saveCoverBuffer(data, 'image/jpeg')
    }
  } catch {
    // 临时文件读不到就按无封面处理
  } finally {
    try {
      unlinkSync(target)
    } catch {
      // 没生成过就算了
    }
  }
  return null
}

export interface VideoProbe {
  durationMs: number
  width: number | null
  height: number | null
  codec: string
  bitrate: number | null
}

/**
 * 读取视频时长、分辨率、编码与码率。
 *
 * ffprobe 对损坏文件可能永久挂起，所以 15 秒超时必须主动 kill；
 * 输出用 JSON 解析，`duration` 是字符串（ffprobe 的格式约定），需要 parseFloat。
 * 任何一步失败都返回 null，由调用方决定「没有视频元数据」如何展示。
 */
export async function probeVideoMeta(filePath: string): Promise<VideoProbe | null> {
  const { ffprobe } = getToolPaths()
  if (!ffprobe) return null
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = (value: VideoProbe | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(
        ffprobe,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height,codec_name,bit_rate',
          '-show_entries',
          'format=duration,bit_rate',
          '-of',
          'json',
          filePath
        ],
        { windowsHide: true }
      )
    } catch {
      done(null)
      return
    }
    // 坏文件可能让 ffprobe 一直不返回：超时就直接放弃这一条，别把扫描卡死
    timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        // 已退出
      }
      done(null)
    }, 15_000)
    let out = ''
    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    proc.on('error', () => done(null))
    proc.on('close', () => {
      try {
        const data = JSON.parse(out) as {
          streams?: { width?: number; height?: number; codec_name?: string; bit_rate?: string }[]
          format?: { duration?: string; bit_rate?: string }
        }
        const stream = data.streams?.[0]
        const durationSec = Number.parseFloat(data.format?.duration ?? '0')
        done({
          durationMs: Number.isFinite(durationSec) ? Math.round(durationSec * 1000) : 0,
          width: stream?.width ?? null,
          height: stream?.height ?? null,
          codec: (stream?.codec_name ?? '').toUpperCase(),
          bitrate: data.format?.bit_rate ? Number.parseInt(data.format.bit_rate, 10) : null
        })
      } catch {
        done(null)
      }
    })
  })
}

/**
 * 取视频第 3 秒一帧做列表封面，失败返回 null（上层用灰底图标兜底）。
 *
 * 选第 3 秒是为了避开片头黑场；`scale=480:-2` 保持宽高比且高度取偶数，
 * 因为 JPEG 编码要求偶数尺寸。stderr 故意丢弃，防止 ffmpeg 日志写满管道后卡死。
 */
export async function extractPoster(filePath: string, outPath: string): Promise<string | null> {
  const { ffmpeg } = getToolPaths()
  if (!ffmpeg) return null
  let timer: ReturnType<typeof setTimeout> | null = null
  const ok = await new Promise<boolean>((resolve) => {
    let settled = false
    const done = (value: boolean): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(
        ffmpeg,
        [
          '-hide_banner',
          '-nostdin',
          '-y',
          '-ss',
          '3',
          '-i',
          filePath,
          '-frames:v',
          '1',
          '-vf',
          'scale=480:-2',
          '-q:v',
          '4',
          outPath
        ],
        // 不读 stderr 也不让它写：管道写满会把 ffmpeg 卡住
        { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }
      )
    } catch {
      done(false)
      return
    }
    timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        // 已退出
      }
      done(false)
    }, 30_000)
    proc.on('error', () => done(false))
    proc.on('close', (code) => done(code === 0 && existsSync(outPath)))
  })
  if (!ok) return null
  try {
    return saveCoverBuffer(readFileSync(outPath), 'image/jpeg')
  } catch {
    return null
  }
}

export { AUDIO_OUTPUT_ARGS, buildTranscodeArgs } from './ffmpeg-args'

export interface RunResult {
  code: number | null
  stderr: string
}

export interface RunHandle {
  promise: Promise<RunResult>
  kill: () => void
}

/**
 * 跑一次转码/转封装，边跑边回报进度。
 *
 * 进度来自 `-progress pipe:1` 的 `out_time_us`（微秒）；调用方必须传总时长，
 * 否则无法算比例。stderr 只保留最后 8KB：ffmpeg 出错时关键信息通常在尾部。
 * 返回 handle 而不是 Promise，是为了让转码队列能中途 `kill()`。
 */
export function runFfmpeg(
  bin: string,
  args: string[],
  durationMs: number,
  onProgress: (ratio: number) => void
): RunHandle {
  let proc: ReturnType<typeof spawn> | null = null
  const promise = new Promise<RunResult>((resolve) => {
    try {
      proc = spawn(bin, args, { windowsHide: true })
    } catch (err) {
      resolve({ code: -1, stderr: String(err) })
      return
    }
    let stderr = ''
    let stdoutBuf = ''

    proc.stdout?.on('data', (chunk: Buffer) => {
      // ffmpeg 的 progress 是逐行 key=value；stdout 分块不保证按行，必须自己拼缓冲。
      stdoutBuf += chunk.toString('utf8')
      const lines = stdoutBuf.split('\n')
      stdoutBuf = lines.pop() ?? ''
      for (const line of lines) {
        const [key, value] = line.split('=')
        if (!key || !value) continue
        if (key === 'out_time_us' || key === 'out_time_ms') {
          const us = Number.parseInt(value, 10)
          if (Number.isFinite(us) && durationMs > 0) {
            onProgress(Math.min(0.999, us / 1000 / durationMs))
          }
        }
      }
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 8000) stderr = stderr.slice(-8000)
    })
    proc.on('error', (err) => resolve({ code: -1, stderr: String(err) }))
    proc.on('close', (code) => resolve({ code, stderr }))
  })

  return {
    promise,
    kill: () => {
      try {
        proc?.kill()
      } catch {
        // 进程可能已退出
      }
    }
  }
}

/** 从 ffmpeg 长日志里挑一条最有用的错误，截断到 300 字，避免 UI 被整屏日志撑爆。 */
export function summarizeFfmpegError(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean)
  const interesting = lines.filter((l) => /error|invalid|unable|not supported|no such/i.test(l))
  return (interesting[0] ?? lines[lines.length - 1] ?? '未知错误').slice(0, 300)
}
