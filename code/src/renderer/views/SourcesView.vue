<script setup lang="ts">
/**
 * Lyra · SourcesView
 *
 * 扩展音源页：选择提供者 → 搜索候选 → 交给宿主代理下载 → 自动走官方解析链入库。
 *
 * 安全边界（与扩展宿主一致，界面只做说明，不承担校验）：
 * - 扩展脚本本身不能联网，网络请求由主进程按 manifest.networkHosts 逐跳校验并代发；
 * - 下载只允许 https，写入设置的下载目录，文件名会清洗并自动去重；
 * - 下载完成后直接调用 ingestSingleFile，标签/封面/类型解析扩展与本地文件一致。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import type { SourceDownloadJob, SourceTrackResult } from '@shared/types'
import { formatDuration, formatSize } from '@shared/media'
import EmptyState from '../components/EmptyState.vue'
import { useExtensionStore } from '../stores/extensions'
import { useSourcesStore } from '../stores/sources'
import { usePlayerStore } from '../stores/player'
import { useSettingsStore } from '../stores/settings'
import { useUiStore } from '../stores/ui'

const router = useRouter()
const extensions = useExtensionStore()
const sources = useSourcesStore()
const player = usePlayerStore()
const settings = useSettingsStore()
const ui = useUiStore()

const providerKey = ref('')
const keyword = ref('')
const results = ref<SourceTrackResult[]>([])
const message = ref('')
const searching = ref(false)
const searchFailed = ref(false)
/** 已点击「下载并入库」、但主进程还没把任务创建结果返回的候选，防止连点生成重复任务 */
const startingDownloads = ref<string[]>([])
let searchSeq = 0

function startKey(item: SourceTrackResult): string {
  return `${providerKey.value}::${item.uid}`
}

const providers = computed(() => extensions.sources)
const activeProvider = computed(() => providers.value.find((item) => item.key === providerKey.value) ?? null)
const isDefaultDir = computed(() => !settings.data.sourceDownloadDir.trim())

/** 至少要 2 个字符才搜索，避免一个字母把远端 API 打爆 */
function ensureProvider(): boolean {
  if (activeProvider.value) return true
  if (providers.value.length) {
    providerKey.value = providers.value[0].key
    return true
  }
  return false
}

async function runSearch(): Promise<void> {
  if (!ensureProvider()) return
  const text = keyword.value.trim()
  if (!text) {
    ui.flash('先输入关键词再搜索', 'warn')
    return
  }
  const seq = ++searchSeq
  searching.value = true
  searchFailed.value = false
  message.value = '正在搜索…'
  results.value = []
  try {
    const res = await sources.search(providerKey.value, text, 0, 50)
    if (seq !== searchSeq) return
    results.value = res.items
    message.value = res.message
    if (!res.ok) {
      searchFailed.value = true
      ui.flash(`搜索失败：${res.message}`, 'error')
    }
  } catch (err) {
    if (seq !== searchSeq) return
    results.value = []
    searchFailed.value = true
    message.value = (err as Error).message || '搜索失败'
    ui.flash(message.value, 'error')
  } finally {
    if (seq === searchSeq) searching.value = false
  }
}

/** 切换音源：清空上一家的结果，避免把 A 的条目拿去 B 的 resolve */
function selectProvider(key: string): void {
  if (providerKey.value === key) return
  providerKey.value = key
  searchSeq += 1
  searching.value = false
  searchFailed.value = false
  results.value = []
  message.value = ''
}

async function download(item: SourceTrackResult): Promise<void> {
  if (!ensureProvider()) return
  const key = startKey(item)
  if (sources.jobFor(providerKey.value, item.uid) || startingDownloads.value.includes(key)) return
  startingDownloads.value = [...startingDownloads.value, key]
  try {
    await sources.download(providerKey.value, item)
    ui.flash(`已加入下载队列：${item.title}`, 'normal')
  } catch (err) {
    ui.flash(`无法下载：${(err as Error).message}`, 'error')
  } finally {
    startingDownloads.value = startingDownloads.value.filter((value) => value !== key)
  }
}

async function playJob(job: SourceDownloadJob): Promise<void> {
  if (job.trackId === null) return
  try {
    const track = await window.lyra.library.track(job.trackId)
    if (!track) {
      ui.flash('这首歌已经不在曲库了', 'warn')
      return
    }
    await player.playTrackSmart(track)
  } catch (err) {
    ui.flash((err as Error).message || '播放失败', 'error')
  }
}

function revealJob(job: SourceDownloadJob): void {
  if (!job.targetPath) return
  void window.lyra.shell.reveal(job.targetPath)
}

async function chooseDir(): Promise<void> {
  const dir = await window.lyra.dialog.chooseFolder()
  if (!dir) return
  await settings.update({ sourceDownloadDir: dir })
  await sources.refreshInfo()
  ui.flash('下载目录已更新', 'normal')
}

async function resetDir(): Promise<void> {
  await settings.update({ sourceDownloadDir: '' })
  await sources.refreshInfo()
  ui.flash('已恢复默认下载目录', 'normal')
}

async function openDir(): Promise<void> {
  const ok = await sources.openDir()
  if (!ok) ui.flash('打不开下载目录，请检查路径权限', 'error')
}

/** 文件已下载完、正在入库；不能只看 progress 是否到 1，尾部流未结束时 progress 也可能已满 */
function isIngesting(job: SourceDownloadJob): boolean {
  return job.status === 'running' && job.ingesting
}

function jobBadge(status: SourceDownloadJob['status']): { text: string; cls: string } {
  const map: Record<SourceDownloadJob['status'], { text: string; cls: string }> = {
    queued: { text: '排队中', cls: '' },
    running: { text: '下载中', cls: 'badge-flat--ok' },
    done: { text: '已入库', cls: 'badge-flat--ok' },
    failed: { text: '失败', cls: 'badge-flat--danger' },
    cancelled: { text: '已取消', cls: 'badge-flat--warn' }
  }
  return map[status]
}

function jobBadgeFor(job: SourceDownloadJob): { text: string; cls: string } {
  if (isIngesting(job)) return { text: '入库中', cls: 'badge-flat--ok' }
  return jobBadge(job.status)
}

function jobProgressText(job: SourceDownloadJob): string {
  if (job.status === 'done') return formatSize(job.receivedBytes)
  if (job.totalBytes > 0) return `${formatSize(job.receivedBytes)} / ${formatSize(job.totalBytes)}`
  return job.receivedBytes > 0 ? `已接收 ${formatSize(job.receivedBytes)}` : job.message
}

function goSettings(): void {
  void router.push({ name: 'settings' })
}

onMounted(async () => {
  sources.subscribe()
  await sources.init()
  if (!extensions.list.length) await extensions.load().catch(() => undefined)
  if (!providerKey.value && providers.value.length) providerKey.value = providers.value[0].key
})

watch(
  () => providers.value.map((item) => item.key).join(','),
  () => {
    if (providerKey.value && !providers.value.some((item) => item.key === providerKey.value)) {
      providerKey.value = providers.value[0]?.key ?? ''
      searchSeq += 1
      searching.value = false
      searchFailed.value = false
      results.value = []
      message.value = ''
    } else if (!providerKey.value && providers.value.length) {
      providerKey.value = providers.value[0].key
    }
  }
)
</script>

<template>
  <div class="sources-view d-flex flex-column h-100">
    <div class="toolbar">
      <div class="toolbar-title">音源</div>
      <div class="toolbar-meta">
        <span class="badge-flat">{{ providers.length }} 个提供者</span>
        <span v-if="sources.runningCount" class="badge-flat badge-flat--ok">下载中 {{ sources.runningCount }}</span>
      </div>
      <div class="toolbar-spacer"></div>
      <button class="btn-lyra btn-lyra--sm" @click="openDir">
        <i class="bi bi-folder2-open"></i> 打开下载目录
      </button>
      <button class="btn-lyra btn-lyra--sm" @click="chooseDir">
        <i class="bi bi-folder"></i> 更改目录
      </button>
    </div>

    <div v-if="!providers.length" class="flex-grow-1 d-flex" style="min-height: 0">
      <EmptyState
        class="mx-auto my-auto"
        glyph="bi bi-broadcast"
        title="还没有可用的音源扩展"
        description="到「设置 → 扩展」导入声明了 source:provide 的 .lys 扩展后，这里就会出现它的搜索界面。仓库的 examples 目录带了一个 Wikimedia Commons 自由音频音源示例。"
        action-label="去设置安装扩展"
        @action="goSettings"
      />
    </div>

    <div v-else class="sources-body d-flex flex-grow-1" style="min-height: 0">
      <section class="sources-main d-flex flex-column flex-grow-1" style="min-width: 0">
        <div class="sources-picker px-4 pt-3">
          <div class="d-flex align-items-center gap-2 flex-wrap">
            <button
              v-for="provider in providers"
              :key="provider.key"
              class="source-chip"
              :class="{ 'is-active': provider.key === providerKey }"
              :title="provider.description || provider.name"
              @click="selectProvider(provider.key)"
            >
              <i class="bi bi-broadcast-pin"></i>
              <span>{{ provider.name }}</span>
              <i v-if="provider.network" class="bi bi-shield-check" title="由宿主代理访问白名单域名"></i>
            </button>
          </div>
          <p v-if="activeProvider" class="sources-desc">
            {{ activeProvider.description || '这个音源没有填写说明。' }}
            <span v-if="activeProvider.network" class="sources-safe">
              <i class="bi bi-shield-lock"></i> 仅访问扩展清单声明的 https 域名
            </span>
          </p>
        </div>

        <div class="sources-search px-4 py-2">
          <div class="sources-search-box">
            <i class="bi bi-search"></i>
            <input
              v-model="keyword"
              type="search"
              maxlength="200"
              :placeholder="`在「${activeProvider?.name ?? '音源'}」里搜索曲目、艺术家或关键词…`"
              @keyup.enter="runSearch"
            />
            <button class="btn-lyra btn-lyra--sm btn-lyra--primary" :disabled="searching" @click="runSearch">
              <i v-if="searching" class="bi bi-arrow-repeat"></i>
              <i v-else class="bi bi-search"></i>
              {{ searching ? '搜索中' : '搜索' }}
            </button>
          </div>
          <div class="sources-status">
            <span>{{ message || '搜索由扩展提供；选中后由 Lyra 代理下载并自动入库。' }}</span>
            <span v-if="results.length">· 共 {{ results.length }} 条</span>
          </div>
        </div>

        <div class="sources-results flex-grow-1" style="min-height: 0; overflow: auto">
          <table v-if="results.length" class="data-table sources-table">
            <thead>
              <tr>
                <th style="width: 38px">#</th>
                <th>标题</th>
                <th>艺术家</th>
                <th>专辑</th>
                <th style="width: 72px">时长</th>
                <th style="width: 110px">格式</th>
                <th style="width: 80px">大小</th>
                <th style="width: 132px">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(item, index) in results" :key="`${item.uid}-${index}`">
                <td class="text-secondary">{{ index + 1 }}</td>
                <td>
                  <div class="sources-title">{{ item.title }}</div>
                  <div class="sources-quality">{{ item.quality || '未标注音质' }}</div>
                </td>
                <td>{{ item.artist || '—' }}</td>
                <td>{{ item.album || '—' }}</td>
                <td>{{ item.durationMs ? formatDuration(item.durationMs) : '—' }}</td>
                <td>
                  <span class="badge-flat">{{ item.ext ? item.ext.toUpperCase() : '自动' }}</span>
                </td>
                <td>{{ item.sizeBytes ? formatSize(item.sizeBytes) : '—' }}</td>
                <td>
                  <button
                    v-if="sources.jobFor(providerKey, item.uid)?.status === 'done'"
                    class="btn-lyra btn-lyra--sm"
                    @click="playJob(sources.jobFor(providerKey, item.uid)!)"
                  >
                    <i class="bi bi-play-fill"></i> 播放
                  </button>
                  <button
                    v-else-if="sources.jobFor(providerKey, item.uid)"
                    class="btn-lyra btn-lyra--sm"
                    disabled
                  >
                    <i class="bi bi-arrow-down-circle"></i>
                    {{ sources.jobFor(providerKey, item.uid)?.status === 'queued' ? '排队中' : '下载中' }}
                  </button>
                  <button
                    v-else-if="startingDownloads.includes(startKey(item))"
                    class="btn-lyra btn-lyra--sm"
                    disabled
                  >
                    <i class="bi bi-arrow-down-circle"></i>
                    加入中…
                  </button>
                  <button
                    v-else
                    class="btn-lyra btn-lyra--sm btn-lyra--primary"
                    :disabled="startingDownloads.includes(startKey(item))"
                    @click="download(item)"
                  >
                    <i class="bi bi-download"></i> 下载并入库
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <EmptyState
            v-else-if="searching"
            class="my-auto"
            glyph="bi bi-arrow-repeat"
            title="正在搜索"
            description="远端响应慢时请稍等，宿主对文本请求设有 8 秒超时。"
          />
          <EmptyState
            v-else-if="searchFailed"
            class="my-auto"
            glyph="bi bi-exclamation-triangle"
            title="搜索失败"
            :description="message"
          />
          <EmptyState
            v-else-if="message && keyword.trim()"
            class="my-auto"
            glyph="bi bi-inbox"
            title="没有找到候选"
            description="换个关键词，或换一个音源再试试。"
          />
          <EmptyState
            v-else
            class="my-auto"
            glyph="bi bi-compass"
            title="从一份音源开始"
            description="输入关键词搜索免费音频或你收藏的来源；点「下载并入库」后文件会保存到下载目录并自动出现在曲库。"
          />
        </div>
      </section>

      <aside class="sources-side d-flex flex-column">
        <div class="sources-side-block">
          <div class="sources-side-title">
            <span><i class="bi bi-folder2"></i> 下载目录</span>
            <button v-if="!isDefaultDir" class="link-btn" @click="resetDir">恢复默认</button>
          </div>
          <div class="sources-dir" :title="sources.info?.downloadDir">{{ sources.info?.downloadDir || '读取中…' }}</div>
          <div class="sources-side-hint">
            {{ isDefaultDir ? '系统音乐目录下的「Lyra 下载」' : '已自定义；下载完成会自动入库' }}
          </div>
        </div>

        <div class="sources-side-title px-4 pt-2">
          <span><i class="bi bi-arrow-down-circle"></i> 下载任务</span>
          <button v-if="sources.jobs.length" class="link-btn" @click="sources.clearFinished()">清理已结束</button>
        </div>
        <div class="sources-jobs flex-grow-1" style="min-height: 0; overflow: auto">
          <div v-if="!sources.jobs.length" class="sources-job-empty">
            还没有下载任务。搜索结果里点「下载并入库」，进度会在这里实时更新。
          </div>
          <div v-for="job in sources.jobs" :key="job.id" class="sources-job">
            <div class="d-flex align-items-start justify-content-between gap-2">
              <div style="min-width: 0">
                <div class="sources-job-title">{{ job.title }}</div>
                <div class="sources-job-meta">
                  {{ job.artist || '未知艺术家' }} · {{ job.providerName }}
                </div>
              </div>
              <span class="badge-flat" :class="jobBadgeFor(job).cls">{{ jobBadgeFor(job).text }}</span>
            </div>
            <div v-if="job.status === 'running'" class="sources-progress">
              <div class="sources-progress-bar" :style="{ width: `${Math.round(job.progress * 100)}%` }"></div>
            </div>
            <div class="sources-job-foot">
              <span class="text-truncate" :title="job.message || jobProgressText(job)">
                {{ job.status === 'failed' ? job.message : jobProgressText(job) }}
              </span>
              <div class="d-flex gap-1">
                <button
                  v-if="(job.status === 'queued' || job.status === 'running') && !isIngesting(job)"
                  class="btn-lyra btn-lyra--sm btn-lyra--ghost"
                  @click="sources.cancel(job.id)"
                >
                  取消
                </button>
                <button
                  v-if="job.status === 'done' && job.trackId !== null"
                  class="btn-lyra btn-lyra--sm"
                  @click="playJob(job)"
                >
                  <i class="bi bi-play-fill"></i> 播放
                </button>
                <button
                  v-if="job.targetPath"
                  class="btn-lyra btn-lyra--sm btn-lyra--ghost"
                  title="在文件管理器中显示这个文件"
                  @click="revealJob(job)"
                >
                  <i class="bi bi-folder2-open"></i> 文件位置
                </button>
              </div>
            </div>
            <div v-if="job.status === 'failed' && job.targetPath" class="sources-job-path" :title="job.targetPath">
              文件已保存：{{ job.targetPath }}
            </div>
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.sources-body {
  border-top: 1px solid var(--border);
  min-height: 0;
}
.sources-picker {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.source-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s ease;
}
.source-chip:hover {
  color: var(--text-primary);
  border-color: var(--primary);
}
.source-chip.is-active {
  color: var(--on-primary);
  background: var(--primary);
  border-color: var(--primary);
}
.sources-desc {
  margin: 0;
  min-height: 18px;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.5;
}
.sources-safe {
  margin-left: 8px;
  color: var(--success);
  white-space: nowrap;
}
.sources-search-box {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  height: 38px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-2);
}
.sources-search-box:focus-within {
  border-color: var(--primary);
}
.sources-search-box > i {
  color: var(--text-disabled);
}
.sources-search-box input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text-primary);
  font-size: 13px;
}
.sources-status {
  display: flex;
  gap: 6px;
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-secondary);
}
.sources-results {
  border-top: 1px solid var(--border);
}
.sources-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg);
}
.sources-title {
  font-size: 13px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 360px;
}
.sources-quality {
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-disabled);
}
.sources-side {
  width: 310px;
  flex: 0 0 310px;
  border-left: 1px solid var(--border);
  min-height: 0;
}
.sources-side-block {
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
}
.sources-side-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 16px 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}
.sources-side-block .sources-side-title {
  padding: 0 0 6px;
}
.link-btn {
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--primary);
  font-size: 11px;
  cursor: pointer;
}
.sources-dir {
  padding: 7px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--surface-2);
  font-size: 11px;
  color: var(--text-secondary);
  line-height: 1.45;
  word-break: break-all;
}
.sources-side-hint {
  margin-top: 5px;
  font-size: 11px;
  color: var(--text-disabled);
}
.sources-jobs {
  padding: 0 12px 12px;
}
.sources-job-empty {
  padding: 18px 8px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-disabled);
}
.sources-job {
  padding: 10px;
  margin-bottom: 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-2);
}
.sources-job-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sources-job-meta {
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-secondary);
}
.sources-progress {
  height: 4px;
  margin: 8px 0 6px;
  border-radius: 999px;
  background: var(--border);
  overflow: hidden;
}
.sources-progress-bar {
  height: 100%;
  border-radius: inherit;
  background: var(--primary);
  transition: width 0.16s linear;
}
.sources-job-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-secondary);
}
.sources-job-foot > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sources-job-path {
  margin-top: 4px;
  font-size: 10px;
  color: var(--text-disabled);
  word-break: break-all;
}
</style>