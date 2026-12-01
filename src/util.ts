import type { Env } from "./types";

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomId(): string {
  return crypto.randomUUID();
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function isoDate(seconds: number): string {
  // 标准 Emby / rust-em 格式：7 位小数（.0000000Z）。
  // JS 的 toISOString() 只有 3 位（.000Z），部分严格客户端（Yamby 等）
  // 反序列化时会报 "type string is not a subtype"，必须补到 7 位。
  if (!Number.isFinite(seconds) || seconds <= 0) return "2024-01-01T00:00:00.0000000Z";
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, ".0000000Z");
}

/**
 * Emby 标准服务端是 ASP.NET，查询参数名不区分大小写。
 * 客户端（Entryway 用 camelCase、Hills/Yamby 用 PascalCase）拼写不一，
 * 我们按 PascalCase 读，camelCase 会被静默忽略 —— 返回 200 但参数失效。
 * 这里在入口把 key 归一成标准拼写。
 */
const EMBY_PARAM_CANON: Record<string, string> = {};
for (const k of [
  "ParentId", "IncludeItemTypes", "ExcludeItemTypes", "SeasonId", "SeriesId", "StartIndex", "Limit",
  "Fields", "Recursive", "SortBy", "SortOrder", "Filters", "Genres", "GenreIds", "Tags", "TagIds",
  "Years", "Studios", "StudioIds", "PersonIds", "Person", "SearchTerm", "IsPlayed", "IsFavorite",
  "GroupItems", "EnableTotalRecordCount", "ImageTypeLimit", "EnableImageTypes", "Type", "Ids", "Hide",
  "UserId", "MediaTypes", "OfficialRatings", "MinOfficialRating", "MaxOfficialRating",
  "MinCommunityRating", "MinCriticRating", "IsFolder", "IsMovie", "IsSeries", "NameStartsWith",
  "NameLessThan", "NameStartsWithOrGreater", "IsMissing", "IsUnaired", "CollapseBoxSetItems",
  "HasParentId", "AdjacentTo", "ItemIds", "ListItemIds", "ArtistIds", "AlbumArtistIds", "AlbumIds",
  "MinIndexNumber", "MaxIndexNumber", "IsHD", "Is4K", "HasSubtitles", "EnableImages", "ImageIndex",
  "EnableUserData", "MediaSourceId", "PlaySessionId", "Container", "Static", "Taglines",
]) EMBY_PARAM_CANON[k.toLowerCase()] = k;

/** 把请求 URL 的查询参数名归一成 Emby 标准拼写；没有需要改的就返回原请求 */
export function normalizeEmbyRequest(request: Request): Request {
  if (request.method !== "GET" && request.method !== "HEAD") return request;
  const raw = request.url;
  const q = raw.indexOf("?");
  if (q < 0) return request;
  const u = new URL(raw);
  const pairs = [...u.searchParams.entries()];
  let changed = false;
  for (const [k, v] of pairs) {
    const canon = EMBY_PARAM_CANON[k.toLowerCase()];
    if (canon && canon !== k) {
      u.searchParams.delete(k);
      if (!u.searchParams.has(canon)) u.searchParams.set(canon, v);
      changed = true;
    }
  }
  return changed ? new Request(u.toString(), request) : request;
}

/** 从 `Token="xxx"` / `Token=xxx` 里取值（部分客户端不带引号） */
function pickToken(headerValue: string): string | null {
  if (!headerValue) return null;
  const quoted = headerValue.match(/Token\s*=\s*"([^"]+)"/i);
  if (quoted) return quoted[1].trim() || null;
  const bare = headerValue.match(/Token\s*=\s*([^,;\s]+)/i);
  if (bare) return bare[1].trim() || null;
  return null;
}

export function tokenFromRequest(request: Request): string | null {
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const fromAuth = pickToken(auth);
  if (fromAuth) return fromAuth;
  const emby = request.headers.get("X-Emby-Token");
  if (emby) return emby.trim();
  // Emby 移动端/网页端常用这个头，之前没认 -> 客户端直接 unauthorized
  const mediaBrowserToken = request.headers.get("X-MediaBrowser-Token");
  if (mediaBrowserToken) return mediaBrowserToken.trim();
  const embyAuth = request.headers.get("X-Emby-Authorization") || "";
  const embyToken = pickToken(embyAuth);
  if (embyToken) return embyToken;
  const url = new URL(request.url);
  for (const key of ["api_key", "apikey", "token", "X-Emby-Token", "x-emby-token"]) {
    const value = url.searchParams.get(key);
    if (value) return value;
  }
  return null;
}

export function intParam(url: URL, key: string, fallback: number): number {
  const raw = url.searchParams.get(key);
  // 注意：Number(null) === 0，参数缺失时必须用 fallback，否则所有默认值都会变成 0
  if (raw === null || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

export function boolParam(url: URL, key: string): boolean {
  return url.searchParams.get(key) === "true";
}

export function adminRequired(env: Env): Response | null {
  if (!env.ADMIN_PASSWORD) {
    return json({ error: "ADMIN_PASSWORD 未配置，请先 wrangler secret put ADMIN_PASSWORD" }, 500);
  }
  return null;
}
