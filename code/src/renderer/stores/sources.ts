import { defineStore } from 'pinia'
import type { SourceDownloadJob, SourceTrackResult, SourcesInfo } from '@shared/types'
import { useLibraryStore } from './library'
import { useUiStore } from './ui'

let subscription: (() => void) | null = null

/**
 * 音源页状态：下载目录、搜索结果与下载任务。
 *
 * 搜索请求带序号，只接受最后一次响应，避免用户连按回车时旧结果顶掉新结果；
 * 下载进度由主进程单向推送（sources:progress），任务完成后刷新侧栏曲库计数。
 */
export const useSourcesStore = defineStore('sources', {
  state: () => ({
    info: null as SourcesInfo | null,
    jobs: [] as SourceDownloadJob[],
    initialized: false
  }),
  getters: {
    runningCount: (state) => state.jobs.filter((job) => job.status === 'queued' || job.status === 'running').length,
    activeJobs: (state) => state.jobs.filter((job) => job.status === 'running' || job.status === 'queued'),
    /** 某个候选是否已在下载/已下载成功，用于禁用重复点击 */
    jobFor: (state) => {
      return (providerKey: string, uid: string): SourceDownloadJob | undefined =>
        state.jobs.find(
          (job) =>
            job.providerKey === providerKey &&
            job.uid === uid &&
            (job.status === 'queued' || job.status === 'running' || job.status === 'done')
        )
    }
  },
  actions: {
    async init() {
      if (this.initialized) return
      await Promise.all([this.refreshInfo(), this.refreshJobs()])
      this.initialized = true
    },
    async refreshInfo() {
      this.info = await window.lyra.sources.info()
    },
    async refreshJobs() {
      this.jobs = await window.lyra.sources.jobs()
    },
    /** 全局只订阅一次：切到别的页面再回来，任务完成提示也不会漏 */
    subscribe() {
      if (subscription) return
      subscription = window.lyra.sources.onProgress((job) => this.applyJob(job))
    },
    applyJob(job: SourceDownloadJob) {
      const index = this.jobs.findIndex((item) => item.id === job.id)
      const prev = index >= 0 ? this.jobs[index] : null
      if (index >= 0) this.jobs.splice(index, 1, job)
      else this.jobs.unshift(job)
      if (!prev) return
      const wasActive = prev.status === 'queued' || prev.status === 'running'
      if (!wasActive) return
      const ui = useUiStore()
      if (job.status === 'done') {
        ui.toast(`已下载并入库：${job.title}`, 'normal')
        void useLibraryStore().refreshCounts().catch(() => undefined)
      } else if (job.status === 'failed') {
        ui.toast(`音源下载失败：${job.message}`, 'error')
      }
    },
    async search(providerKey: string, keyword: string, offset = 0, limit = 20) {
      return window.lyra.sources.search(providerKey, keyword, offset, limit)
    },
    async download(providerKey: string, item: SourceTrackResult) {
      const job = await window.lyra.sources.download(providerKey, item)
      const existing = this.jobs.findIndex((entry) => entry.id === job.id)
      if (existing >= 0) this.jobs.splice(existing, 1, job)
      else this.jobs.unshift(job)
      return job
    },
    async cancel(id: string) {
      await window.lyra.sources.cancel(id)
    },
    async clearFinished() {
      this.jobs = await window.lyra.sources.clearFinished()
    },
    async openDir() {
      return window.lyra.sources.openDir()
    }
  }
})