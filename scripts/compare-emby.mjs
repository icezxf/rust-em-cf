/**
 * 标准 Emby vs 本项目(rust-em-cf) API 全面对比（只读，不写 D1）。
 * GitHub Action 里跑，避免本机流量/假DNS问题。
 *
 * 输出：compare-report.md（artifact），并在 stdout 打印差异摘要。
 */
import { writeFileSync } from 'node:fs';

const STD = process.env.STD_BASE || 'https://emby.ga.icefire000.eu.org/emby';
const OUR = process.env.OUR_BASE || 'https://re.icefire000.eu.org/emby';
const USER = process.env.CMP_USER || 'fire';
const PASS = process.env.CMP_PASS || 'boc81838';

const AUTH_H = { 'Content-Type': 'application/json', 'X-Emby-Authorization': 'MediaBrowser Client="compare", Device="gh", DeviceId="gh", Version="1.0"' };

async function req(base, token, path, method = 'GET', body) {
  // 登录只需要 X-Emby-Authorization；后续请求必须只带 X-Emby-Token，
  // 两个头同时发会被 Emby 当成冲突/未认证 → 404。
  const h = { 'User-Agent': 'emby-compare/1.0' };
  if (token) h['X-Emby-Token'] = token;
  else Object.assign(h, AUTH_H);
  const opt = { method, headers: h, signal: AbortSignal.timeout(25000) };
  if (body !== undefined) opt.body = JSON.stringify(body);
  try {
    const r = await fetch(base + path, opt);
    const txt = await r.text();
    let json = null;
    try { json = txt ? JSON.parse(txt) : null; } catch { /* text */ }
    return { status: r.status, json, text: txt.slice(0, 200) };
  } catch (e) {
    return { status: 0, json: null, text: 'ERR ' + String(e).slice(0, 80) };
  }
}

async function login(base) {
  const r = await req(base, '', '/Users/AuthenticateByName', 'POST', { Username: USER, Pw: PASS });
  if (r.status !== 200 || !r.json?.AccessToken) return { token: '', uid: '', err: r.text || 'login failed' };
  return { token: r.json.AccessToken, uid: r.json.SessionInfo?.UserId || '' };
}

// 归一化：把动态值替换成占位，只比结构+静态值。
function norm(v, key = '') {
  if (Array.isArray(v)) return v.length ? [norm(v[0], key)] : [];
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = norm(v[k], k);
    return o;
  }
  if (typeof v === 'string') {
    if (/^(ServerId|Id|Guid|Etag|PresentationUniqueKey|DisplayPreferencesId|OpenToken|LiveStreamId|PlaySessionId|DateCreated|StartDate|EndDate)$/i.test(key)) return '<dyn>';
    if (/^[0-9a-f]{8}-?[0-9a-f]{4}/i.test(v)) return '<guid>';
    if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return '<date>';
    if (/^https?:\/\//i.test(v)) return '<url>';
    return v;
  }
  return v;
}

function keysOf(j) {
  if (Array.isArray(j)) return j.length ? Object.keys(j[0]).sort() : [];
  if (j && typeof j === 'object') return Object.keys(j).sort();
  return [];
}

// 端点列表：path 里的 {u} 替换 uid，{c} 替换频道Id（两边各自解析）
const ENDPOINTS = [
  ['System/Info', 'GET'],
  ['System/Info/Public', 'GET'],
  ['Users/{u}', 'GET'],
  ['Users/{u}/Views', 'GET'],
  ['Users/{u}/Items/Root', 'GET'],
  ['Items/Root', 'GET'],
  ['Users/{u}/Items?ExcludeItemTypes=Audio,Book,MusicVideo,Game,MusicAlbum,Photo&StartIndex=0&Limit=50&Fields=PremiereDate,ProductionYear,CommunityRating,ChildCount,CanDownload,Chapters', 'GET'],
  ['Users/{u}/Items/Latest?Limit=5', 'GET'],
  ['Users/{u}/Items/Resume?Limit=5', 'GET'],
  ['Items/Counts?UserId={u}', 'GET'],
  ['Genres?UserId={u}', 'GET'],
  ['Tags?UserId={u}', 'GET'],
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
];

const lines = [];
function log(s) { lines.push(s); console.log(s); }

const a = await login(STD);
const b = await login(OUR);
console.log('DIAG login std token=', a.token?.slice(0, 8), 'uid=', a.uid, 'err=', a.err || 'none');
console.log('DIAG login our token=', b.token?.slice(0, 8), 'uid=', b.uid, 'err=', b.err || 'none');
// 登录后 token 需要短暂传播（D1 写入/边缘缓存），立即请求会 404。等 3 秒再开始。
await new Promise(r => setTimeout(r, 3000));
log('# Emby API 对比报告');
log(`\n- 标准: ${STD} (uid=${a.uid}) ${a.err ? '登录失败:' + a.err : ''}`);
log(`- 本项目: ${OUR} (uid=${b.uid}) ${b.err ? '登录失败:' + b.err : ''}`);
log(`- 时间: ${new Date().toISOString()}\n`);

log('## 端点对比\n');
log('| 端点 | 标准状态 | 我们状态 | 顶层字段差异 | 备注 |');
log('|---|---|---|---|---|');

const diffs = [];
for (const [tpl, method] of ENDPOINTS) {
  const p1 = tpl.replaceAll('{u}', a.uid);
  const p2 = tpl.replaceAll('{u}', b.uid);
  const r1 = await req(STD, a.token, p1, method);
  const r2 = await req(OUR, b.token, p2, method);
  if (tpl === 'System/Info') console.log('DIAG System/Info token=', a.token?.slice(0,8), 'std=', r1.status, r1.text?.slice(0,100), 'our=', r2.status, r2.text?.slice(0,100));
  const k1 = keysOf(r1.json), k2 = keysOf(r2.json);
  const more = k2.filter(k => !k1.includes(k));
  const less = k1.filter(k => !k2.includes(k));
  let note = '';
  if (r1.status !== r2.status) note = `状态不同 ${r1.status}/${r2.status}`;
  else if (more.length || less.length) note = `${more.length ? '我们多:' + more.join(',') : ''}${less.length ? ' 我们少:' + less.join(',') : ''}`;
  const flag = note ? ' ⚠️' : '';
  log(`| ${tpl.slice(0, 55)} | ${r1.status} | ${r2.status} | ${more.length}/${less.length} | ${note}${flag} |`);
  if (note) diffs.push({ ep: tpl, r1: r1.status, r2: r2.status, more, less, s1: r1.text, s2: r2.text });
  await new Promise(r => setTimeout(r, 120));
}

// 深比：频道列表字段 + 首个频道/节目 DTO + PlaybackInfo
log('\n## 深度对比（频道DTO / 节目DTO / PlaybackInfo）\n');
async function firstId(base, token, uid, path) {
  const r = await req(base, token, path.replaceAll('{u}', uid));
  const it = r.json?.Items || (Array.isArray(r.json) ? r.json : []);
  return it[0]?.Id || '';
}
const stdCh = await firstId(STD, a.token, a.uid, '/LiveTv/Channels?UserId={u}');
const ourCh = await firstId(OUR, b.token, b.uid, '/LiveTv/Channels?UserId={u}');
for (const [name, stdPath, ourPath] of [
  ['频道列表首项DTO', `/LiveTv/Channels/${stdCh}`, `/LiveTv/Channels/${ourCh}`],
  ['频道详情(Users Items)', `/Users/${a.uid}/Items/${stdCh}`, `/Users/${b.uid}/Items/${ourCh}`],
  ['PlaybackInfo', `/Items/${stdCh}/PlaybackInfo?UserId=${a.uid}`, `/Items/${ourCh}/PlaybackInfo?UserId=${b.uid}`],
]) {
  const isPost = name === 'PlaybackInfo';
  const r1 = await req(STD, a.token, stdPath, isPost ? 'POST' : 'GET', isPost ? {} : undefined);
  const r2 = await req(OUR, b.token, ourPath, isPost ? 'POST' : 'GET', isPost ? {} : undefined);
  const k1 = keysOf(r1.json), k2 = keysOf(r2.json);
  const more = k2.filter(k => !k1.includes(k)), less = k1.filter(k => !k2.includes(k));
  log(`### ${name}`);
  log(`- 状态: 标准 ${r1.status} / 我们 ${r2.status}`);
  log(`- 我们多: ${more.join(', ') || '无'}`);
  log(`- 我们少: ${less.join(', ') || '无'}`);
  if (name === 'PlaybackInfo') {
    const m1 = r1.json?.MediaSources?.[0], m2 = r2.json?.MediaSources?.[0];
    if (m1 && m2) {
      const mk1 = Object.keys(m1).sort(), mk2 = Object.keys(m2).sort();
      log(`- MediaSource 我们多: ${mk2.filter(k => !mk1.includes(k)).join(', ') || '无'}`);
      log(`- MediaSource 我们少: ${mk1.filter(k => !mk2.includes(k)).join(', ') || '无'}`);
    }
  }
  log('');
}

log(`\n## 差异汇总：${diffs.length} 个端点有差异\n`);
for (const d of diffs) {
  log(`- \`${d.ep}\`: 状态 ${d.r1}/${d.r2}; 多 [${d.more.join(',')}] 少 [${d.less.join(',')}]`);
  log(`  - 标准: ${d.s1.slice(0, 160)}`);
  log(`  - 我们: ${d.s2.slice(0, 160)}`);
}

writeFileSync('compare-report.md', lines.join('\n') + '\n');
console.log('\n=== 报告已写入 compare-report.md ===');
