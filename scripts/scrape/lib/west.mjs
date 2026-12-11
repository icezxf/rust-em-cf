/** 欧美（west）刮削：StashDB 主源 + TPDB 暂不接；流程复用 organizeOne / image-ops */
import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_VIDEO_EXT } from '../../lib/media-ext.mjs';
import { collectCandidates } from './av.mjs';
import { configureStashDB, stashDbReady, findByOshash } from './stashdb.mjs';

export async function scrapeWest(ctx, drive, _dirs, _direct, limit, pathCfg = {}, preCands = null) {
  let cfgAll = {};
  try { cfgAll = ctx.loadConfig() || {}; } catch { /* ignore */ }
  const sources = cfgAll.sources || {};
  let tc = { enabled: false, key: '' };
  try { tc = (await import('./translator-deepl.mjs')).readTranslateConfig(cfgAll); } catch { /* ignore */ }
  if (tc.enabled && !tc.key) console.log('[west] 翻译已开启但未配 DeepL key（数据源→translate）');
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
      let probeHeight = 0;
      let probeWidth = 0;
      let probeIsHDR = false;      // 探测出的 HDR（QMS buildExtraTags 要用）
      let probeSubZh = false;      // 探测出的中文字幕轨
      let probeSubCount = 0;       // 字幕轨数（开头探测块已算，这里保留供复用）
      try {
        const { computeOshash } = await import('./oshash.mjs');
        // ① 优先用 mediainfo 探测时同一份头尾字节算出的 oshash（QMS service_en.go 顺序：
        //    ProbeVideoByURL → pr.Oshash → 匹配）。
        //    这既省一次请求（mediainfo 本来就要），也避免旁挂过期导致错配
        //    （片子换了、旧的 oshash-*.txt 还在）。
        if (probePromise) {
          const pr = await probePromise.catch(() => null);
          if (pr && pr.oshash) oshash = pr.oshash;
          // 与日系/QMS 一致：探测不到分辨率 → 该条目暂停，不整理
          // （QMS service_en.go：if pr.Resolution == "" 直接报错）
          const msx = pr ? ((Array.isArray(pr.info) ? pr.info[0] : pr.info) || {}) : {};
          const streamsX = msx.MediaStreams || (msx.MediaSourceInfo && msx.MediaSourceInfo.MediaStreams) || [];
          const vX = streamsX.find((x) => String(x?.Type || '').toLowerCase() === 'video') || {};
          probeHeight = Number(vX.Height) || 0;
          probeWidth = Number(vX.Width) || 0;
          const pix = `${vX.PixelFormat || ''} ${vX.ColorTransfer || ''} ${vX.ColorPrimaries || ''}`;
          probeIsHDR = /10le|12le|smpte2084|arib-std-b67/i.test(pix);
          probeSubZh = streamsX.some((x) => String(x?.Type || '').toLowerCase() === 'subtitle'
            && /chi|zho|zh|中/i.test(String(x.Language || x.DisplayLanguage || x.Title || '')));
          if (!probeHeight) {
            row.status = 'paused';
            row.missingFields = 'Resolution';
            row.error = 'ffprobe 未探测到分辨率';
            report.push(row);
            console.log('     ✗ ffprobe 探测失败，未获取到分辨率 → 该条目暂停，不整理');
            continue;
          }
        }
        // ② 探测拿不到（无直链/ffprobe 失败）才用源目录的 oshash-*.txt 旁挂
        if (!oshash && c.isDir && typeof drive.listDir === 'function') {
          dirInside = await drive.listDir(c.handle || c.id).catch(() => []);
          const f = dirInside.find((x) => !x.isDir && /^oshash-([0-9a-f]{8,16})\.txt$/i.test(x.name));
          if (f) oshash = (f.name.match(/^oshash-([0-9a-f]+)\.txt$/i) || [])[1] || '';
        }
        // ③ 最后兜底：自己取头尾算（统一走 mediainfo 的实现）
        if (!oshash) {
          if (c.isDir && dirInside && typeof drive.directUrl === 'function') {
            const vid = dirInside.find((x) => !x.isDir && SOURCE_VIDEO_EXT.has(path.extname(x.name).toLowerCase()));
            if (vid) oshash = await computeOshash(await drive.directUrl(vid.id || vid.fid), Number(vid.size) || 0, { userAgent: drive.userAgent || '' });
          } else if (directUrl) {
            oshash = await computeOshash(directUrl, Number(c.size) || 0, { userAgent: drive.userAgent || '' });
          }
        }
        if (oshash) {
          try {
            meta = await findByOshash(oshash);
            if (meta) { meta.oshash = oshash; console.log(`     · StashDB 指纹命中：${oshash}`); }
            else console.log(`     ! StashDB 未收录该指纹：${oshash}`);
          } catch (e) {
            row.error = `StashDB 查询失败：${String(e.message || e).slice(0, 80)}`;
            console.log(`     ! ${row.error}`);
          }
        }
      } catch (e) { console.log(`     ! 探测/指纹异常：${String(e.message || e).slice(0, 80)}`); }
      // 严格对齐 QMS：只认 oshash（FindSceneByOshash），不做标题兜底 —— 欧美命名混乱，
      // 标题匹配容易错配（匹配到别的片子比不匹配更糟）。未命中就记为失败，留待人工处理。
      if (!meta) { if (!row.error) row.error = '识别失败（StashDB 未命中该 oshash 或指纹不可用）'; report.push(row); console.log(`   ✗ ${c.name}（${row.error}）`); continue; }

      // QMS：StashDB 命中后用 TPDB 补 poster/rating/plot/studio（面板配 key 才启用）
      const tpdbCfg = sources.tpdb || {};
      if (tpdbCfg.key && oshash) {
        try {
          const { tpdbPatch, applyPatch } = await import('./tpdb.mjs');
          const patch = await tpdbPatch(oshash, { key: tpdbCfg.key, endpoint: tpdbCfg.endpoint });
          if (patch) {
            applyPatch(meta, patch);
            console.log(`     · TPDB 补丁已应用${patch.background ? '（含背景图）' : ''}${patch.image ? '（含场景图）' : ''}`);
            // TPDB 的 background 是横版背景图 → 优先作为 fanart 来源
            if (meta.tpdbBackground) meta.backdrops = [meta.tpdbBackground, ...(meta.backdrops || [])];
          }
        } catch { /* 失败只告警不中断 */ }
      }

      // 批量翻译（QMS 同款）：标题+简介+标签一次深翻，演员名占位保护，翻前存原文。
      // 开关默认关闭；失败只记 warning，不中断刮削。
      if (tc.enabled && tc.key) {
        try {
          const { translateMeta } = await import('./translator-deepl.mjs');
          const tw = await translateMeta(meta, { key: tc.key, target: tc.target, sourceLang: tc.sourceLang });
          if (tw.length) { row.warnings = tw; console.log(`     ! ${tw[0]}`); }
          else console.log(`     · DeepL 批量翻译完成（标题+简介+${(meta.tags || []).length} 标签，1 次 API/批）`);
        } catch (e) { console.log(`     ! 翻译失败（不影响刮削）：${String(e.message || e).slice(0, 60)}`); }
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
      // QMS buildExtraTagsN：分辨率 / HDR / 无码 / 中文字幕 → 追加到 tags，
      // 必须在 buildNfo 之前（NFO 里要有这些 <genre>/<tag>）。照日系 av.mjs 同款。
      meta.kind = 'west';   // buildNfo 据此写 <uniqueid type="stashdb">（QMS 欧美口径）
      try {
        const avm = await import('./av-meta.mjs');
        // 分辨率判定与日系/QMS 完全统一：classifyResolution 用 max(w,h) 分级。
        // 之前欧美单独用 resolutionBadge(height)（只看高度）→ VR 左右分屏会判低一档
        // （7680x3840 的 8K VR 被算成 5K，实测出现过 -6K.mp4 被改名成 -5K.mp4）。
        const { classifyResolution } = await import('./naming.mjs');
        const resVal = classifyResolution(probeWidth, probeHeight);
        if (resVal) meta.resolution = resVal;
        if (probeIsHDR) meta.isHDR = true;
        if (probeSubZh) { meta.hasSubtitle = true; meta.hasChineseSub = true; }
        // QMS buildExtraTagsN（欧美）：ExtraTagUncensored 只在无码时加「无码」，
        // 不像日系那样「有码/无码」二选一 —— 欧美没有有码概念，过滤掉「有码」。
        const extra = avm.buildExtraTags(meta, pathCfg).filter((t) => t !== '有码');
        if (extra.length) {
          meta.tags = [...new Set([...(meta.tags || []), ...extra])];
          console.log(`     · 附加标签：${extra.join('、')}`);
        }
      } catch { /* 附加标签失败不影响主流程 */ }

      const xml = ctx.buildNfo(meta, { root: 'movie', dateAdded: new Date().toISOString().replace('T', ' ').slice(0, 19) });
      fs.writeFileSync(path.join(previewDir, `${(meta.sceneId || meta.code || 'west').slice(0, 40)}.nfo`), xml);
      row.folderPreview = String(pathCfg.folderTemplate || pathCfg.naming || '{resolution}/{actors}/{code}').replace(/\{resolution\}/g, meta.resolution || '').replace(/\{actors?\}/g, (meta.actors||[]).map(a=>typeof a==='string'?a:(a&&a.name)||'').filter(Boolean).slice(0,3).join(', ')).replace(/\{code\}/g, meta.code || '').replace(/\{title\}/g, meta.title || '').replace(/\{year\}/g, String(meta.date || '').slice(0, 4)).replace(/\{studio\}/g, meta.studio || '');
      dbRows.push({ srcId: c.fid || c.id, name: c.name, srcPath: pathCfg.source, meta, folderName: row.folderPreview });

      const mode = String(pathCfg.mode || ctx.mode || 'all').toLowerCase();
      if (row.paused) {
        console.log(`     ⏸ 元数据致命缺失，跳过整理（QMS paused）`);
      } else if (mode === 'all') {
        const art = await ctx.downloadArtwork(meta, { stillsMax: pathCfg.stillsMax || 0 });
        // 剧照：TPDB 的 image（场景图）+ StashDB 的第 2 张起图片。
        // QMS 欧美剧照只来自 StashDB scene.Images[1:]，往往为空；TPDB 的 image 能补一张。
        if ((pathCfg.stillsMax || 0) > 0 && Array.isArray(meta.extraStills) && meta.extraStills.length) {
          const want = Math.min(Number(pathCfg.stillsMax) || 0, meta.extraStills.length);
          const bufs = await Promise.all(meta.extraStills.slice(0, want).map((u) => ctx.fetchImage(u).catch(() => null)));
          for (const b of bufs) if (b && !art.stills.some((x) => x.length === b.length)) art.stills.push(b);
          if (art.stills.length) console.log(`     · 剧照：${art.stills.length} 张（含 TPDB 场景图）`);
        }
            // ===== QMS 图片分类：按宽高重挑 poster/fanart/thumb（覆盖 downloadArtwork 的粗分） =====
            try {
              const avm = await import('./av-meta.mjs');
              // QMS 欧美：候选图是**全部** scene 图片（不是 slice(1) 跳过海报）。
              // 选第一张横版当 fanart；一张横版都没有时，QMS 会拿第一张候选兜底
              // （"fanart 未找到横版图，使用兜底"）—— 之前我们直接留空，
              // 导致 StashDB 只给 1 张图的场景（很常见）完全没有 fanart。
              const pool = (meta.images && meta.images.length ? meta.images.slice() : []);
              if (pool.length) {
                const cls = await avm.classifyImages(pool, ctx.fetchImage || (async () => null));
                if (!art.poster && cls.poster) art.poster = cls.poster;
                if (cls.fanart) art.fanart = cls.fanart;
                else if (!art.fanart && cls.poster) {
                  // 兜底：用第一张候选（通常就是海报）当 fanart，QMS 同款
                  art.fanart = cls.poster;
                  console.log('     · fanart 未找到横版图，使用第一张候选兜底');
                }
                art.thumb = cls.thumb || art.fanart;   // QMS：thumbData = fanartData
              }
            } catch { /* 分类失败用原图 */ }
            // 最后兜底：完全没有候选图、但 TPDB 给了海报 → 用海报当 fanart
            // （否则成品目录缺 fanart.jpg，Emby 详情页背景空白）
            if (!art.fanart && art.poster) {
              art.fanart = art.poster;
              console.log('     · 无候选图，fanart 用海报兜底');
            }
        // probeHeight 用外层已算好的（同一次 probe，别重复 await 后覆盖）
        if (probePromise) {
          const mi = await probePromise;
          if (mi) {
            // 必须写 pr.info（Emby 的 [{MediaSourceInfo:{...}}]），不能写 probeAndBuild 整个返回值。
            // 之前写成 {info:[...], oshash:'...'} 的包装对象 → 扫描按 [{MediaSourceInfo}] 解析，
            // 读不到 MediaStreams/RunTimeTicks → Emby 里完全没有媒体信息。
            art.mediainfo = (await import('./mediainfo.mjs')).mediainfoJson(mi);
            const ms = (Array.isArray(mi) ? mi[0]?.MediaSourceInfo || mi[0] : mi) || {};
            const streams = ms.MediaStreams || [];
            const v = streams.find((x) => String(x?.Type || '').toLowerCase() === 'video');
            if (!probeHeight) probeHeight = Number(v?.Height) || 0;
            const subs = streams.filter((x) => String(x?.Type || '').toLowerCase() === 'subtitle');
            probeSubCount = subs.length;
            probeSubZh = subs.some((x) => /chi|zho|zh|\u4e2d/i.test(String(x?.Language || x?.DisplayLanguage || x?.Title || '')));
          }
        }
        try {
          const { cropPosterFromFanart, resizeToMin } = await import('./image-ops.mjs');
          if (!art.poster && art.fanart) {
            const cropped = await cropPosterFromFanart(art.fanart);
            if (cropped) art.poster = cropped;
          }
          if (art.poster) {
            art.poster = await resizeToMin(art.poster);
            // 水印：与日系完全同一套 —— 仓库里的 PNG 贴图（4k/5k/6k/7k/8k/字幕/无码/流出/破解），
            // QMS watermark.go 移植。之前欧美用的是 addBadges 画文字角标，和日系不一致。
            const { buildWatermarks, applyWatermark } = await import('./watermark.mjs');
            const wms = buildWatermarks(meta, pathCfg);
            if (wms.length) {
              const pct = Number(pathCfg.watermarkWidth) || 15;
              if (art.poster) art.poster = await applyWatermark(art.poster, wms, pct);
              if (art.fanart) art.fanart = await applyWatermark(art.fanart, wms, pct);
              // thumb 通常与 fanart 同一份字节（QMS thumbData=fanartData）：直接复用，避免重复处理
              if (art.thumb) art.thumb = (art.fanart && art.thumb === art.fanart) ? art.fanart : await applyWatermark(art.thumb, wms, pct);
              console.log(`     · 水印：${wms.map((x) => x.label).join('、')}`);
            }
          }
        } catch { /* ignore */ }
        // QMS 欧美默认：目录/文件都用 Code（studio-日期 / 官方番号），不是标题
        // QMS 欧美：目录走模板（默认 {resolution}/{actors}/{title}），
        // 文件名固定用 Code + 分辨率后缀（OrganizeN 里 fileNameBase = media.Code）。
        // 与日系一致：folderTemplate 优先，其次面板里的「命名模板」（naming 字段），最后才用默认值。
        // 之前只读 folderTemplate，把面板里填的 naming 整个忽略了 → 改了命名模板对欧美不生效。
        const pcfg = {
          ...pathCfg,
          folderTemplate: pathCfg.folderTemplate || pathCfg.naming || '{resolution}/{actors}/{code}',
          fileTemplate: pathCfg.fileTemplate || '{code}',
        };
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
