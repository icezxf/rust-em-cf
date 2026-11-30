/**
 * 115 开放平台客户端（官方 API，OAuth PKCE 授权）
 *
 * 授权流程（AppID 用公开的 OpenList/MoviePilot 等，无需自己申请开发者应用）：
 *   1. POST passportapi.115.com/open/authDeviceCode  → uid/time/sign/qrcode
 *   2. GET  qrcodeapi.115.com/get/status/            → 轮询扫码状态
 *   3. POST passportapi.115.com/open/deviceCodeToToken → access_token/refresh_token
 *   4. POST passportapi.115.com/open/refreshToken    → 刷新
 *
 * API 基址：https://proapi.115.com
 * 参考：icezxf/QMS backend/internal/v115open
 */
import type { Env } from "./types";

const AUTH_API = "https://passportapi.115.com";
const QR_API = "https://qrcodeapi.115.com";
const OPEN_API = "https://proapi.115.com";
const UA = "Mozilla/5.0 (compatible; rust-em-cf/1.0)";

/** 默认用 OpenList 的公开 AppID（QMS 前端精选之一） */
export const DEFAULT_115_APPID = "100197303";

export interface V115Token {
  uid: string;
  app_id: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
}

export interface V115Entry {
  name: string;
  is_dir: boolean;
  size: number;
  pickcode?: string;
  fid?: string;
  mtime?: number;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** PKCE code_challenge = base64url(sha256(verifier)) */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

/** 生成随机 verifier（64 位十六进制） */
export function newVerifier(): string {
  const a = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(a).map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface ApiResp<T> {
  state?: boolean | number;
  code?: number;
  errno?: number;
  message?: string;
  error?: string;
  data?: T;
}

async function formPost<T>(url: string, params: Record<string, string>): Promise<ApiResp<T>> {
  const body = new URLSearchParams(params).toString();
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
    body,
    signal: AbortSignal.timeout(30000),
  });
  return (await r.json()) as ApiResp<T>;
}

/** 1. 获取授权二维码 */
export async function getQrCode(appId: string): Promise<{
  uid: string; time: number; sign: string; qrcode: string; verifier: string;
}> {
  const verifier = newVerifier();
  const challenge = await pkceChallenge(verifier);
  const j = await formPost<{ uid: string; time: number; sign: string; qrcode: string }>(
    `${AUTH_API}/open/authDeviceCode`,
    { client_id: appId, code_challenge: challenge, code_challenge_method: "sha256" },
  );
  if (String(j.state) !== "1" || !j.data?.uid) {
    throw new Error(`获取二维码失败: ${j.message || j.code || j.errno || "unknown"}`);
  }
  return { ...j.data, verifier };
}

/** 2. 查询扫码状态：0=未扫 1=已扫待确认 2=已确认 5=过期 */
export async function qrStatus(uid: string, time: number, sign: string): Promise<number> {
  const q = new URLSearchParams({ uid, time: String(time), sign });
  const r = await fetch(`${QR_API}/get/status/?${q}`, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(15000),
  });
  const j = (await r.json()) as ApiResp<{ status: number }>;
  if (String(j.state) !== "1") return -1;
  return j.data?.status ?? -1;
}

/** 3. 用 uid + verifier 换 token */
export async function exchangeToken(uid: string, verifier: string, appId: string): Promise<V115Token> {
  const j = await formPost<{ access_token: string; refresh_token: string; expires_in: number }>(
    `${AUTH_API}/open/deviceCodeToToken`,
    { uid, code_verifier: verifier },
  );
  if (String(j.state) !== "1" || !j.data?.access_token) {
    throw new Error(`换取 token 失败: ${j.message || j.code || j.errno || "unknown"}`);
  }
  return {
    uid,
    app_id: appId,
    access_token: j.data.access_token,
    refresh_token: j.data.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + (j.data.expires_in || 3600),
  };
}

/** 4. 刷新 token */
export async function refreshToken(refreshTokenValue: string, appId: string, uid: string): Promise<V115Token> {
  const j = await formPost<{ access_token: string; refresh_token: string; expires_in: number }>(
    `${AUTH_API}/open/refreshToken`,
    { refresh_token: refreshTokenValue },
  );
  if (String(j.state) !== "1" || !j.data?.access_token) {
    throw new Error(`刷新 token 失败: ${j.message || j.code || j.errno || "unknown"}`);
  }
  return {
    uid,
    app_id: appId,
    access_token: j.data.access_token,
    refresh_token: j.data.refresh_token || refreshTokenValue,
    expires_at: Math.floor(Date.now() / 1000) + (j.data.expires_in || 3600),
  };
}

/** 从 D1 读取 token，过期则自动刷新 */
export async function loadToken(env: Env): Promise<V115Token | null> {
  const row = await env.DB.prepare("SELECT * FROM v115_auth WHERE id = 1").first<{
    uid: string; app_id: string; access_token: string; refresh_token: string; expires_at: number;
  }>();
  if (!row?.access_token) return null;
  const tok: V115Token = {
    uid: row.uid, app_id: row.app_id || DEFAULT_115_APPID,
    access_token: row.access_token, refresh_token: row.refresh_token,
    expires_at: row.expires_at || 0,
  };
  // 提前 5 分钟刷新
  if (tok.expires_at - 300 < Math.floor(Date.now() / 1000) && tok.refresh_token) {
    const fresh = await refreshToken(tok.refresh_token, tok.app_id, tok.uid);
    await saveToken(env, fresh);
    return fresh;
  }
  return tok;
}

export async function saveToken(env: Env, tok: V115Token): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO v115_auth (id,uid,app_id,access_token,refresh_token,expires_at,updated_at)
     VALUES (1,?1,?2,?3,?4,?5,?6)
     ON CONFLICT(id) DO UPDATE SET
       uid=excluded.uid, app_id=excluded.app_id, access_token=excluded.access_token,
       refresh_token=excluded.refresh_token, expires_at=excluded.expires_at, updated_at=excluded.updated_at`,
  ).bind(tok.uid, tok.app_id, tok.access_token, tok.refresh_token, tok.expires_at, Math.floor(Date.now() / 1000)).run();
}

export async function clearToken(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM v115_auth WHERE id = 1").run();
}

/** 调 115 开放平台 API（自动带 access_token，带简单重试） */
async function openApi<T>(token: V115Token, path: string, params: Record<string, string> = {}): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const body = new URLSearchParams({ ...params, access_token: token.access_token }).toString();
    const r = await fetch(`${OPEN_API}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
      body,
      signal: AbortSignal.timeout(30000),
    });
    const j = (await r.json()) as ApiResp<T>;
    if (j.code === 200 || j.state === true || j.state === 1) return j.data as T;
    // token 过期 → 刷新后用新 token 重建 body 重试
    if (j.code === 40140126 || j.code === 40140125 || j.code === 40140124) {
      const fresh = await refreshToken(token.refresh_token, token.app_id, token.uid);
      token.access_token = fresh.access_token;
      token.refresh_token = fresh.refresh_token;
      continue;
    }
    // 限流 770004 / 406 → 退避
    if (j.code === 770004 || j.code === 406) {
      await new Promise((resolve) => setTimeout(resolve, 3000 * (attempt + 1)));
      continue;
    }
    throw new Error(`115 API ${path} 失败: ${j.code} ${j.message || j.errno || ""}`);
  }
  throw new Error(`115 API ${path} 重试失败`);
}

/** 列目录：POST /open/ufile/files，cid=父目录id（根为 "0"） */
export async function listDir(token: V115Token, cid: string): Promise<V115Entry[]> {
  type Raw = {
    fid?: string;
    file_id?: string;
    file_name?: string;
    is_dir?: boolean | number;
    file_category?: string;
    size?: number | string;
    file_size?: number | string;
    pick_code?: string;
    mtime?: number;
  };
  const data = await openApi<{ data?: Raw[] } | Raw[]>(token, "/open/ufile/files", {
    cid, show_dir: "1", limit: "1000", offset: "0",
  });
  const arr = Array.isArray(data) ? data : ((data as { data?: Raw[] }).data || []);
  return arr.map((e) => {
    const isDir = e.is_dir === true || e.is_dir === 1 || e.file_category === "0";
    return {
      name: e.file_name || "",
      is_dir: isDir,
      size: Number(e.file_size || e.size) || 0,
      pickcode: e.pick_code || "",
      fid: e.fid || e.file_id || "",
      mtime: Number(e.mtime) || 0,
    };
  }).filter((e) => e.name);
}

/** 取播放直链：POST /open/ufile/downurl（返回 data[file_id].url.url） */
export async function getDirectUrl(token: V115Token, pickcode: string, ua = UA): Promise<string | null> {
  if (!pickcode) return null;
  const body = new URLSearchParams({ pick_code: pickcode, access_token: token.access_token }).toString();
  const r = await fetch(`${OPEN_API}/open/ufile/downurl`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": ua },
    body,
    signal: AbortSignal.timeout(30000),
  });
  const j = (await r.json()) as {
    state?: boolean; code?: number; message?: string;
    data?: Record<string, { url?: { url?: string }; pick_code?: string }>;
  };
  if (!j.state || !j.data) {
    // token 过期则刷新一次重试
    if (j.code === 40140126 || j.code === 40140125 || j.code === 40140124) {
      const fresh = await refreshToken(token.refresh_token, token.app_id, token.uid);
      token.access_token = fresh.access_token;
      token.refresh_token = fresh.refresh_token;
      return getDirectUrl(token, pickcode, ua);
    }
    return null;
  }
  for (const v of Object.values(j.data)) {
    if (v.url?.url) return v.url.url;
  }
  return null;
}

/** 取视频播放链接（备用）：GET /open/video/play */
export async function getVideoPlayUrl(token: V115Token, pickcode: string, ua = UA): Promise<string | null> {
  const q = new URLSearchParams({ pick_code: pickcode, access_token: token.access_token });
  const r = await fetch(`${OPEN_API}/open/video/play?${q}`, {
    headers: { "User-Agent": ua },
    signal: AbortSignal.timeout(30000),
  });
  try {
    const j = (await r.json()) as { data?: { url?: string } } & { url?: string };
    return j.data?.url || j.url || null;
  } catch { return null; }
}

/**
 * 直接尝试用 uid+verifier 换 token（跳过 qrcodeapi/get/status）。
 * 扫码确认前 115 会返回"未确认/二维码未扫描"类错误，确认后即返回 token。
 * 用于 qrcodeapi 从海外访问超时的场景。
 */
export async function pollTokenDirect(
  uid: string, verifier: string, appId: string,
): Promise<{ token: V115Token | null; pending: boolean; error?: string }> {
  const j = await formPost<{ access_token: string; refresh_token: string; expires_in: number }>(
    `${AUTH_API}/open/deviceCodeToToken`,
    { uid, code_verifier: verifier },
  );
  if (String(j.state) === "1" && j.data?.access_token) {
    return {
      token: {
        uid, app_id: appId,
        access_token: j.data.access_token,
        refresh_token: j.data.refresh_token,
        expires_at: Math.floor(Date.now() / 1000) + (j.data.expires_in || 3600),
      },
      pending: false,
    };
  }
  const msg = `${j.message || ""} ${j.error || ""}`;
  // 未确认/未扫码 → 继续等；其余是失败
  if (/未扫|未确认|扫描|等待|pending|扫码/i.test(msg) || j.code === 0) {
    return { token: null, pending: true, error: msg || "等待扫码确认" };
  }
  return { token: null, pending: false, error: msg || `code=${j.code}` };
}

/** QMS 前端精选的 115 公开 AppID（用户可选，都是免申请的标准 OAuth 应用） */
export const V115_APPS = [
  { id: "100197303", name: "OpenList" },
  { id: "100197847", name: "MoviePilot-115" },
  { id: "100195313", name: "CloudDrive" },
  { id: "100195125", name: "媒体播放器" },
];
