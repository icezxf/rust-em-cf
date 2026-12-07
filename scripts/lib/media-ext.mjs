/** 统一的视频扩展名（刮削/同步/扫描共用一份，别再各写一份） */
export const VIDEO_EXTS = ['.mp4', '.mkv', '.avi', '.wmv', '.mov', '.flv', '.ts', '.m2ts', '.iso', '.rmvb', '.webm', '.m4v', '.strm'];
export const VIDEO_EXT = new Set(VIDEO_EXTS);
export const isVideoName = (name) => {
  const m = /(\.[^./]+)$/.exec(String(name || ''));
  return m ? VIDEO_EXT.has(m[1].toLowerCase()) : false;
};
