import { defineStore } from 'pinia'
import { watch } from 'vue'
import { parseLrc, type LyricLine } from '@shared/lrc'
import type { LyricsWindowData } from '@shared/types'
import { usePlayerStore } from './player'

/** 每 200ms 推一帧：字走起来不会有明显的格子感，IPC 也不心疼 */
const PUSH_INTERVAL = 200

let timer: number | null = null
let lines: LyricLine[] = []
let plain = ''
let token = 0

/**
 * 桌面歌词窗在主进程里是个独立窗口，主界面只是它的「内容源」：
 * 播放引擎在这里，歌词解析也在这里，推过去的就是已经能直接画的东西。
 */
export const useDesktopLyricsStore = defineStore('desktopLyrics', {
  state: () => ({
    open: false,
    locked: false,
    fontSize: 36
  }),
  actions: {
    async start() {
      const player = usePlayerStore()
      Object.assign(this, await window.lyra.lyricsWindow.status())
      window.lyra.lyricsWindow.onState((state) => {
        const wasOpen = this.open
        this.open = state.open
        this.locked = state.locked
        this.fontSize = state.fontSize
        if (!wasOpen && state.open) this.begin()
        if (wasOpen && !state.open) this.stopLoop()
      })
      watch(
        () => player.current?.id,
        () => {
          if (this.open) void this.loadLyrics()
        }
      )
      if (this.open) this.begin()
    },
    begin(): void {
      if (timer !== null) return
      void this.loadLyrics()
      timer = window.setInterval(() => this.push(), PUSH_INTERVAL)
    },
    stopLoop(): void {
      if (timer === null) return
      window.clearInterval(timer)
      timer = null
    },
    async loadLyrics(): Promise<void> {
      const player = usePlayerStore()
      const id = player.current?.id
      const stamp = ++token
      lines = []
      plain = ''
      if (!id) return
      try {
        const text = await window.lyra.lyrics.read(id)
        if (stamp !== token || !text) return
        const parsed = parseLrc(text)
        if (parsed.length) lines = parsed
        else plain = text.trim()
      } catch {
        // 读不到歌词不是错误路径：歌词窗会把曲名当作纯音乐来展示
      }
    },
    push(): void {
      const player = usePlayerStore()
      const payload: LyricsWindowData = {
        trackId: player.current?.id ?? null,
        title: player.current?.title ?? '',
        artist: player.current?.artist ?? '',
        lines,
        plain,
        playing: player.playing,
        positionMs: player.positionMs,
        durationMs: player.durationMs,
        sentAt: Date.now()
      }
      window.lyra.lyricsWindow.push(payload)
    },
    async toggle(): Promise<void> {
      this.open = await window.lyra.lyricsWindow.toggle()
      if (this.open) this.begin()
      else this.stopLoop()
    },
    async setLocked(locked: boolean): Promise<void> {
      await window.lyra.lyricsWindow.setLocked(locked)
      this.locked = locked
    },
    /** 字号夹在 18–72：太小看不清，太大整窗只剩半行字。 */
    async setFontSize(size: number): Promise<void> {
      const next = Math.min(72, Math.max(18, Math.round(size)))
      await window.lyra.lyricsWindow.setFontSize(next)
      this.fontSize = next
    },
    async close(): Promise<void> {
      window.lyra.lyricsWindow.close()
      this.open = false
      this.stopLoop()
    }
  }
})
