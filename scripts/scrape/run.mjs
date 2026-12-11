#!/usr/bin/env node
/**
 * 刮削入口：识别 → 抓元数据 → 命名/移动 → 写 NFO/图 → 生成 strm
 *
 * 子命令：
 *   --plan              读 D1 配置 → 统计每类候选数 → 输出 matrix（给 GitHub Actions 用）
 *   --kind=movie|tv|av|west   处理某一类（P0 只列候选，不做抓取/移动）
 *   --publish           publish 阶段（P0 只打印将要做什么）
 *
 * 配置来源：D1 settings 表的 scrape_config（由前端页面写入）
 *   npx wrangler d1 execute <db> --remote --json --command "SELECT value FROM settings WHERE key='scrape_config'"
 *
 * 环境变量：
 *   CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID   （与 scan-offline.mjs 相同）
 *   V115_ACCESS_TOKEN / V115_REFRESH_TOKEN / V115_UID / V115_APPID     （与 sync-115.mjs 相同）
 *   GITHUB_OUTPUT                                                      （Actions 自动提供）
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { LAYOUT, strmAbs, scrapeAbs } from '../lib/paths.mjs';
import { openTreeAsync } from '../lib/tree.mjs';

// 媒体库树（仓库 / OneDrive）：整次运行只打开一次，写入侧全部走它
const MEDIA_TREES = new Map();
/**
 * 取媒体库树（按「每条刮削路径」可覆盖全局）：
 *   pathCfg.libraryRoot = { driver, account, root }  → 用这条的
 *   否则用全局 MEDIA_BACKEND / MEDIA_ROOT（Actions 从 D1 注入）
 * 同一 driver|account|root 只打开一次（139 建索引很贵）。
 */
async function mediaTree(pathCfg = {}) {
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
import fs from 'node:fs';
import path from 'node:path';
import { buildNames, episodeCompanions, parseCategoryRules, pickCategory } from './lib/naming.mjs';
import { parseName, seasonFromName, hasExplicitSeason } from './lib/title.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  // 支持两种写法：--name value 和 --name=value（workflow 里用的是后者）
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3) || def;
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] || def) : def;
};
const argEq = (name, def = '') => {
  const p = `--${name}=`;
  const hit = argv.find((a) => a.startsWith(p));
  return hit ? hit.slice(p.length) : def;
};
const flag = (name) => argv.includes(`--${name}`);

// P1 调试用：没有 scrape_config 时也能指定源目录跑（--source=/片片/完成 --limit=5）
const SOURCE_OVERRIDE = arg('source', '');
const DRIVER_OVERRIDE = (arg('driver', '') || '115').toLowerCase();
const LIMIT = Number(arg('limit', '5')) || 5;
const USEPLAN = flag('from-plan');

const KIND = argEq('kind', arg('kind', ''));
const DRY_RUN = !flag('no-dry-run');           // 默认预演（安全默认）
const FORCE = flag('force');                   // 忽略库内缓存 / 已完成状态，强制重刮
const CACHE_DAYS = Number(arg('cache-days', '30')) || 0;  // 元数据复用的保鲜期（0 = 不复用）
const MAX_ATTEMPTS = Number(arg('max-attempts', '3')) || 3;  // 单条失败重试上限（--force 忽略）
const CONCURRENCY = Number(argEq('concurrency', arg('concurrency', '1')) || 1);
const PATH_IDS = String(argEq('path-ids', arg('path-ids', '')) || '').split(',').map((s) => s.trim()).filter(Boolean);

import { SOURCE_VIDEO_EXT } from '../lib/media-ext.mjs';
import { buildSeasonNfo, buildNfo } from './lib/nfo.mjs';
import { removeSourceDirOnce, sweepNoVideoDirs } from '../lib/cleanup.mjs';
import { showAssetEntries } from '../lib/show-art.mjs';
import { scrapeAv } from './lib/av.mjs';
import { scrapeWest } from './lib/west.mjs';
// 外挂字幕（QMS scrapepath.go:60 SubtitleExtArr）——搬视频时一起带走并跟着改名
const SUB_EXT = new Set(['.ass', '.srt', '.ssa', '.vtt', '.sup', '.idx', '.sub']);
const KIND_LABEL = { movie: '电影', tv: '剧集', av: '日系AV', west: '欧美' };

/* ---------- D1 ---------- */
function d1Query(sql) {
  const dbId = process.env.CF_D1_DATABASE_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!dbId || !token || !account) throw new Error('缺少 CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  const wrangler = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  // 直接用 node 调 wrangler 并强制 IPv4：默认 npx 会在部分网络下走 IPv6 → "fetch failed"
  const args = ['--no-network-family-autoselection', '--dns-result-order=ipv4first', wrangler,
    'd1', 'execute', dbId, '--remote', '--json', '--command', sql];
  let lastErr = '';
  for (let i = 0; i < 4; i++) {
    try {
      const out = execFileSync(process.execPath, args, {
        cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account },
      });
      const idx = out.indexOf('[');
      return JSON.parse(out.slice(idx))[0]?.results || [];
    } catch (e) {
      lastErr = String((e && (e.stderr || e.message)) || e).slice(0, 200);
      execFileSync('sleep', ['3']);
    }
  }
  throw new Error('D1 查询失败: ' + lastErr);
}

function loadConfig() {
  // 调试模式：--source 直接给源目录，完全不碰 D1（本地/无 CF 凭据也能跑）
  if (SOURCE_OVERRIDE) {
    return {
      paths: [{ id: 'debug', kind: KIND, name: 'debug', enabled: true, driver: DRIVER_OVERRIDE,
                source: SOURCE_OVERRIDE, dest: '', folderTemplate: '', stillsMax: 0 }],
      net: { qps115: 1, ossConcurrency: 3 }, defaults: { dryRun: true, concurrency: 1 },
    };
  }
  const rows = d1Query("SELECT value FROM settings WHERE key='scrape_config'");
  if (!rows.length || !rows[0].value) {
  
    throw new Error('D1 settings 里没有 scrape_config（先在刮削面板保存一次配置，或用 --source 调试）');
  }
  const cfg = JSON.parse(rows[0].value);
  cfg.paths = Array.isArray(cfg.paths) ? cfg.paths : [];
  cfg.net = cfg.net || { qps115: 1, ossConcurrency: 3 };
  cfg.defaults = cfg.defaults || { dryRun: true, concurrency: 1 };
  return cfg;
}

/* ---------- 115 ---------- */
/**
 * 按配置里的 driver 打开对应网盘（115 / openlist / 139）。
 * 刮削流程只依赖 lib/drive/index.mjs 的统一接口，不关心具体是哪家。
 */
async function withDrive(fn, driverCfg = {}) {
  const { openDrive } = await import('./lib/drive/index.mjs');
  const kind = String(driverCfg.driver || '115').toLowerCase();
  let extra = {};
  if (kind === '139' || kind === 'mcloud') {
    // 139 走我们自己的直连驱动（OpenList-Worker 的 139 put/move 是空实现）
    try {
      const rows = d1Query("SELECT credentials FROM drive_accounts WHERE driver='139' LIMIT 1");
      const cred = rows.length ? JSON.parse(rows[0].credentials) : null;
      extra = { authorization: cred?.authorization || '' };
    } catch { /* 拿不到就让驱动报错 */ }
    if (!extra.authorization && process.env.V139_AUTHORIZATION) extra.authorization = process.env.V139_AUTHORIZATION;
  }
  if (kind === 'openlist' || kind === 'alist') {
    // OpenList 的地址/账号存在 settings.openlist_accounts（与播放侧共用一个账号池）
    try {
      const rows = d1Query("SELECT value FROM settings WHERE key='openlist_accounts'");
      const arr = rows.length ? JSON.parse(rows[0].value) : [];
      const acc = (Array.isArray(arr) ? arr : []).find((a) => a.address) || {};
      extra = { address: acc.address, username: acc.username, password: acc.password, token: acc.token };
    } catch { /* 拿不到就走下面的报错 */ }
  }
  const drive = await openDrive(kind, {
    env: process.env,
    qps: Number(argEq('qps', '')) || 1,
    ...extra,
  });
  // 同一次运行内缓存列目录结果：115/139 都是 1 QPS，重复列目录很贵
  const listCache = new Map();
  const rawList = drive.listDir.bind(drive);
  drive.listDir = async (h) => {
    const key = String(h);
    if (listCache.has(key)) return listCache.get(key);
    const v = await rawList(h);
    listCache.set(key, v);
    return v;
  };
  // 移动/删除后让缓存失效，避免读到过期结果
  const invalidate = () => listCache.clear();
  const rawMove = drive.move && drive.move.bind(drive);
  if (rawMove) drive.move = async (...a) => { const r = await rawMove(...a); invalidate(); return r; };
  const rawRemove = drive.remove && drive.remove.bind(drive);
  if (rawRemove) drive.remove = async (...a) => { const r = await rawRemove(...a); invalidate(); return r; };
  const rawMkdir = drive.mkdir && drive.mkdir.bind(drive);
  if (rawMkdir) drive.mkdir = async (...a) => { const r = await rawMkdir(...a); invalidate(); return r; };
  // rename/upload 也会改变目录内容：不失效缓存的话，后面按名字找文件会拿到改名前的旧列表，
  // strm 就会用源文件名（2026-12-06 实录：寒战2 (2016) 1080p BluRay x264.strm）
  const rawRename = drive.rename && drive.rename.bind(drive);
  if (rawRename) drive.rename = async (...a) => { const r = await rawRename(...a); invalidate(); return r; };
  const rawUpload = drive.upload && drive.upload.bind(drive);
  if (rawUpload) drive.upload = async (...a) => { const r = await rawUpload(...a); invalidate(); return r; };
  try {
    return await fn(drive);
  } finally {
    await drive.close?.();
  }
}

function errText(e) {
  if (!e) return String(e);
  if (typeof e === 'string') return e;
  const parts = [e.name, e.message].filter(Boolean);
  if (parts.length) return parts.join(': ');
  try { return JSON.stringify(e).slice(0, 200); } catch { return String(e); }
}

function countVideo(list) {
  let files = 0;
  let dirs = 0;
  for (const e of list) {
    if (e.isDir) { dirs++; continue; }
    if (SOURCE_VIDEO_EXT.has(path.extname(e.name).toLowerCase())) files++;
  }
  return { files, dirs };
}

/* ---------- 子命令 ---------- */
async function cmdPlan() {
  const cfg = loadConfig();
  const want = KIND && KIND !== 'all' ? [KIND] : null;
  const paths = cfg.paths.filter((p) => p.enabled && (!want || want.includes(p.kind))
    && (!PATH_IDS.length || PATH_IDS.includes(p.id)));

  if (!paths.length) {
    console.log('没有启用的刮削路径（或路径 id 不匹配）');
    writeOutput({ kinds: '[]', skip: 'true' });
    return;
  }

  const plan = [];
  // 每条路径可以用不同驱动（115 / openlist / 139），所以按路径逐个打开
  for (const p of paths) {
    const row = {
      id: p.id, kind: p.kind, name: p.name || KIND_LABEL[p.kind] || p.kind,
      source: p.source, driver: String(p.driver || '115').toLowerCase(),
      account: String(p.account || ''), ok: false,
    };
    try {
      await withDrive(async (drive) => {
        if (!drive.capabilities?.list) throw new Error(`${row.driver} 不支持列目录`);
        const h = await drive.resolveDir(p.source);
        const list = await drive.listDir(h);
        const top = countVideo(list);
        const dirs = top.dirs;
        // 真正递归统计：视频可能在 电影/片名 (年份)/xxx.mkv 这种深层
        let files = top.files;
        let visited = 0;
        const walkCount = async (handle, depth) => {
          if (depth > 4 || visited > 80) return;
          visited++;
          let sub = [];
          try { sub = await drive.listDir(handle); } catch { return; }
          const c = countVideo(sub);
          files += c.files;
          for (const e of sub) {
            if (!e.isDir || !e.handle) continue;
            await walkCount(e.handle, depth + 1);
          }
        };
        for (const e of list) {
          if (!e.isDir || !e.handle) continue;
          await walkCount(e.handle, 1);
        }
        Object.assign(row, { dirHandle: h, videoFiles: files, subDirs: dirs, ok: files > 0 || dirs > 0 });
        try {
          const cands = await collectForPlan(drive, h, p.kind);
          if (cands.length) { row.candidates = cands; row.videoFiles = cands.length; }
        } catch { /* 收集失败不影响 plan */ }
      }, p);
    } catch (e) {
      Object.assign(row, { ok: false, error: errText(e) });
    }
    plan.push(row);
    console.log(`[${row.kind}](${row.driver}) ${row.source} → ${row.ok
      ? `${row.videoFiles} 个视频 / ${row.subDirs} 个子目录`
      : (row.error ? `失败: ${row.error}` : '目录为空（0 视频 / 0 子目录，已跳过）')}`);
  }
  const kinds = [...new Set(plan.filter((r) => r.ok).map((r) => r.kind))];
  const total = plan.reduce((s, r) => s + (r.ok ? r.videoFiles : 0), 0);
  console.log(`\n合计候选 ${total} 个，将处理类别: ${kinds.join(', ') || '(无)'}`);
  console.log(`并发 ${CONCURRENCY}，dryRun=${DRY_RUN}，qps115=${cfg.net.qps115}`);

  // ===== 按 (driver, account) 分组：同账号的 kind 合并成一个 shard 串行跑，
  //       不同账号/驱动并行 —— 这样 115 同一账号永远只有 1 个进程在调，1 QPS 不被跨进程突破。
  const groups = new Map();
  for (const r of plan.filter((x) => x.ok)) {
    const driver = r.driver || '115';
    const acct = String(r.account || process.env.V115_ACCOUNT || process.env.SYNC_ACCOUNT || '').trim();
    if (driver === '115' && !acct) {
      throw new Error('115 路径缺少账号：scrape_config.paths[].account 为空（不做 default 兜底）');
    }
    // 只有 115 需要按账号串行限流；其它驱动（139/openlist）各自独立，按 driver 分即可
    const key = driver === '115' ? `115:${acct}` : `${driver}`;
    if (!groups.has(key)) groups.set(key, { driver, account: acct, kinds: [], pathIds: [], total: 0 });
    const g = groups.get(key);
    if (!g.kinds.includes(r.kind)) g.kinds.push(r.kind);
    if (r.id) g.pathIds.push(r.id);
    g.total += Number(r.videoFiles) || 0;
  }
  const shards = [...groups.entries()].map(([key, g]) => ({ key, ...g }));
  for (const sh of shards) console.log(`  shard ${sh.key}: kinds=${sh.kinds.join(',')} 路径=${sh.pathIds.length} 候选=${sh.total}`);

  fs.writeFileSync(path.join(ROOT, 'scrape-plan.json'), JSON.stringify({ plan, kinds, shards, total, at: Date.now() }, null, 2));
  writeOutput({
    kinds: JSON.stringify(kinds),
    shards: JSON.stringify(shards),
    skip: kinds.length && total > 0 ? 'false' : 'true',
  });
}

/**
 * 仅刮削：把 NFO / 海报写进视频所在的目录，不动文件本身。
 * NFO 用「视频主名.nfo」，这样 scan-offline 的 nfoMap 能按 basename 命中。
 */
async function scrapeInPlace(drive, parentId, itemId, itemName, xml, artwork) {
  const base0 = path.basename(String(itemName || ''), path.extname(String(itemName || '')));
  // 预演：只报将写哪些旁挂文件，不往网盘写任何东西
  if (DRY_RUN) {
    const art0 = artwork || {};
    const will = [`${base0}.nfo`];
    if (art0.poster) will.push(`${base0}-poster.jpg`);
    if (art0.fanart) will.push(`${base0}-fanart.jpg`);
    if (art0.logo) will.push('clearlogo.png');
    if (art0.stills && art0.stills.length) will.push(`extrafanart x${art0.stills.length}`);
    return { ok: true, dry: true, message: `预演（dry_run 不写网盘）：将写 ${will.join('/')}` };
  }
  const caps = drive.capabilities || {};
  if (!caps.upload) return { ok: false, message: `${drive.kind} 不支持上传，跳过写 NFO` };
  const base = base0;
  const wrote = [];
  if (xml) { try { await drive.upload(parentId, `${base}.nfo`, Buffer.from(xml, 'utf8')); wrote.push('nfo'); } catch (e) { /* ignore */ } }
  const art = artwork || {};
  if (art.poster) { try { await drive.upload(parentId, `${base}-poster.jpg`, art.poster); wrote.push('poster'); } catch (e) { /* ignore */ } }
  if (art.fanart) { try { await drive.upload(parentId, `${base}-fanart.jpg`, art.fanart); wrote.push('fanart'); } catch (e) { /* ignore */ } }
  if (art.logo) { try { await drive.upload(parentId, 'clearlogo.png', art.logo); wrote.push('logo'); } catch (e) { /* ignore */ } }
  if (art.stills && art.stills.length) {
    try {
      const efId = await ensureDir(drive, parentId, 'extrafanart');
      let i = 0;
      for (const b of art.stills) {
        i++;
        try { await drive.upload(efId, `fanart${i}.jpg`, b); } catch { /* ignore */ }
      }
      wrote.push(`stills x${i}`);
    } catch { /* ignore */ }
  }
  // 媒体信息 JSON：能拿直链且 runner 有 ffprobe 才做
  try {
    if (typeof drive.directUrl === 'function') {
      const mi = await import('./lib/mediainfo.mjs');
      if (await mi.hasFfprobe()) {
        const url = await drive.directUrl(itemId);
        const info = await mi.probeUrl(url);
        if (info) {
          await drive.upload(parentId, `${base}-mediainfo.json`, Buffer.from(mi.mediainfoJson(info), 'utf8'));
          wrote.push('mediainfo');
        }
      }
    }
  } catch { /* 探测失败不影响刮削 */ }
  return { ok: wrote.length > 0, message: wrote.length ? `就地写入 ${wrote.join('/')}` : '写入失败' };
}

/* ---------- 探测 ---------- */
async function probeAndBuild(drive, fileId, fileName, urlHint = '', pickCode = '', sizeHint = 0) {
  const mi = await import('./lib/mediainfo.mjs');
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
const IMAGE_CACHE = new Map();   // url → Buffer|null
async function fetchImage(url, { maxBytes = 12 * 1024 * 1024 } = {}) {
  if (!url) return null;
  if (IMAGE_CACHE.has(url)) return IMAGE_CACHE.get(url);
  let buf = null;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(25000) });
    if (r.ok) {
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length && b.length <= maxBytes) buf = b;
    }
  } catch { buf = null; }
  if (IMAGE_CACHE.size < 200) IMAGE_CACHE.set(url, buf);
  return buf;
}

/**
 * 下载一套图：poster / fanart / 剧照
 * 返回 { poster, fanart, stills: Buffer[] }
 */
const sized = (url, w) => String(url || '').replace(/\/t\/p\/original\//, `/t/p/w${w}/`);
/** 有限并发执行（默认 3）：图片下载/上传都是 IO 等待，串行太浪费 */
async function mapLimit(items, limit, fn) {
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
async function downloadArtwork(meta, { stillsMax = 0, maxStills = 20 } = {}) {
  const out = { poster: null, fanart: null, logo: null, stills: [] };
  const backs = (meta.backdrops && meta.backdrops.length
    ? meta.backdrops
    : (meta.images && meta.images.length ? meta.images.slice(1) : (meta.fanart ? [meta.fanart] : [])))
    .filter(Boolean);
  // poster 与 fanart 并行取（原来是串行，白白多等一次往返）
  const [posterBuf, fanartBuf] = await Promise.all([
    meta.poster ? fetchImage(sized(meta.poster, 780)) : null,
    backs.length ? fetchImage(sized(backs[0], 1280)) : null,
  ]);
  out.poster = posterBuf;
  out.fanart = fanartBuf;
  if (backs.length && !out.fanart) {
    // javbus/部分站点缩略图有防盗链（403），换下一个候选再试；都不行就退回海报，
    // 否则成品目录会缺 fanart.jpg（客户端详情页背景空白）
    for (const alt of backs.slice(1, 4)) {
      out.fanart = await fetchImage(sized(alt, 1280));
      if (out.fanart) break;
    }
    if (!out.fanart) {
      out.fanart = out.poster;
      console.log('     · fanart 取不到，退回海报（' + backs[0].slice(0, 50) + '）');
    }
  }
  const logoUrl = (meta.logos && meta.logos[0]) || "";
  if (logoUrl) {
    // TMDB logo 不是所有尺寸都支持；先试 w500，失败退回原图，仍失败要打日志（之前是静默的）
    out.logo = await fetchImage(sized(logoUrl, 500));
    if (!out.logo) out.logo = await fetchImage(logoUrl);
    if (!out.logo) console.log('     ! logo 下载失败: ' + logoUrl.slice(0, 70));
  } else {
    console.log('     · 无 logo 资源（TMDB images.logos 为空）');
  }
  const n = Math.max(0, Math.min(Number(stillsMax) || 0, maxStills));
  if (n > 0) {
    const pool = backs.slice(1).slice(0, n);
    const bufs = await mapLimit(pool, 3, (u) => fetchImage(sized(u, 780)));
    for (const b of bufs) if (b) out.stills.push(b);
  }
  return out;
}

/**
 * 收集候选并写进 plan artifact，scrape 阶段不再列目录（省 115/139 的 API 调用）。
 */
async function collectForPlan(drive, rootHandle, kind, cap = 300) {
  const { parseName } = await import('./lib/title.mjs');
  const out = [];
  async function walk(id, depth, dirName) {
    if (out.length >= cap || depth > 4) return;
    let list = [];
    try { list = await drive.listDir(id); } catch { return; }
    const dp = dirName ? parseName(dirName, { kind }) : null;
    for (const e of list) {
      if (out.length >= cap) return;
      if (e.isDir) {
        const pn = parseName(e.name, { kind });
        const isSeasonDir = /^(?:Season|S)\s*\d{1,2}\b/i.test(e.name);
        // 与 scrape 阶段一致：按最底层媒体文件判断；没年份/没视频就继续往下走
        let isItem = kind === 'movie' || kind === 'tv' ? !!(pn.title && pn.year) && !isSeasonDir : false;
        if (!isItem && !isSeasonDir && (kind === 'movie' || kind === 'tv') && e.handle) {
          try {
            const inner = await drive.listDir(e.handle);
            isItem = inner.some((x) => !x.isDir && SOURCE_VIDEO_EXT.has(path.extname(x.name).toLowerCase()));
          } catch { isItem = false; }
        }
        if (isItem) {
          out.push({ name: e.name, id: e.id, handle: e.handle, isDir: true, size: e.size || 0, parentId: id, title: pn.title, year: pn.year });
        } else if (e.handle) await walk(e.handle, depth + 1, e.name);
      } else if (SOURCE_VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
        const pn = parseName(e.name, { kind });
        let title = pn.title, year = pn.year;
        if (dp && dp.title && (dp.year || !pn.year)) { title = dp.title; year = dp.year || pn.year; }
        out.push({ name: e.name, id: e.id, isDir: false, size: e.size || 0, parentId: id, title, year, season: pn.season, episode: pn.episode });
      }
    }
  }
  await walk(rootHandle, 0, '');
  return out;
}

/* ---------- 直接生成 strm（省掉整库 strm 同步） ---------- */
const PLAY_ORIGIN = (process.env.PLAY_ORIGIN || 'https://re.icefire000.eu.org').replace(/\/+$/, '');

/** 按驱动拼播放地址（与 sync-115 / sync-139 保持一致） */
function buildPlayUrl(kind, { fileId, pickcode, relPath, account }) {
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
const SYNC_INDEX_CACHE = new Map();   // idxRel -> { tree, idx }
function sigFromUrl(url) {
  try {
    const u = new URL(url);
    return u.searchParams.get("pickcode") || u.searchParams.get("fileId") || "";
  } catch { return ""; }
}
async function recordSyncIndex(tree, driver, account, entries) {
  if (!entries.length) return;
  const idxRel = `${driver}/${account || "default"}/.sync-index.json`;
  const prefix = `${driver}/${account || "default"}/`;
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

async function writeStrmFile(pathCfg, driver, account, relPath, url, sidecars = {}, baseOverride = '', extraFiles = {}) {
  const safeDriver = driver === 'openlist' ? 'openlist' : driver;
  const tree = await mediaTree(pathCfg);
  // baseOverride：旁挂（nfo/poster/mediainfo）用条目基名；strm 文件名必须跟着**实际视频路径**走，
  // 否则多分片会写出一个 <条目基名>.strm（野文件），而 -cd1/-cd2 反而没有 strm
  const base = baseOverride || relPath.replace(/\.[a-z0-9]+$/i, '');
  const strmRel = relPath.replace(/\.[a-z0-9]+$/i, '');
  const rel = [safeDriver, reqAccount(driver, account), strmRel + '.strm'].filter(Boolean).join('/');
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
    treeWrites.push([[safeDriver, reqAccount(driver, account), relFile].filter(Boolean).join('/'), content, suffix]);
  }
  // 额外文件（外挂字幕等）：和旁挂同一个目录、同一次写入，不再单独再开一棵树
  for (const [name, buf] of Object.entries(extraFiles)) {
    if (!buf || !buf.length || !name) continue;
    treeWrites.push([[safeDriver, reqAccount(driver, account), baseDir + name].filter(Boolean).join('/'), buf, name]);
  }
  await mapLimit(treeWrites, 8, async ([relFile, content, label]) => {
    try { await tree.write(relFile, content); }
    catch (e) { console.log(`     ! ${label} 写入媒体树失败：${(e.message || '').slice(0, 60)}`); }
  });
  // 登记到 sync 增量清单（strm + 旁挂 + 额外文件共用同一个签名）
  try {
    const sig = sigFromUrl(url);
    const safeAcct = account || "default";
    const touched = [];
    touched.push([rel, sig]);
    for (const suffix of Object.keys(sidecars)) {
      const name = suffix.startsWith("=") ? baseDir + suffix.slice(1) : base + suffix;
      touched.push([[safeDriver, safeAcct, name].join('/'), sig]);
    }
    for (const name of Object.keys(extraFiles)) touched.push([[safeDriver, safeAcct, baseDir + name].join('/'), sig]);
    await recordSyncIndex(tree, safeDriver, safeAcct, touched);
  } catch { /* ignore */ }
  return `${tree.kind === 'onedrive' ? 'onedrive:' : ''}${tree.root}/${rel}`;
}

/** 写剧根的封面/背景/logo（与 QMS 同名：poster.jpg / fanart.jpg / clearlogo.png） */
async function writeShowArt(pathCfg, driver, account, showRel, art = {}, nfoXml = '') {
  const safeDriver = driver === 'openlist' ? 'openlist' : driver;
  const tree = await mediaTree(pathCfg);
  const dirRel = [safeDriver, reqAccount(driver, account), showRel].filter(Boolean).join('/');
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
const SRC_ROOT_IDS = new Map();
async function sourceRootId(drive, sourcePath) {
  if (SRC_ROOT_IDS.has(sourcePath)) return SRC_ROOT_IDS.get(sourcePath);
  let id = null;
  try { id = await drive.resolveDir(sourcePath); } catch { id = null; }
  SRC_ROOT_IDS.set(sourcePath, id);
  return id;
}


/* ---------- 整理阶段：过滤 / 模板 / 二级分类 / 移动 ---------- */
const MODE = (arg('mode', '') || 'all').toLowerCase();   // scrape | all | organize

/** 关键词过滤 + 体积/扩展名筛选 */
function passFilters(name, size, pathCfg) {
  const exts = String(pathCfg.exts || '').split(/[,，\s]+/).filter(Boolean).map((x) => x.toLowerCase());
  const ext = path.extname(String(name || '')).replace('.', '').toLowerCase();
  if (exts.length && exts.indexOf(ext) < 0) return { ok: false, why: `扩展名 ${ext} 不在白名单` };
  const minMb = Number(pathCfg.minSizeMb || 0);
  if (minMb > 0 && size && size < minMb * 1024 * 1024) return { ok: false, why: `体积 ${(size / 1048576).toFixed(0)}MB < ${minMb}MB` };
  const words = String(pathCfg.removeWords || '').split(/[,，]+/).map((w) => w.trim()).filter(Boolean);
  for (const w of words) if (w && String(name).includes(w)) return { ok: false, why: `命中删除关键词「${w}」` };
  return { ok: true };
}

/** 季 NFO（QMS：有独立季目录时文件名是 season.nfo） */

/**
 * 二级分类：配了分类规则就按「流派 ID + 语言/国家」匹配（QMS category_*.go 口径），
 * 没配规则时退回旧行为（影视取第一个类型，AV/欧美取第一个演员）。
 */
function secondaryDir(cfg, meta, kind) {
  if (!cfg || !cfg.secondaryCategory) return '';
  const clean = (v) => String(v || '').replace(/[\\/:*?"<>|]/g, '_').trim();
  const rules = parseCategoryRules(cfg.categoryRules);
  if (rules.length) return clean(pickCategory(rules, meta, kind));
  if (kind === 'movie' || kind === 'tv') return clean((meta.genres || meta.tags || [])[0] || '未分类');
  return clean((meta.actors || [])[0] || '未知演员');
}

/** 复用库里已有的元数据（QMS 用 scrape_items 复用，避免每集/每次重查 TMDB） */
function loadCachedMeta(driver, srcId) {
  if (CACHE_DAYS <= 0) return null;
  try {
    const rows = d1Query(`SELECT meta_json, updated_at FROM scrape_items WHERE driver='${q2(driver)}' AND src_id='${q2(srcId)}' LIMIT 1`);
    if (!rows.length) return null;
    const age = Date.now() / 1000 - Number(rows[0].updated_at || 0);
    if (age > CACHE_DAYS * 86400) return null;
    const meta = JSON.parse(rows[0].meta_json || '{}');
    return meta && meta.title ? meta : null;
  } catch { return null; }
}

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
function reqAccount(driver, account) {
  const a = String(account || '').trim();
  if (a) return a;
  if (String(driver || '') === 'repo') return '';
  throw new Error(`${driver || '未知驱动'} 账号为空：媒体树路径无法定位（不做 default 兜底）`);
}

function accountSegment(pathCfg, drive) {
  const a = String((pathCfg && pathCfg.account) || process.env.V115_ACCOUNT || process.env.SYNC_ACCOUNT || '').trim();
  if (a) return a;
  if (String(drive && drive.kind || '') === 'repo') return '';
  throw new Error(`${drive && drive.kind || '未知驱动'} 账号为空：媒体树路径无法定位（不做 default 兜底）`);
}

async function organizeOne(drive, pathCfg, item, meta, nfoXml, posterBuf, extraArt) {
  // 这两个容器要跨「旁挂上传」和「strm 写入」两个块使用，必须在函数作用域声明
  // （曾经在后面的块里声明，导致 mediainfo 阶段报 partMediainfo is not defined）
  const partMediainfo = {};
  const partRuntime = {};    // 每个分片的时长（秒），多分片字幕切分要用
  const subBuffers = {};
  const caps = drive.capabilities || {};
  const kind = item.kind;
  // 单条目内的目录列表缓存：同一目录只列一次；移动/改名/上传后失效（避免看到旧列表）
  const dirListCache = new Map();
  const listCached = async (dirId) => {
    const key = String(dirId);
    if (dirListCache.has(key)) return dirListCache.get(key);
    let list = [];
    try { list = await drive.listDir(dirId); } catch { return []; }
    if (list.length) dirListCache.set(key, list);   // 空结果不缓存（115 偶发返回空）
    return list;
  };
  const invalidateDir = (...ids) => { for (const id of ids) dirListCache.delete(String(id)); };
  const names = buildNames({ kind, meta, pathCfg, sourceName: item.name, isDir: item.isDir });
  const sub = secondaryDir(pathCfg, meta, kind);

  // 目标根：dest 配了就用它，否则原地（源目录）
  // VR 是**路径级**开关（QMS 的 models.AVPath.IsVR）：分目录就单独建一条 isVr 路径
  const destRootPath = pathCfg.dest || pathCfg.source;

  // 预演用的「计划路径」：只按模板拼（不碰网盘，纯只读）
  const plannedParts = [];
  if (sub) plannedParts.push(sub);
  if (kind === 'tv') plannedParts.push(names.folderName, names.seasonDir);
  else plannedParts.push(names.folderName);
  const plannedDest = plannedParts.join('/');

  // 预演：只报计划，不建目录、不移动、不改名、不上传（dry_run 必须是纯只读）
  if (DRY_RUN) {
    const srcExt = item.isDir ? path.extname(String(meta.sourceVideoName || '')) : path.extname(String(item.name || ''));
    console.log(`     → 预演（dry_run 不动网盘）：${plannedDest}/${names.fileBase}${srcExt || ''}`);
    return { ok: true, dry: true, destPath: plannedDest, message: '预演（dry_run）未改动网盘' };
  }

  // 实际目录名（可能复用了旧库的 `龙族` / `Season 01`）：strm 路径必须用实际名，不能用模板名
  const destParts = [];
  if (sub) destParts.push(sub);

  // 目标根：逐级「查-建」，不要依赖 resolveDir 一次成功（之前它失败后回退逻辑把目录建到了错误位置）
  let rootId = null;
  try { rootId = await drive.resolveDir(destRootPath); } catch { rootId = null; }
  if (!rootId) {
    const parts = String(destRootPath || '').split('/').filter(Boolean);
    rootId = await drive.resolveDir('/');
    for (const part of parts) {
      const list = await drive.listDir(rootId).catch(() => []);
      const hit = list.find((x) => x.isDir && x.name === part);
      rootId = hit ? (hit.handle || hit.id) : await drive.mkdir(rootId, part);
    }
    console.log(`     · 目标根不存在，已创建：${destRootPath}`);
  }
  if (sub) rootId = await ensureDir(drive, rootId, sub);

  // 剧集用「剧名 (年份)/Season N/」结构，并在剧根写 tvshow.nfo 与图。
  // 目录用「语义复用」：旧库的 `龙族` / `Season 01` 会被认出来直接沿用，不再新建变体目录
  let finalId;
  let showRootId = null;
  if (kind === 'tv') {
    const show = await ensureDirSmart(drive, rootId, names.folderName, { kind: 'tv', meta });
    if (show.reused) console.log(`     · 复用已有剧目录：${show.name}（模板名 ${names.folderName}）`);
    showRootId = show.id;
    const season = await ensureDirSmart(drive, showRootId, names.seasonDir, { kind: 'season', season: names.seasonNumber });
    if (season.reused) console.log(`     · 复用已有季目录：${season.name}（模板名 ${names.seasonDir}）`);
    finalId = season.id;
    destParts.push(show.name, season.name);
  } else {
    // 多级目录模板（如 {resolution}/{actors}/{code}）：逐级创建/复用
    const segs = Array.isArray(names.folderSegs) && names.folderSegs.length ? names.folderSegs : [names.folderName];
    let cur = rootId;
    for (const seg of segs) {
      const dir = await ensureDirSmart(drive, cur, seg, { kind, meta });
      if (dir.reused) console.log(`     · 复用已有目录：${dir.name}（模板名 ${seg}）`);
      cur = dir.id;
      destParts.push(dir.name);
    }
    finalId = cur;
  }

  // 移动：只搬媒体文件（QMS 也是搬文件，源文件夹腾空后由清理开关删除）
  if (!caps.move) {
    return { ok: false, destPath: plannedDest, message: `${drive.kind} 不支持移动` };
  }
  // 多段文件（QMS 分组）：item.files=[{id,fid,name}] 一次全部移动
  const groupedFiles = Array.isArray(item.files) && item.files.length ? item.files : null;
  let moveIds = groupedFiles ? groupedFiles.map((f) => f.id || f.fid) : [item.id];
  let firstVideoName = groupedFiles ? groupedFiles[0].name : (item.name || '');
  let firstVideoParentId = item.parentId || null;
  let firstVideoPickcode = (groupedFiles && groupedFiles[0] && groupedFiles[0].pickcode) || item.pickcode || '';
  // 多分片清单：散落视频用 item.files，目录候选里发现的多个视频在下面补上
  let multiPartFiles = (groupedFiles && groupedFiles.length > 1) ? groupedFiles : null;
  if (item.isDir && item.handle) {
    // 源目录可能是嵌套的（剧名/Season 1/xxx.mkv），递归找视频，最多 3 层
    const vids = [];
    const seen = [];
    const filtered = [];
    const findVideos = async (handle, depth) => {
      if (depth > 3 || vids.length > 20) return;
      let subs = [];
      try { subs = await drive.listDir(handle); } catch { return; }
      if (depth === 1) seen.push(...subs.slice(0, 8).map((x) => `${x.name}${x.isDir ? '/' : ''}`));
      for (const x of subs) {
        if (!x.isDir) {
          if (!SOURCE_VIDEO_EXT.has(path.extname(x.name).toLowerCase())) continue;
          // 片目录里的视频同样过体积/扩展名/关键词过滤
          const pass = passFilters(x.name, x.size, pathCfg);
          if (!pass.ok) { filtered.push(`${x.name}（${pass.why}）`); continue; }
          vids.push({ ...x, parentId: handle });
          continue;
        }
        if (x.handle) await findVideos(x.handle, depth + 1);
      }
    };
    await findVideos(item.handle, 1);
    if (!vids.length) {
      // 排查用：把源目录里实际看到的东西打出来（以前这里只有一句「没有视频文件」）
      const inside = seen.length ? seen.join('、') : '（列目录为空或失败）';
      const why = filtered.length ? `；被过滤掉 ${filtered.length} 个：${filtered.slice(0, 3).join('、')}` : '';
      return { ok: false, destPath: plannedDest, message: `文件夹里没有可用视频文件；源目录内容：${inside}${why}` };
    }
    moveIds = vids.map((x) => x.id);
    firstVideoName = vids[0].name;
    firstVideoParentId = vids[0].parentId || null;
    firstVideoPickcode = vids[0].pickcode || '';
    // 必须带 pickcode：per-part 探测要用它换直链（115 的 downurl 只认 pickcode，
    // 传 cid 会拿不到或拿到错的文件 → cd1/cd2 的 mediainfo 变成同一份）
    if (vids.length > 1) multiPartFiles = vids.map((x) => ({
      id: x.id, name: x.name, pickcode: x.pickcode || '', size: Number(x.size) || 0,
    }));
    meta.sourceVideoName = firstVideoName;
  }
  // mediainfo：必须探测真实的视频文件（列表候选可能是文件夹）
  if (!extraArt) extraArt = {};
  if (!extraArt.mediainfo && caps.upload) {
    try {
      if (typeof drive.directUrl !== 'function') {
        console.log('     ! 驱动没有 directUrl，跳过 mediainfo');
      } else {
                const pr = await probeAndBuild(drive, moveIds[0], firstVideoName, '', firstVideoPickcode);
        if (pr) {
          extraArt.mediainfo = (await import('./lib/mediainfo.mjs')).mediainfoJson(pr);
          if (pr.oshash && !meta.oshash) { meta.oshash = pr.oshash; console.log(`     · oshash：${pr.oshash}`); }
        } else console.log('     ! mediainfo 未生成');
      }
    } catch (e) { console.log(`     ! mediainfo 异常：${e.message}`); }
  }

  // 目标已存在同名文件 → 跳过移动/改名，复用已有文件（QMS rename_115.go:47-82 同款，
  // 不加 (2)/(3) 后缀：多余的同名文件 Emby 会识别成重复集）
  const plannedName = names.fileBase + (path.extname(firstVideoName) || '');
  let reused = false;
  if (caps.list) {
    try {
      const exists = (await listCached(finalId)).find((x) => !x.isDir && x.name.toLowerCase() === plannedName.toLowerCase());
      if (exists) {
        reused = true;
        console.log(`     · 目标已存在 ${plannedName}，跳过移动/改名（复用已有文件）`);
      }
    } catch { /* 列目录失败就按常规流程走 */ }
  }

  // 整理方式：move（默认）或 copy
  const method = String(pathCfg.organizeMethod || 'move').toLowerCase();
  if (reused) {
    // QMS processCode L455-462：目标视频已存在 → 整条跳过，**元数据也不上传**
    if (kind === 'av' || kind === 'west') {
      console.log('     · 目标视频已存在，整条跳过（不上传元数据）');
      return { ok: true, duplicate: true, finalId, destPath: plannedDest, message: '目标视频已存在，整条跳过' };
    }
    // 影视剧保留旧行为：不动源文件，只补元数据
  } else if (method === 'copy' && caps.copy) {
    const paths = moveIds;
    if (drive.kind === 'openlist') {
      const set = [];
      for (const id of paths) set.push(String(id));
      await drive.copy(set, finalId);
    } else {
      await drive.copy(paths, finalId);
    }
  } else {
    await drive.move(moveIds, finalId);
  }
  invalidateDir(finalId);
  // 视频改名：电影 = 片名 (年份)；剧集 = 剧名 - S01E02 - 第 2 集（QMS 默认模板口径）
  const ext = path.extname(firstVideoName) || '';
  const wantBase = (kind === 'av' || kind === 'west')
    ? `${names.fileBase}${names.nameSuffix || ''}` : names.fileBase;
  // 多段视频：统一按顺序编号 -cd1..-cdN（用户口径：cd1/cd2 必须成对出现）。
  // QMS 只从原文件名提取碟号（scanner.go:659-677），源里若有一段没带标记就会漏号，
  // 所以这里按「排序后的顺序」强制编号，保证多分片命名一致。
  let partOrder = null;
  if (multiPartFiles && multiPartFiles.length > 1) {
    partOrder = multiPartFiles.map((f, i) => ({ i, name: String(f.name || '') }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  }
  if (partOrder && caps.rename) {
    for (let k = 0; k < partOrder.length; k++) {
      const idx = partOrder[k].i;
      try {
        const partName = `${wantBase || names.fileBase}-cd${k + 1}${ext}`;
        if (String(multiPartFiles[idx].name || '').toLowerCase() !== partName.toLowerCase()) {
          await drive.rename(moveIds[idx], partName);
        }
      } catch { /* 单段失败不影响其它 */ }
    }
  }
  let wantName = wantBase ? `${wantBase}${ext}` : '';
  if (partOrder) wantName = '';   // 多分片已按 cd1..cdN 统一改名，不再给首段用主名
  if (!reused && wantName && wantName !== firstVideoName && caps.rename) {
    // 重名：跳过改名（QMS 同款，不加 (2)/(3) 后缀）
    try {
      const existing = new Set((await listCached(finalId)).map((x) => x.name.toLowerCase()));
      if (existing.has(wantName.toLowerCase())) {
        console.log(`     · 目标已存在 ${wantName}，跳过改名`);
      } else {
        await drive.rename(moveIds[0], wantName);
        invalidateDir(finalId);
        console.log(`     → 视频改名：${firstVideoName} → ${wantName}`);
      }
    } catch (e) { console.log(`     ! 视频改名失败：${e.message}`); }
  }

  // 外挂字幕跟着走（QMS rename_115.go:84-120）：不管有没有改名，只要视频搬了就跟着搬
  if (!reused) {
    const subs = await moveSubtitles(drive, caps, firstVideoName, firstVideoParentId, finalId, wantBase || names.fileBase);
    invalidateDir(finalId);
    if (subs.length) console.log(`     → 旁挂随片：${subs.join('、')}`);
  }

  // 上传元数据（能上传的驱动）。命名与 QMS 产物一致：
  //   电影  <片名 (年份)>.nfo/-poster/-fanart/-mediainfo + clearlogo.png
  //   剧根  tvshow.nfo + poster.jpg/fanart.jpg/clearlogo.png + seasonNN-poster.jpg
  //   季目录 season.nfo；每集 <集基名>.nfo/.jpg/-mediainfo.json
  let uploaded = [];
  // 「已存在即跳过」：剧根/季级/集级旁挂文件写过就不再重写（139 同名上传会失败，之前是静默吞掉）。
  // 每个目录只列一次，结果缓存在本次运行内；--force 也不重写（否则要靠删文件，风险大）。
  const knownDirs = new Map();
  // 目录清单缓存：name(小写) → { sha1, size }，用于「内容相同就跳过上传」
  const knownNames = async (dirId) => {
    const key = String(dirId);
    if (!knownDirs.has(key)) {
      let list = [];
      try { list = await drive.listDir(dirId); } catch { /* 列失败就当空 */ }
      const m = new Map();
      for (const x of list) m.set(x.name.toLowerCase(), { sha1: String(x.sha1 || '').toUpperCase(), size: Number(x.size) || 0 });
      knownDirs.set(key, m);
    }
    return knownDirs.get(key);
  };
  const bufSha1 = (buf) => (buf ? crypto.createHash('sha1').update(buf).digest('hex').toUpperCase() : '');
  // 上传到网盘失败的文件：稍后直接写进媒体树（Emby 读树；115 上传被限时也不能丢元数据）
  const uploadFailures = [];
  const putIfMissing = async (dirId, name, buf, label, { overwrite = false } = {}) => {
    if (!dirId || !buf) return false;
    const set = await knownNames(dirId);
    const exist = set.get(name.toLowerCase());
    // 同内容（sha1 一致）→ 不管 overwrite 都跳过：
    // 省掉「删旧图 + init + PUT + complete」（AV 每部 4 张图，重刮时是纯浪费）
    const mySha1 = bufSha1(buf);
    if (exist && exist.sha1 && mySha1 && exist.sha1 === mySha1) {
      console.log(`     · 内容相同，跳过：${name}`);
      return false;
    }
    // QMS 是直接覆盖的（它只对视频做 exists 判断）；我们之前一律跳过，
    // 导致旧算法生成的 poster/fanart 永远留着（比如旧的 551x750 糊图）。
    if (!overwrite && exist) { console.log(`     · 已存在，跳过：${name}`); return false; }
    if (overwrite && exist) {
      // 115 不做同名覆盖，直接上传会变成两个同名文件（旧图还在，Emby 可能挑到它）
      // → 先把同名文件删掉再上传
      try {
        const list = await drive.listDir(dirId);
        const olds = list.filter((x) => !x.isDir && x.name.toLowerCase() === name.toLowerCase() && x.id);
        if (olds.length) {
          await drive.remove(olds.map((x) => ({ id: x.id, parentCid: String(dirId) })));
          invalidateDir(dirId);
          console.log(`     · 覆盖前删除旧 ${name} ×${olds.length}`);
        }
      } catch (e) { console.log(`     ! 删除旧 ${name} 失败：${(e.message || '').slice(0, 50)}`); }
    }
    // 115 上传走 OSS STS：签名/临时凭证有效期短，偶发「Access denied by bucket policy」。
    // 重试时 drive.upload 内部会重新 uploadInit + uploadToken 拿新签名，通常第二次就成功。
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await drive.upload(dirId, name, buf);
        set.set(name.toLowerCase(), { sha1: mySha1, size: buf.length });
        invalidateDir(dirId);
        uploaded.push(label || name);
        return true;
      } catch (e) {
        lastErr = e;
        const msg = String(e.message || e);
        // 权限/策略类拒绝是永久性的（重试必然再失败），直接放弃，避免无谓重试与 socket 堆积
        if (/Access ?Denied|bucket policy|0003-00000205/i.test(msg)) break;
        if (attempt < 3) {
          console.log(`     ! 上传 ${name} 失败（${msg.slice(0, 50)}），${attempt}/3 重试…`);
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    }
    console.log(`     ! 上传失败 ${name}：${String(lastErr && lastErr.message || lastErr).slice(0, 80)}`);
    if (buf) uploadFailures.push({ name, buf });
    return false;
  };

  if (caps.upload) {
    const art = extraArt || {};
    const sn = names.seasonNumber;
    if (kind === 'tv' && showRootId) {
      // 剧根：清单统一由 showAssetEntries 给出（同一部剧永远不该被覆盖）
      for (const [name, buf] of showAssetEntries({ ...art, seasonNumber: sn }, nfoXml)) {
        if (name === 'season.nfo') continue; // 季 NFO 属于季目录，单独写
        await putIfMissing(showRootId, name, buf);
      }
      if (finalId) {
        await putIfMissing(finalId, 'season.nfo', Buffer.from(buildSeasonNfo(meta, sn, (extraArt && extraArt.seasonInfo) || {}), 'utf8'));
      }
      // 集级：新集才写；同名集已存在就跳过（旧集不动）
      if (finalId) {
        const epi = episodeCompanions(names.fileBase);
        await putIfMissing(finalId, epi.nfo, art.episodeNfo ? Buffer.from(art.episodeNfo, 'utf8') : null);
        await putIfMissing(finalId, epi.still, art.episodeStill);
        await putIfMissing(finalId, epi.mediainfo, art.episodeMediainfo ? Buffer.from(art.episodeMediainfo, 'utf8') : null);
      }
    } else if (finalId) {
      // 电影：全部以「片名 (年份)」为基名
      const isAvKind = kind === 'av' || kind === 'west';
      const baseName = isAvKind ? `${names.fileBase}${names.nameSuffix || ''}` : names.fileBase;
      await putIfMissing(finalId, `${baseName}.nfo`, nfoXml ? Buffer.from(nfoXml, 'utf8') : null, '', isAvKind ? { overwrite: true } : undefined);
      // AV/欧美按 QMS 用固定图片名；影视保留 <片名>-poster.jpg
      // AV 的 poster/fanart/thumb 覆盖写（QMS 同款），避免旧图残留
      const artOpt = isAvKind ? { overwrite: true } : undefined;
      await putIfMissing(finalId, isAvKind ? 'poster.jpg' : `${names.fileBase}-poster.jpg`, art.poster, '', artOpt);
      await putIfMissing(finalId, isAvKind ? 'fanart.jpg' : `${names.fileBase}-fanart.jpg`, art.fanart, '', artOpt);
      // thumb 与 fanart 是同一份字节（classifyImages / QMS 都是 thumbData=fanartData），
      // 上传两次等于同样的内容走两遍 OSS。内容相同时只传 fanart，thumb 交给客户端从 fanart 兜底 —— 省一次上传。
      if (isAvKind && art.thumb) {
        const same = art.fanart && bufSha1(art.thumb) === bufSha1(art.fanart);
        if (same) console.log('     · thumb 与 fanart 内容相同，跳过上传（省一次）');
        else await putIfMissing(finalId, 'thumb.jpg', art.thumb, '', artOpt);
      }
      await putIfMissing(finalId, 'clearlogo.png', art.logo);
      // 多分片：Emby 把 cd1/cd2 当作同一个 Item 的多个 MediaSource，
      // 每个分片都要有**自己那份** <分片名>-mediainfo.json。
      // ⚠️ 每片都必须自己探测：早期探测取的是列表首个文件（顺序不定），
      //    沿用它会串片（实测 VR 4 片里 cd1 拿到了 cd4 的 mediainfo）。
      if (partOrder && partOrder.length > 1) {
        const partBaseDefs = partOrder.map((_, k) => `${wantBase || names.fileBase}-cd${k + 1}`);
        const parts = partBaseDefs.map((base, k) => ({ base, k }));
        await mapLimit(parts, 2, async ({ base, k }) => {
          const idx = partOrder[k].i;
          const src = multiPartFiles[idx] || {};
          try {
            const pr = await probeAndBuild(drive, src.id || src.fid, base + ext, '', src.pickcode || '', Number(src.size) || 0);
            if (pr && pr.info) {
              const buf = Buffer.from((await import('./lib/mediainfo.mjs')).mediainfoJson(pr), 'utf8');
              await putIfMissing(finalId, `${base}-mediainfo.json`, buf);
              // 键名必须是 <分片基名>-mediainfo.json：extraFiles 直接用 name 当文件名，
              // 少写后缀会在媒体树里生成一堆没有扩展名的怪文件（3DSVR-1572-8K-cd1 之类）
              partMediainfo[`${base}-mediainfo.json`] = buf;
              try {
                const ms = (Array.isArray(pr.info) ? pr.info[0] : pr.info)?.MediaSourceInfo || {};
                const ticks = Number(ms.RunTimeTicks) || 0;
                if (ticks > 0) partRuntime[base] = ticks / 10_000_000;   // 秒
              } catch { /* 没有时长就不切分 */ }
              if (pr.oshash && !meta.oshash) meta.oshash = pr.oshash;
            } else {
              console.log(`     ! ${base} 的 mediainfo 未生成（不写占位文件）`);
            }
          } catch (e) { console.log(`     ! ${base} 的 mediainfo 失败：${(e.message || '').slice(0, 60)}`); }
        });
      } else {
        await putIfMissing(finalId, `${names.fileBase}-mediainfo.json`, art.mediainfo ? Buffer.from(art.mediainfo, 'utf8') : null);
      }
      // 剧照：写 extrafanart/fanart1.jpg…（QMS 同名，Emby 会当 backdrop/stills 展示）
      if (art.stills && art.stills.length && caps.upload) {
        try {
          let efId = null;
          const kids = await drive.listDir(finalId).catch(() => []);
          const hit = kids.find((x) => x.isDir && x.name.toLowerCase() === 'extrafanart');
          efId = hit ? (hit.handle || hit.id) : await drive.mkdir(finalId, 'extrafanart');
          let n = 0;
          const have = new Set((await drive.listDir(efId).catch(() => [])).map((x) => x.name.toLowerCase()));
          for (const buf of art.stills) {
            n += 1;
            const name = `fanart${n}.jpg`;
            if (have.has(name)) continue;
            await drive.upload(efId, name, buf);
          }
          if (n) invalidateDir(finalId, efId);
        } catch { /* 剧照失败不影响主流程 */ }
      }
      // 预告片只写进 NFO 的 <trailer>，不再单独建 trailers/ 目录（用户口径）
    }
  }
  // 同步生成 strm（勾选后才做）：把播放地址直接写进仓库，省掉整库 strm 同步
  let strmNote = '';
  if (pathCfg.generateStrm !== false) {
    try {
      const after = await listCached(finalId);
      // 多分片时 wantName 已被清空（777 行），而 firstVideoName 在改名为 cd1..cdN 后也不存在了，
      // 所以要按「目标分片名」再找一次，否则 moved 为空 → 整个 strm/旁挂块被跳过（VR 那条就是这样）
      const firstPartName = partOrder && partOrder.length > 1 ? `${wantBase || names.fileBase}-cd1${ext}` : '';
      const moved = after.find((x) => !x.isDir && (
        x.name === wantName
        || x.name === firstVideoName
        || (firstPartName && x.name.toLowerCase() === firstPartName.toLowerCase())
      ));
      if (!moved) console.log(`     ! strm 跳过：目标目录找不到首片（wantName=${wantName || '(空)'} first=${firstVideoName} firstPart=${firstPartName || '-'}）`);
      if (moved) {
        // strm 路径必须和网盘里的真实目录一致：目标根路径 + 子目录 + 文件名
        const destRoot = String(pathCfg.dest || pathCfg.source || '').replace(/^\/+/, '').replace(/\/+$/, '');
        const rel = [destRoot, ...destParts, moved.name].filter(Boolean).join('/').replace(/^\/+/, '');
        const url = buildPlayUrl(drive.kind, { fileId: moved.id, pickcode: moved.pickcode, relPath: rel, account: pathCfg.account || '' });
        // 与网盘同名同规则写旁挂文件，扫描器靠它们出元数据/封面/流信息
        const artBuf = extraArt || {};
        const sn = names.seasonNumber;
        // 多分片时不写条目级 mediainfo：每片都有 <基名>-cdN-mediainfo.json，
        // 再多一份 <基名>-mediainfo.json 只会让人误以为「多了一个 json」
        const sidecars = {
          // 剧集：集目录里的 .nfo 必须是 episodedetails（之前把 tvshow 的 xml 写成了集 nfo）
          '.nfo': kind === 'tv'
            ? (artBuf.episodeNfo ? Buffer.from(artBuf.episodeNfo, 'utf8') : null)
            : (nfoXml ? Buffer.from(nfoXml, 'utf8') : null),
          // 电影封面类也要写进媒体树（以前只传到源盘，媒体根里没有图 → 扫描出来 poster 为空）
          ...(kind === 'tv' ? {} : (kind === 'av' || kind === 'west' ? {
            '=poster.jpg': artBuf.poster || null,
            '=fanart.jpg': artBuf.fanart || null,
            '=thumb.jpg': artBuf.thumb || null,
          } : {
            '-poster.jpg': artBuf.poster || null,
            '-fanart.jpg': artBuf.fanart || null,
          })),
          // 电影用 mediainfo，剧集单集用 episodeMediainfo（之前只接了前者，剧集一直没写）
          // 多分片不写条目级这份：每片都有自己的 <基名>-cdN-mediainfo.json
          '-mediainfo.json': (partOrder && partOrder.length > 1) ? null
            : ((artBuf.mediainfo || artBuf.episodeMediainfo)
              ? Buffer.from(artBuf.mediainfo || artBuf.episodeMediainfo, 'utf8') : null),
          // QMS 集目录只放 strm/nfo/mediainfo/集截图，封面类只在剧根写一次
          '.jpg': artBuf.episodeStill || null,
        };
        // 实际落盘基名：多分片会被改名成 <基名>-cdN，基名带分辨率/无码后缀（如 SSNI-658-4K）
        const realBase = wantBase || names.fileBase;
        const itemBase = [destRoot, ...destParts, realBase].filter(Boolean).join('/').replace(/^\/+/, '');
        // 刮削时下载的外挂字幕：上传到成品目录 + 写进媒体树（与 strm 同名，Emby 才认）
        // 多分片挂到首片（字幕时间轴只对第一段有效）
        let subNote = '';

        if (meta.subtitle && meta.subtitle.buf && meta.subtitle.buf.length) {
          const subBase = partOrder && partOrder.length > 1 ? `${realBase}-cd1` : realBase;
          const subExt = String(meta.subtitle.ext || 'srt').toLowerCase();
          const subName = `${subBase}.zh.${subExt}`;
          const hasLocalSub = after.some((x) => !x.isDir
            && SUB_EXT.has(path.extname(x.name).toLowerCase())
            && x.name.toLowerCase().startsWith(realBase.toLowerCase()));
          // 多分片：按各片时长把整片字幕切开并平移时间轴（每片一份，各自从 0 开始）
          const multiPart = Boolean(partOrder && partOrder.length > 1);
          const subNames = [];
          if (multiPart) {
            const basenames = partOrder.map((_, k) => `${realBase}-cd${k + 1}`);
            const durs = basenames.map((b) => Number(partRuntime[b]) || 0);
            if (durs.length === basenames.length && durs.every((d) => d > 0)) {
              try {
                const { splitSrt } = await import('./lib/subsrt.mjs');
                const pieces = splitSrt(meta.subtitle.buf.toString('utf8'), durs);
                pieces.forEach((txt, k) => {
                  if (!txt || !txt.trim()) return;
                  const name = `${basenames[k]}.zh.${subExt}`;
                  subBuffers[name] = Buffer.from(txt, 'utf8');
                  subNames.push(name);
                });
                if (subNames.length) console.log(`     · 外挂字幕按分片切分：${subNames.length} 片（时长 ${durs.map((d) => Math.round(d) + 's').join(' / ')}）`);
              } catch (e) {
                console.log('     ! 字幕切分失败，退回只挂首片：' + (e.message || '').slice(0, 50));
              }
            } else {
              console.log('     · 缺分片时长，字幕只挂首片');
            }
          }
          if (!subNames.length) {
            // 单片，或多分片但拿不到时长 → 只挂首片（时间轴对整片，对首片是正确的）
            subBuffers[subName] = meta.subtitle.buf;
            subNames.push(subName);
          }
          if (hasLocalSub) {
            // 成品目录已有字幕：不再上传（也不回读网盘）。媒体树只写**本次刮削下载到**的字幕，
            // 保持「树里的东西都是刮削产物」这一条口径。
            console.log('     · 外挂字幕：成品目录已有字幕文件，跳过上传');
            subNote = ` + 字幕(${subNames.join('、')}，媒体树)`;
          } else {
            for (const n of subNames) await putIfMissing(finalId, n, subBuffers[n]);
            subNote = ` + 字幕(${subNames.join('、')})`;
          }
        }
        const strmRels = [];
        if (partOrder && partOrder.length > 1) {
          // 多分片：网盘里是 <基名>-cd1/-cd2…，strm 也一片一个（Emby 靠这个识别多 MediaSource）
          // 并发写（3）：远端媒体树每次写 2~3 秒，串行 4 片就是 10 秒起
          const wrote = await mapLimit(partOrder.map((_, k) => k), 8, async (k) => {
            const pn = `${realBase}-cd${k + 1}${ext}`;
            const f = after.find((x) => !x.isDir && x.name.toLowerCase() === pn.toLowerCase());
            if (!f) {
              console.log(`     ! strm 跳过 cd${k + 1}：目标目录里找不到 ${pn}（现有：${after.filter((x) => !x.isDir).map((x) => x.name).slice(0, 6).join(', ')}）`);
              return '';
            }
            const r = [destRoot, ...destParts, f.name].filter(Boolean).join('/').replace(/^\/+/, '');
            const u = buildPlayUrl(drive.kind, { fileId: f.id, pickcode: f.pickcode, relPath: r, account: pathCfg.account || '' });
            try {
              return await writeStrmFile(pathCfg, drive.kind, pathCfg.account || '', r, u, k === 0 ? sidecars : {}, itemBase, k === 0 ? { ...subBuffers, ...partMediainfo } : {});
            } catch (e) {
              console.log(`     ! strm 写入失败 cd${k + 1}：${(e.message || '').slice(0, 120)}`);
              return '';
            }
          });
          for (const r of wrote) if (r) strmRels.push(r);
        } else {
          strmRels.push(await writeStrmFile(pathCfg, drive.kind, pathCfg.account || '', rel, url, sidecars, itemBase, { ...subBuffers, ...partMediainfo }));
        }
        strmNote = ' + strm(' + strmRels.filter(Boolean).join(', ') + ')';
        if (subNote) strmNote += subNote;
        // 电影 clearlogo：Emby 认目录级 clearlogo.png（不能拼在片名后面）
        if (kind !== 'tv' && artBuf.logo) {
          try {
            const tree = await mediaTree(pathCfg);
            const dirRel = [drive.kind, accountSegment(pathCfg, drive), destRoot, ...destParts].filter(Boolean).join('/');
            await tree.write(`${dirRel}/clearlogo.png`, artBuf.logo);
          } catch { /* ignore */ }
        }
        // AV/欧美：oshash 旁挂与剧照也要进媒体树（扫描器/客户端直接用）
        if (kind !== 'tv') {
          try {
            const tree = await mediaTree(pathCfg);
            const dirRel = [drive.kind, accountSegment(pathCfg, drive), destRoot, ...destParts].filter(Boolean).join('/');
            if (meta.oshash) {
              await tree.write(`${dirRel}/oshash-${meta.oshash}.txt`, String(meta.oshash));
              // 清掉旧的 oshash 旁挂（来源站修正后哈希会变，旧文件名会一直残留，
              // 目录里出现两个 oshash-*.txt，扫描器会读到过期值）
              try {
                for (const e of await tree.list(dirRel)) {
                  if (e.dir) continue;
                  const mm = e.name.match(/^oshash-([0-9a-f]+)\.txt$/i);
                  if (mm && mm[1].toLowerCase() !== String(meta.oshash).toLowerCase()) {
                    await tree.remove(`${dirRel}/${e.name}`);
                  }
                }
              } catch { /* 清理失败不影响主流程 */ }
            }
            // 网盘上传失败的（nfo/poster/fanart/mediainfo/字幕…）直接写进媒体树：
            // Emby 读的是媒体树，115 上传被限时也不能让元数据/图缺失。
            // 内容与网盘版本完全一致，115 恢复后两边不会冲突。
            if (uploadFailures.length) {
              let ok = 0;
              for (const f of uploadFailures) {
                try { await tree.write(`${dirRel}/${f.name}`, f.buf); ok += 1; } catch { /* 单个失败继续 */ }
              }
              if (ok) console.log(`     · 网盘上传失败 ${uploadFailures.length} 个，已直写媒体树 ${ok} 个`);
            }
            // 剧照命名必须和网盘一致（网盘是 extrafanart/fanartN.jpg）：
            // 之前写 `${n}.jpg`，与源不同名 → 同步按「源里没有的就是多余」把它删掉，白写一遍。
            // 另外只有网盘真的上传了剧照（caps.upload）才写树，否则同样会成为孤儿。
            if (caps.upload && artBuf.stills && artBuf.stills.length) {
              let i = 0;
              await mapLimit(artBuf.stills, 8, async (b) => { i += 1; const n = i; await tree.write(`${dirRel}/extrafanart/fanart${n}.jpg`, b); });
            }
          } catch { /* ignore */ }
        }
        // 剧集：海报/背景/logo 属于剧根，不能放在集目录里
        if (kind === 'tv' && destParts.length >= 2) {
          try {
            const showRel = [destRoot, destParts[0]].filter(Boolean).join('/');
            await writeShowArt(pathCfg, drive.kind, pathCfg.account || '', showRel, { ...artBuf, seasonPoster: artBuf.seasonPoster, seasonNumber: meta.season, seasonNfo: artBuf.seasonNfo }, nfoXml);
          } catch { /* ignore */ }
        }
      }
    } catch (e) { strmNote = ' + strm 失败: ' + e.message; }
  }
  const parts = [];
  if (uploaded.length) parts.push(`已上传 ${uploaded.join('/')}`);
  if (strmNote) parts.push(strmNote.replace(/^ \+ /, ''));
  return { ok: true, destPath: destParts.join('/'), message: parts.join(' + '), srcDirId: firstVideoParentId || null, srcTopId: item.topId || (item.isDir ? item.id : item.parentId) || null, finalId };
}

/**
 * 旁挂文件跟着视频走（对齐 QMS rename_115.go:84-120 的整目录搬迁语义）：
 *   1) 外挂字幕：以视频基名开头 + 字幕扩展名 → 改名成新基名
 *   2) NFO：以视频基名开头 + .nfo → 改名成 <新基名>.nfo
 *   3) oshash-<hex>.txt：内容哈希命名，名字不变，原样搬走
 * 这样源目录不会留下「视频搬走了、旁挂还在」的残渣。
 * 返回搬走的文件名（用于日志）。
 */
async function moveSubtitles(drive, caps, videoName, parentId, finalId, newBase) {
  if (!finalId || !parentId || !caps.move) return [];
  const videoBase = videoName.replace(/\.[A-Za-z0-9]{2,5}$/, '');
  const base = videoBase.toLowerCase();
  let list = [];
  try { list = await drive.listDir(parentId); } catch { return []; }
  // 目标目录已有的名字：避免把源目录里的旧图覆盖到成品上（成品图是我们刚生成的）
  const destNames = new Set();
  try { for (const y of await drive.listDir(finalId)) destNames.add(y.name.toLowerCase()); } catch { /* 列失败就当空 */ }

  const plan = [];
  for (const x of list) {
    if (x.isDir) {
      // extrafanart 目录整块搬过去（115 支持把目录 cid 移到别的目录）
      if (/^extrafanart$/i.test(x.name) && !destNames.has('extrafanart')) plan.push({ x, want: x.name });
      continue;
    }
    const ext = path.extname(x.name).toLowerCase();
    const lower = x.name.toLowerCase();
    if (SUB_EXT.has(ext) && lower.startsWith(base)) {
      plan.push({ x, want: `${newBase}${x.name.slice(videoBase.length)}` });   // 例如 .chs.srt
    } else if (ext === '.nfo' && lower.startsWith(base)) {
      plan.push({ x, want: `${newBase}.nfo` });
    } else if (/^oshash-[0-9a-f]+\.txt$/i.test(x.name)) {
      plan.push({ x, want: x.name });
    } else if (/\.(jpe?g|png|webp)$/i.test(x.name) && !destNames.has(lower)) {
      // 源目录带的旧图：成品没有同名文件才搬，避免覆盖新生成的 poster/fanart/thumb
      plan.push({ x, want: x.name });
    }
  }
  if (!plan.length) return [];
  const out = [];
  try {
    await drive.move(plan.map((q) => q.x.id), finalId);
  } catch (e) { console.log(`     ! 旁挂文件搬移失败：${e.message}`); return []; }
  for (const { x, want } of plan) {
    if (want !== x.name && caps.rename) {
      try { await drive.rename(x.id, want); } catch (e) { console.log(`     ! 旁挂文件改名失败 ${x.name}：${e.message}`); }
    }
    out.push(want);
  }
  return out;
}

/**
 * 找/建目标目录，兼容「同一个目录的不同写法」：
 *   - 完全同名 → 直接用
 *   - 季目录：按季号比（`Season 3` / `Season 03` / `season 3` 等价）→ 复用旧库已有的写法
 *   - 影视目录：标题一致且年份相容（对方没年份也算）→ 复用（`龙族` 与 `龙族 (2022)` 视为同一部）
 * 返回 { id, name, reused }；name 是**实际**目录名，拼 strm 路径要用它。
 */
async function ensureDirSmart(drive, parentId, wantName, opts = {}) {
  const { kind = 'movie', season = null, meta = {} } = opts;
  const lower = (x) => String(x || '').toLowerCase().trim();
  const list = (await drive.listDir(parentId)).filter((e) => e.isDir);

  const exact = list.find((e) => lower(e.name) === lower(wantName));
  if (exact) return { id: exact.id, name: exact.name, reused: false };

  if (kind === 'season') {
    const wantN = Number(season);
    if (Number.isFinite(wantN)) {
      const hit = list.find((e) => seasonFromName(e.name) === wantN && /season|第\s*\d+\s*季/i.test(e.name));
      if (hit) return { id: hit.id, name: hit.name, reused: true };
    }
    return { id: await drive.mkdir(parentId, wantName), name: wantName, reused: false };
  }

  const parseKind = kind === 'tv' ? 'tv' : 'movie';
  const wantParsed = parseName(wantName, { kind: parseKind });
  const wantTitle = String(meta.title || wantParsed.title || '').trim();
  const wantYear = String((String(meta.date || '').slice(0, 4)) || wantParsed.year || '');
  if (wantTitle) {
    const hit = list.find((e) => {
      const p = parseName(e.name, { kind: parseKind });
      if (!p.title || String(p.title).trim() !== wantTitle) return false;
      if (!wantYear) return true;
      return !p.year || p.year === wantYear;
    });
    if (hit) return { id: hit.id, name: hit.name, reused: true };
  }
  return { id: await drive.mkdir(parentId, wantName), name: wantName, reused: false };
}

async function ensureDir(drive, parentId, name) {
  const list = await drive.listDir(parentId);
  const hit = list.find((e) => e.isDir && e.name === name);
  if (hit) return hit.id;
  return await drive.mkdir(parentId, name);
}

/* ---------- 元数据表（供仅整理 / 重跑复用） ---------- */
function upsertItems(driver, pathId, kind, rows) {
  if (!rows.length) return;
  const now = Math.floor(Date.now() / 1000);
  const q = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 2000);
  // meta_json 是完整元数据，2000 字会截断成非法 JSON（缓存复用就失效了）
  const qLong = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 100000);
  const sql = rows.map((r) => {
    const m = r.meta || {};
    return `INSERT INTO scrape_items (path_id,driver,kind,src_id,src_name,src_path,code,title,original_title,year,plot,date,runtime,rating,studio,label,director,genres,tags,actors,poster,fanart,tmdb_id,source,meta_json,folder_name,status,failed_reason,attempts,created_at,updated_at) VALUES (` +
      `'${q(pathId)}','${q(driver)}','${q(kind)}','${q(r.srcId)}','${q(r.name)}','${q(r.srcPath)}','${q(m.code)}','${q(m.title)}','${q(m.originalTitle)}','${q((m.date || '').slice(0, 4))}',` +
      `'${q(m.plot)}','${q(m.date)}',${Number(m.runtime) || 0},${Number(m.rating) || 0},'${q(m.studio)}','${q(m.label)}','${q(m.director)}',` +
      `'${q((m.genres || []).join('/'))}','${q((m.tags || []).join('/'))}','${q((m.actors || []).join('/'))}','${q(m.poster)}','${q(m.fanart)}','${q(m.tmdbId)}','${q(m.source)}',` +
      `'${qLong(JSON.stringify(m))}','${q(r.folderName)}','${q(r.status || 'scraped')}','${q(r.error || '')}',1,${now},${now}) ` +
      // 失败累计 attempts，成功后清零；状态与原因一起更新（QMS 的 failed_reason / 重入语义）
      `ON CONFLICT(driver,src_id) DO UPDATE SET title=excluded.title, meta_json=excluded.meta_json, ` +
      `folder_name=excluded.folder_name, status=excluded.status, failed_reason=excluded.failed_reason, ` +
      `attempts=CASE WHEN excluded.status IN ('failed','no_match') THEN scrape_items.attempts + 1 ELSE 0 END, ` +
      `updated_at=excluded.updated_at`;
  }).join('; ');
  try { d1Query(sql); } catch (e) { console.log(`  元数据入库失败：${e.message}`); }
}

/** 仅整理：读 scrape_items 里待整理的条目，按模板移动到目标目录 */
async function organizeOnly(drive, pathCfg, limit) {
  const pathId = String(pathCfg.id || '');
  let rows = [];
  try {
    // 失败/无匹配的条目会重试，但不超过 MAX_ATTEMPTS 次（--force 时忽略上限）
    const cap = FORCE ? 0 : MAX_ATTEMPTS;
    rows = d1Query(`SELECT * FROM scrape_items WHERE path_id='${pathId.replace(/'/g, "''")}' ` +
      `AND status IN ('scraped','failed','no_match') AND (${cap} = 0 OR attempts < ${cap}) ORDER BY id DESC LIMIT ${limit}`);
  } catch (e) { console.log(`  [organize] 读元数据失败：${e.message}`); return; }

  console.log(`  [organize] 待整理 ${rows.length} 条`);
  for (const r of rows) {
    let meta = {};
    try { meta = JSON.parse(r.meta_json || '{}'); } catch { meta = { title: r.title, code: r.code, date: r.date, actors: String(r.actors || '').split('/') }; }
    try {
      // QMS 不写 <poster>/<fanart>，靠「<名>-poster.jpg」文件名匹配
      const xml = (await import('./lib/nfo.mjs')).buildNfo(meta, {});
      const posterBuf = meta.poster ? Buffer.from(await (await fetch(meta.poster, { signal: AbortSignal.timeout(20000) })).arrayBuffer()) : null;
      const org = await organizeOne(drive, pathCfg, { kind: r.kind || KIND, name: r.src_name, id: r.src_id, isDir: false }, meta, xml, posterBuf);
      const st = org.ok ? 'moved' : 'failed';
      const reason = String(org.message || '').replace(/'/g, "''").slice(0, 300);
      d1Query(`UPDATE scrape_items SET status='${st}', failed_reason='${reason}', ` +
        `attempts=CASE WHEN '${st}'='moved' THEN 0 ELSE attempts + 1 END, ` +
        `updated_at=${Math.floor(Date.now() / 1000)} WHERE id=${Number(r.id)}`);
      d1Query(`INSERT INTO scrape_records (path_id,kind,driver,src_name,src_id,code,title,year,folder_preview,status,message,batch_id,created_at,updated_at) VALUES ('${pathId}','${q2(r.kind)}','${q2(pathCfg.driver)}','${q2(r.src_name)}','${q2(r.src_id)}','${q2(r.code)}','${q2(r.title)}','${q2(r.year)}','${q2(org.destPath)}','${st}','${q2(org.message)}','b${Date.now()}',${Math.floor(Date.now() / 1000)},${Math.floor(Date.now() / 1000)})`);
      console.log(`   ${org.ok ? '✓' : '✗'} ${r.title || r.src_name} → ${org.destPath || org.message}`);
    } catch (e) { console.log(`   ✗ ${r.title || r.src_name}：${e.message}`); }
  }
}
const q2 = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 300);

/* ---------- 记录写库 ---------- */
/** 把逐条结果写进 D1 的 scrape_records（前端记录页读它） */
function writeRecords(kind, driver, report, pathId, batchId) {
  if (!report.length) return;
  const now = Math.floor(Date.now() / 1000);
  const esc = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 300);
  const rows = report.map((r) => {
    // 状态细分：failed（出错）/ no_match（没搜到）/ incomplete（缺件）/ scraped
    const miss = [];
    if (r.matched && !r.poster) miss.push('poster');
    if (r.matched && r.missingMediainfo) miss.push('mediainfo');
    const status = r.error ? 'failed'
      : !r.matched ? 'no_match'
      : (miss.length ? 'incomplete' : (DRY_RUN ? 'pending' : 'scraped'));
    r._missing = miss.join(',');
    return `('${esc(pathId)}','${esc(kind)}','${esc(driver)}','${esc(r.name)}','${esc(r.fid)}','${esc(r.code)}',` +
      `'${esc(r.title)}','${esc(r.date ? String(r.date).slice(0, 4) : '')}','${esc(r.folderPreview)}',` +
      `'${status}','${esc(r.error || '')}','${esc(batchId)}',${now},${now},'${esc(r._missing || '')}')`;
  }).join(',');
  const sql = 'INSERT INTO scrape_records (path_id,kind,driver,src_name,src_id,code,title,year,folder_preview,status,message,batch_id,created_at,updated_at,missing) VALUES ' + rows;
  const stat = { ok: 0, no_match: 0, incomplete: 0, failed: 0 };
  for (const r of report) {
    const st = r.error ? 'failed' : !r.matched ? 'no_match' : (r._missing ? 'incomplete' : 'ok');
    stat[st] = (stat[st] || 0) + 1;
  }
  console.log(`  批次汇总：共 ${report.length}｜成功 ${stat.ok}｜无匹配 ${stat.no_match}｜缺件 ${stat.incomplete}｜失败 ${stat.failed}`);
  try {
    d1Query(sql);
    console.log(`  记录已写入 D1：${report.length} 条`);
  } catch (e) {
    console.log(`  记录写入失败（不影响抓取）：${e.message}`);
  }
}

/** 按模板生成目标文件夹名（{code} {title} {year} {studio} {actor}） */
/* ---------- 电影 / 剧集抓取（TMDB） ---------- */
/**
 * 剧集源目录 → 逐集视频：递归找视频文件，按文件名解析季集号。
 * 一部剧/一季一个目录时，必须按集拆分，否则会全部塞进同一季、只按剧名改名。
 */
async function collectEpisodeVideos(drive, handle, pathCfg = {}, depth = 1, out = [], diag = null, dirName = '', topId = null) {
  const d = diag || { seen: [], listErrors: 0 };
  if (depth > 4 || out.length >= 30) return { eps: out, diag: d };
  let list = [];
  try {
    list = await drive.listDir(handle);
  } catch (e) {
    d.listErrors++;
    if (depth === 1) d.err = e.message;
    return { eps: out, diag: d };
  }
  // 诊断：每层目录打出「几项 + 前 6 个名字」，找视频找不到时能一眼看出是哪一层空的
  if (d.seen.length < 12) {
    const head = list.slice(0, 6).map((x) => `${x.name}${x.isDir ? '/' : ''}`).join('、');
    d.seen.push(`${dirName || '源目录'}: ${list.length} 项${head ? `（${head}）` : ''}`);
  }
  for (const e of list) {
    if (out.length >= 30) break;
    if (e.isDir) {
      if (e.handle) await collectEpisodeVideos(drive, e.handle, pathCfg, depth + 1, out, d, e.name, topId || handle);
      continue;
    }
    if (!SOURCE_VIDEO_EXT.has(path.extname(e.name).toLowerCase())) continue;
    // 目录型候选也要过体积/扩展名/删除关键词过滤（以前只过滤散落视频）
    const pass = passFilters(e.name, e.size, pathCfg);
    if (!pass.ok) {
      d.skipped = (d.skipped || 0) + 1;
      if (d.skipped <= 3) console.log(`     · 跳过 ${e.name}：${pass.why}`);
      continue;
    }
    const pn = parseName(e.name, { kind: 'tv' });
    // QMS 优先级：文件名 → 季文件夹 → 兜底 1；文件名自带季号时不被目录覆盖
    const folderSeason = seasonFromName(dirName);
    const season = hasExplicitSeason(e.name) ? pn.season : (folderSeason ?? pn.season);
    out.push({ ...e, parentId: handle, season, episode: pn.episode, dirName, topId: topId || handle });
  }
  return { eps: out, diag: d };
}

async function scrapeMovieTv(drive, rootCid, limit, pathCfg, cfg, preCands = null) {
  const { parseName } = await import('./lib/title.mjs');
  const { buildNfo } = await import('./lib/nfo.mjs');
  const { findTitle, findTitleById } = await import('./lib/tmdb.mjs');
  const apiKey = ((cfg.sources || {}).tmdb || {}).key || process.env.TMDB_API_KEY || '';
  if (!apiKey) { console.log(`[${KIND}] 缺少 TMDB 密钥（在刮削页「数据源密钥」里填）`); return; }

  const previewDir = scrapeAbs('preview');
  fs.mkdirSync(previewDir, { recursive: true });

  // 递归收集视频文件
  let cands = preCands ? preCands.slice(0, limit) : [];
  if (preCands) console.log(`[${KIND}] 复用 plan 候选 ${cands.length} 个（不列目录）`);
  async function walk(id, depth, dirName) {
    if (preCands) return;
    if (cands.length >= limit || depth > 4) return;
    const list = await drive.listDir(id);
    // 父目录名：「片名 (年份)」这种比文件名更可靠
    const dirParsed = dirName ? parseName(dirName, { kind: KIND }) : null;
    for (const e of list) {
      if (cands.length >= limit) return;
      if (e.isDir) {
        const pn = parseName(e.name, { kind: KIND });
        const isSeasonDir = /^(?:Season|S)\s*\d{1,2}\b/i.test(e.name);
        // 按「最底层媒体文件」判断，而不是按目录名：
        //  - 「片名 (年份)」这种目录直接收下；
        //  - 其它目录只有里面**直接**就是视频才收；
        //  - 否则当分类/中间目录继续往下找（不再把 Sci-Fi & Fantasy 这种当成剧名）
        let accept = Boolean(pn.title && pn.year) && !isSeasonDir;
        if (!accept && !isSeasonDir && e.handle) {
          try {
            const inner = await drive.listDir(e.handle);
            accept = inner.some((x) => !x.isDir && SOURCE_VIDEO_EXT.has(path.extname(x.name).toLowerCase()));
          } catch { accept = false; }
        }
        if (accept) cands.push({ ...pn, name: e.name, id: e.id, handle: e.handle, isDir: true, size: e.size });
        else if (e.handle) await walk(e.handle, depth + 1, e.name);
      } else if (SOURCE_VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
        const f = passFilters(e.name, e.size, pathCfg);
        if (!f.ok) { console.log(`   - 跳过 ${e.name}：${f.why}`); continue; }
        let pn = parseName(e.name, { kind: KIND });
        // 目录名有年份、或文件名没有年份时，用目录名（来源已按规范建好文件夹的情况）
        if (dirParsed && dirParsed.title && (dirParsed.year || !pn.year)) {
          pn = { ...pn, title: dirParsed.title, year: dirParsed.year || pn.year };
        }
        if (pn.title) cands.push({ ...pn, name: e.name, id: e.id, isDir: false, size: e.size, parentId: id });
      }
    }
  }
  await walk(rootCid, 0, '');

  const report = [];
  const dbRows = [];
  for (const c of cands.slice(0, limit)) {
    const row = { kind: KIND, name: c.name, fid: c.id, code: '', title: c.title, date: c.year, matched: false };
    try {
      const cached = FORCE ? null : loadCachedMeta(pathCfg.driver || '115', c.id);
      // 文件名里带 {tmdbid-123} 时按 ID 直查（QMS ExtractTmdbId 的做法，省一次搜索且不会错配）
      const wantId = Number(c.tmdbId) || 0;
      let meta = cached;
      if (meta) console.log(`     · 复用库内元数据（${CACHE_DAYS} 天内，--force 可强制重查）`);
      if (!meta && wantId) {
        meta = await findTitleById({ apiKey, kind: KIND, id: wantId });
        if (meta) console.log(`     · 按文件名里的 TMDB ID ${wantId} 直查`);
      }
      if (!meta) meta = await findTitle({ apiKey, kind: KIND, title: c.title, year: c.year });
      if (meta) {
        const label = KIND === 'tv'
          ? `${c.title}${c.season ? ` S${String(c.season).padStart(2, '0')}${c.episode ? 'E' + String(c.episode).padStart(2, '0') : ''}` : ''}`
          : `${c.title}${c.year ? ' (' + c.year + ')' : ''}`;
        Object.assign(row, {
          matched: true, title: meta.title, date: meta.date, runtime: meta.runtime,
          rating: meta.rating, actors: meta.actors.length, tags: meta.genres.length,
          poster: !!meta.poster, tmdbId: meta.tmdbId,
          folderPreview: buildNames({ kind: KIND, meta: { ...meta, season: c.season, episode: c.episode }, pathCfg, sourceName: c.name, isDir: c.isDir }).folderName,
          displayName: label,
        });
        // 豆瓣评分（影视类）：失败回退 TMDB
        if (KIND === 'movie' || KIND === 'tv') {
          try {
            const { doubanRating, doubanTvRatingByImdb } = await import('./lib/douban.mjs');
            // 剧集先走 QMS 同口径（IMDb → 豆瓣映射服务），再退回按标题搜
            let tvDb = null;
            if (KIND === 'tv') {
              try { tvDb = await doubanTvRatingByImdb(meta.imdbId); } catch (e) { console.log(`     ! 豆瓣(IMDb)查询失败：${e.message}`); }
            }
            if (tvDb && tvDb.rating > 0) { meta.doubanRating = tvDb.rating; meta.doubanTitle = tvDb.title; console.log(`     · 豆瓣评分：${tvDb.rating}（${tvDb.title}）`); }
            if (!meta.doubanRating) {
              let db = null;
              try { db = await doubanRating({ imdbId: meta.imdbId, title: meta.title }); } catch (e) { console.log(`     ! 豆瓣(标题)查询失败：${e.message}`); }
              if (db && db.rating > 0) { meta.doubanRating = db.rating; console.log(`     · 豆瓣评分（标题搜索）：${db.rating}`); }
              else console.log('     · 豆瓣评分未命中，回退 TMDB');
            }
          } catch (e) { console.log(`     ! 豆瓣评分异常：${e.message}`); }
        }
        const xml = buildNfo(meta, { root: KIND === 'tv' ? 'tvshow' : 'movie',
          dateAdded: new Date().toISOString().replace('T', ' ').slice(0, 19),
          namedSeasons: KIND === 'tv' ? [{ number: Number(meta.season) || 1, name: `Season ${Number(meta.season) || 1}` }] : [] });
        fs.writeFileSync(path.join(previewDir, `${String(meta.tmdbId)}.nfo`), xml);

        // 逐条状态机：scraped / moved / failed / no_match（+ 原因 + 重试次数）
        const dbRow = { srcId: c.id, name: c.name, srcPath: pathCfg.source, meta, folderName: row.folderPreview, status: 'scraped', error: '' };
        dbRows.push(dbRow);
        const mode = String(pathCfg.mode || MODE || 'all').toLowerCase();
        if (mode === 'scrape') {
          try {
            const art = await downloadArtwork(meta, { stillsMax: pathCfg.stillsMax || 0 });
            const ip = await scrapeInPlace(drive, c.parentId, c.id, c.name, xml, art);
            row.status = ip.ok ? 'scraped' : 'failed';
            row.message = ip.message;
            dbRow.status = row.status;
            if (!ip.ok) dbRow.error = ip.message;
            console.log(`     → 就地刮削：${ip.ok ? '✓ ' : '✗ '}${ip.message}`);
          } catch (e) { row.status = 'scraped'; row.message = '就地写入失败: ' + e.message; }
        }
        else if (mode === 'organize') { row.note = '仅整理模式：跳过抓取内容，按已有元数据整理'; }
        else {
          try {
            const art = await downloadArtwork(meta, { stillsMax: pathCfg.stillsMax || 0 });
            const tvm = KIND === 'tv' ? await import('./lib/tmdb.mjs') : null;
            // 季海报按季缓存：整部剧一次跑完，别每集都重下
            const seasonPosterCache = new Map();
            const seasonInfoCache = new Map();
            const seasonInfoOf = async (sn) => {
              if (!seasonInfoCache.has(sn)) {
                let info = null;
                try { info = await tvm.seasonDetail({ apiKey, tvId: meta.tmdbId, season: sn }); } catch { info = null; }
                info = info || {};
                // 季评分按 QMS 口径优先豆瓣（GetSeasonRatingByTitle），取不到才用 TMDB
                try {
                  const { doubanSeasonRating } = await import('./lib/douban.mjs');
                  const db = await doubanSeasonRating({ title: meta.title, originalTitle: meta.originalTitle, tvDoubanTitle: meta.doubanTitle, season: sn });
                  if (db && db.rating > 0) { info.rating = db.rating; info.ratingName = 'douban'; }
                  else if (!info.ratingName) info.ratingName = 'tmdb';
                } catch { /* ignore */ }
                seasonInfoCache.set(sn, info);
              }
              return seasonInfoCache.get(sn);
            };
            const seasonPosterOf = async (sn) => {
              if (!seasonPosterCache.has(sn)) {
                const u = await tvm.seasonPoster({ apiKey, tvId: meta.tmdbId, season: sn });
                seasonPosterCache.set(sn, u ? await fetchImage(u) : null);
              }
              return seasonPosterCache.get(sn);
            };

            // 剧集源目录通常是「整部剧 / 整季」，按集展开：逐集算季集号 → 逐集移动+改名
            if (KIND === 'tv' && c.isDir && c.handle) {
              const { eps, diag } = await collectEpisodeVideos(drive, c.handle, pathCfg);
              if (!eps.length) {
                row.status = 'failed';
                // 排查用：把目录里看到了什么、列目录有没有失败都打出来
                const why = diag.seen.length ? `目录内容：${diag.seen.join('、')}` : '（列目录为空）';
                row.message = `剧集文件夹里没有视频文件；${why}`
                  + (diag.listErrors ? `；列目录失败 ${diag.listErrors} 次${diag.err ? '：' + diag.err : ''}` : '');
                dbRow.status = 'failed';
                dbRow.error = row.message;
                console.log(`     ✗ ${row.message}`);
                // 这个目录（含子目录）已经没有视频了 → 按用户口径删掉它
                if (pathCfg.cleanupSource) {
                  const rootId = await sourceRootId(drive, pathCfg.source);
                  await removeSourceDirOnce(drive, c.handle || c.id, rootId, c.name);
                }
              } else {
                const donePaths = [];
                for (const ep of eps) {
                  const sn = Number(ep.season) || seasonFromName(c.name) || Number(c.season) || 1;
                  const en = Number(ep.episode) || null;
                  const epArt = { ...art, seasonPoster: await seasonPosterOf(sn), seasonInfo: await seasonInfoOf(sn), episodeExt: path.extname(ep.name) || '.mkv' };
                  epArt.seasonNfo = buildSeasonNfo(meta, sn, epArt.seasonInfo || {});
                  if (en) {
                    const det = await tvm.episodeDetail({ apiKey, tvId: meta.tmdbId, season: sn, episode: en });
                    if (!epArt.episodeNfo) epArt.episodeNfo = buildNfo({ ...meta, title: `第 ${en} 集`, plot: '' }, { root: 'episodedetails' });
                    if (det) {
                      epArt.episodeName = det.title || '';
                      epArt.episodeNfo = buildNfo({ ...meta, title: det.title || `第 ${en || 1} 集`, plot: det.plot || '',
                        date: det.airDate || meta.date, runtime: det.runtime || meta.runtime, rating: det.rating || meta.rating,
                        cast: det.cast && det.cast.length ? det.cast : meta.cast }, { root: 'episodedetails' });
                      epArt.episodeStill = det.still ? await fetchImage(det.still) : null;
                    }
                  }
                  // 集 mediainfo：探测真实视频文件（之前拿文件夹 id 探测，永远失败）
                  try {
                    if (typeof drive.directUrl === 'function') {
                      // 探测失败返回 null，JSON.stringify(null) 是 "null" 字符串，会往网盘写个假文件
                      const pr = await probeAndBuild(drive, ep.id, ep.name);
                      if (pr) epArt.episodeMediainfo = (await import('./lib/mediainfo.mjs')).mediainfoJson(pr);
                    }
                  } catch { /* ignore */ }
                  const org = await organizeOne(drive, pathCfg,
                    { kind: 'tv', name: ep.name, id: ep.id, isDir: false, parentId: ep.parentId },
                    { ...meta, season: sn, episode: en, episodeName: epArt.episodeName }, xml, art.poster, epArt);
                  donePaths.push(org.destPath);
                  const tag = en ? `S${String(sn).padStart(2, '0')}E${String(en).padStart(2, '0')}` : '未知集号';
                  console.log(`     → 第 ${tag} 集：${org.ok ? '✓ ' + org.destPath + (org.message ? '（' + org.message + '）' : '') : '✗ ' + org.message}`);
                }
                row.status = DRY_RUN ? 'scraped' : 'moved';
                row.destPath = donePaths.join(' | ');
                row.message = `按集整理 ${eps.length} 集`;
                dbRow.status = row.status;
              }
            } else {
              // 电影 / 单集文件：一次整理
              if (KIND === 'tv') {
                art.seasonPoster = await seasonPosterOf(Number(c.season) || 1);
                const det = await tvm.episodeDetail({ apiKey, tvId: meta.tmdbId, season: c.season || 1, episode: c.episode || 1 });
                if (!art.episodeNfo) art.episodeNfo = buildNfo({ ...meta, title: `第 ${c.episode || 1} 集`, plot: '' }, { root: 'episodedetails' });
                if (det) {
                  art.episodeName = det.title || '';
                  art.episodeNfo = buildNfo({ ...meta, title: det.title || `第 ${en || c.episode || 1} 集`, plot: det.plot || '',
                    date: det.airDate || meta.date, runtime: det.runtime || meta.runtime, rating: det.rating || meta.rating,
                    cast: det.cast && det.cast.length ? det.cast : meta.cast }, { root: 'episodedetails' });
                  art.episodeStill = det.still ? await fetchImage(det.still) : null;
                }
                art.episodeExt = path.extname(c.name || '') || '.mkv';
                try {
                  if (typeof drive.directUrl === 'function') {
                    const pr = await probeAndBuild(drive, c.id, c.name);
                    if (pr) art.episodeMediainfo = (await import('./lib/mediainfo.mjs')).mediainfoJson(pr);
                  }
                } catch { /* ignore */ }
              }
              const org = await organizeOne(drive, pathCfg, { ...c, kind: KIND },
                { ...meta, season: c.season, episode: c.episode, episodeName: art.episodeName }, xml, art.poster, art);
              row.status = org.ok ? (org.dry ? 'scraped' : 'moved') : 'failed';
              row.destPath = org.destPath;
              row.message = org.message;
              dbRow.status = row.status;
              if (!org.ok) dbRow.error = org.message;
              console.log(`     → 整理：${org.ok ? '✓ ' + org.destPath + (org.message ? '（' + org.message + '）' : '') : '✗ ' + org.message}`);
            // AV 也走和影视一致的源目录清理（无视频即删，复用 lib/cleanup.mjs）
            if (org.ok && pathCfg.cleanupSource && !DRY_RUN) {
              const rootId = await sourceRootId(drive, pathCfg.source);
              await removeSourceDirOnce(drive, c.handle || c.id, rootId, org.destPath);
            }
              if (org.ok && pathCfg.cleanupSource && !DRY_RUN) {
                const rootId = await sourceRootId(drive, pathCfg.source);
                // 电影：删影片目录；剧集：删剧目录（整棵树都没视频就一起删）
                const targetId = KIND === 'tv' ? (org.srcTopId || org.srcDirId) : org.srcDirId;
                await removeSourceDirOnce(drive, targetId, rootId, org.destPath.split('/')[0]);
              } else if (!org.ok && c.isDir && pathCfg.cleanupSource && /没有可用视频|没有视频/.test(org.message || '')) {
                // 目录里压根没有视频（比如只剩 nfo/图片）→ 直接删掉这个目录
                const rootId = await sourceRootId(drive, pathCfg.source);
                await removeSourceDirOnce(drive, c.handle || c.id, rootId, c.name);
              }
            }
          } catch (e) {
            row.status = 'failed';
            row.message = '整理失败: ' + e.message;
            console.log(`     ✗ 整理失败：${e.message}`);
          }
        }
      }
    } catch (e) { row.error = e.message; row.status = 'failed'; }
    report.push(row);
    console.log(`   ${row.matched ? '✓' : '✗'} ${String(row.displayName || c.name).slice(0, 46)}` +
      (row.matched ? ` | ${row.date} | ★${(row.rating || 0).toFixed(1)} | ${row.actors} 演员` : ''));
  }

  const ok = report.filter((r) => r.matched).length;
  upsertItems((pathCfg && pathCfg.driver) || '115', (pathCfg && pathCfg.id) || '', KIND, dbRows);
  // QMS 每次扫描都会跑 cleanupSourceDir（scanner.go:137/256），不依赖开关。
  // 这里改成默认开启，只有面板里明确关掉（cleanupSource === false）才跳过。
  if (pathCfg && pathCfg.cleanupSource !== false && !DRY_RUN) {
    await sweepNoVideoDirs(drive, pathCfg.source).catch(() => 0);
  }
  console.log(`\n[${KIND}] 抓取结果：${ok}/${report.length} 命中（TMDB）`);
  fs.writeFileSync(path.join(ROOT, `scrape-report-${KIND}.json`), JSON.stringify({ at: Date.now(), kind: KIND, dryRun: DRY_RUN, report }, null, 2));
  writeRecords(KIND, (pathCfg && pathCfg.driver) || '115', report, (pathCfg && pathCfg.id) || '', 'b' + Date.now());
}

/* ---------- AV 抓取（P1：只抓不移动） ---------- */
/**
 * 递归收集候选：115 里是「分类目录 → 番号目录/文件」的多层结构
 * （如 /片片/完成/日本/4K/SSIS-698/xxx.mp4），所以要往下走几层。
 * 遇到名字里带番号的目录/文件就收下，不带就继续递归（最多 maxDepth 层）。
 */
async function cmdKind() {
  if (!KIND || !KIND_LABEL[KIND]) throw new Error(`--kind 必须是 movie/tv/av/west 之一，收到: ${KIND || '(空)'}`);
  const cfg = loadConfig();
  // 同一类可以有多条路径（例如「日本」和「日本vr」都是 av）：
  // 以前用 find() 只跑第一条，另一条永远刮不到（2026-12-09 实录：VR 路径里 4 个文件被整批漏掉）
  const targets = cfg.paths.filter((x) => x.kind === KIND && x.enabled && (!PATH_IDS.length || PATH_IDS.includes(x.id)));
  if (!targets.length) { console.log(`[${KIND}] 没有启用的路径，跳过`); return; }
  for (const p of targets) {
    console.log(`\n[${KIND}] ── 路径 ${p.name || p.id} ──`);
    try { await runKindPath(p, cfg); }
    catch (e) { console.log(`[${KIND}] ${p.name || p.id} 处理失败：${(e.message || '').slice(0, 90)}`); }
  }
  return;
}

/** 处理单条路径（cmdKind 对同类路径逐条调用） */
async function runKindPath(p, cfg) {

  const driverKind = String(p.driver || '115').toLowerCase();
  console.log(`[${KIND}] 驱动=${driverKind} 源=${p.source} 目标=${p.dest || '(未设)'}`);
  try {
    await withDrive(async (drive) => {
      const caps = drive.capabilities || {};
      if (!caps.list) { console.log(`[${KIND}] ${driverKind} 不支持列目录，跳过`); return; }
      if (!caps.move) console.log(`[${KIND}] ⚠ ${driverKind} 不支持移动/上传，本次只做识别+抓取（不改动网盘）`);
      // --from-plan：直接用 plan 阶段写下的候选，避免重复列目录（115/139 限流严重）
      let preCands = null;
      if (USEPLAN) {
        try {
          const pl = JSON.parse(fs.readFileSync(path.join(ROOT, 'scrape-plan.json'), 'utf8'));
          const row = (pl.plan || []).find((r) => r.id === p.id);
          preCands = (row && row.candidates) || null;
        } catch { preCands = null; }
      }
      const cid = preCands ? null : await drive.resolveDir(p.source);
      const list = preCands ? [] : await drive.listDir(cid);
      // 收集候选：子目录（番号通常在目录名上）+ 直接散落的视频文件
      const dirs = list.filter((e) => e.isDir);
      const direct = list.filter((e) => !e.isDir && SOURCE_VIDEO_EXT.has(path.extname(e.name).toLowerCase()));
      console.log(`[${KIND}] 源目录：${dirs.length} 个子目录 / ${direct.length} 个散落视频`);

      if (String(p.mode || '').toLowerCase() === 'organize') {
        console.log(`[${KIND}] 仅整理模式：读已抓取的元数据，按模板移动`);
        await organizeOnly(drive, p, Math.max(LIMIT, 20));
        return;
      }
      if (KIND === 'av') {
        await scrapeAv({
          kind: KIND, mode: MODE, dryRun: DRY_RUN, ROOT, sourceOverride: SOURCE_OVERRIDE,
          loadConfig, scrapeAbs, buildNfo: (m, o) => buildNfo(m, o), downloadArtwork, fetchImage,
          probeAndBuild, organizeOne, scrapeInPlace, upsertItems, writeRecords,
          sourceRootId, removeSourceDirOnce,
        }, drive, LIMIT, p, preCands);
        // AV 也要跑收尾清理（QMS 每次扫描都跑 cleanupSourceDir；之前 AV 分支直接 return 漏掉了）
        if (p && p.cleanupSource !== false && !DRY_RUN) {
          await sweepNoVideoDirs(drive, p.source).catch(() => 0);
        }
        return;
      }
      if (KIND === 'west') {
        await scrapeWest({
          kind: KIND, mode: MODE, dryRun: DRY_RUN, ROOT, sourceOverride: SOURCE_OVERRIDE,
          loadConfig, scrapeAbs, buildNfo: (m, o) => buildNfo(m, o), downloadArtwork, fetchImage,
          probeAndBuild, organizeOne, scrapeInPlace, upsertItems, writeRecords,
          sourceRootId, removeSourceDirOnce,
        }, drive, dirs, direct, LIMIT, p, preCands);
        if (p && p.cleanupSource !== false && !DRY_RUN) {
          await sweepNoVideoDirs(drive, p.source).catch(() => 0);
        }
        return;
      }
      if (KIND === 'movie' || KIND === 'tv') {
        await scrapeMovieTv(drive, cid, LIMIT, p, cfg, preCands);
        return;
      }

      const vids = direct;
      console.log(`[${KIND}] 直接子项里 ${vids.length} 个视频，前 5 个：`);
      for (const v of vids.slice(0, 5)) console.log(`   - ${v.name}  (fid=${v.fid})`);
      if (dirs.length) console.log(`[${KIND}] 还有 ${dirs.length} 个子目录（该类未实现抓取）`);
    }, p);
  } catch (e) {
    console.log(`[${KIND}] 网盘未就绪，跳过：${e.message}`);
  }
  console.log(`\n[${KIND}] 本批完成：识别 / 元数据 / NFO / 移动 / strm 已按配置执行。`);
}

async function cmdPublish() {
  // strm 由 workflow 的 publish job 提交；这里只做收尾提示，不写库、不动网盘
  console.log('publish：strm 已由 workflow 提交；本步骤不再写库/移文件。');
  console.log('如需重新入库，手动跑 scan-offline（增量或 --full）。');
}

function writeOutput(obj) {
  const f = process.env.GITHUB_OUTPUT;
  if (!f) { console.log('GITHUB_OUTPUT 未设置，跳过输出:', obj); return; }
  const lines = Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n');
  fs.appendFileSync(f, lines + '\n');
}

/* ---------- 网络/管道类错误守卫 ----------
 * ali-oss（urllib）的 socket 没有挂 'error' 处理器，上传过程中连接被对端关闭时
 * 会抛未捕获的 'write EPIPE' / 'ECONNRESET'，直接把整个刮削 job 崩掉（14:08 实录）。
 * 这类错误是可恢复的：单个文件上传失败不该终止整批。其余异常照常抛出。
 */
process.on('uncaughtException', (err) => {
  const code = err && err.code;
  if (code === 'EPIPE' || code === 'ECONNRESET' || code === 'ETIMEDOUT') {
    console.warn(`! 忽略可恢复的网络错误（${code}），继续执行`);
    return;
  }
  console.error('未捕获异常:', err && (err.stack || err.message || err));
  process.exit(1);
});

/* ---------- 分发 ---------- */
(async () => {
  try {
    if (flag('plan')) return await cmdPlan();
    if (flag('publish')) return await cmdPublish();
    if (KIND) return await cmdKind();
    console.error('用法: node scripts/scrape/run.mjs --plan | --kind=movie|tv|av|west | --publish');
    process.exit(1);
  } catch (e) {
    console.error('失败:', e.message);
    process.exit(1);
  }
})();
