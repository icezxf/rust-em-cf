/**
 * 面板 API（从 web.ts 拆出；共用 helper 仍从 ../web 引入）
 */
import type { Env } from "../../infra/types";
import { json } from "../../infra/util";
import { proxyApi as d139ProxyApi } from "../../drives/drive139";
import { listAccounts as listDriveAccounts, renameAccount, deleteAccount as deleteDriveAccount, upsertAccount as upsertDriveAccount } from "../../drives/driveaccounts";
import { getAuth as get139Auth, setAuth as set139Auth, getAuth as d139Auth, listDir as d139ListDir, qrStart, qrPoll, refreshAuth as refresh139Auth } from "../../drives/drive139";
import { listAccounts as listOL, saveAccounts as saveOL, firstAccount as olFirst, listDir as olListDir } from "../../drives/driveopenlist";
import { requireAdmin, ciAuthorized, sync139Account, driverKey, safeName, readSyncConfig, migrateRepoAccount, renameLibraryPaths, SYNC_CONFIG_KEY } from "../web";

export async function webDriveAccounts(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const url = new URL(request.url);
  const driver = String(url.searchParams.get("driver") || "");
  const m = request.method;
  if (m === "GET") {
    const rows = await listDriveAccounts(env, driver || undefined);
    return json({
      Items: rows.map((a) => {
        let meta = "";
        try {
          const c = JSON.parse(a.credentials);
          if (a.driver === "115") meta = c.uid ? `UID ${String(c.uid).slice(0, 10)}…` : "";
          else if (a.driver === "139") meta = c.authorization ? "已授权" : "";
          else meta = c.address || "";
        } catch { /* ignore */ }
        return { driver: a.driver, name: a.name, meta, credentials: a.credentials };
      }),
    });
  }
  if (m === "POST") {
    const b = (await request.json().catch(() => ({}))) as { driver?: string; from?: string; to?: string };
    if (!b.driver || !b.from || !b.to) return json({ error: "缺少字段" }, 400);
    const to = safeName(b.to);
    if (to === safeName(b.from)) return json({ ok: true, renamed: false });
    const ok = await renameAccount(env, b.driver, b.from, to).catch(() => false);
    if (!ok) return json({ error: "改名失败：目标账号名已存在" }, 400);
    // 仓库目录跟着搬（驱动目录名与配置键不同：115/139/openlist）
    const key = driverKey(b.driver);
    const r = await migrateRepoAccount(env, key, safeName(b.from), to);
    let libs = 0;
    if (r.ok) libs = await renameLibraryPaths(env, key, safeName(b.from), to);
    // 同步配置里的账号名也要跟着改
    try {
      const cfg = await readSyncConfig(env);
      let changed = false;
      for (const d of Object.keys(cfg)) {
        for (const a of cfg[d]) {
          if (a.name === safeName(b.from) && (d === key)) { a.name = to; changed = true; }
        }
      }
      if (changed) {
        await env.DB.prepare("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=?2")
          .bind(SYNC_CONFIG_KEY, JSON.stringify(cfg)).run();
      }
    } catch { /* ignore */ }
    return json({ ok: r.ok, moved: r.moved || 0, libs, error: r.error });
  }
  if (m === "DELETE") {
    const name = safeName(String(url.searchParams.get("name") || ""));
    if (!driver || !name) return json({ error: "缺少 driver/name" }, 400);
    await deleteDriveAccount(env, driver, name).catch(() => {});
    // default 账号同时清旧表，否则 playback 还会读到
    if (name === "default") {
      try {
        if (driver === "139") await env.DB.prepare("DELETE FROM settings WHERE key='drive139_auth'").run();
      } catch { /* ignore */ }
    }
    return json({ ok: true });
  }
  return json({ error: "method not allowed" }, 405);
}

export async function webDrive139Auth(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const m = request.method;
  if (m === "GET") {
    const auth = await get139Auth(env);
    // 多账号：凭据可能只存在 drive_accounts（settings 里没有），两者都算已配置
    let names: string[] = [];
    try { names = (await listDriveAccounts(env, "139")).map((r) => r.name); } catch { /* ignore */ }
    return json({
      configured: Boolean(auth) || names.length > 0,
      expires: auth?.expires ? new Date(auth.expires).toISOString() : null,
      accounts: names,
    });
  }
  if (m === "POST") {
    const body = (await request.json().catch(() => ({}))) as { authorization?: string };
    if (!body.authorization?.trim()) return json({ error: "missing authorization" }, 400);
    await set139Auth(env, body.authorization);
    await sync139Account(env, body.authorization.trim());
    return json({ ok: true });
  }
  if (m === "DELETE") {
    const name = safeName(String(new URL(request.url).searchParams.get("name") || ""));
    if (!name) return json({ error: "缺少账号名 name（不做 default 兜底）" }, 400);
    await env.DB.prepare("DELETE FROM settings WHERE key = 'drive139_auth'").run();
    await deleteDriveAccount(env, "139", name).catch(() => {});
    return json({ ok: true });
  }
  return json({ error: "method not allowed" }, 405);
}

export async function webDrive139Debug(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 403);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='d139_debug'").first<{value:string}>();
  return json({ log: row?.value || "" });
}

/** 139 目录浏览（与 115 的 webV115Browse 同模式） */

export async function webDrive139Browse(request: Request, env: Env, url: URL): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "forbidden" }, 403);
  const path = (url.searchParams.get("path") || "").trim();
  try {
    const auth = await d139Auth(env);
    if (!auth) return json({ error: "移动云盘未授权" }, 400);
    const entries = await d139ListDir(env, path);
    return json({
      path,
      entries: entries.map((e) => ({ name: e.name, id: e.id, path: [path, e.name].filter(Boolean).join("/"), isDir: e.isDir })),
    });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e).slice(0, 200) }, 500);
  }
}

export async function webDrive139QrStart(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const r = await qrStart();
  return json(r);
}

export async function webDrive139QrPoll(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const u = new URL(request.url);
  const token = String(u.searchParams.get("token") || "");
  const account = safeName(String(u.searchParams.get("account") || ""));
  if (!token) return json({ status: "failed", message: "缺少 token" }, 400);
  if (!account) return json({ status: "failed", message: "缺少账号名 account（不做 default 兜底）" }, 400);
  const r = await qrPoll(env, token, account);
  if (r.authorization) {
    await upsertDriveAccount(env, "139", account, { authorization: r.authorization }).catch(() => {});
  }
  return json({ ...r, saved: Boolean(r.authorization) });
}

export async function webDrive139Refresh(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const ok = await refresh139Auth(env);
  return json({ ok: !!ok });
}

export async function webCi139Proxy(request: Request, env: Env): Promise<Response> {
  if (!await ciAuthorized(request, env)) return json({ error: "unauthorized" }, 401);
  const b = (await request.json().catch(() => ({}))) as { path?: string; body?: unknown; account?: string };
  const path = String(b.path || "");
  if (!path.startsWith("/")) return json({ ok: false, error: "bad path" }, 400);
  const r = await d139ProxyApi(env, path, b.body ?? {}, b.account || "default");
  return json(r);
}

export async function webOpenListAccounts(request: Request, env: Env): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "unauthorized" }, 401);
  const m = request.method;
  if (m === "GET") {
    const rows = await listOL(env);
    // 管理员要求明文显示：密码回传（本接口已 requireAdmin）；token 是会话令牌不回
    return json({ Items: rows.map((a) => ({ id: a.id, name: a.name, address: a.address, username: a.username, password: a.password })) });
  }
  if (m === "POST") {
    const b = (await request.json().catch(() => ({}))) as {
      id?: number; name?: string; address?: string; username?: string; password?: string;
    };
    if (!b.name || !b.address || !b.username || !b.password) return json({ error: "缺少字段" }, 400);
    const all = await listOL(env);
    const id = b.id || (Math.max(0, ...all.map((a) => a.id)) + 1);
    const item = { id, name: b.name, address: b.address, username: b.username, password: b.password, token: "", tokenAt: 0 };
    const idx = all.findIndex((a) => a.id === id);
    if (idx >= 0) all[idx] = item; else all.push(item);
    await saveOL(env, all);
    // 同步进统一账号表：账号名即实例名（仓库目录用）
    await upsertDriveAccount(env, "openlist", b.name, {
      address: b.address, username: b.username, password: b.password, token: "", tokenAt: 0,
    }).catch(() => {});
    return json({ ok: true, id });
  }
  if (m === "DELETE") {
    const id = Number(new URL(request.url).searchParams.get("id"));
    const before = await listOL(env);
    const gone = before.find((a) => a.id === id);
    const all = before.filter((a) => a.id !== id);
    await saveOL(env, all);
    if (gone?.name) await deleteDriveAccount(env, "openlist", gone.name).catch(() => {});
    return json({ ok: true });
  }
  return json({ error: "method not allowed" }, 405);
}

/** 临时工具：由 Worker 代为上传 Git blob（本机到 GitHub 的大请求会被中间层丢弃） */

export async function webOpenListBrowse(request: Request, env: Env, url: URL): Promise<Response> {
  if (!await requireAdmin(request, env)) return json({ error: "forbidden" }, 403);
  const sub = (url.searchParams.get("path") || "").replace(/^\/+|\/+$/g, "");
  const accountId = Number(url.searchParams.get("account_id") || 0);
  try {
    const acc = await olFirst(env);
    if (!acc) return json({ error: "未配置 OpenList 实例" }, 400);
    const path = sub ? `/strm/${sub}` : "/strm";
    const entries = await olListDir(env, accountId || acc.id, path);
    return json({
      path: sub,
      entries: entries.filter((e) => e.isDir).map((e) => ({
        name: e.name, path: sub ? `${sub}/${e.name}` : e.name,
      })),
    });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e).slice(0, 200) }, 500);
  }
}

/** GET /api/home?library_id=N —— 网页版首页数据（含可直接用的图片URL） */
