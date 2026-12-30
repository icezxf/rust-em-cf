/** LIKE 通配符转义：搜 % / _ 不该命中全库（bound 参数防注入但不防 LIKE 语义） */
const likeEsc = (s: string) => String(s).replace(/[\\%_]/g, "\\$&");





import type { Env, ItemRow, LibraryRow, UserRow } from "../infra/types";
import { intParam, json, SERVER_ID } from "../infra/util";
import { allowedLibs, itemAccessible, libFilterClause } from "../infra/perms";




import { fromHex, parseDictParent, productionYearOf, toHex } from "./shared";
import { fullMediaSource, embyTrailerItem } from "./playback";
import { deleteMedia, deleteMediaBatch } from "./delete-media";

import { embyViews } from "./users";
import { boxsetId, embyBoxSetDetail, embyBoxSetItems, embyBoxSets, embyPerson } from "./people";
import { BASE_ITEM_NULLS, containerFromUrl, coverTag, externalUrls, facetIdOf, facetKeyOf, facetKeyOfAsync, personNameOfAsync, finalizeDtoStreams, isFolder, itemDto, itemPartCount, itemType, loadCoverMap, loadUserData, shortHash, viewDto, wantsMediaStreams } from "./shared";

export async function embyItems(env: Env, url: URL, user: UserRow): Promise<Response> {
  // 标准 Emby：Ids=<id> 按 id 精确查询，返回 {Items:[详情]}。
  // 之前没处理会落到通用查询返回库列表（Ids=900001 返回「b站」）。
  const idsParam = url.searchParams.get("Ids") || "";
  if (idsParam) {
    const ids = idsParam.split(",").map((x) => x.trim()).filter(Boolean);
    const out: Record<string, unknown>[] = [];
    const { loadLiveChannels } = await import("../api/web/livetv");
    const { channelByPublicId, channelDetailDto } = await import("./livetv");
    const channels = await loadLiveChannels(env);
    for (const id of ids) {
      const found = /^\d+$/.test(id) ? channelByPublicId(channels, id) : null;
      if (found) {
        const fav = await env.DB.prepare("SELECT 1 AS x FROM user_data WHERE user_id=?1 AND item_id=?2 AND is_favorite=1").bind(user.id, id).first<{ x: number }>().catch(() => null);
        out.push(channelDetailDto(found.ch, found.index, !!fav));
      } else {
        // 普通条目：查 items 表
        const row = await env.DB.prepare("SELECT id FROM items WHERE id=?1").bind(Number(id)).first<{ id: number }>().catch(() => null);
        if (row) {
          const detail = await embyItemDetail(env, id, "", url.origin, user.id, user.is_admin === 1, "curl/8.5.0");
          try { out.push(await detail.json()); } catch { /* ignore */ }
        }
      }
    }
    return json({ Items: out, TotalRecordCount: out.length });
  }
  // 直播TV view：客户端点进 livetv 库会请求 /Users/{uid}/Items?ParentId=livetv&IncludeItemTypes=TvChannel，
  // 标准 Emby 应返回频道列表。之前落到通用 items 查询 → 空。
  const parentParm = url.searchParams.get("ParentId") || "";
  const incTypesRaw = (url.searchParams.get("IncludeItemTypes") || url.searchParams.get("Type") || "").toLowerCase();
  const { LIVETV_VIEW_ID } = await import("./livetv");
  // 标准Emby实测：/Items?ParentId=630&IncludeItemTypes=Tag 返回 Type=Tag 的条目，
  // Hills 标签 tab 靠它显示标签列表。把 M3U 分组作为 Tag 条目返回（标准结构）。
  if (incTypesRaw.includes("tag")) {
    const { loadLiveChannels } = await import("../api/web/livetv");
    const { groupTagId } = await import("./livetv");
    const channels = await loadLiveChannels(env);
    const groups = [...new Set(channels.map((c) => c.group).filter((g) => g && g !== '未分类'))].sort();
    const items = groups.map((g) => ({
      Name: g, ServerId: SERVER_ID, Id: groupTagId(g), Type: "Tag",
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
      ImageTags: {}, BackdropImageTags: [],
    }));
    return json({ Items: items, TotalRecordCount: items.length });
  }
  if (parentParm === "livetv" || parentParm === LIVETV_VIEW_ID || parentParm === "630" || incTypesRaw.includes("tvchannel")) {
    const { liveChannelItems } = await import("./livetv");
    let items = await liveChannelItems(env, user.id);
    // 标准Emby：点tag后用TagIds=<数字id>过滤频道
    const tagIds = url.searchParams.get("TagIds") || url.searchParams.get("tagIds") || "";
    const genreIds = url.searchParams.get("GenreIds") || url.searchParams.get("genreIds") || "";
    const genresFilter = url.searchParams.get("Genres") || url.searchParams.get("genres") || "";
    const tagsFilter = url.searchParams.get("Tags") || url.searchParams.get("tags") || "";
    if (tagIds || genreIds || genresFilter || tagsFilter) {
      const { groupTagId } = await import("./livetv");
      const wanted = new Set<string>();
      // TagIds/GenreIds=数字 直接加（CapyPlayer用GenreIds传分组的数字tag id）
      for (const x of (tagIds + ',' + genreIds).split(/[,|]/)) if (x.trim()) wanted.add(x.trim());
      for (const x of (genresFilter + ',' + tagsFilter).split(/[,|]/)) {
        const g = x.trim();
        if (!g) continue;
        wanted.add(groupTagId(g));
        if (/^\d+$/.test(g)) wanted.add(g);
      }
      items = items.filter((i) => {
        const tags = (Array.isArray(i.Tags) ? i.Tags : []).map(String);
        return tags.some((t) => wanted.has(t));
      });
    }
    // Filters=IsFavorite：标准收藏过滤
    if (/isfavorite/i.test(url.searchParams.get("Filters") || "")) {
      const favRows = await env.DB.prepare("SELECT item_id FROM user_data WHERE user_id=?1 AND is_favorite=1").bind(user.id).all<{ item_id: string }>();
      const favIds = new Set(favRows.results.map((r) => r.item_id));
      items = items.filter((i) => favIds.has(String(i.Id)));
    }
    return json({ Items: items, TotalRecordCount: items.length });
  }
  // BoxSet（合集）：rust-em 用 IncludeItemTypes=BoxSet / ListItemIds=boxset_xxx
  const incTypes = incTypesRaw;
  const listIds = url.searchParams.get("ListItemIds") || "";
  if (listIds.startsWith("boxset_")) return embyBoxSetDetail(env, listIds, user);
  // 标准 UUID boxset id：查 name_ids 确认是 boxset 再走详情
  if (/^[0-9a-f]{8}-/.test(listIds)) {
    const meta = await env.DB.prepare("SELECT kind FROM name_ids WHERE id = ?1").bind(listIds).first<{ kind: string }>();
    if (meta?.kind === "boxset") return embyBoxSetDetail(env, listIds, user);
  }
  // 客户端打开影片详情时会用 ListItemIds=<条目id> 拉「所属合集」
  if (/^\d+$/.test(listIds)) {
    const row = await env.DB.prepare("SELECT set_name FROM items WHERE id = ?1").bind(Number(listIds))
      .first<{ set_name: string | null }>();
    const names = String(row?.set_name || "").split(" / ").map((x) => x.trim()).filter(Boolean);
    const out = [];
    for (const name of names) {
      const id = await boxsetId(name);
      const fav = await env.DB.prepare(
        "SELECT 1 AS x FROM boxset_favorites WHERE user_id = ?1 AND boxset_id = ?2",
      ).bind(user.id, id).first<{ x: number }>();
      out.push({
        Name: name, Id: id, ServerId: SERVER_ID, Type: "BoxSet",
        IsFolder: true, MediaType: "Video",
        ImageTags: { Primary: `${id}_cover` }, BackdropImageTags: [],
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: !!fav, Played: false, Key: id, ItemId: id },
      });
    }
    return json({ Items: out, TotalRecordCount: out.length });
  }
  // 类型 / 标签 / 年份 / 分级 / 合集：客户端在库页顶部当「文件夹列表」来拉。
  // 注意客户端经常一次要多种（IncludeItemTypes=Genre,Tag,Year,BoxSet），
  // 之前只返回第一种，客户端就只看到一个分类。
  if (incTypes && !/movie|series|episode|season|person/.test(incTypes)) {
    const raws: Response[] = [];
    if (incTypes.includes("boxset")) raws.push(await embyBoxSets(env, url, user));
    if (incTypes.includes("tag")) raws.push(await filterFacet(env, "tags", "tag", url));
    if (incTypes.includes("genre")) raws.push(await filterFacet(env, "genres", "genre", url));
    if (incTypes.includes("year")) raws.push(await filterFacet(env, "year", "year", url));
    if (incTypes.includes("officialrating")) raws.push(await filterFacet(env, "mpaa", "officialrating", url));
    if (raws.length) {
      const all: unknown[] = [];
      for (const r of raws) {
        const d = (await r.json()) as { Items?: unknown[] };
        all.push(...(d.Items || []));
      }
      return json({ Items: all, TotalRecordCount: all.length });
    }
  }
  if (incTypes.includes("boxset")) return embyBoxSets(env, url, user);
  // 客户端点开合集后会用 ParentId=boxset_xxx 拉子项
  const parentRaw = url.searchParams.get("ParentId") || "";
  if (parentRaw.startsWith("boxset_")) return embyBoxSetItems(env, parentRaw, url, user);
  if (/^[0-9a-f]{8}-/.test(parentRaw)) {
    const meta = await env.DB.prepare("SELECT kind FROM name_ids WHERE id = ?1").bind(parentRaw).first<{ kind: string }>();
    if (meta?.kind === "boxset") return embyBoxSetItems(env, parentRaw, url, user);
  }
  // 收藏的演员：IncludeItemTypes=Person + Filters=IsFavorite（rust-em 同款）。
  // 客户端「收藏」页里点演员分类时会调这个，不实现就看不到收藏的演员。
  if (incTypes.includes("person") && /isfavorite/i.test(url.searchParams.get("Filters") || "")) {
    // 收藏的 person 既可能是旧 person_<name>，也可能是标准 UUID（存 name_ids）。
    const rows = await env.DB.prepare(
      `SELECT u.item_id, COALESCE(n.name, '') AS uuid_name FROM user_data u
       LEFT JOIN name_ids n ON n.id = u.item_id AND n.kind='person'
       WHERE u.user_id = ?1 AND u.is_favorite = 1
         AND (u.item_id LIKE 'person_%' OR n.id IS NOT NULL)`,
    ).bind(user.id).all<{ item_id: string; uuid_name: string }>();
    const items: Record<string, unknown>[] = [];
    for (const r of rows.results) {
      let name = r.uuid_name || r.item_id;
      if (!r.uuid_name) {
        try { name = decodeURIComponent(r.item_id).replace(/^person_/, ""); } catch { name = name.replace(/^person_/, ""); }
      }
      const hit = await env.DB.prepare(
        "SELECT 1 AS x FROM items WHERE actors LIKE ?1 OR directors LIKE ?1 LIMIT 1",
      ).bind(`%"name":"${name}"%`).first<{ x: number }>();
      if (!hit) continue;
      const tag = shortHash(name);
      items.push({
        Name: name, Id: r.item_id, ServerId: SERVER_ID, Type: "Person",
        IsFolder: false, MediaType: "Video",
        ImageTags: { Primary: tag }, PrimaryImageTag: tag,
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: true, Played: false, Key: r.item_id, ItemId: r.item_id },
      });
    }
    return json({ Items: items, TotalRecordCount: items.length });
  }
  const parent = url.searchParams.get("ParentId") || "";
  let parentType = "";

  // ===== 路径视角（对齐 rust-em / 标准 Emby）=====
  // 客户端切到「文件夹」视图时传 Recursive=false 或 SortBy=IsFolder，
  // 这时不返回媒体条目，而是按 strm_path 反推下一级目录。
  const rawRecursive = url.searchParams.get("Recursive");
  const rawSortBy = url.searchParams.get("SortBy") || "";
  const isFolderView = rawRecursive === "false" || /isfolder/i.test(rawSortBy);
  if (isFolderView) {
    let base = "";
    if (parent.startsWith("lib_")) {
      const libRow = await env.DB.prepare("SELECT paths, path FROM libraries WHERE id = ?1")
        .bind(Number(parent.slice(4)))
        .first<{ paths: string | null; path: string }>();
      try {
        const arr = JSON.parse(String(libRow?.paths || "[]"));
        if (Array.isArray(arr) && arr.length) base = String(arr[0]);
      } catch { /* ignore */ }
      if (!base) base = String(libRow?.path || "");
    } else if (parent.startsWith("folder_")) {
      base = fromHex(parent.slice(7));
    }
    if (base) {
      const baseClean = base.replace(/\/+$/, "");
      // items.strm_path 是 web 路径（strm/onedrive/<root>/...），而库的 local_dir 是
      // <root>/...；所以不能在 SQL 里按前缀比较，改成「按库取回 + JS 里找 /local_dir/」。
      const libId = parent.startsWith("lib_") ? Number(parent.slice(4)) : null;
      const rows = libId
        ? await env.DB.prepare("SELECT strm_path FROM items WHERE library_id = ?1").bind(libId).all<{ strm_path: string }>()
        : await env.DB.prepare("SELECT strm_path FROM items").all<{ strm_path: string }>();
      const marker = `/${baseClean}/`;
      const folders = new Map<string, string>();
      for (const r of rows.results) {
        const p = String(r.strm_path || "");
        const idx = p.indexOf(marker);
        if (idx < 0) continue;
        const rel = p.slice(idx + marker.length);
        const first = rel.split("/")[0];
        if (first && first !== rel) folders.set(first, `${baseClean}/${first}`);
      }
      // 最深层目录（影片/剧集目录）：返回目录里的媒体文件（标准 Emby 文件夹视图）
      if (!folders.size && parent.startsWith("folder_")) {
        const fileRows = libId
          ? await env.DB.prepare("SELECT * FROM items WHERE library_id = ?1").bind(libId).all<ItemRow>()
          : await env.DB.prepare("SELECT * FROM items").all<ItemRow>();
        const hits = fileRows.results.filter((r) => {
          const sp = String(r.strm_path || "");
          const i = sp.indexOf(marker);
          if (i < 0) return false;
          const rel = sp.slice(i + marker.length);
          return Boolean(rel) && !rel.includes("/");
        });
        if (hits.length) {
          return json({ Items: hits.map((r) => itemDto(r)), TotalRecordCount: hits.length });
        }
      }
      if (folders.size) {
        const items = [...folders.entries()]
          .sort((a, b) => a[0].localeCompare(b[0], "zh"))
          .map(([name, abs]) => ({
            Name: name, Id: `folder_${toHex(abs)}`, ServerId: SERVER_ID,
            Type: "Folder", IsFolder: true, MediaType: "Video",
            ImageTags: {}, BackdropImageTags: [], ImageBlurHashes: {}, LocationType: "FileSystem",
            UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, PlayedPercentage: 0, UnplayedItemCount: 0, Key: `folder_${toHex(abs)}`, ItemId: `folder_${toHex(abs)}` },
          }));
        return json({ Items: items, TotalRecordCount: items.length });
      }
    }
  }
  // ==========================================
  // 裸顶层请求（爆米花/Yamby 首屏）：只带 ExcludeItemTypes + Fields，无 ParentId、
  // 无 IncludeItemTypes、无 Recursive、无搜索/筛选。语义是「列根目录媒体库」。
  // rust-em 专门识别这种模式返回媒体库列表；不处理就落到通用分支返回全部视频平铺。
  {
    const noPositiveType = !incTypes;
    const notRecursive = url.searchParams.get("Recursive") !== "true";
    const q = url.searchParams;
    const noSearch = !(q.get("SearchTerm") || "").trim();
    const noScope = !["PersonIds","GenreIds","Genres","TagIds","Tags","StudioIds","Studios","Years","OfficialRatings","Filters"]
      .some((k) => q.has(k));
    if (!parent && noPositiveType && notRecursive && noSearch && noScope) {
      return embyViewsAsItems(env, user, "UserView", url);
    }
  }
  // 客户端从 /Items/Root 拿 Id=root 后，会以 ParentId=root 拉下一层=媒体库列表。
  // 不处理就落到通用分支，把所有视频平铺（rust-em 同款逻辑）。
  if (parent === "root" || parent === "2") {
    // 标准 Emby 的 UserRootFolder Id=2，客户端拿 ParentId=2 要库列表（和 root 等价）。
    const wantsVideos = /movie|series|episode/i.test(incTypes);
    if (!wantsVideos) {
      // 返回媒体库列表（CollectionFolder / UserView）
      const kind = /userview/i.test(incTypes) ? "UserView" : "CollectionFolder";
      return embyViewsAsItems(env, user, kind, url);
    }
  }
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const limit = Math.min(500, Math.max(1, intParam(url, "Limit", 100)));
  const search = (url.searchParams.get("SearchTerm") || "").trim();
  const types = (url.searchParams.get("IncludeItemTypes") || "").split(",").map((s) => s.trim()).filter(Boolean);

  let where = "1=1";
  const params: unknown[] = [];

  // 普通用户只能看授权库
  const libs = await allowedLibs(env, user.id, user.is_admin);
  {
    const f = libFilterClause(libs);
    where += f.clause;
    params.push(...f.params);
  }

  if (parent.startsWith("lib_")) {
    where += " AND library_id = ?";
    params.push(Number(parent.slice(4)));
    if (types.length === 0) {
      const library = await env.DB.prepare("SELECT type FROM libraries WHERE id = ?1")
        .bind(Number(parent.slice(4))).first<{ type: string }>();
      where += library?.type === "movies" ? " AND type = 'Movie'" : " AND type = 'Series'";
    }
  } else if (parent) {
    const parentRow = await env.DB.prepare("SELECT type FROM items WHERE id = ?1")
      .bind(Number(parent)).first<{ type: string }>();
    parentType = parentRow?.type || "";
    // 打开路径文件夹：ParentId=folder_<hex>
    if (!parentRow && parent.startsWith("folder_")) {
      const abs = fromHex(parent.slice(7)).replace(/\/+$/, "");
      if (abs) {
        const prefix = `${abs}/`;
        where += ` AND substr(strm_path,1,${prefix.length}) = ?`;
        params.push(prefix);
        parentType = "folder";
      }
    }
    // 点「类型 / 标签 / 年份」文件夹后：ParentId 是字典值，不是条目 id
    const dictParent = parentRow ? null : parseDictParent(parent);
    if (dictParent) {
      if (dictParent.kind === "year") {
        where += " AND year = ?";
        params.push(dictParent.value);
      } else {
        const col = dictParent.kind === "tag" ? "tags" : "genres";
        // 用 ' / ' 包裹后精确匹配，避免「巨乳」误中「超巨乳」
        where += ` AND INSTR(' / ' || ${col} || ' / ', ?) > 0`;
        params.push(` / ${dictParent.value} / `);
      }
      parentType = "dict";
    }
    const wantsEpisodes = types.includes("Episode");
    if (parentType === "dict" || parentType === "folder") {
      // 字典文件夹：上面已经按 tag/genre/year 过滤，这里不再加 parent_id
    } else if (parentRow?.type === "Series"
      && (wantsEpisodes || url.searchParams.get("Recursive") === "true")) {
      // Recursive=true 时父级是剧 → 递归返回它下面所有集（Emby 语义）。
      // 只按 parent_id 查会拿到「季」，客户端拿季去播就显示成 S?E3。
      where += " AND series_id = ?";
      params.push(Number(parent));
    } else {
      where += " AND parent_id = ?";
      params.push(Number(parent));
    }
  }

  if (types.length > 0) {
    where += ` AND type IN (${types.map(() => "?").join(",")})`;
    params.push(...types);
  }
  // 单值 Type（Emby SDK 风格）等同 IncludeItemTypes
  const singleType = url.searchParams.get("Type") || url.searchParams.get("type");
  if (singleType && types.length === 0) {
    const map: Record<string, string> = { Movie: "Movie", movies: "Movie", Series: "Series", Season: "Season", Episode: "Episode" };
    const t = map[singleType.trim()];
    if (t) { where += " AND type = ?"; params.push(t); }
  }
  const excludeTypes = (url.searchParams.get("ExcludeItemTypes") || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (excludeTypes.length) {
    where += ` AND type NOT IN (${excludeTypes.map(() => "?").join(",")})`;
    params.push(...excludeTypes);
  }

  // ---- 维度筛选（Genre/Tag/Studio/Person/Year/分级），语义与 rust-em 一致 ----
  // Emby 客户端多选筛选用 | 连接（Genres=a|b|c），也有客户端用逗号。
  // 之前只按逗号切，导致「痴女|偶像艺人」被当成一个完整字符串 → 结果永远为空，
  // 表现为某些客户端筛选后整个库是空的。

const splitIds = (v: string | null) => (v || "").split(/[|,]/).map((x) => x.trim()).filter(Boolean);
  const splitLibScope = (raw: string): [string, number | null] => {
    // l3_剧情 -> ("剧情", 3)
    if (raw.startsWith("l")) {
      const rest = raw.slice(1);
      const idx = rest.indexOf("_");
      if (idx > 0) {
        const num = rest.slice(0, idx), tail = rest.slice(idx + 1);
        if (/^\d+$/.test(num) && tail) return [tail, Number(num)];
      }
    }
    return [raw, null];
  };
  const addFacet = async (rawIds: string[], prefix: string, columns: string[], joiner: "OR" | "AND" = "OR") => {
    const ors: string[] = [];
    const names: string[] = [];
    const libScopes: number[] = [];
    // 先收集，不边循环边改 where/params —— 否则多个带库作用域的值会让
    // library_id 占位符与参数错位（第2个 library_id 拿到类型名 → 结果为空）。
    for (const rawId of rawIds) {
      let decoded = rawId;
      if (rawId.startsWith("fh_")) decoded = facetKeyOf(rawId);
      else if (/^[0-9a-f]{8}-/.test(rawId)) decoded = await facetKeyOfAsync(env, rawId);
      const raw = decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded;
      const [nameRaw, libScope] = splitLibScope(raw.trim());
      const name = nameRaw.trim();
      if (libScope != null && !libScopes.includes(libScope)) libScopes.push(libScope);
      if (!name) continue;
      const per: string[] = [];
      for (const c of columns) per.push(`${c} = ?`, `${c} LIKE ?`, `${c} LIKE ?`, `${c} LIKE ?`);
      ors.push(`(${per.join(" OR ")})`);
      names.push(name);
    }
    // where 里先出现 library_id 占位符，就先 push 这些参数
    for (const lib of libScopes) { where += " AND library_id = ?"; params.push(lib); }
    // 再按 ors 顺序 push 类型参数
    for (const name of names) {
      for (let k = 0; k < columns.length; k++) {
        params.push(name, `${name} / %`, `% / ${name}`, `% / ${name} / %`);
      }
    }
    if (ors.length) where += ` AND (${ors.join(` ${joiner} `)})`;
  };
  const genreIds = [...splitIds(url.searchParams.get("GenreIds")), ...splitIds(url.searchParams.get("Genres"))];
  if (genreIds.length) await addFacet(genreIds, "genre_", ["genres"]);  // OR
  const tagIds = [...splitIds(url.searchParams.get("TagIds")), ...splitIds(url.searchParams.get("Tags"))];
  if (tagIds.length) await addFacet(tagIds, "tag_", ["tags"], "AND");  // rust-em：标签之间是 AND
  const studioIds = [...splitIds(url.searchParams.get("StudioIds")), ...splitIds(url.searchParams.get("Studios"))];
  if (studioIds.length) await addFacet(studioIds, "studio_", ["studios"]);  // OR
  const personIds = splitIds(url.searchParams.get("PersonIds"));
  if (personIds.length) {
    // 演员/导演存在 actors JSON 数组里，必须额外匹配 JSON 格式（rust-em 同款）：
    //   %"name":"檀健次"% / %"name": "檀健次"%
    // 只匹配分隔符边界会漏掉 JSON 存储的人名。
    const ors: string[] = [];
    for (const rawId of personIds) {
      let name = rawId;
      if (rawId.startsWith("person_")) name = decodeURIComponent(rawId.slice(7));
      else if (/^[0-9a-f]{8}-/.test(rawId)) name = await personNameOfAsync(env, rawId);
      name = name.trim();
      if (!name) continue;
      ors.push(
        "directors = ? OR directors LIKE ? OR directors LIKE ? OR directors LIKE ? OR directors LIKE ?" +
        " OR actors LIKE ? OR actors LIKE ? OR actors LIKE ? OR actors LIKE ? OR actors LIKE ?",
      );
      params.push(name, `${name} / %`, `% / ${name}`, `% / ${name} / %`, `%${name}%`,
                  `%"name":"${name}"%`, `%"name": "${name}"%`, `%${name}%`, `%${name}%`, `%${name}%`);
    }
    if (ors.length) where += ` AND (${ors.join(" OR ")})`;
    // 标准 Emby 的演员参演作品页只列 Movie / Series，不列单集和季
    // （单集继承父剧演员，列出来会重复：演员页出现一堆 S01E01…）。
    // 客户端走的是 /Users/{uid}/Items?PersonIds=... 而非 /Persons/{id}/Items，
    // 后者已限制类型，这里必须同样限制（2026-12-17 实测马特·史密斯返回 2 Episode + 1 Series）。
    if (!types.length) where += " AND type IN ('Movie','movies','Series')";
  }
  const years = splitIds(url.searchParams.get("Years"));
  if (years.length) {
    where += ` AND year IN (${years.map(() => "?").join(",")})`;
    params.push(...years);
  }
  const ratings = splitIds(url.searchParams.get("OfficialRatings"));
  if (ratings.length) {
    where += ` AND mpaa IN (${ratings.map(() => "?").join(",")})`;
    params.push(...ratings);
  }
  // Filters=IsPlayed / IsUnplayed / IsFavorite
  const filters = splitIds(url.searchParams.get("Filters"));
  for (const f of filters) {
    const key = f.toLowerCase();
    if (key === "isplayed") where += " AND id IN (SELECT CAST(item_id AS INTEGER) FROM user_data WHERE user_id = " + user.id + " AND play_count > 0)";
    else if (key === "isunplayed") where += " AND id NOT IN (SELECT CAST(item_id AS INTEGER) FROM user_data WHERE user_id = " + user.id + " AND play_count > 0)";
    else if (key === "isfavorite") where += " AND id IN (SELECT CAST(item_id AS INTEGER) FROM user_data WHERE user_id = " + user.id + " AND is_favorite > 0)";
    // IsNotFolder / IsFolder：客户端用 IsNotFolder 拉「可直接播放」的条目，
    // 不过滤的话 Series/Season 会被当成可播放项（Yamby 因此把季显示成 S?E3）
    else if (key === "isnotfolder") where += " AND type NOT IN ('Series','Season','tvshows','seasons')";
    else if (key === "isfolder") where += " AND type IN ('Series','Season','tvshows','seasons')";
  }
  // 搜索：与 Emby 一致——按空格分词，每个词都要命中（AND），可跨字段
  const tokens = search.split(/\s+/).filter(Boolean);
  for (const tk of tokens) {
    // 每个 LIKE 都带 ESCAPE：搜 % / _ 时只当普通字符，不再命中全库
    where += " AND (title LIKE ? ESCAPE '\\' OR COALESCE(num,'') LIKE ? ESCAPE '\\' OR REPLACE(COALESCE(num,''),'-','') LIKE ? ESCAPE '\\'"
      + " OR COALESCE(original_title,'') LIKE ? ESCAPE '\\' OR COALESCE(sort_title,'') LIKE ? ESCAPE '\\'"
      + " OR COALESCE(genres,'') LIKE ? ESCAPE '\\' OR COALESCE(tags,'') LIKE ? ESCAPE '\\')";
    const like = `%${likeEsc(tk)}%`;
    const nodash = `%${likeEsc(tk.replace(/-/g, ""))}%`;
    params.push(like, like, nodash, like, like, like, like);
  }

  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS c FROM items WHERE ${where}`)
    .bind(...params).first<{ c: number }>();
  // SortBy / SortOrder：客户端首页用 SortBy=DateCreated,SortName
  const sortBy = (url.searchParams.get("SortBy") || "").toLowerCase();
  const sortDesc = (url.searchParams.get("SortOrder") || "Ascending").toLowerCase() === "descending";
  const dir = sortDesc ? "DESC" : "ASC";
  const sortFields: string[] = [];
  for (const f of sortBy.split(",").map((x) => x.trim()).filter(Boolean)) {
    switch (f) {
      case "datecreated":
      case "datelastcontentadded": sortFields.push(`COALESCE(mtime,0) ${dir}`); break;
      case "sortname": case "filename": case "name":
        sortFields.push(`COALESCE(NULLIF(sort_title,''),title) ${dir}`); break;
      case "productionyear": sortFields.push(`CAST(COALESCE(year,'0') AS INTEGER) ${dir}`); break;
      case "communityrating": case "criticrating": sortFields.push(`COALESCE(rating,0) ${dir}`); break;
      case "playcount": sortFields.push(`(SELECT COALESCE(play_count,0) FROM user_data ud2 WHERE ud2.item_id=CAST(items.id AS TEXT) AND ud2.user_id=${Number(user.id)}) ${dir}`); break;
      case "dateplayed": sortFields.push(`(SELECT COALESCE(last_played_date,'') FROM user_data ud3 WHERE ud3.item_id=CAST(items.id AS TEXT) AND ud3.user_id=${Number(user.id)}) ${dir}`); break;
      case "runtime": sortFields.push(`runtime ${dir}`); break;
      case "premieredate": sortFields.push(`COALESCE(premiered,'') ${dir}`); break;
      case "random": sortFields.push("RANDOM()"); break;
      default: break;
    }
  }
  if (!sortFields.length) {
    // 客户端不传 SortBy 时的默认顺序：
    // 季下的集要按集号升序（之前是 id DESC，结果 33、32 倒着排）
    if (parentType === "Season") sortFields.push("episode_number ASC", "id ASC");
    else if (parentType === "Series") sortFields.push("season_number ASC", "id ASC");
    else if (search) {
      // 搜索无显式排序时按相关性（与 Emby 一致）：
      // 番号完全匹配 > 标题前缀 > 标题包含 > 其他，再按标题
      sortFields.push(
        `CASE WHEN REPLACE(UPPER(COALESCE(num,'')),'-','') = UPPER(?) THEN 0`
        + ` WHEN UPPER(title) LIKE UPPER(?) THEN 1`
        + ` WHEN UPPER(title) LIKE UPPER(?) THEN 2 ELSE 3 END`,
        "title ASC",
      );
      params.push(search.replace(/-/g, ""), `${search}%`, `%${search}%`);
    }
    else sortFields.push("id DESC");
  }
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE ${where} ORDER BY ${sortFields.join(", ")}, id DESC LIMIT ? OFFSET ?`,
  ).bind(...params, limit, start).all<ItemRow>();
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), user.id);
  const opts = { streams: wantsMediaStreams(url) };
  const items = rows.results.map((r) => itemDto(r, udMap.get(String(r.id)), opts));
  await fillSeriesCounts(env, items, user.id);   // 必须传 userId：默认 1 会把别人的观看进度当成自己的
  return json({ Items: items, TotalRecordCount: totalRow?.c ?? 0 });
}

/** 给列表里的 Series/Season 补季数/集数（客户端显示"X 季 Y 集"） */
export async function fillSeriesCounts(env: Env, items: Record<string, unknown>[], userId = 1): Promise<void> {
  const seriesIds = items.filter((i) => i.Type === "Series").map((i) => Number(i.Id)).filter((n) => Number.isFinite(n));
  const seasonIds = items.filter((i) => i.Type === "Season").map((i) => Number(i.Id)).filter((n) => Number.isFinite(n));
  if (seriesIds.length) {
    const ph = seriesIds.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      `SELECT series_id AS sid,
              SUM(CASE WHEN type='Season' THEN 1 ELSE 0 END) AS seasons,
              SUM(CASE WHEN type='Episode' THEN 1 ELSE 0 END) AS eps
         FROM items WHERE series_id IN (${ph}) GROUP BY series_id`,
    ).bind(...seriesIds).all<{ sid: number; seasons: number; eps: number }>();
    const map = new Map(rows.results.map((r) => [Number(r.sid), r]));
    // 未播集数（客户端"还剩 N 集"角标）
    const unplayed = await env.DB.prepare(
      `SELECT e.series_id AS sid, COUNT(*) AS n FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
        WHERE e.type='Episode' AND e.series_id IN (${ph}) AND IFNULL(ud.play_count,0)=0
        GROUP BY e.series_id`,
    ).bind(userId, ...seriesIds).all<{ sid: number; n: number }>();
    const unMap = new Map(unplayed.results.map((r) => [Number(r.sid), Number(r.n)]));
    for (const it of items) {
      if (it.Type !== "Series") continue;
      const r = map.get(Number(it.Id));
      it.SeasonCount = Number(r?.seasons ?? 0);
      it.ChildCount = Number(r?.seasons ?? 0);
      it.RecursiveItemCount = Number(r?.eps ?? 0);
      const un = unMap.get(Number(it.Id)) ?? 0;
      it.UnplayedItemCount = un;
      // 标准 Emby 把 UnplayedItemCount / Played 放在 UserData 里，客户端据此显示角标和"继续观看"
      const uds = (it.UserData || {}) as Record<string, unknown>;
      uds.UnplayedItemCount = un;
      // 有子集才从子集推导；空剧（无季无集）时 un=0 会误判为已看且点不掉
      if ((Number(r?.seasons) || 0) > 0 || (Number(r?.eps) || 0) > 0) uds.Played = un === 0;
      it.UserData = uds;
    }
  }
  if (seasonIds.length) {
    const ph = seasonIds.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      `SELECT parent_id AS pid, COUNT(*) AS eps FROM items WHERE type='Episode' AND parent_id IN (${ph}) GROUP BY parent_id`,
    ).bind(...seasonIds).all<{ pid: number; eps: number }>();
    const map = new Map(rows.results.map((r) => [Number(r.pid), Number(r.eps)]));
    const unplayedS = await env.DB.prepare(
      `SELECT e.parent_id AS pid, COUNT(*) AS n FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
        WHERE e.type='Episode' AND e.parent_id IN (${ph}) AND IFNULL(ud.play_count,0)=0
        GROUP BY e.parent_id`,
    ).bind(userId, ...seasonIds).all<{ pid: number; n: number }>();
    const unS = new Map(unplayedS.results.map((r) => [Number(r.pid), Number(r.n)]));
    for (const it of items) {
      if (it.Type !== "Season") continue;
      it.ChildCount = map.get(Number(it.Id)) ?? 0;
      it.RecursiveItemCount = it.ChildCount;
      const un = unS.get(Number(it.Id)) ?? 0;
      it.UnplayedItemCount = un;
      const uds = (it.UserData || {}) as Record<string, unknown>;
      uds.UnplayedItemCount = un;
      // 同 Series：空季（无集）不能因 un=0 判已看
      if ((Number(it.ChildCount) || 0) > 0) uds.Played = un === 0;
      it.UserData = uds;
    }
  }
}

/** 最近添加：按 ParentId 限定媒体库，只返回顶层条目（电影/剧集），与 rust-em 一致 */
export async function embyLatest(env: Env, url: URL, user?: UserRow): Promise<Response> {
  const limit = Math.min(50, Math.max(1, intParam(url, "Limit", intParam(url, "limit", 16))));
  const parent = url.searchParams.get("ParentId") || "";
  const includeTypes = (url.searchParams.get("IncludeItemTypes") || "").toLowerCase();
  const hasInclude = Boolean(includeTypes);
  const userId = user?.id ?? 1;

  let where = "1=1";
  const params: unknown[] = [];

  // 权限：普通用户只看授权库
  if (user) {
    const libs = await allowedLibs(env, user.id, user.is_admin);
    const f = libFilterClause(libs);
    where += f.clause;
    params.push(...f.params);
  }

  if (parent.startsWith("lib_")) {
    const libId = Number(parent.slice(4));
    where += " AND library_id = ?";
    params.push(libId);
    if (!hasInclude) {
      const lib = await env.DB.prepare("SELECT type FROM libraries WHERE id = ?1").bind(libId)
        .first<{ type: string }>();
      // 剧集库默认给 Series；要最近单集客户端会显式传 IncludeItemTypes=Episode
      where += lib?.type === "tvshows" ? " AND type = 'Series'" : " AND type = 'Movie'";
    }
  } else if (parent) {
    const pid = Number(parent);
    if (Number.isFinite(pid)) {
      const p = await env.DB.prepare("SELECT type FROM items WHERE id = ?1").bind(pid)
        .first<{ type: string }>();
      if (p?.type === "Series" || p?.type === "tvshows") { where += " AND series_id = ?"; params.push(pid); }
      else if (p?.type) { where += " AND parent_id = ?"; params.push(pid); }
      else where += " AND 1=0";
    }
  }

  if (hasInclude) {
    const conds: string[] = [];
    if (includeTypes.includes("movie")) conds.push("type IN ('Movie','movies')");
    if (includeTypes.includes("series") || includeTypes.includes("tvshows")) conds.push("type = 'Series'");
    if (includeTypes.includes("season")) conds.push("type = 'Season'");
    if (includeTypes.includes("episode")) conds.push("type = 'Episode'");
    if (conds.length) where += ` AND (${conds.join(" OR ")})`;
  } else if (!parent) {
    // rust-em：首页只排除 Season，Episode 可以出现在"最近更新"里
    where += " AND type != 'Season'";
  }

  // rust-em：按 mtime 倒序（最近添加），不是 id
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE ${where} ORDER BY COALESCE(mtime,0) DESC, id DESC LIMIT ?`,
  ).bind(...params, limit).all<ItemRow>();
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  const opts = { streams: wantsMediaStreams(url) };
  const items = rows.results.map((r) => itemDto(r, udMap.get(String(r.id)), opts));
  await fillSeriesCounts(env, items, userId);
  // 标准 OpenAPI：/Items/Latest 返回裸数组(array)。/Users/{id}/Items/Latest 是 Emby 老路径，
  // Hills 等客户端同样期待裸数组（之前错误包成 QueryResult 导致首页各库最近添加全空）。
  return json(items);
}

/** /Items/{id}/ExternalUrls：部分客户端刮削时单独请求 */
export async function embyExternalUrls(env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT type, tmdb_id, imdb_id, title, season_number, episode_number FROM items WHERE id = ?1",
  ).bind(Number(id)).first<{ type: string; tmdb_id: string | null; imdb_id: string | null; title: string; season_number: number | null; episode_number: number | null }>();
  if (!row) return json({ Items: [], TotalRecordCount: 0 });
  return json({
    Items: externalUrls(
      itemType(row.type), String(row.tmdb_id || ""), String(row.imdb_id || ""), row.title,
      {}, row.season_number, row.episode_number,
    ),
  });
}

/** /Items/{id}/RemoteImages：刮削客户端请求远程图片 */


/**
 * 预告片代理：/Trailer/{id}/stream —— 仅预告片走 CF 代理流量（用户要求，正片仍 302 直连）。
 * trailer 可能是外部直链，也可能是我们自己的 /115/url/video?...（需内部解析出不自取的 CDN 地址）。
 */

export async function embyItemDetail(env: Env, id: string, token: string, origin: string, userId = 1, isAdmin = false, clientUa = ""): Promise<Response> {
  // 与 rust-em 一致：/Items/{person_xxx} 和 /Users/{uid}/Items/{person_xxx}
  // 也要能返回演员详情（客户端点演员会走这个路由，而不是 /Persons/...）
  let decodedId = id;
  try { decodedId = decodeURIComponent(id); } catch { /* 保留原值 */ }
  // 预告片条目（30702-trailer）：兜底在这里处理，
  // 否则 Number("30702-trailer") = NaN 绑进 D1 会抛异常，客户端拿到 1101/500
  if (/-trailer$/i.test(decodedId)) return embyTrailerItem(env, decodedId, origin);
  if (decodedId.startsWith("person_")) {
    return embyPerson(env, decodedId, userId);
  }
  // 直播频道数字 id（900000+，标准 Emby 用数字）：详情走 /Users/{uid}/Items/{id}
  if (/^900\d{3}$/.test(decodedId)) {
    const { loadLiveChannels } = await import("../api/web/livetv");
    const { channelByPublicId, channelDetailDto } = await import("./livetv");
    const channels = await loadLiveChannels(env);
    const found = channelByPublicId(channels, decodedId);
    if (found) {
      const fav = await env.DB.prepare("SELECT 1 AS x FROM user_data WHERE user_id=?1 AND item_id=?2 AND is_favorite=1").bind(userId, decodedId).first<{ x: number }>().catch(() => null);
      return json(channelDetailDto(found.ch, found.index, !!fav));
    }
  }
  // 标准 UUID id：查 name_ids 判断虚拟条目类型，分流到 person/boxset/facet 处理。
  if (/^[0-9a-f]{8}-/.test(decodedId)) {
    const meta = await env.DB.prepare("SELECT kind FROM name_ids WHERE id = ?1").bind(decodedId).first<{ kind: string }>();
    if (meta?.kind === "person") return embyPerson(env, decodedId, userId);
    if (meta?.kind === "boxset") {
      return embyBoxSetDetail(env, decodedId, { id: userId, is_admin: isAdmin ? 1 : 0 } as UserRow);
    }
  }
  // 媒体库本身也是「条目」：客户端点库走 /Users/{uid}/Items/lib_4，
  // 之前这里不认 lib_ 前缀 -> 404 -> 客户端进库全报错
  if (decodedId.startsWith("lib_")) {
    const libId = Number(decodedId.slice(4));
    const lib = await env.DB.prepare("SELECT * FROM libraries WHERE id = ?1").bind(libId).first<LibraryRow>();
    if (!lib) return json({ error: "not found" }, 404);
    const libs = await allowedLibs(env, userId, isAdmin);
    if (libs !== null && !libs.includes(libId)) return json({ error: "not found" }, 404);
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS c FROM items WHERE library_id = ?1")
      .bind(libId).first<{ c: number }>();
    const cvRow = await env.DB.prepare("SELECT mtime FROM covers WHERE key=?1").bind(`lib_${libId}`).first<{ mtime: number }>().catch(() => null);
    return json(viewDto(lib, Number(cnt?.c || 0), Boolean(cvRow), Number(cvRow?.mtime) || 0));
  }
  // 类型/标签是虚拟条目（不在 items 表），客户端点进类型详情会请求
  // /Users/{uid}/Items/{genre_l29_4K} 拿详情。之前查 items 表不到 → 404 →
  // CapyPlayer 点进类型后封面/内容全空。这里按 filterFacet 的结构返回虚拟 DTO（带封面）。
  const facetDecoded = decodedId.startsWith("fh_") ? facetKeyOf(decodedId)
    : /^[0-9a-f]{8}-/.test(decodedId) ? await facetKeyOfAsync(env, decodedId) : decodedId;
  if (/^(genre|tag)_/.test(facetDecoded)) {
    const isTag = facetDecoded.startsWith("tag_");
    const raw = facetDecoded.slice(isTag ? 4 : 6);
    // 去掉库作用域前缀 l29_
    const scopeM = raw.match(/^l(\d+)_(.*)$/);
    const libId = scopeM ? Number(scopeM[1]) : 0;
    const name = scopeM ? scopeM[2] : raw;
    const column = isTag ? "tags" : "genres";
    let sql = `SELECT COUNT(*) AS n FROM items WHERE ${column} IS NOT NULL AND ${column} != ''`;
    const sp: number[] = [];
    if (libId) { sql += " AND library_id = ?"; sp.push(libId); }
    const cnt = await env.DB.prepare(sql).bind(...sp).first<{ n: number }>();
    // 精确匹配该 name（字段是 " / " 分隔）
    let exact = 0;
    try {
      const all = await env.DB.prepare(`SELECT ${column} AS v FROM items WHERE ${column} IS NOT NULL AND ${column} != ''${libId ? ' AND library_id = ?' : ''}`)
        .bind(...sp).all<{ v: string }>();
      for (const r of all.results) for (const part of String(r.v || '').split(' / ')) {
        if (part.trim() === name) exact++;
      }
    } catch { /* 计数失败不影响出详情 */ }
    const coverMap = await loadCoverMap(env);
    const hasCover = coverMap.has(facetDecoded);
    const ptag = hasCover ? coverTag(facetDecoded, coverMap.get(facetDecoded) || 0) : null;
    return json({
      ...BASE_ITEM_NULLS,
      Name: name, Id: decodedId, ServerId: SERVER_ID,
      Type: isTag ? "Tag" : "Genre", IsFolder: true, MediaType: "Video",
      Path: `genre:${name}`, SortName: name, ForcedSortName: name,
      DateCreated: "2020-01-01T00:00:00.0000000Z",
      Etag: `genre-${decodedId}-${exact}`,
      ChildCount: exact, RecursiveItemCount: exact,
      ImageTags: ptag ? { Primary: ptag } : {}, PrimaryImageTag: ptag,
      BackdropImageTags: [], ImageBlurHashes: {}, LocationType: "FileSystem",
      PrimaryImageAspectRatio: 1,
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, PlayedPercentage: 0, UnplayedItemCount: exact, Key: decodedId, ItemId: decodedId },
    });
  }
  // 详情页原来串行查 4~5 次 D1（条目、user_data、子项计数、未看数、父剧继承字段）。
  // D1 单次往返约 200ms，这里合成一条 JOIN/子查询，一次拿齐。
  type DetailRow = ItemRow & {
    _ud_play_count?: number | null; _ud_is_favorite?: number | null;
    _ud_playback_position_ticks?: number | null; _ud_last_played_date?: string | null;
    _season_count?: number; _episode_count?: number; _episode_unplayed?: number;
    _parent_episode_count?: number; _parent_episode_unplayed?: number;
    _series_fanart?: string | null; _series_logo_path?: string | null; _series_poster?: string | null;
    _series_thumb_path?: string | null; _series_genres?: string | null; _series_studios?: string | null;
    _series_mpaa?: string | null; _series_tmdb_id?: string | null;
  };
  const row = await env.DB.prepare(
    `SELECT i.*,
       ud.play_count AS _ud_play_count, ud.is_favorite AS _ud_is_favorite,
       ud.playback_position_ticks AS _ud_playback_position_ticks, ud.last_played_date AS _ud_last_played_date,
       (SELECT COUNT(*) FROM items c WHERE c.series_id = i.id AND c.type='Season') AS _season_count,
       (SELECT COUNT(*) FROM items c WHERE c.series_id = i.id AND c.type='Episode') AS _episode_count,
       (SELECT COUNT(*) FROM items e
          LEFT JOIN user_data eu ON eu.item_id = CAST(e.id AS TEXT) AND eu.user_id = ?2
         WHERE e.type='Episode' AND e.series_id = i.id AND IFNULL(eu.play_count, 0) = 0) AS _episode_unplayed,
       (SELECT COUNT(*) FROM items c WHERE c.parent_id = i.id AND c.type='Episode') AS _parent_episode_count,
       (SELECT COUNT(*) FROM items e
          LEFT JOIN user_data eu ON eu.item_id = CAST(e.id AS TEXT) AND eu.user_id = ?2
         WHERE e.type='Episode' AND e.parent_id = i.id AND IFNULL(eu.play_count, 0) = 0) AS _parent_episode_unplayed,
       s.fanart AS _series_fanart, s.logo_path AS _series_logo_path, s.poster AS _series_poster,
       s.thumb_path AS _series_thumb_path, s.genres AS _series_genres, s.studios AS _series_studios,
       s.mpaa AS _series_mpaa, s.tmdb_id AS _series_tmdb_id
     FROM items i
     LEFT JOIN user_data ud ON ud.item_id = CAST(i.id AS TEXT) AND ud.user_id = ?2
     LEFT JOIN items s ON s.id = i.series_id
     WHERE i.id = ?1`,
  ).bind(Number(id), userId).first<DetailRow>();
  if (!row) return json({ error: "not found" }, 404);
  const libs = await allowedLibs(env, userId, isAdmin);
  if (libs !== null && !libs.includes(Number(row.library_id))) {
    return json({ error: "not found" }, 404);
  }
  const ud = (row._ud_play_count == null && row._ud_is_favorite == null
    && row._ud_playback_position_ticks == null && row._ud_last_played_date == null)
    ? undefined
    : {
      playCount: Number(row._ud_play_count) || 0,
      isFavorite: Number(row._ud_is_favorite) || 0,
      positionTicks: Number(row._ud_playback_position_ticks) || 0,
      lastPlayed: (() => {
        const ts = row._ud_last_played_date ? Number(row._ud_last_played_date) : 0;
        return Number.isFinite(ts) && ts > 0 ? ts : null;
      })(),
    };
  // 详情接口默认带上条目级流信息（客户端详情页要显示编码/HDR；
  // 列表接口仍按 Fields=MediaStreams 控制，避免列表变大）
  const dto = itemDto(row, ud, { streams: true });
  const t = itemType(row.type);
  // Series/Season 补上子项统计，客户端用来显示季数/集数
  if (t === "Series") {
    const seasons = Number(row._season_count) || 0;
    const eps = Number(row._episode_count) || 0;
    dto.SeasonCount = seasons;
    dto.ChildCount = seasons;
    dto.RecursiveItemCount = eps;
    // 详情页也要给 UserData.UnplayedItemCount（标准 Emby 位置，客户端据此显示角标/继续观看）
    const u = (dto.UserData || {}) as Record<string, unknown>;
    const unplayedCount = Number(row._episode_unplayed) || 0;
    u.UnplayedItemCount = unplayedCount;
    // 只有「确实有子集」时才从子集推导 Played；无子集（空剧/断链/未刮到集）时
    // unplayed=0 会让 Played 恒为 true，且客户端「标记未观看」级联到 0 个子集无效 →
    // 表现为「莫名已观看、点都点不掉」。这种情况保留 itemDto 基于自身 play_count 的判定。
    if (seasons > 0 || eps > 0) u.Played = unplayedCount === 0;
    dto.UserData = u;
    dto.UnplayedItemCount = unplayedCount;
  } else if (t === "Season") {
    const eps = Number(row._parent_episode_count) || 0;
    dto.ChildCount = eps;
    dto.RecursiveItemCount = eps;
    const u = (dto.UserData || {}) as Record<string, unknown>;
    const unplayedCount = Number(row._parent_episode_unplayed) || 0;
    u.UnplayedItemCount = unplayedCount;
    // 同 Series：空季（无集）时不能因 unplayed=0 就判已看，否则「点不掉」。
    if (eps > 0) u.Played = unplayedCount === 0;
    dto.UserData = u;
    dto.UnplayedItemCount = unplayedCount;
  }
  // 季/集没有自己的背景时继承所属剧集的 fanart。
  // 标准 Emby 里子项靠 ParentBackdropItemId + ParentBackdropImageTags 让客户端去取剧集背景，
  // 只塞自己的 BackdropImageTags 有些客户端（官方 App / Infuse）不认。
  if (t === "Season" || t === "Episode") {
    const sid = Number(row.series_id) || 0;
    if (sid) {
      // 父剧字段已在上面那条主查询的 LEFT JOIN 里取回，不再单独查一次
      const se = row._series_fanart == null && row._series_logo_path == null && row._series_poster == null
        && row._series_thumb_path == null && row._series_genres == null && row._series_studios == null
        && row._series_mpaa == null && row._series_tmdb_id == null
        ? null
        : {
          fanart: row._series_fanart ?? null,
          logo_path: row._series_logo_path ?? null,
          poster: row._series_poster ?? null,
          thumb_path: row._series_thumb_path ?? null,
          genres: row._series_genres ?? null,
          studios: row._series_studios ?? null,
          mpaa: row._series_mpaa ?? null,
          tmdb_id: row._series_tmdb_id ?? null,
        };
      // 背景：标准 Emby 对 Season 与 Episode 都继承父剧背景（ParentBackdropImageTags）。
      // 之前只给 Season 是误判，真正根因是 PIAR 写死 0.667（已修）。
      const seriesBackdrop = se?.fanart ? [`backdrop_${sid}_${shortHash(se.fanart)}`] : [];
      if (t === "Season" || t === "Episode") {
        dto.ParentBackdropItemId = String(sid);
        dto.ParentBackdropImageTags = seriesBackdrop;
        const own = (dto.BackdropImageTags as string[]) || [];
        if (!own.length && seriesBackdrop.length) {
          dto.BackdropImageTags = [`backdrop_${row.id}_inherit`];
        }
      }
      // 海报（标准 Emby：子项用 SeriesPrimaryImageTag 显示剧集海报）
      if (se?.poster) {
        const stag = `tag_${sid}_${shortHash(se.poster)}`;
        dto.SeriesPrimaryImageTag = stag;
        dto.ParentPrimaryImageItemId = String(sid);
        dto.ParentPrimaryImageTag = stag;
      }
      // 缩略图继承（标准 Emby：子项靠 ParentThumbItemId + ParentThumbImageTag 取剧集缩略图，
      // 缺这两个字段时部分客户端（官方 App / Infuse）集列表显示空白）
      if (se?.thumb_path) {
        const ttag = `thumb_${sid}`;
        dto.SeriesThumbImageTag = ttag;
        dto.ParentThumbItemId = String(sid);
        dto.ParentThumbImageTag = ttag;
      }
      // logo（标准 Emby：子项靠 ParentLogoItemId / ParentLogoImageTag 显示剧集 logo）
      if (se?.logo_path) {
        const ltag = `logo_${sid}`;
        dto.ParentLogoItemId = String(sid);
        dto.ParentLogoImageTag = ltag;
        // 子项（季/集）自己没有 logo 时继承父剧 logo 到 ImageTags.Logo。
        // 部分客户端（Themby）竖版集卡片只读 ImageTags.Logo，没有就 fallback 到
        // SeriesPrimaryImageTag（父剧海报=fanart）。实测恢复此继承后集卡片显示正常。
        const tags = (dto.ImageTags || {}) as Record<string, string>;
        if (!tags.Logo) {
          tags.Logo = t === "Season" ? `logo_${row.id}_inherit` : ltag;
          dto.ImageTags = tags;
        }
      }
      // 类型 / 分级 / 片厂：单集自己没抓到时继承剧集
      const dtoGenres = (dto.Genres as string[]) || [];
      if (!dtoGenres.length && se?.genres) {
        const g = String(se.genres).split(" / ").map((x) => x.trim()).filter(Boolean);
        if (g.length) { dto.Genres = g; dto.GenreItems = g.map((n) => ({ Name: n, Id: facetIdOf(`genre_${n}`) })); }
      }
      if (!dto.OfficialRating && se?.mpaa) dto.OfficialRating = se.mpaa;
      // 剧集工作室（标准 Emby 在子项上用 SeriesStudio 显示）
      if (se?.studios) {
        const st = String(se.studios).split(" / ").map((x) => x.trim()).filter(Boolean);
        if (st.length && !dto.SeriesStudio) dto.SeriesStudio = st[0];
      }
      // 单集的 TMDB 链接要指向剧集的 season/episode，不能落到 /movie/<id>
      if (t === "Episode" && se?.tmdb_id) {
        const urls = ((dto.ExternalUrls as Record<string, string>[]) || []).filter((u) => u.Name !== "TheMovieDb");
        const sn = Number(row.season_number) || 1;
        const en = Number(row.episode_number) || 0;
        urls.unshift({
          Name: "TheMovieDb",
          Url: en
            ? `https://www.themoviedb.org/tv/${se.tmdb_id}/season/${sn}/episode/${en}`
            : `https://www.themoviedb.org/tv/${se.tmdb_id}/season/${sn}`,
        });
        dto.ExternalUrls = urls;
      }
      const dtoStudios = (dto.Studios as unknown[]) || [];
      if (!dtoStudios.length && se?.studios) {
        try {
          const st = JSON.parse(String(se.studios));
          // 库里可能存字符串数组，严格 Gson 的 List<NameGuidPair> 会抛
          // "Expected BEGIN_OBJECT but was STRING"，统一转成 {Name,Id}
          const pairs = Array.isArray(st) ? st.map((v: unknown) => {
            if (v && typeof v === "object") {
              const o = v as Record<string, unknown>;
              return { Name: String(o.Name || ""), Id: String(o.Id || `studio_${o.Name || ""}`) };
            }
            const name = String(v || "");
            return { Name: name, Id: `studio_${name}` };
          }).filter((x: { Name: string }) => x.Name) : [];
          if (pairs.length) { dto.Studios = pairs; dto.Studio = pairs[0].Name; }
        } catch { /* ignore */ }
      }
    }
  }
  // 详情也带完整 MediaSources：Hills 等客户端直接从详情取 DirectStreamUrl，不走 PlaybackInfo。
  // 分段视频必须展开成全部 N 个源，否则详情 1 个 / PlaybackInfo N 个，客户端会识别错。
  if (t === "Movie" || t === "Episode") {
    const sess = crypto.randomUUID();
    const pc = itemPartCount(row);
    dto.MediaSources = await Promise.all(
      Array.from({ length: pc }, (_, i) => fullMediaSource(row, env, clientUa, token, origin, sess, i)),
    );
    dto.MediaSourceCount = pc;
    dto.Container = containerFromUrl(row.strm_url);
  } else {
    // Series/Season 不可播放：不写这两个键（Emby 也不写）。
    // 带空数组会让严格客户端误判成单集。
    delete dto.MediaSources;
    delete dto.MediaSourceCount;
  }
  // 统一收尾：确保每条流都有 IsForced/IsExternal 等必需字段
  return json(finalizeDtoStreams(dto));
}


export async function embySeasons(env: Env, seriesId: string, userId = 1, isAdmin = true): Promise<Response> {
  if (!await itemAccessible(env, userId, isAdmin, seriesId)) return json({ Items: [], TotalRecordCount: 0 });
  const sid = Number(seriesId);
  const rows = await env.DB.prepare("SELECT * FROM items WHERE type = 'Season' AND parent_id = ?1 ORDER BY season_number")
    .bind(sid).all<ItemRow>();
  // 每季真实集数（客户端显示"共 N 集"）
  const counts = await env.DB.prepare(
    "SELECT parent_id, COUNT(*) AS n FROM items WHERE type = 'Episode' AND series_id = ?1 GROUP BY parent_id",
  ).bind(sid).all<{ parent_id: number; n: number }>();
  const countMap = new Map(counts.results.map((r) => [Number(r.parent_id), Number(r.n)]));
  // 剧集级信息（SeriesName 让客户端在季列表里也知道属于哪部剧）
  const seriesRow = await env.DB.prepare("SELECT title, series FROM items WHERE id = ?1").bind(sid)
    .first<{ title: string; series: string | null }>();
  const seriesName = seriesRow?.title || "";
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  // 每季未看集数（客户端季卡片角标读 UserData.UnplayedItemCount）
  const unplayed = await env.DB.prepare(
    `SELECT e.parent_id AS pid, COUNT(*) AS n FROM items e
       LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?2
      WHERE e.type = 'Episode' AND e.series_id = ?1 AND IFNULL(ud.play_count, 0) = 0
      GROUP BY e.parent_id`,
  ).bind(sid, userId).all<{ pid: number; n: number }>();
  const unMap = new Map(unplayed.results.map((r) => [Number(r.pid), Number(r.n)]));
  const items = rows.results.map((row) => {
    const dto = itemDto(row, udMap.get(String(row.id)));
    const n = countMap.get(row.id) ?? 0;
    const un = unMap.get(Number(row.id)) ?? 0;
    dto.ChildCount = n;
    dto.RecursiveItemCount = n;
    dto.UnplayedItemCount = un;
    const uds = (dto.UserData || {}) as Record<string, unknown>;
    uds.UnplayedItemCount = un;
    uds.Played = un === 0;
    dto.UserData = uds;
    dto.SeriesName = seriesName;
    dto.SeriesId = String(sid);
    return dto;
  });
  return json({ Items: items, TotalRecordCount: items.length });
}


export async function embyEpisodes(env: Env, seriesId: string, url: URL, userId = 1, isAdmin = true): Promise<Response> {
  // 路径里的 id 既可能是剧集(Series) id，也可能是季(Season) id：
  // 标准 Emby 客户端用 /Shows/{SeriesId}/Episodes?SeasonId={SeasonId}；
  // 但部分客户端（emby-player 桌面版）用 /Shows/{SeasonId}/Episodes（路径直接给季 id）。
  // 不识别就会 series_id=<季id> 查不到 → 0 集。
  const seasonParam = url.searchParams.get("SeasonId") || "";
  let pathId = seriesId;
  let explicitSeason = seasonParam;
  if (!explicitSeason && /^-\d+$/.test(String(seriesId))) {
    const r = await env.DB.prepare("SELECT type FROM items WHERE id = ?1").bind(Number(seriesId)).first<{ type: string }>();
    if (r?.type === "Season") {
      explicitSeason = String(seriesId);
      pathId = "";
    }
  }
  if (!await itemAccessible(env, userId, isAdmin, pathId || explicitSeason)) return json({ Items: [], TotalRecordCount: 0 });
  const seasonId = explicitSeason;
  const sid = Number(pathId);
  const bySeason = () => env.DB.prepare(
    "SELECT * FROM items WHERE type = 'Episode' AND parent_id = ?1 ORDER BY episode_number",
  ).bind(Number(seasonId)).all<ItemRow>();
  const bySeries = () => env.DB.prepare(
    "SELECT * FROM items WHERE type = 'Episode' AND series_id = ?1 ORDER BY season_number, episode_number",
  ).bind(sid).all<ItemRow>();
  let rows = await (seasonId ? bySeason() : bySeries());
  // LUX-915：季 id 失效（库重扫后客户端还留着旧选择器）时退回整剧，不要把页面清空
  if (seasonId && rows.results.length === 0 && sid) rows = await bySeries();
  // 季 id 直传场景没有 sid：seriesName/SeriesId 从查到的集里取
  const firstSeriesId = Number(rows.results[0]?.series_id) || sid;
  const seriesRow = await env.DB.prepare("SELECT title FROM items WHERE id = ?1").bind(firstSeriesId).first<{ title: string }>();
  const seriesName = seriesRow?.title || "";
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  const opts = { streams: wantsMediaStreams(url) };
  const all = rows.results.map((row) => {
    const dto = itemDto(row, udMap.get(String(row.id)), opts);
    dto.SeriesName = seriesName;
    dto.SeriesId = String(row.series_id || firstSeriesId);
    dto.SeasonId = String(row.parent_id || seasonId);
    return dto;
  });
  // 尊重 StartIndex / Limit（客户端会分页拉取），TotalRecordCount 仍给全量
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const limit = Math.min(500, Math.max(1, intParam(url, "Limit", all.length || 1)));
  return json({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
}


/** 从 items 的某个分隔字段去重生成 Emby 筛选维度（Genre/Tag/Studio/OfficialRating） */
export async function filterFacet(env: Env, column: string, kind: string, url: URL, user?: UserRow): Promise<Response> {
  const parent = url.searchParams.get("ParentId") || "";
  // 直播TV view：标签=频道分组(央视/卫视/地方…)，类型=空。不要串到普通媒体库的 tags/genres。
  const { LIVETV_VIEW_ID } = await import("./livetv");
  if (parent === "live" || parent === "livetv" || parent === LIVETV_VIEW_ID || parent === "630") {
    // 非标准扩展：把 M3U/TXT 分组(央视/卫视/地方…)作为标签/类型返回，供客户端分组筛选。
    // 标准Emby 4.8 不暴露分组；严格标准客户端会忽略，Hills 等用来分组。
    if (kind === "tag" || kind === "genre") {
      // 分组作为标签/类型返回：CapyPlayer「类型」读 /Genres，Hills「标签」读 /Tags，都要拿到分组。
      const { loadLiveChannels } = await import("../api/web/livetv");
      const { groupTagId } = await import("./livetv");
      const channels = await loadLiveChannels(env);
      const groups = [...new Set(channels.map((c) => c.group).filter((g) => g && g !== '未分类'))].sort();
      return json({ Items: groups.map((g) => ({ Name: g, Id: groupTagId(g) })), TotalRecordCount: groups.length });
    }
    return json({ Items: [], TotalRecordCount: 0 });
  }
  let sql = `SELECT ${column} AS v FROM items WHERE ${column} IS NOT NULL AND ${column} != ''`;
  const args: unknown[] = [];
  if (parent.startsWith("lib_")) {
    const libId = Number(parent.slice(4));
    if (Number.isFinite(libId)) { sql += " AND library_id = ?"; args.push(libId); }
  }
  // 标准 Emby：/Genres 按 userId 过滤可见媒体库（普通用户不能枚举无权库的维度）
  if (user && !user.is_admin) {
    const libs = await allowedLibs(env, user.id, false);
    if (libs && libs.length) { sql += ` AND library_id IN (${libs.map(() => "?").join(",")})`; args.push(...libs); }
    else sql += " AND 1=0";
  }
  const types = (url.searchParams.get("IncludeItemTypes") || "").toLowerCase();
  const conds: string[] = [];
  if (types.includes("movie")) conds.push("type IN ('Movie','movies')");
  if (types.includes("series")) conds.push("type IN ('Series','tvshows')");
  if (types.includes("episode")) conds.push("type = 'Episode'");
  if (conds.length) sql += ` AND (${conds.join(" OR ")})`;
  const rows = await env.DB.prepare(sql).bind(...args).all<{ v: string }>();
  const set = new Set<string>();
  const countByName = new Map<string, number>();
  for (const r of rows.results) for (const part of (r.v || "").split(" / ")) {
    const t = part.trim(); if (t) { set.add(t); countByName.set(t, (countByName.get(t) || 0) + 1); }
  }
  const search = (url.searchParams.get("SearchTerm") || url.searchParams.get("NameStartsWith") || "").trim().toLowerCase();
  let names = [...set].sort();
  if (search) names = names.filter((n) => n.toLowerCase().includes(search));
  const totalBefore = names.length;
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const limitParam = intParam(url, "Limit", 0);
  names = names.slice(start, limitParam > 0 ? start + limitParam : undefined);
  const libScope = parent.startsWith("lib_") ? parent.slice(4) : "";
  // 类型/标签封面：查 covers 表（独立 workflow 离线生成的 covers/<id>.jpg）
  const coverMap = await loadCoverMap(env);
  const typeName = kind.charAt(0).toUpperCase() + kind.slice(1);
  const items = names.map((name) => {
    // Year/OfficialRating 的 Id 就是值本身；Genre/Tag/Studio 需要前缀，且带库作用域
    const scoped = kind === "year" || kind === "officialrating" ? name
      : libScope ? `l${libScope}_${name}` : name;
    const rawKey = kind === "year" || kind === "officialrating" ? name : `${kind}_${scoped}`;
    const id = (kind === "genre" || kind === "tag") ? facetIdOf(rawKey) : rawKey;
    const hasCover = coverMap.has(rawKey);
    const ptag = hasCover ? coverTag(rawKey, coverMap.get(rawKey) || 0) : "";
    return {
      Name: name, Id: id, ServerId: SERVER_ID,
      Type: kind === "tag" ? "Tag" : typeName, IsFolder: false, MediaType: "Video",
      // 客户端右上角数目角标（合集/库都有，类型/标签也要给）
      ChildCount: countByName.get(name) || 0,
      RecursiveItemCount: countByName.get(name) || 0,
      // 类型/标签封面为方形 800×800（3×2 海报拼接）；其余 facet 仍按竖版
      PrimaryImageAspectRatio: (kind === "genre" || kind === "tag") ? 1 : 0.6666666666666666,
      ImageTags: ptag ? { Primary: ptag } : {}, BackdropImageTags: [],
      ImageBlurHashes: {}, LocationType: "FileSystem",
      // 标准 Emby：facet 卡片角标读 UserData.UnplayedItemCount（见 cardBuilder.js：
      // if (userData.UnplayedItemCount) 显示数字角标；Played=true 才显示 ☑️）。
      // 给真实数目 → 显示数量角标而非「已观看」；Played 必须 false。
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, PlayedPercentage: 0, UnplayedItemCount: countByName.get(name) || 0, Key: id, ItemId: id },
      Etag: `facet2-${id}-${countByName.get(name) || 0}`,
    };
  });
  return json({ Items: items, TotalRecordCount: totalBefore });
}


export async function embyFilters(env: Env, url: URL, user: UserRow, legacy = false): Promise<Response> {
  // 与 rust-em / 标准 Emby 一致：
  //   Genres = [{Name, Id}]（带库作用域），Tags = string[]，
  //   OfficialRatings = string[]，Years = number[]（倒序）。
  const parent = url.searchParams.get("ParentId") || "";
  const libScope = parent.startsWith("lib_") ? parent.slice(4) : "";
  // ① 必须按用户可访问的库收窄：之前不接收 user、也不查 allowedLibs，
  //    普通用户传 ParentId=lib_<未授权库id> 就能枚举那个库的 Genres/Tags/Years/Ratings。
  // ② scope 用 ? 绑定而不是字符串拼接（lib_abc → NaN → SQL "library_id = NaN" 500）。
  const libs = await allowedLibs(env, user.id, user.is_admin === 1);
  const f = libFilterClause(libs);
  let scopeClause = f.clause;
  const scopeParams: number[] = [...f.params];
  const libScopeNum = Number(libScope);
  if (libScope && Number.isFinite(libScopeNum)) {
    // 显式指定库时还要intersect用户权限：如果用户无权访问该库，条件变成恒假
    if (libs !== null && !libs.includes(libScopeNum)) scopeClause = " AND 1=0";
    else if (!scopeClause.includes("1=0")) {
      scopeClause += " AND library_id = ?";
      scopeParams.push(libScopeNum);
    }
  }

  const genreRows = await env.DB.prepare(
    `SELECT DISTINCT genres FROM items WHERE genres IS NOT NULL AND genres != ''${scopeClause}`,
  ).bind(...scopeParams).all<{ genres: string }>();
  const tagRows = await env.DB.prepare(
    `SELECT DISTINCT tags FROM items WHERE tags IS NOT NULL AND tags != ''${scopeClause}`,
  ).bind(...scopeParams).all<{ tags: string }>();
  const yearRows = await env.DB.prepare(
    `SELECT DISTINCT year FROM items WHERE year IS NOT NULL AND year != ''${scopeClause}`,
  ).bind(...scopeParams).all<{ year: string }>();
  const ratingRows = await env.DB.prepare(
    `SELECT DISTINCT mpaa FROM items WHERE mpaa IS NOT NULL AND mpaa != ''${scopeClause}`,
  ).bind(...scopeParams).all<{ mpaa: string }>();

  const split = (s: string) => String(s || "").split(" / ").map((x) => x.trim()).filter(Boolean);
  const gs = new Set<string>();
  genreRows.results.forEach((r) => split(r.genres).forEach((g) => gs.add(g)));
  const ts = new Set<string>();
  tagRows.results.forEach((r) => split(r.tags).forEach((t) => ts.add(t)));
  const rs = new Set<string>();
  ratingRows.results.forEach((r) => split(r.mpaa).forEach((x) => rs.add(x)));
  const ys = new Set<number>();
  yearRows.results.forEach((r) => { const n = Number(r.year); if (Number.isFinite(n)) ys.add(n); });

  const Genres = [...gs].sort().map((g) => {
    const rawKey = `genre_${libScope ? `l${libScope}_${g}` : g}`;
    return { Name: g, Id: facetIdOf(rawKey) };
  });
  const Tags = [...ts].sort();
  const OfficialRatings = [...rs].sort();
  const Years = [...ys].sort((a, b) => b - a);
  if (legacy) {
    // QueryFiltersLegacy（/Items/Filters）：Genres/Tags/OfficialRatings 都是 string[]，Years 是 number[]。
    return json({ Genres: [...gs].sort(), Tags, OfficialRatings, Years });
  }
  // QueryFilters（/Items/Filters2）：Genres={Name,Id}[]、Tags=string[]，
  // 另有 AudioLanguages/SubtitleLanguages；没有 OfficialRatings/Years（那是 legacy 的）。
  return json({ Genres, Tags, AudioLanguages: [], SubtitleLanguages: [] });
}

/** 祖先链（面包屑）：从直接父级往上到媒体库，供客户端导航 */
export async function embyAncestors(env: Env, id: string): Promise<Response> {
  const startId = Number(id);
  if (!Number.isFinite(startId)) return json([]);
  const chain: Record<string, unknown>[] = [];
  let cur = startId;
  for (let i = 0; i < 8; i++) {
    const row = await env.DB.prepare("SELECT id, title, type, parent_id, series_id FROM items WHERE id = ?1")
      .bind(cur).first<{ id: number; title: string; type: string; parent_id: number | null; series_id: number | null }>();
    if (!row) break;
    if (row.id !== startId) {
      const t = itemType(row.type);
      chain.push({
        Id: String(row.id), Name: row.title, Type: t,
        IsFolder: isFolder(row.type), ServerId: SERVER_ID,
      });
    }
    const next = row.type === "Episode" ? (row.parent_id || 0) : row.type === "Season" ? (row.series_id || 0) : 0;
    // 注意：Series/Season 用负数稳定 ID，不能用 <=0 判断结束
    if (!next) break;
    cur = next;
  }
  return json(chain);
}

/** 通用空结果（客户端探测型接口） */
export function emptyResult(): Response {
  return json({ Items: [], TotalRecordCount: 0 });
}

/**
 * /Search/Hints —— Emby 的搜索联想。
 * 标准行为：按用户可见库过滤，支持 IncludeItemTypes / StartIndex / Limit，
 * TotalRecordCount 是真实总数（不是本次返回条数）。
 * 搜索字段覆盖 标题 / 番号(num) / 原名 / 排序名 —— 之前只查标题，搜番号 0 命中。
 */


/**
 * /Search/Hints —— Emby 的搜索联想。
 * 标准行为：按用户可见库过滤，支持 IncludeItemTypes / StartIndex / Limit，
 * TotalRecordCount 是真实总数（不是本次返回条数）。
 * 搜索字段覆盖 标题 / 番号(num) / 原名 / 排序名 —— 之前只查标题，搜番号 0 命中。
 */
export async function searchHints(env: Env, url: URL, user?: UserRow): Promise<Response> {
  const term = (url.searchParams.get("SearchTerm") || "").trim();
  if (!term) return json({ SearchHints: [], TotalRecordCount: 0 });
  const limit = Math.min(50, Math.max(1, intParam(url, "Limit", 20)));
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const incTypes = (url.searchParams.get("IncludeItemTypes") || url.searchParams.get("Type") || "")
    .split(",").map((x) => x.trim()).filter(Boolean).map((x) => itemType(x));

  // 与 /Items 一致：按空格分词，每词都要命中，可跨字段
  const tokens = term.split(/\s+/).filter(Boolean);
  let where = "1=1";
  const params: unknown[] = [];
  for (const tk of tokens) {
    // 每个 LIKE 都带 ESCAPE：搜 % / _ 时只当普通字符，不再命中全库
    where += " AND (title LIKE ? ESCAPE '\\' OR COALESCE(num,'') LIKE ? ESCAPE '\\' OR REPLACE(COALESCE(num,''),'-','') LIKE ? ESCAPE '\\'"
      + " OR COALESCE(original_title,'') LIKE ? ESCAPE '\\' OR COALESCE(sort_title,'') LIKE ? ESCAPE '\\'"
      + " OR COALESCE(genres,'') LIKE ? ESCAPE '\\' OR COALESCE(tags,'') LIKE ? ESCAPE '\\')";
    const like = `%${likeEsc(tk)}%`;
    const nodash = `%${likeEsc(tk.replace(/-/g, ""))}%`;
    params.push(like, like, nodash, like, like, like, like);
  }
  if (user) {
    const libs = await allowedLibs(env, user.id, user.is_admin);
    const f = libFilterClause(libs);
    if (f.clause) { where += f.clause; params.push(...f.params); }
  }
  if (incTypes.length) {
    where += ` AND type IN (${incTypes.map(() => "?").join(",")})`;
    params.push(...incTypes);
  }

  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS c FROM items WHERE ${where}`)
    .bind(...params).first<{ c: number }>();
  const rows = await env.DB.prepare(
    `SELECT id, title, type, year, poster, runtime, num, original_title, series, series_id,
            season_number, episode_number, parent_id
       FROM items WHERE ${where}
     ORDER BY CASE WHEN REPLACE(UPPER(COALESCE(num,'')),'-','') = UPPER(?) THEN 0
                   WHEN UPPER(title) LIKE UPPER(?) THEN 1
                   WHEN UPPER(title) LIKE UPPER(?) THEN 2 ELSE 3 END, title ASC
     LIMIT ? OFFSET ?`,
  ).bind(...params, term.replace(/-/g, ""), `${term}%`, `%${term}%`, limit, start).all<{
    id: number; title: string; type: string; year: string | null; poster: string | null;
    runtime: number; num: string | null; original_title: string | null;
    series: string | null; series_id: number | null; season_number: number | null;
    episode_number: number | null; parent_id: number | null;
  }>();

  const hints = rows.results.map((r) => {
    const type = itemType(r.type);
    const hasPoster = Boolean(r.poster);
    const tag = hasPoster ? `tag_${r.id}_${shortHash(r.poster || "")}` : "";
    const numStr = String(r.num || "").trim();
    const name = numStr && !r.title.toUpperCase().includes(numStr.toUpperCase()) ? `${numStr} ${r.title}` : r.title;
    const isEp = type === "Episode";
    return {
      ItemId: String(r.id), Id: String(r.id), Name: name,
      MatchedTerm: term,
      Type: type, MediaType: "Video",
      IsFolder: false,
      ProductionYear: productionYearOf(r),
      RunTimeTicks: Math.max(0, Number(r.runtime) || 0) * 10_000_000,
      // 标准 SearchHint：只用 PrimaryImageTag；无海报时 null（不是空串，否则客户端拼出无效图片URL）
      PrimaryImageTag: hasPoster ? tag : null,
      IndexNumber: isEp ? (r.episode_number ?? null) : null,
      ParentIndexNumber: isEp ? (r.season_number ?? null) : null,
      // 标准 SearchHint 字段是 Series（不是 SeriesName/EpisodeTitle），客户端据此显示「剧名 S01E02」
      Series: isEp || type === "Series" ? (r.series || r.title || null) : null,
    };
  });
  return json({ SearchHints: hints, TotalRecordCount: Number(totalRow?.c || 0) });
}


/* ---------- 补齐 rust-em 的客户端接口 ---------- */

/** 相似推荐：同库内共享类型的前 N 部（排除自己） */
export async function embySimilar(env: Env, id: string, url: URL, user?: UserRow): Promise<Response> {
  const limit = Math.min(50, Math.max(1, intParam(url, "Limit", 20)));
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return json({ Items: [], TotalRecordCount: 0 });

  // 库权限过滤：之前完全没做，受限用户能通过「相似」看到未授权库的条目
  let libClause = "";
  const libParams: unknown[] = [];
  if (user) {
    const libs = await allowedLibs(env, user.id, user.is_admin);
    const f = libFilterClause(libs);
    libClause = f.clause;
    libParams.push(...f.params);
  }
  const opts = { streams: wantsMediaStreams(url) };

  // 季/集：相似项在【本剧范围内】。
  // Emby 对集的相似项返回同剧其它集，不是「其它季」——之前返回季是错的。
  if (row.type === "Season" || row.type === "Episode") {
    const sid = Number(row.series_id) || Number(row.parent_id) || Number(row.id);
    if (row.type === "Episode") {
      const eps = await env.DB.prepare(
        `SELECT * FROM items WHERE type = 'Episode' AND series_id = ?1 AND id != ?2
           ORDER BY season_number ASC, episode_number ASC LIMIT ?3`,
      ).bind(sid, Number(row.id), limit).all<ItemRow>();
      const items = eps.results.map((r) => {
        const dto = itemDto(r, undefined, opts);
        dto.SeriesId = String(sid);
        return dto;
      });
      // 标准 /Items/{id}/Similar 返回 BaseItemDtoQueryResult（{Items,TotalRecordCount}）
      return json({ Items: items, TotalRecordCount: items.length });
    }
    const seasons = await env.DB.prepare(
      `SELECT * FROM items WHERE type = 'Season' AND series_id = ?1 AND id != ?2
         ORDER BY season_number ASC, id ASC LIMIT ?3`,
    ).bind(sid, Number(row.id), limit).all<ItemRow>();
    const items = seasons.results.map((r) => {
      const dto = itemDto(r, undefined, opts);
      dto.SeriesId = String(sid);
      return dto;
    });
    return json({ Items: items, TotalRecordCount: items.length });
  }

  // 电影/剧集：按 Emby 的做法做【多信号加权】——
  // genre 权重最高，其次 tag，再次演员。同类型、排除自身、受库权限约束。
  const wantType = row.type === "Series" || row.type === "tvshows" ? "Series"
    : row.type === "Movie" || row.type === "movies" ? "Movie" : row.type;

  const splitSet = (v: unknown): Set<string> => {
    const out = new Set<string>();
    for (const part of String(v || "").split(" / ")) {
      const t = part.trim();
      if (t) out.add(t);
    }
    return out;
  };
  const ownGenres = splitSet(row.genres);
  const ownTags = splitSet(row.tags);
  const actorNames = (raw: unknown): Set<string> => {
    const out = new Set<string>();
    try {
      const arr = JSON.parse(String(raw || "[]"));
      if (Array.isArray(arr)) {
        for (const a of arr) {
          const n = typeof a === "string" ? a : String((a as { name?: string })?.name || "");
          if (n) out.add(n);
        }
      }
    } catch { /* ignore */ }
    return out;
  };
  const ownActors = actorNames(row.actors);

  // 候选池：同类型 + 库权限内的全部条目（本库 200 多条，直接全取后在内存里打分）
  const pool = await env.DB.prepare(
    `SELECT id, title, type, library_id, plot, poster, fanart, runtime, genres, tags, actors,
            year, rating, num, original_title, series_id, parent_id, season_number, episode_number,
            strm_path, strm_url, pick_code, size, mtime, media_streams, premiered, mpaa, studios,
            logo_path, thumb_path, banner_path, directors, stills, tagline, set_name, sort_title
       FROM items WHERE id != ? AND type = ? ${libClause} LIMIT 800`,
  ).bind(Number(id), wantType, ...libParams).all<ItemRow>();

  const scored = pool.results.map((r) => {
    let score = 0;
    for (const g of ownGenres) if (splitSet(r.genres).has(g)) score += 3;
    for (const t of ownTags) if (splitSet(r.tags).has(t)) score += 2;
    for (const a of actorNames(r.actors)) if (ownActors.has(a)) score += 1;
    return { row: r, score, rating: Number(r.rating) || 0 };
  })
    .filter((x) => x.score > 0)
    .sort((a, b) => (b.score - a.score) || (b.rating - a.rating) || (b.row.id - a.row.id))
    .slice(0, limit);

  const items = scored.map((x) => itemDto(x.row, undefined, opts));
  return json({ Items: items, TotalRecordCount: items.length });
}

/** 接下来播放：每个剧集第一个未看完/未播的单集 */
export async function embyNextUp(env: Env, userId: number, url: URL): Promise<Response> {
  const limit = Math.min(50, Math.max(1, intParam(url, "Limit", 24)));
  const seriesId = url.searchParams.get("SeriesId") || "";
  const parentId = url.searchParams.get("ParentId") || url.searchParams.get("SeasonId") || "";

  // 标准 Emby 的 NextUp：只看"已经开始看"的剧，每部剧返回【第一个未看】的集。
  // （rust-em 只返回看到一半的集，不是真机行为。）
  // D1 跑不动复杂的 CTE + 相关子查询，所以拆成两步小查询。
  // 一次查完：以前是「先查已开看的剧，再对每部剧单独查第一个未看的集」，
  // 首页每次刷新要几十次 D1 往返。这里用窗口函数按剧分区取 rn=1。
  const nuParams: unknown[] = [userId];
  let nuFilter = "";
  if (seriesId) { nuFilter += " AND e.series_id = ?" + (nuParams.length + 1); nuParams.push(Number(seriesId)); }
  if (parentId) { nuFilter += " AND e.parent_id = ?" + (nuParams.length + 1); nuParams.push(Number(parentId)); }
  nuParams.push(limit);
  const picked = await env.DB.prepare(
    `SELECT id FROM (
        SELECT e.id AS id,
               ROW_NUMBER() OVER (
                 PARTITION BY e.series_id
                 ORDER BY IFNULL(e.season_number,0), IFNULL(e.episode_number,0)
               ) AS rn
          FROM items e
          LEFT JOIN user_data ud
                 ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
         WHERE e.type = 'Episode'
           AND IFNULL(ud.play_count,0) = 0
           AND e.series_id IN (
                 SELECT DISTINCT s.series_id FROM items s
                   JOIN user_data ud2
                     ON ud2.item_id = CAST(s.id AS TEXT) AND ud2.user_id = ?1
                  WHERE s.type = 'Episode'
                    AND (IFNULL(ud2.play_count,0) > 0 OR IFNULL(ud2.playback_position_ticks,0) > 0)
               )
           ${nuFilter}
      ) WHERE rn = 1 LIMIT ?${nuParams.length}`,
  ).bind(...nuParams).all<{ id: number }>().then((r) => r.results.map((x) => Number(x.id))).catch(() => [] as number[]);

  if (!picked.length) return json({ Items: [], TotalRecordCount: 0 });
  const ph = picked.map(() => "?").join(",");
  const rows = await env.DB.prepare(`SELECT * FROM items WHERE id IN (${ph})`).bind(...picked).all<ItemRow>();
  const ordered = picked
    .map((id) => rows.results.find((r) => Number(r.id) === id))
    .filter(Boolean) as ItemRow[];

  // 剧名批量取（原来每部剧一次查询）
  const seriesMap = new Map<number, string>();
  const sids = Array.from(new Set(ordered.map((r) => Number(r.series_id) || 0).filter(Boolean)));
  if (sids.length) {
    const st = await env.DB.prepare(
      `SELECT id, title FROM items WHERE id IN (${sids.map(() => "?").join(",")})`,
    ).bind(...sids).all<{ id: number; title: string }>();
    for (const r of st.results) seriesMap.set(Number(r.id), String(r.title || ""));
  }
  const ud = await loadUserData(env, ordered.map((r) => r.id), userId);
  const nuOpts = { streams: wantsMediaStreams(url) };
  const items = ordered.map((r) => {
    const dto = itemDto(r, ud.get(String(r.id)), nuOpts);
    const sid = Number(r.series_id) || 0;
    if (sid) { dto.SeriesId = String(sid); dto.SeriesName = seriesMap.get(sid) || null; }
    return dto;
  });
  return json({ Items: items, TotalRecordCount: items.length });
}

/** Ancestors：媒体库 → 剧集 → 季（客户端面包屑） */
export async function embyAncestorsFull(env: Env, id: string): Promise<Response> {
  const out: Record<string, unknown>[] = [];
  // 直播频道（数字 id 900000+）：祖先是直播 view（标准 Emby 面包屑）
  if (/^\d+$/.test(id) && Number(id) >= 900000) {
    const { livetvViewDto } = await import("./users");
    return json([livetvViewDto()]);
  }
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return json([]);
  const lib = await env.DB.prepare("SELECT * FROM libraries WHERE id = ?1").bind(Number(row.library_id))
    .first<LibraryRow>();
  if (lib) out.push(viewDto(lib, 0, false));

  // 向上收集祖先（只包含 Series/Season，不含自身）。
  // 注意：Series/Season 用负数稳定 ID，不能用 > 0 判断结束。
  const chain: ItemRow[] = [];
  const seen = new Set<number>([Number(row.id)]);
  let parentId = Number(row.parent_id) || 0;
  // 单集可能只设了 series_id 没设 parent_id，先补跳一次
  if (!parentId && Number(row.series_id)) parentId = Number(row.series_id);
  for (let depth = 0; depth < 5 && parentId && !seen.has(parentId); depth++) {
    const p = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(parentId).first<ItemRow>();
    if (!p) break;
    seen.add(Number(p.id));
    chain.push(p);
    parentId = Number(p.parent_id) || 0;
  }
  // chain 目前是 [Season, Series] 这样由近到远，反转成由远到近
  chain.reverse();
  for (const c of chain) out.push(itemDto(c));
  return json(out);
}

/** Items/Counts：客户端统计角标 */
export async function embyCounts(env: Env, _url: URL, user: UserRow): Promise<Response> {
  const libs = await allowedLibs(env, user.id, user.is_admin);
  const f = libFilterClause(libs);
  const rows = await env.DB.prepare(
    `SELECT type, COUNT(*) AS n FROM items WHERE 1=1${f.clause} GROUP BY type`,
  ).bind(...f.params).all<{ type: string; n: number }>();
  const m = new Map(rows.results.map((r) => [r.type, Number(r.n)]));
  return json({
    MovieCount: m.get("Movie") ?? m.get("movies") ?? 0,
    SeriesCount: m.get("Series") ?? 0,
    EpisodeCount: m.get("Episode") ?? 0,
    ArtistCount: 0, SongCount: 0, AlbumCount: 0, MusicVideoCount: 0, BoxSetCount: 0, BookCount: 0,
    TrailerCount: 0,
    ProgramCount: 0,
    ItemCount: rows.results.reduce((n, r) => n + Number(r.n || 0), 0),
  });
}

/** Users/{id}/Items/Root：标准 Emby 返回单个 UserRootFolder 对象（Id=2, 子项 ParentId=2 拿库列表）。 */
export async function embyUserRoot(env: Env, userId: number, isAdmin: boolean): Promise<Response> {
  const { hex32 } = await import("./livetv");
  const r = await embyViews(env, String(userId), isAdmin);
  const data = (await r.json()) as { Items?: unknown[] };
  const childCount = (data.Items || []).length;
  return json({
    Name: "Media Folders", ServerId: SERVER_ID, Id: "2",
    Etag: hex32("userroot_etag"),
    DateCreated: "2026-01-01T00:00:00.0000000Z",
    CanDelete: false, CanDownload: false,
    PresentationUniqueKey: hex32("userroot_presentation"),
    SortName: "Media Folders", ForcedSortName: "Media Folders",
    ExternalUrls: [], Taglines: [], RemoteTrailers: [], ProviderIds: {},
    IsFolder: true, LockData: false, LockedFields: [],
    Type: "UserRootFolder", SupportsSync: true,
    DisplayPreferencesId: hex32("userroot_display"),
    ImageTags: {}, BackdropImageTags: [],
    ChildCount: childCount,
    UserData: { PlaybackPositionTicks: 0, IsFavorite: false, Played: false },
  });
}

/* ---------- BoxSet（合集）列表 ---------- */

/** /Items?ParentId=root 的媒体库列表（与 rust-em library_views_json 一致） */
export async function embyViewsAsItems(env: Env, user: UserRow, _kind: string, url?: URL): Promise<Response> {
  const libs = await allowedLibs(env, user.id, user.is_admin);
  let rows: { results: LibraryRow[] };
  if (libs === null) {
    rows = await env.DB.prepare("SELECT * FROM libraries ORDER BY sort_order, id").all<LibraryRow>();
  } else if (!libs.length) {
    return json({ Items: [], TotalRecordCount: 0 });
  } else {
    rows = await env.DB.prepare(
      `SELECT * FROM libraries WHERE id IN (${libs.map(() => "?").join(",")}) ORDER BY sort_order, id`,
    ).bind(...libs).all<LibraryRow>();
  }
  // 库内作品数：必须同时匹配 rust-em 的类型名和我们的类型名
  const counts = await env.DB.prepare(
    "SELECT library_id, COUNT(*) AS n FROM items WHERE type IN ('Movie','movies','Series','tvshows') GROUP BY library_id",
  ).all<{ library_id: number; n: number }>();
  const countMap = new Map(counts.results.map((r) => [r.library_id, r.n]));
  // 拼接封面：读 covers 表判断哪些库有封面（带 mtime 作为版本 tag）
  const coverMap = await loadCoverMap(env);
  const items = rows.results.map((lib) => {
    const k = `lib_${lib.id}`;
    return viewDto(lib, countMap.get(lib.id) ?? 0, coverMap.has(k), coverMap.get(k) || 0);
  });
  // 直播TV view：Filmly(网易爆米花)等客户端用 /Items 顶层列表(非 /Views)发现库，
  // 必须在这里也加上 livetv view，否则看不到直播入口。
  const { livetvViewDto } = await import("./users");
  // 顶层Items(爆米花发现库的端点)：按标准Emby 4.8实抓的极简结构返回 livetv view。
  // 标准该端点只给12个字段(Type=UserView/Name=电视直播)，字段多或Type不对爆米花都不显示。
  // /Views端点(Hills/Yamby)用完整livetvViewDto，互不影响。
  // 放到第2位（标准Emby 4.8实测 livetv 排第2）。之前放最后，
  // 爆米花首页只显示前几个库时 livetv 被截掉看不到入口。
  items.splice(1, 0, {
    Name: "电视直播", ServerId: SERVER_ID, Id: "630",
    Guid: "bdddcb24da484d2685b471e8814455f2",
    CanDownload: false, IsFolder: true, Type: "UserView",
    UserData: { PlaybackPositionTicks: 0, IsFavorite: false, Played: false },
    ChildCount: 1, CollectionType: "livetv", ImageTags: {}, BackdropImageTags: [],
  });
  const total = items.length;
  // 分页：Filmly(网易爆米花)会按 StartIndex=0/5 分页拿库列表，不分页会导致 livetv 错位丢失。
  const start = url ? Math.max(0, intParam(url, "StartIndex", 0)) : 0;
  const limit = url ? Math.min(500, Math.max(1, intParam(url, "Limit", 200))) : 200;
  return json({ Items: items.slice(start, start + limit), TotalRecordCount: total });
}

/* ============ 115 官方 API 播放（OAuth，pickcode 直链）============ */



/** 解析 115 签名 URL 的有效期（秒），用于缓存 TTL */

/** 删除条目（admin）—— 联动网盘 + 镜像 + D1，逻辑在 delete-media.ts。
 *  Emby 标准 DELETE /Items/{id} 与 Yamby 的 DELETE /Items/{id}/Delete 都走这里。 */
export async function embyDeleteItem(
  _request: Request, env: Env, itemId: string, user: { id: number; is_admin: number },
): Promise<Response> {
  return deleteMedia(env, user, itemId);
}

/** 批量删除（Emby 官方客户端 POST /Items/Delete?Ids=...） */
export async function embyDeleteItems(env: Env, user: { id: number; is_admin: number }, ids: string): Promise<Response> {
  return deleteMediaBatch(env, user, ids);
}
