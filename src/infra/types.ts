export interface Env {
  // 固定在亚太的抓取器（javdb / jav50 地区封锁用，见 src/fetcher.ts）
  FETCHER: DurableObjectNamespace;
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_PASSWORD?: string;
  CI_REFRESH_TOKEN?: string;   // DO 亚太代理鉴权 + /api/115/refresh 的 CI 密钥
  REQ_LOG?: string;
  PLAY_LOG?: string;   // 设 "1" 才把播放解析记录写进 play_log（默认关，省 D1 写入额度）
  GH_TOKEN?: string;
  MEDIA_REPO?: string;
  MEDIA_BRANCH?: string;
  ACTOR_REPO?: string;
  EDGEONE_RELAY?: string;
  /**
   * CORS 白名单：逗号分隔的完整 Origin（如 `https://re.icefire000.eu.org,https://rust-em-cf.2435817633.workers.dev`）。
   * 不配置时只允许「同源」请求跨域访问，等于关闭第三方网页调用。
   */
  ALLOWED_ORIGINS?: string;
  /**
   * 图片接口鉴权模式：
   *  - `warn`（默认）：不带 token 时放行，只在响应头里打 `X-Img-Auth` 方便观察；
   *  - `enforce`：不带 token 直接 401，带 token 但无库权限 403。
   */
  IMG_AUTH?: string;
  /**
   * 密码哈希（PBKDF2-SHA256）迭代次数。默认 10000（Workers 免费版 10ms CPU 限制下的保守值）；
   * 付费版建议 100000+。取值范围 1000~200000。
   */
  PASSWORD_ITERATIONS?: string;
}

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  is_admin: number;
  enable_live_tv?: number;
}

export interface LibraryRow {
  id: number;
  name: string;
  type: string;
  path: string;
  local_dir?: string | null;
  /** 多目录：JSON 字符串数组，如 ["strm/a","strm/b"]；为空时回落到 path */
  paths?: string | null;
  /** 这个库绑定的网盘驱动（空=继承全局媒体库根） */
  driver?: string | null;
  account?: string | null;
  root?: string | null;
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
  /** 每个分片各自的 mediainfo（JSON 数组：size/runtime/mediaSource/mediaStreams） */
  parts_media?: string | null;
  original_title?: string | null;
  sort_title?: string | null;
  country?: string | null;
  language?: string | null;
  writers?: string | null;
  trailer?: string | null;
  releasedate?: string | null;
  media_streams?: string | null;
  media_source?: string | null;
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
