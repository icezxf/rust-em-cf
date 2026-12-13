/**
 * JavStash（stash-box）GraphQL 客户端：按番号搜场景。
 *
 * 只做两件事：搜索、把结果整理成我们 NFO 需要的字段。
 * 端点固定为官方实例（唯一实例，没有多实例/自建需求）；密钥来自面板
 * scrape_config.sources.javstash.key（见 av.mjs），不再读环境变量。
 */

const ENDPOINT = 'https://javstash.org/graphql';
import { isJapanese, containsChinese } from './av-meta.mjs';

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

// JavStash 的 Performer 没有 image_path/image 字段，头像在 images{url} 里（QMS javstash.go 同款）。
// 变体从「字段最全」到「最保守」尝试，成功一次后记住（不同实例的 schema 能力不一样）。
const VARIANTS = [
  BASE_FIELDS + `  urls { url }
  performers { performer { name aliases images { url } } }
`,
  BASE_FIELDS + `  urls { url }
  performers { performer { name images { url } } }
`,
  BASE_FIELDS + `  urls { url }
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
    } catch (e) {
      lastErr = e;
      // 只有「字段不存在」这类 schema 错误才降级；网络抖动/限流不能永久降低字段能力
      const msg = String((e && e.message) || '');
      const schemaErr = /Cannot query field|Unknown argument|is not defined by type|Field .* doesn't exist/i.test(msg);
      if (!schemaErr) throw e;
    }
  }
  throw lastErr || new Error('JavStash 查询失败');
}

/** 用 oshash（OpenSubtitles hash）精确查场景（QMS SearchByOshash 同款 GraphQL） */
export async function findByOshash(hash) {
  const h = String(hash || '').trim();
  if (!h) return null;
  // ⚠️ JavStash 的指纹接口对字段有权限限制：带 details/images/tags/urls 等一律 "not authorized"，
  // 只有 id/code/title/studio/performers 这类极简字段能过。所以先用最小集拿到 code，
  // 再用 findByCode 补全（按番号查没有这个限制）。
  const MIN = 'id code title studio { name } performers { performer { name } }';
  const query = `query($hash:FingerprintHash!){findScenesBySceneFingerprints(fingerprints:[[{hash:$hash,algorithm:OSHASH}]]){${MIN}}}`;
  try {
    const data = await gql(query, { hash: h });
    const raw = data.findScenesBySceneFingerprints;
    const scene = Array.isArray(raw) ? (Array.isArray(raw[0]) ? raw[0][0] : raw[0]) : raw?.scenes?.[0];
    if (!scene) return null;
    const code = String(scene.code || '').trim();
    if (!code) return toMeta(scene);
    // 用番号补全完整字段（失败就用最小集结果）
    const full = await findByCode(code).catch(() => null);
    if (full) return { ...full, oshash: h };
    return { ...toMeta(scene), oshash: h };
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
  // 头像来源优先级：images[0].url（QMS javstash.go:145 用的就是这个）> image_path > image
  const actorThumb = (perf) => {
    const fromList = Array.isArray(perf?.images) ? String((perf.images[0] && perf.images[0].url) || '').trim() : '';
    const v = fromList || String(perf?.image_path || perf?.image || '').trim();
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
    // QMS javstash.go:117：HasChinese = 标题非日文且含中文
    hasChinese: !isJapanese(String(s.title || '')) && containsChinese(String(s.title || '')),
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
    // 对齐 QMS javstash.go:125-130：images[0] → fanart（场景主图），
    // 其余 → PreviewImages（剧照）；以前错把 images[0] 塞进 poster 字段（横图当海报语义错）。
    fanart: images[0] || '',
    images: images.slice(1),        // 剩余图进分类池（QMS PreviewImages）
    backdrops: images.slice(1),     // 剧照只做 extrafanart，不参与 poster/fanart 分类
    urls: Array.isArray(s.urls) ? s.urls.map((u) => (u && u.url) || u).filter(Boolean) : [],
    source: 'JavStash',
    sceneId: String(s.id || ''),
  };
}
