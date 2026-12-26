/**
 * Lyra · menus
 *
 * 右键菜单定义：曲目、歌单、专辑等上下文菜单的条目、禁用条件与动作。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import type { Track } from '@shared/types'
import { useUiStore } from '../stores/ui'
import { usePlayerStore } from '../stores/player'
import { usePlaylistStore } from '../stores/playlist'
import { useTranscodeStore } from '../stores/transcode'
import { useLibraryStore } from '../stores/library'
import { useExtensionStore } from '../stores/extensions'
import router from '../router'

export interface TrackMenuOptions {
  extra?: { label: string; action: () => void; danger?: boolean }[]
  onRemove?: () => void
  /** 移除动作的文案：曲库里的行是「从曲库移除」，歌单里的是「从歌单移除」 */
  removeLabel?: string
  /** 收藏状态变化后让调用方刷新（收藏页需要把取消收藏的行移走） */
  onFavorite?: () => void
}

/**
 * 曲目右键菜单：播放/入队/收藏/加歌单/转码/定位文件。
 * `options` 让各页面只追加自己特有的项（如歌单页的「从歌单移除」），
 * 而不是各写一套菜单导致动作不一致。
 */
export function openTrackMenu(track: Track, x: number, y: number, options: TrackMenuOptions = {}): void {
  const ui = useUiStore()
  const player = usePlayerStore()
  const playlists = usePlaylistStore()
  const transcode = useTranscodeStore()
  const library = useLibraryStore()
  const extensions = useExtensionStore()

  const items = [
    { label: '播放', action: () => void player.playList([track], 0) },
    {
      label: '下一首播放',
      action: () => {
        player.enqueueNext(track)
        ui.toast(`下一首播放《${track.title || '未命名'}》`)
      }
    },
    {
      label: '加入队列',
      action: () => {
        player.appendToQueue([track])
        ui.toast(`已加入队列《${track.title || '未命名'}》`)
      }
    },
    {
      label: track.favorite ? '取消收藏' : '收藏',
      action: () => {
        void library.toggleFavorite(track).then(() => options.onFavorite?.())
      }
    },
    { separator: true, label: '' },
    { label: '加入歌单', header: true },
    ...(playlists.playlists.length
      ? playlists.playlists.map((playlist) => ({
          label: playlist.name,
          action: () => {
            void playlists.addTracks(playlist.id, [track.id]).then((added) => {
              ui.toast(added ? `已加入歌单「${playlist.name}」` : `「${playlist.name}」里已经有这首了`)
            })
          }
        }))
      : [{ label: '（还没有歌单）', disabled: true }]),
    { separator: true, label: '' },
    {
      label: '转码此曲…',
      action: () => {
        transcode.pending = [track.id]
        void router.push({ name: 'tools' })
      }
    },
    { label: '在文件夹中显示', action: () => void window.lyra.shell.reveal(track.path) },
    ...(extensions.trackCommands.length
      ? [
          { separator: true, label: '' },
          { label: '扩展', header: true },
          ...extensions.trackCommands.map((cmd) => ({
            label: cmd.title,
            action: () => {
              // 只给扩展只读快照，路径与数据库字段不随菜单外传
              void window.lyra.extensions
                .runTrackCommand(cmd.extId, cmd.id, {
                  id: track.id,
                  title: track.title,
                  artist: track.artist,
                  album: track.album,
                  durationMs: track.durationMs,
                  codec: track.codec
                })
                .catch((err: unknown) => ui.toast((err as Error).message || '扩展命令执行失败', 'error'))
            }
          }))
        ]
      : []),
    ...(options.extra ?? []),
    ...(options.onRemove
      ? [
          { separator: true, label: '' },
          { label: options.removeLabel ?? '从曲库移除', danger: true, action: options.onRemove }
        ]
      : [])
  ]

  ui.openMenu(x, y, items)
}

export async function confirmRemoveFromLibrary(
  track: Track,
  onDone?: () => void | Promise<void>
): Promise<void> {
  const ok = await window.lyra.dialog.confirm({
    title: '从曲库移除',
    message: `确认把《${track.title || track.path}》移出曲库？`,
    detail: '只删除索引记录，磁盘上的文件不会被动。下次扫描该目录会重新入库。',
    confirmLabel: '移除'
  })
  if (!ok) return
  await window.lyra.library.removeTracks([track.id])
  // 计数、专辑/艺术家聚合、目录树都来自索引：删完一并刷新，别让侧栏还挂着旧数字
  const library = useLibraryStore()
  await library.refreshCounts()
  await library.loadAlbums()
  await library.loadArtists()
  await library.loadTree()
  await onDone?.()
}
