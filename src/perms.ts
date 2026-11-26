//! 用户媒体库权限：管理员可访问全部；普通用户按 user_library_access 过滤。

import type { Env } from "./types";

/** 返回 null 表示不受限（管理员）；返回数组表示只能访问这些库 */
export async function allowedLibs(env: Env, userId: number, isAdmin: boolean | number): Promise<number[] | null> {
  if (isAdmin === 1 || isAdmin === true) return null;
  try {
    const rows = await env.DB.prepare("SELECT library_id FROM user_library_access WHERE user_id = ?1")
      .bind(userId).all<{ library_id: number }>();
    return rows.results.map((r) => Number(r.library_id));
  } catch {
    return [];
  }
}

/** 拼 SQL 片段：返回 { clause, params }；无权限时 clause 为 " AND 1=0" */
export function libFilterClause(libs: number[] | null, column = "library_id"): { clause: string; params: number[] } {
  if (libs === null) return { clause: "", params: [] };
  if (!libs.length) return { clause: " AND 1=0", params: [] };
  return { clause: ` AND ${column} IN (${libs.map(() => "?").join(",")})`, params: libs };
}

/** 判断某库是否可访问 */
export function canAccessLib(libs: number[] | null, libraryId: number): boolean {
  return libs === null || libs.includes(libraryId);
}
