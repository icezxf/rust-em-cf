#!/usr/bin/env node
/**
 * OpenList /strm  ->  仓库 strm/openlist/<账号>/   （整目录镜像，不需要 Worker 指定任何路径）
 *
 * 设计要点（稳定性优先）：
 *  - 源固定为 OpenList 的 /strm，目标为仓库 strm/openlist/<账号>/，一一对应
 *  - 账号名由环境变量 SYNC_ACCOUNT 指定（缺省 default），避免多账号互相覆盖
 *  - 默认【增量】：本地已存在且大小一致就跳过，不碰 OpenList
 *  - 手动全量：node scripts/sync-openlist.mjs --full（忽略本地文件全部重拉）
 *  - 目录下所有文件都同步，不管后缀；超过 20MB 跳过（视频本体留在网盘）
 *  - 风控（借鉴 QMS）：串行/有界并发列目录、下载并发池、429/5xx 指数退避、401 重登、固定 UA
 *
 * 凭据: 环境变量 OPENLIST_URL / OPENLIST_USER / OPENLIST_PASSWORD（或 TOKEN）
 */
import fs from 'node:fs';
import { strmAbs } from './lib/paths.mjs';
import { openTreeAsync } from './lib/tree.mjs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
// 账号名由 Actions 从面板（sync_config）传入；OpenList 输出落到 strm/openlist/<账号>/
// 不做 default 兜底：账号为空说明配置缺失，直接报错，避免写到没人认识的目录
const ACCOUNT = String(process.env.SYNC_ACCOUNT || '').trim();
if (!ACCOUNT) {
  console.error(`缺少 SYNC_ACCOUNT：请检查面板里 openlist 同步配置的账号名（不做 default 兜底）`);
  process.exit(1);
}
const OUT_ROOT = strmAbs('openlist', ACCOUNT);   // 仓库目标目录
// 媒体树：媒体库根可能在仓库（fs）或 OneDrive（Graph）。同步出来的 nfo/图/strm 都写进它。
const TREE = await openTreeAsync({ index: false });
const MEDIA_ROOT_ABS = strmAbs();
const relInMedia = (abs) => path.relative(MEDIA_ROOT_ABS, abs).split(path.sep).join('/');
async function writeMedia(abs, buf) {
  if (TREE.kind === 'repo') { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, buf); return; }
  await TREE.write(relInMedia(abs), buf);
}
async function readMediaText(abs) {
  if (TREE.kind === 'repo') { try { return fs.readFileSync(abs, 'utf8'); } catch { return ''; } }
  const b = await TREE.read(relInMedia(abs));
  return b ? b.toString('utf8') : '';
}
// TREE 感知的判存/列目录：媒体树在 OneDrive 时 OUT_ROOT 本地根本不存在，
// 用 fs.existsSync/readdirSync 会恒 false → 每轮全量重下、prune 永不生效（元数据永久残留）。
async function statMedia(abs) {
  if (TREE.kind === 'repo') { try { const st = fs.statSync(abs); return { size: st.size }; } catch { return null; } }
  return await TREE.stat(relInMedia(abs));
}
async function listMediaDir(abs) {
  if (TREE.kind === 'repo') {
    try { return fs.readdirSync(abs, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() })); } catch { return []; }
  }
  return (await TREE.list(relInMedia(abs))).map((e) => ({ name: e.name, dir: !!e.dir }));
}
async function removeMedia(abs) {
  if (TREE.kind === 'repo') { fs.unlinkSync(abs); return; }
  await TREE.remove(relInMedia(abs));
}
// 源固定为 OpenList /strm，目标固定为仓库 strm/openlist/<账号>/，【完整镜像、保留所有层级】。
// 例：OpenList /strm/移动/整理完成/电影  ->  仓库 strm/openlist/<账号>/移动/整理完成/电影
const SRC_ROOT = '/strm';
// ROOT 级状态文件加账号后缀，避免多账号互相覆盖（当前脚本未使用，保留兼容）
const STATE_FILE = path.join(ROOT, `.sync-openlist-${ACCOUNT}-state.json`);
const MTIME_FILE = path.join(OUT_ROOT, '.source-mtime.json');
const DIR_CACHE_FILE = path.join(OUT_ROOT, '.dir-cache.json');
const MANIFEST_FILE = path.join(OUT_ROOT, '.sync-manifest.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const CONCURRENCY = 1;   // 对齐 QMS：115/网盘 QPS 默认 1，避免限流
const PAGE_SIZE = 500;
const MAX_RETRY = 3;
const MAX_FILE_SIZE = 20 * 1024 * 1024;            // 20MB
const FULL = process.argv.includes('--full');
// FULL 语义：忽略目录缓存重新列 + 清理 OpenList 已不存在的本地文件。
// 是否重下已有文件由 --force 单独控制（默认跳过已有且大小一致的文件，
// 否则全量同步每次都要重拉 500+ 文件，慢且浪费网盘配额）。
const FORCE = process.argv.includes('--force');
// 默认每次同步都清理网盘已删除的本地文件；--no-prune 关闭
const PRUNE = !process.argv.includes('--no-prune');
// 借鉴 QMS ExpandDirectoryScan：大目录拆成子任务分片跑，单次只处理一个分片
// 用法: node scripts/sync-openlist.mjs --shard "电影"
const shardArg = (() => {
  const i = process.argv.indexOf('--shard');
  return i >= 0 ? (process.argv[i + 1] || '') : '';
})();
// 防护：防止 OpenList 挂载异常时把整个网盘拖下来（会跑爆 + 触发网盘限流）
const MAX_DEPTH = 10;         // b站视频: /strm/移动/整理完成/b站/我的收藏夹/作者/视频/ (7层)
const MAX_DIRS = 3000;        // 单次同步最多遍历的目录数（含 115 全量）
const MAX_CONSEC_FAIL = 10;   // 连续失败这么多次就中止，避免无意义重试拖时间

// 凭据只走 GitHub Actions Secrets / 环境变量（config/openlist.yml 已废弃并删除）
// 用用户名密码登录，每次同步自动换 token，避免 token 48 小时过期
const BASE = (process.env.OPENLIST_URL || '').replace(/\/+$/, '');
let TOKEN = process.env.OPENLIST_TOKEN || '';
const USER = process.env.OPENLIST_USER || '';
const PASS = process.env.OPENLIST_PASSWORD || '';
if (!BASE || (!TOKEN && !(USER && PASS))) {
  console.error('缺少 OPENLIST_URL 或凭据（环境变量 OPENLIST_USER / OPENLIST_PASSWORD / OPENLIST_TOKEN）');
  process.exit(1);
}
console.log(`凭据来源: ${TOKEN ? '环境变量 TOKEN' : '环境变量用户名密码'}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let apiCalls = 0, downloads = 0, skipped = 0, failed = 0;
const sourceMtime = {};
// 同步清单：记录每个目标文件的期望大小与状态（done/pending），
// pending 的下次运行优先重试，避免"静默缺失"。
const manifest = (() => {
  try { return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')); } catch { return { files: {} }; }
})();
if (!manifest.files) manifest.files = {};
const manifestTouched = new Set();
// 本次运行确认存在的文件（用于 --full 时清理仓库里已失效的旧文件）
const seenThisRun = new Set();
let listFailed = false;   // 任一目录列取失败就禁止清理（防止误删）

/** 标记清单状态 */
function markFile(rel, status, size, src) {
  const prev = manifest.files[rel] || {};
  manifest.files[rel] = {
    size,
    status,
    tries: status === 'pending' ? (prev.tries || 0) + 1 : 0,
    at: Math.floor(Date.now() / 1000),
    // 记住真实源路径：重试时直接用，不用再遍历目录
    src: src || prev.src || '',
  };
  manifestTouched.add(rel);
  if (status === 'done') seenThisRun.add(rel);
}
/** 该文件上次是否失败（需要强制重试） */
function isPending(rel) {
  return manifest.files[rel]?.status === 'pending';
}
// 目录列表缓存：目录 mtime 未变则复用上次的 list 结果，避免重复调用 fs/list
const dirCache = (() => {
  try { return JSON.parse(fs.readFileSync(DIR_CACHE_FILE, 'utf8')); } catch { return {}; }
})();
const dirCacheNext = {};
let cacheHits = 0;

async function login() {
  if (TOKEN) return;
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }), signal: AbortSignal.timeout(20000),
  });
  const p = await res.json();
  if (p.code !== 200 || !p.data?.token) throw new Error(`登录失败: ${p.message || p.code}`);
  TOKEN = p.data.token;
}

/** 永久性错误（路径不存在/不是 strm 库）——重试也没用，直接抛 */
function isPermanent(msg) {
  return /not found|不存在|not exist|invalid path/i.test(String(msg || ''));
}

async function api(endpoint, body) {
  let retriedAuth = false;
  for (let attempt = 0; attempt < MAX_RETRY; attempt++) {
    // 对齐 QMS：登录只做一次；仅 401 时才重新登录。避免每次重试都打 OpenList 登录 API。
    if (!TOKEN || retriedAuth) { await login(); retriedAuth = false; }
    const res = await fetch(`${BASE}${endpoint}`, {
      method: 'POST',
      headers: { Authorization: TOKEN, 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify(body), signal: AbortSignal.timeout(45000),
    });
    if (res.status === 429 || res.status >= 500) {
      const wait = 60000 * (attempt + 1);   // 对齐 QMS：OpenlistRetryDelay 默认 60 秒
      console.warn(`  API ${endpoint} HTTP ${res.status}，退避 ${wait}ms`);
      await sleep(wait); continue;
    }
    const payload = await res.json();
    if (payload.code === 401 && !retriedAuth) { TOKEN = ''; retriedAuth = true; attempt--; continue; }
    if (payload.code !== 200) {
      const msg = payload.message || String(payload.code);
      apiCalls++;
      // 永久错误立刻失败，避免对非媒体目录反复退避重试（这是同步变慢的主因）
      if (isPermanent(msg)) throw new Error(`PERM ${msg}`);
      throw new Error(msg);
    }
    apiCalls++;
    return payload.data;
  }
  throw new Error(`API ${endpoint} 重试失败`);
}

// 顶层目录集合（每个分片的第一层）：--full 时这些目录用 refresh=true 强制网盘刷新，
// 让删除/新增立即可见；其余目录一律 refresh=false 走 OpenList 缓存。
// 实测 refresh=true 要 12-17s/次，false 只要 2-4s/次，这是同步慢的真正原因。
const refreshedDirs = new Set();
function refreshFor(p) {
  if (!FULL) return false;                       // 增量：全部走缓存
  const rel = p.replace(/^\/+/, "").replace(/\/+$/, "");
  const depth = rel.split("/").length;
  // /strm 下第一层（如 移动/整理完成/电影 的深度视分片而定），用分片根目录判断
  if (shardArg && rel === shardArg.replace(/^\/+|\/+$/g, "")) {
    if (!refreshedDirs.has(rel)) { refreshedDirs.add(rel); return true; }
  }
  return depth <= 2 && !refreshedDirs.has(rel) ? (refreshedDirs.add(rel), true) : false;
}

async function listDir(p) {
  const out = []; let page = 1;
  const refresh = refreshFor(p);
  for (;;) {
    const data = await api('/api/fs/list', { path: p, password: '', page, per_page: PAGE_SIZE, refresh });
    const content = data.content || [];
    out.push(...content);
    if (content.length < PAGE_SIZE) break;
    page++; await sleep(200);
  }
  return out;
}

async function downloadViaFsGet(remotePath, localFile) {
  const info = await api('/api/fs/get', { path: remotePath, password: '' });
  let url = info.raw_url || '';
  if (!url) throw new Error('无 raw_url');
  if (url.startsWith('/')) url = `${BASE}${url}`;
  const res = await fetch(url, { headers: { Authorization: TOKEN, 'User-Agent': UA }, signal: AbortSignal.timeout(45000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_FILE_SIZE) throw new Error(`过大 ${(len / 1048576).toFixed(1)}MB`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_FILE_SIZE) throw new Error(`过大 ${(buf.length / 1048576).toFixed(1)}MB`);
  await writeMedia(localFile, buf);
  downloads++;
  return buf;
}

async function downloadDirect(url, localFile) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_FILE_SIZE) throw new Error(`过大 ${(len / 1048576).toFixed(1)}MB`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_FILE_SIZE) throw new Error(`过大 ${(buf.length / 1048576).toFixed(1)}MB`);
  await writeMedia(localFile, buf);
  downloads++;
}

/** strm 内容 -> 真实文件路径 */
function realFileFromStrm(content) {
  const line = content.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s));
  if (!line) return '';
  try { return decodeURIComponent(new URL(line).pathname.replace(/^\/d/, '')); } catch { return ''; }
}

const relPath = (abs) => path.relative(ROOT, abs).split(path.sep).join('/');

const failedJobs = [];

async function runJobs(jobs) {
  let cursor = 0;
  const localFailed = [];
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= jobs.length) return;
      const t = jobs[i];
      try { await t.run(); } catch (e) { localFailed.push(t); console.warn(`  失败 ${t.label}: ${e.message}`); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, jobs.length)) }, () => worker()));
  return localFailed;
}

/** 对失败项重试（OpenList 间歇 500 很常见，隔几秒重试通常就成功） */
async function runWithRetry(jobs, rounds = 3) {
  let pending = jobs;
  for (let r = 0; r < rounds && pending.length; r++) {
    if (r > 0) {
      const wait = 4000 * r;
      console.log(`  第 ${r} 轮重试 ${pending.length} 个失败项（等待 ${wait / 1000}s）…`);
      await sleep(wait);
    }
    pending = await runJobs(pending);
  }
  for (const t of pending) {
    failed++;
    // 记进清单，下次运行优先重试
    if (t.rel) markFile(t.rel, 'pending', 0);
  }
  return pending;
}

let consecFail = 0;
const failedDirs = [];
const dirHint = new Map();   // remoteDir -> modified（来自父目录的 list 结果）
/** 收集远端目录树（有界并发；带深度/数量/连续失败保护） */
async function collectDirs(remoteDir, localDir, out = [], depth = 0) {
  if (depth > MAX_DEPTH) { console.warn(`  跳过过深目录 ${remoteDir}`); return out; }
  if (out.length >= MAX_DIRS) return out;
  if (consecFail >= MAX_CONSEC_FAIL) return out;

  let entries = [];
  // 复用缓存：父目录里给过该子目录的 modified，且未变化 -> 直接用上次的列表
  const hint = dirHint.get(remoteDir);
  const cached = dirCache[remoteDir];
  // 缓存策略：OpenList 官方 fs/list 只能列一层、无递归 API；虚拟 /strm 目录的 modified
  // 不随子文件变化，所以不能只靠 modified 判断。
  //   - 分片根目录：每次都列（1-2 次 API），保证新增/删除的文件能发现
  //   - 子目录：缓存 13 小时（定时同步间隔 12h），大幅减少网盘 API 调用
  const isShardRoot = remoteDir.replace(/^\/+|\/+$/g, "") === shardArg.replace(/^\/+|\/+$/g, "");
  const CACHE_MAX_AGE = isShardRoot ? 0 : 13 * 3600;
  const cacheFresh = cached && typeof cached.at === "number" && (Math.floor(Date.now() / 1000) - cached.at) < CACHE_MAX_AGE;
  // 空 entries 的缓存不可信：OpenList 偶发返回空列表会被缓存下来，导致该目录永远同步不到内容。
  // 只允许非空缓存命中，空的一律重新列。
  if (!FULL && !isShardRoot && cached && cacheFresh && Array.isArray(cached.entries) && cached.entries.length > 0
      && (!hint || cached.modified === hint)) {
    entries = cached.entries;
    dirCacheNext[remoteDir] = cached;
    cacheHits++;
    consecFail = 0;
  } else {
  try {
    entries = await listDir(remoteDir);
    consecFail = 0;
  } catch (e) {
    consecFail++;
    listFailed = true;
    console.warn(`  列目录失败 ${remoteDir}: ${e.message}`);
    if (consecFail >= MAX_CONSEC_FAIL) {
      console.error(`连续失败 ${consecFail} 次，判定 OpenList 侧异常，中止本次同步（检查 /strm 挂载与网盘限流）`);
    }
    return out;
  }
  }
  if (!entries.length && depth <= 2) failedDirs.push({ remoteDir, localDir });
  // 记录本目录的 mtime 供下次判断
  const selfModified = dirHint.get(remoteDir) || (cached ? cached.modified : '');
  dirCacheNext[remoteDir] = { modified: selfModified, entries, at: Math.floor(Date.now() / 1000) };
  out.push({ remoteDir, localDir, entries });
  // 只按名字跳过明显的个人/非媒体目录（不再靠"探测几层"判断，避免误杀 strm 层级深的媒体目录）
  const JUNK = /照片|备份|手机图片|手机备份|音乐|铃声|文档|截图|录音|安装包/i;
  const subdirsAll = entries.filter((e) => e.is_dir);
  const subdirs = subdirsAll.filter((e) => !JUNK.test(e.name));
  if (subdirsAll.length !== subdirs.length) {
    console.log(`  跳过 ${subdirsAll.length - subdirs.length} 个非媒体目录（${remoteDir}）`);
  }
  for (const sd of subdirs) {
    if (sd.modified) dirHint.set(`${remoteDir}/${sd.name}`, sd.modified);
  }
  const BATCH = 1;   // 对齐 QMS：串行列目录，避免触发网盘限流（115 QPS=1）
  for (let i = 0; i < subdirs.length; i += BATCH) {
    if (out.length >= MAX_DIRS || consecFail >= MAX_CONSEC_FAIL) break;
    if (i > 0) await sleep(1000);   // 对齐 QMS：目录间 1 秒间隔，降低网盘压力
    await Promise.all(subdirs.slice(i, i + BATCH).map((sd) =>
      collectDirs(`${remoteDir}/${sd.name}`, path.join(localDir, sd.name), out, depth + 1)));
  }
  return out;
}

/** 只处理清单里 pending 的文件（工作流末尾循环调用，直到全部完成） */
async function retryPending() {
  const pending = Object.entries(manifest.files).filter(([, v]) => v.status === 'pending' && v.src);
  if (!pending.length) { console.log('清单里没有待重试文件'); return { left: 0, ok: 0, fail: 0 }; }
  console.log(`待重试 ${pending.length} 个文件…`);
  const jobs = [];
  for (const [rel, v] of pending) {
    const localFile = path.join(ROOT, rel);
    jobs.push({ label: path.basename(rel), rel, run: async () => {
      await downloadViaFsGet(v.src, localFile);
      markFile(rel, 'done', v.size || 0, v.src);
    }});
  }
  await runWithRetry(jobs);
  const left = Object.values(manifest.files).filter((v) => v.status === 'pending').length;
  try { fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest)); } catch { /* ignore */ }
  console.log(`重试结束：剩余 pending ${left}`);
  return { left, ok: downloads, fail: failed };
}

(async () => {
  if (process.argv.includes('--retry-pending')) {
    await login();
    const r = await retryPending();
    process.exit(r.left > 0 ? 2 : 0);
  }
  // 分片模式（--shard，工作流按 prepare 生成的清单调用）不需要同步目录配置；
  // 只有非分片模式才要求页面配置的同步目录。优先通用名 SYNC_DIRS，兼容旧名 SYNC_DIRS_OPENLIST。
  const SYNC_DIRS = (process.env.SYNC_DIRS || process.env.SYNC_DIRS_OPENLIST || '')
    .split(',').map((x) => x.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
  if (!shardArg && !SYNC_DIRS.length) {
    console.log('未配置同步目录 → 不执行 OpenList 同步（在设置页「同步目录」里选择要同步的目录）');
    process.exit(0);
  }
  console.log(`OpenList ${SRC_ROOT} -> 仓库 strm/openlist/${ACCOUNT}/  （同步目录：${SYNC_DIRS.join(', ')}，${FULL ? '全量刷新' : '增量'}）`);
  let dirs = [];
  if (shardArg) {
    // 分片：支持路径式，如 "移动" 或 "移动/整理完成/电视剧"
    // 镜像到仓库的 localDir 与 /strm 下的相对路径保持一致
    const parts = shardArg.split('/').filter(Boolean);
    let cur = SRC_ROOT;
    let ok = true;
    for (const part of parts) {
      const top = await listDir(cur).catch(() => []);
      const want = top.find((e) => e.is_dir && e.name === part);
      if (!want) { console.warn(`分片 "${shardArg}" 在 ${cur} 下不存在，跳过`); ok = false; break; }
      cur += '/' + part;
      if (want.modified) dirHint.set(cur, want.modified);
    }
    if (ok) await collectDirs(cur, parts.join('/'), dirs, parts.length);
  } else if (SYNC_DIRS.length) {
    // 页面配置的同步目录（逗号分隔），只同步这些顶层分支
    console.log(`同步目录（页面配置）：${SYNC_DIRS.join(', ')}`);
    for (const t of SYNC_DIRS) {
      const parts = t.split('/').filter(Boolean);
      let cur = SRC_ROOT;
      let ok = true;
      for (const part of parts) {
        const top = await listDir(cur).catch(() => []);
        const want = top.find((e) => e.is_dir && e.name === part);
        if (!want) { console.warn(`目录 "${t}" 在 ${cur} 下不存在，跳过`); ok = false; break; }
        cur += '/' + part;
        if (want.modified) dirHint.set(cur, want.modified);
      }
      if (ok) await collectDirs(cur, parts.join('/'), dirs, parts.length);
    }
  } else {
    // 默认：完整镜像 /strm -> strm/（localDir 从 '' 开始，层级原样保留）
    await collectDirs(SRC_ROOT, '', dirs, 0);
  }
  // 对列目录失败的浅层目录再补一次（115 限流常表现为偶发 500）
  if (failedDirs.length) {
    console.log(`补试 ${failedDirs.length} 个失败目录…`);
    await sleep(5000);
    consecFail = 0;
    for (const d of failedDirs) await collectDirs(d.remoteDir, d.localDir, dirs, 1);
  }
  console.log(`遍历完成：${dirs.length} 个目录${consecFail >= MAX_CONSEC_FAIL ? '（因连续失败提前中止）' : ''}`);
  if (consecFail >= MAX_CONSEC_FAIL) {
    console.error('OpenList 侧不可用，本次不写入任何内容。');
    process.exit(2);
  }
  if (dirs.length >= MAX_DIRS) {
    console.error(`目录数达到上限 ${MAX_DIRS}，可能是挂载层级异常，已中止。`);
    process.exit(3);
  }

  // 阶段 1：strm（虚拟库只有 strm 能 fs/get），顺带解析真实目录
  const realDirOf = new Map();
  const badDirs = new Set();      // 非媒体目录：strm 永久失败过就直接放弃
  const jobs1 = [];
  for (const d of dirs) {
    for (const e of d.entries) {
      if (e.is_dir || !/\.strm$/i.test(e.name)) continue;
      if (Number(e.size) > MAX_FILE_SIZE) continue;
      const remotePath = `${d.remoteDir}/${e.name}`;
      const localFile = path.join(OUT_ROOT, d.localDir, e.name);
      const mtime = e.modified ? Math.floor(Date.parse(e.modified) / 1000) || 0 : 0;
      const st = await statMedia(localFile);
      const usable = st && st.size > 0 && /^https?:\/\//i.test((await readMediaText(localFile)).trim());
      if (isPending(relPath(localFile))) { /* 上次失败，强制重下 */ }
      else if (!FORCE && usable) {
        const rf = realFileFromStrm(await readMediaText(localFile));
        if (rf) realDirOf.set(d.remoteDir, rf.slice(0, rf.lastIndexOf('/')));
        sourceMtime[relPath(localFile)] = mtime;
        markFile(relPath(localFile), 'done', Number(e.size) || 0, remotePath);
        skipped++; continue;
      }
      jobs1.push({ label: e.name, rel: relPath(localFile), run: async () => {
        if (badDirs.has(d.remoteDir)) return;
        try {
          const buf = await downloadViaFsGet(remotePath, localFile);
          const txt = buf.toString('utf8').trim();
          if (!/^https?:\/\//i.test(txt)) { try { await removeMedia(localFile); } catch {} throw new Error('PERM strm 内容非法'); }
          const rf = realFileFromStrm(txt);
          if (rf) realDirOf.set(d.remoteDir, rf.slice(0, rf.lastIndexOf('/')));
          sourceMtime[relPath(localFile)] = mtime;
        } catch (err) {
          const msg = String(err && err.message || err);
          // 永久失败：这个目录不是有效的 strm 媒体目录，整目录放弃，后续文件不再尝试
          if (/PERM|not found/i.test(msg)) {
            if (!badDirs.has(d.remoteDir)) console.warn(`  跳过非媒体目录 ${d.remoteDir}`);
            badDirs.add(d.remoteDir);
            return;
          }
          throw err;
        }
      }});
    }
  }
  await runWithRetry(jobs1);

  // 没有 .strm 的目录（剧集根目录放 tvshow.nfo/poster、Season 目录等）解析不出真实路径，
  // 用子目录的真实路径反推（去掉最后一段），否则这些旁路文件会因"无来源"被丢弃。
  const deriveReal = (remoteDir) => {
    const seen = new Set();
    const walkDown = (dir, depth) => {
      if (depth > 4 || seen.has(dir)) return '';
      seen.add(dir);
      const direct = realDirOf.get(dir);
      if (direct) return direct;
      const child = dirs.find((x) => x.remoteDir.startsWith(dir + '/'));
      if (!child) return '';
      const sub = walkDown(child.remoteDir, depth + 1);
      if (!sub) return '';
      // 子目录真实路径去掉与 dir 之间相差的层数
      const rel = child.remoteDir.slice(dir.length + 1).split('/').filter(Boolean);
      let out = sub;
      for (let i = 0; i < rel.length; i++) out = out.slice(0, out.lastIndexOf('/'));
      return out;
    };
    return walkDown(remoteDir, 0);
  };
  for (const d of dirs) {
    if (realDirOf.get(d.remoteDir)) continue;
    const derived = deriveReal(d.remoteDir);
    if (derived) realDirOf.set(d.remoteDir, derived);
  }


  // 阶段 2：旁路文件（nfo/json/图片/字幕）
  // 虚拟 strm 库的目录列表是完整的（含 nfo/mediainfo.json/jpg），
  // 但 nfo 等不能用虚拟路径 fs/get，必须换成 strm 解析出的真实目录再取。
  const jobs2 = [];
  const stat = { noReal: 0, noSource: 0, skippedSize: 0, queued: 0, dirsNoReal: [] };
  for (const d of dirs) {
    if (badDirs.has(d.remoteDir)) continue;
    const realDir = realDirOf.get(d.remoteDir) || '';
    const hasStrm = d.entries.some((e) => /\.strm$/i.test(e.name));
    if (hasStrm && !realDir) {
      stat.dirsNoReal.push(d.remoteDir);
      stat.noReal += d.entries.filter((e) => !e.is_dir && !/\.strm$/i.test(e.name)).length;
    }
    for (const e of d.entries) {
      if (e.is_dir || /\.strm$/i.test(e.name)) continue;
      if (Number(e.size) > MAX_FILE_SIZE) continue;
      const localFile = path.join(OUT_ROOT, d.localDir, e.name);
      const mtime = e.modified ? Math.floor(Date.parse(e.modified) / 1000) || 0 : 0;
      const rel = relPath(localFile);
      const source = realDir ? `${realDir}/${e.name}` : '';
      const st = await statMedia(localFile);
      if (!isPending(rel) && !FORCE && st) {
        const ls = st.size, rs = Number(e.size) || 0;
        if (ls > 0 && (rs === 0 || ls === rs)) {
          sourceMtime[rel] = mtime; markFile(rel, 'done', rs, source); skipped++; stat.skippedSize++; continue;
        }
      }
      if (!source) { stat.noSource++; continue; }
      // 一律从真实目录取原图：虚拟库的 thumb 是压缩缩略图，画质明显差
      stat.queued++;
      jobs2.push({ label: e.name, rel, run: async () => {
        await downloadViaFsGet(source, localFile);
        sourceMtime[rel] = mtime;
        markFile(rel, 'done', Number(e.size) || 0, source);
      }});
    }
    // 若虚拟列表里没有旁路文件但真实目录有，补一次真实目录列举
    if (!hasStrm && realDir) { /* 无关目录，忽略 */ }
  }
  console.log(`阶段2 统计: 排队 ${stat.queued} 个 | 已存在跳过 ${stat.skippedSize} | 无真实目录而丢弃 ${stat.noReal} | 无来源 ${stat.noSource}`);
  if (stat.dirsNoReal.length) {
    console.log(`  ⚠ 有 strm 但解析不出真实目录的目录 ${stat.dirsNoReal.length} 个，样例:`);
    stat.dirsNoReal.slice(0, 5).forEach((x) => console.log(`    ${x}`));
  }
  await runWithRetry(jobs2);

  fs.mkdirSync(OUT_ROOT, { recursive: true });
  fs.writeFileSync(MTIME_FILE, JSON.stringify(sourceMtime));
  try {
    // 合并而不是整体覆盖：--shard 只遍历部分目录，不能把其他目录的缓存丢掉
    const merged = { ...dirCache, ...dirCacheNext };
    // 清掉 7 天前的陈旧项，避免文件无限膨胀
    const cutoff = Math.floor(Date.now() / 1000) - 7 * 86400;
    for (const k of Object.keys(merged)) {
      if (merged[k] && typeof merged[k].at === "number" && merged[k].at < cutoff) delete merged[k];
    }
    fs.writeFileSync(DIR_CACHE_FILE, JSON.stringify(merged));
  } catch { /* ignore */ }
  console.log(`目录缓存命中 ${cacheHits} 个（省下同样次数的 fs/list）`);
  console.log(`源 mtime 清单: ${Object.keys(sourceMtime).length} 条`);
  // 清单统计
  const all = Object.entries(manifest.files);
  const doneN = all.filter(([, v]) => v.status === 'done').length;
  const pendN = all.filter(([, v]) => v.status === 'pending').length;
  try { fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest)); } catch { /* ignore */ }
  console.log(`清单: 已完成 ${doneN}，待重试 ${pendN}（共 ${all.length}）`);
  if (pendN) {
    console.log(`  待重试样例:`);
    all.filter(([, v]) => v.status === 'pending').slice(0, 5).forEach(([k]) => console.log(`    ${k}`));
  }
  // --full 时清理该分片范围内、OpenList 已不再列出的本地文件。
  // 保留集的依据必须是「OpenList 实际返回的条目」（dirs 里每个目录的 entries），
  // 而不是"本次下载/跳过过哪些"——后者会漏掉所有已存在但没走 markFile 的文件（例如 .strm 本身）。
  if (PRUNE && listFailed) {
    console.warn('⚠️ 本次有目录列取失败，跳过清理（防止把临时失败误判为网盘已删除）');
  } else if (PRUNE && dirs.length > 0) {
    const keep = new Set();
    for (const d of dirs) {
      for (const e of d.entries || []) {
        if (e.is_dir) continue;
        keep.add(relPath(path.join(OUT_ROOT, d.localDir, e.name)));
      }
    }
    const keepState = new Set(['.sync-manifest.json', '.dir-cache.json', '.source-mtime.json', '.gitkeep']);
    let pruned = 0;
    for (const d of dirs) {
      const localDir = path.join(OUT_ROOT, d.localDir);
      const entries = await listMediaDir(localDir);
      for (const e of entries) {
        if (e.dir) continue;
        if (keepState.has(e.name)) continue;
        const rel = relPath(path.join(localDir, e.name));
        if (!keep.has(rel)) { try { await removeMedia(path.join(localDir, e.name)); pruned++; } catch { /* ignore */ } }
      }
    }
    if (pruned) console.log(`清理 ${pruned} 个 OpenList 已不存在的本地文件`);
  }

  console.log(`完成：下载 ${downloads}，跳过 ${skipped}，失败 ${failed}，API 调用 ${apiCalls}（${PRUNE ? '自动清理' : '不清理'}）`);
  if (failed > 0) { console.error(`有 ${failed} 个文件失败`); process.exitCode = 3; }
})().catch((e) => { console.error(e); process.exit(1); });
