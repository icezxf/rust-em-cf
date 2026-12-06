/**
 * 「媒体库根目录」配置 + 目录浏览。
 *
 * 两种来源：
 *   repo     —— 仓库根目录下的某个目录（默认 `strm`，对应 scripts/lib/paths.mjs 的 STRM_DIR）
 *   onedrive —— OneDrive 上的某个目录（对应 upload-onedrive.mjs 的 DEST）
 *
 * D1 settings：
 *   library_root      { target: 'repo'|'onedrive', repoDir: 'strm', odPath: 'cf-strm' }
 *   onedrive_account  { tenant, clientId, clientSecret, user }（永不回显，只回 configured）
 *
 * OneDrive 走 Graph 应用权限（client_credentials），token 在内存里缓存到过期。
 */
import type { Env } from './types';
import { json } from './util';
import { requireAdmin } from './web';

export interface RootConfig {
  target: 'repo' | 'onedrive';
  repoDir: string;
  odPath: string;
}

export const DEFAULT_ROOT: RootConfig = { target: 'repo', repoDir: 'strm', odPath: '' };

const trim = (s: unknown) => String(s ?? '').replace(/^\/+|\/+$/g, '');

async function readSetting(env: Env, key: string): Promise<string> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?1').bind(key).first<{ value: string }>();
  return row?.value || '';
}

async function writeSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2')
    .bind(key, value).run();
}

export async function getRoot(env: Env): Promise<RootConfig> {
  try {
    const raw = await readSetting(env, 'library_root');
    const cfg = raw ? (JSON.parse(raw) as Partial<RootConfig>) : {};
    return {
      target: cfg.target === 'onedrive' ? 'onedrive' : 'repo',
      repoDir: trim(cfg.repoDir) || DEFAULT_ROOT.repoDir,
      odPath: trim(cfg.odPath),
    };
  } catch { return { ...DEFAULT_ROOT }; }
}

export async function setRoot(env: Env, patch: Partial<RootConfig>): Promise<RootConfig> {
  const cur = await getRoot(env);
  const next: RootConfig = {
    target: patch.target === 'onedrive' ? 'onedrive' : patch.target === 'repo' ? 'repo' : cur.target,
    repoDir: patch.repoDir !== undefined ? (trim(patch.repoDir) || DEFAULT_ROOT.repoDir) : cur.repoDir,
    odPath: patch.odPath !== undefined ? trim(patch.odPath) : cur.odPath,
  };
  await writeSetting(env, 'library_root', JSON.stringify(next));
  return next;
}

/* ---------------- OneDrive（Graph 应用权限） ---------------- */

export interface OdCreds { tenant: string; clientId: string; clientSecret: string; user: string }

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
    // 密钥留空表示不修改
    clientSecret: String(patch.clientSecret || cur.clientSecret).trim(),
    user: String(patch.user || cur.user).trim(),
  };
  if (!next.tenant || !next.clientId || !next.clientSecret || !next.user) return false;
  await writeSetting(env, 'onedrive_account', JSON.stringify(next));
  tokenCache.clear();
  return true;
}

const tokenCache = new Map<string, { token: string; exp: number }>();

async function graphToken(env: Env): Promise<{ token?: string; error?: string }> {
  const creds = await getOdCreds(env);
  if (!creds) return { error: 'OneDrive 未配置凭据（设置 → 同步 → OneDrive）' };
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

const graphUrl = (user: string, subPath: string, tail: string) => {
  const p = trim(subPath);
  const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/drive`;
  return p ? `${base}/root:/${p.split('/').map(encodeURIComponent).join('/')}:${tail}` : `${base}/root${tail}`;
};

/** 列目录（只返回文件夹），供前端「一层层点」 */
export async function browseOneDrive(env: Env, path: string): Promise<Response> {
  const creds = await getOdCreds(env);
  if (!creds) return json({ error: 'OneDrive 未配置凭据' }, 400);
  const { token, error } = await graphToken(env);
  if (!token) return json({ error }, 502);
  const sub = trim(path);
  try {
    const r = await fetch(`${graphUrl(creds.user, sub, '/children')}?$select=name,folder,id&$top=200`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20000),
    });
    if (r.status === 404) return json({ path: sub, entries: [], note: '目录不存在（可以先在上面新建）' });
    if (!r.ok) return json({ error: `Graph HTTP ${r.status}` }, 502);
    const j = (await r.json()) as { value?: { name: string; folder?: unknown }[] };
    const entries = (j.value || [])
      .filter((e) => e.folder && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: sub ? `${sub}/${e.name}` : e.name }));
    return json({ path: sub, entries });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/** 测试连接：能取 token 且能列出该账号网盘根 */
export async function testOneDrive(env: Env): Promise<Response> {
  const creds = await getOdCreds(env);
  if (!creds) return json({ ok: false, error: 'OneDrive 未配置凭据' });
  const { token, error } = await graphToken(env);
  if (!token) return json({ ok: false, error });
  try {
    const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(creds.user)}/drive?$select=driveType,quota`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return json({ ok: false, error: `Graph HTTP ${r.status}` });
    const j = (await r.json()) as { driveType?: string; quota?: { total?: number; remaining?: number } };
    return json({
      ok: true,
      driveType: j.driveType || '',
      totalGb: j.quota?.total ? Math.round(j.quota.total / 1024 ** 3) : 0,
      freeGb: j.quota?.remaining ? Math.round(j.quota.remaining / 1024 ** 3) : 0,
    });
  } catch (e) {
    return json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/** 仓库目录浏览（按配置的 repoDir，而不是写死 strm） */
export async function browseRepo(env: Env, path: string): Promise<Response> {
  const cfg = await getRoot(env);
  // path 是**仓库内完整相对路径**（如 `strm/电影`）；为空就从配置的根开始
  const repoPath = trim(path) || cfg.repoDir;
  const sub = repoPath;
  const repo = env.MEDIA_REPO || 'icezxf/rust-em-cf';
  const branch = env.MEDIA_BRANCH || 'main';
  const token = env.GH_TOKEN;
  if (!token) return json({ error: 'GH_TOKEN 未配置，无法读取仓库目录' }, 400);
  try {
    const r = await fetch(
      `https://api.github.com/repos/${repo}/contents/${repoPath.split('/').map(encodeURIComponent).join('/')}?ref=${branch}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'rust-em-cf' }, signal: AbortSignal.timeout(20000) },
    );
    if (r.status === 404) return json({ path: sub, entries: [], note: '这个目录在仓库里还没有内容' });
    if (!r.ok) return json({ error: `GitHub API HTTP ${r.status}` }, 502);
    const list = (await r.json()) as { name: string; type: string }[];
    const entries = list
      .filter((e) => e.type === 'dir' && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: sub ? `${sub}/${e.name}` : e.name }));
    return json({ path: sub, entries });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/* ---------------- 路由处理 ---------------- */

/** GET /api/library-root */
export async function libraryRootGet(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  const cfg = await getRoot(env);
  const creds = await getOdCreds(env);
  return json({ ...cfg, onedriveConfigured: Boolean(creds), onedriveUser: creds ? creds.user : '' });
}

/** POST /api/library-root  { target, repoDir, odPath } */
export async function libraryRootSave(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  const body = (await request.json().catch(() => ({}))) as Partial<RootConfig>;
  const cfg = await setRoot(env, body);
  return json({ status: 'ok', ...cfg });
}

/** GET /api/library-root/browse?target=repo|onedrive&path=... */
export async function libraryRootBrowse(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  const url = new URL(request.url);
  const target = url.searchParams.get('target') === 'onedrive' ? 'onedrive' : 'repo';
  const path = url.searchParams.get('path') || '';
  return target === 'onedrive' ? browseOneDrive(env, path) : browseRepo(env, path);
}

/** POST /api/onedrive/credentials { tenant, clientId, clientSecret, user } */
export async function onedriveCredentials(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  const body = (await request.json().catch(() => ({}))) as Partial<OdCreds>;
  const ok = await saveOdCreds(env, body);
  if (!ok) return json({ error: '四项都要填（密钥留空表示不改）' }, 400);
  return json({ status: 'ok' });
}

/** POST /api/onedrive/test */
export async function onedriveTest(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  return testOneDrive(env);
}
