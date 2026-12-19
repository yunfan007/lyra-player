import { existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { TranscodeJob, TranscodeOptions } from '@shared/types'
import { expandTemplate, hasUnknownToken, safeRelativePath } from '@shared/naming'
import { getTrack } from './library'
import { isEncryptedExtension } from './encrypted'
import { describeMissingDecoder, ensureTrackSource } from './media-source'
import { buildTranscodeArgs, getFfmpegStatus, getToolPaths, runFfmpeg, summarizeFfmpegError } from './ffmpeg'

/*
 * 转码队列。
 *
 * 生命周期：enqueue 校验并分配目标路径 → pump 按并发上限启动 → start 跑 ffmpeg
 * → 临时 .part 文件成功后原子 rename 到目标。
 *
 * 两条硬规则：
 * 1. 绝不直接写目标文件，永远先写同目录临时文件再 rename；
 * 2. 绝不覆盖源文件，输出路径与源路径相同直接拒绝。
 * 这两条保证「取消/断电/磁盘满」最坏只留下可清理的 .part，不会毁用户原曲。
 */

// 同时跑两个 ffmpeg：再多会抢满 CPU/磁盘，转码速度反而下降。
const CONCURRENCY = 2
// 对外支持的输出格式；格式名 → 扩展名。不在表里的回退 mp3。
const TARGET_EXT: Record<string, string> = {
  mp3: 'mp3',
  flac: 'flac',
  wav: 'wav',
  m4a: 'm4a',
  opus: 'opus',
  ogg: 'ogg',
  mp4: 'mp4'
}

interface JobInternal extends TranscodeJob {
  durationMs: number
  override: boolean
  /** 真正喂给 ffmpeg 的输入文件：扩展解码过的曲目指向解码缓存，普通曲目就是源文件 */
  inputPath: string
  /** 入队那一刻的参数快照：队列里可能同时存在两批不同格式的任务 */
  options: TranscodeOptions
  handle?: { kill: () => void }
}
export { expandTemplate }

/** 先写临时文件、成功后再原子改名：取消或失败都不会留下半截文件，也不会毁掉被覆盖的原文件 */
function partPath(target: string, jobId: string): string {
  const ext = extname(target)
  const stem = target.slice(0, target.length - ext.length)
  // 带 jobId：两个任务碰巧解析到同一个目标时，不会互相写坏对方的临时文件
  return `${stem}.lyra-${jobId.slice(0, 8)}.part${ext}`
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // 文件可能还没创建，忽略
  }
}

function uniquePath(target: string, reserved?: Set<string>): string {
  const isFree = (candidate: string): boolean =>
    !existsSync(candidate) && !reserved?.has(candidate.toLowerCase())
  if (isFree(target)) return target
  const ext = extname(target)
  const stem = target.slice(0, target.length - ext.length)
  for (let i = 2; i < 500; i += 1) {
    const candidate = `${stem} (${i})${ext}`
    if (isFree(candidate)) return candidate
  }
  return `${stem}-${Date.now()}${ext}`
}

/**
 * 转码队列本体。
 *
 * `jobs` 保存内部状态（含 ffmpeg handle 和参数快照），`order` 保存展示顺序；
 * 对外只发 `publicJob`（剥掉内部字段），避免 IPC 把 kill 句柄序列化出去。
 * 事件通过构造时注入的 `sink` 推给主进程，再由主进程广播到渲染层。
 */
export class TranscodeQueue {
  private jobs = new Map<string, JobInternal>()
  private order: string[] = []
  private running = 0
  private sink: (job: TranscodeJob) => void
  // 进度事件节流：ffmpeg 每秒可能吐几十次 progress，全部转发会淹掉 IPC。
  private lastEmit = 0

  constructor(sink: (job: TranscodeJob) => void) {
    this.sink = sink
  }

  list(): TranscodeJob[] {
    return this.order
      .map((id) => this.jobs.get(id))
      .filter((job): job is JobInternal => Boolean(job))
      .map((job) => this.publicJob(job))
  }

  private publicJob(job: JobInternal): TranscodeJob {
    const { durationMs: _duration, override: _override, options: _options, handle: _handle, inputPath: _inputPath, ...rest } = job
    return rest
  }

  /** 队列里其它还没写完的任务占着哪些目标：避免两个 rename 任务在开跑时撞到同一个新名字 */
  private activeTargets(exceptId: string): Set<string> {
    const out = new Set<string>()
    for (const [id, job] of this.jobs) {
      if (id === exceptId) continue
      if (job.target && (job.status === 'queued' || job.status === 'running')) out.add(job.target.toLowerCase())
    }
    return out
  }

  private emit(job: JobInternal, force = false): void {
    const now = Date.now()
    if (!force && now - this.lastEmit < 120) return
    this.lastEmit = now
    this.sink(this.publicJob(job))
  }

  /**
   * 入队并立即尝试启动。
   *
   * 校验顺序：曲目存在 → ffmpeg 可用 → 非加密源 → 模板合法 → 有输出目录
   * → 不覆盖源 → 冲突策略。被拒的任务也保留在列表里（status=refused），
   * 让用户看到「为什么没转」，而不是静默消失。
   */
  enqueue(trackIds: number[], options: TranscodeOptions): { accepted: TranscodeJob[]; refused: TranscodeJob[] } {
    const status = getFfmpegStatus()
    const accepted: TranscodeJob[] = []
    const refused: TranscodeJob[] = []
    const outRoot = options.outputDir
    const seen = new Set<number>()
    // 队列里已经占了的目标：两个任务同时写同一个文件，最后谁赢全看谁先改名
    const reserved = new Set<string>()
    for (const job of this.jobs.values()) {
      if (job.target && (job.status === 'queued' || job.status === 'running')) reserved.add(job.target.toLowerCase())
    }

    for (const id of trackIds) {
      // 同一批里重复点到的曲目只排一次，避免两个任务追同一个输出文件
      if (seen.has(id)) continue
      seen.add(id)
      const track = getTrack(id)
      const jobId = randomUUID()
      const base: JobInternal = {
        id: jobId,
        trackId: id,
        title: track?.title ?? `#${id}`,
        source: track?.path ?? '',
        target: '',
        status: 'queued',
        progress: 0,
        message: '',
        sizeBytes: 0,
        startedAt: null,
        finishedAt: null,
        durationMs: track?.durationMs ?? 0,
        override: options.conflict === 'overwrite',
        inputPath: '',
        options: { ...options }
      }

      // 先算出真正能喂给 ffmpeg 的输入：扩展解码过的曲目走解码缓存，必要时按需重解析
      const sourcePath = track && status.ffmpeg.available ? ensureTrackSource(track) : null

      if (!track) {
        base.status = 'refused'
        base.message = '曲目不在库中'
      } else if (!status.ffmpeg.available) {
        base.status = 'refused'
        base.message = '未找到可用的 ffmpeg，转码不可用'
      } else if (
        !sourcePath ||
        (!track.decodedPath && !track.decoderId && isEncryptedExtension(track.path))
      ) {
        base.status = 'refused'
        base.message = describeMissingDecoder(track)
      } else if (hasUnknownToken(options.template)) {
        base.status = 'refused'
        base.message = '命名模板含有未知占位符，只支持 {artist} {album} {track} {title}'
      } else if (!outRoot) {
        base.status = 'refused'
        base.message = '尚未选择输出目录'
      }

      if (base.status === 'refused') {
        this.jobs.set(jobId, base)
        this.order.push(jobId)
        refused.push(this.publicJob(base))
        this.emit(base, true)
        continue
      }

      const trackOption = track!
      // 模板展开后必须过 safeRelativePath：防止 `{title}` 里带 `..\` 把文件写出输出目录。
      const relative =
        safeRelativePath(
          expandTemplate(options.template, {
            artist: trackOption.artist,
            album: trackOption.album,
            track: trackOption.trackNo,
            title: trackOption.title
          })
        ) || safeRelativePath(trackOption.title || trackOption.path) || '未命名'
      const ext = TARGET_EXT[options.format] ?? 'mp3'
      let target = join(outRoot, `${relative}.${ext}`)

      if (target.toLowerCase() === trackOption.path.toLowerCase()) {
        base.status = 'refused'
        base.message = '输出路径与源文件相同，拒绝覆盖源文件'
        this.jobs.set(jobId, base)
        this.order.push(jobId)
        refused.push(this.publicJob(base))
        this.emit(base, true)
        continue
      }

      if (options.conflict === 'skip' && (existsSync(target) || reserved.has(target.toLowerCase()))) {
        base.status = 'refused'
        base.message = '目标已存在（当前策略：跳过）'
        this.jobs.set(jobId, base)
        this.order.push(jobId)
        refused.push(this.publicJob(base))
        this.emit(base, true)
        continue
      }
      if (options.conflict === 'rename') target = uniquePath(target, reserved)
      if (options.conflict === 'overwrite' && reserved.has(target.toLowerCase())) {
        base.status = 'refused'
        base.message = '队列里已有任务写入同一个目标文件，请等它完成'
        this.jobs.set(jobId, base)
        this.order.push(jobId)
        refused.push(this.publicJob(base))
        this.emit(base, true)
        continue
      }
      reserved.add(target.toLowerCase())

      base.target = target
      base.inputPath = sourcePath!
      this.jobs.set(jobId, base)
      this.order.push(jobId)
      accepted.push(this.publicJob(base))
      this.emit(base, true)
    }

    this.pump()
    return { accepted, refused }
  }

  /**
   * 填满并发槽位。
   * 每次只取 order 里第一个 queued 任务；start 的 finally 会回调 pump，
   * 因此不需要轮询，也不会出现「槽位空了但没人启动」。
   */
  private pump(): void {
    while (this.running < CONCURRENCY) {
      const next = this.order
        .map((id) => this.jobs.get(id))
        .find((job): job is JobInternal => job !== undefined && job.status === 'queued')
      if (!next) return
      this.running += 1
      void this.start(next).finally(() => {
        this.running -= 1
        this.pump()
      })
    }
  }

  /**
   * 单个任务的实际执行。
   *
   * 所有退出路径都经过 finally：清理临时文件、释放 handle、写 finishedAt、强制发一次终态。
   * 因此 UI 不会看到「永远 running」的任务。
   */
  private async start(job: JobInternal): Promise<void> {
    job.status = 'running'
    job.startedAt = Date.now()
    this.emit(job, true)

    let temp = ''
    try {
      if (!existsSync(job.inputPath)) {
        job.status = 'failed'
        job.message = '源文件已不存在（若为扩展解码曲目，可能是解码缓存失效，请重新播放或扫描以重建）'
        return
      }

      // 入队到真正开跑之间，目标可能已经被上一批任务写出来了：这里再按策略判一次
      if (job.options.conflict === 'skip' && existsSync(job.target)) {
        job.status = 'refused'
        job.message = '目标已存在（当前策略：跳过）'
        return
      }
      if (job.options.conflict === 'rename' && existsSync(job.target)) {
        job.target = uniquePath(job.target, this.activeTargets(job.id))
      }

      mkdirSync(dirname(job.target), { recursive: true })
      temp = partPath(job.target, job.id)
      removeQuietly(temp)

      const ffmpegPath = getToolPaths().ffmpeg
      if (!ffmpegPath) throw new Error('未找到可用的 ffmpeg')

      const args = buildTranscodeArgs(job.inputPath, temp, job.options, true)
      const handle = runFfmpeg(ffmpegPath, args, job.durationMs, (ratio) => {
        job.progress = ratio
        this.emit(job)
      })
      job.handle = handle

      const result = await handle.promise

      // cancel() 可能在这段时间里把 status 改掉，这里的类型要放宽
      const settled: string = job.status
      if (settled === 'cancelled') {
        removeQuietly(temp)
        return
      }

      if (result.code === 0 && existsSync(temp)) {
        try {
          // 覆盖模式下这一步是「换上去」，失败前目标文件一直没被碰过
          renameSync(temp, job.target)
          temp = ''
          job.status = 'done'
          job.progress = 1
          job.sizeBytes = statSync(job.target).size
          job.message = ''
        } catch (err) {
          job.status = 'failed'
          job.message = `写入目标文件失败（可能被占用）：${(err as Error).message}`
        }
      } else {
        job.status = 'failed'
        job.message = summarizeFfmpegError(result.stderr)
      }
    } catch (err) {
      if ((job.status as string) !== 'cancelled') {
        job.status = 'failed'
        job.message = `转码失败：${(err as Error).message}`
      }
    } finally {
      if (temp) removeQuietly(temp)
      job.handle = undefined
      job.finishedAt = Date.now()
      this.emit(job, true)
    }
  }

  /**
   * 取消：先把状态改成 cancelled，再 kill 进程。
   * start 的 await 返回后会看到 cancelled 并删除临时文件，所以这里不需要自己清盘。
   */
  cancel(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (!job) return
    if (job.status === 'running') {
      job.status = 'cancelled'
      job.message = '已取消'
      job.finishedAt = Date.now()
      job.handle?.kill()
      this.emit(job, true)
      return
    }
    if (job.status === 'queued') {
      job.status = 'cancelled'
      job.message = '已取消'
      job.finishedAt = Date.now()
      this.emit(job, true)
    }
  }

  cancelAll(): void {
    for (const id of this.order) this.cancel(id)
  }

  /** 清掉所有已结束的任务记录；queued/running 保留，避免误删进行中的项。 */
  clearFinished(): void {
    for (const id of [...this.order]) {
      const job = this.jobs.get(id)
      if (!job) continue
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled' || job.status === 'refused') {
        this.jobs.delete(id)
        this.order = this.order.filter((x) => x !== id)
      }
    }
  }
}
