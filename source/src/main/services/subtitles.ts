import { existsSync, promises as fsp } from 'node:fs'
import { siblingPath } from './metadata'

/**
 * 视频外挂字幕：优先同名 .vtt，其次同名 .srt。
 * 浏览器只认 WebVTT，所以 SRT 必须在主进程转好再交给渲染层。
 * 没有字幕、文件过大、读取失败都返回 kind:'none'，让播放器安静地不显示字幕。
 */

/** SRT → WebVTT：补头、时间码小数点、去掉序号行 */
export function srtToVtt(input: string): string {
  const normalized = input.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '')
  const blocks = normalized.split(/\n{2,}/)
  const out: string[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    // 只删「数字序号 + 时间码」这种真正的序号行；
    // 以前按 /^\d+$/ 全局过滤，会把字幕正文里的「1984」也一并吃掉
    if (lines.length >= 2 && /^\d+$/.test(lines[0].trim()) && lines[1].includes('-->')) lines.shift()
    out.push(lines.join('\n').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2'))
  }
  return `WEBVTT\n\n${out.join('\n\n')}`
}

export async function readSubtitle(filePath: string): Promise<{ kind: 'vtt' | 'none'; text: string }> {
  const vtt = siblingPath(filePath, 'vtt')
  const srt = siblingPath(filePath, 'srt')
  try {
    for (const file of [vtt, srt]) {
      if (!existsSync(file)) continue
      const info = await fsp.stat(file)
      // 字幕是可选附件：一个几十 MB 的错文件不该把视频页拖死
      if (info.size > 5 * 1024 * 1024) return { kind: 'none', text: '' }
      const text = await fsp.readFile(file, 'utf8')
      return { kind: 'vtt', text: file === vtt ? text : srtToVtt(text) }
    }
  } catch {
    return { kind: 'none', text: '' }
  }
  return { kind: 'none', text: '' }
}
