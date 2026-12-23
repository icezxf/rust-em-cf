/**
 * 全 API 端点对比（OpenAPI 全部 GET 端点，动态填充真实 id）。只读，不写 D1。
 * GitHub Action 跑。对比状态码 + 响应结构（动态值归一化）。
 */
import { writeFileSync } from 'node:fs';
const STD = process.env.STD_BASE || 'https://emby.ga.icefire000.eu.org/emby';
const OUR = process.env.OUR_BASE || 'https://re.icefire000.eu.org/emby';
const USER = process.env.CMP_USER || 'fire';
const PASS = process.env.CMP_PASS || 'boc81838';
const AUTH_H = { 'Content-Type': 'application/json', 'X-Emby-Authorization': 'MediaBrowser Client="compare", Device="gh", DeviceId="gh", Version="1.0"' };

async function req(base, token, path, method = 'GET', body) {
  const h = { 'User-Agent': 'emby-compare/1.0' };
  if (token) h['X-Emby-Token'] = token; else Object.assign(h, AUTH_H);
  const opt = { method, headers: h, signal: AbortSignal.timeout(20000) };
  if (body !== undefined) opt.body = JSON.stringify(body);
  const full = base.replace(/\/+$/, '') + (path.startsWith('/') ? path : '/' + path);
  try { const r = await fetch(full, opt); const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch {} return { status: r.status, json: j, text: t.slice(0,120) }; }
  catch (e) { return { status: 0, json: null, text: 'ERR ' + String(e).slice(0,60) }; }
}
async function login(base) {
  for (let i = 0; i < 5; i++) {
    const r = await req(base, '', '/Users/AuthenticateByName', 'POST', { Username: USER, Pw: PASS });
    if (r.status === 200 && r.json?.AccessToken) return { token: r.json.AccessToken, uid: r.json.SessionInfo?.UserId || '' };
    await new Promise(r => setTimeout(r, 2000));
  }
  return { token: '', uid: '', err: 'login failed after 5 retries' };
}
function keysOf(j) { if (Array.isArray(j)) return j.length ? Object.keys(j[0]).sort() : []; if (j && typeof j==='object') return Object.keys(j).sort(); return []; }
function firstId(j) { const it = j?.Items || (Array.isArray(j)?j:[]); return it[0]?.Id || ''; }

const ALL_ENDPOINTS = ["/System/ActivityLog/Entries", "/Auth/Keys", "/Branding/Configuration", "/Branding/Css", "/Branding/Css.css", "/Channels", "/Channels/{channelId}/Features", "/Channels/{channelId}/Items", "/Channels/Features", "/Channels/Items/Latest", "/System/Configuration", "/System/Configuration/{key}", "/System/Configuration/MetadataOptions/Default", "/DisplayPreferences/{displayPreferencesId}", "/Environment/DefaultDirectoryBrowser", "/Environment/DirectoryContents", "/Environment/Drives", "/Environment/ParentPath", "/Items/Filters", "/Items/Filters2", "/Genres", "/Genres/{genreName}", "/Branding/Splashscreen", "/Items/{itemId}/Images", "/UserImage", "/Items/{itemId}/InstantMix", "/Items/{itemId}/ExternalIdInfos", "/Items", "/UserItems/{itemId}/UserData", "/UserItems/Resume", "/Items/{itemId}", "/Items/{itemId}/MetadataEditor", "/Items/{itemId}/Ancestors", "/Items/{itemId}/Collections", "/Items/{itemId}/File", "/Items/{itemId}/Similar", "/Items/{itemId}/ThemeMedia", "/Items/{itemId}/ThemeVideos", "/Items/Counts", "/Libraries/AvailableOptions", "/Library/MediaFolders", "/Library/PhysicalPaths", "/Movies/{itemId}/Similar", "/Shows/{itemId}/Similar", "/Library/VirtualFolders", "/LiveTv/ChannelMappingOptions", "/LiveTv/Channels", "/LiveTv/Channels/{channelId}", "/LiveTv/GuideInfo", "/LiveTv/Info", "/LiveTv/ListingProviders/Default", "/LiveTv/ListingProviders/Lineups", "/LiveTv/ListingProviders/SchedulesDirect/Countries", "/LiveTv/Programs", "/LiveTv/Programs/{programId}", "/LiveTv/Programs/Recommended", "/LiveTv/Recordings", "/LiveTv/Recordings/{recordingId}", "/LiveTv/Recordings/Folders", "/LiveTv/SeriesTimers", "/LiveTv/SeriesTimers/{timerId}", "/LiveTv/Timers", "/LiveTv/Timers/{timerId}", "/LiveTv/Timers/Defaults", "/LiveTv/TunerHosts/Types", "/LiveTv/Tuners/Discover", "/LiveTv/Tuners/Discvover", "/Localization/Countries", "/Localization/Cultures", "/Localization/Options", "/Localization/ParentalRatings", "/Providers/Lyrics/{lyricId}", "/Items/{itemId}/PlaybackInfo", "/Playback/BitrateTest", "/Movies/Recommendations", "/Persons", "/Persons/{name}", "/Items/{itemId}/RemoteImages", "/Items/{itemId}/RemoteImages/Providers", "/Search/Hints", "/Auth/PasswordResetProviders", "/Auth/Providers", "/Sessions", "/Startup/Configuration", "/Startup/FirstUser", "/Startup/User", "/Studios", "/Studios/{name}", "/Items/{itemId}/RemoteSearch/Subtitles/{language}", "/Providers/Subtitles/Subtitles/{subtitleId}", "/Videos/{itemId}/{mediaSourceId}/Subtitles/{index}/subtitles.m3u8", "/Items/Suggestions", "/System/Endpoint", "/System/Info", "/System/Info/Public", "/System/Info/Storage", "/System/Ping", "/GetUtcTime", "/Videos/{itemId}/Trickplay/{width}/{index}.jpg", "/Videos/{itemId}/Trickplay/{width}/tiles.m3u8", "/Shows/{seriesId}/Episodes", "/Shows/{seriesId}/Seasons", "/Shows/NextUp", "/Shows/Upcoming", "/Users", "/Users/{userId}", "/Users/Me", "/Users/Public", "/Items/{itemId}/Intros", "/Items/{itemId}/SpecialFeatures", "/Items/Latest", "/Items/Root", "/UserViews", "/UserViews/GroupingOptions", "/Videos/{videoId}/{mediaSourceId}/Attachments/{index}", "/Videos/{itemId}/AdditionalParts", "/Years", "/Years/{year}"];

const lines=[]; const log=s=>{lines.push(s);console.log(s);};
const a=await login(STD), b=await login(OUR);
log('# 全 API 端点对比报告（OpenAPI 全 GET 端点）');
log(`\n- 标准 uid=${a.uid} ${a.err||''} ; 本项目 uid=${b.uid} ${b.err||''}`);
log(`- 端点总数=${ALL_ENDPOINTS.length} ; 时间=${new Date().toISOString()}\n`);

// 获取两边真实 id
async function ids(base, token, uid) {
  const movie = firstId((await req(base,token,`/Users/${uid}/Items?Recursive=true&IncludeItemTypes=Movie&Limit=1`)).json);
  const series = firstId((await req(base,token,`/Users/${uid}/Items?Recursive=true&IncludeItemTypes=Series&Limit=1`)).json);
  const episode = firstId((await req(base,token,`/Users/${uid}/Items?Recursive=true&IncludeItemTypes=Episode&Limit=1`)).json);
  const person = firstId((await req(base,token,`/People?UserId=${uid}&Limit=1`)).json);
  const channel = firstId((await req(base,token,`/LiveTv/Channels?UserId=${uid}&Limit=1`)).json);
  return { uid, movie, series, episode, person, channel };
}
const ia=await ids(STD,a.token,a.uid), ib=await ids(OUR,b.token,b.uid);
log('样本id:');
log('  标准: movie='+ia.movie+' series='+ia.series+' episode='+ia.episode+' person='+ia.person+' channel='+ia.channel);
log('  我们: movie='+ib.movie+' series='+ib.series+' episode='+ib.episode+' person='+ib.person+' channel='+ib.channel+'\n');

// 占位符填充（每个端点用各自环境的 id）
function fill(tpl, ids, token, uid) {
  let s = tpl.replaceAll('{userId}', uid).replaceAll('{UserId}', uid);
  s = s.replaceAll('{itemId}', ids.movie||'').replaceAll('{seriesId}', ids.series||'').replaceAll('{episodeId}', ids.episode||'')
       .replaceAll('{personId}', ids.person||'').replaceAll('{channelId}', ids.channel||'')
       .replaceAll('{programId}', ids.channel||'').replaceAll('{recordingId}', '')
       .replaceAll('{mediaSourceId}', '').replaceAll('{timerId}', '')
       .replaceAll('{name}', 'action').replaceAll('{genreName}', 'action').replaceAll('{year}', '2024')
       .replaceAll('{index}', '0').replaceAll('{width}', '300').replaceAll('{key}', 'test')
       .replaceAll('{language}', 'zh').replaceAll('{displayPreferencesId}', '')
       .replaceAll('{lyricId}', '').replaceAll('{subtitleId}', '').replaceAll('{videoId}', ids.movie||'');
  // 剩余未填充占位符 → 标记跳过
  return s;
}

log('| 端点 | 标准 | 我们 | 我们多 | 我们少 | 备注 |');
log('|---|---|---|---|---|---|');
const diffs=[]; let tested=0, skipped=0;
for (const tpl of ALL_ENDPOINTS) {
  const p1=fill(tpl,ia,a.token,a.uid), p2=fill(tpl,ib,b.token,b.uid);
  if (/\{/.test(p1) || /\{/.test(p2)) { skipped++; continue; }
  const r1=await req(STD,a.token,p1), r2=await req(OUR,b.token,p2);
  tested++;
  const k1=keysOf(r1.json), k2=keysOf(r2.json);
  const more=k2.filter(k=>!k1.includes(k)), less=k1.filter(k=>!k2.includes(k));
  let note='';
  if (r1.status!==r2.status) note=`状态 ${r1.status}/${r2.status}`;
  else if (more.length||less.length) note='⚠️';
  log(`| ${tpl.slice(0,58)} | ${r1.status} | ${r2.status} | ${more.length} | ${less.length} | ${note} |`);
  if (note) diffs.push({ep:tpl,status:`${r1.status}/${r2.status}`,more,less});
  await new Promise(r=>setTimeout(r,60));
}
log(`\n## 汇总：测试 ${tested} 端点，跳过 ${skipped}（无法填充id），差异 ${diffs.length} 个\n`);
for(const d of diffs) log(`- \`${d.ep}\` [${d.status}] 多[${d.more.join(',')}] 少[${d.less.join(',')}]`);
writeFileSync('compare-report.md',lines.join('\n')+'\n');
console.log('\n=== 报告已写入 compare-report.md ===');
