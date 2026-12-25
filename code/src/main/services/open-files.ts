import { existsSync, statSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { MEDIA_EXTENSIONS } from '@shared/constants'

/**
 * 命令行 / 文件关联传入的「要打开的文件」队列。
 *
 * Windows 上双击关联文件时，系统会把文件路径作为命令行参数传给 Lyra：
 * - 首次启动：路径在 process.argv 里，主进程在 app ready 前收集；
 * - 已有实例：新进程拿不到单实例锁直接退出，由旧实例的 second-instance 事件
 *   把 argv 交回来，旧实例解析后补进队列并叫出窗口。
 *
 * 渲染进程挂载并完成曲库初始化后，通过 IPC 取走队列再依次入库、自动播放；
 * 主进程只负责排队与提醒「有新文件」，不关心当前界面是否准备好。
 */

const pending: string[] = []

/** 判断参数是否是用户可打开的媒体文件；目录、开关、程序自身都会被排除。 */
function toMediaFile(arg: string, cwd: string): string | null {
  if (!arg || arg.startsWith('-')) return null
  // 开发模式 process.argv 里会带应用目录（. 或绝对路径），目录不是文件，会被 isFile 过滤
  const full = resolve(cwd, arg.replace(/^"(.*)"$/, '$1'))
  const ext = extname(full).replace('.', '').toLowerCase()
  if (!MEDIA_EXTENSIONS.includes(ext)) return null
  try {
    if (!existsSync(full) || !statSync(full).isFile()) return null
  } catch {
    return null
  }
  return full
}

/** 从 argv 中挑出媒体文件路径（去重、保持顺序）。 */
export function parseOpenFiles(argv: string[], cwd = process.cwd()): string[] {
  const out: string[] = []
  for (const arg of argv.slice(1)) {
    const file = toMediaFile(arg, cwd)
    if (file && !out.includes(file)) out.push(file)
  }
  return out
}

/** 把待打开文件追加进队列（去重）；返回队列里当前是否有内容。 */
export function enqueueOpenFiles(files: string[]): boolean {
  for (const file of files) {
    if (!pending.includes(file)) pending.push(file)
  }
  return pending.length > 0
}

/** 取走并清空队列；空队列返回空数组。 */
export function takeOpenFiles(): string[] {
  return pending.splice(0, pending.length)
}

export function hasPendingOpenFiles(): boolean {
  return pending.length > 0
}