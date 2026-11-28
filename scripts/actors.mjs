// 把演员头像（NFO 里的 TMDB URL）下载进仓库，Worker 直接从 GitHub 取。
//
// 为什么需要：Cloudflare Worker 直连 image.tmdb.org 不稳定（共享出口 IP 被限流），
// 而 GitHub Actions 的出口正常。下载进仓库后走 CF 边缘缓存，不再依赖 TMDB 实时可用。
//
// 命名：actors/<sha1(url) 前 16 位>.jpg —— 与 Worker 端 thumbKeyOf 完全一致。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.cwd();
const STRM_ROOT = path.join(ROOT, 'strm');
const ACTORS_DIR = path.join(ROOT, 'actors');
const MAX_BYTES = 2 * 1024 * 1024;
const CONCURRENCY = 6;

export function actorKey(url) {
  return crypto.createHash('sha1').update(url.trim()).digest('hex').slice(0, 16);
}

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** 从 NFO 里收集所有 <actor><thumb>URL</thumb></actor> 的 URL */
function collectUrls() {
  const set = new Set();
  for (const f of walk(STRM_ROOT)) {
    if (!/\.nfo$/i.test(f)) continue;
    let xml = '';
    try { xml = fs.readFileSync(f, 'utf8'); } catch { continue; }
    if (!xml.includes('<thumb>')) continue;
    for (const m of xml.matchAll(/<actor[\s\S]*?<\/actor>/gi)) {
      const t = m[0].match(/<thumb[^>]*>([\s\S]*?)<\/thumb>/i);
      if (!t) continue;
      let u = t[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').trim();
      if (!/^https?:\/\//i.test(u)) continue;
      // 与扫描入库保持一致：TMDB original 会 404，统一改 w500
      u = u.replace(/image\.tmdb\.org\/t\/p\/original\//i, 'image.tmdb.org/t/p/w500/');
      set.add(u);
    }
  }
  return [...set];
}

async function download(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) return null;
    return buf;
  } catch { return null; }
}

export async function generateActors() {
  fs.mkdirSync(ACTORS_DIR, { recursive: true });
  const urls = collectUrls();
  console.log(`  [actors] NFO 里发现 ${urls.length} 个头像地址`);

  let done = 0, skipped = 0, failed = 0;
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= urls.length) return;
      const url = urls[i];
      const out = path.join(ACTORS_DIR, actorKey(url) + '.jpg');
      if (fs.existsSync(out) && fs.statSync(out).size > 1000) { skipped++; continue; }
      const buf = await download(url);
      if (!buf) { failed++; continue; }
      try { fs.writeFileSync(out, buf); done++; } catch { failed++; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, urls.length)) }, () => worker()));
  // 清理：删掉不再被任何 NFO 引用的演员头像
  let removed = 0;
  if (urls.length > 0) {
    const keep = new Set(urls.map((u) => actorKey(u) + '.jpg'));
    let existing = [];
    try { existing = fs.readdirSync(ACTORS_DIR); } catch { existing = []; }
    for (const f of existing) {
      if (!keep.has(f)) { try { fs.unlinkSync(path.join(ACTORS_DIR, f)); removed++; } catch { /* ignore */ } }
    }
  }
  console.log(`  [actors] 下载 ${done}，跳过 ${skipped}，失败 ${failed}，清理 ${removed}（共 ${urls.length} 个地址）`);
  return { done, skipped, failed, removed, total: urls.length };
}

if (process.argv[1] && process.argv[1].endsWith('actors.mjs')) {
  await generateActors();
}
