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
