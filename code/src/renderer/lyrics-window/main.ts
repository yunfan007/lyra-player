import './lyrics.css'
import { findActiveLine, type LyricLine } from '@shared/lrc'
import type { LyricsWindowConfig, LyricsWindowData } from '@shared/types'

const api = window.lyraLyrics
const stage = document.getElementById('stage') as HTMLDivElement
const currentEl = document.getElementById('current') as HTMLDivElement
const nextEl = document.getElementById('next') as HTMLDivElement
const metaEl = document.getElementById('meta') as HTMLDivElement
const hintEl = document.getElementById('hint') as HTMLDivElement
const controlsEl = document.getElementById('controls') as HTMLDivElement
const prevEl = document.getElementById('prev') as HTMLButtonElement
const playEl = document.getElementById('play') as HTMLButtonElement
const nextElBtn = document.getElementById('next') as HTMLButtonElement
const playIcon = document.querySelector('#play-icon') as SVGPathElement
const seekEl = document.getElementById('seek') as HTMLInputElement
const elapsedEl = document.getElementById('elapsed') as HTMLSpanElement
const totalEl = document.getElementById('total') as HTMLSpanElement

const PLAY_PATH = 'M4 2l10 6-10 6V2z'
const PAUSE_PATH = 'M3 2h3v12H3V2zm7 0h3v12h-3V2z'

let data: LyricsWindowData | null = null
let lines: LyricLine[] = []
let activeIndex = -2
let trackKey = ''
let dragging = false
let locked = false
let seeking = false

/** 主界面每 200ms 推一帧，中间这段用本地时钟补上，字才不会像在跳格 */
function positionAt(now: number): number {
  if (!data) return 0
  if (!data.playing) return data.positionMs
  const drift = Math.min(1200, Math.max(0, now - data.sentAt))
  const pos = data.positionMs + drift
  return data.durationMs > 0 ? Math.min(pos, data.durationMs) : pos
}

function formatTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * 进度条不是装饰：拖动时先本地预览，松手才把 seek 交给主界面。
 * 如果不设 seeking 锁，主界面 200ms 一帧的 position 会把滑块不断拽回去。
 */
function paintProgress(pos: number): void {
  const duration = data?.durationMs ?? 0
  const shown = seeking ? Number(seekEl.value) / 1000 * duration : pos
  const pct = duration > 0 ? Math.min(1, Math.max(0, shown / duration)) : 0
  seekEl.style.setProperty('--pct', `${pct * 100}%`)
  if (!seeking) seekEl.value = String(Math.round(pct * 1000))
  elapsedEl.textContent = formatTime(shown)
  totalEl.textContent = formatTime(duration)
  seekEl.disabled = duration <= 0
}

function paintControls(): void {
  const playing = Boolean(data?.playing)
  playIcon.setAttribute('d', playing ? PAUSE_PATH : PLAY_PATH)
  playEl.title = playing ? '暂停' : '播放'
  playEl.setAttribute('aria-label', playing ? '暂停' : '播放')
}

function setConfig(config: LyricsWindowConfig): void {
  locked = config.locked
  stage.classList.toggle('is-locked', locked)
  document.body.style.setProperty('--fs', `${config.fontSize}px`)
  document.body.style.setProperty('--accent', config.accent)
  // 锁定后整窗鼠标穿透，右键菜单和拖动都不可用；必须把「怎么解锁」直接写在窗口上，
  // 否则用户只能退出程序。Esc 是窗口仍有键盘焦点时的兜底，Ctrl+Alt+L 是全局兜底。
  hintEl.textContent = locked
    ? '已锁定 · Esc 解锁 · Ctrl+Alt+L 切换'
    : '拖动移动 · 双击暂停 · 右键更多'
}

function paintMeta(): void {
  if (!data?.title) {
    metaEl.textContent = ''
    return
  }
  metaEl.textContent = data.artist ? `${data.title} · ${data.artist}` : data.title
}

function paintLine(): void {
  if (!data) return
  const pos = positionAt(Date.now())

  if (data.plain) {
    if (activeIndex !== -3) {
      activeIndex = -3
      currentEl.classList.add('is-plain')
      currentEl.textContent = data.plain
      nextEl.textContent = ''
    }
  } else if (lines.length) {
    const index = findActiveLine(lines, pos)
    if (index !== activeIndex) {
      activeIndex = index
      currentEl.classList.remove('is-plain')
      currentEl.textContent = index >= 0 ? lines[index].text || '♪' : '♪'
      nextEl.textContent = index + 1 < lines.length ? lines[index + 1].text : ''
    }
  } else if (activeIndex !== -4) {
    activeIndex = -4
    currentEl.classList.remove('is-plain')
    // 没抓到时轴歌词不代表出错：纯音乐、未匹配的 LRC 都走这个分支。
    // 不要把「没有歌词」甩给用户，直接用曲名 + 一句可读的欣赏提示。
    currentEl.textContent = data.title ? `♪ ${data.title}` : '纯音乐 · 请欣赏'
    nextEl.textContent = data.title ? '纯音乐 · 请欣赏' : '选一首歌，让桌面有声音'
  }

  currentEl.classList.toggle('is-paused', !data.playing)
  paintProgress(pos)
  paintControls()
}

function loop(): void {
  paintLine()
  requestAnimationFrame(loop)
}

api.onData((payload) => {
  const key = `${payload.trackId ?? 'none'}`
  data = payload
  if (key !== trackKey) {
    // 换歌：清掉上一首的判定，否则「同一个行号」会被误认为不用重画
    trackKey = key
    lines = Array.isArray(payload.lines) ? payload.lines : []
    activeIndex = -2
    seeking = false
    paintMeta()
  } else if (Array.isArray(payload.lines)) {
    // 歌词可能比播放状态晚到，也可能在同一首里被扩展补上/撤掉：以主进程这一帧为准
    const changed =
      payload.lines.length !== lines.length ||
      payload.lines.some((line, index) => line.timeMs !== lines[index]?.timeMs || line.text !== lines[index]?.text)
    if (changed) {
      lines = payload.lines
      activeIndex = -2
    }
  }
  paintLine()
})

api.onConfig((config) => setConfig(config))

// ---------- 交互 ----------
// 用 pointer capture：鼠标拖到窗口外面再松开，pointerup 也会回到这里，
// 否则主进程的拖动定时器要一直追着光标跑，直到你再点一下。
stage.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || locked) return
  dragging = true
  stage.classList.add('is-dragging')
  try {
    stage.setPointerCapture(event.pointerId)
  } catch {
    // 个别环境不支持捕获，仍有 window 的 mouseup / blur 兜底
  }
  api.dragStart()
})

function stopDrag(): void {
  if (!dragging) return
  dragging = false
  stage.classList.remove('is-dragging')
  api.dragEnd()
}

window.addEventListener('pointerup', stopDrag)
window.addEventListener('pointercancel', stopDrag)
window.addEventListener('mouseup', stopDrag)
window.addEventListener('blur', stopDrag)

stage.addEventListener('dblclick', (event) => {
  if (locked) return
  // 双击播放/进度条不应再冒泡成「整窗双击暂停」，否则一次双击会切三次。
  if (event.target instanceof Element && event.target.closest('#controls')) return
  event.preventDefault()
  api.playPause()
})

stage.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  if (locked) return
  if (event.target instanceof Element && event.target.closest('#controls')) return
  api.contextMenu()
})

// 控件区不能触发整窗拖动：按钮和进度条上的 pointerdown 到此为止。
controlsEl.addEventListener('pointerdown', (event) => event.stopPropagation())
prevEl.addEventListener('click', () => api.prev())
nextElBtn.addEventListener('click', () => api.next())
playEl.addEventListener('click', () => api.playPause())

seekEl.addEventListener('input', () => {
  seeking = true
  const duration = data?.durationMs ?? 0
  const shown = duration > 0 ? (Number(seekEl.value) / 1000) * duration : 0
  const pct = duration > 0 ? shown / duration : 0
  seekEl.style.setProperty('--pct', `${Math.min(1, Math.max(0, pct)) * 100}%`)
  elapsedEl.textContent = formatTime(shown)
})
seekEl.addEventListener('change', () => {
  const duration = data?.durationMs ?? 0
  const target = duration > 0 ? (Number(seekEl.value) / 1000) * duration : 0
  seeking = false
  if (duration > 0) api.seek(target)
})

// 锁定后鼠标事件全部穿透，但窗口如果还持有键盘焦点，Esc 必须能把锁定解除。
// 这里只处理 Esc，不重复处理 Ctrl+Alt+L：后者是主进程的全局快捷键，
// 两边同时响应会把「解锁」又切回「锁定」。
window.addEventListener('keydown', (event) => {
  if (!locked || event.key !== 'Escape') return
  event.preventDefault()
  void api.setLocked(false)
})

api.ready()
void api.status().then((state) => {
  locked = state.locked
  stage.classList.toggle('is-locked', locked)
})
requestAnimationFrame(loop)
