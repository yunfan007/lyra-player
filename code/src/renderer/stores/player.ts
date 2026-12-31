import { defineStore } from 'pinia'
import { markRaw, shallowRef, watch } from 'vue'
import type { Track } from '@shared/types'
import { coverUrl } from '@shared/media'
import { placeInQueue } from '@shared/queue'
import { AudioEngine } from '../audio/engine'
import { useSettingsStore } from './settings'
import router from '../router'

type Mode = 'sequential' | 'shuffle' | 'repeat-one' | 'repeat-all'

let engine: AudioEngine | null = null
/** 引擎实例的响应式引用：频谱要盯着它，引擎建好之前是 null */
const engineRef = shallowRef<AudioEngine | null>(null)
let reportTimer: number | null = null
/** 等「真的开始出声」再记一次播放：加载成功但只是预载（autoplay=false）不该算播放过 */
let pendingMark: number | null = null
/** 连续点歌时旧的 load 可能后完成：只让最后一次决定错误/加载态 */
let loadSeq = 0
/** 从曲库/歌单点到视频时先切到视频页，等 <video> 挂上再真正加载并起播 */
let pendingVideoPlay = false

export const usePlayerStore = defineStore('player', {
  state: () => ({
    queue: [] as Track[],
    index: -1,
    current: null as Track | null,
    playing: false,
    positionMs: 0,
    durationMs: 0,
    mode: 'sequential' as Mode,
    error: '',
    loadingTrack: false
  }),
  getters: {
    hasTrack: (state) => Boolean(state.current),
    progress: (state) => (state.durationMs > 0 ? state.positionMs / state.durationMs : 0),
    upcoming: (state) => state.queue.slice(state.index + 1, state.index + 8)
  },
  actions: {
    init() {
      if (engine) {
        engineRef.value = engine
        return
      }
      const settings = useSettingsStore()
      const created = markRaw(
        new AudioEngine({
          onTime: (position) => {
            this.positionMs = position
            this.report()
          },
          onEnded: () => this.handleEnded(),
          onPlayingChange: (playing) => {
            this.playing = playing
            const playingId = this.current?.id
            if (playing && pendingMark !== null && playingId !== undefined && pendingMark === playingId) {
              pendingMark = null
              void window.lyra.library.markPlayed(playingId).catch(() => {
                /* 计数写失败不该打断播放 */
              })
            }
            if ('mediaSession' in navigator) {
              navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'
            }
            this.report()
          },
          onError: (message) => {
            this.error = message
            this.playing = false
            this.report()
          },
          onLoaded: (duration) => {
            this.durationMs = duration
          }
        })
      )
      engine = created
      engineRef.value = created
      created.setVolume(settings.data.volume)
      created.setMuted(settings.data.muted)
      created.setEqEnabled(settings.data.eqEnabled)
      this.mode = settings.data.queueMode
      // 设置页也可以改播放模式；不监听的话那边切了要重启才生效。
      watch(
        () => settings.data.queueMode,
        (mode) => {
          this.mode = mode
        }
      )
      settings.data.eqBands.forEach((gain, index) => created.setBand(index, gain))
      created.setPreamp(settings.data.eqGain)

      window.lyra.player.onCommand((action, value) => {
        if (action === 'play') void this.resume()
        else if (action === 'pause') this.pause()
        else if (action === 'toggle') void this.toggle()
        else if (action === 'next') void this.next()
        else if (action === 'prev') void this.prev()
        else if (action === 'seek' && typeof value === 'number') this.seek(value)
        else if (action === 'volume' && typeof value === 'number') this.setVolume(value)
        else if (action === 'mute' && typeof value === 'boolean') this.setMuted(value)
        else if (action === 'mode' && (value === 'sequential' || value === 'repeat-all' || value === 'repeat-one' || value === 'shuffle')) {
          this.setMode(value)
        } else if (action === 'enqueue' && typeof value === 'number') void this.enqueueTrackById(value, false)
        else if (action === 'enqueue-next' && typeof value === 'number') void this.enqueueTrackById(value, true)
        else if (action === 'play-track' && typeof value === 'number') void this.playTrackById(value)
      })

      this.bindMediaSession()
    },
    /** 接上 Windows 的媒体面板（SMTC）：锁屏、音量弹窗、蓝牙耳机上的按键都能控制 */
    bindMediaSession() {
      if (!('mediaSession' in navigator)) return
      const session = navigator.mediaSession
      const safe = (action: MediaSessionAction, handler: MediaSessionActionHandler): void => {
        try {
          session.setActionHandler(action, handler)
        } catch {
          /* 个别动作不被支持时忽略，别影响播放 */
        }
      }
      safe('play', () => void this.resume())
      safe('pause', () => this.pause())
      safe('previoustrack', () => void this.prev())
      safe('nexttrack', () => void this.next())
      safe('seekto', (details) => {
        if (typeof details.seekTime === 'number') this.seek(details.seekTime * 1000)
      })
    },
    publishMediaMetadata(track: Track) {
      if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return
      try {
        const cover = coverUrl(track.coverHash ?? track.posterHash)
        navigator.mediaSession.metadata = new MediaMetadata({
          title: track.title,
          artist: track.artist,
          album: track.album,
          artwork: cover ? [{ src: cover, sizes: '512x512' }] : []
        })
      } catch {
        /* 元数据失败不影响播放 */
      }
    },
    getEngine(): AudioEngine | null {
      return engineRef.value ?? engine
    },
    async playList(tracks: Track[], startIndex = 0) {
      if (!tracks.length) return
      this.queue = [...tracks]
      this.index = Math.min(Math.max(startIndex, 0), tracks.length - 1)
      pendingVideoPlay = tracks[this.index]?.kind === 'video'
      await this.loadCurrent(true)
    },
    /**
     * 双击一首歌的语义（队列不再被整张列表顶掉）：
     * - 队列是空的：以当前列表为队列，从这首开始，后面的照常连播
     * - 这首已经在队列里：直接跳过去播，不重复入队
     * - 不在队列里：插到当前曲之后立刻播，队列其余部分保持原样
     */
    async playTrackSmart(track: Track, list: Track[] = []) {
      pendingVideoPlay = track.kind === 'video'
      if (!this.queue.length) {
        const fallback = list.length ? list : [track]
        const index = Math.max(0, fallback.findIndex((t) => t.id === track.id))
        await this.playList(fallback, index)
        return
      }
      const placement = placeInQueue(
        this.queue.map((item) => item.id),
        track.id,
        this.index
      )
      if (placement.insertAt !== null) this.queue.splice(placement.insertAt, 0, track)
      this.index = placement.index
      await this.loadCurrent(true)
    },
    async loadCurrent(autoplay: boolean) {
      const track = this.queue[this.index]
      if (!track) return
      const seq = ++loadSeq
      this.current = track
      this.loadingTrack = true
      this.error = ''
      this.positionMs = 0
      this.durationMs = track.durationMs
      this.publishMediaMetadata(track)
      pendingMark = track.id
      // 视频页的 <video> 只在视频页存在：从曲库/歌单点到视频，先切过去，等元素挂上再加载
      if (track.kind === 'video' && engine && !engine.hasVideoElement()) {
        pendingVideoPlay = autoplay
        this.loadingTrack = false
        engine.pause()
        void router.push({ name: 'video', query: { id: String(track.id) } })
        return
      }
      let failed = false
      try {
        await engine?.load(track, autoplay)
      } catch (err) {
        failed = true
        if (seq === loadSeq) this.error = (err as Error).message
      } finally {
        if (seq === loadSeq) this.loadingTrack = false
        this.report()
      }
      // 播放计数在 onPlayingChange(true) 里记：只有真的出声才算听过
      if ((failed || this.error) && seq === loadSeq) pendingMark = null
    },
    /** 当前是视频但视频页已经离开：把画面叫回来，再继续播 */
    ensureVideoStage(): boolean {
      if (this.current?.kind !== 'video' || !engine || engine.hasVideoElement()) return false
      pendingVideoPlay = true
      void router.push({ name: 'video', query: { id: String(this.current.id) } })
      return true
    },
    async toggle() {
      if (!this.current) {
        if (this.queue.length) {
          if (this.index < 0) this.index = 0
          await this.loadCurrent(true)
        }
        return
      }
      if (this.playing) this.pause()
      else await this.resume()
    },
    async resume() {
      if (!this.current) {
        if (this.queue.length) {
          if (this.index < 0) this.index = 0
          await this.loadCurrent(true)
        }
        return
      }
      if (this.ensureVideoStage()) return
      await engine?.play()
    },
    pause() {
      if (!this.current) return
      engine?.pause()
    },
    seek(ms: number) {
      engine?.seek(ms)
      this.positionMs = ms
    },
    /**
     * 下一首。
     * `auto=true` 表示由「播完」触发：单曲循环回到开头，顺序播放到末尾则停；
     * 手动点下一首时即使到末尾也绕回第一首，避免用户以为按钮失灵。
     */
    async next(auto = false) {
      if (!this.queue.length) return
      if (auto && this.mode === 'repeat-one') {
        this.seek(0)
        await this.resume()
        return
      }
      let nextIndex = this.index + 1
      if (this.mode === 'shuffle' && this.queue.length > 1) {
        do {
          nextIndex = Math.floor(Math.random() * this.queue.length)
        } while (nextIndex === this.index)
      } else if (nextIndex >= this.queue.length) {
        if (this.mode === 'repeat-all' || !auto) nextIndex = 0
        else {
          this.pause()
          this.playing = false
          return
        }
      }
      this.index = nextIndex
      await this.loadCurrent(true)
    },
    /**
     * 上一首。播放超过 3 秒时先回到本曲开头，这是播放器的通用习惯；
     * 3 秒内再按才真正切到上一首。
     */
    async prev() {
      if (!this.queue.length) return
      if (this.positionMs > 3000) {
        this.seek(0)
        return
      }
      let prevIndex = this.index - 1
      if (prevIndex < 0) prevIndex = this.queue.length - 1
      this.index = prevIndex
      await this.loadCurrent(true)
    },
    async handleEnded() {
      await this.next(true)
    },
    setMode(mode: Mode) {
      this.mode = mode
      void useSettingsStore().update({ queueMode: mode })
    },
    cycleMode() {
      const order: Mode[] = ['sequential', 'repeat-all', 'repeat-one', 'shuffle']
      const next = order[(order.indexOf(this.mode) + 1) % order.length]
      this.setMode(next)
    },
    enqueueNext(track: Track) {
      const insertAt = Math.max(this.index + 1, 0)
      this.queue.splice(insertAt, 0, track)
    },
    appendToQueue(tracks: Track[]) {
      this.queue.push(...tracks)
    },
    /** 扩展通过曲目 id 入队：先查曲库拿到完整 Track，查不到就静默忽略（扩展侧可再提示） */
    async enqueueTrackById(trackId: number, next: boolean) {
      const track = await window.lyra.library.track(trackId).catch(() => null)
      if (!track) return
      if (next) this.enqueueNext(track)
      else this.appendToQueue([track])
    },
    /** 扩展通过曲目 id 直接播放：沿用双击曲目的入队语义，不把现有队列整张顶掉 */
    async playTrackById(trackId: number) {
      const track = await window.lyra.library.track(trackId).catch(() => null)
      if (!track) return
      await this.playTrackSmart(track)
    },
    removeFromQueue(trackId: number, at = -1) {
      // 队列允许同一首出现多次：右键的是第几条就删第几条，而不是永远删第一条
      const idx = at >= 0 && this.queue[at]?.id === trackId ? at : this.queue.findIndex((t) => t.id === trackId)
      if (idx < 0) return
      const wasPlaying = this.playing
      this.queue.splice(idx, 1)
      if (idx < this.index) this.index -= 1
      if (idx === this.index) {
        this.index = Math.min(this.index, this.queue.length - 1)
        // 删掉正在放的那首：接着放下一首，而不是干脆停下来
        if (this.index >= 0) void this.loadCurrent(wasPlaying)
        else {
          loadSeq += 1
          this.loadingTrack = false
          this.pause()
          this.current = null
          if ('mediaSession' in navigator) {
            navigator.mediaSession.metadata = null
            navigator.mediaSession.playbackState = 'none'
          }
          this.report()
        }
      }
    },
    clearQueue() {
      loadSeq += 1
      this.queue = []
      this.index = -1
      this.current = null
      this.playing = false
      this.loadingTrack = false
      this.error = ''
      this.positionMs = 0
      this.durationMs = 0
      pendingMark = null
      pendingVideoPlay = false
      engine?.stop()
      if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = null
        navigator.mediaSession.playbackState = 'none'
      }
      this.report()
    },
    /** 收藏状态在别的页面改了：把队列里同一首的对象也换掉，播放条/队列才不会显示旧状态 */
    syncTrack(track: Track) {
      const index = this.queue.findIndex((item) => item.id === track.id)
      if (index >= 0) this.queue[index] = track
      if (this.current?.id === track.id) this.current = track
    },
    attachVideo(el: HTMLVideoElement | null) {
      engine?.setVideoElement(el)
      const track = this.current
      // 离开视频页时 <video> 被卸载，回来是新元素：把当前视频接回新元素并保持位置
      if (el && track?.kind === 'video' && engine) {
        const position = this.positionMs
        const wasPlaying = this.playing || pendingVideoPlay
        pendingVideoPlay = false
        void engine
          .load(track, false)
          .then(() => {
            engine?.seek(position)
            if (wasPlaying) void engine?.play()
          })
          .catch((err: unknown) => {
            this.error = (err as Error).message || '视频加载失败'
          })
      }
    },
    setVolume(value: number) {
      const volume = Math.min(1, Math.max(0, value))
      /*
       * 手动拖音量等于「我要听声音」：必须先解除引擎静音。
       * 以前只写 settings.muted=false，引擎内部仍是 muted=true，主增益还是 0，
       * 用户会觉得音量条失效，必须再点一次音量图标才能出声。
       * 这里不判断 settings.muted，直接同步一次引擎，顺便修复两者可能走散的状态。
       */
      engine?.setMuted(false)
      engine?.setVolume(volume)
      useSettingsStore().updateLazy({ volume, muted: false })
    },
    setMuted(muted: boolean) {
      const settings = useSettingsStore()
      engine?.setMuted(muted)
      // 取消静音时把当前音量同步给引擎，避免某些平台在 setMuted(false) 后仍沿用旧增益
      if (!muted) engine?.setVolume(settings.data.volume)
      void settings.update({ muted })
    },
    toggleMute() {
      this.setMuted(!useSettingsStore().data.muted)
    },
    /**
     * 把播放状态节流上报（500ms）。
     * 这条链路同时喂给：Windows SMTC 进度、歌词窗、扩展的 player.state()；
     * timeupdate 每秒会触发多次，不节流会把 IPC 打满。
     */
    report() {
      if (reportTimer) return
      reportTimer = window.setTimeout(() => {
        reportTimer = null
        if ('mediaSession' in navigator && this.durationMs > 0) {
          try {
            navigator.mediaSession.setPositionState({
              duration: this.durationMs / 1000,
              position: Math.min(this.positionMs, this.durationMs) / 1000,
              playbackRate: 1
            })
          } catch {
            /* 位置状态不是关键路径，失败就算了 */
          }
        }
        window.lyra.player.reportState({
          trackId: this.current?.id ?? null,
          title: this.current?.title ?? '',
          artist: this.current?.artist ?? '',
          album: this.current?.album ?? '',
          playing: this.playing,
          positionMs: this.positionMs,
          durationMs: this.durationMs
        })
      }, 500)
    }
  }
})
