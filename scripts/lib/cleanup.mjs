import path from 'node:path';
import { SOURCE_VIDEO_EXT } from '../lib/media-ext.mjs';

// QMS cleanup.go 的口径：≥1G 才算「有效视频」，小体积视频（预告/样片）视为残留
const CLEANUP_MIN_VIDEO = 1 << 30;
// QMS cleanupMaxDeletesPerScan：单次扫描最多删 100 棵残留子树
const CLEANUP_MAX_DELETES = 100;

/** 收尾清扫：来源根下所有「含子目录都没有视频」的目录整批删掉 */
export async function sweepNoVideoDirs(drive, sourcePath) {
  const caps = drive.capabilities || {};
  if (!caps.remove || !caps.list) return 0;
  let rootId = null;
  try { rootId = await drive.resolveDir(sourcePath); } catch { return 0; }
  let list = [];
  try { list = await drive.listDir(rootId); } catch { return 0; }
  let n = 0;
  let scanned = 0;
  const skipped = [];
  for (const e of list) {
    if (!e.isDir) continue;
    const id = e.handle || e.id;
    if (!id) continue;
    scanned += 1;
    if (n >= CLEANUP_MAX_DELETES) { console.log(`   收尾清理：已达单次上限 ${CLEANUP_MAX_DELETES}，剩余留待下次`); break; }
    if (await hasVideoDeep(drive, id)) { skipped.push(e.name); continue; }
    try { await drive.remove([id]); n++; }
    catch { if (await purgeThenRemove(drive, id, e.name)) n++; }
  }
  // 打日志：扫了几个、删了几个、因「还有视频」跳过哪些，避免清理静默
  console.log(`   收尾清理：扫描 ${scanned} 个子目录，删除 ${n} 个` +
    (skipped.length ? `，保留（仍有视频）：${skipped.slice(0, 5).join('、')}${skipped.length > 5 ? '…' : ''}` : ''));
  return n;
}

/**
 * 先把目录里的残留清掉，再删目录。
 * 115/大多数网盘不支持删除非空目录（返回 990003 操作失败），
 * 而源目录里常留下「和成品同名、搬不过去」的旧图，所以要先清空。
 * 只有确认过「整棵子树没有视频」才会走到这里。
 */
async function purgeThenRemove(drive, dirId, label = '', depth = 0) {
  if (depth > 6) return false;
  let kids = [];
  try { kids = await drive.listDir(dirId); } catch { return false; }
  const files = kids.filter((k) => !k.isDir && k.id);
  if (files.length) {
    try {
      await drive.remove(files.map((k) => ({ id: k.id, parentCid: String(dirId) })));
      console.log(`   清理残留文件 ${files.length} 个${label ? '（' + label + '）' : ''}：${files.slice(0, 5).map((k) => k.name).join('、')}${files.length > 5 ? '…' : ''}`);
    } catch (e) { console.log(`   清理残留文件失败 ${label}: ${e.message}`); return false; }
  }
  for (const d of kids.filter((k) => k.isDir && (k.handle || k.id))) {
    await purgeThenRemove(drive, d.handle || d.id, label ? label + '/' + d.name : d.name, depth + 1);
  }
  try { await drive.remove([dirId]); return true; } catch { return false; }
}

/** 递归检查：这个目录（含所有子目录）里还有没有视频文件 */
export async function hasVideoDeep(drive, dirId, depth = 0) {
  if (depth > 6) return true;   // 太深就当有，保守不删
  let list = [];
  try { list = await drive.listDir(dirId); } catch { return true; }
  for (const e of list) {
    if (e.isDir) {
      if (e.handle && await hasVideoDeep(drive, e.handle, depth + 1)) return true;
    } else if (SOURCE_VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
      // QMS 口径：≥1G 才算有效视频；体积未知时保守当作有效视频（不删）
      const size = Number(e.size || 0);
      if (!size || size >= CLEANUP_MIN_VIDEO) return true;
    }
  }
  return false;
}

/**
 * 删掉「已经没有视频」的源目录（含子目录一起判断），一次调用。
 * 用户口径：一个目录包括子目录都没有视频了，就整个删掉（残留的 nfo/图片不阻止删除）。
 */
export async function removeSourceDirOnce(drive, dirId, rootId, label = '') {
  const caps = drive.capabilities || {};
  if (!caps.remove || !caps.list || !dirId) return false;
  if (rootId && String(dirId) === String(rootId)) {
    console.log(`   源目录是来源根，不删除（${label || dirId}）`);
    return false;
  }
  if (await hasVideoDeep(drive, dirId)) {
    console.log(`   源目录（含子目录）还有视频，不删除（${label || dirId}）`);
    return false;
  }
  try {
    await drive.remove([dirId]);
    console.log(`   已删除源目录（含子目录已无视频）${label ? '：' + label : ''}`);
    return true;
  } catch (e) {
    // 非空目录删不掉（115 返回 990003）：先清残留再删
    if (await purgeThenRemove(drive, dirId, label)) {
      console.log(`   已删除源目录（先清空残留）${label ? '：' + label : ''}`);
      return true;
    }
    console.log(`   删除源目录失败 ${label}: ${e.message}`);
    return false;
  }
}
