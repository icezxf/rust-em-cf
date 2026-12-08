/** QMS Service.mergeResults 移植：多 provider 结果按 completeness / 中文优先择优 + 字段互补 */
import { zhActors } from './dict.mjs';

const boolInt = (b) => (b ? 1 : 0);
const norm = (s) => String(s || '').trim().replace(/[\s　]+/g, '').toLowerCase();
const normTag = (s) => norm(s).replace(/[・·]/g, '、');
const uniq = (arr) => [...new Set((arr || []).filter(Boolean))];

export function completeness(r = {}) {
  let s = 0;
  if (r.plot) s += 10;
  if (r.poster) s += 3;
  if (r.fanart) s += 3;
  if (r.images && r.images.length > 1) s += 5;   // PreviewImages
  if (r.director) s += 2;
  if (r.studio) s += 2;
  if (r.label) s += 1;
  if (r.series) s += 1;
  if (Number(r.rating) > 0) s += 2;
  if (r.trailer) s += 2;
  return s;
}

function sourcePriority(source = '') {
  const s = String(source);
  if (/^javstash/i.test(s)) return 1;
  if (/DMM|FANZA/i.test(s)) return 2;
  if (/JAV321/i.test(s)) return 3;
  if (/JavBus/i.test(s)) return 10;
  return 5;
}

/** 演员别名匹配（QMS aliasMatch + normalizeName） */
function actorMatch(a, b) {
  const an = norm(a?.name || typeof a === 'string' ? a : '');
  const bn = norm(b?.name || typeof b === 'string' ? b : '');
  if (an && an === bn) return true;
  const aa = (a?.aliases || []).map(norm), ba = (b?.aliases || []).map(norm);
  return aa.some((x) => x === bn) || ba.some((x) => x === an) || aa.some((x) => ba.includes(x));
}

/**
 * 合并多 provider 结果。
 * @param results 数组，每项 { ...meta, hasChinese?, source? }
 * @param preferChinese 默认 true（QMS 配置默认）
 */
export function mergeResults(results = [], preferChinese = true) {
  const list = (results || []).filter(Boolean);
  if (!list.length) return null;
  // QMS sortByChinese：先按中文优先，再按 completeness 降序（冒泡稳定）
  const sorted = list.map((r, i) => ({ r, i }));
  sorted.sort((a, b) => {
    if (preferChinese) {
      const ca = boolInt(a.r.hasChinese), cb = boolInt(b.r.hasChinese);
      if (cb !== ca) return cb - ca;
    }
    const d = completeness(b.r) - completeness(a.r);
    return d !== 0 ? d : a.i - b.i;
  });
  const best = { ...sorted[0].r };
  // 图片候选：所有源的 poster/fanart 都进，按来源优先级 + URL 去重
  const candidates = [];
  for (const { r } of sorted) {
    for (const u of [r.poster, r.fanart].filter(Boolean)) candidates.push({ url: u, p: sourcePriority(r.source) });
  }
  candidates.sort((a, b) => a.p - b.p);
  best.imageCandidates = uniq(candidates.map((x) => x.url));

  for (const { r } of sorted.slice(1)) {
    if (!best.plot && r.plot) best.plot = r.plot;
    if (!best.originalTitle && r.originalTitle) best.originalTitle = r.originalTitle;
    if (!best.fanart && r.fanart) best.fanart = r.fanart;
    if (!best.director && r.director) best.director = r.director;
    if (!best.studio && r.studio) best.studio = r.studio;
    if (!best.label && r.label) best.label = r.label;
    if (!best.series && r.series) best.series = r.series;
    if (!Number(best.rating) && Number(r.rating) > 0) best.rating = r.rating;
    if (!Number(best.votes) && Number(r.votes) > 0) best.votes = r.votes;
    if (!Number(best.runtime) && Number(r.runtime) > 0) best.runtime = r.runtime;
    if (!best.date && r.date) best.date = r.date;
    if (!best.trailer && r.trailer) best.trailer = r.trailer;
    best.images = uniq([...(best.images || []), ...(r.images || [])]);
    // 演员按别名合并补字段
    best.actors = Array.isArray(best.actors) ? best.actors : [];
    for (const a of (r.actors || [])) {
      const hit = best.actors.find((b) => actorMatch(b, a));
      if (!hit) { best.actors.push(a); continue; }
      if (!hit.thumb && a.thumb) hit.thumb = a.thumb;
      if (!hit.image && a.image) hit.image = a.image;
      if (!hit.birthday && a.birthday) hit.birthday = a.birthday;
      hit.aliases = uniq([...(hit.aliases || []), ...(a.aliases || [])]);
    }
    best.tags = uniq([...(best.tags || []), ...(r.tags || [])].map(normTag));
    best.urls = uniq([...(best.urls || []), ...(r.urls || [])]);
  }
  // QMS merge 后：演员≥2 加「共演」tag
  if (best.actors.length >= 2 && !best.tags.includes('共演')) best.tags.push('共演');
  best.actors = zhActors(best.actors);
  return best;
}
