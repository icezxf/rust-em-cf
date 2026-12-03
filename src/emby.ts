import {
  authenticate,
  createSession,
  createToken,
  deleteToken,
  listSessions,
  removeUserSessions,
  stopPlaying,
  updatePlaying,
  userByToken,
} from "./db";
import type { Env, ItemRow, LibraryRow, SessionRow, UserRow } from "./types";
import { intParam, isoDate, json, nowSec, sha256, tokenFromRequest } from "./util";
import { allowedLibs, libFilterClause } from "./perms";
import { resolve139, directById as d139Direct } from "./drive139";
import { resolveOpenList } from "./driveopenlist";

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/** 从 GitHub raw 读取仓库媒体文件（私有仓库需带 GH_TOKEN）。repoPath 形如 strm/电影/xxx.jpg */
/**
 * 从 GitHub raw 取仓库文件。
 * 注意：带 Authorization 头的响应 Cloudflare 默认不缓存（cf.cacheTtl 不生效），
 * 所以这里用 Cache API 显式缓存，第二次起直接从 CF 边缘返回，不再回源 GitHub。
 */
/** 与 scripts/thumbs.mjs 一致的 thumb key：sha1(repoPath) 前 16 位 */
/** 演员名 → 头像文件名（与 scripts/actors.mjs 的 safeActorFile 保持一致） */
function actorFileSafe(name: string): string {
  let n = String(name || "").trim();
  n = n.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
  n = n.replace(/\s+/g, " ").trim();
  n = n.replace(/^\.+/, "").slice(0, 80);
  return n || "unknown";
}

async function thumbKeyOf(repoPath: string): Promise<string> {
  const data = new TextEncoder().encode(repoPath.replace(/^\/+/, ""));
  const digest = await crypto.subtle.digest("SHA-1", data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

/**
 * 客户端要小图（maxWidth/maxHeight）时，优先返回预生成的缩略图。
 * Cloudflare 免费版没有图片缩放，缩略图在 GitHub Actions 里用 sharp 预生成。
 */
// 必须与 scripts/thumbs.mjs 的 THUMB_VERSION 一致（生成方式变更时同步改）
const THUMB_VERSION = "v4-nostretch";

async function thumbRaw(repoPath: string, env: Env, ctx?: ExecutionContext): Promise<Response | null> {
  try {
    const key = await thumbKeyOf(repoPath + THUMB_VERSION);
    return await githubRaw(`meta/thumbs/${key}.jpg`, env, ctx);
  } catch { return null; }
}

async function githubRaw(repoPath: string, env: Env, ctx?: ExecutionContext): Promise<Response | null> {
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
        const h = new Response(hit.body, hit);
        h.headers.set("X-Img-Cache", "hit");
        return h;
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
    const type = res.headers.get("Content-Type") || "application/octet-stream";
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

function itemType(type: string): string {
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

function isFolder(type: string): boolean {
  // 与 rust-em 的 dto::is_folder 一致：只有剧集/季才算文件夹
  return type === "tvshows" || type === "Series" || type === "Season";
}

/** 用户观看状态（user_data 表） */
type UserDataMap = { playCount: number; isFavorite: number; positionTicks: number; lastPlayed: number | null };

/** 批量取某用户对这批条目的 user_data，避免逐条查询 */
async function loadUserData(env: Env, ids: (number | string)[], userId: number): Promise<Map<string, UserDataMap>> {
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
function realPathOf(row: ItemRow | Record<string, unknown>): string {
  // 客户端"媒体信息"页显示 strm 里的原始内容（网盘链接），不是解码后的本地路径。
  const content = String(row.strm_content || "").trim();
  if (content) return content;
  const url = String(row.strm_url || "");
  if (url) return url;
  return String(row.strm_path || "");
}

/** 解析 ?Fields=MediaSources,MediaStreams 这类参数（Emby 标准） */
function wantsMediaStreams(url: URL | null | undefined): boolean {
  if (!url) return false;
  const raw = (url.searchParams.get("Fields") || "").toLowerCase();
  if (!raw) return false;
  return raw.split(",").map((x) => x.trim()).some((f) => f === "mediasources" || f === "mediastreams" || f === "all");
}

/** 条目有几个分片（parts 数组长度），没有 parts 时为 1 */
function itemPartCount(row: ItemRow): number {
  try {
    const a = row.parts ? JSON.parse(String(row.parts)) : [];
    return Array.isArray(a) && a.length > 0 ? a.length : 1;
  } catch { return 1; }
}

/** 取第 i 个分片的文件名（不含 .strm），用于区分多版本显示 */
function partStemOf(row: ItemRow, i: number): string {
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
function itemPartSources(row: ItemRow, ticks: number, withStreams?: boolean): Record<string, unknown>[] {
  const n = itemPartCount(row);
  const streams = withStreams && row.media_streams ? normalizeStreams(row.media_streams, 0, ticks) : undefined;
  const container = containerFromUrl(row.strm_url);
  return Array.from({ length: n }, (_, i) => ({
    Id: i > 0 ? `${row.id}_cd${i}` : String(row.id),
    ItemId: String(row.id),
    Protocol: "Http",
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsProbing: true,
    SupportsTranscoding: false,
    AddApiKeyToDirectStreamUrl: false,
    RequiresClosing: false,
    RequiresOpening: false,
    Container: container,
    VideoType: "VideoFile",
    Size: row.size || 0,
    Type: "Default",
    Name: n > 1 ? partStemOf(row, i) : row.title,
    RunTimeTicks: ticks,
    ...(streams ? { MediaStreams: streams } : {}),
  }));
}

function itemDto(row: ItemRow, ud?: UserDataMap, opts: { streams?: boolean } = {}): Record<string, unknown> {
  const ticks = Math.max(0, row.runtime) * 10_000_000;
  const rawType = row.type || "";
  const type = itemType(rawType);
  const isEpisode = type === "Episode";
  const isSeason = type === "Season";
  const isSeries = type === "Series";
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
  const personTag = (name: string) => `tag_person_${encodeURIComponent(name)}_${shortHash(name)}`;
  const directorPeople: Record<string, unknown>[] = directorNames.map((d) => ({
    Name: d,
    Id: `person_${encodeURIComponent(d)}`,
    Role: "",
    Type: "Director",
    PrimaryImageTag: personTag(d),
    ImageTags: { Primary: personTag(d) },
  }));
  try {
    const arr = row.actors ? JSON.parse(row.actors) : [];
    if (Array.isArray(arr)) {
      let i = 0;
      for (const a of arr) {
        if (!a || !a.name || directorSet.has(a.name)) continue;
        const tag = personTag(a.name);
        people.push({
          Name: a.name,
          Id: `person_${encodeURIComponent(a.name)}`,
          Role: a.role || "",
          Type: "Actor",
          PrimaryImageTag: a.thumb || a.tmdbid ? tag : undefined,
          ImageTags: a.thumb || a.tmdbid ? { Primary: tag } : {},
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
  if (numStr) taglineList.push(numStr);
  if (row.tagline && row.tagline !== numStr) taglineList.push(row.tagline);
  const taglines = taglineList;
  const displayName = numStr && !row.title.toUpperCase().includes(numStr.toUpperCase())
    ? `${numStr} ${row.title}`
    : row.title;
  const aspectRatio = type === "Episode" ? 1.7777777777777777 : 0.6666666666666666;

  return {
    Name: displayName,
    Id: String(row.id),
    ServerId: "rust-em-server",
    ParentId: parentIdOut,
    Type: type,
    IsFolder: isFolder(rawType),
    MediaType: "Video",
    ProductionYear: Number(row.year) || 0,
    // Emby 的 PremiereDate 必须是完整 ISO 时间戳；NFO 里的 <premiered> 常是纯日期
    PremiereDate: (() => {
      const v = String(row.premiered || "").trim();
      if (v) return /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00.0000000Z` : v;
      return row.year ? `${row.year}-01-01T00:00:00.0000000Z` : null;
    })(),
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
    CommunityRating: Number(row.rating) || 0,
    OfficialRating: row.mpaa || null,
    RunTimeTicks: ticks,
    Size: row.size || 0,
    Bitrate: (row.size && row.runtime) ? Math.floor((row.size * 8) / row.runtime) : 0,
    DateCreated: isoDate(row.mtime || nowSec()),
    // EndDate 在 Emby 里表示剧集完结日期，电影不该有值（之前错误地填了 mtime）
    EndDate: null,
    PrimaryImageAspectRatio: aspectRatio,
    Container: containerFromUrl(row.strm_url),
    CanDelete: false,
    CanDownload: false,
    CanDeleteFromFolders: [],
    LocationType: "FileSystem",
    Status: "Released",
    Genres: genresArr,
    GenreItems: genresArr.map((g) => ({ Name: g, Id: g })),
    Tags: tagsArr,
    TagItems: tagsArr.map((t) => ({ Name: t, Id: t })),
    Taglines: taglines,
    Studios: studiosArr.map((n) => ({ Name: n, Id: n })),
    People: people,
    ProviderIds: providerIds,
    ProductionLocations: countries,
    OriginalLanguage: row.original_language || row.language || "",
    SetName: row.set_name || "",
    ProbeEngine: "cf-native",
    HideMissingActorImages: true,
    ExternalUrls: externalUrls(itemType(row.type), String(row.tmdb_id || ""), String(row.imdb_id || ""), String(row.title || "")),
    ImageTags: (() => {
      const tags: Record<string, string> = {};
      if (hasPoster) tags.Primary = posterTag;
      if (row.logo_path) tags.Logo = `logo_${row.id}`;
      if (row.thumb_path) tags.Thumb = `thumb_${row.id}`;
      if (row.banner_path) tags.Banner = `banner_${row.id}`;
      return tags;
    })(),
    // 背景/剧照：extrafanart 里的多张图存在 items.stills，要逐张声明，
    // 客户端才会显示全部剧照（之前只声明了 1 张）。索引对应 Images/Backdrop/{index}。
    BackdropImageTags: (() => {
      let arr: string[] = [];
      try {
        const a = JSON.parse(String(row.stills || "[]"));
        if (Array.isArray(a)) arr = a.filter((x) => typeof x === "string" && x);
      } catch { /* ignore */ }
      if (arr.length) return arr.map((v, i) => `backdrop_${row.id}_${i}_${shortHash(v)}`);
      return hasFanart ? [`backdrop_${row.id}_${shortHash(row.fanart || "")}`] : [];
    })(),
    // 预告片：扫描时把 trailers/ 里的地址挂到 items.trailer（标准 Emby 的 RemoteTrailers）
    // Emby 标准字段补齐（客户端会读这些）
    // Etag 带上预告片/标签摘要：否则客户端缓存住旧 DTO，新加的预告片看不到
    Etag: `${row.id}-${row.mtime || 0}-${shortHash(`${row.trailer || ""}|${row.tags || ""}`)}`,
    CriticRating: 0,
    PlayAccess: "Full",
    IsPlaceHolder: false,
    LockedFields: [],
    LockData: false,
    Chapters: [],
    FileName: (() => {
      const raw = String(realPathOf(row));
      const noQuery = raw.split("?")[0].replace(/\/+$/, "");
      const last = decodeURIComponent(noQuery.split("/").pop() || "");
      return last || row.title;
    })(),
    VideoType: isPlayable ? "VideoFile" : null,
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
    RemoteTrailers: row.trailer && /^https?:\/\//i.test(String(row.trailer))
      ? [{ Name: "预告片", Url: `/Trailer/${row.id}/stream` }]
      : [],
    // HasTrailer / LocalTrailerCount：与 /Items/{id}/LocalTrailers 端点保持一致，
    // 客户端优先展示本地预告片，会先看这两个字段再决定要不要调端点。
    HasTrailer: Boolean(row.trailer && /^https?:\/\//i.test(String(row.trailer))),
    LocalTrailerCount: row.trailer && /^https?:\/\//i.test(String(row.trailer)) ? 1 : 0,
    SupportsRemoteControl: true,
    RecursiveItemCount: 0,
    ChildCount: 0,
    SeasonCount: 0,
    // 客户端"源文件路径"应显示网盘真实路径（rust-em 的 file_path），
    // 不是仓库里的 strm 相对路径。优先用 strm_content（若有），否则从 strm_url 解码。
    Path: realPathOf(row),
    // 分段视频(cd1/cd2)：与 PlaybackInfo 保持一致地展开成多个 MediaSource，
    // 否则详情页只有 1 个源、PlaybackInfo 有 N 个，客户端会识别错。
    MediaSources: isPlayable ? itemPartSources(row, ticks, opts.streams) : [],
    MediaSourceCount: isPlayable ? Math.max(1, itemPartCount(row)) : 0,
    UserData: {
      ItemId: String(row.id),
      Key: String(row.id),
      Played: (ud?.playCount ?? 0) > 0,
      PlayCount: ud?.playCount ?? 0,
      IsFavorite: (ud?.isFavorite ?? 0) > 0,
      PlaybackPositionTicks: ud?.positionTicks ?? 0,
      PlayedPercentage: ticks > 0 ? Math.round(((ud?.positionTicks ?? 0) / ticks) * 1000) / 10 : 0,
      LastPlayedDate: ud?.lastPlayed ? isoDate(ud.lastPlayed) : null,
    },
    // rust-em 也在顶层暴露这两个（部分客户端读顶层）
    PlayedPercentage: ticks > 0 ? Math.round(((ud?.positionTicks ?? 0) / ticks) * 1000) / 10 : 0,
    UnplayedItemCount: (ud?.playCount ?? 0) > 0 ? 0 : 1,
  };
}

/** 稳定短 hash（用于 ImageTag，海报变了 tag 就变，客户端才会刷新缓存） */
/** 与 rust-em build_external_urls 一致：TMDB/IMDb/JavStash/StashDB/TPDB/Wikidata/Wikipedia 链接 */
function externalUrls(itemType: string, tmdbId: string, imdbId: string, name = "", providerIds: Record<string, string> = {}): Record<string, string>[] {
  const urls: Record<string, string>[] = [];
  const tmdb = String(tmdbId || "");
  const imdb = String(imdbId || "");
  if (tmdb && tmdb !== "0") {
    const path = itemType === "Series" || itemType === "tvshows" ? "tv"
      : itemType === "Person" ? "person" : "movie";
    urls.push({ Name: "TheMovieDb", Url: `https://www.themoviedb.org/${path}/${tmdb}` });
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

function shortHash(input: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = (h1 ^ c) * 0x01000193 >>> 0;
    h2 = (h2 + c) * 0x811c9dc5 >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).slice(0, 8);
}

function viewDto(library: LibraryRow, childCount = 0, hasLibCover = false): Record<string, unknown> {
  const idStr = `lib_${library.id}`;
  const zeroTime = "0001-01-01T00:00:00.0000000Z";
  const collectionType = library.type === "movies" ? "movies" : "tvshows";
  return {
    Name: library.name,
    ServerId: "rust-em-server",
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
    UserData: { Played: false, PlayCount: 0, IsFavorite: false, PlaybackPositionTicks: 0 },
    ChildCount: childCount > 0 ? childCount : 1,
    DisplayPreferencesId: idStr,
    ImageTags: hasLibCover ? { Primary: `cover_lib_${library.id}` } : {},
    BackdropImageTags: [],
    LockedFields: [],
    LockData: false,
  };
}

function publicUser(user: UserRow): Record<string, unknown> {
  return {
    Id: String(user.id),
    Name: user.username,
    ServerId: "rust-em-server",
    HasPassword: true,
    HasConfiguredPassword: true,
    PrimaryImageTag: null,
  };
}

function policy(admin: boolean, enabledFolders: string[] = []): Record<string, unknown> {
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
    EnableLiveTvAccess: true,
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

function userDto(user: UserRow): Record<string, unknown> {
  return {
    Id: String(user.id),
    Name: user.username,
    ServerId: "rust-em-server",
    HasPassword: true,
    HasConfiguredPassword: true,
    Policy: policy(user.is_admin === 1),
  };
}

function clientInfo(headers: Headers): { client: string; device: string } {
  const directClient = headers.get("X-Emby-Client");
  const directDevice = headers.get("X-Emby-Device-Name") || headers.get("X-Emby-Device-Id");
  const auth = headers.get("X-Emby-Authorization") || "";
  const match = (key: string) => auth.match(new RegExp(`${key}="([^"]+)"`, "i"))?.[1];
  return {
    client: directClient || match("Client") || "unknown",
    device: directDevice || match("Device") || match("DeviceId") || "unknown",
  };
}

async function bodyJson(request: Request): Promise<Record<string, unknown>> {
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

export async function embyAuthenticate(request: Request, env: Env): Promise<Response> {
  const body = await bodyJson(request);
  // 客户端兼容排查：把每次登录尝试记一行（绝不存密码内容）
  const logAuth = async (ok: boolean, note = "") => {
    try {
      await env.DB.prepare(
        "INSERT INTO auth_log (ts, path, ua, auth_hdr, body_keys, username, ok, note) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
      ).bind(
        nowSec(),
        new URL(request.url).pathname + (new URL(request.url).search || ""),
        String(request.headers.get("User-Agent") || "").slice(0, 180),
        String(request.headers.get("Authorization") || request.headers.get("X-Emby-Authorization") || "").slice(0, 200),
        Object.keys(body).join(","),
        String(body.Username || body.username || "").slice(0, 40),
        ok ? 1 : 0,
        note.slice(0, 80),
      ).run();
    } catch { /* 日志失败不影响登录 */ }
  };
  const qs = new URL(request.url).searchParams;
  const username = String(body.Username || body.username || qs.get("Username") || qs.get("username") || "");
  const password = String(body.Pw || body.Password || body.password || qs.get("Pw") || qs.get("Password") || qs.get("password") || "");
  const user = await authenticate(env, username, password);
  if (!user) {
    await logAuth(false, `u=${username.length} p=${password.length}`);
    // 诊断头：暴露收到的 body 字段名（不含密码值），供排查客户端兼容性
    return json(
      { error: "Invalid credentials" },
      401,
      {
        "X-Auth-Diag": `keys=${Object.keys(body).join(",")}|u=${username.length}|p=${password.length}|qs=${new URL(request.url).search.slice(0, 60)}`,
      },
    );
  }
  const info = clientInfo(request.headers);
  await logAuth(true, `${info.client}/${info.device}`);
  const sessionId = await createSession(env, user, info.client, info.device);
  const token = await createToken(env, user, sessionId);
  return json({
    User: userDto(user),
    SessionInfo: { Id: sessionId, UserId: String(user.id), UserName: user.username, IsActive: true },
    AccessToken: token,
    ServerId: "rust-em-server",
  });
}

export async function embyPublicUsers(env: Env): Promise<Response> {
  const result = await env.DB.prepare("SELECT * FROM users ORDER BY id").all<UserRow>();
  return json(result.results.map(publicUser));
}

export async function embyUser(env: Env, id: string): Promise<Response> {
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?1").bind(Number(id)).first<UserRow>();
  return user ? json(userDto(user)) : json({ error: "not found" }, 404);
}

export async function embyViews(env: Env, userId: string, isAdmin = false): Promise<Response> {
  const libs = await allowedLibs(env, Number(userId) || 1, isAdmin);
  let result: { results: LibraryRow[] };
  if (libs === null) {
    result = await env.DB.prepare("SELECT * FROM libraries ORDER BY id").all<LibraryRow>();
  } else if (!libs.length) {
    return json({ Items: [], TotalRecordCount: 0 });
  } else {
    result = await env.DB.prepare(
      `SELECT * FROM libraries WHERE id IN (${libs.map(() => "?").join(",")}) ORDER BY id`,
    ).bind(...libs).all<LibraryRow>();
  }
  // 每库真实条目数（客户端显示"X 个项目"）
  const counts = await env.DB.prepare(
    "SELECT library_id, COUNT(*) AS n FROM items WHERE type IN ('Movie','movies','Series','tvshows') GROUP BY library_id",
  ).all<{ library_id: number; n: number }>();
  const countMap = new Map(counts.results.map((r) => [r.library_id, r.n]));
  let coverKeys = new Set<string>();
  try {
    const cv = await env.DB.prepare("SELECT key FROM covers").all<{ key: string }>();
    coverKeys = new Set(cv.results.map((r) => r.key));
  } catch { /* ignore */ }
  const items = result.results.map((lib) => viewDto(lib, countMap.get(lib.id) ?? 0, coverKeys.has(`lib_${lib.id}`)));
  return json({ Items: items, TotalRecordCount: items.length });
}

/** 字典文件夹 Id 解析：tag_l9_巨乳 / genre_巨乳 / 2025 */
function parseDictParent(id: string): { kind: "tag" | "genre" | "year"; value: string } | null {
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
function toHex(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
function fromHex(h: string): string {
  const n = Math.floor(h.length / 2);
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16) || 0;
  try { return new TextDecoder().decode(bytes); } catch { return ""; }
}

export async function embyItems(env: Env, url: URL, user: UserRow): Promise<Response> {
  // BoxSet（合集）：rust-em 用 IncludeItemTypes=BoxSet / ListItemIds=boxset_xxx
  const incTypes = (url.searchParams.get("IncludeItemTypes") || url.searchParams.get("Type") || "").toLowerCase();
  const listIds = url.searchParams.get("ListItemIds") || "";
  if (listIds.startsWith("boxset_")) return embyBoxSetDetail(env, listIds, user);
  // 客户端打开影片详情时会用 ListItemIds=<条目id> 拉「所属合集」
  if (/^\d+$/.test(listIds)) {
    const row = await env.DB.prepare("SELECT set_name FROM items WHERE id = ?1").bind(Number(listIds))
      .first<{ set_name: string | null }>();
    const names = String(row?.set_name || "").split(" / ").map((x) => x.trim()).filter(Boolean);
    const out = [];
    for (const name of names) {
      const id = await boxsetId(name);
      const fav = await env.DB.prepare(
        "SELECT 1 AS x FROM boxset_favorites WHERE user_id = ?1 AND boxset_id = ?2",
      ).bind(user.id, id).first<{ x: number }>();
      out.push({
        Name: name, Id: id, ServerId: "rust-em-server", Type: "BoxSet",
        IsFolder: true, MediaType: "Video",
        ImageTags: { Primary: `${id}_cover` }, BackdropImageTags: [],
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: !!fav, Played: false },
      });
    }
    return json({ Items: out, TotalRecordCount: out.length });
  }
  // 类型 / 标签 / 年份 / 分级 / 合集：客户端在库页顶部当「文件夹列表」来拉。
  // 注意客户端经常一次要多种（IncludeItemTypes=Genre,Tag,Year,BoxSet），
  // 之前只返回第一种，客户端就只看到一个分类。
  if (incTypes && !/movie|series|episode|season|person/.test(incTypes)) {
    const raws: Response[] = [];
    if (incTypes.includes("boxset")) raws.push(await embyBoxSets(env, url, user));
    if (incTypes.includes("tag")) raws.push(await filterFacet(env, "tags", "tag", url));
    if (incTypes.includes("genre")) raws.push(await filterFacet(env, "genres", "genre", url));
    if (incTypes.includes("year")) raws.push(await filterFacet(env, "year", "year", url));
    if (incTypes.includes("officialrating")) raws.push(await filterFacet(env, "mpaa", "officialrating", url));
    if (raws.length) {
      const all: unknown[] = [];
      for (const r of raws) {
        const d = (await r.json()) as { Items?: unknown[] };
        all.push(...(d.Items || []));
      }
      return json({ Items: all, TotalRecordCount: all.length });
    }
  }
  if (incTypes.includes("boxset")) return embyBoxSets(env, url, user);
  // 客户端点开合集后会用 ParentId=boxset_xxx 拉子项
  const parentRaw = url.searchParams.get("ParentId") || "";
  if (parentRaw.startsWith("boxset_")) return embyBoxSetItems(env, parentRaw, url, user);
  // 收藏的演员：IncludeItemTypes=Person + Filters=IsFavorite（rust-em 同款）。
  // 客户端「收藏」页里点演员分类时会调这个，不实现就看不到收藏的演员。
  if (incTypes.includes("person") && /isfavorite/i.test(url.searchParams.get("Filters") || "")) {
    const rows = await env.DB.prepare(
      "SELECT item_id FROM user_data WHERE user_id = ?1 AND is_favorite = 1 AND item_id LIKE 'person_%'",
    ).bind(user.id).all<{ item_id: string }>();
    const items: Record<string, unknown>[] = [];
    for (const r of rows.results) {
      let name = r.item_id;
      try { name = decodeURIComponent(r.item_id).replace(/^person_/, ""); } catch { name = name.replace(/^person_/, ""); }
      const hit = await env.DB.prepare(
        "SELECT 1 AS x FROM items WHERE actors LIKE ?1 OR directors LIKE ?1 LIMIT 1",
      ).bind(`%"name":"${name}"%`).first<{ x: number }>();
      if (!hit) continue;
      const tag = `tag_person_${encodeURIComponent(name)}_${shortHash(name)}`;
      items.push({
        Name: name, Id: r.item_id, ServerId: "rust-em-server", Type: "Person",
        IsFolder: false, MediaType: "Video",
        ImageTags: { Primary: tag }, PrimaryImageTag: tag,
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: true, Played: false },
      });
    }
    return json({ Items: items, TotalRecordCount: items.length });
  }
  const parent = url.searchParams.get("ParentId") || "";
  let parentType = "";

  // ===== 路径视角（对齐 rust-em / 标准 Emby）=====
  // 客户端切到「文件夹」视图时传 Recursive=false 或 SortBy=IsFolder，
  // 这时不返回媒体条目，而是按 strm_path 反推下一级目录。
  const rawRecursive = url.searchParams.get("Recursive");
  const rawSortBy = url.searchParams.get("SortBy") || "";
  const isFolderView = rawRecursive === "false" || /isfolder/i.test(rawSortBy);
  if (isFolderView) {
    let base = "";
    if (parent.startsWith("lib_")) {
      const libRow = await env.DB.prepare("SELECT paths, path FROM libraries WHERE id = ?1")
        .bind(Number(parent.slice(4)))
        .first<{ paths: string | null; path: string }>();
      try {
        const arr = JSON.parse(String(libRow?.paths || "[]"));
        if (Array.isArray(arr) && arr.length) base = String(arr[0]);
      } catch { /* ignore */ }
      if (!base) base = String(libRow?.path || "");
    } else if (parent.startsWith("folder_")) {
      base = fromHex(parent.slice(7));
    }
    if (base) {
      const baseClean = base.replace(/\/+$/, "");
      const prefix = `${baseClean}/`;
      // 用 substr 前缀比较：D1 对含中文的长 LIKE 模式会直接报 APIError 7500
      const rows = await env.DB.prepare(`SELECT strm_path FROM items WHERE substr(strm_path,1,${prefix.length}) = ?`)
        .bind(prefix).all<{ strm_path: string }>();
      const folders = new Map<string, string>();
      for (const r of rows.results) {
        const p = String(r.strm_path || "");
        const rel = p.slice(baseClean.length).replace(/^\/+/, "");
        const first = rel.split("/")[0];
        if (first && first !== rel) folders.set(first, `${baseClean}/${first}`);
      }
      if (folders.size) {
        const items = [...folders.entries()]
          .sort((a, b) => a[0].localeCompare(b[0], "zh"))
          .map(([name, abs]) => ({
            Name: name, Id: `folder_${toHex(abs)}`, ServerId: "rust-em-server",
            Type: "Folder", IsFolder: true, MediaType: "Video",
            ImageTags: {}, BackdropImageTags: [], ImageBlurHashes: {}, LocationType: "FileSystem",
            UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, PlayedPercentage: 0, UnplayedItemCount: 1 },
          }));
        return json({ Items: items, TotalRecordCount: items.length });
      }
    }
  }
  // ==========================================
  // 裸顶层请求（爆米花/Yamby 首屏）：只带 ExcludeItemTypes + Fields，无 ParentId、
  // 无 IncludeItemTypes、无 Recursive、无搜索/筛选。语义是「列根目录媒体库」。
  // rust-em 专门识别这种模式返回媒体库列表；不处理就落到通用分支返回全部视频平铺。
  {
    const noPositiveType = !incTypes;
    const notRecursive = url.searchParams.get("Recursive") !== "true";
    const q = url.searchParams;
    const noSearch = !(q.get("SearchTerm") || "").trim();
    const noScope = !["PersonIds","GenreIds","Genres","TagIds","Tags","StudioIds","Studios","Years","OfficialRatings","Filters"]
      .some((k) => q.has(k));
    if (!parent && noPositiveType && notRecursive && noSearch && noScope) {
      return embyViewsAsItems(env, user, "UserView");
    }
  }
  // 客户端从 /Items/Root 拿 Id=root 后，会以 ParentId=root 拉下一层=媒体库列表。
  // 不处理就落到通用分支，把所有视频平铺（rust-em 同款逻辑）。
  if (parent === "root") {
    const wantsVideos = /movie|series|episode/i.test(incTypes);
    if (!wantsVideos) {
      // 返回媒体库列表（CollectionFolder / UserView）
      const kind = /userview/i.test(incTypes) ? "UserView" : "CollectionFolder";
      return embyViewsAsItems(env, user, kind);
    }
  }
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const limit = Math.min(500, Math.max(1, intParam(url, "Limit", 100)));
  const search = (url.searchParams.get("SearchTerm") || "").trim();
  const types = (url.searchParams.get("IncludeItemTypes") || "").split(",").map((s) => s.trim()).filter(Boolean);

  let where = "1=1";
  const params: unknown[] = [];

  // 普通用户只能看授权库
  const libs = await allowedLibs(env, user.id, user.is_admin);
  {
    const f = libFilterClause(libs);
    where += f.clause;
    params.push(...f.params);
  }

  if (parent.startsWith("lib_")) {
    where += " AND library_id = ?";
    params.push(Number(parent.slice(4)));
    if (types.length === 0) {
      const library = await env.DB.prepare("SELECT type FROM libraries WHERE id = ?1")
        .bind(Number(parent.slice(4))).first<{ type: string }>();
      where += library?.type === "movies" ? " AND type = 'Movie'" : " AND type = 'Series'";
    }
  } else if (parent) {
    const parentRow = await env.DB.prepare("SELECT type FROM items WHERE id = ?1")
      .bind(Number(parent)).first<{ type: string }>();
    parentType = parentRow?.type || "";
    // 打开路径文件夹：ParentId=folder_<hex>
    if (!parentRow && parent.startsWith("folder_")) {
      const abs = fromHex(parent.slice(7)).replace(/\/+$/, "");
      if (abs) {
        const prefix = `${abs}/`;
        where += ` AND substr(strm_path,1,${prefix.length}) = ?`;
        params.push(prefix);
        parentType = "folder";
      }
    }
    // 点「类型 / 标签 / 年份」文件夹后：ParentId 是字典值，不是条目 id
    const dictParent = parentRow ? null : parseDictParent(parent);
    if (dictParent) {
      if (dictParent.kind === "year") {
        where += " AND year = ?";
        params.push(dictParent.value);
      } else {
        const col = dictParent.kind === "tag" ? "tags" : "genres";
        // 用 ' / ' 包裹后精确匹配，避免「巨乳」误中「超巨乳」
        where += ` AND INSTR(' / ' || ${col} || ' / ', ?) > 0`;
        params.push(` / ${dictParent.value} / `);
      }
      parentType = "dict";
    }
    const wantsEpisodes = types.includes("Episode");
    if (parentType === "dict" || parentType === "folder") {
      // 字典文件夹：上面已经按 tag/genre/year 过滤，这里不再加 parent_id
    } else if (parentRow?.type === "Series" && wantsEpisodes) {
      where += " AND series_id = ?";
      params.push(Number(parent));
    } else {
      where += " AND parent_id = ?";
      params.push(Number(parent));
    }
  }

  if (types.length > 0) {
    where += ` AND type IN (${types.map(() => "?").join(",")})`;
    params.push(...types);
  }
  // 单值 Type（Emby SDK 风格）等同 IncludeItemTypes
  const singleType = url.searchParams.get("Type") || url.searchParams.get("type");
  if (singleType && types.length === 0) {
    const map: Record<string, string> = { Movie: "Movie", movies: "Movie", Series: "Series", Season: "Season", Episode: "Episode" };
    const t = map[singleType.trim()];
    if (t) { where += " AND type = ?"; params.push(t); }
  }
  const excludeTypes = (url.searchParams.get("ExcludeItemTypes") || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (excludeTypes.length) {
    where += ` AND type NOT IN (${excludeTypes.map(() => "?").join(",")})`;
    params.push(...excludeTypes);
  }

  // ---- 维度筛选（Genre/Tag/Studio/Person/Year/分级），语义与 rust-em 一致 ----
  const splitIds = (v: string | null) => (v || "").split(",").map((x) => x.trim()).filter(Boolean);
  const splitLibScope = (raw: string): [string, number | null] => {
    // l3_剧情 -> ("剧情", 3)
    if (raw.startsWith("l")) {
      const rest = raw.slice(1);
      const idx = rest.indexOf("_");
      if (idx > 0) {
        const num = rest.slice(0, idx), tail = rest.slice(idx + 1);
        if (/^\d+$/.test(num) && tail) return [tail, Number(num)];
      }
    }
    return [raw, null];
  };
  const addFacet = (rawIds: string[], prefix: string, columns: string[], joiner: "OR" | "AND" = "OR") => {
    const ors: string[] = [];
    const names: string[] = [];
    const libScopes: number[] = [];
    // 先收集，不边循环边改 where/params —— 否则多个带库作用域的值会让
    // library_id 占位符与参数错位（第2个 library_id 拿到类型名 → 结果为空）。
    for (const rawId of rawIds) {
      const raw = rawId.startsWith(prefix) ? rawId.slice(prefix.length) : rawId;
      const [nameRaw, libScope] = splitLibScope(raw.trim());
      const name = nameRaw.trim();
      if (libScope != null && !libScopes.includes(libScope)) libScopes.push(libScope);
      if (!name) continue;
      const per: string[] = [];
      for (const c of columns) per.push(`${c} = ?`, `${c} LIKE ?`, `${c} LIKE ?`, `${c} LIKE ?`);
      ors.push(`(${per.join(" OR ")})`);
      names.push(name);
    }
    // where 里先出现 library_id 占位符，就先 push 这些参数
    for (const lib of libScopes) { where += " AND library_id = ?"; params.push(lib); }
    // 再按 ors 顺序 push 类型参数
    for (const name of names) {
      for (let k = 0; k < columns.length; k++) {
        params.push(name, `${name} / %`, `% / ${name}`, `% / ${name} / %`);
      }
    }
    if (ors.length) where += ` AND (${ors.join(` ${joiner} `)})`;
  };
  const genreIds = [...splitIds(url.searchParams.get("GenreIds")), ...splitIds(url.searchParams.get("Genres"))];
  if (genreIds.length) addFacet(genreIds, "genre_", ["genres"]);  // OR
  const tagIds = [...splitIds(url.searchParams.get("TagIds")), ...splitIds(url.searchParams.get("Tags"))];
  if (tagIds.length) addFacet(tagIds, "tag_", ["tags"], "AND");  // rust-em：标签之间是 AND
  const studioIds = [...splitIds(url.searchParams.get("StudioIds")), ...splitIds(url.searchParams.get("Studios"))];
  if (studioIds.length) addFacet(studioIds, "studio_", ["studios"]);  // OR
  const personIds = splitIds(url.searchParams.get("PersonIds"));
  if (personIds.length) {
    // 演员/导演存在 actors JSON 数组里，必须额外匹配 JSON 格式（rust-em 同款）：
    //   %"name":"檀健次"% / %"name": "檀健次"%
    // 只匹配分隔符边界会漏掉 JSON 存储的人名。
    const ors: string[] = [];
    for (const rawId of personIds) {
      const name = decodeURIComponent(rawId.startsWith("person_") ? rawId.slice(7) : rawId).trim();
      if (!name) continue;
      ors.push(
        "directors = ? OR directors LIKE ? OR directors LIKE ? OR directors LIKE ? OR directors LIKE ?" +
        " OR actors LIKE ? OR actors LIKE ? OR actors LIKE ? OR actors LIKE ? OR actors LIKE ?",
      );
      params.push(name, `${name} / %`, `% / ${name}`, `% / ${name} / %`, `%${name}%`,
                  `%"name":"${name}"%`, `%"name": "${name}"%`, `%${name}%`, `%${name}%`, `%${name}%`);
    }
    if (ors.length) where += ` AND (${ors.join(" OR ")})`;
  }
  const years = splitIds(url.searchParams.get("Years"));
  if (years.length) {
    where += ` AND year IN (${years.map(() => "?").join(",")})`;
    params.push(...years);
  }
  const ratings = splitIds(url.searchParams.get("OfficialRatings"));
  if (ratings.length) {
    where += ` AND mpaa IN (${ratings.map(() => "?").join(",")})`;
    params.push(...ratings);
  }
  // Filters=IsPlayed / IsUnplayed / IsFavorite
  const filters = splitIds(url.searchParams.get("Filters"));
  for (const f of filters) {
    const key = f.toLowerCase();
    if (key === "isplayed") where += " AND id IN (SELECT CAST(item_id AS INTEGER) FROM user_data WHERE user_id = " + user.id + " AND play_count > 0)";
    else if (key === "isunplayed") where += " AND id NOT IN (SELECT CAST(item_id AS INTEGER) FROM user_data WHERE user_id = " + user.id + " AND play_count > 0)";
    else if (key === "isfavorite") where += " AND id IN (SELECT CAST(item_id AS INTEGER) FROM user_data WHERE user_id = " + user.id + " AND is_favorite > 0)";
  }
  // 搜索：与 Emby 一致——按空格分词，每个词都要命中（AND），可跨字段
  const tokens = search.split(/\s+/).filter(Boolean);
  for (const tk of tokens) {
    where += " AND (title LIKE ? OR COALESCE(num,'') LIKE ? OR REPLACE(COALESCE(num,''),'-','') LIKE ?"
      + " OR COALESCE(original_title,'') LIKE ? OR COALESCE(sort_title,'') LIKE ?"
      + " OR COALESCE(genres,'') LIKE ? OR COALESCE(tags,'') LIKE ?)";
    const like = `%${tk}%`;
    const nodash = `%${tk.replace(/-/g, "")}%`;
    params.push(like, like, nodash, like, like, like, like);
  }

  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS c FROM items WHERE ${where}`)
    .bind(...params).first<{ c: number }>();
  // SortBy / SortOrder：客户端首页用 SortBy=DateCreated,SortName
  const sortBy = (url.searchParams.get("SortBy") || "").toLowerCase();
  const sortDesc = (url.searchParams.get("SortOrder") || "Ascending").toLowerCase() === "descending";
  const dir = sortDesc ? "DESC" : "ASC";
  const sortFields: string[] = [];
  for (const f of sortBy.split(",").map((x) => x.trim()).filter(Boolean)) {
    switch (f) {
      case "datecreated":
      case "datelastcontentadded": sortFields.push(`COALESCE(mtime,0) ${dir}`); break;
      case "sortname": case "filename": case "name":
        sortFields.push(`COALESCE(NULLIF(sort_title,''),title) ${dir}`); break;
      case "productionyear": sortFields.push(`CAST(COALESCE(year,'0') AS INTEGER) ${dir}`); break;
      case "communityrating": case "criticrating": sortFields.push(`COALESCE(rating,0) ${dir}`); break;
      case "playcount": sortFields.push(`(SELECT COALESCE(play_count,0) FROM user_data ud2 WHERE ud2.item_id=CAST(items.id AS TEXT) AND ud2.user_id=${Number(user.id)}) ${dir}`); break;
      case "dateplayed": sortFields.push(`(SELECT COALESCE(last_played_date,'') FROM user_data ud3 WHERE ud3.item_id=CAST(items.id AS TEXT) AND ud3.user_id=${Number(user.id)}) ${dir}`); break;
      case "runtime": sortFields.push(`runtime ${dir}`); break;
      case "premieredate": sortFields.push(`COALESCE(premiered,'') ${dir}`); break;
      case "random": sortFields.push("RANDOM()"); break;
      default: break;
    }
  }
  if (!sortFields.length) {
    // 客户端不传 SortBy 时的默认顺序：
    // 季下的集要按集号升序（之前是 id DESC，结果 33、32 倒着排）
    if (parentType === "Season") sortFields.push("episode_number ASC", "id ASC");
    else if (parentType === "Series") sortFields.push("season_number ASC", "id ASC");
    else if (search) {
      // 搜索无显式排序时按相关性（与 Emby 一致）：
      // 番号完全匹配 > 标题前缀 > 标题包含 > 其他，再按标题
      sortFields.push(
        `CASE WHEN REPLACE(UPPER(COALESCE(num,'')),'-','') = UPPER(?) THEN 0`
        + ` WHEN UPPER(title) LIKE UPPER(?) THEN 1`
        + ` WHEN UPPER(title) LIKE UPPER(?) THEN 2 ELSE 3 END`,
        "title ASC",
      );
      params.push(search.replace(/-/g, ""), `${search}%`, `%${search}%`);
    }
    else sortFields.push("id DESC");
  }
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE ${where} ORDER BY ${sortFields.join(", ")}, id DESC LIMIT ? OFFSET ?`,
  ).bind(...params, limit, start).all<ItemRow>();
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), user.id);
  const opts = { streams: wantsMediaStreams(url) };
  const items = rows.results.map((r) => itemDto(r, udMap.get(String(r.id)), opts));
  await fillSeriesCounts(env, items);
  return json({ Items: items, TotalRecordCount: totalRow?.c ?? 0 });
}

/** 给列表里的 Series/Season 补季数/集数（客户端显示"X 季 Y 集"） */
async function fillSeriesCounts(env: Env, items: Record<string, unknown>[], userId = 1): Promise<void> {
  const seriesIds = items.filter((i) => i.Type === "Series").map((i) => Number(i.Id)).filter((n) => Number.isFinite(n));
  const seasonIds = items.filter((i) => i.Type === "Season").map((i) => Number(i.Id)).filter((n) => Number.isFinite(n));
  if (seriesIds.length) {
    const ph = seriesIds.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      `SELECT series_id AS sid,
              SUM(CASE WHEN type='Season' THEN 1 ELSE 0 END) AS seasons,
              SUM(CASE WHEN type='Episode' THEN 1 ELSE 0 END) AS eps
         FROM items WHERE series_id IN (${ph}) GROUP BY series_id`,
    ).bind(...seriesIds).all<{ sid: number; seasons: number; eps: number }>();
    const map = new Map(rows.results.map((r) => [Number(r.sid), r]));
    // 未播集数（客户端"还剩 N 集"角标）
    const unplayed = await env.DB.prepare(
      `SELECT e.series_id AS sid, COUNT(*) AS n FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
        WHERE e.type='Episode' AND e.series_id IN (${ph}) AND IFNULL(ud.play_count,0)=0
        GROUP BY e.series_id`,
    ).bind(userId, ...seriesIds).all<{ sid: number; n: number }>();
    const unMap = new Map(unplayed.results.map((r) => [Number(r.sid), Number(r.n)]));
    for (const it of items) {
      if (it.Type !== "Series") continue;
      const r = map.get(Number(it.Id));
      it.SeasonCount = Number(r?.seasons ?? 0);
      it.ChildCount = Number(r?.seasons ?? 0);
      it.RecursiveItemCount = Number(r?.eps ?? 0);
      const un = unMap.get(Number(it.Id)) ?? 0;
      it.UnplayedItemCount = un;
      // 标准 Emby 把 UnplayedItemCount / Played 放在 UserData 里，客户端据此显示角标和"继续观看"
      const uds = (it.UserData || {}) as Record<string, unknown>;
      uds.UnplayedItemCount = un;
      uds.Played = un === 0;
      it.UserData = uds;
    }
  }
  if (seasonIds.length) {
    const ph = seasonIds.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      `SELECT parent_id AS pid, COUNT(*) AS eps FROM items WHERE type='Episode' AND parent_id IN (${ph}) GROUP BY parent_id`,
    ).bind(...seasonIds).all<{ pid: number; eps: number }>();
    const map = new Map(rows.results.map((r) => [Number(r.pid), Number(r.eps)]));
    const unplayedS = await env.DB.prepare(
      `SELECT e.parent_id AS pid, COUNT(*) AS n FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
        WHERE e.type='Episode' AND e.parent_id IN (${ph}) AND IFNULL(ud.play_count,0)=0
        GROUP BY e.parent_id`,
    ).bind(userId, ...seasonIds).all<{ pid: number; n: number }>();
    const unS = new Map(unplayedS.results.map((r) => [Number(r.pid), Number(r.n)]));
    for (const it of items) {
      if (it.Type !== "Season") continue;
      it.ChildCount = map.get(Number(it.Id)) ?? 0;
      it.RecursiveItemCount = it.ChildCount;
      const un = unS.get(Number(it.Id)) ?? 0;
      it.UnplayedItemCount = un;
      const uds = (it.UserData || {}) as Record<string, unknown>;
      uds.UnplayedItemCount = un;
      uds.Played = un === 0;
      it.UserData = uds;
    }
  }
}

/** 最近添加：按 ParentId 限定媒体库，只返回顶层条目（电影/剧集），与 rust-em 一致 */
export async function embyLatest(env: Env, url: URL, user?: UserRow): Promise<Response> {
  const limit = Math.min(50, Math.max(1, intParam(url, "Limit", intParam(url, "limit", 16))));
  const parent = url.searchParams.get("ParentId") || "";
  const includeTypes = (url.searchParams.get("IncludeItemTypes") || "").toLowerCase();
  const hasInclude = Boolean(includeTypes);
  const userId = user?.id ?? 1;

  let where = "1=1";
  const params: unknown[] = [];

  // 权限：普通用户只看授权库
  if (user) {
    const libs = await allowedLibs(env, user.id, user.is_admin);
    const f = libFilterClause(libs);
    where += f.clause;
    params.push(...f.params);
  }

  if (parent.startsWith("lib_")) {
    const libId = Number(parent.slice(4));
    where += " AND library_id = ?";
    params.push(libId);
    if (!hasInclude) {
      const lib = await env.DB.prepare("SELECT type FROM libraries WHERE id = ?1").bind(libId)
        .first<{ type: string }>();
      // 剧集库默认给 Series；要最近单集客户端会显式传 IncludeItemTypes=Episode
      where += lib?.type === "tvshows" ? " AND type = 'Series'" : " AND type = 'Movie'";
    }
  } else if (parent) {
    const pid = Number(parent);
    if (Number.isFinite(pid)) {
      const p = await env.DB.prepare("SELECT type FROM items WHERE id = ?1").bind(pid)
        .first<{ type: string }>();
      if (p?.type === "Series" || p?.type === "tvshows") { where += " AND series_id = ?"; params.push(pid); }
      else if (p?.type) { where += " AND parent_id = ?"; params.push(pid); }
      else where += " AND 1=0";
    }
  }

  if (hasInclude) {
    const conds: string[] = [];
    if (includeTypes.includes("movie")) conds.push("type IN ('Movie','movies')");
    if (includeTypes.includes("series") || includeTypes.includes("tvshows")) conds.push("type = 'Series'");
    if (includeTypes.includes("season")) conds.push("type = 'Season'");
    if (includeTypes.includes("episode")) conds.push("type = 'Episode'");
    if (conds.length) where += ` AND (${conds.join(" OR ")})`;
  } else if (!parent) {
    // rust-em：首页只排除 Season，Episode 可以出现在"最近更新"里
    where += " AND type != 'Season'";
  }

  // rust-em：按 mtime 倒序（最近添加），不是 id
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE ${where} ORDER BY COALESCE(mtime,0) DESC, id DESC LIMIT ?`,
  ).bind(...params, limit).all<ItemRow>();
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  const opts = { streams: wantsMediaStreams(url) };
  const items = rows.results.map((r) => itemDto(r, udMap.get(String(r.id)), opts));
  await fillSeriesCounts(env, items, userId);
  return json(items);
}

/** /Items/{id}/ExternalUrls：部分客户端刮削时单独请求 */
export async function embyExternalUrls(env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT type, tmdb_id, imdb_id, title FROM items WHERE id = ?1",
  ).bind(Number(id)).first<{ type: string; tmdb_id: string | null; imdb_id: string | null; title: string }>();
  if (!row) return json({ Items: [], TotalRecordCount: 0 });
  return json({
    Items: externalUrls(itemType(row.type), String(row.tmdb_id || ""), String(row.imdb_id || ""), row.title),
  });
}

/** /Items/{id}/RemoteImages：刮削客户端请求远程图片 */
export async function embyRemoteImages(env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT type FROM items WHERE id = ?1").bind(Number(id)).first<{ type: string }>();
  if (!row) return json({ Images: [] });
  return json({ Images: [] });
}

/**
 * 预告片代理：/Trailer/{id}/stream —— 仅预告片走 CF 代理流量（用户要求，正片仍 302 直连）。
 * trailer 可能是外部直链，也可能是我们自己的 /115/url/video?...（需内部解析出不自取的 CDN 地址）。
 */
export async function embyTrailerStream(request: Request, env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT id, trailer FROM items WHERE id = ?1")
    .bind(Number(id)).first<{ id: number; trailer: string | null }>();
  const raw = String(row?.trailer || "");
  if (!raw || !/^https?:\/\//i.test(raw)) return new Response("no trailer", { status: 404 });

  let target = raw;
  // 如果 trailer 指向我们自己的 115 播放接口，内部解析成真实 CDN 直链（不能 self-fetch Worker）
  if (/\/115\/url\/video/i.test(raw)) {
    try {
      const u = new URL(raw);
      const pc = u.searchParams.get("pickcode") || "";
      if (!pc) return new Response("no pickcode", { status: 400 });
      const token = await loadV115Token(env);
      if (!token) return new Response("115 not authorized", { status: 503 });
      const ua = request.headers.get("User-Agent") || "Mozilla/5.0 (compatible; rust-em-cf/1.0)";
      target = (await getDirectUrl(token, pc, ua)) || "";
      if (!target) return new Response("trailer resolve failed", { status: 502 });
    } catch { return new Response("trailer resolve failed", { status: 502 }); }
  }

  // 探测一跳：115 里的预告片文件本身可能是 .strm 文本（内容是真正的外部直链），
  // 若上游返回的是文本且内容是 http 链接，就跟随到真正的视频地址再代理。
  try {
    const probe = await fetch(target, {
      headers: { "User-Agent": request.headers.get("User-Agent") || "Mozilla/5.0", Range: "bytes=0-2047" },
      signal: AbortSignal.timeout(30000),
    });
    if (probe.ok) {
      // 不能靠 Content-Type：115 CDN 把 .strm 文本也返回成 application/octet-stream。
      // 直接读前 2KB 判内容：若整体是一行 http(s) 链接（strm 文本），就跟随到真正的视频地址。
      const head = (await probe.text()).replace(/^\uFEFF/, "").trim();
      const firstLine = head.split(/\r?\n/)[0].trim();
      // 内容很短（<2KB）且首行就是完整 URL，且不含二进制控制字符 → 判定为 strm 文本
      const hasBinary = /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(head);
      if (!hasBinary && head.length < 2048 && /^https?:\/\/\S+$/i.test(firstLine)) {
        if (firstLine !== target) target = firstLine;
      }
    }
  } catch { /* 探测失败就用原地址 */ }

  // 代理流量：转发 Range 与客户端 UA，把上游响应字节流直接返回
  const headers: Record<string, string> = {};
  for (const k of ["Range", "User-Agent", "Accept"]) {
    const v = request.headers.get(k);
    if (v) headers[k] = v;
  }
  // DMM 等外链 CDN 需要来源页 Referer，否则 403
  if (!headers["Referer"]) {
    try {
      const h = new URL(target).hostname;
      headers["Referer"] = h.includes("dmm") ? "https://www.dmm.co.jp/" : `${new URL(target).origin}/`;
    } catch { /* ignore */ }
  }
  try {
    const upstream = await fetch(target, { headers, signal: AbortSignal.timeout(30000) });
    const outHeaders = new Headers();
    for (const k of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag"]) {
      const v = upstream.headers.get(k);
      if (v) outHeaders.set(k, v);
    }
    outHeaders.set("X-Trailer-Proxy", raw.startsWith("https://re.icefire000.eu.org") ? "115-nested" : "external");
    outHeaders.set("X-Trailer-Target", target.slice(0, 100));
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  } catch (e) {
    return new Response("trailer proxy failed: " + String(e instanceof Error ? e.message : e).slice(0, 80), { status: 502 });
  }
}

/** /Items/{id}/LocalTrailers：Emby 客户端详情页的「预告片」入口会先问这个 */
export async function embyLocalTrailers(env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT id, title, trailer, runtime FROM items WHERE id = ?1")
    .bind(Number(id)).first<{ id: number; title: string; trailer: string | null; runtime: number }>();
  const url = String(row?.trailer || "");
  if (!url || !/^https?:\/\//i.test(url)) return json([]);
  return json([{
    Name: `${row?.title || "预告片"} - 预告片`,
    Id: `${row!.id}-trailer`,
    ServerId: "rust-em-server",
    Type: "Trailer",
    MediaType: "Video",
    IsFolder: false,
    RunTimeTicks: 0,
    MediaSources: [{
      Id: `${row!.id}-trailer`,
      Path: `/Trailer/${row!.id}/stream`,
      Protocol: "Http",
      Type: "Default",
      Container: "mp4",
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      SupportsTranscoding: false,
      IsRemote: true,
      MediaStreams: [],
    }],
    ImageTags: {}, BackdropImageTags: [], ProviderIds: {},
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
  }]);
}

export async function embyItemDetail(env: Env, id: string, token: string, origin: string, userId = 1, isAdmin = false, clientUa = ""): Promise<Response> {
  // 与 rust-em 一致：/Items/{person_xxx} 和 /Users/{uid}/Items/{person_xxx}
  // 也要能返回演员详情（客户端点演员会走这个路由，而不是 /Persons/...）
  let decodedId = id;
  try { decodedId = decodeURIComponent(id); } catch { /* 保留原值 */ }
  if (decodedId.startsWith("person_")) {
    return embyPerson(env, decodedId);
  }
  // 媒体库本身也是「条目」：客户端点库走 /Users/{uid}/Items/lib_4，
  // 之前这里不认 lib_ 前缀 -> 404 -> 客户端进库全报错
  if (decodedId.startsWith("lib_")) {
    const libId = Number(decodedId.slice(4));
    const lib = await env.DB.prepare("SELECT * FROM libraries WHERE id = ?1").bind(libId).first<LibraryRow>();
    if (!lib) return json({ error: "not found" }, 404);
    const libs = await allowedLibs(env, userId, isAdmin);
    if (libs !== null && !libs.includes(libId)) return json({ error: "not found" }, 404);
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS c FROM items WHERE library_id = ?1")
      .bind(libId).first<{ c: number }>();
    return json(viewDto(lib, Number(cnt?.c || 0), true));
  }
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return json({ error: "not found" }, 404);
  const libs = await allowedLibs(env, userId, isAdmin);
  if (libs !== null && !libs.includes(Number(row.library_id))) {
    return json({ error: "not found" }, 404);
  }
  const udMap = await loadUserData(env, [row.id], userId);
  const dto = itemDto(row, udMap.get(String(row.id)));
  const t = itemType(row.type);
  // Series/Season 补上子项统计，客户端用来显示季数/集数
  if (t === "Series") {
    const c = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM items WHERE series_id = ?1 AND type='Season') AS seasons, (SELECT COUNT(*) FROM items WHERE series_id = ?1 AND type='Episode') AS eps",
    ).bind(row.id).first<{ seasons: number; eps: number }>();
    dto.SeasonCount = c?.seasons ?? 0;
    dto.ChildCount = c?.seasons ?? 0;
    dto.RecursiveItemCount = c?.eps ?? 0;
    // 详情页也要给 UserData.UnplayedItemCount（标准 Emby 位置，客户端据此显示角标/继续观看）
    const un = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?2
        WHERE e.type='Episode' AND e.series_id = ?1 AND IFNULL(ud.play_count,0) = 0`,
    ).bind(row.id, userId).first<{ n: number }>();
    const u = (dto.UserData || {}) as Record<string, unknown>;
    u.UnplayedItemCount = Number(un?.n) || 0;
    u.Played = (Number(un?.n) || 0) === 0;
    dto.UserData = u;
    dto.UnplayedItemCount = Number(un?.n) || 0;
  } else if (t === "Season") {
    const c = await env.DB.prepare("SELECT COUNT(*) AS eps FROM items WHERE parent_id = ?1 AND type='Episode'")
      .bind(row.id).first<{ eps: number }>();
    dto.ChildCount = c?.eps ?? 0;
    dto.RecursiveItemCount = c?.eps ?? 0;
    const un = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?2
        WHERE e.type='Episode' AND e.parent_id = ?1 AND IFNULL(ud.play_count,0) = 0`,
    ).bind(row.id, userId).first<{ n: number }>();
    const u = (dto.UserData || {}) as Record<string, unknown>;
    u.UnplayedItemCount = Number(un?.n) || 0;
    u.Played = (Number(un?.n) || 0) === 0;
    dto.UserData = u;
    dto.UnplayedItemCount = Number(un?.n) || 0;
  }
  // 季/集没有自己的背景时继承所属剧集的 fanart。
  // 标准 Emby 里子项靠 ParentBackdropItemId + ParentBackdropImageTags 让客户端去取剧集背景，
  // 只塞自己的 BackdropImageTags 有些客户端（官方 App / Infuse）不认。
  if (t === "Season" || t === "Episode") {
    const sid = Number(row.series_id) || 0;
    if (sid) {
      const se = await env.DB.prepare(
        "SELECT fanart, logo_path, poster, genres, studios, mpaa, tmdb_id FROM items WHERE id = ?1",
      ).bind(sid).first<{
        fanart: string | null; logo_path: string | null; poster: string | null;
        genres: string | null; studios: string | null; mpaa: string | null;
        tmdb_id: string | null;
      }>();
      // 背景
      const seriesBackdrop = se?.fanart ? [`backdrop_${sid}_${shortHash(se.fanart)}`] : [];
      dto.ParentBackdropItemId = String(sid);
      dto.ParentBackdropImageTags = seriesBackdrop;
      const own = (dto.BackdropImageTags as string[]) || [];
      if (!own.length && seriesBackdrop.length) {
        dto.BackdropImageTags = [`backdrop_${row.id}_inherit`];
      }
      // 海报（标准 Emby：子项用 SeriesPrimaryImageTag 显示剧集海报）
      if (se?.poster) {
        const stag = `tag_${sid}_${shortHash(se.poster)}`;
        dto.SeriesPrimaryImageTag = stag;
        dto.ParentPrimaryImageItemId = String(sid);
        dto.ParentPrimaryImageTag = stag;
      }
      // logo（标准 Emby：子项靠 ParentLogoItemId / ParentLogoImageTag 显示剧集 logo）
      if (se?.logo_path) {
        const ltag = `logo_${sid}`;
        dto.ParentLogoItemId = String(sid);
        dto.ParentLogoImageTag = ltag;
        const tags = (dto.ImageTags || {}) as Record<string, string>;
        if (!tags.Logo) {
          tags.Logo = t === "Season" ? `logo_${row.id}_inherit` : ltag;
          dto.ImageTags = tags;
        }
      }
      // 类型 / 分级 / 片厂：单集自己没抓到时继承剧集
      const dtoGenres = (dto.Genres as string[]) || [];
      if (!dtoGenres.length && se?.genres) {
        const g = String(se.genres).split(" / ").map((x) => x.trim()).filter(Boolean);
        if (g.length) { dto.Genres = g; dto.GenreItems = g.map((n) => ({ Name: n })); }
      }
      if (!dto.OfficialRating && se?.mpaa) dto.OfficialRating = se.mpaa;
      // 单集的 TMDB 链接要指向剧集的 season/episode，不能落到 /movie/<id>
      if (t === "Episode" && se?.tmdb_id) {
        const urls = ((dto.ExternalUrls as Record<string, string>[]) || []).filter((u) => u.Name !== "TheMovieDb");
        const sn = Number(row.season_number) || 1;
        const en = Number(row.episode_number) || 0;
        urls.unshift({
          Name: "TheMovieDb",
          Url: en
            ? `https://www.themoviedb.org/tv/${se.tmdb_id}/season/${sn}/episode/${en}`
            : `https://www.themoviedb.org/tv/${se.tmdb_id}/season/${sn}`,
        });
        dto.ExternalUrls = urls;
      }
      const dtoStudios = (dto.Studios as unknown[]) || [];
      if (!dtoStudios.length && se?.studios) {
        try {
          const st = JSON.parse(String(se.studios));
          if (Array.isArray(st) && st.length) { dto.Studios = st; dto.Studio = String(st[0]?.Name || ""); }
        } catch { /* ignore */ }
      }
    }
  }
  // 详情也带完整 MediaSources：Hills 等客户端直接从详情取 DirectStreamUrl，不走 PlaybackInfo。
  // 分段视频必须展开成全部 N 个源，否则详情 1 个 / PlaybackInfo N 个，客户端会识别错。
  if (t === "Movie" || t === "Episode") {
    const sess = crypto.randomUUID();
    const pc = itemPartCount(row);
    dto.MediaSources = await Promise.all(
      Array.from({ length: pc }, (_, i) => fullMediaSource(row, env, clientUa, token, origin, sess, i)),
    );
    dto.MediaSourceCount = pc;
    dto.Container = containerFromUrl(row.strm_url);
  } else {
    dto.MediaSources = [];
    dto.MediaSourceCount = 0;
  }
  // 统一收尾：确保每条流都有 IsForced/IsExternal 等必需字段
  return json(finalizeDtoStreams(dto));
}

export async function embySeasons(env: Env, seriesId: string, userId = 1): Promise<Response> {
  const sid = Number(seriesId);
  const rows = await env.DB.prepare("SELECT * FROM items WHERE type = 'Season' AND parent_id = ?1 ORDER BY season_number")
    .bind(sid).all<ItemRow>();
  // 每季真实集数（客户端显示"共 N 集"）
  const counts = await env.DB.prepare(
    "SELECT parent_id, COUNT(*) AS n FROM items WHERE type = 'Episode' AND series_id = ?1 GROUP BY parent_id",
  ).bind(sid).all<{ parent_id: number; n: number }>();
  const countMap = new Map(counts.results.map((r) => [Number(r.parent_id), Number(r.n)]));
  // 剧集级信息（SeriesName 让客户端在季列表里也知道属于哪部剧）
  const seriesRow = await env.DB.prepare("SELECT title, series FROM items WHERE id = ?1").bind(sid)
    .first<{ title: string; series: string | null }>();
  const seriesName = seriesRow?.title || "";
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  // 每季未看集数（客户端季卡片角标读 UserData.UnplayedItemCount）
  const unplayed = await env.DB.prepare(
    `SELECT e.parent_id AS pid, COUNT(*) AS n FROM items e
       LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?2
      WHERE e.type = 'Episode' AND e.series_id = ?1 AND IFNULL(ud.play_count, 0) = 0
      GROUP BY e.parent_id`,
  ).bind(sid, userId).all<{ pid: number; n: number }>();
  const unMap = new Map(unplayed.results.map((r) => [Number(r.pid), Number(r.n)]));
  const items = rows.results.map((row) => {
    const dto = itemDto(row, udMap.get(String(row.id)));
    const n = countMap.get(row.id) ?? 0;
    const un = unMap.get(Number(row.id)) ?? 0;
    dto.ChildCount = n;
    dto.RecursiveItemCount = n;
    dto.UnplayedItemCount = un;
    const uds = (dto.UserData || {}) as Record<string, unknown>;
    uds.UnplayedItemCount = un;
    uds.Played = un === 0;
    dto.UserData = uds;
    dto.SeriesName = seriesName;
    dto.SeriesId = String(sid);
    return dto;
  });
  return json({ Items: items, TotalRecordCount: items.length });
}

export async function embyEpisodes(env: Env, seriesId: string, url: URL, userId = 1): Promise<Response> {
  const seasonId = url.searchParams.get("SeasonId");
  const sid = Number(seriesId);
  const bySeason = () => env.DB.prepare(
    "SELECT * FROM items WHERE type = 'Episode' AND parent_id = ?1 ORDER BY episode_number",
  ).bind(Number(seasonId)).all<ItemRow>();
  const bySeries = () => env.DB.prepare(
    "SELECT * FROM items WHERE type = 'Episode' AND series_id = ?1 ORDER BY season_number, episode_number",
  ).bind(sid).all<ItemRow>();
  let rows = await (seasonId ? bySeason() : bySeries());
  // LUX-915：季 id 失效（库重扫后客户端还留着旧选择器）时退回整剧，不要把页面清空
  if (seasonId && rows.results.length === 0) rows = await bySeries();
  const seriesRow = await env.DB.prepare("SELECT title FROM items WHERE id = ?1").bind(sid).first<{ title: string }>();
  const seriesName = seriesRow?.title || "";
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  const opts = { streams: wantsMediaStreams(url) };
  const all = rows.results.map((row) => {
    const dto = itemDto(row, udMap.get(String(row.id)), opts);
    dto.SeriesName = seriesName;
    dto.SeriesId = String(sid);
    return dto;
  });
  // 尊重 StartIndex / Limit（客户端会分页拉取），TotalRecordCount 仍给全量
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const limit = Math.min(500, Math.max(1, intParam(url, "Limit", all.length || 1)));
  return json({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
}

export async function embyImage(env: Env, rawId: string, type: string, index?: number, ctx?: ExecutionContext, size?: { w: number; h: number }, userId = 1, isAdmin = false): Promise<Response> {
  // pathname 是 URL 编码的，必须先解码，否则中文名会被二次编码导致 404
  let id = rawId;
  try { id = decodeURIComponent(rawId); } catch { /* 保留原值 */ }
  // 演员头像走的是 /Items/person_xxx/Images/Primary，必须在这里转交给演员处理逻辑，
  // 否则会当成普通条目查 items 表查不到，直接返回 1x1 PNG（之前一直是这个 bug）。
  if (id.startsWith("person_")) {
    return embyPersonImage(env, id, ctx, userId, isAdmin);
  }
  // 拼接封面：genre_xxx / tag_xxx / boxset_xxx / lib_N -> meta/covers/{id}.jpg
  // rust-em 封面 tag 格式为 <kind>_<name>_cover（如 genre_剧情_cover）；
  // 同时兼容旧格式（无 _cover 后缀）与我们的嵌套 scope 名。
  if (/^(genre|tag|boxset|lib)_/.test(id)) {
    const coverId = id.replace(/_cover$/i, "");
    const coverPath = `meta/covers/${coverId}.jpg`;
    let raw = null as Response | null;
    if (size && (size.w > 0 || size.h > 0)) raw = await thumbRaw(coverPath, env, ctx);
    if (!raw) raw = await githubRaw(coverPath, env, ctx);
    if (raw) {
      return new Response(raw.body, {
        headers: {
          "Content-Type": raw.headers.get("Content-Type") || "image/jpeg",
          "Cache-Control": "public, max-age=86400",
          "X-Img-Cache": raw.headers.get("X-Img-Cache") || "unknown",
        },
      });
    }
    return new Response(PNG, { headers: { "Content-Type": "image/png" } });
  }
  const row = await env.DB.prepare("SELECT poster, fanart, logo_path, thumb_path, banner_path, stills FROM items WHERE id = ?1")
    .bind(Number(id)).first<{
      poster: string | null; fanart: string | null; logo_path: string | null;
      thumb_path: string | null; banner_path: string | null; stills: string | null;
    }>();
  const t = type.toLowerCase();
  let stills: string[] = [];
  try { stills = row?.stills ? JSON.parse(row.stills) : []; } catch { /* ignore */ }
  const path = t.startsWith("backdrop") || t === "fanart"
    ? (stills.length && typeof index === "number" && stills[index] ? stills[index] : row?.fanart || stills[0] || null)
    : t === "logo" ? row?.logo_path
    : t === "thumb" ? row?.thumb_path || row?.poster
    : t === "banner" ? row?.banner_path
    : t === "screenshot" || t === "scene"
      ? (typeof index === "number" && stills[index] ? stills[index] : stills[0] || null)
    : row?.poster;
  // Season 没有自己的背景/logo 时，继承所属剧集的（标准 Emby 行为）
  if (!path && (t === "backdrop" || t === "fanart" || t === "logo" || t === "thumb") && row) {
    // 该条目的 series_id 需要单独查（上面只取了图片列）
    const sg = await env.DB.prepare("SELECT series_id, fanart, logo_path, thumb_path FROM items WHERE id = ?1")
      .bind(Number(id)).first<{ series_id: number | null; fanart: string | null; logo_path: string | null; thumb_path: string | null }>();
    const sid = Number(sg?.series_id) || 0;
    if (sid) {
      const se = await env.DB.prepare("SELECT fanart, logo_path, thumb_path FROM items WHERE id = ?1")
        .bind(sid).first<{ fanart: string | null; logo_path: string | null; thumb_path: string | null }>();
      if (se) {
        const inherit = (t === "backdrop" || t === "fanart") ? se.fanart
          : t === "logo" ? se.logo_path
          : se.thumb_path;
        if (inherit) {
          const raw = /^https?:\/\//i.test(inherit) ? await fetch(inherit) : await githubRaw(inherit, env, ctx);
          if (raw) {
            return new Response(raw.body, {
              headers: {
                "Content-Type": raw.headers.get("Content-Type") || "image/jpeg",
                "Cache-Control": "public, max-age=86400",
              },
            });
          }
        }
      }
    }
  }
  if (path) {
    try {
      if (/^https?:\/\//i.test(path)) {
        const response = await fetch(path);
        if (response.ok) {
          return new Response(response.body, {
            headers: { "Content-Type": response.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=3600" },
          });
        }
      } else {
        // 图片留在 GitHub 仓库，Worker 用 GH_TOKEN 从 raw 代理读取；
        // 要小图时先试预生成的缩略图（省流量）
        let response: Response | null = null;
        if (size && (size.w > 0 || size.h > 0)) response = await thumbRaw(path, env, ctx);
        if (!response) response = await githubRaw(path, env, ctx);
        if (response) {
          const type = response.headers.get("Content-Type") || (/\.png$/i.test(path) ? "image/png" : "image/jpeg");
          return new Response(response.body, {
            headers: {
              "Content-Type": type,
              "Cache-Control": "public, max-age=86400",
              "X-Img-Cache": response.headers.get("X-Img-Cache") || "unknown",
            },
          });
        }
      }
    } catch {
      // fall through to placeholder
    }
  }
  return new Response(PNG, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" } });
}

/** 挑默认音轨/字幕：优先 IsDefault，否则第一条 */
/** 按类型挑选默认流：音轨英文优先；字幕 中英双语 > 简体中文 > 繁体 > 英语 > 其它 */
function pickDefault(streams: Record<string, unknown>[], type: string): number {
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
function containerFromUrl(url?: string | null): string {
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

/** 补齐媒体流必填字段（严格客户端缺 IsDefault/IsForced/IsExternal 会解码失败） */
/** 语言代码 → 中文显示名（客户端中文界面用） */
const LANG_ZH: Record<string, string> = {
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
const LANG_EN: Record<string, string> = {
  eng: "English", en: "English", ger: "German", deu: "German", de: "German",
  jpn: "Japanese", ja: "Japanese", chi: "Chinese", zho: "Chinese", zh: "Chinese",
  kor: "Korean", ko: "Korean", fre: "French", fra: "French", fr: "French",
  spa: "Spanish", es: "Spanish", ita: "Italian", it: "Italian", rus: "Russian", ru: "Russian",
  por: "Portuguese", pt: "Portuguese", tha: "Thai", th: "Thai", vie: "Vietnamese", vi: "Vietnamese",
  hin: "Hindi", ara: "Arabic", tur: "Turkish", dut: "Dutch", nld: "Dutch", swe: "Swedish",
  pol: "Polish", cze: "Czech", hun: "Hungarian", gre: "Greek", heb: "Hebrew", ind: "Indonesian",
};


/** 3840x2160 → "16:9"；除不尽就退化成 "2.39:1" */
function aspectRatioStr(w: number, h: number): string {
  if (!w || !h) return "";
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const d = gcd(w, h);
  const rw = w / d, rh = h / d;
  if (rw <= 40 && rh <= 40) return `${rw}:${rh}`;
  return `${(w / h).toFixed(2)}:1`;
}

/** Emby 的音轨标题用中文声道名：stereo → 立体声 */
function channelLayoutZh(layout: string, channels: number): string {
  const l = layout.toLowerCase().replace(/\s+/g, "");
  if (l === "stereo") return "立体声";
  if (l === "mono") return "单声道";
  if (l === "quad") return "4.0";
  if (l.startsWith("5.1")) return "5.1";
  if (l.startsWith("7.1")) return "7.1";
  if (l) return layout;
  if (channels === 1) return "单声道";
  if (channels === 2) return "立体声";
  if (channels > 2) return `${channels}声道`;
  return "";
}

/** "25/1" / 25 / "23.976" → 数值帧率 */
function parseFrameRate(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const str = String(v ?? "").trim();
  if (!str) return 0;
  const m = str.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (m) {
    const den = Number(m[2]);
    return den ? Number(m[1]) / den : 0;
  }
  const n = Number(str);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 对已有的流数组补齐必需字段（IsForced/IsExternal 等）。
 * Yamby 等 kotlinx.serialization 客户端缺字段会直接抛 SerializationException，
 * 所以任何出口都要过一遍这里，不能只依赖 normalizeStreams。
 */
function fillStreamDefaults(arr: unknown, estBitrate: number, runTimeTicks = 0): Record<string, unknown>[] {
  if (!Array.isArray(arr) || !arr.length) return [];
  return normalizeStreams(JSON.stringify(arr), estBitrate, runTimeTicks);
}

/** 把一个 DTO 里所有 MediaSources[].MediaStreams 补齐字段 */
function finalizeDtoStreams(dto: Record<string, unknown>, estBitrate = 0, ticks = 0): Record<string, unknown> {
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

function normalizeStreams(raw: string | null | undefined, estBitrate: number, runTimeTicks = 0): Record<string, unknown>[] {
  let arr: any[] = [];
  try { const p = raw ? JSON.parse(raw) : []; if (Array.isArray(p)) arr = p; } catch { /* ignore */ }
  // 没有 mediainfo 就返回空数组，不伪造编码/分辨率（否则客户端会显示不存在的 "1080p H264"）
  if (!arr.length) return [];
  return arr.map((s, i) => {
    const o: Record<string, unknown> = { ...s };
    // 键名迁移（rust-em 同款）：老字段名 → 标准字段名
    for (const [oldK, newK] of [
      ["Default", "IsDefault"], ["Forced", "IsForced"], ["External", "IsExternal"],
      ["CodecType", "Type"], ["codec_type", "Type"],
    ] as const) {
      if (o[newK] === undefined && o[oldK] !== undefined) { o[newK] = o[oldK]; delete o[oldK]; }
    }
    // Type 归一到标准大小写
    const typeMap: Record<string, string> = {
      video: "Video", audio: "Audio", subtitle: "Subtitle", attachment: "Attachment", data: "Data",
    };
    if (typeof o.Type === "string") o.Type = typeMap[o.Type.toLowerCase()] || o.Type;
    if (typeof o.Index !== "number") o.Index = i;
    if (typeof o.IsDefault !== "boolean") o.IsDefault = o.Type === "Video";
    if (typeof o.IsForced !== "boolean") o.IsForced = false;
    if (typeof o.IsExternal !== "boolean") o.IsExternal = false;
    if (typeof o.SupportsExternalStream !== "boolean") o.SupportsExternalStream = o.Type === "Subtitle";
    if (typeof o.IsTextSubtitleStream !== "boolean") o.IsTextSubtitleStream = o.Type === "Subtitle";
    if (typeof o.IsHDR !== "boolean") o.IsHDR = false;
    if (!o.Protocol) o.Protocol = "File";
    if (typeof o.BitRate !== "number") o.BitRate = Number(o.BitRate) || 0;
    if (typeof o.RunTimeTicks !== "number" || !o.RunTimeTicks) o.RunTimeTicks = runTimeTicks || 0;
    if (typeof o.StartTimeTicks !== "number") o.StartTimeTicks = 0;
    if (!o.TimeBase) o.TimeBase = "1/1000";
    // 按类型补必填字段（rust-em 同款）+ 中文 DisplayLanguage
    const lang = String(o.Language || "").toLowerCase();
    const zh = LANG_ZH[lang];
    if (lang && zh) o.DisplayLanguage = zh;
    if (o.Type === "Video") {
      for (const k of ["Width","Height","BitDepth","Level","RefFrames"]) if (typeof o[k] !== "number") o[k] = 0;
      for (const k of ["AverageFrameRate","RealFrameRate"]) if (typeof o[k] !== "number") o[k] = 0;
      for (const k of ["PixelFormat","Profile","ColorSpace","ColorTransfer","ColorPrimaries","ColorRange","AspectRatio"]) if (!o[k]) o[k] = "";
      if (!o.VideoRange) o.VideoRange = "SDR";
      if (!o.VideoRangeType) o.VideoRangeType = "SDR";
      if (typeof o.IsInterlaced !== "boolean") o.IsInterlaced = false;
      if (!o.CodecTag) o.CodecTag = "";
      // 源里常见 AvgFrameRate="25/1"，之前一直留 0，客户端媒体信息里帧率是空的
      if (!Number(o.RealFrameRate)) o.RealFrameRate = parseFrameRate(o.RealFrameRate) || parseFrameRate(o.AvgFrameRate);
      if (!Number(o.AverageFrameRate)) o.AverageFrameRate = Number(o.RealFrameRate) || parseFrameRate(o.AvgFrameRate);
      if (!o.AspectRatio) o.AspectRatio = aspectRatioStr(Number(o.Width) || 0, Number(o.Height) || 0);
    } else if (o.Type === "Audio") {
      if (!o.Language) o.Language = "";
      if (!o.DisplayLanguage) o.DisplayLanguage = "";
      for (const k of ["Channels","SampleRate"]) if (typeof o[k] !== "number") o[k] = 0;
      if (!o.ChannelLayout) o.ChannelLayout = "";
    } else if (o.Type === "Subtitle") {
      if (!o.Language) o.Language = "";
      if (!o.DisplayLanguage) o.DisplayLanguage = "";
      // 去掉 SDH 标记：部分客户端会无条件优先选 SDH 字幕，导致中文默认失效
      if (typeof o.Title === "string" && /sdh/i.test(o.Title)) o.Title = "";
      o.IsTextSubtitleStream = true;
      o.SupportsExternalStream = true;
    }
    // DisplayTitle：源里的 Title 常是英文（"English EAC3 5.1"），中文界面要翻译语言部分。
    // 用 DisplayLanguage（已中文化）替换 Title 开头的英文语言名。
    const codec = String(o.Codec || "").toUpperCase();
    if (o.Type === "Video") {
      if (!o.DisplayTitle) {
        const h = Number(o.Height) || 0;
        const res = h >= 2160 ? "4K" : h >= 1080 ? "1080p" : h > 0 ? "720p" : "";
        o.DisplayTitle = `${res} ${codec}`.trim();
      }
    } else {
      // 源的 DisplayTitle 经常只有编码名（40 个字幕全是 "SUBRIP"，无法区分），
      // 必须用 Language + Title 重建，客户端才分得清每条语言/版本。
      const dl = String(o.DisplayLanguage || "");
      const srcTitle = String(o.Title || "");
      const code = String(o.Codec || "").toUpperCase();
      const parts: string[] = [];
      if (dl && dl !== "未知") parts.push(dl);
      // 注意：某些客户端（Yamby 等）会把 Title 含 "SDH" 的字幕当成默认字幕，
      // 即使 IsDefault=false 也会优先选它。把 SDH 标记去掉，避免覆盖我们的中文默认。
      let safeTitle = srcTitle;
      if (/^sdh$/i.test(safeTitle) || /^dub\s*\|\s*stripped_sdh$/i.test(safeTitle)) safeTitle = "";
      // Title 里常带英文语言名（"German EAC3 5.1"），中文界面再拼「德语」就重复了，去掉前缀
      if (safeTitle && dl && dl !== "未知") {
        const en = LANG_EN[lang];
        if (en) safeTitle = safeTitle.replace(new RegExp(`^${en}[\\s:_-]*`, "i"), "").trim();
      }
      // Title 里有有效描述（Simplified/Traditional/Brazilian/HiFi无损声...）就保留
      if (safeTitle && !/^(eng|chi|jpn|und|subrip)$/i.test(safeTitle)) parts.push(safeTitle);
      parts.push(code);
      // 音轨补声道和码率，否则界面上只有个 "AAC"，看不出立体声还是 5.1
      if (o.Type === "Audio") {
        const cl = channelLayoutZh(String(o.ChannelLayout || ""), Number(o.Channels) || 0);
        const br = Number(o.BitRate) || 0;
        // 源 Title 已经写明声道（如 "EAC3 5.1"）时不再重复
        if (cl && !/5\.1|7\.1|立体声|单声道/.test(safeTitle)) parts.push(cl);
        if (br > 0) parts.push(`${Math.round(br / 1000)}kbps`);
      }
      o.DisplayTitle = [...new Set(parts)].join(" ").trim() || codec;
    }
    return o;
  });
}

/** 构造完整的 Emby MediaSource（详情和 PlaybackInfo 共用；Hills 等客户端直接从详情取 DirectStreamUrl 播放） */
/** 播放直链缓存 key：不含 UA（UA 只影响后端解析请求，不该让不同客户端各缓存一份） */
function playCacheKey(userId: number, id: string, part: number, ua = ""): Request {
  // 必须带 UA：115 直链签名绑定 UA，不同 UA 不能共用缓存
  return new Request(`https://play-cache.internal/v3/u${userId}/${encodeURIComponent(id)}/${part}/${shortHash(ua.slice(0, 48))}`);
}

/**
 * 后台预解析直链：在详情/PlaybackInfo 返回时调用，用户点播放时缓存已就绪。
 * 用 ctx.waitUntil 异步执行，不阻塞当前响应。
 */
export function prefetchPlayback(
  row: ItemRow,
  env: Env,
  ctx: ExecutionContext | undefined,
  userId: number,
  partIdx = 0,
  clientUa = "",
): void {
  if (!ctx) return;
  try {
    const key = playCacheKey(userId, String(row.id), partIdx, clientUa);
    const ua = PLAY_RESOLVE_UA;
    (async () => {
      const cache = (caches as unknown as { default: Cache }).default;
      if (await cache.match(key)) return;   // 已有缓存就不重复解析
      let url = partIdx > 0 && row.parts
        ? (() => { try { const a = JSON.parse(row.parts); return Array.isArray(a) ? a[partIdx] : ""; } catch { return ""; } })()
        : "";
      if (!url) url = String(row.strm_url || "").replace(/&amp;/g, "&");
      if (!url) return;
      if (isOpenlistDirectUrl(url, env)) {
        const resolved = await resolveOpenList(env, url, ua);
        if (resolved) {
          const ttl = Math.max(60, Math.min(signatureTtl(resolved, PLAY_CACHE_DEFAULT_TTL), PLAY_CACHE_MAX_TTL));
          await cache.put(key, new Response(resolved, {
            headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${ttl}` },
          }));
        }
      }
    })().catch(() => {});
    ctx.waitUntil(Promise.resolve());
  } catch { /* ignore */ }
}

/** 并行跑多个来源，取第一个非空结果（谁快用谁） */
function firstNonEmpty(tasks: Promise<string>[]): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    let left = tasks.length;
    const finish = (v: string) => { if (!done) { done = true; resolve(v); } };
    if (!left) { finish(""); return; }
    for (const t of tasks) {
      t.then((v) => {
        if (done) return;
        if (v) { finish(v); return; }
        if (--left === 0) finish("");
      }).catch(() => { if (!done && --left === 0) finish(""); });
    }
  });
}

/** 直链内存缓存（isolate 内），避免每次 PlaybackInfo 都重新解析 5 秒 */
const directLinkCache = new Map<string, { url: string; exp: number }>();

/**
 * 解析出「客户端可以直接播的网盘 CDN 直链」。
 * 用户要求：客户端播放永远走 CDN 直链，不经过我们中转。
 * 115 直链签名绑定 UA，所以必须用客户端自己的 UA 生成。
 */
async function resolveClientDirectLink(env: Env, row: ItemRow, clientUa: string, overrideSrc = ""): Promise<string> {
  const src = overrideSrc || String(row.strm_url || "");
  if (!src) return "";
  try {
    if (/\/115\/url\/video/i.test(src)) {
      let pc = row.pick_code || "";
      if (!pc) { try { pc = new URL(src).searchParams.get("pickcode") || ""; } catch { /* ignore */ } }
      if (!pc) return "";
      // 多账号：优先用 strm URL 里的 acct 参数（同步时写入），
      // 老数据没有该参数时退回按 strm 路径前缀推断
      let acct = "default";
      try { acct = new URL(src).searchParams.get("acct") || accountFromPath(row.strm_path, "115") || "default"; }
      catch { acct = accountFromPath(row.strm_path, "115") || "default"; }
      const token = await loadV115Token(env, acct);
      if (!token) return "";
      const ua = clientUa || "QMediaSync-GoClient/1.0";
      const ck = `${pc}:${shortHash(ua.slice(0, 48))}`;
      const now = Date.now();
      const hitCached = directLinkCache.get(ck);
      if (hitCached && hitCached.exp > now) return hitCached.url;
      // 只用直连解析（中转生成的直链签名绑定中转侧 IP，客户端多半用不了）
      const link = await getDirectUrl(token, pc, ua).catch(() => "") || "";
      if (link) {
        const ttl = Math.max(60, Math.min(v115Ttl(link) - 60, 300));  // 最多缓存 5 分钟
        directLinkCache.set(ck, { url: link, exp: now + ttl * 1000 });
        if (directLinkCache.size > 500) {
          for (const [k, v] of directLinkCache) if (v.exp <= now) directLinkCache.delete(k);
        }
      }
      return link;
    }
    if (isOpenlistDirectUrl(src, env)) {
      const ck = `al:${shortHash(src)}:${shortHash(clientUa.slice(0, 48))}`;
      const now = Date.now();
      const hit = directLinkCache.get(ck);
      if (hit && hit.exp > now) return hit.url;
      // 统一走网盘驱动（OpenList 多实例可配）
      const d = await resolveOpenList(env, src, clientUa);
      if (d) {
        const ttl = Math.max(60, Math.min(signatureTtl(d, PLAY_CACHE_DEFAULT_TTL) - 60, 300));
        directLinkCache.set(ck, { url: d, exp: now + ttl * 1000 });
        return d;
      }
    }
    // 移动云盘 139：strm 里的路径。新结构 strm/139/<账号>/<同步目录>/...，
    // 去掉前缀后只保留同步目录部分（驱动层+账号层不作为网盘路径）。
    {
      const m = /yun\.139\.com|139cloud/i.test(src)
        || (row.strm_path && /^strm\/139\//i.test(row.strm_path))
        || (row.strm_path && /^strm\/移动\//i.test(row.strm_path)); // 兼容旧路径
      if (m) {
        let p = "";
        try { p = decodeURIComponent(new URL(src).pathname.replace(/^\/d?\/?/, "")); } catch { p = ""; }
        if (!p && row.strm_path) {
          p = String(row.strm_path)
            .replace(/^strm\/(?:139\/[^/]+\/|移动\/|139\/)/i, "") // 去 驱动/账号 或旧 移动 前缀
            .replace(/\.strm$/i, "");
        }
        const ck = `139:${shortHash(p)}:${shortHash(clientUa.slice(0, 48))}`;
        const hit = directLinkCache.get(ck);
        if (hit && hit.exp > Date.now()) return hit.url;
        let acct139 = "default";
        try { acct139 = new URL(src).searchParams.get("acct") || accountFromPath(row.strm_path, "139") || "default"; }
        catch { acct139 = accountFromPath(row.strm_path, "139") || "default"; }
        const d = await resolve139(env, p, clientUa, acct139);
        if (d) {
          // 139 直链只有 5 分钟，缓存 4 分钟
          directLinkCache.set(ck, { url: d, exp: Date.now() + 240 * 1000 });
          return d;
        }
      }
    }
  } catch { /* 解析失败就回落到自己的 stream 地址 */ }
  return "";
}

async function fullMediaSource(row: ItemRow, env: Env, clientUa: string, token: string, origin: string, playSessionId: string, partIdx = 0): Promise<Record<string, unknown>> {
  const runTimeTicks = Math.max(0, row.runtime) * 10_000_000;
  const size = row.size || 0;
  const estBitrate = size > 0 && runTimeTicks > 0 ? Math.floor((size * 8) / (runTimeTicks / 10_000_000)) : 0;
  // 分片：parts[partIdx] 是这一段的 strm 相对路径，需要读它对应 URL（否则每段都指向第一段）
  let partStrmPath = "";
  let partsList: string[] = [];
  try {
    const arr = row.parts ? JSON.parse(String(row.parts)) : [];
    if (Array.isArray(arr)) partsList = arr.map(String);
  } catch { /* ignore */ }
  if (partIdx > 0 && partsList[partIdx]) partStrmPath = String(partsList[partIdx]);
  // 多分片时每个版本的名称要能区分（否则客户端里几个版本都显示同一个标题）
  const partLabel = (() => {
    if (partsList.length < 2) return "";
    const p = partsList[partIdx] || "";
    const stem = p.split("/").pop()?.replace(/\.strm$/i, "") || "";
    return stem || `第${partIdx + 1}段`;
  })();
  const msId = partIdx > 0 ? `${row.id}_cd${partIdx}` : String(row.id);
  const streamUrl = new URL(
    `/emby/Videos/${row.id}/stream?MediaSourceId=${msId}&PlaySessionId=${playSessionId}&api_key=${encodeURIComponent(token)}`,
    origin,
  ).toString();
  // 优先用数据库里 mediainfo 生成的真实媒体流（对齐 rust-em：只补缺失字段，不覆盖）
  // 客户端播放地址：优先直接用网盘 CDN 直链（用户要求，不经中转）。
  // 解析可能要调 115/AList，给 4 秒预算；超时就用我们自己的 stream 地址（它只做 302，不转发流量）。
  // 分片的源 URL：从 .strm 文件内容读（parts 里存的是 strm 路径）；读不到就退回条目自身的 strm_url
  let partUrl = "";
  if (partStrmPath) {
    try {
      const raw = await githubRaw(partStrmPath, env);
      if (raw) {
        const txt = await raw.text();
        partUrl = txt.split(/\r?\n/).map((x) => x.trim()).find((x) => /^https?:\/\//i.test(x)) || "";
      }
    } catch { /* ignore */ }
  }
  const directLink = await Promise.race([
    resolveClientDirectLink(env, row, clientUa, partUrl),
    new Promise<string>((r) => setTimeout(() => r(""), 10000)),
  ]).catch(() => "");
  // 没有 mediainfo 就是空数组，不编造编码/分辨率等假数据
  const mediaStreams = normalizeStreams(row.media_streams, estBitrate, runTimeTicks);
  // LUX-879：字幕流的投递方式。客户端靠这几个键决定「内嵌走流内、外挂走 DeliveryUrl」
  for (const st of mediaStreams as Record<string, unknown>[]) {
    if (String(st.Type) !== "Subtitle") continue;
    const ext = st.IsExternal === true;
    st.DeliveryMethod = ext ? "External" : "Embed";
    st.SubtitleLocationType = ext ? "ExternalFile" : "InternalStream";
    st.IsExternalUrl = false;
    if (ext && st.DeliveryUrl == null) {
      st.DeliveryUrl = `/Videos/${row.id}/${msId}/Subtitles/${st.Index}/Stream`;
    }
  }
  // 关键：客户端（尤其 Yamby/爆米花）常忽略 DefaultSubtitleStreamIndex，
  // 而是按每个流的 IsDefault 决定默认音轨/字幕。把我们选中的默认流打上 IsDefault=true，
  // 否则源数据里全是 false 时客户端会选第一条字幕（英语 SDH）。
  const defAudio = pickDefault(mediaStreams, "Audio");
  let defSub = pickDefault(mediaStreams, "Subtitle");
  // 部分客户端（Yamby/爆米花）忽略 DefaultSubtitleStreamIndex 和 IsDefault，
  // 只取"字幕列表第一条"。把默认字幕（中文）移到字幕组最前，并把 IsDefault / 索引同步过去。
  const subStreams = mediaStreams.filter((s) => s.Type === "Subtitle").sort((a, b) => Number(a.Index) - Number(b.Index));
  const chosenSub = subStreams.find((s) => s.Index === defSub);
  if (chosenSub && subStreams.length > 1 && subStreams[0] !== chosenSub) {
    const first = subStreams[0];
    const tmp = first.Index;
    first.Index = chosenSub.Index;
    chosenSub.Index = tmp;
    defSub = Number(chosenSub.Index);   // 交换后默认字幕的 Index 变了
  }
  for (const st of mediaStreams) {
    if (st.Type === "Audio") st.IsDefault = st.Index === defAudio;
    else if (st.Type === "Subtitle") st.IsDefault = st.Index === defSub;
  }
  // rust-em：MediaSource.Path = strm 里的网盘直链（媒体信息页显示），
  // DirectStreamUrl 才是实际播放地址。之前两者都填 API 地址，导致媒体信息看不到源链接。
  let sourcePath = (partUrl || String(row.strm_url || "")).replace(/&amp;/g, "&") || streamUrl;
  // strm 里的路径是 URL 编码的（%E7%A7%BB%E5%8A%A8...），客户端媒体信息页看不懂。
  // 只做字符串替换解码，用于【显示】；不经过 URL.toString()（它会把中文再编码回去）。
  // DirectStreamUrl 用的是独立的 streamUrl，完全不受这里影响。
  try {
    sourcePath = sourcePath.replace(/^(https?:\/\/[^/]+)(\/[^?#]*)/, (_m, origin, p) =>
      origin + decodeURIComponent(p));
  } catch { /* 解码失败就保持原样 */ }
  return {
    Id: msId,
    ItemId: String(row.id),
    PlaySessionId: playSessionId,
    Path: sourcePath,
    DirectStreamUrl: directLink || streamUrl,
    Protocol: "Http",
    Container: containerFromUrl(row.strm_url),
    Name: partLabel || row.title,
    Type: "Default",
    VideoType: "VideoFile",
    IsRemote: true,
    RunTimeTicks: runTimeTicks,
    // < 1KB 的都是 .strm 文件本身的大小，不是媒体大小，按未知处理
    Size: size >= 1024 ? size : 0,
    Bitrate: estBitrate,
    DefaultAudioStreamIndex: pickDefault(mediaStreams, "Audio"),
    DefaultSubtitleStreamIndex: defSub,
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsProbing: true,
    SupportsTranscoding: false,
    SupportsExternalStream: false,
    IsInfiniteStream: false,
    AddApiKeyToDirectStreamUrl: false,
    ProbeEngine: "cf-native",
    RequiresOpening: false,
    RequiresClosing: false,
    RequiresLooping: false,
    ReadAtNativeFramerate: false,
    IgnoreDts: false,
    IgnoreIndex: false,
    GenPtsInput: false,
    // Formats 必须是数组：强类型客户端（Gson）声明为 List<String>，
    // 传字符串会抛 "Expected BEGIN_ARRAY but was STRING"。去重后保留数组形态。
    Formats: [...new Set(
      [String(mediaStreams.find((x) => x.Type === "Video")?.Codec || ""), containerFromUrl(row.strm_url)]
        .filter(Boolean).map((x) => String(x)),
    )],
    MediaStreams: mediaStreams,
  };
}

export async function embyPlaybackInfo(env: Env, id: string, token: string, origin: string, userId = 1, isAdmin = false, ctx?: ExecutionContext, clientUa = ""): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return json({ error: "not found" }, 404);
  {
    const libs = await allowedLibs(env, userId, isAdmin);
    if (libs !== null && !libs.includes(Number(row.library_id))) {
      return json({ error: "not found" }, 404);
    }
  }
  const playSessionId = crypto.randomUUID();
  // 多分片：每个 part 一个 MediaSource（MediaSourceId 带 _cdN，stream 按后缀取分片）
  let partCount = 1;
  try {
    const p = row.parts ? JSON.parse(row.parts) : [];
    if (Array.isArray(p) && p.length > 1) partCount = p.length;
  } catch { /* ignore */ }
  const sources = await Promise.all(Array.from({ length: partCount }, (_, i) => fullMediaSource(row, env, clientUa, token, origin, playSessionId, i)));
  // 后台预解析直链写入缓存：客户端收到 PlaybackInfo 后紧接着请求 stream，此时缓存多半已就绪。
  for (let i = 0; i < partCount; i++) prefetchPlayback(row, env, ctx, userId, i, clientUa);
  return json({ MediaSources: sources, PlaySessionId: playSessionId });
}

async function resolvePlaybackUrl(url: string, userAgent: string, referer?: string | null): Promise<string | null> {
  if (!/^https?:\/\//i.test(url)) return url;
  const headers: Record<string, string> = {
    "User-Agent": userAgent,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,video/*;q=0.8,*/*;q=0.7",
  };
  headers.Referer = referer || url;
  const response = await fetch(url, {
    redirect: "manual",
    headers,
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("Location");
    return location ? new URL(location, url).toString() : null;
  }
  if (response.status === 200) {
    const contentType = response.headers.get("Content-Type") || "";
    if (!contentType.includes("text/html")) return url;
  }
  const body = await response.text();
  const href = body.match(/href="([^"]+)"/i);
  if (href) {
    try {
      return new URL(href[1].replace(/&amp;/g, "&"), url).toString();
    } catch {
      return null;
    }
  }
  const trimmed = body.trim().replace(/&amp;/g, "&");
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/** 下载：直接 302 到 strm 里的原始直链（对齐 rust-em emby_download） */
export async function embyDownload(request: Request, env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return new Response("not found", { status: 404 });
  let url = (row.strm_url || "").replace(/&amp;/g, "&");
  if (!url && row.strm_path && /^public\/media\//i.test(row.strm_path)) {
    try {
      const raw = await githubRaw(row.strm_path, env);
      if (raw) {
        const text = await raw.text();
        url = text.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s)) || "";
      }
    } catch { /* ignore */ }
  }
  if (!url) return new Response("no url", { status: 404 });
  return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store" } });
}

/** 判断是否为 openlist 的 /d/ 播放链接 */
function isOpenlistDirectUrl(url: string, _env: Env): boolean {
  try {
    const u = new URL(url);
    return u.pathname.startsWith("/d/");
  } catch { return false; }
}

/**
 * 把 openlist 的 /d/ 链接换成可公开访问的签名直链。
 * /d/ 不带认证会 500；/api/fs/get 返回的 raw_url 会 302 到 CDN 签名直链，
 * 该直链自带签名、客户端无需 openlist 登录即可播放。
 */
/** 解析网盘直链时使用的固定 UA（不用客户端 UA，避免被 AList/CDN 拒绝） */
const PLAY_RESOLVE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36";

/** 播放直链缓存默认时长（秒）。115 等无标准过期字段的网盘用这个值：10 分钟 */
const PLAY_CACHE_DEFAULT_TTL = 600;
/** 缓存时长上限，防止个别网盘给出超长有效期 */
const PLAY_CACHE_MAX_TTL = 2700;   // 45 分钟（用户要求；115 签名有效期 120 分钟，下发时至少还剩 75 分钟）

/**
 * 从签名直链里推断剩余有效期（秒）。
 * - S3/EOS 风格：X-Amz-Date=20261127T083000Z & X-Amz-Expires=900
 * - 其他：返回 fallback（conservative）
 */
function signatureTtl(url: string, fallback: number): number {
  try {
    const u = new URL(url);
    const exp = Number(u.searchParams.get("X-Amz-Expires") || 0);
    const dateStr = u.searchParams.get("X-Amz-Date") || "";
    if (exp > 0 && dateStr) {
      const m = dateStr.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
      if (m) {
        const signedAt = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;
        const left = signedAt + exp - nowSec();
        if (left > 0) return left;
      }
    }
    // 115 等其他网盘：URL 里没有标准过期字段，用保守值
    return fallback;
  } catch {
    return fallback;
  }
}

/**
 * 通用边缘缓存：只用于幂等的只读 GET 接口。
 * key 带 userId，避免 A 用户看到 B 的播放状态/权限范围。
 * CF 免费版没有 KV，caches.default 是唯一的选择，但它就在边缘，命中约 1ms。
 */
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

export async function embyStream(request: Request, env: Env, id: string, ctx?: ExecutionContext, userId = 1, isAdmin = false): Promise<Response> {
  const url0 = new URL(request.url);
  const msid0 = url0.searchParams.get("MediaSourceId") || "";
  const cd0 = msid0.match(/_cd(\d+)$/);
  const part0 = cd0 ? Number(cd0[1]) : 0;
  const ua0 = request.headers.get("User-Agent") || "";
  const cache = (caches as unknown as { default: Cache }).default;
  // 缓存 key 带 userId：命中即返回，完全跳过 D1（省一次 ~250ms 往返）。
  // 代价：撤销某个用户的库授权后，其已缓存的直链最多还能用 TTL 时长（≤30 分钟）。
  const playKey = playCacheKey(userId, id, part0, request.headers.get("User-Agent") || "");
  try {
    const hit = await cache.match(playKey);
    if (hit) {
      const cachedUrl = await hit.text();
      if (cachedUrl) {
        return new Response(null, {
          status: 302,
          headers: { Location: cachedUrl, "Cache-Control": "private, max-age=60", "X-Play-Cache": "hit" },
        });
      }
    }
  } catch { /* 缓存不可用时继续走正常流程 */ }

  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (row) {
    const libs = await allowedLibs(env, userId, isAdmin);
    if (libs !== null && !libs.includes(Number(row.library_id))) {
      return new Response("forbidden", { status: 403 });
    }
  }
  // 分片索引：MediaSourceId 形如 {id}_cd2
  const msid = new URL(request.url).searchParams.get("MediaSourceId") || "";
  const cdMatch = msid.match(/_cd(\d+)$/);
  const partIdx = cdMatch ? Number(cdMatch[1]) : 0;
  if (!row) return new Response("not found", { status: 404 });
  let url = "";
  try {
    const partsArr = row.parts ? JSON.parse(row.parts) : [];
    if (Array.isArray(partsArr) && partsArr.length > 1 && partIdx > 0 && partsArr[partIdx]) {
      const rawStrm = await githubRaw(partsArr[partIdx], env);
      if (rawStrm) {
        const txt = await rawStrm.text();
        url = txt.split(/\r?\n/).map((x) => x.trim()).find((x) => /^https?:\/\//i.test(x)) || "";
      }
    }
  } catch { /* ignore */ }
  if (!url) url = (row.strm_url || "").replace(/&amp;/g, "&");
  if (!url && row.strm_path && /^public\/media\//i.test(row.strm_path)) {
    // 兜底：D1 没存到直链时，从 GitHub raw 读取仓库里的 .strm 文本
    try {
      const raw = await githubRaw(row.strm_path, env);
      if (raw) {
        const content = await raw.text();
        url = content.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s)) || "";
      }
    } catch { /* ignore */ }
  }
  if (!url) return new Response("no url", { status: 404 });

  // openlist /d/ 链接：一律解析成【网盘真实直链】再 302 给客户端，并缓存签名地址
  if (isOpenlistDirectUrl(url, env)) {
    const ua = ua0;
    // 未命中（上面已查过边缘缓存）：当场解析成真实直链（走网盘驱动）
    const resolved = await resolveOpenList(env, url, ua);
    if (resolved) {
      // 缓存时长取「签名有效期 - 60 秒」，并封顶 MAX_TTL，避免缓存过期链接
      const ttl = Math.max(60, Math.min(signatureTtl(resolved, PLAY_CACHE_DEFAULT_TTL), PLAY_CACHE_MAX_TTL));
      try {
        const put = cache.put(
          playKey,
          new Response(resolved, {
            headers: { "Content-Type": "text/plain", "Cache-Control": `public, max-age=${ttl}` },
          }),
        );
        if (ctx) ctx.waitUntil(put.catch(() => {}));
        else await put.catch(() => {});
      } catch { /* ignore */ }
      return new Response(null, {
        status: 302,
        headers: { Location: resolved, "Cache-Control": "private, max-age=60", "X-Play-Cache": "miss" },
      });
    }

    // 3) 解析失败：直接报错（不再回退 openlist /d/，避免客户端拿到需要二次签名的链接）
    return new Response("playback url resolve failed", { status: 502 });
  }


  // ⚠️ 139 必须排在 115 之前：/115/url/video139 也含子串 "/115/url/video"，
  // 顺序反了会把移动云盘的条目丢进 115 解析分支
  // （症状：115 pickcode missing / 115 resolve failed，客户端一播就失败）
  if (/\/115\/url\/video139/i.test(url)) {
    // 复用已投产的 139 解析（自带 fileId+UA 维度的边缘缓存，只 302 到真实 CDN）
    return await embyVideo139(new Request(url, { method: "GET", headers: request.headers }), env, ctx);
  }

  // 本服务的 115 播放接口（OAuth）：复用 embyV115Video（含 pickcode+UA 边缘缓存），
  // 避免这里再维护第二份解析逻辑（139 就是因为两份实现漂移而播不了）
  if (/\/115\/url\/video/i.test(url)) {
    let pc = "";
    try { pc = new URL(url).searchParams.get("pickcode") || ""; } catch { /* ignore */ }
    if (!pc && row.pick_code) pc = row.pick_code;
    if (!pc) return new Response("115 pickcode missing", { status: 404 });
    const u115 = new URL(url);
    u115.searchParams.set("pickcode", pc);
    return await embyV115Video(
      new Request(u115.toString(), { method: "GET", headers: request.headers }),
      env, ctx,
    );
  }

  // 其它链接：跟随一次跳转拿真实直链；视频流不经过 Worker
  const target = await resolvePlaybackUrl(
    url,
    request.headers.get("User-Agent") || "Mozilla/5.0",
    request.headers.get("Referer"),
  );
  if (!target) return new Response("resolve failed", { status: 502 });
  return new Response(null, {
    status: 302,
    headers: { Location: target, "Cache-Control": "no-store" },
  });
}

export async function embySessions(env: Env, user: UserRow): Promise<Response> {
  // 清理僵死会话：客户端异常退出会留下大量记录，客户端列表会被撑爆
  try {
    await env.DB.prepare("DELETE FROM sessions WHERE last_activity < ?1").bind(nowSec() - 3600).run();
  } catch { /* ignore */ }
  const sessions = await listSessions(env, user.id, user.is_admin === 1);
  const items = await Promise.all(sessions.map(async (session: SessionRow) => {
    let nowPlaying = null;
    if (session.now_playing) {
      const item = await env.DB.prepare("SELECT id, title, type FROM items WHERE id = ?1")
        .bind(session.now_playing).first<{ id: number; title: string; type: string }>();
      if (item) nowPlaying = { Id: String(item.id), Name: item.title, Type: item.type, ServerId: "rust-em-server" };
    }
    return {
      Id: session.id,
      UserId: String(session.user_id),
      UserName: session.user_name,
      Client: session.client || "unknown",
      DeviceName: session.device || "unknown",
      LastActivityDate: isoDate(session.last_activity),
      NowPlayingItem: nowPlaying,
      PlayState: { PositionTicks: session.position_ticks, IsPaused: session.is_paused === 1 },
      SupportsRemoteControl: false,
    };
  }));
  return json(items);
}

/**
 * 播放进度节流：客户端每 ~10 秒上报一次，实测一次播放 2 小时 = 700+ 次写库，
 * 免费版 D1 每天只有 10 万行写入，这是第二大消耗源。
 * 策略：进度变化 < 60 秒 且 距上次写入 < 5 分钟 就只更新内存、不落库。
 * （Worker isolate 内存会在冷启动丢失，属于 best-effort，够用）
 */
const progressThrottle = new Map<string, { pos: number; at: number }>();

function shouldPersistProgress(userId: number, itemId: number, pos: number): boolean {
  const key = `${userId}:${itemId}`;
  const now = Math.floor(Date.now() / 1000);
  const prev = progressThrottle.get(key);
  if (!prev) { progressThrottle.set(key, { pos, at: now }); return true; }
  const posDelta = Math.abs(pos - prev.pos) / 10_000_000; // ticks -> 秒
  if (posDelta >= 30 || now - prev.at >= 120) {
    progressThrottle.set(key, { pos, at: now });
    return true;
  }
  return false;
}

export async function embyPlaying(request: Request, env: Env, user: UserRow, stop = false): Promise<Response> {
  try {
    return await embyPlayingInner(request, env, user, stop);
  } catch {
    // 写库失败不干扰播放：客户端只关心 2xx，静默降级
    return new Response(null, { status: 204 });
  }
}

async function embyPlayingInner(request: Request, env: Env, user: UserRow, stop: boolean): Promise<Response> {
  const body = await bodyJson(request);
  const itemId = Number(body.ItemId);
  const position = Number(body.PositionTicks) || 0;
  const paused = body.IsPaused === true;

  if (stop) {
    // 停播是最后一次机会写真实进度：客户端会在 Stopped 里带最终 PositionTicks，
    // 无条件写入（绕过节流），把节流造成的误差归零。
    if (Number.isFinite(itemId) && itemId > 0) {
      progressThrottle.delete(`${user.id}:${itemId}`);
      // 只在 Stopped 带有效进度时覆盖；若客户端只发 ItemId（不带 PositionTicks），
      // 保留已有进度，避免把正确进度清成 0。
      if (position > 0) {
        await env.DB.prepare(
          `INSERT INTO user_data (user_id, item_id, playback_position_ticks, last_played_date)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(user_id, item_id) DO UPDATE SET
             playback_position_ticks = excluded.playback_position_ticks,
             last_played_date = excluded.last_played_date`,
        ).bind(user.id, String(itemId), position, String(nowSec())).run();
      }
    }
    await stopPlaying(env, user.id);
    return new Response(null, { status: 204 });
  }

  if (Number.isFinite(itemId) && itemId > 0) {
    // 进度没明显变化：sessions 和 user_data 都不写（省 D1 写入）
    if (!shouldPersistProgress(user.id, itemId, position)) {
      return new Response(null, { status: 204 });
    }
    await updatePlaying(env, user.id, itemId, position, paused);
    await env.DB.prepare(
      `INSERT INTO user_data (user_id, item_id, playback_position_ticks, last_played_date)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(user_id, item_id) DO UPDATE SET
         playback_position_ticks = excluded.playback_position_ticks,
         last_played_date = excluded.last_played_date`,
    ).bind(user.id, String(itemId), position, String(nowSec())).run();
  }
  return new Response(null, { status: 204 });
}

/** 从 items 的某个分隔字段去重生成 Emby 筛选维度（Genre/Tag/Studio/OfficialRating） */
export async function filterFacet(env: Env, column: string, kind: string, url: URL): Promise<Response> {
  const parent = url.searchParams.get("ParentId") || "";
  let sql = `SELECT ${column} AS v FROM items WHERE ${column} IS NOT NULL AND ${column} != ''`;
  const args: unknown[] = [];
  if (parent.startsWith("lib_")) {
    const libId = Number(parent.slice(4));
    if (Number.isFinite(libId)) { sql += " AND library_id = ?"; args.push(libId); }
  }
  const types = (url.searchParams.get("IncludeItemTypes") || "").toLowerCase();
  const conds: string[] = [];
  if (types.includes("movie")) conds.push("type IN ('Movie','movies')");
  if (types.includes("series")) conds.push("type IN ('Series','tvshows')");
  if (types.includes("episode")) conds.push("type = 'Episode'");
  if (conds.length) sql += ` AND (${conds.join(" OR ")})`;
  const rows = await env.DB.prepare(sql).bind(...args).all<{ v: string }>();
  const set = new Set<string>();
  for (const r of rows.results) for (const part of (r.v || "").split(" / ")) {
    const t = part.trim(); if (t) set.add(t);
  }
  const names = [...set].sort();
  const libScope = parent.startsWith("lib_") ? parent.slice(4) : "";
  // 查可用拼接封面（扫描时生成），只给有图的项挂 ImageTags
  let coverKeys = new Set<string>();
  try {
    const cv = await env.DB.prepare("SELECT key FROM covers").all<{ key: string }>();
    coverKeys = new Set(cv.results.map((r) => r.key));
  } catch { /* 表不存在时忽略 */ }
  const typeName = kind.charAt(0).toUpperCase() + kind.slice(1);
  const items = names.map((name) => {
    // Year/OfficialRating 的 Id 就是值本身；Genre/Tag/Studio 需要前缀，且带库作用域
    const scoped = kind === "year" || kind === "officialrating" ? name
      : libScope ? `l${libScope}_${name}` : name;
    const id = kind === "year" || kind === "officialrating" ? name : `${kind}_${scoped}`;
    const coverKey = kind === "year" || kind === "officialrating" ? "" : id;
    const hasCover = coverKey && coverKeys.has(coverKey);
    return {
      Name: name, Id: id, ServerId: "rust-em-server",
      Type: kind === "tag" ? "Tag" : typeName, IsFolder: false, MediaType: "Video",
      PrimaryImageAspectRatio: 0.6666666666666666,
      ImageTags: hasCover ? { Primary: `${id}_cover` } : {}, BackdropImageTags: [],
      ImageBlurHashes: {}, LocationType: "FileSystem",
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, PlayedPercentage: 0, UnplayedItemCount: 1 },
    };
  });
  return json({ Items: items, TotalRecordCount: items.length });
}

export async function embyFilters(env: Env, url: URL): Promise<Response> {
  // 与 rust-em / 标准 Emby 一致：
  //   Genres = [{Name, Id}]（带库作用域），Tags = string[]，
  //   OfficialRatings = string[]，Years = number[]（倒序）。
  const parent = url.searchParams.get("ParentId") || "";
  const libScope = parent.startsWith("lib_") ? parent.slice(4) : "";
  const scopeClause = libScope ? " AND library_id = " + Number(libScope) : "";

  const genreRows = await env.DB.prepare(
    `SELECT DISTINCT genres FROM items WHERE genres IS NOT NULL AND genres != ''${scopeClause}`,
  ).all<{ genres: string }>();
  const tagRows = await env.DB.prepare(
    `SELECT DISTINCT tags FROM items WHERE tags IS NOT NULL AND tags != ''${scopeClause}`,
  ).all<{ tags: string }>();
  const yearRows = await env.DB.prepare(
    `SELECT DISTINCT year FROM items WHERE year IS NOT NULL AND year != ''${scopeClause}`,
  ).all<{ year: string }>();
  const ratingRows = await env.DB.prepare(
    `SELECT DISTINCT mpaa FROM items WHERE mpaa IS NOT NULL AND mpaa != ''${scopeClause}`,
  ).all<{ mpaa: string }>();

  const split = (s: string) => String(s || "").split(" / ").map((x) => x.trim()).filter(Boolean);
  const gs = new Set<string>();
  genreRows.results.forEach((r) => split(r.genres).forEach((g) => gs.add(g)));
  const ts = new Set<string>();
  tagRows.results.forEach((r) => split(r.tags).forEach((t) => ts.add(t)));
  const rs = new Set<string>();
  ratingRows.results.forEach((r) => split(r.mpaa).forEach((x) => rs.add(x)));
  const ys = new Set<number>();
  yearRows.results.forEach((r) => { const n = Number(r.year); if (Number.isFinite(n)) ys.add(n); });

  const Genres = [...gs].sort().map((g) => ({
    Name: g,
    Id: `genre_${libScope ? `l${libScope}_${g}` : g}`,
  }));
  const Tags = [...ts].sort();
  const OfficialRatings = [...rs].sort();
  const Years = [...ys].sort((a, b) => b - a);
  return json({ Genres, Tags, OfficialRatings, Years });
}

/** 祖先链（面包屑）：从直接父级往上到媒体库，供客户端导航 */
export async function embyAncestors(env: Env, id: string): Promise<Response> {
  const startId = Number(id);
  if (!Number.isFinite(startId)) return json([]);
  const chain: Record<string, unknown>[] = [];
  let cur = startId;
  for (let i = 0; i < 8; i++) {
    const row = await env.DB.prepare("SELECT id, title, type, parent_id, series_id FROM items WHERE id = ?1")
      .bind(cur).first<{ id: number; title: string; type: string; parent_id: number | null; series_id: number | null }>();
    if (!row) break;
    if (row.id !== startId) {
      const t = itemType(row.type);
      chain.push({
        Id: String(row.id), Name: row.title, Type: t,
        IsFolder: isFolder(row.type), ServerId: "rust-em-server",
      });
    }
    const next = row.type === "Episode" ? (row.parent_id || 0) : row.type === "Season" ? (row.series_id || 0) : 0;
    // 注意：Series/Season 用负数稳定 ID，不能用 <=0 判断结束
    if (!next) break;
    cur = next;
  }
  return json(chain);
}

/** 通用空结果（客户端探测型接口） */
export function emptyResult(): Response {
  return json({ Items: [], TotalRecordCount: 0 });
}

/**
 * /Search/Hints —— Emby 的搜索联想。
 * 标准行为：按用户可见库过滤，支持 IncludeItemTypes / StartIndex / Limit，
 * TotalRecordCount 是真实总数（不是本次返回条数）。
 * 搜索字段覆盖 标题 / 番号(num) / 原名 / 排序名 —— 之前只查标题，搜番号 0 命中。
 */
export async function searchHints(env: Env, url: URL, user?: UserRow): Promise<Response> {
  const term = (url.searchParams.get("SearchTerm") || "").trim();
  if (!term) return json({ SearchHints: [], TotalRecordCount: 0 });
  const limit = Math.min(50, Math.max(1, intParam(url, "Limit", 20)));
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const incTypes = (url.searchParams.get("IncludeItemTypes") || url.searchParams.get("Type") || "")
    .split(",").map((x) => x.trim()).filter(Boolean).map((x) => itemType(x));

  // 与 /Items 一致：按空格分词，每词都要命中，可跨字段
  const tokens = term.split(/\s+/).filter(Boolean);
  let where = "1=1";
  const params: unknown[] = [];
  for (const tk of tokens) {
    where += " AND (title LIKE ? OR COALESCE(num,'') LIKE ? OR REPLACE(COALESCE(num,''),'-','') LIKE ?"
      + " OR COALESCE(original_title,'') LIKE ? OR COALESCE(sort_title,'') LIKE ?"
      + " OR COALESCE(genres,'') LIKE ? OR COALESCE(tags,'') LIKE ?)";
    const like = `%${tk}%`;
    const nodash = `%${tk.replace(/-/g, "")}%`;
    params.push(like, like, nodash, like, like, like, like);
  }
  if (user) {
    const libs = await allowedLibs(env, user.id, user.is_admin);
    const f = libFilterClause(libs);
    if (f.clause) { where += f.clause; params.push(...f.params); }
  }
  if (incTypes.length) {
    where += ` AND type IN (${incTypes.map(() => "?").join(",")})`;
    params.push(...incTypes);
  }

  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS c FROM items WHERE ${where}`)
    .bind(...params).first<{ c: number }>();
  const rows = await env.DB.prepare(
    `SELECT id, title, type, year, poster, runtime, num, original_title, series, series_id,
            season_number, episode_number, parent_id
       FROM items WHERE ${where}
     ORDER BY CASE WHEN REPLACE(UPPER(COALESCE(num,'')),'-','') = UPPER(?) THEN 0
                   WHEN UPPER(title) LIKE UPPER(?) THEN 1
                   WHEN UPPER(title) LIKE UPPER(?) THEN 2 ELSE 3 END, title ASC
     LIMIT ? OFFSET ?`,
  ).bind(...params, term.replace(/-/g, ""), `${term}%`, `%${term}%`, limit, start).all<{
    id: number; title: string; type: string; year: string | null; poster: string | null;
    runtime: number; num: string | null; original_title: string | null;
    series: string | null; series_id: number | null; season_number: number | null;
    episode_number: number | null; parent_id: number | null;
  }>();

  const hints = rows.results.map((r) => {
    const type = itemType(r.type);
    const hasPoster = Boolean(r.poster);
    const tag = hasPoster ? `tag_${r.id}_${shortHash(r.poster || "")}` : "";
    const numStr = String(r.num || "").trim();
    const name = numStr && !r.title.toUpperCase().includes(numStr.toUpperCase()) ? `${numStr} ${r.title}` : r.title;
    const isEp = type === "Episode";
    return {
      ItemId: String(r.id), Id: String(r.id), Name: name,
      MatchedTerm: term,
      Type: type, MediaType: "Video",
      IsFolder: false,
      ProductionYear: Number(r.year) || 0,
      RunTimeTicks: Math.max(0, Number(r.runtime) || 0) * 10_000_000,
      ImageTags: hasPoster ? { Primary: tag } : {},
      PrimaryImageTag: hasPoster ? tag : "",
      BackdropImageTags: [],
      OriginalTitle: r.original_title || undefined,
      // 剧集/单集搜索结果需要这些，客户端才能显示「剧名 S01E02」
      IndexNumber: isEp ? (r.episode_number ?? null) : null,
      ParentIndexNumber: isEp ? (r.season_number ?? null) : null,
      SeriesName: isEp || type === "Series" ? (r.series || r.title || null) : null,
      EpisodeTitle: isEp ? r.title : null,
    };
  });
  return json({ SearchHints: hints, TotalRecordCount: Number(totalRow?.c || 0) });
}

export async function embyLogout(request: Request, env: Env): Promise<Response> {
  // 登出不因写库失败而报错（如 D1 额度耗尽），客户端只需 204
  try {
    const token = tokenFromRequest(request);
    if (token) {
      const user = await userByToken(env, token);
      if (user) await removeUserSessions(env, user.id);
      await deleteToken(env, token);
    }
  } catch { /* ignore */ }
  return new Response(null, { status: 204 });
}

export async function requireUser(request: Request, env: Env): Promise<UserRow | null> {
  const token = tokenFromRequest(request);
  const user = token ? await userByToken(env, token) : null;
  if (!user) {
    // 客户端兼容排查：任何被拒的请求都记一行，能看出客户端到底发了哪些头和 token
    try {
      const u = new URL(request.url);
      await env.DB.prepare(
        "INSERT INTO auth_log (ts, path, ua, auth_hdr, body_keys, username, ok, note) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
      ).bind(
        nowSec(),
        (u.pathname + (u.search || "")).slice(0, 160),
        String(request.headers.get("User-Agent") || "").slice(0, 180),
        [
          request.headers.get("Authorization") ? "Authorization" : "",
          request.headers.get("X-Emby-Token") ? "X-Emby-Token" : "",
          request.headers.get("X-MediaBrowser-Token") ? "X-MediaBrowser-Token" : "",
          request.headers.get("X-Emby-Authorization") ? "X-Emby-Authorization" : "",
        ].filter(Boolean).join(",") || "无鉴权头",
        request.method,
        token ? `token=${token.slice(0, 8)}…` : "无 token",
        0,
        "401",
      ).run();
    } catch { /* ignore */ }
  }
  return user;
}

/* ---------- 演员（Persons） ---------- */

/** /Persons/{id} 或 /Persons/person_{name} */
export async function embyPerson(env: Env, rawId: string): Promise<Response> {
  const name = decodeURIComponent(rawId.replace(/^person_/, ""));
  const row = await env.DB.prepare(
    "SELECT * FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1",
  ).bind(Number(rawId) || -1, name).first<Record<string, any>>();
  if (!row) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
  const pid = `person_${encodeURIComponent(row.name)}`;
  const thumb = row.thumb || "";
  const hasThumb = Boolean(thumb);
  const thumbTag = hasThumb ? `tag_${pid}_${shortHash(thumb)}` : null;
  // 身体资料拼进 Overview（与 rust-em 一致）
  const phys: string[] = [];
  if (row.height_cm) phys.push(`身高: ${row.height_cm}cm`);
  if (row.weight_kg) phys.push(`体重: ${row.weight_kg}kg`);
  if (row.measurements) phys.push(`三围: ${row.measurements}`);
  if (row.cup_size) phys.push(`罩杯: ${row.cup_size}`);
  let overview = row.overview || "";
  if (phys.length) overview = `【人物资料】${phys.join(" · ")}\n\n${overview}`.trimEnd();
  // 参演数量（与 rust-em MovieCount/SeriesCount 一致）
  const cnt = await env.DB.prepare(
    `SELECT SUM(CASE WHEN type IN ('Movie','movies') THEN 1 ELSE 0 END) AS mc,
            SUM(CASE WHEN type IN ('Series','tvshows') THEN 1 ELSE 0 END) AS sc
       FROM items WHERE actors LIKE ?1`,
  ).bind(`%"name":"${row.name}"%`).first<{ mc: number; sc: number }>();
  const providerIds: Record<string, string> = {};
  if (row.tmdb_id) providerIds.Tmdb = String(row.tmdb_id);
  if (row.imdb_id) providerIds.Imdb = String(row.imdb_id);
  const sortName = row.sort_name || row.name;
  return json({
    Name: row.name,
    Id: pid,
    ServerId: "rust-em-server",
    Type: "Person",
    SortName: sortName,
    ForcedSortName: sortName,
    OriginalTitle: row.original_title || "",
    DateCreated: isoDate(row.date_created || 0),
    IsFolder: false,
    MediaType: "Video",
    Overview: overview,
    PremiereDate: row.birthday || null,
    EndDate: row.deathday || null,
    ProductionLocations: row.birthplace ? [row.birthplace] : [],
    ImageTags: hasThumb ? { Primary: thumbTag } : {},
    PrimaryImageTag: thumbTag,
    ProviderIds: providerIds,
    ExternalUrls: externalUrls("Person", String(row.tmdb_id || ""), String(row.imdb_id || ""), "", providerIds),
    BackdropImageTags: [],
    Taglines: row.taglines ? [row.taglines] : [],
    ProductionYear: Number(row.production_year) || 0,
    KnownForDepartment: row.known_for_department || "Acting",
    Gender: row.gender || "Unknown",
    HomePageUrl: row.home_page_url || null,
    MovieCount: Number(cnt?.mc) || 0,
    SeriesCount: Number(cnt?.sc) || 0,
    CanDelete: false,
    CanDownload: false,
    LocationType: "FileSystem",
    MediaSources: [],
    MediaStreams: [],
    LockedFields: [],
    LockData: false,
    RemoteTrailers: [],
    TagItems: [],
    GenreItems: [],
    Tags: [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: pid, ItemId: pid },
  });
}

/** /Persons/{id}/Items：该演员参演的作品 */
export async function embyPersonItems(env: Env, rawId: string, url: URL): Promise<Response> {
  const name = decodeURIComponent(rawId.replace(/^person_/, ""));
  const person = await env.DB.prepare("SELECT name FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1")
    .bind(Number(rawId) || -1, name).first<{ name: string }>();
  const realName = person?.name || name;
  const limit = Math.min(200, Number(url.searchParams.get("Limit")) || 100);
  // actors 列存 JSON，用 LIKE 粗筛后在 JS 里精确匹配
  const rows = await env.DB.prepare(
    "SELECT * FROM items WHERE actors LIKE ?1 AND type IN ('Movie','movies','Series') LIMIT ?2",
  ).bind(`%${realName}%`, limit).all<ItemRow>();
  const items = rows.results
    .filter((r) => {
      try {
        const arr = r.actors ? JSON.parse(r.actors) : [];
        return Array.isArray(arr) && arr.some((a: any) => a?.name === realName);
      } catch { return false; }
    })
    .map((r) => itemDto(r, undefined, { streams: wantsMediaStreams(url) }));
  return json({ Items: items, TotalRecordCount: items.length });
}

/** /Persons/{id}/Images/{type}：演员头像（远程 URL 直接代理） */
export async function embyPersonImage(env: Env, rawId: string, ctx?: ExecutionContext, userId = 1, isAdmin = false): Promise<Response> {
  const name = decodeURIComponent(rawId.replace(/^person_/, ""));
  const PNG_H = { "Content-Type": "image/png" };

  // 非管理员：只允许看"出现在其授权库作品里"的演员（与 rust-em 一致）
  if (!isAdmin) {
    try {
      const libs = await allowedLibs(env, userId, isAdmin);
      if (libs !== null) {
        if (!libs.length) return new Response(PNG, { headers: PNG_H });
        const ph = libs.map(() => "?").join(",");
        const hit = await env.DB.prepare(
          `SELECT 1 AS ok FROM items WHERE library_id IN (${ph}) AND actors LIKE ? LIMIT 1`,
        ).bind(...libs, `%"name":"${name}"%`).first<{ ok: number }>();
        if (!hit?.ok) return new Response(PNG, { headers: PNG_H });
      }
    } catch { /* 校验失败不阻塞 */ }
  }

  const row = await env.DB.prepare("SELECT thumb FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1")
    .bind(Number(rawId) || -1, name).first<{ thumb: string | null }>();
  let thumb = row?.thumb || "";

  // 与 rust-em 一致：persons.thumb 为空时，从 items.actors JSON 里找该演员的 thumb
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

  if (thumb && /^https?:\/\//i.test(thumb)) {
    // TMDB 的 /t/p/original/ 路径会 404（真实验证），w500 才有效。
    const tmdbFixed = thumb.replace(/image\.tmdb\.org\/t\/p\/original\//i, "image.tmdb.org/t/p/w500/");
    if (tmdbFixed !== thumb) thumb = tmdbFixed;
    // 优先用仓库里预下载的副本（scripts/actors.mjs 生成）：
    // CF Worker 直连 image.tmdb.org 不稳定，走 GitHub + 边缘缓存才可靠。
    try {
      // 新命名：meta/actors/<演员名>.jpg（直观好维护）
      const named = `meta/actors/${encodeURIComponent(actorFileSafe(name))}.jpg`;
      let cached = await githubRaw(named, env, ctx);
      // 兼容旧数据：meta/actors/<sha1(url) 前16位>.jpg
      if (!cached) {
        const key = await thumbKeyOf(thumb);
        cached = await githubRaw(`meta/actors/${key}.jpg`, env, ctx);
      }
      if (cached) {
        return new Response(cached.body, {
          headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
        });
      }
    } catch { /* 没有副本就回退到直接拉 TMDB */ }
    try {
      const res = await fetch(thumb, { signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        return new Response(res.body, {
          headers: { "Content-Type": res.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=86400" },
        });
      }
    } catch { /* fall through */ }
  }
  if (thumb) {
    // 先试缩略图，再试原图
    const t = await thumbRaw(thumb, env, ctx);
    const raw = t || await githubRaw(thumb, env, ctx);
    if (raw) {
      return new Response(raw.body, {
        headers: { "Content-Type": raw.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=86400" },
      });
    }
  }
  return new Response(PNG, { headers: PNG_H });
}

/** /Videos/{id}/Subtitles/{index}/Stream：外挂字幕 */
export async function embySubtitle(env: Env, id: string, index: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT media_streams FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row?.media_streams) return new Response("not found", { status: 404 });
  let streams: any[] = [];
  try { streams = JSON.parse(row.media_streams); } catch { /* ignore */ }
  const want = Number(index);
  const st = streams.find((s) => Number(s.Index) === want) || streams.filter((s) => s.Type === "Subtitle")[want];
  const p = st?.Path || "";
  if (!p) return new Response("not found", { status: 404 });
  const raw = await githubRaw(p, env);
  if (!raw) return new Response("not found", { status: 404 });
  const codec = String(st.Codec || "").toLowerCase();
  const mime = codec === "ass" || codec === "ssa" ? "text/x-ssa" : codec === "vtt" ? "text/vtt" : "application/x-subrip";
  return new Response(raw.body, { headers: { "Content-Type": `${mime}; charset=utf-8`, "Cache-Control": "public, max-age=86400" } });
}

/* ---------- 用户状态：继续观看 / 收藏 / 已看 ---------- */

/** /Users/{uid}/Items/Resume：有播放进度且未看完的条目 */
export async function embyResume(env: Env, userId: number, url: URL): Promise<Response> {
  const limit = Math.min(100, Math.max(1, intParam(url, "Limit", 30)));
  const parent = url.searchParams.get("ParentId") || "";
  let where = `ud.playback_position_ticks > 0
      AND (items.runtime = 0 OR ud.playback_position_ticks < items.runtime * 10000000)`;
  const params: unknown[] = [];
  if (parent.startsWith("lib_")) {
    where += " AND items.library_id = ?";
    params.push(Number(parent.slice(4)));
  }
  const rows = await env.DB.prepare(
    `SELECT items.* FROM items
       JOIN user_data ud ON ud.item_id = CAST(items.id AS TEXT) AND ud.user_id = ?
      WHERE ${where}
      ORDER BY ud.last_played_date DESC LIMIT ?`,
  ).bind(userId, ...params, limit).all<ItemRow>();
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  const opts = { streams: wantsMediaStreams(url) };
  const items = rows.results.map((r) => itemDto(r, udMap.get(String(r.id)), opts));
  return json({ Items: items, TotalRecordCount: items.length });
}

/** 收藏 / 取消收藏：POST/DELETE /Users/{uid}/FavoriteItems/{item_id} */
/** rust-em 同款 UserData 返回体：客户端要解析 JSON，空 body 会报 "type string is not a subtype" */
function favoriteResponse(itemId: string, add: boolean): Response {
  return json({
    Played: false, PlayCount: 0, IsFavorite: add, PlaybackPositionTicks: 0,
    Key: itemId, ItemId: itemId,
  });
}

export async function embyFavorite(env: Env, userId: number, itemId: string, add: boolean): Promise<Response> {
  try { return await embyFavoriteInner(env, userId, itemId, add); }
  catch { return favoriteResponse(itemId, add); }
}

async function embyFavoriteInner(env: Env, userId: number, itemId: string, add: boolean): Promise<Response> {
  const now = nowSec();
  // BoxSet 收藏（如 boxset_剧情）：写到 boxset_favorites（与 rust-em 一致）
  if (/^boxset_/i.test(itemId)) {
    if (add) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO boxset_favorites (user_id, boxset_id) VALUES (?1, ?2)",
      ).bind(userId, itemId).run();
    } else {
      await env.DB.prepare("DELETE FROM boxset_favorites WHERE user_id = ?1 AND boxset_id = ?2")
        .bind(userId, itemId).run();
    }
    return favoriteResponse(itemId, add);
  }
  // 演员收藏：person_xxx 字符串 id 直接写 user_data（rust-em 同款）
  let decodedId = itemId;
  try { decodedId = decodeURIComponent(itemId); } catch { /* 保留 */ }
  if (decodedId.startsWith("person_") || decodedId.startsWith("studio_")) {
    const exists = await env.DB.prepare(
      "SELECT 1 AS x FROM items WHERE actors LIKE ? OR directors LIKE ? LIMIT 1",
    ).bind(`%"name":"${decodedId.slice(7)}"%`, `%"name":"${decodedId.slice(7)}"%`).first<{ x: number }>();
    if (!exists) return new Response(null, { status: 404 });
    await env.DB.prepare(
      `INSERT INTO user_data (user_id, item_id, is_favorite, last_played_date)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(user_id, item_id) DO UPDATE SET is_favorite = excluded.is_favorite`,
    ).bind(userId, decodedId, add ? 1 : 0, String(now)).run();
    return favoriteResponse(itemId, add);
  }
  // 普通条目（含季/剧集/电影，id 可为负数）：user_data.is_favorite
  const id = Number(itemId);
  if (!Number.isFinite(id)) return new Response(null, { status: 404 });
  const exists = await env.DB.prepare("SELECT 1 AS x FROM items WHERE id = ?1").bind(id).first<{ x: number }>();
  if (!exists) return new Response(null, { status: 404 });
  await env.DB.prepare(
    `INSERT INTO user_data (user_id, item_id, is_favorite, last_played_date)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(user_id, item_id) DO UPDATE SET is_favorite = excluded.is_favorite`,
  ).bind(userId, String(id), add ? 1 : 0, String(now)).run();
  return favoriteResponse(itemId, add);
}

/** 标记已看 / 未看：POST/DELETE /Users/{uid}/PlayedItems/{item_id} */
function playedResponse(itemId: string, played: boolean): Response {
  return json({
    Played: played, PlayCount: played ? 1 : 0, IsFavorite: false, PlaybackPositionTicks: 0,
    Key: itemId, ItemId: itemId,
  });
}

export async function embyPlayed(env: Env, userId: number, itemId: string, played: boolean): Promise<Response> {
  try { return await embyPlayedInner(env, userId, itemId, played); }
  catch { return playedResponse(itemId, played); }
}

async function embyPlayedInner(env: Env, userId: number, itemId: string, played: boolean): Promise<Response> {
  const id = Number(itemId);
  if (!Number.isFinite(id)) return new Response(null, { status: 404 });
  const row = await env.DB.prepare("SELECT id, type, runtime FROM items WHERE id = ?1").bind(id)
    .first<{ id: number; type: string; runtime: number }>();
  if (!row) return new Response(null, { status: 404 });
  const now = nowSec();
  const ticks = played ? Math.max(1, Number(row.runtime) || 0) * 10_000_000 : 0;
  const count = played ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO user_data (user_id, item_id, play_count, playback_position_ticks, last_played_date)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(user_id, item_id) DO UPDATE SET play_count = excluded.play_count, playback_position_ticks = excluded.playback_position_ticks`,
  ).bind(userId, String(id), count, ticks, played ? String(now) : null).run();
  // 剧集/季：级联到子集
  if (row.type === "Series" || row.type === "Season") {
    const children = row.type === "Series"
      ? await env.DB.prepare("SELECT id FROM items WHERE series_id = ?1 AND type='Episode'").bind(id).all<{ id: number }>()
      : await env.DB.prepare("SELECT id FROM items WHERE parent_id = ?1 AND type='Episode'").bind(id).all<{ id: number }>();
    for (const c of children.results) {
      await env.DB.prepare(
        `INSERT INTO user_data (user_id, item_id, play_count, playback_position_ticks, last_played_date)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(user_id, item_id) DO UPDATE SET play_count = excluded.play_count, playback_position_ticks = excluded.playback_position_ticks`,
      ).bind(userId, String(c.id), count, ticks, played ? String(now) : null).run();
    }
  }
  return playedResponse(itemId, played);
}

/** 从"继续观看"移除：/Users/{uid}/Items/{item_id}/HideFromResume */
export async function embyHideFromResume(env: Env, userId: number, itemId: string): Promise<Response> {
  try { return await embyHideFromResumeInner(env, userId, itemId); }
  catch { return new Response(null, { status: 200 }); }
}

async function embyHideFromResumeInner(env: Env, userId: number, itemId: string): Promise<Response> {
  const id = Number(itemId);
  if (!Number.isFinite(id)) return new Response(null, { status: 404 });
  await env.DB.prepare(
    "UPDATE user_data SET playback_position_ticks = 0 WHERE user_id = ?1 AND item_id = ?2",
  ).bind(userId, String(id)).run();
  return new Response(null, { status: 200 });
}

/* ---------- 补齐 rust-em 的客户端接口 ---------- */

/** 相似推荐：同库内共享类型的前 N 部（排除自己） */
export async function embySimilar(env: Env, id: string, url: URL, user?: UserRow): Promise<Response> {
  const limit = Math.min(50, Math.max(1, intParam(url, "Limit", 20)));
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return json({ Items: [], TotalRecordCount: 0 });

  // 库权限过滤：之前完全没做，受限用户能通过「相似」看到未授权库的条目
  let libClause = "";
  const libParams: unknown[] = [];
  if (user) {
    const libs = await allowedLibs(env, user.id, user.is_admin);
    const f = libFilterClause(libs);
    libClause = f.clause;
    libParams.push(...f.params);
  }
  const opts = { streams: wantsMediaStreams(url) };

  // 季/集：相似项在【本剧范围内】。
  // Emby 对集的相似项返回同剧其它集，不是「其它季」——之前返回季是错的。
  if (row.type === "Season" || row.type === "Episode") {
    const sid = Number(row.series_id) || Number(row.parent_id) || Number(row.id);
    if (row.type === "Episode") {
      const eps = await env.DB.prepare(
        `SELECT * FROM items WHERE type = 'Episode' AND series_id = ?1 AND id != ?2
           ORDER BY season_number ASC, episode_number ASC LIMIT ?3`,
      ).bind(sid, Number(row.id), limit).all<ItemRow>();
      const items = eps.results.map((r) => {
        const dto = itemDto(r, undefined, opts);
        dto.SeriesId = String(sid);
        return dto;
      });
      return json({ Items: items, TotalRecordCount: items.length });
    }
    const seasons = await env.DB.prepare(
      `SELECT * FROM items WHERE type = 'Season' AND series_id = ?1 AND id != ?2
         ORDER BY season_number ASC, id ASC LIMIT ?3`,
    ).bind(sid, Number(row.id), limit).all<ItemRow>();
    const items = seasons.results.map((r) => {
      const dto = itemDto(r, undefined, opts);
      dto.SeriesId = String(sid);
      return dto;
    });
    return json({ Items: items, TotalRecordCount: items.length });
  }

  // 电影/剧集：按 Emby 的做法做【多信号加权】——
  // genre 权重最高，其次 tag，再次演员。同类型、排除自身、受库权限约束。
  const wantType = row.type === "Series" || row.type === "tvshows" ? "Series"
    : row.type === "Movie" || row.type === "movies" ? "Movie" : row.type;

  const splitSet = (v: unknown): Set<string> => {
    const out = new Set<string>();
    for (const part of String(v || "").split(" / ")) {
      const t = part.trim();
      if (t) out.add(t);
    }
    return out;
  };
  const ownGenres = splitSet(row.genres);
  const ownTags = splitSet(row.tags);
  const actorNames = (raw: unknown): Set<string> => {
    const out = new Set<string>();
    try {
      const arr = JSON.parse(String(raw || "[]"));
      if (Array.isArray(arr)) {
        for (const a of arr) {
          const n = typeof a === "string" ? a : String((a as { name?: string })?.name || "");
          if (n) out.add(n);
        }
      }
    } catch { /* ignore */ }
    return out;
  };
  const ownActors = actorNames(row.actors);

  // 候选池：同类型 + 库权限内的全部条目（本库 200 多条，直接全取后在内存里打分）
  const pool = await env.DB.prepare(
    `SELECT id, title, type, library_id, plot, poster, fanart, runtime, genres, tags, actors,
            year, rating, num, original_title, series_id, parent_id, season_number, episode_number,
            strm_path, strm_url, pick_code, size, mtime, media_streams, premiered, mpaa, studios,
            logo_path, thumb_path, banner_path, directors, stills, tagline, set_name, sort_title
       FROM items WHERE id != ? AND type = ? ${libClause} LIMIT 800`,
  ).bind(Number(id), wantType, ...libParams).all<ItemRow>();

  const scored = pool.results.map((r) => {
    let score = 0;
    for (const g of ownGenres) if (splitSet(r.genres).has(g)) score += 3;
    for (const t of ownTags) if (splitSet(r.tags).has(t)) score += 2;
    for (const a of actorNames(r.actors)) if (ownActors.has(a)) score += 1;
    return { row: r, score, rating: Number(r.rating) || 0 };
  })
    .filter((x) => x.score > 0)
    .sort((a, b) => (b.score - a.score) || (b.rating - a.rating) || (b.row.id - a.row.id))
    .slice(0, limit);

  const items = scored.map((x) => itemDto(x.row, opts ? undefined : undefined, opts));
  return json({ Items: items, TotalRecordCount: items.length });
}

/** 接下来播放：每个剧集第一个未看完/未播的单集 */
export async function embyNextUp(env: Env, userId: number, url: URL): Promise<Response> {
  const limit = Math.min(50, Math.max(1, intParam(url, "Limit", 24)));
  const seriesId = url.searchParams.get("SeriesId") || "";
  const parentId = url.searchParams.get("ParentId") || url.searchParams.get("SeasonId") || "";

  // 标准 Emby 的 NextUp：只看"已经开始看"的剧，每部剧返回【第一个未看】的集。
  // （rust-em 只返回看到一半的集，不是真机行为。）
  // D1 跑不动复杂的 CTE + 相关子查询，所以拆成两步小查询。
  let startedSql = `SELECT DISTINCT e.series_id AS sid
      FROM items e
      JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
     WHERE e.type = 'Episode'
       AND (IFNULL(ud.play_count,0) > 0 OR IFNULL(ud.playback_position_ticks,0) > 0)`;
  const startedParams: unknown[] = [userId];
  if (seriesId) { startedSql += " AND e.series_id = ?"; startedParams.push(Number(seriesId)); }
  if (parentId) { startedSql += " AND e.parent_id = ?"; startedParams.push(Number(parentId)); }
  const started = await env.DB.prepare(startedSql).bind(...startedParams).all<{ sid: number }>();

  const picked: number[] = [];
  for (const row of started.results) {
    const sid = Number(row.sid);
    if (!sid) continue;
    // 该剧第一个未看的集（按季、集号排序）
    const ep = await env.DB.prepare(
      `SELECT e.id FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
        WHERE e.type = 'Episode' AND e.series_id = ?2 AND IFNULL(ud.play_count,0) = 0
        ORDER BY IFNULL(e.season_number,0), IFNULL(e.episode_number,0)
        LIMIT 1`,
    ).bind(userId, sid).first<{ id: number }>();
    if (ep?.id) picked.push(Number(ep.id));
    if (picked.length >= limit) break;
  }

  if (!picked.length) return json({ Items: [], TotalRecordCount: 0 });
  const ph = picked.map(() => "?").join(",");
  const rows = await env.DB.prepare(`SELECT * FROM items WHERE id IN (${ph})`).bind(...picked).all<ItemRow>();
  const ordered = picked
    .map((id) => rows.results.find((r) => Number(r.id) === id))
    .filter(Boolean) as ItemRow[];

  const seriesMap = new Map<number, string>();
  for (const r of ordered) {
    const sid = Number(r.series_id) || 0;
    if (sid && !seriesMap.has(sid)) {
      const t = await env.DB.prepare("SELECT title FROM items WHERE id = ?1").bind(sid).first<{ title: string }>();
      seriesMap.set(sid, t?.title || "");
    }
  }
  const ud = await loadUserData(env, ordered.map((r) => r.id), userId);
  const nuOpts = { streams: wantsMediaStreams(url) };
  const items = ordered.map((r) => {
    const dto = itemDto(r, ud.get(String(r.id)), nuOpts);
    const sid = Number(r.series_id) || 0;
    if (sid) { dto.SeriesId = String(sid); dto.SeriesName = seriesMap.get(sid) || null; }
    return dto;
  });
  return json({ Items: items, TotalRecordCount: items.length });
}

/** Ancestors：媒体库 → 剧集 → 季（客户端面包屑） */
export async function embyAncestorsFull(env: Env, id: string): Promise<Response> {
  const out: Record<string, unknown>[] = [];
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return json([]);
  const lib = await env.DB.prepare("SELECT * FROM libraries WHERE id = ?1").bind(Number(row.library_id))
    .first<LibraryRow>();
  if (lib) out.push(viewDto(lib, 0, false));

  // 向上收集祖先（只包含 Series/Season，不含自身）。
  // 注意：Series/Season 用负数稳定 ID，不能用 > 0 判断结束。
  const chain: ItemRow[] = [];
  const seen = new Set<number>([Number(row.id)]);
  let parentId = Number(row.parent_id) || 0;
  // 单集可能只设了 series_id 没设 parent_id，先补跳一次
  if (!parentId && Number(row.series_id)) parentId = Number(row.series_id);
  for (let depth = 0; depth < 5 && parentId && !seen.has(parentId); depth++) {
    const p = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(parentId).first<ItemRow>();
    if (!p) break;
    seen.add(Number(p.id));
    chain.push(p);
    parentId = Number(p.parent_id) || 0;
  }
  // chain 目前是 [Season, Series] 这样由近到远，反转成由远到近
  chain.reverse();
  for (const c of chain) out.push(itemDto(c));
  return json(out);
}

/** Items/Counts：客户端统计角标 */
export async function embyCounts(env: Env, url: URL, user: UserRow): Promise<Response> {
  const libs = await allowedLibs(env, user.id, user.is_admin);
  const f = libFilterClause(libs);
  const rows = await env.DB.prepare(
    `SELECT type, COUNT(*) AS n FROM items WHERE 1=1${f.clause} GROUP BY type`,
  ).bind(...f.params).all<{ type: string; n: number }>();
  const m = new Map(rows.results.map((r) => [r.type, Number(r.n)]));
  return json({
    MovieCount: m.get("Movie") ?? m.get("movies") ?? 0,
    SeriesCount: m.get("Series") ?? 0,
    EpisodeCount: m.get("Episode") ?? 0,
    ArtistCount: 0, SongCount: 0, AlbumCount: 0, MusicVideoCount: 0, BoxSetCount: 0, BookCount: 0,
    TrailerCount: 0,
  });
}

/** Users/{id}/Items/Root：返回媒体库列表（部分客户端用它拿根节点） */
export async function embyUserRoot(env: Env, userId: number, isAdmin: boolean): Promise<Response> {
  const r = await embyViews(env, String(userId), isAdmin);
  const data = (await r.json()) as { Items?: unknown[] };
  return json({ Items: data.Items || [], TotalRecordCount: (data.Items || []).length });
}

/* ---------- BoxSet（合集）列表 ---------- */

/** 合集 ID：boxset_ + 名称 SHA256（与 rust-em 一致） */
async function boxsetId(name: string): Promise<string> {
  return `boxset_${await sha256(name)}`;
}

/** 列出所有合集（/Items?IncludeItemTypes=BoxSet），支持 IsFavorite 与按库过滤 */
export async function embyBoxSets(env: Env, url: URL, user: UserRow): Promise<Response> {
  const isFav = (url.searchParams.get("Filters") || "").toLowerCase().includes("isfavorite");
  const parent = url.searchParams.get("ParentId") || "";

  let where = "set_name IS NOT NULL AND set_name != ''";
  const params: unknown[] = [];
  const libs = await allowedLibs(env, user.id, user.is_admin);
  const f = libFilterClause(libs);
  where += f.clause;
  params.push(...f.params);
  if (parent.startsWith("lib_")) {
    where += " AND library_id = ?";
    params.push(Number(parent.slice(4)));
  }

  const rows = await env.DB.prepare(
    `SELECT DISTINCT set_name FROM items WHERE ${where}`,
  ).bind(...params).all<{ set_name: string }>();

  const favRows = isFav
    ? await env.DB.prepare("SELECT boxset_id FROM boxset_favorites WHERE user_id = ?1").bind(user.id)
        .all<{ boxset_id: string }>()
    : { results: [] as { boxset_id: string }[] };
  const favSet = new Set(favRows.results.map((r) => r.boxset_id));

  const names = new Set<string>();
  for (const r of rows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      const name = n.trim();
      if (name) names.add(name);
    }
  }

  const items = [];
  for (const name of names) {
    const id = await boxsetId(name);
    const isFavorite = favSet.has(id);
    const obj = {
      Name: name,
      Id: id,
      ServerId: "rust-em-server",
      Type: "BoxSet",
      IsFolder: true,
      MediaType: "Video",
      ImageTags: { Primary: id },
      BackdropImageTags: [],
      LocationType: "FileSystem",
      UserData: {
        PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: isFavorite, Played: false,
        PlayedPercentage: 0, UnplayedItemCount: 0,
      },
    };
    if (!isFav || isFavorite) items.push(obj);
  }

  return json({ Items: items, TotalRecordCount: items.length });
}

/** 合集详情：列出该合集中的影片（ListItemIds=boxset_xxx 或 /Items/{id}） */
/** 打开某个合集：返回其下条目（客户端点合集后拉子项） */
export async function embyBoxSetItems(env: Env, key: string, url: URL, user: UserRow): Promise<Response> {
  const libs = await allowedLibs(env, user.id, user.is_admin);
  const f = libFilterClause(libs);
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE set_name IS NOT NULL AND set_name != ''${f.clause}`,
  ).bind(...f.params).all<ItemRow>();
  const cache = new Map<string, string>();
  const matched: ItemRow[] = [];
  for (const r of rows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      const nm = n.trim();
      if (!nm) continue;
      let id = cache.get(nm);
      if (!id) { id = await boxsetId(nm); cache.set(nm, id); }
      if (id === key) { matched.push(r); break; }
    }
  }
  const limit = Math.min(200, Math.max(1, intParam(url, "Limit", 100)));
  const ud = await loadUserData(env, matched.map((r) => r.id), user.id);
  const items = matched.slice(0, limit).map((r) => itemDto(r, ud.get(String(r.id))));
  return json({ Items: items, TotalRecordCount: matched.length });
}

export async function embyBoxSetDetail(env: Env, boxsetKey: string, user: UserRow): Promise<Response> {
  const target = boxsetKey;
  const libs = await allowedLibs(env, user.id, user.is_admin);
  const f = libFilterClause(libs);
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE set_name IS NOT NULL AND set_name != ''${f.clause}`,
  ).bind(...f.params).all<ItemRow>();
  const matched: ItemRow[] = [];
  for (const r of rows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      if ((await boxsetId(n.trim())) === target) { matched.push(r); break; }
    }
  }
  const ud = await loadUserData(env, matched.map((r) => r.id), user.id);
  return json({
    Name: (matched[0]?.set_name || "").split(" / ")[0] || "",
    Id: target,
    ServerId: "rust-em-server",
    Type: "BoxSet",
    IsFolder: true,
    MediaType: "Video",
    LocationType: "FileSystem",
    ChildCount: matched.length,
    RecursiveItemCount: matched.length,
    ImageTags: { Primary: target },
    // 必须是数组：强类型客户端把 {} 反序列化成 String[] 会抛 "is not a subtype"
    BackdropImageTags: [],
    ProviderIds: {},
    Tags: [], TagItems: [], Genres: [], GenreItems: [], People: [], Studios: [], RemoteTrailers: [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
  });
}

/** /Items?ParentId=root 的媒体库列表（与 rust-em library_views_json 一致） */
export async function embyViewsAsItems(env: Env, user: UserRow, _kind: string): Promise<Response> {
  const libs = await allowedLibs(env, user.id, user.is_admin);
  let rows: { results: LibraryRow[] };
  if (libs === null) {
    rows = await env.DB.prepare("SELECT * FROM libraries ORDER BY sort_order, id").all<LibraryRow>();
  } else if (!libs.length) {
    return json({ Items: [], TotalRecordCount: 0 });
  } else {
    rows = await env.DB.prepare(
      `SELECT * FROM libraries WHERE id IN (${libs.map(() => "?").join(",")}) ORDER BY sort_order, id`,
    ).bind(...libs).all<LibraryRow>();
  }
  // 库内作品数：必须同时匹配 rust-em 的类型名和我们的类型名
  const counts = await env.DB.prepare(
    "SELECT library_id, COUNT(*) AS n FROM items WHERE type IN ('Movie','movies','Series','tvshows') GROUP BY library_id",
  ).all<{ library_id: number; n: number }>();
  const countMap = new Map(counts.results.map((r) => [r.library_id, r.n]));
  let coverKeys = new Set<string>();
  try {
    const cv = await env.DB.prepare("SELECT key FROM covers").all<{ key: string }>();
    coverKeys = new Set(cv.results.map((r) => r.key));
  } catch { /* ignore */ }
  const items = rows.results.map((lib) =>
    viewDto(lib, countMap.get(lib.id) ?? 0, coverKeys.has(`lib_${lib.id}`)),
  );
  return json({ Items: items, TotalRecordCount: items.length });
}

/* ============ 115 官方 API 播放（OAuth，pickcode 直链）============ */
import { getDirectUrl, loadToken as loadV115Token } from "./v115";
import { accountFromPath } from "./driveaccounts";

/** 解析 115 签名 URL 的有效期（秒），用于缓存 TTL */
function v115Ttl(url: string): number {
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
 * 与 AList 方式并存：本接口只在 strm 指向 /115/url/video 时使用。
 */
/** 移动云盘 139 播放：strm 指向 /115/url/video139?fileId=...&path=... */
export async function embyVideo139(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const fileId = url.searchParams.get("fileId") || "";
  if (!fileId) return new Response("missing fileId", { status: 400 });
  const ua = request.headers.get("User-Agent") || "Mozilla/5.0 (compatible; rust-em-cf/1.0)";
  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(`https://v139-play.internal/${encodeURIComponent(fileId)}/${shortHash(ua.slice(0, 48))}`);
  try {
    const hit = await cache.match(key);
    if (hit) {
      const target = await hit.text();
      return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "private, max-age=60", "X-139-Cache": "hit" } });
    }
  } catch { /* ignore */ }
  const target = await d139Direct(env, fileId, ua);
  if (!target) return new Response("139 resolve failed", { status: 502 });
  if (ctx) ctx.waitUntil(cache.put(key, new Response(target, { headers: { "Cache-Control": "public, max-age=240" } })).catch(() => {}));
  return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "private, max-age=60", "X-139-Cache": "miss" } });
}

export async function embyV115Video(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const pickcode = url.searchParams.get("pickcode") || "";
  // 115 的签名直链（f=1）绑定【生成时的 UA】：必须用客户端自己的 UA 生成，
  // 客户端再用同一个 UA 取 CDN 才能过签名校验（实测同 UA 206、换 UA 403）
  const ua = request.headers.get("User-Agent") || "QMediaSync-GoClient/1.0";
  if (!pickcode) return new Response("missing pickcode", { status: 400 });

  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(`https://v115-play.internal/v3/${encodeURIComponent(pickcode)}/${shortHash(ua.slice(0, 48))}`);
  try {
    const hit = await cache.match(key);
    if (hit) {
      const target = await hit.text();
      return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "private, max-age=60", "X-115-Cache": "hit" } });
    }
  } catch { /* ignore */ }

  // 失败/限流标记也走同一个边缘缓存：客户端一重试就会连续打 115，
  // 实测会把账号打进 770004「已达到当前访问上限」，表现为「以前秒播现在播不了」
  const errKey = new Request(`https://v115-play.internal/v3err/${encodeURIComponent(pickcode)}/${shortHash(ua.slice(0, 48))}`);
  try {
    const bad = await cache.match(errKey);
    if (bad) {
      const info = await bad.json<{ status: number; msg: string; retry?: number }>();
      return new Response(info.msg, {
        status: info.status,
        headers: { "Retry-After": String(info.retry || 30), "X-115-Cache": "errhit" },
      });
    }
  } catch { /* ignore */ }

  // 全局限流闸门（对齐 QMS ThrottleManager）：一旦撞到 770004/406，
  // 所有 115 解析在 60 秒内直接短路，避免每个 isolate 都去撞额度
  const gateKey = new Request("https://v115-play.internal/throttled");
  try {
    if (await cache.match(gateKey)) {
      return new Response("115 限流中（额度恢复约 60 秒），请稍后再试", {
        status: 429, headers: { "Retry-After": "60", "X-115-Throttled": "1" },
      });
    }
  } catch { /* ignore */ }

  const token = await loadV115Token(env);
  if (!token) return new Response("115 not authorized", { status: 503 });

  const putErr = (status: number, msg: string, retry = 30) => {
    const body = JSON.stringify({ status, msg, retry });
    const p = cache.put(errKey, new Response(body, {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${retry}` },
    })).catch(() => {});
    if (ctx) ctx.waitUntil(p);
  };

  // 只取原文件直链：CF 直连 downurl -> EdgeOne 中转解析，两者都不转发视频字节。
  // 签名绑定上面的客户端 UA；拿不到直链就 502，绝不降级 HLS / 代理。
  let target: string | null = null;
  let via = "downurl";
  const errs: string[] = [];
  try { target = await getDirectUrl(token, pickcode, ua); via = "downurl"; } catch (e) {
    errs.push("downurl:" + String(e instanceof Error ? e.message : e).slice(0, 60));
  }
  // 不再回退 EdgeOne 中转：中转签发的直链绑定中转侧 IP，客户端取不到视频
  // 只要直链：不再回退 HLS（用户要求）。拿不到就报错，让问题暴露出来
  if (!target) {
    // 770004 = 115 访问频率上限：短期别再打它，返回 429 让客户端退避
    const limited = errs.some((x) => x.includes("770004"));
    // 406：额度已用完，需要更高等级 VIP；同样属于"别再打"的情况
    const quota = errs.some((x) => x.includes("code=406"));
    const status = (limited || quota) ? 429 : 502;
    const msg = quota
      ? "115 额度已用完（406）：需要更高等级 VIP 才能提升调用额度"
      : limited
        ? "115 访问过于频繁（770004），请稍后重试"
        : "115 拒绝直链：网盘返回 590031/911（应用权限或文件已移动）";
    if (limited || quota) {
      // 打开全局闸门 60 秒（QMS 同样是 1 分钟）
      const g = cache.put(gateKey, new Response("1", { headers: { "Cache-Control": "public, max-age=60" } })).catch(() => {});
      if (ctx) ctx.waitUntil(g);
    }
    putErr(status, msg, limited ? 60 : 20);
    return new Response(msg, {
      status, headers: { "X-115-Diag": errs.join(" | ").slice(0, 300) || "both empty", "Retry-After": limited ? "60" : "20" },
    });
  }

  const ttl = v115Ttl(target);
  if (ctx) ctx.waitUntil(cache.put(key, new Response(target, { headers: { "Cache-Control": `public, max-age=${ttl}` } })).catch(() => {}));
  return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "private, max-age=60", "X-115-Cache": "miss", "X-115-Via": via } });
}
