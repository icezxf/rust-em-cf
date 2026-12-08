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

export function extractCode(input) {
  const raw = String(input || '').replace(/\.[a-z0-9]+$/i, '');
  // 去掉开头的 [标签]/(年份)/4K 等噪声，只保留主体
  let s = raw.replace(/^[\s\[【(（][^\]】)）]{0,20}[\]】)）]\s*/g, '').trim();
  s = s.replace(NOISE, ' ').trim();

  // 只认「出现在开头」的番号：JAV 文件名/目录名都以番号打头，
  // 而 B 站视频标题里的 CBA-20250516、BV1xx 之类都是正文中段，不该命中。
  const head = s.split(/\s{2,}|[-_ ](?=[\u3040-\u30ff\u4e00-\u9fff])/)[0] || s;
  const scope = head.length >= 4 && head.length <= 24 ? head : s.slice(0, 24);

  const fc2 = /^\s*fc2[-_ ]*(?:ppv[-_ ]*)?(\d{5,8})/i.exec(scope);
  if (fc2) return `FC2-PPV-${fc2[1]}`;

  // 标准：SSIS-698 / ssis698 / KIWVR00877 / 3DSVR1766（QMS 两条正则的合集）
  const std = /^\s*(\d?[a-z]{2,6})[-_ ]?(\d{2,5})(?![0-9])/i.exec(scope);
  if (std) {
    const letters = std[1].toUpperCase();
    if (!BLACKLIST.has(letters)) return `${letters}-${normalizeDigits(std[2])}`;
  }

  const unc = /^\s*(\d{6})[-_ ](\d{1,2})(?![0-9])/.exec(scope);
  if (unc) return `${unc[1]}-${unc[2]}`;

  return "";
}

export function looksLikeVideoName(name) {
  return /\.(mp4|mkv|avi|wmv|mov|ts|m2ts|rmvb|flv|iso)$/i.test(String(name || ""));
}
