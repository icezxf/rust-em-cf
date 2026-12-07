import path from 'node:path';
import { VIDEO_EXT } from '../lib/media-ext.mjs';

/** 收尾清扫：来源根下所有「含子目录都没有视频」的目录整批删掉 */
export async function sweepNoVideoDirs(drive, sourcePath) {
  const caps = drive.capabilities || {};
  if (!caps.remove || !caps.list) return 0;
  let rootId = null;
  try { rootId = await drive.resolveDir(sourcePath); } catch { return 0; }
  let list = [];
  try { list = await drive.listDir(rootId); } catch { return 0; }
  let n = 0;
  for (const e of list) {
    if (!e.isDir) continue;
    const id = e.handle || e.id;
    if (!id) continue;
    if (await hasVideoDeep(drive, id)) continue;
    try { await drive.remove([id]); n++; } catch { /* ignore */ }
  }
  if (n) console.log(`   收尾清理：删除 ${n} 个已无视频的源目录`);
  return n;
}

/** 递归检查：这个目录（含所有子目录）里还有没有视频文件 */
export async function hasVideoDeep(drive, dirId, depth = 0) {
  if (depth > 6) return true;   // 太深就当有，保守不删
  let list = [];
  try { list = await drive.listDir(dirId); } catch { return true; }
  for (const e of list) {
    if (e.isDir) {
      if (e.handle && await hasVideoDeep(drive, e.handle, depth + 1)) return true;
    } else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) return true;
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
  } catch (e) { console.log(`   删除源目录失败 ${label}: ${e.message}`); return false; }
}
