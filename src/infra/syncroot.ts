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
import { memoizeEdgeIf } from './memo';
import { json } from './util';
import { requireAdmin } from '../api/web';
import { getOdCreds, graphList, graphDriveInfo, graphMkdir } from './graph';

export interface RootConfig {
  backend: string;   // repo | onedrive | gdrive | dropbox | openlist …（脚本侧见 scripts/lib/tree.mjs BACKENDS）
  root: string;      // 该后端内的根目录
  // 兼容字段（旧配置）
  target?: 'repo' | 'onedrive';
  repoDir?: string;
  odPath?: string;
}

export const DEFAULT_ROOT: RootConfig = { backend: 'repo', root: 'strm' };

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
    // 新结构优先；旧结构（target/repoDir/odPath）自动归一
    const backend = cfg.backend
      || (cfg.target === 'onedrive' ? 'onedrive' : 'repo');
    const root = trim(cfg.root) || (backend === 'repo' ? (trim(cfg.repoDir) || 'strm') : trim(cfg.odPath));
    return { backend, root };
  } catch { return { ...DEFAULT_ROOT }; }
}

export async function setRoot(env: Env, patch: Partial<RootConfig>): Promise<RootConfig> {
  const cur = await getRoot(env);
  const next: RootConfig = {
    backend: String(patch.backend || cur.backend || 'repo').toLowerCase(),
    root: patch.root !== undefined ? trim(patch.root) : cur.root,
  };
  await writeSetting(env, 'library_root', JSON.stringify(next));
  return next;
}

/** 仓库目录浏览（path 是仓库内完整相对路径，如 `strm/电影`；为空从配置的根开始） */
async function browseRepo(env: Env, path: string): Promise<Response> {
  const cfg = await getRoot(env);
  const repoPath = trim(path) || (cfg.backend === 'repo' ? cfg.root : DEFAULT_ROOT.root);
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
  // 管理员要求明文可见：凭据只在本接口返回（requireAdmin 已挡在前面），面板据此回填输入框
  return json({
    ...cfg,
    onedriveConfigured: Boolean(creds),
    onedriveUser: creds ? creds.user : '',
    onedriveTenant: creds ? creds.tenant : '',
    onedriveClientId: creds ? creds.clientId : '',
    onedriveClientSecret: creds ? creds.clientSecret : '',
  });
}

/**
 * POST /api/library-root  { backend, root }
 * 仓库目录（repo）已下线：仍能读旧配置（getRoot 兼容），但不再允许保存成 repo。
 */
export async function libraryRootSave(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  const body = (await request.json().catch(() => ({}))) as Partial<RootConfig>;
  const cur = await getRoot(env);
  const wanted = String(body.backend || cur.backend || '').toLowerCase();
  const ALLOWED = ['onedrive', '139', 'openlist'];
  if (wanted === 'repo') {
    return json({ error: '仓库目录不再是媒体库根选项（旧配置仍可读取），请选 OneDrive / 139 / OpenList' }, 400);
  }
  if (!ALLOWED.includes(wanted)) {
    return json({ error: `不支持的媒体库根：${wanted || '(空)'}（支持 ${ALLOWED.join(' / ')}）` }, 400);
  }
  const cfg = await setRoot(env, { ...body, backend: wanted });
  return json({ status: 'ok', ...cfg });
}

/**
 * 139 目录浏览（盘内相对路径，与 scripts/lib/tree-139.mjs 的 rel 口径一致）。
 * 139 QPS=1，列一次目录要等 1 秒左右，比仓库/OneDrive 慢。
 */
async function browse139(env: Env, path: string): Promise<Response> {
  const p = trim(path);
  try {
    const { listDir, getAuth } = await import('../drives/drive139');
    // 授权过期时 139 会返回 401，listDir 静默变成空列表（看起来像"空目录"），这里先明确报错
    const auth = await getAuth(env);
    if (auth?.expires && auth.expires <= Date.now()) {
      return json({ error: '139 授权已过期，请到「网盘驱动」里刷新授权或重新扫码' }, 400);
    }
    const items = await listDir(env, p ? `/${p}` : '/');
    return json({
      driver: '139',
      path: p,
      entries: items.filter((e) => e.isDir).map((e) => ({ name: e.name, path: p ? `${p}/${e.name}` : e.name })),
    });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/** OpenList 目录浏览（路径语义；OpenList 侧有缓存，列目录比 139 快） */
async function browseOpenList(env: Env, path: string): Promise<Response> {
  const p = trim(path);
  try {
    const { listAccounts, listDir } = await import('../drives/driveopenlist');
    const accounts = await listAccounts(env);
    if (!accounts.length) return json({ error: 'OpenList 还没配实例（设置 → 同步 → OpenList 账号）' }, 400);
    const acc = accounts[0];
    const items = await listDir(env, acc.id, p ? `/${p}` : '/');
    return json({
      driver: 'openlist',
      account: acc.name,
      path: p,
      entries: items.filter((e) => e.isDir).map((e) => ({ name: e.name, path: p ? `${p}/${e.name}` : e.name })),
    });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/**
 * GET /api/library-root/browse?driver=repo|onedrive|139|openlist&path=...
 * driver 省略时：旧的 target 参数 → 全局配置的 backend → repo。
 * 115 只能当同步源（没有对应的媒体树后端），这里明确拒绝（不要静默回落到仓库）。
 */
export async function libraryRootBrowse(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  const url = new URL(request.url);
  const cfg = await getRoot(env);
  const raw = (url.searchParams.get('driver') || url.searchParams.get('target') || cfg.backend || 'repo').toLowerCase();
  const driver = raw === 'alist' ? 'openlist' : raw === 'mcloud' ? '139' : raw;
  const path = url.searchParams.get('path') || '';
  if (driver === 'repo') return browseRepo(env, path);
  if (driver === '139') return browse139(env, path);
  if (driver === 'openlist') return browseOpenList(env, path);
  if (driver === 'onedrive') {
    try {
      // abs=1：path 是驱动内完整路径（空=盘根）；否则 path 相对全局根，返回也相对全局根
      const abs = url.searchParams.get('abs') === '1';
      const rel = trim(path);
      const base = abs ? rel : [cfg.root, rel].filter(Boolean).join('/');
      // OneDrive 目录列表缓存 60s（跨 isolate + 进程内）；空结果不缓存
      const entries = await memoizeEdgeIf(
        `lib:od:${abs ? '1' : '0'}:${base}`,
        60 * 1000,
        () => graphList(env, '', base),
        (v) => v.length > 0,
      );
      // 继承全局根时必须把根前缀去掉：libraries.local_dir / paths 都是「相对媒体库根」
      const strip = (r: string) => (!abs && cfg.root && r.startsWith(`${cfg.root}/`) ? r.slice(cfg.root.length + 1) : r);
      return json({
        driver,
        path: abs ? rel : rel,
        root: abs ? '' : cfg.root,
        entries: entries.map((e) => ({ name: e.name, path: strip(e.rel) })),
      });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 502);
    }
  }
  return json({
    error: `${driver} 还不能当媒体库根：媒体树实现了 仓库 / OneDrive / 139 / OpenList（115 只能当同步源）`,
  }, 400);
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

/** POST /api/library-root/mkdir { driver|target, path, name } */
export async function libraryRootMkdir(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  const b = (await request.json().catch(() => ({}))) as { driver?: string; target?: string; path?: string; name?: string };
  const driver = String(b.driver || b.target || 'repo').toLowerCase();
  const name = String(b.name || '').trim();
  if (!name || /[\\/:*?"<>|]/.test(name) || name.startsWith('.')) return json({ error: '目录名不合法' }, 400);
  if (driver === '139' || driver === 'mcloud') {
    return json({ error: '139 还没接建目录接口，先在 139 客户端建好再回来选' }, 400);
  }
  if (driver === 'openlist' || driver === 'alist') {
    const { listAccounts, mkdir } = await import('../drives/driveopenlist');
    const accounts = await listAccounts(env);
    if (!accounts.length) return json({ error: 'OpenList 还没配实例' }, 400);
    const full = [trim(b.path), name].filter(Boolean).join('/');
    const ok = await mkdir(env, accounts[0].id, full);
    return ok ? json({ status: 'ok', path: full }) : json({ error: 'OpenList 建目录失败' }, 400);
  }
  if (driver === 'onedrive') {
    const cfg = await getRoot(env);
    const r = await graphMkdir(env, '', trim(b.path) || cfg.root, name);
    return r.ok ? json({ status: 'ok', path: [trim(b.path) || cfg.root, name].filter(Boolean).join('/') }) : json({ error: r.error }, 400);
  }
  if (driver !== 'repo') return json({ error: `${driver} 还不能当媒体库根` }, 400);
  // 仓库：建 .gitkeep 占位（否则空目录不会进 git）
  const repo = env.MEDIA_REPO || 'icezxf/rust-em-cf';
  const token = env.GH_TOKEN;
  if (!token) return json({ error: 'GH_TOKEN 未配置' }, 400);
  const base = trim(b.path) || (await getRoot(env)).root;
  const path = `${base}/${name}/.gitkeep`;
  const r = await fetch(`https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'rust-em-cf' },
    body: JSON.stringify({ message: `chore(strm): 新建目录 ${base}/${name}`, content: btoa('') }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) return json({ error: `GitHub API HTTP ${r.status}` }, 502);
  return json({ status: 'ok', path: `${base}/${name}` });
}
