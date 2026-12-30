import { uuidOf } from "../infra/crypto";
export function productionYearOf(row: any): number | null {
  const y = Number(row && row.year);
  if (Number.isFinite(y) && y > 0) return y;
  const m = String((row && (row.premiered || row.releasedate)) || "").match(/^(\d{4})/);
  return m ? Number(m[1]) : null;   // 没有年份就返回 null（客户端显示空白，而不是 0）
}





import type { Env, ItemRow, LibraryRow, UserRow } from "../infra/types";
import { isoDate, nowSec, SERVER_ID, embyDate } from "../infra/util";
import { memoize, memoizeEdge } from "../infra/memo";







export const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/** 按文件魔数判断真实图片格式：刮削抓图带 Accept: image/webp，TMDB 等会回 WebP 字节
 *  但保存名仍是 .jpg；若按文件名/网盘 content-type 标成 image/jpeg，安卓客户端解不出来 → 显示空白
 *  （2026-12-17 实测：Series poster.jpg 内容是 RIFF..WEBP，电影海报是 JPEG 正常）。 */
export function sniffImageMime(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    // ISO-BMFF：avif / heic
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "heic" || brand === "heix" || brand === "mif1") return "image/heic";
  }
  return "";
}

/** 从 GitHub raw 读取仓库媒体文件（私有仓库需带 GH_TOKEN）。repoPath 形如 strm/电影/xxx.jpg */
/**
 * 从 GitHub raw 取仓库文件。
 * 注意：带 Authorization 头的响应 Cloudflare 默认不缓存（cf.cacheTtl 不生效），
 * 所以这里用 Cache API 显式缓存，第二次起直接从 CF 边缘返回，不再回源 GitHub。
 */
/** 找到这条路径所属的、绑定了驱动的媒体库（取最长的前缀匹配） */
async function libraryRootForPath(
  env: Env, clean: string,
): Promise<{ base: string; driver: string; account: string; root: string } | null> {
  try {
    const rows = await env.DB.prepare(
      "SELECT driver, account, root FROM libraries WHERE driver IS NOT NULL AND driver != ''",
    ).all<{ driver: string; account: string | null; root: string | null }>();
    let best: { base: string; driver: string; account: string; root: string } | null = null;
    for (const r of rows.results || []) {
      const parts = [r.driver === "115" ? "115" : r.driver, r.account, r.root].filter(Boolean).map(String);
      const base = `strm/${parts.join("/")}`;
      if (clean === base || clean.startsWith(`${base}/`)) {
        if (!best || base.length > best.base.length) {
          best = { base, driver: String(r.driver), account: String(r.account || ""), root: String(r.root || "") };
        }
      }
    }
    return best;
  } catch { return null; }
}

/** 按库绑定的驱动取文件字节（图片/缩略图） */
async function libraryBytes(
  env: Env, lib: { base: string; driver: string; account: string; root: string }, clean: string,
): Promise<{ body: ArrayBuffer; type: string } | null> {
  const rel = clean.slice(lib.base.length).replace(/^\/+/, "");
  if (!rel) return null;
  if (lib.driver === "onedrive") {
    const { graphBytes } = await import("../infra/graph");
    const r = await graphBytes(env, lib.root, rel);
    if (!r) return null;
    const body = await r.arrayBuffer();
    return { body, type: sniffImageMime(body) || r.headers.get("content-type") || "image/jpeg" };
  }
  if (lib.driver === "openlist") {
    const { fileBytes } = await import("../drives/driveopenlist");
    return await fileBytes(env, [lib.root, rel].filter(Boolean).join("/"), lib.account);
  }
  if (lib.driver === "139" || lib.driver === "mcloud") {
    const { pathToId, directById } = await import("../drives/drive139");
    const id = await pathToId(env, `/${rel}`);
    if (!id) return null;
    const url = await directById(env, id);
    if (!url) return null;
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) return null;
    return { body: await r.arrayBuffer(), type: r.headers.get("content-type") || "image/jpeg" };
  }
  return null;
}

/** 封面表 key -> mtime；用于给封面图片 tag 带版本。
 *  30s 进程内缓存：Views/Filters/Genres 每次都全表读 1700+ 行 covers（实测慢），
 *  封面只在用户点「生成封面」时变，30s 陈旧窗口可接受（且 DTO/图片都有边缘缓存）。 */
let coverMapCache: { at: number; map: Map<string, number> } | null = null;
export async function loadCoverMap(env: Env): Promise<Map<string, number>> {
  const now = Date.now();
  if (coverMapCache && now - coverMapCache.at < 30_000) return coverMapCache.map;
  const m = new Map<string, number>();
  try {
    // 优先读单行快照 settings.covers_map（1 行读，替代 covers 全表 1757 行/次）。
    // generate-covers.mjs 写完 covers 表后同步写这个快照。
    const snap = await env.DB.prepare("SELECT value FROM settings WHERE key = 'covers_map'").first<{ value: string }>();
    if (snap?.value) {
      const obj = JSON.parse(snap.value) as Record<string, number>;
      for (const k of Object.keys(obj)) m.set(k, Number(obj[k]) || 0);
    } else {
      const cv = await env.DB.prepare("SELECT key, mtime FROM covers").all<{ key: string; mtime: number }>();
      for (const r of cv.results) m.set(String(r.key), Number(r.mtime) || 0);
    }
  } catch { /* 表不存在时忽略 */ }
  coverMapCache = { at: now, map: m };
  return m;
}
/** 封面图片 tag：按标准 Emby（Jellyfin ImageProcessor.GetImageCacheTag）生成为纯 hex 缓存键。
 *  标准实现是 MD5(baseItemPath + ticks).ToString("N")，即 32 位十六进制字符串。
 *  我们无 MD5，用 shortHash(FNV-1a 64bit) 生成 16 位 hex，同为纯 ASCII hex。
 *  之前 tag 形如 `genre_l32_动作_cover_<mtime>` 含中文，严格校验 tag 格式的客户端
 *  （CapyPlayer）会跳过图片请求；Hills/Yamby 宽松所以正常。
 *  tag 只做客户端/Worker 缓存键，图片接口靠 URL path 的 id 找图，格式改为 hex 不影响定位。 */
export function coverTag(key: string, mtime: number): string {
  return shortHash(`${key}|${mtime}`);
}

/** 读取拼接封面：优先面板媒体根（OneDrive）的 covers/，读不到回退 GitHub 仓库。
 *  coverPath 形如 covers/lib_4.jpg。 */
export async function coverBytes(coverPath: string, env: Env, ctx?: ExecutionContext): Promise<Response | null> {
  const rel = String(coverPath || "").replace(/^meta\/covers\//, "").replace(/^covers\//, "").replace(/^\/+/, "");
  if (!rel) return null;
  try {
    const { getMediaBackend, graphBytes } = await import("../infra/graph");
    const mb = await getMediaBackend(env);
    if (mb.backend === "onedrive" && mb.root) {
      const r = await graphBytes(env, mb.root, `covers/${rel}`);
      if (r) return r;
    }
  } catch { /* 回退 */ }
  return await githubRaw(coverPath, env, ctx);
}

export async function githubRaw(repoPath: string, env: Env, ctx?: ExecutionContext): Promise<Response | null> {
  // 媒体库根在网盘时，媒体文件（strm 前缀）直接走网盘，不再先试 GitHub 再兜底；
  // 封面/缩略图（meta/*）永远在仓库，照旧走 GitHub。
  {
    const clean = repoPath.replace(/^\/+/, "");
    if (clean === "strm" || clean.startsWith("strm/")) {
      // 1) 先看这条路径是不是某条「绑定驱动」的媒体库 → 按那个盘取
      try {
        const lib = await libraryRootForPath(env, clean);
        if (lib) {
          const b = await libraryBytes(env, lib, clean);
          if (b) {
            const h = new Headers();
            h.set("Content-Type", b.type);
            h.set("Cache-Control", "public, max-age=86400");
            return new Response(b.body, { status: 200, headers: h });
          }
        }
      } catch { /* 落到全局根处理 */ }
      try {
        const { getMediaBackend } = await import("../infra/graph");
        const cfg = await getMediaBackend(env);   // { backend, root }
        if (cfg.backend === "onedrive" && cfg.root) {
          const { graphBytes } = await import("../infra/graph");
          const rel = clean.replace(/^strm\//, "");
          const od = await graphBytes(env, cfg.root, rel);
          if (!od) return null;                   // 后端是网盘：取不到就是没有，不回落到 GitHub
          const buf = await od.arrayBuffer();
          const h = new Headers(od.headers);
          h.set("Content-Type", sniffImageMime(buf) || h.get("Content-Type") || "image/jpeg");
          h.set("Cache-Control", "public, max-age=86400");
          return new Response(buf, { status: 200, headers: h });
        }
        if (cfg.backend === "openlist" && cfg.root) {
          const { fileBytes } = await import("../drives/driveopenlist");
          const rel = clean.replace(/^strm\//, "");
          const f = await fileBytes(env, [cfg.root, rel].filter(Boolean).join("/"));
          if (!f) return null;
          const h = new Headers();
          h.set("Content-Type", f.type);
          h.set("Cache-Control", "public, max-age=86400");
          return new Response(f.body, { status: 200, headers: h });
        }
        // 其它后端（139 等）暂未在 Worker 侧实现取图，落到下面的仓库逻辑
      } catch { /* 走仓库 */ }
    }
  }
  const token = env.GH_TOKEN;
  const repo = env.MEDIA_REPO || "icezxf/rust-em-cf";
  const branch = env.MEDIA_BRANCH || "main";
  const cleanKey = repoPath.replace(/^\/+/, "");

  // 1) 先查 CF 边缘缓存（key 用内部域名，与 repoPath 一一对应）
  const cache = (caches as unknown as { default: Cache }).default;
  const cacheKey = new Request(`https://img-cache.internal/${branch}/${cleanKey.split("/").map(encodeURIComponent).join("/")}`);
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const buf = await hit.arrayBuffer();
        const h = new Headers(hit.headers);
        const m = sniffImageMime(buf);
        if (m) h.set("Content-Type", m);
        h.set("X-Img-Cache", "hit");
        return new Response(buf, { status: 200, headers: h });
      }
    } catch { /* ignore */ }
  }

  if (!token) return null;
  const url = `https://raw.githubusercontent.com/${repo}/${branch}/${cleanKey.split("/").map(encodeURIComponent).join("/")}`;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "rust-em-cf" },
      cf: { cacheTtl: 86400, cacheEverything: true } as Record<string, unknown>,
    } as RequestInit);
    if (!res.ok) return null;

    const body = await res.arrayBuffer();
    const type = sniffImageMime(body) || res.headers.get("Content-Type") || "application/octet-stream";
    const out = new Response(body, {
      headers: {
        "X-Img-Cache": "miss",
        "Content-Type": type,
        // 仓库内容按 commit 变，图片基本不变，缓存 1 天；刷图靠 path 变化
        "Cache-Control": "public, max-age=86400",
      },
    });
    if (cache) {
      const put = cache.put(cacheKey, out.clone()).catch(() => {});
      if (ctx) ctx.waitUntil(put);
    }
    return out;
  } catch {
    return null;
  }
}

export function itemType(type: string): string {
  switch (type) {
    case "movies":
    case "Movie": return "Movie";
    case "tvshows":
    case "Series": return "Series";
    case "Season": return "Season";
    case "Episode": return "Episode";
    default: return "Video";
  }
}

export function isFolder(type: string): boolean {
  // 与 rust-em 的 dto::is_folder 一致：只有剧集/季才算文件夹
  return type === "tvshows" || type === "Series" || type === "Season";
}

/** 用户观看状态（user_data 表） */
export type UserDataMap = { playCount: number; isFavorite: number; positionTicks: number; lastPlayed: number | null };

/** 批量取某用户对这批条目的 user_data，避免逐条查询 */
export async function loadUserData(env: Env, ids: (number | string)[], userId: number): Promise<Map<string, UserDataMap>> {
  const out = new Map<string, UserDataMap>();
  const nums = ids.map((x) => Number(x)).filter((n) => Number.isFinite(n));
  if (!nums.length) return out;
  const CHUNK = 90; // 规避 SQLite 变量上限
  for (let i = 0; i < nums.length; i += CHUNK) {
    const chunk = nums.slice(i, i + CHUNK);
    if (!chunk.length) continue;
    const ph = chunk.map(() => "?").join(",");
    try {
      const rows = await env.DB.prepare(
        `SELECT item_id, play_count, is_favorite, playback_position_ticks, last_played_date
           FROM user_data WHERE user_id = ? AND item_id IN (${ph})`,
      ).bind(userId, ...chunk.map(String)).all<{
        item_id: string; play_count: number; is_favorite: number;
        playback_position_ticks: number; last_played_date: string | null;
      }>();
      for (const r of rows.results) {
        const ts = r.last_played_date ? Number(r.last_played_date) : 0;
        out.set(String(r.item_id), {
          playCount: Number(r.play_count) || 0,
          isFavorite: Number(r.is_favorite) || 0,
          positionTicks: Number(r.playback_position_ticks) || 0,
          lastPlayed: Number.isFinite(ts) && ts > 0 ? ts : null,
        });
      }
    } catch { /* 表缺失时忽略 */ }
  }
  return out;
}

/** 从条目的 strm_content / strm_url 还原网盘真实路径（客户端详情页 Path 显示用） */
export function realPathOf(row: ItemRow | Record<string, unknown>): string {
  // 客户端「媒体信息」页直接显示这个字段。
  // 要完整（整条 strm 内容），但不带百分号编码 —— 只做一次解码用于显示，
  // 播放用的地址在 DirectStreamUrl，两者互不影响。
  const raw = String((row as Record<string, unknown>).strm_content || row.strm_url || row.strm_path || "");
  if (!raw) return "";
  try { return decodeURIComponent(raw); } catch { return raw; }
}

/**
 * 客户端「源文件路径」：显示网盘真实路径（和云盘一致），不是仓库的 strm 路径。
 * 139/115 的 strm_content 是 /139/url/video?path=<网盘路径>&...，
 * openlist 是 /d/<网盘路径>；取出来解码即可。取不到再退回 strm_path（去内部前缀）。
 */
export function netdiskPathOf(row: ItemRow | Record<string, unknown>): string {
  const raw = String((row as Record<string, unknown>).strm_content || (row as Record<string, unknown>).strm_url || "");
  if (raw) {
    try {
      const u = new URL(raw);
      const p = u.searchParams.get("path");
      if (p) { try { return decodeURIComponent(p); } catch { return p; } }   // 139/115
      if (/^\/d\//.test(u.pathname)) return decodeURIComponent(u.pathname.replace(/^\/d\/?/, "")); // openlist
    } catch { /* 不是完整 URL（老数据可能直接存路径）→ 下面兜底 */ }
    // strm_content 可能直接就是网盘相对路径（没有 ?path=）
    if (!/^https?:\/\//i.test(raw)) return raw;
  }
  return String((row as Record<string, unknown>).strm_path || "").replace(/^(?:series|season):/i, "");
}

export function wantsMediaStreams(url: URL | null | undefined): boolean {
  if (!url) return false;
  const raw = (url.searchParams.get("Fields") || "").toLowerCase();
  if (!raw) return false;
  return raw.split(",").map((x) => x.trim()).some((f) => f === "mediasources" || f === "mediastreams" || f === "all");
}

/** 条目有几个分片（parts 数组长度），没有 parts 时为 1 */
/**
 * 取第 partIdx 个分片的「已存 MediaSourceInfo + 流」。
 * 扫描器会把每片的 mediainfo 存进 items.parts_media（数组），
 * 没有时（老数据/单片）退回条目级 media_source —— 否则客户端里所有分片显示同一份媒体信息。
 */
export function partStoredSource(
  row: ItemRow,
  partIdx: number,
): { source: Record<string, unknown>; streams: string; size: number; runtimeTicks: number } {
  const fallback = (() => {
    let src: Record<string, unknown> = {};
    try {
      const p = row.media_source ? JSON.parse(String(row.media_source)) : null;
      if (p && typeof p === "object" && !Array.isArray(p)) src = p as Record<string, unknown>;
    } catch { /* ignore */ }
    return { source: src, streams: String(row.media_streams || ""), size: Number(row.size) || 0, runtimeTicks: Math.max(0, Number(row.runtime) || 0) * 10_000_000 };
  })();
  let list: Array<Record<string, unknown> | null> = [];
  try {
    list = row.parts_media ? (JSON.parse(String(row.parts_media)) as Array<Record<string, unknown> | null>) : [];
  } catch { list = []; }
  const pm = Array.isArray(list) ? list[partIdx] : null;
  if (!pm) return fallback;
  let src: Record<string, unknown> = {};
  try {
    const parsed = typeof pm.mediaSource === "string" ? JSON.parse(pm.mediaSource) : pm.mediaSource;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) src = parsed as Record<string, unknown>;
  } catch { src = {}; }
  const streams = typeof pm.mediaStreams === "string" ? pm.mediaStreams : JSON.stringify(pm.mediaStreams || []);
  const size = Number(pm.size) || fallback.size;
  const runtimeTicks = Number(pm.runtime) > 0 ? Number(pm.runtime) * 10_000_000 : fallback.runtimeTicks;
  return {
    source: Object.keys(src).length ? src : fallback.source,
    streams: streams || fallback.streams,
    size,
    runtimeTicks,
  };
}

export function itemPartCount(row: ItemRow): number {
  try {
    const a = row.parts ? JSON.parse(String(row.parts)) : [];
    return Array.isArray(a) && a.length > 0 ? a.length : 1;
  } catch { return 1; }
}

/** 取第 i 个分片的文件名（不含 .strm），用于区分多版本显示 */
export function partStemOf(row: ItemRow, i: number): string {
  try {
    const a = row.parts ? JSON.parse(String(row.parts)) : [];
    if (Array.isArray(a) && a[i]) {
      const stem = String(a[i]).split("/").pop()?.replace(/\.strm$/i, "") || "";
      if (stem) return stem;
    }
  } catch { /* ignore */ }
  return `第${i + 1}段`;
}

/** 详情接口用的 MediaSources：每个分片一条，Id 规则与 PlaybackInfo 完全一致 */
export function itemPartSources(row: ItemRow, ticks: number, withStreams?: boolean): Record<string, unknown>[] {
  const n = itemPartCount(row);
  const container = containerFromUrl(row.strm_url);
  const baseTicks = Math.max(0, Number(row.runtime) || 0) * 10_000_000;
  return Array.from({ length: n }, (_, i) => {
    // 每个分片用自己的 mediainfo（扫描器存在 parts_media），没有才退回条目级
    const per = partStoredSource(row, i);
    const streams = withStreams && per.streams ? normalizeStreams(per.streams, 0, per.runtimeTicks || ticks) : undefined;
    const src = per.source;
    const containerVal = String(src.Container || container || "");
    const partTicks = per.runtimeTicks || baseTicks || ticks;
    const partSize = per.size || Number(row.size) || 0;
    return {
      ...src,
      // 与 PlaybackInfo 一致：所有分片都带 _cdN（含第一片 _cd0），Yamby 要求此格式。
      Id: `${row.id}_cd${i}`,
      ItemId: String(row.id),
      Protocol: "Http",
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      SupportsProbing: true,
      SupportsTranscoding: false,
      AddApiKeyToDirectStreamUrl: false,
      RequiresClosing: false,
      RequiresOpening: false,
      RequiresLooping: false,
      HasSegments: false,
      UseMostCompatibleTranscodingProfile: false,
      IsRemote: true,
      IsInfiniteStream: false,
      ReadAtNativeFramerate: false,
      RequiredHttpHeaders: {},
      MediaAttachments: [],
      // 容器以扫描时 ffprobe 的真实值为准（strm URL 里常没有扩展名，会误判成 mp4）
      Container: containerVal,
      VideoType: "VideoFile",
      Bitrate: partSize && partTicks ? Math.floor((partSize * 8) / (partTicks / 10_000_000)) : 0,
      ...(src.Formats ? {} : { Formats: [...new Set([containerVal, ...(streams || []).map((x) => String(x.Codec || ""))].filter(Boolean))] }),
      ...(src.DefaultAudioStreamIndex !== undefined ? {} : { DefaultAudioStreamIndex: (() => { const a = (streams || []).find((x) => x.Type === "Audio" && x.IsDefault) || (streams || []).find((x) => x.Type === "Audio"); return a ? Number(a.Index) : -1; })() }),
      ...(src.DefaultSubtitleStreamIndex !== undefined ? {} : { DefaultSubtitleStreamIndex: (() => { const b2 = (streams || []).find((x) => x.Type === "Subtitle" && x.IsDefault); return b2 ? Number(b2.Index) : -1; })() }),
      Size: partSize,
      Type: "Default",
      Name: n > 1 ? partStemOf(row, i) : row.title,
      RunTimeTicks: partTicks,
      ...(streams ? { MediaStreams: streams } : {}),
    };
  });
}

/** 预告片能否由本 Worker 代理取到：DMM 地域封锁，直接判死 */
function trailerUsable(raw: unknown): boolean {
  const u = String(raw || "");
  if (!/^https?:\/\//i.test(u)) return false;
  try {
    const host = new URL(u).hostname.toLowerCase();
    // dmm.co.jp 及其 CDN（cc*.dmm.co.jp）对非日本 IP 一律 403
    if (/(^|\.)dmm\.co\.jp$/.test(host)) return false;
  } catch { return false; }
  return true;
}

/**
 * BaseItemDto 标准字段（影视/剧集/演员相关，按 Jellyfin OpenAPI nullable=true）。
 * 严格客户端（LuxPlayer 等）某些会按 DTO 字段全集反序列化，缺失字段可能触发默认零值/解析警告。
 * 这些字段对 Person 语义上就是 null；具体条目由 itemDto 覆盖成真实值。
 * 音乐/直播/转码/照片相机类字段不用，未列入。
 */
export const BASE_ITEM_NULLS: Record<string, unknown> = {
  AspectRatio: null,
  Chapters: null,
  ChildCount: null,
  CommunityRating: null,
  CompletionPercentage: null,
  Container: null,
  CriticRating: null,
  CumulativeRunTimeTicks: null,
  CustomRating: null,
  DateLastMediaAdded: null,
  DisplayOrder: null,
  DisplayPreferencesId: null,
  EnableMediaSourceDisplay: null,
  Genres: null,
  HasSubtitles: null,
  Height: null,
  IndexNumber: null,
  IndexNumberEnd: null,
  IsHD: null,
  IsKids: null,
  IsLive: null,
  IsMovie: null,
  IsNews: null,
  IsPlaceHolder: null,
  IsPremiere: null,
  IsRepeat: null,
  IsSeries: null,
  IsSports: null,
  LocalTrailerCount: null,
  MediaSourceCount: null,
  Number: null,
  OfficialRating: null,
  OriginalLanguage: null,
  ParentArtImageTag: null,
  ParentArtItemId: null,
  ParentBackdropImageTags: null,
  ParentBackdropItemId: null,
  ParentId: null,
  ParentIndexNumber: null,
  ParentLogoImageTag: null,
  ParentLogoItemId: null,
  ParentPrimaryImageItemId: null,
  ParentPrimaryImageTag: null,
  ParentThumbImageTag: null,
  ParentThumbItemId: null,
  PartCount: null,
  Path: null,
  People: null,
  PreferredMetadataCountryCode: null,
  PreferredMetadataLanguage: null,
  RecursiveItemCount: null,
  RunTimeTicks: null,
  ScreenshotImageTags: null,
  SeasonId: null,
  SeasonName: null,
  SeriesId: null,
  SeriesName: null,
  SeriesPrimaryImageTag: null,
  SeriesStudio: null,
  SeriesThumbImageTag: null,
  Software: null,
  SourceType: null,
  SpecialFeatureCount: null,
  StartDate: null,
  Status: null,
  Studios: null,
  TrailerCount: null,
  Width: null,
};

/** 类型/标签 id：按标准 Emby（GetItemByNameId=MD5 hex GUID）用 UTF-8 hex 编码成纯 ASCII。
 *  标准 id 是 hex GUID；中文 id 会被 CapyPlayer 等严格客户端跳过封面请求。
 *  解码后仍是原 key，可定位 covers/<key>.jpg。 */
export function facetIdOf(key: string): string {
  // 标准 Emby：Genre/Tag 的 id 是 GET MD5 生成的 GUID（UUID 形状）。
  return uuidOf("facet", String(key || ""));
}
/** 旧格式 fh_<hex> 的同步解码（过渡兼容）；新 UUID 走 facetKeyOfAsync 查 D1。 */
export function facetKeyOf(id: string): string {
  const s = String(id || "");
  if (!s.startsWith("fh_")) return s;
  const hex = s.slice(3);
  try {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return new TextDecoder().decode(bytes);
  } catch { return s; }
}
/** 标准 UUID id → 原 key：查 name_ids 映射表（标准 Emby 也是按 id 查库得到 name）。 */
export async function facetKeyOfAsync(env: Env, id: string): Promise<string> {
  const s = String(id || "");
  if (s.startsWith("fh_")) return facetKeyOf(s);
  if (!/^[0-9a-f]{8}-/.test(s)) return s;
  return memoizeEdge(`facet-name:${s}`, 600000, async () => {
    const row = await env.DB.prepare("SELECT name FROM name_ids WHERE id = ?1").bind(s).first<{ name: string }>();
    return row?.name ?? s;
  });
}

/** UUID id → { kind, name }（person/facet/boxset）。映射稳定，缓存 10 分钟。 */
export async function nameIdMeta(env: Env, id: string): Promise<{ kind: string; name: string } | null> {
  return memoizeEdge(`name-id-meta:${id}`, 600000, async () => {
    return await env.DB.prepare("SELECT kind, name FROM name_ids WHERE id = ?1").bind(id)
      .first<{ kind: string; name: string }>() ?? null;
  });
}

/** 演员 id：名字 UTF-8 hex 编码，纯 ASCII（URL-safe，符合 Emby 标准内部 id 形式）。
 *  实测含中文的 person id 会被部分客户端跳过图片请求。旧格式 person_中文/person_%E8 仍可还原。 */
export function personIdOf(name: string): string {
  return uuidOf("person", String(name || ""));
}
/** 标准 UUID person id → 名字：查 name_ids；旧格式同步解码兼容。 */
export async function personNameOfAsync(env: Env, rawId: string): Promise<string> {
  const s = String(rawId || "");
  if (!/^[0-9a-f]{8}-/.test(s)) return personNameOf(s);
  return memoizeEdge(`person-name:${s}`, 600000, async () => {
    const row = await env.DB.prepare("SELECT name FROM name_ids WHERE id = ?1").bind(s).first<{ name: string }>();
    return row?.name ?? s;
  });
}

/** 演员头像地址：先查 persons.thumb，空则从 items.actors JSON 里找。缓存 30 秒。 */
export async function personThumbOf(env: Env, name: string, idHint = -1): Promise<string> {
  return memoizeEdge(`person-thumb:${idHint}:${name}`, 300000, async () => {
    try {
      const row = await env.DB.prepare("SELECT thumb FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1")
        .bind(idHint, name).first<{ thumb: string | null }>();
      let thumb = row?.thumb || "";
      if (!thumb) {
        for (const pattern of [`%"name":"${name}"%`, `%"name": "${name}"%`]) {
          const it = await env.DB.prepare(
            "SELECT actors FROM items WHERE actors LIKE ?1 AND actors != '' LIMIT 1",
          ).bind(pattern).first<{ actors: string }>();
          if (!it?.actors) continue;
          try {
            const arr = JSON.parse(it.actors) as { name?: string; thumb?: string }[];
            const found = arr.find((a) => a?.name === name && a?.thumb);
            if (found?.thumb) { thumb = found.thumb; break; }
          } catch { /* ignore */ }
        }
      }
      return thumb;
    } catch {
      return "";
    }
  });
}
export function personNameOf(rawId: string): string {
  let s = String(rawId || "").replace(/^person_/i, "");
  if (s.startsWith("h_")) {
    const hex = s.slice(2);
    try {
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i*2, i*2+2), 16);
      const n = new TextDecoder().decode(bytes);
      if (n) return n;
    } catch { /* fall through */ }
  }
  for (let i = 0; i < 3; i++) {
    if (!/%[0-9A-Fa-f]{2}/.test(s)) break;
    try { const d = decodeURIComponent(s); if (d === s) break; s = d; } catch { break; }
  }
  return s;
}

export function itemDto(row: ItemRow, ud?: UserDataMap, opts: { streams?: boolean } = {}): Record<string, unknown> {
  const ticks = Math.max(0, row.runtime) * 10_000_000;
  const rawType = row.type || "";
  const type = itemType(rawType);
  const isEpisode = type === "Episode";
  const isSeason = type === "Season";
  const libraryId = row.library_id;
  const parentId = row.parent_id;
  const seriesId = row.series_id;

  // ParentId：客户端靠它构建层级导航（Series/Season 用负数 ID，不能用 >0 判断）
  const parentIdOut = isSeason
    ? (parentId ? String(parentId) : `lib_${libraryId}`)
    : isEpisode
    ? (parentId ? String(parentId) : seriesId ? String(seriesId) : `lib_${libraryId}`)
    : `lib_${libraryId}`;

  // 该库无 series 名称列，SeriesName 留给客户端靠 SeriesId 关联
  // 与 rust-em 一致：没有 poster 时，单集用 thumb 兜底
  const isEp = row.type === "Episode";
  const finalPoster = row.poster || (isEp ? (row.thumb_path || "") : "");
  const hasPoster = Boolean(finalPoster);
  const posterTag = hasPoster ? `tag_${row.id}_${shortHash(finalPoster)}` : "";
  const hasFanart = Boolean(row.fanart);
  const genresArr = row.genres ? row.genres.split(" / ").filter(Boolean) : [];
  const tagsArr = row.tags ? row.tags.split(" / ").filter(Boolean) : [];
  const isPlayable = type === "Movie" || type === "Episode";
  const split = (v?: string | null) => (v ? v.split(" / ").map((x) => x.trim()).filter(Boolean) : []);
  const studiosArr = split(row.studios);
  const countries = split(row.country);
  let people: Record<string, unknown>[] = [];
  // 导演：rust-em 把 directors 拆进 People(Type=Director)，且演员里同名的不再重复列。
  const directorNames = split(row.directors as string | null);
  const directorSet = new Set(directorNames);
  const personTag = (name: string) => shortHash(name);
  const directorPeople: Record<string, unknown>[] = directorNames.map((d) => ({
    Name: d,
    Id: personIdOf(d),
    Role: "",
    Type: "Director",
    PrimaryImageTag: personTag(d),
    // 标准 BaseItemPerson 无 ImageTags 字段；ImageBlurHashes 无真实 blurhash 时为 {}。
    ImageBlurHashes: {},
  }));
  try {
    const arr = row.actors ? JSON.parse(row.actors) : [];
    if (Array.isArray(arr)) {
      let i = 0;
      for (const a of arr) {
        if (!a || !a.name || directorSet.has(a.name)) continue;
        const tag = personTag(a.name);
        const hasImg = Boolean(a.thumb || a.tmdbid);
        people.push({
          Name: a.name,
          Id: personIdOf(a.name),
          Role: a.role || "",
          Type: "Actor",
          PrimaryImageTag: hasImg ? tag : null,
          ImageBlurHashes: {},
        });
        i++;
      }
    }
  } catch { /* ignore */ }
  // 导演排在演员后面：客户端把 People 全当演职人员显示时，导演就排在最后
  people.push(...directorPeople);
  const providerIds: Record<string, string> = {};
  if (row.tmdb_id) providerIds.Tmdb = String(row.tmdb_id);
  if (row.imdb_id) providerIds.Imdb = String(row.imdb_id);
  // 番号（NFO 的 <num>）：Emby 没有专门字段，客户端只有 Name 一定显示，
  // 所以把番号拼在标题前面；标题里已经含番号时不重复添加。
  const numStr = String(row.num || "").trim();
  // 同时写进 Taglines（Emby 的副标题位，部分客户端显示在标题下方）
  const taglineList: string[] = [];
  // 剧集的 num 是集号，塞进 Taglines 会让客户端在剧情上方多显示一个数字（番号才需要）
  if (numStr && !isEpisode && !isSeason) taglineList.push(numStr);
  if (row.tagline && row.tagline !== numStr) taglineList.push(row.tagline);
  const taglines = taglineList;
  // num 拼标题只针对番号（电影/AV）；剧集的 num 存的是集号，
  // 客户端已经用 IndexNumber 拼了「S1:E2」，再拼就变成「S1:E2 - 2 标题」
  const displayName = numStr && !isEpisode && !isSeason && !row.title.toUpperCase().includes(numStr.toUpperCase())
    ? `${numStr} ${row.title}`
    : row.title;
  // 优先用扫描器算好并存库的真实宽高比；没有才按类型兜底
  // （原来一律 0.666，扫描器存的 primary_image_aspect_ratio 白存了）
  const storedRatio = Number(row && row.primary_image_aspect_ratio);
  const aspectRatio = storedRatio > 0 ? storedRatio
    : type === "Episode" ? 1.7777777777777777 : 0.6666666666666666;

  // MediaSources 只算一次：顶层 MediaStreams 与 MediaSources[0].MediaStreams 共用，
  // 避免 itemPartSources 重复计算（列表接口每条目都跑，能省则省）。
  const mediaSources = isPlayable ? itemPartSources(row, ticks, true) : [];
  const topStreams = (mediaSources[0] as { MediaStreams?: unknown[] } | undefined)?.MediaStreams || [];

  const dto: Record<string, unknown> = {
    Name: displayName,
    Id: String(row.id),
    ServerId: SERVER_ID,
    ParentId: parentIdOut,
    Type: type,
    IsFolder: isFolder(rawType),
    MediaType: "Video",
    ProductionYear: productionYearOf(row),
    // Emby 的 PremiereDate 必须是完整 ISO 时间戳；NFO 里的 <premiered> 常是纯日期
    PremiereDate: embyDate(row.premiered) || (row.year ? `${row.year}-01-01T00:00:00.0000000Z` : null),
    ReleaseDate: row.releasedate || row.premiered || (row.year ? `${row.year}-01-01T00:00:00.0000000Z` : null),
    Overview: row.plot || "",
    OriginalTitle: row.original_title || row.title,
    SortName: row.sort_title || row.title,
    ForcedSortName: row.sort_title || row.title,
    IndexNumber: isEpisode ? row.episode_number : isSeason ? row.season_number : null,
    ParentIndexNumber: isEpisode ? row.season_number : null,
    SeriesId: (isEpisode || isSeason) && seriesId ? String(seriesId) : null,
    SeasonId: isEpisode ? (parentId ? String(parentId) : null) : isSeason ? String(row.id) : null,
    // 只有单集/季才带所属剧名，否则客户端会把 Movie 当剧集处理
    SeriesName: (isEpisode || isSeason) ? (row.series || null) : null,
    // 与媒体库里季条目的命名保持一致（标准 Emby 返回季的真实名字，不是固定 "Season N"）
    SeasonName: isEpisode ? `第 ${row.season_number || 1} 季` : null,
    EpisodeTitle: isEpisode ? row.title : null,
    CommunityRating: Number(row.rating) > 0 ? Number(row.rating) : null,
    OfficialRating: row.mpaa || null,
    RunTimeTicks: ticks,
    Size: row.size || 0,
    Bitrate: (row.size && row.runtime) ? Math.floor((row.size * 8) / row.runtime) : 0,
    DateCreated: isoDate((row.date_created && row.date_created > 0 ? row.date_created : row.mtime) || nowSec()),
    // EndDate 在 Emby 里表示剧集完结日期，电影不该有值（之前错误地填了 mtime）
    EndDate: null,
    PrimaryImageAspectRatio: aspectRatio,
    Container: containerFromUrl(row.strm_url),
    // CanDelete 表示「该条目支持删除操作」；真正的 admin 权限由 DELETE /Items/{id}
    // 服务端校验（deleteMedia 内 requireAdmin）。这里给 true，客户端才会显示删除按钮。
    CanDelete: true,
    CanDownload: false,
    CanDeleteFromFolders: [],
    LocationType: "FileSystem",
    // 标准 Emby：Status 只用于 Series（Continuing/Ended），Movie/Episode 不写。
    ...(type === "Series" ? { Status: "Continuing" } : {}),
    Genres: genresArr,
    GenreItems: genresArr.map((g) => ({ Name: g, Id: facetIdOf(`genre_${g}`) })),
    Tags: tagsArr,
    TagItems: tagsArr.map((t) => ({ Name: t, Id: facetIdOf(`tag_${t}`) })),
    Taglines: taglines,
    Studios: studiosArr.map((n) => ({ Name: n, Id: `studio_${n}` })),
    People: people,
    ProviderIds: providerIds,
    ProductionLocations: countries,
    OriginalLanguage: row.original_language || row.language || "",
    // 标准 Emby 只在条目真的属于合集时才给 SetName；空字符串会让部分客户端
    // 误判「这个条目属于合集」，从而在剧集详情页显示电影合集
    ...(row.set_name ? { SetName: row.set_name } : {}),
    ProbeEngine: "cf-native",
    HideMissingActorImages: true,
    ExternalUrls: externalUrls(
      itemType(row.type), String(row.tmdb_id || ""), String(row.imdb_id || ""), String(row.title || ""),
      {}, row.season_number, row.episode_number,
    ),
    ImageTags: (() => {
      const tags: Record<string, string> = {};
      if (hasPoster) tags.Primary = posterTag;
      // 和 Primary/Backdrop 一样带路径哈希：换图后 tag 变化，客户端才会刷新缓存，
      // 否则换 logo/thumb/banner 后 7 天内仍显示旧图（max-age=604800）
      if (row.logo_path) tags.Logo = `logo_${row.id}_${shortHash(row.logo_path)}`;
      if (row.thumb_path) tags.Thumb = `thumb_${row.id}_${shortHash(row.thumb_path)}`;
      if (row.banner_path) tags.Banner = `banner_${row.id}_${shortHash(row.banner_path)}`;
      return tags;
    })(),
    // 标准 Emby DTO 同时给顶层 PrimaryImageTag（部分客户端只读这个，不读 ImageTags.Primary →
    // 海报显示空白；实测 SSNI-939 这项 PrimaryImageTag=null 但有 ImageTags.Primary）。
    PrimaryImageTag: hasPoster ? posterTag : null,
    // 背景/剧照：extrafanart 里的多张图存在 items.stills，要逐张声明，
    // 客户端才会显示全部剧照（之前只声明了 1 张）。索引对应 Images/Backdrop/{index}。
    BackdropImageTags: (() => {
      let arr: string[] = [];
      try {
        const a = JSON.parse(String(row.stills || "[]"));
        if (Array.isArray(a)) arr = a.filter((x) => typeof x === "string" && x);
      } catch { /* ignore */ }
      if (arr.length) return arr.map((v, i) => `backdrop_${row.id}_${i}_${shortHash(v)}`);
      // 单集没有自己的背景图（row.fanart 是扫描器从剧集继承来的）：不要把它当单集 Backdrop，
      // 否则部分客户端拿 Backdrop 当集封面 → 显示成 fanart 而不是集截图（2026-12-17 实测）。
      if (isEpisode) return [];
      return hasFanart ? [`backdrop_${row.id}_${shortHash(row.fanart || "")}`] : [];
    })(),
    // 标准 ScreenshotImageTags：stills 逐张声明，客户端按 /Images/Screenshot/{index} 取剧照廊。
    ScreenshotImageTags: (() => {
      try {
        const a = JSON.parse(String(row.stills || "[]"));
        if (Array.isArray(a)) return a.filter((x) => typeof x === "string" && x).map((v, i) => `screenshot_${row.id}_${i}_${shortHash(v)}`);
      } catch { /* ignore */ }
      return [];
    })(),
    // 背景图继承：标准 Emby 对 Season 与 Episode 都给父剧背景（ParentBackdropImageTags）。
    // 之前只给 Season 是因为误判「Episode 给父级背景会让 Hills/Yamby 拿 fanart 当集封面」；
    // 真正根因是 Episode 的 PrimaryImageAspectRatio 写死 0.667（已修为横版 1.778），
    // 修好后标准客户端按横版走 Primary，不会误用 ParentBackdrop。
    ...((isSeason || isEpisode) ? (() => {
      const sid = Number(seriesId) || 0;
      if (!sid || !hasFanart) return {};
      return {
        ParentBackdropItemId: String(sid),
        ParentBackdropImageTags: [`backdrop_${sid}_${shortHash(row.fanart || "")}`],
      };
    })() : {}),
    // 预告片：扫描时把 trailers/ 里的地址挂到 items.trailer（标准 Emby 的 RemoteTrailers）
    // Emby 标准字段补齐（客户端会读这些）
    // Etag 带上预告片/标签摘要：否则客户端缓存住旧 DTO，新加的预告片看不到
    // 前缀是「DTO 结构版本」：只改服务端字段、条目数据没变时 Etag 本来不会变，
    // 客户端就会一直用缓存里的旧 DTO（新加的 HasSubtitles/MediaStreams/PartCount 看不到）。
    // 结构有变化就 bump 这个版本号，让所有客户端重取一次。
    Etag: `dto11-${row.id}-${row.mtime || 0}-${shortHash(`${row.trailer || ""}|${row.tags || ""}|${aspectRatio}`)}`,
    CriticRating: null,
    PlayAccess: "Full",
    IsPlaceHolder: false,
    LockedFields: [],
    LockData: false,
    Chapters: [],
    FileName: (() => {
      // 剧集/电影实际是 .strm，客户端「文件名」应显示 strm 文件名，而不是 URL 的最后一段（会变成 video）
      const sp = String(row.strm_path || "");
      if (/\.strm$/i.test(sp)) return sp.split("/").pop() || row.title;
      const raw = String(realPathOf(row));
      const noQuery = raw.split("?")[0].replace(/\/+$/, "");
      const last = decodeURIComponent(noQuery.split("/").pop() || "");
      return last || row.title;
    })(),
    VideoType: isPlayable ? "VideoFile" : null,
    // 分片数（多 MediaSource）：客户端据此决定是否显示"选择版本/源"
    PartCount: itemPartCount(row),
    // 季/集的排序位（同集号时的先后），客户端按它排列表
    DisplayOrder: (() => {
      if (type === "Episode") return String(row.episode_number ?? "");
      if (type === "Season") return String(row.season_number ?? "");
      return null;
    })(),
    // 源类型：我们是「文件」（strm 指向网盘文件），非直播/非频道
    SourceType: "File",
    // 生成该条目的软件（Emby 有这个字段，客户端可能显示在媒体信息里）
    Software: "rust-em-cf",
    // 明确告诉客户端可以显示源选择（多版本/多分片）
    EnableMediaSourceDisplay: isPlayable,
    // 条目级流信息：多分片条目现在把流存在 parts_media 里，条目级 media_streams 可能为空，
    // 所以统一走 partStoredSource(0) 取「主源」的流（与 MediaSources[0] 一致）。
    ...(() => {
      const per = partStoredSource(row, 0);
      const raw = per.streams || row.media_streams || "";
      let hasSubs = false;
      try {
        const arr = raw ? JSON.parse(String(raw)) : [];
        hasSubs = Array.isArray(arr) && arr.some((x) => String((x as { Type?: string })?.Type) === "Subtitle");
      } catch { hasSubs = false; }
      const out: Record<string, unknown> = { HasSubtitles: hasSubs };
      // 画面尺寸（Item 级）：取主源的视频流，客户端有用它排版/显示比例
      let vw = 0;
      let vh = 0;
      try {
        const arr = raw ? JSON.parse(String(raw)) : [];
        const v = Array.isArray(arr) ? arr.find((x) => String(x?.Type || "").toLowerCase() === "video") : null;
        if (v) { vw = Number(v.Width) || 0; vh = Number(v.Height) || 0; }
      } catch { /* ignore */ }
      if (vw > 0) out.Width = vw;
      if (vh > 0) out.Height = vh;
      if (vw > 0 && vh > 0) {
        const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
        const g = gcd(vw, vh) || 1;
        out.AspectRatio = `${Math.round(vw / g)}:${Math.round(vh / g)}`;
      }
      if (opts.streams) {
        const st = normalizeStreams(raw, 0, per.runtimeTicks || ticks);
        if (st.length) out.MediaStreams = st;
      }
      return out;
    })(),
    IsHD: (() => {
      try {
        const arr = JSON.parse(String(row.media_streams || "[]"));
        if (!Array.isArray(arr)) return false;
        const v = arr.find((x: any) => String(x?.Type || "").toLowerCase() === "video");
        const h = Number(v?.Height) || 0;
        return h ? h >= 720 : false;
      } catch { return false; }
    })(),
    // 预告片走 CF 代理（用户要求：仅预告片代理流量，正片仍 302 直连）
    // 但有些源我们根本取不到：DMM（cc*.dmm.co.jp）按 IP 地域封锁，
    // Cloudflare 边缘不在日本，带 Referer 也是 403。这类不对外暴露，
    // 否则客户端会显示一个点了必然失败的预告片按钮。
    // Emby 标准：RemoteTrailers 只放「外部可跳转 URL」（YouTube 之类），
    // 本地/代理的预告片走 LocalTrailers + LocalTrailerCount（客户端据此再查
    // /Items/{id}/LocalTrailers 拿到独立条目，再用 /Items/{id}-trailer/PlaybackInfo 播放）。
    // 之前把内部代理路径塞进 RemoteTrailers 是不合规的，Moonfin 会忽略。
    RemoteTrailers: trailerUsable(row.trailer)
      ? [{ Name: "预告片", Url: String(row.trailer) }]
      : [],
    HasTrailer: trailerUsable(row.trailer),
    LocalTrailerCount: trailerUsable(row.trailer) ? 1 : 0,
    SupportsRemoteControl: true,
    RecursiveItemCount: 0,
    // 标准 Emby（DtoService.cs）：普通项目 ChildCount 默认 null，只有 folder 才计算子项数。
    // Jellyfin 客户端 url.ts 用集 still 的条件：ImageTags.Primary && (type!=='Episode' || ChildCount!==0)。
    // ChildCount=0 会让客户端在剧集详情页跳过集封面，fallback 到父剧 fanart。
    // Series/Season 由详情后处理覆盖为真实子项数。
    ChildCount: isEpisode ? null : 0,
    SeasonCount: 0,
    // 客户端"源文件路径"应显示网盘真实路径（rust-em 的 file_path），
    // 不是仓库里的 strm 相对路径。优先用 strm_content（若有），否则从 strm_url 解码。
    // 剧/季的 Path 不要带内部前缀（series:/season:），客户端会原样显示
    Path: netdiskPathOf(row),
    // 分段视频(cd1/cd2)：与 PlaybackInfo 保持一致地展开成多个 MediaSource，
    // 否则详情页只有 1 个源、PlaybackInfo 有 N 个，客户端会识别错。
    // MediaSources[].MediaStreams 始终带（标准 Emby 的 MediaSourceInfo 自带流信息）：
    // 列表接口（如 /Shows/{id}/Episodes）不传 Fields=MediaStreams 时客户端会读不到
    // 分辨率/HDR，资源卡显示 N/A（2026-12-17 CapyPlayer 实测）。
    MediaSources: mediaSources,
    // 标准 BaseItemDto 顶层也有 MediaStreams：部分客户端只读这里（不看 MediaSources[].MediaStreams）
    // 来显示分辨率/HDR/音轨，缺了会显示 N/A（与 emby-player 兼容问题同源）。
    MediaStreams: topStreams,
    MediaSourceCount: isPlayable ? Math.max(1, itemPartCount(row)) : 0,
    UserData: {
      ItemId: String(row.id),
      Key: String(row.id),
      Played: (ud?.playCount ?? 0) > 0,
      PlayCount: ud?.playCount ?? 0,
      IsFavorite: (ud?.isFavorite ?? 0) > 0,
      PlaybackPositionTicks: ud?.positionTicks ?? 0,
      PlayedPercentage: ticks > 0 ? Math.floor(((ud?.positionTicks ?? 0) / ticks) * 100) : 0,
      LastPlayedDate: ud?.lastPlayed ? isoDate(ud.lastPlayed) : null,
    },
    // rust-em 也在顶层暴露这两个（部分客户端读顶层）
    PlayedPercentage: ticks > 0 ? Math.floor(((ud?.positionTicks ?? 0) / ticks) * 100) : 0,
    UnplayedItemCount: (ud?.playCount ?? 0) > 0 ? 0 : 1,
  };
  // 严格按 Emby 类型裁剪字段：Series/Season 本身不可播放，
  // 带上 MediaSources/Container/RunTimeTicks/EpisodeTitle 等会被严格客户端当成单集，
  // 于是渲染出「S?E3」这种季当成集的显示（Yamby 就是这样，Hills 不读这些字段所以正常）。
  if (!isPlayable) {
    // MediaType="Video" 是客户端判定「这是可播放单集」的主要依据，
    // 季/剧带上它就会被渲染成 S?E3（Emby 本身不给季/剧写这个字段）
    delete dto.MediaType;
    for (const k of ["MediaSources", "MediaSourceCount", "Container", "VideoType", "Size",
      "Bitrate", "RunTimeTicks", "IsHD", "HasTrailer", "LocalTrailerCount",
      "ProbeEngine", "ReleaseDate", "EndDate", "PlayAccess", "Chapters"]) {
      delete dto[k];
    }
  }
  if (!isEpisode) {
    // 这些只有单集才有（季的输出被客户端误判成集的主要原因）
    delete dto.EpisodeTitle;
    delete dto.SeasonId;
    delete dto.ParentIndexNumber;
    delete dto.SeasonName;
  }
  return dto;
}

/** 与 rust-em build_external_urls 一致：TMDB/IMDb/JavStash/StashDB/TPDB/Wikidata/Wikipedia 链接 */
export function externalUrls(
  itemType: string, tmdbId: string, imdbId: string, _name = "",
  providerIds: Record<string, string> = {}, season?: number | null, episode?: number | null,
): Record<string, string>[] {
  const urls: Record<string, string>[] = [];
  const tmdb = String(tmdbId || "");
  const imdb = String(imdbId || "");
  if (tmdb && tmdb !== "0") {
    let url: string;
    if (itemType === "Person") url = `https://www.themoviedb.org/person/${tmdb}`;
    else if (itemType === "Season" && Number(season) > 0)
      url = `https://www.themoviedb.org/tv/${tmdb}/season/${season}`;
    else if (itemType === "Episode" && Number(season) > 0 && Number(episode) > 0)
      url = `https://www.themoviedb.org/tv/${tmdb}/season/${season}/episode/${episode}`;
    else if (itemType === "Series" || itemType === "tvshows" || itemType === "Season" || itemType === "Episode")
      url = `https://www.themoviedb.org/tv/${tmdb}`;
    else url = `https://www.themoviedb.org/movie/${tmdb}`;
    urls.push({ Name: "TheMovieDb", Url: url });
  }
  if (imdb && imdb !== "0" && imdb.startsWith("tt")) {
    const path = itemType === "Person" ? "name" : "title";
    urls.push({ Name: "IMDb", Url: `https://www.imdb.com/${path}/${imdb}` });
  }
  for (const [key, label, tmpl] of [
    ["JavStash", "JavStash", "https://javstash.org/performers/{}"],
    ["StashDB", "StashDB", "https://stashdb.org/performers/{}"],
    ["TPDB", "TPDB", "https://theporndb.net/performers/{}"],
  ] as const) {
    const v = String(providerIds[key] || "").trim();
    if (v) urls.push({ Name: label, Url: tmpl.replace("{}", v) });
  }
  const wikidata = String(providerIds.Wikidata || "").trim();
  if (wikidata) urls.push({ Name: "Wikidata", Url: `https://www.wikidata.org/wiki/${wikidata}` });
  const wikipedia = String(providerIds.Wikipedia || "").trim();
  if (wikipedia) urls.push({
    Name: "Wikipedia",
    Url: wikipedia.startsWith("http") ? wikipedia : `https://en.wikipedia.org/wiki/${wikipedia}`,
  });
  return urls;
}

export function shortHash(input: string): string {
  // 标准 Emby ImageTag 是 MD5(path+ticks).ToString("N") = 32 位 hex。
  // 用四组独立 FNV-1a 变体拼成 128 位（32 hex），格式与标准一致、碰撞率比 16 hex 更低。
  let h1 = 0x811c9dc5, h2 = 0x01000193, h3 = 0x9e3779b9, h4 = 0x85ebca6b;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = (h1 ^ c) * 0x01000193 >>> 0;
    h2 = Math.imul(h2 ^ c, 0x811c9dc5) >>> 0;
    h3 = Math.imul(h3 + c, 0x85ebca6b) >>> 0;
    h4 = (h4 ^ (c + i)) * 0x9e3779b1 >>> 0;
  }
  return [h1, h2, h3, h4].map((h) => h.toString(16).padStart(8, "0")).join("");
}

export function viewDto(library: LibraryRow, childCount = 0, hasLibCover = false, coverVer = 0): Record<string, unknown> {
  const idStr = `lib_${library.id}`;
  const zeroTime = "0001-01-01T00:00:00.0000000Z";
  const collectionType = library.type === "movies" ? "movies" : "tvshows";
  return {
    Name: library.name,
    ServerId: SERVER_ID,
    Id: idStr,
    Guid: idStr,
    Etag: `libetag_${library.id}`,
    DateCreated: zeroTime,
    DateModified: zeroTime,
    CanDelete: false,
    CanDownload: false,
    PresentationUniqueKey: idStr,
    SortName: library.name,
    ForcedSortName: library.name,
    ExternalUrls: [],
    Taglines: [],
    RemoteTrailers: [],
    ProviderIds: {},
    IsFolder: true,
    ParentId: "2",
    Type: "CollectionFolder",
    MediaType: "Video",
    CollectionType: collectionType,
    UserData: { Played: false, PlayCount: 0, IsFavorite: false, PlaybackPositionTicks: 0, Key: `lib_${library.id}`, ItemId: `lib_${library.id}` },
    // 空库照实报 0：之前兜底成 1，首页显示「1 个项目」，点进去却是空列表
    ChildCount: childCount,
    DisplayPreferencesId: idStr,
    ImageTags: hasLibCover ? { Primary: coverTag(`lib_${library.id}`, coverVer) } : {},
    BackdropImageTags: [],
    LockedFields: [],
    LockData: false,
  };
}

export function publicUser(user: UserRow): Record<string, unknown> {
  return {
    Id: String(user.id),
    Name: user.username,
    ServerId: SERVER_ID,
    HasPassword: true,
    HasConfiguredPassword: true,
    PrimaryImageTag: null,
  };
}

export function policy(admin: boolean, enabledFolders: string[] = [], enableLiveTv = true): Record<string, unknown> {
  // 与 rust-em user_policy() 完全一致（网易爆米花/Hills 等会读这些开关决定能力）
  return {
    IsAdministrator: admin,
    IsHidden: false,
    IsDisabled: false,
    EnableAllFolders: admin,          // rust-em: 仅管理员 true，普通用户要按授权库收窄
    EnabledFolders: enabledFolders,
    EnableMediaPlayback: true,
    EnableAudioPlaybackTranscoding: true,
    EnableVideoPlaybackTranscoding: true,
    EnablePlaybackRemuxing: true,
    EnableContentDownloading: true,
    EnableSyncTranscoding: true,
    EnableSubtitleDownloading: true,
    EnableSubtitleManagement: true,
    EnableRemoteControlOfOtherUsers: admin,
    EnableSharedDeviceControl: true,
    EnableRemoteAccess: true,
    EnableLiveTvAccess: enableLiveTv !== false,
    EnableLiveTvManagement: admin,
    EnableAllDevices: true,
    EnableAllChannels: true,
    EnableContentDeletion: false,
    EnableContentDeletionFromFolders: [],
    EnableMediaConversion: true,
    EnableUserPreferenceAccess: true,
    EnableCameraUpload: false,
    EnablePhotoPlayback: true,
  };
}

export function userDto(user: UserRow): Record<string, unknown> {
  return {
    Id: String(user.id),
    Name: user.username,
    ServerId: SERVER_ID,
    HasPassword: true,
    HasConfiguredPassword: true,
    PrimaryImageTag: null,
    Configuration: {},
    Policy: policy(user.is_admin === 1, [], user.enable_live_tv !== 0),
  };
}

export function clientInfo(headers: Headers): { client: string; device: string } {
  const directClient = headers.get("X-Emby-Client");
  const directDevice = headers.get("X-Emby-Device-Name") || headers.get("X-Emby-Device-Id");
  const auth = headers.get("X-Emby-Authorization") || "";
  const match = (key: string) => auth.match(new RegExp(`${key}="([^"]+)"`, "i"))?.[1];
  // 头里没有时退回解析 UA：很多客户端（Hills/AfuseKt 等）只带 UA 不带 X-Emby-Authorization，
  // 之前一律记成 unknown，导致会话表里一堆 unknown、播放历史也认不出设备。
  const ua = headers.get("User-Agent") || "";
  const uaClient = /^([A-Za-z][\w.-]*)\//.exec(ua)?.[1] || "";
  const uaDevice = /\(([^)]+)\)/.exec(ua)?.[1] || "";
  return {
    client: directClient || match("Client") || uaClient || "unknown",
    device: directDevice || match("Device") || match("DeviceId") || uaDevice || "unknown",
  };
}

export async function bodyJson(request: Request): Promise<Record<string, unknown>> {
  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  if (type.includes("application/x-www-form-urlencoded")) {
    const text = await request.text();
    const data: Record<string, string> = {};
    new URLSearchParams(text).forEach((v, k) => (data[k] = v));
    return data;
  }
  // 不管 Content-Type 是什么都先试 JSON：
  // 爆米花(Filmly) 认证时可能不写 Content-Type 或写成 text/plain
  const text = await request.text();
  if (text.trim()) {
    try {
      const j = JSON.parse(text);
      if (j && typeof j === "object") return j as Record<string, unknown>;
    } catch { /* 不是 JSON，继续按 form 解析 */ }
    const data: Record<string, string> = {};
    new URLSearchParams(text).forEach((v, k) => (data[k] = v));
    return data;
  }
  return {};
}

export function pickDefault(streams: Record<string, unknown>[], type: string): number {
  const candidates = streams.filter((s) => s.Type === type);
  if (!candidates.length) return -1;

  if (type === "Audio") {
    // 音轨：优先英文，其次 IsDefault，其次第一条
    const eng = candidates.find((s) => String(s.Language || "").toLowerCase() === "eng");
    if (eng) return Number(eng.Index);
    const def = candidates.find((s) => s.IsDefault === true);
    return Number((def || candidates[0]).Index);
  }

  if (type === "Subtitle") {
    const score = (s: Record<string, unknown>): number => {
      const lang = String(s.Language || "").toLowerCase();
      const title = String(s.Title || s.DisplayTitle || "").toLowerCase();
      const both = /bilingual|双语|chi.*eng|eng.*chi|chinese.*english|english.*chinese/.test(title);
      if (both) return 100;                                        // 中英双语
      if (lang === "chi" || lang === "zh") {
        if (/simple|simplified|简体|zh-hans|zh-cn/.test(title)) return 90;  // 简体中文
        if (/trad|繁体|zh-hant/.test(title)) return 80;             // 繁体中文
        return 85;                                                  // 中文（未标明）
      }
      if (lang === "eng") return 70;                               // 英语
      return 10;
    };
    let best = candidates[0];
    let bestScore = -1;
    for (const s of candidates) {
      // 用户偏好（双语/简体）优先；源 IsDefault 只作同分时的微弱加分
      const sc = score(s) + (s.IsDefault === true ? 1 : 0);
      if (sc > bestScore) { bestScore = sc; best = s; }
    }
    return Number(best.Index);
  }

  const def = candidates.find((s) => s.IsDefault === true);
  return Number((def || candidates[0]).Index);
}

/** 从 strm 里的直链推断容器（mkv/mp4/ts...），rust-em 同款 */
export function containerFromUrl(url?: string | null): string {
  if (!url) return "mp4";
  try {
    const path = url.split("?")[0];
    const idx = path.lastIndexOf(".");
    if (idx > 0) {
      const ext = path.slice(idx + 1).toLowerCase();
      if (ext && ext.length <= 5 && /^[a-z0-9]+$/.test(ext)) return ext;
    }
  } catch { /* ignore */ }
  return "mp4";
}

/** 语言代码 → 中文显示名（客户端中文界面用） */
export const LANG_ZH: Record<string, string> = {
  chi: "中文", zho: "中文", zh: "中文", "zh-cn": "简体中文", "zh-hans": "简体中文",
  "zh-hant": "繁体中文", cmn: "普通话", yue: "粤语",
  eng: "英语", jpn: "日语", kor: "韩语", fre: "法语", fra: "法语", ger: "德语", deu: "德语",
  spa: "西班牙语", ita: "意大利语", por: "葡萄牙语", rus: "俄语", tha: "泰语", vie: "越南语",
  ara: "阿拉伯语", cat: "加泰罗尼亚语", cze: "捷克语", ces: "捷克语", dan: "丹麦语",
  gre: "希腊语", ell: "希腊语", baq: "巴斯克语", euq: "巴斯克语", fin: "芬兰语",
  fil: "菲律宾语", glg: "加利西亚语", heb: "希伯来语", hrv: "克罗地亚语", hun: "匈牙利语",
  ind: "印度尼西亚语", may: "马来语", msa: "马来语", nob: "挪威语", nor: "挪威语",
  dut: "荷兰语", nld: "荷兰语", pol: "波兰语", rum: "罗马尼亚语", ron: "罗马尼亚语",
  swe: "瑞典语", tur: "土耳其语", ukr: "乌克兰语",
  und: "未知",
};
/** 语言码 → 英文名，用来去掉 Title 里重复的语言前缀（"German EAC3 5.1" + 中文「德语」） */
export const LANG_EN: Record<string, string> = {
  eng: "English", en: "English", ger: "German", deu: "German", de: "German",
  jpn: "Japanese", ja: "Japanese", chi: "Chinese", zho: "Chinese", zh: "Chinese",
  kor: "Korean", ko: "Korean", fre: "French", fra: "French", fr: "French",
  spa: "Spanish", es: "Spanish", ita: "Italian", it: "Italian", rus: "Russian", ru: "Russian",
  por: "Portuguese", pt: "Portuguese", tha: "Thai", th: "Thai", vie: "Vietnamese", vi: "Vietnamese",
  hin: "Hindi", ara: "Arabic", tur: "Turkish", dut: "Dutch", nld: "Dutch", swe: "Swedish",
  pol: "Polish", cze: "Czech", hun: "Hungarian", gre: "Greek", heb: "Hebrew", ind: "Indonesian",
};


/**
 * 对已有的流数组补齐必需字段（IsForced/IsExternal 等）。
 * Yamby 等 kotlinx.serialization 客户端缺字段会直接抛 SerializationException，
 * 所以任何出口都要过一遍这里，不能只依赖 normalizeStreams。
 */
export function fillStreamDefaults(arr: unknown, estBitrate: number, runTimeTicks = 0): Record<string, unknown>[] {
  if (!Array.isArray(arr) || !arr.length) return [];
  return normalizeStreams(JSON.stringify(arr), estBitrate, runTimeTicks);
}

/** 把一个 DTO 里所有 MediaSources[].MediaStreams 补齐字段 */
export function finalizeDtoStreams(dto: Record<string, unknown>, estBitrate = 0, ticks = 0): Record<string, unknown> {
  const list = dto.MediaSources;
  if (Array.isArray(list)) {
    for (const ms of list as Record<string, unknown>[]) {
      if (ms && Array.isArray(ms.MediaStreams)) {
        ms.MediaStreams = fillStreamDefaults(ms.MediaStreams, estBitrate, ticks);
      }
    }
  }
  if (Array.isArray(dto.MediaStreams)) {
    dto.MediaStreams = fillStreamDefaults(dto.MediaStreams, estBitrate, ticks);
  }
  return dto;
}

export function normalizeStreams(raw: string | null | undefined, _estBitrate: number, _runTimeTicks = 0): Record<string, unknown>[] {
  let arr: any[] = [];
  try { const p = raw ? JSON.parse(raw) : []; if (Array.isArray(p)) arr = p; } catch { /* ignore */ }
  // 没有 mediainfo 就返回空数组，不伪造编码/分辨率
  if (!arr.length) return [];

  const LANG = LANG_ZH;
  const langName = (code: string) => {
    const c = String(code || "").toLowerCase();
    if (!c) return "";
    return LANG[c] || (c === "und" ? "" : c);
  };
  // 标准 Emby 的 DisplayLanguage 是「语言名本身」(German/English)，由客户端按 UI 本地化。
  // mediainfo 生成时已写英文 DisplayLanguage，这里若再用 LANG_ZH 覆盖就会变成「德语」，
  // 导致同一媒体在不同库显示不一致。只在缺失时才补，且补英文(LANG_EN)而非中文。
  const displayLang = (code: string, existing: unknown) => {
    if (typeof existing === "string" && existing.trim()) return existing;
    const c = String(code || "").toLowerCase();
    if (!c || c === "und") return "";
    return LANG_EN[c] || langName(c);
  };

  return arr.map((s, i) => {
    const o: Record<string, unknown> = { ...s };
    // 清理非标准字段：旧版 mediainfo 写入的 AvgFrameRate="24/1" 是字符串，
    // 标准 Emby 帧率是 AverageFrameRate/RealFrameRate（数字）。严格 Gson 客户端会解析失败。
    if (o.AvgFrameRate !== undefined) {
      const m = String(o.AvgFrameRate).match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
      if (m) {
        const v = Number(m[1]) / Number(m[2]);
        if (Number.isFinite(v) && o.AverageFrameRate === undefined) o.AverageFrameRate = Math.round(v * 1000) / 1000;
      }
      delete o.AvgFrameRate;   // 无论能否转换都删掉非标准字段
    }
    // Default → IsDefault 已在下方迁移，保留兼容
    if (o.Default !== undefined) { if (o.IsDefault === undefined) o.IsDefault = o.Default; delete o.Default; }
    // 老字段名 → Emby 标准名
    for (const [oldK, newK] of [
      ["Default", "IsDefault"], ["Forced", "IsForced"], ["External", "IsExternal"],
      ["CodecType", "Type"], ["codec_type", "Type"],
    ] as const) {
      if (o[newK] === undefined && o[oldK] !== undefined) { o[newK] = o[oldK]; delete o[oldK]; }
    }
    const typeMap: Record<string, string> = { video: "Video", audio: "Audio", subtitle: "Subtitle", attachment: "Attachment", data: "Data", embeddedimage: "EmbeddedImage" };
    if (typeof o.Type === "string") o.Type = typeMap[o.Type.toLowerCase()] || o.Type;
    const type = String(o.Type || "");

    // ---- 公共字段（Emby MediaStream 基础集）----
    if (typeof o.Index !== "number") o.Index = i;
    if (typeof o.Codec !== "string") o.Codec = "";
    if (typeof o.CodecTag !== "string") o.CodecTag = "";
    if (!o.TimeBase) o.TimeBase = "1/1000";
    // 标准 Emby：空 Title 不输出（客户端就不显示「标题」行）；有值才保留（字幕标题要有）
    if (o.Title === "" || o.Title === undefined) delete o.Title;
    if (typeof o.IsDefault !== "boolean") o.IsDefault = type === "Video";
    if (typeof o.IsForced !== "boolean") o.IsForced = false;
    if (typeof o.IsExternal !== "boolean") o.IsExternal = false;
    if (typeof o.IsHearingImpaired !== "boolean") o.IsHearingImpaired = false;
    // 标准 Emby MediaStream 必填的 bool（Jellyfin 模型里是非空类型）
    if (typeof o.IsOriginal !== "boolean") o.IsOriginal = false;
    if (typeof o.SupportsDirectPlay !== "boolean") o.SupportsDirectPlay = true;
    if (!o.Protocol) o.Protocol = "File";
    // BitRate=0 不输出（字幕/内嵌流没有码率，标准 Emby 就不显示「码率」行）
    if (o.BitRate === 0 || o.BitRate === "0") delete o.BitRate;
    else if (typeof o.BitRate !== "number") { const n = Number(o.BitRate); if (n > 0) o.BitRate = n; else delete o.BitRate; }
    if (typeof o.Comment !== "string") o.Comment = "";

    // 语言与显示语言（Emby 标准：DisplayLanguage 是语言名本身，客户端自行本地化）
    const langCode = String(o.Language || "");
    if (langCode) o.DisplayLanguage = displayLang(langCode, o.DisplayLanguage);

    if (type === "Video") {
      for (const k of ["Width", "Height", "Level", "RefFrames"]) if (typeof o[k] !== "number") o[k] = 0;
      if (!o.BitDepth || Number(o.BitDepth) <= 0) delete o.BitDepth;
      for (const k of ["AverageFrameRate", "RealFrameRate", "ReferenceFrameRate"]) if (typeof o[k] !== "number") o[k] = 0;
      for (const k of ["PixelFormat", "Profile", "ColorSpace", "ColorTransfer", "ColorPrimaries", "ColorRange", "AspectRatio", "CodecTag", "NalLengthSize", "VideoDoViTitle", "ExtendedVideoSubtype", "ExtendedVideoSubTypeDescription"]) {
        if (typeof o[k] !== "string") o[k] = String(o[k] || "");
      }
      if (typeof o.IsInterlaced !== "boolean") o.IsInterlaced = false;
      if (typeof o.IsAVC !== "boolean") o.IsAVC = /^(h264|avc1)$/i.test(String(o.Codec));
      if (typeof o.IsAnamorphic !== "boolean") o.IsAnamorphic = false;
      // HDR / 杜比视界：以 mediainfo 为准，缺失时按 SDR（Emby 默认口径）
      const rangeType = String(o.VideoRangeType || "");
      const isHdr = Boolean(o.IsHDR) || /hdr|dolby/i.test(rangeType);
      o.IsHDR = isHdr;
      if (!o.VideoRange) o.VideoRange = isHdr ? "HDR" : "SDR";
      if (!o.VideoRangeType) o.VideoRangeType = isHdr ? "HDR10" : "SDR";
      if (isHdr) {
        if (!o.ExtendedVideoType) {
          o.ExtendedVideoType = /dolby/i.test(String(o.VideoRangeType)) ? "DolbyVision"
            : /plus/i.test(String(o.VideoRangeType)) ? "Hdr10Plus"
            : /hlg/i.test(String(o.VideoRangeType)) ? "HyperLogGamma" : "Hdr10";
        }
        for (const k of ["DvVersionMajor", "DvVersionMinor", "DvProfile", "DvLevel", "RpuPresentFlag", "BlPresentFlag", "ElPresentFlag", "DvBlSignalCompatibilityId"]) {
          if (typeof o[k] !== "number") o[k] = 0;
        }
      }
    } else if (type === "Audio") {
      for (const k of ["Channels", "SampleRate"]) if (typeof o[k] !== "number") o[k] = 0;
      // 标准 Emby 音频面板不显示「位深度」；0 或缺失就删掉
      if (!o.BitDepth || Number(o.BitDepth) <= 0) delete o.BitDepth;
      if (typeof o.ChannelLayout !== "string") o.ChannelLayout = "";
      if (typeof o.Profile !== "string") o.Profile = "";
      if (!o.DisplayTitle) {
        const ch = Number(o.Channels) || 0;
        const layout = ch === 1 ? "mono" : ch === 2 ? "stereo" : ch >= 6 ? `${ch - 1}.1` : `${ch} ch`;
        o.DisplayTitle = [o.DisplayLanguage || "", String(o.Codec || "").toUpperCase(), layout].filter(Boolean).join(" ");
      }
    } else if (type === "Subtitle") {
      if (typeof o.IsTextSubtitleStream !== "boolean") {
        o.IsTextSubtitleStream = /^(subrip|srt|ass|ssa|mov_text|webvtt|text)$/i.test(String(o.Codec));
      }
      if (typeof o.SupportsExternalStream !== "boolean") o.SupportsExternalStream = true;
      if (typeof o.IsExternalUrl !== "boolean") o.IsExternalUrl = false;
    }

    // RunTimeTicks 只对容器级有意义，流上给 0 更贴近 Emby
    // 标准 Emby MediaStream 在所有流类型上都带这几个 bool，缺一个严格客户端就解析失败
    if (typeof o.IsInterlaced !== "boolean") o.IsInterlaced = false;
    if (typeof o.SupportsExternalStream !== "boolean") o.SupportsExternalStream = false;
    if (typeof o.IsTextSubtitleStream !== "boolean") o.IsTextSubtitleStream = false;
    if (typeof o.RunTimeTicks !== "number") o.RunTimeTicks = 0;
    if (typeof o.StartTimeTicks !== "number") o.StartTimeTicks = 0;
    return o;
  });
}


/** 播放直链缓存 key：不含 UA（UA 只影响后端解析请求，不该让不同客户端各缓存一份） */

export async function edgeJson(
  request: Request,
  ctx: ExecutionContext | undefined,
  userId: number,
  ttl: number,
  produce: () => Promise<Response>,
): Promise<Response> {
  const url = new URL(request.url);
  let cache: Cache | null = null;
  try { cache = (caches as unknown as { default: Cache }).default; } catch { cache = null; }
  const key = new Request(
    `https://edge-json.internal/u${userId}${url.pathname}${url.search}`,
  );
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        const body = await hit.text();
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", "X-Edge-Cache": "hit" },
        });
      }
    } catch { /* ignore */ }
  }
  const resp = await produce();
  // 只缓存成功响应，并且要把 body 读出来（原响应体已消费，需重建）
  if (cache && resp.status === 200) {
    try {
      const body = await resp.clone().text();
      const put = cache.put(
        key,
        new Response(body, {
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${ttl}` },
        }),
      );
      if (ctx) ctx.waitUntil(put.catch(() => {}));
    } catch { /* ignore */ }
  }
  return resp;
}


/** 字典文件夹 Id 解析：tag_l9_巨乳 / genre_巨乳 / 2025 */
export function parseDictParent(id: string): { kind: "tag" | "genre" | "year"; value: string } | null {
  const m = /^(tag|genre)_(.*)$/i.exec(id);
  if (m) {
    const kind = m[1].toLowerCase() as "tag" | "genre";
    let v = m[2];
    v = v.replace(/^l\d+_/, "");       // 去掉库作用域 l9_
    return v ? { kind, value: v } : null;
  }
  if (/^\d{4}$/.test(id)) return { kind: "year", value: id };
  return null;
}

/** 文件夹 Id 用路径的 hex（与 rust-em 的 to_hex/from_hex 同思路） */
export function toHex(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
export function fromHex(h: string): string {
  const n = Math.floor(h.length / 2);
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16) || 0;
  try { return new TextDecoder().decode(bytes); } catch { return ""; }
}

/* ============ 115 官方 API 播放（OAuth，pickcode 直链）============ */



/** 解析 115 签名 URL 的有效期（秒），用于缓存 TTL */
export function v115Ttl(url: string): number {
  try {
    const q = new URL(url).searchParams;
    for (const k of ["X-Amz-Expires", "expires", "Expire", "t"]) {
      const v = Number(q.get(k));
      if (!Number.isFinite(v) || v <= 0) continue;
      // 115 的 t 是【绝对过期时间戳】（秒），X-Amz-Expires 才是相对秒数。
      // 之前把 t 当相对值算，导致算出 86400 秒（24 小时），缓存里会留一天的失效链接。
      if (v > 1e9) {
        const sec = Math.floor((v - Date.now() / 1000));
        return Math.max(60, Math.min(sec - 60, 86400));
      }
      return Math.max(60, Math.min(v - 60, 86400));
    }
  } catch { /* ignore */ }
  return 300;
}

/**
 * 115 播放：/115/url/video?pickcode=&path=
 * 用 OAuth token 调 115 官方 API 拿签名直链，缓存后 302 给客户端。
 * 与 OpenList 方式并存：本接口只在 strm 指向 /115/url/video 时使用。
 */
/** 移动云盘 139 播放：strm 指向 /115/url/video139?fileId=...&path=... */
