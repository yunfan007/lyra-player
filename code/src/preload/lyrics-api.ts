/**
 * Lyra · lyrics-api
 *
 * 桌面歌词窗的 preload 类型契约：歌词数据、播放状态、锁定/关闭等窗口操作。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import type { LyricsWindowConfig, LyricsWindowData } from '@shared/types'

/** 桌面歌词窗自己的最小接口：只看得见歌词数据，碰不到曲库和数据库 */
export interface LyricsWindowStatus {
  open: boolean
  locked: boolean
  fontSize: number
}

export interface LyricsWindowApi {
  ready(): void
  status(): Promise<LyricsWindowStatus>
  onData(cb: (data: LyricsWindowData) => void): () => void
  onConfig(cb: (config: LyricsWindowConfig) => void): () => void
  dragStart(): void
  dragEnd(): void
  contextMenu(): void
  playPause(): void
  prev(): void
  next(): void
  seek(positionMs: number): void
  setLocked(locked: boolean): Promise<boolean>
  setFontSize(size: number): Promise<boolean>
  close(): void
}
