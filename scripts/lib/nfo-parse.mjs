/** Emby NFO 解析（scan 与其它脚本共用一份，字段口径以这里为准） */

export function decodeXml(v) {
  return v.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
}
export function parseNfo(xml) {
  if (!xml) return {};
  // 先剥离 CDATA 包裹，再处理普通标签；否则 <[^>]+> 会把 CDATA 整段吞掉
  const clean = (v) => {
    let s = v.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    s = s.replace(/<[^>]+>/g, '');
    return decodeXml(s);
  };
  const one = (tag) => {
    const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? clean(m[1]) : '';
  };
  const many = (tag) => {
    const out = []; const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
    for (const m of xml.matchAll(re)) { const v = clean(m[1]); if (v) out.push(v); }
    return out;
  };
  // 多属性块（actor/director/streamdetail 等）
  const blocks = (tag) => {
    const out = [];
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
    for (const m of xml.matchAll(re)) {
      const inner = m[1];
      const g = (t) => { const mm = inner.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i')); return mm ? clean(mm[1]) : ''; };
      out.push({ name: g('name'), role: g('role'), thumb: g('thumb'), tmdbid: g('tmdbid'), profile: g('profile'), biography: g('biography'), birthday: g('birthday'), deathday: g('deathday'), birthplace: g('birthplace') });
    }
    return out;
  };
  // 评分：优先 <rating><value> / <ratings><rating><value> / <userrating>
  const ratingBlock = xml.match(/<ratings?>[\s\S]*?<value>([\d.]+)<\/value>/i);
  const ratingVal = ratingBlock ? Number(ratingBlock[1]) : (Number(one('rating')) || 0);
  const secs = Number(one('durationinseconds'));
  const mins = Number(one('runtime') || one('duration'));
  const premiere = one('premiered') || one('releasedate');
  // uniqueid: <uniqueid type="tmdb">123</uniqueid>
  const uid = {};
  for (const m of xml.matchAll(/<uniqueid[^>]*type="([^"]+)"[^>]*>([\s\S]*?)<\/uniqueid>/gi)) {
    uid[m[1].toLowerCase()] = clean(m[2]);
  }
  const actors = blocks('actor').filter((a) => a.name);
  return {
    title: one('title') || '',
    original_title: one('originaltitle') || '',
    sort_title: one('sorttitle') || '',
    plot: one('plot') || one('outline') || '',
    tagline: one('tagline') || '',
    year: one('year') || (premiere.length >= 4 ? premiere.slice(0, 4) : ''),
    // episodedetails 用的是 <aired>（刮削阶段写入的是 aired，不是 premiered）
    premiered: one('premiered') || one('aired') || '',
    releasedate: one('releasedate') || one('premiered') || '',
    genres: many('genre').join(' / '),
    tags: many('tag').join(' / '),
    directors: many('director').join(' / '),
    writers: many('credits').join(' / ') || many('writer').join(' / '),
    studios: many('studio').join(' / '),
    country: many('country').join(' / '),
    language: many('language').join(' / '),
    mpaa: one('mpaa') || one('certification') || '',
    num: one('num') || '',
    label: one('label') || '',
    set_name: many('set').join(' / '),
    trailer: one('trailer') || '',
    rating: Number.isFinite(ratingVal) ? ratingVal : 0,
    user_rating: Number(one('userrating')) || 0,
    date_added: one('dateadded') || '',
    runtime: secs > 0 ? Math.floor(secs) : (mins > 0 ? Math.floor(mins * 60) : 0),
    poster: one('poster'), fanart: one('fanart'),
    logo: one('clearlogo'), thumb: one('thumb'),
    actors,
    tmdb_id: uid.tmdb || one('tmdbid') || '',
    imdb_id: uid.imdb || '',
  };
}
