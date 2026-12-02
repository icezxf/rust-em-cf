/**
 * 中国移动云盘（139）驱动 —— 移植自 LitePan/Ponphil 的 drivers/139Cloud。
 * 只做「解析直链」，不含登录 UI（扫码在 web 层）。
 * 凭据：Authorization 令牌（形如 base64(prefix:account:token)，含过期时间）。
 */
import type { Env } from "./types";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const ROUTE_URL = "https://user-njs.yun.139.com/user/route/qryRoutePolicy";
const REFRESH_URL = "https://aas.caiyun.feixin.10086.cn/tellin/authTokenRefresh.do";
const WEB_ORIGIN = "https://yun.139.com";
const OP_DELAY_MS = 300;

type AuthInfo = { prefix: string; account: string; token: string; expires: number };

/** Authorization 形如 base64("xxx|account|token|expireMillis|...") */
export function parseAuthorization(raw: string): AuthInfo | null {
  try {
    const norm = raw.trim().replace(/^Basic\s+/i, "");
    const decoded = atob(norm);
    // 格式：base64("pc:账号:token|xxx|xxx|过期毫秒|...")，用 : 分 3 段
    const parts = decoded.split(":");
    if (parts.length < 3 || !parts[1].trim() || !parts[2].trim()) return null;
    const tokenParts = parts[2].split("|");
    const expires = Number(tokenParts[3] || 0);
    return { prefix: parts[0].trim(), account: parts[1].trim(), token: parts[2], expires };
  } catch { return null; }
}

/** mcloud-sign：urlencode → 字符排序 → base64 → 三层 MD5 */
function calcSign(body: string, ts: string, rand: string): string {
  const encoded = encodeURIComponent(body); // JS encodeURIComponent 与 Go url.QueryEscape(+→%20) 基本一致
  const sorted = encoded.split("").sort().join("");
  const b64 = btoa(unescape(encodeURIComponent(sorted)));
  const md5a = md5(b64);
  const md5b = md5(`${ts}:${rand}`);
  return md5(md5a + md5b).toUpperCase();
}

/** 简易 MD5（纯 JS，Worker 无 node:crypto） */
function md5(input: string): string {
  // 用内联实现；UTF-8 编码
  const bytes = new TextEncoder().encode(input);
  const len = bytes.length;
  const bitLen = len * 8;
  const withOne = len + 1;
  const paddedLen = Math.ceil(withOne / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const S = [7,12,17,22, 7,12,17,22, 7,12,17,22, 7,12,17,22,
             5,9,14,20, 5,9,14,20, 5,9,14,20, 5,9,14,20,
             4,11,16,23, 4,11,16,23, 4,11,16,23, 4,11,16,23,
             6,10,15,21, 6,10,15,21, 6,10,15,21, 6,10,15,21];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000);
  const rotl = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) >>> 0;
  for (let off = 0; off < paddedLen; off += 64) {
    const M = new Uint32Array(16);
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) { f = (B & C) | (~B & D); g = i; }
      else if (i < 32) { f = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { f = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D; D = C; C = B;
      B = (B + rotl((A + f + K[i] + M[g]) >>> 0, S[i])) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  // DataView 按小端读，输出 MD5 时要按字节反转成大端
  const hex = (n: number) => {
    const r = ((n & 0xff) << 24) | ((n & 0xff00) << 8) | ((n >>> 8) & 0xff00) | ((n >>> 24) & 0xff);
    return (r >>> 0).toString(16).padStart(8, "0");
  };
  return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}

function randomStr(n: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const a = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(a, (b) => chars[b % chars.length]).join("");
}

/** 读取凭据（存在 settings 表） */
export async function getAuth(env: Env): Promise<AuthInfo | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'drive139_auth'").first<{ value: string }>();
  if (!row?.value) return null;
  return parseAuthorization(row.value);
}

export async function setAuth(env: Env, value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('drive139_auth', ?1) ON CONFLICT(key) DO UPDATE SET value=?1")
    .bind(value.trim()).run();
}

/** 刷新 Authorization（POST authTokenRefresh.do） */
export async function refreshAuth(env: Env): Promise<string | null> {
  const auth = await getAuth(env);
  if (!auth) return null;
  const xml = `<root><token>${escapeXml(auth.token)}</token><account>${escapeXml(auth.account)}</account><clienttype>656</clienttype></root>`;
  try {
    const r = await fetch(REFRESH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/xml", "User-Agent": UA },
      body: xml,
      signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    const m = text.match(/<token>\s*([^<]+?)\s*<\/token>/i) || text.match(/<AccessToken>\s*([^<]+?)\s*<\/AccessToken>/i);
    if (!m) return null;
    const newToken = m[1].trim();
    const prefix = auth.prefix || "Basic";
    const newAuth = btoa(unescape(encodeURIComponent(`${prefix}:${auth.account}:${newToken}`)));
    await setAuth(env, newAuth);
    return newAuth;
  } catch { return null; }
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

type Ctx = { auth: string; account: string; host: string };

async function signedRequest(ctx: Ctx, url: string, body: unknown): Promise<{ data?: any; code?: string; success?: boolean; message?: string } | null> {
  const raw = JSON.stringify(body);
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19); // UTC "YYYY-MM-DD HH:mm:ss"
  const rand = randomStr(16);
  const sign = calcSign(raw, ts, rand);
  const headers: Record<string, string> = {
    "Accept": "application/json, text/plain, */*",
    "Authorization": `Basic ${ctx.auth}`,
    "CMS-DEVICE": "default",
    "Content-Type": "application/json;charset=UTF-8",
    "Inner-Hcy-Router-Https": "1",
    "Caller": "web",
    "mcloud-channel": "1000101",
    "mcloud-client": "10701",
    "mcloud-route": "001",
    "mcloud-sign": `${ts},${rand},${sign}`,
    "mcloud-version": "7.14.0",
    "Origin": WEB_ORIGIN,
    "Referer": `${WEB_ORIGIN}/w/`,
    "User-Agent": UA,
    "x-DeviceInfo": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||",
    "x-huawei-channelSrc": "10000034",
    "x-inner-ntwk": "2",
    "x-m4c-caller": "PC",
    "x-m4c-src": "10002",
    "x-SvcType": "1",
    "x-yun-module-type": "100",
    "x-yun-svc-type": "1",
  };
  try {
    const r = await fetch(url, { method: "POST", headers, body: raw, signal: AbortSignal.timeout(25000) });
    if (r.status === 401) return { code: "AUTH_EXPIRED" };
    if (!r.ok) return null;
    return await r.json() as any;
  } catch { return null; }
}

/** 路由发现：拿到个人云 host */
async function personalHost(ctx: Ctx): Promise<string | null> {
  if (ctx.host) return ctx.host;
  const body = {
    userInfo: { userType: 1, accountType: 1, accountName: ctx.account },
    modAddrType: 1,
  };
  const j = await signedRequest(ctx, ROUTE_URL, body);
  const list = j?.data?.routePolicyList || [];
  for (const item of list) {
    if (String(item.modName || "").toLowerCase() === "personal") {
      return String(item.httpsUrl || item.httpUrl || "").replace(/\/+$/, "") || null;
    }
  }
  return null;
}

/** 建上下文，必要时刷新 token */
async function makeCtx(env: Env): Promise<Ctx | null> {
  let authRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'drive139_auth'").first<{ value: string }>();
  if (!authRow?.value) return null;
  let auth = authRow.value.trim().replace(/^Basic\s+/i, "");
  const info = parseAuthorization(auth);
  if (!info) return null;
  // 过期前 5 分钟刷新
  if (info.expires && info.expires - Date.now() < 5 * 60 * 1000) {
    const fresh = await refreshAuth(env);
    if (fresh) auth = fresh.replace(/^Basic\s+/i, "");
  }
  return { auth, account: info.account, host: "" };
}

/** 按路径逐段列目录，找到 fileId */
async function pathToFileId(ctx: Ctx, path: string): Promise<string | null> {
  const host = await personalHost(ctx);
  if (!host) return null;
  const clean = path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  let parent = "/";
  for (const seg of clean) {
    const j = await signedRequest(ctx, `${host}/file/list`, {
      imageThumbnailStyleList: ["Small", "Large"],
      orderBy: "updated_at",
      orderDirection: "DESC",
      pageInfo: { pageCursor: "", pageSize: 100 },
      parentFileId: parent,
    });
    if (j?.code === "AUTH_EXPIRED") return null;
    const items = j?.data?.items || [];
    const found = items.find((it: any) => String(it.name || "").trim() === seg);
    if (!found) return null;
    parent = String(found.fileId || found.catalogId || "");
    if (!parent) return null;
    await new Promise((r) => setTimeout(r, OP_DELAY_MS));
  }
  return parent;
}

/** 解析移动云盘路径为直链。path 形如 "移动/整理完成/电影/xxx.mkv" */
export async function resolve139(env: Env, path: string, ua = ""): Promise<string | null> {
  const ctx = await makeCtx(env);
  if (!ctx) return null;
  const fileId = await pathToFileId(ctx, path);
  if (!fileId) return null;
  const host = await personalHost(ctx);
  if (!host) return null;
  const j = await signedRequest(ctx, `${host}/file/getDownloadUrl`, { fileId });
  if (j?.code === "AUTH_EXPIRED") {
    await refreshAuth(env);
    return null;
  }
  const d = j?.data;
  return String(d?.cdnUrl || d?.url || "") || null;
}
