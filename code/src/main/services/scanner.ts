import { promises as fsp } from 'node:fs'
import type { Dirent } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import type { ScanFolder, ScanProgress, Track, UnsupportedFile } from '@shared/types'
import { AUDIO_EXTENSIONS, UNPLAYABLE_VIDEO_EXTENSIONS, VIDEO_EXTENSIONS } from '@shared/constants'
import { buildTrackInput } from './metadata'
import { detectEncryptedByMagic, hasKnownMediaMagic, isEncryptedExtension } from './encrypted'
import { formatRegistry, resolveFileWithFormat, type ResolvedOutput } from './format-resolvers'
import { sniffFileNative } from './native-sniff'
import {
  clearUnsupportedUnder,
  deleteTracksByPath,
  existingFileIndex,
  getTrackByPath,
  recordUnsupported,
  touchScanFolder,
  upsertTracks
} from './library'
import type { TrackInput } from './library'

/*
 * 目录扫描管线。
 *
 * 阶段：发现（walk）→ 预筛（加密/不支持容器/未变化）→ 并发解析标签（6 路）
 * → 批量入库（每 60 条一次事务）→ 清理消失文件/旧的不支持记录。
 *
 * 设计要点：
 * - 遍历用显式栈而不是递归，深目录不会爆栈；
 * - 进度 120ms 节流，扫描十万文件也不会把 IPC 打满；
 * - 单文件失败只记 unsupported，不中断整次扫描；
 * - 取消通过 `isCancelled` 回调注入，扫描器本身不持有全局状态。
 */

// 这些目录要么是系统回收站/卷影，要么是开发依赖，扫进去只会拖慢并制造噪音。
const SKIP_DIRS = new Set([
  '$RECYCLE.BIN',
  'System Volume Information',
  'node_modules',
  '.git',
  '.Trash',
  'Windows'
])

const NATIVE_DETAILS: Record<string, string> = {
  ncm: 'NCM 容器（CTENFDAM）',
  qtag: 'QMC 容器（QTag）'
}

export interface ScanSummary {
  added: number
  updated: number
  removed: number
  unsupported: number
  cancelled: boolean
}

interface Candidate {
  path: string
  size: number
  mtime: number
}

function isMediaExt(ext: string): boolean {
  return AUDIO_EXTENSIONS.includes(ext) || VIDEO_EXTENSIONS.includes(ext)
}

/** 需要识别但明确不支持直放的容器（记入「不支持的文件」，不进曲库） */
function isUnplayableVideoExt(ext: string): boolean {
  return UNPLAYABLE_VIDEO_EXTENSIONS.includes(ext)
}

function kindOf(ext: string): 'audio' | 'video' {
  return VIDEO_EXTENSIONS.includes(ext) ? 'video' : 'audio'
}

/**
 * 深度优先遍历目录，只回调可能是媒体的文件。
 * 隐藏目录和 SKIP_DIRS 直接跳过；符号链接不跟随（`isDirectory` 对链接为 false），
 * 避免环状目录把扫描卡死。
 */
async function walk(root: string, onFound: (c: Candidate) => void, isCancelled: () => boolean): Promise<void> {
  const stack = [root]
  while (stack.length) {
    if (isCancelled()) return
    const dir = stack.pop() as string
    let entries: Dirent[]
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      const ext = extname(entry.name).replace('.', '').toLowerCase()
      // 除了内置音视频后缀和已知加密容器，扩展注册的解析器后缀也要走进来
      if (
        !isMediaExt(ext) &&
        !isEncryptedExtension(full) &&
        !isUnplayableVideoExt(ext) &&
        !formatRegistry.hasExtension(ext)
      ) {
        continue
      }
      try {
        const stat = await fsp.stat(full)
        onFound({ path: full, size: stat.size, mtime: Math.round(stat.mtimeMs) })
      } catch {
        // 单个文件读不到，跳过即可
      }
    }
  }
}

/** 读文件前 512 字节；调用方保证只在纯 TS 嗅探回退时使用。 */
async function sniffHead(filePath: string): Promise<Buffer> {
  const handle = await fsp.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buf, 0, 512, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/**
 * 扫描单个根目录，返回本次统计。
 *
 * 注意 `cancelled` 只表示在扫描过程中被取消；最终展示的 done/cancelled 由
 * startScan 在所有目录结束后统一发一次，避免多目录时提前收尾。
 */
export async function scanFolder(
  folder: ScanFolder,
  isCancelled: () => boolean,
  onProgress: (p: ScanProgress) => void
): Promise<ScanSummary> {
  const summary: ScanSummary = { added: 0, updated: 0, removed: 0, unsupported: 0, cancelled: false }
  const unsupported: UnsupportedFile[] = []

  const progress: ScanProgress = {
    folderId: folder.id,
    phase: 'discovering',
    total: 0,
    processed: 0,
    added: 0,
    updated: 0,
    removed: 0,
    unsupported: 0,
    currentPath: folder.path,
    message: '正在遍历目录'
  }

  let lastEmit = 0
  const emit = (force = false): void => {
    const now = Date.now()
    if (!force && now - lastEmit < 120) return
    lastEmit = now
    onProgress({ ...progress })
  }

  const candidates: Candidate[] = []
  await walk(
    folder.path,
    (c) => {
      candidates.push(c)
      if (candidates.length % 200 === 0) emit()
    },
    isCancelled
  )

  if (isCancelled()) {
    summary.cancelled = true
    progress.phase = 'cancelled'
    emit(true)
    return summary
  }

  progress.total = candidates.length
  progress.phase = 'parsing'
  progress.message = '正在解析标签'
  emit(true)

  const index = existingFileIndex()
  const prefix = folder.path.endsWith(sep) ? folder.path : folder.path + sep

  const todo: Candidate[] = []
  for (const c of candidates) {
    // 扩展注册的类型解析器优先于内置判定：ncm 这类文件有解析器时不再直接丢进「不支持」
    const customFormat = formatRegistry.matchByExtension(c.path)
    // 没有后缀匹配，也没有任何按魔数工作的解析器时，加密容器才直接拒绝；
    // 若存在魔数解析器，则放到 worker 里读文件头再决定（支持改了后缀的文件）
    if (!customFormat && isEncryptedExtension(c.path) && !formatRegistry.hasMagicResolvers()) {
      unsupported.push({
        path: c.path,
        reason: 'encrypted',
        detail: '加密或受保护容器，未安装对应的类型解析扩展，Lyra 不解密、不转码'
      })
      progress.unsupported += 1
      progress.processed += 1
      continue
    }
    if (!customFormat && isUnplayableVideoExt(extname(c.path).replace('.', '').toLowerCase())) {
      unsupported.push({
        path: c.path,
        reason: 'container',
        detail: '容器不支持直放（Lyra 只直读 mp4 / m4v / webm / ogv），需先用外部工具转成 MP4 再扫描'
      })
      progress.unsupported += 1
      progress.processed += 1
      continue
    }
    const known = index.get(c.path)
    // mtime + size 都没变就跳过：扫描大库时这是最主要的速度来源。
    if (known && known.mtime === c.mtime && known.size === c.size) {
      progress.processed += 1
      continue
    }
    todo.push(c)
  }
  emit(true)

  // 6 路并发解析：标签读取是 IO 密集，6 路能压满磁盘又不会把句柄用光。
  // `cursor` 是共享游标，JS 单线程下自增是安全的。
  const CONCURRENCY = 6
  let cursor = 0
  let buffer: TrackInput[] = []

  /** 批量入库：60 条一次事务，显著减少 SQLite fsync 次数。 */
  const flush = (): void => {
    if (!buffer.length) return
    const result = upsertTracks(buffer)
    summary.added += result.added
    summary.updated += result.updated
    progress.added = summary.added
    progress.updated = summary.updated
    buffer = []
    emit(true)
  }

  const worker = async (): Promise<void> => {
    while (cursor < todo.length) {
      if (isCancelled()) return
      const current = todo[cursor]
      cursor += 1
      try {
        const ext = extname(current.path).replace('.', '').toLowerCase()
        // 第一步：按后缀找扩展解析器；没有的话再看文件头魔数（改名文件也能交给扩展）
        let format = formatRegistry.matchByExtension(current.path)
        if (!format && formatRegistry.hasMagicResolvers()) {
          const head = await sniffHead(current.path)
          format = formatRegistry.matchByMagic(head.subarray(0, 32))
        }

        let resolved: ResolvedOutput | null = null
        if (format) {
          try {
            resolved = resolveFileWithFormat(current.path, format)
          } catch (err) {
            // 扩展解析失败：记入不支持清单，不要让原始加密文件掉进官方解析器
            unsupported.push({
              path: current.path,
              reason: 'decode-failed',
              detail: (err as Error).message || '扩展解析器执行失败'
            })
            progress.unsupported = unsupported.length
            progress.currentPath = current.path
            progress.processed += 1
            continue
          }
        }

        if (resolved) {
          // 第二步：解码成功的文件交给官方解析器，曲库仍以原始路径为唯一键
          const input = await buildTrackInput(resolved.decodedPath, resolved.kind, {
            originalPath: current.path,
            size: current.size,
            mtime: current.mtime,
            decodedPath: resolved.decodedPath,
            decoderId: resolved.resolverId,
            decoderName: resolved.resolverName,
            metaHint: resolved.meta
          })
          buffer.push(input)
        } else {
          // 扩展名可以改：先看容器头，别让改名后的加密文件混进曲库再播放失败
          const classified = await classifyFile(current.path)
          if (classified?.reason === 'encrypted') {
            unsupported.push(classified)
            progress.unsupported = unsupported.length
            progress.processed += 1
            continue
          }
          const input = await buildTrackInput(current.path, kindOf(ext))
          buffer.push(input)
        }
      } catch (err) {
        // 读不出来的文件单列一条，别让它每次都悄悄重试、用户又不知道去哪找
        unsupported.push({
          path: current.path,
          reason: 'unreadable',
          detail: (err as Error).message || '读不出标签信息'
        })
        progress.unsupported = unsupported.length
        progress.processed += 1
        continue
      }
      progress.currentPath = current.path
      progress.processed += 1
      if (buffer.length >= 60) flush()
      emit()
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  flush()

  if (isCancelled()) {
    summary.cancelled = true
    // 收尾由 startScan 统一发一次 cancelled，这里只报告当前目录的状态
    progress.phase = 'parsing'
    progress.message = '正在停止…'
    emit(true)
    return summary
  }

  // 清理该目录下已消失的文件：只动本目录前缀，别把别的扫描目录记录误删。
  const alive = new Set(candidates.map((c) => c.path))
  const missing: string[] = []
  for (const [path] of index) {
    if (path.startsWith(prefix) && !alive.has(path)) missing.push(path)
  }
  if (missing.length) {
    summary.removed = deleteTracksByPath(missing)
    progress.removed = summary.removed
  }

  clearUnsupportedUnder(prefix)
  if (unsupported.length) recordUnsupported(unsupported)
  summary.unsupported = unsupported.length
  touchScanFolder(folder.id)

  // 单个目录扫完只是「进度节点」，真正的收尾（done/cancelled）由 startScan 在全部目录之后发一次，
  // 否则多目录扫描会在第一个目录结束时就让界面刷新、弹提示
  progress.phase = 'parsing'
  progress.message = `已扫完 ${folder.path}：新增 ${summary.added}，更新 ${summary.updated}，移除 ${summary.removed}`
  emit(true)
  return summary
}

/** 单独给导入路径用的嗅探：判断是否是加密容器（用于拖入时即时提示） */
/**
 * 单文件入库：文件关联/命令行打开一个尚未索引的文件时使用。
 *
 * 与整目录扫描走同一条解析链：
 * 1. 已在曲库里的直接返回旧记录（文件被改由常规重扫处理）；
 * 2. 扩展类型解析器优先（后缀 → 魔数），解出的文件交给官方解析器；
 * 3. 没有解析器时做内置加密/容器判定，拒绝项抛出可读原因；
 * 4. 通过 `upsertTracks` 入库并按原始路径取回 `Track`。
 */
export async function ingestSingleFile(filePath: string): Promise<Track> {
  const abs = resolve(filePath)
  const existing = getTrackByPath(abs)
  if (existing) return existing

  const stat = await fsp.stat(abs).catch(() => null)
  if (!stat || !stat.isFile()) throw new Error('文件不存在或不是普通文件')
  const ext = extname(abs).replace('.', '').toLowerCase()
  if (
    !isMediaExt(ext) &&
    !isEncryptedExtension(abs) &&
    !isUnplayableVideoExt(ext) &&
    !formatRegistry.hasExtension(ext)
  ) {
    throw new Error('不是受支持的音视频文件')
  }

  let format = formatRegistry.matchByExtension(abs)
  if (!format && formatRegistry.hasMagicResolvers()) {
    const head = await sniffHead(abs)
    format = formatRegistry.matchByMagic(head.subarray(0, 32))
  }
  let resolved: ResolvedOutput | null = null
  if (format) resolved = resolveFileWithFormat(abs, format)

  let input: TrackInput
  if (resolved) {
    input = await buildTrackInput(resolved.decodedPath, resolved.kind, {
      originalPath: abs,
      size: stat.size,
      mtime: Math.round(stat.mtimeMs),
      decodedPath: resolved.decodedPath,
      decoderId: resolved.resolverId,
      decoderName: resolved.resolverName,
      metaHint: resolved.meta
    })
  } else {
    const classified = await classifyFile(abs)
    if (classified) throw new Error(classified.detail || '该类型暂不支持直接播放')
    input = await buildTrackInput(abs, kindOf(ext))
  }

  upsertTracks([input])
  const track = getTrackByPath(abs)
  if (!track) throw new Error('写入曲库失败')
  return track
}

export async function classifyFile(filePath: string): Promise<UnsupportedFile | null> {
  // 有扩展解析器认领时不再走内置的加密/未知容器拒绝逻辑
  if (formatRegistry.match(filePath)) return null
  if (isEncryptedExtension(filePath)) {
    return { path: filePath, reason: 'encrypted', detail: '加密或受保护容器，未安装对应的类型解析扩展' }
  }
  const native = sniffFileNative(filePath)
  if (native) {
    if (native.code === 1) {
      return {
        path: filePath,
        reason: 'encrypted',
        detail: NATIVE_DETAILS[native.detail] ?? '加密或受保护容器，Lyra 不解密'
      }
    }
    if (native.code === -1) return { path: filePath, reason: 'unreadable', detail: '文件不可读' }
    if (native.code === 0) return { path: filePath, reason: 'unknown-container', detail: '无法识别的容器格式' }
    return null
  }
  try {
    const head = await sniffHead(filePath)
    const verdict = detectEncryptedByMagic(head)
    if (verdict.encrypted) {
      return { path: filePath, reason: 'encrypted', detail: verdict.detail }
    }
    if (!hasKnownMediaMagic(head)) {
      return { path: filePath, reason: 'unknown-container', detail: '无法识别的容器格式' }
    }
  } catch {
    return { path: filePath, reason: 'unreadable', detail: '文件不可读' }
  }
  return null
}
