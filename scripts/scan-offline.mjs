#!/usr/bin/env node
/**
 * 离线扫描器：仓库本地目录 (public/media/) -> D1 (经 wrangler d1 execute --remote)
 *
 * 用法:
 *   node scripts/scan-offline.mjs            # 增量：跳过 mtime 未变的 .strm
 *   node scripts/scan-offline.mjs --full     # 全量重扫
 *
 * 环境变量:
 *   CF_D1_DATABASE_ID, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
 *
 * 配置: config/libraries.yml
 *   paths 填 public/media/ 下的相对路径，如 movies / tvshows
 *
 * 逻辑（NFO/分组/剧集识别/mtime 增量/稳定 ID）与原 AList 版一致，只是数据源换成仓库文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const MEDIA_ROOT = path.join(ROOT, 'public/media');
const CFG_PATH = path.join(ROOT, 'config/libraries.yml');
const FULL = process.argv.includes('--full');

/* ---------- 极简 YAML 解析 ---------- */
function parseYaml(text) {
  const out = { defaults: {}, libraries: [] };
  let section = null; let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const stripped = raw.replace(/\s+#.*$/, '');
    if (!stripped.trim() || /^\s*#/.test(raw)) continue;
    const indent = stripped.match(/^ */)[0].length;
    const body = stripped.trim();
    if (/^defaults:\s*$/.test(body)) { section = 'defaults'; current = null; continue; }
    if (/^libraries:\s*$/.test(body)) { section = 'libraries'; current = null; continue; }
    if (section === 'libraries') {
      // 缩进 2 的 "- ..." 表示一个新媒体库
      if (indent === 2 && body.startsWith('- ')) {
        current = {}; out.libraries.push(current);
        const kv = body.slice(2).match(/^([^:]+):\s*(.*)$/);
        if (kv) current[kv[1].trim()] = unquote(kv[2]);
        continue;
      }
      // 缩进 >=4 的 "- ..." 是 paths 列表项
      if (current && indent >= 4 && body.startsWith('- ')) {
        current.paths = current.paths || []; current.paths.push(unquote(body.slice(2))); continue;
      }
      // 库字段
      if (current) {
        const kv = body.match(/^([^:]+):\s*(.*)$/);
        if (kv) current[kv[1].trim()] = unquote(kv[2]);
      }
    } else if (section === 'defaults') {
      const kv = body.match(/^([^:]+):\s*(.*)$/);
      if (kv) out.defaults[kv[1].trim()] = unquote(kv[2]);
    }
  }
  return out;
}
function unquote(s) { const v = String(s || '').trim(); return v.replace(/^['"]|['"]$/g, ''); }

const cfg = parseYaml(fs.readFileSync(CFG_PATH, 'utf8'));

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
  return JSON.parse(out)[0]?.results || [];
}

/* ---------- 路径辅助 ---------- */
// 绝对路径 -> 仓库相对路径 public/media/...（Worker 据此拼 GitHub raw URL 代理图片）
const webPath = (abs) => {
  const rel = path.relative(ROOT, abs).split(path.sep).join('/');
  return rel.replace(/^\/+/, '');
};
const join = (dir, name) => path.join(dir, name);
const cleanTitle = (n) => n.replace(/\.strm$/i, '').replace(/[._]+/g, ' ').trim();
const yearFromName = (n) => { const m = n.match(/(19|20)\d{2}/); return m ? m[0] : ''; };
function parseEpisode(n) {
  const m = n.match(/S(\d{1,2})[\s._-]*E(\d{1,3})/i) || n.match(/(\d{1,2})x(\d{1,3})/i);
  return m ? { season: Number(m[1]), episode: Number(m[2]) } : null;
}
function seriesFromPath(abs) {
  const rel = path.relative(MEDIA_ROOT, abs).split(path.sep).filter(Boolean);
  const file = rel.pop() || '';
  let season = 1; let title = rel[rel.length - 1] || '未分类剧集';
  for (let i = rel.length - 1; i >= 0; i--) {
    const m = rel[i].match(/^(?:Season|S)\s*(\d{1,2})$/i);
    if (m) { season = Number(m[1]); title = rel[i - 1] || title; break; }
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
  // 先剥离 CDATA 包裹，再处理普通标签；否则 <[^>]+> 会把 CDATA 整段吞掉
  const clean = (v) => {
    let s = v.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'); // 保留 CDATA 内文本
    s = s.replace(/<[^>]+>/g, '');                          // 去掉内部 HTML 标签
    return decodeXml(s);
  };
  const one = (tag) => {
    const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? clean(m[1]) : '';
  };
  const many = (tag) => {
    const out = []; const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
    for (const m of xml.matchAll(re)) { const v = clean(m[1]); if (v) out.push(v); }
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
const resolveAsset = (dir, v) => {
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  if (v.startsWith('/')) return webPath(path.join(MEDIA_ROOT, v.replace(/^\/+/, '')));
  return webPath(join(dir, v));
};
function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0; return h; }
const stableId = (key) => -Math.abs(hashStr(key)) || -1;

/* ---------- SQL ---------- */
const statements = [];
function esc(v) {
  if (v === null || v === undefined || v === '') return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.trunc(v)) : 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}
function upsertItem(libId, v) {
  const cols = ['library_id','title','type','strm_path','strm_url','poster','fanart','plot','year','genres','tags','runtime','size','mtime','series_id','season_number','episode_number','parent_id','updated_at'];
  let colList = cols;
  let vals = [libId, v.title, v.type, v.strmPath, v.strmUrl || '', v.poster || '', v.fanart || '', v.plot || '', v.year || '', v.genres || '', v.tags || '', v.runtime || 0, v.size || 0, v.mtime || 0, v.seriesId || '', v.seasonNumber || '', v.episodeNumber || '', v.parentId || '', v.mtime || 0];
  if (v.id) { colList = ['id', ...cols]; vals = [v.id, ...vals]; }
  statements.push(
    `INSERT INTO items (${colList.join(',')}) VALUES (${vals.map(esc).join(',')}) ` +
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
  const p = JSON.stringify((lib.paths || []).map((x) => String(x).trim()).filter(Boolean));
  statements.push(
    `INSERT INTO libraries (id,name,type,path,created_at) VALUES (${esc(Number(lib.id))},${esc(lib.name)},${esc(lib.type)},${esc(p)},${Math.floor(Date.now()/1000)}) ` +
    `ON CONFLICT(id) DO UPDATE SET name=excluded.name,type=excluded.type,path=excluded.path`,
  );
}

/* ---------- 扫描 ---------- */
function walk(absDir) {
  const out = [];
  if (!fs.existsSync(absDir)) return out;
  for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
    const p = join(absDir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function readStrmUrl(abs) {
  try {
    const content = fs.readFileSync(abs, 'utf8');
    return content.split(/\r?\n/).map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s)) || '';
  } catch { return ''; }
}

async function scanLibrary(lib, existing) {
  console.log(`\n开始扫描: ${lib.name} (${lib.type}) id=${lib.id}`);
  let scanned = 0; let skipped = 0;
  const roots = (lib.paths || []).map((x) => path.join(MEDIA_ROOT, String(x).trim())).filter((p) => {
    if (!fs.existsSync(p)) { console.warn(`  目录不存在，跳过: ${p}`); return false; }
    return true;
  });
  // 按目录分组（与原 AList 版一致）
  const dirGroups = new Map();
  for (const root of roots) {
    for (const file of walk(root)) {
      const dir = path.dirname(file);
      if (!dirGroups.has(dir)) dirGroups.set(dir, []);
      dirGroups.get(dir).push(file);
    }
  }

  for (const [dir, files] of dirGroups) {
    const strms = files.filter((f) => /\.strm$/i.test(f));
    if (!strms.length) continue;
    const nfoMap = new Map();
    const images = files.filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f));
    for (const f of files) if (/\.nfo$/i.test(f)) nfoMap.set(path.basename(f).toLowerCase(), f);
    const findAsset = (base, kind) => {
      const titleBase = base.replace(/[.\s_-]*(?:19|20)\d{2}.*$/i, '').trim();
      const candidates = new Set();
      for (const b of [base, titleBase].filter(Boolean)) {
        const l = b.toLowerCase();
        [`${l}-${kind}`, `${l}.${kind}`, `${l}_${kind}`].forEach((c) => candidates.add(c));
        // 剧集常见命名：与 strm 完全同名（如 "剧名 - S01E01 - 第 1 集.jpg"）当作海报
        if (kind === 'poster') candidates.add(l);
      }
      for (const img of images) {
        const stem = path.basename(img).toLowerCase().replace(/\.(jpg|jpeg|png|webp)$/i, '');
        if (candidates.has(stem)) return webPath(img);
      }
      return '';
    };
    // 通用海报：poster.jpg / season01-poster.jpg / xxx-poster.jpg 都认
    const genericPoster = images.find((f) => /^poster\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)))
      || images.find((f) => /^season\s*\d+[-_ ]?poster\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)))
      || images.find((f) => /[-_]poster\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)));
    const genericFanart = images.find((f) => /^(fanart|backdrop)\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)))
      || images.find((f) => /^(fanart|backdrop)[-_].*\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)));
    const defaultPoster = genericPoster ? webPath(genericPoster) : '';
    const defaultFanart = genericFanart ? webPath(genericFanart) : '';

    // 剧集根目录（用于 tvshow.nfo / 剧集海报）
    const tvShowDir = (() => {
      const rel = path.relative(MEDIA_ROOT, dir).split(path.sep).filter(Boolean);
      const idx = rel.findIndex((p) => /^(?:Season|S)\s*\d+$/i.test(p));
      return idx > 0 ? path.join(MEDIA_ROOT, ...rel.slice(0, idx)) : dir;
    })();
    const readNfo = (p) => { try { return parseNfo(fs.readFileSync(p, 'utf8')); } catch { return {}; } };
    const seriesMeta = lib.type === 'tvshows'
      ? readNfo(nfoMap.get('tvshow.nfo') || join(tvShowDir, 'tvshow.nfo')) : {};
    const seasonMeta = lib.type === 'tvshows' ? readNfo(nfoMap.get('season.nfo') || '') : {};
    let seriesPoster = defaultPoster; let seriesFanart = defaultFanart;
    if (lib.type === 'tvshows' && tvShowDir !== dir) {
      const rootFiles = fs.existsSync(tvShowDir) ? fs.readdirSync(tvShowDir, { withFileTypes: true })
        .filter((e) => e.isFile()).map((e) => join(tvShowDir, e.name)) : [];
      const rp = rootFiles.find((f) => /^poster\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)));
      const rf = rootFiles.find((f) => /^(fanart|backdrop)\.(jpg|jpeg|png|webp)$/i.test(path.basename(f)));
      if (rp) seriesPoster = webPath(rp);
      if (rf) seriesFanart = webPath(rf);
    }

    for (const abs of strms) {
      const web = webPath(abs);
      const st = fs.statSync(abs);
      const mtime = Math.floor(st.mtimeMs / 1000);
      const old = existing.get(web);
      if (!FULL && old && old.mtime >= mtime && old.type && old.type !== 'Series' && old.type !== 'Season') {
        skipped++; continue;
      }
      const url = readStrmUrl(abs);
      const name = path.basename(abs);
      const base = name.replace(/\.strm$/i, '');
      const titleBase = base.replace(/[.\s_-]*(?:19|20)\d{2}.*$/i, '').trim();
      const nfoPath = nfoMap.get(`${base.toLowerCase()}.nfo`)
        || (titleBase ? nfoMap.get(`${titleBase.toLowerCase()}.nfo`) : '') || nfoMap.get('movie.nfo') || '';
      const meta = nfoPath ? readNfo(nfoPath) : {};
      const poster = resolveAsset(dir, meta.poster) || findAsset(base, 'poster') || defaultPoster;
      const fanart = resolveAsset(dir, meta.fanart) || findAsset(base, 'fanart') || defaultFanart;
      const common = { strmPath: web, strmUrl: url, poster, fanart, plot: meta.plot,
        year: meta.year || yearFromName(name), genres: meta.genres, tags: meta.tags,
        runtime: meta.runtime, size: st.size, mtime };

      if (lib.type === 'movies') {
        upsertItem(lib.id, { ...common, title: meta.title || cleanTitle(name), type: 'Movie' });
      } else {
        const parsed = parseEpisode(name);
        const s = seriesFromPath(abs);
        const season = parsed?.season ?? s.season;
        const episode = parsed?.episode ?? 0;
        const seriesId = stableId(`series:${s.title}`);
        const seasonId = stableId(`season:${s.title}:${season}`);
        upsertItem(lib.id, { id: seriesId, title: seriesMeta.title || s.title, type: 'Series',
          strmPath: `series:${s.title}`, poster: resolveAsset(tvShowDir, seriesMeta.poster) || seriesPoster,
          fanart: resolveAsset(tvShowDir, seriesMeta.fanart) || seriesFanart,
          plot: seriesMeta.plot, year: seriesMeta.year, genres: seriesMeta.genres, tags: seriesMeta.tags,
          runtime: seriesMeta.runtime, mtime });
        upsertItem(lib.id, { id: seasonId, title: seasonMeta.title || `Season ${season}`, type: 'Season',
          strmPath: `season:${s.title}:${season}`, seriesId, parentId: seriesId,
          seasonNumber: season, poster, fanart, plot: seasonMeta.plot, year: seasonMeta.year,
          genres: seasonMeta.genres, tags: seasonMeta.tags, runtime: seasonMeta.runtime, mtime });
        upsertItem(lib.id, { ...common, title: meta.title || cleanTitle(name), type: 'Episode',
          seriesId, parentId: seasonId, seasonNumber: season, episodeNumber: episode });
      }
      scanned++;
    }
  }
  console.log(`  完成: ${scanned} 个条目写入${skipped ? `，${skipped} 个未变化跳过` : ''}`);
}

(async () => {
  console.log(`本地目录扫描开始（${FULL ? '全量' : '增量'}，配置 ${cfg.libraries.length} 个库）`);
  for (const lib of cfg.libraries) {
    if (!lib.id || !lib.type || !lib.paths?.length) throw new Error(`媒体库配置不完整: ${JSON.stringify(lib)}`);
    upsertLibrary(lib);
  }
  let existing = new Map();
  if (!FULL) {
    try {
      const rows = d1Query("SELECT strm_path, mtime, type FROM items WHERE strm_path NOT LIKE 'series:%' AND strm_path NOT LIKE 'season:%';");
      existing = new Map(rows.map((r) => [r.strm_path, { mtime: Number(r.mtime) || 0, type: r.type }]));
      console.log(`增量水位: 已有 ${existing.size} 个条目`);
    } catch (e) { console.warn(`读取水位失败，改为全量: ${e.message}`); }
  }
  for (const lib of cfg.libraries) await scanLibrary(lib, existing);
  const sql = statements.join(';\n');
  if (!sql.trim()) { console.log('无条目变化，跳过 D1 写入。'); return; }
  console.log(`\n写入 D1: ${statements.length} 条语句...`);
  d1Exec(sql + ';');
  console.log('完成。');
})().catch((e) => { console.error(e); process.exit(1); });
