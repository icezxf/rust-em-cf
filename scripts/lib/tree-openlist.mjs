/**
 * OpenList / AList 后端：把「路径语义」的 OpenList 包成媒体库树。
 *
 * 复用 scrape 侧的驱动（scripts/scrape/lib/drive/openlist.mjs）：
 *   list / mkdir / upload / remove / readBytes 都用它的实现，这里只做「媒体根 + 相对路径」的换算。
 *
 * 凭据：
 *   1) 环境变量 OPENLIST_URL（+ OPENLIST_TOKEN，或 OPENLIST_USER/OPENLIST_PASSWORD）
 *   2) 没有就查 D1 settings.openlist_accounts 的第一条（与 scripts/scrape/run.mjs 一致）
 */
import { makeOpenListDriver } from '../scrape/lib/drive/openlist.mjs';

const trim = (s) => String(s || '').replace(/^\/+|\/+$/g, '');
const normRel = (rel) => trim(String(rel || '').replace(/\\/g, '/'));

/** 返回 { acc } 或 { error }：调用方把原因带进报错，别让「D1 抖动」看起来像「没配实例」 */
async function d1FirstAccount(env) {
  const A = env.CLOUDFLARE_ACCOUNT_ID || '';
  const T = env.CLOUDFLARE_API_TOKEN || '';
  const D = env.CF_D1_DATABASE_ID || '';
  if (!A || !T || !D) return { error: '没有 Cloudflare 凭据（CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN / CF_D1_DATABASE_ID）' };
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${T}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: "SELECT value FROM settings WHERE key='openlist_accounts'" }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json();
    const raw = j.result?.[0]?.results?.[0]?.value;
    const arr = raw ? JSON.parse(raw) : [];
    const acc = (Array.isArray(arr) ? arr : []).find((a) => a && a.address);
    return acc
      ? { acc: { address: acc.address, username: acc.username || '', password: acc.password || '', token: acc.token || '' } }
      : { error: 'D1 settings.openlist_accounts 里没有带 address 的实例' };
  } catch (e) { return { error: `读 D1 失败：${e instanceof Error ? e.message : String(e)}` }; }
}

async function resolveCreds(env) {
  const address = String(env.OPENLIST_URL || '').replace(/\/+$/, '');
  const token = String(env.OPENLIST_TOKEN || '');
  const username = String(env.OPENLIST_USER || '');
  const password = String(env.OPENLIST_PASSWORD || '');
  if (address && (token || (username && password))) return { address, token, username, password };
  const fromD1 = await d1FirstAccount(env);
  if (fromD1.acc) return fromD1.acc;
  throw new Error(`OpenList 后端缺少凭据：设 OPENLIST_URL + OPENLIST_USER/PASSWORD（或 TOKEN），或先在面板配好实例（${fromD1.error}）`);
}

export async function makeOpenListTree({ env = process.env, root = '' } = {}) {
  const rootRel = trim(root);
  const creds = await resolveCreds(env);
  const drive = await makeOpenListDriver({ ...creds, logger: { log() {} } });

  /** 媒体根内相对路径 → OpenList 绝对路径 */
  const abs = (rel) => {
    const r = normRel(rel);
    return '/' + [rootRel, r].filter(Boolean).join('/');
  };
  /** 已确认存在的目录（一次运行内不重复 list/mkdir） */
  const ensured = new Set();
  async function ensureDir(fullPath) {
    const full = '/' + trim(fullPath);
    if (ensured.has(full)) return full;
    const parts = full.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      const parent = cur || '/';
      cur = `${cur}/${p}`;
      const list = await drive.listDir(parent).catch(() => []);
      if (!list.some((e) => e.isDir && e.name === p)) await drive.mkdir(cur);
    }
    ensured.add(full);
    return full;
  }

  return {
    kind: 'openlist',
    root: rootRel || '/',
    async list(rel) {
      const base = abs(rel);
      const items = await drive.listDir(base);
      return items
        .filter((e) => !e.name.startsWith('.'))
        .map((e) => ({
          name: e.name,
          dir: e.isDir,
          size: e.size || 0,
          mtimeMs: e.mtimeMs || 0,
          rel: normRel(`${normRel(rel)}/${e.name}`),
        }));
    },
    async read(rel) {
      return (await drive.readBytes(abs(rel)).catch(() => null)) || null;
    },
    async write(rel, buf) {
      const r = normRel(rel);
      const parts = r.split('/');
      const name = parts.pop();
      if (!name) throw new Error('OpenList 写入缺少文件名');
      const dir = await ensureDir(abs(parts.join('/')));
      await drive.upload(dir, name, buf);
      return true;
    },
    async exists(rel) {
      const r = normRel(rel);
      if (!r) { try { await drive.listDir(abs('')); return true; } catch { return false; } }
      const parts = r.split('/');
      const name = parts.pop();
      const list = await drive.listDir(abs(parts.join('/'))).catch(() => []);
      return list.some((e) => e.name.toLowerCase() === name.toLowerCase());
    },
    async remove(rel) {
      await drive.remove([abs(rel)]);
      return true;
    },
    async mkdir(rel) {
      await ensureDir(abs(rel));
      return true;
    },
    async stat(rel) {
      const r = normRel(rel);
      const parts = r.split('/');
      const name = parts.pop();
      const list = await drive.listDir(abs(parts.join('/'))).catch(() => []);
      const hit = list.find((e) => e.name.toLowerCase() === name.toLowerCase());
      return hit ? { size: Number(hit.size) || 0, mtimeMs: Number(hit.mtimeMs) || 0 } : null;
    },
  };
}
