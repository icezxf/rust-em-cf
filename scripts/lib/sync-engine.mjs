/**
 * 通用「网盘 → 媒体树」同步引擎。
 * 各网盘只提供适配器（列目录 / 下载旁挂 / 拼播放地址 / 写文件），
 * 这里统一处理：视频→strm、旁挂复制、增量跳过、点文件、大小上限、限速、深度、计数、状态回写。
 */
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
  } = opts;
  const stats = { downloaded: 0, copied: 0, skipped: 0, failed: 0, dirs: 0 };
  const stateNext = full || !state ? {} : { ...state };

  const joinRel = (a, b) => [a, b].filter(Boolean).join('/').replace(/^\/+/, '');

  async function walk(dirRef, relDir, depth) {
    if (depth > maxDepth) { console.warn(`  跳过过深目录 ${relDir || '/'}`); return; }
    let entries = [];
    try { entries = await adapter.list(dirRef); }
    catch (e) { console.warn(`  列目录失败 ${relDir || '/'}: ${e.message}`); stats.failed++; return; }
    stats.dirs++;

    for (const e of entries.filter((x) => !x.isDir)) {
      const ext = path.extname(e.name).toLowerCase();
      const localRel = joinRel(relDir, e.name);

      if (adapter.isVideo(e, ext)) {
        const strmRel = joinRel(relDir, strmNameFor(e.name));
        const localFile = path.join(outRoot, strmRel);
        const prevRel = state ? state[e.ref] : undefined;
        if (prevRel === strmRel && isFreshLocal(localFile, full)) { stats.skipped++; continue; }
        try {
          const url = await adapter.playUrl(e, joinRel(relDir, e.name));
          await adapter.write(strmRel, url);
          if (state) stateNext[e.ref] = strmRel;
          if (prevRel && prevRel !== strmRel) await adapter.remove?.(prevRel);
          stats.downloaded++;
          if (onVideoDone) await onVideoDone(e, strmRel, prevRel);
        } catch (err) { console.warn(`  写入失败 ${strmRel}: ${err.message}`); stats.failed++; }
        if (fileDelayMs) await sleep(fileDelayMs);
        continue;
      }

      // 非视频（旁挂/字幕/nfo/图片/原有 strm）：原样复制
      if (!shouldCopySidecar(e.name, e.size)) continue;
      const localFile = path.join(outRoot, localRel);
      if (isFreshLocal(localFile, full)) { stats.skipped++; continue; }
      try {
        const buf = await adapter.download(e);
        if (!buf) { stats.failed++; continue; }
        await adapter.write(localRel, buf);
        stats.copied++;
      } catch (err) { console.warn(`  复制失败 ${localRel}: ${err.message}`); stats.failed++; }
      if (fileDelayMs) await sleep(fileDelayMs);
    }

    for (const d of entries.filter((x) => x.isDir)) {
      if (skipDirPattern && skipDirPattern.test(d.name)) { console.log(`  跳过非媒体目录 ${d.name}`); continue; }
      if (syncDirs.length && depth === 0 && !syncDirs.some((p) => p === d.name || p.startsWith(d.name + '/'))) continue;
      await walk(d.ref, joinRel(relDir, d.name), depth + 1);
      if (delayMs) await sleep(delayMs);
    }
  }

  await walk(rootRef, rootRel, 0);
  return { stats, stateNext };
}
