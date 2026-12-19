import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { basename, extname, join } from 'node:path'
import { AUDIO_EXTENSIONS, VIDEO_EXTENSIONS } from '@shared/constants'
import { isMap, makeMap, markCallable, type LysCallable, type LysMap, type LysValue } from '@shared/lys'
import { MAX_OP_BYTES } from './byte-ops'

/*
 * 扩展文件类型解析器（格式提供者）注册表与解码缓存。
 *
 * 工作方式：
 * 1. 扩展加载时用 `lyra.formats.register(...)` 登记「哪些后缀/魔数由我解析」；
 * 2. 扫描器遇到匹配文件时，先调用扩展的 resolve 函数，把输出写进解码缓存；
 * 3. 解码结果再交给官方解析器链路（music-metadata / ffprobe / 封面提取 / 播放协议 / 转码）；
 * 4. 曲库记录仍以原始文件为准（path/size/mtime），解码缓存路径单独存列。
 *
 * 缓存放 `<userData>/decoded/<extId>/<key>.<ext>`，旁边 `<key>.json` 记录输出扩展名与
 * 解析器返回的元数据兜底；key 包含原始路径、大小、mtime 与解析器身份，源文件一变就失效。
 */

/** 一次解析允许读入 + 写出的总字节数上限（1 GiB） */
const MAX_RESOLVE_IO = 1024 * 1024 * 1024

export interface FormatRegistration {
  extId: string
  id: string
  name: string
  /** 小写且不带点，例如 ['ncm'] */
  extensions: string[]
  /** 可选 ASCII 魔数前缀，例如 'CTENFDAM'；空串表示只按后缀匹配 */
  magic: string
  /** 数字越大越优先，默认 0 */
  priority: number
  /** 调用扩展脚本里的 resolve 函数；session 含 read/write 与文件摘要 */
  invoke: (session: LysMap) => LysValue
}

export interface FormatSummary {
  id: string
  name: string
  extensions: string[]
  magic: string
  priority: number
}

/** 解析器可以返回的元数据兜底：官方解析器没读出来的字段才用它 */
export interface ResolverMeta {
  title?: string
  artist?: string
  album?: string
  albumArtist?: string
  trackNo?: number
  discNo?: number
  year?: number
  genre?: string
}

export interface ResolvedOutput {
  decodedPath: string
  outputExt: string
  kind: 'audio' | 'video'
  meta: ResolverMeta
  extId: string
  formatId: string
  /** `<extId>/<formatId>`，写进 tracks.decoder_id */
  resolverId: string
  resolverName: string
}

/** 校验解析器返回的输出扩展名：只接受播放器本来就认识的音视频后缀 */
function isAllowedOutputExt(ext: string): boolean {
  return AUDIO_EXTENSIONS.includes(ext) || VIDEO_EXTENSIONS.includes(ext)
}

function kindOfOutput(ext: string): 'audio' | 'video' {
  return VIDEO_EXTENSIONS.includes(ext) ? 'video' : 'audio'
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 从脚本返回值里收窄元数据兜底字段：只看已知键，类型不对的静默丢弃 */
function pickMeta(raw: unknown): ResolverMeta {
  if (!isPlainObject(raw)) return {}
  const meta: ResolverMeta = {}
  const text = (key: string): string | undefined => {
    const value = raw[key]
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed ? trimmed.slice(0, 300) : undefined
  }
  const int = (key: string): number | undefined => {
    const value = raw[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
    const rounded = Math.round(value)
    return rounded > 0 ? rounded : undefined
  }
  const title = text('title')
  if (title) meta.title = title
  const artist = text('artist')
  if (artist) meta.artist = artist
  const album = text('album')
  if (album) meta.album = album
  const albumArtist = text('albumArtist')
  if (albumArtist) meta.albumArtist = albumArtist
  const genre = text('genre')
  if (genre) meta.genre = genre
  const trackNo = int('trackNo')
  if (trackNo !== undefined) meta.trackNo = trackNo
  const discNo = int('discNo')
  if (discNo !== undefined) meta.discNo = discNo
  const year = int('year')
  if (year !== undefined && year >= 1000 && year <= 9999) meta.year = year
  return meta
}

/** 把脚本返回值解释成 { extension, meta }：既接受裸扩展名字符串，也接受映射 */
function parseResult(value: LysValue): { extension: string; meta: ResolverMeta } {
  if (typeof value === 'string') return { extension: value.trim().toLowerCase().replace(/^\./, ''), meta: {} }
  if (value && typeof value === 'object' && isMap(value)) {
    const map = value as Record<string, LysValue>
    const rawExt = typeof map.extension === 'string' ? map.extension : typeof map.ext === 'string' ? map.ext : ''
    const extension = rawExt.trim().toLowerCase().replace(/^\./, '')
    const metaRaw = map.meta
    const meta = metaRaw && typeof metaRaw === 'object' && !Array.isArray(metaRaw) ? pickMeta(metaRaw) : {}
    return { extension, meta }
  }
  throw new Error('resolve 必须返回输出扩展名（字符串），或 { extension, meta } 映射')
}

/** 生成原生可调用值（与解释器内部的 NativeFunction 结构一致） */
function native(name: string, call: (args: LysValue[]) => LysValue): LysCallable {
  return markCallable({
    kind: 'native' as const,
    name,
    call: (args: LysValue[]) => call(args)
  })
}

function asInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${label} 必须是整数`)
  return value
}

class FormatRegistry {
  private items: FormatRegistration[] = []
  private seq = new Map<FormatRegistration, number>()
  private nextSeq = 1

  register(reg: FormatRegistration): void {
    // 同一个扩展重新加载时先移除旧登记，避免同一 id 重复堆积
    this.items = this.items.filter((item) => !(item.extId === reg.extId && item.id === reg.id))
    this.seq.set(reg, this.nextSeq++)
    this.items.push(reg)
    this.sort()
  }

  unregisterExt(extId: string): void {
    this.items = this.items.filter((item) => item.extId !== extId)
    this.sort()
  }

  clear(): void {
    this.items = []
    this.seq.clear()
  }

  /** 按优先级降序，其次按注册先后 */
  private sort(): void {
    this.items.sort((a, b) => b.priority - a.priority || (this.seq.get(a) ?? 0) - (this.seq.get(b) ?? 0))
  }

  all(): FormatRegistration[] {
    return [...this.items]
  }

  summariesForExt(extId: string): FormatSummary[] {
    return this.items
      .filter((item) => item.extId === extId)
      .map((item) => ({
        id: item.id,
        name: item.name,
        extensions: [...item.extensions],
        magic: item.magic,
        priority: item.priority
      }))
  }

  /** 这个后缀是否已被某个扩展认领（walk 预筛用，避免为每个文件再做一次 path 解析） */
  hasExtension(ext: string): boolean {
    return this.items.some((item) => item.extensions.includes(ext))
  }

  /** 是否注册了任何按魔数匹配的解析器（决定扫描时要不要读文件头） */
  hasMagicResolvers(): boolean {
    return this.items.some((item) => item.magic.length > 0)
  }

  /** 只按扩展名匹配（扫描预筛用，不读文件） */
  matchByExtension(filePath: string): FormatRegistration | null {
    const ext = extname(filePath).replace(/^\./, '').toLowerCase()
    if (!ext) return null
    for (const item of this.items) {
      if (item.extensions.includes(ext)) return item
    }
    return null
  }

  /** 只按文件头魔数匹配；magic 是 ASCII 字节串 */
  matchByMagic(head: Buffer): FormatRegistration | null {
    for (const item of this.items) {
      if (!item.magic) continue
      const magic = Buffer.from(item.magic, 'latin1')
      if (magic.length && head.length >= magic.length && head.subarray(0, magic.length).equals(magic)) return item
    }
    return null
  }

  /** 先按扩展名，再按魔数；都不匹配返回 null */
  match(filePath: string): FormatRegistration | null {
    const byExt = this.matchByExtension(filePath)
    if (byExt) return byExt
    try {
      const fd = openSync(filePath, 'r')
      try {
        const head = Buffer.alloc(32)
        const n = readSync(fd, head, 0, head.length, 0)
        return this.matchByMagic(head.subarray(0, Math.max(0, n)))
      } finally {
        closeSync(fd)
      }
    } catch {
      return null
    }
  }
}

/** 全局唯一注册表：ExtensionHost 写，扫描器/播放协议/转码读 */
export const formatRegistry = new FormatRegistry()

let decodedRoot = ''

/** 设置解码缓存根目录（`<userData>/decoded`）；启动时调用一次 */
export function configureDecodedCache(dir: string): void {
  mkdirSync(dir, { recursive: true })
  decodedRoot = dir
}

export function getDecodedRoot(): string {
  if (!decodedRoot) throw new Error('解码缓存目录尚未初始化')
  return decodedRoot
}

function safeExtDir(extId: string): string {
  return extId.replace(/[^a-zA-Z0-9._-]/g, '_')
}

/** 解码缓存 key：原始路径 + 大小 + mtime + 解析器身份，任一变化都会生成新文件 */
function cacheKey(filePath: string, size: number, mtime: number, format: FormatRegistration): string {
  return createHash('sha1')
    .update(`${filePath.toLowerCase()}|${size}|${Math.round(mtime)}|${format.extId}|${format.id}`)
    .digest('hex')
    .slice(0, 32)
}

interface CacheMeta {
  ext: string
  meta: ResolverMeta
  extId: string
  formatId: string
  resolverName: string
}

function tryCacheHit(dir: string, key: string): ResolvedOutput | null {
  const metaFile = join(dir, `${key}.json`)
  if (!existsSync(metaFile)) return null
  try {
    const saved = JSON.parse(readFileSync(metaFile, 'utf8')) as CacheMeta
    if (!saved || typeof saved.ext !== 'string' || !isAllowedOutputExt(saved.ext)) return null
    const decodedPath = join(dir, `${key}.${saved.ext}`)
    if (!existsSync(decodedPath) || statSync(decodedPath).size === 0) return null
    return {
      decodedPath,
      outputExt: saved.ext,
      kind: kindOfOutput(saved.ext),
      meta: pickMeta(saved.meta),
      extId: saved.extId,
      formatId: saved.formatId,
      resolverId: `${saved.extId}/${saved.formatId}`,
      resolverName: saved.resolverName
    }
  } catch {
    return null
  }
}

/**
 * 用指定解析器解析一个文件。同步执行（Lys 解释器是同步的），输出先写临时文件，
 * 校验成功后再 rename 到最终缓存名；任何失败都不会留下半截缓存。
 */
export function resolveFileWithFormat(filePath: string, format: FormatRegistration): ResolvedOutput {
  const root = getDecodedRoot()
  const info = statSync(filePath)
  const dir = join(root, safeExtDir(format.extId))
  mkdirSync(dir, { recursive: true })

  const key = cacheKey(filePath, info.size, info.mtimeMs, format)
  const cached = tryCacheHit(dir, key)
  if (cached) return cached

  const tempPath = join(dir, `${key}.${randomBytes(4).toString('hex')}.part`)
  let fd = -1
  let outFd = -1
  let readTotal = 0
  let writeTotal = 0
  let outputSize = 0

  const charge = (bytes: number): void => {
    if (bytes < 0 || readTotal + writeTotal + bytes > MAX_RESOLVE_IO) {
      throw new Error('解析过程中读写的字节数超过上限（1 GiB）')
    }
  }

  try {
    fd = openSync(filePath, 'r')
    outFd = openSync(tempPath, 'w')

    const readFn = native('session.read', (args) => {
      const offset = asInt(args[0], 'session.read 的 offset')
      const length = asInt(args[1], 'session.read 的 length')
      if (offset < 0 || length < 0) throw new Error('session.read 的 offset 和 length 不能为负数')
      if (length > MAX_OP_BYTES) throw new Error('session.read 单次最多读取 64 MB')
      if (offset + length > info.size) throw new Error(`session.read 越过文件末尾（文件 ${info.size} 字节）`)
      charge(length)
      const buf = Buffer.allocUnsafe(length)
      let done = 0
      while (done < length) {
        const n = readSync(fd, buf, done, length - done, offset + done)
        if (n <= 0) break
        done += n
      }
      readTotal += done
      return buf.subarray(0, done).toString('latin1')
    })

    const writeFn = native('session.write', (args) => {
      const data = args[0]
      if (typeof data !== 'string') throw new Error('session.write 需要字节串')
      const buf = Buffer.from(data, 'latin1')
      if (buf.length > MAX_OP_BYTES) throw new Error('session.write 单次最多写入 64 MB')
      charge(buf.length)
      let done = 0
      while (done < buf.length) {
        done += writeSync(outFd, buf, done, buf.length - done)
      }
      writeTotal += buf.length
      outputSize += buf.length
      return buf.length
    })

    const session = makeMap({
      name: basename(filePath),
      extension: extname(filePath).replace(/^\./, '').toLowerCase(),
      size: info.size,
      read: readFn,
      write: writeFn
    })

    const result = format.invoke(session)
    const { extension, meta } = parseResult(result)
    if (!extension) throw new Error('没有给出输出扩展名')
    if (!isAllowedOutputExt(extension)) {
      throw new Error(`输出扩展名「${extension}」不是支持的音视频格式`)
    }
    if (outputSize === 0) throw new Error('没有写出任何数据')

    closeSync(outFd)
    outFd = -1
    closeSync(fd)
    fd = -1

    const finalPath = join(dir, `${key}.${extension}`)
    try {
      if (existsSync(finalPath)) unlinkSync(finalPath)
      renameSync(tempPath, finalPath)
    } catch (err) {
      throw new Error(`写入解码缓存失败：${(err as Error).message}`)
    }

    const savedMeta: CacheMeta = {
      ext: extension,
      meta,
      extId: format.extId,
      formatId: format.id,
      resolverName: format.name
    }
    try {
      writeFileSync(join(dir, `${key}.json`), JSON.stringify(savedMeta), 'utf8')
    } catch {
      // 旁路元数据写不进去不影响曲目本身，下次缓存未命中会重新解析
    }

    return {
      decodedPath: finalPath,
      outputExt: extension,
      kind: kindOfOutput(extension),
      meta,
      extId: format.extId,
      formatId: format.id,
      resolverId: `${format.extId}/${format.id}`,
      resolverName: format.name
    }
  } catch (err) {
    if (outFd >= 0) {
      try {
        closeSync(outFd)
      } catch {
        // 忽略关闭失败
      }
    }
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        // 忽略关闭失败
      }
    }
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      // 临时文件清不掉时不覆盖原始错误
    }
    throw new Error(`${format.name} 解析失败：${(err as Error).message}`)
  }
}

/** 按注册表自动匹配并解析；没有匹配的解析器返回 null */
export function resolveFileAuto(filePath: string): ResolvedOutput | null {
  const format = formatRegistry.match(filePath)
  if (!format) return null
  return resolveFileWithFormat(filePath, format)
}

/** 删除某个扩展的解码缓存（升级、卸载扩展时调用） */
export function clearDecodedForExtension(extId: string): void {
  if (!decodedRoot) return
  try {
    rmSync(join(decodedRoot, safeExtDir(extId)), { recursive: true, force: true })
  } catch {
    // 缓存目录被占用时留给下次清理
  }
}

/** 清空全部解码缓存（清空曲库索引时调用） */
export function clearAllDecoded(): void {
  if (!decodedRoot) return
  try {
    rmSync(decodedRoot, { recursive: true, force: true })
    mkdirSync(decodedRoot, { recursive: true })
  } catch {
    // 同上
  }
}