#!/usr/bin/env node
/**
 * 把仓库 strm/ 完整镜像上传到 Google Drive 的 cf-strm 目录。
 *
 * 认证：OAuth refresh_token（个人 Gmail）
 *   GDRIVE_CLIENT_ID / GDRIVE_CLIENT_SECRET / GDRIVE_REFRESH_TOKEN
 *   GDRIVE_FOLDER_ID（可选；不填则自动在「我的云端硬盘」根下找/建 cf-strm）
 *
 * 行为：
 *   - 目录结构一一对应（cf-strm/移动/... 、cf-strm/115/...）
 *   - 同名文件比对 size + md5，一致则跳过，不一致则更新
 *   - 跳过隐藏文件（.dir-cache.json / .sync-* 等）
 *
 * 用法：
 *   node scripts/upload-gdrive.mjs              # 增量
 *   node scripts/upload-gdrive.mjs --dry-run    # 只打印将做什么
 *   node scripts/upload-gdrive.mjs --prune      # 额外删除云端多出来的文件
 */
import fs from 'node:fs';
import { strmAbs } from './lib/paths.mjs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = strmAbs();
const FOLDER_NAME = process.env.GDRIVE_FOLDER_NAME || 'cf-strm';
const DRY = process.argv.includes('--dry-run');
const PRUNE = process.argv.includes('--prune');
const CONCURRENCY = 3;
const MAX_RETRY = 4;

const CID = process.env.GDRIVE_CLIENT_ID || '';
const CSECRET = process.env.GDRIVE_CLIENT_SECRET || '';
const RTOKEN = process.env.GDRIVE_REFRESH_TOKEN || '';
let ROOT_FOLDER = process.env.GDRIVE_FOLDER_ID || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!CID || !CSECRET || !RTOKEN) {
  console.error('缺少 GDRIVE_CLIENT_ID / GDRIVE_CLIENT_SECRET / GDRIVE_REFRESH_TOKEN');
  process.exit(1);
}
if (!fs.existsSync(SRC)) {
  console.error(`源目录不存在: ${SRC}`);
  process.exit(1);
}

let ACCESS = '';

async function refreshAccess() {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CID,
      client_secret: CSECRET,
      refresh_token: RTOKEN,
      grant_type: 'refresh_token',
    }).toString(),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`刷新 access_token 失败: ${JSON.stringify(j).slice(0, 300)}`);
  ACCESS = j.access_token;
}

/** 统一请求（带重试；401 自动刷新一次） */
async function api(url, init = {}, retried = false) {
  for (let attempt = 0; attempt < MAX_RETRY; attempt++) {
    const headers = { ...(init.headers || {}), Authorization: `Bearer ${ACCESS}` };
    const r = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(120000) });
    if (r.status === 401 && !retried) {
      await refreshAccess();
      return api(url, init, true);
    }
    if (r.status === 429 || r.status >= 500) {
      const wait = 1000 * Math.pow(2, attempt);
      console.warn(`  Drive ${r.status}，退避 ${wait}ms`);
      await sleep(wait);
      continue;
    }
    if (!r.ok) {
      const t = await r.text();
      throw new Error(`Drive ${r.status} ${t.slice(0, 300)}`);
    }
    return r.json();
  }
  throw new Error(`Drive 请求失败: ${url}`);
}

/** 列出某目录下的所有子项（分页） */
async function listChildren(folderId) {
  const out = [];
  let pageToken = '';
  for (;;) {
    const q = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,size,md5Checksum,mimeType)',
      pageSize: '1000',
    });
    if (pageToken) q.set('pageToken', pageToken);
    const j = await api(`https://www.googleapis.com/drive/v3/files?${q}`);
    out.push(...(j.files || []));
    if (!j.nextPageToken) break;
    pageToken = j.nextPageToken;
  }
  return out;
}

async function findOrCreateFolder(name, parentId) {
  const q = new URLSearchParams({
    q: `'${parentId}' in parents and name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id,name)',
    pageSize: '10',
  });
  const j = await api(`https://www.googleapis.com/drive/v3/files?${q}`);
  if (j.files?.length) return j.files[0].id;
  if (DRY) { console.log(`  [dry] 新建目录 ${name}`); return `dry-${name}`; }
  const created = await api('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
  });
  console.log(`  + 目录 ${name}`);
  return created.id;
}

/** multipart 上传（创建或更新内容） */
async function uploadFile(localPath, name, parentId, existingId) {
  const buf = fs.readFileSync(localPath);
  if (DRY) { console.log(`  [dry] 上传 ${name} (${buf.length}B)${existingId ? ' [更新]' : ''}`); return; }
  const boundary = '----dsh' + crypto.randomBytes(12).toString('hex');
  const meta = JSON.stringify(existingId ? { name } : { name, parents: [parentId] });
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([head, buf, tail]);
  const url = existingId
    ? `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=multipart&fields=id`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id';
  await api(url, {
    method: existingId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
}

function md5(buf) { return crypto.createHash('md5').update(buf).digest('hex'); }

/** 递归镜像 */
async function mirror(localDir, remoteParent, stats) {
  let entries = [];
  try { entries = fs.readdirSync(localDir, { withFileTypes: true }); } catch { return; }
  // 跳过隐藏文件/目录
  entries = entries.filter((e) => !e.name.startsWith('.'));

  const remote = await listChildren(remoteParent);
  const remoteByName = new Map(remote.map((f) => [f.name, f]));
  const keepNames = new Set();

  for (const ent of entries) {
    const abs = path.join(localDir, ent.name);
    if (ent.isDirectory()) {
      keepNames.add(ent.name);
      const childId = await findOrCreateFolder(ent.name, remoteParent);
      await mirror(abs, childId, stats);
      continue;
    }
    keepNames.add(ent.name);
    const buf = fs.readFileSync(abs);
    const existing = remoteByName.get(ent.name);
    if (existing && existing.mimeType !== 'application/vnd.google-apps.folder') {
      const sameSize = String(existing.size) === String(buf.length);
      // Drive 的 md5Checksum 只在非 Google 原生文件上存在
      const sameMd5 = existing.md5Checksum ? existing.md5Checksum === md5(buf) : true;
      if (sameSize && sameMd5) { stats.skipped++; continue; }
    }
    await uploadFile(abs, ent.name, remoteParent, existing ? existing.id : null);
    stats.uploaded++;
    await sleep(120);   // 轻微限速，避免 Drive 配额突刺
  }

  if (PRUNE) {
    const folderLocalNames = new Set(entries.map((e) => e.name));
    for (const f of remote) {
      if (!folderLocalNames.has(f.name)) {
        if (DRY) { console.log(`  [dry] 删除云端 ${f.name}`); continue; }
        await api(`https://www.googleapis.com/drive/v3/files/${f.id}`, { method: 'DELETE' });
        stats.pruned++;
      }
    }
    void keepNames;
  }
}

const stats = { uploaded: 0, skipped: 0, pruned: 0, failed: 0 };
try {
  await refreshAccess();
  if (!ROOT_FOLDER) {
    ROOT_FOLDER = await findOrCreateFolder(FOLDER_NAME, 'root');
    console.log(`目标目录 ${FOLDER_NAME} id=${ROOT_FOLDER}`);
  }
  console.log(`开始上传 strm/ → Drive（${DRY ? 'dry-run' : '实际'}）`);
  await mirror(SRC, ROOT_FOLDER, stats);
  console.log(`完成：上传 ${stats.uploaded}，跳过 ${stats.skipped}，删除 ${stats.pruned}，失败 ${stats.failed}`);
} catch (e) {
  console.error('失败:', e instanceof Error ? e.message : e);
  process.exit(1);
}
