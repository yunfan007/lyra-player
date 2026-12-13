import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { AudioHardwareInfo } from '@shared/types'

/**
 * C++ 原生嗅探器的加载层。
 *
 * 原生模块只负责“读 512 字节 + 认容器头”，不碰曲库、不碰 UI。加载不到时
 * （开发环境还没 build:native、第三方架构、权限被拦）返回 null，调用方
 * 自动回退到 encrypted.ts 里的 TypeScript 实现，扫描不会因此停下。
 */
export interface NativeSniffResult {
  code: -1 | 0 | 1 | 2
  detail: string
}

interface NativeBinding {
  sniff(path: string): NativeSniffResult
  /** 旧版/非 Windows 构建可能没有这个导出，调用方按可选处理。 */
  audioInfo?(): unknown
}

const nativeRequire = createRequire(__filename)
const candidates = [
  typeof process.resourcesPath === 'string'
    ? join(process.resourcesPath, 'native', 'lyra_sniff.node')
    : '',
  // 开发环境：out/main -> 项目根 -> native/build/Release
  join(__dirname, '..', '..', 'native', 'build', 'Release', 'lyra_sniff.node')
].filter(Boolean)

let loaded: NativeBinding | null | undefined

function load(): NativeBinding | null {
  if (loaded !== undefined) return loaded
  loaded = null
  for (const candidate of candidates) {
    try {
      const mod = nativeRequire(candidate) as Partial<NativeBinding>
      if (typeof mod.sniff === 'function') {
        loaded = mod as NativeBinding
        break
      }
    } catch {
      // 换下一个候选路径；全部失败就交给 TS 兜底
    }
  }
  return loaded
}

/** 原生模块是否真的可用（给诊断 / TestMode 用，不影响正常扫描） */
export function hasNativeSniff(): boolean {
  return load() !== null
}

/**
 * 读文件头并返回判定：
 * code -1 不可读、0 未知、1 加密容器、2 已知媒体容器。
 * 原生模块不存在或抛错时返回 null，让调用方走回退实现。
 */
export function sniffFileNative(filePath: string): NativeSniffResult | null {
  const binding = load()
  if (!binding) return null
  try {
    const result = binding.sniff(filePath)
    if (!result || typeof result.code !== 'number') return null
    if (result.code !== -1 && result.code !== 0 && result.code !== 1 && result.code !== 2) return null
    return { code: result.code, detail: typeof result.detail === 'string' ? result.detail : '' }
  } catch {
    return null
  }
}

/**
 * 读取 Windows 默认输出设备的硬件信息。
 *
 * 原生模块不存在、平台不支持、COM 查询失败都返回 null，调用方（设置页）
 * 直接不显示这一行；它只影响诊断展示，不影响播放链路。
 */
export function audioInfoNative(): AudioHardwareInfo | null {
  const binding = load()
  if (!binding || typeof binding.audioInfo !== 'function') return null
  try {
    const raw = binding.audioInfo() as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object') return null
    return {
      available: raw.available === true,
      name: typeof raw.name === 'string' ? raw.name : '',
      id: typeof raw.id === 'string' ? raw.id : '',
      channels: typeof raw.channels === 'number' ? raw.channels : 0,
      sampleRate: typeof raw.sampleRate === 'number' ? raw.sampleRate : 0,
      bitsPerSample: typeof raw.bitsPerSample === 'number' ? raw.bitsPerSample : 0,
      error: typeof raw.error === 'string' ? raw.error : ''
    }
  } catch {
    return null
  }
}
