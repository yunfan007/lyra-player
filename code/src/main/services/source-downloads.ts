import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs'
import { join } from 'node:path'
import { MEDIA_EXTENSIONS } from '@shared/constants'
import type { SourceDownloadJob, SourceTrackResult, Track } from '@shared/types'
import { openDownloadStream } from './extension-http'
import type { ResolvedSourceDownload } from './source-providers'

/** 同时下载的任务数；再多会抢带宽，也会让进度条刷得太快 */
const MAX_CONCURRENT = 2
/** 单个下载任务的最大体积（512 MB）；超限中止并删除半成品 */
const MAX_DOWNLOAD_SIZE = 512 * 1024 * 1024
/** 单个任务总超时：10 分钟（大文件也够用，卡死的连接会被中止） */
const MAX_DOWNLOAD_TIME = 10 * 60 * 1000
/** 任务列表最多保留的条数（包含已结束的） */
const MAX_JOBS = 40
const PROGRESS_INTERVAL_MS = 160

interface InternalJob {
  job: SourceDownloadJob
  item: SourceTrackResult
  controller: AbortController | null
  cancelled: boolean
  running: boolean
  timeout: NodeJS.Timeout | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneJob(job: SourceDownloadJob): SourceDownloadJob {
  return { ...job }
}

/** 清洗成 Windows 可用文件名：去掉非法字符、控制字符、尾随点，并避开设备保留名 */
export function sanitizeFilename(raw: string): string {
  let name = raw
    // eslint-disable-next-line no-control-regex -- 这里就是要剔除 0x00-0x1F 控制字符
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  if (name.length > 100) name = name.slice(0, 100).trim()
  if (!name) name = `lyra-download-${Date.now()}`
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = `_${name}`
  return name
}


/**
 * 音源下载队列：解析地址 → 流式落盘到 `.part` → 原子重命名 → 调用官方入库解析器。
 *
 * 设计取舍：
 * - 下载完成后直接走 `ingestSingleFile`，标签/封面/插件格式解析器/视频嗅探与普通本地文件完全一致；
 * - 解析/下载/入库分开报错，下载成功但入库失败时保留已下载文件并在任务里说明原因，用户不会白等；
 * - 取消会中止网络读取并删掉 `.part` 半成品，不会在下载目录留下垃圾。
 */
export class SourceDownloadManager {
  private readonly entries = new Map<string, InternalJob>()
  /** 已经被某个进行中任务预定的目标路径；并发同曲名下载时避免两个任务写同一个文件 */
  private readonly reservedTargets = new Set<string>()
  private seq = 0

  constructor(
    private readonly emit: (job: SourceDownloadJob) => void,
    private readonly resolveDownload: (
      providerKey: string,
      item: SourceTrackResult,
      signal?: AbortSignal
    ) => Promise<ResolvedSourceDownload>,
    private readonly resolveDestDir: () => string,
    private readonly ingest: (filePath: string) => Promise<Track>
  ) {}

  list(): SourceDownloadJob[] {
    return [...this.entries.values()].map((entry) => cloneJob(entry.job)).reverse()
  }

  start(providerKey: string, rawItem: SourceTrackResult, providerName = ''): SourceDownloadJob {
    if (
      !isRecord(rawItem) ||
      typeof (rawItem as SourceTrackResult).title !== 'string' ||
      !rawItem.title.trim() ||
      !String(rawItem.uid ?? '').trim()
    ) {
      throw new Error('下载项不完整：缺少标题或 uid')
    }
    const uid = String(rawItem.uid ?? '').trim()
    // 同一音源同一候选已有排队/下载中的任务时直接返回它：
    // 界面按钮已防连点，这里再兜底，保证任何调用方都不会产生重复下载任务
    for (const entry of this.entries.values()) {
      const status = entry.job.status
      if (status !== 'queued' && status !== 'running') continue
      if (entry.job.providerKey === providerKey && entry.job.uid === uid && !entry.cancelled) return cloneJob(entry.job)
    }
    if (this.entries.size >= MAX_JOBS) this.pruneTerminal()
    if (this.entries.size >= MAX_JOBS) throw new Error('下载任务太多，请先清理已结束的任务')
    const id = `src-${Date.now().toString(36)}-${(this.seq += 1)}`
    const job: SourceDownloadJob = {
      id,
      providerKey,
      providerName: providerName || providerKey,
      uid,
      title: rawItem.title.trim().slice(0, 300),
      artist: String(rawItem.artist ?? '').slice(0, 300),
      status: 'queued',
      ingesting: false,
      progress: 0,
      receivedBytes: 0,
      totalBytes: Math.max(0, Math.round(Number(rawItem.sizeBytes) || 0)),
      targetPath: '',
      message: '等待下载',
      trackId: null,
      startedAt: null,
      finishedAt: null
    }
    const entry: InternalJob = {
      job,
      item: { ...rawItem },
      controller: null,
      cancelled: false,
      running: false,
      timeout: null
    }
    this.entries.set(id, entry)
    this.emit(cloneJob(entry.job))
    this.pump()
    return cloneJob(entry.job)
  }

  cancel(id: string): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    if (entry.job.status !== 'queued' && entry.job.status !== 'running') return false
    if (entry.job.ingesting) return false
    entry.cancelled = true
    if (!entry.running) {
      entry.job.status = 'cancelled'
      entry.job.message = '已取消'
      entry.job.finishedAt = Date.now()
      this.emit(cloneJob(entry.job))
    } else {
      entry.controller?.abort()
    }
    return true
  }

  clearFinished(): SourceDownloadJob[] {
    this.pruneTerminal()
    return this.list()
  }

  /** 删除已结束的任务记录，不删磁盘上的音频文件 */
  private pruneTerminal(): void {
    for (const [id, entry] of this.entries) {
      if (entry.job.status !== 'queued' && entry.job.status !== 'running') this.entries.delete(id)
    }
  }

  private activeCount(): number {
    let count = 0
    for (const entry of this.entries.values()) if (entry.running) count += 1
    return count
  }

  private pump(): void {
    if (this.activeCount() >= MAX_CONCURRENT) return
    for (const entry of this.entries.values()) {
      if (this.activeCount() >= MAX_CONCURRENT) return
      if (entry.running || entry.cancelled || entry.job.status !== 'queued') continue
      void this.run(entry)
    }
  }

  private patch(entry: InternalJob, patch: Partial<SourceDownloadJob>, forceEmit = true): void {
    Object.assign(entry.job, patch)
    if (forceEmit) this.emit(cloneJob(entry.job))
  }

  private async run(entry: InternalJob): Promise<void> {
    entry.running = true
    entry.controller = new AbortController()
    entry.timeout = setTimeout(() => entry.controller?.abort(), MAX_DOWNLOAD_TIME)
    const job = entry.job
    let partPath = ''
    let targetPath = ''
    let fd: number | null = null
    let reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void>; releaseLock(): void } | null = null
    let lastEmit = 0
    const updateProgress = (force = false): void => {
      if (!force && Date.now() - lastEmit < PROGRESS_INTERVAL_MS) return
      lastEmit = Date.now()
      job.progress = job.totalBytes > 0 ? Math.min(1, job.receivedBytes / job.totalBytes) : 0
      this.emit(cloneJob(job))
    }

    try {
      this.patch(entry, {
        status: 'running',
        startedAt: Date.now(),
        message: '正在解析下载地址…'
      })
      // 把同一个 AbortSignal 传给解析阶段：用户取消或总超时能立即打断地址解析的网络请求
      const resolved = await this.resolveDownload(entry.job.providerKey, entry.item, entry.controller.signal)
      if (entry.cancelled) throw new Error('__cancelled__')
      // 只有用户取消才用 __cancelled__；信号中止但未取消说明是 10 分钟总超时，保留给 catch 按超时归类
      if (entry.controller.signal.aborted) throw new Error('下载已中止')
      const ext = (resolved.ext || entry.item.ext).toLowerCase().replace(/^\./, '')
      if (!MEDIA_EXTENSIONS.includes(ext)) {
        throw new Error(`无法确定音频格式（${ext || '未知'}），请让音源声明 ext 字段`)
      }
      const destDir = this.resolveDestDir()
      mkdirSync(destDir, { recursive: true })
      const nameBase = resolved.filename || `${entry.item.artist ? `${entry.item.artist} - ` : ''}${entry.item.title}`
      targetPath = this.claimTargetPath(destDir, nameBase, ext)
      partPath = `${targetPath}.part`
      this.patch(entry, {
        providerName: resolved.providerName,
        targetPath,
        message: '正在下载…'
      })

      const stream = await openDownloadStream(resolved.url, {
        headers: resolved.headers,
        hosts: resolved.networkHosts,
        signal: entry.controller.signal
      })
      reader = stream.reader
      const declared = Number(stream.headers['content-length'] || 0)
      if (declared > MAX_DOWNLOAD_SIZE) {
        throw new Error(`文件超过 ${Math.round(MAX_DOWNLOAD_SIZE / 1024 / 1024)} MB 下载上限`)
      }
      if (declared > 0) job.totalBytes = declared
      fd = openSync(partPath, 'w')
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        if (entry.cancelled) throw new Error('__cancelled__')
        if (entry.controller.signal.aborted) throw new Error('下载已中止')
        const data = chunk.value
        if (!data || data.byteLength === 0) continue
        job.receivedBytes += data.byteLength
        if (job.receivedBytes > MAX_DOWNLOAD_SIZE) {
          throw new Error(`文件超过 ${Math.round(MAX_DOWNLOAD_SIZE / 1024 / 1024)} MB 下载上限`)
        }
        writeSync(fd, data)
        updateProgress()
      }
      closeSync(fd)
      fd = null
      try {
        reader.releaseLock()
      } catch {
        // 读取已完成，释放锁失败不影响文件
      }
      reader = null
      if (entry.cancelled) throw new Error('__cancelled__')
      if (entry.controller.signal.aborted) throw new Error('下载已中止')
      renameSync(partPath, targetPath)
      partPath = ''
      job.ingesting = true
      job.progress = 1
      this.patch(entry, { message: '下载完成，正在入库…' })

      try {
        const track = await this.ingest(targetPath)
        this.patch(entry, {
          status: 'done',
          ingesting: false,
          trackId: track.id,
          message: `已入库：${track.title || entry.item.title}`,
          finishedAt: Date.now()
        })
      } catch (err) {
        this.patch(entry, {
          status: 'failed',
          ingesting: false,
          message: `下载完成但入库失败：${(err as Error).message || '未知错误'}`,
          finishedAt: Date.now()
        })
      }
    } catch (err) {
      // 取消与超时都通过 AbortController 中止，但语义不同：用户取消显示「已取消」，
      // 10 分钟超时显示明确超时原因；只有脚本链路主动抛出的 __cancelled__ 或 cancelled 标记算取消
      const aborted = entry.cancelled || (err as Error)?.message === '__cancelled__'
      const timedOut = !aborted && entry.controller?.signal.aborted === true
      if (partPath) {
        // 先关文件句柄再删半成品：Windows 上句柄未关闭时删除可能失败，导致取消/失败后残留 .part
        if (fd !== null) {
          try {
            closeSync(fd)
          } catch {
            // 关句柄失败不覆盖主错误，finally 里还会再检查
          }
          fd = null
        }
        try {
          rmSync(partPath, { force: true })
        } catch {
          // 清理半成品失败不覆盖主错误
        }
      }
      this.patch(entry, {
        status: aborted ? 'cancelled' : 'failed',
        ingesting: false,
        message: aborted
          ? '已取消'
          : timedOut
            ? '下载超时（10 分钟），已中止'
            : (err as Error).message || '下载失败',
        finishedAt: Date.now()
      })
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // 上面已经报错，这里只负责尽量关掉句柄
        }
      }
      if (reader) {
        try {
          await reader.cancel()
        } catch {
          // 流已经结束/中止，取消失败可以忽略
        }
        try {
          reader.releaseLock()
        } catch {
          // 同上
        }
      }
      if (entry.timeout) clearTimeout(entry.timeout)
      entry.timeout = null
      entry.controller = null
      entry.job.ingesting = false
      // 成功时目标文件已存在，existsSync 会继续避开它；失败时释放预定名，后续任务可复用
      if (targetPath) this.reservedTargets.delete(targetPath)
      entry.running = false
      this.pump()
    }
  }

  /**
   * 在磁盘现有文件之外，再把进行中任务预定的路径算进去。
   * 两个同曲名任务并发时，如果只看 existsSync，会在各自落盘前选中同一个名字，
   * 结果两个任务写同一份 .part，互相覆盖并一起损坏。
   */
  private claimTargetPath(dir: string, base: string, ext: string): string {
    const safeBase = sanitizeFilename(base)
    let candidate = join(dir, `${safeBase}.${ext}`)
    let index = 2
    while ((existsSync(candidate) || this.reservedTargets.has(candidate)) && index <= 999) {
      candidate = join(dir, `${safeBase} (${index}).${ext}`)
      index += 1
    }
    if (existsSync(candidate) || this.reservedTargets.has(candidate)) {
      candidate = join(dir, `${safeBase} (${Date.now()}-${this.seq}).${ext}`)
    }
    this.reservedTargets.add(candidate)
    return candidate
  }
}

