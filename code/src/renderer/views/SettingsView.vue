<script setup lang="ts">

/**
 * Lyra · SettingsView
 *
 * 设置视图：外观、播放、曲库、转码、扩展、歌词、关于等分区的表单与即时保存。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import type { AppSettings, ExtensionInfo } from '@shared/types'
import { useSettingsStore } from '../stores/settings'
import { useLibraryStore } from '../stores/library'
import { useExtensionStore } from '../stores/extensions'
import { useTranscodeStore } from '../stores/transcode'
import { useDesktopLyricsStore } from '../stores/desktop-lyrics'
import { useEducationStore } from '../stores/education'
import { useUiStore } from '../stores/ui'
import { basename } from '@shared/media'
import { eqPresetLabel } from '@shared/constants'

const settings = useSettingsStore()
const library = useLibraryStore()
const extensions = useExtensionStore()
const transcode = useTranscodeStore()
const desktopLyrics = useDesktopLyricsStore()
const education = useEducationStore()
const ui = useUiStore()
const route = useRoute()

const tabs = [
  { key: 'appearance', label: '外观' },
  { key: 'library', label: '曲库' },
  { key: 'sound', label: '声音' },
  { key: 'education', label: '教育模式' },
  { key: 'transcode', label: '转码' },
  { key: 'extensions', label: '扩展' },
  { key: 'about', label: '关于' }
] as const

const active = ref<string>(route.query.tab === 'education' ? 'education' : 'appearance')
const info = ref<Awaited<ReturnType<typeof window.lyra.app.info>> | null>(null)
const expanded = ref<string>('')

/** 权限的短标签：设置页空间有限，悬停 title 给完整说明 */
const PERMISSION_LABELS: Record<string, string> = {
  'library:read': '曲库读取',
  'player:control': '播放控制',
  'player:events': '播放事件',
  'ui:command': '菜单命令',
  'ui:track': '曲目菜单',
  theme: '主题',
  'lyrics:provide': '歌词提供',
  'format:provide': '类型解析',
  'source:provide': '音源提供',
  'audio:eq': '均衡器预设',
  network: '网络代理'
}
function permissionLabel(permission: string): string {
  return PERMISSION_LABELS[permission] ?? permission
}

/** 声音页当前预设可能是扩展注册的 ext:<id>:<id>，不能直接交给内置预设标签函数 */
const eqPresetSummary = computed(() => {
  const key = settings.data.eqPreset
  if (!key.startsWith('ext:')) return eqPresetLabel(key)
  const preset = extensions.eqPresets.find((item) => item.key === key)
  return preset ? `${preset.name}（扩展预设）` : '扩展预设（已停用或已卸载）'
})

const shortcuts = [
  ['空格', '播放 / 暂停'],
  ['Ctrl + O', '添加音乐文件夹'],
  ['Ctrl + F', '搜索'],
  ['Ctrl + T', '格式转码'],
  ['Ctrl + L', '定位当前播放'],
  ['Ctrl + ,', '设置'],
  ['Ctrl + ← / →', '上一首 / 下一首'],
  ['Ctrl + ↑ / ↓', '音量 ±5%'],
  ['Ctrl + Alt + D', '打开 / 关闭桌面歌词（全局）'],
  ['Ctrl + Alt + L', '锁定桌面歌词，鼠标穿透（全局）'],
  ['← / →', '快退 / 快进 5 秒'],
  ['Esc', '关闭菜单 / 退出剧场模式']
]

/**
 * 关于页「开发单位」信息。
 * 依据《Dfrisc俱乐部基本纲要》第九百四十八条（团体作品应署明团体名称）
 * 与第九百五十条（开放公布应注明开放条款与署名）：Lyra 以单位名义署名，不列个人或开发组。
 */
const DEV_TEAM: [string, string][] = [
  ['开发单位', 'Dfrisc 俱乐部科技工作团'],
  ['项目主页', 'github.com/yunfan007/lyra-player'],
  ['问题反馈', 'github.com/yunfan007/lyra-player/issues'],
  ['许可协议', 'Dfrisc 开放内容协议（DOCA）1.0'],
  ['版权声明', '© 2026 Dfrisc 俱乐部科技工作团 · 依 DOCA v1.0 授权使用']
]

/** 关于页「致谢」：运行 Lyra 所依赖的主要开源组件与工具，按用途归类 */
const THANKS: [string, string][] = [
  ['Electron · Chromium · Node.js', '桌面运行时'],
  ['Vue 3 · TypeScript · Vite', '渲染层界面与构建'],
  ['better-sqlite3', '本地曲库与设置存储'],
  ['music-metadata', '音频标签解析'],
  ['FFmpeg · ffprobe', '转码、媒体探测与解析兜底'],
  ['Rust', '原生安装器与卸载器'],
  ['zod', '清单与数据校验']
]

async function update(patch: Partial<AppSettings>): Promise<void> {
  try {
    await settings.update(patch)
  } catch (err) {
    ui.flash((err as Error).message || '设置保存失败', 'error')
  }
}

async function setEducationEnabled(enabled: boolean): Promise<void> {
  try {
    await settings.update({ educationMode: { enabled } })
    ui.toast(
      enabled ? '已开启：下次启动直接进入大屏音频界面' : '已关闭：下次启动进入普通播放器界面',
      'normal'
    )
  } catch (err) {
    ui.flash((err as Error).message || '设置保存失败', 'error')
  }
}

/** 右栏开关：界面状态与「下次启动还这样」一次做完 */
function toggleRightPanel(visible: boolean): void {
  ui.rightPanel = visible
  void update({ rightPanel: visible })
}

async function openDefaultApps(): Promise<void> {
  await window.lyra.app.openDefaultApps()
}

async function removeFolder(path: string): Promise<void> {
  const ok = await window.lyra.dialog.confirm({
    title: '移除扫描目录',
    message: '把这个目录从扫描列表移除？',
    detail: '不会删除磁盘文件。',
    confirmLabel: '移除'
  })
  if (!ok) return
  try {
    await library.removeFolder(path)
  } catch (err) {
    ui.flash((err as Error).message || '移除目录失败', 'error')
  }
}

async function clearLibrary(): Promise<void> {
  const ok = await window.lyra.dialog.confirm({
    title: '清空曲库',
    message: '清空所有索引记录？',
    detail: '只清空数据库与歌单条目，磁盘上的文件不受影响。清空后需要重新扫描。',
    confirmLabel: '清空'
  })
  if (!ok) return
  try {
    await window.lyra.library.clear()
    await library.bootstrap()
    await library.load()
    await library.loadAlbums()
    await library.loadArtists()
    ui.flash('曲库已清空，重新扫描可恢复', 'normal')
  } catch (err) {
    ui.flash((err as Error).message || '清空曲库失败', 'error')
  }
}

async function toggleExtension(ext: ExtensionInfo): Promise<void> {
  try {
    await extensions.toggle(ext.id, !ext.enabled)
  } catch (err) {
    ui.flash((err as Error).message || '切换扩展失败', 'error')
  }
}

function onThemeChange(value: string): void {
  if (!value) {
    extensions.clearTheme()
    return
  }
  const [extId, id] = value.split('::')
  const theme = extensions.themes.find((item) => item.extId === extId && item.id === id)
  if (theme) extensions.applyTheme(theme)
}

async function importExtension(): Promise<void> {
  try {
    const res = await extensions.import()
    ui.flash(res.message, res.ok ? 'normal' : 'warn')
  } catch (err) {
    ui.flash((err as Error).message || '导入扩展失败', 'error')
  }
}

async function pickOutputDir(): Promise<void> {
  const dir = await window.lyra.dialog.chooseOutput()
  if (dir) await update({ transcode: { ...settings.data.transcode, outputDir: dir } })
}

async function removeExtension(ext: ExtensionInfo): Promise<void> {
  const ok = await window.lyra.dialog.confirm({
    title: '卸载扩展',
    message: `卸载「${ext.name}」？`,
    detail: '会删除扩展目录，不影响曲库。',
    confirmLabel: '卸载'
  })
  if (!ok) return
  try {
    await extensions.remove(ext.id)
  } catch (err) {
    ui.flash((err as Error).message || '卸载扩展失败', 'error')
  }
}

const canUseTranscode = computed(() => transcode.status?.ffmpeg.available ?? false)

/** 把原生模块返回的采样率/位深/声道压成一行；设备名可能为空，用“默认输出设备”兜底。 */
const audioSummary = computed(() => {
  const audio = info.value?.audio
  if (!audio?.available) return '不可用'
  const spec = [
    audio.sampleRate ? `${(audio.sampleRate / 1000).toFixed(1)} kHz` : '',
    audio.bitsPerSample ? `${audio.bitsPerSample} bit` : '',
    audio.channels ? `${audio.channels} 声道` : ''
  ]
    .filter(Boolean)
    .join(' · ')
  const name = audio.name || '默认输出设备'
  return spec ? `${name} · ${spec}` : name
})

onMounted(async () => {
  try {
    info.value = await window.lyra.app.info()
  } catch {
    info.value = null
  }
  try {
    await extensions.load()
  } catch (err) {
    ui.flash((err as Error).message || '读取扩展失败', 'error')
  }
  try {
    if (!transcode.status) await transcode.load()
  } catch {
    /* 转码组件不可用时设置页仍应能打开 */
  }
  try {
    await library.loadUnsupported()
  } catch {
    /* 不支持列表读不出来不影响其它设置 */
  }
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">设置</div>
      <div class="toolbar-meta">改动即时保存</div>
    </div>

    <div class="content">
      <div class="settings-layout">
        <nav class="settings-nav">
          <button
            v-for="tab in tabs"
            :key="tab.key"
            class="nav-item"
            :class="{ 'is-active': active === tab.key }"
            @click="active = tab.key"
          >
            <span class="flex-grow-1">{{ tab.label }}</span>
          </button>
        </nav>

        <section class="settings-pane">
          <template v-if="active === 'appearance'">
            <h2 class="section-title">外观</h2>
            <p class="section-desc">深色为默认。浅色不是简单反色，两套色板各自校验过对比度。</p>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">主题</span>
                <span class="hint">跟随系统时，Windows 切换深浅色会同步</span>
              </div>
              <select
                class="form-select"
                style="width: 160px; height: 32px"
                :value="settings.data.theme"
                @change="update({ theme: ($event.target as HTMLSelectElement).value as AppSettings['theme'] })"
              >
                <option value="dark">深色</option>
                <option value="light">浅色</option>
                <option value="system">跟随系统</option>
              </select>
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">强调色</span>
                <span class="hint">琥珀 / 极光青 / 梅紫</span>
              </div>
              <select
                class="form-select"
                style="width: 160px; height: 32px"
                :value="settings.data.accent"
                @change="update({ accent: ($event.target as HTMLSelectElement).value as AppSettings['accent'] })"
              >
                <option value="amber">琥珀</option>
                <option value="aurora">极光青</option>
                <option value="plum">梅紫</option>
              </select>
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">频谱动画</span>
                <span class="hint">关闭可省一点 GPU</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings.data.spectrogram"
                  @change="update({ spectrogram: ($event.target as HTMLInputElement).checked })"
                />
                <span>{{ settings.data.spectrogram ? '已开启' : '已关闭' }}</span>
              </label>
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">原生窗口边框</span>
                <span class="hint">需要 Windows 11 贴靠布局时打开；改动在下次启动生效</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings.data.nativeFrame"
                  @change="update({ nativeFrame: ($event.target as HTMLInputElement).checked })"
                />
                <span>{{ settings.data.nativeFrame ? '原生' : '自绘' }}</span>
              </label>
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">关闭窗口时收进托盘</span>
                <span class="hint">关掉窗口不等于退出：音乐继续放，耳机和键盘的媒体键照样能控制</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings.data.closeToTray"
                  @change="update({ closeToTray: ($event.target as HTMLInputElement).checked })"
                />
                <span>{{ settings.data.closeToTray ? '托盘' : '退出' }}</span>
              </label>
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">桌面歌词</span>
                <span class="hint">独立置顶窗口，主界面收进托盘也照样显示；Ctrl+Alt+D 随时开关</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="desktopLyrics.open"
                  @change="desktopLyrics.toggle()"
                />
                <span>{{ desktopLyrics.open ? '显示' : '关闭' }}</span>
              </label>
            </div>

            <div v-if="desktopLyrics.open" class="setting-row">
              <div class="setting-label">
                <span class="name">歌词字号</span>
                <span class="hint">也可以在歌词窗上右键或 Ctrl+Alt+L 锁成鼠标穿透</span>
              </div>
              <div class="d-flex align-items-center gap-2">
                <button class="btn-lyra btn-lyra--sm" @click="desktopLyrics.setFontSize(desktopLyrics.fontSize - 2)">
                  <i class="bi bi-dash"></i>
                </button>
                <span style="min-width: 52px; text-align: center">{{ desktopLyrics.fontSize }}px</span>
                <button class="btn-lyra btn-lyra--sm" @click="desktopLyrics.setFontSize(desktopLyrics.fontSize + 2)">
                  <i class="bi bi-plus"></i>
                </button>
              </div>
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">右侧面板</span>
                <span class="hint">歌词 / 信息 / 队列 / 声音</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="ui.rightPanel"
                  @change="toggleRightPanel(($event.target as HTMLInputElement).checked)"
                />
                <span>{{ ui.rightPanel ? '显示' : '隐藏' }}</span>
              </label>
            </div>
          </template>

          <template v-else-if="active === 'library'">
            <h2 class="section-title">曲库</h2>
            <p class="section-desc">扫描只读取文件，不会移动、改名或删除。加密格式会在扫描阶段被识别并跳过。</p>

            <div class="d-flex gap-2 mb-3">
              <button class="btn-lyra btn-lyra--sm btn-lyra--primary" @click="library.addFolders()">
                <i class="bi bi-folder-plus"></i> 添加目录
              </button>
              <button class="btn-lyra btn-lyra--sm" @click="library.rescan()">
                <i class="bi bi-arrow-clockwise"></i> 重新扫描全部
              </button>
            </div>

            <table class="data-table mb-4">
              <thead>
                <tr>
                  <th>扫描目录</th>
                  <th style="width: 160px">上次扫描</th>
                  <th style="width: 80px"></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="folder in library.folders" :key="folder.id">
                  <td :title="folder.path">{{ folder.path }}</td>
                  <td style="color: var(--text-secondary)">
                    {{ folder.lastScanAt ? new Date(folder.lastScanAt).toLocaleString('zh-CN') : '从未' }}
                  </td>
                  <td>
                    <button class="btn-lyra btn-lyra--sm" @click="removeFolder(folder.path)">移除</button>
                  </td>
                </tr>
                <tr v-if="!library.folders.length">
                  <td colspan="3" style="color: var(--text-secondary)">还没有扫描目录</td>
                </tr>
              </tbody>
            </table>

            <h3 class="section-title" style="font-size: 14px">不支持的文件（{{ library.unsupported.length }}）</h3>
            <p class="section-desc" style="margin-bottom: 8px">
              扫描时先按扩展名、再按文件头魔数匹配扩展注册的类型解析器：命中就先交给扩展解码，结果再送入官方解析器链路。没有解析器的加密容器仍拒绝；不支持直放的视频容器只登记、不进曲库。清单只保留最近 500 条。
            </p>
            <table class="data-table mb-4">
              <thead>
                <tr>
                  <th>文件</th>
                  <th style="width: 120px">原因</th>
                  <th style="width: 200px">说明</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in library.unsupported.slice(0, 40)" :key="item.path">
                  <td :title="item.path">{{ basename(item.path) }}</td>
                  <td>
                    <span class="badge-flat badge-flat--warn">
                      {{
                        item.reason === 'encrypted'
                          ? '加密格式'
                          : item.reason === 'decode-failed'
                            ? '解码失败'
                            : item.reason === 'container'
                              ? '容器不支持'
                              : item.reason === 'unreadable'
                                ? '不可读'
                                : '未知'
                      }}
                    </span>
                  </td>
                  <td style="color: var(--text-secondary)">{{ item.detail }}</td>
                </tr>
                <tr v-if="!library.unsupported.length">
                  <td colspan="3" style="color: var(--text-secondary)">没有发现不支持的文件</td>
                </tr>
              </tbody>
            </table>
            <p v-if="library.unsupported.length > 40" class="section-desc" style="margin-top: -12px">
              表格只展开前 40 条，共 {{ library.unsupported.length }} 条。
            </p>

            <div class="setting-row" style="margin-bottom: 16px">
              <div class="setting-label">
                <span class="name">默认音频播放器</span>
                <span class="hint">
                  安装版已登记 11 种音频格式的「打开方式」候选。Windows 会保留你以前选过的默认程序，需要到系统设置里确认一次。
                </span>
              </div>
              <button class="btn-lyra btn-lyra--sm" @click="openDefaultApps">
                <i class="bi bi-music-note-beamed"></i> 设为默认播放器
              </button>
            </div>

            <button class="btn-lyra btn-lyra--danger" @click="clearLibrary">清空曲库索引</button>
          </template>

          <template v-else-if="active === 'sound'">
            <h2 class="section-title">声音</h2>
            <p class="section-desc">
              均衡器与频谱在右侧面板的「声音」页调节，10 段 peaking 滤波器走 Web Audio，不改变原始文件。
            </p>
            <div class="setting-row">
              <div class="setting-label">
                <span class="name">均衡器</span>
                <span class="hint">当前预设：{{ eqPresetSummary }}</span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings.data.eqEnabled"
                  @change="update({ eqEnabled: ($event.target as HTMLInputElement).checked })"
                />
                <span>{{ settings.data.eqEnabled ? '启用' : '旁路' }}</span>
              </label>
            </div>
            <div class="setting-row">
              <div class="setting-label">
                <span class="name">播放模式</span>
                <span class="hint">也可在播放条左侧点模式图标选择</span>
              </div>
              <select
                class="form-select"
                style="width: 160px; height: 32px"
                :value="settings.data.queueMode"
                @change="update({ queueMode: ($event.target as HTMLSelectElement).value as AppSettings['queueMode'] })"
              >
                <option value="sequential">顺序播放</option>
                <option value="repeat-all">列表循环</option>
                <option value="repeat-one">单曲循环</option>
                <option value="shuffle">随机播放</option>
              </select>
            </div>
          </template>

          <template v-else-if="active === 'education'">
            <h2 class="section-title">教育模式</h2>
            <p class="section-desc">
              教育模式不是独立入口，也不是额外教学工具，只是 Lyra 的一个启动界面选项：开启后，每次启动使用一套不像音乐播放器的大屏音频播放界面；关闭后启动回到普通播放器。
            </p>
            <div class="setting-row">
              <div class="setting-label">
                <span class="name">启动时进入教育模式</span>
                <span class="hint">
                  切换只影响下次启动，不打断当前会话；下次启动时直接进入大屏音频界面，不经过侧栏、播放条和专辑封面。要临时回普通界面，可在界面顶部点「普通界面」。
                </span>
              </div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="settings.data.educationMode.enabled"
                  @change="setEducationEnabled(($event.target as HTMLInputElement).checked)"
                />
                <span>{{ settings.data.educationMode.enabled ? '已开启' : '已关闭' }}</span>
              </label>
            </div>
            <div v-if="settings.data.educationMode.enabled" class="setting-row">
              <div class="setting-label">
                <span class="name">现在进入</span>
                <span class="hint">不用等到下次启动，立即切换到大屏音频界面；进入后可在顶部「设置」回到这里关闭</span>
              </div>
              <button class="btn-lyra btn-lyra--primary" @click="education.enterNow()">
                <i class="bi bi-mortarboard"></i> 现在进入大屏界面
              </button>
            </div>
            <div class="setting-row">
              <div class="setting-label">
                <span class="name">大屏界面内容</span>
                <span class="hint">
                  只有基础播放：大号当前音频标题、艺术家/专辑、进度与时间、上一首/下一首、矩形大号播放暂停键、音量与静音；右侧是播放列表与音频库（搜索、播放、加入列表）。不显示专辑封面和复杂播放器面板，也没有语速、A-B 复读等额外功能。
                </span>
              </div>
            </div>
            <div class="setting-row">
              <div class="setting-label">
                <span class="name">大屏界面按键</span>
                <span class="hint">
                  空格播放/暂停；← / → 快退/快进 5 秒；Ctrl+← / → 上一首/下一首；Ctrl+↑ / ↓ 音量 ±5%。顶部「设置」回到本页关闭启动选项，「普通界面」临时切回普通播放器且不改启动设置。
                </span>
              </div>
            </div>
          </template>

          <template v-else-if="active === 'transcode'">
            <h2 class="section-title">转码</h2>
            <p class="section-desc">
              内置 ffmpeg，全部在本机完成，不联网。视频只做重封装，不做重编码。
            </p>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">ffmpeg</span>
                <span class="hint">{{ transcode.status?.ffmpeg.version || '未检测到' }}</span>
              </div>
              <span class="badge-flat" :class="canUseTranscode ? 'badge-flat--ok' : 'badge-flat--danger'">
                {{ canUseTranscode ? '可用' : '不可用' }}
              </span>
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">默认输出目录</span>
                <span class="hint">{{ settings.data.transcode.outputDir || '未选择（转码前会提示）' }}</span>
              </div>
              <button class="btn-lyra btn-lyra--sm" @click="pickOutputDir">
                选择
              </button>
            </div>

            <div class="setting-row">
              <div class="setting-label">
                <span class="name">默认命名模板</span>
                <span class="hint">{artist} {album} {track} {title}</span>
              </div>
              <input
                type="text"
                style="width: 260px; height: 32px; padding: 0 8px"
                :value="settings.data.transcode.template"
                @change="update({ transcode: { ...settings.data.transcode, template: ($event.target as HTMLInputElement).value } })"
              />
            </div>

            <p class="section-desc mt-4">
              加密格式政策：ncm / qmc0-3 / qmcflac / mflac / mgg / kgm / kwm / tm
              等默认拒绝；如果扩展注册了对应类型的解析器，则先由扩展解码成普通音视频，再交给官方解析器与转码链路。
            </p>
          </template>

          <template v-else-if="active === 'extensions'">
            <h2 class="section-title">扩展</h2>
            <p class="section-desc">
              扩展是 Lys 脚本：宿主自己的解释器执行，没有 JS 运行时、没有文件与 Node API，只能调用你授予的权限。需要联网的扩展也不能直接发请求，只能由宿主代理访问清单里声明的 https 域名。装上默认不启用。
            </p>
            <p class="section-desc">
              可扩展面：曲库搜索与收藏、播放控制（含音量/静音/模式/入队）、播放事件、菜单与曲目右键命令、配色主题、歌词提供、定时器、文件类型解析器、音源提供（搜索 + 代下载入库）、均衡器预设、私有持久化存储。写扩展请看仓库 <code>latex/扩展开发指南.tex</code>。
            </p>

            <div class="d-flex gap-2 mb-3">
              <button class="btn-lyra btn-lyra--sm btn-lyra--primary" @click="importExtension">
                <i class="bi bi-box-arrow-in-down"></i> 导入扩展
              </button>
              <button class="btn-lyra btn-lyra--sm" @click="extensions.openDir">
                <i class="bi bi-folder2-open"></i> 打开扩展目录
              </button>
              <span v-if="extensions.message" class="toolbar-meta align-self-center">{{ extensions.message }}</span>
            </div>

            <div class="ext-list">
              <div v-for="ext in extensions.list" :key="ext.id" class="ext-item">
                <div class="ext-row">
                  <div class="ext-main">
                    <div class="ext-title">
                      <span class="ext-name">{{ ext.name }}</span>
                      <span class="ext-ver">v{{ ext.version }}</span>
                      <span
                        class="badge-flat"
                        :class="
                          ext.status === 'error' ? 'badge-flat--danger' : ext.enabled ? 'badge-flat--ok' : ''
                        "
                      >
                        {{
                          ext.status === 'error'
                            ? ext.enabled
                              ? '出错'
                              : '出错（已停用）'
                            : ext.enabled
                              ? '运行中'
                              : '未启用'
                        }}
                      </span>
                    </div>
                    <div class="ext-desc">{{ ext.description || ext.id }}</div>
                    <div class="ext-meta">
                      <span v-for="p in ext.permissions" :key="p" class="me-2" :title="p">{{ permissionLabel(p) }}</span>
                      <span v-if="!ext.permissions.length">权限：无</span>
                    </div>
                    <div v-if="ext.formats && ext.formats.length" class="ext-meta">
                      类型解析：
                      <span v-for="f in ext.formats" :key="f.id" class="me-2">
                        {{ f.name }}（{{ f.extensions.map((e) => '.' + e).join(' ') }}）
                      </span>
                      · 启用后重新扫描曲库即可识别
                    </div>
                    <div v-if="ext.sources && ext.sources.length" class="ext-meta">
                      音源：
                      <span v-for="s in ext.sources" :key="s.key" class="me-2" :title="s.description">{{ s.name }}</span>
                    </div>
                    <div v-if="ext.eqPresets && ext.eqPresets.length" class="ext-meta">
                      均衡器预设：
                      <span v-for="p in ext.eqPresets" :key="p.key" class="me-2">{{ p.name }}</span>
                    </div>
                    <div v-if="ext.trackCommands && ext.trackCommands.length" class="ext-meta">
                      曲目菜单：
                      <span v-for="c in ext.trackCommands" :key="c.id" class="me-2">{{ c.title }}</span>
                    </div>
                    <div v-if="ext.networkHosts && ext.networkHosts.length" class="ext-meta">
                      可访问域名：
                      <span v-for="host in ext.networkHosts" :key="host" class="me-2">{{ host }}</span>
                    </div>
                  </div>
                  <div class="ext-actions">
                    <button class="btn-lyra btn-lyra--sm" @click="expanded = expanded === ext.id ? '' : ext.id">
                      详情
                    </button>
                    <button class="btn-lyra btn-lyra--sm" @click="toggleExtension(ext)">
                      {{ ext.enabled ? '停用' : '启用' }}
                    </button>
                    <button class="btn-lyra btn-lyra--sm btn-lyra--danger" @click="removeExtension(ext)">卸载</button>
                  </div>
                </div>
                <div v-if="expanded === ext.id" class="ext-detail">
                  <div>标识：{{ ext.id }} · Lys 脚本 API v{{ ext.apiVersion }}</div>
                  <div>已授予：{{ ext.granted.join(', ') || '无' }}</div>
                  <div v-if="ext.lastError">最近错误：{{ ext.lastError }}</div>
                  <div>错误计数：{{ ext.errors }}（60 秒内累计 3 次自动停用）</div>
                  <div v-if="ext.networkHosts?.length">网络白名单：{{ ext.networkHosts.join('、') }}（仅 https，重定向逐跳校验）</div>
                  <div v-if="ext.logs?.length" style="margin-top: 6px">
                    <div style="margin-bottom: 3px">最近日志（{{ ext.logs.length }} / 30）</div>
                    <div
                      v-for="(line, index) in ext.logs"
                      :key="index"
                      style="font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; line-height: 1.55; color: var(--text-secondary); word-break: break-all"
                    >
                      {{ line }}
                    </div>
                  </div>
                </div>
              </div>
              <p v-if="!extensions.list.length" class="section-desc">
                还没有安装扩展。要写一个，先看仓库 <code>latex/扩展开发指南.tex</code>。
              </p>
            </div>
            <h2 class="section-title mt-4">插件主题</h2>
            <p class="section-desc">
              扩展可以注册配色主题，只覆盖颜色类 token，不改变布局与尺寸。切换后立即生效，重启仍保留。
            </p>
            <div v-if="extensions.themes.length" class="d-flex align-items-center gap-2">
              <select
                class="form-select"
                style="height: 32px; width: 280px"
                :value="extensions.activeTheme ? `${extensions.activeTheme.extId}::${extensions.activeTheme.id}` : ''"
                @change="onThemeChange(($event.target as HTMLSelectElement).value)"
              >
                <option value="">不使用插件主题</option>
                <option
                  v-for="theme in extensions.themes"
                  :key="`${theme.extId}::${theme.id}`"
                  :value="`${theme.extId}::${theme.id}`"
                >
                  {{ theme.name }}（{{ theme.extId }}）
                </option>
              </select>
              <button class="btn-lyra btn-lyra--sm" @click="extensions.clearTheme()">恢复默认配色</button>
            </div>
            <p v-else class="section-desc" style="color: var(--text-disabled)">
              还没有扩展注册主题。启用带 theme 权限的扩展后会出现在这里。
            </p>
          </template>

          <template v-else>
            <h2 class="section-title">关于 Lyra</h2>
            <p class="section-desc">
              离线优先的本地音乐库：核心播放、曲库与转码不联网；只有你显式启用并授权的音源扩展，才能通过宿主代理访问清单声明的 https 域名。
            </p>

            <table class="data-table mb-4">
              <tbody>
                <tr><td style="width: 140px; color: var(--text-secondary)">版本</td><td>{{ info?.version }}</td></tr>
                <tr><td style="color: var(--text-secondary)">Electron</td><td>{{ info?.electron }}</td></tr>
                <tr><td style="color: var(--text-secondary)">Chromium</td><td>{{ info?.chrome }}</td></tr>
                <tr><td style="color: var(--text-secondary)">Node</td><td>{{ info?.node }}</td></tr>
                <tr><td style="color: var(--text-secondary)">ffmpeg</td><td>{{ info?.ffmpeg.ffmpeg.version || '未找到' }}</td></tr>
                <tr><td style="color: var(--text-secondary)">输出设备</td><td>{{ audioSummary }}</td></tr>
                <tr><td style="color: var(--text-secondary)">数据目录</td><td style="word-break: break-all">{{ info?.userData }}</td></tr>
                <tr><td style="color: var(--text-secondary)">扩展目录</td><td style="word-break: break-all">{{ info?.extensionsDir }}</td></tr>
              </tbody>
            </table>

            <h3 class="section-title" style="font-size: 14px">开发单位</h3>
            <table class="data-table mb-4">
              <tbody>
                <tr v-for="item in DEV_TEAM" :key="item[0]">
                  <td style="width: 140px; color: var(--text-secondary)">{{ item[0] }}</td>
                  <td style="word-break: break-all">{{ item[1] }}</td>
                </tr>
              </tbody>
            </table>
            <p class="section-desc">
              本作品依《Dfrisc Open Content Agreement》（DOCA v1.0）授权使用；作者署名权予以保留。
            </p>

            <h3 class="section-title" style="font-size: 14px">致谢</h3>
            <table class="data-table mb-4">
              <tbody>
                <tr v-for="item in THANKS" :key="item[0]">
                  <td style="width: 200px; color: var(--text-secondary)">{{ item[0] }}</td>
                  <td>{{ item[1] }}</td>
                </tr>
              </tbody>
            </table>

            <h3 class="section-title" style="font-size: 14px">快捷键</h3>
            <table class="data-table">
              <tbody>
                <tr v-for="item in shortcuts" :key="item[0]">
                  <td style="width: 180px; color: var(--text-secondary)">{{ item[0] }}</td>
                  <td>{{ item[1] }}</td>
                </tr>
              </tbody>
            </table>
          </template>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.ext-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ext-item {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
}
.ext-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 12px;
  flex-wrap: wrap;
}
.ext-main {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.ext-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ext-name {
  overflow: hidden;
  color: var(--text);
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ext-ver {
  flex: 0 0 auto;
  color: var(--text-disabled);
  font-size: 11px;
}
.ext-desc {
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.5;
}
.ext-meta {
  color: var(--text-disabled);
  font-size: 11px;
}
.ext-actions {
  display: flex;
  flex: 0 0 auto;
  gap: 8px;
  flex-wrap: wrap;
}
.ext-detail {
  padding: 8px 12px 12px;
  border-top: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.9;
}
</style>

