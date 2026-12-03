import {
  authenticate, createSession, createToken, deleteToken, listSessions,
  removeUserSessions, stopPlaying, updatePlaying, userByToken,
} from "../db";
import type { Env, ItemRow, LibraryRow, SessionRow, UserRow } from "../types";
import { intParam, isoDate, json, nowSec, sha256, tokenFromRequest } from "../util";
import { allowedLibs, libFilterClause } from "../perms";
import { resolve139, directById as d139Direct } from "../drive139";
import { resolveOpenList } from "../driveopenlist";
import { getDirectUrl, loadToken as loadV115Token } from "../v115";
import { accountFromPath } from "../driveaccounts";

import { PNG, actorFileSafe, bodyJson, clientInfo, containerFromUrl, externalUrls, finalizeDtoStreams, githubRaw, isFolder, itemDto, itemPartCount, itemType, loadUserData, publicUser, shortHash, thumbKeyOf, thumbRaw, userDto, viewDto, wantsMediaStreams } from "./shared";
import { fullMediaSource } from "./playback";

export async function embyAuthenticate(request: Request, env: Env): Promise<Response> {
  const body = await bodyJson(request);
  // 客户端兼容排查：把每次登录尝试记一行（绝不存密码内容）
  const logAuth = async (ok: boolean, note = "") => {
    try {
      await env.DB.prepare(
        "INSERT INTO auth_log (ts, path, ua, auth_hdr, body_keys, username, ok, note) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
      ).bind(
        nowSec(),
        new URL(request.url).pathname + (new URL(request.url).search || ""),
        String(request.headers.get("User-Agent") || "").slice(0, 180),
        String(request.headers.get("Authorization") || request.headers.get("X-Emby-Authorization") || "").slice(0, 200),
        Object.keys(body).join(","),
        String(body.Username || body.username || "").slice(0, 40),
        ok ? 1 : 0,
        note.slice(0, 80),
      ).run();
    } catch { /* 日志失败不影响登录 */ }
  };
  const qs = new URL(request.url).searchParams;
  const username = String(body.Username || body.username || qs.get("Username") || qs.get("username") || "");
  const password = String(body.Pw || body.Password || body.password || qs.get("Pw") || qs.get("Password") || qs.get("password") || "");
  const user = await authenticate(env, username, password);
  if (!user) {
    await logAuth(false, `u=${username.length} p=${password.length}`);
    // 诊断头：暴露收到的 body 字段名（不含密码值），供排查客户端兼容性
    return json(
      { error: "Invalid credentials" },
      401,
      {
        "X-Auth-Diag": `keys=${Object.keys(body).join(",")}|u=${username.length}|p=${password.length}|qs=${new URL(request.url).search.slice(0, 60)}`,
      },
    );
  }
  const info = clientInfo(request.headers);
  await logAuth(true, `${info.client}/${info.device}`);
  const sessionId = await createSession(env, user, info.client, info.device);
  const token = await createToken(env, user, sessionId);
  return json({
    User: userDto(user),
    SessionInfo: { Id: sessionId, UserId: String(user.id), UserName: user.username, IsActive: true },
    AccessToken: token,
    ServerId: "rust-em-server",
  });
}

export async function embyPublicUsers(env: Env): Promise<Response> {
  const result = await env.DB.prepare("SELECT * FROM users ORDER BY id").all<UserRow>();
  return json(result.results.map(publicUser));
}

export async function embyUser(env: Env, id: string): Promise<Response> {
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?1").bind(Number(id)).first<UserRow>();
  return user ? json(userDto(user)) : json({ error: "not found" }, 404);
}

export async function embyViews(env: Env, userId: string, isAdmin = false): Promise<Response> {
  const libs = await allowedLibs(env, Number(userId) || 1, isAdmin);
  let result: { results: LibraryRow[] };
  if (libs === null) {
    result = await env.DB.prepare("SELECT * FROM libraries ORDER BY id").all<LibraryRow>();
  } else if (!libs.length) {
    return json({ Items: [], TotalRecordCount: 0 });
  } else {
    result = await env.DB.prepare(
      `SELECT * FROM libraries WHERE id IN (${libs.map(() => "?").join(",")}) ORDER BY id`,
    ).bind(...libs).all<LibraryRow>();
  }
  // 每库真实条目数（客户端显示"X 个项目"）
  const counts = await env.DB.prepare(
    "SELECT library_id, COUNT(*) AS n FROM items WHERE type IN ('Movie','movies','Series','tvshows') GROUP BY library_id",
  ).all<{ library_id: number; n: number }>();
  const countMap = new Map(counts.results.map((r) => [r.library_id, r.n]));
  let coverKeys = new Set<string>();
  try {
    const cv = await env.DB.prepare("SELECT key FROM covers").all<{ key: string }>();
    coverKeys = new Set(cv.results.map((r) => r.key));
  } catch { /* ignore */ }
  const items = result.results.map((lib) => viewDto(lib, countMap.get(lib.id) ?? 0, coverKeys.has(`lib_${lib.id}`)));
  return json({ Items: items, TotalRecordCount: items.length });
}

/** 字典文件夹 Id 解析：tag_l9_巨乳 / genre_巨乳 / 2025 */
export function parseDictParent(id: string): { kind: "tag" | "genre" | "year"; value: string } | null {
  const m = /^(tag|genre)_(.*)$/i.exec(id);
  if (m) {
    const kind = m[1].toLowerCase() as "tag" | "genre";
    let v = m[2];
    v = v.replace(/^l\d+_/, "");       // 去掉库作用域 l9_
    return v ? { kind, value: v } : null;
  }
  if (/^\d{4}$/.test(id)) return { kind: "year", value: id };
  return null;
}

/** 文件夹 Id 用路径的 hex（与 rust-em 的 to_hex/from_hex 同思路） */
export function toHex(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
export function fromHex(h: string): string {
  const n = Math.floor(h.length / 2);
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16) || 0;
  try { return new TextDecoder().decode(bytes); } catch { return ""; }
}

export async function embyItems(env: Env, url: URL, user: UserRow): Promise<Response> {
  // BoxSet（合集）：rust-em 用 IncludeItemTypes=BoxSet / ListItemIds=boxset_xxx
  const incTypes = (url.searchParams.get("IncludeItemTypes") || url.searchParams.get("Type") || "").toLowerCase();
  const listIds = url.searchParams.get("ListItemIds") || "";
  if (listIds.startsWith("boxset_")) return embyBoxSetDetail(env, listIds, user);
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
        Name: name, Id: id, ServerId: "rust-em-server", Type: "BoxSet",
        IsFolder: true, MediaType: "Video",
        ImageTags: { Primary: `${id}_cover` }, BackdropImageTags: [],
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: !!fav, Played: false },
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
  // 收藏的演员：IncludeItemTypes=Person + Filters=IsFavorite（rust-em 同款）。
  // 客户端「收藏」页里点演员分类时会调这个，不实现就看不到收藏的演员。
  if (incTypes.includes("person") && /isfavorite/i.test(url.searchParams.get("Filters") || "")) {
    const rows = await env.DB.prepare(
      "SELECT item_id FROM user_data WHERE user_id = ?1 AND is_favorite = 1 AND item_id LIKE 'person_%'",
    ).bind(user.id).all<{ item_id: string }>();
    const items: Record<string, unknown>[] = [];
    for (const r of rows.results) {
      let name = r.item_id;
      try { name = decodeURIComponent(r.item_id).replace(/^person_/, ""); } catch { name = name.replace(/^person_/, ""); }
      const hit = await env.DB.prepare(
        "SELECT 1 AS x FROM items WHERE actors LIKE ?1 OR directors LIKE ?1 LIMIT 1",
      ).bind(`%"name":"${name}"%`).first<{ x: number }>();
      if (!hit) continue;
      const tag = `tag_person_${encodeURIComponent(name)}_${shortHash(name)}`;
      items.push({
        Name: name, Id: r.item_id, ServerId: "rust-em-server", Type: "Person",
        IsFolder: false, MediaType: "Video",
        ImageTags: { Primary: tag }, PrimaryImageTag: tag,
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: true, Played: false },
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
      const prefix = `${baseClean}/`;
      // 用 substr 前缀比较：D1 对含中文的长 LIKE 模式会直接报 APIError 7500
      const rows = await env.DB.prepare(`SELECT strm_path FROM items WHERE substr(strm_path,1,${prefix.length}) = ?`)
        .bind(prefix).all<{ strm_path: string }>();
      const folders = new Map<string, string>();
      for (const r of rows.results) {
        const p = String(r.strm_path || "");
        const rel = p.slice(baseClean.length).replace(/^\/+/, "");
        const first = rel.split("/")[0];
        if (first && first !== rel) folders.set(first, `${baseClean}/${first}`);
      }
      if (folders.size) {
        const items = [...folders.entries()]
          .sort((a, b) => a[0].localeCompare(b[0], "zh"))
          .map(([name, abs]) => ({
            Name: name, Id: `folder_${toHex(abs)}`, ServerId: "rust-em-server",
            Type: "Folder", IsFolder: true, MediaType: "Video",
            ImageTags: {}, BackdropImageTags: [], ImageBlurHashes: {}, LocationType: "FileSystem",
            UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, PlayedPercentage: 0, UnplayedItemCount: 1 },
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
      return embyViewsAsItems(env, user, "UserView");
    }
  }
  // 客户端从 /Items/Root 拿 Id=root 后，会以 ParentId=root 拉下一层=媒体库列表。
  // 不处理就落到通用分支，把所有视频平铺（rust-em 同款逻辑）。
  if (parent === "root") {
    const wantsVideos = /movie|series|episode/i.test(incTypes);
    if (!wantsVideos) {
      // 返回媒体库列表（CollectionFolder / UserView）
      const kind = /userview/i.test(incTypes) ? "UserView" : "CollectionFolder";
      return embyViewsAsItems(env, user, kind);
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
    } else if (parentRow?.type === "Series" && wantsEpisodes) {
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
  const splitIds = (v: string | null) => (v || "").split(",").map((x) => x.trim()).filter(Boolean);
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
  const addFacet = (rawIds: string[], prefix: string, columns: string[], joiner: "OR" | "AND" = "OR") => {
    const ors: string[] = [];
    const names: string[] = [];
    const libScopes: number[] = [];
    // 先收集，不边循环边改 where/params —— 否则多个带库作用域的值会让
    // library_id 占位符与参数错位（第2个 library_id 拿到类型名 → 结果为空）。
    for (const rawId of rawIds) {
      const raw = rawId.startsWith(prefix) ? rawId.slice(prefix.length) : rawId;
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
  if (genreIds.length) addFacet(genreIds, "genre_", ["genres"]);  // OR
  const tagIds = [...splitIds(url.searchParams.get("TagIds")), ...splitIds(url.searchParams.get("Tags"))];
  if (tagIds.length) addFacet(tagIds, "tag_", ["tags"], "AND");  // rust-em：标签之间是 AND
  const studioIds = [...splitIds(url.searchParams.get("StudioIds")), ...splitIds(url.searchParams.get("Studios"))];
  if (studioIds.length) addFacet(studioIds, "studio_", ["studios"]);  // OR
  const personIds = splitIds(url.searchParams.get("PersonIds"));
  if (personIds.length) {
    // 演员/导演存在 actors JSON 数组里，必须额外匹配 JSON 格式（rust-em 同款）：
    //   %"name":"檀健次"% / %"name": "檀健次"%
    // 只匹配分隔符边界会漏掉 JSON 存储的人名。
    const ors: string[] = [];
    for (const rawId of personIds) {
      const name = decodeURIComponent(rawId.startsWith("person_") ? rawId.slice(7) : rawId).trim();
      if (!name) continue;
      ors.push(
        "directors = ? OR directors LIKE ? OR directors LIKE ? OR directors LIKE ? OR directors LIKE ?" +
        " OR actors LIKE ? OR actors LIKE ? OR actors LIKE ? OR actors LIKE ? OR actors LIKE ?",
      );
      params.push(name, `${name} / %`, `% / ${name}`, `% / ${name} / %`, `%${name}%`,
                  `%"name":"${name}"%`, `%"name": "${name}"%`, `%${name}%`, `%${name}%`, `%${name}%`);
    }
    if (ors.length) where += ` AND (${ors.join(" OR ")})`;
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
  }
  // 搜索：与 Emby 一致——按空格分词，每个词都要命中（AND），可跨字段
  const tokens = search.split(/\s+/).filter(Boolean);
  for (const tk of tokens) {
    where += " AND (title LIKE ? OR COALESCE(num,'') LIKE ? OR REPLACE(COALESCE(num,''),'-','') LIKE ?"
      + " OR COALESCE(original_title,'') LIKE ? OR COALESCE(sort_title,'') LIKE ?"
      + " OR COALESCE(genres,'') LIKE ? OR COALESCE(tags,'') LIKE ?)";
    const like = `%${tk}%`;
    const nodash = `%${tk.replace(/-/g, "")}%`;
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
  await fillSeriesCounts(env, items);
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
      uds.Played = un === 0;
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
      uds.Played = un === 0;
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
  return json(items);
}

/** /Items/{id}/ExternalUrls：部分客户端刮削时单独请求 */
export async function embyExternalUrls(env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT type, tmdb_id, imdb_id, title FROM items WHERE id = ?1",
  ).bind(Number(id)).first<{ type: string; tmdb_id: string | null; imdb_id: string | null; title: string }>();
  if (!row) return json({ Items: [], TotalRecordCount: 0 });
  return json({
    Items: externalUrls(itemType(row.type), String(row.tmdb_id || ""), String(row.imdb_id || ""), row.title),
  });
}

/** /Items/{id}/RemoteImages：刮削客户端请求远程图片 */
export async function embyRemoteImages(env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT type FROM items WHERE id = ?1").bind(Number(id)).first<{ type: string }>();
  if (!row) return json({ Images: [] });
  return json({ Images: [] });
}

/**
 * 预告片代理：/Trailer/{id}/stream —— 仅预告片走 CF 代理流量（用户要求，正片仍 302 直连）。
 * trailer 可能是外部直链，也可能是我们自己的 /115/url/video?...（需内部解析出不自取的 CDN 地址）。
 */

export async function embyItemDetail(env: Env, id: string, token: string, origin: string, userId = 1, isAdmin = false, clientUa = ""): Promise<Response> {
  // 与 rust-em 一致：/Items/{person_xxx} 和 /Users/{uid}/Items/{person_xxx}
  // 也要能返回演员详情（客户端点演员会走这个路由，而不是 /Persons/...）
  let decodedId = id;
  try { decodedId = decodeURIComponent(id); } catch { /* 保留原值 */ }
  if (decodedId.startsWith("person_")) {
    return embyPerson(env, decodedId);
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
    return json(viewDto(lib, Number(cnt?.c || 0), true));
  }
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(Number(id)).first<ItemRow>();
  if (!row) return json({ error: "not found" }, 404);
  const libs = await allowedLibs(env, userId, isAdmin);
  if (libs !== null && !libs.includes(Number(row.library_id))) {
    return json({ error: "not found" }, 404);
  }
  const udMap = await loadUserData(env, [row.id], userId);
  const dto = itemDto(row, udMap.get(String(row.id)));
  const t = itemType(row.type);
  // Series/Season 补上子项统计，客户端用来显示季数/集数
  if (t === "Series") {
    const c = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM items WHERE series_id = ?1 AND type='Season') AS seasons, (SELECT COUNT(*) FROM items WHERE series_id = ?1 AND type='Episode') AS eps",
    ).bind(row.id).first<{ seasons: number; eps: number }>();
    dto.SeasonCount = c?.seasons ?? 0;
    dto.ChildCount = c?.seasons ?? 0;
    dto.RecursiveItemCount = c?.eps ?? 0;
    // 详情页也要给 UserData.UnplayedItemCount（标准 Emby 位置，客户端据此显示角标/继续观看）
    const un = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?2
        WHERE e.type='Episode' AND e.series_id = ?1 AND IFNULL(ud.play_count,0) = 0`,
    ).bind(row.id, userId).first<{ n: number }>();
    const u = (dto.UserData || {}) as Record<string, unknown>;
    u.UnplayedItemCount = Number(un?.n) || 0;
    u.Played = (Number(un?.n) || 0) === 0;
    dto.UserData = u;
    dto.UnplayedItemCount = Number(un?.n) || 0;
  } else if (t === "Season") {
    const c = await env.DB.prepare("SELECT COUNT(*) AS eps FROM items WHERE parent_id = ?1 AND type='Episode'")
      .bind(row.id).first<{ eps: number }>();
    dto.ChildCount = c?.eps ?? 0;
    dto.RecursiveItemCount = c?.eps ?? 0;
    const un = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?2
        WHERE e.type='Episode' AND e.parent_id = ?1 AND IFNULL(ud.play_count,0) = 0`,
    ).bind(row.id, userId).first<{ n: number }>();
    const u = (dto.UserData || {}) as Record<string, unknown>;
    u.UnplayedItemCount = Number(un?.n) || 0;
    u.Played = (Number(un?.n) || 0) === 0;
    dto.UserData = u;
    dto.UnplayedItemCount = Number(un?.n) || 0;
  }
  // 季/集没有自己的背景时继承所属剧集的 fanart。
  // 标准 Emby 里子项靠 ParentBackdropItemId + ParentBackdropImageTags 让客户端去取剧集背景，
  // 只塞自己的 BackdropImageTags 有些客户端（官方 App / Infuse）不认。
  if (t === "Season" || t === "Episode") {
    const sid = Number(row.series_id) || 0;
    if (sid) {
      const se = await env.DB.prepare(
        "SELECT fanart, logo_path, poster, genres, studios, mpaa, tmdb_id FROM items WHERE id = ?1",
      ).bind(sid).first<{
        fanart: string | null; logo_path: string | null; poster: string | null;
        genres: string | null; studios: string | null; mpaa: string | null;
        tmdb_id: string | null;
      }>();
      // 背景
      const seriesBackdrop = se?.fanart ? [`backdrop_${sid}_${shortHash(se.fanart)}`] : [];
      dto.ParentBackdropItemId = String(sid);
      dto.ParentBackdropImageTags = seriesBackdrop;
      const own = (dto.BackdropImageTags as string[]) || [];
      if (!own.length && seriesBackdrop.length) {
        dto.BackdropImageTags = [`backdrop_${row.id}_inherit`];
      }
      // 海报（标准 Emby：子项用 SeriesPrimaryImageTag 显示剧集海报）
      if (se?.poster) {
        const stag = `tag_${sid}_${shortHash(se.poster)}`;
        dto.SeriesPrimaryImageTag = stag;
        dto.ParentPrimaryImageItemId = String(sid);
        dto.ParentPrimaryImageTag = stag;
      }
      // logo（标准 Emby：子项靠 ParentLogoItemId / ParentLogoImageTag 显示剧集 logo）
      if (se?.logo_path) {
        const ltag = `logo_${sid}`;
        dto.ParentLogoItemId = String(sid);
        dto.ParentLogoImageTag = ltag;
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
        if (g.length) { dto.Genres = g; dto.GenreItems = g.map((n) => ({ Name: n })); }
      }
      if (!dto.OfficialRating && se?.mpaa) dto.OfficialRating = se.mpaa;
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
          if (Array.isArray(st) && st.length) { dto.Studios = st; dto.Studio = String(st[0]?.Name || ""); }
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
    dto.MediaSources = [];
    dto.MediaSourceCount = 0;
  }
  // 统一收尾：确保每条流都有 IsForced/IsExternal 等必需字段
  return json(finalizeDtoStreams(dto));
}

export async function embySeasons(env: Env, seriesId: string, userId = 1): Promise<Response> {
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

export async function embyEpisodes(env: Env, seriesId: string, url: URL, userId = 1): Promise<Response> {
  const seasonId = url.searchParams.get("SeasonId");
  const sid = Number(seriesId);
  const bySeason = () => env.DB.prepare(
    "SELECT * FROM items WHERE type = 'Episode' AND parent_id = ?1 ORDER BY episode_number",
  ).bind(Number(seasonId)).all<ItemRow>();
  const bySeries = () => env.DB.prepare(
    "SELECT * FROM items WHERE type = 'Episode' AND series_id = ?1 ORDER BY season_number, episode_number",
  ).bind(sid).all<ItemRow>();
  let rows = await (seasonId ? bySeason() : bySeries());
  // LUX-915：季 id 失效（库重扫后客户端还留着旧选择器）时退回整剧，不要把页面清空
  if (seasonId && rows.results.length === 0) rows = await bySeries();
  const seriesRow = await env.DB.prepare("SELECT title FROM items WHERE id = ?1").bind(sid).first<{ title: string }>();
  const seriesName = seriesRow?.title || "";
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  const opts = { streams: wantsMediaStreams(url) };
  const all = rows.results.map((row) => {
    const dto = itemDto(row, udMap.get(String(row.id)), opts);
    dto.SeriesName = seriesName;
    dto.SeriesId = String(sid);
    return dto;
  });
  // 尊重 StartIndex / Limit（客户端会分页拉取），TotalRecordCount 仍给全量
  const start = Math.max(0, intParam(url, "StartIndex", 0));
  const limit = Math.min(500, Math.max(1, intParam(url, "Limit", all.length || 1)));
  return json({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
}

export async function embyImage(env: Env, rawId: string, type: string, index?: number, ctx?: ExecutionContext, size?: { w: number; h: number }, userId = 1, isAdmin = false): Promise<Response> {
  // pathname 是 URL 编码的，必须先解码，否则中文名会被二次编码导致 404
  let id = rawId;
  try { id = decodeURIComponent(rawId); } catch { /* 保留原值 */ }
  // 演员头像走的是 /Items/person_xxx/Images/Primary，必须在这里转交给演员处理逻辑，
  // 否则会当成普通条目查 items 表查不到，直接返回 1x1 PNG（之前一直是这个 bug）。
  if (id.startsWith("person_")) {
    return embyPersonImage(env, id, ctx, userId, isAdmin);
  }
  // 拼接封面：genre_xxx / tag_xxx / boxset_xxx / lib_N -> meta/covers/{id}.jpg
  // rust-em 封面 tag 格式为 <kind>_<name>_cover（如 genre_剧情_cover）；
  // 同时兼容旧格式（无 _cover 后缀）与我们的嵌套 scope 名。
  if (/^(genre|tag|boxset|lib)_/.test(id)) {
    const coverId = id.replace(/_cover$/i, "");
    const coverPath = `meta/covers/${coverId}.jpg`;
    let raw = null as Response | null;
    if (size && (size.w > 0 || size.h > 0)) raw = await thumbRaw(coverPath, env, ctx);
    if (!raw) raw = await githubRaw(coverPath, env, ctx);
    if (raw) {
      return new Response(raw.body, {
        headers: {
          "Content-Type": raw.headers.get("Content-Type") || "image/jpeg",
          "Cache-Control": "public, max-age=86400",
          "X-Img-Cache": raw.headers.get("X-Img-Cache") || "unknown",
        },
      });
    }
    return new Response(PNG, { headers: { "Content-Type": "image/png" } });
  }
  const row = await env.DB.prepare("SELECT poster, fanart, logo_path, thumb_path, banner_path, stills FROM items WHERE id = ?1")
    .bind(Number(id)).first<{
      poster: string | null; fanart: string | null; logo_path: string | null;
      thumb_path: string | null; banner_path: string | null; stills: string | null;
    }>();
  const t = type.toLowerCase();
  let stills: string[] = [];
  try { stills = row?.stills ? JSON.parse(row.stills) : []; } catch { /* ignore */ }
  const path = t.startsWith("backdrop") || t === "fanart"
    ? (stills.length && typeof index === "number" && stills[index] ? stills[index] : row?.fanart || stills[0] || null)
    : t === "logo" ? row?.logo_path
    : t === "thumb" ? row?.thumb_path || row?.poster
    : t === "banner" ? row?.banner_path
    : t === "screenshot" || t === "scene"
      ? (typeof index === "number" && stills[index] ? stills[index] : stills[0] || null)
    : row?.poster;
  // Season 没有自己的背景/logo 时，继承所属剧集的（标准 Emby 行为）
  if (!path && (t === "backdrop" || t === "fanart" || t === "logo" || t === "thumb") && row) {
    // 该条目的 series_id 需要单独查（上面只取了图片列）
    const sg = await env.DB.prepare("SELECT series_id, fanart, logo_path, thumb_path FROM items WHERE id = ?1")
      .bind(Number(id)).first<{ series_id: number | null; fanart: string | null; logo_path: string | null; thumb_path: string | null }>();
    const sid = Number(sg?.series_id) || 0;
    if (sid) {
      const se = await env.DB.prepare("SELECT fanart, logo_path, thumb_path FROM items WHERE id = ?1")
        .bind(sid).first<{ fanart: string | null; logo_path: string | null; thumb_path: string | null }>();
      if (se) {
        const inherit = (t === "backdrop" || t === "fanart") ? se.fanart
          : t === "logo" ? se.logo_path
          : se.thumb_path;
        if (inherit) {
          const raw = /^https?:\/\//i.test(inherit) ? await fetch(inherit) : await githubRaw(inherit, env, ctx);
          if (raw) {
            return new Response(raw.body, {
              headers: {
                "Content-Type": raw.headers.get("Content-Type") || "image/jpeg",
                "Cache-Control": "public, max-age=86400",
              },
            });
          }
        }
      }
    }
  }
  if (path) {
    try {
      if (/^https?:\/\//i.test(path)) {
        const response = await fetch(path);
        if (response.ok) {
          return new Response(response.body, {
            headers: { "Content-Type": response.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=3600" },
          });
        }
      } else {
        // 图片留在 GitHub 仓库，Worker 用 GH_TOKEN 从 raw 代理读取；
        // 要小图时先试预生成的缩略图（省流量）
        let response: Response | null = null;
        if (size && (size.w > 0 || size.h > 0)) response = await thumbRaw(path, env, ctx);
        if (!response) response = await githubRaw(path, env, ctx);
        if (response) {
          const type = response.headers.get("Content-Type") || (/\.png$/i.test(path) ? "image/png" : "image/jpeg");
          return new Response(response.body, {
            headers: {
              "Content-Type": type,
              "Cache-Control": "public, max-age=86400",
              "X-Img-Cache": response.headers.get("X-Img-Cache") || "unknown",
            },
          });
        }
      }
    } catch {
      // fall through to placeholder
    }
  }
  return new Response(PNG, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" } });
}

/** 挑默认音轨/字幕：优先 IsDefault，否则第一条 */
/** 按类型挑选默认流：音轨英文优先；字幕 中英双语 > 简体中文 > 繁体 > 英语 > 其它 */

export async function embySessions(env: Env, user: UserRow): Promise<Response> {
  // 清理僵死会话：客户端异常退出会留下大量记录，客户端列表会被撑爆
  try {
    await env.DB.prepare("DELETE FROM sessions WHERE last_activity < ?1").bind(nowSec() - 3600).run();
  } catch { /* ignore */ }
  const sessions = await listSessions(env, user.id, user.is_admin === 1);
  const items = await Promise.all(sessions.map(async (session: SessionRow) => {
    let nowPlaying = null;
    if (session.now_playing) {
      const item = await env.DB.prepare("SELECT id, title, type FROM items WHERE id = ?1")
        .bind(session.now_playing).first<{ id: number; title: string; type: string }>();
      if (item) nowPlaying = { Id: String(item.id), Name: item.title, Type: item.type, ServerId: "rust-em-server" };
    }
    return {
      Id: session.id,
      UserId: String(session.user_id),
      UserName: session.user_name,
      Client: session.client || "unknown",
      DeviceName: session.device || "unknown",
      LastActivityDate: isoDate(session.last_activity),
      NowPlayingItem: nowPlaying,
      PlayState: { PositionTicks: session.position_ticks, IsPaused: session.is_paused === 1 },
      SupportsRemoteControl: false,
    };
  }));
  return json(items);
}

/**
 * 播放进度节流：客户端每 ~10 秒上报一次，实测一次播放 2 小时 = 700+ 次写库，
 * 免费版 D1 每天只有 10 万行写入，这是第二大消耗源。
 * 策略：进度变化 < 60 秒 且 距上次写入 < 5 分钟 就只更新内存、不落库。
 * （Worker isolate 内存会在冷启动丢失，属于 best-effort，够用）
 */
export const progressThrottle = new Map<string, { pos: number; at: number }>();

export function shouldPersistProgress(userId: number, itemId: number, pos: number): boolean {
  const key = `${userId}:${itemId}`;
  const now = Math.floor(Date.now() / 1000);
  const prev = progressThrottle.get(key);
  if (!prev) { progressThrottle.set(key, { pos, at: now }); return true; }
  const posDelta = Math.abs(pos - prev.pos) / 10_000_000; // ticks -> 秒
  if (posDelta >= 30 || now - prev.at >= 120) {
    progressThrottle.set(key, { pos, at: now });
    return true;
  }
  return false;
}

export async function embyPlaying(request: Request, env: Env, user: UserRow, stop = false): Promise<Response> {
  try {
    return await embyPlayingInner(request, env, user, stop);
  } catch {
    // 写库失败不干扰播放：客户端只关心 2xx，静默降级
    return new Response(null, { status: 204 });
  }
}

export async function embyPlayingInner(request: Request, env: Env, user: UserRow, stop: boolean): Promise<Response> {
  const body = await bodyJson(request);
  const itemId = Number(body.ItemId);
  const position = Number(body.PositionTicks) || 0;
  const paused = body.IsPaused === true;

  if (stop) {
    // 停播是最后一次机会写真实进度：客户端会在 Stopped 里带最终 PositionTicks，
    // 无条件写入（绕过节流），把节流造成的误差归零。
    if (Number.isFinite(itemId) && itemId > 0) {
      progressThrottle.delete(`${user.id}:${itemId}`);
      // 只在 Stopped 带有效进度时覆盖；若客户端只发 ItemId（不带 PositionTicks），
      // 保留已有进度，避免把正确进度清成 0。
      if (position > 0) {
        await env.DB.prepare(
          `INSERT INTO user_data (user_id, item_id, playback_position_ticks, last_played_date)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(user_id, item_id) DO UPDATE SET
             playback_position_ticks = excluded.playback_position_ticks,
             last_played_date = excluded.last_played_date`,
        ).bind(user.id, String(itemId), position, String(nowSec())).run();
      }
    }
    await stopPlaying(env, user.id);
    return new Response(null, { status: 204 });
  }

  if (Number.isFinite(itemId) && itemId > 0) {
    // 进度没明显变化：sessions 和 user_data 都不写（省 D1 写入）
    if (!shouldPersistProgress(user.id, itemId, position)) {
      return new Response(null, { status: 204 });
    }
    await updatePlaying(env, user.id, itemId, position, paused);
    await env.DB.prepare(
      `INSERT INTO user_data (user_id, item_id, playback_position_ticks, last_played_date)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(user_id, item_id) DO UPDATE SET
         playback_position_ticks = excluded.playback_position_ticks,
         last_played_date = excluded.last_played_date`,
    ).bind(user.id, String(itemId), position, String(nowSec())).run();
  }
  return new Response(null, { status: 204 });
}

/** 从 items 的某个分隔字段去重生成 Emby 筛选维度（Genre/Tag/Studio/OfficialRating） */
export async function filterFacet(env: Env, column: string, kind: string, url: URL): Promise<Response> {
  const parent = url.searchParams.get("ParentId") || "";
  let sql = `SELECT ${column} AS v FROM items WHERE ${column} IS NOT NULL AND ${column} != ''`;
  const args: unknown[] = [];
  if (parent.startsWith("lib_")) {
    const libId = Number(parent.slice(4));
    if (Number.isFinite(libId)) { sql += " AND library_id = ?"; args.push(libId); }
  }
  const types = (url.searchParams.get("IncludeItemTypes") || "").toLowerCase();
  const conds: string[] = [];
  if (types.includes("movie")) conds.push("type IN ('Movie','movies')");
  if (types.includes("series")) conds.push("type IN ('Series','tvshows')");
  if (types.includes("episode")) conds.push("type = 'Episode'");
  if (conds.length) sql += ` AND (${conds.join(" OR ")})`;
  const rows = await env.DB.prepare(sql).bind(...args).all<{ v: string }>();
  const set = new Set<string>();
  for (const r of rows.results) for (const part of (r.v || "").split(" / ")) {
    const t = part.trim(); if (t) set.add(t);
  }
  const names = [...set].sort();
  const libScope = parent.startsWith("lib_") ? parent.slice(4) : "";
  // 查可用拼接封面（扫描时生成），只给有图的项挂 ImageTags
  let coverKeys = new Set<string>();
  try {
    const cv = await env.DB.prepare("SELECT key FROM covers").all<{ key: string }>();
    coverKeys = new Set(cv.results.map((r) => r.key));
  } catch { /* 表不存在时忽略 */ }
  const typeName = kind.charAt(0).toUpperCase() + kind.slice(1);
  const items = names.map((name) => {
    // Year/OfficialRating 的 Id 就是值本身；Genre/Tag/Studio 需要前缀，且带库作用域
    const scoped = kind === "year" || kind === "officialrating" ? name
      : libScope ? `l${libScope}_${name}` : name;
    const id = kind === "year" || kind === "officialrating" ? name : `${kind}_${scoped}`;
    const coverKey = kind === "year" || kind === "officialrating" ? "" : id;
    const hasCover = coverKey && coverKeys.has(coverKey);
    return {
      Name: name, Id: id, ServerId: "rust-em-server",
      Type: kind === "tag" ? "Tag" : typeName, IsFolder: false, MediaType: "Video",
      PrimaryImageAspectRatio: 0.6666666666666666,
      ImageTags: hasCover ? { Primary: `${id}_cover` } : {}, BackdropImageTags: [],
      ImageBlurHashes: {}, LocationType: "FileSystem",
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, PlayedPercentage: 0, UnplayedItemCount: 1 },
    };
  });
  return json({ Items: items, TotalRecordCount: items.length });
}

export async function embyFilters(env: Env, url: URL): Promise<Response> {
  // 与 rust-em / 标准 Emby 一致：
  //   Genres = [{Name, Id}]（带库作用域），Tags = string[]，
  //   OfficialRatings = string[]，Years = number[]（倒序）。
  const parent = url.searchParams.get("ParentId") || "";
  const libScope = parent.startsWith("lib_") ? parent.slice(4) : "";
  const scopeClause = libScope ? " AND library_id = " + Number(libScope) : "";

  const genreRows = await env.DB.prepare(
    `SELECT DISTINCT genres FROM items WHERE genres IS NOT NULL AND genres != ''${scopeClause}`,
  ).all<{ genres: string }>();
  const tagRows = await env.DB.prepare(
    `SELECT DISTINCT tags FROM items WHERE tags IS NOT NULL AND tags != ''${scopeClause}`,
  ).all<{ tags: string }>();
  const yearRows = await env.DB.prepare(
    `SELECT DISTINCT year FROM items WHERE year IS NOT NULL AND year != ''${scopeClause}`,
  ).all<{ year: string }>();
  const ratingRows = await env.DB.prepare(
    `SELECT DISTINCT mpaa FROM items WHERE mpaa IS NOT NULL AND mpaa != ''${scopeClause}`,
  ).all<{ mpaa: string }>();

  const split = (s: string) => String(s || "").split(" / ").map((x) => x.trim()).filter(Boolean);
  const gs = new Set<string>();
  genreRows.results.forEach((r) => split(r.genres).forEach((g) => gs.add(g)));
  const ts = new Set<string>();
  tagRows.results.forEach((r) => split(r.tags).forEach((t) => ts.add(t)));
  const rs = new Set<string>();
  ratingRows.results.forEach((r) => split(r.mpaa).forEach((x) => rs.add(x)));
  const ys = new Set<number>();
  yearRows.results.forEach((r) => { const n = Number(r.year); if (Number.isFinite(n)) ys.add(n); });

  const Genres = [...gs].sort().map((g) => ({
    Name: g,
    Id: `genre_${libScope ? `l${libScope}_${g}` : g}`,
  }));
  const Tags = [...ts].sort();
  const OfficialRatings = [...rs].sort();
  const Years = [...ys].sort((a, b) => b - a);
  return json({ Genres, Tags, OfficialRatings, Years });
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
        IsFolder: isFolder(row.type), ServerId: "rust-em-server",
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
    where += " AND (title LIKE ? OR COALESCE(num,'') LIKE ? OR REPLACE(COALESCE(num,''),'-','') LIKE ?"
      + " OR COALESCE(original_title,'') LIKE ? OR COALESCE(sort_title,'') LIKE ?"
      + " OR COALESCE(genres,'') LIKE ? OR COALESCE(tags,'') LIKE ?)";
    const like = `%${tk}%`;
    const nodash = `%${tk.replace(/-/g, "")}%`;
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
      ProductionYear: Number(r.year) || 0,
      RunTimeTicks: Math.max(0, Number(r.runtime) || 0) * 10_000_000,
      ImageTags: hasPoster ? { Primary: tag } : {},
      PrimaryImageTag: hasPoster ? tag : "",
      BackdropImageTags: [],
      OriginalTitle: r.original_title || undefined,
      // 剧集/单集搜索结果需要这些，客户端才能显示「剧名 S01E02」
      IndexNumber: isEp ? (r.episode_number ?? null) : null,
      ParentIndexNumber: isEp ? (r.season_number ?? null) : null,
      SeriesName: isEp || type === "Series" ? (r.series || r.title || null) : null,
      EpisodeTitle: isEp ? r.title : null,
    };
  });
  return json({ SearchHints: hints, TotalRecordCount: Number(totalRow?.c || 0) });
}

export async function embyLogout(request: Request, env: Env): Promise<Response> {
  // 登出不因写库失败而报错（如 D1 额度耗尽），客户端只需 204
  try {
    const token = tokenFromRequest(request);
    if (token) {
      const user = await userByToken(env, token);
      if (user) await removeUserSessions(env, user.id);
      await deleteToken(env, token);
    }
  } catch { /* ignore */ }
  return new Response(null, { status: 204 });
}

export async function requireUser(request: Request, env: Env): Promise<UserRow | null> {
  const token = tokenFromRequest(request);
  const user = token ? await userByToken(env, token) : null;
  if (!user) {
    // 客户端兼容排查：任何被拒的请求都记一行，能看出客户端到底发了哪些头和 token
    try {
      const u = new URL(request.url);
      await env.DB.prepare(
        "INSERT INTO auth_log (ts, path, ua, auth_hdr, body_keys, username, ok, note) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
      ).bind(
        nowSec(),
        (u.pathname + (u.search || "")).slice(0, 160),
        String(request.headers.get("User-Agent") || "").slice(0, 180),
        [
          request.headers.get("Authorization") ? "Authorization" : "",
          request.headers.get("X-Emby-Token") ? "X-Emby-Token" : "",
          request.headers.get("X-MediaBrowser-Token") ? "X-MediaBrowser-Token" : "",
          request.headers.get("X-Emby-Authorization") ? "X-Emby-Authorization" : "",
        ].filter(Boolean).join(",") || "无鉴权头",
        request.method,
        token ? `token=${token.slice(0, 8)}…` : "无 token",
        0,
        "401",
      ).run();
    } catch { /* ignore */ }
  }
  return user;
}

/* ---------- 演员（Persons） ---------- */

/** /Persons/{id} 或 /Persons/person_{name} */
export async function embyPerson(env: Env, rawId: string): Promise<Response> {
  const name = decodeURIComponent(rawId.replace(/^person_/, ""));
  const row = await env.DB.prepare(
    "SELECT * FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1",
  ).bind(Number(rawId) || -1, name).first<Record<string, any>>();
  if (!row) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
  const pid = `person_${encodeURIComponent(row.name)}`;
  const thumb = row.thumb || "";
  const hasThumb = Boolean(thumb);
  const thumbTag = hasThumb ? `tag_${pid}_${shortHash(thumb)}` : null;
  // 身体资料拼进 Overview（与 rust-em 一致）
  const phys: string[] = [];
  if (row.height_cm) phys.push(`身高: ${row.height_cm}cm`);
  if (row.weight_kg) phys.push(`体重: ${row.weight_kg}kg`);
  if (row.measurements) phys.push(`三围: ${row.measurements}`);
  if (row.cup_size) phys.push(`罩杯: ${row.cup_size}`);
  let overview = row.overview || "";
  if (phys.length) overview = `【人物资料】${phys.join(" · ")}\n\n${overview}`.trimEnd();
  // 参演数量（与 rust-em MovieCount/SeriesCount 一致）
  const cnt = await env.DB.prepare(
    `SELECT SUM(CASE WHEN type IN ('Movie','movies') THEN 1 ELSE 0 END) AS mc,
            SUM(CASE WHEN type IN ('Series','tvshows') THEN 1 ELSE 0 END) AS sc
       FROM items WHERE actors LIKE ?1`,
  ).bind(`%"name":"${row.name}"%`).first<{ mc: number; sc: number }>();
  const providerIds: Record<string, string> = {};
  if (row.tmdb_id) providerIds.Tmdb = String(row.tmdb_id);
  if (row.imdb_id) providerIds.Imdb = String(row.imdb_id);
  const sortName = row.sort_name || row.name;
  return json({
    Name: row.name,
    Id: pid,
    ServerId: "rust-em-server",
    Type: "Person",
    SortName: sortName,
    ForcedSortName: sortName,
    OriginalTitle: row.original_title || "",
    DateCreated: isoDate(row.date_created || 0),
    IsFolder: false,
    MediaType: "Video",
    Overview: overview,
    PremiereDate: row.birthday || null,
    EndDate: row.deathday || null,
    ProductionLocations: row.birthplace ? [row.birthplace] : [],
    ImageTags: hasThumb ? { Primary: thumbTag } : {},
    PrimaryImageTag: thumbTag,
    ProviderIds: providerIds,
    ExternalUrls: externalUrls("Person", String(row.tmdb_id || ""), String(row.imdb_id || ""), "", providerIds),
    BackdropImageTags: [],
    Taglines: row.taglines ? [row.taglines] : [],
    ProductionYear: Number(row.production_year) || 0,
    KnownForDepartment: row.known_for_department || "Acting",
    Gender: row.gender || "Unknown",
    HomePageUrl: row.home_page_url || null,
    MovieCount: Number(cnt?.mc) || 0,
    SeriesCount: Number(cnt?.sc) || 0,
    CanDelete: false,
    CanDownload: false,
    LocationType: "FileSystem",
    MediaSources: [],
    MediaStreams: [],
    LockedFields: [],
    LockData: false,
    RemoteTrailers: [],
    TagItems: [],
    GenreItems: [],
    Tags: [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: pid, ItemId: pid },
  });
}

/** /Persons/{id}/Items：该演员参演的作品 */
export async function embyPersonItems(env: Env, rawId: string, url: URL): Promise<Response> {
  const name = decodeURIComponent(rawId.replace(/^person_/, ""));
  const person = await env.DB.prepare("SELECT name FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1")
    .bind(Number(rawId) || -1, name).first<{ name: string }>();
  const realName = person?.name || name;
  const limit = Math.min(200, Number(url.searchParams.get("Limit")) || 100);
  // actors 列存 JSON，用 LIKE 粗筛后在 JS 里精确匹配
  const rows = await env.DB.prepare(
    "SELECT * FROM items WHERE actors LIKE ?1 AND type IN ('Movie','movies','Series') LIMIT ?2",
  ).bind(`%${realName}%`, limit).all<ItemRow>();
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
export async function embyPersonImage(env: Env, rawId: string, ctx?: ExecutionContext, userId = 1, isAdmin = false): Promise<Response> {
  const name = decodeURIComponent(rawId.replace(/^person_/, ""));
  const PNG_H = { "Content-Type": "image/png" };

  // 非管理员：只允许看"出现在其授权库作品里"的演员（与 rust-em 一致）
  if (!isAdmin) {
    try {
      const libs = await allowedLibs(env, userId, isAdmin);
      if (libs !== null) {
        if (!libs.length) return new Response(PNG, { headers: PNG_H });
        const ph = libs.map(() => "?").join(",");
        const hit = await env.DB.prepare(
          `SELECT 1 AS ok FROM items WHERE library_id IN (${ph}) AND actors LIKE ? LIMIT 1`,
        ).bind(...libs, `%"name":"${name}"%`).first<{ ok: number }>();
        if (!hit?.ok) return new Response(PNG, { headers: PNG_H });
      }
    } catch { /* 校验失败不阻塞 */ }
  }

  const row = await env.DB.prepare("SELECT thumb FROM persons WHERE id = ?1 OR name = ?2 LIMIT 1")
    .bind(Number(rawId) || -1, name).first<{ thumb: string | null }>();
  let thumb = row?.thumb || "";

  // 与 rust-em 一致：persons.thumb 为空时，从 items.actors JSON 里找该演员的 thumb
  if (!thumb) {
    for (const pattern of [`%"name":"${name}"%`, `%"name": "${name}"%`]) {
      const it = await env.DB.prepare(
        "SELECT actors FROM items WHERE actors LIKE ?1 AND actors != '' LIMIT 1",
      ).bind(pattern).first<{ actors: string }>();
      if (!it?.actors) continue;
      try {
        const arr = JSON.parse(it.actors) as { name?: string; thumb?: string }[];
        const found = arr.find((a) => a?.name === name && a?.thumb);
        if (found?.thumb) { thumb = found.thumb; break; }
      } catch { /* ignore */ }
    }
  }

  if (thumb && /^https?:\/\//i.test(thumb)) {
    // TMDB 的 /t/p/original/ 路径会 404（真实验证），w500 才有效。
    const tmdbFixed = thumb.replace(/image\.tmdb\.org\/t\/p\/original\//i, "image.tmdb.org/t/p/w500/");
    if (tmdbFixed !== thumb) thumb = tmdbFixed;
    // 优先用仓库里预下载的副本（scripts/actors.mjs 生成）：
    // CF Worker 直连 image.tmdb.org 不稳定，走 GitHub + 边缘缓存才可靠。
    try {
      // 新命名：meta/actors/<演员名>.jpg（直观好维护）
      const named = `meta/actors/${encodeURIComponent(actorFileSafe(name))}.jpg`;
      let cached = await githubRaw(named, env, ctx);
      // 兼容旧数据：meta/actors/<sha1(url) 前16位>.jpg
      if (!cached) {
        const key = await thumbKeyOf(thumb);
        cached = await githubRaw(`meta/actors/${key}.jpg`, env, ctx);
      }
      if (cached) {
        return new Response(cached.body, {
          headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
        });
      }
    } catch { /* 没有副本就回退到直接拉 TMDB */ }
    try {
      const res = await fetch(thumb, { signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        return new Response(res.body, {
          headers: { "Content-Type": res.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=86400" },
        });
      }
    } catch { /* fall through */ }
  }
  if (thumb) {
    // 先试缩略图，再试原图
    const t = await thumbRaw(thumb, env, ctx);
    const raw = t || await githubRaw(thumb, env, ctx);
    if (raw) {
      return new Response(raw.body, {
        headers: { "Content-Type": raw.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=86400" },
      });
    }
  }
  return new Response(PNG, { headers: PNG_H });
}

/** /Videos/{id}/Subtitles/{index}/Stream：外挂字幕 */

export async function embyResume(env: Env, userId: number, url: URL): Promise<Response> {
  const limit = Math.min(100, Math.max(1, intParam(url, "Limit", 30)));
  const parent = url.searchParams.get("ParentId") || "";
  let where = `ud.playback_position_ticks > 0
      AND (items.runtime = 0 OR ud.playback_position_ticks < items.runtime * 10000000)`;
  const params: unknown[] = [];
  if (parent.startsWith("lib_")) {
    where += " AND items.library_id = ?";
    params.push(Number(parent.slice(4)));
  }
  const rows = await env.DB.prepare(
    `SELECT items.* FROM items
       JOIN user_data ud ON ud.item_id = CAST(items.id AS TEXT) AND ud.user_id = ?
      WHERE ${where}
      ORDER BY ud.last_played_date DESC LIMIT ?`,
  ).bind(userId, ...params, limit).all<ItemRow>();
  const udMap = await loadUserData(env, rows.results.map((r) => r.id), userId);
  const opts = { streams: wantsMediaStreams(url) };
  const items = rows.results.map((r) => itemDto(r, udMap.get(String(r.id)), opts));
  return json({ Items: items, TotalRecordCount: items.length });
}

/** 收藏 / 取消收藏：POST/DELETE /Users/{uid}/FavoriteItems/{item_id} */
/** rust-em 同款 UserData 返回体：客户端要解析 JSON，空 body 会报 "type string is not a subtype" */
export function favoriteResponse(itemId: string, add: boolean): Response {
  return json({
    Played: false, PlayCount: 0, IsFavorite: add, PlaybackPositionTicks: 0,
    Key: itemId, ItemId: itemId,
  });
}

export async function embyFavorite(env: Env, userId: number, itemId: string, add: boolean): Promise<Response> {
  try { return await embyFavoriteInner(env, userId, itemId, add); }
  catch { return favoriteResponse(itemId, add); }
}

export async function embyFavoriteInner(env: Env, userId: number, itemId: string, add: boolean): Promise<Response> {
  const now = nowSec();
  // BoxSet 收藏（如 boxset_剧情）：写到 boxset_favorites（与 rust-em 一致）
  if (/^boxset_/i.test(itemId)) {
    if (add) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO boxset_favorites (user_id, boxset_id) VALUES (?1, ?2)",
      ).bind(userId, itemId).run();
    } else {
      await env.DB.prepare("DELETE FROM boxset_favorites WHERE user_id = ?1 AND boxset_id = ?2")
        .bind(userId, itemId).run();
    }
    return favoriteResponse(itemId, add);
  }
  // 演员收藏：person_xxx 字符串 id 直接写 user_data（rust-em 同款）
  let decodedId = itemId;
  try { decodedId = decodeURIComponent(itemId); } catch { /* 保留 */ }
  if (decodedId.startsWith("person_") || decodedId.startsWith("studio_")) {
    const exists = await env.DB.prepare(
      "SELECT 1 AS x FROM items WHERE actors LIKE ? OR directors LIKE ? LIMIT 1",
    ).bind(`%"name":"${decodedId.slice(7)}"%`, `%"name":"${decodedId.slice(7)}"%`).first<{ x: number }>();
    if (!exists) return new Response(null, { status: 404 });
    await env.DB.prepare(
      `INSERT INTO user_data (user_id, item_id, is_favorite, last_played_date)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(user_id, item_id) DO UPDATE SET is_favorite = excluded.is_favorite`,
    ).bind(userId, decodedId, add ? 1 : 0, String(now)).run();
    return favoriteResponse(itemId, add);
  }
  // 普通条目（含季/剧集/电影，id 可为负数）：user_data.is_favorite
  const id = Number(itemId);
  if (!Number.isFinite(id)) return new Response(null, { status: 404 });
  const exists = await env.DB.prepare("SELECT 1 AS x FROM items WHERE id = ?1").bind(id).first<{ x: number }>();
  if (!exists) return new Response(null, { status: 404 });
  await env.DB.prepare(
    `INSERT INTO user_data (user_id, item_id, is_favorite, last_played_date)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(user_id, item_id) DO UPDATE SET is_favorite = excluded.is_favorite`,
  ).bind(userId, String(id), add ? 1 : 0, String(now)).run();
  return favoriteResponse(itemId, add);
}

/** 标记已看 / 未看：POST/DELETE /Users/{uid}/PlayedItems/{item_id} */
export function playedResponse(itemId: string, played: boolean): Response {
  return json({
    Played: played, PlayCount: played ? 1 : 0, IsFavorite: false, PlaybackPositionTicks: 0,
    Key: itemId, ItemId: itemId,
  });
}

export async function embyPlayed(env: Env, userId: number, itemId: string, played: boolean): Promise<Response> {
  try { return await embyPlayedInner(env, userId, itemId, played); }
  catch { return playedResponse(itemId, played); }
}

export async function embyPlayedInner(env: Env, userId: number, itemId: string, played: boolean): Promise<Response> {
  const id = Number(itemId);
  if (!Number.isFinite(id)) return new Response(null, { status: 404 });
  const row = await env.DB.prepare("SELECT id, type, runtime FROM items WHERE id = ?1").bind(id)
    .first<{ id: number; type: string; runtime: number }>();
  if (!row) return new Response(null, { status: 404 });
  const now = nowSec();
  const ticks = played ? Math.max(1, Number(row.runtime) || 0) * 10_000_000 : 0;
  const count = played ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO user_data (user_id, item_id, play_count, playback_position_ticks, last_played_date)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(user_id, item_id) DO UPDATE SET play_count = excluded.play_count, playback_position_ticks = excluded.playback_position_ticks`,
  ).bind(userId, String(id), count, ticks, played ? String(now) : null).run();
  // 剧集/季：级联到子集
  if (row.type === "Series" || row.type === "Season") {
    const children = row.type === "Series"
      ? await env.DB.prepare("SELECT id FROM items WHERE series_id = ?1 AND type='Episode'").bind(id).all<{ id: number }>()
      : await env.DB.prepare("SELECT id FROM items WHERE parent_id = ?1 AND type='Episode'").bind(id).all<{ id: number }>();
    for (const c of children.results) {
      await env.DB.prepare(
        `INSERT INTO user_data (user_id, item_id, play_count, playback_position_ticks, last_played_date)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(user_id, item_id) DO UPDATE SET play_count = excluded.play_count, playback_position_ticks = excluded.playback_position_ticks`,
      ).bind(userId, String(c.id), count, ticks, played ? String(now) : null).run();
    }
  }
  return playedResponse(itemId, played);
}

/** 从"继续观看"移除：/Users/{uid}/Items/{item_id}/HideFromResume */
export async function embyHideFromResume(env: Env, userId: number, itemId: string): Promise<Response> {
  try { return await embyHideFromResumeInner(env, userId, itemId); }
  catch { return new Response(null, { status: 200 }); }
}

export async function embyHideFromResumeInner(env: Env, userId: number, itemId: string): Promise<Response> {
  const id = Number(itemId);
  if (!Number.isFinite(id)) return new Response(null, { status: 404 });
  await env.DB.prepare(
    "UPDATE user_data SET playback_position_ticks = 0 WHERE user_id = ?1 AND item_id = ?2",
  ).bind(userId, String(id)).run();
  return new Response(null, { status: 200 });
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

  const items = scored.map((x) => itemDto(x.row, opts ? undefined : undefined, opts));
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
  let startedSql = `SELECT DISTINCT e.series_id AS sid
      FROM items e
      JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
     WHERE e.type = 'Episode'
       AND (IFNULL(ud.play_count,0) > 0 OR IFNULL(ud.playback_position_ticks,0) > 0)`;
  const startedParams: unknown[] = [userId];
  if (seriesId) { startedSql += " AND e.series_id = ?"; startedParams.push(Number(seriesId)); }
  if (parentId) { startedSql += " AND e.parent_id = ?"; startedParams.push(Number(parentId)); }
  const started = await env.DB.prepare(startedSql).bind(...startedParams).all<{ sid: number }>();

  const picked: number[] = [];
  for (const row of started.results) {
    const sid = Number(row.sid);
    if (!sid) continue;
    // 该剧第一个未看的集（按季、集号排序）
    const ep = await env.DB.prepare(
      `SELECT e.id FROM items e
         LEFT JOIN user_data ud ON ud.item_id = CAST(e.id AS TEXT) AND ud.user_id = ?1
        WHERE e.type = 'Episode' AND e.series_id = ?2 AND IFNULL(ud.play_count,0) = 0
        ORDER BY IFNULL(e.season_number,0), IFNULL(e.episode_number,0)
        LIMIT 1`,
    ).bind(userId, sid).first<{ id: number }>();
    if (ep?.id) picked.push(Number(ep.id));
    if (picked.length >= limit) break;
  }

  if (!picked.length) return json({ Items: [], TotalRecordCount: 0 });
  const ph = picked.map(() => "?").join(",");
  const rows = await env.DB.prepare(`SELECT * FROM items WHERE id IN (${ph})`).bind(...picked).all<ItemRow>();
  const ordered = picked
    .map((id) => rows.results.find((r) => Number(r.id) === id))
    .filter(Boolean) as ItemRow[];

  const seriesMap = new Map<number, string>();
  for (const r of ordered) {
    const sid = Number(r.series_id) || 0;
    if (sid && !seriesMap.has(sid)) {
      const t = await env.DB.prepare("SELECT title FROM items WHERE id = ?1").bind(sid).first<{ title: string }>();
      seriesMap.set(sid, t?.title || "");
    }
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
export async function embyCounts(env: Env, url: URL, user: UserRow): Promise<Response> {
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
  });
}

/** Users/{id}/Items/Root：返回媒体库列表（部分客户端用它拿根节点） */
export async function embyUserRoot(env: Env, userId: number, isAdmin: boolean): Promise<Response> {
  const r = await embyViews(env, String(userId), isAdmin);
  const data = (await r.json()) as { Items?: unknown[] };
  return json({ Items: data.Items || [], TotalRecordCount: (data.Items || []).length });
}

/* ---------- BoxSet（合集）列表 ---------- */

/** 合集 ID：boxset_ + 名称 SHA256（与 rust-em 一致） */
export async function boxsetId(name: string): Promise<string> {
  return `boxset_${await sha256(name)}`;
}

/** 列出所有合集（/Items?IncludeItemTypes=BoxSet），支持 IsFavorite 与按库过滤 */
export async function embyBoxSets(env: Env, url: URL, user: UserRow): Promise<Response> {
  const isFav = (url.searchParams.get("Filters") || "").toLowerCase().includes("isfavorite");
  const parent = url.searchParams.get("ParentId") || "";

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

  const items = [];
  for (const name of names) {
    const id = await boxsetId(name);
    const isFavorite = favSet.has(id);
    const obj = {
      Name: name,
      Id: id,
      ServerId: "rust-em-server",
      Type: "BoxSet",
      IsFolder: true,
      MediaType: "Video",
      ImageTags: { Primary: id },
      BackdropImageTags: [],
      LocationType: "FileSystem",
      UserData: {
        PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: isFavorite, Played: false,
        PlayedPercentage: 0, UnplayedItemCount: 0,
      },
    };
    if (!isFav || isFavorite) items.push(obj);
  }

  return json({ Items: items, TotalRecordCount: items.length });
}

/** 合集详情：列出该合集中的影片（ListItemIds=boxset_xxx 或 /Items/{id}） */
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
  const matched: ItemRow[] = [];
  for (const r of rows.results) {
    for (const n of (r.set_name || "").split(" / ")) {
      if ((await boxsetId(n.trim())) === target) { matched.push(r); break; }
    }
  }
  const ud = await loadUserData(env, matched.map((r) => r.id), user.id);
  return json({
    Name: (matched[0]?.set_name || "").split(" / ")[0] || "",
    Id: target,
    ServerId: "rust-em-server",
    Type: "BoxSet",
    IsFolder: true,
    MediaType: "Video",
    LocationType: "FileSystem",
    ChildCount: matched.length,
    RecursiveItemCount: matched.length,
    ImageTags: { Primary: target },
    // 必须是数组：强类型客户端把 {} 反序列化成 String[] 会抛 "is not a subtype"
    BackdropImageTags: [],
    ProviderIds: {},
    Tags: [], TagItems: [], Genres: [], GenreItems: [], People: [], Studios: [], RemoteTrailers: [],
    UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
  });
}

/** /Items?ParentId=root 的媒体库列表（与 rust-em library_views_json 一致） */
export async function embyViewsAsItems(env: Env, user: UserRow, _kind: string): Promise<Response> {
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
  let coverKeys = new Set<string>();
  try {
    const cv = await env.DB.prepare("SELECT key FROM covers").all<{ key: string }>();
    coverKeys = new Set(cv.results.map((r) => r.key));
  } catch { /* ignore */ }
  const items = rows.results.map((lib) =>
    viewDto(lib, countMap.get(lib.id) ?? 0, coverKeys.has(`lib_${lib.id}`)),
  );
  return json({ Items: items, TotalRecordCount: items.length });
}

/* ============ 115 官方 API 播放（OAuth，pickcode 直链）============ */



/** 解析 115 签名 URL 的有效期（秒），用于缓存 TTL */
export function v115Ttl(url: string): number {
  try {
    const q = new URL(url).searchParams;
    for (const k of ["X-Amz-Expires", "expires", "Expire", "t"]) {
      const v = Number(q.get(k));
      if (!Number.isFinite(v) || v <= 0) continue;
      // 115 的 t 是【绝对过期时间戳】（秒），X-Amz-Expires 才是相对秒数。
      // 之前把 t 当相对值算，导致算出 86400 秒（24 小时），缓存里会留一天的失效链接。
      if (v > 1e9) {
        const sec = Math.floor((v - Date.now() / 1000));
        return Math.max(60, Math.min(sec - 60, 86400));
      }
      return Math.max(60, Math.min(v - 60, 86400));
    }
  } catch { /* ignore */ }
  return 300;
}

/**
 * 115 播放：/115/url/video?pickcode=&path=
 * 用 OAuth token 调 115 官方 API 拿签名直链，缓存后 302 给客户端。
 * 与 OpenList 方式并存：本接口只在 strm 指向 /115/url/video 时使用。
 */
/** 移动云盘 139 播放：strm 指向 /115/url/video139?fileId=...&path=... */
