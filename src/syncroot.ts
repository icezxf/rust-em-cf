/**
 * 「媒体库根目录」配置 + 目录浏览（面板 → 设置 → 同步）。
 *
 * 两种来源：
 *   repo     —— 仓库里的某个目录（默认 `strm`，与 scripts/lib/paths.mjs 的 STRM_DIR 对应）
 *   onedrive —— OneDrive 上的某个目录（与 scripts/lib/tree.mjs 的 onedrive 后端对应）
 *
 * D1 settings：
 *   library_root      { target: 'repo'|'onedrive', repoDir: 'strm', odPath: 'cf-strm' }
 *   onedrive_account  { tenant, clientId, clientSecret, user }（由 src/graph.ts 管理，永不回显）
 */
import type { Env } from './types';
import { json } from './util';
import { requireAdmin } from './web';
import { getOdCreds, graphList, graphDriveInfo } from './graph';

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

/** 仓库目录浏览（path 是仓库内完整相对路径，如 `strm/电影`；为空从配置的根开始） */
async function browseRepo(env: Env, path: string): Promise<Response> {
  const cfg = await getRoot(env);
  const repoPath = trim(path) || cfg.repoDir;
  const repo = env.MEDIA_REPO || 'icezxf/rust-em-cf';
  const branch = env.MEDIA_BRANCH || 'main';
  const token = env.GH_TOKEN;
  if (!token) return json({ error: 'GH_TOKEN 未配置，无法读取仓库目录' }, 400);
  try {
    const r = await fetch(
      `https://api.github.com/repos/${repo}/contents/${repoPath.split('/').map(encodeURIComponent).join('/')}?ref=${branch}`,
      {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'rust-em-cf' },
        signal: AbortSignal.timeout(20000),
      },
    );
    if (r.status === 404) return json({ path: repoPath, entries: [], note: '这个目录在仓库里还没有内容' });
    if (!r.ok) return json({ error: `GitHub API HTTP ${r.status}` }, 502);
    const list = (await r.json()) as { name: string; type: string }[];
    const entries = list
      .filter((e) => e.type === 'dir' && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: `${repoPath}/${e.name}` }));
    return json({ path: repoPath, entries });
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
  if (target === 'repo') return browseRepo(env, path);
  try {
    const cfg = await getRoot(env);
    const entries = await graphList(env, '', trim(path) || cfg.odPath);
    return json({ path: trim(path) || cfg.odPath, entries: entries.map((e) => ({ name: e.name, path: e.rel })) });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/** POST /api/onedrive/credentials { tenant, clientId, clientSecret, user } */
export async function onedriveCredentials(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  const body = (await request.json().catch(() => ({}))) as Record<string, string>;
  const { saveOdCreds } = await import('./graph');
  const ok = await saveOdCreds(env, body as never);
  if (!ok) return json({ error: '四项都要填（密钥留空表示不改）' }, 400);
  return json({ status: 'ok' });
}

/** POST /api/onedrive/test */
export async function onedriveTest(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  return json(await graphDriveInfo(env));
}
