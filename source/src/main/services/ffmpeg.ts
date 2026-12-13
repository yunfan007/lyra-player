import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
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
