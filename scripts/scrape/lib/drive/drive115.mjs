/**
 * 115 驱动适配器：把现有 Drive115（cid 语义）包成统一 handle 接口。
 */
import { Drive115, DEFAULT_UA } from '../drive115.mjs';

export async function make115Driver({ env = process.env, qps = 1, logger = console } = {}) {
  const d = Drive115.fromEnv(env, { qps, log: (m) => logger.log(`[115] ${m}`) });
  const pathCache = new Map();
  const pickByFid = new Map();   // fid → pickcode：115 的 downurl 只认 pickcode
  const parentByCid = new Map();  // 子目录 cid → 父 cid：/open/ufile/delete 必须带 parent_id

  return {
    kind: '115',
    userAgent: DEFAULT_UA,   // 探测/下载直链时必须用同一个 UA
    capabilities: { list: true, move: true, copy: true, rename: true, mkdir: true, upload: true, remove: true },

    /** 路径 → cid（用适配器自己的 listDir 逐级走，顺便填充 pickcode / 父子 cid 映射） */
    async resolveDir(p) {
      const key = String(p || '/');
      if (pathCache.has(key)) return pathCache.get(key);
      let cid = '0';
      let ok = true;
      for (const seg of key.split('/').filter(Boolean)) {
        let items = [];
        try { items = await this.listDir(cid); } catch { ok = false; break; }
        const hit = items.find((x) => x.name === seg);
        if (!hit) { ok = false; break; }
        cid = hit.id;
      }
      // 逐级没走通（路径写法差异等）再交给客户端兜底
      if (!ok) cid = await d.resolveDir(key);
      pathCache.set(key, cid);
      return cid;
    },

    /** cid → [{name, isDir, id, handle, size, pickcode}] */
    async listDir(cid) {
      const list = await d.listDir(String(cid));
      // 115 的 downurl 只认 pickcode（传 file_id 返回空数组），这里顺手记下映射
      for (const e of list) {
        if (e.fid && e.pickcode) pickByFid.set(String(e.fid), String(e.pickcode));
        if (e.isDir && e.fid) parentByCid.set(String(e.fid), String(cid));
      }
      return list.map((e) => ({
        name: e.name,
        isDir: e.isDir,
        id: e.fid,
        handle: e.isDir ? e.fid : undefined,   // 递归用子目录 cid
        size: e.size,
        pickcode: e.pickcode,
        // 目录/文件的更新时间（115 的 upt）。Drive115.listDir 已经解析好了，
        // 但这一层映射以前把它丢了 → sync-engine 拿不到目录 mtime，
        // 无法做「目录没变就跳过整棵子树」，导致每轮都无条件全树遍历（700+ 目录 × 1 QPS ≈ 12 分钟）。
        mtime: Number(e.mtime) || 0,
      }));
    },

    /** 移动若干 file_id 到目标目录 cid */
    async move(ids, toCid) {
      if (!ids.length) return 0;
      await d.api('/open/ufile/move', { file_ids: ids.join(','), to_cid: String(toCid) }, 'POST');
      return ids.length;
    },

    /** 复制（整理方式=复制时用） */
    async copy(ids, toCid) {
      if (!ids.length) return 0;
      await d.api('/open/ufile/copy', { pid: String(toCid), file_ids: ids.join(',') }, 'POST');
      return ids.length;
    },

    /** 重命名：115 用 file_id + 新名字 */
    async rename(fileId, newName) {
      await d.api('/open/ufile/update', { file_id: String(fileId), file_name: String(newName) }, 'POST');
    },

    /** 建目录，返回新目录 cid */
    async mkdir(parentCid, name) {
      const data = await d.api('/open/folder/add', { pid: String(parentCid), file_name: String(name) }, 'POST');
      const cid = String(data?.cid || data?.file_id || '');
      // 记住父子关系：删除 /open/ufile/delete 必须带 parent_id
      if (cid) parentByCid.set(cid, String(parentCid));
      return cid;
    },

    /** 上传文件到目录 cid，返回 { fileId, mode } */
    async upload(cid, fileName, buf) {
      const tmp = await writeTemp(fileName, buf);
      try {
        return await d.uploadFile({ filePath: tmp, parentCid: String(cid) });
      } finally {
        await removeTemp(tmp);
      }
    },

    /** 取播放直链（ffprobe / 播放用）：pickcode → /open/ufile/downurl */
    async directUrl(idOrPick) {
      // 实测：pick_code=file_id → 空数组；pick_code=pickcode → 正常 CDN 直链
      const key = String(idOrPick || '');
      const pick = pickByFid.get(key) || key;
      try {
        const got = await d.downurl(pick);
        const u = typeof got === 'string' ? got : String((got && got.url) || '');
        if (u && u !== '[object Object]') return u;
      } catch { /* 落到下面的兜底 */ }
      const data = await d.api('/open/ufile/downurl', { pick_code: pick }, 'POST').catch(() => null);
      const arr = data && (Array.isArray(data) ? data : Object.values(data));
      const first = Array.isArray(arr) && arr[0];
      return String((first && first.url && (first.url.url || first.url)) || '');
    },

    /** 删除：115 用 /open/ufile/delete，按父目录 + file_ids */
    async remove(items, opts = {}) {
      // 兼容三种写法：裸 id、"id"、{parentCid, ids} / {id, parentCid}
      let n = 0;
      for (const raw of items || []) {
        const it = typeof raw === 'string' || typeof raw === 'number' ? { id: raw } : (raw || {});
        const ids = (it.ids && it.ids.length ? it.ids : [it.id]).filter((x) => x != null && x !== '');
        if (!ids.length) continue;
        // 115 的 delete 必须带 parent_id：优先用调用方给的，否则用 listDir 记下的父子关系
        const parent = it.parentCid || parentByCid.get(String(ids[0])) || '';
        if (!parent) throw new Error(`115 删除缺少父目录 cid（${ids[0]}）`);
        // 删源目录要给足重试（990019 异步删除延迟 1~2 分钟）；
        // 但「覆盖前删旧图」不阻塞后续上传，传 maxRetry=0 避免白等 2 分钟。
        const maxRetry = Number.isFinite(opts.maxRetry) ? opts.maxRetry : 8;
        await d.api('/open/ufile/delete', { parent_id: String(parent), file_ids: ids.join(',') }, 'POST', { maxRetry });
        n += ids.length;
      }
      return n;
    },

    async close() {},
  };
}

/* 小工具：把内存 buffer 落到临时文件（Drive115.uploadFile 走文件路径） */
async function writeTemp(name, buf) {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'scrape-'));
  const file = path.join(dir, String(name || 'file.bin'));
  await fs.promises.writeFile(file, buf);
  return file;
}

async function removeTemp(file) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  try { await fs.promises.rm(path.dirname(file), { recursive: true, force: true }); } catch { /* ignore */ }
}
