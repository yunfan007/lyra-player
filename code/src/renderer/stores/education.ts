import { defineStore } from 'pinia'
import { useSettingsStore } from './settings'
import { useDesktopLyricsStore } from './desktop-lyrics'

/**
 * 教育模式不是一个独立入口，而是设置里的启动界面选项：
 * - settings.educationMode.enabled = true 时，Lyra 启动后直接进入课堂教学音频界面；
 * - 在设置里切换只影响下次启动，不打断当前会话；
 * - temporarilyLeft 只在本次会话内记住「临时回到普通界面 / 去设置」，重启后清空；
 * - 去设置或临时返回不会改动启动设置，老师可在 设置 → 教育模式 关闭或重新打开。
 */
export const useEducationStore = defineStore('education', {
  state: () => ({
    temporarilyLeft: false
  }),
  getters: {
    enabled(): boolean {
      return useSettingsStore().data.educationMode.enabled
    },
    visible(): boolean {
      return this.enabled && !this.temporarilyLeft
    }
  },
  actions: {
    /** 启动时调用：只根据已保存的设置决定这次启动是否直接进入课堂界面。 */
    initializeAtStartup(): void {
      this.temporarilyLeft = !useSettingsStore().data.educationMode.enabled
    },
    /** 设置页里的「现在进入课堂教学界面」：本次会话立即切换。 */
    async enterNow(): Promise<void> {
      const desktopLyrics = useDesktopLyricsStore()
      if (desktopLyrics.open) {
        try {
          await desktopLyrics.close()
        } catch {
          /* 歌词窗关不掉不影响进入课堂界面 */
        }
      }
      this.temporarilyLeft = false
    },
    /** 本次会话临时回到普通界面；不改启动设置，重启仍按设置进入。 */
    leaveToNormal(): void {
      this.temporarilyLeft = true
      void window.lyra.win.setFullscreen(false).catch(() => false)
    },
    /** 课堂界面顶部「普通界面」按钮：确认后临时切回普通界面。 */
    async confirmLeaveToNormal(): Promise<boolean> {
      if (!this.visible) return true
      const ok = await window.lyra.dialog.confirm({
        title: '切换到普通界面',
        message: '本次先回到普通播放器界面？',
        detail: '教育模式的启动设置保持不变，下次启动仍会进入大屏音频界面。要关闭请到 设置 → 教育模式 切换。',
        confirmLabel: '切换'
      })
      if (!ok) return false
      this.leaveToNormal()
      return true
    }
  }
})
