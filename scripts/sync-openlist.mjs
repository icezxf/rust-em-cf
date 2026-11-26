#!/usr/bin/env node
/**
 * 从 openlist 同步媒体目录下【所有文件】到仓库 public/media/（保持目录结构）。
 * 不区分 strm/nfo/jpg/json —— strm 目录下有什么就同步什么。
 *
 * 风控（借鉴 QMS）：
 *  - 每文件走 /api/fs/get 拿 raw_url（同一条 API 路径，不搞 thumb 特殊化）
 *  - 串行列目录（不并发打 list），并发下载池限制 5
 *  - 429/5xx 指数退避重试；401 重新登录一次
 *  - mtime 增量：未变化的跳过
 *
 * 用法: node scripts/sync-openlist.mjs [--meta-only]
 * 环境变量: OPENLIST_URL, OPENLIST_TOKEN, CF_D1_*
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const MEDIA_ROOT = path.join(ROOT, 'public/media');
const CFG_PATH = path.join(ROOT, 'config/openlist.yml');
const STATE_FILE = path.join(ROOT, '.sync-state.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const CONCURRENCY = 8;   // 并发下载池（QMS 风格，温和但有吞吐）
const PAGE_SIZE = 500;   // openlist clamp 到 500
const MAX_RETRY = 3;
const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20MB：超过的不下载（视频本体留在网盘）

const unquote = (s) => String(s || '').trim().replace(/^['"]|['"]$/, '');
function parseYaml(text) {
  // 只解析 rules: 段（ext: 及后续段忽略）
  const out = { rules: [] };
  let inRules = false;
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.match(/^ */)[0].length;
    const body = raw.trim();
    if (/^[a-zA-Z_]+:/.test(body) && indent === 0) {
      inRules = /^rules:/.test(body);
      current = null;
      continue;
    }
    if (!inRules) continue;
    if (indent === 2 && body.startsWith('- ')) {
      current = {};
      out.rules.push(current);
      const kv = body.slice(2).match(/^([^:]+):\s*(.*)$/);
      if (kv) current[kv[1].trim()] = unquote(kv[2]);
      continue;
    }
    if (current && indent >= 4) {
      const kv = body.match(/^([^:]+):\s*(.*)$/);
      if (kv) current[kv[1].trim()] = unquote(kv[2]);
    }
  }
  return out;
}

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
// 媒体库路径：只读 D1，无 D1 时回退 YAML
let d1Rules = [];
try {
  const libs = d1Query('SELECT id, name, type, path, local_dir FROM libraries ORDER BY id');
  d1Rules = libs.filter((r) => r.path && r.local_dir).map((r) => ({ alist_path: r.path, local_dir: r.local_dir }));
  if (d1Rules.length) console.log(`媒体库来源: D1（${d1Rules.length} 个）`);
} catch (e) { console.warn(`读 D1 失败，回退 YAML: ${e.message}`); }
const RULES = d1Rules.length ? d1Rules : cfg.rules;

const BASE = (process.env.OPENLIST_URL || '').replace(/\/+$/, '');
let TOKEN = process.env.OPENLIST_TOKEN || '';
const USER = process.env.OPENLIST_USER, PASS = process.env.OPENLIST_PASSWORD;
if (!BASE || (!TOKEN && !(USER && PASS))) { console.error('缺少 OPENLIST_URL 或凭据'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let apiCalls = 0, downloads = 0, skipped = 0, failed = 0;
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
// 源文件真实修改时间（GitHub 检出后本地 mtime 全一样，"最近添加"排序会失效）
const sourceMtime = {};

async function login() {
  if (TOKEN) return;
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }), signal: AbortSignal.timeout(15000),
  });
  const p = await res.json();
  if (p.code !== 200 || !p.data?.token) throw new Error(`登录失败: ${p.message || p.code}`);
  TOKEN = p.data.token;
}

/** API 调用：429/5xx 指数退避；401 重新登录一次（QMS 风控） */
async function api(endpoint, body, isRaw = false) {
  let retriedAuth = false;
  for (let attempt = 0; attempt < MAX_RETRY; attempt++) {
    await login();
    const res = await fetch(`${BASE}${endpoint}`, {
      method: 'POST',
      headers: { Authorization: TOKEN, 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 429 || res.status >= 500) {
      const wait = 1000 * (attempt + 1) ** 2;
      console.warn(`  API ${endpoint} HTTP ${res.status}，退避 ${wait}ms 后重试`);
      await sleep(wait);
      continue;
    }
    const payload = await res.json();
    if (payload.code === 401 && !retriedAuth) {
      TOKEN = ''; retriedAuth = true; attempt--;
      continue;
    }
    if (payload.code !== 200) throw new Error(`${payload.message || payload.code}`);
    apiCalls++;
    return payload.data;
  }
  throw new Error(`API ${endpoint} 重试 ${MAX_RETRY} 次失败`);
}

/** 串行列目录（QMS: 不并发打 list），翻到空为止 */
async function listDir(p) {
  const out = []; let page = 1;
  for (;;) {
    const data = await api('/api/fs/list', { path: p, password: '', page, per_page: PAGE_SIZE, refresh: false });
    const content = data.content || [];
    out.push(...content);
    if (content.length < PAGE_SIZE) break;
    page++;
    await sleep(200); // 翻页间温和延迟
  }
  return out;
}

/** 本地绝对路径 -> 仓库相对路径（如 public/media/movies/x.strm） */
function webRel(abs) {
  return path.relative(ROOT, abs).split(path.sep).join('/');
}

/** 从 strm 的 /d/ 链接解析真实文件路径（含文件名） */
function realFileFromStrm(content) {
  const line = content.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s));
  if (!line) return '';
  try {
    const u = new URL(line);
    return decodeURIComponent(u.pathname.replace(/^\/d/, ''));
  } catch { return ''; }
}

/** 直链下载（thumb 等签名地址，1 次请求；不带 Authorization） */
async function downloadDirect(url, localPath) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_FILE_SIZE) throw new Error(`文件过大 (${(len/1048576).toFixed(1)}MB)`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_FILE_SIZE) throw new Error(`文件过大 (${(buf.length/1048576).toFixed(1)}MB)`);
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, buf);
  downloads++;
}

/** 下载任意文件：一律 fs/get -> raw_url -> fetch（不做 thumb 特殊化） */
async function downloadFile(remotePath, localPath) {
  const info = await api('/api/fs/get', { path: remotePath, password: '' });
  let url = info.raw_url || '';
  if (!url) throw new Error('无 raw_url');
  if (url.startsWith('/')) url = `${BASE}${url}`;
  const res = await fetch(url, { headers: { Authorization: TOKEN, 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_FILE_SIZE) throw new Error(`文件过大 (${(len / 1024 / 1024).toFixed(1)}MB)`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_FILE_SIZE) throw new Error(`文件过大 (${(buf.length / 1024 / 1024).toFixed(1)}MB)`);
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, buf);
  downloads++;
  return buf;
}

/* ---------- 并发任务池 ---------- */
async function runJobs(jobs) {
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= jobs.length) return;
      const t = jobs[i];
      try { await t.run(); } catch (e) { failed++; console.warn(`  失败 ${t.label}: ${e.message}`); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, jobs.length)) }, () => worker()));
}

/** 扫描一个虚拟库目录：递归列目录，目录下所有文件都入队下载 */
/** 收集所有目录（有界并发的 list），返回 [{remoteDir, localDir}] */
async function collectDirs(rootRemote, rootLocal, out = []) {
  let entries = [];
  try { entries = await listDir(rootRemote); } catch (e) { console.warn(`  列目录失败 ${rootRemote}: ${e.message}`); }
  out.push({ remoteDir: rootRemote, localDir: rootLocal, entries });
  const subdirs = entries.filter((e) => e.is_dir);
  // 有界并发列子目录（3 个一批，避免 API 风暴）
  const BATCH = 3;
  for (let i = 0; i < subdirs.length; i += BATCH) {
    const group = subdirs.slice(i, i + BATCH);
    await Promise.all(group.map((sd) =>
      collectDirs(`${rootRemote}/${sd.name}`, path.join(rootLocal, sd.name), out)));
  }
  return out;
}

/** 同步：先下 strm（顺带解析真实目录），再并发下其余文件 */
async function syncLibrary(rule) {
  const dirs = await collectDirs(rule.alist_path, rule.local_dir);

  // 阶段 1：strm（虚拟库可取），同时解析真实目录
  const realDirOf = new Map();
  const jobs = [];
  for (const d of dirs) {
    const entries = d.entries || [];
    for (const e of entries) {
      if (e.is_dir) continue;
      if (Number(e.size) > MAX_FILE_SIZE) { console.log(`  跳过超大 ${e.name} (${(e.size/1048576).toFixed(1)}MB)`); continue; }
      const remotePath = `${d.remoteDir}/${e.name}`;
      const localPath = path.join(MEDIA_ROOT, d.localDir, e.name);
      if (!/\.strm$/i.test(e.name)) continue;
      if (fs.existsSync(localPath) && fs.statSync(localPath).size > 0
          && /^https?:\/\//i.test(fs.readFileSync(localPath, 'utf8').trim())) {
        const content = fs.readFileSync(localPath, 'utf8');
        const rf = realFileFromStrm(content);
        if (rf) realDirOf.set(d.remoteDir, rf.slice(0, rf.lastIndexOf('/')));
        sourceMtime[webRel(localPath)] = e.modified ? Math.floor(Date.parse(e.modified)/1000)||0 : 0;
        skipped++;
        continue;
      }
      jobs.push({ label: e.name, run: async () => {
        const buf = await downloadFile(remotePath, localPath);
        const txt = buf.toString('utf8').trim();
        if (!/^https?:\/\//i.test(txt)) { try { fs.unlinkSync(localPath); } catch {} throw new Error('strm 内容非法'); }
        const rf = realFileFromStrm(txt);
        if (rf) realDirOf.set(d.remoteDir, rf.slice(0, rf.lastIndexOf('/')));
        sourceMtime[webRel(localPath)] = e.modified ? Math.floor(Date.parse(e.modified)/1000)||0 : 0;
      }});
    }
  }
  await runJobs(jobs);

  // 阶段 2：其余文件从真实目录取
  const jobs2 = [];
  for (const d of dirs) {
    const entries = d.entries || [];
    const realDir = realDirOf.get(d.remoteDir) || '';
    for (const e of entries) {
      if (e.is_dir || /\.strm$/i.test(e.name)) continue;
      if (Number(e.size) > MAX_FILE_SIZE) continue;
      const localPath = path.join(MEDIA_ROOT, d.localDir, e.name);
      const mtime = e.modified ? Date.parse(e.modified) : 0;
      if (fs.existsSync(localPath)) {
        const ls = fs.statSync(localPath).size;
        const rs = Number(e.size) || 0;
        if (ls > 0 && (rs === 0 || ls === rs)) { sourceMtime[webRel(localPath)] = Math.floor(mtime/1000)||0; skipped++; continue; }
      }
      const isImg = /\.(jpg|jpeg|png|webp|gif)$/i.test(e.name);
      const source = realDir ? `${realDir}/${e.name}` : '';
      // 图片优先用虚拟库给的 thumb 签名直链：1 次请求，避免 fs/get 往返（慢）
      const thumb = isImg && e.thumb ? e.thumb : '';
      if (!thumb && !source) { console.warn(`  跳过 ${e.name}（无来源）`); continue; }
      jobs2.push({ label: e.name, run: async () => {
        if (thumb) await downloadDirect(thumb, localPath);
        else await downloadFile(source, localPath);
        sourceMtime[webRel(localPath)] = Math.floor(mtime/1000) || 0;
      }});
    }
  }
  await runJobs(jobs2);
}

(async () => {
  const metaOnly = process.argv.includes('--meta-only');
  if (metaOnly) {
    console.log('仅补缺失文件模式：重新遍历所有目录，补齐本地缺失的文件');
    // 清空 state 让所有文件重新校验（已存在且非空的会被跳过，只补缺失的）
  }
  console.log(`同步开始：${RULES.length} 个库，并发 ${CONCURRENCY}`);
  for (const rule of RULES) {
    if (!rule.alist_path || !rule.local_dir) throw new Error(`规则不完整: ${JSON.stringify(rule)}`);
    console.log(`  ${rule.alist_path} -> public/media/${rule.local_dir}`);
    await syncLibrary(rule);
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  // 写源 mtime 清单，供扫描器还原真实"最近添加"
  fs.mkdirSync(MEDIA_ROOT, { recursive: true });
  fs.writeFileSync(path.join(MEDIA_ROOT, '.source-mtime.json'), JSON.stringify(sourceMtime));
  console.log(`源 mtime 清单: ${Object.keys(sourceMtime).length} 条`);
  console.log(`完成：下载 ${downloads}，跳过 ${skipped}，失败 ${failed}，API 调用 ${apiCalls}`);
})().catch((e) => { console.error(e); process.exit(1); });
