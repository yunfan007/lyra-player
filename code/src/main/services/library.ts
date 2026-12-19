import type {
  AlbumRow,
  ArtistRow,
  Playlist,
  ScanFolder,
  Track,
  TrackPage,
  TrackQuery,
  TrackSort,
  UnsupportedFile
} from '@shared/types'
import { basename, extname } from '@shared/media'
import { sep } from 'node:path'
import { getDb } from './db'

/*
 * 曲库数据访问层（SQLite）。
 *
 * 这是主进程里唯一直接写 tracks / playlists / scan_folders 的模块；
 * 渲染进程只能通过 IPC 调到这里。约定：
 * - 所有 SQL 都用参数绑定，不拼用户输入；
 * - 排序字段只从 SORT_COLUMNS 白名单取，不接受任意列名；
 * - LIKE 查询统一处理 `\ % _`，否则搜索/目录前缀会互相污染；
 * - 批量写尽量包在事务里，避免扫描大目录时逐条提交。
 */

/** 数据库行 → 领域对象的桥梁；`favorite` 在 SQLite 里是 0/1，对外暴露 bool。 */
interface TrackRow {
  id: number
  path: string
  kind: string
  title: string
  artist: string
  album: string
  album_artist: string
  track_no: number | null
  disc_no: number | null
  year: number | null
  genre: string
  duration_ms: number
  bitrate: number | null
  sample_rate: number | null
  channels: number | null
  codec: string
  width: number | null
  height: number | null
  size: number
  mtime: number
  added_at: number
  cover_hash: string | null
  poster_hash: string | null
  lyrics_path: string | null
  decoded_path: string | null
  decoder_id: string
  decoder_name: string
  play_count: number
  last_played_at: number | null
  rating: number
  favorite: number
}

/** 扫描器交给入库层的形状：字段名是 camelCase，写库时再映射到 snake_case 列。 */
export interface TrackInput {
  path: string
  kind: 'audio' | 'video'
  title: string
  artist: string
  album: string
  albumArtist: string
  trackNo: number | null
  discNo: number | null
  year: number | null
  genre: string
  durationMs: number
  bitrate: number | null
  sampleRate: number | null
  channels: number | null
  codec: string
  width: number | null
  height: number | null
  size: number
  mtime: number
  coverHash: string | null
  posterHash: string | null
  lyricsPath: string | null
  /** 扩展解析器产出的解码缓存路径；跳过扩展时为空 */
  decodedPath: string | null
  /** `<extId>/<formatId>`，没有经过扩展解码时为空串 */
  decoderId: string
  decoderName: string
}

export function mapTrack(row: TrackRow): Track {
  return {
    id: row.id,
    path: row.path,
    kind: row.kind === 'video' ? 'video' : 'audio',
    title: row.title,
    artist: row.artist,
    album: row.album,
    albumArtist: row.album_artist,
    trackNo: row.track_no,
    discNo: row.disc_no,
    year: row.year,
    genre: row.genre,
    durationMs: row.duration_ms,
    bitrate: row.bitrate,
    sampleRate: row.sample_rate,
    channels: row.channels,
    codec: row.codec,
    width: row.width,
    height: row.height,
    size: row.size,
    mtime: row.mtime,
    addedAt: row.added_at,
    coverHash: row.cover_hash,
    posterHash: row.poster_hash,
    lyricsPath: row.lyrics_path,
    decodedPath: row.decoded_path ?? null,
    decoderId: row.decoder_id ?? '',
    decoderName: row.decoder_name ?? '',
    playCount: row.play_count,
    lastPlayedAt: row.last_played_at,
    rating: row.rating,
    favorite: row.favorite === 1
  }
}

/** 排序字段白名单。绝不把 `query.sortBy` 直接插进 SQL，避免 ORDER BY 注入。 */
const SORT_COLUMNS: Record<TrackSort, string> = {
  title: 'title',
  artist: 'artist',
  album: 'album',
  addedAt: 'added_at',
  durationMs: 'duration_ms',
  year: 'year',
  playCount: 'play_count',
  lastPlayedAt: 'last_played_at'
}

/** 媒体协议用它判断「这个路径确实是库里的曲目」：移除扫描目录后仍可继续播放 */
export function isLibraryTrackPath(path: string): boolean {
  return Boolean(getDb().prepare('SELECT 1 FROM tracks WHERE path = ? LIMIT 1').get(path))
}

/** 按原始路径取一条曲目（播放协议把路径还原成 Track 时用） */
export function getTrackByPath(path: string): Track | null {
  const row = getDb().prepare('SELECT * FROM tracks WHERE path = ? LIMIT 1').get(path) as TrackRow | undefined
  return row ? mapTrack(row) : null
}

/**
 * 按查询条件分页取曲目。
 *
 * 动态 SQL 的每一段都对应一个固定条件，值全部走 `?` 绑定；
 * 只有排序表达式是拼接的，且列名来自 SORT_COLUMNS 白名单。
 * `total` 用同一套 WHERE 单独 count，保证分页器显示的总数准确。
 */
export function listTracks(query: TrackQuery): TrackPage {
  const db = getDb()
  const where: string[] = []
  const params: unknown[] = []

  if (query.kind) {
    where.push('kind = ?')
    params.push(query.kind)
  }
  if (query.album) {
    where.push('album = ?')
    params.push(query.album)
  }
  if (query.albumArtist !== undefined) {
    where.push("COALESCE(album_artist, '') = ?")
    params.push(query.albumArtist)
  }
  if (query.artist) {
    // 按「艺术家」筛选时同时匹配 track artist 与 album artist：
    // 合辑里单曲艺术家可能为空，但 album_artist 有值。
    where.push('(artist = ? OR album_artist = ?)')
    params.push(query.artist, query.artist)
  }
  if (query.folder) {
    // 目录前缀匹配要带分隔符：否则 C:\Music 会把 C:\Music2 里的歌也带出来；
    // 路径里合法的 % / _ 和分隔符本身都要按 LIKE 的转义规则处理
    const root = query.folder.replace(/[\\/]+$/, '')
    // 注意末尾的目录分隔符也要转义：只转义 root 会在 pattern 末尾留下一个
    // 未转义的 `\%`，SQLite 会把它当成「字面量 %」，结果所有目录都查不到歌。
    const pattern = `${escapeLike(root)}${escapeLike(sep)}%`
    where.push("path LIKE ? ESCAPE '\\'")
    params.push(pattern)
  }
  if (query.search?.trim()) {
    // 反斜杠也是 ESCAPE 字符：不先转义的话，搜索一个 `\` 会变成「匹配 %」的怪结果
    const needle = query.search.trim()
    const like = `%${escapeLike(needle)}%`
    where.push('(title LIKE ? ESCAPE \'\\\' OR artist LIKE ? ESCAPE \'\\\' OR album LIKE ? ESCAPE \'\\\')')
    params.push(like, like, like)
  }
  if (query.playlistId) {
    where.push(
      'id IN (SELECT track_id FROM playlist_items WHERE playlist_id = ?)'
    )
    params.push(query.playlistId)
  }
  if (query.favoriteOnly) where.push('favorite = 1')
  if (query.playedOnly) where.push('last_played_at IS NOT NULL')

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const sortColumn = SORT_COLUMNS[query.sortBy ?? 'addedAt'] ?? 'added_at'
  // 歌名/艺术家/专辑按大小写不敏感排，英文库不会先排完 A-Z 再排 a-z
  const sortExpr = ['title', 'artist', 'album'].includes(sortColumn)
    ? `${sortColumn} COLLATE NOCASE`
    : sortColumn
  const dir = query.sortDir === 'asc' ? 'ASC' : 'DESC'
  const limit = Math.min(Math.max(query.limit ?? 5000, 1), 20000)
  // offset 不允许负数；上限 2 万是虚拟列表一次能消化的量级，再大应改用游标分页。
  const offset = Math.max(query.offset ?? 0, 0)

  const total = db
    .prepare(`SELECT COUNT(*) AS c FROM tracks ${whereSql}`)
    .get(...params) as { c: number }

  const rows = db
    .prepare(
      `SELECT * FROM tracks ${whereSql} ORDER BY ${sortExpr} ${dir}, id ${dir} LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as TrackRow[]

  return { total: total.c, items: rows.map(mapTrack) }
}

export function getTrack(id: number): Track | null {
  const row = getDb().prepare('SELECT * FROM tracks WHERE id = ?').get(id) as TrackRow | undefined
  return row ? mapTrack(row) : null
}

export function countTracks(kind?: 'audio' | 'video'): number {
  const db = getDb()
  const row = kind
    ? (db.prepare('SELECT COUNT(*) AS c FROM tracks WHERE kind = ?').get(kind) as { c: number })
    : (db.prepare('SELECT COUNT(*) AS c FROM tracks').get() as { c: number })
  return row.c
}

/**
 * 专辑聚合：只统计有专辑名的音频。
 * 同名专辑但 album_artist 不同的分成两组（合辑/翻唱不会混在一起）；
 * 封面取组内任一非空 hash，年份取最大。
 */
export function listAlbums(): AlbumRow[] {
  const rows = getDb()
    .prepare(
      `SELECT album AS name,
              COALESCE(album_artist, '') AS album_artist,
              MAX(year) AS year,
              MAX(cover_hash) AS cover_hash,
              COUNT(*) AS track_count,
              SUM(duration_ms) AS duration_ms
         FROM tracks
        WHERE album <> '' AND kind = 'audio'
        GROUP BY album, COALESCE(album_artist, '')
        ORDER BY album COLLATE NOCASE, album_artist COLLATE NOCASE`
    )
    .all() as {
    name: string
    album_artist: string
    year: number | null
    cover_hash: string | null
    track_count: number
    duration_ms: number
  }[]

  return rows.map((r) => ({
    name: r.name,
    albumArtist: r.album_artist ?? '',
    year: r.year,
    coverHash: r.cover_hash,
    trackCount: r.track_count,
    durationMs: r.duration_ms ?? 0
  }))
}

/** 艺术家聚合：按 track artist 分组（不合并 album artist），空艺术家直接排除。 */
export function listArtists(): ArtistRow[] {
  const rows = getDb()
    .prepare(
      `SELECT artist AS name,
              COUNT(*) AS track_count,
              COUNT(DISTINCT album) AS album_count,
              MAX(cover_hash) AS cover_hash
         FROM tracks
        WHERE artist <> ''
        GROUP BY artist
        ORDER BY artist COLLATE NOCASE`
    )
    .all() as {
    name: string
    track_count: number
    album_count: number
    cover_hash: string | null
  }[]

  return rows.map((r) => ({
    name: r.name,
    trackCount: r.track_count,
    albumCount: r.album_count,
    coverHash: r.cover_hash
  }))
}

/** SQLite LIKE 的转义：反斜杠、百分号、下划线都要按 ESCAPE '\' 的规则转。 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`)
}

export interface FolderNode {
  path: string
  name: string
  count: number
}

/** 只取已入库文件所在的直接父目录，避免为巨大目录树做全盘遍历 */
export function listFolders(): FolderNode[] {
  const rows = getDb().prepare('SELECT path FROM tracks').all() as { path: string }[]
  const map = new Map<string, number>()
  for (const row of rows) {
    const parts = row.path.split(/[\\/]/)
    parts.pop()
    const dir = parts.join('\\')
    map.set(dir, (map.get(dir) ?? 0) + 1)
  }
  return [...map.entries()]
    .map(([dir, count]) => ({ path: dir, name: basename(dir), count }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'))
}

/**
 * 扫描结果入库（upsert）。
 *
 * 以 path 为唯一键：已存在就更新元数据，不覆盖 play_count/favorite/rating
 * 这些用户数据（UPDATE 语句刻意没列它们）。整批包一个事务，几千首也只需一次提交。
 * `added_at` 只在新插入时写 now，更新时保留原始入库时间。
 */
export function upsertTracks(items: TrackInput[]): { added: number; updated: number } {
  const db = getDb()
  const find = db.prepare('SELECT id FROM tracks WHERE path = ?')
  const insert = db.prepare(`
    INSERT INTO tracks (path, kind, title, artist, album, album_artist, track_no, disc_no, year,
      genre, duration_ms, bitrate, sample_rate, channels, codec, width, height, size, mtime,
      added_at, cover_hash, poster_hash, lyrics_path, decoded_path, decoder_id, decoder_name)
    VALUES (@path, @kind, @title, @artist, @album, @albumArtist, @trackNo, @discNo, @year,
      @genre, @durationMs, @bitrate, @sampleRate, @channels, @codec, @width, @height, @size, @mtime,
      @addedAt, @coverHash, @posterHash, @lyricsPath, @decodedPath, @decoderId, @decoderName)
  `)
  const update = db.prepare(`
    UPDATE tracks SET kind = @kind, title = @title, artist = @artist, album = @album,
      album_artist = @albumArtist, track_no = @trackNo, disc_no = @discNo, year = @year,
      genre = @genre, duration_ms = @durationMs, bitrate = @bitrate, sample_rate = @sampleRate,
      channels = @channels, codec = @codec, width = @width, height = @height, size = @size,
      mtime = @mtime, cover_hash = @coverHash, poster_hash = @posterHash, lyrics_path = @lyricsPath,
      decoded_path = @decodedPath, decoder_id = @decoderId, decoder_name = @decoderName
    WHERE path = @path
  `)

  let added = 0
  let updated = 0
  const now = Date.now()

  const run = db.transaction((rows: TrackInput[]) => {
    for (const item of rows) {
      const existing = find.get(item.path) as { id: number } | undefined
      const payload = { ...item, addedAt: now }
      if (existing) {
        update.run(payload)
        updated += 1
      } else {
        insert.run(payload)
        added += 1
      }
    }
  })
  run(items)
  return { added, updated }
}

/** 播放协议/转码按需重解析后，把最新的解码缓存路径写回曲目行 */
export function updateTrackDecoded(path: string, decodedPath: string, decoderId: string, decoderName: string): void {
  getDb()
    .prepare('UPDATE tracks SET decoded_path = ?, decoder_id = ?, decoder_name = ? WHERE path = ?')
    .run(decodedPath, decoderId, decoderName, path)
}

/**
 * 扩展升级/卸载后让它名下的解码缓存失效：只清空 decoded_path，保留 decoder_id，
 * 这样播放时还能按「这是一首由扩展解码的曲目」去重新解析或明确报错。
 */
export function invalidateDecodedForExtension(extId: string): void {
  getDb()
    .prepare("UPDATE tracks SET decoded_path = NULL WHERE decoder_id LIKE ? ESCAPE '\\'")
    .run(`${extId.replace(/[\\%_]/g, '\\$&')}/%`)
}

/** 扫描增量判断用：path → (mtime,size,id)，避免为每首歌单独查一次库。 */
export function existingFileIndex(): Map<string, { mtime: number; size: number; id: number }> {
  const rows = getDb()
    .prepare('SELECT id, path, mtime, size FROM tracks')
    .all() as { id: number; path: string; mtime: number; size: number }[]
  const map = new Map<string, { mtime: number; size: number; id: number }>()
  for (const row of rows) map.set(row.path, { mtime: row.mtime, size: row.size, id: row.id })
  return map
}

/** 按路径批量删除（扫描发现文件已消失时用），返回实际删除行数。 */
export function deleteTracksByPath(paths: string[]): number {
  if (!paths.length) return 0
  const db = getDb()
  const stmt = db.prepare('DELETE FROM tracks WHERE path = ?')
  const run = db.transaction((list: string[]) => {
    let removed = 0
    for (const p of list) removed += stmt.run(p).changes
    return removed
  })
  return run(paths)
}

/** 按 id 批量删除；播放列表里的引用由 playlist_items 的外键/级联负责（见 db schema）。 */
export function deleteTracksByIds(ids: number[]): void {
  if (!ids.length) return
  const db = getDb()
  const stmt = db.prepare('DELETE FROM tracks WHERE id = ?')
  db.transaction((list: number[]) => {
    for (const id of list) stmt.run(id)
  })(ids)
}

/** 记录一次播放：计数 +1、更新最近播放时间；只改这两列，不动元数据。 */
export function markPlayed(id: number): void {
  getDb()
    .prepare('UPDATE tracks SET play_count = play_count + 1, last_played_at = ? WHERE id = ?')
    .run(Date.now(), id)
}

/** 收藏开关。返回 false 表示 id 不存在（changes=0），调用方据此报「曲目已不在库中」。 */
export function setFavorite(id: number, favorite: boolean): boolean {
  const info = getDb()
    .prepare('UPDATE tracks SET favorite = ? WHERE id = ?')
    .run(favorite ? 1 : 0, id)
  return info.changes > 0
}

export function countFavorites(): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS c FROM tracks WHERE favorite = 1')
    .get() as { c: number }
  return row.c
}

/** 记录无法入库的文件（损坏、未知容器、解码失败等），按 path 去重并刷新原因。 */
export function recordUnsupported(files: UnsupportedFile[]): void {
  if (!files.length) return
  const db = getDb()
  const stmt = db.prepare(
    'INSERT INTO unsupported_files (path, reason, detail, seen_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(path) DO UPDATE SET reason = excluded.reason, detail = excluded.detail, seen_at = excluded.seen_at'
  )
  const now = Date.now()
  db.transaction((list: UnsupportedFile[]) => {
    for (const f of list) stmt.run(f.path, f.reason, f.detail, now)
  })(files)
}

/** 重扫某个目录前先清掉该目录的旧记录：文件已经删了/改成受支持格式，清单不该一直挂着 */
export function clearUnsupportedUnder(prefix: string): void {
  const path = prefix.endsWith('\\') || prefix.endsWith('/') ? prefix : `${prefix}${sep}`
  const escaped = path.replace(/[\\%_]/g, '\\$&')
  getDb()
    .prepare("DELETE FROM unsupported_files WHERE path = ? OR path LIKE ? ESCAPE '\\'")
    .run(prefix, `${escaped}%`)
}

export function listUnsupported(): UnsupportedFile[] {
  const rows = getDb()
    .prepare('SELECT path, reason, detail FROM unsupported_files ORDER BY seen_at DESC LIMIT 500')
    .all() as { path: string; reason: string; detail: string }[]
  return rows.map((r) => ({
    path: r.path,
    reason: (r.reason as UnsupportedFile['reason']) ?? 'unknown-container',
    detail: r.detail
  }))
}

/** 清空曲库内容，但保留歌单本身的定义（歌单可空）；scan_folders 也不动。 */
export function clearLibrary(): void {
  const db = getDb()
  db.exec('DELETE FROM playlist_items; DELETE FROM tracks; DELETE FROM unsupported_files;')
}

/** 扫描目录列表按添加时间排序，UI 里保持稳定顺序。 */
export function listScanFolders(): ScanFolder[] {
  const rows = getDb()
    .prepare('SELECT * FROM scan_folders ORDER BY added_at')
    .all() as { id: number; path: string; added_at: number; last_scan_at: number | null }[]
  return rows.map((r) => ({
    id: r.id,
    path: r.path,
    addedAt: r.added_at,
    lastScanAt: r.last_scan_at
  }))
}

/** 幂等添加扫描目录；已存在时不改 added_at，返回现有行。 */
export function addScanFolder(path: string): ScanFolder {
  const db = getDb()
  db.prepare(
    'INSERT INTO scan_folders (path, added_at) VALUES (?, ?) ON CONFLICT(path) DO NOTHING'
  ).run(path, Date.now())
  const row = db.prepare('SELECT * FROM scan_folders WHERE path = ?').get(path) as {
    id: number
    path: string
    added_at: number
    last_scan_at: number | null
  }
  return { id: row.id, path: row.path, addedAt: row.added_at, lastScanAt: row.last_scan_at }
}

/** 只移除扫描目录，不删已入库曲目：用户可能仍想播放已扫描到的文件。 */
export function removeScanFolder(path: string): void {
  getDb().prepare('DELETE FROM scan_folders WHERE path = ?').run(path)
  clearUnsupportedUnder(path)
}

export function touchScanFolder(id: number): void {
  getDb().prepare('UPDATE scan_folders SET last_scan_at = ? WHERE id = ?').run(Date.now(), id)
}

/** 歌单列表；track_count 用子查询实时算，避免维护冗余计数。 */
export function listPlaylists(): Playlist[] {
  const rows = getDb()
    .prepare(
      `SELECT p.id, p.name, p.created_at, p.position,
              (SELECT COUNT(*) FROM playlist_items i WHERE i.playlist_id = p.id) AS track_count
         FROM playlists p ORDER BY p.position, p.id`
    )
    .all() as { id: number; name: string; created_at: number; position: number; track_count: number }[]
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    trackCount: r.track_count,
    createdAt: r.created_at,
    position: r.position
  }))
}

/** 新建歌单：名字去首尾空格、限 80 字，空名回退「未命名歌单」；position 取当前最大值+1。 */
export function createPlaylist(name: string): Playlist {
  const db = getDb()
  const safeName = name.trim().slice(0, 80) || '未命名歌单'
  const max = db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM playlists').get() as { p: number }
  const info = db
    .prepare('INSERT INTO playlists (name, created_at, position) VALUES (?, ?, ?)')
    .run(safeName, Date.now(), max.p + 1)
  return { id: Number(info.lastInsertRowid), name: safeName, trackCount: 0, createdAt: Date.now(), position: max.p + 1 }
}

export function renamePlaylist(id: number, name: string): void {
  const safeName = name.trim().slice(0, 80) || '未命名歌单'
  getDb().prepare('UPDATE playlists SET name = ? WHERE id = ?').run(safeName, id)
}

export function removePlaylist(id: number): void {
  getDb().prepare('DELETE FROM playlists WHERE id = ?').run(id)
}

/** 批量加入歌单；重复曲目由唯一约束跳过，返回真正新增的条数。 */
export function addTracksToPlaylist(playlistId: number, trackIds: number[]): number {
  const db = getDb()
  const max = db
    .prepare('SELECT COALESCE(MAX(position), 0) AS p FROM playlist_items WHERE playlist_id = ?')
    .get(playlistId) as { p: number }
  const stmt = db.prepare(
    'INSERT INTO playlist_items (playlist_id, track_id, position) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'
  )
  let added = 0
  db.transaction((ids: number[]) => {
    let pos = max.p
    for (const id of ids) {
      pos += 1
      added += stmt.run(playlistId, id, pos).changes
    }
  })(trackIds)
  return added
}

export function removeTrackFromPlaylist(playlistId: number, trackId: number): void {
  getDb()
    .prepare('DELETE FROM playlist_items WHERE playlist_id = ? AND track_id = ?')
    .run(playlistId, trackId)
}

/** 按给定 id 顺序重写 position（从 1 开始）；用于拖拽排序。 */
export function reorderPlaylist(playlistId: number, orderedTrackIds: number[]): void {
  const db = getDb()
  const stmt = db.prepare(
    'UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND track_id = ?'
  )
  db.transaction((ids: number[]) => {
    ids.forEach((id, index) => stmt.run(index + 1, playlistId, id))
  })(orderedTrackIds)
}

/** 歌单内容按 position 取，返回完整 Track（不是 id），渲染层可直接播放。 */
export function getPlaylistTracks(playlistId: number): Track[] {
  const rows = getDb()
    .prepare(
      `SELECT t.* FROM tracks t
         JOIN playlist_items i ON i.track_id = t.id
        WHERE i.playlist_id = ?
        ORDER BY i.position`
    )
    .all(playlistId) as TrackRow[]
  return rows.map(mapTrack)
}

/** 无标签文件用文件名兜底：去掉最后一个扩展名，保留前面的点（如 `01. Intro.mp3` → `01. Intro`）。 */
export function guessTitleFromPath(path: string): string {
  const name = basename(path)
  const ext = extname(path)
  return name.slice(0, name.length - (ext.length ? ext.length + 1 : 0))
}
