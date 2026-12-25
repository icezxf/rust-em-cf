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
import { parseName, seasonFromName, hasExplicitSeason, isSeasonDirName } from './lib/title.mjs';
import crypto from 'node:crypto';
import { scrapeAbs } from '../lib/paths.mjs';
import { d1Query as d1QueryShared, q2 } from '../lib/d1.mjs';
import { ROOT, SOURCE_OVERRIDE, DRIVER_OVERRIDE, LIMIT, USEPLAN, KIND, setKind, DRY_RUN, FORCE, CACHE_DAYS, MAX_ATTEMPTS, CONCURRENCY, PATH_IDS, KIND_LABEL, argEq, flag } from './lib/cli.mjs';
import { organizeOne } from './lib/organize.mjs';
import { SOURCE_VIDEO_EXT } from '../lib/media-ext.mjs';
import { buildSeasonNfo, buildNfo } from './lib/nfo.mjs';
import { removeSourceDirOnce, sweepNoVideoDirs } from '../lib/cleanup.mjs';
import { showAssetEntries } from '../lib/show-art.mjs';
import { scrapeAv } from './lib/av.mjs';
import { scrapeWest } from './lib/west.mjs';
import { ensureDir, errText, countVideo, mapLimit, buildPlayUrl, fetchImage, probeAndBuild, downloadArtwork, writeStrmFile, writeShowArt, sourceRootId, passFilters, secondaryDir, mediaTree, accountSegment } from './lib/ops.mjs';
import { scrapeMovieTv, scrapeInPlace, upsertItems, writeRecords, loadCachedMeta } from './lib/movie-tv.mjs';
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
  // 115 的 token 必须按「这条路径自己的账号」取：
  // 驱动构造只认 env（V115_ACCESS_TOKEN / V115_ACCOUNT），而 CI 一次加载的 token
  // 属于某一个账号。多账号配置下若沿用环境里那个账号，就会用 A 的 token 去操作 B 的盘
  // （跨账号写操作 + 1 QPS 实际被两个账号同时打）。这里按需从 D1 换出对应账号的凭据。
  if (kind === '115') {
    const want = String(driverCfg.account || process.env.V115_ACCOUNT || process.env.SYNC_ACCOUNT || '').trim();
    const cur = String(process.env.V115_ACCOUNT || process.env.SYNC_ACCOUNT || '').trim();
    // 两种情况都要回 D1 取：①账号不一致（多账号串用）②账号一致但环境里没有 token
    if (want && (want !== cur || !process.env.V115_ACCESS_TOKEN)) {
      try {
        const rows = await d1Query(
          `SELECT credentials FROM drive_accounts WHERE driver='115' AND name='${want.replace(/'/g, "''")}' LIMIT 1`,
        );
        const cred = rows.length ? JSON.parse(rows[0].credentials) : null;
        if (cred && cred.access_token) {
          extra = {
            env: {
              ...process.env,
              V115_ACCESS_TOKEN: cred.access_token,
              V115_REFRESH_TOKEN: cred.refresh_token || '',
              V115_UID: cred.uid || '',
              V115_APPID: cred.app_id || cred.appid || '100197303',
              V115_ACCOUNT: want,
              SYNC_ACCOUNT: want,
            },
          };
        } else {
          throw new Error(`115 账号「${want}」在 D1 里没有可用 token`);
        }
      } catch (e) {
        if (/没有可用 token/.test(String(e && e.message))) throw e;
        /* 读库失败就让驱动用自己的 env，由它报缺账号 */
      }
    }
  }
  const drive = await openDrive(kind, {
    env: (extra.env || process.env),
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
async function collectForPlan(drive, rootHandle, kind, cap = 300) {
  const { parseName } = await import('./lib/title.mjs');
  const out = [];
  async function walk(id, depth, dirName) {
    if (out.length >= cap || depth > 4) return;
    let list = [];
    try { list = await drive.listDir(id); } catch { return; }
    // 季目录名不作剧名（避免 "Season" → "Open Season"，同 movie-tv.walk）
    const dp = dirName && !isSeasonDirName(dirName) ? parseName(dirName, { kind }) : null;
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
async function cmdKind(kind = KIND) {
  if (!kind || !KIND_LABEL[kind]) throw new Error(`--kind 必须是 movie/tv/av/west 之一，收到: ${kind || '(空)'}`);
  // all 模式循环时同步更新全局 KIND（各子模块 import 的是活绑定）：
  // 否则子模块里的 KIND 一直是 "all"，buildNames/findTitle 会把影视剧当 AV 命名成演员名。
  setKind(kind);
  const cfg = await loadConfig();
  // 同一类可以有多条路径（例如「日本」和「日本vr」都是 av）：
  // 以前用 find() 只跑第一条，另一条永远刮不到（2026-12-09 实录：VR 路径里 4 个文件被整批漏掉）
  const targets = cfg.paths.filter((x) => x.kind === kind && x.enabled && (!PATH_IDS.length || PATH_IDS.includes(x.id)));
  if (!targets.length) { console.log(`[${kind}] 没有启用的路径，跳过`); return; }
  for (const p of targets) {
    console.log(`\n[${kind}] ── 路径 ${p.name || p.id} ──`);
    try { await runKindPath(p, cfg, kind); }
    catch (e) { console.log(`[${kind}] ${p.name || p.id} 处理失败：${(e.message || '').slice(0, 90)}`); }
  }
  return;
}
/** 处理单条路径（cmdKind 对同类路径逐条调用） */
async function runKindPath(p, cfg, kind = KIND) {
  const driverKind = String(p.driver || '115').toLowerCase();
  console.log(`[${kind}] 驱动=${driverKind} 源=${p.source} 目标=${p.dest || '(未设)'}`);
  try {
    await withDrive(async (drive) => {
      const caps = drive.capabilities || {};
      if (!caps.list) { console.log(`[${kind}] ${driverKind} 不支持列目录，跳过`); return; }
      if (!caps.move) console.log(`[${kind}] ⚠ ${driverKind} 不支持移动/上传，本次只做识别+抓取（不改动网盘）`);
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
      console.log(`[${kind}] 源目录：${dirs.length} 个子目录 / ${direct.length} 个散落视频`);
      if (kind === 'av') {
        try {
          await scrapeAv({
            kind: kind, dryRun: DRY_RUN, ROOT, sourceOverride: SOURCE_OVERRIDE,
            loadConfig, scrapeAbs, buildNfo: (m, o) => buildNfo(m, o), downloadArtwork, fetchImage,
            probeAndBuild, organizeOne, scrapeInPlace, upsertItems, writeRecords,
            sourceRootId, removeSourceDirOnce,
          }, drive, LIMIT, p, preCands);
        } finally {
          // AV 也要跑收尾清理（QMS 每次扫描都跑 cleanupSourceDir；之前 AV 分支直接 return 漏掉了）。
          // 放 finally：整理已成功但后面 D1 写失败扔异常时，源里的空目录也必须清掉
          // （2026-12-17 实测：S SNI-658 整理完，D1 报 SQLITE_TOOBIG → 收尾清理被跳过，空目录残留）。
          if (p && p.cleanupSource !== false && !DRY_RUN) {
            await sweepNoVideoDirs(drive, p.source).catch(() => 0);
          }
        }
        return;
      }
      if (kind === 'west') {
        try {
          await scrapeWest({
            kind: kind, dryRun: DRY_RUN, ROOT, sourceOverride: SOURCE_OVERRIDE,
            loadConfig, scrapeAbs, buildNfo: (m, o) => buildNfo(m, o), downloadArtwork, fetchImage,
            probeAndBuild, organizeOne, scrapeInPlace, upsertItems, writeRecords,
            sourceRootId, removeSourceDirOnce,
          }, drive, dirs, direct, LIMIT, p, preCands);
        } finally {
          if (p && p.cleanupSource !== false && !DRY_RUN) {
            await sweepNoVideoDirs(drive, p.source).catch(() => 0);
          }
        }
        return;
      }
      if (kind === 'movie' || kind === 'tv') {
        await scrapeMovieTv(drive, cid, LIMIT, p, cfg, preCands);
        return;
      }
      const vids = direct;
      console.log(`[${kind}] 直接子项里 ${vids.length} 个视频，前 5 个：`);
      for (const v of vids.slice(0, 5)) console.log(`   - ${v.name}  (fid=${v.fid})`);
      if (dirs.length) console.log(`[${kind}] 还有 ${dirs.length} 个子目录（该类未实现抓取）`);
    }, p);
  } catch (e) {
    // 这个 catch 包住整个刮削链路（列目录/探测/整理/D1 写入都可能在这里抛），
    // 旧文案一律说「网盘未就绪」会误导——实测 D1 SQLITE_TOOBIG 也被报成网盘问题。
    console.log(`[${kind}] 本条路径处理失败（含网盘/D1/整理）：${e.message}`);
  }
  console.log(`\n[${kind}] 本批完成：识别 / 元数据 / NFO / 移动 / strm 已按配置执行。`);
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
    if (KIND === 'all') {
      // workflow 的 shard fallback 会传 --kind=all（plan 没候选时）；以前直接报错
      // 「--kind 必须是 movie/tv/av/west 之一」，让整次刮削 job 失败。
      // 现在按 4 类依次跑（同类路径仍串行，115 QPS=1 不破）。
      for (const k of Object.keys(KIND_LABEL)) await cmdKind(k);
      return;
    }
    if (KIND) return await cmdKind();
    console.error('用法: node scripts/scrape/run.mjs --plan | --kind=movie|tv|av|west | --publish');
    process.exit(1);
  } catch (e) {
    console.error('失败:', e.message);
    process.exit(1);
  }
})();