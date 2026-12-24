#!/usr/bin/env node
/**
 * 离线扫描器：仓库目录 (strm/) -> D1 (经 wrangler d1 execute --remote)
 *
 * 用法:
 *   node scripts/scan-offline.mjs            # 增量：跳过 mtime 未变的 .strm
 *   node scripts/scan-offline.mjs --full     # 全量重扫
 *
 * 环境变量:
 *   CF_D1_DATABASE_ID, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
 *
 * 配置: 无（媒体库以 D1 为准）
 *   paths 填 strm/ 下的相对路径（即 OpenList /strm 的子目录名）
 *
 * 逻辑（NFO/分组/剧集识别/mtime 增量/稳定 ID）与原实现一致，只是数据源换成仓库文件。
 */
import fs from 'node:fs';
import { LAYOUT, strmAbs, strmPrefix } from './lib/paths.mjs';
import path from 'node:path';
import { canSkipItem } from './lib/scan-skip.mjs';
import { getBaseStem, cdPartNum } from './lib/media-ext.mjs';
import { execFileSync } from 'node:child_process';
import { openTreeAsync } from './lib/tree.mjs';
import { parseNfo } from './lib/nfo-parse.mjs';
import { parseMediainfo } from './lib/mediainfo.mjs';
import { d1Query, d1Batch, setSetting } from './lib/d1.mjs';
import { uuidOf } from './lib/uuid.mjs';

const ROOT = LAYOUT.root;
const STRM_BASE = strmAbs();            // 布局来自 scripts/lib/paths.mjs
let STRM_ROOT = STRM_BASE;              // 当前媒体库的绝对命名空间（含 驱动/账号/根 前缀）
// 媒体树：repo（本地 fs）或 onedrive（Graph）。远端没有 sync API，所以先建一份索引：
//   目录表 dirs: Map<相对路径, 条目[]>；小文本文件内容 texts: Map<相对路径, 字符串>
// 下面的扫描逻辑仍按「绝对路径」当货币，只是读取改走 readTextSync()/listDirSync()。
// 异步入口：repo/onedrive 直接返回；139 会先建索引（meta/tree/139-<账号>.json）
let TREE = await openTreeAsync();
let IS_REMOTE = TREE.kind !== 'repo';
let REMOTE = null;
/** 同一 (驱动|账号|根) 只开一次树、建一次索引 */
const TREE_CACHE = new Map();

/**
 * 切到某条媒体库自己的媒体树：
 *  - driver 空 = 继承全局（用 MEDIA_BACKEND/MEDIA_ROOT）
 *  - 否则按库的 driver/account/root 开树，并把绝对命名空间加上前缀，
 *    这样 items.strm_path 自然是 strm/<驱动>/<账号>/<根>/<相对路径>
 */
async function activateLibrary(lib) {
  const driver = String(lib.driver || '').trim().toLowerCase();
  const account = String(lib.account || '').trim();
  const root = String(lib.root || '').replace(/^\/+|\/+$/g, '');
  const roots = (lib.paths || []).map((x) => String(x || '').replace(/^\/+|\/+$/g, '')).filter(Boolean);
  const key = `${driver}|${account}|${root}|${roots.join(',')}`;
  let hit = TREE_CACHE.get(key);
  if (!hit) {
    const env = { ...process.env };
    if (driver) {
      env.MEDIA_BACKEND = driver;
      env.MEDIA_ROOT = root;          // 空 = 盘根
      if (account) env.MEDIA_ACCOUNT = account;
    }
    const tree = await openTreeAsync({ env });
    hit = { tree, isRemote: tree.kind !== 'repo', index: null };
    TREE_CACHE.set(key, hit);
  }
  TREE = hit.tree;
  IS_REMOTE = hit.isRemote;
  const prefix = [];
  if (driver) {
    prefix.push(driver === '115' ? '115' : driver);
    if (account) prefix.push(account);
    prefix.push(...root.split('/').filter(Boolean));
  }
  STRM_ROOT = prefix.length ? path.join(STRM_BASE, ...prefix) : STRM_BASE;
  MEDIA_ROOT = STRM_ROOT;
  if (IS_REMOTE) {
    // 只索引这条库自己的目录，不然绑到盘根会把整个盘都走一遍
    if (!hit.index) hit.index = buildRemoteIndex(roots);
    REMOTE = await hit.index;
  } else {
    REMOTE = null;
  }
  console.log(`[tree] 库「${lib.name}」→ ${driver || '全局'}${account ? '/' + account : ''}${root ? '/' + root : ''}`);
}
const relOf = (abs) => path.relative(STRM_ROOT, abs).split(path.sep).join('/');
async function buildRemoteIndex(roots = ['']) {
  if (!IS_REMOTE) return null;
  const dirs = new Map(); const texts = new Map(); const stats = new Map();
  let listFailed = 0;   // 列目录失败次数：>0 时本轮不做清理（索引可能不完整，不能据此删库里的条目）
  const t0 = Date.now();
  // 并发拉索引：OneDrive Graph 是延迟受限（每次约 2s 往返），串行几百个请求就是 100+ 秒。
  // 实测并发 12 会触发 Graph 节流（日本4k 312 目录：6→12 并发反而 106.8s→117.5s），
  // 所以默认仍用 6/8；要调可用 SCAN_DIR_CONCURRENCY / SCAN_TEXT_CONCURRENCY 覆盖。
  const DIR_CONCURRENCY = Number(process.env.SCAN_DIR_CONCURRENCY || 6);
  const TEXT_CONCURRENCY = Number(process.env.SCAN_TEXT_CONCURRENCY || 8);
  const dirQueue = [...(roots.length ? roots : [''])];
  const textQueue = [];
  await Promise.all(Array.from({ length: DIR_CONCURRENCY }, async () => {
    for (;;) {
      const rel = dirQueue.shift();
      if (rel === undefined) break;
      let ents = [];
      try { ents = await TREE.list(rel); } catch { ents = []; listFailed += 1; }
      dirs.set(rel, ents);
      for (const e of ents) {
        if (e.dir) { dirQueue.push(e.rel); continue; }
        stats.set(e.rel, { size: e.size || 0, mtimeMs: e.mtimeMs || Date.now() });
        // 只有这三类内容会被读：strm（取直链）、nfo（元数据）、-mediainfo.json（时长/流）。
        // 字幕（srt/ass/ssa/vtt）只用文件名登记外挂字幕，内容从来不读 —— 之前把它们也拉进来
        // 白白多读几百个文件，是扫描慢的主要原因之一。
        if (/\.(strm|nfo|json)$/i.test(e.name)) textQueue.push(e.rel);
      }
    }
  }));
  await Promise.all(Array.from({ length: TEXT_CONCURRENCY }, async () => {
    for (;;) {
      const rel = textQueue.shift();
      if (rel === undefined) break;
      try {
        const b = await TREE.read(rel);
        if (b) texts.set(rel, b.toString('utf8'));
      } catch { /* 单个失败不影响索引 */ }
    }
  }));
  REMOTE = { dirs, texts, stats, degraded: listFailed > 0 };
  if (listFailed) console.warn(`  ! ${listFailed} 个目录列失败 → 本轮该库不做失效条目清理`);
  console.log(`[tree] ${TREE.kind} 索引完成：${dirs.size} 个目录 / ${stats.size} 个文件 / ${texts.size} 个文本（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  return REMOTE;
}
const readTextSync = (abs) => {
  if (!IS_REMOTE) { try { return fs.readFileSync(abs, 'utf8'); } catch { return ''; } }
  return REMOTE?.texts.get(relOf(abs)) || '';
};
const dirEntriesSync = (abs) => {
  if (!IS_REMOTE) { try { return fs.readdirSync(abs, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() })); } catch { return []; } }
  return (REMOTE?.dirs.get(relOf(abs)) || []).map((e) => ({ name: e.name, dir: e.dir }));
};
const statSync = (abs) => {
  if (!IS_REMOTE) { try { return fs.statSync(abs); } catch { return { size: 0, mtimeMs: Date.now() }; } }
  return REMOTE?.stats.get(relOf(abs)) || { size: 0, mtimeMs: 0 };
};
const fileExistsSync = (abs) => {
  if (!IS_REMOTE) { try { return fs.existsSync(abs); } catch { return false; } }
  const ents = REMOTE?.dirs.get(relOf(path.dirname(abs)));
  if (!ents) return false;
  const name = path.basename(abs);
  return ents.some((e) => !e.dir && e.name === name);
};
const dirExistsSync = (abs) => {
  if (!IS_REMOTE) { try { return fs.existsSync(abs); } catch { return false; } }
  return REMOTE?.dirs.has(relOf(abs)) || false;
};
let MEDIA_ROOT = STRM_ROOT;              // 媒体根：当前库的绝对根（仓库 strm/ 或 带前缀）
const FULL = process.argv.includes('--full');
// 扫描逻辑版本：只要改动了扫描/解析逻辑就 +1。
// 与 D1 settings.scan_logic_version 不一致时，本轮自动强制全量一次（否则 delta 会一直跳过，
// 新逻辑永远没机会修复旧数据）。成功后写回新版本号。
const SCAN_LOGIC_VERSION = 4;
const LOGIC_KEY = 'scan_logic_version';
const DRY = process.argv.includes('--dry');   // 只扫不写：核对路径/条目数用（换布局后自检）
// 同步阶段记录的源文件真实修改时间（GitHub 检出后本地 mtime 相同，靠它还原"最近添加"）
let SOURCE_MTIME = {};
try {
  const mf = path.join(MEDIA_ROOT, '.source-mtime.json');
  if (fs.existsSync(mf)) SOURCE_MTIME = JSON.parse(fs.readFileSync(mf, 'utf8'));
} catch { /* 忽略 */ }

/* ---------- 极简 YAML 解析 ---------- */
function unquote(s) { const v = String(s || '').trim(); return v.replace(/^['"]|['"]$/g, ''); }

/* ---------- D1 辅助 ---------- */

/* ---------- OneDrive delta 游标（只存微软维护的字符串，不存文件清单） ---------- */
const DELTA_KEY = 'onedrive_delta';
const LIBSIG_KEY = 'scan_lib_sig';       // 媒体库配置指纹：配置变了必须重扫（delta 只看树）
async function readSetting(key) {
  try {
    const rows = await d1Query(`SELECT value FROM settings WHERE key='${key}'`);
    return rows.length ? String(rows[0].value || '') : '';
  } catch { return ''; }
}
async function saveSetting(key, value) {
  // --dry 必须真的只读：以前「无条目变化」分支会走到 commitCursor() → 这里，
  // 即使 DRY 也把 delta 游标写进 D1（语义上 dry-run 不该写任何东西）
  if (DRY) { console.log(`[dry] 跳过写入 settings.${key}`); return; }
  if (!value) return;
  try {
    // 值未变就跳过写入，省 D1 免费额度（libSig/logicVersion/游标经常不变）
    if (String(await readSetting(key)) === String(value)) return;
    await setSetting(key, value);
  } catch (e) { console.warn(`保存 ${key} 失败（不影响本次结果）:`, e.message); }
}
const readDeltaLink = () => readSetting(DELTA_KEY);   // 返回 Promise
/** 某个库是否受这些变化路径影响（只要有一条变化落在它的路径下就要重扫） */
function libAffected(lib, changedRels) {
  const paths = (lib.paths || []).map((x) => String(x || '').replace(/^\/+|\/+$/g, '')).filter(Boolean);
  if (!paths.length) return true;                       // 没配路径 → 保守重扫
  return changedRels.some((rel) => paths.some((p) => {
    if (rel === p || rel.startsWith(p + '/')) return true;
    // 命名空间不一致的兼容：delta 的 rel 相对 strm/ 根，带驱动段（如 onedrive/<root>/...），
    // 而面板存的 lib.paths 常常不带驱动段（<root>/...）→ 原实现永远匹配不上，
    // 只新增/修改（无删除）时该库被跳过、游标又照推 → 这批变化永久丢失。
    // 宁可多扫（安全），不能漏扫（丢数据）。
    return rel.endsWith('/' + p) || rel.includes('/' + p + '/');
  }));
}

/* ---------- 路径辅助 ---------- */
// 绝对路径 -> 仓库相对路径 strm/...（Worker 据此拼 GitHub raw URL 代理图片）
const webPath = (abs) => {
  const rel = path.relative(ROOT, abs).split(path.sep).join('/');
  return rel.replace(/^\/+/, '');
};
const join = (dir, name) => path.join(dir, name);
// 去掉 -cd1 / -part2 之类的分段后缀（与 rust-em get_base_stem 一致）

const cleanTitle = (n) => n.replace(/\.strm$/i, '').replace(/[._]+/g, ' ').trim();
const yearFromName = (n) => { const m = n.match(/(19|20)\d{2}/); return m ? m[0] : ''; };
function parseEpisode(n) {
  // 与 rust-em 的 re_tv / re_ep 完全一致，不加 1x02、不做分辨率保护：
  //   S01E01 / S1EP2 / Season 1 Episode 2 / E05 / EP05 / 第5集
  const tv = n.match(/(?:S|Season)\s*(\d{1,2})[\s._-]*(?:E|EP|Episode|episode)\s*(\d{1,3})/i);
  if (tv) return { season: Number(tv[1]), episode: Number(tv[2]), explicit: true };
  const ep = n.match(/(?:^|[^A-Za-z])(?:E|EP)\s*(\d{1,3})(?!\d)/i) || n.match(/第\s*(\d{1,3})\s*集/);
  if (ep) return { season: null, episode: Number(ep[1]), explicit: true };
  return null;
}
function seriesFromPath(abs) {
  const rel = path.relative(MEDIA_ROOT, abs).split(path.sep).filter(Boolean);
  const file = rel.pop() || '';
  let season = 1; let title = rel[rel.length - 1] || '未分类剧集';
  let seriesDepth = rel.length; // 剧集根目录占据 rel[0..seriesDepth)
  for (let i = rel.length - 1; i >= 0; i--) {
    // 与 rust-em 一致：只要求开头匹配，允许后面还有其它内容（如「Season 1 (2022)」）
    const m = rel[i].match(/^(?:Season|S)\s*(\d{1,2})/i);
    if (m) { season = Number(m[1]); title = rel[i - 1] || title; seriesDepth = i; break; }
  }
  const seasonDirRel = rel.join('/');
  const seriesDirRel = rel.slice(0, seriesDepth).join('/');
  const ep = parseEpisode(file);
  return {
    title,
    season: ep?.season ?? season,
    // 关键：Series/Season 的身份必须用【目录路径】，不能用剧名 ——
    // 用剧名会让同名剧（或不同年份/不同子目录）的剧集互相串台。
    seriesKey: seriesDirRel || title,
    seriesDir: path.join(MEDIA_ROOT, seriesDirRel),
    seasonDir: path.join(MEDIA_ROOT, seasonDirRel),
  };
}

const resolveAsset = (dir, v) => {
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  const abs = v.startsWith('/') ? path.join(MEDIA_ROOT, v.replace(/^\/+/, '')) : join(dir, v);
  // 必须校验文件真实存在：NFO 里常写 <poster>poster.jpg</poster>，
  // 但实际文件是「<名>-poster.jpg」，不校验就会返回 404 路径且挡住后面的兜底匹配。
  if (!dirExistsSync(abs)) return '';
  return webPath(abs);
};
function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0; return h; }
const stableId = (key) => -Math.abs(hashStr(key)) || -1;


/* ---------- SQL ---------- */
/** 预告片/花絮目录：不产生独立条目，挂到父条目 trailer 上（与 Worker 版 scan.ts 保持一致） */
const EXTRA_DIRS = new Set([
  'trailers','trailer','extras','extra','featurettes','featurette',
  'behind the scenes','deleted scenes','interviews','scenes','samples',
  'shorts','other','specials-features','bonus',
]);
function extraParentOf(abs) {
  const segs = path.relative(STRM_ROOT, abs).split(path.sep).filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i--) {
    if (EXTRA_DIRS.has(segs[i].toLowerCase())) return segs.slice(0, i).join('/');
  }
  return null;
}
function isTrailerFile(name) {
  return /(?:^|[.\s_-])trailer(?:[.\s_-]|$)/i.test(path.basename(name).replace(/\.strm$/i, ''));
}
const trailerAttach = [];

const statements = [];
const seriesRatingFixup = new Set();
// 本次扫描实际生成的剧集类 strm_path（Series/Season/Episode）。
// 全量模式下据此删除已不存在的旧条目（比如 ID 规则变更后遗留的孤儿）。
const keptTvPaths = new Map();  // libId -> Set<strm_path>（本次写入/合成的剧集类条目）
const scannedPaths = new Map(); // libId -> Set<strm_path>（本轮在媒体树里真实存在的全部条目，含跳过的）
const libPrunable = new Set();  // 可以安全清理失效条目的库（索引完整、确实扫过）
// 被合并进「多分片条目」的非首片路径：这些 strm_path 不该再单独占一行，扫描后要删掉
const mergedAway = new Map(); // libId -> Set<strm_path>
function esc(v) {
  if (v === null || v === undefined || v === '') return 'NULL';
  // 不要截断小数：rating 是 REAL（如 7.8），size/runtime 本身是整数
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}
function upsertItem(libId, v) {
  if (v.type === 'Series' || v.type === 'Season' || v.type === 'Episode' || v.type === 'Movie') {
    let set = keptTvPaths.get(libId);
    if (!set) { set = new Set(); keptTvPaths.set(libId, set); }
    if (v.strmPath) set.add(v.strmPath);
  }
  const cols = ['library_id','title','type','strm_path','strm_url','strm_content','pick_code','poster','fanart','plot','year','genres','tags','runtime','size','mtime','series_id','season_number','episode_number','parent_id','updated_at',
    'logo_path','thumb_path','banner_path','rating','mpaa','directors','actors','num','premiered','tagline','studios','tmdb_id','imdb_id','series','label','set_name',
    'original_title','sort_title','country','language','writers','trailer','releasedate','media_streams','media_source','date_created','primary_image_aspect_ratio','stills','parts','parts_media'];
  const base = [libId, v.title, v.type, v.strmPath, v.strmUrl || '', v.strmContent || '', v.pickCode || '', v.poster || '', v.fanart || '', v.plot || '', v.year || '', v.genres || '', v.tags || '', v.runtime || 0, v.size || 0, v.mtime || 0, v.seriesId || '', v.seasonNumber || '', v.episodeNumber || '', v.parentId || '', v.mtime || 0,
    v.logo || '', v.thumb || '', v.banner || '', v.rating || 0, v.mpaa || '', v.directors || '', v.actors || '', v.num || '', v.premiered || '', v.tagline || '', v.studios || '', v.tmdbId || '', v.imdbId || '', v.series || '', v.label || '', v.setName || '',
    v.originalTitle || '', v.sortTitle || '', v.country || '', v.language || '', v.writers || '', v.trailer || '', v.releasedate || '', v.mediaStreams || '', v.mediaSource || '', v.dateCreated || v.mtime || 0, v.aspectRatio || 0, v.stills || '', v.parts || '', v.partsMedia || ''];
  const colList = v.id ? ['id', ...cols] : cols;
  const vals = v.id ? [v.id, ...base] : base;
  // 只更新"新值非空"的字段，避免二次扫描把已有元数据清空
  const keep = ['title','type','plot','year','genres','tags','rating','mpaa','directors','actors','num','premiered','tagline','studios','tmdb_id','imdb_id','series','label','set_name','original_title','sort_title','country','language','writers','trailer','releasedate','logo_path','thumb_path','banner_path','media_streams','media_source','stills','date_created'];
  const upd = keep.filter((c) => c !== 'plot' && c !== 'rating').map((c) => `${c}=COALESCE(NULLIF(excluded.${c},''),items.${c})`)
    // 评分只在本次确实有值时覆盖，避免 nfo 读不到时把已有评分清零
    .concat(["rating=CASE WHEN excluded.rating > 0 THEN excluded.rating ELSE items.rating END"])
    // 剧集简介允许显式清空：没有集简介时应留空，而不是一直沿用剧简介
    .concat(["plot=CASE WHEN excluded.type='Episode' THEN excluded.plot ELSE COALESCE(NULLIF(excluded.plot,''),items.plot) END"])
    .join(',');
  statements.push(
    `INSERT INTO items (${colList.join(',')}) VALUES (${vals.map(esc).join(',')}) ` +
    `ON CONFLICT(library_id,strm_path) DO UPDATE SET ${upd},` +
    `strm_url=COALESCE(NULLIF(excluded.strm_url,''),items.strm_url),` +
    `poster=COALESCE(NULLIF(excluded.poster,''),items.poster),` +
    `fanart=COALESCE(NULLIF(excluded.fanart,''),items.fanart),` +
    `runtime=CASE WHEN excluded.runtime>0 THEN excluded.runtime ELSE items.runtime END,` +
    `size=CASE WHEN excluded.size>0 THEN excluded.size ELSE items.size END,` +
    `mtime=excluded.mtime,series_id=excluded.series_id,season_number=excluded.season_number,` +
    `episode_number=excluded.episode_number,parent_id=excluded.parent_id,updated_at=excluded.updated_at,` +
    // 分片列表与分片媒体信息必须在冲突时也更新：之前只在新插入时写，
    // 导致老条目永远拿不到 parts_media（客户端里各分片媒体信息一模一样）
    `parts=excluded.parts,parts_media=excluded.parts_media,` +
    `primary_image_aspect_ratio=excluded.primary_image_aspect_ratio ` +
    // 内容完全没变就不执行 UPDATE —— 免费版 D1 每天只有 10 万行写入，
    // 而全量扫描每次会对所有条目做 upsert（约 1000 行）。
    `WHERE IFNULL(items.mtime,0) != IFNULL(excluded.mtime,0) ` +
    `OR IFNULL(items.media_streams,'') != IFNULL(excluded.media_streams,'') ` +
    `OR IFNULL(items.media_source,'') != IFNULL(excluded.media_source,'') ` +
    `OR (excluded.type='Episode' AND IFNULL(items.plot,'') != IFNULL(excluded.plot,'')) ` +
    `OR IFNULL(items.poster,'') != IFNULL(excluded.poster,'') ` +
    `OR IFNULL(items.fanart,'') != IFNULL(excluded.fanart,'') ` +
    `OR IFNULL(items.size,0) != IFNULL(excluded.size,0) ` +
    `OR IFNULL(items.parts,'') != IFNULL(excluded.parts,'') ` +
    `OR IFNULL(items.parts_media,'') != IFNULL(excluded.parts_media,'') ` +
    `OR IFNULL(items.runtime,0) != IFNULL(excluded.runtime,0) ` +
    `OR IFNULL(items.episode_number,'') IS NOT IFNULL(excluded.episode_number,'') ` +
    `OR IFNULL(items.season_number,'') IS NOT IFNULL(excluded.season_number,'') ` +
    // 元数据字段也必须进门控：NFO 后补了 year/genres/plot 时，
    // 即使 mtime 没变也要重写，否则首页年份/详情页类型/剧情永远空（旧记录不会被修复）
    `OR IFNULL(items.rating,0) != IFNULL(excluded.rating,0) ` +
    `OR IFNULL(items.set_name,'') != IFNULL(excluded.set_name,'') ` +
    `OR IFNULL(items.year,'') != IFNULL(excluded.year,'') ` +
    `OR IFNULL(items.genres,'') != IFNULL(excluded.genres,'') ` +
    `OR IFNULL(items.tags,'') != IFNULL(excluded.tags,'') ` +
    `OR IFNULL(items.plot,'') != IFNULL(excluded.plot,'') ` +
    `OR IFNULL(items.title,'') != IFNULL(excluded.title,'') ` +
    `OR IFNULL(items.original_title,'') != IFNULL(excluded.original_title,'') ` +
    `OR IFNULL(items.sort_title,'') != IFNULL(excluded.sort_title,'') ` +
    `OR IFNULL(items.actors,'') != IFNULL(excluded.actors,'') ` +
    `OR IFNULL(items.tmdb_id,'') != IFNULL(excluded.tmdb_id,'') ` +
    `OR IFNULL(items.premiered,'') != IFNULL(excluded.premiered,'') ` +
    `OR IFNULL(items.primary_image_aspect_ratio,0) != IFNULL(excluded.primary_image_aspect_ratio,0) ` +
    `OR IFNULL(items.date_created,0) != IFNULL(excluded.date_created,0)`,
  );
}

/* ---------- 演员表（persons） ---------- */
const personSeen = new Set();
/** TMDB 的 /t/p/original/ 会 404，入库时统一改成 w500 */
const fixTmdbThumb = (u) => (u ? String(u).replace(/image\.tmdb\.org\/t\/p\/original\//i, 'image.tmdb.org/t/p/w500/') : '');

function insertPersons(actors) {
  if (!Array.isArray(actors) || !actors.length) return;
  for (const a of actors) {
    const name = (a.name || '').trim();
    if (!name || personSeen.has(name)) continue;
    personSeen.add(name);
    const now = Math.floor(Date.now() / 1000);
    // 只补空字段；已有资料不覆盖（与 rust-em insert_persons 一致）
    statements.push(
      `INSERT INTO persons (name, sort_name, thumb, tmdb_id, overview, birthday, deathday, birthplace, date_created) ` +
      `VALUES (${[name, name, fixTmdbThumb(a.thumb), a.tmdbid || '', a.biography || '', a.birthday || '', a.deathday || '', a.birthplace || '', now].map(esc).join(',')}) ` +
      `ON CONFLICT(name) DO UPDATE SET ` +
      `thumb=CASE WHEN persons.thumb IS NULL OR persons.thumb='' THEN excluded.thumb ELSE persons.thumb END,` +
      `tmdb_id=CASE WHEN persons.tmdb_id IS NULL OR persons.tmdb_id='' THEN excluded.tmdb_id ELSE persons.tmdb_id END,` +
      `overview=CASE WHEN persons.overview IS NULL OR persons.overview='' THEN excluded.overview ELSE persons.overview END,` +
      `birthday=CASE WHEN persons.birthday IS NULL OR persons.birthday='' THEN excluded.birthday ELSE persons.birthday END,` +
      `deathday=CASE WHEN persons.deathday IS NULL OR persons.deathday='' THEN excluded.deathday ELSE persons.deathday END,` +
      `birthplace=CASE WHEN persons.birthplace IS NULL OR persons.birthplace='' THEN excluded.birthplace ELSE persons.birthplace END ` +
      // 没有可补的字段就不更新（565 个演员每次扫描都写太浪费）
      `WHERE (IFNULL(persons.thumb,'')='' AND IFNULL(excluded.thumb,'')!='') ` +
      `OR (IFNULL(persons.tmdb_id,'')='' AND IFNULL(excluded.tmdb_id,'')!='') ` +
      `OR (IFNULL(persons.overview,'')='' AND IFNULL(excluded.overview,'')!='') ` +
      `OR (IFNULL(persons.birthday,'')='' AND IFNULL(excluded.birthday,'')!='') ` +
      `OR (IFNULL(persons.deathday,'')='' AND IFNULL(excluded.deathday,'')!='') ` +
      `OR (IFNULL(persons.birthplace,'')='' AND IFNULL(excluded.birthplace,'')!='')`,
    );
  }
}

/* ---------- 扫描 ---------- */
function walk(absDir) {
  const out = [];
  for (const e of dirEntriesSync(absDir)) {
    const p = join(absDir, e.name);
    if (e.dir) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function readStrmUrl(abs) {
  const content = readTextSync(abs);
  return content.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s)) || '';
}
/** 读 strm 文件完整内容（客户端媒体信息里显示的源链接） */
function readStrmContent(abs) {
  return readTextSync(abs).trim();
}

async function scanLibrary(lib, existing) {
  console.log(`\n开始扫描: ${lib.name} (${lib.type}) id=${lib.id}`);
  await activateLibrary(lib);
  let scanned = 0; let skipped = 0;
  const roots = (lib.paths || []).map((x) => path.join(MEDIA_ROOT, String(x).trim())).filter((p) => {
    if (!dirExistsSync(p)) { console.warn(`  目录不存在，跳过: ${p}`); return false; }
    return true;
  });
  // 按目录分组（与原实现一致）
  const dirGroups = new Map();
  for (const root of roots) {
    for (const file of walk(root)) {
      const dir = path.dirname(file);
      if (!dirGroups.has(dir)) dirGroups.set(dir, []);
      dirGroups.get(dir).push(file);
    }
  }

  for (const [dir, files] of dirGroups) {
    const allStrm = files.filter((f) => /\.strm$/i.test(f));
    // 预告片 / 花絮：不建条目，地址挂到父条目
    const strms = [];
    for (const f of allStrm) {
      const parentRel = extraParentOf(f) || (isTrailerFile(f) ? path.relative(STRM_ROOT, dir).split(path.sep).join('/') : null);
      if (parentRel !== null) {
        try {
          const txt = readTextSync(f);
          const u = txt.split(/\r?\n/).map((l) => l.trim()).find((l) => /^https?:\/\//i.test(l));
          if (u) trailerAttach.push({ parentRel, url: u, libraryId: lib.id });
        } catch { /* 读不到就跳过 */ }
        continue;
      }
      strms.push(f);
    }
    if (!strms.length) continue;
    const nfoMap = new Map();
    const extraDir = path.join(dir, 'extrafanart');
    const extraImages = dirExistsSync(extraDir)
      ? dirEntriesSync(extraDir).filter((e) => !e.dir && /\.(jpg|jpeg|png|webp)$/i.test(e.name)).map((e) => path.join(extraDir, e.name))
      : [];
    const images = [...files.filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f)), ...extraImages];
    const subtitles = files.filter((f) => /\.(srt|ass|ssa|vtt)$/i.test(f));
    for (const f of files) if (/\.nfo$/i.test(f)) nfoMap.set(path.basename(f).toLowerCase(), f);
    const findAsset = (base, kind) => {
      const titleBase = base.replace(/[.\s_-]*(?:19|20)\d{2}.*$/i, '').trim();
      const candidates = new Set();
      for (const b of [base, titleBase].filter(Boolean)) {
        const l = b.toLowerCase();
        [`${l}-${kind}`, `${l}.${kind}`, `${l}_${kind}`].forEach((c) => candidates.add(c));
        // 剧集常见命名：与 strm 完全同名（如 "剧名 - S01E01 - 第 1 集.jpg"）当作海报
        if (kind === 'poster') candidates.add(l);
      }
      for (const img of images) {
        const stem = path.basename(img).toLowerCase().replace(/\.(jpg|jpeg|png|webp)$/i, '');
        if (candidates.has(stem)) return webPath(img);
      }
      return '';
    };
    // 通用海报：poster.jpg / season01-poster.jpg / xxx-poster.jpg 都认
    // mediainfo.json：含真实时长/大小/媒体流（NFO 里常缺 runtime）
    const mediainfoMap = new Map();
    for (const f of files) {
      if (/\.json$/i.test(f) && /mediainfo/i.test(path.basename(f))) {
        mediainfoMap.set(path.basename(f).toLowerCase().replace(/-?mediainfo\.json$/i, ''), f);
      }
    }
    const readMediainfo = (baseName) => {
      const f = mediainfoMap.get(baseName.toLowerCase());
      if (!f) return null;
      try {
        // 解析统一走 mediainfo.mjs 的 parseMediainfo（内部兼容 {info,oshash} 旧包装格式）
        const ms = parseMediainfo(readTextSync(f));
        if (!ms) return null;
        const ticks = Number(ms.RunTimeTicks) || 0;
        // 完整保存 MediaSourceInfo（去掉 MediaStreams，单独存一列避免重复）
        const { MediaStreams: _omit, ...rest } = ms;
        return {
          runtime: ticks > 0 ? Math.floor(ticks / 10_000_000) : 0,
          size: Number(ms.Size) || 0,
          mediaStreams: Array.isArray(ms.MediaStreams) ? JSON.stringify(ms.MediaStreams) : '',
          mediaSource: JSON.stringify(rest),
        };
      } catch { return null; }
    };
    const IMG = /(jpg|jpeg|png|webp)$/i;
    const genericPoster = images.find((f) => /^poster\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)))
      || images.find((f) => /^season\s*\d+[-_ ]?poster\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)))
      || images.find((f) => /[-_]poster\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)))
      // 兜底：b站等来源只有 -thumb.jpg，没有 poster
      || images.find((f) => /[-_]thumb\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)))
      || images.find((f) => IMG.test(f) && !/fanart|backdrop|clearlogo|logo|banner/i.test(path.basename(f)));
    const genericFanart = images.find((f) => /^(fanart|backdrop)\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)))
      || images.find((f) => /^(fanart|backdrop)[-_].*\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)));
    const defaultPoster = genericPoster ? webPath(genericPoster) : '';
    const defaultFanart = genericFanart ? webPath(genericFanart) : '';
    // logo / thumb / banner / 剧照（对齐 rust-em 的图片字段）
    const pickImg = (res) => { const f = images.find((x) => res.test(path.basename(x))); return f ? webPath(f) : ''; };
    // rust-em 的 get_image_type：先去掉"媒体名-"前缀，再判断剩余部分的类型。
    // 电影的 logo 常命名为 "一战再战 (2025)-clearlogo.png"（类型在【后】），
    // 之前的正则只认 "clearlogo-xxx"（类型在前），所以电影 logo 全部漏掉。
    const pickTypedImg = (types) => {
      const stemOf = (x) => path.basename(x).replace(/\.(jpe?g|png|webp)$/i, '');
      for (const f of images) {
        let stem = stemOf(f);
        // 去掉"媒体名-"前缀（若剩下的正好是类型名）
        const stripped = stem.replace(/^.+?[-_ ](?=(clearlogo|logo|poster|fanart|thumb|banner|backdrop)[-_.]?$)/i, '');
        if (stripped !== stem) stem = stripped;
        for (const t of types) {
          if (new RegExp(`^${t}([-_.].*)?$`, 'i').test(stem)) return webPath(f);
        }
      }
      return '';
    };
    const logoPath = pickTypedImg(['clearlogo', 'logo'])
      || pickImg(/^(clearlogo|logo)[-_.]/i) || pickImg(/^(clearlogo|logo)\.(png|jpg|jpeg|webp)$/i);
    const bannerPath = pickImg(/^(banner)[-_.]/i) || pickImg(/^banner\.(png|jpg|jpeg|webp)$/i);
    const thumbPath = pickImg(/^thumb\.(png|jpg|jpeg|webp)$/i);
    const stills = [
      ...extraImages.map((x) => webPath(x)),
      // 只取带序号的 fanart/backdrop 和 thumb/screenshot，避免与 fanart 主图重复
      ...images.filter((x) => /(thumb|screenshot)[-\d]/i.test(path.basename(x))
        || /(fanart|backdrop)\d+/i.test(path.basename(x))).map((x) => webPath(x)),
    ];

    // 剧集根目录（用于 tvshow.nfo / 剧集海报）
    const tvShowDir = (() => {
      const rel = path.relative(MEDIA_ROOT, dir).split(path.sep).filter(Boolean);
      const idx = rel.findIndex((p) => /^(?:Season|S)\s*\d+$/i.test(p));
      return idx > 0 ? path.join(MEDIA_ROOT, ...rel.slice(0, idx)) : dir;
    })();
    const readNfo = (p) => { try { return parseNfo(readTextSync(p)); } catch { return {}; } };
    const seriesMeta = lib.type === 'tvshows'
      ? readNfo(nfoMap.get('tvshow.nfo') || join(tvShowDir, 'tvshow.nfo')) : {};
    const seasonMeta = lib.type === 'tvshows'
      ? readNfo(nfoMap.get('season.nfo') || join(tvShowDir, 'season.nfo')) : {};
    // 剧根图只从「剧根目录」取：不要拿季目录里的集截图兜底（否则剧的海报会变成某一集的截图）
    let seriesPoster = ''; let seriesFanart = '';
    if (lib.type === 'tvshows' && tvShowDir !== dir) {
      const pickEntries = (absDir) => {
        let ents = dirExistsSync(absDir) ? dirEntriesSync(absDir) : [];
        if (!ents.length && REMOTE?.dirs) {
          // 远端索引里没命中时，按路径后缀再匹配一次（绝对路径与索引 key 前缀不一致时兜底）
          const rel = relOf(absDir);
          for (const [k, v] of REMOTE.dirs) {
            if (k === rel || k.endsWith('/' + rel) || rel.endsWith('/' + k)) { ents = v; break; }
          }
        }
        return ents;
      };
      const rootFiles = (() => {
        const ents = pickEntries(tvShowDir);
        return ents.some((e) => !e.dir) ? ents.filter((e) => !e.dir).map((e) => join(tvShowDir, e.name)) : [];
      })();
      const rp = rootFiles.find((f) => /^poster\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)));
      const rf = rootFiles.find((f) => /^(fanart|backdrop)\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)));
      if (rp) seriesPoster = webPath(rp);
      if (rf) seriesFanart = webPath(rf);
    }

    // 按基础名分组，把 -cd1/-cd2 这类分片合并成一个条目（多 MediaSource）
    const groups = new Map();
    for (const abs of strms) {
      const stem = path.basename(abs).replace(/\.strm$/i, '');
      const key = getBaseStem(stem);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(abs);
    }

    for (const [baseStem, groupPaths] of groups) {
      // 按碟号数字排序：字符串排序会把 cd10 排到 cd2 前面
      groupPaths.sort((a, b) => cdPartNum(path.basename(a)) - cdPartNum(path.basename(b)) || a.localeCompare(b));
      const partsList = groupPaths.map((pp) => webPath(pp));
      if (partsList.length > 1) {
        let set = mergedAway.get(lib.id);
        if (!set) { set = new Set(); mergedAway.set(lib.id, set); }
        // 首片保留（它就是这条 item 的 strm_path），其余都是「被合并」的
        for (const p of partsList.slice(1)) set.add(p);
      }
      const abs = groupPaths[0];
      const web = webPath(abs);
      const st = statSync(abs);
      // 优先用同步阶段记下的源文件修改时间，其次本地 mtime
      const mtime = SOURCE_MTIME[web] || Math.floor(st.mtimeMs / 1000);
      // 登记「本轮真实存在」的路径（跳过的也要算，否则清理会误删未变化的条目）
      {
        let set = scannedPaths.get(lib.id);
        if (!set) { set = new Set(); scannedPaths.set(lib.id, set); }
        set.add(web);
      }
      const old = existing.get(web);
      // 先读 strm 里的播放地址：直链/pickcode 变了（同步重签、换 CDN）也必须重扫，
      // 否则只看 mtime 会认为「没变化」而永久保留旧地址（客户端播放 403）。
      // readStrmUrl 走已建好的索引（远端是一次性建好的 texts 映射），不产生额外网络请求。
      const curUrl = readStrmUrl(abs);
      // 旁挂（-mediainfo.json / poster / nfo）新增不会改变 strm 的 mtime，
      // 只看 mtime 会导致「库里永远没有媒体信息」—— 所以这里额外要求：
      // 若该条目在媒体树里已有 -mediainfo.json，而库里的 media_streams 还是空的，就必须重扫。
      const miAvailable = mediainfoMap.has(String(baseStem).toLowerCase());
      const miStale = miAvailable && !(Number(old && old.ms) > 0) && partsList.length === 1;
      if (canSkipItem({ full: FULL, old, mtime, curUrl, miStale, partsCount: partsList.length })) {
        skipped++; continue;
      }
      const url = curUrl;
      const strmContent = readStrmContent(abs);
      const name = path.basename(abs);
      const base = baseStem;
      const titleBase = base.replace(/[.\s_-]*(?:19|20)\d{2}.*$/i, '').trim();
      const nfoPath = nfoMap.get(`${base.toLowerCase()}.nfo`)
        || (titleBase ? nfoMap.get(`${titleBase.toLowerCase()}.nfo`) : '') || nfoMap.get('movie.nfo') || '';
      const meta = nfoPath ? readNfo(nfoPath) : {};
      const poster = resolveAsset(dir, meta.poster) || findAsset(base, 'poster') || defaultPoster;
      // 本地文件优先：nfo 里常是 TMDB 外链，客户端不一定能直接加载
      const fanart = findAsset(base, 'fanart') || defaultFanart || resolveAsset(dir, meta.fanart) || '';
      // 完整元数据（对齐 rust-em 的 items 字段）
      const metaExtra = {
        rating: meta.rating || 0,
        mpaa: meta.mpaa || '',
        directors: meta.directors || '',
        actors: meta.actors && meta.actors.length
          ? JSON.stringify(meta.actors.map((a) => ({ ...a, thumb: fixTmdbThumb(a.thumb) })))
          : '',
        num: meta.num || '',
        premiered: meta.premiered || '',
        releasedate: meta.releasedate || '',
        tagline: meta.tagline || '',
        studios: meta.studios || '',
        tmdbId: meta.tmdb_id || '',
        imdbId: meta.imdb_id || '',
        label: meta.label || '',
        setName: meta.set_name || '',
        originalTitle: meta.original_title || '',
        sortTitle: meta.sort_title || '',
        country: meta.country || '',
        language: meta.language || '',
        writers: meta.writers || '',
        trailer: meta.trailer || '',
        logo: logoPath, thumb: thumbPath, banner: bannerPath,
        stills: JSON.stringify(stills),
      };
      // 多分片：每片都有一份 <分片基名>-mediainfo.json，时长/大小要累加；
      // 只有单片时才回退到 <番号>-mediainfo.json 的老命名
      const stemOf = (pp) => path.basename(pp).replace(/\.strm$/i, '');
      const partMi = groupPaths.map((pp) => readMediainfo(stemOf(pp))).filter(Boolean);
      // 与 groupPaths 一一对应（保留 null），API 按分片索引取
      const partsMediaList = groupPaths.map((pp) => {
        const m = readMediainfo(stemOf(pp));
        return m ? { size: m.size, runtime: m.runtime, mediaSource: m.mediaSource, mediaStreams: m.mediaStreams } : null;
      });
      const miBase = readMediainfo(base);
      // 对齐标准 Emby：Item 级时长/大小取**主源（第一个分片）**，不取合计。
      // 取合计会让客户端「播放前显示总时长、播放后变成第一片时长」前后矛盾。
      // 各分片自己的时长/大小仍存进 parts_media，由 API 按分片返回。
      const mi = partMi.length ? { ...partMi[0] } : miBase;
      // 外挂字幕：与 rust-em 同款字段，追加进 media_streams
      const extSubs = [];
      // 多分片字幕按文件名里的 -cdN 归属到**对应的分片**：
      // 整片字幕切成 N 份后时间轴各自从 0 开始，挂错分片会整体错位。
      const partIdxOfSub = (name) => {
        // <基名>-cd2.zh.srt 里 -cd2 后面紧跟的是 ".zh.srt"（多个点），
        // 所以不能要求「后面只有一个扩展名」。匹配 -cdN 后面跟 . 或 - 即可。
        const m = String(name).match(/-cd(\d+)(?:[.\-_]|$)/i);
        return m ? Number(m[1]) - 1 : -1;
      };
      for (const sp of subtitles) {
        const stem = path.basename(sp).toLowerCase();
        if (!stem.includes(base.toLowerCase())) continue;
        const ext = (stem.split('.').pop() || '').toLowerCase();
        const lang = /\.(zh|chs|chi|cht)\b/.test(stem) || /[.\-_](zh|chs|chi|cht)\./.test(stem) ? 'chi'
          : /\.(en|eng)\b/.test(stem) || /[.\-_](en|eng)\./.test(stem) ? 'eng' : 'und';
        const st = { Type: 'Subtitle', Codec: ext, Language: lang, IsDefault: false, IsForced: false,
          IsExternal: true, IsTextSubtitleStream: true, SupportsExternalStream: true, Protocol: 'File',
          DisplayTitle: `外挂字幕 (${ext.toUpperCase()})`, Path: webPath(sp) };
        // 多分片且文件名带 -cdN → 塞进该分片自己的流里（不改条目级）
        const pi = partsMediaList.length > 1 ? partIdxOfSub(path.basename(sp)) : -1;
        if (pi >= 0 && partsMediaList[pi]) {
          try {
            const arr = partsMediaList[pi].mediaStreams ? JSON.parse(partsMediaList[pi].mediaStreams) : [];
            st.Index = arr.length;
            arr.push(st);
            partsMediaList[pi].mediaStreams = JSON.stringify(arr);
            continue;
          } catch { /* 解析失败就退回条目级 */ }
        }
        extSubs.push(st);
      }
      let mergedStreams = (mi && mi.mediaStreams) ? mi.mediaStreams : '';
      if (extSubs.length) {
        try {
          const arr = mergedStreams ? JSON.parse(mergedStreams) : [];
          const startIdx = arr.length;
          extSubs.forEach((st, i) => arr.push({ ...st, Index: startIdx + i }));
          mergedStreams = JSON.stringify(arr);
        } catch { /* ignore */ }
      }
      let pickCode = '';
      try { pickCode = new URL(url).searchParams.get('pickcode') || ''; } catch { /* ignore */ }
      const common = { strmPath: web, strmUrl: url, strmContent, pickCode, poster, fanart, plot: meta.plot,
        year: meta.year || yearFromName(name), genres: meta.genres, tags: meta.tags,
        parts: partsList.length > 1 ? JSON.stringify(partsList) : '',
        // 每个分片各自的 mediainfo（扫描器按 <基名>-cdN-mediainfo.json 读）：
        // 不存这个的话 API 只能给所有分片套用首片的媒体信息（客户端里 cd1~cd4 全一样）
        partsMedia: partsList.length > 1 ? JSON.stringify(partsMediaList) : '',
        runtime: (mi && mi.runtime) || meta.runtime,
        size: (mi && mi.size) || st.size,
        mediaStreams: mergedStreams,
        mediaSource: (mi && mi.mediaSource) || '',
        mtime, ...metaExtra };

      if (lib.type === 'movies') {
        upsertItem(lib.id, { ...common, title: meta.title || cleanTitle(name), type: 'Movie', aspectRatio: 0.6666666666666666 });
        insertPersons(meta.actors);
      } else {
        const parsed = parseEpisode(name);
        const s = seriesFromPath(abs);
        const season = parsed?.season ?? s.season;
        const episode = parsed?.episode ?? 0;
        // 哈希键必须含 library_id：id 是 items 的 PRIMARY KEY，而 upsert 的冲突目标是
        // UNIQUE(library_id,strm_path)。两个库若出现相同的 seriesKey，会算出同一个 id →
        // INSERT 撞 PK 而不是命中 ON CONFLICT → 整批写入失败（不可自愈，每次重扫都撞）。
        const seriesId = stableId(`series:${lib.id}:${s.seriesKey}`);
        const seasonId = stableId(`season:${lib.id}:${s.seriesKey}:${season}`);
        const seriesExtra = seriesMeta.title ? {
          rating: seriesMeta.rating || 0, mpaa: seriesMeta.mpaa || '',
          directors: seriesMeta.directors || '',
          actors: seriesMeta.actors && seriesMeta.actors.length ? JSON.stringify(seriesMeta.actors) : '',
          premiered: seriesMeta.premiered || '', releasedate: seriesMeta.releasedate || '',
          tagline: seriesMeta.tagline || '', studios: seriesMeta.studios || '',
          tmdbId: seriesMeta.tmdb_id || '', imdbId: seriesMeta.imdb_id || '',
          label: seriesMeta.label || '', setName: seriesMeta.set_name || '',
          originalTitle: seriesMeta.original_title || '', sortTitle: seriesMeta.sort_title || '',
          country: seriesMeta.country || '', language: seriesMeta.language || '',
          writers: seriesMeta.writers || '', trailer: seriesMeta.trailer || '',
        } : {};
        // 剧集 logo：rust-em 会找 clearlogo.{ext} 和 logo.{ext}（之前完全没传，导致剧集没有 clearlogo）
        const seriesLogo = (() => {
          for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
            for (const base of ['clearlogo', 'logo']) {
              const f = join(tvShowDir, `${base}.${ext}`);
              if (fileExistsSync(f)) return webPath(f);
            }
          }
          return resolveAsset(tvShowDir, seriesMeta.logo) || '';
        })();
        upsertItem(lib.id, { id: seriesId, title: seriesMeta.title || s.title, type: 'Series',
          series: seriesMeta.title || s.title,
          strmPath: `series:${s.seriesKey}`, logo: seriesLogo,
          poster: seriesPoster || resolveAsset(tvShowDir, seriesMeta.poster) || '',
          fanart: seriesFanart || resolveAsset(tvShowDir, seriesMeta.fanart) || '',
          plot: seriesMeta.plot, year: seriesMeta.year, genres: seriesMeta.genres, tags: seriesMeta.tags,
          runtime: seriesMeta.runtime, mtime, ...seriesExtra });
        // 季海报：与 rust-em 完全一致的优先级
        const sPad = String(season).padStart(2, '0');
        const seasonPoster =
          (() => { const f = join(s.seriesDir, `season${sPad}-poster.jpg`); return fileExistsSync(f) ? webPath(f) : ''; })()
          || (() => { const f = join(s.seriesDir, `season${season}-poster.jpg`); return fileExistsSync(f) ? webPath(f) : ''; })()
          || '';
        upsertItem(lib.id, { id: seasonId, title: seasonMeta.title || `Season ${season}`, type: 'Season',
          series: seriesMeta.title || s.title,  // 季也带剧名，详情页/客户端列表要用
          strmPath: `season:${s.seriesKey}:${season}`, seriesId, parentId: seriesId,
          seasonNumber: season, poster: seasonPoster, fanart: seriesFanart || '', plot: seasonMeta.plot,
          // 之前漏了 rating：season.nfo 里的 <rating> 完全没用上
          rating: Number(seasonMeta.rating) || 0,
          premiered: seasonMeta.premiered || '',
          year: seasonMeta.year || (seasonMeta.premiered && seasonMeta.premiered.length >= 4 ? String(seasonMeta.premiered).slice(0, 4) : ''),
          genres: seasonMeta.genres, tags: seasonMeta.tags, runtime: seasonMeta.runtime, mtime });
        if (seriesMeta.actors && seriesMeta.actors.length) insertPersons(seriesMeta.actors);
        // 记录：这部剧有季评分，末尾统一给"没评分的剧集"补上（与 rust-em 一致）
        if (Number(seasonMeta.rating) > 0) seriesRatingFixup.add(seriesId);
        // 与 rust-em 一致：标题为空或含 "SxxExx" 时用「第 N 集」
        // 集标题：优先 NFO 的 <title>；否则从文件名里剥掉「剧名 - SxxEyy - 」前缀，只留真正的集名
        let epTitle = String(meta.title || "").trim();
        // nfo 里写的其实是剧名（刮削时缺集标题会回退到剧名）→ 当成没有，按文件名推集名
        const seriesTitle = String(seriesMeta.title || s.title || "").trim();
        if (epTitle && seriesTitle && epTitle === seriesTitle) epTitle = "";
        if (!epTitle) {
          let t = cleanTitle(name);
          // 去掉 S01E01 / S1E2 之类的季集标记及其前后分隔符
          t = t.replace(/\bS\d{1,2}[\s._-]*E\d{1,3}\b/ig, " ")
                .replace(/\s*[-–—_]+\s*/g, " ")
                .replace(/\s{2,}/g, " ")
                .trim();
          // 只剩「第 N 集」时就用它，避免把剧名整串塞进集标题
          const m = t.match(/第\s*[0-9一二三四五六七八九十百]+\s*[集话話]/);
          epTitle = m ? m[0] : t;
        }
        // 仍然为空、或残留季集标记 → 用「第 N 集」
        if (!epTitle || /s\d{1,2}\s*e\d{1,3}/i.test(epTitle)) epTitle = `第 ${episode} 集`;
        // rust-em 用 NFO 的 <dateadded> 作为入库时间，取不到才用 mtime
        const daTs = meta.date_added ? Math.floor(Date.parse(meta.date_added) / 1000) : 0;
        upsertItem(lib.id, { ...common, title: epTitle, num: String(episode), type: 'Episode', aspectRatio: 1.7777777777777777,
          poster: poster || seriesPoster, fanart: seriesFanart || '',
          plot: (String(meta.plot || '').trim() && String(meta.plot || '').trim() !== String(seriesMeta.plot || '').trim()) ? meta.plot : '',
          series: seriesMeta.title || s.title,  // 所属剧名，客户端列表直接用
          dateCreated: daTs > 0 ? daTs : mtime,
          seriesId, parentId: seasonId, seasonNumber: season, episodeNumber: episode });
      }
      scanned++;
    }
  }
  console.log(`  完成: ${scanned} 个条目写入${skipped ? `，${skipped} 个未变化跳过` : ''}`);
  // 索引完整（没有列目录失败）才允许清理本库的失效条目
  if (!(REMOTE && REMOTE.degraded)) libPrunable.add(lib.id);
  else console.log('  ! 本库索引不完整，跳过失效条目清理');
}

(async () => {
  // 媒体库只来自 D1（网页端增删改）。没有任何库就是空状态，不再自动建占位库。
  let libraries = [];
  try {
    const rows = await d1Query("SELECT id, name, type, path, local_dir, paths, driver, account, root FROM libraries ORDER BY sort_order, id");
    if (rows.length) {
      libraries = rows.map((r) => {
        let dirs = [];
        try { const a = JSON.parse(String(r.paths || "[]")); if (Array.isArray(a)) dirs = a.map(String); } catch { /* ignore */ }
        dirs = dirs.map((x) => x.replace(/^strm\//, "").replace(/^\/+|\/+$/g, "")).filter(Boolean);
        return {
          id: Number(r.id),
          name: r.name,
          type: r.type,
          paths: dirs.length ? dirs : [String(r.local_dir || r.name || "")].filter(Boolean),
          alistPath: r.path,
          driver: String(r.driver || ""),
          account: String(r.account || ""),
          root: String(r.root || ""),
        };
      });
      console.log(`媒体库来源: D1（${libraries.length} 个）`);
    }
  } catch (e) {
    console.warn(`读取 D1 媒体库失败（本次跳过媒体库扫描）: ${e.message}`);
  }

  for (const lib of libraries) {
    if (!lib.id || !lib.type || !lib.paths?.length) throw new Error(`媒体库配置不完整: ${JSON.stringify(lib)}`);
  }

  // ===== OneDrive delta：只扫「真正有变化」的库 =====
  // 用微软官方 delta（游标由微软维护），不保存任何文件清单：
  //   · 没有任何变化 → 整轮扫描直接跳过（约 2 秒）
  //   · 只有新增/修改 → 只重扫变化路径所属的库，其余库跳过
  //   · 有删除 → delta 的删除项不带 name / parentReference.path，无法定位到库；
  //     而只有全量模式才会清理 D1 里已失效的条目 → 本轮强制走全量
  //   · 游标失效（410）/ 首次运行 → 退回全量扫描，成功后写入新游标
  let deltaNext = '';
  const skipLibIds = new Set();
  let forceFull = false;
  // 库配置指纹：新增/删除库、改路径/类型/驱动后，即使媒体树没变也必须重扫
  // 按 id 排序后再指纹：libraries 查询是 ORDER BY sort_order,id，调整库排序/显示顺序
  // 不应算「配置变化」→ 否则每次重排库都触发全量扫描（2026-12-24 04:08 实测一次全量
  // 写了 ~1.4 万行 D1）。配置变化只认 id 集合+类型+驱动+根+路径。
  const libSig = JSON.stringify(libraries
    .map((l) => [l.id, l.type, String(l.driver || ''), String(l.account || ''), String(l.root || ''), (l.paths || []).slice().sort()])
    .sort((a, b) => Number(a[0]) - Number(b[0])));
  const prevLibSig = await readSetting(LIBSIG_KEY);
  // prevLibSig 为空（首次/上次写失败）也算配置变化 → 强制全量，避免被 delta 跳过吞掉
  const libsChanged = !prevLibSig || prevLibSig !== libSig;
  if (libsChanged && prevLibSig && !FULL) {
    forceFull = true;
    console.log('媒体库配置有变化（新增/删除/改路径/改类型）→ 本轮全量扫描');
  }
  // 扫描逻辑升级：强制全量一次，让新逻辑修复已有数据（否则 delta 会一直跳过）
  const prevLogicVer = Number(await readSetting(LOGIC_KEY)) || 0;
  if (!FULL && prevLogicVer !== SCAN_LOGIC_VERSION) {
    forceFull = true;
    console.log(`扫描逻辑版本 ${prevLogicVer} → ${SCAN_LOGIC_VERSION}：本轮强制全量一次以修复已有数据`);
  }
  // 所有库都必须落在这棵 OneDrive 树里，delta 的「无变化」才可信；
  // 有库单独指定了别的驱动/根，就保守处理：不跳过。
  const allCoveredByDelta = libraries.every((l) => {
    const d = String(l.driver || '').trim().toLowerCase();
    return !d || d === 'onedrive';
  });

  // 默认【启用】delta 跳过（快）：树无变化整轮跳过、有变化只重扫受影响的库。
  // 已带两道防护：媒体库配置指纹、库覆盖性校验；有删除时强制全量。
  // 想强制全程扫描（如怀疑数据不对）：设 SCAN_DELTA_SKIP=0，或直接在面板点「全量扫描」。
  const USE_DELTA_SKIP = process.env.SCAN_DELTA_SKIP !== '0';
  if (!USE_DELTA_SKIP && !FULL) {
    console.log('delta 跳过已关闭（SCAN_DELTA_SKIP=0）→ 本轮全程扫描');
  }
  if (USE_DELTA_SKIP && !FULL && TREE.kind === 'onedrive' && typeof TREE.delta === 'function' && allCoveredByDelta) {
    // 有库配置变化时已经决定全量，这里只需顺便把游标往前推一格（不依赖本轮变化项）
    const prev = await readDeltaLink();
    try {
      const d = await TREE.delta(prev);
      deltaNext = d.deltaLink || '';
      if (!d.full && !forceFull) {
        if (!d.items.length) {
          console.log('媒体树无变化（delta 未返回任何新增/修改/删除）→ 跳过本次扫描');
          process.exit(0);
        }
        const deletions = d.items.filter((x) => x.deleted);
        const changed = d.items.filter((x) => !x.deleted && x.rel).map((x) => x.rel);
        if (deletions.length) {
          forceFull = true;
          console.log(`媒体树有 ${deletions.length} 处删除 → 本轮改为全量扫描（删除项不带路径，且只有全量会清理失效条目）`);
        } else {
          for (const lib of libraries) {
            if (!libAffected(lib, changed)) skipLibIds.add(lib.id);
          }
          console.log(`媒体树有 ${changed.length} 处新增/修改 → 只重扫受影响的库（跳过 ${skipLibIds.size} 个未变化库）`);
        }
      }
    } catch (e) {
      console.warn(`delta 检查失败（${String(e.message || e).slice(0, 60)}）→ 退回全量扫描`);
      deltaNext = '';
    }
  } else if (USE_DELTA_SKIP && !FULL && !allCoveredByDelta) {
    console.log('有媒体库不在全局 OneDrive 树下 → 本轮不做 delta 跳过，照常扫描');
  }
  const EFFECTIVE_FULL = FULL || forceFull;

  console.log(`本地目录扫描开始（${EFFECTIVE_FULL ? '全量' : '增量'}，配置 ${libraries.length} 个库）`);
  let existing = new Map();
  if (!EFFECTIVE_FULL) {
    try {
      const rows = await d1Query("SELECT strm_path, mtime, type, strm_url, parts, length(parts_media) AS pm, length(media_streams) AS ms FROM items WHERE strm_path NOT LIKE 'series:%' AND strm_path NOT LIKE 'season:%';");
      existing = new Map(rows.map((r) => [r.strm_path, { mtime: Number(r.mtime) || 0, type: r.type, url: String(r.strm_url || ''), parts: (() => { try { return JSON.parse(r.parts || '[]').length; } catch { return 0; } })(), pm: Number(r.pm) || 0, ms: Number(r.ms) || 0 }]));
      console.log(`增量水位: 已有 ${existing.size} 个条目`);
    } catch (e) { console.warn(`读取水位失败，改为全量: ${e.message}`); }
  }
  for (const lib of libraries) {
    if (skipLibIds.has(lib.id)) { console.log(`跳过未变化的库: ${lib.name}`); continue; }
    await scanLibrary(lib, existing);
  }
  // 注意：游标不能在这里推进！真正的数据写入在这几行之后（d1Batch），
  // 若先提交游标而写库失败，下一轮 delta 会认为「无变化」直接跳过，这批条目永久丢失。
  // 所以推迟到写库成功之后再保存（见文件末尾 commitScanCursor()）。


  // 评分兜底：剧集自身没评分时，用季的评分补上（与 rust-em 一致）
  for (const sid of seriesRatingFixup) {
    statements.push(
      `UPDATE items SET rating = (SELECT MAX(rating) FROM items x WHERE x.type='Season' AND x.series_id = ${sid} AND x.rating > 0) ` +
      `WHERE id = ${sid} AND (rating IS NULL OR rating = 0) ` +
      `AND EXISTS (SELECT 1 FROM items x WHERE x.type='Season' AND x.series_id = ${sid} AND x.rating > 0)`,
    );
  }

  // 多分片：把「被合并进首片」的路径从 items 里删掉（否则面板会看到 cd1、cd2 两个条目）
  if (mergedAway.size) {
    let total = 0;
    for (const [libId, set] of mergedAway) {
      const paths = [...set];
      for (let i = 0; i < paths.length; i += 200) {
        const chunk = paths.slice(i, i + 200).map((x) => esc(x)).join(',');
        if (!chunk) continue;
        statements.push(`DELETE FROM items WHERE library_id = ${libId} AND strm_path IN (${chunk})`);
        total += Math.min(200, paths.length - i);
      }
    }
    if (total) console.log(`  多分片：清理 ${total} 条被合并的旧条目（cd2/cd3… 不再单独成行）`);
  }

  // 清理失效条目：只对「本轮真的扫过、且索引完整」的库做，且用「本轮树里真实存在的全部路径」
  // 作为保留集合（含被增量跳过的条目），避免误删未变化的条目。
  // 之前只在全量模式做 → 增量扫描时改名/换目录后旧条目永远残留（D1 里能看到幽灵条目）。
  {
    let removed = 0;
    for (const [libId, keepSet] of scannedPaths) {
      if (!libPrunable.has(libId)) continue;
      const union = new Set(keepSet);
      const tv = keptTvPaths.get(libId);
      if (tv) for (const x of tv) union.add(x);       // Series/Season/Episode 等合成行也要保留
      if (!union.size) continue;                       // 空集合绝不删（防索引事故）
      // 只对「库里存在、但本轮树里已不存在」的路径发 DELETE（按需清理）。
      // 之前每库无条件发一条带全部路径的长 NOT IN DELETE，即使 0 失效也占 D1 读/写预算。
      const existing = await d1Query(
        `SELECT strm_path FROM items WHERE library_id = ${libId} AND type IN ('Episode','Movie')`,
      );
      const stale = (existing || []).map((r) => r.strm_path).filter((p) => p && !union.has(p));
      for (let i = 0; i < stale.length; i += 200) {
        const chunk = stale.slice(i, i + 200).map((x) => esc(x)).join(',');
        if (chunk) statements.push(
          `DELETE FROM items WHERE library_id = ${libId} AND type IN ('Episode','Movie') AND strm_path IN (${chunk})`,
        );
      }
      // 虚拟 Series/Season 行：只删除「同库已无任何 Episode 引用它」的孤儿
      statements.push(
        `DELETE FROM items WHERE library_id = ${libId} AND type IN ('Series','Season')`
        + ` AND NOT EXISTS (SELECT 1 FROM items e WHERE e.library_id = ${libId} AND e.type='Episode'`
        + ` AND (e.series_id = items.id OR e.parent_id = items.id))`,
      );
      removed++;
    }
    if (removed) console.log(`  将清理 ${removed} 个媒体库中已失效的条目（按库、索引完整时才做）`);
  }

  // 兜底：把历史遗留的 TMDB original 地址统一改成 w500（正常情况 0 行受影响）
  statements.push(
    "UPDATE persons SET thumb = REPLACE(thumb, 'image.tmdb.org/t/p/original/', 'image.tmdb.org/t/p/w500/') WHERE thumb LIKE '%t/p/original/%'",
  );

  // 预告片地址回填给父条目（用 substr 精确比较目录前缀，避免 LIKE 模式过长报错）
  for (const t of trailerAttach) {
    const prefix = `${strmPrefix}${t.parentRel}/`;
    statements.push(
      // 必须带 library_id：两个库的 repoPath 互为前缀时（电影 / 电影/合集），预告片会写进邻库条目
      `UPDATE items SET trailer=${esc(t.url)} WHERE library_id=${Number(t.libraryId) || 0} AND substr(strm_path,1,${prefix.length})=${esc(prefix)} AND type IN ('Movie','Series')`,
    );
  }
  console.log(`预告片/花絮：${trailerAttach.length} 个地址回填父条目`);

  // 级联清理：本轮删掉了失效条目（或历史遗留）时，把指向「已不存在条目」的
  // user_data / play_history 一起清掉。没有外键兜底，不清就会留下孤儿行；
  // 而 Series/Season 的 id 是路径哈希（删了重建会复用同一 id），
  // 孤儿会让旧的收藏/进度静默附着到新条目上。
  // 只删「纯数字 id」的孤儿：person_ / studio_ 是合法的虚拟 id（收藏演员/工作室），不能删。
  const orphanCond = (col) =>
    `${col} GLOB '[0-9-]*' AND ${col} <> '' AND ${col} NOT LIKE 'person_%' AND ${col} NOT LIKE 'studio_%'`;
  // UUID 虚拟 id（person/facet/boxset）也在 name_ids 里，不能当孤儿删。
  // 之前 UUID 以数字开头会命中 GLOB '[0-9-]*'，导致迁移后的 person 收藏被误删（实测丢3条）。
  statements.push(
    `DELETE FROM user_data WHERE ${orphanCond("item_id")} AND NOT EXISTS (SELECT 1 FROM items i WHERE CAST(i.id AS TEXT) = user_data.item_id) AND NOT EXISTS (SELECT 1 FROM name_ids n WHERE n.id = user_data.item_id)`,
  );
  statements.push(
    `DELETE FROM play_history WHERE ${orphanCond("item_id")} AND NOT EXISTS (SELECT 1 FROM items i WHERE CAST(i.id AS TEXT) = play_history.item_id) AND NOT EXISTS (SELECT 1 FROM name_ids n WHERE n.id = play_history.item_id)`,
  );
  // 注意：boxset_favorites 的 boxset_id 永远是虚拟 id（boxset_<hash>），
  // 不会出现「指向已删条目」的孤儿，这里故意不清，避免误删正常合集收藏。

  // 游标推进统一放这里：写库成功（或确实无变化）后才提交，失败则不推进 → 下轮重试
  const commitCursor = async () => {
    if (deltaNext) await saveSetting(DELTA_KEY, deltaNext);
    await saveSetting(LIBSIG_KEY, libSig);
    await saveSetting(LOGIC_KEY, String(SCAN_LOGIC_VERSION));
    // 无论条目有无变化都重建 name_ids（UUID→原名映射），保证反查链路完整。
    await rebuildNameIds();
  };
  if (!statements.length || !statements.join('').trim()) {
    console.log('无条目变化，跳过 D1 写入。');
    await commitCursor();
    return;
  }
  if (DRY) { console.log(`\n[dry] 本次将写入 D1 的语句 ${statements.length} 条（未执行）`); return; }
  console.log(`\n写入 D1: ${statements.length} 条语句...`);
  const res = await d1Batch(statements, { chunk: 40 });
  await commitCursor();   // 写库成功后才推进游标：顺序反了会在写库失败时永久漏掉这批变化
  console.log(`完成：提交 ${res.statements} 条语句，影响 ${res.changes} 行。`);
})().catch((e) => { console.error(e); process.exit(1); });


/** 重建 name_ids：从 items 的 genres/tags/set_name 与 persons 表算标准 UUID，写入映射表。 */
async function rebuildNameIds() {
  try {
    const libRows = await d1Query('SELECT id FROM libraries');
    const ALL_LIB_IDS = (libRows || []).map((r) => r.id);
    const [gr, tr, sr, pr] = await Promise.all([
      d1Query("SELECT DISTINCT genres FROM items WHERE genres IS NOT NULL AND genres != ''"),
      d1Query("SELECT DISTINCT tags FROM items WHERE tags IS NOT NULL AND tags != ''"),
      d1Query("SELECT DISTINCT set_name FROM items WHERE set_name IS NOT NULL AND set_name != ''"),
      d1Query("SELECT name FROM persons"),
    ]);
    const map = new Map();
    const split = (v) => String(v || '').split(' / ').map((x) => x.trim()).filter(Boolean);
    for (const r of gr || []) for (const n of split(r.genres)) {
      for (const libScope of [null, ...ALL_LIB_IDS]) {
        const key = libScope != null ? `genre_l${libScope}_${n}` : `genre_${n}`;
        map.set(uuidOf('facet', key), ['facet', key]);
      }
    }
    for (const r of tr || []) for (const n of split(r.tags)) {
      for (const libScope of [null, ...ALL_LIB_IDS]) {
        const key = libScope != null ? `tag_l${libScope}_${n}` : `tag_${n}`;
        map.set(uuidOf('facet', key), ['facet', key]);
      }
    }
    for (const r of sr || []) for (const n of split(r.set_name)) {
      map.set(uuidOf('boxset', n), ['boxset', n]);
    }
    for (const r of pr || []) map.set(uuidOf('person', r.name), ['person', r.name]);
    // 增量 diff：只写变化的行，不再每次全删全插（之前每次写 ~2 万行，十次扫爆 D1 免费额度）。
    const oldRows = await d1Query('SELECT id, kind, name FROM name_ids');
    const oldMap = new Map((oldRows || []).map((r) => [r.id, r]));
    const stmts = [];
    // 删除已不存在的 id
    const delIds = [...oldMap.keys()].filter((id) => !map.has(id));
    for (let i = 0; i < delIds.length; i += 200) {
      const chunk = delIds.slice(i, i + 200).map((id) => `'${String(id).replace(/'/g, "''")}'`).join(',');
      if (chunk) stmts.push(`DELETE FROM name_ids WHERE id IN (${chunk})`);
    }
    // 只插入新增或 kind/name 变化的 id
    let ins = 0;
    for (const [id, [kind, name]] of map) {
      const old = oldMap.get(id);
      const safeName = String(name).replace(/'/g, "''");
      if (old && old.kind === kind && old.name === name) continue;
      if (old) stmts.push(`UPDATE name_ids SET kind='${kind}', name='${safeName}' WHERE id='${id}'`);
      else stmts.push(`INSERT INTO name_ids (id,kind,name) VALUES ('${id}','${kind}','${safeName}')`);
      ins++;
    }
    if (stmts.length) await d1Batch(stmts, { chunk: 40 });
    console.log(`name_ids 增量更新：目标 ${map.size} 条，删除 ${delIds.length}，新增/更新 ${ins}，提交 ${stmts.length} 条语句`);
  } catch (e) { console.warn('name_ids 重建失败（不影响主扫描）:', e.message); }
}
