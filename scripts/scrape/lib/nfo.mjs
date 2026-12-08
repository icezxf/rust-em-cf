/**
 * 生成 Emby/Jellyfin 兼容的 movie NFO。
 *
 * 字段与 scripts/scan-offline.mjs 的 parseNfo() 严格对齐：
 *   num / premiered / releasedate / studio / label / set_name / originaltitle /
 *   sorttitle / plot / runtime / rating / mpaa / director / genre / tag /
 *   actor(name,role,thumb) / poster / fanart / trailer
 *
 * 只生成文本，不写盘、不上传（P1 阶段由调用方决定落哪）。
 */

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** 秒 → 分钟（Emby 的 <runtime> 单位是分钟） */
const toMin = (sec) => Math.max(0, Math.round((Number(sec) || 0) / 60));

/**
 * @param {object} m  findByCode() 返回的 meta
 * @param {object} [opt]
 * @param {string} [opt.posterFile] 相对文件名（如 poster.jpg），留空则不写
 * @param {string} [opt.fanartFile]
 */
export function buildNfo(m, opt = {}) {
  const { posterFile = '', root = 'movie', dateAdded = '', namedSeasons = [], fileInfo = null } = opt;
  const genres = (m.tags || []).filter(Boolean);
  const actors = Array.isArray(m.cast) && m.cast.length
    ? m.cast.map((c) => ({ name: c.name || "", role: c.role || "", thumb: c.thumb || "" }))
    : (m.actors || []).map((a) => (typeof a === 'string' ? { name: a, role: '', thumb: '' } : { name: a?.name || '', role: a?.role || '', thumb: a?.thumb || '' }));
  const cdata = (v) => `<![CDATA[${String(v || "").replace(/\]\]>/g, "]]&gt;")}]]>`;
  const L = [];
  // oshash：内容指纹，写进 <uniqueid type="oshash">（QMS 同款）
  L.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
  L.push(`<${root}>`);
  if (m.title) L.push(`  <title>${esc(m.title)}</title>`);
  if (m.originalTitle || m.title) L.push(`  <originaltitle>${esc(m.originalTitle || m.title)}</originaltitle>`);
  const sortTitle = m.code ? `${m.code}${m.title ? " #(" + m.title + ")" : ""}` : (m.title || "");
  if (sortTitle) L.push(`  <sorttitle>${esc(sortTitle)}</sorttitle>`);
  // AV/欧美：番号字段（QMS AV NFO 同款）
  if (m.code) {
    L.push(`  <num>${esc(String(m.code))}</num>`);
    L.push(`  <uniqueid type="num" default="false">${esc(String(m.code))}</uniqueid>`);
  }
  const rateVal = Number(m.doubanRating || m.rating || 0);
  if (rateVal > 0) {
    const src = m.doubanRating ? 'douban' : (m.ratingSource || 'tmdb');
    L.push('  <ratings>');
    L.push(`    <rating name="${src}" max="10">`);
    L.push(`      <value>${rateVal.toFixed(1)}</value>`);
    if (!m.doubanRating && m.votes) L.push(`      <votes>${Number(m.votes)}</votes>`);
    L.push('    </rating>');
    L.push('  </ratings>');
    L.push(`  <userrating>${rateVal.toFixed(1)}</userrating>`);
  }
  if (m.plot) {
    L.push(`  <outline>${cdata(m.plot)}</outline>`);
    L.push(`  <plot>${cdata(m.plot)}</plot>`);
  }
  if (m.poster) L.push(`  <thumb aspect="poster">${esc(m.poster)}</thumb>`);
  if (m.fanart) {
    L.push(`  <thumb aspect="backdrop">${esc(m.fanart)}</thumb>`);
    L.push('  <fanart>');
    L.push(`    <thumb aspect="fanart">${esc(m.fanart)}</thumb>`);
    L.push('  </fanart>');
  }
  if (m.imdbId) L.push(`  <id>${esc(m.imdbId)}</id>`);
  if (m.tmdbId) L.push(`  <tmdbid>${esc(m.tmdbId)}</tmdbid>`);
  if (m.imdbId) L.push(`  <imdbid>${esc(m.imdbId)}</imdbid>`);
  if (m.imdbId) L.push(`  <uniqueid type="imdb" default="true">${esc(m.imdbId)}</uniqueid>`);
  if (m.tmdbId) L.push(`  <uniqueid type="tmdb">${esc(m.tmdbId)}</uniqueid>`);
  for (const g of genres) L.push(`  <genre>${esc(g)}</genre>`);
  // 合集：单个 collection 或 sets 数组（AV 的「共演」+ 每个演员，QMS 同款）
  if (m.collection) L.push(`  <set><name>${esc(m.collection)}</name></set>`);
  if (Array.isArray(m.sets)) {
    const seen = new Set();
    for (const name of m.sets) {
      const v = String(name || '').trim();
      if (!v || seen.has(v)) continue;
      seen.add(v);
      L.push(`  <set><name>${esc(v)}</name></set>`);
    }
  }
  for (const dn of (Array.isArray(m.directors) && m.directors.length ? m.directors : String(m.director || '').split('/')).map((x) => String(x).trim()).filter(Boolean)) {
    L.push(`  <director>${esc(dn)}</director>`);
  }
  if (m.date) L.push(`  <premiered>${esc(m.date)}</premiered>`);
  if (m.date || m.year) L.push(`  <year>${esc(String(m.year || m.date || '').slice(0, 4))}</year>`);
  actors.forEach((a, i) => {
    L.push('  <actor>');
    L.push(`    <name>${esc(a.name)}</name>`);
    L.push(`    <role>${esc(a.role || "")}</role>`);
    L.push(`    <thumb>${esc(a.thumb || "")}</thumb>`);
    if (a.tmdbId) L.push(`    <tmdbid>${esc(a.tmdbId)}</tmdbid>`);
    L.push(`    <profile>${esc(a.profile || "")}</profile>`);
    L.push(`    <order>${i}</order>`);
    L.push('  </actor>');
  });
  // aired：首播日期（QMS 的 tvshow.nfo 里也有，补齐对齐）
  if (root === 'tvshow') {
    const air = String(opt.aired || m.date || m.premiered || '').slice(0, 10);
    if (air) L.push(`  <aired>${esc(air)}</aired>`);
  }
  // dateadded：加入媒体库时间（QMS 有）
  if (dateAdded) L.push(`  <dateadded>${esc(dateAdded)}</dateadded>`);
  // namedseason：季名称（QMS 有，客户端可显示自定义季名）
  for (const ns of (Array.isArray(namedSeasons) ? namedSeasons : [])) {
    const n = Number(ns && ns.number) || 0;
    if (!n) continue;
    L.push(`  <namedseason number="${n}">${esc(String(ns.name || `Season ${n}`))}</namedseason>`);
  }
  // 本地图片文件名（我们自己的 scan-offline 靠它定位，QMS 不写这个标签）
  if (posterFile) L.push(`  <poster>${esc(posterFile)}</poster>`);
  if (m.oshash) L.push(`  <uniqueid type="oshash" default="false">${esc(String(m.oshash))}</uniqueid>`);
  if (m.studio) L.push(`  <studio>${esc(String(m.studio))}</studio>`);
  if (m.label) L.push(`  <label>${esc(String(m.label))}</label>`);
  if (m.trailer) L.push(`  <trailer>${esc(String(m.trailer))}</trailer>`);
  // QMS：每个来源 URL 写一个 <website>
  for (const u of (m.urls || []).filter(Boolean)) L.push(`  <website>${esc(String(u))}</website>`);
  // QMS：<fileinfo><streamdetails>（从 ffprobe/Emby MediaSourceInfo 生成）
  if (fileInfo) {
    const block = buildFileInfo(fileInfo);
    if (block) L.push(block);
  }
  L.push(`</${root}>`);
  return L.join('\n') + '\n';
}

/**
 * 生成 <fileinfo><streamdetails> 块（QMS internal/helpers/nfo_movie.go 的做法）。
 * 数据来自 ffprobe 探测结果。
 */
export function buildFileInfo(mi) {
  if (!mi) return '';
  const L = [];
  const num = (v) => Number(v) || 0;
  const v = mi.video || {};
  const a = mi.audio || {};
  const streams = Array.isArray(mi.streams) ? mi.streams : [];
  const audios = streams.filter((s) => s.type === 'audio');
  const subs = streams.filter((s) => s.type === 'subtitle');
  L.push('  <fileinfo>');
  L.push('    <streamdetails>');
  if (v.codec || num(v.width)) {
    L.push('      <video>');
    if (v.codec) { L.push(`        <codec>${esc(v.codec)}</codec>`); L.push(`        <micodec>${esc(v.codec)}</micodec>`); }
    if (num(v.bitrate)) L.push(`        <bitrate>${num(v.bitrate)}</bitrate>`);
    if (num(v.width)) L.push(`        <width>${num(v.width)}</width>`);
    if (num(v.height)) L.push(`        <height>${num(v.height)}</height>`);
    if (num(v.width) && num(v.height)) L.push(`        <aspectratio>${(num(v.width) / num(v.height)).toFixed(3)}</aspectratio>`);
    if (mi.file && num(mi.file.durationSec)) L.push(`        <durationinseconds>${num(mi.file.durationSec)}</durationinseconds>`);
    L.push('      </video>');
  }
  const audioList = audios.length ? audios : (a.codec ? [a] : []);
  for (const au of audioList) {
    L.push('      <audio>');
    if (au.codec) { L.push(`        <codec>${esc(au.codec)}</codec>`); L.push(`        <micodec>${esc(au.codec)}</micodec>`); }
    if (au.lang || a.language) L.push(`        <language>${esc(au.lang || a.language)}</language>`);
    if (num(au.channels) || num(a.channels)) L.push(`        <channels>${num(au.channels || a.channels)}</channels>`);
    if (num(au.sampleRate) || num(a.sampleRate)) L.push(`        <samplingrate>${num(au.sampleRate || a.sampleRate)}</samplingrate>`);
    if (num(au.bitrate) || num(a.bitrate)) L.push(`        <bitrate>${num(au.bitrate || a.bitrate)}</bitrate>`);
    L.push('      </audio>');
  }
  for (const sub of subs) {
    L.push('      <subtitle>');
    if (sub.codec) L.push(`        <codec>${esc(sub.codec)}</codec>`);
    if (sub.lang) L.push(`        <language>${esc(sub.lang)}</language>`);
    L.push('      </subtitle>');
  }
  L.push('    </streamdetails>');
  L.push('  </fileinfo>');
  return L.join('\n');
}

/** 季 NFO（QMS 口径：季评分/简介/播出日期） */
export function buildSeasonNfo(meta, sn, extra = {}) {
  const year = String(meta.date || '').slice(0, 4);
  const plot = String(extra.plot || '').trim();
  const rating = Number(extra.rating) || 0;
  const air = String(extra.airDate || '').slice(0, 10) || (meta.date ? String(meta.date).slice(0, 10) : '');
  const esc = (v) => String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<season>
  <seasonnumber>${sn}</seasonnumber>
  <title>Season ${sn}</title>
  <seasonname>Season ${sn}</seasonname>${air ? `\n  <premiered>${air}</premiered>` : ''}${year ? `\n  <year>${year}</year>` : ''}${plot ? `\n  <plot><![CDATA[${plot}]]></plot>\n  <outline><![CDATA[${plot}]]></outline>` : ''}${rating > 0 ? `\n  <ratings><rating name="${extra.ratingName || 'tmdb'}" max="10"><value>${rating}</value></rating></ratings>` : ''}
</season>
`;
}

/**
 * 把 Emby 风格 mediainfo（[{MediaSourceInfo:{MediaStreams}}] 或 ffprobe raw）转成 buildFileInfo 输入。
 */
export function fileInfoFromMediaInfo(raw) {
  try {
    let mi = raw;
    if (typeof mi === 'string') mi = JSON.parse(mi);
    let ms = Array.isArray(mi) ? (mi[0]?.MediaSourceInfo || mi[0]) : (mi?.MediaSourceInfo || mi);
    if (!ms) return null;
    const streams = Array.isArray(ms.MediaStreams) ? ms.MediaStreams : [];
    const vs = streams.find((x) => String(x?.Type || '').toLowerCase() === 'video');
    const au = streams.find((x) => String(x?.Type || '').toLowerCase() === 'audio');
    const out = {
      video: vs ? {
        codec: vs.Codec || '', width: Number(vs.Width) || 0, height: Number(vs.Height) || 0,
        bitrate: Number(vs.BitRate) || 0,
      } : {},
      audio: au ? { codec: au.Codec || '', channels: Number(au.Channels) || 0, bitrate: Number(au.BitRate) || 0, sampleRate: Number(au.SampleRate) || 0 } : {},
      streams: streams.map((x) => ({
        type: String(x?.Type || '').toLowerCase(),
        codec: x?.Codec || '',
      })),
      file: { durationSec: Math.round((Number(ms.RunTimeTicks) || 0) / 1e7) },
    };
    return out;
  } catch { return null; }
}
