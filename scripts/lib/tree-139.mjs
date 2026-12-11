/**
 * 139 后端：把「逐级列目录」的 139 驱动包成「路径语义」的媒体库树。
 *
 * 关键：139 没有目录树接口（QPS=1，逐级 list），所以这里做**持久索引**：
 *   meta/tree/139-<account>.json = { at, root, dirs: {rel: id}, files: {rel: {id,size}} }
 * rel 是相对媒体根（MEDIA_ROOT，默认 `/`）的路径；写入/读取先用索引把路径解析成 fileId，
 * 索引里没有的路径才逐级 resolve（并回填）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT } from './paths.mjs';

const trim = (s) => String(s || '').replace(/^\/+|\/+$/g, '');
const normRel = (rel) => trim(String(rel || '').replace(/\\/g, '/'));
const idxDir = () => path.join(LAYOUT.root, LAYOUT.meta, 'tree');

/**
 * 139 凭据：Actions 里没有 V139_AUTHORIZATION 这个 secret（凭据都存 D1 drive_accounts），
 * 所以从 D1 兜底读一次，和 scripts/scrape/run.mjs 的取法一致。
 */
async function d1Auth139(account) {
  const A = process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const T = process.env.CLOUDFLARE_API_TOKEN || '';
  const D = process.env.CF_D1_DATABASE_ID || '';
  if (!A || !T || !D) return { error: '没设 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN / CF_D1_DATABASE_ID' };
  const who = String(account || '').replace(/'/g, "''");
  const sql = who && who !== 'default'
    ? `SELECT credentials FROM drive_accounts WHERE driver='139' AND name='${who}' LIMIT 1`
    : "SELECT credentials FROM drive_accounts WHERE driver='139' ORDER BY (name='default') DESC, name LIMIT 1";
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${T}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json();
    const row = j.result?.[0]?.results?.[0];
    if (!row || !row.credentials) return { error: `D1 drive_accounts 里没有 driver=139 的账号（account=${account}）` };
    const cred = JSON.parse(row.credentials || '{}');
    const auth = String(cred.authorization || '').replace(/^Basic\s+/i, '').trim();
    return auth ? { auth } : { error: 'D1 里的 139 账号没有 authorization 字段' };
  } catch (e) { return { error: `读 D1 失败：${e instanceof Error ? e.message : String(e)}` }; }
}

export async function make139Tree({ account = '', root = '/', maxAgeMs = 6 * 3600 * 1000, force = false } = {}) {
  const { make139Driver } = await import('../scrape/lib/drive/d139.mjs');
  let auth = String(process.env.V139_AUTHORIZATION || '').replace(/^Basic\s+/i, '').trim();
  if (!auth) {
    const fromD1 = await d1Auth139(account);
    auth = fromD1.auth || '';
    if (!auth) throw new Error(`139 后端缺少凭据：${fromD1.error}`);
  }
  const drive = await make139Driver({ authorization: auth, logger: { log() {} } });
  const rootRel = trim(root);
  if (!String(account || '').trim()) throw new Error('139 账号为空：无法定位索引文件（不做 default 兜底）');
  const file = path.join(idxDir(), `139-${String(account).trim()}.json`);

  let idx = { at: 0, root: rootRel, dirs: {}, files: {} };
  try { idx = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 无缓存 */ }
  if (force || idx.root !== rootRel || Date.now() - (idx.at || 0) > maxAgeMs) {
    idx = { at: 0, root: rootRel, dirs: {}, files: {} };
  }

  const absRel = (rel) => [rootRel, normRel(rel)].filter(Boolean).join('/');
  const saveIdx = () => {
    try {
      fs.mkdirSync(idxDir(), { recursive: true });
      idx.at = Date.now();
      fs.writeFileSync(file, JSON.stringify(idx));
    } catch { /* 缓存写不进去不影响功能 */ }
  };

  /** 路径 → 目录 id（先用索引，索引没有再逐级列并回填） */
  async function dirId(rel) {
    const r = normRel(rel);
    if (!r) return await drive.resolveDir('/' + rootRel);
    if (idx.dirs[r]) return idx.dirs[r];
    // 逐级解析，顺路把沿途目录塞进索引
    const parts = r.split('/').filter(Boolean);
    let cur = '';
    let id = await drive.resolveDir('/' + rootRel);
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      if (idx.dirs[cur]) { id = idx.dirs[cur]; continue; }
      const list = await drive.listDir(id);
      const hit = list.find((e) => e.isDir && e.name === p);
      if (!hit) throw new Error(`139 目录不存在: ${cur}`);
      idx.dirs[cur] = hit.id;
      id = hit.id;
    }
    return id;
  }

  return {
    kind: '139',
    root: rootRel || '/',
    /** 建/刷新索引：从根 BFS 逐级列（QPS=1，大库请配合 maxAge 缓存） */
    async index({ depth = 6 } = {}) {
      let count = 0;
      const walk = async (rel, id, level) => {
        if (level > depth) return;
        const list = await drive.listDir(id);
        for (const e of list) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDir) { idx.dirs[r] = e.id; count++; await walk(r, e.id, level + 1); }
          else idx.files[r] = { id: e.id, size: e.size || 0 };
        }
      };
      const rootId = await drive.resolveDir('/' + rootRel);
      await walk('', rootId, 1);
      saveIdx();
      return { dirs: Object.keys(idx.dirs).length, files: Object.keys(idx.files).length, at: idx.at };
    },
    async list(rel) {
      const withDirs = idx.dirs;
      const prefix = normRel(rel);
      const out = [];
      for (const d of Object.keys(idx.dirs)) {
        if (d === prefix) continue;
        if (prefix ? d.startsWith(prefix + '/') && !d.slice(prefix.length + 1).includes('/') : !d.includes('/')) {
          out.push({ name: d.split('/').pop(), dir: true, rel: d });
        }
      }
      for (const [f, meta] of Object.entries(idx.files)) {
        if (prefix ? f.startsWith(prefix + '/') && !f.slice(prefix.length + 1).includes('/') : !f.includes('/')) {
          out.push({ name: f.split('/').pop(), dir: false, rel: f, size: meta.size });
        }
      }
      return out;
    },
    async exists(rel) {
      const r = normRel(rel);
      if (idx.files[r] || idx.dirs[r]) return true;
      try { await dirId(r); return true; } catch { return false; }
    },
    async stat(rel) {
      const r = normRel(rel);
      if (idx.files[r]) return { size: idx.files[r].size, mtimeMs: idx.at };
      return null;
    },
    async read(rel) {
      const r = normRel(rel);
      const f = idx.files[r];
      if (!f) return null;
      const url = await drive.directUrl(f.id).catch(() => '');
      if (!url) return null;
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer());
    },
    async write(rel, buf) {
      const r = normRel(rel);
      const parent = r.split('/').slice(0, -1).join('/');
      const name = r.split('/').pop();
      const id = await dirId(parent);
      const out = await drive.upload(id, name, buf);
      // upload 返回 { fileId, mode }
      const fid = out && out.fileId ? String(out.fileId) : '';
      if (fid) idx.files[r] = { id: fid, size: buf.length };
      return true;
    },
    async mkdir(rel) {
      const r = normRel(rel);
      const parent = r.split('/').slice(0, -1).join('/');
      const name = r.split('/').pop();
      const id = await dirId(parent);
      const nid = await drive.mkdir(id, name);
      idx.dirs[r] = String(nid);
      saveIdx();
      return true;
    },
    async remove(rel) {
      const r = normRel(rel);
      const f = idx.files[r];
      if (f) { await drive.remove([f.id]); delete idx.files[r]; return true; }
      const d = idx.dirs[r];
      if (d) { await drive.remove([d]); delete idx.dirs[r]; return true; }
      return false;
    },
    async save() { saveIdx(); },
  };
}
