import './lyrics.css'
import { findActiveLine, type LyricLine } from '@shared/lrc'
import type { LyricsWindowConfig, LyricsWindowData } from '@shared/types'

const api = window.lyraLyrics
const stage = document.getElementById('stage') as HTMLDivElement
const currentEl = document.getElementById('current') as HTMLDivElement
const nextEl = document.getElementById('next') as HTMLDivElement
const metaEl = document.getElementById('meta') as HTMLDivElement
const hintEl = document.getElementById('hint') as HTMLDivElement
const bar = document.getElementById('bar') as HTMLSpanElement

let data: LyricsWindowData | null = null
let lines: LyricLine[] = []
let activeIndex = -2
let trackKey = ''
let dragging = false
let locked = false

/** 主界面每 200ms 推一帧，中间这段用本地时钟补上，字才不会像在跳格 */
function positionAt(now: number): number {
  if (!data) return 0
  if (!data.playing) return data.positionMs
  const drift = Math.min(1200, Math.max(0, now - data.sentAt))
  const pos = data.positionMs + drift
  return data.durationMs > 0 ? Math.min(pos, data.durationMs) : pos
}

function setConfig(config: LyricsWindowConfig): void {
  locked = config.locked
  stage.classList.toggle('is-locked', locked)
  document.body.style.setProperty('--fs', `${config.fontSize}px`)
  document.body.style.setProperty('--accent', config.accent)
  hintEl.textContent = '拖动移动 · 双击暂停 · 右键更多'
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
    currentEl.textContent = data.title ? `♪ ${data.title}` : 'Lyra'
    nextEl.textContent = data.title ? '没有歌词 · 把同名 .lrc 放在音频旁边' : '未在播放'
  }

  currentEl.classList.toggle('is-paused', !data.playing)
  const pct = data.durationMs > 0 ? Math.min(1, Math.max(0, pos / data.durationMs)) : 0
  bar.style.transform = `scaleX(${pct})`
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
  event.preventDefault()
  api.playPause()
})

stage.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  if (locked) return
  api.contextMenu()
})

api.ready()
void api.status().then((state) => {
  locked = state.locked
  stage.classList.toggle('is-locked', locked)
})
requestAnimationFrame(loop)
