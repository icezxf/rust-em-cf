#!/usr/bin/env node
/**
 * 离线扫描器：AList API -> D1 (经 wrangler d1 execute --remote)
 *
 * 用法:
 *   node scripts/scan-offline.mjs            # 增量：跳过 mtime 未变的 .strm
 *   node scripts/scan-offline.mjs --full     # 全量重扫
 *
 * 环境变量(仓库 Secrets):
 *   ALIST_URL
 *   二选一凭据:
 *     ALIST_USER + ALIST_PASSWORD  (推荐：脚本自动登录，token 48h 内自动续)
 *     ALIST_TOKEN                  (直接用现成 token，过期需手动换)
 *   CF_D1_DATABASE_ID, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
 *
 * 配置: config/libraries.yml
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const CFG_PATH = path.join(ROOT, 'config/libraries.yml');
const FULL = process.argv.includes('--full');

/* ---------- 极简 YAML 解析（只支持本项目配置结构） ---------- */
function parseYaml(text) {
  const out = { defaults: {}, libraries: [] };
  let section = null; let current = null; let inPaths = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^defaults:\s*$/.test(line)) { section = 'defaults'; inPaths = false; continue; }
    if (/^libraries:\s*$/.test(line)) { section = 'libraries'; inPaths = false; continue; }
    const item = line.match(/^\s{2}-\s+(.*)$/);
    if (section === 'libraries' && item && !/^\s+-\s/.test(raw)) {
      current = {}; out.libraries.push(current); inPaths = false;
      const kv = item[1].match(/^([^:]+):\s*(.*)$/);
      if (kv) current[kv[1].trim()] = unquote(kv[2]);
      continue;
    }
    const list = line.match(/^\s+-\s+(.+)$/);
    if (list && section === 'libraries' && current) {
      current.paths = current.paths || [];
      current.paths.push(unquote(list[1]));
      continue;
    }
    const kv = line.match(/^\s+([^:]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim(); const val = unquote(kv[2]);
    if (section === 'defaults') out.defaults[key] = val;
    else if (section === 'libraries' && current) current[key] = val;
  }
  return out;
}
function unquote(s) { const v = String(s || '').trim(); return v.replace(/^['"]|['"]$/g, ''); }

const cfg = parseYaml(fs.readFileSync(CFG_PATH, 'utf8'));
const defaults = cfg.defaults;
const ALIST_URL = (process.env.ALIST_URL || defaults.alist_url || '').replace(/\/+$/, '');
const ALIST_USER = process.env.ALIST_USER;
const ALIST_PASS = process.env.ALIST_PASSWORD;
const HAS_LOGIN = Boolean(ALIST_USER && ALIST_PASS);
const HAS_TOKEN = Boolean(process.env.ALIST_TOKEN && process.env.ALIST_TOKEN.length > 10);
if (!ALIST_URL || (!HAS_LOGIN && !HAS_TOKEN)) {
  console.error('缺少 AList 凭据：请设置 ALIST_USER+ALIST_PASSWORD，或 ALIST_TOKEN');
  process.exit(1);
}
const DELAY = Number(defaults.delay_ms || 400);
const JITTER = Number(defaults.jitter_ms || 200);
const PAGE_SIZE = Math.min(500, Number(defaults.page_size || 200));
const REFRESH = String(defaults.refresh) === 'true';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const polite = () => sleep(DELAY + Math.floor(Math.random() * JITTER));

/* ---------- D1 辅助 ---------- */
function d1Exec(commands) {
  const dbId = process.env.CF_D1_DATABASE_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!dbId || !token || !account) throw new Error('缺少 CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  const tmp = path.join(ROOT, '.scan-generated.sql');
  fs.writeFileSync(tmp, commands);
  try {
    execFileSync('npx', ['wrangler', 'd1', 'execute', dbId, '--remote', '--file', tmp], {
      cwd: ROOT, stdio: 'inherit',
      env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account },
    });
  } finally { fs.rmSync(tmp, { force: true }); }
}
function d1Query(sql) {
  const dbId = process.env.CF_D1_DATABASE_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', dbId, '--remote', '--json', '--command', sql], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account },
  });
  const payload = JSON.parse(out);
  return payload[0]?.results || [];
}

/* ---------- AList ---------- */
let TOKEN = HAS_TOKEN ? process.env.ALIST_TOKEN : '';
let apiCalls = 0;
async function login() {
  if (TOKEN) return;               // 已有现成 token，直接用
  if (!HAS_LOGIN) throw new Error('ALIST_TOKEN 已失效且未提供 ALIST_USER/ALIST_PASSWORD');
  const res = await fetch(`${ALIST_URL}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: ALIST_USER, password: ALIST_PASS }),
  });
  const p = await res.json();
  if (p.code !== 200 || !p.data?.token) throw new Error(`AList 登录失败: ${p.message || p.code}`);
  TOKEN = p.data.token; apiCalls++;
  console.log(`AList 登录成功（token 48h 内有效）`);
}
async function api(endpoint, body) {
  let retriedAuth = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    await login();
    const res = await fetch(`${ALIST_URL}${endpoint}`, {
      method: 'POST',
      headers: { Authorization: TOKEN, 'Content-Type': 'application/json', 'User-Agent': 'rust-em-cf-scanner/0.1' },
      body: JSON.stringify(body),
    });
    if (res.status === 429 || res.status >= 500) { await sleep(1000 * (attempt + 1) ** 2); continue; }
    const payload = await res.json();
    // token 失效：若有账号密码则重新登录一次再试
    if (payload.code === 401 && HAS_LOGIN && !retriedAuth) {
      TOKEN = ''; retriedAuth = true; await login(); attempt--; continue;
    }
    if (payload.code !== 200) throw new Error(`AList ${endpoint}: ${payload.message || payload.code}`);
    apiCalls++;
    return payload.data;
  }
  throw new Error(`AList ${endpoint} 重试 3 次仍失败`);
}
async function readText(p) {
  const data = await api('/api/fs/get', { path: p, password: '' });
  let url = data.raw_url || '';
  if (url.startsWith('/')) url = `${ALIST_URL}${url}`;
  const res = await fetch(url, { headers: { Authorization: TOKEN } });
  if (!res.ok) throw new Error(`读取 ${p} 失败: HTTP ${res.status}`);
  return res.text();
}

/* ---------- 解析辅助 ---------- */
const join = (dir, name) => `${String(dir).replace(/\/+$/, '')}/${name}`;
const cleanTitle = (n) => n.replace(/\.strm$/i, '').replace(/[._]+/g, ' ').trim();
const yearFromName = (n) => { const m = n.match(/(19|20)\d{2}/); return m ? m[0] : ''; };
function parseEpisode(n) {
  const m = n.match(/S(\d{1,2})[\s._-]*E(\d{1,3})/i) || n.match(/(\d{1,2})x(\d{1,3})/i);
  return m ? { season: Number(m[1]), episode: Number(m[2]) } : null;
}
function seriesFromPath(p) {
  const parts = p.split('/').filter(Boolean);
  const file = parts.pop() || '';
  let season = 1; let title = parts[parts.length - 1] || '未分类剧集';
  for (let i = parts.length - 1; i >= 0; i--) {
    const m = parts[i].match(/^(?:Season|S)\s*(\d{1,2})$/i);
    if (m) { season = Number(m[1]); title = parts[i - 1] || title; break; }
  }
  const ep = parseEpisode(file);
  return { title, season: ep?.season ?? season };
}
function decodeXml(v) {
  return v.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
}
function parseNfo(xml) {
  if (!xml) return {};
  const one = (tag) => {
    const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? decodeXml(m[1].replace(/<[^>]+>/g, '')) : '';
  };
  const many = (tag) => {
    const out = []; const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
    for (const m of xml.matchAll(re)) { const v = decodeXml(m[1].replace(/<[^>]+>/g, '')); if (v) out.push(v); }
    return out;
  };
  const secs = Number(one('durationinseconds'));
  const mins = Number(one('runtime') || one('duration'));
  const premiere = one('premiered') || one('releasedate');
  return {
    title: one('title') || '', plot: one('plot') || one('outline') || '',
    year: one('year') || (premiere.length >= 4 ? premiere.slice(0, 4) : ''),
    genres: many('genre').join(' / '), tags: many('tag').join(' / '),
    runtime: secs > 0 ? Math.floor(secs) : (mins > 0 ? Math.floor(mins * 60) : 0),
    poster: one('poster'), fanart: one('fanart'),
  };
}
const resolveAsset = (dir, v) => (!v ? '' : (/^https?:\/\//i.test(v) || v.startsWith('/') ? v : join(dir, v)));
function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0; return h; }
const stableId = (key) => -Math.abs(hashStr(key)) || -1;

/* ---------- SQL 生成 ---------- */
const statements = [];
function esc(v) {
  if (v === null || v === undefined || v === '') return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.trunc(v)) : 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}
function upsertItem(libId, v) {
  const cols = ['library_id','title','type','strm_path','strm_url','poster','fanart','plot','year','genres','tags','runtime','size','mtime','series_id','season_number','episode_number','parent_id','updated_at'];
  let colList = cols; let valList = [libId, v.title, v.type, v.strmPath, v.strmUrl || '', v.poster || '', v.fanart || '', v.plot || '', v.year || '', v.genres || '', v.tags || '', v.runtime || 0, v.size || 0, v.mtime || 0, v.seriesId || '', v.seasonNumber || '', v.episodeNumber || '', v.parentId || '', v.mtime || 0];
  if (v.id) { colList = ['id', ...cols]; valList = [v.id, ...valList]; }
  statements.push(
    `INSERT INTO items (${colList.join(',')}) VALUES (${valList.map(esc).join(',')}) ` +
    `ON CONFLICT(library_id,strm_path) DO UPDATE SET ` +
    `title=excluded.title,type=excluded.type,` +
    `strm_url=COALESCE(NULLIF(excluded.strm_url,''),items.strm_url),` +
    `poster=COALESCE(NULLIF(excluded.poster,''),items.poster),` +
    `fanart=COALESCE(NULLIF(excluded.fanart,''),items.fanart),` +
    `plot=COALESCE(NULLIF(excluded.plot,''),items.plot),` +
    `year=COALESCE(NULLIF(excluded.year,''),items.year),` +
    `genres=COALESCE(NULLIF(excluded.genres,''),items.genres),` +
    `tags=COALESCE(NULLIF(excluded.tags,''),items.tags),` +
    `runtime=CASE WHEN excluded.runtime>0 THEN excluded.runtime ELSE items.runtime END,` +
    `size=CASE WHEN excluded.size>0 THEN excluded.size ELSE items.size END,` +
    `mtime=excluded.mtime,series_id=excluded.series_id,season_number=excluded.season_number,` +
    `episode_number=excluded.episode_number,parent_id=excluded.parent_id,updated_at=excluded.updated_at`,
  );
}
function upsertLibrary(lib) {
  const path = JSON.stringify((lib.paths || []).map((p) => String(p).trim()).filter(Boolean));
  statements.push(
    `INSERT INTO libraries (id,name,type,path,created_at) VALUES (${esc(Number(lib.id))},${esc(lib.name)},${esc(lib.type)},${esc(path)},${Math.floor(Date.now()/1000)}) ` +
    `ON CONFLICT(id) DO UPDATE SET name=excluded.name,type=excluded.type,path=excluded.path`,
  );
}

/* ---------- 扫描 ---------- */
async function scanLibrary(lib, existing) {
  console.log(`\n开始扫描: ${lib.name} (${lib.type}) id=${lib.id}`);
  const queue = (lib.paths || []).map((p) => String(p).trim()).filter(Boolean);
  const seen = new Set();
  let scanned = 0; let skipped = 0;
  while (queue.length) {
    const dir = queue.shift();
    if (seen.has(dir)) continue;
    seen.add(dir);
    const entries = [];
    let page = 1; let hasMore = true;
    while (hasMore) {
      const data = await api('/api/fs/list', { path: dir, password: '', page, per_page: PAGE_SIZE, refresh: REFRESH });
      entries.push(...(data.content || []));
      hasMore = Boolean(data.has_more) && entries.length < (data.total || 0);
      page++;
      await polite();
    }
    for (const e of entries) if (e.is_dir) queue.push(join(dir, e.name));

    const files = entries.filter((e) => !e.is_dir && /\.strm$/i.test(e.name));
    if (!files.length) continue;
    const nfoMap = new Map();
    const images = entries.filter((e) => !e.is_dir && /\.(jpg|jpeg|png|webp)$/i.test(e.name));
    for (const e of entries) if (!e.is_dir && /\.nfo$/i.test(e.name)) nfoMap.set(e.name.toLowerCase(), join(dir, e.name));
    const findAsset = (base, kind) => {
      const titleBase = base.replace(/[.\s_-]*(?:19|20)\d{2}.*$/i, '').trim();
      const candidates = new Set();
      for (const b of [base, titleBase].filter(Boolean)) {
        const l = b.toLowerCase();
        [`${l}-${kind}`, `${l}.${kind}`, `${l}_${kind}`].forEach((c) => candidates.add(c));
      }
      for (const img of images) {
        const stem = img.name.toLowerCase().replace(/\.(jpg|jpeg|png|webp)$/i, '');
        if (candidates.has(stem)) return join(dir, img.name);
      }
      return '';
    };
    const defaultPoster = images.find((e) => /^poster\.(jpg|jpeg|png|webp)$/i.test(e.name))?.name;
    const defaultFanart = images.find((e) => /^(fanart|backdrop)\.(jpg|jpeg|png|webp)$/i.test(e.name))?.name;

    for (const e of files) {
      const full = join(dir, e.name);
      const mtime = e.modified && Number.isFinite(Date.parse(e.modified))
        ? Math.floor(Date.parse(e.modified) / 1000) : Math.floor(Date.now() / 1000);
      const old = existing.get(full);
      if (!FULL && old && old.mtime >= mtime && old.type && old.type !== 'Series' && old.type !== 'Season') {
        skipped++; continue;
      }
      let url = '';
      try {
        const content = await readText(full);
        url = content.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s)) || '';
      } catch (err) { console.warn(`  strm 读取失败 ${full}: ${err.message}`); }
      const base = e.name.replace(/\.strm$/i, '');
      const titleBase = base.replace(/[.\s_-]*(?:19|20)\d{2}.*$/i, '').trim();
      const nfoPath = nfoMap.get(`${base.toLowerCase()}.nfo`)
        || (titleBase ? nfoMap.get(`${titleBase.toLowerCase()}.nfo`) : '')
        || nfoMap.get('movie.nfo') || '';
      let meta = {};
      if (nfoPath) { try { meta = parseNfo(await readText(nfoPath)); } catch {} }
      const poster = resolveAsset(dir, meta.poster) || findAsset(base, 'poster') || (defaultPoster ? join(dir, defaultPoster) : '');
      const fanart = resolveAsset(dir, meta.fanart) || findAsset(base, 'fanart') || (defaultFanart ? join(dir, defaultFanart) : '');
      const common = { strmPath: full, strmUrl: url, poster, fanart, plot: meta.plot,
        year: meta.year || yearFromName(e.name), genres: meta.genres, tags: meta.tags,
        runtime: meta.runtime, size: e.size || 0, mtime };

      if (lib.type === 'movies') {
        upsertItem(lib.id, { ...common, title: meta.title || cleanTitle(e.name), type: 'Movie' });
      } else {
        const parsed = parseEpisode(e.name);
        const s = seriesFromPath(full);
        const season = parsed?.season ?? s.season;
        const episode = parsed?.episode ?? 0;
        const seriesId = stableId(`series:${s.title}`);
        const seasonId = stableId(`season:${s.title}:${season}`);
        upsertItem(lib.id, { id: seriesId, title: s.title, type: 'Series', strmPath: `series:${s.title}`,
          poster, fanart, mtime });
        upsertItem(lib.id, { id: seasonId, title: `Season ${season}`, type: 'Season',
          strmPath: `season:${s.title}:${season}`, seriesId, parentId: seriesId,
          seasonNumber: season, poster, fanart, mtime });
        upsertItem(lib.id, { ...common, title: meta.title || cleanTitle(e.name), type: 'Episode',
          seriesId, parentId: seasonId, seasonNumber: season, episodeNumber: episode });
      }
      scanned++;
      await polite();
    }
  }
  console.log(`  完成: ${scanned} 个条目写入${skipped ? `，${skipped} 个未变化跳过` : ''}`);
}

(async () => {
  console.log(`离线扫描开始（${FULL ? '全量' : '增量'}，配置 ${cfg.libraries.length} 个库）`);
  for (const lib of cfg.libraries) {
    if (!lib.id || !lib.type || !lib.paths?.length) throw new Error(`媒体库配置不完整: ${JSON.stringify(lib)}`);
    upsertLibrary(lib);
  }
  let existing = new Map();
  if (!FULL) {
    try {
      const rows = d1Query('SELECT strm_path, mtime, type FROM items WHERE strm_path NOT LIKE \'series:%\' AND strm_path NOT LIKE \'season:%\';');
      existing = new Map(rows.map((r) => [`${r.strm_path}`, { mtime: Number(r.mtime) || 0, type: r.type }]));
      console.log(`增量水位: 已有 ${existing.size} 个条目`);
    } catch (e) { console.warn(`读取水位失败，改为全量: ${e.message}`); }
  }
  for (const lib of cfg.libraries) await scanLibrary(lib, existing);
  console.log(`\n写入 D1: ${statements.length} 条语句...`);
  d1Exec(statements.join(';\n') + ';');
  console.log(`完成。AList API 调用 ${apiCalls} 次。`);
})().catch((e) => { console.error(e); process.exit(1); });
