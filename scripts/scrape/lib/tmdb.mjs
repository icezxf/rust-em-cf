/**
 * TMDB 客户端：按片名+年份搜电影/剧集，取元数据。
 * 密钥从 scrape_config.sources.tmdb 传入（页面里填的那份）。
 */
const BASE = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p/original";

function key(k) {
  const v = String(k || process.env.TMDB_API_KEY || "").trim();
  if (!v) throw new Error("缺少 TMDB API Key（在刮削页「数据源密钥」里填）");
  return v;
}

async function get(path, params, apiKey, { retries = 2 } = {}) {
  const q = new URLSearchParams({ api_key: apiKey, language: "zh-CN", include_adult: "false", ...params });
  let last = "";
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(`${BASE}${path}?${q}`, { signal: AbortSignal.timeout(25000) });
      if (r.status === 429) { last = "限流"; await new Promise((s) => setTimeout(s, 1500 * (i + 1))); continue; }
      if (!r.ok) { last = `HTTP ${r.status}`; continue; }
      return await r.json();
    } catch (e) { last = e instanceof Error ? e.message : String(e); }
    await new Promise((s) => setTimeout(s, 800 * (i + 1)));
  }
  throw new Error(`TMDB ${path} 失败: ${last}`);
}

/** 搜片：kind = movie | tv。返回选中条目 + 详情 */
/** 按 TMDB ID 直查详情（文件名里带 {tmdbid-123} 时用，省一次搜索且不会错配） */
export async function findTitleById({ apiKey, kind, id }) {
  const type = kind === "tv" ? "tv" : "movie";
  const tmdbId = Number(id);
  if (!tmdbId) return null;
  try {
    const detail = await get(`/${type}/${tmdbId}`, { append_to_response: "credits,images,external_ids", include_image_language: "null,en,zh,ja" }, apiKey);
    if (!detail || detail.success === false) return null;
    return toMeta(type, detail, detail);
  } catch { return null; }
}

/**
 * 生成 TMDB 搜索词候选：中文剧名常带全角副标题（「权力的游戏前传：龙族」），
 * 直接拿去 zh-CN 搜索会 0 结果。依次尝试：原文 → 冒号转空格 → 只取副标题。
 */
export function titleSearchVariants(title) {
  const raw = String(title || "").trim();
  const out = [
    raw,
    raw.replace(/[：:]\s*/g, " ").trim(),                     // 全角/半角冒号转空格
    raw.replace(/^[^：:]+[：:]\s*/, "").trim(),               // 只取冒号后的副标题（龙族）
  ];
  // 「H黑镜」这类前缀单个拉丁字母（站名/画质标签）：直接搜 0 结果，去掉再试（→ 黑镜）
  if (/^[A-Za-z][\u4e00-\u9fff]/.test(raw)) out.push(raw.replace(/^[A-Za-z]\s*/, "").trim());
  // 「斯巴达克斯 亚述家族」这种官方副标题带空格：TMDB 中文名常无空格，追加去空格候选
  const compact = raw.replace(/\s+/g, "");
  if (compact && compact !== raw && /[\u4e00-\u9fff]/.test(compact)) out.push(compact);
  // 中文剧名带季号（「龙之家族 第三季（2026）」→ 追加「龙之家族」，TMDB 搜带季号 0 结果）
  const seasonTail = /(\s*(?:第\s*(?:\d+|[一二三四五六七八九十]+)\s*季|Season\s*\d{1,2}))(?=\s|$|[（(])/gi;
  const noSeason = raw.replace(seasonTail, "").replace(/[\s（(]+$/g, "").trim();
  if (noSeason && noSeason !== raw) out.push(noSeason);
  return [...new Set(out)].filter(Boolean);
}

export async function findTitle({ apiKey, kind, title, year }) {
  const type = kind === "tv" ? "tv" : "movie";
  // QMS SearchMovie 传 includeAdult=true；TMDB 默认 false 会漏掉部分条目
  const variants = titleSearchVariants(title);
  let results = [];
  let usedQuery = variants[0] || "";
  const search = async (q, lang, withYear = true) => {
    const params = { query: q, include_adult: "true", language: lang };
    if (year && withYear) params[type === "tv" ? "first_air_date_year" : "year"] = String(year);
    const data = await get(`/search/${type}`, params, apiKey);
    return data?.results || [];
  };
  for (const q of variants) {
    results = await search(q, "zh-CN");
    if (!results.length && year) results = await search(q, "zh-CN", false); // 年份不准 → 去掉再搜
    if (!results.length) results = await search(q, "en-US");                // 中文搜不到 → 英文官方名
    if (!results.length && year) results = await search(q, "en-US", false);
    if (results.length) { usedQuery = q; break; }
  }
  if (!results.length) return null;

  const score = (r) => {
    const name = r.title || r.name || "";
    const rYear = String(r.release_date || r.first_air_date || "").slice(0, 4);
    let s = 0;
    const qi = String(usedQuery || variants[0] || "");
    const qn = qi.replace(/[\s:：]/g, "").toLowerCase();
    const nn = name.replace(/[\s:：]/g, "").toLowerCase();
    if (name === qi || nn === qn) s += 100;
    else if (qi && (name.includes(qi) || qi.includes(name))) s += 60;
    // 标题包含关系时，副标题/特辑/纪录类条目应明显低于正片（实测「龙之家族」被
    // 「龙之家族：幕后特辑」截胡：两者都给 60，特辑靠 popularity 胜出）
    if (qi && nn.includes(qn) && nn !== qn && /特辑|幕后|纪录|花絮|preview|special|behind/i.test(name)) s -= 60;
    if (year && rYear === String(year)) s += 40;
    else if (year && Math.abs(Number(rYear) - Number(year)) <= 1) s += 15;
    s += Math.min(20, Number(r.popularity || 0) / 10);
    return s;
  };
  results.sort((a, b) => score(b) - score(a));
  const hit = results[0];

  const detail = await get(`/${type}/${hit.id}`, { append_to_response: "credits,images,external_ids", include_image_language: "null,en,zh,ja" }, apiKey);
  return toMeta(type, detail, hit);
}

function toMeta(type, d, hit) {
  const isTv = type === "tv";
  const genres = (d.genres || []).map((g) => g.name);
  // 二级分类规则要按 TMDB 流派 ID / 语言 / 国家匹配（对齐 QMS 的 MovieCategory/TvShowCategory）
  const genreIds = (d.genres || []).map((g) => Number(g.id)).filter(Boolean);
  const countries = ((d.origin_country && d.origin_country.length) ? d.origin_country
    : (d.production_countries || []).map((x) => x.iso_3166_1)).filter(Boolean);
  const cast = ((d.credits && d.credits.cast) || []).slice(0, 15)
    .map((c) => ({ name: c.name, role: c.character || "", thumb: c.profile_path ? IMG + c.profile_path : "", tmdbId: String(c.id || "") }));
  const crew = ((d.credits && d.credits.crew) || []);
  const directors = crew.filter((c) => c.job === "Director").map((c) => c.name);
  const director = directors.join(" / ");
  const backdrops = ((d.images && d.images.backdrops) || []).map((i) => IMG + i.file_path);
  // images.backdrops 可能为空，但详情里的 backdrop_path 通常有 —— QMS 用的就是它
  if (!backdrops.length && d.backdrop_path) backdrops.push(IMG + d.backdrop_path);
  const posters = ((d.images && d.images.posters) || []).map((i) => IMG + i.file_path);
  return {
    source: "TMDB",
    tmdbId: String(d.id || ""),
    imdbId: String((d.external_ids && d.external_ids.imdb_id) || ""),
    title: isTv ? (d.name || "") : (d.title || ""),
    originalTitle: isTv ? (d.original_name || "") : (d.original_title || ""),
    plot: d.overview || "",
    tagline: d.tagline || "",
    date: isTv ? (d.first_air_date || "") : (d.release_date || ""),
    runtime: isTv ? (Number((d.episode_run_time || [])[0]) || 0) * 60 : (Number(d.runtime) || 0) * 60,
    rating: Number(d.vote_average) || 0,
    genres,
    genreIds,
    countries,
    tags: [],  // 标准 Emby：TMDB genres 是正式类型，不是 tag；TMDB 无自由标签
    actors: cast.map((c) => c.name),
    cast,
    director,
    directors,
    studio: ((d.production_companies || [])[0] || {}).name || "",
    country: ((d.production_countries || [])[0] || {}).iso_3166_1 || "",
    language: String(d.original_language || ""),
    poster: d.poster_path ? IMG + d.poster_path : (posters[0] || ""),
    posters,
    logos: ((d.images && d.images.logos) || []).map((i) => IMG + i.file_path),
    fanart: backdrops[0] || "",
    backdrops,
    collection: (d.belongs_to_collection && d.belongs_to_collection.name) || "",
    votes: Number(d.vote_count) || 0,
    seasons: isTv ? (d.number_of_seasons || 0) : 0,
    episodes: isTv ? (d.number_of_episodes || 0) : 0,
    popularity: Number((hit && hit.popularity) || d.popularity || 0),
  };
}

/** 季海报：/tv/{id}/season/{n}/images → 第一张 poster */
export async function seasonPoster({ apiKey, tvId, season }) {
  try {
    // 必须指定 include_image_language：通用 get() 默认带 language=zh-CN，
    // TMDB 的 /season/{n}/images 会按语言过滤海报，冷门剧中文海报为 0 → 季海报永远拿不到
    // （实测黑暗之心 S1/S2：不带 language 有 3/2 张，带 zh-CN 则 0 张）。
    const d = await get(`/tv/${tvId}/season/${Number(season) || 1}/images`, { include_image_language: "null,en,zh,ja" }, apiKey, { retries: 1 });
    const list = (d && d.posters) || [];
    return list.length ? IMG + list[0].file_path : "";
  } catch { return ""; }
}

/** 单集详情：/tv/{id}/season/{n}/episode/{e} */
export async function episodeDetail({ apiKey, tvId, season, episode }) {
  try {
    const d = await get(`/tv/${tvId}/season/${Number(season) || 1}/episode/${Number(episode) || 1}`,
      { append_to_response: 'credits' }, apiKey, { retries: 1 });
    const still = d.still_path ? IMG + d.still_path : '';
    return {
      title: String(d.name || ''),
      plot: String(d.overview || ''),
      airDate: String(d.air_date || ''),
      runtime: Number(d.runtime) || 0,
      rating: Number(d.vote_average) || 0,
      still,
      cast: ((d.credits && d.credits.cast) || []).slice(0, 10)
        .map((c) => ({ name: c.name, role: c.character || '', thumb: c.profile_path ? IMG + c.profile_path : '' })),
    };
  } catch { return null; }
}

/** 季详情：简介、评分、播出日期（写 season.nfo 用） */
export async function seasonDetail({ apiKey, tvId, season }) {
  if (!apiKey || !tvId) return null;
  try {
    const j = await jget(`https://api.themoviedb.org/3/tv/${tvId}/season/${season}?api_key=${apiKey}&language=zh-CN`);
    return { plot: j.overview || '', rating: Number(j.vote_average) || 0, airDate: j.air_date || '', episodes: j.episodes || [] };
  } catch { return null; }
}
