import { memoGet, memoSet, memoDelete } from "./memo";
import { ensureSchema } from "./schema";
import type { Env, SessionRow, UserRow } from "./types";
import { clampIterations, hashPassword, nowSec, randomId, sha256, verifyPassword } from "./util";

/** 从 env 读 PBKDF2 迭代次数（默认 10k，免费版 CPU 顶得住；付费版可上调） */
export function passwordIterations(env: Env): number {
  return clampIterations(env.PASSWORD_ITERATIONS);
}

/**
 * 首次启动时按 ADMIN_PASSWORD 建管理员。
 *
 * 安全修复：以前是 `sha256(env.ADMIN_PASSWORD || "admin")` —— secret 没配时
 * 会静默建出 admin/admin 这个后门账号。现在没有 secret 就不建账号（登录直接失败），
 * 已有 admin 行照旧不动，所以升级不会把现有部署锁在外面。
 */
export async function ensureAdmin(env: Env): Promise<void> {
  const admin = await env.DB.prepare(
    "SELECT id, password_hash FROM users WHERE username = 'admin'",
  ).first<{ id: number; password_hash: string }>();

  if (admin) return; // 已有 admin 时不再用 secret 覆盖，密码以网页里修改的为准

  const seed = env.ADMIN_PASSWORD;
  if (!seed) return; // 没配 secret 就不建默认账号

  const hash = await hashPassword(seed, passwordIterations(env));
  await env.DB.prepare(
    "INSERT OR IGNORE INTO users (username, password_hash, is_admin) VALUES (?1, ?2, 1)",
  ).bind("admin", hash).run();
}

export async function authenticate(env: Env, username: string, password: string): Promise<UserRow | null> {
  await ensureAdmin(env);

  const row = await env.DB.prepare(
    "SELECT id, username, password_hash, is_admin, enable_live_tv FROM users WHERE username = ?1",
  ).bind(username).first<UserRow>();

  if (!row) {
    // 用户名不存在时也算一次很轻的 SHA-256，避免完全空转被用来枚举账号
    // （不用 PBKDF2：免费版 CPU 预算要留给真实登录）
    await sha256(password);
    return null;
  }

  const result = await verifyPassword(password, row.password_hash);
  if (!result.ok) return null;

  if (result.needsUpgrade) {
    try {
      const upgraded = await hashPassword(password, passwordIterations(env));
      await env.DB.prepare(
        "UPDATE users SET password_hash = ?1 WHERE id = ?2 AND password_hash = ?3",
      ).bind(upgraded, row.id, row.password_hash).run();
      row.password_hash = upgraded;
    } catch {
      // 升级失败不影响本次登录，下次再试
    }
  }

  return row;
}

export async function createToken(env: Env, user: UserRow, sessionId: string): Promise<string> {
  const token = randomId();
  const now = nowSec();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM tokens WHERE created_at < ?1").bind(now - 30 * 86400),
    env.DB.prepare(
      "INSERT INTO tokens (token, user_id, session_id, created_at) VALUES (?1, ?2, ?3, ?4)",
    ).bind(token, user.id, sessionId, now),
  ]);
  return token;
}

export async function userByToken(env: Env, token: string): Promise<UserRow | null> {
  const memoKey = `user-token:${token}`;
  const cached = memoGet<UserRow>(memoKey);
  if (cached) return cached;
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.password_hash, u.is_admin
       FROM tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token = ?1 AND t.created_at >= ?2`,
  ).bind(token, nowSec() - 30 * 86400).first<UserRow>();
  // 安全修复：以前这里会在查不到时 DELETE 一次 —— 任何人拿伪造 token 都能
  // 逼 D1 写一次（放大攻击）。查不到直接返回，不在读路径上写库。
  // 只缓存命中结果（不缓存 null，避免伪造 token 灌满缓存）；TTL 15 秒，登出时显式失效。
  if (row) memoSet(memoKey, row, 15000);
  return row ?? null;
}

export async function deleteToken(env: Env, token: string): Promise<void> {
  memoDelete(`user-token:${token}`);
  await env.DB.prepare("DELETE FROM tokens WHERE token = ?1").bind(token).run();
}

export async function createSession(
  env: Env,
  user: UserRow,
  client: string,
  device: string,
): Promise<string> {
  const now = nowSec();
  // 复用同一用户+同一设备的会话：客户端每次启动都会重新登录，
  // 之前每次插一条，导致会话表里同一用户堆了七八行（还互相覆盖 client/device）。
  const existing = await env.DB.prepare(
    "SELECT id FROM sessions WHERE user_id = ?1 AND device = ?2 AND client = ?3 AND last_activity > ?4 ORDER BY last_activity DESC LIMIT 1",
  ).bind(user.id, device, client, now - 7 * 86400).first<{ id: string }>();
  if (existing?.id) {
    await env.DB.prepare("UPDATE sessions SET last_activity = ?1, user_name = ?2 WHERE id = ?3")
      .bind(now, user.username, existing.id).run();
    return existing.id;
  }
  const id = randomId();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE last_activity < ?1").bind(now - 86400),
    env.DB.prepare(
      `INSERT INTO sessions (id, user_id, user_name, client, device, last_activity)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    ).bind(id, user.id, user.username, client, device, now),
  ]);
  return id;
}

export async function updatePlaying(
  env: Env,
  userId: number,
  itemId: number,
  positionTicks: number,
  isPaused: boolean,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE sessions
        SET now_playing = ?1, position_ticks = ?2, is_paused = ?3, last_activity = ?4
      WHERE user_id = ?5
        AND id = (SELECT id FROM sessions WHERE user_id = ?5 ORDER BY last_activity DESC LIMIT 1)`,
  ).bind(itemId, positionTicks, isPaused ? 1 : 0, nowSec(), userId).run();
}

export async function stopPlaying(env: Env, userId: number): Promise<void> {
  await env.DB.prepare(
    "UPDATE sessions SET now_playing = NULL, position_ticks = 0, is_paused = 0, last_activity = ?1 WHERE user_id = ?2",
  ).bind(nowSec(), userId).run();
}

export async function listSessions(env: Env, userId: number, isAdmin: boolean): Promise<SessionRow[]> {
  const sql = isAdmin
    ? "SELECT * FROM sessions ORDER BY last_activity DESC"
    : "SELECT * FROM sessions WHERE user_id = ?1 ORDER BY last_activity DESC";
  const stmt = env.DB.prepare(sql);
  const result = isAdmin ? await stmt.all<SessionRow>() : await stmt.bind(userId).all<SessionRow>();
  return result.results;
}

export async function removeUserSessions(env: Env, userId: number): Promise<void> {
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(userId).run();
}

export async function getSetting(env: Env, key: string): Promise<string | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1")
      .bind(key).first<{ value: string }>();
    return row?.value ?? null;
  } catch {
    return null;
  }
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  const sql = "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
  try {
    await env.DB.prepare(sql).bind(key, value).run();
  } catch {
    // 兼容旧库：统一建表（src/schema.ts），再重试一次
    await ensureSchema(env);
    await env.DB.prepare(sql).bind(key, value).run();
  }
}

/** 按当前配置的迭代次数算密码哈希（新建用户时用） */
export async function hashUserPassword(env: Env, password: string): Promise<string> {
  return hashPassword(password, passwordIterations(env));
}

/** 改密码：统一入口。返回影响行数，调用方据此判断「用户不存在」而不是假装成功 */
export async function updatePassword(env: Env, userId: number, newPassword: string): Promise<number> {
  const hash = await hashUserPassword(env, newPassword);
  const r = await env.DB.prepare("UPDATE users SET password_hash = ?1 WHERE id = ?2")
    .bind(hash, userId).run();
  return Number(r.meta?.changes ?? 0);
}
