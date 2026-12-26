import { isScriptFunction, type LysCallable, type LysValue } from '@shared/lys'
import { MEDIA_EXTENSIONS } from '@shared/constants'
import type { ExtensionSourceInfo, SourceTrackResult } from '@shared/types'
import {
  assertAllowedUrl,
  requestText,
  sanitizeHeaders,
  type ExtensionHttpRequest
} from './extension-http'

const MAX_SOURCES_PER_EXTENSION = 8
const MAX_RESULTS = 50
const MAX_KEYWORD_LENGTH = 200
const MAX_EXTRA_BYTES = 8 * 1024
const MAX_FILENAME_LENGTH = 160
const REQUEST_PARSE_ROUNDS = 3

/** 一个扩展注册的音源提供者；脚本函数保留在注册项里，宿主只通过回调调用它们 */
export interface SourceRegistration {
  extId: string
  id: string
  name: string
  description: string
  /** 清单声明的白名单；每次网络请求与重定向都要按它校验 */
  networkHosts: string[]
  /** 权限是运行时可变的（用户可停用 network 权限），所以用函数实时判断 */
  canNetwork: () => boolean
  invokeSearch: (query: Record<string, unknown>) => unknown
  invokeResolve: (item: Record<string, unknown>) => unknown
  invokeCallable: (fn: LysCallable, arg: unknown) => unknown
}

export interface ResolvedSourceDownload {
  providerKey: string
  providerName: string
  url: string
  headers: Record<string, string>
  ext: string
  filename: string
  /** 下载流每一跳都要复用同一份白名单 */
  networkHosts: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return String(value).trim().slice(0, max)
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function normalizeExt(raw: unknown): string {
  const ext = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '')
  return MEDIA_EXTENSIONS.includes(ext) ? ext : ''
}

function extFromUrl(url: URL): string {
  const file = url.pathname.split('/').pop() ?? ''
  const dot = file.lastIndexOf('.')
  if (dot < 0) return ''
  return normalizeExt(file.slice(dot + 1))
}

/** extra 只保留纯 JSON 数据，并限制在 8 KB 内；超限/循环引用直接丢弃而不是报错 */
function normalizeExtra(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined
  try {
    const text = JSON.stringify(raw)
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_EXTRA_BYTES) return undefined
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * 把脚本返回的一条候选归一化成界面与下载器都能信的 SourceTrackResult。
 * 字段缺失时给空串/0，不合法项（没有标题）直接返回 null 被过滤掉；
 * extra 大小受限，防止脚本塞一个 100MB 对象随 IPC 传来传去。
 */
export function normalizeSourceItem(raw: unknown, fallbackUid: string): SourceTrackResult | null {
  if (!isRecord(raw)) return null
  const title = textOf(raw.title ?? raw.name, 300)
  if (!title) return null
  const uid = textOf(raw.uid ?? raw.id, 200) || fallbackUid
  const durationMs = Math.min(24 * 60 * 60 * 1000, Math.max(0, Math.round(numberOf(raw.durationMs ?? raw.duration))))
  const sizeBytes = Math.min(4 * 1024 * 1024 * 1024, Math.max(0, Math.round(numberOf(raw.sizeBytes ?? raw.size))))
  const item: SourceTrackResult = {
    uid,
    title,
    artist: textOf(raw.artist, 300),
    album: textOf(raw.album, 300),
    durationMs,
    ext: normalizeExt(raw.ext ?? raw.extension),
    quality: textOf(raw.quality, 48),
    sizeBytes
  }
  const extra = normalizeExtra(raw.extra)
  if (extra !== undefined) item.extra = extra
  return item
}

/**
 * 全局音源提供者注册表。
 *
 * 为什么不给 Lys 直接发网络请求：解释器是同步的，而网络是异步的；让脚本拿一个
 * 同步 HTTP 会在主进程里阻塞事件循环。这里采用两阶段描述符：
 *
 *   search(query) → { items: [...] }
 *                 或 { request: { url, method, headers, body }, parse: fn }
 *
 * 宿主执行 requestText（校验 https + networkHosts + 超时 + 大小上限），再把
 * { status, text, headers } 交给 parse；parse 返回列表或再返回一轮描述符（最多 3 轮），
 * 最后归一化成 items。resolve(item) 同理，返回 { url, headers?, filename? } 或描述符。
 *
 * 这层设计让「音源」扩展只能访问清单里声明的域名，也不能把任意文件写到哪里去。
 */
export class SourceRegistry {
  private readonly byKey = new Map<string, SourceRegistration>()

  clear(): void {
    this.byKey.clear()
  }

  register(reg: SourceRegistration): void {
    if (this.byKey.has(`${reg.extId}/${reg.id}`)) throw new Error(`音源 ${reg.id} 已经注册过了`)
    const count = [...this.byKey.values()].filter((item) => item.extId === reg.extId).length
    if (count >= MAX_SOURCES_PER_EXTENSION) throw new Error(`每个扩展最多注册 ${MAX_SOURCES_PER_EXTENSION} 个音源提供者`)
    this.byKey.set(`${reg.extId}/${reg.id}`, reg)
  }

  unregisterExtension(extId: string): void {
    for (const [key, reg] of this.byKey) {
      if (reg.extId === extId) this.byKey.delete(key)
    }
  }

  summaries(): ExtensionSourceInfo[] {
    return [...this.byKey.values()].map((reg) => ({
      extId: reg.extId,
      id: reg.id,
      key: `${reg.extId}/${reg.id}`,
      name: reg.name,
      description: reg.description,
      network: reg.networkHosts.length > 0
    }))
  }

  summariesFor(extId: string): ExtensionSourceInfo[] {
    return this.summaries().filter((item) => item.extId === extId)
  }

  find(providerKey: string): SourceRegistration {
    const reg = this.byKey.get(providerKey)
    if (!reg) throw new Error('音源提供者不存在或对应扩展已停用')
    return reg
  }

  /**
   * 执行一轮 request→parse；不是描述符时原样返回。
   * signal 一路传给 requestText，用户取消下载或下载总超时时能立刻打断正在等待的 HTTP。
   */
  private async runDescriptorChain(
    reg: SourceRegistration,
    initial: unknown,
    signal?: AbortSignal
  ): Promise<unknown> {
    let value = initial
    for (let round = 0; round < REQUEST_PARSE_ROUNDS; round += 1) {
      if (!isRecord(value) || !('request' in value) || !('parse' in value)) return value
      const parse = value.parse
      if (!isScriptFunction(parse as LysValue)) {
        throw new Error('音源返回的 request 描述符缺少 parse 函数')
      }
      if (!reg.canNetwork()) throw new Error('缺少权限 network（发起网络请求需要它）')
      const req = isRecord(value.request) ? value.request : {}
      const response = await requestText(req as unknown as ExtensionHttpRequest, reg.networkHosts, signal)
      value = reg.invokeCallable(parse as LysCallable, {
        status: response.status,
        text: response.text,
        headers: response.headers
      })
    }
    throw new Error(`音源的 request/parse 链路过长（最多 ${REQUEST_PARSE_ROUNDS} 轮）`)
  }

  async search(
    providerKey: string,
    keyword: string,
    offset = 0,
    limit = 20,
    signal?: AbortSignal
  ): Promise<SourceTrackResult[]> {
    const reg = this.find(providerKey)
    const text = String(keyword ?? '').trim()
    if (!text) throw new Error('请输入搜索关键词')
    if (text.length > MAX_KEYWORD_LENGTH) throw new Error(`搜索关键词不能超过 ${MAX_KEYWORD_LENGTH} 个字符`)
    const safeOffset = Math.min(500, Math.max(0, Math.floor(Number(offset) || 0)))
    const safeLimit = Math.min(MAX_RESULTS, Math.max(1, Math.floor(Number(limit) || 20)))

    const initial = reg.invokeSearch({
      keyword: text,
      encodedKeyword: encodeURIComponent(text),
      offset: safeOffset,
      limit: safeLimit
    })
    const resolved = await this.runDescriptorChain(reg, initial, signal)
    const rawItems = Array.isArray(resolved)
      ? resolved
      : isRecord(resolved) && Array.isArray(resolved.items)
        ? resolved.items
        : null
    if (!rawItems) throw new Error('音源 search 必须返回列表，或 { items: [...] }，或 { request, parse }')

    const items: SourceTrackResult[] = []
    for (let i = 0; i < rawItems.length && items.length < safeLimit; i += 1) {
      const normalized = normalizeSourceItem(rawItems[i], `item-${safeOffset + i + 1}`)
      if (normalized) items.push(normalized)
    }
    return items
  }

  /** 把界面传回的候选交给扩展解析出最终下载地址与请求头，并做白名单校验 */
  async resolveDownload(
    providerKey: string,
    rawItem: unknown,
    signal?: AbortSignal
  ): Promise<ResolvedSourceDownload> {
    const reg = this.find(providerKey)
    const item = normalizeSourceItem(rawItem, '')
    if (!item || !item.uid) throw new Error('下载项缺少标题或 uid')
    if (!reg.canNetwork()) throw new Error('缺少权限 network（解析下载地址需要它）')

    const initial = reg.invokeResolve({
      uid: item.uid,
      title: item.title,
      artist: item.artist,
      album: item.album,
      durationMs: item.durationMs,
      ext: item.ext,
      quality: item.quality,
      sizeBytes: item.sizeBytes,
      extra: item.extra ?? null
    })
    const resolved = await this.runDescriptorChain(reg, initial, signal)
    let urlText = ''
    let headers: Record<string, string> = {}
    let filename = ''
    let ext = item.ext
    if (typeof resolved === 'string') {
      urlText = resolved
    } else if (isRecord(resolved)) {
      urlText = textOf(resolved.url, 2048)
      headers = sanitizeHeaders(resolved.headers)
      filename = textOf(resolved.filename, MAX_FILENAME_LENGTH)
      ext = normalizeExt(resolved.ext ?? resolved.extension) || ext
    }
    if (!urlText) throw new Error('音源 resolve 没有返回下载地址')
    const url = assertAllowedUrl(urlText, reg.networkHosts)
    const finalExt = ext || extFromUrl(url)
    return {
      providerKey,
      providerName: reg.name,
      url: url.toString(),
      headers,
      ext: finalExt,
      filename,
      networkHosts: reg.networkHosts
    }
  }
}

export const sourceRegistry = new SourceRegistry()