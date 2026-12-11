/** StashDB（stash-box）客户端：欧美刮削主数据源（QMS aven/stashdb.go 同口径） */
const DEFAULT_ENDPOINT = 'https://stashdb.org/graphql';
// 严格按 QMS aven/stashdb.go sceneFields（stashdb.org 的 Scene 类型）：
// 之前混入了 JavStash 的 rating100 字段 → StashDB 直接报
// `Cannot query field "rating100" on type "Scene"`，整个查询失败却一度被吞成「没匹配」。
const FIELDS = `
  id
  title
  details
  date
  duration
  code
  director
  studio { id name images { url width height } }
  performers { performer { id name gender aliases images { url width height } } }
  tags { id name }
  images { url width height }
  urls { url }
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
    const img = String((pf.images && pf.images[0]?.url) || '');
    return {
      name: pf.name || '',
      thumb: /^https?:/i.test(img) ? img : (img ? `${endpoint.replace(/\/graphql$/, '')}/image/${img.replace(/^\/+/, '')}` : ''),
      // QMS SceneToResult 用 gender 过滤（跳 MALE）；我们之前没取这个字段，
      // 只好用日本男优名单猜，对欧美演员完全无效。
      gender: String(pf.gender || '').toUpperCase(),
      aliases: Array.isArray(pf.aliases) ? pf.aliases : [],
    };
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
    // QMS：OriginalTitle=Title、PlotOriginal=Details，NFO 里都要填
    originalTitle: String(s.title || ''),
    plot: String(s.details || ''),
    plotOriginal: String(s.details || ''),
    date: String(s.date || ''),
    // StashDB 的 duration 单位是**秒**（QMS 注释 Duration int // 秒，且 Runtime = Duration/60）。
    // 之前只给 runtime 数字、靠 NFO 里「>600 就当秒」猜，短于 10 分钟的片子会被当成分钟。
    runtime: Number(s.duration) || 0,
    runtimeSec: Number(s.duration) || 0,
    studio: String(s.studio?.name || ''),
    label: String(s.studio?.name || ''),
    tags: (s.tags || []).map((t) => t?.name).filter(Boolean),
    actors,
    poster: images[0] || '',
    fanart: images[1] || '',
    images,
    // QMS urls { url }：取 url 字段，兼容老数据里直接是字符串的情况
    urls: (Array.isArray(s.urls) ? s.urls : []).map((u) => (typeof u === 'string' ? u : u?.url)).filter(Boolean),
    director: String(s.director || ''),
    // 严格对齐 QMS SceneToResult：欧美 r.Rating = 0，评分只由 TPDB 补（applyPatch）。
    // StashDB 的 rating100 是社区评分，QMS 明确不用它。
    rating: 0,
    ratingSource: '',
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
  // QMS 同款查询：用 [[FingerprintQueryInput]] 变量传入（和 QMS stashdb.go 完全一致）。
  // 之前用内联 $hash:FingerprintHash! 写法，某些 stash-box 版本对标量 hash 的校验更严，
  // 可能直接返回空；改成 QMS 的变量写法，消除这一差异。
  const data = await gql(
    `query($fps: [[FingerprintQueryInput!]!]!){findScenesBySceneFingerprints(fingerprints:$fps){${FIELDS}}}`,
    { fps: [[{ hash: h, algorithm: 'OSHASH' }]] },
  );
  const raw = data.findScenesBySceneFingerprints;
  const scene = Array.isArray(raw) ? (Array.isArray(raw[0]) ? raw[0][0] : raw[0]) : raw?.scenes?.[0];
  return scene ? toMeta(scene) : null;
  // 注意：查询失败现在会抛错（不再吞成 null），由 west 区分「查询失败」和「没匹配」。
}
