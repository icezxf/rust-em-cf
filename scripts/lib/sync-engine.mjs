/**
 * 通用「网盘 → 媒体树」同步引擎。
 * 各网盘只提供适配器（列目录 / 下载旁挂 / 拼播放地址 / 写文件），
 * 这里统一处理：视频→strm、旁挂复制、增量跳过、点文件、大小上限、限速、深度、计数、状态回写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isFreshLocal, shouldCopySidecar, strmNameFor } from './sync-shared.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Number(ms) || 0));

/**
 * @param {object} adapter
 *   list(dirRef) -> [{name, isDir, size, mtime, ref, pickcode}]
 *   download(entry) -> Buffer|null
 *   playUrl(entry, relPath) -> string
 *   write(localRel, content) -> Promise<void>
 *   relOf(dirRef, depth) 可选：把内部目录引用转成相对路径（默认 adapter.dirRel）
 * @param {object} opts
 *   rootRef, rootRel, outRoot, full, maxDepth, skipDirPattern, syncDirs, delayMs, fileDelayMs
 *   state（可选 Map: ref -> localRel）, onVideoDone(entry, localRel, prevRel)
 */
export async function runSync(adapter, opts = {}) {
  const {
    rootRef, rootRel = '', outRoot, full = false,
    maxDepth = 12, skipDirPattern = null, syncDirs = [],
    delayMs = 0, fileDelayMs = 0,
    state = null, onVideoDone = null,
    // prune：网盘上已删除的视频，对应的 .strm 也从镜像里删掉（默认关）
    // pruneDry：只打印不删，先观察几轮再开真删
    prune = false, pruneDry = false,
    // isFresh(rel, entry) -> bool：由调用方判断「这个文件在目标里已经是新的」，
    // 用于媒体树在远端（OneDrive）时无法用本地 fs.stat 的场景
    isFresh = null,
    // listLocal(relDir) -> string[]：列出目标目录里已有的文件名（远端树用）
    listLocal = null,
    // 通用增量清单：readIndex() -> {rel: sig}、writeIndex(obj)、sigOf(entry) -> string
    // 给了这三个，引擎就按「签名是否变化」判断新鲜度（repo 树本来只会判断文件存在），
    // 没有则退回 isFresh / isFreshLocal。
    readIndex = null, writeIndex = null, sigOf = null, sigMatch = null, indexRel = '',
  } = opts;
  const stats = { downloaded: 0, copied: 0, skipped: 0, failed: 0, dirs: 0, pruned: 0 };
  const stateNext = full || !state ? {} : { ...state };
  // 增量清单：full 时不读（强制全部重写）
  let idx = {};
  if (!full && readIndex) {
    try { idx = (await readIndex()) || {}; } catch { idx = {}; }
    console.log(`  增量清单：${Object.keys(idx).length} 条（命中则跳过写入）`);
  }
  const useIdx = !full && Boolean(readIndex && writeIndex && sigOf);
  // 默认严格比对；调用方可给 sigMatch 放宽（例如刮削只登记 pickcode）
  const idxHit = (rel, e) => (sigMatch ? sigMatch(idx[rel], e) : idx[rel] === sigOf(e));

  const joinRel = (a, b) => [a, b].filter(Boolean).join('/').replace(/^\/+/, '');
  // listLocal 结果缓存：同一个目录在「新鲜度判断」和「prune」各调一次，
  // 远端树（OneDrive）每次列都要 1~2s，缓存后一个目录只列一次。
  const listLocalCache = new Map();
  const getLocal = async (relDir) => {
    if (listLocalCache.has(relDir)) return listLocalCache.get(relDir);
    let v = null;
    try { v = await listLocal(relDir); } catch { v = null; }
    listLocalCache.set(relDir, v);
    return v;
  };

  async function walk(dirRef, relDir, depth) {
    if (depth > maxDepth) { console.warn(`  跳过过深目录 ${relDir || '/'}`); return; }
    let entries = [];
    try { entries = await adapter.list(dirRef); }
    catch (e) { console.warn(`  列目录失败 ${relDir || '/'}: ${e.message}`); stats.failed++; return; }
    stats.dirs++;
    if (stats.dirs % 60 === 0) console.log(`  [进度] 已列 ${stats.dirs} 个目录，下载 ${stats.downloaded}，跳过 ${stats.skipped}，失败 ${stats.failed}`);

    const expectStrm = new Set();
    let dirFailed = false;
    // 远端树：每个目录列一次，既用于「清单说写过但文件其实没了」的校验，也用于 prune
    let dirExisting = null;
    if (listLocal) {
      try {
        const got = await getLocal(relDir);
        // 返回 null/非数组 = 调用方不知道这个目录里有什么（例如只用清单推断），
        // 此时不要当成“空目录”，否则 prune 会把所有文件当孤儿删掉
        dirExisting = Array.isArray(got) ? new Set(got) : null;
      } catch { dirExisting = null; }
    }

    const expectFiles = new Set();   // 远端存在的旁挂文件（nfo/图/字幕/mediainfo…）

    for (const e of entries.filter((x) => !x.isDir)) {
      const ext = path.extname(e.name).toLowerCase();
      const localRel = joinRel(relDir, e.name);

      if (adapter.isVideo(e, ext)) {
        const strmRel = joinRel(relDir, strmNameFor(e.name));
        expectStrm.add(path.basename(strmRel));
        const localFile = path.join(outRoot, strmRel);
        const prevRel = state ? state[e.ref] : undefined;
        const existsInTree = !dirExisting || dirExisting.has(path.basename(strmRel));
        const freshVideo = useIdx
          ? idxHit(strmRel, e)
          : (isFresh
            ? (existsInTree && await isFresh(strmRel, e))
            : (prevRel === strmRel && isFreshLocal(localFile, full)));
        if (freshVideo) { stats.skipped++; if (state) stateNext[e.ref] = strmRel; continue; }
        try {
          const url = await adapter.playUrl(e, joinRel(relDir, e.name));
          await adapter.write(strmRel, url, e);
          if (useIdx) idx[strmRel] = sigOf(e);
          if (state) stateNext[e.ref] = strmRel;
          if (prevRel && prevRel !== strmRel) await adapter.remove?.(prevRel);
          stats.downloaded++;
          if (onVideoDone) await onVideoDone(e, strmRel, prevRel);
        } catch (err) { console.warn(`  写入失败 ${strmRel}: ${err.message}`); stats.failed++; dirFailed = true; }
        if (fileDelayMs) await sleep(fileDelayMs);
        continue;
      }

      // 非视频（旁挂/字幕/nfo/图片/原有 strm）：原样复制
      if (!shouldCopySidecar(e.name, e.size)) continue;
      // 记录「远端存在、镜像里该有的旁挂文件」，供 prune 判断孤儿
      expectFiles.add(path.basename(joinRel(relDir, e.name)));
      const localFile = path.join(outRoot, localRel);
      const sideExists = !dirExisting || dirExisting.has(path.basename(localRel));
      if (useIdx ? idxHit(localRel, e)
        : (isFresh ? (sideExists && await isFresh(localRel, e)) : isFreshLocal(localFile, full))) { stats.skipped++; continue; }
      try {
        const buf = await adapter.download(e);
        if (!buf) { stats.failed++; continue; }
        await adapter.write(localRel, buf, e);
        if (useIdx) idx[localRel] = sigOf(e);
        stats.copied++;
      } catch (err) { console.warn(`  复制失败 ${localRel}: ${err.message}`); stats.failed++; dirFailed = true; }
      if (fileDelayMs) await sleep(fileDelayMs);
    }

    // ===== 孤儿 strm 清理（网盘已删除 → 镜像里对应的 .strm 删掉）=====
    // 只在「目录确实列到了东西」+「本目录没写失败」+「判定完整」时执行；
    // 115 偶发返回空列表是已知坑，所以 entries 为空时一律跳过，绝不删。
    if (prune && !dirFailed && entries.length > 0) {
      let localNames = [];
      let unknown = false;   // listLocal 返回 null = “未知目录内容”，本次跳过 prune
      try {
        if (dirExisting) localNames = [...dirExisting];
        else if (listLocal) {
          const got = await getLocal(relDir);
          if (Array.isArray(got)) localNames = [...got];
          else if (got == null) unknown = true;   // ← 不能把 null 当数组用
        } else localNames = fs.readdirSync(path.join(outRoot, relDir));
      } catch { localNames = []; }
      if (unknown) { /* 目标目录内容未知 → 整段 prune 跳过，绝不删 */ }
      // 孤儿判定：.strm 不在期望集合里；旁挂文件（nfo/图/字幕/mediainfo/oshash）同理。
      // 之前只清 .strm，网盘删掉片子后 nfo/poster/字幕会一直留着（镜像和网盘不一致）。
      const SIDECAR_RE = /\.(nfo|jpg|jpeg|png|webp|json|srt|ass|ssa|vtt|txt|sup|idx|sub)$/i;
      const stray = unknown ? [] : localNames.filter((n) => /\.strm$/i.test(n) && !expectStrm.has(n));
      const straySide = unknown ? [] : localNames.filter((n) => SIDECAR_RE.test(n) && !expectFiles.has(n));
      // 安全阀：一次性要删的量超过「本目录现有文件的一半（且 ≥3 个）」→ 判为可疑（列目录不全），跳过。
      // 分母不能用 strm 数：一个视频目录常有 1 strm + 5 旁挂，删 6 个但 strm 只有 1 →
      // 旧逻辑 limit=3，6>3 就跳过，导致每个视频目录的清理都被误判。
      const totalLocal = localNames.filter((n) => /\.strm$/i.test(n) || SIDECAR_RE.test(n)).length;
      const limit = Math.max(3, Math.ceil(totalLocal * 0.5));
      if (!unknown && stray.length + straySide.length > limit) {
        console.warn(`  跳过 prune（${relDir || '/'}）：待删 ${stray.length + straySide.length} 个 > 安全阀 ${limit}（本目录 ${totalLocal} 个文件），疑似列目录不全`);
        localNames = [];
      }
      for (const name of localNames) {
        const isStrm = /\.strm$/i.test(name);
        const isSide = SIDECAR_RE.test(name);
        if (!isStrm && !isSide) continue;
        if (isStrm && expectStrm.has(name)) continue;
        if (isSide && expectFiles.has(name)) continue;
        const rel = joinRel(relDir, name);
        const label = isStrm ? '孤儿 strm' : '孤儿旁挂';
        if (pruneDry) {
          console.log(`  [prune-dry] 将删除${label}: ${rel}`);
        } else {
          try {
            await adapter.remove?.(rel);
            console.log(`  删除${label}: ${rel}`);
          } catch (e) { console.warn(`  删除${label}失败 ${rel}: ${e.message}`); continue; }
        }
        stats.pruned++;
        if (useIdx) delete idx[rel];
      }
    }

    for (const d of entries.filter((x) => x.isDir)) {
      if (skipDirPattern && skipDirPattern.test(d.name)) { console.log(`  跳过非媒体目录 ${d.name}`); continue; }
      if (syncDirs.length && depth === 0 && !syncDirs.some((p) => p === d.name || p.startsWith(d.name + '/'))) continue;
      await walk(d.ref, joinRel(relDir, d.name), depth + 1);
      if (delayMs) await sleep(delayMs);
    }
  }

  await walk(rootRef, rootRel, 0);
  if (useIdx && writeIndex) {
    try { await writeIndex(idx); console.log(`  增量清单已更新：${Object.keys(idx).length} 条`); }
    catch (e) { console.warn(`  增量清单写入失败：${e.message}`); }
  }
  return { stats, stateNext };
}
