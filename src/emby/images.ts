import {
  authenticate, createSession, createToken, deleteToken, listSessions,
  removeUserSessions, stopPlaying, updatePlaying, userByToken,
} from "../db";
import type { Env, ItemRow, LibraryRow, SessionRow, UserRow } from "../types";
import { coversPath } from '../layout';
import { intParam, isoDate, json, nowSec, sha256, tokenFromRequest } from "../util";
import { allowedLibs, libFilterClause } from "../perms";
import { resolve139, directById as d139Direct } from "../drive139";
import { resolveOpenList } from "../driveopenlist";
import { getDirectUrl, loadToken as loadV115Token } from "../v115";
import { accountFromPath } from "../driveaccounts";
import { boxsetId } from "./people";

import { PNG, actorFileSafe, githubRaw, thumbKeyOf, thumbRaw } from "./shared";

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
    const coverPath = coversPath(`${coverId}.jpg`);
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
    // 合集没有生成封面时，退回合集里第一部影片的海报（标准 Emby 合集封面就是这样）
    if (id.startsWith("boxset_")) {
      const names = await env.DB.prepare(
        "SELECT DISTINCT set_name FROM items WHERE set_name IS NOT NULL AND set_name != ''",
      ).all<{ set_name: string }>();
      let want = "";
      for (const r of names.results) {
        for (const n of (r.set_name || "").split(" / ")) {
          const t = n.trim();
          if (t && (await boxsetId(t)) === id) want = t;
        }
      }
      if (want) {
        const first = await env.DB.prepare(
          "SELECT poster, fanart FROM items WHERE set_name LIKE ?1 AND IFNULL(poster,'') != '' ORDER BY year LIMIT 1",
        ).bind(`%${want}%`).first<{ poster: string; fanart: string }>();
        const p2 = first?.poster || first?.fanart;
        if (p2) {
          const r2 = await githubRaw(p2, env, ctx);
          if (r2) {
            return new Response(r2.body, {
              headers: {
                "Content-Type": r2.headers.get("Content-Type") || "image/jpeg",
                "Cache-Control": "public, max-age=86400",
                "X-Img-Cache": r2.headers.get("X-Img-Cache") || "unknown",
              },
            });
          }
        }
      }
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
