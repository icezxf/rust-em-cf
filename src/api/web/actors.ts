/**
 * 面板 API（从 web.ts 拆出；共用 helper 仍从 ../web 引入）
 */
import type { Env } from "../../infra/types";
import { json } from "../../infra/util";
import { dispatchWorkflow } from "../../infra/github";
import { requireUser, requireAdmin, shardOf, shortTag, actorKey, ACTOR_EM_RAW, GFRIENDS_RAW } from "../web";

/* ---------- gfriends 候选图（解密 actor-em 的加密分片） ----------
 * 格式与 actor-em/scripts/encrypt_site.mjs + site_src/assets/lock.js 完全一致：
 *   PBKDF2-HMAC-SHA256(password, "actor-em-pages-1", 200000) → AES-256-GCM
 *   密文 = [12B IV][ciphertext + 16B GCM tag]
 * 派生的 CryptoKey 在 isolate 内缓存，避免每次请求都跑 20 万轮 PBKDF2。
 */
const GF_SALT = new TextEncoder().encode("actor-em-pages-1");
const GF_PAGES = "https://icezxf.github.io/actor-em";
let gfKeyPromise: Promise<CryptoKey | null> | null = null;

function gfriendsKey(password: string): Promise<CryptoKey | null> {
  if (gfKeyPromise) return gfKeyPromise;
  gfKeyPromise = (async () => {
    try {
      const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
      return await crypto.subtle.deriveKey(
        { name: "PBKDF2", salt: GF_SALT as BufferSource, iterations: 200000, hash: "SHA-256" },
        base, { name: "AES-GCM", length: 256 }, false, ["decrypt"],
      );
    } catch { return null; }
  })();
  return gfKeyPromise;
}

/** 拉一个 gfriends 分片（.enc）并解密为 { name: string[] }；失败返回空 */
async function fetchGfriendsShard(name: string, password: string): Promise<Record<string, string[]>> {
  try {
    const key = await gfriendsKey(password);
    if (!key) return {};
    const shard = shardOf(name);
    const res = await fetch(`${GF_PAGES}/data/gfriends/${shard}.json.enc`, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return {};
    const buf = await res.arrayBuffer();
    if (buf.byteLength < 28) return {};
    const iv = new Uint8Array(buf, 0, 12);
    const data = new Uint8Array(buf, 12);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, data as BufferSource);
    return JSON.parse(new TextDecoder().decode(plain)) as Record<string, string[]>;
  } catch { return {}; }
}

export async function webActors(request: Request, env: Env, url: URL): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const libRaw = url.searchParams.get("library_id") || "";
  const libIds = libRaw.split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x > 0);
  const libs = await env.DB.prepare("SELECT id, name, type FROM libraries ORDER BY sort_order, id").all<{ id: number; name: string; type: string }>();
  type ActorRow = { id: number; type: string; series_id: number; library_id: number; actors: string };
  let rows: ActorRow[] = [];
  if (libIds.length) {
    rows = await env.DB.prepare(`SELECT id, type, series_id, library_id, actors FROM items WHERE actors IS NOT NULL AND actors != '' AND library_id IN (${libIds.map(() => "?").join(",")})`).bind(...libIds).all<ActorRow>().then((r) => r.results);
  } else {
    rows = await env.DB.prepare("SELECT id, type, series_id, library_id, actors FROM items WHERE actors IS NOT NULL AND actors != ''").all<ActorRow>().then((r) => r.results);
  }
  const names = new Set<string>();
  const workSets = new Map<string, Set<string>>();
  const libSets = new Map<string, Set<number>>();
  for (const r of rows) {
    let list: { name?: string }[] = [];
    try { list = JSON.parse(r.actors) as { name?: string }[]; } catch { continue; }
    // 单集折叠成剧集：同一个剧里的 40 集只算 1 部作品。
    // 剧集本身（type=Series）也必须用 s{id}：它的 id 就是单集里的 series_id，
    // 之前用 i{id}，和单集的 s{series_id} 成了两个不同的 key，
    // 于是「剧集行本身也带演员」的那些人作品数会多 1 部（电影没这问题，所以看着时对时错）。
    const workKey = Number(r.series_id)
      ? `s${r.series_id}`
      : r.type === "Series" ? `s${r.id}` : `i${r.id}`;
    const seen = new Set<string>();
    for (const a of list) {
      if (!a?.name) continue;
      names.add(a.name);
      // 同一部作品里既当演员又当导演只算一部
      const k = a.name.toLowerCase().trim();
      if (seen.has(k)) continue;
      seen.add(k);
      let set = workSets.get(k);
      if (!set) { set = new Set<string>(); workSets.set(k, set); }
      set.add(workKey);
      let ls = libSets.get(k);
      if (!ls) { ls = new Set<number>(); libSets.set(k, ls); }
      ls.add(Number(r.library_id));
    }
  }
  const persons = await env.DB.prepare(
    "SELECT id, name, overview, birthday, deathday, birthplace, thumb, gender, tmdb_id, imdb_id, production_year, height_cm, weight_kg, measurements, cup_size, known_for_department FROM persons",
  ).all<Record<string, unknown>>().then((r) => r.results);
  const byName = new Map<string, Record<string, unknown>>();
  for (const p of persons) byName.set(String(p.name).toLowerCase().trim(), p);
  // 只有「真资料」才算有档案；光有个 tmdb_id 不算
  const hasProfile = (p: Record<string, unknown> | undefined) =>
    !!(p && (p.overview || p.birthday || p.birthplace || Number(p.height_cm) > 0 || p.measurements));
  const hasProvider = (p: Record<string, unknown> | undefined) => !!(p && (p.tmdb_id || p.imdb_id));
  const items = [...names].sort((a, b) => a.localeCompare(b, "zh")).map((name) => {
    const p = byName.get(name.toLowerCase().trim());
    return {
      name,
      inPersons: !!p,
      personId: p?.id || null,
      hasProfile: hasProfile(p),
      hasProvider: hasProvider(p),
      hasThumb: !!(p?.thumb),
      thumbTag: p?.thumb ? shortTag(String(p.thumb)) : "",
      overview: String(p?.overview || "").slice(0, 100),
      birthday: p?.birthday || null,
      birthplace: p?.birthplace || null,
      gender: p?.gender ?? null,
      heightCm: p?.height_cm || null,
      weightKg: p?.weight_kg || null,
      measurements: p?.measurements || null,
      cupSize: p?.cup_size || null,
      workCount: workSets.get(name.toLowerCase().trim())?.size || 0,
      libraryIds: [...(libSets.get(name.toLowerCase().trim()) || [])].sort((a, b) => a - b),
    };
  });
  return json({
    libraries: libs.results,
    selected: libIds,
    total: items.length,
    withProfile: items.filter((x) => x.hasProfile).length,
    withProvider: items.filter((x) => x.hasProvider).length,
    withThumb: items.filter((x) => x.hasThumb).length,
    items,
  });
}

export async function webActorDetail(request: Request, env: Env, url: URL): Promise<Response> {
  if (!await requireUser(request, env)) return json({ error: "forbidden" }, 403);
  const name = (url.searchParams.get("name") || "").trim();
  if (!name) return json({ error: "name required" }, 400);
  const p = await env.DB.prepare(
    `SELECT id, name, original_title, overview, birthday, deathday, birthplace, gender,
            height_cm, weight_kg, measurements, cup_size, known_for_department,
            tmdb_id, imdb_id, thumb, tags, production_year, home_page_url, provider_ids, taglines
       FROM persons WHERE lower(trim(name)) = lower(trim(?1)) LIMIT 1`,
  ).bind(name).first<Record<string, unknown>>();
  const rows = await env.DB.prepare(
    `SELECT id, title, type, year, poster, rating, series_id, series FROM items
      WHERE actors LIKE ?1 ORDER BY COALESCE(year,'') DESC, title LIMIT 300`,
  ).bind(`%"name":"${name}"%`).all<{
    id: number; title: string; type: string; year: string;
    poster: string | null; rating: number; series_id: number; series: string | null;
  }>();
  // 单集折叠回剧集：演员页的「作品」应该显示剧/电影，而不是几十集
  const seriesIds = new Set<number>();
  for (const r of rows.results) {
    if (r.type === "Episode" && Number(r.series_id)) seriesIds.add(Number(r.series_id));
  }
  const sMap = new Map<number, { id: number; title: string; year: string; poster: string | null; rating: number }>();
  if (seriesIds.size) {
    const ids = [...seriesIds];
    const sRows = await env.DB.prepare(
      `SELECT id, title, year, poster, rating FROM items WHERE id IN (${ids.map(() => "?").join(",")})`,
    ).bind(...ids).all<{ id: number; title: string; year: string; poster: string | null; rating: number }>();
    for (const s of sRows.results) sMap.set(Number(s.id), s);
  }
  const seen = new Set<number>();
  const works: { id: number; title: string; type: string; year: string; rating: number; poster: string }[] = [];
  for (const r of rows.results) {
    const isEp = r.type === "Episode" && Number(r.series_id);
    const id = isEp ? Number(r.series_id) : Number(r.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const s = isEp ? sMap.get(id) : undefined;
    const hasPoster = isEp ? !!s?.poster : !!r.poster;
    works.push({
      id,
      title: isEp ? (s?.title || r.series || r.title) : r.title,
      type: isEp ? "Series" : r.type,
      year: (isEp ? s?.year : r.year) || "",
      rating: Number(isEp ? s?.rating : r.rating) || 0,
      poster: hasPoster ? `/emby/Items/${id}/Images/Primary?maxWidth=300&quality=90` : "",
    });
  }
  return json({
    name: String(p?.name || name),
    personId: p?.id || null,
    overview: String(p?.overview || ""),
    birthday: String(p?.birthday || ""),
    deathday: String(p?.deathday || ""),
    birthplace: String(p?.birthplace || ""),
    gender: p?.gender ?? null,
    heightCm: p?.height_cm || null,
    weightKg: p?.weight_kg || null,
    measurements: String(p?.measurements || ""),
    cupSize: String(p?.cup_size || ""),
    department: String(p?.known_for_department || ""),
    originalTitle: String(p?.original_title || ""),
    productionYear: Number(p?.production_year) || 0,
    tags: (() => { try { const t = JSON.parse(String(p?.tags || "[]")); return Array.isArray(t) ? t.map(String) : []; } catch { return []; } })(),
    homepage: String(p?.home_page_url || ""),
    links: (() => {
      const out: { name: string; url: string }[] = [];
      let pids: Record<string, string> = {};
      try { pids = p?.provider_ids ? JSON.parse(String(p.provider_ids)) as Record<string, string> : {}; } catch { /* ignore */ }
      const add = (name: string, url: string) => { if (url && !out.some((x) => x.url === url)) out.push({ name, url }); };
      const jv = String(pids.JavStash || "").trim();
      const sd = String(pids.StashDB || "").trim();
      const tp = String(pids.TPDB || "").trim();
      if (jv) add("JavStash", `https://javstash.org/performers/${jv}`);
      if (sd) add("StashDB", `https://stashdb.org/performers/${sd}`);
      if (tp) add("TPDB", `https://theporndb.net/performers/${tp}`);
      const home = String(p?.home_page_url || "").trim();
      if (home) add("主页", home);
      const wp = String(pids.Wikipedia || "").trim();
      if (wp) add("Wikipedia", wp.startsWith("http") ? wp : `https://${wp}`);
      const wd = String(pids.Wikidata || "").trim();
      if (wd) add("Wikidata", `https://www.wikidata.org/wiki/${wd}`);
      return out;
    })(),
    thumb: String(p?.thumb || ""),
    thumbTag: p?.thumb ? shortTag(String(p.thumb)) : "",
    works,
    total: works.length,
  });
}

/* ---------- 演员头像：候选图 + 回写 actor-em ---------- */

export async function webActorAvatars(request: Request, env: Env, url: URL): Promise<Response> {
  if (!await requireUser(request, env)) return json({ error: "forbidden" }, 403);
  const name = (url.searchParams.get("name") || "").trim();
  if (!name) return json({ error: "name required" }, 400);
  const p = await env.DB.prepare(
    "SELECT name, original_title, thumb, provider_ids FROM persons WHERE lower(trim(name)) = lower(trim(?1)) LIMIT 1",
  ).bind(name).first<{ name: string; original_title: string | null; thumb: string | null; provider_ids: string | null }>();
  let pids: Record<string, unknown> = {};
  try { pids = p?.provider_ids ? JSON.parse(p.provider_ids) as Record<string, unknown> : {}; } catch { /* ignore */ }

  const sources = [
    { site: "JavStash", dir: "avatars_jav", id: String(pids.JavStash ?? "").trim() },
    { site: "StashDB", dir: "avatars_stash", id: String(pids.StashDB ?? "").trim() },
  ].filter((x) => x.id);

  const candidates: { site: string; url: string }[] = [];
  const seen = new Set<string>();
  for (const src of sources) {
    try {
      const r = await fetch(`${ACTOR_EM_RAW}/${src.dir}/${shardOf(src.id)}.json`, {
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) continue;
      const data = await r.json() as Record<string, string[]>;
      for (const u of data[src.id] || []) {
        if (!u || !/^https?:\/\//i.test(u) || seen.has(u)) continue;
        seen.add(u);
        candidates.push({ site: src.site, url: u });
      }
    } catch { /* 单个来源失败不阻塞 */ }
  }

  // gfriends：公开图库（演员名 → 公开图片 URL），按所有名字变体查明文分片。
  // actor-em 把分片明文发布在 Pages 的 /public/gfriends/，无需密码、无需 PBKDF2。
  const gfNames = Array.from(new Set(
    [name, p?.name, p?.original_title].map((v) => (v || "").trim()).filter(Boolean),
  ));
  for (const nm of gfNames) {
    try {
      const r = await fetch(`${GFRIENDS_RAW}/${shardOf(nm)}.json`, {
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) continue;
      const data = await r.json() as Record<string, string[]>;
      for (const u of data[nm] || []) {
        if (!u || !/^https?:\/\//i.test(u) || seen.has(u)) continue;
        seen.add(u);
        candidates.push({ site: "gfriends", url: u });
      }
    } catch { /* 单个来源失败不阻塞 */ }
  }

  return json({
    name: p?.name || name,
    key: actorKey(pids, p?.name || name),
    current: p?.thumb || "",
    candidates,
  });
}

/** POST /api/actor/avatar { name, url } → 本地立即生效 + 回写 actor-em */

export async function webActorSetAvatar(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "forbidden" }, 403);
  const body = await request.json().catch(() => ({})) as { name?: string; url?: string };
  const name = String(body.name || "").trim();
  const img = String(body.url || "").trim();
  if (!name || !/^https?:\/\//i.test(img)) return json({ error: "参数不合法" }, 400);

  const p = await env.DB.prepare(
    "SELECT id, provider_ids FROM persons WHERE lower(trim(name)) = lower(trim(?1)) LIMIT 1",
  ).bind(name).first<{ id: number; provider_ids: string | null }>();
  if (!p) return json({ error: "演员不在 persons 表里，先刷新一次数据" }, 404);

  // 1) 本地立即生效，不用等 actor-em 的流水线
  await env.DB.prepare("UPDATE persons SET thumb = ?1 WHERE id = ?2").bind(img, p.id).run();

  // 2) 同步回 actor-em：派发 avatar-pick，由那边的 workflow 写 choices + 应用到两套库 + 重建页面
  let pids: Record<string, unknown> = {};
  try { pids = p.provider_ids ? JSON.parse(p.provider_ids) as Record<string, unknown> : {}; } catch { /* ignore */ }
  const key = actorKey(pids, name);
  let dispatched = false;
  let dispatchError = "";
  if (key && env.GH_TOKEN) {
    const repo = env.ACTOR_REPO || "icezxf/actor-em";
    try {
      const r = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "rust-em-cf",
        },
        body: JSON.stringify({ event_type: "avatar-pick", client_payload: { key, image: img } }),
        signal: AbortSignal.timeout(15000),
      });
      dispatched = r.ok;
      if (!r.ok) dispatchError = `${r.status} ${(await r.text()).slice(0, 120)}`;
    } catch (e) {
      dispatchError = String((e as Error).message || e);
    }
  } else if (!key) {
    dispatchError = "没有 JavStash/StashDB/TPDB ID，无法定位 actor-em 记录";
  } else {
    dispatchError = "GH_TOKEN 未配置";
  }

  return json({ ok: true, localUpdated: true, dispatched, key, error: dispatchError || undefined });
}

export async function webActorsRefresh(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "forbidden" }, 403);
  const token = env.GH_TOKEN;
  if (!token) return json({ error: "GH_TOKEN 未配置" }, 400);
  const body = await request.json().catch(() => ({})) as { library_ids?: number[]; only_names?: string[]; mode?: string };
  const inputs: Record<string, string> = { mode: body.mode === "full" ? "full" : "incremental" };
  if (Array.isArray(body.library_ids) && body.library_ids.length) inputs.library_ids = body.library_ids.join(",");
  if (Array.isArray(body.only_names) && body.only_names.length) {
    const names = body.only_names.map((x) => String(x).trim()).filter((x) => x && !x.includes(","));
    if (names.length > 400) return json({ error: "一次最多 400 位，请分批刷新" }, 400);
    if (names.length) inputs.only_names = names.join(",");
  }
  const r = await dispatchWorkflow(env, { wf: "actor-sync.yml", inputs });
  if (!r.ok) return json({ error: `触发失败 ${r.status}: ${r.error || ""}` }, 500);
  return json({ ok: true, inputs });
}

/* ============ 管理员编辑用户 ============ */
