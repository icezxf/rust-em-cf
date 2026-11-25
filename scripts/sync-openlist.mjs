#!/usr/bin/env node
/**
 * 从 openlist 把已生成好的 strm/nfo/jpg 同步到本仓库 public/media/，保持目录结构。
 * openlist 上的 strm 内容已是 /d/ 链接，播放时 Worker 直接 302 给客户端。
 *
 * 用法:
 *   node scripts/sync-openlist.mjs
 *
 * 环境变量（Secrets）:
 *   OPENLIST_URL, OPENLIST_TOKEN（或 OPENLIST_USER + OPENLIST_PASSWORD）
 *
 * 配置: config/openlist.yml
 *   rules:
 *     - alist_path: /strm/电影      # openlist 上 strm 库的根目录
 *       local_dir: movies          # 写到 public/media/ 下的子目录
 *   ext: 需要同步的扩展名
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MEDIA_ROOT = path.join(ROOT, 'public/media');
const CFG_PATH = path.join(ROOT, 'config/openlist.yml');
const STATE_FILE = path.join(ROOT, '.sync-state.json'); // 记录各文件 mtime，增量跳过

function unquote(s) { return String(s || '').trim().replace(/^['"]|['"]$/, ''); }
function parseYaml(text) {
  const out = { rules: [], ext: [] };
  let section = null; let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const stripped = raw.replace(/\s+#.*$/, '');
    if (!stripped.trim() || /^\s*#/.test(raw)) continue;
    const indent = stripped.match(/^ */)[0].length;
    const body = stripped.trim();
    if (/^rules:\s*$/.test(body)) { section = 'rules'; continue; }
    if (/^ext:\s*$/.test(body)) { section = 'ext'; continue; }
    if (section === 'rules') {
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
    } else if (section === 'ext' && body.startsWith('- ')) {
      out.ext.push(unquote(body.slice(2)));
    }
  }
  return out;
}

const cfg = parseYaml(fs.readFileSync(CFG_PATH, 'utf8'));
const EXTS = cfg.ext.length ? cfg.ext : ['.strm', '.nfo', '.jpg', '.jpeg', '.png', '.webp'];
const BASE = (process.env.OPENLIST_URL || '').replace(/\/+$/, '');
let TOKEN = process.env.OPENLIST_TOKEN || '';
const USER = process.env.OPENLIST_USER;
const PASS = process.env.OPENLIST_PASSWORD;
if (!BASE || (!TOKEN && !(USER && PASS))) {
  console.error('缺少 OPENLIST_URL 或凭据'); process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let apiCalls = 0; let downloads = 0; let skipped = 0;
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};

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
async function listDir(p) {
  const out = [];
  let page = 1; let hasMore = true;
  while (hasMore) {
    const data = await api('/api/fs/list', { path: p, password: '', page, per_page: 200, refresh: false });
    out.push(...(data.content || []));
    hasMore = Boolean(data.has_more);
    page++;
    if (hasMore) await sleep(100);
  }
  return out;
}
async function download(entry, localPath) {
  let url = '';
  let headers = { 'User-Agent': 'rust-em-cf-sync/0.1' };
  const isImage = /\.(jpg|jpeg|png|webp)$/i.test(entry.name || '');
  if (isImage && entry.thumb && /^https?:\/\//i.test(entry.thumb)) {
    // 图片：list 返回的 thumb 是带签名直链，不能带 Authorization（否则 400）
    url = entry.thumb;
  } else {
    // strm/nfo 等文本：用 fs/get 拿 raw_url，需带 token
    const info = await api('/api/fs/get', { path: entry.path, password: '' });
    url = info.raw_url || '';
    if (url.startsWith('/')) url = `${BASE}${url}`;
    headers.Authorization = TOKEN;
  }
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`下载失败 ${entry.path}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, buf);
  downloads++;
}

async function walk(alistDir, localDir, stateKey) {
  const entries = await listDir(alistDir);
  for (const e of entries) {
    const alistPath = `${alistDir.replace(/\/+$/, '')}/${e.name}`.replace(/\/+/g, '/');
    const localPath = path.join(MEDIA_ROOT, localDir, e.name);
    if (e.is_dir) {
      await walk(alistPath, path.join(localDir, e.name), stateKey);
    } else if (EXTS.some((x) => e.name.toLowerCase().endsWith(x.toLowerCase()))) {
      const key = `${stateKey}:${alistPath}`;
      const mtime = e.modified ? Date.parse(e.modified) : 0;
      if (state[key] === mtime && fs.existsSync(localPath)) { skipped++; continue; }
      try {
        await download({ path: alistPath, name: e.name, thumb: e.thumb }, localPath);
        state[key] = mtime;
      } catch (err) {
        console.warn(`  跳过下载失败 ${e.name}: ${err.message}`);
      }
    }
  }
}

(async () => {
  console.log(`openlist 同步开始，${cfg.rules.length} 条规则，扩展名 ${EXTS.join(',')}`);
  for (const rule of cfg.rules) {
    if (!rule.alist_path || !rule.local_dir) throw new Error(`规则不完整: ${JSON.stringify(rule)}`);
    console.log(`  ${rule.alist_path} -> public/media/${rule.local_dir}`);
    await walk(rule.alist_path, rule.local_dir, rule.alist_path);
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  console.log(`完成：下载 ${downloads} 个文件，跳过 ${skipped} 个未变化，遍历 API 调用 ${apiCalls} 次`);
})().catch((e) => { console.error(e); process.exit(1); });
