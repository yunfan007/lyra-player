import { ENCRYPTED_EXTENSIONS } from '@shared/constants'
import { extname } from '@shared/media'

export interface EncryptedVerdict {
  encrypted: boolean
  detail: string
}

/**
 * 加密 / 受保护容器的识别。
 * 只做识别与拒绝，不做任何解密：Lyra 不实现、也不引导用户绕过加密。
 */
const MAGIC_SIGNATURES: { magic: Buffer; label: string }[] = [
  { magic: Buffer.from('CTENFDAM', 'ascii'), label: 'NCM 容器（CTENFDAM）' },
  { magic: Buffer.from('QTag', 'ascii'), label: 'QMC 容器（QTag）' }
]

/** 仅凭扩展名判断，O(1)，用于遍历时的第一道过滤。 */
export function isEncryptedExtension(filePath: string): boolean {
  return ENCRYPTED_EXTENSIONS.includes(extname(filePath))
}

export function detectEncryptedByMagic(head: Buffer): EncryptedVerdict {
  for (const sig of MAGIC_SIGNATURES) {
    if (head.length >= sig.magic.length && head.subarray(0, sig.magic.length).equals(sig.magic)) {
      return { encrypted: true, detail: sig.label }
    }
  }
  return { encrypted: false, detail: '' }
}

/** 已知未加密的音视频文件头，用来区分「加密/未知容器」与「只是损坏」 */
export function hasKnownMediaMagic(buf: Buffer): boolean {
  if (buf.length < 12) return false
  const ascii = buf.subarray(0, 12).toString('ascii')
  if (ascii.startsWith('ID3')) return true
  if (ascii.startsWith('fLaC')) return true
  if (ascii.startsWith('OggS')) return true
  if (ascii.startsWith('RIFF')) return true
  if (ascii.startsWith('FORM')) return true
  if (ascii.startsWith('FLAC')) return true
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return true
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true
  // MPEG 帧同步 / ADTS
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true
  return false
}
