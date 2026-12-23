import { LIVETV_VIEW_ID, LIVETV_VIEW_GUID, hex32 } from "./livetv";
import { authenticate, createSession, createToken, deleteToken, listSessions, stopPlaying, updatePlaying, userByToken } from "../infra/db";
import type { Env, ItemRow, LibraryRow, SessionRow, UserRow } from "../infra/types";
import { intParam, isoDate, json, nowSec, tokenFromRequest, SERVER_ID } from "../infra/util";
import { allowedLibs } from "../infra/perms";





import { bodyJson, clientInfo, itemDto, loadCoverMap, loadUserData, publicUser, userDto, viewDto, wantsMediaStreams } from "./shared";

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
  let sessionId: string, token: string;
  try {
    sessionId = await createSession(env, user, info.client, info.device);
    token = await createToken(env, user, sessionId);
  } catch (e) {
    console.error("[auth] createSession/createToken 失败:", e instanceof Error ? e.message : String(e));
    return json({ error: "session write failed", detail: String(e instanceof Error ? e.message : e).slice(0, 120) }, 503);
  }
  return json({
    User: userDto(user),
    SessionInfo: {
      Id: sessionId, UserId: String(user.id), UserName: user.username, IsActive: true,
      PlayableMediaTypes: ["Video"], LastActivityDate: new Date().toISOString(),
      LastPlaybackCheckIn: new Date().toISOString(), SupportsMediaControl: true, SupportsRemoteControl: true,
      Client: info.client || "", DeviceName: info.device || "",
    },
    AccessToken: token,
    ServerId: SERVER_ID,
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
  // 拼接封面：读 covers 表判断哪些库有封面（带 mtime 作为版本 tag）
  const coverMap = await loadCoverMap(env);
  const items = result.results.map((lib) => {
    const k = `lib_${lib.id}`;
    return viewDto(lib, countMap.get(lib.id) ?? 0, coverMap.has(k), coverMap.get(k) || 0);
  });
  // 直播 TV 入口：严格对照标准 Emby 4.8 基准（/tmp/emby_std/views.json）
  // Type="UserView"、Id="630" 数字、ParentId="1"、带 FileName/Path/32hex Guid。
  items.push(livetvViewDto());
  return json({ Items: items, TotalRecordCount: items.length });
}

/** 直播TV view DTO（共享给 /Views 和 /Items 顶层列表，确保各客户端都能看到直播入口） */
export function livetvViewDto(): Record<string, unknown> {
  return {
    Name: "直播 TV", ServerId: SERVER_ID,
    Id: LIVETV_VIEW_ID, Guid: LIVETV_VIEW_GUID,
    Etag: hex32("livetv_etag"), DateCreated: "2026-01-01T00:00:00.0000000Z",
    CanDelete: false, CanDownload: false,
    PresentationUniqueKey: hex32("livetv_presentation"),
    SortName: "直播 TV", ForcedSortName: "直播 TV",
    ExternalUrls: [], Path: "/config/metadata/views/livetv", Taglines: [], FileName: "livetv",
    RemoteTrailers: [], ProviderIds: {},
    // 标准Emby 4.8实抓：livetv view Type=UserView（爆米花/Yamby/Hills 都靠它识别）。
    IsFolder: true, ParentId: "1", Type: "UserView",
    UserData: { PlaybackPositionTicks: 0, IsFavorite: false, Played: false },
    ChildCount: 1, DisplayPreferencesId: hex32("livetv_display"),
    CollectionType: "livetv", ImageTags: {},
    BackdropImageTags: [], LockedFields: [], LockData: false,
  };
}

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
      if (item) nowPlaying = { Id: String(item.id), Name: item.title, Type: item.type, ServerId: SERVER_ID };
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
  // 上限保护：长生命周期 isolate 里这个 Map 只增不减（每个用户×条目一个键）
  if (progressThrottle.size > 5000) progressThrottle.clear();
  const prev = progressThrottle.get(key);
  if (!prev) { progressThrottle.set(key, { pos, at: now }); return true; }
  const posDelta = Math.abs(pos - prev.pos) / 10_000_000; // ticks -> 秒
  if (posDelta >= 30 || now - prev.at >= 120) {
    progressThrottle.set(key, { pos, at: now });
    return true;
  }
  return false;
}




/** 取本次请求对应的客户端/设备：优先按 token 定位会话，回退到该用户最近活跃的会话 */
async function whoIsPlaying(env: Env, request: Request, userId: number): Promise<{ client: string; device: string }> {
  // 优先用「本次请求」的头部/UA —— 这才是当前真正在播放的客户端。
  // 会话表只能作兜底：同一个人可能同时登录过多个客户端，按 token→session 取
  // 会是登录时的那个（比如早先的 AfuseKt），播放历史就会记错人。
  try {
    const live = clientInfo(request.headers);
    if (live.client && live.client !== "unknown") {
      return { client: live.client, device: live.device || "" };
    }
  } catch { /* 忽略，走会话兜底 */ }
  try {
    const tok = tokenFromRequest(request);
    if (tok) {
      const byToken = await env.DB.prepare(
        "SELECT s.client AS client, s.device AS device FROM tokens t JOIN sessions s ON s.id = t.session_id WHERE t.token = ?1",
      ).bind(tok).first<{ client: string | null; device: string | null }>();
      if (byToken) return { client: String(byToken.client || ""), device: String(byToken.device || "") };
    }
    const latest = await env.DB.prepare(
      "SELECT client, device FROM sessions WHERE user_id = ?1 ORDER BY last_activity DESC LIMIT 1",
    ).bind(userId).first<{ client: string | null; device: string | null }>();
    return { client: String(latest?.client || ""), device: String(latest?.device || "") };
  } catch {
    return { client: "", device: "" };
  }
}

/** 把「这次位置 - 上次位置」里正常播放的部分累加进 play_history.watched_sec */
async function accumulateWatch(env: Env, userId: number, itemId: number, position: number, who: { client: string; device: string }): Promise<void> {
  const open = await env.DB.prepare(
    "SELECT id, position_ticks FROM play_history WHERE user_id = ?1 AND item_id = ?2 AND ended_at = 0 ORDER BY id DESC LIMIT 1",
  ).bind(userId, String(itemId)).first<{ id: number; position_ticks: number }>();
  if (!open) {
    // 第一次上报：开一条「进行中」记录（ended_at=0 表示未结束）
    const item = await env.DB.prepare("SELECT title FROM items WHERE id = ?1")
      .bind(itemId).first<{ title: string | null }>();
    await env.DB.prepare(
      `INSERT INTO play_history (user_id, item_id, item_name, ended_at, position_ticks, duration_sec, watched_sec, client, device, completed)
       VALUES (?1, ?2, ?3, 0, ?4, ?5, 0, ?6, ?7, 0)`,
    ).bind(userId, String(itemId), String(item?.title || ""), position, Math.round(position / 10_000_000),
      who.client, who.device).run();
    return;
  }
  const delta = Math.round((position - Number(open.position_ticks || 0)) / 10_000_000);
  const add = delta > 0 && delta <= 90 ? delta : 0;   // 只看正常播放的增量
  await env.DB.prepare(
    `UPDATE play_history SET watched_sec = COALESCE(watched_sec, 0) + ?1, position_ticks = ?2, duration_sec = ?3 WHERE id = ?4`,
  ).bind(add, position, Math.round(position / 10_000_000), open.id).run();
}

export async function embyPlaying(request: Request, env: Env, user: UserRow, stop = false, pathItemId = ""): Promise<Response> {
  try {
    return await embyPlayingInner(request, env, user, stop, pathItemId);
  } catch {
    // 写库失败不干扰播放：客户端只关心 2xx，静默降级
    return new Response(null, { status: 204 });
  }
}


export async function embyPlayingInner(request: Request, env: Env, user: UserRow, stop: boolean, pathItemId = ""): Promise<Response> {
  const body = await bodyJson(request);
  // /Videos/{id}/Progress 的 id 在路径里，body 可能没有 ItemId；路径优先
  const itemId = Number(pathItemId || body.ItemId);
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
        // 看完判定：播到片长的 90% 就算「已看」——play_count+1、进度清零。
        // 之前 play_count 永远不累加（只有手动「标记已看」才写），
        // 所以客户端「已看」标记不亮、「继续观看」里永远挂着看完的片子。
        // 片长未知（runtime=0）时退化为「超过 5 分钟也算看完」。
        await env.DB.prepare(
          `INSERT INTO user_data (user_id, item_id, play_count, playback_position_ticks, last_played_date)
           SELECT ?1, ?2,
             CASE WHEN ?3 >= CASE WHEN rt > 0 THEN rt * 9000000 ELSE 3000000000 END THEN 1 ELSE 0 END,
             CASE WHEN ?3 >= CASE WHEN rt > 0 THEN rt * 9000000 ELSE 3000000000 END THEN 0 ELSE ?3 END,
             ?4
           FROM (SELECT COALESCE((SELECT runtime FROM items WHERE id = ?2), 0) AS rt)
           WHERE true   -- SQLite 要求 INSERT...SELECT + ON CONFLICT 之间必须有 WHERE，否则 near "DO" 语法错误
           ON CONFLICT(user_id, item_id) DO UPDATE SET
             -- 看完(+1)时，若上次完结时间在 5 分钟内则视为重复 Stopped 上报，不重复计数；
             -- 正常重看（间隔>5分钟）仍会 +1。
             play_count = CASE
               WHEN excluded.play_count = 1 AND (
                 user_data.last_played_date IS NULL OR
                 (CAST(strftime('%s','now') AS INTEGER) - CAST(user_data.last_played_date AS INTEGER)) > 300
               ) THEN user_data.play_count + 1
               ELSE user_data.play_count END,
             playback_position_ticks = excluded.playback_position_ticks,
             last_played_date = excluded.last_played_date`,
        ).bind(user.id, String(itemId), position, String(nowSec())).run();
      }
    }
    // 播放历史：停播时记一条（谁、什么片、播到哪、什么设备、是否看完）
    if (Number.isFinite(itemId) && itemId > 0 && position > 0) {
      try {
        const who = await whoIsPlaying(env, request, user.id);
        const item = await env.DB.prepare("SELECT title, runtime FROM items WHERE id = ?1")
          .bind(itemId).first<{ title: string | null; runtime: number | null }>();
        const rt = Number(item?.runtime || 0);
        const completed = rt > 0 ? position >= rt * 9000000 : position >= 3000000000;
        const closed = await env.DB.prepare(
          `UPDATE play_history SET ended_at = ?1, position_ticks = ?2, duration_sec = ?3, completed = ?4,
             client = CASE WHEN COALESCE(client,'') = '' THEN ?5 ELSE client END,
             device = CASE WHEN COALESCE(device,'') = '' THEN ?6 ELSE device END
           WHERE user_id = ?7 AND item_id = ?8 AND ended_at = 0`,
        ).bind(nowSec(), position, Math.round(position / 10_000_000), completed ? 1 : 0,
          who.client, who.device, user.id, String(itemId)).run();
        // 没有进行中的记录（客户端只发了 Stopped，没发过 Progress）→ 补一条
        if (!closed.meta.changes) {
          await env.DB.prepare(
            `INSERT INTO play_history (user_id, item_id, item_name, ended_at, position_ticks, duration_sec, watched_sec, client, device, completed)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9)`,
          ).bind(
            user.id, String(itemId), String(item?.title || ""), nowSec(), position,
            Math.round(position / 10_000_000), who.client, who.device,
            completed ? 1 : 0,
          ).run();
        }
        // 只留最近 5000 条，避免无限增长
        if (Math.random() < 0.05) {
          await env.DB.prepare(
            "DELETE FROM play_history WHERE id < (SELECT id FROM play_history ORDER BY id DESC LIMIT 1 OFFSET 5000)",
          ).run().catch(() => {});
        }
      } catch { /* 历史写入失败不影响播放 */ }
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
    // 真实观看时长：用相邻两次上报的位置差累加。
    // 位置差在 (0, 90s] 视为正常播放（客户端约每 10s 报一次）；
    // 超过 90s 说明是拖动/跳转，不计入；负数（回退）也不计。
    try {
      await accumulateWatch(env, user.id, itemId, position, await whoIsPlaying(env, request, user.id));
    } catch { /* 统计失败不影响播放 */ }
  }
  return new Response(null, { status: 204 });
}

/** 从 items 的某个分隔字段去重生成 Emby 筛选维度（Genre/Tag/Studio/OfficialRating） */


export async function embyLogout(request: Request, env: Env): Promise<Response> {
  // 登出不因写库失败而报错（如 D1 额度耗尽），客户端只需 204
  try {
    const token = tokenFromRequest(request);
    if (token) {
      // 只删当前 token 对应的 session。
      // 之前调 removeUserSessions(env, user.id) 会删掉该用户【所有设备】的 session，
      // 但只删当前 token —— B 设备 token 还有效、session 却没了（设备列表/播放状态丢失，
      // 还会造成「session 已删但 token 仍有效」的不一致）。
      const row = await env.DB.prepare("SELECT session_id FROM tokens WHERE token = ?1")
        .bind(token).first<{ session_id: string }>();
      const sid = String(row?.session_id || "");
      if (sid) await env.DB.prepare("DELETE FROM sessions WHERE id = ?1").bind(sid).run();
      await deleteToken(env, token);
    }
  } catch { /* ignore */ }
  return new Response(null, { status: 204 });
}


export async function requireUser(request: Request, env: Env): Promise<UserRow | null> {
  const token = tokenFromRequest(request);
  const user = token ? await userByToken(env, token) : null;
  // 只记录「带了 token 但无效」的情况：这才是客户端兼容问题的线索。
  // 完全没带 token 的请求（爬虫/扫描器）不写库 —— 否则任何人都能靠刷请求
  // 无限消耗 D1 写入额度（免费版每天 10 万），这也是 db.ts 里已经踩过的坑。
  if (!user && token) {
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

/** /Videos/{id}/Subtitles/{index}/Stream：外挂字幕 */

export async function embyResume(env: Env, userId: number, url: URL, isAdmin = false): Promise<Response> {
  const limit = Math.min(100, Math.max(1, intParam(url, "Limit", 30)));
  const parent = url.searchParams.get("ParentId") || "";
  let where = `ud.playback_position_ticks > 0
      AND (items.runtime = 0 OR ud.playback_position_ticks < items.runtime * 10000000)`;
  const params: unknown[] = [];
  if (parent.startsWith("lib_")) {
    where += " AND items.library_id = ?";
    params.push(Number(parent.slice(4)));
  }
  // 按用户可访问的库收窄：其它入口都做了，唯独「继续观看」漏了 ——
  // 管理员取消某用户库权限后，他仍能从继续观看看到片名/海报并直接起播
  const libs = await allowedLibs(env, userId, isAdmin);
  if (libs !== null) {
    if (!libs.length) return json({ Items: [], TotalRecordCount: 0 });
    where += ` AND items.library_id IN (${libs.map(() => "?").join(",")})`;
    params.push(...libs);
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
  // 直播频道数字 id（900000+，如 900001）：不在 items 表，用 channelByPublicId 反查；
  // 收藏写 user_data（标准 UserData 机制对频道通用）
  if (/^\d+$/.test(itemId)) {
    try {
      const { loadLiveChannels } = await import("../api/web/livetv");
      const { channelByPublicId } = await import("./livetv");
      const channels = await loadLiveChannels(env);
      if (channelByPublicId(channels, itemId)) {
        await env.DB.prepare(
          `INSERT INTO user_data (user_id, item_id, is_favorite, last_played_date) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(user_id, item_id) DO UPDATE SET is_favorite = excluded.is_favorite`,
        ).bind(userId, itemId, add ? 1 : 0, String(now)).run();
        return favoriteResponse(itemId, add);
      }
    } catch { /* 非频道，继续 */ }
  }
  // 标准 UUID id：查 name_ids 判断 kind（person/boxset），写对应收藏表。
  if (/^[0-9a-f]{8}-/.test(itemId)) {
    const meta = await env.DB.prepare("SELECT kind, name FROM name_ids WHERE id = ?1").bind(itemId).first<{ kind: string; name: string }>();
    if (meta?.kind === "boxset") {
      if (add) await env.DB.prepare("INSERT OR IGNORE INTO boxset_favorites (user_id, boxset_id) VALUES (?1, ?2)").bind(userId, itemId).run();
      else await env.DB.prepare("DELETE FROM boxset_favorites WHERE user_id = ?1 AND boxset_id = ?2").bind(userId, itemId).run();
      return favoriteResponse(itemId, add);
    }
    if (meta?.kind === "person") {
      const exists = await env.DB.prepare("SELECT 1 AS x FROM items WHERE actors LIKE ? OR directors LIKE ? LIMIT 1")
        .bind(`%"name":"${meta.name}"%`, `%"name":"${meta.name}"%`).first<{ x: number }>();
      if (!exists) return new Response(null, { status: 404 });
      await env.DB.prepare(
        `INSERT INTO user_data (user_id, item_id, is_favorite, last_played_date) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(user_id, item_id) DO UPDATE SET is_favorite = excluded.is_favorite`,
      ).bind(userId, itemId, add ? 1 : 0, String(now)).run();
      return favoriteResponse(itemId, add);
    }
  }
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
  catch (e) {
    // 之前吞掉所有异常返回假成功，客户端以为标记成功但库里没写，且掩盖真实错误。
    console.error("embyPlayed failed:", e);
    return new Response(null, { status: 500 });
  }
}


export async function embyPlayedInner(env: Env, userId: number, itemId: string, played: boolean): Promise<Response> {
  // 标准 UUID 虚拟条目（person/boxset/facet）：标记已看直接写 user_data（无级联）。
  if (/^[0-9a-f]{8}-/.test(itemId)) {
    const meta = await env.DB.prepare("SELECT kind FROM name_ids WHERE id = ?1").bind(itemId).first<{ kind: string }>();
    if (!meta) return new Response(null, { status: 404 });
    await env.DB.prepare(
      `INSERT INTO user_data (user_id, item_id, play_count, playback_position_ticks, last_played_date)
       VALUES (?1, ?2, ?3, 0, ?4)
       ON CONFLICT(user_id, item_id) DO UPDATE SET play_count = excluded.play_count, last_played_date = excluded.last_played_date`,
    ).bind(userId, itemId, played ? 1 : 0, played ? String(nowSec()) : null).run();
    return playedResponse(itemId, played);
  }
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
