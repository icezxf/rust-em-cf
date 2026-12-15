/**
 * Emby 删除条目 —— 联动删除「网盘源文件 + 媒体根镜像 + D1 索引」。
 *
 * 设计原则（对齐 QMS 的联动删除）：
 *   - 只 admin 可删
 *   - 一次判断删除范围（scope），网盘和镜像用同一个 scope，两边天然一致
 *   - 先删网盘、再删镜像、最后删 D1；任一步失败则保留 D1（可重试，不产生孤儿）
 *   - 电影/AV：目录内只有 1 个视频 → 整目录删；否则只删该文件 + 同名侧车
 *   - 剧集 Episode：只删该集文件；Season/Series：独立目录整删
 *
 * 一期实现：网盘 139（回收站，可恢复）+ 媒体根镜像（OneDrive Graph DELETE，进回收站）。
 * 二期预留：115 网盘删除（直删不可逆，需 FETCHER DO 串行保证 QPS=1）。
 *
 * 本文件是独立模块，只被 src/emby/items.ts 的薄 handler 调用。
 */
import type { Env } from "../infra/types";
import { json } from "../infra/util";

type DeleteScope = "dir" | "file";

type ItemRow = {
  id: number; title: string; type: string; library_id: number;
  strm_path: string; strm_content: string; poster: string; fanart: string;
  stills: string; series_id: number | null; season_number: number | null; parent_id: number | null;
};

/** 从 strm_content 的 URL 解析网盘映射；解析不出返回 null（该项无法联动删网盘，但镜像/D1 仍处理） */
function parseRemote(content: string): { driver: "139" | "115" | ""; fileId: string; pickcode: string; acct: string; path: string } {
  const empty = { driver: "" as const, fileId: "", pickcode: "", acct: "", path: "" };
  try {
    const u = new URL(content);
    const fileId = u.searchParams.get("fileId") || "";
    const pickcode = u.searchParams.get("pickcode") || "";
    const acct = u.searchParams.get("acct") || "";
    const path = decodeURIComponent(u.searchParams.get("path") || "");
    if (fileId) return { driver: "139", fileId, pickcode: "", acct, path };
    if (pickcode) return { driver: "115", fileId: "", pickcode, acct, path };
  } catch { /* ignore */ }
  return empty;
}

/** D1 strm_path（strm/[onedrive/]<root>/...）→ Graph 相对 library_root.root 的路径。
 *  library_root.root 目前是 "strmcf"；D1 里镜像路径形如 strm/onedrive/strmcf/139/...
 *  去掉 strm/ 与可选的 onedrive/ 与 root 段，得到 Graph 内相对路径。 */
function toGraphRel(strmPath: string, root: string): string {
  let s = String(strmPath || "").replace(/^\/+/, "").replace(/^strm\//, "");
  s = s.replace(/^onedrive\//, "");           // 镜像统一落在 OneDrive 树
  const r = String(root || "").replace(/^\/+|\/+$/g, "");
  if (r && s.startsWith(r + "/")) s = s.slice(r.length + 1);
  return s;
}

export async function deleteMedia(
  env: Env,
  user: { id: number; is_admin: number },
  itemId: string,
): Promise<Response> {
  if (user.is_admin !== 1) return json({ error: "Forbidden" }, 403);
  const id = Number(itemId);
  if (!Number.isFinite(id)) return json({ error: "invalid id" }, 404);

  const row = await env.DB.prepare(
    "SELECT id,title,type,library_id,strm_path,strm_content,poster,fanart,stills,series_id,season_number,parent_id FROM items WHERE id=?1",
  ).bind(id).first<ItemRow>();
  if (!row) return json({ error: "not found" }, 404);

  const remote = parseRemote(row.strm_content);
  const type = String(row.type || "");

  // ---- scope 判断：网盘与镜像共用 ----
  const rootRow = await env.DB.prepare("SELECT value FROM settings WHERE key='library_root'").first<{ value: string }>();
  let odRoot = "strmcf";
  try { const o = JSON.parse(rootRow?.value || "{}"); if (o.root) odRoot = String(o.root); } catch { /* ignore */ }
  const relNoRoot = toGraphRel(row.strm_path, odRoot);
  const dirRel = relNoRoot.replace(/\/[^/]+$/, ""); // 文件所在目录（Graph 相对 root）
  let scope: DeleteScope = "file";
  if (type === "Movie" || type === "Video") {
    // 电影/AV：目录内只有 1 个视频 → 整目录删。用 D1 同目录 items 数近似判断
    // （避免额外打网盘 API）。LIKE 前缀 + 转义 _ % \，防止通配符误匹配。
    const esc = (s: string) => s.replace(/[\\%_]/g, "\\$&");
    const prefix = esc(dirRel + "/");
    const cnt = await env.DB.prepare(
      "SELECT COUNT(*) n FROM items WHERE strm_path LIKE ?1 ESCAPE '\\'",
    ).bind("%/" + prefix + "%").first<{ n: number }>();
    scope = (Number(cnt?.n ?? 0) <= 1) ? "dir" : "file";
  } else if (type === "Season" || type === "Series") {
    scope = "dir";
  }
  // Episode 保持 file（只删该集）

  const errors: string[] = [];
  const warnings: string[] = [];

  // ---- ① 网盘源文件删除（一期只 139；115 二期）----
  if (remote.driver === "139" && remote.fileId) {
    try {
      const { proxyApi } = await import("../drives/drive139");
      const r = await proxyApi(env, "/recyclebin/batchTrash", { fileIds: [remote.fileId] }, remote.acct || "default");
      if (!r.ok) errors.push(`139 删除失败: ${r.error || "unknown"}`);
    } catch (e) { errors.push(`139 删除异常: ${e instanceof Error ? e.message : String(e)}`); }
  } else if (remote.driver === "115") {
    // 一期不做 115 网盘直删（不可逆 + QPS 约束），仅镜像+D1；明确告警给用户
    warnings.push("115 网盘源文件未删除（二期开放），仅清除了镜像和索引");
  }

  // ---- ② 媒体根镜像删除（OneDrive Graph）----
  try {
    const { graphDelete } = await import("../infra/graph");
    const targets: string[] = [];
    if (scope === "dir") {
      targets.push(dirRel); // 整个视频目录（Graph 相对 root）
    } else {
      // 只删该 strm + 其侧车（poster/fanart + stills）
      targets.push(relNoRoot);
      for (const p of [row.poster, row.fanart]) if (p) targets.push(toGraphRel(p, odRoot));
      try {
        const stills = JSON.parse(row.stills || "[]") as string[];
        for (const s of stills) if (s) targets.push(toGraphRel(s, odRoot));
      } catch { /* ignore */ }
    }
    // 去重后逐个删（rootRel=odRoot, rel=相对路径）
    for (const t of [...new Set(targets.filter(Boolean))]) {
      const r = await graphDelete(env, odRoot, t);
      if (!r.ok) errors.push(`镜像删除失败 ${t.slice(-40)}: ${r.error || ""}`);
    }
  } catch (e) { errors.push(`镜像删除异常: ${e instanceof Error ? e.message : String(e)}`); }

  // 有失败 → 不删 D1，返回错误（保留条目可重试）
  if (errors.length) return json({ error: "删除未完全成功，D1 已保留", errors }, 500);

  // ---- ③ D1 删除 + 级联 ----
  const statements: { sql: string; args: (number | string)[] }[] = [];
  if (type === "Series") {
    statements.push({ sql: "DELETE FROM items WHERE series_id=?1", args: [id] }); // 季+集
    statements.push({ sql: "DELETE FROM items WHERE id=?1", args: [id] });
  } else if (type === "Season") {
    statements.push({ sql: "DELETE FROM items WHERE parent_id=?1 AND type='Episode'", args: [id] });
    statements.push({ sql: "DELETE FROM items WHERE id=?1", args: [id] });
  } else {
    statements.push({ sql: "DELETE FROM items WHERE id=?1", args: [id] });
  }
  const idStr = String(id);
  statements.push({ sql: "DELETE FROM user_data WHERE item_id=?1", args: [idStr] });
  statements.push({ sql: "DELETE FROM play_history WHERE item_id=?1", args: [idStr] });
  // 逐条执行（数量少，无需 batch；用 try 包住避免单条失败中断其余清理）
  for (const { sql, args } of statements) {
    try { await env.DB.prepare(sql).bind(...args).run(); }
    catch (e) { console.error("删除 D1 失败:", sql, e); }
  }

  // warnings 用响应头带出（204 无 body），客户端/日志可见
  return new Response(null, {
    status: 204,
    headers: warnings.length ? { "X-Delete-Warning": warnings.join(" | ").slice(0, 300) } : {},
  });
}
