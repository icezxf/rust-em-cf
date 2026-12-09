/**
 * StashDB（stashdb.org）指纹倒查 —— 作为 JavStash 的第二指纹源。
 *
 * 实测（2026-12）：同一份文件的 OSHASH，
 *   SSNI-658  cd1 = e3c858a6464d0884 → JavStash 无、**StashDB 有**
 *   IPX-398       = 7505680c1e6432b5 → **StashDB 有**
 *   3DSVR-1572    = 96df5c343be73650 → JavStash 有、StashDB 无
 * 两个库互补，所以两边都查。
 *
 * StashDB 的 JAV 场景元数据很薄（标题常常就是番号、没有简介），
 * 因此这里只用来拿**权威番号 + 片商 + 演员**，其余字段仍走 JavStash/MetaTube/jav8。
 */
const ENDPOINT = process.env.STASHDB_ENDPOINT || 'https://stashdb.org/graphql';

function apiKey() {
  const k = String(process.env.STASHDB_API_KEY || '').trim();
  if (!k) return '';
  return k;
}

async function gql(query, variables) {
  const key = apiKey();
  if (!key) throw new Error('缺少 STASHDB_API_KEY');
  const r = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ApiKey: key },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(25000),
  });
  if (!r.ok) throw new Error(`StashDB HTTP ${r.status}`);
  const j = await r.json();
  if (j.errors && j.errors.length) throw new Error(`StashDB GraphQL: ${j.errors[0].message}`);
  return j.data || {};
}

/**
 * 按 OSHASH 查场景。
 * @returns {Promise<{code:string, title:string, studio:string, actors:{name:string}[], images:string[]}|null>}
 */
export async function findByOshash(hash) {
  const h = String(hash || '').trim();
  if (!h) return null;
  const query = `query($h:FingerprintHash!){findScenesBySceneFingerprints(fingerprints:[[{hash:$h,algorithm:OSHASH}]]){id code title studio{name} performers{performer{name}} images{url}}}`;
  const data = await gql(query, { h });
  const raw = data.findScenesBySceneFingerprints;
  const flat = Array.isArray(raw) ? raw.flat().filter(Boolean) : [];
  const s = flat[0];
  if (!s) return null;
  return {
    code: String(s.code || '').trim(),
    title: String(s.title || '').trim(),
    studio: String(s.studio?.name || '').trim(),
    actors: (s.performers || []).map((p) => ({ name: String(p?.performer?.name || '').trim() })).filter((a) => a.name),
    images: (s.images || []).map((i) => i?.url).filter(Boolean),
  };
}

export function hasKey() {
  return Boolean(apiKey());
}
