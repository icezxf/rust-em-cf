/**
 * 剧根资源清单（唯一来源）：
 * 剧根该有哪些文件、文件名怎么拼，只在这里定义；
 * 写 139 目标目录、写媒体树、扫描前补齐都复用它。
 */
export function showAssetEntries(art = {}, tvshowNfo = '') {
  const out = [];
  if (tvshowNfo) out.push(['tvshow.nfo', Buffer.from(String(tvshowNfo), 'utf8')]);
  if (art.poster) out.push(['poster.jpg', art.poster]);
  if (art.fanart) out.push(['fanart.jpg', art.fanart]);
  if (art.logo) out.push(['clearlogo.png', art.logo]);
  if (art.seasonPoster && art.seasonNumber) {
    const nn = String(Number(art.seasonNumber) || 1).padStart(2, '0');
    out.push([`season${nn}-poster.jpg`, art.seasonPoster]);
  }
  if (art.seasonNfo) out.push(['season.nfo', Buffer.from(String(art.seasonNfo), 'utf8')]);
  return out;
}
