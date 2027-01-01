/**
 * 影视剧（movie / tv）刮削流程（从 run.mjs 抽出的 movie-tv 簇）
 *
 * scrapeMovieTv   单条路径的影视剧抓取与整理
 * collectEpisodeVideos  剧集目录展开
 * scrapeInPlace   原地刮削（不动文件，只写旁挂）
 * loadCachedMeta / upsertItems / writeRecords  D1 读写（抓取结果与记录）
 */
import path from 'node:path';
import fs from 'node:fs';   // previewDir mkdirSync 用；之前漏导入
import { d1Query, d1Batch, q2 } from '../../lib/d1.mjs';
import { scrapeAbs, mediaPath } from '../../lib/paths.mjs';
import { buildNfo, buildSeasonNfo } from './nfo.mjs';
import { showAssetEntries } from '../../lib/show-art.mjs';
import { removeSourceDirOnce, sweepNoVideoDirs } from '../../lib/cleanup.mjs';
import { SOURCE_VIDEO_EXT } from '../../lib/media-ext.mjs';
import { buildNames } from './naming.mjs';
import { parseName, seasonFromName, hasExplicitSeason, isSeasonDirName } from './title.mjs';
import { organizeOne } from './organize.mjs';
import {
  downloadArtwork, ensureDir, fetchImage, mapLimit, mediaTree, probeAndBuild,
  probeAndBuild as probe, sourceRootId, writeStrmFile, writeShowArt, secondaryDir, passFilters,
} from './ops.mjs';
import {
  ROOT, KIND, DRY_RUN, FORCE, CACHE_DAYS, LIMIT, KIND_LABEL, PATH_IDS, CONCURRENCY,
  SUB_EXT, arg, argEq, flag, USEPLAN,
} from './cli.mjs';

/** 探测源媒体是否已有内嵌中文字幕轨（有则跳过外挂下载）。
 *  返回 { hasSub, hasZh, labels, probed }：probed=false 表示探测失败（无直链/无 ffprobe）。
 *  电影探测文件本身；剧集目录探测首个视频文件（按集判断在下面的逐集循环里做）。 */
async function probeEmbeddedSub(drive, c) {
  try {
    if (typeof drive?.directUrl !== 'function') return { hasSub: false, hasZh: false, labels: [], probed: false };
    let fileId = null, fileName = '', directUrl = '', pickCode = '', size = 0;
    if (c?.isDir && typeof drive.listDir === 'function') {
      // 剧集目录：向下找第一个视频文件（最多 3 层）
      let cur = await drive.listDir(c.handle || c.id).catch(() => []);
      for (let d = 0; d < 3 && !fileId; d += 1) {
        const vids = (cur || []).filter((x) => !x.isDir && SOURCE_VIDEO_EXT.has(path.extname(x.name || '').toLowerCase()));
        if (vids.length) {
          const v = vids[0];
          fileId = v.id || v.fid; fileName = v.name; pickCode = v.pickcode || ''; size = Number(v.size) || 0;
          break;
        }
        const sub = (cur || []).find((x) => x.isDir && (x.handle || x.id));
        if (!sub) break;
        cur = await drive.listDir(sub.handle || sub.id).catch(() => []);
      }
    } else {
      fileId = c?.id || c?.fid; fileName = c?.name || ''; pickCode = c?.pickcode || ''; size = Number(c?.size) || 0;
    }
    if (!fileId) return { hasSub: false, hasZh: false, labels: [], probed: false };
    directUrl = await drive.directUrl(fileId).catch(() => '');
    const pr = await probeAndBuild(drive, fileId, fileName, directUrl || '', pickCode, size);
    if (!pr) return { hasSub: false, hasZh: false, labels: [], probed: false };
    const mi = await import('../../lib/mediainfo.mjs');
    // 缓存 mediainfo 供整理阶段复用（避免同一视频探测两次）
    try { c._mediainfoJson = mi.mediainfoJson(pr); } catch { /* ignore */ }
    const st = mi.embeddedSubtitles(pr);
    const labels = st.zhTracks.map((x) => String(x.DisplayTitle || x.Title || x.DisplayLanguage || x.Language || '中文字幕'));
    return { hasSub: st.total > 0, hasZh: st.zh > 0, labels, probed: true };
  } catch { return { hasSub: false, hasZh: false, labels: [], probed: false }; }
}

/** 下载单条外挂字幕（OpenSubtitles V3，中文字幕优先）；失败/未找到返回 null。 */
async function fetchSubtitleFor(meta, kind, season, episode, label = '') {
  try {
    const { fetchOpenSubsV3 } = await import('./opensubtitles-v3.mjs');
    const sub = await fetchOpenSubsV3({ imdbId: meta.imdbId, kind, season, episode });
    if (sub) {
      console.log(`     · 外挂字幕${label}（opensubtitles-v3）：${sub.ext} ${sub.lang} ${(sub.buf.length / 1024).toFixed(0)}KB`);
      return sub;
    }
    console.log(`     · 外挂字幕${label}：未找到`);
  } catch (e) {
    console.log(`     ! 外挂字幕${label}跳过：${String((e && e.message) || e).slice(0, 60)}`);
  }
  return null;
}

export async function scrapeMovieTv(drive, rootCid, limit, pathCfg, cfg, preCands = null) {
  const { parseName } = await import('./title.mjs');
  const { buildNfo } = await import('./nfo.mjs');
  const { findTitle, findTitleById } = await import('./tmdb.mjs');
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
    // 季目录名（Season 03）不能当剧名覆盖文件名里的剧名：parseName 把它解析成
    // title="Season" → TMDB 搜 "Season" 命中 "Open Season"（2026-12-25 实测）
    const dirParsed = dirName && !isSeasonDirName(dirName) ? parseName(dirName, { kind: KIND }) : null;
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
        // 但「龙之家族 第三季（2026）」这种带季号的目录名压过文件名
        // 「House of the Dragon (2022) S03E01」时，会搜「龙之家族」→ 错配幕后特辑。
        // 文件名自带规范剧名+年份+季集时，以文件名为准（更具体、更可靠）。
        const fileHasTitle = pn.title && pn.year && pn.season !== null && pn.episode !== null;
        if (dirParsed && dirParsed.title && (dirParsed.year || !pn.year) && !fileHasTitle) {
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
      // 字幕每轮重新判断：缓存复用时旧 meta 里的 subtitle 只是 "[buffer N]" 占位文本，必须清掉，
      // 否则「已有内嵌中文字幕 → 跳过下载」时会把占位文本当字幕写出去。
      if (meta) delete meta.subtitle;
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
            const { doubanRating, doubanTvRatingByImdb } = await import('./douban.mjs');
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
        const xml = buildNfo(meta, { root: KIND === 'tv' ? 'tvshow' : 'movie', genreOnly: true,
          dateAdded: new Date().toISOString().replace('T', ' ').slice(0, 19),
          namedSeasons: KIND === 'tv' ? [{ number: Number(meta.season) || 1, name: `Season ${Number(meta.season) || 1}` }] : [] });
        fs.writeFileSync(path.join(previewDir, `${String(meta.tmdbId)}.nfo`), xml);
        // 影视剧外挂字幕：OpenSubtitles V3（免 key），按 imdbId 取中文字幕优先。
        // 已有内嵌中文字幕就跳过下载（用 mediainfo/ffprobe 的字幕轨判断）；剧集目录不在这里下，
        // 改为下面逐集探测、逐集决定（以前整季只探测首集、还共用一个字幕）。
        const tvDirCand = KIND === 'tv' && c.isDir && c.handle;
        if (!tvDirCand && meta.imdbId && pathCfg.downloadSubs !== false) {
          const emb = await probeEmbeddedSub(drive, c);
          if (emb.hasZh) {
            console.log(`     · 外挂字幕：已有内嵌中文字幕（${emb.labels.join('、') || '中文轨'}），跳过下载`);
          } else {
            const sub = await fetchSubtitleFor(meta, KIND === 'tv' ? 'series' : 'movie',
              Number(c.season) || 1, Number(c.episode) || 1);
            if (sub) meta.subtitle = sub;
          }
        }
        // 逐条状态机：scraped / moved / failed / no_match（+ 原因 + 重试次数）
        const dbRow = { srcId: c.id, name: c.name, srcPath: pathCfg.source, meta, folderName: row.folderPreview, status: 'scraped', error: '' };
        dbRows.push(dbRow);
        // 刮削 + 整理：唯一模式（不再有仅刮削/仅整理分支）
        {
          try {
            const art = await downloadArtwork(meta, { stillsMax: pathCfg.stillsMax || 0 });
            const tvm = KIND === 'tv' ? await import('./tmdb.mjs') : null;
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
                  const { doubanSeasonRating } = await import('./douban.mjs');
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
                    if (!epArt.episodeNfo) epArt.episodeNfo = buildNfo({ ...meta, title: `第 ${en} 集`, plot: '' }, { root: 'episodedetails', genreOnly: true });
                    if (det) {
                      epArt.episodeName = det.title || '';
                      epArt.episodeNfo = buildNfo({ ...meta, title: det.title || `第 ${en || 1} 集`, plot: det.plot || '',
                        date: det.airDate || meta.date, runtime: det.runtime || meta.runtime, rating: det.rating || meta.rating,
                        cast: det.cast && det.cast.length ? det.cast : meta.cast }, { root: 'episodedetails', genreOnly: true });
                      epArt.episodeStill = det.still ? await fetchImage(det.still) : null;
                    }
                  }
                  // 集 mediainfo：探测真实视频文件（之前拿文件夹 id 探测，永远失败）
                  // 同一份 mediainfo 里看内嵌中文字幕：有就跳过外挂字幕，没有才按集下载本集字幕。
                  let epPr = null;
                  const mi = await import('../../lib/mediainfo.mjs');
                  try {
                    if (typeof drive.directUrl === 'function') {
                      // 探测失败返回 null，JSON.stringify(null) 是 "null" 字符串，会往网盘写个假文件
                      epPr = await probeAndBuild(drive, ep.id, ep.name);
                      if (epPr) epArt.episodeMediainfo = mi.mediainfoJson(epPr);
                    }
                  } catch { /* ignore */ }
                  let epSubtitle = null;
                  if (meta.imdbId && pathCfg.downloadSubs !== false) {
                    const epTag = `S${String(sn).padStart(2, '0')}E${String(en || 1).padStart(2, '0')}`;
                    if (epPr) {
                      const st = mi.embeddedSubtitles(epPr);
                      if (st.zh > 0) {
                        const labels = st.zhTracks.map((x) => String(x.DisplayTitle || x.Title || x.DisplayLanguage || x.Language || '中文字幕'));
                        console.log(`     · 第 ${epTag} 集：已有内嵌中文字幕（${labels.join('、')}），跳过外挂字幕`);
                      } else {
                        epSubtitle = await fetchSubtitleFor(meta, 'series', sn, en || 1, `（第 ${epTag} 集）`);
                      }
                    } else {
                      // 探测失败（无直链/无 ffprobe）：保守起见仍尝试下载外挂字幕
                      epSubtitle = await fetchSubtitleFor(meta, 'series', sn, en || 1, `（第 ${epTag} 集）`);
                    }
                  }
                  const org = await organizeOne(drive, pathCfg,
                    { kind: 'tv', name: ep.name, id: ep.id, isDir: false, parentId: ep.parentId },
                    { ...meta, season: sn, episode: en, episodeName: epArt.episodeName, subtitle: epSubtitle }, xml, art.poster, epArt);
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
                if (!art.episodeNfo) art.episodeNfo = buildNfo({ ...meta, title: `第 ${c.episode || 1} 集`, plot: '' }, { root: 'episodedetails', genreOnly: true });
                if (det) {
                  art.episodeName = det.title || '';
                  art.episodeNfo = buildNfo({ ...meta, title: det.title || `第 ${c.episode || 1} 集`, plot: det.plot || '',
                    date: det.airDate || meta.date, runtime: det.runtime || meta.runtime, rating: det.rating || meta.rating,
                    cast: det.cast && det.cast.length ? det.cast : meta.cast }, { root: 'episodedetails', genreOnly: true });
                  art.episodeStill = det.still ? await fetchImage(det.still) : null;
                }
                art.episodeExt = path.extname(c.name || '') || '.mkv';
                try {
                  // 复用字幕判断阶段的探测结果（同一视频，避免重复 probe）
                  if (c._mediainfoJson) art.episodeMediainfo = c._mediainfoJson;
                  else if (typeof drive.directUrl === 'function') {
                    const pr = await probeAndBuild(drive, c.id, c.name);
                    if (pr) art.episodeMediainfo = (await import('../../lib/mediainfo.mjs')).mediainfoJson(pr);
                  }
                } catch { /* ignore */ }
              } else if (c._mediainfoJson) {
                // 电影：复用字幕判断阶段的 mediainfo，避免同一视频再探测一次
                art.mediainfo = c._mediainfoJson;
              }
              const org = await organizeOne(drive, pathCfg, { ...c, kind: KIND },
                { ...meta, season: c.season, episode: c.episode, episodeName: art.episodeName }, xml, art.poster, art);
              row.status = org.ok ? (org.dry ? 'scraped' : 'moved') : 'failed';
              row.destPath = org.destPath;
              row.message = org.message;
              dbRow.status = row.status;
              if (!org.ok) dbRow.error = org.message;
              console.log(`     → 整理：${org.ok ? '✓ ' + org.destPath + (org.message ? '（' + org.message + '）' : '') : '✗ ' + org.message}`);
              if (org.ok && pathCfg.cleanupSource && !DRY_RUN) {
                const rootId = await sourceRootId(drive, pathCfg.source);
                // 电影：删影片目录；剧集：删剧目录（整棵树都没视频就一起删）
                // ⚠ 不要用 c.id 当目录 id：单文件候选（散落的集/电影）的 c.id 是文件 fileId，
                //   移动后 fileId 仍指向刚移走的那个文件，hasVideoDeep(listDir(fileId))=false
                //   → drive.remove([fileId]) 会把刚整理好的视频自己删掉（2026-12-17 复核）。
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

/** 单部剧最多收集多少集：早期写死 30 导致多部剧都只入库 30 集（实测 6/6 部正好 30），
 *  改成 500 覆盖任何正常剧集，仍保留防无限递归的保护。 */
const MAX_EPISODES_PER_SHOW = 500;

/**
 * 剧集源目录 → 逐集视频：递归找视频文件，按文件名解析季集号。
 * 一部剧/一季一个目录时，必须按集拆分，否则会全部塞进同一季、只按剧名改名。
 */
export async function collectEpisodeVideos(drive, handle, pathCfg = {}, depth = 1, out = [], diag = null, dirName = '', topId = null) {
  const d = diag || { seen: [], listErrors: 0 };
  if (depth > 4 || out.length >= MAX_EPISODES_PER_SHOW) return { eps: out, diag: d };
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
    if (out.length >= MAX_EPISODES_PER_SHOW) break;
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

/**
 * 仅刮削：把 NFO / 海报写进视频所在的目录，不动文件本身。
 * NFO 用「视频主名.nfo」，这样 scan-offline 的 nfoMap 能按 basename 命中。
 */
export async function scrapeInPlace(drive, parentId, itemId, itemName, xml, artwork) {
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
      const mi = await import('../../lib/mediainfo.mjs');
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

export async function loadCachedMeta(driver, srcId) {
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

export async function upsertItems(driver, pathId, kind, rows) {
  if (!rows.length) return;
  const now = Math.floor(Date.now() / 1000);
  const q = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 2000);
  // meta_json 是完整元数据，2000 字会截断成非法 JSON（缓存复用就失效了）
  const qLong = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 100000);
  // Buffer（典型是 AV 字幕 meta.subtitle.buf，一次 152KB）经 JSON.stringify 变成几十万个数字，
  // 单条 SQL 超过 D1 上限 → statement too long: SQLITE_TOOBIG（2026-12-17 实测 SSNI-658），
  // 整条元数据没入库、异常还跳过了后面的收尾清理。入库只保留体积摘要。
  const metaJsonOf = (m) => JSON.stringify(m, (k, v) => (
    v && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)
      ? `[buffer ${v.data.length}]` : v
  ));
  const statements = rows.map((r) => {
    const m = r.meta || {};
    return `INSERT INTO scrape_items (path_id,driver,kind,src_id,src_name,src_path,code,title,original_title,year,plot,date,runtime,rating,studio,label,director,genres,tags,actors,poster,fanart,tmdb_id,source,meta_json,folder_name,status,failed_reason,attempts,created_at,updated_at) VALUES (` +
      `'${q(pathId)}','${q(driver)}','${q(kind)}','${q(r.srcId)}','${q(r.name)}','${q(r.srcPath)}','${q(m.code)}','${q(m.title)}','${q(m.originalTitle)}','${q((m.date || '').slice(0, 4))}',` +
      `'${q(m.plot)}','${q(m.date)}',${Number(m.runtime) || 0},${Number(m.rating) || 0},'${q(m.studio)}','${q(m.label)}','${q(m.director)}',` +
      `'${q((m.genres || []).join('/'))}','${q((m.tags || []).join('/'))}','${q((m.actors || []).join('/'))}','${q(m.poster)}','${q(m.fanart)}','${q(m.tmdbId)}','${q(m.source)}',` +
      `'${qLong(metaJsonOf(m))}','${q(r.folderName)}','${q(r.status || 'scraped')}','${q(r.error || '')}',1,${now},${now}) ` +
      // 失败累计 attempts，成功后清零；状态与原因一起更新（QMS 的 failed_reason / 重入语义）
      // 唯一索引是 (driver,path_id,src_id)（db-migrate 建的 ux_scrape_items_path），
      // 之前写 ON CONFLICT(driver,src_id) 匹配不到索引 → 每次 upsert 都报错，
      // 而错误又被吞掉，表现为「刮削成功但 scrape_items 没有数据」
      `ON CONFLICT(driver,path_id,src_id) DO UPDATE SET title=excluded.title, meta_json=excluded.meta_json, ` +
      `folder_name=excluded.folder_name, status=excluded.status, failed_reason=excluded.failed_reason, ` +
      `attempts=CASE WHEN excluded.status IN ('failed','no_match') THEN scrape_items.attempts + 1 ELSE 0 END, ` +
      `updated_at=excluded.updated_at`;
  });
  // 逐条语句交给 d1Batch 分块：以前把全部行拼成一条超长 SQL，
  // 任一行出错/超限就整批不入库，而且只打日志（前端记录页看着像没抓到数据）
  const res = await d1Batch(statements, { chunk: 40 });
  if (res.changes < statements.length) {
    console.warn(`  元数据入库不完整：${statements.length} 条中只提交 ${res.statements} 条`);
  }
}
/** 仅整理：读 scrape_items 里待整理的条目，按模板移动到目标目录 */

/** 把逐条结果写进 D1 的 scrape_records（前端记录页读它） */
export async function writeRecords(kind, driver, report, pathId, batchId) {
  if (!report.length) return;
  const now = Math.floor(Date.now() / 1000);
  const esc = (v) => String(v == null ? '' : v).replace(/'/g, "''").slice(0, 300);
  const statements = report.map((r) => {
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
  }).map((values) =>
    'INSERT INTO scrape_records (path_id,kind,driver,src_name,src_id,code,title,year,folder_preview,status,message,batch_id,created_at,updated_at,missing) VALUES ' + values);
  const stat = { ok: 0, no_match: 0, incomplete: 0, failed: 0 };
  for (const r of report) {
    const st = r.error ? 'failed' : !r.matched ? 'no_match' : (r._missing ? 'incomplete' : 'ok');
    stat[st] = (stat[st] || 0) + 1;
  }
  console.log(`  批次汇总：共 ${report.length}｜成功 ${stat.ok}｜无匹配 ${stat.no_match}｜缺件 ${stat.incomplete}｜失败 ${stat.failed}`);
  // 分块写入 + 失败抛错：以前吞掉错误，CI 显示成功但记录页一条都没有
  await d1Batch(statements, { chunk: 40 });
  console.log(`  记录已写入 D1：${report.length} 条`);
}
/** 按模板生成目标文件夹名（{code} {title} {year} {studio} {actor}） */
/* ---------- 电影 / 剧集抓取（TMDB） ---------- */
/**
 * 剧集源目录 → 逐集视频：递归找视频文件，按文件名解析季集号。
 * 一部剧/一季一个目录时，必须按集拆分，否则会全部塞进同一季、只按剧名改名。
 */
