import { Alist } from "./alist";
import type { Env, LibraryRow } from "./types";
import { nowSec } from "./util";

interface QueueItem {
  path: string;
  skip: number;
}

function parseQueue(value: string): QueueItem[] {
  try {
    const raw = JSON.parse(value) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.map((item) =>
      typeof item === "string" ? { path: item, skip: 0 } : item as QueueItem,
    ).filter((item) => typeof item.path === "string");
  } catch {
    return [];
  }
}

interface ScanJob {
  id: number;
  library_id: number;
  queue: string;
  status: string;
  scanned: number;
  total: number;
  error: string | null;
}

function joinPath(dir: string, name: string): string {
  return `${dir.replace(/\/+$/, "")}/${name}`.replace(/\/+/g, "/");
}

function cleanTitle(name: string): string {
  return name.replace(/\.strm$/i, "").replace(/[._]+/g, " ").trim();
}

function yearFromName(name: string): string | undefined {
  const match = name.match(/(19|20)\d{2}/);
  return match ? match[0] : undefined;
}

function parseEpisode(name: string): { season: number; episode: number } | null {
  const match = name.match(/S(\d{1,2})[\s._-]*E(\d{1,3})/i) || name.match(/(\d{1,2})x(\d{1,3})/i);
  if (!match) return null;
  return { season: Number(match[1]), episode: Number(match[2]) };
}

function seriesFromPath(path: string): { title: string; season: number } {
  const parts = path.split("/").filter(Boolean);
  const file = parts.pop() || "";
  let season = 1;
  let title = parts[parts.length - 1] || "未分类剧集";
  for (let i = parts.length - 1; i >= 0; i--) {
    const match = parts[i].match(/^(?:Season|S)\s*(\d{1,2})$/i);
    if (match) {
      season = Number(match[1]);
      title = parts[i - 1] || title;
      break;
    }
  }
  const parsed = parseEpisode(file);
  return { title, season: parsed?.season ?? season };
}

interface NfoMeta {
  title?: string;
  plot?: string;
  year?: string;
  genres?: string;
  tags?: string;
  runtime?: number;
  poster?: string;
  fanart?: string;
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

function parseNfo(xml: string): NfoMeta {
  if (!xml) return {};
  const one = (tag: string): string => {
    const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
    return match ? decodeXml(match[1].replace(/<[^>]+>/g, "")) : "";
  };
  const many = (tag: string): string[] => {
    const out: string[] = [];
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "gi");
    for (const match of xml.matchAll(re)) {
      const value = decodeXml(match[1].replace(/<[^>]+>/g, ""));
      if (value) out.push(value);
    }
    return out;
  };
  const runtimeSeconds = Number(one("durationinseconds"));
  const runtimeMinutes = Number(one("runtime") || one("duration"));
  const premiere = one("premiered") || one("releasedate");
  return {
    title: one("title") || undefined,
    plot: one("plot") || one("outline") || undefined,
    year: one("year") || (premiere.length >= 4 ? premiere.slice(0, 4) : undefined),
    genres: many("genre").join(" / ") || undefined,
    tags: many("tag").join(" / ") || undefined,
    runtime: Number.isFinite(runtimeSeconds) && runtimeSeconds > 0
      ? Math.floor(runtimeSeconds)
      : (Number.isFinite(runtimeMinutes) && runtimeMinutes > 0 ? Math.floor(runtimeMinutes * 60) : undefined),
    poster: one("poster") || undefined,
    fanart: one("fanart") || undefined,
  };
}

function resolveNfoPath(dir: string, value?: string): string | undefined {
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value) || value.startsWith("/")) return value;
  return joinPath(dir, value);
}

async function upsertItem(
  env: Env,
  libraryId: number,
  values: {
    title: string;
    type: string;
    strmPath: string;
    strmUrl?: string;
    poster?: string;
    fanart?: string;
    plot?: string;
    year?: string;
    genres?: string;
    tags?: string;
    runtime?: number;
    size?: number;
    mtime?: number;
    seriesId?: number | null;
    seasonNumber?: number | null;
    episodeNumber?: number | null;
    parentId?: number | null;
  },
): Promise<number> {
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO items
      (library_id, title, type, strm_path, strm_url, poster, fanart, plot, year, genres, tags,
       runtime, size, mtime, series_id, season_number, episode_number, parent_id, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
     ON CONFLICT(library_id, strm_path) DO UPDATE SET
       title = excluded.title,
       type = excluded.type,
       strm_url = COALESCE(excluded.strm_url, items.strm_url),
       poster = COALESCE(NULLIF(excluded.poster, ''), items.poster),
       fanart = COALESCE(NULLIF(excluded.fanart, ''), items.fanart),
       plot = COALESCE(NULLIF(excluded.plot, ''), items.plot),
       year = COALESCE(NULLIF(excluded.year, ''), items.year),
       genres = COALESCE(NULLIF(excluded.genres, ''), items.genres),
       tags = COALESCE(NULLIF(excluded.tags, ''), items.tags),
       runtime = CASE WHEN excluded.runtime > 0 THEN excluded.runtime ELSE items.runtime END,
       size = CASE WHEN excluded.size > 0 THEN excluded.size ELSE items.size END,
       mtime = excluded.mtime,
       series_id = excluded.series_id,
       season_number = excluded.season_number,
       episode_number = excluded.episode_number,
       parent_id = excluded.parent_id,
       updated_at = excluded.updated_at`,
  ).bind(
    libraryId,
    values.title,
    values.type,
    values.strmPath,
    values.strmUrl ?? null,
    values.poster ?? null,
    values.fanart ?? null,
    values.plot ?? null,
    values.year ?? null,
    values.genres ?? null,
    values.tags ?? null,
    values.runtime ?? 0,
    values.size ?? 0,
    values.mtime ?? 0,
    values.seriesId ?? null,
    values.seasonNumber ?? null,
    values.episodeNumber ?? null,
    values.parentId ?? null,
    now,
  ).run();
  const row = await env.DB.prepare("SELECT id FROM items WHERE library_id = ?1 AND strm_path = ?2")
    .bind(libraryId, values.strmPath).first<{ id: number }>();
  if (!row) throw new Error("写入媒体项失败");
  return row.id;
}

/** 预告片/花絮类目录：标准 Emby 里这些不产生独立条目，而是挂在父条目上 */
const EXTRA_DIRS = new Set([
  "trailers", "trailer", "extras", "extra", "featurettes", "featurette",
  "behind the scenes", "deleted scenes", "interviews", "scenes", "samples",
  "shorts", "other", "specials-features", "bonus",
]);

/** 若路径里含预告片/花絮目录，返回其父目录；否则 null */
function extraParentOf(path: string): string | null {
  const segs = path.split("/").filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i--) {
    if (EXTRA_DIRS.has(segs[i].toLowerCase())) {
      return "/" + segs.slice(0, i).join("/");
    }
  }
  return null;
}

/** 文件名本身像预告片：xxx-trailer.strm / xxx.trailer.strm / trailer.strm */
function isTrailerFile(name: string): boolean {
  return /(?:^|[.\s_-])trailer(?:[.\s_-]|$)/i.test(name.replace(/\.strm$/i, ""));
}

async function scanDirectory(
  env: Env,
  library: LibraryRow,
  alist: Alist,
  dir: string,
  skip: number,
  queue: QueueItem[],
): Promise<number> {
  const { entries } = await alist.list(dir, 1, 1000);
  const nfoMap = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.is_dir && /\.nfo$/i.test(entry.name)) {
      nfoMap.set(entry.name.toLowerCase(), joinPath(dir, entry.name));
    }
  }
  const images = entries.filter((e) => !e.is_dir && /\.(jpg|jpeg|png|webp)$/i.test(e.name));
  const poster = images.find((e) => /^poster\.(jpg|jpeg|png|webp)$/i.test(e.name))
    || images.find((e) => /-poster\./i.test(e.name));
  const fanart = images.find((e) => /^(fanart|backdrop)\.(jpg|jpeg|png|webp)$/i.test(e.name))
    || images.find((e) => /-fanart\./i.test(e.name));
  const posterPath = poster ? joinPath(dir, poster.name) : undefined;
  const fanartPath = fanart ? joinPath(dir, fanart.name) : undefined;

  // 同一目录可能有多部片子：优先匹配 <片名>-poster.jpg / <片名>-fanart.jpg
  const findAsset = (base: string, kind: "poster" | "fanart"): string | undefined => {
    const titleBase = base.replace(/[.\s_-]*(?:19|20)\d{2}.*$/i, "").trim();
    const bases = [base, titleBase].filter(Boolean);
    for (const candidateBase of bases) {
      const lower = candidateBase.toLowerCase();
      const candidates = [
        `${lower}-${kind}`,
        `${lower}.${kind}`,
        `${lower}_${kind}`,
      ];
      for (const image of images) {
        const name = image.name.toLowerCase();
        const stem = name.replace(/\.(jpg|jpeg|png|webp)$/i, "");
        if (candidates.includes(stem)) return joinPath(dir, image.name);
      }
    }
    return undefined;
  };

  // 只有第一次处理该目录时才把子目录入队；后续 skip 分页不再重复入队
  if (skip === 0) {
    for (const entry of entries) {
      if (entry.is_dir) queue.push({ path: joinPath(dir, entry.name), skip: 0 });
    }
  }

  const files = entries.filter((entry) => !entry.is_dir && /\.strm$/i.test(entry.name));
  const batch = files.slice(skip, skip + 2);
  let scanned = 0;

  const readNfo = async (path: string | undefined): Promise<NfoMeta> => {
    if (!path) return {};
    try {
      return parseNfo(await alist.readText(path));
    } catch {
      return {};
    }
  };

  const tvShowDir = (() => {
    const parts = dir.split("/").filter(Boolean);
    const idx = parts.findIndex((part) => /^(?:Season|S)\s*\d+$/i.test(part));
    return idx > 0 ? `/${parts.slice(0, idx).join("/")}` : dir;
  })();
  const seriesMeta = library.type === "tvshows" ? await readNfo(nfoMap.get("tvshow.nfo") || joinPath(tvShowDir, "tvshow.nfo")) : {};
  const seasonMeta = library.type === "tvshows" ? await readNfo(nfoMap.get("season.nfo")) : {};

  // 剧集海报通常在剧集根目录，而不是 Season 目录
  let seriesPosterPath = posterPath;
  let seriesFanartPath = fanartPath;
  if (library.type === "tvshows" && tvShowDir !== dir) {
    try {
      const { entries: rootEntries } = await alist.list(tvShowDir, 1, 1000);
      const rootImages = rootEntries.filter((e) => !e.is_dir && /\.(jpg|jpeg|png|webp)$/i.test(e.name));
      const rootPoster = rootImages.find((e) => /^poster\.(jpg|jpeg|png|webp)$/i.test(e.name))
        || rootImages.find((e) => /-poster\./i.test(e.name));
      const rootFanart = rootImages.find((e) => /^(fanart|backdrop)\.(jpg|jpeg|png|webp)$/i.test(e.name))
        || rootImages.find((e) => /-fanart\./i.test(e.name));
      if (rootPoster) seriesPosterPath = joinPath(tvShowDir, rootPoster.name);
      if (rootFanart) seriesFanartPath = joinPath(tvShowDir, rootFanart.name);
    } catch {
      // 根目录读不到就继续用当前目录的图
    }
  }

  for (const entry of batch) {
    const full = joinPath(dir, entry.name);
    let url: string | undefined;
    try {
      const content = await alist.readText(full);
      url = content.split(/\r?\n/).map((line) => line.trim()).find((line) => /^https?:\/\//i.test(line));
    } catch {
      // 单个 strm 失败不应中断整个扫描
    }

    // 预告片 / 花絮：标准 Emby 里不作为独立媒体，挂到父条目的 trailer 上
    const extraParent = extraParentOf(full) || (isTrailerFile(entry.name) ? dir : null);
    if (extraParent) {
      scanned += 1;
      if (url) {
        try {
          await env.DB.prepare(
            `UPDATE items SET trailer = ?1
              WHERE id = (SELECT id FROM items WHERE strm_path LIKE ?2 AND type IN ('Movie','Series') ORDER BY id LIMIT 1)`,
          ).bind(url, `${extraParent}/%`).run();
        } catch { /* 父条目还没入库时忽略 */ }
      }
      continue;
    }

    const base = entry.name.replace(/\.strm$/i, "").toLowerCase();
    const titleBase = base.replace(/[.\s_-]*(?:19|20)\d{2}.*$/i, "").trim();
    const nfoPath = nfoMap.get(`${base}.nfo`)
      || (titleBase ? nfoMap.get(`${titleBase}.nfo`) : undefined)
      || nfoMap.get("movie.nfo");
    const meta = await readNfo(nfoPath);
    const itemPoster = findAsset(base, "poster") || posterPath;
    const itemFanart = findAsset(base, "fanart") || fanartPath;
    const metaPoster = resolveNfoPath(dir, meta.poster) || itemPoster;
    const metaFanart = resolveNfoPath(dir, meta.fanart) || itemFanart;

    if (library.type === "movies") {
      await upsertItem(env, library.id, {
        title: meta.title || cleanTitle(entry.name),
        type: "Movie",
        strmPath: full,
        strmUrl: url,
        poster: metaPoster,
        fanart: metaFanart,
        plot: meta.plot,
        year: meta.year || yearFromName(entry.name),
        genres: meta.genres,
        tags: meta.tags,
        runtime: meta.runtime,
        size: entry.size,
        mtime: entry.modified && Number.isFinite(Date.parse(entry.modified))
          ? Math.floor(Date.parse(entry.modified) / 1000)
          : nowSec(),
      });
    } else {
      const parsed = parseEpisode(entry.name);
      const series = seriesFromPath(full);
      const seasonNumber = parsed?.season ?? series.season;
      const episodeNumber = parsed?.episode ?? 0;
      const seriesId = await upsertItem(env, library.id, {
        title: seriesMeta.title || series.title,
        type: "Series",
        strmPath: `series:${series.title}`,
        poster: resolveNfoPath(tvShowDir, seriesMeta.poster) || seriesPosterPath,
        fanart: resolveNfoPath(tvShowDir, seriesMeta.fanart) || seriesFanartPath,
        plot: seriesMeta.plot,
        year: seriesMeta.year,
        genres: seriesMeta.genres,
        tags: seriesMeta.tags,
      });
      const seasonId = await upsertItem(env, library.id, {
        title: seasonMeta.title || `Season ${seasonNumber}`,
        type: "Season",
        strmPath: `season:${series.title}:${seasonNumber}`,
        seriesId,
        parentId: seriesId,
        seasonNumber,
        poster: resolveNfoPath(dir, seasonMeta.poster) || posterPath,
        fanart: resolveNfoPath(dir, seasonMeta.fanart) || fanartPath,
        plot: seasonMeta.plot,
        year: seasonMeta.year,
        genres: seasonMeta.genres,
        tags: seasonMeta.tags,
      });
      await upsertItem(env, library.id, {
        title: meta.title || cleanTitle(entry.name),
        type: "Episode",
        strmPath: full,
        strmUrl: url,
        poster: metaPoster,
        fanart: metaFanart,
        plot: meta.plot,
        year: meta.year || yearFromName(entry.name),
        genres: meta.genres,
        tags: meta.tags,
        runtime: meta.runtime,
        size: entry.size,
        mtime: entry.modified && Number.isFinite(Date.parse(entry.modified))
          ? Math.floor(Date.parse(entry.modified) / 1000)
          : nowSec(),
        seriesId,
        parentId: seasonId,
        seasonNumber,
        episodeNumber,
      });
    }
    scanned += 1;
  }
  if (skip + batch.length < files.length) {
    queue.unshift({ path: dir, skip: skip + batch.length });
  }
  return scanned;
}

export async function createScan(env: Env, libraryId: number): Promise<number> {
  const library = await env.DB.prepare("SELECT * FROM libraries WHERE id = ?1")
    .bind(libraryId).first<LibraryRow>();
  if (!library) throw new Error("媒体库不存在");
  // 多目录：paths 里有多少个目录就排多少个初始任务
  let paths: string[] = [];
  try {
    const arr = JSON.parse(String(library.paths || "[]"));
    if (Array.isArray(arr)) paths = arr.map((x) => String(x)).filter(Boolean);
  } catch { /* 不是 JSON 就走单目录 */ }
  if (!paths.length) paths = [library.path];
  const queue = paths.map((p) => ({ path: p, skip: 0 }));
  const job = await env.DB.prepare(
    `INSERT INTO scan_jobs (library_id, queue, status, scanned, total, updated_at)
     VALUES (?1, ?2, 'running', 0, 0, ?3)`,
  ).bind(libraryId, JSON.stringify(queue), nowSec()).run();
  return job.meta.last_row_id;
}

export async function stepScan(env: Env, jobId: number): Promise<ScanJob | null> {
  const job = await env.DB.prepare("SELECT * FROM scan_jobs WHERE id = ?1")
    .bind(jobId).first<ScanJob>();
  if (!job) return null;
  if (job.status === "done" || job.status === "error") return job;

  const library = await env.DB.prepare("SELECT * FROM libraries WHERE id = ?1")
    .bind(job.library_id).first<LibraryRow>();
  if (!library) return job;

  const alist = await Alist.fromEnv(env);
  const queue = parseQueue(job.queue);
  let scanned = job.scanned;
  let processedDirs = 0;
  let error = job.error;

  try {
    // 每个目录最多读 2 个 strm；TV 一项会写 Series/Season/Episode，避免 CPU/子请求超限
    while (queue.length > 0 && processedDirs < 1) {
      const item = queue.shift()!;
      scanned += await scanDirectory(env, library, alist, item.path, item.skip, queue);
      processedDirs += 1;
    }
    const status = queue.length === 0 ? "done" : "running";
    await env.DB.prepare(
      "UPDATE scan_jobs SET queue = ?1, status = ?2, scanned = ?3, updated_at = ?4 WHERE id = ?5",
    ).bind(JSON.stringify(queue), status, scanned, nowSec(), job.id).run();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    await env.DB.prepare(
      "UPDATE scan_jobs SET status = 'error', error = ?1, updated_at = ?2 WHERE id = ?3",
    ).bind(error, nowSec(), job.id).run();
  }

  return env.DB.prepare("SELECT * FROM scan_jobs WHERE id = ?1").bind(job.id).first<ScanJob>();
}
