export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_PASSWORD?: string;
  REQ_LOG?: string;
  GH_TOKEN?: string;
  MEDIA_REPO?: string;
  MEDIA_BRANCH?: string;
  ACTOR_REPO?: string;
  EDGEONE_RELAY?: string;
}

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  is_admin: number;
}

export interface LibraryRow {
  id: number;
  name: string;
  type: string;
  path: string;
  local_dir?: string | null;
  /** 多目录：JSON 字符串数组，如 ["strm/a","strm/b"]；为空时回落到 path */
  paths?: string | null;
}

export interface ItemRow {
  id: number;
  library_id: number;
  title: string;
  type: string;
  year: string | null;
  plot: string | null;
  poster: string | null;
  fanart: string | null;
  runtime: number;
  genres: string | null;
  tags: string | null;
  strm_path: string;
  strm_url: string | null;
  pick_code?: string | null;
  size: number;
  mtime: number;
  series_id: number | null;
  season_number: number | null;
  episode_number: number | null;
  parent_id: number | null;
  // 对齐 rust-em 的扩展字段（D1 已迁移）
  logo_path?: string | null;
  thumb_path?: string | null;
  banner_path?: string | null;
  rating?: number | null;
  mpaa?: string | null;
  directors?: string | null;
  actors?: string | null;
  num?: string | null;
  premiered?: string | null;
  tagline?: string | null;
  studios?: string | null;
  tmdb_id?: string | null;
  imdb_id?: string | null;
  series?: string | null;
  label?: string | null;
  set_name?: string | null;
  strm_content?: string | null;
  stills?: string | null;
  parts?: string | null;
  original_title?: string | null;
  sort_title?: string | null;
  country?: string | null;
  language?: string | null;
  writers?: string | null;
  trailer?: string | null;
  releasedate?: string | null;
  media_streams?: string | null;
  date_created?: number | null;
  primary_image_aspect_ratio?: number | null;
  original_language?: string | null;
}

export interface SessionRow {
  id: string;
  user_id: number;
  user_name: string;
  client: string | null;
  device: string | null;
  last_activity: number;
  now_playing: number | null;
  position_ticks: number;
  is_paused: number;
}
