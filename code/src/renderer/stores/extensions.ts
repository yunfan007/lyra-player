import { defineStore } from 'pinia'
import type {
  ExtensionEqPresetInfo,
  ExtensionInfo,
  ExtensionSourceInfo,
  ExtensionTheme,
  ExtensionTrackCommandInfo
} from '@shared/types'

const THEME_STORAGE_KEY = 'lyra.extensionTheme'
/** 插件主题只允许覆盖颜色类 token，避免改到尺寸变量把布局弄坏 */
const TOKEN_RE = /^--(bg|surface|border|text|primary|on-primary|success|warning|danger)[a-z0-9-]*$/

interface ActiveThemeRef {
  extId: string
  id: string
}

/**
 * 扩展状态：已安装列表、可用主题、当前激活主题。
 * 主题选择存 localStorage 而不是主进程设置，属于纯界面偏好，卸载重装也不影响曲库。
 */
export const useExtensionStore = defineStore('extension', {
  state: () => ({
    list: [] as ExtensionInfo[],
    themes: [] as ExtensionTheme[],
    activeTheme: null as ExtensionTheme | null,
    /** 当前由插件主题写入的 CSS 变量名，切换时按它回滚 */
    appliedTokens: [] as string[],
    busy: false,
    message: ''
  }),
  getters: {
    /** 所有运行中扩展注册的音源提供者；侧栏「音源」入口与 SourcesView 都读它 */
    sources: (state): ExtensionSourceInfo[] => state.list.flatMap((ext) => ext.sources ?? []),
    /** 所有运行中扩展注册的均衡器预设；右栏声音页会拼在内置预设后面 */
    eqPresets: (state): ExtensionEqPresetInfo[] => state.list.flatMap((ext) => ext.eqPresets ?? []),
    /** 所有运行中扩展注册的曲目右键命令；TrackTable 菜单读它 */
    trackCommands: (state): ExtensionTrackCommandInfo[] => state.list.flatMap((ext) => ext.trackCommands ?? [])
  },
  actions: {
    async load() {
      this.list = await window.lyra.extensions.list()
      await this.loadThemes()
    },
    subscribe() {
      window.lyra.extensions.onChange((list) => {
        this.list = list
        void this.loadThemes().catch(() => {
          /* 主题列表读失败时保留当前界面，不回滚用户的曲库 */
        })
      })
    },
    async loadThemes() {
      this.themes = await window.lyra.extensions.themes()
      const saved = this.readSaved()
      if (saved) {
        const theme = this.themes.find((t) => t.extId === saved.extId && t.id === saved.id)
        // 插件被删/停用后主题自动失效，不留下半套配色
        if (theme) this.applyTheme(theme, false)
        else this.clearTheme()
      }
    },
    readSaved(): ActiveThemeRef | null {
      try {
        const raw = localStorage.getItem(THEME_STORAGE_KEY)
        return raw ? (JSON.parse(raw) as ActiveThemeRef) : null
      } catch {
        return null
      }
    },
    /** 只回滚 CSS 变量，不碰「上次用的是哪套主题」这条记录 */
    resetTokens() {
      const root = document.documentElement
      for (const key of this.appliedTokens) root.style.removeProperty(key)
      this.appliedTokens = []
      this.activeTheme = null
    },
    /**
     * 应用主题：只写白名单内的颜色变量，先清旧值再写新值。
     * `persist=false` 用于启动恢复，避免把同一份选择又写回 localStorage。
     */
    applyTheme(theme: ExtensionTheme | null, persist = true) {
      this.resetTokens()
      if (!theme) {
        if (persist) localStorage.removeItem(THEME_STORAGE_KEY)
        return
      }
      const root = document.documentElement
      const applied: string[] = []
      for (const [key, value] of Object.entries(theme.tokens)) {
        if (!TOKEN_RE.test(key) || typeof value !== 'string' || !value.trim()) continue
        root.style.setProperty(key, value)
        applied.push(key)
      }
      this.appliedTokens = applied
      this.activeTheme = theme
      if (persist) {
        localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify({ extId: theme.extId, id: theme.id }))
      }
    },
    clearTheme() {
      this.resetTokens()
      localStorage.removeItem(THEME_STORAGE_KEY)
    },
    async toggle(id: string, enabled: boolean) {
      this.busy = true
      try {
        this.list = await window.lyra.extensions.toggle(id, enabled)
        await this.loadThemes()
      } finally {
        this.busy = false
      }
    },
    async reload(id: string) {
      this.list = await window.lyra.extensions.reload(id)
      await this.loadThemes()
    },
    async remove(id: string) {
      this.list = await window.lyra.extensions.remove(id)
      if (this.activeTheme?.extId === id) this.clearTheme()
      await this.loadThemes()
    },
    async import() {
      const res = await window.lyra.extensions.import()
      this.message = res.message
      this.list = await window.lyra.extensions.list()
      return res
    },
    async openDir() {
      await window.lyra.extensions.openDir()
    }
  }
})
