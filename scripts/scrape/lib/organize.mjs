/**
 * 整理与上传（从 run.mjs 抽出的 organize 簇）
 *
 * organizeOne 负责：目标目录解析 → 建目录 → 上传 nfo/海报/背景/剧照/mediainfo →
 *                   写 strm 与旁挂到媒体树 → 移动/删除源文件。
 * ensureDir / ensureDirSmart / moveSubtitles 是它内部用的小工具。
 *
 * CLI 常量统一从 ./cli.mjs 取，通用能力从 ./ops.mjs 取 —— 因此本模块可独立测试。
 */
import path from 'node:path';
import crypto from 'node:crypto';   // bufSha1 用 createHash；Node 的全局 crypto 是 WebCrypto，没有 createHash
import { DRY_RUN, SUB_EXT } from './cli.mjs';
import { mediaPath } from '../../lib/paths.mjs';
import { SOURCE_VIDEO_EXT } from '../../lib/media-ext.mjs';   // 目录型候选找视频用；之前漏导入 → 一进该分支就 ReferenceError
import { buildNames, episodeCompanions } from './naming.mjs';
import { buildSeasonNfo } from './nfo.mjs';
import { parseName, seasonFromName } from './title.mjs';
import { showAssetEntries } from '../../lib/show-art.mjs';
import {
  accountSegment, buildPlayUrl, ensureDir, mapLimit, mediaTree, passFilters,
  probeAndBuild, secondaryDir, writeShowArt, writeStrmFile,
} from './ops.mjs';

export async function organizeOne(drive, pathCfg, item, meta, nfoXml, posterBuf, extraArt) {
  // 这两个容器要跨「旁挂上传」和「strm 写入」两个块使用，必须在函数作用域声明
  // （曾经在后面的块里声明，导致 mediainfo 阶段报 partMediainfo is not defined）
  const partMediainfo = {};
  const partRuntime = {};    // 每个分片的时长（秒），多分片字幕切分要用
  const subBuffers = {};
  let mediaTreeFiles = {};   // 剧/季级元数据：写到 OneDrive 媒体树供 scan 读取（tvshow.nfo/season.nfo/剧根图）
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
          extraArt.mediainfo = (await import('../../lib/mediainfo.mjs')).mediainfoJson(pr);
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
    // 影视剧：目标已存在时只复用，不动源文件；收集 srcTopId/srcDirId 供调用方
    // 在确认目标视频完整后清理源残留（否则「目标已存在」的源视频永远留着，
    // 导致每次刮削重复扫到、源目录一直有视频不能清理 —— 2026-12-26 猫和老鼠157 实测）。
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
          // 删旧图不阻塞上传（status=2 秒传会处理同名），990019 不重试，避免白等 2 分钟
          await drive.remove(olds.map((x) => ({ id: x.id, parentCid: String(dirId) })), { maxRetry: 0 });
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
      // 同时存进 mediaTreeFiles 写进 OneDrive 媒体树：否则 scan 只读到集级 sidecar，
      // Series/Season 层 year/genres/plot/poster 全空（2026-12-16 实测「元数据看不到」）
      mediaTreeFiles = {};
      // 用函数顶部已定义的 destRootPath（不要在 strm 块才定义的 destRoot，会 TDZ 报错）
      const dr = String(destRootPath || '').replace(/^\/+/, '').replace(/\/+$/, '');
      // extraFiles 以 "/" 开头是相对媒体树根的完整路径，必须和 strm 一样带 <driver>/<account> 前缀
      const treePrefix = `/${drive.kind}/${pathCfg.account || ''}`.replace(/\/+$/, '');
      const showRelBase = [dr, ...destParts.slice(0, -1)].filter(Boolean).join('/').replace(/^\/+/, '');
      for (const [name, buf] of showAssetEntries({ ...art, seasonNumber: sn, seasonPoster: extraArt && extraArt.seasonPoster }, nfoXml)) {
        if (name === 'season.nfo') continue; // 季 NFO 属于季目录，单独写
        await putIfMissing(showRootId, name, buf);
        if (buf && buf.length) mediaTreeFiles[`${treePrefix}/${showRelBase}/${name}`] = buf;
      }
      if (finalId) {
        const seasonBuf = Buffer.from(buildSeasonNfo(meta, sn, (extraArt && extraArt.seasonInfo) || {}), 'utf8');
        await putIfMissing(finalId, 'season.nfo', seasonBuf);
        const seasonRelBase = [dr, ...destParts].filter(Boolean).join('/').replace(/^\/+/, '');
        mediaTreeFiles[`${treePrefix}/${seasonRelBase}/season.nfo`] = seasonBuf;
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
      // poster/fanart 覆盖写（QMS 同款），避免旧图残留。
      // thumb.jpg 不再生成/上传：用户决定不要媒体条目的 thumb（演员头像 persons.thumb 不受影响）。
      const artOpt = isAvKind ? { overwrite: true } : undefined;
      await putIfMissing(finalId, isAvKind ? 'poster.jpg' : `${names.fileBase}-poster.jpg`, art.poster, '', artOpt);
      await putIfMissing(finalId, isAvKind ? 'fanart.jpg' : `${names.fileBase}-fanart.jpg`, art.fanart, '', artOpt);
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
              const buf = Buffer.from((await import('../../lib/mediainfo.mjs')).mediainfoJson(pr), 'utf8');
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
        // 多分片按各片时长切开、每片各自从 0 开始（见下面 multiPart 分支）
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
                const { splitSrt } = await import('./subsrt.mjs');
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
              // 字幕必须跟着每片 strm：Emby 按 <片名>.strm 找同名 <片名>.zh.srt。
              // 以前只有 k===0 传全部 subBuffers，cd2/cd3 的旁挂缺失；但不能每次都传全部
              // （8 路并发会把同一 srt 覆盖写 8 次）。每片只写自己那份 cd(k+1) 字幕。
              // 注意字幕名用的是 realBase（条目基名），这里和 subNames 的生成保持一致。
              // 从 subBuffers 的实际 key 里找属于当前分片的那份字幕。
              // 不能用 subExt（定义在 if(meta.subtitle) 块内，无字幕时是 undefined → ReferenceError），
              // 也不重新拼名字（扩展名/基名可能与切分时不一致）。直接匹配已生成的 key 最稳。
              const prefix = `${realBase}-cd${k + 1}.zh.`;
              const ownSubName = Object.keys(subBuffers).find((n) => n.startsWith(prefix));
              const extras = { ...(ownSubName ? { [ownSubName]: subBuffers[ownSubName] } : {}), ...(k === 0 ? partMediainfo : {}), ...(k === 0 ? mediaTreeFiles : {}) };
              return await writeStrmFile(pathCfg, drive.kind, pathCfg.account || '', r, u, k === 0 ? sidecars : {}, itemBase, extras);
            } catch (e) {
              console.log(`     ! strm 写入失败 cd${k + 1}：${(e.message || '').slice(0, 120)}`);
              return '';
            }
          });
          for (const r of wrote) if (r) strmRels.push(r);
        } else {
          strmRels.push(await writeStrmFile(pathCfg, drive.kind, pathCfg.account || '', rel, url, sidecars, itemBase, { ...subBuffers, ...partMediainfo, ...mediaTreeFiles }));
        }
        strmNote = ' + strm(' + strmRels.filter(Boolean).join(', ') + ')';
        if (subNote) strmNote += subNote;
        // 电影 clearlogo：Emby 认目录级 clearlogo.png（不能拼在片名后面）
        if (kind !== 'tv' && artBuf.logo) {
          try {
            const tree = await mediaTree(pathCfg);
            const dirRel = mediaPath(drive.kind, accountSegment(pathCfg, drive), destRoot, ...destParts);
            await tree.write(`${dirRel}/clearlogo.png`, artBuf.logo);
          } catch { /* ignore */ }
        }
        // AV/欧美：oshash 旁挂与剧照也要进媒体树（扫描器/客户端直接用）。
        // 影视剧（movie/tv）不用 oshash 旁挂：它只是统一 mediainfo 探测（同一份头尾字节）
        // 的副产物，不额外读文件，也不需要落成 txt。
        if (kind !== 'tv') {
          try {
            const tree = await mediaTree(pathCfg);
            const dirRel = mediaPath(drive.kind, accountSegment(pathCfg, drive), destRoot, ...destParts);
            if (meta.oshash && (kind === 'av' || kind === 'west')) {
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
            // 旧版对电影也写过 oshash-*.txt：顺手清掉
            if (kind === 'movie') {
              try {
                for (const e of await tree.list(dirRel)) {
                  if (!e.dir && /^oshash-[0-9a-f]+\.txt$/i.test(e.name)) {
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
        // 剧集剧根/季元数据由上面的 mediaTreeFiles 精确写入（剧根放 tvshow.nfo/图，季目录放 season.nfo）。
        // 旧的 writeShowArt 用 destParts[0] 只写到 genre 层，会和剧集文件夹同级散落——已移除该调用。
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


/* ---------- 元数据表（供仅整理 / 重跑复用） ---------- */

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
    }
    // 源目录里的图片一律不搬（对齐 QMS 常规模式：海报/背景用刮削新生成的，
    // 源盘自带的旧 poster/fanart/thumb 是上次的残留或杂图，不是本次产物）。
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
