/**
 * 媒体库目录树抽象：同一套读写接口，后端可以是仓库（fs）或 OneDrive（Graph）。
 *
 * 目的：让「媒体库根 = 仓库」和「媒体库根 = OneDrive」用同一份调用代码，
 * 换根只换 `openTree()` 的后端，刮削写 strm / 同步写元数据 / 扫描读文件都不用改逻辑。
 *
 * 约定：
 *   - 所有路径都是**媒体根内的相对路径**（不带前缀），例如 `openlist/CF-openlist/电影/寒战 (2012)/寒战 (2012).strm`
 *   - repo 后端：根目录取 `LAYOUT.strm`（可被 STRM_DIR 覆盖）
 *   - onedrive 后端：根目录取 `ONEDRIVE_DEST`（面板里配的路径），账号凭据取 ONEDRIVE_* 环境变量
 */
import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT } from './paths.mjs';

const norm = (rel) => String(rel || '').replace(/^\/+|\/+$/g, '').replace(/\\/g, '/');

/* ---------------- 仓库后端（fs） ---------------- */

function repoTree(rootAbs) {
  const at = (rel) => path.join(rootAbs, ...norm(rel).split('/').filter(Boolean));
  return {
    kind: 'repo',
    root: rootAbs,
    async list(rel) {
      const dir = at(rel);
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
      return ents
        .filter((e) => !e.name.startsWith('.'))
        .map((e) => ({ name: e.name, dir: e.isDirectory(), rel: norm(`${norm(rel)}/${e.name}`) }));
    },
    async read(rel) {
      try { return fs.readFileSync(at(rel)); } catch { return null; }
    },
    async write(rel, buf) {
      const file = at(rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, buf);
      return true;
    },
    async exists(rel) {
      try { return fs.existsSync(at(rel)); } catch { return false; }
    },
    async remove(rel) {
      // rmSync(recursive:false) 在 Linux 上删目录会 EISDIR —— 空目录要用 rmdirSync。
      // 这个 bug 让 selftest 每次都在媒体根留下空目录链（修 tree.selftest 后暴露出来）。
      try {
        const abs = at(rel);
        if (fs.statSync(abs).isDirectory()) fs.rmdirSync(abs);
        else fs.unlinkSync(abs);
        return true;
      } catch (e) { return e && e.code === 'ENOENT'; }
    },
    async mkdir(rel) {
      try { fs.mkdirSync(at(rel), { recursive: true }); return true; } catch { return false; }
    },
    async stat(rel) {
      try { const s = fs.statSync(at(rel)); return { size: s.size, mtimeMs: s.mtimeMs }; } catch { return null; }
    },
  };
}

/* ---------------- OneDrive 后端（Graph 应用权限） ---------------- */

const trim = (s) => String(s || '').replace(/^\/+|\/+$/g, '');
const enc = (p) => trim(p).split('/').filter(Boolean).map(encodeURIComponent).join('/');

function makeGraph(env) {
  const tenant = env.ONEDRIVE_TENANT_ID || '';
  const clientId = env.ONEDRIVE_CLIENT_ID || '';
  const clientSecret = env.ONEDRIVE_CLIENT_SECRET || '';
  const user = env.ONEDRIVE_USER || '';
  if (!tenant || !clientId || !clientSecret || !user) {
    throw new Error('OneDrive 后端缺少 ONEDRIVE_TENANT_ID / CLIENT_ID / CLIENT_SECRET / USER');
  }
  let cached = null;
  const token = async () => {
    if (cached && cached.exp > Date.now() + 60_000) return cached.token;
    const body = new URLSearchParams({
      client_id: clientId, client_secret: clientSecret,
      scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials',
    });
    const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(`取 OneDrive token 失败：${j.error_description || 'HTTP ' + r.status}`);
    cached = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    return cached.token;
  };
  const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/drive`;
  // 429/503 退避重试：放开并发后偶发限流不能直接失败；
  // Graph 会带 Retry-After，优先按它等。
  const call = async (url, init = {}) => {
    let lastErr = null;
    for (let attempt = 0; attempt <= 4; attempt += 1) {
      let r;
      try {
        const t = await token();
        r = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(60000) });
      } catch (e) {
        lastErr = e;
        if (attempt === 4) throw e;
        await new Promise((x) => setTimeout(x, 800 * (attempt + 1)));
        continue;
      }
      if (r.status === 429 || r.status === 503 || r.status === 504) {
        if (attempt === 4) return r;
        const ra = Number(r.headers.get('Retry-After') || 0);
        const wait = ra > 0 ? Math.min(ra * 1000, 30000) : 1000 * Math.pow(2, attempt);
        await new Promise((x) => setTimeout(x, wait));
        continue;
      }
      return r;
    }
    if (lastErr) throw lastErr;
    return fetch(url, init);
  };
  /** 逐级建目录（Graph 不会自动建父级） */
  // 目录存在性缓存：一次同步里同一个目录会被反复 ensure（每个文件写一次），
  // 之前每次都逐层 GET，一条 10 层路径 × 7 个文件 = 70 次 OneDrive 请求。
  const ensured = new Set();
  const ensureDir = async (relPath) => {
    const parts = trim(relPath).split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      const parentUrl = cur ? `${base}/root:/${enc(cur)}:/children` : `${base}/root/children`;
      cur = cur ? `${cur}/${p}` : p;
      if (ensured.has(cur)) continue;
      const check = await call(`${base}/root:/${enc(cur)}`);
      if (check.ok) { ensured.add(cur); continue; }
      if (check.status !== 404) { const t = await check.text(); throw new Error(`OneDrive 查目录失败 ${check.status}: ${t.slice(0, 120)}`); }
      const mk = await call(parentUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: p, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      });
      if (!mk.ok && mk.status !== 409) { const t = await mk.text(); throw new Error(`OneDrive 建目录失败 ${mk.status}: ${t.slice(0, 120)}`); }
      ensured.add(cur);
    }
    return cur;
  };
  return { ensureDir, call, base };
}

function oneDriveTree(rootRel, env) {
  const g = makeGraph(env);
  const full = (rel) => [trim(rootRel), norm(rel)].filter(Boolean).join('/');
  return {
    kind: 'onedrive',
    root: trim(rootRel),
    async list(rel) {
      const target = full(rel);
      let url = target ? `${g.base}/root:/${enc(target)}:/children?$select=name,folder,size,lastModifiedDateTime&$top=200` : `${g.base}/root/children?$select=name,folder,size,lastModifiedDateTime&$top=200`;
      const out = [];
      // 必须翻页：Graph 单次最多 200 项。之前只取第一页，covers/ 有 3544 个文件时
      // 清理循环只看到前 200 个 → 失效封面（genre_人工智能 等）永远删不掉。
      for (let page = 0; page < 500 && url; page += 1) {
        const r = await g.call(url);
        if (r.status === 404) return out;
        if (!r.ok) throw new Error(`OneDrive 列目录失败 ${r.status}`);
        const j = await r.json();
        for (const e of j.value || []) {
          if (String(e.name).startsWith('.')) continue;
          out.push({
            name: e.name, dir: Boolean(e.folder), size: Number(e.size) || 0,
            mtimeMs: Date.parse(e.lastModifiedDateTime) || 0,
            rel: norm(`${norm(rel)}/${e.name}`),
          });
        }
        url = j['@odata.nextLink'] || '';
      }
      return out;
    },
    /**
     * OneDrive 增量枚举（微软官方 delta）。
     * 传上一轮 deltaLink 时只返回「变化项」；不传则全量枚举（首次/游标失效）。
     * 只保存一个微软维护的游标字符串，不保存任何文件清单 —— 不存在「缓存不准」的风险。
     * 返回 { items:[{rel,dir,size,mtimeMs,deleted}], deltaLink, full }
     */
    async delta(prevLink = '') {
      const rootRelPath = trim(rootRel);
      const sel = '$select=name,folder,size,lastModifiedDateTime,parentReference,deleted&$top=200';
      let url = prevLink || (rootRelPath
        ? `${g.base}/root:/${enc(rootRelPath)}:/delta?${sel}`
        : `${g.base}/root/delta?${sel}`);
      const items = [];
      let deltaLink = '';
      for (let page = 0; page < 500; page += 1) {
        const r = await g.call(url);
        if (r.status === 410) {
          const e = new Error('delta 游标已失效（410）');
          e.code = 'DELTA_EXPIRED';
          throw e;
        }
        if (!r.ok) throw new Error(`OneDrive delta 失败 ${r.status}`);
        const j = await r.json();
        for (const it of j.value || []) {
          const parentPath = String((it.parentReference && it.parentReference.path) || '');
          const relParent = parentPath.replace(/^\/drive\/root:/, '').replace(/^\/+/, '');
          let rel = [relParent, it.name].filter(Boolean).join('/');
          if (rootRelPath) {
            if (rel === rootRelPath) continue;                    // 根目录自身
            if (!rel.startsWith(rootRelPath + '/')) continue;     // 不属于本树
            rel = rel.slice(rootRelPath.length + 1);
          }
          items.push({
            rel: norm(rel),
            dir: Boolean(it.folder),
            size: Number(it.size) || 0,
            mtimeMs: Date.parse(it.lastModifiedDateTime) || 0,
            deleted: Boolean(it.deleted),
          });
        }
        if (j['@odata.deltaLink']) deltaLink = j['@odata.deltaLink'];
        url = j['@odata.nextLink'] || '';
        if (!url) break;
      }
      return { items, deltaLink, full: !prevLink };
    },
    async read(rel) {
      const r = await g.call(`${g.base}/root:/${enc(full(rel))}:/content`);
      if (!r.ok) return null;
      return Buffer.from(await r.arrayBuffer());
    },
    async write(rel, buf) {
      const fullRel = full(rel);
      const dir = fullRel.split('/').slice(0, -1).join('/');
      if (dir) await g.ensureDir(dir);
      const put = () => g.call(`${g.base}/root:/${enc(fullRel)}:/content`, {
        method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: buf,
      });
      let r = await put();
      // 并发写同一个目录时偶发 409 nameAlreadyExists（Graph 侧目录还没可见就 PUT）：
      // 删掉同名项再传一次即可（覆盖语义本来就是这样，只是要绕开竞态）
      if (!r.ok && (r.status === 409 || r.status === 404)) {
        await g.call(`${g.base}/root:/${enc(fullRel)}`, { method: 'DELETE' }).catch(() => null);
        await new Promise((x) => setTimeout(x, 700));
        if (dir) await g.ensureDir(dir);
        r = await put();
      }
      if (!r.ok) { const t = await r.text(); throw new Error(`OneDrive 上传失败 ${r.status}: ${t.slice(0, 200)}`); }
      return true;
    },
    async exists(rel) {
      const r = await g.call(`${g.base}/root:/${enc(full(rel))}`);
      return r.ok;
    },
    async remove(rel) {
      const r = await g.call(`${g.base}/root:/${enc(full(rel))}`, { method: 'DELETE' });
      return r.ok || r.status === 404;
    },
    async mkdir(rel) { await g.ensureDir(full(rel)); return true; },
    async stat(rel) {
      const r = await g.call(`${g.base}/root:/${enc(full(rel))}?$select=size,lastModifiedDateTime`);
      if (!r.ok) return null;
      const j = await r.json();
      return { size: Number(j.size) || 0, mtimeMs: Date.parse(j.lastModifiedDateTime) || 0 };
    },
  };
}

/**
 * 打开媒体库树。
 * target 省略时按 LIBRARY_TARGET 环境变量（Actions 里由 apply-layout-env 注入）。
 */
/**
 * 后端注册表：加一个网盘 = 在这里加一条（适配器实现 list/read/write/exists/remove/stat）。
 * 每个后端自己决定「根」从哪个环境变量来，脚本侧只认 MEDIA_BACKEND + MEDIA_ROOT。
 */
export const BACKENDS = {
  repo: {
    label: '仓库目录',
    rootFrom: (env) => env.MEDIA_ROOT || env.STRM_DIR || LAYOUT.strm,
    open: (env) => repoTree(path.join(LAYOUT.root, env.MEDIA_ROOT || env.STRM_DIR || LAYOUT.strm)),
  },
  onedrive: {
    label: 'OneDrive',
    rootFrom: (env) => env.MEDIA_ROOT || env.ONEDRIVE_DEST || '',
    open: (env) => {
      // 根为空 = 盘根（媒体库直接绑到 OneDrive 顶层时用）
      const root = trim(env.MEDIA_ROOT ?? env.ONEDRIVE_DEST);
      return oneDriveTree(root, env);
    },
  },
  '139': {
    label: '139',
    rootFrom: (env) => env.MEDIA_ROOT || '',
    open: async () => { throw new Error('139 后端是异步构建的，请用 openTreeAsync()'); },
  },
  openlist: {
    label: 'OpenList',
    rootFrom: (env) => env.MEDIA_ROOT || env.OPENLIST_ROOT || '',
    open: async () => { throw new Error('OpenList 后端是异步构建的，请用 openTreeAsync()'); },
  },
  // 以后加网盘：照着上面写一条即可，例如
  // gdrive: { label: 'Google Drive', rootFrom: (env) => env.MEDIA_ROOT || '', open: (env) => gdriveTree(...) },
};

/** 从环境变量解析后端与根目录（Actions 里由 apply-layout-env 注入） */
export function resolveMedia(env = process.env) {
  const backend = String(env.MEDIA_BACKEND || env.LIBRARY_TARGET || 'repo').toLowerCase();
  const spec = BACKENDS[backend] || BACKENDS.repo;
  return { backend: BACKENDS[backend] ? backend : 'repo', spec, root: spec.rootFrom(env) };
}

/** 打开当前配置的媒体库树 */
export function openTree({ backend, env = process.env } = {}) {
  const b = backend || resolveMedia(env).backend;
  const spec = BACKENDS[b];
  if (!spec) throw new Error(`未知媒体后端: ${b}（支持 ${Object.keys(BACKENDS).join(' / ')}）`);
  return spec.open(env);
}

/**
 * 异步构建后端（139 需要先建索引，所以单独一个入口）。
 * index=false 时跳过全量建索引：139 的 dirId 是懒解析的，只写不读的场景（同步/刮削写入）
 * 不该先花几分钟把整棵树 BFS 一遍。
 */
export async function openTreeAsync({ backend, env = process.env, forceIndex = false, index = true } = {}) {
  const b = backend || resolveMedia(env).backend;
  if (b === '139') {
    const { make139Tree } = await import('./tree-139.mjs');
    const acct = String(env.MEDIA_ACCOUNT || '').trim();
      if (!acct) throw new Error('139 媒体树缺少账号（MEDIA_ACCOUNT 为空）：不做 default 兜底');
      const t = await make139Tree({ account: acct, root: env.MEDIA_ROOT || '/', force: forceIndex });
    if (index) await t.index({ depth: Number(env.MEDIA_INDEX_DEPTH || 6) });
    return t;
  }
  if (b === 'openlist') {
    const { makeOpenListTree } = await import('./tree-openlist.mjs');
    return await makeOpenListTree({ env, root: env.MEDIA_ROOT || env.OPENLIST_ROOT || '' });
  }
  return openTree({ backend: b, env });
}
