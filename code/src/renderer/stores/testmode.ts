import { defineStore } from 'pinia'
import type { LogEntry, TestModeAction, TestModeActionResult, TestModeSnapshot, TestModeStatus } from '@shared/testmode'

/** 控制台参数可能是循环对象、BigInt、DOM 节点：JSON.stringify 直接抛，日志不能因此丢 */
function describe(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return `${value.name}: ${value.message}`
  try {
    const seen = new WeakSet<object>()
    return (
      JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === 'object' && item !== null) {
          if (seen.has(item)) return '[循环引用]'
          seen.add(item)
        }
        if (typeof item === 'bigint') return `${item.toString()}n`
        if (typeof item === 'function') return `[函数 ${(item as { name?: string }).name || '匿名'}]`
        return item
      }) ?? String(value)
    )
  } catch {
    return String(value)
  }
}

/**
 * TestMode 的界面状态。
 * 只有带启动参数并通过 Authority 校验时 active 才为真，其余页面一概看不到入口。
 */
export const useTestModeStore = defineStore('testmode', {
  state: () => ({
    status: null as TestModeStatus | null,
    snapshot: null as TestModeSnapshot | null,
    logs: [] as LogEntry[],
    loading: false,
    busy: false,
    lastMessage: '',
    offLog: null as (() => void) | null,
    captured: false
  }),
  getters: {
    active: (state): boolean => Boolean(state.status?.active),
    reason: (state): string => state.status?.reason ?? ''
  },
  actions: {
    async load(): Promise<void> {
      this.loading = true
      try {
        this.status = await window.lyra.testmode.status()
        if (this.active) {
          this.logs = await window.lyra.testmode.logs()
          this.snapshot = await window.lyra.testmode.snapshot()
          this.subscribe()
          this.captureRenderer()
        }
      } finally {
        this.loading = false
      }
    },
    subscribe(): void {
      if (this.offLog || !this.active) return
      this.offLog = window.lyra.testmode.onLog((entry) => {
        this.logs.push(entry)
        if (this.logs.length > 2000) this.logs.splice(0, this.logs.length - 2000)
      })
    },
    unsubscribe(): void {
      this.offLog?.()
      this.offLog = null
    },
    /**
     * 渲染进程的报错也灌进同一条日志流：不打开任何调试器，也能看到「刚才那一下到底抛了什么」。
     */
    captureRenderer(): void {
      if (this.captured) return
      this.captured = true
      const report = (level: 'log' | 'warn' | 'error', text: string): void => {
        window.lyra.testmode.report(level, text)
      }
      window.addEventListener('error', (event) => {
        report('error', `[renderer] ${event.message} @ ${event.filename}:${event.lineno}:${event.colno}`)
      })
      window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason
        report('error', `[renderer] 未处理的 Promise 拒绝：${reason instanceof Error ? reason.message : String(reason)}`)
      })
      const original = { warn: console.warn, error: console.error }
      console.warn = (...args: unknown[]) => {
        original.warn.apply(console, args)
        report('warn', `[renderer] ${args.map(describe).join(' ')}`)
      }
      console.error = (...args: unknown[]) => {
        original.error.apply(console, args)
        report('error', `[renderer] ${args.map(describe).join(' ')}`)
      }
    },
    async refresh(): Promise<void> {
      if (!this.active) return
      this.snapshot = await window.lyra.testmode.snapshot()
    },
    async act(action: TestModeAction, payload?: unknown): Promise<TestModeActionResult> {
      this.busy = true
      try {
        const result = await window.lyra.testmode.action(action, payload)
        this.lastMessage = result.message
        await this.refresh()
        return result
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.lastMessage = message
        return { ok: false, message }
      } finally {
        this.busy = false
      }
    },
    async clearLogs(): Promise<void> {
      // 主进程那边也有一个 3000 条环：只清界面上的，导出/重进又会看到旧日志
      if (this.active) await this.act('clear-logs')
      this.logs = []
    }
  }
})
