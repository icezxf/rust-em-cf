#!/usr/bin/env node
/**
 * 扫描前补齐剧根文件：媒体树里缺失的 tvshow.nfo / poster / fanart / clearlogo /
 * seasonNN-poster / season.nfo，从对应 139 目录（整理后）按同名补回来。
 * 只补不删；源里没有就跳过。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const dbId = process.env.CF_D1_DATABASE_ID;
if (!dbId) { console.log('缺少 CF_D1_DATABASE_ID，跳过'); process.exit(0); }
const q = (sql) => {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', dbId, '--remote', '--json', '--command', sql], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: process.env,
  });
  return JSON.parse(out)[0]?.results || [];
};

/**
 * 早退：媒体树自上次扫描以来没有任何变化时，没必要连 139 + 逐库检查缺失
 * （实测这段 16 秒，是整轮固定开销最大的一块）。
 * 与 scan-offline 共用同一个 delta 游标；这里只读不推进（推进由 scan-offline 负责）。
 */
async function skipIfTreeUnchanged() {
  try {
    const rows = q("SELECT value FROM settings WHERE key='onedrive_delta'");
    const prev = rows.length ? String(rows[0].value || '') : '';
    if (!prev) return false;                       // 首次：没有游标，照常执行
    const { openTreeAsync } = await import('./lib/tree.mjs');
    const tree = await openTreeAsync();
    if (tree.kind !== 'onedrive' || typeof tree.delta !== 'function') return false;
    const d = await tree.delta(prev);
    if (d.full || d.items.length) return false;    // 有变化（或游标失效）→ 照常执行
    console.log('媒体树无变化 → 跳过补齐剧根文件');
    return true;
  } catch (e) {
    console.log('delta 检查失败，照常执行:', String(e.message || e).slice(0, 60));
    return false;
  }
}
// 默认不跳过（安全优先）；要提速需与 scan-offline 同时开 SCAN_DELTA_SKIP=1
if (process.env.SCAN_DELTA_SKIP === '1' && await skipIfTreeUnchanged()) process.exit(0);

const { make139Driver } = await import('./scrape/lib/drive/d139.mjs');
const auth = await import('./scrape/lib/d139-auth.mjs').then((m) => m.loadAuth?.() || null).catch(() => null);
let rawAuth = process.env.D139_AUTH || process.env.V139_AUTHORIZATION || auth;
if (!rawAuth) {
  // CI 里没有环境变量时，从 D1 drive_accounts 取（面板里登录过的 139 账号）
  try {
    const rows = q("SELECT credentials FROM drive_accounts WHERE driver='139' LIMIT 1");
    const c = rows[0] ? JSON.parse(rows[0].credentials || '{}') : {};
    rawAuth = c.authorization || c.access_token || c.V139_AUTHORIZATION || '';
  } catch { rawAuth = ''; }
}
if (!rawAuth) { console.log('没有 139 凭据，跳过'); process.exit(0); }
const drive = await make139Driver({ authorization: rawAuth, logger: { log() {} } });

const T = process.env.ONEDRIVE_TENANT_ID, C = process.env.ONEDRIVE_CLIENT_ID, S = process.env.ONEDRIVE_CLIENT_SECRET, U = process.env.ONEDRIVE_USER;
if (!T || !C || !S || !U) { console.log('没有 OneDrive 凭据，跳过'); process.exit(0); }
const tok = await (await fetch(`https://login.microsoftonline.com/${T}/oauth2/v2.0/token`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ client_id: C, client_secret: S, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
})).json();
const G = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(U)}/drive`;
const enc = (p) => p.split('/').filter(Boolean).map(encodeURIComponent).join('/');
const kids = async (p) => {
  const r = await fetch(`${G}/root:/${enc(p)}:/children?$select=name,folder,size&$top=200`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
  if (r.status === 404) return [];
  return (await r.json()).value || [];
};
const put = async (p, buf) => {
  const r = await fetch(`${G}/root:/${enc(p)}:/content`, { method: 'PUT', headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/octet-stream' }, body: buf });
  return r.ok;
};

const libs = q("SELECT id, name, local_dir, driver FROM libraries WHERE type='tvshows'");
let copied = 0, failed = 0;
for (const lib of libs) {
  const rel = String(lib.local_dir || '').replace(/^\/+|\/+$/g, '');
  if (!rel) continue;
  // 库根下可能是「剧名/Season N」也可能多一层分类目录，递归找 Season 目录
  const seasonDirs = [];
  const walk = async (dirRel, depth = 0) => {
    if (depth > 3) return;
    for (const e of (await kids(dirRel)).filter((x) => x.folder)) {
      if (/^(?:Season|S)\s*\d+/i.test(e.name)) seasonDirs.push(`${dirRel}/${e.name}`);
      else await walk(`${dirRel}/${e.name}`, depth + 1);
    }
  };
  await walk(rel);
  for (const seasonRel of seasonDirs) {
    const showRel = seasonRel.split('/').slice(0, -1).join('/');
    // 源盘路径：去掉媒体根前缀的 139/<acct>/ 段
    const srcShow = '/' + showRel.replace(/^.*?139\/[^/]+\//, '');
    let srcId;
    try { srcId = await drive.resolveDir(srcShow); } catch { continue; }
    const srcFiles = (await drive.listDir(srcId)).filter((f) => !f.isDir);
    const have = new Set((await kids(showRel)).filter((e) => !e.folder).map((e) => e.name));
    // 只补「剧根该有的文件」（与 lib/show-art.mjs 的清单一致），不再把源目录里的杂项全拷过来
    const wanted = /^(?:tvshow\.nfo|poster\.jpg|fanart\.jpg|clearlogo\.png|season\.nfo|season\d{2}-poster\.jpg)$/i;
    for (const f of srcFiles) {
      if (!wanted.test(f.name)) continue;
      if (have.has(f.name)) continue;
      if ((f.size || 0) > 25 * 1024 * 1024) continue;
      try {
        const url = await drive.directUrl(f.id);
        const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
        if (!r.ok) { failed++; continue; }
        const buf = Buffer.from(await r.arrayBuffer());
        if (await put(`${showRel}/${f.name}`, buf)) copied++; else failed++;
      } catch { failed++; }
    }
  }
}
console.log(`剧根补文件：补齐 ${copied}，失败 ${failed}`);
