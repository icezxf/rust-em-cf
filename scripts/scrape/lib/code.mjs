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
export function extractCode(input) {
  const raw = String(input || "").replace(/\.[a-z0-9]+$/i, ""); // 去扩展名
  const s = raw.replace(NOISE, " ").replace(/[[\]()【】（）]/g, " ").trim();

  // FC2：fc2-ppv-1234567 / fc2_1234567
  const fc2 = /fc2[-_ ]*(?:ppv[-_ ]*)?(\d{5,8})/i.exec(s);
  if (fc2) return `FC2-PPV-${fc2[1]}`;

  // 标准番号：字母前缀(2-6) + 可选分隔 + 数字(2-5)
  const std = /(?:^|[^a-z])([a-z]{2,6})[-_ ]?(\d{2,5})(?![0-9])/i.exec(s);
  if (std) return `${std[1].toUpperCase()}-${std[2]}`;

  // 无码：6 位数字 + _分片号
  const unc = /(?:^|[^0-9])(\d{6})[-_ ](\d{1,2})(?![0-9])/.exec(s);
  if (unc) return `${unc[1]}-${unc[2]}`;

  return "";
}

/** 判断文件名/目录名是否像一个视频（用于在目录里挑候选） */
export function looksLikeVideoName(name) {
  return /\.(mp4|mkv|avi|wmv|mov|ts|m2ts|rmvb|flv|iso)$/i.test(String(name || ""));
}
