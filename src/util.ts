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

export function tokenFromRequest(request: Request): string | null {
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const mediaBrowser = auth.match(/Token="([^"]+)"/i);
  if (mediaBrowser) return mediaBrowser[1];
  const emby = request.headers.get("X-Emby-Token");
  if (emby) return emby;
  // Emby 移动端/网页端常用这个头，之前没认 -> 客户端直接 unauthorized
  const mediaBrowserToken = request.headers.get("X-MediaBrowser-Token");
  if (mediaBrowserToken) return mediaBrowserToken;
  const embyAuth = request.headers.get("X-Emby-Authorization") || "";
  const embyToken = embyAuth.match(/Token="([^"]+)"/i);
  if (embyToken) return embyToken[1];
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
