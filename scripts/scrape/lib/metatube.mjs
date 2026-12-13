/** MetaTube provider（面板填服务器地址；QMS 同接口 /v1/movies/search、/v1/movies/{id}） */
const cache = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastReq = 0;

import { isJapanese, containsChinese } from './av-meta.mjs';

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
    // QMS metatube.go:100 用 /v1/movies/{provider}/{id}（ProviderID = provider + "/" + id）。
    // 只传 id 会 404，拿不到 preview_video_url / preview_images。
    const detailPaths = [];
    if (hit.provider && hit.id) detailPaths.push(`${encodeURIComponent(hit.provider)}/${encodeURIComponent(hit.id)}`);
    if (hit.id) detailPaths.push(encodeURIComponent(hit.id));
    for (const dp of detailPaths) {
      const d = await fetch(`${base}/v1/movies/${dp}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000),
      }).catch(() => null);
      if (d && d.ok) { detail = (await d.json().catch(() => null))?.data || null; break; }
    }
    const d = detail || {};
    const poster = pick(d.big_thumb_url, d.thumb_url, hit.big_thumb_url, hit.thumb_url);
    const fanart = pick(d.big_cover_url, d.cover_url, d.backdrop_url, hit.big_cover_url, hit.cover_url);
    const out = {
      // QMS metatube.go:143：HasChinese = 标题非日文且含中文 —— merge 的中文优先排序靠它
      hasChinese: !isJapanese(String(pick(d.title, hit.title) || '')) && containsChinese(String(pick(d.title, hit.title) || '')),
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
      // 剧照：QMS 用 preview_images 作为 extrafanart 来源
      // QMS sourceImagePriority：正式封面(poster/fanart)优先于剧照(preview_images)。
      // 以前把 preview_images 放最前、cover 放最后 → classifyImages 遍历时第一张剧照就占了
      // fanart 位，真正的高清封面(fanart=cover_url)排在最后永远轮不到（实测 DLDSS-289：
      // fanart 错选 900x677 剧照而非 1200x806 官方封面）。现在正式图在前。
      images: [
        poster,
        fanart,
        ...(Array.isArray(d.preview_images) ? d.preview_images : []),
        ...(Array.isArray(hit.preview_images) ? hit.preview_images : []),
      ].filter(Boolean),
      // 厂商官网（QMS: homepage；VR 封面兜底会用）
      urls: [pick(d.homepage, hit.homepage)].filter(Boolean),
      // 预告片：MetaTube 的字段是 preview_video_url（QMS metatube.go:53 同名字段）
      trailer: pick(d.preview_video_url, d.preview_video, hit.preview_video_url, d.trailer, d.trailer_url),
      // 评分只认 JavDB（用户口径），这里不带 score
      source: 'MetaTube',
    };
    cache.set(key, out);
    return out;
  } catch { return null; }
}
