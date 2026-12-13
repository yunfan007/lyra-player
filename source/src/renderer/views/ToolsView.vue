<script setup lang="ts">

/**
 * Lyra · ToolsView
 *
 * 工具视图：格式转码、任务队列、输出目录与 ffmpeg 能力说明。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, onMounted, ref, watch } from 'vue'
import type { TranscodeFormat, TranscodeOptions, Track } from '@shared/types'
import EmptyState from '../components/EmptyState.vue'
import { useSettingsStore } from '../stores/settings'
import { useTranscodeStore } from '../stores/transcode'
import { useUiStore } from '../stores/ui'
import { formatSize } from '@shared/media'

/**
 * 转码页：目标格式/码率/命名模板/冲突策略 + 任务队列。
 * 转码始终写到输出目录，绝不覆盖源文件；覆盖风险只在「目标目录同名文件」上，
 * 因此 overwrite 策略需要额外确认。
 */

const settings = useSettingsStore()
const transcode = useTranscodeStore()
const ui = useUiStore()

const pickerOpen = ref(false)
const pickerKeyword = ref('')
const pickerTracks = ref<Track[]>([])
const pickerSelected = ref<Set<number>>(new Set())
let pickerSeq = 0

const options = computed<TranscodeOptions>(() => settings.data.transcode)
const status = computed(() => transcode.status)

const formats: { value: TranscodeFormat; label: string; lossless?: boolean }[] = [
  { value: 'mp3', label: 'MP3（有损，通用）' },
  { value: 'm4a', label: 'M4A / AAC（有损，Apple 生态）' },
  { value: 'flac', label: 'FLAC（无损，体积大）', lossless: true },
  { value: 'wav', label: 'WAV（无损未压缩，体积最大）', lossless: true },
  { value: 'opus', label: 'Opus（有损，低码率优秀）' },
  { value: 'ogg', label: 'OGG Vorbis（有损）' },
  { value: 'mp4', label: 'MP4（仅视频重封装）' }
]

const lossless = computed(() => ['flac', 'wav'].includes(options.value.format))
const isVideoTarget = computed(() => options.value.format === 'mp4')

async function patch(patchValue: Partial<TranscodeOptions>): Promise<void> {
  await settings.update({ transcode: { ...options.value, ...patchValue } })
}

async function chooseOutput(): Promise<void> {
  const dir = await window.lyra.dialog.chooseOutput()
  if (dir) await patch({ outputDir: dir })
}

async function openPicker(): Promise<void> {
  pickerOpen.value = true
  pickerSelected.value = new Set(transcode.pending)
  await searchPicker()
}

async function searchPicker(): Promise<void> {
  const seq = ++pickerSeq
  try {
    const page = await window.lyra.library.query({
      search: pickerKeyword.value || undefined,
      kind: isVideoTarget.value ? 'video' : 'audio',
      limit: 800,
      sortBy: 'title',
      sortDir: 'asc'
    })
    if (seq === pickerSeq) pickerTracks.value = page.items
  } catch {
    if (seq === pickerSeq) pickerTracks.value = []
  }
}

function togglePick(id: number): void {
  const next = new Set(pickerSelected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  pickerSelected.value = next
}

function confirmPick(): void {
  transcode.pending = [...pickerSelected.value]
  pickerOpen.value = false
}

/** 入队前的前置校验：选曲 → 输出目录 → 覆盖确认，缺一步都不发任务。 */
async function start(): Promise<void> {
  if (!transcode.pending.length) {
    ui.flash('先选曲目：点「选择曲目」', 'warn')
    return
  }
  if (!options.value.outputDir) {
    ui.flash('还没选输出目录', 'warn')
    await chooseOutput()
    if (!options.value.outputDir) return
  }
  if (options.value.conflict === 'overwrite') {
    const ok = await window.lyra.dialog.confirm({
      title: '覆盖已有文件',
      message: `目标目录里同名文件会被覆盖，共 ${transcode.pending.length} 首。`,
      detail: '源文件不会被修改；覆盖的是输出目录中的目标文件，且无法撤销。',
      confirmLabel: '继续转码'
    })
    if (!ok) return
  }
  const res = await transcode.enqueue(transcode.pending)
  // 入队成功后清空待转列表，避免连点两次把同一批歌重复排进去
  if (res.accepted > 0) transcode.pending = []
  ui.flash(transcode.message, 'normal')
}

const queue = computed(() => transcode.jobs)

function statusBadge(status: string): { text: string; cls: string } {
  const map: Record<string, { text: string; cls: string }> = {
    queued: { text: '排队中', cls: '' },
    running: { text: '转码中', cls: 'badge-flat--ok' },
    done: { text: '完成', cls: 'badge-flat--ok' },
    failed: { text: '失败', cls: 'badge-flat--danger' },
    cancelled: { text: '已取消', cls: '' },
    refused: { text: '拒绝', cls: 'badge-flat--warn' }
  }
  return map[status] ?? { text: status, cls: '' }
}

watch(
  () => options.value.format,
  () => {
    if (pickerOpen.value) void searchPicker()
  }
)

onMounted(() => {
  if (!transcode.status) void transcode.load()
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">格式转码</div>
      <div class="toolbar-meta">
        <span
          v-if="status?.ffmpeg.available"
          class="badge-flat badge-flat--ok"
          :title="status.ffmpeg.version"
        >
          ffmpeg 就绪
        </span>
        <span v-else-if="!status" class="badge-flat">正在检测 ffmpeg</span>
        <span v-else class="badge-flat badge-flat--danger">ffmpeg 未就绪</span>
      </div>
      <div class="toolbar-spacer"></div>
      <button class="btn-lyra btn-lyra--sm" @click="openPicker">选择曲目</button>
      <button class="btn-lyra btn-lyra--sm" :disabled="!transcode.running" @click="transcode.cancelAll()">
        全部取消
      </button>
      <button class="btn-lyra btn-lyra--sm" @click="transcode.clear()">清理已完成</button>
      <button class="btn-lyra btn-lyra--sm btn-lyra--primary" :disabled="transcode.busy" @click="start">
        <i class="bi bi-play-fill"></i> 开始转码
      </button>
    </div>

    <div class="d-flex flex-grow-1" style="min-height: 0">
      <div class="flex-grow-1 d-flex flex-column" style="min-width: 0">
        <div class="px-4 py-2" style="font-size: 12px; color: var(--text-secondary); border-bottom: 1px solid var(--border)">
          已选 {{ transcode.pending.length }} 首 · 队列 {{ queue.length }} 项 · 完成 {{ transcode.finished }} · 失败/拒绝
          {{ transcode.failed }}
        </div>
        <div class="queue-scroll" style="flex: 1; min-height: 0; overflow: auto">
          <EmptyState
            v-if="!queue.length"
            glyph="bi bi-arrow-left-right"
            title="队列是空的"
            description="选曲目、定输出格式和目录，然后点「开始转码」。源文件永远不会被改写。"
          />
          <table v-else class="data-table queue-table">
            <thead>
              <tr>
                <th>曲目</th>
                <th class="col-out" style="width: 220px">输出</th>
                <th style="width: 120px">状态</th>
                <th style="width: 160px">进度</th>
                <th class="col-size num" style="width: 72px">体积</th>
                <th style="width: 64px"></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="job in queue" :key="job.id">
                <td>
                  <div>{{ job.title }}</div>
                  <div v-if="job.message" style="font-size: 11px; color: var(--warning)">{{ job.message }}</div>
                </td>
                <td class="col-out" style="color: var(--text-secondary)" :title="job.target">{{ job.target || '—' }}</td>
                <td>
                  <span class="badge-flat" :class="statusBadge(job.status).cls">{{ statusBadge(job.status).text }}</span>
                </td>
                <td>
                  <div class="progress"><span :style="{ width: `${Math.round(job.progress * 100)}%` }"></span></div>
                </td>
                <td class="col-size num">{{ job.sizeBytes ? formatSize(job.sizeBytes) : '—' }}</td>
                <td>
                  <button
                    v-if="['queued', 'running'].includes(job.status)"
                    class="btn-lyra btn-lyra--sm"
                    @click="transcode.cancel(job.id)"
                  >
                    取消
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <aside class="tools-aside">
        <div class="section-title" style="font-size: 14px">输出设置</div>

        <div class="field mt-3">
          <label>目标格式</label>
          <select
            class="form-select"
            style="height: 32px"
            :value="options.format"
            @change="patch({ format: ($event.target as HTMLSelectElement).value as TranscodeFormat })"
          >
            <option v-for="format in formats" :key="format.value" :value="format.value">{{ format.label }}</option>
          </select>
        </div>

        <template v-if="!lossless && !isVideoTarget">
          <div class="field mt-3">
            <label>码率（kbps）</label>
            <select
              class="form-select"
              style="height: 32px"
              :value="options.bitrate"
              @change="patch({ bitrate: Number(($event.target as HTMLSelectElement).value) as TranscodeOptions['bitrate'] })"
            >
              <option :value="128">128</option>
              <option :value="192">192</option>
              <option :value="256">256</option>
              <option :value="320">320</option>
            </select>
          </div>
        </template>

        <div class="field mt-3">
          <label>采样率</label>
          <select
            class="form-select"
            style="height: 32px"
            :value="options.sampleRate"
            :disabled="isVideoTarget"
            @change="patch({ sampleRate: Number(($event.target as HTMLSelectElement).value) as TranscodeOptions['sampleRate'] })"
          >
            <option :value="44100">44.1 kHz</option>
            <option :value="48000">48 kHz</option>
            <option :value="96000">96 kHz</option>
          </select>
          <span v-if="options.format === 'opus'" style="font-size: 11px; color: var(--text-disabled)">
            Opus 编码器只支持 48 kHz 系列，实际输出会重采样到 48 kHz
          </span>
        </div>

        <div class="field mt-3">
          <label>声道</label>
          <select
            class="form-select"
            style="height: 32px"
            :value="options.channels"
            :disabled="isVideoTarget"
            @change="patch({ channels: ($event.target as HTMLSelectElement).value as TranscodeOptions['channels'] })"
          >
            <option value="keep">保持原样</option>
            <option value="stereo">立体声</option>
            <option value="mono">单声道</option>
          </select>
        </div>

        <div class="field mt-3">
          <label>命名模板</label>
          <input
            type="text"
            :value="options.template"
            @change="patch({ template: ($event.target as HTMLInputElement).value })"
          />
          <span style="font-size: 11px; color: var(--text-disabled)">可用 {artist} {album} {track} {title}</span>
        </div>

        <div class="field mt-3">
          <label>文件冲突</label>
          <select
            class="form-select"
            style="height: 32px"
            :value="options.conflict"
            @change="patch({ conflict: ($event.target as HTMLSelectElement).value as TranscodeOptions['conflict'] })"
          >
            <option value="skip">跳过已存在</option>
            <option value="rename">自动改名</option>
            <option value="overwrite">覆盖（需确认）</option>
          </select>
        </div>

        <div class="field mt-3">
          <label>输出目录</label>
          <div class="d-flex gap-2">
            <input type="text" readonly :value="options.outputDir || '未选择'" style="flex: 1" />
            <button class="btn-lyra btn-lyra--sm" @click="chooseOutput">选择</button>
          </div>
        </div>

        <div class="mt-4" style="font-size: 11px; color: var(--text-secondary); line-height: 1.8">
          加密/受保护格式（ncm、qmc、mflac、kgm、kwm 等）不会转码，也不会解密，命中直接拒绝。
        </div>
      </aside>
    </div>

    <div v-if="pickerOpen" class="modal-layer" @click.self="pickerOpen = false">
      <div class="dialog dialog--picker">
        <div class="dialog-head">
          <span>选择曲目（{{ pickerSelected.size }}）</span>
          <button class="icon-btn" @click="pickerOpen = false"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="dialog-body" style="padding: 0; gap: 0">
          <div class="p-3 d-flex gap-2" style="border-bottom: 1px solid var(--border)">
            <div class="search-box" style="flex: 1; width: auto">
              <i class="bi bi-search"></i>
              <input v-model="pickerKeyword" type="text" placeholder="按标题 / 艺术家过滤" @input="searchPicker" />
            </div>
          </div>
          <div style="flex: 1; overflow: auto">
            <table class="data-table">
              <tbody>
                <tr v-for="track in pickerTracks" :key="track.id" @click="togglePick(track.id)">
                  <td style="width: 32px">
                    <input type="checkbox" :checked="pickerSelected.has(track.id)" @click.stop="togglePick(track.id)" />
                  </td>
                  <td>{{ track.title }}</td>
                  <td style="color: var(--text-secondary); width: 160px">{{ track.artist || '—' }}</td>
                  <td style="width: 72px" class="num">{{ track.codec }}</td>
                </tr>
              </tbody>
            </table>
            <div v-if="!pickerTracks.length" class="p-4" style="color: var(--text-secondary); font-size: 12px">
              没有可转码的曲目。视频容器目标请先在视频页入库。
            </div>
          </div>
        </div>
        <div class="dialog-foot">
          <button class="btn-lyra" @click="pickerOpen = false">取消</button>
          <button class="btn-lyra btn-lyra--primary" @click="confirmPick">确定（{{ pickerSelected.size }}）</button>
        </div>
      </div>
    </div>
  </div>
</template>
