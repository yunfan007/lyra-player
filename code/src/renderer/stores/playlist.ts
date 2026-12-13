/**
 * Lyra · playlist
 *
 * 歌单 store：歌单列表、当前歌单、增删改与曲目排序，并和主进程持久化同步。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import { defineStore } from 'pinia'
import type { Playlist, Track } from '@shared/types'

/**
 * 歌单 store。
 * `items` 是按歌单 id 的简单缓存：切换回已打开过的歌单可先展示旧列表，
 * 但所有写操作后都会重新拉取，保证顺序与主进程一致。
 */
export const usePlaylistStore = defineStore('playlist', {
  state: () => ({
    playlists: [] as Playlist[],
    items: {} as Record<number, Track[]>,
    activeId: 0
  }),
  actions: {
    async load() {
      this.playlists = await window.lyra.playlists.list()
    },
    async create(name: string) {
      const playlist = await window.lyra.playlists.create(name)
      await this.load()
      return playlist
    },
    async rename(id: number, name: string) {
      await window.lyra.playlists.rename(id, name)
      await this.load()
    },
    async remove(id: number) {
      await window.lyra.playlists.remove(id)
      delete this.items[id]
      if (this.activeId === id) this.activeId = 0
      await this.load()
    },
    async loadItems(id: number) {
      this.items[id] = await window.lyra.playlists.items(id)
      this.activeId = id
      return this.items[id]
    },
    async addTracks(id: number, trackIds: number[]) {
      const added = await window.lyra.playlists.addTracks(id, trackIds)
      await this.load()
      if (this.items[id]) await this.loadItems(id)
      return added
    },
    async removeItem(id: number, trackId: number) {
      await window.lyra.playlists.removeItem(id, trackId)
      await this.load()
      await this.loadItems(id)
    },
    async reorder(id: number, ordered: number[]) {
      await window.lyra.playlists.reorder(id, ordered)
      await this.loadItems(id)
    },
    async import() {
      const res = await window.lyra.playlists.import()
      await this.load()
      return res
    }
  }
})
