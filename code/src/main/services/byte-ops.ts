import { createDecipheriv } from 'node:crypto'

/*
 * 扩展脚本的字节工具箱（`lyra.bytes.*`）。
 *
 * Lys 只有字符串/数字/列表/映射，没有 Buffer，也没有位运算。为了让「解析一个加密
 * 容器」这种真实需求写得出来，宿主把字节操作做成原生函数：二进制一律用
 * 「字节串」表示——每个字符的码位就是 0..255 的一个字节（latin1 语义）。
 *
 * 边界：
 * - 单次操作最多处理 64 MB，避免脚本一次把主进程内存翻倍；
 * - 列表转换最多 100 万元素，防止脚本把字节串展开成巨型列表；
 * - 所有函数都是纯函数，不碰文件系统、不碰网络；
 * - ExtensionScript 另外按「单次调用」累计字节预算，防止脚本在循环里反复调用。
 */

/** 单次字节操作允许的最大输入长度（64 MB） */
export const MAX_OP_BYTES = 64 * 1024 * 1024
/** 字节串 ↔ 数字列表转换的元素上限 */
export const MAX_BYTE_LIST = 1_000_000

function asByteString(value: unknown, label: string): Buffer {
  if (typeof value !== 'string') throw new Error(`${label} 需要字节串（字符串）`)
  const buf = Buffer.from(value, 'latin1')
  if (buf.length > MAX_OP_BYTES) throw new Error(`${label} 超过单次操作上限（64 MB）`)
  return buf
}

function asKey(value: unknown, label: string): Buffer {
  const key = asByteString(value, label)
  if (!key.length) throw new Error(`${label} 不能为空`)
  return key
}

/** 读单个字节：返回 0..255 的数字 */
export function byteAt(data: unknown, index: unknown): number {
  if (typeof data !== 'string') throw new Error('bytes.byte 的第一个参数需要字节串')
  if (typeof index !== 'number' || !Number.isInteger(index)) throw new Error('bytes.byte 的下标必须是整数')
  if (index < 0 || index >= data.length) throw new Error(`bytes.byte 下标 ${index} 越界（长度 ${data.length}）`)
  return data.charCodeAt(index) & 0xff
}

/** 数字 0..255 → 单字节字符串 */
export function byteChar(code: unknown): string {
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > 255) {
    throw new Error('bytes.char 需要 0..255 的整数')
  }
  return String.fromCharCode(code)
}

/** 数字列表 → 字节串（每项夹到 0..255 的整数） */
export function bytesFromList(list: unknown): string {
  if (!Array.isArray(list)) throw new Error('bytes.fromList 需要数字列表')
  if (list.length > MAX_BYTE_LIST) throw new Error(`bytes.fromList 列表过长（上限 ${MAX_BYTE_LIST} 项）`)
  const buf = Buffer.allocUnsafe(list.length)
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    if (typeof item !== 'number' || !Number.isFinite(item)) throw new Error('bytes.fromList 的列表里只能放数字')
    buf[i] = item & 0xff
  }
  return buf.toString('latin1')
}

/** 字节串 → 数字列表 */
export function bytesToList(data: unknown): number[] {
  const buf = asByteString(data, 'bytes.toList')
  if (buf.length > MAX_BYTE_LIST) throw new Error(`bytes.toList 字节串过长（上限 ${MAX_BYTE_LIST} 字节）`)
  const out: number[] = new Array(buf.length)
  for (let i = 0; i < buf.length; i += 1) out[i] = buf[i]
  return out
}

/** 字节切片：遵循 Python 风格，start/end 越界会被夹到 [0, len] */
export function bytesSlice(data: unknown, start: unknown, end: unknown): string {
  const buf = asByteString(data, 'bytes.slice')
  if (typeof start !== 'number' || !Number.isInteger(start)) throw new Error('bytes.slice 的起点必须是整数')
  if (typeof end !== 'number' || !Number.isInteger(end)) throw new Error('bytes.slice 的终点必须是整数')
  const from = Math.min(buf.length, Math.max(0, start))
  const to = Math.min(buf.length, Math.max(from, end))
  return buf.subarray(from, to).toString('latin1')
}

/** UTF-8 解码为普通文本（非法序列按替换字符处理，不抛错） */
export function utf8Decode(data: unknown): string {
  const buf = asByteString(data, 'bytes.utf8Decode')
  return buf.toString('utf8')
}

/** 普通文本按 UTF-8 编码为字节串 */
export function utf8Encode(text: unknown): string {
  if (typeof text !== 'string') throw new Error('bytes.utf8Encode 需要字符串')
  const buf = Buffer.from(text, 'utf8')
  if (buf.length > MAX_OP_BYTES) throw new Error('bytes.utf8Encode 文本超过单次操作上限（64 MB）')
  return buf.toString('latin1')
}

/** Base64 文本（可带空白）→ 字节串；非法字符会被忽略，与常见实现一致 */
export function base64Decode(text: unknown): string {
  if (typeof text !== 'string') throw new Error('bytes.base64Decode 需要字符串')
  const compact = text.replace(/\s+/g, '')
  if (compact.length > MAX_OP_BYTES * 2) throw new Error('bytes.base64Decode 输入过长')
  return Buffer.from(compact, 'base64').toString('latin1')
}

/** 字节串 → Base64 文本 */
export function base64Encode(data: unknown): string {
  return asByteString(data, 'bytes.base64Encode').toString('base64')
}

/** 字节串 → 小写十六进制文本 */
export function hexEncode(data: unknown): string {
  return asByteString(data, 'bytes.hexEncode').toString('hex')
}

/** 十六进制文本 → 字节串（空白会被忽略） */
export function hexDecode(text: unknown): string {
  if (typeof text !== 'string') throw new Error('bytes.hexDecode 需要字符串')
  const compact = text.replace(/\s+/g, '')
  if (!/^[0-9a-fA-F]*$/.test(compact) || compact.length % 2 !== 0) throw new Error('bytes.hexDecode 需要偶数长度的十六进制文本')
  if (compact.length > MAX_OP_BYTES * 2) throw new Error('bytes.hexDecode 输入过长')
  return Buffer.from(compact, 'hex').toString('latin1')
}

/** 循环密钥 XOR：data[i] ^= key[i % key.length] */
export function xorRepeat(data: unknown, key: unknown): string {
  const buf = asByteString(data, 'bytes.xor')
  const k = asKey(key, 'bytes.xor 的密钥')
  const out = Buffer.allocUnsafe(buf.length)
  for (let i = 0; i < buf.length; i += 1) out[i] = buf[i] ^ k[i % k.length]
  return out.toString('latin1')
}

/**
 * 标准 RC4 流加密（PRGA XOR），用于需要 RC4 密钥流的容器。
 * 每次调用都从密钥重新建表；分多次调用不会延续上一次的密钥流状态。
 */
export function rc4(data: unknown, key: unknown): string {
  const buf = asByteString(data, 'bytes.rc4')
  const k = asKey(key, 'bytes.rc4 的密钥')
  const box = new Uint8Array(256)
  for (let i = 0; i < 256; i += 1) box[i] = i
  let j = 0
  for (let i = 0; i < 256; i += 1) {
    j = (j + box[i] + k[i % k.length]) & 0xff
    const tmp = box[i]
    box[i] = box[j]
    box[j] = tmp
  }
  const out = Buffer.allocUnsafe(buf.length)
  let a = 0
  let b = 0
  for (let i = 0; i < buf.length; i += 1) {
    a = (a + 1) & 0xff
    b = (b + box[a]) & 0xff
    const tmp = box[a]
    box[a] = box[b]
    box[b] = tmp
    out[i] = buf[i] ^ box[(box[a] + box[b]) & 0xff]
  }
  return out.toString('latin1')
}

/**
 * AES-ECB 解密。密钥长度只能是 16 / 24 / 32 字节；数据长度必须是 16 的倍数。
 * `unpad` 为 true 时按 PKCS#7 去掉填充，否则原样返回所有块。
 */
export function aesEcbDecrypt(data: unknown, key: unknown, unpad: unknown): string {
  const buf = asByteString(data, 'bytes.aesEcbDecrypt')
  const k = asKey(key, 'bytes.aesEcbDecrypt 的密钥')
  if (![16, 24, 32].includes(k.length)) throw new Error('bytes.aesEcbDecrypt 的密钥必须 16、24 或 32 字节')
  if (buf.length === 0 || buf.length % 16 !== 0) throw new Error('bytes.aesEcbDecrypt 的数据长度必须是 16 的倍数')
  try {
    const decipher = createDecipheriv(`aes-${k.length * 8}-ecb`, k, null)
    decipher.setAutoPadding(unpad === true)
    return Buffer.concat([decipher.update(buf), decipher.final()]).toString('latin1')
  } catch (err) {
    throw new Error(`AES-ECB 解密失败：${(err as Error).message}`)
  }
}

