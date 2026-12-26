import { BrowserWindow, dialog, shell } from 'electron'
import { existsSync, mkdirSync, promises as fsp, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  ExtensionEqPresetInfo,
  ExtensionInfo,
  ExtensionManifest,
  ExtensionPermission,
  ExtensionSourceInfo,
  ExtensionTrackCommandInfo,
  PlayerSnapshot,
  SourceTrackResult
} from '@shared/types'
import { CH } from '@shared/channels'
import {
  EXTENSION_PERMISSIONS,
  isSafeEntry,
  manifestSchema,
  normalizeNetworkHosts
} from '@shared/extension-manifest'
import type { LysCallable } from '@shared/lys'
import { getDb } from './db'
import { invalidateDecodedForExtension, listTracks, setFavorite } from './library'
import { ExtensionScript, type ScriptHooks } from './extension-script'
import { clearDecodedForExtension, formatRegistry } from './format-resolvers'
import { extensionStorage } from './extension-storage'
import { sourceRegistry, type ResolvedSourceDownload } from './source-providers'

/*
 * 扩展宿主。
 *
 * 扩展是「一个目录 + manifest.json + 一个 .lys 入口」，跑在主进程的 Lys
 * 解释器里。没有子进程、没有 BrowserWindow、没有 Node API；扩展能做什么
 * 完全由 manifest 的 permissions 决定，用户首次启用时逐项授权。
 *
 * 数据库 `extensions` 表保存 id/版本/启用状态/已授权权限；磁盘上
 * `<userData>/extensions/<id>/` 是扩展文件。运行态（脚本实例、定时器、
 * 注册的命令/主题）只存在内存 `hosts` 里，进程重启后按 enabled 重建。
 */

/** extensions 表的行形状；granted_permissions 是 JSON 字符串。 */
interface Row {
  id: string
  name: string
  version: string
  enabled: number
  granted_permissions: string
  installed_at: number
  api_version: number
}

/**
 * 单个扩展的内存运行态。
 * `status` 只表示脚本层；数据库里的 enabled 才是「用户是否允许启动」。
 * `timers` 必须随 stop 清空，否则停用后定时器还会回调已卸载的脚本。
 */
interface HostEntry {
  errors: number
  lastError: string
  lastErrorAt: number
  status: 'stopped' | 'running' | 'error'
  commands: { id: string; title: string }[]
  themes: { id: string; name: string; tokens: Record<string, string> }[]
  eqPresets: Omit<ExtensionEqPresetInfo, 'extId' | 'key'>[]
  trackCommands: ExtensionTrackCommandInfo[]
  /** 最近 30 条 lyra.log，给设置页的「诊断日志」用；重启清空，不落盘 */
  logs: string[]
  lyrics: LysCallable | null
  script: ExtensionScript | null
  timers: Map<number, NodeJS.Timeout>
}

/** 脚本版扩展：没有子进程、没有页面、没有 Node。跑在主进程的解释器里，能力只有 MOS 那套宿主函数 */
export class ExtensionHost {
  private dir = ''
  private hosts = new Map<string, HostEntry>()
  private onChange: () => void = () => undefined
  private timerSeq = 1
  private playerState: PlayerSnapshot = {
    trackId: null,
    title: '',
    artist: '',
    album: '',
    playing: false,
    positionMs: 0,
    durationMs: 0
  }

  /** 建扩展目录，并按数据库 enabled 状态恢复启动；单个扩展加载失败不影响其它扩展。 */
  init(userDataDir: string, onChange: () => void): void {
    this.dir = join(userDataDir, 'extensions')
    mkdirSync(this.dir, { recursive: true })
    this.onChange = onChange
    // 进程启动时注册表一定是空的；清一遍防止测试/重载路径留下旧引用
    formatRegistry.clear()
    sourceRegistry.clear()
    // 私有键值存储目录：与扩展目录同级，但放在 .storage 子目录里避免和扩展 id 冲突
    extensionStorage.configure(join(this.dir, '.storage'))
    for (const row of this.rows()) {
      if (row.enabled) this.start(row.id)
    }
  }

  getDir(): string {
    return this.dir
  }

  private rows(): Row[] {
    return getDb().prepare('SELECT * FROM extensions ORDER BY name COLLATE NOCASE').all() as Row[]
  }

  private row(id: string): Row | undefined {
    return getDb().prepare('SELECT * FROM extensions WHERE id = ?').get(id) as Row | undefined
  }

  private emptyEntry(): HostEntry {
    return {
      errors: 0,
      lastError: '',
      lastErrorAt: 0,
      status: 'stopped',
      commands: [],
      themes: [],
      eqPresets: [],
      trackCommands: [],
      logs: [],
      lyrics: null,
      script: null,
      timers: new Map()
    }
  }

  /**
   * 对外列表：合并数据库记录、manifest 描述、运行态。
   * 目录被删但数据库还在时，仍返回一条可卸载记录（description 为空）。
   * api_version < 2 的旧 JS 扩展统一标红，不再尝试加载。
   */
  list(): ExtensionInfo[] {
    return this.rows().map((row) => {
      const entry = this.hosts.get(row.id)
      let granted: ExtensionPermission[] = []
      try {
        granted = JSON.parse(row.granted_permissions) as ExtensionPermission[]
      } catch {
        granted = []
      }
      let description = ''
      let author = ''
      let networkHosts: string[] = []
      try {
        const manifest = this.readManifest(join(this.dir, row.id))
        description = manifest.description ?? ''
        author = manifest.author ?? ''
        networkHosts = normalizeNetworkHosts(manifest.networkHosts)
      } catch {
        // 目录被删但数据库还在：保留一条可卸载的记录
      }
      const legacy = row.api_version < 2
      return {
        id: row.id,
        name: row.name,
        version: row.version,
        description,
        author,
        enabled: Boolean(row.enabled),
        permissions: this.declaredPermissions(row.id),
        granted,
        apiVersion: row.api_version,
        installedAt: row.installed_at,
        status: legacy ? 'error' : (entry?.status ?? 'stopped'),
        errors: entry?.errors ?? 0,
        lastError: legacy ? '旧版 JS 扩展已停止支持，请换用 .lys 脚本版' : (entry?.lastError ?? ''),
        formats: legacy ? [] : formatRegistry.summariesForExt(row.id),
        sources: legacy ? [] : sourceRegistry.summariesFor(row.id),
        eqPresets: legacy
          ? []
          : (entry?.eqPresets ?? []).map((preset) => ({
              extId: row.id,
              id: preset.id,
              key: `ext:${row.id}:${preset.id}`,
              name: preset.name,
              bands: [...preset.bands],
              preamp: preset.preamp
            })),
        trackCommands: legacy ? [] : (entry?.trackCommands ?? []).map((cmd) => ({ ...cmd })),
        networkHosts,
        logs: legacy ? [] : [...(entry?.logs ?? [])]
      }
    })
  }

  /** 当前所有运行中扩展注册的音源提供者 */
  sources(): ExtensionSourceInfo[] {
    return sourceRegistry.summaries()
  }

  async searchSource(providerKey: string, keyword: string, offset = 0, limit = 20): Promise<SourceTrackResult[]> {
    return sourceRegistry.search(providerKey, keyword, offset, limit)
  }

  async resolveSource(
    providerKey: string,
    item: SourceTrackResult,
    signal?: AbortSignal
  ): Promise<ResolvedSourceDownload> {
    return sourceRegistry.resolveDownload(providerKey, item, signal)
  }

  /** 当前所有运行中扩展注册的均衡器预设 */
  eqPresets(): ExtensionEqPresetInfo[] {
    const out: ExtensionEqPresetInfo[] = []
    for (const [extId, entry] of this.hosts) {
      for (const preset of entry.eqPresets) {
        out.push({
          extId,
          id: preset.id,
          key: `ext:${extId}:${preset.id}`,
          name: preset.name,
          bands: [...preset.bands],
          preamp: preset.preamp
        })
      }
    }
    return out
  }

  /** 当前所有运行中扩展注册的曲目右键命令 */
  trackCommands(): ExtensionTrackCommandInfo[] {
    const out: ExtensionTrackCommandInfo[] = []
    for (const [extId, entry] of this.hosts) {
      for (const cmd of entry.trackCommands) out.push({ extId, id: cmd.id, title: cmd.title })
    }
    return out
  }

  /** 执行曲目右键命令；track 只传只读快照，不含磁盘路径 */
  runTrackCommand(extId: string, commandId: string, track: Record<string, unknown>): void {
    const entry = this.hosts.get(extId)
    if (!entry?.script) return
    try {
      // 只转发白名单字段，不信任渲染层传来的其它属性
      const snapshot: Record<string, unknown> = {
        id: typeof track?.id === 'number' ? track.id : 0,
        title: typeof track?.title === 'string' ? track.title.slice(0, 300) : '',
        artist: typeof track?.artist === 'string' ? track.artist.slice(0, 300) : '',
        album: typeof track?.album === 'string' ? track.album.slice(0, 300) : '',
        durationMs: typeof track?.durationMs === 'number' && Number.isFinite(track.durationMs) ? track.durationMs : 0,
        codec: typeof track?.codec === 'string' ? track.codec.slice(0, 32) : ''
      }
      entry.script.runTrackCommand(commandId, snapshot)
    } catch (err) {
      this.registerError(extId, errorText(err))
    }
  }

  themes(): { extId: string; id: string; name: string; tokens: Record<string, string> }[] {
    const out: { extId: string; id: string; name: string; tokens: Record<string, string> }[] = []
    for (const [extId, entry] of this.hosts) {
      for (const theme of entry.themes) out.push({ extId, ...theme })
    }
    return out
  }

  commands(): { extId: string; id: string; title: string }[] {
    const out: { extId: string; id: string; title: string }[] = []
    for (const [extId, entry] of this.hosts) {
      for (const cmd of entry.commands) out.push({ extId, id: cmd.id, title: cmd.title })
    }
    return out
  }

  private declaredPermissions(id: string): ExtensionPermission[] {
    try {
      return this.readManifest(join(this.dir, id)).permissions ?? []
    } catch {
      return []
    }
  }

  private readManifest(dir: string): ExtensionManifest {
    const raw = readFileSync(join(dir, 'manifest.json'), 'utf8')
    return manifestSchema.parse(JSON.parse(raw)) as ExtensionManifest
  }

  /**
   * 安装/更新扩展。
   *
   * 顺序：校验 manifest → 校验入口路径（防目录穿越）→ 拷到 `.incoming-<id>`
   * → 删旧目录 → rename 暂存目录。任何一步失败，旧版本保持可用。
   * 更新时如果权限集合发生变化，强制停用并清空授权，要求用户重新确认——
   * 不能让扩展靠「升级」偷偷多拿权限。
   */
  async import(sourceDir: string): Promise<{ ok: boolean; message: string; id?: string }> {
    let manifest: ExtensionManifest
    try {
      manifest = this.readManifest(sourceDir)
    } catch (err) {
      return { ok: false, message: `manifest.json 校验失败：${(err as Error).message}` }
    }
    if (!isSafeEntry(manifest.main)) {
      return { ok: false, message: `入口路径不合法：${manifest.main}` }
    }
    if (!existsSync(join(sourceDir, manifest.main))) {
      return { ok: false, message: `入口文件 ${manifest.main} 不存在` }
    }
    const target = join(this.dir, manifest.id)
    const staging = join(this.dir, `.incoming-${manifest.id}`)
    // 升级前先记下旧清单允许访问的域名：新版本若悄悄扩大 networkHosts，也要重新授权
    let oldNetworkHosts: string[] = []
    try {
      oldNetworkHosts = normalizeNetworkHosts(this.readManifest(target).networkHosts)
    } catch {
      oldNetworkHosts = []
    }
    // 先拷到暂存目录再换上去：拷贝中途失败（文件被占用）时，已装的那一份还在
    await fsp.rm(staging, { recursive: true, force: true })
    try {
      await fsp.cp(sourceDir, staging, { recursive: true })
      await fsp.rm(target, { recursive: true, force: true })
      await fsp.rename(staging, target)
    } catch (err) {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined)
      return { ok: false, message: `导入失败：${(err as Error).message}` }
    }

    const exists = this.row(manifest.id)
    if (!exists) {
      getDb()
        .prepare(
          'INSERT INTO extensions (id, name, version, enabled, granted_permissions, installed_at, api_version) VALUES (?,?,?,?,?,?,?)'
        )
        .run(manifest.id, manifest.name, manifest.version, 0, '[]', Date.now(), manifest.apiVersion)
      this.onChange()
      return { ok: true, message: `已导入 ${manifest.name}（默认不启用）`, id: manifest.id }
    }

    getDb()
      .prepare('UPDATE extensions SET name = ?, version = ?, api_version = ? WHERE id = ?')
      .run(manifest.name, manifest.version, manifest.apiVersion, manifest.id)

    // 代码或版本变了：旧解码缓存可能不对应当前解析逻辑，先作废，下次扫描/播放重新解析
    clearDecodedForExtension(manifest.id)
    invalidateDecodedForExtension(manifest.id)

    // 升级后权限可能变了：多出来的要重新授权，少掉的也要清空记录，别让旧授权继续生效
    let granted: string[] = []
    try {
      granted = JSON.parse(exists.granted_permissions) as string[]
    } catch {
      granted = []
    }
    const declared = manifest.permissions ?? []
    const declaredHosts = normalizeNetworkHosts(manifest.networkHosts)
    const hostsChanged = oldNetworkHosts.join(',') !== declaredHosts.join(',')
    const changed =
      hostsChanged ||
      declared.some((permission) => !granted.includes(permission)) ||
      granted.some((permission) => !declared.includes(permission as ExtensionPermission))
    if (changed) {
      getDb()
        .prepare('UPDATE extensions SET enabled = 0, granted_permissions = ? WHERE id = ?')
        .run('[]', manifest.id)
      this.stop(manifest.id)
      this.onChange()
      return {
        ok: true,
        message: `已更新 ${manifest.name}：权限或可访问域名有变化，需重新启用并授权`,
        id: manifest.id
      }
    }

    // 权限没变但代码可能变了：正在运行的扩展要重启，否则用户看到「已更新」却还在跑旧脚本
    if (exists.enabled) {
      this.stop(manifest.id)
      this.start(manifest.id)
    }

    this.onChange()
    return { ok: true, message: `已更新 ${manifest.name}`, id: manifest.id }
  }

  /**
   * 首次启用必须先拿到显式授权；拒绝则保持停用。
   * 只对「声明了但还没授权」的权限弹窗；已经授权过的不会重复打扰。
   */
  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    const row = this.row(id)
    if (!row) return false

    if (!enabled) {
      getDb().prepare('UPDATE extensions SET enabled = 0 WHERE id = ?').run(id)
      this.stop(id)
      this.onChange()
      return true
    }

    const declared = this.declaredPermissions(id)
    let grantedBefore: string[] = []
    try {
      grantedBefore = JSON.parse(row.granted_permissions) as string[]
    } catch {
      grantedBefore = []
    }
    const missing = declared.filter((permission) => !grantedBefore.includes(permission))
    const networkHosts = normalizeNetworkHosts(this.readManifest(join(this.dir, id)).networkHosts)

    if (missing.length) {
      const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
      const hostLines = networkHosts.length
        ? `\n\n允许访问的域名（仅 https，每一跳都会校验）：\n${networkHosts.map((h) => `· ${h}`).join('\n')}`
        : ''
      const options: Electron.MessageBoxOptions = {
        type: 'question',
        buttons: ['取消', '授予并启用'],
        defaultId: 1,
        cancelId: 0,
        noLink: true,
        title: '扩展权限',
        message: `「${row.name}」请求以下权限`,
        detail: `${missing.map((p) => `· ${describePermission(p)}`).join('\n')}${hostLines}\n\n拒绝则扩展保持停用。`,
        checkboxLabel: undefined
      }
      const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
      if (result.response !== 1) {
        this.onChange()
        return false
      }
    }

    getDb()
      .prepare('UPDATE extensions SET enabled = 1, granted_permissions = ? WHERE id = ?')
      .run(JSON.stringify(declared), id)
    this.start(id)
    this.onChange()
    return true
  }

  async reload(id: string): Promise<void> {
    this.stop(id)
    // 重新加载的可能是改过的脚本：旧解码缓存与曲目上的 decoded_path 一起作废
    clearDecodedForExtension(id)
    invalidateDecodedForExtension(id)
    const row = this.row(id)
    if (row?.enabled) this.start(id)
    this.onChange()
  }

  /** 卸载：先停运行态，再删数据库记录和目录；目录删除失败不影响记录清理。 */
  async remove(id: string): Promise<void> {
    this.stop(id)
    getDb().prepare('DELETE FROM extensions WHERE id = ?').run(id)
    clearDecodedForExtension(id)
    invalidateDecodedForExtension(id)
    extensionStorage.clearExtension(id)
    await fsp.rm(join(this.dir, id), { recursive: true, force: true })
    this.onChange()
  }

  openDir(): void {
    void shell.openPath(this.dir)
  }

  private granted(id: string): Set<string> {
    const row = this.row(id)
    if (!row) return new Set()
    try {
      return new Set(JSON.parse(row.granted_permissions) as string[])
    } catch {
      return new Set()
    }
  }

  /**
   * 启动一个扩展：建 HostEntry、组装权限检查版宿主函数、加载脚本。
   *
   * `hasPermission` 在每个宿主函数内部再查一次，而不是只在加载时查：
   * 这样即使用户中途取消授权/升级权限，运行中的脚本也无法越权。
   */
  private start(id: string): void {
    const existing = this.hosts.get(id)
    if (existing?.script) return
    const entry = this.emptyEntry()
    entry.status = 'running'
    this.hosts.set(id, entry)

    const granted = this.granted(id)
    let manifest: ExtensionManifest
    try {
      manifest = this.readManifest(join(this.dir, id))
    } catch (err) {
      entry.status = 'error'
      this.registerError(id, errorText(err))
      this.onChange()
      return
    }
    const networkHosts = normalizeNetworkHosts(manifest.networkHosts)
    const hooks: ScriptHooks = {
      hasPermission: (permission) => granted.has(permission),
      log: (text) => {
        console.log(`[ext:${id}] ${text}`)
        this.appendLog(entry, text)
      },
      playerState: () => this.playerState,
      control: (action, value) => {
        // 所有控制动作统一带 value：seek 是毫秒，volume 是 0..1，mute 是布尔，mode 是字符串，曲目是 id
        this.sendToMain(CH.playerCommand, value === undefined ? { action } : { action, value })
      },
      search: (query) => {
        // 扩展一次最多拿 200 条，且只返回精简字段：不给脚本暴露出完整路径/文件信息。
        const page = listTracks({
          search: typeof query.search === 'string' ? query.search : undefined,
          artist: typeof query.artist === 'string' ? query.artist : undefined,
          album: typeof query.album === 'string' ? query.album : undefined,
          limit: Math.min(Number(query.limit) || 50, 200)
        })
        return page.items.map((track) => ({
          id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          durationMs: track.durationMs
        }))
      },
      favorite: (trackId, value) => setFavorite(trackId, value),
      registerCommand: (commandId, title) => {
        if (!entry.commands.some((cmd) => cmd.id === commandId)) {
          if (entry.commands.length >= 50) throw new Error('一个扩展最多注册 50 个菜单命令')
          entry.commands.push({ id: commandId, title })
        }
        this.onChange()
      },
      toast: (text, level) => this.sendToMain(CH.extensionsToast, { text, level: level ?? 'normal' }),
      registerTheme: (themeId, name, tokens) => {
        const existingTheme = entry.themes.find((theme) => theme.id === themeId)
        if (existingTheme) Object.assign(existingTheme, { name, tokens })
        else {
          if (entry.themes.length >= 20) throw new Error('一个扩展最多注册 20 套主题')
          entry.themes.push({ id: themeId, name, tokens })
        }
        this.onChange()
      },
      setLyricsProvider: (fn) => {
        entry.lyrics = fn
        this.onChange()
      },
      addTimer: (ms, callback, repeat) => {
        // 上限 64 个：防止脚本用定时器把主进程事件循环塞满。
        if (entry.timers.size >= 64) throw new Error('一个扩展最多同时存在 64 个定时器')
        const timerId = this.timerSeq++
        const tick = (): void => {
          if (!repeat) {
            entry.timers.delete(timerId)
          }
          try {
            entry.script?.invoke(callback, [])
          } catch (err) {
            this.registerError(id, errorText(err))
          }
        }
        const handle = repeat ? setInterval(tick, ms) : setTimeout(tick, ms)
        entry.timers.set(timerId, handle)
        return timerId
      },
      cancelTimer: (timerId) => {
        const handle = entry.timers.get(timerId)
        if (!handle) return
        clearTimeout(handle)
        clearInterval(handle)
        entry.timers.delete(timerId)
      },
      // 文件类型解析器：把脚本里的 resolve 包成注册表可调用的入口。
      // 这里不接 registerError：坏文件导致解析失败只记入「不支持的文件」，不能算扩展故障把扩展熔断。
      registerFormat: (format) => {
        if (formatRegistry.summariesForExt(id).length >= 16) {
          throw new Error('一个扩展最多注册 16 个类型解析器')
        }
        formatRegistry.register({
          extId: id,
          id: format.id,
          name: format.name,
          extensions: format.extensions,
          magic: format.magic,
          priority: format.priority,
          invoke: (session) => {
            const current = entry.script
            if (!current) throw new Error('扩展已停止，无法执行类型解析')
            return current.invokeResolver(format.resolve, session)
          }
        })
        this.onChange()
      },
      // 音源提供者：把脚本里的 search / resolve 包装成注册表可异步调用的入口。
      // 网络请求由宿主代发并逐跳校验 networkHosts，脚本本身不接触 Node/HTTP。
      registerSource: (source) => {
        sourceRegistry.register({
          extId: id,
          id: source.id,
          name: source.name,
          description: source.description,
          networkHosts,
          canNetwork: () => granted.has('network'),
          invokeSearch: (query) => {
            const current = entry.script
            if (!current) throw new Error('扩展已停止，无法执行音源搜索')
            return current.invokeSource(source.search, query)
          },
          invokeResolve: (item) => {
            const current = entry.script
            if (!current) throw new Error('扩展已停止，无法解析下载地址')
            return current.invokeSource(source.resolve, item)
          },
          invokeCallable: (fn, arg) => {
            const current = entry.script
            if (!current) throw new Error('扩展已停止，无法解析音源响应')
            return current.invokeSourceCallable(fn, arg)
          }
        })
        this.onChange()
      },
      // 均衡器预设：同一 id 重复注册视为覆盖，方便脚本用循环重建预设
      registerEqPreset: (preset) => {
        const existingPreset = entry.eqPresets.find((item) => item.id === preset.id)
        if (existingPreset) Object.assign(existingPreset, preset)
        else {
          if (entry.eqPresets.length >= 16) throw new Error('一个扩展最多注册 16 个均衡器预设')
          entry.eqPresets.push({ ...preset, bands: [...preset.bands] })
        }
        this.onChange()
      },
      // 曲目右键命令：脚本里的回调存表，宿主只记展示信息
      registerTrackCommand: (commandId, title) => {
        if (!entry.trackCommands.some((cmd) => cmd.id === commandId)) {
          if (entry.trackCommands.length >= 40) throw new Error('一个扩展最多注册 40 条曲目菜单命令')
          entry.trackCommands.push({ extId: id, id: commandId, title })
        }
        this.onChange()
      },
      storageGet: (key) => extensionStorage.get(id, key),
      storageSet: (key, value) => extensionStorage.set(id, key, value),
      storageRemove: (key) => extensionStorage.remove(id, key),
      storageKeys: () => extensionStorage.keys(id)
    }

    const script = new ExtensionScript(hooks)
    entry.script = script
    try {
      script.load(join(this.dir, id), manifest.main)
      entry.status = 'running'
    } catch (err) {
      // 加载阶段就失败，别显示成 running：界面要能看出这个扩展现在是坏的。
      // 脚本可能已经执行了一部分并注册了音源/解析器/菜单，必须先撤销这些半成品，
      // 否则界面仍会显示、甚至调用一个已经加载失败的扩展。
      entry.status = 'error'
      this.detachRuntime(entry, id)
      this.registerError(id, errorText(err))
    }
    this.onChange()
  }

  /**
   * 解绑运行态，但保留 entry 本身。
   * 用于停用/卸载（随后删除 entry）和错误收尾（保留 status/errors/logs 给设置页展示）：
   * - 清掉全部定时器，避免停用后回调还在跑；
   * - 撤销类型解析器与音源注册，避免搜索/扫描继续调用已停止的脚本；
   * - 清掉菜单命令、主题、均衡器预设、曲目命令与歌词回调，停用扩展不能继续露在界面里；
   * - 丢脚本引用，让后续调用立刻发现扩展已停止。
   */
  private detachRuntime(entry: HostEntry, id: string): void {
    for (const handle of entry.timers.values()) {
      clearTimeout(handle)
      clearInterval(handle)
    }
    entry.timers.clear()
    formatRegistry.unregisterExt(id)
    sourceRegistry.unregisterExtension(id)
    entry.commands = []
    entry.themes = []
    entry.eqPresets = []
    entry.trackCommands = []
    entry.lyrics = null
    entry.script = null
  }

  /** 停扩展：解绑运行态并删除 host entry；不删数据库 enabled 状态（重启仍会恢复）。 */
  private stop(id: string): void {
    const entry = this.hosts.get(id)
    if (!entry) return
    this.detachRuntime(entry, id)
    // 私有存储不清：重新启用后扩展还应该记得自己的配置与 token
    this.hosts.delete(id)
  }

  /** 环形日志：给设置页诊断面板展示最近 30 条，不落盘、不写用户隐私数据 */
  private appendLog(entry: HostEntry, text: string): void {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    entry.logs.push(`[${time}] ${String(text ?? '').slice(0, 500)}`)
    if (entry.logs.length > 30) entry.logs.splice(0, entry.logs.length - 30)
  }

  /**
   * 错误熔断：60 秒窗口内累计 3 次就停用并写数据库。
   * 用滑动窗口而不是永久计数，避免几个月前的偶发异常把扩展永久判死。
   */
  private registerError(id: string, message: string): void {
    const entry = this.hosts.get(id)
    if (!entry) return
    const now = Date.now()
    // 错误计数按短窗口算：一次无关紧要的异常不该永远攒着，攒够三次就把扩展停掉
    if (now - entry.lastErrorAt > 60_000) entry.errors = 0
    entry.errors += 1
    entry.lastErrorAt = now
    entry.lastError = message
    this.appendLog(entry, `错误：${message}`)
    if (entry.errors >= 3) {
      entry.status = 'error'
      getDb().prepare('UPDATE extensions SET enabled = 0 WHERE id = ?').run(id)
      // 熔断后只解绑运行态、保留 entry：设置页还能看到 status=error、最近错误与诊断日志。
      // 之前直接 stop 会把 entry 删掉，界面只剩「已停用」，用户根本不知道为什么被停。
      this.detachRuntime(entry, id)
    }
    this.onChange()
  }

  /**
   * 播放状态上报（渲染层约 500ms 节流一次）：保存快照，并派发扩展的 player.on 事件。
   * - track：trackId 变化且新曲目非空
   * - play / pause：playing 翻转
   * - state：以上任一变化，或进度/时长/曲目信息有更新
   * 事件处理异常走错误熔断；如果某个扩展被熔断停用，本轮剩余事件不再发给它。
   */
  updatePlayerState(snapshot: PlayerSnapshot): void {
    const prev = this.playerState
    this.playerState = snapshot
    const events: { name: string; payload: PlayerSnapshot }[] = []
    const trackChanged = prev.trackId !== snapshot.trackId
    if (trackChanged && snapshot.trackId !== null) events.push({ name: 'track', payload: snapshot })
    const playChanged = prev.playing !== snapshot.playing
    if (playChanged) events.push({ name: snapshot.playing ? 'play' : 'pause', payload: snapshot })
    const stateChanged =
      trackChanged ||
      playChanged ||
      prev.positionMs !== snapshot.positionMs ||
      prev.durationMs !== snapshot.durationMs ||
      prev.title !== snapshot.title ||
      prev.artist !== snapshot.artist ||
      prev.album !== snapshot.album
    if (stateChanged) events.push({ name: 'state', payload: snapshot })
    if (!events.length) return
    for (const [extId, entry] of [...this.hosts]) {
      for (const event of events) {
        if (!entry.script) break
        try {
          entry.script.emitPlayerEvent(event.name, event.payload)
        } catch (err) {
          this.registerError(extId, errorText(err))
        }
      }
    }
  }

  /** 派发曲库事件（scanDone / played）给 library.on 监听器 */
  emitLibraryEvent(event: string, payload: unknown): void {
    for (const [extId, entry] of [...this.hosts]) {
      if (!entry.script) continue
      try {
        entry.script.emitLibraryEvent(event, payload)
      } catch (err) {
        this.registerError(extId, errorText(err))
      }
    }
  }

  runCommand(extId: string, commandId: string): void {
    const entry = this.hosts.get(extId)
    if (!entry?.script) return
    try {
      entry.script.runCommand(commandId)
    } catch (err) {
      this.registerError(extId, errorText(err))
    }
  }

  /**
   * 歌词兜底：逐个问过去，第一个给出非空文本的就算数。
   * 顺序取决于 Map 插入顺序（扩展加载顺序），不保证优先级；需要指定优先级的
   * 扩展应显式声明，而不是靠加载顺序。
   */
  async requestLyrics(meta: {
    title: string
    artist: string
    album: string
    durationMs: number
  }): Promise<string | null> {
    for (const [extId, entry] of this.hosts) {
      if (!entry.lyrics || !entry.script) continue
      try {
        const text = entry.script.requestLyrics(meta)
        if (text) return text
      } catch (err) {
        this.registerError(extId, errorText(err))
      }
    }
    return null
  }

  /** 广播到所有存活窗口：歌词窗/主窗都可能需要扩展的通知或播放指令。 */
  private sendToMain(channel: string, payload: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue
      win.webContents.send(channel, payload)
    }
  }

  applyToActive(): void {
    this.onChange()
  }

  /** 供 UI 显示：把权限名翻成一句人话 */
  describePermissions(): Record<string, string> {
    return PERMISSION_LABELS
  }
}

const PERMISSION_LABELS: Record<string, string> = {
  'library:read': '读取曲库信息，监听扫描/播放记录事件，并可修改收藏状态',
  'player:control': '控制播放（播放、暂停、上下曲、跳转、音量、静音、播放模式、入队/播放指定曲目）',
  'player:events': '监听播放事件（切歌、播放、暂停、状态更新）',
  'ui:command': '在菜单里添加命令、弹出轻提示',
  'ui:track': '在曲目右键菜单里添加动作（只拿到标题/艺术家等只读快照）',
  theme: '注册配色主题',
  'lyrics:provide': '为没有歌词的曲目提供歌词',
  'format:provide': '注册文件类型解析器：读取待解析文件，把解码结果交给播放器继续处理',
  'source:provide': '注册音源提供者：在「音源」页搜索候选，并把选中项解析为下载地址',
  'audio:eq': '注册均衡器预设（10 段增益，-12..12 dB）',
  network: '通过宿主代理访问清单中 networkHosts 列出的 https 域名（不能直接联网）'
}

function describePermission(permission: string): string {
  return PERMISSION_LABELS[permission] ?? permission
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

export { EXTENSION_PERMISSIONS }
