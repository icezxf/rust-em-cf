/**
 * 通用「网盘 → 媒体树」同步引擎（QMS 同款思路：两边各列一遍，多的删、少的补）。
 *
 * 对应关系只有一条：
 *   源里的视频   → 镜像 <基名>.strm
 *   源里的其它文件 → 镜像同名原样同步
 * 镜像里没有对应源文件的（文件和目录）→ 删除。
 *
 * 关键点：镜像那一侧**每轮真实列目录**（listLocal），不维护任何持久化索引 ——
 * 索引一旦不全就会出现「该跳过的不跳过（慢）」或「该留的被当成孤儿（误删）」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { shouldCopySidecar, strmNameFor } from './sync-shared.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, Number(ms) || 0));

/** 有限并发执行（OneDrive 读写无风控；115 API 由令牌桶限 1 QPS，不受影响） */
async function mapLimit(items, limit, fn) {
  const list = [...(items || [])];
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i).catch((e) => {
        console.warn(`  并发任务失败: ${String((e && e.message) || e).slice(0, 80)}`);
        return null;
      });
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * @param {object} adapter
 *   list(dirRef) -> [{name, isDir, size, ref, ...}]
 *   isVideo(entry, ext) -> bool
 *   playUrl(entry, relPath) -> string       源视频 → 播放地址（写进 strm）
 *   download(entry) -> Buffer|null          源旁挂下载
 *   write(rel, content, entry) -> Promise   写镜像
 *   remove(rel) / removeDir(rel)            删镜像文件/目录
 * @param {object} opts
 *   rootRef/rootRel/outRoot/full/maxDepth/skipDirPattern/syncDirs/delayMs/fileDelayMs
 *   prune/pruneDry：是否删除镜像里多出来的东西（默认 false）
 *   listLocal(relDir) -> {files:[], dirs:[]} | null   镜像目录真实内容（null=未知，本目录不删）
 */
export async function runSync(adapter, opts = {}) {
  const {
    rootRef, rootRel = '', outRoot, full = false,
    maxDepth = 12, skipDirPattern = null, syncDirs = [],
    delayMs = 0, fileDelayMs = 0,
    prune = false, pruneDry = false, verifyDirBeforePrune = null,
    fileConcurrency = 8,
    listLocal: listLocalOpt = null,
  } = opts;
  // 兼容两种传法：opts.listLocal 或 adapter.listLocal
  const listLocal = listLocalOpt || (adapter && adapter.listLocal) || null;
  const stats = { downloaded: 0, copied: 0, skipped: 0, failed: 0, dirs: 0, pruned: 0, dirsPruned: 0 };
  const joinRel = (a, b) => [a, b].filter(Boolean).join('/').replace(/^\/+/, '');

  /** 读镜像目录真实内容：{files, dirs}；拿不到返回 null（该目录一律不删） */
  async function readMirror(relDir) {
    if (listLocal) {
      try {
        const got = await listLocal(relDir);
        if (!got || (!Array.isArray(got.files) && !Array.isArray(got.dirs))) return null;
        return { files: got.files || [], dirs: got.dirs || [] };
      } catch { return null; }
    }
    try {
      const abs = path.join(outRoot, relDir);
      const ents = fs.readdirSync(abs, { withFileTypes: true });
      return {
        files: ents.filter((x) => x.isFile()).map((x) => x.name),
        dirs: ents.filter((x) => x.isDirectory()).map((x) => x.name),
      };
    } catch { return null; }
  }

  async function walk(dirRef, relDir, depth) {
    if (depth > maxDepth) { console.warn(`  跳过过深目录 ${relDir || '/'}`); return; }
    let entries = null;
    try { entries = await adapter.list(dirRef); }
    catch (e) {
      // 列目录失败 = 不知道目录里有什么 → 本轮该目录一律不动（不写也不删）
      console.warn(`  列目录失败 ${relDir || '/'}: ${String((e && e.message) || e).slice(0, 80)}`);
      stats.failed++;
      return;
    }
    stats.dirs++;
    if (stats.dirs % 50 === 0) {
      console.log(`  [进度] ${stats.dirs} 个目录 | 写 strm ${stats.downloaded} | 旁挂 ${stats.copied} | 跳过 ${stats.skipped} | 删 ${stats.pruned}/${stats.dirsPruned}`);
    }

    let srcFiles = (entries || []).filter((x) => !x.isDir);
    const srcDirs = (entries || []).filter((x) => x.isDir);

    // 镜像现状（真实列目录）
    const mirror = await readMirror(relDir);
    const mirrorFiles = mirror ? new Set(mirror.files) : null;
    const mirrorDirs = mirror ? new Set(mirror.dirs) : null;

    // 同名不同扩展的视频（X.mp4 + X.mkv）→ strmNameFor 都得到 X.strm：
    // 两个都处理会让同一个 strm 反复被覆盖（签名交替命中不了 → 每轮都重写）。
    // 只留一个：体积大的优先，其次 mtime 新的，再按名称排序（保证稳定）。
    {
      const best = new Map();
      for (const e of srcFiles) {
        const ext = path.extname(e.name).toLowerCase();
        if (!adapter.isVideo(e, ext)) continue;
        const name = strmNameFor(e.name);
        const cur = best.get(name);
        if (!cur) { best.set(name, e); continue; }
        const ds = (Number(e.size) || 0) - (Number(cur.size) || 0);
        const dm = (Number(e.mtime) || 0) - (Number(cur.mtime) || 0);
        if (ds > 0 || (ds === 0 && (dm > 0 || (dm === 0 && String(e.name) < String(cur.name))))) best.set(name, e);
      }
      const dropped = [];
      srcFiles = srcFiles.filter((e) => {
        const ext = path.extname(e.name).toLowerCase();
        if (!adapter.isVideo(e, ext)) return true;
        const keep = best.get(strmNameFor(e.name)) === e;
        if (!keep) dropped.push(e.name);
        return keep;
      });
      if (dropped.length) {
        console.warn(`  同名视频多扩展，只处理一个（丢弃 ${dropped.join(', ')}）`);
      }
    }

    // 本轮应该存在的镜像文件名：源视频 → .strm，其它同名
    const expect = new Set();
    for (const e of srcFiles) {
      const ext = path.extname(e.name).toLowerCase();
      expect.add(adapter.isVideo(e, ext) ? strmNameFor(e.name) : e.name);
    }

    // 递归清单先算好（下面 prune 判断「哪些目录该保留」要用到 keepDirs）
    const keepDirs = new Set();
    const dirsToWalk = srcDirs.filter((d) => {
      if (skipDirPattern && skipDirPattern.test(d.name)) { console.log(`  跳过非媒体目录 ${d.name}`); return false; }
      if (syncDirs.length && depth === 0 && !syncDirs.some((p) => p === d.name || p.startsWith(d.name + '/'))) return false;
      keepDirs.add(d.name);
      return true;
    });

    await mapLimit(srcFiles, fileConcurrency, async (e) => {
      const ext = path.extname(e.name).toLowerCase();
      if (adapter.isVideo(e, ext)) {
        const strmName = strmNameFor(e.name);
        const strmRel = joinRel(relDir, strmName);
        // 直链是按 pickcode 现拼的：网盘重传后 pickcode 会变，所以不能只看「文件存在」。
        // 做法是先读现有 strm 比对内容（读比写便宜），不一致才重写。
        try {
          const url = await adapter.playUrl(e, joinRel(relDir, e.name));
          if (!url) { stats.failed++; return; }
          // 已存在且内容一致 → 跳过写入（读一个小文本比写便宜；不依赖任何持久化状态）
          const exists = mirrorFiles && mirrorFiles.has(strmName);
          // 签名命中（adapter 提供 isFreshRemote：pickcode|size|mtime|origin 没变）
          // → 连「读 OneDrive 比对」都省掉。实测 3937 个文件/轮，占 2 分钟里的大部分。
          if (!full && exists && typeof adapter.isFreshRemote === "function"
              && adapter.isFreshRemote(strmRel, e)) {
            stats.skipped++;
            return;
          }
          if (!full && exists && adapter.readText) {
            const cur = await adapter.readText(strmRel).catch(() => null);
            if (cur != null && String(cur).trim() === String(url).trim()) { stats.skipped++; return; }
          }
          await adapter.write(strmRel, url, e);
          stats.downloaded++;
        } catch (err) { console.warn(`  写 strm 失败 ${strmRel}: ${String(err.message || err).slice(0, 60)}`); stats.failed++; }
        if (fileDelayMs) await sleep(fileDelayMs);
        return;
      }
      // 非视频：原样同步（镜像里已有同名文件就跳过，除非 --full）
      if (!shouldCopySidecar(e.name, e.size)) return;
      if (!full && mirrorFiles && mirrorFiles.has(e.name)) { stats.skipped++; return; }
      const rel = joinRel(relDir, e.name);
      try {
        const buf = await adapter.download(e);
        if (!buf) { stats.failed++; return; }
        await adapter.write(rel, buf, e);
        stats.copied++;
      } catch (err) { console.warn(`  复制失败 ${rel}: ${String(err.message || err).slice(0, 60)}`); stats.failed++; }
      if (fileDelayMs) await sleep(fileDelayMs);
    });

    // 删镜像里多出来的文件（只删「源没列出来的」；镜像目录列不到就整个跳过）
    // 复核：调用方可用 verifyDirBeforePrune 在删除前再真实列一遍源目录，
    // 发现「真实目录比清单多」就说明本轮清单残缺（分页截断/缓存），此时整个目录都不删。
    let pruneAllowed = prune && !!mirrorFiles;
    // 待删项：镜像里有、源里没有（文件）+ 镜像里多余的目录。
    // 只有「确实要删东西」时才做「真实列一遍」的复核 —— 复核本身是一次源盘 API 调用
    // （115 是 1 QPS），以前每个目录都无条件复核：700 个目录 × 1s ≈ 12 分钟纯等待，
    // 而这些目录绝大多数一个文件都不用删（2026-12-14 实测：写 0 / 旁挂 0 / 删 0）。
    // 没有待删项时复核毫无意义（不删任何东西，不存在误删风险）。
    const filesToDelete = pruneAllowed && mirrorFiles
      ? [...mirrorFiles].filter((name) => !expect.has(name)) : [];
    const dirsToDelete = pruneAllowed && mirrorDirs
      ? [...mirrorDirs].filter((name) => !keepDirs.has(name)) : [];
    if (pruneAllowed && (filesToDelete.length || dirsToDelete.length)
        && typeof verifyDirBeforePrune === "function") {
      try {
        // 必须传「当前目录」的 ref（walk 的 dirRef），不是 rootRef：
        // 传 rootRef 时复核永远在比较根目录（必然一致）→ 子目录的清单漏项保护失效
        // → 子目录里被清单漏掉的文件会被当成「多余」真删掉（删了下一轮又写回，循环）。
        const okToPrune = await verifyDirBeforePrune(relDir, dirRef);
        if (!okToPrune) { pruneAllowed = false; console.warn(`  跳过删除 ${relDir || "/"}：复核判定源清单不完整`); }
      } catch (e) {
        pruneAllowed = false;
        console.warn(`  跳过删除 ${relDir || "/"}：复核失败 ${String((e && e.message) || e).slice(0, 60)}`);
      }
    }
    if (pruneAllowed && mirrorFiles) {
      for (const name of filesToDelete) {
        const rel = joinRel(relDir, name);
        if (pruneDry) { console.log(`  [prune-dry] 删除多余文件: ${rel}`); stats.pruned++; continue; }
        try { await adapter.remove?.(rel); stats.pruned++; console.log(`  删除多余文件: ${rel}`); }
        catch (e) { console.warn(`  删除多余文件失败 ${rel}: ${String((e && e.message) || e).slice(0, 60)}`); }
      }
    }

    if (pruneAllowed && mirrorDirs) {
      for (const name of dirsToDelete) {
        const rel = joinRel(relDir, name);
        if (pruneDry) { console.log(`  [prune-dry] 删除多余目录: ${rel}`); stats.dirsPruned++; continue; }
        try { await adapter.removeDir?.(rel); stats.dirsPruned++; console.log(`  删除多余目录: ${rel}`); }
        catch (e) { console.warn(`  删除多余目录失败 ${rel}: ${String((e && e.message) || e).slice(0, 60)}`); }
      }
    }
    await mapLimit(dirsToWalk, fileConcurrency, async (d) => {
      await walk(d.ref, joinRel(relDir, d.name), depth + 1);
      if (delayMs) await sleep(delayMs);
    });
  }

  await walk(rootRef, rootRel, 0);
  return { stats };
}
