/// <reference types="vite/client" />

import type { LyraApi } from '../preload/api'
import type { LyricsWindowApi } from '../preload/lyrics-api'

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<object, object, unknown>
  export default component
}

declare global {
  interface Window {
    lyra: LyraApi
    /** 只在桌面歌词窗里有 */
    lyraLyrics: LyricsWindowApi
  }
}

export {}
