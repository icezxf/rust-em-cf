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
      const poster = sc.posters?.large || sc.posters?.full || '';
      if (poster) patch.poster = poster;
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
  return meta;
}
