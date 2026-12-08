/**
 * 豆瓣评分（不依赖已关闭的 v2 API）
 *   ① movie.douban.com/j/subject_suggest?q=标题 → 取 subject id
 *   ② 抓 https://movie.douban.com/subject/{id}/ 页面解析评分
 *   ③ 若配置了 DOUBAN_API_KEY，则优先走 v2 API（QMS 的做法）
 * 任一步失败返回 null（评分回退 TMDB），不影响刮削。
 *
 * 三个公开函数（电影 / 季 / 剧集）共用下面的 suggest / ratingOf / tvItemByImdb，
 * 不要再各写一遍「搜索 → 取分」流程。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const TV_API = () => String(process.env.DOUBAN_TV_API || 'https://douban-idatabase.kfstorm.com').replace(/\/+$/, '');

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

/** subject_suggest：返回候选数组（失败返回空数组） */
async function suggest(keyword) {
  if (!keyword) return [];
  const sug = await get(`https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(keyword)}`, { json: true }).catch(() => null);
  return Array.isArray(sug) ? sug : [];
}

/** 取某个 subject 的评分：rexxar 优先，网页兜底 */
async function ratingOf(subjectId) {
  const rv = await rexxarRating(subjectId).catch(() => 0);
  if (rv > 0) return rv;
  const html = await get(`https://movie.douban.com/subject/${encodeURIComponent(subjectId)}/`).catch(() => null);
  return pickFromHtml(html);
}

/** 剧集：IMDb → 第三方豆瓣映射库（QMS GetTVRatingByImdb 同口径） */
async function tvItemByImdb(imdbId) {
  const id = String(imdbId || '').trim();
  if (!id) return null;
  const r = await fetch(`${TV_API()}/api/item?imdb_id=${encodeURIComponent(id)}`, {
    headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!r || !r.ok) return null;
  const list = await r.json().catch(() => null);
  const hit = Array.isArray(list) ? list[0] : null;
  const rating = Number(hit && hit.rating) || 0;
  if (rating <= 0) return null;
  return { rating, doubanId: String(hit.douban_id || ''), title: String(hit.douban_title || '') };
}

const CN_NUM = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
function seasonCn(n) {
  const v = Number(n) || 1;
  if (v <= 10) return `第${CN_NUM[v]}季`;
  if (v < 20) return `第十${CN_NUM[v - 10]}季`;
  return `第${v}季`;
}
const stripSeason = (t) => String(t || '').replace(/\s*第[^\s]*季\s*$/, '').trim();

/** 电影：有 DOUBAN_API_KEY + imdbId 时走官方 v2，否则按标题搜 */
export async function doubanRating({ imdbId, title }) {
  const apiKey = String(process.env.DOUBAN_API_KEY || '').trim();
  if (apiKey && imdbId) {
    const d = await get(`https://api.douban.com/v2/movie/imdb/${encodeURIComponent(imdbId)}?apikey=${apiKey}`, { json: true }).catch(() => null);
    const r = Number(d && d.rating && d.rating.average);
    if (r > 0) return { rating: r, subjectId: String(d.id || '') };
  }
  if (!title) return null;
  const hit = (await suggest(title)).find((x) => x && x.id);
  if (!hit) return null;
  const rating = await ratingOf(hit.id);
  return rating > 0 ? { rating, subjectId: String(hit.id) } : null;
}

/** 季评分（QMS GetSeasonRatingByTitle）：搜「剧名 第N季」→ douban_id → 评分 */
export async function doubanSeasonRating({ title, originalTitle, tvDoubanTitle, season }) {
  const s = seasonCn(season);
  const bases = new Set();
  for (const t of [tvDoubanTitle, title, originalTitle]) { const b = stripSeason(t); if (b) bases.add(b); }
  for (const base of bases) {
    const hit = (await suggest(`${base} ${s}`)).find((x) => x && x.id && String(x.title || '').includes(s));
    if (!hit) continue;
    // 第三方豆瓣库支持按 douban_id 直接查（比网页稳）
    try {
      const r = await fetch(`${TV_API()}/api/item?douban_id=${encodeURIComponent(hit.id)}`, {
        headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000),
      });
      const j = r.ok ? await r.json() : null;
      const v = Number(j && j[0] && j[0].rating) || 0;
      if (v > 0) return { rating: v, subjectId: String(hit.id) };
    } catch { /* 落网页兜底 */ }
    const rating = await ratingOf(hit.id);
    if (rating > 0) return { rating, subjectId: String(hit.id) };
  }
  return null;
}

/** 剧集评分：IMDb → 第三方豆瓣映射库 */
export async function doubanTvRatingByImdb(imdbId) {
  return tvItemByImdb(imdbId);
}
