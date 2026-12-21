/**
 * D1 建表语句 —— **全项目唯一来源**
 *
 * 之前建表分散在四处：根目录 schema.sql（没人执行、且已漂移缺 3 张表）、
 * db.ts 建 settings、driveaccounts.ts 建 drive_accounts、playback.ts 建 play_log。
 * 现在统一到这里：内容从线上库导出，全部带 IF NOT EXISTS，可重复执行。
 *
 * Worker 首次用到数据库时执行一次（每个 isolate 一次，之后走内存标记）。
 */

import type { Env } from './types';

export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS auth_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, path TEXT, ua TEXT, auth_hdr TEXT, body_keys TEXT, username TEXT, ok INTEGER, note TEXT)`,
  `CREATE TABLE IF NOT EXISTS boxset_favorites (user_id INTEGER NOT NULL, boxset_id TEXT NOT NULL, PRIMARY KEY (user_id, boxset_id))`,
  `CREATE TABLE IF NOT EXISTS name_ids ( id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL )`,
  `CREATE TABLE IF NOT EXISTS drive_accounts ( id INTEGER PRIMARY KEY AUTOINCREMENT, driver TEXT NOT NULL, name TEXT NOT NULL, credentials TEXT NOT NULL DEFAULT '{}', created_at INTEGER, UNIQUE(driver, name) )`,
  `CREATE TABLE IF NOT EXISTS items ( id INTEGER PRIMARY KEY AUTOINCREMENT, library_id INTEGER NOT NULL, title TEXT NOT NULL, type TEXT NOT NULL, year TEXT, plot TEXT, poster TEXT, fanart TEXT, runtime INTEGER NOT NULL DEFAULT 0, genres TEXT, tags TEXT, strm_path TEXT NOT NULL, strm_url TEXT, size INTEGER NOT NULL DEFAULT 0, mtime INTEGER NOT NULL DEFAULT 0, series_id INTEGER, season_number INTEGER, episode_number INTEGER, parent_id INTEGER, updated_at INTEGER NOT NULL DEFAULT 0, logo_path TEXT, thumb_path TEXT, banner_path TEXT, rating REAL DEFAULT 0, mpaa TEXT, directors TEXT, actors TEXT, num TEXT, premiered TEXT, tagline TEXT, studios TEXT, tmdb_id TEXT, imdb_id TEXT, series TEXT, label TEXT, set_name TEXT, strm_content TEXT, stills TEXT, parts TEXT, original_title TEXT, sort_title TEXT, country TEXT, language TEXT, writers TEXT, trailer TEXT, releasedate TEXT, media_streams TEXT, date_created INTEGER DEFAULT 0, primary_image_aspect_ratio REAL DEFAULT 0, original_language TEXT, pick_code TEXT, media_source TEXT, parts_media TEXT, UNIQUE(library_id, strm_path) )`,
  `CREATE TABLE IF NOT EXISTS libraries ( id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL, path TEXT NOT NULL, created_at INTEGER NOT NULL , local_dir TEXT, sort_order INTEGER DEFAULT 0, paths TEXT, driver TEXT, account TEXT, root TEXT)`,
  `CREATE TABLE IF NOT EXISTS persons ( id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, sort_name TEXT, original_title TEXT, tmdb_id TEXT, imdb_id TEXT, overview TEXT, birthday TEXT, deathday TEXT, birthplace TEXT, thumb TEXT, date_created INTEGER DEFAULT 0, taglines TEXT, production_year INTEGER DEFAULT 0, known_for_department TEXT, gender TEXT, home_page_url TEXT, provider_ids TEXT, tags TEXT , measurements TEXT, height_cm INTEGER DEFAULT 0, weight_kg REAL DEFAULT 0, cup_size TEXT)`,
  `CREATE TABLE IF NOT EXISTS play_cache (cache_key TEXT PRIMARY KEY, url TEXT NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS play_history (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, item_id TEXT NOT NULL, item_name TEXT, ended_at INTEGER NOT NULL, position_ticks INTEGER DEFAULT 0, duration_sec INTEGER DEFAULT 0, client TEXT, device TEXT, completed INTEGER DEFAULT 0, watched_sec INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS play_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, item_id TEXT, driver TEXT, path TEXT, ms INTEGER, ok INTEGER)`,
  `CREATE TABLE IF NOT EXISTS req_log ( id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, query TEXT, status INTEGER, token TEXT, body TEXT, client TEXT, duration_ms INTEGER )`,
  `CREATE TABLE IF NOT EXISTS scan_jobs ( id INTEGER PRIMARY KEY AUTOINCREMENT, library_id INTEGER NOT NULL, queue TEXT NOT NULL, status TEXT NOT NULL, scanned INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, error TEXT, updated_at INTEGER NOT NULL )`,
  `CREATE TABLE IF NOT EXISTS scrape_items (id INTEGER PRIMARY KEY AUTOINCREMENT, path_id TEXT DEFAULT '', driver TEXT DEFAULT '', kind TEXT DEFAULT '', src_id TEXT DEFAULT '', src_name TEXT DEFAULT '', src_path TEXT DEFAULT '', code TEXT DEFAULT '', title TEXT DEFAULT '', original_title TEXT DEFAULT '', year TEXT DEFAULT '', plot TEXT DEFAULT '', date TEXT DEFAULT '', runtime INTEGER DEFAULT 0, rating REAL DEFAULT 0, studio TEXT DEFAULT '', label TEXT DEFAULT '', director TEXT DEFAULT '', genres TEXT DEFAULT '', tags TEXT DEFAULT '', actors TEXT DEFAULT '', poster TEXT DEFAULT '', fanart TEXT DEFAULT '', tmdb_id TEXT DEFAULT '', source TEXT DEFAULT '', meta_json TEXT DEFAULT '', folder_name TEXT DEFAULT '', file_name TEXT DEFAULT '', status TEXT DEFAULT 'scraped', created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0, failed_reason TEXT DEFAULT '', attempts INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS scrape_records (id INTEGER PRIMARY KEY AUTOINCREMENT, path_id TEXT DEFAULT '', kind TEXT DEFAULT '', driver TEXT DEFAULT '', src_name TEXT DEFAULT '', src_id TEXT DEFAULT '', code TEXT DEFAULT '', title TEXT DEFAULT '', year TEXT DEFAULT '', folder_preview TEXT DEFAULT '', status TEXT DEFAULT 'scraped', message TEXT DEFAULT '', batch_id TEXT DEFAULT '', created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0, missing TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS sessions ( id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, user_name TEXT NOT NULL, client TEXT, device TEXT, last_activity INTEGER NOT NULL, now_playing INTEGER, position_ticks INTEGER NOT NULL DEFAULT 0, is_paused INTEGER NOT NULL DEFAULT 0 )`,
  `CREATE TABLE IF NOT EXISTS settings ( key TEXT PRIMARY KEY, value TEXT )`,
  `CREATE TABLE IF NOT EXISTS covers ( key TEXT PRIMARY KEY, mtime INTEGER DEFAULT 0 )`,
  `CREATE TABLE IF NOT EXISTS thumbs ( key TEXT PRIMARY KEY, mtime INTEGER DEFAULT 0 )`,
  `CREATE TABLE IF NOT EXISTS tokens ( token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, session_id TEXT NOT NULL, created_at INTEGER NOT NULL )`,
  `CREATE TABLE IF NOT EXISTS "user_data" ( user_id INTEGER NOT NULL, item_id TEXT NOT NULL, is_favorite INTEGER DEFAULT 0, play_count INTEGER DEFAULT 0, playback_position_ticks INTEGER DEFAULT 0, last_played_date TEXT, PRIMARY KEY (user_id, item_id) )`,
  `CREATE TABLE IF NOT EXISTS user_library_access ( user_id INTEGER NOT NULL, library_id INTEGER NOT NULL, PRIMARY KEY (user_id, library_id) )`,
  `CREATE TABLE IF NOT EXISTS users ( id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, enable_live_tv INTEGER NOT NULL DEFAULT 1 )`,
  `CREATE INDEX IF NOT EXISTS idx_items_library ON items(library_id)`,
  `CREATE INDEX IF NOT EXISTS idx_items_parent ON items(parent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_items_series ON items(series_id)`,
  `CREATE INDEX IF NOT EXISTS idx_items_type ON items(library_id, type)`,
  `CREATE INDEX IF NOT EXISTS idx_persons_name ON persons(name)`,
  `CREATE INDEX IF NOT EXISTS idx_play_history_end ON play_history(ended_at)`,
  `CREATE INDEX IF NOT EXISTS idx_play_history_user ON play_history(user_id, ended_at)`,
  `CREATE INDEX IF NOT EXISTS idx_req_log_ts ON req_log(ts)`,
  `CREATE INDEX IF NOT EXISTS idx_scrape_items_path ON scrape_items (path_id, status)`,
  // 旧索引 idx_scrape_items_src (driver, src_id) 已移除：src_id 默认是空串，
  // 同一 driver 下所有拿不到 fid 的条目会被压成一行、元数据互相覆盖。
  // 新的唯一键加上 path_id，避免误伤同一刮削路径下的多条记录。
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_scrape_items_path ON scrape_items (driver, path_id, src_id)`,
  `CREATE INDEX IF NOT EXISTS idx_scrape_records_created ON scrape_records (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_scrape_records_status ON scrape_records (status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ula_user ON user_library_access(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_user_data_item ON user_data(item_id)`,
  // 首页/最近添加：原来按 mtime / updated_at 排序全表扫 + 临时排序
  `CREATE INDEX IF NOT EXISTS idx_items_lib_type_mtime ON items(library_id, type, mtime DESC)`,
  // 列表排序索引（实测 10 万行：8.9~12ms → 0.09~0.13ms，快约 100 倍）
  // 面板 /api/home 的 ORDER BY title；Emby 的 COALESCE(mtime,0) / COALESCE(NULLIF(sort_title,''),title)
  // 都是表达式/复合排序，普通索引盖不住 → 每次翻页 USE TEMP B-TREE 排全库。
  `CREATE INDEX IF NOT EXISTS idx_items_lib_type_title ON items(library_id, type, title)`,
  `CREATE INDEX IF NOT EXISTS idx_items_lib_mtime ON items(library_id, COALESCE(mtime,0) DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_items_lib_sortname ON items(library_id, COALESCE(NULLIF(sort_title,''),title))`,
  `CREATE INDEX IF NOT EXISTS idx_items_mtime ON items(mtime DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_items_updated ON items(updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_items_series_type ON items(series_id, type, season_number, episode_number)`,
  `CREATE INDEX IF NOT EXISTS idx_items_strm_path ON items(strm_path)`,
  `CREATE INDEX IF NOT EXISTS idx_items_set_name ON items(set_name)`,
  // 进行中播放记录的部分唯一索引（两台设备同时播同一集时会重复收口）
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_play_history_open ON play_history(user_id, item_id) WHERE ended_at = 0`,
  // 重复保存同一目录会建两行 libraries，按 local_dir 取回时拿到哪行看运气
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_libraries_path ON libraries(path)`,
  // 演员查询用 lower(trim(name))，但 name 的 UNIQUE 区分大小写/空格
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_persons_norm ON persons(lower(trim(name)))`,
  // 刮削记录重复跑会产生重复行
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_scrape_records_batch ON scrape_records(path_id, batch_id, src_id)`,
  `CREATE INDEX IF NOT EXISTS idx_play_cache_expires ON play_cache(expires)`,
  `CREATE INDEX IF NOT EXISTS idx_auth_log_ts ON auth_log(ts)`,
];

let schemaReady: Promise<void> | null = null;

/**
 * 幂等建表：并发调用只会真正执行一次；失败后清空标记，下次重试。
 * 单次开销 = 一次 D1 batch（36 条 DDL，实测几十毫秒）。
 */
export function ensureSchema(env: Env): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      try {
        await env.DB.batch(SCHEMA_STATEMENTS.map((s) => env.DB.prepare(s)));
        // 兼容已有库：users 表加 enable_live_tv 列（重复列错误忽略）
        try { await env.DB.prepare("ALTER TABLE users ADD COLUMN enable_live_tv INTEGER DEFAULT 1").run(); } catch { /* 列已存在 */ }
        for (const col of ["body TEXT", "client TEXT", "duration_ms INTEGER"]) {
          try { await env.DB.prepare(`ALTER TABLE req_log ADD COLUMN ${col}`).run(); } catch { /* 列已存在 */ }
        }
      } catch (e) {
        schemaReady = null;   // 允许下次重试
        throw e;
      }
    })();
  }
  return schemaReady;
}
