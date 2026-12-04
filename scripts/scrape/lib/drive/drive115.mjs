/**
 * 115 驱动适配器：把现有 Drive115（cid 语义）包成统一 handle 接口。
 */
import { Drive115 } from '../drive115.mjs';

export async function make115Driver({ env = process.env, qps = 1, logger = console } = {}) {
  const d = Drive115.fromEnv(env, { qps, log: (m) => logger.log(`[115] ${m}`) });
  const pathCache = new Map();

  return {
    kind: '115',
    capabilities: { list: true, move: true, copy: true, rename: true, mkdir: true, upload: true, remove: true },

    /** 路径 → cid */
    async resolveDir(p) {
      const key = String(p || '/');
      if (pathCache.has(key)) return pathCache.get(key);
      const cid = await d.resolveDir(key);
      pathCache.set(key, cid);
      return cid;
    },

    /** cid → [{name, isDir, id, handle, size, pickcode}] */
    async listDir(cid) {
      const list = await d.listDir(String(cid));
      return list.map((e) => ({
        name: e.name,
        isDir: e.isDir,
        id: e.fid,
        handle: e.isDir ? e.fid : undefined,   // 递归用子目录 cid
        size: e.size,
        pickcode: e.pickcode,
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
      return String(data?.cid || data?.file_id || '');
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
    async directUrl(fileId) {
      const list = [];
      try { for (const k of this._cache ? [] : []) { /* noop */ } } catch { /* ignore */ }
      const data = await d.api('/open/ufile/downurl', { pick_code: String(fileId) }, 'POST').catch(() => null);
      const arr = data && (Array.isArray(data) ? data : Object.values(data));
      const first = Array.isArray(arr) && arr[0];
      return String((first && first.url && (first.url.url || first.url)) || '');
    },

    /** 删除：115 用 /open/ufile/delete，按父目录 + file_ids */
    async remove(items) {
      // items: [{ parentCid, ids }] 或 [{id, parentCid}]
      let n = 0;
      for (const it of items) {
        const ids = it.ids || [it.id];
        await d.api('/open/ufile/delete', { parent_id: String(it.parentCid || '0'), file_ids: ids.join(',') }, 'POST');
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
