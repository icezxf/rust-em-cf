/**
 * 网盘账号统一表：一个驱动可以有多个账号，账号名同时用作仓库目录名。
 * strm/<驱动目录>/<账号名>/<同步目录>/...
 * 凭据按驱动自己存 JSON，互不干扰。
 */
import type { Env } from "./types";
import { strmPath as buildStrmPath } from './layout';

export type DriveDriver = "115" | "139" | "openlist";

export type DriveAccountRow = {
  id: number;
  driver: DriveDriver;
  name: string;
  credentials: string;
  created_at: number;
};

export const DRIVER_DIR: Record<string, string> = { v115: "115", v139: "139", openlist: "openlist" };
export const DRIVER_KEY: Record<string, string> = { "115": "v115", "139": "v139", openlist: "openlist" };

export function safeName(n: string): string {
  return String(n || "").trim().replace(/[^a-zA-Z0-9_-]/g, "") || "default";
}

export async function ensureTable(env: Env): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS drive_accounts (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       driver TEXT NOT NULL,
       name TEXT NOT NULL,
       credentials TEXT NOT NULL DEFAULT '{}',
       created_at INTEGER,
       UNIQUE(driver, name)
     )`,
  ).run();
}

/** 首次调用时把旧的单账号凭据迁进来（115 / 139 / OpenList 实例） */
export async function migrateLegacy(env: Env): Promise<void> {
  await ensureTable(env);
  const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM drive_accounts").first<{ n: number }>();
  if ((cnt?.n ?? 0) > 0) return;

  // 115：早期 v115_auth 单行（表已废弃；表不存在时直接跳过）
  try {
    const r = await env.DB.prepare("SELECT uid,app_id,access_token,refresh_token,expires_at FROM v115_auth WHERE id=1")
      .first<{ uid: string; app_id: string; access_token: string; refresh_token: string; expires_at: number }>();
    if (r?.access_token) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO drive_accounts (driver,name,credentials,created_at) VALUES ('115','default',?1,?2)",
      ).bind(JSON.stringify(r), Math.floor(Date.now() / 1000)).run();
    }
  } catch { /* 无旧数据 */ }

  // 139：settings drive139_auth
  try {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key='drive139_auth'").first<{ value: string }>();
    if (r?.value) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO drive_accounts (driver,name,credentials,created_at) VALUES ('139','default',?1,?2)",
      ).bind(JSON.stringify({ authorization: r.value }), Math.floor(Date.now() / 1000)).run();
    }
  } catch { /* ignore */ }

  // openlist：多个实例
  try {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key='openlist_accounts'").first<{ value: string }>();
    if (r?.value) {
      const arr = JSON.parse(r.value);
      if (Array.isArray(arr)) {
        for (const a of arr) {
          const nm = safeName(a?.name || "default");
          await env.DB.prepare(
            "INSERT OR IGNORE INTO drive_accounts (driver,name,credentials,created_at) VALUES ('openlist',?1,?2,?3)",
          ).bind(nm, JSON.stringify({ address: a.address || "", username: a.username || "", password: a.password || "", token: a.token || "", tokenAt: a.tokenAt || 0 }),
            Math.floor(Date.now() / 1000)).run();
        }
      }
    }
  } catch { /* ignore */ }
}

export async function listAccounts(env: Env, driver?: string): Promise<DriveAccountRow[]> {
  await migrateLegacy(env);
  const rows = driver
    ? await env.DB.prepare("SELECT * FROM drive_accounts WHERE driver=?1 ORDER BY id").bind(driver).all<DriveAccountRow>()
    : await env.DB.prepare("SELECT * FROM drive_accounts ORDER BY driver,id").all<DriveAccountRow>();
  return rows.results;
}

export async function getAccount(env: Env, driver: string, name: string): Promise<DriveAccountRow | null> {
  await migrateLegacy(env);
  return env.DB.prepare("SELECT * FROM drive_accounts WHERE driver=?1 AND name=?2")
    .bind(driver, name).first<DriveAccountRow>();
}

export async function upsertAccount(env: Env, driver: string, name: string, credentials: unknown): Promise<number> {
  await ensureTable(env);
  const nm = safeName(name);
  await env.DB.prepare(
    "INSERT INTO drive_accounts (driver,name,credentials,created_at) VALUES (?1,?2,?3,?4) " +
    "ON CONFLICT(driver,name) DO UPDATE SET credentials=?3",
  ).bind(driver, nm, JSON.stringify(credentials), Math.floor(Date.now() / 1000)).run();
  const row = await env.DB.prepare("SELECT id FROM drive_accounts WHERE driver=?1 AND name=?2").bind(driver, nm)
    .first<{ id: number }>();
  return row?.id ?? 0;
}

export async function deleteAccount(env: Env, driver: string, name: string): Promise<void> {
  await env.DB.prepare("DELETE FROM drive_accounts WHERE driver=?1 AND name=?2").bind(driver, name).run();
}

/** 从 strm 路径里取出账号名：strm/<驱动目录>/<账号>/... */
export function accountFromPath(strmPath: string | null | undefined, driverDir: string): string {
  const p = String(strmPath || "");
  const prefix = `${buildStrmPath(driverDir)}/`;
  if (!p.startsWith(prefix)) return "";
  const rest = p.slice(prefix.length);
  const seg = rest.split("/")[0] || "";
  // 旧结构 strm/115/片片/... 第一段是业务目录，不是账号
  if (!seg || seg === "default") return seg === "default" ? "default" : "";
  const known = new Set(["片片", "影视剧", "影视剧已经整理", "其他", "测试", "liwen", "云下载", "最近接收"]);
  return known.has(seg) ? "default" : seg;
}

export async function getAccountCredentials(env: Env, driver: string, name: string): Promise<Record<string, any> | null> {
  const row = await getAccount(env, driver, name);
  if (!row) return null;
  try { return JSON.parse(row.credentials); } catch { return null; }
}

export async function renameAccount(env: Env, driver: string, from: string, to: string): Promise<boolean> {
  await ensureTable(env);
  const a = safeName(from);
  const b = safeName(to);
  if (a === b) return true;
  const exists = await env.DB.prepare("SELECT 1 AS x FROM drive_accounts WHERE driver=?1 AND name=?2").bind(driver, b).first<{ x: number }>();
  if (exists) return false;
  await env.DB.prepare("UPDATE drive_accounts SET name=?1 WHERE driver=?2 AND name=?3").bind(b, driver, a).run();
  return true;
}
