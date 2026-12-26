<script setup lang="ts">

/**
 * Lyra · TestModeView
 *
 * TestMode 视图：仅在 Authority 校验通过后出现，提供扫描、数据库、原生模块、日志等内部诊断动作。
 *
 * 维护提示：改动本组件时优先保持既有交互与视觉密度，不要在这里引入跨层业务。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { LogLevel, TestModeAction } from '@shared/testmode'
import { useTestModeStore } from '../stores/testmode'
import { useUiStore } from '../stores/ui'

const testmode = useTestModeStore()
const ui = useUiStore()

const keyword = ref('')
const levels = ref<Set<LogLevel>>(new Set<LogLevel>(['log', 'warn', 'error']))
const autoScroll = ref(true)
const authority = ref('')
const logBox = ref<HTMLElement | null>(null)
const marker = ref('')
let timer: number | null = null

/** 当前快照；TestMode 未启用时为 null，模板据此整页降级成「未启用」说明。 */
const snapshot = computed(() => testmode.snapshot)

/** 日志过滤：级别是集合多选，关键字同时匹配正文与来源（main/renderer）。 */
const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  return testmode.logs.filter((entry) => {
    if (!levels.value.has(entry.level)) return false
    if (!k) return true
    return entry.text.toLowerCase().includes(k) || entry.source.includes(k)
  })
})

const logCounts = computed(() => {
  const counts: Record<LogLevel, number> = { log: 0, warn: 0, error: 0 }
  for (const entry of testmode.logs) counts[entry.level] += 1
  return counts
})

function clock(at: number): string {
  const d = new Date(at)
  const pad = (n: number, size = 2): string => String(n).padStart(size, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

function uptime(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`
}

function toggleLevel(level: LogLevel): void {
  const next = new Set(levels.value)
  if (next.has(level)) next.delete(level)
  else next.add(level)
  levels.value = next
}

async function run(action: TestModeAction, payload?: unknown): Promise<void> {
  const result = await testmode.act(action, payload)
  ui.toast(result.message)
}

/** 危险动作先走系统原生确认框，再真正执行；取消时不发 IPC。 */
async function runDanger(
  action: TestModeAction,
  title: string,
  message: string,
  detail: string,
  confirmLabel: string
): Promise<void> {
  const ok = await window.lyra.dialog.confirm({ title, message, detail, confirmLabel })
  if (ok) await run(action)
}

async function copyLogs(): Promise<void> {
  const text = filtered.value
    .map((e) => `${clock(e.at)} [${e.level}] [${e.source}] ${e.text}`)
    .join('\n')
  try {
    await navigator.clipboard.writeText(text)
    ui.toast(`已复制 ${filtered.value.length} 条日志`)
  } catch {
    ui.toast('复制失败，剪贴板被拒绝', 'warn')
  }
}

function scrollToEnd(): void {
  const box = logBox.value
  if (box && autoScroll.value) box.scrollTop = box.scrollHeight
}

watch(
  () => testmode.logs.length,
  () => {
    void nextTick(scrollToEnd)
  }
)

/**
 * 进入即拉一次状态与快照，之后每 3 秒刷新；页面隐藏（最小化/切标签）时暂停，
 * 避免在后台空转。离开时清掉定时器，防止重复进入叠出多个 interval。
 */
onMounted(async () => {
  if (!testmode.status) await testmode.load()
  if (testmode.active) authority.value = await window.lyra.testmode.authority()
  await testmode.refresh()
  timer = window.setInterval(() => {
    if (!document.hidden) void testmode.refresh()
  }, 3000)
  await nextTick(scrollToEnd)
})

onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer)
})
</script>

<template>
  <div class="d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">
        <i class="bi bi-activity me-2"></i>测试模式
      </div>
      <div class="toolbar-meta">
        <span v-if="testmode.active" class="badge-flat badge-flat--warn">
          TESTMODE · {{ testmode.status?.user }} / {{ testmode.status?.id }}
        </span>
        <span v-else class="badge-flat badge-flat--danger">未启用</span>
      </div>
      <div class="toolbar-spacer"></div>
      <button class="btn-lyra btn-lyra--sm" :disabled="testmode.loading" @click="testmode.refresh()">
        <i class="bi bi-arrow-clockwise"></i> 刷新
      </button>
      <button class="btn-lyra btn-lyra--sm" @click="run('export-report')">导出报告</button>
      <button class="btn-lyra btn-lyra--sm" @click="run('open-app-dir')">程序目录</button>
    </div>

    <div v-if="!testmode.active" class="content content-pad">
      <div class="empty-state">
        <div class="glyph"><i class="bi bi-shield-lock"></i></div>
        <h3>TestMode 没有启动</h3>
        <p v-if="testmode.reason">{{ testmode.reason }}</p>
        <p v-else>用 <code>/TestMode</code> 或 <code>-TestMode</code> 启动，并在程序目录放好 Authority 文件。</p>
        <p class="tm-hint">格式：User= / ID= / Key= / Auth=，其中 Auth 是 Key 前八位与后八位逐位异或。</p>
      </div>
    </div>

    <div v-else class="content content-pad scroll-y">
      <div class="tm-banner">
        <div class="tm-banner-main">
          <div class="tm-banner-title">TESTMODE · 内部视图已开启</div>
          <div class="tm-banner-sub">
            调试只走这里，不走 Electron 自带的开发者工具 —— 那些入口在窗口层已经关掉了。
          </div>
        </div>
        <div class="tm-banner-meta">
          <div>Authority：<span class="tm-mono">{{ testmode.status?.path }}</span></div>
          <div>Key 末四位：<span class="tm-mono">{{ testmode.status?.keyTail }}</span> · 启用时刻：{{ clock(testmode.status?.startedAt ?? 0) }}</div>
        </div>
      </div>

      <div class="tm-grid">
        <section class="tm-card">
          <h3>运行环境</h3>
          <dl>
            <div><dt>版本</dt><dd>Lyra {{ snapshot?.app.version }}</dd></div>
            <div><dt>Electron</dt><dd>{{ snapshot?.app.electron }} · Chromium {{ snapshot?.app.chrome }}</dd></div>
            <div><dt>Node</dt><dd>{{ snapshot?.app.node }}</dd></div>
            <div><dt>平台</dt><dd>{{ snapshot?.app.platform }} / {{ snapshot?.app.arch }} · {{ snapshot?.app.packaged ? '打包版' : '开发版' }}</dd></div>
            <div><dt>已运行</dt><dd>{{ snapshot ? uptime(snapshot.app.uptimeSec) : '—' }}</dd></div>
            <div><dt>数据目录</dt><dd class="tm-mono tm-break">{{ snapshot?.app.userData }}</dd></div>
          </dl>
        </section>

        <section class="tm-card">
          <h3>内存</h3>
          <div class="tm-big">{{ snapshot?.memory.rssMb ?? '—' }} <span>MB RSS</span></div>
          <div class="tm-meter">
            <span :style="{ width: `${Math.min(100, ((snapshot?.memory.heapUsedMb ?? 0) / (snapshot?.memory.heapTotalMb || 1)) * 100)}%` }"></span>
          </div>
          <dl>
            <div><dt>堆已用</dt><dd>{{ snapshot?.memory.heapUsedMb }} MB</dd></div>
            <div><dt>堆总量</dt><dd>{{ snapshot?.memory.heapTotalMb }} MB</dd></div>
          </dl>
          <button class="btn-lyra btn-lyra--sm" @click="run('collect-garbage')">执行一次 GC</button>
        </section>

        <section class="tm-card">
          <h3>播放器</h3>
          <div class="tm-strong">{{ snapshot?.player.title || '没有在播放' }}</div>
          <div class="tm-sub">{{ snapshot?.player.artist || '—' }}</div>
          <dl>
            <div><dt>状态</dt><dd>{{ snapshot?.player.playing ? '播放中' : '已暂停' }}</dd></div>
            <div><dt>位置</dt><dd>{{ ((snapshot?.player.positionMs ?? 0) / 1000).toFixed(1) }}s / {{ ((snapshot?.player.durationMs ?? 0) / 1000).toFixed(0) }}s</dd></div>
            <div><dt>音量</dt><dd>{{ Math.round((snapshot?.player.volume ?? 0) * 100) }}% · {{ snapshot?.player.queueMode }}</dd></div>
          </dl>
          <div class="tm-row">
            <button class="btn-lyra btn-lyra--sm" @click="run('ui-command', 'play-pause')">播放 / 暂停</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('ui-command', 'prev')">上一首</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('ui-command', 'next')">下一首</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('reveal-current')">定位文件</button>
          </div>
        </section>

        <section class="tm-card">
          <h3>曲库</h3>
          <dl>
            <div><dt>音频</dt><dd>{{ snapshot?.library.audio }}</dd></div>
            <div><dt>视频</dt><dd>{{ snapshot?.library.video }}</dd></div>
            <div><dt>收藏</dt><dd>{{ snapshot?.library.favorites }}</dd></div>
            <div><dt>文件夹</dt><dd>{{ snapshot?.library.folders }}</dd></div>
            <div><dt>歌单</dt><dd>{{ snapshot?.library.playlists }}</dd></div>
            <div><dt>不支持的文件</dt><dd>{{ snapshot?.library.unsupported }}</dd></div>
            <div><dt>扫描</dt><dd>{{ snapshot?.library.scanning ? '进行中' : '空闲' }}</dd></div>
          </dl>
          <div class="tm-row">
            <button class="btn-lyra btn-lyra--sm" @click="run('scan')">全量扫描</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('cancel-scan')">取消扫描</button>
            <button
              class="btn-lyra btn-lyra--sm btn-lyra--danger"
              @click="runDanger('clear-library', '清空曲库索引', '确定清空索引？', '只清数据库里的记录，不会动音频文件。下次扫描会重新入库。', '清空')"
            >
              清空索引
            </button>
          </div>
        </section>

        <section class="tm-card">
          <h3>窗口与歌词</h3>
          <dl>
            <div><dt>主窗口</dt><dd>{{ snapshot?.windows.mainVisible ? '可见' : '隐藏' }} · {{ snapshot?.windows.mainMaximized ? '最大化' : '普通' }}</dd></div>
            <div><dt>桌面歌词</dt><dd>{{ snapshot?.windows.lyricsOpen ? '开着' : '关着' }}</dd></div>
            <div><dt>歌词锁定</dt><dd>{{ snapshot?.windows.lyricsLocked ? '鼠标穿透' : '可交互' }}</dd></div>
            <div><dt>歌词字号</dt><dd>{{ snapshot?.windows.lyricsFontSize }} px</dd></div>
          </dl>
          <div class="tm-row">
            <button class="btn-lyra btn-lyra--sm" @click="run('window-show')">唤出主界面</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('window-hide')">收进托盘</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('lyrics-toggle')">开 / 关歌词</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('lyrics-lock')">锁定 / 解锁</button>
          </div>
        </section>

        <section class="tm-card">
          <h3>扩展</h3>
          <div v-if="!snapshot?.extensions.length" class="tm-sub">一个都没装。</div>
          <table v-else class="data-table tm-table">
            <thead>
              <tr><th>扩展</th><th>状态</th><th>错误</th></tr>
            </thead>
            <tbody>
              <tr v-for="ext in snapshot.extensions" :key="ext.id">
                <td>{{ ext.name }} <span class="tm-mono tm-sub">{{ ext.id }}</span></td>
                <td>
                  <span class="badge-flat" :class="ext.status === 'running' ? 'badge-flat--ok' : ext.status === 'error' ? 'badge-flat--danger' : ''">
                    {{ ext.enabled ? ext.status : '已停用' }}
                  </span>
                </td>
                <td class="tm-mono tm-break">{{ ext.errors }} · {{ ext.lastError || '—' }}</td>
              </tr>
            </tbody>
          </table>
          <div class="tm-row">
            <button class="btn-lyra btn-lyra--sm" @click="run('extensions-reload')">重载已启用</button>
            <button
              class="btn-lyra btn-lyra--sm btn-lyra--danger"
              @click="runDanger('extensions-disable-all', '停用全部扩展', '确定全部停用？', '停用不会删除扩展，随时可以在设置里单独打开。', '全部停用')"
            >
              全部停用
            </button>
          </div>
        </section>

        <section class="tm-card">
          <h3>转码</h3>
          <dl>
            <div><dt>ffmpeg</dt><dd>{{ snapshot?.ffmpeg.available ? snapshot?.ffmpeg.version : '不可用' }}</dd></div>
            <div><dt>路径</dt><dd class="tm-mono tm-break">{{ snapshot?.ffmpeg.path || '—' }}</dd></div>
          </dl>
        </section>

        <section class="tm-card">
          <h3>原生模块</h3>
          <dl>
            <div><dt>C++ 文件头嗅探</dt><dd>{{ snapshot?.native.sniff ? '已加载 · lyra_sniff.node' : '未加载 · 已回退 TypeScript' }}</dd></div>
          </dl>
        </section>

        <section class="tm-card">
          <h3>维护</h3>
          <div class="tm-row">
            <button class="btn-lyra btn-lyra--sm" @click="run('reload-window')">重载界面</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('open-userdata')">打开数据目录</button>
            <button
              class="btn-lyra btn-lyra--sm btn-lyra--danger"
              @click="runDanger('reset-settings', '恢复默认设置', '确定恢复默认？', '主题、音量、窗口布局、歌词位置都会回到初始值；曲库不动。', '恢复')"
            >
              恢复默认设置
            </button>
          </div>
          <div class="tm-sub mt-2">界面命令：可以把菜单能做的事直接打一遍，检查绑定有没有断。</div>
          <div class="tm-row">
            <button class="btn-lyra btn-lyra--sm" @click="run('ui-command', 'search')">搜索</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('ui-command', 'settings')">设置</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('ui-command', 'transcode-view')">转码页</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('ui-command', 'toggle-right-panel')">右栏</button>
            <button class="btn-lyra btn-lyra--sm" @click="run('ui-command', 'locate-current')">定位当前</button>
          </div>
        </section>
      </div>

      <details class="tm-authority">
        <summary>Authority 原文（对照着看哪一行不对）</summary>
        <pre class="tm-mono">{{ authority || '读不到文件' }}</pre>
      </details>

      <section class="tm-logs">
        <div class="tm-logs-head">
          <h3>日志</h3>
          <div class="tm-row">
            <button
              v-for="level in (['log', 'warn', 'error'] as LogLevel[])"
              :key="level"
              class="tm-chip"
              :class="{ 'is-on': levels.has(level), ['is-' + level]: true }"
              @click="toggleLevel(level)"
            >
              {{ level }} {{ logCounts[level] }}
            </button>
          </div>
          <input v-model="keyword" class="tm-search" placeholder="过滤…" />
          <label class="tm-check"><input v-model="autoScroll" type="checkbox" /> 跟随最新</label>
          <button class="btn-lyra btn-lyra--sm" @click="copyLogs">复制</button>
          <button class="btn-lyra btn-lyra--sm" @click="testmode.clearLogs()">清空</button>
        </div>

        <div ref="logBox" class="tm-logbox">
          <div v-if="!filtered.length" class="tm-sub">还没有日志。</div>
          <div v-for="entry in filtered" :key="entry.id" class="tm-line" :class="'is-' + entry.level">
            <span class="tm-time">{{ clock(entry.at) }}</span>
            <span class="tm-tag">{{ entry.source }}</span>
            <span class="tm-text">{{ entry.text }}</span>
          </div>
        </div>

        <div class="tm-row mt-2">
          <input v-model="marker" class="tm-search flex-grow-1" placeholder="插入一条标记，方便回头找位置" />
          <button class="btn-lyra btn-lyra--sm" @click="run('marker', marker); marker = ''">插入标记</button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped lang="scss">
.tm-banner {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  padding: 12px 14px;
  margin-bottom: 14px;
  border: 1px solid rgba(201, 162, 39, 0.45);
  border-radius: 10px;
  background: linear-gradient(90deg, rgba(201, 162, 39, 0.14), rgba(201, 162, 39, 0.03));
}
.tm-banner-title {
  font-weight: 600;
  letter-spacing: 0.04em;
}
.tm-banner-sub {
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-secondary);
}
.tm-banner-meta {
  font-size: 11px;
  color: var(--text-secondary);
  line-height: 1.7;
  max-width: 52%;
}
.tm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 12px;
}
.tm-card {
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  min-width: 0;
}
.tm-card h3 {
  margin: 0 0 10px;
  font-size: 12px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-secondary);
}
.tm-card dl {
  margin: 0;
  font-size: 12px;
  line-height: 1.9;
}
.tm-card dl > div {
  display: flex;
  gap: 12px;
}
.tm-card dt {
  flex: 0 0 84px;
  color: var(--text-disabled);
  font-weight: 400;
}
.tm-card dd {
  margin: 0;
  min-width: 0;
}
.tm-strong {
  font-size: 14px;
  font-weight: 600;
}
.tm-sub {
  font-size: 11px;
  color: var(--text-secondary);
}
.tm-big {
  font-size: 24px;
  font-weight: 600;
  margin-bottom: 6px;
}
.tm-big span {
  font-size: 11px;
  font-weight: 400;
  color: var(--text-secondary);
}
.tm-meter {
  height: 4px;
  border-radius: 2px;
  background: var(--surface-3);
  overflow: hidden;
  margin-bottom: 10px;
}
.tm-meter span {
  display: block;
  height: 100%;
  background: var(--primary);
}
.tm-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  margin-top: 10px;
}
.tm-mono {
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 11px;
}
.tm-break {
  overflow-wrap: anywhere;
}
.tm-hint {
  font-size: 12px;
  color: var(--text-secondary);
}
.tm-table {
  width: 100%;
  font-size: 11px;
}
.tm-table td {
  vertical-align: top;
}
.tm-authority {
  margin-top: 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 14px;
  background: var(--surface);
}
.tm-authority summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--text-secondary);
}
.tm-authority pre {
  margin: 10px 0 0;
  white-space: pre-wrap;
  line-height: 1.7;
  color: var(--text-primary);
}
.tm-logs {
  margin-top: 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--surface);
}
.tm-logs-head {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.tm-logs-head h3 {
  margin: 0;
  font-size: 12px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-secondary);
}
.tm-chip {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-disabled);
  border-radius: 999px;
  font-size: 11px;
  padding: 1px 9px;
}
.tm-chip.is-on {
  color: var(--text-primary);
  border-color: var(--border-strong);
}
.tm-chip.is-on.is-warn {
  color: #d9a441;
  border-color: rgba(217, 164, 65, 0.5);
}
.tm-chip.is-on.is-error {
  color: #d96a6a;
  border-color: rgba(217, 106, 106, 0.5);
}
.tm-search {
  min-width: 140px;
  max-width: 260px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 12px;
  color: var(--text-primary);
}
.tm-check {
  display: flex;
  gap: 5px;
  align-items: center;
  font-size: 11px;
  color: var(--text-secondary);
}
.tm-logbox {
  margin-top: 10px;
  height: 300px;
  overflow-y: auto;
  border-radius: 8px;
  background: var(--bg-inset);
  padding: 8px 10px;
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 11px;
  line-height: 1.65;
}
.tm-line {
  display: flex;
  gap: 8px;
  min-width: 0;
}
.tm-line.is-warn {
  color: #d9a441;
}
.tm-line.is-error {
  color: #d96a6a;
}
.tm-time {
  flex: 0 0 auto;
  color: var(--text-disabled);
}
.tm-tag {
  flex: 0 0 62px;
  color: var(--text-disabled);
}
.tm-text {
  flex: 1 1 auto;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
</style>

