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
export async function refreshToken(refreshTokenValue: string, appId: string, uid: string, opts: { attempts?: number; delayMs?: number } = {}): Promise<V115Token> {
  // QMS 同款：刷新请求本身重试 5 次、每次间隔 10s（可在调用处覆盖）
  const attempts = Math.max(1, Number(opts.attempts) || 2);
  const delayMs = Math.max(0, Number(opts.delayMs ?? 2000));
  let lastErr: unknown = null;
  // formPost 的返回可能是成功结构，也可能是 {state,code,message} 错误结构
  let j: any = null;
  for (let i = 0; i < attempts; i++) {
    try {
      j = await formPost<{ access_token: string; refresh_token: string; expires_in: number }>(
        `${AUTH_API}/open/refreshToken`,
        { refresh_token: refreshTokenValue },
      );
      break;
    } catch (e) { lastErr = e; if (i + 1 < attempts) await new Promise((r) => setTimeout(r, delayMs)); }
  }
  if (!j) throw lastErr instanceof Error ? lastErr : new Error('115 刷新令牌失败');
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
/** 给任意 Promise 加超时，避免 115 刷新接口挂死拖住整个请求 */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${label} 超时（${ms / 1000}s）`)), ms)),
  ]);
}

/** 读取某个账号的原始凭据（不刷新） */
async function readStoredToken(env: Env, account: string): Promise<V115Token | null> {
  const valid = (v: unknown): v is string => typeof v === "string" && v.length > 30 && v !== "undefined" && v !== "null";
  if (account && account !== "default") {
    const acc = await env.DB.prepare("SELECT credentials FROM drive_accounts WHERE driver='115' AND name=?1")
      .bind(account).first<{ credentials: string }>();
    if (!acc?.credentials) return null;
    try {
      const c = JSON.parse(acc.credentials) as V115Token;
      if (!valid(c?.access_token)) return null;
      return { ...c, app_id: c.app_id || DEFAULT_115_APPID, refresh_token: valid(c.refresh_token) ? c.refresh_token : "" };
    } catch { return null; }
  }
  // 两处都可能有 115 凭据：drive_accounts（面板授权写这里，刮削也读这里）与 v115_auth（cron 刷新写这里）。
  // 只认其中一个会出现「客户端能播、直接调接口 503」这种半边失效（2026-12-10 实录：
  // drive_accounts 的 token 有效、v115_auth 的已过期 326 分钟）。
  // 这里取两者中**最新**的一份：先看 v115_auth，再用 drive_accounts 覆盖更晚的。
  let best: V115Token | null = null;
  const row = await env.DB.prepare("SELECT uid, app_id, access_token, refresh_token, expires_at FROM v115_auth WHERE id = 1")
    .first<{ uid: string; app_id: string; access_token: string; refresh_token: string; expires_at: number }>();
  if (row && valid(row.access_token)) {
    best = {
      uid: row.uid, app_id: row.app_id || DEFAULT_115_APPID,
      access_token: row.access_token, refresh_token: valid(row.refresh_token) ? row.refresh_token : "",
      expires_at: row.expires_at || 0,
    };
  }
  try {
    const acc = await env.DB.prepare("SELECT credentials FROM drive_accounts WHERE driver='115' ORDER BY id LIMIT 1")
      .first<{ credentials: string }>();
    if (acc?.credentials) {
      const c = JSON.parse(acc.credentials) as V115Token;
      if (valid(c?.access_token) && Number(c.expires_at || 0) > Number(best?.expires_at || 0)) {
        best = {
          uid: c.uid || "", app_id: c.app_id || DEFAULT_115_APPID,
          access_token: c.access_token, refresh_token: valid(c.refresh_token) ? c.refresh_token : "",
          expires_at: Number(c.expires_at) || 0,
        };
      }
    }
  } catch { /* 读不到就用 v115_auth 那份 */ }
  return best;
}

/**
 * 刷新令牌：同一账号同一时刻只允许一个刷新请求（单飞）。
 * 115 的 refresh_token 是一次性的——并发刷新会让彼此失效，
 * 甚至把整条令牌链废掉（这就是"明明会自动续期却突然全部未授权"的原因）。
 * QMS 的做法是串行刷新 + 校验刷新前后的 token 是否被别人换过，这里等价实现。
 */
const refreshInFlight = new Map<string, Promise<V115Token | null>>();

/**
 * 跨 isolate 的刷新锁（D1 实现）。
 * Worker 会同时跑很多 isolate，光靠进程内 Map 挡不住并发刷新，
 * 而 115 的 refresh_token 是一次性的：两边同时刷 -> 一条链被烧掉。
 * 这里用 settings 表做一次"插入或抢占过期锁"，抢到才允许刷新。
 */
async function acquireRefreshLock(env: Env, key: string, ttlSec = 30): Promise<boolean> {
  const k = `v115_refresh_lock:${key}`;
  const now = Math.floor(Date.now() / 1000);
  try {
    const r = await env.DB.prepare(
      `INSERT INTO settings(key,value) VALUES(?1,?2)
       ON CONFLICT(key) DO UPDATE SET value=?2
       WHERE CAST(settings.value AS INTEGER) < ?3`,
    ).bind(k, String(now), now - ttlSec).run();
    return Number(r.meta?.changes ?? 0) > 0;
  } catch {
    return true;   // 拿不到锁机制就放行，别把功能卡死
  }
}

async function releaseRefreshLock(env: Env, key: string): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM settings WHERE key=?1").bind(`v115_refresh_lock:${key}`).run();
  } catch { /* ignore */ }
}

async function refreshTokenOnce(env: Env, account: string, stale: V115Token, opts: { attempts?: number; delayMs?: number } = {}): Promise<V115Token | null> {
  const key = account || "default";
  const running = refreshInFlight.get(key);
  if (running) return running;   // 已有刷新在跑，直接复用结果
  const task = (async () => {
    let locked = false;
    try {
      // 二次检查：可能别的请求（或别的 isolate）刚刷新完，库里的已经不是旧 token
      const latest = await readStoredToken(env, account).catch(() => null);
      if (latest && latest.access_token !== stale.access_token
          && (latest.expires_at || 0) - 300 > Math.floor(Date.now() / 1000)) {
        return latest;
      }
      // 跨 isolate 串行化：抢不到锁就等别人刷完再读库
      locked = await acquireRefreshLock(env, key);
      if (!locked) {
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 400));
          const cur = await readStoredToken(env, account).catch(() => null);
          if (cur && cur.access_token !== stale.access_token
              && (cur.expires_at || 0) - 300 > Math.floor(Date.now() / 1000)) {
            return cur;
          }
        }
        // 等不到就自己刷（锁可能已失效）
      }
      // 刷新给 10 秒：passportapi 偶尔慢，3 秒会误判成"需要重新授权"
      const fresh = await withTimeout(
        refreshToken(stale.refresh_token, stale.app_id || DEFAULT_115_APPID, stale.uid, opts),
        300000, "115 刷新令牌",
      );
      await saveToken(env, fresh, account);
      return fresh;
    } catch {
      return null;
    } finally {
      refreshInFlight.delete(key);
      if (locked) await releaseRefreshLock(env, key);
    }
  })();
  refreshInFlight.set(key, task);
  return task;
}

/** 定时刷新（Worker cron 调）：剩余 <30 分钟的账号主动续期，失败保留凭据等下轮 */
export async function refreshDue115(env: Env, marginSec = 1800): Promise<{ refreshed: number; skipped: number; failed: number }> {
  const now = Math.floor(Date.now() / 1000);
  const out = { refreshed: 0, skipped: 0, failed: 0 };
  let rows: Array<{ name: string; credentials: string }> = [];
  try {
    const r = await env.DB.prepare("SELECT name, credentials FROM drive_accounts WHERE driver='115'").all<{ name: string; credentials: string }>();
    rows = r.results;
  } catch { return out; }
  for (const row of rows) {
    let tok: V115Token | null = null;
    try { tok = JSON.parse(row.credentials || "{}"); } catch { tok = null; }
    if (!tok || !tok.refresh_token) { out.skipped++; continue; }
    if (Number(tok.expires_at || 0) - marginSec > now) { out.skipped++; continue; }
    // 定时任务按 QMS 节奏：5 次 × 10s
    const fresh = await refreshTokenOnce(env, row.name || "default", tok, { attempts: 5, delayMs: 10000 });
    if (fresh) out.refreshed++; else out.failed++;
  }
  return out;
}

/** 强制刷新（管理端「刷新令牌」用）：忽略提前量，直接换一次 */
export async function forceRefreshToken(env: Env, account = "default"): Promise<{ ok: boolean; expires_at?: number; uid?: string; error?: string }> {
  const tok = await readStoredToken(env, account).catch(() => null);
  if (!tok) return { ok: false, error: "没有可用的 115 凭据，请重新扫码授权" };
  if (!tok.refresh_token) return { ok: false, error: "缺少 refresh_token，请重新扫码授权" };
  const fresh = await refreshTokenOnce(env, account, tok);
  if (fresh) return { ok: true, expires_at: fresh.expires_at, uid: fresh.uid };
  const again = await readStoredToken(env, account).catch(() => null);
  if (again && (again.expires_at || 0) > Math.floor(Date.now() / 1000)) {
    return { ok: true, expires_at: again.expires_at, uid: again.uid };
  }
  return { ok: false, error: "刷新失败，refresh_token 可能已失效，请重新扫码授权" };
}

export async function loadToken(env: Env, account = "default"): Promise<V115Token | null> {
  let tok = await readStoredToken(env, account).catch(() => null);
  // 默认账号没授权时，退回账号表里第一个 115 账号
  if (!tok && (!account || account === "default")) {
    try {
      const first = await env.DB.prepare(
        "SELECT name FROM drive_accounts WHERE driver='115' ORDER BY id LIMIT 1",
      ).first<{ name: string }>();
      if (first?.name && first.name !== "default") {
        account = first.name;
        tok = await readStoredToken(env, account).catch(() => null);
      }
    } catch { /* ignore */ }
  }
  if (!tok) return null;

  // 提前 5 分钟续期；refresh_token 一次性，必须走单飞
  if ((tok.expires_at || 0) - 300 < Math.floor(Date.now() / 1000) && tok.refresh_token) {
    const fresh = await refreshTokenOnce(env, account, tok);
    if (fresh) return fresh;
    // 刷新失败：再读一次库，可能已被别的请求刷新成功
    const again = await readStoredToken(env, account).catch(() => null);
    if (again && (again.expires_at || 0) > Math.floor(Date.now() / 1000)) return again;
    // access_token 还没真正过期就先继续用，过期了才算未授权
    if ((tok.expires_at || 0) > Math.floor(Date.now() / 1000)) return tok;
    return null;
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
/**
 * 经 EdgeOne 中继取直链。
 * 背景：115 open API 屏蔽了 Cloudflare 的出口 IP（Worker / DO 一律 code=590031 服务异常），
 * 但 EdgeOne（腾讯边缘）的出口能正常拿到。实测同一 token：CF 590031 / EdgeOne state:true。
 */
async function getDirectUrlViaRelay(relay: string, token: V115Token, pickcode: string, ua: string): Promise<string | null> {
  const base = String(relay || "").replace(/\/+$/, "");
  if (!base) return null;
  const r = await fetch(`${base}/115`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // ua 必须透传：EdgeOne 用这个 UA 去 115 签链，客户端再用同一个 UA 取流
    body: JSON.stringify({ access_token: token.access_token, pick_code: pickcode, ua }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`relay HTTP ${r.status}`);
  const wrapper = (await r.json()) as { status?: number; body?: string };
  const inner = JSON.parse(String(wrapper.body || "{}")) as {
    state?: boolean; code?: number; message?: string;
    data?: Record<string, { url?: { url?: string } }>;
  };
  if (!inner.state || !inner.data) {
    throw new Error(`relay downurl code=${inner.code ?? "?"} msg=${inner.message ?? ""}`);
  }
  for (const v of Object.values(inner.data)) {
    if (v.url?.url) return v.url.url;
  }
  return null;
}

export async function getDirectUrl(
  token: V115Token,
  pickcode: string,
  ua = UA,
  relay = "",
): Promise<string | null> {
  if (!pickcode) return null;
  // ① 先走 EdgeOne 中继（Cloudflare 出口被 115 拉黑，只有它能拿到）
  if (relay) {
    try {
      const viaRelay = await getDirectUrlViaRelay(relay, token, pickcode, ua);
      if (viaRelay) return viaRelay;
    } catch { /* 中继失败再试直连 */ }
  }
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
  if (!j.state || !j.data) {
    // 把 115 的 code/message 带出去，上层才能区分「限流 770004」和「权限 590031」
    throw new Error(`downurl code=${j.code ?? "?"} msg=${(j as { message?: string }).message ?? ""}`);
  }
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
