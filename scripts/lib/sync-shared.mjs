/**
 * 各网盘同步器（115 / 139 / openlist / 以后新增）共用的规则与纯函数。
 * 只放「判断与命名」这类无副作用逻辑；列目录/下载/写入仍由各自驱动实现。
 */
import fs from 'node:fs';

/** 旁挂文件大小上限（超过不复制，避免把原盘/镜像塞进媒体树） */
export const MAX_SIDECAR_BYTES = 20 * 1024 * 1024;

/** 点文件一律跳过（.DS_Store、.gitkeep 等） */
export const isDotfile = (name) => String(name || '').startsWith('.');

/** 视频文件对应的 strm 文件名：xxx.mkv → xxx.strm */
export const strmNameFor = (videoName) => String(videoName || '').replace(/\.[^.]+$/, '') + '.strm';

/** 增量是否可跳过：非全量 + 本地已有非空文件 */
export const isFreshLocal = (localFile, full) => {
  if (full) return false;
  try { return fs.existsSync(localFile) && fs.statSync(localFile).size > 0; } catch { return false; }
};

/** 是否值得作为旁挂文件复制（非视频分支里用） */
export const shouldCopySidecar = (name, size) => {
  if (isDotfile(name)) return false;
  if (Number(size) > MAX_SIDECAR_BYTES) return false;
  return true;
};
