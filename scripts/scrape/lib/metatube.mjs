/** MetaTube provider（面板填服务器地址；QMS 同接口 /v1/movies/search、/v1/movies/{id}） */
const cache = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastReq = 0;

const norm = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const pick = (...v) => v.find((x) => x && String(x).trim()) || '';

export async function metatubeFind(code, server, { minIntervalMs = 3000 } = {}) {
  const base = String(server || '').replace(/\/+$/, '');
  const key = `${base}|${norm(code)}`;
  if (!base || !norm(code)) return null;
  if (cache.has(key)) return cache.get(key);
  const wait = Math.max(0, minIntervalMs - (Date.now() - lastReq));
  if (wait > 0) await sleep(wait);
  lastReq = Date.now();
  try {
    const r = await fetch(`${base}/v1/movies/search?q=${encodeURIComponent(code)}&fallback=true`, {
      headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const list = Array.isArray(j?.data) ? j.data : [];
    const hit = list.find((x) => norm(x.number) === norm(code)) || list[0];
    if (!hit) return null;
    let detail = null;
    if (hit.id) {
      const d = await fetch(`${base}/v1/movies/${encodeURIComponent(hit.id)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000),
      }).catch(() => null);
      if (d && d.ok) detail = (await d.json().catch(() => null))?.data || null;
    }
    const d = detail || {};
    const poster = pick(d.big_thumb_url, d.thumb_url, hit.big_thumb_url, hit.thumb_url);
    const fanart = pick(d.big_cover_url, d.cover_url, d.backdrop_url, hit.big_cover_url, hit.cover_url);
    const out = {
      code: pick(d.number, hit.number),
      title: pick(d.title, hit.title),
      plot: pick(d.summary, d.plot),
      date: pick(d.release_date, hit.release_date),
      runtime: Number(d.runtime) || 0,
      director: pick(d.director),
      studio: pick(d.maker, d.studio),
      label: pick(d.label, d.series),
      tags: Array.isArray(d.genres) ? d.genres : [],
      actors: (Array.isArray(d.actors) ? d.actors : []).map((n) => ({ name: String(n), thumb: '' })),
      poster,
      images: [poster, fanart].filter(Boolean),
      urls: Array.isArray(d.urls) ? d.urls : [],
      trailer: pick(d.trailer, d.trailer_url),
      // 日系评分只用 JavDB（用户口径），MetaTube 的 score 不参与评分
      source: 'MetaTube',
    };
    cache.set(key, out);
    return out;
  } catch { return null; }
}
