import { memoizeEdge } from "./memo";
//! 用户媒体库权限：管理员可访问全部；普通用户按 user_library_access 过滤。

import type { Env } from "./types";

/** 返回 null 表示不受限（管理员）；返回数组表示只能访问这些库 */
export async function allowedLibs(env: Env, userId: number, isAdmin: boolean | number): Promise<number[] | null> {
  if (isAdmin === 1 || isAdmin === true) return null;
  return memoizeEdge(`allowed-libs:${userId}`, 15000, async () => {
    try {
      const rows = await env.DB.prepare("SELECT library_id FROM user_library_access WHERE user_id = ?1")
        .bind(userId).all<{ library_id: number }>();
      return rows.results.map((r) => Number(r.library_id));
    } catch {
      return [];
    }
  });
}

/** 列名白名单：防止将来有人把外部输入当列名传进来（等于 SQL 注入） */
const LIB_COLUMNS = new Set(["library_id", "i.library_id", "items.library_id", "l.id"]);

/** 拼 SQL 片段：返回 { clause, params }；无权限时 clause 为 " AND 1=0" */
export function libFilterClause(libs: number[] | null, column = "library_id"): { clause: string; params: number[] } {
  if (libs === null) return { clause: "", params: [] };
  const col = LIB_COLUMNS.has(column) ? column : "library_id";
  if (!libs.length) return { clause: " AND 1=0", params: [] };
  return { clause: ` AND ${col} IN (${libs.map(() => "?").join(",")})`, params: libs };
}

/** 判断某库是否可访问 */
export function canAccessLib(libs: number[] | null, libraryId: number): boolean {
  return libs === null || libs.includes(libraryId);
}

/** 查某条 item 归属的库；查不到返回 null（调用方按 404 处理） */
export async function itemLibraryId(env: Env, itemId: string | number): Promise<number | null> {
  const id = Number(itemId);
  if (!Number.isFinite(id)) return null;
  return memoizeEdge(`item-library:${id}`, 30000, async () => {
    try {
      const row = await env.DB.prepare("SELECT library_id FROM items WHERE id = ?1")
        .bind(id).first<{ library_id: number }>();
      return row ? Number(row.library_id) : null;
    } catch {
      return null;
    }
  });
}

/**
 * 判断某条 item 是否属于该用户可访问的库。
 * 之前只有详情/播放接口做了这个校验，下载、字幕、季、集、演员作品等入口全都只要求「登录」，
 * 普通用户凭自增 id 就能跨库读取（横向越权）。
 * 查不到库归属时返回 true，让调用方按自己的 404 逻辑处理。
 */
export async function itemAccessible(
  env: Env,
  userId: number,
  isAdmin: boolean,
  itemId: string | number,
): Promise<boolean> {
  const libs = await allowedLibs(env, userId, isAdmin);
  if (libs === null) return true;
  const libId = await itemLibraryId(env, itemId);
  if (libId === null) return true;
  return libs.includes(libId);
}
