import { defineStore } from 'pinia'
import type { AppSettings } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/constants'

type ResolvedTheme = 'dark' | 'light'

function systemTheme(): ResolvedTheme {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** 拖动类设置（音量、EQ）的合批写入：界面即时生效，落库合并到一次 */
let persistTimer: number | null = null
let pendingPatch: Partial<AppSettings> = {}
/** 写入序号：先点的 IPC 后回来时，不能用旧快照盖掉用户刚拖出来的新值 */
let writeSeq = 0

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    data: { ...DEFAULT_SETTINGS } as AppSettings,
    systemTheme: systemTheme()
  }),
  getters: {
    resolvedTheme(state): ResolvedTheme {
      return state.data.theme === 'system' ? (state.systemTheme as ResolvedTheme) : (state.data.theme as ResolvedTheme)
    }
  },
  actions: {
    async load() {
      this.data = await window.lyra.settings.get()
      this.applyTheme()
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (event) => {
        this.systemTheme = event.matches ? 'dark' : 'light'
        if (this.data.theme === 'system') this.applyTheme()
      })
    },
    applyTheme() {
      const root = document.documentElement
      root.dataset.theme = this.resolvedTheme
      root.dataset.accent = this.data.accent
      root.style.setProperty('--sidebar-w', `${this.data.sidebarWidth}px`)
    },
    async update(patch: Partial<AppSettings>) {
      // 先把界面改掉再去落库：排序按钮后面紧跟着 reload，等 IPC 回来再更新会让第一次点击白点
      const seq = ++writeSeq
      const previous = this.data
      this.data = { ...this.data, ...patch } as AppSettings
      this.applyTheme()
      try {
        const saved = await window.lyra.settings.set(patch)
        // 期间用户又拖了新的值：这一份旧快照不能把界面拽回去
        if (seq === writeSeq) {
          this.data = saved
          this.applyTheme()
        }
      } catch (err) {
        if (seq === writeSeq) {
          this.data = previous
          this.applyTheme()
        }
        throw err
      }
    },
    /**
     * 连续变化（拖音量条、推 EQ）用这个：本地状态立刻改，写库 280ms 合一次。
     * 每个 input 事件都发 IPC + 写 SQLite 会让拖动发涩。
     */
    updateLazy(patch: Partial<AppSettings>) {
      Object.assign(this.data, patch)
      pendingPatch = { ...pendingPatch, ...patch }
      if (persistTimer) return
      persistTimer = window.setTimeout(() => {
        persistTimer = null
        const batch = pendingPatch
        pendingPatch = {}
        void this.update(batch)
      }, 280)
    }
  }
})
