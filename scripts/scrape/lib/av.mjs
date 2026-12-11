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


const { findByCode } = await import('./javstash.mjs');
// 外挂字幕扩展名（与 run.mjs 的 SUB_EXT 保持一致）
const SUB_EXT_RE = /\.(ass|srt|ssa|vtt|sup|idx|sub)$/i;
export async function scrapeAv(ctx, drive, limit, pathCfg = {}, preCands = null) {
  // JavStash 密钥优先用页面里存的那份（scrape_config.sources.javstash），不依赖仓库 secret
  let sources = {};
  try {
    const all = ctx.loadConfig();
    sources = all.sources || {};
    const jk = (sources.javstash || {}).key || '';
    if (jk) process.env.JAVSTASH_API_KEY = jk;
    // StashDB 的 key/endpoint 通过 configureStashDB 传（模块内部保存，不读 env）
  } catch { /* 忽略 */ }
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
      let dirInside = null;   // 目录列表（后面判断外挂字幕用，不额外请求）
      let earlyProbeJson = '';
      let probeDims = null;   // {w,h} 来自 ffprobe
      let probeSubCount = 0;
      let probeSubZh = false;
      let probeIsHDR = false;
      let vidName = '';        // 主视频文件名，外挂字幕按同基名匹配（提到外层，字幕块要用）
      let directUrl = '';
      const partVideos = [];   // 所有分片（多 cd 时逐片算 oshash 用）

      // ===== ① 探测优先（QMS processCode L303-351：旁挂文件 → 缓存 → ffprobe）=====
      // QMS 是先探测拿到 oshash + 分辨率，再带着 oshash 去刮削（L355 Svc.Scrape(code, oshash)）。
      try {
        if (c.isDir && typeof drive.listDir === 'function') {
          dirInside = await drive.listDir(c.handle || c.id).catch(() => []);
          const f = (dirInside || []).find((x) => !x.isDir && /^oshash-([0-9a-f]{8,16})\.txt$/i.test(x.name));
          if (!oshash && f) oshash = (f.name.match(/^oshash-([0-9a-f]+)\.txt$/i) || [])[1] || '';
        }
        if (!c.isDir && typeof drive.directUrl === 'function') {
          directUrl = await drive.directUrl(c.id || c.fid).catch(() => '');
        }
        // 找主视频 + 收集所有分片（多 cd 时逐片算 oshash，JavStash 是按每个文件存指纹的）
        let vidId = null, vidPick = '';
        let vidSize = 0;
        if (c.isDir) {
          let cur = dirInside || [];
          for (let d = 0; d < 3 && !vidId; d += 1) {
            const vids = cur.filter((x) => !x.isDir && SOURCE_VIDEO_EXT.has(path.extname(x.name).toLowerCase()));
            if (vids.length) {
              // 按分片号排序后再用：列表顺序不保证是 cd1（否则早期探测可能拿到 cd2/cd4）
              const sortedVids = vids.slice().sort((a, b) => {
                const na = Number((String(a.name).match(/(?:cd|part|disc|disk)[-_. ]?(\d+)/i) || [])[1] || 0);
                const nb = Number((String(b.name).match(/(?:cd|part|disc|disk)[-_. ]?(\d+)/i) || [])[1] || 0);
                return na - nb;
              });
              for (const v of sortedVids.slice(0, 8)) {
                partVideos.push({ id: v.id || v.fid, name: v.name, pickcode: v.pickcode || '', size: Number(v.size) || 0 });
              }
              // 第一片用排序后的第 0 个：organize 会把这份 mediainfo 当 cd1
              const v0 = sortedVids[0];
              vidId = v0.id || v0.fid; vidName = v0.name; vidPick = v0.pickcode || ''; vidSize = Number(v0.size) || 0;
              break;
            }
            const sub2 = cur.find((x) => x.isDir && (x.handle || x.id));
            if (!sub2) break;
            cur = await drive.listDir(sub2.handle || sub2.id).catch(() => []);
          }
        } else {
          vidId = c.id || c.fid; vidName = c.name; vidSize = Number(c.size) || 0;
          partVideos.push({ id: vidId, name: vidName, pickcode: c.pickcode || '', size: vidSize });
        }
        if (vidId && typeof ctx.probeAndBuild === 'function') {
          const pr = await ctx.probeAndBuild(drive, vidId, vidName, directUrl || '', vidPick, vidSize);
          if (pr) {
            earlyProbeJson = JSON.stringify(pr.info, null, 2);
            if (pr.oshash) oshash = pr.oshash;
            const ms = (Array.isArray(pr.info) ? pr.info[0] : pr.info) || {};
            const streams = ms.MediaStreams || (ms.MediaSourceInfo && ms.MediaSourceInfo.MediaStreams) || [];
            const v = streams.find((x) => String(x.Type || '').toLowerCase() === 'video') || {};
            probeDims = { w: Number(v.Width) || 0, h: Number(v.Height) || 0 };
            const subs = streams.filter((x) => String(x.Type || '').toLowerCase() === 'subtitle');
            probeSubCount = subs.length;
            probeSubZh = subs.some((x) => /chi|zho|zh|中/i.test(String(x.Language || x.DisplayLanguage || x.Title || '')));
            const pix = `${v.PixelFormat || ''} ${v.ColorTransfer || ''}`;
            probeIsHDR = /10le|12le|smpte2084|arib-std-b67/i.test(pix);
            console.log(`     · 探测：${probeDims.w}x${probeDims.h} | oshash ${oshash || '(空)'} | 字幕 ${probeSubCount} 轨`);
          }
        }
      } catch (e) { console.log(`     ! 探测失败：${(e.message || '').slice(0, 50)}`); }

      // ===== ③ 没有分辨率 → 中止该条目（QMS L399-407）=====
      if (!probeDims || !probeDims.h) {
        console.log('     ✗ ffprobe 探测失败，未获取到分辨率 → 该条目暂停，不整理');
        row.status = 'paused';
        row.missingFields = 'Resolution';
        report.push(row);
        continue;
      }

      // ② oshash 精确匹配（QMS L183：oshash 命中就不再按番号搜 JavStash）
      // 指纹倒查：JavStash 优先（元数据全），未命中再试 StashDB（实测更全，但只有番号/片商/演员）
      let oshashHit = false;
      let javstashHit = false;
      let identifiedCode = '';
      const byOshash = async (h) => {
        if (!h) return;
        try {
          const { findByOshash } = await import('./javstash.mjs');
          const j = await findByOshash(h);
          if (j && j.code) {
            meta = j; meta.oshash = h; oshashHit = true; javstashHit = true; identifiedCode = j.code;
            console.log(`     · oshash 命中 JavStash：${h} → ${j.code}`);
            return;
          }
        } catch { /* ignore */ }
        try {
          const { findByOshash: sdbFind, stashDbReady, configureStashDB } = await import('./stashdb.mjs');
          const st = sources.stashdb || {};
          configureStashDB({ endpoint: st.endpoint || process.env.STASHDB_ENDPOINT || '', key: st.key || process.env.STASHDB_API_KEY || '' });
          if (!stashDbReady()) return;
          const s = await sdbFind(h);
          if (s && s.code) {
            oshashHit = true; identifiedCode = s.code;
            meta = { ...s, source: 'stashdb', oshash: h };
            console.log(`     · oshash 命中 StashDB：${h} → ${s.code}（片商 ${s.studio || '-'}）`);
          }
        } catch { /* ignore */ }
      };
      await byOshash(oshash);
      // 多分片：第一片没命中就逐片再试（JavStash 每个文件各存一个 OSHASH）
      if (!oshashHit && partVideos.length > 1) {
        const { hashUrl } = await import('./mediainfo.mjs');
        for (const pv of partVideos.slice(1, 6)) {
          if (oshashHit) break;
          try {
            const u = await drive.directUrl(pv.pickcode || pv.id);
            const h = await hashUrl(u, { userAgent: drive.userAgent || '', sizeHint: pv.size });
            if (!h) continue;
            await byOshash(h);
            if (oshashHit) { oshash = h; console.log(`     · 第 ${partVideos.indexOf(pv) + 1} 片的指纹命中`); }
          } catch { /* 单片失败不影响其它 */ }
        }
      }
      // 多源：JavStash（oshash 命中的场景）+ MetaTube（用该场景的番号去补）
      // QMS service.go:183 —— oshash 命中就不再按番号搜 JavStash；没命中才回退按番号搜。
      const effectiveCode = identifiedCode || (meta && meta.code) || c.code;
      const results = [];
      if (meta) results.push(meta);
      let jMeta = null;
      // JavStash 已经通过指纹命中就不用再按番号搜；StashDB 命中时 meta 只有番号，仍需 JavStash 补全
      if (!javstashHit) { try { jMeta = await findByCode(effectiveCode); } catch { /* ignore */ } }
      if (jMeta) results.push(jMeta);
      // QMS service.go:194-205 —— 番号搜不到时，去掉前导零再试一次
      if (!oshashHit && !jMeta) {
        const alt = String(effectiveCode).replace(/^0+/, '');
        if (alt && alt !== effectiveCode) {
          try { const j2 = await findByCode(alt); if (j2) results.push(j2); } catch { /* ignore */ }
        }
      }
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
          // 指纹库给出的番号是权威的：merge 后强制用它，避免被 provider 的错番号覆盖
          // （3DSVR-1572 就是被 JAV321 的 DSVR-1572 覆盖过）
          console.log(`     · 多源合并：${results.length} 个来源`);
        } catch { meta = results[0]; }
      } else {
        meta = results[0] || null;
      }
      if (identifiedCode && meta) meta.code = identifiedCode;

      if (meta) {
        // 评分：只认 JavDB（用户口径）。Actions 直连会被 403，所以走我们自己的
        // Worker 代理 /javdb/search（src/javdb.ts），返回的 5 分制在 javdb.mjs 里 ×2 成 10 分制
        if ((sources.javdb || {}).enabled !== '0') {   // Cookie 可选：没有也尝试（QMS 同口径）
          try {
            const { javdbRating } = await import('./javdb.mjs');
            const r = await javdbRating(meta.code || c.code, { cookie: (sources.javdb || {}).cookie || '' });
            if (r && r.rating > 0) { meta.rating = r.rating; meta.votes = r.votes; meta.ratingSource = 'javdb'; console.log(`     · JavDB 评分 ${r.rating.toFixed(1)}（${r.votes} 人）`); }
            else console.log('     ! JavDB 未取到评分（Actions 的 IP 常被 403，可用面板 Cookie）');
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
          // 外挂字幕（javzimu）：源目录已有字幕文件、或内嵌中文字幕时跳过
          if (pathCfg.downloadSubs !== false && (sources.subtitles || {}).enabled !== '0') {
            try {
              const hasLocalSub = (dirInside || []).some((x) => !x.isDir
                && SUB_EXT_RE.test(x.name)
                && String(x.name).toLowerCase().startsWith(String(vidName || '').replace(/\.[a-z0-9]+$/i, '').toLowerCase()));
              const hasEmbeddedZh = probeSubCount > 0 && probeSubZh;
              if (hasLocalSub) console.log('     · 外挂字幕：源目录自带，跳过下载');
              else if (hasEmbeddedZh) console.log('     · 外挂字幕：已有内嵌中文字幕，跳过下载');
              else {
                let sub = null;
                // ① jav50：静态直链、无需验证码
                try {
                  const { downloadSubtitle: j50Sub } = await import('./jav50.mjs');
                  sub = await j50Sub(meta.code || c.code);
                  if (sub) sub.source = 'jav50';
                } catch { /* 换下一个源 */ }
                // ② subtitlecat：Actions 直连就能拿到（覆盖窄，但无验证码、稳定）
                if (!sub) {
                  try {
                    const { fetchSubtitleCatDirect } = await import('./subtitles.mjs');
                    sub = await fetchSubtitleCatDirect(meta.code || c.code);
                    if (sub) sub.source = 'subtitlecat';
                  } catch { /* 忽略 */ }
                }
                // ③ javzimu：网友上传版本多，但要解 SVG 验证码（Actions 出口可用）
                if (!sub) {
                  try {
                    const { fetchSubtitle } = await import('./subtitles.mjs');
                    sub = await fetchSubtitle(meta.code || c.code);
                    if (sub) sub.source = 'javzimu';
                  } catch { /* 忽略 */ }
                }
                if (sub) {
                  meta.subtitle = sub;
                  console.log(`     · 外挂字幕（${sub.source}）：${sub.ext} ${(sub.buf.length / 1024).toFixed(0)}KB`);
                } else {
                  console.log('     · 外挂字幕：未找到');
                }
              }
            } catch (e) { console.log('     ! 字幕下载失败：' + (e.message || '').slice(0, 60)); }
          }
          // 中文标题/简介：先 hbook（人工翻译，与 c_number 同源、库里更新），再 jav8（机翻）
          // 番号变体：jav8/hbook/jav50 里 VR 片常常登记成 DSVR-1572（不带前导 3），
          // 用 3DSVR-1572 查不到 → 逐个试，命中即止
          const codeList = (() => {
            const base = String(meta.code || c.code || '').trim();
            const list = base ? [base] : [];
            const noLead = base.replace(/^\d+/, '');
            if (noLead && noLead !== base) list.push(noLead);
            return list;
          })();
          let needTitle = !meta.title || avm.isJapanese(meta.title);
          let needPlot = !meta.plot || avm.isJapanese(meta.plot);
          // jav50：覆盖 SONE / START / 部分 VR（这些 c_number 字典是 0 条），只有标题没有简介
          if (needTitle && (sources.jav50 || {}).enabled !== '0') {
            try {
              const { infoByCode: j50Info } = await import('./jav50.mjs');
              let j5 = null;
              for (const codeTry of codeList) {
                j5 = await j50Info(codeTry, {
                  actors: (meta.actors || []).map((a) => (typeof a === 'string' ? a : a.name)),
                });
                if (j5 && j5.title) break;
              }
              if (j5 && j5.title) {
                meta.title = j5.title;
                needTitle = false;
                console.log('     · jav50 中文标题：' + j5.title.slice(0, 36));
              }
              if (j5 && j5.date && !meta.date) meta.date = j5.date;
            } catch { /* 兜底源失败不影响主流程 */ }
          }
          if ((needTitle || needPlot) && (sources.hbook || {}).enabled !== '0') {
            try {
              const { infoByCode } = await import('./hbook.mjs');
              let hb = null;
              for (const codeTry of codeList) {
                hb = await infoByCode(codeTry, {
                  actors: (meta.actors || []).map((a) => (typeof a === 'string' ? a : a.name)),
                });
                if (hb && (hb.title || hb.plot)) break;
              }
              if (hb && hb.title && needTitle) {
                meta.title = hb.title;
                needTitle = false;
                console.log('     · hbook 中文标题：' + hb.title.slice(0, 36));
              }
              if (hb && hb.plot && needPlot) {
                meta.plot = hb.plot;
                needPlot = false;
                console.log(`     · hbook 中文简介（${[...hb.plot].length} 字）`);
              }
            } catch { /* 兜底源失败不影响主流程 */ }
          }
          try {
            if (needTitle || needPlot) {
              const { fetchJav8 } = await import('./jav8.mjs');
              // 番号变体分别可能只有标题或只有简介（例如 3DSVR-1572 只有简介、
              // DSVR-1572 才有标题），所以标题和简介各自取第一个非空，不能一个 break 全放弃
              const j = { title: '', plot: '' };
              for (const codeTry of codeList) {
                if (j.title && j.plot) break;
                const one = await fetchJav8(codeTry);
                if (!one) continue;
                if (!j.title && one.title) j.title = one.title;
                if (!j.plot && one.plot) j.plot = one.plot;
              }
              if (needTitle && j.title) { meta.title = j.title; console.log('     · jav8 中文标题：' + j.title.slice(0, 36)); }
              if (needPlot && j.plot) { meta.plot = j.plot; console.log(`     · jav8 中文简介（${[...j.plot].length} 字）`); }
              else if (needPlot) console.log('     ! jav8 未取到中文简介');
            }
          } catch (e) { console.log('     ! 中文标题/简介失败（保留原文）：' + (e.message || '').slice(0, 50)); }
          // ===== 探测结果回填（探测已在前面完成，QMS processCode L388-396）=====
          if (earlyProbeJson) meta.mediainfoCached = earlyProbeJson;
          if (oshash && !meta.oshash) meta.oshash = oshash;
          if (probeDims && probeDims.h) {
            const { classifyResolution } = await import('./naming.mjs');
            if (!meta.resolution) meta.resolution = classifyResolution(probeDims.w, probeDims.h);
            meta.videoWidth = probeDims.w;
            meta.videoHeight = probeDims.h;
            if (probeIsHDR) meta.isHDR = true;
          }
          if (probeSubCount > 0) { meta.hasSubtitle = true; meta.hasChineseSub = probeSubZh; }
          // QMS buildExtraTags：分辨率 / HDR / 有码·无码 / 中文字幕
          try {
            const extra = avm.buildExtraTags(meta, pathCfg);
            if (extra.length) {
              meta.tags = [...new Set([...(meta.tags || []), ...extra])];
              console.log(`     · 附加标签：${extra.join('、')}`);
            }
          } catch { /* ignore */ }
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
            // ===== 兜底顺序严格照 QMS prepareMetaFiles =====
            // ② DMM ps.jpg（所有片子）——L790-848
            if (!art2.poster && meta.code) {
              const fb = await fetchDmmPoster(meta.code, pathCfg.isVr === true);
              if (fb) {
                art2.poster = fb;
                console.log('     · poster 兜底：DMM ps.jpg');
                // QMS L826-840：DMM 给了 poster 时，用同作品的 pl.jpg 替换 fanart
                const pl = await fetchDmmFanart(meta.code);
                if (pl) { art2.fanart = pl; if (!art2.thumb) art2.thumb = pl; console.log('     · fanart 替换：DMM pl.jpg'); }
              }
            }
            // ②.5 厂商官网 og:image（仅 VR）——L850-869
            if (!art2.poster && pathCfg.isVr === true && meta.urls && meta.urls.length) {
              const off = await fetchOfficialPoster(meta.urls);
              if (off) { art2.poster = off; console.log('     · poster 兜底：厂商官网（VR）'); }
            }
            // ②.7 DMM jp-1（仅 VR）——L871-899
            if (!art2.poster && pathCfg.isVr === true && meta.code) {
              const { fetchDmmJp1Poster } = await import('./image-ops.mjs');
              const jp1 = await fetchDmmJp1Poster(meta.code);
              if (jp1) { art2.poster = jp1; console.log('     · poster 兜底：DMM jp-1（VR）'); }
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
            // ===== 封面后处理（QMS prepareMetaFiles 顺序：裁剪 → 放大 → 水印）=====
            try {
              const { cropPosterFromFanart, resizeToMin } = await import('./image-ops.mjs');
              const { classifyResolution } = await import('./naming.mjs');

              // QMS processCode L388-396：分辨率**一律**用探测结果覆盖（不是只在为空时）
              if (probeDims && probeDims.h) {
                const res = classifyResolution(probeDims.w, probeDims.h);
                if (res) {
                  if (meta.resolution && meta.resolution !== res) console.log(`     · 分辨率修正：${meta.resolution} → ${res}`);
                  meta.resolution = res;
                }
              }

              // ③ 非 VR 且没有 poster → 从 fanart 右侧裁 2:3
              if (!art2.poster && art2.fanart && pathCfg.isVr !== true) {
                const cropped = await cropPosterFromFanart(art2.fanart);
                if (cropped) { art2.poster = cropped; console.log('     · poster 从 fanart 右侧裁剪'); }
              }
              // ④ 放大到至少 500x750
              if (art2.poster) art2.poster = await resizeToMin(art2.poster);

              // ⑤ 水印：QMS 用 PNG 贴图（8k/7k/…/字幕/无码/流出/破解），poster/fanart/thumb 都打
              try {
                // 字幕判定：探测到的字幕轨，或目录里的外挂字幕
                if (!meta.hasChineseSub && dirInside && dirInside.length) {
                  const subs = dirInside.filter((x) => !x.isDir && /\.(srt|ass|ssa|vtt|sup|idx|sub)$/i.test(x.name));
                  if (subs.some((x) => /中|chs|cht|chi|zh/i.test(x.name))) meta.hasChineseSub = true;
                }
                const { buildWatermarks, applyWatermark } = await import('./watermark.mjs');
                const wms = buildWatermarks(meta, pathCfg);
                if (wms.length) {
                  const pct = Number(pathCfg.watermarkWidth) || 15;
                  if (art2.poster) art2.poster = await applyWatermark(art2.poster, wms, pct);
                  if (art2.fanart) art2.fanart = await applyWatermark(art2.fanart, wms, pct);
                  if (art2.thumb) art2.thumb = await applyWatermark(art2.thumb, wms, pct);
                  console.log(`     · 水印：${wms.map((x) => x.label).join('、')}`);
                }
              } catch (e) { console.log(`     ! 水印失败（忽略）：${(e.message || '').slice(0, 40)}`); }
            } catch { /* 图片处理失败不影响主流程 */ }
            if (meta && oshash) meta.oshash = oshash;
            // NFO 必须在**取图 + 裁剪 + 放大 + 角标全部跑完**之后生成，
            // 否则 art2.poster 还是空的 → <poster>/<cover> 写不出来（QMS 的产物里一定有）
            const xml2 = ctx.buildNfo(meta, {
              posterFile: art2.poster ? 'poster.jpg' : '',
              fanartFile: art2.fanart ? 'fanart.jpg' : '',
            });
            // QMS processCode L431：完整性检查在**产物生成之后**，此时 Poster/Fanart 已经是最终文件名
            try {
              const missing = avm.checkMetadataMissing({
                ...meta,
                poster: art2.poster ? 'poster.jpg' : '',
                fanart: art2.fanart ? 'fanart.jpg' : '',
              });
              if (missing.soft.length) console.log(`     ! 元数据软缺失：${missing.soft.join(',')}（可用 TPDB/JavDB 补）`);
              if (missing.fatal.length) {
                row.status = 'paused';
                row.missingFields = missing.fatal.join(',') + (missing.soft.length ? ` (+${missing.soft.join(',')})` : '');
                console.log(`     ! 元数据缺失：${missing.all.join(',')}（标记 paused 并跳过整理）`);
                report.push(row);
                continue;
              }
            } catch { /* ignore */ }
            const org = await ctx.organizeOne(drive, pathCfg, { ...c, kind: ctx.kind }, meta, xml2, art2.poster, art2);
            // 把 oshash 写成源目录旁挂文件，下次直接复用（QMS scanner.go 同款）
            if (org.ok && !org.duplicate && org.finalId && meta && meta.oshash && (drive.capabilities || {}).upload) {
              try {
                // 先清掉旧的 oshash-*.txt（算法修正/重算后 hash 会变，否则目录里会堆多份）
                const olds = (await drive.listDir(org.finalId)).filter((x) => !x.isDir && /^oshash-[0-9a-f]+\.txt$/i.test(x.name) && x.name.toLowerCase() !== `oshash-${meta.oshash}.txt`.toLowerCase());
                if (olds.length) await drive.remove(olds.map((x) => ({ id: x.id, parentCid: String(org.finalId) }))).catch(() => {});
                await drive.upload(org.finalId, `oshash-${meta.oshash}.txt`, Buffer.from(meta.oshash, 'utf8'));
              } catch { /* 忽略 */ }
            }
            if (org.duplicate) {
              // QMS L455-462：视频已存在 → 记 duplicate，元数据不传
              row.status = 'duplicate';
              row.destPath = org.destPath;
              row.message = org.message;
              console.log(`     → 目标视频已存在，整条跳过（未上传元数据）：${org.destPath}`);
            } else {
              row.status = org.ok ? 'moved' : 'failed';
              row.destPath = org.destPath;
              if (org.message) row.message = org.message;
              console.log(`     → 整理：${org.ok ? '✓ ' + org.destPath + (org.message ? '（' + org.message + '）' : '') : '✗ ' + org.message}`);
            }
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

