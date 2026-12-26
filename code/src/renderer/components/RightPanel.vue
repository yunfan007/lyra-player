<script setup lang="ts">

/**
 * Lyra · RightPanel
 *
 * 右侧信息栏：当前播放曲目、歌词、队列与频谱之间的切换容器。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed } from 'vue'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useLibraryStore } from '../stores/library'
import { useUiStore } from '../stores/ui'
import { useExtensionStore } from '../stores/extensions'
import { EQ_FREQUENCIES, EQ_PRESETS, eqPresetLabel } from '@shared/constants'
import { coverUrl, formatBitrate, formatDuration, formatSize } from '@shared/media'
import Spectrum from './Spectrum.vue'
import LyricPanel from './LyricPanel.vue'

const player = usePlayerStore()
const settings = useSettingsStore()
const library = useLibraryStore()
const ui = useUiStore()
const extensions = useExtensionStore()

const tabs = [
  { key: 'lyrics', label: '歌词' },
  { key: 'info', label: '信息' },
  { key: 'queue', label: '队列' },
  { key: 'sound', label: '声音' }
] as const

const active = defineModel<string>('tab', { default: 'lyrics' })

const cover = computed(() => coverUrl(player.current?.coverHash ?? player.current?.posterHash))
const analyser = computed(() => player.getEngine()?.getAnalyser() ?? null)

/** 内置预设 + 扩展注册的预设；扩展键形如 ext:<extId>:<id>，直接存进 settings.eqPreset */
const presetOptions = computed(() => [
  ...Object.keys(EQ_PRESETS).map((name) => ({ value: name, label: eqPresetLabel(name) })),
  ...extensions.eqPresets.map((preset) => ({ value: preset.key, label: `${preset.name} · 扩展` }))
])

/** 手动拖任一频段就切到「自定义」，避免界面还显示某个预设名却已不是预设曲线。 */
function setBand(index: number, event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  const bands = [...settings.data.eqBands]
  bands[index] = value
  settings.updateLazy({ eqBands: bands, eqPreset: 'custom' })
  player.getEngine()?.setBand(index, value)
}

function applyPreset(name: string): void {
  if (name === 'custom') return
  const builtin = EQ_PRESETS[name]
  const custom = builtin ? null : extensions.eqPresets.find((preset) => preset.key === name)
  if (!builtin && !custom) return
  const bands = [...(builtin ?? custom!.bands)]
  const preamp = custom ? custom.preamp : null
  if (preamp === null) void settings.update({ eqBands: bands, eqPreset: name })
  else void settings.update({ eqBands: bands, eqPreset: name, eqGain: preamp })
  bands.forEach((gain, index) => player.getEngine()?.setBand(index, gain))
  if (preamp !== null) player.getEngine()?.setPreamp(preamp)
}

function setPreamp(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  settings.updateLazy({ eqGain: value })
  player.getEngine()?.setPreamp(value)
}

function toggleEq(): void {
  const next = !settings.data.eqEnabled
  void settings.update({ eqEnabled: next })
  player.getEngine()?.setEqEnabled(next)
}

function revealTrack(): void {
  if (player.current?.path) void window.lyra.shell.reveal(player.current.path)
}

function queueMenu(event: MouseEvent, trackId: number, index: number): void {
  ui.openMenu(event.clientX, event.clientY, [
    { label: '播放这首', action: () => void player.playList(player.queue, index) },
    { label: '下一首播放', action: () => player.enqueueNext(player.queue[index]) },
    { separator: true, label: '' },
    { label: '从队列移除', danger: true, action: () => player.removeFromQueue(trackId, index) }
  ])
}
</script>

<template>
  <aside class="right-panel">
    <div class="tabs" style="padding: 0 var(--space-4)">
      <button
        v-for="tab in tabs"
        :key="tab.key"
        class="tab"
        :class="{ 'is-active': active === tab.key }"
        style="flex: 1"
        @click="active = tab.key"
      >
        {{ tab.label }}
      </button>
    </div>

    <div class="right-panel-body">
      <template v-if="active === 'lyrics'">
        <LyricPanel />
      </template>

      <template v-else-if="active === 'info'">
        <div v-if="player.current" style="padding: var(--space-6)">
          <div class="cover" :class="{ 'is-empty': !cover }" style="width: 100%; aspect-ratio: 1 / 1; border-radius: 6px">
            <img v-if="cover" :src="cover" alt="" />
            <i v-else class="bi bi-music-note-beamed" style="font-size: 32px"></i>
          </div>
          <div class="mt-4" style="font-size: 16px; font-weight: 600">{{ player.current.title }}</div>
          <div style="color: var(--text-secondary); font-size: 12px">
            {{ player.current.artist || '未知艺术家' }} · {{ player.current.album || '未知专辑' }}
          </div>

          <table class="data-table mt-4" style="font-size: 12px">
            <tbody>
              <tr><td style="color: var(--text-secondary); width: 84px">格式</td><td>{{ player.current.codec || '—' }}</td></tr>
              <tr v-if="player.current.decoderName">
                <td style="color: var(--text-secondary)">解码</td>
                <td>{{ player.current.decoderName }}</td>
              </tr>
              <tr><td style="color: var(--text-secondary)">时长</td><td>{{ formatDuration(player.current.durationMs) }}</td></tr>
              <tr><td style="color: var(--text-secondary)">采样率</td><td>{{ player.current.sampleRate ? `${player.current.sampleRate} Hz` : '—' }}</td></tr>
              <tr><td style="color: var(--text-secondary)">码率</td><td>{{ formatBitrate(player.current.bitrate) }}</td></tr>
              <tr><td style="color: var(--text-secondary)">声道</td><td>{{ player.current.channels ?? '—' }}</td></tr>
              <tr><td style="color: var(--text-secondary)">大小</td><td>{{ formatSize(player.current.size) }}</td></tr>
              <tr><td style="color: var(--text-secondary)">播放次数</td><td>{{ player.current.playCount }}</td></tr>
            </tbody>
          </table>

          <div class="mt-4" style="font-size: 11px; color: var(--text-secondary); word-break: break-all">
            {{ player.current.path }}
          </div>
          <div class="d-flex gap-2 mt-3">
            <button class="btn-lyra btn-lyra--sm" @click="revealTrack">
              <i class="bi bi-folder2-open"></i> 在文件夹中显示
            </button>
            <button
              class="btn-lyra btn-lyra--sm"
              :class="{ 'btn-lyra--primary': player.current.favorite }"
              @click="library.toggleFavorite(player.current)"
            >
              <i class="bi" :class="player.current.favorite ? 'bi-heart-fill' : 'bi-heart'"></i>
              {{ player.current.favorite ? '已收藏' : '收藏' }}
            </button>
          </div>
        </div>
        <div v-else class="lyric-empty">没有正在播放的曲目</div>
      </template>

      <template v-else-if="active === 'queue'">
        <div v-if="player.queue.length" style="padding: var(--space-3) 0">
          <div class="d-flex align-items-center justify-content-between px-4 py-2">
            <span style="font-size: 11px; color: var(--text-disabled)">
              共 {{ player.queue.length }} 首 · 第 {{ player.index + 1 }} 首
            </span>
            <button class="btn-lyra btn-lyra--sm btn-lyra--ghost" @click="player.clearQueue()">
              <i class="bi bi-x-circle"></i> 清空
            </button>
          </div>
          <button
            v-for="(track, index) in player.queue"
            :key="`${track.id}-${index}`"
            class="nav-item"
            :style="{ height: '28px', borderRadius: '0', paddingLeft: '16px' }"
            :class="{ 'is-active': index === player.index }"
            @click="player.playList(player.queue, index)"
            @contextmenu.prevent="queueMenu($event, track.id, index)"
          >
            <span class="text-secondary" style="width: 18px; font-size: 11px">{{ index + 1 }}</span>
            <span class="flex-grow-1 text-truncate">{{ track.title }}</span>
            <span style="font-size: 11px; color: var(--text-disabled)">{{ formatDuration(track.durationMs) }}</span>
          </button>
        </div>
        <div v-else class="lyric-empty">队列是空的。双击曲库里的歌开始播放。</div>
      </template>

      <template v-else>
        <div style="padding: var(--space-5)">
          <div style="height: 96px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px">
            <Spectrum :analyser="analyser" :bars="40" :active="player.playing" />
          </div>

          <div class="d-flex align-items-center justify-content-between mt-4">
            <label class="switch">
              <input type="checkbox" :checked="settings.data.eqEnabled" @change="toggleEq" />
              <span>启用均衡器</span>
            </label>
            <select
              class="form-select form-select-sm"
              style="width: 120px; height: 28px"
              :value="settings.data.eqPreset"
              @change="applyPreset(($event.target as HTMLSelectElement).value)"
            >
              <option value="custom">自定义</option>
              <option v-for="item in presetOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
              <option
                v-if="settings.data.eqPreset !== 'custom' && !presetOptions.some((item) => item.value === settings.data.eqPreset)"
                :value="settings.data.eqPreset"
                disabled
              >
                已移除的预设
              </option>
            </select>
          </div>

          <div class="eq-panel mt-3" style="gap: 6px; padding: var(--space-4) var(--space-2)">
            <div v-for="(freq, index) in EQ_FREQUENCIES" :key="freq" class="eq-band">
              <input
                type="range"
                min="-12"
                max="12"
                step="1"
                :value="settings.data.eqBands[index]"
                :disabled="!settings.data.eqEnabled"
                @input="setBand(index, $event)"
              />
              <span>{{ freq >= 1000 ? `${freq / 1000}k` : freq }}</span>
            </div>
          </div>

          <div class="field mt-4">
            <label>前级增益 {{ settings.data.eqGain }} dB</label>
            <input
              class="slider"
              type="range"
              min="-12"
              max="12"
              step="1"
              :value="settings.data.eqGain"
              @input="setPreamp"
            />
          </div>
        </div>
      </template>
    </div>
  </aside>
</template>
