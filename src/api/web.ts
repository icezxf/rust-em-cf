import { authenticate, createSession, createToken, hashUserPassword, updatePassword, userByToken } from "../infra/db";
import { strmPath } from '../infra/layout';
import type { Env, ItemRow, LibraryRow, UserRow } from "../infra/types";
import { json, nowSec, tokenFromRequest } from "../infra/util";
import { dispatchWorkflow } from "../infra/github";
import { allowedLibs } from "../infra/perms";
import { getDirectUrl, loadToken as loadV115Token } from "../drives/v115";
import { directById as d139Direct } from "../drives/drive139";
import { githubRaw } from "../emby/shared";

export async function requireUser(request: Request, env: Env): Promise<UserRow | null> {
  const token = tokenFromRequest(request);
  if (!token) return null;
  return await userByToken(env, token);
}

// 播放自检用的固定 UA：签链和探测都用它（115 直链绑 UA）
export const PLAYCHECK_UA = "EmbyPlayCheck/1.0";

export async function requireAdmin(request: Request, env: Env): Promise<UserRow | null> {
  const token = tokenFromRequest(request);
  if (!token) return null;
  const user = await userByToken(env, token);
  return user && user.is_admin === 1 ? user : null;
}

export async function webLogin(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { username?: string; password?: string };
  const user = await authenticate(env, body.username || "", body.password || "");
  if (!user) return json({ error: "用户名或密码错误" }, 401);
  // 面板登录也要建真实 session：之前只把随机 UUID 塞进 tokens.session_id，
  // sessions 表里没有对应行 → 活动设备列表看不到、登出删不到、播放状态关联不上（静默不一致）。
  // client/device 标成面板，便于和设备客户端区分。
  const sessionId = await createSession(env, user, "WebPanel", "管理面板");
  const token = await createToken(env, user, sessionId);
  return json({ token, user: { id: user.id, username: user.username, isAdmin: user.is_admin === 1 } });
}

export async function webConfig(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  return json({
    version: "0.3.0",
    openlist: "由网页端「同步」页管理（存储于 D1）",
    user: { id: user.id, username: user.username, isAdmin: user.is_admin === 1 },
  });
}

export async function webChangePassword(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const body = (await request.json().catch(() => ({}))) as {
    oldPassword?: string; newPassword?: string; newUsername?: string; targetUserId?: number;
  };
  // 管理员可以为其他用户重置密码（不需要旧密码）
  let targetId = user.id;
  if (body.targetUserId && body.targetUserId !== user.id) {
    if (user.is_admin !== 1) return json({ error: "forbidden" }, 403);
    targetId = Number(body.targetUserId);
  }
  const isSelf = targetId === user.id;
  if (isSelf) {
    const verified = await authenticate(env, user.username, body.oldPassword || "");
    if (!verified) return json({ error: "旧密码错误" }, 400);
  }
  if (body.newPassword) {
    if (body.newPassword.length < 4) return json({ error: "新密码至少 4 位" }, 400);
    // 统一走 updatePassword：按 passwordIterations 配置算哈希，并返回真实影响行数
    const changes = await updatePassword(env, targetId, body.newPassword);
    if (changes === 0) {
      return json({ error: `密码未更新：用户 id=${targetId} 不存在` }, 400);
    }
    // 改密后吊销该用户所有 token，避免旧 token 继续有效导致"看起来没生效"
    try { await env.DB.prepare("DELETE FROM tokens WHERE user_id = ?1").bind(targetId).run(); } catch { /* ignore */ }
  }
  // 改用户名（仅本人，或管理员改他人）
  if (body.newUsername && body.newUsername.trim() && body.newUsername.trim() !== user.username) {
    const name = body.newUsername.trim();
    if (name.length < 2) return json({ error: "用户名至少 2 位" }, 400);
    try {
      const res = await env.DB.prepare("UPDATE users SET username = ?1 WHERE id = ?2").bind(name, targetId).run();
      if (!res.meta || Number(res.meta.changes) === 0) {
        return json({ error: `用户名未更新：用户 id=${targetId} 不存在` }, 400);
      }
    } catch (e) {
      return json({ error: `用户名修改失败：${e instanceof Error ? e.message : "可能已存在"}` }, 400);
    }
  }
  return json({ status: "ok" });
}

/* ---------- 多用户管理（仅管理员） ---------- */

export async function webListUsers(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const users = await env.DB.prepare("SELECT id, username, is_admin, enable_live_tv FROM users ORDER BY id")
    .all<{ id: number; username: string; is_admin: number; enable_live_tv: number | null }>();
  const access = await env.DB.prepare("SELECT user_id, library_id FROM user_library_access")
    .all<{ user_id: number; library_id: number }>();
  const map = new Map<number, number[]>();
  for (const a of access.results) {
    if (!map.has(a.user_id)) map.set(a.user_id, []);
    map.get(a.user_id)!.push(Number(a.library_id));
  }
  return json({
    users: users.results.map((u) => ({
      id: u.id, username: u.username, isAdmin: u.is_admin === 1,
      enableLiveTv: u.enable_live_tv !== 0,
      libraryIds: u.is_admin === 1 ? null : (map.get(u.id) || []),
    })),
  });
}

export async function webCreateUser(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const body = (await request.json().catch(() => ({}))) as { username?: string; password?: string; isAdmin?: boolean; enableLiveTv?: boolean };
  const name = (body.username || "").trim();
  const pass = body.password || "";
  if (name.length < 2) return json({ error: "用户名至少 2 位" }, 400);
  if (pass.length < 4) return json({ error: "密码至少 4 位" }, 400);
  const hash = await hashUserPassword(env, pass);
  try {
    await env.DB.prepare("INSERT INTO users (username, password_hash, is_admin, enable_live_tv) VALUES (?1, ?2, ?3, ?4)")
      .bind(name, hash, body.isAdmin ? 1 : 0, body.enableLiveTv === false ? 0 : 1).run();
  } catch {
    return json({ error: "用户名已存在" }, 400);
  }
  const row = await env.DB.prepare("SELECT id FROM users WHERE username = ?1").bind(name).first<{ id: number }>();
  return json({ status: "ok", id: row?.id ?? 0 });
}

export async function webDeleteUser(request: Request, env: Env, id: number): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  if (id === 1) return json({ error: "不能删除主管理员" }, 400);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user_library_access WHERE user_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM tokens WHERE user_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM user_data WHERE user_id = ?1").bind(id),
    // 没有外键兜底：播放历史与合集收藏也要显式删，否则删完用户后
    // /api/history 仍会汇总出 "#7" 这种幽灵行
    env.DB.prepare("DELETE FROM play_history WHERE user_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM boxset_favorites WHERE user_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM users WHERE id = ?1").bind(id),
  ]);
  return json({ status: "ok" });
}

export async function webSetUserLibraries(request: Request, env: Env, id: number): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const body = (await request.json().catch(() => ({}))) as { libraryIds?: number[] };
  const ids = Array.isArray(body.libraryIds) ? body.libraryIds.map(Number).filter((n) => Number.isFinite(n)) : [];
  // 一次 batch 提交：之前是「先 DELETE 再逐条 INSERT」，中途失败/超时会让该用户变成零授权（被锁在门外）
  const stmts = [env.DB.prepare("DELETE FROM user_library_access WHERE user_id = ?1").bind(id)];
  for (const lid of ids) {
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO user_library_access (user_id, library_id) VALUES (?1, ?2)").bind(id, lid));
  }
  await env.DB.batch(stmts);
  return json({ status: "ok" });
}



/** 播放历史（管理员）：各用户用量 + 最近播放明细 */
export async function webHistory(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days") || 7)));
  const since = nowSec() - days * 86400;
  try {
    const users = await env.DB.prepare(
      `SELECT h.user_id AS id, COALESCE(u.username, '#' || h.user_id) AS name,
              COUNT(*) AS plays, COALESCE(SUM(h.watched_sec), 0) AS secs,
              MAX(h.ended_at) AS last_at
       FROM play_history h LEFT JOIN users u ON u.id = h.user_id
       WHERE h.ended_at >= ?1 GROUP BY h.user_id ORDER BY plays DESC`,
    ).bind(since).all<{ id: number; name: string; plays: number; secs: number; last_at: number }>();
    const recent = await env.DB.prepare(
      `SELECT h.id, h.item_id, h.item_name, h.ended_at, h.duration_sec, h.watched_sec, h.completed, h.client, h.device,
              COALESCE(u.username, '#' || h.user_id) AS user
       FROM play_history h LEFT JOIN users u ON u.id = h.user_id
       WHERE h.ended_at >= ?1 ORDER BY h.ended_at DESC LIMIT 60`,
    ).bind(since).all<Record<string, unknown>>();
    const totalPlays = users.results.reduce((n, r) => n + Number(r.plays || 0), 0);
    const totalSecs = users.results.reduce((n, r) => n + Number(r.secs || 0), 0);
    return json({
      days,
      users: users.results.map((r) => ({
        id: Number(r.id), name: String(r.name), plays: Number(r.plays),
        minutes: Math.round(Number(r.secs) / 60), lastAt: Number(r.last_at),
      })),
      recent: recent.results.map((r) => ({
        id: Number(r.id), itemId: String(r.item_id), item: String(r.item_name || ""),
        at: Number(r.ended_at),
        minutes: Math.round(Number(r.watched_sec || 0) / 60),          // 真实观看时长
        positionMinutes: Math.round(Number(r.duration_sec) / 60),      // 播到第几分钟
        completed: Number(r.completed) === 1, client: String(r.client || ""), device: String(r.device || ""),
        user: String(r.user),
      })),
      total: { plays: totalPlays, minutes: Math.round(totalSecs / 60) },
    });
  } catch {
    // 表还没建（首次部署）时返回空结构，前端显示空状态而不是报错
    return json({ days, users: [], recent: [], total: { plays: 0, minutes: 0 } });
  }
}

export async function webLibraries(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const isAdmin = user.is_admin === 1;
  const libs = await allowedLibs(env, user.id, isAdmin);
  let rows: { results: LibraryRow[] };
  if (libs === null) {
    rows = await env.DB.prepare("SELECT * FROM libraries ORDER BY sort_order, id").all<LibraryRow>();
  } else if (!libs.length) {
    rows = { results: [] } as { results: LibraryRow[] };
  } else {
    rows = await env.DB.prepare(
      `SELECT * FROM libraries WHERE id IN (${libs.map(() => "?").join(",")}) ORDER BY sort_order, id`,
    ).bind(...libs).all<LibraryRow>();
  }
  // 统计口径：剧集库数「部」（Series），电影库数「部」（Movie）；
  // 以前一律 COUNT(*)，剧集库会把每个分集都算一条，74 条记录其实只有 2 部剧
  const counts = await env.DB.prepare(
    "SELECT library_id, " +
    "SUM(CASE WHEN LOWER(type) IN ('series','season','episode') THEN 0 ELSE 1 END) AS unit_n, " +
    "SUM(CASE WHEN LOWER(type) IN ('series') THEN 1 ELSE 0 END) AS series_n, " +
    "SUM(CASE WHEN LOWER(type) = 'episode' THEN 1 ELSE 0 END) AS episode_n, " +
    "COUNT(*) AS all_n FROM items GROUP BY library_id",
  ).all<{ library_id: number; unit_n: number; series_n: number; episode_n: number; all_n: number }>();
  const countMap = new Map(
    counts.results.map((c) => {
      const series = Number(c.series_n) || 0;
      return [Number(c.library_id), {
        // 有剧集结构就按「部」统计；否则用条目数（电影）
        n: series > 0 ? series : (Number(c.unit_n) || 0),
        episodes: Number(c.episode_n) || 0,
        all: Number(c.all_n) || 0,
      }];
    }),
  );
  const libraries = rows.results.map((l: any) => {
    let paths: string[] = [];
    try {
      const arr = JSON.parse(String(l.paths || "[]"));
      if (Array.isArray(arr)) paths = arr.map((x) => String(x)).filter(Boolean);
    } catch { /* ignore */ }
    if (!paths.length) paths = [l.path];
    return {
      id: l.id, name: l.name, type: l.type,
      repoPath: l.local_dir || "", repoFullPath: l.path,
      repoPaths: paths.map((x: string) => x.replace(/^strm\//, "")),
      paths,
      driver: l.driver || "",
      account: l.account || "",
      root: l.root || "",
      itemCount: (countMap.get(Number(l.id)) || { n: 0 }).n,
      episodeCount: (countMap.get(Number(l.id)) || { n: 0 }).episodes,
    };
  });
  return json({ libraries });
}

/** GET /api/item-source?id= —— 条目对应的 strm 路径 / 播放地址 / 源盘路径（管理员） */
export async function webItemSource(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const id = Number(new URL(request.url).searchParams.get("id") || 0);
  if (!id) return json({ error: "缺少 id" }, 400);
  const row = await env.DB.prepare(
    "SELECT id, title, type, library_id, strm_path, strm_url, pick_code, size, mtime FROM items WHERE id = ?1",
  ).bind(id).first<Record<string, unknown>>();
  if (!row) return json({ error: "条目不存在" }, 404);
  const url = String(row.strm_url || "");
  let sourcePath = "";
  let fileId = "";
  let pickCode = String(row.pick_code || "");
  try {
    const u = new URL(url);
    sourcePath = u.searchParams.get("path") || "";
    fileId = u.searchParams.get("fileId") || u.searchParams.get("fid") || "";
    pickCode = pickCode || u.searchParams.get("pickcode") || u.searchParams.get("pick_code") || "";
  } catch { /* 不是 URL，原样展示 */ }
  return json({
    id: row.id, title: row.title, type: row.type, libraryId: row.library_id,
    strmPath: row.strm_path, strmUrl: row.strm_url, pickCode, fileId, sourcePath,
  });
}

/** 触发 GitHub Actions 同步 + 扫描（管理员） */
export async function webTrigger(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const token = env.GH_TOKEN;
  if (!token) return json({ error: "GH_TOKEN 未配置，无法触发 Actions" }, 400);
  const repo = env.MEDIA_REPO || "icezxf/rust-em-cf";
  const body = (await request.json().catch(() => ({}))) as {
    action?: string;   // sync-incremental | sync-full | sync-force | scan-incremental | scan-full | all
    shard?: string;
  };
  const act = body.action || "sync-incremental";
  // action 白名单：之前任意以 sync/scan 开头的字符串都能派生 inputs 传给 Actions，
  // shard 也原样透传 —— 误调/恶意构造可触发非预期的工作流输入组合（admin 权限内，但没必要留口子）
  const ALLOWED_ACTS = new Set(["sync-incremental", "sync-full", "sync-force", "scan-incremental", "scan-full", "all", "covers", "thumbs"]);
  if (!ALLOWED_ACTS.has(act)) return json({ error: `不支持的 action: ${act}` }, 400);
  if (body.shard && !/^[a-zA-Z0-9_-]{1,64}$/.test(String(body.shard))) {
    return json({ error: "shard 格式不合法" }, 400);
  }

  // 只同步 strm（不扫描）
  // 只扫描（不同步）
  // all：先同步再扫描（不改，保持兼容）
  type Job = { wf: string; inputs: Record<string, string> };
  const jobs: Job[] = [];
  // 一键生成封面/缩略图：合并到同一个 workflow（共享冷启动），用 target 区分
  if (act === "covers" || act === "thumbs") {
    jobs.push({ wf: "media-images.yml", inputs: { target: "all" } });
    const results = [];
    for (const j of jobs) {
      const r = await dispatchWorkflow(env, { wf: j.wf, inputs: j.inputs, repo });
      results.push(r.ok ? { workflow: j.wf, status: r.status } : { workflow: j.wf, status: r.status, error: r.error });
    }
    const failed = results.filter((r: any) => r.error);
    return json(failed.length ? { error: JSON.stringify(results) } : { status: "ok", results });
  }
  const full = act.endsWith("-full");
  if (act.startsWith("sync")) {
    // sync-full 现在是「重建映射」：只发 rebuild，不发 full（避免逐目录慢扫）。
    const inputs: Record<string, string> = {
      full: (full && act !== "sync-full") ? "true" : "false",
    };
    // 面板「重建映射」：目录改名/移动没反映时用，触发 115 重扫一遍目录（比全量快很多）。
    // 日常增量足够；强制重下仅在怀疑镜像文件损坏时使用。
    if (act === "sync-full") { inputs.rebuild = "true"; }
    // sync-force：强制重新下载（忽略已有文件）
    if (act === "sync-force") { inputs.full = "true"; inputs.force = "true"; }
    if (body.shard) inputs.shard = body.shard;
    jobs.push({ wf: "sync-openlist.yml", inputs });
  } else if (act.startsWith("scan")) {
    jobs.push({ wf: "scan.yml", inputs: { full: full ? "true" : "false" } });
  } else {
    jobs.push({ wf: "sync-openlist.yml", inputs: { full: "false" } });
    jobs.push({ wf: "scan.yml", inputs: { full: "false" } });
  }

  const results = [];
  for (const j of jobs) {
    const r = await dispatchWorkflow(env, { wf: j.wf, inputs: j.inputs, repo });
    results.push(r.ok ? { workflow: j.wf, status: r.status } : { workflow: j.wf, status: r.status, error: r.error });
  }
  const failed = results.filter((r: any) => r.error);
  return json(failed.length ? { error: JSON.stringify(results) } : { status: "ok", results });
}

/**
 * 接收 bili-sync-up 的通知 → 只触发 139（移动云盘）的增量同步（115 不动）。
 * 鉴权：X-CI-Token（ciAuthorized，与 /api/115/refresh 同一把 CI 密钥）。
 * 只认 event=cloud_changes：bili-sync-up 的其它通知（scan_completion / error / …）
 * 也走同一个 webhook URL，不拦会让每轮扫描都白跑一次同步。
 */
const NOTIFY139_TOKEN_KEY = "notify139_token";
function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a).map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** 通知同步 token：首次访问时生成随机值存 D1 settings，面板可查看/重新生成。 */
async function notify139Token(env: Env, rotate = false): Promise<string> {
  if (!rotate) {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1")
      .bind(NOTIFY139_TOKEN_KEY)
      .first<{ value: string }>();
    if (row?.value) return row.value;
  }
  const next = randomHex(16);
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(NOTIFY139_TOKEN_KEY, next)
    .run();
  return next;
}
/** 定长比较，避免时序侧信道（与 ciAuthorized 同款） */
function sameToken(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 面板：查看 / 重新生成通知同步 token（管理员）。POST = 重新生成（旧的立刻失效）。 */
export async function webNotify139Token(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const rotate = request.method === "POST";
  const token = await notify139Token(env, rotate);
  return json({
    token,
    url: new URL(request.url).origin + "/api/notify/mobile139",
    rotated: rotate,
  });
}

/**
 * 接收 bili-sync-up 的通知 → 只触发 139（移动云盘）的增量同步（115 不动）。
 * 鉴权：面板显示的那个 token（X-CI-Token）；面板管理员会话也可直接调用（方便测试）。
 * 任意通知都触发（cloud_changes / scan_completion / test_notification …）：
 * 同步本身是幂等全树对比，多触发一次无害。
 */
export async function webNotify139(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) {
    const want = await notify139Token(env).catch(() => "");
    const got = request.headers.get("X-CI-Token") || "";
    if (!sameToken(got, want)) return json({ error: "unauthorized" }, 401);
  }
  const body = (await request.json().catch(() => ({}))) as { event?: string; title?: string };
  const event = String(body.event || "");
  // 一次 bili 扫描会发两条通知：scan_completion（扫描汇总）和 cloud_changes（云盘变化）。
  // 只认 cloud_changes，否则一次扫描触发两次 139 同步（重复且浪费 115/139 额度）。
  // 面板管理员手动调用（body 无 event）仍放行，方便手动测试。
  const isAdmin = await requireAdmin(request, env);
  if (event && event !== "cloud_changes" && !isAdmin) {
    return json({ status: "ignored", event }, 200);
  }
  const repo = env.MEDIA_REPO || "icezxf/rust-em-cf";
  const r = await dispatchWorkflow(env, {
    wf: "sync-openlist.yml",
    inputs: { full: "false", driver: "139" },
    repo,
  });
  if (!r.ok) return json({ error: r.error || "触发 139 同步失败" }, 502);
  return json({ status: "ok", driver: "139", event: event || "manual" }, 202);
}

export async function webDeleteLibrary(request: Request, env: Env, id: number): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  // 删库是常规操作，但 ID 一变客户端缓存的 ParentId 就全部失效。
  // 删之前把 path->id 记下来，下次用同一路径重建时复用同一个 ID。
  try {
    const lib = await env.DB.prepare("SELECT path FROM libraries WHERE id = ?1").bind(id).first<{ path: string }>();
    if (lib?.path) {
      const raw = await env.DB.prepare("SELECT value FROM settings WHERE key = 'lib_id_map'").first<{ value: string }>();
      let map: Record<string, number> = {};
      try { map = raw?.value ? JSON.parse(raw.value) : {}; } catch { map = {}; }
      map[lib.path] = id;
      await env.DB.prepare(
        "INSERT INTO settings (key, value) VALUES ('lib_id_map', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).bind(JSON.stringify(map)).run();
    }
  } catch { /* 记不住也不影响删除 */ }
  // 没有外键级联：删库前先清掉条目关联数据，否则 user_data / play_history 变成孤儿；
  // 更糟的是 scan-offline 对 Series/Season 用「目录路径哈希」当 id，同名目录删了再建会复用同一个 id，
  // 旧的观看进度会被新条目直接继承。
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user_data WHERE item_id IN (SELECT CAST(id AS TEXT) FROM items WHERE library_id = ?1)").bind(id),
    env.DB.prepare("DELETE FROM play_history WHERE item_id IN (SELECT CAST(id AS TEXT) FROM items WHERE library_id = ?1)").bind(id),
    env.DB.prepare("DELETE FROM boxset_favorites WHERE boxset_id IN (SELECT CAST(id AS TEXT) FROM items WHERE library_id = ?1)").bind(id),
    env.DB.prepare("DELETE FROM user_library_access WHERE library_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM items WHERE library_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM libraries WHERE id = ?1").bind(id),
  ]);
  return json({ status: "ok" });
}

/** 管理员查看最近的 Emby 登录尝试（排查客户端兼容性用，不含密码） */
export async function webAuthLog(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  try {
    const rows = await env.DB.prepare(
      "SELECT id, ts, path, ua, auth_hdr, body_keys, username, ok, note FROM auth_log ORDER BY id DESC LIMIT 30",
    ).all();
    return json({
      Items: (rows.results as Record<string, unknown>[]).map((r) => ({
        ...r,
        time: new Date(Number(r.ts) * 1000).toISOString(),
      })),
    });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
}

/** 临时排查：最近的 Emby 请求流水（含未返回的） */
export async function webReqLog(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  try {
    const limit = Math.min(200, Number(new URL(request.url).searchParams.get("limit") || 60));
    const rows = await env.DB.prepare(
      "SELECT id, ts, method, path, query, status, token, body, client, duration_ms FROM req_log ORDER BY id DESC LIMIT ?1",
    ).bind(limit).all();
    return json({
      Items: (rows.results as Record<string, unknown>[]).map((r) => ({
        ...r,
        time: new Date(Number(r.ts) * 1000).toISOString().slice(11, 19),
      })),
    });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
}

/* ---------- 网盘驱动管理（139 / OpenList） ---------- */
import { getAuth as d139Auth } from "../drives/drive139";
import { listDir as olListDir, firstAccount as olFirst } from "../drives/driveopenlist";
import { listAccounts as listDriveAccounts, upsertAccount as upsertDriveAccount } from "../drives/driveaccounts";






export async function webGhBlob(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const token = env.GH_TOKEN || "";
  const repo = env.MEDIA_REPO || "icezxf/rust-em-cf";
  if (!token) return json({ error: "no GH_TOKEN" }, 500);
  const body = (await request.json().catch(() => ({}))) as { path?: string; content?: string };
  if (!body.path || !body.content) return json({ error: "bad request" }, 400);
  const r = await fetch(`https://api.github.com/repos/${repo}/git/blobs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "rust-em-cf",
    },
    body: JSON.stringify({ content: body.content, encoding: "base64" }),
  });
  const j = (await r.json().catch(() => ({}))) as { sha?: string; message?: string };
  return json({ ok: !!j.sha, sha: j.sha || "", status: r.status, msg: j.message || "" });
}

export async function webItems(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const libraryId = Number(url.searchParams.get("library_id") || 0);
  const limit = Math.min(120, Math.max(1, Number(url.searchParams.get("limit") || 60)));
  const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
  const parentId = Number(url.searchParams.get("parent_id") || 0);
  let where = libraryId ? "library_id = ?1" : "1=1";
  const params: unknown[] = libraryId ? [libraryId] : [];
  if (parentId) {
    // 点进某部剧 → 显示它的季
    // where 的初值恒为可拼接的表达式（library_id = ?1 或 1=1），这里必须用 AND，
    // 之前 libraryId=0 && parentId>0 会拼出 "... WHERE 1=1 WHERE series_id=?" → SQL 语法错误 500
    where += " AND series_id = ?" + (params.length + 1);
    params.push(parentId);
    where += " AND type = 'Season'";
  } else if (libraryId) {
    const lib = await env.DB.prepare("SELECT type FROM libraries WHERE id = ?1").bind(libraryId).first<{ type: string }>();
    // 剧集库顶层只显示 Series，电影库显示 Movie
    const wantType = lib?.type === "tvshows" ? "Series" : "Movie";
    where += " AND type = '" + wantType + "'";
  }
  const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM items WHERE ${where}`).bind(...params).first<{ c: number }>();
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE ${where} ORDER BY title LIMIT ? OFFSET ?`,
  ).bind(...params, limit, offset).all<ItemRow>();
  return json({ items: rows.results.map((r) => rewriteItemImages(r as unknown as Record<string, unknown>)), total: total?.c ?? 0, parentId });
}

/**
 * 媒体图片代理：/api/media?p=<仓库内相对路径>
 * - 只放行图片扩展名，路径不允许 ..
 * - 先走仓库（8 层缓存），仓库没有时 githubRaw 会兜底到 OneDrive（媒体库根在网盘时）
 * - 图片不需要登录：海报/封面本身不含隐私，且 <img> 带不了 Authorization 头
 */
export async function webMedia(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const p = (url.searchParams.get("p") || "").replace(/^\/+/, "");
  if (!p || p.includes("..") || !/\.(jpe?g|png|webp|gif)$/i.test(p)) return new Response("not found", { status: 404 });
  const raw = await githubRaw(p, env, ctx);
  if (!raw) return new Response("not found", { status: 404 });
  const h = new Headers(raw.headers);
  h.set("Cache-Control", "public, max-age=86400");
  h.set("X-Media", raw.headers.get("X-Img-Cache") || "miss");
  return new Response(raw.body, { status: 200, headers: h });
}

/** 把库里存的仓库相对路径改写成图片代理地址（面板 <img> 直接可用） */
export const mediaUrl = (p: string | null | undefined) =>
  p ? `/api/media?p=${encodeURIComponent(p.replace(/^\/+/, ""))}` : "";

/** 把一条 item 的图片字段全部改成代理地址 */
export function rewriteItemImages<T extends Record<string, unknown>>(row: T): T {
  const out = { ...row } as Record<string, unknown>;
  for (const k of ["poster", "fanart", "logo_path", "thumb_path", "banner_path"]) {
    const v = out[k];
    if (typeof v === "string" && v && !v.startsWith("/api/media")) out[k] = mediaUrl(v);
  }
  return out as T;
}

export async function webDebug(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const now = Math.floor(Date.now() / 1000);

  // 统计
  const libraries = await env.DB.prepare(
    "SELECT l.id,l.name,l.type,l.path, " +
    "(SELECT SUM(CASE WHEN LOWER(i.type)='series' THEN 1 ELSE 0 END) FROM items i WHERE i.library_id=l.id) AS series_n, " +
    "(SELECT COUNT(*) FROM items i WHERE i.library_id=l.id) AS item_count FROM libraries l ORDER BY l.id",
  ).all<{ id: number; name: string; type: string; path: string; item_count: number; series_n: number }>();
  const total = await env.DB.prepare("SELECT COUNT(*) AS c FROM items").first<{ c: number }>();
  const meta = await env.DB.prepare(
    "SELECT COUNT(*) c, SUM(CASE WHEN poster IS NOT NULL AND poster!='' THEN 1 ELSE 0 END) p, SUM(CASE WHEN strm_url IS NOT NULL AND strm_url!='' THEN 1 ELSE 0 END) u FROM items",
  ).first<{ c: number; p: number; u: number }>();
  const persons = await env.DB.prepare(
    "SELECT COUNT(*) c, SUM(CASE WHEN overview IS NOT NULL AND overview!='' THEN 1 ELSE 0 END) bio, SUM(CASE WHEN thumb IS NOT NULL AND thumb!='' THEN 1 ELSE 0 END) thumb FROM persons",
  ).first<{ c: number; bio: number; thumb: number }>();
  const d1 = { items: total?.c ?? 0, withPoster: meta?.p ?? 0, withUrl: meta?.u ?? 0,
    persons: persons?.c ?? 0, personsWithBio: persons?.bio ?? 0, personsWithThumb: persons?.thumb ?? 0 };

  // 外部检查全部并行 + 单项硬超时：之前串行执行总耗时 86s，
  // 直接触发 Worker 限制（error 1101），前端只看到「诊断失败」。
  const withTimeout = <T,>(p: Promise<T>, ms: number, label: string): Promise<T> =>
    Promise.race([
      p,
      new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${label} 超时（${ms / 1000}s）`)), ms)),
    ]);

  const [v115r, olr, playbackr, d139r] = await Promise.allSettled([
    // 115 授权
    (async () => {
      const tok = await withTimeout(loadToken(env), 12000, "115 授权");
      return tok
        ? { ok: true, uid: tok.uid, appId: tok.app_id, expiresAt: tok.expires_at,
            expired: tok.expires_at < now, minutesLeft: Math.round((tok.expires_at - now) / 60) }
        : { ok: false, error: "未授权" };
    })(),
    // OpenList 连通
    (async () => {
      const acc = await olFirst(env);
      if (!acc) return { ok: false, error: "未配置 OpenList 实例" };
      const entries = await withTimeout(olListDir(env, acc.id, "/"), 6000, "OpenList");
      return { ok: true, base: acc.address, entries: entries.map((x) => x.name) };
    })(),
    // 播放探活（本进程解析一条直链）
    (async () => {
      const sample = await env.DB.prepare(
        "SELECT id,title,pick_code FROM items WHERE COALESCE(pick_code,'')!='' LIMIT 1",
      ).first<{ id: number; title: string; pick_code: string }>();
      if (!sample) return { ok: false, error: "没有可用于探活的条目" };
      const token = await withTimeout(loadV115Token(env), 12000, "115 授权");
      if (!token) return { ok: false, error: "115 未授权" };
      const ua = "Mozilla/5.0 (diagnostic)";
      const tries = await Promise.allSettled([
        withTimeout(getDirectUrl(token, sample.pick_code, ua, "", { env }), 8000, "115 取链"),
      ]);
      let link = "";
      for (const t of tries) if (t.status === "fulfilled" && t.value) { link = t.value; break; }
      if (!link) {
        const errs = tries.map((t) => t.status === "rejected" ? String(t.reason?.message || t.reason) : "").filter(Boolean);
        return { ok: false, error: errs[0] ? errs.join(" / ").slice(0, 120) : "解析返回空（115 拒绝或文件已删除）" };
      }
      let host = "";
      try { host = new URL(link).host; } catch { /* ignore */ }
      return { ok: !!host, status: "直链", host, itemId: sample.id, title: sample.title };
    })(),
    // 139 授权
    (async () => {
      const auth = await d139Auth(env);
      if (!auth) return { ok: false, error: "未授权" };
      const expired = auth.expires > 0 && auth.expires < Date.now();
      const daysLeft = auth.expires > 0 ? Math.round((auth.expires - Date.now()) / 86400000) : -1;
      return { ok: true, expired, account: auth.account, daysLeft };
    })(),
  ]);
  const val = (r: PromiseSettledResult<Record<string, unknown>>) =>
    r.status === "fulfilled" ? r.value : { ok: false, error: String((r.reason as Error)?.message || r.reason).slice(0, 120) };
  const v115 = val(v115r);
  const ol = val(olr);
  const playback = val(playbackr);
  const d139 = val(d139r);

  // 直链持久缓存统计（play_cache 表）
  const cacheStat = { valid: 0, expired: 0 };
  try {
    const now = Math.floor(Date.now() / 1000);
    const row = await env.DB.prepare(
      "SELECT SUM(CASE WHEN expires > ?1 THEN 1 ELSE 0 END) AS valid, " +
      "SUM(CASE WHEN expires <= ?1 THEN 1 ELSE 0 END) AS expired, COUNT(*) AS total FROM play_cache",
    ).bind(now).first<{ valid: number | null; expired: number | null; total: number }>();
    cacheStat.valid = Number(row?.valid || 0);
    cacheStat.expired = Number(row?.expired || 0);
  } catch { /* 表不存在时忽略 */ }

  // 诊断口径：未配置的可选网盘算「跳过」不算故障；缓存为空是正常态（直连优先，缓存只是加速）。
  const checks = [
    { name: "D1 数据库", ok: (d1.items || 0) > 0, detail: `条目 ${d1.items}，媒体库 ${libraries.results.length}` },
    { name: "115 授权", ok: !!v115.ok && !v115.expired, detail: v115.ok ? `UID ${String(v115.uid).slice(0, 10)}… 剩余 ${v115.minutesLeft} 分钟` : String(v115.error) },
    { name: "139 授权", ok: !!d139.ok && !d139.expired, detail: d139.ok ? (d139.expired ? "已过期" : `账号 ${String(d139.account)}… 剩余 ${String(d139.daysLeft)} 天`) : String(d139.error) },
    { name: "OpenList 连通", ok: !!ol.ok || String(ol.error).includes("未配置"), detail: ol.ok ? (ol.base as string) : (String(ol.error).includes("未配置") ? "未配置（跳过）" : String(ol.error)) },
    { name: "播放探活", ok: !!playback.ok, detail: playback.ok ? `${playback.status} → ${playback.host}` : String(playback.error) },
    { name: "演员元数据", ok: (persons?.bio ?? 0) > 0, detail: `${persons?.bio ?? 0}/${persons?.c ?? 0} 有简介` },
    { name: "直链缓存", ok: true, detail: `有效 ${cacheStat.valid} 条，过期 ${cacheStat.expired} 条（缓存为空属正常，直连优先）` },
  ];
  const healthy = checks.filter((c) => c.ok).length;
  return json({
    summary: { healthy, total: checks.length, ok: healthy === checks.length, text: `系统状态：${healthy}/${checks.length} 项正常` },
    checks,
    stats: { d1, libraries: libraries.results },
    detail: { v115, ol, playback },
    generatedAt: new Date().toISOString(),
  });
}

/* ---------- 媒体库管理（管理员） ---------- */

export async function webCreateLibrary(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const b = (await request.json().catch(() => ({}))) as {
    name?: string; type?: string; repoPath?: string; repoPaths?: string[];
    driver?: string; account?: string; root?: string;
  };
  const libDriver = String(b.driver || "").trim().toLowerCase();
  const libAccount = String(b.account || "").trim();
  const libRoot = String(b.root || "").replace(/^\/+|\/+$/g, "");
  if (libDriver && !LIB_DRIVERS.includes(libDriver)) {
    return json({ error: `不支持的驱动：${libDriver}（可选 ${LIB_DRIVERS.join(" / ")}）` }, 400);
  }
  const name = (b.name || "").trim();
  const type = b.type === "tvshows" ? "tvshows" : "movies";
  // repoPath 是仓库 strm/ 下的相对目录，如 "电影" / "寒战 (2012)"
  const rawPaths = Array.isArray(b.repoPaths) && b.repoPaths.length ? b.repoPaths : [b.repoPath || ""];
  const repoPaths = [...new Set(rawPaths.map((x) => String(x ?? "").replace(/^\/+|\/+$/g, "")).filter(Boolean))];
  const localDir = repoPaths[0] || "";
  if (!name) return json({ error: "请填写媒体库名称" }, 400);
  if (!repoPaths.length) return json({ error: "请选择仓库 strm 下的目录" }, 400);
  const prefix = libraryPrefix(libDriver, libAccount, libRoot);
  // paths 存「相对库根」的目录；path 带 驱动/账号/根 前缀（Emby 文件夹视图按该前缀匹配）
  const pathsJson = JSON.stringify(repoPaths);
  const pathRel = [prefix, localDir].filter(Boolean).join("/");
  const sortOrder = (await env.DB.prepare("SELECT COALESCE(MAX(sort_order),0)+1 AS n FROM libraries")
    .first<{ n: number }>())?.n ?? 1;
  // 如果这个路径之前被删过，复用它的旧 ID —— 否则客户端缓存的 lib_X 会全部失效
  let reuseId = 0;
  try {
    const raw = await env.DB.prepare("SELECT value FROM settings WHERE key = 'lib_id_map'").first<{ value: string }>();
    const map: Record<string, number> = raw?.value ? JSON.parse(raw.value) : {};
    const remembered = Number(map[strmPath(localDir)] || map[localDir] || 0);
    if (remembered > 0) {
      const taken = await env.DB.prepare("SELECT 1 AS x FROM libraries WHERE id = ?1").bind(remembered).first<{ x: number }>();
      if (!taken) reuseId = remembered;
    }
  } catch { /* ignore */ }
  try {
    if (reuseId > 0) {
      await env.DB.prepare(
        `INSERT INTO libraries (id, name, type, path, local_dir, created_at, sort_order, paths, driver, account, root)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      ).bind(reuseId, name, type, strmPath(pathRel), localDir, nowSec(), sortOrder, pathsJson, libDriver, libAccount, libRoot).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO libraries (name, type, path, local_dir, created_at, sort_order, paths, driver, account, root)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      ).bind(name, type, strmPath(pathRel), localDir, nowSec(), sortOrder, pathsJson, libDriver, libAccount, libRoot).run();
    }
  } catch (e) {
    return json({ error: String(e) }, 400);
  }
  const row = await env.DB.prepare("SELECT id FROM libraries WHERE local_dir = ?1").bind(localDir).first<{ id: number }>();
  return json({ status: "ok", id: row?.id ?? 0, localDir, repoPaths });
}

export async function webUpdateLibrary(request: Request, env: Env, id: number): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const b = (await request.json().catch(() => ({}))) as {
    name?: string; type?: string; repoPath?: string; repoPaths?: string[];
    driver?: string; account?: string; root?: string;
  };
  const cur = await env.DB.prepare("SELECT name, type, path, local_dir, paths, driver, account, root FROM libraries WHERE id = ?1").bind(id)
    .first<{ name: string; type: string; path: string; local_dir: string | null; paths: string | null; driver: string | null; account: string | null; root: string | null }>();
  if (!cur) return json({ error: "媒体库不存在" }, 404);
  const name = (b.name || cur.name).trim();
  const type = b.type ? (b.type === "tvshows" ? "tvshows" : "movies") : cur.type;
  const curPaths = (() => {
    try { const a = JSON.parse(String(cur.paths || "[]")); if (Array.isArray(a) && a.length) return a.map((x) => String(x).replace(/^strm\//, "")); } catch { /* ignore */ }
    return [cur.local_dir || ""].filter(Boolean);
  })();
  const rawPaths = Array.isArray(b.repoPaths) && b.repoPaths.length ? b.repoPaths : curPaths;
  const repoPaths = [...new Set(rawPaths.map((x) => String(x ?? "").replace(/^\/+|\/+$/g, "")).filter(Boolean))];
  const repoPath = repoPaths[0] || "";
  const libDriver = b.driver !== undefined ? String(b.driver || "").trim().toLowerCase() : (cur.driver || "");
  const libAccount = b.account !== undefined ? String(b.account || "").trim() : (cur.account || "");
  const libRoot = b.root !== undefined ? String(b.root || "").replace(/^\/+|\/+$/g, "") : (cur.root || "");
  if (libDriver && !LIB_DRIVERS.includes(libDriver)) {
    return json({ error: `不支持的驱动：${libDriver}` }, 400);
  }
  const updPrefix = libraryPrefix(libDriver, libAccount, libRoot);
  const updPath = strmPath([updPrefix, repoPath].filter(Boolean).join("/"));
  const updPathsJson = JSON.stringify(repoPaths);
  await env.DB.prepare(
    "UPDATE libraries SET name = ?1, type = ?2, path = ?3, local_dir = ?5, paths = ?6, driver = ?7, account = ?8, root = ?9 WHERE id = ?4",
  ).bind(name, type, updPath, id, repoPath, updPathsJson, libDriver, libAccount, libRoot).run();
  const needsRescan = type !== cur.type
    || JSON.stringify(repoPaths) !== JSON.stringify(curPaths)
    || libDriver !== (cur.driver || "") || libAccount !== (cur.account || "") || libRoot !== (cur.root || "");
  if (needsRescan) {
    await env.DB.prepare("DELETE FROM items WHERE library_id = ?1").bind(id).run();
  }
  return json({ status: "ok", needsRescan });
}

/** 浏览仓库 strm/ 目录（媒体库对应 strm/ 下的子目录） */
export async function webRepoList(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const sub = (url.searchParams.get("path") || "").replace(/^\/+|\/+$/g, "");
  const repo = env.MEDIA_REPO || "icezxf/rust-em-cf";
  const branch = env.MEDIA_BRANCH || "main";
  const token = env.GH_TOKEN;
  if (!token) return json({ error: "GH_TOKEN 未配置，无法读取仓库目录" }, 400);
  // 仓库里的目标路径：strm/<sub>
  const repoPath = strmPath(sub);
  try {
    const r = await fetch(
      `https://api.github.com/repos/${repo}/contents/${repoPath.split("/").map(encodeURIComponent).join("/")}?ref=${branch}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "rust-em-cf",
        },
      },
    );
    if (r.status === 404) return json({ path: sub, entries: [], note: "这个目录在仓库里不存在，可能还没同步过 strm" });
    if (!r.ok) return json({ error: `GitHub API HTTP ${r.status}` }, 502);
    const list = (await r.json()) as { name: string; type: string }[];
    const entries = list
      .filter((e) => e.type === "dir" && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, path: sub ? `${sub}/${e.name}` : e.name }));
    return json({ path: sub, entries });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/* ============ 115 开放平台授权管理 ============ */
import { loadToken } from "../drives/v115";

/** 发起授权：生成二维码，verifier 暂存在 settings 表（等轮询/换token用） */
export async function sync115Account(env: Env, tok: unknown, account = "default"): Promise<void> {
  try {
    const t = tok as { uid?: string; app_id?: string; access_token?: string; refresh_token?: string; expires_at?: number };
    if (!t?.access_token) return;
    await upsertDriveAccount(env, "115", account, {
      uid: t.uid || "", app_id: t.app_id || "", access_token: t.access_token,
      refresh_token: t.refresh_token || "", expires_at: t.expires_at || 0,
    });
  } catch { /* ignore */ }
}

/** 139 授权成功/设置后同步进账号表 */
export async function sync139Account(env: Env, authorization: string): Promise<void> {
  try {
    if (!authorization) return;
    await upsertDriveAccount(env, "139", "default", { authorization });
  } catch { /* ignore */ }
}

export async function ciAuthorized(request: Request, env: Env): Promise<boolean> {
  const want = String((env as unknown as Record<string, unknown>).CI_REFRESH_TOKEN || "");
  if (!want) return false;                     // 没配置就一律拒绝（fail closed）
  const got = request.headers.get("X-CI-Token") || "";
  if (!got || got.length !== want.length) return false;
  // 定长比较，避免时序侧信道
  let diff = 0;
  for (let i = 0; i < want.length; i += 1) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

/** CI 代理：POST /139/api { path, body, account } —— 让 Worker 代为调用 139 接口 */


export type SyncAccount = { name: string; dirs: string[] };
/** 键是驱动键（v115 / v139 / openlist / 以后加的盘），值是该驱动下的同步账号与目录 */
export type SyncConfig = Record<string, SyncAccount[]>;
export const SYNC_CONFIG_KEY = "sync_config";

/**
 * 同步驱动注册表：面板的分组、账号归属、目录保存都按这张表来，**不再写死在三个数组字面量里**。
 * 新增一个网盘 = 这里加一条（browse 决定目录选择器怎么翻页，syncer 表示有没有同步脚本）。
 */
export interface SyncDriverInfo {
  key: string;      // 配置键 / 仓库目录名（v115 / v139 / openlist …）
  label: string;    // 面板显示名
  driver: string;   // drive_accounts.driver（115 / 139 / openlist …）
  browse: "path" | "cid";  // 目录选择器：路径语义还是 cid 语义
  syncer: boolean;  // 有没有同步器（Actions 里有对应 job + 脚本）
}
const SYNC_DRIVERS: SyncDriverInfo[] = [
  { key: "onedrive", label: "OneDrive", driver: "onedrive", browse: "path", syncer: false },
  { key: "v115", label: "115", driver: "115", browse: "cid", syncer: true },
  { key: "v139", label: "移动云盘", driver: "139", browse: "path", syncer: true },
  { key: "openlist", label: "OpenList", driver: "openlist", browse: "path", syncer: true },
  // 还没实现的驱动也列出来（和「网盘驱动」模块对齐），面板标「未接入同步器」
  { key: "gdrive", label: "Google Drive", driver: "gdrive", browse: "path", syncer: false },
  { key: "dropbox", label: "Dropbox", driver: "dropbox", browse: "path", syncer: false },
];
export const SYNC_KEYS = SYNC_DRIVERS.map((d) => d.key);
const KEY_OF_DRIVER: Record<string, string> = Object.fromEntries(SYNC_DRIVERS.map((d) => [d.driver, d.key]));
/** drive_accounts.driver → 同步配置键（未知驱动原样用） */
export const driverKey = (driver: string) => KEY_OF_DRIVER[String(driver || "").toLowerCase()] || String(driver || "").toLowerCase();
export const emptySyncConfig = (): SyncConfig => Object.fromEntries(SYNC_KEYS.map((k) => [k, []]));
/** 库的路径前缀：<驱动>/<账号>/<根>（空串=继承全局媒体库根） */
export const libraryPrefix = (driver: string, account: string, root: string): string => {
  const parts: string[] = [];
  if (driver) {
    parts.push(driver === "115" ? "115" : driver);
    if (account) parts.push(account);
    parts.push(...String(root || "").split("/").filter(Boolean));
  }
  return parts.join("/");
};
/** 媒体库可以绑定的媒体树驱动（空 = 继承全局媒体库根）；115 的树还没实现，先不放进来 */
export const LIB_DRIVERS = ["onedrive", "139", "openlist"];
export const safeName = (n: string) => String(n || "").trim().replace(/[^a-zA-Z0-9_-]/g, "") || "default";
// 配置里的驱动键 ≠ 仓库目录名：v115→115、v139→139、openlist→openlist
const DRIVER_DIR: Record<string, string> = { v115: "115", v139: "139", openlist: "openlist" };

export async function readSyncConfig(env: Env): Promise<SyncConfig> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1").bind(SYNC_CONFIG_KEY).first<{ value: string }>();
  if (row?.value) {
    try {
      const obj = JSON.parse(row.value) as Record<string, unknown>;
      const out = emptySyncConfig();
      // 配置里出现什么键就认什么键（新增驱动不用改这里）
      for (const [k, v] of Object.entries(obj)) {
        if (!Array.isArray(v)) continue;
        out[k] = (v as unknown[]).map((a) => ({
          name: safeName(String((a as { name?: unknown })?.name ?? "")),
          dirs: Array.isArray((a as { dirs?: unknown })?.dirs)
            ? ((a as { dirs: unknown[] }).dirs).map((x) => String(x).trim()).filter(Boolean)
            : [],
        })).filter((a: SyncAccount) => a.name);
      }
      return out;
    } catch { /* 落到迁移 */ }
  }
  // 迁移旧结构：每个驱动的旧目录列表 → 一个 default 账号
  const out = emptySyncConfig();
  const oldKeys: Record<string, string[]> = {
    v115: ["sync_dirs_v115", "sync_dirs_115"],
    v139: ["sync_dirs_v139"],
    openlist: ["sync_dirs_openlist", "sync_dirs_alist"],
  };
  for (const d of SYNC_KEYS) {
    let dirs: string[] = [];
    for (const k of oldKeys[d] || []) {
      const r = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1").bind(k).first<{ value: string }>();
      if (r?.value) { try { const a = JSON.parse(r.value); if (Array.isArray(a)) dirs = a.map(String); } catch {} }
      if (dirs.length) break;
    }
    if (dirs.length) out[d] = [{ name: "default", dirs }];
  }
  return out;
}

/**
 * 仓库目录改名：strm/<驱动>/<旧账号>/ → strm/<驱动>/<新账号>/
 * 只搬位置，blob 复用（不重新上传内容）。分批提交避免单个 tree 过大。
 */
export async function migrateRepoAccount(
  env: Env, driver: string, oldName: string, newName: string,
): Promise<{ ok: boolean; moved?: number; error?: string }> {
  const token = env.GH_TOKEN || "";
  const repo = env.MEDIA_REPO || "icezxf/rust-em-cf";
  const branch = env.MEDIA_BRANCH || "main";
  if (!token) return { ok: false, error: "GH_TOKEN 未配置" };
  if (oldName === newName) return { ok: true, moved: 0 };
  const api = async (method: string, path: string, body?: unknown) => {
    let last = "";
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const r = await fetch(`https://api.github.com${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "rust-em-cf",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(120000),
        });
        const txt = await r.text();
        if (r.ok) return JSON.parse(txt) as Record<string, any>;
        last = `${r.status} ${txt.slice(0, 120)}`;
        // 4xx（非限流）不重试
        if (r.status < 500 && r.status !== 429) break;
      } catch (e) {
        last = String(e instanceof Error ? e.message : e).slice(0, 120);
      }
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
    throw new Error(`GitHub ${method} ${path} → ${last}`);
  };
  try {
    const ref = await api("GET", `/repos/${repo}/git/ref/heads/${branch}`);
    const head = String(ref.object.sha);
    const commit = await api("GET", `/repos/${repo}/git/commits/${head}`);
    let treeSha = String(commit.tree.sha);
    const tree = await api("GET", `/repos/${repo}/git/trees/${head}?recursive=1`);
    const dir = DRIVER_DIR[driver] || driver;
    const oldPrefix = `${strmPath(dir)}/${oldName}/`;
    const newPrefix = `${strmPath(dir)}/${newName}/`;
    const all: { path: string; type: string; sha: string }[] = tree.tree || [];
    if (all.some((t) => t.path.startsWith(newPrefix))) {
      return { ok: false, error: `目标路径已存在：${newPrefix}` };
    }
    const hit = all.filter((t) => t.type === "blob" && t.path.startsWith(oldPrefix));
    if (!hit.length) return { ok: true, moved: 0 };
    const adds = hit.map((t) => ({
      path: newPrefix + t.path.slice(oldPrefix.length), mode: "100644", type: "blob", sha: t.sha,
    }));
    const dels = hit.map((t) => ({ path: t.path, mode: "100644", type: "blob", sha: null }));
    const CH = 400;
    for (const list of [adds, dels]) {
      for (let i = 0; i < list.length; i += CH) {
        const r = await api("POST", `/repos/${repo}/git/trees`, { base_tree: treeSha, tree: list.slice(i, i + CH) });
        treeSha = String(r.sha);
      }
    }
    const nc = await api("POST", `/repos/${repo}/git/commits`, {
      message: `chore(strm): 账号目录改名 ${dir}/${oldName} → ${dir}/${newName}（${hit.length} 个文件）`,
      tree: treeSha,
      parents: [head],
    });
    await api("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { sha: nc.sha, force: false });
    return { ok: true, moved: hit.length };
  } catch (e) {
    return { ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 200) };
  }
}

/** 账号改名后同步更新媒体库里指向旧路径的配置 */
export async function renameLibraryPaths(env: Env, driver: string, oldName: string, newName: string): Promise<number> {
  const rows = await env.DB.prepare("SELECT id, local_dir, paths FROM libraries").all<{ id: number; local_dir: string | null; paths: string | null }>();
  let n = 0;
  for (const r of rows.results) {
    const dir = DRIVER_DIR[driver] || driver;
    const oldP = `${dir}/${oldName}`;
    const newP = `${dir}/${newName}`;
    const fix = (x: string) => (x === oldP || x.startsWith(oldP + "/") ? newP + x.slice(oldP.length) : x);
    const curLocal = String(r.local_dir || "");
    let arr: string[] = [];
    try { const a = JSON.parse(String(r.paths || "[]")); if (Array.isArray(a)) arr = a.map(String).map((x) => x.replace(/^strm\//, "")); } catch { /* ignore */ }
    if (!arr.length && curLocal) arr = [curLocal];
    const next = arr.map(fix);
    const nextLocal = fix(curLocal);
    if (nextLocal === curLocal && JSON.stringify(next) === JSON.stringify(arr)) continue;
    await env.DB.prepare("UPDATE libraries SET local_dir=?1, path=?2, paths=?3 WHERE id=?4")
      .bind(nextLocal, strmPath(nextLocal), JSON.stringify(next.map((x) => strmPath(x))), r.id).run();
    n++;
  }
  return n;
}

/**
 * 网盘账号管理：GET 列表 / POST 改名 / DELETE 删除。
 * 账号名同时是仓库目录名，改名会同步搬 strm/<驱动>/<旧名>/ → <新名>/。
 */

export async function webSyncDirs(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "unauthorized" }, 401);

  // 设置页每次进入都会拉这个接口，内容很少变；缓存 30 秒，重复进入直接命中
  const cache = (caches as unknown as { default: Cache }).default;
  const cacheKey = new Request(`https://sync-dirs.internal/u${admin.id}`);
  try {
    const hit = await cache.match(cacheKey);
    if (hit) return new Response(hit.body, { headers: { "Content-Type": "application/json", "X-Cache": "hit" } });
  } catch { /* ignore */ }
  // 四个 D1 查询并行：串行要 1.2 秒，并行约 0.3 秒
  const [saved, accRows, token115, auth139] = await Promise.all([
    readSyncConfig(env),
    listDriveAccounts(env).catch(() => []),
    loadToken(env).catch(() => null),
    d139Auth(env).catch(() => null),
  ]);
  // 账号按驱动分组：注册表里有的键都建空组，配置里出现的其它键也保留
  const accounts: Record<string, { name: string; meta: string }[]> = {};
  for (const k of new Set([...Object.keys(saved), ...SYNC_KEYS])) accounts[k] = [];
  for (const a of accRows) {
    const key = driverKey(a.driver);
    let meta = "";
    try {
      const c = JSON.parse(a.credentials);
      if (a.driver === "115") meta = c.uid ? `UID ${String(c.uid).slice(0, 10)}…` : "";
      else if (a.driver === "139") {
        const m = String(c.authorization || "").match(/^Basic\s+/i) ? 1 : 0;
        meta = m ? "已授权" : (c.authorization ? "已授权" : "");
      } else meta = c.address || "";
    } catch { /* ignore */ }
    (accounts[key] ||= []).push({ name: a.name, meta });
  }
  const payload = JSON.stringify({
    saved,
    accounts,
    drivers: SYNC_DRIVERS,   // 面板按这张表渲染分组，不再写死驱动
    authorized: { v115: Boolean(token115), v139: Boolean(auth139) },
  });
  try {
    await cache.put(cacheKey, new Response(payload, {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=30" },
    }));
  } catch { /* ignore */ }
  return new Response(payload, { headers: { "Content-Type": "application/json", "X-Cache": "miss" } });
}

export async function webSyncDirsSave(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "unauthorized" }, 401);
  // 保存后立刻让读缓存失效
  try { await (caches as unknown as { default: Cache }).default.delete(new Request(`https://sync-dirs.internal/u${admin.id}`)); } catch { /* ignore */ }
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const prev = await readSyncConfig(env);
  // 保存：请求里出现哪个驱动键就更新哪个（不再限定三个），没出现的保持原样
  const out: SyncConfig = { ...prev };
  for (const [k, v] of Object.entries(body)) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(k)) continue;
    const arr = Array.isArray(v) ? v : [];
    out[k] = arr.map((a) => ({
      name: safeName(String((a as { name?: unknown })?.name ?? "")),
      dirs: (Array.isArray((a as { dirs?: unknown })?.dirs)
        ? ((a as { dirs: unknown[] }).dirs).map((x) => String(x).trim()).filter(Boolean)
        : []),
    })).filter((a: SyncAccount) => a.name);
  }
  // 改名/迁移不再在保存同步目录时做：列表里账号是固定的，删一行再删错会被「按位置」误判成改名。
  // 需要改名请到「网盘驱动」里操作（那套走 renameAccount + migrateRepoAccount）。
  const migrations: { driver: string; from: string; to: string; moved: number; libs: number; error?: string }[] = [];
  await env.DB.prepare("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=?2")
    .bind(SYNC_CONFIG_KEY, JSON.stringify(out)).run();
  const failed = migrations.filter((m) => m.error);
  return json({ ok: failed.length === 0, migrations, error: failed.length ? failed[0].error : undefined });
}

/* ============ 115 目录浏览（逐层选择器） ============ */


export const AVATAR_SHARDS = 128;
export const ACTOR_EM_RAW = "https://raw.githubusercontent.com/icezxf/actor-em/main/data";
/** gfriends 候选图明文分片（actor-em Pages 公开，无需密码） */
export const GFRIENDS_RAW = "https://icezxf.github.io/actor-em/public/gfriends";

/** 分片算法必须与 actor-em 的 scripts/build_avatar_index.py / site app.js 完全一致 */
export function shardOf(s: string): number {
  let sum = 0;
  for (let i = 0; i < s.length; i++) sum += s.charCodeAt(i);
  return sum % AVATAR_SHARDS;
}

export function shortTag(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36).slice(0, 6);
}

/** 与 actor-em 的 BuildKey 一致：javstash → stashdb → tpdb */
export function actorKey(pids: Record<string, unknown>, _name: string): string {
  for (const [k, prefix] of [["JavStash", "javstash"], ["StashDB", "stashdb"], ["TPDB", "tpdb"]] as const) {
    const v = String(pids[k] ?? "").trim().toLowerCase();
    if (v) return `${prefix}:${v}`;
  }
  return "";
}

/** GET /api/actor/avatars?name=  →  candidate images from StashDB / JavStash */

export async function webEditUser(request: Request, env: Env, id: number): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const body = await request.json().catch(() => ({})) as { username?: string; password?: string; enableLiveTv?: boolean };
  const name = (body.username || "").trim();
  const pass = (body.password || "").trim();
  if (!name && !pass && body.enableLiveTv === undefined) return json({ error: "没有要修改的内容" }, 400);
  if (name && name.length < 2) return json({ error: "用户名至少 2 位" }, 400);
  if (pass && pass.length < 4) return json({ error: "密码至少 4 位" }, 400);
  const target = await env.DB.prepare("SELECT id FROM users WHERE id = ?1").bind(id).first<{ id: number }>();
  if (!target) return json({ error: "用户不存在" }, 404);
  if (id === 1 && name && name !== "admin") return json({ error: "主管理员用户名固定为 admin" }, 400);
  try {
    if (name) await env.DB.prepare("UPDATE users SET username = ?1 WHERE id = ?2").bind(name, id).run();
    if (body.enableLiveTv !== undefined) await env.DB.prepare("UPDATE users SET enable_live_tv = ?1 WHERE id = ?2").bind(body.enableLiveTv ? 1 : 0, id).run();
    if (pass) {
      await updatePassword(env, id, pass);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM tokens WHERE user_id = ?1").bind(id),
        env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(id),
      ]);
    }
    return json({ ok: true });
  } catch { return json({ error: "用户名可能已存在" }, 400); }
}

/** GET /api/drive/openlist/browse?path=xxx —— 浏览 OpenList 的 /strm 目录（同步目录选择器用） */
export async function webHome(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await requireUser(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const parentId = Number(url.searchParams.get("parent_id") || 0);
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 60)));
  const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));

  // 图片代理路径（Worker 的 embyImage 可直接读仓库相对路径 / TMDB）
  const posterUrl = (p: string | null | undefined, id: number) =>
    p ? `/emby/Items/${id}/Images/Primary?maxWidth=400&quality=90` : "";
  const backdropUrl = (f: string | null | undefined, id: number) =>
    f ? `/emby/Items/${id}/Images/Backdrop?maxWidth=1200&quality=85` : "";

  // 页面按「类型」组织：电影页 = 所有 movies 类型的库，剧集页 = 所有 tvshows 类型的库。
  // 传了 library_id 就只查那几个库（筛选面板里切具体库时用）。
  const libRaw = url.searchParams.get("library_id") || "";
  const libIds = libRaw.split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n > 0);
  const kindParam = url.searchParams.get("type") || "";
  const allLibs = await env.DB.prepare("SELECT id, name, type FROM libraries ORDER BY sort_order, id")
    .all<{ id: number; name: string; type: string }>();
  // 必须按用户可访问的库收窄：之前只要求登录就直接用 query 里的 library_id（或全部库），
  // 普通用户传 library_id 即可浏览未授权库的片名/海报/简介（横向越权）。
  const allowed = await allowedLibs(env, user.id, user.is_admin === 1);
  const permitted = (id: number) => allowed === null || allowed.includes(id);
  const scopeBase = libIds.length
    ? libIds
    : allLibs.results.filter((l) => !kindParam || l.type === kindParam).map((l) => l.id);
  const scope = scopeBase.filter(permitted);
  if (!scope.length) {
    return json({ items: [], total: 0, level: "library", parentId, parentTitle: "", libraryId: 0, libraryIds: [], type: kindParam });
  }
  const kind = kindParam || allLibs.results.find((l) => scope.includes(l.id))?.type || "movies";

  // 三层：library（电影/剧集列表）→ seasons（季）→ episodes（集）
  let level = "library";
  const params: unknown[] = [...scope];
  let where = `library_id IN (${scope.map(() => "?").join(",")})`;
  let orderBy = "COALESCE(NULLIF(updated_at, 0), 0) DESC, title";
  let parentTitle = "";
  let fbPoster: string | null = null;
  let fbFanart: string | null = null;

  if (parentId) {
    const pRow = await env.DB.prepare(
      "SELECT id, title, type, series_id, library_id, poster, fanart FROM items WHERE id = ?1",
    ).bind(parentId).first<{
      id: number; title: string; type: string; series_id: number; library_id: number;
      poster: string | null; fanart: string | null;
    }>();
    // 越权防护：parent_id 指向的剧集/季必须属于用户可访问的库，
    // 否则传「自己有权限的 library_id + 未授权库的 Series/Season id」就能读到剧名/海报/集数
    if (pRow && !permitted(Number(pRow.library_id))) {
      return json({ items: [], total: 0, level: "library", parentId, parentTitle: "", libraryId: 0, libraryIds: scope, type: kindParam });
    }
    params.push(parentId);
    const pi = params.length;
    if (pRow?.type === "Season") {
      level = "episodes";
      where += ` AND parent_id = ?${pi} AND type = 'Episode'`;
      orderBy = "episode_number, id";
      const sRow = await env.DB.prepare("SELECT title, poster, fanart FROM items WHERE id = ?1")
        .bind(Number(pRow.series_id) || -1)
        .first<{ title: string; poster: string | null; fanart: string | null }>();
      fbPoster = pRow.poster || sRow?.poster || null;
      fbFanart = sRow?.fanart || sRow?.poster || null;
      parentTitle = sRow?.title ? `${sRow.title} · ${pRow.title}` : pRow.title;
    } else {
      level = "seasons";
      where += ` AND series_id = ?${pi} AND type = 'Season'`;
      orderBy = "season_number, id";
      parentTitle = pRow?.title || "";
      fbPoster = pRow?.poster || null;
      fbFanart = pRow?.fanart || null;
    }
  } else {
    where += ` AND type = '${kind === "tvshows" ? "Series" : "Movie"}'`;
  }

  const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM items WHERE ${where}`).bind(...params).first<{ c: number }>();
  const rows = await env.DB.prepare(`SELECT * FROM items WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .bind(...params, limit, offset).all<ItemRow>();
  const items = rows.results.map((r) => ({
    id: r.id, title: r.title, type: r.type, year: r.year || "",
    rating: Number(r.rating) || 0,
    genres: String(r.genres || "").split(" / ").map((x) => x.trim()).filter(Boolean),
    // tags 存的是 "a / b / c" 字符串（与 DTO 的 Tags 同源），按分隔符切，不去重
    tags: String(r.tags || "").split(" / ").map((x) => x.trim()).filter(Boolean),
    overview: r.plot || "",
    runtime: Number(r.runtime) || 0,
    libraryId: Number(r.library_id) || 0,
    poster: posterUrl(r.poster || fbPoster, Number(r.id)),
    backdrop: backdropUrl(r.fanart || r.poster || fbFanart || fbPoster, Number(r.id)),
    seriesId: Number(r.series_id) || 0,
    seasonNumber: Number(r.season_number) || 0,
    episodeNumber: Number(r.episode_number) || 0,
    seasonCount: 0,
    episodeCount: 0,
  }));

  // Series 补季数
  if (level === "library" && items.length && items[0].type === "Series") {
    const ids = items.map((x) => x.id);
    const counts = await env.DB.prepare(
      `SELECT series_id, COUNT(*) n FROM items WHERE series_id IN (${ids.map(() => "?").join(",")}) AND type='Season' GROUP BY series_id`,
    ).bind(...ids).all<{ series_id: number; n: number }>();
    const cmap = new Map(counts.results.map((c) => [Number(c.series_id), Number(c.n)]));
    items.forEach((x) => { x.seasonCount = cmap.get(x.id) || 0; });
  }
  // Season 补集数
  if (level === "seasons" && items.length) {
    const ids = items.map((x) => x.id);
    const counts = await env.DB.prepare(
      `SELECT parent_id, COUNT(*) n FROM items WHERE parent_id IN (${ids.map(() => "?").join(",")}) AND type='Episode' GROUP BY parent_id`,
    ).bind(...ids).all<{ parent_id: number; n: number }>();
    const emap = new Map(counts.results.map((c) => [Number(c.parent_id), Number(c.n)]));
    items.forEach((x) => { x.episodeCount = emap.get(x.id) || 0; });
  }
  return json({
    items, total: total?.c ?? 0, level, parentId, parentTitle,
    libraryId: scope[0] || 0, libraryIds: scope, type: kind,
  });
}

/** 临时诊断：返回 115 downurl 的原始响应，定位「115 resolve failed」 */
export async function webPlayLog(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  try {
    const rows = await env.DB.prepare(
      "SELECT ts, item_id, driver, path, ms, ok FROM play_log ORDER BY id DESC LIMIT 50",
    ).all<{ ts: number; item_id: string; driver: string; path: string; ms: number; ok: number }>();
    const items = rows.results || [];
    const byPath: Record<string, { n: number; avg: number; max: number }> = {};
    for (const r of items) {
      const k = r.driver + "/" + r.path;
      const e = byPath[k] || (byPath[k] = { n: 0, avg: 0, max: 0 });
      e.n += 1; e.avg += Number(r.ms) || 0; e.max = Math.max(e.max, Number(r.ms) || 0);
    }
    for (const k of Object.keys(byPath)) byPath[k].avg = Math.round(byPath[k].avg / byPath[k].n);
    return json({ total: items.length, summary: byPath, recent: items.slice(0, 20) });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e), recent: [] });
  }
}

/**
 * 播放链路体检：从 Worker（Cloudflare 边缘）侧实测 CDN 的 TTFB 与下载速度。
 * 用来区分「我们服务慢」和「网盘 CDN 慢」——用户拖动卡顿时排查。
 */
export function raceTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${label} 超时`)), ms)),
  ]);
}

export async function webPlayCheck(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const q = new URL(request.url);
  const id = q.searchParams.get("id") || "";
  if (!id) return json({ error: "need id" }, 400);
  const row = await env.DB.prepare("SELECT id, title, strm_url, pick_code FROM items WHERE id = ?1")
    .bind(Number(id)).first<{ id: number; title: string; strm_url: string; pick_code: string }>();
  if (!row) return json({ error: "item not found" }, 404);
  const src = String(row.strm_url || "");
  const out: Record<string, unknown> = { item: row.id, title: String(row.title || "").slice(0, 40), src_kind: "" };
  let target = "";
  try {
    if (/video139|\/139\/url\/video/i.test(src)) {
      out.src_kind = "139";
      const fid = new URL(src).searchParams.get("fileId") || "";
      target = (await raceTimeout(d139Direct(env, fid, PLAYCHECK_UA), 12000, "139 取链")) || "";
    } else if (/\/115\/url\/video/i.test(src)) {
      out.src_kind = "115";
      const pc = new URL(src).searchParams.get("pickcode") || row.pick_code || "";
      const token = await loadV115Token(env);
      target = token ? ((await raceTimeout(getDirectUrl(token, pc, PLAYCHECK_UA, env.EDGEONE_RELAY || "", { env }), 12000, "115 取链")) || "") : "";
    } else {
      out.src_kind = "other";
      target = src;
    }
  } catch (e) {
    out.resolve_error = String(e instanceof Error ? e.message : e);
  }
  if (!target) return json({ ...out, ok: false, error: "解析失败" });
  out.host = new URL(target).host;
  // 从边缘拉 1MB，测 TTFB 与速度
  try {
    const t0 = Date.now();
    // 115 直链绑定签链时的 UA（实测同 UA 200 / 换 UA 403）：
    // 探测必须带同一个 UA，否则永远误报 403、range_supported=false
    const r = await fetch(target, {
      headers: { Range: "bytes=0-1048575", "User-Agent": PLAYCHECK_UA },
      signal: AbortSignal.timeout(20000),
    });
    const ttfb = Date.now() - t0;
    const cr = r.headers.get("Content-Range") || "";
    const total = Number((cr.split("/")[1] || "0")) || 0;
    out.ok = r.ok;
    out.http = r.status;
    out.file_mb = total ? +(total / 1048576).toFixed(1) : null;
    out.ttfb_ms = ttfb;
    out.accept_ranges = r.headers.get("Accept-Ranges") || "";
    out.content_range = r.headers.get("Content-Range") || "";
    out.content_length = r.headers.get("Content-Length") || "";
    // 只读前 256KB 就断开：CDN 若无视 Range 会返回整个文件，直接读会把 Worker 内存打爆
    let got = 0;
    if (r.body) {
      const reader = r.body.getReader();
      try {
        while (got < 262144) {
          const { done, value } = await reader.read();
          if (done) break;
          got += value ? value.byteLength : 0;
        }
      } catch { /* ignore */ }
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    const ms = Date.now() - t0;
    out.bytes = got;
    out.speed_kb_s = ms > 0 ? Math.round(got / 1024 / (ms / 1000)) : null;
    // 是否支持断点/拖动：206 + Content-Range 才算支持
    out.range_supported = r.status === 206 && !!out.content_range;
    out.disposition = (await (async () => {
      try { return new URL(target).searchParams.get("response-content-disposition") || ""; } catch { return ""; }
    })());
  } catch (e) {
    out.ok = false;
    out.fetch_error = String(e instanceof Error ? e.message : e);
  }
  return json(out);
}
