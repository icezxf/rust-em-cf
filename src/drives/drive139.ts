/**
 * 中国移动云盘（139）驱动 —— 移植自 LitePan/Ponphil 的 drivers/139Cloud。
 * 只做「解析直链」，不含登录 UI（扫码在 web 层）。
 * 凭据：Authorization 令牌（形如 base64(prefix:account:token)，含过期时间）。
 */
import type { Env } from "../infra/types";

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

/** 深度按 key 排序（等价 Go json.Marshal 对 map 的排序） */
function goSorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(goSorted);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = goSorted((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

/** 精确等价 Go 的 url.QueryEscape 后再把 + 替换为 %20（LitePan 的 encodeURIComponent） */
function goQueryEscape(s: string): string {
  return encodeURIComponent(s)
    .replace(/!/g, "%21").replace(/\*/g, "%2A").replace(/'/g, "%27")
    .replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function calcSign(body: string, ts: string, rand: string): string {
  // Go json.Marshal 的 map key 按字母序排序；我们的 body 字段已按同样顺序插入，
  // 但为了保险这里对顶层 key 显式排序后再序列化。
  const encoded = goQueryEscape(body);
  const sorted = encoded.split("").sort().join("");
  const b64 = btoa(sorted);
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

/** 读取凭据：指定账号从 drive_accounts 读；不指定则走 settings（兼容旧数据） */
export async function getAuth(env: Env, account = ""): Promise<AuthInfo | null> {
  if (account) {
    try {
      const acc = await env.DB.prepare("SELECT credentials FROM drive_accounts WHERE driver='139' AND name=?1")
        .bind(account).first<{ credentials: string }>();
      if (acc?.credentials) {
        const c = JSON.parse(acc.credentials) as { authorization?: string };
        if (c?.authorization) return parseAuthorization(c.authorization);
      }
    } catch { /* 回退 */ }
  }
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'drive139_auth'").first<{ value: string }>();
  if (row?.value) return parseAuthorization(row.value);
  // 默认账号没配置时，退回账号表里第一个 139 账号
  try {
    const first = await env.DB.prepare(
      "SELECT name FROM drive_accounts WHERE driver='139' ORDER BY id LIMIT 1",
    ).first<{ name: string }>();
    if (first?.name) return getAuth(env, first.name);
  } catch { /* ignore */ }
  return null;
}

export async function setAuth(env: Env, value: string, account = ""): Promise<void> {
  const v = value.trim();
  // 具名账号：写进 drive_accounts（多账号）；不做 default 兜底
  if (account) {
    try {
      await env.DB.prepare(
        "INSERT INTO drive_accounts (driver,name,credentials,created_at) VALUES ('139',?1,?2,?3) " +
        "ON CONFLICT(driver,name) DO UPDATE SET credentials=?2",
      ).bind(account, JSON.stringify({ authorization: v }), Math.floor(Date.now() / 1000)).run();
    } catch { /* ignore */ }
    return;
  }
  // 不具名（旧接口只传 authorization）：只写 legacy settings，账号行由 sync139Account 按真实 uid 建
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('drive139_auth', ?1) ON CONFLICT(key) DO UPDATE SET value=?1")
    .bind(v).run();
}

/** 刷新 Authorization（POST authTokenRefresh.do） */
function withTimeout139<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${label} 超时（${ms / 1000}s）`)), ms)),
  ]);
}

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

/** 139 EdgeOne 透传：把已签名好的 headers+body 原样发给国内边缘节点，
 *  由它转发到 yun.139.com（白名单仅放行该域名）。首次播放解析走它比 Worker 直连快。
 *  relay 不可用时返回 null，调用方自动回退直连。 */
async function signedViaRelay(relay: string, url: string, headers: Record<string, string>, raw: string) {
  if (!relay) return null;
  try {
    const r = await fetch(`${relay.replace(/\/+$/, "")}/139`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, method: "POST", headers, body: raw }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return null;
    return await r.text();
  } catch { return null; }
}

async function signedRequest(
  ctx: Ctx, url: string, body: unknown, opts?: { relay?: string },
): Promise<{ data?: any; code?: string; success?: boolean; message?: string } | null> {
  // Go json.Marshal(map) 会按 key 字母序排序（含嵌套）。
  // 必须用【同一个排序后的字符串】既签名又发送，否则服务端重算签名对不上。
  const raw = JSON.stringify(goSorted(body));
  // LitePan 用 time.Now()（本地时间=北京时间 UTC+8）签名；Worker 的 Date 是 UTC，必须 +8 小时
  const ts = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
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
    "x-yun-api-version": "v1",
    "x-yun-app-channel": "10000034",
    "x-yun-channel-source": "10000034",
    "x-yun-client-info": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||",
    "x-yun-module-type": "100",
    "x-yun-svc-type": "1",
  };
  try {
    // 首次播放取直链：优先走 EdgeOne 国内节点（比 CF 出口快），失败自动回退直连。
    const relayTxt = opts?.relay ? await signedViaRelay(opts.relay, url, headers, raw) : null;
    const r = relayTxt !== null
      ? new Response(relayTxt, { status: 200 })
      : await fetch(url, { method: "POST", headers, body: raw, signal: AbortSignal.timeout(25000) });
    if (r.status === 401) return { code: "AUTH_EXPIRED" };
    const txt = await r.text();
    if (!r.ok) { await dbg(undefined, `signedRequest HTTP=${r.status} body=${txt.slice(0,150)}`); return null; }
    try { return JSON.parse(txt); } catch { return null; }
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
async function makeCtx(env: Env, account = ""): Promise<Ctx | null> {
  // 多账号：指定账号从 drive_accounts 读
  if (account) {
    const acc = await env.DB.prepare("SELECT credentials FROM drive_accounts WHERE driver='139' AND name=?1")
      .bind(account).first<{ credentials: string }>();
    let auth0 = "";
    try { auth0 = String(JSON.parse(acc?.credentials || "{}").authorization || ""); } catch { /* ignore */ }
    if (auth0) {
      const info0 = parseAuthorization(auth0.trim().replace(/^Basic\s+/i, ""));
      if (info0) {
        const ctx0: Ctx = { auth: auth0.trim().replace(/^Basic\s+/i, ""), account: info0.account, host: "" };
        const host0 = await personalHost(ctx0);
        if (host0) return { ...ctx0, host: host0 };
      }
    }
  }
  let authRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'drive139_auth'").first<{ value: string }>();
  // 默认账号没配置时，退回账号表里第一个 139 账号（多账号场景下 settings 是空的）
  if (!authRow?.value) {
    try {
      const first = await env.DB.prepare(
        "SELECT name FROM drive_accounts WHERE driver='139' ORDER BY id LIMIT 1",
      ).first<{ name: string }>();
      if (first?.name) {
        const acc = await env.DB.prepare(
          "SELECT credentials FROM drive_accounts WHERE driver='139' AND name=?1",
        ).bind(first.name).first<{ credentials: string }>();
        let raw0 = "";
        try { raw0 = String(JSON.parse(acc?.credentials || "{}").authorization || ""); } catch { /* ignore */ }
        if (raw0) {
          const auth0 = raw0.trim().replace(/^Basic\s+/i, "");
          const info0 = parseAuthorization(auth0);
          if (info0) return { auth: auth0, account: info0.account, host: "" };
        }
      }
    } catch { /* ignore */ }
    return null;
  }
  let auth = authRow.value.trim().replace(/^Basic\s+/i, "");
  const info = parseAuthorization(auth);
  if (!info) return null;
  // 过期前 5 分钟刷新
  if (info.expires && info.expires - Date.now() < 5 * 60 * 1000) {
    try {
      const fresh = await withTimeout139(refreshAuth(env), 4000, "139 刷新令牌");
      if (fresh) auth = fresh.replace(/^Basic\s+/i, "");
    } catch { /* 刷新失败就继续用旧凭据 */ }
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
    // 逐页找：之前只看第一页（100 条），目录项超过 100 时路径解析必然失败 →
    // 播放返回「139 resolve failed」。翻页上限与 listDir 保持一致（50 页）。
    let found: any = null;
    let cursor = "";
    for (let page = 0; page < 50; page++) {
      const j = await signedRequest(ctx, `${host}/file/list`, {
        imageThumbnailStyleList: ["Small", "Large"],
        orderBy: "updated_at",
        orderDirection: "DESC",
        pageInfo: { pageCursor: cursor, pageSize: 100 },
        parentFileId: parent,
      });
      if (j?.code === "AUTH_EXPIRED") return null;
      const items = j?.data?.items || [];
      found = items.find((it: any) => String(it.name || "").trim() === seg);
      if (found) break;
      cursor = String(j?.data?.nextPageCursor || "");
      if (!cursor) break;
      await new Promise((r) => setTimeout(r, OP_DELAY_MS));
    }
    if (!found) return null;
    parent = String(found.fileId || found.catalogId || "");
    if (!parent) return null;
    await new Promise((r) => setTimeout(r, OP_DELAY_MS));
  }
  return parent;
}

/** 解析移动云盘路径为直链。path 形如 "移动/整理完成/电影/xxx.mkv" */
export async function resolve139(env: Env, path: string, ua = "", account = ""): Promise<string | null> {
  const ctx = await makeCtx(env, account);
  if (!ctx) return null;
  const fileId = await pathToFileId(ctx, path);
  if (!fileId) return null;
  const host = await personalHost(ctx);
  if (!host) return null;
  // 首次播放取直链：走 EdgeOne 国内节点加快解析（relay 失败时 signedRequest 自动回退直连）
  const relay = String((env as unknown as Record<string, unknown>).EDGEONE_RELAY || "");
  const j = await signedRequest(ctx, `${host}/file/getDownloadUrl`, { fileId }, { relay });
  if (j?.code === "AUTH_EXPIRED") {
    await refreshAuth(env);
    return null;
  }
  // 单次解析：之前命中 mcloud 节点会再发一次 getDownloadUrl 换节点，
  // 实测多花 1~3 秒且多数返回同一节点，得不偿失（手机端播放器会因此超时）。
  return pick139Url(j?.data) || null;
}


/* ==================== 扫码登录 ==================== */
const QR_THIRD_LOGIN = "https://user-njs.yun.139.com/user/thirdlogin";
const QR_PAGE_PREFIX = "https://yun.139.com/w/#/qrcLogin";
const QR_CLIENT_TYPE = 670;
const QR_CPID = 292;
const QR_PIN_TYPE = 21;
const QR_APP_VERSION = "mCloud_4.3.0_536";
const QR_WEB_VERSION = "7.17.9";
const QR_TRANSPORT_KEY = "UqEZkrjCKfa02pP6jntzFmkzOz86zHUC"; // AES-256-CBC
const QR_DATA_KEY = "qPqDw263XgFgL3u8"; // AES-128-ECB
const QR_TIMEOUT = 300;

type QRSession = { ts: number; sid: string; vid: string };

function qrRandom(n: number): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const a = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(a, (b) => chars[b % chars.length]).join("");
}

function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str: string): Uint8Array {
  let s = str.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const raw = atob(s);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** pkcs7 */
function pkcs7Pad(data: Uint8Array, block = 16): Uint8Array {
  const n = block - (data.length % block);
  const out = new Uint8Array(data.length + n);
  out.set(data); out.fill(n, data.length);
  return out;
}
function pkcs7Unpad(data: Uint8Array): Uint8Array {
  if (!data.length) return data;
  const n = data[data.length - 1];
  if (n <= 0 || n > 16 || n > data.length) return data;
  return data.slice(0, data.length - n);
}

async function importAesKey(key: Uint8Array, algo: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", key as BufferSource, { name: algo }, false, ["encrypt", "decrypt"]);
}

/**
 * AES-128-ECB 解密（WebCrypto 不支持 ECB，用 CBC 模拟）。
 * CBC 解密 P_i = D(C_i) XOR C_{i-1}（iv=0 时 C_0=0），
 * 所以 ECB 的 D(C_i) = P_i XOR C_{i-1} —— 一次性 CBC 解密后把链式 XOR 还原即可。
 * 为使 WebCrypto 的 PKCS#7 校验通过，末尾追加一个「解密后恰好是合法 padding」的伪造块。
 */
async function aesEcbDecrypt(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await importAesKey(key, "AES-CBC");
  const zero = new Uint8Array(16);
  const n = data.length / 16;
  const last = data.slice((n - 1) * 16, n * 16);
  // fake = E(0x10*16 XOR last)，这样 D(fake) XOR last = 0x10*16（合法 padding=16）
  const padBlock = new Uint8Array(16).fill(16);
  const xored = new Uint8Array(16);
  for (let i = 0; i < 16; i++) xored[i] = padBlock[i] ^ last[i];
  const fakeEnc = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: zero }, k, xored));
  const fake = fakeEnc.slice(0, 16);
  // 解密 data + fake（iv=0）：前 n 块是 P_i = D(C_i) XOR C_{i-1}，最后一块是合法 padding
  const combined = new Uint8Array(data.length + 16);
  combined.set(data); combined.set(fake, data.length);
  const dec = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: zero }, k, combined));
  // 还原 ECB：ECB_i = P_i XOR C_{i-1}
  const out = new Uint8Array(data.length);
  for (let i = 0; i < n; i++) {
    const prev = i === 0 ? zero : data.slice((i - 1) * 16, i * 16);
    for (let j = 0; j < 16; j++) out[i * 16 + j] = dec[i * 16 + j] ^ prev[j];
  }
  return out;
}

/** 深度递归查找字段名（对齐 LitePan 的 findStringByKeys，支持嵌套 map） */
function findDeep(obj: unknown, keys: string[]): string {
  const want = new Set(keys.map((k) => k.toLowerCase()));
  let found = "";
  const walk = (v: unknown) => {
    if (found) return;
    if (Array.isArray(v)) { for (const x of v) { walk(x); if (found) return; } }
    else if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (want.has(k.toLowerCase())) {
          const s = scalarToString(child);
          if (s) { found = s; return; }
        }
      }
      for (const child of Object.values(v as Record<string, unknown>)) { walk(child); if (found) return; }
    }
  };
  walk(obj);
  return found;
}
function scalarToString(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "true" : "false";
  return "";
}

async function dbg(env: Env | undefined, msg: string): Promise<void> {
  const e = env;
  if (!e) return;
  try {
    const prev = await e.DB.prepare("SELECT value FROM settings WHERE key='d139_debug'").first<{value:string}>();
    const line = `[${new Date().toISOString()}] ${msg}`;
    const val = ((prev?.value || "") + "\n" + line).slice(-4000);
    await e.DB.prepare("INSERT INTO settings(key,value) VALUES('d139_debug',?1) ON CONFLICT(key) DO UPDATE SET value=?1").bind(val).run();
  } catch { /* ignore */ }
}

async function parseQRData(raw: unknown, env?: Env): Promise<Record<string, unknown>> {
  await dbg(env, `data type=${typeof raw} len=${String(raw ?? "").length} head=${String(raw ?? "").slice(0,80)}`);
  if (raw == null) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  const str = String(raw).trim();
  if (!str) return {};
  if (str.startsWith("{")) { try { return JSON.parse(str); } catch { return {}; } }
  // hex → AES-128-ECB 解密
  try {
    const hex = str.replace(/^0x/i, "");
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    const key = new TextEncoder().encode(QR_DATA_KEY);
    const dec = pkcs7Unpad(await aesEcbDecrypt(key, bytes));
    const text = new TextDecoder().decode(dec);
    await dbg(env, `ECB解密结果 head=${text.slice(0,120)}`);
    return JSON.parse(text);
  } catch (e) { await dbg(env, `ECB解密失败: ${String(e).slice(0,80)}`); return {}; }
}

/** AES-256-CBC 解密传输层（前 16 字节是 IV） */
async function qrDecryptTransport(text: string): Promise<string | null> {
  try {
    let s = text.trim();
    if (s.startsWith('"')) { try { s = JSON.parse(s); } catch { /* ignore */ } }
    const raw = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    if (raw.length < 16 || raw.length % 16 !== 0) return null;
    const iv = raw.slice(0, 16);
    const ct = raw.slice(16);
    const k = await importAesKey(new TextEncoder().encode(QR_TRANSPORT_KEY), "AES-CBC");
    const dec = pkcs7Unpad(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, k, ct)));
    return new TextDecoder().decode(dec);
  } catch { return null; }
}

/** 发起扫码：返回 session token 与二维码 URL（前端渲染二维码） */
export async function qrStart(): Promise<{ token: string; qrUrl: string; expiresIn: number }> {
  const sid = qrRandom(16);
  const vid = qrRandom(32);
  const qrUrl = `${QR_PAGE_PREFIX}?sID=${sid}&dID=${vid}&cType=9`;
  const sess: QRSession = { ts: Math.floor(Date.now() / 1000), sid, vid };
  const token = b64urlEncode(new TextEncoder().encode(JSON.stringify(sess)));
  return { token, qrUrl, expiresIn: QR_TIMEOUT };
}

async function sha1Hex(s: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** 轮询扫码状态 */
export async function qrPoll(env: Env, token: string, account = ""): Promise<{ status: string; message: string; authorization?: string }> {
  let sess: QRSession;
  try { sess = JSON.parse(new TextDecoder().decode(b64urlDecode(token))); } catch {
    return { status: "failed", message: "会话无效" };
  }
  if (!sess.sid || Math.floor(Date.now() / 1000) - sess.ts > QR_TIMEOUT) {
    return { status: "expired", message: "二维码已过期" };
  }
  const body: Record<string, unknown> = {
    msisdn: "", random: "", dycpwd: sess.sid, cpid: QR_CPID,
    clienttype: QR_CLIENT_TYPE, version: QR_APP_VERSION, pintype: QR_PIN_TYPE,
    secinfo: await sha1Hex(`fetion.com.cn:${sess.sid}`),
    loginMode: "0", extInfo: {},
  };
  const plain = JSON.stringify(body);
  // 传输层加密：IV(16) + AES-256-CBC(body)
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const k = await importAesKey(new TextEncoder().encode(QR_TRANSPORT_KEY), "AES-CBC");
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, k, pkcs7Pad(new TextEncoder().encode(plain))));
  const payload = new Uint8Array(iv.length + encrypted.length);
  payload.set(iv); payload.set(encrypted, iv.length);
  const b64 = btoa(Array.from(payload, (c) => String.fromCharCode(c)).join(""));

  const ts = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
  const rand = randomStr(16);
  const sign = calcSign(plain, ts, rand);
  const headers: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    CMS_DEVICE: "default", "Content-Type": "application/json;charset=UTF-8",
    "Inner-Hcy-Router-Https": "1", Caller: "web",
    "mcloud-channel": "1000101", "mcloud-client": "10701", "mcloud-route": "001",
    "mcloud-sign": `${ts},${rand},${sign}`,
    "mcloud-version": QR_WEB_VERSION, Origin: WEB_ORIGIN, Referer: `${WEB_ORIGIN}/w/`,
    "User-Agent": UA,
    "x-DeviceInfo": `||9|${QR_WEB_VERSION}|chrome|120.0.0.0|${sess.vid}||windows 10||zh-CN|||`,
    "x-yun-client-info": `||9|${QR_WEB_VERSION}|chrome|120.0.0.0|${sess.vid}||windows 10||zh-CN|||dW5kZWZpbmVk||`,
    "hcy-cool-flag": "1",
  };
  delete (headers as Record<string, unknown>).Authorization;
  try {
    const r = await fetch(QR_THIRD_LOGIN, {
      method: "POST", headers, body: JSON.stringify(b64),
      signal: AbortSignal.timeout(20000),
    });
    let text = await r.text();
    if (!text.trim()) return { status: "waiting", message: "等待扫码" };
    let envelope: Record<string, unknown> | null = null;
    await dbg(env, `轮询响应 len=${text.length} head=${text.slice(0,40)}`);
    const decrypted = await qrDecryptTransport(text);
    if (decrypted) { await dbg(env, `CBC解密OK len=${decrypted.length}`); try { envelope = JSON.parse(decrypted); } catch { /* ignore */ } }
    if (!envelope) { try { envelope = JSON.parse(text); } catch { return { status: "waiting", message: "等待扫码" }; } }
    await dbg(env, `envelope keys=${envelope ? Object.keys(envelope).join(",") : "null"} code=${envelope?.code} success=${envelope?.success} statusCode=${envelope?.statusCode}`);

    const success = envelope?.success === true || envelope?.success === "true";
    const code = String(envelope?.code ?? "");
    const statusCode = String(envelope?.statusCode ?? "");
    const data = await parseQRData(envelope?.data, env);
    const hasCreds = Boolean(
      scalarToString(data.account) || scalarToString(data.msisdn) || scalarToString(data.phoneNumber)
      || scalarToString(data.authToken) || scalarToString(data.token)
      || findDeep(data, ["account", "msisdn", "phoneNumber", "encryptAccount", "authToken", "token", "accessToken"]),
    );
    if (hasCreds || success || code === "0" || code === "0000" || statusCode === "200") {
      await dbg(env, `成功分支 data keys=${Object.keys(data).join(",")}`);
      // 注意：变量名不能叫 account —— 会遮蔽函数参数（用户指定的账号名），
      // 之前这里遮蔽后把手机号当成账号名写进了 drive_accounts。
      let phoneAcct = scalarToString(data.account) || scalarToString(data.msisdn) || scalarToString(data.phoneNumber)
        || findDeep(data, ["account", "msisdn", "phoneNumber"]);
      const encAcc = scalarToString(data.encryptAccount) || findDeep(data, ["encryptAccount"]);
      let realAccount = phoneAcct;
      if (!realAccount && encAcc) { try { realAccount = atob(encAcc).trim(); } catch { realAccount = encAcc; } }
      const token2 = scalarToString(data.token) || scalarToString(data.authToken) || scalarToString(data.accessToken)
        || findDeep(data, ["authToken", "token", "accessToken"]);
      await dbg(env, `提取 account=${realAccount ? "有(" + realAccount.length + ")" : "空"} token=${token2 ? "有(" + token2.length + ")" : "空"}`);
      if (realAccount && token2) {
        const auth = btoa(unescape(encodeURIComponent(`pc:${realAccount}:${token2}`)));
        await setAuth(env, auth, account);
        return { status: "success", message: "登录成功", authorization: auth };
      }
      return { status: "failed", message: "扫码成功但未返回账号或令牌" };
    }
    const expired = ["200059542"].includes(code) || Math.floor(Date.now()/1000) - sess.ts > QR_TIMEOUT;
    if (expired) return { status: "expired", message: "二维码已过期" };
    if (["200059549","200059543","200059545","200059546","200059547","9101"].includes(code)) {
      return { status: "failed", message: String(envelope?.message || "登录失败") };
    }
    return { status: "waiting", message: "请用移动云盘 App 扫码并在手机上确认" };
  } catch (e) {
    return { status: "waiting", message: "等待扫码" };
  }
}


/** 公开：路径 → fileId（供同步脚本/目录选择器用） */
export async function pathToId(env: Env, path: string): Promise<string | null> {
  const ctx = await makeCtx(env);
  if (!ctx) return null;
  return pathToFileId(ctx, path);
}

/** 公开：列出目录内容（与 115 的 listDir / OpenList 的 listDir 同接口） */
/**
 * CI 代理：把 139 API 调用交给 Worker 执行。
 * GitHub Actions（Azure eastus）到 personal-kd-njs.yun.139.com 经常 ETIMEDOUT，
 * 而 Worker 出口稳定（播放解析一直正常），所以同步脚本改走这里。
 */
export async function proxyApi(
  env: Env, path: string, body: unknown, account = "",
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const ctx = await makeCtx(env, account);
  if (!ctx) return { ok: false, error: "139 未授权" };
  const host = await personalHost(ctx);
  if (!host) return { ok: false, error: "139 host 解析失败" };
  const j = await signedRequest(ctx, `${host}${path}`, body);
  if (!j) return { ok: false, error: "139 无响应" };
  return { ok: true, data: j };
}

export async function listDir(env: Env, path: string, account = ""): Promise<{ name: string; isDir: boolean; id: string }[]> {
  const ctx = await makeCtx(env, account);
  if (!ctx) return [];
  const host = await personalHost(ctx);
  if (!host) return [];
  const parent = path && path !== "/" ? await pathToFileId(ctx, path) : "/";
  if (!parent) return [];
  let cursor = "";
  const out: { name: string; isDir: boolean; id: string }[] = [];
  for (let page = 0; page < 50; page++) {
    const j = await signedRequest(ctx, `${host}/file/list`, {
      imageThumbnailStyleList: ["Small", "Large"],
      orderBy: "updated_at", orderDirection: "DESC",
      pageInfo: { pageCursor: cursor, pageSize: 100 },
      parentFileId: parent,
    });
    if (j?.code === "AUTH_EXPIRED") break;
    const items = j?.data?.items || [];
    for (const it of items) {
      out.push({
        name: String(it.name || it.catalogName || ""),
        isDir: String(it.type || "").toLowerCase() === "folder",
        id: String(it.fileId || it.catalogId || ""),
      });
    }
    cursor = String(j?.data?.nextPageCursor || "");
    if (!cursor) break;
    await new Promise((r) => setTimeout(r, OP_DELAY_MS));
  }
  return out;
}


/** 按 fileId 直接取直链（供 /115/url/video139 播放端点用） */
/**
 * 139 返回的直链有两种 CDN：
 *   - *.cmecloud.cn（EOS 对象存储）：支持 Range，能拖动进度
 *   - yun.mcloud.139.com：实测忽略 Range（返回 200 整文件），拖动会从头重下
 * 两者都可能出现，这里优先挑支持断点的节点；只有坏节点时才重试一次换节点。
 */
/**
 * 139 生成的直链里带 response-content-disposition=attachment，
 * 客户端（ExoPlayer/mpv 的部分封装）会把它当「下载」而不是「流」，
 * 表现为点播放毫无反应或直接触发下载。
 * 改成 inline（实测签名不含该参数，改写后仍返回 206）。
 */
function inlineDisposition(u: string): string {
  // 改写会破坏签名（实测 403），保持原样
  return u;
}

function pick139Url(d: { cdnUrl?: string; url?: string } | undefined | null): string {
  const list = [String(d?.cdnUrl || ""), String(d?.url || "")].filter(Boolean).map(inlineDisposition);
  if (!list.length) return "";
  const good = list.find((u) => /cmecloud|eos\./i.test(u));
  return good || list[0];
}

function isRangeUnfriendly139(url: string): boolean {
  return /yun\.mcloud\.139\.com/i.test(url);
}

export async function directById(env: Env, fileId: string, ua = ""): Promise<string | null> {
  const ctx = await makeCtx(env);
  if (!ctx) return null;
  const host = await personalHost(ctx);
  if (!host) return null;
  const relay = String((env as unknown as Record<string, unknown>).EDGEONE_RELAY || "");
  const j = await signedRequest(ctx, `${host}/file/getDownloadUrl`, { fileId }, { relay });
  if (j?.code === "AUTH_EXPIRED") { await refreshAuth(env); return null; }
  return inlineDisposition(String(j?.data?.cdnUrl || j?.data?.url || "")) || null;
}
