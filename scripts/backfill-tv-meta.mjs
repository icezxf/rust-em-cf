#!/usr/bin/env node
/**
 * 回填美剧元数据：季的评分/简介、集的标题/剧情/评分（来自 TMDB）。
 * 扫描入库后跑一次；只在字段为空或需要更新时写 D1。
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = process.cwd();
const dbId = process.env.CF_D1_DATABASE_ID;
if (!dbId) { console.log('缺少 CF_D1_DATABASE_ID，跳过'); process.exit(0); }
function q(sql) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', dbId, '--remote', '--json', '--command', sql], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env },
  });
  return JSON.parse(out)[0]?.results || [];
}
const esc = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;

const cfgRow = q("SELECT value FROM settings WHERE key='scrape_config'");
let key = '';
try { key = (JSON.parse(cfgRow[0]?.value || '{}').sources?.tmdb?.key) || ''; } catch {}
if (!key) { console.log('没有 TMDB 密钥，跳过'); process.exit(0); }

const series = q("SELECT id, tmdb_id, title FROM items WHERE type='Series' AND IFNULL(tmdb_id,'') != ''");
console.log(`待处理剧集 ${series.length} 部`);
let updates = 0;
for (const s of series) {
  const tvId = Number(s.tmdb_id) || 0;
  if (!tvId) continue;
  const seasons = q(`SELECT id, season_number FROM items WHERE series_id=${Number(s.id)} AND type='Season'`);
  for (const sea of seasons) {
    const n = Number(sea.season_number) || 0;
    let data = null;
    try {
      const r = await fetch(`https://api.themoviedb.org/3/tv/${tvId}/season/${n}?api_key=${key}&language=zh-CN`);
      if (r.ok) data = await r.json();
    } catch { /* ignore */ }
    if (!data) continue;
    const rating = Number(data.vote_average) || 0;
    const plot = data.overview || '';
    const aired = data.air_date || '';
    if (rating > 0 || plot) {
      q(`UPDATE items SET rating=CASE WHEN ${rating} > 0 THEN ${rating} ELSE rating END, ` +
        `plot=CASE WHEN ${esc(plot)} != '' THEN ${esc(plot)} ELSE plot END, ` +
        `premiered=COALESCE(NULLIF(premiered,''), ${esc(aired)}) WHERE id=${Number(sea.id)}`);
      updates++;
    }
    for (const ep of (data.episodes || [])) {
      const en = Number(ep.episode_number) || 0;
      if (!en) continue;
      const name = String(ep.name || '').trim();
      const ov = String(ep.overview || '').trim();
      const er = Number(ep.vote_average) || 0;
      const sets = [];
      if (name && name !== s.title) sets.push(`title=${esc(name)}`);
      if (ov) sets.push(`plot=${esc(ov)}`);
      if (er > 0) sets.push(`rating=${er}`);
      if (ep.air_date) sets.push(`premiered=COALESCE(NULLIF(premiered,''),${esc(ep.air_date)})`);
      if (!sets.length) continue;
      q(`UPDATE items SET ${sets.join(', ')} WHERE series_id=${Number(s.id)} AND type='Episode' ` +
        `AND season_number=${n} AND episode_number=${en}`);
      updates++;
    }
  }
}
console.log(`回填完成：${updates} 条更新`);
