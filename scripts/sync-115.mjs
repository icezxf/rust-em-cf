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
import { strmAbs, mediaPath } from './lib/paths.mjs';
import path from 'node:path';
import { VIDEO_EXT } from './lib/media-ext.mjs';
import { MAX_SIDECAR_BYTES } from './lib/sync-shared.mjs';
// 115 的所有 API 请求都必须先 await throttle115.take()（1 QPS 令牌桶）
import { throttle115 } from './lib/v115-client.mjs';
import { runSync } from './lib/sync-engine.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
// 账号名由 Actions 从面板（sync_config）传入 SYNC_ACCOUNT；输出根加上账号层
const ACCOUNT = String(process.env.SYNC_ACCOUNT || '').trim();
// 不设兜底账号：账号由工作流从面板（sync_config）注入，为空说明配置缺失，直接报错
if (!ACCOUNT) {
  console.error(`缺少 SYNC_ACCOUNT：请检查面板里 115 同步配置的账号名（不做 default 兜底）`);
  process.exit(1);
}
const OUT_ROOT = strmAbs('115', ACCOUNT);   // 镜像到 <媒体库根>/115/<账号>/
// ROOT 级状态文件也加账号后缀，避免多账号互相覆盖 token
// 状态文件放进树里（115/<账号>/.sync-state.json）：以前放仓库根目录、
// 而 workflow 只 git add strm/115，所以它每轮都是空的、fileId→路径 映射跨轮无效。
const STATE_FILE_REL = `115/${ACCOUNT}/.sync-state.json`;
const STATE_FILE = path.join(ROOT, `.sync-115-${ACCOUNT}-state.json`);
// 放在 strm/115/<账号>/ 下，随同步一起提交，CI 才有缓存可用
const DIR_CACHE_FILE = path.join(OUT_ROOT, '.dir-cache.json');
// 115 接口节流：QMS 默认 1 QPS，这里老老实实 1000ms
// 115 API 的 1 QPS 由 lib/v115-client.mjs 的 throttle115 统一负责，
// 这里再对每个文件 sleep 1 秒是**双重节流**：写 strm 是纯本地操作、不调 API，
// 却被硬等 1 秒。默认改成 0，需要更保守时用 SYNC_FILE_DELAY 显式设置。
const FILE_DELAY = Number(process.env.SYNC_FILE_DELAY ?? 0);
// 同步清单：媒体树在远端（OneDrive）时，本地 fs.stat 判断不了「文件是不是新的」，
// 会导致每次同步都把每个 strm 重写一遍（每次远端写 ≈2.5 秒）。
// 清单存在树里，只写「签名变化」的文件。
const INDEX_REL = `115/${ACCOUNT}/.sync-index.json`;
let SYNC_INDEX = {};
// 签名 = pickcode（139 用 fileId）：网盘换文件/重传会变，重命名不变。
// 刮削侧写树时也用同一个口径写进清单，sync 下一轮就能直接跳过（不再重复写远端）。
// strm 内容由 playUrl 拼出：origin / pickcode / rel / account。
// 前三者里 rel 是 SYNC_INDEX 的 key、pickcode 在签名里，只有 origin 会因改域名而变，
// 所以把 origin 也纳入签名（第 4 段）——改 PLAY_ORIGIN 后签名不匹配 → 自动重写。
const PLAY_ORIGIN = process.env.PLAY_ORIGIN || 'https://re.icefire000.eu.org';
const sigOf = (e) => `${e.pickcode || e.ref || ''}|${e.size ?? ''}|${e.mtime ?? ''}|${PLAY_ORIGIN}`;
// 刮削写树时只能登记 pickcode（它拿不到 mtime），所以要允许「只比 pickcode」
const sigMatch = (stored, e) => {
  if (!stored) return false;
  const pc = String(e.pickcode || e.ref || '');
  if (stored === pc) return true;                 // 刮削侧只登记 pickcode
  const [spc, ssize, smtime, sorigin] = String(stored).split('|');
  if (spc !== pc) return false;
  if (String(e.size ?? '') !== String(ssize ?? '')) return false;   // 大小必须一致
  // 第 4 段 origin：只在新索引（带 origin）时比较；旧 3 段索引放行（避免升级后全量重写）
  if (sorigin && sorigin !== PLAY_ORIGIN) return false;
  const a = Number(smtime) || 0;
  const b = Number(e.mtime) || 0;
  if (!a || !b) return true;                      // 任一侧没时间就不比时间
  // 2 秒容差（cloud139 同款）：避免时间戳舍入差异导致反复重写
  return Math.abs(a - b) <= 2;
};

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
const MAX_FILE_SIZE = MAX_SIDECAR_BYTES;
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

/**
 * 回读 D1 里的最新 115 token。
 * Worker 每 5 分钟跑一次 refreshDue115（剩余 <30 分钟就换新），换新会让旧 access_token 立刻失效，
 * 所以跑得久的同步脚本中途必然撞上 40140126 —— 这时不能报错，读新 token 重试即可。
 */
/** 请 Worker 刷新 token（Worker 是唯一刷新方；CI 用共享密钥鉴权） */
async function askWorkerRefresh() {
  const origin = process.env.PLAY_ORIGIN || 'https://re.icefire000.eu.org';
  const secret = process.env.CI_REFRESH_TOKEN || '';
  if (!secret) return false;
  try {
    const r = await fetch(`${origin}/api/115/refresh?account=${encodeURIComponent(ACCOUNT)}`, {
      method: 'POST',
      headers: { 'X-CI-Token': secret },
      signal: AbortSignal.timeout(30000),
    });
    const j = await r.json().catch(() => ({}));
    if (j && j.ok) { console.log('  已请求 Worker 刷新 token'); return true; }
    console.warn(`  Worker 刷新返回异常：${JSON.stringify(j).slice(0, 120)}`);
    return false;
  } catch (e) {
    console.warn(`  请求 Worker 刷新失败：${(e.message || '').slice(0, 60)}`);
    return false;
  }
}

/**
 * 单飞刷新：并发请求同时撞 401 时只允许一个去刷，其余等结果。
 * 否则每个 401 各自请求 Worker（实测 1 秒 15 次）→ refresh_token 反复轮换 → token 被打死。
 */
let refreshFlight = null;
let refreshCooldownUntil = 0;
async function ensureTokenRefresh() {
  if (refreshFlight) return refreshFlight;
  if (Date.now() < refreshCooldownUntil) return false;
  refreshFlight = (async () => {
    try {
      if (await reloadTokenFromD1()) return true;
      if (!(await askWorkerRefresh())) return false;
      for (let i = 0; i < 10; i += 1) {
        await sleep(1000);
        if (await reloadTokenFromD1()) return true;
      }
      return false;
    } finally {
      refreshFlight = null;
      refreshCooldownUntil = Date.now() + 30_000;
    }
  })();
  return refreshFlight;
}

async function reloadTokenFromD1() {
  const dbId = process.env.CF_D1_DATABASE_ID;
  const cfToken = process.env.CLOUDFLARE_API_TOKEN;
  const acct = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!dbId || !cfToken || !acct) return false;
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/d1/database/${dbId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: `SELECT credentials FROM drive_accounts WHERE driver='115' AND name='${ACCOUNT.replace(/'/g, "''")}' LIMIT 1` }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json();
    const raw = j?.result?.[0]?.results?.[0]?.credentials;
    if (!raw) return false;
    const c = JSON.parse(raw);
    if (c?.access_token && c.access_token !== token) {
      token = c.access_token;
      console.log('  token 已被 Worker 刷新，已回读新 token 继续');
      return true;
    }
    return false;
  } catch { return false; }
}
let refreshToken = REFRESH;

/** 115 open API 请求：token 放 Authorization: Bearer 头 */
// QMS 风格风控：限流/服务异常退避重试（默认 60 秒起步），其余错误立即失败
const RETRY_MAX = 1;              // 重试次数（超时目录本轮放弃，下轮再来）
const RETRY_DELAY = 3_000;        // 退避 3 秒（30s 累几十个目录就是十几分钟）

async function api(endpoint, params = {}, method = 'GET', raw = false) {
  const q = new URLSearchParams(params);
  const isGet = method === 'GET';
  const doFetch = async (tok) => {
    const url = isGet ? `${OPEN_API}${endpoint}?${q}` : `${OPEN_API}${endpoint}`;
    const init = {
      method,
      headers: { Authorization: `Bearer ${tok}`, 'User-Agent': UA, ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }) },
    };
    if (!isGet) init.body = q.toString();
    // 并发 8 时令牌桶排队最长要等 8 秒+冷却；若把 30s 计时器建在排队之前，
    // 等待时间会吃掉超时预算 → 大量「aborted due to timeout」。拿到令牌后再计时。
    await throttle115.take();
    init.signal = AbortSignal.timeout(30000);
    apiCalls++;
    const r = await fetch(url, init);
    return r.json();
  };
  let j;
  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    // 网络层错误（fetch failed / 超时 / 非 JSON）也要重试：
    // 之前直接冒泡到 walk → 「列目录失败 /: fetch failed」→ 整棵树跳过，同步残缺。
    try {
      j = await doFetch(token);
      if (!j || typeof j !== 'object') throw new Error('115 返回非 JSON');
    } catch (e) {
      failReasons.timeout += attempt + 1;
      if (attempt < RETRY_MAX) {
        console.warn(`  115 网络异常 ${(e.message || '').slice(0, 50)}，${RETRY_DELAY / 1000}s 后重试（${attempt + 1}/${RETRY_MAX}）`);
        await sleep(RETRY_DELAY * (attempt + 1));
        continue;
      }
      throw e;
    }
    // 限流/服务异常：退避后重试；token 失效交给 Worker 刷新
    if (j.code === 40140123 || j.code === 40140124 || j.code === 40140125 || j.code === 40140126) {
      // 多半是 Worker 定时刷新把旧 token 作废了：回读 D1 拿新 token 后重试，
      // 而不是整轮同步失败（以前就是这里导致「只同步了一部分」）
      if (await ensureTokenRefresh() && attempt < RETRY_MAX) continue;
      failReasons.token += 1;
      throw new Error(`115 token 已失效(${j.code})：刷新冷却中或 Worker 未能刷新，稍后重试`);
    }
    // 限流统一走下面的退避（不再额外 cooldown(60s)，否则和退避叠加会累进到几十分钟）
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
  // 兜底不再自动刷新：见上面的说明
  if (j.state !== true && j.state !== 1 && j.code !== 200) {
    if (j.code === 770004 || j.code === 406) { await sleep(5000); throw new Error(`115 限流 ${j.code}`); }
    throw new Error(`115 API ${endpoint} 失败: ${j.code} ${j.message || j.errno || ''}`);
  }
  return raw ? j : j.data;
}

/**
 * 全树文件清单：`cur=0&show_dir=0` 让 115 递归返回该目录下**所有层级**的文件
 * （默认参数只返回直接子项）。带 count 可校验完整性，1150/页。
 * 关键：这次调用把「196 次逐目录列」压成「6 次分页」，是同步提速的核心。
 */
async function listAllFiles(rootCid) {
  const PAGE = 1150;
  const out = [];
  let expected = -1;
  let complete = true;
  for (let page = 0; page < 500; page += 1) {
    const offset = page * PAGE;
    let j = await api('/open/ufile/files', {
      cid: rootCid, limit: String(PAGE), offset: String(offset), show_dir: '0', cur: '0',
    }, 'GET', true);
    let arr = Array.isArray(j && j.data) ? j.data : [];
    if (arr.length === 0) {   // 115 偶发空页（不是真结尾）
      await sleep(300);
      j = await api('/open/ufile/files', {
        cid: rootCid, limit: String(PAGE), offset: String(offset), show_dir: '0', cur: '0',
      }, 'GET', true);
      arr = Array.isArray(j && j.data) ? j.data : [];
    }
    for (const e of arr) {
      out.push({
        fid: String(e.fid || ''), name: String(e.fn || ''), pid: String(e.pid || ''),
        size: Number(e.fs) || 0, mtime: Number(e.upt) || Number(e.uppt) || 0, pickcode: String(e.pc || ''),
      });
    }
    if (page === 0 && j && typeof j.count === 'number') expected = j.count;
    if (arr.length < PAGE) break;
  }
  if (expected >= 0 && out.length !== expected) complete = false;
  return { files: out, complete, expected };
}

/**
 * 目录映射（pid → {n:目录名, p:父pid}）：持久化在媒体树里。
 * 有了它就能从「全树文件清单」的 pid 直接拼出完整路径，不必逐目录列。
 * 目录改名不会改 pid → 映射会过期，所以超过 7 天强制重建一次。
 */
const DIRMAP_REL = `115/${ACCOUNT}/.dir-map.json`;
// 映射有效期：过期后那一轮会退回逐目录 walk（约 18 分钟）来重建，成本较高。
// 目录改名不会改 pid，所以映射会过期；改名很罕见，取 7 天折中。
// 想立刻重建：SYNC_115_REBUILD_MAP=1
const DIRMAP_MAX_AGE = 7 * 86400;
let dirMap = {};
let prevFileCount = 0;   // 上一轮全树清单的文件数（用于骤降检测）
let lastSnapCount = 0;   // 本轮全树清单条数（落盘给下一轮比对）
{
  try {
    const raw = TREE115.kind === 'repo' ? '' : String((await TREE115.read(DIRMAP_REL)) || '');
    const obj = raw ? JSON.parse(raw) : {};
    dirMap = obj.dirs || {};
    prevFileCount = Number(obj.files) || 0;
    const at = Number(obj.at) || 0;
    if (process.env.SYNC_115_REBUILD_MAP === '1') { dirMap = {}; console.log('  按 SYNC_115_REBUILD_MAP=1 强制重建目录映射'); }
    if (at && Math.floor(Date.now() / 1000) - at > DIRMAP_MAX_AGE) {
      console.log('  目录映射已超过 7 天，本轮强制重建');
      dirMap = {};
    }
  } catch { dirMap = {}; }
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
  // 保留 115 列表响应里的关键字段（之前 size 写死 0、时间全丢，
  // 导致无法判断“目录/文件有没有变”，只能靠 13h 盲缓存）
  //   fs=大小  upt=修改时间  uppt=上传时间  sha1=内容指纹
  return all.map((e) => ({
    name: e.fn || '',
    is_dir: e.fc === '0',
    size: Number(e.fs) || 0,
    mtime: Number(e.upt) || Number(e.uppt) || 0,
    sha1: String(e.sha1 || ''),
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

/**
 * 全树文件清单：`cur=0&show_dir=0` 让 115 递归返回该目录下**所有层级**的文件
 * （默认参数只返回直接子项）。带 count 可校验完整性，1150/页分页。
 * 用途：整棵树「有没有变」用一份清单就能判断，不必逐目录重列。
 */
// ---- 主流程 ----
let downloaded = 0, skipped = 0, failed = 0, cacheHits = 0, apiCalls = 0;
const failReasons = { token: 0, timeout: 0, other: 0 };
let pruned = 0;

console.log(`115 OAuth 同步 -> strm/115/${ACCOUNT}/ （${FULL ? '全量' : '增量'}）`);
// 不设脚本级超时：大库同步本就需要较长时间，由 workflow 的 timeout-minutes 兜底

// 加载同步清单（远端树时用它做增量判断；repo 树仍走本地 mtime）
if (TREE115.kind !== 'repo' && !FULL) {
  try {
    const raw = await TREE115.read(INDEX_REL);
    SYNC_INDEX = raw ? JSON.parse(String(raw)) : {};
    console.log(`  同步清单：${Object.keys(SYNC_INDEX).length} 条（命中则跳过远端写入）`);
  } catch { SYNC_INDEX = {}; }
}
const isFreshRemote = (rel, e) => {
  if (TREE115.kind === 'repo') return false;          // repo 树走原来的本地判断
  // 用 sigMatch（2 秒 mtime 容差 + 兼容刮削侧只登记 pickcode + origin 比较）：
  // 签名没变 → 上一轮已写且内容（URL）相同 → 跳过「读 OneDrive 比对」和写入。
  return sigMatch(SYNC_INDEX[rel], e);
};
/**
 * 目标目录里「有哪些文件」。
 * 远端树（OneDrive）每个目录列一次要 1~2 秒，几十个目录就是一分多钟；
 * 而 SYNC_INDEX 本身就是我们写过的全部文件清单 —— 直接按前缀推断即可，零 API 调用。
 * 返回 null 表示“这个目录清单里没有记录”（未知），引擎会跳过该目录的 prune。
 */
/**
 * 镜像目录的**真实内容**（QMS：每轮现列，不缓存）。返回 {files, dirs}；
 * 列不到返回 null → 引擎本轮不删该目录里的任何东西（安全）。
 */
const listLocalRemote = async (relDir) => {
  if (TREE115.kind === 'repo') return null;           // repo 树交给引擎用 fs
  try {
    const ents = await TREE115.list(mediaPath('115', ACCOUNT, relDir));
    return {
      files: (ents || []).filter((x) => !x.dir).map((x) => x.name),
      dirs: (ents || []).filter((x) => x.dir).map((x) => x.name),
    };
  } catch { return null; }
};
let dirMapDirty = 0;
async function flushDirMap() {
  dirMapDirty = 0;
  try {
    const body = JSON.stringify({ at: Math.floor(Date.now() / 1000), files: lastSnapCount || prevFileCount, dirs: dirMap });
    if (TREE115.kind === 'repo') return;
    await TREE115.write(DIRMAP_REL, body);
  } catch { /* 落盘失败不影响同步，下轮退回逐目录 */ }
}

/**
 * 快速路径：先用 `cur=0` 全树文件清单（约 6 次调用）拿到所有文件，
 * 再用持久化的「pid → 目录名」映射拼出路径 —— 完全不需要逐目录列（196 次）。
 * 条件：清单完整 + 所有文件 pid 都在映射里（新增目录会让 pid 未知 → 退回逐目录 walk）。
 */
let fastPath = false;
let virtualKids = new Map();   // pid -> entries（从各同步根的文件清单 + 目录映射合成）
const ROOTS = [];              // [{rel, cid}] 每个同步目录一个根

/** 解析同步目录 → cid（逐段按名字定位，顺带补目录映射） */
async function resolveDirCid(rel) {
  let cid = String(ROOT_CID || '0');
  for (const seg of String(rel || '').split('/').filter(Boolean)) {
    const arr = await listDir(cid);
    const hit = arr.find((e) => e.is_dir && e.name === seg);
    if (!hit) throw new Error(`同步目录不存在：${rel}（段 ${seg}）`);
    dirMap[String(hit.fid)] = { n: hit.name, p: String(cid) };
    cid = String(hit.fid);
  }
  return cid;
}

for (const d of (SYNC_DIRS.length ? SYNC_DIRS : [ROOT_REL || ''])) {
  try { ROOTS.push({ rel: String(d).replace(/^\/+/, ''), cid: await resolveDirCid(d) }); }
  catch (e) { console.warn(`  ${e.message} → 跳过该同步目录`); }
}
if (!ROOTS.length) { console.log('没有可同步的目录，退出'); process.exit(0); }
console.log(`  同步根：${ROOTS.map((r) => `${r.rel || '/'}`).join('，')}`);

// 快速路径：**按同步根分别**拉全树清单（天然只含范围内文件）。
// 之前按账号根拉，会把「未完成/云下载」这类范围外目录也带进来，
// 那些目录永远 walk 不到 → 映射永远补不全 → 每轮都退回逐目录（等于没用）。
if (!FULL && process.env.SYNC_115_FASTPATH !== '0') {
  let ok = true;
  let reason = '';
  let totalFiles = 0;
  const byPid = new Map();
  const add = (pid, e) => { if (!byPid.has(pid)) byPid.set(pid, []); byPid.get(pid).push(e); };
  // 反向子目录索引：父 pid -> [子 pid]
  const children = new Map();
  for (const [pid, info] of Object.entries(dirMap)) {
    if (!info || !info.p) continue;
    const p = String(info.p);
    if (!children.has(p)) children.set(p, []);
    children.get(p).push(pid);
  }
  const reachAll = new Set();
  for (const root of ROOTS) {
    let snap = null;
    try { snap = await listAllFiles(root.cid); }
    catch (e) { ok = false; reason = `${root.rel} 清单失败：${String(e.message || e).slice(0, 40)}`; break; }
    if (!snap.complete) { ok = false; reason = `${root.rel} 清单不完整（${snap.files.length}/${snap.expected}）`; break; }
    // 该根可达的目录（从映射反推）
    const reach = new Set([String(root.cid)]);
    const stack = [String(root.cid)];
    while (stack.length) {
      const cur = stack.pop();
      for (const c of children.get(cur) || []) if (!reach.has(c)) { reach.add(c); stack.push(c); }
    }
    const unknown = snap.files.filter((f) => !reach.has(String(f.pid)));
    if (unknown.length) {
      ok = false;
      reason = `${root.rel} 下有 ${unknown.length} 个文件属于未映射目录（多半是新增目录）`;
      break;
    }
    totalFiles += snap.files.length;
    for (const f of snap.files) {
      add(String(f.pid), {
        name: f.name, isDir: false, is_dir: false, size: f.size, mtime: f.mtime,
        pickcode: f.pickcode, fid: f.fid, ref: f.fid,
      });
    }
    for (const pid of reach) reachAll.add(pid);
  }
  if (ok) {
    // 目录子项：只挂「可达集合」里的，且保证父节点也在集合里
    const addedDirPid = new Set();
    for (const pid of reachAll) {
      const info = dirMap[pid];
      if (!info || !info.n || !info.p) continue;
      if (!reachAll.has(String(info.p)) && !ROOTS.some((r) => String(r.cid) === String(info.p))) continue;
      if (addedDirPid.has(pid)) continue;
      addedDirPid.add(pid);
      add(String(info.p), { name: info.n, isDir: true, is_dir: true, fid: pid, ref: pid });
    }
    if (prevFileCount > 0 && totalFiles < prevFileCount * 0.5) {
      ok = false;
      reason = `清单数量骤降（${totalFiles} < 上轮 ${prevFileCount} 的一半）`;
    } else {
      virtualKids = byPid;
      fastPath = true;
      lastSnapCount = totalFiles;
      const dirs = Object.keys(dirMap).length;
      console.log(`  快速路径：${ROOTS.length} 个根合计 ${totalFiles} 个文件 + 目录映射 ${dirs} 条 → 不逐目录列`);
    }
  }
  if (!ok) console.log(`  不走快速路径：${reason} → 逐目录 walk（本轮会补全目录映射）`);
}

// 上一轮的 fileId → 镜像路径状态：块外也要用（末尾写回），所以声明在这里。
// 之前在块内 `let prevState`，而写回在块外 → ReferenceError: prevState is not defined
// （日志「状态写入失败：prevState is not defined」，每轮都写不上状态）。
let prevState = {};
{
  const adapter = {
    list: async (ref) => {
      const key = String(ref);
      if (fastPath) {
        const kids = virtualKids.get(key);
        if (kids) return kids;
      }
      const arr = await listDir(ref);
      // 记录目录映射（pid → 名称/父pid），供下一轮走快速路径
      for (const e of arr) {
        if (e.is_dir && e.fid) { dirMap[String(e.fid)] = { n: e.name, p: key }; dirMapDirty += 1; }
      }
      if (dirMapDirty >= 60) await flushDirMap();   // 每 60 个目录落一次盘
      return arr.map((e) => ({ ...e, isDir: !!e.is_dir, ref: e.fid ?? e.pickcode ?? e.id }));
    },
    // QMS 全局 prune 用：列目标目录的子目录名
    listTargetDirs: async (relDir) => {
      if (TREE115.kind === 'repo') {
        try { return fs.readdirSync(path.join(OUT_ROOT, relDir), { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => x.name); } catch { return []; }
      }
      try {
        const ents = await TREE115.list(mediaPath('115', ACCOUNT, relDir));
        return (ents || []).filter((x) => x.dir).map((x) => x.name);
      } catch { return []; }
    },
    isVideo: (_e, ext) => VIDEO_EXT.has(ext),
    download: async (e) => downloadFile(e.pickcode),
    // 签名命中 → engine 直接跳过（不读不写 OneDrive）。见 isFreshRemote 注释。
    isFreshRemote: (rel, e) => isFreshRemote(rel, e),
    playUrl: async (e, rel) => {
      const origin = PLAY_ORIGIN;
      return `${origin}/115/url/video?pickcode=${encodeURIComponent(e.pickcode || '')}&path=${encodeURIComponent(rel)}&acct=${encodeURIComponent(ACCOUNT)}`;
    },
    // 读镜像里的文本（用于 strm 内容比对，避免每轮白写 424 个文件）
    readText: async (rel) => {
      if (TREE115.kind === 'repo') { try { return fs.readFileSync(path.join(OUT_ROOT, rel), 'utf8'); } catch { return null; } }
      try { const b = await TREE115.read(rel115(path.join(OUT_ROOT, rel))); return b ? b.toString('utf8') : null; } catch { return null; }
    },
    write: async (rel, content, entry) => {
      await writeMedia115(path.join(OUT_ROOT, rel), content);
      if (entry) SYNC_INDEX[rel] = sigOf(entry);   // 记录签名，下次同签名直接跳过远端写入
    },
    // 全局 prune 删除孤儿文件。
    // rel 是「相对同步根」的路径（如 片片/测试/.../1.jpg），媒体树里还要补上 115/<账号> 前缀；
    // 之前直接 TREE115.remove(rel) 少了前缀 → Graph DELETE 404 → 而 404 被当成功，
    // 于是日志显示“已删除”但文件其实还在，每轮重复删同一批。
    remove: async (rel) => {
      if (TREE115.kind === 'repo') { try { fs.unlinkSync(path.join(OUT_ROOT, rel)); } catch {} return; }
      await TREE115.remove(rel115(path.join(OUT_ROOT, rel)));
    },
    // 删除空目录（QMS DelEmptyLocalDir）：Graph DELETE 对文件夹递归生效
    removeDir: async (rel) => {
      if (TREE115.kind === 'repo') { try { fs.rmdirSync(path.join(OUT_ROOT, rel)); } catch {} return; }
      await TREE115.remove(rel115(path.join(OUT_ROOT, rel)));
    },
  };
  // QMS 模式：不做「全树无变化就跳过」的短路（那会让残缺永久化）。
  // 每轮都新鲜地逐目录列源 + 用本轮清单全局 prune，简单且正确。

  // fileId → 镜像路径：跨轮从树里读（重命名/移动后能删掉旧 strm）
  prevState = {};
  try {
    const raw = TREE115.kind === 'repo'
      ? (fs.existsSync(STATE_FILE) ? fs.readFileSync(STATE_FILE, 'utf8') : '')
      : String((await TREE115.read(STATE_FILE_REL)) || '');
    prevState = raw ? JSON.parse(raw) : {};
    if (Object.keys(prevState).length) console.log(`  同步状态：${Object.keys(prevState).length} 条`);
  } catch { prevState = {}; }
  let res = { stats: { downloaded: 0, copied: 0, skipped: 0, failed: 0, dirs: 0, pruned: 0, dirsPruned: 0 } };
  for (const root of ROOTS) {
  if (!fastPath) console.log(`  遍历 ${root.rel || '/'}`);
  const r2 = await runSync(adapter, {
    rootRef: root.cid, rootRel: root.rel, outRoot: OUT_ROOT,
    state: prevState,
    full: FULL, maxDepth: 12, skipDirPattern: SKIP_DIRS, syncDirs: [],
    delayMs: FILE_DELAY, fileDelayMs: FILE_DELAY,
    // 网盘删除 → 镜像 strm 同步删除（SYNC_PRUNE=0 可关；SYNC_PRUNE_DRY=1 只打印）
    prune: process.env.SYNC_PRUNE !== '0',
    pruneDry: process.env.SYNC_PRUNE_DRY === '1',
    fileConcurrency: Number(process.env.SYNC_CONCURRENCY || 16),
    listLocal: (relDir) => listLocalRemote(relDir),
    // 删除前校验：真实列一遍该目录，若发现清单里没有的文件 → 说明全树清单漏项，本目录不删
    verifyDirBeforePrune: async (relDir, ref) => {
      if (!fastPath) return true;          // 逐目录 walk 本来就是真实数据
      try {
        const real = await listDirRemote(ref);   // 绕过 13h 缓存，取真实数据
        const virtual = new Set((virtualKids.get(String(ref)) || []).map((e) => e.name));
        const missing = real.filter((e) => !virtual.has(e.name));
        if (missing.length) {
          console.warn(`  校验：${relDir || '/'} 真实目录多出 ${missing.length} 个文件（清单漏项）`);
          return false;
        }
        return true;
      } catch (e) {
        console.warn(`  校验失败 ${relDir || '/'}: ${String(e.message || e).slice(0, 50)}`);
        return false;
      }
    },

  });
  res.stats.downloaded += r2.stats.downloaded;
  res.stats.pruned += r2.stats.pruned || 0;
  res.stats.dirsPruned += r2.stats.dirsPruned || 0;
  res.stats.skipped += r2.stats.skipped;
  res.stats.failed += r2.stats.failed;
  }
  downloaded += res.stats.downloaded;
  pruned += res.stats.pruned || 0;
  skipped += res.stats.skipped;
  failed += res.stats.failed;
}
console.log(`完成：下载 ${downloaded}，跳过 ${skipped}，失败 ${failed}，清理孤儿 strm ${pruned}，目录缓存命中 ${cacheHits}，API 调用 ${apiCalls}`);
// 有失败就让 CI 变红：以前完全没有退出码，一条都没同步成功也是绿的
if (failed > 0) { console.error(`有 ${failed} 个文件失败`); process.exitCode = 3; }
if (failReasons.token || failReasons.timeout) console.log(`  失败原因：token ${failReasons.token} 次 / 网络超时 ${failReasons.timeout} 次`);
// 保存目录映射（下一轮据此走全树清单快速路径，省掉逐目录列）
try {
  const body = JSON.stringify({ at: Math.floor(Date.now() / 1000), files: lastSnapCount || prevFileCount, dirs: dirMap });
  if (TREE115.kind === 'repo') { /* repo 树不需要 */ }
  else await TREE115.write(DIRMAP_REL, body);
  console.log(`  目录映射已更新：${Object.keys(dirMap).length} 条`);
} catch (e) { console.warn(`  目录映射写入失败：${e.message}`); }

// 只在有结果时写回缓存（避免异常运行把缓存清空）
if (Object.keys(dirCacheNext).length) {
  try { fs.writeFileSync(DIR_CACHE_FILE, JSON.stringify(dirCacheNext)); } catch { /* ignore */ }
}
// 保存同步清单（远端树才有意义）：一次写入代替成千上万次远端写
if (TREE115.kind !== 'repo' && Object.keys(SYNC_INDEX).length) {
  try {
    await TREE115.write(INDEX_REL, JSON.stringify(SYNC_INDEX));
    console.log(`  同步清单已更新：${Object.keys(SYNC_INDEX).length} 条`);
  } catch (e) { console.warn(`  同步清单写入失败：${e.message}`); }
}
// 只落「fileId → 镜像路径」的状态，不写 token（115 凭据统一存 D1，避免冗余敏感数据）
try {
  const body = JSON.stringify(prevState || {});   // stateNext 在 runSync 返回值里
  if (TREE115 && typeof TREE115.write === 'function') await TREE115.write(STATE_FILE_REL, body);
  else fs.writeFileSync(STATE_FILE, body);
} catch (e) { console.warn(`状态写入失败：${e.message}`); }
