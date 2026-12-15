#!/usr/bin/env node
/**
 * 中国移动云盘（139）strm 同步器
 *
 * 用 139 Web API（user-njs 路由发现 + personal host）遍历目录，把视频文件镜像成
 * .strm 到仓库 strm/139/<账号>/。视频本体不下载。
 *
 * strm 指向本服务的 139 播放接口：
 *   /139/url/video?fileId=<fileId>&path=<urlencoded 相对路径>
 * 播放时 Worker 按 fileId 调 /file/getDownloadUrl 拿短时效直链并 302，
 * 所以同步时不把会过期的直链写进 strm。
 *
 * 凭据：D139_AUTHORIZATION（base64 的 pc:账号:token，可带 Basic 前缀）
 * 目录：SYNC_DIRS（兼容旧名 SYNC_DIRS_139，逗号分隔，如 "移动,片片/完成"）；为空表示全量根目录
 * 可选：PLAY_ORIGIN（默认 https://re.icefire000.eu.org）
 *
 * 用法：
 *   node scripts/sync-139.mjs              # 增量
 *   node scripts/sync-139.mjs --full       # 全量重扫（同时重建状态文件）
 *   node scripts/sync-139.mjs --check-url  # 逐个视频校验直链（额外 API 调用）
 */
import fs from 'node:fs';

// 媒体树：媒体库根可能在仓库 / OneDrive / 139 / OpenList，同步產物统一走它
const TREE139 = await openTreeAsync({ index: false });
const MEDIA_ABS139 = strmAbs();
const rel139 = (abs) => path.relative(MEDIA_ABS139, abs).split(path.sep).join('/');
async function writeMedia139(abs, buf) {
  if (TREE139.kind === 'repo') { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, buf); return; }
  await TREE139.write(rel139(abs), buf);
}
/** 元数据文件（state/index）读写：repo 走本地 fs，OneDrive 走媒体树 */
async function readMeta139(abs) {
  if (TREE139.kind === 'repo') { try { return fs.readFileSync(abs, 'utf8'); } catch { return ''; } }
  const b = await TREE139.read(rel139(abs));
  return b ? b.toString('utf8') : '';
}
async function writeMeta139(abs, text) {
  if (TREE139.kind === 'repo') { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, text); return; }
  await TREE139.write(rel139(abs), text);
}
import { openTreeAsync } from './lib/tree.mjs';
import { strmAbs, mediaPath } from './lib/paths.mjs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
// 账号名由 Actions 从面板（sync_config）传入 SYNC_ACCOUNT
const ACCOUNT = String(process.env.SYNC_ACCOUNT || '').trim();
// 不设兜底账号：账号由工作流从面板（sync_config）注入，为空说明配置缺失，直接报错
if (!ACCOUNT) {
  console.error(`缺少 SYNC_ACCOUNT：请检查面板里 139 同步配置的账号名（不做 default 兜底）`);
  process.exit(1);
}
const OUT_ROOT = strmAbs('139', ACCOUNT);   // 镜像到 <媒体库根>/139/<账号>/
// ROOT 级状态文件加账号后缀，避免多账号互相覆盖
const STATE_FILE = path.join(OUT_ROOT, '.sync-state.json');   // 放进镜像目录，随 strm 一起提交才有跨轮价值
const ROUTE_URL = 'https://user-njs.yun.139.com/user/route/qryRoutePolicy';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
import { VIDEO_EXT } from './lib/media-ext.mjs';
import { MAX_SIDECAR_BYTES } from './lib/sync-shared.mjs';
import { runSync } from './lib/sync-engine.mjs';
// 旁挂文件：原样复制（含 .strm —— 网盘里本来就是 strm 的保持内容不变）
const SIDECAR_EXT = ['.nfo', '.strm', '.jpg', '.jpeg', '.png', '.webp', '.srt', '.ass', '.ssa', '.vtt', '.json'];
const MAX_FILE_SIZE = MAX_SIDECAR_BYTES;
const SKIP_DIRS = /^(recycle|trash)$/i;   // 只跳回收站类目录；extrafanart/trailers 要同步
const FULL = process.argv.includes('--full');
const CHECK_URL = process.argv.includes('--check-url');
const PLAY_ORIGIN = (process.env.PLAY_ORIGIN || 'https://re.icefire000.eu.org').replace(/\/+$/, '');
// 页面配置的同步目录（逗号分隔路径）；为空表示全量根目录
// 兼容旧环境变量名 SYNC_DIRS_139，优先使用通用的 SYNC_DIRS
const SYNC_DIRS = (process.env.SYNC_DIRS || process.env.SYNC_DIRS_139 || '')
  .split(',').map((x) => x.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
const RETRY_MAX = 2;              // 限流/网络错误重试次数
const RETRY_DELAY = 3000;         // 首次退避 3 秒
const MAX_PAGES = 100;            // 单目录分页硬上限
const MAX_DEPTH = 12;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md5 = (s) => createHash('md5').update(s, 'utf8').digest('hex');

function randomStr(n) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from(randomBytes(n), (b) => chars[b % chars.length]).join('');
}

/** 北京时间（UTC+8）的 YYYY-MM-DD HH:mm:ss */
function beijingTs() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

/** mcloud-sign：body → encodeURIComponent → 逐字符排序 → base64 → 三层 MD5 */
function calcSign(body, ts, rand) {
  const encoded = encodeURIComponent(body).split('').sort().join('');
  const b64 = Buffer.from(encoded, 'utf8').toString('base64');
  const md5a = md5(b64);
  const md5b = md5(`${ts}:${rand}`);
  return md5(md5a + md5b).toUpperCase();
}

/** 凭据：D139_AUTHORIZATION = base64("pc:账号:token")，解码后按 ":" 取账号/token */
function parseAuth(raw) {
  const auth = (raw || '').trim().replace(/^Basic\s+/i, '');
  if (!auth) throw new Error('缺少 D139_AUTHORIZATION：请先在管理页完成移动云盘授权');
  let decoded;
  try { decoded = atob(auth); }
  catch { throw new Error('D139_AUTHORIZATION 不是合法 base64'); }
  const parts = decoded.split(':');
  if (parts.length < 3 || !parts[1].trim() || !parts[2].trim()) {
    throw new Error('D139_AUTHORIZATION 解码后应为 pc:账号:token 格式');
  }
  return { auth, account: parts[1].trim(), token: parts[2] };
}

const AUTH = parseAuth(process.env.D139_AUTHORIZATION);

class ApiError extends Error {
  constructor(message, retryable = false) { super(message); this.retryable = retryable; }
}

let host = '';
let apiCalls = 0;

/** 统一 POST：每次请求单独签名，限流/网络错误退避重试 */
// 走 Worker 代理：Actions（Azure）到 139 常 ETIMEDOUT，Worker 出口稳定
const PROXY_ORIGIN = process.env.PLAY_ORIGIN || '';
const PROXY_SECRET = process.env.CI_REFRESH_TOKEN || '';
// EdgeOne 透传代理（国内节点，实测 0.5s vs Worker 3~6s）
const EDGEONE_139 = process.env.EDGEONE_139_RELAY || 'https://15.icefire000.qzz.io/139';
async function apiViaProxy(url, body) {
  const u = new URL(url);
  const path = u.pathname.replace(/^\/hcy/, '');
  apiCalls += 1;   // 走代理也要计数，否则日志的「API 调用」严重失真
  const r = await fetch(`${PROXY_ORIGIN}/139/api`, {
    method: 'POST',
    headers: { 'X-CI-Token': PROXY_SECRET, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, body, account: ACCOUNT }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  if (!j || j.ok === false) throw new Error(`139 代理失败: ${(j && j.error) || r.status}`);
  return j.data;   // 139 原始响应
}

/** EdgeOne 纯透传：把脚本自己算好的签名 headers + body 原样转发 */
async function apiViaEdgeOne(url, headers, rawBody) {
  apiCalls += 1;
  const r = await fetch(EDGEONE_139, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, method: 'POST', headers, body: rawBody }),
    signal: AbortSignal.timeout(20000),
  });
  // EdgeOne 函数已改为直接透传 139 原始响应（不截断、不套壳），
  // 这里 r.json() 拿到的就是 139 的 { success, code, data } 本体。
  let inner;
  try { inner = await r.json(); }
  catch { throw new Error(`EdgeOne 代理非 JSON: HTTP ${r.status}`); }
  if (!inner || typeof inner !== 'object' || (!('code' in inner) && !('success' in inner))) {
    throw new Error(`EdgeOne 代理异常: ${JSON.stringify(inner).slice(0, 100)}`);
  }
  return { status: r.status, text: JSON.stringify(inner), inner };
}

async function api(url, body) {
  const raw = JSON.stringify(body);
  // Worker 代理已弃用（EdgeOne 更快）；保留函数但默认关闭，避免两层代理叠加。
  // 只有显式设 SYNC139_USE_WORKER=1 时才用。
  const useProxy = process.env.SYNC139_USE_WORKER === '1' && PROXY_ORIGIN && PROXY_SECRET && url.includes('personal-kd-njs.yun.139.com');
  if (useProxy) {
    for (let attempt = 0; attempt <= RETRY_MAX; attempt += 1) {
      try {
        const j = await apiViaProxy(url, body);
        return j?.data;   // 与直连口径一致：返回响应里的 data
      } catch (e) {
        if (attempt >= RETRY_MAX) throw e;
        await sleep(RETRY_DELAY * (attempt + 1));
      }
    }
  }
  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    const ts = beijingTs();
    const rand = randomStr(16);
    const sign = calcSign(raw, ts, rand);
    const headers = {
      Accept: 'application/json, text/plain, */*',
      Authorization: `Basic ${AUTH.auth}`,
      'CMS-DEVICE': 'default',
      'Content-Type': 'application/json;charset=UTF-8',
      'Inner-Hcy-Router-Https': '1',
      Caller: 'web',
      'mcloud-channel': '1000101',
      'mcloud-client': '10701',
      'mcloud-route': '001',
      'mcloud-version': '7.14.0',
      'mcloud-sign': `${ts},${rand},${sign}`,
      Origin: 'https://yun.139.com',
      Referer: 'https://yun.139.com/w/',
      'User-Agent': UA,
      'x-DeviceInfo': '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||',
      'x-huawei-channelSrc': '10000034',
      'x-inner-ntwk': '2',
      'x-m4c-caller': 'PC',
      'x-m4c-src': '10002',
      'x-SvcType': '1',
      // 这 4 个头缺一个就会被 139 判定 04000005「认证失败」——
      // Worker 端早就补过，脚本这边漏了，导致 Actions 里 139 同步一直失败。
      'x-yun-api-version': 'v1',
      'x-yun-app-channel': '10000034',
      'x-yun-channel-source': '10000034',
      'x-yun-client-info': '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||',
      'x-yun-module-type': '100',
      'x-yun-svc-type': '1',
    };
    try {
      // 优先级：EdgeOne 透传（国内节点 ~0.5s）→ 直连（Azure 常超时）
      let text, status;
      // 个人云 API 与路由发现都走 EdgeOne（Azure 直连 user-njs 也常 ETIMEDOUT）
      const useEdge = /yun\.139\.com/.test(url) && !CHECK_URL;
      if (useEdge) {
        try {
          const eo = await apiViaEdgeOne(url, headers, raw);
          text = eo.text; status = eo.status;
        } catch (e) { /* EdgeOne 失败 → 退回直连 */ }
      }
      if (text === undefined) {
        // 超时 15s：139 正常响应 <1s，30s 只会让“卡死”的连接白等半分钟
        const r = await fetch(url, { method: 'POST', headers, body: raw, signal: AbortSignal.timeout(15000) });
        status = r.status;
        text = await r.text();
        apiCalls++;
      }
      if (status === 401) throw new ApiError('139 授权已失效，请更新 D139_AUTHORIZATION');
      let j;
      try { j = JSON.parse(text); }
      catch { throw new ApiError(`非 JSON 响应: ${text.slice(0, 120)}`, status >= 500 || status === 429); }
      const code = j?.code;
      if (code === 'AUTH_EXPIRED' || String(code) === '9101') {
        throw new ApiError('139 授权已失效，请更新 D139_AUTHORIZATION');
      }
      if (status >= 400) throw new ApiError(`HTTP ${status}`, status >= 500 || status === 429);
      // code 为 0 / "0" / "0000" / 200 都算成功；其余视为业务错误
      if (j.success === false || (code !== undefined && code !== null && code !== ''
          && !(Number(code) === 0 || Number(code) === 200))) {
        throw new ApiError(`code=${code} message=${j.message || j.msg || ''}`);
      }
      return j.data || {};
    } catch (e) {
      // undici 的 fetch 失败只有 "fetch failed"，真实原因在 e.cause（ENOTFOUND / ECONNRESET / 证书…）
      const cause = e && e.cause ? [e.cause.code, e.cause.message, e.cause.errno].filter(Boolean).join(' / ') : '';
      const err = e instanceof ApiError
        ? e
        : new ApiError(`请求失败: ${[e.message, cause].filter(Boolean).join(' → ')}`, true);
      if (!err.retryable || attempt >= RETRY_MAX) throw err;
      const wait = RETRY_DELAY * (attempt + 1);
      console.warn(`  API 异常（${err.message}），${wait / 1000}s 后重试 ${attempt + 1}/${RETRY_MAX}`);
      await sleep(wait);
    }
  }
  throw new Error('unreachable');
}

/**
 * personal host：默认用固定域名 personal-kd-njs.yun.139.com/hcy（实测长期稳定）。
 * 路由发现接口（user-njs /user/route/qryRoutePolicy）对 header 敏感：
 * 经 EdgeOne/Worker 代理会 success:false，Azure 直连又常 ETIMEDOUT —— 是最不稳的一环。
 * 因此默认跳过它；只有显式设 SYNC139_DISCOVER_HOST=1 时才做动态路由发现。
 */
async function discoverHost() {
  if (process.env.SYNC139_DISCOVER_HOST !== '1') {
    console.log('  使用固定 personal host：https://personal-kd-njs.yun.139.com/hcy');
    return 'https://personal-kd-njs.yun.139.com/hcy';
  }
  try {
    const data = await api(ROUTE_URL, {
      userInfo: { userType: 1, accountType: 1, accountName: AUTH.account },
      modAddrType: 1,
    });
    const list = Array.isArray(data.routePolicyList) ? data.routePolicyList : [];
    const personal = list.find((x) => String(x?.modName || '').toLowerCase() === 'personal');
    const url = String(personal?.httpsUrl || personal?.httpUrl || '').replace(/\/+$/, '');
    if (url) return url;
  } catch (e) { console.warn(`  动态路由发现失败，回退固定 host：${(e.message || '').slice(0, 60)}`); }
  return 'https://personal-kd-njs.yun.139.com/hcy';
}

/** 列目录：pageCursor 分页，返回 { name, id, isDir }[] */
/** 139 的 updatedAt 是 ISO 字符串（'2026-07-17T13:22:11.675+08:00'）——原来 Number() 得 NaN → 0，
 *  mtime 恒为 0（签名/增量判断失真）。解析成毫秒。 */
function toMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : (Number(v) || 0);
}

async function listDirRemote(parentId) {
  const all = [];
  const cursors = new Set();
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await api(`${host}/file/list`, {
      imageThumbnailStyleList: ['Small', 'Large'],
      orderBy: 'updated_at',
      orderDirection: 'DESC',
      // 实测 139 单页上限远大于 100（一次曾返回 145 条），放到 500 可少翻几页
      pageInfo: { pageCursor: cursor, pageSize: 500 },
      parentFileId: parentId,
    });
    const items = Array.isArray(data.items) ? data.items : [];
    for (const it of items) {
      const name = String(it?.name || it?.catalogName || '');
      const id = String(it?.fileId || it?.catalogId || '');
      if (!name || !id) continue;
      // 保留大小与更新时间：增量判断（签名）要用，之前只留了 name/id/isDir
      all.push({
        name,
        id,
        isDir: String(it.type || '').toLowerCase() === 'folder',
        size: Number(it?.size) || 0,
        mtime: toMs(it?.updatedAt ?? it?.updateTime ?? it?.utime ?? 0),
      });
    }
    cursor = String(data.nextPageCursor || '');
    if (!cursor || cursors.has(cursor)) {
      if (cursor) console.warn(`  目录 ${parentId} 分页游标重复，提前结束`);
      break;
    }
    cursors.add(cursor);
    if (page === MAX_PAGES - 1) console.warn(`  目录 ${parentId} 超过 ${MAX_PAGES} 页，结果已截断`);
    await sleep(300);
  }
  return all;
}

/** 按路径逐段定位 fileId（同步目录的路径 → 目录 ID） */
async function pathToFileId(dirPath) {
  const segs = dirPath.split('/').map((s) => s.trim()).filter(Boolean);
  let parent = '/';
  for (const seg of segs) {
    const entries = await listDirRemote(parent);
    // 只接受目录：原来还有 `|| entries.find(e => e.name === seg)` 的回退，
    // 同名文件会被当成目录父 id → 下面列目录返回空 → 引擎判定「源里没有文件」→ prune 把镜像整棵删掉
    const found = entries.find((e) => e.isDir && e.name === seg);
    if (!found) throw new Error(`同步目录不存在：${dirPath}（段 ${seg}）`);
    parent = found.id;
    await sleep(300);
  }
  return { id: parent, rel: segs.join('/') };
}

/** 直链：data.cdnUrl || data.url（仅 --check-url 校验用；播放端点按 fileId 现取） */
async function getDownloadUrl(fileId) {
  const data = await api(`${host}/file/getDownloadUrl`, { fileId });
  return String(data.cdnUrl || data.url || '');
}

/** 下载文件内容（NFO/图片/字幕/原本就是 strm 的文件，原样复制） */
async function downloadFile(fileId) {
  // 旁挂文件（nfo/图/字幕）下载：网络抖动会让整轮同步标失败（2026-12-14 实录：
  // 一个 -thumb.jpg 的 fetch failed 把 117 个 strm 全卡掉）。这里重试 3 次。
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const url = await getDownloadUrl(fileId);
      if (!url) return null;
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });   // 旁挂文件都很小，20s 足够
      if (!r.ok) { lastErr = new Error(`HTTP ${r.status}`); }
      else return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      const cause = e && e.cause ? ` (${e.cause.code || e.cause.message || ''})` : '';
      lastErr = new Error(`${e.message}${cause}`);
    }
    if (attempt < 3) await sleep(1000 * attempt);
  }
  throw lastErr || new Error('下载失败');
}

// ---- 增量状态：fileId -> 相对路径 ----
let state = {};
try { state = JSON.parse(await readMeta139(STATE_FILE) || '{}') || {}; } catch { state = {}; }
if (typeof state !== 'object' || Array.isArray(state)) state = {};
const stateNext = FULL ? {} : { ...state };

let generated = 0, copied = 0, skipped = 0, failed = 0;

/** 改名/移动后删掉旧 strm，别让目录里留两份 */
function safeUnlink(rel) {
  if (!rel) return;
  const target = path.resolve(OUT_ROOT, rel);
  if (target !== OUT_ROOT && !target.startsWith(OUT_ROOT + path.sep)) return;
  try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch { /* ignore */ }
}

async function main() {
  console.log(`139 同步 -> strm/139/${ACCOUNT}/ （${FULL ? '全量' : '增量'}）`);
  if (SYNC_DIRS.length) console.log(`同步目录（页面配置）：${SYNC_DIRS.join(', ')}`);
  else console.log('同步目录：/ （根目录）');
  host = await discoverHost();
  console.log(`个人云 host：${host}`);

  const targets = SYNC_DIRS.length ? SYNC_DIRS : [''];
  for (const dir of targets) {
    let target;
    try { target = dir ? await pathToFileId(dir) : { id: '/', rel: '' }; }
    catch (e) { console.error(`定位目录失败 ${dir || '/'}: ${e.message}`); failed++; continue; }
    console.log(`遍历 ${dir || '/'}${dir ? ` (fileId=${target.id})` : ''}`);
    const INDEX_FILE = path.join(OUT_ROOT, '.sync-index.json');
    // 增量清单（媒体树在 OneDrive 时也用它推断「目标目录有哪些文件」，
    // 避免像 115 那样逐目录列 OneDrive；同时修正 prune 在本地无镜像时的误判）
    let SYNC_INDEX = {};
    try { SYNC_INDEX = JSON.parse(await readMeta139(INDEX_FILE) || '{}'); } catch { SYNC_INDEX = {}; }
    // 签名：fileId|size|mtime|origin —— 与 115 的 isFreshRemote 同款。
    // 签名命中 → 上一轮已写且内容（URL）相同 → 跳过读写镜像（139 之前每轮重写全部 strm）。
    const sigOf139 = (e) => `${e.pickcode || e.ref || ''}|${e.size ?? ''}|${e.mtime ?? ''}|${PLAY_ORIGIN}`;
    const sigMatch139 = (stored, e) => {
      if (!stored) return false;
      const id = String(e.pickcode || e.ref || '');
      if (stored === id) return true;
      const [sid, ssize, smtime, sorigin] = String(stored).split('|');
      if (sid !== id) return false;
      if (String(e.size ?? '') !== String(ssize ?? '')) return false;
      if (sorigin && sorigin !== PLAY_ORIGIN) return false;
      const a = Number(smtime) || 0;
      const b = Number(e.mtime) || 0;
      if (!a || !b) return true;
      return Math.abs(a - b) <= 2;
    };
    const listLocalRemote = async (relDir) => {
      if (TREE139.kind === 'repo') return null;
      try {
        const ents = await TREE139.list(mediaPath('139', ACCOUNT, relDir));
        return {
          files: (ents || []).filter((x) => !x.dir).map((x) => x.name),
          dirs: (ents || []).filter((x) => x.dir).map((x) => x.name),
        };
      } catch { return null; }
    };;

    const adapter = {
      list: async (ref) => (await listDirRemote(ref)).map((e) => ({ ...e, ref: e.id ?? e.handle })),
      // QMS 全局 prune 用：列目标目录的子目录名
      listTargetDirs: async (relDir) => {
        if (TREE139.kind === 'repo') {
          try { return fs.readdirSync(path.join(OUT_ROOT, relDir), { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => x.name); } catch { return []; }
        }
        try {
          const ents = await TREE139.list(mediaPath('139', ACCOUNT, relDir));
          return (ents || []).filter((x) => x.dir).map((x) => x.name);
        } catch { return []; }
      },
      isVideo: (_e, ext) => VIDEO_EXT.has(ext),
      // 签名命中 → engine 直接跳过（不读不写 OneDrive）
      isFreshRemote: (rel, e) => TREE139.kind !== 'repo' && sigMatch139(SYNC_INDEX[rel], e),
      download: async (e) => downloadFile(e.id),
      playUrl: async (e, rel) => {
        if (CHECK_URL) {
          const u = await getDownloadUrl(e.id);
          if (!u) throw new Error(`直链为空：${rel}`);
        }
        return `${PLAY_ORIGIN}/139/url/video?fileId=${encodeURIComponent(e.id)}&path=${encodeURIComponent(rel)}&acct=${encodeURIComponent(ACCOUNT)}`;
      },
      write: async (rel, content, entry) => {
        await writeMedia139(path.join(OUT_ROOT, rel), content);
        if (entry) SYNC_INDEX[rel] = sigOf139(entry);   // 记签名，下一轮同签名直接跳过
      },
      // 删除必须走媒体树（OneDrive），不能只删本地 fs —— 否则网盘已删的 strm
      // 在镜像里永远残留。repo 树才走本地。
      remove: async (rel) => {
        if (TREE139.kind === 'repo') { safeUnlink(rel); return; }
        await TREE139.remove(rel139(path.join(OUT_ROOT, rel)));
      },
      // 删除空目录（QMS DelEmptyLocalDir）
      removeDir: async (rel) => {
        if (TREE139.kind === 'repo') { try { fs.rmdirSync(path.join(OUT_ROOT, rel)); } catch {} return; }
        await TREE139.remove(rel139(path.join(OUT_ROOT, rel)));
      },
    };
    // 增量清单：repo 树用「签名（fileId|size|mtime）」判断是否需要重写。
    // 以前只判断「本地文件存在且非空」，网盘上改了内容的 nfo/图/字幕永远不会更新。
    const res = await runSync(adapter, {
      rootRef: target.id, rootRel: target.rel, outRoot: OUT_ROOT,
      full: FULL, maxDepth: MAX_DEPTH, skipDirPattern: SKIP_DIRS,
      readIndex: async () => SYNC_INDEX,
      writeIndex: async (o) => { await writeMeta139(INDEX_FILE, JSON.stringify(o)); },
      sigOf: (e) => `${e.pickcode || e.ref || ''}|${e.size ?? ''}|${e.mtime ?? ''}`,
      sigMatch: (stored, e) => {
        if (!stored) return false;
        const id = String(e.pickcode || e.ref || '');
        if (stored === id) return true;                       // 刮削侧只登记 id
        const [sid, ssize, smtime] = String(stored).split('|');
        if (sid !== id) return false;
        if (String(e.size ?? '') !== String(ssize ?? '')) return false;
        const a = Number(smtime) || 0;
        const b = Number(e.mtime) || 0;
        if (!a || !b) return true;
        return Math.abs(a - b) <= 2;                          // 2 秒容差
      },
      listLocal: listLocalRemote,
    // 139 的 getDownloadUrl 没有令牌桶，并发过高会让 API 请求频率翻倍；
    // 用 2 路（仅重叠 CDN 传输与 OneDrive 写入），保守不触发 139 风控。
    fileConcurrency: Number(process.env.SYNC139_CONCURRENCY || 8),
      delayMs: 300, fileDelayMs: 150,
    // 网盘删除 → 镜像 strm 同步删除（SYNC_PRUNE=0 可关；SYNC_PRUNE_DRY=1 只打印）
    prune: process.env.SYNC_PRUNE !== '0',
    pruneDry: process.env.SYNC_PRUNE_DRY === '1',
 state,
    });
    generated += res.stats.downloaded;
    copied += res.stats.copied;
    skipped += res.stats.skipped;
    failed += res.stats.failed;
    Object.assign(stateNext, res.stateNext);
    // 写回同步清单（之前只读不写 → 签名永远为空，isFreshRemote 无从命中）
    if (TREE139.kind !== 'repo' || Object.keys(SYNC_INDEX).length) {
      try { await writeMeta139(INDEX_FILE, JSON.stringify(SYNC_INDEX)); }
      catch (e) { console.warn(`同步清单写入失败：${e.message}`); }
    }
  }

  // 清理指向已不存在 strm 的状态项，避免状态文件无限膨胀
  for (const [fid, rel] of Object.entries(stateNext)) {
    if (!fs.existsSync(path.join(OUT_ROOT, rel))) delete stateNext[fid];
  }
  try { await writeMeta139(STATE_FILE, JSON.stringify(stateNext)); }
  catch (e) { console.warn(`状态写入失败: ${e.message}`); }

  console.log(`完成：生成 ${generated} 个 strm，复制 ${copied} 个旁挂文件，跳过 ${skipped}，失败 ${failed}，API 调用 ${apiCalls}`);
  // 个别文件下载超时（网络抖动）不该把整次同步判为失败：
  // 只要有产出就算成功，失败数量记录在日志里。
  // 只要有任何失败就标记（退出码 3）；原来「有产出就算成功」会把部分失败掩盖成绿
  if (failed > 0) { console.error(`有 ${failed} 个文件失败`); process.exitCode = 3; }
}

main().catch((e) => {
  console.error(`同步失败: ${e.stack || e.message}`);
  process.exitCode = 1;
});
