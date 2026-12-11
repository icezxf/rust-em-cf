/**
 * TPDB 补丁（QMS aven/tpdb.go 同口径）：REST /scenes?hash=<oshash>，Bearer 认证。
 * 只补 4 个字段：Poster(large>full，覆盖)、Rating(>0覆盖)、Plot(空才补)、Studio(空才补)。
 * 失败/未命中只告警不中断。
 */
let lastReq = 0;
const MIN_INTERVAL = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function tpdbBase(endpoint = '') {
  const ep = String(endpoint || '').trim();
  if (!ep) return 'https://api.theporndb.net';
  try {
    const u = new URL(ep.startsWith('http') ? ep : `https://${ep}`);
    let host = u.host;
    if (host === 'theporndb.net' || host === 'www.theporndb.net') host = 'api.theporndb.net';
    return `${u.protocol}//${host}`;
  } catch { return 'https://api.theporndb.net'; }
}

/** 返回补丁对象或 null；失败静默 */
export async function tpdbPatch(oshash, { key = '', endpoint = '' } = {}) {
  if (!key || !oshash) return null;
  const wait = MIN_INTERVAL - (Date.now() - lastReq);
  if (wait > 0) await sleep(wait);
  lastReq = Date.now();
  const url = `${tpdbBase(endpoint)}/scenes?hash=${encodeURIComponent(oshash)}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await sleep(attempt * 2000);
    try {
      const r = await fetch(url, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${key}`, 'User-Agent': 'QMediaSync/1.0' },
        signal: AbortSignal.timeout(30000),
      });
      if (r.status === 401) return null;
      if (r.status === 429) continue;
      if (r.status === 404) return null;
      if (!r.ok) continue;
      const j = await r.json();
      const scenes = Array.isArray(j) ? j : (Array.isArray(j?.data) ? j.data : (j?.data ? [j.data] : []));
      const sc = scenes[0];
      if (!sc) return null;
      const patch = {};
      const poster = sc.posters?.large || sc.posters?.full || sc.poster || '';
      if (poster) patch.poster = poster;
      // TPDB 自带横版背景图（background{full,large,medium,small}）—— 这是欧美 fanart 的正道，
      // 之前只取 posters，把 background 整个丢了，导致 StashDB 只给 1 张图时没有 fanart。
      const bg = sc.background?.large || sc.background?.full || sc.background?.medium || sc.background?.small || sc.back_image || '';
      if (bg) patch.background = bg;
      // 场景图（竖版/横版待判）与预告片
      if (sc.image) patch.image = sc.image;
      if (sc.trailer) patch.trailer = sc.trailer;
      if (Number(sc.rating) > 0) patch.rating = Number(sc.rating);
      const plot = sc.description || '';
      if (plot) patch.plot = plot;
      const studio = sc.site?.name || sc.studio || '';
      if (studio) patch.studio = studio;
      return patch;
    } catch { /* 重试 */ }
  }
  return null;
}

/** 应用补丁到 meta（QMS 字段顺序） */
export function applyPatch(meta, patch) {
  if (!meta || !patch) return meta;
  if (patch.poster) meta.poster = patch.poster;
  if (Number(patch.rating) > 0) meta.rating = patch.rating;
  if (!meta.plot && patch.plot) meta.plot = patch.plot;
  if (!meta.studio && patch.studio) meta.studio = patch.studio;
  // 背景图：作为 fanart 的候选（更优先于用海报兜底）
  if (patch.background) {
    meta.tpdbBackground = patch.background;
    if (!meta.fanart) meta.fanart = patch.background;
  }
  // 场景图：作为剧照候选（QMS 用 StashDB 的 scene.Images[1:]，TPDB 这张可以补进去）
  if (patch.image) {
    meta.extraStills = Array.isArray(meta.extraStills) ? meta.extraStills : [];
    if (!meta.extraStills.includes(patch.image)) meta.extraStills.push(patch.image);
  }
  if (!meta.trailer && patch.trailer) meta.trailer = patch.trailer;
  return meta;
}
