/**
 * 通用 OpenList / AList 驱动。
 * 允许配置多个实例（地址 + 用户名 + 密码），按实例解析 /d/ 路径为直链。
 * 解析逻辑与现有 resolveOpenlistDirect 一致，但实例可配置。
 */
import type { Env } from "./types";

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
    const all = await listAccounts(env);
    const idx = all.findIndex((a) => a.id === acc.id);
    if (idx >= 0) { all[idx] = acc; await saveAccounts(env, all); }
    return acc.token;
  } catch { return null; }
}

/** 解析 /d/ 路径为真实 CDN 直链 */
export async function resolveOpenList(env: Env, strmUrl: string, ua = ""): Promise<string | null> {
  const u = new URL(strmUrl);
  const accounts = await listAccounts(env);
  if (!accounts.length) return null;
  const realPath = decodeURIComponent(u.pathname.replace(/^\/d/, ""));
  if (!realPath) return null;

  for (const acc of accounts) {
    // 只处理 URL 主机名与该实例匹配的（或唯一实例时兜底）
    const hostMatch = u.host === new URL(acc.address).host;
    if (!hostMatch && accounts.length > 1) continue;
    const token = await tokenFor(env, acc);
    if (!token) continue;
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
          raw = p.data?.raw_url || "";
          if (raw.startsWith("/")) raw = `${base}${raw}`;
        }
      } catch { /* 重试 */ }
    }
    if (!raw) continue;
    // 跟一跳到最终 CDN 签名直链
    try {
      const hop = await fetch(raw, { redirect: "manual", signal: AbortSignal.timeout(20000), headers: { "User-Agent": ua || PLAY_UA } });
      const loc = hop.headers.get("Location");
      if (loc) return new URL(loc, raw).toString();
    } catch { /* 用 raw_url */ }
    return raw;
  }
  return null;
}


/** 列出目录下的子项（供同步目录选择器用，与 115 的 listDir 模式一致） */
export async function listDir(env: Env, accountId: number, path: string): Promise<{ name: string; isDir: boolean }[]> {
  const all = await listAccounts(env);
  const acc = all.find((a) => a.id === accountId) || all[0];
  if (!acc) return [];
  const token = await tokenFor(env, acc);
  if (!token) return [];
  const base = acc.address.replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/api/fs/list`, {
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

/** 取第一个实例（诊断/下拉选项用） */
export async function firstAccount(env: Env): Promise<OpenListAccount | null> {
  const all = await listAccounts(env);
  return all[0] || null;
}
