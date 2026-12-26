import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 每个扩展最多保存的键数量，防止脚本在循环里无限写盘 */
const MAX_KEYS = 64
/** 单个键值序列化后的字节上限 */
const MAX_VALUE_BYTES = 64 * 1024
/** 单个扩展全部键值序列化后的总字节上限 */
const MAX_TOTAL_BYTES = 256 * 1024
/** 键名限制为安全字符，同时避免 __proto__ 之类的原型污染键 */
const KEY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/**
 * 扩展私有键值存储（lyra.storage.*）。
 *
 * - 每个扩展一个 JSON 文件，位于 `<userData>/extensions/.storage/<extId>.json`；
 * - 写入是同步的：Lys 没有 Promise，脚本调用 set 返回时数据必须已经落盘；
 * - 采用「写临时文件 + rename」原子替换，避免异常退出时留下半个 JSON；
 * - 所有值限制为 JSON 可序列化数据，单键 64 KB、总计 256 KB，超出直接报错，
 *   不会静默截断，也不会让一个扩展把磁盘写满。
 */
export class ExtensionStorage {
  private dir = ''
  private cache = new Map<string, Record<string, unknown>>()

  /** 在扩展系统初始化时调用，确保目录存在；失败时抛出由上层记录 */
  configure(dir: string): void {
    this.dir = dir
    mkdirSync(dir, { recursive: true })
    this.cache.clear()
  }

  private fileFor(extId: string): string {
    const safe = extId.replace(/[^a-z0-9._-]/gi, '_')
    return join(this.dir, `${safe}.json`)
  }

  private load(extId: string): Record<string, unknown> {
    const cached = this.cache.get(extId)
    if (cached) return cached
    let data: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    const file = this.fileFor(extId)
    if (existsSync(file)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const plain: Record<string, unknown> = Object.create(null) as Record<string, unknown>
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (KEY_PATTERN.test(key)) plain[key] = value
          }
          data = plain
        }
      } catch {
        // 文件损坏时当作空存储，下一次 set 会覆盖重写；不让扩展因旧数据卡死
        data = Object.create(null) as Record<string, unknown>
      }
    }
    this.cache.set(extId, data)
    return data
  }

  private persist(extId: string, data: Record<string, unknown>): void {
    if (!this.dir) throw new Error('扩展存储目录尚未初始化')
    // 运行期间目录可能被用户或清理工具删掉；每次写盘前补齐，避免因目录缺失导致扩展写入失败
    mkdirSync(this.dir, { recursive: true })
    const file = this.fileFor(extId)
    const tmp = `${file}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(data), 'utf8')
      renameSync(tmp, file)
    } catch (err) {
      // 写入或重命名失败时别把半截临时文件留在磁盘上
      rmSync(tmp, { force: true })
      throw err
    }
  }

  private checkKey(raw: unknown): string {
    if (typeof raw !== 'string' || !KEY_PATTERN.test(raw)) {
      throw new Error('lyra.storage 的键只能由 1-64 位字母、数字、点、下划线、连字符组成')
    }
    return raw
  }

  get(extId: string, rawKey: unknown): unknown {
    const key = this.checkKey(rawKey)
    const data = this.load(extId)
    return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined
  }

  set(extId: string, rawKey: unknown, value: unknown): void {
    const key = this.checkKey(rawKey)
    let text: string
    try {
      text = JSON.stringify(value ?? null)
    } catch {
      throw new Error('lyra.storage 只能保存可 JSON 序列化的数据')
    }
    if (typeof text !== 'string') throw new Error('lyra.storage 只能保存可 JSON 序列化的数据')
    if (Buffer.byteLength(text, 'utf8') > MAX_VALUE_BYTES) {
      throw new Error(`lyra.storage 单个键值不能超过 ${MAX_VALUE_BYTES / 1024} KB`)
    }
    const data = this.load(extId)
    if (!Object.prototype.hasOwnProperty.call(data, key) && Object.keys(data).length >= MAX_KEYS) {
      throw new Error(`lyra.storage 每个扩展最多保存 ${MAX_KEYS} 个键`)
    }
    const next = { ...data, [key]: JSON.parse(text) as unknown }
    const total = Buffer.byteLength(JSON.stringify(next), 'utf8')
    if (total > MAX_TOTAL_BYTES) {
      throw new Error(`lyra.storage 单个扩展的存储总量不能超过 ${MAX_TOTAL_BYTES / 1024} KB`)
    }
    // 先落盘再更新内存缓存：写盘失败时不会留下“读得到、其实没保存”的假数据
    this.persist(extId, next)
    this.cache.set(extId, next)
  }

  remove(extId: string, rawKey: unknown): boolean {
    const key = this.checkKey(rawKey)
    const data = this.load(extId)
    if (!Object.prototype.hasOwnProperty.call(data, key)) return false
    const next = { ...data }
    delete next[key]
    this.persist(extId, next)
    this.cache.set(extId, next)
    return true
  }

  keys(extId: string): string[] {
    return Object.keys(this.load(extId)).sort()
  }

  /** 卸载扩展时清理它的私有数据；用户显式卸载就不留残留 */
  clearExtension(extId: string): void {
    this.cache.delete(extId)
    const file = this.fileFor(extId)
    if (existsSync(file)) {
      try {
        writeFileSync(file, '{}', 'utf8')
      } catch {
        // 清理失败不影响卸载主流程
      }
    }
  }
}

export const extensionStorage = new ExtensionStorage()