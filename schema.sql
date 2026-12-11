-- D1 建表语句（本轮从线上库导出，13 张业务表）
-- 说明：Worker 的 ensureTable() 会在运行时自动建表；本文件作为 DDL 参考/灾难恢复用。

CREATE TABLE auth_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, path TEXT, ua TEXT, auth_hdr TEXT, body_keys TEXT, username TEXT, ok INTEGER, note TEXT);

CREATE TABLE boxset_favorites (user_id INTEGER NOT NULL, boxset_id TEXT NOT NULL, PRIMARY KEY (user_id, boxset_id));

CREATE TABLE covers (key TEXT PRIMARY KEY, mtime INTEGER DEFAULT 0);

CREATE TABLE drive_accounts (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       driver TEXT NOT NULL,
       name TEXT NOT NULL,
       credentials TEXT NOT NULL DEFAULT '{}',
       created_at INTEGER,
       UNIQUE(driver, name)
     );

CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  library_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  year TEXT,
  plot TEXT,
  poster TEXT,
  fanart TEXT,
  runtime INTEGER NOT NULL DEFAULT 0,
  genres TEXT,
  tags TEXT,
  strm_path TEXT NOT NULL,
  strm_url TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  series_id INTEGER,
  season_number INTEGER,
  episode_number INTEGER,
  parent_id INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0, logo_path TEXT, thumb_path TEXT, banner_path TEXT, rating REAL DEFAULT 0, mpaa TEXT, directors TEXT, actors TEXT, num TEXT, premiered TEXT, tagline TEXT, studios TEXT, tmdb_id TEXT, imdb_id TEXT, series TEXT, label TEXT, set_name TEXT, strm_content TEXT, stills TEXT, parts TEXT, original_title TEXT, sort_title TEXT, country TEXT, language TEXT, writers TEXT, trailer TEXT, releasedate TEXT, media_streams TEXT, date_created INTEGER DEFAULT 0, primary_image_aspect_ratio REAL DEFAULT 0, original_language TEXT, pick_code TEXT, media_source TEXT, parts_media TEXT,
  UNIQUE(library_id, strm_path)
);

CREATE TABLE libraries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at INTEGER NOT NULL
, local_dir TEXT, sort_order INTEGER DEFAULT 0, paths TEXT, driver TEXT, account TEXT, root TEXT);

CREATE TABLE persons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  sort_name TEXT,
  original_title TEXT,
  tmdb_id TEXT,
  imdb_id TEXT,
  overview TEXT,
  birthday TEXT,
  deathday TEXT,
  birthplace TEXT,
  thumb TEXT,
  date_created INTEGER DEFAULT 0,
  taglines TEXT,
  production_year INTEGER DEFAULT 0,
  known_for_department TEXT,
  gender TEXT,
  home_page_url TEXT,
  provider_ids TEXT,
  tags TEXT
, measurements TEXT, height_cm INTEGER DEFAULT 0, weight_kg REAL DEFAULT 0, cup_size TEXT);

CREATE TABLE play_cache (cache_key TEXT PRIMARY KEY, url TEXT NOT NULL, expires INTEGER NOT NULL);

CREATE TABLE play_history (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, item_id TEXT NOT NULL, item_name TEXT, ended_at INTEGER NOT NULL, position_ticks INTEGER DEFAULT 0, duration_sec INTEGER DEFAULT 0, client TEXT, device TEXT, completed INTEGER DEFAULT 0, watched_sec INTEGER DEFAULT 0);

CREATE TABLE play_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, item_id TEXT, driver TEXT, path TEXT, ms INTEGER, ok INTEGER);

CREATE TABLE req_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  query TEXT,
  status INTEGER,
  token TEXT
);

CREATE TABLE scan_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  library_id INTEGER NOT NULL,
  queue TEXT NOT NULL,
  status TEXT NOT NULL,
  scanned INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE scrape_items (id INTEGER PRIMARY KEY AUTOINCREMENT, path_id TEXT DEFAULT '', driver TEXT DEFAULT '', kind TEXT DEFAULT '', src_id TEXT DEFAULT '', src_name TEXT DEFAULT '', src_path TEXT DEFAULT '', code TEXT DEFAULT '', title TEXT DEFAULT '', original_title TEXT DEFAULT '', year TEXT DEFAULT '', plot TEXT DEFAULT '', date TEXT DEFAULT '', runtime INTEGER DEFAULT 0, rating REAL DEFAULT 0, studio TEXT DEFAULT '', label TEXT DEFAULT '', director TEXT DEFAULT '', genres TEXT DEFAULT '', tags TEXT DEFAULT '', actors TEXT DEFAULT '', poster TEXT DEFAULT '', fanart TEXT DEFAULT '', tmdb_id TEXT DEFAULT '', source TEXT DEFAULT '', meta_json TEXT DEFAULT '', folder_name TEXT DEFAULT '', file_name TEXT DEFAULT '', status TEXT DEFAULT 'scraped', created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0, failed_reason TEXT DEFAULT '', attempts INTEGER DEFAULT 0);

CREATE TABLE scrape_records (id INTEGER PRIMARY KEY AUTOINCREMENT, path_id TEXT DEFAULT '', kind TEXT DEFAULT '', driver TEXT DEFAULT '', src_name TEXT DEFAULT '', src_id TEXT DEFAULT '', code TEXT DEFAULT '', title TEXT DEFAULT '', year TEXT DEFAULT '', folder_preview TEXT DEFAULT '', status TEXT DEFAULT 'scraped', message TEXT DEFAULT '', batch_id TEXT DEFAULT '', created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0, missing TEXT DEFAULT '');

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  user_name TEXT NOT NULL,
  client TEXT,
  device TEXT,
  last_activity INTEGER NOT NULL,
  now_playing INTEGER,
  position_ticks INTEGER NOT NULL DEFAULT 0,
  is_paused INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE "user_data" (
  user_id INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  is_favorite INTEGER DEFAULT 0,
  play_count INTEGER DEFAULT 0,
  playback_position_ticks INTEGER DEFAULT 0,
  last_played_date TEXT,
  PRIMARY KEY (user_id, item_id)
);

CREATE TABLE user_library_access (
  user_id INTEGER NOT NULL,
  library_id INTEGER NOT NULL,
  PRIMARY KEY (user_id, library_id)
);

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_items_library ON items(library_id);

CREATE INDEX idx_items_parent ON items(parent_id);

CREATE INDEX idx_items_series ON items(series_id);

CREATE INDEX idx_items_type ON items(library_id, type);

CREATE INDEX idx_persons_name ON persons(name);

CREATE INDEX idx_play_history_end ON play_history(ended_at);

CREATE INDEX idx_play_history_user ON play_history(user_id, ended_at);

CREATE INDEX idx_req_log_ts ON req_log(ts);

CREATE INDEX idx_scrape_items_path ON scrape_items (path_id, status);

CREATE UNIQUE INDEX idx_scrape_items_src ON scrape_items (driver, src_id);

CREATE INDEX idx_scrape_records_created ON scrape_records (created_at DESC);

CREATE INDEX idx_scrape_records_status ON scrape_records (status, created_at DESC);

CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE INDEX idx_tokens_user ON tokens(user_id);

CREATE INDEX idx_ula_user ON user_library_access(user_id);

CREATE INDEX idx_user_data_item ON user_data(item_id);
