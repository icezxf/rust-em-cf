/**
 * 番号识别：从文件名/目录名里提取 JAV 番号。
 *
 * 覆盖常见写法（参考 QMS avscrape/code.go 的思路，但不做字典归一）：
 *   SSIS-698 / ssis698 / SSIS_698 / SSIS 698
 *   FC2-PPV-1234567 / fc2-1234567
 *   123456_01（无码常见的「番号_分片」）
 *   4K、中文字幕、[标签] 之类前后缀会被忽略
 */

const NOISE = /(^|\s)(4k|8k|uhd|hd|fhd|中文字幕|中字|无码流出|流出|-c|-c\d+|uncensored|leaked)(\s|$)/gi;

/** 归一化成 SSIS-698 这种标准形式；识别不到返回 '' */
const BLACKLIST = new Set(['BV', 'AV', 'CBA', 'NBA', 'FIFA', 'UEFA', 'HDR', 'UHD', 'WEB', 'DL', 'REMUX', 'TS', 'H265', 'H264', 'X265', 'X264', 'AAC', 'DTS', 'FLAC']);

/** 番号数字部分归一（QMS normalizeNumPart）：去前导零、至少 3 位 */
function normalizeDigits(num) {
  let t = String(num || '').replace(/^0+/, '');
  if (!t) t = '0';
  while (t.length < 3) t = '0' + t;
  return t;
}

/**
 * 番号匹配（QMS code.go:29 matchCodePart 的等价实现）
 * 两条正则按顺序试：带分隔符 → 不带分隔符；命中即返回 PREFIX-数字。
 */
function matchCodePart(text) {
  const s = String(text || '');
  for (const re of [/(\d?[A-Z]+)[-_\s](\d+)/, /(\d?[A-Z]+)(\d+)/]) {
    const m = re.exec(s);
    if (!m) continue;
    const prefix = m[1].toUpperCase();
    if (BLACKLIST.has(prefix)) continue;      // MP4/CD/4K/HD… 这类不是番号
    return `${prefix}-${normalizeDigits(m[2])}`;
  }
  return '';
}

/**
 * 从文件名/目录名提取番号（严格照 QMS code.go:63 ExtractCode）：
 *   ① 去扩展名 → 大写
 *   ② FC2 特判：FC2[-_]?PPV[-_]?(\d{5,7})
 *   ③ 有 @ 就只匹配 @ 之后（跳过 hhd800.com@ / 4k2.me@ 这类域名前缀）
 *   ④ 否则整体匹配（番号可以出现在名字中间，例如「98花堂ipx398」）
 */
export function extractCode(input) {
  let name = String(input || '').replace(/\.[a-z0-9]+$/i, '');
  name = name.toUpperCase();

  const fc2 = /FC2[-_]?PPV[-_]?(\d{5,7})/.exec(name);
  if (fc2) return `FC2-PPV-${fc2[1]}`;

  const at = name.lastIndexOf('@');
  if (at >= 0 && at < name.length - 1) {
    const c = matchCodePart(name.slice(at + 1));
    if (c) return c;
  }
  return matchCodePart(name);
}

export function looksLikeVideoName(name) {
  return /\.(mp4|mkv|avi|wmv|mov|ts|m2ts|rmvb|flv|iso)$/i.test(String(name || ""));
}
