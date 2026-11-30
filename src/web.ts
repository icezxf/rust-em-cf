import { Alist } from "./alist";
import { authenticate, createToken, getSetting, setSetting, updatePassword, userByToken } from "./db";
import { createScan, stepScan } from "./scan";
import type { Env, ItemRow, LibraryRow, UserRow } from "./types";
import { json, nowSec, sha256, tokenFromRequest } from "./util";
import { allowedLibs } from "./perms";

async function requireUser(request: Request, env: Env): Promise<UserRow | null> {
  const token = tokenFromRequest(request);
  if (!token) return null;
  return await userByToken(env, token);
}

async function requireAdmin(request: Request, env: Env): Promise<UserRow | null> {
  const token = tokenFromRequest(request);
  if (!token) return null;
  const user = await userByToken(env, token);
  return user && user.is_admin === 1 ? user : null;
}

export async function webLogin(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { username?: string; password?: string };
  const user = await authenticate(env, body.username || "", body.password || "");
  if (!user) return json({ error: "用户名或密码错误" }, 401);
  const sessionId = crypto.randomUUID();
  const token = await createToken(env, user, sessionId);
  return json({ token, user: { id: user.id, username: user.username, isAdmin: user.is_admin === 1 } });
}

export async function webConfig(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  return json({
    version: "0.3.0",
    openlist: "由仓库 config/openlist.yml 管理（GitHub 同步）",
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
    const res = await env.DB.prepare("UPDATE users SET password_hash = ?1 WHERE id = ?2")
      .bind(await sha256(body.newPassword), targetId).run();
    // 关键：必须检查真实影响行数，否则"显示成功但没改"
    if (!res.meta || Number(res.meta.changes) === 0) {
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
  const users = await env.DB.prepare("SELECT id, username, is_admin FROM users ORDER BY id")
    .all<{ id: number; username: string; is_admin: number }>();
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
      libraryIds: u.is_admin === 1 ? null : (map.get(u.id) || []),
    })),
  });
}

export async function webCreateUser(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const body = (await request.json().catch(() => ({}))) as { username?: string; password?: string; isAdmin?: boolean };
  const name = (body.username || "").trim();
  const pass = body.password || "";
  if (name.length < 2) return json({ error: "用户名至少 2 位" }, 400);
  if (pass.length < 4) return json({ error: "密码至少 4 位" }, 400);
  const hash = await sha256(pass);
  try {
    await env.DB.prepare("INSERT INTO users (username, password_hash, is_admin) VALUES (?1, ?2, ?3)")
      .bind(name, hash, body.isAdmin ? 1 : 0).run();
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
    env.DB.prepare("DELETE FROM users WHERE id = ?1").bind(id),
  ]);
  return json({ status: "ok" });
}

export async function webSetUserLibraries(request: Request, env: Env, id: number): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const body = (await request.json().catch(() => ({}))) as { libraryIds?: number[] };
  const ids = Array.isArray(body.libraryIds) ? body.libraryIds.map(Number).filter((n) => Number.isFinite(n)) : [];
  await env.DB.prepare("DELETE FROM user_library_access WHERE user_id = ?1").bind(id).run();
  for (const lid of ids) {
    await env.DB.prepare("INSERT OR IGNORE INTO user_library_access (user_id, library_id) VALUES (?1, ?2)")
      .bind(id, lid).run();
  }
  return json({ status: "ok" });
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
  // 每个库的条目数（首页卡片显示）
  const counts = await env.DB.prepare("SELECT library_id, COUNT(*) n FROM items GROUP BY library_id").all<{ library_id: number; n: number }>();
  const countMap = new Map(counts.results.map((c) => [Number(c.library_id), Number(c.n)]));
  const libraries = rows.results.map((l: any) => ({
    id: l.id, name: l.name, type: l.type,
    repoPath: l.local_dir || "", repoFullPath: l.path,
    itemCount: countMap.get(Number(l.id)) || 0,
  }));
  return json({ libraries });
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

  // 只同步 strm（不扫描）
  // 只扫描（不同步）
  // all：先同步再扫描（不改，保持兼容）
  type Job = { wf: string; inputs: Record<string, string> };
  const jobs: Job[] = [];
  const full = act.endsWith("-full");
  if (act.startsWith("sync")) {
    const inputs: Record<string, string> = { full: full ? "true" : "false" };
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
    try {
      const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${j.wf}/dispatches`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "rust-em-cf",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: "main", inputs: j.inputs }),
      });
      results.push({ workflow: j.wf, status: r.status });
    } catch (e) {
      results.push({ workflow: j.wf, error: String(e) });
    }
  }
  const failed = results.filter((r: any) => r.error || (r.status && r.status >= 400));
  return json(failed.length ? { error: JSON.stringify(results) } : { status: "ok", results });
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
  await env.DB.batch([
    env.DB.prepare("DELETE FROM items WHERE library_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM libraries WHERE id = ?1").bind(id),
  ]);
  return json({ status: "ok" });
}

export async function webScan(request: Request, env: Env, libraryId: number): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  try {
    const running = await env.DB.prepare(
      "SELECT id, library_id FROM scan_jobs WHERE library_id = ?1 AND status = 'running' ORDER BY id DESC LIMIT 1",
    ).bind(libraryId).first<{ id: number; library_id: number }>();
    if (running) {
      return json({ id: running.id, library_id: running.library_id, status: "running", resumed: true });
    }
    const id = await createScan(env, libraryId);
    return json({ id, library_id: libraryId, status: "running" });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
}

export async function webScanStep(request: Request, env: Env, jobId: number): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const job = await stepScan(env, jobId);
  return job ? json(job) : json({ error: "not found" }, 404);
}

export async function webScanStatus(request: Request, env: Env, jobId: number): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const job = await env.DB.prepare("SELECT * FROM scan_jobs WHERE id = ?1").bind(jobId).first();
  return job ? json(job) : json({ error: "not found" }, 404);
}

export async function webItems(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const libraryId = Number(url.searchParams.get("library_id") || 0);
  const limit = Math.min(120, Math.max(1, Number(url.searchParams.get("limit") || 60)));
  const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
  const where = libraryId ? "library_id = ?1" : "1=1";
  const params: unknown[] = libraryId ? [libraryId] : [];
  const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM items WHERE ${where}`).bind(...params).first<{ c: number }>();
  const rows = await env.DB.prepare(
    `SELECT * FROM items WHERE ${where} ORDER BY title LIMIT ? OFFSET ?`,
  ).bind(...params, limit, offset).all<ItemRow>();
  return json({ items: rows.results, total: total?.c ?? 0 });
}

export async function webDebug(request: Request, env: Env): Promise<Response> {
  const user = await requireAdmin(request, env);
  if (!user) return json({ error: "forbidden" }, 403);
  const libraries = await env.DB.prepare(
    "SELECT l.*, (SELECT COUNT(*) FROM items i WHERE i.library_id = l.id) AS item_count FROM libraries l ORDER BY l.id",
  ).all();
  const total = await env.DB.prepare("SELECT COUNT(*) AS c FROM items").first<{ c: number }>();
  const jobs = await env.DB.prepare("SELECT * FROM scan_jobs ORDER BY id DESC LIMIT 5").all();
  const sample = await env.DB.prepare(
    `SELECT id, title, type, strm_path, strm_url, poster, plot, year
       FROM items
      ORDER BY (poster IS NULL AND plot IS NULL) ASC, id DESC
      LIMIT 5`,
  ).all();
  const metaCount = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM items WHERE poster IS NOT NULL OR plot IS NOT NULL",
  ).first<{ c: number }>();
  let posterCheck: Record<string, unknown> = {};
  const withPoster = sample.results.find((item: any) => item.poster);
  if (withPoster) {
    try {
      const client = await Alist.fromEnv(env);
      const stat = await client.stat((withPoster as any).poster);
      posterCheck = { ok: true, path: (withPoster as any).poster, size: stat.size };
    } catch (e) {
      posterCheck = { ok: false, path: (withPoster as any).poster, error: e instanceof Error ? e.message : String(e) };
    }
  }
  let alist: Record<string, unknown> = { ok: false };
  try {
    const client = await Alist.fromEnv(env);
    const firstLibrary = libraries.results[0] as { path?: string } | undefined;
    const path = firstLibrary?.path || "/";
    const data = await client.list(path, 1, 50);
    alist = {
      ok: true,
      path,
      entries: data.entries.map((e) => ({ name: e.name, is_dir: e.is_dir })),
    };
  } catch (e) {
    alist = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  let streamCheck: Record<string, unknown> = {};
  const withUrl = sample.results.find((item: any) => item.strm_url);
  if (withUrl) {
    try {
      const response = await fetch((withUrl as any).strm_url, {
        method: "HEAD",
        redirect: "manual",
        headers: { "User-Agent": "cfem/0.1" },
      });
      streamCheck = {
        ok: response.status >= 200 && response.status < 400,
        status: response.status,
        location: response.headers.get("Location"),
        contentType: response.headers.get("Content-Type"),
      };
    } catch (e) {
      streamCheck = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return json({
    openlist: "由仓库 config/openlist.yml 管理",
    alist,
    items: total?.c ?? 0,
    metaItems: metaCount?.c ?? 0,
    libraries: libraries.results,
    jobs: jobs.results,
    sampleItems: sample.results,
    posterCheck,
    streamCheck,
  });
}

/* ---------- 媒体库管理（管理员） ---------- */

export async function webCreateLibrary(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const b = (await request.json().catch(() => ({}))) as {
    name?: string; type?: string; repoPath?: string;
  };
  const name = (b.name || "").trim();
  const type = b.type === "tvshows" ? "tvshows" : "movies";
  // repoPath 是仓库 strm/ 下的相对目录，如 "电影" / "寒战 (2012)"
  const localDir = (b.repoPath || "").replace(/^\/+|\/+$/g, "");
  if (!name) return json({ error: "请填写媒体库名称" }, 400);
  if (!localDir) return json({ error: "请选择仓库 strm 下的目录" }, 400);
  const sortOrder = (await env.DB.prepare("SELECT COALESCE(MAX(sort_order),0)+1 AS n FROM libraries")
    .first<{ n: number }>())?.n ?? 1;
  // 如果这个路径之前被删过，复用它的旧 ID —— 否则客户端缓存的 lib_X 会全部失效
  let reuseId = 0;
  try {
    const raw = await env.DB.prepare("SELECT value FROM settings WHERE key = 'lib_id_map'").first<{ value: string }>();
    const map: Record<string, number> = raw?.value ? JSON.parse(raw.value) : {};
    const remembered = Number(map[`strm/${localDir}`] || map[localDir] || 0);
    if (remembered > 0) {
      const taken = await env.DB.prepare("SELECT 1 AS x FROM libraries WHERE id = ?1").bind(remembered).first<{ x: number }>();
      if (!taken) reuseId = remembered;
    }
  } catch { /* ignore */ }
  try {
    if (reuseId > 0) {
      await env.DB.prepare(
        `INSERT INTO libraries (id, name, type, path, local_dir, created_at, sort_order)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      ).bind(reuseId, name, type, `strm/${localDir}`, localDir, nowSec(), sortOrder).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO libraries (name, type, path, local_dir, created_at, sort_order)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      ).bind(name, type, `strm/${localDir}`, localDir, nowSec(), sortOrder).run();
    }
  } catch (e) {
    return json({ error: String(e) }, 400);
  }
  const row = await env.DB.prepare("SELECT id FROM libraries WHERE local_dir = ?1").bind(localDir).first<{ id: number }>();
  return json({ status: "ok", id: row?.id ?? 0, localDir });
}

export async function webUpdateLibrary(request: Request, env: Env, id: number): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const b = (await request.json().catch(() => ({}))) as {
    name?: string; type?: string; repoPath?: string;
  };
  const cur = await env.DB.prepare("SELECT name, type, path, local_dir FROM libraries WHERE id = ?1").bind(id)
    .first<{ name: string; type: string; path: string; local_dir: string | null }>();
  if (!cur) return json({ error: "媒体库不存在" }, 404);
  const name = (b.name || cur.name).trim();
  const type = b.type ? (b.type === "tvshows" ? "tvshows" : "movies") : cur.type;
  const repoPath = (b.repoPath || cur.local_dir || "").replace(/^\/+|\/+$/g, "");
  const path = `strm/${repoPath}`;
  await env.DB.prepare("UPDATE libraries SET name = ?1, type = ?2, path = ?3, local_dir = ?5 WHERE id = ?4")
    .bind(name, type, path, id, repoPath).run();
  const needsRescan = type !== cur.type || repoPath !== (cur.local_dir || "");
  if (needsRescan) {
    await env.DB.prepare("DELETE FROM items WHERE library_id = ?1").bind(id).run();
  }
  return json({ status: "ok", needsRescan });
}

/** 浏览仓库 strm/ 目录（媒体库直接对应 AList /strm 的子目录） */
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
  const repoPath = sub ? `strm/${sub}` : "strm";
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
    if (r.status === 404) return json({ path: sub, entries: [], note: "仓库里还没有这个目录（先跑一次 strm 同步）" });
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
import {
  DEFAULT_115_APPID, clearToken as clearV115Token, exchangeToken,
  getQrCode, loadToken, qrStatus, pollTokenDirect, saveToken, V115_APPS,
  listDir as v115ListDir,
} from "./v115";

/** 发起授权：生成二维码，verifier 暂存在 settings 表（等轮询/换token用） */
export async function webV115AuthStart(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  let appId = DEFAULT_115_APPID;
  try {
    const body = await request.json().catch(() => ({})) as { app_id?: string };
    if (body.app_id && /^\d+$/.test(body.app_id)) appId = body.app_id;
  } catch { /* 无 body 用默认 */ }
  try {
    const qr = await getQrCode(appId);
    await setSetting(env, "v115_pending", JSON.stringify({
      uid: qr.uid, time: qr.time, sign: qr.sign, verifier: qr.verifier, app_id: appId,
      at: Math.floor(Date.now() / 1000),
    }));
    return json({ qrcode: qr.qrcode, uid: qr.uid });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e) }, 500);
  }
}

/** 轮询扫码状态；status=2 时自动换 token 并保存 */
export async function webV115AuthPoll(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const pending = JSON.parse((await getSetting(env, "v115_pending")) || "null") as {
    uid: string; time: number; sign: string; verifier: string; app_id: string; at: number;
  } | null;
  if (!pending) return json({ status: -1, error: "没有进行中的授权，请先获取二维码" });
  if (Math.floor(Date.now() / 1000) - pending.at > 300) {
    return json({ status: 5, error: "二维码已过期，请重新获取" });
  }
  try {
    // 优先直接尝试换 token（绕过 qrcodeapi/get/status，该域名从海外访问常超时）
    const direct = await pollTokenDirect(pending.uid, pending.verifier, pending.app_id);
    if (direct.token) {
      await saveToken(env, direct.token);
      await setSetting(env, "v115_pending", "");
      return json({ status: 2, ok: true });
    }
    if (!direct.pending) return json({ status: -1, error: direct.error || "授权失败" });
    // 还没确认：尝试用 qrcodeapi 拿到更细的状态（失败也无妨，继续等待）
    let status = 0;
    try { status = await qrStatus(pending.uid, pending.time, pending.sign); } catch { /* 超时忽略 */ }
    return json({ status: status === 2 ? 2 : 0, pending: true });
  } catch (e) {
    return json({ status: -1, error: String(e instanceof Error ? e.message : e) });
  }
}

/** 可选 AppID 列表 */
export async function webV115Apps(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  return json({ apps: V115_APPS });
}

/** 授权状态 */
export async function webV115Status(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  try {
    const tok = await loadToken(env);
    return json({
      authorized: !!tok,
      uid: tok?.uid || "",
      app_id: tok?.app_id || "",
      expires_at: tok?.expires_at || 0,
    });
  } catch (e) {
    return json({ authorized: false, error: String(e instanceof Error ? e.message : e) });
  }
}

/** 清除授权 */
export async function webV115Clear(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  await clearV115Token(env);
  return json({ ok: true });
}

/* ============ 演员管理：库内演员列表 + 触发刷新 ============ */

/** GET /api/actors?library_id=4,5 —— 列出媒体库内的演员（含元数据状态） */
export async function webActors(request: Request, env: Env, url: URL): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const libRaw = url.searchParams.get("library_id") || "";
  const libIds = libRaw.split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x > 0);

  // 取媒体库列表（供筛选下拉）
  const libs = await env.DB.prepare("SELECT id, name, type FROM libraries ORDER BY sort_order, id").all<{
    id: number; name: string; type: string;
  }>();

  // 取范围内 items.actors
  let rows: { actors: string }[] = [];
  if (libIds.length) {
    const marks = libIds.map(() => "?").join(",");
    rows = await env.DB.prepare(
      `SELECT actors FROM items WHERE actors IS NOT NULL AND actors != '' AND library_id IN (${marks})`,
    ).bind(...libIds).all<{ actors: string }>().then((r) => r.results);
  } else {
    rows = await env.DB.prepare(
      "SELECT actors FROM items WHERE actors IS NOT NULL AND actors != ''",
    ).all<{ actors: string }>().then((r) => r.results);
  }

  // 去重演员名
  const names = new Set<string>();
  for (const r of rows) {
    try {
      const arr = JSON.parse(r.actors) as { name?: string }[];
      for (const a of arr) if (a?.name) names.add(a.name);
    } catch { /* ignore */ }
  }

  // persons 状态
  const allPersons = await env.DB.prepare(
    "SELECT id, name, overview, birthday, birthplace, thumb, gender, tmdb_id, imdb_id, production_year FROM persons",
  ).all<Record<string, unknown>>().then((r) => r.results);
  const byName = new Map<string, Record<string, unknown>>();
  for (const p of allPersons) byName.set(String(p.name).toLowerCase().trim(), p);

  const norm = (s: string) => s.toLowerCase().trim();
  const hasMeta = (p: Record<string, unknown> | undefined) => !!(
    p && (p.overview || p.birthday || p.birthplace || p.gender || p.tmdb_id || p.imdb_id || p.original_title)
  );
  const items = [...names].sort((a, b) => a.localeCompare(b, "zh")).map((name) => {
    const p = byName.get(norm(name));
    return {
      name,
      inPersons: !!p,
      personId: p?.id || null,
      hasMeta: hasMeta(p),
      hasThumb: !!(p?.thumb),
      overview: String(p?.overview || "").slice(0, 100),
      birthday: p?.birthday || null,
      gender: p?.gender || null,
    };
  });

  return json({
    libraries: libs.results,
    selected: libIds,
    total: items.length,
    withMeta: items.filter((x) => x.hasMeta).length,
    items,
  });
}

/** POST /api/actors/refresh —— 触发演员刷新 workflow */
export async function webActorsRefresh(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "forbidden" }, 403);
  const token = env.GH_TOKEN;
  if (!token) return json({ error: "GH_TOKEN 未配置" }, 400);
  const body = await request.json().catch(() => ({})) as {
    library_ids?: number[]; only_names?: string[]; mode?: string;
  };
  const inputs: Record<string, string> = {
    mode: body.mode === "full" ? "full" : "incremental",
  };
  if (Array.isArray(body.library_ids) && body.library_ids.length) {
    inputs.library_ids = body.library_ids.join(",");
  }
  if (Array.isArray(body.only_names) && body.only_names.length) {
    inputs.only_names = body.only_names.join(",");
  }
  const r = await fetch(
    `https://api.github.com/repos/${env.MEDIA_REPO || "icezxf/rust-em-cf"}/actions/workflows/actor-sync.yml/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "rust-em-cf",
      },
      body: JSON.stringify({ ref: "main", inputs }),
      signal: AbortSignal.timeout(20000),
    },
  );
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    return json({ error: `触发失败 ${r.status}: ${t.slice(0, 200)}` }, 500);
  }
  return json({ ok: true, inputs });
}

/* ============ 同步目录配置（AList 分片 + 115 路径） ============ */
async function readSyncDirs(env: Env): Promise<{ alist: string[]; v115: string[] }> {
  const parse = (v: string | null): string[] => {
    try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a.map(String) : []; } catch { return []; }
  };
  return {
    alist: parse(await getSetting(env, "sync_dirs_alist")),
    v115: parse(await getSetting(env, "sync_dirs_115")),
  };
}

export async function webSyncDirs(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const saved = await readSyncDirs(env);
  let alistOptions: string[] = [];
  try {
    const alist = await Alist.fromEnv(env);
    const r = await fetch(`${alist.getBase()}/api/fs/list`, {
      method: "POST",
      headers: { Authorization: alist.tokenForApi(), "Content-Type": "application/json" },
      body: JSON.stringify({ path: "/strm", password: "", page: 1, per_page: 100, refresh: false }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json() as { code: number; data?: { content?: { name: string; is_dir: boolean }[] } };
    if (j.code === 200) alistOptions = (j.data?.content || []).filter((x) => x.is_dir).map((x) => x.name);
  } catch { /* ignore */ }
  let v115Options: string[] = [];
  try {
    const tok = await loadToken(env);
    if (tok) v115Options = (await v115ListDir(tok, "0")).filter((x: { is_dir: boolean }) => x.is_dir).map((x: { name: string }) => x.name);
  } catch { /* ignore */ }
  return json({ saved, options: { alist: alistOptions, v115: v115Options }, v115Authorized: Boolean(await loadToken(env).catch(() => null)) });
}

export async function webSyncDirsSave(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const body = await request.json().catch(() => ({})) as { alist?: string[]; v115?: string[] };
  const norm = (a?: string[]) => JSON.stringify((Array.isArray(a) ? a : []).map((x) => String(x).trim()).filter(Boolean));
  await setSetting(env, "sync_dirs_alist", norm(body.alist));
  await setSetting(env, "sync_dirs_115", norm(body.v115));
  return json({ ok: true });
}

/** POST /api/users/:id/edit —— 管理员修改指定用户的用户名/密码 */
export async function webEditUser(request: Request, env: Env, id: number): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "forbidden" }, 403);
  const body = await request.json().catch(() => ({})) as { username?: string; password?: string };
  const name = (body.username || "").trim();
  const pass = (body.password || "").trim();
  if (!name && !pass) return json({ error: "没有要修改的内容" }, 400);
  if (name && name.length < 2) return json({ error: "用户名至少 2 位" }, 400);
  if (pass && pass.length < 4) return json({ error: "密码至少 4 位" }, 400);
  const target = await env.DB.prepare("SELECT id, is_admin FROM users WHERE id = ?1").bind(id).first<{ id: number; is_admin: number }>();
  if (!target) return json({ error: "用户不存在" }, 404);
  // 主管理员（id=1）允许改密码，但不允许改用户名（避免锁死）
  if (id === 1 && name && name !== "admin") return json({ error: "主管理员用户名固定为 admin" }, 400);
  try {
    if (name) await env.DB.prepare("UPDATE users SET username = ?1 WHERE id = ?2").bind(name, id).run();
    if (pass) {
      const hash = await sha256(pass);
      await env.DB.prepare("UPDATE users SET password_hash = ?1 WHERE id = ?2").bind(hash, id).run();
      // 改密码后撤销该用户所有 token，强制重新登录
      await env.DB.batch([
        env.DB.prepare("DELETE FROM tokens WHERE user_id = ?1").bind(id),
        env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(id),
      ]);
    }
    return json({ ok: true });
  } catch {
    return json({ error: "用户名可能已存在" }, 400);
  }
}
