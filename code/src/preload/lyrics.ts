import { contextBridge, ipcRenderer } from 'electron'
import type { LyricsWindowApi } from './lyrics-api'

/**
 * 频道名在这里写死，不从 @shared/channels 引。
 * 原因很具体：preload 跑在 sandbox 里，只允许 require('electron') 这类内置模块，
 * 一旦两个 preload 入口共享某个模块，Rollup 会把它抽成 ./chunks/*.js 的公共块，
 * 沙箱里 require 相对路径直接报 "module not found"，整个 preload 静默失效 ——
 * 表现就是「窗口能开，但 window.lyra 是 undefined」。
 * 这几个字符串与 shared/channels.ts 一一对应，改动时两边一起改。
 */
const CH = {
  ready: 'lyrics-window:ready',
  status: 'lyrics-window:status',
  data: 'lyrics-window:data',
  config: 'lyrics-window:config',
  dragStart: 'lyrics-window:drag-start',
  dragEnd: 'lyrics-window:drag-end',
  menu: 'lyrics-window:menu',
  lock: 'lyrics-window:lock',
  font: 'lyrics-window:font',
  command: 'lyrics-window:command',
  close: 'lyrics-window:close'
} as const

const api: LyricsWindowApi = {
  ready: () => ipcRenderer.send(CH.ready),
  status: () => ipcRenderer.invoke(CH.status),
  onData: (cb) => {
    const handler = (_e: unknown, payload: unknown): void => cb(payload as Parameters<typeof cb>[0])
    ipcRenderer.on(CH.data, handler)
    return () => ipcRenderer.off(CH.data, handler)
  },
  onConfig: (cb) => {
    const handler = (_e: unknown, payload: unknown): void => cb(payload as Parameters<typeof cb>[0])
    ipcRenderer.on(CH.config, handler)
    return () => ipcRenderer.off(CH.config, handler)
  },
  dragStart: () => ipcRenderer.send(CH.dragStart),
  dragEnd: () => ipcRenderer.send(CH.dragEnd),
  contextMenu: () => ipcRenderer.send(CH.menu),
  playPause: () => ipcRenderer.send(CH.command, 'toggle'),
  prev: () => ipcRenderer.send(CH.command, 'prev'),
  next: () => ipcRenderer.send(CH.command, 'next'),
  seek: (positionMs: number) => ipcRenderer.send(CH.command, `seek:${Math.max(0, Math.round(positionMs))}`),
  setLocked: (locked: boolean) => ipcRenderer.invoke(CH.lock, locked),
  setFontSize: (size: number) => ipcRenderer.invoke(CH.font, size),
  close: () => ipcRenderer.send(CH.close)
}

contextBridge.exposeInMainWorld('lyraLyrics', api)
