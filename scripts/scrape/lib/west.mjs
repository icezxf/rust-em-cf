/** 欧美（west）刮削：StashDB 主源 + TPDB 暂不接；流程复用 organizeOne / image-ops */
import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_VIDEO_EXT } from '../../lib/media-ext.mjs';
import { collectCandidates } from './av.mjs';
import { configureStashDB, stashDbReady, findByName, findByOshash } from './stashdb.mjs';

const cleanTitle = (name) => String(name || '')
  .replace(/\.[a-z0-9]+$/i, '')
  .replace(/[._]+/g, ' ')
  .replace(/\b(19|20)\d{2}\b.*$/, '')
  .replace(/\b(2160p|1080p|720p|4k|uhd|web[- ]?dl|bluray|remux|x264|x265|hevc|aac|dts)\b.*$/i, '')
  .replace(/\s{2,}/g, ' ')
  .trim();

export async function scrapeWest(ctx, drive, _dirs, _direct, limit, pathCfg = {}, preCands = null) {
  let sources = {};
  try { sources = ctx.loadConfig().sources || {}; } catch { /* ignore */ }
  const st = sources.stashdb || {};
  configureStashDB({ endpoint: st.endpoint || 'https://stashdb.org/graphql', key: st.key || '' });
  if (!stashDbReady()) { console.log('[west] 未配置 StashDB API Key（刮削 → 欧美 → 数据源）'); return; }

  let cands = [];
  if (preCands) {
    cands = preCands.slice(0, limit).map((c) => ({ name: c.name, id: c.fid || c.id, fid: c.fid || c.id, isDir: c.isDir, handle: c.handle, parentId: c.parentId, code: c.code || '' }));
    console.log(`[west] 复用 plan 候选 ${cands.length} 个`);
  } else {
    const cid = await drive.resolveDir(pathCfg.source || ctx.sourceOverride);
    const r = await collectCandidates(drive, cid, { limit });
    cands = r.out;
    console.log(`[west] 扫了 ${r.scanned} 项，找到 ${cands.length} 个候选`);
  }

  const previewDir = ctx.scrapeAbs('preview');
  fs.mkdirSync(previewDir, { recursive: true });
  const report = [];
  const dbRows = [];
  for (const c of cands) {
    const row = { kind: 'west', name: c.name, fid: c.fid, isDir: c.isDir, code: c.code || '', matched: false };
    try {
      // 直链只取一次：ffprobe 与 oshash 并行
      let directUrl = '';
      if (!c.isDir && typeof drive.directUrl === 'function') {
        try { directUrl = await drive.directUrl(c.id || c.fid); } catch { directUrl = ''; }
      }
      let probePromise = null;
      if (directUrl && typeof ctx.probeAndBuild === 'function') {
        probePromise = ctx.probeAndBuild(drive, c.id || c.fid, c.name, directUrl).catch(() => null);
      }
      let oshash = '';
      let dirInside = null;
      let meta = null;
      try {
        const { computeOshash } = await import('./oshash.mjs');
        // ① 源目录里的 oshash-*.txt 旁挂（最快）
        if (c.isDir && typeof drive.listDir === 'function') {
          dirInside = await drive.listDir(c.handle || c.id).catch(() => []);
          const f = dirInside.find((x) => !x.isDir && /^oshash-([0-9a-f]{8,16})\.txt$/i.test(x.name));
          if (f) oshash = (f.name.match(/^oshash-([0-9a-f]+)\.txt$/i) || [])[1] || '';
        }
        // ② 探测时顺手算的 oshash（同一份头尾字节，不额外请求）
        if (!oshash && probePromise) {
          const pr = await probePromise.catch(() => null);
          if (pr && pr.oshash) oshash = pr.oshash;
        }
        // ③ 兜底：自己取头尾算（统一走 mediainfo 的实现）
        if (!oshash) {
          if (c.isDir && dirInside && typeof drive.directUrl === 'function') {
            const vid = dirInside.find((x) => !x.isDir && SOURCE_VIDEO_EXT.has(path.extname(x.name).toLowerCase()));
            if (vid) oshash = await computeOshash(await drive.directUrl(vid.id || vid.fid), Number(vid.size) || 0, { userAgent: drive.userAgent || '' });
          } else if (directUrl) {
            oshash = await computeOshash(directUrl, Number(c.size) || 0, { userAgent: drive.userAgent || '' });
          }
        }
        if (oshash) {
          meta = await findByOshash(oshash);
          if (meta) { meta.oshash = oshash; console.log(`     · StashDB 指纹命中：${oshash}`); }
        }
      } catch { /* ignore */ }
      // QMS 只认 oshash（FindSceneByOshash），未命中就报错。
      // 我们保留标题兜底（有些源没有 oshash 旁挂、directUrl 也取不到），
      // 但必须显式告警——标题兜底在欧美命名混乱时容易错配。
      if (!meta) {
        console.log('     ⚠ 指纹未命中，退回标题匹配（QMS 不做这步，可能有错配风险）');
        meta = await findByName(cleanTitle(c.name)).catch(() => null);
      }
      if (!meta) { row.error = '识别失败（指纹/标题均未命中）'; report.push(row); console.log(`   ✗ ${c.name}`); continue; }

      // QMS：StashDB 命中后用 TPDB 补 poster/rating/plot/studio（面板配 key 才启用）
      const tpdbCfg = sources.tpdb || {};
      if (tpdbCfg.key && oshash) {
        try {
          const { tpdbPatch, applyPatch } = await import('./tpdb.mjs');
          const patch = await tpdbPatch(oshash, { key: tpdbCfg.key, endpoint: tpdbCfg.endpoint });
          if (patch) { applyPatch(meta, patch); console.log('     · TPDB 补丁已应用'); }
        } catch { /* 失败只告警不中断 */ }
      }

      meta.year = String(meta.date || '').slice(0, 4);
      Object.assign(row, { matched: true, title: meta.title, date: meta.date, rating: meta.rating, actors: meta.actors.length, tags: meta.tags.length, poster: !!meta.poster });
        // ===== QMS 后处理：演员过滤 → 共演进 genres/series → 特殊标签 → 缺失检查 =====
        {
          const avm = await import('./av-meta.mjs');
          // QMS SceneToResult：按 performer.gender 跳过 MALE（保留 FEMALE/TRANSGENDER_* 等）。
          // 只有拿不到 gender 的老数据才退回「日本男优名单」过滤。
          const withGender = (meta.actors || []).filter((a) => a && a.gender);
          if (withGender.length) {
            meta.actors = (meta.actors || []).filter((a) => String(a.gender || '').toUpperCase() !== 'MALE');
          } else {
            meta.actors = avm.filterFemaleActors(meta.actors);
          }
          avm.applyEnsembleTag(meta);
          avm.detectExtraTags(meta, pathCfg.source || '');
          // QMS 欧美不走日文字典；翻译默认关闭（按用户取舍）
          const missing = avm.checkMetadataMissing(meta);
          if (missing.soft.length) console.log(`     ! 元数据软缺失：${missing.soft.join(',')}（可用 TPDB/JavDB 补）`);
          if (missing.fatal.length) {
            // QMS pauseMediaWithWarnings：致命缺失 → paused 不整理
            row.paused = true;
            row.missingFields = missing.fatal.join(',') + (missing.soft.length ? ` (+${missing.soft.join(',')})` : '');
            console.log(`     ! 元数据缺失：${missing.all.join(',')}（标记 paused 并跳过整理）`);
          }
        }
      if (pathCfg.actorSets && meta.actors && meta.actors.length) {
        const names = meta.actors.map((a) => (typeof a === 'string' ? a : a && a.name)).filter(Boolean);
        meta.sets = (names.length >= 2 ? ['共演'] : []).concat(names);
      }
      const xml = ctx.buildNfo(meta, { root: 'movie', dateAdded: new Date().toISOString().replace('T', ' ').slice(0, 19) });
      fs.writeFileSync(path.join(previewDir, `${(meta.sceneId || meta.code || 'west').slice(0, 40)}.nfo`), xml);
      row.folderPreview = String(pathCfg.folderTemplate || '{resolution}/{actors}/{title}').replace(/\{resolution\}/g, meta.resolution || '').replace(/\{actors?\}/g, (meta.actors||[]).map(a=>typeof a==='string'?a:(a&&a.name)||'').filter(Boolean).slice(0,3).join(', ')).replace(/\{code\}/g, meta.code || '').replace(/\{title\}/g, meta.title || '').replace(/\{year\}/g, String(meta.date || '').slice(0, 4)).replace(/\{studio\}/g, meta.studio || '');
      dbRows.push({ srcId: c.fid || c.id, name: c.name, srcPath: pathCfg.source, meta, folderName: row.folderPreview });

      const mode = String(pathCfg.mode || ctx.mode || 'all').toLowerCase();
      if (row.paused) {
        console.log(`     ⏸ 元数据致命缺失，跳过整理（QMS paused）`);
      } else if (mode === 'all') {
        const art = await ctx.downloadArtwork(meta, { stillsMax: pathCfg.stillsMax || 0 });
            // ===== QMS 图片分类：按宽高重挑 poster/fanart/thumb（覆盖 downloadArtwork 的粗分） =====
            try {
              const avm = await import('./av-meta.mjs');
              const pool = (meta.images && meta.images.length ? meta.images.slice(1) : []);
              if (pool.length) {
                const cls = await avm.classifyImages(pool, ctx.fetchImage || (async () => null));
                if (cls.poster) art.poster = cls.poster;
                if (cls.fanart) art.fanart = cls.fanart;
                if (cls.thumb) art.thumb = cls.thumb;
              }
            } catch { /* 分类失败用原图 */ }
        let probeHeight = 0;
        if (probePromise) {
          const mi = await probePromise;
          if (mi) {
            art.mediainfo = JSON.stringify(mi, null, 2);
            const ms = (Array.isArray(mi) ? mi[0]?.MediaSourceInfo || mi[0] : mi) || {};
            const streams = ms.MediaStreams || [];
            const v = streams.find((x) => String(x?.Type || '').toLowerCase() === 'video');
            probeHeight = Number(v?.Height) || 0;
            const subs = streams.filter((x) => String(x?.Type || '').toLowerCase() === 'subtitle');
            probeSubCount = subs.length;
            probeSubZh = subs.some((x) => /chi|zho|zh|\u4e2d/i.test(String(x?.Language || x?.DisplayLanguage || x?.Title || '')));
          }
        }
        try {
          const { cropPosterFromFanart, addBadges, resolutionBadge, resizeToMin } = await import('./image-ops.mjs');
          if (!art.poster && art.fanart) {
            const cropped = await cropPosterFromFanart(art.fanart);
            if (cropped) art.poster = cropped;
          }
          if (art.poster) {
            art.poster = await resizeToMin(art.poster);
            const labels = [];
            meta.resolution = resolutionBadge(probeHeight) || (probeHeight ? `${probeHeight}p` : '');
            const res = resolutionBadge(probeHeight);
            if (res) labels.push(res);
            if (labels.length) art.poster = await addBadges(art.poster, labels);
          }
        } catch { /* ignore */ }
        // QMS 欧美默认：目录/文件都用 Code（studio-日期 / 官方番号），不是标题
        const pcfg = { ...pathCfg, folderTemplate: pathCfg.folderTemplate || '{resolution}/{actors}/{title}', fileTemplate: pathCfg.fileTemplate || '{title}' };
        const org = await ctx.organizeOne(drive, pcfg, { ...c, kind: 'west' }, meta, xml, art.poster, art);
        row.status = org.ok ? 'moved' : 'failed';
        row.destPath = org.destPath;
        row.message = org.message;
        console.log(`     → 整理：${org.ok ? '✓ ' + org.destPath : '✗ ' + org.message}`);
        if (org.ok && pathCfg.cleanupSource && !ctx.dryRun && c.isDir && (c.handle || c.id)) {
          const rootId = await ctx.sourceRootId(drive, pathCfg.source);
          await ctx.removeSourceDirOnce(drive, c.handle || c.id, rootId, org.destPath);
        }
        if (org.ok && org.finalId && meta.oshash && (drive.capabilities || {}).upload) {
          try { await drive.upload(org.finalId, `oshash-${meta.oshash}.txt`, Buffer.from(meta.oshash, 'utf8')); } catch { /* ignore */ }
        }
      } else {
        row.status = 'scraped';
      }
    } catch (e) { row.error = e.message; row.status = 'failed'; }
    report.push(row);
    console.log(`   ${row.matched ? '✓' : '✗'} ${String(c.name).slice(0, 40)}${row.matched ? ` | ${String(row.title).slice(0, 30)}` : ''}`);
  }

  ctx.upsertItems((pathCfg && pathCfg.driver) || '115', (pathCfg && pathCfg.id) || '', 'west', dbRows);
  fs.writeFileSync(path.join(ctx.ROOT, 'scrape-report-west.json'), JSON.stringify({ at: Date.now(), kind: 'west', dryRun: ctx.dryRun, report }, null, 2));
  ctx.writeRecords('west', (pathCfg && pathCfg.driver) || '115', report, (pathCfg && pathCfg.id) || '', 'b' + Date.now());
  const ok = report.filter((r) => r.matched).length;
  console.log(`\n[west] 抓取结果：${ok}/${report.length} 命中`);
}
