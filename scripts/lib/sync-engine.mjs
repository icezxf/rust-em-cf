/**
 * 通用「网盘 → 媒体树」同步引擎。
 * 各网盘只提供适配器（列目录 / 下载旁挂 / 拼播放地址 / 写文件），
 * 这里统一处理：视频→strm、旁挂复制、增量跳过、点文件、大小上限、限速、深度、计数、状态回写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isFreshLocal, shouldCopySidecar, strmNameFor } from './sync-shared.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Number(ms) || 0));

/** 有限并发执行（下载旁挂 / 写 OneDrive 都是 IO 等待，并发能大幅提速；不碰 115 的 1 QPS） */
async function mapLimit(items, limit, fn) {
  const list = [...(items || [])];
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i).catch((e) => { console.warn(`  并发任务失败: ${(e && e.message || e).slice(0, 80)}`); return null; });
    }
  });
  await Promise.all(workers);
  return out;
}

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
    fileConcurrency = 8,   // 文件级/目录级并发（OneDrive 读写无风控，卡的是 115 API 的 1 QPS 令牌桶）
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
  // 索引定期落盘：整轮跑完才写的话，一旦被杀（取消/超时/断网）进度全丢，
  // 下一轮又要全量重下 —— 我们之前就卡在这个恶性循环里。
  let idxDirty = 0;
  const idxFlushEvery = Number(opts.indexFlushEvery || 50);
  const idxTouch = async () => {
    idxDirty += 1;
    if (useIdx && writeIndex && idxFlushEvery > 0 && idxDirty >= idxFlushEvery) {
      idxDirty = 0;
      try { await writeIndex(idx); } catch { /* 落盘失败不影响继续 */ }
    }
  };

  const joinRel = (a, b) => [a, b].filter(Boolean).join('/').replace(/^\/+/, '');
  /** 某个相对路径所在目录（或任一祖先）的源扫描是否不可信（列空/列失败） */
  function idxDirUntrusted(rel) {
    const parts = String(rel || '').split('/');
    let cur = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      if (untrustedDirs.has(cur)) return true;
    }
    return false;
  }

  // 本轮「源里真实存在的文件」全集（相对路径）。QMS 做法：全列源记入内存缓存，
  // 同步结束后独立 walk 目标树，凡是本轮清单里没有的文件就删。
  // 关键：不能用「遍历源目录时顺手 prune」——源里整个目录被删时根本不会 walk 到它，
  // 对应镜像目录就永远残留（这正是「已删除的 strm 目录还在」的根因）。
  const expectPaths = new Set();
  // 源目录「列为空/列失败」的集合：这些目录不可信，prune 时跳过（115 偶发返回空列表的坑）
  const untrustedDirs = new Set();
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
    catch (e) {
      console.warn(`  列目录失败 ${relDir || '/'}: ${e.message}`);
      stats.failed++;
      // 关键：列目录失败 = 不知道这个目录里有什么，必须标记不可信，
      // 否则它的文件没进 expectPaths，prune 会把它们当孤儿删掉（曾误删 1000+ 文件）。
      untrustedDirs.add(relDir);
      return;
    }
    stats.dirs++;
    if (entries.length === 0) untrustedDirs.add(relDir);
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

    // 每目录内文件级并发：新鲜度判断 / 下载旁挂 / 写 OneDrive 都是 IO 等待，
    // 并发 4 路能大幅提速；115 的列目录仍走令牌桶 1 QPS（不受影响）。
    await mapLimit(entries.filter((x) => !x.isDir), fileConcurrency, async (e) => {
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
        expectPaths.add(strmRel);
        if (freshVideo) { stats.skipped++; if (state) stateNext[e.ref] = strmRel; return; }
        try {
          const url = await adapter.playUrl(e, joinRel(relDir, e.name));
          await adapter.write(strmRel, url, e);
          if (useIdx) idx[strmRel] = sigOf(e);
          await idxTouch();
          if (state) stateNext[e.ref] = strmRel;
          if (prevRel && prevRel !== strmRel) await adapter.remove?.(prevRel);
          stats.downloaded++;
          if (onVideoDone) await onVideoDone(e, strmRel, prevRel);
        } catch (err) { console.warn(`  写入失败 ${strmRel}: ${err.message}`); stats.failed++; dirFailed = true; }
        if (fileDelayMs) await sleep(fileDelayMs);
        return;
      }

      // 非视频（旁挂/字幕/nfo/图片/原有 strm）：原样复制
      if (!shouldCopySidecar(e.name, e.size)) return;
      expectPaths.add(localRel);   // 全局期望清单（QMS 模式）
      expectFiles.add(path.basename(joinRel(relDir, e.name)));
      const localFile = path.join(outRoot, localRel);
      const sideExists = !dirExisting || dirExisting.has(path.basename(localRel));
      if (useIdx ? idxHit(localRel, e)
        : (isFresh ? (sideExists && await isFresh(localRel, e)) : isFreshLocal(localFile, full))) { stats.skipped++; return; }
      try {
        const buf = await adapter.download(e);
        if (!buf) { stats.failed++; return; }
        await adapter.write(localRel, buf, e);
        if (useIdx) idx[localRel] = sigOf(e);
        stats.copied++;
        await idxTouch();
      } catch (err) { console.warn(`  复制失败 ${localRel}: ${err.message}`); stats.failed++; dirFailed = true; }
      if (fileDelayMs) await sleep(fileDelayMs);
    });

    // 目录级并发：多个目录并行处理。115 的列目录走令牌桶（1 QPS 自动串行化），
    // 所以并发只会让 OneDrive 读写重叠，不会突破 115 的限流。
    const dirs = entries.filter((x) => x.isDir).filter((d) => {
      if (skipDirPattern && skipDirPattern.test(d.name)) { console.log(`  跳过非媒体目录 ${d.name}`); return false; }
      if (syncDirs.length && depth === 0 && !syncDirs.some((p) => p === d.name || p.startsWith(d.name + '/'))) return false;
      return true;
    });
    await mapLimit(dirs, Math.max(2, fileConcurrency), async (d) => {
      await walk(d.ref, joinRel(relDir, d.name), depth + 1);
      if (delayMs) await sleep(delayMs);
    });
  }

  await walk(rootRef, rootRel, 0);

  // ===== 索引驱动 prune（优先）：完全不用遍历目标树 =====
  // 增量清单就是我们写过的所有文件；源里已经没有的，逐个删掉即可。
  // 之前是「再遍历一遍目标树」（每目录 1.5~2s × 几百目录 = 十几分钟），这是 115 同步慢的主因。
  if (prune && useIdx) {
    const SIDECAR_RE2 = /\.(nfo|jpg|jpeg|png|webp|json|srt|ass|ssa|vtt|txt|sup|idx|sub|strm)$/i;
    const toDelete = [];
    for (const rel of Object.keys(idx)) {
      if (!SIDECAR_RE2.test(rel)) continue;
      if (expectPaths.has(rel)) continue;   // 本轮源里还有 → 保留
      if (idxDirUntrusted(rel)) continue;   // 所在目录源列空/失败 → 不可信，跳过
      toDelete.push(rel);
    }
    for (const rel of toDelete) {
      if (pruneDry) { console.log(`  [prune-dry] 删除孤儿: ${rel}`); stats.pruned++; delete idx[rel]; continue; }
      try { await adapter.remove?.(rel); stats.pruned++; console.log(`  删除孤儿: ${rel}`); delete idx[rel]; }
      catch (e) { console.warn(`  删除孤儿失败 ${rel}: ${e.message}`); }
    }
    // 空目录：按「被删路径的祖先目录」从深到浅判断，目录下既无剩余清单项、也无本轮期望 → 删
    const dirSet = new Set();
    for (const rel of toDelete) {
      const parts = rel.split('/');
      for (let i = parts.length - 1; i > 0; i -= 1) dirSet.add(parts.slice(0, i).join('/'));
    }
    const orderedDirs = [...dirSet].sort((a, b) => b.split('/').length - a.split('/').length);
    for (const d of orderedDirs) {
      if (!d || d === rootRel || untrustedDirs.has(d)) continue;
      const hasIdx = Object.keys(idx).some((k) => k.startsWith(d + '/'));
      if (hasIdx) continue;
      let hasExpect = false;
      for (const p of expectPaths) { if (p.startsWith(d + '/')) { hasExpect = true; break; } }
      if (hasExpect) continue;
      if (pruneDry) { console.log(`  [prune-dry] 删除空目录: ${d}`); continue; }
      try { await adapter.removeDir?.(d); console.log(`  删除空目录: ${d}`); stats.dirsPruned = (stats.dirsPruned || 0) + 1; }
      catch (e) { console.warn(`  删除空目录失败 ${d}: ${e.message}`); }
    }
    console.log(`  索引驱动 prune：删除 ${stats.pruned} 个孤儿文件、${stats.dirsPruned || 0} 个空目录（未遍历目标树）`);
  }

  // ===== 全局 prune：独立遍历目标树，删掉本轮源清单里不存在的文件（QMS 模式）=====
  if (prune && !(useIdx && Object.keys(idx).length > 0)) {
    const SIDECAR_RE = /\.(nfo|jpg|jpeg|png|webp|json|srt|ass|ssa|vtt|txt|sup|idx|sub|strm)$/i;
    /** @returns {boolean} 该目录现在是否已空（被删除 或 本来无内容） */
    async function pruneWalk(relDir, depth) {
      if (depth > maxDepth) return false;
      if (untrustedDirs.has(relDir)) return false;   // 源目录列为空/失败 → 不可信，跳过
      let names = null;
      // repo 树：目标就在本地 fs，直接列；远端树：用调用方的 listLocal（QMS 的 filepath.Walk 语义）
      try {
        if (fs.existsSync(path.join(outRoot, relDir))) {
          names = fs.readdirSync(path.join(outRoot, relDir), { withFileTypes: true })
            .filter((x) => x.isFile()).map((x) => x.name);
        } else names = await getLocal(relDir);
      } catch { names = null; }
      // 目标目录列不出来 → 跳过（绝不猜着删）
      if (!Array.isArray(names)) return false;
      // 删除孤儿：源里已不存在的 strm/旁挂。信任本轮完整源扫描（QMS 同款，不用 50% 阈值）。
      for (const name of names) {
        if (!SIDECAR_RE.test(name)) continue;
        const rel = joinRel(relDir, name);
        if (expectPaths.has(rel)) continue;   // 本轮源里有 → 保留
        if (pruneDry) { console.log(`  [prune-dry] 删除孤儿: ${rel}`); stats.pruned++; continue; }
        try { await adapter.remove?.(rel); stats.pruned++; console.log(`  删除孤儿: ${rel}`); }
        catch (e) { console.warn(`  删除孤儿失败 ${rel}: ${e.message}`); }
      }
      // 递归子目录（并发），拿到「每个子目录是否已空」
      let subs = [];
      try {
        if (fs.existsSync(path.join(outRoot, relDir))) {
          subs = fs.readdirSync(path.join(outRoot, relDir), { withFileTypes: true })
            .filter((x) => x.isDirectory()).map((x) => x.name);
        } else if (adapter.listTargetDirs) subs = await adapter.listTargetDirs(relDir);
      } catch { subs = []; }
      const childEmptied = await mapLimit(subs, Math.max(2, fileConcurrency), async (d) => {
        return await pruneWalk(joinRel(relDir, d), depth + 1);
      });
      // 关键修正：判断本目录是否为空，要看「子目录递归后是否真的空了」，
      // 不能再用删之前的 subs.length（否则子目录删掉后父目录永远不算空，整条链残留）。
      const remainingFiles = names.filter((n) => expectPaths.has(joinRel(relDir, n)));
      const anyChildLeft = childEmptied.some((r) => r !== true);
      const empty = remainingFiles.length === 0 && !anyChildLeft;
      if (empty && relDir && relDir !== rootRel && adapter.removeDir) {
        if (pruneDry) { console.log(`  [prune-dry] 删除空目录: ${relDir}`); return true; }
        try { await adapter.removeDir(relDir); console.log(`  删除空目录: ${relDir}`); stats.dirsPruned = (stats.dirsPruned || 0) + 1; return true; }
        catch (e) { console.warn(`  删除空目录失败 ${relDir}: ${e.message}`); return false; }
      }
      return empty;
    }

    await pruneWalk(rootRel, 0);
  }

  if (useIdx && writeIndex) {
    try { await writeIndex(idx); console.log(`  增量清单已更新：${Object.keys(idx).length} 条`); }
    catch (e) { console.warn(`  增量清单写入失败：${e.message}`); }
  }
  return { stats, stateNext };
}
