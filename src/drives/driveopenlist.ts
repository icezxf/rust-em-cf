/**
 * OpenList 驱动（AList 分支，接口兼容）。
 * 允许配置多个实例（地址 + 用户名 + 密码），按实例解析 /d/ 路径为直链。
 * 解析逻辑与现有 resolveOpenlistDirect 一致，但实例可配置。
 */
import type { Env } from "../infra/types";
import { memoizeEdgeIf } from "../infra/memo";

const PLAY_UA = "Mozilla/5.0 (compatible; rust-em-cf/1.0)";

export type OpenListAccount = {
  id: number;
  name: string;
  address: string;
  username: string;
  password: string;
  token: string;
  tokenAt: number;
};

/* ------------------------------------------------------------------ *
 * SSRF 防护
 *
 * 这是个「拿 URL 去服务端 fetch」的模块，必须假设 URL 可能来自请求方：
 *  - 只允许 http/https；
 *  - 目标是内网/回环/链路本地/保留地址时直接拒绝；
 *  - 首跳主机必须是已配置的实例（不再有「只有一个实例就谁都放行」的兜底）。
 * 网盘 CDN 的域名和实例不同，所以对 raw_url / 跳转只做「公网 + http(s)」校验，
 * 不做主机白名单，否则正常播放会被拦掉。
 * ------------------------------------------------------------------ */

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home")) return true;

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 10 || a === 127) return true;          // 本机/私有
    if (a === 169 && b === 254) return true;                     // 链路本地（云元数据）
    if (a === 172 && b >= 16 && b <= 31) return true;            // 172.16/12
    if (a === 192 && b === 168) return true;                     // 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return true;           // CGNAT
    if (a >= 224) return true;                                   // 组播/保留
    return false;
  }

  // IPv6：::1 / fc00::/7（ULA）/ fe80::/10（链路本地）
  if (host === "::1" || host === "::") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  return false;
}

/** 解析并校验一个可安全 fetch 的 URL；不合格返回 null */
function safeHttpUrl(raw: string): URL | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (isPrivateHostname(u.hostname)) return null;
  return u;
}

function sameHost(a: string, b: string): boolean {
  return a.toLowerCase().replace(/:\d+$/, "") === b.toLowerCase().replace(/:\d+$/, "");
}

/** 读取所有 OpenList 实例（settings 里的 JSON） */
export async function listAccounts(env: Env): Promise<OpenListAccount[]> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'openlist_accounts'").first<{ value: string }>();
  if (!row?.value) return [];
  try {
    const arr = JSON.parse(row.value);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

export async function saveAccounts(env: Env, accounts: OpenListAccount[]): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('openlist_accounts', ?1) ON CONFLICT(key) DO UPDATE SET value=?1",
  ).bind(JSON.stringify(accounts)).run();
}

/** 登录换 token（7 天有效，过期重登） */
async function tokenFor(env: Env, acc: OpenListAccount): Promise<string | null> {
  if (acc.token && Date.now() - acc.tokenAt < 6 * 86400 * 1000) return acc.token;
  try {
    const r = await fetch(`${acc.address.replace(/\/+$/, "")}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": PLAY_UA },
      body: JSON.stringify({ username: acc.username, password: acc.password }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json() as { code: number; data?: { token: string } };
    if (j.code !== 200 || !j.data?.token) return null;
    acc.token = j.data.token;
    acc.tokenAt = Date.now();
    // 只把 token 字段合并回去，避免整份数组覆盖别人刚写入的改动
    const all = await listAccounts(env);
    const idx = all.findIndex((a) => a.id === acc.id);
    if (idx >= 0) {
      all[idx] = { ...all[idx], token: acc.token, tokenAt: acc.tokenAt };
      await saveAccounts(env, all);
    }
    return acc.token;
  } catch { return null; }
}

/** 解析 /d/ 路径为真实 CDN 直链 */
export async function resolveOpenList(env: Env, strmUrl: string, ua = ""): Promise<string | null> {
  const u = safeHttpUrl(strmUrl);
  if (!u) return null;
  const accounts = await listAccounts(env);
  if (!accounts.length) return null;
  const realPath = decodeURIComponent(u.pathname.replace(/^\/d/, ""));
  if (!realPath) return null;

  // 首跳必须命中某个已配置实例；以前「只有一个实例」时会无视 host 直接放行，
  // 等于把服务端 fetch 变成了任意 URL 代理。
  const acc = accounts.find((a) => {
    try {
      return sameHost(u.host, new URL(a.address).host);
    } catch {
      return false;
    }
  });
  if (!acc) return null;

  const token = await tokenFor(env, acc);
  if (!token) return null;
  const base = acc.address.replace(/\/+$/, "");

  let raw = "";
  for (let attempt = 0; attempt < 2 && !raw; attempt++) {
    try {
      const res = await fetch(`${base}/api/fs/get`, {
        method: "POST",
        headers: { Authorization: token, "Content-Type": "application/json", "User-Agent": PLAY_UA },
        body: JSON.stringify({ path: realPath, password: "" }),
        signal: AbortSignal.timeout(25000),
      });
      const p = await res.json() as { code: number; data?: { raw_url?: string } };
      if (p.code === 200) {
        const candidate = p.data?.raw_url || "";
        if (!candidate) continue;
        // raw_url 可能是实例的相对路径，也可能是外部 CDN 绝对地址 —— 两种都要过校验
        const resolved = candidate.startsWith("/") ? safeHttpUrl(`${base}${candidate}`) : safeHttpUrl(candidate);
        if (resolved) raw = resolved.toString();
      }
    } catch { /* 重试 */ }
  }
  if (!raw) return null;

  // 跟一跳到最终 CDN 签名直链（只跟一跳，且落地 URL 必须仍然合法）
  try {
    const hop = await fetch(raw, { redirect: "manual", signal: AbortSignal.timeout(20000), headers: { "User-Agent": ua || PLAY_UA } });
    const loc = hop.headers.get("Location");
    if (loc) {
      const next = safeHttpUrl(new URL(loc, raw).toString());
      if (next) return next.toString();
      return null; // 跳到了内网/非法协议，宁可不播
    }
  } catch { /* 用 raw_url */ }
  return raw;
}


/** 列出目录下的子项（供同步目录选择器用，与 115 的 listDir 模式一致） */
export async function listDir(env: Env, accountId: number, path: string): Promise<{ name: string; isDir: boolean }[]> {
  // 目录列表缓存 60s（跨 isolate + 进程内）；空结果（OpenList 偶发超时/报错）不缓存，下次仍会重试。
  try {
    return await memoizeEdgeIf(
      `ol:ls:${accountId}:${path}`,
      60 * 1000,
      () => listDirRaw(env, accountId, path),
      (v) => v.length > 0,
    );
  } catch { return []; }
}

async function listDirRaw(env: Env, accountId: number, path: string): Promise<{ name: string; isDir: boolean }[]> {
  const all = await listAccounts(env);
  const acc = all.find((a) => a.id === accountId) || all[0];
  if (!acc) return [];
  const base = safeHttpUrl(acc.address);
  if (!base) return [];
  const token = await tokenFor(env, acc);
  if (!token) return [];
  try {
    const res = await fetch(`${base.toString().replace(/\/+$/, "")}/api/fs/list`, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json", "User-Agent": PLAY_UA },
      body: JSON.stringify({ path: path || "/", password: "", page: 1, per_page: 500, refresh: false }),
      signal: AbortSignal.timeout(25000),
    });
    const j = await res.json() as { code: number; data?: { content?: { name: string; is_dir: boolean }[] } };
    if (j.code !== 200) return [];
    return (j.data?.content || []).map((e) => ({ name: e.name, isDir: !!e.is_dir }));
  } catch { return []; }
}

/** 取某个文件的字节（媒体库根 = OpenList 时给 /api/media 兜底用） */
export async function fileBytes(env: Env, path: string, accountName = ""): Promise<{ body: ArrayBuffer; type: string } | null> {
  const accounts = await listAccounts(env);
  // 多实例时必须按库绑定的账号取：之前固定 accounts[0]，
  // 绑到第二个实例的库封面/strm 会去第一个实例找 → 404 或串文件
  const acc = (accountName
    ? accounts.find((a) => String(a.name) === String(accountName))
    : undefined) || accounts[0];
  if (!acc) return null;
  const base = safeHttpUrl(acc.address);
  if (!base) return null;
  const token = await tokenFor(env, acc);
  if (!token) return null;
  const clean = String(path || "").replace(/^\/+|\/+$/g, "");
  if (!clean) return null;
  const root = base.toString().replace(/\/+$/, "");
  try {
    const r = await fetch(`${root}/api/fs/get`, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json", "User-Agent": PLAY_UA },
      body: JSON.stringify({ path: `/${clean}`, password: "" }),
      signal: AbortSignal.timeout(25000),
    });
    const j = await r.json() as { code: number; data?: { raw_url?: string } };
    if (j.code !== 200) return null;
    const candidate = j.data?.raw_url || "";
    const target = candidate.startsWith("/") ? safeHttpUrl(`${root}${candidate}`) : safeHttpUrl(candidate);
    if (!target) return null;
    const res = await fetch(target.toString(), {
      headers: { Authorization: token, "User-Agent": PLAY_UA },
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) return null;
    return { body: await res.arrayBuffer(), type: res.headers.get("content-type") || "image/jpeg" };
  } catch { return null; }
}

/** 建目录（面板目录选择器用） */
export async function mkdir(env: Env, accountId: number, path: string): Promise<boolean> {
  const all = await listAccounts(env);
  const acc = all.find((a) => a.id === accountId) || all[0];
  if (!acc) return false;
  const base = safeHttpUrl(acc.address);
  if (!base) return false;
  const token = await tokenFor(env, acc);
  if (!token) return false;
  const clean = String(path || "").replace(/^\/+|\/+$/g, "");
  if (!clean) return false;
  try {
    const res = await fetch(`${base.toString().replace(/\/+$/, "")}/api/fs/mkdir`, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json", "User-Agent": PLAY_UA },
      body: JSON.stringify({ path: `/${clean}` }),
      signal: AbortSignal.timeout(25000),
    });
    const j = await res.json() as { code: number };
    return j.code === 200;
  } catch { return false; }
}

/** 取第一个实例（诊断/下拉选项用） */
export async function firstAccount(env: Env): Promise<OpenListAccount | null> {
  const all = await listAccounts(env);
  return all[0] || null;
}

/**
 * 按 strm_content 里的 OpenList /d/ 直链删除网盘文件或整个文件夹（联动删除用）。
 * @param strmUrl 形如 https://<实例host>/d<URL编码的真实路径>
 * @param isDir   true=删整个文件夹；false=删该文件（可带同名 sidecar names）
 * @param extraNames 单文件删时，同目录要一起删的侧车文件名（nfo/图/字幕等）
 */
export async function removeByUrl(
  env: Env, strmUrl: string, isDir = false, extraNames: string[] = [],
): Promise<{ ok: boolean; error?: string }> {
  const u = safeHttpUrl(strmUrl);
  if (!u) return { ok: false, error: "无效 URL" };
  const realPath = decodeURIComponent(u.pathname.replace(/^\/d\/?/, ""));
  if (!realPath || realPath === "/") return { ok: false, error: "空路径（拒绝删根）" };

  // host 命中已配置实例则用该实例；否则（本项目 /d/ 播放链接，host 是本站域名）
  // fallback 到第一个实例（当前部署只有一个 openlist 账号）。
  const accounts = await listAccounts(env);
  const acc = accounts.find((a) => {
    try { return sameHost(u.host, new URL(a.address).host); } catch { return false; }
  }) || accounts[0];
  if (!acc) return { ok: false, error: "无 OpenList 实例" };
  const token = await tokenFor(env, acc);
  if (!token) return { ok: false, error: "OpenList 未授权" };
  const base = safeHttpUrl(acc.address);
  if (!base) return { ok: false, error: "实例地址无效" };
  const root = base.toString().replace(/\/+$/, "");

  const parts = realPath.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const name = parts.pop() || "";
  const dir = "/" + parts.join("/");
  if (!name) return { ok: false, error: "无法解析文件名" };

  try {
    // 目录：AList /api/fs/remove 的 dir+names 传「父目录 + 目录名」即递归删整棵。
    // 文件：names 传文件名 + 调用方补的同名侧车。
    const names = isDir ? [name] : [...new Set([name, ...extraNames])].filter(Boolean);
    const res = await fetch(`${root}/api/fs/remove`, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json", "User-Agent": PLAY_UA },
      body: JSON.stringify({ dir, names }),
      signal: AbortSignal.timeout(25000),
    });
    const j = await res.json() as { code: number; message?: string };
    if (j.code !== 200) return { ok: false, error: `${j.code} ${j.message || ""}`.trim() };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e).slice(0, 160) };
  }
}
