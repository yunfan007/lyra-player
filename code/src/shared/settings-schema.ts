import { z } from 'zod'

/**
 * 设置 patch 的校验表。
 * 放在 shared 里是为了能被单元测试直接覆盖：漏掉一个字段时 zod 会静默丢弃该 patch，
 * 表现是「界面上改了、重启又变回去」，这类问题在运行时不报错，只能靠测试兜住。
 */
export const settingsSchema = z.object({
  theme: z.enum(['dark', 'light', 'system']).optional(),
  accent: z.enum(['amber', 'aurora', 'plum']).optional(),
  nativeFrame: z.boolean().optional(),
  volume: z.number().min(0).max(1).optional(),
  muted: z.boolean().optional(),
  eqEnabled: z.boolean().optional(),
  eqGain: z.number().min(-12).max(12).optional(),
  eqPreset: z.string().optional(),
  eqBands: z.array(z.number().min(-12).max(12)).length(10).optional(),
  sidebarWidth: z.number().min(200).max(320).optional(),
  rightPanel: z.boolean().optional(),
  rightTab: z.enum(['lyrics', 'info', 'queue', 'sound']).optional(),
  columnWidths: z
    .record(z.number().transform((value) => Math.min(Math.max(value, 48), 1200)))
    .optional(),
  sortBy: z
    .enum(['title', 'artist', 'album', 'addedAt', 'durationMs', 'year', 'playCount', 'lastPlayedAt'])
    .optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  queueMode: z.enum(['sequential', 'shuffle', 'repeat-one', 'repeat-all']).optional(),
  closeToTray: z.boolean().optional(),
  desktopLyrics: z
    .object({
      open: z.boolean(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().min(360).max(2400),
      height: z.number().min(96).max(800),
      locked: z.boolean(),
      fontSize: z.number().min(18).max(72)
    })
    .optional(),
  spectrogram: z.boolean().optional(),
  sourceDownloadDir: z.string().max(1024).optional(),
  educationMode: z
    .object({
      enabled: z.boolean()
    })
    .optional(),
  transcode: z
    .object({
      format: z.enum(['mp3', 'flac', 'wav', 'm4a', 'opus', 'ogg', 'mp4']),
      bitrate: z.union([z.literal(128), z.literal(192), z.literal(256), z.literal(320)]),
      sampleRate: z.union([z.literal(44100), z.literal(48000), z.literal(96000)]),
      channels: z.enum(['keep', 'mono', 'stereo']),
      // 未选目录时是空串，不能要求 min(1)，否则第一次改格式就会被拒
      outputDir: z.string().max(1024),
      template: z.string().min(1).max(160),
      conflict: z.enum(['skip', 'rename', 'overwrite'])
    })
    .optional()
})

/** 转码入队参数的校验表：outputDir 必填，与设置里的默认值区分开 */
export const transcodeSchema = z.object({
  format: z.enum(['mp3', 'flac', 'wav', 'm4a', 'opus', 'ogg', 'mp4']),
  bitrate: z.union([z.literal(128), z.literal(192), z.literal(256), z.literal(320)]),
  sampleRate: z.union([z.literal(44100), z.literal(48000), z.literal(96000)]),
  channels: z.enum(['keep', 'mono', 'stereo']),
  outputDir: z.string().min(1),
  template: z.string().min(1).max(160),
  conflict: z.enum(['skip', 'rename', 'overwrite'])
})
