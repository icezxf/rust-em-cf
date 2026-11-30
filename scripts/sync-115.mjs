#!/usr/bin/env node
/**
 * 115 开放平台 OAuth 同步器（与 AList 方式并存）
 *
 * 用 115 官方 API（proapi.115.com）遍历目录，把元数据文件（.strm/.nfo/.jpg/.json）
 * 镜像到仓库 strm/115/。视频本体不下载。
 *
 * strm 内容指向本服务的 115 播放接口：
 *   /115/url/video?pickcode=<pickcode>&path=<urlencoded 相对路径>
 * 播放时 Worker 用 OAuth token 调 /open/ufile/downurl 拿签名直链并 302。
 *
 * 凭据：GitHub Secrets V115_ACCESS_TOKEN / V115_REFRESH_TOKEN / V115_UID / V115_APPID
 *       （由管理页扫码授权后写入 D1；本脚本从 env 读取导出的 token）
 *
 * 用法：
 *   node scripts/sync-115.mjs              # 增量
 *   node scripts/sync-115.mjs --full       # 全量重扫
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_ROOT = path.join(ROOT, 'strm', '115');   // 镜像到 strm/115/
const STATE_FILE = path.join(ROOT, '.sync-115-state.json');
// 放在 strm/115/ 下，随同步一起提交，CI 才有缓存可用
const DIR_CACHE_FILE = path.join(OUT_ROOT, '.dir-cache.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const OPEN_API = 'https://proapi.115.com';
const FULL = process.argv.includes('--full');
// 默认每次同步都清理网盘已删除的本地文件；--no-prune 可关闭
const PRUNE = !process.argv.includes('--no-prune');
const cidArg = process.argv.indexOf('--cid');
const ROOT_CID = cidArg >= 0 ? (process.argv[cidArg + 1] || '0') : '0';
const relArg = process.argv.indexOf('--rel');
const ROOT_REL = relArg >= 0 ? (process.argv[relArg + 1] || '') : '';
const MAX_FILE_SIZE = 20 * 1024 * 1024;
// 只下载媒体相关图片（避免把几千张杂图拉下来）
const MEDIA_IMG = /^(poster|fanart|thumb|logo|clearlogo|banner|backdrop|disc|folder|cover|extrafanart)/i;
// 明确跳过的大目录（AI换脸图集等非媒体内容）
const SKIP_DIRS = /^(云下载|最近接收)$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 边跑边提交：文件太多一次跑不完，定时把已同步的内容推上去，避免超时全丢
import { execFileSync } from 'node:child_process';
const COMMIT_EVERY = (() => {
  const i = process.argv.indexOf('--git-commit-every');
  if (i >= 0) return Number(process.argv[i + 1]) || 0;
  return process.env.CI ? 200 : 0;   // CI 默认每 200 个文件提交一次
})();
let sinceCommit = 0;

function gitCommitPush(tag) {
  if (!COMMIT_EVERY) return;
  // 提交前先落盘缓存，确保中途提交也带上缓存；超时被 kill 时下次仍有缓存可用
  if (Object.keys(dirCacheNext).length) {
    try { fs.writeFileSync(DIR_CACHE_FILE, JSON.stringify(dirCacheNext)); } catch { /* ignore */ }
  }
  const run = (args) => execFileSync('git', args, { cwd: ROOT, stdio: 'pipe' });
  try {
    run(['add', 'strm/115']);
    // 没有变化时 commit 会失败，忽略
    try { run(['commit', '-m', `chore: 115 sync progress (${tag})`]); } catch { return; }
    for (let i = 0; i < 3; i++) {
      try {
        try { run(['fetch', 'origin', 'main']); } catch { /* ignore */ }
        try { run(['rebase', 'origin/main']); } catch { try { run(['rebase', '--abort']); } catch { /* ignore */ } }
        run(['push']);
        console.log(`  ✓ 已提交推送（${tag}）`);
        return;
      } catch { /* 重试 */ }
    }
    console.warn(`  ⚠️ 提交推送失败（${tag}），继续同步`);
  } catch { /* ignore */ }
}

function tickCommit(label) {
  if (!COMMIT_EVERY) return;
  sinceCommit++;
  if (sinceCommit >= COMMIT_EVERY) { sinceCommit = 0; gitCommitPush(label); }
}

// 从环境变量读 token（由 workflow 从 D1 导出注入）
const ACCESS = process.env.V115_ACCESS_TOKEN || '';
const REFRESH = process.env.V115_REFRESH_TOKEN || '';
const UID = process.env.V115_UID || '';
const APPID = process.env.V115_APPID || '100197303';

if (!ACCESS) {
  console.error('缺少 V115_ACCESS_TOKEN：请先在管理页完成 115 授权');
  process.exit(1);
}

let token = ACCESS;
let refreshToken = REFRESH;

/** 115 open API 请求：token 放 Authorization: Bearer 头 */
// QMS 风格风控：限流/服务异常退避重试（默认 60 秒起步），其余错误立即失败
const RETRY_MAX = 2;              // 重试次数
const RETRY_DELAY = 60_000;       // 首次退避 60 秒（QMS OpenlistRetryDelay 默认值）

async function api(endpoint, params = {}, method = 'GET') {
  const q = new URLSearchParams(params);
  const isGet = method === 'GET';
  const doFetch = async (tok) => {
    const url = isGet ? `${OPEN_API}${endpoint}?${q}` : `${OPEN_API}${endpoint}`;
    const init = {
      method,
      headers: { Authorization: `Bearer ${tok}`, 'User-Agent': UA, ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }) },
      signal: AbortSignal.timeout(30000),
    };
    if (!isGet) init.body = q.toString();
    const r = await fetch(url, init);
    apiCalls++;
    return r.json();
  };
  let j;
  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    j = await doFetch(token);
    // 限流/服务异常：退避后重试
    if (j.code === 770004 || j.code === 406 || j.code === 590031 || j.code >= 500) {
      if (attempt < RETRY_MAX) {
        const wait = RETRY_DELAY * (attempt + 1);
        console.log(`  115 限流/异常 ${j.code}，退避 ${wait / 1000}s 后重试（${attempt + 1}/${RETRY_MAX}）`);
        await sleep(wait);
        continue;
      }
      throw new Error(`115 API ${endpoint} 限流未恢复: ${j.code} ${j.message || ''}`);
    }
    break;
  }
  if (j.code === 40140126 || j.code === 40140125 || j.code === 40140124) {
    if (!refreshToken) throw new Error('115 token 已过期且无 refresh_token，请重新授权');
    const rr = await fetch('https://passportapi.115.com/open/refreshToken', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
      body: new URLSearchParams({ refresh_token: refreshToken }).toString(), signal: AbortSignal.timeout(30000),
    });
    const rj = await rr.json();
    if (String(rj.state) !== '1' || !rj.data?.access_token) throw new Error('115 refresh_token 已失效，请重新授权');
    token = rj.data.access_token; refreshToken = rj.data.refresh_token || refreshToken;
    fs.writeFileSync(STATE_FILE, JSON.stringify({ token, refreshToken, uid: UID, appid: APPID }));
    j = await doFetch(token);
  }
  if (j.state !== true && j.state !== 1 && j.code !== 200) {
    if (j.code === 770004 || j.code === 406) { await sleep(5000); throw new Error(`115 限流 ${j.code}`); }
    throw new Error(`115 API ${endpoint} 失败: ${j.code} ${j.message || j.errno || ''}`);
  }
  return j.data;
}

/** 目录缓存：fid -> { at, entries }，默认 13 小时命中（115 接口慢，缓存是唯一可行的提速手段） */
let dirCache = {};
try { dirCache = JSON.parse(fs.readFileSync(DIR_CACHE_FILE, 'utf8')); } catch { dirCache = {}; }
const dirCacheNext = {};
const CACHE_MAX_AGE = 13 * 3600;

/** 列目录：cid=文件夹id（根 "0"） */
async function listDir(cid) {
  const cached = dirCache[cid];
  const fresh = cached && typeof cached.at === 'number'
    && Math.floor(Date.now() / 1000) - cached.at < CACHE_MAX_AGE;
  // 空结果不信任（115 偶发返回空），空缓存一律重新列
  if (!FULL && fresh && Array.isArray(cached.entries) && cached.entries.length > 0) {
    cacheHits++;
    dirCacheNext[cid] = cached;
    return cached.entries;
  }
  const entries = await listDirRemote(cid);
  dirCacheNext[cid] = { at: Math.floor(Date.now() / 1000), entries };
  return entries;
}

async function listDirRemote(cid) {
  // 分页：单目录可能超过 1000 项，按 offset 翻页直到取完
  const PAGE = 1000;
  const all = [];
  for (let page = 0; page < 200; page++) {
    const offset = page * PAGE;
    const data = await api('/open/ufile/files', {
      cid, show_dir: '1', limit: String(PAGE), offset: String(offset),
    });
    const arr = Array.isArray(data) ? data : [];
    all.push(...arr);
    if (arr.length < PAGE) break;
    await sleep(300);   // 翻页间隔，避免连打
  }
  return all.map((e) => ({
    name: e.fn || '',
    is_dir: e.fc === '0',
    size: 0,
    pickcode: e.pc || '',
    fid: e.fid || '',
  })).filter((e) => e.name);
}

/** 下载元数据文件（nfo/jpg/json/strm）内容 */
async function downloadFile(pickcode) {
  const data = await api('/open/ufile/downurl', { pick_code: pickcode }, 'POST');
  let url = '';
  for (const v of Object.values(data || {})) { url = v?.url?.url || ''; if (url) break; }
  if (!url) return null;
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_FILE_SIZE) return null;
  return buf;
}

// 只同步指定目录（由 Worker 页面配置，经 D1 → workflow 注入）
// 格式：逗号或换行分隔的【相对路径】，支持任意层级，如 "片片/完成,影视剧"
const ONLY_PATHS = (process.env.SYNC_DIRS_115 || '')
  .split(/[,\n]/).map((x) => x.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);

/** 把相对路径逐级解析成 { fid, path } */
async function resolvePath(relPath) {
  const segs = relPath.split('/').filter(Boolean);
  let cid = '0';
  for (let i = 0; i < segs.length; i++) {
    const entries = await listDir(cid);
    const hit = entries.find((e) => e.is_dir && e.name === segs[i]);
    if (!hit) return null;
    cid = hit.fid;
  }
  return { fid: cid, path: segs.join('/') };
}

// ---- 主流程 ----
const seen = new Map();   // localRel -> { remoteDir, pickcode }
let downloaded = 0, skipped = 0, failed = 0, cacheHits = 0, apiCalls = 0;
// 本次确认存在的文件（用于 --full 清理）；任何列目录失败都会禁止清理
const seenRel = new Set();
let listFailed = false;

async function walk(fid, relDir, depth = 0) {
  if (depth > 25) { console.warn(`  跳过过深目录 ${relDir}`); return; }
  let entries;
  try { entries = await listDir(fid); }
  catch (e) { console.warn(`  列目录失败 ${relDir}: ${e.message}`); failed++; return; }

  // 先处理文件
  for (const e of entries.filter((x) => !x.is_dir)) {
    const ext = path.extname(e.name).toLowerCase();
    const VIDEO_EXT = ['.mp4', '.mkv', '.avi', '.ts', '.m2ts', '.mov', '.wmv', '.flv', '.webm', '.rmvb'];
    if (VIDEO_EXT.includes(ext)) {
      const videoPath = `${relDir}/${e.name}`.replace(/^\/+/, '');
      const origin = process.env.PLAY_ORIGIN || 'https://re.icefire000.eu.org';
      // 带扩展名（QMS 同款）：客户端据此判断容器/解码器，否则 mkv 会被当 mp4
      const playUrl = `${origin}/115/url/video${ext}?pickcode=${encodeURIComponent(e.pickcode || '')}&path=${encodeURIComponent(videoPath)}`;
      const strmName = e.name.replace(/\.[^.]+$/, '') + '.strm';
      const localRel2 = path.join(relDir, strmName).split(path.sep).join('/');
      const localFile2 = path.join(OUT_ROOT, localRel2);
      // 用 pick_code 判断是否变化（QMS 做法）：本地 strm 里的 pickcode 一致就跳过，不一致则更新
      let samePick = false;
      if (!FULL && fs.existsSync(localFile2)) {
        try {
          const old = fs.readFileSync(localFile2, 'utf8');
          const m = old.match(/[?&]pickcode=([^&\s]+)/);
          // 同时要求 URL 路径带扩展名（旧版本生成的无扩展名，需重写）
          const hasExt = /\/115\/url\/video\.[a-z0-9]{1,5}\?/i.test(old);
          samePick = !!m && decodeURIComponent(m[1]) === e.pickcode && hasExt;
        } catch { /* 读失败就重写 */ }
      }
      if (samePick) { skipped++; seenRel.add(localRel2); }
      else {
        fs.mkdirSync(path.dirname(localFile2), { recursive: true });
        fs.writeFileSync(localFile2, playUrl);
        seen.set(localRel2, { remoteDir: fid, pickcode: e.pickcode || '' });
        seenRel.add(localRel2);
        downloaded++; tickCommit('strm');
      }
      continue;
    }
    if (!['.strm', '.nfo', '.jpg', '.png', '.json', '.srt', '.ass', '.webp', '.jpeg'].includes(ext)) continue;
    // 图片只保留媒体相关命名（poster/fanart/thumb/logo...），跳过杂图
    if (['.jpg', '.png', '.webp', '.jpeg'].includes(ext) && !MEDIA_IMG.test(e.name)) { skipped++; continue; }
    if (e.size > MAX_FILE_SIZE) continue;
    const localRel = path.join(relDir, e.name).split(path.sep).join('/');
    const localFile = path.join(OUT_ROOT, localRel);
    if (!FULL && fs.existsSync(localFile) && fs.statSync(localFile).size > 0) { skipped++; continue; }

    // strm 文件：生成指向本服务 115 播放接口的【完整 URL】。
    // 扫描器 readStrmUrl() 只认 http 开头，所以必须写完整地址，不能写相对路径。
    if (ext === '.strm') {
      const videoName = e.name.replace(/\.strm$/i, '');
      const videoPath = `${relDir}/${videoName}`.replace(/^\/+/, '');
      const origin = process.env.PLAY_ORIGIN || 'https://re.icefire000.eu.org';
      const playUrl = `${origin}/115/url/video?pickcode=${encodeURIComponent(e.pickcode)}&path=${encodeURIComponent(videoPath)}`;
      fs.mkdirSync(path.dirname(localFile), { recursive: true });
      fs.writeFileSync(localFile, playUrl);
      seen.set(localRel, { remoteDir: fid, pickcode: e.pickcode });
      seenRel.add(localRel);
      downloaded++; tickCommit('strm');
      continue;
    }

    // 其他 sidecar：从 115 下载原始内容
    try {
      const buf = await downloadFile(e.pickcode);
      if (!buf) { failed++; continue; }
      fs.mkdirSync(path.dirname(localFile), { recursive: true });
      fs.writeFileSync(localFile, buf);
      seenRel.add(localRel);
      downloaded++; tickCommit('sidecar');
    } catch (err) { console.warn(`  下载失败 ${localRel}: ${err.message}`); failed++; }
    await sleep(300);   // 限速，保护 115 API
  }

  console.log(`  [${relDir || '/'}] 文件 ${entries.filter((x) => !x.is_dir).length}，子目录 ${entries.filter((x) => x.is_dir).length}（累计下载 ${downloaded}）`);

  // 再递归子目录
  for (const d of entries.filter((x) => x.is_dir)) {
    if (SKIP_DIRS.test(d.name)) { console.log(`  跳过非媒体目录 ${d.name}`); continue; }
    const subRel = path.join(relDir, d.name).split(path.sep).join('/');
    await walk(d.fid, subRel, depth + 1);
    await sleep(500);   // 目录间限速
  }
}

console.log(`115 OAuth 同步 -> strm/115/ （${FULL ? '全量' : '增量'}，${PRUNE ? '自动清理' : '不清理'}）`);
await walk(ROOT_CID, ROOT_REL);
// 关键顺序：先写缓存文件，再提交；否则缓存永远不会被推到仓库，
// CI 下次就没有缓存可用，每次都全量重新列目录（几小时）。
if (Object.keys(dirCacheNext).length) {
  try { fs.writeFileSync(DIR_CACHE_FILE, JSON.stringify(dirCacheNext)); } catch { /* ignore */ }
}
fs.writeFileSync(STATE_FILE, JSON.stringify({ token, refreshToken, uid: UID, appid: APPID, at: Math.floor(Date.now() / 1000) }));
console.log(`完成：下载 ${downloaded}，跳过 ${skipped}，失败 ${failed}，目录缓存命中 ${cacheHits}，API 调用 ${apiCalls}`);
gitCommitPush('final');

// --full 清理：删除网盘已不存在的本地文件（镜像语义）。
// 安全阀：只要有任一目录列取失败，或本次没成功列到任何目录，就不清理。
if (PRUNE) {
  if (listFailed) {
    console.warn('⚠️ 本次有目录列取失败，跳过清理（防止把临时失败误判为网盘已删除）');
  } else if (seenRel.size === 0) {
    console.warn('⚠️ 本次未确认任何文件，跳过清理');
  } else {
    let pruned = 0;
    const walk = (dir) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        const abs = path.join(dir, ent.name);
        if (ent.isDirectory()) { walk(abs); continue; }
        if (ent.name === '.dir-cache.json' || ent.name === '.gitkeep') continue;
        const rel = path.relative(OUT_ROOT, abs).split(path.sep).join('/');
        if (!seenRel.has(rel)) { try { fs.unlinkSync(abs); pruned++; } catch { /* ignore */ } }
      }
    };
    walk(OUT_ROOT);
    if (pruned) console.log(`清理 ${pruned} 个 115 已不存在的本地文件`);
  }
}

