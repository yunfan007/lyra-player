import { defineStore } from 'pinia'
import { useSettingsStore } from './settings'

export type RightTab = 'lyrics' | 'info' | 'queue' | 'sound'

export interface MenuItem {
  label: string
  action?: () => void
  danger?: boolean
  disabled?: boolean
  separator?: boolean
  header?: boolean
  shortcut?: string
}

export interface Toast {
  id: number
  message: string
  tone: 'normal' | 'warn' | 'error'
}

let promptResolve: ((value: string | null) => void) | null = null

export const useUiStore = defineStore('ui', {
  state: () => ({
    rightPanel: true,
    /** 右栏当前那一页：播放条上的 EQ 按钮要能把面板切到「声音」 */
    rightTab: 'lyrics' as RightTab,
    menu: null as null | { x: number; y: number; items: MenuItem[] },
    prompt: null as null | { title: string; value: string; hint: string },
    status: '',
    statusTone: 'normal' as 'normal' | 'warn' | 'error',
    /** 轻量确认提示：收藏、入队、加入歌单这类「做完了」的即时反馈，比状态栏一行小字更容易被看到 */
    toasts: [] as Toast[],
    toastSeq: 0
  }),
  actions: {
    /**
     * 文本输入框。Electron 的渲染进程不支持 window.prompt（调用直接抛错），
     * 所以歌单命名这类交互必须走自己的对话框。
     */
    ask(title: string, value = '', hint = ''): Promise<string | null> {
      // 上一次还没关就又开一个：先把旧的按「取消」结掉，否则它的 Promise 永远挂着
      promptResolve?.(null)
      this.prompt = { title, value, hint }
      return new Promise((resolve) => {
        promptResolve = resolve
      })
    },
    submitPrompt(value: string | null) {
      const resolve = promptResolve
      promptResolve = null
      this.prompt = null
      resolve?.(value)
    },
    openMenu(x: number, y: number, items: MenuItem[]) {
      this.menu = { x, y, items }
    },
    closeMenu() {
      this.menu = null
    },
    flash(message: string, tone: 'normal' | 'warn' | 'error' = 'normal') {
      this.status = message
      this.statusTone = tone
      window.setTimeout(() => {
        if (this.status === message) {
          this.status = ''
          this.statusTone = 'normal'
        }
      }, 6000)
    },
    /** 冒一条提示；同时最多留三条，堆多了会盖住列表 */
    toast(message: string, tone: 'normal' | 'warn' | 'error' = 'normal') {
      this.toastSeq += 1
      const id = this.toastSeq
      this.toasts.push({ id, message, tone })
      if (this.toasts.length > 3) this.toasts.shift()
      window.setTimeout(() => this.dismissToast(id), 3000)
    },
    dismissToast(id: number) {
      this.toasts = this.toasts.filter((item) => item.id !== id)
    },
    setRightTab(tab: RightTab) {
      this.rightTab = tab
      // 下次启动回到上次看的那一页（歌词/队列/声音），不用每次重新点
      void useSettingsStore().update({ rightTab: tab })
    },
    toggleRightPanel() {
      this.rightPanel = !this.rightPanel
      // 右栏开关是「习惯」：关掉之后下次启动也该是关着的
      void useSettingsStore().update({ rightPanel: this.rightPanel })
    }
  }
})
