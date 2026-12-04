/**
 * 生成 Emby/Jellyfin 兼容的 movie NFO。
 *
 * 字段与 scripts/scan-offline.mjs 的 parseNfo() 严格对齐：
 *   num / premiered / releasedate / studio / label / set_name / originaltitle /
 *   sorttitle / plot / runtime / rating / mpaa / director / genre / tag /
 *   actor(name,role,thumb) / poster / fanart / trailer
 *
 * 只生成文本，不写盘、不上传（P1 阶段由调用方决定落哪）。
 */

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** 秒 → 分钟（Emby 的 <runtime> 单位是分钟） */
const toMin = (sec) => Math.max(0, Math.round((Number(sec) || 0) / 60));

/**
 * @param {object} m  findByCode() 返回的 meta
 * @param {object} [opt]
 * @param {string} [opt.posterFile] 相对文件名（如 poster.jpg），留空则不写
 * @param {string} [opt.fanartFile]
 */
export function buildNfo(m, opt = {}) {
  const { posterFile = '', fanartFile = '', root = 'movie' } = opt;
  const genres = (m.tags || []).filter(Boolean);
  const actors = Array.isArray(m.cast) && m.cast.length
    ? m.cast.map((c) => ({ name: c.name || "", role: c.role || "", thumb: c.thumb || "" }))
    : (m.actors || []).map((name) => ({ name }));
  const cdata = (v) => `<![CDATA[${String(v || "").replace(/\]\]>/g, "]]&gt;")}]]>`;
  const L = [];
  L.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
  L.push(`<${root}>`);
  if (m.title) L.push(`  <title>${esc(m.title)}</title>`);
  if (m.originalTitle || m.title) L.push(`  <originaltitle>${esc(m.originalTitle || m.title)}</originaltitle>`);
  const sortTitle = m.code ? `${m.code}${m.title ? " #(" + m.title + ")" : ""}` : (m.title || "");
  if (sortTitle) L.push(`  <sorttitle>${esc(sortTitle)}</sorttitle>`);
  // 评分：QMS 用 ratings/rating + votes，并带一份 userrating
  if (m.rating) {
    L.push('  <ratings>');
    L.push('    <rating name="tmdb" max="10">');
    L.push(`      <value>${Number(m.rating).toFixed(1)}</value>`);
    L.push(`      <votes>${Number(m.votes || 0)}</votes>`);
    L.push('    </rating>');
    L.push('  </ratings>');
    L.push(`  <userrating>${Number(m.rating).toFixed(1)}</userrating>`);
  }
  if (m.plot) {
    L.push(`  <outline>${cdata(m.plot)}</outline>`);
    L.push(`  <plot>${cdata(m.plot)}</plot>`);
  }
  if (m.poster) L.push(`  <thumb aspect="poster">${esc(m.poster)}</thumb>`);
  if (m.fanart) {
    L.push(`  <thumb aspect="backdrop">${esc(m.fanart)}</thumb>`);
    L.push('  <fanart>');
    L.push(`    <thumb aspect="fanart">${esc(m.fanart)}</thumb>`);
    L.push('  </fanart>');
  }
  if (m.imdbId) L.push(`  <id>${esc(m.imdbId)}</id>`);
  if (m.tmdbId) L.push(`  <tmdbid>${esc(m.tmdbId)}</tmdbid>`);
  if (m.imdbId) L.push(`  <imdbid>${esc(m.imdbId)}</imdbid>`);
  if (m.imdbId) L.push(`  <uniqueid type="imdb" default="true">${esc(m.imdbId)}</uniqueid>`);
  if (m.tmdbId) L.push(`  <uniqueid type="tmdb">${esc(m.tmdbId)}</uniqueid>`);
  if (m.code) L.push(`  <num>${esc(m.code)}</num>`);
  for (const g of genres) L.push(`  <genre>${esc(g)}</genre>`);
  L.push(m.collection ? `  <set><name>${esc(m.collection)}</name></set>` : '  <set></set>');
  if (m.director) L.push(`  <director>${esc(m.director)}</director>`);
  if (m.studio) L.push(`  <studio>${esc(m.studio)}</studio>`);
  if (m.label) L.push(`  <label>${esc(m.label)}</label>`);
  if (m.date) {
    L.push(`  <premiered>${esc(m.date)}</premiered>`);
    L.push(`  <releasedate>${esc(m.date)}</releasedate>`);
  }
  if (m.runtime) L.push(`  <runtime>${Math.max(0, Math.round(Number(m.runtime) / 60))}</runtime>`);
  if (m.tagline) L.push(`  <tagline>${esc(m.tagline)}</tagline>`);
  if (m.country) L.push(`  <country>${esc(m.country)}</country>`);
  if (m.language) L.push(`  <language>${esc(m.language)}</language>`);
  if (m.mpaa) L.push(`  <mpaa>${esc(m.mpaa)}</mpaa>`);
  for (const a of actors) {
    L.push('  <actor>');
    L.push(`    <name>${esc(a.name)}</name>`);
    L.push(`    <role>${esc(a.role || "")}</role>`);
    L.push(`    <thumb>${esc(a.thumb || "")}</thumb>`);
    L.push('  </actor>');
  }
  for (const g of genres) L.push(`  <tag>${esc(g)}</tag>`);
  if (posterFile) L.push(`  <poster>${esc(posterFile)}</poster>`);
  if (m.trailer) L.push(`  <trailer>${esc(m.trailer)}</trailer>`);
  L.push(`</${root}>`);
  return L.join('\n') + '\n';
}
