



import type { Env } from "../infra/types";
import { json, sha256 } from "../infra/util";
import { memoize, memoizeEdge } from "../infra/memo";
import { allowedLibs } from "../infra/perms";




import { boxsetId, personNameOf } from "./people";

import { PNG, coverBytes, facetKeyOf, facetKeyOfAsync, nameIdMeta, personNameOfAsync, personThumbOf, githubRaw, sniffImageMime, shortHash } from "./shared";

/** 标准 Emby：/Items/{id}/Images 返回 ImageInfo[]（图片元数据，非二进制） */
export async function embyItemImages(env: Env, rawId: string): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT poster, fanart, logo_path, thumb_path, banner_path, stills FROM items WHERE id = ?1",
  ).bind(Number(rawId)).first<{ poster: string; fanart: string; logo_path: string; thumb_path: string; banner_path: string; stills: string }>();
  if (!row) return json([]);
  const out: { ImageType: string; ImageIndex: number; ImageTag: string; Path: string }[] = [];
  const push = (type: string, path: string, index = 0) => {
    if (path) out.push({ ImageType: type, ImageIndex: index, ImageTag: shortHash(path), Path: `/Items/${rawId}/Images/${type}${index ? `/${index}` : ""}` });
  };
  push("Primary", row.poster);
  push("Backdrop", row.fanart);
  push("Logo", row.logo_path);
  push("Thumb", row.thumb_path);
  push("Banner", row.banner_path);
  try {
    const a = JSON.parse(String(row.stills || "[]"));
    if (Array.isArray(a)) a.forEach((v, i) => { if (typeof v === "string" && v) push("Backdrop", v, i + 1); });
  } catch { /* ignore */ }
  return json(out);
}

/** /Items/{id}/RemoteImages：刮削客户端请求远程图片 */
export async function embyRemoteImages(_env: Env, _id: string): Promise<Response> {
  // 我们不做远程图片检索（返回空即可让客户端走本地图片）。
  // 以前这里先查一次 items 再无条件返回空，等于每次白跑一次 D1。
  return json({ Images: [], TotalRecordCount: 0, Providers: [] });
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
async function fetchRemoteImage(url: string, ctx?: ExecutionContext): Promise<Response | null> {
  const fixed = url.replace(/image\.tmdb\.org\/t\/p\/original\//i, "image.tmdb.org/t/p/w500/");
  // 远程图片（演员头像、TMDB 海报/背景）之前每次都直接回源：同一演员出现在多部作品里
  // 详情页会反复回源 TMDB。这里按 URL 放一份 Cache API（7 天，跨请求/跨用户复用同一张公开图）。
  const cache = typeof caches !== "undefined" ? (caches as unknown as { default: Cache }).default : null;
  const cacheKey = `https://img-cache.internal/remote/${encodeURIComponent(fixed)}`;
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch { /* ignore */ }
  }
  try {
    const res = await fetch(fixed, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        "Accept": "image/jpeg,image/png;q=0.9,image/*;q=0.5",
        "Referer": (() => { try { return new URL(fixed).origin + "/"; } catch { return ""; } })(),
      },
      signal: AbortSignal.timeout(20000),
    });
    // 关键：必须校验 Content-Type 是图片。有些站点（如台标库）被 CF 挑战时返回
    // 200 text/html（no-js 页面），如果当图片吐给客户端，客户端会报 '<!DOCTYPE html>...no-js'。
    const ct = res.headers.get("content-type") || "";
    if (!res.ok || !/^image\//i.test(ct)) return null;
    if (cache && ctx) {
      try {
        const h = new Headers();
        h.set("Content-Type", ct);
        h.set("Cache-Control", "public, max-age=604800");
        const copy = new Response(res.clone().body, { status: 200, headers: h });
        ctx.waitUntil(cache.put(cacheKey, copy).catch(() => {}));
      } catch { /* 写缓存失败不影响本次响应 */ }
    }
    return res;
  } catch { return null; }
}

async function embyImageUncached(env: Env, rawId: string, type: string, index?: number, ctx?: ExecutionContext, _size?: { w: number; h: number }, userId = 1, isAdmin = false): Promise<Response> {
  // pathname 是 URL 编码的，必须先解码，否则中文名会被二次编码导致 404
  let id = rawId;
  try { id = decodeURIComponent(rawId); } catch { /* 保留原值 */ }
  // 标准 UUID id：先查 name_ids 判断虚拟条目类型（person/facet/boxset），转交对应处理。
  if (/^[0-9a-f]{8}-/.test(id)) {
    const meta = await nameIdMeta(env, id);
    if (meta?.kind === "person") return embyPersonImage(env, id, ctx, userId, isAdmin);
    // facet: name 就是 genre_xxx/tag_xxx 规范 key；boxset: 封面按旧 key boxset_<sha256(name)> 生成。
    if (meta?.kind === "facet") id = meta.name;
    if (meta?.kind === "boxset") id = `boxset_${await sha256(meta.name)}`;
  }
  // 直播频道台标：/Items/{900000+数字id}/Images/Primary —— 标准 Emby 数字频道 id
  if (/^900\d{3}$/.test(id) || id.startsWith("ch_")) {
    const { loadLiveChannels } = await import("../api/web/livetv");
    const { channelByPublicId } = await import("./livetv");
    const channels = await loadLiveChannels(env);
    const found = channelByPublicId(channels, id);
    const ch = found ? found.ch : channels.find((c) => c.id === id);
    if (ch) {
      // 源无 logo 时按频道名从公开台标库补（CCTV1/CCTV-1/湖南卫视 均可命中）。
      // 主用 epg.112114.xyz/logo（CF 出口可达）；备选 xn--rgv465a.top（CF 出口偶发 521/超时）。
      const name = encodeURIComponent(ch.name);
      const candidates = ch.logo
        ? [ch.logo]
        : [`https://epg.112114.xyz/logo/${name}.png`, `https://www.xn--rgv465a.top/tvlogo/${name}.png`];
      let raw: Response | null = null;
      for (const u of candidates) {
        raw = await fetchRemoteImage(u, ctx);
        if (raw) break;
      }
      if (raw) return new Response(raw.body, {
        headers: { "Content-Type": raw.headers.get("Content-Type") || "image/png", "Cache-Control": "public, max-age=86400" },
      });
      // 台标库没有该频道（404）：返回 1x1 占位 PNG（200），不要落到 404 让客户端报"无效"。
      // 必须带 X-Img-Placeholder=1：否则 embyImage 会把占位图写进 Cache API 缓存 7 天
      // （实测：台标源临时 521 时缓存了 1x1，之后源恢复客户端仍一直拿占位图）。
      return new Response(PNG, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Img-Placeholder": "1" } });
    }
  }
  // 演员头像走的是 /Items/person_xxx/Images/Primary（旧格式），转交演员处理逻辑。
  if (id.startsWith("person_")) {
    return embyPersonImage(env, id, ctx, userId, isAdmin);
  }
  // 拼接封面：genre_xxx / tag_xxx / boxset_xxx / lib_N -> 媒体根 covers/{id}.jpg
  const lookupId = id.startsWith("fh_") ? facetKeyOf(id) : id;
  if (/^(genre|tag|boxset|lib)_/.test(lookupId)) {
   try {
    const coverId = lookupId.replace(/_cover$/i, "");
    let raw = await coverBytes(`covers/${coverId}.jpg`, env, ctx);
    if (raw) {
      // 不能 clone().arrayBuffer() 来嗅探格式：在 Workers 里读 clone 的两端会把原
      // ReadableStream 标成 disturbed，随后 new Response(raw.body) 就抛
      // "This ReadableStream is disturbed"（实测 500）。封面是 sharp 生成的 JPEG，
      // 直接用响应头即可。
      const ct = raw.headers.get("Content-Type") || "";
      return new Response(raw.body, {
        headers: {
          "Content-Type": /^image\//i.test(ct) ? ct : "image/jpeg",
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
    return new Response(PNG, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Img-Placeholder": "1" } });
    } catch (e) {
      // 封面分支失败时给出占位图而不是 500（客户端能继续渲染列表）
      console.error("cover branch failed", e);
      return new Response(PNG, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Img-Placeholder": "1" } });
    }
  }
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
          const raw = /^https?:\/\//i.test(inherit) ? await fetchRemoteImage(inherit, ctx) : await githubRaw(inherit, env, ctx);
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
        const response = await fetchRemoteImage(path, ctx);
        if (response) {
          return new Response(response.body, {
            headers: { "Content-Type": response.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=3600" },
          });
        }
      } else {
        // 图片留在 GitHub 仓库，Worker 用 GH_TOKEN 从 raw 代理读取；
        // 要小图时先试预生成的缩略图（省流量）
        const response = await githubRaw(path, env, ctx);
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
  // UUID 虚拟 id 解析为规范 key，供下面 thumbVer/coverVer 计算（否则 UUID 路径版本键全空，
  // 换头像/重画封面后仍命中旧缓存）。与 embyImageUncached 的解析保持一致。
  let cacheId = rawId;
  if (/^[0-9a-f]{8}-/.test(rawId)) {
    const meta = await nameIdMeta(env, rawId);
    if (meta?.kind === "person") cacheId = `person_${meta.name}`;
    else if (meta?.kind === "facet") cacheId = meta.name;
    else if (meta?.kind === "boxset") cacheId = `boxset_${await sha256(meta.name)}`;
  }
  // 演员头像：缓存键必须包含 thumb 值，否则换头像后 rawId 不变会一直命中旧图
  // （用户反馈「换了头像刷新还是旧的」的根因）。单行 D1 查询很轻，可接受。
  let thumbVer = "";
  if (cacheId.startsWith("person_")) {
    try {
      const nm = decodeURIComponent(cacheId.slice(7));
      const thumb = await personThumbOf(env, nm);
      if (thumb) {
        let h = 0;
        for (let i = 0; i < thumb.length; i++) h = (h * 31 + thumb.charCodeAt(i)) | 0;
        thumbVer = Math.abs(h).toString(36);
      }
    } catch { /* 查不到就不加版本，仍按旧键 */ }
  }
  // 普通条目：缓存键加「图片路径版本」——D1 里 poster/fanart/logo/thumbs/stills 变了就换键。
  // 否则刮削补上海报前先缓存了 1×1 占位图（Cache-Control 七天），之后文件明明有了，
  // 客户端仍一直拿旧占位图（2026-12-17 实测：Series poster.jpg 存在，Primary 仍 67 字节 PNG，
  // 同一路径走 Thumb 能取到 147KB 真图 → 确定是旧缓存）。
  let artVer = "";
  if (!cacheId.startsWith("person_")) {
    try {
      let iid = cacheId;
      try { iid = decodeURIComponent(iid); } catch { /* 保留原值 */ }
      const num = Number(iid);
      if (Number.isFinite(num)) {
        const r = await memoizeEdge(`art-ver:${num}`, 60000, () => env.DB.prepare(
          "SELECT poster, fanart, logo_path, thumb_path, banner_path, stills, mtime, updated_at FROM items WHERE id = ?1",
        ).bind(num).first<{
          poster: string | null; fanart: string | null; logo_path: string | null;
          thumb_path: string | null; banner_path: string | null; stills: string | null;
          mtime: number | null; updated_at: number | null;
        }>());
        if (r) {
          // 路径 hash 之外再加 mtime/updated_at：重新扫描或文件换版本（同一路径）时失效
          const s = `${r.poster || ""}|${r.fanart || ""}|${r.logo_path || ""}|${r.thumb_path || ""}|${r.banner_path || ""}|${r.stills || ""}|${r.mtime || 0}|${r.updated_at || 0}`;
          let h = 0;
          for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
          artVer = Math.abs(h).toString(36);
        }
      }
    } catch { /* 查询失败就用旧键（不影响出图） */ }
  }
  // 直播频道台标（900xxx / ch_）：键里此前没有任何版本 → 换源/换台标后 7 天旧图。
  // 用「保存直播源」时写入的 settings.livetv_channels_ver 当版本。
  let chanVer = "";
  if (/^900\d{3}$/.test(cacheId) || cacheId.startsWith("ch_")) {
    try {
      const cv = await memoizeEdge("livetv-channels-ver", 60000, () =>
        env.DB.prepare("SELECT value FROM settings WHERE key = 'livetv_channels_ver'").first<{ value: string }>());
      chanVer = cv?.value || "";
    } catch { /* ignore */ }
  }
  // 拼接封面（genre_/tag_/boxset_/lib_）：缓存键必须带 covers.mtime 版本，
  // 否则「生成封面」重画后 Worker 仍命中旧缓存（实测 lib_26 大小还是旧图）。
  let coverVer = "";
  if (!cacheId.startsWith("person_")) {
    try {
      let cid = cacheId;
      try { cid = decodeURIComponent(cid); } catch { /* 保留原值 */ }
      if (/^(genre|tag|boxset|lib)_/.test(cid)) {
        const cr = await memoizeEdge(`cover-ver:${cid}`, 60000, () =>
          env.DB.prepare("SELECT mtime FROM covers WHERE key = ?1").bind(cid).first<{ mtime: number }>());
        if (cr) coverVer = String(Number(cr.mtime) || 0);
      }
    } catch { /* 查询失败就用旧键 */ }
  }
  // 缓存键加入「图片档位」：小图（maxWidth<=600）走缩略图，大图走原图，
  // 同一 rawId 两个档位必须是两个缓存条目，不能共用（否则小图请求拿到原图缓存）。
  // ★ 只对 Primary 生效：Logo/Thumb/Backdrop 即使带 maxWidth<=600 也不能走缩略图，
  //   否则客户端请求 clearlogo(maxWidth=400) 会拿到 Primary 竖版海报缩略图
  //   （实测：Logo 返回 400×600 poster，应为 500×203 logo）。
  const wantThumb = String(type).toLowerCase() === "primary"
    && Boolean(size && ((size.w > 0 && size.w <= 600) || (size.h > 0 && size.h <= 600)));
  const bucket = wantThumb ? "thumb" : "full";
  // 图片字节与用户无关：权限已在进入 embyImage 之前校验，缓存键不再带 userId，
  // 让同一台机器上的多个用户/客户端共享同一张缓存图（原来 u1/u2/无 token 各存一份，
  // 首次进入详情页会重复回源）。
  const key = `https://img-cache.internal/v8/${encodeURIComponent(`${rawId}|${type}|${index ?? ""}|${thumbVer}|${artVer}|cv${coverVer}|ch${chanVer}|${bucket}`)}`;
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
  // 缩略图：客户端明确要小图（maxWidth/maxHeight<=600）时，优先返回独立生成的
  // thumb/<id>.jpg（长边600、保持比例、quality90 ~50-80KB），避免每次传 590KB 原图。
  // 大图/详情页（无 maxWidth 或 >600）仍走原图，清晰度不变。
  if (wantThumb) {
    try {
      const { getMediaBackend, graphBytes } = await import("../infra/graph");
      const mb = await getMediaBackend(env);
      if (mb.backend === "onedrive" && mb.root) {
        // 先查 thumbs 表确认该 id 已有缩略图（避免无意义回源）
        const has = await memoizeEdge(`thumb-has:${rawId}`, 300000, () =>
          env.DB.prepare("SELECT 1 FROM thumbs WHERE key=?1").bind(rawId).first<{ 1: number }>());
        if (has) {
          const r = await graphBytes(env, mb.root, `thumb/${rawId}.jpg`);
          if (r && r.ok) {
            const h = new Headers(r.headers);
            h.set("Content-Type", "image/jpeg");
            h.set("Cache-Control", "public, max-age=604800");
            h.set("X-Img-Thumb", "1");
            // 写 Cache API：否则每次请求都回源 OneDrive 读缩略图（实测 TTFB 3 秒）。
            // key 已含 bucket=thumb，与原图缓存隔离。
            if (cache) {
              try {
                const body = r.clone().body;
                if (body) {
                  const ch = new Headers(h);
                  ch.set("Cache-Control", "public, max-age=604800");
                  ctx?.waitUntil?.(cache.put(key, new Response(body, { status: 200, headers: ch })).catch(() => {}));
                }
              } catch { /* 写缓存失败不影响本次响应 */ }
            }
            return new Response(r.body, { status: 200, headers: h });
          }
        }
      }
    } catch { /* 缩略图不可用 → 回退原图 */ }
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
export async function embyPersonImage(env: Env, rawId: string, ctx?: ExecutionContext, userId = 1, isAdmin = false): Promise<Response> {
  const name = await personNameOfAsync(env, rawId);
  const PNG_H = { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Img-Placeholder": "1" };

  // 非管理员：只允许看"出现在其授权库作品里"的演员（与 rust-em 一致）
  if (!isAdmin) {
    try {
      const libs = await allowedLibs(env, userId, isAdmin);
      if (libs !== null) {
        if (!libs.length) return new Response(PNG, { headers: PNG_H });
        const ph = libs.map(() => "?").join(",");
        const hit = await memoizeEdge(`person-visible:${userId}:${name}`, 15000, () =>
          env.DB.prepare(
            `SELECT 1 AS ok FROM items WHERE library_id IN (${ph})
               AND (actors LIKE ? OR actors LIKE ?) LIMIT 1`,
          ).bind(...libs, `%"name":"${name}"%`, `%"name": "${name}"%`).first<{ ok: number }>());
        if (!hit?.ok) return new Response(PNG, { headers: PNG_H });
      }
    } catch { /* 校验失败不阻塞 */ }
  }

  // 头像地址（persons.thumb → items.actors 兜底）已带 30 秒内存缓存
  const thumb = await personThumbOf(env, name, Number(rawId) || -1);

  if (thumb && /^https?:\/\//i.test(thumb)) {
    // 统一走 fetchRemoteImage：TMDB original→w500 + 浏览器 UA/Referer
    // （javstash/stashdb 拦 CF 默认 UA，裸 fetch 会 403）
    try {
      const res = await fetchRemoteImage(thumb, ctx);
      if (res) {
        return new Response(res.body, {
          headers: { "Content-Type": res.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=604800" },
        });
      }
    } catch { /* fall through */ }
  }
  if (thumb) {
    // 缩略图缓存已移除：直接用原图（封面/海报本身不大，边缘缓存足够）
    const raw = await githubRaw(thumb, env, ctx);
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
