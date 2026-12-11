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
import path from 'node:path';
import fs from 'node:fs';
import { buildNames } from './lib/naming.mjs';
import { parseName, seasonFromName, hasExplicitSeason } from './lib/title.mjs';
import crypto from 'node:crypto';
import { scrapeAbs } from '../lib/paths.mjs';
import { d1Query as d1QueryShared } from '../lib/d1.mjs';
import { ROOT, SOURCE_OVERRIDE, DRIVER_OVERRIDE, LIMIT, USEPLAN, KIND, DRY_RUN, FORCE, CACHE_DAYS, MAX_ATTEMPTS, CONCURRENCY, PATH_IDS, MODE, KIND_LABEL, argEq, flag } from './lib/cli.mjs';
import { organizeOne } from './lib/organize.mjs';
import { SOURCE_VIDEO_EXT } from '../lib/media-ext.mjs';
import { buildSeasonNfo, buildNfo } from './lib/nfo.mjs';
import { removeSourceDirOnce, sweepNoVideoDirs } from '../lib/cleanup.mjs';
import { showAssetEntries } from '../lib/show-art.mjs';
import { scrapeAv } from './lib/av.mjs';
import { scrapeWest } from './lib/west.mjs';
import { ensureDir, errText, countVideo, mapLimit, buildPlayUrl, fetchImage, probeAndBuild, downloadArtwork, writeStrmFile, writeShowArt, sourceRootId, passFilters, secondaryDir, mediaTree, accountSegment } from './lib/ops.mjs';
/* ---------- D1 ---------- */
// D1 访问统一走 scripts/lib/d1.mjs（REST 直连，比 spawn wrangler 快 4~5 倍）
async function d1Query(sql) {
  return d1QueryShared(sql);
}
async function loadConfig() {
  // 调试模式：--source 直接给源目录，完全不碰 D1（本地/无 CF 凭据也能跑）
  if (SOURCE_OVERRIDE) {
    return {
      paths: [{ id: 'debug', kind: KIND, name: 'debug', enabled: true, driver: DRIVER_OVERRIDE,
                source: SOURCE_OVERRIDE, dest: '', folderTemplate: '', stillsMax: 0 }],
      net: { qps115: 1, ossConcurrency: 3 }, defaults: { dryRun: true, concurrency: 1 },
    };
  }
  const rows = await d1Query("SELECT value FROM settings WHERE key='scrape_config'");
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
      const rows = await d1Query("SELECT credentials FROM drive_accounts WHERE driver='139' LIMIT 1");
      const cred = rows.length ? JSON.parse(rows[0].credentials) : null;
      extra = { authorization: cred?.authorization || '' };
    } catch { /* 拿不到就让驱动报错 */ }
    if (!extra.authorization && process.env.V139_AUTHORIZATION) extra.authorization = process.env.V139_AUTHORIZATION;
  }
  if (kind === 'openlist' || kind === 'alist') {
    // OpenList 的地址/账号存在 settings.openlist_accounts（与播放侧共用一个账号池）
    try {
      const rows = await d1Query("SELECT value FROM settings WHERE key='openlist_accounts'");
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
async function cmdPlan() {
  const cfg = await loadConfig();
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
      const mi = await import('../lib/mediainfo.mjs');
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
const SYNC_INDEX_CACHE = new Map();   // idxRel -> { tree, idx }
const SRC_ROOT_IDS = new Map();
async function loadCachedMeta(driver, srcId) {
  if (CACHE_DAYS <= 0) return null;
  try {
    const rows = await d1Query(`SELECT meta_json, updated_at FROM scrape_items WHERE driver='${q2(driver)}' AND src_id='${q2(srcId)}' LIMIT 1`);
    if (!rows.length) return null;
    const age = Date.now() / 1000 - Number(rows[0].updated_at || 0);
    if (age > CACHE_DAYS * 86400) return null;
    const meta = JSON.parse(rows[0].meta_json || '{}');
    return meta && meta.title ? meta : null;
  } catch { return null; }
}
async function upsertItems(driver, pathId, kind, rows) {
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
  try { await d1Query(sql); } catch (e) { console.log(`  元数据入库失败：${e.message}`); }
}
/** 仅整理：读 scrape_items 里待整理的条目，按模板移动到目标目录 */
async function organizeOnly(drive, pathCfg, limit) {
  const pathId = String(pathCfg.id || '');
  let rows = [];
  try {
    // 失败/无匹配的条目会重试，但不超过 MAX_ATTEMPTS 次（--force 时忽略上限）
    const cap = FORCE ? 0 : MAX_ATTEMPTS;
    rows = await d1Query(`SELECT * FROM scrape_items WHERE path_id='${pathId.replace(/'/g, "''")}' ` +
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
      await d1Query(`UPDATE scrape_items SET status='${st}', failed_reason='${reason}', ` +
        `attempts=CASE WHEN '${st}'='moved' THEN 0 ELSE attempts + 1 END, ` +
        `updated_at=${Math.floor(Date.now() / 1000)} WHERE id=${Number(r.id)}`);
      await d1Query(`INSERT INTO scrape_records (path_id,kind,driver,src_name,src_id,code,title,year,folder_preview,status,message,batch_id,created_at,updated_at) VALUES ('${pathId}','${q2(r.kind)}','${q2(pathCfg.driver)}','${q2(r.src_name)}','${q2(r.src_id)}','${q2(r.code)}','${q2(r.title)}','${q2(r.year)}','${q2(org.destPath)}','${st}','${q2(org.message)}','b${Date.now()}',${Math.floor(Date.now() / 1000)},${Math.floor(Date.now() / 1000)})`);
      console.log(`   ${org.ok ? '✓' : '✗'} ${r.title || r.src_name} → ${org.destPath || org.message}`);
    } catch (e) { console.log(`   ✗ ${r.title || r.src_name}：${e.message}`); }
  }
}
const q2 = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 300);
/* ---------- 记录写库 ---------- */
/** 把逐条结果写进 D1 的 scrape_records（前端记录页读它） */
async function writeRecords(kind, driver, report, pathId, batchId) {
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
    await d1Query(sql);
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
      const cached = FORCE ? null : await loadCachedMeta(pathCfg.driver || '115', c.id);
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
                      if (pr) epArt.episodeMediainfo = (await import('../lib/mediainfo.mjs')).mediainfoJson(pr);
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
                    if (pr) art.episodeMediainfo = (await import('../lib/mediainfo.mjs')).mediainfoJson(pr);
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
  await upsertItems((pathCfg && pathCfg.driver) || '115', (pathCfg && pathCfg.id) || '', KIND, dbRows);
  // QMS 每次扫描都会跑 cleanupSourceDir（scanner.go:137/256），不依赖开关。
  // 这里改成默认开启，只有面板里明确关掉（cleanupSource === false）才跳过。
  if (pathCfg && pathCfg.cleanupSource !== false && !DRY_RUN) {
    await sweepNoVideoDirs(drive, pathCfg.source).catch(() => 0);
  }
  console.log(`\n[${KIND}] 抓取结果：${ok}/${report.length} 命中（TMDB）`);
  fs.writeFileSync(path.join(ROOT, `scrape-report-${KIND}.json`), JSON.stringify({ at: Date.now(), kind: KIND, dryRun: DRY_RUN, report }, null, 2));
  await writeRecords(KIND, (pathCfg && pathCfg.driver) || '115', report, (pathCfg && pathCfg.id) || '', 'b' + Date.now());
}
/* ---------- AV 抓取（P1：只抓不移动） ---------- */
/**
 * 递归收集候选：115 里是「分类目录 → 番号目录/文件」的多层结构
 * （如 /片片/完成/日本/4K/SSIS-698/xxx.mp4），所以要往下走几层。
 * 遇到名字里带番号的目录/文件就收下，不带就继续递归（最多 maxDepth 层）。
 */
async function cmdKind() {
  if (!KIND || !KIND_LABEL[KIND]) throw new Error(`--kind 必须是 movie/tv/av/west 之一，收到: ${KIND || '(空)'}`);
  const cfg = await loadConfig();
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