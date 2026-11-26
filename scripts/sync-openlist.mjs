#!/usr/bin/env node
/**
 * 从 openlist 把 strm/nfo/jpg 同步到仓库 public/media/（保持目录结构）。
 * 借鉴 QMS：一次列目录分类缓存 + 并发下载池 + 固定 UA + 失败快速跳过，避免 API 风暴/风控。
 *
 * 用法: node scripts/sync-openlist.mjs
 * 环境变量: OPENLIST_URL, OPENLIST_TOKEN (或 OPENLIST_USER+OPENLIST_PASSWORD)
 * 配置: config/openlist.yml
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MEDIA_ROOT = path.join(ROOT, 'public/media');
const CFG_PATH = path.join(ROOT, 'config/openlist.yml');
const STATE_FILE = path.join(ROOT, '.sync-state.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'; // QMS 用固定 UA 取 115 直链
const CONCURRENCY = 10;                 // 并发下载数（QMS worker pool 思路）
const PAGE_SIZE = 500;                 // 一次尽量多列（openlist clamp 到 500）

function unquote(s) { return String(s || '').trim().replace(/^['"]|['"]$/, ''); }
function parseYaml(text) {
  const out = { rules: [], ext: [] }; let section = null; let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const stripped = raw.replace(/\s+#.*$/, '');
    if (!stripped.trim() || /^\s*#/.test(raw)) continue;
    const indent = stripped.match(/^ */)[0].length; const body = stripped.trim();
    if (/^rules:\s*$/.test(body)) { section = 'rules'; continue; }
    if (/^ext:\s*$/.test(body)) { section = 'ext'; continue; }
    if (section === 'rules') {
      if (indent === 2 && body.startsWith('- ')) {
        current = {}; out.rules.push(current);
        const kv = body.slice(2).match(/^([^:]+):\s*(.*)$/);
        if (kv) current[kv[1].trim()] = unquote(kv[2]); continue;
      }
      if (current) { const kv = body.match(/^([^:]+):\s*(.*)$/); if (kv) current[kv[1].trim()] = unquote(kv[2]); }
    } else if (section === 'ext' && body.startsWith('- ')) out.ext.push(unquote(body.slice(2)));
  }
  return out;
}


/* ---------- D1 读取（网页端配置优先，回退 Secrets/配置文件） ---------- */
function d1Query(sql) {
  const dbId = process.env.CF_D1_DATABASE_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!dbId || !token || !account) return [];
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', dbId, '--remote', '--json', '--command', sql], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account },
  });
  return JSON.parse(out)[0]?.results || [];
}

const cfg = parseYaml(fs.readFileSync(CFG_PATH, 'utf8'));
const EXTS = cfg.ext.length ? cfg.ext : ['.strm', '.nfo', '.jpg', '.jpeg', '.png', '.webp'];
// D1 只提供"要拉哪些路径"；AList 凭据永远只用 GitHub Secrets（网页不存 token）
let d1Rules = [];
try {
  const libs = d1Query("SELECT id, name, type, path, local_dir FROM libraries ORDER BY id");
  d1Rules = libs.filter((r) => r.path && r.local_dir).map((r) => ({
    alist_path: r.path, local_dir: r.local_dir,
  }));
  if (d1Rules.length) console.log(`同步规则来源: D1（${d1Rules.length} 个媒体库）`);
} catch (e) { console.warn(`读取 D1 媒体库失败，回退 YAML: ${e.message}`); }

const BASE = (process.env.OPENLIST_URL || '').replace(/\/+$/, '');
let TOKEN = process.env.OPENLIST_TOKEN || '';
const USER = process.env.OPENLIST_USER, PASS = process.env.OPENLIST_PASSWORD;
const RULES = d1Rules.length ? d1Rules : cfg.rules;
if (!BASE || (!TOKEN && !(USER && PASS))) { console.error('缺少 OPENLIST_URL 或凭据'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let apiCalls = 0, downloads = 0, skipped = 0, failed = 0;
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};

async function login() {
  if (TOKEN) return;
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }), signal: AbortSignal.timeout(15000),
  });
  const p = await res.json();
  if (p.code !== 200 || !p.data?.token) throw new Error(`openlist 登录失败: ${p.message || p.code}`);
  TOKEN = p.data.token;
}
async function api(endpoint, body) {
  let retried = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    await login();
    const res = await fetch(`${BASE}${endpoint}`, {
      method: 'POST',
      headers: { Authorization: TOKEN, 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    if (res.status === 429 || res.status >= 500) { await sleep(800 * (attempt + 1)); continue; }
    const payload = await res.json();
    if (payload.code === 401 && !retried) { TOKEN = ''; retried = true; attempt--; continue; }
    if (payload.code !== 200) throw new Error(`${payload.message || payload.code}`);
    apiCalls++;
    return payload.data;
  }
  throw new Error(`重试失败`);
}
/** 一次列出目录所有项（QMS: 翻到空为止，PAGE_SIZE 尽量大） */
async function listDir(p) {
  const out = []; let page = 1;
  for (;;) {
    const data = await api('/api/fs/list', { path: p, password: '', page, per_page: PAGE_SIZE, refresh: false });
    const content = data.content || [];
    out.push(...content);
    if (content.length < PAGE_SIZE) break; // 不足一页，到底了（QMS 同样判断）
    page++;
  }
  return out;
}

/** 下载一个文件到本地。image 用 thumb 直链(不带 auth+UA)，文本用 /api/fs/get raw_url(带 token) */
async function fetchToLocal(pathOrThumb, localPath, isImage) {
  let url, headers = { 'User-Agent': UA };
  if (isImage) {
    url = pathOrThumb; // 带签名直链，不能带 Authorization
  } else {
    const info = await api('/api/fs/get', { path: pathOrThumb, password: '' });
    url = info.raw_url || '';
    if (url.startsWith('/')) url = `${BASE}${url}`;
    headers.Authorization = TOKEN;
  }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, buf);
  downloads++;
  return buf.toString('utf8');
}
/** 从 strm 的 /d/ 链接解析真实存储目录 */
function realDirFromStrm(content) {
  const line = content.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s));
  if (!line) return '';
  try {
    const u = new URL(line);
    const p = decodeURIComponent(u.pathname.replace(/^\/d/, ''));
    const i = p.lastIndexOf('/');
    return i > 0 ? p.slice(0, i) : '';
  } catch { return ''; }
}

/* ---------- 任务队列 + 并发消费（QMS worker pool） ---------- */
const tasks = [];
let taskCursor = 0; // 全局游标：多次 runWorkers Continuation 不重复处理
function enqueue(task) { tasks.push(task); }
async function runWorkers() {
  async function worker() {
    for (;;) {
      const i = taskCursor++;
      if (i >= tasks.length) return;
      const t = tasks[i];
      try { await t.run(); } catch (e) { failed++; console.warn(`  失败 ${t.label}: ${e.message}`); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length - taskCursor > 0 ? CONCURRENCY : 1) }, () => worker()));
}

/** 扫描一个虚拟 strm 目录：一次 list 拿全信息，分类处理 */
async function scanDir(alistDir, localDir, stateKey) {
  const entries = await listDir(alistDir);
  for (const e of entries) {
    const alistPath = `${alistDir.replace(/\/+$/, '')}/${e.name}`.replace(/\/+/g, '/');
    const localPath = path.join(MEDIA_ROOT, localDir, e.name);
    if (e.is_dir) { await scanDir(alistPath, path.join(localDir, e.name), stateKey); continue; }
    const isImg = /\.(jpg|jpeg|png|webp)$/i.test(e.name);
    const isStrm = /\.strm$/i.test(e.name);
    const isNfo = /\.nfo$/i.test(e.name);
    if (!isImg && !isStrm && !isNfo) continue;
    const key = `${stateKey}:${alistPath}`;
    const mtime = e.modified ? Date.parse(e.modified) : 0;
    if (state[key] === mtime && fs.existsSync(localPath)) { skipped++; continue; }
    if (isNfo) continue; // 虚拟库 nfo 取不到，后面从真实目录补
    if (isImg && e.thumb) {
      enqueue({ label: e.name, run: async () => { await fetchToLocal(e.thumb, localPath, true); state[key] = mtime; } });
    } else if (isStrm) {
      enqueue({ label: e.name, run: async () => {
        let content = '';
        // 已有本地 strm 且内容合法：直接用它解析真实路径，不重复下载
        if (fs.existsSync(localPath) && fs.statSync(localPath).size > 0) {
          content = fs.readFileSync(localPath, 'utf8');
          if (!/^https?:\/\//i.test(content.trim())) {
            try { fs.unlinkSync(localPath); } catch { /* 删掉非法内容重下 */ }
            content = '';
          }
        }
        if (!content) content = await fetchToLocal(alistPath, localPath, false);
        if (!/^https?:\/\//i.test(content.trim())) {
          try { fs.unlinkSync(localPath); } catch { /* ignore */ }
          throw new Error(`strm 内容为空或非法: ${e.name}`);
        }
        state[key] = mtime;
        const realDir = realDirFromStrm(content);
        // strm 与 nfo/mediainfo 成对下载（与 rust-em 一致）
        const baseName = path.basename(localPath, '.strm');
        await fetchSidecars(realDir, path.dirname(localPath), baseName);
      }});
    }
  }
}
const pendingMeta = [];
const seenReal = new Set();

/** 从真实目录下载同名 nfo / mediainfo.json 到本地目录（与 strm 成对） */
async function fetchSidecars(realDir, localDir, baseName) {
  if (!realDir) return;
  for (const suffix of ['.nfo', '-mediainfo.json']) {
    const remoteName = `${baseName}${suffix}`;
    const localFile = path.join(localDir, remoteName);
    if (fs.existsSync(localFile) && fs.statSync(localFile).size > 0) continue;
    try {
      await fetchToLocal(`${realDir}/${remoteName}`, localFile, false);
    } catch (e) {
      // nfo 缺失不是致命错误，记录但仍继续
      console.warn(`  跳过 ${remoteName}: ${e.message}`);
    }
  }
}

/** 把 strm 的真实目录 + （剧集时）上级剧集目录排入待补元数据；本地目录一一对应 */
function addMetaDirs(realDir, localDir) {
  if (!realDir) return;
  if (!seenReal.has(realDir)) {
    seenReal.add(realDir);
    pendingMeta.push({ realDir, localDir });
  }
  // 剧集：单集在 Season 目录，tvshow.nfo/season 海报在上级剧集目录
  const base = path.posix.basename(realDir);
  if (/^(season|s)\s*\d+$/i.test(base)) {
    const realParent = path.posix.dirname(realDir);
    const localParent = path.dirname(localDir);
    if (realParent && realParent !== realDir && !seenReal.has(realParent)) {
      seenReal.add(realParent);
      pendingMeta.push({ realDir: realParent, localDir: localParent });
    }
  }
}

/** 遍历本地 strm 解析真实路径，排入 nfo/mediainfo 补下载任务 */
function queueMetaFromLocal() {
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.strm$/i.test(e.name)) continue;
      try {
        const content = fs.readFileSync(p, 'utf8');
        addMetaDirs(realDirFromStrm(content), path.dirname(p));
      } catch { /* ignore */ }
    }
  };
  walk(MEDIA_ROOT);
}

/** 补下载 nfo/mediainfo（每个真实目录只 list 一次） */
async function fetchMeta() {
  // 并发列真实目录（QMS worker pool），只下扫描器需要的 .nfo（跳过 mediainfo.json，砍掉一半请求）
  let cursor = 0;
  async function listWorker() {
    for (;;) {
      const i = cursor++;
      if (i >= pendingMeta.length) return;
      const m = pendingMeta[i];
      try {
        const d = await api('/api/fs/list', { path: m.realDir, password: '', page: 1, per_page: 200, refresh: false });
        for (const e of (d.content || [])) {
          if (e.is_dir || !/\.(nfo|json)$/i.test(e.name)) continue;
          const localPath = path.join(m.localDir, e.name);
          if (fs.existsSync(localPath)) continue;
          enqueue({ label: e.name, run: () => fetchToLocal(`${m.realDir}/${e.name}`, localPath, false) });
        }
      } catch (e) { console.warn(`  真实目录元数据失败 ${m.realDir}: ${e.message}`); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pendingMeta.length || 1) }, () => listWorker()));
  await runWorkers();
}

(async () => {
  const metaOnly = process.argv.includes('--meta-only');
  if (metaOnly) {
    console.log('仅补元数据模式：读取本地 strm，从真实目录补 nfo/mediainfo');
    queueMetaFromLocal();
    console.log(`发现 ${pendingMeta.length} 个真实目录待补元数据`);
    await fetchMeta();
    console.log(`完成：补下载 ${downloads}，失败 ${failed}，API 调用 ${apiCalls}`);
    return;
  }
  console.log(`openlist 同步开始（并发 ${CONCURRENCY}，每页 ${PAGE_SIZE}）`);
  for (const rule of RULES) {
    if (!rule.alist_path || !rule.local_dir) throw new Error(`规则不完整: ${JSON.stringify(rule)}`);
    console.log(`  ${rule.alist_path} -> public/media/${rule.local_dir}`);
    await scanDir(rule.alist_path, rule.local_dir, rule.alist_path);
  }
  await runWorkers();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  console.log(`完成：下载 ${downloads}，跳过 ${skipped}，失败 ${failed}，API 调用 ${apiCalls}`);
})().catch((e) => { console.error(e); process.exit(1); });
