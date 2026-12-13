import type { TranscodeOptions } from '@shared/types'

/** 各目标格式的编码参数；与 buildTranscodeArgs 一起被单测覆盖 */
export const AUDIO_OUTPUT_ARGS: Record<string, string[]> = {
  mp3: ['-c:a', 'libmp3lame', '-id3v2_version', '3'],
  flac: ['-c:a', 'flac'],
  wav: ['-c:a', 'pcm_s16le'],
  m4a: ['-c:a', 'aac', '-movflags', '+faststart'],
  opus: ['-c:a', 'libopus'],
  ogg: ['-c:a', 'libvorbis']
}

/** 纯函数：拼 ffmpeg 参数，禁止 shell 拼接，全部以数组直传 */
export function buildTranscodeArgs(
  input: string,
  output: string,
  options: TranscodeOptions,
  overwrite: boolean
): string[] {
  const args = ['-hide_banner', '-nostdin', overwrite ? '-y' : '-n', '-i', input]

  if (options.format === 'mp4') {
    // 视频流可选：音频文件选 mp4 时退化成「只有声音的 MP4」，而不是直接报 no stream
    args.push(
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', `${options.bitrate}k`
    )
    // 同样要 progress：否则视频转码的进度条从头到尾都是 0
    args.push('-movflags', '+faststart', '-map_metadata', '0', '-progress', 'pipe:1', '-nostats', output)
    return args
  }

  const codecArgs = AUDIO_OUTPUT_ARGS[options.format] ?? AUDIO_OUTPUT_ARGS.mp3
  args.push('-map', '0:a:0', '-map_metadata', '0')

  // 封面不是每个容器都收：Ogg/Opus 没有 attached_pic 这一套，硬塞会让整条转码失败
  if (options.format === 'mp3' || options.format === 'm4a' || options.format === 'flac') {
    // 封面作为 attached_pic 随容器一起转出，避免转码后丢封面
    args.push('-map', '0:v:0?', '-c:v', 'copy', '-disposition:v', 'attached_pic')
  }
  args.push(...codecArgs)

  if (options.format !== 'flac' && options.format !== 'wav') {
    args.push('-b:a', `${options.bitrate}k`)
  }
  if (options.format === 'opus') {
    // libopus 只接受 48/24/16/12/8 kHz；界面上选了 44.1k 时直接重采样到 48k，而不是让整条任务失败
    args.push('-ar', '48000')
  } else if (options.format === 'mp3') {
    // libmp3lame 的上限是 48 kHz：界面里的 96 kHz 对 MP3 没有意义
    args.push('-ar', String(Math.min(options.sampleRate, 48000)))
  } else {
    args.push('-ar', String(options.sampleRate))
  }
  if (options.channels === 'mono') args.push('-ac', '1')
  if (options.channels === 'stereo') args.push('-ac', '2')

  args.push('-progress', 'pipe:1', '-nostats', output)
  return args
}
