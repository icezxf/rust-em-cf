/**
 * OneDrive（Microsoft Graph，应用权限）最小封装：凭据、token、列目录、取文件字节。
 * 被 src/syncroot.ts（面板配置/浏览）和 src/emby/shared.ts（图片兜底）共用。
 *
 * 凭据存 D1 settings.onedrive_account，密钥只写不回显。
 */
import type { Env } from './types';

export interface OdCreds { tenant: string; clientId: string; clientSecret: string; user: string }

const trim = (s: unknown) => String(s ?? '').replace(/^\/+|\/+$/g, '');

async function readSetting(env: Env, key: string): Promise<string> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?1').bind(key).first<{ value: string }>();
  return row?.value || '';
}

async function writeSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2')
    .bind(key, value).run();
}

export async function getOdCreds(env: Env): Promise<OdCreds | null> {
  try {
    const raw = await readSetting(env, 'onedrive_account');
    if (!raw) return null;
    const c = JSON.parse(raw) as Partial<OdCreds>;
    if (!c.tenant || !c.clientId || !c.clientSecret || !c.user) return null;
    return { tenant: c.tenant, clientId: c.clientId, clientSecret: c.clientSecret, user: c.user };
  } catch { return null; }
}

export async function saveOdCreds(env: Env, patch: Partial<OdCreds>): Promise<boolean> {
  const cur = (await getOdCreds(env)) || { tenant: '', clientId: '', clientSecret: '', user: '' };
  const next: OdCreds = {
    tenant: String(patch.tenant || cur.tenant).trim(),
    clientId: String(patch.clientId || cur.clientId).trim(),
    clientSecret: String(patch.clientSecret || cur.clientSecret).trim(),  // 留空=不改
    user: String(patch.user || cur.user).trim(),
  };
  if (!next.tenant || !next.clientId || !next.clientSecret || !next.user) return false;
  await writeSetting(env, 'onedrive_account', JSON.stringify(next));
  tokenCache.clear();
  return true;
}

const tokenCache = new Map<string, { token: string; exp: number }>();

export async function graphToken(env: Env): Promise<{ token?: string; error?: string }> {
  const creds = await getOdCreds(env);
  if (!creds) return { error: 'OneDrive 未配置凭据' };
  const key = `${creds.tenant}|${creds.clientId}`;
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now() + 30_000) return { token: hit.token };
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });
  try {
    const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(creds.tenant)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15000),
    });
    const j = (await r.json()) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!r.ok || !j.access_token) return { error: `取 token 失败：${j.error_description || 'HTTP ' + r.status}` };
    tokenCache.set(key, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 });
    return { token: j.access_token };
  } catch (e) {
    return { error: `连不上 Microsoft 登录服务：${e instanceof Error ? e.message : String(e)}` };
  }
}

const driveBase = (user: string) => `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/drive`;
const itemUrl = (base: string, path: string) => `${base}/root:/${path.split('/').map(encodeURIComponent).join('/')}`;

/** 列目录（只返回文件夹） */
export async function graphList(env: Env, rootRel: string, rel = ''): Promise<{ name: string; rel: string; dir: boolean }[]> {
  const creds = await getOdCreds(env);
  if (!creds) throw new Error('OneDrive 未配置凭据');
  const { token, error } = await graphToken(env);
  if (!token) throw new Error(error || 'OneDrive token 失败');
  const base = driveBase(creds.user);
  const target = [trim(rootRel), trim(rel)].filter(Boolean).join('/');
  const url = target ? `${itemUrl(base, target)}:/children?$select=name,folder&$top=200` : `${base}/root/children?$select=name,folder&$top=200`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`OneDrive 列目录失败 HTTP ${r.status}`);
  const j = (await r.json()) as { value?: { name: string; folder?: unknown }[] };
  return (j.value || [])
    .filter((e) => e.folder && !e.name.startsWith('.'))
    .map((e) => ({ name: e.name, dir: true, rel: trim([trim(rel), e.name].filter(Boolean).join('/')) }));
}

/** 目录是否为空（含文件一起算）。用于删除后安全地上溯清理空目录：
 *  只有 `$top=1` 返回 0 项才判空，避免误删非空目录。404（目录不存在）视为空。 */
export async function graphIsEmpty(env: Env, rootRel: string, rel: string): Promise<boolean> {
  const creds = await getOdCreds(env);
  if (!creds) return false;
  const { token } = await graphToken(env);
  if (!token) return false;
  const base = driveBase(creds.user);
  const target = [trim(rootRel), trim(rel)].filter(Boolean).join('/');
  if (!target) return false;
  const url = target ? `${itemUrl(base, target)}:/children?$select=name&$top=1` : `${base}/root/children?$select=name&$top=1`;
  try {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
    if (r.status === 404) return true;   // 目录不存在 = 可认为已清掉
    if (!r.ok) return false;             // 列失败一律当作非空（保守，不删）
    const j = await r.json() as { value?: unknown[] };
    return (j.value || []).length === 0;
  } catch { return false; }
}

/** 列出目录下所有子项（含文件），用于删除时按 basename 前缀精确清理 sidecar。 */
export async function graphListAll(env: Env, rootRel: string, rel = ''): Promise<{ name: string; rel: string; dir: boolean }[]> {
  const creds = await getOdCreds(env);
  if (!creds) throw new Error('OneDrive 未配置凭据');
  const { token } = await graphToken(env);
  if (!token) throw new Error('OneDrive token 失败');
  const base = driveBase(creds.user);
  const target = [trim(rootRel), trim(rel)].filter(Boolean).join('/');
  const url = target ? `${itemUrl(base, target)}:/children?$select=name,folder&$top=1000` : `${base}/root/children?$select=name,folder&$top=1000`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`OneDrive 列目录失败 HTTP ${r.status}`);
  const j = (await r.json()) as { value?: { name: string; folder?: unknown }[] };
  return (j.value || [])
    .filter((e) => !String(e.name).startsWith('.'))
    .map((e) => ({ name: e.name, dir: Boolean(e.folder), rel: trim([trim(rel), e.name].filter(Boolean).join('/')) }));
}

/** 在 rootRel/<rel> 下建一个文件夹 */
export async function graphMkdir(env: Env, rootRel: string, rel: string, name: string): Promise<{ ok: boolean; error?: string }> {
  const creds = await getOdCreds(env);
  if (!creds) return { ok: false, error: 'OneDrive 未配置凭据' };
  const { token, error } = await graphToken(env);
  if (!token) return { ok: false, error: error || 'token 失败' };
  const base = driveBase(creds.user);
  const parent = [trim(rootRel), trim(rel)].filter(Boolean).join('/');
  const url = parent ? `${itemUrl(base, parent)}:/children` : `${base}/root/children`;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: String(name).trim(), folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      signal: AbortSignal.timeout(20000),
    });
    if (r.status === 409) return { ok: false, error: '同名目录已存在' };
    if (!r.ok) return { ok: false, error: `Graph HTTP ${r.status}` };
    return { ok: true };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

/** 读「媒体库根」配置：{ backend, root }（兼容旧 {target,odPath}） */
export async function getMediaBackend(env: Env): Promise<{ backend: string; root: string }> {
  try {
    const raw = await readSetting(env, 'library_root');
    const cfg = raw ? (JSON.parse(raw) as { backend?: string; root?: string; target?: string; odPath?: string; repoDir?: string }) : {};
    const backend = cfg.backend || (cfg.target === 'onedrive' ? 'onedrive' : 'repo');
    const root = trim(cfg.root) || (backend === 'repo' ? (trim(cfg.repoDir) || 'strm') : trim(cfg.odPath));
    return { backend, root };
  } catch { return { backend: 'repo', root: 'strm' }; }
}

/** 取文件字节（图片代理 / githubRaw 兜底） */
export async function graphBytes(env: Env, rootRel: string, rel: string, imageOpts?: Record<string, unknown>): Promise<Response | null> {
  const creds = await getOdCreds(env);
  if (!creds) return null;
  const { token } = await graphToken(env);
  if (!token) return null;
  const base = driveBase(creds.user);
  const target = [trim(rootRel), trim(rel)].filter(Boolean).join('/');
  if (!target) return null;
  try {
    const init: RequestInit = {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30000),
      cf: { cacheTtl: 86400, cacheEverything: true, ...(imageOpts || {}) } as Record<string, unknown>,
    };
    const r = await fetch(`${itemUrl(base, target)}:/content`, init);
    return r.ok ? r : null;
  } catch { return null; }
}

/** 删除 OneDrive 镜像里的一个文件或整个目录（Graph DELETE，进回收站可恢复）。
 *  target = rootRel + rel，与 graphBytes 同一套映射。返回是否成功。 */
export async function graphDelete(env: Env, rootRel: string, rel: string): Promise<{ ok: boolean; error?: string }> {
  const creds = await getOdCreds(env);
  if (!creds) return { ok: false, error: 'OneDrive 未配置凭据' };
  const { token, error } = await graphToken(env);
  if (!token) return { ok: false, error: error || 'token 失败' };
  const base = driveBase(creds.user);
  const target = [trim(rootRel), trim(rel)].filter(Boolean).join('/');
  if (!target) return { ok: false, error: '空路径，拒绝删除' };
  try {
    const r = await fetch(`${itemUrl(base, target)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30000),
    });
    // Graph DELETE 成功是 204 No Content；404 视为「已不存在」也成功（幂等）
    if (r.ok || r.status === 404) return { ok: true };
    return { ok: false, error: `Graph DELETE HTTP ${r.status}` };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

/** 测试连接 */
export async function graphDriveInfo(env: Env): Promise<{ ok: boolean; error?: string; driveType?: string; totalGb?: number; freeGb?: number }> {
  const creds = await getOdCreds(env);
  if (!creds) return { ok: false, error: 'OneDrive 未配置凭据' };
  const { token, error } = await graphToken(env);
  if (!token) return { ok: false, error };
  try {
    const r = await fetch(`${driveBase(creds.user)}?$select=driveType,quota`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return { ok: false, error: `Graph HTTP ${r.status}` };
    const j = (await r.json()) as { driveType?: string; quota?: { total?: number; remaining?: number } };
    return {
      ok: true,
      driveType: j.driveType || '',
      totalGb: j.quota?.total ? Math.round(j.quota.total / 1024 ** 3) : 0,
      freeGb: j.quota?.remaining ? Math.round(j.quota.remaining / 1024 ** 3) : 0,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
