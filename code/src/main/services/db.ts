/**
 * Lyra · db
 *
 * SQLite 生命周期与迁移：打开数据库、设置 pragma、按版本执行建表/补列，并导出事务辅助函数。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

let instance: Database.Database | null = null

// 结构版本写在 SQLite 的 user_version 里，不额外建版本表。
// 升到 4 时要同时补 migrate() 的分支，不要只改这个常量。
const SCHEMA_VERSION = 3

/**
 * 全量建表脚本，使用 IF NOT EXISTS，因此可重复执行。
 *
 * 表职责：
 * - tracks：曲目主表，path 唯一，收藏/评分/播放统计与文件元数据同表；
 * - playlists / playlist_items：歌单及排序，多对多且带 ON DELETE CASCADE；
 * - scan_folders：用户添加的扫描根目录；
 * - unsupported_files：扫描时识别但不入库的文件，供「不支持」页展示；
 * - settings：键值配置，渲染层设置与主进程共享；
 * - extensions：扩展的元数据与授权快照。
 *
 * 注意 tracks 的列顺序不重要，但新增列必须同时加到 SCHEMA 和 migrate 的补列数组，
 * 否则老库升级后会缺列。
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS tracks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  path          TEXT NOT NULL UNIQUE,
  kind          TEXT NOT NULL DEFAULT 'audio',
  title         TEXT NOT NULL DEFAULT '',
  artist        TEXT NOT NULL DEFAULT '',
  album         TEXT NOT NULL DEFAULT '',
  album_artist  TEXT NOT NULL DEFAULT '',
  track_no      INTEGER,
  disc_no       INTEGER,
  year          INTEGER,
  genre         TEXT NOT NULL DEFAULT '',
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  bitrate       INTEGER,
  sample_rate   INTEGER,
  channels      INTEGER,
  codec         TEXT NOT NULL DEFAULT '',
  width         INTEGER,
  height        INTEGER,
  size          INTEGER NOT NULL DEFAULT 0,
  mtime         INTEGER NOT NULL DEFAULT 0,
  added_at      INTEGER NOT NULL DEFAULT 0,
  cover_hash    TEXT,
  poster_hash   TEXT,
  lyrics_path   TEXT,
  decoded_path  TEXT,
  decoder_id    TEXT NOT NULL DEFAULT '',
  decoder_name  TEXT NOT NULL DEFAULT '',
  play_count    INTEGER NOT NULL DEFAULT 0,
  last_played_at INTEGER,
  rating        INTEGER NOT NULL DEFAULT 0,
  favorite      INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);
CREATE INDEX IF NOT EXISTS idx_tracks_kind ON tracks(kind);
CREATE INDEX IF NOT EXISTS idx_tracks_last_played ON tracks(last_played_at);

CREATE TABLE IF NOT EXISTS playlists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS playlist_items (
  playlist_id INTEGER NOT NULL,
  track_id    INTEGER NOT NULL,
  position    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (playlist_id, track_id),
  FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
  FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_playlist_items ON playlist_items(playlist_id, position);

CREATE TABLE IF NOT EXISTS scan_folders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  path        TEXT NOT NULL UNIQUE,
  added_at    INTEGER NOT NULL,
  last_scan_at INTEGER
);

CREATE TABLE IF NOT EXISTS unsupported_files (
  path     TEXT PRIMARY KEY,
  reason   TEXT NOT NULL,
  detail   TEXT NOT NULL DEFAULT '',
  seen_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS extensions (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  version             TEXT NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 0,
  granted_permissions TEXT NOT NULL DEFAULT '[]',
  installed_at        INTEGER NOT NULL,
  api_version         INTEGER NOT NULL DEFAULT 1
);
`

/**
 * 打开（或创建）数据库并完成迁移。
 *
 * - WAL 让读写不互相阻塞，扫描入库时 UI 仍能查询；
 * - `synchronous = NORMAL` 在 WAL 下已足够安全，比 FULL 快很多；
 * - 外键必须显式打开，SQLite 默认是关的，否则歌单删除不会级联。
 */
export function openDatabase(filePath: string): Database.Database {
  mkdirSync(dirname(filePath), { recursive: true })
  const db = new Database(filePath)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  migrate(db)
  instance = db
  return db
}

/** 读取表当前列名；表名只来自内部常量，不接受外部输入。 */
function tableColumns(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
}

/**
 * 幂等补列：列定义字符串的第一段就是列名。
 * 只在缺列时 ALTER，避免每次启动都做无意义的 DDL。
 */
function ensureColumn(db: Database.Database, table: string, definition: string): void {
  const name = definition.split(/\s+/)[0]
  if (tableColumns(db, table).includes(name)) return
  // CREATE TABLE IF NOT EXISTS 不会给老库补列：缺哪列补哪列，别等用到时才炸
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`)
}

/**
 * 顺序：先建新表 → 再给老表补列 → 最后建依赖新列的索引。
 * 索引必须放在补列之后，否则老库会因为列不存在而直接迁移失败。
 */
function migrate(db: Database.Database): void {
  const version = db.pragma('user_version', { simple: true }) as number
  db.exec(SCHEMA)

  // 老库（1.x 建的表）逐列补齐；新库走到这里时全都是已有的，等于白跑一遍
  const trackColumns = [
    "kind TEXT NOT NULL DEFAULT 'audio'",
    "album_artist TEXT NOT NULL DEFAULT ''",
    'disc_no INTEGER',
    "genre TEXT NOT NULL DEFAULT ''",
    'sample_rate INTEGER',
    'channels INTEGER',
    "codec TEXT NOT NULL DEFAULT ''",
    'width INTEGER',
    'height INTEGER',
    'poster_hash TEXT',
    'lyrics_path TEXT',
    'decoded_path TEXT',
    "decoder_id TEXT NOT NULL DEFAULT ''",
    "decoder_name TEXT NOT NULL DEFAULT ''",
    'play_count INTEGER NOT NULL DEFAULT 0',
    'last_played_at INTEGER',
    'rating INTEGER NOT NULL DEFAULT 0',
    'favorite INTEGER NOT NULL DEFAULT 0'
  ]
  for (const column of trackColumns) ensureColumn(db, 'tracks', column)
  ensureColumn(db, 'extensions', 'api_version INTEGER NOT NULL DEFAULT 1')

  db.exec('CREATE INDEX IF NOT EXISTS idx_tracks_favorite ON tracks(favorite, added_at)')

  if (version < SCHEMA_VERSION) db.pragma(`user_version = ${SCHEMA_VERSION}`)
}

export function getDb(): Database.Database {
  if (!instance) throw new Error('数据库尚未初始化')
  return instance
}

export function closeDatabase(): void {
  instance?.close()
  instance = null
}
