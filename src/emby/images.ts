import {
  authenticate, createSession, createToken, deleteToken, listSessions,
  removeUserSessions, stopPlaying, updatePlaying, userByToken,
} from "../infra/db";
import type { Env, ItemRow, LibraryRow, SessionRow, UserRow } from "../infra/types";
import { intParam, isoDate, json, nowSec, sha256, tokenFromRequest } from "../infra/util";
import { allowedLibs, libFilterClause } from "../infra/perms";
import { resolve139, directById as d139Direct } from "../drives/drive139";
import { resolveOpenList } from "../drives/driveopenlist";
import { getDirectUrl, loadToken as loadV115Token } from "../drives/v115";
import { accountFromPath } from "../drives/driveaccounts";
import { boxsetId, personNameOf } from "./people";

import { PNG, githubRaw, sniffImageMime } from "./shared";

/** /Items/{id}/RemoteImages：刮削客户端请求远程图片 */
export async function embyRemoteImages(_env: Env, _id: string): Promise<Response> {
  // 我们不做远程图片检索（返回空即可让客户端走本地图片）。
  // 以前这里先查一次 items 再无条件返回空，等于每次白跑一次 D1。
  return json({ Images: [] });
}

/**
 * 预告片代理：/Trailer/{id}/stream —— 仅预告片走 CF 代理流量（用户要求，正片仍 302 直连）。
 * trailer 可能是外部直链，也可能是我们自己的 /115/url/video?...（需内部解析出不自取的 CDN 地址）。
 */


/**
 * 远程图片统一 fetch：TMDB original→w500 修正 + 浏览器 UA/Referer。
 * 之前只有演员头像走这套头部，海报/背景/继承图裸 fetch → javstash/stashdb 403、
 * TMDB original 404，最后都落到 1×1 占位图（用户看到空白封面）。
 */
/** 把客户端请求的 maxWidth/maxHeight/quality 转成 Cloudflare Image Resizing 选项。
 *  标准 Emby 会按请求尺寸响应（各客户端要的比例不同）；我们以前一律回原图，
 *  大图 1440x1945/576KB 每次全量下载 → 客户端刷图慢、反复空白。 */
function imageCfOptions(size?: { w: number; h: number }, quality?: number): Record<string, unknown> | undefined {
  const img: Record<string, unknown> = {};
  if (size && size.w > 0 && size.w <= 4096) img.width = size.w;
  if (size && size.h > 0 && size.h <= 4096) img.height = size.h;
  if (img.width || img.height) {
    img.fit = "scale-down";   // 不放大，只缩小；保持比例
    if (quality && quality >= 1 && quality <= 100) img.quality = quality;
    return { image: img, cacheTtl: 86400, cacheEverything: true };
  }
  return undefined;
}

async function fetchRemoteImage(url: string, size?: { w: number; h: number }, quality?: number): Promise<Response | null> {
  const fixed = url.replace(/image\.tmdb\.org\/t\/p\/original\//i, "image.tmdb.org/t/p/w500/");
  try {
    const init: RequestInit = {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        "Accept": "image/jpeg,image/png;q=0.9,image/*;q=0.5",
        "Referer": (() => { try { return new URL(fixed).origin + "/"; } catch { return ""; } })(),
      },
      signal: AbortSignal.timeout(20000),
    };
    const cfOpt = imageCfOptions(size, quality);
    if (cfOpt) (init as Record<string, unknown>).cf = cfOpt;
    const res = await fetch(fixed, init);
    return res.ok ? res : null;
  } catch { return null; }
}

async function embyImageUncached(env: Env, rawId: string, type: string, index?: number, ctx?: ExecutionContext, size?: { w: number; h: number }, userId = 1, isAdmin = false): Promise<Response> {
  // pathname 是 URL 编码的，必须先解码，否则中文名会被二次编码导致 404
  let id = rawId;
  try { id = decodeURIComponent(rawId); } catch { /* 保留原值 */ }
  // 演员头像走的是 /Items/person_xxx/Images/Primary，必须在这里转交给演员处理逻辑，
  // 否则会当成普通条目查 items 表查不到，直接返回 1x1 PNG（之前一直是这个 bug）。
  if (id.startsWith("person_")) {
    return embyPersonImage(env, id, ctx, userId, isAdmin, size);
  }
  // 拼接封面（genre_/tag_/boxset_/lib_）已移除：扫描不再生成 covers，
  // 这类 id 会走到下面的普通条目查询，查不到就返回默认图。
  const row = await env.DB.prepare("SELECT type, poster, fanart, logo_path, thumb_path, banner_path, stills FROM items WHERE id = ?1")
    .bind(Number(id)).first<{
      type?: string | null;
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
    // itemDto 对 Episode 声明 Primary 时用 poster || thumb_path（单集缺 poster 时会显示集截图），
    // 这里原来只认 poster → 客户端按 ImageTags 来取 Primary 却拿到占位图（同系列字段不一致）。
    : (row?.type === "Episode" ? (row?.poster || row?.thumb_path || null) : row?.poster);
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
          const raw = /^https?:\/\//i.test(inherit) ? await fetchRemoteImage(inherit, size) : await githubRaw(inherit, env, ctx);
          if (raw) {
            return new Response(raw.body, {
              headers: {
                "Content-Type": raw.headers.get("Content-Type") || "image/jpeg",
                "Cache-Control": "public, max-age=604800",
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
        const response = await fetchRemoteImage(path, size);
        if (response) {
          return new Response(response.body, {
            headers: { "Content-Type": response.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=3600" },
          });
        }
      } else {
        // 图片留在 GitHub 仓库，Worker 用 GH_TOKEN 从 raw 代理读取；
        // 要小图时先试预生成的缩略图（省流量）
        const response = await githubRaw(path, env, ctx, imageCfOptions(size)?.image as Record<string, unknown> | undefined);
        if (response) {
          const type = response.headers.get("Content-Type") || (/\.png$/i.test(path) ? "image/png" : "image/jpeg");
          return new Response(response.body, {
            headers: {
              "Content-Type": type,
              "Cache-Control": "public, max-age=604800",
              "X-Img-Cache": response.headers.get("X-Img-Cache") || "unknown",
            },
          });
        }
      }
    } catch {
      // fall through to placeholder
    }
  }
  return new Response(PNG, { headers: {
    "Content-Type": "image/png",
    // 占位图一律不缓存：原来被 embyImage 写进 Cache API（7 天）+ 边缘缓存，
    // 一次临时取图失败就把「没图」锁定一周（2026-12-17 Series 海报旧占位图即同类）。
    "Cache-Control": "no-store",
    "X-Img-Placeholder": "1",
  } });
}

/**
 * 图片边缘缓存（Cache API）
 *
 * 背景：响应虽然带了 Cache-Control，但带 Authorization 的请求 Cloudflare 默认不缓存，
 * 实测每张海报 4~5 秒（Worker 每次都要回源 OneDrive）。这里用 caches.default 存一份。
 * 缓存键包含 userId，避免不同权限的用户互相看到对方的图片。
 */
export async function embyImage(env: Env, rawId: string, type: string, index?: number, ctx?: ExecutionContext, size?: { w: number; h: number }, userId = 1, isAdmin = false): Promise<Response> {
  // 演员头像：缓存键必须包含 thumb 值，否则换头像后 rawId 不变会一直命中旧图
  // （用户反馈「换了头像刷新还是旧的」的根因）。单行 D1 查询很轻，可接受。
  let thumbVer = "";
  if (rawId.startsWith("person_")) {
    try {
      const nm = decodeURIComponent(rawId.slice(7));
      const row = await env.DB.prepare("SELECT thumb FROM persons WHERE name=?1 LIMIT 1").bind(nm).first<{ thumb: string | null }>();
      if (row?.thumb) {
        let h = 0;
        for (let i = 0; i < row.thumb.length; i++) h = (h * 31 + row.thumb.charCodeAt(i)) | 0;
        thumbVer = Math.abs(h).toString(36);
      }
    } catch { /* 查不到就不加版本，仍按旧键 */ }
  }
  // 普通条目：缓存键加「图片路径版本」——D1 里 poster/fanart/logo/thumbs/stills 变了就换键。
  // 否则刮削补上海报前先缓存了 1×1 占位图（Cache-Control 七天），之后文件明明有了，
  // 客户端仍一直拿旧占位图（2026-12-17 实测：Series poster.jpg 存在，Primary 仍 67 字节 PNG，
  // 同一路径走 Thumb 能取到 147KB 真图 → 确定是旧缓存）。
  let artVer = "";
  if (!rawId.startsWith("person_")) {
    try {
      let iid = rawId;
      try { iid = decodeURIComponent(iid); } catch { /* 保留原值 */ }
      const num = Number(iid);
      if (Number.isFinite(num)) {
        const r = await env.DB.prepare(
          "SELECT poster, fanart, logo_path, thumb_path, banner_path, stills FROM items WHERE id = ?1",
        ).bind(num).first<{
          poster: string | null; fanart: string | null; logo_path: string | null;
          thumb_path: string | null; banner_path: string | null; stills: string | null;
        }>();
        if (r) {
          const s = `${r.poster || ""}|${r.fanart || ""}|${r.logo_path || ""}|${r.thumb_path || ""}|${r.banner_path || ""}|${r.stills || ""}`;
          let h = 0;
          for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
          artVer = Math.abs(h).toString(36);
        }
      }
    } catch { /* 查询失败就用旧键（不影响出图） */ }
  }
  // 缓存键必须含 maxWidth/maxHeight：不同客户端要的尺寸不同，缩放后的字节也不同；
  // 共用键会让第一个客户端的原图/尺寸图被其它客户端命中（2026-12-17 实测三上悠亚头像各客户端比例不一）。
  const wh = `w${size?.w || 0}h${size?.h || 0}`;
  const key = `https://img-cache.internal/v6/${encodeURIComponent(`${rawId}|${type}|${index ?? ""}|u${userId}|${thumbVer}|${artVer}|${wh}`)}`;
  const cache = typeof caches !== "undefined" ? (caches as unknown as { default: Cache }).default : null;
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        // 旧缓存里的 Content-Type 可能是按 .jpg 写的 image/jpeg（实际字节是 WebP）：
        // 命中时也按魔数修正一次，避免历史缓存让客户端解不出封面。
        let body: ArrayBuffer | null = null;
        try { body = await hit.arrayBuffer(); } catch { /* ignore */ }
        const h = new Headers(hit.headers);
        if (body) {
          const m = sniffImageMime(body);
          if (m) h.set("Content-Type", m);
        }
        h.set("x-img-cache", "hit");
        return new Response(body || hit.body, { status: 200, headers: h });
      }
    } catch { /* 缓存不可用时忽略 */ }
  }
  const res0 = await embyImageUncached(env, rawId, type, index, ctx, size, userId, isAdmin);
  // 统一按真实字节修正图片 Content-Type（刮削抓图带 image/webp Accept，TMDB 回 WebP，
  // 但文件名是 .jpg、网盘 content-type 也是 image/jpeg → 安卓客户端解不了 WebP 显示空白）。
  let res = res0;
  if (res0.ok && res0.status === 200 && (res0.headers.get("Content-Type") || "").startsWith("image/")) {
    try {
      const buf = await res0.arrayBuffer();
      const h = new Headers(res0.headers);
      const sniffed = sniffImageMime(buf);
      if (sniffed) h.set("Content-Type", sniffed);
      res = new Response(buf, { status: 200, headers: h });
    } catch { res = res0; }
  }
  if (cache && res.ok && res.status === 200 && res.headers.get("Content-Type")?.startsWith("image/")
    && res.headers.get("X-Img-Placeholder") !== "1") {
    try {
      const body = res.clone().body;
      if (body) {
        const headers = new Headers(res.headers);
        headers.set("Cache-Control", "public, max-age=604800");
        ctx?.waitUntil?.(cache.put(key, new Response(body, { status: 200, headers })));
      }
    } catch { /* 写缓存失败不影响本次响应 */ }
  }
  const out = new Headers(res.headers);
  out.set("x-img-cache", "miss");
  return new Response(res.body, { status: res.status, headers: out });
}

/** /Persons/{id}/Images/{type}：演员头像（远程 URL 直接代理） */
export async function embyPersonImage(env: Env, rawId: string, ctx?: ExecutionContext, userId = 1, isAdmin = false, size?: { w: number; h: number }): Promise<Response> {
  const name = personNameOf(rawId);
  const PNG_H = { "Content-Type": "image/png" };

  // 非管理员：只允许看"出现在其授权库作品里"的演员（与 rust-em 一致）
  if (!isAdmin) {
    try {
      const libs = await allowedLibs(env, userId, isAdmin);
      if (libs !== null) {
        if (!libs.length) return new Response(PNG, { headers: PNG_H });
        const ph = libs.map(() => "?").join(",");
        const hit = await env.DB.prepare(
          `SELECT 1 AS ok FROM items WHERE library_id IN (${ph})
             AND (actors LIKE ? OR actors LIKE ?) LIMIT 1`,
        ).bind(...libs, `%"name":"${name}"%`, `%"name": "${name}"%`).first<{ ok: number }>();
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
    // 统一走 fetchRemoteImage：TMDB original→w500 + 浏览器 UA/Referer
    // （javstash/stashdb 拦 CF 默认 UA，裸 fetch 会 403）
    try {
      const res = await fetchRemoteImage(thumb, size);
      if (res) {
        return new Response(res.body, {
          headers: { "Content-Type": res.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=604800" },
        });
      }
    } catch { /* fall through */ }
  }
  if (thumb) {
    // 缩略图缓存已移除：直接用原图（封面/海报本身不大，边缘缓存足够）
    const raw = await githubRaw(thumb, env, ctx, imageCfOptions(size)?.image as Record<string, unknown> | undefined);
    if (raw) {
      return new Response(raw.body, {
        headers: { "Content-Type": raw.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=604800" },
      });
    }
  }
  // 取不到就返回 404：以前返回 1×1 占位，前端看起来"有头像却刷不出来"，还会被缓存住
  return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=300" } });
}

/** /Videos/{id}/Subtitles/{index}/Stream：外挂字幕 */
