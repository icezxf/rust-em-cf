/**
 * 刮削的通用操作（从 run.mjs 抽出来的，全部与 CLI 参数无关）
 *
 * 包含：媒体树开启、图片下载与拼接、探测、媒体树写入（strm/旁挂/剧根）、
 *       源目录定位、过滤器、路径校验。
 * 这些都是「给谁用都一样」的能力，av.mjs / west.mjs / movie-tv 都通过 ctx 拿到。
 */
import path from 'node:path';   // countVideo / passFilters 用；之前漏导入 → --plan 直接崩
import { mediaPath, scrapeAbs } from '../../lib/paths.mjs';
import { SOURCE_VIDEO_EXT } from '../../lib/media-ext.mjs';
import { openTreeAsync } from '../../lib/tree.mjs';
import { buildNames, episodeCompanions, parseCategoryRules, pickCategory } from './naming.mjs';
import { showAssetEntries } from '../../lib/show-art.mjs';

// 媒体库树（仓库 / OneDrive）：整次运行只打开一次，写入侧全部走它
export const MEDIA_TREES = new Map();
/**
 * 取媒体库树（按「每条刮削路径」可覆盖全局）：
 *   pathCfg.libraryRoot = { driver, account, root }  → 用这条的
 *   否则用全局 MEDIA_BACKEND / MEDIA_ROOT（Actions 从 D1 注入）
 * 同一 driver|account|root 只打开一次（139 建索引很贵）。
 */

/**
 * 取媒体库树（按「每条刮削路径」可覆盖全局）：
 *   pathCfg.libraryRoot = { driver, account, root }  → 用这条的
 *   否则用全局 MEDIA_BACKEND / MEDIA_ROOT（Actions 从 D1 注入）
 * 同一 driver|account|root 只打开一次（139 建索引很贵）。
 */
export async function mediaTree(pathCfg = {}) {
  const lr = pathCfg && pathCfg.libraryRoot;
  const use = lr && lr.driver ? lr : null;
  const key = use ? `${use.driver}|${use.account || ''}|${use.root || ''}` : 'global';
  if (MEDIA_TREES.has(key)) return MEDIA_TREES.get(key);
  const p = (async () => {
    if (!use) return await openTreeAsync();
    const env = { ...process.env };
    if (use.driver) env.MEDIA_BACKEND = String(use.driver);
    if (use.root) env.MEDIA_ROOT = String(use.root);
    if (use.account) env.MEDIA_ACCOUNT = String(use.account);
    return await openTreeAsync({ env });
  })();
  MEDIA_TREES.set(key, await p);
  return MEDIA_TREES.get(key);
}

// 同一次运行内的图片缓存：AV 的 fanart 与 thumb 常常是同一个 URL（如 DMM pl.jpg），
// 以前会下载两次、上传两次；缓存后只下一次，内容完全相同。
export const IMAGE_CACHE = new Map();   // url → Buffer|null

export async function fetchImage(url, { maxBytes = 12 * 1024 * 1024 } = {}) {
  if (!url) return null;
  if (IMAGE_CACHE.has(url)) return IMAGE_CACHE.get(url);
  let buf = null;
  try {
    // 防盗链站点（javstash/stashdb/DMM）会拦 Node 默认 UA → 403，
    // 与 Worker 侧 fetchRemoteImage 保持一致：带浏览器 UA + Accept + Referer
    const r = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        "Referer": (() => { try { return new URL(url).origin + "/"; } catch { return ""; } })(),
      },
      signal: AbortSignal.timeout(25000),
    });
    if (r.ok) {
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length && b.length <= maxBytes) buf = b;
    }
  } catch { buf = null; }
  // 只缓存成功结果：失败(403/超时)若也缓存成 null，同一次运行里永远不会重试，
  // 即使网络恢复或换了 Referer 也不再取（配合上面的 UA 修复，失败应可重试）
  if (buf && IMAGE_CACHE.size < 200) IMAGE_CACHE.set(url, buf);
  return buf;
}

/**
 * 下载一套图：poster / fanart / 剧照
 * 返回 { poster, fanart, stills: Buffer[] }
 */

export function errText(e) {
  if (!e) return String(e);
  if (typeof e === 'string') return e;
  const parts = [e.name, e.message].filter(Boolean);
  if (parts.length) return parts.join(': ');
  try { return JSON.stringify(e).slice(0, 200); } catch { return String(e); }
}

export function countVideo(list) {
  let files = 0;
  let dirs = 0;
  for (const e of list) {
    if (e.isDir) { dirs++; continue; }
    if (SOURCE_VIDEO_EXT.has(path.extname(e.name).toLowerCase())) files++;
  }
  return { files, dirs };
}

/* ---------- 子命令 ---------- */

/** 有限并发执行（默认 3）：图片下载/上传都是 IO 等待，串行太浪费 */
export async function mapLimit(items, limit, fn) {
  const list = [...(items || [])];
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i).catch(() => null);
    }
  });
  await Promise.all(workers);
  return out;
}

export function sigFromUrl(url) {
  try {
    const u = new URL(url);
    return u.searchParams.get("pickcode") || u.searchParams.get("fileId") || "";
  } catch { return ""; }
}

/** 按驱动拼播放地址（与 sync-115 / sync-139 保持一致） */
export function buildPlayUrl(kind, { fileId, pickcode, relPath, account }) {
  const p = encodeURIComponent(String(relPath || '').replace(/^\/+/, ''));
  if (kind === '139') return `${PLAY_ORIGIN}/139/url/video?fileId=${encodeURIComponent(fileId)}&path=${p}`;
  if (kind === 'openlist') return `${PLAY_ORIGIN}/d/${p}`;
  // acct 与 sync 侧写法保持一致（多账号时播放不用靠路径前缀推断）
  const acct = account ? `&acct=${encodeURIComponent(account)}` : '';
  return `${PLAY_ORIGIN}/115/url/video?pickcode=${encodeURIComponent(pickcode || '')}&path=${p}${acct}`;
}

/** 写 strm/<driver>/<account>/<相对路径>.strm，并把 NFO/mediainfo 一起写进仓库供扫描器读 */
/**
 * 把刮削写进媒体树的文件登记到 sync 的增量清单（<驱动>/<账号>/.sync-index.json）。
 * 否则 sync 下一轮不知道这些文件已是最新，会把每个文件重写一遍（远端写 ~2.5s/个）。
 * 签名口径与 sync 一致：pickcode（139 用 fileId）。
 */

export const PLAY_ORIGIN = (process.env.PLAY_ORIGIN || 'https://re.icefire000.eu.org').replace(/\/+$/, '');

/** 按驱动拼播放地址（与 sync-115 / sync-139 保持一致） */

export async function probeAndBuild(drive, fileId, fileName, urlHint = '', pickCode = '', sizeHint = 0) {
  const mi = await import('../../lib/mediainfo.mjs');
  if (!(await mi.hasFfprobe())) { console.log('     ! 环境没有 ffprobe，跳过 mediainfo'); return null; }
  // urlHint：同一文件已经取过直链时复用，少一次网盘请求
  // pickCode：115 的 downurl 只认 pickcode，传 file_id 会拿到空直链（实测）
  const url = urlHint || await drive.directUrl(pickCode || fileId);
  if (!url) { console.log('     ! 取不到直链，跳过 mediainfo'); return null; }
  // 直链探测失败时自动走 Range 头2MB+尾64KB 兜底（QMS probe.go 方案 2）
  // 返回 { info, oshash }：oshash 用的是同一份头尾字节（QMS 也是这么算的）
  const { info: raw, oshash } = await mi.probeWithFallback(url, { userAgent: drive.userAgent || '', sizeHint });
  if (!raw) { console.log('     ! ffprobe 探测失败（含 Range 兜底），跳过 mediainfo'); return null; }
  // 输出 Emby 结构 [{MediaSourceInfo:{...}}]，scan-offline 正是按这个读
  const emby = mi.toEmbyMediaInfo(raw, { name: fileName || '' });
  return emby ? { info: emby, oshash: oshash || '' } : null;
}

/* ---------- 图片下载 ---------- */
// 同一次运行内的图片缓存：AV 的 fanart 与 thumb 常常是同一个 URL（如 DMM pl.jpg），
// 以前会下载两次、上传两次；缓存后只下一次，内容完全相同。

export async function downloadArtwork(meta, { stillsMax = 0, maxStills = 20, fetchImage: fetcher = fetchImage } = {}) {
  const out = { poster: null, fanart: null, logo: null, stills: [] };
  const rawBacks = (meta.backdrops && meta.backdrops.length
    ? meta.backdrops
    : (meta.images && meta.images.length ? meta.images.slice(1) : []))
    .filter(Boolean);
  // fanart 候选：meta.fanart（正式横版场影图，QMS r.Fanart）优先于剧照。
  // 以前直接拿 backdrops[0] 当 fanart——把剧照/竖版 jp-1 当成了 fanart（实测 DLDSS-289：
  // backdrops[0]=jp-1(800x602) 被当 fanart，真正的 javstash fanart(2184x1470) 被忽略）。
  // 没有 meta.fanart 时才退回旧行为（backs[0]），保持 movie/tv 与其它 provider 兼容。
  const fanartCandidates = [...(meta.fanart ? [meta.fanart] : []), ...rawBacks];
  const [posterBuf, fanartBuf] = await Promise.all([
    meta.poster ? fetcher(sized(meta.poster, 780)) : null,
    fanartCandidates.length ? fetcher(sized(fanartCandidates[0], 1280)) : null,
  ]);
  out.poster = posterBuf;
  out.fanart = fanartBuf;
  if (fanartCandidates.length && !out.fanart) {
    // 候选依次重试；都不行就退回海报，否则成品目录会缺 fanart.jpg
    for (const alt of fanartCandidates.slice(1, 4)) {
      out.fanart = await fetcher(sized(alt, 1280));
      if (out.fanart) break;
    }
    if (!out.fanart) {
      out.fanart = out.poster;
      console.log('     · fanart 取不到，退回海报（' + fanartCandidates[0].slice(0, 50) + '）');
    }
  }
  const logoUrl = (meta.logos && meta.logos[0]) || "";
  if (logoUrl) {
    // TMDB logo 不是所有尺寸都支持；先试 w500，失败退回原图，仍失败要打日志（之前是静默的）
    out.logo = await fetcher(sized(logoUrl, 500));
    if (!out.logo) out.logo = await fetcher(logoUrl);
    if (!out.logo) console.log('     ! logo 下载失败: ' + logoUrl.slice(0, 70));
  } else {
    console.log('     · 无 logo 资源（TMDB images.logos 为空）');
  }
  const n = Math.max(0, Math.min(Number(stillsMax) || 0, maxStills));
  if (n > 0) {
    const pool = rawBacks.slice(0, n);   // QMS PreviewImages 全集做剧照
    const bufs = await mapLimit(pool, 3, (u) => fetcher(sized(u, 780)));
    for (const b of bufs) if (b) out.stills.push(b);
  }
  return out;
}

/**
 * 收集候选并写进 plan artifact，scrape 阶段不再列目录（省 115/139 的 API 调用）。
 */

export async function recordSyncIndex(tree, driver, account, entries) {
  if (!entries.length) return;
  // 不做 default 兜底：账号为空会写进一个谁都不认识的目录
  const acct = reqAccount(driver, account);
  const idxRel = mediaPath(driver, acct, '.sync-index.json');
  const prefix = mediaPath(driver, acct) + '/';
  let cur = SYNC_INDEX_CACHE.get(idxRel);
  if (!cur) {
    let idx = {};
    try { const b = await tree.read(idxRel); if (b) idx = JSON.parse(b.toString("utf8")) || {}; } catch { idx = {}; }
    cur = { tree, idx };
    SYNC_INDEX_CACHE.set(idxRel, cur);
  }
  let changed = false;
  for (const [rel, sig] of entries) {
    if (!sig) continue;
    const key = rel.startsWith(prefix) ? rel.slice(prefix.length) : rel;
    if (cur.idx[key] !== sig) { cur.idx[key] = sig; changed = true; }
  }
  if (!changed) return;
  try { await cur.tree.write(idxRel, JSON.stringify(cur.idx)); } catch { /* 清单写失败不影响主流程 */ }
}

export async function writeStrmFile(pathCfg, driver, account, relPath, url, sidecars = {}, baseOverride = '', extraFiles = {}) {
  const safeDriver = driver === 'openlist' ? 'openlist' : driver;
  const tree = await mediaTree(pathCfg);
  // baseOverride：旁挂（nfo/poster/mediainfo）用条目基名；strm 文件名必须跟着**实际视频路径**走，
  // 否则多分片会写出一个 <条目基名>.strm（野文件），而 -cd1/-cd2 反而没有 strm
  const base = baseOverride || relPath.replace(/\.[a-z0-9]+$/i, '');
  const strmRel = relPath.replace(/\.[a-z0-9]+$/i, '');
  const rel = mediaPath(safeDriver, reqAccount(driver, account), strmRel + '.strm');
  await tree.write(rel, url + '\n');
  // 元数据旁挂文件：扫描器 scan-offline 依赖它们读 year/genres/plot/流信息
  const baseDir = base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) : '';
  // 媒体树写入：OneDrive 每次写 ≈2.5 秒，串行写 10+ 个文件要 25 秒以上，
  // 这里并发 4 路（图片/元数据互不依赖，顺序无所谓）
  const treeWrites = [];
  for (const [suffix, content] of Object.entries(sidecars)) {
    if (!content) continue;
    // suffix 以 "=" 开头表示固定文件名（AV 的 poster.jpg/fanart.jpg），仍写在影片所在目录
    const relFile = suffix.startsWith('=') ? baseDir + suffix.slice(1) : base + suffix;
    treeWrites.push([mediaPath(safeDriver, reqAccount(driver, account), relFile), content, suffix]);
  }
  // 额外文件（外挂字幕、剧根 tvshow.nfo/season.nfo/图 等）：
  //   name 以 "/" 开头 = 相对媒体树根的完整路径（不走 baseDir，用于把剧/季元数据写到剧根目录）；
  //   否则和旁挂同一个目录、同一次写入，不再单独再开一棵树。
  for (const [name, buf] of Object.entries(extraFiles)) {
    if (!buf || !buf.length || !name) continue;
    // "/" 开头 = 已经含 driver/account 的完整相对路径，不能再套 mediaPath 前缀
    // （否则 139/1616 重复两次，剧/季 NFO 写错位置 → scan 读不到 → 元数据空）
    const relFile = name.startsWith('/')
      ? String(name).replace(/^\/+/, '')
      : mediaPath(safeDriver, reqAccount(driver, account), baseDir + name);
    treeWrites.push([relFile, buf, name]);
  }
  await mapLimit(treeWrites, 8, async ([relFile, content, label]) => {
    try { await tree.write(relFile, content); }
    catch (e) { console.log(`     ! ${label} 写入媒体树失败：${(e.message || '').slice(0, 60)}`); }
  });
  // 登记到 sync 增量清单（strm + 旁挂 + 额外文件共用同一个签名）
  try {
    const sig = sigFromUrl(url);
    const safeAcct = reqAccount(driver, account);
    const touched = [];
    touched.push([rel, sig]);
    for (const suffix of Object.keys(sidecars)) {
      const name = suffix.startsWith("=") ? baseDir + suffix.slice(1) : base + suffix;
      touched.push([mediaPath(safeDriver, safeAcct, name), sig]);
    }
    for (const name of Object.keys(extraFiles)) {
      const relFile = name.startsWith('/')
        ? String(name).replace(/^\/+/, '')
        : mediaPath(safeDriver, safeAcct, baseDir + name);
      touched.push([relFile, sig]);
    }
    await recordSyncIndex(tree, safeDriver, safeAcct, touched);
  } catch { /* ignore */ }
  return `${tree.kind === 'onedrive' ? 'onedrive:' : ''}${tree.root}/${rel}`;
}

/** 写剧根的封面/背景/logo（与 QMS 同名：poster.jpg / fanart.jpg / clearlogo.png） */

/** 写剧根的封面/背景/logo（与 QMS 同名：poster.jpg / fanart.jpg / clearlogo.png） */
export async function writeShowArt(pathCfg, driver, account, showRel, art = {}, nfoXml = '') {
  const safeDriver = driver === 'openlist' ? 'openlist' : driver;
  const tree = await mediaTree(pathCfg);
  const dirRel = mediaPath(safeDriver, reqAccount(driver, account), showRel);
  // 剧根封面/背景/logo 也是多个文件，同样并发写（4 路）
  await mapLimit(showAssetEntries(art, nfoXml), 8, async ([name, buf]) => {
    try { await tree.write(`${dirRel}/${name}`, buf); } catch { /* ignore */ }
  });
}

/* ---------- 统一删除 + 清理空源目录 ---------- */

/**
 * 整理完成后清理源目录里「已经没有视频」的子目录（QMS 的 RemoveMediaSourcePath）。
 * 只删子目录，不删源根目录本身；只看一层，避免误删。
 */
/**
 * 整理完一个条目后，删掉它自己的源目录（一层，一次调用）。
 * 对齐 QMS RemoveMediaSourcePath：只删「视频所在的这个目录」，目录里还有别的视频就不删；
 * 来源根目录本身绝不删。
 */

/** 源根目录 id 缓存（原先定义在 run.mjs，ops.mjs 直接引用 → ReferenceError） */
const SRC_ROOT_IDS = new Map();

export async function sourceRootId(drive, sourcePath) {
  if (SRC_ROOT_IDS.has(sourcePath)) return SRC_ROOT_IDS.get(sourcePath);
  let id = null;
  try { id = await drive.resolveDir(sourcePath); } catch { id = null; }
  SRC_ROOT_IDS.set(sourcePath, id);
  return id;
}


/* ---------- 整理阶段：过滤 / 模板 / 二级分类 / 移动 ---------- */

/** 关键词过滤 + 体积/扩展名筛选 */
export function passFilters(name, size, pathCfg) {
  const exts = String(pathCfg.exts || '').split(/[,，\s]+/).filter(Boolean).map((x) => x.toLowerCase());
  const ext = path.extname(String(name || '')).replace('.', '').toLowerCase();
  if (exts.length && exts.indexOf(ext) < 0) return { ok: false, why: `扩展名 ${ext} 不在白名单` };
  const minMb = Number(pathCfg.minSize || pathCfg.minSizeMb || 0);   // 界面写的是 minSize
  if (minMb > 0 && size && size < minMb * 1024 * 1024) return { ok: false, why: `体积 ${(size / 1048576).toFixed(0)}MB < ${minMb}MB` };
  const words = String(pathCfg.removeWords || '').split(/[,，]+/).map((w) => w.trim()).filter(Boolean);
  for (const w of words) if (w && String(name).includes(w)) return { ok: false, why: `命中删除关键词「${w}」` };
  return { ok: true };
}

/** 季 NFO（QMS：有独立季目录时文件名是 season.nfo） */

/**
 * 二级分类：配了分类规则就按「流派 ID + 语言/国家」匹配（QMS category_*.go 口径）；
 * 没配规则时退回旧行为（影视取第一个类型，AV/欧美取第一个演员）。
 */
export function secondaryDir(cfg, meta, kind) {
  if (!cfg || !(cfg.secondary || cfg.secondaryCategory)) return '';   // 界面写的是 secondary
  const clean = (v) => String(v || '').replace(/[\\/:*?"<>|]/g, '_').trim();
  // 影视：优先用配置的分类规则（流派ID+语言），没配规则退回第一个 genre
  if (kind === 'movie' || kind === 'tv') {
    const rules = parseCategoryRules(cfg.categoryRules);
    if (rules.length) return clean(pickCategory(rules, meta, kind));
    return clean((meta.genres || meta.tags || [])[0] || '未分类');
  }
  return clean((meta.actors || [])[0] || '未知演员');
}

/** 复用库里已有的元数据（QMS 用 scrape_items 复用，避免每集/每次重查 TMDB） */

/**
 * 整理一条：建二级目录 → 建/复用目标文件夹 → 移动或改名 → 上传 NFO/海报
 * 命名全部走 lib/naming.mjs（QMS 模板口径 + Emby 识别习惯）：
 *   电影  <根>/片名 (年份)/片名 (年份).mkv
 *   剧集  <根>/剧名 (年份)/Season N/剧名 - S01E02 - 第 2 集.mkv
 * dry_run 时只算目标路径并打印，不建目录、不移动、不改名、不上传。
 * 返回 { ok, destPath, message }
 */
/**
 * 媒体树里的账号目录段（<驱动>/<账号>/...）。
 * 不设 'default' 兜底：账号为空时要立刻报错，否则会写到一个谁都不认识的目录里
 * （repo 后端例外，本地测试可能没有账号）。
 */
/** 同上，但给「直接拿到 account 字符串」的调用点用（不做 default 兜底） */
export function reqAccount(driver, account) {
  const a = String(account || '').trim();
  if (a) return a;
  if (String(driver || '') === 'repo') return '';
  throw new Error(`${driver || '未知驱动'} 账号为空：媒体树路径无法定位（不做 default 兜底）`);
}

export function accountSegment(pathCfg, drive) {
  const a = String((pathCfg && pathCfg.account) || process.env.V115_ACCOUNT || process.env.SYNC_ACCOUNT || '').trim();
  if (a) return a;
  if (String(drive && drive.kind || '') === 'repo') return '';
  throw new Error(`${drive && drive.kind || '未知驱动'} 账号为空：媒体树路径无法定位（不做 default 兜底）`);
}

export async function ensureDir(drive, parentId, name) {
  const list = await drive.listDir(parentId);
  const hit = list.find((e) => e.isDir && e.name === name);
  if (hit) return hit.id;
  return await drive.mkdir(parentId, name);
}

/** 图片尺寸参数化（TMDB 风格）：/t/p/original/ → /t/p/w<N>/ */
export const sized = (url, w) => String(url || '').replace(/\/t\/p\/original\//, `/t/p/w${w}/`);
