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
  const { posterFile = '', fanartFile = '', root = 'movie', dateAdded = '', namedSeasons = [], genreOnly = false } = opt;
  // 日系/欧美 AV：无正式 genre，QMS 口径把 tags+extraTags 同时写 <genre> 和 <tag>（用户要求保持）。
  // 影视剧(TMDB)：有正式 genres，只写 <genre>、不写 <tag>（genreOnly=true）。
  const tags = [...new Set([...(m.tags || []), ...(m.extraTags || [])].filter(Boolean))];
  const genres = (m.genres && m.genres.length)
    ? [...new Set(m.genres.filter(Boolean))]
    : tags;
  const actors = Array.isArray(m.cast) && m.cast.length
    ? m.cast.map((c) => ({ name: c.name || "", role: c.role || "", thumb: c.thumb || "" }))
    : (m.actors || []).map((a) => (typeof a === 'string' ? { name: a, role: '', thumb: '' } : { name: a?.name || '', role: a?.role || '', thumb: a?.thumb || '' }));
  const cdata = (v) => `<![CDATA[${String(v || "").replace(/\]\]>/g, "]]&gt;")}]]>`;
  const L = [];
  // oshash：内容指纹，写进 <uniqueid type="oshash">（QMS 同款）
  L.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
  L.push(`<${root}>`);
  if (m.title) L.push(`  <title>${esc(m.title)}</title>`);
  // originaltitle：QMS 欧美 nfo_en.go 用的是 OriginalTitle（翻译前的原标题），
  // sorttitle/num 才用番号。日系 AV 没有 originalTitle 字段 → 沿用番号（QMS AV 口径）。
  // 开翻译后：title=中文译文、originaltitle=英文原标题，两者并存。
  const origTitle = m.originalTitle ? String(m.originalTitle)
    : (m.code ? String(m.code) : (m.title || ''));
  if (origTitle) L.push(`  <originaltitle>${esc(origTitle)}</originaltitle>`);
  // QMS nfo.go：sorttitle 直接用番号，Emby 里按番号排序
  const sortTitle = m.code ? String(m.code) : (m.title || "");
  if (sortTitle) L.push(`  <sorttitle>${esc(sortTitle)}</sorttitle>`);
  // AV/欧美：番号字段（QMS AV NFO 同款）
  if (m.code) {
    L.push(`  <num>${esc(String(m.code))}</num>`);
    // QMS 欧美 GenerateNFON 用 <uniqueid type="stashdb" default="true">；
    // 日系 AV 用 type="num"。有 stashid/欧美标记时用 stashdb。
    const uidType = (m.stashId || m.provider === 'west' || m.kind === 'west') ? 'stashdb' : 'num';
    L.push(`  <uniqueid type="${uidType}" default="true">${esc(String(m.code))}</uniqueid>`);
  }
  const rateVal = Number(m.doubanRating || m.rating || 0);
  if (rateVal > 0) {
    const src = m.doubanRating ? 'douban' : (m.ratingSource || 'tmdb');
    // QMS nfo.go：纯 <rating>（不带 <ratings> 块）
    L.push(`  <rating>${rateVal.toFixed(2)}</rating>`);
    // 不写 <userrating>：那是「用户自己的评分」，写成源评分会让 Emby 误判
  }
  if (m.plot) {
    // QMS 只有 <plot>，没有 <outline>
    L.push(`  <plot>${cdata(m.plot)}</plot>`);
  }
  // runtime：MetaTube/TMDB 给的是分钟；StashDB/欧美明确给秒（runtimeSec）。
  // 之前只靠「>600 就当秒」猜，短于 10 分钟的欧美片会被当成 500 分钟。
  const rtMin = Number(m.runtimeSec) > 0
    ? toMin(Number(m.runtimeSec))
    : (Number(m.runtime) > 0 ? (Number(m.runtime) > 600 ? toMin(m.runtime) : Math.round(Number(m.runtime))) : 0);
  if (rtMin > 0) L.push(`  <runtime>${rtMin}</runtime>`);
  // QMS nfo.go：一律引用同目录的本地文件名（Emby 直接读文件，不抓 URL）
  // <poster> / <cover> 都指向 poster.jpg，<fanart> 指向 fanart.jpg
  if (m.imdbId) L.push(`  <id>${esc(m.imdbId)}</id>`);
  if (m.tmdbId) L.push(`  <tmdbid>${esc(m.tmdbId)}</tmdbid>`);
  if (m.imdbId) L.push(`  <imdbid>${esc(m.imdbId)}</imdbid>`);
  if (m.imdbId) L.push(`  <uniqueid type="imdb" default="true">${esc(m.imdbId)}</uniqueid>`);
  if (m.tmdbId) L.push(`  <uniqueid type="tmdb">${esc(m.tmdbId)}</uniqueid>`);
  // 标准 Emby：genre 写正式类型；tag 只有非 genreOnly 时写（AV 保持 genre/tag 同源）。
  for (const g of genres) L.push(`  <genre>${esc(g)}</genre>`);
  if (!genreOnly) for (const t of tags) L.push(`  <tag>${esc(t)}</tag>`);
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
  if (m.date) {
    const d10 = String(m.date).slice(0, 10);
    L.push(`  <premiered>${esc(d10)}</premiered>`);
    L.push(`  <releasedate>${esc(d10)}</releasedate>`);
  }
  if (m.date || m.year) L.push(`  <year>${esc(String(m.year || m.date || '').slice(0, 4))}</year>`);
  actors.forEach((a, i) => {
    L.push('  <actor>');
    L.push(`    <name>${esc(a.name)}</name>`);
    L.push(`    <role>${esc(a.role || "")}</role>`);
    L.push(`    <thumb>${esc(a.thumb || "")}</thumb>`);
    if (a.tmdbId) L.push(`    <tmdbid>${esc(a.tmdbId)}</tmdbid>`);
    L.push(`    <profile>${esc(a.profile || "")}</profile>`);
    L.push(`    <order>${i}</order>`);
    L.push('    <type>Actor</type>');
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
  // AV/欧美（QMS nfo.go）：引用同目录文件名 poster.jpg / fanart.jpg
  // 影视剧没有固定文件名（<片名>-poster.jpg），沿用 URL 形式（thumb aspect）
  if (posterFile) {
    L.push(`  <poster>${esc(posterFile)}</poster>`);
    L.push(`  <cover>${esc(posterFile)}</cover>`);
  } else if (m.poster) {
    L.push(`  <thumb aspect="poster">${esc(m.poster)}</thumb>`);
    L.push(`  <cover>${esc(m.poster)}</cover>`);
  }
  if (fanartFile) {
    L.push(`  <fanart>${esc(fanartFile)}</fanart>`);
  } else if (m.fanart) {
    L.push(`  <thumb aspect="backdrop">${esc(m.fanart)}</thumb>`);
    L.push('  <fanart>');
    L.push(`    <thumb aspect="fanart">${esc(m.fanart)}</thumb>`);
    L.push('  </fanart>');
  }
  if (m.oshash) L.push(`  <uniqueid type="oshash" default="false">${esc(String(m.oshash))}</uniqueid>`);
  if (m.series) L.push(`  <series>${esc(String(m.series))}</series>`);
  if (m.studio) L.push(`  <studio>${esc(String(m.studio))}</studio>`);
  if (m.label) L.push(`  <label>${esc(String(m.label))}</label>`);
  if (m.trailer) L.push(`  <trailer>${esc(String(m.trailer))}</trailer>`);
  // QMS：每个来源 URL 写一个 <website>
  for (const u of (m.urls || []).filter(Boolean)) L.push(`  <website>${esc(String(u))}</website>`);
  L.push(`</${root}>`);
  return L.join('\n') + '\n';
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
