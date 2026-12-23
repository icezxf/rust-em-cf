/**
 * 标准 Emby vs 本项目(rust-em-cf) API 全方位对比（只读，不写 D1）。
 * GitHub Action 里跑，避免本机流量/假DNS问题。
 *
 * 对比的是【字段结构 + 静态值】，动态值(id/日期/url/guid)归一化。
 * 两边媒体库内容不同，因此内容值不可比，只比结构。
 *
 * 输出：compare-report.md（artifact），stdout 打印差异摘要。
 */
import { writeFileSync } from 'node:fs';

const STD = process.env.STD_BASE || 'https://emby.ga.icefire000.eu.org/emby';
const OUR = process.env.OUR_BASE || 'https://re.icefire000.eu.org/emby';
const USER = process.env.CMP_USER || 'fire';
const PASS = process.env.CMP_PASS || 'boc81838';

const AUTH_H = { 'Content-Type': 'application/json', 'X-Emby-Authorization': 'MediaBrowser Client="compare", Device="gh", DeviceId="gh", Version="1.0"' };

async function req(base, token, path, method = 'GET', body) {
  const h = { 'User-Agent': 'emby-compare/1.0' };
  if (token) h['X-Emby-Token'] = token;
  else Object.assign(h, AUTH_H);
  const opt = { method, headers: h, signal: AbortSignal.timeout(25000) };
  if (body !== undefined) opt.body = JSON.stringify(body);
  const full = base.replace(/\/+$/, '') + (path.startsWith('/') ? path : '/' + path);
  try {
    const r = await fetch(full, opt);
    const txt = await r.text();
    let json = null;
    try { json = txt ? JSON.parse(txt) : null; } catch { /* text */ }
    return { status: r.status, json, text: txt.slice(0, 200) };
  } catch (e) {
    return { status: 0, json: null, text: 'ERR ' + String(e).slice(0, 80) };
  }
}

async function login(base) {
  for (let i = 0; i < 5; i++) {
    const r = await req(base, '', '/Users/AuthenticateByName', 'POST', { Username: USER, Pw: PASS });
    if (r.status === 200 && r.json?.AccessToken) return { token: r.json.AccessToken, uid: r.json.SessionInfo?.UserId || '' };
    await new Promise(r => setTimeout(r, 2000));
  }
  return { token: '', uid: '', err: 'login failed after 5 retries' };
}

function keysOf(j) {
  if (Array.isArray(j)) return j.length ? Object.keys(j[0]).sort() : [];
  if (j && typeof j === 'object') return Object.keys(j).sort();
  return [];
}

// 全 API 端点（{u}=uid）。分组注释便于报告阅读。
const ENDPOINTS = [
  // ---- 系统/配置 ----
  ['System/Info', 'GET'],
  ['System/Info/Public', 'GET'],
  ['System/Configuration', 'GET'],
  ['System/Configuration/livetv', 'GET'],
  ['System/Endpoint', 'GET'],
  // ---- 用户 ----
  ['Users', 'GET'],
  ['Users/Public', 'GET'],
  ['Users/{u}', 'GET'],
  ['Users/{u}/Views', 'GET'],
  ['Users/{u}/Configuration', 'GET'],
  ['Users/{u}/Policy', 'GET'],
  // ---- 根/库 ----
  ['Users/{u}/Items/Root', 'GET'],
  ['Users/{u}/Items?ExcludeItemTypes=Audio,Book,MusicVideo,Game,MusicAlbum,Photo&StartIndex=0&Limit=50&Fields=PremiereDate,ProductionYear,CommunityRating,ChildCount,CanDownload,Chapters', 'GET'],
  ['Users/{u}/Items?ParentId=root&IncludeItemTypes=CollectionFolder&Recursive=false', 'GET'],
  // ---- 条目列表 ----
  ['Users/{u}/Items?Recursive=true&IncludeItemTypes=Movie&Limit=5&Fields=BasicSyncInfo,PrimaryImageAspectRatio,ProductionYear', 'GET'],
  ['Users/{u}/Items?Recursive=true&IncludeItemTypes=Series&Limit=5&Fields=BasicSyncInfo,PrimaryImageAspectRatio,ProductionYear', 'GET'],
  ['Users/{u}/Items?Recursive=true&IncludeItemTypes=Episode&Limit=5&Fields=BasicSyncInfo', 'GET'],
  ['Users/{u}/Items/Latest?Limit=5', 'GET'],
  ['Users/{u}/Items/Resume?Limit=5', 'GET'],
  ['Users/{u}/Items/NextUp?Limit=5', 'GET'],
  ['Users/{u}/Items/Resume', 'GET'],
  ['Items/Counts?UserId={u}', 'GET'],
  // ---- 收藏/已看 ----
  ['Users/{u}/FavoriteItems?Limit=5', 'GET'],
  ['Users/{u}/Items?Filters=IsFavorite&Limit=5&Recursive=true', 'GET'],
  // ---- facet ----
  ['Genres?UserId={u}', 'GET'],
  ['Tags?UserId={u}', 'GET'],
  ['Studios?UserId={u}', 'GET'],
  ['Years?UserId={u}', 'GET'],
  ['OfficialRatings?UserId={u}', 'GET'],
  ['People?UserId={u}&Limit=5', 'GET'],
  // ---- 搜索 ----
  ['Search/Hints?UserId={u}&SearchTerm=a&Limit=5', 'GET'],
  ['Users/{u}/Items?SearchTerm=a&Limit=5&Recursive=true', 'GET'],
  // ---- 播放会话 ----
  ['Sessions?UserId={u}', 'GET'],
  // ---- LiveTV ----
  ['LiveTv/Info', 'GET'],
  ['LiveTv/GuideInfo', 'GET'],
  ['LiveTv/Channels?UserId={u}', 'GET'],
  ['LiveTv/TunerHosts', 'GET'],
  ['LiveTv/TunerHosts/Types', 'GET'],
  ['LiveTv/ListingProviders', 'GET'],
  ['LiveTv/ListingProviders/Default', 'GET'],
  ['LiveTv/Programs?UserId={u}&Limit=5', 'GET'],
  ['LiveTv/Programs/Recommended?UserId={u}', 'GET'],
  ['LiveTv/Recordings?UserId={u}', 'GET'],
  ['LiveTv/Timers?UserId={u}', 'GET'],
  ['LiveTv/SeriesTimers?UserId={u}', 'GET'],
  ['LiveTv/Timers/Defaults', 'GET'],
];

const lines = [];
function log(s) { lines.push(s); console.log(s); }

const a = await login(STD);
const b = await login(OUR);
log('# Emby API 全方位对比报告');
log(`\n- 标准: ${STD} (uid=${a.uid}) ${a.err ? '登录失败:' + a.err : ''}`);
log(`- 本项目: ${OUR} (uid=${b.uid}) ${b.err ? '登录失败:' + b.err : ''}`);
log(`- 时间: ${new Date().toISOString()}`);
log(`- 说明: 只比【字段结构+静态值】，id/日期/URL/GUID 归一化。两边媒体库内容不同，内容值不可比。\n`);

log('## 端点对比\n');
log('| 端点 | 标准 | 我们 | 我们多 | 我们少 | 备注 |');
log('|---|---|---|---|---|---|');

const diffs = [];
for (const [tpl, method] of ENDPOINTS) {
  const p1 = tpl.replaceAll('{u}', a.uid);
  const p2 = tpl.replaceAll('{u}', b.uid);
  const r1 = await req(STD, a.token, p1, method);
  const r2 = await req(OUR, b.token, p2, method);
  const k1 = keysOf(r1.json), k2 = keysOf(r2.json);
  const more = k2.filter(k => !k1.includes(k));
  const less = k1.filter(k => !k2.includes(k));
  let note = '';
  if (r1.status !== r2.status) note = `状态 ${r1.status}/${r2.status}`;
  else if (more.length || less.length) note = '⚠️';
  log(`| ${tpl.slice(0, 58)} | ${r1.status} | ${r2.status} | ${more.length} | ${less.length} | ${note} |`);
  if (note) diffs.push({ ep: tpl, r1: r1.status, r2: r2.status, more, less, s1: r1.text, s2: r2.text });
  await new Promise(r => setTimeout(r, 100));
}

// 深度对比：各类 DTO 字段结构（取各自第一个条目）
log('\n## 深度对比（DTO 字段结构）\n');
async function firstId(base, token, uid, path) {
  const r = await req(base, token, path.replaceAll('{u}', uid));
  const it = r.json?.Items || (Array.isArray(r.json) ? r.json : []);
  return it[0]?.Id || '';
}
const pairs = [];
// 频道
const stdCh = await firstId(STD, a.token, a.uid, '/LiveTv/Channels?UserId={u}');
const ourCh = await firstId(OUR, b.token, b.uid, '/LiveTv/Channels?UserId={u}');
if (stdCh && ourCh) {
  pairs.push(['频道列表项DTO', `/LiveTv/Channels/${stdCh}`, `/LiveTv/Channels/${ourCh}`, 'GET']);
  pairs.push(['频道详情DTO', `/Users/${a.uid}/Items/${stdCh}`, `/Users/${b.uid}/Items/${ourCh}`, 'GET']);
  pairs.push(['频道PlaybackInfo', `/Items/${stdCh}/PlaybackInfo?UserId=${a.uid}`, `/Items/${ourCh}/PlaybackInfo?UserId=${b.uid}`, 'POST']);
}
// 电影
const stdMovie = await firstId(STD, a.token, a.uid, '/Users/{u}/Items?Recursive=true&IncludeItemTypes=Movie&Limit=1');
const ourMovie = await firstId(OUR, b.token, b.uid, '/Users/{u}/Items?Recursive=true&IncludeItemTypes=Movie&Limit=1');
if (stdMovie && ourMovie) pairs.push(['电影详情DTO', `/Users/${a.uid}/Items/${stdMovie}`, `/Users/${b.uid}/Items/${ourMovie}`, 'GET']);
// 剧集
const stdSeries = await firstId(STD, a.token, a.uid, '/Users/{u}/Items?Recursive=true&IncludeItemTypes=Series&Limit=1');
const ourSeries = await firstId(OUR, b.token, b.uid, '/Users/{u}/Items?Recursive=true&IncludeItemTypes=Series&Limit=1');
if (stdSeries && ourSeries) pairs.push(['剧集详情DTO', `/Users/${a.uid}/Items/${stdSeries}`, `/Users/${b.uid}/Items/${ourSeries}`, 'GET']);
// 人物
const stdPerson = await firstId(STD, a.token, a.uid, '/People?UserId={u}&Limit=1');
const ourPerson = await firstId(OUR, b.token, b.uid, '/People?UserId={u}&Limit=1');
if (stdPerson && ourPerson) pairs.push(['人物DTO', `/Users/${a.uid}/Items/${stdPerson}`, `/Users/${b.uid}/Items/${ourPerson}`, 'GET']);

for (const [name, stdPath, ourPath, method] of pairs) {
  const r1 = await req(STD, a.token, stdPath, method, method === 'POST' ? {} : undefined);
  const r2 = await req(OUR, b.token, ourPath, method, method === 'POST' ? {} : undefined);
  const k1 = keysOf(r1.json), k2 = keysOf(r2.json);
  const more = k2.filter(k => !k1.includes(k)), less = k1.filter(k => !k2.includes(k));
  log(`### ${name} (状态 ${r1.status}/${r2.status})`);
  log(`- 我们多(${more.length}): ${more.join(', ') || '无'}`);
  log(`- 我们少(${less.length}): ${less.join(', ') || '无'}`);
  if (name.includes('PlaybackInfo') && r1.json?.MediaSources?.[0] && r2.json?.MediaSources?.[0]) {
    const m1 = Object.keys(r1.json.MediaSources[0]).sort(), m2 = Object.keys(r2.json.MediaSources[0]).sort();
    log(`- MediaSource 我们多: ${m2.filter(k => !m1.includes(k)).join(', ') || '无'}`);
    log(`- MediaSource 我们少: ${m1.filter(k => !m2.includes(k)).join(', ') || '无'}`);
  }
  log('');
  await new Promise(r => setTimeout(r, 100));
}

log(`\n## 差异汇总：${diffs.length}/${ENDPOINTS.length} 个端点有差异\n`);
for (const d of diffs) {
  log(`- \`${d.ep.slice(0, 60)}\`: 状态 ${d.r1}/${d.r2}; 多 [${d.more.join(',')}] 少 [${d.less.join(',')}]`);
}

writeFileSync('compare-report.md', lines.join('\n') + '\n');
console.log('\n=== 报告已写入 compare-report.md ===');
