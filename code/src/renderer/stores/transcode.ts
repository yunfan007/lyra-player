/**
 * Lyra · transcode
 *
 * 转码 store：转码选项、任务列表、进度/取消/重试，以及输出目录与冲突策略。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import { defineStore } from 'pinia'
import type { FfmpegStatus, TranscodeJob, TranscodeOptions } from '@shared/types'
import { useSettingsStore } from './settings'
import { useUiStore } from './ui'

export const useTranscodeStore = defineStore('transcode', {
  state: () => ({
    status: null as FfmpegStatus | null,
    jobs: [] as TranscodeJob[],
    busy: false,
    message: '',
    pending: [] as number[]
  }),
  getters: {
    running: (state) => state.jobs.filter((job) => job.status === 'running').length,
    finished: (state) => state.jobs.filter((job) => job.status === 'done').length,
    failed: (state) => state.jobs.filter((job) => job.status === 'failed' || job.status === 'refused').length,
    overallProgress(state): number {
      if (!state.jobs.length) return 0
      const sum = state.jobs.reduce((acc, job) => {
        if (job.status === 'done') return acc + 1
        if (job.status === 'running') return acc + job.progress
        return acc
      }, 0)
      return sum / state.jobs.length
    }
  },
  actions: {
    async load() {
      this.status = await window.lyra.transcode.status()
      this.jobs = await window.lyra.transcode.list()
    },
    /**
     * 订阅主进程进度：按 job.id 增量替换，不整表重拉，
     * 否则每个进度事件都触发一次 IPC 查询，队列一长界面会抖。
     */
    subscribe() {
      window.lyra.transcode.onProgress((job) => {
        const index = this.jobs.findIndex((item) => item.id === job.id)
        if (index >= 0) this.jobs[index] = job
        else this.jobs.push(job)
      })
    },
    async enqueue(trackIds: number[]) {
      const settings = useSettingsStore()
      const options: TranscodeOptions = { ...settings.data.transcode }
      if (!options.outputDir) {
        this.message = '请先选择输出目录'
        useUiStore().toast('请先选择输出目录', 'warn')
        return { accepted: 0, refused: 0 }
      }
      this.busy = true
      try {
        const res = await window.lyra.transcode.enqueue(trackIds, options)
        this.jobs = await window.lyra.transcode.list()
        this.message = `已入队 ${res.accepted.length} 首，拒绝 ${res.refused.length} 首`
        useUiStore().toast(this.message, res.refused.length ? 'warn' : 'normal')
        return { accepted: res.accepted.length, refused: res.refused.length }
      } catch (err) {
        this.message = (err as Error).message || '入队失败'
        useUiStore().toast(this.message, 'error')
        return { accepted: 0, refused: 0 }
      } finally {
        this.busy = false
      }
    },
    async cancel(id: string) {
      await window.lyra.transcode.cancel(id)
    },
    async cancelAll() {
      await window.lyra.transcode.cancelAll()
    },
    async clear() {
      this.jobs = await window.lyra.transcode.clear()
    }
  }
})
