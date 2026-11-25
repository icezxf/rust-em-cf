#!/usr/bin/env node
/**
 * 从 openlist（AList 兼容 API）拉取文件列表，在本仓库 public/media/ 下生成 .strm。
 * 生成的 strm 内容是 openlist 的 /d/ 链接，播放时 Worker 直接 302 给客户端。
 *
 * 用法:
 *   node scripts/sync-openlist.mjs           # 按 config/openlist.yml 同步
 *
 * 环境变量（Secrets）:
 *   OPENLIST_URL, OPENLIST_TOKEN
 *   或 OPENLIST_USER + OPENLIST_PASSWORD（脚本自动登录）
 *
 * 配置: config/openlist.yml
 *   rules:
 *     - alist_path: /115/电影      # openlist 里的目录
 *       local_dir: movies          # 写到 public/media/ 下的子目录
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MEDIA_ROOT = path.join(ROOT, 'public/media');
const CFG_PATH = path.join(ROOT, 'config/openlist.yml');

/* ---------- 极简 YAML（只解析本配置结构：rules 列表 + key:value） ---------- */
function unquote(s) { return String(s || '').trim().replace(/^['"]|['"]$/, ''); }
function parseYaml(text) {
  const out = { rules: [] };
  let inRules = false; let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const stripped = raw.replace(/\s+#.*$/, '');
    if (!stripped.trim() || /^\s*#/.test(raw)) continue;
    const indent = stripped.match(/^ */)[0].length;
    const body = stripped.trim();
    if (/^rules:\s*$/.test(body)) { inRules = true; continue; }
    if (!inRules) continue;
    if (indent === 2 && body.startsWith('- ')) {
      current = {}; out.rules.push(current);
      const kv = body.slice(2).match(/^([^:]+):\s*(.*)$/);
      if (kv) current[kv[1].trim()] = unquote(kv[2]);
      continue;
    }
    if (current) {
      const kv = body.match(/^([^:]+):\s*(.*)$/);
      if (kv) current[kv[1].trim()] = unquote(kv[2]);
    }
  }
  return out;
}

const cfg = parseYaml(fs.readFileSync(CFG_PATH, 'utf8'));
const BASE = (process.env.OPENLIST_URL || '').replace(/\/+$/, '');
let TOKEN = process.env.OPENLIST_TOKEN || '';
const USER = process.env.OPENLIST_USER;
const PASS = process.env.OPENLIST_PASSWORD;
if (!BASE || (!TOKEN && !(USER && PASS))) {
  console.error('缺少 OPENLIST_URL 或凭据（OPENLIST_TOKEN 或 OPENLIST_USER+OPENLIST_PASSWORD）');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let apiCalls = 0;

async function login() {
  if (TOKEN) return;
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  const p = await res.json();
  if (p.code !== 200 || !p.data?.token) throw new Error(`openlist 登录失败: ${p.message || p.code}`);
  TOKEN = p.data.token;
}
async function api(endpoint, body) {
  let retried = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    await login();
    const res = await fetch(`${BASE}${endpoint}`, {
      method: 'POST',
      headers: { Authorization: TOKEN, 'Content-Type': 'application/json', 'User-Agent': 'rust-em-cf-sync/0.1' },
      body: JSON.stringify(body),
    });
    if (res.status === 429 || res.status >= 500) { await sleep(1000 * (attempt + 1) ** 2); continue; }
    const payload = await res.json();
    if (payload.code === 401 && !retried) { TOKEN = ''; retried = true; attempt--; continue; }
    if (payload.code !== 200) throw new Error(`openlist ${endpoint}: ${payload.message || payload.code}`);
    apiCalls++;
    return payload.data;
  }
  throw new Error(`openlist ${endpoint} 重试失败`);
}
async function listDir(p, page = 1, perPage = 200) {
  const data = await api('/api/fs/list', { path: p, password: '', page, per_page: perPage, refresh: false });
  const out = [...(data.content || [])];
  let hasMore = Boolean(data.has_more);
  while (hasMore) {
    page++;
    const next = await api('/api/fs/list', { path: p, password: '', page, per_page: perPage, refresh: false });
    out.push(...(next.content || []));
    hasMore = Boolean(next.has_more);
    await sleep(300);
  }
  return out;
}
function directUrl(alistPath) {
  // openlist /d/ 链接，路径按 / 分段编码
  const encoded = alistPath.split('/').map((s) => encodeURIComponent(s)).join('/');
  return `${BASE}/d${encoded.startsWith('/') ? encoded : '/' + encoded}`;
}

/* ---------- 同步 ---------- */
const VIDEO_EXT = /\.(mp4|mkv|avi|mov|flv|wmv|m4v|ts|webm|rmvb|mpg|mpeg)$/i;
let created = 0; let dirs = 0;

async function walk(alistDir, localDir, relParts) {
  const entries = await listDir(alistDir);
  dirs++;
  for (const e of entries) {
    const alistPath = `${alistDir.replace(/\/+$/, '')}/${e.name}`.replace(/\/+/g, '/');
    if (e.is_dir) {
      await walk(alistPath, localDir, [...relParts, e.name]);
    } else if (VIDEO_EXT.test(e.name)) {
      const strmName = e.name.replace(VIDEO_EXT, '') + '.strm';
      const outDir = path.join(MEDIA_ROOT, localDir, ...relParts);
      fs.mkdirSync(outDir, { recursive: true });
      const outFile = path.join(outDir, strmName);
      fs.writeFileSync(outFile, directUrl(alistPath) + '\n', 'utf8');
      created++;
    }
  }
  await sleep(300); // 温和限速，避免 openlist 后端网盘风控
}

(async () => {
  console.log(`openlist 同步开始，${cfg.rules.length} 条规则`);
  for (const rule of cfg.rules) {
    if (!rule.alist_path || !rule.local_dir) throw new Error(`规则不完整: ${JSON.stringify(rule)}`);
    console.log(`  ${rule.alist_path} -> public/media/${rule.local_dir}`);
    await walk(rule.alist_path, rule.local_dir, []);
  }
  console.log(`完成：生成 ${created} 个 .strm，遍历 ${dirs} 个目录，API 调用 ${apiCalls} 次`);
})().catch((e) => { console.error(e); process.exit(1); });
