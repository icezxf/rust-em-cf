import type { Env } from "./types";

/**
 * 全局兜底：Yamby 等客户端用 Gson 严格模式解析 Emby DTO，
 * NameGuidPair（GenreItems / TagItems / Studios）的 Id 是必填字段。
 * 无论哪个接口构造这些数组，出口统一补齐，避免漏网。
 */
function ensureGuidPairs(node: unknown, seen = new WeakSet<object>()): void {
  if (!node || typeof node !== "object") return;
  if (seen.has(node as object)) return;
  seen.add(node as object);
  if (Array.isArray(node)) {
    for (const x of node) ensureGuidPairs(x, seen);
    return;
  }
  const o = node as Record<string, unknown>;
  for (const key of ["GenreItems", "TagItems", "Studios"]) {
    const arr = o[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const pair = item as Record<string, unknown>;
          if (pair.Id === undefined || pair.Id === null || pair.Id === "") {
            const name = String(pair.Name || "");
            const prefix = key === "GenreItems" ? "genre_" : key === "TagItems" ? "tag_" : "studio_";
            pair.Id = String(name).startsWith(prefix) ? name : `${prefix}${name}`;
          }
        }
      }
    }
  }
  for (const v of Object.values(o)) if (v && typeof v === "object") ensureGuidPairs(v, seen);
}

function stableGuid(name: string): string {
  return name;  // 兜底场景保持裸名；带前缀的由各 DTO 自身生成
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  ensureGuidPairs(data);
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

/* ------------------------------------------------------------------ *
 * 密码哈希
 *
 * 旧实现是「单轮无盐 SHA-256」：同一密码哈希值相同、可离线爆破、无法
 * 逐步升级。这里换成 PBKDF2-SHA256（带随机盐），并保留对旧格式的校验，
 * 登录成功时顺手把旧记录升级成新格式（见 db.ts authenticate）。
 *
 * 存储格式：pbkdf2$<iterations>$<base64 salt>$<base64 hash>
 *
 * ⚠️ 迭代次数是「安全 vs CPU」的取舍：Cloudflare Workers 免费版每次请求只有
 * 10ms CPU，PBKDF2 100k 轮会直接撞 1102。默认取 10k，可用 secret
 * PASSWORD_ITERATIONS 上调（付费版建议 100000+）。
 * ------------------------------------------------------------------ */

/** Emby 协议里的 ServerId：所有 DTO 统一用这个常量（以前 19 处硬编码字符串，容易漂移） */
export const SERVER_ID = "rust-em-server";

export const PBKDF2_MIN_ITERATIONS = 1_000;
export const PBKDF2_DEFAULT_ITERATIONS = 10_000;
export const PBKDF2_MAX_ITERATIONS = 200_000;
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_HASH_BYTES = 32;

function toBase64(bytes: Uint8Array): string {
  let raw = "";
  for (let i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]);
  return btoa(raw);
}

function fromBase64(value: string): Uint8Array {
  const raw = atob(value);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** 常数时间比较，避免按字节比较泄露时序 */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    PBKDF2_HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

/** 旧格式：64 位十六进制，单轮 SHA-256 */
export function isLegacyPasswordHash(stored: string): boolean {
  return /^[0-9a-f]{64}$/i.test(stored || "");
}

/** 把迭代次数夹到合理区间（防手滑写个 2000 万把请求挂死） */
export function clampIterations(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return PBKDF2_DEFAULT_ITERATIONS;
  return Math.min(Math.max(Math.trunc(n), PBKDF2_MIN_ITERATIONS), PBKDF2_MAX_ITERATIONS);
}

/** 生成新的密码哈希（PBKDF2 + 随机盐） */
export async function hashPassword(
  password: string,
  iterations: number = PBKDF2_DEFAULT_ITERATIONS,
): Promise<string> {
  const iter = clampIterations(iterations);
  const salt = crypto.getRandomValues(new Uint8Array(PBKDF2_SALT_BYTES));
  const hash = await pbkdf2(password, salt, iter);
  return `pbkdf2$${iter}$${toBase64(salt)}$${toBase64(hash)}`;
}

/**
 * 校验密码。`needsUpgrade` 为 true 表示存储的还是旧格式（或迭代次数偏低），
 * 调用方应在校验通过后重新 hashPassword 写回。
 */
export async function verifyPassword(
  password: string,
  stored: string,
): Promise<{ ok: boolean; needsUpgrade: boolean }> {
  if (!stored) return { ok: false, needsUpgrade: false };

  if (isLegacyPasswordHash(stored)) {
    const legacy = await sha256(password);
    const ok = equalBytes(
      new TextEncoder().encode(legacy.toLowerCase()),
      new TextEncoder().encode(stored.toLowerCase()),
    );
    return { ok, needsUpgrade: ok };
  }

  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return { ok: false, needsUpgrade: false };
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations <= 0 || iterations > PBKDF2_MAX_ITERATIONS) {
    return { ok: false, needsUpgrade: false };
  }
  let salt: Uint8Array;
  let want: Uint8Array;
  try {
    salt = fromBase64(parts[2]);
    want = fromBase64(parts[3]);
  } catch {
    return { ok: false, needsUpgrade: false };
  }
  const got = await pbkdf2(password, salt, iterations);
  const ok = equalBytes(got, want);
  return { ok, needsUpgrade: ok && iterations < PBKDF2_DEFAULT_ITERATIONS };
}

export function randomId(): string {
  return crypto.randomUUID();
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** Emby 日期字段：完整 ISO 时间戳（7 位小数）；纯日期 YYYY-MM-DD 补零点，空值给 null */
export function embyDate(v: string | null | undefined): string | null {
  const s = String(v || "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00.0000000Z`;
  return s;
}

export function isoDate(seconds: number): string {
  // 标准 Emby / rust-em 格式：7 位小数（.0000000Z）。
  // JS 的 toISOString() 只有 3 位（.000Z），部分严格客户端（Yamby 等）
  // 反序列化时会报 "type string is not a subtype"，必须补到 7 位。
  // 未设置日期用 Emby 标准的 0001 哨兵，而不是伪造成 2024-01-01
  // （后者让没 mtime 的条目/演员显示成 2024 年，是假数据）
  if (!Number.isFinite(seconds) || seconds <= 0) return "0001-01-01T00:00:00.0000000Z";
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, ".0000000Z");
}

/* ------------------------------------------------------------------ *
 * 日志脱敏：token / 密码绝不能原样落库或回显
 * ------------------------------------------------------------------ */

/** 只保留前几位，其余打码 */
export function redactSecret(value: string, keep = 6): string {
  if (!value) return "";
  if (value.length <= keep) return "***";
  return `${value.slice(0, keep)}***`;
}

// 用「包含」匹配而非精确白名单：客户端可能传 api_key[] / XEmbyToken / access_token / sig 等变体，
// 精确名单漏掉任何一个都会让 token 明文落进 req_log
const SENSITIVE_PARAM = /token|password|secret|api[_-]?key|auth|sig|session|credential/i;

/** 把 query string 里的敏感参数值打码（保留参数名，便于排查） */
export function redactQuery(rawSearch: string): string {
  const trimmed = (rawSearch || "").replace(/^\?/, "");
  if (!trimmed) return "";
  try {
    const params = new URLSearchParams(trimmed);
    let changed = false;
    for (const key of [...params.keys()]) {
      if (SENSITIVE_PARAM.test(key)) {
        params.set(key, "***");
        changed = true;
      }
    }
    return changed ? `?${params.toString()}` : `?${trimmed}`;
  } catch {
    // 解析不了就整体打码，绝不原样落库
    return `?<unparsable:${trimmed.length}>`;
  }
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

