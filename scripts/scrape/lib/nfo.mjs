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
  // 演员优先用带角色名/头像的 cast（TMDB 直接给），没有则退回名字数组
  const actors = Array.isArray(m.cast) && m.cast.length
    ? m.cast.map((c) => ({ name: c.name || "", role: c.role || "", thumb: c.thumb || "" }))
    : (m.actors || []).map((name) => ({ name }));

  const lines = [];
  lines.push('<?xml version="1.0" encoding="utf-8" standalone="yes"?>');
  lines.push(`<${root}>`);
  if (m.title) lines.push(`  <title>${esc(m.title)}</title>`);
  if (root === 'movie' && m.code) {
    lines.push(`  <num>${esc(m.code)}</num>`);
    // 客户端列表里显示成「SSIS-698 标题」靠的就是 num + sorttitle
    lines.push(`  <sorttitle>${esc(m.code)}</sorttitle>`);
  }
  if (m.plot) lines.push(`  <plot>${esc(m.plot)}</plot>`);
  if (m.date) {
    lines.push(`  <premiered>${esc(m.date)}</premiered>`);
    lines.push(`  <releasedate>${esc(m.date)}</releasedate>`);
  }
  if (m.runtime) lines.push(`  <runtime>${toMin(m.runtime)}</runtime>`);
  if (m.studio) lines.push(`  <studio>${esc(m.studio)}</studio>`);
  if (m.label) lines.push(`  <label>${esc(m.label)}</label>`);
  if (m.series) lines.push(`  <set><name>${esc(m.series)}</name></set>`);
  if (m.director) lines.push(`  <director>${esc(m.director)}</director>`);
  if (m.rating) lines.push(`  <rating>${Number(m.rating).toFixed(1)}</rating>`);
  for (const g of genres) lines.push(`  <genre>${esc(g)}</genre>`);
  for (const g of genres) lines.push(`  <tag>${esc(g)}</tag>`);
  for (const a of actors) {
    lines.push('  <actor>');
    lines.push(`    <name>${esc(a.name)}</name>`);
    lines.push(`    <role>${esc(a.role || "")}</role>`);
    lines.push(`    <thumb>${esc(a.thumb || "")}</thumb>`);
    lines.push('  </actor>');
  }
  if (m.tagline) lines.push(`  <tagline>${esc(m.tagline)}</tagline>`);
  if (m.country) lines.push(`  <country>${esc(m.country)}</country>`);
  if (m.language) lines.push(`  <language>${esc(m.language)}</language>`);
  if (m.imdbId) lines.push(`  <imdbid>${esc(m.imdbId)}</imdbid>`);
  if (m.tmdbId) lines.push(`  <tmdbid>${esc(m.tmdbId)}</tmdbid>`);
  if (m.rating) lines.push(`  <votes>${Number(m.votes || 0)}</votes>`);
  if (m.collection) lines.push(`  <set><name>${esc(m.collection)}</name></set>`);
  if (m.originalTitle) lines.push(`  <originaltitle>${esc(m.originalTitle)}</originaltitle>`);
  if (posterFile) lines.push(`  <poster>${esc(posterFile)}</poster>`);
  if (fanartFile) lines.push(`  <fanart>${esc(fanartFile)}</fanart>`);
  if (m.trailer) lines.push(`  <trailer>${esc(m.trailer)}</trailer>`);
  lines.push(`</${root}>`);
  return lines.join('\n') + '\n';
}
