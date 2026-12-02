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
export async function loadToken(env: Env, account = "default"): Promise<V115Token | null> {
  // 非 default 账号从 drive_accounts 读（多账号）
  if (account && account !== "default") {
    try {
      const acc = await env.DB.prepare("SELECT credentials FROM drive_accounts WHERE driver='115' AND name=?1")
        .bind(account).first<{ credentials: string }>();
      if (acc?.credentials) {
        const c = JSON.parse(acc.credentials) as V115Token;
        if (c?.access_token && c.access_token.length > 30) {
          if ((c.expires_at || 0) - 300 < Math.floor(Date.now() / 1000) && c.refresh_token) {
            const fresh = await refreshToken(c.refresh_token, c.app_id || DEFAULT_115_APPID, c.uid);
            await saveToken(env, fresh, account);
            return fresh;
          }
          return { ...c, app_id: c.app_id || DEFAULT_115_APPID, refresh_token: c.refresh_token || "" };
        }
      }
    } catch { /* 回退到 default */ }
  }
  const row = await env.DB.prepare("SELECT * FROM v115_auth WHERE id = 1").first<{
    uid: string; app_id: string; access_token: string; refresh_token: string; expires_at: number;
  }>();
  // 防御：历史 bug 曾把字符串 "undefined" 写进库，必须校验 token 形状
  const valid = (v: unknown): v is string => typeof v === "string" && v.length > 30 && v !== "undefined" && v !== "null";
  if (!row || !valid(row.access_token)) {
    // 默认账号没授权时，退回账号表里第一个 115 账号（多账号场景）
    try {
      const first = await env.DB.prepare(
        "SELECT name FROM drive_accounts WHERE driver='115' ORDER BY id LIMIT 1",
      ).first<{ name: string }>();
      if (first?.name && first.name !== "default") return loadToken(env, first.name);
    } catch { /* ignore */ }
    return null;
  }
  const tok: V115Token = {
    uid: row.uid, app_id: row.app_id || DEFAULT_115_APPID,
    access_token: row.access_token, refresh_token: valid(row.refresh_token) ? row.refresh_token : "",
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

export async function saveToken(env: Env, tok: V115Token, account = "default"): Promise<void> {
  // 多账号：同时写 drive_accounts（default 也写，保持账号列表可见）
  try {
    await env.DB.prepare(
      "INSERT INTO drive_accounts (driver,name,credentials,created_at) VALUES ('115',?1,?2,?3) " +
      "ON CONFLICT(driver,name) DO UPDATE SET credentials=?2",
    ).bind(account || "default", JSON.stringify(tok), Math.floor(Date.now() / 1000)).run();
  } catch { /* 表未建时忽略 */ }
  if (account && account !== "default") return;
  await env.DB.prepare(
    `INSERT INTO v115_auth (id,uid,app_id,access_token,refresh_token,expires_at,updated_at)
     VALUES (1,?1,?2,?3,?4,?5,?6)
     ON CONFLICT(id) DO UPDATE SET
       uid=excluded.uid, app_id=excluded.app_id, access_token=excluded.access_token,
       refresh_token=excluded.refresh_token, expires_at=excluded.expires_at, updated_at=excluded.updated_at`,
  ).bind(tok.uid, tok.app_id, tok.access_token, tok.refresh_token, tok.expires_at, Math.floor(Date.now() / 1000)).run();
}

export async function clearToken(env: Env, account = "default"): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM drive_accounts WHERE driver='115' AND name=?1").bind(account || "default").run();
  } catch { /* ignore */ }
  if (account && account !== "default") return;
  await env.DB.prepare("DELETE FROM v115_auth WHERE id = 1").run();
}

/** 调 115 开放平台 API：token 放 Authorization: Bearer 头；不同端点 GET/POST 不同 */
async function openApi<T>(
  token: V115Token, path: string, params: Record<string, string> = {}, method: "GET" | "POST" = "GET",
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const q = new URLSearchParams(params);
    const isGet = method === "GET";
    const url = isGet ? `${OPEN_API}${path}?${q}` : `${OPEN_API}${path}`;
    const init: RequestInit = {
      method,
      headers: { "Authorization": `Bearer ${token.access_token}`, "User-Agent": UA, ...(isGet ? {} : { "Content-Type": "application/x-www-form-urlencoded" }) },
      signal: AbortSignal.timeout(30000),
    };
    if (!isGet) init.body = q.toString();
    const r = await fetch(url, init);
    const j = (await r.json()) as ApiResp<T>;
    // 115 成功：state===true/1，或 code===200
    if (j.state === true || j.state === 1 || j.code === 200) return j.data as T;
    // token 过期 → 刷新重试
    if (j.code === 40140126 || j.code === 40140125 || j.code === 40140124) {
      const fresh = await refreshToken(token.refresh_token, token.app_id, token.uid);
      token.access_token = fresh.access_token;
      token.refresh_token = fresh.refresh_token;
      continue;
    }
    if (j.code === 770004 || j.code === 406) {
      await new Promise((resolve) => setTimeout(resolve, 3000 * (attempt + 1)));
      continue;
    }
    throw new Error(`115 API ${path} 失败: ${j.code} ${j.message || j.errno || ""}`);
  }
  throw new Error(`115 API ${path} 重试失败`);
}

/** 列目录：GET /open/ufile/files，cid=父目录id（根 "0"）；返回 fn/fid/fc/pc/upt */
export async function listDir(token: V115Token, cid: string): Promise<V115Entry[]> {
  type Raw = { fn?: string; fid?: string; fc?: string; pc?: string; upt?: number };
  const data = await openApi<Raw[]>(token, "/open/ufile/files", {
    cid, show_dir: "1", limit: "1000", offset: "0",
  }, "GET");
  const arr = Array.isArray(data) ? data : [];
  return arr.map((e) => ({
    name: e.fn || "",
    is_dir: e.fc === "0",
    size: 0,
    pickcode: e.pc || "",
    fid: e.fid || "",
    mtime: Number(e.upt) || 0,
  })).filter((e) => e.name);
}

/** 取播放直链：POST /open/ufile/downurl，返回 data[file_id].url.url */
export async function getDirectUrl(token: V115Token, pickcode: string, ua = UA): Promise<string | null> {
  if (!pickcode) return null;
  const r = await fetch(`${OPEN_API}/open/ufile/downurl`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${token.access_token}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": ua },
    body: new URLSearchParams({ pick_code: pickcode }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const j = (await r.json()) as {
    state?: boolean; code?: number;
    data?: Record<string, { url?: { url?: string }; pick_code?: string }>;
  };
  if (j.code === 40140126 || j.code === 40140125 || j.code === 40140124) {
    const fresh = await refreshToken(token.refresh_token, token.app_id, token.uid);
    token.access_token = fresh.access_token;
    token.refresh_token = fresh.refresh_token;
    return getDirectUrl(token, pickcode, ua);
  }
  if (!j.state || !j.data) return null;
  for (const v of Object.values(j.data)) {
    if (v.url?.url) return v.url.url;
  }
  return null;
}

/** 取视频播放链接（备用）：GET /open/video/play 返回 video_url 数组（m3u8） */
export async function getVideoPlayUrl(token: V115Token, pickcode: string, ua = UA): Promise<string | null> {
  const q = new URLSearchParams({ pick_code: pickcode });
  const r = await fetch(`${OPEN_API}/open/video/play?${q}`, {
    headers: { "Authorization": `Bearer ${token.access_token}`, "User-Agent": ua },
    signal: AbortSignal.timeout(30000),
  });
  try {
    const j = (await r.json()) as {
      state?: boolean; code?: number; message?: string;
      data?: { video_url?: { url?: string; definition?: number }[]; url?: string };
    };
    if (j.code === 40140126 || j.code === 40140125 || j.code === 40140124) {
      const fresh = await refreshToken(token.refresh_token, token.app_id, token.uid);
      token.access_token = fresh.access_token;
      token.refresh_token = fresh.refresh_token;
      return getVideoPlayUrl(token, pickcode, ua);
    }
    if (!j.state) {
      throw new Error(`video/play code=${j.code} msg=${j.message || ""}`);
    }
    const list = j.data?.video_url || [];
    if (!list.length) return j.data?.url || null;
    // 取最高清（definition 最大）
    const best = list.slice().sort((a, b) => (b.definition || 0) - (a.definition || 0))[0];
    return best.url || null;
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("video/play")) throw e;
    return null;
  }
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

/** EdgeOne 中转取链：腾讯云出口 IP 未被 115 封，能拿到【原画】CDN 直链 */
export const EDGEONE_115_RELAY = "https://eo115relay.edgeone.dev/api?op=downurl";
/** 中转地址可被 env.EDGEONE_RELAY 覆盖（绑定自定义域名后直接换，不用改代码） */

/**
 * 通过 EdgeOne 函数取 115 原画直链。
 * Cloudflare 出口 IP 调 downurl 会被 115 拒（590031），腾讯云 IP 不会。
 */
export async function getDirectUrlViaEdgeOne(
  token: V115Token, pickcode: string, clientUa = "", relayBase = "",
): Promise<string | null> {
  if (!pickcode) return null;
  try {
    // 115 签名直链带 f=1 绑定 UA：必须用客户端 UA 生成，否则 CDN 403 invalid signature
    const uaParam = clientUa ? `&ua=${encodeURIComponent(clientUa)}` : "";
    const base = (relayBase || EDGEONE_115_RELAY).replace(/\/+$/, "");
    const u = `${base}&pickcode=${encodeURIComponent(pickcode)}${uaParam}`;
    const r = await fetch(u, {
      headers: { "x-115-token": token.access_token, "User-Agent": UA },
      signal: AbortSignal.timeout(30000),
    });
    const j = (await r.json()) as { ok?: boolean; direct?: string; host?: string };
    if (j.ok && j.direct) return j.direct;
    return null;
  } catch {
    return null;
  }
}
