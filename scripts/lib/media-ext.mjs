/** 统一的视频扩展名（刮削/同步/扫描共用一份，别再各写一份） */
export const VIDEO_EXTS = ['.mp4', '.mkv', '.avi', '.wmv', '.mov', '.flv', '.ts', '.m2ts', '.iso', '.rmvb', '.webm', '.m4v', '.strm'];
export const VIDEO_EXT = new Set(VIDEO_EXTS);

/**
 * 刮削/整理时的「源视频」扩展名：排除 .strm。
 * .strm 只是指向远端视频的指针文件（媒体库里算视频），
 * 但整理源目录时绝不能被当成视频分片——否则会：
 *   · 被改名成 -cdN，凭空多出 cd3/cd4/cd5
 *   · 被 ffprobe 探测（文本文件 → Invalid data → mediainfo 失败）
 */
export const SOURCE_VIDEO_EXT = new Set(VIDEO_EXTS.filter((e) => e !== '.strm'));

/**
 * 去掉分片后缀，得到「基础名」。规则与 QMS scanner.go:34 的 cdPartRegex 一致：
 *   (?i)([-_]?(cd|part|disc|disk)\d+)   —— 分隔符可有可无，四种写法都认
 * 扫描入库用它把多分片（cd1/cd2、part1、Disc3、disk2）合并成一个条目。
 */
export function getBaseStem(stem) {
  const s = String(stem || '');
  const m = s.match(/^(.*?)([-_]?(?:cd|part|disc|disk)\d+)$/i);
  return m && m[1] ? m[1] : s;
}

/** 取分片序号（cd2 → 2）；没有分片后缀返回 0。用于按数字排序而不是字符串排序 */
export function cdPartNum(name) {
  // 允许直接传带扩展名的文件名（xxx-cd2.strm）
  const stem = String(name || '').replace(/\.[a-z0-9]{1,6}$/i, '');
  const m = stem.match(/[-_]?(?:cd|part|disc|disk)(\d+)$/i);
  return m ? Number(m[1]) : 0;
}
