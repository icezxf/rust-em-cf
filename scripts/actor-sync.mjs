#!/usr/bin/env node
/**
 * 演员数据刷新（移植自 rust-em src/api/web/actor_sync.rs）
 *
 * 从 icezxf/actor-em 的 actors.jsonl 拉取演员元数据，按姓名/别名匹配本地 persons，
 * 把简介/生日/出生地/头像/三围等补进 persons 表（不碰 items/user_data）。
 *
 * 用法：
 *   node scripts/actor-sync.mjs --dry-run              # 预览，不写库
 *   node scripts/actor-sync.mjs --apply                # 增量（跳过已有元数据）
 *   node scripts/actor-sync.mjs --apply --full         # 全量覆盖
 *   node scripts/actor-sync.mjs --library-ids 4,5      # 只处理这些媒体库的演员
 *   node scripts/actor-sync.mjs --source <url|file>    # 自定义数据源
 *
 * 环境变量：CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEFAULT_SOURCE = 'https://raw.githubusercontent.com/icezxf/actor-em/main/actors_all.json';
const DRY = process.argv.includes('--dry-run');
const FULL = process.argv.includes('--full');
const applyIdx = process.argv.indexOf('--apply');
const APPLY = applyIdx >= 0;
const srcIdx = process.argv.indexOf('--source');
const SOURCE = (srcIdx >= 0 ? process.argv[srcIdx + 1] : '') || DEFAULT_SOURCE;
const nameIdx = process.argv.indexOf('--only-names');
const ONLY_NAMES = new Set((nameIdx >= 0 ? process.argv[nameIdx + 1] : '')
  .split(',').map((x) => normName(x.trim())).filter(Boolean));
const libIdx = process.argv.indexOf('--library-ids');
const LIB_IDS = (libIdx >= 0 ? process.argv[libIdx + 1] : '')
  .split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x > 0);

const DB = process.env.CF_D1_DATABASE_ID || '';
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || '';
if (!DB || !TOKEN || !ACCOUNT) {
  console.error('缺少 CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  process.exit(1);
}
if (!DRY && !APPLY) {
  console.error('请指定 --dry-run 或 --apply');
  process.exit(1);
}

function normName(s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, ''); }
const nonEmpty = (v) => (v == null ? '' : String(v).trim());
const SKIP = new Set(['no_source', 'failed', 'skipped']);
const statusRank = (a) => (a.status === 'ok' ? 2 : a.status === 'partial' ? 1 : 0);

// 字段映射（JSON → persons 列）
const FIELD_MAP = [
  ['name_original', 'original_title'], ['bio', 'overview'],
  ['birth_date', 'birthday'], ['death_date', 'deathday'],
  ['birth_place', 'birthplace'], ['gender', 'gender'],
  ['homepage_url', 'home_page_url'], ['measurements', 'measurements'],
  ['cup_size', 'cup_size'],
];

/** 通过 wrangler 查询 D1 */
function d1Query(sql) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', DB, '--remote', '--json', '--command', sql], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
  });
  const j = JSON.parse(out);
  return j[0]?.results || [];
}

/** 批量执行 D1 写 SQL（分批，避免单条过大） */
function d1Exec(statements) {
  const BATCH = 60;
  for (let i = 0; i < statements.length; i += BATCH) {
    const sql = statements.slice(i, i + BATCH).join(';\n') + ';';
    const file = path.join(ROOT, '.actor-sync.sql');
    fs.writeFileSync(file, sql);
    try {
      execFileSync('npx', ['wrangler', 'd1', 'execute', DB, '--remote', '--file', file], {
        cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
      });
    } finally {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  }
}

/** 读取数据源（URL 或本地文件） */
async function readSource(src) {
  // 本地缓存（Actions cache 持久化）：80MB 数据源不必每次下载。
  // 关键：用 GitHub commit SHA 判断数据是否更新（该源每天更新），
  // 缓存只在 SHA 未变时复用，数据更新后自动下载新版，不会陈旧。
  const cacheFile = process.env.ACTOR_SOURCE_CACHE || '';
  if (/^https?:\/\//i.test(src)) {
    const m = String(src).match(/githubusercontent\.com\/([^/]+)\/([^/]+)\/[^/]+\/(.+)$/i);
    let currentSha = '';
    if (m && process.env.GITHUB_TOKEN) {
      try {
        const api = `https://api.github.com/repos/${m[1]}/${m[2]}/commits?path=${encodeURIComponent(m[3])}&per_page=1`;
        const rr = await fetch(api, {
          headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(30000),
        });
        if (rr.ok) { const arr = await rr.json(); currentSha = Array.isArray(arr) && arr[0] ? arr[0].sha : ''; }
      } catch { /* 查询失败 → 保守下载 */ }
    }
    const metaFile = cacheFile ? cacheFile + '.sha' : '';
    if (cacheFile && currentSha) {
      try {
        const savedSha = fs.readFileSync(metaFile, 'utf8').trim();
        if (savedSha === currentSha) {
          console.log(`数据源命中缓存(sha=${currentSha.slice(0,8)}): ${cacheFile}`);
          return fs.readFileSync(cacheFile, 'utf8');
        }
      } catch { /* 无缓存 */ }
    }
    const r = await fetch(src, { signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`拉取数据源失败: ${r.status}`);
    const text = await r.text();
    if (cacheFile) {
      try {
        fs.writeFileSync(cacheFile, text);
        if (metaFile && currentSha) fs.writeFileSync(metaFile, currentSha);
      } catch { /* ignore */ }
    }
    return text;
  }
  return fs.readFileSync(src, 'utf8');
}

function parseActors(text) {
  // actors_all.json：{schema_version, count, actors:[...]}（约 80MB）
  // 先在完整文本上定位 actors 数组的起止，只解析数组部分，减少一次全量对象构造
  try {
    const marker = '"actors":[';
    const i = text.indexOf(marker);
    if (i >= 0) {
      const start = i + marker.length;
      // JSON 是单行的，lastIndexOf(']') 会落在字符串内部的 ] 上；用括号配对找数组真正的结束
      let depth = 1, end = -1, inStr = false, esc = false;
      for (let k = start; k < text.length; k++) {
        const c = text[k];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') inStr = true;
        else if (c === '[') depth++;
        else if (c === ']') { depth--; if (depth === 0) { end = k; break; } }
      }
      if (end > start) return JSON.parse(text.slice(start, end + 1));
    }
    const j = JSON.parse(text);
    if (j && Array.isArray(j.actors)) return j.actors;
    if (Array.isArray(j)) return j;
  } catch (e) {
    if (String(e.message).includes('heap')) throw e;
    /* 不是整块 JSON，按 JSONL 处理 */
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t);
      // 整块 JSON（单行）：展开 actors
      if (v && Array.isArray(v.actors)) out.push(...v.actors);
      else out.push(v);
    } catch { /* 跳过坏行 */ }
  }
  return out;
}

/** 把一条演员记录转成 persons 字段更新（空值不产出） */
function actorValues(a) {
  const out = [];
  for (const [src, dst] of FIELD_MAP) {
    const v = nonEmpty(a[src]);
    if (v) out.push([dst, v]);
  }
  // 头像：avatar_cn 优先（jsdelivr 镜像），再 avatar / avatar_path
  const thumb = nonEmpty(a.avatar_cn) || nonEmpty(a.avatar) || nonEmpty(a.avatar_path);
  if (thumb) out.push(['thumb', thumb]);
  // provider_ids 整个对象 + tmdb/imdb
  if (a.provider_ids && typeof a.provider_ids === 'object') {
    const tmdb = nonEmpty(a.provider_ids.tmdb || a.provider_ids.Tmdb || a.provider_ids.TMDB);
    const imdb = nonEmpty(a.provider_ids.imdb || a.provider_ids.Imdb || a.provider_ids.IMDB);
    if (tmdb) out.push(['tmdb_id', tmdb]);
    if (imdb) out.push(['imdb_id', imdb]);
    out.push(['provider_ids', JSON.stringify(a.provider_ids)]);
  }
  if (Number.isFinite(a.career_start) && a.career_start >= 1900 && a.career_start <= 2100) {
    out.push(['production_year', String(a.career_start)]);
  }
  if (Array.isArray(a.tags)) {
    const tags = a.tags.map((x) => nonEmpty(x)).filter(Boolean);
    if (tags.length) out.push(['tags', JSON.stringify(tags)]);
  }
  if (Number.isFinite(a.height_cm) && a.height_cm >= 50 && a.height_cm <= 250) {
    out.push(['height_cm', String(a.height_cm)]);
  }
  if (Number.isFinite(a.weight_kg) && a.weight_kg >= 20 && a.weight_kg <= 300) {
    out.push(['weight_kg', String(a.weight_kg)]);
  }
  return out;
}

const esc = (v) => "'" + String(v ?? '').replace(/'/g, "''") + "'";

async function main() {
  console.log(`演员数据刷新（${DRY ? '预览' : '写库'}，${FULL ? '全量' : '增量'}）`);
  console.log(`数据源: ${SOURCE.slice(0, 100)}`);

  // 1) 数据源
  const text = await readSource(SOURCE);
  const actors = parseActors(text);
  console.log(`数据源演员数: ${actors.length}`);

  // 2) 索引：姓名/别名 → 最优记录
  const best = new Map();
  let filtered = 0;
  for (let i = 0; i < actors.length; i++) {
    const a = actors[i];
    if (SKIP.has(a.status)) { filtered++; continue; }
    const name = nonEmpty(a.name);
    if (!name) continue;
    // name_original 也必须进索引：很多记录的中文名只出现在原名里
    // （如 湊波流 只对应「凑波流 / orig=湊波流」这条记录），漏了它就会「范围外」
    const keys = [name, nonEmpty(a.name_original),
      ...(Array.isArray(a.aliases) ? a.aliases.map(nonEmpty).filter(Boolean) : [])].filter(Boolean);
    for (const k of keys) {
      const key = normName(k);
      if (!key) continue;
      const cur = best.get(key);
      let take = cur == null;
      if (!take) {
        const ca = actors[cur];
        const ra = statusRank(a), rc = statusRank(ca);
        take = ra !== rc ? ra > rc : String(a.scraped_at || '') > String(ca.scraped_at || '');
      }
      if (take) best.set(key, i);
    }
  }
  console.log(`索引键 ${best.size}，低质量过滤 ${filtered}`);

  // 3) 本地演员与媒体库范围
  const scope = new Map(); // 归一化名 -> 媒体里的原始写法
  {
    // 不指定媒体库时也要扫全库，否则库里没有的演员永远进不了 persons
    const inList = LIB_IDS.map((x) => String(x)).join(',');
    const rows = LIB_IDS.length
      ? d1Query(`SELECT actors FROM items WHERE actors IS NOT NULL AND actors != '' AND library_id IN (${inList})`)
      : d1Query("SELECT actors FROM items WHERE actors IS NOT NULL AND actors != ''");
    for (const r of rows) {
      try {
        for (const a of JSON.parse(r.actors)) {
          const raw = nonEmpty(a.name || a.Name);
          const k = normName(raw);
          if (k && !scope.has(k)) scope.set(k, raw);
        }
      } catch { /* ignore */ }
    }
  }
  const persons = d1Query('SELECT id, name, overview, birthday, birthplace, home_page_url, gender, tmdb_id, imdb_id, original_title, taglines, provider_ids FROM persons');
  const byName = new Map();
  const canonical = new Map();
  for (const p of persons) {
    const k = normName(p.name);
    if (!k) continue;
    canonical.set(k, p);
    // 指定演员模式：不受媒体库范围限制；否则只处理所选媒体库内的演员
    if (!scope.size || scope.has(k) || ONLY_NAMES.has(k)) byName.set(k, p);
  }
  console.log(`本地演员 ${persons.length}，媒体库范围内 ${byName.size}`);

  // 只有 tmdb_id / 头像 不算「已有资料」，否则这些演员永远补不到简介和生日
  const hasMeta = (p) => !!(nonEmpty(p.overview) || nonEmpty(p.birthday) || nonEmpty(p.birthplace)
    || nonEmpty(p.measurements) || Number(p.height_cm) > 0);
  // 关键：带 provider_ids 才说明这份数据确实是 actor-em 写的。
  // 没有 provider_ids 的（早先错误匹配来的）必须覆盖，否则错数据永远留着。
  const fromSource = (p) => nonEmpty(p.provider_ids).length > 2;

  // 4) 遍历匹配
  let matched = 0, inserted = 0, updated = 0, skippedMeta = 0, skippedNoFields = 0, skippedOut = 0, fieldsWritten = 0;
  const statements = [];
  const samples = [];
  // 范围内的所有演员都要处理：库里已有就 UPDATE，库里没有就 INSERT
  const existingKeys = new Set(canonical.keys());
  const targetKeys = ONLY_NAMES.size
    ? [...ONLY_NAMES]
    : scope.size ? [...scope.keys()] : [...byName.keys()];
  for (const key of targetKeys) {
    // 指定演员模式：只处理勾选的
    if (ONLY_NAMES.size && !ONLY_NAMES.has(key)) continue;
    const idx = best.get(key);
    if (idx == null) { skippedOut++; continue; }
    const a = actors[idx];
    const values = actorValues(a);
    if (!values.length) { skippedNoFields++; continue; }
    matched++;
    const p = byName.get(key);
    if (!p) {
      // 库里还没有这个人 → 新建。名字用媒体里的写法，保证 /api/actors 能按名匹配到
      const display = nonEmpty(scope.get(key)) || nonEmpty(a.name) || key;
      const nk = normName(display);
      if (existingKeys.has(nk)) { skippedMeta++; continue; }
      existingKeys.add(nk);
      if (samples.length < 8) {
        samples.push({ name: display, matched_key: key, fields: `INSERT ${values.map(([f]) => f).join(',')}` });
      }
      const cols = values.map(([f]) => f).join(', ');
      const vals = values.map(([, v]) => esc(v)).join(', ');
      statements.push(`INSERT INTO persons (name, ${cols}) VALUES (${esc(display)}, ${vals})`);
      fieldsWritten += values.length;
      inserted++;
      continue;
    }
    if (!FULL && hasMeta(p) && fromSource(p)) { skippedMeta++; continue; }
    if (samples.length < 8) {
      samples.push({ name: a.name, matched_key: key, fields: values.map(([f]) => f).join(',') });
    }
    // 生成 UPDATE（只写非空字段）
    const sets = values.map(([f, v]) => `${f}=${esc(v)}`).join(', ');
    statements.push(`UPDATE persons SET ${sets} WHERE id = ${p.id}`);
    fieldsWritten += values.length;
    updated++;
  }

  console.log(`匹配 ${matched}，范围外 ${skippedOut}，无字段 ${skippedNoFields}，已有元数据跳过 ${skippedMeta}`);
  console.log(`将写 ${statements.length} 条（新增 ${inserted} / 更新 ${updated}），字段 ${fieldsWritten} 个`);
  if (samples.length) {
    console.log('样例:');
    for (const s of samples) console.log(`  ${s.name} ← ${s.matched_key} : ${s.fields}`);
  }

  if (DRY) { console.log('预览模式，未写库'); return; }
  if (!statements.length) { console.log('无变化'); return; }
  d1Exec(statements);
  console.log(`✅ 已写入 ${statements.length} 条`);
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
