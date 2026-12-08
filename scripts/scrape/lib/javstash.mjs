/**
 * JavStash（stash-box）GraphQL 客户端：按番号搜场景。
 *
 * 只做两件事：搜索、把结果整理成我们 NFO 需要的字段。
 * 密钥来自环境变量 JAVSTASH_API_KEY（GitHub Secrets / 本地 .env）。
 */

const ENDPOINT = process.env.JAVSTASH_ENDPOINT || 'https://javstash.org/graphql';

const BASE_FIELDS = `
  id
  code
  title
  details
  date
  duration
  director
  studio { name }
  tags { name }
  images { url }
`;

// JavStash 不同版本 schema 字段不完全一致：按能力从强到弱尝试，成功一次后记住
const VARIANTS = [
  BASE_FIELDS + `  urls
  performers { performer { name image_path } }
`,
  BASE_FIELDS + `  urls
  performers { performer { name image } }
`,
  BASE_FIELDS + `  urls
  performers { performer { name } }
`,
  BASE_FIELDS + `  performers { performer { name } }
`,
];
let variantIdx = 0;
const SCENE_FIELDS = () => VARIANTS[variantIdx];

function apiKey() {
  const k = String(process.env.JAVSTASH_API_KEY || '').trim();
  if (!k) throw new Error('缺少 JAVSTASH_API_KEY');
  return k;
}

async function gql(query, variables = {}, { retries = 3 } = {}) {
  let lastErr = '';
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ApiKey: apiKey() },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30000),
      });
      const text = await res.text();
      if (res.status === 401 || res.status === 403) {
        lastErr = `JavStash 鉴权失败 HTTP ${res.status}：API Key 无效或过期，请在面板「日系 AV → 数据源 → JavStash」更新`;
        break;   // 鉴权错误重试也没用，直接失败
      }
      if (!text.trim()) { lastErr = `空响应 HTTP ${res.status}`; continue; }
      const j = JSON.parse(text);
      if (j.errors?.length) { lastErr = j.errors[0].message || 'GraphQL 错误'; continue; }
      return j.data || {};
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  throw new Error(`JavStash 请求失败: ${lastErr}`);
}

/** 按关键词搜索，返回原始场景数组 */
export async function searchScenes(term, perPage = 5) {
  let lastErr = null;
  // QMS 用 searchScene（单数，无 per_page）——这是 stash-box 的真实字段名；
  // 之前用 searchScenes（TMDB 风格）即使鉴权通过也会 GraphQL 报错
  for (let i = variantIdx; i < VARIANTS.length; i++) {
    try {
      const data = await gql(
        `query($term: String!) { searchScene(term: $term) { ${VARIANTS[i]} } }`,
        { term },
      );
      if (i !== variantIdx) { variantIdx = i; console.log(`     · JavStash 字段降级到变体 ${i + 1}`); }
      return data.searchScene || [];
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('JavStash 查询失败');
}

/** 用 oshash（OpenSubtitles hash）精确查场景（QMS SearchByOshash 同款 GraphQL） */
export async function findByOshash(hash) {
  const h = String(hash || '').trim();
  if (!h) return null;
  const query = `query($hash:FingerprintHash!){findScenesBySceneFingerprints(fingerprints:[[{hash:$hash,algorithm:OSHASH}]]){${SCENE_FIELDS()}}}`;
  try {
    const data = await gql(query, { hash: h });
    const raw = data.findScenesBySceneFingerprints;
    const scene = Array.isArray(raw) ? (Array.isArray(raw[0]) ? raw[0][0] : raw[0]) : raw?.scenes?.[0];
    return scene ? toMeta(scene) : null;
  } catch { return null; }
}

/** 搜番号并挑最匹配的一条（code 必须一致），返回标准化对象或 null */
export async function findByCode(code, { perPage = 5 } = {}) {
  if (!code) return null;
  const scenes = await searchScenes(code, perPage);
  const want = normalizeCode(code);
  const hit = scenes.find((s) => normalizeCode(s.code || '') === want)
    || scenes.find((s) => String(s.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === want.replace(/[^A-Z0-9]/g, ''));
  if (!hit) return null;
  return toMeta(hit, code);
}

function normalizeCode(c) {
  return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** stash-box 场景 → 我们 NFO 需要的字段 */
export function toMeta(s, fallbackCode = '') {
  const actorThumb = (perf) => {
    const v = String(perf?.image_path || perf?.image || '').trim();
    if (!v) return '';
    if (/^https?:\/\//i.test(v)) return v;
    return `https://javstash.org/image/${v.replace(/^\/+/, '')}`;
  };
  const actors = (s.performers || [])
    .map((p) => ({ name: (p?.performer?.name || '').trim(), thumb: actorThumb(p?.performer) }))
    .filter((a) => a.name)
    .filter(Boolean);
  const images = (s.images || []).map((i) => i?.url).filter(Boolean);
  return {
    code: String(s.code || fallbackCode || ''),
    title: String(s.title || ''),
    plot: String(s.details || ''),
    date: String(s.date || ''),
    runtime: Number(s.duration) || 0,          // 秒
    director: String(s.director || ''),
    studio: String(s.studio?.name || ''),
    label: String(s.studio?.name || ''),
    tags: (s.tags || []).map((t) => t?.name).filter(Boolean),
    actors,
    poster: images[0] || '',
    images,
    urls: Array.isArray(s.urls) ? s.urls.map((u) => (u && u.url) || u).filter(Boolean) : [],
    source: 'JavStash',
    sceneId: String(s.id || ''),
  };
}
