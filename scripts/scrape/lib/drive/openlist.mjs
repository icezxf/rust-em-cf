/**
 * OpenList（alist）驱动：完全基于路径，不需要 cid。
 *
 * 接口（alist v3）：
 *   POST /api/auth/login            {username,password} → {token}
 *   POST /api/fs/list               {path,page,per_page,refresh}
 *   POST /api/fs/mkdir              {path}                      ← path 是完整新目录路径
 *   POST /api/fs/move               {src_dir,dst_dir,names[]}
 *   POST /api/fs/rename             {path,name}                 ← path 是旧完整路径
 *   PUT  /api/fs/put                body=文件内容，头 File-Path=<urlencoded 目标完整路径>
 */
const UA = 'rust-em-scrape/1.0';

export async function makeOpenListDriver({ address, username, password, token: preset, logger = console } = {}) {
  if (!address) throw new Error('OpenList 驱动缺少 address');
  const base = String(address).replace(/\/+$/, '');
  let token = preset || '';

  async function login() {
    if (token) return token;
    if (!username || !password) throw new Error('OpenList 驱动缺少账号密码');
    const r = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (j.code !== 200 || !j.data?.token) throw new Error(`OpenList 登录失败: ${j.message || r.status}`);
    token = j.data.token;
    return token;
  }

  async function post(path, body) {
    const t = await login();
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: t, 'User-Agent': UA },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const j = await r.json().catch(() => ({}));
    if (j.code !== 200) throw new Error(`OpenList ${path} 失败: ${j.message || r.status}`);
    return j.data;
  }

  const norm = (p) => String(p || '/').replace(/\/+$/, '') || '/';

  return {
    kind: 'openlist',
    capabilities: { list: true, move: true, copy: true, rename: true, mkdir: true, upload: true, remove: true },

    /** 路径本身就是 handle */
    async resolveDir(p) { return norm(p); },

    async listDir(handle) {
      const dir = norm(handle);
      const data = await post('/api/fs/list', { path: dir, page: 1, per_page: 0, refresh: false });
      const items = data?.content || [];
      return items.map((e) => {
        const child = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
        return {
          name: e.name,
          isDir: !!e.is_dir,
          id: child,
          handle: e.is_dir ? child : undefined,
          size: Number(e.size) || 0,
          mtimeMs: Date.parse(e.modified) || 0,
        };
      });
    },

    async move(paths, destDir) {
      // alist 的 move 按「源目录 + 名字数组」工作，这里按源目录分组
      const bySrc = new Map();
      for (const p of paths) {
        const parts = norm(p).split('/');
        const name = parts.pop();
        const srcDir = parts.join('/') || '/';
        if (!bySrc.has(srcDir)) bySrc.set(srcDir, []);
        bySrc.get(srcDir).push(name);
      }
      let n = 0;
      for (const [srcDir, names] of bySrc) {
        await post('/api/fs/move', { src_dir: srcDir, dst_dir: norm(destDir), names });
        n += names.length;
      }
      return n;
    },

    async rename(oldPath, newName) {
      const p = norm(oldPath);
      const dir = p.split('/').slice(0, -1).join('/') || '/';
      const oldName = p.split('/').pop();
      await post('/api/fs/rename', { path: `${dir}/${oldName}`, name: String(newName) });
    },

    async mkdir(path) {
      await post('/api/fs/mkdir', { path: norm(path) });
      return norm(path);
    },

    async upload(dirPath, fileName, buf) {
      const t = await login();
      const target = `${norm(dirPath)}/${fileName}`;
      const pathHeader = target.split('/').map(encodeURIComponent).join('/')
        .replace(/%2F/g, '/');   // alist 要求每段 urlencode，斜杠保留
      const r = await fetch(`${base}/api/fs/put`, {
        method: 'PUT',
        headers: { Authorization: t, 'Content-Type': 'application/octet-stream', 'File-Path': pathHeader, 'User-Agent': UA },
        body: buf,
        signal: AbortSignal.timeout(60000),
      });
      const j = await r.json().catch(() => ({}));
      if (j.code !== 200) throw new Error(`OpenList 上传失败: ${j.message || r.status}`);
      return { fileId: target, mode: 'put' };
    },

    /** 取文件字节：fs/get 的 raw_url 在部分驱动上要求带 Authorization，不能裸 fetch */
    async readBytes(pathOrId) {
      const p = String(pathOrId || '');
      const t = await login();
      const d = await post('/api/fs/get', { path: p, password: '' }).catch(() => null);
      const raw = String((d && (d.raw_url || d.url)) || '');
      if (!raw) return null;
      const url = raw.startsWith('/') ? `${base}${raw}` : raw;
      try {
        const r = await fetch(url, { headers: { Authorization: t, 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
        if (!r.ok) return null;
        return Buffer.from(await r.arrayBuffer());
      } catch { return null; }
    },

    /** 取直链（alist /api/fs/get） */
    async directUrl(pathOrId) {
      const p = String(pathOrId || '');
      const d = await post('/api/fs/get', { path: p, password: '' }).catch(() => null);
      return String((d && (d.raw_url || d.url)) || '');
    },

    /** 复制（alist /api/fs/copy，参数与 move 相同） */
    async copy(paths, destDir) {
      const bySrc = new Map();
      for (const p of paths) {
        const parts = norm(p).split('/'); const name = parts.pop();
        const dir = parts.join('/') || '/';
        if (!bySrc.has(dir)) bySrc.set(dir, []);
        bySrc.get(dir).push(name);
      }
      let n = 0;
      for (const [dir, names] of bySrc) { await post('/api/fs/copy', { src_dir: dir, dst_dir: norm(destDir), names }); n += names.length; }
      return n;
    },

    /** 删除文件/目录（按完整路径，目录按「父目录 + 名字」分组） */
    async remove(paths) {
      const byDir = new Map();
      for (const p of paths) {
        const parts = norm(p).split('/');
        const name = parts.pop();
        const dir = parts.join('/') || '/';
        if (!byDir.has(dir)) byDir.set(dir, []);
        byDir.get(dir).push(name);
      }
      let n = 0;
      for (const [dir, names] of byDir) {
        await post('/api/fs/remove', { dir, names });
        n += names.length;
      }
      return n;
    },

    async close() {},
  };
}
