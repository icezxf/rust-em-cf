#!/usr/bin/env node
/**
 * 把仓库 strm/ 镜像到 OneDrive（Microsoft Graph API，应用权限）。
 *
 * 认证：Azure AD 应用 + client_credentials（应用权限 Files.ReadWrite.All）
 *   ONEDRIVE_TENANT_ID / ONEDRIVE_CLIENT_ID / ONEDRIVE_CLIENT_SECRET
 *   ONEDRIVE_USER  要写入的账号，如 you@example.onmicrosoft.com
 *   ONEDRIVE_DEST  目标目录名，默认 cf-strm（建在该账号 OneDrive 根下）
 *
 * 行为：
 *   - 目录结构一一对应（cf-strm/移动/... 、cf-strm/115/...）
 *   - 每个目录先列远端，比对 name+size，一致跳过
 *   - 跳过隐藏文件（.dir-cache.json 等）
 *   - <4MB 用简单 PUT；更大的走 upload session 分片
 *
 * 用法：
 *   node scripts/upload-onedrive.mjs                # 增量
 *   node scripts/upload-onedrive.mjs --dry-run      # 只打印计划
 *   node scripts/upload-onedrive.mjs --prune        # 删除远端多余文件
 *   node scripts/upload-onedrive.mjs --dest other   # 换目标目录
 */
import fs from 'node:fs';
import { strmAbs } from './lib/paths.mjs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = strmAbs();
const DRY = process.argv.includes('--dry-run');
const PRUNE = process.argv.includes('--prune');
const destArg = process.argv.indexOf('--dest');
const DEST = ((destArg >= 0 ? process.argv[destArg + 1] : '') || process.env.ONEDRIVE_DEST || 'cf-strm').replace(/^\/+|\/+$/g, '');
const CONCURRENCY = Number(process.env.ONEDRIVE_CONCURRENCY || 4);
const SIMPLE_MAX = 4 * 1024 * 1024;      // 4MB 以下用简单上传
const CHUNK = 4 * 1024 * 1024;           // 分片大小（必须是 320KiB 的倍数）
const MAX_FILE = 200 * 1024 * 1024;

const TENANT = process.env.ONEDRIVE_TENANT_ID || '';
const CLIENT = process.env.ONEDRIVE_CLIENT_ID || '';
const SECRET = process.env.ONEDRIVE_CLIENT_SECRET || '';
const USER = process.env.ONEDRIVE_USER || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!TENANT || !CLIENT || !SECRET || !USER) {
  console.error('缺少 ONEDRIVE_TENANT_ID / ONEDRIVE_CLIENT_ID / ONEDRIVE_CLIENT_SECRET / ONEDRIVE_USER');
  process.exit(1);
}
if (!fs.existsSync(SRC)) {
  console.error(`源目录不存在: ${SRC}`);
  process.exit(1);
}

let TOKEN = '';
let TOKEN_EXP = 0;
const DRIVE = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(USER)}/drive`;

async function ensureToken() {
  if (TOKEN && Date.now() < TOKEN_EXP) return TOKEN;
  const r = await fetch(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT,
      client_secret: SECRET,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`Graph token 失败: ${(j.error_description || j.error || '').split('\n')[0].slice(0, 200)}`);
  TOKEN = j.access_token;
  TOKEN_EXP = Date.now() + ((j.expires_in || 3600) - 120) * 1000;
  return TOKEN;
}

/** 统一请求：429/503 按 Retry-After 退避；401 刷新一次 */
async function graph(url, init = {}, retried = false) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const token = await ensureToken();
    const headers = { ...(init.headers || {}), Authorization: `Bearer ${token}` };
    const r = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(180000) });
    if (r.status === 401 && !retried) return graph(url, init, true);
    if (r.status === 429 || r.status === 503 || r.status === 509) {
      const ra = Number(r.headers.get('Retry-After') || 0);
      const wait = (ra > 0 ? ra : Math.pow(2, attempt)) * 1000;
      console.warn(`  Graph ${r.status}，退避 ${Math.round(wait / 1000)}s`);
      await sleep(wait);
      continue;
    }
    if (r.status === 404) return { __status: 404 };
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Graph ${r.status} ${url.slice(-80)} ${t.slice(0, 240)}`);
    }
    if (r.status === 204) return {};
    return r.json().catch(() => ({}));
  }
  throw new Error(`Graph 重试耗尽: ${url.slice(-80)}`);
}

/** 列出某目录子项（分页）；目录不存在返回 null */
async function listChildren(relPath) {
  const base = relPath ? `${DRIVE}/root:/${encodePath(relPath)}:/children` : `${DRIVE}/root/children`;
  const out = [];
  let url = `${base}?$select=id,name,size,folder,file&$top=999`;
  for (;;) {
    const j = await graph(url);
    if (j.__status === 404) return null;
    out.push(...(j.value || []));
    if (!j['@odata.nextLink']) break;
    url = j['@odata.nextLink'];
  }
  return out;
}

function encodePath(p) {
  return p.split('/').map((s) => encodeURIComponent(s)).join('/');
}

async function mkdir(relParent, name) {
  if (DRY) return null;
  const base = relParent ? `${DRIVE}/root:/${encodePath(relParent)}:/children` : `${DRIVE}/root/children`;
  const j = await graph(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
  });
  return j.id || null;
}

/** 上传：小文件简单 PUT，大文件 upload session */
async function uploadFile(relPath, buf) {
  if (DRY) return;
  if (buf.length <= SIMPLE_MAX) {
    await graph(`${DRIVE}/root:/${encodePath(relPath)}:/content`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
    return;
  }
  // 分片上传
  const s = await graph(`${DRIVE}/root:/${encodePath(relPath)}:/createUploadSession`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
  });
  const uploadUrl = s.uploadUrl;
  if (!uploadUrl) throw new Error('未拿到 uploadUrl');
  for (let start = 0; start < buf.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, buf.length);
    const chunk = buf.subarray(start, end);
    for (let attempt = 0; attempt < 6; attempt++) {
      const r = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(chunk.length),
          'Content-Range': `bytes ${start}-${end - 1}/${buf.length}`,
        },
        body: chunk,
        signal: AbortSignal.timeout(180000),
      });
      if (r.status === 202 || r.status === 200 || r.status === 201) break;
      if (r.status === 429 || r.status >= 500) {
        const ra = Number(r.headers.get('Retry-After') || 0);
        await sleep((ra > 0 ? ra : Math.pow(2, attempt)) * 1000);
        continue;
      }
      throw new Error(`分片上传失败 ${r.status}`);
    }
  }
}

async function removeItem(id) {
  if (DRY) return;
  await graph(`${DRIVE}/items/${id}`, { method: 'DELETE' });
}

const stats = { uploaded: 0, skipped: 0, pruned: 0, failed: 0, bytes: 0 };

async function pool(tasks, limit) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length || 1) }, async () => {
    while (i < tasks.length) {
      const idx = i++;
      try { await tasks[idx](); } catch (e) {
        stats.failed++;
        console.warn('  ❌', e instanceof Error ? e.message : e);
      }
    }
  }));
}

async function mirror(localDir, relDir) {
  const ents = fs.readdirSync(localDir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
  let remote = await listChildren(relDir);
  if (remote === null) {
    const parent = relDir.split('/').slice(0, -1).join('/');
    const name = relDir.split('/').pop();
    console.log(`  + 目录 ${relDir}`);
    await mkdir(parent, name);
    remote = [];
  }
  const remoteByName = new Map(remote.map((x) => [x.name, x]));

  // 子目录先递归（顺序，避免创建竞争）
  for (const d of ents.filter((e) => e.isDirectory())) {
    await mirror(path.join(localDir, d.name), `${relDir}/${d.name}`);
  }

  // 文件并发
  const files = ents.filter((e) => e.isFile());
  const tasks = files.map((ent) => async () => {
    const abs = path.join(localDir, ent.name);
    const st = fs.statSync(abs);
    if (st.size > MAX_FILE) { stats.skipped++; return; }
    const ex = remoteByName.get(ent.name);
    if (ex && ex.file && Number(ex.size) === st.size) { stats.skipped++; return; }
    if (DRY) { console.log(`  [dry] 上传 ${relDir}/${ent.name} (${st.size}B)`); stats.uploaded++; return; }
    await uploadFile(`${relDir}/${ent.name}`, fs.readFileSync(abs));
    stats.uploaded++; stats.bytes += st.size;
    if (stats.uploaded % 25 === 0) console.log(`  ...已上传 ${stats.uploaded} 个`);
  });
  await pool(tasks, CONCURRENCY);

  if (PRUNE && remote && remote.length) {
    const localNames = new Set(ents.map((e) => e.name));
    for (const r of remote) {
      if (!localNames.has(r.name)) {
        if (DRY) { console.log(`  [dry] 删除 ${relDir}/${r.name}`); stats.pruned++; continue; }
        await removeItem(r.id);
        stats.pruned++;
      }
    }
  }
}

try {
  await ensureToken();
  console.log(`镜像 strm/ → OneDrive:${DEST}（${DRY ? 'dry-run' : '实际上传'}，并发 ${CONCURRENCY}）`);
  await mirror(SRC, DEST);
  console.log(`完成：上传 ${stats.uploaded}，跳过 ${stats.skipped}，删除 ${stats.pruned}，失败 ${stats.failed}，共 ${(stats.bytes / 1048576).toFixed(1)} MB`);
  if (stats.failed > 0 && stats.uploaded === 0) process.exit(1);
} catch (e) {
  console.error('失败:', e instanceof Error ? e.message : e);
  process.exit(1);
}
