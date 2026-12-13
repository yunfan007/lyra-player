import { EQ_FREQUENCIES } from '@shared/constants'
import { mediaUrl } from '@shared/media'
import type { Track } from '@shared/types'

type MediaElement = HTMLAudioElement | HTMLVideoElement

export interface EngineEvents {
  onTime: (positionMs: number, durationMs: number) => void
  onEnded: () => void
  onPlayingChange: (playing: boolean) => void
  onError: (message: string) => void
  onLoaded: (durationMs: number) => void
}

/**
 * 播放引擎：HTMLMediaElement + Web Audio 链
 * 元素 → 前级增益 → 10 段 peaking EQ → 主增益 → 分析器 → 输出
 * 分析与 EQ 必须走 Web Audio，因此元素需要 crossOrigin=anonymous，主进程协议回 ACAO 头。
 *
 * 两个关键不变量：
 * 1. 只有 `current` 元素的事件会上抛，切歌时旧元素的 pause/error 不能污染新状态；
 * 2. 接进 Web Audio 的元素音量固定为 1，由 master 统一控制，避免双重衰减。
 */
export class AudioEngine {
  private ctx: AudioContext | null = null
  /** 音频始终复用同一个 <audio>；视频由视频页把自己的 <video> 注册进来。 */
  private audioEl: HTMLAudioElement
  private videoEl: HTMLVideoElement | null = null
  /** 每个元素只能 createMediaElementSource 一次，重复调用会抛错。 */
  private sources = new WeakMap<MediaElement, MediaElementAudioSourceNode>()
  /** 已经挂过监听的元素：视频页反复进出会给同一个 <video> 重复绑事件，越绑越多 */
  private bound = new WeakSet<MediaElement>()
  private preamp: GainNode | null = null
  private master: GainNode | null = null
  private filters: BiquadFilterNode[] = []
  private analyser: AnalyserNode | null = null
  private current: MediaElement
  /** 各频段的目标增益：开关 EQ 时要能还原，不能读 filter.gain（它已被置 0） */
  private bands: number[] = EQ_FREQUENCIES.map(() => 0)
  /** 前级增益（dB）：AudioContext 还没建时先记着，建图时再落到节点上 */
  private preampDb = 0
  private volume = 0.8
  private muted = false
  private eqEnabled = true
  private events: EngineEvents

  constructor(events: EngineEvents) {
    this.events = events
    this.audioEl = new Audio()
    this.audioEl.preload = 'auto'
    this.audioEl.crossOrigin = 'anonymous'
    this.current = this.audioEl
    this.bind(this.audioEl)
  }

  /** 给媒体元素绑定事件；`bound` 保证同一元素只绑一次。 */
  private bind(el: MediaElement): void {
    if (this.bound.has(el)) return
    this.bound.add(el)
    // 所有回调都先比对 current：旧元素在切歌后仍可能发出 pause/ended。
    el.addEventListener('timeupdate', () => {
      if (el !== this.current) return
      this.events.onTime(el.currentTime * 1000, (el.duration || 0) * 1000)
    })
    el.addEventListener('loadedmetadata', () => {
      if (el !== this.current) return
      this.events.onLoaded((el.duration || 0) * 1000)
    })
    el.addEventListener('ended', () => {
      if (el !== this.current) return
      this.events.onEnded()
    })
    el.addEventListener('play', () => {
      if (el !== this.current) return
      this.events.onPlayingChange(true)
    })
    el.addEventListener('pause', () => {
      if (el !== this.current) return
      this.events.onPlayingChange(false)
    })
    el.addEventListener('error', () => {
      if (el !== this.current) return
      const code = el.error?.code
      const map: Record<number, string> = {
        1: '播放被中止',
        2: '读取文件时出错',
        3: '解码失败（可能是未支持的编码）',
        4: '格式不支持或文件已损坏'
      }
      this.events.onError(code ? map[code] ?? `播放错误 ${code}` : '播放失败')
    })
  }

  /**
   * 懒建音频图。
   * AudioContext 必须在用户手势后创建/恢复，所以不在构造函数里建，而是等第一次
   * load/play。建图后补录此前保存的 EQ 与 preamp 设置，避免「上次调好的曲线不生效」。
   */
  private ensureGraph(): void {
    if (this.ctx) return
    const Ctor = window.AudioContext
    const ctx = new Ctor()
    this.ctx = ctx

    this.preamp = ctx.createGain()
    this.preamp.gain.value = 1
    this.master = ctx.createGain()
    this.master.gain.value = this.muted ? 0 : this.volume
    this.analyser = ctx.createAnalyser()
    this.analyser.fftSize = 1024
    this.analyser.smoothingTimeConstant = 0.78

    this.filters = EQ_FREQUENCIES.map((freq) => {
      const filter = ctx.createBiquadFilter()
      filter.type = 'peaking'
      filter.frequency.value = freq
      filter.Q.value = 1.1
      filter.gain.value = 0
      return filter
    })

    this.preamp.connect(this.filters[0])
    for (let i = 0; i < this.filters.length - 1; i += 1) {
      this.filters[i].connect(this.filters[i + 1])
    }
    this.filters[this.filters.length - 1].connect(this.master)
    this.master.connect(this.analyser)
    this.analyser.connect(ctx.destination)

    // 图是「第一次播放」才建的，而 EQ/前级设置在那之前就读进来了：
    // 这里补一次，否则用户上次调好的曲线要拖一下滑块才生效
    this.bands.forEach((gain, index) => this.applyBand(index, gain))
    this.preamp.gain.value = Math.pow(10, this.preampDb / 20)
  }

  private connectElement(el: MediaElement): void {
    this.ensureGraph()
    if (!this.ctx || !this.preamp) return
    if (this.sources.has(el)) return
    try {
      const source = this.ctx.createMediaElementSource(el)
      source.connect(this.preamp)
      this.sources.set(el, source)
      this.applyElementGain()
    } catch {
      // 元素已经连接过：忽略即可，音质链保持不变
    }
  }

  /**
   * 走 Web Audio 的元素由 master 增益控制音量；未接入图的元素退化为元素自身音量，
   * 两者只取其一，否则音量会被乘两次（0.5 实际听到 0.25）。
   */
  private applyElementGain(): void {
    const elements: MediaElement[] = [this.audioEl]
    if (this.videoEl) elements.push(this.videoEl)
    for (const el of elements) {
      const viaGraph = this.sources.has(el)
      el.volume = viaGraph ? 1 : this.volume
      el.muted = viaGraph ? false : this.muted
    }
  }

  /**
   * 注册/注销视频元素。视频页卸载时传 null；旧元素先 pause，避免声音继续。
   * 必须在 load(video) 之前调用，否则 load 会直接返回。
   */
  setVideoElement(el: HTMLVideoElement | null): void {
    if (this.videoEl === el) return
    if (this.videoEl) this.videoEl.pause()
    this.videoEl = el
    if (!el) return
    el.crossOrigin = 'anonymous'
    el.preload = 'auto'
    this.bind(el)
    this.applyElementGain()
  }

  /** 视频页离开后 <video> 会被卸载：播放器据此知道「现在没有画面可放」 */
  hasVideoElement(): boolean {
    return Boolean(this.videoEl)
  }

  /** 切换当前元素：先暂停旧的，再连图；事件层靠 current 过滤旧元素。 */
  private setCurrent(el: MediaElement): void {
    if (this.current === el) return
    this.current.pause()
    this.current = el
    this.connectElement(el)
  }

  /**
   * 加载并可选自动播放。
   * 视频必须已经通过 setVideoElement 注册；没有视频元素时直接返回，避免把视频
   * 塞进隐藏的 <audio> 里只有声音没画面。
   */
  async load(track: Track, autoplay = true): Promise<void> {
    const isVideo = track.kind === 'video'
    const el = isVideo ? this.videoEl : this.audioEl
    if (!el) return
    this.setCurrent(el)
    this.connectElement(el)
    el.src = mediaUrl(track.path)
    el.currentTime = 0
    if (this.ctx?.state === 'suspended') await this.ctx.resume()
    if (autoplay) {
      try {
        await el.play()
      } catch (err) {
        // 快速切歌时旧元素的 play() 会以 AbortError 结束，那不是播放失败
        if ((err as Error)?.name !== 'AbortError') this.events.onError((err as Error).message || '无法开始播放')
      }
    }
  }

  async play(): Promise<void> {
    this.connectElement(this.current)
    if (this.ctx?.state === 'suspended') await this.ctx.resume()
    try {
      await this.current.play()
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') this.events.onError((err as Error).message || '无法开始播放')
    }
  }

  pause(): void {
    this.current.pause()
  }

  /** 停止并释放当前元素的 src，避免持有文件句柄（Windows 上会阻止文件被移动/删除）。 */
  stop(): void {
    this.current.pause()
    this.current.removeAttribute('src')
    this.current.load()
  }

  /** 拖动进度：负数归零，已知时长时夹到 duration；元数据未就绪的 seek 异常直接忽略。 */
  seek(ms: number): void {
    const durationMs = (this.current.duration || 0) * 1000
    const safe = Number.isFinite(ms) ? Math.max(ms, 0) : 0
    const target = durationMs > 0 ? Math.min(safe, durationMs) : safe
    try {
      this.current.currentTime = target / 1000
    } catch {
      // 元数据未就绪时个别容器会拒绝 seek，等 loadedmetadata 后再跟随进度即可
    }
  }

  /** 设置音量（0–1）。已建图时走 master 平滑过渡，避免音量跳变爆音。 */
  setVolume(value: number): void {
    this.volume = Math.min(Math.max(value, 0), 1)
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.01)
    }
    this.applyElementGain()
  }

  /** 静音只动 master，不改元素 muted；这样取消静音能恢复原音量。 */
  setMuted(muted: boolean): void {
    this.muted = muted
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(muted ? 0 : this.volume, this.ctx.currentTime, 0.01)
    }
    this.applyElementGain()
  }

  setEqEnabled(enabled: boolean): void {
    this.eqEnabled = enabled
    this.bands.forEach((gain, index) => this.applyBand(index, gain))
  }

  /** 前级增益（dB → 线性）。图还没建时只记值，ensureGraph 会补上。 */
  setPreamp(db: number): void {
    this.preampDb = db
    if (!this.preamp || !this.ctx) return
    const gain = Math.pow(10, db / 20)
    this.preamp.gain.setTargetAtTime(gain, this.ctx.currentTime, 0.02)
  }

  /** 更新单段 EQ；`bands` 保存目标值，关闭 EQ 再打开时能恢复。 */
  setBand(index: number, db: number): void {
    this.bands[index] = db
    this.applyBand(index, db)
  }

  /**
   * 单段 EQ 应用。关闭 EQ 时把增益设 0 而不是断开滤波器：
   * 保持音频图结构稳定，切换时不会产生爆音/重建节点。
   */
  private applyBand(index: number, db: number): void {
    const filter = this.filters[index]
    if (!filter) return
    filter.gain.setTargetAtTime(this.eqEnabled ? db : 0, this.ctx?.currentTime ?? 0, 0.02)
  }

  getAnalyser(): AnalyserNode | null {
    return this.analyser
  }

  getElement(): MediaElement {
    return this.current
  }

  isPlaying(): boolean {
    return !this.current.paused && !this.current.ended
  }
}

export const engineEventsFactory = (): EngineEvents => ({
  onTime: () => undefined,
  onEnded: () => undefined,
  onPlayingChange: () => undefined,
  onError: () => undefined,
  onLoaded: () => undefined
})
