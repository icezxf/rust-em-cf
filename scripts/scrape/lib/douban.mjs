/**
 * 豆瓣评分（对齐 QMS internal/douban/douban.go）
 *   ① 有 IMDb ID → api.douban.com/v2/movie/imdb/{id}
 *   ② 兜底 → movie.douban.com/j/subject_suggest?q=标题 → api.douban.com/v2/movie/subject/{sid}
 * 失败返回 null（评分回退 TMDB），不影响整条刮削。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';

async function j(url, opts = {}) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) return null;
  try { return await r.json(); } catch { return null; }
}

/** 返回 { rating: number, subjectId: string } 或 null */
export async function doubanRating({ imdbId, title }) {
  if (imdbId) {
    const d = await j(`https://api.douban.com/v2/movie/imdb/${encodeURIComponent(imdbId)}`).catch(() => null);
    const r = Number(d && d.rating && d.rating.average);
    if (r > 0) return { rating: r, subjectId: String((d && d.id) || '') };
  }
  if (!title) return null;
  const sug = await j(`https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(title)}`).catch(() => null);
  const first = Array.isArray(sug) ? sug.find((x) => x && x.id) : null;
  if (!first) return null;
  const d = await j(`https://api.douban.com/v2/movie/subject/${encodeURIComponent(first.id)}`).catch(() => null);
  const r = Number(d && d.rating && d.rating.average);
  if (r > 0) return { rating: r, subjectId: String(first.id) };
  return null;
}
