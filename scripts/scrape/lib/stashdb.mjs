/** StashDB（stash-box）客户端：欧美刮削主数据源（QMS aven/stashdb.go 同口径） */
const DEFAULT_ENDPOINT = 'https://stashdb.org/graphql';
const FIELDS = `
  id
  code
  title
  details
  date
  duration
  rating100
  studio { name }
  performers { performer { name image_path images { url } } }
  tags { name }
  images { url }
  urls
`;
let endpoint = DEFAULT_ENDPOINT;
let apiKey = '';
export function configureStashDB({ endpoint: ep, key } = {}) {
  if (ep) endpoint = String(ep).replace(/\/+$/, '');
  if (key) apiKey = String(key);
}
export const stashDbReady = () => Boolean(apiKey);

async function gql(query, variables = {}, retries = 2) {
  let last = '';
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { ApiKey: apiKey } : {}) },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30000),
      });
      const text = await r.text();
      if (!text.trim()) { last = `空响应 HTTP ${r.status}`; continue; }
      const j = JSON.parse(text);
      if (j.errors?.length) { last = j.errors[0].message || 'GraphQL 错误'; continue; }
      return j.data || {};
    } catch (e) { last = e instanceof Error ? e.message : String(e); }
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  throw new Error(`StashDB 请求失败: ${last}`);
}

export function toMeta(s) {
  const images = (s.images || []).map((i) => i?.url).filter(Boolean);
  const actors = (s.performers || []).map((p) => {
    const pf = p?.performer || {};
    const img = String(pf.image_path || (pf.images && pf.images[0]?.url) || '');
    return { name: pf.name || '', thumb: /^https?:/i.test(img) ? img : (img ? `${endpoint.replace(/\/graphql$/, '')}/image/${img.replace(/^\/+/, '')}` : '') };
  }).filter((a) => a.name);
  return {
    code: (() => {
      const c = String(s.code || '').trim();
      if (c) return c;
      const st = String(s.studio?.name || '').trim();
      const d = String(s.date || '').replace(/-/g, '');
      if (st && d) return `${st}-${d}`;
      if (d) return d;
      return String(s.id || '');
    })(),
    title: String(s.title || ''),
    plot: String(s.details || ''),
    date: String(s.date || ''),
    runtime: Number(s.duration) || 0,
    studio: String(s.studio?.name || ''),
    label: String(s.studio?.name || ''),
    tags: (s.tags || []).map((t) => t?.name).filter(Boolean),
    actors,
    poster: images[0] || '',
    fanart: images[1] || '',
    images,
    urls: Array.isArray(s.urls) ? s.urls : [],
    rating: Number(s.rating100) > 0 ? Number(s.rating100) / 10 : 0,
    ratingSource: 'stashdb',
    source: 'StashDB',
    sceneId: String(s.id || ''),
  };
}

export async function searchScenes(term, perPage = 5) {
  const data = await gql(
    `query($term:String!,$per:Int){searchScenes(term:$term,per_page:$per){${FIELDS}}}`,
    { term, per: perPage },
  );
  return data.searchScenes || [];
}

export async function findByName(term) {
  if (!term) return null;
  const scenes = await searchScenes(term, 5);
  return scenes.length ? toMeta(scenes[0]) : null;
}

export async function findByOshash(hash) {
  const h = String(hash || '').trim();
  if (!h) return null;
  try {
    const data = await gql(
      `query($hash:FingerprintHash!){findScenesBySceneFingerprints(fingerprints:[[{hash:$hash,algorithm:OSHASH}]]){${FIELDS}}}`,
      { hash: h },
    );
    const raw = data.findScenesBySceneFingerprints;
    const scene = Array.isArray(raw) ? (Array.isArray(raw[0]) ? raw[0][0] : raw[0]) : raw?.scenes?.[0];
    return scene ? toMeta(scene) : null;
  } catch { return null; }
}
