<script setup lang="ts">

/**
 * Lyra · Spectrum
 *
 * 频谱可视化：从 Web Audio AnalyserNode 取样并绘制柱状频谱，页面隐藏时暂停绘制。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{ analyser: AnalyserNode | null; bars?: number; active?: boolean }>(),
  { bars: 28, active: true }
)

const canvas = ref<HTMLCanvasElement | null>(null)
let frame = 0
let data: Uint8Array | null = null
let color = '#e0a458'
let colorAge = 0
let observer: ResizeObserver | null = null

/** 主题/强调色换过之后颜色会变：隔一段时间重读一次，不必每帧都 getComputedStyle */
function refreshPalette(): void {
  const styles = getComputedStyle(document.documentElement)
  color = styles.getPropertyValue('--primary').trim() || '#e0a458'
}

function resize(): void {
  const el = canvas.value
  if (!el) return
  const dpr = window.devicePixelRatio || 1
  const rect = el.getBoundingClientRect()
  el.width = Math.max(1, Math.floor(rect.width * dpr))
  el.height = Math.max(1, Math.floor(rect.height * dpr))
  refreshPalette()
  draw()
}

function draw(): void {
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  const el = canvas.value
  if (!el) return
  const ctx = el.getContext('2d')
  if (!ctx) return
  const { width, height } = el
  const analyser = props.analyser
  ctx.clearRect(0, 0, width, height)

  if (!analyser || !props.active) {
    ctx.fillStyle = 'rgba(255,255,255,0.06)'
    ctx.fillRect(0, height - 2, width, 2)
    return
  }

  if (!data || data.length !== analyser.frequencyBinCount) {
    data = new Uint8Array(analyser.frequencyBinCount)
  }
  const target = data as unknown as Parameters<AnalyserNode['getByteFrequencyData']>[0]
  analyser.getByteFrequencyData(target)

  const count = Math.max(
    6,
    Math.min(props.bars, Math.floor(width / ((window.devicePixelRatio || 1) * 7)))
  )
  const step = Math.max(1, Math.floor(target.length / count / 1.6))
  const barWidth = width / count
  if (colorAge++ % 60 === 0) refreshPalette()

  for (let i = 0; i < count; i += 1) {
    let sum = 0
    for (let j = 0; j < step; j += 1) sum += target[i * step + j] ?? 0
    const value = sum / step / 255
    const barHeight = Math.max(2 * (window.devicePixelRatio || 1), value * height)
    ctx.fillStyle = color
    ctx.globalAlpha = 0.35 + value * 0.65
    ctx.fillRect(i * barWidth + barWidth * 0.18, height - barHeight, barWidth * 0.64, barHeight)
  }
  ctx.globalAlpha = 1
  // 暂停/没有频谱数据时不再 60fps 空转
  frame = requestAnimationFrame(draw)
}

watch(
  () => [props.analyser, props.active] as const,
  ([analyser, active]) => {
    data = null
    if (!analyser || !active) {
      if (frame) cancelAnimationFrame(frame)
      frame = 0
      draw()
      return
    }
    if (!frame) frame = requestAnimationFrame(draw)
  }
)

onMounted(() => {
  resize()
  observer = new ResizeObserver(resize)
  if (canvas.value) observer.observe(canvas.value)
  window.addEventListener('resize', resize)
  if (props.analyser && props.active) frame = requestAnimationFrame(draw)
})

onBeforeUnmount(() => {
  if (frame) cancelAnimationFrame(frame)
  observer?.disconnect()
  window.removeEventListener('resize', resize)
})
</script>

<template>
  <canvas ref="canvas" class="spectrum-canvas"></canvas>
</template>

<style scoped lang="scss">
.spectrum-canvas {
  width: 100%;
  height: 100%;
  display: block;
}
</style>

