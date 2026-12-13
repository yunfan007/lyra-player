import { defineStore } from 'pinia'
import type {
  AlbumRow,
  ArtistRow,
  ScanFolder,
  ScanProgress,
  Track,
  TrackQuery,
  UnsupportedFile
} from '@shared/types'
import { usePlayerStore } from './player'
import { useSettingsStore } from './settings'
import { useUiStore } from './ui'

interface FolderNode {
  path: string
  name: string
  count: number
}

/** 搜索框每敲一下都会查一次库：只认最后一次请求，旧响应回来不能把新结果顶掉 */
let loadSeq = 0

/**
 * 曲库状态：当前列表、筛选条件、扫描进度与各页面的聚合数据。
 *
 * 列表最多一次取 20000 首（主进程分页上限），更大的库靠搜索/筛选缩小范围。
 * 所有查询都带 `loadSeq` 序号，避免快速输入时旧响应覆盖新结果。
 */
export const useLibraryStore = defineStore('library', {
  state: () => ({
    tracks: [] as Track[],
    total: 0,
    loading: false,
    error: '',
    folders: [] as ScanFolder[],
    albums: [] as AlbumRow[],
    artists: [] as ArtistRow[],
    tree: [] as FolderNode[],
    unsupported: [] as UnsupportedFile[],
    audioCount: 0,
    videoCount: 0,
    favoriteCount: 0,
    scan: {
      active: false,
      processed: 0,
      total: 0,
      phase: '' as ScanProgress['phase'] | '',
      message: '',
      unsupported: 0
    },
    filter: {
      search: '',
      album: '',
      artist: '',
      kind: '' as '' | 'audio' | 'video',
      folder: '',
      playlistId: 0
    } as TrackQuery
  }),
  getters: {
    isEmpty: (state) => !state.loading && state.total === 0,
    hasFolders: (state) => state.folders.length > 0
  },
  actions: {
    /** 首次进入：拉扫描目录与计数，列表等页面自己的 load() 再填。 */
    async bootstrap() {
      this.folders = await window.lyra.library.folders()
      await this.refreshCounts()
      this.tracks = []
      this.total = 0
    },
    async refreshCounts() {
      this.audioCount = await window.lyra.library.count('audio')
      this.videoCount = await window.lyra.library.count('video')
      this.favoriteCount = await window.lyra.library.favoritesCount()
    },
    /** 切换收藏：写库、就地更新列表与正在播放的那首，并刷新侧栏计数 */
    async toggleFavorite(track: Track) {
      const next = !track.favorite
      let ok = false
      try {
        ok = await window.lyra.library.setFavorite(track.id, next)
      } catch (err) {
        useUiStore().toast((err as Error).message || '收藏失败', 'error')
        return
      }
      if (!ok) {
        useUiStore().toast('这首已经不在曲库了，刷新后再试', 'warn')
        return
      }
      for (const item of this.tracks) {
        if (item.id === track.id) item.favorite = next
      }
      track.favorite = next
      // 队列里的同一首也要换掉，否则播放条/队列还显示旧的收藏状态
      usePlayerStore().syncTrack(track)
      this.favoriteCount = await window.lyra.library.favoritesCount().catch(() => this.favoriteCount)
      const ui = useUiStore()
      ui.toast(next ? `已收藏《${track.title || '未命名'}》` : '已取消收藏')
    },
    /**
     * 按当前筛选与排序拉取列表。
     * 空字符串统一转 undefined，避免 SQL 把「未筛选」当成「匹配空串」。
     */
    async load(options: { sortBy?: TrackQuery['sortBy']; sortDir?: 'asc' | 'desc' } = {}) {
      const seq = ++loadSeq
      this.loading = true
      this.error = ''
      try {
        const page = await window.lyra.library.query({
          ...this.filter,
          kind: this.filter.kind || undefined,
          folder: this.filter.folder || undefined,
          album: this.filter.album || undefined,
          artist: this.filter.artist || undefined,
          playlistId: this.filter.playlistId || undefined,
          search: this.filter.search || undefined,
          sortBy: options.sortBy ?? 'addedAt',
          sortDir: options.sortDir ?? 'desc',
          limit: 20000
        })
        if (seq !== loadSeq) return
        this.tracks = page.items
        this.total = page.total
      } catch (err) {
        if (seq !== loadSeq) return
        this.error = (err as Error).message
        this.tracks = []
        this.total = 0
      } finally {
        if (seq === loadSeq) this.loading = false
      }
    },
    async loadAlbums() {
      this.albums = await window.lyra.library.albums()
    },
    async loadArtists() {
      this.artists = await window.lyra.library.artists()
    },
    async loadTree() {
      this.tree = await window.lyra.library.tree()
    },
    async loadUnsupported() {
      this.unsupported = await window.lyra.library.unsupported()
    },
    async addFolders() {
      const before = this.folders.length
      this.folders = await window.lyra.library.addFolders()
      // 取消选择对话框时不该让界面以为扫描开始了
      if (this.folders.length > before) this.scan.active = true
    },
    async removeFolder(path: string) {
      this.folders = await window.lyra.library.removeFolder(path)
      // 目录树是按曲目路径聚合出来的：移除扫描目录后也要跟着刷新，否则左侧还挂着旧子目录
      await this.loadTree()
      await this.refreshCounts()
    },
    async rescan(folderId?: number) {
      const res = await window.lyra.library.scan(folderId)
      if (res.started) {
        this.scan.active = true
        this.scan.phase = 'discovering'
        this.scan.message = '正在扫描'
      } else {
        useUiStore().flash('已经在扫描了，等这一轮结束再点', 'warn')
      }
    },
    async cancelScan() {
      await window.lyra.library.cancelScan()
    },
    /**
     * 扫描进度唯一入口：进行中只更新数字，终态才弹提示并刷新全部聚合数据。
     * 终态提示优先使用主进程给出的 message（可能包含失败原因）。
     */
    applyProgress(progress: ScanProgress) {
      if (progress.phase === 'done' || progress.phase === 'cancelled' || progress.phase === 'error') {
        this.scan.active = false
        this.scan.phase = progress.phase
        this.scan.message = progress.message
        if (progress.phase === 'done') {
          const added = progress.added ? `新增 ${progress.added} 首` : ''
          const updated = progress.updated ? `更新 ${progress.updated} 首` : ''
          const removed = progress.removed ? `移除 ${progress.removed} 首` : ''
          const unsupported = progress.unsupported ? `不支持 ${progress.unsupported} 个` : ''
          const failed = progress.message.includes('失败') || progress.message.includes('错误')
          useUiStore().toast(
            failed
              ? progress.message
              : [added, updated, removed, unsupported].filter(Boolean).join('，') ||
                  progress.message ||
                  '扫描完成'
          )
        }
        void this.afterScan()
        return
      }
      this.scan.active = true
      this.scan.phase = progress.phase
      this.scan.processed = progress.processed
      this.scan.total = progress.total
      this.scan.message = progress.message
      this.scan.unsupported = progress.unsupported
    },
    /** 扫描结束后的统一刷新：计数、目录树、列表、专辑、艺术家，缺一个页面就会显示旧数据。 */
    async afterScan() {
      try {
        await this.refreshCounts()
        await this.loadTree()
        const settings = useSettingsStore()
        // 扫完重查要沿用当前排序，否则表头显示按标题、数据却回到「最近添加」
        await this.load({ sortBy: settings.data.sortBy, sortDir: settings.data.sortDir })
        await this.loadAlbums()
        await this.loadArtists()
      } catch (err) {
        // 扫描本身可能成功，但刷新界面这一步失败：把原因留在列表的错误态里，
        // 不要让一个未处理的 Promise 把扫描完成的提示也吞掉。
        this.error = (err as Error).message || '刷新曲库失败'
        useUiStore().flash(this.error, 'error')
      }
    },
    setFilter(patch: Partial<TrackQuery>) {
      this.filter = { ...this.filter, ...patch }
    }
  }
})
