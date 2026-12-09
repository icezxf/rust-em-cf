/** AV/欧美元数据后处理（对齐 QMS avscrape）：演员过滤、共演标签、图片分类、缺失检查 */
import sharp from 'sharp';

/** QMS maleActorBlacklist：过滤男性演员（女优库里混进的男优） */
const MALE_ACTORS = new Set([
  '清水健', '森林原人', 'しみけん', '貞松大輔', '鮫島健司', '吉村卓', '冴山トシキ',
  'ウルフ田中', 'マッスル澤野', '今井勇太', '平井シンジ', '橋本真一',
  'Shimiken', 'Ken Shimizu', 'Daisuke Matsumoto', 'Taku Yoshimura',
]);
const MALE_ALIASES = new Set(['Shimiken', 'Ken Shimizu', 'Daisuke Matsumoto', 'Taku Yoshimura']);

export function filterFemaleActors(actors = []) {
  return (actors || []).filter((a) => {
    const name = String((a && a.name) || a || '').trim();
    if (!name || MALE_ACTORS.has(name)) return false;
    const aliases = (a && a.aliases) || [];
    return !aliases.some((x) => MALE_ACTORS.has(String(x)) || MALE_ALIASES.has(String(x)));
  });
}

/** QMS applyEnsembleTag：>=2 演员 → genres 加「共演」，series 追加「共演」 */
export function applyEnsembleTag(meta) {
  if (!meta || !Array.isArray(meta.actors) || meta.actors.length < 2) return;
  meta.tags = meta.tags || [];
  if (!meta.tags.includes('共演')) meta.tags.push('共演');
  if (!meta.series) meta.series = '共演';
  else if (!String(meta.series).includes('共演')) meta.series += ',共演';
}

/** 从源路径/番号识别特殊标签（QMS detectVideoMetaOnly） */
export function detectExtraTags(meta, sourcePath = '') {
  const tags = new Set(meta.extraTags || []);
  const p = String(sourcePath || '').toLowerCase();
  const code = String(meta.code || '').toLowerCase();
  if (/流出/.test(p)) tags.add('流出');
  if (/破解/.test(p)) tags.add('破解');
  if (/无码|無碼/.test(p) || /无码|uncensored/.test(code)) tags.add('无码');
  meta.extraTags = [...tags];
  if (meta.extraTags.includes('无码')) meta.isUncensored = true;
  return meta.extraTags;
}

/**
 * QMS 图片分类：按宽高挑 poster（竖版 W>=500）/ fanart（横版）。
 * candidates 是 URL 或 Buffer 数组，返回 { poster, fanart, thumb, dims }。
 */
export async function classifyImages(candidates = [], fetchImage) {
  const out = { poster: null, fanart: null, thumb: null, dims: [] };
  const minPosterWidth = 500;
  for (const c of candidates) {
    if (!c) continue;
    try {
      const buf = Buffer.isBuffer(c) ? c : await fetchImage(c);
      if (!buf) continue;
      const m = await sharp(buf).metadata();
      const W = m.width || 0, H = m.height || 0;
      out.dims.push({ W, H });
      if (H > W && W >= minPosterWidth && !out.poster) out.poster = buf;
      if (H < W && !out.fanart) { out.fanart = buf; out.thumb = buf; }  // thumbData=fanartData（QMS）
      if (out.poster && out.fanart) break;
    } catch { /* 跳过 */ }
  }
  return out;
}

/**
 * QMS probe.go:545 buildExtraTags：
 *   分辨率 + HDR（ExtraTagResolution）/ 有码·无码（ExtraTagUncensored）/ 中文字幕（ExtraTagChineseSub）
 * 三个开关默认都开，可由路径配置覆盖。
 */
export function buildExtraTags(meta = {}, cfg = {}) {
  const on = (k) => (cfg[k] === undefined ? true : !(cfg[k] === false || cfg[k] === '0' || cfg[k] === 0));
  const out = [];
  if (on('extraTagResolution') && meta.resolution) {
    out.push(String(meta.resolution));
    if (meta.isHDR) out.push('HDR');
  }
  if (on('extraTagUncensored')) out.push(meta.isUncensored ? '无码' : '有码');
  if (on('extraTagChineseSub') && meta.hasChineseSub) out.push('中文字幕');
  return out;
}

/**
 * QMS provider.go:76-92 同款判定：
 *   containsChinese = 含 CJK 统一汉字（U+4E00–U+9FFF）
 *   isJapanese      = 含平假名（U+3040–U+309F）或片假名（U+30A0–U+30FF）
 */
export function containsChinese(s) {
  for (const ch of String(s || '')) {
    const c = ch.codePointAt(0);
    if (c >= 0x4e00 && c <= 0x9fff) return true;
  }
  return false;
}

export function isJapanese(s) {
  for (const ch of String(s || '')) {
    const c = ch.codePointAt(0);
    if ((c >= 0x3040 && c <= 0x309f) || (c >= 0x30a0 && c <= 0x30ff)) return true;
  }
  return false;
}

/** QMS checkMetadataMissing：缺关键字段返回原因列表 */
/** QMS checkMetadataMissing：fatal=缺了不整理（Title/Plot/Poster/Actors）；soft=Fanart/Rating 只告警 */
export function checkMetadataMissing(meta = {}) {
  const fatal = [], soft = [];
  if (!meta.title) fatal.push('Title');
  if (!meta.plot) fatal.push('Plot');
  if (!meta.poster) fatal.push('Poster');
  if (!meta.fanart) soft.push('Fanart');
  if (!Array.isArray(meta.actors) || !meta.actors.length) fatal.push('Actors');
  if (!Number(meta.rating)) soft.push('Rating');
  return { fatal, soft, all: [...fatal, ...soft] };
}
