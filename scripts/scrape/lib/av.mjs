/** 日系 / 欧美 AV 刮削流水线（独立模块：影视 TMDB 流程在 run.mjs，互不影响） */
import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_VIDEO_EXT } from '../../lib/media-ext.mjs';
import { fetchDmmPoster, fetchDmmFanart, fetchDmmPreviews } from './image-ops.mjs';

/** AV：厂商官网封面兜底（仅 VR，QMS 同策略）——排除聚合站，抓 og:image */
async function fetchOfficialPoster(urls = []) {
  const AGG = /(dmm\.co\.jp|r18\.dev|javdb|javbus|jav321|javlibrary|avmoo|supjav|searcherotic|metatube|av-wiki|javstash)/i;
  const list = (urls || []).filter((u) => /^https?:\/\//i.test(u) && !AGG.test(u)).slice(0, 3);
  for (const page of list) {
    try {
      const r = await fetch(page, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.google.com/' }, signal: AbortSignal.timeout(20000), redirect: 'follow' });
      if (!r.ok) continue;
      const html = await r.text();
      const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)
        || html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i);
      const img = m ? new URL(m[1], page).toString() : '';
      if (!img) continue;
      const ir = await fetch(img, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: page }, signal: AbortSignal.timeout(20000) });
      if (!ir.ok) continue;
      const buf = Buffer.from(await ir.arrayBuffer());
      if (buf.length > 30 * 1024 && buf[0] === 0xff && buf[1] === 0xd8) return buf;
    } catch { /* 试下一个 */ }
  }
  return null;
}


/** AV 封面兜底：DMM ps.jpg / jp-1.jpg（VR 优先竖版 jp-1） */
function previewFolder(cfg, meta) {
  const tpl = String(cfg.folderTemplate || cfg.naming || '{resolution}/{actors}/{code}').trim();
  const names = (meta.actors || []).map((a) => (typeof a === 'string' ? a : (a && a.name) || '')).filter(Boolean);
  const actorText = names.length >= 3 ? '多人演员' : names.join(', ');
  return tpl
    .replace(/\{resolution\}/g, meta.resolution || '')
    .replace(/\{actors?\}/g, actorText)
    .replace(/\{code\}/g, meta.code || '')
    .replace(/\{title\}/g, meta.title || '')
    .replace(/\{year\}/g, meta.date ? String(meta.date).slice(0, 4) : '')
    .replace(/\{studio\}/g, meta.studio || '')
    .replace(/[\\:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim() || meta.code || '';
}


export async function collectCandidates(drive, rootCid, { limit = 5, maxDepth = 4 } = {}) {
  const { extractCode } = await import('./code.mjs');
  const out = [];
  let scanned = 0;

  async function walk(cid, depth) {
    if (out.length >= limit || depth > maxDepth) return;
    const list = await drive.listDir(cid);
    scanned += list.length;
    // QMS 同款：源目录里可能有 oshash-<hash>.txt，直接用它，省掉重新读文件
    const oshFile = list.find((x) => !x.isDir && /^oshash-[0-9a-f]{8,16}\.txt$/i.test(x.name));
    const dirHash = oshFile ? (oshFile.name.match(/^oshash-([0-9a-f]+)\.txt$/i) || [])[1] || '' : '';

    // 先看目录名 / 文件名里有没有番号
    // QMS 分组：同一父目录、同一番号的多段文件（cd1/cd2）合成一个候选
    const grouped = new Map();
    for (const e of list) {
      if (e.isDir) {
        const code = extractCode(e.name);
        if (code && out.length < limit) {
          // 目录候选也要找 oshash 旁挂（之前固定给空串，导致 NFO 缺 <uniqueid type=oshash>）
          let dirSidecarHash = '';
          try {
            const kids = await drive.listDir(e.handle || e.fid || e.id);
            const f = (kids || []).find((x2) => !x2.isDir && /^oshash-[0-9a-f]{8,16}\.txt$/i.test(x2.name));
            if (f) dirSidecarHash = (f.name.match(/^oshash-([0-9a-f]+)\.txt$/i) || [])[1] || '';
          } catch { /* 列失败就当没有 */ }
          out.push({ code, name: e.name, fid: e.fid || e.id, id: e.fid || e.id, handle: e.handle || (e.fid || e.id), isDir: true, depth, parentId: cid, oshash: dirSidecarHash });
        }
        continue;
      }
      if (!SOURCE_VIDEO_EXT.has(path.extname(e.name).toLowerCase())) continue;
      const code = extractCode(e.name);
      if (!code) continue;
      const key = `${cid}|${code}`;
      if (!grouped.has(key)) grouped.set(key, { code, name: e.name, fid: e.fid || e.id, id: e.fid || e.id, isDir: false, depth, parentId: cid, oshash: dirHash, files: [] });
      grouped.get(key).files.push({ id: e.fid || e.id, fid: e.fid || e.id, name: e.name });
    }
    for (const g of grouped.values()) {
      if (out.length >= limit) break;
      if (g.files.length > 1) g.files.sort((a, b) => a.name.localeCompare(b.name));
      out.push(g);
    }
    if (out.length >= limit) return;

    // 没有番号的目录继续往里走
    for (const e of list) {
      if (out.length >= limit) return;
      if (!e.isDir || extractCode(e.name)) continue;
      if (!e.handle) continue;      // 驱动没给子目录 handle（如 139）就停止递归
      await walk(e.handle, depth + 1);
    }
  }

  await walk(rootCid, 0);
  return { out, scanned };
}


export async function scrapeAv(ctx, drive, limit, pathCfg = {}, preCands = null) {
  // JavStash 密钥优先用页面里存的那份（scrape_config.sources.javstash），不依赖仓库 secret
  let sources = {};
  try {
    const all = ctx.loadConfig();
    sources = all.sources || {};
    const jk = (sources.javstash || {}).key || '';
    if (jk) process.env.JAVSTASH_API_KEY = jk;
  } catch { /* 忽略 */ }
  const { findByCode } = await import('./javstash.mjs');
  const { buildNfo } = await import('./nfo.mjs');
  // 样本/预告片不当作正片候选（QMS 同样过滤）
  const isSample = (name) => /(?:^|[\s._-])(?:sample|trailer|预告|特典|映像特典)(?:[\s._-]|$)/i.test(String(name || ''));
  const previewDir = ctx.scrapeAbs('preview');
  fs.mkdirSync(previewDir, { recursive: true });
  let cands; let scanned = 0;
  if (preCands) {
    cands = preCands.slice(0, limit).map((c) => ({ code: c.code || '', name: c.name, fid: c.fid || c.id, id: c.fid || c.id, isDir: c.isDir, handle: c.handle, parentId: c.parentId }));
    console.log(`[av] 复用 plan 候选 ${cands.length} 个（不列目录）`);
  } else {
    const cid = await drive.resolveDir(pathCfg.source || ctx.sourceOverride);
    const r = await collectCandidates(drive, cid, { limit });
    cands = r.out; scanned = r.scanned;
    console.log(`[av] 递归扫了 ${scanned} 项，找到 ${cands.length} 个带番号的候选（上限 ${limit}）`);
  }

  const report = [];
  const dbRowsAv = [];
  let skippedNoActor = 0;
  for (const c of cands) {
    if (isSample(c.name)) { console.log(`   - 跳过样本/预告：${c.name}`); continue; }
    const row = { kind: 'av', name: c.name, fid: c.fid, isDir: c.isDir, depth: c.depth, code: c.code, matched: false };
    try {
      let meta = null;
      let oshash = String(c.oshash || '');
      let dirInside = null;   // 目录候选的列表，后面用来判断外挂字幕（不加额外请求）
      // 文件候选：直链只取一次；ffprobe 与 oshash 并行跑
      let probePromise = null;
      let earlyProbeJson = '';   // 早期探测结果（分辨率/oshash），后面交给 art2.mediainfo
      let directUrl = '';
      if (!c.isDir && typeof drive.directUrl === 'function') {
        try { directUrl = await drive.directUrl(c.id || c.fid); } catch { directUrl = ''; }
      }
      if (!c.isDir && directUrl && typeof ctx.probeAndBuild === 'function') {
        try { probePromise = ctx.probeAndBuild(drive, c.id || c.fid, c.name, directUrl).catch(() => null); } catch { probePromise = null; }
      }
      try {
        const { computeOshash } = await import('./oshash.mjs');
        const { findByOshash } = await import('./javstash.mjs');
        // 目录候选：先看目录里有没有 oshash-*.txt（QMS 同款快路径）
        if (!oshash && c.isDir && typeof drive.listDir === 'function') {
          try {
            dirInside = await drive.listDir(c.handle || c.id);
            const inside = dirInside;
            const f = inside.find((x) => !x.isDir && /^oshash-([0-9a-f]{8,16})\.txt$/i.test(x.name));
            if (f) oshash = (f.name.match(/^oshash-([0-9a-f]+)\.txt$/i) || [])[1] || '';
            // 没有旁挂文件：直接拿目录里的第一个视频算指纹（比按目录名猜番号准）
            if (!oshash && typeof drive.directUrl === 'function') {
              const vid = inside.find((x) => !x.isDir && SOURCE_VIDEO_EXT.has(path.extname(x.name).toLowerCase()));
              if (vid) {
                const url = await drive.directUrl(vid.id || vid.fid);
                oshash = await computeOshash(url);
              }
            }
          } catch { /* 忽略 */ }
        }
        if (!oshash && !c.isDir && typeof drive.directUrl === 'function') {
          const url = directUrl || await drive.directUrl(c.fid || c.id);
          oshash = await computeOshash(url, Number(c.size) || 0);
        }
        if (oshash) {
          meta = await findByOshash(oshash);
          if (meta) { meta.oshash = oshash; console.log(`     · oshash 命中：${oshash}`); }
        }
      } catch { /* 忽略 */ }
      // QMS 多源：JavStash 番号 + MetaTube 都查，按 completeness/中文优先 merge 互补
      const effectiveCode = (meta && meta.code) || c.code;
      const results = [];
      if (meta) results.push(meta);
      let jMeta = null;
      try { jMeta = await findByCode(effectiveCode); } catch { /* ignore */ }
      if (jMeta) results.push(jMeta);
      if ((sources.metatube || {}).server && (sources.metatube || {}).enabled !== '0') {
        try {
          const { metatubeFind } = await import('./metatube.mjs');
          const mt = await metatubeFind(effectiveCode, sources.metatube.server);
          if (mt) { results.push(mt); console.log(`     · 来源：MetaTube（${mt.title || effectiveCode}）`); }
        } catch { /* ignore */ }
      }
      if (results.length > 1) {
        try {
          const { mergeResults } = await import('./merge.mjs');
          meta = mergeResults(results, true);
          console.log(`     · 多源合并：${results.length} 个来源`);
        } catch { meta = results[0]; }
      } else {
        meta = results[0] || null;
      }
      if (!meta) {
        // 番号去前导零再查一次（QMS stripNumberLeadingZeros 备用）
        const alt = String(effectiveCode).replace(/^0+/, '');
        if (alt && alt !== effectiveCode) {
          try { meta = await findByCode(alt); } catch { /* ignore */ }
        }
      }
      if (meta) {
        // 评分：JavDB（只补评分/票数；需面板填 Cookie）
        if (!meta.rating && (sources.javdb || {}).enabled !== '0') {   // Cookie 可选：没有也尝试（QMS 同口径）
          try {
            const { javdbRating } = await import('./javdb.mjs');
            const r = await javdbRating(meta.code || c.code, { cookie: (sources.javdb || {}).cookie || '' });
            if (r && r.rating > 0) { meta.rating = r.rating; meta.votes = r.votes; meta.ratingSource = 'javdb'; console.log(`     · JavDB 评分 ${r.rating.toFixed(1)}（${r.votes} 人）`); }
            else console.log('     ! JavDB 未取到评分（多半是 IP 被限流/需要 Cookie，NFO 会缺 <rating>）');
          } catch { /* 忽略 */ }
        }
        // 中文标题/简介：Jav8 兜底（地址固定）
        if ((!meta.plot || !meta.title) && (sources.jav8 || {}).enabled !== '0') {
          try {
            const { jav8Info } = await import('./jav8.mjs');
            const j8 = await jav8Info(meta.code || c.code);
            if (j8) {
              if (!meta.plot && j8.plot) { meta.plot = j8.plot; console.log('     · Jav8 中文简介'); }
              if (!meta.title && j8.title) meta.title = j8.title;
            }
          } catch { /* 忽略 */ }
        }
        Object.assign(row, { matched: true, title: meta.title, date: meta.date, runtime: meta.runtime, studio: meta.studio, actors: meta.actors.length, tags: meta.tags.length, poster: !!meta.poster });
        // 生成 NFO（P1 只落本地预览目录，不上传、不移动）
        // 豆瓣评分（影视类）：失败回退 TMDB
        if (ctx.kind === 'movie' || ctx.kind === 'tv') {
          try {
            const { doubanRating } = await import('./douban.mjs');
            const db = await doubanRating({ imdbId: meta.imdbId, title: meta.title });
            if (db && db.rating > 0) meta.doubanRating = db.rating;
          } catch { /* ignore */ }
        }
        // ===== QMS 后处理：演员过滤 → 共演进 genres/series → 特殊标签 → 缺失检查 =====
        {
          const avm = await import('./av-meta.mjs');
          meta.actors = avm.filterFemaleActors(meta.actors);
          avm.applyEnsembleTag(meta);
          avm.detectExtraTags(meta, pathCfg.source || '');
          // QMS 全字典：演员中文化 + 标题(c_number) + tag/series/director/studio(mapping_info) + 删除规则
          try {
            const dz = await import('./dict.mjs');
            // 演员汇总字典（actor-em 的 actor_dict.csv）运行时下载；mdcx 口径优先
            await dz.warmActorDict().catch(() => {});
            const logs = dz.applyDictionaries(meta);
            if (logs.length) console.log(`     · 字典：${logs.slice(0, 5).join('；')}`);
          } catch { /* ignore */ }
          // 演员头像兜底：JavStash 没给时用 gfriends（按日文名索引，中文名先经字典转日文）
          try {
            if (Array.isArray(meta.actors) && meta.actors.some((a) => !a.thumb)) {
              const [gf, dz2] = await Promise.all([import('./gfriends.mjs'), import('./dict.mjs')]);
              let filled = 0;
              for (const a of meta.actors) {
                if (a.thumb) continue;
                const url = await gf.avatarFor(dz2.jpCandidates(a.name));
                if (url) { a.thumb = url; filled += 1; }
              }
              if (filled) console.log(`     · 演员头像：gfriends 补 ${filled}/${meta.actors.length}`);
            }
          } catch (e) { console.log(`     ! gfriends 头像失败：${(e.message || '').slice(0, 60)}`); }
          // 中文标题/简介：QMS service.go:355-370 的顺序 —— 先 jav8 抓中文，资料仍是日文才考虑机翻
          try {
            const tr = await import('./translate.mjs');
            const needTitle = !meta.title || tr.looksJapanese(meta.title);
            const needPlot = !meta.plot || tr.looksJapanese(meta.plot);
            if (needTitle || needPlot) {
              const { fetchJav8 } = await import('./jav8.mjs');
              const j = await fetchJav8(meta.code || c.code);
              if (needTitle && j.title) { meta.title = j.title; console.log('     · jav8 中文标题：' + j.title.slice(0, 36)); }
              if (needPlot && j.plot) { meta.plot = j.plot; console.log(`     · jav8 中文简介（${[...j.plot].length} 字）`); }
              else if (needPlot) console.log('     ! jav8 未取到中文简介');
            }
            // jav8 拿不到时才机翻（翻译默认开，可用 translate=false 关掉）
            if (pathCfg.translate !== false && pathCfg.translate !== '0') {
              if (meta.plot && tr.looksJapanese(meta.plot)) {
                const zh = await tr.translateToZh(meta.plot);
                if (zh && zh !== meta.plot) { meta.plot = zh; console.log(`     · 简介机翻兜底（${zh.length} 字）`); }
              }
              if (meta.title && tr.looksJapanese(meta.title)) {
                const zh = await tr.translateToZh(meta.title);
                if (zh && zh !== meta.title) { meta.title = zh; console.log('     · 标题机翻兜底：' + zh.slice(0, 32)); }
              }
            }
          } catch (e) { console.log('     ! 中文标题/简介失败（保留原文）：' + (e.message || '').slice(0, 50)); }
          // 目录候选：整理阶段前先探测首个视频，QMS 的 {resolution} 与 oshash 都来自 ffprobe。
          // 结果写进 meta.resolution / meta.oshash，并把 mediainfo 缓存给 organizeOne（不重复探测）
          try {
            if (c.isDir && !earlyProbeJson && typeof ctx.probeAndBuild === 'function') {
              let vid = null;
              let dirId = c.handle || c.id;
              for (let depth = 0; depth < 3 && !vid; depth += 1) {
                const kids = await drive.listDir(dirId).catch(() => []);
                vid = kids.find((x) => !x.isDir && SOURCE_VIDEO_EXT.has(path.extname(x.name).toLowerCase()));
                if (vid) break;
                const sub2 = kids.find((x) => x.isDir && (x.handle || x.id));
                if (!sub2) break;
                dirId = sub2.handle || sub2.id;
              }
              if (vid) {
                const pr = await ctx.probeAndBuild(drive, vid.id || vid.fid, vid.name, '', vid.pickcode || '');
                if (pr) {
                  earlyProbeJson = JSON.stringify(pr.info, null, 2);
                  if (pr.oshash && !meta.oshash) meta.oshash = pr.oshash;
                  const ms = (Array.isArray(pr.info) ? pr.info[0] : pr.info) || {};
                  const streams = ms.MediaStreams || (ms.MediaSourceInfo && ms.MediaSourceInfo.MediaStreams) || [];
                  const v = streams.find((x) => String(x.Type || '').toLowerCase() === 'video') || {};
                  const { classifyResolution } = await import('./naming.mjs');
                  const res = classifyResolution(v.Width, v.Height);
                  if (res && !meta.resolution) { meta.resolution = res; console.log(`     · 分辨率（实测）：${res}`); }
                  if (v.Width && v.Height) { meta.videoWidth = v.Width; meta.videoHeight = v.Height; }
                  // HDR：QMS isHDRPixelFormat（10/12bit 或 smpte2084/arib-std-b67）
                  const pix = String(v.PixelFormat || '') + ' ' + String(v.ColorTransfer || '');
                  if (/10le|12le|smpte2084|arib-std-b67/i.test(pix)) meta.isHDR = true;
                  const subs = streams.filter((x) => String(x.Type || '').toLowerCase() === 'subtitle');
                  if (subs.length) meta.hasSubtitle = true;
                  if (subs.some((x) => /chi|zho|zh|中/i.test(String(x.Language || x.DisplayLanguage || x.Title || '')))) meta.hasChineseSub = true;
                  console.log(`     · oshash：${meta.oshash || '(空)'} | 字幕：${subs.length} 轨${meta.hasChineseSub ? '（含中文）' : ''}`);
                }
              }
            }
          } catch (e) { console.log(`     ! 早期探测失败：${(e.message || '').slice(0, 60)}`); }
          // QMS buildExtraTags：分辨率 / HDR / 有码·无码 / 中文字幕
          try {
            const extra = avm.buildExtraTags(meta, pathCfg);
            if (extra.length) {
              meta.tags = [...new Set([...(meta.tags || []), ...extra])];
              console.log(`     · 附加标签：${extra.join('、')}`);
            }
          } catch { /* ignore */ }
          const missing = avm.checkMetadataMissing(meta);
          if (missing.soft.length) console.log(`     ! 元数据软缺失：${missing.soft.join(',')}（可用 TPDB/JavDB 补）`);
          if (missing.fatal.length) {
            // QMS pauseMediaWithWarnings：致命缺失 → paused 不整理
            row.paused = true;
            row.missingFields = missing.fatal.join(',') + (missing.soft.length ? ` (+${missing.soft.join(',')})` : '');
            console.log(`     ! 元数据缺失：${missing.all.join(',')}（标记 paused 并跳过整理）`);
          }
        }
        // 演员合集（QMS AV NFO 口径）：>=2 人加「共演」，再给每个演员一个同名合集
        if (pathCfg.actorSets && meta.actors && meta.actors.length) {
          const names = meta.actors.map((a) => (typeof a === 'string' ? a : a && a.name)).filter(Boolean);
          meta.sets = (names.length >= 2 ? ['共演'] : []).concat(names);
        }
        const xml = ctx.buildNfo(meta, { root: ctx.kind === 'tv' ? 'tvshow' : 'movie',
          dateAdded: new Date().toISOString().replace('T', ' ').slice(0, 19),
          namedSeasons: ctx.kind === 'tv' ? [{ number: Number(meta.season) || 1, name: `Season ${Number(meta.season) || 1}` }] : [] });
        const file = path.join(previewDir, `${meta.code}.nfo`);
        fs.writeFileSync(file, xml);
        row.nfoPreview = path.relative(ctx.ROOT, file);
        row.posterUrl = meta.poster || '';
        row.folderPreview = previewFolder(pathCfg, meta);
        dbRowsAv.push({ srcId: c.fid || c.id, name: c.name, srcPath: pathCfg.source, meta, folderName: row.folderPreview });

        if (pathCfg.skipNoAvatar && (!meta.actors || !meta.actors.length || !meta.actors.some((a) => (typeof a === 'string' ? false : Boolean(a && a.thumb))))) {
          skippedNoActor++;
          row.error = '无演员信息，按设置跳过';
          report.push(row);
          console.log(`   - 跳过 ${c.code}：没有演员头像（过滤无头像演员）`);
          continue;
        }
        const mode = String(pathCfg.mode || ctx.mode || 'all').toLowerCase();
        if (row.paused) {
          console.log(`     ⏸ 元数据致命缺失，跳过整理（QMS paused）`);
        } else if (mode === 'all') {
          try {
            const art2 = await ctx.downloadArtwork(meta, { stillsMax: pathCfg.stillsMax || 0 });
            // 复用早期探测（拿分辨率/oshash 那次），避免 organizeOne 再探测一遍
            if (!art2.mediainfo && earlyProbeJson) art2.mediainfo = earlyProbeJson;
            // ===== QMS 图片分类：按宽高重挑 poster/fanart/thumb（覆盖 downloadArtwork 的粗分） =====
            try {
              const avm = await import('./av-meta.mjs');
              // 先校验 downloadArtwork 给的初始 poster：不满足「竖版且宽>=500」就丢掉，
              // 否则它会挡住后面的 DMM 兜底与 fanart 裁剪，最后被放大成糊图
              try {
                const { isUsablePoster } = await import('./image-ops.mjs');
                if (art2.poster && !(await isUsablePoster(art2.poster))) {
                  const dim = await import('sharp').then((m) => m.default(art2.poster).metadata()).catch(() => null);
                  console.log(`     · 初始 poster 不可用（${dim ? dim.width + 'x' + dim.height : '尺寸未知'}），丢弃后走兜底`);
                  art2.poster = null;
                }
              } catch { /* 校验失败按可用处理 */ }
              // QMS ImageCandidates = 各源 Poster+Fanart 的并集（不跳过第一张；
              // 之前用 slice(1) 会把最好的那张候选丢掉）
              const pool = (meta.images && meta.images.length)
                ? meta.images.slice()
                : [meta.poster, meta.fanart].filter(Boolean);
              if (pool.length) {
                const cls = await avm.classifyImages(pool, ctx.fetchImage || (async () => null));
                if (cls.poster) art2.poster = cls.poster;
                if (cls.fanart) art2.fanart = cls.fanart;
                if (cls.thumb) art2.thumb = cls.thumb;
              }
            } catch { /* 分类失败用原图 */ }
            // 封面兜底：JavStash 没给 poster 时走 DMM（VR 优先竖版 jp-1）
            if (!art2.poster && pathCfg.isVr === true && meta.urls && meta.urls.length) {
              const off = await fetchOfficialPoster(meta.urls);
              if (off) { art2.poster = off; console.log('     · poster 兜底：厂商官网'); }
            }
            if (!art2.poster && meta.code) {
              const fb = await fetchDmmPoster(meta.code, pathCfg.isVr === true);
              if (fb) {
                art2.poster = fb;
                console.log(`     · poster 兜底：DMM（${pathCfg.isVr ? 'jp-1' : 'ps'}）`);
                // QMS scanner.go:826-840：DMM 给了 poster 时，用同作品的 pl.jpg 替换 fanart
                const pl = await fetchDmmFanart(meta.code);
                if (pl) { art2.fanart = pl; if (!art2.thumb) art2.thumb = pl; console.log('     · fanart 替换：DMM pl.jpg'); }
              }
            }
            // 预告片：QMS 把 URL 写进 trailers/trailer.strm
            if (!art2.trailer && meta.trailer) art2.trailer = String(meta.trailer);
            // 剧照兜底：数据源没给剧照时用 DMM jp-N.jpg（QMS dmmPreviewMax=15）
            try {
              const stillWant = Number(pathCfg.stillsMax || pathCfg.stills || 15) || 0;
              if (stillWant > 0 && (!art2.stills || !art2.stills.length) && meta.code) {
                const shots = await fetchDmmPreviews(meta.code, stillWant);
                if (shots.length) {
                  art2.stills = shots;
                  console.log(`     · 剧照兜底：DMM ${shots.length} 张`);
                }
              }
            } catch { /* 剧照兜底失败不影响主流程 */ }
            // mediainfo：散落视频直接探测；目录候选留给 ctx.organizeOne 探测首个视频
            let probeHeight = 0;
            let probeSubCount = 0;
            let probeSubZh = false;
            try {
              if (!c.isDir && probePromise) {
                const probed = await probePromise;
                const mi = probed && probed.info;
                if (probed && probed.oshash && !meta.oshash) meta.oshash = probed.oshash;
                if (mi) {
                  art2.mediainfo = JSON.stringify(mi, null, 2);
                  const ms = (Array.isArray(mi) ? mi[0]?.MediaSourceInfo || mi[0] : mi) || {};
                  const streams = ms.MediaStreams || [];
                  const v = streams.find((x) => String(x?.Type || '').toLowerCase() === 'video');
                  probeHeight = Number(v?.Height) || 0;
                  const subs = streams.filter((x) => String(x?.Type || '').toLowerCase() === 'subtitle');
                  probeSubCount = subs.length;
                  probeSubZh = subs.some((x) => /chi|zho|zh|\u4e2d/i.test(String(x?.Language || x?.DisplayLanguage || x?.Title || '')));
                }
              }
            } catch { /* ignore */ }
            // 封面后处理（QMS 口径）：普通路径缺图时从 fanart 右侧裁 2:3；再叠分辨率/标签角标
            try {
              const { cropPosterFromFanart, addBadges, resolutionBadge, resizeToMin } = await import('./image-ops.mjs');
            const resLabel = (h) => resolutionBadge(h) || (Number(h) > 0 ? `${Number(h)}p` : '');
              if (!art2.poster && art2.fanart && pathCfg.isVr !== true) {
                const cropped = await cropPosterFromFanart(art2.fanart);
                if (cropped) { art2.poster = cropped; console.log('     · poster 从 fanart 右侧裁剪'); }
              }
              if (art2.poster) {
                art2.poster = await resizeToMin(art2.poster);
                const labels = [];
                // 别把早期探测好的分辨率清掉：probeHeight 只对散落文件有值，
                // 目录候选要靠 meta.videoHeight（早期探测写入）
                const videoH = probeHeight || Number(meta.videoHeight) || 0;
                if (videoH > 0) meta.resolution = resLabel(videoH) || meta.resolution;
                const res = resolutionBadge(videoH);
                if (res) labels.push(res);
                const tagText = (meta.tags || []).join(',');
                if (/无码|無碼/i.test(tagText)) labels.push('无码');
                if (/流出/i.test(tagText)) labels.push('流出');
                if (/破解/i.test(tagText)) labels.push('破解');
                // 字幕角标：只看媒体信息里的字幕轨（有就是有，没有就是没有）
                let subCount = probeSubCount;
                let subZh = probeSubZh;
                if (!subCount && dirInside) {
                  const subs = dirInside.filter((x) => !x.isDir && /\.(srt|ass|ssa|vtt|sup|idx|sub)$/i.test(x.name));
                  subCount = subs.length;
                  subZh = subs.some((x) => /中|chs|cht|chi|zh/i.test(x.name));
                }
                if (subCount > 0) labels.push(subZh ? '中文字幕' : '字幕');
                if (labels.length) art2.poster = await addBadges(art2.poster, labels);
              }
            } catch { /* 图片处理失败不影响主流程 */ }
            if (meta && oshash) meta.oshash = oshash;
            // NFO 必须在**取图 + 裁剪 + 放大 + 角标全部跑完**之后生成，
            // 否则 art2.poster 还是空的 → <poster>/<cover> 写不出来（QMS 的产物里一定有）
            const xml2 = ctx.buildNfo(meta, {
              posterFile: art2.poster ? 'poster.jpg' : '',
              fanartFile: art2.fanart ? 'fanart.jpg' : '',
            });
            const org = await ctx.organizeOne(drive, pathCfg, { ...c, kind: ctx.kind }, meta, xml2, art2.poster, art2);
            // 把 oshash 写成源目录旁挂文件，下次直接复用（QMS scanner.go 同款）
            if (org.ok && org.finalId && meta && meta.oshash && (drive.capabilities || {}).upload) {
              try {
                // 先清掉旧的 oshash-*.txt（算法修正/重算后 hash 会变，否则目录里会堆多份）
                const olds = (await drive.listDir(org.finalId)).filter((x) => !x.isDir && /^oshash-[0-9a-f]+\.txt$/i.test(x.name) && x.name.toLowerCase() !== `oshash-${meta.oshash}.txt`.toLowerCase());
                if (olds.length) await drive.remove(olds.map((x) => ({ id: x.id, parentCid: String(org.finalId) }))).catch(() => {});
                await drive.upload(org.finalId, `oshash-${meta.oshash}.txt`, Buffer.from(meta.oshash, 'utf8'));
              } catch { /* 忽略 */ }
            }
            row.status = org.ok ? 'moved' : 'failed';
            row.destPath = org.destPath;
            if (org.message) row.message = org.message;
            console.log(`     → 整理：${org.ok ? '✓ ' + org.destPath + (org.message ? '（' + org.message + '）' : '') : '✗ ' + org.message}`);
            // AV 也走和影视一致的源目录清理（无视频即删，复用 lib/cleanup.mjs）
            if (org.ok && pathCfg.cleanupSource && !ctx.dryRun) {
              // 只有目录型候选才删「它自己的源目录」；散落视频的父目录是来源根，不能删
              if (c.isDir && (c.handle || c.id)) {
                const rootId = await ctx.sourceRootId(drive, pathCfg.source);
                await ctx.removeSourceDirOnce(drive, c.handle || c.id, rootId, org.destPath);
              }
            }
          } catch (e) { row.status = 'failed'; row.error = '整理失败: ' + e.message; console.log(`     ✗ 整理失败：${e.message}`); }
        } else if (mode === 'scrape') {
          try {
            const xml3 = ctx.buildNfo(meta, {});
            const art3 = await ctx.downloadArtwork(meta, { stillsMax: pathCfg.stillsMax || 0 });
            const ip = await ctx.scrapeInPlace(drive, c.parentId, c.fid || c.id, c.name, xml3, art3);
            row.status = 'scraped';
            row.message = ip.message;
            console.log(`     → 就地刮削：${ip.ok ? '✓ ' : '✗ '}${ip.message}`);
          } catch (e) { row.status = 'scraped'; row.message = '就地写入失败: ' + e.message; }
        } else row.status = 'scraped';
      }
    } catch (e) { row.error = e.message; row.status = 'failed'; console.log(`     ✗ 处理失败：${e.message}\n${e.stack || ''}`); }
    report.push(row);
    console.log(`   ${row.matched ? '✓' : '✗'} ${row.code.padEnd(12)} ${row.name.slice(0, 34)}${row.matched ? ` | ${String(row.title).slice(0, 24)} | ${row.date} | ${row.actors} 演员` : ''}`);
  }

  const ok = report.filter((r) => r.matched).length;
  ctx.upsertItems((pathCfg && pathCfg.driver) || '115', (pathCfg && pathCfg.id) || '', ctx.kind, dbRowsAv);
  console.log(`\n[av] 抓取结果：${ok}/${report.length} 命中（dryRun=${ctx.dryRun}，不移动；NFO 已写 meta/scrape/preview/）`);
  fs.writeFileSync(path.join(ctx.ROOT, `scrape-report-${ctx.kind}.json`), JSON.stringify({ at: Date.now(), kind: ctx.kind, dryRun: ctx.dryRun, report }, null, 2));
  ctx.writeRecords(ctx.kind, (pathCfg && pathCfg.driver) || '115', report, (pathCfg && pathCfg.id) || '', 'b' + Date.now());
}

