import { hostMatches } from '@shared/extension-manifest'

/** 扩展网络请求的文本响应上限：音源 API 返回 JSON 足够用，防止一次拉爆内存 */
export const MAX_TEXT_RESPONSE = 2 * 1024 * 1024
/** 扩展网络请求的文本超时（毫秒）；网络慢时宁可报错也不让界面无限转圈 */
export const TEXT_TIMEOUT_MS = 8000

const MAX_HEADERS = 24
const MAX_HEADER_VALUE = 1024
const FORBIDDEN_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'keep-alive',
  'cookie'
])
const HEADER_NAMEPATTERN = /^[a-z0-9-]{1,64}$/i
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

export type HttpMethod = 'GET' | 'POST'

export interface ExtensionHttpRequest {
  url: string
  method?: HttpMethod
  headers?: Record<string, string>
  body?: string
}

export interface HttpTextResponse {
  status: number
  text: string
  headers: Record<string, string>
}

/** 结构化的流响应读取器，避免依赖主进程 tsconfig 是否包含 DOM 的 ReadableStream 类型 */
export interface StreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>
  cancel(): Promise<void>
  releaseLock(): void
}

export interface HttpStreamResponse {
  status: number
  finalUrl: string
  headers: Record<string, string>
  reader: StreamReader
}

/**
 * 校验扩展给出的 URL：只允许 https，不允许带用户名/密码，主机必须命中清单。
 * 返回解析后的 URL，调用方后续用它发起 fetch。
 */
export function assertAllowedUrl(raw: unknown, hosts: string[]): URL {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('网络请求缺少 URL')
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error('网络请求的 URL 格式不正确')
  }
  if (url.protocol !== 'https:') throw new Error('扩展网络请求只允许 https:// 地址')
  if (url.username || url.password) throw new Error('扩展网络请求的 URL 不能包含账号密码')
  if (!hostMatches(url.hostname, hosts)) {
    throw new Error(`域名 ${url.hostname} 不在扩展清单的 networkHosts 允许清单内`)
  }
  return url
}

/** 过滤请求头：只保留普通自定义头，禁止 Host/Connection/Content-Length/Cookie 等宿主级头 */
export function sanitizeHeaders(raw: unknown): Record<string, string> {
  if (raw === null || raw === undefined) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('网络请求的 headers 必须是映射')
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_HEADERS) throw new Error(`网络请求的 headers 不能超过 ${MAX_HEADERS} 项`)
  const out: Record<string, string> = {}
  for (const [name, value] of entries) {
    if (!HEADER_NAMEPATTERN.test(name)) throw new Error(`请求头名称不合法：${name}`)
    const key = name.toLowerCase()
    if (FORBIDDEN_HEADERS.has(key)) throw new Error(`请求头 ${name} 由宿主管理，扩展不能覆盖`)
    if (typeof value !== 'string' && typeof value !== 'number') throw new Error(`请求头 ${name} 的值必须是字符串`)
    const text = String(value)
    if (text.length > MAX_HEADER_VALUE || /[\r\n]/.test(text)) throw new Error(`请求头 ${name} 的值不合法`)
    out[key] = text
  }
  return out
}

function collectHeaders(headers: { forEach(cb: (value: string, key: string) => void): void }): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

/**
 * 按字节上限读取响应正文。
 * 不能直接用 `response.text()` 再检查长度：那会把整个响应先读进内存，
 * 恶意或异常的大响应（尤其是 chunked、没有 Content-Length 的）会绕过 2 MB 上限。
 * 这里逐块累计，超限立即 cancel 掉流并报错；错误响应的小段诊断也走同一函数。
 */
async function readResponseTextLimited(response: FetchResponse, maxBytes: number, tooLargeMessage: string): Promise<string> {
  const body = response.body as unknown as { getReader?: () => StreamReader } | null
  if (!body || typeof body.getReader !== 'function') {
    // 极少数环境拿不到流，只能退回整段读取，但读取后仍按真实字节数校验
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(tooLargeMessage)
    return text
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      const data = chunk.value
      if (!data || data.byteLength === 0) continue
      total += data.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(tooLargeMessage)
      }
      // 复制一份：部分流的 chunk 可能复用同一块底层 buffer
      chunks.push(new Uint8Array(data))
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // 流已取消/结束，释放锁失败可以忽略
    }
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

type FetchResponse = Awaited<ReturnType<typeof fetch>>

/**
 * 带白名单校验的跳转跟随：每一跳都重新校验 https + networkHosts，
 * 不允许公开域名 302 到内网地址；最多 3 次跳转，超限直接报错。
 */
async function fetchWithRedirects(
  rawUrl: string,
  opts: {
    method: HttpMethod
    headers: Record<string, string>
    body?: string
    hosts: string[]
    signal?: AbortSignal
  }
): Promise<{ response: FetchResponse; finalUrl: string }> {
  let current = assertAllowedUrl(rawUrl, opts.hosts)
  let method: HttpMethod = opts.method
  let body = opts.body
  // 复制一份请求头，重定向过程中按跳调整（跨主机去认证头、POST 变 GET 去 Content-Type）
  const headers: Record<string, string> = { ...opts.headers }
  for (let hop = 0; hop <= 3; hop++) {
    const response = await fetch(current, {
      method,
      headers,
      body: method === 'GET' ? undefined : body,
      redirect: 'manual',
      signal: opts.signal
    })
    if (!REDIRECT_STATUS.has(response.status)) return { response, finalUrl: current.toString() }
    let next: URL
    try {
      const location = response.headers.get('location')
      if (!location) throw new Error('远端返回了缺少 Location 的重定向')
      next = assertAllowedUrl(new URL(location, current).toString(), opts.hosts)
    } finally {
      // 无论这一跳是否合法都先释放响应体：被白名单拦下的跳转如果不取消，连接会一直挂到垃圾回收
      await response.body?.cancel().catch(() => undefined)
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'
      body = undefined
      // 已经没有请求体，不再携带上一跳的 Content-Type
      delete headers['content-type']
    }
    if (next.origin !== current.origin) {
      // 跨源（主机或端口变化）重定向不转发 Authorization：即使目标也在白名单里，也不该拿到原站点的凭据
      delete headers.authorization
    }
    current = next
  }
  throw new Error('网络请求重定向次数超过上限（3 次）')
}

function normalizeRequest(raw: unknown): ExtensionHttpRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('request 必须是映射')
  const req = raw as Record<string, unknown>
  const method = String(req.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'POST') throw new Error('扩展网络请求只支持 GET 与 POST')
  if (typeof req.url !== 'string') throw new Error('网络请求缺少 url')
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string') {
    throw new Error('网络请求的 body 必须是字符串（JSON 请先用 lyra.json.stringify）')
  }
  const body = typeof req.body === 'string' ? req.body : undefined
  if (body && Buffer.byteLength(body, 'utf8') > 64 * 1024) throw new Error('网络请求的 body 不能超过 64 KB')
  if (body && method === 'GET') throw new Error('GET 请求不能携带 body')
  return { url: req.url, method, headers: sanitizeHeaders(req.headers), body }
}

/**
 * 执行一次文本网络请求，返回状态码与正文；响应体超过 2 MB 直接中断。
 * 可选 signal 用于让上层（例如音源下载的地址解析阶段）在用户取消时立即中止请求；
 * 超时由内部计时器单独负责，两种中止在 catch 里按是否超时给出不同文案。
 */
export async function requestText(
  rawRequest: unknown,
  hosts: string[],
  signal?: AbortSignal
): Promise<HttpTextResponse> {
  const req = normalizeRequest(rawRequest)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, TEXT_TIMEOUT_MS)
  const abortFromCaller = (): void => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', abortFromCaller, { once: true })
  }
  try {
    const { response } = await fetchWithRedirects(req.url, {
      method: req.method ?? 'GET',
      headers: req.headers ?? {},
      body: req.body,
      hosts,
      signal: controller.signal
    })
    if (response.status < 200 || response.status >= 300) {
      // 只读最多 4 KB 的诊断片段，不能为了取前 160 个字把整个错误响应当下来
      const snippet = await readResponseTextLimited(response, 4096, '错误响应过大')
        .then((t) => t.slice(0, 160))
        .catch(() => '')
      throw new Error(`网络请求失败（HTTP ${response.status}${snippet ? `：${snippet}` : ''}）`)
    }
    const declared = Number(response.headers.get('content-length') || 0)
    if (declared > MAX_TEXT_RESPONSE) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error('远端响应过大，超过 2 MB 上限')
    }
    const text = await readResponseTextLimited(response, MAX_TEXT_RESPONSE, '远端响应过大，超过 2 MB 上限')
    return { status: response.status, text, headers: collectHeaders(response.headers) }
  } catch (err) {
    if (controller.signal.aborted) {
      if (timedOut) throw new Error('网络请求超时（8 秒）')
      throw new Error('网络请求已取消')
    }
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

/**
 * 打开一个下载流：只支持 GET，重定向同样逐跳校验；调用方负责读取 body 并在结束时 releaseLock。
 * signal 由下载任务提供，用户点取消时 AbortController.abort() 会中断网络读取。
 */
export async function openDownloadStream(
  rawUrl: string,
  opts: { headers?: Record<string, string>; hosts: string[]; signal?: AbortSignal }
): Promise<HttpStreamResponse> {
  const headers = sanitizeHeaders(opts.headers ?? {})
  const { response, finalUrl } = await fetchWithRedirects(rawUrl, {
    method: 'GET',
    headers,
    hosts: opts.hosts,
    signal: opts.signal
  })
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`下载请求失败（HTTP ${response.status}）`)
  }
  const body = response.body as unknown as { getReader?: () => StreamReader } | null
  if (!body || typeof body.getReader !== 'function') {
    throw new Error('远端没有返回可读取的响应体')
  }
  return {
    status: response.status,
    finalUrl,
    headers: collectHeaders(response.headers),
    reader: body.getReader()
  }
}