/**
 * 豆瓣评分（不依赖已关闭的 v2 API）
 *   ① movie.douban.com/j/subject_suggest?q=标题 → 取 subject id
 *   ② 抓 https://movie.douban.com/subject/{id}/ 页面解析评分
 *   ③ 若配置了 DOUBAN_API_KEY，则优先走 v2 API（QMS 的做法）
 * 任一步失败返回 null（评分回退 TMDB），不影响刮削。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

/** 移动端 rexxar 接口：无需 apikey，返回 rating.value */
async function rexxarRating(subjectId) {
  const r = await fetch(`https://m.douban.com/rexxar/api/v2/movie/${encodeURIComponent(subjectId)}`, {
    headers: { 'User-Agent': MUA, Referer: `https://m.douban.com/movie/subject/${subjectId}/` },
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!r || !r.ok) return 0;
  const j = await r.json().catch(() => null);
  const v = j && j.rating ? Number(j.rating.value ?? j.rating.average ?? 0) : 0;
  return Number.isFinite(v) ? v : 0;
}

async function get(url, { json = false } = {}) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(15000),
    redirect: 'follow',
  });
  if (!r.ok) return null;
  return json ? r.json().catch(() => null) : r.text();
}

function pickFromHtml(html) {
  if (!html) return 0;
  const m = html.match(/property="v:average"[^>]*>\s*([\d.]+)/)
    || html.match(/"ratingValue"\s*:\s*"?([\d.]+)/)
    || html.match(/<strong class="ll rating_num"[^>]*>\s*([\d.]+)/);
  return m ? Number(m[1]) || 0 : 0;
}

/** 返回 { rating, subjectId } 或 null */
export async function doubanRating({ imdbId, title }) {
  const apiKey = String(process.env.DOUBAN_API_KEY || '').trim();

  // ① 有 key 走官方 v2（与 QMS 一致）
  if (apiKey && imdbId) {
    const d = await get(`https://api.douban.com/v2/movie/imdb/${encodeURIComponent(imdbId)}?apikey=${apiKey}`, { json: true }).catch(() => null);
    const r = Number(d && d.rating && d.rating.average);
    if (r > 0) return { rating: r, subjectId: String(d.id || '') };
  }

  if (!title) return null;

  // ② 搜 suggest 拿 subject id
  const sug = await get(`https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(title)}`, { json: true }).catch(() => null);
  const list = Array.isArray(sug) ? sug : [];
  const hit = list.find((x) => x && x.id) || null;
  if (!hit) return null;

  // ③ 移动端 rexxar 接口（无需 key）
  const rv = await rexxarRating(hit.id).catch(() => 0);
  if (rv > 0) return { rating: rv, subjectId: String(hit.id) };

  // ④ 兜底：抓网页解析（常有反爬，成功则用）
  const html = await get(`https://movie.douban.com/subject/${encodeURIComponent(hit.id)}/`).catch(() => null);
  const rating = pickFromHtml(html);
  if (rating > 0) return { rating, subjectId: String(hit.id) };
  return null;
}

const CN_NUM = ['零','一','二','三','四','五','六','七','八','九','十'];
function seasonCn(n) {
  const v = Number(n) || 1;
  if (v <= 10) return `第${CN_NUM[v]}季`;
  if (v < 20) return `第十${CN_NUM[v - 10]}季`;
  return `第${v}季`;
}

/**
 * 季评分（QMS GetSeasonRatingByTitle 口径）：
 * 搜「剧名 第N季」→ 命中带季名的条目 → 取豆瓣评分。取不到返回 null（回退 TMDB）。
 */
export async function doubanSeasonRating({ title, originalTitle, tvDoubanTitle, season }) {
  const s = seasonCn(season);
  const strip = (t) => String(t || '').replace(/\s*第[^\s]*季\s*$/,'').trim();
  const bases = new Set();
  for (const t of [tvDoubanTitle, title, originalTitle]) { const b = strip(t); if (b) bases.add(b); }
  const host = String(process.env.DOUBAN_TV_API || 'https://douban-idatabase.kfstorm.com').replace(/\/+$/, '');
  for (const base of bases) {
    const sug = await get(`https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(`${base} ${s}`)}`, { json: true }).catch(() => null);
    const list = Array.isArray(sug) ? sug : [];
    const hit = list.find((x) => x && x.id && String(x.title || '').includes(s));
    if (!hit) continue;
    // QMS 用的第三方豆瓣库支持按 douban_id 查，直接拿季评分
    const api = await fetch(`${host}/api/item?douban_id=${encodeURIComponent(hit.id)}`, {
      headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000),
    }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const r0 = Number(api && api[0] && api[0].rating) || 0;
    if (r0 > 0) return { rating: r0, subjectId: String(hit.id) };
    const rv = await rexxarRating(hit.id).catch(() => 0);
    if (rv > 0) return { rating: rv, subjectId: String(hit.id) };
    const html = await get(`https://movie.douban.com/subject/${encodeURIComponent(hit.id)}/`).catch(() => null);
    const r2 = pickFromHtml(html);
    if (r2 > 0) return { rating: r2, subjectId: String(hit.id) };
  }
  return null;
}

/**
 * 剧集豆瓣评分（QMS GetTVRatingByImdb 同口径）：
 * IMDb id → 第三方豆瓣映射服务（douban-idatabase）→ rating。
 */
export async function doubanTvRatingByImdb(imdbId) {
  const id = String(imdbId || '').trim();
  if (!id) return null;
  const host = String(process.env.DOUBAN_TV_API || 'https://douban-idatabase.kfstorm.com').replace(/\/+$/, '');
  const r = await fetch(`${host}/api/item?imdb_id=${encodeURIComponent(id)}`, {
    headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!r || !r.ok) return null;
  const list = await r.json().catch(() => null);
  const hit = Array.isArray(list) ? list[0] : null;
  const rating = Number(hit && hit.rating) || 0;
  if (rating <= 0) return null;
  return { rating, doubanId: String(hit.douban_id || ''), title: String(hit.douban_title || '') };
}
