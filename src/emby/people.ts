import { uuidOf } from "../infra/crypto";




import type { Env, ItemRow, UserRow } from "../infra/types";
import { embyDate, intParam, isoDate, json, sha256, SERVER_ID } from "../infra/util";
import { allowedLibs, libFilterClause } from "../infra/perms";





import { BASE_ITEM_NULLS, coverTag, externalUrls, itemDto, loadCoverMap, loadUserData, personIdOf as pidOf, personNameOf, personNameOfAsync, shortHash, wantsMediaStreams } from "./shared";
export { personIdOf, personNameOf, personNameOfAsync } from "./shared";

/* ---------- 演员（Persons） ---------- */

/** /Persons/{id} 或 /Persons/person_{name} */
/** 标准 BaseItemDto（Person）构造，embyPerson 与 /Persons 列表共用 */
async function personDto(env: Env, row: Record<string, any>, userId = 1): Promise<Record<string, unknown>> {
  const pid = pidOf(row.name);
  const thumb = row.thumb || "";
  const hasThumb = Boolean(thumb);
  const thumbTag = hasThumb ? shortHash(row.name) : null;
  const phys: string[] = [];
  if (row.height_cm) phys.push(`身高: ${row.height_cm}cm`);
  if (row.weight_kg) phys.push(`体重: ${row.weight_kg}kg`);
  if (row.measurements) phys.push(`三围: ${row.measurements}`);
  if (row.cup_size) phys.push(`罩杯: ${row.cup_size}`);
  let overview = row.overview || "";
  if (phys.length) overview = `【人物资料】${phys.join(" · ")}\n\n${overview}`.trimEnd();
  const cnt = await env.DB.prepare(
    `SELECT SUM(CASE WHEN type IN ('Movie','movies') THEN 1 ELSE 0 END) AS mc,
            SUM(CASE WHEN type IN ('Series','tvshows') THEN 1 ELSE 0 END) AS sc
       FROM items WHERE actors LIKE ?1`,
  ).bind(`%"name":"${row.name}"%`).first<{ mc: number; sc: number }>();
  const providerIds: Record<string, string> = {};
  if (row.tmdb_id) providerIds.Tmdb = String(row.tmdb_id);
  if (row.imdb_id) providerIds.Imdb = String(row.imdb_id);
  try {
    const pids = JSON.parse(String(row.provider_ids || "{}")) as Record<string, unknown>;
    for (const [k, v] of Object.entries(pids || {})) {
      const val = String(v ?? "").trim();
      if (val) providerIds[k] = val;
    }
  } catch { /* ignore */ }
  const sortName = row.sort_name || row.name;
  const udRow = await env.DB.prepare("SELECT is_favorite FROM user_data WHERE user_id = ?1 AND item_id = ?2")
    .bind(userId, pid).first<{ is_favorite: number }>();
  const isFav = Number(udRow?.is_favorite) > 0;
  return {
    // 先铺标准 BaseItemDto 影视字段全集（均 null），再覆盖 Person 实际值，逐字段对齐 OpenAPI
    ...BASE_ITEM_NULLS,
    Name: row.name,
    Id: pid,
    ServerId: SERVER_ID,
    Type: "Person",
    SortName: sortName,
    ForcedSortName: sortName,
    OriginalTitle: row.original_title || "",
    DateCreated: isoDate(row.date_created || 0),
    IsFolder: false,
    MediaType: "Video",
    Overview: overview,
    // Emby 要求完整 ISO 时间戳，纯日期（生日 YYYY-MM-DD）会让严格客户端反序列化失败
    PremiereDate: embyDate(row.birthday),
    EndDate: embyDate(row.deathday),
    ProductionLocations: row.birthplace ? [row.birthplace] : [],
    ImageTags: hasThumb ? { Primary: thumbTag } : {},
    PrimaryImageTag: thumbTag,
    // 标准 BaseItemDto 字段（对照 api.jellyfin.org OpenAPI）：
    // Etag 让客户端能识别图片/DTO 变化并刷新缓存，缺失时严格客户端可能一直用缓存里的无图状态；
    // ImageBlurHashes 是标准结构（imageType -> {tag: blurhash}），没有 blurhash 时给空对象。
    Etag: `person-${pid}-${thumbTag || "none"}`,
    ImageBlurHashes: {},
    // 部分客户端（LuxPlayer）要求图片带宽高比才渲染头像；缺这个字段时它只拉详情 DTO、
    // 根本不发 /Images/Primary 请求（实测进演员页 0 次图片请求 → 头像空白）。
    // 演员头像统一按 1:1 裁剪，给 1。
    PrimaryImageAspectRatio: hasThumb ? 1 : null,
    ProviderIds: providerIds,
    ExternalUrls: externalUrls("Person", String(row.tmdb_id || ""), String(row.imdb_id || ""), "", providerIds),
    BackdropImageTags: [],
    Taglines: row.taglines ? [row.taglines] : [],
    ProductionYear: Number(row.production_year) || 0,
    MovieCount: Number(cnt?.mc) || 0,
    SeriesCount: Number(cnt?.sc) || 0,
    ChildCount: (Number(cnt?.mc) || 0) + (Number(cnt?.sc) || 0),
    EpisodeCount: 0,
    TrailerCount: 0,
    CanDelete: false,
    CanDownload: false,
    LocationType: "FileSystem",
    MediaSources: [],
    MediaStreams: [],
    LockedFields: [],
    LockData: false,
    RemoteTrailers: [],
    GenreItems: [],
    Tags: [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: isFav, Played: false, Key: pid, ItemId: pid },
  };
}

export async function embyPerson(env: Env, rawId: string, userId = 1): Promise<Response> {
  const name = await personNameOfAsync(env, rawId);
  const row = await env.DB.prepare(
    "SELECT * FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1",
  ).bind(Number(rawId) || -1, name).first<Record<string, any>>();
  if (!row) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
  return json(await personDto(env, row, userId));
}



/** /Persons/{id}/Items：该演员参演的作品 */
/** 标准 /Persons：演员列表（BaseItemDtoQueryResult），支持分页/搜索/nameStartsWith */
export async function embyPersons(env: Env, url: URL, userId = 1): Promise<Response> {
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const limit = Math.min(500, Math.max(1, intParam(url, "Limit", 200)));
  const search = (url.searchParams.get("SearchTerm") || url.searchParams.get("NameStartsWith") || "").trim();
  const where = search ? "WHERE name LIKE ?1 OR sort_name LIKE ?1" : "";
  const searchArgs = search ? [`%${search}%`] : [];
  const total = Number((await env.DB.prepare(`SELECT COUNT(*) n FROM persons ${where}`).bind(...searchArgs).first<{ n: number }>())?.n || 0);
  // LIMIT/OFFSET 用位置参数：有 search 时 ?1 被 LIKE 占，limit/offset 从 ?2 起；无 search 时从 ?1 起。
  const ph = search ? "?2" : "?1";
  const rows = await env.DB.prepare(`SELECT * FROM persons ${where} ORDER BY sort_name, name LIMIT ${ph} OFFSET ${search ? "?3" : "?2"}`)
    .bind(...searchArgs, limit, start).all<Record<string, any>>();
  const items = [];
  for (const r of rows.results) items.push(await personDto(env, r, userId));
  return json({ Items: items, TotalRecordCount: total });
}

export async function embyPersonItems(env: Env, rawId: string, url: URL, userId = 1, isAdmin = true): Promise<Response> {
  const name = await personNameOfAsync(env, rawId);
  const person = await env.DB.prepare("SELECT name FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1")
    .bind(Number(rawId) || -1, name).first<{ name: string }>();
  const realName = person?.name || name;
  const limit = Math.min(200, Number(url.searchParams.get("Limit")) || 100);
  // ① 先按库权限过滤（演员作品列表同样是媒体内容，普通用户不该看到未授权库里的片名）
  const libs = await allowedLibs(env, userId, isAdmin);
  const f = libFilterClause(libs);
  // ② 用精确的 JSON 片段匹配，而不是 %名字%（"小泽" 会匹配到 "小泽玛丽"，
  //    粗筛占满 LIMIT 后精确过滤可能只剩几条甚至为空）
  const rows = await env.DB.prepare(
    `SELECT * FROM items
      WHERE (actors LIKE ?1 OR actors LIKE ?2)
        AND type IN ('Movie','movies','Series','tvshows')${f.clause}
      ORDER BY COALESCE(year,'') DESC
      LIMIT ?${f.params.length + 3}`,
  ).bind(`%"name":"${realName}"%`, `%"name": "${realName}"%`, ...f.params, limit).all<ItemRow>();
  const items = rows.results
    .filter((r) => {
      try {
        const arr = r.actors ? JSON.parse(r.actors) : [];
        return Array.isArray(arr) && arr.some((a: any) => a?.name === realName);
      } catch { return false; }
    })
    .map((r) => itemDto(r, undefined, { streams: wantsMediaStreams(url) }));
  return json({ Items: items, TotalRecordCount: items.length });
}

/** /Persons/{id}/Images/{type}：演员头像（远程 URL 直接代理） */


/* ---------- BoxSet（合集）列表 ---------- */

/** 合集 ID：boxset_ + 名称 SHA256（与 rust-em 一致） */
// 合集 id = sha256(合集名)。合集名是稳定数据，缓存起来避免每次请求反复算 WebCrypto 摘要
// （详情接口以前对每条带 set_name 的条目都算一次，5000 条库会撞 CPU/时长上限）。
const boxsetIdCache = new Map<string, string>();
export async function boxsetId(name: string): Promise<string> {
  const k = String(name || "");
  const hit = boxsetIdCache.get(k);
  if (hit) return hit;
  const v = uuidOf("boxset", k);
  if (boxsetIdCache.size > 4000) boxsetIdCache.clear();   // 上限保护
  boxsetIdCache.set(k, v);
  return v;
}

/** 列出所有合集（/Items?IncludeItemTypes=BoxSet），支持 IsFavorite 与按库过滤 */
export async function embyBoxSets(env: Env, url: URL, user: UserRow): Promise<Response> {
  const isFav = (url.searchParams.get("Filters") || "").toLowerCase().includes("isfavorite");
  const parent = url.searchParams.get("ParentId") || "";
  // 剧集/季/电影详情页传自己的 id 来问合集时返回空（避免电影合集串到剧集页）；
  // 不带 ParentId 的全局查询保持原有行为（客户端的合集总览依赖它）
  if (parent && !parent.startsWith("lib_") && !parent.startsWith("boxset_")) {
    const meta = /^[0-9a-f]{8}-/.test(parent)
      ? await env.DB.prepare("SELECT kind FROM name_ids WHERE id = ?1").bind(parent).first<{ kind: string }>()
      : null;
    if (meta?.kind !== "boxset") return json({ Items: [], TotalRecordCount: 0 });
  }

  let where = "set_name IS NOT NULL AND set_name != ''";
  const params: unknown[] = [];
  const libs = await allowedLibs(env, user.id, user.is_admin);
  const f = libFilterClause(libs);
  where += f.clause;
  params.push(...f.params);
  if (parent.startsWith("lib_")) {
    where += " AND library_id = ?";
    params.push(Number(parent.slice(4)));
  }

  const rows = await env.DB.prepare(
    `SELECT DISTINCT set_name FROM items WHERE ${where}`,
  ).bind(...params).all<{ set_name: string }>();

  const favRows = isFav
    ? await env.DB.prepare("SELECT boxset_id FROM boxset_favorites WHERE user_id = ?1").bind(user.id)
        .all<{ boxset_id: string }>()
    : { results: [] as { boxset_id: string }[] };
  const favSet = new Set(favRows.results.map((r) => r.boxset_id));

  const names = new Set<string>();
  for (const r of rows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      const name = n.trim();
      if (name) names.add(name);
    }
  }
  // ListItemIds=<条目 id>：客户端问「这些条目属于哪些合集」（详情页的合集区）。
  // 之前忽略了这个参数，返回了全部合集，导致剧集详情页出现电影合集。
  const listIds = url.searchParams.get("ListItemIds") || url.searchParams.get("listItemIds") || "";
  if (listIds.trim()) {
    const wantedIds = listIds.split(",").map((x) => Number(x)).filter((n) => Number.isFinite(n) && n !== 0);
    const own = new Set<string>();
    if (wantedIds.length) {
      const ph = wantedIds.map(() => "?").join(",");
      // 补库权限：与同文件其它查询一致，不能通过构造 item id 探测未授权库的合集名
      const r2 = await env.DB.prepare(
        `SELECT DISTINCT set_name FROM items WHERE id IN (${ph}) AND IFNULL(set_name,'') != ''${f.clause}`,
      ).bind(...wantedIds, ...f.params).all<{ set_name: string }>();
      for (const r of r2.results) {
        for (const n of (r.set_name || "").split(" / ")) {
          const name = n.trim();
          if (name) own.add(name);
        }
      }
    }
    for (const n of [...names]) if (!own.has(n)) names.delete(n);
  }

  // 成员数：单独 GROUP BY 统计（上面的 rows 是 DISTINCT set_name，数不出成员数）
  const countByName = new Map<string, number>();
  const cntRows = await env.DB.prepare(
    `SELECT set_name, COUNT(*) AS n FROM items WHERE ${where} GROUP BY set_name`,
  ).bind(...params).all<{ set_name: string; n: number }>();
  for (const r of cntRows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      const name = n.trim();
      if (name) countByName.set(name, (countByName.get(name) || 0) + Number(r.n || 0));
    }
  }
  // 合集观看状态：按成员的真实播放记录算 UnplayedItemCount/Played，
  // 否则默认 0 会让客户端把合集显示成「已观看」
  const memStats = new Map<string, { total: number; watched: number }>();
  try {
    const memRows = await env.DB.prepare(
      "SELECT i.set_name, IFNULL(ud.play_count,0) AS pc FROM items i " +
      "LEFT JOIN user_data ud ON ud.item_id = CAST(i.id AS TEXT) AND ud.user_id = ?1 " +
      "WHERE IFNULL(i.set_name,'') != ''" + f.clause,
    ).bind(user.id, ...f.params).all<{ set_name: string; pc: number }>();
    for (const r of memRows.results) {
      for (const n of (r.set_name || "").split(" / ")) {
        const name = n.trim();
        if (!name) continue;
        const cur = memStats.get(name) || { total: 0, watched: 0 };
        cur.total += 1;
        if (Number(r.pc) > 0) cur.watched += 1;
        memStats.set(name, cur);
      }
    }
  } catch { /* ignore */ }

  const coverMap = await loadCoverMap(env);
  const coverKeyCache = new Map<string, string>();
  for (const n of names) coverKeyCache.set(n, await sha256(n));
  const items = [];
  for (const name of names) {
    const id = await boxsetId(name);
    const isFavorite = favSet.has(id);
    const count = countByName.get(name) || 0;
    const st = memStats.get(name) || { total: count, watched: 0 };
    const unplayed = Math.max(0, st.total - st.watched);
    // 标准 Emby 会显示只有 1 部的合集（铁血战士系列），这里不过滤成员数
    const obj = {
      Name: name,
      Id: id,
      ServerId: SERVER_ID,
      Type: "BoxSet",
      IsFolder: true,
      MediaType: "Video",
      ChildCount: count,
      RecursiveItemCount: count,
      ImageTags: (() => { const ck = `boxset_${coverKeyCache.get(name) || ''}`; return ck && coverMap.has(ck) ? { Primary: coverTag(ck, coverMap.get(ck) || 0) } : {}; })(),
      PrimaryImageAspectRatio: 0.6666666666666666,
      BackdropImageTags: [],
      LocationType: "FileSystem",
      UserData: {
        PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: isFavorite,
        Played: st.total > 0 && st.watched >= st.total,
        PlayedPercentage: 0, UnplayedItemCount: unplayed, Key: id, ItemId: id,
      },
    };
    if (!isFav || isFavorite) items.push(obj);
  }

  return json({ Items: items, TotalRecordCount: items.length });
}

/** 打开某个合集：返回其下条目（客户端点合集后拉子项） */
export async function embyBoxSetItems(env: Env, key: string, url: URL, user: UserRow): Promise<Response> {
  const libs = await allowedLibs(env, user.id, user.is_admin);
  const f = libFilterClause(libs);
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE set_name IS NOT NULL AND set_name != ''${f.clause}`,
  ).bind(...f.params).all<ItemRow>();
  const cache = new Map<string, string>();
  const matched: ItemRow[] = [];
  for (const r of rows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      const nm = n.trim();
      if (!nm) continue;
      let id = cache.get(nm);
      if (!id) { id = await boxsetId(nm); cache.set(nm, id); }
      if (id === key) { matched.push(r); break; }
    }
  }
  const limit = Math.min(200, Math.max(1, intParam(url, "Limit", 100)));
  const ud = await loadUserData(env, matched.map((r) => r.id), user.id);
  const items = matched.slice(0, limit).map((r) => itemDto(r, ud.get(String(r.id))));
  return json({ Items: items, TotalRecordCount: matched.length });
}


export async function embyBoxSetDetail(env: Env, boxsetKey: string, user: UserRow): Promise<Response> {
  const target = boxsetKey;
  const libs = await allowedLibs(env, user.id, user.is_admin);
  const f = libFilterClause(libs);
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE set_name IS NOT NULL AND set_name != ''${f.clause}`,
  ).bind(...f.params).all<ItemRow>();
  // 先把所有不同的合集名去重算一次 id（配合 boxsetId 的缓存），
  // 并记住命中的是哪个名字 —— 一个条目可能挂在多个合集里，
  // 之前直接取 matched[0].set_name 的第一个名字，会显示成别的合集名。
  const nameToId = new Map<string, string>();
  for (const r of rows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      const nm = n.trim();
      if (nm && !nameToId.has(nm)) nameToId.set(nm, await boxsetId(nm));
    }
  }
  const matched: ItemRow[] = [];
  let matchedName = "";
  for (const r of rows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      const nm = n.trim();
      if (nm && nameToId.get(nm) === target) { matched.push(r); matchedName = matchedName || nm; break; }
    }
  }
  const boxFav = !!(await env.DB.prepare(
    "SELECT 1 AS x FROM boxset_favorites WHERE user_id = ?1 AND boxset_id = ?2",
  ).bind(user.id, target).first<{ x: number }>());
  const detailName = matchedName || (matched[0]?.set_name || "").split(" / ")[0] || "";
  const detailCoverKey = `boxset_${await sha256(detailName)}`;
  const detailCoverMap = await loadCoverMap(env);
  return json({
    Name: matchedName || (matched[0]?.set_name || "").split(" / ")[0] || "",

    Id: target,
    ServerId: SERVER_ID,
    Type: "BoxSet",
    IsFolder: true,
    MediaType: "Video",
    LocationType: "FileSystem",
    ChildCount: matched.length,
    RecursiveItemCount: matched.length,
    ImageTags: detailCoverMap.has(detailCoverKey) ? { Primary: coverTag(detailCoverKey, detailCoverMap.get(detailCoverKey) || 0) } : {},
    PrimaryImageAspectRatio: 0.6666666666666666,
    // 必须是数组：强类型客户端把 {} 反序列化成 String[] 会抛 "is not a subtype"
    BackdropImageTags: [],
    ProviderIds: {},
    Tags: [], TagItems: [], Genres: [], GenreItems: [], People: [], Studios: [], RemoteTrailers: [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: boxFav, Played: false, Key: target, ItemId: target },
  });
}

/** /Items?ParentId=root 的媒体库列表（与 rust-em library_views_json 一致） */
