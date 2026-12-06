#!/usr/bin/env node
/**
 * 115 开放平台 OAuth 同步器（与 OpenList 方式并存）
 *
 * 用 115 官方 API（proapi.115.com）遍历目录，把元数据文件（.strm/.nfo/.jpg/.json）
 * 镜像到仓库 strm/115/<账号>/。视频本体不下载。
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

// 媒体树：媒体库根可能在仓库 / OneDrive / 139 / OpenList，同步產物统一走它
const TREE115 = await openTreeAsync({ index: false });
const MEDIA_ABS115 = strmAbs();
const rel115 = (abs) => path.relative(MEDIA_ABS115, abs).split(path.sep).join('/');
async function writeMedia115(abs, buf) {
  if (TREE115.kind === 'repo') { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, buf); return; }
  await TREE115.write(rel115(abs), buf);
}
import { openTreeAsync } from './lib/tree.mjs';
import { strmAbs } from './lib/paths.mjs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
// 账号名由 Actions 传入 SYNC_ACCOUNT，缺省 default；输出根加上账号层
const ACCOUNT = (process.env.SYNC_ACCOUNT || 'default').trim() || 'default';
const OUT_ROOT = strmAbs('115', ACCOUNT);   // 镜像到 <媒体库根>/115/<账号>/
// ROOT 级状态文件也加账号后缀，避免多账号互相覆盖 token
const STATE_FILE = path.join(ROOT, `.sync-115-${ACCOUNT}-state.json`);
// 放在 strm/115/<账号>/ 下，随同步一起提交，CI 才有缓存可用
const DIR_CACHE_FILE = path.join(OUT_ROOT, '.dir-cache.json');
// 115 接口节流：QMS 默认 1 QPS，这里老老实实 1000ms
const FILE_DELAY = Number(process.env.SYNC_FILE_DELAY || 1000);

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const OPEN_API = 'https://proapi.115.com';
const FULL = process.argv.includes('--full');
const cidArg = process.argv.indexOf('--cid');
const ROOT_CID = cidArg >= 0 ? (process.argv[cidArg + 1] || '0') : '0';
const relArg = process.argv.indexOf('--rel');
const ROOT_REL = relArg >= 0 ? (process.argv[relArg + 1] || '') : '';
// 从 Worker 页面配置的同步目录（逗号分隔，如 "片片/完成,其他"）；为空表示全量
// 兼容旧环境变量名 SYNC_DIRS_115，优先使用通用的 SYNC_DIRS
const SYNC_DIRS = (process.env.SYNC_DIRS || process.env.SYNC_DIRS_115 || '')
  .split(',').map((x) => x.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
if (SYNC_DIRS.length) console.log(`同步目录（页面配置）：${SYNC_DIRS.join(', ')}`);
else {
  console.log('未配置同步目录 → 不执行 115 同步（在设置页「同步目录」里选择要同步的目录）');
  process.exit(0);
}
const MAX_FILE_SIZE = 20 * 1024 * 1024;
// 只下载媒体相关图片（避免把几千张杂图拉下来）
const MEDIA_IMG = /^(poster|fanart|thumb|logo|clearlogo|banner|backdrop|disc|folder|cover|extrafanart)/i;
// 明确跳过的大目录（AI换脸图集等非媒体内容）
const SKIP_DIRS = /^(云下载|最近接收)$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    // token 失效：尝试用 refresh_token 自动刷新后重试
    if (j.code === 40140123 || j.code === 40140124 || j.code === 40140125 || j.code === 40140126) {
      if (!refreshToken) throw new Error(`115 token 失效(${j.code})且无 refresh_token，请重新授权`);
      console.log('  token 失效，尝试自动刷新…');
      const rr = await fetch('https://passportapi.115.com/open/refreshToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
        body: new URLSearchParams({ refresh_token: refreshToken }).toString(),
        signal: AbortSignal.timeout(30000),
      });
      const rj = await rr.json();
      if (!rj.data?.access_token) throw new Error(`115 token 刷新失败，请在管理页重新授权`);
      token = rj.data.access_token;
      refreshToken = rj.data.refresh_token || refreshToken;
      fs.writeFileSync(STATE_FILE, JSON.stringify({ token, refreshToken, uid: UID, appid: APPID }));
      continue;   // 用新 token 重试
    }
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
  if (j.code === 40140126 || j.code === 40140125 || j.code === 40140124 || j.code === 40140123) {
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
    await sleep(FILE_DELAY);   // 翻页间隔（对齐 115 的 1 QPS）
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

// ---- 主流程 ----
const seen = new Map();   // localRel -> { remoteDir, pickcode }
let downloaded = 0, skipped = 0, failed = 0, cacheHits = 0, apiCalls = 0;

async function walk(fid, relDir, depth = 0) {
  if (depth > 12) { console.warn(`  跳过过深目录 ${relDir}`); return; }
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
      const playUrl = `${origin}/115/url/video?pickcode=${encodeURIComponent(e.pickcode || '')}&path=${encodeURIComponent(videoPath)}&acct=${encodeURIComponent(ACCOUNT)}`;
      const strmName = e.name.replace(/\.[^.]+$/, '') + '.strm';
      const localRel2 = path.join(relDir, strmName).split(path.sep).join('/');
      const localFile2 = path.join(OUT_ROOT, localRel2);
      if (!FULL && fs.existsSync(localFile2) && fs.statSync(localFile2).size > 0) { skipped++; }
      else {
        await writeMedia115(localFile2, playUrl);
        seen.set(localRel2, { remoteDir: fid, pickcode: e.pickcode || '' });
        downloaded++;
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

    // strm 文件：网盘里原本就是 strm（如 trailer.strm，内容是外链），
    // 必须原样下载保留，不改写成 115 播放地址 —— 只有媒体文件(mkv/mp4...)才生成播放 strm。
    if (ext === '.strm') {
      fs.mkdirSync(path.dirname(localFile), { recursive: true });
      const buf = await downloadFile(e.pickcode);
      if (buf) { await writeMedia115(localFile, buf); downloaded++; }
      else { failed++; }
      await sleep(FILE_DELAY);
      continue;
    }

    // 其他 sidecar：从 115 下载原始内容
    try {
      const buf = await downloadFile(e.pickcode);
      if (!buf) { failed++; continue; }
      await writeMedia115(localFile, buf);
      downloaded++;
    } catch (err) { console.warn(`  下载失败 ${localRel}: ${err.message}`); failed++; }
    await sleep(FILE_DELAY);   // 限速：1 QPS
  }

  // 再递归子目录
  for (const d of entries.filter((x) => x.is_dir)) {
    if (SKIP_DIRS.test(d.name)) { console.log(`  跳过非媒体目录 ${d.name}`); continue; }
    const subRel = path.join(relDir, d.name).split(path.sep).join('/');
    // 页面配置了同步目录时：只进入在这些目录下的分支
    if (SYNC_DIRS.length && depth === 0 && !SYNC_DIRS.some((p) => p === d.name || p.startsWith(d.name + '/'))) {
      continue;
    }
    await walk(d.fid, subRel, depth + 1);
    await sleep(FILE_DELAY);   // 目录间限速
  }
}

console.log(`115 OAuth 同步 -> strm/115/${ACCOUNT}/ （${FULL ? '全量' : '增量'}）`);
await walk(ROOT_CID, ROOT_REL);
console.log(`完成：下载 ${downloaded}，跳过 ${skipped}，失败 ${failed}，目录缓存命中 ${cacheHits}，API 调用 ${apiCalls}`);
// 只在有结果时写回缓存（避免异常运行把缓存清空）
if (Object.keys(dirCacheNext).length) {
  try { fs.writeFileSync(DIR_CACHE_FILE, JSON.stringify(dirCacheNext)); } catch { /* ignore */ }
}
fs.writeFileSync(STATE_FILE, JSON.stringify({ token, refreshToken, uid: UID, appid: APPID, at: Math.floor(Date.now() / 1000) }));
